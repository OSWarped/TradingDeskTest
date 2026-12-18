import { Decimal } from '../money/decimal.js';
import { canonicalJson, digest, type CanonicalValue } from '../risk/canonical.js';
import { symbolPattern } from '../risk/policy.js';

/**
 * Daily-bar dataset (M05 §3.1). A dataset is an immutable JSON document whose
 * identity is the SHA-256 of its canonical content. Validation is all or
 * nothing: any defect refuses the whole dataset with a category and never
 * yields a partial load.
 */

export const datasetFormat = 'm05-dataset-v1';
/** Raised from 20 to 60 for the M10 universe (50 members plus the benchmark). */
export const maxSymbols = 60;
export const maxBarsPerSymbol = 10_000;

export type DatasetErrorCategory =
  | 'format'
  | 'symbols'
  | 'range'
  | 'timestamp'
  | 'order'
  | 'duplicate'
  | 'price'
  | 'volume'
  | 'integrity'
  | 'size';

export class DatasetError extends Error {
  public constructor(readonly category: DatasetErrorCategory) {
    super(`Dataset refused: ${category}`);
    this.name = 'DatasetError';
  }
}

/** One daily bar as stored: canonical decimal strings and a UTC instant. */
export interface StoredBar {
  readonly t: string;
  readonly o: string;
  readonly h: string;
  readonly l: string;
  readonly c: string;
  readonly v: string;
}

/** The hashed content of a dataset. `fetchedAt` is informational and not hashed. */
export interface DatasetContent {
  readonly format: typeof datasetFormat;
  readonly provider: string;
  readonly feed: string;
  readonly adjustment: 'raw' | 'all';
  readonly timeframe: '1Day';
  readonly start: string;
  readonly end: string;
  readonly holdoutStart: string;
  readonly symbols: readonly string[];
  readonly bars: Readonly<Record<string, readonly StoredBar[]>>;
}

export interface DatasetDocument extends DatasetContent {
  readonly contentHash: string;
  readonly fetchedAt?: string;
}

export interface Bar {
  readonly date: string;
  readonly open: Decimal;
  readonly high: Decimal;
  readonly low: Decimal;
  readonly close: Decimal;
  readonly volume: Decimal;
}

export interface ValidatedDataset {
  readonly content: DatasetContent;
  readonly contentHash: string;
  /** Every date on which at least one symbol has a bar, ascending. */
  readonly calendar: readonly string[];
  /** Session midnight (America/New_York) as a UTC instant, per calendar date. */
  readonly sessionStart: readonly string[];
  /** Per symbol, the bar on each calendar date or undefined when the symbol has a gap. */
  readonly series: ReadonlyMap<string, readonly (Bar | undefined)[]>;
  /** Index of the first calendar date on or after `holdoutStart`. */
  readonly holdoutIndex: number;
}

const datePattern = /^\d{4}-\d{2}-\d{2}$/;
/** Daily bars are stamped at midnight America/New_York: 04:00Z (EDT) or 05:00Z (EST). */
const sessionPattern = /^(\d{4}-\d{2}-\d{2})T0[45]:00:00Z$/;
const decimalPattern = /^(0|[1-9]\d{0,11})(\.\d{1,12})?$/;
const volumePattern = /^(0|[1-9]\d{0,18})$/;
const textPattern = /^[a-z0-9-]{1,32}$/;

export function isCalendarDate(value: unknown): value is string {
  if (typeof value !== 'string' || !datePattern.test(value)) return false;
  const millis = Date.parse(`${value}T00:00:00Z`);
  return Number.isFinite(millis) && new Date(millis).toISOString().slice(0, 10) === value;
}

function record(value: unknown, category: DatasetErrorCategory): Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value))
    throw new DatasetError(category);
  return value as Record<string, unknown>;
}

function positive(value: unknown): Decimal {
  if (typeof value !== 'string' || !decimalPattern.test(value)) throw new DatasetError('price');
  const parsed = Decimal.parse(value);
  if (!parsed.isPositive()) throw new DatasetError('price');
  return parsed;
}

function readBar(value: unknown): StoredBar {
  const source = record(value, 'format');
  const keys = Object.keys(source).sort().join(',');
  if (keys !== 'c,h,l,o,t,v') throw new DatasetError('format');
  const { t, o, h, l, c, v } = source;
  if (typeof t !== 'string' || !sessionPattern.test(t) || !isCalendarDate(t.slice(0, 10)))
    throw new DatasetError('timestamp');
  const open = positive(o);
  const high = positive(h);
  const low = positive(l);
  const close = positive(c);
  if (
    low.compare(open) > 0 ||
    low.compare(close) > 0 ||
    high.compare(open) < 0 ||
    high.compare(close) < 0 ||
    low.compare(high) > 0
  )
    throw new DatasetError('price');
  if (typeof v !== 'string' || !volumePattern.test(v)) throw new DatasetError('volume');
  return { t, o: o as string, h: h as string, l: l as string, c: c as string, v };
}

/** Canonical content and its hash. */
export function contentHashOf(content: DatasetContent): string {
  return digest(content as unknown as CanonicalValue);
}

/** Serialize a dataset document deterministically (sorted keys, one bar per line). */
export function serializeDataset(content: DatasetContent, fetchedAt?: string): string {
  const document: DatasetDocument = {
    ...content,
    contentHash: contentHashOf(content),
    ...(fetchedAt === undefined ? {} : { fetchedAt }),
  };
  return `${canonicalJson(document as unknown as CanonicalValue)}\n`;
}

/**
 * Validate an untrusted dataset document. Throws `DatasetError`; never returns
 * a partially valid dataset.
 */
export function validateDataset(
  input: unknown,
  options: { readonly requireHash?: boolean } = {},
): ValidatedDataset {
  const source = record(input, 'format');
  const allowed = new Set([
    'format',
    'provider',
    'feed',
    'adjustment',
    'timeframe',
    'start',
    'end',
    'holdoutStart',
    'symbols',
    'bars',
    'contentHash',
    'fetchedAt',
  ]);
  if (Object.keys(source).some((key) => !allowed.has(key))) throw new DatasetError('format');
  if (source.format !== datasetFormat) throw new DatasetError('format');
  if (typeof source.provider !== 'string' || !textPattern.test(source.provider))
    throw new DatasetError('format');
  if (typeof source.feed !== 'string' || !textPattern.test(source.feed))
    throw new DatasetError('format');
  if (source.adjustment !== 'raw' && source.adjustment !== 'all') throw new DatasetError('format');
  if (source.timeframe !== '1Day') throw new DatasetError('format');
  if (source.fetchedAt !== undefined && typeof source.fetchedAt !== 'string')
    throw new DatasetError('format');
  const { start, end, holdoutStart } = source;
  if (!isCalendarDate(start) || !isCalendarDate(end) || !isCalendarDate(holdoutStart))
    throw new DatasetError('range');
  if (!(start < holdoutStart && holdoutStart <= end)) throw new DatasetError('range');

  const symbols = source.symbols;
  if (
    !Array.isArray(symbols) ||
    symbols.length < 1 ||
    symbols.length > maxSymbols ||
    symbols.some((symbol) => typeof symbol !== 'string' || !symbolPattern.test(symbol))
  )
    throw new DatasetError('symbols');
  const symbolList = symbols as string[];
  for (let index = 1; index < symbolList.length; index++)
    if ((symbolList[index - 1] ?? '') >= (symbolList[index] ?? ''))
      throw new DatasetError('symbols');

  const barsSource = record(source.bars, 'format');
  const barKeys = Object.keys(barsSource).sort();
  if (barKeys.join(',') !== symbolList.join(',')) throw new DatasetError('symbols');

  const bars: Record<string, StoredBar[]> = {};
  const sessionByDate = new Map<string, string>();
  for (const symbol of symbolList) {
    const list = barsSource[symbol];
    if (!Array.isArray(list) || list.length < 1) throw new DatasetError('format');
    if (list.length > maxBarsPerSymbol) throw new DatasetError('size');
    const parsed: StoredBar[] = [];
    let previous: string | undefined;
    for (const item of list) {
      const bar = readBar(item);
      const date = bar.t.slice(0, 10);
      if (date < start || date > end) throw new DatasetError('range');
      if (previous !== undefined) {
        if (bar.t === previous) throw new DatasetError('duplicate');
        if (bar.t.slice(0, 10) <= previous.slice(0, 10)) throw new DatasetError('order');
      }
      const session = sessionByDate.get(date);
      if (session !== undefined && session !== bar.t) throw new DatasetError('timestamp');
      sessionByDate.set(date, bar.t);
      previous = bar.t;
      parsed.push(bar);
    }
    bars[symbol] = parsed;
  }

  const content: DatasetContent = {
    format: datasetFormat,
    provider: source.provider,
    feed: source.feed,
    adjustment: source.adjustment,
    timeframe: '1Day',
    start,
    end,
    holdoutStart,
    symbols: [...symbolList],
    bars,
  };
  const contentHash = contentHashOf(content);
  if (options.requireHash === true && source.contentHash === undefined)
    throw new DatasetError('integrity');
  if (source.contentHash !== undefined && source.contentHash !== contentHash)
    throw new DatasetError('integrity');

  const immutableSymbols = Object.freeze([...symbolList]);
  const immutableBars: Record<string, readonly StoredBar[]> = {};
  for (const symbol of immutableSymbols)
    immutableBars[symbol] = Object.freeze(
      (bars[symbol] ?? []).map((bar) => Object.freeze({ ...bar })),
    );
  const immutableContent: DatasetContent = Object.freeze({
    ...content,
    symbols: immutableSymbols,
    bars: Object.freeze(immutableBars),
  });

  const calendar = [...sessionByDate.keys()].sort();
  const position = new Map(calendar.map((date, index) => [date, index]));
  const series = new Map<string, readonly (Bar | undefined)[]>();
  for (const symbol of symbolList) {
    const aligned = new Array<Bar | undefined>(calendar.length).fill(undefined);
    for (const bar of bars[symbol] ?? []) {
      const date = bar.t.slice(0, 10);
      aligned[position.get(date) ?? -1] = Object.freeze({
        date,
        open: Object.freeze(Decimal.parse(bar.o)) as Decimal,
        high: Object.freeze(Decimal.parse(bar.h)) as Decimal,
        low: Object.freeze(Decimal.parse(bar.l)) as Decimal,
        close: Object.freeze(Decimal.parse(bar.c)) as Decimal,
        volume: Object.freeze(Decimal.parse(bar.v)) as Decimal,
      });
    }
    series.set(symbol, Object.freeze(aligned));
  }
  const holdoutIndex = calendar.findIndex((date) => date >= holdoutStart);
  return Object.freeze({
    content: immutableContent,
    contentHash,
    calendar: Object.freeze(calendar),
    sessionStart: Object.freeze(calendar.map((date) => sessionByDate.get(date) ?? '')),
    series,
    holdoutIndex: holdoutIndex === -1 ? calendar.length : holdoutIndex,
  });
}
