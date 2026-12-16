import { describe, expect, it, vi } from 'vitest';
import { createPaperOrderPort } from '../../src/infrastructure/alpaca/orders.js';
import { paperOrderUrl } from '../../src/infrastructure/alpaca/transport.js';
import type { ExecutionRequest } from '../../src/core/domain/trading.js';
import { clientOrderId } from '../../src/core/execution/authorizer.js';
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
  clientOrderId: clientOrderId('d'),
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
  it('uses only the approved list, lookup, and cancel endpoint-method pairs', async () => {
    const calls: { url: string; method: string }[] = [];
    const fetcher: typeof fetch = vi.fn((url: string | URL | Request, init?: RequestInit) => {
      const href = typeof url === 'string' ? url : url instanceof URL ? url.href : url.url;
      calls.push({ url: href, method: String(init?.method) });
      if (init?.method === 'DELETE') return Promise.resolve(new Response(null, { status: 204 }));
      return Promise.resolve(
        new Response(JSON.stringify(href.includes('by_client_order_id') ? order : [order])),
      );
    });
    const port = createPaperOrderPort({
      credentials: { key: 'PKTEST', secret: 'secret' },
      fetcher,
    });
    await port.list('open');
    await port.findByClientOrderId(request.clientOrderId);
    await port.cancel('order_1');
    expect(calls).toEqual([
      {
        url: 'https://paper-api.alpaca.markets/v2/orders?status=open&limit=500',
        method: 'GET',
      },
      {
        url: `https://paper-api.alpaca.markets/v2/orders:by_client_order_id?client_order_id=${request.clientOrderId}`,
        method: 'GET',
      },
      { url: 'https://paper-api.alpaca.markets/v2/orders/order_1', method: 'DELETE' },
    ]);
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
  it('accepts foreign client ids when listing so policy can fail closed explicitly', async () => {
    const port = createPaperOrderPort({
      credentials: { key: 'PKTEST', secret: 'secret' },
      fetcher: vi.fn(() =>
        Promise.resolve(
          new Response(
            JSON.stringify([
              {
                ...order,
                id: 'manual_1',
                client_order_id: 'manual-order',
                qty: null,
                limit_price: null,
                status: 'pending_review',
              },
            ]),
          ),
        ),
      ),
    });
    await expect(port.list('open')).resolves.toMatchObject([
      {
        id: 'manual_1',
        clientOrderId: 'manual-order',
        quantity: null,
        limitPrice: null,
        status: 'pending_review',
      },
    ]);
  });
  it('refuses an oversized response even when it is valid JSON', async () => {
    // A valid JSON array padded with whitespace past the 2,000,000-byte cap: without
    // the cap it would parse to an empty list.
    const padded = new TextEncoder().encode(`[${' '.repeat(2_000_000)}]`);
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(padded);
        controller.close();
      },
    });
    const port = createPaperOrderPort({
      credentials: { key: 'PKTEST', secret: 'secret' },
      fetcher: vi.fn(() => Promise.resolve(new Response(body))),
    });
    await expect(port.list('open')).rejects.toMatchObject({ category: 'invalid_response' });
  });
  it('passes the internal deadline to every request together with the caller signal', async () => {
    const signals: (AbortSignal | null | undefined)[] = [];
    const fetcher: typeof fetch = vi.fn((_url: string | URL | Request, init?: RequestInit) => {
      signals.push(init?.signal);
      return Promise.resolve(new Response(JSON.stringify([])));
    });
    const port = createPaperOrderPort({
      credentials: { key: 'PKTEST', secret: 'secret' },
      timeoutSignal: () => AbortSignal.abort(),
      fetcher,
    });
    const caller = new AbortController();
    await port.list('open', undefined, caller.signal);
    expect(caller.signal.aborted).toBe(false);
    expect(signals).toHaveLength(1);
    expect(signals[0]?.aborted).toBe(true);
  });
  it.each(['submit', 'findByClientOrderId', 'list', 'cancel'] as const)(
    'forwards the caller abort signal on %s (M06R2-01)',
    async (method) => {
      const signals: (AbortSignal | null | undefined)[] = [];
      const fetcher: typeof fetch = vi.fn((_url: string | URL | Request, init?: RequestInit) => {
        signals.push(init?.signal);
        return Promise.resolve(new Response('{}', { status: 500 }));
      });
      const port = createPaperOrderPort({
        credentials: { key: 'PKTEST', secret: 'secret' },
        // A deadline that never fires, so only the caller can abort.
        timeoutSignal: () => new AbortController().signal,
        fetcher,
      });
      const caller = new AbortController();
      caller.abort();
      const calls = {
        submit: () => port.submit(request, caller.signal),
        findByClientOrderId: () => port.findByClientOrderId(request.clientOrderId, caller.signal),
        list: () => port.list('open', undefined, caller.signal),
        cancel: () => port.cancel('order-1', caller.signal),
      };
      await calls[method]().catch(() => undefined);
      expect(signals).toHaveLength(1);
      expect(signals[0]?.aborted).toBe(true);
    },
  );
  it('treats only a definite 404 lookup as never submitted', async () => {
    const lookup = (response: () => Response) =>
      createPaperOrderPort({
        credentials: { key: 'PKTEST', secret: 'secret' },
        fetcher: vi.fn(() => Promise.resolve(response())),
      }).findByClientOrderId(request.clientOrderId);
    await expect(lookup(() => new Response('{}', { status: 404 }))).resolves.toBeNull();
    for (const status of [401, 403, 422, 429, 500, 503])
      await expect(lookup(() => new Response('{}', { status }))).rejects.toMatchObject({
        category: 'request_rejected',
      });
    await expect(lookup(() => new Response('{"id":1}'))).rejects.toMatchObject({
      category: 'invalid_response',
    });
    await expect(lookup(() => new Response(JSON.stringify(order)))).resolves.toMatchObject({
      id: 'order_1',
    });
  });
  it('lists foreign option, crypto, held and unsubmitted orders without failing', async () => {
    const port = createPaperOrderPort({
      credentials: { key: 'PKTEST', secret: 'secret' },
      fetcher: vi.fn(() =>
        Promise.resolve(
          new Response(
            JSON.stringify([
              order,
              { ...order, id: 'opt_1', client_order_id: 'manual-1', symbol: 'SPY261218C00600000' },
              { ...order, id: 'btc_1', client_order_id: 'manual-2', symbol: 'BTC/USD', qty: null },
              { ...order, id: 'held_1', client_order_id: 'manual-3', status: 'held' },
              { ...order, id: 'new_1', client_order_id: 'manual-4', submitted_at: null },
              {
                ...order,
                id: 'mleg_1',
                client_order_id: 'owner spread 1',
                symbol: '',
                side: '',
                qty: '1',
                filled_qty: null,
                limit_price: null,
                status: 'new',
              },
            ]),
          ),
        ),
      ),
    });
    const listed = await port.list('open');
    expect(listed.map((o) => o.symbol)).toEqual([
      'SPY',
      'SPY261218C00600000',
      'BTC/USD',
      'SPY',
      'SPY',
      '',
    ]);
    expect(listed.map((o) => o.clientOrderId)).toEqual([
      request.clientOrderId,
      'manual-1',
      'manual-2',
      'manual-3',
      'manual-4',
      'owner spread 1',
    ]);
    expect(listed[5]).toMatchObject({ side: null, filledQuantity: '0', limitPrice: null });
  });
  it("still validates this system's own td6 orders strictly when listing", async () => {
    const port = (owned: Record<string, unknown>) =>
      createPaperOrderPort({
        credentials: { key: 'PKTEST', secret: 'secret' },
        fetcher: vi.fn(() => Promise.resolve(new Response(JSON.stringify([owned])))),
      });
    for (const broken of [
      { ...order, qty: null },
      { ...order, limit_price: null },
      { ...order, side: null },
      { ...order, submitted_at: null },
      { ...order, symbol: 'BTC/USD' },
      { ...order, side: '' },
      { ...order, symbol: '' },
      { ...order, filled_qty: null },
      { ...order, client_order_id: `${request.clientOrderId} ` },
    ])
      await expect(port(broken).list('open')).rejects.toMatchObject({
        category: 'invalid_response',
      });
  });
  it('fails closed on a full page of 500 open orders instead of truncating', async () => {
    const page = Array.from({ length: 500 }, (_, index) => ({
      ...order,
      id: `manual_${String(index)}`,
      client_order_id: `manual-${String(index)}`,
    }));
    const port = createPaperOrderPort({
      credentials: { key: 'PKTEST', secret: 'secret' },
      fetcher: vi.fn(() => Promise.resolve(new Response(JSON.stringify(page)))),
    });
    await expect(port.list('open')).rejects.toMatchObject({ category: 'invalid_response' });
    await expect(
      createPaperOrderPort({
        credentials: { key: 'PKTEST', secret: 'secret' },
        fetcher: vi.fn(() => Promise.resolve(new Response(JSON.stringify(page.slice(1))))),
      }).list('open'),
    ).resolves.toHaveLength(499);
  });
});
