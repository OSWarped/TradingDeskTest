import { computeMetrics } from '../backtest/metrics.js';
import type { DailyMark } from '../backtest/engine.js';
import { plainAmount } from '../execution/target.js';
import { Decimal } from '../money/decimal.js';
import { digest } from '../risk/canonical.js';
import {
  MeasurementError,
  type BenchmarkPoint,
  type CopiedCycle,
  type DailyRecord,
  type TradingActivity,
  type Trial,
  type TrialSettings,
} from './contracts.js';
import { measuredOrders, orderSession } from './ledger.js';

/**
 * Scores one trial from stored records only, so the same records always give the
 * same result. It reads no clock, network or environment.
 */

export const minimumSessions = 60;
const zero = Decimal.zero();
const one = Decimal.parse('1');
const hundred = Decimal.parse('100');
/** A one-day gap this large between raw and adjusted returns is a split, not a dividend. */
const splitTolerance = Decimal.parse('0.1');

const cents = (value: Decimal) => value.rescale(2, 'HALF_EVEN').toString();
const ratio = (a: Decimal, b: Decimal) => a.divide(b, 18, 'HALF_EVEN');

/** Amounts are compared by value, so rewriting `100000` as `100000.00` changes nothing. */
export const settingsIdOf = (settings: TrialSettings): string =>
  digest({
    ...settings,
    budgetUsd: plainAmount(settings.budgetUsd),
    limitBandBps: plainAmount(settings.limitBandBps),
    maxPositionPct: plainAmount(settings.maxPositionPct),
    cashReservePct: plainAmount(settings.cashReservePct),
  });

export interface Series {
  readonly endValue: string;
  readonly profit: string;
  readonly totalReturn: string;
  readonly maxDrawdown: string;
}

export interface TradeLine {
  readonly date: string;
  readonly symbol: string;
  readonly side: 'BUY' | 'SELL';
  readonly quantity: string;
  readonly price: string;
  /** Profit on a sale against the average price paid, or null for a buy. */
  readonly profit: string | null;
  /** Amount paid above (or received below) the price when the order was sized. */
  readonly cost: string | null;
}

export interface Score {
  readonly format: 'm07-score-v1';
  readonly trial: string;
  readonly settings: TrialSettings;
  readonly status: 'ACTIVE' | 'ENDED' | 'BROKEN';
  /** Why and from which session the trial stopped counting. */
  readonly stopped: { readonly session: string; readonly reason: string } | null;
  readonly verdict:
    'AHEAD' | 'BEHIND' | 'DEPENDS_ON_DIVIDENDS' | 'TOO_EARLY' | 'UNCHECKED' | 'NOT_VALID';
  readonly startSession: string;
  readonly lastSession: string;
  readonly sessions: string;
  readonly missingSessions: readonly string[];
  readonly uncheckedSessions: readonly string[];
  readonly startValue: string;
  readonly account: Series & { readonly annualizedReturn: string | null };
  readonly spy: Series;
  readonly spyWithoutDividends: Series;
  readonly spyAtPositionCap: Series;
  /** Account profit less SPY profit, with dividends. */
  readonly difference: string;
  readonly averageInvested: string | null;
  readonly trades: readonly TradeLine[];
  readonly unsettledOrders: string;
  readonly tradingCost: string;
  readonly tradesWithoutReference: string;
  readonly realizedProfit: string;
  readonly unrealizedProfit: string | null;
  readonly daily: readonly {
    readonly session: string;
    readonly account: string | null;
    readonly spy: string;
  }[];
}

function series(start: Decimal, dates: readonly string[], values: readonly Decimal[]): Series {
  const marks: DailyMark[] = values.map((value, index) => ({
    date: dates[index] ?? '',
    cash: '0',
    positionsValue: '0',
    equity: value.rescale(12, 'HALF_EVEN').toString(),
  }));
  const metrics = computeMetrics(marks, []);
  const end = values.at(-1) ?? start;
  return {
    endValue: cents(end),
    profit: cents(end.subtract(start)),
    totalReturn: metrics.totalReturn,
    maxDrawdown: metrics.maxDrawdown,
  };
}

/** SPY growth from the first point, with dividends and without them. */
function growth(points: readonly BenchmarkPoint[]): { total: Decimal[]; price: Decimal[] } {
  const total: Decimal[] = [one];
  const price: Decimal[] = [one];
  for (let i = 1; i < points.length; i++) {
    const [first, before, now] = [points[0], points[i - 1], points[i]];
    if (!first || !before || !now) throw new MeasurementError('benchmark');
    total.push(ratio(Decimal.parse(now.adjusted), Decimal.parse(first.adjusted)));
    const raw = ratio(Decimal.parse(now.raw), Decimal.parse(before.raw));
    const adjusted = ratio(Decimal.parse(now.adjusted), Decimal.parse(before.adjusted));
    const gap = ratio(raw, adjusted).subtract(one);
    const split = (gap.isNegative() ? zero.subtract(gap) : gap).compare(splitTolerance) > 0;
    price.push((price[i - 1] ?? one).multiply(split ? adjusted : raw).rescale(18, 'HALF_EVEN'));
  }
  return { total, price };
}

/** The price each order was sized from, by request id. */
function referencePrices(cycles: readonly CopiedCycle[]): ReadonlyMap<string, Decimal> {
  const prices = new Map<string, Decimal>();
  for (const cycle of cycles) {
    const record = JSON.parse(cycle.recordJson) as {
      referencePrice?: unknown;
      proposals?: readonly { requestId?: unknown }[];
    };
    if (typeof record.referencePrice !== 'string') continue;
    for (const { requestId } of record.proposals ?? [])
      if (typeof requestId === 'string')
        prices.set(requestId, Decimal.parse(record.referencePrice));
  }
  return prices;
}

/** Where the trial stopped counting: the first record that breaks it, if any. */
function stopOf(
  trial: Trial,
  records: readonly DailyRecord[],
  calendar: readonly string[],
): { index: number; status: 'ENDED' | 'BROKEN'; reason: string } | null {
  for (const [index, record] of records.entries()) {
    if (record.problems.length > 0)
      return { index, status: 'BROKEN', reason: record.problems.join(', ') };
    // Later data can show that a session was missing when the value was dated.
    const observed = record.observedAt.slice(0, 10);
    if (calendar.filter((date) => date < observed).at(-1) !== record.session)
      return { index, status: 'BROKEN', reason: 'MISDATED' };
    if (record.settingsId !== trial.settingsId)
      return { index, status: 'ENDED', reason: 'SETTINGS_CHANGED' };
  }
  return null;
}

export function scoreTrial(
  trial: Trial,
  daily: readonly DailyRecord[],
  activity: TradingActivity,
): Score {
  const all = [trial.baseline, ...daily];
  const stop = stopOf(
    trial,
    all,
    (all.at(-1) ?? trial.baseline).benchmark.map((point) => point.date),
  );
  // The first record is the baseline itself, so one always remains.
  const counted = stop ? all.slice(0, Math.max(stop.index, 1)) : all;
  const last = counted.at(-1) ?? trial.baseline;
  const points = last.benchmark;
  const dates = points.map((point) => point.date);
  if (dates[0] !== trial.baseline.session || dates.at(-1) !== last.session)
    throw new MeasurementError('benchmark');

  const start = Decimal.parse(trial.baseline.equity);
  const equities = counted.map((record) => Decimal.parse(record.equity));
  const { total, price } = growth(points);
  const cap = Decimal.parse(trial.settings.maxPositionPct).divide(hundred, 18, 'HALF_EVEN');
  const free = hundred
    .subtract(Decimal.parse(trial.settings.cashReservePct))
    .divide(hundred, 18, 'HALF_EVEN');
  const budget = Decimal.parse(trial.settings.budgetUsd);
  const sizing = budget.compare(start) < 0 ? budget : start;
  const invested = sizing.multiply(cap.compare(free) < 0 ? cap : free);

  const account = series(
    start,
    counted.map((record) => record.session),
    equities,
  );
  const spyValues = total.map((factor) => start.multiply(factor));
  const spy = series(start, dates, spyValues);
  const spyWithoutDividends = series(
    start,
    dates,
    price.map((factor) => start.multiply(factor)),
  );
  const spyAtPositionCap = series(
    start,
    dates,
    total.map((factor) => start.add(invested.multiply(factor.subtract(one)))),
  );

  const recorded = new Map(counted.map((record) => [record.session, record]));
  const missing = dates.filter((date) => !recorded.has(date));
  const sessions = dates.length - 1;
  const enough = sessions >= minimumSessions;
  const end = equities.at(-1) ?? start;
  const beats = (factor: Decimal | undefined) => end.compare(start.multiply(factor ?? one)) > 0;
  const beatsTotal = beats(total.at(-1));
  // An unchecked value is never confirmed later, so no verdict rests on one (M07R-02).
  const verdict =
    stop?.status === 'BROKEN'
      ? 'NOT_VALID'
      : last.cashBasis === null
        ? 'UNCHECKED'
        : !enough
          ? 'TOO_EARLY'
          : beatsTotal !== beats(price.at(-1))
            ? 'DEPENDS_ON_DIVIDENDS'
            : beatsTotal
              ? 'AHEAD'
              : 'BEHIND';

  const shares = counted.flatMap((record, index) =>
    record.positionsValue === null
      ? []
      : [ratio(Decimal.parse(record.positionsValue), equities[index] ?? start)],
  );

  // Trades, including the cost of shares bought before the trial began.
  const orders = measuredOrders(activity).filter((order) => orderSession(order) <= last.session);
  const references = referencePrices(activity.cycles);
  const book = new Map<string, { quantity: Decimal; cost: Decimal }>();
  const trades: TradeLine[] = [];
  let tradingCost = zero;
  let realized = zero;
  let withoutReference = 0;
  for (const order of orders) {
    if (!order.filled.isPositive()) continue;
    const held = book.get(order.symbol) ?? { quantity: zero, cost: zero };
    const notional = order.filled.multiply(order.price);
    let profit: Decimal | null = null;
    if (order.side === 'BUY')
      book.set(order.symbol, {
        quantity: held.quantity.add(order.filled),
        cost: held.cost.add(notional),
      });
    else {
      const left = held.quantity.subtract(order.filled);
      if (left.isNegative()) throw new MeasurementError('activity');
      const basis = left.isZero()
        ? held.cost
        : held.cost.multiply(order.filled).divide(held.quantity, 18, 'HALF_EVEN');
      profit = notional.subtract(basis);
      book.set(order.symbol, { quantity: left, cost: held.cost.subtract(basis) });
    }
    if (orderSession(order) <= trial.baseline.session) continue;
    const reference = references.get(order.requestId);
    const slip = reference ? order.price.subtract(reference) : null;
    const cost = slip
      ? order.filled.multiply(order.side === 'BUY' ? slip : zero.subtract(slip))
      : null;
    if (cost) tradingCost = tradingCost.add(cost);
    else withoutReference += 1;
    if (profit) realized = realized.add(profit);
    trades.push({
      date: orderSession(order),
      symbol: order.symbol,
      side: order.side,
      quantity: order.filled.toString(),
      price: order.price.toString(),
      profit: profit ? cents(profit) : null,
      cost: cost ? cents(cost) : null,
    });
  }
  const openCost = [...book.values()].reduce((sum, entry) => sum.add(entry.cost), zero);

  const annualized =
    enough && missing.length === 0
      ? computeMetrics(
          counted.map((record) => ({
            date: record.session,
            cash: '0',
            positionsValue: '0',
            equity: record.equity,
          })),
          [],
        ).annualizedReturn
      : null;

  return {
    format: 'm07-score-v1',
    trial: trial.name,
    settings: trial.settings,
    status: stop?.status ?? 'ACTIVE',
    stopped: stop ? { session: all[stop.index]?.session ?? '', reason: stop.reason } : null,
    verdict,
    startSession: trial.baseline.session,
    lastSession: last.session,
    sessions: String(sessions),
    missingSessions: missing,
    uncheckedSessions: counted
      .filter((record) => record.cashBasis === null)
      .map((record) => record.session),
    startValue: cents(start),
    account: { ...account, annualizedReturn: annualized },
    spy,
    spyWithoutDividends,
    spyAtPositionCap,
    difference: cents(end.subtract(spyValues.at(-1) ?? start)),
    averageInvested:
      shares.length === 0
        ? null
        : shares
            .reduce((sum, share) => sum.add(share), zero)
            .divide(Decimal.parse(String(shares.length)), 6, 'HALF_EVEN')
            .toString(),
    trades,
    unsettledOrders: String(orders.filter((order) => !order.settled).length),
    tradingCost: cents(tradingCost),
    tradesWithoutReference: String(withoutReference),
    realizedProfit: cents(realized),
    unrealizedProfit:
      last.positionsValue === null
        ? null
        : cents(Decimal.parse(last.positionsValue).subtract(openCost)),
    daily: dates.map((session, index) => ({
      session,
      account: recorded.has(session) ? cents(Decimal.parse(recorded.get(session)?.equity)) : null,
      spy: cents(spyValues[index] ?? start),
    })),
  };
}
