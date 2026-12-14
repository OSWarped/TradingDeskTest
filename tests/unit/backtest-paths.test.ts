import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ConfigurationError } from '../../src/config/config.js';
import { validateBacktestPath, type RealPath } from '../../src/config/backtest-paths.js';

/**
 * Backtest paths (M05 §5): local, outside the operational data roots, checked
 * on the resolved and the real path. Root resolution uses an injected
 * real-path double, so nothing is read, opened or linked under either root.
 */
let root: string;

beforeAll(() => {
  root = realpathSync.native(mkdtempSync(join(tmpdir(), 'td-m05-paths-')));
  mkdirSync(join(root, 'real'));
  symlinkSync(join(root, 'real'), join(root, 'jn'), 'junction');
});
afterAll(() => {
  rmSync(root, { recursive: true, force: true });
});

const refused = (value: string, realpath?: RealPath) => {
  expect(() => validateBacktestPath(value, '--out', realpath)).toThrow(ConfigurationError);
  try {
    validateBacktestPath(value, '--out', realpath);
  } catch (error) {
    expect((error as Error).message).toBe(
      '--out must be a local path outside the operational data roots',
    );
  }
};

describe('backtest path validation', () => {
  it('accepts local paths, including ones that do not exist yet and junctions to local paths', () => {
    expect(validateBacktestPath(join(root, 'results'), '--out')).toBe(join(root, 'results'));
    expect(validateBacktestPath(join(root, 'jn', 'new', 'file.json'), '--out')).toBe(
      join(root, 'jn', 'new', 'file.json'),
    );
  });

  it.each([
    'C:\\TradingDesk\\Data',
    'c:\\tradingdesk\\data\\results',
    'D:/TradingDesk/Data/backtest',
    'C:\\TradingDesk\\Data.\\x',
    'C:\\TradingDesk\\Data \\x',
    '\\\\server\\share\\results',
    '//server/share/results',
    '\\\\?\\C:\\results',
    '\\??\\C:\\results',
    'C:\\results:stream',
    '',
    '   ',
  ])('refuses %j without naming it', (value) => {
    refused(value);
  });

  it('refuses a path whose real location is in an operational root or a network share', () => {
    // The double maps the temp junction onto the roots; nothing under them is touched.
    const intoRoot: RealPath = (path) =>
      path.toLowerCase() === join(root, 'jn').toLowerCase()
        ? 'D:\\TradingDesk\\Data\\x'
        : realpathSync.native(path);
    refused(join(root, 'jn', 'results'), intoRoot);
    const intoShare: RealPath = (path) =>
      path.toLowerCase() === join(root, 'jn').toLowerCase()
        ? '\\\\server\\share'
        : realpathSync.native(path);
    refused(join(root, 'jn', 'results'), intoShare);
    const failing: RealPath = () => {
      throw new Error('denied');
    };
    refused(join(root, 'results'), failing);
  });
});
