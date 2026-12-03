import { z } from 'zod';
import { ConfigurationError } from './config.js';

const selection = z.enum(['NONE', 'ALPACA']).default('NONE');
const settingsSchema = z.object({
  BROKERAGE_PROVIDER: selection,
  MARKET_DATA_PROVIDER: selection,
  ALPACA_DATA_FEED: z.literal('iex').default('iex'),
  PROVIDER_REQUEST_TIMEOUT_MS: z.coerce.number().int().min(100).max(15_000).default(5_000),
  PROVIDER_MAX_RETRIES: z
    .string()
    .regex(/^[0-3]$/)
    .transform(Number)
    .prefault('2'),
  ALPACA_VERIFY_SYMBOL: z
    .string()
    .regex(/^[A-Z][A-Z0-9.-]{0,14}$/)
    .default('SPY'),
});

export function loadProviderConfig(environment: NodeJS.ProcessEnv = process.env) {
  const parsed = settingsSchema.safeParse(environment);
  if (!parsed.success) {
    throw new ConfigurationError(
      `Invalid provider configuration: ${parsed.error.issues.map((issue) => issue.path.join('.')).join(', ')}`,
    );
  }
  const settings = parsed.data;
  const brokerage = settings.BROKERAGE_PROVIDER === 'ALPACA';
  const marketData = settings.MARKET_DATA_PROVIDER === 'ALPACA';
  const result = {
    brokerage,
    marketData,
    timeoutMs: settings.PROVIDER_REQUEST_TIMEOUT_MS,
    maxRetries: settings.PROVIDER_MAX_RETRIES,
    verifySymbol: settings.ALPACA_VERIFY_SYMBOL,
  };
  if (!brokerage && !marketData) return { ...result, credentials: null };
  const key = environment.ALPACA_API_KEY_ID;
  const secret = environment.ALPACA_API_SECRET_KEY;
  const headerValue = /^[!-~]{1,256}$/;
  if (!key || !secret || !headerValue.test(key) || !headerValue.test(secret)) {
    throw new ConfigurationError(
      'Enabled Alpaca providers require valid ALPACA_API_KEY_ID and ALPACA_API_SECRET_KEY',
    );
  }
  // Keep secrets out of enumerable configuration fields and inspection output.
  return { ...result, credentials: () => ({ key, secret }) };
}

export type ProviderConfig = ReturnType<typeof loadProviderConfig>;
