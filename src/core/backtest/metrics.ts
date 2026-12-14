import { Decimal, DecimalError } from '../money/decimal.js';
import { power, sqrt } from './decimal-math.js';
import type { DailyMark, TradeRecord } from './engine.js';

/**
 * Backtest metrics (M05 §3.5). Every value is an exact decimal computed with
 * documented rounding; nothing passes through a JavaScript number.
 *
 * - Daily return r_i = E_i / E_{i−1} − 1, at 12 places HALF_EVEN.
 * - Annualization uses 252 trading days per year.
 * - Volatility is the sample standard deviation of daily returns × √252.
 * - Sharpe = mean(r) / stdev(r) × √252 with a risk-free rate of 0.
 * - CAGR = (E_end / E_start)^(252 / n) − 1 over n daily returns.
 * - Maximum drawdown = max over days of (running peak − E) / running peak.
 * - Turnover = total traded notional / average equity.
 * - Exposure = average of positions value / equity.
 * Ratios are reported at 6 places HALF_EVEN; money at cents.
 */

export const tradingDaysPerYear = '252';
const returnScale = 12;
const reportScale = 6;
const one = Decimal.parse('1');
const zero = Decimal.zero();

export interface Metrics {
  readonly startEquity: string;
  readonly endEquity: string;
  readonly days: string;
  readonly totalReturn: string;
  readonly annualizedReturn: string | null;
  readonly annualizedVolatility: string | null;
  readonly sharpe: string | null;
  readonly maxDrawdown: string;
  readonly maxDrawdownPeakDate: string | null;
  readonly maxDrawdownTroughDate: string | null;
  readonly trades: string;
  readonly turnover: string;
  readonly totalFees: string;
  readonly totalSlippage: string;
  readonly averageExposure: string;
}

const round = (value: Decimal) => value.rescale(reportScale, 'HALF_EVEN').toString();

export function computeMetrics(
  marks: readonly DailyMark[],
  trades: readonly TradeRecord[],
): Metrics {
  if (marks.length === 0) throw new RangeError('No marks');
  const equities = marks.map((mark) => Decimal.parse(mark.equity));
  const first = equities[0] ?? one;
  const last = equities[equities.length - 1] ?? one;
  const returns: Decimal[] = [];
  for (let index = 1; index < equities.length; index++) {
    const previous = equities[index - 1] ?? one;
    const current = equities[index] ?? one;
    returns.push(current.divide(previous, returnScale, 'HALF_EVEN').subtract(one));
  }
  const n = returns.length;
  const year = Decimal.parse(tradingDaysPerYear);
  const rootYear = sqrt(year, returnScale);
  const totalReturn = last.divide(first, returnScale, 'HALF_EVEN').subtract(one);

  let annualizedReturn: string | null = null;
  if (n > 0 && last.isPositive()) {
    try {
      annualizedReturn = round(
        power(
          last.divide(first, 24, 'HALF_EVEN'),
          year.divide(Decimal.parse(String(n)), 12, 'HALF_EVEN'),
          returnScale,
        ).subtract(one),
      );
    } catch (error) {
      if (!(error instanceof DecimalError) || error.code !== 'DECIMAL_BOUNDS') throw error;
    }
  }

  let annualizedVolatility: string | null = null;
  let sharpe: string | null = null;
  if (n >= 2) {
    const count = Decimal.parse(String(n));
    const mean = returns
      .reduce((total, value) => total.add(value), zero)
      .divide(count, 24, 'HALF_EVEN');
    const squares = returns.reduce((total, value) => {
      const deviation = value.subtract(mean).rescale(18, 'HALF_EVEN');
      return total.add(deviation.multiply(deviation));
    }, zero);
    const variance = squares.divide(count.subtract(one), 36, 'HALF_EVEN');
    const deviation = sqrt(variance, 18);
    annualizedVolatility = round(deviation.multiply(rootYear));
    if (!deviation.isZero())
      sharpe = round(
        mean.rescale(18, 'HALF_EVEN').divide(deviation, 18, 'HALF_EVEN').multiply(rootYear),
      );
  }

  let peak = first;
  let peakDate = marks[0]?.date ?? null;
  let maxDrawdown = zero;
  let drawdownPeak: string | null = null;
  let drawdownTrough: string | null = null;
  marks.forEach((mark, index) => {
    const equity = equities[index] ?? one;
    if (equity.compare(peak) > 0) {
      peak = equity;
      peakDate = mark.date;
    }
    const drawdown = peak.subtract(equity).divide(peak, returnScale, 'HALF_EVEN');
    if (drawdown.compare(maxDrawdown) > 0) {
      maxDrawdown = drawdown;
      drawdownPeak = peakDate;
      drawdownTrough = mark.date;
    }
  });

  const count = Decimal.parse(String(marks.length));
  const averageEquity = equities
    .reduce((total, value) => total.add(value), zero)
    .divide(count, 12, 'HALF_EVEN');
  const exposure = marks
    .reduce((total, mark, index) => {
      const equity = equities[index] ?? one;
      return equity.isPositive()
        ? total.add(Decimal.parse(mark.positionsValue).divide(equity, returnScale, 'HALF_EVEN'))
        : total;
    }, zero)
    .divide(count, returnScale, 'HALF_EVEN');
  const notional = trades.reduce((total, trade) => total.add(Decimal.parse(trade.notional)), zero);
  const fees = trades.reduce((total, trade) => total.add(Decimal.parse(trade.fee)), zero);
  const slippage = trades.reduce((total, trade) => total.add(Decimal.parse(trade.slippage)), zero);

  return {
    startEquity: first.toString(),
    endEquity: last.toString(),
    days: String(marks.length),
    totalReturn: round(totalReturn),
    annualizedReturn,
    annualizedVolatility,
    sharpe,
    maxDrawdown: round(maxDrawdown),
    maxDrawdownPeakDate: drawdownPeak,
    maxDrawdownTroughDate: drawdownTrough,
    trades: String(trades.length),
    turnover: averageEquity.isPositive()
      ? round(notional.divide(averageEquity, returnScale, 'HALF_EVEN'))
      : '0.000000',
    totalFees: fees.rescale(2, 'HALF_EVEN').toString(),
    totalSlippage: slippage.rescale(2, 'HALF_EVEN').toString(),
    averageExposure: round(exposure),
  };
}
