import { z } from 'zod';
import type { PaperOrderPort, ProviderOrder } from '../../core/execution/contracts.js';
import { ownedClientOrderId, paperAccounts } from '../../core/execution/accounts.js';
import { isPaperExecutionRequest } from '../../core/execution/validation.js';
import { AlpacaError, paperOrderUrl, paperOrigin } from './transport.js';

const decimal = z
  .string()
  .regex(/^-?(?:0|[1-9]\d*)(?:\.\d+)?$/)
  .max(64);
const timestamp = z.iso.datetime({ offset: true });
/** Largest page the list endpoint is asked for; a full page fails closed. */
const listLimit = 500;
/**
 * Any order the account may hold, including foreign option, crypto or notional
 * orders. Discovery stays permissive so the cycle and the owner's stop control
 * can classify foreign orders instead of failing to parse them (M06RR-02).
 */
const listedOrderSchema = z.object({
  id: z.string().regex(/^[A-Za-z0-9_-]{1,64}$/),
  // Foreign ids may contain spaces; control characters are still refused.
  client_order_id: z
    .string()
    .min(1)
    .max(128)
    .regex(/^[ -~]+$/),
  // Multi-leg option orders can report an empty symbol and side (M06R2-02).
  symbol: z.string().regex(/^[!-~]{0,64}$/),
  side: z.enum(['buy', 'sell', '']).nullable(),
  qty: decimal.nullable(),
  filled_qty: decimal.nullable(),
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
    'replaced',
    'pending_cancel',
    'pending_replace',
    'pending_new',
    'accepted_for_bidding',
    'pending_review',
    'stopped',
    'suspended',
    'calculated',
    'held',
  ]),
  submitted_at: timestamp.nullable(),
  filled_at: timestamp.nullable(),
});
/** An order this system placed (`td6-` or `td10-`): every field relied on must be present. */
const ownedOrderSchema = listedOrderSchema.extend({
  client_order_id: z.string().regex(ownedClientOrderId),
  symbol: z.string().regex(/^[A-Z][A-Z0-9.-]{0,14}$/),
  side: z.enum(['buy', 'sell']),
  qty: decimal,
  filled_qty: decimal,
  limit_price: decimal,
  submitted_at: timestamp,
});
const map = (value: z.infer<typeof listedOrderSchema>): ProviderOrder => ({
  id: value.id,
  clientOrderId: value.client_order_id,
  symbol: value.symbol,
  side: value.side === '' ? null : value.side,
  quantity: value.qty,
  // Owned orders always carry filled_qty (strict schema). A foreign order without it
  // is only classified and refused as FOREIGN_ORDER, never sized or reconciled.
  filledQuantity: value.filled_qty ?? '0',
  limitPrice: value.limit_price,
  averageFillPrice: value.filled_avg_price,
  status: value.status,
  submittedAt: value.submitted_at,
  filledAt: value.filled_at,
});

export function createPaperOrderPort(options: {
  readonly credentials: { readonly key: string; readonly secret: string };
  readonly timeoutMs?: number;
  readonly timeoutSignal?: (milliseconds: number) => AbortSignal;
  readonly fetcher?: typeof fetch;
}): PaperOrderPort {
  if (!options.credentials.key.startsWith('PK')) throw new AlpacaError('authentication');
  const fetcher = options.fetcher ?? fetch;
  const timeoutMs = options.timeoutMs ?? 5_000;
  const timeoutSignal =
    options.timeoutSignal ?? ((milliseconds: number) => AbortSignal.timeout(milliseconds));
  const call = async (
    url: URL,
    method: 'GET' | 'POST' | 'DELETE',
    body?: string,
    signal?: AbortSignal,
  ): Promise<Response> => {
    if (url.origin !== paperOrigin) throw new AlpacaError('unsupported_endpoint');
    const timeout = timeoutSignal(timeoutMs);
    const combined = AbortSignal.any(signal ? [signal, timeout] : [timeout]);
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
      signal: combined,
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
    const reader = response.body?.getReader();
    if (!reader) throw new AlpacaError('invalid_response');
    const decoder = new TextDecoder('utf-8', { fatal: true });
    let text = '';
    let bytes = 0;
    try {
      for (;;) {
        const chunk = await reader.read();
        if (chunk.done) break;
        bytes += chunk.value.byteLength;
        if (bytes > 2_000_000) throw new AlpacaError('invalid_response');
        text += decoder.decode(chunk.value, { stream: true });
      }
      text += decoder.decode();
      return JSON.parse(text) as unknown;
    } catch {
      void reader.cancel().catch(() => undefined);
      throw new AlpacaError('invalid_response');
    } finally {
      reader.releaseLock();
    }
  };
  return {
    async submit(request, signal) {
      if (!isPaperExecutionRequest(request, paperAccounts))
        throw new AlpacaError('request_rejected');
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
      const parsed = ownedOrderSchema.safeParse(await decoded(response));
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
      // Only a definite 404 means "never submitted"; any other failure is ambiguous.
      if (response.status === 404) return null;
      if (!response.ok) throw new AlpacaError('request_rejected', response.status);
      const parsed = ownedOrderSchema.safeParse(await decoded(response));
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
        .array(listedOrderSchema)
        .max(listLimit)
        .safeParse(await decoded(response));
      if (!parsed.success) throw new AlpacaError('invalid_response');
      // A full page may hide further orders: fail closed rather than truncate.
      if (parsed.data.length >= listLimit) throw new AlpacaError('invalid_response');
      for (const order of parsed.data)
        if (
          /^td(?:6|10)-/.test(order.client_order_id) &&
          !ownedOrderSchema.safeParse(order).success
        )
          throw new AlpacaError('invalid_response');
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
