import { composeApplication, composeMonitor, composeProviders } from './app/composition-root.js';
import { ConfigurationError, loadConfig } from './config/config.js';
import { createLogger } from './infrastructure/logging/logger.js';
import { runProcessLifecycle } from './infrastructure/process-lifecycle.js';
import { loadProviderConfig } from './config/provider-config.js';
import { loadMonitorConfig } from './config/monitor-config.js';

async function main(): Promise<void> {
  const config = loadConfig();
  const logger = createLogger(config);
  const providerConfig = loadProviderConfig();
  const monitoring = composeMonitor(loadMonitorConfig(providerConfig), providerConfig, logger);
  const providers = composeProviders(providerConfig);
  await runProcessLifecycle(
    composeApplication(config, logger, monitoring ? [monitoring.resource] : [], providers),
    config.shutdownTimeoutMs,
    logger,
  );
}

main().catch((error: unknown) => {
  console.error(error instanceof ConfigurationError ? error.message : 'Application startup failed');
  process.exitCode = 1;
});
