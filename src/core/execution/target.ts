import { Decimal } from '../money/decimal.js';
import { canonicalJson } from '../risk/canonical.js';
import type { ValidatedPolicy } from '../risk/policy.js';
import type { Strategy } from '../backtest/strategy.js';
import { maxTargetDays } from '../backtest/engine.js';

/**
 * A durable share target (ADR 0020). Shares are fixed when the target is issued
 * and pursued until it settles, as in the M05 engine, so price moves alone never
 * cause an order.
 */
export interface StrategyTarget {
  /** Identity of everything that justifies a new target; see `targetKey`. */
  readonly key: string;
  readonly shares: Readonly<Record<string, string>>;
  readonly issuedOn: string;
  /** The last session that pursued this target, and how many sessions have. */
  readonly lastSession: string;
  readonly sessions: string;
  readonly outcome: 'OPEN' | 'COMPLETE' | 'CONSTRAINED' | 'EXPIRED';
}

const outcomes = ['OPEN', 'COMPLETE', 'CONSTRAINED', 'EXPIRED'] as const;
const datePattern = /^\d{4}-\d{2}-\d{2}$/;

/** The same amount always gives the same text: `100000.00` and `100000` are equal. */
export function plainAmount(value: string): string {
  const text = Decimal.parse(value).toString();
  return text.includes('.') ? text.replace(/\.?0+$/, '') : text;
}

/** Signal weights, strategy identity and the owner's sizing limits. Never price or equity. */
export function targetKey(
  strategy: Strategy,
  weights: ReadonlyMap<string, Decimal>,
  policy: ValidatedPolicy['policy'],
  budgetUsd: string,
): string {
  return canonicalJson({
    strategy: strategy.id,
    version: strategy.version,
    parameters: { ...strategy.parameters },
    weights: Object.fromEntries([...weights].map(([s, w]) => [s, plainAmount(w.toString())])),
    maxPositionPct: plainAmount(policy.maxPositionPct),
    cashReservePct: plainAmount(policy.cashReservePct),
    budgetUsd: plainAmount(budgetUsd),
  });
}

export function issueTarget(
  key: string,
  shares: ReadonlyMap<string, Decimal>,
  session: string,
): StrategyTarget {
  return {
    key,
    shares: Object.fromEntries([...shares].map(([s, q]) => [s, q.toString()])),
    issuedOn: session,
    lastSession: session,
    sessions: '1',
    outcome: 'OPEN',
  };
}

/** Count this session once, however often the cycle is retried during it. */
export function continueTarget(target: StrategyTarget, session: string): StrategyTarget {
  if (target.outcome !== 'OPEN' || target.lastSession === session) return target;
  return {
    ...target,
    lastSession: session,
    sessions: (BigInt(target.sessions) + 1n).toString(),
  };
}

export function targetReached(
  target: StrategyTarget,
  holdings: ReadonlyMap<string, Decimal>,
): boolean {
  const symbols = new Set([...Object.keys(target.shares), ...holdings.keys()]);
  return [...symbols].every(
    (symbol) =>
      Decimal.parse(target.shares[symbol] ?? '0').compare(
        holdings.get(symbol) ?? Decimal.zero(),
      ) === 0,
  );
}

export function targetNeedsBuy(
  target: StrategyTarget,
  holdings: ReadonlyMap<string, Decimal>,
): boolean {
  return Object.entries(target.shares).some(
    ([symbol, quantity]) =>
      Decimal.parse(quantity).compare(holdings.get(symbol) ?? Decimal.zero()) > 0,
  );
}

export const targetExhausted = (target: StrategyTarget): boolean =>
  BigInt(target.sessions) > BigInt(maxTargetDays);

/** Strictly validate a stored target; null means it is not one. */
export function parseTarget(value: unknown): StrategyTarget | null {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return null;
  const { key, shares, issuedOn, lastSession, sessions, outcome } = value as Record<
    string,
    unknown
  >;
  const knownOutcome = outcomes.find((known) => known === outcome);
  if (
    typeof key !== 'string' ||
    key === '' ||
    typeof issuedOn !== 'string' ||
    !datePattern.test(issuedOn) ||
    typeof lastSession !== 'string' ||
    !datePattern.test(lastSession) ||
    typeof sessions !== 'string' ||
    !/^[1-9]\d{0,5}$/.test(sessions) ||
    knownOutcome === undefined ||
    typeof shares !== 'object' ||
    shares === null ||
    Array.isArray(shares)
  )
    return null;
  const parsed: Record<string, string> = {};
  for (const [symbol, quantity] of Object.entries(shares)) {
    if (typeof quantity !== 'string' || !/^(0|[1-9]\d{0,11})$/.test(quantity)) return null;
    parsed[symbol] = quantity;
  }
  return { key, shares: parsed, issuedOn, lastSession, sessions, outcome: knownOutcome };
}
