import { describe, expect, it } from 'vitest';
import { Decimal } from '../../src/core/money/decimal.js';
import { runBacktest, serializeResult, type RunInput } from '../../src/core/backtest/backtest.js';
import { renderReport } from '../../src/core/backtest/report.js';
import type { BarView, Strategy } from '../../src/core/backtest/strategy.js';
import { createStrategy } from '../../src/core/strategies/strategies.js';
import { centsToPrice, dataset, policy, prng, type BarSpec } from '../support/backtest-fixtures.js';

function walk(seed: number, days: number, start: number): BarSpec[] {
  const random = prng(seed);
  let cents = start;
  const bars: BarSpec[] = [];
  for (let day = 0; day < days; day++) {
    cents = Math.max(500, cents + Math.floor((random() - 0.48) * cents * 0.03));
    const spread = 1 + Math.floor(random() * cents * 0.015);
    bars.push({
      o: centsToPrice(cents),
      h: centsToPrice(cents + spread),
      l: centsToPrice(cents - spread),
      c: centsToPrice(cents),
    });
  }
  return bars;
}

const days = 120;
const data = dataset(
  { AGG: walk(1, days, 10000), SPY: walk(2, days, 30000), QQQ: walk(3, days, 20000) },
  { holdoutAt: 80 },
);

function input(overrides: Partial<RunInput> = {}): RunInput {
  return {
    dataset: data,
    policy: policy(),
    strategy: createStrategy('S-TREND', { smaDays: '10' }),
    benchmarkSymbol: 'SPY',
    initialCash: Decimal.parse('100000.00'),
    limitBandBps: Decimal.parse('50'),
    holdout: false,
    codeVersion: 'test',
    ...overrides,
  };
}

describe('reproducible runs (M05 §3.7)', () => {
  it('produces byte-identical results and reports for the same manifest', () => {
    const first = runBacktest(input());
    const second = runBacktest(input());
    expect(serializeResult(second)).toBe(serializeResult(first));
    expect(renderReport(second)).toBe(renderReport(first));
    expect(first.runId).toMatch(/^[0-9a-f]{16}$/);
    // Any manifest change changes the run identity.
    expect(runBacktest(input({ codeVersion: 'other' })).runId).not.toBe(first.runId);
    expect(runBacktest(input({ limitBandBps: Decimal.parse('25') })).runId).not.toBe(first.runId);
  });

  it('records the manifest the owner needs to reproduce the run', () => {
    const result = runBacktest(input());
    expect(result.manifest).toMatchObject({
      engineVersion: 'm05-engine-v2',
      codeVersion: 'test',
      dataset: { contentHash: data.contentHash, adjustment: 'all', holdoutStart: '2020-04-27' },
      strategy: { id: 'S-TREND', version: '1', parameters: { symbol: 'SPY', smaDays: '10' } },
      policy: { policyVersion: 'm04-risk-policy-v1', configHash: policy().configHash },
      period: { from: '2020-01-06', to: '2020-04-24', holdout: false },
      initialCash: '100000.00',
      benchmarkSymbol: 'SPY',
      fillModel: 'F1-traded-through',
      limitBandBps: '50',
    });
    expect(result.manifest.strategy.parametersHash).toMatch(/^[0-9a-f]{64}$/);
    expect(result.limitations.length).toBeGreaterThan(0);
  });

  it('runs every owner-selected strategy with a passing self-check', () => {
    for (const id of ['S-HOLD', 'S-TREND', 'S-REBAL']) {
      const result = runBacktest(input({ strategy: createStrategy(id) }));
      expect(result.selfCheck.outcome).toBe('PASS');
      expect(result.strategy.metrics.days).toBe('80');
      for (const mark of result.strategy.engine.marks)
        expect(Decimal.parse(mark.cash).isNegative()).toBe(false);
    }
  });

  it('keeps S-HOLD equal to the policy-sized reference and the benchmark uncapped', () => {
    const result = runBacktest(input({ strategy: createStrategy('S-HOLD') }));
    const strategyShares = result.strategy.engine.finalHoldings.SPY ?? '0';
    const benchmarkShares = result.benchmark.engine.finalHoldings.SPY ?? '0';
    expect(Decimal.parse(benchmarkShares).compare(Decimal.parse(strategyShares))).toBe(1);
    expect(result.benchmark.engine.rejections).toEqual([]);
    expect(result.cash.metrics.totalReturn).toBe('0.000000');
  });

  it('fails the self-check when the policy refuses the benchmark symbol', () => {
    const result = runBacktest(input({ policy: policy({ allowedSymbols: ['AGG', 'QQQ'] }) }));
    expect(result.selfCheck.outcome).toBe('FAIL');
    expect(result.selfCheck.gatedRejections).toBe('20');
  });
});

describe('holdout guard (M05 §3.6)', () => {
  it('excludes holdout dates from development runs and their strategy views', () => {
    let latest = -1;
    const spy: Strategy = {
      id: 'S-SPY',
      version: '1',
      parameters: {},
      decide(view: BarView) {
        latest = Math.max(latest, view.today);
        return null;
      },
    };
    runBacktest(input({ strategy: spy }));
    expect(latest).toBeLessThan(data.holdoutIndex);
  });

  it('refuses development runs that reach the holdout and holdout runs that start before it', () => {
    expect(() => runBacktest(input({ to: '2020-04-27' }))).toThrow(
      expect.objectContaining({ category: 'holdout' }) as Error,
    );
    expect(() => runBacktest(input({ holdout: true, from: '2020-04-24' }))).toThrow(
      expect.objectContaining({ category: 'holdout' }) as Error,
    );
  });

  it('labels holdout runs and defaults them to the holdout period', () => {
    const result = runBacktest(input({ holdout: true }));
    expect(result.manifest.period).toEqual({ from: '2020-04-27', to: '2020-06-19', holdout: true });
    expect(renderReport(result)).toContain('**HOLDOUT RUN.**');
  });

  it('refuses empty ranges and an unknown benchmark', () => {
    expect(() => runBacktest(input({ from: '2020-02-03', to: '2020-02-03' }))).toThrow(
      expect.objectContaining({ category: 'range' }) as Error,
    );
    expect(() => runBacktest(input({ benchmarkSymbol: 'IWM' }))).toThrow(
      expect.objectContaining({ category: 'benchmark' }) as Error,
    );
  });
});

describe('report and data quality', () => {
  it('reports gaps, large moves, rejections and limitations', () => {
    const series = walk(4, 30, 10000);
    const gapped = dataset({
      SPY: series.map((bar, index) => (index === 10 ? null : bar)),
      AGG: [
        ...walk(5, 15, 10000),
        { o: '200', h: '200', l: '200', c: '200' },
        ...walk(6, 14, 20000),
      ],
    });
    const result = runBacktest(input({ dataset: gapped }));
    expect(result.dataQuality.gaps).toEqual({ AGG: '0', SPY: '1' });
    expect(Number(result.dataQuality.largeMovesTotal)).toBeGreaterThan(0);
    const report = renderReport(result);
    expect(report).toContain('Missing bars in the period: AGG 0, SPY 1');
    expect(report).toContain('Results are hypotheses');
    expect(report).toContain('| Cash |');
    expect(report).toContain('Policy-capped buy-and-hold SPY');
    expect(report).toContain('## Simulation notes');
    expect(report).toContain('Alpaca IEX history is limited');
    expect(report).toContain('Policy caps: max position');
  });
});
