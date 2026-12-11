import { inspectDurable, validateRecordedOutcome, type PrepareDurable } from './durable-intent.js';
import type { EvidenceVersion, ReadGuarded } from './effect-plan.js';
import { guardedVersion } from './guarded-schema.js';
import { readRetainedSettlement } from './recovery-action.js';
import { verifyKnownLossRows } from './recovery-stream.js';
import { readCheckpoint, type RebaselineCheckpoint } from './rebaseline.js';

export function readStoredReceipt(prepare: PrepareDurable) {
  const row = prepare(
    "SELECT CASE WHEN typeof(body)='text' AND length(CAST(body AS BLOB))<=1024 THEN body END AS body FROM durable_receipt WHERE slot=1",
  ).get();
  if (row && typeof row.body !== 'string') throw new Error('DURABLE_RECEIPT_REJECTED');
  return row?.body;
}

export function readStoredSettlement(
  prepare: PrepareDurable,
  read: ReadGuarded,
  recoveryTerminal: boolean,
  knownLoss: boolean,
) {
  const row = prepare(
    "SELECT sequence, CASE WHEN typeof(binding)='text' AND length(CAST(binding AS BLOB))=64 THEN binding END AS binding, CASE WHEN typeof(body)='text' AND length(CAST(body AS BLOB))<=1024 THEN body END AS body FROM durable_last WHERE slot=1",
  ).get();
  if (!row) return undefined;
  const last = readRetainedSettlement(row.body, recoveryTerminal);
  if (last.sequence !== row.sequence || last.binding !== row.binding)
    throw new Error('DURABLE_SETTLEMENT_REJECTED');
  if (last.v === 3) {
    if (!knownLoss) throw new Error('RECOVERY_SCHEMA_REJECTED');
    verifyKnownLossRows(last, read);
  }
  return last;
}

type Settlement = ReturnType<typeof readStoredSettlement>;

export function validateDurableSlot(
  prepare: PrepareDurable,
  settlement: boolean,
  evidenceVersion: EvidenceVersion,
  last: Settlement,
) {
  const slot = inspectDurable(prepare, settlement, evidenceVersion);
  if (
    (last && (last.generation !== slot.generation || last.sequence !== slot.watermark)) ||
    (!last && slot.watermark !== 0)
  )
    throw new Error('DURABLE_WATERMARK_REJECTED');
  const context = prepare(
    `SELECT CASE WHEN length(CAST(tx AS BLOB))=36 THEN tx END AS tx,
    CASE WHEN length(CAST(batch AS BLOB))=36 THEN batch END AS batch,
    CASE WHEN length(seal)=32 THEN seal END AS seal, version, active, effects FROM guard_context WHERE slot=1`,
  ).get();
  const journalCount = prepare('SELECT count(*) AS n FROM guard_journal').get()?.n;
  const permit = prepare('SELECT 1 FROM guard_permit LIMIT 1').get();
  const intent = slot.intent;
  if (
    permit ||
    (intent?.phase === 'EFFECTS'
      ? context?.tx !== intent.tx ||
        context.batch !== intent.batch ||
        !(context.seal instanceof Uint8Array) ||
        Buffer.from(context.seal).toString('hex') !== intent.seal ||
        context.version !== guardedVersion ||
        context.active !== 0 ||
        context.effects !== journalCount ||
        slot.coveredEpoch !== (last?.epoch ?? 0) + Number(Number(journalCount) > 0)
      : context !== undefined || journalCount !== 0 || slot.coveredEpoch !== (last?.epoch ?? 0))
  )
    throw new Error('DURABLE_OUTCOME_REJECTED');
  if (intent?.phase === 'EFFECTS' && slot.plan)
    validateRecordedOutcome(prepare, intent, Number(journalCount), slot.plan);
  if (settlement && (readStoredReceipt(prepare) !== undefined) !== (intent?.phase === 'EFFECTS'))
    throw new Error('DURABLE_RECEIPT_REJECTED');
  return slot;
}

export function readStoredCheckpoint(prepare: PrepareDurable) {
  const row = prepare(
    "SELECT CASE WHEN typeof(body)='text' AND length(CAST(body AS BLOB))<=1024 THEN body END AS body FROM rebaseline_checkpoint WHERE slot=1",
  ).get();
  return row ? readCheckpoint(row.body) : undefined;
}

export function validateCheckpointLineage(
  checkpoint: RebaselineCheckpoint | undefined,
  slot: ReturnType<typeof validateDurableSlot>,
  last: Settlement,
) {
  if (!checkpoint) return;
  if (
    (slot.generation !== undefined && slot.generation !== checkpoint.generation) ||
    checkpoint.watermark > slot.watermark ||
    (checkpoint.watermark === slot.watermark && checkpoint.terminal !== (last?.seal ?? null)) ||
    ((!checkpoint.complete || checkpoint.activation === null) &&
      (checkpoint.watermark !== slot.watermark || slot.intent))
  )
    throw new Error('REBASELINE_CHECKPOINT_REJECTED');
}
