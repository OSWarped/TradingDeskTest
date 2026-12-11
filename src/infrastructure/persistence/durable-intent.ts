import type { DatabaseSync, StatementSync } from 'node:sqlite';
import { z } from 'zod';
import {
  durableImageCommitment,
  type EvidenceVersion,
  referenceEffect,
  type sealPlan,
} from './effect-plan.js';
import {
  compactEffect,
  decodeReservationInput,
  evidenceDigest as digest,
  maxLossEvidenceBytes,
  maxPlanEvidenceBytes,
  combinedPlanEvidenceBytes,
  planEvidenceLimit,
  validateReservationPlan,
} from './reservation-evidence.js';
import { encodeObservation, type BatchIdentity } from './observation-protocol.js';

export type PrepareDurable = (sql: string) => StatementSync;
export type DurablePhase = 'RESERVED' | 'EXECUTING' | 'EFFECTS';
export type DurablePlan = ReturnType<typeof sealPlan>;

export const durableSchemaVersion = 4;
const reservationVersion = 3;

export const settlementSchemaVersion = 5;

function schema(settlement: boolean, limit = maxPlanEvidenceBytes) {
  const integer = 'BETWEEN 0 AND 9007199254740991';
  const retire = settlement
    ? " WHEN NOT EXISTS (SELECT 1 FROM durable_last l JOIN durable_intent i ON i.slot=1 JOIN durable_generation g ON g.slot=1 WHERE l.slot=1 AND i.phase='EFFECTS' AND l.sequence=i.sequence AND l.binding=i.binding AND g.watermark=i.sequence)"
    : '';
  return `
CREATE TABLE durable_generation(
 slot INTEGER PRIMARY KEY CHECK(slot=1), version INTEGER NOT NULL CHECK(version=1),
 generation TEXT NOT NULL UNIQUE CHECK(length(CAST(generation AS BLOB))=36),
 watermark INTEGER NOT NULL CHECK(watermark${settlement ? ' ' + integer : '=0'}),
 covered_epoch INTEGER NOT NULL DEFAULT 0 CHECK(covered_epoch ${settlement ? integer : 'IN (0,1)'})
) STRICT;
CREATE TABLE durable_intent(
 slot INTEGER PRIMARY KEY CHECK(slot=1), version INTEGER NOT NULL CHECK(version=${String(reservationVersion)}),
 generation TEXT NOT NULL REFERENCES durable_generation(generation),
 sequence INTEGER NOT NULL CHECK(sequence${settlement ? ' BETWEEN 1 AND 9007199254740991' : '=1'}), protocol INTEGER NOT NULL CHECK(protocol=2),
 digest TEXT NOT NULL CHECK(length(digest)=64), count INTEGER NOT NULL CHECK(count BETWEEN 1 AND 100),
 bytes INTEGER NOT NULL CHECK(bytes BETWEEN 2 AND 524288),
 batch TEXT NOT NULL CHECK(length(batch)=36), seal TEXT NOT NULL CHECK(length(seal)=64),
 plan TEXT NOT NULL CHECK(length(CAST(plan AS BLOB))<=${String(limit)}),
 loss_groups TEXT NOT NULL CHECK(length(CAST(loss_groups AS BLOB))<=${String(maxLossEvidenceBytes)}),
 binding TEXT NOT NULL CHECK(length(binding)=64),
 phase TEXT NOT NULL CHECK(phase IN ('RESERVED','EXECUTING','EFFECTS')),
 tx TEXT CHECK(length(tx)=36), evidence TEXT CHECK(length(evidence)=64),
 outcomes TEXT CHECK(length(CAST(outcomes AS BLOB))<=53248),
 CHECK(length(CAST(plan AS BLOB))+length(CAST(loss_groups AS BLOB))<=${String(limit)}),
 CHECK((phase='EFFECTS' AND tx IS NOT NULL AND evidence IS NOT NULL AND outcomes IS NOT NULL) OR
       (phase!='EFFECTS' AND tx IS NULL AND evidence IS NULL AND outcomes IS NULL))
) STRICT;
CREATE TABLE durable_input(
 ordinal INTEGER PRIMARY KEY CHECK(ordinal BETWEEN 0 AND 63),
 slot INTEGER NOT NULL REFERENCES durable_intent(slot) CHECK(slot=1),
 data BLOB NOT NULL CHECK(length(data) BETWEEN 1 AND 8192)
) STRICT;
${
  settlement
    ? `
CREATE TABLE durable_receipt(
 slot INTEGER PRIMARY KEY CHECK(slot=1), body TEXT NOT NULL CHECK(length(CAST(body AS BLOB))<=1024)
) STRICT;
CREATE TABLE durable_last(
 slot INTEGER PRIMARY KEY CHECK(slot=1), sequence INTEGER NOT NULL, binding TEXT NOT NULL CHECK(length(binding)=64),
 body TEXT NOT NULL CHECK(length(CAST(body AS BLOB))<=1024)
) STRICT;
CREATE TRIGGER durable_run_update BEFORE UPDATE ON durable_generation
WHEN NEW.slot IS NOT OLD.slot OR NEW.version IS NOT OLD.version OR NEW.generation IS NOT OLD.generation OR
 NOT EXISTS (SELECT 1 FROM durable_intent WHERE slot=1 AND phase='EFFECTS' AND sequence=OLD.watermark+1) OR
 NOT ((NEW.watermark=OLD.watermark AND NEW.covered_epoch=OLD.covered_epoch+1
   AND EXISTS (SELECT 1 FROM guard_context WHERE slot=1 AND active=0 AND effects>0)) OR
 (NEW.watermark=OLD.watermark+1 AND NEW.covered_epoch=OLD.covered_epoch AND
   EXISTS (SELECT 1 FROM durable_last l JOIN durable_intent i ON i.slot=1
   WHERE l.slot=1 AND l.sequence=NEW.watermark AND l.binding=i.binding)))
BEGIN SELECT RAISE(ABORT,'DURABLE_PINNED'); END;
CREATE TRIGGER durable_receipt_fixed BEFORE UPDATE ON durable_receipt BEGIN SELECT RAISE(ABORT,'DURABLE_PINNED'); END;
CREATE TRIGGER durable_receipt_retire BEFORE DELETE ON durable_receipt${retire} BEGIN SELECT RAISE(ABORT,'DURABLE_PINNED'); END;
`
    : `CREATE TRIGGER durable_generation_fixed_update BEFORE UPDATE ON durable_generation
WHEN NEW.slot IS NOT OLD.slot OR NEW.version IS NOT OLD.version OR NEW.generation IS NOT OLD.generation OR
 NEW.watermark IS NOT OLD.watermark OR OLD.covered_epoch!=0 OR NEW.covered_epoch!=1 OR
 NOT EXISTS (SELECT 1 FROM durable_intent WHERE slot=1 AND phase='EFFECTS') OR
 NOT EXISTS (SELECT 1 FROM guard_context WHERE slot=1 AND active=0 AND effects>0)
BEGIN SELECT RAISE(ABORT,'DURABLE_PINNED'); END;
`
}
CREATE TRIGGER durable_generation_fixed_delete BEFORE DELETE ON durable_generation BEGIN SELECT RAISE(ABORT,'DURABLE_PINNED'); END;
CREATE TRIGGER durable_intent_fixed_delete BEFORE DELETE ON durable_intent${retire} BEGIN SELECT RAISE(ABORT,'DURABLE_PINNED'); END;
CREATE TRIGGER durable_input_fixed_update BEFORE UPDATE ON durable_input BEGIN SELECT RAISE(ABORT,'DURABLE_PINNED'); END;
CREATE TRIGGER durable_input_fixed_delete BEFORE DELETE ON durable_input${retire} BEGIN SELECT RAISE(ABORT,'DURABLE_PINNED'); END;
CREATE TRIGGER durable_input_append BEFORE INSERT ON durable_input
WHEN NOT EXISTS (SELECT 1 FROM durable_intent WHERE slot=1 AND phase='RESERVED'
 AND NEW.ordinal=(SELECT coalesce(max(ordinal)+1,0) FROM durable_input)
 AND NEW.ordinal*8192<bytes AND length(NEW.data)=min(8192,bytes-NEW.ordinal*8192))
BEGIN SELECT RAISE(ABORT,'DURABLE_INPUT_REJECTED'); END;
CREATE TRIGGER durable_intent_transition BEFORE UPDATE ON durable_intent
WHEN NEW.slot IS NOT OLD.slot OR NEW.version IS NOT OLD.version OR NEW.generation IS NOT OLD.generation OR
 NEW.sequence IS NOT OLD.sequence OR NEW.protocol IS NOT OLD.protocol OR NEW.digest IS NOT OLD.digest OR
 NEW.count IS NOT OLD.count OR NEW.bytes IS NOT OLD.bytes OR NEW.batch IS NOT OLD.batch OR
 NEW.seal IS NOT OLD.seal OR NEW.plan IS NOT OLD.plan OR NEW.loss_groups IS NOT OLD.loss_groups OR NEW.binding IS NOT OLD.binding OR
 NOT ((OLD.phase='RESERVED' AND NEW.phase='EXECUTING'
    AND (SELECT coalesce(sum(length(data)),0) FROM durable_input)=OLD.bytes)
    OR (OLD.phase='EXECUTING' AND NEW.phase='EFFECTS'))
BEGIN SELECT RAISE(ABORT,'DURABLE_TRANSITION_REJECTED'); END;
PRAGMA user_version=${String(settlement ? settlementSchemaVersion : durableSchemaVersion)};`;
}

export const durableSchema = schema(false);
export const settlementSchema = schema(true);
export const combinedSettlementSchema = schema(true, combinedPlanEvidenceBytes);

const uuid = z.uuid();
const hash = z.string().regex(/^[a-f0-9]{64}$/);
const row = z.strictObject({
  version: z.literal(reservationVersion),
  generation: uuid,
  sequence: z.number().int().positive().max(Number.MAX_SAFE_INTEGER),
  protocol: z.literal(2),
  digest: hash,
  count: z.number().int().min(1).max(100),
  bytes: z.number().int().min(2).max(524288),
  batch: uuid,
  seal: hash,
  binding: hash,
  plan: z.string(),
  lossGroups: z.string(),
  phase: z.enum(['RESERVED', 'EXECUTING', 'EFFECTS']),
  tx: uuid.nullable(),
  evidence: hash.nullable(),
  outcomes: z.string().nullable(),
  valid: z.literal(1),
});

export function canonicalDurableInput(
  identity: BatchIdentity,
  input: readonly unknown[],
  settlement = false,
): Buffer {
  if (input.length !== identity.count || input.length < 1 || input.length > 100)
    throw new Error('DURABLE_INPUT_REJECTED');
  let remaining = 524287;
  const items: string[] = [];
  for (let i = 0; i < identity.count; i++) {
    const item = encodeObservation(input[i]);
    remaining -= Buffer.byteLength(item) + 1;
    if (remaining < 0) throw new Error('DURABLE_INPUT_REJECTED');
    items.push(item);
  }
  const data = Buffer.from('[' + items.join(',') + ']');
  if (
    (!settlement && identity.sequence !== 1) ||
    identity.bytes !== data.length ||
    identity.digest !== digest(data)
  )
    throw new Error('DURABLE_INPUT_REJECTED');
  return data;
}

export function compactDurablePlan(
  plan: DurablePlan,
  eventIds: readonly (readonly [number, string])[],
  witnesses: readonly unknown[] = [],
  condition: Readonly<{ symbol: string; threshold: string }> | null = null,
  evidenceVersion: EvidenceVersion = 3,
): string {
  const encoded = JSON.stringify({
    version: evidenceVersion,
    eventIds,
    witnesses,
    condition,
    outcomes: plan.outcomes,
    effects: plan.effects.map((effect) =>
      compactEffect(referenceEffect(effect, durableImageCommitment(evidenceVersion))),
    ),
  });
  if (Buffer.byteLength(encoded) > planEvidenceLimit(evidenceVersion))
    throw new Error('DURABLE_PLAN_REJECTED');
  return encoded;
}

function reservationBinding(
  intent: Pick<
    z.infer<typeof row>,
    | 'generation'
    | 'sequence'
    | 'digest'
    | 'count'
    | 'bytes'
    | 'batch'
    | 'seal'
    | 'plan'
    | 'lossGroups'
  >,
): string {
  return digest(
    JSON.stringify([
      reservationVersion,
      2,
      intent.generation,
      intent.sequence,
      intent.digest,
      intent.count,
      intent.bytes,
      intent.batch,
      intent.seal,
      intent.plan,
      intent.lossGroups,
    ]),
  );
}

export function reserveDurable(
  prepare: PrepareDurable,
  identity: BatchIdentity,
  data: Buffer,
  plan: DurablePlan,
  compact: string,
  lossGroups: string,
  evidenceVersion: EvidenceVersion = 3,
) {
  const started = performance.now();
  if (
    !z.literal(2).safeParse(identity.v).success ||
    !Number.isSafeInteger(identity.sequence) ||
    identity.sequence <= 0 ||
    !uuid.safeParse(identity.generation).success ||
    !uuid.safeParse(plan.batch).success
  )
    throw new Error('DURABLE_INPUT_REJECTED');
  const input = decodeReservationInput(identity, data);
  const { lossValidationMs, witnessValidationMs } = validateReservationPlan(
    input,
    plan.batch,
    plan.seal,
    compact,
    lossGroups,
    evidenceVersion,
  );
  const validationMs = performance.now() - started;
  const binding = reservationBinding({
    ...identity,
    batch: plan.batch,
    seal: plan.seal,
    plan: compact,
    lossGroups,
  });
  prepare(
    `INSERT INTO durable_intent VALUES(1,${String(reservationVersion)},?,?,?,?,?,?,?,?,?,?,?,'RESERVED',NULL,NULL,NULL)`,
  ).run(
    identity.generation,
    identity.sequence,
    identity.v,
    identity.digest,
    identity.count,
    identity.bytes,
    plan.batch,
    plan.seal,
    compact,
    lossGroups,
    binding,
  );
  const chunk = prepare('INSERT INTO durable_input VALUES(?,1,?)');
  for (let offset = 0; offset < data.length; offset += 8192)
    chunk.run(offset / 8192, data.subarray(offset, offset + 8192));
  return { reservationValidationMs: validationMs, lossValidationMs, witnessValidationMs };
}

export function inspectDurable(
  prepare: PrepareDurable,
  settlement = false,
  evidenceVersion?: EvidenceVersion,
) {
  const state =
    prepare(`SELECT CASE WHEN typeof(generation)='text' AND length(CAST(generation AS BLOB))=36 THEN generation END AS generation,
    version,watermark,covered_epoch FROM durable_generation WHERE slot=1`).get();
  if (
    state &&
    (!uuid.safeParse(state.generation).success ||
      state.version !== 1 ||
      typeof state.watermark !== 'number' ||
      !Number.isSafeInteger(state.watermark) ||
      state.watermark < 0 ||
      typeof state.covered_epoch !== 'number' ||
      !Number.isSafeInteger(state.covered_epoch) ||
      state.covered_epoch < 0 ||
      (!settlement && (state.watermark !== 0 || state.covered_epoch > 1)))
  )
    throw new Error('DURABLE_GENERATION_REJECTED');
  const raw = prepare(`SELECT version,sequence,protocol,count,bytes,
   CASE WHEN typeof(generation)='text' AND length(CAST(generation AS BLOB))=36 THEN generation END AS generation,
   CASE WHEN typeof(digest)='text' AND length(CAST(digest AS BLOB))=64 THEN digest END AS digest,
   CASE WHEN typeof(batch)='text' AND length(CAST(batch AS BLOB))=36 THEN batch END AS batch,
   CASE WHEN typeof(seal)='text' AND length(CAST(seal AS BLOB))=64 THEN seal END AS seal,
   CASE WHEN typeof(binding)='text' AND length(CAST(binding AS BLOB))=64 THEN binding END AS binding,
   CASE WHEN typeof(plan)='text' AND length(CAST(plan AS BLOB))+length(CAST(loss_groups AS BLOB))<=${String(planEvidenceLimit(evidenceVersion ?? 3))} THEN plan END AS plan,
   CASE WHEN typeof(loss_groups)='text' AND length(CAST(loss_groups AS BLOB))<=${String(maxLossEvidenceBytes)} THEN loss_groups END AS lossGroups,
   CASE WHEN typeof(phase)='text' AND length(CAST(phase AS BLOB))<=9 THEN phase END AS phase,
   CASE WHEN typeof(tx)='text' AND length(CAST(tx AS BLOB))=36 THEN tx END AS tx,
   CASE WHEN typeof(evidence)='text' AND length(CAST(evidence AS BLOB))=64 THEN evidence END AS evidence,
   CASE WHEN typeof(outcomes)='text' AND length(CAST(outcomes AS BLOB))<=53248 THEN outcomes END AS outcomes,
   ((tx IS NULL OR typeof(tx)='text' AND length(CAST(tx AS BLOB))=36)
    AND (evidence IS NULL OR typeof(evidence)='text' AND length(CAST(evidence AS BLOB))=64)
    AND (outcomes IS NULL OR typeof(outcomes)='text' AND length(CAST(outcomes AS BLOB))<=53248)) AS valid
   FROM durable_intent WHERE slot=1`).get();
  const chunks =
    prepare(`SELECT ordinal, CASE WHEN typeof(data)='blob' AND length(data) BETWEEN 1 AND 8192 THEN data END AS data
     FROM durable_input ORDER BY ordinal LIMIT 65`).all();
  if (!raw) {
    if (chunks.length || (state && (!settlement || state.watermark === 0)))
      throw new Error('DURABLE_SLOT_REJECTED');
    return {
      generation: state?.generation,
      watermark: Number(state?.watermark ?? 0),
      coveredEpoch: Number(state?.covered_epoch ?? 0),
      intent: null,
      plan: null,
      rebuilt: null,
      input: null,
    };
  }
  const intent = row.parse(raw);
  const data: Uint8Array[] = [];
  let bytes = 0;
  if (chunks.length !== Math.ceil(intent.bytes / 8192)) throw new Error('DURABLE_SLOT_REJECTED');
  for (const [i, chunk] of chunks.entries()) {
    if (
      chunk.ordinal !== i ||
      !(chunk.data instanceof Uint8Array) ||
      chunk.data.length !== Math.min(8192, intent.bytes - bytes)
    )
      throw new Error('DURABLE_SLOT_REJECTED');
    bytes += chunk.data.length;
    data.push(chunk.data);
  }
  if (
    intent.generation !== state?.generation ||
    intent.sequence !== Number(state.watermark) + 1 ||
    (!settlement && intent.phase !== 'EFFECTS' && state.covered_epoch !== 0) ||
    bytes !== intent.bytes ||
    reservationBinding(intent) !== intent.binding ||
    (intent.phase === 'EFFECTS'
      ? !intent.tx || !intent.evidence || intent.outcomes === null
      : intent.tx !== null || intent.evidence !== null || intent.outcomes !== null)
  )
    throw new Error('DURABLE_SLOT_REJECTED');
  const input = decodeReservationInput(intent, Buffer.concat(data, bytes));
  const { plan, rebuilt } = validateReservationPlan(
    input,
    intent.batch,
    intent.seal,
    intent.plan,
    intent.lossGroups,
    evidenceVersion,
  );
  return {
    generation: intent.generation,
    watermark: Number(state.watermark),
    coveredEpoch: Number(state.covered_epoch),
    intent,
    plan,
    rebuilt,
    input,
  };
}

export function durableSchemaIdentity(db: DatabaseSync): string {
  const objects = db
    .prepare(
      `SELECT CASE WHEN length(CAST(name AS BLOB))<=128 THEN name END AS name,
    CASE WHEN length(CAST(sql AS BLOB))<=16384 THEN sql END AS sql FROM sqlite_schema
    WHERE sql IS NOT NULL ORDER BY name LIMIT 129`,
    )
    .all();
  if (objects.length > 128 || objects.some((object) => !object.sql || !object.name))
    throw new Error('DURABLE_SCHEMA_REJECTED');
  return digest(JSON.stringify(objects));
}

export function validateRecordedOutcome(
  prepare: PrepareDurable,
  intent: NonNullable<ReturnType<typeof inspectDurable>['intent']>,
  count: number,
  plan: NonNullable<ReturnType<typeof inspectDurable>['plan']>,
): void {
  const hashField = (name: string) =>
    `CASE WHEN typeof(${name})='blob' AND length(${name})=32 THEN hex(${name}) END`;
  const journal = prepare(`SELECT ordinal,
    CASE WHEN length(CAST(tx AS BLOB))=36 THEN tx END AS tx, version,
    CASE WHEN length(CAST(table_name AS BLOB))<=32 THEN table_name END AS table_name,
    CASE WHEN length(CAST(op AS BLOB))<=6 THEN op END AS op,
    ${hashField('key_hash')} AS key_hash, ${hashField('prior_hash')} AS prior_hash, ${hashField('next_hash')} AS next_hash,
    (prior_hash IS NULL) AS prior_null, (next_hash IS NULL) AS next_null
    FROM guard_journal ORDER BY ordinal LIMIT 865`).all();
  if (
    count !== journal.length ||
    count !== plan.effects.length ||
    plan.outcomes.length !== intent.count ||
    JSON.stringify(plan.outcomes) !== intent.outcomes
  )
    throw new Error('DURABLE_OUTCOME_REJECTED');
  const actual = journal.map((record, ordinal) => {
    const expected = plan.effects[ordinal];
    const lower = (value: unknown) => (typeof value === 'string' ? value.toLowerCase() : null);
    const encode = (value: unknown) =>
      typeof value === 'string' ? Buffer.from(value, 'hex').toString('base64') : null;
    if (
      !expected ||
      record.ordinal !== ordinal ||
      record.tx !== intent.tx ||
      record.version !== 1 ||
      record.table_name !== expected[0] ||
      record.op !== expected[1] ||
      encode(record.key_hash) !== expected[3] ||
      encode(record.prior_hash) !== expected[4] ||
      encode(record.next_hash) !== expected[5] ||
      (record.prior_null !== 1 && record.prior_hash === null) ||
      (record.next_null !== 1 && record.next_hash === null)
    )
      throw new Error('DURABLE_OUTCOME_REJECTED');
    return [
      ordinal,
      record.table_name,
      record.op,
      lower(record.key_hash),
      lower(record.prior_hash),
      lower(record.next_hash),
    ];
  });
  if (
    digest(JSON.stringify([1, intent.seal, Number(count > 0), plan.outcomes, actual])) !==
    intent.evidence
  )
    throw new Error('DURABLE_OUTCOME_REJECTED');
}
