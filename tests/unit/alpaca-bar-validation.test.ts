import { spawnSync } from 'node:child_process';
import { describe, expect, it, vi } from 'vitest';
import { validBarPrices } from '../../src/infrastructure/alpaca/bar-comparison.js';
import { createMarketDataReader } from '../../src/infrastructure/alpaca/readers.js';
import { AlpacaTransport } from '../../src/infrastructure/alpaca/transport.js';

const start = '2025-01-01T00:00:00.000000002Z';
const end = '2025-01-03T00:00:00.000000002Z';
const middle = '2025-01-02T12:00:00Z';
const request = { symbol: 'SPY', timeframe: '1Day', start, end, limit: 5 } as const;
const valid = { o: 2, h: 3, l: 1, c: 2, v: 1, t: middle };

function readerFor(bars: readonly (typeof valid)[] | null) {
  const fetcher = vi
    .fn<typeof fetch>()
    .mockResolvedValue(
      Response.json({ bars: bars === null ? null : { SPY: bars }, next_page_token: null }),
    );
  const reader = createMarketDataReader(
    new AlpacaTransport({
      credentials: { key: 'fixture-key', secret: 'fixture-secret' },
      timeoutMs: 1_000,
      maxRetries: 3,
      fetcher,
    }),
  );
  return { reader, fetcher };
}

describe('historical bar semantics', () => {
  it.each([
    ['high below low', { o: 2, h: 2, l: 3, c: 2 }],
    ['open below low', { o: 0.5 }],
    ['open above high', { o: 4 }],
    ['close below low', { c: 0.5 }],
    ['close above high', { c: 4 }],
    ['zero price', { l: 0 }],
    ['negative price', { l: -1 }],
    ['zero volume', { v: 0 }],
    ['negative volume', { v: -1 }],
    ['before start', { t: '2024-12-31T12:00:00Z' }],
    ['after end', { t: '2025-01-04T12:00:00Z' }],
    ['one nanosecond before start', { t: '2025-01-01T00:00:00.000000001Z' }],
    ['one nanosecond after end', { t: '2025-01-03T00:00:00.000000003Z' }],
    ['unsupported timestamp precision', { t: '2025-01-02T12:00:00.0000000001Z' }],
  ] as const)('rejects %s without retrying', async (_label, override) => {
    const { reader, fetcher } = readerFor([{ ...valid, ...override }]);
    await expect(reader.getHistoricalBars(request)).rejects.toMatchObject({
      category: 'invalid_response',
    });
    expect(fetcher).toHaveBeenCalledOnce();
  });

  it.each([
    ['descending', end, middle],
    ['duplicate with offset', middle, '2025-01-02T07:00:00.000000000-05:00'],
  ])('rejects %s timestamps', async (_label, first, second) => {
    const { reader } = readerFor([
      { ...valid, t: first },
      { ...valid, t: second },
    ]);
    await expect(reader.getHistoricalBars(request)).rejects.toMatchObject({
      category: 'invalid_response',
    });
  });

  it('accepts flat prices, positive volume, inclusive offset bounds, nanosecond steps and gaps', async () => {
    const { reader, fetcher } = readerFor([
      { ...valid, o: 1, h: 1, l: 1, c: 1, t: '2024-12-31T19:00:00.000000002-05:00' },
      { ...valid, t: '2025-01-01T00:00:00.000000003Z' },
      valid,
      { ...valid, t: end },
    ]);
    const page = await reader.getHistoricalBars(request);
    expect(page.bars.map((bar) => bar.observedAt)).toEqual([
      start,
      '2025-01-01T00:00:00.000000003Z',
      middle,
      end,
    ]);
    expect(page.bars[0]).toMatchObject({ open: '1', high: '1', low: '1', close: '1', volume: '1' });
    expect(fetcher.mock.calls[0]?.[0]).toContain('sort=asc');
  });

  it('rejects the original malformed page as a whole', async () => {
    const { reader, fetcher } = readerFor([
      { ...valid, o: 10, h: 1, l: 50, c: 15, v: 0, t: '2025-01-09T12:00:00Z' },
      valid,
    ]);
    await expect(reader.getHistoricalBars(request)).rejects.toMatchObject({
      category: 'invalid_response',
      message: 'Alpaca request failed: invalid_response',
    });
    expect(fetcher).toHaveBeenCalledOnce();
  });

  it('still accepts an empty page', async () => {
    const { reader } = readerFor(null);
    await expect(reader.getHistoricalBars(request)).resolves.toEqual({
      bars: [],
      nextPageToken: null,
    });
  });
});

describe('exact decimal comparisons', () => {
  it.each([
    ['1.0', '1.00', '1', '1.0000'],
    ['1e-3', '0.001', '0.00100', '1.000E-03'],
    ['1e-999', '2e-999', '0.1e-998', '1.5e-999'],
    [
      '100.000000000000000001',
      '100.000000000000000002',
      '100.000000000000000000',
      '100.000000000000000001',
    ],
    [
      '123456789012345678901234567890.1',
      '123456789012345678901234567891',
      '123456789012345678901234567890',
      '123456789012345678901234567890.2',
    ],
  ] as const)('handles the exact relationships for %s', (o, h, l, c) => {
    expect(validBarPrices(o, h, l, c)).toBe(true);
  });

  it('rejects sub-ULP violations and unsupported representations', () => {
    expect(validBarPrices('100.000000000000000001', '100.000000000000000000', '100', '100')).toBe(
      false,
    );
    for (const token of ['1e1000', '1e-1000', '1'.repeat(129), 'Infinity', '1_0']) {
      expect(validBarPrices(token, token, token, token)).toBe(false);
    }
  });
});

it('makes the production diagnostic exit nonzero for a malformed sample', () => {
  const child = spawnSync(
    process.execPath,
    [
      '--import',
      'tsx',
      '--input-type=module',
      '-e',
      `
    const timestamp = new Date().toISOString();
    globalThis.fetch = async (input) => {
      const path = new URL(input).pathname;
      if (path === '/v2/account') return Response.json({status:'ACTIVE',currency:'USD',cash:'1',equity:'1',portfolio_value:'1',buying_power:'1',trading_blocked:false,account_blocked:false,transfers_blocked:false});
      if (path === '/v2/positions') return Response.json([]);
      if (path === '/v2/clock') return Response.json({timestamp,is_open:false,next_open:timestamp,next_close:timestamp});
      if (path.endsWith('/quotes/latest')) return Response.json({symbol:'SPY',quote:{bp:1,ap:2,bs:1,as:1,t:timestamp}});
      if (path.endsWith('/trades/latest')) return Response.json({symbol:'SPY',trade:{p:1,s:1,t:timestamp}});
      if (path === '/v2/stocks/bars') return Response.json({bars:{SPY:[{o:1,h:1,l:2,c:1,v:1,t:new URL(input).searchParams.get('start')}]},next_page_token:null,extra:'synthetic-secret'});
      throw new Error('Unexpected request');
    };
    await import('./src/verify-alpaca.ts');
  `,
    ],
    {
      env: {
        SystemRoot: process.env.SystemRoot,
        BROKERAGE_PROVIDER: 'ALPACA',
        MARKET_DATA_PROVIDER: 'ALPACA',
        ALPACA_API_KEY_ID: 'synthetic-key',
        ALPACA_API_SECRET_KEY: 'synthetic-secret',
      },
      encoding: 'utf8',
      timeout: 5_000,
    },
  );
  expect(child.status).toBe(1);
  expect(child.stderr).toContain('Alpaca request failed: invalid_response');
  expect(child.stdout).toBe('');
  expect(child.stderr).not.toMatch(/synthetic-(secret|key)/);
});
