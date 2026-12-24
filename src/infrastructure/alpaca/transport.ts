import { setTimeout as delay } from 'node:timers/promises';
import type { z } from 'zod';
import { isOwnedClientOrderId } from '../../core/execution/accounts.js';

export const paperOrigin = 'https://paper-api.alpaca.markets';
const paper = paperOrigin;
const data = 'https://data.alpaca.markets';
export const symbolPattern = /^[A-Z][A-Z0-9.-]{0,14}$/;
export type PaperOrderEndpoint =
  | { readonly operation: 'submit-order' }
  | { readonly operation: 'list-orders'; readonly status: 'open' | 'all'; readonly after?: string }
  | { readonly operation: 'order-by-client-id'; readonly clientOrderId: string }
  | { readonly operation: 'cancel-order'; readonly orderId: string };
const providerId = /^[A-Za-z0-9_-]{1,64}$/;
export function paperOrderUrl(endpoint: PaperOrderEndpoint): URL {
  let url: URL;
  switch (endpoint.operation) {
    case 'submit-order':
      return new URL('/v2/orders', paper);
    case 'list-orders':
      url = new URL('/v2/orders', paper);
      url.searchParams.set('status', endpoint.status);
      url.searchParams.set('limit', '500');
      if (endpoint.after) url.searchParams.set('after', endpoint.after);
      return url;
    case 'order-by-client-id':
      if (!isOwnedClientOrderId(endpoint.clientOrderId))
        throw new AlpacaError('unsupported_endpoint');
      url = new URL('/v2/orders:by_client_order_id', paper);
      url.searchParams.set('client_order_id', endpoint.clientOrderId);
      return url;
    case 'cancel-order':
      if (!providerId.test(endpoint.orderId)) throw new AlpacaError('unsupported_endpoint');
      return new URL(`/v2/orders/${encodeURIComponent(endpoint.orderId)}`, paper);
  }
}

/** Exchanges whose active US equities M10 may list (owner selection DATA). */
export type AssetExchange = 'NYSE' | 'NASDAQ';
const assetExchanges: readonly string[] = ['NYSE', 'NASDAQ'];

type Endpoint =
  | { operation: 'account' | 'positions' | 'clock' }
  | { operation: 'quote' | 'trade'; symbol: string }
  | { operation: 'bars'; query: URLSearchParams }
  | { operation: 'assets'; exchange: AssetExchange };

/** Default response body cap. */
export const maxBodyBytes = 2_000_000;
/** Asset-list response cap (M10): one exchange's active US equities, bounded. */
export const maxAssetsBodyBytes = 16_000_000;

type ErrorCategory =
  | 'authentication'
  | 'authorization'
  | 'authorization_or_entitlement'
  | 'not_found'
  | 'rate_limit'
  | 'transient'
  | 'network'
  | 'timeout'
  | 'cancelled'
  | 'invalid_response'
  | 'unsupported_endpoint'
  | 'request_rejected';

export class AlpacaError extends Error {
  constructor(
    readonly category: ErrorCategory,
    readonly status?: number,
  ) {
    super(`Alpaca request failed: ${category}`);
    this.name = 'AlpacaError';
  }
}

// Distinguishes a JSON number token from an untrusted JSON string.
export class JsonNumber {
  constructor(readonly source: string) {}
}

function endpointUrl(endpoint: Endpoint): URL {
  switch (endpoint.operation) {
    case 'account':
    case 'positions':
    case 'clock':
      return new URL(`/v2/${endpoint.operation}`, paper);
    case 'quote':
    case 'trade': {
      if (!symbolPattern.test(endpoint.symbol)) throw new AlpacaError('unsupported_endpoint');
      const url = new URL(
        `/v2/stocks/${encodeURIComponent(endpoint.symbol)}/${endpoint.operation}s/latest`,
        data,
      );
      url.searchParams.set('feed', 'iex');
      return url;
    }
    case 'assets': {
      // M10 (DATA): read-only, active US equities on one reviewed exchange only.
      if (!assetExchanges.includes(endpoint.exchange))
        throw new AlpacaError('unsupported_endpoint');
      const url = new URL('/v2/assets', paper);
      url.searchParams.set('status', 'active');
      url.searchParams.set('asset_class', 'us_equity');
      url.searchParams.set('exchange', endpoint.exchange);
      return url;
    }
    case 'bars': {
      const url = new URL('/v2/stocks/bars', data);
      const allowed = ['symbols', 'timeframe', 'start', 'end', 'limit', 'page_token', 'adjustment'];
      for (const [key, value] of endpoint.query) {
        if (!allowed.includes(key) || url.searchParams.has(key))
          throw new AlpacaError('unsupported_endpoint');
        // M05 (A2): only the reviewed adjustment values; anything else is refused.
        if (key === 'adjustment' && value !== 'raw' && value !== 'all')
          throw new AlpacaError('unsupported_endpoint');
        url.searchParams.set(key, value);
      }
      url.searchParams.set('feed', 'iex');
      if (!url.searchParams.has('adjustment')) url.searchParams.set('adjustment', 'raw');
      url.searchParams.set('sort', 'asc');
      return url;
    }
    default:
      throw new AlpacaError('unsupported_endpoint');
  }
}

function httpError(status: number, marketData: boolean): AlpacaError {
  if (status >= 300 && status < 400) return new AlpacaError('unsupported_endpoint', status);
  if (status === 401) return new AlpacaError('authentication', status);
  if (status === 403)
    return new AlpacaError(marketData ? 'authorization_or_entitlement' : 'authorization', status);
  if (status === 404) return new AlpacaError('not_found', status);
  if (status === 429) return new AlpacaError('rate_limit', status);
  if ([500, 502, 503, 504].includes(status)) return new AlpacaError('transient', status);
  return new AlpacaError('request_rejected', status);
}

function serverDelay(headers: Headers): number {
  const now = Date.now();
  const retry = headers.get('retry-after');
  const reset = headers.get('x-ratelimit-reset');
  const values = [0];
  if (retry) values.push(/^\d+$/.test(retry) ? Number(retry) * 1_000 : Date.parse(retry) - now);
  if (reset && /^\d+$/.test(reset)) values.push(Number(reset) * 1_000 - now);
  return Math.max(...values.filter((value) => !Number.isNaN(value)));
}

async function parseBody(response: Response, maxBytes: number): Promise<unknown> {
  const reader = response.body?.getReader();
  if (!reader) throw new AlpacaError('invalid_response');
  const decoder = new TextDecoder('utf-8', { fatal: true });
  let text = '';
  let bytes = 0;
  try {
    for (;;) {
      const chunk = await reader.read();
      if (chunk.done) break;
      bytes += chunk.value.byteLength;
      if (bytes > maxBytes) throw new AlpacaError('invalid_response');
      text += decoder.decode(chunk.value, { stream: true });
    }
    text += decoder.decode();
    return JSON.parse(text, (_key, value: unknown, context?: { source: string }) => {
      if (typeof value !== 'number') return value;
      if (!context) throw new AlpacaError('invalid_response');
      return new JsonNumber(context.source);
    }) as unknown;
  } catch {
    void reader.cancel().catch(() => undefined);
    throw new AlpacaError('invalid_response');
  } finally {
    reader.releaseLock();
  }
}

export class AlpacaTransport {
  readonly #lifetime = new AbortController();
  readonly #headers: Readonly<Record<string, string>>;
  readonly #timeoutMs: number;
  readonly #maxRetries: number;
  readonly #fetcher: typeof fetch;

  constructor(options: {
    credentials: { key: string; secret: string };
    timeoutMs: number;
    maxRetries: number;
    fetcher?: typeof fetch;
  }) {
    this.#headers = {
      accept: 'application/json',
      'APCA-API-KEY-ID': options.credentials.key,
      'APCA-API-SECRET-KEY': options.credentials.secret,
    };
    this.#timeoutMs = options.timeoutMs;
    this.#maxRetries = options.maxRetries;
    this.#fetcher = options.fetcher ?? fetch;
  }

  close(): void {
    this.#lifetime.abort();
  }

  async read<T>(endpoint: Endpoint, schema: z.ZodType<T>, caller?: AbortSignal): Promise<T> {
    const url = endpointUrl(endpoint);
    const deadline = AbortSignal.timeout(this.#timeoutMs);
    const shutdown = this.#lifetime.signal;
    const signal = AbortSignal.any(caller ? [caller, shutdown, deadline] : [shutdown, deadline]);
    const end = performance.now() + this.#timeoutMs;
    const checkAbort = () => {
      if (caller?.aborted || shutdown.aborted) throw new AlpacaError('cancelled');
      if (deadline.aborted || performance.now() >= end) throw new AlpacaError('timeout');
    };
    for (let attempt = 0; ; attempt++) {
      checkAbort();
      let wait = 0;
      let failure: AlpacaError;
      try {
        const response = await this.#fetcher(url.href, {
          method: 'GET',
          redirect: 'manual',
          headers: { ...this.#headers },
          signal,
        });
        checkAbort();
        if (response.redirected || (response.url && response.url !== url.href)) {
          void response.body?.cancel().catch(() => undefined);
          throw new AlpacaError('unsupported_endpoint');
        }
        if (response.ok) {
          const decoded = await parseBody(
            response,
            endpoint.operation === 'assets' ? maxAssetsBodyBytes : maxBodyBytes,
          );
          checkAbort();
          const result = schema.safeParse(decoded);
          if (!result.success) throw new AlpacaError('invalid_response');
          return result.data;
        }
        void response.body?.cancel().catch(() => undefined);
        failure = httpError(response.status, url.origin === data);
        if (response.status === 429 || response.status === 503)
          wait = serverDelay(response.headers);
      } catch (error) {
        checkAbort();
        failure = error instanceof AlpacaError ? error : new AlpacaError('network');
      }
      if (
        attempt >= this.#maxRetries ||
        !['network', 'transient', 'rate_limit'].includes(failure.category)
      )
        throw failure;
      wait = Math.max(wait, 100 * 2 ** attempt + Math.floor(Math.random() * 100));
      // Stop if the provider asks us to wait longer than this operation can afford.
      if (wait > 2_000 || performance.now() + wait >= end) throw failure;
      try {
        await delay(wait, undefined, { signal });
      } catch {
        checkAbort();
        throw new AlpacaError('cancelled');
      }
    }
  }
}
