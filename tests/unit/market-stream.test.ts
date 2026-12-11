import { EventEmitter } from 'node:events';
import type WebSocket from 'ws';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { loadProviderConfig } from '../../src/config/provider-config.js';
import { loadMonitorConfig } from '../../src/config/monitor-config.js';
import type { StreamCallbacks } from '../../src/core/contracts/market-stream.js';
import { createMarketStream } from '../../src/infrastructure/alpaca/market-stream.js';
import { createMarketMonitor } from '../../src/app/market-monitor.js';
import { runStreamDiagnostic } from '../../src/app/stream-diagnostic.js';
import { runTestStreamDiagnostic } from '../../src/app/test-stream-diagnostic.js';
import { decodeFrame, normalizeFrame } from '../../src/infrastructure/alpaca/stream-events.js';
import { openMonitorStore } from '../../src/infrastructure/sqlite-monitor-store.js';
import { createLogger } from '../../src/infrastructure/logging/logger.js';
import { loadConfig } from '../../src/config/config.js';
import { DatabaseSync } from 'node:sqlite';
import { mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const providers = loadProviderConfig({
  MARKET_DATA_PROVIDER: 'ALPACA',
  ALPACA_API_KEY_ID: 'mock-key',
  ALPACA_API_SECRET_KEY: 'mock-secret',
});
const config = loadMonitorConfig(providers, {
  MARKET_STREAM_ENABLED: 'true',
  MARKET_STREAM_SYMBOLS: ' spy,SPY ',
  STREAM_RECONNECT_INITIAL_MS: '10',
  STREAM_RECONNECT_MAX_MS: '10',
  STREAM_RECONNECT_MAX_ATTEMPTS: '1',
});

class Socket extends EventEmitter {
  readyState = 0;
  readonly sent: string[] = [];
  open() {
    this.readyState = 1;
    this.emit('open');
  }
  send(text: string) {
    this.sent.push(text);
  }
  terminate() {
    this.disconnect();
  }
  disconnect() {
    if (this.readyState === 3) return;
    this.readyState = 3;
    this.emit('close');
  }
  frame(text: string) {
    this.emit('message', Buffer.from(text), false);
  }
}
const ackConnection = '[{"T":"success","msg":"connected"}]';
const ackAuth = '[{"T":"success","msg":"authenticated"}]';
const ackSubscription =
  '[{"T":"subscription","quotes":["SPY"],"trades":["SPY"],"bars":[],"corrections":["SPY"],"cancelErrors":["SPY"]}]';
const trade =
  '{"T":"t","S":"SPY","i":90071992547409931,"x":"V","p":1.000000000000000000001,"s":1,"c":["@"],"t":"2025-01-02T15:00:00.123456789Z","z":"B"}';
const quote =
  '{"T":"q","S":"SPY","bp":0,"ap":1.000000000000000000002,"bs":0,"as":1,"bx":"V","ax":"V","c":[],"t":"2025-01-02T15:00:00.123456790Z","z":"B"}';

function setup() {
  const sockets: Socket[] = [];
  const connect = vi.fn<(url: string, options: WebSocket.ClientOptions) => WebSocket>(() => {
    const socket = new Socket();
    sockets.push(socket);
    return socket as unknown as WebSocket;
  });
  const callbacks = {
    state: vi.fn<StreamCallbacks['state']>(),
    message: vi.fn(),
    rejected: vi.fn(),
    observations: vi.fn<StreamCallbacks['observations']>().mockReturnValue(true),
    correction: vi.fn(),
  };
  const abort = new AbortController();
  const stream = createMarketStream(config, { key: 'mock-key', secret: 'mock-secret' }, connect);
  const running = stream.run(callbacks, abort.signal);
  function current() {
    const socket = sockets.at(-1);
    if (!socket) throw new Error('Missing fake socket');
    return socket;
  }
  return { sockets, current, connect, callbacks, abort, running, stream };
}
function ready(socket: Socket) {
  socket.open();
  socket.frame(ackConnection);
  socket.frame(ackAuth);
  socket.frame(ackSubscription);
}

afterEach(() => vi.useRealTimers());

describe('owner test stream diagnostic', () => {
  it('keeps the test symbol and feed out of operational configuration and storage', () => {
    const factory = vi.fn<() => WebSocket>();
    expect(() => loadMonitorConfig(providers, { MARKET_STREAM_SYMBOLS: 'FAKEPACA' })).toThrow();
    expect(() => loadMonitorConfig(providers, { MARKET_STREAM_FEED: 'test' })).toThrow();
    expect(() =>
      createMarketStream(
        { ...config, symbols: ['FAKEPACA'] },
        { key: 'mock-key', secret: 'mock-secret' },
        factory,
      ),
    ).toThrow();
    expect(factory).not.toHaveBeenCalled();
    const store = openMonitorStore(config, ':memory:');
    try {
      const { observations } = normalizeFrame(
        decodeFrame(`[${trade.replace('SPY', 'FAKEPACA')}]`),
        new Set(['FAKEPACA']),
        'synthetic-session',
        new Date().toISOString(),
        'test',
      );
      expect(observations[0]).toMatchObject({
        provider: 'alpaca',
        feed: 'test',
        symbol: 'FAKEPACA',
        price: '1.000000000000000000001',
        observedAt: '2025-01-02T15:00:00.123456789Z',
      });
      expect(() => store.write(observations)).toThrow('Monitoring storage operation failed');
      expect(store.status(100, Date.now()).observations).toBe(0);
    } finally {
      store.close();
    }
  });

  it.each([
    ['valid', 'VERIFIED', true, true, 1],
    ['empty', 'INCONCLUSIVE', true, true, 0],
    ['authentication rejected', 'FAILED', false, false, 0],
    ['wrong subscription', 'FAILED', true, false, 0],
  ] as const)(
    'handles %s, reports durable counts, and cleans up before returning',
    async (scenario, status, authenticated, subscribed, persisted) => {
      vi.useFakeTimers();
      const directory = mkdtempSync(join(tmpdir(), 'operational-isolation-test-'));
      const operationalPath = join(directory, 'market.db');
      openMonitorStore(config, operationalPath).close();
      const before = readFileSync(operationalPath);
      const temporary = () =>
        readdirSync(tmpdir()).filter((name) => name.startsWith('tradingdesk-synthetic-stream-'));
      const existing = new Set(temporary());
      const socket = new Socket();
      let notifyConnection!: () => void;
      const connected = new Promise<void>((resolve) => {
        notifyConnection = resolve;
      });
      const factory = vi.fn<(url: string, options: WebSocket.ClientOptions) => WebSocket>(() => {
        notifyConnection();
        return socket as unknown as WebSocket;
      });
      const stop = new AbortController();
      try {
        const diagnostic = runTestStreamDiagnostic(
          {
            ...config,
            MARKET_DB_PATH: operationalPath,
            STREAM_DIAGNOSTIC_WINDOW_MS: 100,
          },
          { key: 'mock-key', secret: 'mock-secret' },
          createLogger(loadConfig({ LOG_LEVEL: 'silent' })),
          stop.signal,
          factory,
        );
        await connected;
        const created = temporary().filter((name) => !existing.has(name));
        expect(created).toHaveLength(1);
        expect(factory).toHaveBeenCalledExactlyOnceWith(
          'wss://stream.data.alpaca.markets/v2/test',
          expect.objectContaining({
            followRedirects: false,
            maxPayload: 262144,
            perMessageDeflate: false,
          }),
        );
        socket.open();
        expect(socket.sent).toEqual([]);
        socket.frame(ackConnection);
        if (scenario === 'authentication rejected') {
          socket.frame('[{"T":"error","code":402,"msg":"mock-secret"}]');
          expect(socket.sent).toHaveLength(1);
        } else {
          socket.frame(ackAuth);
          expect(socket.sent[1]).toBe(
            '{"action":"subscribe","quotes":["FAKEPACA"],"trades":["FAKEPACA"]}',
          );
          socket.frame(
            scenario === 'wrong subscription'
              ? ackSubscription
              : ackSubscription.replaceAll('SPY', 'FAKEPACA'),
          );
          if (scenario === 'valid')
            socket.frame(
              `[${quote.replace('SPY', 'FAKEPACA')},${trade.replace('SPY', 'FAKEPACA')}]`,
            );
        }
        await vi.advanceTimersByTimeAsync(100);
        const result = await diagnostic;
        expect(result).toMatchObject({
          testStreamStatus: status,
          testStreamAuthenticated: authenticated,
          testStreamSubscribed: subscribed,
          committedSyntheticQuotes: persisted,
          committedSyntheticTrades: persisted,
          eligibilityCounts: persisted ? [{ eligibility: 'HISTORY_ONLY', count: 2 }] : [],
          actualIexVerification: 'NOT_PERFORMED_BY_TEST_DIAGNOSTIC',
          dataSource: 'SYNTHETIC_TEST_STREAM',
        });
        expect(JSON.stringify(result)).not.toMatch(/mock-(key|secret)/);
        expect(socket.readyState).toBe(3);
        expect(socket.listenerCount('message')).toBe(0);
        expect(vi.getTimerCount()).toBe(0);
        expect(temporary()).not.toContain(created[0]);
        expect(readFileSync(operationalPath)).toEqual(before);
      } finally {
        stop.abort();
        rmSync(directory, { recursive: true, force: true });
      }
    },
  );
});

it('persists real adapter output during a bounded mocked diagnostic and closes the file', async () => {
  vi.useFakeTimers();
  const directory = mkdtempSync(join(tmpdir(), 'stream-diagnostic-test-'));
  const path = join(directory, 'diagnostic.db');
  const socket = new Socket();
  const stream = createMarketStream(
    config,
    { key: 'mock-key', secret: 'mock-secret' },
    () => socket as unknown as WebSocket,
  );
  const monitor = createMarketMonitor(
    config,
    stream,
    () => openMonitorStore(config, path),
    createLogger(loadConfig({ LOG_LEVEL: 'silent' })),
  );
  try {
    const result = runStreamDiagnostic(monitor, 100, new AbortController().signal);
    await Promise.resolve();
    ready(socket);
    socket.frame(`[${quote},${trade}]`);
    await vi.advanceTimersByTimeAsync(100);
    await expect(result).resolves.toMatchObject({
      status: 'VERIFIED',
      quotes: 1,
      trades: 1,
      persisted: 2,
    });
    const file = new DatabaseSync(path, { readOnly: true });
    try {
      const [storedTrade, storedQuote] = file
        .prepare('SELECT observed, payload FROM observations ORDER BY observed')
        .all();
      expect(storedTrade?.observed).toBe('2025-01-02T15:00:00.123456789Z');
      expect(storedTrade?.payload).toContain('"price":"1.000000000000000000001"');
      expect(storedQuote?.observed).toBe('2025-01-02T15:00:00.123456790Z');
      expect(storedQuote?.payload).toContain('"bid":null');
    } finally {
      file.close();
    }
    expect(socket.listenerCount('message')).toBe(0);
  } finally {
    await monitor.resource.dispose();
    rmSync(directory, { recursive: true, force: true });
  }
});

describe('monitor configuration', () => {
  it('defaults to disabled and normalizes duplicate symbols', () => {
    expect(loadMonitorConfig(loadProviderConfig({}), {}).MARKET_STREAM_ENABLED).toBe(false);
    expect(config.symbols).toEqual(['SPY']);
    expect(() =>
      loadMonitorConfig(loadProviderConfig({}), { MARKET_STREAM_ENABLED: 'true' }),
    ).toThrow(/credentials/);
  });
  it.each([
    { MARKET_STREAM_SYMBOLS: '' },
    { MARKET_STREAM_SYMBOLS: '*' },
    { MARKET_STREAM_SYMBOLS: 'SP/Y' },
    { MARKET_STREAM_SYMBOLS: Array.from({ length: 31 }, (_, i) => `A${String(i)}`).join(',') },
    { MARKET_STREAM_FEED: 'sip' },
    { STREAM_AUTH_TIMEOUT_MS: '10000' },
    { MARKET_EVENT_QUEUE_CAPACITY: '0' },
    { MARKET_EVENT_BATCH_SIZE: '501' },
    { STREAM_RECONNECT_MAX_ATTEMPTS: '31' },
    { MARKET_EVENT_RETENTION_DAYS: '0' },
    { MARKET_DB_MAX_MIB: '1' },
    { MARKET_DB_PATH: ':memory:' },
  ])('rejects invalid settings %j', (env) => {
    expect(() => loadMonitorConfig(providers, { MARKET_STREAM_ENABLED: 'true', ...env })).toThrow();
  });
});

describe('Alpaca stream', () => {
  it('uses a fixed bounded socket and sends only auth and explicit subscriptions after acknowledgements', async () => {
    const { current, connect, callbacks, abort, running } = setup();
    const socket = current();
    expect(connect).toHaveBeenCalledExactlyOnceWith(
      'wss://stream.data.alpaca.markets/v2/iex',
      expect.objectContaining({
        followRedirects: false,
        maxPayload: 262144,
        perMessageDeflate: false,
      }),
    );
    socket.open();
    expect(socket.sent).toEqual([]);
    socket.frame(ackConnection);
    expect(socket.sent).toEqual(['{"action":"auth","key":"mock-key","secret":"mock-secret"}']);
    socket.frame(ackAuth);
    expect(socket.sent[1]).toBe('{"action":"subscribe","quotes":["SPY"],"trades":["SPY"]}');
    expect(callbacks.state.mock.calls.map(([state]) => state)).toEqual([
      'CONNECTING',
      'AUTHENTICATING',
      'SUBSCRIBING',
    ]);
    socket.frame(ackSubscription);
    socket.frame(`[${trade},${quote}]`);
    expect(callbacks.observations).toHaveBeenCalledExactlyOnceWith([
      expect.objectContaining({
        kind: 'trade',
        price: '1.000000000000000000001',
        tradeId: '90071992547409931',
        observedAt: '2025-01-02T15:00:00.123456789Z',
      }),
      expect.objectContaining({ kind: 'quote', bid: null, ask: '1.000000000000000000002' }),
    ]);
    socket.frame(
      '[{"T":"x","S":"SPY","i":5,"x":"V","p":1,"s":1,"a":"C","t":"2025-01-02T15:00:00Z","z":"B"}]',
    );
    expect(callbacks.correction).toHaveBeenCalledExactlyOnceWith('SPY', 'trade_cancellation');
    expect(callbacks.observations).toHaveBeenCalledOnce();
    abort.abort();
    await running;
    expect(socket.listenerCount('message')).toBe(0);
  });

  it.each([401, 406, 409])(
    'stops on terminal provider code %s using a sanitized reason',
    async (code) => {
      const { current, callbacks, connect, running } = setup();
      current().open();
      current().frame(ackConnection);
      current().frame(`[{"T":"error","code":${String(code)},"msg":"mock-secret"}]`);
      await running;
      expect(connect).toHaveBeenCalledOnce();
      expect(callbacks.state).toHaveBeenLastCalledWith(
        'FAILED',
        expect.any(String),
        `provider_${String(code)}`,
      );
      expect(JSON.stringify(callbacks.state.mock.calls)).not.toContain('mock-secret');
    },
  );

  it('rejects an unexpected subscription set', async () => {
    const { current, callbacks, running } = setup();
    const socket = current();
    socket.open();
    socket.frame(ackConnection);
    socket.frame(ackAuth);
    socket.frame('[{"T":"subscription","quotes":["QQQ"],"trades":["SPY"]}]');
    await running;
    expect(callbacks.state).toHaveBeenLastCalledWith(
      'FAILED',
      expect.any(String),
      'subscription_mismatch',
    );
  });

  it('treats a redirect upgrade response as terminal without sending credentials', async () => {
    const { current, callbacks, running, connect } = setup();
    current().emit(
      'unexpected-response',
      {},
      { statusCode: 302, headers: { location: 'wss://unapproved.invalid' } },
    );
    await running;
    expect(current().sent).toEqual([]);
    expect(connect).toHaveBeenCalledOnce();
    expect(callbacks.state).toHaveBeenLastCalledWith(
      'FAILED',
      expect.any(String),
      'upgrade_rejected',
    );
  });

  it.each(['auth', 'subscribe'])('cancels while waiting for %s', async (stage) => {
    const { current, abort, running } = setup();
    const socket = current();
    socket.open();
    socket.frame(ackConnection);
    if (stage === 'subscribe') socket.frame(ackAuth);
    abort.abort();
    await running;
    expect(socket.readyState).toBe(3);
    expect(socket.listenerCount('message')).toBe(0);
  });

  it('reconnects after a slow-client failure, ignores obsolete events, and exhausts retries', async () => {
    vi.useFakeTimers();
    const { current, callbacks, connect, running, stream, abort } = setup();
    const first = current();
    ready(first);
    await expect(stream.run(callbacks, abort.signal)).rejects.toThrow('already active');
    first.frame('[{"T":"error","code":407,"msg":"slow"}]');
    await vi.advanceTimersByTimeAsync(20);
    expect(connect).toHaveBeenCalledTimes(2);
    expect(first.readyState).toBe(3);
    first.frame(`[${trade}]`);
    expect(callbacks.observations).not.toHaveBeenCalled();
    ready(current());
    current().frame(`[${trade}]`);
    expect(callbacks.observations).toHaveBeenCalledOnce();
    current().disconnect();
    await running;
    expect(callbacks.state).toHaveBeenLastCalledWith('FAILED', expect.any(String), 'disconnect');
  });

  it('cancels retry wait without opening a replacement socket', async () => {
    vi.useFakeTimers();
    const { current, callbacks, connect, running, abort } = setup();
    current().disconnect();
    await Promise.resolve();
    expect(callbacks.state).toHaveBeenLastCalledWith(
      'RECONNECT_WAIT',
      expect.any(String),
      'disconnect',
    );
    abort.abort();
    await running;
    expect(connect).toHaveBeenCalledOnce();
  });

  it.each(['oversized', 'unsupported', 'wrong-symbol', 'invalid-price'])(
    'rejects the entire %s frame',
    async (mode) => {
      const { current, callbacks, running, abort } = setup();
      const socket = current();
      ready(socket);
      const invalid =
        mode === 'unsupported'
          ? '{"T":"bar"}'
          : mode === 'wrong-symbol'
            ? trade.replace('SPY', 'QQQ')
            : trade.replace('1.000000000000000000001', '-1');
      socket.frame(mode === 'oversized' ? ' '.repeat(262145) : `[${quote},${invalid}]`);
      abort.abort();
      await running;
      expect(callbacks.rejected).toHaveBeenCalledOnce();
      expect(callbacks.observations).not.toHaveBeenCalled();
    },
  );
});
