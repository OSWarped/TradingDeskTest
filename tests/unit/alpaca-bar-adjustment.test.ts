import { describe, expect, it, vi } from 'vitest';
import { createMarketDataReader } from '../../src/infrastructure/alpaca/readers.js';
import { AlpacaTransport } from '../../src/infrastructure/alpaca/transport.js';
import type { HistoricalBarsRequest } from '../../src/core/contracts/provider-readers.js';

/**
 * M05 owner selection A2: the existing approved bars endpoint may request
 * split- and dividend-adjusted prices. Omitting the option keeps the M01
 * behaviour (`adjustment=raw`); only `raw` and `all` are ever sent.
 */
const request: HistoricalBarsRequest = {
  symbol: 'SPY',
  timeframe: '1Day',
  start: '2025-01-01T00:00:00Z',
  end: '2025-01-03T00:00:00Z',
  limit: 5,
};

function setup() {
  const fetcher = vi
    .fn<typeof fetch>()
    .mockImplementation(() =>
      Promise.resolve(Response.json({ bars: { SPY: [] }, next_page_token: null })),
    );
  const transport = new AlpacaTransport({
    credentials: { key: 'fixture-key', secret: 'fixture-secret' },
    timeoutMs: 1_000,
    maxRetries: 0,
    fetcher,
  });
  return { reader: createMarketDataReader(transport), fetcher, transport };
}

function sentUrl(fetcher: ReturnType<typeof setup>['fetcher'], call: number): URL {
  const value = fetcher.mock.calls[call]?.[0];
  if (typeof value !== 'string') throw new Error('Expected a URL string');
  return new URL(value);
}

describe('bars adjustment (A2)', () => {
  it('keeps raw prices by default and sends all only when asked', async () => {
    const { reader, fetcher } = setup();
    await reader.getHistoricalBars(request);
    await reader.getHistoricalBars({ ...request, adjustment: 'raw' });
    await reader.getHistoricalBars({ ...request, adjustment: 'all' });
    expect(
      [0, 1, 2].map((call) => sentUrl(fetcher, call).searchParams.getAll('adjustment')),
    ).toEqual([['raw'], ['raw'], ['all']]);
    const url = sentUrl(fetcher, 2);
    expect(url.origin + url.pathname).toBe('https://data.alpaca.markets/v2/stocks/bars');
    expect(url.searchParams.getAll('feed')).toEqual(['iex']);
  });

  it('refuses any other adjustment before a request is sent', async () => {
    const { reader, fetcher, transport } = setup();
    await expect(
      reader.getHistoricalBars({ ...request, adjustment: 'split' as 'all' }),
    ).rejects.toMatchObject({ category: 'request_rejected' });
    const query = new URLSearchParams({ symbols: 'SPY', adjustment: 'dividend' });
    await expect(
      transport.read({ operation: 'bars', query }, { parse: () => ({}) } as never),
    ).rejects.toMatchObject({ category: 'unsupported_endpoint' });
    const duplicate = new URLSearchParams([
      ['adjustment', 'all'],
      ['adjustment', 'raw'],
    ]);
    await expect(
      transport.read({ operation: 'bars', query: duplicate }, { parse: () => ({}) } as never),
    ).rejects.toMatchObject({ category: 'unsupported_endpoint' });
    expect(fetcher).not.toHaveBeenCalled();
  });
});
