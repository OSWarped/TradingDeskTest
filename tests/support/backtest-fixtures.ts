import {
  validateDataset,
  type DatasetContent,
  type StoredBar,
} from '../../src/core/backtest/dataset.js';
import { Decimal } from '../../src/core/money/decimal.js';
import { validatePolicy } from '../../src/core/risk/policy.js';

/**
 * Deterministic backtest fixtures. Sessions are stamped at 05:00Z (midnight
 * America/New_York in winter) on consecutive weekdays from 2020-01-06.
 */

export interface BarSpec {
  readonly o: string;
  readonly h: string;
  readonly l: string;
  readonly c: string;
  readonly v?: string;
}

/** Weekday dates starting Monday 2020-01-06. */
export function weekdays(count: number, first = '2020-01-06'): string[] {
  const dates: string[] = [];
  let millis = Date.parse(`${first}T00:00:00Z`);
  while (dates.length < count) {
    const day = new Date(millis).getUTCDay();
    if (day !== 0 && day !== 6) dates.push(new Date(millis).toISOString().slice(0, 10));
    millis += 24 * 60 * 60 * 1000;
  }
  return dates;
}

export function stored(date: string, spec: BarSpec): StoredBar {
  return {
    t: `${date}T05:00:00Z`,
    o: spec.o,
    h: spec.h,
    l: spec.l,
    c: spec.c,
    v: spec.v ?? '1000',
  };
}

/** A flat bar at `price` (open = high = low = close). */
export function flat(price: string): BarSpec {
  return { o: price, h: price, l: price, c: price };
}

/** A bar that trades ±spread around `price` so any limit within the band fills. */
export function wide(price: string, spread = '5'): BarSpec {
  const value = Decimal.parse(price);
  const delta = Decimal.parse(spread);
  return {
    o: price,
    h: value.add(delta).toString(),
    l: value.subtract(delta).toString(),
    c: price,
  };
}

/** Format integer cents as a canonical decimal price string. */
export function centsToPrice(cents: number): string {
  return Decimal.of(BigInt(cents), 2).toString();
}

export function content(
  series: Readonly<Record<string, readonly (BarSpec | null)[]>>,
  options: { holdoutAt?: number; adjustment?: 'raw' | 'all' } = {},
): DatasetContent {
  const symbols = Object.keys(series).sort();
  const length = Math.max(...symbols.map((symbol) => series[symbol]?.length ?? 0));
  const dates = weekdays(length);
  const bars: Record<string, StoredBar[]> = {};
  for (const symbol of symbols) {
    bars[symbol] = (series[symbol] ?? []).flatMap((spec, index) =>
      spec === null ? [] : [stored(dates[index] ?? '', spec)],
    );
  }
  const holdoutAt = options.holdoutAt ?? length - 1;
  return {
    format: 'm05-dataset-v1',
    provider: 'fixture',
    feed: 'iex',
    adjustment: options.adjustment ?? 'all',
    timeframe: '1Day',
    start: dates[0] ?? '',
    end: dates[length - 1] ?? '',
    holdoutStart: dates[holdoutAt] ?? '',
    symbols,
    bars,
  };
}

export function dataset(
  series: Readonly<Record<string, readonly (BarSpec | null)[]>>,
  options: { holdoutAt?: number; adjustment?: 'raw' | 'all' } = {},
) {
  return validateDataset(content(series, options));
}

export const permissiveLimits = {
  allowedSymbols: ['AGG', 'GLD', 'IWM', 'QQQ', 'SPY'],
  cashReservePct: '1',
  maxPositionPct: '99',
  maxPositions: '10',
  dailyLossPct: '50',
  drawdownPct: '90',
  rateWindowSeconds: '60',
  rateGlobalMax: '100',
  rateSymbolMax: '100',
  feePerOrderUsd: '1.00',
  slippageBps: '5',
  marketDataMaxAgeSeconds: '5',
  accountMaxAgeSeconds: '5',
  clockMaxAgeSeconds: '5',
  futureToleranceSeconds: '0',
};

export function policy(overrides: Partial<Record<keyof typeof permissiveLimits, unknown>> = {}) {
  return validatePolicy({ ...permissiveLimits, ...overrides });
}

/** Deterministic pseudo-random generator (LCG) for property tests. */
export function prng(seed: number): () => number {
  let value = seed >>> 0;
  return () => {
    value = (Math.imul(value, 1664525) + 1013904223) >>> 0;
    return value / 2 ** 32;
  };
}
