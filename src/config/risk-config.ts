import { realpathSync } from 'node:fs';
import { dirname, parse, resolve } from 'node:path';
import { ConfigurationError } from './config.js';
import { defaultMarketDbPath } from './monitor-config.js';
import { RiskPolicyError, validatePolicy, type ValidatedPolicy } from '../core/risk/policy.js';

/**
 * Risk configuration (M04 owner selections (d), (h) and (k)). Every key is
 * required: the implementation supplies no limit defaults. Any invalid or
 * missing value refuses startup of the risk component.
 */
export const riskEnvironmentKeys = {
  RISK_DECISION_DB_PATH: 'decisionDbPath',
  RISK_DECISION_DB_MAX_MIB: 'decisionDbMaxMiB',
  RISK_DECISION_RETENTION_DAYS: 'retentionDays',
  RISK_ALLOWED_SYMBOLS: 'allowedSymbols',
  RISK_CASH_RESERVE_PCT: 'cashReservePct',
  RISK_MAX_POSITION_PCT: 'maxPositionPct',
  RISK_MAX_POSITIONS: 'maxPositions',
  RISK_DAILY_LOSS_PCT: 'dailyLossPct',
  RISK_DRAWDOWN_PCT: 'drawdownPct',
  RISK_RATE_WINDOW_SECONDS: 'rateWindowSeconds',
  RISK_RATE_GLOBAL_MAX: 'rateGlobalMax',
  RISK_RATE_SYMBOL_MAX: 'rateSymbolMax',
  RISK_FEE_PER_ORDER_USD: 'feePerOrderUsd',
  RISK_SLIPPAGE_BPS: 'slippageBps',
  RISK_MARKET_DATA_MAX_AGE_SECONDS: 'marketDataMaxAgeSeconds',
  RISK_ACCOUNT_MAX_AGE_SECONDS: 'accountMaxAgeSeconds',
  RISK_CLOCK_MAX_AGE_SECONDS: 'clockMaxAgeSeconds',
  RISK_FUTURE_TOLERANCE_SECONDS: 'futureToleranceSeconds',
} as const;

/**
 * Optional Stage 2 setting (M10 §4.1): `true` lets a held symbol outside the
 * allow-list be sold but never bought. Absent, empty or `false` keeps the M04 rule.
 */
export const sellOnlyEnvironmentKey = 'RISK_SELL_HELD_OUTSIDE_ALLOW_LIST';

export interface RiskConfig extends ValidatedPolicy {
  readonly decisionDbPath: string;
  readonly decisionDbMaxBytes: number;
  readonly retentionDays: number;
}

const operationalRoots = ['C:\\TradingDesk\\Data', 'D:\\TradingDesk\\Data'];

/** Resolves a path to its real path, as `realpathSync.native` does. Injectable for tests. */
export type RealPath = (path: string) => string;

function canonicalPath(path: string, realpath: RealPath): string {
  const absolute = resolve(path);
  // Resolve the nearest existing ancestor so junctions and symlinks cannot hide the target.
  let existing = absolute;
  const suffix: string[] = [];
  for (;;) {
    try {
      const real = realpath(existing);
      return resolve(real, ...suffix.reverse());
    } catch {
      const parent = dirname(existing);
      if (parent === existing) return absolute;
      suffix.push(existing.slice(parent.length).replace(/^[\\/]+/, ''));
      existing = parent;
    }
  }
}

/**
 * Win32 path forms that bypass the location rule (M04-R1, finding M04R-01):
 * device and namespace prefixes (`\\?\`, `\\.\`, `\??\`, in any separator
 * spelling), UNC and network paths, segments ending in a dot or a space (Win32
 * strips them, so `Data.` opens `Data`), NTFS alternate data streams (P1) and
 * reserved DOS device names (P2). `.` and `..` navigation segments are
 * permitted: they are resolved before the location comparison.
 */
const reservedDeviceName = /^(con|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³])\s*(\..*)?$/i;

/** UNC, network, device or namespace form: `\\server`, `\\?\`, `\\.\`, `\??\`, any separators. */
function nonLocalForm(path: string): boolean {
  return /^[\\/]{2}/.test(path) || /^[\\/]\?\?[\\/]/.test(path);
}

function unsafePathForm(path: string): boolean {
  if (nonLocalForm(path)) return true;
  const drive = /^[A-Za-z]:/.exec(path)?.[0] ?? '';
  const rest = path.slice(drive.length);
  if (rest.includes(':')) return true;
  return rest
    .split(/[\\/]/)
    .some(
      (segment) =>
        segment !== '.' &&
        segment !== '..' &&
        (/[. ]$/.test(segment) || reservedDeviceName.test(segment)),
    );
}

/** Win32 normalization for comparison only: trailing dots and spaces are stripped per segment. */
function win32Stripped(path: string): string {
  // Applied to resolved paths, which contain no `.` or `..` segments.
  return path.replace(/[. ]+(?=[\\/]|$)/g, '');
}

function comparable(path: string): string {
  const normalized = win32Stripped(path)
    .replace(/[\\/]+/g, '\\')
    .replace(/\\$/, '');
  return process.platform === 'win32' || /^[A-Za-z]:/.test(normalized)
    ? normalized.toLowerCase()
    : normalized;
}

function within(path: string, root: string): boolean {
  const p = comparable(path);
  const r = comparable(root);
  return p === r || p.startsWith(r + '\\');
}

/** Validate the decision database path against the owner's location rules. */
export function validateDecisionDbPath(
  path: unknown,
  marketDbPath: string,
  realpath: RealPath = realpathSync.native,
): string {
  if (
    typeof path !== 'string' ||
    path.length === 0 ||
    path.length > 512 ||
    !/\.db$/i.test(path) ||
    path.includes('\0')
  )
    throw new ConfigurationError('RISK_DECISION_DB_PATH must be a .db file path');
  if (unsafePathForm(path) || unsafePathForm(resolve(path)))
    throw new ConfigurationError(
      'RISK_DECISION_DB_PATH must be a local drive path without device, network, stream or trailing-dot forms',
    );
  // A market path in one of these forms cannot be compared safely: fail closed.
  if (nonLocalForm(marketDbPath))
    throw new ConfigurationError('RISK_DECISION_DB_PATH must differ from MARKET_DB_PATH');
  const target = canonicalPath(path, realpath);
  // The real path is re-checked (M04-R2, finding M04R1R-02): a mapped drive, symlink
  // or junction that resolves to a network or device form fails closed.
  if (unsafePathForm(target))
    throw new ConfigurationError(
      'RISK_DECISION_DB_PATH must be a local drive path without device, network, stream or trailing-dot forms',
    );
  if (parse(target).base.length <= 3)
    throw new ConfigurationError('RISK_DECISION_DB_PATH must be a .db file path');
  if (operationalRoots.some((root) => within(target, root) || within(resolve(path), root)))
    throw new ConfigurationError(
      'RISK_DECISION_DB_PATH must be outside the operational data roots',
    );
  const market = canonicalPath(win32Stripped(resolve(marketDbPath)), realpath);
  // A market path whose real path is non-local cannot be compared safely: fail closed.
  if (nonLocalForm(market) || comparable(target) === comparable(market))
    throw new ConfigurationError('RISK_DECISION_DB_PATH must differ from MARKET_DB_PATH');
  return target;
}

function integerSetting(value: unknown, key: string, min: number, max: number): number {
  if (typeof value !== 'string' || !/^[1-9]\d{0,9}$/.test(value))
    throw new ConfigurationError(`${key} must be an integer from ${String(min)} to ${String(max)}`);
  const parsed = Number(value);
  if (parsed < min || parsed > max)
    throw new ConfigurationError(`${key} must be an integer from ${String(min)} to ${String(max)}`);
  return parsed;
}

export function loadRiskConfig(environment: NodeJS.ProcessEnv = process.env): RiskConfig {
  const missing = Object.keys(riskEnvironmentKeys).filter(
    (key) => (environment[key] ?? '').trim() === '',
  );
  if (missing.length)
    throw new ConfigurationError(`Missing risk configuration: ${missing.join(', ')}`);
  const value = (key: keyof typeof riskEnvironmentKeys) => (environment[key] ?? '').trim();
  const sellOnly = (environment[sellOnlyEnvironmentKey] ?? '').trim();
  if (sellOnly !== '' && sellOnly !== 'true' && sellOnly !== 'false')
    throw new ConfigurationError(`Invalid risk configuration: ${sellOnlyEnvironmentKey}`);
  const symbols = value('RISK_ALLOWED_SYMBOLS')
    .split(',')
    .map((symbol) => symbol.trim());
  let validated: ValidatedPolicy;
  try {
    validated = validatePolicy({
      allowedSymbols: symbols,
      cashReservePct: value('RISK_CASH_RESERVE_PCT'),
      maxPositionPct: value('RISK_MAX_POSITION_PCT'),
      maxPositions: value('RISK_MAX_POSITIONS'),
      dailyLossPct: value('RISK_DAILY_LOSS_PCT'),
      drawdownPct: value('RISK_DRAWDOWN_PCT'),
      rateWindowSeconds: value('RISK_RATE_WINDOW_SECONDS'),
      rateGlobalMax: value('RISK_RATE_GLOBAL_MAX'),
      rateSymbolMax: value('RISK_RATE_SYMBOL_MAX'),
      feePerOrderUsd: value('RISK_FEE_PER_ORDER_USD'),
      slippageBps: value('RISK_SLIPPAGE_BPS'),
      marketDataMaxAgeSeconds: value('RISK_MARKET_DATA_MAX_AGE_SECONDS'),
      accountMaxAgeSeconds: value('RISK_ACCOUNT_MAX_AGE_SECONDS'),
      clockMaxAgeSeconds: value('RISK_CLOCK_MAX_AGE_SECONDS'),
      futureToleranceSeconds: value('RISK_FUTURE_TOLERANCE_SECONDS'),
      ...(sellOnly === 'true' ? { sellHeldOutsideAllowList: true } : {}),
    });
  } catch (error) {
    if (error instanceof RiskPolicyError) {
      const key = Object.entries(riskEnvironmentKeys).find(([, field]) =>
        error.field.startsWith(field),
      )?.[0];
      throw new ConfigurationError(`Invalid risk configuration: ${key ?? error.field}`);
    }
    throw error;
  }
  const marketDbPath =
    (environment.MARKET_DB_PATH ?? '').trim() === ''
      ? defaultMarketDbPath
      : (environment.MARKET_DB_PATH ?? '').trim();
  return Object.freeze({
    ...validated,
    decisionDbPath: validateDecisionDbPath(value('RISK_DECISION_DB_PATH'), marketDbPath),
    decisionDbMaxBytes:
      integerSetting(value('RISK_DECISION_DB_MAX_MIB'), 'RISK_DECISION_DB_MAX_MIB', 1, 4096) *
      1024 *
      1024,
    retentionDays: integerSetting(
      value('RISK_DECISION_RETENTION_DAYS'),
      'RISK_DECISION_RETENTION_DAYS',
      1,
      3650,
    ),
  });
}
