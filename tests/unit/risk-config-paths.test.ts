import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { ConfigurationError } from '../../src/config/config.js';
import { loadRiskConfig } from '../../src/config/risk-config.js';
import { ownerEnvironment } from '../support/risk-fixtures.js';

/**
 * M04-R1, finding M04R-01: Win32 path forms that resolve inside the operational
 * data roots, or onto the market database, are refused. Only path strings are
 * validated here: nothing is opened or created under either operational root.
 */
const root = mkdtempSync(join(tmpdir(), 'td-m04r1-paths-'));
afterAll(() => {
  rmSync(root, { recursive: true, force: true });
});
const load = (decisionDbPath: string, marketDbPath?: string) =>
  loadRiskConfig({
    ...ownerEnvironment,
    RISK_DECISION_DB_PATH: decisionDbPath,
    ...(marketDbPath === undefined ? {} : { MARKET_DB_PATH: marketDbPath }),
  });

describe('M04R-01 decision database path forms', () => {
  it.each([
    // The independent review's probe values.
    '\\\\?\\C:\\TradingDesk\\Data\\x.db',
    '\\\\.\\C:\\TradingDesk\\Data\\x.db',
    '\\\\?\\D:\\TradingDesk\\Data\\x.db',
    'C:\\TradingDesk\\Data.\\x.db',
    'C:\\TradingDesk\\Data \\x.db',
    './runtime-data./market-monitor.db',
    // Separator spellings and the NT object namespace.
    '//?/C:/TradingDesk/Data/x.db',
    '\\\\?/C:\\TradingDesk\\Data\\x.db',
    '/\\.\\C:\\TradingDesk\\Data\\x.db',
    '\\??\\C:\\TradingDesk\\Data\\x.db',
    '\\\\?\\UNC\\server\\share\\x.db',
    // UNC and network paths.
    '\\\\server\\share\\risk.db',
    '//server/share/risk.db',
    // Trailing dots and spaces anywhere in the path.
    'C:\\TradingDesk\\Data..\\x.db',
    'C:\\TradingDesk.\\Data\\x.db',
    'D:/TradingDesk/Data. ./x.db',
    'C:\\Elsewhere\\risk \\x.db',
    // P1: NTFS alternate data streams.
    'C:\\Elsewhere\\risk.db:stream.db',
    'C:\\Elsewhere\\folder:stream\\risk.db',
    'C:\\Elsewhere\\risk.db::$DATA.db',
    // P2: reserved DOS device names, with any extension and case.
    'C:\\Elsewhere\\CON\\risk.db',
    'C:\\Elsewhere\\nul.db',
    'C:\\Elsewhere\\Com1.db',
    'C:\\Elsewhere\\LPT9\\risk.db',
    'C:\\Elsewhere\\aux.tar\\risk.db',
    'C:\\Elsewhere\\prn .db',
    'C:\\Elsewhere\\COM¹.db',
  ])('refuses %s', (path) => {
    expect(() => load(path)).toThrow(ConfigurationError);
  });

  it('names only the key in the refusal, never the value', () => {
    const secretish = 'C:\\Elsewhere\\private-folder.\\x.db';
    let message = '';
    try {
      load(secretish);
    } catch (error) {
      message = (error as Error).message;
    }
    expect(message).toMatch(/^RISK_DECISION_DB_PATH /);
    expect(message).not.toContain('private-folder');
  });

  it('compares with MARKET_DB_PATH after Win32 trailing-dot and trailing-space stripping', () => {
    const market = join(root, 'market', 'market-monitor.db');
    expect(() => load(market, join(root, 'market.', 'market-monitor.db'))).toThrow(
      /differ from MARKET_DB_PATH/,
    );
    expect(() => load(market, join(root, 'market ', 'market-monitor.db. '))).toThrow(
      /differ from MARKET_DB_PATH/,
    );
    expect(() => load(join(process.cwd(), 'runtime-data', 'market-monitor.db'))).toThrow(
      /differ from MARKET_DB_PATH/,
    );
    expect(() =>
      load('./runtime-data/market-monitor.db', './runtime-data./market-monitor.db'),
    ).toThrow(/differ from MARKET_DB_PATH/);
  });

  it.each([
    '\\\\?\\C:\\Elsewhere\\market.db',
    '\\\\.\\C:\\Elsewhere\\market.db',
    '\\\\server\\share\\market.db',
    '\\??\\C:\\Elsewhere\\market.db',
  ])('fails closed when MARKET_DB_PATH is the uncomparable form %s', (market) => {
    expect(() => load(join(root, 'risk.db'), market)).toThrow(/differ from MARKET_DB_PATH/);
  });

  it.each([
    ['an absolute temp path', () => join(root, 'risk-decisions.db')],
    ['a segment with an inner space', () => join(root, 'sub dir', 'risk.db')],
    ['a segment with an inner dot', () => join(root, 'a.b', 'risk.db')],
    ['a dotted file name', () => join(root, 'risk.decisions.db')],
    ['relative navigation segments', () => `${root}\\x\\..\\risk.db`],
    ['a device-like name that is not reserved', () => join(root, 'console', 'com10.db')],
  ])('still accepts %s', (_label, path) => {
    expect(() => load(path())).not.toThrow();
  });

  it('keeps refusing the operational roots in every spelling the M04 tests covered', () => {
    for (const path of [
      'C:\\TradingDesk\\Data\\risk.db',
      'c:\\tradingdesk\\data\\sub\\risk.db',
      'D:/TradingDesk/Data/risk.db',
      'C:\\TradingDesk\\Other\\..\\Data\\risk.db',
    ])
      expect(() => load(path)).toThrow(/outside the operational data roots/);
  });
});
