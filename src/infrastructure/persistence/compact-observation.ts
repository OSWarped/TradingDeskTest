import { createHash } from 'node:crypto';
import { z } from 'zod';
import type { Image } from './guarded-schema.js';
import type { SyntheticObservation } from './observation-protocol.js';

const digest = (domain: string, value: unknown) =>
  createHash('sha256')
    .update(JSON.stringify([domain, value]))
    .digest('hex');
const hash = z.string().regex(/^[a-f0-9]{64}$/);
const key = z
  .string()
  .min(1)
  .refine((value) => Buffer.byteLength(value) <= 128);
const instant = z.string().max(40).pipe(z.iso.datetime());
const compact = z.tuple([
  key,
  key,
  z.string().min(1).max(15),
  z.enum(['quote', 'trade']),
  instant,
  instant,
  hash,
  z.enum(['STATE_ELIGIBLE', 'HISTORY_ONLY']),
  z.string().min(1).max(64),
  z.literal(1),
  hash,
]);

export const observationMaterial = (input: SyntheticObservation) =>
  Object.entries(input).filter(
    ([field]) => !['id', 'correlationId', 'receivedAt', 'sessionId'].includes(field),
  );

export const observationMaterialDigest = (input: SyntheticObservation) =>
  digest('W04C/observation-material/v1', observationMaterial(input));

export function disclosePriorObservation(image: Image, original: SyntheticObservation): Image {
  return compact.parse([
    ...image.slice(0, 6),
    digest('W04C/observation-original-payload/v1', image[6]),
    ...image.slice(7),
    observationMaterialDigest(original),
  ]);
}

export function hashPriorObservationWitness(image: Image) {
  return digest('W04C/observation-row/v1', compact.parse(image));
}
