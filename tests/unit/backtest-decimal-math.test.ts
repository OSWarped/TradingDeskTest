import { describe, expect, it } from 'vitest';
import { Decimal } from '../../src/core/money/decimal.js';
import { exp, isqrt, ln, power, sqrt } from '../../src/core/backtest/decimal-math.js';

const d = Decimal.parse;

// Expected values were computed independently with Python's decimal module at
// 60 significant digits and rounded HALF_EVEN to the same scale.
describe('fixed-scale decimal math (owner selection N1)', () => {
  it('computes integer and decimal square roots exactly', () => {
    expect(isqrt(0n)).toBe(0n);
    expect(isqrt(1n)).toBe(1n);
    expect(isqrt(15n)).toBe(3n);
    expect(isqrt(16n)).toBe(4n);
    expect(isqrt(10n ** 40n + 1n)).toBe(10n ** 20n);
    expect(sqrt(d('2'), 20).toString()).toBe('1.41421356237309504880');
    expect(sqrt(d('252'), 12).toString()).toBe('15.874507866388');
    expect(sqrt(d('0'), 4).toString()).toBe('0.0000');
    expect(sqrt(d('0.0004'), 6).toString()).toBe('0.020000');
  });

  it('computes natural logarithms', () => {
    expect(ln(d('2'), 30).toString()).toBe('0.693147180559945309417232121458');
    expect(ln(d('10'), 20).toString()).toBe('2.30258509299404568402');
    expect(ln(d('0.5'), 20).toString()).toBe('-0.69314718055994530942');
    expect(ln(d('1'), 10).toString()).toBe('0.0000000000');
  });

  it('computes exponentials', () => {
    expect(exp(d('1'), 30).toString()).toBe('2.718281828459045235360287471353');
    expect(exp(d('-1'), 20).toString()).toBe('0.36787944117144232160');
    expect(exp(d('0'), 5).toString()).toBe('1.00000');
    expect(exp(d('50'), 4).toString()).toBe('5184705528587072464087.4533');
  });

  it('computes fractional powers', () => {
    expect(power(d('1.21'), d('0.5'), 6).toString()).toBe('1.100000');
    expect(power(d('2'), d('0.5'), 12).toString()).toBe('1.414213562373');
    expect(power(d('1.5'), d('2'), 6).toString()).toBe('2.250000');
  });

  it('refuses invalid inputs and scales', () => {
    expect(() => sqrt(d('-1'), 2)).toThrow();
    expect(() => isqrt(-1n)).toThrow();
    expect(() => ln(d('0'), 2)).toThrow();
    expect(() => ln(d('-2'), 2)).toThrow();
    expect(() => exp(d('101'), 2)).toThrow();
    expect(() => exp(d('-101'), 2)).toThrow();
    expect(() => sqrt(d('2'), 31)).toThrow();
    expect(() => sqrt(d('2'), -1)).toThrow();
  });
});
