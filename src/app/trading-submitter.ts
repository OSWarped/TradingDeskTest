import type { ExecutionStore, PaperOrderPort, ProviderOrder } from '../core/execution/contracts.js';
import { isPaperExecutionRequest } from '../core/execution/validation.js';

export class SubmissionError extends Error {
  public constructor(readonly category: 'request' | 'uncertain' | 'provider') {
    super(`Paper submission failed: ${category}`);
    this.name = 'SubmissionError';
  }
}

export function createTradingSubmitter(
  store: ExecutionStore,
  orders: PaperOrderPort,
  now: () => string,
) {
  const matches = (stored: ReturnType<ExecutionStore['readRequest']>, order: ProviderOrder) =>
    stored !== null &&
    order.clientOrderId === stored.request.clientOrderId &&
    order.symbol === stored.request.order.symbol &&
    order.side === stored.request.order.side.toLowerCase() &&
    order.quantity === stored.request.order.quantity &&
    order.limitPrice === stored.request.order.limitPrice;
  return {
    async submit(requestId: string, signal?: AbortSignal): Promise<ProviderOrder> {
      const stored = store.readRequest(requestId);
      if (stored?.state !== 'SUBMITTING' || !isPaperExecutionRequest(stored.request))
        throw new SubmissionError('request');
      try {
        const order = await orders.submit(stored.request, signal);
        if (!matches(stored, order)) throw new SubmissionError('provider');
        store.markSubmitted(requestId, order.id, now());
        store.appendOrderState(requestId, order, now());
        return order;
      } catch (error) {
        if (error instanceof SubmissionError) throw error;
        throw new SubmissionError('uncertain');
      }
    },
    async reconcileSubmitting(signal?: AbortSignal): Promise<void> {
      for (const stored of store.listRequests(['SUBMITTING'])) {
        const found = await orders.findByClientOrderId(stored.request.clientOrderId, signal);
        if (found === null) store.markNotSubmitted(stored.request.id, now());
        else {
          if (!matches(stored, found)) throw new SubmissionError('provider');
          store.markSubmitted(stored.request.id, found.id, now());
          store.appendOrderState(stored.request.id, found, now());
        }
      }
    },
    async refreshSubmitted(signal?: AbortSignal): Promise<readonly ProviderOrder[]> {
      const submitted = store.listRequests(['SUBMITTED']);
      const after = submitted[0]?.request.authorizedAt;
      const provider = await orders.list('all', after, signal);
      const byId = new Map(provider.map((order) => [order.id, order]));
      const result: ProviderOrder[] = [];
      for (const stored of submitted) {
        const order =
          stored.providerOrderId === null ? undefined : byId.get(stored.providerOrderId);
        if (order === undefined) throw new SubmissionError('uncertain');
        if (!matches(stored, order)) throw new SubmissionError('provider');
        store.appendOrderState(stored.request.id, order, now());
        result.push(order);
      }
      return result;
    },
  };
}
