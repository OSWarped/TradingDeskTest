import { randomUUID } from 'node:crypto';
import WebSocket, { type RawData } from 'ws';
import type { MonitorConfig } from '../../config/monitor-config.js';
import type { MarketStream, StreamCallbacks } from '../../core/contracts/market-stream.js';
import { JsonNumber, symbolPattern } from './transport.js';
import { decodeFrame, normalizeFrame } from './stream-events.js';
import { alpacaTestFeed, alpacaTestSymbol } from '../../core/contracts/stream-sources.js';

const iexEndpoint = 'wss://stream.data.alpaca.markets/v2/iex';
const testEndpoint = 'wss://stream.data.alpaca.markets/v2/test';
const maxPayload = 256 * 1024;
export type SocketFactory = (url: string, options: WebSocket.ClientOptions) => WebSocket;
const openSocket: SocketFactory = (url, options) => new WebSocket(url, options);

function pause(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    const finish = () => {
      clearTimeout(timer);
      signal.removeEventListener('abort', finish);
      resolve();
    };
    const timer = setTimeout(finish, ms);
    signal.addEventListener('abort', finish, { once: true });
    if (signal.aborted) finish();
  });
}

export function createMarketStream(
  config: MonitorConfig,
  credentials: { key: string; secret: string },
  connect: SocketFactory = openSocket,
): MarketStream {
  const watched = new Set(config.symbols);
  if (
    !watched.size ||
    watched.size > 30 ||
    [...watched].some((symbol) => symbol === alpacaTestSymbol || !symbolPattern.test(symbol))
  ) {
    throw new Error('Invalid streaming subscription');
  }
  return createFixedStream(config, watched, iexEndpoint, 'iex', credentials, connect);
}

export function createTestMarketStream(
  config: MonitorConfig,
  credentials: { key: string; secret: string },
  connect: SocketFactory = openSocket,
): MarketStream {
  return createFixedStream(
    config,
    new Set([alpacaTestSymbol]),
    testEndpoint,
    alpacaTestFeed,
    credentials,
    connect,
  );
}

function createFixedStream(
  config: MonitorConfig,
  watched: ReadonlySet<string>,
  endpoint: typeof iexEndpoint | typeof testEndpoint,
  feed: 'iex' | typeof alpacaTestFeed,
  credentials: { key: string; secret: string },
  connect: SocketFactory,
): MarketStream {
  const subscriptions = [...watched];
  let running = false;

  function attempt(callbacks: StreamCallbacks, signal: AbortSignal, session: string) {
    return new Promise<{ reason: string; terminal: boolean; readyMs: number }>(
      (resolve, reject) => {
        callbacks.state('CONNECTING', session);
        const cancelled = () => signal.aborted;
        if (cancelled()) {
          resolve({ reason: 'shutdown', terminal: false, readyMs: 0 });
          return;
        }
        let socket: WebSocket;
        try {
          socket = connect(endpoint, {
            followRedirects: false,
            maxPayload,
            perMessageDeflate: false,
            handshakeTimeout: config.STREAM_CONNECT_TIMEOUT_MS,
          });
        } catch {
          resolve({ reason: 'socket_setup_failed', terminal: true, readyMs: 0 });
          return;
        }
        let phase: 'connected' | 'authenticated' | 'subscription' | 'ready' = 'connected';
        let readyAt: number | undefined;
        let failure: { reason: string; terminal: boolean } | undefined;
        let timer: ReturnType<typeof setTimeout>;
        let heartbeat: ReturnType<typeof setInterval> | undefined;
        let awaitingPong = false;
        const stop = (reason: string, terminal = false) => {
          if (failure) return;
          failure = { reason, terminal };
          clearTimeout(timer);
          socket.terminate();
        };
        const deadline = (ms: number) => {
          clearTimeout(timer);
          timer = setTimeout(() => {
            stop('stage_timeout');
          }, ms);
        };
        const abort = () => {
          stop('shutdown');
        };
        const error = () => {
          stop('socket_error');
        };
        const upgrading = (response: { statusCode?: number }) => {
          if (response.statusCode !== 101) stop('unexpected_upgrade', true);
        };
        const opened = () => {
          deadline(config.STREAM_AUTH_TIMEOUT_MS);
        };
        const pong = () => {
          awaitingPong = false;
        };
        const refused = () => {
          stop('upgrade_rejected', true);
        };
        const closed = () => {
          clearTimeout(timer);
          clearInterval(heartbeat);
          signal.removeEventListener('abort', abort);
          socket
            .off('open', opened)
            .off('error', error)
            .off('upgrade', upgrading)
            .off('unexpected-response', refused)
            .off('pong', pong)
            .off('message', message);
          resolve({
            ...(failure ?? { reason: 'disconnect', terminal: false }),
            readyMs: readyAt === undefined ? 0 : Date.now() - readyAt,
          });
        };
        function control(value: Record<string, unknown>) {
          if (value.T === 'error' && value.code instanceof JsonNumber) {
            const code = value.code.source;
            stop(
              `provider_${/^[345]\d\d$/.test(code) ? code : 'error'}`,
              !['407', '500'].includes(code),
            );
            return true;
          }
          if (value.T === 'success' && phase === 'connected' && value.msg === 'connected') {
            if (socket.readyState !== WebSocket.OPEN) throw new Error('Socket is not open');
            phase = 'authenticated';
            callbacks.state('AUTHENTICATING', session);
            socket.send(
              JSON.stringify({ action: 'auth', key: credentials.key, secret: credentials.secret }),
            );
            return true;
          }
          if (value.T === 'success' && phase === 'authenticated' && value.msg === 'authenticated') {
            phase = 'subscription';
            callbacks.state('SUBSCRIBING', session);
            deadline(config.STREAM_SUBSCRIBE_TIMEOUT_MS);
            socket.send(
              JSON.stringify({ action: 'subscribe', quotes: subscriptions, trades: subscriptions }),
            );
            return true;
          }
          if (value.T === 'subscription' && phase === 'subscription') {
            const matches = (list: unknown) =>
              Array.isArray(list) &&
              list.length === watched.size &&
              new Set(list).size === watched.size &&
              list.every((v: unknown) => typeof v === 'string' && watched.has(v));
            const unwanted = Object.entries(value).some(
              ([key, list]) =>
                !['T', 'quotes', 'trades', 'corrections', 'cancelErrors'].includes(key) &&
                (!Array.isArray(list) || list.length !== 0),
            );
            if (
              !matches(value.quotes) ||
              !matches(value.trades) ||
              unwanted ||
              (value.corrections !== undefined && !matches(value.corrections)) ||
              (value.cancelErrors !== undefined && !matches(value.cancelErrors))
            ) {
              stop('subscription_mismatch', true);
              return true;
            }
            phase = 'ready';
            readyAt = Date.now();
            clearTimeout(timer);
            heartbeat = setInterval(() => {
              if (awaitingPong) stop('pong_timeout');
              else if (socket.readyState === WebSocket.OPEN) {
                awaitingPong = true;
                socket.ping();
              }
            }, 30_000);
            callbacks.state('STREAMING', session);
            return true;
          }
          return false;
        }
        function message(raw: RawData, binary: boolean) {
          if (failure || signal.aborted) return;
          let decoded: ReturnType<typeof decodeFrame>;
          callbacks.message();
          try {
            if (binary || !Buffer.isBuffer(raw) || raw.byteLength > maxPayload)
              throw new Error('Invalid frame');
            decoded = decodeFrame(raw.toString('utf8'));
          } catch {
            callbacks.rejected();
            stop('invalid_frame');
            return;
          }
          try {
            const controlFrame = decoded.length === 1 && decoded[0] && control(decoded[0]);
            if (controlFrame) return;
            if (phase !== 'ready') {
              stop('unexpected_handshake_frame', true);
              return;
            }
            let batch: ReturnType<typeof normalizeFrame>;
            try {
              batch = normalizeFrame(decoded, watched, session, new Date().toISOString(), feed);
            } catch {
              callbacks.rejected(
                decoded.filter((value) => value.T === 'q' || value.T === 't').length,
              );
              stop('invalid_observation');
              return;
            }
            for (const { symbol, reason } of batch.corrections)
              callbacks.correction(symbol, reason);
            // Without replay, a mixed correction frame cannot establish a trustworthy baseline.
            if (batch.corrections.length && batch.observations.length) {
              if (callbacks.discarded) callbacks.discarded(batch.observations);
              else callbacks.rejected(batch.observations.length);
              stop('mixed_correction_frame');
              return;
            }
            if (batch.observations.length && !callbacks.observations(batch.observations))
              stop('queue_overflow');
          } catch {
            stop('processing_failure', true);
            reject(new Error('Monitoring processing failed'));
          }
        }
        socket
          .on('open', opened)
          .on('error', error)
          .on('upgrade', upgrading)
          .on('unexpected-response', refused)
          .on('pong', pong)
          .on('message', message)
          .once('close', closed);
        deadline(config.STREAM_CONNECT_TIMEOUT_MS);
        signal.addEventListener('abort', abort, { once: true });
        if (cancelled()) abort();
      },
    );
  }

  return {
    async run(callbacks, signal) {
      if (running) throw new Error('Streaming already active');
      running = true;
      let retries = 0;
      let session = '';
      try {
        const cancelled = () => signal.aborted;
        while (!cancelled()) {
          session = randomUUID();
          const result = await attempt(callbacks, signal, session);
          callbacks.state('DISCONNECTED', session, result.reason);
          if (cancelled()) break;
          if (result.readyMs >= 60_000) retries = 0;
          if (result.terminal || retries >= config.STREAM_RECONNECT_MAX_ATTEMPTS) {
            callbacks.state('FAILED', session, result.reason);
            return;
          }
          callbacks.state('RECONNECT_WAIT', session, result.reason);
          const cap = Math.min(
            config.STREAM_RECONNECT_MAX_MS,
            config.STREAM_RECONNECT_INITIAL_MS * 2 ** retries++,
          );
          await pause(Math.ceil(cap * (0.5 + Math.random() / 2)), signal);
        }
        callbacks.state('STOPPED', session);
      } finally {
        running = false;
      }
    },
  };
}
