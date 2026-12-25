import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { composeRiskManagement } from '../../src/app/composition-root.js';
import { createMultiTradingCycle, type MultiSnapshot } from '../../src/app/multi-trading-cycle.js';
import { runRiskControl } from '../../src/app/risk-control-command.js';
import { loadConfig } from '../../src/config/config.js';
import { loadRiskConfig } from '../../src/config/risk-config.js';
import type { Strategy, StrategyDecision } from '../../src/core/backtest/strategy.js';
import { clientOrderId } from '../../src/core/execution/authorizer.js';
import { stage2Account } from '../../src/core/execution/accounts.js';
import type { ProviderOrder } from '../../src/core/execution/contracts.js';
import { openStage2ExecutionStore } from '../../src/infrastructure/execution/sqlite-stage2-store.js';
import {
  openRiskDecisionStore,
  openRiskOwnerControl,
} from '../../src/infrastructure/risk/sqlite-decision-store.js';
import { dataset, flat } from '../support/backtest-fixtures.js';
import { ownerEnvironment } from '../support/risk-fixtures.js';

/**
 * Multi-symbol cycles over the real M04 service and real Stage 2 stores, with a
 * fake provider. Every stock trades at 100 and orders fill at once unless a test
 * says otherwise. Limits: 10% per position, 30% per sector, 15% drawdown.
 */
const symbols = ['AAA', 'BBB', 'CCC', 'DDD', 'EEE'];
const bars = dataset(
  Object.fromEntries(symbols.map((s) => [s, Array.from({ length: 30 }, () => flat('100'))])),
);
const sectors = new Map([
  ['AAA', 'Tech'],
  ['BBB', 'Tech'],
  ['CCC', 'Tech'],
  ['DDD', 'Tech'],
  ['EEE', 'Energy'],
]);
const tenth = (...list: string[]) => Object.fromEntries(list.map((s) => [s, '0.1']));

let root: string;
let close: (() => Promise<void>)[];
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'td-m10-cycle-'));
  close = [];
});
afterEach(async () => {
  for (const work of close) await work();
  rmSync(root, { recursive: true, force: true });
});

interface Day {
  decision?: StrategyDecision | null;
  equity?: string;
  cash?: string;
  multiplier?: string | null;
  /** Broker positions, when they differ from the recorded fills. */
  positions?: Record<string, string>;
  /** Symbols with no latest trade. */
  noTrade?: string[];
  openOrders?: MultiSnapshot['openOrders'];
  failSubmit?: boolean;
  maxOrders?: string;
}

function desk(env: Record<string, string> = {}) {
  const config = loadRiskConfig({
    ...ownerEnvironment,
    RISK_ALLOWED_SYMBOLS: symbols.join(','),
    RISK_MAX_POSITIONS: '12',
    RISK_RATE_GLOBAL_MAX: '25',
    RISK_SELL_HELD_OUTSIDE_ALLOW_LIST: 'true',
    RISK_DECISION_DB_PATH: join(root, 'risk.db'),
    ...env,
  });
  const riskOptions = {
    path: config.decisionDbPath,
    maxBytes: config.decisionDbMaxBytes,
    retentionDays: config.retentionDays,
  };
  expect(
    runRiskControl(['arm', '--actor', 'owner', '--reason', 'synthetic', '--confirm'], config, {
      write: () => undefined,
      now: () => '2026-11-30T15:00:00Z',
    }),
  ).toBe(0);
  let now = '2026-12-01T15:00:00Z';
  const silent = { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn(), fatal: vi.fn() };
  const risk = composeRiskManagement(config, loadConfig({}), silent, () => now);
  const decisions = openRiskDecisionStore(riskOptions);
  const control = openRiskOwnerControl(riskOptions);
  const store = openStage2ExecutionStore({
    path: join(root, 'stage2-execution.db'),
    maxBytes: 64 * 1024 * 1024,
    retentionDays: 3650,
  });
  close.push(async () => {
    await risk.resource.dispose();
    decisions.close();
    control.close();
    store.close();
  });
  let sequence = 0;
  let decision: StrategyDecision | null = null;
  const strategy: Strategy = {
    id: 'S-TEST',
    version: '1',
    parameters: {},
    decide: () => decision,
  };

  async function day(date: string, options: Day = {}) {
    if (options.decision !== undefined) decision = options.decision;
    now = `${date}T15:00:00Z`;
    const equity = options.equity ?? '100000';
    const held = options.positions ?? Object.fromEntries(store.expectedQuantities());
    const clock = {
      observedAt: now,
      isOpen: true,
      nextOpen: `${date}T23:59:00Z`,
      nextClose: `${date}T21:00:00Z`,
    };
    const submitted: string[] = [];
    const snapshot = (wanted: readonly string[]): MultiSnapshot => ({
      account: {
        status: 'ACTIVE',
        currency: 'USD',
        cash: options.cash ?? equity,
        equity,
        portfolioValue: equity,
        buyingPower: equity,
        tradingBlocked: false,
        accountBlocked: false,
        transfersBlocked: false,
        lastEquity: equity,
        ...(options.multiplier === null ? {} : { multiplier: options.multiplier ?? '1' }),
      },
      positions: Object.entries(held).map(([symbol, quantity]) => ({
        symbol,
        quantity,
        side: 'long' as const,
        averageEntryPrice: '100',
        marketValue: '100',
        unrealizedProfitLoss: '0',
      })),
      openOrders: options.openOrders ?? [],
      latestTrades: new Map(
        wanted
          .filter((symbol) => !(options.noTrade ?? []).includes(symbol))
          .map((symbol) => [
            symbol,
            {
              provider: 'alpaca',
              feed: 'iex',
              symbol,
              observedAt: now,
              receivedAt: now,
              tradePrice: '100',
              size: '1',
            },
          ]),
      ),
      clock,
    });
    const result = await createMultiTradingCycle({
      store,
      account: stage2Account,
      risk,
      riskState: () => control.status(),
      readDecision: (id) => decisions.readDecision(id),
      policy: config,
      strategy,
      sectors,
      sectorCapPct: '30',
      maxOrders: options.maxOrders ?? '22',
      degradedCycleLimit: '3',
      authorizationMaxAgeSeconds: '30',
      openDelayMinutes: '15',
      closeGuardMinutes: '60',
      strategyBudgetUsd: '100000',
      limitBandBps: '50',
      setEvaluationTime: (instant) => {
        now = instant;
      },
      submit: (id) => {
        const stored = store.readRequest(id);
        if (!stored) throw new Error('missing request');
        const { order, clientOrderId: client } = stored.request;
        submitted.push(`${order.side} ${order.symbol} ${order.quantity}`);
        if (options.failSubmit) return Promise.reject(new Error('provider down'));
        const provider: ProviderOrder = {
          id: `order-${id}`,
          clientOrderId: client,
          symbol: order.symbol,
          side: order.side === 'BUY' ? 'buy' : 'sell',
          quantity: order.quantity,
          filledQuantity: order.quantity,
          limitPrice: order.limitPrice,
          averageFillPrice: '100',
          status: 'filled',
          submittedAt: now,
          filledAt: null,
        };
        store.markSubmitted(id, provider.id, now);
        store.appendOrderState(id, provider, now);
        return Promise.resolve(provider);
      },
      reconcileSubmitting: () => Promise.resolve(),
      refreshSubmitted: () => Promise.resolve([]),
      refreshState: (wanted) => Promise.resolve(snapshot(wanted)),
      newId: () => `id-${String(++sequence)}`,
    })({ now, sessionOpenAt: `${date}T14:30:00Z`, dataset: bars, clock });
    return { result, submitted, held: Object.fromEntries(store.expectedQuantities()) };
  }
  const lastRecord = () => store.exportRecords().cycles as { record_json: string }[];
  const record = () =>
    JSON.parse(lastRecord().at(-1)?.record_json ?? '{}') as Record<string, unknown>;
  return { day, store, record };
}

const buy = (decisionWeights: Record<string, string>) => ({
  decision: { weights: decisionWeights, rebalance: true },
});

describe('multi-symbol cycle', () => {
  it('buys a target across several stocks, holds it, then exits on the next signal', async () => {
    const { day, store } = desk();
    // 10% of 100,000 at the 100.50 buy limit is 99 shares each.
    expect(await day('2026-12-01', buy(tenth('AAA', 'BBB', 'EEE')))).toMatchObject({
      result: { outcome: 'COMPLETED', submitted: '3' },
      submitted: ['BUY AAA 99', 'BUY BBB 99', 'BUY EEE 99'],
      held: { AAA: '99', BBB: '99', EEE: '99' },
    });
    expect(await day('2026-12-02', { decision: null })).toMatchObject({
      result: { outcome: 'COMPLETED', submitted: '0' },
    });
    expect(store.latestTarget()).toMatchObject({ outcome: 'COMPLETE' });
    // Sells come first; a sale's proceeds are not spent in the same cycle.
    expect(await day('2026-12-03', buy(tenth('CCC', 'EEE')))).toMatchObject({
      submitted: ['SELL AAA 99', 'SELL BBB 99', 'BUY CCC 99'],
      held: { CCC: '99', EEE: '99' },
    });
  });

  it('keeps each sector within its cap', async () => {
    const { day, record } = desk();
    expect(
      (await day('2026-12-01', buy(tenth('AAA', 'BBB', 'CCC', 'DDD', 'EEE')))).submitted,
    ).toEqual(['BUY AAA 99', 'BUY BBB 99', 'BUY CCC 99', 'BUY DDD 1', 'BUY EEE 99']);
    expect(record().skipped).toEqual([{ symbol: 'DDD', reason: 'LIMITED' }]);
  });

  it('halts the whole cycle on any position mismatch, foreign holding or foreign order', async () => {
    const { day, record } = desk();
    await day('2026-12-01', buy(tenth('AAA', 'BBB')));
    expect(await day('2026-12-02', { positions: { AAA: '99', BBB: '98' } })).toMatchObject({
      result: { outcome: 'REFUSED', reason: 'RECONCILE_MISMATCH' },
      submitted: [],
    });
    expect(record().mismatchedSymbols).toEqual(['BBB']);
    expect(
      (await day('2026-12-03', { positions: { AAA: '99', BBB: '99', ZZZ: '1' } })).result,
    ).toMatchObject({ reason: 'RECONCILE_MISMATCH' });
    const spyOrder = {
      clientOrderId: clientOrderId('d-1'),
      symbol: 'SPY',
      side: 'BUY' as const,
      quantity: '1',
      limitPrice: '500',
    };
    expect((await day('2026-12-04', { openOrders: [spyOrder] })).result).toMatchObject({
      reason: 'FOREIGN_ORDER',
    });
    expect((await day('2026-12-07')).result.outcome).toBe('COMPLETED');
  });

  it('halts on a split until the owner acknowledges the new quantity', async () => {
    const { day, store } = desk();
    await day('2026-12-01', buy(tenth('AAA')));
    expect(
      (await day('2026-12-02', { positions: { AAA: '198' }, decision: null })).result,
    ).toMatchObject({
      reason: 'RECONCILE_MISMATCH',
    });
    const owner = { actor: 'owner', reason: '2-for-1 split', at: '2026-12-02T16:00:00Z' };
    expect(() => {
      store.recordAdjustment({ ...owner, symbol: 'AAA', fromQuantity: '98', toQuantity: '198' });
    }).toThrow('adjustment-stale');
    store.recordAdjustment({ ...owner, symbol: 'AAA', fromQuantity: '99', toQuantity: '198' });
    expect(await day('2026-12-03', { positions: { AAA: '198' } })).toMatchObject({
      result: { outcome: 'COMPLETED', submitted: '0' },
      held: { AAA: '198' },
    });
    expect(store.latestTarget()?.shares).toEqual({ AAA: '198' });
    // An acknowledgment must come after every cycle record.
    expect(() => {
      store.recordAdjustment({
        ...owner,
        at: '2026-12-03T14:00:00Z',
        symbol: 'AAA',
        fromQuantity: '198',
        toQuantity: '99',
      });
    }).toThrow('adjustment-time');
  });

  it('sells a holding that left the list, but never buys it', async () => {
    const { day, store, record } = desk();
    store.recordAdjustment({
      symbol: 'ZZZ',
      fromQuantity: '0',
      toQuantity: '5',
      actor: 'owner',
      reason: 'symbol left the universe',
      at: '2026-11-30T16:00:00Z',
    });
    expect(await day('2026-12-01', buy(tenth('AAA')))).toMatchObject({
      result: { outcome: 'COMPLETED', submitted: '2' },
      submitted: ['SELL ZZZ 5', 'BUY AAA 99'],
      held: { AAA: '99' },
    });
    // Outside the universe ZZZ has no bars; a fresh price is enough, so it is not degraded.
    expect(record()).toMatchObject({ degradedSymbols: [], degradedCycles: '0' });
    expect((await day('2026-12-02', buy({ ZZZ: '0.1' }))).result).toMatchObject({
      reason: 'STRATEGY_INVALID',
    });
  });

  it('records a refused order and continues with the rest', async () => {
    const { day, record } = desk({ RISK_MAX_POSITIONS: '2' });
    expect(await day('2026-12-01', buy(tenth('AAA', 'BBB', 'EEE')))).toMatchObject({
      result: { outcome: 'COMPLETED', submitted: '2', reasons: ['MAX_POSITIONS'] },
      submitted: ['BUY AAA 99', 'BUY BBB 99'],
    });
    expect(record().proposals).toMatchObject([
      { outcome: 'SUBMITTED' },
      { outcome: 'SUBMITTED' },
      { outcome: 'REJECTED', reasons: ['MAX_POSITIONS'] },
    ]);
  });

  it('stops submitting after a provider error', async () => {
    const { day } = desk();
    expect(
      await day('2026-12-01', { ...buy(tenth('AAA', 'BBB')), failSubmit: true }),
    ).toMatchObject({
      result: { outcome: 'REFUSED', reason: 'SUBMISSION_UNCERTAIN' },
      submitted: ['BUY AAA 99'],
    });
  });

  it('refuses the whole plan above the order cap', async () => {
    const { day } = desk();
    expect(
      await day('2026-12-01', { ...buy(tenth('AAA', 'BBB', 'EEE')), maxOrders: '2' }),
    ).toMatchObject({ result: { outcome: 'REFUSED', reason: 'ORDER_CAP' }, submitted: [] });
  });

  it('refuses a margin account, an unknown multiplier and negative cash', async () => {
    const { day } = desk();
    for (const [date, options] of [
      ['2026-12-01', { multiplier: '4' }],
      ['2026-12-02', { multiplier: null }],
      ['2026-12-03', { multiplier: 'x' }],
      ['2026-12-04', { cash: '-1' }],
    ] as const)
      expect((await day(date, { ...buy(tenth('AAA')), ...options })).result).toMatchObject({
        outcome: 'REFUSED',
        reason: 'ACCOUNT_NOT_CASH',
      });
  });

  it('blocks new buys after three degraded cycles until the owner acknowledges', async () => {
    const { day, store, record } = desk();
    await day('2026-12-01', buy(tenth('AAA')));
    for (const date of ['2026-12-02', '2026-12-03'])
      expect((await day(date, { noTrade: ['AAA'], decision: null })).result.reasons).toEqual([
        'DEGRADED_SYMBOL',
      ]);
    expect((await day('2026-12-04', { noTrade: ['AAA'] })).result.reasons).toEqual([
      'DEGRADED_BLOCK',
      'DEGRADED_SYMBOL',
    ]);
    expect(record()).toMatchObject({ degradedCycles: '3', degradedBlocked: true });
    // The data is back, but the block stays until the owner acknowledges it.
    expect(await day('2026-12-07', buy(tenth('AAA', 'BBB')))).toMatchObject({
      result: { reasons: ['DEGRADED_BLOCK'] },
      submitted: [],
    });
    store.acknowledgeDegraded({ actor: 'owner', reason: 'checked', at: '2026-12-07T16:00:00Z' });
    expect((await day('2026-12-08')).submitted).toEqual(['BUY BBB 99']);
    expect(record()).toMatchObject({ degradedCycles: '0', degradedBlocked: false });
  });

  it('defers a new target until every stock in it has a fresh price', async () => {
    const { day, store } = desk();
    expect(
      await day('2026-12-01', { ...buy(tenth('AAA', 'BBB')), noTrade: ['BBB'] }),
    ).toMatchObject({ result: { reasons: ['TARGET_DEFERRED'] }, submitted: [] });
    expect(store.latestTarget()).toBeNull();
    expect((await day('2026-12-02')).submitted).toEqual(['BUY AAA 99', 'BUY BBB 99']);
  });

  it('only sells while the drawdown kill switch is latched', async () => {
    const { day } = desk();
    await day('2026-12-01', buy(tenth('AAA')));
    expect(
      await day('2026-12-02', { ...buy(tenth('BBB')), equity: '80000', cash: '70100' }),
    ).toMatchObject({
      result: { outcome: 'COMPLETED', reasons: ['DRAWDOWN_KILL_SWITCH'] },
      submitted: ['SELL AAA 99'],
    });
  });

  it('runs once per session and keeps the Stage 2 prefix on every order', async () => {
    const { day, store } = desk();
    await day('2026-12-01', buy(tenth('AAA')));
    expect((await day('2026-12-01')).result).toMatchObject({ reason: 'ALREADY_COMPLETED' });
    expect(store.listRequests().every((r) => r.request.clientOrderId.startsWith('td10-'))).toBe(
      true,
    );
    expect(store.listRequests()[0]?.request.portfolioId).toBe('paper-stage2');
  });
});
