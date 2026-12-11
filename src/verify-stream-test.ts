import { runTestStreamDiagnostic } from './app/test-stream-diagnostic.js';
import { ConfigurationError, loadConfig } from './config/config.js';
import { loadMonitorConfig } from './config/monitor-config.js';
import { loadProviderConfig } from './config/provider-config.js';
import { createLogger } from './infrastructure/logging/logger.js';

async function main() {
  const app = loadConfig();
  const providers = loadProviderConfig({
    MARKET_DATA_PROVIDER: 'ALPACA',
    ALPACA_API_KEY_ID: process.env.ALPACA_API_KEY_ID,
    ALPACA_API_SECRET_KEY: process.env.ALPACA_API_SECRET_KEY,
  });
  const config = loadMonitorConfig(providers, {
    STREAM_DIAGNOSTIC_WINDOW_MS: process.env.STREAM_DIAGNOSTIC_WINDOW_MS,
  });
  if (!providers.credentials) throw new ConfigurationError('Alpaca paper credentials are required');
  const abort = new AbortController();
  const finish = () => {
    abort.abort();
  };
  process.on('SIGINT', finish);
  process.on('SIGTERM', finish);
  try {
    const result = await runTestStreamDiagnostic(
      config,
      providers.credentials(),
      createLogger({ ...app, logLevel: 'silent' }),
      abort.signal,
    );
    console.log(JSON.stringify(result, null, 2));
    if (result.testStreamStatus !== 'VERIFIED')
      process.exitCode = result.testStreamStatus === 'INCONCLUSIVE' ? 2 : 1;
  } finally {
    process.off('SIGINT', finish);
    process.off('SIGTERM', finish);
  }
}

main().catch((error: unknown) => {
  console.error(
    error instanceof ConfigurationError ? error.message : 'Synthetic streaming diagnostic failed',
  );
  process.exitCode = 1;
});
