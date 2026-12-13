import { Decimal, DecimalError, type RoundingMode } from './decimal.js';

/** M04 supports exactly one currency. Any other currency is refused. */
export const supportedCurrency = 'USD';
/** USD amounts in decision outputs are quantized to cents. */
export const usdScale = 2;

export interface Money {
  readonly currency: typeof supportedCurrency;
  readonly amount: Decimal;
}

export class CurrencyError extends Error {
  public constructor() {
    super('Unsupported currency');
    this.name = 'CurrencyError';
  }
}

export function money(currency: unknown, amount: unknown): Money {
  if (currency !== supportedCurrency) throw new CurrencyError();
  return { currency: supportedCurrency, amount: Decimal.parse(amount) };
}

/** Quantize an exact amount to cents with an explicit rounding direction. */
export function toCents(amount: Decimal, mode: RoundingMode): Decimal {
  return amount.rescale(usdScale, mode);
}

export { Decimal, DecimalError };
