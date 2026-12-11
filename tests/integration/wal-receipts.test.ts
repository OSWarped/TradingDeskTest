import { DatabaseSync, type StatementSync } from 'node:sqlite';
import { spawn, spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it, vi } from 'vitest';
import { loadMonitorConfig } from '../../src/config/monitor-config.js';
import { loadProviderConfig } from '../../src/config/provider-config.js';
import {
  openMonitorStore,
  withReceiptMonitorFixture,
} from '../../src/infrastructure/sqlite-monitor-store.js';
import { normalizeFrame, decodeFrame } from '../../src/infrastructure/alpaca/stream-events.js';
import {
  receiptRetentionSchema,
  retentionCandidateQueries,
} from '../../src/infrastructure/monitor-retention.js';
import { boundedText } from '../../src/infrastructure/wal-receipts.js';

const at = '2025-01-02T14:00:00.000Z';
const config = loadMonitorConfig(loadProviderConfig({}), { MARKET_STREAM_SYMBOLS: 'SPY' });
const batch = normalizeFrame(
  decodeFrame(
    '[{"T":"t","S":"SPY","i":1,"x":"V","p":10,"s":1,"c":[],"z":"B","t":"2025-01-02T14:01:01.000000001Z"}]',
  ),
  new Set(['SPY']),
  'fixture',
  '2025-01-02T14:01:01.001Z',
).observations;

function requireLedger<T>(value: T | undefined): T {
  if (!value) throw new Error('Missing receipt fixture');
  return value;
}

const nativeAddon = process.env.TD_QUALIFICATION_OWNER_ADDON;

async function verifyStartupDiagnostic(kind: 'check' | 'foreign') {
  for (const name of ['ordinary_violation', 't' + 'x'.repeat(1_048_576)]) {
    await withReceiptMonitorFixture(
      config,
      ({ path, reopen }) => {
        const initial = requireLedger(reopen().receiptFixture);
        const generation = initial.activate();
        initial.reserve(generation, 1, batch);
        const db = new DatabaseSync(path, { enableForeignKeyConstraints: false });
        const before = db.prepare('SELECT * FROM wal_dispatch_intent').get();
        const prototype = Object.getPrototypeOf(db.prepare('SELECT 1')) as StatementSync;
        const original = prototype.get;
        const projected: unknown[] = [];
        try {
          if (kind === 'check') {
            db.exec(`PRAGMA ignore_check_constraints=ON;
            CREATE TABLE "${name}" (v INTEGER CHECK(v>0)) STRICT;
            INSERT INTO "${name}" VALUES(0)`);
          } else {
            db.exec(`CREATE TABLE diagnostic_parent (id INTEGER PRIMARY KEY) STRICT;
            CREATE TABLE "${name}" (v INTEGER REFERENCES diagnostic_parent(id)) STRICT;
            INSERT INTO "${name}" VALUES(1)`);
          }
          const observe = vi.spyOn(prototype, 'get').mockImplementation(function (
            this: StatementSync,
            ...args: Parameters<StatementSync['get']>
          ) {
            const row = original.apply(this, args);
            if (/quick_check|integrity_check|foreign_key_check/i.test(this.sourceSQL)) {
              projected.push(
                Object.entries(row ?? {}).map(([key, value]) => [
                  key,
                  typeof value === 'string' ? { textBytes: Buffer.byteLength(value) } : value,
                ]),
              );
            }
            return row;
          });
          try {
            expect(reopen).toThrow(
              kind === 'check'
                ? 'Monitoring database integrity check failed'
                : 'Receipt recovery integrity validation failed',
            );
          } finally {
            observe.mockRestore();
          }
          expect(projected).toEqual(
            kind === 'check' ? [[['ok', 0]]] : [[['ok', 1]], [['ok', 1]], [['ok', 0]]],
          );
          expect(db.prepare('SELECT * FROM wal_dispatch_intent').get()).toEqual(before);
          expect(db.prepare('SELECT count(*) AS n FROM observation_losses').get()?.n).toBe(0);
        } finally {
          db.close();
        }
      },
      () => at,
    );
  }
}

it('projects ordinary and oversized quick-check failures without diagnostic text', async () => {
  await verifyStartupDiagnostic('check');
});

it('projects ordinary and oversized foreign-key failures without table names', async () => {
  await verifyStartupDiagnostic('foreign');
});

it('accepts valid startup checks and fails closed on unavailable or unexpected predicates', async () => {
  await withReceiptMonitorFixture(
    config,
    ({ path, reopen }) => {
      const initial = requireLedger(reopen().receiptFixture);
      const intent = initial.reserve(initial.activate(), 1, batch);
      expect(requireLedger(reopen().receiptFixture).pending()).toMatchObject({
        intent,
        outcome: 'NOT_COMMITTED',
      });
      const db = new DatabaseSync(path);
      const prototype = Object.getPrototypeOf(db.prepare('SELECT 1')) as StatementSync;
      const original = prototype.get;
      try {
        for (const [check, result] of [
          ['pragma_quick_check', undefined],
          ['pragma_integrity_check', { ok: '1' }],
          ['pragma_foreign_key_check', { ok: null }],
          ['pragma_foreign_key_check', new Error('fixture unavailable')],
        ] as const) {
          const observe = vi.spyOn(prototype, 'get').mockImplementation(function (
            this: StatementSync,
            ...args: Parameters<StatementSync['get']>
          ) {
            if (this.sourceSQL.includes(check)) {
              if (result instanceof Error) throw result;
              return result;
            }
            return original.apply(this, args);
          });
          try {
            expect(reopen).toThrow(
              check === 'pragma_quick_check'
                ? 'Monitoring database integrity check failed'
                : 'Receipt recovery integrity validation failed',
            );
          } finally {
            observe.mockRestore();
          }
        }
        expect(requireLedger(reopen().receiptFixture).pending()).toMatchObject({
          intent,
          outcome: 'NOT_COMMITTED',
        });
      } finally {
        db.close();
      }
    },
    () => at,
  );
});

it('masks a 1 MiB generation value at the SQLite result boundary', async () => {
  await withReceiptMonitorFixture(
    config,
    ({ path, reopen }) => {
      const first = requireLedger(reopen().receiptFixture);
      const generation = first.activate();
      const intent = first.reserve(generation, 1, batch);
      expect(first.pending()).toMatchObject({ outcome: 'NOT_COMMITTED' });
      const db = new DatabaseSync(path);
      const prototype = Object.getPrototypeOf(db.prepare('SELECT 1')) as StatementSync;
      const original = prototype.get;
      const returned: unknown[] = [];
      try {
        db.prepare('UPDATE wal_generation SET run=?').run('x'.repeat(1_048_576));
        const observe = vi.spyOn(prototype, 'get').mockImplementation(function (
          this: StatementSync,
          ...args: Parameters<StatementSync['get']>
        ) {
          const result = original.apply(this, args);
          if (this.sourceSQL.includes('FROM wal_generation')) returned.push(result?.run);
          return result;
        });
        try {
          for (let i = 0; i < 2; i++) {
            const ledger = requireLedger(reopen().receiptFixture);
            expect(ledger.pending()).toMatchObject({ intent, outcome: 'AMBIGUOUS', receipt: null });
            expect(() => {
              ledger.settle(intent);
            }).toThrow();
            expect(() => ledger.commit(generation, 1, batch)).toThrow();
          }
          expect(returned.length).toBeGreaterThan(0);
          expect(returned.every((value) => value === null)).toBe(true);
        } finally {
          observe.mockRestore();
        }
      } finally {
        db.close();
      }
    },
    () => at,
  );
});

it('guards SQLite text types and UTF-8 byte boundaries before projection', async () => {
  const db = new DatabaseSync(':memory:');
  try {
    for (const limit of [36, 64, 8192]) {
      const query = db.prepare(
        `SELECT ${boundedText('value', limit)} AS projected FROM (SELECT ? AS value)`,
      );
      const bytes = '\u00e9'.repeat(limit / 2);
      expect(query.get(bytes)?.projected).toBe(bytes);
      expect(query.get(bytes + 'x')?.projected).toBeNull();
      expect(query.get(Buffer.from(bytes))?.projected).toBeNull();
      expect(query.get(123)?.projected).toBeNull();
    }
  } finally {
    db.close();
  }
  await withReceiptMonitorFixture(
    config,
    ({ path, reopen }) => {
      const store = reopen();
      const ledger = requireLedger(store.receiptFixture);
      store.sessionStarted('fixture', at);
      store.sessionReady('fixture', at);
      const generation = ledger.activate();
      ledger.reserve(generation, 1, batch);
      ledger.commit(generation, 1, batch);
      const read = () => store.status(500, Date.parse(at));
      expect(read()).toMatchObject({
        receiptOutcome: 'COMMITTED',
        latest: [{ kind: 'trade', payload: batch[0] }],
      });
      const injector = new DatabaseSync(path);
      try {
        const shell = JSON.stringify({ ...batch[0], padding: '' });
        const padding = 8192 - Buffer.byteLength(shell);
        const exact =
          shell.slice(0, -2) +
          '\u00e9'.repeat(Math.floor(padding / 2)) +
          'x'.repeat(padding % 2) +
          '"}';
        const update = injector.prepare('UPDATE latest SET payload=?');
        expect(Buffer.byteLength(exact)).toBe(8192);
        update.run(exact);
        expect(read()).toMatchObject({
          receiptOutcome: 'AMBIGUOUS',
          latest: [{ payload: JSON.parse(exact) as unknown, freshness: 'uncertain' }],
        });
        for (const payload of [exact + ' ', '{invalid-json', '"not-an-observation"']) {
          update.run(payload);
          expect(read()).toMatchObject({
            receiptOutcome: 'AMBIGUOUS',
            latest: [{ payload: null, diagnostic: 'LATEST_UNAVAILABLE', freshness: 'uncertain' }],
          });
        }
      } finally {
        injector.close();
      }
    },
    () => at,
  );
});
it
  .skipIf(!nativeAddon)
  .each([
    'reserved',
    'executing',
    'between-inserts',
    'committed',
    'removed-gap',
    'changed-received',
    'duplicate-accounting',
    'oversized-evidence',
    'oversized-latest-payload',
  ])(
  'reconciles %s evidence in independent owned processes',
  async (phase) => {
    if (!nativeAddon) throw new Error('Missing qualification addon');
    const directory = mkdtempSync(join(tmpdir(), 'tradingdesk-receipt-owned-'));
    const token = randomBytes(32).toString('hex');
    const program = `
      import { openOwnedReceiptQualification } from './src/infrastructure/sqlite-monitor-store.ts';
      import { loadMonitorConfig } from './src/config/monitor-config.ts';
      import { loadProviderConfig } from './src/config/provider-config.ts';
      import { DatabaseSync } from 'node:sqlite';
      import { writeSync } from 'node:fs';
      import { join } from 'node:path';
      const [dir, token, addon, operation, phase, at, input] = process.argv.slice(1);
      const config = loadMonitorConfig(loadProviderConfig({}), { MARKET_STREAM_SYMBOLS: 'SPY' });
      let guardedLatestReads = 0;
      let oversizedParseAttempt = false;
      if (phase === 'oversized-latest-payload' && operation !== 'create') {
        const probe = new DatabaseSync(':memory:');
        const prototype = Object.getPrototypeOf(probe.prepare('SELECT 1'));
        probe.close();
        const all = prototype.all;
        prototype.all = function(...args) {
          const result = all.apply(this, args);
          if (this.sourceSQL.includes('FROM latest WHERE symbol=?') && this.sourceSQL.includes('AS payload')) {
            for (const row of result) {
              if (row.payload !== null) throw new Error('Oversized payload escaped SQLite guard');
              guardedLatestReads++;
            }
          }
          return result;
        };
        const parse = JSON.parse;
        JSON.parse = function(value, ...args) {
          if (typeof value === 'string' && value.length >= 1048576) {
            oversizedParseAttempt = true;
            throw new Error('Oversized JSON reached parser');
          }
          return parse(value, ...args);
        };
      }
      const store = openOwnedReceiptQualification(config, dir, token, addon, operation !== 'create', () => at);
      const ledger = store.receiptFixture;
      if (operation === 'create') {
        store.sessionStarted('fixture', at);store.sessionReady('fixture', at);
        const generation = ledger.activate(), batch = JSON.parse(input);
        if (phase === 'between-inserts') {
          let reads = 0;
          const second = {...batch[0], id: 'second-row', identity: 'second-identity'};
          const price = second.price;
          Object.defineProperty(second, 'price', {enumerable: true, get() {
            // Two stable reads for intent construction on reserve, two on commit.
            // The fifth is serialization of input two, after input one was inserted.
            if (++reads === 5) {
              writeSync(1, 'between-inserts');
              Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0);
            }
            return price;
          }});
          batch.push(second);
        }
        ledger.reserve(generation, 1, batch);
        if (phase === 'between-inserts') ledger.commit(generation, 1, batch);
        if (!['reserved','executing','between-inserts'].includes(phase)) ledger.commit(generation, 1, batch);
        if (phase === 'executing') {
          const injector = new DatabaseSync(join(dir,'market-monitor.qualification.db'));
          injector.exec("CREATE TRIGGER stop_fixture BEFORE INSERT ON observations BEGIN SELECT RAISE(ROLLBACK,'fixture'); END");
          try { ledger.commit(generation, 1, batch); } catch (error) {
            if (!error.diagnostic?.outcomeUncertain) throw error;
          } finally { injector.close(); }
        }
      } else {
        const pending = ledger.pending();
        if (pending.outcome !== 'AMBIGUOUS' && operation === 'settle') ledger.settle(pending.intent);
        if (typeof ledger.commit !== 'undefined') throw new Error('Recovery can replay');
        const status = store.status(1, Date.parse(at));
        if (phase === 'oversized-latest-payload' && (
          oversizedParseAttempt || guardedLatestReads !== 1 || status.latest.length !== 1 ||
          status.latest[0].payload !== null || status.latest[0].diagnostic !== 'LATEST_UNAVAILABLE' ||
          status.latest[0].freshness !== 'uncertain'
        )) throw new Error('Expected bounded unavailable latest status');
        const result = { outcome: pending.outcome, observations: status.observations, loss: status.retainedKnownLoss,
          retained: ledger.pending() !== null, gaps: status.activeGaps };
        if (operation === 'inspect') process.send(result);
        else console.log(JSON.stringify(result));
      }
      if (operation !== 'settle') {
        if (operation === 'create') process.send('ready');
        await new Promise(resolve => process.once('message',resolve));
      }
      store.close();
    `;
    const args = (operation: string) => [
      '--import',
      import.meta.resolve('tsx'),
      '--input-type=module',
      '-e',
      program,
      directory,
      token,
      nativeAddon,
      operation,
      phase,
      at,
      JSON.stringify(batch),
    ];
    async function killAtBarrier(operation: string): Promise<unknown> {
      const child = spawn(process.execPath, args(operation), {
        stdio: ['ignore', 'pipe', 'inherit', 'ipc'],
      });
      const exited = once(child, 'exit');
      try {
        if (phase === 'between-inserts' && operation === 'create' && child.stdout) {
          const values: unknown[] = await Promise.race([once(child.stdout, 'data'), exited]);
          return Buffer.isBuffer(values[0]) ? values[0].toString('utf8') : values[0];
        }
        const values: unknown[] = await Promise.race([once(child, 'message'), exited]);
        return values[0];
      } finally {
        if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
        await exited;
      }
    }
    try {
      expect(await killAtBarrier('create')).toBe(
        phase === 'between-inserts' ? 'between-inserts' : 'ready',
      );
      const mutations: Record<string, string> = {
        'removed-gap':
          "UPDATE wal_dispatch_intent SET evidence=json_set(evidence,'$.effects[0].gap',NULL)",
        'changed-received': "UPDATE observations SET received='2025-01-02T14:50:00.000Z'",
        'duplicate-accounting':
          "UPDATE wal_dispatch_intent SET receipt=json_set(receipt,'$.accepted',0,'$.duplicates',1,'$.trades',0,'$.latestObservedAt',NULL)",
        'oversized-evidence':
          "UPDATE wal_dispatch_intent SET evidence=replace(printf('%090000d',0),'0','â‚¬')",
        'oversized-latest-payload': 'UPDATE latest SET payload=?',
      };
      const mutation = mutations[phase];
      if (mutation) {
        const db = new DatabaseSync(join(directory, 'market-monitor.qualification.db'));
        try {
          if (phase === 'removed-gap')
            expect(
              db.prepare('SELECT count(*) AS n FROM gaps WHERE resumed IS NOT NULL').get()?.n,
            ).toBe(1);
          if (phase === 'oversized-latest-payload')
            db.prepare(mutation).run(JSON.stringify('x'.repeat(1_048_576)));
          else db.exec(mutation);
          expect(db.prepare('PRAGMA integrity_check').get()?.integrity_check).toBe('ok');
        } finally {
          db.close();
        }
      }
      const outcome =
        phase === 'committed' ? 'COMMITTED' : phase === 'reserved' ? 'NOT_COMMITTED' : 'AMBIGUOUS';
      const observations = phase === 'committed' || mutation ? 1 : 0;
      expect(await killAtBarrier('inspect')).toEqual({
        outcome,
        observations,
        loss: 0,
        retained: true,
        gaps: 2,
      });
      expect(await killAtBarrier('inspect')).toEqual({
        outcome,
        observations,
        loss: 0,
        retained: true,
        gaps: 2,
      });
      const done = spawnSync(process.execPath, args('settle'), {
        encoding: 'utf8',
        timeout: 5_000,
      });
      expect(done.status, done.stderr).toBe(0);
      expect(JSON.parse(done.stdout) as unknown).toEqual({
        outcome,
        observations,
        loss: phase === 'reserved' ? 1 : 0,
        retained: outcome === 'AMBIGUOUS',
        gaps: 2,
      });
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  },
  20_000,
);

it.each(['before', 'after'])(
  'preserves atomic loss state on process termination %s settlement',
  async (phase) => {
    const directory = mkdtempSync(join(tmpdir(), 'td-loss-process-'));
    const child = spawn(
      process.execPath,
      [
        '--import',
        import.meta.resolve('tsx'),
        '--input-type=module',
        '-e',
        `
      import { withReceiptMonitorFixture } from './src/infrastructure/sqlite-monitor-store.ts';
      import { loadMonitorConfig } from './src/config/monitor-config.ts';
      import { loadProviderConfig } from './src/config/provider-config.ts';
      const batch = JSON.parse(process.argv[1]);
      const at = process.argv[2];
      const config = loadMonitorConfig(loadProviderConfig({}), { MARKET_STREAM_SYMBOLS: 'SPY' });
      await withReceiptMonitorFixture(config, async ({ path, reopen }) => {
        const initial = reopen().receiptFixture;
        const generation = initial.activate();
        const intent = initial.reserve(generation, 1, batch);
        const recovered = reopen().receiptFixture;
        if (process.argv[3] === 'after') recovered.settle(intent);
        process.send(path);
        await new Promise(resolve => process.once('message', resolve));
      }, () => at);
    `,
        JSON.stringify(batch),
        at,
        phase,
      ],
      {
        env: {
          SystemRoot: process.env.SystemRoot,
          TMP: directory,
          TEMP: directory,
          TMPDIR: directory,
        },
        stdio: ['ignore', 'ignore', 'inherit', 'ipc'],
      },
    );
    const exited = once(child, 'exit');
    try {
      const message: unknown[] = await Promise.race([once(child, 'message'), exited]);
      const [path] = message;
      if (typeof path !== 'string') throw new Error('Fixture did not reach settlement barrier');
      child.kill('SIGKILL');
      await exited;
      const db = new DatabaseSync(path, { readOnly: true });
      try {
        expect(db.prepare('PRAGMA integrity_check').get()?.integrity_check).toBe('ok');
        expect(db.prepare('PRAGMA foreign_key_check').all()).toEqual([]);
        expect(db.prepare('SELECT count(*) AS n FROM wal_dispatch_intent').get()?.n).toBe(
          phase === 'before' ? 1 : 0,
        );
        expect(db.prepare('SELECT count(*) AS n FROM observation_losses').get()?.n).toBe(
          phase === 'before' ? 0 : 1,
        );
        expect(db.prepare('SELECT settled FROM wal_generation').get()?.settled).toBe(
          phase === 'before' ? 0 : 1,
        );
      } finally {
        db.close();
      }
    } finally {
      if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
      await exited;
      rmSync(directory, { recursive: true, force: true });
    }
  },
);

it('rolls back a partial receipt migration and can retry on the disposable database', async () => {
  await withReceiptMonitorFixture(
    config,
    ({ path, reopen }) => {
      openMonitorStore(config, path, () => at).close();
      const inject = new DatabaseSync(path);
      try {
        inject.exec('CREATE TABLE wal_dispatch_intent (fixture INTEGER)');
        expect(reopen).toThrow();
        expect(inject.prepare('PRAGMA user_version').get()?.user_version).toBe(3);
        expect(
          inject.prepare("SELECT name FROM sqlite_schema WHERE name='wal_generation'").get(),
        ).toBeUndefined();
        inject.exec('DROP TABLE wal_dispatch_intent');
        expect(requireLedger(reopen().receiptFixture).pending()).toBeNull();
        expect(inject.prepare('PRAGMA user_version').get()?.user_version).toBe(6);
      } finally {
        inject.close();
      }
    },
    () => at,
  );
});

it('preserves prior and within-batch duplicates and rejects unexpected duplicate-associated effects', async () => {
  await withReceiptMonitorFixture(
    config,
    ({ path, reopen }) => {
      let ledger = requireLedger(reopen().receiptFixture);
      const original = batch[0];
      if (!original) throw new Error('Missing observation fixture');
      const run = ledger.activate();
      const first = ledger.reserve(run, 1, batch);
      ledger.commit(run, 1, batch);
      ledger.settle(first);
      const inserted = {
        ...original,
        id: 'new-row' as typeof original.id,
        identity: 'new-identity',
      };
      const repeated = [
        { ...original, receivedAt: '2025-01-02T14:02:01.001Z' },
        inserted,
        { ...inserted, id: 'duplicate-row' as typeof original.id },
      ];
      const intent = ledger.reserve(run, 2, repeated);
      expect(ledger.commit(run, 2, repeated)).toMatchObject({ accepted: 1, duplicates: 2 });
      ledger = requireLedger(reopen().receiptFixture);
      expect(ledger.pending()?.outcome).toBe('COMMITTED');
      const db = new DatabaseSync(path);
      try {
        const originalEvidence = db
          .prepare('SELECT evidence FROM wal_dispatch_intent')
          .get()?.evidence;
        if (typeof originalEvidence !== 'string') throw new Error('Missing effect journal');
        db.exec(`UPDATE wal_dispatch_intent SET evidence=json_set(
          evidence,'$.effects[0]',json_extract(evidence,'$.effects[1]'),
          '$.effects[1]',json_extract(evidence,'$.effects[0]'))`);
        expect(ledger.pending()?.outcome).toBe('AMBIGUOUS');
        expect(() => {
          ledger.settle(intent);
        }).toThrow();
        db.prepare('UPDATE wal_dispatch_intent SET evidence=?').run(originalEvidence);
        expect(ledger.pending()?.outcome).toBe('COMMITTED');
        db.prepare('INSERT INTO conditions VALUES (?,?,?,?,?)').run(
          'unexpected',
          original.id,
          at,
          'SPY',
          'up',
        );
      } finally {
        db.close();
      }
      expect(ledger.pending()?.outcome).toBe('AMBIGUOUS');
      expect(() => {
        ledger.settle(intent);
      }).toThrow();
      expect(ledger.pending()?.intent).toEqual(intent);
    },
    () => at,
  );
});

it('rejects oversized UTF-8 input before reserving an intent', async () => {
  await withReceiptMonitorFixture(
    config,
    ({ reopen }) => {
      const ledger = requireLedger(reopen().receiptFixture);
      const run = ledger.activate();
      expect(() =>
        ledger.reserve(
          run,
          1,
          batch.map((event) => ({ ...event, conditions: ['â‚¬'.repeat(3000)] })),
        ),
      ).toThrow('WAL_EVIDENCE_FIELD_SIZE');
      expect(ledger.pending()).toBeNull();
    },
    () => at,
  );
});

it('rolls back unaccounted writes inside the attributable effect transaction', async () => {
  await withReceiptMonitorFixture(
    config,
    ({ path, reopen }) => {
      const store = reopen();
      const ledger = requireLedger(store.receiptFixture);
      const db = new DatabaseSync(path);
      try {
        db.exec(`CREATE TRIGGER extra_batch_effect AFTER INSERT ON observations BEGIN
        INSERT INTO gaps(symbol,kind,started,resumed,reason,latest_reason)
        VALUES ('EXTRA','quote','2025-01-01','2025-01-01','extra','extra');
      END`);
      } finally {
        db.close();
      }
      const run = ledger.activate();
      const intent = ledger.reserve(run, 1, batch);
      expect(() => ledger.commit(run, 1, batch)).toThrow();
      expect(ledger.pending()).toMatchObject({ intent, outcome: 'AMBIGUOUS' });
      expect(store.status(500, Date.parse(at))).toMatchObject({
        observations: 0,
        historicalGaps: 0,
      });
    },
    () => at,
  );
});

it('leaves an unexpectedly ended observation transaction unresolved after fixture reopen', async () => {
  await withReceiptMonitorFixture(
    config,
    ({ path, reopen }) => {
      let ledger = requireLedger(reopen().receiptFixture);
      const generation = ledger.activate();
      const intent = ledger.reserve(generation, 1, batch);
      const inject = new DatabaseSync(path);
      try {
        inject.exec(
          "CREATE TRIGGER fail_observation BEFORE INSERT ON observations BEGIN SELECT RAISE(ROLLBACK,'fixture'); END",
        );
        try {
          ledger.commit(generation, 1, batch);
          throw new Error('Expected write failure');
        } catch (error) {
          expect(error).toMatchObject({
            diagnostic: { phase: 'write', outcomeUncertain: true, writerUsable: false },
          });
        }
        inject.exec('DROP TRIGGER fail_observation');
      } finally {
        inject.close();
      }
      const recovered = reopen();
      ledger = requireLedger(recovered.receiptFixture);
      expect(() => {
        ledger.settle(intent);
      }).toThrow();
      expect(ledger.pending()).toEqual({ intent, receipt: null, outcome: 'AMBIGUOUS' });
      expect(recovered.status(500, Date.parse(at))).toMatchObject({
        observations: 0,
        retainedKnownLoss: 0,
      });
    },
    () => at,
  );
});

it('commits the actual observation and receipt together and recovers a lost acknowledgement', async () => {
  await withReceiptMonitorFixture(
    config,
    ({ reopen }) => {
      let store = reopen();
      store.sessionStarted('fixture', at);
      store.sessionReady('fixture', at);
      let ledger = requireLedger(store.receiptFixture);
      const run = ledger.activate();
      const intent = ledger.reserve(run, 1, batch);
      const receipt = ledger.commit(run, 1, batch);
      expect(receipt.accepted).toBe(1);
      expect(store.status(500, Date.parse(at))).toMatchObject({ observations: 1, activeGaps: 1 });
      store = reopen();
      ledger = requireLedger(store.receiptFixture);
      expect(ledger.pending()).toEqual({ intent, receipt, outcome: 'COMMITTED' });
      expect(ledger.commit(run, 1, batch)).toEqual(receipt);
      ledger.settle(intent);
      expect(() => {
        ledger.settle(intent);
      }).toThrow();
      expect(() => ledger.reserve(run, 1, batch)).toThrow();
      ledger.activate();
      expect(() => ledger.reserve(run, 2, batch)).toThrow();
      expect(store.status(500, Date.parse(at))).toMatchObject({
        observations: 1,
        retainedKnownLoss: 0,
      });
    },
    () => at,
  );
});

it('settles known loss only when the execution fence never committed', async () => {
  await withReceiptMonitorFixture(
    config,
    ({ path, reopen }) => {
      let store = reopen();
      let ledger = requireLedger(store.receiptFixture);
      const run = ledger.activate();
      const intent = ledger.reserve(run, 1, batch);
      const reader = new DatabaseSync(path, { readOnly: true });
      try {
        reader.exec('BEGIN');
        reader.prepare('SELECT count(*) FROM observations').get();
        expect(() => ledger.commit(run, 1, batch)).toThrow();
      } finally {
        reader.close();
      }
      expect(ledger.pending()).toEqual({ intent, receipt: null, outcome: 'NOT_COMMITTED' });
      expect(() => {
        ledger.settle(intent);
      }).toThrow();
      store = reopen();
      ledger = requireLedger(store.receiptFixture);
      const inject = new DatabaseSync(path);
      try {
        inject.exec(
          "CREATE TRIGGER fail_loss BEFORE INSERT ON observation_losses BEGIN SELECT RAISE(ABORT,'test'); END",
        );
        expect(() => {
          ledger.settle(intent);
        }).toThrow();
        expect(ledger.pending()).toEqual({ intent, receipt: null, outcome: 'NOT_COMMITTED' });
        inject.exec('DROP TRIGGER fail_loss');
      } finally {
        inject.close();
      }
      ledger.settle(intent);
      expect(ledger.pending()).toBeNull();
      expect(store.status(500, Date.parse(at))).toMatchObject({
        observations: 0,
        retainedKnownLoss: 1,
      });
    },
    () => at,
  );
});

it('rejects contradictory durable receipts and malformed loss summaries', async () => {
  await withReceiptMonitorFixture(
    config,
    ({ path, reopen }) => {
      const ledger = requireLedger(reopen().receiptFixture);
      const run = ledger.activate();
      const intent = ledger.reserve(run, 1, batch);
      const receipt = ledger.commit(run, 1, batch);
      const inject = new DatabaseSync(path);
      try {
        inject
          .prepare('UPDATE wal_dispatch_intent SET receipt=?')
          .run(JSON.stringify({ ...receipt, conditions: 500 }));
        expect(ledger.pending()?.outcome).toBe('AMBIGUOUS');
        expect(() => {
          ledger.settle(intent);
        }).toThrow();
        inject
          .prepare('UPDATE wal_dispatch_intent SET payload=?,receipt=NULL')
          .run(JSON.stringify({ ...intent, losses: 'not JSON' }));
        expect(ledger.pending()?.outcome).toBe('AMBIGUOUS');
        expect(inject.prepare('SELECT count(*) AS n FROM wal_dispatch_intent').get()?.n).toBe(1);
      } finally {
        inject.close();
      }
    },
    () => at,
  );
});

const corruptionCases: readonly (readonly [string, string])[] = [
  ['removed receipt', 'UPDATE wal_dispatch_intent SET receipt=NULL'],
  [
    'insert recast as duplicate',
    "UPDATE wal_dispatch_intent SET receipt=json_set(receipt,'$.accepted',0,'$.duplicates',1,'$.trades',0,'$.historyOnly',0,'$.latestObservedAt',NULL)",
  ],
  ['missing effects', 'UPDATE wal_dispatch_intent SET evidence=NULL'],
  [
    'wrong digest',
    "UPDATE wal_dispatch_intent SET payload=json_set(payload,'$.digest',printf('%064d',0))",
  ],
  ['wrong generation', "UPDATE wal_generation SET run='00000000-0000-4000-8000-000000000001'"],
  ['wrong version', "UPDATE wal_dispatch_intent SET payload=json_set(payload,'$.version',99)"],
  [
    'wrong category',
    "UPDATE wal_dispatch_intent SET receipt=json_set(receipt,'$.historyOnly',0,'$.late',1)",
  ],
  [
    'wrong latest timestamp',
    "UPDATE wal_dispatch_intent SET receipt=json_set(receipt,'$.latestObservedAt','2025-01-02T14:01:00.000Z')",
  ],
  ['wrong observation identity', "UPDATE observations SET identity='other'"],
  [
    'wrong per-input outcome',
    "UPDATE wal_dispatch_intent SET evidence=json_set(evidence,'$.effects[0].disposition','duplicate')",
  ],
  ['wrong derived state', "UPDATE latest SET observed='2025-01-02T14:00:00.000Z'"],
  [
    'removed closed gap reference',
    "UPDATE wal_dispatch_intent SET evidence=json_set(evidence,'$.effects[0].gap',NULL)",
  ],
  ['removed durable closed gap', 'DELETE FROM gaps WHERE resumed IS NOT NULL'],
  [
    'unexpected closed gap',
    "INSERT INTO gaps(symbol,kind,started,resumed,reason,latest_reason) VALUES ('SPY','trade','2025-01-01','2025-01-01','extra','extra')",
  ],
  [
    'wrong recovered gap contents',
    "UPDATE gaps SET recovery_boundary='2025-01-02T14:01:00.123Z' WHERE resumed IS NOT NULL",
  ],
  ['wrong sequence', "UPDATE wal_dispatch_intent SET payload=json_set(payload,'$.sequence',2)"],
  [
    'oversized receipt',
    "UPDATE wal_dispatch_intent SET receipt=replace(printf('%0500d',0),'0','â‚¬')",
  ],
  ['malformed receipt', "UPDATE wal_dispatch_intent SET receipt='{'"],
  [
    'excessive effect cardinality',
    "UPDATE wal_dispatch_intent SET evidence='[' || replace(printf('%0501d',0),'0','0,') || '0]'",
  ],
  ['oversized field', "UPDATE observations SET payload=replace(printf('%03000d',0),'0','â‚¬')"],
  ...Object.entries({
    id: "'changed-id'",
    symbol: "'QQQ'",
    kind: "'quote'",
    observed: "'2025-01-02T14:05:00.000Z'",
    received: "'2025-01-02T14:50:00.000Z'",
    payload: "json_set(payload,'$.price','11')",
  }).map(
    ([column, value]) =>
      ['observation column ' + column, `UPDATE observations SET ${column}=${value}`] as const,
  ),
  [
    'observation eligibility reason',
    "DROP TRIGGER observation_eligibility_immutable; UPDATE observations SET eligibility_reason='CURRENT_SESSION_ELIGIBLE'",
  ],
  [
    'observation eligibility and policy',
    "DROP TRIGGER observation_eligibility_immutable; UPDATE observations SET eligibility='UNKNOWN',eligibility_reason='LEGACY_UNKNOWN',eligibility_policy_version=NULL",
  ],
  ...[
    'version',
    'digest',
    'effects',
    'snapshot',
    'effects[0].row',
    'effects[0].hash',
    'effects[0].disposition',
    'effects[0].condition',
    'effects[0].gap',
  ].map(
    (field) =>
      [
        'missing evidence field ' + field,
        `UPDATE wal_dispatch_intent SET evidence=json_remove(evidence,'$.${field}')`,
      ] as const,
  ),
];
it.each(corruptionCases)('keeps modified durable evidence ambiguous: %s', async (_name, sql) => {
  await withReceiptMonitorFixture(
    config,
    ({ path, reopen }) => {
      let store = reopen();
      store.sessionStarted('fixture', at);
      store.sessionReady('fixture', at);
      let ledger = requireLedger(store.receiptFixture);
      const run = ledger.activate();
      const intent = ledger.reserve(run, 1, batch);
      ledger.commit(run, 1, batch);
      const db = new DatabaseSync(path);
      try {
        db.exec(sql);
      } finally {
        db.close();
      }
      store = reopen();
      ledger = requireLedger(store.receiptFixture);
      expect(ledger.pending()).toMatchObject({ outcome: 'AMBIGUOUS', receipt: null });
      expect(() => ledger.commit(run, 1, batch)).toThrow();
      expect(() => {
        ledger.settle(intent);
      }).toThrow();
      expect(ledger.activate).toThrow();
      expect(store.status(500, Date.parse(at))).toMatchObject({
        observations: 1,
        retainedKnownLoss: 0,
      });
    },
    () => at,
  );
});

it('prunes mixed-precision history with bounded chronological index ranges', async () => {
  await withReceiptMonitorFixture(
    config,
    ({ path, reopen }) => {
      const store = reopen();
      const db = new DatabaseSync(path);
      try {
        const received = {
          'last-day': '2025-01-01T23:59:59.999999999999999999Z',
          midnight: '2025-01-02T00:00:00Z',
          'midnight-tie': '2025-01-02T00:00:00.000Z',
          'after-midnight': '2025-01-02T00:00:00.000000000000000001Z',
          'a-protected': '2025-01-02T14:00:00Z',
          'b-whole': '2025-01-02T14:00:00.0Z',
          first: '2025-01-02T14:00:00.1Z',
          'first-tie': '2025-01-02T14:00:00.100Z',
          newer: '2025-01-02T14:00:00.1001Z',
          nano: '2025-01-02T14:00:00.100100001Z',
          finer: '2025-01-02T14:00:00.100100001000000001Z',
          second: '2025-01-02T14:00:01Z',
        };
        const insert = db.prepare(`INSERT INTO observations VALUES
        (?,?, 'SPY','trade',?,?,?,'HISTORY_ONLY','SESSION_NOT_CURRENT',1)`);
        for (const [id, timestamp] of Object.entries(received))
          insert.run(
            id,
            id,
            timestamp,
            timestamp,
            JSON.stringify({ observedAt: timestamp, receivedAt: timestamp }),
          );
        db.prepare("INSERT INTO conditions VALUES('protect','a-protected',?,'SPY','above')").run(
          received.second,
        );
        const rows = () =>
          db.prepare('SELECT id, observed, received, payload FROM observations ORDER BY id').all();
        const ids = () => rows().map((row) => row.id);
        expect(
          db.prepare('SELECT ? < ? AS wouldDelete').get(received.newer, received['first-tie'])
            ?.wouldDelete,
        ).toBe(1);
        expect(
          db.prepare('SELECT ? < ? AS wouldDelete').get(received.first, received.newer)
            ?.wouldDelete,
        ).toBe(0);
        for (const [table, query] of Object.entries(retentionCandidateQueries)) {
          const details = db
            .prepare('EXPLAIN QUERY PLAN ' + query)
            .all('', '2026-01-01!', 2)
            .map((row) => String(row.detail));
          expect(details).toHaveLength(1);
          expect(details[0]?.replace('USING COVERING INDEX', 'USING INDEX')).toContain(
            'SEARCH ' + table + ' USING INDEX retention_' + table + '_v6 (<expr>>? AND <expr><?)',
          );
          expect(details[0]).not.toContain('TEMP B-TREE');
        }
        const lossLookup = db
          .prepare(
            'EXPLAIN QUERY PLAN SELECT id FROM observation_losses WHERE gap_id=? ORDER BY id LIMIT ?',
          )
          .all(1, 2);
        expect(lossLookup.map((row) => row.detail)).toEqual([
          'SEARCH observation_losses USING COVERING INDEX loss_gap (gap_id=?)',
        ]);

        store.prune(received.midnight, 1);
        expect(ids()).not.toContain('last-day');
        expect(ids()).toEqual(
          expect.arrayContaining(['midnight', 'midnight-tie', 'after-midnight']),
        );
        store.prune(received['after-midnight'], 1);
        expect(ids()).not.toContain('midnight');
        expect(ids()).toEqual(expect.arrayContaining(['midnight-tie', 'after-midnight']));
        store.prune(received['after-midnight'], 1);
        expect(ids()).not.toContain('midnight-tie');
        expect(ids()).toContain('after-midnight');

        store.prune(received['first-tie'], 2);
        expect(ids()).toEqual(
          expect.arrayContaining(['a-protected', 'b-whole', 'first', 'first-tie', 'newer']),
        );
        store.prune(received['first-tie'], 2);
        expect(ids()).not.toContain('b-whole');
        expect(ids()).toEqual(
          expect.arrayContaining(['a-protected', 'first', 'first-tie', 'newer']),
        );
        store.prune(received.newer, 2);
        expect(ids()).not.toContain('first');
        expect(ids()).toContain('first-tie');
        store.prune(received.newer, 2);
        expect(ids()).not.toContain('first-tie');
        expect(ids()).toContain('newer');
        store.prune(received.finer, 2);
        expect(ids()).not.toContain('newer');
        expect(ids()).toContain('nano');
        store.prune(received.finer, 2);
        expect(ids()).not.toContain('nano');
        expect(ids()).toContain('finer');
        store.prune(received.second, 2);
        expect(ids()).toEqual(['a-protected', 'second']);
        for (const row of rows()) {
          const expected = received[row.id as 'a-protected' | 'second'];
          expect(row).toMatchObject({
            observed: expected,
            received: expected,
            payload: JSON.stringify({ observedAt: expected, receivedAt: expected }),
          });
        }
        const insertGap = db.prepare(`INSERT INTO gaps
          (id,symbol,kind,started,resumed,reason,latest_reason) VALUES (?,'SPY','trade',?,?,'fixture','fixture')`);
        insertGap.run(100, received.midnight, received.first);
        insertGap.run(101, received.midnight, received.newer);
        db.prepare(
          `INSERT INTO observation_losses
          (gap_id,session_id,symbol,kind,count,first_observed,last_observed,first_received,last_received,reason,detected)
          VALUES (100,'expired','SPY','trade',1,?,?,?,?, 'fixture',?)`,
        ).run(received.first, received.first, received.first, received.first, received.first);
        db.prepare(
          "INSERT INTO sessions VALUES ('expired',?,NULL,?,'fixture'),('exact',?,NULL,?,'fixture')",
        ).run(received.midnight, received.first, received.midnight, received.newer);
        store.prune(received.newer, 1);
        expect(db.prepare('SELECT id FROM gaps WHERE id>=100 ORDER BY id').all()).toEqual([
          { id: 101 },
        ]);
        expect(db.prepare('SELECT count(*) AS n FROM observation_losses').get()?.n).toBe(0);
        expect(db.prepare('SELECT id FROM sessions ORDER BY id').all()).toEqual([{ id: 'exact' }]);
        expect(db.prepare('PRAGMA integrity_check').get()?.integrity_check).toBe('ok');
        expect(db.prepare('PRAGMA foreign_key_check').all()).toEqual([]);
      } finally {
        db.close();
      }
    },
    () => at,
  );
});

it('restores existing receipt rows and rolls back failed retention index installation and pruning', async () => {
  await withReceiptMonitorFixture(
    config,
    async ({ path, reopen }) => {
      let store = reopen();
      const db = new DatabaseSync(path);
      try {
        const ledger = requireLedger(store.receiptFixture);
        const run = ledger.activate();
        const intent = ledger.reserve(run, 1, batch);
        const receipt = ledger.commit(run, 1, batch);
        const observations = () => db.prepare('SELECT * FROM observations ORDER BY id').all();
        const before = observations();
        expect(before).toHaveLength(1);
        const durableIntent = () => db.prepare('SELECT * FROM wal_dispatch_intent').get();
        const committed = durableIntent();
        db.exec(`DROP INDEX retention_observations_v6;
        DROP INDEX retention_conditions_v6;
        DROP INDEX retention_gaps_v6;
        DROP INDEX retention_sessions_v6;
        PRAGMA user_version=5;`);
        const migration = spawn(
          process.execPath,
          [
            '--input-type=module',
            '-e',
            `
            import { DatabaseSync } from 'node:sqlite';
            const connection = new DatabaseSync(process.argv[1]);
            connection.exec('BEGIN IMMEDIATE');
            connection.exec(process.argv[2]);
            process.on('message', () => {});
            process.send('INDEX_CREATED');
            `,
            path,
            receiptRetentionSchema.split(';')[0] ?? '',
          ],
          { stdio: ['ignore', 'ignore', 'ignore', 'ipc'] },
        );
        const exit = once(migration, 'exit');
        try {
          const message = await Promise.race([
            once(migration, 'message').then((args: unknown[]) => args[0]),
            exit.then(() => undefined),
          ]);
          expect(message).toBe('INDEX_CREATED');
        } finally {
          if (migration.exitCode === null && migration.signalCode === null)
            migration.kill('SIGKILL');
          await exit;
        }
        expect(db.prepare('PRAGMA user_version').get()?.user_version).toBe(5);
        expect(
          db.prepare("SELECT name FROM sqlite_schema WHERE name='retention_observations_v6'").get(),
        ).toBeUndefined();
        expect(durableIntent()).toEqual(committed);
        db.exec('CREATE INDEX retention_conditions_v6 ON conditions(detected)');
        expect(() => reopen()).toThrow();
        expect(db.prepare('PRAGMA user_version').get()?.user_version).toBe(5);
        expect(
          db.prepare("SELECT name FROM sqlite_schema WHERE name='retention_observations_v6'").get(),
        ).toBeUndefined();
        expect(durableIntent()).toEqual(committed);
        expect(observations()).toEqual(before);

        db.exec('DROP INDEX retention_conditions_v6');
        store = reopen();
        expect(db.prepare('PRAGMA user_version').get()?.user_version).toBe(6);
        expect(requireLedger(store.receiptFixture).pending()).toMatchObject({
          outcome: 'COMMITTED',
          receipt,
        });
        expect(durableIntent()).toEqual(committed);
        expect(observations()).toEqual(before);
        const cutoff = '2025-01-03T00:00:00Z';
        expect(() => {
          store.prune(cutoff, 1);
        }).toThrow();
        expect(durableIntent()).toEqual(committed);
        requireLedger(store.receiptFixture).settle(intent);
        db.exec(`INSERT INTO conditions SELECT 'expired',id,'2025-01-02T14:01:01.1Z','SPY','above' FROM observations;
        CREATE TRIGGER abort_prune BEFORE DELETE ON observations BEGIN SELECT RAISE(ABORT,'fixture'); END;`);
        expect(() => {
          store.prune(cutoff, 1);
        }).toThrow();
        expect(observations()).toEqual(before);
        expect(db.prepare("SELECT id FROM conditions WHERE id='expired'").get()?.id).toBe(
          'expired',
        );
        db.exec('DROP TRIGGER abort_prune');
        store.prune(cutoff, 1);
        expect(observations()).toEqual([]);
        expect(db.prepare("SELECT id FROM conditions WHERE id='expired'").get()).toBeUndefined();
        expect(db.prepare('PRAGMA integrity_check').get()?.integrity_check).toBe('ok');
        expect(db.prepare('PRAGMA foreign_key_check').all()).toEqual([]);
      } finally {
        db.close();
      }
    },
    () => at,
  );
});
