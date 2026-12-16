import { describe, expect, it } from 'vitest';
import { loadExecutionConfig } from '../../src/config/execution-config.js';
const env = () => ({
  EXECUTION_DB_PATH: 'C:\\Users\\blake\\TradingDesk\\Execution\\execution.db',
  EXECUTION_DB_MAX_MIB: '64',
  EXECUTION_RETENTION_DAYS: '3650',
  AUTHORIZATION_MAX_AGE_SECONDS: '30',
  TRADE_OPEN_DELAY_MINUTES: '15',
  TRADE_CLOSE_GUARD_MINUTES: '60',
  LIMIT_BAND_BPS: '50',
  TRADE_STRATEGY_BUDGET_USD: '100000',
});
describe('execution config', () => {
  it('loads the signed selections', () => {
    expect(loadExecutionConfig(env())).toMatchObject({
      maxBytes: 67108864,
      retentionDays: 3650,
      authorizationMaxAgeSeconds: '30',
      strategyBudgetUsd: '100000',
    });
  });
  it('refuses operational roots and overlapping stores', () => {
    expect(() =>
      loadExecutionConfig({ ...env(), EXECUTION_DB_PATH: 'C:\\TradingDesk\\Data\\execution.db' }),
    ).toThrow();
    expect(() =>
      loadExecutionConfig({ ...env(), RISK_DECISION_DB_PATH: env().EXECUTION_DB_PATH }),
    ).toThrow();
  });
});
