import type { ApplicationResource } from './application-host.js';
import type { MonitorConfig } from '../config/monitor-config.js';
import type {
  MarketObservation,
  MarketStream,
  MonitorStore,
  ObservationLoss,
  StreamState,
} from '../core/contracts/market-stream.js';
import type { ApplicationLogger } from '../infrastructure/logging/logger.js';
import { addLosses } from './observation-loss.js';
import { compareUtcTimestamps } from '../core/domain/utc-timestamp.js';
import { StorageError } from '../core/errors/storage-error.js';

export function createMarketMonitor(
  config: MonitorConfig,
  stream: MarketStream,
  openStore: () => MonitorStore,
  logger: ApplicationLogger,
) {
  const queue: MarketObservation[] = [];
  const abort = new AbortController();
  let store: MonitorStore | undefined;
  let loop: Promise<void> | undefined;
  let timer: ReturnType<typeof setInterval> | undefined;
  let scheduled: ReturnType<typeof setImmediate> | undefined;
  let state: StreamState = 'DISCONNECTED';
  let sessionStartedAt: number | undefined;
  let lastMessageAt: string | null = null;
  let latestObservedAt: string | null = null;
  let persistenceHealthy = true;
  let stopping = false;
  let authenticated = false;
  let subscriptions = 0;
  let reason: string | undefined;
  let queueHighWater = 0;
  let activeSession: string | undefined;
  const pendingLosses = new Map<string, ObservationLoss>();
  const counters = {
    messages: 0,
    received: 0,
    accepted: 0,
    persisted: 0,
    quotes: 0,
    trades: 0,
    rejectedFrames: 0,
    rejectedObservations: 0,
    duplicates: 0,
    late: 0,
    dropped: 0,
    recordedLoss: 0,
    unrecordedLoss: 0,
    uncertainPersistence: 0,
    historyOnly: 0,
    reconnects: 0,
    conditions: 0,
    readySessions: 0,
    authenticatedSessions: 0,
  };

  function discard(batch: readonly MarketObservation[]) {
    counters.dropped += batch.length;
    addLosses(pendingLosses, batch);
  }
  function persistLosses(operation: (losses: readonly ObservationLoss[]) => void) {
    const losses = [...pendingLosses.values()];
    pendingLosses.clear();
    const count = losses.reduce((sum, loss) => sum + loss.count, 0);
    try {
      operation(losses);
      counters.recordedLoss += count;
    } catch (error) {
      counters.unrecordedLoss += count;
      if (count) logger.error({ count }, 'Known observation loss could not be persisted');
      throw error;
    }
  }
  function endSession(reason: string, at: string) {
    const session = activeSession;
    activeSession = undefined;
    if (!store) return;
    const opened = store;
    persistLosses((losses) => {
      if (session) opened.sessionEnded(session, at, reason, losses);
      else opened.invalidate(config.symbols, reason, at, undefined, losses);
    });
  }
  function failPersistence(error: unknown) {
    const diagnostic = error instanceof StorageError ? error.diagnostic : { category: 'unknown' };
    persistenceHealthy = false;
    state = 'FAILED';
    reason = 'storage_failure';
    authenticated = false;
    subscriptions = 0;
    discard(queue.splice(0));
    if (activeSession || pendingLosses.size) {
      try {
        endSession('storage_failure', new Date().toISOString());
      } catch (metadataError) {
        logger.error(
          {
            storage:
              metadataError instanceof StorageError
                ? metadataError.diagnostic
                : { category: 'unknown' },
          },
          'Market monitor loss metadata could not be persisted',
        );
      }
    }
    abort.abort();
    logger.error({ storage: diagnostic }, 'Market monitor persistence failed');
  }
  function processBatch() {
    if (!store || !persistenceHealthy || !queue.length) return;
    const batch = queue.splice(0, config.MARKET_EVENT_BATCH_SIZE);
    try {
      const result = store.write(batch);
      counters.accepted += result.accepted;
      counters.persisted += result.accepted;
      counters.quotes += result.quotes;
      counters.trades += result.trades;
      counters.duplicates += result.duplicates;
      counters.late += result.late;
      counters.conditions += result.conditions;
      counters.historyOnly += result.historyOnly ?? 0;
      if (
        result.latestObservedAt &&
        (!latestObservedAt || compareUtcTimestamps(result.latestObservedAt, latestObservedAt) > 0)
      ) {
        latestObservedAt = result.latestObservedAt;
      }
    } catch (error) {
      if (error instanceof StorageError && error.diagnostic.outcomeUncertain === true)
        counters.uncertainPersistence += batch.length;
      else discard(batch);
      failPersistence(error);
    }
  }
  function schedule() {
    if (scheduled || stopping || abort.signal.aborted || !queue.length) return;
    scheduled = setImmediate(() => {
      scheduled = undefined;
      processBatch();
      schedule();
    });
  }
  const snapshot = () => ({
    state,
    reason,
    authenticated,
    subscriptions,
    symbols: config.symbols,
    ...counters,
    lastMessageAt,
    latestObservedAt,
    queueDepth: queue.length,
    queueHighWater,
    persistenceHealthy,
    sessionUptimeMs: sessionStartedAt === undefined ? null : Date.now() - sessionStartedAt,
  });
  const resource: ApplicationResource = {
    name: 'market-monitor',
    initialize() {
      const opened = openStore();
      store = opened;
      loop = Promise.resolve()
        .then(() =>
          stream.run(
            {
              state(next, session, detail) {
                if (!persistenceHealthy) return;
                if (next === 'DISCONNECTED' && activeSession !== session) return;
                state = next;
                reason = detail;
                try {
                  const now = new Date().toISOString();
                  if (next === 'CONNECTING') {
                    activeSession = session;
                    sessionStartedAt = Date.now();
                    opened.sessionStarted(session, now);
                  } else if (next === 'SUBSCRIBING') {
                    authenticated = true;
                    counters.authenticatedSessions++;
                  } else if (next === 'STREAMING') {
                    subscriptions = config.symbols.length;
                    counters.readySessions++;
                    opened.sessionReady(session, now);
                  } else if (next === 'DISCONNECTED') {
                    sessionStartedAt = undefined;
                    authenticated = false;
                    subscriptions = 0;
                    discard(queue.splice(0));
                    endSession(detail ?? 'disconnect', now);
                  } else if (next === 'RECONNECT_WAIT') counters.reconnects++;
                  if (next === 'FAILED')
                    logger.warn({ reason: detail }, 'Market monitor stream failed');
                } catch (error) {
                  failPersistence(error);
                }
              },
              message() {
                counters.messages++;
                lastMessageAt = new Date().toISOString();
              },
              rejected(observationCount = 0) {
                counters.rejectedFrames++;
                counters.rejectedObservations += observationCount;
                counters.received += observationCount;
              },
              observations(batch) {
                counters.received += batch.length;
                if (
                  stopping ||
                  abort.signal.aborted ||
                  queue.length + batch.length > config.MARKET_EVENT_QUEUE_CAPACITY
                ) {
                  discard(queue.splice(0));
                  discard(batch);
                  return false;
                }
                queue.push(...batch);
                queueHighWater = Math.max(queueHighWater, queue.length);
                schedule();
                return true;
              },
              discarded(batch) {
                counters.received += batch.length;
                discard(batch);
              },
              correction(symbol, detail = 'trade_correction') {
                // Discard queued history before establishing a new baseline after a correction.
                const dropped = queue.splice(0);
                discard(dropped);
                try {
                  persistLosses((losses) => {
                    opened.invalidate([symbol], detail, new Date().toISOString(), 'trade', losses);
                  });
                } catch (error) {
                  failPersistence(error);
                }
              },
            },
            abort.signal,
          ),
        )
        .catch(() => {
          if (!abort.signal.aborted) {
            state = 'FAILED';
            reason = 'stream_failure';
            discard(queue.splice(0));
            try {
              endSession(reason, new Date().toISOString());
            } catch (error) {
              failPersistence(error);
            }
            logger.error('Market monitor stopped after stream failure');
          }
        });
      timer = setInterval(() => {
        try {
          if (persistenceHealthy) {
            opened.prune(
              new Date(Date.now() - config.MARKET_EVENT_RETENTION_DAYS * 86_400_000).toISOString(),
              config.MARKET_EVENT_BATCH_SIZE,
            );
            const durable = opened.status(config.MARKET_STATE_STALE_AFTER_MS, Date.now());
            // Status logging intentionally excludes persisted price and event payloads.
            logger.info(
              { ...snapshot(), ...durable, latest: undefined, freshness: durable.freshness },
              'Market monitor status',
            );
          } else logger.warn(snapshot(), 'Market monitor degraded');
        } catch (error) {
          failPersistence(error);
        }
      }, config.MONITOR_STATUS_INTERVAL_MS);
      return Promise.resolve();
    },
    async dispose() {
      if (stopping) return;
      stopping = true;
      clearInterval(timer);
      if (scheduled) clearImmediate(scheduled);
      // One final transaction only; excess queued observations become part of the shutdown gap.
      processBatch();
      abort.abort();
      try {
        await loop;
        discard(queue.splice(0));
        if (activeSession || pendingLosses.size) {
          try {
            endSession('shutdown', new Date().toISOString());
          } catch (error) {
            failPersistence(error);
          }
        }
      } finally {
        store?.close();
        store = undefined;
      }
    },
  };
  return { resource, snapshot };
}
