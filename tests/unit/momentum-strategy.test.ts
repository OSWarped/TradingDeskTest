import { describe, expect, it } from 'vitest';
import { BarView, StrategyError, validateTargets } from '../../src/core/backtest/strategy.js';
import { createStrategy, strategyDefaults } from '../../src/core/strategies/strategies.js';
import { maxTrendCarry, momentumStrategy } from '../../src/core/strategies/momentum.js';
import { runBacktest } from '../../src/core/backtest/backtest.js';
import { Decimal } from '../../src/core/money/decimal.js';
import {
  centsToPrice,
  dataset,
  flat,
  policy,
  prng,
  type BarSpec,
} from '../support/backtest-fixtures.js';

// Weekdays from Monday 2020-01-06: indexes 0–19 are January, index 20 is
// Monday 2020-02-03 (first session of February), index 21 is 2020-02-04.
const FEB = 20;
const sessions = 25;

/** Flat closes of `base`, with overrides by index. */
function series(base: string, overrides: Readonly<Record<number, string | null>> = {}) {
  return Array.from({ length: sessions }, (_, index): BarSpec | null => {
    if (index in overrides) {
      const value = overrides[index];
      return value === null || value === undefined ? null : flat(value);
    }
    return flat(base);
  });
}

const L2S1 = {
  topK: '2',
  lookbackDays: '2',
  skipDays: '1',
  exclude: 'SPY',
  maxMissing: '0',
  trendSymbol: 'SPY',
  trendDays: '0',
};

describe('S-MOM decision timing', () => {
  const data = dataset({
    AAA: series('10', { 19: '13' }),
    BBB: series('10', { 19: '12' }),
    CCC: series('10', { 19: '11' }),
    SPY: series('10', { 19: '50' }),
  });
  const strategy = momentumStrategy(L2S1);

  it('decides only on the first session of a new month, never on the first day of history', () => {
    expect(strategy.decide(new BarView(data, 0))).toBeNull();
    expect(strategy.decide(new BarView(data, 19))).toBeNull();
    expect(strategy.decide(new BarView(data, FEB + 1))).toBeNull();
    expect(strategy.decide(new BarView(data, FEB))).not.toBeNull();
  });

  it('holds the top K by return over the lookback, ending S sessions before today, with equal weights', () => {
    // Window for t = 20, L = 2, S = 1: close[17] → close[19].
    expect(strategy.decide(new BarView(data, FEB))).toEqual({
      weights: { AAA: '0.5', BBB: '0.5' },
      rebalance: true,
    });
  });

  it('never ranks an excluded symbol, even with the highest return', () => {
    const decision = strategy.decide(new BarView(data, FEB));
    expect(Object.keys(decision?.weights ?? {})).not.toContain('SPY');
  });

  it("ignores today's close when S > 0", () => {
    const jumped = dataset({
      AAA: series('10', { 19: '13' }),
      BBB: series('10', { 19: '12' }),
      CCC: series('10', { 19: '11', [FEB]: '1000' }),
      SPY: series('10'),
    });
    expect(Object.keys(strategy.decide(new BarView(jumped, FEB))?.weights ?? {})).toEqual([
      'AAA',
      'BBB',
    ]);
  });

  it("uses today's close when S = 0", () => {
    const jumped = dataset({
      AAA: series('10', { 19: '13' }),
      BBB: series('10', { 19: '12' }),
      CCC: series('10', { 19: '11', [FEB]: '1000' }),
      SPY: series('10'),
    });
    const noSkip = momentumStrategy({ ...L2S1, skipDays: '0' });
    // Window close[18] → close[20]: CCC +9900%, AAA +30%.
    expect(noSkip.decide(new BarView(jumped, FEB))?.weights).toEqual({
      AAA: '0.5',
      CCC: '0.5',
    });
  });
});

describe('S-MOM scoring edge cases', () => {
  it('skips a symbol with any gap in the L + S + 1 sessions when maxMissing = 0', () => {
    const gapped = dataset({
      AAA: series('10', { 19: '13' }),
      BBB: series('10', { 18: null, 19: '12' }),
      CCC: series('10', { 19: '11' }),
      SPY: series('10'),
    });
    expect(momentumStrategy(L2S1).decide(new BarView(gapped, FEB))?.weights).toEqual({
      AAA: '0.5',
      CCC: '0.5',
    });
  });

  describe('with a gap tolerance', () => {
    // L = 4, S = 1: window t − 5 … t = indexes 15 … 20; score close[15] → close[19].
    const L4S1 = {
      topK: '3',
      lookbackDays: '4',
      skipDays: '1',
      exclude: 'SPY',
      maxMissing: '2',
      trendSymbol: 'SPY',
      trendDays: '0',
    };
    const decide = (specs: Record<string, (BarSpec | null)[]>) =>
      momentumStrategy(L4S1).decide(new BarView(dataset({ ...specs, SPY: series('10') }), FEB))
        ?.weights;

    it('scores a symbol missing up to maxMissing sessions between the end points', () => {
      expect(
        decide({
          AAA: series('10', { 16: null, 17: null, 19: '13' }),
          BBB: series('10', { 18: null, 19: '12' }),
        }),
      ).toEqual({ AAA: '0.333333333333', BBB: '0.333333333333' });
    });

    it('skips a symbol missing more than maxMissing sessions', () => {
      expect(
        decide({
          AAA: series('10', { 16: null, 17: null, 18: null, 19: '13' }),
          BBB: series('10', { 19: '12' }),
        }),
      ).toEqual({ BBB: '0.333333333333' });
    });

    it.each([
      ['the start session t − L − S', 15],
      ['the end session t − S', 19],
      ['today', FEB],
    ])('skips a symbol missing %s, whatever the tolerance', (_name, index) => {
      expect(
        decide({
          AAA: series('10', { 19: '13', [index]: null }),
          BBB: series('10', { 19: '12' }),
        }),
      ).toEqual({ BBB: '0.333333333333' });
    });
  });

  it('breaks equal scores by symbol', () => {
    const tied = dataset({
      BBB: series('10', { 19: '12' }),
      AAA: series('10', { 19: '12' }),
      SPY: series('10'),
    });
    expect(
      momentumStrategy({ ...L2S1, topK: '1' }).decide(new BarView(tied, FEB))?.weights,
    ).toEqual({ AAA: '1' });
  });

  it('gives 1/K to each scored symbol when fewer than K qualify, leaving the rest in cash', () => {
    const data = dataset({
      AAA: series('10', { 19: '13' }),
      BBB: series('10', { 19: '12' }),
      SPY: series('10'),
    });
    const weights = momentumStrategy({ ...L2S1, topK: '3' }).decide(
      new BarView(data, FEB),
    )?.weights;
    expect(weights).toEqual({ AAA: '0.333333333333', BBB: '0.333333333333' });
    expect(() => validateTargets(weights ?? {}, data.content.symbols)).not.toThrow();
  });

  it('holds cash while history is shorter than L + S + 1 sessions', () => {
    const data = dataset({ AAA: series('10', { 19: '13' }), SPY: series('10') });
    expect(
      momentumStrategy({ ...L2S1, lookbackDays: '20' }).decide(new BarView(data, FEB)),
    ).toEqual({ weights: {}, rebalance: true });
  });

  it('keeps total weight at or below 1 for every K', () => {
    for (let k = 1; k <= 60; k++) {
      const weight = momentumStrategy({ ...L2S1, topK: String(k) }).parameters;
      expect(weight.topK).toBe(String(k));
      const each = Decimal.parse('1').divide(Decimal.parse(String(k)), 12, 'TOWARD_ZERO');
      expect(
        each.multiply(Decimal.parse(String(k))).compare(Decimal.parse('1')),
      ).toBeLessThanOrEqual(0);
    }
  });
});

describe('S-MOM trend filter', () => {
  // trendDays = 3: SPY is "on" when its close is strictly above the mean of
  // its last three closes (that day included). Flat SPY is off.
  const withTrend = momentumStrategy({ ...L2S1, trendDays: '3' });
  const monthData = (spy: Readonly<Record<number, string | null>>) =>
    dataset({
      AAA: series('10', { 19: '13' }),
      BBB: series('10', { 19: '12' }),
      CCC: series('10', { 19: '11' }),
      SPY: series('10', spy),
    });
  // Mid-February data: picks scored close[19] → close[21] at t = 22.
  const midData = (spy: Readonly<Record<number, string | null>>) =>
    dataset({
      AAA: series('10', { 21: '13' }),
      BBB: series('10', { 21: '12' }),
      CCC: series('10', { 21: '11' }),
      SPY: series('10', spy),
    });

  it('is off by default and leaves the monthly schedule unchanged', () => {
    const data = monthData({});
    expect(momentumStrategy(L2S1).decide(new BarView(data, FEB))?.weights).toEqual({
      AAA: '0.5',
      BBB: '0.5',
    });
    expect(momentumStrategy(L2S1).decide(new BarView(midData({ 22: '11' }), 22))).toBeNull();
  });

  it('picks at a month start while the trend symbol is above its average', () => {
    expect(withTrend.decide(new BarView(monthData({ [FEB]: '11' }), FEB))).toEqual({
      weights: { AAA: '0.5', BBB: '0.5' },
      rebalance: true,
    });
  });

  it('holds cash at a month start while the trend symbol is not above its average', () => {
    expect(withTrend.decide(new BarView(monthData({}), FEB))).toEqual({
      weights: {},
      rebalance: true,
    });
  });

  it('goes to cash the session the trend turns off, mid-month', () => {
    expect(withTrend.decide(new BarView(midData({ 21: '11' }), 22))).toEqual({
      weights: {},
      rebalance: true,
    });
  });

  it('picks the session the trend turns back on, mid-month', () => {
    expect(withTrend.decide(new BarView(midData({ 22: '11' }), 22))).toEqual({
      weights: { AAA: '0.5', BBB: '0.5' },
      rebalance: true,
    });
  });

  it('keeps the target mid-month while the trend state is unchanged', () => {
    expect(withTrend.decide(new BarView(midData({ 21: '11', 22: '12' }), 22))).toBeNull();
    expect(withTrend.decide(new BarView(midData({}), 22))).toBeNull();
  });

  it('treats too little trend history as off', () => {
    const long = momentumStrategy({ ...L2S1, trendDays: '30' });
    expect(long.decide(new BarView(monthData({ [FEB]: '50' }), FEB))?.weights).toEqual({});
  });

  it('skips trend gaps when averaging', () => {
    // Closes used: 20 → 11, 19 → 10, 17 → 10 (18 missing): 11 > 10.33, so on.
    expect(
      withTrend.decide(new BarView(monthData({ 18: null, [FEB]: '11' }), FEB))?.weights,
    ).toEqual({ AAA: '0.5', BBB: '0.5' });
  });

  it('turns the filter off once the trend data is more than maxTrendCarry sessions stale', () => {
    expect(maxTrendCarry).toBe(5);
    // Last SPY bar at 15 (on). Session 20 carries it (5 back); session 21 is 6 back: off.
    const stale = midData({
      15: '11',
      16: null,
      17: null,
      18: null,
      19: null,
      20: null,
      21: null,
      22: null,
    });
    expect(withTrend.decide(new BarView(stale, FEB))?.weights).toEqual({ AAA: '0.5', BBB: '0.5' });
    expect(withTrend.decide(new BarView(stale, 21))).toEqual({ weights: {}, rebalance: true });
    expect(withTrend.decide(new BarView(stale, 22))).toBeNull();
  });

  it('carries the last known trend state through a session without a trend bar', () => {
    // Month start with no SPY bar: the state from session 19 (on) is used.
    expect(
      withTrend.decide(new BarView(monthData({ 19: '11', [FEB]: null }), FEB))?.weights,
    ).toEqual({ AAA: '0.5', BBB: '0.5' });
    // Mid-month gap after an "on" session: holdings are kept, not sold.
    expect(withTrend.decide(new BarView(midData({ 21: '11', 22: null }), 22))).toBeNull();
    // Mid-month gap after an "off" session: still nothing to do.
    expect(withTrend.decide(new BarView(midData({ 22: null }), 22))).toBeNull();
  });
});

describe('S-MOM parameters', () => {
  it('registers with the M10 MOM-10 defaults', () => {
    expect(strategyDefaults['S-MOM']).toEqual({
      topK: '10',
      lookbackDays: '126',
      skipDays: '21',
      exclude: 'SPY',
      maxMissing: '3',
      trendSymbol: 'SPY',
      trendDays: '0',
    });
    const strategy = createStrategy('S-MOM');
    expect(strategy.id).toBe('S-MOM');
    expect(strategy.version).toBe('5');
    expect(strategy.parameters).toEqual({
      topK: '10',
      lookbackDays: '126',
      skipDays: '21',
      exclude: 'SPY',
      maxMissing: '3',
      trendSymbol: 'SPY',
      trendDays: '0',
    });
  });

  it.each([
    { topK: '0' },
    { topK: '61' },
    { topK: '01' },
    { topK: '1.5' },
    { lookbackDays: '0' },
    { lookbackDays: '1001' },
    { skipDays: '251' },
    { skipDays: '-1' },
    { exclude: 'spy' },
    { exclude: 'SPY,SPY' },
    { exclude: 'SPY,' },
    { maxMissing: '-1' },
    { maxMissing: '251' },
    { maxMissing: '1.5' },
    { trendDays: '1' },
    { trendDays: '1001' },
    { trendSymbol: 'spy' },
    { trendSymbol: '' },
  ])('refuses invalid parameters %j', (override) => {
    expect(() => createStrategy('S-MOM', override)).toThrow(StrategyError);
  });

  it('refuses unknown parameter names', () => {
    expect(() => createStrategy('S-MOM', { symbol: 'SPY' })).toThrow(StrategyError);
  });

  it('accepts an empty exclusion list and canonicalises its order', () => {
    expect(createStrategy('S-MOM', { exclude: '' }).parameters.exclude).toBe('');
    expect(createStrategy('S-MOM', { exclude: 'SPY,AAA' }).parameters.exclude).toBe('AAA,SPY');
  });
});

describe('S-MOM through the M05 engine and M04 gate', () => {
  function walk(seed: number, days: number, start: number, drift: number): BarSpec[] {
    const random = prng(seed);
    let cents = start;
    return Array.from({ length: days }, () => {
      cents = Math.max(500, cents + Math.floor((random() - 0.5 + drift) * cents * 0.03));
      const spread = 1 + Math.floor(random() * cents * 0.015);
      return {
        o: centsToPrice(cents),
        h: centsToPrice(cents + spread),
        l: centsToPrice(cents - spread),
        c: centsToPrice(cents),
      };
    });
  }
  const symbols = ['AAA', 'BBB', 'CCC', 'DDD', 'EEE', 'FFF', 'SPY'];
  const days = 130;
  const data = dataset(
    Object.fromEntries(
      symbols.map((symbol, index) => [
        symbol,
        walk(index + 11, days, 10000 + index * 1000, (index - 3) * 0.01),
      ]),
    ),
    { holdoutAt: 120 },
  );

  it('runs reproducibly, holds at most K names, never shorts and never goes below zero cash', () => {
    const input = {
      dataset: data,
      policy: policy({ allowedSymbols: symbols, maxPositionPct: '30', maxPositions: '5' }),
      strategy: createStrategy('S-MOM', { topK: '3', lookbackDays: '10', skipDays: '2' }),
      benchmarkSymbol: 'SPY',
      initialCash: Decimal.parse('100000.00'),
      limitBandBps: Decimal.parse('50'),
      holdout: false,
      codeVersion: 'test',
    };
    const first = runBacktest(input);
    const second = runBacktest(input);
    expect(second.runId).toBe(first.runId);
    expect(first.manifest.strategy.id).toBe('S-MOM');
    const engine = first.strategy.engine;
    expect(engine.trades.length).toBeGreaterThan(0);
    for (const mark of engine.marks) expect(Decimal.parse(mark.cash).isNegative()).toBe(false);
    for (const target of engine.targets) {
      const held = Object.keys(target.weights);
      expect(held.length).toBeLessThanOrEqual(3);
      expect(held).not.toContain('SPY');
    }
    for (const quantity of Object.values(engine.finalHoldings))
      expect(Decimal.parse(quantity).isNegative()).toBe(false);
  });
});
