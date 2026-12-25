import type { MarketDataReader, StockTrade } from '../core/contracts/provider-readers.js';
import {
  validateDataset,
  type DatasetContent,
  type StoredBar,
  type ValidatedDataset,
} from '../core/backtest/dataset.js';

/**
 * Provider reads for the Stage 2 cycle (M10 §4.7): completed daily bars per symbol
 * through the existing reader, and latest trades, with at most four requests in
 * flight. A symbol without any bar is left out of the dataset, so the strategy
 * cannot rank it and a holding in it counts as degraded.
 */
export const maxRequestsInFlight = 4;

/** Calendar days of history: enough for a 126 + 21 session lookback with margin. */
export const historyCalendarDays = 400;

export async function mapLimited<T, R>(
  items: readonly T[],
  limit: number,
  work: (item: T) => Promise<R>,
): Promise<R[]> {
  const results = new Array<R>(items.length);
  let next = 0;
  const lane = async () => {
    while (next < items.length) {
      const index = next++;
      results[index] = await work(items[index] as T);
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, lane));
  return results;
}

const date = (value: Date) => value.toISOString().slice(0, 10);

export async function loadCompletedDataset(
  reader: MarketDataReader,
  symbols: readonly string[],
  observedAt: string,
  signal?: AbortSignal,
): Promise<ValidatedDataset> {
  const endDate = new Date(observedAt);
  endDate.setUTCDate(endDate.getUTCDate() - 1);
  const startDate = new Date(endDate);
  startDate.setUTCDate(startDate.getUTCDate() - historyCalendarDays);
  const start = date(startDate);
  const end = date(endDate);
  const sorted = [...new Set(symbols)].sort();
  const series = await mapLimited(sorted, maxRequestsInFlight, async (symbol) => {
    const bars: StoredBar[] = [];
    let pageToken: string | undefined;
    do {
      const page = await reader.getHistoricalBars(
        {
          symbol,
          timeframe: '1Day',
          start: `${start}T00:00:00Z`,
          end: `${end}T23:59:59Z`,
          limit: 500,
          adjustment: 'all',
          ...(pageToken === undefined ? {} : { pageToken }),
        },
        signal,
      );
      for (const bar of page.bars)
        bars.push({
          t: bar.observedAt,
          o: bar.open,
          h: bar.high,
          l: bar.low,
          c: bar.close,
          v: bar.volume,
        });
      pageToken = page.nextPageToken ?? undefined;
    } while (pageToken !== undefined);
    return [symbol, bars] as const;
  });
  const present = series.filter(([, bars]) => bars.length > 0);
  if (present.length === 0) throw new Error('No completed bars');
  const actualEnd = present
    .map(([, bars]) => (bars.at(-1)?.t ?? '').slice(0, 10))
    .reduce((latest, day) => (day > latest ? day : latest), '');
  const content: DatasetContent = {
    format: 'm05-dataset-v1',
    provider: reader.provider,
    feed: reader.feed,
    adjustment: 'all',
    timeframe: '1Day',
    start,
    end: actualEnd,
    holdoutStart: actualEnd,
    symbols: present.map(([symbol]) => symbol),
    bars: Object.fromEntries(present),
  };
  return validateDataset(content);
}

export async function loadLatestTrades(
  reader: MarketDataReader,
  symbols: readonly string[],
  signal?: AbortSignal,
): Promise<ReadonlyMap<string, StockTrade>> {
  const trades = await mapLimited([...new Set(symbols)].sort(), maxRequestsInFlight, (symbol) =>
    reader.getLatestTrade(symbol, signal).then((trade) => [symbol, trade] as const),
  );
  return new Map(
    trades.flatMap(([symbol, trade]) =>
      trade !== null && trade.symbol === symbol ? [[symbol, trade] as const] : [],
    ),
  );
}
