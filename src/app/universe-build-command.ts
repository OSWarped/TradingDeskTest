import { validateBacktestPath } from '../config/backtest-paths.js';
import type {
  AssetReader,
  EquityAsset,
  HistoricalBar,
  MarketDataBatchReader,
} from '../core/contracts/provider-readers.js';
import {
  isScreenCandidate,
  selectUniverse,
  serializeUniverse,
  universeHash,
  universeRule,
  UniverseError,
  type ScreenBar,
} from '../core/universe/universe.js';
import { writeDatasetFile } from '../infrastructure/backtest/files.js';
import { failure, parseFlags } from './backtest-arguments.js';
import { canonicalDecimalString } from './backtest-fetch-command.js';

/**
 * Owner-invoked universe build (M10 P1, owner selections UNIV = U1-50 and
 * DATA). Reads the active NYSE and NASDAQ equity lists and raw daily IEX bars
 * for the 60 sessions ending on the selection date, applies rule U1, and
 * writes a new content-addressed universe file. Read-only: it never places
 * orders, and it prints no paths, prices or credentials.
 *
 *   universe:build --out <dir>
 */

export const calendarSymbol = 'SPY';
/** Calendar days fetched before the selection date to find 60 sessions. */
export const calendarLookbackDays = 120;
export const batchSize = 100;
export const batchLimit = 10_000;
export const maxPagesPerBatch = 50;
export const maxCandidates = 20_000;

export interface UniverseBuildIo {
  readonly write: (line: string) => void;
}

export interface UniverseBuildDeps {
  readonly assets: AssetReader;
  readonly batch: MarketDataBatchReader;
  readonly writeFile: (directory: string, name: string, content: string) => void;
  readonly validatePath: (value: string, option: string) => string;
  /** Wall-clock instant recorded as `fetchedAt` (not hashed). */
  readonly now: () => string;
  readonly signal?: AbortSignal;
}

export const defaultUniverseBuildDeps = (
  assets: AssetReader,
  batch: MarketDataBatchReader,
  signal?: AbortSignal,
): UniverseBuildDeps => ({
  assets,
  batch,
  writeFile: writeDatasetFile,
  validatePath: (value, option) => validateBacktestPath(value, option),
  now: () => new Date().toISOString(),
  ...(signal === undefined ? {} : { signal }),
});

const usage = 'Usage: universe:build --out <dir>';
const sessionStamp = /^(\d{4}-\d{2}-\d{2})T0[45]:00:00Z$/;

function sessionDate(bar: HistoricalBar): string {
  const match = sessionStamp.exec(bar.observedAt);
  if (!match?.[1]) throw new UniverseError('input');
  return match[1];
}

function screenBar(bar: HistoricalBar): ScreenBar {
  const close = canonicalDecimalString(bar.close, 12);
  const volume = canonicalDecimalString(bar.volume, 0);
  if (close === null || volume === null) throw new UniverseError('input');
  return { date: sessionDate(bar), close, volume };
}

function shiftDate(date: string, days: number): string {
  const value = new Date(`${date}T00:00:00Z`);
  value.setUTCDate(value.getUTCDate() + days);
  return value.toISOString().slice(0, 10);
}

/** All pages of one batch; per-symbol dates must ascend across pages. */
async function fetchBatch(
  batch: MarketDataBatchReader,
  symbols: readonly string[],
  start: string,
  end: string,
  into: Map<string, ScreenBar[]>,
  signal?: AbortSignal,
): Promise<void> {
  let pageToken: string | undefined;
  for (let page = 0; page < maxPagesPerBatch; page++) {
    const result = await batch.getDailyBarsBatch(
      {
        symbols,
        start: `${start}T00:00:00Z`,
        end: `${end}T23:59:59Z`,
        limit: batchLimit,
        adjustment: 'raw',
        ...(pageToken === undefined ? {} : { pageToken }),
      },
      signal,
    );
    for (const [symbol, bars] of Object.entries(result.bars)) {
      const list = into.get(symbol) ?? [];
      for (const bar of bars) {
        const value = screenBar(bar);
        if (list.length > 0 && (list.at(-1)?.date ?? '') >= value.date)
          throw new UniverseError('input');
        list.push(value);
      }
      into.set(symbol, list);
    }
    if (result.nextPageToken === null) return;
    pageToken = result.nextPageToken;
  }
  throw new UniverseError('size');
}

export async function runUniverseBuildCommand(
  args: readonly string[],
  io: UniverseBuildIo,
  deps: UniverseBuildDeps,
): Promise<number> {
  const flags = parseFlags(args, { values: ['--out'] });
  const out = flags?.values.get('--out');
  if (!flags || !out) {
    io.write(usage);
    return 2;
  }
  try {
    const directory = deps.validatePath(out, '--out');
    const listed: EquityAsset[] = [];
    for (const exchange of universeRule.exchanges)
      listed.push(...(await deps.assets.listActiveEquities(exchange, deps.signal)));
    const assets = listed.sort((a, b) => (a.symbol < b.symbol ? -1 : a.symbol > b.symbol ? 1 : 0));

    const selectionDate = universeRule.selectionDate;
    const calendarBars = new Map<string, ScreenBar[]>();
    await fetchBatch(
      deps.batch,
      [calendarSymbol],
      shiftDate(selectionDate, -calendarLookbackDays),
      selectionDate,
      calendarBars,
      deps.signal,
    );
    const calendar = (calendarBars.get(calendarSymbol) ?? []).map((bar) => bar.date);
    const windowStart = calendar.at(-universeRule.windowSessions);
    if (windowStart === undefined) throw new UniverseError('calendar');

    const candidates = assets.filter(isScreenCandidate).map((asset) => asset.symbol);
    if (candidates.length > maxCandidates) throw new UniverseError('size');
    const bars = new Map<string, ScreenBar[]>();
    for (let index = 0; index < candidates.length; index += batchSize)
      await fetchBatch(
        deps.batch,
        candidates.slice(index, index + batchSize),
        windowStart,
        selectionDate,
        bars,
        deps.signal,
      );

    const content = selectUniverse({
      provider: deps.batch.provider,
      feed: deps.batch.feed,
      assets,
      calendar,
      bars,
    });
    const contentHash = universeHash(content);
    const name = `universe-${contentHash.slice(0, 16)}.json`;
    deps.writeFile(directory, name, serializeUniverse(content, deps.now()));
    io.write(
      JSON.stringify({
        universe: name,
        contentHash,
        members: content.members.map((member) => member.symbol),
        counts: content.counts,
      }),
    );
    return 0;
  } catch (error) {
    io.write(failure('Universe build failed', error));
    return 1;
  }
}
