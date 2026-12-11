import type { DatabaseSync } from 'node:sqlite';
import { z } from 'zod';
import { guardedTables, type GuardedTable } from './guarded-schema.js';

export const recoverySchemaVersion = 6;
export const maxRecoveryEffects = 240;
export const maxPermitImages = 32 * 1024;

const timestamp = z.string().max(40).pipe(z.iso.datetime());
const gapDelta = z.strictObject({ v: z.literal(1), started: timestamp, detected: timestamp });
const flagDelta = z.strictObject({ v: z.literal(1) });

export function encodeRecoveryDelta(table: GuardedTable, after: readonly unknown[]): string {
  if (table === 'gaps')
    return JSON.stringify(gapDelta.parse({ v: 1, started: after[3], detected: after[7] }));
  if (table === 'latest' || table === 'condition_state')
    return JSON.stringify(flagDelta.parse({ v: 1 }));
  throw new Error('RECOVERY_DELTA_TABLE_REJECTED');
}

const activeRecovery = `c.recovery_authorization IS NOT NULL AND p.recovery_group BETWEEN 0 AND 59
  AND EXISTS (SELECT 1 FROM durable_intent i JOIN durable_generation g ON g.slot=i.slot
    WHERE i.slot=1 AND i.phase='RESERVED' AND i.batch=c.batch
      AND i.generation=g.generation AND i.sequence=g.watermark+1)`;

const delta = {
  gaps: {
    valid: `json_type(p.next_image,'$.started')='text' AND json_type(p.next_image,'$.detected')='text'
      AND length(CAST(json_extract(p.next_image,'$.started') AS BLOB)) BETWEEN 20 AND 40
      AND length(CAST(json_extract(p.next_image,'$.detected') AS BLOB)) BETWEEN 20 AND 40
      AND p.next_image=json_object('v',1,'started',json_extract(p.next_image,'$.started'),'detected',json_extract(p.next_image,'$.detected'))
      AND OLD.resumed IS NULL`,
    next: `json_set(p.prior_image,'$[3]',json_extract(p.next_image,'$.started'),'$[6]','storage_failure',
      '$[7]',json_extract(p.next_image,'$.detected'),'$[10]',1)`,
  },
  latest: {
    valid: `p.next_image='{"v":1}' AND OLD.uncertain=0`,
    next: `json_set(p.prior_image,'$[4]',1)`,
  },
  condition_state: {
    valid: `p.next_image='{"v":1}' AND OLD.armed=1`,
    next: `json_set(p.prior_image,'$[3]',0)`,
  },
} as const;

const matchTerminal = `t.sequence=i.sequence AND t.binding=i.binding AND
  json_extract(t.body,'$.v')=3 AND json_extract(t.body,'$.outcome')='KNOWN_LOSS_RECOVERY'
  AND json_extract(t.body,'$.generation')=i.generation AND json_extract(t.body,'$.sequence')=i.sequence
  AND json_extract(t.body,'$.batch')=i.batch AND json_extract(t.body,'$.binding')=i.binding
  AND json_extract(t.body,'$.digest')=i.digest AND json_extract(t.body,'$.count')=i.count
  AND json_extract(t.body,'$.bytes')=i.bytes
  AND json_extract(t.body,'$.authorization')=c.recovery_authorization
  AND json_extract(t.body,'$.effects')=c.effects
  AND json_extract(t.body,'$.effect')=lower(hex(c.seal))
  AND c.batch=i.batch AND c.active=0`;

export function installRecoveryPermitSchema(db: DatabaseSync) {
  if (db.prepare('PRAGMA user_version').get()?.user_version !== 5)
    throw new Error('RECOVERY_SCHEMA_REJECTED');
  const definition =
    db.prepare(`SELECT CASE WHEN length(CAST(sql AS BLOB))<=16384 THEN sql END AS sql
    FROM sqlite_schema WHERE type='trigger' AND name=?`);
  const replace = (name: string, rewrite: (sql: string) => string) => {
    const sql = definition.get(name)?.sql;
    if (typeof sql !== 'string') throw new Error('RECOVERY_SCHEMA_REJECTED');
    const changed = rewrite(sql);
    if (changed === sql) throw new Error('RECOVERY_SCHEMA_REJECTED');
    db.exec('DROP TRIGGER ' + name);
    db.exec(changed);
  };
  const extend = (name: string, extra: string) => {
    replace(name, (sql) =>
      sql.replace(
        /(\bWHEN\s+)([\s\S]+?)(\s+BEGIN SELECT RAISE)/u,
        '$1($2) AND NOT (' + extra + ')$3',
      ),
    );
  };

  db.exec(`
    ALTER TABLE guard_context ADD COLUMN recovery_authorization TEXT
      CHECK(recovery_authorization IS NULL OR length(CAST(recovery_authorization AS BLOB))=36);
    ALTER TABLE guard_permit ADD COLUMN recovery_group INTEGER CHECK(recovery_group BETWEEN 0 AND 59);
    ALTER TABLE guard_journal ADD COLUMN recovery_group INTEGER CHECK(recovery_group BETWEEN 0 AND 59);
  `);
  for (const [table, [fields]] of Object.entries(guardedTables)) {
    const actual =
      'json_array(' +
      fields
        .split(' ')
        .map((field) => 'NEW.' + field)
        .join(',') +
      ')';
    for (const operation of ['insert', 'update', 'delete']) {
      const branch =
        operation === 'update' && table in delta ? delta[table as keyof typeof delta] : undefined;
      const permittedInsert =
        operation === 'insert' && ['gaps', 'observation_losses'].includes(table);
      const check = 'check_' + table + '_' + operation;
      const record = 'record_' + table + '_' + operation;
      if (branch) {
        const before = 'p.next_image IS ' + actual;
        replace(check, (sql) =>
          sql.replace(
            before,
            '((c.recovery_authorization IS NULL AND p.recovery_group IS NULL AND ' +
              before +
              ')' +
              ' OR (' +
              activeRecovery +
              ' AND ' +
              branch.valid +
              ' AND ' +
              branch.next +
              ' IS ' +
              actual +
              '))',
          ),
        );
      } else {
        replace(check, (sql) =>
          sql.replace(
            'AND p.ordinal<c.effects',
            'AND p.ordinal<c.effects AND ((c.recovery_authorization IS NULL AND p.recovery_group IS NULL)' +
              (permittedInsert ? ' OR (' + activeRecovery + ')' : '') +
              ')',
          ),
        );
      }
      replace(record, (sql) =>
        sql.replace(
          'key_hash, prior_hash, next_hash\n',
          'key_hash, prior_hash, next_hash, recovery_group\n',
        ),
      );
    }
  }
  extend(
    'durable_run_update',
    `NEW.slot IS OLD.slot AND NEW.version IS OLD.version
    AND NEW.generation IS OLD.generation AND NEW.watermark=OLD.watermark+1
    AND NEW.covered_epoch=OLD.covered_epoch+1 AND EXISTS(
    SELECT 1 FROM durable_intent i JOIN durable_last t ON t.slot=i.slot JOIN guard_context c ON c.slot=i.slot
    WHERE i.slot=1 AND i.phase='RESERVED' AND i.sequence=NEW.watermark
    AND json_extract(t.body,'$.epoch')=NEW.covered_epoch AND ${matchTerminal})`,
  );
  for (const name of ['durable_input_fixed_delete', 'durable_intent_fixed_delete'])
    extend(
      name,
      `EXISTS(SELECT 1 FROM durable_intent i JOIN durable_last t ON t.slot=i.slot
      JOIN guard_context c ON c.slot=i.slot JOIN durable_generation g ON g.slot=i.slot
      WHERE i.slot=1 AND i.phase='RESERVED' AND i.sequence=g.watermark AND ${matchTerminal})`,
    );
  db.exec('PRAGMA user_version=6');
}

export const compactGapSchemaVersion = 7;

export function installCompactGapSchema(db: DatabaseSync, version: 7 | 8 = 7) {
  installRecoveryPermitSchema(db);
  const source = db
    .prepare("SELECT sql FROM sqlite_schema WHERE name='check_gaps_update'")
    .get()?.sql;
  const image =
    'json_array(' +
    guardedTables.gaps[0]
      .split(' ')
      .map((field) => 'NEW.' + field)
      .join(',') +
    ')';
  const full = 'p.next_image IS ' + image;
  if (typeof source !== 'string' || !source.includes(full))
    throw new Error('RECOVERY_SCHEMA_REJECTED');
  const field = (name: string) => `json_extract(p.next_image,'$.${name}')`;
  const fields = ['resumed', 'session', 'boundary'];
  const bounded = fields
    .map(
      (name) =>
        `json_type(p.next_image,'$.${name}')='text' AND length(CAST(${field(name)} AS BLOB)) BETWEEN ${name === 'session' ? '1 AND 128' : '20 AND 40'}`,
    )
    .join(' AND ');
  const closure = `EXISTS(SELECT 1 FROM durable_intent i JOIN durable_generation g ON i.slot=g.slot
    WHERE i.slot=1 AND i.batch=c.batch AND i.phase='EXECUTING'
      AND i.generation=g.generation AND i.sequence=g.watermark+1)
    AND OLD.resumed IS NULL AND OLD.recovered_session IS NULL AND OLD.recovery_boundary IS NULL
    AND OLD.latest_reason='process_interruption' AND OLD.external_loss_unknown=1
    AND ${bounded}
    AND p.next_image=json_object('v',1,'resumed',${field('resumed')},'session',${field('session')},'boundary',${field('boundary')})
    AND json_set(p.prior_image,'$[4]',${field('resumed')},'$[8]',${field('session')},'$[9]',${field('boundary')}) IS ${image}`;
  const interruption = `EXISTS(SELECT 1 FROM rebaseline_checkpoint r
    WHERE r.slot=1 AND json_extract(r.body,'$.operation')=c.batch
      AND json_extract(r.body,'$.complete')=0)
    AND NOT EXISTS(SELECT 1 FROM durable_intent)
    AND OLD.resumed IS NULL AND OLD.recovered_session IS NULL AND OLD.recovery_boundary IS NULL
    AND json_type(p.next_image,'$.started')='text' AND json_type(p.next_image,'$.detected')='text'
    AND length(CAST(${field('started')} AS BLOB)) BETWEEN 20 AND 40
    AND length(CAST(${field('detected')} AS BLOB)) BETWEEN 20 AND 40
    AND p.next_image=json_object('v',1,'started',${field('started')},'detected',${field('detected')})
    AND json_set(p.prior_image,'$[3]',${field('started')},'$[6]','process_interruption',
      '$[7]',${field('detected')},'$[10]',1) IS ${image}`;
  if (version === 8)
    db.exec(`CREATE TABLE rebaseline_checkpoint(slot INTEGER PRIMARY KEY CHECK(slot=1),
      body TEXT NOT NULL CHECK(length(CAST(body AS BLOB))<=1024)) STRICT;`);
  db.exec(
    'DROP TRIGGER check_gaps_update;' +
      source.replace(
        full,
        '(' +
          full +
          ' OR (' +
          closure +
          ')' +
          (version === 8 ? ' OR (' + interruption + ')' : '') +
          ')',
      ) +
      ';PRAGMA user_version=' +
      String(version) +
      ';',
  );
}
