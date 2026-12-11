import { describe, expect, it, vi, afterEach } from 'vitest';
import { createMarketMonitor } from '../../src/app/market-monitor.js';
import { runStreamDiagnostic } from '../../src/app/stream-diagnostic.js';
import { composeApplication } from '../../src/app/composition-root.js';
import { loadConfig } from '../../src/config/config.js';
import { loadMonitorConfig } from '../../src/config/monitor-config.js';
import { loadProviderConfig } from '../../src/config/provider-config.js';
import type { CorrelationId, EventId } from '../../src/core/domain/identifiers.js';
import type {
  MarketObservation,
  MarketStream,
  MonitorStore,
  StreamCallbacks,
} from '../../src/core/contracts/market-stream.js';

const config = loadMonitorConfig(loadProviderConfig({}), {
  MARKET_STREAM_SYMBOLS: 'SPY',
  MARKET_EVENT_QUEUE_CAPACITY: '2',
  MARKET_EVENT_BATCH_SIZE: '1',
});
const logger = { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn(), fatal: vi.fn() };
const trade: MarketObservation = {
  kind: 'trade',
  id: 'event' as EventId,
  correlationId: 'session' as CorrelationId,
  identity: 'identity',
  sessionId: 'session',
  provider: 'alpaca',
  feed: 'iex',
  symbol: 'SPY',
  observedAt: '2025-01-01T00:00:00.000000001Z',
  receivedAt: '2025-01-01T00:00:00.000Z',
  tape: 'B',
  tradeId: '1',
  price: '1',
  size: '1',
  exchange: 'V',
  conditions: [],
};
const quote: MarketObservation = {
  ...trade,
  kind: 'quote',
  bid: '1',
  ask: '2',
  bidSize: '1',
  askSize: '1',
  bidExchange: 'V',
  askExchange: 'V',
};

function setup(mode: 'ready' | 'auth-failure' | 'subscription-failure' = 'ready') {
  const store = {
    sessionStarted: vi.fn(),
    sessionReady: vi.fn(),
    sessionEnded: vi.fn(),
    invalidate: vi.fn(),
    prune: vi.fn(),
    status: vi.fn<MonitorStore['status']>(() => ({})),
    close: vi.fn(),
    write: vi.fn<MonitorStore['write']>((batch) => ({
      accepted: batch.length,
      duplicates: 0,
      late: 0,
      conditions: 0,
      quotes: batch.filter((event) => event.kind === 'quote').length,
      trades: batch.filter((event) => event.kind === 'trade').length,
      latestObservedAt: batch.at(-1)?.observedAt ?? null,
    })),
  };
  let events!: StreamCallbacks;
  const stream: MarketStream = {
    run(callbacks, signal) {
      events = callbacks;
      callbacks.state('CONNECTING', 'session');
      callbacks.state('AUTHENTICATING', 'session');
      if (mode !== 'auth-failure') callbacks.state('SUBSCRIBING', 'session');
      if (mode !== 'ready') {
        callbacks.state('DISCONNECTED', 'session', mode);
        callbacks.state('FAILED', 'session', mode);
        return Promise.resolve();
      }
      callbacks.state('STREAMING', 'session');
      return new Promise((resolve) => {
        signal.addEventListener(
          'abort',
          () => {
            callbacks.state('DISCONNECTED', 'session', 'shutdown');
            callbacks.state('STOPPED', 'session');
            resolve();
          },
          { once: true },
        );
      });
    },
  };
  const monitor = createMarketMonitor(config, stream, () => store, logger);
  return { monitor, store, events: () => events };
}

afterEach(() => vi.useRealTimers());

describe('monitor lifecycle', () => {
  it('opens storage before stream startup and closes it after the bounded final batch', async () => {
    vi.useFakeTimers();
    const { monitor, store, events } = setup();
    const host = composeApplication(loadConfig({}), logger, [monitor.resource]);
    await host.start();
    expect(events().observations([trade, quote])).toBe(true);
    expect(store.write).not.toHaveBeenCalled();
    await host.stop();
    expect(store.write).toHaveBeenCalledExactlyOnceWith([trade]);
    expect(store.sessionEnded).toHaveBeenCalledWith('session', expect.any(String), 'shutdown', [
      {
        sessionId: 'session',
        symbol: 'SPY',
        kind: 'quote',
        count: 1,
        earliestObservedAt: quote.observedAt,
        latestObservedAt: quote.observedAt,
        earliestReceivedAt: quote.receivedAt,
        latestReceivedAt: quote.receivedAt,
      },
    ]);
    expect(store.close).toHaveBeenCalledOnce();
    expect(monitor.snapshot()).toMatchObject({ persisted: 1, dropped: 1, state: 'STOPPED' });
    expect(vi.getTimerCount()).toBe(0);
  });
  it('rejects an overflowing batch without admitting any of it', async () => {
    vi.useFakeTimers();
    const { monitor, store, events } = setup();
    await monitor.resource.initialize();
    expect(events().observations([trade, trade])).toBe(true);
    expect(events().observations([quote])).toBe(false);
    events().state('DISCONNECTED', 'session', 'queue_overflow');
    expect(store.sessionEnded).toHaveBeenCalledWith(
      'session',
      expect.any(String),
      'queue_overflow',
      expect.arrayContaining([
        expect.objectContaining({ count: 2 }),
        expect.objectContaining({ count: 1 }),
      ]),
    );
    expect(monitor.snapshot()).toMatchObject({
      received: 3,
      dropped: 3,
      queueDepth: 0,
      persisted: 0,
    });
    await monitor.resource.dispose();
  });
  it.each(['trade_correction', 'trade_cancellation'] as const)(
    'accounts for pending data on %s',
    async (detail) => {
      vi.useFakeTimers();
      const { monitor, store, events } = setup();
      await monitor.resource.initialize();
      expect(events().observations([trade, quote])).toBe(true);
      events().correction('SPY', detail);
      const call = store.invalidate.mock.calls[0];
      expect(call?.slice(0, 2)).toEqual([['SPY'], detail]);
      expect(call?.[4]).toMatchObject([
        { kind: 'trade', count: 1 },
        { kind: 'quote', count: 1 },
      ]);
      await monitor.resource.dispose();
      expect(monitor.snapshot()).toMatchObject({ dropped: 2, recordedLoss: 2, persisted: 0 });
      expect(store.sessionEnded).toHaveBeenCalledWith(
        'session',
        expect.any(String),
        'shutdown',
        [],
      );
    },
  );
  it('does not count loss as durable when recording a gap fails', async () => {
    vi.useFakeTimers();
    const { monitor, store, events } = setup();
    await monitor.resource.initialize();
    expect(events().observations([trade])).toBe(true);
    store.sessionEnded.mockImplementationOnce(() => {
      throw new Error('storage exhausted');
    });
    events().state('DISCONNECTED', 'session', 'invalid_frame');
    expect(monitor.snapshot()).toMatchObject({
      state: 'FAILED',
      dropped: 1,
      recordedLoss: 0,
      unrecordedLoss: 1,
      persistenceHealthy: false,
      persisted: 0,
    });
    await monitor.resource.dispose();
    expect(store.sessionEnded).toHaveBeenCalledOnce();
  });
  it('propagates initialization and cleanup failures to the host', async () => {
    const unavailable = createMarketMonitor(
      config,
      { run: vi.fn() },
      () => {
        throw new Error('database unavailable');
      },
      logger,
    );
    await expect(
      composeApplication(loadConfig({}), logger, [unavailable.resource]).start(),
    ).rejects.toThrow('database unavailable');
    const { monitor, store } = setup();
    const host = composeApplication(loadConfig({}), logger, [monitor.resource]);
    await host.start();
    store.close.mockImplementationOnce(() => {
      throw new Error('close failed');
    });
    await expect(host.stop()).rejects.toBeInstanceOf(AggregateError);
    expect(store.close).toHaveBeenCalledOnce();
  });
});

describe('stream diagnostic', () => {
  it.each([
    ['ready', 'VERIFIED', true, false],
    ['ready', 'INCONCLUSIVE', false, false],
    ['ready', 'FAILED', true, true],
    ['auth-failure', 'FAILED', false, false],
    ['subscription-failure', 'FAILED', false, false],
  ] as const)(
    'reports %s as %s based on committed data and cleans up',
    async (mode, status, observations, failure) => {
      vi.useFakeTimers();
      const { monitor, store, events } = setup(mode);
      if (failure)
        store.write.mockImplementation(() => {
          throw new Error('mock-secret');
        });
      const running = runStreamDiagnostic(monitor, 100, new AbortController().signal);
      await Promise.resolve();
      if (observations) expect(events().observations([trade, quote])).toBe(true);
      await vi.advanceTimersByTimeAsync(100);
      const summary = await running;
      expect(summary.status).toBe(status);
      expect(summary.persisted).toBe(status === 'VERIFIED' ? 2 : 0);
      expect(JSON.stringify(summary)).not.toContain('mock-secret');
      expect(store.close).toHaveBeenCalledOnce();
      expect(vi.getTimerCount()).toBe(0);
    },
  );
});
