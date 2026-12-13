import { composeProviders } from './app/composition-root.js';
import { defaultFetchDeps, runFetchCommand } from './app/backtest-fetch-command.js';
import { ConfigurationError, loadConfig } from './config/config.js';
import { loadProviderConfig } from './config/provider-config.js';

// Owner-invoked entry point (M05). See src/app/backtest-fetch-command.ts.
async function main(): Promise<void> {
  loadConfig();
  const { marketData, resource } = composeProviders(loadProviderConfig());
  if (!marketData || !resource)
    throw new ConfigurationError('Set MARKET_DATA_PROVIDER to ALPACA for backtest:fetch');
  const cancel = new AbortController();
  const abort = () => {
    cancel.abort();
  };
  process.on('SIGINT', abort);
  process.on('SIGTERM', abort);
  try {
    await resource.initialize();
    process.exitCode = await runFetchCommand(
      process.argv.slice(2),
      {
        write: (line) => {
          console.log(line);
        },
      },
      defaultFetchDeps(marketData, cancel.signal),
    );
  } finally {
    await resource.dispose();
    process.off('SIGINT', abort);
    process.off('SIGTERM', abort);
  }
}

main().catch((error: unknown) => {
  console.error(
    error instanceof ConfigurationError
      ? error.message
      : JSON.stringify({ error: 'Backtest fetch failed', category: 'unknown' }),
  );
  process.exitCode = 1;
});
