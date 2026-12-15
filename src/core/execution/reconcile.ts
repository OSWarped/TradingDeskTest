import { Decimal } from '../money/decimal.js';
import type { PortfolioPosition } from '../contracts/provider-readers.js';
export type ReconcileResult =
  | { readonly outcome: 'MATCH'; readonly foreignSymbols: readonly string[] }
  | { readonly outcome: 'MISMATCH'; readonly reason: 'RECONCILE_MISMATCH' | 'FOREIGN_ORDER' };
export function compareStrategyPosition(
  symbol: string,
  expectedQuantity: string,
  positions: readonly PortfolioPosition[],
  foreignOrderClientIds: readonly string[],
): ReconcileResult {
  if (foreignOrderClientIds.some((value) => !value.startsWith('td6-')))
    return { outcome: 'MISMATCH', reason: 'FOREIGN_ORDER' };
  const strategy = positions.filter((position) => position.symbol === symbol);
  if (
    strategy.length > 1 ||
    strategy.some((position) => position.side !== 'long') ||
    Decimal.parse(strategy[0]?.quantity ?? '0').compare(Decimal.parse(expectedQuantity)) !== 0
  )
    return { outcome: 'MISMATCH', reason: 'RECONCILE_MISMATCH' };
  return {
    outcome: 'MATCH',
    foreignSymbols: positions
      .filter((position) => position.symbol !== symbol)
      .map((position) => position.symbol)
      .sort(),
  };
}
