import { describe, expect, it, vi } from 'vitest';
import { createTradingSubmitter } from '../../src/app/trading-submitter.js';
import type {
  ExecutionStore,
  PaperOrderPort,
  StoredExecutionRequest,
} from '../../src/core/execution/contracts.js';
import { clientOrderId } from '../../src/core/execution/authorizer.js';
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
  clientOrderId: clientOrderId('d1'),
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
    listActiveSubmitted: vi.fn(() => [stored]),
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
  it('refuses a bare request object that was not read from the store', async () => {
    const { store, port } = fixture();
    vi.mocked(store.readRequest).mockReturnValue(null);
    await expect(
      createTradingSubmitter(store, port, () => '2026-12-15T15:00:01Z').submit(
        request as unknown as string,
      ),
    ).rejects.toMatchObject({ category: 'request' });
    expect(port.submit).not.toHaveBeenCalled();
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
  it('leaves an uncertain POST in SUBMITTING and never retries it', async () => {
    const { store, port } = fixture();
    vi.mocked(port.submit).mockRejectedValue(new Error('timeout'));
    const submitter = createTradingSubmitter(store, port, () => '2026-12-15T15:00:01Z');
    await expect(submitter.submit('r1')).rejects.toMatchObject({ category: 'uncertain' });
    expect(store.markSubmitted).not.toHaveBeenCalled();
    await submitter.reconcileSubmitting();
    expect(port.submit).toHaveBeenCalledTimes(1);
    expect(port.findByClientOrderId).toHaveBeenCalledTimes(1);
  });
  it('reports uncertainty when persistence fails after a successful POST', async () => {
    const { store, port } = fixture();
    vi.mocked(store.markSubmitted).mockImplementation(() => {
      throw new Error('disk');
    });
    await expect(
      createTradingSubmitter(store, port, () => '2026-12-15T15:00:01Z').submit('r1'),
    ).rejects.toMatchObject({ category: 'uncertain' });
    expect(port.submit).toHaveBeenCalledTimes(1);
    expect(store.appendOrderState).not.toHaveBeenCalled();
  });
  it('matches semantically equal provider decimals', async () => {
    const { store, port } = fixture();
    vi.mocked(port.submit).mockResolvedValue({ ...order, limitPrice: '100.5', quantity: '1.0' });
    await expect(
      createTradingSubmitter(store, port, () => '2026-12-15T15:00:01Z').submit('r1'),
    ).resolves.toMatchObject({ id: 'o1' });
  });
  it('does not refresh terminal requests again', async () => {
    const { store, port } = fixture('SUBMITTED');
    vi.mocked(store.listActiveSubmitted).mockReturnValue([]);
    await createTradingSubmitter(store, port, () => '2026-12-15T15:00:01Z').refreshSubmitted();
    expect(port.findByClientOrderId).not.toHaveBeenCalled();
    expect(store.appendOrderState).not.toHaveBeenCalled();
  });
  it('refuses to submit a stored request that is not SUBMITTING', async () => {
    const { store, port } = fixture('SUBMITTED');
    await expect(
      createTradingSubmitter(store, port, () => '2026-12-15T15:00:01Z').submit('r1'),
    ).rejects.toMatchObject({ category: 'request' });
    expect(port.submit).not.toHaveBeenCalled();
  });
  it('fails closed when a recovered order does not match the stored request', async () => {
    const { store, port } = fixture();
    vi.mocked(port.findByClientOrderId).mockResolvedValue({ ...order, quantity: '2' });
    await expect(
      createTradingSubmitter(store, port, () => '2026-12-15T15:00:01Z').reconcileSubmitting(),
    ).rejects.toMatchObject({ category: 'provider' });
    expect(store.markSubmitted).not.toHaveBeenCalled();
    expect(store.markNotSubmitted).not.toHaveBeenCalled();
  });
  it('propagates an ambiguous lookup instead of marking NOT_SUBMITTED', async () => {
    const { store, port } = fixture();
    vi.mocked(port.findByClientOrderId).mockRejectedValue(
      Object.assign(new Error('rejected'), { category: 'request_rejected' }),
    );
    await expect(
      createTradingSubmitter(store, port, () => '2026-12-15T15:00:01Z').reconcileSubmitting(),
    ).rejects.toThrow();
    expect(store.markNotSubmitted).not.toHaveBeenCalled();
  });
  it('fails closed when a refreshed order has a different provider id', async () => {
    const { store, port } = fixture('SUBMITTED');
    vi.mocked(port.findByClientOrderId).mockResolvedValue({ ...order, id: 'other' });
    await expect(
      createTradingSubmitter(store, port, () => '2026-12-15T15:00:01Z').refreshSubmitted(),
    ).rejects.toMatchObject({ category: 'uncertain' });
    expect(store.appendOrderState).not.toHaveBeenCalled();
  });
  it('refuses to refresh a stored request that fails validation', async () => {
    const { store, port } = fixture('SUBMITTED');
    vi.mocked(store.listActiveSubmitted).mockReturnValue([
      {
        request: { ...request, strategyId: '' as typeof request.strategyId },
        proposalJson: '{}',
        state: 'SUBMITTED',
        providerOrderId: 'o1',
        updatedAt: '2026-12-15T15:00:00Z',
      },
    ]);
    await expect(
      createTradingSubmitter(store, port, () => '2026-12-15T15:00:01Z').refreshSubmitted(),
    ).rejects.toMatchObject({ category: 'request' });
    expect(port.findByClientOrderId).not.toHaveBeenCalled();
  });
});
