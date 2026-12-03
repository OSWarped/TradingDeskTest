import { composeApplication } from './app/composition-root.js';
import { ConfigurationError, loadConfig } from './config/config.js';
import { createLogger } from './infrastructure/logging/logger.js';
import { runProcessLifecycle } from './infrastructure/process-lifecycle.js';

async function main(): Promise<void> {
  const config = loadConfig();
  const logger = createLogger(config);
  await runProcessLifecycle(composeApplication(config, logger), config.shutdownTimeoutMs, logger);
}

main().catch((error: unknown) => {
  console.error(error instanceof ConfigurationError ? error.message : 'Application startup failed');
  process.exitCode = 1;
});
