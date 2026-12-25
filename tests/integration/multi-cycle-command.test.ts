import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { composeRiskManagement } from '../../src/app/composition-root.js';
import { mapStage2OpenOrders, runMultiCycleCommand } from '../../src/app/multi-cycle-command.js';
import { runRiskControl } from '../../src/app/risk-control-command.js';
import { loadConfig, ConfigurationError } from '../../src/config/config.js';
import type { ExecutionConfig } from '../../src/config/execution-config.js';
import { loadRiskConfig } from '../../src/config/risk-config.js';
import type { Strategy } from '../../src/core/backtest/strategy.js';
import type {
  BrokerageReader,
  HistoricalBar,
  MarketDataReader,
} from '../../src/core/contracts/provider-readers.js';
import type { ExecutionRequest } from '../../src/core/domain/trading.js';
import type { PaperOrderPort, ProviderOrder } from '../../src/core/execution/contracts.js';
import { openStage2ExecutionStore } from '../../src/infrastructure/execution/sqlite-stage2-store.js';
import {
  openRiskDecisionStore,
  openRiskOwnerControl,
} from '../../src/infrastructure/risk/sqlite-decision-store.js';
import { weekdays } from '../support/backtest-fixtures.js';
import { ownerEnvironment } from '../support/risk-fixtures.js';

// Tuesday 2026-12-15, inside the open-delay / close-guard window.
const FIRST = '2026-12-15T15:00:00Z';
const universe = ['AAA', 'BBB', 'CCC', 'DDD', 'EEE'];
const sectors = new Map([
  ['AAA', 'Information Technology'],
  ['BBB', 'Information Technology'],
  ['CCC', 'Information Technology'],
  ['DDD', 'Information Technology'],
  ['EEE', 'Energy'],
]);
const execution: ExecutionConfig = {
  databasePath: 'unused',
  maxBytes: 64 * 1024 * 1024,
  retentionDays: 3650,
  authorizationMaxAgeSeconds: '30',
  openDelayMinutes: '15',
  closeGuardMinutes: '60',
  limitBandBps: '50',
  strategyBudgetUsd: '100000',
};
const sessions = weekdays(30, '2026-11-02');
const barsFor = (symbol: string): HistoricalBar[] =>
  sessions.map((date) => ({
    provider: 'alpaca',
    feed: 'iex',
    symbol,
    observedAt: `${date}T05:00:00Z`,
    receivedAt: `${date}T05:00:00Z`,
    open: '100',
    high: '100',
    low: '100',
    close: '100',
    volume: '1000',
  }));

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

interface Options {
  readonly env?: Record<string, string>;
  readonly openOrders?: readonly ProviderOrder[];
}

function harness(options: Options = {}) {
  const root = mkdtempSync(join(tmpdir(), 'td-m10-command-'));
  roots.push(root);
  const riskConfig = loadRiskConfig({
    ...ownerEnvironment,
    RISK_ALLOWED_SYMBOLS: universe.join(','),
    RISK_MAX_POSITIONS: '12',
    RISK_RATE_GLOBAL_MAX: '25',
    RISK_SELL_HELD_OUTSIDE_ALLOW_LIST: 'true',
    RISK_DECISION_DB_PATH: join(root, 'risk.db'),
    ...options.env,
  });
  expect(
    runRiskControl(['arm', '--actor', 'owner', '--reason', 'synthetic', '--confirm'], riskConfig, {
      write: () => undefined,
      now: () => '2026-12-14T15:00:00Z',
    }),
  ).toBe(0);
  const storeOptions = {
    path: riskConfig.decisionDbPath,
    maxBytes: riskConfig.decisionDbMaxBytes,
    retentionDays: riskConfig.retentionDays,
  };
  const decisions = openRiskDecisionStore(storeOptions);
  const control = openRiskOwnerControl(storeOptions);
  const store = openStage2ExecutionStore({
    path: join(root, 'stage2.db'),
    maxBytes: execution.maxBytes,
    retentionDays: execution.retentionDays,
  });
  let inFlight = 0;
  let peak = 0;
  const tracked = async <T>(value: T): Promise<T> => {
    inFlight++;
    peak = Math.max(peak, inFlight);
    await Promise.resolve();
    await Promise.resolve();
    inFlight--;
    return value;
  };
  const clock = {
    observedAt: FIRST,
    isOpen: true,
    nextOpen: '2026-12-16T14:30:00Z',
    nextClose: '2026-12-15T21:00:00Z',
  };
  const getAccount = vi.fn(() =>
    Promise.resolve({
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
      multiplier: '1',
    }),
  );
  const brokerage: BrokerageReader = {
    provider: 'alpaca',
    getAccount,
    getPositions: () => Promise.resolve([]),
    getMarketClock: () => Promise.resolve(clock),
  };
  const barRequests: string[] = [];
  const tradeRequests: string[] = [];
  const marketData: MarketDataReader = {
    provider: 'alpaca',
    feed: 'iex',
    getLatestQuote: () => Promise.resolve(null),
    getLatestTrade: (symbol) => {
      tradeRequests.push(symbol);
      return tracked({
        provider: 'alpaca',
        feed: 'iex',
        symbol,
        observedAt: FIRST,
        receivedAt: FIRST,
        tradePrice: '100',
        size: '1',
      });
    },
    getHistoricalBars: (request) => {
      barRequests.push(request.symbol);
      return tracked({
        bars: request.symbol === 'DDD' ? [] : barsFor(request.symbol),
        nextPageToken: null,
      });
    },
  };
  const submit = vi.fn((request: ExecutionRequest): Promise<ProviderOrder> =>
    Promise.resolve({
      id: `p-${request.id}`,
      clientOrderId: request.clientOrderId,
      symbol: request.order.symbol,
      side: request.order.side === 'BUY' ? 'buy' : 'sell',
      quantity: request.order.quantity,
      filledQuantity: '0',
      limitPrice: request.order.limitPrice,
      averageFillPrice: null,
      status: 'accepted',
      submittedAt: FIRST,
      filledAt: null,
    }),
  );
  const orders: PaperOrderPort = {
    submit,
    findByClientOrderId: () => Promise.resolve(null),
    list: vi.fn(() => Promise.resolve(options.openOrders ?? [])),
    cancel: () => Promise.resolve(),
  };
  const providerResource = {
    name: 'providers',
    initialize: vi.fn(() => Promise.resolve()),
    dispose: vi.fn(() => Promise.resolve()),
  };
  const riskDispose = vi.fn<() => Promise<void>>();
  const strategy: Strategy = {
    id: 'S-TEST',
    version: '1',
    parameters: {},
    decide: () => ({ weights: { AAA: '0.1', EEE: '0.1' }, rebalance: false }),
  };
  const lines: string[] = [];
  const silent = { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn(), fatal: vi.fn() };
  const run = () =>
    runMultiCycleCommand({
      brokerage,
      marketData,
      orders,
      providerResource,
      store,
      readDecision: (id) => decisions.readDecision(id),
      riskState: () => control.status(),
      composeRisk: (evaluationTime) => {
        const risk = composeRiskManagement(riskConfig, loadConfig({}), silent, evaluationTime);
        return {
          ...risk,
          resource: {
            ...risk.resource,
            dispose: async () => {
              await risk.resource.dispose();
              await riskDispose();
            },
          },
        };
      },
      policy: riskConfig,
      execution,
      strategy,
      universe,
      sectors,
      now: () => FIRST,
      write: (line) => lines.push(line),
    });
  const close = () => {
    decisions.close();
    control.close();
    store.close();
  };
  return {
    run,
    close,
    store,
    submit,
    providerResource,
    riskDispose,
    lines,
    barRequests,
    tradeRequests,
    getAccount,
    peak: () => peak,
  };
}

const owned = (overrides: Partial<ProviderOrder>): ProviderOrder => ({
  id: 'o',
  clientOrderId: `td10-${'a'.repeat(40)}`,
  symbol: 'AAA',
  side: 'buy',
  quantity: '10',
  filledQuantity: '4',
  limitPrice: '100',
  averageFillPrice: null,
  status: 'partially_filled',
  submittedAt: FIRST,
  filledAt: null,
  ...overrides,
});

describe('trade:cycle-multi command', () => {
  it('runs a cycle for the Stage 2 account with td10- orders and bounded concurrency', async () => {
    const h = harness();
    try {
      await expect(h.run()).resolves.toBe(0);
      expect(h.lines).toHaveLength(1);
      expect(JSON.parse(h.lines[0] ?? '')).toMatchObject({ outcome: 'COMPLETED' });
      const sent = h.submit.mock.calls.map(([request]) => request);
      expect(sent.map((request) => request.order.symbol).sort()).toEqual(['AAA', 'EEE']);
      for (const request of sent) {
        expect(request.clientOrderId).toMatch(/^td10-[0-9a-f]{40}$/);
        expect(request.portfolioId).toBe('paper-stage2');
        expect(request.order.side).toBe('BUY');
      }
      expect([...h.barRequests].sort()).toEqual(universe);
      expect(h.tradeRequests.length).toBeGreaterThan(0);
      expect(h.peak()).toBeGreaterThan(1);
      expect(h.peak()).toBeLessThanOrEqual(4);
      expect(h.providerResource.initialize).toHaveBeenCalledTimes(1);
      expect(h.providerResource.dispose).toHaveBeenCalledTimes(1);
      expect(h.riskDispose).toHaveBeenCalledTimes(1);
    } finally {
      h.close();
    }
  });

  it.each([
    ['an allow-list that is not the universe', { RISK_ALLOWED_SYMBOLS: 'AAA,BBB' }],
    ['SELL-only off', { RISK_SELL_HELD_OUTSIDE_ALLOW_LIST: 'false' }],
    ['too few positions', { RISK_MAX_POSITIONS: '11' }],
    ['too few approvals per window', { RISK_RATE_GLOBAL_MAX: '19' }],
  ])('refuses %s before any provider call', async (_name, env) => {
    const h = harness({ env });
    try {
      await expect(h.run()).rejects.toBeInstanceOf(ConfigurationError);
      expect(h.providerResource.initialize).not.toHaveBeenCalled();
      expect(h.getAccount).not.toHaveBeenCalled();
      expect(h.barRequests).toEqual([]);
      expect(h.submit).not.toHaveBeenCalled();
    } finally {
      h.close();
    }
  });

  it('refuses fail-closed on an owned open order with an incomplete shape and still disposes', async () => {
    const h = harness({ openOrders: [owned({ limitPrice: null })] });
    try {
      await expect(h.run()).resolves.toBe(1);
      expect(JSON.parse(h.lines[0] ?? '')).toEqual({
        outcome: 'REFUSED',
        reason: 'SUBMISSION_UNCERTAIN',
      });
      expect(h.submit).not.toHaveBeenCalled();
      expect(h.providerResource.dispose).toHaveBeenCalledTimes(1);
      expect(h.riskDispose).toHaveBeenCalledTimes(1);
    } finally {
      h.close();
    }
  });
});

describe('mapStage2OpenOrders', () => {
  it('maps remaining quantity and side, and passes foreign orders through', () => {
    expect(
      mapStage2OpenOrders([
        owned({}),
        owned({ clientOrderId: 'td6-x', quantity: null, side: null, limitPrice: null }),
      ]),
    ).toEqual([
      {
        clientOrderId: `td10-${'a'.repeat(40)}`,
        symbol: 'AAA',
        side: 'BUY',
        quantity: '6',
        limitPrice: '100',
      },
      { clientOrderId: 'td6-x', symbol: 'AAA', side: null, quantity: null, limitPrice: null },
    ]);
  });

  it.each([{ quantity: null }, { side: null }, { limitPrice: null }])(
    'refuses an owned order with %o',
    (overrides) => {
      expect(() => mapStage2OpenOrders([owned(overrides)])).toThrow('invalid shape');
    },
  );
});
