import { runTradeControl } from './app/trading-control-command.js';
import { loadExecutionConfig } from './config/execution-config.js';
import { loadProviderConfig } from './config/provider-config.js';
import { createPaperOrderPort } from './infrastructure/alpaca/orders.js';
import { openExecutionStore } from './infrastructure/execution/sqlite-execution-store.js';
import { ConfigurationError } from './config/config.js';
async function main() {
  const config = loadExecutionConfig();
  const provider = loadProviderConfig();
  if (!provider.credentials)
    throw new ConfigurationError('Alpaca paper provider credentials are required');
  const store = openExecutionStore({
    path: config.databasePath,
    maxBytes: config.maxBytes,
    retentionDays: config.retentionDays,
  });
  try {
    process.exitCode = await runTradeControl(
      process.argv.slice(2),
      store,
      createPaperOrderPort({ credentials: provider.credentials() }),
      {
        write: (line) => {
          console.log(line);
        },
        now: () => new Date().toISOString(),
      },
    );
  } finally {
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
