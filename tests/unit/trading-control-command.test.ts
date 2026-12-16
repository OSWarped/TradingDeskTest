import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { runTradeControl } from '../../src/app/trading-control-command.js';
import type { ExecutionStore, PaperOrderPort } from '../../src/core/execution/contracts.js';
import { createPaperOrderPort } from '../../src/infrastructure/alpaca/orders.js';
import { clientOrderId } from '../../src/core/execution/authorizer.js';

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function fixture() {
  const lines: string[] = [];
  const store = {
    isStopped: vi.fn(() => false),
    listRequests: vi.fn(() => []),
    listActiveSubmitted: vi.fn(() => []),
    setStopped: vi.fn(),
    exportRecords: vi.fn(() => ({ schema: 'test' })),
    expectedQuantity: vi.fn(() => '0'),
  } as unknown as ExecutionStore;
  const orders = {
    list: vi.fn(() => Promise.resolve([])),
    cancel: vi.fn(() => Promise.resolve()),
  } as unknown as PaperOrderPort;
  const io = {
    write: (line: string) => lines.push(line),
    now: () => '2026-12-15T15:00:00Z',
  };
  return { lines, store, orders, io };
}

describe('owner paper-trading controls', () => {
  it('requires confirmation, actor, and reason for stop', async () => {
    const f = fixture();
    expect(
      await runTradeControl(['stop'], f.store, f.orders, () => Promise.resolve([]), f.io),
    ).toBe(2);
    expect(f.store.setStopped).not.toHaveBeenCalled();
  });

  it('durably stops before canceling only td6 orders', async () => {
    const f = fixture();
    vi.mocked(f.orders.list).mockResolvedValue([
      { id: 'ours', clientOrderId: `td6-${'a'.repeat(40)}` },
      { id: 'foreign', clientOrderId: 'owner-order' },
    ] as never);
    expect(
      await runTradeControl(
        ['stop', '--actor', 'owner', '--reason', 'review', '--confirm'],
        f.store,
        f.orders,
        () => Promise.resolve([]),
        f.io,
      ),
    ).toBe(0);
    expect(f.store.setStopped).toHaveBeenCalledWith(
      expect.objectContaining({ stopped: true, actor: 'owner', reason: 'review' }),
    );
    expect(f.orders.cancel).toHaveBeenCalledOnce();
    expect(f.orders.cancel).toHaveBeenCalledWith('ours');
  });
  it('durably resumes only with explicit owner confirmation', async () => {
    const f = fixture();
    expect(
      await runTradeControl(
        ['resume', '--actor', 'owner', '--reason', 'reviewed', '--confirm'],
        f.store,
        f.orders,
        () => Promise.resolve([]),
        f.io,
      ),
    ).toBe(0);
    expect(f.store.setStopped).toHaveBeenCalledWith(
      expect.objectContaining({ stopped: false, actor: 'owner', reason: 'reviewed' }),
    );
  });

  it('reconciles before reporting status', async () => {
    const f = fixture();
    expect(
      await runTradeControl(['status'], f.store, f.orders, () => Promise.resolve([]), f.io),
    ).toBe(0);
    expect(f.orders.list).toHaveBeenCalledWith('open');
    expect(JSON.parse(f.lines[0] ?? '{}')).toMatchObject({ reconciled: '0' });
  });
  it('returns nonzero when status finds a position mismatch', async () => {
    const f = fixture();
    vi.mocked(f.store.expectedQuantity).mockReturnValue('1');
    expect(
      await runTradeControl(['status'], f.store, f.orders, () => Promise.resolve([]), f.io),
    ).toBe(1);
    expect(JSON.parse(f.lines[0] ?? '{}')).toMatchObject({
      category: 'RECONCILE_MISMATCH',
    });
  });

  it('exports canonical records without overwriting', async () => {
    const f = fixture();
    const root = mkdtempSync(join(tmpdir(), 'm06-export-'));
    roots.push(root);
    expect(
      await runTradeControl(
        ['export', '--out', root],
        f.store,
        f.orders,
        () => Promise.resolve([]),
        f.io,
      ),
    ).toBe(0);
    expect(readFileSync(join(root, 'm06-execution.json'), 'utf8')).toBe('{"schema":"test"}\n');
    expect(
      await runTradeControl(
        ['export', '--out', root],
        f.store,
        f.orders,
        () => Promise.resolve([]),
        f.io,
      ),
    ).toBe(1);
  });
  it('refuses resume without confirmation, actor or reason', async () => {
    for (const args of [
      ['resume', '--actor', 'owner', '--reason', 'reviewed'],
      ['resume', '--reason', 'reviewed', '--confirm'],
      ['resume', '--actor', 'owner', '--confirm'],
    ]) {
      const f = fixture();
      expect(await runTradeControl(args, f.store, f.orders, () => Promise.resolve([]), f.io)).toBe(
        2,
      );
      expect(f.store.setStopped).not.toHaveBeenCalled();
    }
  });
  it('reports a foreign open order from status as FOREIGN_ORDER', async () => {
    const f = fixture();
    vi.mocked(f.orders.list).mockResolvedValue([
      { id: 'foreign', clientOrderId: 'owner-order' },
    ] as never);
    expect(
      await runTradeControl(['status'], f.store, f.orders, () => Promise.resolve([]), f.io),
    ).toBe(1);
    expect(JSON.parse(f.lines[0] ?? '{}')).toMatchObject({ category: 'FOREIGN_ORDER' });
  });
  it('cancels its own orders even when foreign option and crypto orders are open', async () => {
    const f = fixture();
    const owned = {
      id: 'ours',
      client_order_id: clientOrderId('decision-1'),
      symbol: 'SPY',
      side: 'buy',
      qty: '1',
      filled_qty: '0',
      limit_price: '100.50',
      filled_avg_price: null,
      status: 'new',
      submitted_at: '2026-12-15T15:00:00Z',
      filled_at: null,
    };
    const deletes: string[] = [];
    const port = createPaperOrderPort({
      credentials: { key: 'PKTEST', secret: 'secret' },
      fetcher: vi.fn((url: string | URL | Request, init?: RequestInit) => {
        const href = typeof url === 'string' ? url : url instanceof URL ? url.href : url.url;
        if (init?.method === 'DELETE') {
          deletes.push(href);
          return Promise.resolve(new Response(null, { status: 204 }));
        }
        return Promise.resolve(
          new Response(
            JSON.stringify([
              owned,
              { ...owned, id: 'opt', client_order_id: 'm-1', symbol: 'SPY261218C00600000' },
              { ...owned, id: 'btc', client_order_id: 'm-2', symbol: 'BTC/USD', qty: null },
              { ...owned, id: 'pending', client_order_id: 'm-3', submitted_at: null },
              {
                ...owned,
                id: 'mleg',
                client_order_id: 'owner spread',
                symbol: '',
                side: '',
                filled_qty: null,
                limit_price: null,
              },
            ]),
          ),
        );
      }),
    });
    expect(
      await runTradeControl(
        ['stop', '--actor', 'owner', '--reason', 'review', '--confirm'],
        f.store,
        port,
        () => Promise.resolve([]),
        f.io,
      ),
    ).toBe(0);
    expect(deletes).toEqual(['https://paper-api.alpaca.markets/v2/orders/ours']);
    expect(JSON.parse(f.lines[0] ?? '{}')).toEqual({ action: 'STOP', canceled: '1' });
  });
  it('runs stop, resume and export without reading positions', async () => {
    const f = fixture();
    const readPositions = vi.fn(() => Promise.reject(new Error('no brokerage reader')));
    expect(
      await runTradeControl(
        ['stop', '--actor', 'owner', '--reason', 'review', '--confirm'],
        f.store,
        f.orders,
        readPositions,
        f.io,
      ),
    ).toBe(0);
    expect(
      await runTradeControl(
        ['resume', '--actor', 'owner', '--reason', 'reviewed', '--confirm'],
        f.store,
        f.orders,
        readPositions,
        f.io,
      ),
    ).toBe(0);
    expect(readPositions).not.toHaveBeenCalled();
  });
});
