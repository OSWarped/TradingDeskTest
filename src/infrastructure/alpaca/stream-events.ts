import { createHash, randomUUID } from 'node:crypto';
import { z } from 'zod';
import type { CorrelationId, EventId } from '../../core/domain/identifiers.js';
import type { MarketObservation } from '../../core/contracts/market-stream.js';
import { JsonNumber, symbolPattern } from './transport.js';

const numeric = z.instanceof(JsonNumber).transform((value) => value.source);
const positive = (value: string) => /[1-9]/.test(value.split(/[eE]/)[0] ?? '');
const price = numeric.pipe(
  z
    .string()
    .max(128)
    .regex(/^\d+(?:\.\d+)?(?:[eE][+-]?\d{1,3})?$/),
);
const size = numeric.pipe(z.string().regex(/^\d{1,20}$/));
const timestamp = z.iso
  .datetime({ offset: true })
  .refine((value) => Number.isFinite(Date.parse(value)) && !/\.\d{10,}/.test(value))
  .transform((value) =>
    new Date(value)
      .toISOString()
      .replace(/\.\d{3}Z$/, `.${(/\.(\d+)/.exec(value)?.[1] ?? '').padEnd(9, '0')}Z`),
  );
const symbol = z.string().regex(symbolPattern);
const exchange = z.string().regex(/^[A-Z]$/);
const conditions = z.array(z.string().max(4)).max(32);
const metadata = { S: symbol, t: timestamp, z: z.enum(['A', 'B', 'C']), c: conditions };
const quote = z.object({
  ...metadata,
  T: z.literal('q'),
  bp: price,
  ap: price,
  bs: size,
  as: size,
  bx: exchange.or(z.literal('')),
  ax: exchange.or(z.literal('')),
});
const trade = z.object({
  ...metadata,
  T: z.literal('t'),
  i: size,
  x: exchange,
  p: price.refine(positive),
  s: size.refine(positive),
});
const correction = z.discriminatedUnion('T', [
  z.object({
    T: z.literal('c'),
    S: symbol,
    x: exchange,
    oi: size,
    ci: size,
    t: timestamp,
    op: price.refine(positive),
    cp: price.refine(positive),
    os: size.refine(positive),
    cs: size.refine(positive),
    oc: conditions,
    cc: conditions,
    z: metadata.z,
  }),
  z.object({
    T: z.literal('x'),
    S: symbol,
    x: exchange,
    i: size,
    t: timestamp,
    p: price.refine(positive),
    s: size.refine(positive),
    a: z.enum(['C', 'E']),
    z: metadata.z,
  }),
]);
const observation = z.discriminatedUnion('T', [quote, trade]);
export const envelope = z.array(z.record(z.string(), z.unknown())).min(1).max(512);

export function decodeFrame(text: string) {
  const decoded: unknown = JSON.parse(text, (_key, value: unknown, context?: { source: string }) =>
    typeof value === 'number' && context ? new JsonNumber(context.source) : value,
  );
  return envelope.parse(decoded);
}

export function normalizeFrame(
  messages: ReturnType<typeof decodeFrame>,
  watched: ReadonlySet<string>,
  sessionId: string,
  receivedAt: string,
  feed: 'iex' | 'test' = 'iex',
) {
  const observations: MarketObservation[] = [];
  const corrections: { symbol: string; reason: 'trade_correction' | 'trade_cancellation' }[] = [];
  for (const message of messages) {
    if (message.T === 'c' || message.T === 'x') {
      const value = correction.parse(message);
      if (!watched.has(value.S)) throw new Error('Unexpected correction symbol');
      corrections.push({
        symbol: value.S,
        reason: value.T === 'c' ? 'trade_correction' : 'trade_cancellation',
      });
      continue;
    }
    const raw = observation.parse(message);
    if (!watched.has(raw.S)) throw new Error('Unexpected observation symbol');
    if (Date.parse(raw.t) - Date.parse(receivedAt) > 60_000) {
      throw new Error('Observation exceeds clock tolerance');
    }
    const identityFields =
      raw.T === 't'
        ? ['alpaca', feed, raw.S, raw.T, raw.z, raw.x, raw.t.slice(0, 10), raw.i]
        : [
            'alpaca',
            feed,
            raw.S,
            raw.T,
            raw.z,
            raw.t,
            raw.bp,
            raw.ap,
            raw.bs,
            raw.as,
            raw.bx,
            raw.ax,
            raw.c,
          ];
    const base = {
      id: randomUUID() as EventId,
      correlationId: sessionId as CorrelationId,
      identity: createHash('sha256').update(JSON.stringify(identityFields)).digest('hex'),
      sessionId,
      provider: 'alpaca',
      feed,
      symbol: raw.S,
      observedAt: raw.t,
      receivedAt,
      tape: raw.z,
      conditions: raw.c,
    };
    observations.push(
      raw.T === 't'
        ? { ...base, kind: 'trade', tradeId: raw.i, price: raw.p, size: raw.s, exchange: raw.x }
        : {
            ...base,
            kind: 'quote',
            bid: positive(raw.bp) ? raw.bp : null,
            ask: positive(raw.ap) ? raw.ap : null,
            bidSize: raw.bs,
            askSize: raw.as,
            bidExchange: raw.bx,
            askExchange: raw.ax,
          },
    );
  }
  return { observations, corrections };
}
