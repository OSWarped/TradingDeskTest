import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';

export const walRuntimePin = {
  node: 'v24.16.0',
  platform: 'win32',
  architecture: 'x64',
  sqlite: '3.53.0',
  source: '2026-04-09 11:41:38 4525003a53a7fc63ca75c59b22c79608659ca12f0131f52c18637f829977f20b',
  signer: '5BE8A3F6C8A5C01D106C0AD820B1A390B168D356',
  archiveSha256: 'edaca9bd58ec8e92037dac4e877d52f6b8f430b81c18b57e264b4e2fb111cd56',
  executableSha256: 'b3094d0b49f9ad602262a9921551737bb97637c05dd357a06ae98188d7290aa3',
} as const;

export function assertWalRuntime(): void {
  const pin = walRuntimePin;
  if (
    process.version !== pin.node ||
    process.platform !== pin.platform ||
    process.arch !== pin.architecture
  )
    throw new Error('WAL_RUNTIME_UNQUALIFIED');
  try {
    const hash = createHash('sha256').update(readFileSync(process.execPath)).digest('hex');
    if (hash !== pin.executableSha256) throw new Error();
    const db = new DatabaseSync(':memory:', { allowExtension: false });
    try {
      const version = db
        .prepare('SELECT sqlite_version() AS version, sqlite_source_id() AS source')
        .get();
      if (version?.version !== pin.sqlite || version.source !== pin.source) throw new Error();
    } finally {
      db.close();
    }
  } catch {
    throw new Error('WAL_RUNTIME_UNQUALIFIED');
  }
}

export function assertWalWriterSettings(db: Pick<DatabaseSync, 'prepare'>): void {
  if (
    db.prepare('PRAGMA journal_mode').get()?.journal_mode !== 'wal' ||
    db.prepare('PRAGMA synchronous').get()?.synchronous !== 2
  )
    throw new Error('WAL_WRITER_SETTINGS_UNQUALIFIED');
}
