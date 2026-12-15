import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { runTradeControl } from '../../src/app/trading-control-command.js';
import type { ExecutionStore, PaperOrderPort } from '../../src/core/execution/contracts.js';

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function fixture() {
  const lines: string[] = [];
  const store = {
    isStopped: vi.fn(() => false),
    listRequests: vi.fn(() => []),
    setStopped: vi.fn(),
    exportRecords: vi.fn(() => ({ schema: 'test' })),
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
    expect(await runTradeControl(['stop'], f.store, f.orders, f.io)).toBe(2);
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
        f.io,
      ),
    ).toBe(0);
    expect(f.store.setStopped).toHaveBeenCalledWith(
      expect.objectContaining({ stopped: true, actor: 'owner', reason: 'review' }),
    );
    expect(f.orders.cancel).toHaveBeenCalledOnce();
    expect(f.orders.cancel).toHaveBeenCalledWith('ours');
  });

  it('reconciles before reporting status', async () => {
    const f = fixture();
    expect(await runTradeControl(['status'], f.store, f.orders, f.io)).toBe(0);
    expect(f.orders.list).toHaveBeenCalledWith('all', undefined, undefined);
    expect(JSON.parse(f.lines[0] ?? '{}')).toMatchObject({ reconciled: '0' });
  });

  it('exports canonical records without overwriting', async () => {
    const f = fixture();
    const root = mkdtempSync(join(tmpdir(), 'm06-export-'));
    roots.push(root);
    expect(await runTradeControl(['export', '--out', root], f.store, f.orders, f.io)).toBe(0);
    expect(readFileSync(join(root, 'm06-execution.json'), 'utf8')).toBe('{"schema":"test"}\n');
    expect(await runTradeControl(['export', '--out', root], f.store, f.orders, f.io)).toBe(1);
  });
});
