import { describe, expect, it, vi } from 'vitest';
import { createTradingSubmitter } from '../../src/app/trading-submitter.js';
import type {
  ExecutionStore,
  PaperOrderPort,
  StoredExecutionRequest,
} from '../../src/core/execution/contracts.js';
const request: StoredExecutionRequest['request'] = {
  id: 'r1' as StoredExecutionRequest['request']['id'],
  proposalId: 'p1' as StoredExecutionRequest['request']['proposalId'],
  decisionRecordId: 'd1' as StoredExecutionRequest['request']['decisionRecordId'],
  strategyId: 'S-TREND' as StoredExecutionRequest['request']['strategyId'],
  initiatingEventId: 'e1' as StoredExecutionRequest['request']['initiatingEventId'],
  correlationId: 'c1' as StoredExecutionRequest['request']['correlationId'],
  portfolioId: 'paper-main' as StoredExecutionRequest['request']['portfolioId'],
  mode: 'PAPER',
  authorizedAt: '2026-12-15T15:00:00Z',
  clientOrderId: `td6-${'a'.repeat(40)}`,
  order: {
    symbol: 'SPY',
    side: 'BUY',
    quantity: '1',
    orderType: 'LIMIT',
    limitPrice: '100.50',
    timeInForce: 'DAY',
  },
};
const order = {
  id: 'o1',
  clientOrderId: request.clientOrderId,
  symbol: 'SPY',
  side: 'buy' as const,
  quantity: '1',
  filledQuantity: '0',
  limitPrice: '100.50',
  averageFillPrice: null,
  status: 'new' as const,
  submittedAt: '2026-12-15T15:00:00Z',
  filledAt: null,
};
function fixture(state: 'SUBMITTING' | 'SUBMITTED' = 'SUBMITTING') {
  const stored: StoredExecutionRequest = {
    request,
    proposalJson: '{}',
    state,
    providerOrderId: state === 'SUBMITTED' ? 'o1' : null,
    updatedAt: '2026-12-15T15:00:00Z',
  };
  const store = {
    readRequest: vi.fn(() => stored),
    listRequests: vi.fn(() => [stored]),
    markSubmitted: vi.fn(),
    markNotSubmitted: vi.fn(),
    appendOrderState: vi.fn(),
  } as unknown as ExecutionStore;
  const port = {
    submit: vi.fn(() => Promise.resolve(order)),
    findByClientOrderId: vi.fn(() => Promise.resolve(order)),
    list: vi.fn(() => Promise.resolve([order])),
  } as unknown as PaperOrderPort;
  return { store, port };
}
describe('idempotent submitter', () => {
  it('accepts only a stored SUBMITTING request', async () => {
    const { store, port } = fixture();
    await createTradingSubmitter(store, port, () => '2026-12-15T15:00:01Z').submit('r1');
    expect(port.submit).toHaveBeenCalledTimes(1);
    expect(store.markSubmitted).toHaveBeenCalledWith('r1', 'o1', '2026-12-15T15:00:01Z');
  });
  it('recovers SUBMITTING through client id without POST', async () => {
    const { store, port } = fixture();
    await createTradingSubmitter(store, port, () => '2026-12-15T15:00:01Z').reconcileSubmitting();
    expect(port.findByClientOrderId).toHaveBeenCalledWith(request.clientOrderId, undefined);
    expect(port.submit).not.toHaveBeenCalled();
    expect(store.markSubmitted).toHaveBeenCalled();
  });
  it('marks a definite missing client id NOT_SUBMITTED', async () => {
    const { store, port } = fixture();
    vi.mocked(port.findByClientOrderId).mockResolvedValue(null);
    await createTradingSubmitter(store, port, () => '2026-12-15T15:00:01Z').reconcileSubmitting();
    expect(store.markNotSubmitted).toHaveBeenCalledWith('r1', '2026-12-15T15:00:01Z');
  });
});
