import { describe, expect, it } from 'vitest';
import { BarView, FutureAccessError, validateTargets } from '../../src/core/backtest/strategy.js';
import {
  createStrategy,
  parseWeights,
  rebalanceStrategy,
  simpleMovingAverage,
  trendStrategy,
} from '../../src/core/strategies/strategies.js';
import { Decimal } from '../../src/core/money/decimal.js';
import { dataset, flat, weekdays } from '../support/backtest-fixtures.js';

const prices = ['10', '11', '12', '13', '14', '1000', '2000'];
const data = dataset({ SPY: prices.map(flat), AGG: prices.map(flat) });

describe('bar view (no look-ahead)', () => {
  it('exposes bars up to and including today only', () => {
    const view = new BarView(data, 2);
    expect(view.today).toBe(2);
    expect(view.date()).toBe('2020-01-08');
    expect(view.bar('SPY')?.close.toString()).toBe('12');
    expect(view.bar('SPY', 0)?.close.toString()).toBe('10');
    expect(view.closes('SPY', 10).map(String)).toEqual(['10', '11', '12']);
    expect(view.bar('XYZ')).toBeUndefined();
  });

  it('refuses every access beyond today', () => {
    const view = new BarView(data, 2);
    expect(() => view.bar('SPY', 3)).toThrow(FutureAccessError);
    expect(() => view.date(3)).toThrow(FutureAccessError);
    expect(() => view.bar('SPY', -1)).toThrow(FutureAccessError);
    expect(() => view.bar('SPY', 2.5)).toThrow(FutureAccessError);
    expect(() => new BarView(data, 7)).toThrow(FutureAccessError);
    // Future bars hold extreme prices: no accessor can surface them.
    for (let today = 0; today < 5; today++) {
      const closes = new BarView(data, today).closes('SPY', 100).map(String);
      expect(closes).not.toContain('1000');
      expect(closes).toHaveLength(today + 1);
    }
  });

  it('skips gaps in closes', () => {
    const gapped = dataset({
      SPY: [flat('1'), null, flat('3')],
      AGG: [flat('1'), flat('2'), flat('3')],
    });
    expect(new BarView(gapped, 2).closes('SPY', 5).map(String)).toEqual(['1', '3']);
  });

  it('does not expose mutable shared symbols or decimal values', () => {
    const view = new BarView(data, 2);
    expect(() => (view.symbols as string[]).push('ZZZ')).toThrow();
    expect(() => {
      (view.bar('SPY')?.close as unknown as { units: bigint }).units = 1n;
    }).toThrow();
    expect(view.bar('SPY')?.close.toString()).toBe('12');
    expect(data.content.symbols).toEqual(['AGG', 'SPY']);
  });
});

describe('target validation', () => {
  it('accepts long-only weights up to 1 and drops zeros', () => {
    const parsed = validateTargets({ SPY: '0.6', AGG: '0.4', QQQ: '0' }, ['AGG', 'QQQ', 'SPY']);
    expect([...parsed.keys()]).toEqual(['AGG', 'SPY']);
  });

  it.each([
    [{ SPY: '-0.1' }],
    [{ SPY: '1.01' }],
    [{ SPY: '0.6', AGG: '0.5' }],
    [{ XYZ: '0.1' }],
    [{ SPY: 'abc' }],
    [{ SPY: '0.1234567890123' }],
  ])('refuses %j', (weights) => {
    expect(() => validateTargets(weights, ['AGG', 'SPY'])).toThrow(
      expect.objectContaining({ category: 'targets' }) as Error,
    );
  });
});

describe('strategies', () => {
  it('S-TREND holds cash until it has N closes, then follows the SMA', () => {
    const strategy = trendStrategy('SPY', '3');
    expect(strategy.decide(new BarView(data, 1))).toEqual({ weights: {}, rebalance: false });
    // Day 2: closes 10, 11, 12; SMA 11; close 12 > 11.
    expect(strategy.decide(new BarView(data, 2))).toEqual({
      weights: { SPY: '1' },
      rebalance: false,
    });
    const falling = dataset({ SPY: ['12', '11', '10'].map(flat) });
    expect(strategy.decide(new BarView(falling, 2))?.weights).toEqual({});
    // Equal to the SMA is not above it.
    const level = dataset({ SPY: ['10', '10', '10'].map(flat) });
    expect(strategy.decide(new BarView(level, 2))?.weights).toEqual({});
  });

  it('S-TREND returns null when the symbol has no bar today', () => {
    const gapped = dataset({ SPY: [flat('1'), null], AGG: [flat('1'), flat('1')] });
    expect(trendStrategy('SPY', '2').decide(new BarView(gapped, 1))).toBeNull();
  });

  it('S-REBAL re-issues its weights on the first trading day of each month', () => {
    const dates = weekdays(25); // 2020-01-06 .. 2020-02-07
    const monthly = dataset({ SPY: dates.map(() => flat('1')), AGG: dates.map(() => flat('1')) });
    const strategy = rebalanceStrategy('SPY=0.6,AGG=0.4');
    expect(strategy.parameters).toEqual({ weights: 'AGG=0.4,SPY=0.6' });
    const flags = dates.map((_, index) => strategy.decide(new BarView(monthly, index))?.rebalance);
    const february = dates.indexOf('2020-02-03');
    expect(flags[0]).toBe(true);
    expect(flags[february]).toBe(true);
    expect(flags.filter(Boolean)).toHaveLength(2);
    expect(strategy.decide(new BarView(monthly, 3))?.weights).toEqual({ AGG: '0.4', SPY: '0.6' });
  });

  it('builds the owner-selected strategies with their defaults', () => {
    expect(createStrategy('S-TREND').parameters).toEqual({ symbol: 'SPY', smaDays: '200' });
    expect(createStrategy('S-REBAL').parameters).toEqual({ weights: 'AGG=0.4,SPY=0.6' });
    expect(createStrategy('S-HOLD').parameters).toEqual({ symbol: 'SPY' });
    expect(createStrategy('S-TREND', { smaDays: '50' }).parameters.smaDays).toBe('50');
  });

  it.each([
    ['S-XYZ', {}],
    ['S-TREND', { unknown: '1' }],
    ['S-TREND', { smaDays: '1' }],
    ['S-TREND', { smaDays: '0200' }],
    ['S-TREND', { symbol: 'spy' }],
    ['S-REBAL', { weights: 'SPY=0.7,AGG=0.4' }],
    ['S-REBAL', { weights: 'SPY=0.6,SPY=0.4' }],
    ['S-REBAL', { weights: 'SPY' }],
    ['S-REBAL', { weights: 'SPY=-1' }],
  ])('refuses strategy %s with %j', (id, overrides) => {
    expect(() => createStrategy(id, overrides)).toThrow(
      expect.objectContaining({ category: 'parameters' }) as Error,
    );
  });

  it('computes the SMA exactly', () => {
    expect(simpleMovingAverage(['1', '2', '2'].map((v) => Decimal.parse(v))).toString()).toBe(
      '1.666666666667',
    );
    expect(parseWeights('SPY=0.6,AGG=0.4')).toEqual({ AGG: '0.4', SPY: '0.6' });
  });
});
