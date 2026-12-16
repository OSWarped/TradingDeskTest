import { Decimal } from '../money/decimal.js';
import { affordableQuantity, fitWeights, worstCaseBuyCost } from '../backtest/engine.js';
import type { ValidatedPolicy } from '../risk/policy.js';

const hundred = Decimal.parse('100');
const tenThousand = Decimal.parse('10000');
export interface LiveTargetOrder {
  readonly symbol: string;
  readonly side: 'BUY' | 'SELL';
  readonly quantity: string;
  readonly limitPrice: string;
}

/** Whole shares for a newly issued target, sized at the buy limit. */
export function targetShares(input: {
  readonly weights: ReadonlyMap<string, Decimal>;
  readonly policy: ValidatedPolicy;
  readonly equity: Decimal;
  readonly budget: Decimal;
  readonly referencePrices: ReadonlyMap<string, Decimal>;
  readonly limitBandBps: Decimal;
}): ReadonlyMap<string, Decimal> {
  const sizingEquity = input.equity.compare(input.budget) < 0 ? input.equity : input.budget;
  const shares = new Map<string, Decimal>();
  for (const [symbol, weight] of fitWeights(input.weights, input.policy.policy)) {
    const price = input.referencePrices.get(symbol);
    if (!price) continue;
    const band = price.multiply(input.limitBandBps).divide(tenThousand, 12, 'HALF_EVEN');
    const buyLimit = price.add(band).rescale(2, 'HALF_EVEN');
    shares.set(symbol, sizingEquity.multiply(weight).divide(buyLimit, 0, 'FLOOR'));
  }
  return shares;
}

/** Orders that move holdings (with open orders counted as filled) to the target shares. */
export function ordersTowardTarget(input: {
  readonly shares: ReadonlyMap<string, Decimal>;
  readonly policy: ValidatedPolicy;
  readonly equity: Decimal;
  readonly cash: Decimal;
  readonly holdings: ReadonlyMap<string, Decimal>;
  readonly openOrders: readonly {
    readonly symbol: string;
    readonly side: 'BUY' | 'SELL';
    readonly remainingQuantity: Decimal;
  }[];
  readonly referencePrices: ReadonlyMap<string, Decimal>;
  readonly limitBandBps: Decimal;
}): readonly LiveTargetOrder[] {
  const symbols = [...new Set([...input.shares.keys(), ...input.holdings.keys()])].sort();
  const sells: LiveTargetOrder[] = [];
  const buys: LiveTargetOrder[] = [];
  let available = input.cash.subtract(
    input.equity
      .multiply(Decimal.parse(input.policy.policy.cashReservePct))
      .divide(hundred, 2, 'CEILING'),
  );
  for (const symbol of symbols) {
    const price = input.referencePrices.get(symbol);
    if (!price) continue;
    let held = input.holdings.get(symbol) ?? Decimal.zero();
    for (const open of input.openOrders)
      if (open.symbol === symbol)
        held =
          open.side === 'BUY'
            ? held.add(open.remainingQuantity)
            : held.subtract(open.remainingQuantity);
    const wanted = input.shares.get(symbol) ?? Decimal.zero();
    const diff = wanted.subtract(held);
    const band = price.multiply(input.limitBandBps).divide(tenThousand, 12, 'HALF_EVEN');
    const limit = (diff.isNegative() ? price.subtract(band) : price.add(band)).rescale(
      2,
      'HALF_EVEN',
    );
    if (diff.isNegative())
      sells.push({
        symbol,
        side: 'SELL',
        quantity: Decimal.zero().subtract(diff).toString(),
        limitPrice: limit.toString(),
      });
    else if (diff.isPositive()) {
      const fee = Decimal.parse(input.policy.policy.feePerOrderUsd);
      const slippage = Decimal.parse(input.policy.policy.slippageBps);
      const affordable = affordableQuantity(available, limit, slippage, fee);
      // A fixed target can outgrow the position cap if the price rises before it
      // fills, so stay within the cap at today's limit, as the M05 engine does.
      const room = input.equity
        .multiply(Decimal.parse(input.policy.policy.maxPositionPct))
        .divide(hundred.multiply(limit), 0, 'FLOOR')
        .subtract(held);
      const capped = diff.compare(room) < 0 ? diff : room;
      const quantity = capped.units < affordable ? capped.units : affordable;
      if (quantity > 0n) {
        const q = Decimal.of(quantity, 0);
        buys.push({ symbol, side: 'BUY', quantity: q.toString(), limitPrice: limit.toString() });
        available = available.subtract(worstCaseBuyCost(limit, q, slippage, fee));
      }
    }
  }
  return [...sells, ...buys];
}
