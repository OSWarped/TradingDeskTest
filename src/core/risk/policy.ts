import { Decimal } from '../money/decimal.js';
import { digest } from './canonical.js';

export const riskPolicyVersion = 'm04-risk-policy-v1';

/**
 * Owner selections (e), (f) and (g) of the M04 authorization are fixed policy,
 * not configuration: whole shares only, LIMIT/DAY only, and exposure-reducing
 * sells of held shares allowed while a loss halt is active.
 */
export interface FixedSelections {
  readonly fractionalShares: boolean;
  readonly orderTypes: readonly string[];
  readonly timeInForce: readonly string[];
  readonly sellsAllowedWhileHalted: boolean;
}

export const fixedSelections: FixedSelections = Object.freeze({
  fractionalShares: false,
  orderTypes: Object.freeze(['LIMIT']),
  timeInForce: Object.freeze(['DAY']),
  sellsAllowedWhileHalted: true,
});

/** Owner-entered numeric limits. Every value is a canonical decimal string. */
export interface RiskLimits {
  readonly allowedSymbols: readonly string[];
  readonly cashReservePct: string;
  readonly maxPositionPct: string;
  readonly maxPositions: string;
  readonly dailyLossPct: string;
  readonly drawdownPct: string;
  readonly rateWindowSeconds: string;
  readonly rateGlobalMax: string;
  readonly rateSymbolMax: string;
  readonly feePerOrderUsd: string;
  readonly slippageBps: string;
  readonly marketDataMaxAgeSeconds: string;
  readonly accountMaxAgeSeconds: string;
  readonly clockMaxAgeSeconds: string;
  readonly futureToleranceSeconds: string;
}

/**
 * Stage 2 SELL-only rule (M10 §4.1): when true, a held symbol outside
 * `allowedSymbols` may be sold but never bought. Absent means false, and the
 * field is then left out of the policy, so existing policies and their
 * configuration hashes are unchanged.
 */
export interface SellOnlyOption {
  readonly sellHeldOutsideAllowList?: true;
}

export interface RiskPolicy extends RiskLimits, SellOnlyOption {
  readonly policyVersion: typeof riskPolicyVersion;
  readonly selections: FixedSelections;
}

export interface ValidatedPolicy {
  readonly policy: RiskPolicy;
  readonly configHash: string;
}

export class RiskPolicyError extends Error {
  public constructor(readonly field: string) {
    super(`Invalid risk policy: ${field}`);
    this.name = 'RiskPolicyError';
  }
}

export const symbolPattern = /^[A-Z][A-Z0-9.-]{0,14}$/;

type Check = (value: Decimal) => boolean;
const zero = Decimal.zero();
const hundred = Decimal.parse('100');
const between =
  (min: string, max: string, inclusiveMin: boolean, inclusiveMax: boolean): Check =>
  (value) => {
    const low = value.compare(Decimal.parse(min));
    const high = value.compare(Decimal.parse(max));
    return (inclusiveMin ? low >= 0 : low > 0) && (inclusiveMax ? high <= 0 : high < 0);
  };
const percentage = between('0', '100', false, false);
const integer =
  (min: string, max: string): Check =>
  (value) =>
    value.scale === 0 && between(min, max, true, true)(value);

const checks: Readonly<Record<Exclude<keyof RiskLimits, 'allowedSymbols'>, Check>> = {
  cashReservePct: percentage,
  maxPositionPct: percentage,
  maxPositions: integer('1', '1000'),
  dailyLossPct: percentage,
  drawdownPct: percentage,
  rateWindowSeconds: integer('1', '86400'),
  rateGlobalMax: integer('1', '1000'),
  rateSymbolMax: integer('1', '1000'),
  feePerOrderUsd: (value) => value.scale <= 2 && between('0', '1000', true, true)(value),
  slippageBps: (value) => value.scale <= 4 && between('0', '10000', true, false)(value),
  marketDataMaxAgeSeconds: integer('1', '86400'),
  accountMaxAgeSeconds: integer('1', '86400'),
  clockMaxAgeSeconds: integer('1', '86400'),
  futureToleranceSeconds: integer('0', '60'),
};

function decimalField(source: Record<string, unknown>, field: keyof typeof checks): Decimal {
  let value: Decimal;
  try {
    value = Decimal.parse(source[field]);
  } catch {
    throw new RiskPolicyError(field);
  }
  if (!checks[field](value)) throw new RiskPolicyError(field);
  return value;
}

/**
 * Validate untrusted limits into an immutable policy and its configuration hash.
 * Throws `RiskPolicyError` naming the first invalid field; the caller must not
 * start the risk component on failure.
 */
export function validatePolicy(input: unknown): ValidatedPolicy {
  if (typeof input !== 'object' || input === null) throw new RiskPolicyError('policy');
  const source = input as Record<string, unknown>;
  const symbols = source.allowedSymbols;
  if (
    !Array.isArray(symbols) ||
    symbols.length < 1 ||
    symbols.length > 100 ||
    symbols.some((symbol) => typeof symbol !== 'string' || !symbolPattern.test(symbol)) ||
    new Set(symbols).size !== symbols.length
  )
    throw new RiskPolicyError('allowedSymbols');
  const fields = Object.keys(checks) as (keyof typeof checks)[];
  const values = Object.fromEntries(
    fields.map((field) => [field, decimalField(source, field).toString()]),
  ) as Record<keyof typeof checks, string>;
  if (
    Decimal.parse(values.cashReservePct)
      .add(Decimal.parse(values.maxPositionPct))
      .compare(hundred) > 0
  )
    throw new RiskPolicyError('cashReservePct+maxPositionPct');
  if (Decimal.parse(values.rateSymbolMax).compare(Decimal.parse(values.rateGlobalMax)) > 0)
    throw new RiskPolicyError('rateSymbolMax');
  if (Decimal.parse(values.feePerOrderUsd).compare(zero) < 0)
    throw new RiskPolicyError('feePerOrderUsd');
  const sellOnly = source.sellHeldOutsideAllowList;
  if (sellOnly !== undefined && typeof sellOnly !== 'boolean')
    throw new RiskPolicyError('sellHeldOutsideAllowList');
  const policy: RiskPolicy = Object.freeze({
    policyVersion: riskPolicyVersion,
    selections: fixedSelections,
    allowedSymbols: Object.freeze([...(symbols as string[])].sort()),
    ...values,
    ...(sellOnly === true ? { sellHeldOutsideAllowList: true as const } : {}),
  });
  return Object.freeze({ policy, configHash: policyHash(policy) });
}

export function policyHash(policy: RiskPolicy): string {
  return digest({
    ...policy,
    selections: {
      fractionalShares: String(policy.selections.fractionalShares),
      orderTypes: policy.selections.orderTypes,
      timeInForce: policy.selections.timeInForce,
      sellsAllowedWhileHalted: String(policy.selections.sellsAllowedWhileHalted),
    },
  });
}
