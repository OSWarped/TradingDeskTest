import { Decimal } from '../money/decimal.js';
import { canonicalJson, digest, type CanonicalValue } from '../risk/canonical.js';
import type { ValidatedPolicy } from '../risk/policy.js';
import { holdStrategy } from '../strategies/strategies.js';
import type { ValidatedDataset } from './dataset.js';
import { engineVersion, runEngine, type DailyMark, type EngineResult } from './engine.js';
import { computeMetrics, type Metrics } from './metrics.js';
import type { Strategy } from './strategy.js';

/**
 * One reproducible backtest run (M05 §3.4–§3.7): the strategy through the risk
 * gate, the buy-and-hold benchmark, the cash baseline, the S-HOLD self-check
 * and data-quality findings. The result is a pure function of the inputs, so
 * the same manifest produces byte-identical JSON.
 */

export const fillModel = 'F1-traded-through';
export const largeMoveThreshold = '0.25';
const maxListedFindings = 100;

export class RunError extends Error {
  public constructor(readonly category: 'range' | 'holdout' | 'benchmark') {
    super(`Backtest run refused: ${category}`);
    this.name = 'RunError';
  }
}

export interface RunInput {
  readonly dataset: ValidatedDataset;
  readonly policy: ValidatedPolicy;
  readonly strategy: Strategy;
  readonly benchmarkSymbol: string;
  readonly initialCash: Decimal;
  readonly limitBandBps: Decimal;
  readonly from?: string;
  readonly to?: string;
  readonly holdout: boolean;
  /** Code identity recorded in the manifest (for example a git commit). */
  readonly codeVersion: string;
}

export interface RunManifest {
  readonly engineVersion: string;
  readonly codeVersion: string;
  readonly dataset: {
    readonly contentHash: string;
    readonly provider: string;
    readonly feed: string;
    readonly adjustment: string;
    readonly holdoutStart: string;
  };
  readonly strategy: {
    readonly id: string;
    readonly version: string;
    readonly parameters: Readonly<Record<string, string>>;
    readonly parametersHash: string;
  };
  readonly policy: { readonly policyVersion: string; readonly configHash: string };
  readonly period: { readonly from: string; readonly to: string; readonly holdout: boolean };
  readonly initialCash: string;
  readonly benchmarkSymbol: string;
  readonly fillModel: string;
  readonly limitBandBps: string;
}

export interface RunResult {
  readonly runId: string;
  readonly manifest: RunManifest;
  readonly strategy: { readonly metrics: Metrics; readonly engine: EngineResult };
  readonly benchmark: { readonly metrics: Metrics; readonly engine: EngineResult };
  readonly cappedBenchmark: { readonly metrics: Metrics; readonly engine: EngineResult };
  readonly cash: { readonly metrics: Metrics };
  readonly policyLimits: { readonly maxPositionPct: string; readonly cashReservePct: string };
  readonly selfCheck: {
    readonly outcome: 'PASS' | 'FAIL';
    readonly gatedRejections: string;
    readonly description: string;
  };
  readonly dataQuality: {
    readonly gaps: Readonly<Record<string, string>>;
    readonly largeMoves: readonly {
      readonly symbol: string;
      readonly date: string;
      readonly change: string;
    }[];
    readonly largeMovesTotal: string;
    readonly lateStartingSymbols: readonly {
      readonly symbol: string;
      readonly requestedStart: string;
      readonly firstBar: string;
    }[];
  };
  readonly simulationNotes: readonly string[];
  readonly limitations: readonly string[];
}

export const limitations: readonly string[] = [
  'Alpaca IEX history is limited (roughly 2016 onward); a dataset may begin later than requested.',
  'IEX is a single venue: its daily OHLCV can differ from consolidated (SIP) data and its volume is a small fraction of total volume.',
  'Adjusted prices (adjustment=all) embed later splits and dividends, a known and accepted form of look-ahead in price levels.',
  'Fills are simulated from daily bars (F1: the limit must be traded through); real fills, queue position and intraday paths are not modelled.',
  'Sale proceeds are usable from the next decision; settlement, interest on cash, taxes and borrow are not modelled.',
  'Risk state is simulated in memory; a latched kill switch is never re-armed within a run.',
  'Results are hypotheses about the past under these assumptions, not evidence of future profitability.',
];

function resolveRange(input: RunInput): { fromIndex: number; toIndex: number } {
  const { calendar, holdoutIndex } = input.dataset;
  const holdoutStart = input.dataset.content.holdoutStart;
  const from = input.from ?? (input.holdout ? holdoutStart : calendar[0]);
  const to =
    input.to ?? (input.holdout ? calendar[calendar.length - 1] : calendar[holdoutIndex - 1]);
  if (from === undefined || to === undefined) throw new RunError('holdout');
  if (input.holdout && from < holdoutStart) throw new RunError('holdout');
  if (!input.holdout && to >= holdoutStart) throw new RunError('holdout');
  const fromIndex = calendar.findIndex((date) => date >= from);
  let toIndex = -1;
  for (let index = calendar.length - 1; index >= 0; index--)
    if ((calendar[index] ?? '') <= to) {
      toIndex = index;
      break;
    }
  if (fromIndex === -1 || toIndex === -1 || toIndex - fromIndex < 1) throw new RunError('range');
  return { fromIndex, toIndex };
}

function cashMarks(reference: readonly DailyMark[], cash: Decimal): DailyMark[] {
  const value = cash.rescale(2, 'HALF_EVEN').toString();
  return reference.map((mark) => ({
    date: mark.date,
    cash: value,
    positionsValue: '0.00',
    equity: value,
  }));
}

export function runBacktest(input: RunInput): RunResult {
  const { dataset, policy, strategy } = input;
  if (!dataset.content.symbols.includes(input.benchmarkSymbol)) throw new RunError('benchmark');
  const { fromIndex, toIndex } = resolveRange(input);
  const common = {
    dataset,
    policy,
    initialCash: input.initialCash,
    limitBandBps: input.limitBandBps,
    fromIndex,
    toIndex,
  };

  const manifest: RunManifest = {
    engineVersion,
    codeVersion: input.codeVersion,
    dataset: {
      contentHash: dataset.contentHash,
      provider: dataset.content.provider,
      feed: dataset.content.feed,
      adjustment: dataset.content.adjustment,
      holdoutStart: dataset.content.holdoutStart,
    },
    strategy: {
      id: strategy.id,
      version: strategy.version,
      parameters: { ...strategy.parameters },
      parametersHash: digest({ ...strategy.parameters }),
    },
    policy: { policyVersion: policy.policy.policyVersion, configHash: policy.configHash },
    period: {
      from: dataset.calendar[fromIndex] ?? '',
      to: dataset.calendar[toIndex] ?? '',
      holdout: input.holdout,
    },
    initialCash: input.initialCash.rescale(2, 'HALF_EVEN').toString(),
    benchmarkSymbol: input.benchmarkSymbol,
    fillModel,
    limitBandBps: input.limitBandBps.toString(),
  };
  const runId = digest(manifest as unknown as CanonicalValue).slice(0, 16);

  const strategyRun = runEngine({
    ...common,
    strategy,
    riskGate: true,
    fitToPolicy: true,
    label: 'S',
  });
  const hold = holdStrategy(input.benchmarkSymbol);
  const benchmarkRun = runEngine({
    ...common,
    strategy: hold,
    riskGate: false,
    fitToPolicy: false,
    label: 'B',
  });
  // Self-check: S-HOLD through the risk gate must equal the same target sized
  // to the policy without the gate, mark for mark and trade for trade.
  const gated = runEngine({
    ...common,
    strategy: hold,
    riskGate: true,
    fitToPolicy: true,
    label: 'H',
  });
  const ungated = runEngine({
    ...common,
    strategy: hold,
    riskGate: false,
    fitToPolicy: true,
    label: 'H',
  });
  const same =
    canonicalJson(gated.marks as unknown as CanonicalValue) ===
      canonicalJson(ungated.marks as unknown as CanonicalValue) &&
    canonicalJson(gated.trades as unknown as CanonicalValue) ===
      canonicalJson(ungated.trades as unknown as CanonicalValue) &&
    gated.rejections.length === 0;

  const gaps: Record<string, string> = {};
  const lateStartingSymbols: { symbol: string; requestedStart: string; firstBar: string }[] = [];
  const largeMoves: { symbol: string; date: string; change: string }[] = [];
  let largeMovesTotal = 0;
  const threshold = Decimal.parse(largeMoveThreshold);
  for (const symbol of dataset.content.symbols) {
    const series = dataset.series.get(symbol) ?? [];
    const firstBar = series.find((bar) => bar !== undefined);
    if (
      firstBar !== undefined &&
      Date.parse(`${firstBar.date}T00:00:00Z`) - Date.parse(`${dataset.content.start}T00:00:00Z`) >
        10 * 24 * 60 * 60 * 1000
    )
      lateStartingSymbols.push({
        symbol,
        requestedStart: dataset.content.start,
        firstBar: firstBar.date,
      });
    let missing = 0;
    let previous: Decimal | undefined;
    for (let index = fromIndex; index <= toIndex; index++) {
      const bar = series[index];
      if (!bar) {
        missing += 1;
        continue;
      }
      if (previous) {
        const change = bar.close.divide(previous, 6, 'HALF_EVEN').subtract(Decimal.parse('1'));
        const magnitude = change.isNegative() ? Decimal.zero().subtract(change) : change;
        if (magnitude.compare(threshold) > 0) {
          largeMovesTotal += 1;
          if (largeMoves.length < maxListedFindings)
            largeMoves.push({ symbol, date: bar.date, change: change.toString() });
        }
      }
      previous = bar.close;
    }
    gaps[symbol] = String(missing);
  }

  return {
    runId,
    manifest,
    strategy: {
      metrics: computeMetrics(strategyRun.marks, strategyRun.trades),
      engine: strategyRun,
    },
    benchmark: {
      metrics: computeMetrics(benchmarkRun.marks, benchmarkRun.trades),
      engine: benchmarkRun,
    },
    cappedBenchmark: {
      metrics: computeMetrics(ungated.marks, ungated.trades),
      engine: ungated,
    },
    cash: { metrics: computeMetrics(cashMarks(strategyRun.marks, input.initialCash), []) },
    policyLimits: {
      maxPositionPct: policy.policy.maxPositionPct,
      cashReservePct: policy.policy.cashReservePct,
    },
    selfCheck: {
      outcome: same ? 'PASS' : 'FAIL',
      gatedRejections: String(gated.rejections.length),
      description: `S-HOLD ${input.benchmarkSymbol} through the M04 risk gate equals the same target sized to the policy without the gate.`,
    },
    dataQuality: {
      gaps,
      largeMoves,
      largeMovesTotal: String(largeMovesTotal),
      lateStartingSymbols,
    },
    simulationNotes: [
      `The S-HOLD self-check compares the risk-gated policy-fitted target with the same policy-fitted target without the gate; uncapped ${input.benchmarkSymbol} and policy-capped buy-and-hold are reported separately.`,
      'Data-age, account-age, clock-age and market-closed rules always pass because simulated inputs are stamped at the decision instant; results cannot contain STALE_* or MARKET_CLOSED rejections.',
      'The daily-loss halt compares close d-1 with close d-2 and therefore applies on the session after a qualifying loss; this is stricter at the open than live M04.',
    ],
    limitations,
  };
}

/** Deterministic JSON for a run result: canonical key order, two-space indentation. */
export function serializeResult(result: RunResult): string {
  const canonical = canonicalJson(result as unknown as CanonicalValue);
  return `${JSON.stringify(JSON.parse(canonical) as unknown, null, 2)}\n`;
}
