import {
  composeApplication,
  composeOperationalApi,
  composeProviders,
} from './app/composition-root.js';
import { ConfigurationError, loadConfig } from './config/config.js';
import { createLogger } from './infrastructure/logging/logger.js';
import { runProcessLifecycle } from './infrastructure/process-lifecycle.js';
import { loadProviderConfig } from './config/provider-config.js';

async function main(): Promise<void> {
  const config = loadConfig();
  const logger = createLogger(config);
  const providers = composeProviders(loadProviderConfig());
  await runProcessLifecycle(
    composeApplication(
      config,
      logger,
      process.argv.includes('--api') ? [composeOperationalApi(providers, '0.0.0')] : [],
      providers,
    ),
    config.shutdownTimeoutMs,
    logger,
  );
}

main().catch((error: unknown) => {
  console.error(error instanceof ConfigurationError ? error.message : 'Application startup failed');
  process.exitCode = 1;
});
