import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { ConfigurationError } from '../../src/config/config.js';
import { loadRiskConfig, riskEnvironmentKeys } from '../../src/config/risk-config.js';
import { validatePolicy } from '../../src/core/risk/policy.js';
import { ownerEnvironment, ownerLimits, policy } from '../support/risk-fixtures.js';

const root = mkdtempSync(join(tmpdir(), 'td-m04-config-'));
afterAll(() => {
  rmSync(root, { recursive: true, force: true });
});
const environment = (overrides: Record<string, string | undefined> = {}) => ({
  ...ownerEnvironment,
  RISK_DECISION_DB_PATH: join(root, 'risk-decisions.db'),
  ...overrides,
});

describe('risk configuration', () => {
  it('loads the owner-selected limits with a stable configuration hash', () => {
    const config = loadRiskConfig(environment());
    expect(config.configHash).toBe(policy.configHash);
    expect(config.policy.allowedSymbols).toEqual([...ownerLimits.allowedSymbols].sort());
    expect(config.decisionDbMaxBytes).toBe(64 * 1024 * 1024);
    expect(config.retentionDays).toBe(365);
    expect(Object.isFrozen(config.policy)).toBe(true);
  });

  it.each(Object.keys(riskEnvironmentKeys))('requires %s, with no default', (key) => {
    expect(() => loadRiskConfig(environment({ [key]: undefined }))).toThrow(ConfigurationError);
    expect(() => loadRiskConfig(environment({ [key]: '  ' }))).toThrow(
      /Missing risk configuration/,
    );
  });

  it.each([
    ['RISK_CASH_RESERVE_PCT', '0'],
    ['RISK_CASH_RESERVE_PCT', '100'],
    ['RISK_MAX_POSITION_PCT', '-1'],
    ['RISK_MAX_POSITION_PCT', '96'],
    ['RISK_DAILY_LOSS_PCT', '1e1'],
    ['RISK_DRAWDOWN_PCT', 'abc'],
    ['RISK_MAX_POSITIONS', '0'],
    ['RISK_MAX_POSITIONS', '1.5'],
    ['RISK_RATE_SYMBOL_MAX', '11'],
    ['RISK_RATE_WINDOW_SECONDS', '0'],
    ['RISK_FEE_PER_ORDER_USD', '-0.01'],
    ['RISK_FEE_PER_ORDER_USD', '0.001'],
    ['RISK_SLIPPAGE_BPS', '10000'],
    ['RISK_MARKET_DATA_MAX_AGE_SECONDS', '0'],
    ['RISK_FUTURE_TOLERANCE_SECONDS', '61'],
    ['RISK_ALLOWED_SYMBOLS', 'SPY,spy'],
    ['RISK_ALLOWED_SYMBOLS', 'SPY,SPY'],
    ['RISK_ALLOWED_SYMBOLS', 'SPY,,QQQ'],
    ['RISK_DECISION_DB_MAX_MIB', '0'],
    ['RISK_DECISION_DB_MAX_MIB', '64.5'],
    ['RISK_DECISION_RETENTION_DAYS', '-365'],
  ])('refuses %s=%s at the boundary', (key, value) => {
    expect(() => loadRiskConfig(environment({ [key]: value }))).toThrow(ConfigurationError);
  });

  it('accepts the limits at their inclusive edges', () => {
    expect(() =>
      validatePolicy({ ...ownerLimits, cashReservePct: '50', maxPositionPct: '50' }),
    ).not.toThrow();
    expect(() => validatePolicy({ ...ownerLimits, rateSymbolMax: '10' })).not.toThrow();
    expect(() => validatePolicy({ ...ownerLimits, futureToleranceSeconds: '0' })).not.toThrow();
  });

  it.each([
    'C:\\TradingDesk\\Data\\risk.db',
    'c:\\tradingdesk\\data\\sub\\risk.db',
    'D:\\TradingDesk\\Data\\risk.db',
    'D:/TradingDesk/Data/risk.db',
  ])('refuses the operational data root path %s', (path) => {
    expect(() => loadRiskConfig(environment({ RISK_DECISION_DB_PATH: path }))).toThrow(
      /outside the operational data roots/,
    );
  });

  it('refuses the market database path and non-.db paths', () => {
    const market = join(root, 'market.db');
    expect(() =>
      loadRiskConfig(environment({ RISK_DECISION_DB_PATH: market, MARKET_DB_PATH: market })),
    ).toThrow(/differ from MARKET_DB_PATH/);
    expect(() =>
      loadRiskConfig(
        environment({
          RISK_DECISION_DB_PATH: market.toUpperCase(),
          MARKET_DB_PATH: market,
        }),
      ),
    ).toThrow(process.platform === 'win32' ? /differ from MARKET_DB_PATH/ : ConfigurationError);
    expect(() =>
      loadRiskConfig(environment({ RISK_DECISION_DB_PATH: join(root, 'risk.sqlite') })),
    ).toThrow(/\.db file path/);
  });
});
