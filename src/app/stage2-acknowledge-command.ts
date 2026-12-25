import type { Stage2ExecutionStore } from '../core/execution/contracts.js';

/**
 * `trade:acknowledge-adjustment` (M10 C1, CORP). Store only: it never contacts
 * the provider. Two forms, both requiring `--confirm`:
 *
 *   --symbol X --from Q1 --to Q2 --actor A --reason R --confirm
 *     records a split or other share change the owner has checked, so the next
 *     cycle reconciles against Q2 instead of halting on RECONCILE_MISMATCH.
 *   --degraded --actor A --reason R --confirm
 *     clears the degraded-symbol buy block.
 *
 * The store refuses a stale `--from` and any adjustment older than a recorded cycle.
 */
export type AcknowledgeRequest =
  | {
      readonly kind: 'ADJUSTMENT';
      readonly symbol: string;
      readonly fromQuantity: string;
      readonly toQuantity: string;
      readonly actor: string;
      readonly reason: string;
    }
  | { readonly kind: 'DEGRADED'; readonly actor: string; readonly reason: string };

export class AcknowledgeUsageError extends Error {
  constructor() {
    super('Usage: --symbol X --from Q1 --to Q2 | --degraded, with --actor, --reason and --confirm');
    this.name = 'AcknowledgeUsageError';
  }
}

const valued = new Set(['--symbol', '--from', '--to', '--actor', '--reason']);
const flags = new Set(['--degraded', '--confirm']);

export function parseAcknowledgeArguments(argv: readonly string[]): AcknowledgeRequest {
  const values = new Map<string, string>();
  const seen = new Set<string>();
  for (let index = 0; index < argv.length; index++) {
    const name = argv[index] ?? '';
    if (seen.has(name)) throw new AcknowledgeUsageError();
    seen.add(name);
    if (flags.has(name)) continue;
    const value = argv[index + 1];
    if (!valued.has(name) || value === undefined || value.startsWith('--'))
      throw new AcknowledgeUsageError();
    values.set(name, value);
    index++;
  }
  const actor = values.get('--actor');
  const reason = values.get('--reason');
  if (!seen.has('--confirm') || actor === undefined || reason === undefined)
    throw new AcknowledgeUsageError();
  if (seen.has('--degraded')) {
    if (['--symbol', '--from', '--to'].some((name) => seen.has(name)))
      throw new AcknowledgeUsageError();
    return Object.freeze({ kind: 'DEGRADED', actor, reason });
  }
  const symbol = values.get('--symbol');
  const fromQuantity = values.get('--from');
  const toQuantity = values.get('--to');
  if (symbol === undefined || fromQuantity === undefined || toQuantity === undefined)
    throw new AcknowledgeUsageError();
  return Object.freeze({ kind: 'ADJUSTMENT', symbol, fromQuantity, toQuantity, actor, reason });
}

/** Applies the request and writes one fixed JSON line. Store refusals propagate. */
export function runAcknowledgeCommand(
  store: Stage2ExecutionStore,
  request: AcknowledgeRequest,
  now: () => string,
  write: (line: string) => void,
): number {
  const at = now();
  if (request.kind === 'DEGRADED') {
    store.acknowledgeDegraded({ actor: request.actor, reason: request.reason, at });
    write(JSON.stringify({ outcome: 'DEGRADED_ACKNOWLEDGED', at }));
    return 0;
  }
  store.recordAdjustment({
    symbol: request.symbol,
    fromQuantity: request.fromQuantity,
    toQuantity: request.toQuantity,
    actor: request.actor,
    reason: request.reason,
    at,
  });
  write(
    JSON.stringify({
      outcome: 'ADJUSTMENT_RECORDED',
      symbol: request.symbol,
      fromQuantity: request.fromQuantity,
      toQuantity: request.toQuantity,
      at,
    }),
  );
  return 0;
}
