import { statSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { z } from 'zod';
import { defaultMarketDbPath } from './config/monitor-config.js';
import { assertLegacySqlitePath } from './infrastructure/legacy-sqlite-path.js';

const messages = {
  DATABASE_NOT_FOUND: 'Database not found. Check MARKET_DB_PATH or pass an explicit database path.',
  OPEN_FAILED: 'Could not open the database read-only.',
  SCHEMA_UNSUPPORTED:
    'Expected monitoring schema v3. Start a compatible monitor to apply any supported migration.',
  DATABASE_BUSY: 'The database is busy or locked. Retry after the writer finishes.',
  QUERY_FAILED: 'A monitoring database query failed.',
  INVALID_RESULT: 'The monitoring database returned an unexpected result structure.',
  INSPECTION_FAILED: 'An unexpected inspection failure occurred.',
} as const;
type Failure = keyof typeof messages;

class InspectionError extends Error {
  constructor(readonly category: Failure) {
    super(messages[category]);
  }
}

function sqliteFailure(error: unknown, fallback: Failure): InspectionError {
  if (error instanceof InspectionError) return error;
  if (
    typeof error === 'object' &&
    error !== null &&
    'errcode' in error &&
    typeof error.errcode === 'number'
  ) {
    const primary = error.errcode & 0xff;
    if (primary === 5 || primary === 6) return new InspectionError('DATABASE_BUSY');
  }
  return new InspectionError(fallback);
}

const count = z.number().int().nonnegative();
const channel = z.enum(['quote', 'trade']);
const eligibility = z.enum(['STATE_ELIGIBLE', 'HISTORY_ONLY', 'UNKNOWN']);
const decimal = z
  .string()
  .max(128)
  .regex(/^\d+(?:\.\d+)?(?:[eE][+-]?\d{1,3})?$/);
const latestRow = z.object({
  symbol: z.string().regex(/^[A-Z][A-Z0-9.-]{0,14}$/),
  kind: channel,
  observed: z.string(),
  uncertain: z.union([z.literal(0), z.literal(1)]),
  payload: z.string(),
});
const quotePrices = z.object({ bid: decimal.nullable(), ask: decimal.nullable() });
const tradePrice = z.object({ price: decimal });
const eligibilityCounts = z.array(z.object({ eligibility, count }));
const eligibilityDetails = z.array(
  z.object({
    eligibility,
    count,
    eligibility_reason: z.string().regex(/^[A-Z_]{1,64}$/),
    eligibility_policy_version: z.number().int().positive().nullable(),
  }),
);

function validate<T>(schema: z.ZodType<T>, value: unknown): T {
  const result = schema.safeParse(value);
  if (!result.success) throw new InspectionError('INVALID_RESULT');
  return result.data;
}

function readSummary(db: DatabaseSync) {
  const version = validate(
    z.object({ user_version: count }),
    db.prepare('PRAGMA user_version').get(),
  );
  if (version.user_version !== 3) throw new InspectionError('SCHEMA_UNSUPPORTED');
  const counts = validate(
    z.array(z.object({ kind: channel, count })),
    db
      .prepare('SELECT kind, count(*) AS count FROM observations GROUP BY kind ORDER BY kind')
      .all(),
  );
  const latest = validate(
    z.array(latestRow),
    db
      .prepare(
        'SELECT symbol,kind,observed,uncertain,payload FROM latest ORDER BY symbol,kind LIMIT 60',
      )
      .all(),
  ).map(({ payload, ...row }) => {
    let decoded: unknown;
    try {
      decoded = JSON.parse(payload) as unknown;
    } catch {
      throw new InspectionError('INVALID_RESULT');
    }
    return {
      ...row,
      prices: row.kind === 'quote' ? validate(quotePrices, decoded) : validate(tradePrice, decoded),
    };
  });
  const activeGaps = validate(
    z.object({ count }),
    db.prepare('SELECT count(*) AS count FROM gaps WHERE resumed IS NULL').get(),
  ).count;
  const gaps = db.prepare('SELECT * FROM gaps ORDER BY id DESC LIMIT 60').all();
  const knownLoss = db.prepare('SELECT * FROM observation_losses ORDER BY id DESC LIMIT 60').all();
  const classifications = validate(
    eligibilityCounts,
    db
      .prepare(
        'SELECT eligibility, count(*) AS count FROM observations GROUP BY eligibility ORDER BY eligibility',
      )
      .all(),
  );
  const details = validate(
    eligibilityDetails,
    db
      .prepare(
        `SELECT eligibility, eligibility_reason, eligibility_policy_version, count(*) AS count
    FROM observations GROUP BY eligibility, eligibility_reason, eligibility_policy_version
    ORDER BY eligibility, eligibility_reason, eligibility_policy_version LIMIT 50`,
      )
      .all(),
  );
  return {
    consistency: 'per_query',
    counts,
    eligibilityCounts: classifications,
    eligibilityDetails: details,
    latest,
    activeGaps,
    gaps,
    knownLoss,
  };
}

function inspect(path: string) {
  let exists: boolean | undefined;
  try {
    exists = statSync(path, { throwIfNoEntry: false })?.isFile();
  } catch (error) {
    throw sqliteFailure(error, 'OPEN_FAILED');
  }
  if (exists === undefined) throw new InspectionError('DATABASE_NOT_FOUND');
  if (!exists) throw new InspectionError('OPEN_FAILED');

  let db: DatabaseSync;
  try {
    assertLegacySqlitePath(path);
    db = new DatabaseSync(path, { readOnly: true, allowExtension: false });
  } catch (error) {
    throw sqliteFailure(error, 'OPEN_FAILED');
  }
  try {
    try {
      db.exec('PRAGMA busy_timeout=500');
      return readSummary(db);
    } catch (error) {
      throw sqliteFailure(error, 'QUERY_FAILED');
    }
  } finally {
    db.close();
  }
}

try {
  const path = process.argv[2] ?? process.env.MARKET_DB_PATH ?? defaultMarketDbPath;
  console.log(JSON.stringify(inspect(path), null, 2));
} catch (error) {
  const failure = error instanceof InspectionError ? error.category : 'INSPECTION_FAILED';
  console.error(`Market database inspection failed [${failure}]: ${messages[failure]}`);
  process.exitCode = 1;
}
