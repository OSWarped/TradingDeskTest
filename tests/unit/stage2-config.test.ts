import { describe, expect, it, vi } from 'vitest';
import { ConfigurationError } from '../../src/config/config.js';
import { loadStage2Config, stage2Limits } from '../../src/config/stage2-config.js';

// The shipped list is empty (CMD-REFUSE); here one strategy is approved so the
// rest of the configuration can be checked.
vi.mock('../../src/core/strategies/stage2-approval.js', () => ({
  approvedStage2Strategies: ['S-NEW'],
  isApprovedForStage2: (id: string) => id === 'S-NEW',
}));

const base = {
  STAGE2_STRATEGY: 'S-NEW',
  STAGE2_EXECUTION_DB_PATH: 'C:\\stage2\\execution.db',
  STAGE2_BUDGET_USD: '25000',
  STAGE2_UNIVERSE_SHA256: 'a'.repeat(64),
  STAGE2_UNIVERSE_FILE: 'C:\\stage2\\universe.json',
  STAGE2_SECTOR_FILE: 'C:\\stage2\\sectors.json',
};

// The execution keys the Stage 2 env file shares with M06 (not under test here).
const shared = {
  AUTHORIZATION_MAX_AGE_SECONDS: '30',
  TRADE_OPEN_DELAY_MINUTES: '15',
  TRADE_CLOSE_GUARD_MINUTES: '60',
  EXECUTION_DB_MAX_MIB: '64',
  EXECUTION_RETENTION_DAYS: '3650',
};

describe('loadStage2Config', () => {
  it('loads the Stage 2 keys and maps the database path and budget into the execution config', () => {
    const config = loadStage2Config({
      ...shared,
      ...base,
      EXECUTION_DB_PATH: 'C:\\spy\\execution.db',
    });
    expect(config.strategyId).toBe('S-NEW');
    expect(config.execution.databasePath.toLowerCase()).toBe('c:\\stage2\\execution.db');
    expect(config.execution.strategyBudgetUsd).toBe('25000');
    expect(config.universeContentHash).toBe('a'.repeat(64));
    expect(config.universePath.toLowerCase()).toBe('c:\\stage2\\universe.json');
    expect(config.sectorPath.toLowerCase()).toBe('c:\\stage2\\sectors.json');
    expect(Object.isFrozen(config)).toBe(true);
  });

  it.each(Object.keys(base))('requires %s and names only the key', (key) => {
    const environment: Record<string, string> = { ...shared, ...base, [key]: ' ' };
    expect(() => loadStage2Config(environment)).toThrow(
      new ConfigurationError(`Missing Stage 2 configuration: ${key}`),
    );
  });

  it('refuses a strategy that is not approved', () => {
    expect(() => loadStage2Config({ ...base, STAGE2_STRATEGY: 'S-MOM' })).toThrow(
      'STAGE2_STRATEGY is not approved for paper trading',
    );
  });

  it('refuses the SPY account execution database, compared case-insensitively', () => {
    expect(() =>
      loadStage2Config({ ...shared, ...base, EXECUTION_DB_PATH: 'c:\\STAGE2\\Execution.db' }),
    ).toThrow('STAGE2_EXECUTION_DB_PATH must differ from EXECUTION_DB_PATH');
  });

  it.each(['A'.repeat(64), 'a'.repeat(63), 'g'.repeat(64)])(
    'refuses universe hash %s without echoing it',
    (hash) => {
      let message = '';
      try {
        loadStage2Config({ ...shared, ...base, STAGE2_UNIVERSE_SHA256: hash });
      } catch (error) {
        message = (error as Error).message;
      }
      expect(message).toBe('Invalid Stage 2 configuration: STAGE2_UNIVERSE_SHA256');
    },
  );

  it('refuses paths inside the operational data roots', () => {
    expect(() =>
      loadStage2Config({
        ...shared,
        ...base,
        STAGE2_SECTOR_FILE: 'D:\\TradingDesk\\Data\\sectors.json',
      }),
    ).toThrow(ConfigurationError);
  });

  it('maps an invalid Stage 2 budget to the execution validation', () => {
    expect(() => loadStage2Config({ ...shared, ...base, STAGE2_BUDGET_USD: '-1' })).toThrow(
      'Invalid execution numeric configuration',
    );
  });

  it('keeps the signed limits fixed', () => {
    expect(stage2Limits).toEqual({
      sectorCapPct: '30',
      maxOrders: '22',
      degradedCycleLimit: '3',
      minMaxPositions: 12n,
      minRateGlobalMax: 20n,
    });
    expect(Object.isFrozen(stage2Limits)).toBe(true);
  });
});
