import { createHash, randomUUID } from 'node:crypto';
import {
  copyFileSync,
  constants,
  createReadStream,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  opendirSync,
  readFileSync,
  realpathSync,
  statfsSync,
  rmdirSync,
  writeFileSync,
} from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { backup, DatabaseSync } from 'node:sqlite';
import { z } from 'zod';
import { disposableWalStorage } from '../../config/wal-qualification-profile.js';
import {
  assertDisposableWalPath,
  assertLegacySqlitePath,
  qualificationDatabaseLeaf,
} from '../legacy-sqlite-path.js';
import { assertWalRuntime } from '../wal-runtime.js';
import { assertDisposableDirectory, qualificationFileAllocation } from './ownership.js';
import { keys, tableNames, type Cell } from './guarded-schema.js';
import { hashCombinedDurableImage } from './effect-plan.js';
import { readSettledCombinedStorage, readVerifiedRow } from './guarded-transaction.js';
import { walMaintenanceSchema } from './wal-maintenance.js';

const name = 'snapshot.db';
const identity = z.strictObject({
  v: z.literal(1),
  snapshot: z.uuid(),
  generation: z.uuid(),
  watermark: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER),
  terminal: z.string().max(1024),
  digest: z.string().regex(/^[a-f0-9]{64}$/),
});

function fileBounds(path: string) {
  const file = lstatSync(path);
  if (!file.isFile() || file.nlink !== 1 || file.size > disposableWalStorage.mainBytes)
    throw new Error('WAL_SNAPSHOT_BOUNDS_REJECTED');
}

async function digest(path: string) {
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(path)) {
    if (!Buffer.isBuffer(chunk)) throw new Error('WAL_SNAPSHOT_INTEGRITY_REJECTED');
    hash.update(chunk);
  }
  return hash.digest('hex');
}

function validateDatabase(path: string) {
  fileBounds(path);
  const db = new DatabaseSync(path, { readOnly: true, allowExtension: false });
  try {
    if (
      db.prepare('PRAGMA quick_check').get()?.quick_check !== 'ok' ||
      db.prepare('PRAGMA foreign_key_check').get()
    )
      throw new Error('WAL_SNAPSHOT_INTEGRITY_REJECTED');
    const prepare = db.prepare.bind(db);
    let verified = 0;
    for (const table of tableNames) {
      const columns = keys(table);
      const key = columns.join(',');
      const first = prepare('SELECT ' + key + ' FROM ' + table + ' ORDER BY ' + key + ' LIMIT 64');
      const next = prepare(
        'SELECT ' +
          key +
          ' FROM ' +
          table +
          ' WHERE (' +
          key +
          ') > (' +
          columns.map(() => '?').join(',') +
          ') ORDER BY ' +
          key +
          ' LIMIT 64',
      );
      let rows = first.all();
      while (rows.length) {
        let last: Cell[] = [];
        for (const row of rows) {
          last = columns.map((column) => {
            const value = row[column];
            if (typeof value !== 'string' && typeof value !== 'number')
              throw new Error('WAL_SNAPSHOT_INTEGRITY_REJECTED');
            return value;
          });
          if (!readVerifiedRow(db, table, last, 'key', prepare, hashCombinedDurableImage))
            throw new Error('WAL_SNAPSHOT_INTEGRITY_REJECTED');
          verified++;
        }
        rows = next.all(...last);
      }
    }
    if (prepare('SELECT count(*) AS n FROM guard_catalog').get()?.n !== verified)
      throw new Error('WAL_SNAPSHOT_INTEGRITY_REJECTED');
    return readSettledCombinedStorage(db, 'wal');
  } finally {
    db.close();
  }
}

function stagingDirectory(root: string) {
  const canonical = realpathSync.native(root);
  if (
    !/^td-w05b-stage-[a-zA-Z0-9]{6}$/.test(basename(canonical)) ||
    canonical.toLowerCase() !== root.toLowerCase() ||
    !lstatSync(root).isDirectory()
  )
    throw new Error('WAL_SNAPSHOT_PATH_REJECTED');
  return canonical;
}

function newStage(root: string, prefix: 'td-w05b-snapshot-' | 'td-w05b-restore-') {
  const canonical = stagingDirectory(root);
  const volume = statfsSync(canonical, { bigint: true });
  const addon = process.env.TD_QUALIFICATION_OWNER_ADDON;
  if (!addon) throw new Error('OWNER_REJECTED');
  let allocated = 0n;
  const directory = opendirSync(canonical);
  try {
    let count = 0;
    for (let entry = directory.readSync(); entry; entry = directory.readSync()) {
      if (entry.name === '.operation') continue;
      if (
        ++count > 16 ||
        !/^td-w05b-(snapshot|restore)-[a-zA-Z0-9]{6}$/.test(entry.name) ||
        !entry.isDirectory()
      )
        throw new Error('WAL_SNAPSHOT_PATH_REJECTED');
      const child = opendirSync(join(canonical, entry.name));
      try {
        for (let file = child.readSync(); file; file = child.readSync()) {
          if (
            !file.isFile() ||
            !/^(snapshot\.db(-wal|-shm|-journal)?|complete\.json)$/.test(file.name)
          )
            throw new Error('WAL_SNAPSHOT_PATH_REJECTED');
          allocated += qualificationFileAllocation(addon, join(canonical, entry.name, file.name));
        }
      } finally {
        child.closeSync();
      }
    }
  } finally {
    directory.closeSync();
  }
  const reserve = BigInt(2 * disposableWalStorage.mainBytes + 8 * 1024 * 1024);
  if (
    volume.bavail * volume.bsize < BigInt(disposableWalStorage.volumeFreeBytes) + reserve ||
    allocated + reserve > 128n * 1024n * 1024n
  )
    throw new Error('WAL_SNAPSHOT_BOUNDS_REJECTED');
  return mkdtempSync(join(canonical, prefix));
}

async function withStageLease<T>(root: string, action: () => Promise<T>): Promise<T> {
  assertWalRuntime();
  const lock = join(stagingDirectory(root), '.operation');
  // Refuse a stale marker after interruption until the designated root has
  // been inspected. Never guess whether another process still owns staging.
  mkdirSync(lock);
  try {
    return await action();
  } finally {
    rmdirSync(lock);
  }
}

type StageBarrier = (phase: 'copy' | 'migration') => void;

// Disposable-only tool. The reader transaction pins the settlement view while
// SQLite copies it. A manifest is published only after the database passes verification.
export async function createWalSnapshot(
  directory: string,
  stagingRoot: string,
  barrier?: StageBarrier,
  qualificationRoot?: string,
) {
  return withStageLease(stagingRoot, () =>
    snapshotDisposableDatabase(directory, stagingRoot, false, barrier, qualificationRoot),
  );
}

export async function migrateDisposableDeleteSnapshot(
  directory: string,
  stagingRoot: string,
  barrier?: StageBarrier,
) {
  return withStageLease(stagingRoot, () =>
    snapshotDisposableDatabase(directory, stagingRoot, true, barrier),
  );
}

async function snapshotDisposableDatabase(
  directory: string,
  stagingRoot: string,
  migrate: boolean,
  barrier?: StageBarrier,
  qualificationRoot?: string,
) {
  assertWalRuntime();
  assertDisposableDirectory(directory, qualificationRoot);
  const path = join(directory, qualificationDatabaseLeaf);
  if (migrate) assertLegacySqlitePath(path, true);
  else assertDisposableWalPath(path);
  fileBounds(path);
  const stage = newStage(stagingRoot, 'td-w05b-snapshot-');
  const target = join(stage, name);
  const source = new DatabaseSync(path, { readOnly: true, allowExtension: false });
  try {
    source.exec('PRAGMA trusted_schema=OFF; PRAGMA busy_timeout=0; BEGIN');
    const original = readSettledCombinedStorage(source, migrate ? 'delete' : 'wal');
    const pages = source.prepare('PRAGMA page_count').get()?.page_count;
    const pageBytes = source.prepare('PRAGMA page_size').get()?.page_size;
    if (
      typeof pages !== 'number' ||
      !Number.isSafeInteger(pages) ||
      pages < 1 ||
      typeof pageBytes !== 'number' ||
      !Number.isSafeInteger(pageBytes) ||
      pageBytes < 1 ||
      pages > Math.floor(disposableWalStorage.mainBytes / pageBytes)
    )
      throw new Error('WAL_SNAPSHOT_BOUNDS_REJECTED');
    await backup(source, target, {
      rate: 16,
      ...(barrier
        ? {
            progress: ({ remainingPages }) => {
              if (remainingPages > 0) barrier('copy');
            },
          }
        : {}),
    });
    if (migrate) {
      const candidate = new DatabaseSync(target, { allowExtension: false });
      try {
        candidate.exec('PRAGMA synchronous=FULL; BEGIN IMMEDIATE');
        candidate.exec(walMaintenanceSchema);
        barrier?.('migration');
        candidate.exec('COMMIT');
        if (
          candidate.prepare('PRAGMA journal_mode=WAL').get()?.journal_mode !== 'wal' ||
          candidate.prepare('PRAGMA synchronous').get()?.synchronous !== 2
        )
          throw new Error('WAL_SNAPSHOT_MIGRATION_REJECTED');
      } finally {
        if (candidate.isTransaction) candidate.exec('ROLLBACK');
        candidate.close();
      }
    }
    if (JSON.stringify(validateDatabase(target)) !== JSON.stringify(original))
      throw new Error('WAL_SNAPSHOT_STATE_REJECTED');
    const manifest = identity.parse({
      v: 1,
      snapshot: randomUUID(),
      ...original,
      digest: await digest(target),
    });
    writeFileSync(join(stage, 'complete.json'), JSON.stringify(manifest), {
      flag: 'wx',
      flush: true,
    });
    return stage;
  } finally {
    if (source.isTransaction) source.exec('ROLLBACK');
    source.close();
  }
}

export async function restoreWalSnapshot(stage: string, stagingRoot: string) {
  return withStageLease(stagingRoot, () => restoreDisposableSnapshot(stage, stagingRoot));
}

async function restoreDisposableSnapshot(stage: string, stagingRoot: string) {
  assertWalRuntime();
  const canonical = realpathSync.native(stage);
  if (
    canonical.toLowerCase() !== stage.toLowerCase() ||
    dirname(canonical).toLowerCase() !== stagingDirectory(stagingRoot).toLowerCase() ||
    !/^td-w05b-snapshot-[a-zA-Z0-9]{6}$/.test(basename(canonical))
  )
    throw new Error('WAL_SNAPSHOT_PATH_REJECTED');
  const file = join(stage, 'complete.json');
  const info = lstatSync(file);
  if (!info.isFile() || info.nlink !== 1 || info.size > 4096)
    throw new Error('WAL_SNAPSHOT_MANIFEST_REJECTED');
  const manifest = identity.parse(JSON.parse(readFileSync(file, 'utf8')));
  const source = join(stage, name);
  fileBounds(source);
  if ((await digest(source)) !== manifest.digest)
    throw new Error('WAL_SNAPSHOT_INTEGRITY_REJECTED');
  const selected = validateDatabase(source);
  if (!matchesState(manifest, selected)) throw new Error('WAL_SNAPSHOT_STATE_REJECTED');
  const restored = join(newStage(stagingRoot, 'td-w05b-restore-'), name);
  copyFileSync(source, restored, constants.COPYFILE_EXCL);
  if ((await digest(restored)) !== manifest.digest)
    throw new Error('WAL_SNAPSHOT_INTEGRITY_REJECTED');
  const actual = validateDatabase(restored);
  if (!matchesState(manifest, actual)) throw new Error('WAL_SNAPSHOT_STATE_REJECTED');
  return { path: restored, manifest };
}

function matchesState(
  manifest: z.infer<typeof identity>,
  actual: ReturnType<typeof validateDatabase>,
) {
  return (
    manifest.generation === actual.generation &&
    manifest.watermark === actual.watermark &&
    manifest.terminal === actual.terminal
  );
}
