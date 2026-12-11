import {
  readRebaselineRequest,
  readRebaselineReply,
  type RebaselineRequest,
  type RebaselineReply,
} from './rebaseline.js';
import {
  encodeRecoveryCommand,
  matchesRetainedAction,
  parseRecoveryCommand,
  parseRecoveryConfirmation,
  readRetainedSettlement,
  type RecoveryAction,
  type RecoveryConfirmation,
} from './recovery-action.js';
import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { win32 } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { z } from 'zod';
import { walRuntimePin } from '../wal-runtime.js';
import { decodeBatchReply, observationLimits, pipeDecoder } from './observation-protocol.js';
import {
  parsePublishedRecoveryReport,
  type PublishedRecoveryReport,
} from './recovery-inspection.js';
import { SyntheticObservationQueue } from './observation-queue.js';
import {
  encodeDurableMessage,
  parseDurableMessage,
  type DurableMessage,
} from './durable-receipt.js';

const stages = ['ATTESTING', 'ACQUIRING_OWNERSHIP', 'RECOVERING', 'READY'] as const;
const childFailures = [
  'RUNTIME_REJECTED',
  'PATH_REJECTED',
  'OWNER_REJECTED',
  'DATABASE_REJECTED',
  'STORAGE_PRESSURE',
  'PROTOCOL_REJECTED',
] as const;
const message = z.strictObject({
  v: z.literal(1),
  generation: z.uuid(),
  pid: z.number().int().positive().max(0xffffffff),
  type: z.enum([
    ...stages,
    'SHUTDOWN',
    'SHUTDOWN_COMPLETE',
    'DURABLE_PINNED',
    'STORAGE_WARNING',
    ...childFailures,
  ]),
});
type Message = z.infer<typeof message>;
type Phase = (typeof stages)[number] | 'STARTING';
export type LifecycleState = Phase | 'NOT_STARTED' | 'STOPPING' | 'FENCED' | 'STOPPED' | 'FAILED';
type Failure =
  | (typeof childFailures)[number]
  | 'SPAWN_FAILED'
  | 'DEADLINE'
  | 'DISCONNECTED'
  | 'UNEXPECTED_EXIT'
  | 'SYNTHETIC_FAILURE'
  | 'BATCH_ENCODING_REJECTED'
  | 'TERMINATION_UNCONFIRMED';
export const lifecycleFrameBytes = observationLimits.controlFrameBytes;
export const lifecycleDeadlines = {
  launch: 10_000,
  ownership: 2_000,
  recovery: 30_000,
  shutdown: 5_000,
  exitConfirmation: 2_000,
} as const;

export function encodeLifecycle(generation: string, pid: number, type: Message['type']): string {
  return JSON.stringify(message.parse({ v: 1, generation, pid, type })) + '\n';
}

export function decodeLifecycle(json: string) {
  return message.parse(JSON.parse(json));
}

export function lifecycleDecoder(receive: (value: Message) => void, reject: () => void) {
  return pipeDecoder(
    lifecycleFrameBytes,
    (kind, json) => {
      if (kind !== 'lifecycle') throw new Error('PROTOCOL_REJECTED');
      receive(decodeLifecycle(json));
    },
    reject,
  );
}

export interface PersistenceChildOptions {
  readonly executable: string;
  readonly directory: string;
  readonly addon: string;
  readonly durableQualification?: boolean;
  readonly settlementQualification?: boolean;
  readonly compactGapQualification?: boolean;
  readonly combinedEvidenceQualification?: boolean;
  readonly walQualification?: boolean;
  readonly walQualificationRoot?: string;
  readonly accountingRecoveryQualification?: 'surviving' | 'whole-host';
}

interface Dependencies {
  verifyExecutable?: (specification: LaunchSpecification, signal: AbortSignal) => Promise<boolean>;
  launch(specification: LaunchSpecification): ChildProcessWithoutNullStreams;
  schedule(callback: () => void, milliseconds: number): () => void;
}

interface LaunchSpecification {
  readonly executable: string;
  readonly expectedHash: string;
  readonly entry: string;
  readonly args: readonly string[];
  readonly cwd: string;
  readonly env: Readonly<NodeJS.ProcessEnv>;
}

function isExactWindowsExecutablePath(path: string): boolean {
  if (!/^[a-z]:\\/i.test(path) || !/\.exe$/i.test(path) || win32.normalize(path) !== path)
    return false;
  for (const character of path) {
    if (character.charCodeAt(0) < 32) return false;
  }
  return path
    .slice(3)
    .split('\\')
    .every(
      (segment) =>
        segment.length > 0 &&
        !/[<>:"/|?*]/.test(segment) &&
        !/[. ]$/.test(segment) &&
        !/^(?:con|prn|aux|nul|conin\$|conout\$|(?:com|lpt)[0-9\u00b9\u00b2\u00b3])(?:[ .]|$)/i.test(
          segment,
        ),
    );
}

async function verifyExecutable(
  specification: LaunchSpecification,
  signal: AbortSignal,
): Promise<boolean> {
  if (process.platform !== walRuntimePin.platform || process.arch !== walRuntimePin.architecture)
    return false;
  const hash = createHash('sha256');
  let bytes = 0;
  for await (const chunk of createReadStream(specification.executable, { signal })) {
    const buffer = chunk as Buffer;
    bytes += buffer.byteLength;
    if (bytes > 128 * 1024 * 1024) return false;
    hash.update(buffer);
  }
  return hash.digest('hex') === specification.expectedHash;
}

function launch(specification: LaunchSpecification): ChildProcessWithoutNullStreams {
  // Omit NODE_OPTIONS, inherited loader flags, provider configuration and all
  // other environment values. Only Windows and the fixture namespace need data.
  return spawn(specification.executable, [specification.entry, ...specification.args], {
    cwd: specification.cwd,
    shell: false,
    windowsHide: true,
    stdio: ['pipe', 'pipe', 'pipe'],
    env: specification.env,
  });
}

function schedule(callback: () => void, milliseconds: number): () => void {
  const timer = setTimeout(callback, milliseconds);
  return () => {
    clearTimeout(timer);
  };
}

export class PersistenceChildController {
  private readonly observations = new SyntheticObservationQueue();
  readonly #accountingEpoch = Object.freeze({ v: 1 as const, id: randomUUID() });
  #accountingTerminal:
    Readonly<{ seal: string; body: string; generation: string; sequence: number }> | undefined;
  private cancelFlush: (() => void) | undefined;
  private cancelBatch: (() => void) | undefined;
  private pendingWrite = false;
  private shutdownSent = false;
  private durablePinned = false;
  private pendingControl: DurableMessage | undefined;
  private settlementAuthorized = false;
  private processExited = false;
  private recoveryOnly = false;
  private recoveryAnnounced = false;
  #recoveryRequest: RecoveryAction | undefined;
  #rebaselineRequest: RebaselineRequest | undefined;
  #rebaselineReply: Readonly<RebaselineReply> | undefined;
  #resumed = false;
  #recoveryConfirmation: Readonly<RecoveryConfirmation> | undefined;
  #recoveryResult: PublishedRecoveryReport | undefined;
  private readonly options: PersistenceChildOptions;
  private child: ChildProcessWithoutNullStreams | undefined;
  private checking: AbortController | undefined;
  private phase: Phase = 'STARTING';
  private launchIdentity = '';
  #batchGeneration = '';
  #dispatchLaunch: string | undefined;
  private complete = false;
  private stopping = false;
  private fenced = false;
  private storageWarning = false;
  private cancelDeadline: (() => void) | undefined;
  private currentState: LifecycleState = 'NOT_STARTED';
  private currentFailure: Failure | undefined;

  constructor(
    options: PersistenceChildOptions,
    private readonly changed: () => void = () => undefined,
    private readonly dependencies: Dependencies = { verifyExecutable, launch, schedule },
  ) {
    const walQualification =
      options.settlementQualification === true &&
      options.combinedEvidenceQualification === true &&
      options.walQualification === true;
    this.options = Object.freeze({
      executable: options.executable,
      directory: options.directory,
      addon: options.addon,
      durableQualification: options.durableQualification === true,
      settlementQualification: options.settlementQualification === true,
      combinedEvidenceQualification:
        options.settlementQualification === true && options.combinedEvidenceQualification === true,
      walQualification,
      ...(walQualification && options.walQualificationRoot !== undefined
        ? { walQualificationRoot: options.walQualificationRoot }
        : {}),
      compactGapQualification:
        options.settlementQualification === true && options.compactGapQualification === true,
      ...(options.settlementQualification && options.accountingRecoveryQualification
        ? { accountingRecoveryQualification: options.accountingRecoveryQualification }
        : {}),
    });
  }

  get state(): LifecycleState {
    return this.currentState;
  }
  get failure(): Failure | undefined {
    return this.currentFailure;
  }
  get awaitingExit(): boolean {
    return this.child !== undefined;
  }

  get recoveryInspection() {
    return this.recoveryAnnounced ? this.#recoveryResult : undefined;
  }

  get recoveryConfirmation() {
    return this.#recoveryConfirmation;
  }

  get hostRecoveryAccounting() {
    const scope = this.options.accountingRecoveryQualification;
    if (!scope) return undefined;
    const inspection = this.recoveryInspection?.inspection;
    const settled = this.#accountingTerminal;
    const watermark =
      inspection?.status === 'AVAILABLE' && !inspection.unresolved ? inspection.watermark : null;
    const reconciledWatermark =
      this.state === 'READY' && inspection?.status === 'AVAILABLE'
        ? (settled?.sequence ?? watermark)
        : null;
    const historical =
      scope === 'whole-host' && inspection?.status === 'AVAILABLE'
        ? Object.freeze({
            generation: settled?.generation ?? inspection.generation,
            watermark: settled?.sequence ?? inspection.watermark,
            retainedTerminal: settled?.body ?? inspection.last,
            unresolved: settled ? null : inspection.unresolved,
          })
        : null;
    const phase =
      this.state === 'FAILED' || inspection?.status === 'UNAVAILABLE'
        ? 'RECOVERY_UNAVAILABLE'
        : this.#resumed
          ? 'RESUMED'
          : this.#rebaselineRequest
            ? 'REBASELINE_PENDING'
            : this.#recoveryRequest
              ? 'RECOVERY_ACTION_PENDING'
              : settled
                ? 'ELIGIBILITY_REBASELINE_PENDING'
                : this.#recoveryConfirmation?.terminal
                  ? 'ACCOUNTING_RECONCILIATION_PENDING'
                  : this.recoveryOnly
                    ? 'DURABLE_INSPECTION'
                    : 'NORMAL';
    return Object.freeze({
      epoch: this.#accountingEpoch,
      phase,
      historical,
      nextDurableSequence:
        reconciledWatermark !== null && reconciledWatermark < Number.MAX_SAFE_INTEGER
          ? reconciledWatermark + 1
          : null,
      reconciledSeal: settled?.seal ?? null,
      priorVolatileAccounting:
        scope === 'whole-host' ? ('UNAVAILABLE' as const) : ('SURVIVES' as const),
      externalLoss: 'UNKNOWN' as const,
    });
  }

  reconcileHostAccounting(
    epoch: string,
    confirmation: Readonly<RecoveryConfirmation>,
  ): 'RECONCILED' | 'ALREADY_RECONCILED' | 'REFUSED' {
    const scope = this.options.accountingRecoveryQualification;
    if (
      !scope ||
      epoch !== this.#accountingEpoch.id ||
      confirmation !== this.#recoveryConfirmation ||
      confirmation.launch !== this.launchIdentity ||
      !confirmation.terminal ||
      !this.child ||
      this.state !== 'READY' ||
      this.fenced ||
      this.stopping
    )
      return 'REFUSED';
    const terminal = readRetainedSettlement(confirmation.terminal, true);
    if (this.#accountingTerminal)
      return this.#accountingTerminal.seal === terminal.seal ? 'ALREADY_RECONCILED' : 'REFUSED';
    if (scope === 'surviving' && !this.observations.reconcileInterrupted(terminal))
      return 'REFUSED';
    this.#accountingTerminal = Object.freeze({
      seal: terminal.seal,
      body: confirmation.terminal,
      generation: terminal.generation,
      sequence: terminal.sequence,
    });
    this.changed();
    return 'RECONCILED';
  }

  requestRecovery(action: RecoveryAction): boolean {
    const child = this.child;
    if (
      !child ||
      !this.recoveryOnly ||
      this.state !== 'READY' ||
      this.stopping ||
      this.fenced ||
      this.processExited ||
      this.pendingWrite ||
      this.#recoveryRequest ||
      this.#rebaselineRequest ||
      child.stdin.writableNeedDrain
    )
      return false;
    const frame = encodeRecoveryCommand({
      v: 1,
      pid: process.pid,
      launch: this.launchIdentity,
      action,
    });
    this.#recoveryRequest = parseRecoveryCommand(frame.slice(1, -1)).action;
    this.#recoveryConfirmation = undefined;
    this.cancelBatch = this.dependencies.schedule(() => {
      if (this.child === child) this.fence('DEADLINE');
    }, lifecycleDeadlines.recovery);
    this.write(child, frame, false);
    return true;
  }

  get rebaselineConfirmation() {
    return this.#rebaselineReply;
  }

  requestRebaseline(
    input: Omit<RebaselineRequest, 'kind' | 'v' | 'launch' | 'pid' | 'epoch'>,
  ): boolean {
    const child = this.child;
    const report = this.recoveryInspection;
    const accounting = this.#accountingTerminal;
    if (
      !child ||
      !this.options.combinedEvidenceQualification ||
      !this.recoveryOnly ||
      this.state !== 'READY' ||
      this.stopping ||
      this.fenced ||
      this.processExited ||
      this.pendingWrite ||
      this.#recoveryRequest ||
      this.#rebaselineRequest ||
      child.stdin.writableNeedDrain ||
      this.observations.unresolved ||
      report?.schema !== 8 ||
      report.inspection.status !== 'AVAILABLE'
    )
      return false;
    if (
      accounting
        ? accounting.seal !== input.terminal ||
          accounting.generation !== input.generation ||
          accounting.sequence !== input.watermark
        : input.terminal !== null ||
          input.watermark !== 0 ||
          report.inspection.unresolved !== null ||
          report.inspection.generation !== null
    )
      return false;
    this.#rebaselineRequest = readRebaselineRequest({
      ...input,
      kind: 'REBASELINE',
      v: 1,
      launch: this.launchIdentity,
      pid: process.pid,
      epoch: this.#accountingEpoch.id,
    });
    this.#rebaselineReply = undefined;
    this.cancelBatch = this.dependencies.schedule(() => {
      if (this.child === child) this.fence('DEADLINE');
    }, lifecycleDeadlines.recovery);
    this.write(child, '!' + JSON.stringify(this.#rebaselineRequest) + '\n', false);
    return true;
  }

  #acceptRebaseline(child: ChildProcessWithoutNullStreams, json: string) {
    const pending = this.#rebaselineRequest;
    const result = readRebaselineReply(JSON.parse(json));
    if (
      result.launch !== pending?.launch ||
      result.pid !== child.pid ||
      result.authorization !== pending.authorization ||
      result.operation !== pending.operation ||
      result.generation !== pending.generation ||
      result.watermark !== pending.watermark ||
      result.session !== pending.session
    )
      throw new Error('PROTOCOL_REJECTED');
    if (result.result === 'COMPLETE') {
      this.observations.resetGeneration(result.watermark);
      this.#batchGeneration = result.generation;
      this.#dispatchLaunch = result.launch;
      this.durablePinned = false;
      this.recoveryOnly = false;
      this.#resumed = true;
    }
    this.cancelBatch?.();
    this.cancelBatch = undefined;
    this.#rebaselineRequest = undefined;
    this.#rebaselineReply = Object.freeze(result);
    this.changed();
  }

  #acceptRecoveryConfirmation(child: ChildProcessWithoutNullStreams, json: string) {
    const pending = this.#recoveryRequest;
    const value = parseRecoveryConfirmation(json);
    if (
      !pending ||
      value.launch !== this.launchIdentity ||
      value.pid !== child.pid ||
      value.authorization !== pending.authorization
    )
      throw new Error('PROTOCOL_REJECTED');
    if (value.terminal !== null) {
      const terminal = readRetainedSettlement(value.terminal, true);
      if (
        !matchesRetainedAction(terminal, pending) ||
        ((pending.kind === 'RECONCILE' || pending.kind === 'RECONCILE_LOSS') &&
          value.result !== 'PREVIOUSLY_SETTLED')
      )
        throw new Error('PROTOCOL_REJECTED');
    }
    this.cancelBatch?.();
    this.cancelBatch = undefined;
    this.#recoveryRequest = undefined;
    this.#recoveryConfirmation = value;
    this.changed();
  }

  get observationStatus() {
    return {
      ...this.observations.status(),
      ...(this.options.walQualification ? { storageWarning: this.storageWarning } : {}),
      pendingWrites: Number(this.pendingWrite),
      durablePinned: this.durablePinned,
      transportBackpressure: this.child?.stdin.writableNeedDrain ?? false,
    };
  }

  admitObservation(input: unknown) {
    const child = this.child;
    const result = this.observations.admit(
      input,
      () =>
        this.child === child &&
        this.state === 'READY' &&
        !this.stopping &&
        !this.fenced &&
        !this.durablePinned &&
        !this.recoveryOnly,
    );
    if (result === 'ACCEPTED') this.pump();
    return result;
  }

  start(): boolean {
    return (
      !this.recoveryOnly &&
      this.options.accountingRecoveryQualification !== 'whole-host' &&
      this.startChild()
    );
  }

  startRecovery(): boolean {
    if (
      !this.options.settlementQualification ||
      this.child ||
      this.checking ||
      (!this.processExited &&
        !this.recoveryOnly &&
        this.options.accountingRecoveryQualification !== 'whole-host')
    )
      return false;
    if (this.#resumed) {
      this.#resumed = false;
      this.#accountingTerminal = undefined;
    }
    this.recoveryOnly = true;
    return this.startChild();
  }

  private startChild(): boolean {
    if (this.child || this.checking || !['NOT_STARTED', 'STOPPED', 'FAILED'].includes(this.state))
      return false;
    this.launchIdentity = randomUUID();
    this.#dispatchLaunch =
      !this.recoveryOnly &&
      (this.options.accountingRecoveryQualification ||
        this.options.compactGapQualification ||
        this.options.combinedEvidenceQualification)
        ? this.launchIdentity
        : undefined;
    if (this.#dispatchLaunch === undefined) this.#batchGeneration = this.launchIdentity;
    else if (!this.#batchGeneration) this.#batchGeneration = randomUUID();
    if (!this.recoveryOnly) this.observations.resetGeneration();
    this.#recoveryResult = undefined;
    this.#recoveryConfirmation = undefined;
    this.#rebaselineReply = undefined;
    this.recoveryAnnounced = false;
    this.shutdownSent = false;
    this.durablePinned = false;
    this.processExited = false;
    this.phase = 'STARTING';
    this.complete = this.fenced = this.stopping = false;
    this.currentFailure = undefined;
    this.storageWarning = false;
    if (!isExactWindowsExecutablePath(this.options.executable)) {
      this.currentFailure = 'SPAWN_FAILED';
      this.transition('FAILED');
      return false;
    }
    const temp = this.options.walQualificationRoot ?? tmpdir();
    if (this.options.walQualificationRoot !== undefined && !/^[A-Za-z]:\\/.test(temp)) {
      this.currentFailure = 'PATH_REJECTED';
      this.transition('FAILED');
      return false;
    }
    const specification: LaunchSpecification = Object.freeze({
      executable: this.options.executable,
      expectedHash: walRuntimePin.executableSha256,
      entry: fileURLToPath(new URL('./child-entry.js', import.meta.url)),
      args: Object.freeze([
        this.launchIdentity,
        String(process.pid),
        this.options.directory,
        this.options.addon,
        ...(this.recoveryOnly
          ? [this.options.walQualification ? 'wal-recovery' : 'recovery']
          : this.options.settlementQualification
            ? [
                this.options.combinedEvidenceQualification
                  ? this.options.walQualification
                    ? 'wal-settlement'
                    : 'combined-settlement'
                  : this.options.compactGapQualification
                    ? 'compact-settlement'
                    : 'settlement',
              ]
            : this.options.durableQualification
              ? ['durable']
              : []),
        ...(this.#dispatchLaunch === undefined ? [] : [this.#batchGeneration]),
      ]),
      cwd: process.cwd(),
      env: Object.freeze({ SystemRoot: process.env.SystemRoot, TEMP: temp, TMP: temp }),
    });
    this.deadline(lifecycleDeadlines.launch, () => {
      if (this.checking) this.failVerification('DEADLINE');
      else this.fence('DEADLINE');
    });
    const verify = this.dependencies.verifyExecutable;
    if (!verify) return this.spawnChild(specification);
    const checking = new AbortController();
    this.checking = checking;
    void verify(specification, checking.signal).then(
      (valid) => {
        if (this.checking !== checking) return;
        if (!valid) {
          this.failVerification('RUNTIME_REJECTED');
          return;
        }
        this.checking = undefined;
        this.spawnChild(specification);
      },
      () => {
        if (this.checking === checking) this.failVerification('RUNTIME_REJECTED');
      },
    );
    this.transition('STARTING');
    return true;
  }

  private failVerification(failure: Failure): void {
    const checking = this.checking;
    this.checking = undefined;
    checking?.abort();
    this.cancelDeadline?.();
    this.currentFailure = failure;
    this.transition('FAILED');
  }

  private spawnChild(specification: LaunchSpecification): boolean {
    const previous = this.currentState;
    let child: ChildProcessWithoutNullStreams;
    let reportedFailure = false;
    try {
      child = this.dependencies.launch(specification);
      this.child = child;
    } catch {
      this.cancelDeadline?.();
      this.currentFailure = 'SPAWN_FAILED';
      this.transition('FAILED');
      return false;
    }
    child.stderr.resume();
    child.stderr.on('error', () => undefined);
    child.on('error', () => {
      reportedFailure = true;
      if (this.child === child) this.fence(child.pid ? 'DISCONNECTED' : 'SPAWN_FAILED');
    });
    child.once('close', () => {
      // A spawn failure has no process and may never emit exit.
      if (!child.pid && reportedFailure && this.child === child) this.exited(null);
    });
    // Observe the OS exit independently of any claim received over the pipe.
    child.once('exit', (code) => {
      if (this.child === child) {
        this.processExited = true;
        if (!this.stopping || this.fenced || code !== 0) this.exited(code);
        else {
          // Node can deliver exit before final stdout bytes. The shutdown
          // deadline still bounds the wait for eof and the close acknowledgement.
          child.once('close', () => {
            if (this.child === child) this.exited(code);
          });
        }
      }
    });
    const decoder = pipeDecoder(
      lifecycleFrameBytes,
      (kind, json) => {
        if (this.child !== child || this.fenced) return;
        if (kind === 'lifecycle') this.receive(child, decodeLifecycle(json));
        else if (kind === 'durable') this.receiveDurable(child, parseDurableMessage(json));
        else if (kind === 'recovery') {
          if (this.#rebaselineRequest) {
            this.#acceptRebaseline(child, json);
            return;
          }
          if (this.#resumed && this.#rebaselineReply) {
            const reply = readRebaselineReply(JSON.parse(json));
            if (JSON.stringify(reply) !== JSON.stringify(this.#rebaselineReply))
              throw new Error('PROTOCOL_REJECTED');
            return;
          }
          if (this.#recoveryRequest) {
            this.#acceptRecoveryConfirmation(child, json);
            return;
          }
          const value = parsePublishedRecoveryReport(json);
          if (
            !this.recoveryOnly ||
            this.#recoveryResult ||
            this.phase !== 'RECOVERING' ||
            value.pid !== child.pid ||
            value.launch !== this.launchIdentity
          )
            throw new Error('PROTOCOL_REJECTED');
          this.#recoveryResult = value;
        } else this.receiveBatch(child, json);
      },
      () => {
        if (this.child === child) this.fence('PROTOCOL_REJECTED');
      },
    );
    child.stdout.on('data', (chunk: Buffer) => {
      decoder.push(chunk);
      if (this.child === child && !this.fenced) this.pump();
    });
    child.stdout.once('end', () => {
      decoder.finish();
      if (this.child === child && !this.complete) this.fence('DISCONNECTED');
    });
    child.stdout.on('error', () => {
      if (this.child === child) this.fence('DISCONNECTED');
    });
    child.stdin.on('error', () => {
      if (this.child === child) this.fence('DISCONNECTED');
    });
    child.stdin.on('drain', () => {
      if (this.child === child && !this.fenced) this.pump();
    });
    child.stdin.once('close', () => {
      if (this.child === child && !this.stopping) this.fence('DISCONNECTED');
    });
    if (previous !== 'STARTING') this.transition('STARTING');
    return true;
  }

  stop(): void {
    if (this.checking) {
      const checking = this.checking;
      this.checking = undefined;
      this.cancelDeadline?.();
      checking.abort();
      this.transition('STOPPING');
      this.transition('STOPPED');
      return;
    }
    if (!this.child || this.stopping || this.fenced) return;
    this.stopping = true;
    this.cancelFlush?.();
    this.cancelFlush = undefined;
    this.observations.abandonWaiting();
    this.cancelBatch?.();
    this.cancelBatch = undefined;
    this.deadline(lifecycleDeadlines.shutdown, () => {
      this.fence('DEADLINE');
    });
    this.transition('STOPPING');
    this.pump();
  }

  private pump(flush = false): void {
    const child = this.child;
    if (
      !child ||
      this.fenced ||
      this.processExited ||
      this.pendingWrite ||
      child.stdin.writableNeedDrain
    )
      return;
    const control = this.pendingControl;
    if (control) {
      this.pendingControl = undefined;
      if (control.kind === 'SETTLE') this.settlementAuthorized = true;
      this.write(child, encodeDurableMessage(control), false);
      return;
    }
    if (
      this.#recoveryRequest ||
      this.#rebaselineRequest ||
      (this.observations.hasFlight && !this.durablePinned)
    )
      return;
    if (this.stopping) {
      if (!this.shutdownSent) {
        if (!child.stdin.writable) {
          this.fence('DISCONNECTED');
          return;
        }
        try {
          child.stdin.end(encodeLifecycle(this.launchIdentity, process.pid, 'SHUTDOWN'));
          this.shutdownSent = true;
        } catch {
          this.fence('DISCONNECTED');
        }
      }
      return;
    }
    if (
      this.state !== 'READY' ||
      this.durablePinned ||
      !this.observations.hasWaiting ||
      this.observations.unresolved
    )
      return;
    if (!flush && !this.observations.fullBatch) {
      this.cancelFlush ??= this.dependencies.schedule(() => {
        if (this.child !== child) return;
        this.cancelFlush = undefined;
        this.pump(true);
      }, observationLimits.flushMs);
      return;
    }
    this.cancelFlush?.();
    this.cancelFlush = undefined;
    let frame: string;
    try {
      frame = this.observations.dispatch(process.pid, this.#batchGeneration, this.#dispatchLaunch);
    } catch {
      this.fence('BATCH_ENCODING_REJECTED');
      return;
    }
    this.settlementAuthorized = false;
    this.watchReceipt(child);
    this.write(child, frame, true);
  }

  private write(child: ChildProcessWithoutNullStreams, frame: string, batch: boolean) {
    this.pendingWrite = true;
    try {
      child.stdin.write(frame, (error) => {
        if (this.child !== child || this.fenced) return;
        this.pendingWrite = false;
        if (error) this.fence('DISCONNECTED');
        else {
          if (batch) this.observations.writeFinished();
          this.pump();
        }
      });
    } catch {
      this.fence('DISCONNECTED');
    }
  }

  private expectReply(
    child: ChildProcessWithoutNullStreams,
    retry: () => DurableMessage | undefined,
  ) {
    this.cancelBatch?.();
    this.cancelBatch = this.dependencies.schedule(() => {
      if (this.child !== child) return;
      const message = retry();
      if (!message || this.pendingControl) {
        this.fence('DEADLINE');
        return;
      }
      this.pendingControl = message;
      this.expectReply(child, () => undefined);
      this.pump();
    }, observationLimits.terminalMs);
  }

  private watchReceipt(child: ChildProcessWithoutNullStreams) {
    this.expectReply(child, () => {
      const identity = this.observations.receiptRequest();
      return this.options.settlementQualification && identity
        ? { kind: 'RECEIPT_REQUEST', pid: process.pid, identity }
        : undefined;
    });
  }

  private receiveDurable(child: ChildProcessWithoutNullStreams, value: DurableMessage) {
    if (
      !this.options.settlementQualification ||
      this.durablePinned ||
      value.pid !== child.pid ||
      this.processExited ||
      this.shutdownSent ||
      (this.state !== 'READY' && this.state !== 'STOPPING')
    )
      throw new Error('PROTOCOL_REJECTED');
    if (value.kind === 'ACK') {
      if (value.receipt.generation !== this.#batchGeneration) throw new Error('PROTOCOL_REJECTED');
      if (this.observations.acknowledge(value.receipt) === 'DUPLICATE') return;
      const pending = this.observations.status().pendingSettlement;
      if (!pending) throw new Error('PROTOCOL_REJECTED');
      const { generation, sequence, digest, count, bytes, receipt } = pending;
      const settlement: DurableMessage = {
        kind: 'SETTLE',
        pid: process.pid,
        identity: { generation, sequence, digest, count, bytes, receipt },
      };
      this.pendingControl = settlement;
      this.expectReply(child, () => settlement);
    } else if (value.kind === 'SETTLED') {
      if (value.identity.generation !== this.#batchGeneration) throw new Error('PROTOCOL_REJECTED');
      if (this.observations.confirm(value.identity, value.seal, this.settlementAuthorized)) {
        this.cancelBatch?.();
        this.cancelBatch = undefined;
        this.pendingControl = undefined;
      }
    } else throw new Error('PROTOCOL_REJECTED');
  }

  private receiveBatch(child: ChildProcessWithoutNullStreams, json: string): void {
    const reply = decodeBatchReply(json);
    if (
      reply.pid !== child.pid ||
      reply.launch !== this.#dispatchLaunch ||
      (this.state !== 'READY' && this.state !== 'STOPPING')
    )
      throw new Error('PROTOCOL_REJECTED');
    if (
      this.durablePinned ||
      (this.options.settlementQualification
        ? reply.type !== 'BATCH_RECEIVED'
        : this.options.durableQualification
          ? reply.type !== 'BATCH_RECEIVED' && reply.type !== 'DURABLE_EFFECTS_RECORDED'
          : reply.type === 'DURABLE_EFFECTS_RECORDED')
    )
      throw new Error('PROTOCOL_REJECTED');
    const result = this.observations.receive(reply);
    if (result === 'PINNED') {
      this.durablePinned = true;
      this.observations.abandonWaiting();
      this.cancelBatch?.();
      this.cancelBatch = undefined;
    }
    if (result === 'FAILED') this.fence('SYNTHETIC_FAILURE');
    if (result === 'TERMINAL') {
      this.cancelBatch?.();
      this.cancelBatch = undefined;
    }
  }

  private receive(child: ChildProcessWithoutNullStreams, value: Message): void {
    if (value.generation !== this.launchIdentity || value.pid !== child.pid || this.complete) {
      this.fence('PROTOCOL_REJECTED');
      return;
    }
    if (childFailures.some((failure) => failure === value.type)) {
      this.fence(value.type as (typeof childFailures)[number]);
      return;
    }
    if (
      value.type === 'STORAGE_WARNING' &&
      this.options.walQualification &&
      this.phase === 'READY'
    ) {
      this.storageWarning = true;
      this.changed();
      return;
    }
    if (
      value.type === 'DURABLE_PINNED' &&
      (this.options.durableQualification || this.options.settlementQualification) &&
      this.phase === 'RECOVERING' &&
      !this.durablePinned
    ) {
      this.durablePinned = true;
      return;
    }
    if (value.type === 'SHUTDOWN_COMPLETE') {
      if (
        this.state !== 'STOPPING' ||
        !this.shutdownSent ||
        this.phase === 'STARTING' ||
        (this.observations.hasFlight && !this.durablePinned) ||
        this.pendingWrite ||
        child.stdin.writableNeedDrain
      ) {
        this.fence('PROTOCOL_REJECTED');
        return;
      }
      this.complete = true;
      return;
    }
    const next = stages[this.phase === 'STARTING' ? 0 : stages.indexOf(this.phase) + 1];
    if (
      !next ||
      value.type !== next ||
      (next === 'READY' && this.recoveryOnly && (!this.#recoveryResult || !this.durablePinned))
    ) {
      this.fence('PROTOCOL_REJECTED');
      return;
    }
    this.phase = next;
    if (this.stopping) return;
    if (next === 'ACQUIRING_OWNERSHIP')
      this.deadline(lifecycleDeadlines.ownership, () => {
        this.fence('DEADLINE');
      });
    if (next === 'RECOVERING')
      this.deadline(lifecycleDeadlines.recovery, () => {
        this.fence('DEADLINE');
      });
    if (next === 'READY') {
      this.recoveryAnnounced = this.recoveryOnly;
      this.cancelDeadline?.();
    }
    this.transition(next);
  }

  private fence(failure: Failure): void {
    const child = this.child;
    if (!child || this.fenced) return;
    this.fenced = true;
    this.recoveryAnnounced = false;
    this.interruptObservations();
    this.currentFailure = failure;
    child.stdin.destroy();
    child.stdout.destroy();
    if (this.processExited) {
      this.transition('FENCED');
      this.exited(null);
      return;
    }
    this.deadline(lifecycleDeadlines.exitConfirmation, () => {
      this.currentFailure = 'TERMINATION_UNCONFIRMED';
      this.transition('FAILED');
    });
    try {
      child.kill('SIGKILL');
    } catch {
      /* The exit deadline still applies. */
    }
    this.transition('FENCED');
  }

  private exited(code: number | null): void {
    const graceful =
      code === 0 &&
      this.complete &&
      this.shutdownSent &&
      this.stopping &&
      !this.fenced &&
      (!this.observations.hasFlight || this.durablePinned) &&
      !this.pendingWrite;
    this.interruptObservations();
    this.child?.stdin.destroy();
    this.child = undefined;
    this.cancelDeadline?.();
    if (graceful) {
      this.transition('STOPPED');
    } else {
      this.currentFailure ??= 'UNEXPECTED_EXIT';
      this.transition('FAILED');
    }
  }

  private interruptObservations(): void {
    this.cancelFlush?.();
    this.cancelBatch?.();
    this.cancelFlush = this.cancelBatch = undefined;
    this.pendingWrite = false;
    this.pendingControl = undefined;
    this.#recoveryRequest = undefined;
    this.#rebaselineRequest = undefined;
    this.observations.interrupt();
  }

  private deadline(milliseconds: number, callback: () => void): void {
    this.cancelDeadline?.();
    this.cancelDeadline = this.dependencies.schedule(callback, milliseconds);
  }

  private transition(state: LifecycleState): void {
    this.currentState = state;
    this.changed();
  }
}
