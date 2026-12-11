import { positiveDecimal } from '../../core/domain/positive-decimal.js';

export function validBarPrices(open: string, high: string, low: string, close: string): boolean {
  const o = positiveDecimal(open);
  const h = positiveDecimal(high);
  const l = positiveDecimal(low);
  const c = positiveDecimal(close);
  if (!o || !h || !l || !c) return false;
  const atMost = (left: typeof o, right: typeof o) => {
    if (left.magnitude !== right.magnitude) return left.magnitude < right.magnitude;
    const length = Math.max(left.digits.length, right.digits.length);
    return left.digits.padEnd(length, '0') <= right.digits.padEnd(length, '0');
  };
  return atMost(l, h) && atMost(l, o) && atMost(o, h) && atMost(l, c) && atMost(c, h);
}

export { compareUtcTimestamps as compareBarTimes } from '../../core/domain/utc-timestamp.js';
