/** Compare validated UTC timestamps by whole seconds, then by exact fractional digits. */
export function compareUtcTimestamps(left: string, right: string): number {
  const [leftSeconds = '', leftFraction = ''] = left.slice(0, -1).split('.');
  const [rightSeconds = '', rightFraction = ''] = right.slice(0, -1).split('.');
  const seconds = Date.parse(leftSeconds + 'Z') - Date.parse(rightSeconds + 'Z');
  if (seconds !== 0) return seconds;
  const length = Math.max(leftFraction.length, rightFraction.length);
  const a = leftFraction.padEnd(length, '0');
  const b = rightFraction.padEnd(length, '0');
  return a < b ? -1 : a > b ? 1 : 0;
}

/** Add whole seconds without rounding the fractional part of a validated UTC timestamp. */
export function addUtcSeconds(timestamp: string, seconds: number): string {
  const whole = Date.parse(timestamp.slice(0, 19) + 'Z');
  const shifted = new Date(whole + seconds * 1_000).toISOString().slice(0, 19);
  return shifted + timestamp.slice(19);
}
