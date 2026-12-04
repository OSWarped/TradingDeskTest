import { ApplicationHost, type ApplicationResource } from './application-host.js';
import type { ApplicationConfig } from '../config/config.js';
import type { ApplicationLogger } from '../infrastructure/logging/logger.js';
import type { ProviderConfig } from '../config/provider-config.js';
import type { BrokerageReader, MarketDataReader } from '../core/contracts/provider-readers.js';
import { createBrokerageReader, createMarketDataReader } from '../infrastructure/alpaca/readers.js';
import { AlpacaTransport } from '../infrastructure/alpaca/transport.js';
import { createOperationalServer } from '../infrastructure/operational-server.js';

export function composeOperationalApi(
  providers: ReadProviders,
  version: string,
): ApplicationResource {
  const server = createOperationalServer({ ...providers, version });
  return {
    name: 'operational-api',
    initialize: () =>
      new Promise<void>((resolve, reject) => {
        server.once('error', reject);
        server.listen(4174, '127.0.0.1', () => {
          server.removeListener('error', reject);
          resolve();
        });
      }),
    dispose: () =>
      new Promise<void>((resolve) => {
        const deadline = setTimeout(() => {
          server.closeAllConnections();
        }, 2000);
        deadline.unref();
        server.close(() => {
          clearTimeout(deadline);
          resolve();
        });
      }),
  };
}

export interface ReadProviders {
  readonly brokerage?: BrokerageReader;
  readonly marketData?: MarketDataReader;
  readonly resource?: ApplicationResource;
}

export function composeProviders(
  config: ProviderConfig,
  fetcher: typeof fetch = fetch,
): ReadProviders {
  if (!config.credentials) return {};
  const transport = new AlpacaTransport({
    credentials: config.credentials(),
    timeoutMs: config.timeoutMs,
    maxRetries: config.maxRetries,
    fetcher,
  });
  return {
    ...(config.brokerage ? { brokerage: createBrokerageReader(transport) } : {}),
    ...(config.marketData ? { marketData: createMarketDataReader(transport) } : {}),
    resource: {
      name: 'alpaca-readers',
      initialize: () => Promise.resolve(),
      dispose: () => {
        transport.close();
        return Promise.resolve();
      },
    },
  };
}

export function composeApplication(
  config: ApplicationConfig,
  logger: ApplicationLogger,
  resources: readonly ApplicationResource[] = [],
  providers: ReadProviders = {},
): ApplicationHost {
  return new ApplicationHost(
    config,
    logger,
    providers.resource ? [providers.resource, ...resources] : resources,
  );
}
