import { mkdtempSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { evaluateRisk } from '../../src/core/risk/evaluator.js';
import { parseInstant } from '../../src/core/risk/instant.js';
import type { DecisionRecord, RiskState } from '../../src/core/risk/contracts.js';
import {
  openRiskDecisionStore,
  openRiskOwnerControl,
  RiskStoreError,
  verifyStoredDecision,
} from '../../src/infrastructure/risk/sqlite-decision-store.js';
import { at, policy, proposal, second, snapshot, T } from '../support/risk-fixtures.js';

let root: string;
let path: string;
const options = () => ({ path, maxBytes: 64 * 1024 * 1024, retentionDays: 365 });
const ns = (instant: string) => parseInstant(instant) ?? 0n;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'td-m04-store-'));
  path = join(root, 'risk-decisions.db');
});
afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

function arm(instant = T) {
  const control = openRiskOwnerControl(options());
  try {
    return control.arm({ actor: 'owner', reason: 'synthetic test arm', at: instant });
  } finally {
    control.close();
  }
}

function decide(
  store: ReturnType<typeof openRiskDecisionStore>,
  id: string,
  edit: (s: ReturnType<typeof snapshot>, state: RiskState) => void = () => undefined,
  overrides: Record<string, unknown> = {},
  decidedAt = T,
  trusted = true,
): DecisionRecord {
  return store.decide(
    ns(decidedAt) - 60n * second,
    (state) => {
      const s = snapshot();
      s.evaluatedAt = decidedAt;
      s.account.asOf = decidedAt;
      s.positions.asOf = decidedAt;
      s.openOrders.asOf = decidedAt;
      s.marketData.observedAt = decidedAt;
      s.clock.observedAt = decidedAt;
      s.riskState = { ...state, recentApprovals: [...state.recentApprovals] };
      edit(s, state);
      return {
        decisionId: id,
        decidedAt,
        evaluation: evaluateRisk(policy, proposal({ createdAt: decidedAt, ...overrides }), s),
      };
    },
    trusted ? ns(decidedAt) : null,
  );
}

describe('risk decision store', () => {
  it('uses DELETE journaling and FULL synchronous mode and creates no WAL', () => {
    openRiskDecisionStore(options()).close();
    const db = new DatabaseSync(path, { readOnly: true });
    try {
      expect(db.prepare('PRAGMA journal_mode').get()).toEqual({ journal_mode: 'delete' });
      expect(db.prepare("SELECT value FROM meta WHERE key = 'schema'").get()).toEqual({
        value: 'm04-risk-decisions-v2',
      });
    } finally {
      db.close();
    }
    expect(statSync(`${path}-wal`, { throwIfNoEntry: false })).toBeUndefined();
  });

  it('starts unarmed, so every proposal is refused until the owner arms it', () => {
    const store = openRiskDecisionStore(options());
    try {
      const record = decide(store, 'd-unarmed');
      expect(record.evaluation.reasons).toEqual(['RISK_NOT_ARMED']);
      expect(record.evaluation.effects).toEqual({ peakEquity: null, latchKillSwitch: false });
    } finally {
      store.close();
    }
  });

  it('records approvals and rejections with full attribution that verify on read-back', () => {
    expect(arm()).toEqual({ action: 'ARM' });
    const store = openRiskDecisionStore(options());
    try {
      decide(store, 'd-approve');
      decide(store, 'd-reject', () => undefined, { quantity: '1000' }, at(1n));
      const approvedRecord = store.readDecision('d-approve');
      const rejectedRecord = store.readDecision('d-reject');
      expect(approvedRecord).toMatchObject({
        outcome: 'APPROVED',
        reasons: [],
        attribution: {
          proposalId: 'proposal-1',
          strategyId: 'strategy-test',
          initiatingEventId: 'event-1',
          correlationId: 'correlation-1',
          symbol: 'SPY',
          side: 'BUY',
        },
        configHash: policy.configHash,
        computed: { worstCaseCost: '5005.00' },
      });
      expect(JSON.parse(approvedRecord?.proposalJson ?? 'null')).toMatchObject({
        version: 2,
        id: 'proposal-1',
        limitPrice: '500.00',
      });
      expect(JSON.parse(approvedRecord?.snapshotJson ?? 'null')).toMatchObject({
        account: { summary: { buyingPower: '200000.00' } },
      });
      expect(rejectedRecord?.reasons).toEqual(
        expect.arrayContaining(['INSUFFICIENT_CASH', 'POSITION_LIMIT']),
      );
      for (const record of [approvedRecord, rejectedRecord]) {
        expect(record).not.toBeNull();
        if (record) expect(verifyStoredDecision(record)).toBe(true);
      }
      if (approvedRecord) {
        expect(verifyStoredDecision({ ...approvedRecord, outcome: 'REJECTED' })).toBe(false);
        expect(
          verifyStoredDecision({
            ...approvedRecord,
            snapshotJson: approvedRecord.snapshotJson?.replace('100000.00', '999999.00') ?? null,
          }),
        ).toBe(false);
      }
      expect(store.readDecision('missing')).toBeNull();
    } finally {
      store.close();
    }
  });

  it('feeds recorded approvals back into the rate limit', () => {
    arm();
    const store = openRiskDecisionStore(options());
    try {
      expect(decide(store, 'd1').evaluation.outcome).toBe('APPROVED');
      const second2 = decide(store, 'd2', () => undefined, {}, at(1n * second));
      expect(second2.evaluation.reasons).toEqual(['ORDER_RATE_LIMIT']);
      const later = decide(store, 'd3', () => undefined, {}, at(60n * second));
      expect(later.evaluation.outcome).toBe('APPROVED');
    } finally {
      store.close();
    }
  });

  it('latches the kill switch durably across a restart, and only the owner re-arm clears it', () => {
    arm();
    let store = openRiskDecisionStore(options());
    decide(store, 'd-peak');
    const breach = decide(
      store,
      'd-breach',
      (s) => {
        s.account.summary.equity = '85000.00';
        s.account.summary.lastEquity = '85000.00';
      },
      {},
      at(61n * second),
    );
    expect(breach.evaluation.reasons).toEqual(['DRAWDOWN_KILL_SWITCH']);
    store.close();

    // Simulated restart: reopen the database.
    store = openRiskDecisionStore(options());
    const afterRestart = decide(store, 'd-after', () => undefined, {}, at(122n * second));
    expect(afterRestart.evaluation.reasons).toEqual(['DRAWDOWN_KILL_SWITCH']);
    store.close();

    // Direct SQL cannot clear the latch or arm without a matching owner action.
    const db = new DatabaseSync(path);
    try {
      expect(() => {
        db.exec('UPDATE risk_state SET kill_switch_latched = 0 WHERE id = 1');
      }).toThrow(/RISK_STATE_OWNER_ACTION_REQUIRED/);
      expect(() => {
        db.exec('DELETE FROM risk_state');
      }).toThrow(/RISK_STATE_PERMANENT/);
      expect(() => {
        db.exec("UPDATE decisions SET outcome = 'APPROVED'");
      }).toThrow(/RISK_DECISIONS_APPEND_ONLY/);
      expect(() => {
        db.exec('DELETE FROM decisions');
      }).toThrow(/RISK_DECISIONS_RETENTION_ONLY/);
    } finally {
      db.close();
    }

    expect(arm(at(200n * second))).toEqual({ action: 'REARM' });
    store = openRiskDecisionStore(options());
    try {
      const rearmed = decide(
        store,
        'd-rearmed',
        (s) => {
          s.account.summary.equity = '85000.00';
          s.account.summary.lastEquity = '85000.00';
          s.account.summary.cash = '85000.00';
        },
        {},
        at(300n * second),
      );
      // The re-arm resets the peak: the next recorded equity becomes the new peak.
      expect(rearmed.evaluation.outcome).toBe('APPROVED');
      expect(rearmed.evaluation.computed.peakEquity).toBe('85000.00');
    } finally {
      store.close();
    }

    const audit = new DatabaseSync(path, { readOnly: true });
    try {
      expect(audit.prepare('SELECT action, actor FROM owner_actions ORDER BY seq').all()).toEqual([
        { action: 'ARM', actor: 'owner' },
        { action: 'REARM', actor: 'owner' },
      ]);
      expect(() => {
        audit.exec('DELETE FROM owner_actions');
      }).toThrow();
    } finally {
      audit.close();
    }
  });

  it('refuses to arm an already-armed component and validates owner input', () => {
    arm();
    const control = openRiskOwnerControl(options());
    try {
      expect(() => control.arm({ actor: 'owner', reason: 'again', at: T })).toThrow(RiskStoreError);
      expect(() => control.arm({ actor: '', reason: 'x', at: T })).toThrow(RiskStoreError);
      expect(() => control.arm({ actor: 'owner', reason: ' ', at: T })).toThrow(RiskStoreError);
      expect(control.status()).toEqual({ armed: true, killSwitchLatched: false });
    } finally {
      control.close();
    }
  });

  it('only raises the persisted peak', () => {
    arm();
    const store = openRiskDecisionStore(options());
    try {
      decide(store, 'p1', (s) => {
        s.account.summary.equity = '100000.00';
      });
      decide(
        store,
        'p2',
        (s) => {
          s.account.summary.equity = '101000.00';
        },
        { side: 'SELL' },
        at(61n * second),
      );
      const peak = decide(store, 'p3', () => undefined, {}, at(122n * second));
      expect(peak.evaluation.computed.peakEquity).toBe('101000.00');
    } finally {
      store.close();
    }
  });

  it('fails closed with a capacity error when the byte budget is exhausted', () => {
    arm();
    const store = openRiskDecisionStore({ ...options(), maxBytes: 64 * 1024 });
    let failure: unknown;
    try {
      for (let i = 0; i < 1000; i++)
        decide(
          store,
          `fill-${String(i)}`,
          () => undefined,
          { rationale: 'x'.repeat(4000) },
          at(BigInt(i) * 61n * second),
        );
    } catch (error) {
      failure = error;
    } finally {
      store.close();
    }
    expect(failure).toBeInstanceOf(RiskStoreError);
    expect((failure as RiskStoreError).category).toBe('capacity');
    expect(statSync(path).size).toBeLessThanOrEqual(64 * 1024);
  });

  it('prunes only records older than the retention horizon, in bounded batches', () => {
    arm();
    const store = openRiskDecisionStore(options());
    try {
      decide(store, 'old', () => undefined, {}, '2025-12-14T15:00:00Z');
      decide(store, 'kept', () => undefined, {}, '2025-12-14T15:00:00.000000001Z');
      // M04-R1: the horizon is measured from the trusted (corroborated) instant.
      decide(store, 'tick-1', () => undefined, {}, '2026-12-14T15:00:00Z');
      expect(store.prune()).toBe(0);
      decide(store, 'tick-2', () => undefined, {}, '2026-12-14T15:00:00.000000001Z');
      expect(store.prune()).toBe(1);
      expect(store.readDecision('old')).toBeNull();
      expect(store.readDecision('kept')).not.toBeNull();
      // The trusted instant never moves backwards: an earlier corroborated instant
      // leaves the horizon unchanged, and only the record stamped before it expires.
      decide(store, 'tick-3', () => undefined, {}, '2020-01-01T00:00:00Z');
      expect(store.prune()).toBe(1);
      expect(store.readDecision('tick-3')).toBeNull();
      expect(store.readDecision('kept')).not.toBeNull();
      expect(store.prune()).toBe(0);
    } finally {
      store.close();
    }
  });

  it('rolls back the record and its state effects together on failure', () => {
    arm();
    const store = openRiskDecisionStore(options());
    try {
      expect(() =>
        store.decide(
          0n,
          () => {
            throw new Error('injected');
          },
          null,
        ),
      ).toThrow(RiskStoreError);
      decide(store, 'dup');
      expect(() => decide(store, 'dup', () => undefined, {}, at(61n * second))).toThrow(
        RiskStoreError,
      );
    } finally {
      store.close();
    }
  });

  it('refuses a WAL-mode or non-file path', () => {
    writeFileSync(`${path}-wal`, '');
    expect(() => openRiskDecisionStore(options())).toThrow(RiskStoreError);
    rmSync(`${path}-wal`);
    expect(() => openRiskDecisionStore({ ...options(), path: root })).toThrow(RiskStoreError);
  });
});
