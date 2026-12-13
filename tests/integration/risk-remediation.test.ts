import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { composeRiskManagement } from '../../src/app/composition-root.js';
import { runRiskControl } from '../../src/app/risk-control-command.js';
import { loadConfig } from '../../src/config/config.js';
import { loadRiskConfig } from '../../src/config/risk-config.js';
import {
  openRiskDecisionStore,
  openRiskOwnerControl,
  ownerBusyTimeoutMs,
  RiskStoreError,
} from '../../src/infrastructure/risk/sqlite-decision-store.js';
import { ownerEnvironment, proposal, snapshot, T } from '../support/risk-fixtures.js';

/**
 * M04-R1 remediation tests: M04R-02 (retention under a forward clock jump,
 * selection R1), schema v2 (selection M1), M04R-03 (budget lowering), M04R-04
 * (strict owner-command parsing) and M04R-05 (lock contention, selection L1).
 * Time is injected; contention is a lock held by a second connection.
 */
let root: string;
let env: Record<string, string>;
const options = (maxBytes = 64 * 1024 * 1024) => ({
  path: env.RISK_DECISION_DB_PATH ?? '',
  maxBytes,
  retentionDays: 365,
});
const logger = () => ({
  debug: vi.fn(),
  info: vi.fn(),
  warn: vi.fn(),
  error: vi.fn(),
  fatal: vi.fn(),
});
/** Market inputs observed at `instant`, as a fresh provider read would be. */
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
const fileHash = (path: string) => createHash('sha256').update(readFileSync(path)).digest('hex');

function owner(args: string[], open?: Parameters<typeof runRiskControl>[3]) {
  const lines: string[] = [];
  const code = runRiskControl(
    args,
    loadRiskConfig(env),
    { write: (line) => lines.push(line), now: () => T },
    open,
  );
  return { code, lines };
}

function decisionIds(): string[] {
  const db = new DatabaseSync(env.RISK_DECISION_DB_PATH ?? '', { readOnly: true });
  try {
    return (
      db.prepare('SELECT decision_id FROM decisions ORDER BY decided_at_ns').all() as {
        decision_id: string;
      }[]
    ).map((row) => row.decision_id);
  } finally {
    db.close();
  }
}

function holdWriteLock(): DatabaseSync {
  const db = new DatabaseSync(env.RISK_DECISION_DB_PATH ?? '', { timeout: 0 });
  db.exec('BEGIN IMMEDIATE');
  return db;
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'td-m04r1-'));
  env = { ...ownerEnvironment, RISK_DECISION_DB_PATH: join(root, 'risk-decisions.db') };
});
afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

describe('M04R-02 retention under a forward wall-clock jump (selection R1)', () => {
  it('keeps an in-retention record through the review scenario, and expires it only on corroborated time', () => {
    let now = '2026-12-14T15:00:00Z';
    let id = 0;
    const service = composeRiskManagement(loadRiskConfig(env), loadConfig({}), logger(), () => now);
    const next = () => {
      id++;
      return service.evaluate(proposal({ id: `p-${String(id)}`, createdAt: now }), inputsAt(now));
    };
    const first = next();
    expect(first.recorded).toBe(true);

    // One evaluation with a host clock two years ahead. The provider inputs are
    // still at the correct time, so the jump is not corroborated.
    now = '2028-12-20T15:00:00Z';
    const jumped = service.evaluate(
      proposal({ id: 'p-jump', createdAt: '2026-12-14T15:01:00Z' }),
      inputsAt('2026-12-14T15:01:00Z'),
    );
    expect(jumped.recorded).toBe(true);
    expect(jumped.outcome).toBe('REJECTED');

    // Return to the correct time.
    now = '2026-12-14T15:02:00Z';
    next();
    expect(decisionIds()).toContain(first.decisionRecordId);
    expect(decisionIds()).toContain(jumped.decisionRecordId);

    // Exactly 365 days after the first record: the horizon equals its instant, nothing expires.
    now = '2027-12-14T15:00:00Z';
    next();
    next();
    expect(decisionIds()).toContain(first.decisionRecordId);

    // One nanosecond later, measured on corroborated time, the first record expires.
    now = '2027-12-14T15:00:00.000000001Z';
    next();
    next();
    const remaining = decisionIds();
    expect(remaining).not.toContain(first.decisionRecordId);
    // The record stamped at the jumped instant is kept: it only lengthens retention.
    expect(remaining).toContain(jumped.decisionRecordId);
    void service.resource.dispose();
  });

  it('does not advance the trusted instant from a future-dated or missing clock', () => {
    const store = openRiskDecisionStore(options());
    const meta = () => {
      const db = new DatabaseSync(env.RISK_DECISION_DB_PATH ?? '', { readOnly: true });
      try {
        return db.prepare("SELECT value FROM meta WHERE key = 'trusted_now_ns'").get();
      } finally {
        db.close();
      }
    };
    store.close();
    let now = T;
    const service = composeRiskManagement(loadRiskConfig(env), loadConfig({}), logger(), () => now);
    const clockAhead = inputsAt('2026-12-14T15:00:02.000000001Z');
    service.evaluate(proposal({ id: 'p-a' }), clockAhead);
    const noClock: Partial<ReturnType<typeof inputsAt>> = inputsAt(T);
    delete noClock.clock;
    service.evaluate(proposal({ id: 'p-b' }), noClock);
    now = '2026-12-14T15:01:00.000000001Z';
    service.evaluate(proposal({ id: 'p-c' }), inputsAt(T));
    expect(meta()).toEqual({ value: '0' });
    // Exactly at the staleness edge the instant is corroborated. M04-R2 (A3): the
    // trusted instant is min(host, provider clock), here the clock observation T.
    now = '2026-12-14T15:01:00Z';
    service.evaluate(proposal({ id: 'p-d' }), inputsAt(T));
    expect(meta()).toEqual({ value: '1797260400000000000' });
    void service.resource.dispose();
  });
});

describe('schema v2 (selection M1)', () => {
  it('refuses a v1 database without modifying it', () => {
    openRiskDecisionStore(options()).close();
    const db = new DatabaseSync(env.RISK_DECISION_DB_PATH ?? '');
    db.exec("UPDATE meta SET value = 'm04-risk-decisions-v1' WHERE key = 'schema'");
    db.close();
    const before = fileHash(env.RISK_DECISION_DB_PATH ?? '');
    expect(() => openRiskDecisionStore(options())).toThrow(
      expect.objectContaining({ category: 'schema' }),
    );
    expect(owner(['status']).lines).toEqual([
      JSON.stringify({ error: 'Risk control failed', category: 'schema' }),
    ]);
    expect(fileHash(env.RISK_DECISION_DB_PATH ?? '')).toBe(before);
  });
});

describe('M04R-03 budget lowering on an existing database', () => {
  it('refuses to open a database larger than the configured budget, and never truncates', () => {
    openRiskDecisionStore(options()).close();
    const db = new DatabaseSync(env.RISK_DECISION_DB_PATH ?? '', { readOnly: true });
    const { page_count: pages } = db.prepare('PRAGMA page_count').get() as { page_count: number };
    const { page_size: size } = db.prepare('PRAGMA page_size').get() as { page_size: number };
    db.close();
    const before = fileHash(env.RISK_DECISION_DB_PATH ?? '');
    let failure: unknown;
    try {
      openRiskDecisionStore(options((pages - 1) * size));
    } catch (error) {
      failure = error;
    }
    expect(failure).toBeInstanceOf(RiskStoreError);
    expect((failure as RiskStoreError).category).toBe('budget');
    expect(fileHash(env.RISK_DECISION_DB_PATH ?? '')).toBe(before);
    expect(() => {
      openRiskOwnerControl(options(1024)).close();
    }).toThrow(expect.objectContaining({ category: 'budget' }));
    // An equal or higher budget still opens.
    openRiskDecisionStore(options(pages * size)).close();
    openRiskDecisionStore(options(pages * size + size)).close();
  });
});

describe('M04R-04 strict risk:control parsing', () => {
  const opened = vi.fn();
  const open = () => {
    opened();
    throw new Error('must not open');
  };

  it.each([
    [['arm', '--actor', 'me', '--reason', '--confirm']],
    [['arm', '--actor', '--confirm', '--reason', 'x']],
    [['arm', '--actor', '--reason', 'x', '--confirm']],
    [['arm', '--actor', 'me', '--reason', '--other', '--confirm']],
    [['arm', '--actor', 'me', '--reason', 'x', '--confirm', '--confirm']],
    [['arm', '--actor', 'me', '--actor', 'you', '--reason', 'x', '--confirm']],
    [['arm', '--actor', 'me', '--reason', 'x', '--reason', 'y', '--confirm']],
    [['arm', '--actor', 'me', '--reason', 'x', '--confirm', '--force']],
    [['arm', '--actor', 'me', '--reason', 'x', '--confirm', 'stray']],
    [['arm', '--actor', 'me', '--reason', 'x', '--confirm=yes']],
    [['arm', '--actor', 'me', '--reason']],
    [['arm', '--actor', '', '--reason', 'x', '--confirm']],
    [['arm', '--confirm', 'yes', '--actor', 'me', '--reason', 'x']],
  ])('refuses %j as a usage error without opening the database', (args) => {
    opened.mockClear();
    expect(owner(args, open).code).toBe(2);
    expect(opened).not.toHaveBeenCalled();
  });

  it('refuses stray arguments to status, and accepts flags in any order', () => {
    expect(owner(['status', '--confirm'], open).code).toBe(2);
    expect(owner(['--confirm', 'arm'], open).code).toBe(2);
    const armed = owner(['arm', '--confirm', '--reason', 'start of session', '--actor', 'owner']);
    expect(armed.code).toBe(0);
    expect(JSON.parse(armed.lines[0] ?? '{}')).toMatchObject({ action: 'ARM', armed: true });
    const db = new DatabaseSync(env.RISK_DECISION_DB_PATH ?? '', { readOnly: true });
    try {
      expect(db.prepare('SELECT actor, reason FROM owner_actions').all()).toEqual([
        { actor: 'owner', reason: 'start of session' },
      ]);
    } finally {
      db.close();
    }
  });
});

describe('M04R-05 lock contention (selection L1)', () => {
  it('refuses only the contended proposal, rolls it back, and recovers without restart', () => {
    expect(owner(['arm', '--actor', 'owner', '--reason', 'synthetic', '--confirm']).code).toBe(0);
    const log = logger();
    const service = composeRiskManagement(loadRiskConfig(env), loadConfig({}), log, () => T);
    const lock = holdWriteLock();
    let contended;
    try {
      contended = service.evaluate(proposal(), inputsAt(T));
    } finally {
      lock.exec('ROLLBACK');
      lock.close();
    }
    expect(contended).toMatchObject({
      outcome: 'REJECTED',
      reasons: ['DECISION_NOT_RECORDED'],
      recorded: false,
    });
    expect(decisionIds()).toEqual([]);
    expect(service.status()).toEqual({ degraded: false });
    expect(log.error).not.toHaveBeenCalled();
    expect(JSON.stringify(log.warn.mock.calls)).toContain('"category":"contention"');

    const recovered = service.evaluate(proposal({ id: 'proposal-2' }), inputsAt(T));
    expect(recovered).toMatchObject({ outcome: 'APPROVED', recorded: true });
    expect(decisionIds()).toEqual([recovered.decisionRecordId]);
    void service.resource.dispose();
  });

  it('keeps every other store failure sticky', () => {
    expect(owner(['arm', '--actor', 'owner', '--reason', 'synthetic', '--confirm']).code).toBe(0);
    const service = composeRiskManagement(loadRiskConfig(env), loadConfig({}), logger(), () => T);
    const db = new DatabaseSync(env.RISK_DECISION_DB_PATH ?? '');
    db.exec("UPDATE meta SET value = 'corrupt' WHERE key = 'trusted_now_ns'");
    db.close();
    expect(service.evaluate(proposal(), inputsAt(T)).reasons).toEqual(['DECISION_NOT_RECORDED']);
    expect(service.status()).toEqual({ degraded: true });
    void service.resource.dispose();
  });

  it('fails the owner command with exit code 1 under contention, after a bounded wait', () => {
    expect(ownerBusyTimeoutMs).toBe(2000);
    owner(['status']);
    const lock = holdWriteLock();
    try {
      const result = owner(['arm', '--actor', 'owner', '--reason', 'x', '--confirm'], (c) =>
        // Zero wait keeps the test free of real time; the default is ownerBusyTimeoutMs.
        openRiskOwnerControl({
          path: c.decisionDbPath,
          maxBytes: c.decisionDbMaxBytes,
          retentionDays: c.retentionDays,
          busyTimeoutMs: 0,
        }),
      );
      expect(result.code).toBe(1);
      expect(result.lines).toEqual([
        JSON.stringify({ error: 'Risk control failed', category: 'contention' }),
      ]);
    } finally {
      lock.exec('ROLLBACK');
      lock.close();
    }
    expect(JSON.parse(owner(['status']).lines[0] ?? '{}')).toEqual({
      armed: false,
      killSwitchLatched: false,
    });
  });
});
