import { describe, expect, it } from 'vitest';
import { planOrders, type PlanInput } from '../../src/core/execution/multi-sizing.js';
import { reconcileHoldings } from '../../src/core/execution/multi-reconcile.js';
import { Decimal } from '../../src/core/money/decimal.js';
import { validatePolicy } from '../../src/core/risk/policy.js';
import { ownerLimits, position, prng } from '../support/risk-fixtures.js';

// No slippage, fee or band, so every amount below can be checked by hand.
const policy = validatePolicy({ ...ownerLimits, slippageBps: '0' });
const d = (value: string) => Decimal.parse(value);
const map = (entries: Record<string, string>) =>
  new Map(Object.entries(entries).map(([key, value]) => [key, d(value)]));

function plan(overrides: Partial<PlanInput> = {}) {
  return planOrders({
    shares: new Map(),
    policy,
    equity: d('100000'),
    cash: d('100000'),
    holdings: new Map(),
    openOrders: [],
    referencePrices: map({ A: '100', B: '100', C: '100', D: '100', E: '100' }),
    limitBandBps: d('0'),
    sectors: new Map([
      ['A', 'Tech'],
      ['B', 'Tech'],
      ['C', 'Tech'],
      ['D', 'Tech'],
      ['E', 'Energy'],
    ]),
    sectorCapPct: d('30'),
    maxOrders: 22n,
    ...overrides,
  });
}

describe('multi-symbol order plan', () => {
  it('sells before it buys and sizes buys to the target', () => {
    expect(plan({ shares: map({ A: '0', B: '20' }), holdings: map({ A: '10' }) })).toEqual({
      outcome: 'PLANNED',
      orders: [
        { symbol: 'A', side: 'SELL', quantity: '10', limitPrice: '100.00' },
        { symbol: 'B', side: 'BUY', quantity: '20', limitPrice: '100.00' },
      ],
      skipped: [],
      projectedCash: '98000.00',
    });
  });

  it('never spends proceeds of sells placed in the same cycle', () => {
    // Cash 6000, reserve 5000: only 1000 to spend, however much the sale raises.
    const result = plan({
      cash: d('6000'),
      shares: map({ A: '0', B: '50' }),
      holdings: map({ A: '90' }),
    });
    expect(result).toMatchObject({
      orders: [
        { symbol: 'A', side: 'SELL', quantity: '90' },
        { symbol: 'B', side: 'BUY', quantity: '10' },
      ],
      skipped: [{ symbol: 'B', reason: 'LIMITED' }],
      projectedCash: '5000.00',
    });
  });

  it('reserves cash for open buy orders at their worst case', () => {
    const result = plan({
      cash: d('10000'),
      shares: map({ B: '20', C: '40' }),
      openOrders: [{ symbol: 'C', side: 'BUY', remainingQuantity: d('40'), limitPrice: d('100') }],
    });
    // 10000 − 4000 committed − 5000 reserve leaves 1000: ten shares of B.
    expect(result).toMatchObject({
      orders: [{ symbol: 'B', side: 'BUY', quantity: '10' }],
      projectedCash: '5000.00',
    });
  });

  it('keeps each sector within 30% of equity, counting held shares and open buys', () => {
    const result = plan({
      shares: map({ A: '100', B: '100', C: '100', D: '100', E: '100' }),
      holdings: map({ A: '100' }),
      openOrders: [{ symbol: 'B', side: 'BUY', remainingQuantity: d('100'), limitPrice: d('100') }],
    });
    expect(result).toMatchObject({
      orders: [
        { symbol: 'C', side: 'BUY', quantity: '100' },
        { symbol: 'E', side: 'BUY', quantity: '100' },
      ],
      skipped: [{ symbol: 'D', reason: 'LIMITED' }],
    });
  });

  it('frees sector room only once a sale has filled', () => {
    const result = plan({
      shares: map({ A: '0', D: '100' }),
      holdings: map({ A: '100', B: '100', C: '100' }),
    });
    expect(result).toMatchObject({
      orders: [
        { symbol: 'A', side: 'SELL', quantity: '100' },
        { symbol: 'B', side: 'SELL', quantity: '100' },
        { symbol: 'C', side: 'SELL', quantity: '100' },
      ],
      skipped: [{ symbol: 'D', reason: 'LIMITED' }],
    });
  });

  it('skips symbols without a fresh price or a known sector, and sectors it cannot value', () => {
    const prices = map({ A: '100', B: '100', E: '100', F: '100' });
    expect(
      plan({
        referencePrices: prices,
        shares: map({ B: '10', C: '10', E: '10', F: '10' }),
        holdings: map({ C: '5' }),
      }),
    ).toMatchObject({
      orders: [{ symbol: 'E', side: 'BUY', quantity: '10' }],
      skipped: [
        { symbol: 'B', reason: 'SECTOR_UNPRICED' },
        { symbol: 'C', reason: 'NO_PRICE' },
        { symbol: 'F', reason: 'SECTOR_UNKNOWN' },
      ],
    });
  });

  it('still sells a symbol with no sector or no target', () => {
    expect(plan({ referencePrices: map({ X: '50' }), holdings: map({ X: '3' }) })).toMatchObject({
      orders: [{ symbol: 'X', side: 'SELL', quantity: '3', limitPrice: '50.00' }],
    });
  });

  it('refuses the whole plan above the order cap', () => {
    const input = { shares: map({ A: '1', B: '1', E: '1' }) };
    expect(plan({ ...input, maxOrders: 3n }).outcome).toBe('PLANNED');
    expect(plan({ ...input, maxOrders: 2n })).toEqual({ outcome: 'REFUSED', reason: 'ORDER_CAP' });
  });

  it('refuses negative cash, and open buys that already exceed cash', () => {
    expect(plan({ cash: d('-0.01') })).toEqual({ outcome: 'REFUSED', reason: 'NEGATIVE_CASH' });
    expect(
      plan({
        cash: d('1000'),
        openOrders: [
          { symbol: 'A', side: 'BUY', remainingQuantity: d('11'), limitPrice: d('100') },
        ],
      }),
    ).toEqual({ outcome: 'REFUSED', reason: 'NEGATIVE_CASH' });
  });

  it('never projects cash below the reserve or a sector above its cap (fixed seed 11, 500 cases)', () => {
    const next = prng(11);
    const pick = (n: number) => Math.floor(next() * n);
    const symbols = ['A', 'B', 'C', 'D', 'E'];
    const tech = ['A', 'B', 'C', 'D'];
    let buys = 0;
    for (let i = 0; i < 500; i += 1) {
      const prices = map(
        Object.fromEntries(
          symbols.map((s) => [s, `${String(1 + pick(400))}.${String(pick(100)).padStart(2, '0')}`]),
        ),
      );
      const holdings = map(Object.fromEntries(symbols.map((s) => [s, String(pick(60))])));
      const result = plan({
        cash: d(String(pick(120_000))),
        referencePrices: prices,
        limitBandBps: d(String(pick(100))),
        shares: map(Object.fromEntries(symbols.map((s) => [s, String(pick(200))]))),
        holdings,
      });
      if (result.outcome !== 'PLANNED') continue;
      const bought = result.orders.filter((order) => order.side === 'BUY');
      expect(d(result.projectedCash).isNegative()).toBe(false);
      if (bought.length === 0) continue;
      buys += 1;
      expect(d(result.projectedCash).compare(d('5000'))).toBeGreaterThanOrEqual(0);
      const techBuys = bought.filter((order) => order.symbol !== 'E');
      if (techBuys.length === 0) continue;
      const exposure = tech
        .reduce(
          (total, s) => total.add((holdings.get(s) ?? d('0')).multiply(prices.get(s) ?? d('0'))),
          Decimal.zero(),
        )
        .add(
          techBuys.reduce(
            (total, order) => total.add(d(order.quantity).multiply(d(order.limitPrice))),
            Decimal.zero(),
          ),
        );
      expect(exposure.compare(d('30000'))).toBeLessThanOrEqual(0);
    }
    expect(buys).toBeGreaterThan(50);
  });
});

describe('multi-symbol reconciliation', () => {
  const expected = new Map([
    ['A', '10'],
    ['B', '5'],
  ]);
  const check = (
    positions: ReturnType<typeof position>[],
    ids: string[] = ['td10-1'],
    want = expected,
  ) =>
    reconcileHoldings({
      expected: want,
      positions: positions as never,
      openOrderClientIds: ids,
      clientOrderPrefix: 'td10-',
    });

  it('matches when every symbol has the expected quantity', () => {
    expect(check([position('A', '10'), position('B', '5')])).toEqual({ outcome: 'MATCH' });
    expect(
      check(
        [position('A', '10')],
        [],
        new Map([
          ['A', '10'],
          ['B', '0'],
        ]),
      ),
    ).toEqual({
      outcome: 'MATCH',
    });
  });

  it('halts on any difference, naming every symbol that differs', () => {
    expect(check([position('A', '9'), position('B', '5')])).toEqual({
      outcome: 'MISMATCH',
      reason: 'RECONCILE_MISMATCH',
      symbols: ['A'],
    });
    expect(check([position('A', '10')])).toMatchObject({ symbols: ['B'] });
  });

  it('halts on a foreign holding, a short position or a duplicate', () => {
    expect(check([position('A', '10'), position('B', '5'), position('Z', '1')])).toMatchObject({
      symbols: ['Z'],
    });
    expect(check([position('A', '10'), position('B', '5', 'short')])).toMatchObject({
      symbols: ['B'],
    });
    expect(check([position('A', '5'), position('A', '5'), position('B', '5')])).toMatchObject({
      symbols: ['A'],
    });
  });

  it('halts on an open order without this account’s prefix, including the SPY account’s', () => {
    for (const id of ['td6-abc', 'manual', 'TD10-1'])
      expect(check([position('A', '10'), position('B', '5')], [id])).toEqual({
        outcome: 'MISMATCH',
        reason: 'FOREIGN_ORDER',
        symbols: [],
      });
  });
});
