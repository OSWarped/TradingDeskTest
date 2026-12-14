import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { defaultRunDeps, runBacktestCommand } from '../../src/app/backtest-run-command.js';
import {
  canonicalDecimalString,
  defaultFetchDeps,
  maxPagesPerSymbol,
  runFetchCommand,
} from '../../src/app/backtest-fetch-command.js';
import { serializeDataset, validateDataset } from '../../src/core/backtest/dataset.js';
import { runBacktest, serializeResult } from '../../src/core/backtest/backtest.js';
import { createStrategy } from '../../src/core/strategies/strategies.js';
import { Decimal } from '../../src/core/money/decimal.js';
import type {
  HistoricalBar,
  HistoricalBarsRequest,
  MarketDataReader,
} from '../../src/core/contracts/provider-readers.js';
import { AlpacaError } from '../../src/infrastructure/alpaca/transport.js';
import {
  centsToPrice,
  content,
  permissiveLimits,
  policy,
  prng,
  type BarSpec,
} from '../support/backtest-fixtures.js';

let directory: string;
let lines: string[];
const io = {
  write: (line: string) => {
    lines.push(line);
  },
};

beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), 'td-m05-'));
  lines = [];
});
afterEach(() => {
  rmSync(directory, { recursive: true, force: true });
});

function walk(seed: number, count: number, start: number): BarSpec[] {
  const random = prng(seed);
  let cents = start;
  return Array.from({ length: count }, () => {
    cents = Math.max(500, cents + Math.floor((random() - 0.48) * cents * 0.03));
    const spread = 1 + Math.floor(random() * cents * 0.015);
    return {
      o: centsToPrice(cents),
      h: centsToPrice(cents + spread),
      l: centsToPrice(cents - spread),
      c: centsToPrice(cents),
    };
  });
}

function fixtureFiles() {
  const data = content({ AGG: walk(1, 60, 10000), SPY: walk(2, 60, 30000) }, { holdoutAt: 40 });
  const datasetFile = join(directory, 'dataset.json');
  const policyFile = join(directory, 'policy.json');
  writeFileSync(datasetFile, serializeDataset(data, '2026-12-13T00:00:00Z'));
  writeFileSync(policyFile, JSON.stringify(permissiveLimits));
  return { data, datasetFile, policyFile, out: join(directory, 'results') };
}

const last = () => JSON.parse(lines[lines.length - 1] ?? '{}') as Record<string, unknown>;

describe('backtest:run', () => {
  it('writes result.json and report.md that match a direct run, and never prints paths', () => {
    const { data, datasetFile, policyFile, out } = fixtureFiles();
    const args = [
      '--dataset',
      datasetFile,
      '--policy',
      policyFile,
      '--strategy',
      'S-REBAL',
      '--out',
      out,
    ];
    expect(runBacktestCommand(args, io, defaultRunDeps('test-commit'))).toBe(0);
    const output = last();
    expect(output).toMatchObject({ strategy: 'S-REBAL', holdout: false, selfCheck: 'PASS' });
    const runId = String(output.runId);
    expect(readdirSync(join(out, runId)).sort()).toEqual(['report.md', 'result.json']);
    const expected = runBacktest({
      dataset: validateDataset(data),
      policy: policy(),
      strategy: createStrategy('S-REBAL'),
      benchmarkSymbol: 'SPY',
      initialCash: Decimal.parse('100000.00'),
      limitBandBps: Decimal.parse('50'),
      holdout: false,
      codeVersion: 'test-commit',
    });
    expect(readFileSync(join(out, runId, 'result.json'), 'utf8')).toBe(serializeResult(expected));
    expect(lines.join('\n')).not.toContain(directory);
    // The same run again refuses to replace the existing run directory.
    expect(runBacktestCommand(args, io, defaultRunDeps('test-commit'))).toBe(1);
    expect(last()).toEqual({ error: 'Backtest failed', category: 'file-exists' });
  });

  it('accepts parameters, a period and the holdout flag', () => {
    const { datasetFile, policyFile, out } = fixtureFiles();
    const base = ['--dataset', datasetFile, '--policy', policyFile, '--out', out];
    expect(
      runBacktestCommand(
        [
          ...base,
          '--strategy',
          'S-TREND',
          '--param',
          'smaDays=5',
          '--from',
          '2020-01-13',
          '--cash',
          '25000',
        ],
        io,
        defaultRunDeps('x'),
      ),
    ).toBe(0);
    expect(
      runBacktestCommand([...base, '--strategy', 'S-HOLD', '--holdout'], io, defaultRunDeps('x')),
    ).toBe(0);
    expect(last()).toMatchObject({ holdout: true });
  });

  it.each([
    [[]],
    [['--dataset', 'a', '--policy', 'b', '--strategy', 'S-HOLD']],
    [['--dataset', 'a', '--dataset', 'a', '--policy', 'b', '--strategy', 'S-HOLD', '--out', 'c']],
    [['--dataset', '--policy', 'b', '--strategy', 'S-HOLD', '--out', 'c']],
    [['--dataset', 'a', '--policy', 'b', '--strategy', 'S-HOLD', '--out', 'c', '--holdout', 'yes']],
    [
      [
        '--dataset',
        'a',
        '--policy',
        'b',
        '--strategy',
        'S-HOLD',
        '--out',
        'c',
        '--holdout',
        '--holdout',
      ],
    ],
    [
      [
        '--dataset',
        'a',
        '--policy',
        'b',
        '--strategy',
        'S-HOLD',
        '--out',
        'c',
        '--from',
        '2020-02-30',
      ],
    ],
    [
      [
        '--dataset',
        'a',
        '--policy',
        'b',
        '--strategy',
        'S-HOLD',
        '--out',
        'c',
        '--param',
        'novalue',
      ],
    ],
    [['--dataset', 'a', '--policy', 'b', '--strategy', 'S-HOLD', '--out', 'c', '--cash', '1e5']],
    [['--dataset', 'a', '--policy', 'b', '--strategy', 'S-HOLD', '--out', 'c', 'stray']],
  ])('refuses malformed arguments with exit code 2: %j', (args) => {
    expect(runBacktestCommand(args, io, defaultRunDeps('x'))).toBe(2);
    expect(lines[0]).toMatch(/^Usage: backtest:run/);
  });

  it('refuses a dataset whose hash was removed or left stale to move the holdout (M05R-04)', () => {
    const { datasetFile, policyFile, out } = fixtureFiles();
    const original = JSON.parse(readFileSync(datasetFile, 'utf8')) as Record<string, unknown>;
    const holdoutStart = String(original.holdoutStart);
    const end = String(original.end);
    const run = (file: string, extra: string[] = []) =>
      runBacktestCommand(
        ['--dataset', file, '--policy', policyFile, '--strategy', 'S-HOLD', '--out', out, ...extra],
        io,
        defaultRunDeps('x'),
      );
    // Moving the holdout to the last day would let a development run reach the original holdout.
    const unhashed = join(directory, 'unhashed.json');
    const unhashedDocument: Record<string, unknown> = { ...original, holdoutStart: end };
    delete unhashedDocument.contentHash;
    writeFileSync(unhashed, JSON.stringify(unhashedDocument));
    expect(run(unhashed, ['--to', holdoutStart])).toBe(1);
    expect(last()).toEqual({ error: 'Backtest failed', category: 'dataset-integrity' });
    const stale = join(directory, 'stale.json');
    writeFileSync(stale, JSON.stringify({ ...original, holdoutStart: end }));
    expect(run(stale, ['--to', holdoutStart])).toBe(1);
    expect(last()).toEqual({ error: 'Backtest failed', category: 'dataset-integrity' });
    // The untouched dataset still refuses the same range as a holdout breach.
    expect(run(datasetFile, ['--to', holdoutStart])).toBe(1);
    expect(last()).toEqual({ error: 'Backtest failed', category: 'run-holdout' });
    expect(readdirSync(directory).includes('results')).toBe(false);
    expect(lines.join('\n')).not.toContain(directory);
  });

  it('reports failures as a category without paths or values', () => {
    const { datasetFile, policyFile, out } = fixtureFiles();
    const run = (overrides: Record<string, string>) => {
      const flags = {
        '--dataset': datasetFile,
        '--policy': policyFile,
        '--strategy': 'S-HOLD',
        '--out': out,
        ...overrides,
      };
      return runBacktestCommand(Object.entries(flags).flat(), io, defaultRunDeps('x'));
    };
    const corrupt = join(directory, 'corrupt.json');
    writeFileSync(corrupt, readFileSync(datasetFile, 'utf8').replace('"c":"', '"c":"-'));
    expect(run({ '--dataset': corrupt })).toBe(1);
    expect(last()).toEqual({ error: 'Backtest failed', category: 'dataset-price' });
    const badPolicy = join(directory, 'bad-policy.json');
    writeFileSync(badPolicy, JSON.stringify({ ...permissiveLimits, maxPositionPct: '100' }));
    expect(run({ '--policy': badPolicy })).toBe(1);
    expect(last()).toEqual({ error: 'Backtest failed', category: 'policy' });
    expect(run({ '--strategy': 'S-NONE' })).toBe(1);
    expect(last()).toEqual({ error: 'Backtest failed', category: 'strategy-parameters' });
    expect(run({ '--dataset': join(directory, 'missing.json') })).toBe(1);
    expect(last()).toEqual({ error: 'Backtest failed', category: 'file-read' });
    expect(run({ '--out': 'C:\\TradingDesk\\Data\\results' })).toBe(1);
    expect(last()).toEqual({ error: 'Backtest failed', category: 'configuration' });
    expect(run({ '--to': '2020-12-31' })).toBe(1);
    expect(last()).toEqual({ error: 'Backtest failed', category: 'run-holdout' });
    expect(lines.join('\n')).not.toContain(directory);
  });
});

/** A fake bars reader serving fixed pages; it records every request. */
function fakeReader(
  pages: Readonly<Record<string, readonly (readonly Partial<HistoricalBar>[])[]>>,
  fail?: Error,
): MarketDataReader & { requests: HistoricalBarsRequest[] } {
  const requests: HistoricalBarsRequest[] = [];
  return {
    provider: 'alpaca',
    feed: 'iex',
    requests,
    getLatestQuote: () => Promise.reject(new Error('unused')),
    getLatestTrade: () => Promise.reject(new Error('unused')),
    getHistoricalBars(request) {
      requests.push(request);
      if (fail) return Promise.reject(fail);
      const list = pages[request.symbol] ?? [];
      const index = request.pageToken === undefined ? 0 : Number(request.pageToken);
      const bars = (list[index] ?? []).map((bar) => ({
        provider: 'alpaca',
        feed: 'iex',
        symbol: request.symbol,
        receivedAt: '2026-12-13T00:00:00Z',
        observedAt: '',
        open: '',
        high: '',
        low: '',
        close: '',
        volume: '',
        ...bar,
      }));
      return Promise.resolve({
        bars,
        nextPageToken: index + 1 < list.length ? String(index + 1) : null,
      });
    },
  };
}

const bar = (date: string, price: string): Partial<HistoricalBar> => ({
  observedAt: `${date}T05:00:00Z`,
  open: price,
  high: price,
  low: price,
  close: price,
  volume: '100',
});

describe('backtest:fetch', () => {
  const args = (out: string) => [
    '--out',
    out,
    '--symbols',
    'SPY,AGG',
    '--start',
    '2020-01-06',
    '--end',
    '2020-01-10',
    '--holdout-start',
    '2020-01-09',
  ];
  const deps = (reader: MarketDataReader) => ({
    ...defaultFetchDeps(reader),
    now: () => '2026-12-13T00:00:00Z',
  });

  it('reads adjusted daily IEX bars page by page and writes a content-addressed dataset', async () => {
    const reader = fakeReader({
      AGG: [
        [bar('2020-01-06', '1.05e2'), bar('2020-01-07', '105.10')],
        [bar('2020-01-08', '105.2'), bar('2020-01-09', '105'), bar('2020-01-10', '106')],
      ],
      SPY: [
        [
          bar('2020-01-06', '300'),
          bar('2020-01-07', '301'),
          bar('2020-01-08', '302'),
          bar('2020-01-09', '303'),
          bar('2020-01-10', '304'),
        ],
      ],
    });
    const out = join(directory, 'datasets');
    expect(await runFetchCommand(args(out), io, deps(reader))).toBe(0);
    const output = last();
    expect(output.bars).toEqual({ AGG: 5, SPY: 5 });
    expect(String(output.dataset)).toMatch(/^dataset-[0-9a-f]{16}\.json$/);
    expect(
      reader.requests.map((request) => [
        request.symbol,
        request.adjustment,
        request.timeframe,
        request.pageToken,
      ]),
    ).toEqual([
      ['AGG', 'all', '1Day', undefined],
      ['AGG', 'all', '1Day', '1'],
      ['SPY', 'all', '1Day', undefined],
    ]);
    expect(reader.requests[0]).toMatchObject({
      start: '2020-01-06T00:00:00Z',
      end: '2020-01-10T23:59:59Z',
      limit: 500,
    });
    const written = JSON.parse(readFileSync(join(out, String(output.dataset)), 'utf8')) as Record<
      string,
      unknown
    >;
    const validated = validateDataset(written);
    expect(validated.contentHash).toBe(output.contentHash);
    expect(validated.content.adjustment).toBe('all');
    expect(validated.series.get('AGG')?.[0]?.open.toString()).toBe('105');
    expect(validated.series.get('AGG')?.[1]?.open.toString()).toBe('105.1');
    expect(lines.join('\n')).not.toContain(directory);
    // The identical dataset again: the file exists and is not replaced.
    expect(await runFetchCommand(args(out), io, deps(reader))).toBe(1);
    expect(last()).toEqual({ error: 'Backtest fetch failed', category: 'file-exists' });
  });

  it('refuses invalid provider data, endless paging and provider errors by category', async () => {
    const out = join(directory, 'datasets');
    const inverted = fakeReader({
      AGG: [[{ ...bar('2020-01-06', '10'), low: '11' }]],
      SPY: [[bar('2020-01-06', '10')]],
    });
    expect(await runFetchCommand(args(out), io, deps(inverted))).toBe(1);
    expect(last()).toEqual({ error: 'Backtest fetch failed', category: 'dataset-price' });
    const endless = fakeReader({
      AGG: Array.from({ length: maxPagesPerSymbol + 1 }, () => [] as Partial<HistoricalBar>[]),
    });
    expect(await runFetchCommand(args(out), io, deps(endless))).toBe(1);
    expect(last()).toEqual({ error: 'Backtest fetch failed', category: 'dataset-size' });
    const failing = fakeReader({}, new AlpacaError('authentication', 401));
    expect(await runFetchCommand(args(out), io, deps(failing))).toBe(1);
    expect(last()).toEqual({ error: 'Backtest fetch failed', category: 'provider-authentication' });
    expect(readdirSync(directory)).toEqual([]);
  });

  it.each([
    [[]],
    [['--out', 'x', '--start', '2020-13-01']],
    [['--out', 'x', '--symbols', 'SPY,SPY']],
    [['--out', 'x', '--bogus', '1']],
  ])('refuses malformed arguments with exit code 2: %j', async (badArgs) => {
    expect(await runFetchCommand(badArgs, io, deps(fakeReader({})))).toBe(2);
    expect(lines[0]).toMatch(/^Usage: backtest:fetch/);
  });

  it('normalizes provider number tokens to canonical decimals', () => {
    expect(canonicalDecimalString('1.05e2', 12)).toBe('105');
    expect(canonicalDecimalString('105.10', 12)).toBe('105.1');
    expect(canonicalDecimalString('0.5', 12)).toBe('0.5');
    expect(canonicalDecimalString('2E-3', 12)).toBe('0.002');
    expect(canonicalDecimalString('1.0000000000005', 12)).toBe('1');
    expect(canonicalDecimalString('1.0000000000015', 12)).toBe('1.000000000002');
    expect(canonicalDecimalString('007', 0)).toBe('7');
    expect(canonicalDecimalString('-1', 12)).toBeNull();
    expect(canonicalDecimalString('abc', 12)).toBeNull();
  });
});
