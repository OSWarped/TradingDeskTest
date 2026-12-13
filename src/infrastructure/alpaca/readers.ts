import { z } from 'zod';
import type {
  BrokerageReader,
  HistoricalBarsRequest,
  MarketDataReader,
} from '../../core/contracts/provider-readers.js';
import { AlpacaError, type AlpacaTransport, JsonNumber, symbolPattern } from './transport.js';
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
