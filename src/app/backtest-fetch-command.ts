import { validateBacktestPath } from '../config/backtest-paths.js';
import type { HistoricalBar, MarketDataReader } from '../core/contracts/provider-readers.js';
import {
  datasetFormat,
  DatasetError,
  isCalendarDate,
  maxBarsPerSymbol,
  serializeDataset,
  validateDataset,
  type DatasetContent,
  type StoredBar,
} from '../core/backtest/dataset.js';
import { readJsonFile, writeDatasetFile } from '../infrastructure/backtest/files.js';
import { validateUniverse } from '../core/universe/universe.js';
import { failure, parseFlags } from './backtest-arguments.js';

/**
 * Owner-invoked dataset fetch (M05 §3.1, owner selections D1, A2, TF and UNIV).
 * It reads daily IEX bars, adjusted for splits and dividends, through the
 * existing approved M01 bars reader, validates them as one dataset and writes
 * a new content-addressed dataset file. It never places orders and never
 * logs credentials, paths or prices.
 *
 *   backtest:fetch --out <dir> [--symbols SPY,QQQ,IWM,AGG,GLD | --universe <file>]
 *                  [--start 2017-01-01] [--end 2026-11-30] [--holdout-start 2024-12-01]
 *
 * `--universe` (M10) reads a hash-checked M10 universe file and fetches its
 * members plus the benchmark symbol.
 */

/** Benchmark added to a universe fetch (M10). */
export const universeBenchmark = 'SPY';
export const maxUniverseBytes = 1024 * 1024;

/** Owner selections UNIV and HOLD of the M05 authorization. */
export const fetchDefaults = {
  symbols: 'AGG,GLD,IWM,QQQ,SPY',
  start: '2017-01-01',
  end: '2026-11-30',
  holdoutStart: '2024-12-01',
} as const;

export const pageLimit = 500;
export const maxPagesPerSymbol = 40;

export interface FetchCommandIo {
  readonly write: (line: string) => void;
}

export interface FetchCommandDeps {
  readonly reader: MarketDataReader;
  readonly writeDataset: (directory: string, name: string, content: string) => void;
  readonly validatePath: (value: string, option: string) => string;
  /** Wall-clock instant recorded as `fetchedAt` (not hashed). */
  readonly now: () => string;
  readonly signal?: AbortSignal;
  /** Size-bounded JSON reader for `--universe` (defaults to the backtest file reader). */
  readonly readJson?: (path: string, maxBytes: number) => unknown;
}

export const defaultFetchDeps = (
  reader: MarketDataReader,
  signal?: AbortSignal,
): FetchCommandDeps => ({
  reader,
  writeDataset: writeDatasetFile,
  validatePath: (value, option) => validateBacktestPath(value, option),
  now: () => new Date().toISOString(),
  ...(signal === undefined ? {} : { signal }),
});

const usage =
  'Usage: backtest:fetch --out <dir> [--symbols A,B,... | --universe <file>] [--start YYYY-MM-DD] [--end YYYY-MM-DD] [--holdout-start YYYY-MM-DD]';

const providerNumber = /^(\d+)(?:\.(\d+))?(?:[eE]([+-]?\d{1,3}))?$/;

/**
 * Convert a provider number token (which may use an exponent) to a canonical
 * decimal string with at most `maxScale` places, HALF_EVEN. Returns null for
 * anything else.
 */
export function canonicalDecimalString(value: string, maxScale: number): string | null {
  const match = providerNumber.exec(value);
  if (!match) return null;
  const digits = `${match[1] ?? ''}${match[2] ?? ''}`;
  const scale = (match[2] ?? '').length - Number(match[3] ?? '0');
  let units = BigInt(digits);
  let currentScale = scale;
  if (currentScale < 0) {
    units *= 10n ** BigInt(-currentScale);
    currentScale = 0;
  }
  if (currentScale > maxScale) {
    const divisor = 10n ** BigInt(currentScale - maxScale);
    let quotient = units / divisor;
    const twice = (units % divisor) * 2n;
    if (twice > divisor || (twice === divisor && quotient % 2n === 1n)) quotient += 1n;
    units = quotient;
    currentScale = maxScale;
  }
  // Drop trailing fractional zeros so equal values have one spelling.
  while (currentScale > 0 && units % 10n === 0n) {
    units /= 10n;
    currentScale -= 1;
  }
  const text = units.toString().padStart(currentScale + 1, '0');
  return currentScale === 0
    ? text
    : `${text.slice(0, text.length - currentScale)}.${text.slice(text.length - currentScale)}`;
}

function storedBar(bar: HistoricalBar): StoredBar {
  const o = canonicalDecimalString(bar.open, 12);
  const h = canonicalDecimalString(bar.high, 12);
  const l = canonicalDecimalString(bar.low, 12);
  const c = canonicalDecimalString(bar.close, 12);
  const v = canonicalDecimalString(bar.volume, 0);
  if (o === null || h === null || l === null || c === null) throw new DatasetError('price');
  if (v === null) throw new DatasetError('volume');
  return { t: bar.observedAt, o, h, l, c, v };
}

async function fetchSymbol(
  reader: MarketDataReader,
  symbol: string,
  start: string,
  end: string,
  signal?: AbortSignal,
): Promise<StoredBar[]> {
  const bars: StoredBar[] = [];
  let pageToken: string | undefined;
  for (let page = 0; page < maxPagesPerSymbol; page++) {
    const result = await reader.getHistoricalBars(
      {
        symbol,
        timeframe: '1Day',
        start: `${start}T00:00:00Z`,
        end: `${end}T23:59:59Z`,
        limit: pageLimit,
        adjustment: 'all',
        ...(pageToken === undefined ? {} : { pageToken }),
      },
      signal,
    );
    for (const bar of result.bars) bars.push(storedBar(bar));
    if (bars.length > maxBarsPerSymbol) throw new DatasetError('size');
    if (result.nextPageToken === null) return bars;
    pageToken = result.nextPageToken;
  }
  throw new DatasetError('size');
}

export async function runFetchCommand(
  args: readonly string[],
  io: FetchCommandIo,
  deps: FetchCommandDeps,
): Promise<number> {
  const flags = parseFlags(args, {
    values: ['--out', '--symbols', '--universe', '--start', '--end', '--holdout-start'],
  });
  const universe = flags?.values.get('--universe');
  const out = flags?.values.get('--out');
  const start = flags?.values.get('--start') ?? fetchDefaults.start;
  const end = flags?.values.get('--end') ?? fetchDefaults.end;
  const holdoutStart = flags?.values.get('--holdout-start') ?? fetchDefaults.holdoutStart;
  let symbols = (flags?.values.get('--symbols') ?? fetchDefaults.symbols)
    .split(',')
    .map((symbol) => symbol.trim())
    .sort();
  if (
    !flags ||
    (universe !== undefined && flags.values.has('--symbols')) ||
    !out ||
    !isCalendarDate(start) ||
    !isCalendarDate(end) ||
    !isCalendarDate(holdoutStart) ||
    new Set(symbols).size !== symbols.length
  ) {
    io.write(usage);
    return 2;
  }

  try {
    const directory = deps.validatePath(out, '--out');
    let universeHash: string | undefined;
    if (universe !== undefined) {
      const read = deps.readJson ?? readJsonFile;
      const members = validateUniverse(
        read(deps.validatePath(universe, '--universe'), maxUniverseBytes),
      );
      symbols = [...new Set([...members.symbols, universeBenchmark])].sort();
      universeHash = members.contentHash;
    }
    const bars: Record<string, StoredBar[]> = {};
    for (const symbol of symbols)
      bars[symbol] = await fetchSymbol(deps.reader, symbol, start, end, deps.signal);
    const content: DatasetContent = {
      format: datasetFormat,
      provider: deps.reader.provider,
      feed: deps.reader.feed,
      adjustment: 'all',
      timeframe: '1Day',
      start,
      end,
      holdoutStart,
      symbols,
      bars,
    };
    const validated = validateDataset(content);
    const name = `dataset-${validated.contentHash.slice(0, 16)}.json`;
    deps.writeDataset(directory, name, serializeDataset(validated.content, deps.now()));
    io.write(
      JSON.stringify({
        dataset: name,
        contentHash: validated.contentHash,
        ...(universeHash === undefined ? {} : { universeContentHash: universeHash }),
        bars: Object.fromEntries(symbols.map((symbol) => [symbol, bars[symbol]?.length ?? 0])),
      }),
    );
    return 0;
  } catch (error) {
    io.write(failure('Backtest fetch failed', error));
    return 1;
  }
}
