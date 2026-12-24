import type {
  OwnerAcknowledgment,
  PositionAdjustment,
  Stage2ExecutionStore,
} from '../../core/execution/contracts.js';
import { stage2Account } from '../../core/execution/accounts.js';
import { Decimal } from '../../core/money/decimal.js';
import { symbolPattern } from '../../core/risk/policy.js';
import { parseInstant } from '../../core/risk/instant.js';
import {
  createExecutionStore,
  ExecutionStoreError,
  type ExecutionStoreOptions,
} from './sqlite-execution-store.js';

/**
 * The Stage 2 account's execution store (M10 §4.3, §4.5). It is an M06 store
 * bound to the Stage 2 account, plus an append-only table of owner
 * acknowledgments that is never pruned. The SPY store never gets this table.
 */
const stage2Schema = `
CREATE TABLE IF NOT EXISTS stage2_owner_actions (seq INTEGER PRIMARY KEY AUTOINCREMENT, action TEXT NOT NULL CHECK(action IN('ADJUSTMENT','DEGRADED_ACK')), symbol TEXT, from_quantity TEXT, to_quantity TEXT, actor TEXT NOT NULL, reason TEXT NOT NULL, at TEXT NOT NULL);
CREATE TRIGGER IF NOT EXISTS stage2_owner_actions_no_update BEFORE UPDATE ON stage2_owner_actions BEGIN SELECT RAISE(ABORT,'EXECUTION_APPEND_ONLY'); END;
CREATE TRIGGER IF NOT EXISTS stage2_owner_actions_no_delete BEFORE DELETE ON stage2_owner_actions BEGIN SELECT RAISE(ABORT,'EXECUTION_APPEND_ONLY'); END;`;

const wholeShares = /^(0|[1-9]\d{0,11})$/;

function checkOwner(input: OwnerAcknowledgment): void {
  if (
    !/^[!-~]{1,128}$/.test(input.actor) ||
    input.reason.trim() === '' ||
    input.reason.length > 1024 ||
    parseInstant(input.at) === null
  )
    throw new ExecutionStoreError('owner-action');
}

export function openStage2ExecutionStore(
  options: Omit<ExecutionStoreOptions, 'account'>,
): Stage2ExecutionStore {
  const { store, db, transaction, fills } = createExecutionStore({
    ...options,
    account: stage2Account,
  });
  try {
    transaction(() => {
      db.exec(stage2Schema);
    });
  } catch (error) {
    store.close();
    throw error;
  }
  const expectedQuantities = (): ReadonlyMap<string, string> => {
    const totals = new Map(fills());
    const rows = db
      .prepare(
        "SELECT symbol,from_quantity,to_quantity FROM stage2_owner_actions WHERE action='ADJUSTMENT' ORDER BY seq",
      )
      .all() as { symbol: string; from_quantity: string; to_quantity: string }[];
    for (const row of rows) {
      const change = Decimal.parse(row.to_quantity).subtract(Decimal.parse(row.from_quantity));
      totals.set(row.symbol, (totals.get(row.symbol) ?? Decimal.zero()).add(change));
    }
    const result = new Map<string, string>();
    for (const [symbol, quantity] of [...totals].sort(([a], [b]) => (a < b ? -1 : 1))) {
      if (quantity.isNegative()) throw new ExecutionStoreError('state');
      if (!quantity.isZero()) result.set(symbol, quantity.toString());
    }
    return result;
  };
  return {
    ...store,
    expectedQuantity: (symbol) => expectedQuantities().get(symbol) ?? '0',
    expectedQuantities,
    recordAdjustment: (adjustment: PositionAdjustment) => {
      checkOwner(adjustment);
      if (
        !symbolPattern.test(adjustment.symbol) ||
        !wholeShares.test(adjustment.fromQuantity) ||
        !wholeShares.test(adjustment.toQuantity) ||
        adjustment.fromQuantity === adjustment.toQuantity
      )
        throw new ExecutionStoreError('owner-action');
      transaction(() => {
        // Later than every cycle record, so the adjusted target is the newest one.
        const at = parseInstant(adjustment.at) ?? 0n;
        if (db.prepare('SELECT 1 FROM cycle_records WHERE at_ns >= ? LIMIT 1').get(at))
          throw new ExecutionStoreError('adjustment-time');
        const current = expectedQuantities().get(adjustment.symbol) ?? '0';
        if (current !== adjustment.fromQuantity) throw new ExecutionStoreError('adjustment-stale');
        const action = db
          .prepare(
            "INSERT INTO stage2_owner_actions(action,symbol,from_quantity,to_quantity,actor,reason,at) VALUES('ADJUSTMENT',?,?,?,?,?,?)",
          )
          .run(
            adjustment.symbol,
            adjustment.fromQuantity,
            adjustment.toQuantity,
            adjustment.actor,
            adjustment.reason,
            adjustment.at,
          );
        // The share target was fixed before the change, so scale it the same way
        // (rounded down); otherwise the next cycle would trade the difference away.
        const target = store.latestTarget();
        const before = target?.shares[adjustment.symbol];
        if (target && before !== undefined && adjustment.fromQuantity !== '0') {
          const scaled = Decimal.parse(before)
            .multiply(Decimal.parse(adjustment.toQuantity))
            .divide(Decimal.parse(adjustment.fromQuantity), 0, 'FLOOR');
          db.prepare(
            'INSERT INTO cycle_records(cycle_id,at,at_ns,record_json) VALUES(?,?,?,?)',
          ).run(
            `adjustment:${String(action.lastInsertRowid)}`,
            adjustment.at,
            at,
            JSON.stringify({
              outcome: 'TARGET_ADJUSTED',
              recordedAt: adjustment.at,
              symbol: adjustment.symbol,
              target: {
                ...target,
                shares: { ...target.shares, [adjustment.symbol]: scaled.toString() },
              },
            }),
          );
        }
      });
    },
    acknowledgeDegraded: (acknowledgment) => {
      checkOwner(acknowledgment);
      transaction(() => {
        db.prepare(
          "INSERT INTO stage2_owner_actions(action,actor,reason,at) VALUES('DEGRADED_ACK',?,?,?)",
        ).run(acknowledgment.actor, acknowledgment.reason, acknowledgment.at);
      });
    },
    latestDegradedAcknowledgment: () => {
      const row = db
        .prepare(
          "SELECT at FROM stage2_owner_actions WHERE action='DEGRADED_ACK' ORDER BY seq DESC LIMIT 1",
        )
        .get() as { at: string } | undefined;
      return row?.at ?? null;
    },
    latestCompletedCycle: () => {
      const row = db
        .prepare(
          "SELECT record_json FROM cycle_records WHERE json_extract(record_json,'$.outcome')='COMPLETED' ORDER BY at_ns DESC, rowid DESC LIMIT 1",
        )
        .get() as { record_json: string } | undefined;
      if (!row) return null;
      let value: unknown;
      try {
        value = JSON.parse(row.record_json);
      } catch {
        throw new ExecutionStoreError('state');
      }
      if (typeof value !== 'object' || value === null || Array.isArray(value))
        throw new ExecutionStoreError('state');
      return value as Record<string, unknown>;
    },
  };
}
