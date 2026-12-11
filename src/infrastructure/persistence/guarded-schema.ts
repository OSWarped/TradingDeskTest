import { constants, type DatabaseSync } from 'node:sqlite';
import { lstatSync, realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname } from 'node:path';

export type Cell = string | number | null;
export type Image = readonly Cell[];

// Column order is part of evidence version 1. The SQL and planner share this
// allowlist, while the journal is populated by triggers observing actual rows.
export const guardedTables = {
  observations: [
    'id identity symbol kind observed received payload eligibility eligibility_reason eligibility_policy_version',
    'id',
    'identity',
  ],
  latest: ['symbol kind observed payload uncertain', 'symbol kind', ''],
  gaps: [
    'id symbol kind started resumed reason latest_reason detected recovered_session recovery_boundary external_loss_unknown',
    'id',
    '',
  ],
  condition_state: ['symbol threshold side armed', 'symbol', ''],
  conditions: ['id trigger_id detected symbol direction', 'id', 'trigger_id'],
  sessions: ['id started ready ended reason', 'id', ''],
  observation_losses: [
    'id gap_id session_id symbol kind count first_observed last_observed first_received last_received reason detected',
    'id',
    '',
  ],
} as const;
export type GuardedTable = keyof typeof guardedTables;
export const tableNames = Object.keys(guardedTables) as GuardedTable[];
export const columns = (table: GuardedTable) => guardedTables[table][0].split(' ');
export const keys = (table: GuardedTable) => guardedTables[table][1].split(' ');
export const operations = ['INSERT', 'UPDATE', 'DELETE'] as const;
export type MutationOperation = (typeof operations)[number];

export function rowKey(table: GuardedTable, image: Image): Image {
  return keys(table).map((key) => image[columns(table).indexOf(key)] ?? null);
}

function alias(table: GuardedTable, prefix: string): string {
  if (table === 'gaps')
    return `CASE WHEN ${prefix}.resumed IS NULL THEN json_array(${prefix}.symbol,${prefix}.kind) END`;
  if (table === 'sessions') return `CASE WHEN ${prefix}.ended IS NULL THEN 'active' END`;
  const field = guardedTables[table][2];
  return field ? `${prefix}.${field}` : 'NULL';
}

function rowJson(fields: readonly string[], prefix: string): string {
  return `json_array(${fields.map((field) => `${prefix}.${field}`).join(',')})`;
}

function boundedRow(table: GuardedTable, prefix: string): string {
  const bytes = columns(table).map(
    (field) => `coalesce(length(CAST(${prefix}.${field} AS BLOB)),0)`,
  );
  return `${bytes.map((value) => `${value}<=8192`).join(' AND ')} AND (${bytes.join('+')})<=16384`;
}

function triggers(table: GuardedTable, operation: MutationOperation) {
  const suffix = `${table}_${operation.toLowerCase()}`;
  const prior = operation === 'INSERT' ? 'NULL' : rowJson(columns(table), 'OLD');
  const result = operation === 'DELETE' ? 'NULL' : rowJson(columns(table), 'NEW');
  const key = rowJson(keys(table), operation === 'DELETE' ? 'OLD' : 'NEW');
  const immutableKey = operation === 'UPDATE' ? `AND row_key = ${rowJson(keys(table), 'OLD')}` : '';
  const eligibility =
    table === 'observations' && operation === 'UPDATE'
      ? 'AND OLD.eligibility IS NEW.eligibility AND OLD.eligibility_reason IS NEW.eligibility_reason AND OLD.eligibility_policy_version IS NEW.eligibility_policy_version'
      : '';
  return `
    CREATE TRIGGER check_${suffix} BEFORE ${operation} ON ${table} BEGIN
      SELECT CASE WHEN NOT (${operation === 'INSERT' ? '1' : boundedRow(table, 'OLD')}
        AND ${operation === 'DELETE' ? '1' : boundedRow(table, 'NEW')})
        THEN RAISE(ABORT,'GUARD_ROW_BOUND_REJECTED') END;
      SELECT CASE WHEN NOT EXISTS (
        SELECT 1 FROM guard_permit p JOIN guard_context c ON c.slot=p.slot
        WHERE p.slot=1 AND c.active=1 AND p.tx=c.tx AND p.batch=c.batch AND p.version=c.version
          AND p.table_name='${table}' AND p.op='${operation}'
          AND p.row_key=${key} ${immutableKey} ${eligibility}
          AND p.prior_image IS ${prior} AND p.next_image IS ${result}
          AND p.ordinal=(SELECT coalesce(max(ordinal)+1,0) FROM guard_journal)
          AND p.ordinal<c.effects
      ) THEN RAISE(ABORT,'GUARD_PERMIT_REJECTED') END;
    END;
    CREATE TRIGGER record_${suffix} AFTER ${operation} ON ${table} BEGIN
      INSERT INTO guard_journal SELECT ordinal, tx, version, table_name, op, key_hash, prior_hash, next_hash
        FROM guard_permit WHERE slot=1;
      ${
        operation === 'DELETE'
          ? `
        DELETE FROM guard_catalog WHERE table_name='${table}' AND row_key=${key};
      `
          : `
        INSERT INTO guard_catalog(table_name,row_key,lookup_key,digest)
        SELECT '${table}',${key},${alias(table, 'NEW')},next_hash FROM guard_permit WHERE slot=1
        ON CONFLICT(table_name,row_key) DO UPDATE SET lookup_key=excluded.lookup_key,digest=excluded.digest;
      `
      }
      DELETE FROM guard_permit WHERE slot=1;
    END;`;
}

export const guardedVersion = 1;
export const maxEffects = 864;
export const guardedSchema = `
  CREATE TABLE observations(id TEXT PRIMARY KEY,identity TEXT NOT NULL UNIQUE,symbol TEXT NOT NULL,kind TEXT NOT NULL CHECK(kind IN ('quote','trade')),
    observed TEXT NOT NULL,received TEXT NOT NULL,payload TEXT NOT NULL,eligibility TEXT NOT NULL CHECK(eligibility IN ('STATE_ELIGIBLE','HISTORY_ONLY')),
    eligibility_reason TEXT NOT NULL,eligibility_policy_version INTEGER NOT NULL CHECK(eligibility_policy_version=1)) STRICT;
  CREATE INDEX guard_retention ON observations(received,id);
  CREATE TABLE latest(symbol TEXT NOT NULL,kind TEXT NOT NULL,observed TEXT NOT NULL,payload TEXT NOT NULL,uncertain INTEGER NOT NULL,PRIMARY KEY(symbol,kind)) STRICT;
  CREATE TABLE gaps(id INTEGER PRIMARY KEY,symbol TEXT NOT NULL,kind TEXT NOT NULL,started TEXT NOT NULL,resumed TEXT,reason TEXT NOT NULL,latest_reason TEXT NOT NULL,
    detected TEXT,recovered_session TEXT,recovery_boundary TEXT,external_loss_unknown INTEGER NOT NULL) STRICT;
  CREATE UNIQUE INDEX guard_active_gap ON gaps(symbol,kind) WHERE resumed IS NULL;
  CREATE TABLE condition_state(symbol TEXT PRIMARY KEY,threshold TEXT NOT NULL,side INTEGER NOT NULL,armed INTEGER NOT NULL) STRICT;
  CREATE TABLE conditions(id TEXT PRIMARY KEY,trigger_id TEXT UNIQUE NOT NULL REFERENCES observations(id),detected TEXT NOT NULL,symbol TEXT NOT NULL,direction TEXT NOT NULL) STRICT;
  CREATE TABLE sessions(id TEXT PRIMARY KEY,started TEXT NOT NULL,ready TEXT,ended TEXT,reason TEXT) STRICT;
  CREATE UNIQUE INDEX guard_active_session ON sessions((1)) WHERE ended IS NULL;
  CREATE TABLE observation_losses(id INTEGER PRIMARY KEY,gap_id INTEGER NOT NULL REFERENCES gaps(id),session_id TEXT NOT NULL,symbol TEXT NOT NULL,kind TEXT NOT NULL,count INTEGER NOT NULL CHECK(count>0),
    first_observed TEXT NOT NULL,last_observed TEXT NOT NULL,first_received TEXT NOT NULL,last_received TEXT NOT NULL,reason TEXT NOT NULL,detected TEXT NOT NULL) STRICT;
  CREATE INDEX guard_loss_gap ON observation_losses(gap_id);
  CREATE TABLE guard_catalog(table_name TEXT NOT NULL,row_key TEXT NOT NULL,lookup_key TEXT,digest BLOB NOT NULL CHECK(length(digest)=32), PRIMARY KEY(table_name,row_key)) STRICT, WITHOUT ROWID;
  CREATE UNIQUE INDEX guard_lookup ON guard_catalog(table_name,lookup_key) WHERE lookup_key IS NOT NULL;
  CREATE TABLE guard_context(slot INTEGER PRIMARY KEY CHECK(slot=1),tx TEXT UNIQUE NOT NULL CHECK(length(tx)=36),batch TEXT NOT NULL CHECK(length(batch)=36),
    version INTEGER NOT NULL CHECK(version=1),seal BLOB NOT NULL CHECK(length(seal)=32),effects INTEGER NOT NULL CHECK(effects BETWEEN 0 AND 864),
    active INTEGER NOT NULL CHECK(active IN (0,1))) STRICT;
  CREATE TABLE guard_permit(slot INTEGER PRIMARY KEY CHECK(slot=1),tx TEXT NOT NULL,batch TEXT NOT NULL,version INTEGER NOT NULL,ordinal INTEGER NOT NULL CHECK(ordinal BETWEEN 0 AND 863),
    table_name TEXT NOT NULL,op TEXT NOT NULL,row_key TEXT NOT NULL CHECK(length(CAST(row_key AS BLOB))<=512),
    prior_image TEXT,next_image TEXT,
    key_hash BLOB NOT NULL CHECK(length(key_hash)=32),prior_hash BLOB CHECK(length(prior_hash)=32),next_hash BLOB CHECK(length(next_hash)=32),
    CHECK(coalesce(length(CAST(prior_image AS BLOB)),0)+coalesce(length(CAST(next_image AS BLOB)),0)<=32768)) STRICT;
  CREATE TABLE guard_journal(ordinal INTEGER PRIMARY KEY CHECK(ordinal BETWEEN 0 AND 863),tx TEXT NOT NULL REFERENCES guard_context(tx),version INTEGER NOT NULL CHECK(version=1),table_name TEXT NOT NULL,op TEXT NOT NULL,
    key_hash BLOB NOT NULL CHECK(length(key_hash)=32),prior_hash BLOB CHECK(length(prior_hash)=32),next_hash BLOB CHECK(length(next_hash)=32)) STRICT;
  ${tableNames.flatMap((table) => operations.map((operation) => triggers(table, operation))).join('\n')}
  PRAGMA application_id=1413760819;
  PRAGMA user_version=1;`;

export function installGuardedSchema(
  db: DatabaseSync,
  ownedExtension?: string,
  verifiedLocation?: string,
  journal: 'delete' | 'wal' = 'delete',
): void {
  const location = db.location();
  if (location !== null) {
    const candidate = verifiedLocation ?? location;
    const parent = dirname(candidate);
    const file = lstatSync(candidate, { bigint: true });
    const opened = lstatSync(location, { bigint: true });
    const expectedName =
      ownedExtension === undefined ? 'guarded-fixture.db' : 'market-monitor.qualification.db';
    const expectedDirectory =
      ownedExtension === undefined
        ? /^td-w03b-[a-zA-Z0-9]{6}$/
        : /^td-w01-w03[cd][a-zA-Z0-9]{6,44}$/;
    if (
      basename(candidate) !== expectedName ||
      !expectedDirectory.test(basename(parent)) ||
      realpathSync.native(candidate).toLowerCase() !== candidate.toLowerCase() ||
      dirname(parent).toLowerCase() !== realpathSync.native(tmpdir()).toLowerCase() ||
      !file.isFile() ||
      file.nlink !== 1n ||
      file.dev !== opened.dev ||
      file.ino !== opened.ino
    )
      throw new Error('GUARDED_SCHEMA_REJECTED');
  }
  if (
    db.prepare('PRAGMA journal_mode').get()?.journal_mode !==
      (location === null ? 'memory' : journal) ||
    db.prepare('PRAGMA user_version').get()?.user_version !== 0 ||
    db.prepare('SELECT 1 FROM sqlite_schema LIMIT 1').get()
  )
    throw new Error('GUARDED_SCHEMA_REJECTED');
  db.exec(
    'PRAGMA trusted_schema=OFF; PRAGMA recursive_triggers=ON; PRAGMA foreign_keys=ON; PRAGMA synchronous=FULL',
  );
  db.enableDefensive(true);
  db.exec('BEGIN');
  try {
    db.exec(guardedSchema);
    if (ownedExtension !== undefined) db.exec(ownedExtension);
    if (
      db.prepare('PRAGMA foreign_keys').get()?.foreign_keys !== 1 ||
      db.prepare('PRAGMA synchronous').get()?.synchronous !== 2 ||
      db.prepare('PRAGMA trusted_schema').get()?.trusted_schema !== 0 ||
      db.prepare('PRAGMA recursive_triggers').get()?.recursive_triggers !== 1 ||
      db.prepare("SELECT quick_check='ok' AS ok FROM pragma_quick_check LIMIT 1").get()?.ok !== 1 ||
      db.prepare('SELECT NOT EXISTS(SELECT 1 FROM pragma_foreign_key_check) AS ok').get()?.ok !== 1
    )
      throw new Error('GUARDED_SCHEMA_REJECTED');
    db.exec('COMMIT');
  } catch {
    if (db.isTransaction) db.exec('ROLLBACK');
    throw new Error('GUARDED_SCHEMA_REJECTED');
  }
}

// Connection-private installation. The only non-trigger journal write allowed
// is bounded deletion at the next isolated fixture transaction.
export function protectGuardedSchema(db: DatabaseSync): void {
  const recording = new Set(
    tableNames.flatMap((table) => operations.map((op) => `record_${table}_${op.toLowerCase()}`)),
  );
  db.setAuthorizer((code, table, _column, _database, source) => {
    switch (code) {
      case constants.SQLITE_SELECT:
      case constants.SQLITE_READ:
      case constants.SQLITE_TRANSACTION:
      case constants.SQLITE_FUNCTION:
        return constants.SQLITE_OK;
      case constants.SQLITE_PRAGMA:
        return table === 'page_count' && _column === null
          ? constants.SQLITE_OK
          : constants.SQLITE_DENY;
      case constants.SQLITE_INSERT:
      case constants.SQLITE_UPDATE:
      case constants.SQLITE_DELETE:
        if (
          table === 'guard_catalog' ||
          (table === 'guard_journal' && code !== constants.SQLITE_DELETE)
        )
          return source && recording.has(source) ? constants.SQLITE_OK : constants.SQLITE_DENY;
        return constants.SQLITE_OK;
      default:
        return constants.SQLITE_DENY;
    }
  });
}
