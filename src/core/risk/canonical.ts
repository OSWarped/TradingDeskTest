import { createHash } from 'node:crypto';

export type CanonicalValue =
  | string
  | number
  | boolean
  | null
  | readonly CanonicalValue[]
  | { readonly [key: string]: CanonicalValue | undefined };

/**
 * Deterministic JSON: object keys sorted by code unit, undefined members
 * omitted. Quantities are decimal strings; finite numbers appear only where
 * untrusted input supplied them (for example a proposal `version`) and are
 * recorded as given, never used in arithmetic.
 */
export function canonicalJson(value: CanonicalValue): string {
  if (value === null || typeof value === 'string' || typeof value === 'boolean')
    return JSON.stringify(value);
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) throw new RangeError('Non-finite number is not canonical');
    return JSON.stringify(value);
  }
  if (Array.isArray(value))
    return `[${(value as readonly CanonicalValue[]).map(canonicalJson).join(',')}]`;
  const record = value as Readonly<Record<string, CanonicalValue | undefined>>;
  const members = Object.keys(record)
    .filter((key) => record[key] !== undefined)
    .sort()
    .map((key) => `${JSON.stringify(key)}:${canonicalJson(record[key] as CanonicalValue)}`);
  return `{${members.join(',')}}`;
}

export function sha256Hex(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex');
}

export function digest(value: CanonicalValue): string {
  return sha256Hex(canonicalJson(value));
}
