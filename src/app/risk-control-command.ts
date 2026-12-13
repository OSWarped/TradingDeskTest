import type { RiskConfig } from '../config/risk-config.js';
import type { RiskOwnerControl } from '../core/risk/contracts.js';
import { openRiskOwnerControl } from '../infrastructure/risk/sqlite-decision-store.js';

/**
 * Owner-invoked risk control (M04 acceptance criterion 6). This is the only
 * path that arms the risk component or clears a latched drawdown kill switch.
 * It is not reachable from proposals, strategies or AI input, and every action
 * is recorded in the decision database.
 *
 *   risk:control status
 *   risk:control arm --actor <owner> --reason <text> --confirm
 */
export interface RiskControlIo {
  readonly write: (line: string) => void;
  readonly now: () => string;
}

export function runRiskControl(
  args: readonly string[],
  config: RiskConfig,
  io: RiskControlIo,
  open: (config: RiskConfig) => RiskOwnerControl = (c) =>
    openRiskOwnerControl({
      path: c.decisionDbPath,
      maxBytes: c.decisionDbMaxBytes,
      retentionDays: c.retentionDays,
    }),
): number {
  const parsed = parseArguments(args);
  if (parsed === 'usage') {
    io.write('Usage: risk:control status | arm --actor <owner> --reason <text> --confirm');
    return 2;
  }
  if (parsed === 'arm-usage') {
    io.write('Arming requires --actor, --reason and --confirm');
    return 2;
  }
  let control: RiskOwnerControl | undefined;
  try {
    control = open(config);
    if (parsed.command === 'arm') {
      const { action } = control.arm({ actor: parsed.actor, reason: parsed.reason, at: io.now() });
      io.write(JSON.stringify({ action, ...control.status() }));
    } else {
      io.write(JSON.stringify(control.status()));
    }
    return 0;
  } catch (error) {
    const category =
      typeof error === 'object' && error !== null && 'category' in error
        ? String(error.category)
        : 'unknown';
    io.write(JSON.stringify({ error: 'Risk control failed', category }));
    return 1;
  } finally {
    control?.close();
  }
}

type ParsedArguments =
  | { readonly command: 'status' }
  | { readonly command: 'arm'; readonly actor: string; readonly reason: string }
  | 'usage'
  | 'arm-usage';

/**
 * Strict argument parsing (M04-R1, finding M04R-04). A value may not be a flag
 * token, may not be missing, and no flag may repeat. Unknown flags and stray
 * arguments are refused. `--confirm` takes no value.
 */
function parseArguments(args: readonly string[]): ParsedArguments {
  const [command, ...rest] = args;
  if (command === 'status') return rest.length === 0 ? { command } : 'usage';
  if (command !== 'arm') return 'usage';
  const values = new Map<string, string>();
  let confirmed = false;
  for (let index = 0; index < rest.length; index++) {
    const token = rest[index];
    if (token === '--confirm') {
      if (confirmed) return 'arm-usage';
      confirmed = true;
    } else if (token === '--actor' || token === '--reason') {
      const value = rest[index + 1];
      if (values.has(token) || value === undefined || value.startsWith('--') || value === '')
        return 'arm-usage';
      values.set(token, value);
      index++;
    } else {
      return 'arm-usage';
    }
  }
  const actor = values.get('--actor');
  const reason = values.get('--reason');
  if (!confirmed || actor === undefined || reason === undefined) return 'arm-usage';
  return { command, actor, reason };
}
