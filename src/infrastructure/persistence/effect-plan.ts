import {
  disclosePriorObservation,
  hashPriorObservationWitness,
  observationMaterial,
  observationMaterialDigest,
} from './compact-observation.js';
import { discloseGap, hashGapWitness } from './compact-gap.js';
import { qualifiedGapImage } from './gap-lifecycle.js';
import { createHash } from 'node:crypto';
import { evaluateCrossing } from '../../core/domain/price-crossing.js';
import { compareUtcTimestamps, addUtcSeconds } from '../../core/domain/utc-timestamp.js';
import {
  encodeObservation,
  observationLimits,
  type SyntheticObservation,
} from './observation-protocol.js';
import {
  columns,
  maxEffects,
  rowKey,
  type Cell,
  type GuardedTable,
  type Image,
  type MutationOperation,
} from './guarded-schema.js';

export interface Effect {
  readonly table: GuardedTable;
  readonly operation: MutationOperation;
  readonly before: Image | null;
  readonly after: Image | null;
  readonly input: number | null;
}
export interface InputOutcome {
  readonly row: string;
  readonly inputHash: string;
  readonly outcome: 'inserted' | 'prior_duplicate' | 'batch_duplicate';
  readonly disposition: 'state' | 'history' | 'late' | 'duplicate';
}
export type Witness = 'key' | 'identity' | 'active-gap' | 'active-session' | 'originator';
export type ReadGuarded = (table: GuardedTable, values: Image, witness?: Witness) => Image | null;

export class GuardedIdentityConflict extends Error {
  constructor() {
    super('GUARDED_IDENTITY_COLLISION');
  }
}

const historyReasons = new Set([
  'SESSION_NOT_CURRENT',
  'SESSION_NOT_READY',
  'RECEIPT_BEFORE_SESSION_READY',
  'RECOVERY_BOUNDARY_UNKNOWN',
  'OBSERVATION_NOT_AFTER_RECOVERY_BOUNDARY',
  'RECEIPT_NOT_AFTER_RECOVERY_BOUNDARY',
]);

export function validateObservationImage(image: Image): SyntheticObservation {
  const payload = image[6];
  if (typeof payload !== 'string' || Buffer.byteLength(payload) > 8192)
    throw new Error('GUARDED_OBSERVATION_SEMANTICS_REJECTED');
  let event: SyntheticObservation | undefined;
  try {
    event = JSON.parse(encodeObservation(JSON.parse(payload))) as SyntheticObservation;
  } catch {
    // Historical payload text is never exposed in a diagnostic.
  }
  if (
    !event ||
    image[0] !== event.id ||
    image[1] !== event.identity ||
    image[2] !== event.symbol ||
    image[3] !== event.kind ||
    image[4] !== event.observedAt ||
    image[5] !== event.receivedAt ||
    image[9] !== 1 ||
    !(image[7] === 'STATE_ELIGIBLE'
      ? image[8] === 'CURRENT_SESSION_ELIGIBLE' || image[8] === 'RECOVERY_ELIGIBLE'
      : image[7] === 'HISTORY_ONLY' && typeof image[8] === 'string' && historyReasons.has(image[8]))
  )
    throw new Error('GUARDED_OBSERVATION_SEMANTICS_REJECTED');
  return event;
}

export const hashImage = (image: Image) =>
  createHash('sha256').update(JSON.stringify(image)).digest('hex');

export type ImageCommitment = (table: GuardedTable, image: Image) => string;

export function latestWitnessImage(image: Image): Image {
  const [symbol, kind, observed, payload, uncertain] = image;
  if (typeof payload !== 'string') throw new Error('GUARDED_LATEST_PAYLOAD_REJECTED');
  return [
    symbol ?? null,
    kind ?? null,
    observed ?? null,
    Buffer.from(hashImage([payload]), 'hex').toString('base64'),
    uncertain ?? null,
  ];
}

export const hashLatestWitness = (image: Image) => hashImage(['W03C/latest/v1', ...image]);

export const hashDurableImage: ImageCommitment = (table, image) =>
  table === 'latest' ? hashLatestWitness(latestWitnessImage(image)) : hashImage(image);
export const hashCompactDurableImage: ImageCommitment = (table, image) =>
  table === 'gaps' ? hashGapWitness(discloseGap(image)) : hashDurableImage(table, image);
export const hashCombinedDurableImage: ImageCommitment = (table, image) =>
  table === 'observations'
    ? hashPriorObservationWitness(disclosePriorObservation(image, validateObservationImage(image)))
    : hashCompactDurableImage(table, image);
export type EvidenceVersion = 3 | 4 | 5;
export const combinedWorkingImageBytes = 8 * 1024 * 1024;
export const durableImageCommitment = (version: EvidenceVersion) =>
  version === 5
    ? hashCombinedDurableImage
    : version === 4
      ? hashCompactDurableImage
      : hashDurableImage;

export const keyOf = (effect: Effect): Image => {
  const row = effect.after ?? effect.before;
  if (!row) throw new Error('GUARDED_PLAN_REJECTED');
  return rowKey(effect.table, row);
};

export type EffectReference = readonly [
  GuardedTable,
  MutationOperation,
  number | null,
  string,
  string | null,
  string | null,
];

export function referenceEffect(
  effect: Effect,
  commit: ImageCommitment = (_table, image) => hashImage(image),
): EffectReference {
  return [
    effect.table,
    effect.operation,
    effect.input,
    hashImage(keyOf(effect)),
    effect.before && commit(effect.table, effect.before),
    effect.after && commit(effect.table, effect.after),
  ];
}

export function sealReferences(
  batch: string,
  outcomes: readonly InputOutcome[],
  effects: readonly EffectReference[],
): string {
  const hash = createHash('sha256').update(JSON.stringify(['W03B', 1, batch, outcomes]));
  for (const [table, operation, input, ...digests] of effects) {
    hash.update(JSON.stringify([table, operation, input]));
    for (const digest of digests)
      hash.update(typeof digest === 'string' ? Buffer.from(digest, 'hex') : Buffer.alloc(0));
  }
  return hash.digest('hex');
}

function snapshot(table: GuardedTable, source: Image | null, gapLifecycle: boolean): Image | null {
  if (source === null) return null;
  if (!Array.isArray(source) || source.length !== columns(table).length)
    throw new Error('GUARDED_PLAN_REJECTED');
  const cells = Array.from({ length: columns(table).length }, (_, index) => {
    const value: unknown = source[index];
    if (value === null || (typeof value === 'number' && Number.isSafeInteger(value))) return value;
    if (typeof value === 'string' && value.length <= 8192 && Buffer.byteLength(value) <= 8192)
      return value;
    throw new Error('GUARDED_PLAN_REJECTED');
  });
  if (
    Buffer.byteLength(JSON.stringify(cells)) > 16384 &&
    !(gapLifecycle && table === 'gaps' && qualifiedGapImage(cells))
  )
    throw new Error('GUARDED_PLAN_REJECTED');
  if (table === 'observations') validateObservationImage(cells);
  return Object.freeze(cells);
}

export function sealPlan(
  batch: string,
  declared: readonly Effect[],
  outcomes: readonly InputOutcome[],
  commit?: ImageCommitment,
  gapLifecycle = false,
  workingImageLimit = 1024 * 1024,
) {
  const declaredCount = declared.length;
  const outcomeCount = outcomes.length;
  if (declaredCount > maxEffects || outcomeCount > observationLimits.batchCount)
    throw new Error('GUARDED_PLAN_REJECTED');
  let imageBytes = 0;
  let controls = 0;
  const perInput = new Map<number, Effect[]>();
  const effects = Array.from({ length: declaredCount }, (_, ordinal) => {
    const entry = declared[ordinal];
    if (!entry) throw new Error('GUARDED_PLAN_REJECTED');
    const { table, operation, input } = entry;
    const before = snapshot(table, entry.before, gapLifecycle);
    const after = snapshot(table, entry.after, gapLifecycle);
    const derived = before ? (after ? 'UPDATE' : 'DELETE') : 'INSERT';
    if (
      (!before && !after) ||
      derived !== operation ||
      (before && after && hashImage(rowKey(table, before)) !== hashImage(rowKey(table, after))) ||
      (table === 'observations' && before && after && hashImage(before) !== hashImage(after))
    )
      throw new Error('GUARDED_PLAN_REJECTED');
    imageBytes += Buffer.byteLength(JSON.stringify([before, after]));
    if (imageBytes > workingImageLimit) throw new Error('GUARDED_PLAN_REJECTED');
    const effect = Object.freeze({ table, operation, input, before, after });
    if (input === null) controls++;
    else {
      const group = perInput.get(input) ?? [];
      if (!Number.isSafeInteger(input) || input < 0 || input >= outcomeCount || group.length >= 8)
        throw new Error('GUARDED_PLAN_REJECTED');
      group.push(effect);
      perInput.set(input, group);
    }
    return effect;
  });
  if (controls > 64) throw new Error('GUARDED_PLAN_REJECTED');
  const owned = Array.from({ length: outcomeCount }, (_, index) => {
    const row = outcomes[index];
    if (!row) throw new Error('GUARDED_PLAN_REJECTED');
    return Object.freeze({
      row: row.row,
      inputHash: row.inputHash,
      disposition: row.disposition,
      outcome: row.outcome,
    });
  });
  for (const [index, outcome] of owned.entries()) {
    const written = perInput.get(index) ?? [];
    const inserted = written.filter(
      (effect) => effect.table === 'observations' && effect.operation === 'INSERT',
    );
    if (
      Buffer.byteLength(JSON.stringify(outcome)) > 512 ||
      !/^[a-f0-9]{64}$/.test(outcome.inputHash) ||
      (outcome.outcome === 'inserted'
        ? inserted.length !== 1 ||
          inserted[0]?.after?.[0] !== outcome.row ||
          (outcome.disposition !== 'state' && written.length !== 1) ||
          (outcome.disposition === 'state' && !written.some((effect) => effect.table === 'latest'))
        : written.length !== 0)
    )
      throw new Error('GUARDED_PLAN_REJECTED');
  }
  return Object.freeze({
    batch,
    seal: sealReferences(
      batch,
      owned,
      effects.map((effect) => referenceEffect(effect, commit)),
    ),
    effects: Object.freeze(effects),
    outcomes: Object.freeze(owned),
    imageBytes,
  });
}

const instant = (value: string) =>
  value.slice(0, 19) + '.' + (/\.(\d+)/.exec(value)?.[1] ?? '').padEnd(9, '0') + 'Z';

function checkedText(value: Cell | undefined): string {
  if (typeof value !== 'string') throw new Error('GUARDED_PRECONDITION_REJECTED');
  return value;
}

export function planObservations(
  input: readonly unknown[],
  read: ReadGuarded,
  condition: Readonly<{ symbol: string; threshold: string }> | undefined,
  eventId: (ordinal: number) => string,
  compactPrior = false,
) {
  const count = input.length;
  if (count < 1 || count > observationLimits.batchCount) throw new Error('GUARDED_PLAN_REJECTED');
  const effects: Effect[] = [];
  const outcomes: InputOutcome[] = [];
  const inserted = new Map<string, SyntheticObservation>();
  const latest = new Map<string, Image>();
  const gaps = new Map<string, Image | null>();
  const sides = new Map<string, Image>();
  let bytes = 1;
  const session = read('sessions', [], 'active-session');
  for (let ordinal = 0; ordinal < count; ordinal++) {
    const encoded = encodeObservation(input[ordinal]);
    bytes += Buffer.byteLength(encoded) + 1;
    if (bytes > observationLimits.batchBytes) throw new Error('GUARDED_PLAN_REJECTED');
    const event = JSON.parse(encoded) as SyntheticObservation;
    const inputHash = createHash('sha256').update(encoded).digest('hex');
    if ([event.id, event.identity, event.sessionId].some((key) => Buffer.byteLength(key) > 128))
      throw new Error('GUARDED_PLAN_REJECTED');
    const seen = inserted.get(event.identity);
    const prior = seen ? null : read('observations', [event.identity], 'identity');
    if (seen || prior) {
      const original = seen ?? (prior && !compactPrior ? validateObservationImage(prior) : null);
      if (!original && !prior) throw new Error('GUARDED_PRECONDITION_REJECTED');
      const durableId = checkedText(prior ? prior[0] : original?.id);
      const compatible =
        prior && compactPrior
          ? prior[10] === observationMaterialDigest(event)
          : original &&
            JSON.stringify(observationMaterial(original)) ===
              JSON.stringify(observationMaterial(event));
      if (!compatible) throw new GuardedIdentityConflict();
      if (prior) read('conditions', [durableId], 'originator');
      outcomes.push({
        row: durableId,
        inputHash,
        outcome: seen ? 'batch_duplicate' : 'prior_duplicate',
        disposition: 'duplicate',
      });
      continue;
    }
    if (read('observations', [event.id]) || read('conditions', [event.id], 'originator'))
      throw new GuardedIdentityConflict();
    const handle = (table: GuardedTable, before: Image | null, after: Image) =>
      effects.push({
        table,
        operation: before ? 'UPDATE' : 'INSERT',
        before,
        after,
        input: ordinal,
      });
    const key = [event.symbol, event.kind];
    const channel = JSON.stringify(key);
    const gap = gaps.has(channel) ? (gaps.get(channel) ?? null) : read('gaps', key, 'active-gap');
    const received = instant(event.receivedAt);
    let reason: string;
    let boundary: string | null = null;
    if (session?.[0] !== event.sessionId) reason = 'SESSION_NOT_CURRENT';
    else if (typeof session[2] !== 'string') reason = 'SESSION_NOT_READY';
    else if (compareUtcTimestamps(event.receivedAt, session[2]) < 0)
      reason = 'RECEIPT_BEFORE_SESSION_READY';
    else if (!gap) reason = 'CURRENT_SESSION_ELIGIBLE';
    else if (typeof gap[7] !== 'string') reason = 'RECOVERY_BOUNDARY_UNKNOWN';
    else {
      const start = compareUtcTimestamps(session[2], gap[7]) >= 0 ? session[2] : gap[7];
      boundary = instant(addUtcSeconds(start, 60));
      if (compareUtcTimestamps(event.observedAt, boundary) <= 0)
        reason = 'OBSERVATION_NOT_AFTER_RECOVERY_BOUNDARY';
      else if (compareUtcTimestamps(event.receivedAt, boundary) <= 0)
        reason = 'RECEIPT_NOT_AFTER_RECOVERY_BOUNDARY';
      else reason = 'RECOVERY_ELIGIBLE';
    }
    const eligible = reason === 'CURRENT_SESSION_ELIGIBLE' || reason === 'RECOVERY_ELIGIBLE';
    handle('observations', null, [
      event.id,
      event.identity,
      ...key,
      event.observedAt,
      event.receivedAt,
      encoded,
      eligible ? 'STATE_ELIGIBLE' : 'HISTORY_ONLY',
      reason,
      1,
    ]);
    inserted.set(event.identity, event);
    const previous = latest.get(channel) ?? read('latest', key);
    const late =
      previous !== null && compareUtcTimestamps(checkedText(previous[2]), event.observedAt) >= 0;
    outcomes.push({
      row: event.id,
      inputHash,
      outcome: 'inserted',
      disposition: late ? 'late' : eligible ? 'state' : 'history',
    });
    if (late || !eligible) continue;
    const next = [...key, event.observedAt, encoded, 0];
    handle('latest', previous, next);
    latest.set(channel, next);
    if (gap && boundary) {
      const updated = [...gap];
      updated[4] = received;
      updated[8] = event.sessionId;
      updated[9] = boundary;
      handle('gaps', gap, updated);
      gaps.set(channel, null);
    }
    if (event.kind === 'trade' && event.symbol === condition?.symbol) {
      const prior = sides.get(event.symbol) ?? read('condition_state', [event.symbol]);
      const side =
        prior?.[1] === condition.threshold && prior[3] === 1 && typeof prior[2] === 'number'
          ? prior[2]
          : undefined;
      const result = evaluateCrossing(side, event.price, condition.threshold);
      const state = [event.symbol, condition.threshold, result.side, Number(result.side !== 0)];
      handle('condition_state', prior, state);
      sides.set(event.symbol, state);
      if (result.crossing)
        handle('conditions', null, [
          eventId(ordinal),
          event.id,
          event.receivedAt,
          event.symbol,
          result.crossing,
        ]);
    }
  }
  return { effects, outcomes };
}
