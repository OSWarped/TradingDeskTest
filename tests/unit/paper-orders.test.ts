import { describe, expect, it, vi } from 'vitest';
import { createPaperOrderPort } from '../../src/infrastructure/alpaca/orders.js';
import { paperOrderUrl } from '../../src/infrastructure/alpaca/transport.js';
import type { ExecutionRequest } from '../../src/core/domain/trading.js';
const request = {
  id: 'r',
  proposalId: 'p',
  decisionRecordId: 'd',
  strategyId: 's',
  initiatingEventId: 'e',
  correlationId: 'c',
  portfolioId: 'paper-main',
  mode: 'PAPER',
  authorizedAt: '2026-12-15T15:00:00Z',
  clientOrderId: `td6-${'a'.repeat(40)}`,
  order: {
    symbol: 'SPY',
    side: 'BUY',
    quantity: '2',
    orderType: 'LIMIT',
    limitPrice: '100.50',
    timeInForce: 'DAY',
  },
} as unknown as ExecutionRequest;
const order = {
  id: 'order_1',
  client_order_id: request.clientOrderId,
  symbol: 'SPY',
  side: 'buy',
  qty: '2',
  filled_qty: '0',
  limit_price: '100.50',
  filled_avg_price: null,
  status: 'new',
  submitted_at: '2026-12-15T15:00:00Z',
  filled_at: null,
};
describe('paper order transport', () => {
  it('submits the exact bounded body to paper only', async () => {
    let seenUrl = '';
    let seenInit: RequestInit | undefined;
    const fetcher: typeof fetch = vi.fn((url: string | URL | Request, init?: RequestInit) => {
      seenUrl = typeof url === 'string' ? url : url instanceof URL ? url.href : url.url;
      seenInit = init;
      return Promise.resolve(
        new Response(JSON.stringify(order), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        }),
      );
    });
    const port = createPaperOrderPort({
      credentials: { key: 'PKTEST', secret: 'secret' },
      fetcher,
    });
    await port.submit(request);
    expect(seenUrl).toBe('https://paper-api.alpaca.markets/v2/orders');
    expect(seenInit).toMatchObject({ method: 'POST', redirect: 'manual' });
    expect(JSON.parse(seenInit?.body as string)).toEqual({
      symbol: 'SPY',
      qty: '2',
      side: 'buy',
      type: 'limit',
      time_in_force: 'day',
      limit_price: '100.50',
      client_order_id: request.clientOrderId,
    });
  });
  it('refuses non-paper keys and invalid endpoint identifiers', () => {
    expect(() =>
      createPaperOrderPort({ credentials: { key: 'AKLIVE', secret: 'secret' } }),
    ).toThrow();
    expect(() => paperOrderUrl({ operation: 'cancel-order', orderId: '../live' })).toThrow();
  });
  it('never follows redirects', async () => {
    const port = createPaperOrderPort({
      credentials: { key: 'PKTEST', secret: 'secret' },
      fetcher: vi.fn(() =>
        Promise.resolve(
          new Response('', {
            status: 302,
            headers: { location: 'https://api.alpaca.markets/v2/orders' },
          }),
        ),
      ),
    });
    await expect(port.submit(request)).rejects.toMatchObject({ category: 'unsupported_endpoint' });
  });
});
