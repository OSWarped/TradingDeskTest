export function formatMoney(value: string, currency: string): string {
  const [whole = '0', fraction = ''] = value.replace(/^-/, '').split('.');
  const grouped = new Intl.NumberFormat('en-US').format(BigInt(whole));
  const sign = value.startsWith('-') ? '−' : '';
  const unit = currency === 'USD' ? '$' : currency + ' ';
  return sign + unit + grouped + '.' + fraction.padEnd(2, '0');
}

export function localTimestamp(value: string, timeZone?: string): string {
  return new Intl.DateTimeFormat('en-US', {
    year: 'numeric',
    month: 'short',
    day: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    timeZoneName: 'short',
    ...(timeZone && { timeZone }),
  }).format(new Date(value));
}

function quantize(value: string) {
  const [mantissa = '0', exponent = '0'] = value.toLowerCase().split('e');
  const [whole = '0', fraction = ''] = mantissa.split('.');
  return { units: BigInt(whole + fraction), scale: fraction.length - Number(exponent) };
}

export function bidAskSpread(bid: string | null, ask: string | null): string | null {
  if (bid === null || ask === null) return null;
  const left = quantize(bid);
  const right = quantize(ask);
  const scale = Math.max(0, left.scale, right.scale);
  const difference =
    right.units * 10n ** BigInt(scale - right.scale) -
    left.units * 10n ** BigInt(scale - left.scale);
  if (difference < 0n) return null;
  const digits = difference.toString().padStart(scale + 1, '0');
  return scale ? digits.slice(0, -scale) + '.' + digits.slice(-scale) : digits;
}

export function calendarPreset(days: number, now = Date.now()) {
  return {
    start: new Date(now - (days - 1) * 86400000).toISOString().slice(0, 10),
    end: new Date(now).toISOString().slice(0, 10),
  };
}
