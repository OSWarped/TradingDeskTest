import { Decimal } from '../money/decimal.js';
import type { RunResult } from './backtest.js';
import type { Metrics } from './metrics.js';

/**
 * Human summary of a run (M05 §3.7). Deterministic: it is rendered only from
 * the result, which already carries every number at fixed precision.
 */

function percent(value: string | null): string {
  if (value === null) return 'n/a';
  return `${Decimal.parse(value).multiply(Decimal.parse('100')).rescale(2, 'HALF_EVEN').toString()}%`;
}

function ratio(value: string | null): string {
  return value === null ? 'n/a' : Decimal.parse(value).rescale(2, 'HALF_EVEN').toString();
}

function row(name: string, metrics: Metrics): string {
  return `| ${name} | ${metrics.endEquity} | ${percent(metrics.totalReturn)} | ${percent(metrics.annualizedReturn)} | ${percent(metrics.annualizedVolatility)} | ${ratio(metrics.sharpe)} | ${percent(metrics.maxDrawdown)} | ${metrics.trades} | ${metrics.totalFees} | ${percent(metrics.averageExposure)} |`;
}

export function renderReport(result: RunResult): string {
  const { manifest } = result;
  const rejected = new Map<string, number>();
  for (const rejection of result.strategy.engine.rejections)
    for (const reason of rejection.reasons) rejected.set(reason, (rejected.get(reason) ?? 0) + 1);
  const lines = [
    `# Backtest ${result.runId}: ${manifest.strategy.id}`,
    '',
    manifest.period.holdout
      ? '**HOLDOUT RUN.** This run uses the reserved holdout period.'
      : 'Development run (holdout period excluded).',
    '',
    '## Manifest',
    '',
    `- Period: ${manifest.period.from} to ${manifest.period.to}`,
    `- Strategy: ${manifest.strategy.id} v${manifest.strategy.version} ${Object.entries(
      manifest.strategy.parameters,
    )
      .map(([key, value]) => `${key}=${value}`)
      .join(' ')}`,
    `- Dataset: ${manifest.dataset.contentHash} (${manifest.dataset.provider}/${manifest.dataset.feed}, adjustment=${manifest.dataset.adjustment}, holdout from ${manifest.dataset.holdoutStart})`,
    `- Risk policy: ${manifest.policy.policyVersion} ${manifest.policy.configHash}`,
    `- Starting cash: $${manifest.initialCash}; benchmark: buy-and-hold ${manifest.benchmarkSymbol}`,
    `- Fill model: ${manifest.fillModel}, limit band ${manifest.limitBandBps} bps`,
    `- Engine: ${manifest.engineVersion}; code: ${manifest.codeVersion}`,
    '',
    '## Results',
    '',
    '| Series | End equity | Total return | Annualized | Volatility | Sharpe | Max drawdown | Trades | Fees | Avg exposure |',
    '| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |',
    row(`${manifest.strategy.id} (risk-gated)`, result.strategy.metrics),
    row(`Buy-and-hold ${manifest.benchmarkSymbol}`, result.benchmark.metrics),
    row(`Policy-capped buy-and-hold ${manifest.benchmarkSymbol}`, result.cappedBenchmark.metrics),
    row('Cash', result.cash.metrics),
    '',
    `Maximum drawdown of the strategy: ${result.strategy.metrics.maxDrawdownPeakDate ?? 'n/a'} to ${result.strategy.metrics.maxDrawdownTroughDate ?? 'n/a'}.`,
    '',
    '## Risk decisions',
    '',
    `- Approved: ${result.strategy.engine.decisions.approved}; rejected: ${result.strategy.engine.decisions.rejected}`,
    `- Rejections by reason: ${
      rejected.size === 0
        ? 'none'
        : [...rejected.entries()]
            .sort(([a], [b]) => (a < b ? -1 : 1))
            .map(([reason, count]) => `${reason} ${String(count)}`)
            .join(', ')
    }`,
    `- Kill switch latched: ${result.strategy.engine.riskState.killSwitchLatched ? `yes, on ${result.strategy.engine.riskState.latchedOn ?? 'n/a'} (never re-armed in a backtest)` : 'no'}`,
    `- Unfilled (expired) orders: ${String(result.strategy.engine.expired.length)}`,
    `- Sells skipped because costs could make cash negative: ${String(result.strategy.engine.skippedCosts.length)}`,
    `- Policy caps: max position ${result.policyLimits.maxPositionPct}%; cash reserve ${result.policyLimits.cashReservePct}%`,
    `- Capped targets: ${String(result.strategy.engine.targets.filter((target) => target.capped).length)} of ${String(result.strategy.engine.targets.length)}`,
    `- First target requested/effective weights: ${
      result.strategy.engine.targets[0] === undefined
        ? 'none'
        : `${JSON.stringify(result.strategy.engine.targets[0].weights)} / ${JSON.stringify(result.strategy.engine.targets[0].effectiveWeights)}`
    }`,
    '',
    '## Self-check',
    '',
    `- ${result.selfCheck.outcome}: ${result.selfCheck.description}`,
    '',
    '## Data quality',
    '',
    `- Missing bars in the period: ${Object.entries(result.dataQuality.gaps)
      .map(([symbol, count]) => `${symbol} ${count}`)
      .join(', ')}`,
    `- Daily moves above 25%: ${result.dataQuality.largeMovesTotal}`,
    `- Symbols starting more than 10 calendar days late: ${
      result.dataQuality.lateStartingSymbols.length === 0
        ? 'none'
        : result.dataQuality.lateStartingSymbols
            .map(
              (finding) =>
                `${finding.symbol} requested ${finding.requestedStart}, first bar ${finding.firstBar}`,
            )
            .join('; ')
    }`,
    '',
    '## Simulation notes',
    '',
    ...result.simulationNotes.map((note) => `- ${note}`),
    '',
    '## Limitations',
    '',
    ...result.limitations.map((limitation) => `- ${limitation}`),
    '',
  ];
  return lines.join('\n');
}
