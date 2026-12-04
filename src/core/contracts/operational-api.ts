import { z } from 'zod';
import { historicalCursor } from './historical-cursor.js';

const exact = z
  .string()
  .max(128)
  .regex(/^-?\d+(?:\.\d+)?$/);
const price = z
  .string()
  .max(128)
  .regex(/^\d+(?:\.\d+)?(?:[eE][+-]?\d{1,3})?$/);
const time = z.iso.datetime();
const barTime = time.refine((value) => !/\.\d{10,}Z$/.test(value));
export function utcCalendarRange(start: string, end: string) {
  return { start: start + 'T00:00:00Z', end: end + 'T23:59:59.999999999Z' };
}
export const symbol = z.string().regex(/^[A-Z][A-Z0-9.]{0,9}$/);
export const timeframe = z.enum(['1Min', '5Min', '1Hour', '1Day']);
export const barsQuery = z
  .strictObject({
    symbol,
    timeframe,
    start: barTime,
    end: barTime,
    limit: z
      .string()
      .regex(/^[1-9]\d{0,2}$/)
      .transform(Number)
      .pipe(z.number().max(200)),
    pageToken: historicalCursor.optional(),
  })
  .refine(({ start, end }) => {
    const span = Date.parse(end) - Date.parse(start);
    return span > 0 && span <= 31 * 86_400_000;
  });

const observation = z.object({
  symbol: z.string().regex(/^[A-Z][A-Z0-9.-]{0,14}$/),
  feed: z.literal('iex'),
  observedAt: time,
  receivedAt: time,
});
export const monitoring = z.strictObject({
  state: z.literal('UNAVAILABLE'),
  reason: z.literal('M02_APPROVAL_PENDING'),
});
export const endpoints = {
  health: z.object({ status: z.literal('OK') }),
  capabilities: z.object({ brokerage: z.boolean(), marketData: z.boolean(), monitoring }),
  'system/status': z.object({
    version: z.string(),
    node: z.string(),
    platform: z.string(),
    uptimeSeconds: z.number(),
    residentBytes: z.number(),
    execution: z.literal('PAPER'),
  }),
  'brokerage/account': z.object({
    currency: z.string().max(12),
    equity: exact,
    cash: exact,
    buyingPower: exact,
  }),
  'brokerage/positions': z
    .array(
      z.object({
        symbol: observation.shape.symbol,
        quantity: exact,
        side: z.enum(['long', 'short']),
        marketValue: exact,
        unrealizedProfitLoss: exact,
      }),
    )
    .max(500),
  'market/clock': z.object({
    observedAt: time,
    isOpen: z.boolean(),
    nextOpen: time,
    nextClose: time,
  }),
  'market/quotes': observation
    .extend({
      bidPrice: price.nullable(),
      askPrice: price.nullable(),
      bidSize: exact,
      askSize: exact,
    })
    .nullable(),
  'market/trades/latest': observation.extend({ tradePrice: price, size: exact }).nullable(),
  'market/bars': z.object({
    bars: z
      .array(
        observation.extend({ open: price, high: price, low: price, close: price, volume: exact }),
      )
      .max(200),
    nextPageToken: historicalCursor.nullable(),
  }),
};

export type Endpoint = keyof typeof endpoints;
export type Payload<K extends Endpoint> = z.output<(typeof endpoints)[K]>;
export const envelope = <T extends z.ZodType>(data: T) =>
  z.object({
    mode: z.literal('OPERATIONAL_READ_ONLY'),
    refreshedAt: time,
    data,
  });
