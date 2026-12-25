import { resolve } from 'node:path';
import type { ValidatedPolicy } from '../core/risk/policy.js';
import { isApprovedForStage2 } from '../core/strategies/stage2-approval.js';
import { validateBacktestPath } from './backtest-paths.js';
import { ConfigurationError } from './config.js';
import { loadExecutionConfig, type ExecutionConfig } from './execution-config.js';

/**
 * Stage 2 account settings (M10 §4.3, A1). They come from the owner's own Stage 2
 * env file, with `STAGE2_*` keys that the SPY account's file does not have, so the
 * SPY settings can never drive this account. The M04 `RISK_*` keys in that file
 * are the Stage 2 account's own limits. Error messages name keys, never values.
 */

/** Fixed by the signed selections, not configurable: SECT S30, CYCLE 2K + 2, CORP X = 3. */
export const stage2Limits = Object.freeze({
  sectorCapPct: '30',
  maxOrders: '22',
  degradedCycleLimit: '3',
  /** K + 2 and 2K for K = 10 (§4.4). */
  minMaxPositions: 12n,
  minRateGlobalMax: 20n,
});

export interface Stage2Config {
  readonly execution: ExecutionConfig;
  readonly strategyId: string;
  readonly universePath: string;
  /** The owner-reviewed universe content hash; the file must match it. */
  readonly universeContentHash: string;
  readonly sectorPath: string;
}

const required = (environment: NodeJS.ProcessEnv, key: string): string => {
  const value = (environment[key] ?? '').trim();
  if (value === '') throw new ConfigurationError(`Missing Stage 2 configuration: ${key}`);
  return value;
};

export function loadStage2Config(environment: NodeJS.ProcessEnv = process.env): Stage2Config {
  const strategyId = required(environment, 'STAGE2_STRATEGY');
  if (!isApprovedForStage2(strategyId))
    throw new ConfigurationError('STAGE2_STRATEGY is not approved for paper trading');
  const databasePath = required(environment, 'STAGE2_EXECUTION_DB_PATH');
  const budget = required(environment, 'STAGE2_BUDGET_USD');
  const universeContentHash = required(environment, 'STAGE2_UNIVERSE_SHA256');
  const universeFile = required(environment, 'STAGE2_UNIVERSE_FILE');
  const sectorFile = required(environment, 'STAGE2_SECTOR_FILE');
  if (!/^[0-9a-f]{64}$/.test(universeContentHash))
    throw new ConfigurationError('Invalid Stage 2 configuration: STAGE2_UNIVERSE_SHA256');
  const spyPath = (environment.EXECUTION_DB_PATH ?? '').trim();
  if (spyPath !== '' && resolve(spyPath).toLowerCase() === resolve(databasePath).toLowerCase())
    throw new ConfigurationError('STAGE2_EXECUTION_DB_PATH must differ from EXECUTION_DB_PATH');
  const execution = loadExecutionConfig({
    ...environment,
    EXECUTION_DB_PATH: databasePath,
    TRADE_STRATEGY_BUDGET_USD: budget,
  });
  return Object.freeze({
    execution,
    strategyId,
    universePath: validateBacktestPath(universeFile, 'STAGE2_UNIVERSE_FILE'),
    universeContentHash,
    sectorPath: validateBacktestPath(sectorFile, 'STAGE2_SECTOR_FILE'),
  });
}

/**
 * The Stage 2 account's M04 limits must fit the selections (§4.4): the allow-list
 * is exactly the universe, SELL-only is on, and there is room for K + 2 positions
 * and 2K approvals per window.
 */
export function checkStage2Policy(policy: ValidatedPolicy, universe: readonly string[]): void {
  const allowed = [...policy.policy.allowedSymbols].sort().join(',');
  if (allowed !== [...universe].sort().join(','))
    throw new ConfigurationError('RISK_ALLOWED_SYMBOLS must equal the Stage 2 universe');
  if (policy.policy.sellHeldOutsideAllowList !== true)
    throw new ConfigurationError('RISK_SELL_HELD_OUTSIDE_ALLOW_LIST must be true for Stage 2');
  if (BigInt(policy.policy.maxPositions) < stage2Limits.minMaxPositions)
    throw new ConfigurationError('RISK_MAX_POSITIONS is too low for Stage 2');
  if (BigInt(policy.policy.rateGlobalMax) < stage2Limits.minRateGlobalMax)
    throw new ConfigurationError('RISK_RATE_GLOBAL_MAX is too low for Stage 2');
}
