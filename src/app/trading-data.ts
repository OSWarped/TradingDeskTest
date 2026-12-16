import type { MarketDataReader } from '../core/contracts/provider-readers.js';
import { validateDataset, type DatasetContent, type StoredBar } from '../core/backtest/dataset.js';
const date = (value: Date) => value.toISOString().slice(0, 10);
export async function loadCompletedSpyDataset(
  reader: MarketDataReader,
  observedAt: string,
  signal?: AbortSignal,
) {
  const endDate = new Date(observedAt);
  endDate.setUTCDate(endDate.getUTCDate() - 1);
  const startDate = new Date(endDate);
  startDate.setUTCDate(startDate.getUTCDate() - 220);
  const start = date(startDate);
  const end = date(endDate);
  const bars: StoredBar[] = [];
  let pageToken: string | undefined;
  do {
    const page = await reader.getHistoricalBars(
      {
        symbol: 'SPY',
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
  if (bars.length < 100) throw new Error('Insufficient completed bars');
  const actualEnd = (bars.at(-1)?.t ?? '').slice(0, 10);
  const content: DatasetContent = {
    format: 'm05-dataset-v1',
    provider: reader.provider,
    feed: reader.feed,
    adjustment: 'all',
    timeframe: '1Day',
    start,
    end: actualEnd,
    holdoutStart: actualEnd,
    symbols: ['SPY'],
    bars: { SPY: bars },
  };
  return validateDataset(content);
}
export function newYorkSessionOpen(observedAt: string): string {
  const instant = new Date(observedAt);
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: 'America/New_York',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).formatToParts(instant);
  const part = (type: string) => parts.find((p) => p.type === type)?.value ?? '';
  const local = `${part('year')}-${part('month')}-${part('day')}T09:30:00`;
  for (const offset of ['-05:00', '-04:00']) {
    const candidate = new Date(local + offset);
    const hour = new Intl.DateTimeFormat('en-US', {
      timeZone: 'America/New_York',
      hour: '2-digit',
      minute: '2-digit',
      hourCycle: 'h23',
    }).format(candidate);
    if (hour === '09:30') return candidate.toISOString().replace('.000Z', 'Z');
  }
  throw new Error('Unable to resolve market open');
}
