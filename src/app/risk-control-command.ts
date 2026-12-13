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
  const [command, ...rest] = args;
  const option = (name: string) => {
    const index = rest.indexOf(name);
    return index >= 0 ? rest[index + 1] : undefined;
  };
  if (command !== 'status' && command !== 'arm') {
    io.write('Usage: risk:control status | arm --actor <owner> --reason <text> --confirm');
    return 2;
  }
  const actor = option('--actor');
  const reason = option('--reason');
  if (command === 'arm' && (!rest.includes('--confirm') || !actor || !reason)) {
    io.write('Arming requires --actor, --reason and --confirm');
    return 2;
  }
  const control = open(config);
  try {
    if (command === 'arm' && actor && reason) {
      const { action } = control.arm({ actor, reason, at: io.now() });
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
    control.close();
  }
}
