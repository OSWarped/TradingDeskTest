import { createHash } from 'node:crypto';
import type { Image } from './guarded-schema.js';
import { qualifiedGapImage } from './gap-lifecycle.js';

const digest = (domain: string, image: Image) =>
  createHash('sha256').update(JSON.stringify([domain, ...image]));

export function discloseGap(image: Image): Image {
  if (!qualifiedGapImage(image)) throw new Error('COMPACT_GAP_IMAGE_REJECTED');
  const disclosed = [...image];
  disclosed[5] = digest('W04C/gap-reason/v1', [image[5] ?? null]).digest('base64');
  disclosed[6] = digest('W04C/gap-latest-reason/v1', [image[6] ?? null]).digest('base64');
  return disclosed;
}

function validLeaf(leaf: Image[number] | undefined) {
  return (
    typeof leaf === 'string' &&
    /^[A-Za-z0-9+/]{43}=$/.test(leaf) &&
    Buffer.from(leaf, 'base64').toString('base64') === leaf
  );
}

export function hashGapWitness(witness: Image): string {
  if (
    !validLeaf(witness[5]) ||
    !validLeaf(witness[6]) ||
    !qualifiedGapImage([...witness.slice(0, 5), '', '', ...witness.slice(7)])
  )
    throw new Error('COMPACT_GAP_WITNESS_REJECTED');
  return digest('W04C/gap-row/v1', witness).digest('hex');
}
