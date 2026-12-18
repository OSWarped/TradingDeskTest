import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  defaultUniverseBuildDeps,
  maxPagesPerBatch,
  runUniverseBuildCommand,
} from '../../src/app/universe-build-command.js';
import {
  defaultFetchDeps,
  runFetchCommand,
  universeBenchmark,
} from '../../src/app/backtest-fetch-command.js';
import type {
  AssetReader,
  DailyBarsBatchRequest,
  EquityAsset,
  HistoricalBar,
  HistoricalBarsRequest,
  MarketDataBatchReader,
  MarketDataReader,
} from '../../src/core/contracts/provider-readers.js';
import { universeRule, validateUniverse } from '../../src/core/universe/universe.js';
import { AlpacaError } from '../../src/infrastructure/alpaca/transport.js';
import { weekdays } from '../support/backtest-fixtures.js';

let directory: string;
let lines: string[];
const io = {
  write: (line: string) => {
    lines.push(line);
  },
};
const last = () => JSON.parse(lines.at(-1) ?? '{}') as Record<string, unknown>;

beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), 'td-m10-'));
  lines = [];
});
afterEach(() => {
  rmSync(directory, { recursive: true, force: true });
});

const sessions = weekdays(200, '2020-05-01')
  .filter((date) => date <= '2020-10-23')
  .slice(-80);
const bar = (symbol: string, date: string, close: string, volume: string): HistoricalBar => ({
  provider: 'alpaca',
  feed: 'iex',
  symbol,
  observedAt: `${date}T04:00:00Z`,
  receivedAt: '2026-12-18T16:00:00Z',
  open: close,
  high: close,
  low: close,
  close,
  volume,
});

const equity = (
  symbol: string,
  exchange: 'NYSE' | 'NASDAQ',
  name = `${symbol} Inc.`,
): EquityAsset => ({
  symbol,
  name,
  exchange,
  tradable: true,
});

/**
 * 120 NYSE/NASDAQ candidates. C000–C059 have full history with dollar volume
 * rising with the index; C060–C119 have none. Also an ETF (never fetched).
 */
function market() {
  const assets: Record<'NYSE' | 'NASDAQ', EquityAsset[]> = { NYSE: [], NASDAQ: [] };
  const bars = new Map<string, HistoricalBar[]>();
  bars.set(
    'SPY',
    sessions.map((date) => bar('SPY', date, '300', '1000')),
  );
  for (let index = 0; index < 120; index++) {
    const symbol = `C${String(index).padStart(3, '0')}`;
    assets[index % 2 === 0 ? 'NYSE' : 'NASDAQ'].push(
      equity(symbol, index % 2 === 0 ? 'NYSE' : 'NASDAQ'),
    );
    if (index < 60)
      bars.set(
        symbol,
        sessions.map((date) => bar(symbol, date, '20', String(1000 + index))),
      );
  }
  assets.NYSE.push(equity('FUND', 'NYSE', 'Example S&P 500 ETF Trust'));
  return { assets, bars };
}

function fakeAssets(assets: Record<'NYSE' | 'NASDAQ', EquityAsset[]>) {
  const calls: string[] = [];
  const reader: AssetReader = {
    provider: 'alpaca',
    listActiveEquities: (exchange) => {
      calls.push(exchange);
      return Promise.resolve(assets[exchange]);
    },
  };
  return { reader, calls };
}

function fakeBatch(
  bars: ReadonlyMap<string, readonly HistoricalBar[]>,
  options: { pages?: number; fail?: Error; endless?: boolean; reorder?: boolean } = {},
) {
  const requests: DailyBarsBatchRequest[] = [];
  const reader: MarketDataBatchReader = {
    provider: 'alpaca',
    feed: 'iex',
    getDailyBarsBatch: (request) => {
      requests.push(request);
      if (options.fail) return Promise.reject(options.fail);
      if (options.endless) return Promise.resolve({ bars: {}, nextPageToken: 'more' });
      const start = request.start.slice(0, 10);
      const end = request.end.slice(0, 10);
      const pages = options.pages ?? 1;
      const page = request.pageToken === undefined ? 0 : Number(request.pageToken);
      const result: Record<string, HistoricalBar[]> = {};
      for (const symbol of request.symbols) {
        const list = (bars.get(symbol) ?? []).filter((value) => {
          const date = value.observedAt.slice(0, 10);
          return date >= start && date <= end;
        });
        // Split each symbol's bars across pages, in date order.
        const size = Math.ceil(list.length / pages);
        let slice = list.slice(page * size, (page + 1) * size);
        if (options.reorder && page === 1) slice = list.slice(0, size);
        if (slice.length) result[symbol] = slice;
      }
      return Promise.resolve({
        bars: result,
        nextPageToken: page + 1 < pages ? String(page + 1) : null,
      });
    },
  };
  return { reader, requests };
}

const deps = (assets: AssetReader, batch: MarketDataBatchReader) => ({
  ...defaultUniverseBuildDeps(assets, batch),
  now: () => '2026-12-18T16:00:00Z',
});

describe('universe:build (M10 P1)', () => {
  it('lists both exchanges, screens 60 raw sessions in batches of 100 and writes a hashed file', async () => {
    const { assets, bars } = market();
    const assetReader = fakeAssets(assets);
    const batch = fakeBatch(bars, { pages: 2 });
    const out = join(directory, 'universes');
    expect(
      await runUniverseBuildCommand(['--out', out], io, deps(assetReader.reader, batch.reader)),
    ).toBe(0);
    expect(assetReader.calls).toEqual(['NASDAQ', 'NYSE']);

    // First the calendar, then the candidates (never the ETF) in two batches.
    const [calendar, ...screens] = batch.requests.filter(
      (request) => request.pageToken === undefined,
    );
    expect(calendar).toMatchObject({
      symbols: ['SPY'],
      adjustment: 'raw',
      end: '2020-10-23T23:59:59Z',
    });
    expect(screens.map((request) => request.symbols.length)).toEqual([100, 20]);
    expect(screens.flatMap((request) => request.symbols)).not.toContain('FUND');
    for (const request of screens) {
      expect(request.start).toBe(`${sessions.at(-60) ?? ''}T00:00:00Z`);
      expect(request).toMatchObject({ limit: 10_000, adjustment: 'raw' });
    }

    const output = last();
    expect(String(output.universe)).toMatch(/^universe-[0-9a-f]{16}\.json$/);
    const members = output.members as string[];
    expect(members).toHaveLength(universeRule.size);
    expect(members[0]).toBe('C059');
    expect(members.at(-1)).toBe('C010');
    expect(output.counts).toMatchObject({
      assets: 121,
      excludedByName: { fund: 1, depositary: 0, nonCommon: 0 },
      insufficientHistory: 60,
      eligible: 60,
    });
    expect(lines.join('\n')).not.toContain(directory);

    const document = JSON.parse(readFileSync(join(out, String(output.universe)), 'utf8')) as Record<
      string,
      unknown
    >;
    expect(validateUniverse(document).contentHash).toBe(output.contentHash);
    expect(document.fetchedAt).toBe('2026-12-18T16:00:00Z');

    // Same inputs, same content: a rerun refuses to overwrite the file.
    expect(
      await runUniverseBuildCommand(
        ['--out', out],
        io,
        deps(assetReader.reader, fakeBatch(bars).reader),
      ),
    ).toBe(1);
    expect(last()).toEqual({ error: 'Universe build failed', category: 'file-exists' });
  });

  it('prints usage for missing or unknown options', async () => {
    const { assets, bars } = market();
    for (const args of [[], ['--out'], ['--out', directory, '--size', '20']]) {
      lines = [];
      expect(
        await runUniverseBuildCommand(
          args,
          io,
          deps(fakeAssets(assets).reader, fakeBatch(bars).reader),
        ),
      ).toBe(2);
      expect(lines).toEqual(['Usage: universe:build --out <dir>']);
    }
  });

  it('reports provider failures, endless paging and out-of-order pages by category', async () => {
    const { assets, bars } = market();
    const out = join(directory, 'u');
    const run = (batch: MarketDataBatchReader) =>
      runUniverseBuildCommand(['--out', out], io, deps(fakeAssets(assets).reader, batch));

    expect(await run(fakeBatch(bars, { fail: new AlpacaError('rate_limit', 429) }).reader)).toBe(1);
    expect(last()).toEqual({ error: 'Universe build failed', category: 'provider-rate_limit' });

    const endless = fakeBatch(bars, { endless: true });
    expect(await run(endless.reader)).toBe(1);
    expect(last()).toEqual({ error: 'Universe build failed', category: 'universe-size' });
    expect(endless.requests).toHaveLength(maxPagesPerBatch);

    expect(await run(fakeBatch(bars, { pages: 2, reorder: true }).reader)).toBe(1);
    expect(last()).toEqual({ error: 'Universe build failed', category: 'universe-input' });
  });

  it('refuses bars that are not session-stamped and a calendar without the selection date', async () => {
    const { assets, bars } = market();
    const out = join(directory, 'u');
    const shifted = new Map(bars);
    shifted.set(
      'C000',
      (bars.get('C000') ?? []).map((value) => ({
        ...value,
        observedAt: value.observedAt.replace('T04', 'T14'),
      })),
    );
    expect(
      await runUniverseBuildCommand(
        ['--out', out],
        io,
        deps(fakeAssets(assets).reader, fakeBatch(shifted).reader),
      ),
    ).toBe(1);
    expect(last()).toEqual({ error: 'Universe build failed', category: 'universe-input' });

    const noSelection = new Map(bars);
    noSelection.set(
      'SPY',
      (bars.get('SPY') ?? []).filter((value) => !value.observedAt.startsWith('2020-10-23')),
    );
    expect(
      await runUniverseBuildCommand(
        ['--out', out],
        io,
        deps(fakeAssets(assets).reader, fakeBatch(noSelection).reader),
      ),
    ).toBe(1);
    expect(last()).toEqual({ error: 'Universe build failed', category: 'universe-calendar' });
  });

  it('refuses an output path inside the operational data roots before any provider call', async () => {
    const { assets, bars } = market();
    const assetReader = fakeAssets(assets);
    expect(
      await runUniverseBuildCommand(
        ['--out', 'C:\\TradingDesk\\Data\\universes'],
        io,
        deps(assetReader.reader, fakeBatch(bars).reader),
      ),
    ).toBe(1);
    expect(last()).toEqual({ error: 'Universe build failed', category: 'configuration' });
    expect(assetReader.calls).toEqual([]);
  });
});

describe('backtest:fetch --universe (M10 P1)', () => {
  async function buildUniverse(): Promise<string> {
    const { assets, bars } = market();
    const out = join(directory, 'universes');
    await runUniverseBuildCommand(
      ['--out', out],
      io,
      deps(fakeAssets(assets).reader, fakeBatch(bars).reader),
    );
    return join(out, String(last().universe));
  }

  function recordingReader() {
    const requests: HistoricalBarsRequest[] = [];
    const reader: MarketDataReader = {
      provider: 'alpaca',
      feed: 'iex',
      getLatestQuote: () => Promise.resolve(null),
      getLatestTrade: () => Promise.resolve(null),
      getHistoricalBars: (request) => {
        requests.push(request);
        return Promise.resolve({
          bars: weekdays(5, '2021-01-04').map((date) => ({
            ...bar(request.symbol, date, '10', '100'),
            observedAt: `${date}T05:00:00Z`,
          })),
          nextPageToken: null,
        });
      },
    };
    return { reader, requests };
  }

  const fetchArgs = (universe: string) => [
    '--out',
    join(directory, 'datasets'),
    '--universe',
    universe,
    '--start',
    '2021-01-04',
    '--end',
    '2021-01-08',
    '--holdout-start',
    '2021-01-07',
  ];

  it('fetches the 50 members plus the benchmark from a hash-checked universe file', async () => {
    const universe = await buildUniverse();
    const expected = validateUniverse(JSON.parse(readFileSync(universe, 'utf8')));
    const fetch = recordingReader();
    lines = [];
    expect(
      await runFetchCommand(fetchArgs(universe), io, {
        ...defaultFetchDeps(fetch.reader),
        now: () => '2026-12-18T16:00:00Z',
      }),
    ).toBe(0);
    const symbols = fetch.requests.map((request) => request.symbol);
    expect(symbols).toEqual([...expected.symbols, universeBenchmark].sort());
    expect(symbols).toHaveLength(51);
    expect(Object.keys(last().bars as object)).toHaveLength(51);
    expect(last().universeContentHash).toBe(expected.contentHash);
  });

  it('refuses a tampered universe file and --universe with --symbols', async () => {
    const universe = await buildUniverse();
    const document = JSON.parse(readFileSync(universe, 'utf8')) as {
      members: { symbol: string }[];
    };
    document.members[0] = { ...document.members[0], symbol: 'ZZZZ' };
    const tampered = join(directory, 'tampered.json');
    writeFileSync(tampered, JSON.stringify(document));
    const fetch = recordingReader();
    lines = [];
    expect(await runFetchCommand(fetchArgs(tampered), io, defaultFetchDeps(fetch.reader))).toBe(1);
    expect(last()).toEqual({ error: 'Backtest fetch failed', category: 'universe-hash' });
    expect(fetch.requests).toEqual([]);

    lines = [];
    expect(
      await runFetchCommand(
        [...fetchArgs(universe), '--symbols', 'SPY'],
        io,
        defaultFetchDeps(fetch.reader),
      ),
    ).toBe(2);
    expect(fetch.requests).toEqual([]);
  });
});
