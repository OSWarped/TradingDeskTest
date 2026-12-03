import { describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { AlpacaTransport } from '../../src/infrastructure/alpaca/transport.js';
import {
  createBrokerageReader,
  createMarketDataReader,
} from '../../src/infrastructure/alpaca/readers.js';
import { loadProviderConfig } from '../../src/config/provider-config.js';

const credentials = { key: 'fixture-key', secret: 'fixture-secret' };
const stamp = '2025-01-02T10:00:00.123456789-05:00';
const utc = '2025-01-02T15:00:00.123456789Z';
const bars = {
  symbol: 'SPY',
  timeframe: '1Day',
  start: '2025-01-01T00:00:00Z',
  end: '2025-01-03T00:00:00Z',
  limit: 1,
} as const;
const json = (value: unknown) => new Response(JSON.stringify(value));
const setup = (fetcher: typeof fetch, maxRetries = 0, timeoutMs = 1000) =>
  new AlpacaTransport({ credentials, fetcher, maxRetries, timeoutMs });

describe('provider configuration', () => {
  it('defaults to disabled and keeps credentials out of configuration dumps', () => {
    expect(loadProviderConfig({}).credentials).toBeNull();
    const config = loadProviderConfig({
      BROKERAGE_PROVIDER: 'ALPACA',
      ALPACA_API_KEY_ID: credentials.key,
      ALPACA_API_SECRET_KEY: credentials.secret,
    });
    expect(config.credentials?.()).toEqual(credentials);
    expect(JSON.stringify(config)).not.toContain(credentials.secret);
  });
  it.each([
    { BROKERAGE_PROVIDER: 'ALPACA' },
    { MARKET_DATA_PROVIDER: 'ALPACA', ALPACA_API_KEY_ID: 'fixture' },
    { BROKERAGE_PROVIDER: 'UNKNOWN' },
    { MARKET_DATA_PROVIDER: 'UNKNOWN' },
    { ALPACA_DATA_FEED: 'sip' },
    { PROVIDER_REQUEST_TIMEOUT_MS: '99' },
    { PROVIDER_REQUEST_TIMEOUT_MS: '15001' },
    { PROVIDER_MAX_RETRIES: '4' },
    { PROVIDER_MAX_RETRIES: '-1' },
    { PROVIDER_MAX_RETRIES: '' },
  ])('rejects invalid provider settings %j', (environment) => {
    expect(() => loadProviderConfig(environment)).toThrow();
  });
});

describe('brokerage reader', () => {
  it('normalizes account, positions and UTC clock without exposing other fields', async () => {
    const fetcher = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(
        json({
          status: 'ACTIVE',
          currency: 'USD',
          cash: '9007199254740993.001',
          equity: '1.20',
          portfolio_value: '1.20',
          buying_power: '10',
          trading_blocked: false,
          account_blocked: false,
          transfers_blocked: false,
          account_number: 'private',
        }),
      )
      .mockResolvedValueOnce(
        json([
          {
            symbol: 'SPY',
            qty: '-0.01',
            side: 'short',
            avg_entry_price: '30.01',
            market_value: '-1.00',
            unrealized_pl: '-0.02',
          },
        ]),
      )
      .mockResolvedValueOnce(
        json({ timestamp: stamp, is_open: true, next_open: stamp, next_close: stamp }),
      )
      .mockResolvedValueOnce(json([]))
      .mockResolvedValueOnce(json([{ symbol: 'SPY', qty: 2 }]));
    const reader = createBrokerageReader(setup(fetcher));
    const account = await reader.getAccount();
    expect(account).toMatchObject({
      cash: '9007199254740993.001',
      currency: 'USD',
      tradingBlocked: false,
    });
    expect(account).not.toHaveProperty('account_number');
    expect(await reader.getPositions()).toEqual([
      {
        symbol: 'SPY',
        quantity: '-0.01',
        side: 'short',
        averageEntryPrice: '30.01',
        marketValue: '-1.00',
        unrealizedProfitLoss: '-0.02',
      },
    ]);
    expect(await reader.getMarketClock()).toEqual({
      observedAt: utc,
      nextOpen: utc,
      nextClose: utc,
      isOpen: true,
    });
    expect(await reader.getPositions()).toEqual([]);
    await expect(reader.getPositions()).rejects.toMatchObject({ category: 'invalid_response' });
    expect(fetcher.mock.calls.map(([url]) => url)).toEqual(
      ['account', 'positions', 'clock', 'positions', 'positions'].map(
        (path) => `https://paper-api.alpaca.markets/v2/${path}`,
      ),
    );
  });
});

describe('market reader', () => {
  it('preserves numeric tokens and observes absent quote sides and empty data', async () => {
    const fetcher = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(
        new Response(
          `{"symbol":"SPY","quote":{"bp":0,"ap":1.23000000000000000001,"bs":0,"as":42,"t":"${stamp}"}}`,
        ),
      )
      .mockResolvedValueOnce(json({ symbol: 'SPY', trade: { p: 12.5, s: 7, t: stamp } }))
      .mockResolvedValueOnce(json({ symbol: 'SPY', trade: null }))
      .mockResolvedValueOnce(json({ symbol: 'SPY', quote: null }));
    const reader = createMarketDataReader(setup(fetcher));
    expect(await reader.getLatestQuote('SPY')).toMatchObject({
      bidPrice: null,
      askPrice: '1.23000000000000000001',
      observedAt: utc,
      provider: 'alpaca',
      feed: 'iex',
    });
    expect(await reader.getLatestTrade('SPY')).toMatchObject({
      tradePrice: '12.5',
      size: '7',
      observedAt: utc,
    });
    expect(await reader.getLatestTrade('SPY')).toBeNull();
    expect(await reader.getLatestQuote('SPY')).toBeNull();
    expect(fetcher.mock.calls[0]?.[0]).toBe(
      'https://data.alpaca.markets/v2/stocks/SPY/quotes/latest?feed=iex',
    );
    expect(fetcher.mock.calls[1]?.[0]).toBe(
      'https://data.alpaca.markets/v2/stocks/SPY/trades/latest?feed=iex',
    );
  });
  it('returns one capped page and encodes the continuation token', async () => {
    const candle = { o: 1, h: 3, l: 1, c: 2, v: 17, t: stamp };
    const fetcher = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(json({ bars: { SPY: [candle] }, next_page_token: 'opaque&feed=sip' }))
      .mockResolvedValueOnce(json({ bars: {}, next_page_token: null }))
      .mockResolvedValueOnce(json({ bars: { SPY: [candle, candle] }, next_page_token: null }));
    const reader = createMarketDataReader(setup(fetcher));
    const page = await reader.getHistoricalBars(bars);
    expect(page.bars[0]).toMatchObject({
      open: '1',
      close: '2',
      volume: '17',
      observedAt: utc,
      feed: 'iex',
    });
    expect(page.nextPageToken).toBe('opaque&feed=sip');
    expect(fetcher).toHaveBeenCalledOnce();
    expect(
      await reader.getHistoricalBars({ ...bars, pageToken: page.nextPageToken ?? '' }),
    ).toEqual({ bars: [], nextPageToken: null });
    const requested = fetcher.mock.calls[1]?.[0];
    if (typeof requested !== 'string') throw new Error('Expected a URL string');
    const url = new URL(requested);
    expect(url.searchParams.getAll('feed')).toEqual(['iex']);
    expect(url.searchParams.get('page_token')).toBe(page.nextPageToken);
    await expect(reader.getHistoricalBars(bars)).rejects.toMatchObject({
      category: 'invalid_response',
    });
    await expect(reader.getHistoricalBars({ ...bars, limit: 501 })).rejects.toMatchObject({
      category: 'request_rejected',
    });
    expect(fetcher).toHaveBeenCalledTimes(3);
  });
  it.each([
    { p: '12.0', t: stamp },
    { p: -1, t: stamp },
    { p: 10, t: '2025-02-31T13:00:00Z' },
  ])('rejects malformed trade values %j', async (value) => {
    const reader = createMarketDataReader(
      setup(
        vi.fn<typeof fetch>().mockResolvedValue(json({ symbol: 'SPY', trade: { s: 1, ...value } })),
      ),
    );
    await expect(reader.getLatestTrade('SPY')).rejects.toMatchObject({
      category: 'invalid_response',
    });
  });
});

describe('read-only transport', () => {
  it('rejects arbitrary URLs, order endpoints and path traversal before sending credentials', async () => {
    const fetcher = vi.fn<typeof fetch>();
    const transport = setup(fetcher);
    for (const operation of ['orders', 'https://unapproved.invalid', 'POST']) {
      await expect(
        transport.read({ operation: operation as 'account' }, z.unknown()),
      ).rejects.toMatchObject({ category: 'unsupported_endpoint' });
    }
    await expect(
      transport.read({ operation: 'quote', symbol: '../orders' }, z.unknown()),
    ).rejects.toMatchObject({ category: 'unsupported_endpoint' });
    expect(fetcher).not.toHaveBeenCalled();
  });
  it('sends only GET and never follows an off-host redirect', async () => {
    const fetcher = vi
      .fn<typeof fetch>()
      .mockResolvedValue(Response.redirect('https://unapproved.invalid'));
    const transport = setup(fetcher, 3);
    await expect(transport.read({ operation: 'account' }, z.unknown())).rejects.toMatchObject({
      category: 'unsupported_endpoint',
      status: 302,
    });
    expect(fetcher).toHaveBeenCalledExactlyOnceWith(
      'https://paper-api.alpaca.markets/v2/account',
      expect.objectContaining({
        method: 'GET',
        redirect: 'manual',
        headers: {
          accept: 'application/json',
          'APCA-API-KEY-ID': credentials.key,
          'APCA-API-SECRET-KEY': credentials.secret,
        },
      }),
    );
  });
  it.each([
    [401, 'authentication'],
    [403, 'authorization'],
    [404, 'not_found'],
  ] as const)('sanitizes and does not retry HTTP %s', async (status, category) => {
    const fetcher = vi.fn<typeof fetch>().mockResolvedValue(
      new Response(credentials.secret, {
        status,
        headers: { 'APCA-API-KEY-ID': credentials.key },
      }),
    );
    const error: unknown = await setup(fetcher, 3)
      .read({ operation: 'account' }, z.unknown())
      .catch((failure: unknown) => failure);
    expect(error).toMatchObject({ category, status });
    expect(JSON.stringify(error)).not.toContain(credentials.secret);
    expect(JSON.stringify(error)).not.toContain(credentials.key);
    expect(error).not.toHaveProperty('cause');
    expect(fetcher).toHaveBeenCalledOnce();
  });
  it('stops on a rate limit beyond the allowed wait', async () => {
    const fetcher = vi
      .fn<typeof fetch>()
      .mockResolvedValue(new Response(null, { status: 429, headers: { 'retry-after': '60' } }));
    await expect(
      setup(fetcher, 3).read({ operation: 'account' }, z.unknown()),
    ).rejects.toMatchObject({ category: 'rate_limit' });
    expect(fetcher).toHaveBeenCalledOnce();
  });
  it('bounds transient retries and strips network exception causes', async () => {
    vi.useFakeTimers();
    try {
      const fetcher = vi
        .fn<typeof fetch>()
        .mockResolvedValueOnce(new Response(null, { status: 503 }))
        .mockRejectedValue(new Error(credentials.secret, { cause: new Error(credentials.key) }));
      const result = setup(fetcher, 2).read({ operation: 'account' }, z.unknown());
      const check = expect(result).rejects.toMatchObject({
        category: 'network',
        message: 'Alpaca request failed: network',
      });
      await vi.advanceTimersByTimeAsync(650);
      await check;
      expect(fetcher).toHaveBeenCalledTimes(3);
    } finally {
      vi.useRealTimers();
    }
  });
  it('times out an outstanding request and suppresses the underlying error', async () => {
    const fetcher: typeof fetch = (_url, init) =>
      new Promise((_resolve, reject) => {
        init?.signal?.addEventListener(
          'abort',
          () => {
            reject(new Error(credentials.secret));
          },
          { once: true },
        );
      });
    await expect(
      setup(fetcher, 3, 100).read({ operation: 'account' }, z.unknown()),
    ).rejects.toMatchObject({ category: 'timeout' });
  });
  it('cancels before dispatch and during retry delay', async () => {
    const fetcher = vi.fn<typeof fetch>().mockResolvedValue(new Response(null, { status: 503 }));
    const transport = setup(fetcher, 3);
    await expect(
      transport.read({ operation: 'account' }, z.unknown(), AbortSignal.abort(credentials.secret)),
    ).rejects.toMatchObject({ category: 'cancelled' });
    expect(fetcher).not.toHaveBeenCalled();
    const pending = transport.read({ operation: 'account' }, z.unknown());
    await Promise.resolve();
    transport.close();
    await expect(pending).rejects.toMatchObject({ category: 'cancelled' });
    expect(fetcher).toHaveBeenCalledOnce();
  });
});
