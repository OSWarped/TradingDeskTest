import { Decimal } from '../money/decimal.js';
import { toCents } from '../money/money.js';
import type { RiskReasonCode } from '../domain/risk-reasons.js';
import { evaluateRisk } from '../risk/evaluator.js';
import { parseInstant, secondsToNanos } from '../risk/instant.js';
import type { ValidatedPolicy } from '../risk/policy.js';
import type { Bar, ValidatedDataset } from './dataset.js';
import { BarView, validateTargets, type Strategy } from './strategy.js';

/**
 * Daily-bar backtest engine (M05 §3.3, ADR 0017).
 *
 * Timeline for calendar day d (all instants simulated):
 * 1. Decision at d's session start + 09:30 America/New_York. Orders toward the
 *    pending target are sized from the account as marked at the close of d−1,
 *    priced at d−1's close ± the limit band, and (when the risk gate is on)
 *    evaluated one by one with the pure M04 `evaluateRisk`.
 * 2. Approved LIMIT/DAY orders fill against bar d under owner fill model F1
 *    (the limit must be traded through) or expire at the end of d.
 * 3. The account is marked at d's close.
 * 4. The strategy sees bars up to d and may issue a new target, sized in whole
 *    shares from d's close.
 *
 * The engine never reads a clock, the network or the environment, and it never
 * opens the M04 decision store: risk state (peak equity, kill switch, recent
 * approvals) is kept in memory for the run.
 */

export const engineVersion = 'm05-engine-v2';

const tenThousand = Decimal.parse('10000');
const hundred = Decimal.parse('100');
const zero = Decimal.zero();
const oneCent = Decimal.parse('0.01');
/** A target that has not settled after this many decision days is abandoned. */
export const maxTargetDays = 20;
const decisionOffsetMs = (9 * 60 + 30) * 60 * 1000;
const closeOffsetMs = 16 * 60 * 60 * 1000;
const dayMs = 24 * 60 * 60 * 1000;

export interface EngineOptions {
  readonly dataset: ValidatedDataset;
  readonly strategy: Strategy;
  readonly policy: ValidatedPolicy;
  /** Starting cash in USD, at most two decimal places. */
  readonly initialCash: Decimal;
  readonly limitBandBps: Decimal;
  /** Inclusive calendar indices of the simulated period. */
  readonly fromIndex: number;
  readonly toIndex: number;
  /** Evaluate every proposal with the M04 evaluator (strategy runs) or approve all (reference runs). */
  readonly riskGate: boolean;
  /** Fit targets and buy sizes to the policy's reserve and position limit. */
  readonly fitToPolicy: boolean;
  /** Prefix for deterministic identifiers. */
  readonly label: string;
}

export interface DailyMark {
  readonly date: string;
  readonly cash: string;
  readonly positionsValue: string;
  readonly equity: string;
}

export interface TradeRecord {
  readonly date: string;
  readonly targetId: string;
  readonly symbol: string;
  readonly side: 'BUY' | 'SELL';
  readonly quantity: string;
  readonly limitPrice: string;
  readonly fillPrice: string;
  readonly notional: string;
  readonly slippage: string;
  readonly fee: string;
  readonly cashAfter: string;
}

export interface OrderRecord {
  readonly date: string;
  readonly targetId: string;
  readonly symbol: string;
  readonly side: 'BUY' | 'SELL';
  readonly quantity: string;
  readonly limitPrice: string;
}

export interface RejectionRecord extends OrderRecord {
  readonly reasons: readonly RiskReasonCode[];
}

export type TargetOutcome =
  | 'COMPLETE'
  | 'CONSTRAINED'
  /** Produced only by engine v1; kept so v1 result files still type-check. R1 retries instead. */
  | 'REJECTED'
  | 'EXPIRED'
  | 'SUPERSEDED'
  | 'OPEN';

export interface TargetRecord {
  readonly id: string;
  readonly issuedOn: string;
  readonly weights: Readonly<Record<string, string>>;
  readonly effectiveWeights: Readonly<Record<string, string>>;
  readonly capped: boolean;
  readonly shares: Readonly<Record<string, string>>;
  readonly settledOn: string | null;
  readonly outcome: TargetOutcome;
}

export interface EngineResult {
  readonly marks: readonly DailyMark[];
  readonly trades: readonly TradeRecord[];
  readonly rejections: readonly RejectionRecord[];
  readonly expired: readonly OrderRecord[];
  readonly skippedCosts: readonly OrderRecord[];
  readonly targets: readonly TargetRecord[];
  readonly decisions: { readonly approved: string; readonly rejected: string };
  readonly riskState: {
    readonly peakEquity: string | null;
    readonly killSwitchLatched: boolean;
    readonly latchedOn: string | null;
  };
  readonly finalHoldings: Readonly<Record<string, string>>;
}

export class EngineError extends Error {
  public constructor(readonly category: 'range' | 'cash' | 'band' | 'strategy') {
    super(`Backtest refused: ${category}`);
    this.name = 'EngineError';
  }
}

interface Holding {
  quantity: Decimal;
  cost: Decimal;
}

interface PendingTarget {
  readonly record: { -readonly [K in keyof TargetRecord]: TargetRecord[K] };
  readonly shares: ReadonlyMap<string, Decimal>;
  days: number;
}

interface Order {
  readonly symbol: string;
  readonly side: 'BUY' | 'SELL';
  readonly quantity: Decimal;
  readonly limitPrice: Decimal;
}

function instantAt(sessionStart: string, offsetMs: number): string {
  return new Date(Date.parse(sessionStart) + offsetMs).toISOString().replace('.000Z', 'Z');
}

function cents(value: Decimal, mode: 'FLOOR' | 'CEILING' | 'HALF_EVEN'): Decimal {
  return toCents(value, mode);
}

function minDecimal(a: Decimal, b: Decimal): Decimal {
  return a.compare(b) <= 0 ? a : b;
}

function maxDecimal(a: Decimal, b: Decimal): Decimal {
  return a.compare(b) >= 0 ? a : b;
}

function integer(value: bigint): Decimal {
  return Decimal.of(value, 0);
}

/** Worst-case cost of a buy as the M04 evaluator computes it (cents, rounded up). */
export function worstCaseBuyCost(
  price: Decimal,
  quantity: Decimal,
  slippageBps: Decimal,
  fee: Decimal,
): Decimal {
  const exact = price.multiply(quantity);
  return cents(exact, 'CEILING')
    .add(exact.multiply(slippageBps).divide(tenThousand, 2, 'CEILING'))
    .add(fee);
}

/**
 * A lower bound on the cash effect of a sell at `limit`, for any fill price at or
 * above the limit (owner fill model F1 fills sells at max(open, limit)).
 *
 * The fill credits cents(price × quantity, FLOOR) − ceil(price × quantity × slippage)
 * − fee. That is not monotone in the price to the cent: a higher price can leave the
 * floored notional unchanged while the ceiled slippage rises by one cent. With
 * slippage > 0 the bound therefore subtracts one more cent, which covers that case
 * because the notional at a cent limit is a whole number of cents.
 */
export function worstCaseSellNet(
  limit: Decimal,
  quantity: Decimal,
  slippageBps: Decimal,
  fee: Decimal,
): Decimal {
  const exact = limit.multiply(quantity);
  const slippage = exact.multiply(slippageBps).divide(tenThousand, 2, 'CEILING');
  const margin = slippageBps.isPositive() ? oneCent : zero;
  return cents(exact, 'FLOOR').subtract(slippage).subtract(fee).subtract(margin);
}

/**
 * The largest whole quantity whose worst-case cost fits `available`, or 0.
 * Starts from an estimate and corrects it, so the answer matches the
 * evaluator's rounding exactly.
 */
export function affordableQuantity(
  available: Decimal,
  price: Decimal,
  slippageBps: Decimal,
  fee: Decimal,
): bigint {
  const budget = available.subtract(fee);
  if (!budget.isPositive()) return 0n;
  const perShare = price.multiply(tenThousand.add(slippageBps)).divide(tenThousand, 12, 'CEILING');
  let quantity = budget.divide(perShare, 0, 'FLOOR').units;
  while (
    quantity > 0n &&
    worstCaseBuyCost(price, integer(quantity), slippageBps, fee).compare(available) > 0
  )
    quantity -= 1n;
  while (worstCaseBuyCost(price, integer(quantity + 1n), slippageBps, fee).compare(available) <= 0)
    quantity += 1n;
  return quantity;
}

/** Fit weights to the policy: each ≤ maxPositionPct, total ≤ 100 − cashReservePct. */
export function fitWeights(
  weights: ReadonlyMap<string, Decimal>,
  policy: ValidatedPolicy['policy'],
): ReadonlyMap<string, Decimal> {
  const cap = Decimal.parse(policy.maxPositionPct).divide(hundred, 12, 'FLOOR');
  const budget = hundred
    .subtract(Decimal.parse(policy.cashReservePct))
    .divide(hundred, 12, 'FLOOR');
  let total = zero;
  let largest = zero;
  for (const weight of weights.values()) {
    total = total.add(weight);
    largest = maxDecimal(largest, weight);
  }
  if (total.isZero()) return new Map(weights);
  let factor = Decimal.parse('1');
  if (largest.compare(cap) > 0) factor = minDecimal(factor, cap.divide(largest, 12, 'FLOOR'));
  if (total.compare(budget) > 0) factor = minDecimal(factor, budget.divide(total, 12, 'FLOOR'));
  const fitted = new Map<string, Decimal>();
  for (const [symbol, weight] of weights) fitted.set(symbol, weight.multiply(factor));
  return fitted;
}

export function runEngine(options: EngineOptions): EngineResult {
  const { dataset, strategy, policy, riskGate, fitToPolicy, label } = options;
  const calendar = dataset.calendar;
  if (
    !Number.isSafeInteger(options.fromIndex) ||
    !Number.isSafeInteger(options.toIndex) ||
    options.fromIndex < 0 ||
    options.toIndex >= calendar.length ||
    options.fromIndex > options.toIndex
  )
    throw new EngineError('range');
  if (!options.initialCash.isPositive() || options.initialCash.scale > 2)
    throw new EngineError('cash');
  if (
    options.limitBandBps.isNegative() ||
    options.limitBandBps.compare(Decimal.parse('1000')) > 0 ||
    options.limitBandBps.scale > 2
  )
    throw new EngineError('band');

  const rules = policy.policy;
  const slippageBps = Decimal.parse(rules.slippageBps);
  const fee = Decimal.parse(rules.feePerOrderUsd);
  const reservePct = fitToPolicy ? Decimal.parse(rules.cashReservePct) : zero;
  const band = options.limitBandBps;
  const windowNs = secondsToNanos(BigInt(rules.rateWindowSeconds));

  let cash = options.initialCash.rescale(2, 'HALF_EVEN');
  const holdings = new Map<string, Holding>();
  const marks: DailyMark[] = [];
  const trades: TradeRecord[] = [];
  const rejections: RejectionRecord[] = [];
  const expired: OrderRecord[] = [];
  const skippedCosts: OrderRecord[] = [];
  const targets: TargetRecord[] = [];
  let approvedCount = 0n;
  let rejectedCount = 0n;
  const risk: { peakEquity: Decimal | null; killSwitchLatched: boolean; latchedOn: string | null } =
    { peakEquity: null, killSwitchLatched: false, latchedOn: null };
  let approvals: { symbol: string; decidedAt: string }[] = [];
  let pending: PendingTarget | null = null;
  let lastIssuedKey: string | null = null;
  let targetSequence = 0;
  let decisionSequence = 0;
  let lastEquity = cash;
  let previousEquity = cash;

  const barOf = (symbol: string, index: number): Bar | undefined =>
    dataset.series.get(symbol)?.[index];
  /** Last close on or before `index` (gaps carry the previous close). */
  const lastClose = (symbol: string, index: number): Decimal | undefined => {
    for (let i = index; i >= 0; i--) {
      const bar = barOf(symbol, i);
      if (bar) return bar.close;
    }
    return undefined;
  };
  const buyLimit = (close: Decimal) =>
    cents(close.multiply(tenThousand.add(band)).divide(tenThousand, 12, 'HALF_EVEN'), 'HALF_EVEN');
  const sellLimit = (close: Decimal) =>
    cents(
      close.multiply(tenThousand.subtract(band)).divide(tenThousand, 12, 'HALF_EVEN'),
      'HALF_EVEN',
    );
  const heldQuantity = (symbol: string) => holdings.get(symbol)?.quantity ?? zero;

  const mark = (index: number): Decimal => {
    let positions = zero;
    for (const [symbol, holding] of holdings) {
      if (holding.quantity.isZero()) continue;
      const close = lastClose(symbol, index) ?? zero;
      positions = positions.add(holding.quantity.multiply(close));
    }
    const positionsValue = cents(positions, 'HALF_EVEN');
    const equity = cash.add(positionsValue);
    marks.push({
      date: calendar[index] ?? '',
      cash: cash.toString(),
      positionsValue: positionsValue.toString(),
      equity: equity.toString(),
    });
    return equity;
  };

  const settle = (target: PendingTarget, date: string, outcome: TargetOutcome) => {
    target.record.settledOn = date;
    target.record.outcome = outcome;
    pending = null;
  };

  const snapshotFor = (
    index: number,
    at: string,
    symbol: string,
    openOrders: readonly Order[],
  ): unknown => {
    const session = dataset.sessionStart[index] ?? '';
    const nextSession = dataset.sessionStart[index + 1];
    const windowStart = (parseInstant(at) ?? 0n) - windowNs;
    const items = [...holdings.entries()]
      .filter(([, holding]) => holding.quantity.isPositive())
      .map(([held, holding]) => {
        const close = lastClose(held, index - 1) ?? zero;
        const value = cents(holding.quantity.multiply(close), 'HALF_EVEN');
        return {
          symbol: held,
          quantity: holding.quantity.toString(),
          side: 'long',
          averageEntryPrice: holding.cost.divide(holding.quantity, 4, 'HALF_EVEN').toString(),
          marketValue: value.toString(),
          unrealizedProfitLoss: value.subtract(cents(holding.cost, 'HALF_EVEN')).toString(),
        };
      });
    return {
      evaluatedAt: at,
      executionMode: 'PAPER',
      account: {
        asOf: at,
        summary: {
          status: 'ACTIVE',
          currency: 'USD',
          cash: cash.toString(),
          equity: previousEquity.toString(),
          portfolioValue: previousEquity.toString(),
          buyingPower: cash.toString(),
          tradingBlocked: false,
          accountBlocked: false,
          transfersBlocked: false,
          lastEquity: lastEquity.toString(),
        },
      },
      positions: { asOf: at, items },
      openOrders: {
        asOf: at,
        items: openOrders.map((order) => ({
          symbol: order.symbol,
          side: order.side,
          orderType: 'LIMIT',
          remainingQuantity: order.quantity.toString(),
          limitPrice: order.limitPrice.toString(),
        })),
      },
      marketData: { symbol, kind: 'TRADE', observedAt: at },
      clock: {
        observedAt: at,
        isOpen: true,
        nextOpen:
          nextSession === undefined
            ? instantAt(session, dayMs + decisionOffsetMs)
            : instantAt(nextSession, decisionOffsetMs),
        nextClose: instantAt(session, closeOffsetMs),
      },
      riskState: {
        armed: true,
        peakEquity: risk.peakEquity === null ? null : risk.peakEquity.toString(),
        killSwitchLatched: risk.killSwitchLatched,
        recentApprovals: approvals
          .filter((approval) => (parseInstant(approval.decidedAt) ?? 0n) > windowStart)
          .map((approval) => ({ ...approval })),
      },
    };
  };

  const execute = (index: number, target: PendingTarget) => {
    const date = calendar[index] ?? '';
    const at = instantAt(dataset.sessionStart[index] ?? '', decisionOffsetMs);
    target.days += 1;
    const symbols = [...new Set([...target.shares.keys(), ...holdings.keys()])].sort();
    const sells: Order[] = [];
    const buys: { symbol: string; wanted: Decimal; limit: Decimal }[] = [];
    let outstanding = false;
    let unpriced = false;
    let skippedCost = false;
    for (const symbol of symbols) {
      const wanted = target.shares.get(symbol) ?? zero;
      const diff = wanted.subtract(heldQuantity(symbol));
      if (diff.isZero()) continue;
      outstanding = true;
      const reference = barOf(symbol, index - 1);
      if (!reference) {
        // No price for the decision: skip the symbol today and keep the target open.
        unpriced = true;
        continue;
      }
      const limit = diff.isNegative() ? sellLimit(reference.close) : buyLimit(reference.close);
      if (!limit.isPositive()) {
        // A limit that rounds to 0.00 (a close up to about half a cent, depending on
        // the band) is not a usable price (M05R1R-05): treat the symbol as unpriced today.
        unpriced = true;
        continue;
      }
      if (diff.isNegative())
        sells.push({ symbol, side: 'SELL', quantity: zero.subtract(diff), limitPrice: limit });
      else buys.push({ symbol, wanted: diff, limit });
    }
    if (!outstanding) {
      settle(target, date, 'COMPLETE');
      return;
    }

    const placed: Order[] = [];
    let proposals = 0;
    let approvedHere = 0;
    const submit = (order: Order): void => {
      proposals += 1;
      decisionSequence += 1;
      if (riskGate) {
        const proposal = {
          version: 2,
          id: `${label}-${date}-${String(decisionSequence)}`,
          instrument: { symbol: order.symbol, assetClass: 'ETF', currency: 'USD' },
          side: order.side,
          quantity: order.quantity.toString(),
          rationale: `Backtest target ${target.record.id}`,
          strategyId: strategy.id,
          initiatingEventId: `bar-${order.symbol}-${calendar[index - 1] ?? ''}`,
          correlationId: target.record.id,
          createdAt: at,
          orderType: 'LIMIT',
          limitPrice: order.limitPrice.toString(),
          timeInForce: 'DAY',
        };
        const evaluation = evaluateRisk(
          policy,
          proposal,
          snapshotFor(index, at, order.symbol, placed),
        );
        const { effects } = evaluation;
        if (effects.peakEquity !== null) {
          const next = Decimal.parse(effects.peakEquity);
          if (risk.peakEquity === null || next.compare(risk.peakEquity) > 0) risk.peakEquity = next;
        }
        if (effects.latchKillSwitch && !risk.killSwitchLatched) {
          risk.killSwitchLatched = true;
          risk.latchedOn = date;
        }
        if (evaluation.outcome !== 'APPROVED') {
          rejectedCount += 1n;
          rejections.push({
            date,
            targetId: target.record.id,
            symbol: order.symbol,
            side: order.side,
            quantity: order.quantity.toString(),
            limitPrice: order.limitPrice.toString(),
            reasons: evaluation.reasons,
          });
          return;
        }
        approvals.push({ symbol: order.symbol, decidedAt: at });
      }
      approvedCount += 1n;
      approvedHere += 1;
      placed.push(order);
    };

    // Owner selection S1: skip a sell only if its worst-case cash effect could take
    // cash below 0. Each sell may fill or expire independently, so the guard
    // accumulates only the worst-case shortfalls (negative net effects) of the sells
    // already placed today; positive proceeds are never counted, because a sell that
    // fails to fill credits nothing.
    let sellShortfall = zero;
    for (const order of sells) {
      const worst = worstCaseSellNet(order.limitPrice, order.quantity, slippageBps, fee);
      const shortfall = worst.isNegative() ? worst : zero;
      if (cash.add(sellShortfall).add(shortfall).isNegative()) {
        skippedCost = true;
        skippedCosts.push({
          date,
          targetId: target.record.id,
          symbol: order.symbol,
          side: order.side,
          quantity: order.quantity.toString(),
          limitPrice: order.limitPrice.toString(),
        });
      } else {
        const before = placed.length;
        submit(order);
        if (placed.length > before) sellShortfall = sellShortfall.add(shortfall);
      }
    }

    const equity = previousEquity;
    const reserve = equity.multiply(reservePct).divide(hundred, 2, 'CEILING');
    const positionCap = Decimal.parse(rules.maxPositionPct);
    for (const { symbol, wanted, limit } of buys) {
      const reservations = placed
        .filter((order) => order.side === 'BUY')
        .reduce(
          (total, order) =>
            total.add(worstCaseBuyCost(order.limitPrice, order.quantity, slippageBps, fee)),
          zero,
        );
      const sellCosts = placed
        .filter((order) => order.side === 'SELL')
        .reduce((total, order) => {
          const exact = order.limitPrice.multiply(order.quantity);
          return total.add(exact.multiply(slippageBps).divide(tenThousand, 2, 'CEILING')).add(fee);
        }, zero);
      const available = cents(cash, 'FLOOR')
        .subtract(reservations)
        .subtract(sellCosts)
        .subtract(reserve);
      let quantity = minDecimal(
        wanted,
        integer(affordableQuantity(available, limit, slippageBps, fee)),
      );
      if (fitToPolicy) {
        const pendingBuy = placed
          .filter((order) => order.side === 'BUY' && order.symbol === symbol)
          .reduce((total, order) => total.add(order.quantity), zero);
        const room = equity
          .multiply(positionCap)
          .divide(hundred.multiply(limit), 0, 'FLOOR')
          .subtract(heldQuantity(symbol))
          .subtract(pendingBuy);
        quantity = minDecimal(quantity, room);
      }
      if (quantity.isPositive()) submit({ symbol, side: 'BUY', quantity, limitPrice: limit });
    }

    if (proposals === 0) {
      if (target.days >= maxTargetDays) settle(target, date, 'EXPIRED');
      else if (!unpriced && !skippedCost) settle(target, date, 'CONSTRAINED');
      return;
    }
    if (approvedHere === 0) {
      if (target.days >= maxTargetDays) settle(target, date, 'EXPIRED');
      return;
    }

    for (const order of placed) {
      const bar = barOf(order.symbol, index);
      const record: OrderRecord = {
        date,
        targetId: target.record.id,
        symbol: order.symbol,
        side: order.side,
        quantity: order.quantity.toString(),
        limitPrice: order.limitPrice.toString(),
      };
      const buy = order.side === 'BUY';
      // Owner fill model F1: the limit must be traded through.
      const fills =
        bar !== undefined &&
        (buy ? bar.low.compare(order.limitPrice) < 0 : bar.high.compare(order.limitPrice) > 0);
      if (!bar || !fills) {
        expired.push(record);
        continue;
      }
      const price = buy
        ? minDecimal(bar.open, order.limitPrice)
        : maxDecimal(bar.open, order.limitPrice);
      const exact = price.multiply(order.quantity);
      const slippage = exact.multiply(slippageBps).divide(tenThousand, 2, 'CEILING');
      const holding = holdings.get(order.symbol) ?? { quantity: zero, cost: zero };
      let notional: Decimal;
      if (buy) {
        notional = cents(exact, 'CEILING');
        cash = cash.subtract(notional).subtract(slippage).subtract(fee);
        holding.quantity = holding.quantity.add(order.quantity);
        holding.cost = holding.cost.add(notional).add(slippage).add(fee);
      } else {
        notional = cents(exact, 'FLOOR');
        cash = cash.add(notional).subtract(slippage).subtract(fee);
        const remaining = holding.quantity.subtract(order.quantity);
        holding.cost = remaining.isZero()
          ? zero
          : holding.cost.multiply(remaining).divide(holding.quantity, 6, 'HALF_EVEN');
        holding.quantity = remaining;
      }
      if (holding.quantity.isZero()) holdings.delete(order.symbol);
      else holdings.set(order.symbol, holding);
      trades.push({
        ...record,
        fillPrice: price.toString(),
        notional: notional.toString(),
        slippage: slippage.toString(),
        fee: fee.toString(),
        cashAfter: cash.toString(),
      });
    }
    const done = symbols.every(
      (symbol) => (target.shares.get(symbol) ?? zero).compare(heldQuantity(symbol)) === 0,
    );
    if (done) settle(target, date, 'COMPLETE');
    else if (target.days >= maxTargetDays) settle(target, date, 'EXPIRED');
  };

  for (let index = options.fromIndex; index <= options.toIndex; index++) {
    const date = calendar[index] ?? '';
    if (pending !== null && index > options.fromIndex) execute(index, pending);
    // Prune approvals that can no longer fall inside the rate window.
    const horizon = parseInstant(instantAt(dataset.sessionStart[index] ?? '', 0)) ?? 0n;
    approvals = approvals.filter(
      (approval) => (parseInstant(approval.decidedAt) ?? 0n) > horizon - windowNs,
    );
    const equity = mark(index);
    lastEquity = previousEquity;
    previousEquity = equity;
    if (index === options.toIndex) break;

    let decided;
    try {
      decided = strategy.decide(new BarView(dataset, index));
    } catch {
      throw new EngineError('strategy');
    }
    if (decided === null) continue;
    let weights;
    try {
      weights = validateTargets(decided.weights, dataset.content.symbols);
    } catch {
      throw new EngineError('strategy');
    }
    const key = [...weights.entries()].map(([s, w]) => `${s}=${w.toString()}`).join(',');
    if (key === lastIssuedKey && !decided.rebalance) continue;
    lastIssuedKey = key;
    const fitted = fitToPolicy ? fitWeights(weights, rules) : weights;
    const requestedWeights = Object.fromEntries([...weights].map(([s, w]) => [s, w.toString()]));
    const effectiveWeights = Object.fromEntries([...fitted].map(([s, w]) => [s, w.toString()]));
    const capped = [...weights].some(
      ([symbol, weight]) => (fitted.get(symbol) ?? zero).compare(weight) !== 0,
    );
    const shares = new Map<string, Decimal>();
    for (const [symbol, weight] of fitted) {
      const close = lastClose(symbol, index);
      if (!close) continue;
      // A limit that rounds to 0.00 cannot size a position (M05R1R-05). Size it at
      // the smallest usable price, 0.01, which asks for no more shares than the
      // weight allows at this close. Execution treats the symbol as unpriced until
      // its limit is usable again, and the target expires if it never is (C489R-06).
      const limit = buyLimit(close);
      const sizingPrice = limit.isPositive() ? limit : oneCent;
      shares.set(symbol, equity.multiply(weight).divide(sizingPrice, 0, 'FLOOR'));
    }
    const previous: PendingTarget | null = pending;
    if (previous !== null) settle(previous, date, 'SUPERSEDED');
    targetSequence += 1;
    const record = {
      id: `${label}-T${String(targetSequence)}`,
      issuedOn: date,
      weights: requestedWeights,
      effectiveWeights,
      capped,
      shares: Object.fromEntries([...shares].map(([s, q]) => [s, q.toString()])),
      settledOn: null,
      outcome: 'OPEN' as TargetOutcome,
    };
    targets.push(record);
    pending = { record, shares, days: 0 };
  }

  return {
    marks,
    trades,
    rejections,
    expired,
    skippedCosts,
    targets: targets.map((target) => ({ ...target })),
    decisions: { approved: approvedCount.toString(), rejected: rejectedCount.toString() },
    riskState: {
      peakEquity: risk.peakEquity === null ? null : risk.peakEquity.toString(),
      killSwitchLatched: risk.killSwitchLatched,
      latchedOn: risk.latchedOn,
    },
    finalHoldings: Object.fromEntries(
      [...holdings.entries()]
        .sort(([a], [b]) => (a < b ? -1 : 1))
        .map(([symbol, holding]) => [symbol, holding.quantity.toString()]),
    ),
  };
}
