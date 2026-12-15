import { z } from 'zod';
import type { PaperOrderPort, ProviderOrder } from '../../core/execution/contracts.js';
import { isPaperExecutionRequest } from '../../core/execution/validation.js';
import { AlpacaError, paperOrderUrl, paperOrigin } from './transport.js';

const decimal = z
  .string()
  .regex(/^-?(?:0|[1-9]\d*)(?:\.\d+)?$/)
  .max(64);
const timestamp = z.iso.datetime({ offset: true });
const orderSchema = z.object({
  id: z.string().regex(/^[A-Za-z0-9_-]{1,64}$/),
  client_order_id: z.string().regex(/^td6-[0-9a-f]{40}$/),
  symbol: z.string().regex(/^[A-Z][A-Z0-9.-]{0,14}$/),
  side: z.enum(['buy', 'sell']),
  qty: decimal,
  filled_qty: decimal,
  limit_price: decimal.nullable(),
  filled_avg_price: decimal.nullable(),
  status: z.enum([
    'new',
    'accepted',
    'partially_filled',
    'filled',
    'done_for_day',
    'canceled',
    'expired',
    'rejected',
  ]),
  submitted_at: timestamp,
  filled_at: timestamp.nullable(),
});
const map = (value: z.infer<typeof orderSchema>): ProviderOrder => ({
  id: value.id,
  clientOrderId: value.client_order_id,
  symbol: value.symbol,
  side: value.side,
  quantity: value.qty,
  filledQuantity: value.filled_qty,
  limitPrice: value.limit_price,
  averageFillPrice: value.filled_avg_price,
  status: value.status,
  submittedAt: value.submitted_at,
  filledAt: value.filled_at,
});

export function createPaperOrderPort(options: {
  readonly credentials: { readonly key: string; readonly secret: string };
  readonly fetcher?: typeof fetch;
}): PaperOrderPort {
  if (!options.credentials.key.startsWith('PK')) throw new AlpacaError('authentication');
  const fetcher = options.fetcher ?? fetch;
  const call = async (
    url: URL,
    method: 'GET' | 'POST' | 'DELETE',
    body?: string,
    signal?: AbortSignal,
  ): Promise<Response> => {
    if (url.origin !== paperOrigin) throw new AlpacaError('unsupported_endpoint');
    const response = await fetcher(url.href, {
      method,
      redirect: 'manual',
      headers: {
        accept: 'application/json',
        'content-type': 'application/json',
        'APCA-API-KEY-ID': options.credentials.key,
        'APCA-API-SECRET-KEY': options.credentials.secret,
      },
      ...(body === undefined ? {} : { body }),
      ...(signal === undefined ? {} : { signal }),
    });
    if (
      response.redirected ||
      (response.url && response.url !== url.href) ||
      (response.status >= 300 && response.status < 400)
    )
      throw new AlpacaError('unsupported_endpoint', response.status);
    return response;
  };
  const decoded = async (response: Response): Promise<unknown> => {
    const text = await response.text();
    if (text.length > 2_000_000) throw new AlpacaError('invalid_response');
    try {
      return JSON.parse(text) as unknown;
    } catch {
      throw new AlpacaError('invalid_response');
    }
  };
  return {
    async submit(request, signal) {
      if (!isPaperExecutionRequest(request)) throw new AlpacaError('request_rejected');
      const body = JSON.stringify({
        symbol: request.order.symbol,
        qty: request.order.quantity,
        side: request.order.side.toLowerCase(),
        type: 'limit',
        time_in_force: 'day',
        limit_price: request.order.limitPrice,
        client_order_id: request.clientOrderId,
      });
      const response = await call(
        paperOrderUrl({ operation: 'submit-order' }),
        'POST',
        body,
        signal,
      );
      if (!response.ok) throw new AlpacaError('request_rejected', response.status);
      const parsed = orderSchema.safeParse(await decoded(response));
      if (!parsed.success) throw new AlpacaError('invalid_response');
      return map(parsed.data);
    },
    async findByClientOrderId(clientOrderId, signal) {
      const response = await call(
        paperOrderUrl({ operation: 'order-by-client-id', clientOrderId }),
        'GET',
        undefined,
        signal,
      );
      if (response.status === 404) return null;
      if (!response.ok) throw new AlpacaError('request_rejected', response.status);
      const parsed = orderSchema.safeParse(await decoded(response));
      if (!parsed.success) throw new AlpacaError('invalid_response');
      return map(parsed.data);
    },
    async list(status, after, signal) {
      if (after !== undefined && !timestamp.safeParse(after).success)
        throw new AlpacaError('request_rejected');
      const response = await call(
        paperOrderUrl({
          operation: 'list-orders',
          status,
          ...(after === undefined ? {} : { after }),
        }),
        'GET',
        undefined,
        signal,
      );
      if (!response.ok) throw new AlpacaError('request_rejected', response.status);
      const parsed = z
        .array(orderSchema)
        .max(500)
        .safeParse(await decoded(response));
      if (!parsed.success) throw new AlpacaError('invalid_response');
      return parsed.data.map(map);
    },
    async cancel(providerOrderId, signal) {
      const response = await call(
        paperOrderUrl({ operation: 'cancel-order', orderId: providerOrderId }),
        'DELETE',
        undefined,
        signal,
      );
      if (response.status !== 204) throw new AlpacaError('request_rejected', response.status);
    },
  };
}
