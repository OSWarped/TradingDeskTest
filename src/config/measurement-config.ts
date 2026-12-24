import { existsSync, readFileSync, realpathSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { comparable, realOf, validateBacktestPath, type RealPath } from './backtest-paths.js';
import { ConfigurationError } from './config.js';

/** The repository's own folder: runtime financial data must never be written inside it. */
export const repositoryRoot = resolve(fileURLToPath(new URL('../..', import.meta.url)));

/**
 * The repository folders: this checkout and, when it is a git worktree, the main
 * checkout its `.git` file points to (`gitdir: <main>/.git/worktrees/<name>`).
 */
export function repositoryRoots(root: string = repositoryRoot): readonly string[] {
  const marker = resolve(root, '.git');
  try {
    if (!existsSync(marker)) return [root];
    const match = /^gitdir:\s*(.+?)[\\/]+\.git[\\/]+worktrees[\\/]+[^\\/]+\s*$/m.exec(
      readFileSync(marker, 'utf8'),
    );
    return match?.[1] ? [root, resolve(match[1])] : [root];
  } catch {
    return [root];
  }
}

/** Real path of the path, or of its nearest existing ancestor, in comparable form. */
function realComparable(path: string, realpath: RealPath): string {
  try {
    return comparable(realOf(resolve(path), realpath));
  } catch {
    return comparable(resolve(path));
  }
}

const within = (path: string, root: string) => path === root || path.startsWith(`${root}\\`);

/**
 * A measurement path (database or report folder): a local path outside the
 * operational data roots, as for backtests, and outside the repository and its
 * main checkout (M07R-08, M07RR-03). Error messages name only the option.
 */
export function validateMeasurementPath(
  value: string,
  option: string,
  realpath: RealPath = realpathSync.native,
  root: string = repositoryRoot,
): string {
  const path = validateBacktestPath(value, option, realpath);
  const candidates = [comparable(path), realComparable(path, realpath)];
  for (const repo of repositoryRoots(root)) {
    const bases = [comparable(resolve(repo)), realComparable(repo, realpath)];
    if (candidates.some((candidate) => bases.some((base) => within(candidate, base))))
      throw new ConfigurationError(`${option} must be outside the repository`);
  }
  return path;
}

/** The measurement database must be a local file, separate from every other database. */
export function loadMeasurementDbPath(
  environment: NodeJS.ProcessEnv = process.env,
  realpath: RealPath = realpathSync.native,
  root: string = repositoryRoot,
): string {
  const raw = environment.MEASUREMENT_DB_PATH;
  if (raw === undefined || !/^[A-Za-z]:[\\/].+\.db$/i.test(raw))
    throw new ConfigurationError('Invalid measurement configuration: MEASUREMENT_DB_PATH');
  const path = validateMeasurementPath(raw, 'MEASUREMENT_DB_PATH', realpath, root);
  const own = realComparable(path, realpath);
  for (const other of [
    environment.MARKET_DB_PATH,
    environment.RISK_DECISION_DB_PATH,
    environment.EXECUTION_DB_PATH,
  ])
    if (
      other &&
      (comparable(resolve(other)) === comparable(path) || realComparable(other, realpath) === own)
    )
      throw new ConfigurationError('MEASUREMENT_DB_PATH must be distinct');
  return path;
}
