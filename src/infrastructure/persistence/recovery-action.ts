import { z } from 'zod';
import {
  assertReceiptCounts,
  lastSettlement,
  maxReceiptBytes,
  readLast,
  receiptCounters,
  type DurableReceipt,
} from './durable-receipt.js';
import { observationLimits } from './observation-protocol.js';
import { evidenceDigest } from './reservation-evidence.js';

const hash = z.string().regex(/^[0-9a-f]{64}$/);
const integer = z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER);
const originalBatch = {
  generation: z.uuid(),
  sequence: integer.min(1),
  digest: hash,
  count: integer.min(1).max(100),
  bytes: integer.min(2).max(observationLimits.batchBytes),
  binding: hash,
};
const original = {
  generation: originalBatch.generation,
  sequence: originalBatch.sequence,
  digest: originalBatch.digest,
  count: originalBatch.count,
  bytes: originalBatch.bytes,
  receipt: hash,
  binding: originalBatch.binding,
};
const timestamp = z.string().max(40).pipe(z.iso.datetime());
const recovered = z.strictObject({
  v: z.literal(2),
  outcome: z.literal('COMMITTED_RECOVERY'),
  ...original,
  batch: z.uuid(),
  authorization: z.uuid(),
  effect: hash,
  epoch: integer,
  counters: receiptCounters.extend({
    latest: z.string().max(40).pipe(z.iso.datetime()).nullable(),
  }),
  seal: hash,
});
const knownLoss = z
  .strictObject({
    v: z.literal(3),
    outcome: z.literal('KNOWN_LOSS_RECOVERY'),
    ...originalBatch,
    batch: z.uuid(),
    authorization: z.uuid(),
    at: timestamp,
    groups: integer.min(1).max(60),
    groupSeal: hash,
    effects: integer.min(1).max(240),
    effect: hash,
    firstLoss: integer.min(1).max(Number.MAX_SAFE_INTEGER - 59),
    lossSeal: hash,
    epoch: integer.min(1),
    externalLossUnknown: z.literal(true),
    seal: hash,
  })
  .refine(
    (t) =>
      t.groups <= t.count &&
      t.effects >= t.groups + 1 &&
      t.effects <= 4 * t.groups &&
      t.epoch <= t.sequence,
  );
export type KnownLossTerminal = z.infer<typeof knownLoss>;
export function knownLossTerminal(body: Omit<KnownLossTerminal, 'seal'>) {
  return boundedTerminal(knownLoss.parse({ ...body, seal: evidenceDigest(JSON.stringify(body)) }));
}

function boundedTerminal(value: unknown) {
  const text = JSON.stringify(value);
  if (Buffer.byteLength(text) > maxReceiptBytes) throw new Error('RECOVERY_TERMINAL_LIMIT');
  return text;
}

type CommittedTerminal = z.infer<typeof recovered>;

function checkRecovered(terminal: CommittedTerminal) {
  assertReceiptCounts(terminal.count, terminal.counters);
  if (terminal.epoch > terminal.sequence) throw new Error('RECOVERY_TERMINAL_REJECTED');
  return terminal;
}

export function committedTerminal(receipt: DurableReceipt, authorization: string) {
  const {
    generation,
    sequence,
    digest,
    count,
    bytes,
    receipt: proof,
    binding,
    epoch,
  } = lastSettlement(receipt);
  const body = {
    v: 2 as const,
    outcome: 'COMMITTED_RECOVERY' as const,
    generation,
    sequence,
    digest,
    count,
    bytes,
    receipt: proof,
    binding,
    batch: receipt.batch,
    authorization,
    effect: receipt.effect,
    epoch,
    counters: receipt.counters,
  };
  return encodeTerminal({ ...body, seal: evidenceDigest(JSON.stringify(body)) });
}

function encodeTerminal(terminal: CommittedTerminal) {
  return boundedTerminal(checkRecovered(recovered.parse(terminal)));
}

export function readRetainedSettlement(value: unknown, allowRecovery: boolean) {
  if (typeof value !== 'string' || Buffer.byteLength(value) > maxReceiptBytes)
    throw new Error('RECOVERY_TERMINAL_REJECTED');
  if (!allowRecovery) return readLast(value);
  const parsed: unknown = JSON.parse(value);
  if (typeof parsed !== 'object' || parsed === null || !('v' in parsed) || parsed.v === 1)
    return readLast(value);
  const terminal =
    parsed.v === 3 ? knownLoss.parse(parsed) : checkRecovered(recovered.parse(parsed));
  const { seal, ...body } = terminal;
  if (boundedTerminal(terminal) !== value || evidenceDigest(JSON.stringify(body)) !== seal)
    throw new Error('RECOVERY_TERMINAL_REJECTED');
  return terminal;
}

const transport = { v: z.literal(1), launch: z.uuid(), pid: integer.min(1).max(0xffffffff) };
const action = z.discriminatedUnion('kind', [
  z.strictObject({
    kind: z.literal('SETTLE_COMMITTED'),
    ...original,
    batch: z.uuid(),
    authorization: z.uuid(),
    watermark: integer,
  }),
  z.strictObject({
    kind: z.literal('SETTLE_KNOWN_LOSS'),
    ...originalBatch,
    batch: z.uuid(),
    authorization: z.uuid(),
    watermark: integer,
    groupSeal: hash,
    at: timestamp,
  }),
  z.strictObject({
    kind: z.literal('RECONCILE_LOSS'),
    ...originalBatch,
    batch: z.uuid(),
    authorization: z.uuid(),
    seal: hash,
  }),
  z.strictObject({
    kind: z.literal('RECONCILE'),
    ...original,
    authorization: z.uuid(),
    seal: hash,
  }),
]);
const command = z.strictObject({ ...transport, action });
export type RecoveryAction = z.infer<typeof action>;

const confirmation = z.strictObject({
  ...transport,
  authorization: z.uuid(),
  result: z.enum(['COMMITTED_RECOVERY', 'KNOWN_LOSS_RECOVERY', 'PREVIOUSLY_SETTLED', 'REFUSED']),
  terminal: z.string().max(maxReceiptBytes).nullable(),
});

function checkAction(input: unknown) {
  const value = command.parse(input);
  if ('watermark' in value.action && value.action.watermark !== value.action.sequence - 1)
    throw new Error('RECOVERY_ACTION_WATERMARK_REJECTED');
  return value;
}

function checkConfirmation(input: unknown) {
  const value = confirmation.parse(input);
  if ((value.terminal === null) !== (value.result === 'REFUSED'))
    throw new Error('RECOVERY_CONFIRMATION_REJECTED');
  if (value.terminal !== null) {
    const terminal = readRetainedSettlement(value.terminal, true);
    if (
      value.result === 'KNOWN_LOSS_RECOVERY' &&
      (terminal.v !== 3 || terminal.authorization !== value.authorization)
    )
      throw new Error('RECOVERY_CONFIRMATION_REJECTED');
    if (
      value.result === 'COMMITTED_RECOVERY' &&
      (terminal.v !== 2 || terminal.authorization !== value.authorization)
    )
      throw new Error('RECOVERY_CONFIRMATION_REJECTED');
  }
  return value;
}

function bounded(json: string): string {
  if (Buffer.byteLength(json) + 2 > observationLimits.controlFrameBytes)
    throw new Error('RECOVERY_ACTION_FRAME_LIMIT');
  return json;
}

export type RecoveryCommand = z.infer<typeof command>;
export type RecoveryConfirmation = z.infer<typeof confirmation>;
export const parseRecoveryCommand = (json: string) => checkAction(JSON.parse(bounded(json)));
export const parseRecoveryConfirmation = (json: string) =>
  Object.freeze(checkConfirmation(JSON.parse(bounded(json))));
export const encodeRecoveryCommand = (value: RecoveryCommand) =>
  '!' + bounded(JSON.stringify(checkAction(value))) + '\n';
export const encodeRecoveryConfirmation = (value: RecoveryConfirmation) =>
  '!' + bounded(JSON.stringify(checkConfirmation(value))) + '\n';

type RecoveryOriginal = Pick<CommittedTerminal, keyof typeof original>;

export function matchesRecoveryOriginal(a: RecoveryOriginal, b: RecoveryOriginal) {
  return (
    a.generation === b.generation &&
    a.sequence === b.sequence &&
    a.digest === b.digest &&
    a.count === b.count &&
    a.bytes === b.bytes &&
    a.receipt === b.receipt &&
    a.binding === b.binding
  );
}

type RecoveryBatch = Pick<KnownLossTerminal, keyof typeof originalBatch>;

export function matchesRecoveryBatch(a: RecoveryBatch, b: RecoveryBatch) {
  return (
    a.generation === b.generation &&
    a.sequence === b.sequence &&
    a.digest === b.digest &&
    a.count === b.count &&
    a.bytes === b.bytes &&
    a.binding === b.binding
  );
}

export function matchesRetainedAction(
  last: ReturnType<typeof readRetainedSettlement>,
  action: RecoveryAction,
) {
  if (!matchesRecoveryBatch(last, action)) return false;
  switch (action.kind) {
    case 'SETTLE_COMMITTED':
      return (
        last.v === 2 &&
        last.batch === action.batch &&
        last.receipt === action.receipt &&
        last.authorization === action.authorization
      );
    case 'SETTLE_KNOWN_LOSS':
      return (
        last.v === 3 &&
        last.batch === action.batch &&
        last.groupSeal === action.groupSeal &&
        last.at === action.at &&
        last.authorization === action.authorization
      );
    case 'RECONCILE':
      return last.v !== 3 && last.receipt === action.receipt && last.seal === action.seal;
    case 'RECONCILE_LOSS':
      return last.v === 3 && last.batch === action.batch && last.seal === action.seal;
  }
}
