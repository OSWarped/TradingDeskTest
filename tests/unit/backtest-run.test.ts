import { describe, expect, it } from 'vitest';
import { Decimal } from '../../src/core/money/decimal.js';
import { runBacktest, serializeResult, type RunInput } from '../../src/core/backtest/backtest.js';
import { renderReport } from '../../src/core/backtest/report.js';
import type { BarView, Strategy } from '../../src/core/backtest/strategy.js';
import { createStrategy } from '../../src/core/strategies/strategies.js';
import { validateDataset } from '../../src/core/backtest/dataset.js';
import {
  centsToPrice,
  content,
  dataset,
  flat,
  policy,
  prng,
  type BarSpec,
} from '../support/backtest-fixtures.js';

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

describe('M05-R1 run-level reproductions', () => {
  it('flags a symbol whose first bar is more than 10 calendar days after the start (L1)', () => {
    const bars = walk(7, 30, 10000);
    const lateBy = (start: string) =>
      runBacktest(
        input({
          dataset: validateDataset({ ...content({ SPY: bars }), start }),
          strategy: createStrategy('S-HOLD'),
        }),
      ).dataQuality.lateStartingSymbols;
    // The first bar is 2020-01-06.
    expect(lateBy('2019-12-27')).toEqual([]); // 10 days: not flagged
    expect(lateBy('2019-12-26')).toEqual([
      { symbol: 'SPY', requestedStart: '2019-12-26', firstBar: '2020-01-06' },
    ]); // 11 days: flagged
  });

  it('completes a short run whose CAGR leaves the decimal bounds and reports n/a (M05R-05)', () => {
    const jump = dataset({
      SPY: [
        flat('100'),
        { o: '100', h: '101', l: '99', c: '100' },
        { o: '300', h: '301', l: '299', c: '300' }, // a 3x day
        flat('300'),
      ],
    });
    const result = runBacktest(
      input({
        dataset: jump,
        strategy: createStrategy('S-HOLD'),
        limitBandBps: Decimal.parse('0'),
      }),
    );
    expect(result.manifest.period).toMatchObject({ from: '2020-01-06', to: '2020-01-08' });
    expect(result.benchmark.metrics.annualizedReturn).toBeNull();
    const benchmarkRow = renderReport(result)
      .split('\n')
      .find((line) => line.startsWith('| Buy-and-hold SPY |'));
    // The Annualized column is the fifth cell of the row (C489R-04).
    expect(benchmarkRow?.split('|')[4]?.trim()).toBe('n/a');
  });

  it('keeps a run byte-identical when the strategy tries to mutate shared data (M05R-07)', () => {
    const hold = createStrategy('S-HOLD');
    let attempts = 0;
    let refused = 0;
    const tamper = (action: () => void) => {
      attempts += 1;
      try {
        action();
      } catch {
        refused += 1;
      }
    };
    const mutating: Strategy = {
      id: hold.id,
      version: hold.version,
      parameters: hold.parameters,
      decide(view: BarView) {
        const writable = (value: unknown) => value as Record<string, unknown>;
        tamper(() => (view.symbols as string[]).push('XYZ'));
        const bar = view.bar('SPY');
        if (bar !== undefined) {
          tamper(() => {
            writable(bar).open = bar.high;
          });
          tamper(() => {
            writable(bar.close).units = 1n;
          });
          tamper(() => {
            writable(bar.low).scale = 9;
          });
        }
        const closes = view.closes('SPY', 1);
        tamper(() => {
          writable(closes[0]).units = 1n;
        });
        return hold.decide(view);
      },
    };
    const clean = runBacktest(input({ strategy: hold }));
    const tampered = runBacktest(input({ strategy: mutating }));
    expect(attempts).toBeGreaterThan(0);
    expect(refused).toBe(attempts);
    expect(serializeResult(tampered)).toBe(serializeResult(clean));
  });

  it('reports requested and effective weights and the capped count under a 10% cap (M05R-08)', () => {
    const result = runBacktest(
      input({
        strategy: createStrategy('S-REBAL'),
        policy: policy({ maxPositionPct: '10', cashReservePct: '5' }),
      }),
    );
    const first = result.strategy.engine.targets[0];
    expect(first).toMatchObject({
      weights: { AGG: '0.4', SPY: '0.6' },
      effectiveWeights: { AGG: '0.0666666666664', SPY: '0.0999999999996' },
      capped: true,
    });
    const report = renderReport(result);
    const count = String(result.strategy.engine.targets.length);
    expect(report).toContain(`- Capped targets: ${count} of ${count}`);
    expect(report).toContain(
      '- First target requested/effective weights: {"AGG":"0.4","SPY":"0.6"} / {"AGG":"0.0666666666664","SPY":"0.0999999999996"}',
    );
    expect(report).toContain('Policy caps: max position 10%; cash reserve 5%');
  });
});
