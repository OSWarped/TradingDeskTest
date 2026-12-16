import { composeProviders, composeRiskManagement } from './app/composition-root.js';
import { runTradeCycleCommand } from './app/trade-cycle-command.js';
import { loadConfig, ConfigurationError } from './config/config.js';
import { loadExecutionConfig } from './config/execution-config.js';
import { loadProviderConfig } from './config/provider-config.js';
import { loadRiskConfig } from './config/risk-config.js';
import { createPaperOrderPort } from './infrastructure/alpaca/orders.js';
import { openExecutionStore } from './infrastructure/execution/sqlite-execution-store.js';
import { createLogger } from './infrastructure/logging/logger.js';
import {
  openRiskDecisionStore,
  openRiskOwnerControl,
} from './infrastructure/risk/sqlite-decision-store.js';
async function main() {
  const application = loadConfig();
  const execution = loadExecutionConfig();
  const provider = loadProviderConfig();
  const riskConfig = loadRiskConfig();
  if (!provider.credentials)
    throw new ConfigurationError('Alpaca paper provider credentials are required');
  const providers = composeProviders(provider);
  if (!providers.brokerage || !providers.marketData || !providers.resource)
    throw new ConfigurationError('Both Alpaca readers are required');
  const store = openExecutionStore({
    path: execution.databasePath,
    maxBytes: execution.maxBytes,
    retentionDays: execution.retentionDays,
  });
  const readStore = openRiskDecisionStore({
    path: riskConfig.decisionDbPath,
    maxBytes: riskConfig.decisionDbMaxBytes,
    retentionDays: riskConfig.retentionDays,
  });
  const riskControl = openRiskOwnerControl({
    path: riskConfig.decisionDbPath,
    maxBytes: riskConfig.decisionDbMaxBytes,
    retentionDays: riskConfig.retentionDays,
  });
  try {
    process.exitCode = await runTradeCycleCommand({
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
      execution,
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
      : JSON.stringify({ error: 'Trade cycle failed', category: 'unknown' }),
  );
  process.exitCode = 1;
});
