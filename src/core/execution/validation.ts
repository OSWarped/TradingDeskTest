import type { ExecutionRequest } from '../domain/trading.js';

export function isPaperExecutionRequest(value: unknown): value is ExecutionRequest {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
  const request = value as Record<string, unknown>;
  if (
    request.mode !== 'PAPER' ||
    typeof request.id !== 'string' ||
    typeof request.decisionRecordId !== 'string' ||
    typeof request.clientOrderId !== 'string' ||
    !/^td6-[0-9a-f]{40}$/.test(request.clientOrderId)
  )
    return false;
  const order = request.order;
  if (typeof order !== 'object' || order === null || Array.isArray(order)) return false;
  const fields = order as Record<string, unknown>;
  return (
    typeof fields.symbol === 'string' &&
    (fields.side === 'BUY' || fields.side === 'SELL') &&
    typeof fields.quantity === 'string' &&
    fields.orderType === 'LIMIT' &&
    typeof fields.limitPrice === 'string' &&
    fields.timeInForce === 'DAY'
  );
}
