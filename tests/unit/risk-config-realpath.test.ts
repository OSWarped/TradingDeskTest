import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ConfigurationError } from '../../src/config/config.js';
import { validateDecisionDbPath, type RealPath } from '../../src/config/risk-config.js';

/**
 * M04-R2: M04R1R-02 (the real path is re-checked for network and device forms)
 * and M04R1R-03(a) (junction resolution). Junctions live in a temp tree only.
 * Root resolution uses an injected real-path double (selection J1): nothing is
 * read, opened or linked under either operational root.
 */
let root: string;
let other: string;
let realdir: string;
let jn: string;

beforeAll(() => {
  root = realpathSync.native(mkdtempSync(join(tmpdir(), 'td-m04r2-paths-')));
  other = join(root, 'other');
  realdir = join(root, 'realdir');
  jn = join(root, 'jn');
  mkdirSync(other);
  mkdirSync(realdir);
  writeFileSync(join(realdir, 'market.db'), '');
  // A directory junction needs no privilege on Windows.
  symlinkSync(realdir, jn, 'junction');
});
afterAll(() => {
  rmSync(jn, { force: true });
  rmSync(root, { recursive: true, force: true });
});

const lower = (path: string) => path.toLowerCase();
/** Real-path double: maps `from` (and anything below it) to `to`; otherwise the real lookup. */
const mapping =
  (from: string, to: string): RealPath =>
  (path) => {
    const real = realpathSync.native(path);
    if (lower(real) === lower(from)) return to;
    if (lower(real).startsWith(lower(from) + '\\')) return to + real.slice(from.length);
    return real;
  };
const unrelatedMarket = () => join(root, 'unrelated', 'market.db');

describe('M04R1R-02 real-path re-check', () => {
  it.each([
    '\\\\localhost\\C$\\TradingDesk\\Data',
    '\\\\?\\UNC\\server\\share',
    '\\\\?\\GLOBALROOT\\Device\\HarddiskVolume1\\x',
    '\\\\.\\C:\\x',
    '//server/share',
    '\\??\\C:\\x',
  ])('refuses a decision path whose real path resolves to %s', (target) => {
    expect(() =>
      validateDecisionDbPath(join(other, 'risk.db'), unrelatedMarket(), mapping(other, target)),
    ).toThrow(/^RISK_DECISION_DB_PATH must be a local drive path/);
  });

  it.each([
    '\\\\localhost\\C$\\TradingDesk\\Data',
    '\\\\?\\UNC\\server\\share',
    '\\\\?\\GLOBALROOT\\Device\\HarddiskVolume1\\x',
    '\\\\.\\C:\\x',
  ])('fails closed when the market path resolves to %s', (target) => {
    expect(() =>
      validateDecisionDbPath(
        join(root, 'risk.db'),
        join(other, 'market.db'),
        mapping(other, target),
      ),
    ).toThrow(/differ from MARKET_DB_PATH/);
  });

  it('names only the key, never the resolved path', () => {
    let message = '';
    try {
      validateDecisionDbPath(
        join(other, 'risk.db'),
        unrelatedMarket(),
        mapping(other, '\\\\private-host\\share'),
      );
    } catch (error) {
      message = (error as Error).message;
    }
    expect(message).toMatch(/^RISK_DECISION_DB_PATH /);
    expect(message).not.toContain('private-host');
  });

  it('accepts a real path that maps to an ordinary local directory', () => {
    const target = validateDecisionDbPath(
      join(other, 'risk.db'),
      unrelatedMarket(),
      mapping(other, realdir),
    );
    expect(lower(target)).toBe(lower(join(realdir, 'risk.db')));
  });
});

describe('M04R1R-03(a) junction resolution', () => {
  it.each([
    [
      'the junction path against the target path',
      () => [join(jn, 'market.db'), join(realdir, 'market.db')],
    ],
    [
      'the target path against the junction path',
      () => [join(realdir, 'market.db'), join(jn, 'market.db')],
    ],
    [
      'a not-yet-existing path through the junction, in another case',
      () => [join(jn, 'sub', 'MARKET.db'), join(realdir, 'sub', 'market.db')],
    ],
  ])('refuses %s as the market database', (_label, paths) => {
    const [decision, market] = paths();
    expect(() => validateDecisionDbPath(decision, market ?? '')).toThrow(
      /differ from MARKET_DB_PATH/,
    );
  });

  it('accepts a different file reached through the junction', () => {
    const target = validateDecisionDbPath(join(jn, 'risk.db'), join(realdir, 'market.db'));
    expect(lower(target)).toBe(lower(join(realdir, 'risk.db')));
  });

  it.each([
    ['C:\\TradingDesk\\Data', 'C'],
    ['D:\\TradingDesk\\Data', 'D'],
    ['c:\\tradingdesk\\DATA\\nested', 'nested C'],
  ])('refuses a junction whose resolved target is the operational root %s (%s)', (rootPath) => {
    // The real junction is followed, then the double reports the junction target as
    // the operational root. Nothing is resolved or opened under the real root.
    expect(() =>
      validateDecisionDbPath(join(jn, 'risk.db'), unrelatedMarket(), mapping(realdir, rootPath)),
    ).toThrow(/outside the operational data roots/);
    expect(() =>
      validateDecisionDbPath(
        join(jn, 'new', 'risk.db'),
        unrelatedMarket(),
        mapping(realdir, rootPath),
      ),
    ).toThrow(ConfigurationError);
  });
});
