import { z } from 'zod';
import { readRetainedSettlement } from './recovery-action.js';
import { maxReceiptBytes } from './durable-receipt.js';
import { observationLimits } from './observation-protocol.js';

const hash = z.string().regex(/^[a-f0-9]{64}$/);
const number = z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER);
const batch = z.strictObject({
  generation: z.uuid(),
  sequence: number.min(1),
  digest: hash,
  count: number.min(1).max(100),
  bytes: number.min(2).max(524288),
  binding: hash,
  phase: z.enum(['RESERVED', 'EXECUTING', 'EFFECTS']),
});
const unresolved = z.discriminatedUnion('outcome', [
  z.strictObject({ outcome: z.literal('COMMITTED'), batch, receipt: hash }),
  z.strictObject({
    outcome: z.literal('NOT_COMMITTED'),
    batch,
    lossGroups: number.min(1).max(60),
    lossDigest: hash,
  }),
  z.strictObject({ outcome: z.literal('AMBIGUOUS'), batch }),
]);
const inspection = z.discriminatedUnion('status', [
  z.strictObject({ status: z.literal('UNAVAILABLE') }),
  z.strictObject({
    status: z.literal('AVAILABLE'),
    generation: z.uuid().nullable(),
    watermark: number,
    last: z.string().max(maxReceiptBytes).nullable(),
    unresolved: unresolved.nullable(),
  }),
]);
const report = z.strictObject({
  v: z.literal(1),
  schema: z.union([z.literal(5), z.literal(6), z.literal(7), z.literal(8)]),
  evidenceVersion: z.union([z.literal(3), z.literal(4), z.literal(5)]),
  pid: number.min(1).max(0xffffffff),
  launch: z.uuid(),
  inspection,
  checkpoint: z
    .strictObject({
      operation: z.uuid(),
      session: z.uuid(),
      cursor: number.max(30),
      complete: z.boolean(),
      scope: hash,
    })
    .optional(),
  metrics: z.strictObject({
    attestationUs: number,
    ownershipUs: number,
    startupUs: number,
    schemaUs: number,
    inspectUs: number,
    receiptUs: number,
    statements: number.max(64),
    rss: number,
  }),
});

export type RecoveryInspection = z.infer<typeof inspection>;
export type RecoveryReport = z.infer<typeof report>;
type ReadonlyReportTree<T> = {
  readonly [Key in keyof T]: ReadonlyReportTree<T[Key]>;
};
export type PublishedRecoveryReport = ReadonlyReportTree<RecoveryReport>;
export const recoveryBatchIdentity = batch;

export function parseRecoveryReport(json: string): RecoveryReport {
  if (Buffer.byteLength(json) + 2 > observationLimits.controlFrameBytes)
    throw new Error('RECOVERY_FRAME_LIMIT');
  const value = report.parse(JSON.parse(json));
  if (value.evidenceVersion !== (value.schema === 8 ? 5 : value.schema === 7 ? 4 : 3))
    throw new Error('RECOVERY_IDENTITY_REJECTED');
  if (value.checkpoint && value.schema !== 8) throw new Error('RECOVERY_IDENTITY_REJECTED');
  const result = value.inspection;
  if (result.status === 'AVAILABLE') {
    const last = result.last === null ? null : readRetainedSettlement(result.last, true);
    if (last?.v === 3 && value.schema === 5) throw new Error('RECOVERY_IDENTITY_REJECTED');
    const current = result.unresolved;
    if (
      (last
        ? last.sequence !== result.watermark || last.generation !== result.generation
        : result.watermark !== 0) ||
      (current &&
        (current.batch.generation !== result.generation ||
          current.batch.sequence !== result.watermark + 1)) ||
      (!current && result.watermark === 0 && result.generation !== null) ||
      (current?.outcome === 'COMMITTED' && current.batch.phase !== 'EFFECTS') ||
      (current?.outcome === 'NOT_COMMITTED' &&
        (current.batch.phase !== 'RESERVED' || current.lossGroups > current.batch.count))
    )
      throw new Error('RECOVERY_IDENTITY_REJECTED');
  }
  return value;
}

function freezeReportTree(value: object): void {
  for (const child of Object.values(value) as unknown[]) {
    if (typeof child === 'object' && child !== null) freezeReportTree(child);
  }
  Object.freeze(value);
}

export function parsePublishedRecoveryReport(json: string): PublishedRecoveryReport {
  // Validation parses a bounded JSON frame into a new tree owned by the controller.
  const value = parseRecoveryReport(json);
  freezeReportTree(value);
  return value;
}

export function encodeRecoveryReport(value: RecoveryReport): string {
  const json = JSON.stringify(value);
  parseRecoveryReport(json);
  return '!' + json + '\n';
}

export function recoverySequence(
  inspection: RecoveryInspection,
  generation: string,
  sequence: number,
) {
  if (inspection.status === 'UNAVAILABLE') return 'UNAVAILABLE';
  if (!number.min(1).safeParse(sequence).success || generation !== inspection.generation)
    return 'CONTRADICTORY';
  if (inspection.unresolved?.batch.sequence === sequence) return 'UNRESOLVED';
  if (sequence === inspection.watermark) return 'LAST_SETTLED';
  return sequence < inspection.watermark ? 'OLDER' : 'FUTURE';
}
