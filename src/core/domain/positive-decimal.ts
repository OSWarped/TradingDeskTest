const pattern = /^(\d+)(?:\.(\d+))?(?:[eE]([+-]?\d{1,3}))?$/;

export function positiveDecimal(value: string) {
  const match = value.length <= 128 ? pattern.exec(value) : null;
  if (!match?.[1]) return null;
  const fraction = match[2] ?? '';
  const digits = (match[1] + fraction).replace(/^0+/, '');
  if (!digits) return null;
  return { digits, magnitude: digits.length - fraction.length + Number(match[3] ?? '0') };
}

export function comparePositivePrices(left: string, right: string): number {
  const a = positiveDecimal(left);
  const b = positiveDecimal(right);
  if (!a || !b) throw new Error('Invalid positive decimal');
  if (a.magnitude !== b.magnitude) return a.magnitude - b.magnitude;
  const length = Math.max(a.digits.length, b.digits.length);
  const x = a.digits.padEnd(length, '0');
  const y = b.digits.padEnd(length, '0');
  return x < y ? -1 : x > y ? 1 : 0;
}
