import { lstatSync, mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type { ExecutionRequest } from '../../core/domain/trading.js';
import type {
  ExecutionStore,
  ProviderOrder,
  StoredExecutionRequest,
  SubmissionState,
} from '../../core/execution/contracts.js';
import { nanosPerSecond, parseInstant } from '../../core/risk/instant.js';
import { Decimal } from '../../core/money/decimal.js';
import { spyAccount, type PaperAccount } from '../../core/execution/accounts.js';
import { isPaperExecutionRequest } from '../../core/execution/validation.js';
import { parseTarget } from '../../core/execution/target.js';

export const executionSchemaVersion = 'm06-execution-v1';
export class ExecutionStoreError extends Error {
  public constructor(readonly category: string) {
    super(`Execution store failure: ${category}`);
    this.name = 'ExecutionStoreError';
  }
}
const schema = `
CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT NOT NULL) WITHOUT ROWID;
CREATE TABLE IF NOT EXISTS control (id INTEGER PRIMARY KEY CHECK(id=1), stopped INTEGER NOT NULL CHECK(stopped IN(0,1)), updated_at TEXT);
CREATE TABLE IF NOT EXISTS requests (request_id TEXT PRIMARY KEY, decision_id TEXT NOT NULL UNIQUE, client_order_id TEXT NOT NULL UNIQUE, request_json TEXT NOT NULL, proposal_json TEXT NOT NULL, state TEXT NOT NULL CHECK(state IN('SUBMITTING','SUBMITTED','NOT_SUBMITTED')), provider_order_id TEXT UNIQUE, updated_at TEXT NOT NULL, updated_at_ns INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS order_events (seq INTEGER PRIMARY KEY AUTOINCREMENT, request_id TEXT NOT NULL REFERENCES requests(request_id) ON DELETE CASCADE, observed_at TEXT NOT NULL, observed_at_ns INTEGER NOT NULL, order_json TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS owner_actions (seq INTEGER PRIMARY KEY AUTOINCREMENT, action TEXT NOT NULL CHECK(action IN('STOP','RESUME')), actor TEXT NOT NULL, reason TEXT NOT NULL, at TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS cycle_lock (id INTEGER PRIMARY KEY CHECK(id=1), cycle_id TEXT NOT NULL, expires_at_ns INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS cycle_records (cycle_id TEXT PRIMARY KEY, at TEXT NOT NULL, at_ns INTEGER NOT NULL, record_json TEXT NOT NULL);
CREATE TRIGGER IF NOT EXISTS requests_retention_only BEFORE DELETE ON requests WHEN OLD.updated_at_ns >= CAST((SELECT value FROM meta WHERE key='prune_before_ns') AS INTEGER) BEGIN SELECT RAISE(ABORT,'EXECUTION_RETENTION_ONLY'); END;
CREATE TRIGGER IF NOT EXISTS order_events_no_update BEFORE UPDATE ON order_events BEGIN SELECT RAISE(ABORT,'EXECUTION_APPEND_ONLY'); END;
CREATE TRIGGER IF NOT EXISTS order_events_retention_only BEFORE DELETE ON order_events WHEN OLD.observed_at_ns >= CAST((SELECT value FROM meta WHERE key='prune_before_ns') AS INTEGER) BEGIN SELECT RAISE(ABORT,'EXECUTION_RETENTION_ONLY'); END;
CREATE TRIGGER IF NOT EXISTS owner_actions_no_update BEFORE UPDATE ON owner_actions BEGIN SELECT RAISE(ABORT,'EXECUTION_APPEND_ONLY'); END;
CREATE TRIGGER IF NOT EXISTS owner_actions_no_delete BEFORE DELETE ON owner_actions BEGIN SELECT RAISE(ABORT,'EXECUTION_APPEND_ONLY'); END;
CREATE TRIGGER IF NOT EXISTS cycle_records_no_update BEFORE UPDATE ON cycle_records BEGIN SELECT RAISE(ABORT,'EXECUTION_APPEND_ONLY'); END;
CREATE TRIGGER IF NOT EXISTS cycle_records_retention_only BEFORE DELETE ON cycle_records WHEN OLD.at_ns >= CAST((SELECT value FROM meta WHERE key='prune_before_ns') AS INTEGER) BEGIN SELECT RAISE(ABORT,'EXECUTION_RETENTION_ONLY'); END;`;

/**
 * Ties a store to one account (M10 §4.3). The SPY store (M06) keeps no marker, so
 * its file is unchanged; it refuses a store marked for another account. A Stage 2
 * store is marked when it is new and refuses to open as any other account.
 */
function bindAccount(db: DatabaseSync, account: PaperAccount): void {
  const marker = db.prepare("SELECT value FROM meta WHERE key='account'").get() as
    { value: string } | undefined;
  if (account.portfolioId === spyAccount.portfolioId) {
    if (marker !== undefined) throw new ExecutionStoreError('account');
    return;
  }
  if (marker !== undefined) {
    if (marker.value !== account.portfolioId) throw new ExecutionStoreError('account');
    return;
  }
  const used =
    db.prepare('SELECT 1 FROM requests LIMIT 1').get() !== undefined ||
    db.prepare('SELECT 1 FROM cycle_records LIMIT 1').get() !== undefined;
  if (used) throw new ExecutionStoreError('account');
  db.prepare("INSERT INTO meta(key,value) VALUES('account',?)").run(account.portfolioId);
}

export interface ExecutionStoreOptions {
  readonly path: string;
  readonly maxBytes: number;
  readonly retentionDays: number;
  /** The account this store belongs to; the SPY account (M06) when absent. */
  readonly account?: PaperAccount;
}

export function openExecutionStore(options: ExecutionStoreOptions): ExecutionStore {
  return createExecutionStore(options).store;
}

/** The store with its connection, for the Stage 2 store that extends it. */
export function createExecutionStore(options: ExecutionStoreOptions): {
  readonly store: ExecutionStore;
  readonly db: DatabaseSync;
  readonly transaction: <T>(work: () => T) => T;
  readonly fills: () => ReadonlyMap<string, Decimal>;
} {
  const account = options.account ?? spyAccount;
  const entry = lstatSync(options.path, { throwIfNoEntry: false });
  if (entry && (!entry.isFile() || entry.nlink !== 1)) throw new ExecutionStoreError('path');
  for (const suffix of ['-wal', '-shm'])
    if (lstatSync(options.path + suffix, { throwIfNoEntry: false }))
      throw new ExecutionStoreError('path');
  mkdirSync(dirname(options.path), { recursive: true });
  const db = new DatabaseSync(options.path, { enableForeignKeyConstraints: true, timeout: 0 });
  db.exec('PRAGMA journal_mode=DELETE; PRAGMA synchronous=FULL; PRAGMA trusted_schema=OFF');
  const pageSize = (db.prepare('PRAGMA page_size').get() as { page_size: number }).page_size;
  db.exec(`PRAGMA max_page_count=${String(Math.floor(options.maxBytes / pageSize))}`);
  db.exec('BEGIN IMMEDIATE');
  try {
    db.exec(schema);
    db.prepare(
      "INSERT OR IGNORE INTO meta(key,value) VALUES('schema',?),('retention_days',?),('prune_before_ns','0')",
    ).run(executionSchemaVersion, String(options.retentionDays));
    const version = db.prepare("SELECT value FROM meta WHERE key='schema'").get() as {
      value: string;
    };
    if (version.value !== executionSchemaVersion) throw new ExecutionStoreError('schema');
    bindAccount(db, account);
    db.prepare('INSERT OR IGNORE INTO control(id,stopped) VALUES(1,0)').run();
    db.exec('COMMIT');
  } catch (error) {
    if (db.isTransaction) db.exec('ROLLBACK');
    db.close();
    throw error;
  }
  const transaction = <T>(work: () => T): T => {
    db.exec('BEGIN IMMEDIATE');
    try {
      const result = work();
      db.exec('COMMIT');
      return result;
    } catch (error) {
      if (db.isTransaction) db.exec('ROLLBACK');
      throw error;
    }
  };
  const decode = (row: Record<string, string | null>): StoredExecutionRequest => ({
    request: JSON.parse(String(row.request_json)) as ExecutionRequest,
    proposalJson: String(row.proposal_json),
    state: String(row.state) as SubmissionState,
    providerOrderId: row.provider_order_id ?? null,
    updatedAt: String(row.updated_at),
  });
  const instant = (value: string): bigint => {
    const parsed = parseInstant(value);
    if (parsed === null) throw new ExecutionStoreError('time');
    return parsed;
  };
  /** Filled shares by symbol from the latest state of every stored request. */
  const fills = (): ReadonlyMap<string, Decimal> => {
    const rows = db
      .prepare(
        `SELECT r.request_json, e.order_json FROM requests r JOIN order_events e ON e.seq=(SELECT MAX(e2.seq) FROM order_events e2 WHERE e2.request_id=r.request_id)`,
      )
      .all() as { request_json: string; order_json: string }[];
    const totals = new Map<string, Decimal>();
    for (const row of rows) {
      const request = JSON.parse(row.request_json) as ExecutionRequest;
      const decodedOrder: unknown = JSON.parse(row.order_json);
      if (
        !isPaperExecutionRequest(request, [account]) ||
        typeof decodedOrder !== 'object' ||
        decodedOrder === null ||
        !('filledQuantity' in decodedOrder) ||
        typeof decodedOrder.filledQuantity !== 'string'
      )
        throw new ExecutionStoreError('state');
      const order = decodedOrder as ProviderOrder;
      const filled = Decimal.parse(order.filledQuantity);
      const total = totals.get(request.order.symbol) ?? Decimal.zero();
      totals.set(
        request.order.symbol,
        request.order.side === 'BUY' ? total.add(filled) : total.subtract(filled),
      );
    }
    return totals;
  };
  const store: ExecutionStore = {
    isStopped: () =>
      (db.prepare('SELECT stopped FROM control WHERE id=1').get() as { stopped: number })
        .stopped === 1,
    requestExistsForDecision: (decisionId) =>
      db.prepare('SELECT 1 FROM requests WHERE decision_id=?').get(decisionId) !== undefined,
    persistAuthorized: (request, proposalJson) => {
      if (!isPaperExecutionRequest(request, [account])) throw new ExecutionStoreError('request');
      db.prepare(
        'INSERT INTO requests(request_id,decision_id,client_order_id,request_json,proposal_json,state,updated_at,updated_at_ns) VALUES(?,?,?,?,?,?,?,?)',
      ).run(
        request.id,
        request.decisionRecordId,
        request.clientOrderId,
        JSON.stringify(request),
        proposalJson,
        'SUBMITTING',
        request.authorizedAt,
        instant(request.authorizedAt),
      );
    },
    readRequest: (requestId) => {
      const row = db
        .prepare(
          'SELECT request_json,proposal_json,state,provider_order_id,updated_at FROM requests WHERE request_id=?',
        )
        .get(requestId) as Record<string, string | null> | undefined;
      return row ? decode(row) : null;
    },
    listRequests: (states) => {
      const rows = states?.length
        ? db
            .prepare(
              `SELECT request_json,proposal_json,state,provider_order_id,updated_at FROM requests WHERE state IN (${states.map(() => '?').join(',')}) ORDER BY updated_at`,
            )
            .all(...states)
        : db
            .prepare(
              'SELECT request_json,proposal_json,state,provider_order_id,updated_at FROM requests ORDER BY updated_at',
            )
            .all();
      return (rows as Record<string, string | null>[]).map(decode);
    },
    listActiveSubmitted: () =>
      (
        db
          .prepare(
            `SELECT r.request_json,r.proposal_json,r.state,r.provider_order_id,r.updated_at
             FROM requests r
             LEFT JOIN order_events e ON e.seq=(SELECT MAX(e2.seq) FROM order_events e2 WHERE e2.request_id=r.request_id)
             WHERE r.state='SUBMITTED' AND (e.order_json IS NULL OR json_extract(e.order_json,'$.status') NOT IN ('filled','canceled','expired','rejected','replaced'))
             ORDER BY r.updated_at`,
          )
          .all() as Record<string, string | null>[]
      ).map(decode),
    markSubmitted: (requestId, providerOrderId, at) => {
      const result = db
        .prepare(
          "UPDATE requests SET state='SUBMITTED',provider_order_id=?,updated_at=?,updated_at_ns=? WHERE request_id=? AND state='SUBMITTING'",
        )
        .run(providerOrderId, at, instant(at), requestId);
      if (result.changes !== 1) throw new ExecutionStoreError('state');
    },
    markNotSubmitted: (requestId, at) => {
      const result = db
        .prepare(
          "UPDATE requests SET state='NOT_SUBMITTED',updated_at=?,updated_at_ns=? WHERE request_id=? AND state='SUBMITTING'",
        )
        .run(at, instant(at), requestId);
      if (result.changes !== 1) throw new ExecutionStoreError('state');
    },
    appendOrderState: (requestId, order, observedAt) => {
      const orderJson = JSON.stringify(order satisfies ProviderOrder);
      const latest = db
        .prepare('SELECT order_json FROM order_events WHERE request_id=? ORDER BY seq DESC LIMIT 1')
        .get(requestId) as { order_json: string } | undefined;
      if (latest?.order_json === orderJson) return;
      db.prepare(
        'INSERT INTO order_events(request_id,observed_at,observed_at_ns,order_json) VALUES(?,?,?,?)',
      ).run(requestId, observedAt, instant(observedAt), orderJson);
    },
    acquireCycle: (cycleId, now, leaseSeconds) => {
      const instant = parseInstant(now);
      if (instant === null) throw new ExecutionStoreError('time');
      const at = instant / nanosPerSecond;
      return transaction(() => {
        const row = db.prepare('SELECT expires_at_ns FROM cycle_lock WHERE id=1').get() as
          { expires_at_ns: number } | undefined;
        if (row && BigInt(row.expires_at_ns) > at) return false;
        db.prepare(
          'INSERT OR REPLACE INTO cycle_lock(id,cycle_id,expires_at_ns) VALUES(1,?,?)',
        ).run(cycleId, at + BigInt(leaseSeconds));
        return true;
      });
    },
    completedCycleExists: (sessionDate) => {
      if (!/^\d{4}-\d{2}-\d{2}$/.test(sessionDate)) throw new ExecutionStoreError('time');
      return (
        db
          .prepare(
            "SELECT 1 FROM cycle_records WHERE at LIKE ? AND json_extract(record_json,'$.outcome')='COMPLETED' LIMIT 1",
          )
          .get(`${sessionDate}%`) !== undefined
      );
    },
    releaseCycle: (cycleId) => {
      db.prepare('DELETE FROM cycle_lock WHERE id=1 AND cycle_id=?').run(cycleId);
    },
    recordCycle: (cycleId, at, record) => {
      const atNs = instant(at);
      const horizon = atNs - BigInt(options.retentionDays) * 86_400n * nanosPerSecond;
      transaction(() => {
        if (horizon > 0n) {
          db.prepare("UPDATE meta SET value=? WHERE key='prune_before_ns'").run(horizon);
          db.prepare('DELETE FROM cycle_records WHERE at_ns < ?').run(horizon);
          db.prepare(
            `DELETE FROM requests WHERE updated_at_ns < ? AND (state='NOT_SUBMITTED' OR request_id IN (
              SELECT request_id FROM order_events current WHERE seq=(SELECT MAX(seq) FROM order_events latest WHERE latest.request_id=current.request_id)
              AND json_extract(order_json,'$.status') IN ('filled','canceled','expired','rejected','replaced') AND observed_at_ns < ?
            ))`,
          ).run(horizon, horizon);
        }
        db.prepare('INSERT INTO cycle_records(cycle_id,at,at_ns,record_json) VALUES(?,?,?,?)').run(
          cycleId,
          at,
          atNs,
          JSON.stringify(record),
        );
      });
    },
    latestTarget: () => {
      const row = db
        .prepare(
          `SELECT json_extract(record_json,'$.target') AS target FROM cycle_records
           WHERE json_type(record_json,'$.target') IS NOT NULL ORDER BY at_ns DESC, rowid DESC LIMIT 1`,
        )
        .get() as { target: string | null } | undefined;
      if (!row) return null;
      let value: unknown;
      try {
        value = JSON.parse(String(row.target));
      } catch {
        throw new ExecutionStoreError('state');
      }
      const target = parseTarget(value);
      if (!target) throw new ExecutionStoreError('state');
      return target;
    },
    exportRecords: () => ({
      schema: executionSchemaVersion,
      requests: db
        .prepare(
          'SELECT request_json,state,provider_order_id,updated_at FROM requests ORDER BY updated_at',
        )
        .all(),
      orderEvents: db
        .prepare('SELECT request_id,observed_at,order_json FROM order_events ORDER BY seq')
        .all(),
      cycles: db.prepare('SELECT cycle_id,at,record_json FROM cycle_records ORDER BY at').all(),
    }),
    expectedQuantity: (symbol) => (fills().get(symbol) ?? Decimal.zero()).toString(),
    setStopped: (input) => {
      transaction(() => {
        if (
          !/^[!-~]{1,128}$/.test(input.actor) ||
          input.reason.trim() === '' ||
          input.reason.length > 1024 ||
          parseInstant(input.at) === null
        )
          throw new ExecutionStoreError('owner-action');
        db.prepare('INSERT INTO owner_actions(action,actor,reason,at) VALUES(?,?,?,?)').run(
          input.stopped ? 'STOP' : 'RESUME',
          input.actor,
          input.reason,
          input.at,
        );
        db.prepare('UPDATE control SET stopped=?,updated_at=? WHERE id=1').run(
          input.stopped ? 1 : 0,
          input.at,
        );
      });
    },
    close: () => {
      db.close();
    },
  };
  return { store, db, transaction, fills };
}
