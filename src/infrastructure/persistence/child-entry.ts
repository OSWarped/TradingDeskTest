import { readRebaselineRequest, readRebaselineReply } from './rebaseline.js';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { setImmediate } from 'node:timers/promises';
import { z } from 'zod';
import { assertLegacySqlitePath, qualificationDatabaseLeaf } from '../legacy-sqlite-path.js';
import { assertWalRuntime } from '../wal-runtime.js';
import { decodeLifecycle, encodeLifecycle } from './child-controller.js';
import { acquireDisposableOwnership, assertDisposableDirectory } from './ownership.js';
import {
  decodeDispatchWithInput,
  encodeBatchReply,
  observationLimits,
  pipeDecoder,
  type BatchIdentity,
  type BatchReply,
} from './observation-protocol.js';
import { performance } from 'node:perf_hooks';
import { encodeRecoveryConfirmation, parseRecoveryCommand } from './recovery-action.js';
import { encodeRecoveryReport } from './recovery-inspection.js';
import { GuardedFixture } from './guarded-transaction.js';
import { WalStoragePressure } from './wal-storage.js';
import { disposableWalStorage } from '../../config/wal-qualification-profile.js';
import { walPruneWindow } from './wal-maintenance.js';
import type { Effect } from './effect-plan.js';
import {
  encodeDurableMessage,
  parseDurableMessage,
  receiptIdentity,
  type DurableMessage,
} from './durable-receipt.js';

const startup = z.tuple([
  z.uuid(),
  z.coerce.number().int().positive().max(0xffffffff),
  z.string().min(1).max(512),
  z.string().min(1).max(512),
  z
    .enum([
      'durable',
      'settlement',
      'compact-settlement',
      'combined-settlement',
      'recovery',
      'wal-settlement',
      'wal-recovery',
    ])
    .optional(),
  z.uuid().optional(),
]);

// The optional barrier is only supplied by a disposable test launcher. The
// compiled entry point never accepts a hook from arguments, IPC or environment.
export async function runPersistenceChild(
  args: string[],
  beforeOpen: () => void = () => undefined,
  synthetic: {
    accept?: (identity: BatchIdentity) => boolean;
    execute?: (identity: BatchIdentity) => Promise<void>;
    durableBarrier?: (phase: string) => void;
    durableBootstrap?: (apply: (effects: readonly Effect[]) => void) => void;
    durableMeasured?: (metrics: ReturnType<GuardedFixture['executeDurable']>) => void;
    durableCondition?: Readonly<{ symbol: string; threshold: string }>;
    walMaintenanceCutoff?: string;
    walPressure?: boolean;
  } = {},
) {
  const parsed = startup.safeParse(args);
  if (!parsed.success) {
    process.exitCode = 1;
    return;
  }
  const [generation, parentPid, directory, addon, requestedMode, durableGeneration] = parsed.data;
  const compactGaps = requestedMode === 'compact-settlement';
  const wal = requestedMode === 'wal-settlement' || requestedMode === 'wal-recovery';
  const combinedEvidence = requestedMode === 'combined-settlement' || wal;
  const mode =
    requestedMode === 'wal-recovery'
      ? 'recovery'
      : compactGaps || combinedEvidence
        ? 'settlement'
        : requestedMode;
  if (
    durableGeneration !== undefined &&
    (mode !== 'settlement' || durableGeneration === generation)
  ) {
    process.exitCode = 1;
    return;
  }
  let batchGeneration = durableGeneration ?? generation;
  let dispatchLaunch = durableGeneration === undefined ? undefined : generation;
  let resumed = false;
  const started = performance.now();
  let database: DatabaseSync | undefined;
  let durable: GuardedFixture | undefined;
  let pinned = false;
  let terminal = false;
  let stopRequested = false;
  let ready = false;
  let busy = false;
  let expectedSequence = 1;
  let maintenanceTimer: NodeJS.Timeout | undefined;
  const retentionCutoff = () =>
    synthetic.walMaintenanceCutoff ??
    new Date(Date.now() - disposableWalStorage.retentionDays * 86_400_000).toISOString();
  const barrier = synthetic.durableBarrier ?? (() => undefined);
  const sendDurable = (value: DurableMessage) => {
    process.stdout.write(encodeDurableMessage(value), (error) => {
      if (error) finish(undefined);
    });
  };
  const ended = () => terminal;
  const stopping = () => terminal || stopRequested;
  let failure: 'RUNTIME_REJECTED' | 'PATH_REJECTED' | 'OWNER_REJECTED' | 'DATABASE_REJECTED' =
    'RUNTIME_REJECTED';
  const report = (type: Parameters<typeof encodeLifecycle>[2]) =>
    process.stdout.write(encodeLifecycle(generation, process.pid, type));
  const finish = (
    result:
      'SHUTDOWN_COMPLETE' | 'PROTOCOL_REJECTED' | 'STORAGE_PRESSURE' | typeof failure | undefined,
  ) => {
    if (terminal) return;
    terminal = true;
    clearInterval(maintenanceTimer);
    try {
      database?.close();
      durable?.close();
    } catch {
      result = 'DATABASE_REJECTED';
    }
    process.exitCode = result === 'SHUTDOWN_COMPLETE' ? 0 : 1;
    if (result) report(result);
    process.stdin.destroy();
    process.stdout.end();
  };
  process.stdout.on('error', () => {
    finish(undefined);
  });
  process.stdin.on('error', () => {
    finish(undefined);
  });
  const reply = (identity: BatchIdentity, type: BatchReply['type'], decodeUs: number) =>
    new Promise<void>((resolve, reject) => {
      process.stdout.write(
        encodeBatchReply(identity, process.pid, type, decodeUs, dispatchLaunch),
        (error) => {
          if (error) reject(error);
          else resolve();
        },
      );
    });
  async function consume(identity: BatchIdentity, input: readonly unknown[], decodeUs: number) {
    try {
      if (!durable && synthetic.accept?.(identity) === false) {
        busy = false;
        await reply(identity, 'BATCH_REJECTED', decodeUs);
        return;
      }
      await reply(identity, 'BATCH_RECEIVED', decodeUs);
      if (terminal) return;
      if (durable) {
        try {
          const metrics = durable.executeDurable(
            identity,
            input,
            barrier,
            synthetic.durableCondition,
          );
          synthetic.durableMeasured?.(metrics);
          if (metrics.storageWarning) report('STORAGE_WARNING');
          pinned = true;
          busy = false;
          if (mode === 'settlement' || resumed) {
            const receipt = durable.issueReceipt(identity);
            barrier('RECEIPT_VALIDATED');
            sendDurable({
              kind: 'ACK',
              pid: process.pid,
              receipt,
              receiptHash: receiptIdentity(receipt).receipt,
            });
          } else await reply(identity, 'DURABLE_EFFECTS_RECORDED', decodeUs);
        } catch (error) {
          finish(error instanceof WalStoragePressure ? 'STORAGE_PRESSURE' : 'DATABASE_REJECTED');
        }
        return;
      }
      try {
        if (synthetic.execute) await synthetic.execute(identity);
        else await setImmediate();
      } catch {
        if (!ended()) await reply(identity, 'SYNTHETIC_FAILURE', decodeUs);
        finish(undefined);
        return;
      }
      if (!ended()) {
        busy = false;
        await reply(identity, 'SYNTHETIC_COMPLETION', decodeUs);
      }
    } catch {
      finish(undefined);
    }
  }
  const decoder = pipeDecoder(
    observationLimits.dispatchFrameBytes,
    (kind, json) => {
      if (terminal) return;
      if (kind === 'observation') {
        if (!ready || busy || pinned || stopRequested) throw new Error('PROTOCOL_REJECTED');
        const started = performance.now();
        const { identity, input, launch } = decodeDispatchWithInput(json);
        if (
          identity.pid !== parentPid ||
          launch !== dispatchLaunch ||
          identity.generation !== batchGeneration ||
          identity.sequence !== expectedSequence
        )
          throw new Error('PROTOCOL_REJECTED');
        expectedSequence++;
        busy = true;
        void consume(identity, input, Math.round((performance.now() - started) * 1000));
        return;
      }
      if (kind === 'durable') {
        if (
          (mode !== 'settlement' && !resumed) ||
          !durable ||
          !ready ||
          busy ||
          stopRequested ||
          durable.restartDisarmed
        )
          throw new Error('PROTOCOL_REJECTED');
        const command = parseDurableMessage(json);
        if (
          command.pid !== parentPid ||
          (command.kind !== 'SETTLE' && command.kind !== 'RECEIPT_REQUEST') ||
          command.identity.generation !== batchGeneration
        )
          throw new Error('PROTOCOL_REJECTED');
        try {
          if (command.kind === 'RECEIPT_REQUEST') {
            const receipt = durable.issueReceipt(command.identity);
            sendDurable({
              kind: 'ACK',
              pid: process.pid,
              receipt,
              receiptHash: receiptIdentity(receipt).receipt,
            });
          } else {
            const last = durable.settle(command.identity, barrier);
            if (wal) {
              const cutoff = retentionCutoff();
              if (durable.hasWalRetentionWork(cutoff)) {
                for (let i = 0; i < Math.ceil(last.count / walPruneWindow); i++) {
                  if (!durable.hasWalRetentionWork(cutoff)) break;
                  durable.maintainWal(cutoff, barrier);
                }
              } else if (last.sequence % 64 === 0) durable.maintainWal(cutoff, barrier);
            }
            pinned = durable.inspectSlot() !== null || durable.restartDisarmed;
            sendDurable({
              kind: 'SETTLED',
              pid: process.pid,
              identity: command.identity,
              seal: last.seal,
            });
          }
        } catch (error) {
          finish(error instanceof WalStoragePressure ? 'STORAGE_PRESSURE' : 'DATABASE_REJECTED');
        }
        return;
      }
      if (kind === 'recovery') {
        if (mode !== 'recovery' || resumed || !durable || !ready || busy || stopRequested)
          throw new Error('PROTOCOL_REJECTED');
        const message: unknown = JSON.parse(json);
        if (
          typeof message === 'object' &&
          message !== null &&
          'kind' in message &&
          message.kind === 'REBASELINE'
        ) {
          const baseline = readRebaselineRequest(message);
          if (baseline.launch !== generation || baseline.pid !== parentPid)
            throw new Error('PROTOCOL_REJECTED');
          try {
            const accepted = durable.rebaseline(baseline, barrier);
            if (accepted) {
              batchGeneration = baseline.generation;
              dispatchLaunch = generation;
              expectedSequence = baseline.watermark + 1;
              resumed = true;
              pinned = false;
            }
            const confirmation = readRebaselineReply({
              kind: 'REBASELINED',
              v: 1,
              launch: generation,
              pid: process.pid,
              authorization: baseline.authorization,
              operation: baseline.operation,
              generation: baseline.generation,
              watermark: baseline.watermark,
              session: baseline.session,
              result: accepted ? 'COMPLETE' : 'REFUSED',
            });
            process.stdout.write('!' + JSON.stringify(confirmation) + '\n', (error) => {
              if (error) finish(undefined);
            });
          } catch {
            finish('DATABASE_REJECTED');
          }
          return;
        }
        const command = parseRecoveryCommand(json);
        if (command.pid !== parentPid || command.launch !== generation)
          throw new Error('PROTOCOL_REJECTED');
        try {
          const outcome = durable.recoverAction(command.action, barrier);
          process.stdout.write(
            encodeRecoveryConfirmation({
              v: 1,
              launch: generation,
              pid: process.pid,
              authorization: command.action.authorization,
              ...outcome,
            }),
            (error) => {
              if (error) finish(undefined);
            },
          );
        } catch {
          finish('DATABASE_REJECTED');
        }
        return;
      }
      const value = decodeLifecycle(json);
      if (
        value.type !== 'SHUTDOWN' ||
        value.pid !== parentPid ||
        value.generation !== generation ||
        stopRequested ||
        busy
      ) {
        finish('PROTOCOL_REJECTED');
        return;
      }
      stopRequested = true;
    },
    () => {
      finish('PROTOCOL_REJECTED');
    },
  );
  process.stdin.on('data', (chunk: Buffer) => {
    decoder.push(chunk);
  });
  process.stdin.on('end', () => {
    decoder.finish();
    finish(stopRequested ? 'SHUTDOWN_COMPLETE' : undefined);
  });

  try {
    report('ATTESTING');
    assertWalRuntime();
    const attestationUs = Math.round((performance.now() - started) * 1000);
    await setImmediate();
    if (stopping()) return;
    report('ACQUIRING_OWNERSHIP');
    failure = 'PATH_REJECTED';
    assertDisposableDirectory(directory);
    failure = 'OWNER_REJECTED';
    if (mode === 'durable' || mode === 'settlement' || mode === 'recovery') {
      durable = new GuardedFixture({
        directory,
        addon,
        settlement: mode !== 'durable',
        inspectionOnly: mode === 'recovery',
        compactGaps,
        combinedEvidence,
        wal,
        walPressure: synthetic.walPressure === true,
        ...(synthetic.durableBootstrap ? { bootstrap: synthetic.durableBootstrap } : {}),
        generation: batchGeneration,
        owned() {
          report('RECOVERING');
          failure = 'DATABASE_REJECTED';
          beforeOpen();
        },
      });
      if (mode === 'recovery') {
        const startupUs = Math.round((performance.now() - started) * 1000);
        const { inspection, checkpoint, ...metrics } = durable.inspectRecovery();
        process.stdout.write(
          encodeRecoveryReport({
            v: 1,
            schema: durable.recoverySchema,
            evidenceVersion: durable.evidenceVersion,
            pid: process.pid,
            launch: generation,
            inspection,
            ...(checkpoint ? { checkpoint } : {}),
            metrics: { ...metrics, startupUs, attestationUs, rss: process.memoryUsage.rss() },
          }),
          (error) => {
            if (error) finish(undefined);
          },
        );
        pinned = true;
      } else pinned = durable.inspectSlot() !== null || durable.restartDisarmed;
      if (pinned) report('DURABLE_PINNED');
      ready = true;
      if (wal) {
        maintenanceTimer = setInterval(() => {
          if (busy || pinned || stopping()) return;
          try {
            if (durable?.canMaintainWal()) durable.maintainWal(retentionCutoff(), barrier);
          } catch (error) {
            finish(error instanceof WalStoragePressure ? 'STORAGE_PRESSURE' : 'DATABASE_REJECTED');
          }
        }, 30_000).unref();
      }
      report('READY');
      return;
    }
    const path = acquireDisposableOwnership(directory, addon);
    await setImmediate();
    if (stopping()) return;
    report('RECOVERING');
    failure = 'DATABASE_REJECTED';
    beforeOpen();
    assertLegacySqlitePath(join(directory, qualificationDatabaseLeaf), true);
    database = new DatabaseSync(path, { allowExtension: false, timeout: 0 });
    database.exec('PRAGMA synchronous=FULL');
    if (
      database.prepare('PRAGMA journal_mode').get()?.journal_mode !== 'delete' ||
      database.prepare('PRAGMA synchronous').get()?.synchronous !== 2 ||
      database.prepare('PRAGMA application_id').get()?.application_id === 1413760819 ||
      database.prepare("SELECT quick_check = 'ok' AS healthy FROM pragma_quick_check LIMIT 1").get()
        ?.healthy !== 1
    )
      throw new Error();
    ready = true;
    report('READY');
  } catch {
    finish(failure);
  }
}

if (import.meta.main) await runPersistenceChild(process.argv.slice(2));
