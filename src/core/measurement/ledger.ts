import type { AccountSummary, PortfolioPosition } from '../contracts/provider-readers.js';
import { isPaperExecutionRequest } from '../execution/validation.js';
import { Decimal } from '../money/decimal.js';
import { MeasurementError, type RecordProblem, type TradingActivity } from './contracts.js';

/** Fills recorded by the app, and the checks that the account matches them. */

const zero = Decimal.zero();
/** Unexplained cash up to this amount is rounding (M07 plan). */
const cashTolerance = Decimal.parse('1');
/**
 * IEX closes can differ slightly from the official closes the provider values
 * at. About 0.1% covers that difference (M07R-01).
 */
const closeTolerance = Decimal.parse('0.001');
const finalStatuses = new Set(['filled', 'canceled', 'expired', 'rejected', 'replaced']);

export interface MeasuredOrder {
  readonly requestId: string;
  readonly cycleId: string;
  readonly symbol: string;
  readonly side: 'BUY' | 'SELL';
  readonly quantity: string;
  readonly authorizedAt: string;
  /** False while the app has not recorded the order's final state. */
  readonly settled: boolean;
  readonly filled: Decimal;
  readonly price: Decimal;
}

/** Orders in submission order, with their latest recorded fill. */
export function measuredOrders(activity: TradingActivity): readonly MeasuredOrder[] {
  const latest = new Map<string, { seq: bigint; json: string }>();
  for (const event of activity.orderEvents) {
    const seq = BigInt(event.seq);
    const known = latest.get(event.requestId);
    if (!known || seq > known.seq) latest.set(event.requestId, { seq, json: event.orderJson });
  }
  return activity.requests
    .map(({ requestId, requestJson, state }): MeasuredOrder => {
      const request: unknown = JSON.parse(requestJson);
      if (!isPaperExecutionRequest(request)) throw new MeasurementError('activity');
      const event = latest.get(requestId);
      const order = event ? (JSON.parse(event.json) as Record<string, unknown>) : null;
      const filled = order ? Decimal.parse(order.filledQuantity) : zero;
      if (filled.isNegative() || (filled.isPositive() && order?.averageFillPrice === null))
        throw new MeasurementError('activity');
      return {
        requestId,
        cycleId: request.correlationId,
        symbol: request.order.symbol,
        side: request.order.side,
        quantity: request.order.quantity,
        authorizedAt: request.authorizedAt,
        settled:
          state === 'NOT_SUBMITTED' || (order !== null && finalStatuses.has(String(order.status))),
        filled,
        price: filled.isPositive() ? Decimal.parse(order?.averageFillPrice) : zero,
      };
    })
    .sort((a, b) =>
      a.authorizedAt === b.authorizedAt
        ? a.requestId < b.requestId
          ? -1
          : 1
        : a.authorizedAt < b.authorizedAt
          ? -1
          : 1,
    );
}

/** The trading date of an order. Regular sessions fall within one UTC date. */
export const orderSession = (order: MeasuredOrder): string => order.authorizedAt.slice(0, 10);

/** Cash received less cash spent. */
function netCash(orders: readonly MeasuredOrder[]): Decimal {
  return orders.reduce((total, order) => {
    const notional = order.filled.multiply(order.price);
    return order.side === 'SELL' ? total.add(notional) : total.subtract(notional);
  }, zero);
}

function holdings(orders: readonly MeasuredOrder[]): ReadonlyMap<string, Decimal> {
  const held = new Map<string, Decimal>();
  for (const order of orders) {
    const before = held.get(order.symbol) ?? zero;
    held.set(
      order.symbol,
      order.side === 'BUY' ? before.add(order.filled) : before.subtract(order.filled),
    );
  }
  return held;
}

const distance = (a: Decimal, b: Decimal) => (a.compare(b) >= 0 ? a.subtract(b) : b.subtract(a));

export interface AccountAssessment {
  readonly equity: string;
  readonly cashBasis: string | null;
  readonly positionsValue: string | null;
  readonly problems: readonly RecordProblem[];
}

/**
 * Compare the account with the app's own fills, then confirm that `last_equity`
 * really is the close of `session`: within tolerance of the value expected at
 * that close, and no closer to the value expected at the previous session's
 * close (a `last_equity` that has not updated yet). An account problem is
 * returned so it can be recorded; an equity value that cannot be confirmed is
 * refused.
 */
export function assessAccount(input: {
  readonly session: string;
  readonly close: string;
  /** The session before `session` and its close, or null when unknown. */
  readonly previous: { readonly session: string; readonly close: string } | null;
  readonly symbol: string;
  readonly account: AccountSummary;
  readonly positions: readonly PortfolioPosition[];
  readonly orders: readonly MeasuredOrder[];
  readonly previousBasis: string | null;
}): AccountAssessment {
  const { orders, positions, symbol } = input;
  if (input.account.lastEquity === undefined) throw new MeasurementError('last-equity');
  const equity = Decimal.parse(input.account.lastEquity);
  if (!equity.isPositive() || input.account.currency !== 'USD')
    throw new MeasurementError('last-equity');

  const unknown = positions.some(
    (position) => position.symbol !== symbol || position.side !== 'long',
  );
  if (!orders.every((order) => order.settled))
    return {
      equity: input.account.lastEquity,
      cashBasis: null,
      positionsValue: null,
      problems: unknown ? ['UNEXPLAINED_POSITION'] : [],
    };

  const problems: RecordProblem[] = [];
  const held = Decimal.parse(positions.find((p) => p.symbol === symbol)?.quantity ?? '0');
  if (unknown || held.compare(holdings(orders).get(symbol) ?? zero) !== 0)
    problems.push('UNEXPLAINED_POSITION');
  const cash = Decimal.parse(input.account.cash);
  const basis = cash.subtract(netCash(orders));
  if (
    input.previousBasis !== null &&
    distance(basis, Decimal.parse(input.previousBasis)).compare(cashTolerance) > 0
  )
    problems.push('UNEXPLAINED_CASH');

  /** Account value expected at the close of a session: cash then, plus holdings then. */
  const expectedAt = (session: string, close: string) => {
    const before = orders.filter((order) => orderSession(order) <= session);
    const since = orders.filter((order) => orderSession(order) > session);
    const value = (holdings(before).get(symbol) ?? zero).multiply(Decimal.parse(close));
    return { value, equity: cash.subtract(netCash(since)).add(value) };
  };
  const { value: positionsValue, equity: expected } = expectedAt(input.session, input.close);
  const gap = distance(equity, expected);
  const allowed = cashTolerance.add(positionsValue.multiply(closeTolerance));
  /**
   * A value nearer the previous close's expected value is stale, but only when the two
   * expected values are further apart than the tolerance; otherwise they cannot be told
   * apart and a stale value is within tolerance of the right one anyway.
   */
  const previousExpected =
    input.previous === null
      ? null
      : expectedAt(input.previous.session, input.previous.close).equity;
  const stale =
    previousExpected !== null &&
    distance(expected, previousExpected).compare(allowed) > 0 &&
    distance(equity, previousExpected).compare(gap) < 0;
  if (problems.length === 0 && (gap.compare(allowed) > 0 || stale))
    throw new MeasurementError('last-equity-unconfirmed');
  return {
    equity: input.account.lastEquity,
    cashBasis: basis.toString(),
    positionsValue: positionsValue.rescale(2, 'HALF_EVEN').toString(),
    problems,
  };
}
