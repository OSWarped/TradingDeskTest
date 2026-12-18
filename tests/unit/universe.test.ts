import { describe, expect, it } from 'vitest';
import type { EquityAsset } from '../../src/core/contracts/provider-readers.js';
import {
  isScreenCandidate,
  issuerKey,
  nameExclusions,
  screenWindow,
  selectUniverse,
  serializeUniverse,
  universeHash,
  universeRule,
  UniverseError,
  validateUniverse,
  type ScreenBar,
  type ScreenInput,
} from '../../src/core/universe/universe.js';
import { weekdays } from '../support/backtest-fixtures.js';

// 70 weekday sessions ending on the selection date 2020-10-23 (a Friday).
function sessionsEndingAt(end: string, count: number): string[] {
  const all = weekdays(count * 2, '2020-06-01').filter((date) => date <= end);
  return all.slice(-count);
}
const calendar = sessionsEndingAt(universeRule.selectionDate, 70);
const window = calendar.slice(-60);

const asset = (
  symbol: string,
  name = `${symbol} Inc. Common Stock`,
  tradable = true,
): EquityAsset => ({
  symbol,
  name,
  exchange: 'NYSE',
  tradable,
});

/** 60 window bars at `close` with `volume`, optionally dropping some dates. */
function bars(close: string, volume: string, drop = 0): ScreenBar[] {
  return window.slice(drop).map((date) => ({ date, close, volume }));
}

/** Symbols S000…S0nn, each with a distinct dollar volume (higher index, higher volume). */
function population(count: number) {
  const assets: EquityAsset[] = [];
  const map = new Map<string, ScreenBar[]>();
  for (let index = 0; index < count; index++) {
    const symbol = `S${String(index).padStart(3, '0')}`;
    assets.push(asset(symbol));
    map.set(symbol, bars('10', String(1000 + index)));
  }
  return { assets, map };
}

function input(assets: readonly EquityAsset[], map: ReadonlyMap<string, ScreenBar[]>): ScreenInput {
  return { provider: 'fixture', feed: 'iex', assets, calendar, bars: map };
}

describe('universe rule U1', () => {
  it('ranks the top 50 by average dollar volume and records why others were left out', () => {
    const { assets, map } = population(55);
    assets.push(asset('ETFX', 'SPDR Something ETF Trust'));
    assets.push(asset('ADRX', 'Example Holdings American Depositary Shares'));
    assets.push(asset('WRTX', 'Example Corp Warrants'));
    assets.push(asset('HALT', 'Halted Corp', false));
    assets.push(asset('NEWX'));
    map.set('NEWX', bars('10', '999999', 7)); // 53 of 60 sessions
    assets.push(asset('PENY'));
    map.set('PENY', bars('4.99', '99999999'));
    assets.push(asset('BIGG'));
    map.set('BIGG', bars('5', '1000000'));
    for (const symbol of ['ETFX', 'ADRX', 'WRTX', 'HALT']) map.set(symbol, bars('100', '9999999'));
    assets.sort((a, b) => (a.symbol < b.symbol ? -1 : 1));

    const content = selectUniverse(input(assets, map));
    expect(content.members).toHaveLength(50);
    expect(content.members[0]).toEqual({
      rank: 1,
      symbol: 'BIGG',
      name: 'BIGG Inc. Common Stock',
      exchange: 'NYSE',
      close: '5',
      averageDollarVolume: '5000000.00',
      barsInWindow: 60,
    });
    // Next highest: S054 (10 × 1054), then down to S006; S000–S005 miss the cut.
    expect(content.members[1]?.symbol).toBe('S054');
    expect(content.members[1]?.averageDollarVolume).toBe('10540.00');
    expect(content.members.at(-1)?.symbol).toBe('S006');
    expect(content.counts).toEqual({
      assets: 62,
      notTradable: 1,
      excludedByName: { fund: 1, depositary: 1, nonCommon: 1 },
      insufficientHistory: 1,
      belowMinClose: 1,
      eligible: 56,
      excludedBySymbol: 0,
      duplicateShareClass: 0,
    });
    expect(content.window).toEqual({ start: window[0], end: '2020-10-23', sessions: 60 });
    expect(content.rule.size).toBe(50);
    expect(content.limitation).toMatch(/survivorship/);
  });

  it('averages over the bars present and breaks equal volumes by symbol', () => {
    const { assets, map } = population(50);
    assets.push(asset('AAAA'), asset('ZZZZ'));
    // 54 bars (minimum) at a high price: average uses 54, not 60.
    map.set('AAAA', [
      ...window.slice(6, 59).map((date) => ({ date, close: '20', volume: '1000' })),
      { date: '2020-10-23', close: '20', volume: '7000' },
    ]);
    map.set('ZZZZ', bars('20', '1000'));
    const content = selectUniverse(input(assets, map));
    expect(content.members[0]).toMatchObject({
      symbol: 'AAAA',
      barsInWindow: 54,
      averageDollarVolume: '22222.22',
    });
    expect(content.members[1]).toMatchObject({ symbol: 'ZZZZ', averageDollarVolume: '20000.00' });

    const tie = population(50);
    tie.assets.push(asset('BETA'), asset('ALFA'));
    tie.map.set('BETA', bars('50', '1000'));
    tie.map.set('ALFA', bars('50', '1000'));
    const ranked = selectUniverse(input(tie.assets, tie.map)).members.map(
      (member) => member.symbol,
    );
    expect(ranked.slice(0, 2)).toEqual(['ALFA', 'BETA']);
  });

  it('requires a bar on the selection date and ignores bars outside the window', () => {
    const { assets, map } = population(50);
    assets.push(asset('LATE'));
    map.set('LATE', [
      { date: calendar[0] ?? '', close: '10', volume: '999999999' },
      ...window.slice(0, 59).map((date) => ({ date, close: '10', volume: '999999' })),
    ]);
    const content = selectUniverse(input(assets, map));
    expect(content.members.map((member) => member.symbol)).not.toContain('LATE');
    expect(content.counts.insufficientHistory).toBe(1);
  });

  it('excludes the listed foreign issuers by symbol, whatever their name says', () => {
    const { assets, map } = population(51);
    assets.push(asset('TSM', 'Taiwan Semiconductor Manufacturing Company Ltd.'));
    map.set('TSM', bars('100', '9999999'));
    expect(universeRule.excludedSymbols).toEqual(['TSM']);
    expect(isScreenCandidate(asset('TSM', 'Taiwan Semiconductor Manufacturing Company Ltd.'))).toBe(
      false,
    );
    const content = selectUniverse(input(assets, map));
    expect(content.members.map((member) => member.symbol)).not.toContain('TSM');
    expect(content.counts.excludedBySymbol).toBe(1);
    expect(content.counts.eligible).toBe(51);
    expect(content.rule.excludedSymbols).toEqual(['TSM']);
  });

  it('keeps only the most-traded share class of an issuer and fills the list from below', () => {
    const { assets, map } = population(51);
    assets.push(
      asset('GOOGL', 'Alphabet Inc. Class A Common Stock'),
      asset('GOOG', 'Alphabet Inc. Class C Capital Stock'),
    );
    map.set('GOOGL', bars('1500', '90000'));
    map.set('GOOG', bars('1500', '60000'));
    const content = selectUniverse(input(assets, map));
    const symbols = content.members.map((member) => member.symbol);
    expect(symbols[0]).toBe('GOOGL');
    expect(symbols).not.toContain('GOOG');
    // 51 fixtures + GOOGL = 52 distinct; S000 and S001 miss the cut. Without the merge GOOG would push S002 out too.
    expect(symbols.at(-1)).toBe('S002');
    expect(content.counts.duplicateShareClass).toBe(1);
    expect(content.counts.eligible).toBe(52);
    expect(content.rule.oneShareClassPerIssuer).toBe(true);
  });

  it('refuses a list that falls short after share classes are merged', () => {
    // 48 + 2 = 50 eligible listings, but only 49 distinct issuers.
    const { assets, map } = population(48);
    assets.push(
      asset('FOXA', 'Fox Corporation Class A Common Stock'),
      asset('FOX', 'Fox Corporation Class B Common Stock'),
    );
    map.set('FOXA', bars('30', '1000'));
    map.set('FOX', bars('30', '1000'));
    expect(() => selectUniverse(input(assets, map))).toThrow(
      expect.objectContaining({ category: 'size' }) as Error,
    );
  });

  it.each([
    ['Alphabet Inc. Class A Common Stock', 'alphabetinc'],
    ['Alphabet Inc. Class C Capital Stock', 'alphabetinc'],
    ['BERKSHIRE HATHAWAY Class B', 'berkshirehathaway'],
    ['Apple Inc. Common Stock', 'appleinc'],
    ['Visa Inc.', 'visainc'],
    ['Lowe' + "'" + 's Companies Inc.', 'lowescompaniesinc'],
  ])('derives the issuer of %s as %s', (name, key) => {
    expect(issuerKey(name)).toBe(key);
  });

  it('never merges listings whose issuer part is empty', () => {
    expect(issuerKey('Class A Shares')).toBe('');
    const { assets, map } = population(50);
    assets.push(asset('NONA', 'Class A Shares'), asset('NONB', 'Class B Shares'));
    map.set('NONA', bars('100', '9999999'));
    map.set('NONB', bars('100', '9999998'));
    const content = selectUniverse(input(assets, map));
    expect(content.members.slice(0, 2).map((m) => m.symbol)).toEqual(['NONA', 'NONB']);
    expect(content.counts.duplicateShareClass).toBe(0);
    expect(() =>
      validateUniverse(JSON.parse(serializeUniverse(content)) as Record<string, unknown>),
    ).not.toThrow();
  });

  it('refuses a symbol listed on both exchanges', () => {
    const { assets, map } = population(50);
    const nasdaq: EquityAsset = { ...asset('S000'), exchange: 'NASDAQ' };
    expect(() => selectUniverse(input([...assets, nasdaq], map))).toThrow(
      expect.objectContaining({ category: 'input' }) as Error,
    );
  });

  it('does not merge different issuers that share words', () => {
    expect(issuerKey('Bank of America Corporation')).not.toBe(issuerKey('America Movil'));
    expect(issuerKey('Meta Platforms, Inc. Class A Common Stock')).not.toBe(
      issuerKey('Meta Materials Inc. Common Stock'),
    );
  });

  it('refuses a short list rather than returning fewer than 50 members', () => {
    const { assets, map } = population(49);
    expect(() => selectUniverse(input(assets, map))).toThrow(
      expect.objectContaining({ category: 'size' }) as Error,
    );
  });

  it.each([
    [
      'duplicate asset',
      () => {
        const { assets, map } = population(50);
        return input([...assets, asset('S000')], map);
      },
    ],
    [
      'invalid symbol',
      () => {
        const { assets, map } = population(50);
        return input([...assets, asset('bad')], map);
      },
    ],
    [
      'duplicate bar date',
      () => {
        const { assets, map } = population(50);
        map.set('S000', [...bars('10', '1'), { date: '2020-10-23', close: '10', volume: '1' }]);
        return input(assets, map);
      },
    ],
    [
      'non-canonical close',
      () => {
        const { assets, map } = population(50);
        map.set('S000', bars('1e1', '1'));
        return input(assets, map);
      },
    ],
  ])('refuses invalid input: %s', (_name, build) => {
    expect(() => selectUniverse(build())).toThrow(
      expect.objectContaining({ category: 'input' }) as Error,
    );
  });

  it('refuses a calendar without the selection date, too short, or out of order', () => {
    expect(() => screenWindow(calendar.filter((date) => date !== '2020-10-23'))).toThrow(
      UniverseError,
    );
    expect(() => screenWindow(calendar.slice(-59))).toThrow(UniverseError);
    expect(() => screenWindow([...calendar].reverse())).toThrow(UniverseError);
    expect(screenWindow(calendar)).toEqual(window);
  });

  it.each([
    ['SPDR S&P 500 ETF Trust', 'fund'],
    ['ProShares UltraPro QQQ', 'fund'],
    ['Direxion Daily Semiconductor Bull 3X Shares', 'fund'],
    ['Taiwan Semiconductor Manufacturing Company Ltd. ADR', 'depositary'],
    ['Alibaba Group Holding Limited American Depositary Shares', 'depositary'],
    ['Example Acquisition Corp Class A', 'nonCommon'],
    ['Example Corp 6.5% Notes due 2030', 'nonCommon'],
    ['Example Corp Series A Preferred Stock', 'nonCommon'],
    ['Example Corp Units', 'nonCommon'],
  ])('excludes %s as %s', (name, category) => {
    expect(nameExclusions[category as keyof typeof nameExclusions].test(name)).toBe(true);
    expect(isScreenCandidate(asset('XMPL', name))).toBe(false);
  });

  it.each([
    'Apple Inc. Common Stock',
    'United Rentals, Inc. Common Stock',
    'Chevron Corporation Common Stock',
    'Trustmark Corporation Common Stock',
  ])('keeps ordinary company names: %s', (name) => {
    expect(isScreenCandidate(asset('XMPL', name))).toBe(true);
  });
});

describe('universe document', () => {
  const { assets, map } = population(52);
  const content = selectUniverse(input(assets, map));

  it('serializes deterministically with a content hash that excludes the fetch time', () => {
    const first = serializeUniverse(content, '2026-12-18T16:00:00Z');
    const second = serializeUniverse(content, '2026-12-19T16:00:00Z');
    expect(first).not.toBe(second);
    const a = validateUniverse(JSON.parse(first));
    const b = validateUniverse(JSON.parse(second));
    expect(a.contentHash).toBe(universeHash(content));
    expect(b.contentHash).toBe(a.contentHash);
    expect(a.symbols).toHaveLength(50);
    expect([...a.symbols]).toEqual([...a.symbols].sort());
  });

  const tamper = (change: (document: Record<string, unknown>) => void) => {
    const document = JSON.parse(serializeUniverse(content)) as Record<string, unknown>;
    change(document);
    return () => validateUniverse(document);
  };

  it.each([
    [
      'a changed member',
      (d: Record<string, unknown>) => {
        const members = d.members as Record<string, unknown>[];
        members[0] = { ...members[0], symbol: 'ZZZZ' };
      },
      'hash',
    ],
    [
      'a changed count',
      (d: Record<string, unknown>) => {
        // Still adds up, so only the hash can catch it.
        const counts = d.counts as { assets: number; notTradable: number };
        counts.assets += 1;
        counts.notTradable += 1;
      },
      'hash',
    ],
    [
      'a missing hash',
      (d: Record<string, unknown>) => {
        delete d.contentHash;
      },
      'hash',
    ],
    [
      'another rule',
      (d: Record<string, unknown>) => {
        (d.rule as Record<string, unknown>).size = 20;
      },
      'format',
    ],
    [
      'another format',
      (d: Record<string, unknown>) => {
        d.format = 'm10-universe-v2';
      },
      'format',
    ],
    [
      'a dropped member',
      (d: Record<string, unknown>) => {
        (d.members as unknown[]).pop();
      },
      'members',
    ],
    [
      'a duplicated member',
      (d: Record<string, unknown>) => {
        const members = d.members as Record<string, unknown>[];
        members[1] = { ...members[0], rank: 2 };
      },
      'members',
    ],
    [
      'a misnumbered rank',
      (d: Record<string, unknown>) => {
        const members = d.members as Record<string, unknown>[];
        members[3] = { ...members[3], rank: 9 };
      },
      'members',
    ],
  ])('refuses %s', (_name, change, category) => {
    expect(tamper(change)).toThrow(expect.objectContaining({ category }) as Error);
  });

  /** Tamper, then recompute the hash, as someone editing the file on purpose would. */
  const rehashed = (change: (document: Record<string, unknown>) => void) => {
    const document = JSON.parse(serializeUniverse(content)) as Record<string, unknown>;
    change(document);
    delete document.contentHash;
    delete document.fetchedAt;
    return () => validateUniverse({ ...document, contentHash: universeHash(document as never) });
  };
  const member = (d: Record<string, unknown>, index: number) =>
    (d.members as Record<string, unknown>[])[index] ?? {};

  it.each([
    ['an extra top-level field', (d: Record<string, unknown>) => (d.note = 'x'), 'format'],
    ['a missing rule', (d: Record<string, unknown>) => delete d.rule, 'format'],
    ['another limitation text', (d: Record<string, unknown>) => (d.limitation = 'none'), 'format'],
    [
      'another window end',
      (d: Record<string, unknown>) => {
        (d.window as Record<string, unknown>).end = '2020-10-22';
      },
      'format',
    ],
    ['adjusted bars', (d: Record<string, unknown>) => (d.adjustment = 'all'), 'format'],
    ['an extra member field', (d: Record<string, unknown>) => (member(d, 0).note = 'x'), 'members'],
    [
      'an excluded symbol',
      (d: Record<string, unknown>) => (member(d, 0).symbol = 'TSM'),
      'members',
    ],
    [
      'a fund name',
      (d: Record<string, unknown>) => (member(d, 0).name = 'Example ETF Trust'),
      'members',
    ],
    [
      'a control character in a name',
      (d: Record<string, unknown>) => (member(d, 0).name = 'A\u0007'),
      'members',
    ],
    [
      'another exchange',
      (d: Record<string, unknown>) => (member(d, 0).exchange = 'ARCA'),
      'members',
    ],
    [
      'a close under the floor',
      (d: Record<string, unknown>) => (member(d, 0).close = '4.99'),
      'members',
    ],
    ['too few bars', (d: Record<string, unknown>) => (member(d, 0).barsInWindow = 53), 'members'],
    [
      'a malformed volume',
      (d: Record<string, unknown>) => (member(d, 0).averageDollarVolume = '1e9'),
      'members',
    ],
    [
      'volumes out of order',
      (d: Record<string, unknown>) => (member(d, 49).averageDollarVolume = '99999999.00'),
      'members',
    ],
    [
      'two share classes of one issuer',
      (d: Record<string, unknown>) => {
        member(d, 0).name = 'Alphabet Inc. Class A Common Stock';
        member(d, 1).name = 'Alphabet Inc. Class C Capital Stock';
      },
      'members',
    ],
    [
      'equal volumes out of symbol order',
      (d: Record<string, unknown>) => {
        member(d, 1).averageDollarVolume = member(d, 0).averageDollarVolume;
      },
      'members',
    ],
    ['too many bars', (d: Record<string, unknown>) => (member(d, 0).barsInWindow = 61), 'members'],
    [
      'another window length',
      (d: Record<string, unknown>) => ((d.window as Record<string, unknown>).sessions = 59),
      'format',
    ],
    [
      'an extra window field',
      (d: Record<string, unknown>) => ((d.window as Record<string, unknown>).note = 'x'),
      'format',
    ],
    [
      'a window that starts after it ends',
      (d: Record<string, unknown>) => ((d.window as Record<string, unknown>).start = '2020-10-24'),
      'format',
    ],
    [
      'a malformed provider',
      (d: Record<string, unknown>) => (d.provider = 'Bad Provider'),
      'format',
    ],
    ['a malformed feed', (d: Record<string, unknown>) => (d.feed = ''), 'format'],
    [
      'an extra count',
      (d: Record<string, unknown>) => ((d.counts as Record<string, unknown>).other = 0),
      'format',
    ],
    [
      'counts that do not add up',
      (d: Record<string, unknown>) => ((d.counts as Record<string, unknown>).assets = 1),
      'format',
    ],
    [
      'a negative count',
      (d: Record<string, unknown>) => {
        const counts = d.counts as Record<string, unknown>;
        counts.notTradable = -1;
        counts.eligible = (counts.eligible as number) + 1;
      },
      'format',
    ],
    [
      'fewer eligible than the list size',
      (d: Record<string, unknown>) => {
        const counts = d.counts as Record<string, unknown>;
        counts.belowMinClose = (counts.belowMinClose as number) + (counts.eligible as number) - 49;
        counts.eligible = 49;
      },
      'format',
    ],
  ])('refuses a rehashed document with %s', (_name, change, category) => {
    expect(rehashed(change)).toThrow(expect.objectContaining({ category }) as Error);
  });

  it('accepts a plausible rehashed edit: the hash is an integrity check, not a signature', () => {
    expect(rehashed((d) => (member(d, 0).symbol = 'GME'))).not.toThrow();
  });

  it('refuses a fetch time that is not a UTC ISO-8601 instant', () => {
    const document = JSON.parse(serializeUniverse(content, '2026-12-18T00:00:00Z')) as Record<
      string,
      unknown
    >;
    expect(() => validateUniverse(document)).not.toThrow();
    for (const fetchedAt of [
      1,
      '',
      'yesterday',
      '2026-12-18 00:00:00',
      '2026-12-18T00:00:00+01:00',
    ])
      expect(() => validateUniverse({ ...document, fetchedAt })).toThrow(
        expect.objectContaining({ category: 'format' }) as Error,
      );
    expect(() =>
      validateUniverse({ ...document, fetchedAt: '2026-12-18T16:00:00.123Z' }),
    ).not.toThrow();
  });

  it('refuses non-objects', () => {
    expect(() => validateUniverse(null)).toThrow(UniverseError);
    expect(() => validateUniverse([])).toThrow(UniverseError);
  });
});
