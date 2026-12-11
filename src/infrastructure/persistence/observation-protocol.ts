import { createHash } from 'node:crypto';
import { z } from 'zod';
import { encodeCanonicalEvidence, parseDocument } from '../wal-receipts.js';

export const observationLimits = {
  queueCount: 10_000,
  queueBytes: 16 * 1024 * 1024,
  itemBytes: 8192,
  batchCount: 100,
  batchBytes: 512 * 1024,
  dispatchFrameBytes: 520 * 1024,
  controlFrameBytes: 16 * 1024,
  flushMs: 50,
  terminalMs: 2000,
} as const;

const text = z.string().max(observationLimits.itemBytes);
const decimal = text.regex(/^\d+(?:\.\d+)?$/);
const base = {
  id: text.min(1),
  correlationId: text.min(1),
  identity: text.min(1),
  sessionId: text.min(1),
  provider: text.min(1),
  feed: text.min(1),
  symbol: text.min(1).max(15),
  observedAt: z.iso.datetime(),
  receivedAt: z.iso.datetime(),
  tape: text,
  conditions: z.array(text).max(500),
};
const observation = z.discriminatedUnion('kind', [
  z.strictObject({
    ...base,
    kind: z.literal('quote'),
    bid: decimal.nullable(),
    ask: decimal.nullable(),
    bidSize: decimal,
    askSize: decimal,
    bidExchange: text,
    askExchange: text,
  }),
  z.strictObject({
    ...base,
    kind: z.literal('trade'),
    tradeId: text.min(1),
    price: decimal,
    size: decimal,
    exchange: text,
  }),
]);
export type SyntheticObservation = z.infer<typeof observation>;

export function encodeObservation(input: unknown): string {
  // Bound bytes, field cardinality and nesting before schema validation copies the value.
  const encoded = encodeCanonicalEvidence(input, observationLimits.itemBytes);
  observation.parse(JSON.parse(encoded));
  return encoded;
}

const header = {
  v: z.literal(2),
  pid: z.number().int().positive().max(0xffffffff),
  generation: z.uuid(),
  sequence: z.number().int().positive().max(Number.MAX_SAFE_INTEGER),
  digest: z.string().regex(/^[a-f0-9]{64}$/),
  count: z.number().int().min(1).max(observationLimits.batchCount),
  bytes: z.number().int().min(2).max(observationLimits.batchBytes),
};
const dispatchFields = {
  ...header,
  type: z.literal('BATCH_DISPATCH'),
  items: z.array(z.unknown()).min(1).max(observationLimits.batchCount),
};
const replyFields = {
  ...header,
  type: z.enum([
    'BATCH_RECEIVED',
    'BATCH_REJECTED',
    'SYNTHETIC_COMPLETION',
    'SYNTHETIC_FAILURE',
    'DURABLE_EFFECTS_RECORDED',
  ]),
  decodeUs: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER),
  rss: z.number().int().positive().max(Number.MAX_SAFE_INTEGER),
};
const transport = { v: z.literal(3), launch: z.uuid() };
const dispatchSchema = z.discriminatedUnion('v', [
  z.strictObject(dispatchFields),
  z.strictObject({ ...dispatchFields, ...transport }),
]);
const legacyReply = z.strictObject(replyFields);
const replySchema = z.discriminatedUnion('v', [
  legacyReply,
  z.strictObject({ ...replyFields, ...transport }),
]);
export type BatchReply = z.infer<typeof legacyReply> & { launch?: string };
export type BatchIdentity = Omit<BatchReply, 'type' | 'decodeUs' | 'rss' | 'launch'>;
const hash = (canonical: string) => createHash('sha256').update(canonical).digest('hex');

function canonicalBatch<T>(items: readonly T[], encode: (item: T) => string) {
  if (items.length < 1 || items.length > observationLimits.batchCount)
    throw new Error('BATCH_ENCODING_REJECTED');
  let bytes = 1;
  const parts = items.map((item) => {
    const text = encode(item);
    const length = Buffer.byteLength(text);
    bytes += length + 1;
    if (length > observationLimits.itemBytes || bytes > observationLimits.batchBytes)
      throw new Error('BATCH_ENCODING_REJECTED');
    return text;
  });
  return { body: '[' + parts.join(',') + ']', bytes };
}

export function encodeDispatch(
  pid: number,
  generation: string,
  sequence: number,
  items: readonly string[],
  launch?: string,
) {
  if (!Number.isSafeInteger(sequence) || sequence < 1) throw new Error('BATCH_SEQUENCE_REJECTED');
  const { body, bytes } = canonicalBatch(items, (item) => item);
  const identity: BatchIdentity = {
    v: 2,
    pid,
    generation,
    sequence,
    count: items.length,
    bytes,
    digest: hash(body),
  };
  const frame =
    '@' +
    JSON.stringify({
      ...identity,
      ...(launch === undefined ? {} : { v: 3, launch }),
      type: 'BATCH_DISPATCH',
    }).slice(0, -1) +
    ',"items":' +
    body +
    '}\n';
  if (Buffer.byteLength(frame) > observationLimits.dispatchFrameBytes)
    throw new Error('BATCH_ENCODING_REJECTED');
  return { identity, frame };
}

export function decodeDispatchWithInput(json: string) {
  const message = dispatchSchema.parse(parseDocument(json, observationLimits.dispatchFrameBytes));
  const { pid, generation, sequence, digest, count, bytes, items } = message;
  const identity: BatchIdentity = { v: 2, pid, generation, sequence, digest, count, bytes };
  const canonical = canonicalBatch(items, encodeObservation);
  if (
    identity.count !== items.length ||
    identity.bytes !== canonical.bytes ||
    identity.digest !== hash(canonical.body)
  )
    throw new Error('BATCH_IDENTITY_REJECTED');
  return { identity, input: items, launch: message.v === 3 ? message.launch : undefined };
}

export function decodeDispatch(json: string) {
  return decodeDispatchWithInput(json).identity;
}

export function decodeBatchReply(json: string): BatchReply {
  const message = replySchema.parse(parseDocument(json, observationLimits.controlFrameBytes));
  return { ...message, v: 2 };
}

export function encodeBatchReply(
  identity: BatchIdentity,
  pid: number,
  type: BatchReply['type'],
  decodeUs: number,
  launch?: string,
): string {
  return (
    '@' +
    JSON.stringify({
      ...identity,
      ...(launch === undefined ? {} : { v: 3, launch }),
      pid,
      type,
      decodeUs,
      rss: process.memoryUsage.rss(),
    }) +
    '\n'
  );
}

export function matchesBatch(identity: BatchIdentity, reply: BatchReply): boolean {
  return (
    identity.generation === reply.generation &&
    identity.sequence === reply.sequence &&
    identity.digest === reply.digest &&
    identity.bytes === reply.bytes &&
    identity.count === reply.count
  );
}

// The first byte selects the frame limit. Neither prefix nor newline can
// change a frame's budget after its first byte has been consumed.
export function pipeDecoder(
  observationFrameBytes: number,
  receive: (kind: 'observation' | 'lifecycle' | 'durable' | 'recovery', json: string) => void,
  reject: () => void,
) {
  const buffer = Buffer.alloc(
    Math.max(observationFrameBytes, observationLimits.controlFrameBytes) - 1,
  );
  const utf8 = new TextDecoder('utf-8', { fatal: true });
  let offset = 0;
  let failed = false;
  const fail = () => {
    if (failed) return;
    failed = true;
    reject();
  };
  return {
    push(chunk: Buffer) {
      try {
        let start = 0;
        while (!failed && start < chunk.length) {
          const newline = chunk.indexOf(10, start);
          const end = newline < 0 ? chunk.length : newline;
          const prefix = offset === 0 ? chunk[start] : buffer[0];
          const tagged = prefix === 64;
          const durable = prefix === 35;
          const recovery = prefix === 33;
          const limit = tagged ? observationFrameBytes : observationLimits.controlFrameBytes;
          if (offset + end - start >= limit) {
            fail();
            return;
          }
          chunk.copy(buffer, offset, start, end);
          offset += end - start;
          if (newline < 0) return;
          const json = utf8.decode(buffer.subarray(tagged || durable || recovery ? 1 : 0, offset));
          offset = 0;
          receive(
            tagged ? 'observation' : durable ? 'durable' : recovery ? 'recovery' : 'lifecycle',
            json,
          );
          start = newline + 1;
        }
      } catch {
        fail();
      }
    },
    finish() {
      if (offset) fail();
    },
  };
}
