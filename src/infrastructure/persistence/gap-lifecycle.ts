import type { DatabaseSync } from 'node:sqlite';
import { z } from 'zod';
import { compareUtcTimestamps } from '../../core/domain/utc-timestamp.js';
import { operations, tableNames, type Image } from './guarded-schema.js';

const timestamp = z.string().max(40).pipe(z.iso.datetime());
const session = z
  .string()
  .min(1)
  .refine((value) => Buffer.byteLength(value) <= 128);
const text = z.string().refine((value) => Buffer.byteLength(value) <= 8192);
const reason = text.refine((value) => Buffer.byteLength(JSON.stringify(value)) <= 16384);
const identity = [
  z.number().int().min(1).max(Number.MAX_SAFE_INTEGER),
  z.string().regex(/^[A-Z][A-Z0-9.-]{0,14}$/),
  z.enum(['quote', 'trade']),
] as const;
const flags = z.union([z.literal(0), z.literal(1)]);
const active = z.tuple([
  ...identity,
  timestamp,
  z.null(),
  reason,
  text,
  timestamp.nullable(),
  z.null(),
  z.null(),
  flags,
]);
const closed = z.tuple([
  ...identity,
  timestamp,
  timestamp,
  reason,
  text,
  timestamp,
  session,
  timestamp,
  flags,
]);

// Includes brackets, ten commas, all string framing and worst-case JSON escaping.
export const maxClosedGapImageBytes = 17397;
export const maxInterruptionDeltaBytes = 114;
export const maxClosureDeltaBytes = 895;

export function qualifiedGapImage(image: Image): boolean {
  if (active.safeParse(image).success) {
    return image[6] === 'process_interruption'
      ? Buffer.byteLength(JSON.stringify(image)) <= 16555
      : Buffer.byteLength(JSON.stringify(image)) <= 16500;
  }
  return (
    closed.safeParse(image).success &&
    Buffer.byteLength(JSON.stringify(image)) <=
      (image[6] === 'process_interruption' && image[10] === 1 ? maxClosedGapImageBytes : 16384)
  );
}

export function interruptedGap(prior: Image, at: string, estimatedStart: string): Image {
  const row = active.parse(prior);
  if (!qualifiedGapImage(row)) throw new Error('GAP_LIFECYCLE_IMAGE_REJECTED');
  timestamp.parse(at);
  timestamp.parse(estimatedStart);
  if (compareUtcTimestamps(estimatedStart, at) > 0) throw new Error('GAP_LIFECYCLE_TIME_REJECTED');
  return [
    ...row.slice(0, 3),
    compareUtcTimestamps(row[3], estimatedStart) <= 0 ? row[3] : estimatedStart,
    null,
    row[5],
    'process_interruption',
    row[7] !== null && compareUtcTimestamps(row[7], at) >= 0 ? row[7] : at,
    null,
    null,
    1,
  ];
}

export function encodeLifecycleGapDelta(
  purpose: 'rebaseline' | 'eligibility',
  prior: Image,
  next: Image,
): string {
  if (!qualifiedGapImage(prior) || !qualifiedGapImage(next) || prior[4] !== null)
    throw new Error('GAP_LIFECYCLE_IMAGE_REJECTED');
  const post = [...prior];
  let delta: string;
  if (purpose === 'rebaseline') {
    const started = timestamp.parse(next[3]);
    const detected = timestamp.parse(next[7]);
    post[3] = started;
    post[6] = 'process_interruption';
    post[7] = detected;
    post[10] = 1;
    delta = JSON.stringify({ v: 1, started, detected });
    if (Buffer.byteLength(delta) > maxInterruptionDeltaBytes)
      throw new Error('GAP_LIFECYCLE_DELTA_REJECTED');
  } else {
    const resumed = timestamp.parse(next[4]);
    const recovered = session.parse(next[8]);
    const boundary = timestamp.parse(next[9]);
    if (compareUtcTimestamps(resumed, boundary) <= 0)
      throw new Error('GAP_LIFECYCLE_TIME_REJECTED');
    post[4] = resumed;
    post[8] = recovered;
    post[9] = boundary;
    delta = JSON.stringify({ v: 1, resumed, session: recovered, boundary });
    if (Buffer.byteLength(delta) > maxClosureDeltaBytes)
      throw new Error('GAP_LIFECYCLE_DELTA_REJECTED');
  }
  if (JSON.stringify(post) !== JSON.stringify(next))
    throw new Error('GAP_LIFECYCLE_DELTA_REJECTED');
  return delta;
}

// Install only in the isolated lifecycle qualification fixture.
export function installGapLifecycleSchema(db: DatabaseSync) {
  if (db.prepare('PRAGMA user_version').get()?.user_version !== 1)
    throw new Error('GAP_LIFECYCLE_SCHEMA_REJECTED');
  const readDefinition = db.prepare(
    "SELECT CASE WHEN length(CAST(sql AS BLOB))<=16384 THEN sql END AS sql FROM sqlite_schema WHERE type='trigger' AND name=?",
  );
  const source = readDefinition.get('check_gaps_update')?.sql;
  if (typeof source !== 'string') throw new Error('GAP_LIFECYCLE_SCHEMA_REJECTED');
  const start = source.indexOf('AND p.next_image IS json_array(NEW.');
  const end = source.indexOf('\n', start);
  if (start < 0 || end < 0) throw new Error('GAP_LIFECYCLE_SCHEMA_REJECTED');
  const normal = source.slice(start + 'AND p.next_image IS '.length, end);
  const field = (name: string) => `json_extract(p.next_image,'$.${name}')`;
  const boundedString = (name: string, min: number, max: number) =>
    `json_type(p.next_image,'$.${name}')='text' AND length(CAST(${field(name)} AS BLOB)) BETWEEN ${String(min)} AND ${String(max)}`;
  const exact = (names: readonly string[]) =>
    "p.next_image=json_object('v',1," +
    names.map((name) => "'" + name + "'," + field(name)).join(',') +
    ')';
  const closure = `c.gap_purpose='eligibility' AND p.gap_delta='eligibility'
    AND OLD.latest_reason='process_interruption' AND OLD.external_loss_unknown=1
    AND ${boundedString('resumed', 20, 40)} AND ${boundedString('session', 1, 128)}
    AND ${boundedString('boundary', 20, 40)} AND ${exact(['resumed', 'session', 'boundary'])}
    AND json_set(p.prior_image,'$[4]',${field('resumed')},'$[8]',${field('session')},'$[9]',${field('boundary')}) IS ${normal}`;
  const interrupt = `c.gap_purpose='rebaseline' AND p.gap_delta='rebaseline'
    AND ${boundedString('started', 20, 40)} AND ${boundedString('detected', 20, 40)}
    AND ${exact(['started', 'detected'])}
    AND json_set(p.prior_image,'$[3]',${field('started')},'$[6]','process_interruption',
      '$[7]',${field('detected')},'$[10]',1) IS ${normal}`;
  const extended =
    source.slice(0, start) +
    `AND (
    (p.gap_delta IS NULL AND c.gap_purpose IS NOT 'rebaseline' AND p.next_image IS ${normal})
    OR (OLD.resumed IS NULL AND OLD.recovered_session IS NULL AND OLD.recovery_boundary IS NULL
        AND ((${closure}) OR (${interrupt})))
  )` +
    source.slice(end);
  db.exec(`
    ALTER TABLE guard_context ADD COLUMN gap_purpose TEXT CHECK(gap_purpose IN ('rebaseline','eligibility'));
    ALTER TABLE guard_permit ADD COLUMN gap_delta TEXT CHECK(gap_delta IN ('rebaseline','eligibility'));
    DROP TRIGGER check_gaps_update;
    ${extended};
  `);
  for (const table of tableNames) {
    for (const operation of operations) {
      if (table === 'gaps' && operation === 'UPDATE') continue;
      const name = 'check_' + table + '_' + operation.toLowerCase();
      const original = readDefinition.get(name)?.sql;
      const anchor = 'AND p.ordinal<c.effects';
      if (typeof original !== 'string' || !original.includes(anchor))
        throw new Error('GAP_LIFECYCLE_SCHEMA_REJECTED');
      const updated = original.replace(
        anchor,
        anchor + " AND p.gap_delta IS NULL AND c.gap_purpose IS NOT 'rebaseline'",
      );
      db.exec('DROP TRIGGER ' + name + ';' + updated);
    }
  }
}
