const decimalPattern = /^(\d+)(?:\.(\d+))?(?:[eE]([+-]?\d{1,3}))?$/;

function positiveDecimal(value: string) {
  const match = value.length <= 128 ? decimalPattern.exec(value) : null;
  if (!match?.[1]) return null;
  const fraction = match[2] ?? '';
  const digits = (match[1] + fraction).replace(/^0+/, '');
  if (!digits) return null;
  return { digits, magnitude: digits.length - fraction.length + Number(match[3] ?? '0') };
}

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

/** Compare validated UTC timestamps by whole seconds, then by exact fractional digits. */
export function compareBarTimes(left: string, right: string): number {
  const [leftSeconds = '', leftFraction = ''] = left.slice(0, -1).split('.');
  const [rightSeconds = '', rightFraction = ''] = right.slice(0, -1).split('.');
  const seconds = Date.parse(leftSeconds + 'Z') - Date.parse(rightSeconds + 'Z');
  if (seconds !== 0) return seconds;
  const length = Math.max(leftFraction.length, rightFraction.length);
  const a = leftFraction.padEnd(length, '0');
  const b = rightFraction.padEnd(length, '0');
  return a < b ? -1 : a > b ? 1 : 0;
}
