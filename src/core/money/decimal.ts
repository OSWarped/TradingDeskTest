/**
 * Exact decimal arithmetic on bigint (DI-05, ADR 0014).
 *
 * A value is `units × 10^-scale`. No operation converts through a JavaScript
 * number. Inputs are parsed only from canonical strings; every bound violation,
 * division by zero or non-canonical input throws `DecimalError`, which callers
 * in the risk path convert into a refusal.
 */

export const maxInputDigits = 38;
export const maxInputScale = 18;
export const maxResultDigits = 80;
export const maxResultScale = 40;
const maxInputLength = 64;

export type RoundingMode = 'HALF_EVEN' | 'TOWARD_ZERO' | 'FLOOR' | 'CEILING';

export class DecimalError extends Error {
  public constructor(readonly code: 'DECIMAL_INVALID' | 'DECIMAL_BOUNDS' | 'DIVISION_BY_ZERO') {
    super(`Decimal operation refused: ${code}`);
    this.name = 'DecimalError';
  }
}

const canonical = /^(-?)(0|[1-9]\d*)(?:\.(\d+))?$/;
const ten = 10n;

function pow10(exponent: number): bigint {
  return ten ** BigInt(exponent);
}

function digitCount(value: bigint): number {
  return (value < 0n ? -value : value).toString().length;
}

export class Decimal {
  private constructor(
    readonly units: bigint,
    readonly scale: number,
  ) {}

  /**
   * Parse a canonical decimal string: optional leading minus, no leading zeros,
   * no plus sign, exponent, whitespace, bare point or negative zero.
   */
  public static parse(value: unknown): Decimal {
    if (typeof value !== 'string' || value.length === 0 || value.length > maxInputLength)
      throw new DecimalError('DECIMAL_INVALID');
    const match = canonical.exec(value);
    if (!match) throw new DecimalError('DECIMAL_INVALID');
    const sign = match[1] ?? '';
    const whole = match[2] ?? '';
    const fraction = match[3] ?? '';
    if (fraction.length > maxInputScale) throw new DecimalError('DECIMAL_BOUNDS');
    const digits = (whole + fraction).replace(/^0+(?=\d)/, '');
    if (digits.length > maxInputDigits) throw new DecimalError('DECIMAL_BOUNDS');
    const magnitude = BigInt(whole + fraction);
    if (sign === '-' && magnitude === 0n) throw new DecimalError('DECIMAL_INVALID');
    return new Decimal(sign === '-' ? -magnitude : magnitude, fraction.length);
  }

  /** Construct from an integer count of `10^-scale` units, within result bounds. */
  public static of(units: bigint, scale: number): Decimal {
    return Decimal.checked(units, scale);
  }

  public static zero(scale = 0): Decimal {
    return Decimal.checked(0n, scale);
  }

  private static checked(units: bigint, scale: number): Decimal {
    if (!Number.isSafeInteger(scale) || scale < 0 || scale > maxResultScale)
      throw new DecimalError('DECIMAL_BOUNDS');
    if (digitCount(units) > maxResultDigits) throw new DecimalError('DECIMAL_BOUNDS');
    return new Decimal(units, scale);
  }

  private aligned(other: Decimal): [bigint, bigint, number] {
    const scale = Math.max(this.scale, other.scale);
    return [
      this.units * pow10(scale - this.scale),
      other.units * pow10(scale - other.scale),
      scale,
    ];
  }

  public add(other: Decimal): Decimal {
    const [a, b, scale] = this.aligned(other);
    return Decimal.checked(a + b, scale);
  }

  public subtract(other: Decimal): Decimal {
    const [a, b, scale] = this.aligned(other);
    return Decimal.checked(a - b, scale);
  }

  public multiply(other: Decimal): Decimal {
    return Decimal.checked(this.units * other.units, this.scale + other.scale);
  }

  /** Divide and round the quotient to `scale` places with an explicit mode. */
  public divide(other: Decimal, scale: number, mode: RoundingMode): Decimal {
    if (other.units === 0n) throw new DecimalError('DIVISION_BY_ZERO');
    if (!Number.isSafeInteger(scale) || scale < 0 || scale > maxResultScale)
      throw new DecimalError('DECIMAL_BOUNDS');
    // this / other = (a × 10^-sa) / (b × 10^-sb); scaled to 10^-scale units.
    const shift = scale + other.scale - this.scale;
    const numerator = shift >= 0 ? this.units * pow10(shift) : this.units;
    const denominator = shift >= 0 ? other.units : other.units * pow10(-shift);
    if (
      digitCount(numerator) > maxResultDigits * 2 ||
      digitCount(denominator) > maxResultDigits * 2
    )
      throw new DecimalError('DECIMAL_BOUNDS');
    return Decimal.checked(roundQuotient(numerator, denominator, mode), scale);
  }

  /** Change scale; reducing scale rounds with the explicit mode. */
  public rescale(scale: number, mode: RoundingMode): Decimal {
    if (!Number.isSafeInteger(scale) || scale < 0 || scale > maxResultScale)
      throw new DecimalError('DECIMAL_BOUNDS');
    if (scale >= this.scale) return Decimal.checked(this.units * pow10(scale - this.scale), scale);
    return Decimal.checked(roundQuotient(this.units, pow10(this.scale - scale), mode), scale);
  }

  public compare(other: Decimal): -1 | 0 | 1 {
    const [a, b] = this.aligned(other);
    return a < b ? -1 : a > b ? 1 : 0;
  }

  public isZero(): boolean {
    return this.units === 0n;
  }

  public isNegative(): boolean {
    return this.units < 0n;
  }

  public isPositive(): boolean {
    return this.units > 0n;
  }

  public isInteger(): boolean {
    return this.units % pow10(this.scale) === 0n;
  }

  /** Canonical string at the value's own scale (trailing zeros preserved). */
  public toString(): string {
    const negative = this.units < 0n;
    const digits = (negative ? -this.units : this.units).toString().padStart(this.scale + 1, '0');
    const whole = digits.slice(0, digits.length - this.scale);
    const fraction = digits.slice(digits.length - this.scale);
    return `${negative ? '-' : ''}${whole}${this.scale > 0 ? `.${fraction}` : ''}`;
  }

  public toJSON(): string {
    return this.toString();
  }
}

function roundQuotient(numerator: bigint, denominator: bigint, mode: RoundingMode): bigint {
  const negative = numerator < 0n !== denominator < 0n;
  const n = numerator < 0n ? -numerator : numerator;
  const d = denominator < 0n ? -denominator : denominator;
  const quotient = n / d;
  const remainder = n % d;
  if (remainder === 0n) return negative ? -quotient : quotient;
  let up: boolean;
  switch (mode) {
    case 'TOWARD_ZERO':
      up = false;
      break;
    case 'FLOOR':
      up = negative;
      break;
    case 'CEILING':
      up = !negative;
      break;
    case 'HALF_EVEN': {
      const twice = remainder * 2n;
      up = twice > d || (twice === d && quotient % 2n === 1n);
      break;
    }
  }
  const magnitude = up ? quotient + 1n : quotient;
  return negative ? -magnitude : magnitude;
}
