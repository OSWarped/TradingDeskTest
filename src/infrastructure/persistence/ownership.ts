import { lstatSync, realpathSync, statSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { basename, dirname, isAbsolute, join, normalize } from 'node:path';
import { qualificationDatabaseLeaf } from '../legacy-sqlite-path.js';
import { z } from 'zod';

const storageSample = z.strictObject({
  main: z.bigint().nonnegative(),
  wal: z.bigint().nonnegative(),
  shm: z.bigint().nonnegative(),
  journal: z.bigint().nonnegative(),
  lease: z.bigint().nonnegative(),
  auxiliary: z.bigint().nonnegative(),
  available: z.bigint().positive(),
  capacity: z.bigint().positive(),
});

export type OwnedStorageSample = z.infer<typeof storageSample>;

export function ownedStorageProbe(addon: string): () => OwnedStorageSample {
  const adapter = createRequire(import.meta.url)(addon) as { inspectStorage(): unknown };
  return () => storageSample.parse(adapter.inspectStorage());
}

export function qualificationFileAllocation(addon: string, path: string): bigint {
  if (!isAbsolute(addon) || basename(addon) !== 'wal_owner.node') throw new Error('OWNER_REJECTED');
  const adapter = createRequire(import.meta.url)(addon) as {
    fileAllocation(path: string): unknown;
  };
  return z.bigint().nonnegative().parse(adapter.fileAllocation(path));
}

// Only an explicitly supplied, isolated fixture directory under the trusted
// qualification temp root is accepted. The native lease pins its actual identity.
export function assertDisposableDirectory(directory: string, qualificationRoot = tmpdir()): void {
  if (
    process.platform !== 'win32' ||
    directory.length > 512 ||
    !/^[A-Za-z]:\\/.test(directory) ||
    directory !== normalize(directory) ||
    !/^td-w01-[a-zA-Z0-9]{6,48}$/.test(basename(directory))
  )
    throw new Error('PATH_REJECTED');
  const root = realpathSync.native(qualificationRoot).toLowerCase();
  const canonical = realpathSync.native(directory).toLowerCase();
  if (
    !lstatSync(directory).isDirectory() ||
    canonical !== directory.toLowerCase() ||
    dirname(canonical) !== root
  )
    throw new Error('PATH_REJECTED');
}

export function acquireDisposableOwnership(directory: string, addon: string): string {
  assertDisposableDirectory(directory);
  if (!isAbsolute(addon) || basename(addon) !== 'wal_owner.node') throw new Error('OWNER_REJECTED');
  const adapter = createRequire(import.meta.url)(addon) as {
    acquire(directory: string): { databasePath: unknown };
  };
  const { databasePath } = adapter.acquire(directory);
  if (
    typeof databasePath !== 'string' ||
    !databasePath.startsWith('\\\\?\\Volume{') ||
    basename(databasePath) !== qualificationDatabaseLeaf
  )
    throw new Error('OWNER_REJECTED');
  const held = statSync(databasePath, { bigint: true });
  const expected = statSync(join(directory, qualificationDatabaseLeaf), { bigint: true });
  if (held.dev !== expected.dev || held.ino !== expected.ino || held.ino === 0n)
    throw new Error('OWNER_REJECTED');
  return databasePath;
}
