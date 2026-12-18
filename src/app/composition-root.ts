import { ApplicationHost, type ApplicationResource } from './application-host.js';
import type { ApplicationConfig } from '../config/config.js';
import type { ApplicationLogger } from '../infrastructure/logging/logger.js';
import type { ProviderConfig } from '../config/provider-config.js';
import type {
  AssetReader,
  BrokerageReader,
  MarketDataBatchReader,
  MarketDataReader,
} from '../core/contracts/provider-readers.js';
import {
  createAssetReader,
  createBrokerageReader,
  createMarketDataBatchReader,
  createMarketDataReader,
} from '../infrastructure/alpaca/readers.js';
import { AlpacaTransport } from '../infrastructure/alpaca/transport.js';
import type { MonitorConfig } from '../config/monitor-config.js';
import { createMarketStream } from '../infrastructure/alpaca/market-stream.js';
import { openMonitorStore } from '../infrastructure/sqlite-monitor-store.js';
import { createMarketMonitor } from './market-monitor.js';
import { randomUUID } from 'node:crypto';
import type { RiskConfig } from '../config/risk-config.js';
import { openRiskDecisionStore } from '../infrastructure/risk/sqlite-decision-store.js';
import { createRiskManagement } from './risk-management.js';

export function composeMonitor(
  config: MonitorConfig,
  providers: ProviderConfig,
  logger: ApplicationLogger,
  path?: string,
) {
  if (!config.MARKET_STREAM_ENABLED || !providers.credentials) return undefined;
  return createMarketMonitor(
    config,
    createMarketStream(config, providers.credentials()),
    () => openMonitorStore(config, path),
    logger,
  );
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

export interface UniverseReaders {
  readonly assets: AssetReader;
  readonly batch: MarketDataBatchReader;
  readonly resource: ApplicationResource;
}

/**
 * Compose the read-only readers the M10 universe build needs: the asset list
 * (brokerage) and batched daily bars (market data). Both providers must be
 * Alpaca; returns null when either is not configured.
 */
export function composeUniverseReaders(
  config: ProviderConfig,
  fetcher: typeof fetch = fetch,
): UniverseReaders | null {
  if (!config.credentials || !config.brokerage || !config.marketData) return null;
  const transport = new AlpacaTransport({
    credentials: config.credentials(),
    timeoutMs: config.timeoutMs,
    maxRetries: config.maxRetries,
    fetcher,
  });
  return {
    assets: createAssetReader(transport),
    batch: createMarketDataBatchReader(transport),
    resource: {
      name: 'alpaca-universe-readers',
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

/**
 * Compose the M04 risk decision service. Nothing in M04 starts it from
 * `main.ts`: it has no consumer until strategies (M05) and paper execution (M06)
 * are authorized. It places no orders.
 */
export function composeRiskManagement(
  config: RiskConfig,
  application: ApplicationConfig,
  logger: ApplicationLogger,
  /**
   * The instant the service evaluates at. Required: paper execution must pass
   * the provider clock, never fall back to wall time (M06RR-01, A0R-01).
   */
  now: () => string,
) {
  return createRiskManagement({
    policy: config,
    store: openRiskDecisionStore({
      path: config.decisionDbPath,
      maxBytes: config.decisionDbMaxBytes,
      retentionDays: config.retentionDays,
    }),
    executionMode: application.executionMode,
    now,
    newDecisionId: randomUUID,
    logger,
  });
}
