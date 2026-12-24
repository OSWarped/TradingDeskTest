import { z } from 'zod';
import type {
  AssetReader,
  BrokerageReader,
  DailyBarsBatchRequest,
  EquityAsset,
  HistoricalBar,
  HistoricalBarsRequest,
  MarketDataBatchReader,
  MarketDataReader,
} from '../../core/contracts/provider-readers.js';
import {
  AlpacaError,
  type AlpacaTransport,
  type AssetExchange,
  JsonNumber,
  symbolPattern,
} from './transport.js';
import { compareBarTimes, validBarPrices } from './bar-comparison.js';

const symbol = z.string().regex(symbolPattern);
const decimal = z
  .string()
  .max(128)
  .regex(/^-?\d+(?:\.\d+)?$/);
const price = z
  .instanceof(JsonNumber)
  .transform((number) => number.source)
  .pipe(
    z
      .string()
      .max(128)
      .regex(/^\d+(?:\.\d+)?(?:[eE][+-]?\d{1,3})?$/),
  );
const count = z
  .instanceof(JsonNumber)
  .transform((number) => number.source)
  .pipe(z.string().regex(/^\d{1,20}$/));
const timestamp = z.iso
  .datetime({ offset: true })
  .refine((value) => Number.isFinite(Date.parse(value)))
  .transform((value) => {
    const instant = new Date(value).toISOString();
    const fraction = /\.(\d+)/.exec(value)?.[1];
    return instant.replace(/\.\d+Z$/, fraction ? `.${fraction}Z` : 'Z');
  });
const pageToken = z
  .string()
  .min(1)
  .max(1024)
  .regex(/^[!-~]+$/);
const absentPrice = (value: string) => /^0+(?:\.0+)?(?:[eE][+-]?\d+)?$/.test(value);
const accountSchema = z
  .object({
    status: z.enum([
      'ONBOARDING',
      'SUBMISSION_FAILED',
      'SUBMITTED',
      'ACCOUNT_UPDATED',
      'APPROVAL_PENDING',
      'APPROVED',
      'REJECTED',
      'ACTIVE',
      'INACTIVE',
      'PAPER_ONLY',
      'ACTION_REQUIRED',
      'ACCOUNT_CLOSED',
      'ACCOUNT_CLOSED_PENDING',
      'LIMITED',
    ]),
    currency: z.string().regex(/^[A-Z]{3}$/),
    cash: decimal,
    equity: decimal,
    portfolio_value: decimal,
    buying_power: decimal,
    trading_blocked: z.boolean(),
    account_blocked: z.boolean(),
    transfers_blocked: z.boolean(),
    last_equity: decimal.optional(),
    // Kept as short text and checked only by the Stage 2 cycle, so an unusual value
    // can never fail the M06 reads.
    multiplier: z.string().max(32).optional(),
  })
  .transform((value) => ({
    status: value.status,
    currency: value.currency,
    cash: value.cash,
    equity: value.equity,
    portfolioValue: value.portfolio_value,
    buyingPower: value.buying_power,
    tradingBlocked: value.trading_blocked,
    accountBlocked: value.account_blocked,
    transfersBlocked: value.transfers_blocked,
    ...(value.last_equity === undefined ? {} : { lastEquity: value.last_equity }),
    ...(value.multiplier === undefined ? {} : { multiplier: value.multiplier }),
  }));
const positionsSchema = z
  .array(
    z
      .object({
        symbol: z.string().regex(/^[A-Z][A-Z0-9./-]{0,31}$/),
        qty: decimal,
        side: z.enum(['long', 'short']),
        avg_entry_price: decimal,
        market_value: decimal,
        unrealized_pl: decimal,
      })
      .transform((value) => ({
        symbol: value.symbol,
        quantity: value.qty,
        side: value.side,
        averageEntryPrice: value.avg_entry_price,
        marketValue: value.market_value,
        unrealizedProfitLoss: value.unrealized_pl,
      })),
  )
  .max(10_000);
const clockSchema = z
  .object({
    timestamp,
    is_open: z.boolean(),
    next_open: timestamp,
    next_close: timestamp,
  })
  .transform((value) => ({
    observedAt: value.timestamp,
    isOpen: value.is_open,
    nextOpen: value.next_open,
    nextClose: value.next_close,
  }));
const quote = z.object({ bp: price, ap: price, bs: count, as: count, t: timestamp });
const trade = z.object({ p: price.refine((value) => !absentPrice(value)), s: count, t: timestamp });
const barTimestamp = timestamp.refine((value) => !/\.\d{10,}Z$/.test(value));
const bar = z
  .object({
    o: price,
    h: price,
    l: price,
    c: price,
    v: count.refine((value) => /[1-9]/.test(value)),
    t: barTimestamp,
  })
  .refine(({ o, h, l, c }) => validBarPrices(o, h, l, c));
const barsRequest = z
  .object({
    symbol,
    timeframe: z.enum(['1Min', '5Min', '1Hour', '1Day']),
    start: barTimestamp,
    end: barTimestamp,
    limit: z.number().int().min(1).max(500),
    pageToken: pageToken.optional(),
    adjustment: z.enum(['raw', 'all']).optional(),
  })
  .refine(({ start, end }) => compareBarTimes(start, end) <= 0);
const provider = 'alpaca';
const feed = 'iex';

export function createBrokerageReader(transport: AlpacaTransport): BrokerageReader {
  return {
    provider,
    getAccount: (signal) => transport.read({ operation: 'account' }, accountSchema, signal),
    getPositions: (signal) => transport.read({ operation: 'positions' }, positionsSchema, signal),
    getMarketClock: (signal) => transport.read({ operation: 'clock' }, clockSchema, signal),
  };
}

export function createMarketDataReader(transport: AlpacaTransport): MarketDataReader {
  const observation = (
    ticker: string,
    observedAt: string,
    receivedAt = new Date().toISOString(),
  ) => ({
    provider,
    feed,
    symbol: ticker,
    observedAt,
    receivedAt,
  });
  return {
    provider,
    feed,
    async getLatestQuote(ticker, signal) {
      const result = await transport.read(
        { operation: 'quote', symbol: ticker },
        z.object({
          symbol: z.literal(ticker),
          quote: quote.nullable(),
        }),
        signal,
      );
      const value = result.quote;
      return (
        value && {
          ...observation(ticker, value.t),
          bidPrice: absentPrice(value.bp) ? null : value.bp,
          askPrice: absentPrice(value.ap) ? null : value.ap,
          bidSize: value.bs,
          askSize: value.as,
        }
      );
    },
    async getLatestTrade(ticker, signal) {
      const result = await transport.read(
        { operation: 'trade', symbol: ticker },
        z.object({
          symbol: z.literal(ticker),
          trade: trade.nullable(),
        }),
        signal,
      );
      const value = result.trade;
      return value && { ...observation(ticker, value.t), tradePrice: value.p, size: value.s };
    },
    async getHistoricalBars(request: HistoricalBarsRequest, signal) {
      const parsed = barsRequest.safeParse(request);
      if (!parsed.success) throw new AlpacaError('request_rejected');
      const {
        symbol: ticker,
        timeframe,
        start,
        end,
        limit,
        pageToken: token,
        adjustment,
      } = parsed.data;
      const query = new URLSearchParams({
        symbols: ticker,
        timeframe,
        start,
        end,
        limit: String(limit),
      });
      if (token) query.set('page_token', token);
      if (adjustment) query.set('adjustment', adjustment);
      const result = await transport.read(
        { operation: 'bars', query },
        z
          .object({
            bars: z.partialRecord(z.literal(ticker), z.array(bar).max(limit)).nullable(),
            next_page_token: pageToken.nullable(),
          })
          .refine((page) => {
            if (token && token === page.next_page_token) return false;
            let previous: string | undefined;
            for (const { t } of page.bars?.[ticker] ?? []) {
              if (
                compareBarTimes(t, start) < 0 ||
                compareBarTimes(t, end) > 0 ||
                (previous !== undefined && compareBarTimes(t, previous) <= 0)
              )
                return false;
              previous = t;
            }
            return true;
          }),
        signal,
      );
      const receivedAt = new Date().toISOString();
      return {
        bars: (result.bars?.[ticker] ?? []).map((value) => ({
          ...observation(ticker, value.t, receivedAt),
          open: value.o,
          high: value.h,
          low: value.l,
          close: value.c,
          volume: value.v,
        })),
        nextPageToken: result.next_page_token,
      };
    },
  };
}

/** Most assets accepted from one exchange listing (M10 bound). */
export const maxAssetsPerExchange = 20_000;
/** Most symbols and bars per batch page (M10 bound). */
export const maxBatchSymbols = 100;
export const maxBatchBars = 10_000;

const assetName = z
  .string()
  .max(256)
  .refine((value) => {
    for (let index = 0; index < value.length; index++) {
      const code = value.charCodeAt(index);
      if (code < 0x20 || code === 0x7f) return false;
    }
    return true;
  });
const assetsSchema = (exchange: AssetExchange) =>
  z
    .array(
      z.object({
        symbol: z.string().min(1).max(32),
        name: assetName,
        exchange: z.literal(exchange),
        class: z.literal('us_equity'),
        status: z.literal('active'),
        tradable: z.boolean(),
      }),
    )
    .max(maxAssetsPerExchange);

/**
 * Read-only asset listing (M10 owner selection DATA): active US equities on
 * NYSE or NASDAQ. Symbols outside the project symbol pattern cannot be traded
 * or fetched by the app and are dropped; any other unexpected shape is refused.
 */
export function createAssetReader(transport: AlpacaTransport): AssetReader {
  return {
    provider,
    async listActiveEquities(exchange, signal) {
      const assets = await transport.read(
        { operation: 'assets', exchange },
        assetsSchema(exchange),
        signal,
      );
      const seen = new Set<string>();
      const result: EquityAsset[] = [];
      for (const asset of assets) {
        if (!symbolPattern.test(asset.symbol)) continue;
        if (seen.has(asset.symbol)) throw new AlpacaError('invalid_response');
        seen.add(asset.symbol);
        result.push(
          Object.freeze({
            symbol: asset.symbol,
            name: asset.name,
            exchange,
            tradable: asset.tradable,
          }),
        );
      }
      return Object.freeze(result.sort((a, b) => (a.symbol < b.symbol ? -1 : 1)));
    },
  };
}

const batchRequest = z
  .object({
    symbols: z
      .array(symbol)
      .min(1)
      .max(maxBatchSymbols)
      .refine((list) =>
        list.every((value, index) => index === 0 || (list[index - 1] ?? '') < value),
      ),
    start: barTimestamp,
    end: barTimestamp,
    limit: z.number().int().min(1).max(maxBatchBars),
    pageToken: pageToken.optional(),
    adjustment: z.enum(['raw', 'all']),
  })
  .refine(({ start, end }) => compareBarTimes(start, end) <= 0);

/**
 * Daily IEX bars for up to 100 symbols per page, through the approved bars
 * endpoint (M10 universe screen). Each symbol's bars must be ascending and
 * inside the requested range, only requested symbols may appear, and a page
 * may not exceed its limit or repeat its continuation token.
 */
export function createMarketDataBatchReader(transport: AlpacaTransport): MarketDataBatchReader {
  return {
    provider,
    feed,
    async getDailyBarsBatch(request: DailyBarsBatchRequest, signal) {
      const parsed = batchRequest.safeParse(request);
      if (!parsed.success) throw new AlpacaError('request_rejected');
      const { symbols, start, end, limit, pageToken: token, adjustment } = parsed.data;
      const query = new URLSearchParams({
        symbols: symbols.join(','),
        timeframe: '1Day',
        start,
        end,
        limit: String(limit),
        adjustment,
      });
      if (token) query.set('page_token', token);
      const requested = new Set(symbols);
      const result = await transport.read(
        { operation: 'bars', query },
        z
          .object({
            bars: z.record(z.string(), z.array(bar).max(limit)).nullable(),
            next_page_token: pageToken.nullable(),
          })
          .refine((page) => {
            if (token && token === page.next_page_token) return false;
            let total = 0;
            for (const [ticker, list] of Object.entries(page.bars ?? {})) {
              if (!requested.has(ticker)) return false;
              total += list.length;
              let previous: string | undefined;
              for (const { t } of list) {
                if (
                  compareBarTimes(t, start) < 0 ||
                  compareBarTimes(t, end) > 0 ||
                  (previous !== undefined && compareBarTimes(t, previous) <= 0)
                )
                  return false;
                previous = t;
              }
            }
            return total <= limit;
          }),
        signal,
      );
      const receivedAt = new Date().toISOString();
      const bars: Record<string, readonly HistoricalBar[]> = {};
      for (const ticker of Object.keys(result.bars ?? {}).sort())
        bars[ticker] = (result.bars?.[ticker] ?? []).map((value) => ({
          provider,
          feed,
          symbol: ticker,
          observedAt: value.t,
          receivedAt,
          open: value.o,
          high: value.h,
          low: value.l,
          close: value.c,
          volume: value.v,
        }));
      return { bars, nextPageToken: result.next_page_token };
    },
  };
}
