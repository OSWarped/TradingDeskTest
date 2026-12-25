import { spawnSync } from 'node:child_process';
import { describe, expect, it } from 'vitest';
import { ConfigurationError } from '../../src/config/config.js';
import { loadStage2Config } from '../../src/config/stage2-config.js';
import {
  approvedStage2Strategies,
  isApprovedForStage2,
} from '../../src/core/strategies/stage2-approval.js';

describe('Stage 2 approval list (Amendment 04, CMD-REFUSE)', () => {
  it('is empty and frozen in P2a', () => {
    expect(approvedStage2Strategies).toEqual([]);
    expect(Object.isFrozen(approvedStage2Strategies)).toBe(true);
    for (const id of ['S-TREND', 'S-MOM', 'S-CASH', 'S-TEST', ''])
      expect(isApprovedForStage2(id)).toBe(false);
  });

  it('makes loadStage2Config refuse every strategy', () => {
    expect(() => loadStage2Config({ STAGE2_STRATEGY: 'S-MOM' })).toThrow(
      new ConfigurationError('STAGE2_STRATEGY is not approved for paper trading'),
    );
  });

  it('makes trade:cycle-multi refuse before reading any configuration', () => {
    // No environment beyond what Node needs to start: the entry must refuse on
    // the empty list, not on missing configuration.
    const minimal: NodeJS.ProcessEnv = {};
    for (const key of ['PATH', 'Path', 'SystemRoot', 'TEMP', 'TMP'])
      if (process.env[key] !== undefined) minimal[key] = process.env[key];
    const result = spawnSync(process.execPath, ['--import', 'tsx', 'src/trade-cycle-multi.ts'], {
      cwd: process.cwd(),
      env: minimal,
      encoding: 'utf8',
      timeout: 60_000,
    });
    expect(result.status).toBe(1);
    expect(result.stdout).toBe('');
    expect(JSON.parse(result.stderr.trim()) as unknown).toEqual({
      error: 'Stage 2 trading is not authorized',
      reason: 'NO_APPROVED_STRATEGY',
    });
  }, 60_000);
});
