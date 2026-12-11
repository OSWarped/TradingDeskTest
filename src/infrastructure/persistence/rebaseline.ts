import { createHash } from 'node:crypto';
import { compareUtcTimestamps } from '../../core/domain/utc-timestamp.js';
import {
  hashCombinedDurableImage,
  hashImage,
  type Effect,
  type ReadGuarded,
} from './effect-plan.js';
import { interruptedGap } from './gap-lifecycle.js';
import type { Image } from './guarded-schema.js';
import { z } from 'zod';

const integer = z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER);
const hash = z.string().regex(/^[a-f0-9]{64}$/);
const timestamp = z.string().max(40).pipe(z.iso.datetime());
const uuid = z.uuid();
const scope = z
  .array(z.string().regex(/^[A-Z][A-Z0-9.-]{0,14}$/))
  .min(1)
  .max(30)
  .refine((symbols) =>
    symbols.every((symbol, index) => index === 0 || (symbols[index - 1] ?? '') < symbol),
  );
const request = z.strictObject({
  kind: z.literal('REBASELINE'),
  v: z.literal(1),
  launch: uuid,
  pid: integer.min(1).max(0xffffffff),
  authorization: uuid,
  operation: uuid,
  epoch: uuid,
  generation: uuid,
  watermark: integer,
  terminal: hash.nullable(),
  prior: z
    .string()
    .min(1)
    .refine((v) => Buffer.byteLength(v) <= 128)
    .nullable(),
  session: uuid,
  at: timestamp,
  symbols: scope,
});
const checkpoint = z.strictObject({
  v: z.literal(1),
  operation: uuid,
  generation: uuid,
  watermark: integer,
  initiator: uuid,
  authorization: uuid,
  terminal: hash.nullable(),
  prior: hash,
  session: uuid,
  at: timestamp,
  started: timestamp,
  scope: hash,
  plan: hash,
  progress: hash,
  firstGap: integer.min(1).max(Number.MAX_SAFE_INTEGER - 59),
  cursor: integer.max(30),
  complete: z.boolean(),
  activation: hash.nullable().optional(),
});
const reply = z.strictObject({
  kind: z.literal('REBASELINED'),
  v: z.literal(1),
  launch: uuid,
  pid: integer.min(1).max(0xffffffff),
  authorization: uuid,
  operation: uuid,
  generation: uuid,
  watermark: integer,
  session: uuid,
  result: z.enum(['COMPLETE', 'REFUSED']),
});

export type RebaselineRequest = z.infer<typeof request>;
export type RebaselineCheckpoint = z.infer<typeof checkpoint>;
export type RebaselineReply = z.infer<typeof reply>;

export function readRebaselineRequest(input: unknown): RebaselineRequest {
  return request.parse(input);
}
export function readRebaselineReply(input: unknown): RebaselineReply {
  return reply.parse(input);
}
export function encodeCheckpoint(checkpointValue: RebaselineCheckpoint): string {
  const parsed = checkpoint.parse(checkpointValue);
  if (!parsed.complete && parsed.activation != null)
    throw new Error('REBASELINE_CHECKPOINT_REJECTED');
  const body = JSON.stringify(parsed);
  if (Buffer.byteLength(body) > 1024) throw new Error('REBASELINE_CHECKPOINT_REJECTED');
  return body;
}
export function readCheckpoint(body: unknown): RebaselineCheckpoint {
  if (typeof body !== 'string' || Buffer.byteLength(body) > 1024)
    throw new Error('REBASELINE_CHECKPOINT_REJECTED');
  const result = checkpoint.parse(JSON.parse(body));
  if (encodeCheckpoint(result) !== body) throw new Error('REBASELINE_CHECKPOINT_REJECTED');
  return result;
}

export function rebaselineRequestIdentity(input: RebaselineRequest) {
  return {
    operation: input.operation,
    generation: input.generation,
    watermark: input.watermark,
    terminal: input.terminal,
    prior: hashImage([input.prior]),
    session: input.session,
    at: input.at,
    scope: hashImage(input.symbols),
  };
}

function target(table: Effect['table'], before: Image | null, after: Image) {
  return {
    table,
    before,
    after,
    operation: before ? 'UPDATE' : 'INSERT',
    input: null,
  } satisfies Effect;
}

export function symbolBaseline(
  read: ReadGuarded,
  checkpointValue: RebaselineCheckpoint,
  index: number,
  symbol: string,
) {
  const targets: Effect[] = [];
  for (const [channel, kind] of (['quote', 'trade'] as const).entries()) {
    const key = [symbol, kind];
    const gap = read('gaps', key, 'active-gap');
    targets.push(
      target(
        'gaps',
        gap,
        gap
          ? interruptedGap(gap, checkpointValue.at, checkpointValue.started)
          : [
              checkpointValue.firstGap + 2 * index + channel,
              symbol,
              kind,
              checkpointValue.started,
              null,
              'process_interruption',
              'process_interruption',
              checkpointValue.at,
              null,
              null,
              1,
            ],
      ),
    );
    const latest = read('latest', key);
    if (latest) {
      if (latest[4] !== 0 && latest[4] !== 1) throw new Error('REBASELINE_STATE_REJECTED');
      targets.push(target('latest', latest, [...latest.slice(0, 4), 1]));
    }
  }
  const condition = read('condition_state', [symbol]);
  if (condition) {
    if (condition[3] !== 0 && condition[3] !== 1) throw new Error('REBASELINE_STATE_REJECTED');
    targets.push(target('condition_state', condition, [...condition.slice(0, 3), 0]));
  }
  return targets;
}

export function sessionBaseline(read: ReadGuarded, input: RebaselineRequest) {
  const prior = input.prior === null ? null : read('sessions', [input.prior]);
  const active = read('sessions', [], 'active-session');
  if (
    (input.prior !== null && !prior) ||
    (active !== null && active[0] !== input.prior && active[0] !== input.session)
  )
    throw new Error('REBASELINE_SESSION_REJECTED');
  const next = read('sessions', [input.session]);
  const targets: Effect[] = [];
  if (prior) {
    if (
      typeof prior[1] !== 'string' ||
      compareUtcTimestamps(prior[1], input.at) > 0 ||
      (prior[3] !== null && (prior[3] !== input.at || prior[4] !== 'process_interruption'))
    )
      throw new Error('REBASELINE_SESSION_REJECTED');
    targets.push(
      target('sessions', prior, [...prior.slice(0, 3), input.at, 'process_interruption']),
    );
  }
  targets.push(target('sessions', next, [input.session, input.at, input.at, null, null]));
  return targets;
}
export const changedBaselineTargets = (targets: readonly Effect[]) =>
  targets.filter((effect) => JSON.stringify(effect.before) !== JSON.stringify(effect.after));

export const emptyBaselineProgress = hashImage(['W04C/rebaseline-progress/v1']);

export function baselineProgress(prior: string, targets: readonly Effect[]) {
  const digest = createHash('sha256').update(prior + '\n');
  for (const item of targets) {
    if (!item.after) throw new Error('REBASELINE_PROGRESS_REJECTED');
    digest.update(
      JSON.stringify([item.table, hashCombinedDurableImage(item.table, item.after)]) + '\n',
    );
  }
  return digest.digest('hex');
}

export function verifyBaseline(
  read: ReadGuarded,
  input: RebaselineRequest,
  value: RebaselineCheckpoint,
) {
  if (
    value.cursor > input.symbols.length ||
    (value.complete && value.cursor !== input.symbols.length)
  )
    throw new Error('REBASELINE_PROGRESS_REJECTED');
  const digest = createHash('sha256').update('W04C/rebaseline-postimages/v1\n');
  const verify = (targets: readonly Effect[], committed: boolean) => {
    if (committed && changedBaselineTargets(targets).length)
      throw new Error('REBASELINE_PROGRESS_REJECTED');
    for (const item of targets) {
      if (!item.after) throw new Error('REBASELINE_PROGRESS_REJECTED');
      digest.update(
        JSON.stringify([item.table, hashCombinedDurableImage(item.table, item.after)]) + '\n',
      );
    }
  };
  let progress = emptyBaselineProgress;
  for (const [index, symbol] of input.symbols.entries()) {
    const targets = symbolBaseline(read, value, index, symbol);
    const committed = index < value.cursor;
    verify(targets, committed);
    if (committed) progress = baselineProgress(progress, targets);
  }
  if (progress !== value.progress) throw new Error('REBASELINE_PROGRESS_REJECTED');
  const sessions = sessionBaseline(read, input);
  if (!value.complete && sessions.at(-1)?.before !== null)
    throw new Error('REBASELINE_SESSION_REJECTED');
  verify(sessions, value.complete);
  return digest.digest('hex');
}
