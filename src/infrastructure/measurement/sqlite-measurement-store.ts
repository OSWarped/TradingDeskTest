import { lstatSync, mkdirSync, readdirSync, rmSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { z } from 'zod';
import {
  ideaStatuses,
  MeasurementError,
  type DailyRecord,
  type IdeaEntry,
  type MeasurementStore,
  type TradingSnapshot,
  type Trial,
} from '../../core/measurement/contracts.js';
import { canonicalJson, type CanonicalValue } from '../../core/risk/canonical.js';
import { readActivity } from './trading-snapshot.js';

/**
 * Measurement store (ADR 0021): its own SQLite file with the same durable
 * settings as the M06 store. Everything is append-only except an order's
 * submission state, which is copied as it changes.
 */

export const measurementSchemaVersion = 'm07-measurement-v1';
const maxBytes = 1024 * 1024 * 1024;

const appendOnly = ['trials', 'daily', 'cycles', 'order_events', 'status', 'ideas']
  .map(
    (table) => `
CREATE TRIGGER IF NOT EXISTS ${table}_no_update BEFORE UPDATE ON ${table} BEGIN SELECT RAISE(ABORT,'MEASUREMENT_APPEND_ONLY'); END;
CREATE TRIGGER IF NOT EXISTS ${table}_no_delete BEFORE DELETE ON ${table} BEGIN SELECT RAISE(ABORT,'MEASUREMENT_APPEND_ONLY'); END;`,
  )
  .join('');
const schema = `
CREATE TABLE IF NOT EXISTS trials (seq INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT NOT NULL UNIQUE, trial_json TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS daily (trial TEXT NOT NULL REFERENCES trials(name), session TEXT NOT NULL, record_json TEXT NOT NULL, PRIMARY KEY (trial, session)) WITHOUT ROWID;
CREATE TABLE IF NOT EXISTS cycles (seq INTEGER PRIMARY KEY AUTOINCREMENT, cycle_id TEXT NOT NULL UNIQUE, at TEXT NOT NULL, record_json TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS requests (request_id TEXT PRIMARY KEY, request_json TEXT NOT NULL, state TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS order_events (seq INTEGER PRIMARY KEY, request_id TEXT NOT NULL REFERENCES requests(request_id), observed_at TEXT NOT NULL, order_json TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS status (seq INTEGER PRIMARY KEY AUTOINCREMENT, at TEXT NOT NULL, stopped INTEGER NOT NULL, armed INTEGER NOT NULL, kill_switch_latched INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS ideas (seq INTEGER PRIMARY KEY AUTOINCREMENT, idea_id TEXT NOT NULL, entry_json TEXT NOT NULL);
CREATE TRIGGER IF NOT EXISTS requests_no_delete BEFORE DELETE ON requests BEGIN SELECT RAISE(ABORT,'MEASUREMENT_APPEND_ONLY'); END;
CREATE TRIGGER IF NOT EXISTS requests_state_only BEFORE UPDATE ON requests WHEN NEW.request_id IS NOT OLD.request_id OR NEW.request_json IS NOT OLD.request_json BEGIN SELECT RAISE(ABORT,'MEASUREMENT_APPEND_ONLY'); END;
${appendOnly}`;

/** The two rules tested before this list existed, so their predictions were not written first. */
const seedIdeas: readonly IdeaEntry[] = [
  {
    id: 'spy-trend-200',
    at: '2026-12-17T00:00:00Z',
    status: 'RETIRED',
    idea: 'Hold SPY while it closes above its 200-day average, otherwise hold cash.',
    prediction: 'None was written before testing.',
    settings: 'S-TREND v1 symbol=SPY smaDays=200',
    note: 'Added from the M05 and M06 records. The 100-day version replaced it after the development backtest.',
  },
  {
    id: 'spy-trend-100',
    at: '2026-12-17T00:00:00Z',
    status: 'TESTING',
    idea: 'Hold SPY while it closes above its 100-day average, otherwise hold cash.',
    prediction: 'None was written before testing.',
    settings: 'S-TREND v1 symbol=SPY smaDays=100',
    note: 'Added from the M05 and M06 records. Chosen after seeing the development results, and the backtest holdout has been used once, so only paper results count as new evidence.',
  },
];

const json = (value: unknown) => canonicalJson(value as CanonicalValue);

// Stored records are checked when read back, like any other boundary (M07R-07).
const decimal = z.string().regex(/^-?(0|[1-9]\d{0,30})(\.\d{1,18})?$/);
const day = z.string().regex(/^\d{4}-\d{2}-\d{2}$/);
const instant = z.string().regex(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,9})?Z$/);
const hash = z.string().regex(/^[0-9a-f]{64}$/);
const text = (max: number) => z.string().min(1).max(max);
const point = z.strictObject({ date: day, raw: decimal, adjusted: decimal });
const dailySchema = z.strictObject({
  session: day,
  observedAt: instant,
  equity: decimal,
  settingsId: hash,
  cashBasis: decimal.nullable(),
  positionsValue: decimal.nullable(),
  problems: z.array(z.enum(['UNEXPLAINED_CASH', 'UNEXPLAINED_POSITION'])).max(2),
  benchmark: z.array(point).min(1).max(100_000),
});
const settingsSchema = z.strictObject({
  strategyId: text(64),
  strategyVersion: text(32),
  parameters: z.record(z.string().max(64), z.string().max(256)),
  budgetUsd: decimal,
  limitBandBps: decimal,
  maxPositionPct: decimal,
  cashReservePct: decimal,
  riskConfigHash: hash,
});
const trialSchema = z.strictObject({
  name: z.string().regex(/^[a-z0-9][a-z0-9-]{0,39}$/),
  startedAt: instant,
  actor: text(128),
  reason: text(1024),
  settings: settingsSchema,
  settingsId: hash,
  baseline: dailySchema,
});
const ideaSchema = z.strictObject({
  id: z.string().regex(/^[a-z0-9][a-z0-9-]{0,39}$/),
  at: instant,
  status: z.enum(ideaStatuses),
  idea: text(2000).optional(),
  prediction: text(2000).optional(),
  settings: text(2000).optional(),
  resultHash: hash.optional(),
  note: text(2000).optional(),
});

function parsed<T>(schema: z.ZodType<T>, value: string): T {
  let raw: unknown;
  try {
    raw = JSON.parse(value);
  } catch {
    throw new MeasurementError('store-record');
  }
  const result = schema.safeParse(raw);
  if (!result.success) throw new MeasurementError('store-record');
  return result.data;
}

/**
 * JSON for a record about to be saved, checked against the same schema it is read
 * back with: the tables are append-only, so a record that could not be read back
 * would block its trial for good (M07RR-06).
 */
function storable<T>(schema: z.ZodType<T>, value: unknown): string {
  const text = json(value);
  if (!schema.safeParse(JSON.parse(text)).success) throw new MeasurementError('record-invalid');
  return text;
}

/** Copies left behind by a run that was killed (`<store>.<uuid>.copy`, M07R-08). */
function removeStaleCopies(path: string): void {
  const prefix = `${basename(path)}.`;
  const pattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.copy$/;
  let names: string[];
  try {
    names = readdirSync(dirname(path));
  } catch {
    return;
  }
  for (const name of names)
    if (name.startsWith(prefix) && pattern.test(name.slice(prefix.length)))
      try {
        rmSync(join(dirname(path), name), { force: true });
      } catch {
        // Another measurement run may still be using it; it removes its own copy.
      }
}

function guarded<T>(work: () => T): T {
  try {
    return work();
  } catch (error) {
    throw error instanceof MeasurementError ? error : new MeasurementError('store');
  }
}

function same(found: string, expected: string): void {
  if (found !== expected) throw new MeasurementError('source-changed');
}

/** Rows already copied must be identical; anything else means a different source database. */
function copyActivity(db: DatabaseSync, { activity, ...state }: TradingSnapshot, at: string) {
  const findCycle = db.prepare('SELECT at, record_json FROM cycles WHERE cycle_id=?');
  const addCycle = db.prepare('INSERT INTO cycles(cycle_id, at, record_json) VALUES(?,?,?)');
  for (const cycle of activity.cycles) {
    const known = findCycle.get(cycle.cycleId) as { at: string; record_json: string } | undefined;
    if (known) same(known.at + known.record_json, cycle.at + cycle.recordJson);
    else addCycle.run(cycle.cycleId, cycle.at, cycle.recordJson);
  }
  const findRequest = db.prepare('SELECT request_json FROM requests WHERE request_id=?');
  const addRequest = db.prepare('INSERT INTO requests VALUES(?,?,?)');
  const setState = db.prepare('UPDATE requests SET state=? WHERE request_id=?');
  for (const request of activity.requests) {
    const known = findRequest.get(request.requestId) as { request_json: string } | undefined;
    if (known) {
      same(known.request_json, request.requestJson);
      setState.run(request.state, request.requestId);
    } else addRequest.run(request.requestId, request.requestJson, request.state);
  }
  const findEvent = db.prepare('SELECT request_id, order_json FROM order_events WHERE seq=?');
  const addEvent = db.prepare('INSERT INTO order_events VALUES(?,?,?,?)');
  for (const event of activity.orderEvents) {
    const seq = BigInt(event.seq);
    const known = findEvent.get(seq) as { request_id: string; order_json: string } | undefined;
    if (known) same(known.request_id + known.order_json, event.requestId + event.orderJson);
    else addEvent.run(seq, event.requestId, event.observedAt, event.orderJson);
  }
  db.prepare('INSERT INTO status(at, stopped, armed, kill_switch_latched) VALUES(?,?,?,?)').run(
    at,
    Number(state.stopped),
    Number(state.armed),
    Number(state.killSwitchLatched),
  );
}

function openDatabase(path: string): DatabaseSync {
  const entry = lstatSync(path, { throwIfNoEntry: false });
  if (entry && (!entry.isFile() || entry.nlink !== 1)) throw new MeasurementError('store-path');
  for (const suffix of ['-wal', '-shm'])
    if (lstatSync(path + suffix, { throwIfNoEntry: false }))
      throw new MeasurementError('store-path');
  mkdirSync(dirname(path), { recursive: true });
  const db = new DatabaseSync(path, { enableForeignKeyConstraints: true, timeout: 2000 });
  try {
    db.exec('PRAGMA journal_mode=DELETE; PRAGMA synchronous=FULL; PRAGMA trusted_schema=OFF');
    const mode = db.prepare('PRAGMA journal_mode').get() as { journal_mode: string };
    const sync = db.prepare('PRAGMA synchronous').get() as { synchronous: number };
    if (mode.journal_mode !== 'delete' || sync.synchronous !== 2)
      throw new MeasurementError('store-settings');
    const { page_size: page } = db.prepare('PRAGMA page_size').get() as { page_size: number };
    db.exec(`PRAGMA max_page_count=${String(Math.floor(maxBytes / page))}`);
    db.exec('BEGIN IMMEDIATE');
    db.exec(
      'CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT NOT NULL) WITHOUT ROWID',
    );
    const version = db.prepare("SELECT value FROM meta WHERE key='schema'").get() as
      { value: string } | undefined;
    if (version && version.value !== measurementSchemaVersion)
      throw new MeasurementError('store-schema');
    db.exec(schema);
    if (!version) {
      db.prepare("INSERT INTO meta(key,value) VALUES('schema',?)").run(measurementSchemaVersion);
      for (const idea of seedIdeas)
        db.prepare('INSERT INTO ideas(idea_id, entry_json) VALUES(?,?)').run(
          idea.id,
          storable(ideaSchema, idea),
        );
    }
    db.exec('COMMIT');
    return db;
  } catch (error) {
    if (db.isTransaction) db.exec('ROLLBACK');
    db.close();
    throw error;
  }
}

export function openMeasurementStore(options: { readonly path: string }): MeasurementStore {
  const db = guarded(() => openDatabase(options.path));
  removeStaleCopies(options.path);
  const transaction = (work: () => void): void => {
    guarded(() => {
      db.exec('BEGIN IMMEDIATE');
      try {
        work();
        db.exec('COMMIT');
      } catch (error) {
        if (db.isTransaction) db.exec('ROLLBACK');
        throw error;
      }
    });
  };
  const trialFrom = (row: unknown): Trial | null =>
    row ? parsed(trialSchema, (row as { trial_json: string }).trial_json) : null;

  return {
    latestTrial: () =>
      guarded(() =>
        trialFrom(db.prepare('SELECT trial_json FROM trials ORDER BY seq DESC LIMIT 1').get()),
      ),
    readTrial: (name) =>
      guarded(() => trialFrom(db.prepare('SELECT trial_json FROM trials WHERE name=?').get(name))),
    records: (trial) =>
      guarded(() =>
        (
          db.prepare('SELECT record_json FROM daily WHERE trial=? ORDER BY session').all(trial) as {
            record_json: string;
          }[]
        ).map((row): DailyRecord => parsed(dailySchema, row.record_json)),
      ),
    activity: () => guarded(() => readActivity(db, 'cycles')),
    startTrial: (trial, snapshot) => {
      transaction(() => {
        if (db.prepare('SELECT 1 FROM trials WHERE name=?').get(trial.name))
          throw new MeasurementError('trial-exists');
        copyActivity(db, snapshot, trial.startedAt);
        db.prepare('INSERT INTO trials(name, trial_json) VALUES(?,?)').run(
          trial.name,
          storable(trialSchema, trial),
        );
      });
    },
    save: (at, snapshot, daily) => {
      transaction(() => {
        copyActivity(db, snapshot, at);
        if (daily)
          db.prepare('INSERT INTO daily(trial, session, record_json) VALUES(?,?,?)').run(
            daily.trial,
            daily.record.session,
            storable(dailySchema, daily.record),
          );
      });
    },
    ideas: () =>
      guarded(() =>
        (db.prepare('SELECT entry_json FROM ideas ORDER BY seq').all() as { entry_json: string }[])
          // JSON never holds undefined, so optional keys are absent, as IdeaEntry needs.
          .map((row) => parsed(ideaSchema, row.entry_json) as IdeaEntry),
      ),
    addIdea: (idea) => {
      transaction(() => {
        const known = db.prepare('SELECT 1 FROM ideas WHERE idea_id=?').get(idea.id) !== undefined;
        if (known && (idea.idea !== undefined || idea.prediction !== undefined))
          throw new MeasurementError('idea-exists');
        if (!known && (idea.idea === undefined || idea.prediction === undefined))
          throw new MeasurementError('idea-unknown');
        db.prepare('INSERT INTO ideas(idea_id, entry_json) VALUES(?,?)').run(
          idea.id,
          storable(ideaSchema, idea),
        );
      });
    },
    close: () => {
      db.close();
    },
  };
}
