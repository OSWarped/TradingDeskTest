/**
 * Exact UTC instants for risk evaluation: canonical `YYYY-MM-DDTHH:MM:SS[.f{1,9}]Z`
 * strings converted to bigint nanoseconds since the epoch. No float arithmetic
 * touches the fractional part, and impossible calendar dates are refused.
 */
const pattern = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.(\d{1,9}))?Z$/;

export const nanosPerSecond = 1_000_000_000n;

export function parseInstant(value: unknown): bigint | null {
  if (typeof value !== 'string' || value.length > 40) return null;
  const match = pattern.exec(value);
  if (!match) return null;
  const seconds = value.slice(0, 19) + 'Z';
  const millis = Date.parse(seconds);
  if (!Number.isFinite(millis)) return null;
  // Reject normalized impossible dates such as 2026-02-30.
  if (new Date(millis).toISOString().slice(0, 19) !== value.slice(0, 19)) return null;
  const fraction = (match[7] ?? '').padEnd(9, '0');
  return BigInt(millis / 1000) * nanosPerSecond + BigInt(fraction);
}

export function secondsToNanos(seconds: bigint): bigint {
  return seconds * nanosPerSecond;
}

/** Render nanoseconds as an exact decimal count of milliseconds. */
export function nanosToMillisString(nanos: bigint): string {
  const negative = nanos < 0n;
  const magnitude = negative ? -nanos : nanos;
  const whole = magnitude / 1_000_000n;
  const fraction = (magnitude % 1_000_000n).toString().padStart(6, '0').replace(/0+$/, '');
  return `${negative ? '-' : ''}${whole.toString()}${fraction ? `.${fraction}` : ''}`;
}
