import { closeSync, lstatSync, openSync, readSync, realpathSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';

export const qualificationDatabaseLeaf = 'market-monitor.qualification.db';

// Legacy and qualification tools use separate namespaces. Existing files must
// advertise rollback journaling before the legacy code invokes SQLite.
export function assertLegacySqlitePath(path: string, qualification = false): void {
  assertSqlitePath(path, qualification, false);
}

export function assertDisposableWalPath(path: string): void {
  assertSqlitePath(path, true, true);
}

function assertSqlitePath(path: string, qualification: boolean, wal: boolean): void {
  const reject = () => new Error('LEGACY_DATABASE_PROFILE_UNSUPPORTED');
  if (
    process.platform === 'win32' &&
    (/^[\\/]{2}/.test(path) ||
      path.replace(/^[A-Za-z]:[\\/]/, '').includes(':') ||
      path
        .split(/[\\/]/)
        .some((segment) => segment !== '.' && segment !== '..' && /[. ]$/.test(segment)))
  )
    throw reject();
  const disposableLeaf = basename(path).toLowerCase() === qualificationDatabaseLeaf;
  if ((!qualification && disposableLeaf) || (wal && !disposableLeaf)) throw reject();
  const entry = lstatSync(path, { throwIfNoEntry: false });
  if (!entry) {
    for (const suffix of ['-wal', '-shm', '-journal'])
      if (lstatSync(path + suffix, { throwIfNoEntry: false })) throw reject();
    return;
  }
  if (!entry.isFile() || entry.nlink !== 1) throw reject();
  const canonical = realpathSync.native(path);
  if (!qualification && basename(canonical).toLowerCase() === qualificationDatabaseLeaf)
    throw reject();
  let sidecars = false;
  for (const suffix of ['-wal', '-shm', '-journal']) {
    const sidecar = lstatSync(join(dirname(canonical), basename(canonical) + suffix), {
      throwIfNoEntry: false,
    });
    if (!sidecar) continue;
    if (
      wal
        ? suffix === '-journal' || !sidecar.isFile() || sidecar.nlink !== 1
        : suffix !== '-journal'
    )
      throw reject();
    sidecars = true;
  }
  const fd = openSync(canonical, 'r');
  try {
    const header = Buffer.alloc(100);
    const count = readSync(fd, header, 0, header.length, 0);
    if (count === 0 && (!wal || !sidecars)) return;
    if (
      count !== header.length ||
      header.toString('ascii', 0, 16) !== 'SQLite format 3\0' ||
      header[18] !== (wal ? 2 : 1) ||
      header[19] !== (wal ? 2 : 1)
    )
      throw reject();
  } finally {
    closeSync(fd);
  }
}
