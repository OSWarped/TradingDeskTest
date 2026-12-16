import { resolve } from 'node:path';
import { ConfigurationError } from './config.js';
import { validateBacktestPath } from './backtest-paths.js';

export interface ExecutionConfig {
  readonly databasePath: string;
  readonly maxBytes: number;
  readonly retentionDays: number;
  readonly authorizationMaxAgeSeconds: string;
  readonly openDelayMinutes: string;
  readonly closeGuardMinutes: string;
  readonly limitBandBps: string;
  readonly strategyBudgetUsd: string;
}
const integer = (environment: NodeJS.ProcessEnv, key: string, min: number, max: number): number => {
  const value = environment[key];
  if (
    value === undefined ||
    !/^[1-9]\d{0,9}$/.test(value) ||
    Number(value) < min ||
    Number(value) > max
  )
    throw new ConfigurationError(`Invalid execution configuration: ${key}`);
  return Number(value);
};
export function loadExecutionConfig(environment: NodeJS.ProcessEnv = process.env): ExecutionConfig {
  const raw = environment.EXECUTION_DB_PATH;
  if (
    raw === undefined ||
    raw.includes('\0') ||
    !/^[A-Za-z]:[\\/].+\.db$/i.test(raw) ||
    /^[\\/]{2}/.test(raw)
  )
    throw new ConfigurationError('Invalid execution configuration: EXECUTION_DB_PATH');
  const databasePath = validateBacktestPath(raw, 'EXECUTION_DB_PATH');
  const lower = databasePath.toLowerCase();
  if (lower.startsWith('c:\\tradingdesk\\data\\') || lower.startsWith('d:\\tradingdesk\\data\\'))
    throw new ConfigurationError('EXECUTION_DB_PATH must be outside operational data roots');
  for (const other of [environment.MARKET_DB_PATH, environment.RISK_DECISION_DB_PATH])
    if (other && resolve(other).toLowerCase() === lower)
      throw new ConfigurationError('EXECUTION_DB_PATH must be distinct');
  const authorizationMaxAgeSeconds = String(
    integer(environment, 'AUTHORIZATION_MAX_AGE_SECONDS', 1, 300),
  );
  const openDelayMinutes = String(integer(environment, 'TRADE_OPEN_DELAY_MINUTES', 1, 180));
  const closeGuardMinutes = String(integer(environment, 'TRADE_CLOSE_GUARD_MINUTES', 1, 180));
  const limitBandBps = environment.LIMIT_BAND_BPS ?? '50';
  const strategyBudgetUsd = environment.TRADE_STRATEGY_BUDGET_USD ?? '100000';
  if (
    !/^\d{1,4}(?:\.\d{1,2})?$/.test(limitBandBps) ||
    !/^[1-9]\d{0,11}(?:\.\d{1,2})?$/.test(strategyBudgetUsd)
  )
    throw new ConfigurationError('Invalid execution numeric configuration');
  return Object.freeze({
    databasePath,
    maxBytes: integer(environment, 'EXECUTION_DB_MAX_MIB', 1, 4096) * 1024 * 1024,
    retentionDays: integer(environment, 'EXECUTION_RETENTION_DAYS', 1, 3650),
    authorizationMaxAgeSeconds,
    openDelayMinutes,
    closeGuardMinutes,
    limitBandBps,
    strategyBudgetUsd,
  });
}
