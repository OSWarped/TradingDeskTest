/**
 * Closed enumeration of risk reason codes (ADR 0015). The array order is the
 * stable reporting order of every decision.
 */
export const riskReasonCodes = [
  // Fail-closed structural refusals (rule 7).
  'CONFIG_INVALID',
  'INPUT_MISSING',
  'INPUT_INVALID',
  'ARITHMETIC_REFUSED',
  'EVALUATION_ERROR',
  'DECISION_NOT_RECORDED',
  'RISK_NOT_ARMED',
  // Instrument and order shape (rule 1, owner selections d–f).
  'CURRENCY_NOT_SUPPORTED',
  'INSTRUMENT_NOT_ALLOWED',
  'INSTRUMENT_CLASS_UNSUPPORTED',
  'ORDER_TYPE_NOT_ALLOWED',
  'TIME_IN_FORCE_NOT_ALLOWED',
  'FRACTIONAL_QUANTITY',
  'SELL_EXCEEDS_HOLDING',
  // Account guard (rule 3).
  'ACCOUNT_STATUS',
  'ACCOUNT_BLOCKED',
  'ACCOUNT_NEGATIVE_CASH',
  'ACCOUNT_SHORT_POSITION',
  // Cash-only and exposure (rules 2 and 4).
  'INSUFFICIENT_CASH',
  'CASH_RESERVE',
  'POSITION_LIMIT',
  'MAX_POSITIONS',
  // Losses (rule 5).
  'DAILY_LOSS_HALT',
  'DRAWDOWN_KILL_SWITCH',
  // Operations (rule 6).
  'MODE_NOT_PAPER',
  'MARKET_CLOSED',
  'STALE_MARKET_DATA',
  'STALE_ACCOUNT',
  'STALE_CLOCK',
  'ORDER_RATE_LIMIT',
] as const;

export type RiskReasonCode = (typeof riskReasonCodes)[number];

const order = new Map<string, number>(riskReasonCodes.map((code, index) => [code, index]));

export function isRiskReasonCode(value: unknown): value is RiskReasonCode {
  return typeof value === 'string' && order.has(value);
}

/** Deduplicate and sort into the stable enumeration order. */
export function orderReasonCodes(codes: Iterable<RiskReasonCode>): readonly RiskReasonCode[] {
  return [...new Set(codes)].sort((a, b) => (order.get(a) ?? 0) - (order.get(b) ?? 0));
}
