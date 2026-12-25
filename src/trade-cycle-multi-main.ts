import { composeProviders, composeRiskManagement } from './app/composition-root.js';
import { maxUniverseBytes } from './app/backtest-fetch-command.js';
import { runMultiCycleCommand } from './app/multi-cycle-command.js';
import { loadConfig, ConfigurationError } from './config/config.js';
import { loadProviderConfig } from './config/provider-config.js';
import { loadRiskConfig } from './config/risk-config.js';
import { loadStage2Config } from './config/stage2-config.js';
import { createStrategy } from './core/strategies/strategies.js';
import { validateSectors } from './core/universe/sectors.js';
import { validateUniverse } from './core/universe/universe.js';
import { createPaperOrderPort } from './infrastructure/alpaca/orders.js';
import { readJsonFile } from './infrastructure/backtest/files.js';
import { openStage2ExecutionStore } from './infrastructure/execution/sqlite-stage2-store.js';
import { createLogger } from './infrastructure/logging/logger.js';
import {
  openRiskDecisionStore,
  openRiskOwnerControl,
} from './infrastructure/risk/sqlite-decision-store.js';

// Loaded by src/trade-cycle-multi.ts only once a strategy is approved for Stage 2.
async function main() {
  const application = loadConfig();
  const stage2 = loadStage2Config();
  const provider = loadProviderConfig();
  const riskConfig = loadRiskConfig();
  const universe = validateUniverse(readJsonFile(stage2.universePath, maxUniverseBytes));
  if (universe.contentHash !== stage2.universeContentHash)
    throw new ConfigurationError('STAGE2_UNIVERSE_FILE does not match STAGE2_UNIVERSE_SHA256');
  const { sectors } = validateSectors(readJsonFile(stage2.sectorPath, maxUniverseBytes), universe);
  if (!provider.credentials)
    throw new ConfigurationError('Alpaca paper provider credentials are required');
  const providers = composeProviders(provider);
  if (!providers.brokerage || !providers.marketData || !providers.resource)
    throw new ConfigurationError('Both Alpaca readers are required');
  const store = openStage2ExecutionStore({
    path: stage2.execution.databasePath,
    maxBytes: stage2.execution.maxBytes,
    retentionDays: stage2.execution.retentionDays,
  });
  const storeOptions = {
    path: riskConfig.decisionDbPath,
    maxBytes: riskConfig.decisionDbMaxBytes,
    retentionDays: riskConfig.retentionDays,
  };
  const readStore = openRiskDecisionStore(storeOptions);
  const riskControl = openRiskOwnerControl(storeOptions);
  try {
    process.exitCode = await runMultiCycleCommand({
      brokerage: providers.brokerage,
      marketData: providers.marketData,
      orders: createPaperOrderPort({
        credentials: provider.credentials(),
        timeoutMs: provider.timeoutMs,
      }),
      providerResource: providers.resource,
      store,
      readDecision: (id) => readStore.readDecision(id),
      riskState: () => riskControl.status(),
      composeRisk: (evaluationTime) =>
        composeRiskManagement(riskConfig, application, createLogger(application), evaluationTime),
      policy: riskConfig,
      execution: stage2.execution,
      strategy: createStrategy(stage2.strategyId),
      universe: universe.symbols,
      sectors,
      now: () => new Date().toISOString(),
      write: (line) => {
        console.log(line);
      },
    });
  } finally {
    readStore.close();
    riskControl.close();
    store.close();
  }
}
main().catch((error: unknown) => {
  console.error(
    error instanceof ConfigurationError
      ? error.message
      : JSON.stringify({ error: 'Stage 2 cycle failed', category: 'unknown' }),
  );
  process.exitCode = 1;
});
