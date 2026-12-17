import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { composeRiskManagement } from '../../src/app/composition-root.js';
import { runRiskControl } from '../../src/app/risk-control-command.js';
import { createTradingCycle } from '../../src/app/trading-cycle.js';
import { loadConfig } from '../../src/config/config.js';
import { loadRiskConfig } from '../../src/config/risk-config.js';
import type { ProviderOrder } from '../../src/core/execution/contracts.js';
import { targetKey } from '../../src/core/execution/target.js';
import { validatePolicy } from '../../src/core/risk/policy.js';
import { trendStrategy } from '../../src/core/strategies/strategies.js';
import { openExecutionStore } from '../../src/infrastructure/execution/sqlite-execution-store.js';
import {
  openRiskDecisionStore,
  openRiskOwnerControl,
} from '../../src/infrastructure/risk/sqlite-decision-store.js';
import { dataset, flat } from '../support/backtest-fixtures.js';
import { ownerEnvironment, ownerLimits } from '../support/risk-fixtures.js';

/**
 * Multi-day cycles over the real M04 service and both real stores. Orders fill at
 * once unless a test sets `fill`. The owner limits are a 10% position cap and a
 * 15% drawdown kill switch.
 */
const rising = dataset({
  SPY: Array.from({ length: 120 }, (_, i) => flat(String(100 + i))),
});
const falling = dataset({
  SPY: Array.from({ length: 120 }, (_, i) => flat(String(220 - i))),
});
let root: string;
let close: (() => Promise<void>)[];

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'td-m06-targets-'));
  close = [];
});
afterEach(async () => {
  for (const work of close) await work();
  rmSync(root, { recursive: true, force: true });
});

function desk() {
  const env: Record<string, string> = {
    ...ownerEnvironment,
    RISK_DECISION_DB_PATH: join(root, 'risk.db'),
  };
  const config = loadRiskConfig(env);
  const riskOptions = {
    path: config.decisionDbPath,
    maxBytes: config.decisionDbMaxBytes,
    retentionDays: config.retentionDays,
  };
  const arm = (at: string) =>
    runRiskControl(['arm', '--actor', 'owner', '--reason', 'synthetic', '--confirm'], config, {
      write: () => undefined,
      now: () => at,
    });
  expect(arm('2026-12-01T15:00:00Z')).toBe(0);
  let now = '2026-12-01T15:00:00Z';
  const silent = { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn(), fatal: vi.fn() };
  const risk = composeRiskManagement(config, loadConfig({}), silent, () => now);
  const decisions = openRiskDecisionStore(riskOptions);
  const control = openRiskOwnerControl(riskOptions);
  const store = openExecutionStore({
    path: join(root, 'execution.db'),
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
  const orders: string[] = [];

  async function day(
    date: string,
    options: {
      price?: string;
      equity?: string;
      cash?: string;
      signal?: 'hold' | 'cash';
      fill?: string;
      budget?: string;
      lastEquity?: string;
      /** The provider's SPY quantity, when it differs from the recorded fills. */
      providerHeld?: string;
      openOrder?: { side: 'BUY' | 'SELL'; quantity: string };
      /** Lose every cycle-record write from this point on, as a dead process would. */
      crash?: 'before-submit' | 'after-submit';
    } = {},
  ) {
    const price = options.price ?? '219';
    const equity = options.equity ?? '100000';
    now = `${date}T15:00:00Z`;
    const held = options.providerHeld ?? store.expectedQuantity('SPY');
    const clock = {
      observedAt: now,
      isOpen: true,
      nextOpen: `${date}T23:59:00Z`,
      nextClose: `${date}T21:00:00Z`,
    };
    const state = {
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
        lastEquity: options.lastEquity ?? equity,
      },
      positions:
        held === '0'
          ? []
          : [
              {
                symbol: 'SPY',
                quantity: held,
                side: 'long' as const,
                averageEntryPrice: '200',
                marketValue: '200',
                unrealizedProfitLoss: '0',
              },
            ],
      openOrders: options.openOrder
        ? [
            {
              ...options.openOrder,
              clientOrderId: `td6-${'a'.repeat(40)}`,
              symbol: 'SPY',
              limitPrice: '220.10',
            },
          ]
        : [],
      latestTrade: {
        provider: 'alpaca',
        feed: 'iex',
        symbol: 'SPY',
        observedAt: now,
        receivedAt: now,
        tradePrice: price,
        size: '1',
      },
      clock,
    } as const;
    const placed = orders.length;
    const result = await createTradingCycle({
      store: {
        ...store,
        recordCycle: (id, at, record) => {
          if (
            options.crash === 'before-submit' ||
            (options.crash === 'after-submit' && orders.length > placed)
          )
            throw new Error('process died');
          store.recordCycle(id, at, record);
        },
      },
      risk,
      riskState: () => control.status(),
      readDecision: (id) => decisions.readDecision(id),
      policy: config,
      authorizationMaxAgeSeconds: '30',
      openDelayMinutes: '15',
      closeGuardMinutes: '60',
      strategyBudgetUsd: options.budget ?? '100000',
      limitBandBps: '50',
      setEvaluationTime: (instant) => {
        now = instant;
      },
      submit: (id) => {
        const stored = store.readRequest(id);
        if (!stored) throw new Error('missing request');
        const { order, clientOrderId } = stored.request;
        const filled = options.fill ?? order.quantity;
        const provider: ProviderOrder = {
          id: `order-${id}`,
          clientOrderId,
          symbol: order.symbol,
          side: order.side === 'BUY' ? 'buy' : 'sell',
          quantity: order.quantity,
          filledQuantity: filled,
          limitPrice: order.limitPrice,
          averageFillPrice: filled === '0' ? null : price,
          status: filled === order.quantity ? 'filled' : 'expired',
          submittedAt: now,
          filledAt: null,
        };
        store.markSubmitted(id, provider.id, now);
        store.appendOrderState(id, provider, now);
        orders.push(`${order.side} ${order.quantity}`);
        return Promise.resolve(provider);
      },
      reconcileSubmitting: () => Promise.resolve(),
      refreshSubmitted: () => Promise.resolve([]),
      refreshState: () => Promise.resolve(state),
      expectedQuantity: (symbol) => store.expectedQuantity(symbol),
      newId: () => `id-${String(++sequence)}`,
    })({
      ...state,
      now,
      sessionOpenAt: `${date}T14:30:00Z`,
      dataset: options.signal === 'cash' ? falling : rising,
    });
    return { result, orders: orders.slice(placed), held: store.expectedQuantity('SPY') };
  }
  return { day, arm, store, control };
}

describe('targets are resized only when the target changes', () => {
  it('holds its shares while price and equity move, then exits on the signal', async () => {
    const { day, store } = desk();
    // 100,000 x 10% / 220.10 = 45 shares.
    expect(await day('2026-12-01')).toMatchObject({ orders: ['BUY 45'], held: '45' });
    for (const [date, price, equity] of [
      ['2026-12-02', '260', '101845'],
      ['2026-12-03', '180', '98245'],
      ['2026-12-04', '219', '100000'],
    ] as const)
      expect(await day(date, { price, equity })).toMatchObject({
        result: { outcome: 'COMPLETED', submitted: '0' },
        orders: [],
        held: '45',
      });
    expect(store.latestTarget()).toMatchObject({ outcome: 'COMPLETE', issuedOn: '2026-12-01' });
    expect(await day('2026-12-07', { signal: 'cash' })).toMatchObject({
      orders: ['SELL 45'],
      held: '0',
    });
    expect((await day('2026-12-08', { price: '200' })).orders).toEqual(['BUY 49']);
  });

  it('keeps pursuing the original shares after a partial fill', async () => {
    const { day } = desk();
    expect((await day('2026-12-01', { fill: '20' })).held).toBe('20');
    // A lower price would size 49 shares; the target stays 45.
    expect(await day('2026-12-02', { price: '200' })).toMatchObject({
      orders: ['BUY 25'],
      held: '45',
    });
  });

  it('resizes when the owner changes a sizing limit', async () => {
    const { day } = desk();
    await day('2026-12-01');
    expect(await day('2026-12-02', { budget: '50000' })).toMatchObject({
      orders: ['SELL 23'],
      held: '22',
    });
  });

  it('abandons a target that never fills after 20 sessions', async () => {
    const { day, store } = desk();
    for (let i = 1; i <= 20; i++)
      expect((await day(`2026-12-${String(i).padStart(2, '0')}`, { fill: '0' })).orders).toEqual([
        'BUY 45',
      ]);
    expect((await day('2026-12-21', { fill: '0' })).orders).toEqual([]);
    expect(store.latestTarget()?.outcome).toBe('EXPIRED');
  });
});

describe('a crash around submission', () => {
  it('lets a same-day rerun finish the cycle without a second order', async () => {
    const { day, store } = desk();
    await day('2026-12-01', { crash: 'after-submit' });
    expect(await day('2026-12-01')).toMatchObject({
      result: { outcome: 'COMPLETED', submitted: '0' },
      orders: [],
      held: '45',
    });
    expect(store.latestTarget()?.outcome).toBe('COMPLETE');
  });

  it('still exits after a lost buy record when the signal returns to cash', async () => {
    const { day } = desk();
    await day('2026-12-01', { signal: 'cash' });
    expect(await day('2026-12-02', { crash: 'after-submit' })).toMatchObject({
      result: { outcome: 'REFUSED' },
      held: '45',
    });
    expect(await day('2026-12-03', { signal: 'cash' })).toMatchObject({
      orders: ['SELL 45'],
      held: '0',
    });
  });

  it('still re-enters after a lost sell record when the signal returns to hold', async () => {
    const { day } = desk();
    await day('2026-12-01');
    await day('2026-12-02');
    expect((await day('2026-12-03', { signal: 'cash', crash: 'after-submit' })).held).toBe('0');
    expect((await day('2026-12-04')).orders).toEqual(['BUY 45']);
  });

  it('does not trade again after a lost record when the signal is unchanged', async () => {
    const { day, store } = desk();
    await day('2026-12-01', { crash: 'after-submit' });
    expect(await day('2026-12-02', { price: '200' })).toMatchObject({ orders: [], held: '45' });
    expect(store.latestTarget()).toMatchObject({ outcome: 'COMPLETE', issuedOn: '2026-12-01' });
  });

  it('submits nothing when the new target cannot be saved', async () => {
    const { day } = desk();
    expect(await day('2026-12-01', { crash: 'before-submit' })).toMatchObject({
      result: { outcome: 'REFUSED' },
      orders: [],
      held: '0',
    });
  });
});

describe('target bookkeeping', () => {
  it('settles a target the position cap blocks, and does not pursue it again', async () => {
    const { day, store } = desk();
    await day('2026-12-01', { fill: '40' });
    // The 10% cap at 88,000 allows 39 shares, fewer than the 40 held.
    expect((await day('2026-12-02', { equity: '88000' })).orders).toEqual([]);
    expect(store.latestTarget()?.outcome).toBe('CONSTRAINED');
    expect(await day('2026-12-03')).toMatchObject({ orders: [], held: '40' });
    expect(store.latestTarget()?.outcome).toBe('CONSTRAINED');
  });

  it('counts a refused session once, however often it is retried', async () => {
    const { day, store } = desk();
    await day('2026-12-01', { fill: '0' });
    // A 2% daily loss makes M04 refuse the buy.
    for (let i = 0; i < 2; i++)
      expect((await day('2026-12-02', { equity: '98000', lastEquity: '100000' })).result).toEqual({
        outcome: 'REFUSED',
        reason: 'AUTHORIZATION_REFUSED',
      });
    expect(store.latestTarget()).toMatchObject({ sessions: '2', lastSession: '2026-12-02' });
  });

  it('counts an open order toward the target without settling it', async () => {
    const { day, store } = desk();
    await day('2026-12-01', { fill: '0' });
    // M04 would also refuse a duplicate buy, so check that none was proposed.
    expect(await day('2026-12-02', { openOrder: { side: 'BUY', quantity: '45' } })).toMatchObject({
      result: { outcome: 'COMPLETED', submitted: '0' },
      orders: [],
    });
    expect(store.latestTarget()?.outcome).toBe('OPEN');
  });

  it('does not complete a target while an order is still open', async () => {
    const { day, store } = desk();
    await day('2026-12-01');
    await day('2026-12-02', { openOrder: { side: 'BUY', quantity: '1' } });
    expect(store.latestTarget()?.outcome).toBe('OPEN');
  });

  it('keys targets on the value of each sizing limit', () => {
    const key = (limits: { cap?: string; reserve?: string; budget?: string }) =>
      targetKey(
        trendStrategy('SPY', '100'),
        new Map(),
        validatePolicy({
          ...ownerLimits,
          maxPositionPct: limits.cap ?? '10',
          cashReservePct: limits.reserve ?? '5',
        }).policy,
        limits.budget ?? '100000',
      );
    expect(key({ cap: '10.0', reserve: '5.00', budget: '100000.00' })).toBe(key({}));
    expect(key({ budget: '100000.50' })).toBe(key({ budget: '100000.5' }));
    expect(new Set([key({}), key({ cap: '11' }), key({ reserve: '6' })]).size).toBe(3);
    expect(key({ budget: '10000' })).not.toBe(key({}));
  });
});

describe('drawdown kill switch', () => {
  it('latches even when reconciliation refuses the cycle', async () => {
    const { day, control } = desk();
    await day('2026-12-01');
    expect((await day('2026-12-02', { equity: '85000', providerHeld: '44' })).result).toEqual({
      outcome: 'REFUSED',
      reason: 'RECONCILE_MISMATCH',
    });
    expect(control.status().killSwitchLatched).toBe(true);
  });

  it('does not use up a part-filled target while latched', async () => {
    const { day, arm, store } = desk();
    await day('2026-12-01', { fill: '20' });
    for (let i = 2; i <= 22; i++)
      expect(
        (await day(`2026-12-${String(i).padStart(2, '0')}`, { equity: '85000' })).orders,
      ).toEqual([]);
    expect(store.latestTarget()).toMatchObject({ outcome: 'OPEN', sessions: '1' });
    expect(arm('2026-12-22T16:00:00Z')).toBe(0);
    // Toward 45, but the 10% cap at 85,000 allows 38 shares in total.
    expect(await day('2026-12-23', { equity: '85000' })).toMatchObject({
      orders: ['BUY 18'],
      held: '38',
    });
  });

  it('resumes a part-filled buy after re-arming when the cap fell below the holding', async () => {
    const { day, arm, store } = desk();
    await day('2026-12-01', { fill: '40' });
    // The 10% cap at 85,000 allows 38 shares, fewer than the 40 held.
    expect((await day('2026-12-02', { equity: '85000' })).orders).toEqual([]);
    expect(store.latestTarget()).toMatchObject({ outcome: 'OPEN', sessions: '1' });
    expect(arm('2026-12-02T16:00:00Z')).toBe(0);
    expect(await day('2026-12-03')).toMatchObject({ orders: ['BUY 5'], held: '45' });
  });

  it('does not adopt a new target while latched without cash to buy', async () => {
    const { day, arm, store } = desk();
    await day('2026-12-01', { signal: 'cash' });
    // The 5% cash reserve leaves nothing to spend, so no buy is even proposed.
    await day('2026-12-02', { equity: '85000', cash: '4000' });
    expect(store.latestTarget()?.shares).toEqual({});
    expect(arm('2026-12-02T16:00:00Z')).toBe(0);
    expect((await day('2026-12-03')).orders).toEqual(['BUY 45']);
  });

  it('does not adopt a smaller target that an open buy would cover', async () => {
    const { day, arm, store } = desk();
    await day('2026-12-01', { signal: 'cash' });
    // At 85,000 the new target is 38 shares, which the open order alone would reach.
    await day('2026-12-02', { equity: '85000', openOrder: { side: 'BUY', quantity: '38' } });
    expect(store.latestTarget()?.shares).toEqual({});
    expect(arm('2026-12-02T16:00:00Z')).toBe(0);
    expect((await day('2026-12-03')).orders).toEqual(['BUY 45']);
  });

  it('keeps trying an unfilled exit for longer than 20 sessions while latched', async () => {
    const { day, store } = desk();
    await day('2026-12-01');
    await day('2026-12-02', { equity: '85000' });
    for (let i = 3; i <= 27; i++)
      expect(
        (
          await day(`2026-12-${String(i).padStart(2, '0')}`, {
            equity: '85000',
            signal: 'cash',
            fill: '0',
          })
        ).orders,
      ).toEqual(['SELL 45']);
    expect(store.latestTarget()?.outcome).toBe('OPEN');
  });

  it('latches on a day with no order, and keeps the position', async () => {
    const { day, control } = desk();
    await day('2026-12-01');
    // Exactly one cent above the 15% limit does not latch.
    await day('2026-12-02', { equity: '85000.01' });
    expect(control.status().killSwitchLatched).toBe(false);
    expect(await day('2026-12-03', { equity: '85000' })).toMatchObject({
      result: { outcome: 'COMPLETED', submitted: '0', reasons: ['DRAWDOWN_KILL_SWITCH'] },
      orders: [],
      held: '45',
    });
    expect(control.status().killSwitchLatched).toBe(true);
  });

  it('tracks the peak on days with no order', async () => {
    const { day, control } = desk();
    await day('2026-12-01');
    await day('2026-12-02', { equity: '120000' });
    // 15% below 120,000, though above 85% of the 100,000 at the last order.
    await day('2026-12-03', { equity: '102000' });
    expect(control.status().killSwitchLatched).toBe(true);
  });

  it('allows the strategy exit while latched, blocks re-entry, and resizes after re-arming', async () => {
    const { day, arm, store } = desk();
    await day('2026-12-01');
    await day('2026-12-02', { equity: '85000' });
    expect(await day('2026-12-03', { equity: '85000', signal: 'cash' })).toMatchObject({
      result: { outcome: 'COMPLETED', reasons: ['DRAWDOWN_KILL_SWITCH'] },
      orders: ['SELL 45'],
      held: '0',
    });
    expect(await day('2026-12-04', { equity: '85000' })).toMatchObject({
      result: { outcome: 'COMPLETED', submitted: '0', reasons: ['DRAWDOWN_KILL_SWITCH'] },
      orders: [],
    });
    expect(store.latestTarget()?.shares).toEqual({});
    expect(arm('2026-12-04T16:00:00Z')).toBe(0);
    // 85,000 x 10% / 220.10 = 38 shares.
    expect((await day('2026-12-07', { equity: '85000' })).orders).toEqual(['BUY 38']);
  });

  it('refuses the cycle when the account equity is unusable', async () => {
    const { day, control } = desk();
    expect((await day('2026-12-01', { equity: '0' })).result).toEqual({
      outcome: 'REFUSED',
      reason: 'RISK_UNAVAILABLE',
    });
    expect(control.status().killSwitchLatched).toBe(false);
  });
});

describe('stored targets', () => {
  it('fails closed on a malformed target and ignores records without one', () => {
    const { store } = desk();
    store.recordCycle('old', '2026-12-01T15:00:00Z', { outcome: 'COMPLETED' });
    expect(store.latestTarget()).toBeNull();
    store.recordCycle('bad', '2026-12-02T15:00:00Z', {
      target: { key: 'k', shares: { SPY: '-1' } },
    });
    expect(() => store.latestTarget()).toThrow();
  });
});
