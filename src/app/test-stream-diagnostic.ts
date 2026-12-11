import {
  createTestMarketStream,
  type SocketFactory,
} from '../infrastructure/alpaca/market-stream.js';
import { withSyntheticMonitorStore } from '../infrastructure/sqlite-monitor-store.js';
import { alpacaTestFeed, alpacaTestSymbol } from '../core/contracts/stream-sources.js';
import type { MonitorConfig } from '../config/monitor-config.js';
import type { ApplicationLogger } from '../infrastructure/logging/logger.js';
import { createMarketMonitor } from './market-monitor.js';
import { runStreamDiagnostic } from './stream-diagnostic.js';

export async function runTestStreamDiagnostic(
  config: MonitorConfig,
  credentials: { key: string; secret: string },
  logger: ApplicationLogger,
  signal: AbortSignal,
  connect?: SocketFactory,
) {
  const isolated = { ...config, symbols: [alpacaTestSymbol], condition: null };
  const { result, eligibilityCounts, channelCounts } = await withSyntheticMonitorStore(
    isolated,
    (open) =>
      runStreamDiagnostic(
        createMarketMonitor(
          isolated,
          createTestMarketStream(isolated, credentials, connect),
          open,
          logger,
        ),
        isolated.STREAM_DIAGNOSTIC_WINDOW_MS,
        signal,
      ),
  );
  return {
    testStreamStatus: result.status,
    testStreamAuthenticated: result.authenticatedSessions > 0,
    testStreamSubscribed: result.readySessions > 0,
    syntheticObservationsReceived: result.received - result.rejectedObservations,
    syntheticPersistenceHealthy: result.persistenceHealthy,
    committedSyntheticQuotes: channelCounts?.quotes,
    committedSyntheticTrades: channelCounts?.trades,
    eligibilityCounts,
    finalConnectionState: result.finalConnectionState,
    symbol: alpacaTestSymbol,
    feed: alpacaTestFeed,
    dataSource: 'SYNTHETIC_TEST_STREAM',
    actualIexVerification: 'NOT_PERFORMED_BY_TEST_DIAGNOSTIC',
  };
}
