import type { DatabaseSync } from 'node:sqlite';
import { StorageError } from '../core/errors/storage-error.js';

const categories: Readonly<Record<number, string>> = {
  5: 'contention',
  6: 'contention',
  8: 'readonly',
  10: 'io',
  11: 'corruption',
  13: 'capacity',
  17: 'schema',
  19: 'constraint',
  26: 'corruption',
};

export class CapacityConflict extends Error {}

function resultCode(error: unknown) {
  if (typeof error !== 'object' || error === null || !('errcode' in error)) return undefined;
  const code = error.errcode;
  return typeof code === 'number' && Number.isInteger(code) && code > 0 && code <= 65535
    ? code
    : undefined;
}

export function sqliteOperations(
  db: Pick<DatabaseSync, 'exec' | 'isTransaction'>,
  metrics: () => Record<string, string | number>,
) {
  let usable = true;
  const inTransaction = () => db.isTransaction;
  function run<T>(operation: string, batchSize: number, transactional: boolean, work: () => T): T {
    let phase = transactional ? 'begin' : 'statement';
    let retries = 0;
    let retryStarted: number | undefined;
    try {
      if (!usable) throw new Error('Writer unavailable');
      if (transactional) db.exec('BEGIN IMMEDIATE');
      phase = transactional ? 'write' : 'statement';
      const result = work();
      if (transactional) {
        if (!inTransaction()) throw new Error('Transaction ended during writes');
        phase = 'commit';
        for (;;) {
          try {
            db.exec('COMMIT');
            break;
          } catch (error) {
            if (retries === 1 || resultCode(error) !== 5 || !db.isTransaction) throw error;
            retryStarted = performance.now();
            retries++;
          }
        }
      }
      return result;
    } catch (error) {
      const code = resultCode(error);
      const primary = code === undefined ? undefined : code & 255;
      const active = inTransaction();
      const retryElapsedMs =
        retryStarted === undefined ? 0 : Math.ceil(performance.now() - retryStarted);
      let rollback = 'not_active';
      if (usable && active) {
        try {
          db.exec('ROLLBACK');
          rollback = inTransaction() ? 'failed' : 'succeeded';
        } catch {
          rollback = 'failed';
        }
      }
      const outcomeUncertain =
        rollback === 'failed' || (transactional && phase !== 'begin' && !active);
      if (outcomeUncertain) usable = false;
      let measured: Record<string, string | number> = {};
      if (usable) {
        try {
          measured = metrics();
        } catch {
          // Preserve the original failure even when diagnostics are unavailable.
        }
      }
      throw new StorageError({
        ...measured,
        operation,
        phase,
        category:
          error instanceof CapacityConflict ? 'capacity' : (categories[primary ?? 0] ?? 'unknown'),
        ...(error instanceof CapacityConflict
          ? { capacityProtection: 'retention_budget_conflict' }
          : {}),
        ...(code === undefined ? {} : { sqliteResultCode: code, sqlitePrimaryCode: code & 255 }),
        activeAtFailure: active,
        batchSize,
        rollback,
        outcomeUncertain,
        writerUsable: usable,
        retries,
        retryElapsedMs,
      });
    }
  }
  return run;
}
