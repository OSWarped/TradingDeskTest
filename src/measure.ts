import { composeProviders } from './app/composition-root.js';
import { runMeasurementCommand, type MeasurementSources } from './app/measurement-command.js';
import { validateBacktestPath } from './config/backtest-paths.js';
import { ConfigurationError } from './config/config.js';
import { loadExecutionConfig } from './config/execution-config.js';
import { loadMeasurementDbPath } from './config/measurement-config.js';
import { loadProviderConfig } from './config/provider-config.js';
import { loadRiskConfig } from './config/risk-config.js';
import { liveStrategy } from './core/strategies/strategies.js';
import { writeRunFiles } from './infrastructure/backtest/files.js';
import { openMeasurementStore } from './infrastructure/measurement/sqlite-measurement-store.js';
import { readTradingSnapshot } from './infrastructure/measurement/trading-snapshot.js';

// Owner-invoked entry point (M07). See src/app/measurement-command.ts.
async function main() {
  const path = loadMeasurementDbPath();
  let dispose: (() => Promise<void>) | undefined;
  const sources = (): MeasurementSources => {
    const execution = loadExecutionConfig();
    const risk = loadRiskConfig();
    const providers = composeProviders(loadProviderConfig());
    if (!providers.brokerage || !providers.marketData)
      throw new ConfigurationError('Both Alpaca paper readers are required');
    dispose = () => providers.resource?.dispose() ?? Promise.resolve();
    const strategy = liveStrategy();
    return {
      brokerage: providers.brokerage,
      marketData: providers.marketData,
      snapshot: () =>
        readTradingSnapshot({
          executionDbPath: execution.databasePath,
          riskDbPath: risk.decisionDbPath,
          workPath: path,
        }),
      settings: {
        strategyId: strategy.id,
        strategyVersion: strategy.version,
        parameters: strategy.parameters,
        budgetUsd: execution.strategyBudgetUsd,
        limitBandBps: execution.limitBandBps,
        maxPositionPct: risk.policy.maxPositionPct,
        cashReservePct: risk.policy.cashReservePct,
        riskConfigHash: risk.configHash,
      },
    };
  };
  const store = openMeasurementStore({ path });
  try {
    process.exitCode = await runMeasurementCommand(
      process.argv.slice(2),
      {
        write: (line) => {
          console.log(line);
        },
        now: () => new Date().toISOString(),
      },
      { store, sources, validatePath: validateBacktestPath, writeReport: writeRunFiles },
    );
  } finally {
    store.close();
    await dispose?.();
  }
}
main().catch((error: unknown) => {
  console.error(
    error instanceof ConfigurationError
      ? error.message
      : JSON.stringify({ error: 'Measurement failed', category: 'unknown' }),
  );
  process.exitCode = 1;
});
