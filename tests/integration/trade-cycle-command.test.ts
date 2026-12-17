import { mkdtempSync, rmSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { composeRiskManagement } from '../../src/app/composition-root.js';
import { runRiskControl } from '../../src/app/risk-control-command.js';
import { mapOpenOrders, runTradeCycleCommand } from '../../src/app/trade-cycle-command.js';
import { loadConfig } from '../../src/config/config.js';
import type { ExecutionConfig } from '../../src/config/execution-config.js';
import { loadRiskConfig } from '../../src/config/risk-config.js';
import type {
  AccountSummary,
  BrokerageReader,
  HistoricalBar,
  MarketClock,
  MarketDataReader,
  PortfolioPosition,
  StockTrade,
} from '../../src/core/contracts/provider-readers.js';
import type { ExecutionRequest } from '../../src/core/domain/trading.js';
import { clientOrderId } from '../../src/core/execution/authorizer.js';
import type { PaperOrderPort, ProviderOrder } from '../../src/core/execution/contracts.js';
import { openExecutionStore } from '../../src/infrastructure/execution/sqlite-execution-store.js';
import {
  openRiskDecisionStore,
  openRiskOwnerControl,
} from '../../src/infrastructure/risk/sqlite-decision-store.js';
import { weekdays } from '../support/backtest-fixtures.js';
import { ownerEnvironment } from '../support/risk-fixtures.js';

// Tuesday 2026-12-15: the session opened at 14:30Z and closes at 21:00Z, so
// 15:00Z is inside the 15-minute open delay / 60-minute close guard window.
const FIRST = '2026-12-15T15:00:00Z';
// The fresh post-reconcile snapshot is read 3 s later: beyond M04's 2 s future
// tolerance if risk still evaluated at the first clock read (M06RR-01).
const FRESH = '2026-12-15T15:00:03Z';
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
const account: AccountSummary = {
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
};
// 120 completed weekday sessions rising from 100 to 219, ending before FIRST,
// so S-TREND (SMA100) signals a long SPY position.
const sessions = weekdays(120, '2026-06-29');
const bars: HistoricalBar[] = sessions.map((date, index) => {
  const price = String(100 + index);
  return {
    provider: 'alpaca',
    feed: 'iex',
    symbol: 'SPY',
    observedAt: `${date}T05:00:00Z`,
    receivedAt: `${date}T05:00:00Z`,
    open: price,
    high: price,
    low: price,
    close: price,
    volume: '1000',
  };
});
const trade = (at: string, tradePrice = '219'): StockTrade => ({
  provider: 'alpaca',
  feed: 'iex',
  symbol: 'SPY',
  observedAt: at,
  receivedAt: at,
  tradePrice,
  size: '1',
});
const clock = (at: string, isOpen = true): MarketClock => ({
  observedAt: at,
  isOpen,
  nextOpen: '2026-12-16T14:30:00Z',
  nextClose: '2026-12-15T21:00:00Z',
});
const echo = (request: ExecutionRequest): ProviderOrder => ({
  id: 'provider-1',
  clientOrderId: request.clientOrderId,
  symbol: request.order.symbol,
  side: request.order.side === 'BUY' ? 'buy' : 'sell',
  quantity: request.order.quantity,
  filledQuantity: '0',
  limitPrice: request.order.limitPrice,
  averageFillPrice: null,
  status: 'accepted',
  submittedAt: FRESH,
  filledAt: null,
});
const order = (overrides: Partial<ProviderOrder>): ProviderOrder => ({
  id: 'o',
  clientOrderId: 'foreign',
  symbol: 'QQQ',
  side: 'buy',
  quantity: '10',
  filledQuantity: '0',
  limitPrice: '100',
  averageFillPrice: null,
  status: 'new',
  submittedAt: FIRST,
  filledAt: null,
  ...overrides,
});

// An earlier cycle's BUY of 5 SPY.
const earlier: ExecutionRequest = {
  id: 'earlier' as ExecutionRequest['id'],
  proposalId: 'p0' as ExecutionRequest['proposalId'],
  decisionRecordId: 'd0' as ExecutionRequest['decisionRecordId'],
  strategyId: 'S-TREND' as ExecutionRequest['strategyId'],
  initiatingEventId: 'e0' as ExecutionRequest['initiatingEventId'],
  correlationId: 'c0' as ExecutionRequest['correlationId'],
  portfolioId: 'paper-main' as ExecutionRequest['portfolioId'],
  mode: 'PAPER',
  authorizedAt: '2026-12-14T15:00:00Z',
  clientOrderId: clientOrderId('d0'),
  order: {
    symbol: 'SPY',
    side: 'BUY',
    quantity: '5',
    orderType: 'LIMIT',
    limitPrice: '200',
    timeInForce: 'DAY',
  },
};

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

interface Options {
  readonly clocks?: readonly MarketClock[];
  readonly latestTrade?: (call: number) => StockTrade | null;
  readonly getAccount?: () => Promise<AccountSummary>;
  /** Per-read results; the last entry repeats. The second read is the fresh snapshot. */
  readonly accounts?: readonly AccountSummary[];
  readonly positions?: readonly (readonly PortfolioPosition[])[];
  readonly openOrders?: readonly (readonly ProviderOrder[])[];
  readonly armed?: boolean;
  readonly find?: PaperOrderPort['findByClientOrderId'];
}
const nth = <T>(values: readonly T[], call: number): T => {
  const value = values[Math.min(call, values.length - 1)];
  if (value === undefined) throw new Error('empty fixture sequence');
  return value;
};
function harness(options: Options = {}) {
  const root = mkdtempSync(join(tmpdir(), 'td-m06-command-'));
  roots.push(root);
  const environment = { ...ownerEnvironment, RISK_DECISION_DB_PATH: join(root, 'risk.db') };
  const riskConfig = loadRiskConfig(environment);
  if (options.armed !== false)
    expect(
      runRiskControl(
        ['arm', '--actor', 'owner', '--reason', 'synthetic', '--confirm'],
        riskConfig,
        {
          write: () => undefined,
          now: () => FIRST,
        },
      ),
    ).toBe(0);
  const storeOptions = {
    path: riskConfig.decisionDbPath,
    maxBytes: riskConfig.decisionDbMaxBytes,
    retentionDays: riskConfig.retentionDays,
  };
  const decisions = openRiskDecisionStore(storeOptions);
  const control = openRiskOwnerControl(storeOptions);
  const executionPath = join(root, 'execution.db');
  const store = openExecutionStore({
    path: executionPath,
    maxBytes: execution.maxBytes,
    retentionDays: execution.retentionDays,
  });
  const clocks = options.clocks ?? [clock(FIRST), clock(FRESH)];
  let clockCalls = 0;
  let tradeCalls = 0;
  let accountCalls = 0;
  let positionCalls = 0;
  let listCalls = 0;
  const brokerage: BrokerageReader = {
    provider: 'alpaca',
    getAccount:
      options.getAccount ??
      (() => Promise.resolve(nth(options.accounts ?? [account], accountCalls++))),
    getPositions: () => Promise.resolve(nth(options.positions ?? [[]], positionCalls++)),
    getMarketClock: () =>
      Promise.resolve(clocks[Math.min(clockCalls++, clocks.length - 1)] ?? clock(FIRST)),
  };
  const marketData: MarketDataReader = {
    provider: 'alpaca',
    feed: 'iex',
    getLatestQuote: () => Promise.resolve(null),
    getLatestTrade: () => {
      const call = tradeCalls++;
      return Promise.resolve(
        options.latestTrade ? options.latestTrade(call) : trade(call === 0 ? FIRST : FRESH),
      );
    },
    getHistoricalBars: () => Promise.resolve({ bars, nextPageToken: null }),
  };
  const submit = vi.fn((request: ExecutionRequest) => Promise.resolve(echo(request)));
  const orders: PaperOrderPort = {
    submit,
    findByClientOrderId: vi.fn(options.find ?? (() => Promise.resolve(null))),
    list: vi.fn(() => Promise.resolve(nth(options.openOrders ?? [[]], listCalls++))),
    cancel: vi.fn(() => Promise.resolve()),
  };
  const providerResource = {
    name: 'providers',
    initialize: vi.fn(() => Promise.resolve()),
    dispose: vi.fn(() => Promise.resolve()),
  };
  const riskDispose = vi.fn<() => Promise<void>>();
  const evaluationTimes: string[] = [];
  const lines: string[] = [];
  const silent = { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn(), fatal: vi.fn() };
  const run = () =>
    runTradeCycleCommand({
      brokerage,
      marketData,
      orders,
      providerResource,
      store,
      readDecision: (id) => decisions.readDecision(id),
      riskState: () => control.status(),
      composeRisk: (evaluationTime) => {
        const risk = composeRiskManagement(riskConfig, loadConfig({}), silent, () => {
          const instant = evaluationTime();
          evaluationTimes.push(instant);
          return instant;
        });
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
      now: () => FRESH,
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
    executionPath,
    submit,
    providerResource,
    riskDispose,
    evaluationTimes,
    lines,
  };
}

describe('trade:cycle command', () => {
  it('runs a full cycle, evaluating risk at the fresh snapshot clock, and exits 0', async () => {
    const h = harness();
    try {
      await expect(h.run()).resolves.toBe(0);
      expect(h.lines).toHaveLength(1);
      expect(JSON.parse(h.lines[0] ?? '')).toMatchObject({ outcome: 'COMPLETED', submitted: '1' });
      expect(h.submit).toHaveBeenCalledTimes(1);
      const request = h.submit.mock.calls[0]?.[0];
      expect(request?.clientOrderId).toMatch(/^td6-[0-9a-f]{40}$/);
      expect(request?.order).toMatchObject({ symbol: 'SPY', side: 'BUY' });
      // The command wires the cycle's evaluation time into M04: it evaluated at
      // the fresh snapshot clock, never at the first read.
      expect(h.evaluationTimes.length).toBeGreaterThan(0);
      expect(new Set(h.evaluationTimes)).toEqual(new Set([FRESH]));
      expect(h.store.listRequests(['SUBMITTED'])).toHaveLength(1);
      expect(h.providerResource.initialize).toHaveBeenCalledTimes(1);
      expect(h.providerResource.dispose).toHaveBeenCalledTimes(1);
      expect(h.riskDispose).toHaveBeenCalledTimes(1);
    } finally {
      h.close();
    }
  });

  it('exits 1 and submits nothing when the cycle is refused (market closed)', async () => {
    const h = harness({ clocks: [clock(FIRST, false)] });
    try {
      await expect(h.run()).resolves.toBe(1);
      expect(h.lines.map((line) => JSON.parse(line) as unknown)).toEqual([
        { outcome: 'REFUSED', reason: 'MARKET_CLOSED' },
      ]);
      expect(h.submit).not.toHaveBeenCalled();
      expect(h.providerResource.dispose).toHaveBeenCalledTimes(1);
      expect(h.riskDispose).toHaveBeenCalledTimes(1);
    } finally {
      h.close();
    }
  });

  it('exits 1 when risk control is not armed', async () => {
    const h = harness({ armed: false });
    try {
      await expect(h.run()).resolves.toBe(1);
      expect(JSON.parse(h.lines[0] ?? '')).toMatchObject({
        outcome: 'REFUSED',
        reason: 'RISK_UNAVAILABLE',
      });
      expect(h.submit).not.toHaveBeenCalled();
    } finally {
      h.close();
    }
  });

  it('rejects without a result line when there is no latest SPY trade, and disposes', async () => {
    const h = harness({ latestTrade: () => null });
    try {
      await expect(h.run()).rejects.toThrow('No latest SPY trade');
      expect(h.lines).toEqual([]);
      expect(h.submit).not.toHaveBeenCalled();
      expect(h.providerResource.dispose).toHaveBeenCalledTimes(1);
      expect(h.riskDispose).toHaveBeenCalledTimes(1);
    } finally {
      h.close();
    }
  });

  it('fails closed when the fresh snapshot has no latest trade', async () => {
    const h = harness({ latestTrade: (call) => (call === 0 ? trade(FIRST) : null) });
    try {
      await expect(h.run()).resolves.toBe(1);
      expect(JSON.parse(h.lines[0] ?? '')).toMatchObject({ outcome: 'REFUSED' });
      expect(h.submit).not.toHaveBeenCalled();
    } finally {
      h.close();
    }
  });

  it('propagates a provider read failure after disposing both resources', async () => {
    const h = harness({ getAccount: () => Promise.reject(new Error('provider down')) });
    try {
      await expect(h.run()).rejects.toThrow('provider down');
      expect(h.lines).toEqual([]);
      expect(h.providerResource.dispose).toHaveBeenCalledTimes(1);
      expect(h.riskDispose).toHaveBeenCalledTimes(1);
    } finally {
      h.close();
    }
  });
});

describe('trade:cycle command fresh snapshot (A0R-02, A0R-03)', () => {
  const spy = (quantity: string): PortfolioPosition => ({
    symbol: 'SPY',
    quantity,
    side: 'long',
    averageEntryPrice: '200',
    marketValue: '1000',
    unrealizedProfitLoss: '0',
  });
  const cycleRecord = (h: ReturnType<typeof harness>) => {
    const cycles = (
      h.store.exportRecords().cycles as readonly { cycle_id: string; record_json: string }[]
    ).filter((cycle) => !cycle.cycle_id.endsWith(':target'));
    expect(cycles).toHaveLength(1);
    return JSON.parse(cycles[0]?.record_json ?? '{}') as Record<string, unknown>;
  };

  it('records the fresh account read, not the first read', async () => {
    const fresh = { ...account, cash: '60000', equity: '99000', portfolioValue: '99000' };
    const h = harness({ accounts: [account, fresh] });
    try {
      await expect(h.run()).resolves.toBe(0);
      expect(cycleRecord(h)).toMatchObject({
        accountSnapshot: { cash: '60000', equity: '99000', portfolioValue: '99000' },
      });
    } finally {
      h.close();
    }
  });

  it('reconciles against the fresh positions read, not the first read', async () => {
    const h = harness({ positions: [[], [spy('5')]] });
    try {
      await expect(h.run()).resolves.toBe(1);
      expect(JSON.parse(h.lines[0] ?? '')).toEqual({
        outcome: 'REFUSED',
        reason: 'RECONCILE_MISMATCH',
      });
      expect(h.submit).not.toHaveBeenCalled();
    } finally {
      h.close();
    }
  });

  it('refuses on a foreign order that appears only in the fresh open-orders read', async () => {
    const h = harness({ openOrders: [[], [order({})]] });
    try {
      await expect(h.run()).resolves.toBe(1);
      expect(JSON.parse(h.lines[0] ?? '')).toEqual({ outcome: 'REFUSED', reason: 'FOREIGN_ORDER' });
      expect(h.submit).not.toHaveBeenCalled();
    } finally {
      h.close();
    }
  });

  it('applies the drawdown rule to the fresh account read, not the first read', async () => {
    // From the first read the peak would be 100,000, and 85,000 would then latch.
    const fresh = { ...account, cash: '85000', equity: '85000', lastEquity: '85000' };
    const h = harness({ accounts: [account, fresh] });
    try {
      await expect(h.run()).resolves.toBe(0);
      expect(JSON.parse(h.lines[0] ?? '')).toMatchObject({ submitted: '1', reasons: [] });
    } finally {
      h.close();
    }
  });

  it('resolves uncertain submissions and refreshes active orders before trading', async () => {
    const earlier = (id: string): ExecutionRequest => ({
      id: id as ExecutionRequest['id'],
      proposalId: `p-${id}` as ExecutionRequest['proposalId'],
      decisionRecordId: `d-${id}` as ExecutionRequest['decisionRecordId'],
      strategyId: 'S-TREND' as ExecutionRequest['strategyId'],
      initiatingEventId: 'e0' as ExecutionRequest['initiatingEventId'],
      correlationId: 'c0' as ExecutionRequest['correlationId'],
      portfolioId: 'paper-main' as ExecutionRequest['portfolioId'],
      mode: 'PAPER',
      authorizedAt: '2026-12-14T15:00:00Z',
      clientOrderId: clientOrderId(`d-${id}`),
      order: {
        symbol: 'SPY',
        side: 'BUY',
        quantity: '5',
        orderType: 'LIMIT',
        limitPrice: '200',
        timeInForce: 'DAY',
      },
    });
    const active = earlier('active');
    const h = harness({
      positions: [[spy('5')]],
      find: (id) =>
        Promise.resolve(
          id === active.clientOrderId
            ? { ...echo(active), id: 'provider-0', filledQuantity: '5', status: 'filled' }
            : null,
        ),
    });
    h.store.persistAuthorized(earlier('uncertain'), '{}');
    h.store.persistAuthorized(active, '{}');
    h.store.markSubmitted('active', 'provider-0', '2026-12-14T15:00:01Z');
    try {
      await expect(h.run()).resolves.toBe(0);
      expect(h.store.readRequest('uncertain')?.state).toBe('NOT_SUBMITTED');
      expect(h.store.expectedQuantity('SPY')).toBe('5');
    } finally {
      h.close();
    }
  });

  it('reconciles a held position against the quantity the store recorded', async () => {
    const h = harness({ positions: [[spy('5')]] });
    // The earlier BUY of 5 SPY, filled.
    h.store.persistAuthorized(earlier, '{}');
    h.store.markSubmitted('earlier', 'provider-0', '2026-12-14T15:00:01Z');
    h.store.appendOrderState(
      'earlier',
      {
        ...echo(earlier),
        id: 'provider-0',
        filledQuantity: '5',
        averageFillPrice: '200',
        status: 'filled',
        filledAt: '2026-12-14T15:00:02Z',
      },
      '2026-12-14T15:00:02Z',
    );
    try {
      expect(h.store.expectedQuantity('SPY')).toBe('5');
      await expect(h.run()).resolves.toBe(0);
      expect(JSON.parse(h.lines[0] ?? '')).toMatchObject({ outcome: 'COMPLETED' });
    } finally {
      h.close();
    }
  });
});

describe('trade:cycle command follow-up (C9R-01, C9R-03)', () => {
  const recorded = (h: ReturnType<typeof harness>) => {
    const cycles = (
      h.store.exportRecords().cycles as readonly { cycle_id: string; record_json: string }[]
    ).filter((cycle) => !cycle.cycle_id.endsWith(':target'));
    expect(cycles).toHaveLength(1);
    return JSON.parse(cycles[0]?.record_json ?? '{}') as Record<string, unknown>;
  };

  it('fails as a store error on a corrupt order record, even when the market is closed', async () => {
    const h = harness({ clocks: [clock(FIRST, false)] });
    h.store.persistAuthorized(earlier, '{}');
    const raw = new DatabaseSync(h.executionPath);
    try {
      raw
        .prepare(
          'INSERT INTO order_events(request_id,observed_at,observed_at_ns,order_json) VALUES(?,?,?,?)',
        )
        .run('earlier', '2026-12-14T15:00:02Z', 1_765_724_402_000_000_000n, '{"status":"new"}');
    } finally {
      raw.close();
    }
    try {
      await expect(h.run()).rejects.toThrow('Execution store failure: state');
      expect(h.lines).toEqual([]);
      expect(h.store.exportRecords().cycles).toEqual([]);
      expect(h.providerResource.dispose).toHaveBeenCalledTimes(1);
      expect(h.riskDispose).toHaveBeenCalledTimes(1);
    } finally {
      h.close();
    }
  });

  it('uses the fresh latest trade as the reference price', async () => {
    const h = harness({
      latestTrade: (call) => (call === 0 ? trade(FIRST, '219') : trade(FRESH, '218')),
    });
    try {
      await expect(h.run()).resolves.toBe(0);
      expect(recorded(h)).toMatchObject({ referencePrice: '218' });
    } finally {
      h.close();
    }
  });

  it.each(['tradingBlocked', 'accountBlocked'] as const)(
    'refuses with ACCOUNT_BLOCKED when only the fresh account read has %s',
    async (flag) => {
      const h = harness({ accounts: [account, { ...account, [flag]: true }] });
      try {
        await expect(h.run()).resolves.toBe(1);
        expect(JSON.parse(h.lines[0] ?? '')).toEqual({
          outcome: 'REFUSED',
          reason: 'AUTHORIZATION_REFUSED',
        });
        expect(recorded(h)).toMatchObject({ reasons: ['ACCOUNT_BLOCKED'] });
        expect(h.submit).not.toHaveBeenCalled();
      } finally {
        h.close();
      }
    },
  );

  it('ages the reference trade by the fresh read, not the first read', async () => {
    // The first-read trade is two minutes old: past M04's 60 s market-data
    // limit if the cycle used its timestamp. The fresh trade is current.
    const stale = '2026-12-15T14:58:00Z';
    const h = harness({
      latestTrade: (call) => (call === 0 ? trade(stale) : trade(FRESH)),
    });
    try {
      await expect(h.run()).resolves.toBe(0);
      expect(h.submit).toHaveBeenCalledTimes(1);
    } finally {
      h.close();
    }
  });

  it('reports non-strategy positions from the fresh positions read', async () => {
    const qqq: PortfolioPosition = {
      symbol: 'QQQ',
      quantity: '1',
      side: 'long',
      averageEntryPrice: '400',
      marketValue: '400',
      unrealizedProfitLoss: '0',
    };
    const h = harness({ positions: [[], [qqq]] });
    try {
      await expect(h.run()).resolves.toBe(0);
      expect(recorded(h)).toMatchObject({ reconcile: { foreignSymbols: ['QQQ'] } });
    } finally {
      h.close();
    }
  });
});

describe('open order mapping', () => {
  it('maps side and remaining (unfilled) quantity', () => {
    expect(
      mapOpenOrders([
        order({ clientOrderId: `td6-${'a'.repeat(40)}`, symbol: 'SPY', side: 'sell' }),
        order({ quantity: '10', filledQuantity: '3.5' }),
      ]),
    ).toEqual([
      {
        clientOrderId: `td6-${'a'.repeat(40)}`,
        symbol: 'SPY',
        side: 'SELL',
        quantity: '10',
        limitPrice: '100',
      },
      { clientOrderId: 'foreign', symbol: 'QQQ', side: 'BUY', quantity: '6.5', limitPrice: '100' },
    ]);
  });

  it('keeps incomplete foreign orders as nulls', () => {
    expect(
      mapOpenOrders([order({ side: null, quantity: null, limitPrice: null, symbol: '' })]),
    ).toEqual([
      { clientOrderId: 'foreign', symbol: '', side: null, quantity: null, limitPrice: null },
    ]);
  });

  it.each([
    ['quantity', { quantity: null }],
    ['side', { side: null }],
    ['limit price', { limitPrice: null }],
  ] as const)('refuses an owned order without a %s', (_name, overrides) => {
    expect(() =>
      mapOpenOrders([order({ clientOrderId: `td6-${'b'.repeat(40)}`, ...overrides })]),
    ).toThrow('Owned order has an invalid shape');
  });
});
