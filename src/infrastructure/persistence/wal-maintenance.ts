import type { StatementSync } from 'node:sqlite';
import {
  chronologicalRetentionCutoff,
  chronologicalRetentionIndexes,
  retentionCandidateQueries,
} from '../monitor-retention.js';
import type { Effect, ReadGuarded } from './effect-plan.js';
import { keys, tableNames, type Image, type GuardedTable } from './guarded-schema.js';
import { z } from 'zod';

export const walMaintenanceSchema =
  chronologicalRetentionIndexes +
  `
CREATE TABLE wal_maintenance(
 slot INTEGER PRIMARY KEY CHECK(slot=1),
 cutoff TEXT NOT NULL CHECK(length(CAST(cutoff AS BLOB))<=40),
 observations TEXT NOT NULL CHECK(length(CAST(observations AS BLOB))<=1024),
 conditions TEXT NOT NULL CHECK(length(CAST(conditions AS BLOB))<=1024),
 gaps TEXT NOT NULL CHECK(length(CAST(gaps AS BLOB))<=1024),
 sessions TEXT NOT NULL CHECK(length(CAST(sessions AS BLOB))<=1024),
 audit TEXT NOT NULL CHECK(length(CAST(audit AS BLOB))<=1024)
) STRICT;
`;

type Prepare = (sql: string) => StatementSync;
const window = 12;
export const walPruneWindow = window;
export const versionedWalAuditSchema = 9;

export function hasWalRetentionCandidates(prepare: Prepare, before: string) {
  const cutoff = chronologicalRetentionCutoff(before);
  return Object.values(retentionCandidateQueries).some(
    (query) => prepare(query).get('', cutoff, 1) !== undefined,
  );
}
const auditKey = z.array(z.union([z.string().max(512), z.number().int()])).max(2);
const auditCursor = z.tuple([
  z.number().int().min(0).max(tableNames.length),
  z.array(z.union([z.string().max(512), z.number().int()])).max(3),
]);

function auditWindow(prepare: Prepare, read: ReadGuarded, saved: unknown): string {
  const [index, after] =
    saved === undefined
      ? auditCursor.parse([0, []])
      : auditCursor.parse(JSON.parse(z.string().parse(saved)));
  const table = tableNames[index];
  const columns = table ? keys(table) : ['table_name', 'row_key'];
  let boundary = after;
  if (!table && after.length) {
    const [relation, ...key] = after;
    if (
      typeof relation !== 'string' ||
      !tableNames.includes(relation as GuardedTable) ||
      key.length !== keys(relation as GuardedTable).length
    )
      throw new Error('WAL_AUDIT_REJECTED');
    const encoded = prepare(
      'SELECT json_array(' + key.map(() => '?').join(',') + ') AS row_key',
    ).get(...key.map((value) => (typeof value === 'number' ? BigInt(value) : value)))?.row_key;
    if (typeof encoded !== 'string') throw new Error('WAL_AUDIT_REJECTED');
    boundary = [relation, encoded];
  }
  if (boundary.length && boundary.length !== columns.length) throw new Error('WAL_AUDIT_REJECTED');
  const names = columns.join(',');
  const predicate = boundary.length
    ? ' WHERE (' + names + ') > (' + columns.map(() => '?').join(',') + ')'
    : '';
  const projected = columns
    .map(
      (column) =>
        'CASE WHEN length(CAST(' +
        column +
        ' AS BLOB))<=' +
        (column === 'row_key' ? '4096' : '512') +
        ' THEN ' +
        column +
        ' END AS ' +
        column,
    )
    .join(',');
  const rows = prepare(
    'SELECT ' +
      projected +
      ' FROM ' +
      (table ?? 'guard_catalog') +
      predicate +
      ' ORDER BY ' +
      names +
      ' LIMIT 12',
  ).all(...boundary);
  let last: Image = [];
  for (const row of rows) {
    if (table) {
      last = auditKey.parse(columns.map((column) => row[column]));
      if (!read(table, last)) throw new Error('WAL_AUDIT_REJECTED');
    } else {
      const { table_name: relation, row_key: encoded } = row;
      if (
        typeof relation !== 'string' ||
        !tableNames.includes(relation as GuardedTable) ||
        typeof encoded !== 'string'
      )
        throw new Error('WAL_AUDIT_REJECTED');
      const key = auditKey.parse(JSON.parse(encoded));
      if (!read(relation as GuardedTable, key)) throw new Error('WAL_AUDIT_REJECTED');
      last = [relation, ...key];
    }
  }
  return JSON.stringify(
    rows.length === window ? [index, last] : [(index + 1) % (tableNames.length + 1), []],
  );
}

export function planWalMaintenance(
  prepare: Prepare,
  read: ReadGuarded,
  before: string,
  versioned: boolean,
) {
  const cutoff = chronologicalRetentionCutoff(before);
  const prior = prepare(
    'SELECT cutoff,observations,conditions,gaps,sessions,audit FROM wal_maintenance WHERE slot=1',
  ).get();
  const forward = typeof prior?.cutoff === 'string' && prior.cutoff <= cutoff;
  const cursor = (value: unknown) => (typeof value === 'string' ? value : '');
  const effects: Effect[] = [];
  // Schema v8 cannot identify which producer wrote the opaque audit value.
  // Start a bounded verification sweep once without changing pruning positions.
  const audit = auditWindow(prepare, read, versioned ? prior?.audit : undefined);
  const condStart = forward ? cursor(prior.conditions) : '';
  const obsStart = forward ? cursor(prior.observations) : '';
  const related = prepare('SELECT 1 FROM conditions WHERE trigger_id=? LIMIT 1');
  const select = (table: 'observations' | 'conditions' | 'sessions', start: string) => {
    const rows = prepare(retentionCandidateQueries[table]).all(start, cutoff, window);
    for (const row of rows) {
      if (typeof row.id !== 'string') throw new Error('WAL_RETENTION_REJECTED');
      const original = read(table, [row.id]);
      if (!original) throw new Error('WAL_RETENTION_REJECTED');
      if (table === 'observations' && related.get(row.id)) continue;
      effects.push({ table, operation: 'DELETE', input: null, before: original, after: null });
    }
    return rows.length === window ? cursor(rows.at(-1)?.ordering) : '';
  };
  const conditions = select('conditions', condStart);
  const observations = select('observations', obsStart);
  const sessions = select('sessions', forward ? cursor(prior.sessions) : '');
  const gaps = prepare(retentionCandidateQueries.gaps).all(
    forward ? cursor(prior.gaps) : '',
    cutoff,
    window,
  );
  const lossesForGap = prepare(
    'SELECT id FROM observation_losses WHERE gap_id=? ORDER BY id LIMIT ?',
  );
  let lossBudget = window;
  for (const row of gaps) {
    if (typeof row.id !== 'number' || !Number.isSafeInteger(row.id))
      throw new Error('WAL_RETENTION_REJECTED');
    const gap = read('gaps', [row.id]);
    if (!gap) throw new Error('WAL_RETENTION_REJECTED');
    const losses = lossesForGap.all(row.id, lossBudget + 1);
    for (const item of losses.slice(0, lossBudget)) {
      if (typeof item.id !== 'number' || !Number.isSafeInteger(item.id))
        throw new Error('WAL_RETENTION_REJECTED');
      const loss = read('observation_losses', [item.id]);
      if (!loss) throw new Error('WAL_RETENTION_REJECTED');
      effects.push({
        table: 'observation_losses',
        operation: 'DELETE',
        input: null,
        before: loss,
        after: null,
      });
    }
    if (losses.length <= lossBudget)
      effects.push({ table: 'gaps', operation: 'DELETE', input: null, before: gap, after: null });
    lossBudget -= Math.min(lossBudget, losses.length);
  }
  return {
    effects,
    progress: [
      cutoff,
      observations,
      conditions,
      gaps.length === window ? cursor(gaps.at(-1)?.ordering) : '',
      sessions,
      audit,
    ] as const,
  };
}
