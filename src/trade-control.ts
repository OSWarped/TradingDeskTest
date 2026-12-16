import { runTradeControl } from './app/trading-control-command.js';
import { loadExecutionConfig } from './config/execution-config.js';
import { loadProviderConfig } from './config/provider-config.js';
import { createPaperOrderPort } from './infrastructure/alpaca/orders.js';
import { openExecutionStore } from './infrastructure/execution/sqlite-execution-store.js';
import { ConfigurationError } from './config/config.js';
import { composeProviders } from './app/composition-root.js';
async function main() {
  const config = loadExecutionConfig();
  const provider = loadProviderConfig();
  if (!provider.credentials)
    throw new ConfigurationError('Alpaca paper provider credentials are required');
  const providers = composeProviders(provider);
  const brokerage = providers.brokerage;
  // Only trade:status reads positions. Stop, resume and export must keep working
  // without the brokerage reader, so the owner's stop control never depends on it
  // (M06RR-04).
  const readPositions = () =>
    brokerage
      ? brokerage.getPositions()
      : Promise.reject(new ConfigurationError('Alpaca paper brokerage provider is required'));
  const store = openExecutionStore({
    path: config.databasePath,
    maxBytes: config.maxBytes,
    retentionDays: config.retentionDays,
  });
  await providers.resource?.initialize();
  try {
    process.exitCode = await runTradeControl(
      process.argv.slice(2),
      store,
      createPaperOrderPort({ credentials: provider.credentials(), timeoutMs: provider.timeoutMs }),
      readPositions,
      {
        write: (line) => {
          console.log(line);
        },
        now: () => new Date().toISOString(),
      },
    );
  } finally {
    await providers.resource?.dispose();
    store.close();
  }
}
main().catch((error: unknown) => {
  console.error(
    error instanceof ConfigurationError
      ? error.message
      : JSON.stringify({ error: 'Trade control failed', category: 'unknown' }),
  );
  process.exitCode = 1;
});
