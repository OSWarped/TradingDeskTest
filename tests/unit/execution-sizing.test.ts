import { describe, expect, it } from 'vitest';
import { runEngine } from '../../src/core/backtest/engine.js';
import { liveTargetOrders } from '../../src/core/execution/sizing.js';
import { Decimal } from '../../src/core/money/decimal.js';
import { holdStrategy } from '../../src/core/strategies/strategies.js';
import { dataset, flat, policy } from '../support/backtest-fixtures.js';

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
});
