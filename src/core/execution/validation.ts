import type { ExecutionRequest } from '../domain/trading.js';
import { Decimal } from '../money/decimal.js';
import { spyAccount, type PaperAccount } from './accounts.js';
import { clientOrderId } from './authorizer.js';

const identifier = /^[!-~]{1,128}$/;
const symbolPattern = /^[A-Z][A-Z0-9.-]{0,14}$/;

/** A request for one of `accounts` (the SPY account by default), with its own prefix. */
export function isPaperExecutionRequest(
  value: unknown,
  accounts: readonly PaperAccount[] = [spyAccount],
): value is ExecutionRequest {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
  const request = value as Record<string, unknown>;
  const account = accounts.find((known) => known.portfolioId === request.portfolioId);
  if (
    request.mode !== 'PAPER' ||
    typeof request.id !== 'string' ||
    !identifier.test(request.id) ||
    typeof request.proposalId !== 'string' ||
    !identifier.test(request.proposalId) ||
    typeof request.decisionRecordId !== 'string' ||
    !identifier.test(request.decisionRecordId) ||
    typeof request.strategyId !== 'string' ||
    !identifier.test(request.strategyId) ||
    typeof request.initiatingEventId !== 'string' ||
    !identifier.test(request.initiatingEventId) ||
    typeof request.correlationId !== 'string' ||
    !identifier.test(request.correlationId) ||
    account === undefined ||
    typeof request.authorizedAt !== 'string' ||
    !Number.isFinite(Date.parse(request.authorizedAt)) ||
    typeof request.clientOrderId !== 'string' ||
    request.clientOrderId !== clientOrderId(request.decisionRecordId, account)
  )
    return false;
  const order = request.order;
  if (typeof order !== 'object' || order === null || Array.isArray(order)) return false;
  const fields = order as Record<string, unknown>;
  if (
    typeof fields.symbol !== 'string' ||
    !symbolPattern.test(fields.symbol) ||
    (fields.side !== 'BUY' && fields.side !== 'SELL') ||
    typeof fields.quantity !== 'string' ||
    fields.orderType !== 'LIMIT' ||
    typeof fields.limitPrice !== 'string' ||
    fields.timeInForce !== 'DAY'
  )
    return false;
  try {
    const quantity = Decimal.parse(fields.quantity);
    const limit = Decimal.parse(fields.limitPrice);
    return (
      quantity.isPositive() &&
      quantity.isInteger() &&
      limit.isPositive() &&
      limit.scale <= 2 &&
      limit.rescale(2, 'HALF_EVEN').compare(limit) === 0
    );
  } catch {
    return false;
  }
}
