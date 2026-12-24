import { existsSync, realpathSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { ConfigurationError } from './config.js';

/**
 * Owner-supplied backtest paths (M05 §5, OUT/DATA selections). Datasets,
 * policies and results must be local paths outside the operational data
 * roots. Error messages name only the option, never the path.
 */

const operationalRoots = ['C:\\TradingDesk\\Data', 'D:\\TradingDesk\\Data'];

/** Resolves a path to its real path, as `realpathSync.native` does. Injectable for tests. */
export type RealPath = (path: string) => string;

function unsafeForm(path: string): boolean {
  if (/^[\\/]{2}/.test(path) || /^[\\/]\?\?[\\/]/.test(path)) return true;
  const rest = /^[a-zA-Z]:/.test(path) ? path.slice(2) : path;
  return rest.includes(':') || path.includes('\0');
}

/** Lower-case, single-separator form without trailing dots or spaces, as Windows compares paths. */
export function comparable(path: string): string {
  return path
    .replace(/[\\/]+/g, '\\')
    .replace(/[. ]+(?=\\|$)/g, '')
    .replace(/\\$/, '')
    .toLowerCase();
}

function insideRoot(path: string): boolean {
  const candidate = comparable(path);
  return operationalRoots.some((root) => {
    const base = comparable(root);
    return candidate === base || candidate.startsWith(`${base}\\`);
  });
}

/** Real path of the nearest existing ancestor joined with the rest. */
export function realOf(path: string, realpath: RealPath): string {
  let existing = path;
  const rest: string[] = [];
  while (!existsSync(existing)) {
    const parent = dirname(existing);
    if (parent === existing) return path;
    rest.unshift(existing.slice(parent.length).replace(/^[\\/]+/, ''));
    existing = parent;
  }
  return [realpath(existing), ...rest].join('\\');
}

export function validateBacktestPath(
  value: string,
  option: string,
  realpath: RealPath = realpathSync.native,
): string {
  const refuse = () =>
    new ConfigurationError(`${option} must be a local path outside the operational data roots`);
  if (value.trim() === '' || unsafeForm(value)) throw refuse();
  const absolute = resolve(value);
  if (unsafeForm(absolute) || insideRoot(absolute)) throw refuse();
  let real: string;
  try {
    real = realOf(absolute, realpath);
  } catch {
    throw refuse();
  }
  if (unsafeForm(real) || insideRoot(real)) throw refuse();
  return absolute;
}
