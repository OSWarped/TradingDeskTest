import { Decimal } from '../money/decimal.js';
import type { PortfolioPosition } from '../contracts/provider-readers.js';

/**
 * Per-symbol reconciliation for a multi-symbol account (M10 §4.6). Every broker
 * position must match the quantity the store expects, and every open order must
 * carry this account's client order prefix. Any difference, a foreign holding or
 * a short position halts the whole account's cycle.
 */
export type MultiReconcileResult =
  | { readonly outcome: 'MATCH' }
  | {
      readonly outcome: 'MISMATCH';
      readonly reason: 'RECONCILE_MISMATCH' | 'FOREIGN_ORDER';
      /** Symbols that differ, sorted; empty for a foreign order. */
      readonly symbols: readonly string[];
    };

export function reconcileHoldings(input: {
  /** Expected whole-share quantities by symbol, from the account's own store. */
  readonly expected: ReadonlyMap<string, string>;
  readonly positions: readonly PortfolioPosition[];
  readonly openOrderClientIds: readonly string[];
  readonly clientOrderPrefix: string;
}): MultiReconcileResult {
  if (input.openOrderClientIds.some((id) => !id.startsWith(input.clientOrderPrefix)))
    return { outcome: 'MISMATCH', reason: 'FOREIGN_ORDER', symbols: [] };
  const differing = new Set<string>();
  const seen = new Map<string, number>();
  for (const position of input.positions) {
    seen.set(position.symbol, (seen.get(position.symbol) ?? 0) + 1);
    if (position.side !== 'long') differing.add(position.symbol);
  }
  for (const [symbol, count] of seen) if (count > 1) differing.add(symbol);
  for (const symbol of new Set([...input.expected.keys(), ...seen.keys()])) {
    const held = input.positions.find((position) => position.symbol === symbol)?.quantity ?? '0';
    const expected = input.expected.get(symbol) ?? '0';
    if (Decimal.parse(held).compare(Decimal.parse(expected)) !== 0) differing.add(symbol);
  }
  return differing.size === 0
    ? { outcome: 'MATCH' }
    : { outcome: 'MISMATCH', reason: 'RECONCILE_MISMATCH', symbols: [...differing].sort() };
}
