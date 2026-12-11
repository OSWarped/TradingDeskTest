import { createHash } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { z } from 'zod';
import type { MarketObservation } from '../core/contracts/market-stream.js';
import { compareUtcTimestamps } from '../core/domain/utc-timestamp.js';
import { addLosses } from '../app/observation-loss.js';

const count = z.number().int().min(0).max(500);
const session = z.string().min(1).max(128);
const time = z.string().max(40).pipe(z.iso.datetime());
const hash = z.string().regex(/^[a-f0-9]{64}$/);
const documentBytes = 256 * 1024;
const receiptBytes = 1024;
const inputBytes = 512 * 1024;
export const fieldBytes = 8192;
export const boundedText = (column: string, bytes = fieldBytes) =>
  `CASE WHEN typeof(${column})='text' AND length(CAST(${column} AS BLOB))<=${String(bytes)} THEN ${column} END`;
export const boundedInteger = (column: string) =>
  `CASE WHEN typeof(${column})='integer' THEN ${column} END`;
const maxDepth = 12;
const loss = z.strictObject({
  sessionId: session,
  symbol: z.string().regex(/^[A-Z][A-Z0-9.-]{0,14}$/),
  kind: z.enum(['quote', 'trade']),
  count: count.min(1),
  earliestObservedAt: time,
  latestObservedAt: time,
  earliestReceivedAt: time,
  latestReceivedAt: time,
});
const losses = z.array(loss).min(1).max(60);
const intentSchema = z.strictObject({
  version: z.union([z.literal(1), z.literal(2), z.literal(3)]),
  run: z.uuid(),
  sequence: z.number().int().positive().max(Number.MAX_SAFE_INTEGER),
  digest: hash,
  count: count.min(1),
  session,
  losses,
  inputs: z
    .array(
      z.strictObject({
        id: z.string().min(1).max(128),
        identity: z.string().min(1).max(128),
        hash,
      }),
    )
    .min(1)
    .max(500)
    .optional(),
});
const effectSchema = z.strictObject({
  row: z.string().min(1).max(128),
  hash,
  disposition: z.enum(['duplicate', 'late', 'history', 'state']),
  condition: hash.nullable(),
  gap: z.strictObject({ id: z.number().int().positive(), hash }).nullable(),
});
export type BatchEffect = z.infer<typeof effectSchema>;
const receiptSchema = z.strictObject({
  accepted: count,
  duplicates: count,
  quotes: count,
  trades: count,
  late: count,
  historyOnly: count,
  conditions: count,
  latestObservedAt: time.nullable(),
});

export type DispatchIntent = z.infer<typeof intentSchema>;
export type BatchReceipt = z.infer<typeof receiptSchema>;

function parseIntent(input: unknown) {
  const intent = intentSchema.parse(input);
  const keys = new Set(intent.losses.map((g) => JSON.stringify([g.sessionId, g.symbol, g.kind])));
  if (
    (intent.inputs !== undefined && intent.inputs.length !== intent.count) ||
    keys.size !== intent.losses.length ||
    intent.losses.reduce((sum, g) => sum + g.count, 0) !== intent.count ||
    intent.losses.some(
      (g) =>
        g.sessionId !== intent.session ||
        compareUtcTimestamps(g.earliestObservedAt, g.latestObservedAt) > 0 ||
        compareUtcTimestamps(g.earliestReceivedAt, g.latestReceivedAt) > 0,
    )
  )
    throw new Error('WAL_INTENT_ACCOUNTING_MISMATCH');
  return intent;
}

export const evidenceHash = (value: unknown) =>
  createHash('sha256').update(canonical(value)).digest('hex');

export { canonical as encodeCanonicalEvidence };

function canonical(value: unknown, limit = inputBytes): string {
  const chunks: string[] = [];
  let bytes = 0;
  function emit(chunk: string) {
    bytes += Buffer.byteLength(chunk);
    if (bytes > limit) throw new Error('WAL_EVIDENCE_TOO_LARGE');
    chunks.push(chunk);
  }
  function visit(item: unknown, depth: number) {
    if (depth > maxDepth) throw new Error('WAL_EVIDENCE_DEPTH');
    if (Array.isArray(item)) {
      if (item.length > 500) throw new Error('WAL_EVIDENCE_CARDINALITY');
      emit('[');
      for (let i = 0; i < item.length; i++) {
        if (i !== 0) emit(',');
        visit(item[i], depth + 1);
      }
      emit(']');
    } else if (item !== null && typeof item === 'object') {
      const fields: string[] = [];
      const record = item as Record<string, unknown>;
      for (const key in record) {
        if (!Object.hasOwn(record, key)) continue;
        if (fields.length === 32 || key.length > 128) throw new Error('WAL_EVIDENCE_FIELDS');
        fields.push(key);
      }
      emit('{');
      for (const [index, key] of fields.sort().entries()) {
        if (index !== 0) emit(',');
        emit(JSON.stringify(key) + ':');
        visit(record[key], depth + 1);
      }
      emit('}');
    } else {
      if (typeof item === 'string') {
        if (item.length > fieldBytes || Buffer.byteLength(item) > fieldBytes)
          throw new Error('WAL_EVIDENCE_FIELD_SIZE');
      } else if (
        item !== null &&
        typeof item !== 'boolean' &&
        (typeof item !== 'number' || !Number.isSafeInteger(item))
      )
        throw new Error('WAL_BATCH_ENCODING_INVALID');
      emit(JSON.stringify(item));
    }
  }
  visit(value, 0);
  return chunks.join('');
}

export function parseDocument(value: unknown, limit: number): unknown {
  if (typeof value !== 'string' || Buffer.byteLength(value) > limit)
    throw new Error('WAL_EVIDENCE_TOO_LARGE');
  const containers: { max: number; commas: number }[] = [];
  let quoted = false;
  let escaped = false;
  for (const char of value) {
    if (quoted) {
      if (escaped) escaped = false;
      else if (char === '\\') escaped = true;
      else if (char === '"') quoted = false;
    } else if (char === '"') quoted = true;
    else if (char === '[' || char === '{') {
      if (containers.length > maxDepth) throw new Error('WAL_EVIDENCE_DEPTH');
      containers.push({ max: char === '[' ? 500 : 32, commas: 0 });
    } else if (char === ']' || char === '}') containers.pop();
    else if (char === ',') {
      const container = containers.at(-1);
      if (!container || ++container.commas >= container.max)
        throw new Error('WAL_EVIDENCE_CARDINALITY');
    }
  }
  return JSON.parse(value) as unknown;
}

export function makeDispatchIntent(
  run: string,
  sequence: number,
  batch: readonly MarketObservation[],
) {
  if (batch.length < 1 || batch.length > 500) throw new Error('WAL_EVIDENCE_CARDINALITY');
  const digest = evidenceHash([3, batch]);
  const groups: Parameters<typeof addLosses>[0] = new Map();
  addLosses(groups, batch);
  return parseIntent({
    version: 3,
    run,
    sequence,
    count: batch.length,
    session: batch[0]?.sessionId,
    digest,
    losses: [...groups.values()],
    inputs: batch.map((event) => ({
      id: event.id,
      identity: event.identity,
      hash: createHash('sha256').update(canonical(event, fieldBytes)).digest('hex'),
    })),
  });
}

export function validateReceipt(intent: DispatchIntent, input: unknown) {
  const receipt = receiptSchema.parse(input);
  const offeredQuotes = intent.losses.reduce(
    (n, group) => n + (group.kind === 'quote' ? group.count : 0),
    0,
  );
  if (
    receipt.accepted + receipt.duplicates !== intent.count ||
    receipt.quotes + receipt.trades !== receipt.accepted ||
    receipt.quotes > offeredQuotes ||
    receipt.trades > intent.count - offeredQuotes ||
    receipt.late + receipt.historyOnly > receipt.accepted ||
    receipt.conditions > receipt.trades ||
    receipt.conditions + receipt.late + receipt.historyOnly > receipt.accepted ||
    (receipt.latestObservedAt === null) !== (receipt.accepted === 0)
  )
    throw new Error('WAL_RECEIPT_ACCOUNTING_MISMATCH');
  return receipt;
}

export const receiptSchemaSql = `
  CREATE TABLE wal_generation (
    slot INTEGER PRIMARY KEY CHECK(slot=1), run TEXT NOT NULL, settled INTEGER NOT NULL
  ) STRICT;
  CREATE TABLE wal_dispatch_intent (
    slot INTEGER PRIMARY KEY CHECK(slot=1), payload TEXT NOT NULL, receipt TEXT
  ) STRICT;
  ALTER TABLE wal_dispatch_intent ADD COLUMN phase TEXT;
  ALTER TABLE wal_dispatch_intent ADD COLUMN evidence TEXT;
  ALTER TABLE wal_dispatch_intent ADD COLUMN proof TEXT;
  CREATE TABLE receipt_fixture_identity (slot INTEGER PRIMARY KEY CHECK(slot=1), token TEXT NOT NULL) STRICT;
  PRAGMA user_version=5;
`;

export const upgradeReceiptSchemaSql = receiptSchemaSql.slice(
  receiptSchemaSql.indexOf('  ALTER TABLE'),
);

const observationColumns =
  'id identity symbol kind observed received payload eligibility eligibility_reason eligibility_policy_version';
const snapshotTables = [
  ['observations', observationColumns, 'id', ''],
  ['latest', 'symbol kind observed payload', 'symbol,kind', ''],
  ['condition_state', 'symbol threshold side', 'symbol', ''],
  ['conditions', 'id trigger_id detected symbol direction', 'id', ''],
  [
    'gaps',
    'id symbol kind started resumed reason latest_reason detected recovered_session recovery_boundary external_loss_unknown',
    'id',
    'WHERE resumed IS NOT NULL',
  ],
  [
    'observation_losses',
    'id gap_id session_id symbol kind count first_observed last_observed first_received last_received reason detected',
    'id',
    '',
  ],
  ['sessions', 'id started ready', 'id', ''],
] as const;

function guardedColumns(fields: string) {
  const columns = fields.split(' ');
  const integers = new Set([
    'eligibility_policy_version',
    'side',
    'external_loss_unknown',
    'gap_id',
    'count',
  ]);
  const integer = (column: string) =>
    integers.has(column) ||
    (column === 'id' && (columns.includes('resumed') || columns.includes('gap_id')));
  const valid = (column: string) =>
    integer(column)
      ? `typeof(${column})='integer'`
      : `typeof(${column})='text' AND length(CAST(${column} AS BLOB))<=${String(fieldBytes)}`;
  return [
    ...columns.map((column) => `CASE WHEN ${valid(column)} THEN ${column} END AS ${column}`),
    `CASE WHEN ${columns.map((column) => `(${column} IS NOT NULL AND NOT (${valid(column)}))`).join(' OR ')} THEN 1 ELSE 0 END AS oversized`,
  ].join(',');
}

// These statements own no transaction and expose no callback or database handle.
export function receiptStatements(db: DatabaseSync) {
  const observationById = db.prepare(
    `SELECT ${guardedColumns(observationColumns)} FROM observations WHERE id=?`,
  );
  const observationByIdentity = db.prepare(
    `SELECT ${guardedColumns(observationColumns)} FROM observations WHERE identity=?`,
  );
  const conditionByRow = db.prepare(
    `SELECT ${guardedColumns('id trigger_id detected symbol direction')} FROM conditions WHERE trigger_id=?`,
  );
  const generationBySlot = db.prepare(
    `SELECT ${boundedText('run', 36)} AS run, ${boundedInteger('settled')} AS settled FROM wal_generation WHERE slot=1`,
  );
  const gapById = db.prepare(
    `SELECT ${guardedColumns('id symbol kind resumed recovered_session recovery_boundary')} FROM gaps WHERE id=?`,
  );
  const snapshots = snapshotTables.map(([table, fields, order, where]) =>
    db.prepare(`SELECT ${guardedColumns(fields)} FROM ${table} ${where} ORDER BY ${order}`),
  );
  function snapshot() {
    const digest = createHash('sha256');
    for (const [index, statement] of snapshots.entries()) {
      digest.update(`table:${String(index)}\n`);
      for (const row of statement.iterate()) {
        if (row.oversized !== 0) throw new Error('WAL_EVIDENCE_FIELD_SIZE');
        digest.update(canonical(row)).update('\n');
      }
    }
    return digest.digest('hex');
  }
  function requireTransaction() {
    if (!db.isTransaction) throw new Error('WAL_TRANSACTION_REQUIRED');
  }
  function pending() {
    const row = db
      .prepare(
        `SELECT
          ${boundedText('payload', documentBytes)} AS payload,
          length(CAST(receipt AS BLOB)) AS receipt_bytes,
          ${boundedText('receipt', receiptBytes)} AS receipt,
          length(CAST(evidence AS BLOB)) AS evidence_bytes,
          ${boundedText('evidence', documentBytes)} AS evidence,
          ${boundedText('phase', 16)} AS phase,
          ${boundedText('proof', 64)} AS proof
          FROM wal_dispatch_intent WHERE slot=1`,
      )
      .get();
    if (!row) return null;
    let intent: DispatchIntent | null = null;
    try {
      intent = parseIntent(parseDocument(row.payload, documentBytes));
      const generation = generationBySlot.get();
      if (
        intent.version !== 3 ||
        generation?.run !== intent.run ||
        generation.settled !== intent.sequence - 1 ||
        !intent.inputs
      )
        throw new Error('WAL_GENERATION_MISMATCH');
      if (
        row.phase === 'reserved' &&
        row.receipt_bytes === null &&
        row.evidence_bytes === null &&
        row.proof === evidenceHash(['reserved', intent])
      )
        return { intent, receipt: null, outcome: 'NOT_COMMITTED' as const };
      if (
        row.phase !== 'committed' ||
        typeof row.receipt !== 'string' ||
        typeof row.evidence !== 'string'
      )
        throw new Error('WAL_EVIDENCE_INCOMPLETE');
      const receipt = validateReceipt(intent, parseDocument(row.receipt, receiptBytes));
      const evidence = z
        .strictObject({
          version: z.literal(2),
          digest: hash,
          effects: z.array(effectSchema).max(500),
          snapshot: hash,
        })
        .parse(parseDocument(row.evidence, documentBytes));
      if (
        evidence.digest !== intent.digest ||
        evidence.effects.length !== intent.count ||
        row.proof !== evidenceHash(['committed', intent, receipt, evidence]) ||
        evidence.snapshot !== snapshot()
      )
        throw new Error('WAL_EFFECT_MISMATCH');
      const actual = {
        accepted: 0,
        duplicates: 0,
        quotes: 0,
        trades: 0,
        late: 0,
        historyOnly: 0,
        conditions: 0,
        latestObservedAt: null as string | null,
      };
      const inserted = new Set<string>();
      for (const [index, effect] of evidence.effects.entries()) {
        const input = intent.inputs[index];
        const observation = observationById.get(effect.row);
        if (
          !input ||
          observation?.identity !== input.identity ||
          observation.oversized !== 0 ||
          evidenceHash(observation) !== effect.hash
        )
          throw new Error('WAL_OBSERVATION_MISMATCH');
        const condition = conditionByRow.get(effect.row);
        if ((condition ? evidenceHash(condition) : null) !== effect.condition)
          throw new Error('WAL_CONDITION_MISMATCH');
        if (effect.disposition === 'duplicate') {
          if (effect.gap !== null) throw new Error('WAL_DUPLICATE_EFFECT');
          actual.duplicates++;
          continue;
        }
        if (
          inserted.has(effect.row) ||
          input.id !== effect.row ||
          typeof observation.payload !== 'string' ||
          typeof observation.observed !== 'string'
        )
          throw new Error('WAL_INSERT_EFFECT');
        const payload = parseDocument(observation.payload, fieldBytes);
        if (evidenceHash(payload) !== input.hash) throw new Error('WAL_INPUT_MISMATCH');
        inserted.add(effect.row);
        actual.accepted++;
        if (observation.kind === 'quote') actual.quotes++;
        else if (observation.kind === 'trade') actual.trades++;
        else throw new Error('WAL_KIND_MISMATCH');
        if (effect.disposition === 'late') actual.late++;
        if (effect.disposition === 'history') actual.historyOnly++;
        if (
          (effect.disposition === 'history' && observation.eligibility !== 'HISTORY_ONLY') ||
          (effect.disposition === 'state' && observation.eligibility !== 'STATE_ELIGIBLE')
        )
          throw new Error('WAL_ELIGIBILITY_MISMATCH');
        if (effect.gap) {
          const guarded = gapById.get(effect.gap.id);
          if (guarded?.oversized !== 0) throw new Error('WAL_GAP_MISMATCH');
          const gap = {
            id: guarded.id,
            symbol: guarded.symbol,
            kind: guarded.kind,
            resumed: guarded.resumed,
            recovered_session: guarded.recovered_session,
            recovery_boundary: guarded.recovery_boundary,
          };
          if (effect.disposition !== 'state' || evidenceHash(gap) !== effect.gap.hash)
            throw new Error('WAL_GAP_MISMATCH');
        }
        if (condition) actual.conditions++;
        if (
          actual.latestObservedAt === null ||
          compareUtcTimestamps(observation.observed, actual.latestObservedAt) > 0
        )
          actual.latestObservedAt = observation.observed;
      }
      if (canonical(actual) !== canonical(receipt)) throw new Error('WAL_RECEIPT_EFFECT_MISMATCH');
      return { intent, receipt, outcome: 'COMMITTED' as const };
    } catch {
      return { intent, receipt: null, outcome: 'AMBIGUOUS' as const };
    }
  }
  return {
    pending,
    capture(identity: string) {
      const row = observationByIdentity.get(identity);
      if (typeof row?.id !== 'string' || row.oversized !== 0) throw new Error('WAL_EFFECT_MISSING');
      const condition = conditionByRow.get(row.id);
      if (condition && condition.oversized !== 0) throw new Error('WAL_EVIDENCE_FIELD_SIZE');
      return {
        row: row.id,
        hash: evidenceHash(row),
        condition: condition ? evidenceHash(condition) : null,
      };
    },
    activate(run: string) {
      requireTransaction();
      if (pending()) throw new Error('WAL_INTENT_UNRESOLVED');
      db.prepare(
        'INSERT INTO wal_generation VALUES (1,?,0) ON CONFLICT(slot) DO UPDATE SET run=excluded.run,settled=0',
      ).run(z.uuid().parse(run));
    },
    reserve(intent: DispatchIntent) {
      requireTransaction();
      const generation = generationBySlot.get();
      if (
        generation?.run !== intent.run ||
        typeof generation.settled !== 'number' ||
        intent.sequence !== generation.settled + 1
      )
        throw new Error('WAL_SEQUENCE_REUSED');
      db.prepare("INSERT INTO wal_dispatch_intent VALUES (1,?,NULL,'reserved',NULL,?)").run(
        canonical(parseIntent(intent), documentBytes),
        evidenceHash(['reserved', intent]),
      );
    },
    match(intent: DispatchIntent) {
      const state = pending();
      if (!state?.intent || canonical(state.intent) !== canonical(intent))
        throw new Error('WAL_INTENT_MISMATCH');
      return state;
    },
    beginExecution(intent: DispatchIntent) {
      requireTransaction();
      if (
        db
          .prepare(
            "UPDATE wal_dispatch_intent SET phase='executing',proof=? WHERE slot=1 AND phase='reserved'",
          )
          .run(evidenceHash(['executing', intent])).changes !== 1
      )
        throw new Error('WAL_EXECUTION_FENCED');
    },
    record(intent: DispatchIntent, receipt: BatchReceipt, effects: readonly BatchEffect[]) {
      requireTransaction();
      const evidence = {
        version: 2,
        digest: intent.digest,
        effects,
        snapshot: snapshot(),
      };
      const encodedReceipt = canonical(validateReceipt(intent, receipt), receiptBytes);
      const encodedEvidence = canonical(evidence, documentBytes);
      const result = db
        .prepare(
          "UPDATE wal_dispatch_intent SET receipt=?,evidence=?,phase='committed',proof=? WHERE slot=1 AND phase='executing'",
        )
        .run(
          encodedReceipt,
          encodedEvidence,
          evidenceHash(['committed', intent, receipt, evidence]),
        );
      if (result.changes !== 1) throw new Error('WAL_INTENT_MISMATCH');
      if (pending()?.outcome !== 'COMMITTED') throw new Error('WAL_EFFECT_MISMATCH');
    },
    settle(intent: DispatchIntent) {
      requireTransaction();
      if (this.match(intent).outcome === 'AMBIGUOUS') throw new Error('WAL_RECOVERY_REQUIRED');
      const result = db
        .prepare('UPDATE wal_generation SET settled=? WHERE slot=1 AND run=? AND settled=?')
        .run(intent.sequence, intent.run, intent.sequence - 1);
      if (result.changes !== 1) throw new Error('WAL_SEQUENCE_REUSED');
      db.exec('DELETE FROM wal_dispatch_intent WHERE slot=1');
    },
  };
}
