import { describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import {
  AlpacaTransport,
  maxAssetsBodyBytes,
  maxBodyBytes,
} from '../../src/infrastructure/alpaca/transport.js';
import {
  createAssetReader,
  createMarketDataBatchReader,
  maxAssetsPerExchange,
} from '../../src/infrastructure/alpaca/readers.js';
import { composeUniverseReaders } from '../../src/app/composition-root.js';
import { loadProviderConfig } from '../../src/config/provider-config.js';

const credentials = { key: 'fixture-key', secret: 'fixture-secret' };
const json = (value: unknown) => new Response(JSON.stringify(value));
const setup = (fetcher: typeof fetch) =>
  new AlpacaTransport({ credentials, fetcher, maxRetries: 0, timeoutMs: 1000 });
const requestedUrl = (fetcher: ReturnType<typeof vi.fn<typeof fetch>>, call = 0) => {
  const value = fetcher.mock.calls[call]?.[0];
  if (typeof value !== 'string') throw new Error('Expected a URL string');
  return new URL(value);
};
const raw = (symbol: string, name = `${symbol} Inc.`, extra: Record<string, unknown> = {}) => ({
  id: 'f30d734c-2806-4d0d-b145-f9fade61432b',
  class: 'us_equity',
  exchange: 'NYSE',
  symbol,
  name,
  status: 'active',
  tradable: true,
  marginable: true,
  shortable: true,
  fractionable: true,
  attributes: [],
  ...extra,
});

describe('asset reader (M10 DATA)', () => {
  it('requests only active US equities on one reviewed exchange, read-only on the paper host', async () => {
    const fetcher = vi
      .fn<typeof fetch>()
      .mockResolvedValue(json([raw('XOM', 'Exxon Mobil Corporation'), raw('CVX')]));
    const assets = await createAssetReader(setup(fetcher)).listActiveEquities('NYSE');
    const url = requestedUrl(fetcher);
    expect(url.origin + url.pathname).toBe('https://paper-api.alpaca.markets/v2/assets');
    expect([...url.searchParams.entries()]).toEqual([
      ['status', 'active'],
      ['asset_class', 'us_equity'],
      ['exchange', 'NYSE'],
    ]);
    expect(fetcher.mock.calls[0]?.[1]).toMatchObject({ method: 'GET', redirect: 'manual' });
    expect(assets).toEqual([
      { symbol: 'CVX', name: 'CVX Inc.', exchange: 'NYSE', tradable: true },
      { symbol: 'XOM', name: 'Exxon Mobil Corporation', exchange: 'NYSE', tradable: true },
    ]);
    expect(Object.isFrozen(assets)).toBe(true);
  });

  it('refuses any other exchange before sending credentials', async () => {
    const fetcher = vi.fn<typeof fetch>();
    const transport = setup(fetcher);
    for (const exchange of ['ARCA', 'OTC', 'NYSE&status=inactive'])
      await expect(
        transport.read({ operation: 'assets', exchange: exchange as 'NYSE' }, z.unknown()),
      ).rejects.toMatchObject({ category: 'unsupported_endpoint' });
    expect(fetcher).not.toHaveBeenCalled();
  });

  it('drops symbols the app cannot trade but keeps the rest', async () => {
    const fetcher = vi
      .fn<typeof fetch>()
      .mockResolvedValue(json([raw('BRK.B'), raw('ABC/PRA'), raw('lower'), raw('AAPL')]));
    const assets = await createAssetReader(setup(fetcher)).listActiveEquities('NYSE');
    expect(assets.map((asset) => asset.symbol)).toEqual(['AAPL', 'BRK.B']);
  });

  it.each([
    ['another exchange', [raw('AAPL', 'Apple', { exchange: 'NASDAQ' })]],
    ['another class', [raw('BTCUSD', 'Bitcoin', { class: 'crypto' })]],
    ['an inactive asset', [raw('AAPL', 'Apple', { status: 'inactive' })]],
    ['a control character in the name', [raw('AAPL', 'Apple\u0007')]],
    ['an over-long name', [raw('AAPL', 'A'.repeat(257))]],
    ['a missing tradable flag', [{ ...raw('AAPL'), tradable: undefined }]],
    ['a duplicate symbol', [raw('AAPL'), raw('AAPL')]],
    ['a non-array body', { assets: [] }],
  ])('refuses %s', async (_name, body) => {
    const fetcher = vi.fn<typeof fetch>().mockResolvedValue(json(body));
    await expect(
      createAssetReader(setup(fetcher)).listActiveEquities('NYSE'),
    ).rejects.toMatchObject({ category: 'invalid_response' });
  });

  it('bounds the number of assets', async () => {
    const many = Array.from({ length: maxAssetsPerExchange + 1 }, (_, index) =>
      raw(`A${String(index)}`),
    );
    const fetcher = vi.fn<typeof fetch>().mockResolvedValue(json(many));
    await expect(
      createAssetReader(setup(fetcher)).listActiveEquities('NYSE'),
    ).rejects.toMatchObject({ category: 'invalid_response' });
  });

  it('allows a larger body for the asset list only, still bounded', async () => {
    const name = `Asset ${'x'.repeat(180)}`;
    const list = (count: number) =>
      JSON.stringify(Array.from({ length: count }, (_, index) => raw(`A${String(index)}`, name)));
    const over2mb = list(Math.ceil(maxBodyBytes / 300) + 10);
    expect(over2mb.length).toBeGreaterThan(maxBodyBytes);
    const assets = await createAssetReader(
      setup(vi.fn<typeof fetch>().mockResolvedValue(new Response(over2mb))),
    ).listActiveEquities('NYSE');
    expect(assets.length).toBeGreaterThan(6000);

    const tooBig = `[${' '.repeat(maxAssetsBodyBytes)}]`;
    await expect(
      createAssetReader(
        setup(vi.fn<typeof fetch>().mockResolvedValue(new Response(tooBig))),
      ).listActiveEquities('NYSE'),
    ).rejects.toMatchObject({ category: 'invalid_response' });

    // Other endpoints keep the default cap.
    await expect(
      setup(vi.fn<typeof fetch>().mockResolvedValue(new Response(over2mb))).read(
        { operation: 'positions' },
        z.unknown(),
      ),
    ).rejects.toMatchObject({ category: 'invalid_response' });
  });
});

const stamp = (date: string) => `${date}T04:00:00Z`;
const candle = (date: string, c = 10) => ({
  o: c,
  h: c,
  l: c,
  c,
  v: 100,
  n: 3,
  vw: c,
  t: stamp(date),
});
const batchRequest = {
  symbols: ['AAA', 'BBB'],
  start: '2020-10-01T00:00:00Z',
  end: '2020-10-23T23:59:59Z',
  limit: 10_000,
  adjustment: 'raw' as const,
};

describe('batch daily bars reader (M10 universe screen)', () => {
  it('uses the approved bars endpoint with the IEX feed and returns bars per symbol', async () => {
    const fetcher = vi.fn<typeof fetch>().mockResolvedValue(
      json({
        bars: {
          BBB: [candle('2020-10-22', 5)],
          AAA: [candle('2020-10-22'), candle('2020-10-23', 11)],
        },
        next_page_token: 'next',
      }),
    );
    const page = await createMarketDataBatchReader(setup(fetcher)).getDailyBarsBatch(batchRequest);
    const url = requestedUrl(fetcher);
    expect(url.origin + url.pathname).toBe('https://data.alpaca.markets/v2/stocks/bars');
    expect(url.searchParams.get('symbols')).toBe('AAA,BBB');
    expect(url.searchParams.get('timeframe')).toBe('1Day');
    expect(url.searchParams.get('limit')).toBe('10000');
    expect(url.searchParams.get('adjustment')).toBe('raw');
    expect(url.searchParams.getAll('feed')).toEqual(['iex']);
    expect(Object.keys(page.bars)).toEqual(['AAA', 'BBB']);
    expect(page.bars.AAA?.map((bar) => [bar.symbol, bar.close, bar.observedAt])).toEqual([
      ['AAA', '10', '2020-10-22T04:00:00Z'],
      ['AAA', '11', '2020-10-23T04:00:00Z'],
    ]);
    expect(page.nextPageToken).toBe('next');
  });

  it.each([
    ['an unrequested symbol', { bars: { CCC: [candle('2020-10-22')] }, next_page_token: null }],
    [
      'descending bars',
      { bars: { AAA: [candle('2020-10-23'), candle('2020-10-22')] }, next_page_token: null },
    ],
    ['a bar outside the range', { bars: { AAA: [candle('2020-10-26')] }, next_page_token: null }],
    [
      'an inverted bar',
      { bars: { AAA: [{ ...candle('2020-10-22'), l: 11 }] }, next_page_token: null },
    ],
  ])('refuses %s', async (_name, body) => {
    const fetcher = vi.fn<typeof fetch>().mockResolvedValue(json(body));
    await expect(
      createMarketDataBatchReader(setup(fetcher)).getDailyBarsBatch(batchRequest),
    ).rejects.toMatchObject({ category: 'invalid_response' });
  });

  it('refuses more bars than the page limit across symbols and a repeated page token', async () => {
    const over = vi.fn<typeof fetch>().mockResolvedValue(
      json({
        bars: { AAA: [candle('2020-10-22')], BBB: [candle('2020-10-22')] },
        next_page_token: null,
      }),
    );
    await expect(
      createMarketDataBatchReader(setup(over)).getDailyBarsBatch({ ...batchRequest, limit: 1 }),
    ).rejects.toMatchObject({ category: 'invalid_response' });
    const repeat = vi
      .fn<typeof fetch>()
      .mockResolvedValue(json({ bars: {}, next_page_token: 'same' }));
    await expect(
      createMarketDataBatchReader(setup(repeat)).getDailyBarsBatch({
        ...batchRequest,
        pageToken: 'same',
      }),
    ).rejects.toMatchObject({ category: 'invalid_response' });
  });

  it.each([
    ['unsorted symbols', { symbols: ['BBB', 'AAA'] }],
    ['duplicate symbols', { symbols: ['AAA', 'AAA'] }],
    ['no symbols', { symbols: [] }],
    [
      '101 symbols',
      { symbols: Array.from({ length: 101 }, (_, i) => `S${String(i).padStart(3, '0')}`) },
    ],
    ['an invalid symbol', { symbols: ['AAA', 'b'] }],
    ['a limit above 10000', { limit: 10_001 }],
    ['an inverted range', { start: '2020-10-24T00:00:00Z' }],
  ])('refuses a request with %s before sending it', async (_name, override) => {
    const fetcher = vi.fn<typeof fetch>();
    await expect(
      createMarketDataBatchReader(setup(fetcher)).getDailyBarsBatch({
        ...batchRequest,
        ...override,
      }),
    ).rejects.toMatchObject({ category: 'request_rejected' });
    expect(fetcher).not.toHaveBeenCalled();
  });
});

describe('universe reader composition', () => {
  it('needs Alpaca for both brokerage and market data', () => {
    expect(composeUniverseReaders(loadProviderConfig({}))).toBeNull();
    expect(
      composeUniverseReaders(
        loadProviderConfig({
          MARKET_DATA_PROVIDER: 'ALPACA',
          ALPACA_API_KEY_ID: credentials.key,
          ALPACA_API_SECRET_KEY: credentials.secret,
        }),
      ),
    ).toBeNull();
  });

  it('composes both readers over one transport and closes it on dispose', async () => {
    const fetcher = vi.fn<typeof fetch>();
    const readers = composeUniverseReaders(
      loadProviderConfig({
        BROKERAGE_PROVIDER: 'ALPACA',
        MARKET_DATA_PROVIDER: 'ALPACA',
        ALPACA_API_KEY_ID: credentials.key,
        ALPACA_API_SECRET_KEY: credentials.secret,
      }),
      fetcher,
    );
    expect(readers?.assets.provider).toBe('alpaca');
    expect(readers?.batch.feed).toBe('iex');
    await readers?.resource.initialize();
    await readers?.resource.dispose();
    await expect(readers?.assets.listActiveEquities('NYSE')).rejects.toMatchObject({
      category: 'cancelled',
    });
    expect(fetcher).not.toHaveBeenCalled();
  });
});
