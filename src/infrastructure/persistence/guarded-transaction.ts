import { disclosePriorObservation } from './compact-observation.js';
import {
  readStoredCheckpoint,
  readStoredReceipt,
  readStoredSettlement,
  validateCheckpointLineage,
  validateDurableSlot,
} from './durable-state.js';
import {
  disposableWalPressure,
  disposableWalStorage,
  type WalStorageProfile,
} from '../../config/wal-qualification-profile.js';
import { checkWalStorage } from './wal-storage.js';
import {
  hasWalRetentionCandidates,
  planWalMaintenance,
  walMaintenanceSchema,
  versionedWalAuditSchema,
} from './wal-maintenance.js';
import {
  baselineProgress,
  changedBaselineTargets,
  emptyBaselineProgress,
  encodeCheckpoint,
  rebaselineRequestIdentity,
  sessionBaseline,
  symbolBaseline,
  verifyBaseline,
  type RebaselineCheckpoint,
  type RebaselineRequest,
} from './rebaseline.js';
import { compareUtcTimestamps } from '../../core/domain/utc-timestamp.js';
import { discloseGap } from './compact-gap.js';
import {
  compactGapSchemaVersion,
  installCompactGapSchema,
  installRecoveryPermitSchema,
  recoverySchemaVersion,
} from './recovery-permit.js';
import {
  encodeLifecycleGapDelta,
  installGapLifecycleSchema,
  interruptedGap,
} from './gap-lifecycle.js';
import {
  executeKnownLossStreaming,
  verifyKnownLossRows,
  type RecoveryLossGroup,
} from './recovery-stream.js';
import {
  committedTerminal,
  knownLossTerminal,
  matchesRecoveryBatch,
  matchesRetainedAction,
  matchesRecoveryOriginal,
  readRetainedSettlement,
  type RecoveryAction,
  type RecoveryConfirmation,
} from './recovery-action.js';
import { recoveryBatchIdentity, type RecoveryInspection } from './recovery-inspection.js';
import { randomUUID } from 'node:crypto';
import {
  existsSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  rmdirSync,
  statfsSync,
  statSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { performance } from 'node:perf_hooks';
import { DatabaseSync, type StatementSync } from 'node:sqlite';
import {
  guardedVersion,
  columns,
  keys,
  rowKey,
  installGuardedSchema,
  protectGuardedSchema,
  type Image,
  type GuardedTable,
} from './guarded-schema.js';
import {
  GuardedIdentityConflict,
  validateObservationImage,
  hashImage,
  durableImageCommitment,
  combinedWorkingImageBytes,
  type EvidenceVersion,
  keyOf,
  planObservations,
  sealPlan,
  type Effect,
  type InputOutcome,
  type ImageCommitment,
  type ReadGuarded,
  type Witness,
} from './effect-plan.js';
import { assertWalRuntime } from '../wal-runtime.js';
import {
  acquireDisposableOwnership,
  ownedStorageProbe,
  type OwnedStorageSample,
} from './ownership.js';
import {
  assertDisposableWalPath,
  assertLegacySqlitePath,
  qualificationDatabaseLeaf,
} from '../legacy-sqlite-path.js';
import {
  canonicalDurableInput,
  compactDurablePlan,
  durableSchema,
  durableSchemaVersion,
  settlementSchema,
  combinedSettlementSchema,
  settlementSchemaVersion,
  durableSchemaIdentity,
  inspectDurable,
  reserveDurable,
  type DurablePlan,
  type DurablePhase,
} from './durable-intent.js';
import {
  decodeReservationInput,
  discloseWitness,
  durableLossGroups,
  evidenceDigest as digestEvidence,
  planEvidenceLimit,
  maxReservationWitnesses,
  maxWitnessEntryBytes,
} from './reservation-evidence.js';
import type { BatchIdentity } from './observation-protocol.js';
import {
  buildReceipt,
  encodeReceipt,
  lastSettlement,
  matchesSettlement,
  readReceipt,
  receiptIdentity,
  validateTerminalRows,
  type DurableReceipt,
  type SettlementIdentity,
} from './durable-receipt.js';
import { createHash } from 'node:crypto';

function allowedWhere(table: GuardedTable, witness: Witness): string {
  switch (witness) {
    case 'key':
      return keys(table)
        .map((key) => `${key}=?`)
        .join(' AND ');
    case 'identity':
      if (table === 'observations') return 'identity=?';
      break;
    case 'originator':
      if (table === 'conditions') return 'trigger_id=?';
      break;
    case 'active-gap':
      if (table === 'gaps') return 'symbol=? AND kind=? AND resumed IS NULL';
      break;
    case 'active-session':
      if (table === 'sessions') return '1=1 AND ended IS NULL';
      break;
  }
  throw new Error('GUARDED_LOOKUP_REJECTED');
}

export function readVerifiedRow(
  db: DatabaseSync,
  table: GuardedTable,
  values: Image,
  witness: Witness = 'key',
  prepare = db.prepare.bind(db),
  commit: ImageCommitment = (_table, image) => hashImage(image),
): Image | null {
  if (
    values.length > 2 ||
    values.some((value) =>
      typeof value === 'string'
        ? value.length > 512 || Buffer.byteLength(value) > 512
        : !Number.isSafeInteger(value),
    )
  )
    throw new Error('GUARDED_LOOKUP_REJECTED');
  const fields = columns(table);
  const validTypes = fields
    .map(
      (field) =>
        `(typeof(${field}) IN ('null','integer') OR (typeof(${field})='text' AND length(CAST(${field} AS BLOB))<=8192))`,
    )
    .join(' AND ');
  const total = fields.map((field) => `coalesce(length(CAST(${field} AS BLOB)),0)`).join('+');
  const valid = `${validTypes} AND (${total})<=16384`;
  const projected = fields
    .map((field) => `CASE WHEN ${valid} THEN ${field} END AS ${field}`)
    .join(',');
  const row = prepare(
    `SELECT ${projected}, (${valid}) AS valid FROM ${table} WHERE ${allowedWhere(table, witness)} LIMIT 1`,
  ).get(...values);
  const lookup =
    witness === 'active-session'
      ? 'active'
      : witness === 'active-gap'
        ? sqlArray(prepare, values)
        : values[0];
  const catalogFields =
    'CASE WHEN length(digest)=32 THEN digest END AS digest, CASE WHEN length(CAST(row_key AS BLOB))<=512 THEN row_key END AS row_key';
  const catalog =
    witness === 'key'
      ? prepare(`SELECT ${catalogFields} FROM guard_catalog WHERE table_name=? AND row_key=?`).get(
          table,
          sqlArray(prepare, values),
        )
      : prepare(
          `SELECT ${catalogFields} FROM guard_catalog WHERE table_name=? AND lookup_key=?`,
        ).get(table, lookup ?? null);
  if (!row && !catalog) return null;
  const image = fields.map((field) => row?.[field]);
  if (
    row?.valid !== 1 ||
    !image.every(
      (value) => value === null || typeof value === 'string' || Number.isSafeInteger(value),
    ) ||
    !(catalog?.digest instanceof Uint8Array) ||
    Buffer.from(catalog.digest).toString('hex') !== commit(table, image as Image) ||
    catalog.row_key !== sqlArray(prepare, rowKey(table, image as Image))
  )
    throw new Error('GUARDED_HISTORICAL_EVIDENCE_REJECTED');
  if (table === 'observations') validateObservationImage(image as Image);
  return Object.freeze(image as Image);
}

function sqlArray(prepare: (sql: string) => StatementSync, image: Image): string {
  const result = prepare(`SELECT json_array(${image.map(() => '?').join(',')}) AS image`).get(
    ...image.map((cell) => (typeof cell === 'number' ? BigInt(cell) : cell)),
  )?.image;
  if (typeof result !== 'string') throw new Error('GUARDED_IMAGE_REJECTED');
  return result;
}
const blob = (digest: string | null) => digest && Buffer.from(digest, 'hex');
const hex = (value: unknown) =>
  value instanceof Uint8Array ? Buffer.from(value).toString('hex') : value;

type PersistenceJournal = 'delete' | 'wal';

function logicalSchemaVersion(stamp: unknown, journal: PersistenceJournal) {
  return journal === 'wal' && stamp === versionedWalAuditSchema ? 8 : stamp;
}

function matchesPersistenceProfile(
  db: DatabaseSync,
  template: DatabaseSync,
  journal: PersistenceJournal,
  schema: number,
) {
  return (
    (journal === 'delete' ||
      (schema === 8 && db.prepare('PRAGMA page_size').get()?.page_size === 4096)) &&
    db.prepare('PRAGMA journal_mode').get()?.journal_mode === journal &&
    logicalSchemaVersion(db.prepare('PRAGMA user_version').get()?.user_version, journal) ===
      schema &&
    db.prepare('PRAGMA application_id').get()?.application_id === 1413760819 &&
    durableSchemaIdentity(db) === durableSchemaIdentity(template)
  );
}

export function readSettledCombinedStorage(db: DatabaseSync, journal: PersistenceJournal) {
  const prepare = db.prepare.bind(db);
  const template = new DatabaseSync(':memory:');
  try {
    installGuardedSchema(template, combinedSettlementSchema);
    installCompactGapSchema(template, 8);
    if (journal === 'wal') template.exec(walMaintenanceSchema);
    if (!matchesPersistenceProfile(db, template, journal, 8))
      throw new Error('WAL_SNAPSHOT_SCHEMA_REJECTED');
  } finally {
    template.close();
  }
  const commit = durableImageCommitment(5);
  const read: ReadGuarded = (table, key, witness) =>
    readVerifiedRow(db, table, key, witness, prepare, commit);
  const last = readStoredSettlement(prepare, read, true, true);
  const slot = validateDurableSlot(prepare, true, 5, last);
  validateCheckpointLineage(readStoredCheckpoint(prepare), slot, last);
  if (slot.intent || !last) throw new Error('WAL_SNAPSHOT_UNSETTLED');
  return { generation: last.generation, watermark: last.sequence, terminal: JSON.stringify(last) };
}

// The connection and SQL statements never leave this disposable fixture. The
// public control path seals explicit fixture commands; observation batches
// derive expectations independently of those statements.
export class GuardedFixture {
  readonly #db: DatabaseSync;
  readonly #directory: string | undefined;
  #combinedPath: string | undefined;
  #unhealthy = false;
  #closed = false;
  #durableGeneration: string | undefined;
  #resumedSession: string | undefined;
  #resumedSymbols: ReadonlySet<string> | undefined;
  #attempted = false;
  #settlement = false;
  #restartDisarmed = false;
  #inspectionOnly = false;
  #recoveryPermitSchema = false;
  #compactGaps = false;
  #combinedEvidence = false;
  #wal = false;
  #versionedAudit = false;
  #sampleStorage: (() => OwnedStorageSample) | undefined;
  #storageProfile: WalStorageProfile = disposableWalStorage;
  #checkpointSample:
    { frames: number; checkpointed: number; milliseconds: number; truncated: boolean } | undefined;
  #ownershipUs = 0;
  #schemaUs = 0;
  #issued: SettlementIdentity | undefined;
  #bootstrapping = false;
  readonly #gapLifecycle: boolean;
  readonly #statements = new Map<string, StatementSync>();
  readonly #prepare = (sql: string): StatementSync => {
    if (this.#closed) throw new Error('GUARDED_FIXTURE_CLOSED');
    const cached = this.#statements.get(sql);
    if (cached) return cached;
    if (this.#statements.size >= 64) throw new Error('GUARDED_STATEMENT_LIMIT');
    const statement = this.#db.prepare(sql);
    this.#statements.set(sql, statement);
    return statement;
  };
  readonly #read: ReadGuarded = (table, values, witness) =>
    readVerifiedRow(this.#db, table, values, witness, this.#prepare, this.#commitImage);
  readonly #commitImage: ImageCommitment = (table, image) =>
    this.#durableGeneration
      ? durableImageCommitment(this.evidenceVersion)(table, image)
      : hashImage(image);

  get evidenceVersion(): EvidenceVersion {
    return this.#combinedEvidence ? 5 : this.#compactGaps ? 4 : 3;
  }

  constructor(
    mode:
      | 'memory'
      | 'file'
      | 'gap-lifecycle-file'
      | {
          directory: string;
          settlement?: boolean;
          inspectionOnly?: boolean;
          compactGaps?: boolean;
          combinedEvidence?: boolean;
          wal?: boolean;
          walPressure?: boolean;
          addon: string;
          generation: string;
          owned: () => void;
          bootstrap?: (apply: (effects: readonly Effect[]) => void) => void;
        } = 'memory',
  ) {
    this.#gapLifecycle = mode === 'gap-lifecycle-file';
    let ownedPath: string | undefined;
    if (typeof mode === 'object') {
      assertWalRuntime();
      this.#settlement = mode.settlement === true;
      this.#combinedEvidence = this.#settlement && mode.combinedEvidence === true;
      this.#wal = this.#combinedEvidence && mode.wal === true;
      if (this.#wal && mode.walPressure) this.#storageProfile = disposableWalPressure;
      this.#compactGaps = this.#combinedEvidence || (this.#settlement && mode.compactGaps === true);
      this.#inspectionOnly = mode.inspectionOnly === true;
      if (this.#inspectionOnly && !this.#settlement) throw new Error('DURABLE_SCOPE_REJECTED');
      const namespace = this.#settlement
        ? /^td-w01-w03d[a-zA-Z0-9]{6,44}$/
        : /^td-w01-w03c[a-zA-Z0-9]{6,44}$/;
      if (!namespace.test(basename(mode.directory))) throw new Error('DURABLE_SCOPE_REJECTED');
      if (this.#inspectionOnly && !existsSync(join(mode.directory, qualificationDatabaseLeaf)))
        throw new Error('DURABLE_SCHEMA_REJECTED');
      const ownershipStarted = performance.now();
      ownedPath = acquireDisposableOwnership(mode.directory, mode.addon);
      this.#ownershipUs = Math.round((performance.now() - ownershipStarted) * 1000);
      mode.owned();
      const journalPath = join(mode.directory, qualificationDatabaseLeaf);
      if (this.#wal) assertDisposableWalPath(journalPath);
      else assertLegacySqlitePath(journalPath, true);
      if (this.#wal) {
        this.#sampleStorage = ownedStorageProbe(mode.addon);
        const storage = this.#sampleStorage();
        if (!this.#inspectionOnly) checkWalStorage(storage, 'transaction', this.#storageProfile);
      }
      this.#durableGeneration = mode.generation;
    }
    if (mode === 'file' || this.#gapLifecycle) {
      assertWalRuntime();
      this.#directory = mkdtempSync(join(realpathSync.native(tmpdir()), 'td-w03b-'));
    }
    const schemaStarted = performance.now();
    const ownedSchema = () =>
      this.#combinedEvidence
        ? combinedSettlementSchema
        : this.#settlement
          ? settlementSchema
          : durableSchema;
    const ownedVersion = this.#settlement ? settlementSchemaVersion : durableSchemaVersion;
    try {
      const db = new DatabaseSync(
        ownedPath ?? (this.#directory ? join(this.#directory, 'guarded-fixture.db') : ':memory:'),
        { allowExtension: false, enableForeignKeyConstraints: true },
      );
      this.#db = db;
      try {
        let fresh = false;
        if (ownedPath) {
          const storedVersion = db.prepare('PRAGMA user_version').get()?.user_version;
          this.#versionedAudit = this.#wal && storedVersion === versionedWalAuditSchema;
          const journal = this.#wal ? 'wal' : 'delete';
          const version = logicalSchemaVersion(storedVersion, journal);
          if (this.#wal) {
            if (version === 0 && !this.#inspectionOnly && statSync(ownedPath).size === 0)
              db.exec('PRAGMA page_size=4096; PRAGMA journal_mode=WAL');
            db.exec(
              'PRAGMA synchronous=FULL; PRAGMA wal_autocheckpoint=0; PRAGMA cache_spill=OFF; PRAGMA temp_store=MEMORY; PRAGMA busy_timeout=0',
            );
            if (
              db.prepare('PRAGMA journal_mode').get()?.journal_mode !== 'wal' ||
              db.prepare('PRAGMA synchronous').get()?.synchronous !== 2 ||
              db.prepare('PRAGMA page_size').get()?.page_size !== 4096 ||
              db.prepare('PRAGMA cache_spill').get()?.cache_spill !== 0 ||
              db.prepare('PRAGMA temp_store').get()?.temp_store !== 2
            )
              throw new Error('DURABLE_WAL_SETTINGS_REJECTED');
          }
          if (this.#inspectionOnly && version === 8) this.#combinedEvidence = true;
          if (this.#inspectionOnly && (version === compactGapSchemaVersion || version === 8))
            this.#compactGaps = true;
          this.#recoveryPermitSchema =
            this.#compactGaps || (this.#inspectionOnly && version === recoverySchemaVersion);
          if (version === 0) {
            if (typeof mode !== 'object' || this.#inspectionOnly)
              throw new Error('DURABLE_SCOPE_REJECTED');
            installGuardedSchema(
              db,
              ownedSchema(),
              join(mode.directory, qualificationDatabaseLeaf),
              this.#wal ? 'wal' : 'delete',
            );
            if (this.#compactGaps) installCompactGapSchema(db, this.#combinedEvidence ? 8 : 7);
            if (this.#wal) db.exec(walMaintenanceSchema);
            fresh = true;
          } else {
            db.exec(
              'PRAGMA synchronous=FULL; PRAGMA trusted_schema=OFF; PRAGMA recursive_triggers=ON; PRAGMA foreign_keys=ON',
            );
            db.enableDefensive(true);
            const template = new DatabaseSync(':memory:');
            try {
              installGuardedSchema(template, ownedSchema());
              if (this.#compactGaps)
                installCompactGapSchema(template, this.#combinedEvidence ? 8 : 7);
              else if (this.#recoveryPermitSchema) installRecoveryPermitSchema(template);
              if (this.#wal) template.exec(walMaintenanceSchema);
              if (
                !matchesPersistenceProfile(
                  db,
                  template,
                  journal,
                  this.#compactGaps
                    ? this.#combinedEvidence
                      ? 8
                      : compactGapSchemaVersion
                    : this.#recoveryPermitSchema
                      ? recoverySchemaVersion
                      : ownedVersion,
                ) ||
                db.prepare("SELECT quick_check='ok' AS ok FROM pragma_quick_check LIMIT 1").get()
                  ?.ok !== 1 ||
                db.prepare('SELECT NOT EXISTS(SELECT 1 FROM pragma_foreign_key_check) AS ok').get()
                  ?.ok !== 1
              )
                throw new Error('DURABLE_SCHEMA_REJECTED');
            } finally {
              template.close();
            }
          }
        } else {
          installGuardedSchema(db);
          if (this.#gapLifecycle) installGapLifecycleSchema(db);
        }
        if (this.#inspectionOnly) db.exec('PRAGMA query_only=ON');
        if (this.#combinedEvidence && ownedPath) {
          this.#combinedPath = ownedPath;
          const size = db.prepare('PRAGMA page_size').get()?.page_size;
          if (typeof size !== 'number' || !Number.isSafeInteger(size) || size <= 0)
            throw new Error('DURABLE_PAGE_RESERVE_REJECTED');
          const limit = Math.floor(
            (this.#wal ? this.#storageProfile.mainBytes : 128 * 1024 * 1024) / size,
          );
          if (db.prepare('PRAGMA max_page_count=' + String(limit)).get()?.max_page_count !== limit)
            throw new Error('DURABLE_PAGE_RESERVE_REJECTED');
        }
        protectGuardedSchema(db);
        if (fresh && typeof mode === 'object' && mode.bootstrap) {
          this.#bootstrapping = true;
          try {
            mode.bootstrap((effects) => {
              this.#transact(() => ({ effects, outcomes: [] }));
            });
          } finally {
            this.#bootstrapping = false;
          }
          this.#boundary(() => {
            db.exec('DELETE FROM guard_journal; DELETE FROM guard_context');
          });
        }
        if (this.#inspectionOnly) {
          this.#schemaUs = Math.round((performance.now() - schemaStarted) * 1000);
          this.#restartDisarmed = true;
        } else if (ownedPath) {
          this.#inspectSlot();
          this.#restartDisarmed = this.#settlement && !fresh;
        }
      } catch (error) {
        db.close();
        throw error;
      }
    } catch (error) {
      this.#removeFixture();
      throw error;
    }
  }

  read(table: GuardedTable, key: Image, witness?: Witness): Image | null {
    return this.#read(table, key, witness);
  }

  close(): void {
    this.#db.close();
    this.#closed = true;
    this.#statements.clear();
    this.#removeFixture();
  }

  #removeFixture() {
    if (!this.#directory) return;
    rmSync(join(this.#directory, 'guarded-fixture.db'), { force: true });
    rmdirSync(this.#directory);
  }

  applyControls(effects: readonly Effect[]) {
    if (this.#durableGeneration) throw new Error('DURABLE_CONTROL_REJECTED');
    return this.#transact(() => ({ effects, outcomes: [] }));
  }

  rebaselineGap(symbol: string, kind: 'quote' | 'trade', at: string, estimatedStart: string) {
    if (!this.#gapLifecycle) throw new Error('GAP_LIFECYCLE_SCOPE_REJECTED');
    return this.#transact(
      () => {
        const prior = this.#read('gaps', [symbol, kind], 'active-gap');
        if (!prior) throw new Error('GAP_LIFECYCLE_PREIMAGE_REJECTED');
        return {
          effects: [
            {
              table: 'gaps',
              operation: 'UPDATE',
              input: null,
              before: prior,
              after: interruptedGap(prior, at, estimatedStart),
            },
          ],
          outcomes: [],
        };
      },
      undefined,
      'rebaseline',
    );
  }

  applyObservations(
    inputs: readonly unknown[],
    condition?: Readonly<{ symbol: string; threshold: string }>,
  ) {
    if (this.#durableGeneration) throw new Error('DURABLE_CONTROL_REJECTED');
    return this.#transact(
      () => planObservations(inputs, this.#read, condition, () => randomUUID()),
      undefined,
      this.#gapLifecycle ? 'eligibility' : undefined,
    );
  }

  inspectSlot(): DurablePhase | null {
    if (!this.#durableGeneration) throw new Error('DURABLE_SCOPE_REJECTED');
    return this.#inspectSlot().intent?.phase ?? null;
  }

  get restartDisarmed() {
    return this.#restartDisarmed;
  }

  #inspectSlot() {
    return validateDurableSlot(
      this.#prepare,
      this.#settlement,
      this.evidenceVersion,
      this.#settlement ? this.#readLast() : undefined,
    );
  }

  #receiptBody() {
    return readStoredReceipt(this.#prepare);
  }

  #readLast() {
    return readStoredSettlement(
      this.#prepare,
      this.#read,
      this.#inspectionOnly || this.#combinedEvidence,
      this.#recoveryPermitSchema,
    );
  }

  get recoverySchema() {
    return this.#combinedEvidence
      ? (8 as const)
      : this.#compactGaps
        ? (7 as const)
        : this.#recoveryPermitSchema
          ? (6 as const)
          : (5 as const);
  }

  #validatedReceipt(slot = this.#inspectSlot()) {
    if (slot.intent?.phase !== 'EFFECTS' || !slot.plan) throw new Error('DURABLE_RECEIPT_REJECTED');
    const stored = readReceipt(this.#receiptBody());
    const expected = buildReceipt(
      slot.intent,
      slot.coveredEpoch,
      slot.input,
      slot.rebuilt.outcomes,
      slot.rebuilt.effects,
      this.evidenceVersion,
    );
    if (encodeReceipt(stored) !== encodeReceipt(expected))
      throw new Error('DURABLE_RECEIPT_REJECTED');
    validateTerminalRows(
      slot.rebuilt.effects,
      slot.plan.witnesses,
      this.#read,
      this.evidenceVersion,
    );
    return stored;
  }

  inspectRecovery() {
    if (!this.#inspectionOnly) throw new Error('DURABLE_SCOPE_REJECTED');
    const started = performance.now();
    let receiptUs = 0;
    let inspection: RecoveryInspection;
    let checkpoint:
      | Pick<RebaselineCheckpoint, 'operation' | 'session' | 'cursor' | 'complete' | 'scope'>
      | undefined;
    try {
      const slot = this.#inspectSlot();
      const last = this.#readLast();
      const baseline = this.#combinedEvidence ? this.#readCheckpoint() : undefined;
      validateCheckpointLineage(baseline, slot, last);
      if (baseline) {
        const { operation, session, cursor, complete, scope } = baseline;
        checkpoint = { operation, session, cursor, complete, scope };
      }
      inspection = {
        status: 'AVAILABLE',
        generation: typeof slot.generation === 'string' ? slot.generation : null,
        watermark: slot.watermark,
        last: last ? JSON.stringify(last) : null,
        unresolved: null,
      };
      if (slot.intent) {
        const { generation, sequence, digest, count, bytes, binding, phase } = slot.intent;
        const batch = { generation, sequence, digest, count, bytes, binding, phase };
        inspection.unresolved = { outcome: 'AMBIGUOUS', batch };
        if (phase === 'RESERVED') {
          validateTerminalRows([], slot.plan.witnesses, this.#read, this.evidenceVersion);
          const groups = JSON.parse(slot.intent.lossGroups) as { groups: unknown[] };
          inspection.unresolved = {
            outcome: 'NOT_COMMITTED',
            batch,
            lossGroups: groups.groups.length,
            lossDigest: digestEvidence(slot.intent.lossGroups),
          };
        } else if (phase === 'EFFECTS') {
          const receiptStarted = performance.now();
          try {
            const receipt = this.#validatedReceipt(slot);
            inspection.unresolved = {
              outcome: 'COMMITTED',
              batch,
              receipt: receiptIdentity(receipt).receipt,
            };
          } finally {
            receiptUs = Math.round((performance.now() - receiptStarted) * 1000);
          }
        }
      }
    } catch {
      inspection = this.#ambiguousRecovery();
    }
    return {
      inspection,
      checkpoint,
      ownershipUs: this.#ownershipUs,
      schemaUs: this.#schemaUs,
      inspectUs: Math.round((performance.now() - started) * 1000),
      receiptUs,
      statements: this.#statements.size,
    };
  }

  #ambiguousRecovery(): RecoveryInspection {
    try {
      const last = this.#readLast();
      const state = this.#prepare(
        `SELECT CASE WHEN length(CAST(generation AS BLOB))=36 THEN generation END AS generation,
        version,watermark FROM durable_generation WHERE slot=1`,
      ).get();
      const raw = this.#prepare(
        `SELECT sequence,count,bytes,
        CASE WHEN length(CAST(generation AS BLOB))=36 THEN generation END AS generation,
        CASE WHEN length(CAST(digest AS BLOB))=64 THEN digest END AS digest,
        CASE WHEN length(CAST(binding AS BLOB))=64 THEN binding END AS binding,
        CASE WHEN length(CAST(phase AS BLOB))<=9 THEN phase END AS phase
        FROM durable_intent WHERE slot=1`,
      ).get();
      const batch = recoveryBatchIdentity.parse(raw);
      if (
        state?.version !== 1 ||
        state.generation !== batch.generation ||
        typeof state.watermark !== 'number' ||
        !Number.isSafeInteger(state.watermark) ||
        state.watermark < 0 ||
        batch.sequence !== state.watermark + 1 ||
        (last
          ? last.generation !== batch.generation || last.sequence !== state.watermark
          : state.watermark !== 0)
      )
        return { status: 'UNAVAILABLE' };
      return {
        status: 'AVAILABLE',
        generation: batch.generation,
        watermark: state.watermark,
        last: last ? JSON.stringify(last) : null,
        unresolved: { outcome: 'AMBIGUOUS', batch },
      };
    } catch {
      return { status: 'UNAVAILABLE' };
    }
  }

  issueReceipt(
    request: Pick<BatchIdentity, 'generation' | 'sequence' | 'digest' | 'count' | 'bytes'>,
  ) {
    if (!this.#settlement || this.#restartDisarmed || this.#unhealthy)
      throw new Error('DURABLE_RECEIPT_REJECTED');
    const receipt = this.#validatedReceipt();
    const identity = receiptIdentity(receipt);
    if (!matchesSettlement(identity, { ...request, receipt: identity.receipt }))
      throw new Error('DURABLE_RECEIPT_REJECTED');
    this.#issued = identity;
    return receipt;
  }

  settle(request: SettlementIdentity, barrier: (phase: string) => void) {
    if (
      !this.#settlement ||
      this.#restartDisarmed ||
      this.#unhealthy ||
      request.generation !== this.#durableGeneration
    )
      throw new Error('DURABLE_SETTLEMENT_REJECTED');
    const last = this.#readLast();
    if (last && last.v !== 3 && matchesSettlement(last, request)) return last;
    if (!this.#issued || !matchesSettlement(this.#issued, request))
      throw new Error('DURABLE_SETTLEMENT_REJECTED');
    barrier('BEFORE_SETTLEMENT');
    const result = this.#boundary(() => {
      const receipt = this.#validatedReceipt();
      if (!matchesSettlement(receiptIdentity(receipt), request))
        throw new Error('DURABLE_SETTLEMENT_REJECTED');
      const terminal = lastSettlement(receipt);
      this.#retireCommitted(receipt, JSON.stringify(terminal));
      barrier('IN_SETTLEMENT');
      return terminal;
    });
    this.#attempted = false;
    this.#issued = undefined;
    barrier('SETTLED');
    return result;
  }

  #retireCommitted(receipt: DurableReceipt, body: string) {
    this.#prepare(
      'INSERT INTO durable_last VALUES(1,?,?,?) ON CONFLICT(slot) DO UPDATE SET sequence=excluded.sequence,binding=excluded.binding,body=excluded.body',
    ).run(receipt.sequence, receipt.binding, body);
    if (
      this.#prepare(
        'UPDATE durable_generation SET watermark=? WHERE slot=1 AND watermark=? AND generation=?',
      ).run(receipt.sequence, receipt.sequence - 1, receipt.generation).changes !== 1
    )
      throw new Error('DURABLE_SETTLEMENT_REJECTED');
    this.#db.exec(
      'DELETE FROM durable_receipt; DELETE FROM guard_journal; DELETE FROM guard_context; DELETE FROM durable_input; DELETE FROM durable_intent',
    );
  }

  recoverAction(
    action: RecoveryAction,
    barrier: (phase: string) => void,
  ): Pick<RecoveryConfirmation, 'result' | 'terminal'> {
    if (!this.#inspectionOnly || this.#unhealthy) throw new Error('DURABLE_SCOPE_REJECTED');
    const refusal = { result: 'REFUSED', terminal: null } as const;
    if (action.kind === 'RECONCILE' || action.kind === 'RECONCILE_LOSS')
      return this.#reconcileRecovery(action);
    if (action.kind === 'SETTLE_KNOWN_LOSS') return this.#recoverKnownLoss(action, barrier);

    // Only a hard-coded connection pragma runs with the authorizer suspended.
    // Durable writes below still use the guarded authorizer and v5 triggers.
    this.#recoveryQueryOnly(false);
    try {
      barrier('BEFORE_RECOVERY');
      const outcome = this.#boundary(() => {
        let receipt: DurableReceipt;
        try {
          const slot = this.#inspectSlot();
          if (slot.watermark === action.sequence) return this.#reconcileRecovery(action);
          if (slot.watermark !== action.watermark || slot.intent?.batch !== action.batch)
            return refusal;
          receipt = this.#validatedReceipt(slot);
          if (
            !matchesRecoveryOriginal(
              { ...receiptIdentity(receipt), binding: receipt.binding },
              action,
            )
          )
            return refusal;
        } catch {
          return refusal;
        }
        const terminal = committedTerminal(receipt, action.authorization);
        this.#retireCommitted(receipt, terminal);
        barrier('IN_COMMITTED_RECOVERY');
        return { result: 'COMMITTED_RECOVERY', terminal } as const;
      });
      if (outcome.result === 'COMMITTED_RECOVERY') barrier('COMMITTED_RECOVERY');
      return outcome;
    } finally {
      this.#recoveryQueryOnly(true);
    }
  }

  #reconcileRecovery(action: RecoveryAction): Pick<RecoveryConfirmation, 'result' | 'terminal'> {
    const refusal = { result: 'REFUSED', terminal: null } as const;
    try {
      const slot = this.#inspectSlot();
      const last = this.#readLast();
      if (!last || slot.watermark !== action.sequence || !matchesRetainedAction(last, action))
        return refusal;
      return { result: 'PREVIOUSLY_SETTLED', terminal: JSON.stringify(last) };
    } catch {
      return refusal;
    }
  }

  #knownLossInput(
    action: Extract<RecoveryAction, { kind: 'SETTLE_KNOWN_LOSS' }>,
  ):
    | Pick<RecoveryConfirmation, 'result' | 'terminal'>
    | { groups: RecoveryLossGroup[]; epoch: number } {
    try {
      const slot = this.#inspectSlot();
      if (slot.watermark === action.sequence) return this.#reconcileRecovery(action);
      if (
        slot.watermark !== action.watermark ||
        !slot.plan ||
        slot.intent.phase !== 'RESERVED' ||
        slot.intent.batch !== action.batch ||
        !matchesRecoveryBatch(slot.intent, action) ||
        digestEvidence(slot.intent.lossGroups) !== action.groupSeal
      )
        return { result: 'REFUSED', terminal: null } as const;
      validateTerminalRows([], slot.plan.witnesses, this.#read, this.evidenceVersion);
      const { groups } = JSON.parse(slot.intent.lossGroups) as { groups: RecoveryLossGroup[] };
      return { groups, epoch: slot.coveredEpoch + 1 };
    } catch {
      return { result: 'REFUSED', terminal: null } as const;
    }
  }

  #recoverKnownLoss(
    action: Extract<RecoveryAction, { kind: 'SETTLE_KNOWN_LOSS' }>,
    barrier: (phase: string) => void,
  ): Pick<RecoveryConfirmation, 'result' | 'terminal'> {
    this.#recoveryQueryOnly(false);
    try {
      barrier('BEFORE_RECOVERY');
      const result = this.#boundary(() => {
        // Only the already-accounted original groups survive revalidation.
        const input = this.#knownLossInput(action);
        if ('result' in input) return input;
        if (!this.#recoveryPermitSchema) {
          this.#db.setAuthorizer(null);
          try {
            installRecoveryPermitSchema(this.#db);
          } finally {
            protectGuardedSchema(this.#db);
          }
        }
        const streamed = executeKnownLossStreaming(
          action,
          input.groups,
          this.#prepare,
          this.#read,
          (image) => sqlArray(this.#prepare, image),
          (effect, key) => {
            this.#execute(effect, key);
          },
          barrier,
          this.#commitImage,
        );
        const terminal = knownLossTerminal({
          v: 3,
          outcome: 'KNOWN_LOSS_RECOVERY',
          generation: action.generation,
          sequence: action.sequence,
          digest: action.digest,
          count: action.count,
          bytes: action.bytes,
          binding: action.binding,
          batch: action.batch,
          authorization: action.authorization,
          at: action.at,
          groups: input.groups.length,
          groupSeal: action.groupSeal,
          effects: streamed.effects,
          effect: streamed.effect,
          firstLoss: streamed.firstLoss,
          lossSeal: streamed.lossSeal,
          epoch: input.epoch,
          externalLossUnknown: true,
        });
        const last = readRetainedSettlement(terminal, true);
        if (last.v !== 3) throw new Error('RECOVERY_TERMINAL_REJECTED');
        verifyKnownLossRows(last, this.#read);
        this.#prepare(
          'INSERT INTO durable_last VALUES(1,?,?,?) ON CONFLICT(slot) DO UPDATE SET sequence=excluded.sequence,binding=excluded.binding,body=excluded.body',
        ).run(action.sequence, action.binding, terminal);
        if (
          this.#prepare(
            `UPDATE durable_generation SET watermark=?,covered_epoch=covered_epoch+1
          WHERE slot=1 AND generation=? AND watermark=?`,
          ).run(action.sequence, action.generation, action.watermark).changes !== 1
        )
          throw new Error('RECOVERY_WATERMARK_REJECTED');
        this.#db.exec(
          'DELETE FROM durable_input; DELETE FROM durable_intent; DELETE FROM guard_journal; DELETE FROM guard_context',
        );
        barrier('IN_KNOWN_LOSS_SETTLEMENT');
        return { result: 'KNOWN_LOSS_RECOVERY', terminal } as const;
      });
      if (result.result === 'KNOWN_LOSS_RECOVERY') {
        this.#recoveryPermitSchema = true;
        barrier('KNOWN_LOSS_COMMITTED');
      }
      return result;
    } finally {
      this.#recoveryQueryOnly(true);
    }
  }

  #recoveryQueryOnly(on: boolean) {
    this.#db.setAuthorizer(null);
    try {
      this.#db.exec(on ? 'PRAGMA query_only=ON' : 'PRAGMA query_only=OFF');
    } finally {
      protectGuardedSchema(this.#db);
    }
  }

  executeDurable(
    identity: BatchIdentity,
    input: readonly unknown[],
    barrier: (phase: string) => void,
    condition?: Readonly<{ symbol: string; threshold: string }>,
  ) {
    if (
      this.#closed ||
      this.#unhealthy ||
      this.#attempted ||
      this.#restartDisarmed ||
      identity.generation !== this.#durableGeneration ||
      this.inspectSlot()
    )
      throw new Error('DURABLE_EXECUTION_REJECTED');
    this.#attempted = true;
    const storageWarning = this.#checkWalBudget('batch');
    const start = performance.now();
    const data = canonicalDurableInput(identity, input, this.#settlement);
    const canonical = decodeReservationInput(identity, data);
    if (
      this.#resumedSession &&
      canonical.some(
        (item) =>
          item.sessionId !== this.#resumedSession || !this.#resumedSymbols?.has(item.symbol),
      )
    )
      throw new Error('DURABLE_SESSION_REJECTED');
    const groupingStarted = performance.now();
    const lossGroups = durableLossGroups(canonical);
    const lossGroupingMs = performance.now() - groupingStarted;
    const events = new Map<number, string>();
    const witnesses = new Map<string, readonly unknown[]>();
    const policy =
      condition && Object.freeze({ symbol: condition.symbol, threshold: condition.threshold });
    let witnessBytes = 0;
    let witnessConstructionMs = 0;
    const batch = randomUUID();
    const witnessRead: ReadGuarded = (table, key, witness = 'key') => {
      const image = this.#read(table, key, witness);
      const witnessStarted = performance.now();
      const token = JSON.stringify([table, witness, key]);
      if (!witnesses.has(token)) {
        const disclosed =
          table === 'gaps' && this.#compactGaps && image
            ? discloseGap(image)
            : table === 'observations' && this.#combinedEvidence && image
              ? disclosePriorObservation(image, validateObservationImage(image))
              : discloseWitness(table, image);
        const commitment = image && this.#commitImage(table, image);
        const entry = [table, witness, key, commitment, disclosed] as const;
        const entryBytes = Buffer.byteLength(JSON.stringify(entry));
        witnessBytes += entryBytes + 1;
        if (
          entryBytes > maxWitnessEntryBytes ||
          witnessBytes > planEvidenceLimit(this.evidenceVersion) ||
          witnesses.size >= maxReservationWitnesses
        )
          throw new Error('DURABLE_WITNESS_LIMIT');
        witnesses.set(token, entry);
      }
      witnessConstructionMs += performance.now() - witnessStarted;
      return image;
    };
    const derive = () => {
      witnesses.clear();
      witnessBytes = 1;
      return planObservations(canonical, witnessRead, policy, (ordinal) => {
        const id = events.get(ordinal) ?? randomUUID();
        events.set(ordinal, id);
        return id;
      });
    };
    const compact = (value: DurablePlan) =>
      compactDurablePlan(
        value,
        [...events],
        [...witnesses.values()],
        policy ?? null,
        this.evidenceVersion,
      );
    barrier('BEFORE_RESERVATION');
    const {
      plan,
      encodedPlan,
      reservationValidationMs,
      lossValidationMs,
      witnessValidationMs,
      combinedEvidenceBytes,
    } = this.#boundary(() => {
      const current = this.#inspectSlot();
      if (
        current.intent ||
        identity.sequence !== current.watermark + 1 ||
        (current.generation && current.generation !== identity.generation)
      )
        throw new Error('DURABLE_PINNED');
      if (!current.generation)
        this.#prepare('INSERT INTO durable_generation VALUES(1,1,?,0,0)').run(identity.generation);
      const candidate = derive();
      const sealed = sealPlan(
        batch,
        candidate.effects,
        candidate.outcomes,
        this.#commitImage,
        this.#compactGaps,
        this.#combinedEvidence ? combinedWorkingImageBytes : undefined,
      );
      const encodedPlan = compact(sealed);
      const validation = reserveDurable(
        this.#prepare,
        identity,
        data,
        sealed,
        encodedPlan,
        lossGroups,
        this.evidenceVersion,
      );
      barrier('IN_RESERVATION');
      return {
        plan: { batch: sealed.batch, seal: sealed.seal },
        encodedPlan,
        combinedEvidenceBytes: Buffer.byteLength(encodedPlan) + Buffer.byteLength(lossGroups),
        ...validation,
      };
    });
    const reserved = performance.now();
    barrier('RESERVED');
    this.#boundary(() => {
      this.#requireSlot(identity, plan, 'RESERVED', encodedPlan);
      if (
        this.#prepare(
          "UPDATE durable_intent SET phase='EXECUTING' WHERE slot=1 AND phase='RESERVED' AND batch=? AND seal=?",
        ).run(plan.batch, plan.seal).changes !== 1
      )
        throw new Error('DURABLE_FENCE_REJECTED');
      barrier('IN_FENCE');
    });
    const fenced = performance.now();
    barrier('EXECUTING');
    const result = this.#transact(derive, {
      identity,
      plan,
      compact,
      barrier,
    });
    barrier('EFFECTS');
    return {
      ...result.metrics,
      reservationMs: reserved - start,
      reservationValidationMs,
      lossGroupingMs,
      lossValidationMs,
      witnessConstructionMs,
      witnessValidationMs,
      witnessBytes,
      combinedEvidenceBytes,
      lossGroupBytes: Buffer.byteLength(lossGroups),
      fenceMs: fenced - reserved,
      totalProtocolMs: performance.now() - start,
      statementCount: this.#statements.size,
      ...(this.#sampleStorage
        ? {
            walStorage: Object.fromEntries(
              Object.entries(this.#sampleStorage()).map(([name, bytes]) => [name, Number(bytes)]),
            ),
            checkpoint: this.#checkpointSample,
            storageWarning,
          }
        : {}),
    };
  }

  #requireSlot(
    identity: BatchIdentity,
    plan: Pick<DurablePlan, 'batch' | 'seal'>,
    phase: DurablePhase,
    compact: string,
  ) {
    const { intent } = inspectDurable(this.#prepare, this.#settlement, this.evidenceVersion);
    if (
      intent?.phase !== phase ||
      intent.generation !== identity.generation ||
      intent.sequence !== identity.sequence ||
      intent.digest !== identity.digest ||
      intent.count !== identity.count ||
      intent.bytes !== identity.bytes ||
      intent.batch !== plan.batch ||
      intent.seal !== plan.seal ||
      intent.plan !== compact
    )
      throw new Error('DURABLE_SLOT_REJECTED');
  }

  #boundary<T>(action: () => T): T {
    const db = this.#db;
    this.#assertCombinedPhysicalReserve();
    db.exec('BEGIN IMMEDIATE');
    try {
      const result = action();
      db.exec('COMMIT');
      return result;
    } catch {
      this.#unhealthy = true;
      if (db.isTransaction) db.exec('ROLLBACK');
      throw new Error('DURABLE_BOUNDARY_REJECTED');
    }
  }

  #assertCombinedPhysicalReserve(maintenance = false) {
    if (this.#sampleStorage) {
      this.#checkWalBudget(maintenance ? 'maintenance' : 'transaction');
      return;
    }
    if (!this.#combinedPath) return;
    const volume = statfsSync(this.#combinedPath, { bigint: true });
    if (volume.bavail * volume.bsize < 256n * 1024n * 1024n)
      throw new Error('DURABLE_PAGE_RESERVE_REJECTED');
  }

  #checkWalBudget(phase: 'batch' | 'transaction' | 'maintenance') {
    if (!this.#sampleStorage) return;
    let storage = this.#sampleStorage();
    if (storage.wal >= BigInt(this.#storageProfile.checkpointBytes)) {
      const started = performance.now();
      this.#db.setAuthorizer(null);
      try {
        const progress = this.#db.prepare('PRAGMA wal_checkpoint(PASSIVE)').get();
        const truncated =
          progress?.log === progress?.checkpointed &&
          progress?.busy === 0 &&
          this.#db.prepare('PRAGMA wal_checkpoint(TRUNCATE)').get()?.busy === 0;
        this.#checkpointSample = {
          frames: Number(progress?.log),
          checkpointed: Number(progress?.checkpointed),
          milliseconds: performance.now() - started,
          truncated,
        };
      } finally {
        protectGuardedSchema(this.#db);
      }
      storage = this.#sampleStorage();
    }
    const admission = checkWalStorage(storage, phase, this.#storageProfile);
    return admission.warning;
  }

  #readCheckpoint(): RebaselineCheckpoint | undefined {
    return readStoredCheckpoint(this.#prepare);
  }

  rebaseline(input: RebaselineRequest, barrier: (phase: string) => void): boolean {
    if (
      !this.#combinedEvidence ||
      !this.#inspectionOnly ||
      !this.#restartDisarmed ||
      this.#unhealthy ||
      input.session === input.prior
    )
      return false;
    const slot = this.#inspectSlot();
    const last = this.#readLast();
    if (
      slot.intent ||
      slot.watermark !== input.watermark ||
      slot.watermark >= Number.MAX_SAFE_INTEGER ||
      (slot.generation !== undefined && slot.generation !== input.generation) ||
      (last?.seal ?? null) !== input.terminal
    )
      return false;
    this.#statements.clear();
    this.#recoveryQueryOnly(false);
    let activated = false;
    let checkpointValue: RebaselineCheckpoint;
    try {
      checkpointValue = this.#boundary(() => {
        const stored = this.#readCheckpoint();
        const identity = rebaselineRequestIdentity(input);
        if (stored) {
          const previous = stored;
          if (previous.operation === input.operation) {
            if (
              (previous.complete && previous.activation !== null) ||
              Object.entries(identity).some(
                ([key, value]) => Reflect.get(previous, key) !== value,
              ) ||
              verifyBaseline(this.#read, input, previous) !== previous.plan
            )
              throw new Error('REBASELINE_CHECKPOINT_REJECTED');
            return previous;
          }
          if (
            !previous.complete ||
            compareUtcTimestamps(input.at, previous.at) <= 0 ||
            input.prior !== previous.session
          )
            throw new Error('REBASELINE_CHECKPOINT_REJECTED');
        }
        const active = this.#read('sessions', [], 'active-session');
        if ((active?.[0] ?? null) !== input.prior) throw new Error('REBASELINE_SESSION_REJECTED');
        const started = active?.[1];
        const max = this.#prepare('SELECT coalesce(max(id),0) AS id FROM gaps').get()?.id;
        if (
          typeof max !== 'number' ||
          !Number.isSafeInteger(max) ||
          max < 0 ||
          max > Number.MAX_SAFE_INTEGER - 60
        )
          throw new Error('REBASELINE_GAP_ID_REJECTED');
        const draft: RebaselineCheckpoint = {
          v: 1,
          ...identity,
          initiator: input.epoch,
          authorization: input.authorization,
          started:
            typeof started === 'string' && compareUtcTimestamps(started, input.at) < 0
              ? started
              : input.at,
          plan: '0'.repeat(64),
          progress: emptyBaselineProgress,
          firstGap: max + 1,
          cursor: 0,
          complete: false,
          activation: null,
        };
        const initial = { ...draft, plan: verifyBaseline(this.#read, input, draft) };
        this.#prepare(
          'INSERT INTO rebaseline_checkpoint VALUES(1,?) ON CONFLICT(slot) DO UPDATE SET body=excluded.body',
        ).run(encodeCheckpoint(initial));
        barrier('IN_REBASELINE_CHECKPOINT');
        return initial;
      });
      barrier('REBASELINE_CHECKPOINT');
      const advance = (next: RebaselineCheckpoint, derive: () => readonly Effect[]) => {
        const prior = encodeCheckpoint(checkpointValue);
        this.#transact(
          () => ({ effects: changedBaselineTargets(derive()), outcomes: [] }),
          undefined,
          'rebaseline',
          {
            operation: input.operation,
            afterEffects: () => {
              if (
                this.#prepare(
                  'UPDATE rebaseline_checkpoint SET body=? WHERE slot=1 AND body=?',
                ).run(encodeCheckpoint(next), prior).changes !== 1
              )
                throw new Error('REBASELINE_PROGRESS_REJECTED');
              if (next.complete && verifyBaseline(this.#read, input, next) !== next.plan)
                throw new Error('REBASELINE_PROGRESS_REJECTED');
              barrier(next.complete ? 'IN_REBASELINE_COMPLETION' : 'IN_REBASELINE_CHUNK');
              if (!next.complete && next.cursor > 1) barrier('IN_REBASELINE_NEXT_CHUNK');
            },
          },
        );
        checkpointValue = next;
      };
      while (checkpointValue.cursor < input.symbols.length) {
        const cursor = checkpointValue.cursor;
        const symbol = input.symbols[cursor];
        if (!symbol) throw new Error('REBASELINE_PROGRESS_REJECTED');
        const targets = symbolBaseline(this.#read, checkpointValue, cursor, symbol);
        advance(
          {
            ...checkpointValue,
            cursor: cursor + 1,
            progress: baselineProgress(checkpointValue.progress, targets),
          },
          () => targets,
        );
        barrier('REBASELINE_CHUNK');
      }
      if (!checkpointValue.complete)
        advance({ ...checkpointValue, complete: true }, () => sessionBaseline(this.#read, input));
      barrier('REBASELINE_COMPLETE');
      this.#boundary(() => {
        if (
          this.#prepare('UPDATE rebaseline_checkpoint SET body=? WHERE slot=1 AND body=?').run(
            encodeCheckpoint({
              ...checkpointValue,
              activation: hashImage([
                'W04C/rebaseline-activation/v1',
                input.launch,
                input.pid,
                input.epoch,
                input.authorization,
                input.operation,
                input.session,
                input.generation,
                input.watermark,
              ]),
            }),
            encodeCheckpoint(checkpointValue),
          ).changes !== 1
        )
          throw new Error('REBASELINE_ACTIVATION_REJECTED');
      });
      barrier('REBASELINE_ACTIVATED');
      this.#durableGeneration = input.generation;
      this.#resumedSession = input.session;
      this.#resumedSymbols = new Set(input.symbols);
      this.#restartDisarmed = false;
      this.#statements.clear();
      activated = true;
      return true;
    } finally {
      if (!activated) this.#recoveryQueryOnly(true);
    }
  }

  hasWalRetentionWork(cutoff: string) {
    // Do not add the maintenance query shapes to the guarded settlement
    // statement registry, which is cleared at the maintenance boundary.
    return this.#wal && hasWalRetentionCandidates(this.#db.prepare.bind(this.#db), cutoff);
  }

  canMaintainWal() {
    if (!this.#wal || this.#restartDisarmed || this.#inspectSlot().intent) return false;
    const last = this.#readLast();
    return last !== undefined && last.v !== 3;
  }

  maintainWal(cutoff: string, barrier: (phase: string) => void) {
    if (!this.canMaintainWal()) throw new Error('WAL_MAINTENANCE_REJECTED');
    this.#statements.clear();
    let plan: ReturnType<typeof planWalMaintenance> | undefined;
    try {
      const result = this.#transact(
        () => {
          plan = planWalMaintenance(this.#prepare, this.#read, cutoff, this.#versionedAudit);
          return { effects: plan.effects, outcomes: [] };
        },
        undefined,
        undefined,
        undefined,
        () => {
          if (!plan) throw new Error('WAL_MAINTENANCE_REJECTED');
          this.#prepare('INSERT OR REPLACE INTO wal_maintenance VALUES(1,?,?,?,?,?,?)').run(
            ...plan.progress,
          );
          if (!this.#versionedAudit) {
            this.#db.setAuthorizer(null);
            try {
              this.#db.exec('PRAGMA user_version=9');
            } finally {
              protectGuardedSchema(this.#db);
            }
          }
          barrier('IN_WAL_MAINTENANCE');
        },
      );
      this.#versionedAudit = true;
      return result;
    } finally {
      this.#statements.clear();
    }
  }

  #transact(
    derive: () => { effects: readonly Effect[]; outcomes: readonly InputOutcome[] },
    durable?: {
      identity: BatchIdentity;
      plan: Pick<DurablePlan, 'batch' | 'seal'>;
      compact: (plan: DurablePlan) => string;
      barrier: (phase: string) => void;
    },
    gapPurpose?: 'rebaseline' | 'eligibility',
    rebaseline?: { operation: string; afterEffects: () => void },
    maintenance?: () => void,
  ) {
    const db = this.#db;
    const prepare = this.#prepare;
    const active = () => db.isTransaction;
    if (
      this.#closed ||
      this.#unhealthy ||
      active() ||
      (this.#durableGeneration && !durable && !this.#bootstrapping && !rebaseline && !maintenance)
    )
      throw new Error('GUARDED_TRANSACTION_REJECTED');
    const pages = prepare('PRAGMA page_count');
    const startingPages = Number(pages.get()?.page_count);
    const start = performance.now();
    const tx = randomUUID();
    let committing = false;
    this.#assertCombinedPhysicalReserve(maintenance !== undefined);
    db.exec('BEGIN IMMEDIATE');
    try {
      const { effects, outcomes } = derive();
      const plan = sealPlan(
        durable?.plan.batch ?? rebaseline?.operation ?? randomUUID(),
        effects,
        outcomes,
        this.#commitImage,
        gapPurpose !== undefined || this.#compactGaps,
        this.#combinedEvidence ? combinedWorkingImageBytes : undefined,
      );
      if (durable) this.#requireSlot(durable.identity, plan, 'EXECUTING', durable.compact(plan));
      const planned = performance.now();
      if (!durable) db.exec('DELETE FROM guard_journal; DELETE FROM guard_context');
      prepare(
        this.#gapLifecycle || this.#compactGaps
          ? 'INSERT INTO guard_context VALUES (1,?,?,?,?,?,1,?)'
          : 'INSERT INTO guard_context VALUES (1,?,?,?,?,?,1)',
      ).run(
        tx,
        plan.batch,
        guardedVersion,
        Buffer.from(plan.seal, 'hex'),
        plan.effects.length,
        ...(this.#gapLifecycle || this.#compactGaps
          ? [this.#gapLifecycle ? (gapPurpose ?? null) : null]
          : []),
      );
      const terminal = new Map<string, Effect>();
      const permit = prepare(
        this.#gapLifecycle || this.#compactGaps
          ? 'INSERT INTO guard_permit VALUES(1,?,?,?,?,?,?,?,?,?,?,?,?,?)'
          : 'INSERT INTO guard_permit VALUES(1,?,?,?,?,?,?,?,?,?,?,?,?)',
      );
      for (const [ordinal, effect] of plan.effects.entries()) {
        const key = keyOf(effect);
        const encodedKey = sqlArray(prepare, key);
        const actual = this.#read(effect.table, key);
        if (JSON.stringify(actual) !== JSON.stringify(effect.before))
          throw new Error('GUARDED_PREIMAGE_REJECTED');
        const gapTransition =
          gapPurpose ?? (this.#compactGaps && durable ? 'eligibility' : undefined);
        const delta =
          gapTransition &&
          effect.table === 'gaps' &&
          effect.before &&
          effect.after &&
          (gapTransition === 'rebaseline' || effect.before[6] === 'process_interruption')
            ? encodeLifecycleGapDelta(gapTransition, effect.before, effect.after)
            : undefined;
        permit.run(
          tx,
          plan.batch,
          guardedVersion,
          ordinal,
          effect.table,
          effect.operation,
          encodedKey,
          effect.before && sqlArray(prepare, effect.before),
          delta ?? (effect.after && sqlArray(prepare, effect.after)),
          blob(hashImage(key)),
          blob(effect.before && this.#commitImage(effect.table, effect.before)),
          blob(effect.after && this.#commitImage(effect.table, effect.after)),
          ...(this.#gapLifecycle || this.#compactGaps
            ? [this.#gapLifecycle && delta ? (gapPurpose ?? null) : null]
            : []),
        );
        this.#execute(effect, key);
        if (ordinal === 0) durable?.barrier('IN_EFFECTS');
        if (prepare('SELECT 1 FROM guard_permit WHERE slot=1').get())
          throw new Error('GUARDED_PERMIT_UNCONSUMED');
        terminal.set(JSON.stringify([effect.table, key]), effect);
      }
      const executed = performance.now();
      const journal = prepare(
        `SELECT ordinal,CASE WHEN length(CAST(tx AS BLOB))=36 THEN tx END AS tx,version,
        CASE WHEN length(CAST(table_name AS BLOB))<=32 THEN table_name END AS table_name,
        CASE WHEN length(CAST(op AS BLOB))<=6 THEN op END AS op,
        CASE WHEN length(key_hash)=32 THEN key_hash END AS key_hash,
        CASE WHEN length(prior_hash)=32 THEN prior_hash END AS prior_hash,
        CASE WHEN length(next_hash)=32 THEN next_hash END AS next_hash,
        (typeof(key_hash)='blob' AND length(key_hash)=32
         AND (prior_hash IS NULL OR (typeof(prior_hash)='blob' AND length(prior_hash)=32))
         AND (next_hash IS NULL OR (typeof(next_hash)='blob' AND length(next_hash)=32))) AS valid
        FROM guard_journal ORDER BY ordinal LIMIT ?`,
      ).all(plan.effects.length + 1);
      if (journal.length !== plan.effects.length) throw new Error('GUARDED_JOURNAL_REJECTED');
      const metadata = prepare(
        `SELECT CASE WHEN length(CAST(tx AS BLOB))=36 THEN tx END AS tx,
            CASE WHEN length(CAST(batch AS BLOB))=36 THEN batch END AS batch,version,effects,active,
            CASE WHEN length(seal)=32 THEN seal END AS seal FROM guard_context WHERE slot=1`,
      ).get();
      if (
        metadata?.tx !== tx ||
        metadata.batch !== plan.batch ||
        metadata.version !== guardedVersion ||
        metadata.active !== 1 ||
        metadata.effects !== journal.length ||
        hex(metadata.seal) !== plan.seal
      )
        throw new Error('GUARDED_JOURNAL_REJECTED');
      for (const [i, effect] of plan.effects.entries()) {
        const row = journal[i];
        if (
          row?.ordinal !== i ||
          row.valid !== 1 ||
          row.tx !== tx ||
          row.version !== guardedVersion ||
          row.table_name !== effect.table ||
          row.op !== effect.operation ||
          hex(row.key_hash) !== hashImage(keyOf(effect)) ||
          hex(row.prior_hash) !==
            (effect.before && this.#commitImage(effect.table, effect.before)) ||
          hex(row.next_hash) !== (effect.after && this.#commitImage(effect.table, effect.after))
        )
          throw new Error('GUARDED_JOURNAL_REJECTED');
      }
      for (const effect of terminal.values()) {
        if (
          JSON.stringify(this.#read(effect.table, keyOf(effect))) !== JSON.stringify(effect.after)
        )
          throw new Error('GUARDED_POSTIMAGE_REJECTED');
      }
      if (
        prepare('UPDATE guard_context SET active=0 WHERE slot=1 AND tx=? AND active=1').run(tx)
          .changes !== 1
      )
        throw new Error('GUARDED_CONTEXT_REJECTED');
      const outcomeStart = performance.now();
      if (durable) {
        const evidence = createHash('sha256')
          .update(
            JSON.stringify([
              1,
              plan.seal,
              Number(plan.effects.length > 0),
              plan.outcomes,
              journal.map((item) => [
                item.ordinal,
                item.table_name,
                item.op,
                hex(item.key_hash),
                hex(item.prior_hash),
                hex(item.next_hash),
              ]),
            ]),
          )
          .digest('hex');
        if (
          prepare(
            "UPDATE durable_intent SET phase='EFFECTS',tx=?,evidence=?,outcomes=? WHERE slot=1 AND phase='EXECUTING' AND batch=? AND seal=?",
          ).run(tx, evidence, JSON.stringify(plan.outcomes), plan.batch, plan.seal).changes !== 1
        )
          throw new Error('DURABLE_OUTCOME_REJECTED');
        if (
          plan.effects.length > 0 &&
          prepare('UPDATE durable_generation SET covered_epoch=covered_epoch+1 WHERE slot=1').run()
            .changes !== 1
        )
          throw new Error('DURABLE_EPOCH_REJECTED');
        if (this.#settlement) {
          const slot = inspectDurable(prepare, true, this.evidenceVersion);
          if (!slot.intent) throw new Error('DURABLE_RECEIPT_REJECTED');
          const receipt = buildReceipt(
            slot.intent,
            slot.coveredEpoch,
            slot.input,
            plan.outcomes,
            plan.effects,
            this.evidenceVersion,
          );
          prepare('INSERT INTO durable_receipt VALUES(1,?)').run(encodeReceipt(receipt));
        }
      }
      if (rebaseline) {
        rebaseline.afterEffects();
      }
      maintenance?.();
      if (rebaseline || maintenance)
        db.exec('DELETE FROM guard_journal; DELETE FROM guard_context');
      const outcomeEvidenceMs = performance.now() - outcomeStart;
      const rollbackJournalBytes =
        this.#combinedPath &&
        statSync(this.#combinedPath + '-journal', { throwIfNoEntry: false })?.size;
      committing = true;
      db.exec('COMMIT');
      const end = performance.now();
      return {
        tx,
        batch: plan.batch,
        seal: plan.seal,
        outcomes: plan.outcomes,
        mutations: journal.map((row) => ({
          ordinal: row.ordinal,
          tx: row.tx,
          version: row.version,
          table_name: row.table_name,
          op: row.op,
          key_hash: hex(row.key_hash),
          prior_hash: hex(row.prior_hash),
          next_hash: hex(row.next_hash),
        })),
        metrics: {
          planMs: planned - start,
          evidenceMs: executed - planned,
          validationAndCommitMs: end - executed,
          outcomeEvidenceMs,
          totalMs: end - start,
          permits: plan.effects.length,
          pageChange: Number(pages.get()?.page_count) - startingPages,
          logicalEvidenceBytes:
            journal.length * 192 + Buffer.byteLength(JSON.stringify(plan.outcomes)),
          ...(this.#combinedPath
            ? {
                workingImageBytes: plan.imageBytes,
                rollbackJournalBytes: rollbackJournalBytes ?? 0,
                mainFileBytes: statSync(this.#combinedPath).size,
              }
            : {}),
        },
      };
    } catch (error) {
      try {
        if (active()) db.exec('ROLLBACK');
        else if (committing) this.#unhealthy = true;
      } catch {
        this.#unhealthy = true;
      }
      if (!this.#unhealthy && error instanceof GuardedIdentityConflict) throw error;
    }
    throw new Error('GUARDED_TRANSACTION_REJECTED');
  }

  #execute(effect: Effect, key: Image) {
    const fields = columns(effect.table);
    const where = allowedWhere(effect.table, 'key');
    const marks = fields.map(() => '?').join(',');
    const result =
      effect.operation === 'INSERT'
        ? this.#prepare(`INSERT INTO ${effect.table}(${fields.join(',')}) VALUES(${marks})`).run(
            ...(effect.after ?? []),
          )
        : effect.operation === 'UPDATE'
          ? this.#prepare(
              `UPDATE ${effect.table} SET ${fields.map((field) => `${field}=?`).join(',')} WHERE ${where}`,
            ).run(...(effect.after ?? []), ...key)
          : this.#prepare(`DELETE FROM ${effect.table} WHERE ${where}`).run(...key);
    if (result.changes !== 1) throw new Error('GUARDED_EFFECT_MISSING');
  }
}
