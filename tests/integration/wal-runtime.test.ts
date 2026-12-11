import { DatabaseSync } from 'node:sqlite';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { walQualificationProfiles } from '../../src/config/wal-qualification-profile.js';
import {
  assertWalRuntime,
  assertWalWriterSettings,
  walRuntimePin,
} from '../../src/infrastructure/wal-runtime.js';

const referenceVersion =
  process.version === walRuntimePin.node &&
  process.platform === walRuntimePin.platform &&
  process.arch === walRuntimePin.architecture;

it.skipIf(referenceVersion)('rejects the non-reference runtime before database access', () => {
  expect(assertWalRuntime).toThrow('WAL_RUNTIME_UNQUALIFIED');
});

it.skipIf(!referenceVersion)(
  'attests the pinned executable and verifies disposable WAL FULL settings',
  () => {
    assertWalRuntime();
    const directory = mkdtempSync(join(tmpdir(), 'td-wal-runtime-'));
    try {
      const path = join(directory, 'probe.db');
      const db = new DatabaseSync(path, { allowExtension: false });
      try {
        expect(() => {
          assertWalWriterSettings(db);
        }).toThrow('WAL_WRITER_SETTINGS_UNQUALIFIED');
        db.exec('PRAGMA journal_mode=WAL; PRAGMA synchronous=NORMAL');
        expect(() => {
          assertWalWriterSettings(db);
        }).toThrow('WAL_WRITER_SETTINGS_UNQUALIFIED');
        db.exec('PRAGMA synchronous=FULL');
        expect(() => {
          assertWalWriterSettings(db);
        }).not.toThrow();
        db.exec('CREATE TABLE probe (n INTEGER); INSERT INTO probe VALUES (1)');
      } finally {
        db.close();
      }
      const before = readFileSync(path);
      const files = readdirSync(directory);
      const inspector = spawnSync(
        process.env.TD_QUALIFICATION_LEGACY_NODE ?? process.execPath,
        [
          '--import',
          import.meta.resolve('tsx'),
          fileURLToPath(new URL('../../src/inspect-market.ts', import.meta.url)),
          path,
        ],
        { cwd: directory, encoding: 'utf8', timeout: 5_000 },
      );
      expect(inspector.status).toBe(1);
      expect(inspector.stderr).toContain('[OPEN_FAILED]');
      expect(inspector.stdout).toBe('');
      expect(readFileSync(path)).toEqual(before);
      expect(readdirSync(directory)).toEqual(files);
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  },
);

it('keeps qualification profiles single-symbol with distinct reserves and seven-day retention', () => {
  expect(walQualificationProfiles.singleSymbol).toMatchObject({
    logicalBytes: 16 * 1024 ** 3,
    aggregateBytes: 20 * 1024 ** 3,
  });
  expect(walQualificationProfiles.protectiveStop).toMatchObject({
    logicalBytes: 128 * 1024 ** 2,
    aggregateBytes: 192 * 1024 ** 2,
  });
  for (const profile of Object.values(walQualificationProfiles)) {
    expect(profile.symbols).toEqual(['SPY']);
    expect(profile.retentionDays).toBe(7);
    expect(profile.logicalMetadataReserveBytes).toBeGreaterThan(0);
    expect(profile.aggregateMetadataReserveBytes).toBeGreaterThan(
      profile.logicalMetadataReserveBytes,
    );
  }
});
