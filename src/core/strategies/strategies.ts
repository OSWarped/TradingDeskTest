import { Decimal } from '../money/decimal.js';
import { symbolPattern } from '../risk/policy.js';
import {
  StrategyError,
  type BarView,
  type Strategy,
  type StrategyDecision,
} from '../backtest/strategy.js';
import { momentumDefaults, momentumStrategy } from './momentum.js';

/**
 * The M05 strategies (owner selection STRAT). They exist to show that the
 * harness works and are not recommendations to trade.
 */

export const strategyIds = ['S-HOLD', 'S-TREND', 'S-REBAL', 'S-MOM'] as const;
export type StrategyId = (typeof strategyIds)[number];

/** Owner-selected defaults (M05 authorization §6 STRAT and BENCH). */
export const strategyDefaults: Readonly<Record<StrategyId, Readonly<Record<string, string>>>> = {
  'S-HOLD': { symbol: 'SPY' },
  'S-TREND': { symbol: 'SPY', smaDays: '200' },
  'S-REBAL': { weights: 'AGG=0.4,SPY=0.6' },
  /** M10 owner selection STRAT = MOM-10. */
  'S-MOM': momentumDefaults,
};

const decision = (weights: Readonly<Record<string, string>>, rebalance = false) =>
  Object.freeze({ weights: Object.freeze({ ...weights }), rebalance }) as StrategyDecision;

function symbolParameter(value: string | undefined): string {
  if (value === undefined || !symbolPattern.test(value)) throw new StrategyError('parameters');
  return value;
}

/** S-HOLD: hold `symbol` fully from the first day; never trades again once filled. */
export function holdStrategy(symbol: string): Strategy {
  const held = symbolParameter(symbol);
  return Object.freeze({
    id: 'S-HOLD',
    version: '1',
    parameters: Object.freeze({ symbol: held }),
    decide: () => decision({ [held]: '1' }),
  });
}

/** Simple moving average of `closes`, exact to 12 places (HALF_EVEN). */
export function simpleMovingAverage(closes: readonly Decimal[]): Decimal {
  let total = Decimal.zero();
  for (const close of closes) total = total.add(close);
  return total.divide(Decimal.parse(String(closes.length)), 12, 'HALF_EVEN');
}

/**
 * S-TREND: hold `symbol` while today's close is strictly above its `smaDays`
 * simple moving average (today included), otherwise hold cash. Until enough
 * history exists the strategy holds cash.
 */
export function trendStrategy(symbol: string, smaDays: string): Strategy {
  const held = symbolParameter(symbol);
  if (!/^[1-9]\d{0,3}$/.test(smaDays)) throw new StrategyError('parameters');
  const days = Number(smaDays);
  if (days < 2) throw new StrategyError('parameters');
  return Object.freeze({
    id: 'S-TREND',
    version: '1',
    parameters: Object.freeze({ symbol: held, smaDays }),
    decide(view: BarView) {
      const today = view.bar(held);
      if (!today) return null;
      const closes = view.closes(held, days);
      if (closes.length < days) return decision({});
      return today.close.compare(simpleMovingAverage(closes)) > 0
        ? decision({ [held]: '1' })
        : decision({});
    },
  });
}

/** The strategy the paper trade cycle runs (M06), shared with its measurement (M07). */
export const liveStrategy = (): Strategy => trendStrategy('SPY', '100');

/** Parse `SYM=w,SYM=w` (sorted, unique, weights summing to ≤ 1). */
export function parseWeights(value: string): Readonly<Record<string, string>> {
  const result: Record<string, string> = {};
  let total = Decimal.zero();
  const parts = value.split(',');
  if (parts.length < 1 || parts.length > 20) throw new StrategyError('parameters');
  for (const part of parts) {
    const [symbol, weight, extra] = part.split('=');
    if (extra !== undefined || weight === undefined) throw new StrategyError('parameters');
    symbolParameter(symbol);
    if (symbol === undefined || symbol in result) throw new StrategyError('parameters');
    let parsed: Decimal;
    try {
      parsed = Decimal.parse(weight);
    } catch {
      throw new StrategyError('parameters');
    }
    if (!parsed.isPositive() || parsed.scale > 6) throw new StrategyError('parameters');
    total = total.add(parsed);
    result[symbol] = weight;
  }
  if (total.compare(Decimal.parse('1')) > 0) throw new StrategyError('parameters');
  const sorted = Object.keys(result).sort();
  return Object.freeze(Object.fromEntries(sorted.map((symbol) => [symbol, result[symbol] ?? ''])));
}

/**
 * S-REBAL: a fixed-weight portfolio, re-issued on the first trading day of
 * each calendar month (and on the first day of the run's history).
 */
export function rebalanceStrategy(weights: string): Strategy {
  const parsed = parseWeights(weights);
  const canonical = Object.entries(parsed)
    .map(([symbol, weight]) => `${symbol}=${weight}`)
    .join(',');
  return Object.freeze({
    id: 'S-REBAL',
    version: '1',
    parameters: Object.freeze({ weights: canonical }),
    decide(view: BarView) {
      const index = view.today;
      const newMonth =
        index === 0 || view.date(index).slice(0, 7) !== view.date(index - 1).slice(0, 7);
      return decision(parsed, newMonth);
    },
  });
}

/** Build a strategy from its id and owner-supplied parameters (defaults fill gaps). */
export function createStrategy(
  id: string,
  overrides: Readonly<Record<string, string>> = {},
): Strategy {
  if (!(strategyIds as readonly string[]).includes(id)) throw new StrategyError('parameters');
  const strategyId = id as StrategyId;
  const defaults = strategyDefaults[strategyId];
  for (const key of Object.keys(overrides))
    if (!(key in defaults)) throw new StrategyError('parameters');
  const parameters = { ...defaults, ...overrides };
  switch (strategyId) {
    case 'S-HOLD':
      return holdStrategy(parameters.symbol ?? '');
    case 'S-TREND':
      return trendStrategy(parameters.symbol ?? '', parameters.smaDays ?? '');
    case 'S-REBAL':
      return rebalanceStrategy(parameters.weights ?? '');
    case 'S-MOM':
      return momentumStrategy(parameters);
  }
}
