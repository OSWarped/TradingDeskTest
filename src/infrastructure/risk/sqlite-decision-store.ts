import { lstatSync, mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { Decimal } from '../../core/money/decimal.js';
import { isRiskReasonCode } from '../../core/domain/risk-reasons.js';
import { digest, sha256Hex } from '../../core/risk/canonical.js';
import { nanosPerSecond, parseInstant } from '../../core/risk/instant.js';
import type {
  DecisionAttribution,
  DecisionRecord,
  RiskDecisionStore,
  RiskOwnerControl,
  RiskState,
  RiskStateEffects,
  StoredDecision,
} from '../../core/risk/contracts.js';

/**
 * Risk decision store (ADR 0016): a separate SQLite database in rollback-journal
 * DELETE mode with synchronous=FULL. It is unrelated to the monitor database and
 * to the paused ADR 0010 WAL track. Decisions are append-only; deletes are
 * permitted by trigger only below the recorded retention horizon.
 */

export const decisionSchemaVersion = 'm04-risk-decisions-v2';
const pruneBatch = 500;
/** Busy timeout of the owner-control port (M04-R1 selection L1). The service port never waits. */
export const ownerBusyTimeoutMs = 2000;
const maxApprovalsRead = 10_000;

export class RiskStoreError extends Error {
  public constructor(readonly category: string) {
    super(`Risk decision store failure: ${category}`);
    this.name = 'RiskStoreError';
  }
}

export interface DecisionStoreOptions {
  readonly path: string;
  readonly maxBytes: number;
  readonly retentionDays: number;
  /** SQLite busy timeout in milliseconds. Defaults to 0 (contention fails at once). */
  readonly busyTimeoutMs?: number;
}

const schema = `
CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT NOT NULL) WITHOUT ROWID;
CREATE TABLE IF NOT EXISTS risk_state (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  armed INTEGER NOT NULL CHECK (armed IN (0, 1)),
  peak_equity TEXT,
  kill_switch_latched INTEGER NOT NULL CHECK (kill_switch_latched IN (0, 1)),
  latched_at TEXT,
  latched_decision_id TEXT,
  updated_at TEXT
);
CREATE TABLE IF NOT EXISTS decisions (
  decision_id TEXT PRIMARY KEY,
  decided_at TEXT NOT NULL,
  decided_at_ns INTEGER NOT NULL,
  outcome TEXT NOT NULL CHECK (outcome IN ('APPROVED', 'REJECTED')),
  reasons TEXT NOT NULL,
  proposal_id TEXT,
  strategy_id TEXT,
  agent_id TEXT,
  initiating_event_id TEXT,
  correlation_id TEXT,
  symbol TEXT,
  side TEXT CHECK (side IS NULL OR side IN ('BUY', 'SELL')),
  policy_version TEXT NOT NULL,
  config_hash TEXT NOT NULL,
  snapshot_digest TEXT,
  proposal_json TEXT,
  snapshot_json TEXT,
  computed_json TEXT NOT NULL,
  record_hash TEXT NOT NULL,
  CHECK ((outcome = 'APPROVED') = (reasons = '[]')),
  CHECK (outcome = 'REJECTED' OR (symbol IS NOT NULL AND snapshot_digest IS NOT NULL))
);
CREATE INDEX IF NOT EXISTS decisions_by_outcome_time ON decisions (outcome, decided_at_ns);
CREATE INDEX IF NOT EXISTS decisions_by_time ON decisions (decided_at_ns);
CREATE TABLE IF NOT EXISTS owner_actions (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  action TEXT NOT NULL CHECK (action IN ('ARM', 'REARM')),
  actor TEXT NOT NULL,
  reason TEXT NOT NULL,
  at TEXT NOT NULL,
  prior_state TEXT NOT NULL
);
CREATE TRIGGER IF NOT EXISTS decisions_append_only BEFORE UPDATE ON decisions
BEGIN SELECT RAISE(ABORT, 'RISK_DECISIONS_APPEND_ONLY'); END;
CREATE TRIGGER IF NOT EXISTS decisions_retention_only BEFORE DELETE ON decisions
WHEN OLD.decided_at_ns >= (SELECT CAST(value AS INTEGER) FROM meta WHERE key = 'prune_before_ns')
BEGIN SELECT RAISE(ABORT, 'RISK_DECISIONS_RETENTION_ONLY'); END;
CREATE TRIGGER IF NOT EXISTS owner_actions_no_update BEFORE UPDATE ON owner_actions
BEGIN SELECT RAISE(ABORT, 'RISK_OWNER_ACTIONS_APPEND_ONLY'); END;
CREATE TRIGGER IF NOT EXISTS owner_actions_no_delete BEFORE DELETE ON owner_actions
BEGIN SELECT RAISE(ABORT, 'RISK_OWNER_ACTIONS_APPEND_ONLY'); END;
CREATE TRIGGER IF NOT EXISTS risk_state_owner_only BEFORE UPDATE ON risk_state
WHEN (OLD.kill_switch_latched = 1 AND NEW.kill_switch_latched = 0)
  OR (OLD.armed = 0 AND NEW.armed = 1)
BEGIN
  SELECT RAISE(ABORT, 'RISK_STATE_OWNER_ACTION_REQUIRED')
  WHERE NOT EXISTS (
    SELECT 1 FROM owner_actions
    WHERE seq = (SELECT MAX(seq) FROM owner_actions) AND at = NEW.updated_at
  );
END;
CREATE TRIGGER IF NOT EXISTS risk_state_no_delete BEFORE DELETE ON risk_state
BEGIN SELECT RAISE(ABORT, 'RISK_STATE_PERMANENT'); END;
`;

interface StateRow {
  armed: number;
  peak_equity: string | null;
  kill_switch_latched: number;
}

function category(error: unknown): string {
  if (error instanceof RiskStoreError) return error.category;
  const code =
    typeof error === 'object' && error !== null && 'errcode' in error ? error.errcode : undefined;
  switch (code) {
    case 13:
      return 'capacity';
    case 5:
    case 6:
      return 'contention';
    case 19:
      return 'constraint';
    case 8:
      return 'readonly';
    case 10:
      return 'io';
    case 11:
    case 26:
      return 'corruption';
    default:
      return 'unknown';
  }
}

function recordHashOf(stored: Omit<StoredDecision, 'recordHash'>): string {
  return digest({
    decisionId: stored.decisionId,
    decidedAt: stored.decidedAt,
    outcome: stored.outcome,
    reasons: stored.reasons,
    attribution: { ...stored.attribution },
    policyVersion: stored.policyVersion,
    configHash: stored.configHash,
    snapshotDigest: stored.snapshotDigest,
    proposalJson: stored.proposalJson,
    snapshotJson: stored.snapshotJson,
    computed: { ...stored.computed },
  });
}

/** Verify a stored record's hash chain to its own content and snapshot. */
export function verifyStoredDecision(stored: StoredDecision): boolean {
  const { recordHash, ...content } = stored;
  if (recordHashOf(content) !== recordHash) return false;
  if (stored.snapshotJson === null) return stored.snapshotDigest === null;
  return sha256Hex(stored.snapshotJson) === stored.snapshotDigest;
}

class SqliteRiskDatabase {
  private readonly db: DatabaseSync;
  private readonly retentionNs: bigint;
  /** The busy timeout read back from the connection (M04-R2, M04R1R-03). */
  public readonly busyTimeoutMs: number;

  public constructor(options: DecisionStoreOptions) {
    const entry = lstatSync(options.path, { throwIfNoEntry: false });
    if (entry && (!entry.isFile() || entry.nlink !== 1)) throw new RiskStoreError('path');
    for (const suffix of ['-wal', '-shm'])
      if (lstatSync(options.path + suffix, { throwIfNoEntry: false }))
        throw new RiskStoreError('path');
    mkdirSync(dirname(options.path), { recursive: true });
    this.retentionNs = BigInt(options.retentionDays) * 86_400n * nanosPerSecond;
    this.db = new DatabaseSync(options.path, {
      enableForeignKeyConstraints: true,
      timeout: options.busyTimeoutMs ?? 0,
    });
    try {
      const requestedTimeout = options.busyTimeoutMs ?? 0;
      this.busyTimeoutMs = (
        this.db.prepare('PRAGMA busy_timeout').get() as { timeout: number }
      ).timeout;
      if (this.busyTimeoutMs !== requestedTimeout) throw new RiskStoreError('busy-timeout');
      this.db.exec(
        'PRAGMA journal_mode=DELETE; PRAGMA synchronous=FULL; PRAGMA trusted_schema=OFF',
      );
      const journal = this.db.prepare('PRAGMA journal_mode').get() as { journal_mode?: string };
      const sync = this.db.prepare('PRAGMA synchronous').get() as { synchronous?: number };
      if (journal.journal_mode !== 'delete' || sync.synchronous !== 2)
        throw new RiskStoreError('durability');
      const pageSize = (this.db.prepare('PRAGMA page_size').get() as { page_size: number })
        .page_size;
      const maxPages = Math.floor(options.maxBytes / pageSize);
      this.db.exec(`PRAGMA max_page_count=${String(maxPages)}`);
      // SQLite silently raises max_page_count to the current page count (M04R-03):
      // refuse a database already larger than the configured budget.
      const effectiveMax = (
        this.db.prepare('PRAGMA max_page_count').get() as { max_page_count: number }
      ).max_page_count;
      const pageCount = (this.db.prepare('PRAGMA page_count').get() as { page_count: number })
        .page_count;
      if (effectiveMax !== maxPages || pageCount > maxPages) throw new RiskStoreError('budget');
      this.transaction(() => {
        this.db.exec(schema);
        const version = this.db.prepare("SELECT value FROM meta WHERE key = 'schema'").get() as
          { value: string } | undefined;
        if (version && version.value !== decisionSchemaVersion) throw new RiskStoreError('schema');
        this.db
          .prepare(
            "INSERT OR IGNORE INTO meta (key, value) VALUES ('schema', ?), ('prune_before_ns', '0'), ('trusted_now_ns', '0')",
          )
          .run(decisionSchemaVersion);
        this.db
          .prepare(
            'INSERT OR IGNORE INTO risk_state (id, armed, peak_equity, kill_switch_latched) VALUES (1, 0, NULL, 0)',
          )
          .run();
      });
    } catch (error) {
      this.db.close();
      throw error instanceof RiskStoreError ? error : new RiskStoreError(category(error));
    }
  }

  public transaction<T>(work: () => T): T {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const result = work();
      this.db.exec('COMMIT');
      return result;
    } catch (error) {
      if (this.db.isTransaction) this.db.exec('ROLLBACK');
      throw error;
    }
  }

  private stateRow(): StateRow {
    const row = this.db
      .prepare('SELECT armed, peak_equity, kill_switch_latched FROM risk_state WHERE id = 1')
      .get() as StateRow | undefined;
    if (!row) throw new RiskStoreError('state');
    return row;
  }

  public readState(approvalsAfterNs: bigint): RiskState {
    const row = this.stateRow();
    const approvals = this.db
      .prepare(
        "SELECT symbol, decided_at FROM decisions WHERE outcome = 'APPROVED' AND decided_at_ns > ? ORDER BY decided_at_ns LIMIT ?",
      )
      .all(approvalsAfterNs, maxApprovalsRead + 1) as { symbol: string; decided_at: string }[];
    if (approvals.length > maxApprovalsRead) throw new RiskStoreError('approvals');
    return {
      armed: row.armed === 1,
      peakEquity: row.peak_equity,
      killSwitchLatched: row.kill_switch_latched === 1,
      recentApprovals: approvals.map((approval) => ({
        symbol: approval.symbol,
        decidedAt: approval.decided_at,
      })),
    };
  }

  public append(record: DecisionRecord): void {
    const { evaluation } = record;
    const decidedAtNs = parseInstant(record.decidedAt);
    if (decidedAtNs === null || !/^[!-~]{1,128}$/.test(record.decisionId))
      throw new RiskStoreError('record');
    const computed = { ...evaluation.computed };
    const content: Omit<StoredDecision, 'recordHash'> = {
      decisionId: record.decisionId,
      decidedAt: record.decidedAt,
      outcome: evaluation.outcome,
      reasons: evaluation.reasons,
      attribution: evaluation.attribution,
      policyVersion: evaluation.policyVersion,
      configHash: evaluation.configHash,
      snapshotDigest: evaluation.snapshotDigest,
      proposalJson: evaluation.proposalJson,
      snapshotJson: evaluation.snapshotJson,
      computed,
    };
    const a = evaluation.attribution;
    this.db
      .prepare(
        `INSERT INTO decisions (decision_id, decided_at, decided_at_ns, outcome, reasons, proposal_id,
          strategy_id, agent_id, initiating_event_id, correlation_id, symbol, side, policy_version,
          config_hash, snapshot_digest, proposal_json, snapshot_json, computed_json, record_hash)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        record.decisionId,
        record.decidedAt,
        decidedAtNs,
        evaluation.outcome,
        JSON.stringify(evaluation.reasons),
        a.proposalId,
        a.strategyId,
        a.agentId,
        a.initiatingEventId,
        a.correlationId,
        a.symbol,
        a.side,
        evaluation.policyVersion,
        evaluation.configHash,
        evaluation.snapshotDigest,
        evaluation.proposalJson,
        evaluation.snapshotJson,
        JSON.stringify(computed),
        recordHashOf(content),
      );
    this.applyEffects(evaluation.effects, record.decidedAt, record.decisionId);
  }

  /** `decisionId` is null when the effects come from an account observation. */
  private applyEffects(effects: RiskStateEffects, at: string, decisionId: string | null): void {
    if (effects.peakEquity !== null) {
      const current = this.stateRow().peak_equity;
      const next = Decimal.parse(effects.peakEquity);
      // The peak only rises.
      if (current === null || next.compare(Decimal.parse(current)) > 0)
        this.db
          .prepare('UPDATE risk_state SET peak_equity = ?, updated_at = ? WHERE id = 1')
          .run(effects.peakEquity, at);
    }
    if (effects.latchKillSwitch)
      this.db
        .prepare(
          'UPDATE risk_state SET kill_switch_latched = 1, latched_at = ?, latched_decision_id = ?, updated_at = ? WHERE id = 1',
        )
        .run(at, decisionId, at);
  }

  public observe(
    at: string,
    observe: (state: Omit<RiskState, 'recentApprovals'>) => RiskStateEffects,
  ): { armed: boolean; killSwitchLatched: boolean } {
    if (parseInstant(at) === null) throw new RiskStoreError('record');
    return this.transaction(() => {
      const row = this.stateRow();
      const effects = observe({
        armed: row.armed === 1,
        peakEquity: row.peak_equity,
        killSwitchLatched: row.kill_switch_latched === 1,
      });
      this.applyEffects(effects, at, null);
      return this.status();
    });
  }

  private metaInstant(key: 'prune_before_ns' | 'trusted_now_ns'): bigint {
    const row = this.db.prepare('SELECT value FROM meta WHERE key = ?').get(key) as
      { value: string } | undefined;
    if (!row || !/^(0|[1-9]\d{0,20})$/.test(row.value)) throw new RiskStoreError('state');
    return BigInt(row.value);
  }

  /**
   * Advance the trusted instant (M04-R1 selection R1). It only moves forward and
   * only with an evaluation instant corroborated by the independent market clock.
   */
  public advanceTrustedNow(trustedNowNs: bigint): void {
    if (trustedNowNs > this.metaInstant('trusted_now_ns'))
      this.db
        .prepare("UPDATE meta SET value = ? WHERE key = 'trusted_now_ns'")
        .run(trustedNowNs.toString());
  }

  /**
   * Delete one bounded batch of decisions older than retention, measured from the
   * trusted instant, never from the raw wall clock. A forward wall-clock jump
   * therefore cannot move the horizon.
   */
  public prune(): number {
    const trusted = this.metaInstant('trusted_now_ns');
    if (trusted === 0n) return 0;
    const horizon = trusted - this.retentionNs;
    // Skip the durable write entirely when nothing has expired.
    const expired = this.db
      .prepare('SELECT 1 AS found FROM decisions WHERE decided_at_ns < ? LIMIT 1')
      .get(horizon);
    if (!expired) return 0;
    return this.transaction(() => {
      if (horizon > this.metaInstant('prune_before_ns'))
        this.db
          .prepare("UPDATE meta SET value = ? WHERE key = 'prune_before_ns'")
          .run(horizon.toString());
      // A stored horizon later than the trusted horizon is never used.
      return Number(
        this.db
          .prepare(
            'DELETE FROM decisions WHERE decision_id IN (SELECT decision_id FROM decisions WHERE decided_at_ns < ? ORDER BY decided_at_ns LIMIT ?)',
          )
          .run(horizon, pruneBatch).changes,
      );
    });
  }

  public readDecision(decisionId: string): StoredDecision | null {
    const row = this.db
      .prepare(
        `SELECT decision_id, decided_at, outcome, reasons, proposal_id, strategy_id, agent_id,
          initiating_event_id, correlation_id, symbol, side, policy_version, config_hash,
          snapshot_digest, proposal_json, snapshot_json, computed_json, record_hash
         FROM decisions WHERE decision_id = ?`,
      )
      .get(decisionId) as Record<string, string | null> | undefined;
    if (!row) return null;
    const reasons = JSON.parse(row.reasons ?? '[]') as unknown[];
    if (!reasons.every(isRiskReasonCode)) throw new RiskStoreError('record');
    const attribution: DecisionAttribution = {
      proposalId: row.proposal_id ?? null,
      strategyId: row.strategy_id ?? null,
      agentId: row.agent_id ?? null,
      initiatingEventId: row.initiating_event_id ?? null,
      correlationId: row.correlation_id ?? null,
      symbol: row.symbol ?? null,
      side: row.side === 'BUY' || row.side === 'SELL' ? row.side : null,
    };
    return {
      decisionId: String(row.decision_id),
      decidedAt: String(row.decided_at),
      outcome: row.outcome === 'APPROVED' ? 'APPROVED' : 'REJECTED',
      reasons,
      attribution,
      policyVersion: String(row.policy_version),
      configHash: String(row.config_hash),
      snapshotDigest: row.snapshot_digest ?? null,
      proposalJson: row.proposal_json ?? null,
      snapshotJson: row.snapshot_json ?? null,
      computed: JSON.parse(row.computed_json ?? '{}') as Record<string, string>,
      recordHash: String(row.record_hash),
    };
  }

  public arm(input: { actor: string; reason: string; at: string }): 'ARM' | 'REARM' {
    if (
      parseInstant(input.at) === null ||
      !/^[!-~]{1,128}$/.test(input.actor) ||
      input.reason.trim().length === 0 ||
      input.reason.length > 1024
    )
      throw new RiskStoreError('owner-action');
    return this.transaction(() => {
      const row = this.stateRow();
      if (row.armed === 1 && row.kill_switch_latched === 0)
        throw new RiskStoreError('already-armed');
      const action = row.armed === 1 ? 'REARM' : 'ARM';
      this.db
        .prepare(
          'INSERT INTO owner_actions (action, actor, reason, at, prior_state) VALUES (?, ?, ?, ?, ?)',
        )
        .run(action, input.actor, input.reason, input.at, JSON.stringify(row));
      // Arming or re-arming resets the peak: the next recorded equity becomes the peak.
      this.db
        .prepare(
          'UPDATE risk_state SET armed = 1, kill_switch_latched = 0, peak_equity = NULL, latched_at = NULL, latched_decision_id = NULL, updated_at = ? WHERE id = 1',
        )
        .run(input.at);
      return action;
    });
  }

  public status(): { armed: boolean; killSwitchLatched: boolean } {
    const row = this.stateRow();
    return { armed: row.armed === 1, killSwitchLatched: row.kill_switch_latched === 1 };
  }

  public close(): void {
    if (this.db.isOpen) this.db.close();
  }
}

const openedDatabases = new WeakMap<object, SqliteRiskDatabase>();

/**
 * The busy timeout a port's connection actually applies, as read back from SQLite
 * on open. Infrastructure diagnostics only: it is not part of either core port.
 */
export function effectiveBusyTimeoutMs(port: RiskDecisionStore | RiskOwnerControl): number {
  const database = openedDatabases.get(port);
  if (!database) throw new RiskStoreError('port');
  return database.busyTimeoutMs;
}

/** Open the evaluation-side port. It cannot arm the component or clear the kill switch. */
export function openRiskDecisionStore(options: DecisionStoreOptions): RiskDecisionStore {
  // The service never waits on a lock: contention fails closed at once (selection L1).
  const database = new SqliteRiskDatabase({ ...options, busyTimeoutMs: 0 });
  const port: RiskDecisionStore = {
    decide(approvalsAfterNs, decide, trustedNowNs) {
      try {
        return database.transaction(() => {
          const record = decide(database.readState(approvalsAfterNs));
          database.append(record);
          if (trustedNowNs !== null) database.advanceTrustedNow(trustedNowNs);
          return record;
        });
      } catch (error) {
        throw error instanceof RiskStoreError ? error : new RiskStoreError(category(error));
      }
    },
    observe(at, observe) {
      try {
        return database.observe(at, observe);
      } catch (error) {
        throw error instanceof RiskStoreError ? error : new RiskStoreError(category(error));
      }
    },
    prune() {
      try {
        return database.prune();
      } catch (error) {
        throw error instanceof RiskStoreError ? error : new RiskStoreError(category(error));
      }
    },
    readDecision: (decisionId) => database.readDecision(decisionId),
    close: () => {
      database.close();
    },
  };
  openedDatabases.set(port, database);
  return port;
}

/** Open the owner-only control port, used solely by the owner-invoked command. */
export function openRiskOwnerControl(options: DecisionStoreOptions): RiskOwnerControl {
  const database = new SqliteRiskDatabase({
    ...options,
    busyTimeoutMs: options.busyTimeoutMs ?? ownerBusyTimeoutMs,
  });
  const port: RiskOwnerControl = {
    arm: (input) => ({ action: database.arm(input) }),
    status: () => database.status(),
    close: () => {
      database.close();
    },
  };
  openedDatabases.set(port, database);
  return port;
}
