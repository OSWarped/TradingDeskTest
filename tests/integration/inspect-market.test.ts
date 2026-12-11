import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync, readFileSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import { expect, it } from 'vitest';
import { loadMonitorConfig } from '../../src/config/monitor-config.js';
import { loadProviderConfig } from '../../src/config/provider-config.js';
import { openMonitorStore } from '../../src/infrastructure/sqlite-monitor-store.js';
import { decodeFrame, normalizeFrame } from '../../src/infrastructure/alpaca/stream-events.js';

const entry = fileURLToPath(new URL('../../src/inspect-market.ts', import.meta.url));
const loader = import.meta.resolve('tsx');
const at = '2025-01-01T14:00:00.000Z';

function run(directory: string, args: string[] = [], env: NodeJS.ProcessEnv = {}) {
  return spawnSync(
    process.execPath,
    ['--env-file-if-exists=.env', '--import', loader, entry, ...args],
    {
      cwd: directory,
      env: { SystemRoot: process.env.SystemRoot, ...env },
      encoding: 'utf8',
      timeout: 5_000,
    },
  );
}

it.each(['-wal', '-shm', '-journal', 'all'])('rejects orphan sidecars: %s', (suffix) => {
  inTemp((directory) => {
    const path = join(directory, 'orphan.db');
    const sidecars = suffix === 'all' ? ['-wal', '-shm', '-journal'] : [suffix];
    for (const sidecar of sidecars) writeFileSync(path + sidecar, 'untouched');
    const before = readdirSync(directory);
    const config = loadMonitorConfig(loadProviderConfig({}), { MARKET_DB_PATH: path });
    expect(() => openMonitorStore(config, path, () => at)).toThrow(
      'LEGACY_DATABASE_PROFILE_UNSUPPORTED',
    );
    expect(readdirSync(directory)).toEqual(before);
    for (const sidecar of sidecars) expect(readFileSync(path + sidecar, 'utf8')).toBe('untouched');
  });
});

function inTemp(test: (directory: string) => void) {
  const directory = mkdtempSync(join(tmpdir(), 'market-inspect-test-'));
  try {
    test(directory);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}

it('rejects a WAL header before the legacy inspector or writer modifies the target', () => {
  inTemp((directory) => {
    const path = join(directory, 'test.db');
    const config = loadMonitorConfig(loadProviderConfig({}), { MARKET_DB_PATH: path });
    openMonitorStore(config, path, () => at).close();
    // Simulate the persisted SQLite WAL format marker without opening WAL on the
    // installed unsupported runtime.
    const header = readFileSync(path);
    header[18] = 2;
    header[19] = 2;
    writeFileSync(path, header);
    expect(run(directory, [path]).stderr).toContain('[OPEN_FAILED]');
    expect(() => openMonitorStore(config, path, () => at)).toThrow(
      'LEGACY_DATABASE_PROFILE_UNSUPPORTED',
    );
    expect(readFileSync(path)).toEqual(header);
    expect(readdirSync(directory)).toEqual(['test.db']);
  });
});

it('inspects MARKET_DB_PATH from a synthetic env file with the production store open and closed', () => {
  inTemp((directory) => {
    const path = join(directory, 'data', 'market-monitor.db');
    const config = loadMonitorConfig(loadProviderConfig({}), { MARKET_DB_PATH: path });
    const store = openMonitorStore(config, path, () => at);
    writeFileSync(join(directory, '.env'), 'MARKET_DB_PATH=./data/market-monitor.db\n');
    try {
      const empty = run(directory);
      expect(empty.status).toBe(0);
      expect(JSON.parse(empty.stdout) as unknown).toMatchObject({
        counts: [],
        eligibilityCounts: [],
        eligibilityDetails: [],
        latest: [],
        activeGaps: 10,
        knownLoss: [],
      });
      store.sessionStarted('fixture', at);
      store.sessionReady('fixture', at);
      const batch = normalizeFrame(
        decodeFrame(
          '[{"T":"t","S":"SPY","i":1,"x":"V","p":10.000000000000001,"s":1,"c":[],"z":"B","t":"2025-01-01T14:01:00.000000001Z"}]',
        ),
        new Set(['SPY']),
        'fixture',
        '2025-01-01T14:01:00.001Z',
      ).observations;
      expect(store.write(batch)).toMatchObject({ accepted: 1, historyOnly: 0 });
      const populated = run(directory);
      expect(populated.status).toBe(0);
      expect(JSON.parse(populated.stdout) as unknown).toMatchObject({
        counts: [{ kind: 'trade', count: 1 }],
        eligibilityCounts: [{ eligibility: 'STATE_ELIGIBLE', count: 1 }],
        eligibilityDetails: [
          { eligibility_reason: 'RECOVERY_ELIGIBLE', eligibility_policy_version: 1, count: 1 },
        ],
        latest: [{ symbol: 'SPY', kind: 'trade', prices: { price: '10.000000000000001' } }],
        activeGaps: 9,
      });
      expect(populated.stdout).not.toContain('"payload"');
    } finally {
      store.close();
    }
    const before = readFileSync(path);
    expect(run(directory).status).toBe(0);
    expect(readFileSync(path)).toEqual(before);
    expect(run(directory, [], { MARKET_DB_PATH: 'missing.db' }).stderr).toContain(
      '[DATABASE_NOT_FOUND]',
    );
    expect(run(directory, [path], { MARKET_DB_PATH: 'missing.db' }).status).toBe(0);
  });
});

it('reports sanitized categories for missing, unopenable, incompatible, invalid and locked databases', () => {
  inTemp((directory) => {
    const path = join(directory, 'test.db');
    const config = loadMonitorConfig(loadProviderConfig({}), { MARKET_DB_PATH: path });
    function failure(expected: string, target = path) {
      const result = run(directory, [target]);
      expect(result.status).toBe(1);
      expect(result.stdout).toBe('');
      expect(result.stderr).toContain(`[${expected}]`);
      expect(result.stderr).not.toContain('sensitive-marker');
    }
    failure('DATABASE_NOT_FOUND', join(directory, 'sensitive-marker.db'));
    failure('OPEN_FAILED', directory);
    const db = new DatabaseSync(path);
    try {
      db.exec('PRAGMA user_version=2');
      failure('SCHEMA_UNSUPPORTED');
      db.exec('PRAGMA user_version=3');
      failure('QUERY_FAILED');
      db.exec('PRAGMA user_version=0');
    } finally {
      db.close();
    }
    openMonitorStore(config, path, () => at).close();
    const writer = new DatabaseSync(path);
    try {
      writer.exec('BEGIN EXCLUSIVE');
      failure('DATABASE_BUSY');
      writer.exec('ROLLBACK');
      writer
        .prepare('INSERT INTO latest VALUES(?,?,?,?,?)')
        .run('SPY', 'trade', at, 'sensitive-marker', 1);
      failure('INVALID_RESULT');
    } finally {
      writer.close();
    }
  });
});
