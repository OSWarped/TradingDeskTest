import { existsSync, realpathSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { validateBacktestPath } from './backtest-paths.js';
import { ConfigurationError } from './config.js';

/** The repository's own folder: runtime financial data must never be written inside it. */
export const repositoryRoot = resolve(fileURLToPath(new URL('../..', import.meta.url)));

/** Real path when the file or folder exists, so 8.3 names and junctions compare equal. */
function realOrResolved(path: string, realpath: (path: string) => string): string {
  const absolute = resolve(path);
  try {
    return existsSync(absolute) ? realpath(absolute) : absolute;
  } catch {
    return absolute;
  }
}

const within = (path: string, root: string) => {
  const [a, b] = [path.toLowerCase(), root.toLowerCase().replace(/[\\/]+$/, '')];
  return a === b || a.startsWith(`${b}\\`) || a.startsWith(`${b}/`);
};

/**
 * A measurement path (database or report folder): a local path outside the
 * operational data roots, as for backtests, and outside the repository
 * (M07R-08). Error messages name only the option.
 */
export function validateMeasurementPath(
  value: string,
  option: string,
  realpath: (path: string) => string = realpathSync.native,
  root: string = repositoryRoot,
): string {
  const path = validateBacktestPath(value, option, realpath);
  if (within(path, root) || within(realOrResolved(path, realpath), realOrResolved(root, realpath)))
    throw new ConfigurationError(`${option} must be outside the repository`);
  return path;
}

/** The measurement database must be a local file, separate from every other database. */
export function loadMeasurementDbPath(
  environment: NodeJS.ProcessEnv = process.env,
  realpath: (path: string) => string = realpathSync.native,
  root: string = repositoryRoot,
): string {
  const raw = environment.MEASUREMENT_DB_PATH;
  if (raw === undefined || !/^[A-Za-z]:[\\/].+\.db$/i.test(raw))
    throw new ConfigurationError('Invalid measurement configuration: MEASUREMENT_DB_PATH');
  const path = validateMeasurementPath(raw, 'MEASUREMENT_DB_PATH', realpath, root);
  const own = realOrResolved(path, realpath).toLowerCase();
  for (const other of [
    environment.MARKET_DB_PATH,
    environment.RISK_DECISION_DB_PATH,
    environment.EXECUTION_DB_PATH,
  ])
    if (
      other &&
      (resolve(other).toLowerCase() === path.toLowerCase() ||
        realOrResolved(other, realpath).toLowerCase() === own)
    )
      throw new ConfigurationError('MEASUREMENT_DB_PATH must be distinct');
  return path;
}
