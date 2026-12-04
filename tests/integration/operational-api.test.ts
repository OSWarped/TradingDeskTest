import { once } from 'node:events';
import { afterAll, beforeAll, expect, it, vi } from 'vitest';
import { createOperationalServer } from '../../src/infrastructure/operational-server.js';
import { endpoints, envelope, utcCalendarRange } from '../../src/core/contracts/operational-api.js';
import { createMarketDataReader } from '../../src/infrastructure/alpaca/readers.js';
import { AlpacaTransport } from '../../src/infrastructure/alpaca/transport.js';
import type {
  HistoricalBarsPage,
  HistoricalBarsRequest,
} from '../../src/core/contracts/provider-readers.js';

const observedAt = '2026-12-03T15:00:00.123456789Z';
const bar = {
  provider: 'ALPACA',
  feed: 'iex',
  symbol: 'SPY',
  observedAt,
  receivedAt: observedAt,
  open: '5e2',
  high: '510',
  low: '480',
  close: '500.0100',
  volume: '100',
};
const getHistoricalBars = vi
  .fn<(request: HistoricalBarsRequest) => Promise<HistoricalBarsPage>>()
  .mockResolvedValue({ bars: [bar], nextPageToken: null });
const server = createOperationalServer({
  version: 'test',
  brokerage: {
    provider: 'test',
    getAccount: () =>
      Promise.resolve({
        status: 'ACTIVE',
        currency: 'USD',
        cash: '0.0000',
        equity: '1234.0000000000001',
        buyingPower: '20.00',
        portfolioValue: '1234',
        accountBlocked: false,
        transfersBlocked: false,
        tradingBlocked: false,
        secret: 'never-forward',
      }),
    getPositions: () => Promise.resolve([]),
    getMarketClock: () =>
      Promise.resolve({ observedAt, isOpen: false, nextOpen: observedAt, nextClose: observedAt }),
  },
  marketData: {
    provider: 'test',
    feed: 'iex',
    getLatestQuote: () => Promise.resolve(null),
    getLatestTrade: () => Promise.reject(new Error('private payload')),
    getHistoricalBars,
  },
});
let base: string;
beforeAll(async () => {
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('Missing test address');
  base = 'http://127.0.0.1:' + String(address.port) + '/api/v1/';
});
afterAll(async () => {
  await new Promise<void>((resolve, reject) => {
    server.close((error) => {
      if (error) reject(error);
      else resolve();
    });
  });
});

it('preserves exact account values and strips fields outside the allowlist', async () => {
  const response = await fetch(base + 'brokerage/account');
  const raw = await response.text();
  expect(raw).not.toContain('never-forward');
  expect(envelope(endpoints['brokerage/account']).parse(JSON.parse(raw)).data).toEqual({
    currency: 'USD',
    cash: '0.0000',
    equity: '1234.0000000000001',
    buyingPower: '20.00',
  });
});
it('returns empty positions and a closed-session clock', async () => {
  expect(
    envelope(endpoints['brokerage/positions']).parse(
      await (await fetch(base + 'brokerage/positions')).json(),
    ).data,
  ).toEqual([]);
  expect(
    envelope(endpoints['market/clock']).parse(await (await fetch(base + 'market/clock')).json())
      .data.isOpen,
  ).toBe(false);
});
it('validates history bounds and preserves raw OHLC and source timestamps', async () => {
  const query = 'market/bars?symbol=SPY&timeframe=1Day&limit=200&start=2026-12-01T00:00:00Z&end=';
  expect((await fetch(base + query + '2027-02-01T00:00:00Z')).status).toBe(400);
  const response = await fetch(base + query + '2026-12-03T00:00:00Z');
  expect(
    envelope(endpoints['market/bars']).parse(await response.json()).data.bars[0],
  ).toMatchObject({ observedAt, open: '5e2', close: '500.0100' });
  expect(getHistoricalBars).toHaveBeenCalledTimes(1);
});
it('rejects invalid symbols and writes, and sanitizes provider failures', async () => {
  expect((await fetch(base + 'market/quotes?symbol=%2FSPY')).status).toBe(400);
  expect((await fetch(base + 'market/quotes?symbol=SPY&symbol=QQQ')).status).toBe(400);
  expect((await fetch(base + 'brokerage/account', { method: 'POST' })).status).toBe(405);
  const failure = await fetch(base + 'market/trades/latest?symbol=SPY');
  expect(failure.status).toBe(502);
  expect(await failure.json()).toEqual({ error: 'UPSTREAM_FAILURE' });
});

const historyQuery = new URLSearchParams({
  symbol: 'SPY',
  timeframe: '1Day',
  limit: '200',
  ...utcCalendarRange('2026-12-03', '2026-12-03'),
});
it.each(['synthetic.cursor', 'x'.repeat(513), '&%+?#=./'.repeat(128)])(
  'round-trips a valid opaque cursor without losing bars (%s)',
  async (cursor) => {
    getHistoricalBars.mockResolvedValueOnce({ bars: [bar], nextPageToken: cursor });
    const first = await fetch(base + 'market/bars?' + historyQuery.toString());
    expect(first.status).toBe(200);
    const page = envelope(endpoints['market/bars']).parse(await first.json()).data;
    expect(page.nextPageToken).toBe(cursor);
    expect(page.bars).toEqual([expect.objectContaining({ observedAt, close: '500.0100' })]);
    const query = new URLSearchParams(historyQuery);
    query.set('pageToken', page.nextPageToken ?? '');
    const second = await fetch(base + 'market/bars?' + query.toString());
    expect(second.status).toBe(200);
    expect(envelope(endpoints['market/bars']).parse(await second.json()).data.bars).toEqual(
      page.bars,
    );
    expect(getHistoricalBars.mock.lastCall?.[0].pageToken).toBe(cursor);
  },
);

it.each(['x'.repeat(1025), 'a\u0000b', 'cursor\n'])(
  'rejects malformed cursor at the request and response boundaries (%s)',
  async (cursor) => {
    const query = new URLSearchParams(historyQuery);
    query.set('pageToken', cursor);
    expect((await fetch(base + 'market/bars?' + query.toString())).status).toBe(400);
    getHistoricalBars.mockResolvedValueOnce({ bars: [bar], nextPageToken: cursor });
    expect((await fetch(base + 'market/bars?' + historyQuery.toString())).status).toBe(502);
  },
);

it('preserves inclusive calendar bounds through API and approved reader', async () => {
  const { start, end } = utcCalendarRange('2026-12-03', '2026-12-03');
  const times = [start, '2026-12-03T23:59:59.999999998Z', end];
  const source = (values: string[]) =>
    Response.json({
      bars: { SPY: values.map((t) => ({ t, o: 1, h: 1, l: 1, c: 1, v: 1 })) },
      next_page_token: null,
    });
  const fetcher = vi
    .fn<typeof fetch>()
    .mockResolvedValueOnce(source(times))
    .mockResolvedValueOnce(source([...times, '2026-12-04T00:00:00.000000000Z']));
  const transport = new AlpacaTransport({
    credentials: { key: 'fixture-key', secret: 'fixture-secret' },
    timeoutMs: 1000,
    maxRetries: 0,
    fetcher,
  });
  const reader = createMarketDataReader(transport);
  getHistoricalBars
    .mockImplementationOnce(reader.getHistoricalBars)
    .mockImplementationOnce(reader.getHistoricalBars);
  try {
    const response = await fetch(base + 'market/bars?' + historyQuery.toString());
    const page = envelope(endpoints['market/bars']).parse(await response.json()).data;
    expect(page.bars.map((item) => item.observedAt)).toEqual(times);
    expect(page.bars.every((item) => item.close === '1')).toBe(true);
    const target = fetcher.mock.calls[0]?.[0];
    if (typeof target !== 'string') throw new Error('Expected a synthetic request URL');
    const requested = new URL(target);
    expect(requested.searchParams.get('start')).toBe(start);
    expect(requested.searchParams.get('end')).toBe(end);
    expect((await fetch(base + 'market/bars?' + historyQuery.toString())).status).toBe(502);
  } finally {
    transport.close();
  }
});
