import { describe, expect, it } from 'vitest';
import {
  Decimal,
  DecimalError,
  maxInputDigits,
  maxInputScale,
  type RoundingMode,
} from '../../src/core/money/decimal.js';
import { CurrencyError, money, toCents } from '../../src/core/money/money.js';
import { prng, randomDecimal } from '../support/risk-fixtures.js';

const d = (value: string) => Decimal.parse(value);
const refusal = (work: () => unknown) => {
  try {
    work();
  } catch (error) {
    return error instanceof DecimalError ? error.code : 'OTHER';
  }
  return 'NONE';
};

describe('canonical parsing', () => {
  it.each(['0', '1', '-1', '10', '0.5', '1.20', '-0.01', '123456789.000000001'])(
    'accepts %s and preserves its scale',
    (value) => {
      expect(d(value).toString()).toBe(value);
    },
  );

  it.each([
    '1e3',
    '+1',
    '01',
    ' 1',
    '1 ',
    '.5',
    '5.',
    '-0',
    '-0.00',
    '',
    '1,000',
    'NaN',
    'Infinity',
    '0x10',
    '١',
  ])('refuses non-canonical %j', (value) => {
    expect(refusal(() => d(value))).toBe('DECIMAL_INVALID');
  });

  it('refuses non-string inputs', () => {
    for (const value of [1, 1n, null, undefined, {}, ['1']])
      expect(refusal(() => Decimal.parse(value))).toBe('DECIMAL_INVALID');
  });

  it('accepts the maximum digits and scale and refuses one more of each', () => {
    expect(d('9'.repeat(maxInputDigits)).toString()).toHaveLength(maxInputDigits);
    expect(refusal(() => d('9'.repeat(maxInputDigits + 1)))).toBe('DECIMAL_BOUNDS');
    expect(d(`0.${'1'.repeat(maxInputScale)}`).scale).toBe(maxInputScale);
    expect(refusal(() => d(`0.${'1'.repeat(maxInputScale + 1)}`))).toBe('DECIMAL_BOUNDS');
    expect(d('0.000000000000000001').isPositive()).toBe(true);
    expect(refusal(() => d('1'.repeat(65)))).toBe('DECIMAL_INVALID');
  });

  it('handles zero and negative values explicitly', () => {
    expect(d('0').isZero()).toBe(true);
    expect(d('0.00').isZero()).toBe(true);
    expect(d('-0.01').isNegative()).toBe(true);
    expect(d('0').isPositive()).toBe(false);
    expect(d('-5').compare(d('0'))).toBe(-1);
  });
});

describe('arithmetic', () => {
  it('adds, subtracts and multiplies exactly at aligned scales', () => {
    expect(d('0.1').add(d('0.2')).toString()).toBe('0.3');
    expect(d('9007199254740993.001').add(d('0.009')).toString()).toBe('9007199254740993.010');
    expect(d('1.00').subtract(d('1.005')).toString()).toBe('-0.005');
    expect(d('500.00').multiply(d('10')).toString()).toBe('5000.00');
    expect(d('-1.5').multiply(d('-2')).toString()).toBe('3.0');
  });

  it('refuses results beyond the bounded digit count', () => {
    const big = d('9'.repeat(38));
    const square = big.multiply(big);
    expect(refusal(() => square.multiply(big))).toBe('DECIMAL_BOUNDS');
    expect(refusal(() => Decimal.of(10n ** 80n, 0))).toBe('DECIMAL_BOUNDS');
    expect(refusal(() => d('1').rescale(41, 'FLOOR'))).toBe('DECIMAL_BOUNDS');
  });

  it('refuses division by zero and rounds quotients explicitly', () => {
    expect(refusal(() => d('1').divide(d('0'), 2, 'HALF_EVEN'))).toBe('DIVISION_BY_ZERO');
    expect(refusal(() => d('1').divide(d('0.00'), 2, 'FLOOR'))).toBe('DIVISION_BY_ZERO');
    expect(d('1').divide(d('3'), 4, 'HALF_EVEN').toString()).toBe('0.3333');
    expect(d('2').divide(d('3'), 4, 'HALF_EVEN').toString()).toBe('0.6667');
    expect(d('-2').divide(d('3'), 4, 'TOWARD_ZERO').toString()).toBe('-0.6666');
    expect(d('5000.00').divide(d('10000'), 2, 'CEILING').toString()).toBe('0.50');
  });

  const cases: [string, RoundingMode, string][] = [
    // Exactly half a unit in the last place.
    ['0.125', 'HALF_EVEN', '0.12'],
    ['0.135', 'HALF_EVEN', '0.14'],
    ['-0.125', 'HALF_EVEN', '-0.12'],
    ['-0.135', 'HALF_EVEN', '-0.14'],
    ['0.125', 'TOWARD_ZERO', '0.12'],
    ['-0.125', 'TOWARD_ZERO', '-0.12'],
    ['0.125', 'FLOOR', '0.12'],
    ['-0.125', 'FLOOR', '-0.13'],
    ['0.125', 'CEILING', '0.13'],
    ['-0.125', 'CEILING', '-0.12'],
    // Just either side of half.
    ['0.1249999', 'HALF_EVEN', '0.12'],
    ['0.1250001', 'HALF_EVEN', '0.13'],
    ['0.12', 'CEILING', '0.12'],
    ['0.120000001', 'CEILING', '0.13'],
    ['10004.999', 'FLOOR', '10004.99'],
    ['10005.009', 'FLOOR', '10005.00'],
  ];
  it.each(cases)('rounds %s with %s to %s', (value, mode, expected) => {
    expect(d(value).rescale(2, mode).toString()).toBe(expected);
  });

  it('quantizes money to cents and refuses currencies other than USD', () => {
    expect(toCents(d('0.10001'), 'CEILING').toString()).toBe('0.11');
    expect(money('USD', '1.20').amount.toString()).toBe('1.20');
    expect(() => money('EUR', '1')).toThrow(CurrencyError);
    expect(() => money('usd', '1')).toThrow(CurrencyError);
    expect(() => money('USD', '1e2')).toThrow(DecimalError);
  });
});

describe('fixed-seed arithmetic identities', () => {
  it('holds over 2,000 generated pairs (seed 20261212)', () => {
    const next = prng(20261212);
    const modes: RoundingMode[] = ['HALF_EVEN', 'TOWARD_ZERO', 'FLOOR', 'CEILING'];
    for (let i = 0; i < 2000; i++) {
      const a = d(randomDecimal(next, 12, 6, true));
      const b = d(randomDecimal(next, 12, 6, true));
      expect(a.add(b).subtract(b).compare(a)).toBe(0);
      expect(a.add(b).compare(b.add(a))).toBe(0);
      expect(a.multiply(b).compare(b.multiply(a))).toBe(0);
      expect(a.compare(b)).toBe(-b.compare(a) || 0);
      expect(
        a
          .rescale(a.scale + 3, 'FLOOR')
          .rescale(a.scale, 'FLOOR')
          .compare(a),
      ).toBe(0);
      const mode = modes[i % modes.length] ?? 'FLOOR';
      const rounded = a.rescale(2, mode);
      const ulp = d('0.01');
      expect(rounded.subtract(a).rescale(18, 'FLOOR').compare(ulp)).toBeLessThan(1);
      expect(a.subtract(rounded).rescale(18, 'FLOOR').compare(ulp)).toBeLessThan(1);
      if (mode === 'FLOOR') expect(rounded.compare(a)).toBeLessThanOrEqual(0);
      if (mode === 'CEILING') expect(rounded.compare(a)).toBeGreaterThanOrEqual(0);
      if (!b.isZero()) {
        const quotient = a.divide(b, 10, mode);
        // |quotient × b − a| < |b| × 10^-10
        const error = quotient.multiply(b).subtract(a);
        const magnitude = (x: Decimal) => (x.isNegative() ? Decimal.zero().subtract(x) : x);
        expect(magnitude(error).compare(magnitude(b).multiply(d('0.0000000001')))).toBeLessThan(1);
      }
    }
  });
});
