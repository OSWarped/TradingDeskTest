import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { composeRiskManagement } from '../../src/app/composition-root.js';
import { loadConfig } from '../../src/config/config.js';
import { loadRiskConfig } from '../../src/config/risk-config.js';
import {
  effectiveBusyTimeoutMs,
  openRiskDecisionStore,
  openRiskOwnerControl,
  ownerBusyTimeoutMs,
  RiskStoreError,
} from '../../src/infrastructure/risk/sqlite-decision-store.js';
import { ownerEnvironment, proposal, snapshot } from '../support/risk-fixtures.js';

/**
 * M04-R2 remediation tests: M04R1R-01 (trusted instant bounded by the provider
 * clock, selection A3) and M04R1R-03(b) (the owner port's busy wait, read back
 * from SQLite without waiting). Time is injected; no lock is waited on.
 */
let root: string;
let env: Record<string, string>;
const logger = () => ({
  debug: vi.fn(),
  info: vi.fn(),
  warn: vi.fn(),
  error: vi.fn(),
  fatal: vi.fn(),
});
const inputsAt = (instant: string) => {
  const s = snapshot();
  s.account.asOf = instant;
  s.positions.asOf = instant;
  s.openOrders.asOf = instant;
  s.marketData.observedAt = instant;
  s.clock.observedAt = instant;
  const { account, positions, openOrders, marketData, clock } = s;
  return { account, positions, openOrders, marketData, clock };
};
const storeOptions = () => ({
  path: env.RISK_DECISION_DB_PATH ?? '',
  maxBytes: 64 * 1024 * 1024,
  retentionDays: 365,
});

function readDb<T>(read: (db: DatabaseSync) => T): T {
  const db = new DatabaseSync(env.RISK_DECISION_DB_PATH ?? '', { readOnly: true });
  try {
    return read(db);
  } finally {
    db.close();
  }
}
const decisionIds = () =>
  readDb((db) =>
    (db.prepare('SELECT decision_id FROM decisions').all() as { decision_id: string }[]).map(
      (row) => row.decision_id,
    ),
  );
const trustedNow = () =>
  readDb((db) => db.prepare("SELECT value FROM meta WHERE key = 'trusted_now_ns'").get());
const ns = (instant: string) => (BigInt(Date.parse(instant)) * 1_000_000n).toString();

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'td-m04r2-'));
  env = { ...ownerEnvironment, RISK_DECISION_DB_PATH: join(root, 'risk-decisions.db') };
});
afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

describe('M04R1R-01 trusted instant bounded by the provider clock (selection A3)', () => {
  function service() {
    let host = '';
    let id = 0;
    const risk = composeRiskManagement(loadRiskConfig(env), loadConfig({}), logger(), () => host);
    /** Evaluate with the host clock at `hostAt` and a correct clock input at `trueAt`. */
    const evaluate = (hostAt: string, trueAt: string) => {
      host = hostAt;
      id++;
      return risk.evaluate(
        proposal({ id: `p-${String(id)}`, createdAt: trueAt }),
        inputsAt(trueAt),
      );
    };
    return { risk, evaluate };
  }

  it('keeps d-1 through the reviewer reproduction: host 59 s ahead, correct clock input', () => {
    const { risk, evaluate } = service();
    const d1 = evaluate('2026-12-14T15:00:00Z', '2026-12-14T15:00:00Z');
    expect(d1.recorded).toBe(true);

    // True time 2027-12-14T14:59:30Z: d-1 is 365 days minus 30 s old. The host
    // clock reads 59 s ahead, within the 60 s window, so the evaluation is
    // corroborated, but the trusted instant is the provider observation.
    evaluate('2027-12-14T15:00:29Z', '2027-12-14T14:59:30Z');
    expect(trustedNow()).toEqual({ value: ns('2027-12-14T14:59:30Z') });

    // Next evaluation at the correct time: d-1 must survive.
    evaluate('2027-12-14T14:59:31Z', '2027-12-14T14:59:31Z');
    expect(decisionIds()).toContain(d1.decisionRecordId);
    void risk.resource.dispose();
  });

  it('expires d-1 only once the provider-corroborated time passes it, even with the host ahead', () => {
    const { risk, evaluate } = service();
    const d1 = evaluate('2026-12-14T15:00:00Z', '2026-12-14T15:00:00Z');
    // Exactly 365 days on provider time (host 59 s ahead): the horizon equals d-1.
    evaluate('2027-12-14T15:00:59Z', '2027-12-14T15:00:00Z');
    evaluate('2027-12-14T15:00:59Z', '2027-12-14T15:00:00Z');
    expect(decisionIds()).toContain(d1.decisionRecordId);
    // One nanosecond later on provider time, d-1 expires.
    evaluate('2027-12-14T15:00:59.000000001Z', '2027-12-14T15:00:00.000000001Z');
    evaluate('2027-12-14T15:00:59.000000001Z', '2027-12-14T15:00:00.000000001Z');
    expect(decisionIds()).not.toContain(d1.decisionRecordId);
    void risk.resource.dispose();
  });

  it('uses the host instant when the host clock runs behind, and never moves backward', () => {
    const { risk, evaluate } = service();
    // Clock input 2 s ahead of the host (within the future tolerance): min is the host.
    evaluate('2026-12-14T15:00:00Z', '2026-12-14T15:00:02Z');
    expect(trustedNow()).toEqual({ value: ns('2026-12-14T15:00:00Z') });
    // An earlier corroborated instant leaves the trusted instant unchanged.
    evaluate('2026-12-14T14:59:00Z', '2026-12-14T14:59:00Z');
    expect(trustedNow()).toEqual({ value: ns('2026-12-14T15:00:00Z') });
    void risk.resource.dispose();
  });
});

describe('M04R1R-03(b) owner-port busy wait', () => {
  it('applies the 2000 ms owner wait by default, read back from SQLite', () => {
    expect(ownerBusyTimeoutMs).toBe(2000);
    const control = openRiskOwnerControl(storeOptions());
    try {
      expect(effectiveBusyTimeoutMs(control)).toBe(2000);
    } finally {
      control.close();
    }
    const explicit = openRiskOwnerControl({ ...storeOptions(), busyTimeoutMs: 0 });
    try {
      expect(effectiveBusyTimeoutMs(explicit)).toBe(0);
    } finally {
      explicit.close();
    }
  });

  it('never lets the service port wait, whatever the caller requests', () => {
    const store = openRiskDecisionStore({ ...storeOptions(), busyTimeoutMs: 5000 });
    try {
      expect(effectiveBusyTimeoutMs(store)).toBe(0);
    } finally {
      store.close();
    }
  });

  it('refuses to report on an object that is not an opened port', () => {
    expect(() => effectiveBusyTimeoutMs({ arm: vi.fn(), status: vi.fn(), close: vi.fn() })).toThrow(
      RiskStoreError,
    );
  });
});
