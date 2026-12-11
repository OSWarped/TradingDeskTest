import { randomUUID } from 'node:crypto';
import { mkdirSync, realpathSync, statSync } from 'node:fs';
import { createRequire } from 'node:module';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type { MonitorConfig } from '../config/monitor-config.js';
import type {
  MarketObservation,
  MonitorStore,
  ObservationLoss,
} from '../core/contracts/market-stream.js';
import { evaluateCrossing } from '../core/domain/price-crossing.js';
import { compareUtcTimestamps, addUtcSeconds } from '../core/domain/utc-timestamp.js';
import { alpacaTestFeed, alpacaTestSymbol } from '../core/contracts/stream-sources.js';
import {
  assertRetentionSchema,
  prepareChronologicalPruning,
  receiptRetentionSchema,
} from './monitor-retention.js';
import { CapacityConflict, sqliteOperations } from './sqlite-transaction.js';
import { assertLegacySqlitePath, qualificationDatabaseLeaf } from './legacy-sqlite-path.js';
import { assertWalRuntime } from './wal-runtime.js';
import {
  boundedInteger,
  boundedText,
  fieldBytes,
  parseDocument,
  makeDispatchIntent,
  receiptSchemaSql,
  receiptStatements,
  type DispatchIntent,
  type BatchEffect,
  upgradeReceiptSchemaSql,
  evidenceHash,
} from './wal-receipts.js';

const schema = `
  CREATE TABLE observations (
    id TEXT PRIMARY KEY, identity TEXT NOT NULL UNIQUE, symbol TEXT NOT NULL, kind TEXT NOT NULL,
    observed TEXT NOT NULL, received TEXT NOT NULL, payload TEXT NOT NULL
  ) STRICT;
  CREATE INDEX observation_retention ON observations(received);
  CREATE TABLE latest (
    symbol TEXT NOT NULL, kind TEXT NOT NULL, observed TEXT NOT NULL, payload TEXT NOT NULL,
    uncertain INTEGER NOT NULL, PRIMARY KEY(symbol, kind)
  ) STRICT;
  CREATE TABLE sessions (id TEXT PRIMARY KEY, started TEXT NOT NULL, ready TEXT, ended TEXT, reason TEXT) STRICT;
  CREATE TABLE gaps (
    id INTEGER PRIMARY KEY, symbol TEXT NOT NULL, kind TEXT NOT NULL, started TEXT NOT NULL,
    resumed TEXT, reason TEXT NOT NULL, latest_reason TEXT NOT NULL
  ) STRICT;
  CREATE UNIQUE INDEX one_active_gap ON gaps(symbol, kind) WHERE resumed IS NULL;
  CREATE TABLE condition_state (
    symbol TEXT PRIMARY KEY, threshold TEXT NOT NULL, side INTEGER NOT NULL, armed INTEGER NOT NULL
  ) STRICT;
  CREATE TABLE conditions (
    id TEXT PRIMARY KEY, trigger_id TEXT NOT NULL UNIQUE REFERENCES observations(id),
    detected TEXT NOT NULL, symbol TEXT NOT NULL, direction TEXT NOT NULL
  ) STRICT;
  PRAGMA user_version=1;
`;

const recoveryMigration = `
  ALTER TABLE gaps ADD COLUMN detected TEXT;
  ALTER TABLE gaps ADD COLUMN recovered_session TEXT;
  ALTER TABLE gaps ADD COLUMN recovery_boundary TEXT;
  ALTER TABLE gaps ADD COLUMN external_loss_unknown INTEGER NOT NULL DEFAULT 1;
  CREATE TABLE observation_losses (
    id INTEGER PRIMARY KEY, gap_id INTEGER NOT NULL REFERENCES gaps(id),
    session_id TEXT NOT NULL, symbol TEXT NOT NULL, kind TEXT NOT NULL,
    count INTEGER NOT NULL CHECK(count > 0), first_observed TEXT NOT NULL, last_observed TEXT NOT NULL,
    first_received TEXT NOT NULL, last_received TEXT NOT NULL, reason TEXT NOT NULL,
    detected TEXT NOT NULL
  ) STRICT;
  CREATE INDEX loss_gap ON observation_losses(gap_id);
  PRAGMA user_version=2;
`;

const eligibleReasons = ['CURRENT_SESSION_ELIGIBLE', 'RECOVERY_ELIGIBLE'] as const;
const historyReasons = [
  'SESSION_NOT_CURRENT',
  'SESSION_NOT_READY',
  'RECEIPT_BEFORE_SESSION_READY',
  'RECOVERY_BOUNDARY_UNKNOWN',
  'OBSERVATION_NOT_AFTER_RECOVERY_BOUNDARY',
  'RECEIPT_NOT_AFTER_RECOVERY_BOUNDARY',
] as const;
const policyVersion = 1;
type Eligibility =
  | {
      classification: 'STATE_ELIGIBLE';
      reason: (typeof eligibleReasons)[number];
      boundary: string | null;
    }
  | { classification: 'HISTORY_ONLY'; reason: (typeof historyReasons)[number] };
const sqlStrings = (values: readonly string[]) => values.map((value) => `'${value}'`).join(',');

const eligibilityMigration = `
  ALTER TABLE observations ADD COLUMN eligibility TEXT NOT NULL DEFAULT 'UNKNOWN'
    CHECK(eligibility IN ('STATE_ELIGIBLE','HISTORY_ONLY','UNKNOWN'));
  ALTER TABLE observations ADD COLUMN eligibility_reason TEXT NOT NULL DEFAULT 'LEGACY_UNKNOWN';
  ALTER TABLE observations ADD COLUMN eligibility_policy_version INTEGER
    CHECK (
      (eligibility='UNKNOWN' AND eligibility_reason='LEGACY_UNKNOWN' AND eligibility_policy_version IS NULL)
      OR (eligibility='STATE_ELIGIBLE' AND eligibility_reason IN (${sqlStrings(eligibleReasons)}) AND eligibility_policy_version IS 1)
      OR (eligibility='HISTORY_ONLY' AND eligibility_reason IN (${sqlStrings(historyReasons)}) AND eligibility_policy_version IS 1)
    );
  CREATE TRIGGER observation_eligibility_required BEFORE INSERT ON observations
    WHEN NEW.eligibility='UNKNOWN'
    BEGIN SELECT RAISE(ABORT,'New observations require eligibility provenance'); END;
  CREATE TRIGGER observation_eligibility_immutable
    BEFORE UPDATE OF eligibility,eligibility_reason,eligibility_policy_version ON observations
    BEGIN SELECT RAISE(ABORT,'Observation eligibility provenance is immutable'); END;
  PRAGMA user_version=3;
`;

// All inputs are normalized UTC. Pad local millisecond timestamps before exact comparisons.
const instant = (value: string) =>
  value.slice(0, 19) + '.' + (/\.(\d+)/.exec(value)?.[1] ?? '').padEnd(9, '0') + 'Z';
const guardSeconds = 60;
function startupCheckPassed(db: DatabaseSync, sql: string): boolean {
  try {
    return db.prepare(sql).get()?.ok === 1;
  } catch {
    // A failed query is not verification. Keep raw SQLite diagnostics internal.
    return false;
  }
}

function recoveryBoundary(ready: string, detected: string) {
  const start = compareUtcTimestamps(ready, detected) >= 0 ? ready : detected;
  return instant(addUtcSeconds(start, guardSeconds));
}

export function openMonitorStore(
  config: MonitorConfig,
  path = config.MARKET_DB_PATH,
  now = () => new Date().toISOString(),
): MonitorStore {
  return openStore(config, path, now, 'market');
}

export async function withSyntheticMonitorStore<T>(
  config: MonitorConfig,
  run: (open: () => MonitorStore) => Promise<T>,
) {
  const dir = await mkdtemp(join(tmpdir(), 'tradingdesk-synthetic-stream-'));
  const path = join(dir, 'synthetic.db');
  const syntheticConfig = { ...config, symbols: [alpacaTestSymbol], condition: null };
  try {
    const result = await run(() =>
      openStore(syntheticConfig, path, () => new Date().toISOString(), 'synthetic'),
    );
    const reader = new DatabaseSync(path, { readOnly: true, allowExtension: false });
    try {
      const eligibilityCounts = reader
        .prepare(
          'SELECT eligibility, count(*) AS count FROM observations GROUP BY eligibility ORDER BY eligibility',
        )
        .all();
      const channelCounts = reader
        .prepare(
          "SELECT count(*) FILTER (WHERE kind='quote') AS quotes, count(*) FILTER (WHERE kind='trade') AS trades FROM observations",
        )
        .get();
      return { result, eligibilityCounts, channelCounts };
    } finally {
      reader.close();
    }
  } finally {
    await rm(dir, { recursive: true });
  }
}

function openStore(
  config: MonitorConfig,
  path: string,
  now: () => string,
  mode: 'market' | 'synthetic' | 'receipt_fixture',
  recoveringFixture = false,
  binding?: { token: string; recover: boolean },
) {
  if (path !== ':memory:') {
    assertLegacySqlitePath(path, binding !== undefined);
    mkdirSync(dirname(path), { recursive: true });
  }
  const db = new DatabaseSync(path, { enableForeignKeyConstraints: true, allowExtension: false });
  const pragma = (name: string) => Object.values(db.prepare(`PRAGMA ${name}`).get() ?? {})[0];
  const capacity = () => {
    const pageSize = Number(pragma('page_size'));
    const pageCount = Number(pragma('page_count'));
    const maxPageCount = Number(pragma('max_page_count'));
    const freelistCount = Number(pragma('freelist_count'));
    const usedPages = pageCount - freelistCount;
    const reserve = Math.ceil(maxPageCount / 16);
    const capacityState =
      usedPages >= maxPageCount - reserve
        ? 'critical'
        : usedPages >= Math.floor(maxPageCount * 0.8)
          ? 'warning'
          : 'normal';
    return { pageSize, pageCount, maxPageCount, freelistCount, usedPages, reserve, capacityState };
  };
  const run = sqliteOperations(db, () => ({
    ...capacity(),
    journalMode: String(pragma('journal_mode')),
    busyTimeoutMs: Number(pragma('busy_timeout')),
  }));
  const transaction = <T>(operation: string, work: () => T, batchSize = 0): T =>
    run(operation, batchSize, true, work);
  try {
    db.exec('PRAGMA busy_timeout=50; PRAGMA synchronous=FULL');
    if (path !== ':memory:' && pragma('journal_mode') !== 'delete')
      throw new Error('LEGACY_DATABASE_PROFILE_UNSUPPORTED');
    const pageSize = Number(db.prepare('PRAGMA page_size').get()?.page_size);
    const pageLimit = Math.floor((config.MARKET_DB_MAX_MIB * 1024 * 1024) / pageSize);
    const pageCount = Number(db.prepare('PRAGMA page_count').get()?.page_count);
    if (pageCount >= pageLimit) throw new Error('Monitoring storage limit reached');
    db.exec(`PRAGMA max_page_count=${String(pageLimit)}`);
    const version = db.prepare('PRAGMA user_version').get()?.user_version;
    if (
      binding?.recover &&
      ((version !== 5 && version !== 6) ||
        db
          .prepare(
            `SELECT ${boundedText('token', 64)} AS token FROM receipt_fixture_identity WHERE slot=1`,
          )
          .get()?.token !== binding.token)
    )
      throw new Error('RECEIPT_FIXTURE_IDENTITY_MISMATCH');
    if (version === 0) {
      if (db.prepare("SELECT 1 FROM sqlite_schema WHERE name NOT LIKE 'sqlite_%' LIMIT 1").get()) {
        throw new Error('Unrecognized monitoring database');
      }
      transaction('migration', () => {
        db.exec(schema);
        db.exec(recoveryMigration);
        db.exec(eligibilityMigration);
      });
    } else if (version === 1) {
      transaction('migration', () => {
        db.exec(recoveryMigration);
        db.exec(eligibilityMigration);
      });
    } else if (version === 2) {
      transaction('migration', () => {
        db.exec(eligibilityMigration);
      });
    } else if (
      version !== 3 &&
      !(mode === 'receipt_fixture' && (version === 4 || version === 5 || version === 6))
    )
      throw new Error('Unsupported monitoring schema version');
    if (mode === 'receipt_fixture' && version !== 5 && version !== 6)
      transaction('receipt_migration', () => {
        db.exec(version === 4 ? upgradeReceiptSchemaSql : receiptSchemaSql);
        if (binding)
          db.prepare('INSERT INTO receipt_fixture_identity VALUES(1,?)').run(binding.token);
      });
    // SQLite emits 'ok' only when there are no failures. Project the predicate
    // in SQLite so even the first failure cannot export diagnostic text.
    if (
      !startupCheckPassed(db, "SELECT quick_check = 'ok' AS ok FROM pragma_quick_check LIMIT 1")
    ) {
      throw new Error('Monitoring database integrity check failed');
    }
    if (
      recoveringFixture &&
      (!startupCheckPassed(
        db,
        "SELECT integrity_check = 'ok' AS ok FROM pragma_integrity_check LIMIT 1",
      ) ||
        !startupCheckPassed(db, 'SELECT NOT EXISTS (SELECT 1 FROM pragma_foreign_key_check) AS ok'))
    )
      throw new Error('Receipt recovery integrity validation failed');
    if (mode === 'receipt_fixture' && version !== 6)
      transaction('receipt_retention_migration', () => {
        db.exec(receiptRetentionSchema);
      });
    if (mode === 'receipt_fixture') assertRetentionSchema(db);
  } catch (error) {
    db.close();
    throw error;
  }

  db.function('utc_compare', { deterministic: true }, (left, right) => {
    if (typeof left !== 'string' || typeof right !== 'string')
      throw new Error('Invalid UTC comparison operands');
    return compareUtcTimestamps(left, right);
  });
  const mark = (
    symbols: readonly string[],
    reason: string,
    at: string,
    kind?: 'quote' | 'trade',
    losses: readonly ObservationLoss[] = [],
    estimatedStart = at,
  ) => {
    at = instant(at);
    estimatedStart = instant(estimatedStart);
    const gap =
      db.prepare(`INSERT INTO gaps(symbol,kind,started,reason,latest_reason,detected) VALUES(?,?,?,?,?,?)
      ON CONFLICT(symbol,kind) WHERE resumed IS NULL DO UPDATE SET
        started=CASE WHEN utc_compare(gaps.started,excluded.started)<=0 THEN gaps.started ELSE excluded.started END,
        detected=CASE WHEN gaps.detected IS NULL OR utc_compare(gaps.detected,excluded.detected)<0
          THEN excluded.detected ELSE gaps.detected END,latest_reason=excluded.latest_reason
      RETURNING id`);
    const writeLoss = db.prepare(`INSERT INTO observation_losses(
      gap_id,session_id,symbol,kind,count,first_observed,last_observed,first_received,last_received,reason,detected
    ) VALUES(?,?,?,?,?,?,?,?,?,?,?)`);
    const markChannel = (symbol: string, channel: 'quote' | 'trade', start: string) => {
      db.prepare('UPDATE latest SET uncertain=1 WHERE symbol=? AND kind=?').run(symbol, channel);
      if (channel === 'trade')
        db.prepare('UPDATE condition_state SET armed=0 WHERE symbol=?').run(symbol);
      return gap.get(symbol, channel, start, reason, reason, at)?.id;
    };
    for (const symbol of symbols) {
      for (const channel of kind ? [kind] : (['quote', 'trade'] as const)) {
        markChannel(symbol, channel, estimatedStart);
      }
    }
    for (const loss of losses) {
      const first = instant(loss.earliestReceivedAt);
      const gapId = markChannel(
        loss.symbol,
        loss.kind,
        compareUtcTimestamps(first, estimatedStart) < 0 ? first : estimatedStart,
      );
      if (typeof gapId !== 'number' && typeof gapId !== 'bigint')
        throw new Error('Missing observation gap');
      writeLoss.run(
        gapId,
        loss.sessionId,
        loss.symbol,
        loss.kind,
        loss.count,
        loss.earliestObservedAt,
        loss.latestObservedAt,
        loss.earliestReceivedAt,
        loss.latestReceivedAt,
        reason,
        at,
      );
    }
  };
  try {
    transaction('startup', () => {
      const startup = instant(now());
      const open = db
        .prepare(
          mode === 'receipt_fixture'
            ? `SELECT ${boundedText('started', 40)} AS started FROM (SELECT min(started) AS started FROM sessions WHERE ended IS NULL)`
            : 'SELECT min(started) AS started FROM sessions WHERE ended IS NULL',
        )
        .get()?.started;
      const ended = db
        .prepare("UPDATE sessions SET ended=?, reason='process_interruption' WHERE ended IS NULL")
        .run(startup);
      mark(
        config.symbols,
        ended.changes > 0 ? 'process_interruption' : 'startup',
        startup,
        undefined,
        [],
        typeof open === 'string' ? open : startup,
      );
      db.exec('UPDATE latest SET uncertain=1; UPDATE condition_state SET armed=0');
    });
  } catch (error) {
    db.close();
    throw error;
  }

  try {
    const insert = db.prepare(
      `INSERT INTO observations(id,identity,symbol,kind,observed,received,payload,eligibility,eligibility_reason,eligibility_policy_version)
       VALUES(?,?,?,?,?,?,?,?,?,?) ON CONFLICT(identity) DO NOTHING`,
    );
    const fixture = mode === 'receipt_fixture';
    const text = (column: string, bytes?: number) =>
      fixture ? `${boundedText(column, bytes)} AS ${column}` : column;
    const getLatest = db.prepare(
      `SELECT ${text('observed', 40)} FROM latest WHERE symbol=? AND kind=?`,
    );
    const setLatest = db.prepare(`INSERT INTO latest VALUES(?,?,?,?,0)
    ON CONFLICT(symbol,kind) DO UPDATE SET observed=excluded.observed,payload=excluded.payload,uncertain=0`);
    const resumeSql =
      'UPDATE gaps SET resumed=?,recovered_session=?,recovery_boundary=? WHERE symbol=? AND kind=? AND resumed IS NULL';
    const resume = db.prepare(resumeSql);
    const resumeWithEvidence =
      mode === 'receipt_fixture'
        ? db.prepare(
            resumeSql +
              ` RETURNING id,${text('symbol', 15)},${text('kind', 5)},
              ${text('resumed', 40)},${text('recovered_session', 512)},${text('recovery_boundary', 40)}`,
          )
        : undefined;
    const activeGap = db.prepare(
      `SELECT ${text('detected', 40)} FROM gaps WHERE symbol=? AND kind=? AND resumed IS NULL`,
    );
    const currentSession =
      db.prepare(`SELECT ${text('ready', 40)} FROM sessions WHERE id=? AND ended IS NULL
      AND NOT EXISTS (SELECT 1 FROM sessions AS other WHERE other.ended IS NULL AND other.id<>?)`);
    const classify = (event: MarketObservation): Eligibility => {
      const session = currentSession.get(event.sessionId, event.sessionId);
      if (!session) return { classification: 'HISTORY_ONLY', reason: 'SESSION_NOT_CURRENT' };
      if (typeof session.ready !== 'string')
        return { classification: 'HISTORY_ONLY', reason: 'SESSION_NOT_READY' };
      if (compareUtcTimestamps(event.receivedAt, session.ready) < 0)
        return { classification: 'HISTORY_ONLY', reason: 'RECEIPT_BEFORE_SESSION_READY' };
      const gap = activeGap.get(event.symbol, event.kind);
      if (!gap)
        return {
          classification: 'STATE_ELIGIBLE',
          reason: 'CURRENT_SESSION_ELIGIBLE',
          boundary: null,
        };
      if (typeof gap.detected !== 'string')
        return { classification: 'HISTORY_ONLY', reason: 'RECOVERY_BOUNDARY_UNKNOWN' };
      const boundary = recoveryBoundary(session.ready, gap.detected);
      if (compareUtcTimestamps(event.observedAt, boundary) <= 0)
        return {
          classification: 'HISTORY_ONLY',
          reason: 'OBSERVATION_NOT_AFTER_RECOVERY_BOUNDARY',
        };
      if (compareUtcTimestamps(event.receivedAt, boundary) <= 0)
        return { classification: 'HISTORY_ONLY', reason: 'RECEIPT_NOT_AFTER_RECOVERY_BOUNDARY' };
      return { classification: 'STATE_ELIGIBLE', reason: 'RECOVERY_ELIGIBLE', boundary };
    };
    const prior = db.prepare(
      `SELECT ${fixture ? boundedInteger('side') + ' AS side' : 'side'}
        FROM condition_state WHERE symbol=? AND threshold=? AND armed=1`,
    );
    const arm = db.prepare(
      'INSERT INTO condition_state VALUES(?,?,?,?) ON CONFLICT(symbol) DO UPDATE SET threshold=excluded.threshold,side=excluded.side,armed=excluded.armed',
    );
    const trigger = db.prepare('INSERT INTO conditions VALUES(?,?,?,?,?)');
    const ledger = mode === 'receipt_fixture' ? receiptStatements(db) : undefined;
    const chronologicalPrune = ledger ? prepareChronologicalPruning(db) : undefined;
    let retentionCursor = { cutoff: '', observations: '', gaps: '' };
    const persistBatch = (batch: readonly MarketObservation[], effects?: BatchEffect[]) => {
      if (!db.isTransaction) throw new Error('Monitoring write requires transaction');
      if (batch.length > config.MARKET_EVENT_BATCH_SIZE)
        throw new Error('Monitoring batch too large');
      const changes = effects ? db.prepare('SELECT total_changes() AS n') : undefined;
      const before = changes?.get()?.n;
      let expectedWrites = 0;
      const result = {
        accepted: 0,
        duplicates: 0,
        late: 0,
        historyOnly: 0,
        conditions: 0,
        quotes: 0,
        trades: 0,
        latestObservedAt: null as string | null,
      };
      for (const event of batch) {
        let gap: BatchEffect['gap'] = null;
        const capture = (disposition: BatchEffect['disposition']) => {
          if (!effects || !ledger) return;
          effects.push({ ...ledger.capture(event.identity), disposition, gap });
        };
        const synthetic =
          event.feed === alpacaTestFeed &&
          event.symbol === alpacaTestSymbol &&
          event.provider === 'alpaca';
        if (
          mode === 'synthetic'
            ? !synthetic
            : event.feed === alpacaTestFeed || event.symbol === alpacaTestSymbol
        )
          throw new Error('Observation source is not allowed in this database');
        const payload = JSON.stringify(event);
        const received = instant(event.receivedAt);
        const decision = classify(event);
        if (
          !insert.run(
            event.id,
            event.identity,
            event.symbol,
            event.kind,
            event.observedAt,
            event.receivedAt,
            payload,
            decision.classification,
            decision.reason,
            policyVersion,
          ).changes
        ) {
          result.duplicates++;
          capture('duplicate');
          continue;
        }
        result.accepted++;
        expectedWrites++;
        if (event.kind === 'quote') result.quotes++;
        else result.trades++;
        if (
          result.latestObservedAt === null ||
          compareUtcTimestamps(event.observedAt, result.latestObservedAt) > 0
        )
          result.latestObservedAt = event.observedAt;
        const previousRow = getLatest.get(event.symbol, event.kind);
        const previous = previousRow?.observed;
        if (fixture && previousRow && typeof previous !== 'string')
          throw new Error('RECEIPT_LATEST_UNAVAILABLE');
        if (typeof previous === 'string' && compareUtcTimestamps(previous, event.observedAt) >= 0) {
          result.late++;
          capture('late');
          continue;
        }
        if (decision.classification === 'HISTORY_ONLY') {
          result.historyOnly++;
          capture('history');
          continue;
        }
        setLatest.run(event.symbol, event.kind, event.observedAt, payload);
        expectedWrites++;
        if (decision.boundary) {
          expectedWrites++;
          if (resumeWithEvidence) {
            const row = resumeWithEvidence.get(
              received,
              event.sessionId,
              decision.boundary,
              event.symbol,
              event.kind,
            );
            if (typeof row?.id !== 'number') throw new Error('WAL_GAP_EFFECT_MISSING');
            gap = { id: row.id, hash: evidenceHash(row) };
          } else resume.run(received, event.sessionId, decision.boundary, event.symbol, event.kind);
        }
        if (event.kind !== 'trade' || config.condition?.symbol !== event.symbol) {
          capture('state');
          continue;
        }
        const threshold = config.condition.threshold;
        const side = prior.get(event.symbol, threshold)?.side;
        const evaluation = evaluateCrossing(
          typeof side === 'number' ? side : undefined,
          event.price,
          threshold,
        );
        arm.run(event.symbol, threshold, evaluation.side, evaluation.side === 0 ? 0 : 1);
        expectedWrites++;
        if (evaluation.crossing) {
          const id = randomUUID();
          trigger.run(id, event.id, event.receivedAt, event.symbol, evaluation.crossing);
          result.conditions++;
          expectedWrites++;
          capture('state');
        } else {
          capture('state');
        }
      }
      if (changes && (typeof before !== 'number' || changes.get()?.n !== before + expectedWrites))
        throw new Error('WAL_UNEXPECTED_WRITE_EFFECT');
      if (capacity().capacityState === 'critical') throw new CapacityConflict();
      return result;
    };
    const recoveredIntent = recoveringFixture ? ledger?.pending()?.intent : undefined;
    const store = {
      sessionStarted(session, at) {
        run('session_start', 0, false, () =>
          db.prepare('INSERT INTO sessions(id,started) VALUES(?,?)').run(session, instant(at)),
        );
      },
      sessionReady(session, at) {
        const normalized = instant(at);
        run('session_ready', 0, false, () =>
          db
            .prepare(
              'UPDATE sessions SET ready=? WHERE id=? AND ended IS NULL AND ready IS NULL AND utc_compare(started,?)<=0',
            )
            .run(normalized, session, normalized),
        );
      },
      sessionEnded(session, at, reason, losses) {
        transaction('session_end', () => {
          db.prepare('UPDATE sessions SET ended=?,reason=? WHERE id=?').run(at, reason, session);
          mark(config.symbols, reason, at, undefined, losses);
        });
      },
      invalidate(symbols, reason, at, kind, losses) {
        transaction('invalidate', () => {
          mark(symbols, reason, at, kind, losses);
        });
      },
      write(batch) {
        if (ledger) throw new Error('Receipt fixture requires a dispatch intent');
        return transaction('ingest', () => persistBatch(batch), batch.length);
      },
      prune(before, limit) {
        if (chronologicalPrune) {
          retentionCursor = transaction('prune', () => {
            if (ledger?.pending()) throw new Error('WAL_INTENT_UNRESOLVED');
            return chronologicalPrune(before, limit, retentionCursor);
          });
          return;
        }
        transaction('prune', () => {
          db.prepare(
            'DELETE FROM conditions WHERE id IN (SELECT id FROM conditions WHERE detected<? LIMIT ?)',
          ).run(before, limit);
          db.prepare(
            `DELETE FROM observations WHERE id IN (
          SELECT id FROM observations WHERE received<? AND NOT EXISTS
          (SELECT 1 FROM conditions WHERE trigger_id=observations.id) ORDER BY received LIMIT ?
        )`,
          ).run(before, limit);
          db.prepare(
            `DELETE FROM observation_losses WHERE id IN (
              SELECT l.id FROM observation_losses l JOIN gaps g ON l.gap_id=g.id WHERE g.resumed<? LIMIT ?
            )`,
          ).run(instant(before), limit);
          db.prepare(
            `DELETE FROM gaps WHERE id IN (SELECT id FROM gaps WHERE resumed<? AND NOT EXISTS
            (SELECT 1 FROM observation_losses WHERE gap_id=gaps.id) LIMIT ?)`,
          ).run(instant(before), limit);
          db.prepare(
            'DELETE FROM sessions WHERE id IN (SELECT id FROM sessions WHERE ended<? LIMIT ?)',
          ).run(before, limit);
        });
      },
      status(staleAfterMs, now) {
        return run('status', 0, false, () => {
          const receiptOutcome = ledger?.pending()?.outcome;
          const unresolved = receiptOutcome === 'AMBIGUOUS';
          const sessions = db
            .prepare(
              `SELECT ${text('id', 512)},${text('ready', 40)} FROM sessions WHERE ended IS NULL LIMIT 2`,
            )
            .all();
          const session = sessions.length === 1 ? sessions[0] : undefined;
          const active = db.prepare(
            `SELECT ${text('symbol', 15)},${text('kind', 5)},${text('started', 40)},${text('detected', 40)}
              FROM gaps WHERE resumed IS NULL AND symbol=? LIMIT 2`,
          );
          const statement = db.prepare(
            `SELECT ${text('symbol', 15)},${text('kind', 5)},${text('observed', 40)},
              ${fixture ? boundedInteger('uncertain') + ' AS uncertain' : 'uncertain'},${text('payload')}
              FROM latest WHERE symbol=? LIMIT 2`,
          );
          const latest = config.symbols.flatMap((symbol) =>
            statement.all(symbol).map((row) => {
              let payload: unknown;
              let unavailable = false;
              try {
                payload = fixture
                  ? parseDocument(row.payload, fieldBytes)
                  : (JSON.parse(String(row.payload)) as unknown);
                if (
                  fixture &&
                  ((row.kind !== 'quote' && row.kind !== 'trade') ||
                    (row.uncertain !== 0 && row.uncertain !== 1) ||
                    typeof row.observed !== 'string' ||
                    !Number.isFinite(Date.parse(row.observed)) ||
                    payload === null ||
                    typeof payload !== 'object' ||
                    Array.isArray(payload) ||
                    !('symbol' in payload) ||
                    payload.symbol !== symbol ||
                    !('kind' in payload) ||
                    payload.kind !== row.kind ||
                    !('observedAt' in payload) ||
                    payload.observedAt !== row.observed)
                )
                  throw new Error('RECEIPT_LATEST_UNAVAILABLE');
              } catch (error) {
                if (!fixture) throw error;
                payload = null;
                unavailable = true;
              }
              return {
                symbol: row.symbol,
                kind: row.kind,
                observed: row.observed,
                uncertain: unresolved || unavailable ? 1 : row.uncertain,
                payload,
                ...(unavailable ? { diagnostic: 'LATEST_UNAVAILABLE' } : {}),
                freshness:
                  unresolved || unavailable || row.uncertain
                    ? 'uncertain'
                    : compareUtcTimestamps(
                          String(row.observed),
                          new Date(now - staleAfterMs).toISOString(),
                        ) <= 0
                      ? 'stale'
                      : 'fresh',
              };
            }),
          );
          const storage = capacity();
          let journalBytes: number | undefined;
          try {
            journalBytes =
              path === ':memory:'
                ? 0
                : (statSync(`${path}-journal`, { throwIfNoEntry: false })?.size ?? 0);
          } catch {
            // A filesystem probe must not fail monitoring.
          }
          return {
            ...(receiptOutcome === undefined ? {} : { receiptOutcome }),
            latest,
            freshness: config.symbols.map((symbol) => ({
              symbol,
              quote:
                latest.find((row) => row.symbol === symbol && row.kind === 'quote')?.freshness ??
                'missing',
              trade:
                latest.find((row) => row.symbol === symbol && row.kind === 'trade')?.freshness ??
                'missing',
            })),
            observations: db.prepare('SELECT count(*) AS count FROM observations').get()?.count,
            activeGaps: db.prepare('SELECT count(*) AS count FROM gaps WHERE resumed IS NULL').get()
              ?.count,
            durableConditions: db.prepare('SELECT count(*) AS count FROM conditions').get()?.count,
            retainedKnownLoss: db
              .prepare('SELECT coalesce(sum(count),0) AS count FROM observation_losses')
              .get()?.count,
            historicalGaps: db
              .prepare('SELECT count(*) AS count FROM gaps WHERE resumed IS NOT NULL')
              .get()?.count,
            recovery: config.symbols.flatMap((symbol) =>
              active.all(symbol).map((row) => ({
                symbol,
                channel: row.kind,
                estimatedStart: row.started,
                detectedAt: row.detected,
                session: session?.id ?? null,
                eligibleAfter:
                  typeof session?.ready === 'string' && typeof row.detected === 'string'
                    ? recoveryBoundary(session.ready, row.detected)
                    : null,
                externalLossUnknown: true,
              })),
            ),
            databaseBytes: storage.pageCount * storage.pageSize,
            storage: { ...storage, journalBytes },
          };
        });
      },
      close() {
        db.close();
      },
    } satisfies MonitorStore;
    return {
      ...store,
      receiptFixture: ledger && {
        activate() {
          const generation = randomUUID();
          transaction('receipt_activate', () => {
            ledger.activate(generation);
          });
          return generation;
        },
        reserve(generation: string, sequence: number, batch: readonly MarketObservation[]) {
          const intent = makeDispatchIntent(generation, sequence, batch);
          transaction(
            'dispatch_intent',
            () => {
              ledger.reserve(intent);
              if (capacity().capacityState === 'critical') throw new CapacityConflict();
            },
            batch.length,
          );
          return intent;
        },
        commit(generation: string, sequence: number, batch: readonly MarketObservation[]) {
          const intent = makeDispatchIntent(generation, sequence, batch);
          const state = ledger.match(intent);
          if (state.receipt) return state.receipt;
          if (recoveringFixture && recoveredIntent) throw new Error('WAL_RECOVERY_REQUIRED');
          if (state.outcome !== 'NOT_COMMITTED') throw new Error('WAL_EXECUTION_FENCED');
          transaction('execution_fence', () => {
            ledger.beginExecution(intent);
          });
          return transaction(
            'batch_receipt',
            () => {
              const effects: BatchEffect[] = [];
              const receipt = persistBatch(batch, effects);
              ledger.record(intent, receipt, effects);
              if (capacity().capacityState === 'critical') throw new CapacityConflict();
              return receipt;
            },
            batch.length,
          );
        },
        pending: ledger.pending,
        settle(intent: DispatchIntent) {
          transaction(
            'receipt_settlement',
            () => {
              const state = ledger.match(intent);
              if (state.outcome === 'AMBIGUOUS') throw new Error('WAL_RECOVERY_REQUIRED');
              if (state.outcome === 'NOT_COMMITTED') {
                if (!recoveredIntent) throw new Error('WAL_RECOVERY_REQUIRED');
                if (
                  recoveredIntent.run !== intent.run ||
                  recoveredIntent.sequence !== intent.sequence
                )
                  throw new Error('WAL_RECOVERY_REQUIRED');
                mark(config.symbols, 'storage_failure', now(), undefined, state.intent.losses);
              }
              ledger.settle(intent);
            },
            intent.count,
          );
        },
      },
    };
  } catch (error) {
    db.close();
    throw error;
  }
}

// The receipt integration remains confined to disposable databases in DELETE mode.
export async function withReceiptMonitorFixture<T>(
  config: MonitorConfig,
  exercise: (fixture: {
    readonly path: string;
    reopen: () => ReturnType<typeof openStore>;
  }) => Promise<T> | T,
  now = () => new Date().toISOString(),
) {
  const dir = await mkdtemp(join(tmpdir(), 'tradingdesk-receipt-'));
  const path = join(dir, 'fixture.db');
  let store: ReturnType<typeof openStore> | undefined;
  let opened = false;
  try {
    return await exercise({
      path,
      reopen() {
        store?.close();
        store = undefined;
        store = openStore(config, path, now, 'receipt_fixture', opened);
        opened = true;
        return store;
      },
    });
  } finally {
    store?.close();
    await rm(dir, { recursive: true });
  }
}

// Cooperative ownership is held by the native adapter until this process exits.
export function openOwnedReceiptQualification(
  config: MonitorConfig,
  directory: string,
  token: string,
  nativeAddon: string,
  recover: boolean,
  now = () => new Date().toISOString(),
) {
  assertWalRuntime();
  const canonical = realpathSync.native(directory);
  if (
    dirname(canonical).toLowerCase() !== realpathSync.native(tmpdir()).toLowerCase() ||
    !/^tradingdesk-receipt-owned-[a-zA-Z0-9-]+$/.test(basename(canonical)) ||
    !/^[a-f0-9]{64}$/.test(token)
  )
    throw new Error('RECEIPT_FIXTURE_NAMESPACE_REQUIRED');
  const path = join(canonical, qualificationDatabaseLeaf);
  if (Boolean(statSync(path, { throwIfNoEntry: false })) !== recover)
    throw new Error('RECEIPT_FIXTURE_EXISTENCE_MISMATCH');
  const addon = createRequire(import.meta.url)(nativeAddon) as {
    acquire(directory: string): unknown;
  };
  addon.acquire(canonical);
  const store = openStore(config, path, now, 'receipt_fixture', recover, { token, recover });
  if (!recover) return store;
  return {
    status: store.status.bind(store),
    close: store.close.bind(store),
    receiptFixture: {
      pending: store.receiptFixture?.pending,
      settle: store.receiptFixture?.settle.bind(store.receiptFixture),
    },
  };
}
