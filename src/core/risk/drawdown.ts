import { Decimal } from '../money/decimal.js';

const hundred = Decimal.parse('100');

/**
 * The drawdown kill-switch rule (rule 5), shared by proposal evaluation and the
 * once-per-cycle account observation so the two cannot drift apart.
 */
export function assessDrawdown(
  equity: Decimal,
  priorPeak: Decimal | null,
  drawdownPct: string,
): { readonly peak: Decimal; readonly limit: Decimal; readonly breached: boolean } {
  const peak = priorPeak === null || equity.compare(priorPeak) > 0 ? equity : priorPeak;
  const scaledLimit = peak.multiply(Decimal.parse(drawdownPct));
  return {
    peak,
    limit: scaledLimit.divide(hundred, 2, 'FLOOR'),
    breached: peak.subtract(equity).multiply(hundred).compare(scaledLimit) >= 0,
  };
}
