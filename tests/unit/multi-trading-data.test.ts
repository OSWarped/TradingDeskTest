import { describe, expect, it } from 'vitest';
import {
  loadCompletedDataset,
  loadLatestTrades,
  mapLimited,
} from '../../src/app/multi-trading-data.js';
import type {
  HistoricalBar,
  MarketDataReader,
  StockTrade,
} from '../../src/core/contracts/provider-readers.js';

const bar = (symbol: string, date: string): HistoricalBar => ({
  provider: 'alpaca',
  feed: 'iex',
  symbol,
  observedAt: `${date}T05:00:00Z`,
  receivedAt: `${date}T05:00:00Z`,
  open: '10',
  high: '10',
  low: '10',
  close: '10',
  volume: '1',
});
const trade = (symbol: string): StockTrade => ({
  provider: 'alpaca',
  feed: 'iex',
  symbol,
  observedAt: '2026-12-15T15:00:00Z',
  receivedAt: '2026-12-15T15:00:00Z',
  tradePrice: '10',
  size: '1',
});

function reader(
  series: Record<string, HistoricalBar[][]>,
  trades: Record<string, StockTrade | null> = {},
) {
  const requests: { symbol: string; start: string; end: string; pageToken?: string }[] = [];
  const value: MarketDataReader = {
    provider: 'alpaca',
    feed: 'iex',
    getLatestQuote: () => Promise.resolve(null),
    getLatestTrade: (symbol) => Promise.resolve(trades[symbol] ?? null),
    getHistoricalBars: (request) => {
      requests.push({
        symbol: request.symbol,
        start: request.start,
        end: request.end,
        ...(request.pageToken === undefined ? {} : { pageToken: request.pageToken }),
      });
      const pages = series[request.symbol] ?? [[]];
      const index = request.pageToken === undefined ? 0 : Number(request.pageToken);
      return Promise.resolve({
        bars: pages[index] ?? [],
        nextPageToken: index + 1 < pages.length ? String(index + 1) : null,
      });
    },
  };
  return { value, requests };
}

describe('mapLimited', () => {
  it('keeps order and never runs more than the limit at once', async () => {
    let active = 0;
    let peak = 0;
    const result = await mapLimited([1, 2, 3, 4, 5, 6, 7], 3, async (n) => {
      active++;
      peak = Math.max(peak, active);
      await Promise.resolve();
      active--;
      return n * 2;
    });
    expect(result).toEqual([2, 4, 6, 8, 10, 12, 14]);
    expect(peak).toBe(3);
    await expect(mapLimited([], 4, () => Promise.resolve(1))).resolves.toEqual([]);
  });

  it('propagates the first failure', async () => {
    await expect(
      mapLimited([1, 2], 2, (n) =>
        n === 2 ? Promise.reject(new Error('down')) : Promise.resolve(n),
      ),
    ).rejects.toThrow('down');
  });
});

describe('loadCompletedDataset', () => {
  it('reads every page per symbol over 400 days and omits symbols without bars', async () => {
    const { value, requests } = reader({
      BBB: [[bar('BBB', '2026-12-10')], [bar('BBB', '2026-12-11')]],
      AAA: [[bar('AAA', '2026-12-11')]],
      CCC: [[]],
    });
    const dataset = await loadCompletedDataset(
      value,
      ['CCC', 'BBB', 'AAA', 'BBB'],
      '2026-12-15T15:00:00Z',
    );
    expect(dataset.content.symbols).toEqual(['AAA', 'BBB']);
    expect(dataset.calendar).toEqual(['2026-12-10', '2026-12-11']);
    expect(dataset.content.end).toBe('2026-12-11');
    expect(dataset.content.start).toBe('2025-11-09');
    expect(requests.filter((r) => r.symbol === 'BBB').map((r) => r.pageToken)).toEqual([
      undefined,
      '1',
    ]);
    expect(new Set(requests.map((r) => r.end))).toEqual(new Set(['2026-12-14T23:59:59Z']));
  });

  it('refuses when no symbol has a completed bar', async () => {
    await expect(
      loadCompletedDataset(reader({}).value, ['AAA'], '2026-12-15T15:00:00Z'),
    ).rejects.toThrow('No completed bars');
  });
});

describe('loadLatestTrades', () => {
  it('keeps only trades for the requested symbol', async () => {
    const { value } = reader({}, { AAA: trade('AAA'), BBB: trade('XXX'), CCC: null });
    const trades = await loadLatestTrades(value, ['AAA', 'BBB', 'CCC']);
    expect([...trades.keys()]).toEqual(['AAA']);
  });
});
