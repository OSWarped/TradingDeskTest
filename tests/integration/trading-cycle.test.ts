import { describe, expect, it, vi } from 'vitest';
import { createTradingCycle } from '../../src/app/trading-cycle.js';
import type { RiskManagement } from '../../src/app/risk-management.js';
import type { ExecutionStore } from '../../src/core/execution/contracts.js';
import type { StoredDecision } from '../../src/core/risk/contracts.js';
import { canonicalJson, digest, type CanonicalValue } from '../../src/core/risk/canonical.js';
import type { TradeProposalV2 } from '../../src/core/domain/trading.js';
import { dataset, flat, policy } from '../support/backtest-fixtures.js';

const data = dataset({ SPY: Array.from({ length: 120 }, (_, index) => flat(String(100 + index))) });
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
    releaseCycle: vi.fn(),
    isStopped: () => stopped,
    requestExistsForDecision: () => false,
    persistAuthorized: (request: unknown) => requests.set('request', request),
    recordCycle: vi.fn(),
  } as unknown as ExecutionStore;
  const risk = {
    status: () => ({ degraded: false }),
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
  expectedStrategyQuantity: '0',
} as const;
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
      submit,
      reconcileSubmitting: () => Promise.resolve(),
      refreshSubmitted: () => Promise.resolve([]),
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
      submit: vi.fn(),
      reconcileSubmitting: vi.fn(),
      refreshSubmitted: vi.fn(),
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
  it('fails closed when risk is unarmed or latched and outside the market window', async () => {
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
      submit: vi.fn(),
      reconcileSubmitting: vi.fn(),
      refreshSubmitted: vi.fn(),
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
        riskState: () => ({ armed: true, killSwitchLatched: true }),
      })(input),
    ).toMatchObject({ outcome: 'REFUSED', reason: 'RISK_UNAVAILABLE' });
    expect(
      await createTradingCycle({
        ...options,
        riskState: () => ({ armed: true, killSwitchLatched: false }),
      })({ ...input, clock: { ...input.clock, isOpen: false } }),
    ).toMatchObject({ outcome: 'REFUSED', reason: 'MARKET_CLOSED' });
  });
});
