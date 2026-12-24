import { describe, expect, it } from 'vitest';
import type { DailyRecord, Trial, TrialSettings } from '../../src/core/measurement/contracts.js';
import { renderScore } from '../../src/core/measurement/report.js';
import { scoreTrial, settingsIdOf } from '../../src/core/measurement/scoring.js';
import { weekdays } from '../support/backtest-fixtures.js';

const settings: TrialSettings = {
  strategyId: 'S-TREND',
  strategyVersion: '1',
  parameters: { symbol: 'SPY', smaDays: '100' },
  budgetUsd: '50000',
  limitBandBps: '50',
  maxPositionPct: '99',
  cashReservePct: '5',
  riskConfigHash: 'a'.repeat(64),
};
const settingsId = settingsIdOf(settings);
const none = { cycles: [], requests: [], orderEvents: [] };

/** `sessions` trading days, SPY moving only on the last one. */
function trial(
  sessions: number,
  end: { account: string; raw: string; adjusted: string },
  skip: readonly number[] = [],
) {
  const dates = weekdays(sessions + 2);
  const points = dates.slice(0, sessions + 1).map((date, index) => ({
    date,
    raw: index === sessions ? end.raw : '100',
    adjusted: index === sessions ? end.adjusted : '100',
  }));
  const record = (index: number): DailyRecord => ({
    session: dates[index] ?? '',
    observedAt: `${dates[index + 1] ?? ''}T15:30:00Z`,
    equity: index === sessions ? end.account : '100000',
    settingsId,
    cashBasis: '100000',
    positionsValue: '0',
    problems: [],
    benchmark: points.slice(0, index + 1),
  });
  const started: Trial = {
    name: 'unit',
    startedAt: record(0).observedAt,
    actor: 'owner',
    reason: 'test',
    settings,
    settingsId,
    baseline: record(0),
  };
  const records = points
    .map((_, index) => index)
    .slice(1)
    .filter((index) => !skip.includes(index))
    .map(record);
  return scoreTrial(started, records, none);
}

describe('the verdict', () => {
  it.each([
    ['111000', '110', '110', 'AHEAD'],
    ['110000', '110', '110', 'BEHIND'],
    ['109000', '110', '110', 'BEHIND'],
    ['110500', '110', '111', 'DEPENDS_ON_DIVIDENDS'],
    ['95000', '90', '90', 'AHEAD'],
  ])('for %s against SPY at %s and %s is %s', (account, raw, adjusted, verdict) => {
    const score = trial(60, { account, raw, adjusted });
    expect(score.verdict).toBe(verdict);
    expect(renderScore(score)).toContain('# Paper trial: unit');
  });

  it('waits for 60 sessions, and hides the annualized return until then', () => {
    const end = { account: '111000', raw: '110', adjusted: '110' };
    expect(trial(59, end)).toMatchObject({
      verdict: 'TOO_EARLY',
      account: { annualizedReturn: null },
    });
    expect(trial(60, end).account.annualizedReturn).not.toBeNull();
    // A gap would make the annualized figure wrong.
    expect(trial(60, end, [30]).account.annualizedReturn).toBeNull();
  });

  it('limits the capped comparison to the budget and the cash reserve', () => {
    // 95% of the 50,000 budget gains 10%.
    expect(
      trial(60, { account: '100000', raw: '110', adjusted: '110' }).spyAtPositionCap.profit,
    ).toBe('4750.00');
  });
});
