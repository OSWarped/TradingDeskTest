import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { setTimeout as delay } from 'node:timers/promises';
import { expect, test } from 'vitest';
import { loadMonitorConfig } from '../../src/config/monitor-config.js';
import { loadProviderConfig } from '../../src/config/provider-config.js';
import type { MarketObservation } from '../../src/core/contracts/market-stream.js';
import { normalizeFrame, decodeFrame } from '../../src/infrastructure/alpaca/stream-events.js';
import { PersistenceChildController } from '../../src/infrastructure/persistence/child-controller.js';
import { inspectDurable } from '../../src/infrastructure/persistence/durable-intent.js';
import {
  parseDurableMessage,
  readReceipt,
  readLast,
  receiptIdentity,
  type DurableReceipt,
} from '../../src/infrastructure/persistence/durable-receipt.js';
import {
  observationLimits,
  encodeObservation,
} from '../../src/infrastructure/persistence/observation-protocol.js';
import { type Effect } from '../../src/infrastructure/persistence/effect-plan.js';
import {
  guardedTables,
  type GuardedTable,
  type Cell,
} from '../../src/infrastructure/persistence/guarded-schema.js';
import { withReceiptMonitorFixture } from '../../src/infrastructure/sqlite-monitor-store.js';
import type { DispatchIntent } from '../../src/infrastructure/wal-receipts.js';
import { walRuntimePin } from '../../src/infrastructure/wal-runtime.js';

const actual = test.runIf(process.platform === 'win32' && process.version === walRuntimePin.node);
const ready = '2026-12-04T14:00:00.000000000Z';
const symbols = ['SPY', 'IWM', 'QQQ'];
const threshold = { symbol: 'SPY', threshold: '11' } as const;
const config = {
  ...loadMonitorConfig(loadProviderConfig({}), { MARKET_STREAM_SYMBOLS: symbols.join(',') }),
  condition: threshold,
};
const fixture = () => mkdtempSync(join(realpathSync.native(tmpdir()), 'td-w01-w03d'));
const dbLeaf = 'market-monitor.qualification.db';
const conditionIdless = 'trigger_id,detected,symbol,direction';
const day = '2026-12-04T';
const instant = (clock: string) => day + clock + 'Z';

function event(
  n: number,
  kind: 'quote' | 'trade',
  observedAt: string,
  {
    receivedAt = instant('14:09:00.000000000'),
    symbol = 'SPY',
    price = 10,
    session = 'active',
  } = {},
): MarketObservation {
  const common = {
    T: kind === 'quote' ? 'q' : 't',
    S: symbol,
    z: 'A',
    t: observedAt.slice(0, 19) + 'Z',
    c: [],
  };
  const source =
    kind === 'quote'
      ? { ...common, bp: price, ap: price + 1, bs: 1, as: 1, bx: 'V', ax: 'V' }
      : { ...common, i: n, p: price, s: 1, x: 'V' };
  const item = normalizeFrame(
    decodeFrame(JSON.stringify([source])),
    new Set(symbols),
    session,
    receivedAt,
  ).observations[0];
  if (!item) throw new Error('W03E fixture could not normalize observation ' + String(n));
  // Preserve the exact selected representation, independently of provider normalization.
  return {
    ...item,
    id: ('observation-' + String(n)) as MarketObservation['id'],
    identity: 'identity-' + String(n),
    observedAt,
    receivedAt,
  };
}

function duplicate(original: MarketObservation, n: number): MarketObservation {
  return {
    ...original,
    id: ('delivery-' + String(n)) as MarketObservation['id'],
    correlationId: ('repeat-' + String(n)) as MarketObservation['correlationId'],
    receivedAt: instant('14:10:00.000000000'),
  };
}

function snapshot(db: DatabaseSync) {
  const payloadRows = (table: 'observations' | 'latest', order: string) =>
    db
      .prepare('SELECT * FROM ' + table + ' ORDER BY ' + order)
      .all()
      .map((row): Record<string, unknown> => {
        if (typeof row.payload !== 'string') throw new Error('W03E missing row payload');
        return { ...row, payload: JSON.parse(row.payload) as unknown };
      });
  return {
    observations: payloadRows('observations', 'id'),
    latest: payloadRows('latest', 'symbol,kind'),
    sessions: db.prepare('SELECT * FROM sessions ORDER BY id').all(),
    gaps: db.prepare('SELECT * FROM gaps ORDER BY id').all(),
    conditionState: db.prepare('SELECT * FROM condition_state ORDER BY symbol').all(),
    conditions: db
      .prepare('SELECT ' + conditionIdless + ' FROM conditions ORDER BY trigger_id')
      .all(),
  };
}

function loadSeed(db: DatabaseSync): Effect[] {
  const tables: GuardedTable[] = [
    'sessions',
    'gaps',
    'latest',
    'observations',
    'condition_state',
    'conditions',
  ];
  return tables.flatMap((table) =>
    db
      .prepare('SELECT * FROM ' + table + ' ORDER BY 1')
      .all()
      .map((row) => {
        const after = guardedTables[table][0].split(' ').map((column) => {
          const value = row[column];
          if (value !== null && typeof value !== 'number' && typeof value !== 'string')
            throw new Error('W03E invalid seed row');
          return value satisfies Cell;
        });
        return { table, operation: 'INSERT' as const, input: null, before: null, after };
      }),
  );
}

async function until(check: () => boolean) {
  const deadline = performance.now() + 10_000;
  while (!check()) {
    if (performance.now() > deadline) throw new Error('W03E qualification deadline');
    await delay(5);
  }
}

interface SettlementGate {
  release: () => void;
}
function launch(directory: string, initialized: readonly Effect[]) {
  const addon = process.env.TD_QUALIFICATION_OWNER_ADDON;
  if (!addon) throw new Error('Missing qualification addon');
  const entry = new URL('../../dist/infrastructure/persistence/child-entry.js', import.meta.url)
    .href;
  const source = `
    import {runPersistenceChild} from ${JSON.stringify(entry)};
    const initialized = ${JSON.stringify(initialized)};
    await runPersistenceChild(process.argv.slice(1),undefined,{
      durableBootstrap(apply){ if(initialized.length)apply(initialized); },
      durableCondition:${JSON.stringify(threshold)},
    });
  `;
  let child: ChildProcessWithoutNullStreams | undefined;
  let gate: SettlementGate | undefined;
  let flush: (() => void) | undefined;
  let ack: DurableReceipt | undefined;
  const host = new PersistenceChildController(
    {
      directory,
      addon,
      executable: process.execPath,
      settlementQualification: true,
    },
    () => undefined,
    {
      launch(spec) {
        child = spawn(
          spec.executable,
          ['--input-type=module', '--eval', source, '--', ...spec.args],
          {
            cwd: spec.cwd,
            env: spec.env,
            windowsHide: true,
            stdio: ['pipe', 'pipe', 'pipe'],
          },
        );
        const pipe = child.stdin;
        const native = pipe.write.bind(pipe);
        type Callback = (error?: Error | null) => void;
        pipe.write = (
          chunk: unknown,
          encoding?: BufferEncoding | Callback,
          callback?: Callback,
        ) => {
          const write = () =>
            typeof encoding === 'string'
              ? native(chunk, encoding, callback)
              : native(chunk, encoding);
          if (typeof chunk === 'string' && chunk.startsWith('#{"kind":"SETTLE"')) {
            if (gate) throw new Error('W03E repeated authorization before hold released');
            gate = {
              release: () => {
                gate = undefined;
                write();
              },
            };
            return true;
          }
          return write();
        };
        let text = '';
        child.stdout.on('data', (chunk: Buffer) => {
          text += chunk.toString();
          const lines = text.split('\n');
          text = lines.pop() ?? '';
          for (const line of lines)
            if (line.startsWith('#')) {
              const message = parseDurableMessage(line.slice(1));
              if (message.kind === 'ACK') ack = message.receipt;
            }
        });
        return child;
      },
      schedule(run, ms) {
        if (ms === observationLimits.flushMs) {
          flush = run;
          return () => {
            if (flush === run) flush = undefined;
          };
        }
        const timer = setTimeout(run, ms);
        return () => {
          clearTimeout(timer);
        };
      },
    },
  );
  return {
    host,
    flush() {
      flush?.();
    },
    release() {
      gate?.release();
    },
    held() {
      return gate !== undefined;
    },
    ack() {
      return ack;
    },
    terminate() {
      child?.kill('SIGKILL');
    },
  };
}

function withCandidate<T>(dir: string, read: (db: DatabaseSync) => T): T {
  const db = new DatabaseSync(join(dir, dbLeaf), { readOnly: true });
  try {
    return read(db);
  } finally {
    db.close();
  }
}

function inspectCandidate(db: DatabaseSync) {
  const prepare = db.prepare.bind(db);
  const slot = inspectDurable(prepare, true);
  const receipt = prepare('SELECT body FROM durable_receipt WHERE slot=1').get()?.body;
  const last = prepare('SELECT body FROM durable_last WHERE slot=1').get()?.body;
  const count = (table: string) => prepare('SELECT count(*) AS n FROM ' + table).get()?.n;
  return {
    slot,
    receipt: receipt === undefined ? undefined : readReceipt(receipt),
    last: last === undefined ? undefined : readLast(last),
    journal: count('guard_journal'),
    journalTypes: prepare('SELECT table_name,op FROM guard_journal ORDER BY ordinal LIMIT 865')
      .all()
      .map((row) => [row.table_name, row.op]),
    input: count('durable_input'),
    catalog: count('guard_catalog'),
    context: count('guard_context'),
    permit: count('guard_permit'),
  };
}

function snapshotDiff(
  reference: ReturnType<typeof snapshot>,
  candidate: ReturnType<typeof snapshot>,
  label: string,
) {
  for (const field of Object.keys(reference) as (keyof typeof reference)[]) {
    expect(candidate[field].length, label + ' ' + field + ' row count').toBe(
      reference[field].length,
    );
    for (const [ordinal, expected] of reference[field].entries())
      expect(candidate[field][ordinal], label + ' ' + field + ' row ' + String(ordinal)).toEqual(
        expected,
      );
  }
}

function conservation(host: PersistenceChildController) {
  const s = host.observationStatus;
  expect(s.admitted).toBe(
    BigInt(s.queued + s.forming + s.inFlight + s.childReceived) +
      s.uncertain +
      s.abandoned +
      s.rejectedDispatch +
      s.syntheticCompleted +
      s.durableAcknowledged,
  );
  expect(s.pendingWrites).toBeLessThanOrEqual(1);
}

interface Expected {
  readonly inserted?: number;
  readonly prior?: number;
  readonly duplicate?: number;
  readonly late?: number;
  readonly eligible?: number;
  readonly advanced?: number;
  readonly gaps?: number;
  readonly conditions?: number;
  readonly latest?: string | null;
}
interface Batch {
  readonly name: string;
  readonly items: readonly MarketObservation[];
  readonly expected?: Expected;
  readonly expectedJournal?: readonly (readonly [GuardedTable, Effect['operation']])[];
  readonly identityConflict?: boolean;
  readonly expectedLoss?: Partial<DispatchIntent['losses'][number]>;
}
interface DifferentialResult {
  readonly state: ReturnType<typeof snapshot>;
  readonly receipts: readonly DurableReceipt[];
  readonly lastEpoch: number;
}

async function observeBatches(
  name: string,
  batches: readonly Batch[],
  seedCondition = false,
  activeReady = ready,
): Promise<DifferentialResult> {
  const dir = fixture();
  try {
    return await withReceiptMonitorFixture(
      config,
      async ({ path, reopen }) => {
        const refStore = reopen();
        refStore.sessionStarted('previous', instant('13:50:00.000000000'));
        refStore.sessionReady('previous', instant('13:50:00.000000000'));
        if (seedCondition) {
          const source = refStore.receiptFixture;
          if (!source) throw new Error('Missing W03E reference seed control');
          const initialRun = source.activate();
          const input = [
            event(90, 'trade', instant('13:55:00.000000000'), {
              receivedAt: instant('13:55:01.000000000'),
              session: 'previous',
              price: 12,
            }),
          ];
          const initialIntent = source.reserve(initialRun, 1, input);
          expect(source.commit(initialRun, 1, input)).toMatchObject({ accepted: 1, conditions: 0 });
          source.settle(initialIntent);
        }
        refStore.sessionEnded('previous', instant('13:59:00.000000000'), 'disconnected', undefined);
        refStore.sessionStarted('active', ready);
        refStore.sessionReady('active', activeReady);
        refStore.invalidate(symbols, 'disconnected', ready, undefined, undefined);
        const ref = refStore.receiptFixture;
        if (!ref) throw new Error('Missing W03E reference');
        const run = ref.activate();
        const reference = new DatabaseSync(path, { readOnly: true });
        if (seedCondition) {
          expect(snapshot(reference).conditionState).toEqual([
            { symbol: 'SPY', threshold: '11', side: 1, armed: 0 },
          ]);
          expect(snapshot(reference).latest).toMatchObject([
            { symbol: 'SPY', kind: 'trade', uncertain: 1 },
          ]);
        }
        const candidate = launch(dir, loadSeed(reference));
        const { host } = candidate;
        const receipts: DurableReceipt[] = [];
        let total = 0;
        let inserted = 0;
        let epoch = 0;
        let lastEpoch = 0;
        try {
          expect(host.start(), name).toBe(true);
          await until(() => host.state === 'READY' || host.state === 'FAILED');
          expect(host.state, host.failure).toBe('READY');
          snapshotDiff(snapshot(reference), withCandidate(dir, snapshot), name + ' initial');
          for (const [ordinal, batch] of batches.entries()) {
            const sequence = ordinal + 1;
            const label = name + ' batch ' + String(sequence) + ' ' + batch.name;
            const intent = ref.reserve(run, sequence, batch.items);
            const referenceReceipt = ref.commit(run, sequence, batch.items);
            const projected = snapshot(reference);
            if (batch.identityConflict) {
              for (const item of batch.items)
                expect(host.admitObservation(item), label).toBe('ACCEPTED');
              candidate.flush();
              await until(() => !host.awaitingExit);
              expect(host.failure, label).toBe('DATABASE_REJECTED');
              expect(referenceReceipt, label).toMatchObject({ accepted: 0, duplicates: 1 });
              expect(withCandidate(dir, inspectCandidate), label).toMatchObject({
                slot: { watermark: ordinal, intent: null },
                journal: 0,
                input: 0,
                receipt: undefined,
              });
              expect(host.observationStatus, label).toMatchObject({
                durableAcknowledged: BigInt(total),
                uncertain: 1n,
              });
              conservation(host);
              ref.settle(intent);
              const state = withCandidate(dir, snapshot);
              snapshotDiff(projected, state, label);
              return { state, receipts, lastEpoch };
            }
            for (const item of batch.items)
              expect(host.admitObservation(item), label).toBe('ACCEPTED');
            candidate.flush();
            await until(() => candidate.held() || host.state === 'FAILED');
            expect(host.state, label + ' ' + (host.failure ?? '')).toBe('READY');
            conservation(host);
            const pending = withCandidate(dir, inspectCandidate);
            const ack = candidate.ack();
            expect(pending.slot.intent?.phase, label).toBe('EFFECTS');
            expect(pending.slot.watermark, label).toBe(ordinal);
            expect(pending.receipt, label).toEqual(ack);
            if (!ack) throw new Error(label + ' missing ACK');
            const body = '[' + batch.items.map(encodeObservation).join(',') + ']';
            const digest = createHash('sha256').update(body).digest('hex');
            expect(ack, label).toMatchObject({
              sequence,
              count: batch.items.length,
              bytes: Buffer.byteLength(body),
              digest,
              binding: pending.slot.intent?.binding,
              seal: pending.slot.intent?.seal,
              tx: pending.slot.intent?.tx,
              effect: pending.slot.intent?.evidence,
            });
            expect(host.observationStatus.pendingSettlement?.receipt, label).toBe(
              receiptIdentity(ack).receipt,
            );
            expect(ack.counters, label).toMatchObject({
              inserted: referenceReceipt.accepted,
              late: referenceReceipt.late,
              conditions: referenceReceipt.conditions,
            });
            const quoteInputs = batch.items.filter((item) => item.kind === 'quote').length;
            expect(ack.counters.quote, label + ' quote inputs').toBe(quoteInputs);
            expect(ack.counters.trade, label + ' trade inputs').toBe(
              batch.items.length - quoteInputs,
            );
            const newRows = projected.observations.filter((row) =>
              pending.slot.plan?.outcomes.some(
                (outcome) => outcome.outcome === 'inserted' && outcome.row === row.id,
              ),
            );
            expect(
              newRows.filter((row) => row.kind === 'quote'),
              label + ' inserted quotes',
            ).toHaveLength(referenceReceipt.quotes);
            expect(
              newRows.filter((row) => row.kind === 'trade'),
              label + ' inserted trades',
            ).toHaveLength(referenceReceipt.trades);
            expect(ack.counters.prior + ack.counters.duplicate, label + ' total duplicates').toBe(
              referenceReceipt.duplicates,
            );
            expect(ack.counters.latest, label + ' receipt latest').toBe(
              referenceReceipt.latestObservedAt,
            );
            if (batch.expectedLoss) {
              expect(intent.losses, label + ' reference loss extrema').toMatchObject([
                batch.expectedLoss,
              ]);
              const lossEvidence = JSON.parse(pending.slot.intent?.lossGroups ?? '') as {
                groups: DispatchIntent['losses'];
              };
              expect(lossEvidence.groups, label + ' candidate loss extrema').toMatchObject([
                batch.expectedLoss,
              ]);
            }
            if (batch.expected)
              expect(ack.counters, label + ' independent outcome').toMatchObject(batch.expected);
            expect(pending.slot.plan?.outcomes, label + ' outcome cardinality').toHaveLength(
              batch.items.length,
            );
            expect(pending.slot.plan?.effects, label + ' journal cardinality').toHaveLength(
              Number(pending.journal ?? -1),
            );
            const authoritativeIds = new Map(
              projected.observations.map((row) => [row.identity, row.id]),
            );
            for (const [i, item] of batch.items.entries())
              expect(pending.slot.plan?.outcomes[i], label + ' input ' + String(i)).toMatchObject({
                row: authoritativeIds.get(item.identity),
                inputHash: createHash('sha256').update(encodeObservation(item)).digest('hex'),
              });
            if (batch.expectedJournal)
              expect(pending.journalTypes, label + ' ordered mutation kinds').toEqual(
                batch.expectedJournal,
              );
            expect(pending.permit, label).toBe(0);
            snapshotDiff(projected, withCandidate(dir, snapshot), label);
            receipts.push(ack);
            total += batch.items.length;
            inserted += referenceReceipt.accepted;
            epoch += Number(referenceReceipt.accepted > 0);
            expect(host.observationStatus, label).toMatchObject({
              durableAcknowledged: BigInt(total),
              durableInserted: BigInt(inserted),
              childReceived: 0,
              pendingSettlement: { sequence },
            });
            ref.settle(intent);
            candidate.release();
            await until(() => !host.observationStatus.pendingSettlement || host.state === 'FAILED');
            expect(host.state, label + ' ' + (host.failure ?? '')).toBe('READY');
            const settled = withCandidate(dir, inspectCandidate);
            expect(
              reference.prepare('SELECT settled FROM wal_generation').get()?.settled,
              label,
            ).toBe(sequence);
            expect(settled, label).toMatchObject({
              slot: { watermark: sequence, coveredEpoch: epoch, intent: null },
              last: { sequence, receipt: receiptIdentity(ack).receipt },
              receipt: undefined,
              journal: 0,
              input: 0,
              context: 0,
              permit: 0,
              catalog: pending.catalog,
            });
            lastEpoch = settled.slot.coveredEpoch;
            expect(Buffer.byteLength(JSON.stringify(settled.last)), label).toBeLessThanOrEqual(
              1024,
            );
            conservation(host);
          }
          host.stop();
          await until(() => !host.awaitingExit);
          expect(host.state, host.failure).toBe('STOPPED');
          const result = withCandidate(dir, snapshot);
          snapshotDiff(snapshot(reference), result, name + ' final');
          return { state: result, receipts, lastEpoch };
        } finally {
          reference.close();
          if (host.awaitingExit) {
            candidate.terminate();
            await until(() => !host.awaitingExit);
          }
        }
      },
      () => (seedCondition ? instant('13:45:00.000000000') : ready),
    );
  } finally {
    rmSync(dir, { recursive: true });
  }
}

actual(
  'W03E compares settled mixed observations and verifies gap and condition outcomes independently',
  async () => {
    const a = event(10, 'trade', instant('14:01:00.000000001'));
    const b = event(11, 'trade', instant('14:02:00.000000000'), { price: 11 });
    const crossing = event(12, 'trade', instant('14:03:00.000000000'), { price: 12 });
    const q = event(20, 'quote', instant('14:02:00.000000000'), { symbol: 'IWM' });
    const result = await observeBatches(
      'explicit',
      [
        {
          name: 'before-at-boundary',
          items: [
            event(1, 'trade', instant('14:00:59.999999999')),
            event(2, 'trade', instant('14:01:00.000000000')),
            event(3, 'trade', instant('14:01:00.000000001'), {
              receivedAt: instant('14:01:00.000000000'),
            }),
          ],
          expected: { inserted: 3, eligible: 0, advanced: 0, gaps: 0, conditions: 0 },
        },
        {
          name: 'first-recovery-and-arming',
          items: [a],
          expected: { inserted: 1, eligible: 1, advanced: 1, gaps: 1, conditions: 0 },
        },
        {
          name: 'mixed-equality-crossing-and-duplicate',
          expectedJournal: [
            ['observations', 'INSERT'],
            ['latest', 'INSERT'],
            ['gaps', 'UPDATE'],
            ['observations', 'INSERT'],
            ['latest', 'UPDATE'],
            ['condition_state', 'UPDATE'],
            ['observations', 'INSERT'],
            ['latest', 'UPDATE'],
            ['condition_state', 'UPDATE'],
            ['conditions', 'INSERT'],
          ],
          items: [q, b, crossing, duplicate(crossing, 1)],
          expected: { inserted: 3, duplicate: 1, prior: 0, advanced: 3, gaps: 1, conditions: 1 },
        },
        {
          name: 'strict-late-and-downward-crossing',
          items: [
            event(13, 'trade', instant('14:02:30.000000000'), { price: 9 }),
            event(14, 'trade', instant('14:04:00.000000000'), { price: 9 }),
          ],
          expected: { inserted: 2, eligible: 2, late: 1, advanced: 1, conditions: 1 },
        },
        {
          name: 'duplicate-only',
          items: [duplicate(a, 2), duplicate(crossing, 3)],
          expected: {
            inserted: 0,
            prior: 2,
            duplicate: 0,
            latest: null,
            advanced: 0,
            conditions: 0,
          },
        },
        {
          name: 'previous-session',
          items: [
            event(15, 'trade', instant('14:06:00.000000000'), { session: 'previous', price: 13 }),
          ],
          expected: { inserted: 1, eligible: 0, advanced: 0, conditions: 0 },
        },
      ],
      true,
    );
    expect(result.state.conditions).toEqual([
      { trigger_id: crossing.id, detected: crossing.receivedAt, symbol: 'SPY', direction: 'above' },
      {
        trigger_id: 'observation-14',
        detected: crossing.receivedAt,
        symbol: 'SPY',
        direction: 'below',
      },
    ]);
    expect(result.state.conditionState).toEqual([
      { symbol: 'SPY', threshold: '11', side: -1, armed: 1 },
    ]);
    expect(result.state.observations).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          id: 'observation-1',
          eligibility_reason: 'OBSERVATION_NOT_AFTER_RECOVERY_BOUNDARY',
        }),
        expect.objectContaining({
          id: 'observation-2',
          eligibility_reason: 'OBSERVATION_NOT_AFTER_RECOVERY_BOUNDARY',
        }),
        expect.objectContaining({
          id: 'observation-3',
          eligibility_reason: 'RECEIPT_NOT_AFTER_RECOVERY_BOUNDARY',
        }),
        expect.objectContaining({
          id: a.id,
          received: a.receivedAt,
          eligibility_reason: 'RECOVERY_ELIGIBLE',
        }),
        expect.objectContaining({
          id: 'observation-15',
          eligibility_reason: 'SESSION_NOT_CURRENT',
        }),
      ]),
    );
    expect(result.state.latest).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          symbol: 'SPY',
          kind: 'trade',
          observed: instant('14:04:00.000000000'),
          uncertain: 0,
        }),
        expect.objectContaining({
          symbol: 'IWM',
          kind: 'quote',
          observed: q.observedAt,
          uncertain: 0,
        }),
      ]),
    );
    expect(result.state.gaps).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          symbol: 'SPY',
          kind: 'trade',
          recovered_session: 'active',
          recovery_boundary: instant('14:01:00.000000000'),
        }),
        expect.objectContaining({
          symbol: 'IWM',
          kind: 'quote',
          recovered_session: 'active',
          recovery_boundary: instant('14:01:00.000000000'),
        }),
        expect.objectContaining({ symbol: 'QQQ', kind: 'quote', resumed: null }),
      ]),
    );
    expect(result.lastEpoch).toBe(5);
  },
  30_000,
);

function generated(seed: number, count: number) {
  let value = seed >>> 0;
  const next = (mod: number) => {
    value = (Math.imul(value, 1664525) + 1013904223) >>> 0;
    return (value >>> 8) % mod;
  };
  const items: MarketObservation[] = [];
  for (let i = 0; i < count; i++) {
    const first = items[0];
    if (i % 9 === 8 && first) {
      items.push(duplicate(first, 1000 + i));
      continue;
    }
    const second = next(43);
    const symbol = symbols[next(symbols.length)] ?? 'SPY';
    const kind = next(2) === 0 ? 'trade' : 'quote';
    items.push(
      event(1000 + i, kind, instant('14:03:' + String(second).padStart(2, '0') + '.000000001'), {
        symbol,
        price: 9 + next(5),
      }),
    );
  }
  return items;
}

function partition(items: readonly MarketObservation[], sizes: readonly number[]): Batch[] {
  const batches: Batch[] = [];
  let offset = 0;
  for (const n of sizes) {
    const batch = items.slice(offset, offset + n);
    if (batch.length !== n) throw new Error('W03E invalid partition');
    batches.push({ name: 'offset ' + String(offset) + ' size ' + String(n), items: batch });
    offset += n;
  }
  if (offset !== items.length) throw new Error('W03E partition omitted observations');
  return batches;
}

actual(
  'W03E deterministic generated outcomes are invariant across singleton intermediate and full partitions',
  async () => {
    const seed = 0x5a17c0de;
    const short = generated(seed, 18);
    expect(short).toEqual(generated(seed, 18));
    expect(new Set(short.map((x) => x.kind)).size).toBe(2);
    expect(new Set(short.map((x) => x.symbol)).size).toBeGreaterThan(1);
    const singleton = await observeBatches(
      'seed 0x5a17c0de singleton',
      partition(
        short,
        Array.from({ length: 18 }, () => 1),
      ),
    );
    const intermediate = await observeBatches(
      'seed 0x5a17c0de partition 4/6/8',
      partition(short, [4, 6, 8]),
    );
    const singleBatch = await observeBatches(
      'seed 0x5a17c0de partition 18',
      partition(short, [18]),
    );
    snapshotDiff(singleton.state, intermediate.state, 'singleton vs intermediate');
    snapshotDiff(singleton.state, singleBatch.state, 'singleton vs batch of 18');
    expect(singleton.state.observations).toHaveLength(16);
    expect(singleton.receipts.flatMap((r) => r.counters.prior)).toContain(1);
    expect(singleBatch.receipts[0]?.counters.duplicate).toBe(2);
    expect(singleton.lastEpoch).toBe(16);
    expect(intermediate.lastEpoch).toBe(3);
    expect(singleBatch.lastEpoch).toBe(1);
    const full = generated(seed, 100);
    const maximum = await observeBatches('seed 0x5a17c0de partition 100', partition(full, [100]));
    expect(maximum.receipts[0]).toMatchObject({
      count: 100,
      counters: { inserted: 89, duplicate: 11, prior: 0 },
    });
    expect(maximum.state.observations).toHaveLength(89);
    console.info(
      'W03E seeded cases',
      JSON.stringify({
        seed: '0x5a17c0de',
        initial: { ready, symbols, threshold },
        cases: [
          {
            inputs: 18,
            partitions: [Array.from({ length: 18 }, () => 1), [4, 6, 8], [18]],
            groups: new Set(
              short.map((item) => JSON.stringify([item.sessionId, item.symbol, item.kind])),
            ).size,
            inserted: 16,
          },
          {
            inputs: 100,
            partitions: [[100]],
            groups: new Set(
              full.map((item) => JSON.stringify([item.sessionId, item.symbol, item.kind])),
            ).size,
            inserted: 89,
          },
        ],
      }),
    );
  },
  45_000,
);

actual(
  'W03E preserves the approved immutable identity conflict divergence through settlement',
  async () => {
    const original = event(50, 'trade', instant('14:02:00.000000000'));
    const incompatible = {
      ...event(51, 'trade', original.observedAt, { price: 15 }),
      identity: original.identity,
    };
    const result = await observeBatches('identity conflict', [
      {
        name: 'prior committed original',
        items: [original],
        expected: { inserted: 1, advanced: 1 },
      },
      { name: 'incompatible delivery', items: [incompatible], identityConflict: true },
    ]);
    expect(result.receipts).toHaveLength(1);
    expect(result.state.observations).toMatchObject([
      { id: original.id, payload: { price: '10' } },
    ]);
  },
  20_000,
);

actual(
  'W03E characterizes mixed-precision receipt divergence on supported cross-channel inputs',
  async () => {
    const newer = event(60, 'quote', instant('14:02:00.100'), { symbol: 'IWM' });
    const older = event(61, 'quote', instant('14:02:00'), { symbol: 'SPY' });
    const nanos = event(62, 'quote', instant('14:02:01.000000000000000002'), { symbol: 'QQQ' });
    const fewer = event(63, 'quote', instant('14:02:01.000000000000000001'), { symbol: 'QQQ' });
    const equal = event(64, 'quote', instant('14:02:01.0000000000000000020'), { symbol: 'QQQ' });
    const midnight = event(65, 'quote', '2026-12-05T00:00:00Z', {
      symbol: 'IWM',
      receivedAt: '2026-12-05T00:00:01Z',
    });
    const previousDay = event(66, 'quote', instant('23:59:59.999999999'), {
      symbol: 'QQQ',
      receivedAt: '2026-12-05T00:00:01Z',
    });
    const result = await observeBatches('mixed precision across channels', [
      {
        name: 'mixed precision across two loss groups',
        items: [newer, older],
        expected: { inserted: 2, latest: newer.observedAt },
      },
      {
        name: 'finer than nanoseconds and equal instants',
        items: [nanos, fewer, equal],
        expected: { inserted: 3, late: 2, latest: nanos.observedAt },
      },
      {
        name: 'calendar boundary in reverse input order',
        items: [midnight, previousDay],
        expected: { inserted: 2, latest: midnight.observedAt },
      },
    ]);
    expect(result.state.observations).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ id: newer.id, observed: newer.observedAt }),
        expect.objectContaining({ id: nanos.id, observed: nanos.observedAt }),
        expect.objectContaining({ id: equal.id, observed: equal.observedAt }),
      ]),
    );
  },
);

// The historical manifest title identifies this regression across revisions.
actual(
  'W03E reproduces the unresolved same-channel timestamp ordering defect',
  async () => {
    const newer = event(70, 'quote', instant('14:02:00.100'), {
      receivedAt: instant('14:09:00'),
    });
    const older = event(71, 'quote', instant('14:02:00'), {
      receivedAt: instant('14:09:00.000000000001'),
    });
    const equal = event(72, 'quote', instant('14:02:00.1000'), {
      receivedAt: instant('14:09:00.0000000000010'),
    });
    const expectedLoss = {
      count: 3,
      earliestObservedAt: older.observedAt,
      latestObservedAt: newer.observedAt,
      earliestReceivedAt: newer.receivedAt,
      latestReceivedAt: older.receivedAt,
    };
    const forward = await observeBatches('newer then older', [
      {
        name: 'original pair',
        items: [newer, older],
        expected: {
          inserted: 2,
          eligible: 2,
          latest: newer.observedAt,
          advanced: 1,
          late: 1,
          conditions: 0,
        },
        expectedLoss: { ...expectedLoss, count: 2 },
        expectedJournal: [
          ['observations', 'INSERT'],
          ['latest', 'INSERT'],
          ['gaps', 'UPDATE'],
          ['observations', 'INSERT'],
        ],
      },
      {
        name: 'equal and within-batch duplicate',
        items: [equal, duplicate(equal, 73)],
        expected: { inserted: 1, late: 1, advanced: 0, duplicate: 1, latest: equal.observedAt },
      },
      {
        name: 'prior duplicates only',
        items: [duplicate(newer, 74), duplicate(older, 75)],
        expected: { inserted: 0, prior: 2, advanced: 0, latest: null },
      },
    ]);
    expect(forward.state.latest).toMatchObject([{ observed: newer.observedAt }]);
    for (const item of [newer, older, equal])
      expect(forward.state.observations).toContainEqual(
        expect.objectContaining({
          id: item.id,
          observed: item.observedAt,
          received: item.receivedAt,
        }),
      );
    const reverse = await observeBatches('older then newer', [
      {
        name: 'reverse arrival and equal representations',
        items: [older, newer, equal],
        expected: { inserted: 3, late: 1, advanced: 2, latest: newer.observedAt },
        expectedLoss,
      },
    ]);
    expect(reverse.state.latest).toMatchObject([{ observed: newer.observedAt }]);
  },
  20_000,
);

actual(
  'W03E-R1 preserves mixed-precision state across chronological batch partitions',
  async () => {
    const before = event(76, 'trade', instant('14:01:00'), { price: 8 });
    const boundary = event(77, 'trade', instant('14:01:00.0000000000010'), { price: 8 });
    const recover = event(78, 'trade', instant('14:01:00.000000000002'), { price: 10 });
    const cross = event(79, 'trade', instant('14:01:01'), { price: 12 });
    const old = event(80, 'trade', instant('14:01:00.999999999999'), { price: 9 });
    const readyAt = instant('14:00:00.000000000001');
    const whole = await observeBatches(
      'mixed precision full partition',
      [
        {
          name: 'same channel across eligibility and second boundaries',
          items: [before, boundary, recover, cross, old],
          expected: {
            inserted: 5,
            eligible: 3,
            advanced: 2,
            late: 1,
            gaps: 1,
            conditions: 1,
            latest: cross.observedAt,
          },
        },
      ],
      false,
      readyAt,
    );
    const partitioned = await observeBatches(
      'mixed precision split partition',
      [
        {
          name: 'before and equal recovery boundary',
          items: [before, boundary],
          expected: { eligible: 0, advanced: 0 },
        },
        {
          name: 'recover and cross',
          items: [recover, cross],
          expected: { advanced: 2, gaps: 1, conditions: 1, latest: cross.observedAt },
        },
        { name: 'late history', items: [old], expected: { late: 1, advanced: 0, conditions: 0 } },
      ],
      false,
      readyAt,
    );
    snapshotDiff(whole.state, partitioned.state, 'mixed precision partition equivalence');
    expect(whole.state.latest).toMatchObject([{ observed: cross.observedAt }]);
    expect(whole.state.conditions).toEqual([
      { trigger_id: cross.id, detected: cross.receivedAt, symbol: 'SPY', direction: 'above' },
    ]);
  },
  20_000,
);

actual(
  'W03E v5 settles sixty groups and preserves the rejected sixty-one group boundary',
  async () => {
    for (const groups of [60, 61]) {
      const dir = fixture();
      const candidate = launch(dir, []);
      const { host } = candidate;
      try {
        expect(host.start()).toBe(true);
        await until(() => host.state === 'READY' || host.state === 'FAILED');
        expect(host.state, host.failure).toBe('READY');
        for (let i = 0; i < 61; i++) {
          const item = {
            ...event(2000 + i, 'quote', instant('14:02:00.000000000')),
            symbol: 'S' + String(i % groups),
          };
          expect(host.admitObservation(item)).toBe('ACCEPTED');
        }
        candidate.flush();
        await until(() => candidate.held() || host.state === 'FAILED');
        if (groups === 60) {
          expect(host.state, host.failure).toBe('READY');
          const pinned = withCandidate(dir, inspectCandidate);
          const evidence = JSON.parse(pinned.slot.intent?.lossGroups ?? '') as {
            groups: unknown[];
          };
          expect(evidence.groups).toHaveLength(60);
          expect(pinned.receipt).toMatchObject({
            count: 61,
            counters: { inserted: 61, history: 61 },
          });
          expect(host.observationStatus).toMatchObject({
            durableAcknowledged: 61n,
            pendingSettlement: { sequence: 1 },
          });
          candidate.release();
          await until(() => !host.observationStatus.pendingSettlement || host.state === 'FAILED');
          expect(host.state, host.failure).toBe('READY');
          expect(withCandidate(dir, inspectCandidate)).toMatchObject({
            slot: { watermark: 1, intent: null },
            journal: 0,
            input: 0,
            last: { count: 61 },
          });
        } else {
          await until(() => !host.awaitingExit);
          expect(host.failure).toBe('DATABASE_REJECTED');
          expect(host.observationStatus).toMatchObject({ durableAcknowledged: 0n, uncertain: 61n });
          expect(withCandidate(dir, inspectCandidate)).toMatchObject({
            slot: { watermark: 0, intent: null },
            journal: 0,
            input: 0,
            last: undefined,
          });
          expect(withCandidate(dir, snapshot).observations).toHaveLength(0);
        }
        conservation(host);
      } finally {
        if (host.awaitingExit) {
          host.stop();
          await until(() => !host.awaitingExit);
        }
        rmSync(dir, { recursive: true });
      }
    }
  },
  15_000,
);
