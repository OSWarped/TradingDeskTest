import type { DatabaseSync } from 'node:sqlite';
import { z } from 'zod';

const utc = z.iso.datetime();

// BINARY comparison orders the whole second, then fractional digits. The delimiter
// sorts before any digit, so a proper fractional prefix comes first. Trimming
// trailing zeros makes equivalent instants share a prefix. IDs break ties.
const chronologicalKey = (time: string, id: string) =>
  `substr(${time},1,19)||'.'||rtrim(substr(${time},21),'0Z')||'!'||${id}`;

const receivedKey = chronologicalKey('received', 'id');
const detectedKey = chronologicalKey('detected', 'id');
const resumedKey = chronologicalKey('resumed', 'id');
const endedKey = chronologicalKey('ended', 'id');

const indexes = {
  observations: ['retention_observations_v6', receivedKey],
  conditions: ['retention_conditions_v6', detectedKey],
  gaps: ['retention_gaps_v6', resumedKey],
  sessions: ['retention_sessions_v6', endedKey],
} as const;

const definitions = Object.entries(indexes).map(([table, [name, key]]) => ({
  name,
  sql: `CREATE INDEX ${name} ON ${table}(${key})`,
}));

export const chronologicalRetentionIndexes = definitions.map(({ sql }) => sql + ';').join('\n');

export const receiptRetentionSchema = chronologicalRetentionIndexes + '\nPRAGMA user_version=6;';

export function chronologicalRetentionCutoff(before: string): string {
  const timestamp = utc.parse(before);
  return timestamp.slice(0, 19) + '.' + timestamp.slice(20, -1).replace(/0+$/, '') + '!';
}

export function assertRetentionSchema(db: DatabaseSync) {
  const definition = db.prepare("SELECT sql FROM sqlite_schema WHERE type='index' AND name=?");
  for (const { name, sql } of definitions)
    if (definition.get(name)?.sql !== sql) throw new Error('RECEIPT_RETENTION_SCHEMA_MISMATCH');
}

function candidates(table: keyof typeof indexes) {
  const [index, key] = indexes[table];
  return `SELECT id, ${key} AS ordering FROM ${table} INDEXED BY ${index}
    WHERE ${key}>? AND ${key}<? ORDER BY ${key} LIMIT ?`;
}

export const retentionCandidateQueries = {
  observations: candidates('observations'),
  conditions: candidates('conditions'),
  gaps: candidates('gaps'),
  sessions: candidates('sessions'),
};

export function prepareChronologicalPruning(db: DatabaseSync) {
  const deleteConditions = db.prepare(`DELETE FROM conditions WHERE id IN (
    SELECT id FROM (${retentionCandidateQueries.conditions}))`);
  const observationCandidates = db.prepare(retentionCandidateQueries.observations);
  const deleteObservation = db.prepare(`DELETE FROM observations WHERE id=?
    AND NOT EXISTS (SELECT 1 FROM conditions WHERE trigger_id=observations.id)`);
  const gapCandidates = db.prepare(retentionCandidateQueries.gaps);
  const deleteLosses = db.prepare(`DELETE FROM observation_losses WHERE id IN (
    SELECT id FROM observation_losses WHERE gap_id=? ORDER BY id LIMIT ?)`);
  const deleteGap = db.prepare(`DELETE FROM gaps WHERE id=?
    AND NOT EXISTS (SELECT 1 FROM observation_losses WHERE gap_id=gaps.id)`);
  const deleteSessions = db.prepare(`DELETE FROM sessions WHERE id IN (
    SELECT id FROM (${retentionCandidateQueries.sessions}))`);

  return (
    before: string,
    limit: number,
    previous: { cutoff: string; observations: string; gaps: string },
  ) => {
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 500)
      throw new Error('Invalid pruning batch limit');
    const cutoff = chronologicalRetentionCutoff(before);
    const observationsStart = cutoff < previous.cutoff ? '' : previous.observations;
    const gapsStart = cutoff < previous.cutoff ? '' : previous.gaps;
    deleteConditions.run('', cutoff, limit);
    const observations = observationCandidates.all(observationsStart, cutoff, limit);
    for (const row of observations) deleteObservation.run(row.id ?? null);
    const gaps = gapCandidates.all(gapsStart, cutoff, limit);
    let lossesRemaining = limit;
    for (const row of gaps) {
      if (lossesRemaining > 0)
        lossesRemaining -= Number(deleteLosses.run(row.id ?? null, lossesRemaining).changes);
      deleteGap.run(row.id ?? null);
    }
    deleteSessions.run('', cutoff, limit);
    return {
      cutoff,
      observations: observations.length === limit ? String(observations.at(-1)?.ordering) : '',
      gaps: gaps.length === limit ? String(gaps.at(-1)?.ordering) : '',
    };
  };
}
