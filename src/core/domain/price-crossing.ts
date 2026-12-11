import { comparePositivePrices } from './positive-decimal.js';

export function evaluateCrossing(previous: number | undefined, price: string, threshold: string) {
  const current = Math.sign(comparePositivePrices(price, threshold));
  // Equality preserves the last strict side. The first strict observation arms the rule.
  return {
    side: current === 0 ? (previous ?? 0) : current,
    crossing:
      current && previous && previous !== current ? (current > 0 ? 'above' : 'below') : null,
  } as const;
}
