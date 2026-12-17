import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createRiskManagement } from '../../src/app/risk-management.js';
import { runRiskControl } from '../../src/app/risk-control-command.js';
import { composeRiskManagement } from '../../src/app/composition-root.js';
import { loadRiskConfig } from '../../src/config/risk-config.js';
import { loadConfig } from '../../src/config/config.js';
import type { RiskDecisionStore } from '../../src/core/risk/contracts.js';
import {
  openRiskDecisionStore,
  RiskStoreError,
  verifyStoredDecision,
} from '../../src/infrastructure/risk/sqlite-decision-store.js';
import {
  at,
  ownerEnvironment,
  policy,
  proposal,
  second,
  snapshot,
  T,
} from '../support/risk-fixtures.js';

let root: string;
let env: Record<string, string>;
const logger = () => ({
  debug: vi.fn(),
  info: vi.fn(),
  warn: vi.fn(),
  error: vi.fn(),
  fatal: vi.fn(),
});
const inputs = () => {
  const { account, positions, openOrders, marketData, clock } = snapshot();
  return { account, positions, openOrders, marketData, clock };
};
const evidence = process.env.TD_M04_EVIDENCE_DIR;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'td-m04-service-'));
  env = { ...ownerEnvironment, RISK_DECISION_DB_PATH: join(root, 'risk-decisions.db') };
});
afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

function owner(args: string[], now = T) {
  const lines: string[] = [];
  const code = runRiskControl(args, loadRiskConfig(env), {
    write: (l) => lines.push(l),
    now: () => now,
  });
  return { code, lines };
}

describe('risk management service', () => {
  it('approves only after the decision is durably recorded, and logs no account values', () => {
    expect(owner(['arm', '--actor', 'owner', '--reason', 'synthetic', '--confirm']).code).toBe(0);
    const log = logger();
    let now = T;
    const service = composeRiskManagement(loadRiskConfig(env), loadConfig({}), log, () => now);
    const decision = service.evaluate(proposal(), inputs());
    expect(decision).toMatchObject({
      version: 2,
      outcome: 'APPROVED',
      reasons: [],
      recorded: true,
      configHash: policy.configHash,
    });
    now = at(1n * second);
    const second2 = service.evaluate(proposal({ id: 'proposal-2' }), inputs());
    expect(second2.reasons).toEqual(['ORDER_RATE_LIMIT']);
    void service.resource.dispose();

    const logged = JSON.stringify(log.info.mock.calls);
    expect(logged).toContain('Risk decision recorded');
    for (const value of ['100000.00', '200000.00', '5005.00']) expect(logged).not.toContain(value);

    const store = openRiskDecisionStore({
      path: env.RISK_DECISION_DB_PATH ?? '',
      maxBytes: 64 << 20,
      retentionDays: 365,
    });
    try {
      const record = store.readDecision(decision.decisionRecordId);
      expect(record && verifyStoredDecision(record)).toBe(true);
      expect(record?.snapshotDigest).toBe(decision.snapshotDigest);
      if (evidence && record)
        writeFileSync(
          join(evidence, 'sample-decision-record.json'),
          JSON.stringify(record, null, 2),
        );
    } finally {
      store.close();
    }
  });

  it('ignores caller attempts to supply risk state, the instant or the mode', () => {
    expect(owner(['arm', '--actor', 'owner', '--reason', 'synthetic', '--confirm']).code).toBe(0);
    const service = composeRiskManagement(loadRiskConfig(env), loadConfig({}), logger(), () => T);
    const spoofed = {
      ...inputs(),
      riskState: { armed: true, killSwitchLatched: false, peakEquity: null, recentApprovals: [] },
      evaluatedAt: '2030-01-01T00:00:00Z',
      executionMode: 'PAPER',
    };
    service.evaluate(proposal(), inputs());
    expect(service.evaluate(proposal({ id: 'p2' }), spoofed).reasons).toEqual(['ORDER_RATE_LIMIT']);
    void service.resource.dispose();
  });

  it('returns REJECTED DECISION_NOT_RECORDED and stays degraded when recording fails', () => {
    const log = logger();
    let fail = true;
    const store: RiskDecisionStore = {
      decide: (_after, build) => {
        const record = build({
          armed: true,
          peakEquity: null,
          killSwitchLatched: false,
          recentApprovals: [],
        });
        if (fail) throw new RiskStoreError('io');
        return record;
      },
      observe: () => {
        throw new Error('unreachable');
      },
      prune: () => 0,
      readDecision: () => null,
      close: () => undefined,
    };
    const service = createRiskManagement({
      policy,
      store,
      executionMode: 'PAPER',
      now: () => T,
      newDecisionId: () => 'decision-1',
      logger: log,
    });
    const decision = service.evaluate(proposal(), inputs());
    expect(decision).toMatchObject({
      outcome: 'REJECTED',
      reasons: ['DECISION_NOT_RECORDED'],
      recorded: false,
    });
    expect(service.status()).toEqual({ degraded: true });
    fail = false;
    expect(service.evaluate(proposal(), inputs()).reasons).toEqual(['DECISION_NOT_RECORDED']);
    expect(log.error).toHaveBeenCalledOnce();
    expect(JSON.stringify(log.error.mock.calls)).toContain('"category":"io"');
  });

  it('degrades when retention pruning fails and refuses an invalid clock instant', () => {
    const store: RiskDecisionStore = {
      decide: () => {
        throw new Error('unreachable');
      },
      observe: () => {
        throw new Error('unreachable');
      },
      prune: () => {
        throw new RiskStoreError('io');
      },
      readDecision: () => null,
      close: () => undefined,
    };
    const base = {
      policy,
      store,
      executionMode: 'PAPER',
      newDecisionId: () => 'd',
      logger: logger(),
    };
    expect(
      createRiskManagement({ ...base, now: () => 'not-a-time' }).evaluate(proposal(), inputs())
        .reasons,
    ).toEqual(['EVALUATION_ERROR']);
    const service = createRiskManagement({ ...base, now: () => T });
    expect(service.evaluate(proposal(), inputs()).reasons).toEqual(['DECISION_NOT_RECORDED']);
    expect(service.status().degraded).toBe(true);
  });

  it('observes an account only when it is valid, fresh and durably saved', () => {
    owner(['arm', '--actor', 'owner', '--reason', 'synthetic', '--confirm']);
    const { account } = snapshot();
    const service = composeRiskManagement(loadRiskConfig(env), loadConfig({}), logger(), () => T);
    const observe = vi.fn((): never => {
      throw new RiskStoreError('io');
    });
    const refused = { recorded: false, killSwitchLatched: true };
    const summary = (change: Record<string, string>) => ({
      ...account,
      summary: { ...account.summary, ...change },
    });
    try {
      expect(service.observeAccount({ ...account, asOf: at(-61n * second) })).toEqual(refused);
      expect(service.observeAccount({ ...account, asOf: at(3n * second) })).toEqual(refused);
      expect(service.observeAccount(summary({ currency: 'EUR' }))).toEqual(refused);
      expect(service.observeAccount(summary({ equity: 'x' }))).toEqual(refused);
      for (const asOf of [at(-60n * second), at(2n * second)])
        expect(service.observeAccount({ ...account, asOf })).toEqual({
          recorded: true,
          killSwitchLatched: false,
        });
    } finally {
      void service.resource.dispose();
    }
    const failing = createRiskManagement({
      policy,
      store: {
        decide: () => {
          throw new Error('unreachable');
        },
        observe,
        prune: () => 0,
        readDecision: () => null,
        close: () => undefined,
      },
      executionMode: 'PAPER',
      now: () => T,
      newDecisionId: () => 'd',
      logger: logger(),
    });
    expect(failing.observeAccount(account)).toEqual(refused);
    expect(failing.status()).toEqual({ degraded: true });
    // A failed store is not tried again.
    expect(failing.observeAccount(account)).toEqual(refused);
    expect(observe).toHaveBeenCalledTimes(1);
  });

  it('does not report an observation as recorded before the owner arms trading', () => {
    const service = composeRiskManagement(loadRiskConfig(env), loadConfig({}), logger(), () => T);
    try {
      expect(service.observeAccount(snapshot().account).recorded).toBe(false);
      expect(service.status()).toEqual({ degraded: false });
    } finally {
      void service.resource.dispose();
    }
  });

  it('refuses all proposals when the configuration is invalid at startup', () => {
    expect(() => loadRiskConfig({ ...env, RISK_MAX_POSITION_PCT: '' })).toThrow();
  });
});

describe('owner risk control command', () => {
  it('requires explicit confirmation, actor and reason, and records the action', () => {
    expect(owner([]).code).toBe(2);
    expect(owner(['arm', '--actor', 'owner', '--reason', 'x']).code).toBe(2);
    expect(owner(['arm', '--reason', 'x', '--confirm']).code).toBe(2);
    expect(JSON.parse(owner(['status']).lines[0] ?? '{}')).toEqual({
      armed: false,
      killSwitchLatched: false,
    });
    const armed = owner(['arm', '--actor', 'owner', '--reason', 'start', '--confirm']);
    expect(armed.code).toBe(0);
    expect(JSON.parse(armed.lines[0] ?? '{}')).toEqual({
      action: 'ARM',
      armed: true,
      killSwitchLatched: false,
    });
    const again = owner(['arm', '--actor', 'owner', '--reason', 'again', '--confirm']);
    expect(again.code).toBe(1);
    expect(JSON.parse(again.lines[0] ?? '{}')).toEqual({
      error: 'Risk control failed',
      category: 'already-armed',
    });
  });

  it('is not reachable from the evaluation service', () => {
    const source = readFileSync(
      new URL('../../src/app/risk-management.ts', import.meta.url),
      'utf8',
    );
    expect(source).not.toMatch(/openRiskOwnerControl|\.arm\(/);
    const composition = readFileSync(
      new URL('../../src/app/composition-root.ts', import.meta.url),
      'utf8',
    );
    expect(composition).not.toMatch(/openRiskOwnerControl/);
    const main = readFileSync(new URL('../../src/main.ts', import.meta.url), 'utf8');
    expect(main).not.toMatch(/risk/i);
  });
});
