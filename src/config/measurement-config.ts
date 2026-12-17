import { resolve } from 'node:path';
import { validateBacktestPath } from './backtest-paths.js';
import { ConfigurationError } from './config.js';

/** The measurement database must be a local file, separate from every other database. */
export function loadMeasurementDbPath(environment: NodeJS.ProcessEnv = process.env): string {
  const raw = environment.MEASUREMENT_DB_PATH;
  if (raw === undefined || !/^[A-Za-z]:[\\/].+\.db$/i.test(raw))
    throw new ConfigurationError('Invalid measurement configuration: MEASUREMENT_DB_PATH');
  const path = validateBacktestPath(raw, 'MEASUREMENT_DB_PATH');
  for (const other of [
    environment.MARKET_DB_PATH,
    environment.RISK_DECISION_DB_PATH,
    environment.EXECUTION_DB_PATH,
  ])
    if (other && resolve(other).toLowerCase() === path.toLowerCase())
      throw new ConfigurationError('MEASUREMENT_DB_PATH must be distinct');
  return path;
}
