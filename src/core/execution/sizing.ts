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
export function liveTargetOrders(input: {
  readonly weights: ReadonlyMap<string, Decimal>;
  readonly policy: ValidatedPolicy;
  readonly equity: Decimal;
  readonly budget: Decimal;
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
  const fitted = fitWeights(input.weights, input.policy.policy);
  const sizingEquity = input.equity.compare(input.budget) < 0 ? input.equity : input.budget;
  const desired = new Map<string, Decimal>();
  for (const [symbol, weight] of fitted) {
    const price = input.referencePrices.get(symbol);
    if (price) {
      const band = price.multiply(input.limitBandBps).divide(tenThousand, 12, 'HALF_EVEN');
      const buyLimit = price.add(band).rescale(2, 'HALF_EVEN');
      desired.set(symbol, sizingEquity.multiply(weight).divide(buyLimit, 0, 'FLOOR'));
    }
  }
  const symbols = [...new Set([...desired.keys(), ...input.holdings.keys()])].sort();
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
    const wanted = desired.get(symbol) ?? Decimal.zero();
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
      const quantity = diff.units < affordable ? diff.units : affordable;
      if (quantity > 0n) {
        const q = Decimal.of(quantity, 0);
        buys.push({ symbol, side: 'BUY', quantity: q.toString(), limitPrice: limit.toString() });
        available = available.subtract(worstCaseBuyCost(limit, q, slippage, fee));
      }
    }
  }
  return [...sells, ...buys];
}
