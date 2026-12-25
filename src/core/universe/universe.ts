import { canonicalJson, digest, type CanonicalValue } from '../risk/canonical.js';
import { Decimal } from '../money/decimal.js';
import { symbolPattern } from '../risk/policy.js';
import type { EquityAsset } from '../contracts/provider-readers.js';

/**
 * M10 universe rule U1 (owner selection UNIV = U1-50). A fixed list of US
 * common stocks chosen once, point-in-time, by average IEX dollar volume over
 * the 60 sessions ending on the selection date. The rule is pure: inputs are
 * the asset list, the session calendar and raw (unadjusted) daily bars; the
 * output is a canonical document with a content hash. Fetch times are not
 * part of the content.
 *
 * Known bias (stated in every document): the candidate pool is today's asset
 * list, so companies delisted since the selection date are missing.
 */

export const universeFormat = 'm10-universe-v1';

export const universeRule = Object.freeze({
  id: 'U1',
  version: '2',
  exchanges: Object.freeze(['NASDAQ', 'NYSE'] as const),
  selectionDate: '2020-10-23',
  windowSessions: 60,
  minBarsInWindow: 54,
  minClose: '5',
  size: 50,
  /**
   * Foreign issuers whose provider name lacks depositary words, found in the
   * owner's review of the first U1 list (M10 Amendment 02). Excluded as ADRs.
   */
  excludedSymbols: Object.freeze(['TSM'] as const),
  /** Keep only the most-traded share class of one issuer (e.g. GOOGL over GOOG). */
  oneShareClassPerIssuer: true,
});

export type UniverseRule = typeof universeRule;

/**
 * Name-based exclusions, applied case-insensitively to the provider's asset
 * name. They are heuristics: a fund or ADR whose name lacks these words can
 * still qualify, which is why the owner reviews the member list.
 */
export const nameExclusions = Object.freeze({
  fund: /\b(?:ETFs?|ETNs?|Fund|Funds|Trust|Index|iShares|SPDR|ProShares|Direxion|Vanguard|WisdomTree|VanEck|Global X|Leveraged|Inverse|UltraPro|Ultra|Bull|Bear|[23]X)\b/i,
  depositary: /\b(?:ADRs?|ADSs?|American Depositary|Depositary)\b/i,
  nonCommon:
    /\b(?:Warrants?|Rights?|Units?|Preferred|Notes?|Debentures?|Bonds?|Acquisition Corp(?:oration)?)\b/i,
});

export type ExclusionCategory = keyof typeof nameExclusions;

export const universeLimitation =
  'The candidate pool is the current asset list, so companies delisted since the selection date are missing (survivorship bias). IEX volume is a fraction of consolidated volume; ranks reflect IEX activity. Name-based exclusions are heuristics.';

export class UniverseError extends Error {
  public constructor(
    readonly category: 'calendar' | 'input' | 'size' | 'format' | 'hash' | 'members' | 'sectors',
  ) {
    super(`Universe refused: ${category}`);
    this.name = 'UniverseError';
  }
}

/** One raw daily bar: session date, close and volume as decimal strings. */
export interface ScreenBar {
  readonly date: string;
  readonly close: string;
  readonly volume: string;
}

export interface ScreenInput {
  readonly provider: string;
  readonly feed: string;
  readonly assets: readonly EquityAsset[];
  /** Session dates (YYYY-MM-DD), ascending, from the benchmark's bars. */
  readonly calendar: readonly string[];
  /** Raw daily bars per symbol. */
  readonly bars: ReadonlyMap<string, readonly ScreenBar[]>;
}

export interface UniverseMember {
  readonly rank: number;
  readonly symbol: string;
  readonly name: string;
  readonly exchange: 'NYSE' | 'NASDAQ';
  readonly close: string;
  readonly averageDollarVolume: string;
  readonly barsInWindow: number;
}

export interface UniverseCounts {
  readonly assets: number;
  readonly notTradable: number;
  readonly excludedByName: Readonly<Record<ExclusionCategory, number>>;
  readonly insufficientHistory: number;
  readonly belowMinClose: number;
  readonly eligible: number;
  readonly excludedBySymbol: number;
  readonly duplicateShareClass: number;
}

export interface UniverseContent {
  readonly format: typeof universeFormat;
  readonly rule: {
    readonly id: string;
    readonly version: string;
    readonly exchanges: readonly string[];
    readonly selectionDate: string;
    readonly windowSessions: number;
    readonly minBarsInWindow: number;
    readonly minClose: string;
    readonly size: number;
    readonly excludedSymbols: readonly string[];
    readonly oneShareClassPerIssuer: boolean;
    readonly nameExclusions: Readonly<Record<ExclusionCategory, string>>;
  };
  readonly provider: string;
  readonly feed: string;
  readonly adjustment: 'raw';
  readonly window: { readonly start: string; readonly end: string; readonly sessions: number };
  readonly counts: UniverseCounts;
  readonly members: readonly UniverseMember[];
  readonly limitation: string;
}

export interface UniverseDocument extends UniverseContent {
  readonly contentHash: string;
  readonly fetchedAt?: string;
}

const datePattern = /^\d{4}-\d{2}-\d{2}$/;
const decimalPattern = /^(0|[1-9]\d{0,11})(\.\d{1,12})?$/;
const volumePattern = /^(0|[1-9]\d{0,18})$/;
const hashPattern = /^[0-9a-f]{64}$/;

export function ruleRecord(): UniverseContent['rule'] {
  return {
    id: universeRule.id,
    version: universeRule.version,
    exchanges: [...universeRule.exchanges],
    selectionDate: universeRule.selectionDate,
    windowSessions: universeRule.windowSessions,
    minBarsInWindow: universeRule.minBarsInWindow,
    minClose: universeRule.minClose,
    size: universeRule.size,
    excludedSymbols: [...universeRule.excludedSymbols],
    oneShareClassPerIssuer: universeRule.oneShareClassPerIssuer,
    nameExclusions: {
      fund: nameExclusions.fund.source,
      depositary: nameExclusions.depositary.source,
      nonCommon: nameExclusions.nonCommon.source,
    },
  };
}

/** The `windowSessions` session dates ending on the selection date. */
export function screenWindow(calendar: readonly string[]): readonly string[] {
  for (let index = 0; index < calendar.length; index++) {
    const date = calendar[index] ?? '';
    if (!datePattern.test(date) || (index > 0 && (calendar[index - 1] ?? '') >= date))
      throw new UniverseError('calendar');
  }
  const end = calendar.indexOf(universeRule.selectionDate);
  if (end < 0 || end + 1 < universeRule.windowSessions) throw new UniverseError('calendar');
  return calendar.slice(end + 1 - universeRule.windowSessions, end + 1);
}

function exclusionOf(name: string): ExclusionCategory | null {
  for (const category of Object.keys(nameExclusions) as ExclusionCategory[])
    if (nameExclusions[category].test(name)) return category;
  return null;
}

const excludedSymbolSet: ReadonlySet<string> = new Set(universeRule.excludedSymbols);

/**
 * The issuer part of an asset name: the text before any share-class words,
 * lower-cased with punctuation removed. "Alphabet Inc. Class A Common Stock"
 * and "Alphabet Inc. Class C Capital Stock" both give "alphabetinc".
 */
export function issuerKey(name: string): string {
  const head = name.split(/\bclass\b/i)[0] ?? '';
  return head
    .replace(/\b(?:common|capital|ordinary)\s+(?:stock|shares)\b.*$/i, '')
    .toLowerCase()
    .replace(/[^a-z0-9]/g, '');
}

/** Whether an asset can qualify before its bars are known (tradable, not excluded). */
export function isScreenCandidate(asset: EquityAsset): boolean {
  return (
    asset.tradable &&
    symbolPattern.test(asset.symbol) &&
    !excludedSymbolSet.has(asset.symbol) &&
    exclusionOf(asset.name) === null
  );
}

/** Apply rule U1. Throws `UniverseError`; never returns a short list. */
export function selectUniverse(input: ScreenInput): UniverseContent {
  const window = screenWindow(input.calendar);
  const inWindow = new Set(window);
  const minClose = Decimal.parse(universeRule.minClose);
  const excluded: Record<ExclusionCategory, number> = { fund: 0, depositary: 0, nonCommon: 0 };
  let notTradable = 0;
  let insufficientHistory = 0;
  let belowMinClose = 0;
  let excludedBySymbol = 0;
  const seen = new Set<string>();
  const eligible: Omit<UniverseMember, 'rank'>[] = [];

  for (const asset of input.assets) {
    if (!symbolPattern.test(asset.symbol) || seen.has(asset.symbol))
      throw new UniverseError('input');
    seen.add(asset.symbol);
    if (!asset.tradable) {
      notTradable++;
      continue;
    }
    if (excludedSymbolSet.has(asset.symbol)) {
      excludedBySymbol++;
      continue;
    }
    const category = exclusionOf(asset.name);
    if (category) {
      excluded[category]++;
      continue;
    }
    const bars = (input.bars.get(asset.symbol) ?? []).filter((bar) => inWindow.has(bar.date));
    const dates = new Set<string>();
    let total = Decimal.zero();
    let last: Decimal | null = null;
    for (const bar of bars) {
      if (dates.has(bar.date) || !decimalPattern.test(bar.close) || !volumePattern.test(bar.volume))
        throw new UniverseError('input');
      dates.add(bar.date);
      const close = Decimal.parse(bar.close);
      total = total.add(close.multiply(Decimal.parse(bar.volume)));
      if (bar.date === universeRule.selectionDate) last = close;
    }
    if (bars.length < universeRule.minBarsInWindow || last === null) {
      insufficientHistory++;
      continue;
    }
    if (last.compare(minClose) < 0) {
      belowMinClose++;
      continue;
    }
    eligible.push({
      symbol: asset.symbol,
      name: asset.name,
      exchange: asset.exchange,
      close: last.toString(),
      averageDollarVolume: total
        .divide(Decimal.parse(String(bars.length)), 2, 'HALF_EVEN')
        .toString(),
      barsInWindow: bars.length,
    });
  }

  eligible.sort(
    (a, b) =>
      Decimal.parse(b.averageDollarVolume).compare(Decimal.parse(a.averageDollarVolume)) ||
      (a.symbol < b.symbol ? -1 : 1),
  );
  const issuers = new Set<string>();
  const distinct = eligible.filter((member) => {
    const key = issuerKey(member.name);
    if (key === '') return true;
    if (issuers.has(key)) return false;
    issuers.add(key);
    return true;
  });
  const duplicateShareClass = eligible.length - distinct.length;
  if (distinct.length < universeRule.size) throw new UniverseError('size');
  const members = distinct
    .slice(0, universeRule.size)
    .map((member, index) => Object.freeze({ rank: index + 1, ...member }));

  return Object.freeze({
    format: universeFormat,
    rule: ruleRecord(),
    provider: input.provider,
    feed: input.feed,
    adjustment: 'raw',
    window: { start: window[0] ?? '', end: window.at(-1) ?? '', sessions: window.length },
    counts: {
      assets: input.assets.length,
      notTradable,
      excludedByName: excluded,
      insufficientHistory,
      belowMinClose,
      eligible: distinct.length,
      excludedBySymbol,
      duplicateShareClass,
    },
    members: Object.freeze(members),
    limitation: universeLimitation,
  });
}

export function universeHash(content: UniverseContent): string {
  return digest(content as unknown as CanonicalValue);
}

/** Deterministic serialization (sorted keys) with the hash and an optional fetch time. */
export function serializeUniverse(content: UniverseContent, fetchedAt?: string): string {
  const document: UniverseDocument = {
    ...content,
    contentHash: universeHash(content),
    ...(fetchedAt === undefined ? {} : { fetchedAt }),
  };
  return `${canonicalJson(document as unknown as CanonicalValue)}\n`;
}

const contentKeys = [
  'adjustment',
  'counts',
  'feed',
  'format',
  'limitation',
  'members',
  'provider',
  'rule',
  'window',
];
const memberKeys = [
  'averageDollarVolume',
  'barsInWindow',
  'close',
  'exchange',
  'name',
  'rank',
  'symbol',
];
const sourcePattern = /^[a-z][a-z0-9-]{0,31}$/;
const instantPattern = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?Z$/;
const windowKeys = ['end', 'sessions', 'start'];
const countKeys = [
  'assets',
  'belowMinClose',
  'duplicateShareClass',
  'eligible',
  'excludedByName',
  'excludedBySymbol',
  'insufficientHistory',
  'notTradable',
];
const exclusionKeys = ['depositary', 'fund', 'nonCommon'];

const isCount = (value: unknown): value is number =>
  Number.isSafeInteger(value) && (value as number) >= 0;

/**
 * Counts must have the exact U1 shape and add up: every asset is counted in
 * exactly one bucket, and at least `size` stocks were eligible.
 */
function validCounts(counts: unknown): boolean {
  if (!isRecord(counts) || !hasExactKeys(counts, countKeys)) return false;
  const byName = counts.excludedByName;
  if (!isRecord(byName) || !hasExactKeys(byName, exclusionKeys)) return false;
  const buckets = [
    counts.notTradable,
    counts.excludedBySymbol,
    byName.fund,
    byName.depositary,
    byName.nonCommon,
    counts.insufficientHistory,
    counts.belowMinClose,
    counts.duplicateShareClass,
    counts.eligible,
  ];
  if (!isCount(counts.assets) || !buckets.every(isCount)) return false;
  const counted = buckets.reduce((total, value) => total + value, 0);
  return counted === counts.assets && (counts.eligible as number) >= universeRule.size;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function hasExactKeys(value: Record<string, unknown>, keys: readonly string[]): boolean {
  const actual = Object.keys(value).sort();
  return actual.length === keys.length && actual.every((key, index) => key === keys[index]);
}

function isCleanName(value: unknown): value is string {
  if (typeof value !== 'string' || value.length > 256) return false;
  for (let index = 0; index < value.length; index++) {
    const code = value.charCodeAt(index);
    if (code < 0x20 || code === 0x7f) return false;
  }
  return true;
}

/** Check one member against everything rule U1 guarantees about it. */
function validMember(member: unknown, rank: number): member is UniverseMember {
  if (!isRecord(member) || !hasExactKeys(member, memberKeys)) return false;
  const { averageDollarVolume, barsInWindow, close, exchange, name, symbol } = member;
  return (
    member.rank === rank &&
    typeof symbol === 'string' &&
    symbolPattern.test(symbol) &&
    !excludedSymbolSet.has(symbol) &&
    isCleanName(name) &&
    exclusionOf(name) === null &&
    (exchange === 'NYSE' || exchange === 'NASDAQ') &&
    typeof close === 'string' &&
    decimalPattern.test(close) &&
    Decimal.parse(close).compare(Decimal.parse(universeRule.minClose)) >= 0 &&
    typeof averageDollarVolume === 'string' &&
    /^(0|[1-9]\d{0,30})\.\d{2}$/.test(averageDollarVolume) &&
    Number.isSafeInteger(barsInWindow) &&
    (barsInWindow as number) >= universeRule.minBarsInWindow &&
    (barsInWindow as number) <= universeRule.windowSessions
  );
}

/**
 * Validate an untrusted universe document read back from a file: its exact
 * shape (top-level, window, counts and member keys; counts that add up; a
 * UTC fetch time), well-formed provider and feed names, the rule this code
 * implements, every member against rule U1 (no
 * excluded symbol or name, one issuer per share class, close at or above the
 * floor, ranks in volume order), and the content hash.
 *
 * The hash detects accidental change. It is not a signature: someone who
 * edits the file and recomputes the hash can still produce a document that
 * passes. The owner-reviewed hash is recorded in the M10 milestone record, and
 * `backtest:fetch --universe` prints it so a fetch can be matched to it.
 * Returns the member symbols, sorted.
 */
export function validateUniverse(input: unknown): {
  readonly contentHash: string;
  readonly symbols: readonly string[];
} {
  if (!isRecord(input)) throw new UniverseError('format');
  const { contentHash, fetchedAt, ...content } = input;
  if (!hasExactKeys(content, contentKeys) || content.format !== universeFormat)
    throw new UniverseError('format');
  if (fetchedAt !== undefined && (typeof fetchedAt !== 'string' || !instantPattern.test(fetchedAt)))
    throw new UniverseError('format');
  if (typeof contentHash !== 'string' || !hashPattern.test(contentHash))
    throw new UniverseError('hash');
  const { adjustment, feed, limitation, provider, rule, window } = content;
  if (
    !isRecord(rule) ||
    !isRecord(window) ||
    !hasExactKeys(window, windowKeys) ||
    !validCounts(content.counts) ||
    adjustment !== 'raw' ||
    limitation !== universeLimitation ||
    typeof provider !== 'string' ||
    !sourcePattern.test(provider) ||
    typeof feed !== 'string' ||
    !sourcePattern.test(feed) ||
    window.end !== universeRule.selectionDate ||
    window.sessions !== universeRule.windowSessions ||
    typeof window.start !== 'string' ||
    !datePattern.test(window.start) ||
    window.start >= window.end
  )
    throw new UniverseError('format');
  let ruleText: string;
  try {
    ruleText = canonicalJson(rule as CanonicalValue);
  } catch {
    throw new UniverseError('format');
  }
  if (ruleText !== canonicalJson(ruleRecord())) throw new UniverseError('format');
  const members = content.members;
  if (!Array.isArray(members) || members.length !== universeRule.size)
    throw new UniverseError('members');
  const symbols = new Set<string>();
  const issuers = new Set<string>();
  let previous: UniverseMember | null = null;
  members.forEach((member: unknown, index) => {
    if (!validMember(member, index + 1) || symbols.has(member.symbol))
      throw new UniverseError('members');
    const issuer = issuerKey(member.name);
    if (issuer !== '' && issuers.has(issuer)) throw new UniverseError('members');
    if (previous) {
      const order = Decimal.parse(previous.averageDollarVolume).compare(
        Decimal.parse(member.averageDollarVolume),
      );
      if (order < 0 || (order === 0 && previous.symbol > member.symbol))
        throw new UniverseError('members');
    }
    symbols.add(member.symbol);
    issuers.add(issuer);
    previous = member;
  });
  let computed: string;
  try {
    computed = digest(content as CanonicalValue);
  } catch {
    throw new UniverseError('format');
  }
  if (computed !== contentHash) throw new UniverseError('hash');
  return Object.freeze({
    contentHash,
    symbols: Object.freeze([...symbols].sort()),
  });
}
