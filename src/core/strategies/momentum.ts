import { Decimal } from '../money/decimal.js';
import {
  StrategyError,
  type BarView,
  type Strategy,
  type StrategyDecision,
} from '../backtest/strategy.js';
import { symbolPattern } from '../risk/policy.js';

/**
 * S-MOM (M10 owner selection STRAT = MOM-10): cross-sectional momentum.
 *
 * On the first trading day of each calendar month (never on the first day of
 * the run's history, which has no previous day to compare), every dataset
 * symbol not in `exclude` is scored by its return from close[t − L − S] to
 * close[t − S], where L is `lookbackDays` and S is `skipDays`. A symbol needs a
 * bar today and on both of those sessions, and may miss at most `maxMissing` of
 * the L + S + 1 sessions from t − L − S to today (a provider gap such as IEX's
 * missing NYSE day 2021-10-25); symbols with more gaps are skipped that month. The top `topK` by score (ties by symbol) get
 * an equal target weight of 1/K, truncated to 12 places; everything else is
 * zero. With fewer than K scored symbols, the scored ones still get 1/K each
 * and the rest stays in cash. Between rebalances the target is kept.
 *
 * Optional trend filter (`trendDays` > 0, off by default): the strategy is
 * invested only while `trendSymbol` closed strictly above the simple average
 * of its last `trendDays` closes (that close included). Gaps in the trend
 * symbol are skipped when averaging, and on a session without a trend bar the
 * last known state carries forward for at most `maxTrendCarry` sessions;
 * after that the filter is off (stale trend data never keeps the portfolio
 * invested). It is checked every session: when the
 * filter turns off the target becomes all cash at once, and when it turns back
 * on the momentum picks are made that session, not at the next month start.
 * With fewer than `trendDays` closes the filter is off (cash). Like S-TREND,
 * which keeps its target on a day without a bar, a short gap changes nothing.
 */

/** Most sessions a trend state is carried through missing trend bars. */
export const maxTrendCarry = 5;

export const momentumDefaults = Object.freeze({
  topK: '10',
  lookbackDays: '126',
  skipDays: '21',
  exclude: 'SPY',
  maxMissing: '3',
  trendSymbol: 'SPY',
  trendDays: '0',
});

function integerParameter(value: string | undefined, min: number, max: number): number {
  if (value === undefined || !/^(0|[1-9]\d{0,3})$/.test(value))
    throw new StrategyError('parameters');
  const parsed = Number(value);
  if (parsed < min || parsed > max) throw new StrategyError('parameters');
  return parsed;
}

function excludeParameter(value: string | undefined): readonly string[] {
  if (value === undefined) throw new StrategyError('parameters');
  if (value === '') return Object.freeze([]);
  const symbols = value.split(',');
  if (
    symbols.length > 20 ||
    symbols.some((symbol) => !symbolPattern.test(symbol)) ||
    new Set(symbols).size !== symbols.length
  )
    throw new StrategyError('parameters');
  return Object.freeze([...symbols].sort());
}

export function momentumStrategy(parameters: {
  readonly topK?: string;
  readonly lookbackDays?: string;
  readonly skipDays?: string;
  readonly exclude?: string;
  readonly maxMissing?: string;
  readonly trendSymbol?: string;
  readonly trendDays?: string;
}): Strategy {
  const topK = integerParameter(parameters.topK, 1, 60);
  const lookback = integerParameter(parameters.lookbackDays, 1, 1000);
  const skip = integerParameter(parameters.skipDays, 0, 250);
  const exclude = excludeParameter(parameters.exclude);
  const maxMissing = integerParameter(parameters.maxMissing, 0, 250);
  const trendSymbol = parameters.trendSymbol ?? '';
  if (!symbolPattern.test(trendSymbol)) throw new StrategyError('parameters');
  const trendDays = integerParameter(parameters.trendDays, 0, 1000);
  if (trendDays === 1) throw new StrategyError('parameters');
  const weight = Decimal.parse('1')
    .divide(Decimal.parse(String(topK)), 12, 'TOWARD_ZERO')
    .toString()
    .replace(/\.?0+$/, '');
  const span = lookback + skip;

  /**
   * The trend state on session `index`: taken from the most recent session at
   * or before `index` with a trend bar, comparing that close with the average of
   * the last `trendDays` closes ending there, gaps skipped.
   */
  function trendOn(view: BarView, index: number): boolean {
    let last = index;
    while (last >= 0 && !view.bar(trendSymbol, last)) last--;
    if (last < 0 || index - last > maxTrendCarry) return false;
    const closes: Decimal[] = [];
    for (let at = last; at >= 0 && closes.length < trendDays; at--) {
      const bar = view.bar(trendSymbol, at);
      if (bar) closes.push(bar.close);
    }
    if (closes.length < trendDays) return false;
    let total = Decimal.zero();
    for (const close of closes) total = total.add(close);
    const average = total.divide(Decimal.parse(String(trendDays)), 12, 'HALF_EVEN');
    return (closes[0] ?? Decimal.zero()).compare(average) > 0;
  }

  return Object.freeze({
    id: 'S-MOM',
    version: '5',
    parameters: Object.freeze({
      topK: String(topK),
      lookbackDays: String(lookback),
      skipDays: String(skip),
      exclude: exclude.join(','),
      maxMissing: String(maxMissing),
      trendSymbol,
      trendDays: String(trendDays),
    }),
    decide(view: BarView): StrategyDecision | null {
      const today = view.today;
      if (today === 0) return null;
      const monthStart = view.date(today).slice(0, 7) !== view.date(today - 1).slice(0, 7);
      if (trendDays > 0) {
        const on = trendOn(view, today);
        const wasOn = trendOn(view, today - 1);
        if (!on)
          return monthStart || wasOn
            ? Object.freeze({ weights: Object.freeze({}), rebalance: true })
            : null;
        if (!monthStart && wasOn) return null;
      } else if (!monthStart) return null;
      const scored: { readonly symbol: string; readonly score: Decimal }[] = [];
      if (today >= span) {
        for (const symbol of view.symbols) {
          if (exclude.includes(symbol)) continue;
          if (!view.bar(symbol, today)) continue;
          let missing = 0;
          for (let index = today - span; index <= today && missing <= maxMissing; index++)
            if (!view.bar(symbol, index)) missing++;
          if (missing > maxMissing) continue;
          const start = view.bar(symbol, today - span)?.close;
          const end = view.bar(symbol, today - skip)?.close;
          if (!start || !end) continue;
          scored.push({ symbol, score: end.subtract(start).divide(start, 12, 'HALF_EVEN') });
        }
      }
      scored.sort((a, b) => b.score.compare(a.score) || (a.symbol < b.symbol ? -1 : 1));
      const weights: Record<string, string> = {};
      for (const { symbol } of scored.slice(0, topK)) weights[symbol] = weight;
      return Object.freeze({ weights: Object.freeze(weights), rebalance: true });
    },
  });
}
