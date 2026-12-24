import { Decimal } from '../money/decimal.js';
import { affordableQuantity, worstCaseBuyCost } from '../backtest/engine.js';
import type { ValidatedPolicy } from '../risk/policy.js';
import type { LiveTargetOrder } from './sizing.js';

/**
 * Orders toward a multi-symbol share target (M10 §4.4, §4.6). Cash-only: buys are
 * sized from cash on hand minus the reserve minus open buy commitments, and sell
 * proceeds from the same cycle are never used. Each sector is capped as a share of
 * equity. Sells come before buys, and the whole plan is refused above the
 * per-cycle order cap.
 */

const hundred = Decimal.parse('100');
const tenThousand = Decimal.parse('10000');

export interface PlannedOpenOrder {
  readonly symbol: string;
  readonly side: 'BUY' | 'SELL';
  readonly remainingQuantity: Decimal;
  readonly limitPrice: Decimal;
}

export interface PlanInput {
  readonly shares: ReadonlyMap<string, Decimal>;
  readonly policy: ValidatedPolicy;
  readonly equity: Decimal;
  readonly cash: Decimal;
  readonly holdings: ReadonlyMap<string, Decimal>;
  readonly openOrders: readonly PlannedOpenOrder[];
  /** Fresh prices only. A symbol without one gets no order this cycle. */
  readonly referencePrices: ReadonlyMap<string, Decimal>;
  readonly limitBandBps: Decimal;
  readonly sectors: ReadonlyMap<string, string>;
  readonly sectorCapPct: Decimal;
  readonly maxOrders: bigint;
}

export type SkipReason = 'NO_PRICE' | 'SECTOR_UNKNOWN' | 'SECTOR_UNPRICED' | 'LIMITED';

export interface Skipped {
  readonly symbol: string;
  readonly reason: SkipReason;
}

export type OrderPlan =
  | {
      readonly outcome: 'PLANNED';
      readonly orders: readonly LiveTargetOrder[];
      readonly skipped: readonly Skipped[];
      /** Cash after every open and planned buy fills at its worst case. */
      readonly projectedCash: string;
    }
  | { readonly outcome: 'REFUSED'; readonly reason: 'NEGATIVE_CASH' | 'ORDER_CAP' };

const min = (a: Decimal, b: Decimal) => (a.compare(b) <= 0 ? a : b);

export function planOrders(input: PlanInput): OrderPlan {
  if (input.cash.isNegative()) return { outcome: 'REFUSED', reason: 'NEGATIVE_CASH' };
  const { policy } = input.policy;
  const fee = Decimal.parse(policy.feePerOrderUsd);
  const slippage = Decimal.parse(policy.slippageBps);
  const band = (price: Decimal) =>
    price.multiply(input.limitBandBps).divide(tenThousand, 12, 'HALF_EVEN');

  // Shares held plus open buys minus open sells, as if every open order fills.
  const position = (symbol: string) => {
    let held = input.holdings.get(symbol) ?? Decimal.zero();
    for (const open of input.openOrders)
      if (open.symbol === symbol)
        held =
          open.side === 'BUY'
            ? held.add(open.remainingQuantity)
            : held.subtract(open.remainingQuantity);
    return held;
  };
  const committed = input.openOrders
    .filter((open) => open.side === 'BUY')
    .reduce(
      (total, open) =>
        total.add(worstCaseBuyCost(open.limitPrice, open.remainingQuantity, slippage, fee)),
      Decimal.zero(),
    );
  const reserve = input.equity
    .multiply(Decimal.parse(policy.cashReservePct))
    .divide(hundred, 2, 'CEILING');
  let available = input.cash.subtract(committed).subtract(reserve);
  let projected = input.cash.subtract(committed);

  // Sector exposure before this cycle's sells: proceeds are not reused, so a
  // sale frees sector room only once it has filled, in a later cycle.
  const sectorValue = new Map<string, Decimal>();
  const unpriced = new Set<string>();
  for (const symbol of new Set([
    ...input.holdings.keys(),
    ...input.openOrders.map((o) => o.symbol),
  ])) {
    const sector = input.sectors.get(symbol);
    const exposure = input.holdings.get(symbol) ?? Decimal.zero();
    const pending = input.openOrders
      .filter((open) => open.symbol === symbol && open.side === 'BUY')
      .reduce((total, open) => total.add(open.remainingQuantity), Decimal.zero());
    const shares = exposure.add(pending);
    if (shares.isZero()) continue;
    const price = input.referencePrices.get(symbol);
    if (sector === undefined) continue;
    if (!price) {
      unpriced.add(sector);
      continue;
    }
    sectorValue.set(
      sector,
      (sectorValue.get(sector) ?? Decimal.zero()).add(shares.multiply(price)),
    );
  }
  const sectorLimit = input.equity.multiply(input.sectorCapPct).divide(hundred, 2, 'FLOOR');
  const positionLimit = input.equity.multiply(Decimal.parse(policy.maxPositionPct));

  const symbols = [...new Set([...input.shares.keys(), ...input.holdings.keys()])].sort();
  const sells: LiveTargetOrder[] = [];
  const buys: LiveTargetOrder[] = [];
  const skipped: Skipped[] = [];
  for (const symbol of symbols) {
    const held = position(symbol);
    const diff = (input.shares.get(symbol) ?? Decimal.zero()).subtract(held);
    if (diff.isZero()) continue;
    const price = input.referencePrices.get(symbol);
    if (!price) {
      skipped.push({ symbol, reason: 'NO_PRICE' });
      continue;
    }
    if (diff.isNegative()) {
      sells.push({
        symbol,
        side: 'SELL',
        quantity: Decimal.zero().subtract(diff).toString(),
        limitPrice: price.subtract(band(price)).rescale(2, 'HALF_EVEN').toString(),
      });
      continue;
    }
    const sector = input.sectors.get(symbol);
    if (sector === undefined) {
      skipped.push({ symbol, reason: 'SECTOR_UNKNOWN' });
      continue;
    }
    if (unpriced.has(sector)) {
      skipped.push({ symbol, reason: 'SECTOR_UNPRICED' });
      continue;
    }
    const limit = price.add(band(price)).rescale(2, 'HALF_EVEN');
    const affordable = Decimal.of(affordableQuantity(available, limit, slippage, fee), 0);
    const positionRoom = positionLimit.divide(hundred.multiply(limit), 0, 'FLOOR').subtract(held);
    const used = sectorValue.get(sector) ?? Decimal.zero();
    const sectorRoom = sectorLimit.subtract(used).divide(limit, 0, 'FLOOR');
    const quantity = min(min(diff, affordable), min(positionRoom, sectorRoom));
    if (!quantity.isPositive()) {
      skipped.push({ symbol, reason: 'LIMITED' });
      continue;
    }
    if (quantity.compare(diff) < 0) skipped.push({ symbol, reason: 'LIMITED' });
    const cost = worstCaseBuyCost(limit, quantity, slippage, fee);
    available = available.subtract(cost);
    projected = projected.subtract(cost);
    sectorValue.set(sector, used.add(quantity.multiply(limit)));
    buys.push({ symbol, side: 'BUY', quantity: quantity.toString(), limitPrice: limit.toString() });
  }
  // Defence in depth: sizing above keeps the reserve, so this never trips unless it is wrong.
  if (projected.isNegative()) return { outcome: 'REFUSED', reason: 'NEGATIVE_CASH' };
  const orders = [...sells, ...buys];
  if (BigInt(orders.length) > input.maxOrders) return { outcome: 'REFUSED', reason: 'ORDER_CAP' };
  return { outcome: 'PLANNED', orders, skipped, projectedCash: projected.toString() };
}
