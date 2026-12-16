import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { ExecutionStore, PaperOrderPort } from '../core/execution/contracts.js';
import { canonicalJson, type CanonicalValue } from '../core/risk/canonical.js';
import { validateBacktestPath } from '../config/backtest-paths.js';
import { createTradingSubmitter } from './trading-submitter.js';
import type { PortfolioPosition } from '../core/contracts/provider-readers.js';
import { compareStrategyPosition } from '../core/execution/reconcile.js';

export interface TradeControlIo {
  readonly write: (line: string) => void;
  readonly now: () => string;
}
type Parsed =
  | { command: 'status' }
  | { command: 'stop' | 'resume'; actor: string; reason: string }
  | { command: 'export'; out: string }
  | 'usage';
function parse(args: readonly string[]): Parsed {
  const [command, ...rest] = args;
  if (command === 'status' && rest.length === 0) return { command };
  if (
    command === 'export' &&
    rest.length === 2 &&
    rest[0] === '--out' &&
    rest[1] &&
    !rest[1].startsWith('--')
  )
    return { command, out: rest[1] };
  if (command !== 'stop' && command !== 'resume') return 'usage';
  const values = new Map<string, string>();
  let confirm = false;
  for (let i = 0; i < rest.length; i++) {
    const token = rest[i];
    if (token === '--confirm') {
      if (confirm) return 'usage';
      confirm = true;
    } else if (token === '--actor' || token === '--reason') {
      const value = rest[++i];
      if (!value || value.startsWith('--') || values.has(token)) return 'usage';
      values.set(token, value);
    } else return 'usage';
  }
  const actor = values.get('--actor');
  const reason = values.get('--reason');
  return confirm && actor && reason ? { command, actor, reason } : 'usage';
}
export async function runTradeControl(
  args: readonly string[],
  store: ExecutionStore,
  orders: PaperOrderPort,
  readPositions: () => Promise<readonly PortfolioPosition[]>,
  io: TradeControlIo,
): Promise<number> {
  const parsed = parse(args);
  if (parsed === 'usage') {
    io.write(
      'Usage: trade:status | trade:stop|trade:resume --actor <owner> --reason <text> --confirm | trade:export --out <dir>',
    );
    return 2;
  }
  try {
    if (parsed.command === 'status') {
      const submitter = createTradingSubmitter(store, orders, io.now);
      await submitter.reconcileSubmitting();
      const reconciled = await submitter.refreshSubmitted();
      const [positions, open] = await Promise.all([readPositions(), orders.list('open')]);
      const comparison = compareStrategyPosition(
        'SPY',
        store.expectedQuantity('SPY'),
        positions,
        open.map((order) => order.clientOrderId),
      );
      if (comparison.outcome === 'MISMATCH') {
        io.write(JSON.stringify({ error: 'Trade status failed', category: comparison.reason }));
        return 1;
      }
      io.write(
        JSON.stringify({
          stopped: store.isStopped(),
          requests: String(store.listRequests().length),
          reconciled: String(reconciled.length),
          foreignSymbols: String(comparison.foreignSymbols.length),
        }),
      );
      return 0;
    }
    if (parsed.command === 'export') {
      const out = validateBacktestPath(parsed.out, '--out');
      mkdirSync(out, { recursive: true });
      writeFileSync(
        join(out, 'm06-execution.json'),
        `${canonicalJson(store.exportRecords() as CanonicalValue)}\n`,
        { encoding: 'utf8', flag: 'wx' },
      );
      io.write(JSON.stringify({ exported: true }));
      return 0;
    }
    if (parsed.command === 'stop') {
      store.setStopped({ stopped: true, actor: parsed.actor, reason: parsed.reason, at: io.now() });
      const open = await orders.list('open');
      let canceled = 0;
      for (const order of open)
        if (order.clientOrderId.startsWith('td6-')) {
          await orders.cancel(order.id);
          canceled++;
        }
      io.write(JSON.stringify({ action: 'STOP', canceled: String(canceled) }));
      return 0;
    }
    store.setStopped({ stopped: false, actor: parsed.actor, reason: parsed.reason, at: io.now() });
    io.write(JSON.stringify({ action: 'RESUME' }));
    return 0;
  } catch (error) {
    const category =
      typeof error === 'object' && error !== null && 'category' in error
        ? String(error.category)
        : 'unknown';
    io.write(JSON.stringify({ error: 'Trade control failed', category }));
    return 1;
  }
}
