import { composeProviders } from './app/composition-root.js';
import { verifyConnectivity } from './app/connectivity-diagnostic.js';
import { ConfigurationError, loadConfig } from './config/config.js';
import { loadProviderConfig } from './config/provider-config.js';
import { AlpacaError } from './infrastructure/alpaca/transport.js';

async function main(): Promise<void> {
  loadConfig();
  const config = loadProviderConfig();
  const { brokerage, marketData, resource } = composeProviders(config);
  if (!brokerage || !marketData || !resource) {
    throw new ConfigurationError(
      'Set BROKERAGE_PROVIDER and MARKET_DATA_PROVIDER to ALPACA for this diagnostic',
    );
  }
  const cancel = new AbortController();
  const abort = () => {
    cancel.abort();
  };
  process.on('SIGINT', abort);
  process.on('SIGTERM', abort);
  try {
    await resource.initialize();
    const summary = await verifyConnectivity(
      brokerage,
      marketData,
      config.verifySymbol,
      cancel.signal,
    );
    console.log(JSON.stringify(summary, null, 2));
    if (!summary.quoteObservedAt || !summary.tradeObservedAt || summary.barCount === 0) {
      console.error(
        'Alpaca responded, but the fixture did not produce a quote, trade, and historical bar sample',
      );
      process.exitCode = 1;
    }
  } finally {
    await resource.dispose();
    process.off('SIGINT', abort);
    process.off('SIGTERM', abort);
  }
}

main().catch((error: unknown) => {
  if (error instanceof ConfigurationError || error instanceof AlpacaError)
    console.error(error.message);
  else console.error('Alpaca verification failed');
  process.exitCode = 1;
});
