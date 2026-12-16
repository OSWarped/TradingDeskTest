import { describe, expect, it } from 'vitest';
import { runEngine } from '../../src/core/backtest/engine.js';
import { ordersTowardTarget, targetShares } from '../../src/core/execution/sizing.js';
import { Decimal } from '../../src/core/money/decimal.js';
import { holdStrategy } from '../../src/core/strategies/strategies.js';
import { dataset, flat, policy } from '../support/backtest-fixtures.js';

/** Issue a target and immediately order toward it, as the first cycle of a target does. */
const liveTargetOrders = (
  input: Parameters<typeof targetShares>[0] &
    Omit<Parameters<typeof ordersTowardTarget>[0], 'shares'>,
) => ordersTowardTarget({ ...input, shares: targetShares(input) });

describe('live sizing equivalence', () => {
  it('matches the M05 target for the same weights, policy, cash, and reference price', () => {
    const data = dataset({ SPY: [flat('100'), flat('100')] });
    const backtest = runEngine({
      dataset: data,
      strategy: holdStrategy('SPY'),
      policy: policy(),
      initialCash: Decimal.parse('10000.00'),
      limitBandBps: Decimal.parse('50'),
      fromIndex: 0,
      toIndex: 1,
      riskGate: true,
      fitToPolicy: true,
      label: 'equivalence',
    });
    const live = liveTargetOrders({
      weights: new Map([['SPY', Decimal.parse('1')]]),
      policy: policy(),
      equity: Decimal.parse('10000.00'),
      budget: Decimal.parse('10000.00'),
      cash: Decimal.parse('10000.00'),
      holdings: new Map(),
      openOrders: [],
      referencePrices: new Map([['SPY', Decimal.parse('100')]]),
      limitBandBps: Decimal.parse('50'),
    });
    expect(live).toEqual([
      {
        symbol: 'SPY',
        side: 'BUY',
        quantity: backtest.targets[0]?.shares.SPY,
        limitPrice: '100.50',
      },
    ]);
  });

  it('subtracts an existing system open order from the remaining target', () => {
    const orders = liveTargetOrders({
      weights: new Map([['SPY', Decimal.parse('1')]]),
      policy: policy(),
      equity: Decimal.parse('10000.00'),
      budget: Decimal.parse('10000.00'),
      cash: Decimal.parse('10000.00'),
      holdings: new Map(),
      openOrders: [{ symbol: 'SPY', side: 'BUY', remainingQuantity: Decimal.parse('10') }],
      referencePrices: new Map([['SPY', Decimal.parse('100')]]),
      limitBandBps: Decimal.parse('50'),
    });
    expect(orders[0]).toMatchObject({ side: 'BUY', quantity: '88' });
  });
  it('sizes against the B1 budget, capped at account equity', () => {
    const size = (equity: string, budget: string) =>
      liveTargetOrders({
        weights: new Map([['SPY', Decimal.parse('1')]]),
        policy: policy(),
        equity: Decimal.parse(equity),
        budget: Decimal.parse(budget),
        cash: Decimal.parse(equity),
        holdings: new Map(),
        openOrders: [],
        referencePrices: new Map([['SPY', Decimal.parse('100')]]),
        limitBandBps: Decimal.parse('50'),
      })[0]?.quantity;
    // 99% cap: the budget, not the 1,000,000 account, sets the size.
    expect(size('1000000.00', '100000.00')).toBe('985');
    // Equity below the budget: equity sets the size.
    expect(size('50000.00', '100000.00')).toBe('492');
  });
  it('keeps the rest of a partly filled target within the position cap after a price rise', () => {
    const orders = ordersTowardTarget({
      shares: new Map([['SPY', Decimal.parse('98')]]),
      policy: policy(),
      equity: Decimal.parse('10400.00'),
      cash: Decimal.parse('6400.00'),
      holdings: new Map([['SPY', Decimal.parse('40')]]),
      openOrders: [],
      referencePrices: new Map([['SPY', Decimal.parse('110')]]),
      limitBandBps: Decimal.parse('50'),
    });
    // floor(10,400 x 99% / 110.55) = 93 shares fit under the cap, 40 are held.
    expect(orders).toEqual([{ symbol: 'SPY', side: 'BUY', quantity: '53', limitPrice: '110.55' }]);
  });
});
