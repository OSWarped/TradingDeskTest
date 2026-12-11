import { hashGapWitness } from './compact-gap.js';
import { z } from 'zod';
import { compareUtcTimestamps } from '../../core/domain/utc-timestamp.js';
import {
  durableImageCommitment,
  type EvidenceVersion,
  keyOf,
  type Effect,
  type InputOutcome,
  type ReadGuarded,
} from './effect-plan.js';
import { evidenceDigest } from './reservation-evidence.js';
import type { inspectDurable } from './durable-intent.js';
import { observationLimits, type SyntheticObservation } from './observation-protocol.js';

export const maxReceiptBytes = 1024;
const hash = z.string().regex(/^[a-f0-9]{64}$/);
const sequence = z.number().int().min(1).max(Number.MAX_SAFE_INTEGER);
const count = z.number().int().min(0).max(100);
const identity = {
  generation: z.uuid(),
  sequence,
  digest: hash,
  count: count.min(1),
  bytes: z.number().int().min(2).max(524288),
};
export const receiptCounters = z.strictObject({
  inserted: count,
  prior: count,
  duplicate: count,
  quote: count,
  trade: count,
  eligible: count,
  history: count,
  late: count,
  advanced: count,
  gaps: count,
  conditions: count,
  loss: z.literal(0),
  latest: z.iso.datetime().nullable(),
});
const receipt = z.strictObject({
  v: z.literal(1),
  schema: z.union([z.literal(5), z.literal(7), z.literal(8)]),
  evidenceVersion: z.union([z.literal(3), z.literal(4), z.literal(5)]),
  ...identity,
  batch: z.uuid(),
  binding: hash,
  seal: hash,
  fence: hash,
  tx: z.uuid(),
  effect: hash,
  epoch: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER),
  counters: receiptCounters,
});
export type DurableReceipt = z.infer<typeof receipt>;
export type SettlementIdentity = z.infer<typeof settlementIdentity>;
const settlementIdentity = z.strictObject({ ...identity, receipt: hash });
const last = z.strictObject({
  v: z.literal(1),
  ...settlementIdentity.shape,
  binding: hash,
  epoch: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER),
  seal: hash,
});
export type LastSettlement = z.infer<typeof last>;

function bounded(value: unknown): string {
  const text = JSON.stringify(value);
  if (Buffer.byteLength(text) > maxReceiptBytes) throw new Error('DURABLE_RECEIPT_LIMIT');
  return text;
}

export function receiptIdentity(value: DurableReceipt): SettlementIdentity {
  const { generation, sequence, digest, count, bytes } = value;
  return {
    generation,
    sequence,
    digest,
    count,
    bytes,
    receipt: evidenceDigest(encodeReceipt(value)),
  };
}

export function parseReceipt(value: unknown): DurableReceipt {
  const parsed = receipt.parse(value);
  if (parsed.schema !== (parsed.evidenceVersion === 5 ? 8 : parsed.evidenceVersion === 4 ? 7 : 5))
    throw new Error('DURABLE_RECEIPT_REJECTED');
  bounded(parsed);
  assertReceiptCounts(parsed.count, parsed.counters);
  return parsed;
}

export function assertReceiptCounts(count: number, c: DurableReceipt['counters']): void {
  if (
    c.inserted + c.prior + c.duplicate !== count ||
    c.quote + c.trade !== count ||
    c.eligible + c.history !== c.inserted ||
    c.late + c.advanced > c.inserted ||
    c.advanced > c.eligible ||
    c.gaps > c.advanced ||
    c.conditions > c.advanced ||
    (c.latest === null) !== (c.inserted === 0)
  )
    throw new Error('DURABLE_RECEIPT_TOTALS_REJECTED');
}

export function encodeReceipt(value: DurableReceipt): string {
  return bounded(parseReceipt(value));
}

export function readReceipt(body: unknown): DurableReceipt {
  if (typeof body !== 'string' || Buffer.byteLength(body) > maxReceiptBytes)
    throw new Error('DURABLE_RECEIPT_REJECTED');
  const value = parseReceipt(JSON.parse(body));
  if (bounded(value) !== body) throw new Error('DURABLE_RECEIPT_REJECTED');
  return value;
}

export function lastSettlement(value: DurableReceipt): LastSettlement {
  const body = {
    v: 1 as const,
    ...receiptIdentity(value),
    binding: value.binding,
    epoch: value.epoch,
  };
  return { ...body, seal: evidenceDigest(bounded(body)) };
}

export function readLast(body: unknown): LastSettlement {
  if (typeof body !== 'string' || Buffer.byteLength(body) > maxReceiptBytes)
    throw new Error('DURABLE_SETTLEMENT_REJECTED');
  const value = last.parse(JSON.parse(body));
  const { seal, ...identity } = value;
  if (bounded(value) !== body || evidenceDigest(bounded(identity)) !== seal)
    throw new Error('DURABLE_SETTLEMENT_REJECTED');
  return value;
}

export function matchesSettlement(a: SettlementIdentity, b: SettlementIdentity) {
  return (
    a.generation === b.generation &&
    a.sequence === b.sequence &&
    a.digest === b.digest &&
    a.count === b.count &&
    a.bytes === b.bytes &&
    a.receipt === b.receipt
  );
}

type Intent = NonNullable<ReturnType<typeof inspectDurable>['intent']>;
export function buildReceipt(
  intent: Intent,
  epoch: number,
  input: readonly SyntheticObservation[],
  outcomes: readonly InputOutcome[],
  effects: readonly Effect[],
  evidenceVersion: EvidenceVersion = 3,
): DurableReceipt {
  if (
    !intent.evidence ||
    !intent.tx ||
    intent.phase !== 'EFFECTS' ||
    outcomes.length !== input.length
  )
    throw new Error('DURABLE_RECEIPT_REJECTED');
  const c: z.infer<typeof receiptCounters> = {
    inserted: 0,
    prior: 0,
    duplicate: 0,
    quote: 0,
    trade: 0,
    eligible: 0,
    history: 0,
    late: 0,
    advanced: 0,
    gaps: 0,
    conditions: 0,
    loss: 0,
    latest: null,
  };
  for (const [ordinal, o] of outcomes.entries()) {
    const item = input[ordinal];
    if (!item) throw new Error('DURABLE_RECEIPT_REJECTED');
    c[item.kind]++;
    if (o.outcome === 'prior_duplicate') c.prior++;
    else if (o.outcome === 'batch_duplicate') c.duplicate++;
    else {
      c.inserted++;
      // Keep the first inserted input on ties so its original text survives.
      if (c.latest === null || compareUtcTimestamps(item.observedAt, c.latest) > 0)
        c.latest = item.observedAt;
      if (o.disposition === 'late') c.late++;
    }
  }
  for (const e of effects) {
    if (e.table === 'observations') {
      if (e.after?.[7] === 'STATE_ELIGIBLE') c.eligible++;
      else c.history++;
    }
    if (e.table === 'latest') c.advanced++;
    if (e.table === 'gaps') c.gaps++;
    if (e.table === 'conditions') c.conditions++;
  }
  const {
    generation,
    sequence,
    digest,
    count,
    bytes,
    batch,
    binding,
    seal,
    evidence: effect,
    tx,
  } = intent;
  const fence = evidenceDigest(
    JSON.stringify(['W03D/fence/v1', binding, sequence - 1, epoch - Number(effects.length > 0)]),
  );
  return parseReceipt({
    v: 1,
    schema: evidenceVersion === 5 ? 8 : evidenceVersion === 4 ? 7 : 5,
    evidenceVersion,
    generation,
    sequence,
    digest,
    count,
    bytes,
    batch,
    binding,
    seal,
    fence,
    tx,
    effect,
    epoch,
    counters: c,
  });
}

export function validateTerminalRows(
  effects: readonly Effect[],
  witnesses: NonNullable<ReturnType<typeof inspectDurable>['plan']>['witnesses'],
  read: ReadGuarded,
  evidenceVersion: EvidenceVersion = 3,
) {
  const terminal = new Map<string, Effect>();
  const changed = new Map<string, string | null>();
  const token = (table: Effect['table'], lookup: string, key: ReturnType<typeof keyOf>) =>
    JSON.stringify([table, lookup, key]);
  for (const effect of effects) terminal.set(token(effect.table, 'key', keyOf(effect)), effect);
  for (const effect of terminal.values()) {
    const { table, before, after } = effect;
    const key = keyOf(effect);
    const actual = read(table, key);
    const isCompact = table === 'gaps' && evidenceVersion >= 4;
    const digest =
      after &&
      (isCompact ? hashGapWitness(after) : durableImageCommitment(evidenceVersion)(table, after));
    if (
      isCompact
        ? (actual && durableImageCommitment(evidenceVersion)(table, actual)) !== digest
        : JSON.stringify(actual) !== JSON.stringify(after)
    )
      throw new Error('DURABLE_RECEIPT_POSTIMAGE');
    changed.set(token(table, 'key', key), digest);
    if (table === 'observations' || table === 'conditions') {
      const lookup = table === 'observations' ? 'identity' : 'originator';
      if (before) changed.set(token(table, lookup, [before[1] ?? null]), null);
      if (after) changed.set(token(table, lookup, [after[1] ?? null]), digest);
    }
    if (table === 'gaps') {
      if (before?.[4] === null) changed.set(token(table, 'active-gap', before.slice(1, 3)), null);
      if (after?.[4] === null) changed.set(token(table, 'active-gap', after.slice(1, 3)), digest);
    }
    if (table === 'sessions') {
      if (before?.[3] === null) changed.set(token(table, 'active-session', []), null);
      if (after?.[3] === null) changed.set(token(table, 'active-session', []), digest);
    }
  }
  for (const [table, lookup, key, prior] of witnesses) {
    const id = token(table, lookup, key);
    const expected = changed.has(id) ? changed.get(id) : prior;
    const actual = read(table, key, lookup);
    if ((actual && durableImageCommitment(evidenceVersion)(table, actual)) !== expected)
      throw new Error('DURABLE_RECEIPT_HISTORICAL');
  }
}

const command = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('ACK'), pid: sequence, receipt, receiptHash: hash }),
  z.strictObject({
    kind: z.literal('RECEIPT_REQUEST'),
    pid: sequence,
    identity: z.strictObject(identity),
  }),
  z.strictObject({ kind: z.literal('SETTLE'), pid: sequence, identity: settlementIdentity }),
  z.strictObject({
    kind: z.literal('SETTLED'),
    pid: sequence,
    identity: settlementIdentity,
    seal: hash,
  }),
]);
export type DurableMessage = z.infer<typeof command>;
export function parseDurableMessage(json: string): DurableMessage {
  if (Buffer.byteLength(json) + 2 > observationLimits.controlFrameBytes)
    throw new Error('DURABLE_MESSAGE_LIMIT');
  const message = command.parse(JSON.parse(json));
  if (
    message.kind === 'ACK' &&
    receiptIdentity(parseReceipt(message.receipt)).receipt !== message.receiptHash
  )
    throw new Error('DURABLE_ACK_HASH_REJECTED');
  return message;
}
export function encodeDurableMessage(value: DurableMessage): string {
  const frame = '#' + JSON.stringify(value) + '\n';
  if (Buffer.byteLength(frame) > observationLimits.controlFrameBytes)
    throw new Error('DURABLE_MESSAGE_LIMIT');
  return frame;
}
