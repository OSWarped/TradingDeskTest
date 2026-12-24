import { randomUUID } from 'node:crypto';
import { existsSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import {
  MeasurementError,
  type CopiedCycle,
  type CopiedOrderEvent,
  type CopiedRequest,
  type TradingActivity,
  type TradingSnapshot,
} from '../../core/measurement/contracts.js';
import { executionSchemaVersion } from '../execution/sqlite-execution-store.js';
import { decisionSchemaVersion } from '../risk/sqlite-decision-store.js';

/**
 * Reads the trading and risk databases without opening them in SQLite. Those
 * stores never wait for a lock, so even a reader could make a trade cycle fail.
 * The files are copied as plain bytes, and a copy is used only when nothing was
 * written meanwhile: no rollback journal before or after, an unchanged size and
 * modification time, and two identical reads.
 */

const maxSnapshotBytes = 512n * 1024n * 1024n;

/** Copy a quiet rollback-journal database, or refuse with `trading-busy`. */
export function copyQuietDatabase(
  source: string,
  target: string,
  read: (path: string) => Buffer = (path) => readFileSync(path),
  maxBytes: bigint = maxSnapshotBytes,
): void {
  let bytes: Buffer;
  try {
    const before = statSync(source, { bigint: true });
    if (before.size > maxBytes) throw new MeasurementError('source-size');
    const busyBefore = existsSync(`${source}-journal`);
    bytes = read(source);
    const same = bytes.equals(read(source));
    const after = statSync(source, { bigint: true });
    if (
      busyBefore ||
      existsSync(`${source}-journal`) ||
      !same ||
      before.size !== after.size ||
      before.mtimeNs !== after.mtimeNs
    )
      throw new MeasurementError('trading-busy');
  } catch (error) {
    throw error instanceof MeasurementError ? error : new MeasurementError('source-read');
  }
  writeFileSync(target, bytes, { flag: 'wx' });
}

function readCopy<T>(
  source: string,
  workPath: string,
  schema: string,
  work: (db: DatabaseSync) => T,
): T {
  const copy = `${workPath}.${randomUUID()}.copy`;
  try {
    copyQuietDatabase(source, copy);
    const db = new DatabaseSync(copy, { readOnly: true });
    try {
      const row = db.prepare("SELECT value FROM meta WHERE key='schema'").get() as
        { value: string } | undefined;
      if (row?.value !== schema) throw new MeasurementError('source-schema');
      return work(db);
    } finally {
      db.close();
    }
  } catch (error) {
    throw error instanceof MeasurementError ? error : new MeasurementError('source-read');
  } finally {
    rmSync(copy, { force: true });
  }
}

/** The trading tables, which the measurement store keeps under the same column names. */
export function readActivity(db: DatabaseSync, cycles: string): TradingActivity {
  return {
    cycles: db
      .prepare(
        `SELECT cycle_id AS cycleId, at, record_json AS recordJson FROM ${cycles} ORDER BY at, rowid`,
      )
      .all()
      .map((row) => ({ ...row }) as unknown as CopiedCycle),
    requests: db
      .prepare(
        'SELECT request_id AS requestId, request_json AS requestJson, state FROM requests ORDER BY request_id',
      )
      .all()
      .map((row) => ({ ...row }) as unknown as CopiedRequest),
    orderEvents: db
      .prepare(
        `SELECT CAST(e.seq AS TEXT) AS seq, e.request_id AS requestId, e.observed_at AS observedAt,
                e.order_json AS orderJson FROM order_events e ORDER BY e.seq`,
      )
      .all()
      .map((row) => ({ ...row }) as unknown as CopiedOrderEvent),
  };
}

export function readTradingSnapshot(options: {
  readonly executionDbPath: string;
  readonly riskDbPath: string;
  /** Temporary copies are made beside this path and always removed. */
  readonly workPath: string;
}): TradingSnapshot {
  const trading = readCopy(
    options.executionDbPath,
    options.workPath,
    executionSchemaVersion,
    (db) => {
      const control = db.prepare('SELECT stopped FROM control WHERE id=1').get() as
        { stopped: number } | undefined;
      // The trading store keeps this column in seconds, despite its name.
      const lock = db
        .prepare('SELECT CAST(expires_at_ns AS TEXT) AS at FROM cycle_lock WHERE id=1')
        .get() as { at: string } | undefined;
      if (!control) throw new MeasurementError('source-schema');
      return {
        stopped: control.stopped === 1,
        cycleLockExpiresAt: lock?.at ?? null,
        activity: readActivity(db, 'cycle_records'),
      };
    },
  );
  const risk = readCopy(options.riskDbPath, options.workPath, decisionSchemaVersion, (db) => {
    const row = db
      .prepare('SELECT armed, kill_switch_latched AS latched FROM risk_state WHERE id=1')
      .get() as { armed: number; latched: number } | undefined;
    if (!row) throw new MeasurementError('source-schema');
    return { armed: row.armed === 1, killSwitchLatched: row.latched === 1 };
  });
  return { ...trading, ...risk };
}
