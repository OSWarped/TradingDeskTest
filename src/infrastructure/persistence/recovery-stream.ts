import { createHash, randomUUID } from 'node:crypto';
import { compareUtcTimestamps } from '../../core/domain/utc-timestamp.js';
import { type PrepareDurable } from './durable-intent.js';
import {
  hashDurableImage,
  keyOf,
  referenceEffect,
  type Effect,
  type ImageCommitment,
  type ReadGuarded,
} from './effect-plan.js';
import { type Image } from './guarded-schema.js';
import { type KnownLossTerminal, type RecoveryAction } from './recovery-action.js';
import { encodeRecoveryDelta, maxPermitImages, maxRecoveryEffects } from './recovery-permit.js';

export interface RecoveryLossGroup {
  readonly sessionId: string;
  readonly symbol: string;
  readonly kind: 'quote' | 'trade';
  readonly count: number;
  readonly earliestObservedAt: string;
  readonly latestObservedAt: string;
  readonly earliestReceivedAt: string;
  readonly latestReceivedAt: string;
}

const append = (hash: ReturnType<typeof createHash>, value: unknown) =>
  hash.update(JSON.stringify(value) + '\n');
const lossHash = () => createHash('sha256').update('W04B/loss/1\n');
const blob = (value: string | null) => (value === null ? null : Buffer.from(value, 'hex'));
const hex = (value: unknown) =>
  value instanceof Uint8Array ? Buffer.from(value).toString('hex') : null;

export function verifyKnownLossRows(terminal: KnownLossTerminal, read: ReadGuarded): void {
  const commitment = lossHash();
  const channels = new Set<string>();
  const tradeSymbols = new Set<string>();
  let count = 0;
  for (let i = 0; i < terminal.groups; i++) {
    const row = read('observation_losses', [terminal.firstLoss + i]);
    const itemCount = row?.[5];
    if (!row || typeof itemCount !== 'number' || !Number.isSafeInteger(itemCount) || itemCount < 1)
      throw new Error('RECOVERY_LOSS_EVIDENCE_REJECTED');
    const symbol = row[3];
    const kind = row[4];
    if (typeof symbol !== 'string' || (kind !== 'quote' && kind !== 'trade'))
      throw new Error('RECOVERY_LOSS_EVIDENCE_REJECTED');
    channels.add(JSON.stringify([symbol, kind]));
    if (kind === 'trade') tradeSymbols.add(symbol);
    count += itemCount;
    append(commitment, row);
  }
  if (count !== terminal.count || commitment.digest('hex') !== terminal.lossSeal)
    throw new Error('RECOVERY_LOSS_EVIDENCE_REJECTED');
  // Every group writes a loss, and every channel writes a gap.
  // A channel can also mark latest uncertain, and a trade symbol can disarm its condition.
  const minimum = terminal.groups + channels.size;
  const maximum = minimum + channels.size + tradeSymbols.size;
  if (terminal.effects < minimum || terminal.effects > maximum)
    throw new Error('RECOVERY_LOSS_EVIDENCE_REJECTED');
}

function earliest(left: string, right: string): string {
  return compareUtcTimestamps(left, right) <= 0 ? left : right;
}

function text(value: unknown): string {
  if (typeof value !== 'string') throw new Error('RECOVERY_IMAGE_REJECTED');
  return value;
}

export function executeKnownLossStreaming(
  action: Extract<RecoveryAction, { kind: 'SETTLE_KNOWN_LOSS' }>,
  groups: readonly RecoveryLossGroup[],
  prepare: PrepareDurable,
  read: ReadGuarded,
  json: (image: Image) => string,
  execute: (effect: Effect, key: Image) => void,
  barrier: (phase: string) => void,
  commit: ImageCommitment = hashDurableImage,
) {
  if (groups.length < 1 || groups.length > 60) throw new Error('RECOVERY_GROUP_LIMIT');
  const max = (table: 'gaps' | 'observation_losses') => {
    const id = prepare('SELECT coalesce(max(id),0) AS id FROM ' + table).get()?.id;
    if (
      typeof id !== 'number' ||
      !Number.isSafeInteger(id) ||
      id < 0 ||
      id > Number.MAX_SAFE_INTEGER - groups.length
    )
      throw new Error('RECOVERY_ROW_ID_REJECTED');
    return id + 1;
  };
  const firstLoss = max('observation_losses');
  const firstGap = max('gaps');
  const sameChannel = (a: RecoveryLossGroup, b: RecoveryLossGroup) =>
    a.symbol === b.symbol && a.kind === b.kind;
  const effect = (table: Effect['table'], before: Image | null, after: Image): Effect => ({
    table,
    before,
    after,
    operation: before ? 'UPDATE' : 'INSERT',
    input: null,
  });

  function at(slot: number): Effect | null {
    const groupIndex = Math.floor(slot / 4);
    const group = groups[groupIndex];
    if (!group) throw new Error('RECOVERY_GROUP_REJECTED');
    const step = slot % 4;
    const channel = [group.symbol, group.kind];
    const lead = groups.findIndex((candidate) => sameChannel(candidate, group));
    if (step === 3) {
      const gap = read('gaps', channel, 'active-gap')?.[0] ?? firstGap + lead;
      return effect('observation_losses', null, [
        firstLoss + groupIndex,
        gap,
        group.sessionId,
        group.symbol,
        group.kind,
        group.count,
        group.earliestObservedAt,
        group.latestObservedAt,
        group.earliestReceivedAt,
        group.latestReceivedAt,
        'storage_failure',
        action.at,
      ]);
    }
    if (lead !== groupIndex) return null;
    if (step === 0) {
      const gap = read('gaps', channel, 'active-gap');
      let started = gap ? earliest(text(gap[3]), action.at) : action.at;
      for (const other of groups)
        if (sameChannel(other, group)) started = earliest(started, other.earliestReceivedAt);
      const previous = gap?.[7];
      const detected =
        typeof previous === 'string' && compareUtcTimestamps(previous, action.at) >= 0
          ? previous
          : action.at;
      const after = gap
        ? [...gap]
        : [
            firstGap + lead,
            ...channel,
            started,
            null,
            'storage_failure',
            'storage_failure',
            detected,
            null,
            null,
            1,
          ];
      after[3] = started;
      after[6] = 'storage_failure';
      after[7] = detected;
      after[10] = 1;
      return effect('gaps', gap, after);
    }
    if (step === 1) {
      const latest = read('latest', channel);
      if (latest && latest[4] !== 0 && latest[4] !== 1) throw new Error('RECOVERY_IMAGE_REJECTED');
      return latest?.[4] === 0 ? effect('latest', latest, [...latest.slice(0, 4), 1]) : null;
    }
    if (group.kind !== 'trade') return null;
    const condition = read('condition_state', [group.symbol]);
    if (condition && condition[3] !== 0 && condition[3] !== 1)
      throw new Error('RECOVERY_IMAGE_REJECTED');
    return condition?.[3] === 1
      ? effect('condition_state', condition, [...condition.slice(0, 3), 0])
      : null;
  }

  const begin = () =>
    append(createHash('sha256').update('W04B/stream/2\n'), [
      action.generation,
      action.sequence,
      action.batch,
      action.digest,
      action.binding,
      action.authorization,
      action.groupSeal,
      action.at,
    ]);
  const descriptor = (slot: number, e: Effect) => {
    const [table, op, , key, prior, next] = referenceEffect(e, commit);
    return [slot, table, op, key, prior, next] as const;
  };
  const slots = groups.length * 4;
  const initial = begin();
  let effects = 0;
  for (let i = 0; i < slots; i++) {
    const e = at(i);
    if (e) {
      append(initial, descriptor(i, e));
      effects++;
    }
  }
  if (effects < groups.length || effects > maxRecoveryEffects)
    throw new Error('RECOVERY_EFFECT_LIMIT');
  const seal = initial.digest('hex');
  barrier('PREFLIGHT_KNOWN_LOSS');
  const tx = randomUUID();
  prepare('INSERT INTO guard_context VALUES(1,?,?,?,?,?,1,?)').run(
    tx,
    action.batch,
    1,
    blob(seal),
    effects,
    action.authorization,
  );
  const prefix = begin();
  const loss = lossHash();
  let ordinal = 0;
  for (let i = 0; i < slots; i++) {
    const e = at(i);
    if (!e) continue;
    const [slot, table, op, keyHash, priorHash, nextHash] = descriptor(i, e);
    const proof = append(prefix.copy(), [slot, table, op, keyHash, priorHash, nextHash]);
    let count = ordinal + 1;
    for (let j = i + 1; j < slots; j++) {
      const future = at(j);
      if (future) {
        append(proof, descriptor(j, future));
        count++;
      }
    }
    if (count !== effects || proof.digest('hex') !== seal)
      throw new Error('RECOVERY_EFFECT_COMMITMENT_REJECTED');

    const key = keyOf(e);
    const before = e.before && json(e.before);
    if (!e.after || JSON.stringify(read(e.table, key)) !== JSON.stringify(e.before))
      throw new Error('RECOVERY_PREIMAGE_REJECTED');
    const next = e.operation === 'UPDATE' ? encodeRecoveryDelta(e.table, e.after) : json(e.after);
    if (Buffer.byteLength(before ?? '') + Buffer.byteLength(next) > maxPermitImages)
      throw new Error('RECOVERY_PERMIT_LIMIT');
    const group = Math.floor(slot / 4);
    prepare('INSERT INTO guard_permit VALUES(1,?,?,?,?,?,?,?,?,?,?,?,?,?)').run(
      tx,
      action.batch,
      1,
      ordinal,
      table,
      op,
      json(key),
      before,
      next,
      blob(keyHash),
      blob(priorHash),
      blob(nextHash),
      group,
    );
    execute(e, key);
    barrier('IN_KNOWN_LOSS_EFFECT');
    if (prepare('SELECT 1 FROM guard_permit WHERE slot=1').get())
      throw new Error('RECOVERY_PERMIT_UNCONSUMED');
    const row = prepare(`SELECT version,recovery_group,
      CASE WHEN length(CAST(tx AS BLOB))=36 THEN tx END AS tx,
      CASE WHEN length(CAST(table_name AS BLOB))<=32 THEN table_name END AS table_name,
      CASE WHEN length(CAST(op AS BLOB))<=6 THEN op END AS op,
      CASE WHEN length(key_hash)=32 THEN key_hash END AS key_hash,
      CASE WHEN length(prior_hash)=32 THEN prior_hash END AS prior_hash,
      CASE WHEN length(next_hash)=32 THEN next_hash END AS next_hash
      FROM guard_journal WHERE ordinal=?`).get(ordinal);
    if (
      row?.tx !== tx ||
      row.version !== 1 ||
      row.recovery_group !== group ||
      row.table_name !== table ||
      row.op !== op ||
      hex(row.key_hash) !== keyHash ||
      hex(row.prior_hash) !== priorHash ||
      hex(row.next_hash) !== nextHash ||
      JSON.stringify(read(table, key)) !== JSON.stringify(e.after)
    )
      throw new Error('RECOVERY_ACTUAL_EFFECT_REJECTED');
    append(prefix, [
      slot,
      row.table_name,
      row.op,
      hex(row.key_hash),
      hex(row.prior_hash),
      hex(row.next_hash),
    ]);
    if (table === 'observation_losses') append(loss, e.after);
    ordinal++;
    if (ordinal === 120) barrier('MID_KNOWN_LOSS');
  }
  if (
    ordinal !== effects ||
    prefix.digest('hex') !== seal ||
    prepare('SELECT count(*) AS n FROM guard_journal').get()?.n !== effects ||
    prepare('UPDATE guard_context SET active=0 WHERE slot=1 AND active=1').run().changes !== 1
  )
    throw new Error('RECOVERY_EFFECT_COMMITMENT_REJECTED');
  return { effect: seal, effects, firstLoss, lossSeal: loss.digest('hex') };
}
