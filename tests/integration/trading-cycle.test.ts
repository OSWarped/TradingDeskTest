import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { composeRiskManagement } from '../../src/app/composition-root.js';
import { runRiskControl } from '../../src/app/risk-control-command.js';
import { loadConfig } from '../../src/config/config.js';
import { loadRiskConfig } from '../../src/config/risk-config.js';
import { openRiskDecisionStore } from '../../src/infrastructure/risk/sqlite-decision-store.js';
import { ownerEnvironment } from '../support/risk-fixtures.js';
import type { RiskMarketInputs } from '../../src/core/risk/contracts.js';
import { createTradingCycle } from '../../src/app/trading-cycle.js';
import type { RiskManagement } from '../../src/app/risk-management.js';
import type { ExecutionStore } from '../../src/core/execution/contracts.js';
import type { StoredDecision } from '../../src/core/risk/contracts.js';
import { canonicalJson, digest, type CanonicalValue } from '../../src/core/risk/canonical.js';
import type { TradeProposalV2 } from '../../src/core/domain/trading.js';
import { dataset, flat, policy } from '../support/backtest-fixtures.js';
import { Decimal } from '../../src/core/money/decimal.js';

const data = dataset({ SPY: Array.from({ length: 120 }, (_, index) => flat(String(100 + index))) });
const fallingData = dataset({
  SPY: Array.from({ length: 120 }, (_, index) => flat(String(220 - index))),
});
function decision(proposal: TradeProposalV2): StoredDecision {
  const base: Omit<StoredDecision, 'recordHash'> = {
    decisionId: 'd1',
    decidedAt: '2026-12-15T15:00:00Z',
    outcome: 'APPROVED',
    reasons: [],
    attribution: {
      proposalId: proposal.id,
      strategyId: proposal.strategyId,
      agentId: null,
      initiatingEventId: proposal.initiatingEventId,
      correlationId: proposal.correlationId,
      symbol: 'SPY',
      side: proposal.side,
    },
    policyVersion: 'm04-risk-policy-v1',
    configHash: policy().configHash,
    snapshotDigest: null,
    proposalJson: canonicalJson(proposal as unknown as CanonicalValue),
    snapshotJson: null,
    computed: {},
  };
  return {
    ...base,
    recordHash: digest({
      decisionId: base.decisionId,
      decidedAt: base.decidedAt,
      outcome: base.outcome,
      reasons: base.reasons,
      attribution: { ...base.attribution },
      policyVersion: base.policyVersion,
      configHash: base.configHash,
      snapshotDigest: base.snapshotDigest,
      proposalJson: base.proposalJson,
      snapshotJson: base.snapshotJson,
      computed: {},
    }),
  };
}
function fixture() {
  let stored: StoredDecision | null = null;
  let stopped = false;
  const requests = new Map<string, unknown>();
  const store = {
    acquireCycle: vi.fn(() => true),
    completedCycleExists: vi.fn(() => false),
    releaseCycle: vi.fn(),
    isStopped: () => stopped,
    requestExistsForDecision: () => false,
    persistAuthorized: (request: unknown) => requests.set('request', request),
    recordCycle: vi.fn(),
    latestTarget: () => null,
  } as unknown as ExecutionStore;
  const risk = {
    status: () => ({ degraded: false }),
    observeAccount: () => ({ recorded: true, killSwitchLatched: false }),
    evaluate: (proposal: unknown) => {
      stored = decision(proposal as TradeProposalV2);
      return {
        version: 2,
        proposalId: (proposal as TradeProposalV2).id,
        decisionRecordId: 'd1' as never,
        outcome: 'APPROVED',
        reasons: [],
        policyVersion: 'm04-risk-policy-v1',
        configHash: policy().configHash,
        snapshotDigest: null,
        decidedAt: '2026-12-15T15:00:00Z',
        recorded: true,
      };
    },
    resource: {
      name: 'risk',
      initialize: () => Promise.resolve(),
      dispose: () => Promise.resolve(),
    },
  } as RiskManagement;
  return {
    store,
    risk,
    read: () => stored,
    setStopped: () => {
      stopped = true;
    },
    requests,
  };
}
const input = {
  now: '2026-12-15T15:00:00Z',
  sessionOpenAt: '2026-12-15T14:30:00Z',
  dataset: data,
  account: {
    status: 'ACTIVE',
    currency: 'USD',
    cash: '100000',
    equity: '100000',
    portfolioValue: '100000',
    buyingPower: '100000',
    tradingBlocked: false,
    accountBlocked: false,
    transfersBlocked: false,
    lastEquity: '100000',
  },
  positions: [],
  openOrders: [],
  latestTrade: {
    provider: 'alpaca',
    feed: 'iex',
    symbol: 'SPY',
    observedAt: '2026-12-15T15:00:00Z',
    receivedAt: '2026-12-15T15:00:00Z',
    tradePrice: '219',
    size: '1',
  },
  clock: {
    observedAt: '2026-12-15T15:00:00Z',
    isOpen: true,
    nextOpen: '2026-12-16T14:30:00Z',
    nextClose: '2026-12-15T21:00:00Z',
  },
} as const;
const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});
describe('whole paper trading cycle', () => {
  it('risk-gates, persists, and submits a strategy order', async () => {
    const f = fixture();
    const submit = vi.fn(() => Promise.resolve({} as never));
    const cycle = createTradingCycle({
      store: f.store,
      risk: f.risk,
      riskState: () => ({ armed: true, killSwitchLatched: false }),
      readDecision: f.read,
      policy: policy(),
      authorizationMaxAgeSeconds: '30',
      openDelayMinutes: '15',
      closeGuardMinutes: '60',
      strategyBudgetUsd: '100000',
      limitBandBps: '50',
      setEvaluationTime: vi.fn(),
      submit,
      reconcileSubmitting: () => Promise.resolve(),
      refreshSubmitted: () => Promise.resolve([]),
      refreshState: () => Promise.resolve(input),
      expectedQuantity: () => '0',
      newId: (() => {
        let i = 0;
        return () => `id-${String(++i)}`;
      })(),
    });
    const result = await cycle(input);
    expect(result).toMatchObject({ outcome: 'COMPLETED', submitted: '1' });
    expect(f.requests.size).toBe(1);
    expect(submit).toHaveBeenCalledTimes(1);
  });
  it('turns a bearish signal flip into a whole-share sell', async () => {
    const f = fixture();
    const bearishInput = {
      ...input,
      dataset: fallingData,
      positions: [
        {
          symbol: 'SPY',
          quantity: '10',
          side: 'long' as const,
          averageEntryPrice: '200',
          marketValue: '1000',
          unrealizedProfitLoss: '0',
        },
      ],
    };
    const cycle = createTradingCycle({
      store: f.store,
      risk: f.risk,
      riskState: () => ({ armed: true, killSwitchLatched: false }),
      readDecision: f.read,
      policy: policy(),
      authorizationMaxAgeSeconds: '30',
      openDelayMinutes: '15',
      closeGuardMinutes: '60',
      strategyBudgetUsd: '100000',
      limitBandBps: '50',
      setEvaluationTime: vi.fn(),
      submit: () => Promise.resolve({ id: 'provider' } as never),
      reconcileSubmitting: () => Promise.resolve(),
      refreshSubmitted: () => Promise.resolve([]),
      refreshState: () => Promise.resolve(bearishInput),
      expectedQuantity: () => '10',
      newId: () => 'request-or-proposal',
    });
    await expect(cycle(bearishInput)).resolves.toMatchObject({ outcome: 'COMPLETED' });
    expect(f.requests.get('request')).toMatchObject({ order: { side: 'SELL', quantity: '10' } });
  });
  it('fails before any order when stopped, closed, or lock held', async () => {
    const f = fixture();
    f.setStopped();
    const base = {
      store: f.store,
      risk: f.risk,
      riskState: () => ({ armed: true, killSwitchLatched: false }),
      readDecision: f.read,
      policy: policy(),
      authorizationMaxAgeSeconds: '30',
      openDelayMinutes: '15',
      closeGuardMinutes: '60',
      strategyBudgetUsd: '100000',
      limitBandBps: '50',
      setEvaluationTime: vi.fn(),
      submit: vi.fn(),
      reconcileSubmitting: vi.fn(),
      refreshSubmitted: vi.fn(),
      refreshState: () => Promise.resolve(input),
      expectedQuantity: () => '0',
    };
    expect(await createTradingCycle(base)(input)).toEqual({
      outcome: 'REFUSED',
      reason: 'TRADING_STOPPED',
    });
    vi.mocked(f.store.acquireCycle).mockReturnValue(false);
    expect(await createTradingCycle(base)(input)).toEqual({
      outcome: 'REFUSED',
      reason: 'LOCK_HELD',
    });
  });
  it('fails closed when risk is unarmed or the account cannot be observed, and outside the market window', async () => {
    const f = fixture();
    const options = {
      store: f.store,
      risk: f.risk,
      readDecision: f.read,
      policy: policy(),
      authorizationMaxAgeSeconds: '30',
      openDelayMinutes: '15',
      closeGuardMinutes: '60',
      strategyBudgetUsd: '100000',
      limitBandBps: '50',
      setEvaluationTime: vi.fn(),
      submit: vi.fn(),
      reconcileSubmitting: vi.fn(),
      refreshSubmitted: vi.fn(),
      refreshState: () => Promise.resolve(input),
      expectedQuantity: () => '0',
    };
    expect(
      await createTradingCycle({
        ...options,
        riskState: () => ({ armed: false, killSwitchLatched: false }),
      })(input),
    ).toMatchObject({ outcome: 'REFUSED', reason: 'RISK_UNAVAILABLE' });
    expect(
      await createTradingCycle({
        ...options,
        risk: {
          ...f.risk,
          observeAccount: () => ({ recorded: false, killSwitchLatched: true }),
        },
        riskState: () => ({ armed: true, killSwitchLatched: false }),
      })(input),
    ).toMatchObject({ outcome: 'REFUSED', reason: 'RISK_UNAVAILABLE' });
    expect(
      await createTradingCycle({
        ...options,
        riskState: () => ({ armed: true, killSwitchLatched: false }),
      })({ ...input, clock: { ...input.clock, isOpen: false } }),
    ).toMatchObject({ outcome: 'REFUSED', reason: 'MARKET_CLOSED' });
    expect(
      await createTradingCycle({
        ...options,
        riskState: () => ({ armed: true, killSwitchLatched: false }),
      })({ ...input, now: '2026-12-15T14:44:59Z' }),
    ).toMatchObject({ outcome: 'REFUSED', reason: 'OUTSIDE_WINDOW' });
    expect(
      await createTradingCycle({
        ...options,
        riskState: () => ({ armed: true, killSwitchLatched: false }),
      })({ ...input, now: '2026-12-15T20:00:01Z' }),
    ).toMatchObject({ outcome: 'REFUSED', reason: 'OUTSIDE_WINDOW' });
  });
  it('durably refuses a second completed cycle for the same session', async () => {
    const f = fixture();
    vi.mocked(f.store.completedCycleExists).mockReturnValue(true);
    const result = await createTradingCycle({
      store: f.store,
      risk: f.risk,
      riskState: () => ({ armed: true, killSwitchLatched: false }),
      readDecision: f.read,
      policy: policy(),
      authorizationMaxAgeSeconds: '30',
      openDelayMinutes: '15',
      closeGuardMinutes: '60',
      strategyBudgetUsd: '100000',
      limitBandBps: '50',
      setEvaluationTime: vi.fn(),
      submit: vi.fn(),
      reconcileSubmitting: vi.fn(),
      refreshSubmitted: vi.fn(),
      refreshState: () => Promise.resolve(input),
      expectedQuantity: () => '0',
    })(input);
    expect(result).toMatchObject({ outcome: 'REFUSED', reason: 'ALREADY_COMPLETED' });
  });
  it('uses post-refresh holdings and refuses foreign open orders', async () => {
    const f = fixture();
    const base = {
      store: f.store,
      risk: f.risk,
      riskState: () => ({ armed: true, killSwitchLatched: false }),
      readDecision: f.read,
      policy: policy(),
      authorizationMaxAgeSeconds: '30',
      openDelayMinutes: '15',
      closeGuardMinutes: '60',
      strategyBudgetUsd: '100000',
      limitBandBps: '50',
      setEvaluationTime: vi.fn(),
      submit: vi.fn(() => Promise.resolve({ id: 'provider' } as never)),
      reconcileSubmitting: vi.fn(),
      refreshSubmitted: vi.fn(() => Promise.resolve([])),
      expectedQuantity: () => '1',
    };
    const fresh = {
      ...input,
      positions: [
        {
          symbol: 'SPY',
          quantity: '1',
          side: 'long' as const,
          averageEntryPrice: '100',
          marketValue: '100',
          unrealizedProfitLoss: '0',
        },
      ],
    };
    await expect(
      createTradingCycle({ ...base, refreshState: () => Promise.resolve(fresh) })(input),
    ).resolves.toMatchObject({ outcome: 'COMPLETED' });
    await expect(
      createTradingCycle({
        ...base,
        expectedQuantity: () => '0',
        refreshState: () =>
          Promise.resolve({
            ...input,
            openOrders: [
              {
                clientOrderId: 'manual-order',
                symbol: 'SPY',
                side: 'BUY' as const,
                quantity: '1',
                limitPrice: null,
              },
            ],
          }),
      })(input),
    ).resolves.toMatchObject({ outcome: 'REFUSED', reason: 'FOREIGN_ORDER' });
  });
  it('stops the cycle and reports refusal when risk rejects an order', async () => {
    const f = fixture();
    const submit = vi.fn();
    const rejecting = {
      ...f.risk,
      evaluate: (proposal: TradeProposalV2) => ({
        version: 2 as const,
        proposalId: proposal.id,
        decisionRecordId: 'rejected' as never,
        outcome: 'REJECTED' as const,
        reasons: ['POSITION_LIMIT' as const],
        policyVersion: 'm04-risk-policy-v1',
        configHash: policy().configHash,
        snapshotDigest: null,
        decidedAt: input.now,
        recorded: true,
      }),
    } as RiskManagement;
    const result = await createTradingCycle({
      store: f.store,
      risk: rejecting,
      riskState: () => ({ armed: true, killSwitchLatched: false }),
      readDecision: () => null,
      policy: policy(),
      authorizationMaxAgeSeconds: '30',
      openDelayMinutes: '15',
      closeGuardMinutes: '60',
      strategyBudgetUsd: '100000',
      limitBandBps: '50',
      setEvaluationTime: vi.fn(),
      submit,
      reconcileSubmitting: vi.fn(),
      refreshSubmitted: () => Promise.resolve([]),
      refreshState: () => Promise.resolve(input),
      expectedQuantity: () => '0',
    })(input);
    expect(result).toMatchObject({ outcome: 'REFUSED', reason: 'AUTHORIZATION_REFUSED' });
    expect(submit).not.toHaveBeenCalled();
  });

  it('evaluates risk at the post-reconcile clock with the real M04 service (M06RR-01)', async () => {
    const root = mkdtempSync(join(tmpdir(), 'td-m06-cycle-risk-'));
    roots.push(root);
    const env = { ...ownerEnvironment, RISK_DECISION_DB_PATH: join(root, 'risk.db') };
    const riskConfig = loadRiskConfig(env);
    expect(
      runRiskControl(
        ['arm', '--actor', 'owner', '--reason', 'synthetic', '--confirm'],
        riskConfig,
        {
          write: () => undefined,
          now: () => input.now,
        },
      ),
    ).toBe(0);
    // The fresh snapshot is read 3 s after the first clock read: beyond M04's 2 s
    // future tolerance if the risk service still evaluated at the first read.
    const later = '2026-12-15T15:00:03Z';
    const snapshot = {
      ...input,
      clock: { ...input.clock, observedAt: later },
      latestTrade: { ...input.latestTrade, observedAt: later, receivedAt: later },
    };
    let evaluationNow: string = input.now;
    const silent = { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn(), fatal: vi.fn() };
    const risk = composeRiskManagement(riskConfig, loadConfig({}), silent, () => evaluationNow);
    const decisions = openRiskDecisionStore({
      path: env.RISK_DECISION_DB_PATH,
      maxBytes: riskConfig.decisionDbMaxBytes,
      retentionDays: riskConfig.retentionDays,
    });
    const f = fixture();
    const submit = vi.fn(() => Promise.resolve({ id: 'provider' } as never));
    try {
      const result = await createTradingCycle({
        store: f.store,
        risk,
        riskState: () => ({ armed: true, killSwitchLatched: false }),
        readDecision: (id) => decisions.readDecision(id),
        policy: riskConfig,
        authorizationMaxAgeSeconds: '30',
        openDelayMinutes: '15',
        closeGuardMinutes: '60',
        strategyBudgetUsd: '100000',
        limitBandBps: '50',
        setEvaluationTime: (instant) => {
          evaluationNow = instant;
        },
        submit,
        reconcileSubmitting: () => Promise.resolve(),
        refreshSubmitted: () => Promise.resolve([]),
        refreshState: () => Promise.resolve(snapshot),
        expectedQuantity: () => '0',
      })(input);
      expect(result).toMatchObject({ outcome: 'COMPLETED', submitted: '1', reasons: [] });
      expect(submit).toHaveBeenCalledTimes(1);
    } finally {
      decisions.close();
      await risk.resource.dispose();
    }
  });
  it('sizes and risk-checks from the post-reconcile snapshot, not the first read', async () => {
    const f = fixture();
    let proposal: TradeProposalV2 | undefined;
    let riskInputs: RiskMarketInputs | undefined;
    const capturing = {
      ...f.risk,
      evaluate: (p: unknown, i: unknown) => {
        proposal = p as TradeProposalV2;
        riskInputs = i as RiskMarketInputs;
        return f.risk.evaluate(p, i);
      },
    };
    const freshAccount = {
      ...input.account,
      cash: '50000',
      equity: '50000',
      portfolioValue: '50000',
    };
    const snapshot = {
      ...input,
      account: freshAccount,
      positions: [
        {
          symbol: 'SPY',
          quantity: '1',
          side: 'long' as const,
          averageEntryPrice: '200',
          marketValue: '200',
          unrealizedProfitLoss: '0',
        },
      ],
    };
    const result = await createTradingCycle({
      store: f.store,
      risk: capturing,
      riskState: () => ({ armed: true, killSwitchLatched: false }),
      readDecision: f.read,
      policy: policy(),
      authorizationMaxAgeSeconds: '30',
      openDelayMinutes: '15',
      closeGuardMinutes: '60',
      strategyBudgetUsd: '100000',
      limitBandBps: '50',
      setEvaluationTime: vi.fn(),
      submit: () => Promise.resolve({ id: 'provider' } as never),
      reconcileSubmitting: () => Promise.resolve(),
      refreshSubmitted: () => Promise.resolve([]),
      refreshState: () => Promise.resolve(snapshot),
      expectedQuantity: () => '1',
    })(input);
    expect(result).toMatchObject({ outcome: 'COMPLETED', submitted: '1' });
    // Fresh snapshot: 50,000 x 0.99 / 220.10 = 224 wanted, 1 held, so buy 223. The first
    // read would give 449 (its 100,000 equity) or 224 (its empty holdings).
    expect(proposal).toMatchObject({ side: 'BUY', quantity: '223' });
    expect(riskInputs?.account.summary).toEqual(freshAccount);
    expect(riskInputs?.positions.items).toEqual(snapshot.positions);
  });
  it('caps a buy by the fresh snapshot cash, not the first-read cash (M06R2-01)', async () => {
    const f = fixture();
    let proposal: TradeProposalV2 | undefined;
    const capturing = {
      ...f.risk,
      evaluate: (p: unknown, i: unknown) => {
        proposal = p as TradeProposalV2;
        return f.risk.evaluate(p, i);
      },
    };
    // Same equity as the first read, but most of it is now held SPY: only 5,000
    // cash remains (4,000 above the 1% reserve). The first read had 100,000 cash.
    const snapshot = {
      ...input,
      account: { ...input.account, cash: '5000' },
      positions: [
        {
          symbol: 'SPY',
          quantity: '400',
          side: 'long' as const,
          averageEntryPrice: '219',
          marketValue: '87600',
          unrealizedProfitLoss: '0',
        },
      ],
    };
    const result = await createTradingCycle({
      store: f.store,
      risk: capturing,
      riskState: () => ({ armed: true, killSwitchLatched: false }),
      readDecision: f.read,
      policy: policy(),
      authorizationMaxAgeSeconds: '30',
      openDelayMinutes: '15',
      closeGuardMinutes: '60',
      strategyBudgetUsd: '100000',
      limitBandBps: '50',
      setEvaluationTime: vi.fn(),
      submit: () => Promise.resolve({ id: 'provider' } as never),
      reconcileSubmitting: () => Promise.resolve(),
      refreshSubmitted: () => Promise.resolve([]),
      refreshState: () => Promise.resolve(snapshot),
      expectedQuantity: () => '400',
    })(input);
    expect(result).toMatchObject({ outcome: 'COMPLETED', submitted: '1' });
    expect(proposal?.side).toBe('BUY');
    const quantity = Decimal.parse(proposal?.quantity ?? '0');
    const limit = Decimal.parse(proposal?.limitPrice ?? '0');
    expect(quantity.isPositive()).toBe(true);
    // Affordable from the fresh cash above the reserve; the first read's 100,000
    // cash would have bought the full 49 shares still wanted.
    expect(quantity.multiply(limit).compare(Decimal.parse('4000'))).toBeLessThanOrEqual(0);
  });
  it('reconciles uncertain submissions before reading the fresh snapshot', async () => {
    const f = fixture();
    const calls: string[] = [];
    await createTradingCycle({
      store: f.store,
      risk: f.risk,
      riskState: () => ({ armed: true, killSwitchLatched: false }),
      readDecision: f.read,
      policy: policy(),
      authorizationMaxAgeSeconds: '30',
      openDelayMinutes: '15',
      closeGuardMinutes: '60',
      strategyBudgetUsd: '100000',
      limitBandBps: '50',
      setEvaluationTime: (instant) => calls.push(`evaluate-at ${instant}`),
      submit: () => {
        calls.push('submit');
        return Promise.resolve({ id: 'provider' } as never);
      },
      reconcileSubmitting: () => {
        calls.push('reconcileSubmitting');
        return Promise.resolve();
      },
      refreshSubmitted: () => {
        calls.push('refreshSubmitted');
        return Promise.resolve([]);
      },
      refreshState: () => {
        calls.push('refreshState');
        return Promise.resolve(input);
      },
      expectedQuantity: () => '0',
    })(input);
    expect(calls).toEqual([
      'reconcileSubmitting',
      'refreshSubmitted',
      'refreshState',
      `evaluate-at ${input.clock.observedAt}`,
      'submit',
    ]);
  });
  it('refuses when the fresh clock shows the market closed', async () => {
    const f = fixture();
    const submit = vi.fn();
    const result = await createTradingCycle({
      store: f.store,
      risk: f.risk,
      riskState: () => ({ armed: true, killSwitchLatched: false }),
      readDecision: f.read,
      policy: policy(),
      authorizationMaxAgeSeconds: '30',
      openDelayMinutes: '15',
      closeGuardMinutes: '60',
      strategyBudgetUsd: '100000',
      limitBandBps: '50',
      setEvaluationTime: vi.fn(),
      submit,
      reconcileSubmitting: () => Promise.resolve(),
      refreshSubmitted: () => Promise.resolve([]),
      refreshState: () => Promise.resolve({ ...input, clock: { ...input.clock, isOpen: false } }),
      expectedQuantity: () => '0',
    })(input);
    expect(result).toEqual({ outcome: 'REFUSED', reason: 'MARKET_CLOSED' });
    expect(submit).not.toHaveBeenCalled();
  });
  it('stops with SUBMISSION_UNCERTAIN when a submission throws', async () => {
    const f = fixture();
    const result = await createTradingCycle({
      store: f.store,
      risk: f.risk,
      riskState: () => ({ armed: true, killSwitchLatched: false }),
      readDecision: f.read,
      policy: policy(),
      authorizationMaxAgeSeconds: '30',
      openDelayMinutes: '15',
      closeGuardMinutes: '60',
      strategyBudgetUsd: '100000',
      limitBandBps: '50',
      setEvaluationTime: vi.fn(),
      submit: () => Promise.reject(new Error('network')),
      reconcileSubmitting: () => Promise.resolve(),
      refreshSubmitted: () => Promise.resolve([]),
      refreshState: () => Promise.resolve(input),
      expectedQuantity: () => '0',
    })(input);
    expect(result).toEqual({ outcome: 'REFUSED', reason: 'SUBMISSION_UNCERTAIN' });
  });
  it('passes a stop set during reconciliation to the authorizer and submits nothing', async () => {
    const f = fixture();
    const submit = vi.fn();
    const result = await createTradingCycle({
      store: f.store,
      risk: f.risk,
      riskState: () => ({ armed: true, killSwitchLatched: false }),
      readDecision: f.read,
      policy: policy(),
      authorizationMaxAgeSeconds: '30',
      openDelayMinutes: '15',
      closeGuardMinutes: '60',
      strategyBudgetUsd: '100000',
      limitBandBps: '50',
      setEvaluationTime: vi.fn(),
      submit,
      reconcileSubmitting: () => {
        f.setStopped();
        return Promise.resolve();
      },
      refreshSubmitted: () => Promise.resolve([]),
      refreshState: () => Promise.resolve(input),
      expectedQuantity: () => '0',
    })(input);
    expect(result).toEqual({ outcome: 'REFUSED', reason: 'AUTHORIZATION_REFUSED' });
    expect(submit).not.toHaveBeenCalled();
    expect(f.requests.size).toBe(0);
  });
  it('refuses an own open order whose shape is incomplete', async () => {
    const f = fixture();
    const result = await createTradingCycle({
      store: f.store,
      risk: f.risk,
      riskState: () => ({ armed: true, killSwitchLatched: false }),
      readDecision: f.read,
      policy: policy(),
      authorizationMaxAgeSeconds: '30',
      openDelayMinutes: '15',
      closeGuardMinutes: '60',
      strategyBudgetUsd: '100000',
      limitBandBps: '50',
      setEvaluationTime: vi.fn(),
      submit: vi.fn(),
      reconcileSubmitting: () => Promise.resolve(),
      refreshSubmitted: () => Promise.resolve([]),
      refreshState: () =>
        Promise.resolve({
          ...input,
          openOrders: [
            {
              clientOrderId: `td6-${'a'.repeat(40)}`,
              symbol: 'SPY',
              side: 'BUY' as const,
              quantity: null,
              limitPrice: '219.00',
            },
          ],
        }),
      expectedQuantity: () => '0',
    })(input);
    expect(result).toEqual({ outcome: 'REFUSED', reason: 'RECONCILE_MISMATCH' });
  });
});
