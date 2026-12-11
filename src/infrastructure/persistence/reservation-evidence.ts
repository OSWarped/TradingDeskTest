import { hashPriorObservationWitness } from './compact-observation.js';
import { hashGapWitness } from './compact-gap.js';
import { createHash } from 'node:crypto';
import { z } from 'zod';
import { addLosses } from '../../app/observation-loss.js';
import {
  hashImage,
  durableImageCommitment,
  type EvidenceVersion,
  hashLatestWitness,
  latestWitnessImage,
  planObservations,
  referenceEffect,
  sealReferences,
  validateObservationImage,
  type EffectReference,
} from './effect-plan.js';
import { columns, rowKey, tableNames, type GuardedTable, type Image } from './guarded-schema.js';
import {
  encodeObservation,
  type BatchIdentity,
  type SyntheticObservation,
} from './observation-protocol.js';

export const maxLossEvidenceBytes = 96 * 1024;
export const maxPlanEvidenceBytes = 256 * 1024;
export const combinedPlanEvidenceBytes = 1024 * 1024;
export const planEvidenceLimit = (version: EvidenceVersion) =>
  version === 5 ? combinedPlanEvidenceBytes : maxPlanEvidenceBytes;
export const evidenceDigest = (value: string | Uint8Array) =>
  createHash('sha256').update(value).digest('hex');

const readUtf8 = new TextDecoder('utf-8', { fatal: true });
const short = (max: number) =>
  z
    .string()
    .min(1)
    .max(max)
    .refine((s) => Buffer.byteLength(s) <= max);
const durableKey = short(128);
const hash = z.string().regex(/^[a-f0-9]{64}$/);
const cell = z.union([
  z
    .string()
    .max(8192)
    .refine((s) => Buffer.byteLength(s) <= 8192),
  z.number().int(),
  z.null(),
]);
const policy = z.strictObject({
  symbol: short(60),
  threshold: short(8192).regex(/^\d+(?:\.\d+)?$/),
});
const outcome = z.strictObject({
  row: short(128),
  inputHash: hash,
  disposition: z.enum(['state', 'history', 'late', 'duplicate']),
  outcome: z.enum(['inserted', 'prior_duplicate', 'batch_duplicate']),
});
const table = z.enum(tableNames);
const compactHash = z.string().regex(/^[A-Za-z0-9+/]{43}=$/);
export const maxReservationWitnesses = 1024;
export const maxWitnessEntryBytes = 160 * 1024;
const compactSchema = z.strictObject({
  version: z.union([z.literal(3), z.literal(4), z.literal(5)]),
  eventIds: z.array(z.tuple([z.number().int().min(0).max(99), z.uuid()])).max(100),
  witnesses: z
    .array(
      z.tuple([
        table,
        z.enum(['key', 'identity', 'active-gap', 'active-session', 'originator']),
        z.array(cell).max(2),
        hash.nullable(),
        z.array(cell).max(13).nullable(),
      ]),
    )
    .max(maxReservationWitnesses),
  condition: policy.nullable(),
  outcomes: z.array(outcome).min(1).max(100),
  effects: z
    .array(
      z.tuple([
        table,
        z.enum(['INSERT', 'UPDATE', 'DELETE']),
        z.number().int().min(0).max(99),
        compactHash,
        compactHash.nullable(),
        compactHash.nullable(),
      ]),
    )
    .max(864),
});

export function durableLossGroups(input: readonly SyntheticObservation[]): string {
  const summaries: Parameters<typeof addLosses>[0] = new Map();
  addLosses(summaries, input);
  if (summaries.size > 60) throw new Error('DURABLE_LOSS_GROUP_LIMIT');
  const members = new Map<string, number[]>();
  for (const [ordinal, item] of input.entries()) {
    const key = JSON.stringify([item.sessionId, item.symbol, item.kind]);
    const group = members.get(key) ?? [];
    group.push(ordinal);
    members.set(key, group);
  }
  const encoded = JSON.stringify({
    version: 1,
    groups: [...summaries].map(([key, summary]) => ({ ...summary, ordinals: members.get(key) })),
  });
  if (Buffer.byteLength(encoded) > maxLossEvidenceBytes)
    throw new Error('DURABLE_LOSS_GROUP_LIMIT');
  return encoded;
}

export function decodeReservationInput(
  identity: Pick<BatchIdentity, 'count' | 'bytes' | 'digest'>,
  data: Buffer,
) {
  if (
    data.length !== identity.bytes ||
    data.length > 524288 ||
    evidenceDigest(data) !== identity.digest
  )
    throw new Error('DURABLE_INPUT_REJECTED');
  const text = readUtf8.decode(data);
  const values: unknown = JSON.parse(text);
  if (
    !Array.isArray(values) ||
    values.length !== identity.count ||
    values.length < 1 ||
    values.length > 100
  )
    throw new Error('DURABLE_INPUT_REJECTED');
  const encoded = values.map(encodeObservation);
  if ('[' + encoded.join(',') + ']' !== text) throw new Error('DURABLE_INPUT_REJECTED');
  const input = values as SyntheticObservation[];
  for (const item of input) {
    if (
      ![item.id, item.identity, item.sessionId].every((key) => durableKey.safeParse(key).success) ||
      ![item.observedAt, item.receivedAt].every((value) => value.length <= 40)
    )
      throw new Error('DURABLE_INPUT_REJECTED');
  }
  return input;
}

export function compactEffect(reference: EffectReference) {
  const b64 = (value: string | null) => value && Buffer.from(value, 'hex').toString('base64');
  return [...reference.slice(0, 3), b64(reference[3]), b64(reference[4]), b64(reference[5])];
}

export function discloseWitness(table: GuardedTable, image: Image | null): Image | null {
  if (!image) return null;
  if (table === 'latest') return latestWitnessImage(image);
  if (table === 'observations') {
    const observation = validateObservationImage(image);
    return [
      ...image.slice(0, 6),
      ...image.slice(7),
      observation.sessionId,
      observation.correlationId,
      image[6] === encodeObservation(observation) ? null : (image[6] ?? null),
    ];
  }
  return image;
}

export function validateReservationPlan(
  input: readonly SyntheticObservation[],
  batch: string,
  seal: string,
  compact: string,
  groups: string,
  evidenceVersion?: EvidenceVersion,
) {
  const groupingStarted = performance.now();
  if (
    Buffer.byteLength(compact) + Buffer.byteLength(groups) >
      (evidenceVersion === undefined
        ? combinedPlanEvidenceBytes
        : planEvidenceLimit(evidenceVersion)) ||
    groups !== durableLossGroups(input)
  )
    throw new Error('DURABLE_GROUP_EVIDENCE_REJECTED');
  const lossValidationMs = performance.now() - groupingStarted;

  const plan = compactSchema.parse(JSON.parse(compact));
  if (
    Buffer.byteLength(compact) + Buffer.byteLength(groups) > planEvidenceLimit(plan.version) ||
    (evidenceVersion !== undefined && plan.version !== evidenceVersion) ||
    plan.outcomes.length !== input.length
  )
    throw new Error('DURABLE_PLAN_REJECTED');
  const eventIds = new Map(plan.eventIds);
  const priorLatest = new Map<Image, string>();
  const restored = new Map<string, Image | null>();
  const byIdentity = new Map(input.map((item) => [item.identity, item]));
  let nextWitness = 0;
  let nextEvent = 0;
  const rebuilt = planObservations(
    input,
    (table, key, lookup = 'key') => {
      const token = JSON.stringify([table, lookup, key]);
      if (restored.has(token)) return restored.get(token) ?? null;
      const entry = plan.witnesses[nextWitness++];
      if (
        !entry ||
        Buffer.byteLength(JSON.stringify(entry)) > maxWitnessEntryBytes ||
        JSON.stringify(entry.slice(0, 3)) !== token
      )
        throw new Error('DURABLE_WITNESS_REJECTED');
      const [, , , digest, semantic] = entry;
      if ((digest === null) !== (semantic === null)) throw new Error('DURABLE_WITNESS_REJECTED');
      if (!semantic || !digest) {
        restored.set(token, null);
        return null;
      }
      let image: Image = semantic;
      if (table === 'observations' && plan.version !== 5) {
        const prior = byIdentity.get(String(semantic[1]));
        if (!prior || semantic.length !== 12 || semantic[1] !== key[0] || lookup !== 'identity')
          throw new Error('DURABLE_WITNESS_REJECTED');
        const payload = encodeObservation({
          ...prior,
          id: semantic[0],
          receivedAt: semantic[5],
          sessionId: semantic[9],
          correlationId: semantic[10],
        });
        const original = semantic[11];
        if (
          original !== null &&
          (typeof original !== 'string' || encodeObservation(JSON.parse(original)) !== payload)
        )
          throw new Error('DURABLE_WITNESS_REJECTED');
        image = [...semantic.slice(0, 6), original ?? payload, ...semantic.slice(6, 9)];
      } else if (table === 'latest') {
        if (
          semantic.length !== 5 ||
          typeof semantic[2] !== 'string' ||
          !z.iso.datetime().safeParse(semantic[2]).success ||
          !compactHash.safeParse(semantic[3]).success ||
          (semantic[4] !== 0 && semantic[4] !== 1) ||
          hashLatestWitness(semantic) !== digest
        )
          throw new Error('DURABLE_WITNESS_REJECTED');
        // Replanning uses the verified scalar fields. The payload leaf is
        // opaque and the live guard still checks the complete typed preimage.
        image = [...semantic.slice(0, 3), null, semantic[4]];
        priorLatest.set(image, digest);
      }
      const actualKey =
        lookup === 'identity' || lookup === 'originator'
          ? [image[1]]
          : lookup === 'active-session'
            ? []
            : lookup === 'active-gap'
              ? image.slice(1, 3)
              : rowKey(table, image);
      if (
        image.length !==
          (table === 'observations' && plan.version === 5 ? 11 : columns(table).length) ||
        JSON.stringify(actualKey) !== JSON.stringify(key) ||
        (lookup === 'active-session' && image[3] !== null) ||
        (lookup === 'active-gap' && image[4] !== null) ||
        (table !== 'latest' &&
          (table === 'gaps' && plan.version >= 4
            ? hashGapWitness(image)
            : table === 'observations' && plan.version === 5
              ? hashPriorObservationWitness(image)
              : hashImage(image)) !== digest)
      )
        throw new Error('DURABLE_WITNESS_REJECTED');
      restored.set(token, image);
      return image;
    },
    plan.condition ?? undefined,
    (ordinal) => {
      const id = eventIds.get(ordinal);
      if (!id || plan.eventIds[nextEvent++]?.[0] !== ordinal)
        throw new Error('DURABLE_EVENT_REJECTED');
      return id;
    },
    plan.version === 5,
  );
  const effects = rebuilt.effects.map((effect) =>
    referenceEffect(
      effect,
      (table, image) =>
        priorLatest.get(image) ??
        (table === 'gaps' && plan.version >= 4
          ? hashGapWitness(image)
          : durableImageCommitment(plan.version)(table, image)),
    ),
  );
  const ordered = rebuilt.outcomes.map(({ row, inputHash, disposition, outcome }) => ({
    row,
    inputHash,
    disposition,
    outcome,
  }));
  if (
    nextWitness !== plan.witnesses.length ||
    nextEvent !== plan.eventIds.length ||
    new Set(eventIds.values()).size !== eventIds.size ||
    JSON.stringify(ordered) !== JSON.stringify(plan.outcomes) ||
    JSON.stringify(effects.map(compactEffect)) !== JSON.stringify(plan.effects) ||
    sealReferences(batch, ordered, effects) !== seal
  )
    throw new Error('DURABLE_PLAN_REJECTED');
  return {
    plan,
    rebuilt,
    input,
    lossValidationMs,
    witnessValidationMs: performance.now() - groupingStarted - lossValidationMs,
  };
}
