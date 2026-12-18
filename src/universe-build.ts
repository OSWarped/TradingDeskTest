import { composeUniverseReaders } from './app/composition-root.js';
import { defaultUniverseBuildDeps, runUniverseBuildCommand } from './app/universe-build-command.js';
import { ConfigurationError, loadConfig } from './config/config.js';
import { loadProviderConfig } from './config/provider-config.js';

// Owner-invoked entry point (M10 P1). See src/app/universe-build-command.ts.
async function main(): Promise<void> {
  loadConfig();
  const readers = composeUniverseReaders(loadProviderConfig());
  if (!readers)
    throw new ConfigurationError(
      'Set BROKERAGE_PROVIDER and MARKET_DATA_PROVIDER to ALPACA for universe:build',
    );
  const cancel = new AbortController();
  const abort = () => {
    cancel.abort();
  };
  process.on('SIGINT', abort);
  process.on('SIGTERM', abort);
  try {
    await readers.resource.initialize();
    process.exitCode = await runUniverseBuildCommand(
      process.argv.slice(2),
      {
        write: (line) => {
          console.log(line);
        },
      },
      defaultUniverseBuildDeps(readers.assets, readers.batch, cancel.signal),
    );
  } finally {
    await readers.resource.dispose();
    process.off('SIGINT', abort);
    process.off('SIGTERM', abort);
  }
}

main().catch((error: unknown) => {
  console.error(
    error instanceof ConfigurationError
      ? error.message
      : JSON.stringify({ error: 'Universe build failed', category: 'unknown' }),
  );
  process.exitCode = 1;
});
