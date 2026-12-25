import { describe, expect, it } from 'vitest';
import {
  gicsSectors,
  sectorFormat,
  sectorHash,
  serializeSectors,
  validateSectors,
  type SectorContent,
} from '../../src/core/universe/sectors.js';
import { UniverseError } from '../../src/core/universe/universe.js';

const universe = { contentHash: 'b'.repeat(64), symbols: ['AAA', 'BBB', 'CCC'] };
const content: SectorContent = {
  format: sectorFormat,
  universeContentHash: universe.contentHash,
  source: 'Owner-reviewed GICS classification',
  sectors: { AAA: 'Information Technology', BBB: 'Energy', CCC: 'Information Technology' },
};
const file = (value: SectorContent = content) =>
  JSON.parse(serializeSectors(value)) as Record<string, unknown>;
const category = (input: unknown) => {
  try {
    validateSectors(input, universe);
  } catch (error) {
    expect(error).toBeInstanceOf(UniverseError);
    return (error as UniverseError).category;
  }
  return 'accepted';
};

describe('m10-sectors-v1', () => {
  it('round-trips and returns the map with the content hash', () => {
    const result = validateSectors(file(), universe);
    expect(result.contentHash).toBe(sectorHash(content));
    expect([...result.sectors]).toEqual([
      ['AAA', 'Information Technology'],
      ['BBB', 'Energy'],
      ['CCC', 'Information Technology'],
    ]);
    expect(serializeSectors(content)).toBe(serializeSectors({ ...content }));
    expect(gicsSectors).toHaveLength(11);
  });

  it.each([
    ['another universe', { ...content, universeContentHash: 'c'.repeat(64) }],
    ['a missing member', { ...content, sectors: { AAA: 'Energy', BBB: 'Energy' } }],
    ['an extra symbol', { ...content, sectors: { ...content.sectors, DDD: 'Energy' } }],
    ['an unknown sector', { ...content, sectors: { ...content.sectors, AAA: 'Tech' } }],
    ['an empty source', { ...content, source: ' ' }],
    ['a long source', { ...content, source: 'x'.repeat(513) }],
    ['another format', { ...content, format: 'm10-sectors-v2' as typeof sectorFormat }],
  ])('refuses %s', (_name, value) => {
    expect(category(file(value))).toBe('sectors');
  });

  it('refuses an extra key, a missing hash and a non-object', () => {
    expect(category({ ...file(), note: 'x' })).toBe('sectors');
    const unhashed = file();
    delete unhashed.contentHash;
    expect(category(unhashed)).toBe('sectors');
    expect(category([])).toBe('sectors');
    expect(category(null)).toBe('sectors');
  });

  it('refuses an edited map whose hash no longer matches', () => {
    const edited = file();
    edited.sectors = { ...content.sectors, BBB: 'Utilities' };
    expect(category(edited)).toBe('hash');
  });
});
