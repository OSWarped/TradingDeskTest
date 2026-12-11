import { z } from 'zod';
import { ConfigurationError } from './config.js';
import type { ProviderConfig } from './provider-config.js';
import { alpacaTestSymbol } from '../core/contracts/stream-sources.js';

export const defaultMarketDbPath = './runtime-data/market-monitor.db';

const integer = (min: number, max: number, fallback: number) =>
  z.coerce.number().int().min(min).max(max).default(fallback);
const enabled = z
  .enum(['true', 'false'])
  .default('false')
  .transform((value) => value === 'true');
const schema = z.object({
  MARKET_STREAM_ENABLED: enabled,
  MARKET_STREAM_SYMBOLS: z.string().max(2048).default('SPY,QQQ,AAPL,MSFT,NVDA'),
  MARKET_STREAM_FEED: z.literal('iex').default('iex'),
  STREAM_CONNECT_TIMEOUT_MS: integer(100, 30_000, 10_000),
  STREAM_AUTH_TIMEOUT_MS: integer(100, 9_000, 9_000),
  STREAM_SUBSCRIBE_TIMEOUT_MS: integer(100, 30_000, 10_000),
  STREAM_RECONNECT_INITIAL_MS: integer(10, 60_000, 1_000),
  STREAM_RECONNECT_MAX_MS: integer(10, 120_000, 60_000),
  STREAM_RECONNECT_MAX_ATTEMPTS: integer(0, 30, 10),
  MARKET_EVENT_QUEUE_CAPACITY: integer(1, 50_000, 10_000),
  MARKET_EVENT_BATCH_SIZE: integer(1, 500, 100),
  MARKET_DB_PATH: z.string().min(1).max(512).regex(/\.db$/i).default(defaultMarketDbPath),
  MARKET_DB_MAX_MIB: integer(2, 4096, 128),
  MARKET_EVENT_RETENTION_DAYS: integer(1, 365, 7),
  MARKET_STATE_STALE_AFTER_MS: integer(100, 86_400_000, 60_000),
  MONITOR_STATUS_INTERVAL_MS: integer(100, 3_600_000, 30_000),
  STREAM_DIAGNOSTIC_WINDOW_MS: integer(100, 300_000, 60_000),
  CONDITION_MONITORING_ENABLED: enabled,
  CONDITION_SYMBOL: z.string().default('SPY'),
  CONDITION_THRESHOLD: z
    .string()
    .max(128)
    .regex(/^\d+(?:\.\d+)?(?:[eE][+-]?\d{1,3})?$/)
    .default('500'),
});

export function loadMonitorConfig(providers: ProviderConfig, env: NodeJS.ProcessEnv = process.env) {
  const parsed = schema.safeParse(env);
  if (!parsed.success)
    throw new ConfigurationError(
      `Invalid monitoring configuration: ${parsed.error.issues.map((issue) => issue.path.join('.')).join(', ')}`,
    );
  const settings = parsed.data;
  const symbols = [
    ...new Set(settings.MARKET_STREAM_SYMBOLS.split(',').map((s) => s.trim().toUpperCase())),
  ];
  if (
    symbols.length > 30 ||
    symbols.some((s) => s === alpacaTestSymbol || !/^[A-Z][A-Z0-9.-]{0,14}$/.test(s))
  ) {
    throw new ConfigurationError('MARKET_STREAM_SYMBOLS requires 1–30 explicit equity symbols');
  }
  if (settings.MARKET_STREAM_ENABLED && (!providers.marketData || !providers.credentials)) {
    throw new ConfigurationError(
      'Streaming requires MARKET_DATA_PROVIDER=ALPACA and paper credentials',
    );
  }
  if (
    settings.STREAM_RECONNECT_INITIAL_MS > settings.STREAM_RECONNECT_MAX_MS ||
    settings.MARKET_EVENT_BATCH_SIZE > settings.MARKET_EVENT_QUEUE_CAPACITY
  ) {
    throw new ConfigurationError('Monitoring retry or queue bounds are inconsistent');
  }
  const symbol = settings.CONDITION_SYMBOL.trim().toUpperCase();
  const threshold = settings.CONDITION_THRESHOLD;
  if (
    settings.CONDITION_MONITORING_ENABLED &&
    (!settings.MARKET_STREAM_ENABLED ||
      !symbols.includes(symbol) ||
      !/[1-9]/.test(threshold.split(/[eE]/)[0] ?? ''))
  ) {
    throw new ConfigurationError(
      'Condition monitoring requires a watched symbol and positive threshold',
    );
  }
  return {
    ...settings,
    symbols,
    condition: settings.CONDITION_MONITORING_ENABLED ? { symbol, threshold } : null,
  };
}

export type MonitorConfig = ReturnType<typeof loadMonitorConfig>;
