import { canonicalJson, digest, type CanonicalValue } from '../risk/canonical.js';
import { UniverseError } from './universe.js';

/**
 * The Stage 2 sector map (M10 SECT S30, Amendment 04 SM-FILE): a separate,
 * versioned file tied to one universe by its content hash, so the universe file
 * and its hash stay unchanged. Each member has exactly one GICS sector. The file
 * is drafted by the working session and reviewed by the owner before use.
 */
export const sectorFormat = 'm10-sectors-v1';

export const gicsSectors = Object.freeze([
  'Communication Services',
  'Consumer Discretionary',
  'Consumer Staples',
  'Energy',
  'Financials',
  'Health Care',
  'Industrials',
  'Information Technology',
  'Materials',
  'Real Estate',
  'Utilities',
] as const);

export interface SectorContent {
  readonly format: typeof sectorFormat;
  readonly universeContentHash: string;
  /** Where the classifications came from, in words; never used for logic. */
  readonly source: string;
  readonly sectors: Readonly<Record<string, string>>;
}

const hashPattern = /^[0-9a-f]{64}$/;
const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

export function sectorHash(content: SectorContent): string {
  return digest(content as unknown as CanonicalValue);
}

export function serializeSectors(content: SectorContent): string {
  return `${canonicalJson({ ...content, contentHash: sectorHash(content) })}\n`;
}

/**
 * Validate a sector file against the universe it names. Every universe member
 * must have a known sector and no other symbol may appear. Returns the map.
 */
export function validateSectors(
  input: unknown,
  universe: { readonly contentHash: string; readonly symbols: readonly string[] },
): { readonly contentHash: string; readonly sectors: ReadonlyMap<string, string> } {
  if (!isRecord(input)) throw new UniverseError('sectors');
  const { contentHash, ...content } = input;
  const keys = Object.keys(content).sort();
  if (
    keys.join(',') !== 'format,sectors,source,universeContentHash' ||
    content.format !== sectorFormat ||
    typeof content.source !== 'string' ||
    content.source.trim() === '' ||
    content.source.length > 512 ||
    typeof contentHash !== 'string' ||
    !hashPattern.test(contentHash) ||
    !isRecord(content.sectors)
  )
    throw new UniverseError('sectors');
  if (content.universeContentHash !== universe.contentHash) throw new UniverseError('sectors');
  const entries = Object.entries(content.sectors);
  const known: readonly string[] = gicsSectors;
  if (
    entries.length !== universe.symbols.length ||
    entries.some(
      ([symbol, sector]) =>
        !universe.symbols.includes(symbol) || typeof sector !== 'string' || !known.includes(sector),
    )
  )
    throw new UniverseError('sectors');
  if (digest(content as CanonicalValue) !== contentHash) throw new UniverseError('hash');
  return Object.freeze({
    contentHash,
    sectors: new Map(entries.map(([symbol, sector]) => [symbol, String(sector)])),
  });
}
