import { ApplicationHost, type ApplicationResource } from './application-host.js';
import type { ApplicationConfig } from '../config/config.js';
import type { ApplicationLogger } from '../infrastructure/logging/logger.js';

export function composeApplication(
  config: ApplicationConfig,
  logger: ApplicationLogger,
  resources: readonly ApplicationResource[] = [],
): ApplicationHost {
  return new ApplicationHost(config, logger, resources);
}
