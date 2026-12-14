import { Decimal, DecimalError } from '../money/decimal.js';

/**
 * Fixed-scale decimal functions for backtest statistics (M05 owner selection N1).
 *
 * Everything is integer arithmetic on bigint fixed-point values; no JavaScript
 * number touches a value. Results are rounded to the requested scale with
 * HALF_EVEN after the computation runs at `workScale` (= scale + guard digits).
 */

const guardDigits = 12;
const maxScale = 30;

function pow10(exponent: number): bigint {
  return 10n ** BigInt(exponent);
}

function checkScale(scale: number): void {
  if (!Number.isSafeInteger(scale) || scale < 0 || scale > maxScale)
    throw new DecimalError('DECIMAL_BOUNDS');
}

/** Fixed-point integer `value × 10^scale`, truncated toward zero. */
function toFixed(value: Decimal, scale: number): bigint {
  return scale >= value.scale
    ? value.units * pow10(scale - value.scale)
    : value.units / pow10(value.scale - scale);
}

/** Round a fixed-point integer at `workScale` to a Decimal at `scale`, HALF_EVEN. */
function fromFixed(units: bigint, workScale: number, scale: number): Decimal {
  const divisor = pow10(workScale - scale);
  const negative = units < 0n;
  const magnitude = negative ? -units : units;
  let quotient = magnitude / divisor;
  const twice = (magnitude % divisor) * 2n;
  if (twice > divisor || (twice === divisor && quotient % 2n === 1n)) quotient += 1n;
  return Decimal.of(negative ? -quotient : quotient, scale);
}

/** Floor integer square root of a non-negative bigint (Newton's method). */
export function isqrt(value: bigint): bigint {
  if (value < 0n) throw new DecimalError('DECIMAL_INVALID');
  if (value < 2n) return value;
  let x = BigInt(`1${'0'.repeat(Math.ceil(value.toString().length / 2))}`);
  for (;;) {
    const next = (x + value / x) >> 1n;
    if (next >= x) break;
    x = next;
  }
  while (x * x > value) x -= 1n;
  while ((x + 1n) * (x + 1n) <= value) x += 1n;
  return x;
}

/** Square root rounded HALF_EVEN to `scale` places. Refuses negative input. */
export function sqrt(value: Decimal, scale: number): Decimal {
  checkScale(scale);
  if (value.isNegative()) throw new DecimalError('DECIMAL_INVALID');
  const work = scale + guardDigits;
  const root = isqrt(toFixed(value, 2 * work));
  return fromFixed(root, work, scale);
}

/** ln(2) at `work` places, from the series ln 2 = 2·atanh(1/3). */
function ln2Fixed(work: number): bigint {
  return atanhSeries(pow10(work) / 3n, work) * 2n;
}

/** atanh(z) = z + z³/3 + z⁵/5 + …, for fixed-point |z| < 1. */
function atanhSeries(z: bigint, work: number): bigint {
  const one = pow10(work);
  const z2 = (z * z) / one;
  let term = z;
  let total = 0n;
  for (let k = 1n; term !== 0n; k += 2n) {
    total += term / k;
    term = (term * z2) / one;
  }
  return total;
}

/** Natural logarithm of a positive value, HALF_EVEN to `scale` places. */
export function ln(value: Decimal, scale: number): Decimal {
  checkScale(scale);
  if (!value.isPositive()) throw new DecimalError('DECIMAL_INVALID');
  const work = scale + guardDigits;
  const one = pow10(work);
  let x = toFixed(value, work);
  if (x === 0n) throw new DecimalError('DECIMAL_BOUNDS');
  // Reduce x into [1/√2·…, 2) by powers of two: ln x = k·ln2 + ln m.
  let k = 0n;
  while (x >= 2n * one) {
    x = x / 2n;
    k += 1n;
  }
  while (x < one) {
    x = x * 2n;
    k -= 1n;
  }
  const z = ((x - one) * one) / (x + one);
  const result = 2n * atanhSeries(z, work) + k * ln2Fixed(work);
  return fromFixed(result, work, scale);
}

/** e^x, HALF_EVEN to `scale` places. |x| is bounded to keep results finite. */
export function exp(value: Decimal, scale: number): Decimal {
  checkScale(scale);
  if (value.compare(Decimal.parse('100')) > 0 || value.compare(Decimal.parse('-100')) < 0)
    throw new DecimalError('DECIMAL_BOUNDS');
  const work = scale + guardDigits + 45; // room for e^100 ≈ 2.7e43
  const one = pow10(work);
  const x = toFixed(value, work);
  const ln2 = ln2Fixed(work);
  // x = k·ln2 + r with |r| ≤ ln2/2.
  let k = x / ln2;
  let r = x - k * ln2;
  if (2n * r > ln2) {
    k += 1n;
    r -= ln2;
  } else if (2n * r < -ln2) {
    k -= 1n;
    r += ln2;
  }
  let term = one;
  let total = 0n;
  for (let n = 1n; term !== 0n; n += 1n) {
    total += term;
    term = (term * r) / one / n;
  }
  const scaled = k >= 0n ? total * 2n ** k : total / 2n ** -k;
  return fromFixed(scaled, work, scale);
}

/** base^exponent for positive base and any decimal exponent: exp(exponent · ln base). */
export function power(base: Decimal, exponent: Decimal, scale: number): Decimal {
  checkScale(scale);
  const logarithm = ln(base, maxScale);
  // The exponent is used at 10 places so the product stays within Decimal's 40-place bound.
  const product = logarithm
    .multiply(exponent.rescale(10, 'HALF_EVEN'))
    .rescale(maxScale, 'HALF_EVEN');
  return exp(product, scale);
}
