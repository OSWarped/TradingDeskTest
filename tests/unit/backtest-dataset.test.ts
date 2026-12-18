import { describe, expect, it } from 'vitest';
import {
  contentHashOf,
  maxSymbols,
  serializeDataset,
  validateDataset,
  type DatasetContent,
  type StoredBar,
} from '../../src/core/backtest/dataset.js';
import { content, flat, stored } from '../support/backtest-fixtures.js';

type Mutable = { -readonly [K in keyof DatasetContent]: DatasetContent[K] } & Record<
  string,
  unknown
>;

function base(): Mutable {
  return structuredClone(
    content(
      {
        SPY: [flat('100'), flat('101'), flat('102'), flat('103')],
        AGG: [flat('50'), null, flat('51'), flat('52')],
      },
      { holdoutAt: 2 },
    ),
  ) as Mutable;
}

function refused(edit: (value: Mutable) => void, category: string) {
  const value = base();
  edit(value);
  expect(() => validateDataset(value)).toThrow(expect.objectContaining({ category }) as Error);
}

describe('dataset validation (M05 §3.1)', () => {
  it('loads a valid dataset with an aligned calendar and gaps', () => {
    const validated = validateDataset(base());
    expect(validated.calendar).toEqual(['2020-01-06', '2020-01-07', '2020-01-08', '2020-01-09']);
    expect(validated.sessionStart[0]).toBe('2020-01-06T05:00:00Z');
    expect(validated.holdoutIndex).toBe(2);
    expect(validated.series.get('AGG')?.[1]).toBeUndefined();
    expect(validated.series.get('SPY')?.[3]?.close.toString()).toBe('103');
    expect(validated.contentHash).toMatch(/^[0-9a-f]{64}$/);
  });

  it('identifies content by hash: stable across key order, sensitive to any value', () => {
    const value = base();
    const first = validateDataset(value).contentHash;
    const reordered = Object.fromEntries(Object.entries(value).reverse());
    expect(validateDataset(reordered).contentHash).toBe(first);
    const changed = base();
    (changed.bars as Record<string, StoredBar[]>).SPY = [
      { ...stored('2020-01-06', flat('100')), c: '100.01', h: '100.01' },
      ...(changed.bars.SPY ?? []).slice(1),
    ];
    expect(validateDataset(changed).contentHash).not.toBe(first);
  });

  it('round-trips through the serialized document and refuses a tampered hash', () => {
    const text = serializeDataset(base(), '2026-12-13T00:00:00Z');
    const parsed = JSON.parse(text) as Record<string, unknown>;
    expect(parsed.contentHash).toBe(contentHashOf(base()));
    expect(validateDataset(parsed).contentHash).toBe(parsed.contentHash);
    expect(serializeDataset(base(), '2026-12-13T00:00:00Z')).toBe(text);
    expect(() => validateDataset({ ...parsed, contentHash: '0'.repeat(64) })).toThrow(
      expect.objectContaining({ category: 'integrity' }) as Error,
    );
  });

  it('requires a content hash when loading a runnable dataset', () => {
    expect(() => validateDataset(base(), { requireHash: true })).toThrow(
      expect.objectContaining({ category: 'integrity' }) as Error,
    );
    const parsed = JSON.parse(serializeDataset(base())) as unknown;
    expect(validateDataset(parsed, { requireHash: true }).contentHash).toBe(contentHashOf(base()));
  });

  it.each([
    ['format', (v: Mutable) => (v.format = 'm05-dataset-v0' as never)],
    ['format', (v: Mutable) => (v.extra = true)],
    ['format', (v: Mutable) => (v.timeframe = '1Hour' as never)],
    ['format', (v: Mutable) => (v.adjustment = 'split' as never)],
    ['format', (v: Mutable) => ((v.bars as Record<string, unknown[]>).SPY = [])],
    ['format', (v: Mutable) => (((v.bars.SPY as unknown[])[0] as Record<string, unknown>).x = '1')],
    ['symbols', (v: Mutable) => (v.symbols = ['SPY', 'AGG'])],
    ['symbols', (v: Mutable) => (v.symbols = ['AGG'])],
    ['symbols', (v: Mutable) => (v.symbols = ['AGG', 'spy'])],
    ['range', (v: Mutable) => (v.holdoutStart = v.start)],
    ['range', (v: Mutable) => (v.end = '2020-01-08')],
    ['range', (v: Mutable) => (v.start = '2020-02-30')],
    [
      'timestamp',
      (v: Mutable) =>
        (((v.bars.SPY as unknown[])[0] as Record<string, unknown>).t = '2020-01-06T14:30:00Z'),
    ],
    [
      'timestamp',
      (v: Mutable) =>
        (((v.bars.AGG as unknown[])[0] as Record<string, unknown>).t = '2020-01-06T04:00:00Z'),
    ],
    ['order', (v: Mutable) => (v.bars.SPY as unknown[]).reverse()],
    ['duplicate', (v: Mutable) => ((v.bars.SPY as unknown[])[1] = (v.bars.SPY as unknown[])[0])],
    [
      'price',
      (v: Mutable) => (((v.bars.SPY as unknown[])[0] as Record<string, unknown>).l = '100.5'),
    ],
    ['price', (v: Mutable) => (((v.bars.SPY as unknown[])[0] as Record<string, unknown>).h = '99')],
    ['price', (v: Mutable) => (((v.bars.SPY as unknown[])[0] as Record<string, unknown>).o = '0')],
    [
      'price',
      (v: Mutable) => (((v.bars.SPY as unknown[])[0] as Record<string, unknown>).o = '1e2'),
    ],
    [
      'price',
      (v: Mutable) => (((v.bars.SPY as unknown[])[0] as Record<string, unknown>).o = '0100'),
    ],
    [
      'volume',
      (v: Mutable) => (((v.bars.SPY as unknown[])[0] as Record<string, unknown>).v = '-1'),
    ],
    [
      'volume',
      (v: Mutable) => (((v.bars.SPY as unknown[])[0] as Record<string, unknown>).v = '1.5'),
    ],
  ])('refuses the whole dataset with category %s', (category, edit) => {
    refused(edit, category);
  });

  it('refuses non-objects and oversized symbol series', () => {
    expect(() => validateDataset(null)).toThrow(
      expect.objectContaining({ category: 'format' }) as Error,
    );
    expect(() => validateDataset([])).toThrow(
      expect.objectContaining({ category: 'format' }) as Error,
    );
    const value = base();
    (value.bars as Record<string, unknown[]>).SPY = new Array(10_001).fill(
      stored('2020-01-06', flat('1')),
    );
    expect(() => validateDataset(value)).toThrow(
      expect.objectContaining({ category: 'size' }) as Error,
    );
  });
});

describe('dataset symbol limit (raised for M10)', () => {
  const symbolsOf = (count: number) =>
    Array.from({ length: count }, (_, index) => `S${String(index).padStart(3, '0')}`);
  const many = (count: number) =>
    content(
      Object.fromEntries(symbolsOf(count).map((symbol) => [symbol, [flat('10'), flat('11')]])),
    );

  it('accepts 60 symbols (50 universe members, the benchmark and headroom)', () => {
    expect(maxSymbols).toBe(60);
    expect(validateDataset(many(60)).content.symbols).toHaveLength(60);
  });

  it('refuses 61 symbols', () => {
    expect(() => validateDataset(many(61))).toThrow(
      expect.objectContaining({ category: 'symbols' }) as Error,
    );
  });
});
