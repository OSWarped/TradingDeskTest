import { validateBacktestPath } from '../config/backtest-paths.js';
import { runBacktest, serializeResult } from '../core/backtest/backtest.js';
import { validateDataset } from '../core/backtest/dataset.js';
import { renderReport } from '../core/backtest/report.js';
import { Decimal } from '../core/money/decimal.js';
import { validatePolicy } from '../core/risk/policy.js';
import { createStrategy, strategyIds } from '../core/strategies/strategies.js';
import {
  maxDatasetBytes,
  maxPolicyBytes,
  readJsonFile,
  writeRunFiles,
} from '../infrastructure/backtest/files.js';
import { isCalendarDate } from '../core/backtest/dataset.js';
import { failure, parseFlags } from './backtest-arguments.js';

/**
 * Owner-invoked backtest (M05 §3.7). No network, clock or environment: every
 * input is a file or a flag, and the result is a pure function of them.
 *
 *   backtest:run --dataset <file> --policy <file> --strategy <S-HOLD|S-TREND|S-REBAL>
 *                --out <dir> [--param key=value]... [--from YYYY-MM-DD] [--to YYYY-MM-DD]
 *                [--holdout] [--cash 100000.00] [--limit-band-bps 50] [--benchmark SPY]
 *
 * Exit codes: 2 usage, 1 failure (`{error, category}`), 0 success.
 */

/** Owner selections CASH, FILL (limit band) and BENCH. */
export const runDefaults = { cash: '100000.00', limitBandBps: '50', benchmark: 'SPY' } as const;

export interface RunCommandIo {
  readonly write: (line: string) => void;
}

export interface RunCommandDeps {
  readonly readJson: (path: string, maxBytes: number) => unknown;
  readonly writeRun: (
    directory: string,
    runId: string,
    files: Readonly<Record<string, string>>,
  ) => void;
  readonly validatePath: (value: string, option: string) => string;
  readonly codeVersion: string;
}

export const defaultRunDeps = (codeVersion: string): RunCommandDeps => ({
  readJson: readJsonFile,
  writeRun: writeRunFiles,
  validatePath: (value, option) => validateBacktestPath(value, option),
  codeVersion,
});

const usage = `Usage: backtest:run --dataset <file> --policy <file> --strategy <${strategyIds.join('|')}> --out <dir> [--param key=value]... [--from YYYY-MM-DD] [--to YYYY-MM-DD] [--holdout] [--cash <usd>] [--limit-band-bps <bps>] [--benchmark <symbol>]`;

class UsageError extends Error {}

function parameters(values: readonly string[]): Record<string, string> {
  const result: Record<string, string> = {};
  for (const value of values) {
    const separator = value.indexOf('=');
    if (separator < 1) throw new UsageError();
    const key = value.slice(0, separator);
    if (key in result) throw new UsageError();
    result[key] = value.slice(separator + 1);
  }
  return result;
}

export function runBacktestCommand(
  args: readonly string[],
  io: RunCommandIo,
  deps: RunCommandDeps,
): number {
  const flags = parseFlags(args, {
    values: [
      '--dataset',
      '--policy',
      '--strategy',
      '--out',
      '--from',
      '--to',
      '--cash',
      '--limit-band-bps',
      '--benchmark',
    ],
    repeatable: ['--param'],
    booleans: ['--holdout'],
  });
  const dataset = flags?.values.get('--dataset');
  const policyPath = flags?.values.get('--policy');
  const strategyId = flags?.values.get('--strategy');
  const out = flags?.values.get('--out');
  if (!flags || !dataset || !policyPath || !strategyId || !out) {
    io.write(usage);
    return 2;
  }
  const from = flags.values.get('--from');
  const to = flags.values.get('--to');
  let overrides: Record<string, string>;
  let cash: Decimal;
  let band: Decimal;
  try {
    if ((from !== undefined && !isCalendarDate(from)) || (to !== undefined && !isCalendarDate(to)))
      throw new UsageError();
    overrides = parameters(flags.repeated.get('--param') ?? []);
    cash = Decimal.parse(flags.values.get('--cash') ?? runDefaults.cash);
    band = Decimal.parse(flags.values.get('--limit-band-bps') ?? runDefaults.limitBandBps);
  } catch {
    io.write(usage);
    return 2;
  }

  try {
    const datasetFile = deps.validatePath(dataset, '--dataset');
    const policyFile = deps.validatePath(policyPath, '--policy');
    const outDirectory = deps.validatePath(out, '--out');
    const validated = validateDataset(deps.readJson(datasetFile, maxDatasetBytes), {
      requireHash: true,
    });
    const policy = validatePolicy(deps.readJson(policyFile, maxPolicyBytes));
    const strategy = createStrategy(strategyId, overrides);
    const result = runBacktest({
      dataset: validated,
      policy,
      strategy,
      benchmarkSymbol: flags.values.get('--benchmark') ?? runDefaults.benchmark,
      initialCash: cash,
      limitBandBps: band,
      ...(from === undefined ? {} : { from }),
      ...(to === undefined ? {} : { to }),
      holdout: flags.booleans.has('--holdout'),
      codeVersion: deps.codeVersion,
    });
    deps.writeRun(outDirectory, result.runId, {
      'result.json': serializeResult(result),
      'report.md': renderReport(result),
    });
    io.write(
      JSON.stringify({
        runId: result.runId,
        strategy: result.manifest.strategy.id,
        holdout: result.manifest.period.holdout,
        selfCheck: result.selfCheck.outcome,
      }),
    );
    return 0;
  } catch (error) {
    io.write(failure('Backtest failed', error));
    return 1;
  }
}
