import { spawn } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { setTimeout as delay } from 'node:timers/promises';
import { monitorEventLoopDelay } from 'node:perf_hooks';
import { expect, test } from 'vitest';
import { PersistenceChildController } from '../../src/infrastructure/persistence/child-controller.js';
import {
  durableSchema,
  canonicalDurableInput,
  compactDurablePlan,
  inspectDurable,
  reserveDurable,
} from '../../src/infrastructure/persistence/durable-intent.js';
import {
  hashDurableImage,
  planObservations,
  sealPlan,
} from '../../src/infrastructure/persistence/effect-plan.js';
import {
  discloseWitness,
  durableLossGroups,
} from '../../src/infrastructure/persistence/reservation-evidence.js';
import { installGuardedSchema } from '../../src/infrastructure/persistence/guarded-schema.js';
import {
  encodeDispatch,
  encodeObservation,
} from '../../src/infrastructure/persistence/observation-protocol.js';
import { walRuntimePin } from '../../src/infrastructure/wal-runtime.js';
import { withReceiptMonitorFixture } from '../../src/infrastructure/sqlite-monitor-store.js';
import { loadMonitorConfig } from '../../src/config/monitor-config.js';
import { loadProviderConfig } from '../../src/config/provider-config.js';
import { decodeFrame, normalizeFrame } from '../../src/infrastructure/alpaca/stream-events.js';

const quote = {
  id: 'fixture-observation',
  identity: 'fixture-identity',
  correlationId: 'fixture',
  sessionId: 'fixture',
  provider: 'synthetic',
  feed: 'fixture',
  symbol: 'SPY',
  kind: 'quote',
  tape: 'A',
  observedAt: '2026-12-04T14:00:00Z',
  receivedAt: '2026-12-04T14:00:01Z',
  bid: '10',
  ask: '11',
  bidSize: '1',
  askSize: '1',
  bidExchange: 'V',
  askExchange: 'V',
  conditions: [],
};

function draft(generation = randomUUID()) {
  const input = JSON.parse(encodeObservation(quote)) as Parameters<
    typeof durableLossGroups
  >[0][number];
  const { identity } = encodeDispatch(process.pid, generation, 1, [encodeObservation(input)]);
  const data = canonicalDurableInput(identity, [input]);
  const witnesses: unknown[] = [];
  const result = planObservations(
    [input],
    (table, key, lookup = 'key') => {
      witnesses.push([table, lookup, key, null, null]);
      return null;
    },
    undefined,
    () => randomUUID(),
  );
  const plan = sealPlan(randomUUID(), result.effects, result.outcomes);
  return {
    identity,
    data,
    plan,
    compact: compactDurablePlan(plan, [], witnesses),
    groups: durableLossGroups([input]),
  };
}

test('W03C bounds input evidence and prevents replacing a reservation, fence or generation', () => {
  const db = new DatabaseSync(':memory:');
  try {
    installGuardedSchema(db, durableSchema);
    const prepare = db.prepare.bind(db);
    const generation = randomUUID();
    const { identity, data, plan, compact, groups } = draft(generation);
    for (const wrong of [
      { ...identity, digest: '0'.repeat(64) },
      { ...identity, sequence: 2 },
      { ...identity, count: 2 },
      { ...identity, bytes: identity.bytes + 1 },
    ]) {
      expect(() => canonicalDurableInput(wrong, [quote])).toThrow('DURABLE_INPUT_REJECTED');
    }
    expect(() =>
      canonicalDurableInput(identity, [{ ...quote, conditions: ['x'.repeat(8193)] }]),
    ).toThrow();
    expect(
      db.prepare("UPDATE durable_intent SET phase='EXECUTING' WHERE slot=1").run().changes,
    ).toBe(0);
    db.exec('BEGIN');
    db.prepare('INSERT INTO durable_generation VALUES (1,1,?,0,0)').run(generation);
    reserveDurable(prepare, identity, data, plan, compact, groups);
    db.exec('ROLLBACK');
    expect(inspectDurable(prepare).intent).toBeNull();
    db.exec('BEGIN');
    db.prepare('INSERT INTO durable_generation VALUES (1,1,?,0,0)').run(generation);
    expect(() => {
      reserveDurable(
        prepare,
        { ...identity, generation: randomUUID() },
        data,
        plan,
        compact,
        groups,
      );
    }).toThrow();
    reserveDurable(prepare, identity, data, plan, compact, groups);
    db.exec('COMMIT');
    expect(inspectDurable(prepare).intent).toMatchObject({
      phase: 'RESERVED',
      digest: identity.digest,
      seal: plan.seal,
    });
    expect(() => {
      reserveDurable(prepare, identity, data, plan, compact, groups);
    }).toThrow();
    expect(() => {
      db.exec("UPDATE durable_intent SET phase='EXECUTING',plan='different'");
    }).toThrow('DURABLE_TRANSITION_REJECTED');
    expect(
      db.prepare("UPDATE durable_intent SET phase='EXECUTING' WHERE batch=?").run(randomUUID())
        .changes,
    ).toBe(0);
    db.exec("BEGIN; UPDATE durable_intent SET phase='EXECUTING'; COMMIT");
    expect(inspectDurable(prepare).intent?.phase).toBe('EXECUTING');
    expect(() => {
      db.exec('UPDATE durable_generation SET covered_epoch=1');
    }).toThrow('DURABLE_PINNED');
    expect(() => {
      db.exec("UPDATE durable_intent SET phase='EXECUTING'");
    }).toThrow('DURABLE_TRANSITION_REJECTED');
    expect(() => {
      db.exec('DELETE FROM durable_input');
    }).toThrow('DURABLE_PINNED');
    expect(() => {
      db.exec('DELETE FROM durable_intent');
    }).toThrow('DURABLE_PINNED');
    expect(() =>
      db.prepare('UPDATE durable_generation SET generation=?').run(randomUUID()),
    ).toThrow('DURABLE_PINNED');
  } finally {
    db.close();
  }
});

const attested = process.platform === 'win32' && process.version === walRuntimePin.node;
const actual = test.runIf(attested);
const entry = new URL('../../src/infrastructure/persistence/child-entry.ts', import.meta.url);
const fixture = () => mkdtempSync(join(realpathSync.native(tmpdir()), 'td-w01-w03c'));
function launch(
  directory: string,
  cut?: string,
  fail = false,
  history?: number,
  seedLatest = false,
  compiledBarrier = false,
  rejectLiveWitness = false,
) {
  const addon = process.env.TD_QUALIFICATION_OWNER_ADDON;
  if (!addon) throw new Error('Missing qualification addon');
  const marker = join(directory, 'barrier');
  const source = `
    import {runPersistenceChild} from ${JSON.stringify(compiledBarrier ? new URL('../../dist/infrastructure/persistence/child-entry.js', import.meta.url).href : entry.href)};
    import {writeFileSync} from 'node:fs';
    import {createHash} from 'node:crypto';
    import {DatabaseSync} from 'node:sqlite';
    const history = ${JSON.stringify(history ?? null)};
    const ready = '2026-12-04T14:00:00.000000000Z';
    let preparations=0, commits=[], measure=false, contradictWitness=false;
    const proto=DatabaseSync.prototype, prepare=proto.prepare, exec=proto.exec;
    const input = ${JSON.stringify(quote)};
    await runPersistenceChild(process.argv.slice(1), undefined, {
      ...(history === null ? {} : {
        durableCondition: {symbol:'SPY',threshold:'11'},
        durableBootstrap(apply) {
          const command=(table,after)=>({table,after,operation:'INSERT',input:null,before:null});
          apply([command('sessions',['fixture',ready,ready,null,null]),
            command('gaps',[1,'SPY','trade',ready,null,'disconnected','disconnected',ready,null,null,1])]);
          for(let offset=0;offset<history;offset+=64)
            apply(Array.from({length:Math.min(64,history-offset)},(_,i)=>{
              const id='historical-'+String(offset+i), event={...input,id,identity:id};
              return command('observations',[id,id,event.symbol,event.kind,event.observedAt,event.receivedAt,
                JSON.stringify(event),'HISTORY_ONLY','SESSION_NOT_CURRENT',1]);
            }));
          if (${String(seedLatest)}) apply([command('latest',['SPY','quote',input.observedAt,JSON.stringify(input),0])]);
          proto.prepare=function(sql){
            if(measure) preparations++;
            const statement=prepare.call(this,sql);
            if (${String(rejectLiveWitness)} && sql.includes('FROM durable_intent WHERE slot=1')) {
              const get=statement.get.bind(statement);
              statement.get=(...args)=>{
                const row=get(...args);
                if(!contradictWitness || !row) return row;
                const plan=JSON.parse(row.plan);
                plan.witnesses.find(w=>w[0]==='latest')[4][2]='2026-12-04T14:01:00Z';
                row.plan=JSON.stringify(plan);
                row.binding=createHash('sha256').update(JSON.stringify([
                  row.version,row.protocol,row.generation,row.sequence,row.digest,row.count,row.bytes,
                  row.batch,row.seal,row.plan,row.lossGroups,
                ])).digest('hex');
                return row;
              };
            }
            return statement;
          };
          proto.exec=function(sql){
            const start=performance.now();try{return exec.call(this,sql)}finally{
              if(measure&&sql==='COMMIT')commits.push(performance.now()-start);
            }
          };
        },
        durableMeasured(metrics) {
          measure=false;
          writeFileSync(${JSON.stringify(join(directory, 'sample.json'))}, JSON.stringify({...metrics,preparations,commits,rss:process.memoryUsage.rss()}));
        }
      }),
      durableBarrier(phase) {
        if(phase==='BEFORE_RESERVATION') measure=true;
        if (phase !== ${JSON.stringify(cut ?? '')}) return;
        if (${String(rejectLiveWitness)}) {
          contradictWitness=true;
          return;
        }
        if (${String(fail)}) throw new Error('injected guarded rollback');
        writeFileSync(${JSON.stringify(marker)},phase);
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)),0,0,30000);
      }
    });`;
  const processes: ReturnType<typeof spawn>[] = [];
  const host = new PersistenceChildController(
    { directory, addon, executable: process.execPath, durableQualification: true },
    () => undefined,
    {
      launch({ executable, args, cwd, env }) {
        const child = spawn(
          executable,
          [
            ...(compiledBarrier ? [] : ['--import', 'tsx']),
            '--input-type=module',
            '--eval',
            source,
            '--',
            ...args,
          ],
          { cwd, env, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] },
        );
        processes.push(child);
        return child;
      },
      schedule(callback, ms) {
        const timeout = setTimeout(callback, ms);
        return () => {
          clearTimeout(timeout);
        };
      },
    },
  );
  return {
    host,
    marker,
    child: () => {
      const child = processes.at(-1);
      if (!child) throw new Error('Missing child');
      return child;
    },
  };
}
async function until(predicate: () => boolean) {
  for (let i = 0; i < 2400; i++) {
    if (predicate()) return;
    await delay(5);
  }
  throw new Error('Durable barrier timeout');
}
async function start(host: PersistenceChildController) {
  expect(host.start()).toBe(true);
  await until(() => host.state === 'READY' || host.state === 'FAILED');
  expect(host.state, host.failure).toBe('READY');
}
async function stop(host: PersistenceChildController) {
  host.stop();
  await until(() => !host.awaitingExit);
}
function inspect(directory: string) {
  const db = new DatabaseSync(join(directory, 'market-monitor.qualification.db'), {
    readOnly: true,
  });

  try {
    return {
      ...inspectDurable(db.prepare.bind(db)),
      rows: db.prepare('SELECT count(*) AS n FROM observations').get()?.n,
      effects: db.prepare('SELECT count(*) AS n FROM guard_journal').get()?.n,
      catalog: db.prepare('SELECT count(*) AS n FROM guard_catalog').get()?.n,
      permits: db.prepare('SELECT count(*) AS n FROM guard_permit').get()?.n,
      losses: db.prepare('SELECT count(*) AS n FROM observation_losses').get()?.n,
    };
  } finally {
    db.close();
  }
}

actual(
  'W03C compiled child preserves atomic effects and outcome evidence without retiring host accounting',
  async () => {
    const compiled = new URL(
      '../../dist/infrastructure/persistence/child-controller.js',
      import.meta.url,
    );
    const { PersistenceChildController: Controller } = (await import(compiled.href)) as {
      PersistenceChildController: typeof PersistenceChildController;
    };
    const directory = fixture();
    const addon = process.env.TD_QUALIFICATION_OWNER_ADDON;
    if (!addon) throw new Error('Missing qualification addon');
    const host = new Controller({
      directory,
      addon,
      executable: process.execPath,
      durableQualification: true,
    });
    try {
      await start(host);
      expect(host.admitObservation(quote)).toBe('ACCEPTED');
      await until(() => host.observationStatus.durablePinned || host.state === 'FAILED');
      expect(host.observationStatus).toMatchObject({
        durablePinned: true,
        childReceived: 1,
        syntheticCompleted: 0n,
      });
      await stop(host);
      expect(host.state).toBe('STOPPED');
      const record = inspect(directory);
      expect(record.intent?.phase).toBe('EFFECTS');
      expect(record.intent?.outcomes).toContain(quote.id);
      expect(record.permits).toBe(0);
    } finally {
      if (host.awaitingExit) await stop(host);
      rmSync(directory, { recursive: true });
    }
  },
  15_000,
);

actual(
  'W03C matches the reference for guarded observations, recovery gap and condition effects',
  async () => {
    const directory = fixture();
    const { host } = launch(directory, undefined, false, 0);
    const ready = '2026-12-04T14:00:00.000000000Z';
    const normalized = normalizeFrame(
      decodeFrame(
        '[{"T":"t","S":"SPY","i":1,"x":"V","p":10,"s":1,"c":[],"z":"B","t":"2026-12-04T14:02:00Z"},{"T":"t","S":"SPY","i":2,"x":"V","p":12,"s":1,"c":[],"z":"B","t":"2026-12-04T14:02:01Z"}]',
      ),
      new Set(['SPY']),
      'fixture',
      '2026-12-04T14:02:02Z',
    ).observations;
    const first = normalized[0];
    if (!first) throw new Error('Missing differential observation');
    const batch = [...normalized, first];
    const config = {
      ...loadMonitorConfig(loadProviderConfig({}), { MARKET_STREAM_SYMBOLS: 'SPY' }),
      condition: { symbol: 'SPY', threshold: '11' },
    };
    try {
      await start(host);
      for (const input of batch) expect(host.admitObservation(input)).toBe('ACCEPTED');
      await until(() => host.observationStatus.durablePinned || host.state === 'FAILED');
      expect(host.observationStatus.durablePinned, host.failure).toBe(true);
      await stop(host);
      const record = inspect(directory);
      expect(record.coveredEpoch).toBe(1);
      expect(record.intent?.outcomes).toContain('batch_duplicate');
      await withReceiptMonitorFixture(
        config,
        ({ path, reopen }) => {
          const store = reopen();
          store.sessionStarted('fixture', ready);
          store.sessionReady('fixture', ready);
          store.invalidate(['SPY'], 'disconnected', ready, 'trade', undefined);
          const ref = store.receiptFixture;
          if (!ref) throw new Error('Missing reference');
          const generation = ref.activate();
          ref.reserve(generation, 1, batch);
          expect(ref.commit(generation, 1, batch)).toMatchObject({
            accepted: 2,
            duplicates: 1,
            conditions: 1,
          });
          const reference = new DatabaseSync(path, { readOnly: true });
          const candidate = new DatabaseSync(join(directory, 'market-monitor.qualification.db'), {
            readOnly: true,
          });
          try {
            for (const sql of [
              'SELECT id,identity,symbol,kind,received,eligibility,eligibility_reason,eligibility_policy_version FROM observations ORDER BY id',
              "SELECT symbol,kind,resumed,recovered_session,recovery_boundary FROM gaps WHERE kind='trade'",
              'SELECT trigger_id,detected,symbol,direction FROM conditions',
              'SELECT symbol,kind,observed,uncertain FROM latest',
            ])
              expect(candidate.prepare(sql).all()).toEqual(reference.prepare(sql).all());
          } finally {
            reference.close();
            candidate.close();
          }
        },
        () => ready,
      );
    } finally {
      if (host.awaitingExit) await stop(host);
      rmSync(directory, { recursive: true });
    }
    const historicalDirectory = fixture();
    const historical = launch(historicalDirectory, undefined, false, 1, true);
    try {
      await start(historical.host);
      expect(
        historical.host.admitObservation({
          ...quote,
          id: 'different-delivery',
          identity: 'historical-0',
        }),
      ).toBe('ACCEPTED');
      expect(
        historical.host.admitObservation({
          ...quote,
          observedAt: '2026-12-04T14:01:00Z',
          receivedAt: '2026-12-04T14:01:01Z',
        }),
      ).toBe('ACCEPTED');
      await until(
        () => historical.host.observationStatus.durablePinned || historical.host.state === 'FAILED',
      );
      expect(historical.host.observationStatus.durablePinned, historical.host.failure).toBe(true);
      await stop(historical.host);
      const stored = inspect(historicalDirectory);
      expect(stored.intent?.outcomes).toContain('prior_duplicate');
      expect(stored.effects).toBe(2);
      const replacement = await compiled(historicalDirectory);
      await start(replacement);
      expect(replacement.observationStatus.durablePinned).toBe(true);
      await stop(replacement);
      expect(inspect(historicalDirectory)).toEqual(stored);
    } finally {
      if (historical.host.awaitingExit) await stop(historical.host);
      rmSync(historicalDirectory, { recursive: true });
    }
    if (process.env.TD_W03C_MEASURE === '1') await measureFixtures();
  },
  60_000,
);

async function measureFixtures() {
  for (const history of [1000, 10000]) {
    const directory = fixture();
    const { host } = launch(directory, undefined, false, history, true);
    const lag = monitorEventLoopDelay({ resolution: 10 });
    try {
      await start(host);
      lag.enable();
      for (let i = 0; i < 100; i++) {
        const observedAt = new Date(Date.parse('2026-12-04T14:03:00Z') + i).toISOString();
        expect(
          host.admitObservation({
            ...quote,
            id: 'item-' + String(i),
            identity: 'item-' + String(i),
            observedAt,
            receivedAt: observedAt,
          }),
        ).toBe('ACCEPTED');
      }
      await until(() => host.observationStatus.durablePinned || host.state === 'FAILED');
      expect(host.observationStatus.durablePinned, host.failure).toBe(true);
      const transport = host.observationStatus.lastBatch;
      await stop(host);
      const evidence = inspect(directory);
      console.info('W03C diagnostic sample', {
        history,
        transport,
        journal: evidence.effects,
        planBytes: Buffer.byteLength(evidence.intent?.plan ?? ''),
        inputBytes: evidence.intent?.bytes,
        hostRss: process.memoryUsage.rss(),
        hostP99Ms: lag.percentile(99) / 1e6,
        child: JSON.parse(readFileSync(join(directory, 'sample.json'), 'utf8')) as unknown,
      });
    } finally {
      lag.disable();
      if (host.awaitingExit) await stop(host);
      rmSync(directory, { recursive: true });
    }
  }
}

actual(
  'W03C durably pins each process-cut boundary and refuses replacement execution',
  async () => {
    for (const [cut, phase, rows] of [
      ['BEFORE_RESERVATION', undefined, 0],
      ['IN_RESERVATION', undefined, 0],
      ['RESERVED', 'RESERVED', 0],
      ['EXECUTING', 'EXECUTING', 0],
      ['IN_EFFECTS', 'EXECUTING', 0],
      ['EFFECTS', 'EFFECTS', 1],
    ] as const) {
      const directory = fixture();
      const first = launch(directory, cut);
      const second = launch(directory);
      try {
        await start(first.host);
        expect(first.host.admitObservation(quote)).toBe('ACCEPTED');
        await until(() => existsSync(first.marker) || first.host.state === 'FAILED');
        expect(existsSync(first.marker), first.host.failure).toBe(true);
        const exit = once(first.child(), 'exit');
        expect(first.child().kill('SIGKILL')).toBe(true);
        expect(await exit).toEqual([null, 'SIGKILL']);
        await until(() => !first.host.awaitingExit);
        const before = inspect(directory);
        expect(before.intent?.phase).toBe(phase);
        expect(before).toMatchObject({ rows, effects: rows, catalog: rows, permits: 0 });
        if (phase)
          expect(before.intent).toMatchObject({
            sequence: 1,
            count: 1,
            digest: first.host.observationStatus.uncertainBatch?.identity.digest,
          });
        await start(second.host);
        expect(second.host.observationStatus.durablePinned).toBe(Boolean(phase));
        if (phase) expect(second.host.admitObservation(quote)).toBe('UNAVAILABLE');
        await stop(second.host);
        expect(second.host.state).toBe('STOPPED');
        expect(inspect(directory)).toEqual(before);
      } finally {
        if (first.host.awaitingExit) first.child().kill('SIGKILL');
        if (second.host.awaitingExit) second.child().kill('SIGKILL');
        await until(() => !first.host.awaitingExit && !second.host.awaitingExit);
        rmSync(directory, { recursive: true });
      }
    }
  },
  30_000,
);

actual(
  'W03C diagnostics preserve host accounting and guarded failure retains the execution fence',
  async () => {
    for (const failed of [false, true]) {
      const directory = fixture();
      const fixtureChild = launch(directory, failed ? 'IN_EFFECTS' : undefined, failed);
      const { host } = fixtureChild;
      try {
        await start(host);
        expect(host.admitObservation(quote)).toBe('ACCEPTED');
        if (failed) await until(() => !host.awaitingExit);
        else {
          await until(() => host.observationStatus.durablePinned);
          expect(host.observationStatus).toMatchObject({
            childReceived: 1,
            syntheticCompleted: 0n,
            uncertain: 0n,
          });
          expect(host.admitObservation({ ...quote, id: 'forbidden' })).toBe('UNAVAILABLE');
          await stop(host);
          expect(host.state).toBe('STOPPED');
        }
        expect(host.observationStatus).toMatchObject({ syntheticCompleted: 0n, uncertain: 1n });
        const stored = inspect(directory);
        expect(stored.intent?.phase).toBe(failed ? 'EXECUTING' : 'EFFECTS');
        expect(stored.rows).toBe(failed ? 0 : 1);
        expect(stored.effects).toBe(stored.rows);
      } finally {
        if (host.awaitingExit) fixtureChild.child().kill('SIGKILL');
        await until(() => !host.awaitingExit);
        rmSync(directory, { recursive: true });
      }
    }
  },
  15_000,
);

const contradictoryReservations = [
  'missing outcome',
  'extra outcome',
  'wrong outcome order',
  'wrong input count',
  'invalid JSON',
  'wrong plan structure',
  'wrong plan identity',
  'wrong plan seal',
  'missing groups',
  'extra groups',
  'wrong group membership',
  'duplicate group attribution',
] as const;
type Contradiction = (typeof contradictoryReservations)[number];

function contradictory(record: ReturnType<typeof draft>, problem: Contradiction) {
  const compact = JSON.parse(record.compact) as {
    outcomes: { inputHash: string }[];
    effects: unknown[];
  };
  const groups = JSON.parse(record.groups) as { groups: { ordinals: number[] }[] };
  const first = compact.outcomes[0];
  const group = groups.groups[0];
  if (!first || !group) throw new Error('Missing test evidence');
  const candidate = { ...record };
  switch (problem) {
    case 'missing outcome':
      compact.outcomes = [];
      compact.effects = [];
      candidate.plan = sealPlan(candidate.plan.batch, [], []);
      break;
    case 'extra outcome':
      compact.outcomes.push(first);
      break;
    case 'wrong outcome order':
      first.inputHash = '0'.repeat(64);
      break;
    case 'wrong input count':
      candidate.identity = { ...candidate.identity, count: 2 };
      break;
    case 'invalid JSON':
      return { ...candidate, compact: 'not-json' };
    case 'wrong plan structure':
      return { ...candidate, compact: '{"version":3,"effects":[]}' };
    case 'wrong plan identity':
      candidate.plan = { ...candidate.plan, batch: randomUUID() };
      break;
    case 'wrong plan seal':
      candidate.plan = { ...candidate.plan, seal: '0'.repeat(64) };
      break;
    case 'missing groups':
      groups.groups = [];
      break;
    case 'extra groups':
      groups.groups.push({ ...group, ordinals: [] });
      break;
    case 'wrong group membership':
      group.ordinals = [1];
      break;
    case 'duplicate group attribution':
      group.ordinals = [0, 0];
      break;
  }
  return { ...candidate, compact: JSON.stringify(compact), groups: JSON.stringify(groups) };
}

test('W03C rejects self-consistently bound contradictory reservations before writing', () => {
  const db = new DatabaseSync(':memory:');
  try {
    installGuardedSchema(db, durableSchema);
    const prepare = db.prepare.bind(db);
    const record = draft();
    db.exec('BEGIN');
    prepare('INSERT INTO durable_generation VALUES (1,1,?,0,0)').run(record.identity.generation);
    for (const problem of contradictoryReservations) {
      const bad = contradictory(record, problem);
      expect(() => {
        reserveDurable(prepare, bad.identity, bad.data, bad.plan, bad.compact, bad.groups);
      }, problem).toThrow();
      expect(prepare('SELECT count(*) AS n FROM durable_intent').get()?.n, problem).toBe(0);
      expect(prepare('SELECT count(*) AS n FROM durable_input').get()?.n, problem).toBe(0);
    }
    db.exec('ROLLBACK');
    expect(inspectDurable(prepare).intent).toBeNull();
  } finally {
    db.close();
  }
});

function writeRawReservation(db: DatabaseSync, bad: ReturnType<typeof draft>, version = 3) {
  const { generation, sequence, digest, count, bytes } = bad.identity;
  const { batch, seal } = bad.plan;
  const binding = createHash('sha256')
    .update(
      JSON.stringify([
        version,
        2,
        generation,
        sequence,
        digest,
        count,
        bytes,
        batch,
        seal,
        bad.compact,
        bad.groups,
      ]),
    )
    .digest('hex');
  db.exec('BEGIN IMMEDIATE');
  db.prepare('INSERT INTO durable_generation VALUES(1,1,?,0,0)').run(generation);
  db.prepare(
    "INSERT INTO durable_intent VALUES(1,?, ?,?,2,?,?,?,?,?,?,?,?,'RESERVED',NULL,NULL,NULL)",
  ).run(
    version,
    generation,
    sequence,
    digest,
    count,
    bytes,
    batch,
    seal,
    bad.compact,
    bad.groups,
    binding,
  );
  db.prepare('INSERT INTO durable_input VALUES(0,1,?)').run(bad.data);
  db.exec('COMMIT');
}

function compiled(directory: string) {
  const addon = process.env.TD_QUALIFICATION_OWNER_ADDON;
  if (!addon) throw new Error('Missing qualification addon');
  const entry = new URL(
    '../../dist/infrastructure/persistence/child-controller.js',
    import.meta.url,
  );
  return import(entry.href).then(
    ({
      PersistenceChildController: Controller,
    }: {
      PersistenceChildController: typeof PersistenceChildController;
    }) =>
      new Controller({
        directory,
        addon,
        executable: process.execPath,
        durableQualification: true,
      }),
  );
}

actual(
  'W03C fresh compiled child rejects and preserves contradictory reservation and loss-group evidence',
  async () => {
    for (const problem of [
      'missing outcome',
      'wrong input count',
      'invalid JSON',
      'wrong group membership',
    ] as const) {
      const directory = fixture();
      const initial = await compiled(directory);
      const replacement = await compiled(directory);
      const path = join(directory, 'market-monitor.qualification.db');
      try {
        await start(initial);
        await stop(initial);
        const bad = contradictory(draft(), problem);
        const db = new DatabaseSync(path);
        try {
          writeRawReservation(db, bad);
          expect(db.prepare('PRAGMA quick_check').get()?.quick_check).toBe('ok');
        } finally {
          db.close();
        }
        const capture = () => readFileSync(path);
        const before = capture();
        expect(replacement.start()).toBe(true);
        await until(() => replacement.state === 'FAILED' && !replacement.awaitingExit);
        expect(replacement.state, problem).toBe('FAILED');
        expect(replacement.failure, problem).toBe('DATABASE_REJECTED');
        expect(replacement.admitObservation(quote)).toBe('UNAVAILABLE');
        expect(capture()).toEqual(before);
      } finally {
        if (initial.awaitingExit) await stop(initial);
        if (replacement.awaitingExit) await stop(replacement);
        rmSync(directory, { recursive: true });
      }
    }
  },
  25_000,
);

actual(
  'W03C compiled child accepts exactly 60 loss groups and rejects 61 before reservation',
  async () => {
    for (const count of [60, 61]) {
      const directory = fixture();
      const host = await compiled(directory);
      try {
        await start(host);
        const size = 61;
        for (let i = 0; i < size; i++) {
          expect(
            host.admitObservation({
              ...quote,
              id: 'item-' + String(i),
              identity: 'item-' + String(i),
              symbol: 'S' + String(i % count),
              receivedAt: i === 60 ? '2026-12-04T14:00:02Z' : quote.receivedAt,
            }),
          ).toBe('ACCEPTED');
        }
        if (count === 60) {
          await until(() => host.observationStatus.durablePinned || host.state === 'FAILED');
          expect(host.observationStatus.durablePinned, host.failure).toBe(true);
          expect(host.observationStatus.childReceived).toBe(61);
          await stop(host);
        } else {
          await until(() => !host.awaitingExit);
          expect(host.state).toBe('FAILED');
          expect(host.failure).toBe('DATABASE_REJECTED');
        }
        const record = inspect(directory);
        expect(record.intent?.phase).toBe(count === 60 ? 'EFFECTS' : undefined);
        expect(record.rows).toBe(count === 60 ? 61 : 0);
        expect(record.effects).toBe(record.rows);
        expect(record.catalog).toBe(record.rows);
        expect(record.losses).toBe(0);
        expect(host.observationStatus).toMatchObject({
          admitted: 61n,
          uncertain: 61n,
          syntheticCompleted: 0n,
        });
        if (count === 60) {
          const evidence = JSON.parse(record.intent?.lossGroups ?? '') as {
            version: number;
            groups: {
              symbol: string;
              count: number;
              ordinals: number[];
              latestReceivedAt: string;
            }[];
          };
          expect(evidence.version).toBe(1);
          expect(evidence.groups).toHaveLength(60);
          expect(evidence.groups[0]).toMatchObject({
            symbol: 'S0',
            count: 2,
            ordinals: [0, 60],
            latestReceivedAt: '2026-12-04T14:00:02Z',
          });
          const members = evidence.groups.flatMap((g) => g.ordinals).sort((a, b) => a - b);
          expect(members).toEqual(Array.from({ length: 61 }, (_, i) => i));
          const replacement = await compiled(directory);
          try {
            await start(replacement);
            expect(replacement.observationStatus.durablePinned).toBe(true);
            expect(replacement.admitObservation(quote)).toBe('UNAVAILABLE');
            await stop(replacement);
            expect(inspect(directory)).toEqual(record);
          } finally {
            if (replacement.awaitingExit) await stop(replacement);
          }
        }
      } finally {
        if (host.awaitingExit) await stop(host);
        rmSync(directory, { recursive: true });
      }
    }
  },
  20_000,
);

test('W03C bounds persisted reservation values before inspecting contradictory metadata', () => {
  for (const problem of [
    'version',
    'phase',
    'plan bytes',
    'plan type',
    'group bytes',
    'input bytes',
    'input type',
  ] as const) {
    const db = new DatabaseSync(':memory:');
    try {
      // The corrupt fixture deliberately bypasses table constraints. The
      // production projection and validation statements remain unchanged.
      installGuardedSchema(db, durableSchema.replaceAll(') STRICT;', ');'));
      db.exec(
        'PRAGMA ignore_check_constraints=ON; DROP TRIGGER durable_input_append; DROP TRIGGER durable_input_fixed_update; DROP TRIGGER durable_intent_transition;',
      );
      const record = draft();
      writeRawReservation(db, record, problem === 'version' ? 999 : 3);
      switch (problem) {
        case 'version':
          break;
        case 'phase':
          db.exec("UPDATE durable_intent SET tx='11111111-1111-4111-8111-111111111111'");
          break;
        case 'plan bytes':
          db.prepare('UPDATE durable_intent SET plan=?').run('é'.repeat(131073));
          break;
        case 'plan type':
          db.exec('UPDATE durable_intent SET plan=zeroblob(32)');
          break;
        case 'group bytes':
          db.prepare('UPDATE durable_intent SET loss_groups=?').run('é'.repeat(49153));
          break;
        case 'input bytes':
          db.exec('UPDATE durable_input SET data=zeroblob(8193)');
          break;
        case 'input type':
          db.exec("UPDATE durable_input SET data='not blob'");
          break;
      }
      const prepare = db.prepare.bind(db);
      let projected: unknown = undefined;
      expect(
        () =>
          inspectDurable((sql) => {
            const stmt = prepare(sql);
            if (
              (problem === 'input type' || problem === 'input bytes') &&
              sql.includes('FROM durable_input ORDER BY ordinal')
            )
              projected = stmt.all()[0]?.data;
            if (sql.includes('FROM durable_intent WHERE slot=1')) {
              if (problem === 'plan bytes' || problem === 'plan type') projected = stmt.get()?.plan;
              if (problem === 'group bytes') projected = stmt.get()?.lossGroups;
            }
            return stmt;
          }),
        problem,
      ).toThrow();
      if (problem !== 'version' && problem !== 'phase') expect(projected, problem).toBeNull();
    } finally {
      db.close();
    }
  }
});

test('W03C binds planner-consumed witness fields to their original image commitments', () => {
  const prior = JSON.parse(encodeObservation(quote)) as typeof quote;
  const trade = normalizeFrame(
    decodeFrame(
      '[{"T":"t","S":"SPY","i":2,"x":"V","p":12,"s":1,"c":[],"z":"B","t":"2026-12-04T14:04:00Z"}]',
    ),
    new Set(['SPY']),
    'fixture',
    '2026-12-04T14:04:01Z',
  ).observations[0];
  if (!trade) throw new Error('Missing trade');
  const input = [{ ...prior, id: 'new-delivery' }, trade];
  const ready = '2026-12-04T13:58:00.000000000Z';
  const images = {
    sessions: ['fixture', ready, ready, null, null],
    observations: [
      prior.id,
      prior.identity,
      prior.symbol,
      prior.kind,
      prior.observedAt,
      prior.receivedAt,
      encodeObservation(prior),
      'HISTORY_ONLY',
      'SESSION_NOT_CURRENT',
      1,
    ],
    conditions: ['prior-condition', prior.id, prior.receivedAt, 'SPY', 'UP'],
    latest: [
      'SPY',
      'trade',
      prior.observedAt,
      encodeObservation({ ...trade, observedAt: prior.observedAt }),
      0,
    ],
    gaps: [1, 'SPY', 'trade', ready, null, 'disconnected', 'disconnected', ready, null, null, 1],
    condition_state: ['SPY', '11', -1, 1],
  } as const;
  const events: [number, string][] = [];
  const witnesses = new Map<string, unknown[]>();
  const policy = { symbol: 'SPY', threshold: '11' };
  const result = planObservations(
    input,
    (table, key, lookup = 'key') => {
      const image =
        table === 'observation_losses' ||
        (table === 'observations' && (lookup !== 'identity' || key[0] !== prior.identity)) ||
        (lookup === 'key' && table === 'conditions') ||
        (lookup === 'originator' && key[0] !== prior.id)
          ? null
          : images[table];
      const token = JSON.stringify([table, lookup, key]);
      if (!witnesses.has(token))
        witnesses.set(token, [
          table,
          lookup,
          key,
          image && hashDurableImage(table, image),
          discloseWitness(table, image),
        ]);
      return image;
    },
    policy,
    (ordinal) => {
      const id = randomUUID();
      events.push([ordinal, id]);
      return id;
    },
  );
  const plan = sealPlan(randomUUID(), result.effects, result.outcomes, hashDurableImage);
  const compact = compactDurablePlan(plan, events, [...witnesses.values()], policy);
  const { identity } = encodeDispatch(process.pid, randomUUID(), 1, input.map(encodeObservation));
  const data = canonicalDurableInput(identity, input);
  const groups = durableLossGroups(
    JSON.parse(data.toString()) as Parameters<typeof durableLossGroups>[0],
  );
  const db = new DatabaseSync(':memory:');
  try {
    installGuardedSchema(db, durableSchema);
    const prepare = db.prepare.bind(db);
    db.exec('BEGIN');
    prepare('INSERT INTO durable_generation VALUES(1,1,?,0,0)').run(identity.generation);
    for (const [table, index, value] of [
      ['latest', 0, 'QQQ'],
      ['latest', 1, 'quote'],
      ['latest', 2, '2026-12-04T14:01:00Z'],
      ['latest', 3, 'A'.repeat(43) + '='],
      ['latest', 4, 1],
      ['observations', 0, 'different-id'],
      ['observations', 7, 'RECEIPT_BEFORE_SESSION_READY'],
      ['sessions', 2, '2026-12-04T13:59:00.000000000Z'],
      ['gaps', 7, '2026-12-04T13:59:00.000000000Z'],
      ['condition_state', 2, 1],
      ['conditions', 1, 'different-origin'],
    ] as const) {
      const bad = JSON.parse(compact) as {
        witnesses: [string, string, unknown[], string | null, unknown[] | null][];
      };
      const witness = bad.witnesses.find((row) => row[0] === table && row[4] !== null);
      if (!witness?.[4]) throw new Error('Missing positive witness ' + table);
      witness[4][index] = value;
      expect(() => {
        reserveDurable(prepare, identity, data, plan, JSON.stringify(bad), groups);
      }, table).toThrow();
      expect(prepare('SELECT count(*) AS n FROM durable_intent').get()?.n).toBe(0);
    }
    for (const malformed of ['identity', 'absence'] as const) {
      const bad = JSON.parse(compact) as {
        witnesses: [string, string, unknown[], string | null, unknown[] | null][];
      };
      const witness = bad.witnesses.find((row) => row[0] === 'latest' && row[4] !== null);
      if (!witness) throw new Error('Missing latest witness');
      if (malformed === 'identity') witness[2] = ['foreign', 'trade'];
      else witness[4] = null;
      expect(() => {
        reserveDurable(prepare, identity, data, plan, JSON.stringify(bad), groups);
      }).toThrow();
    }
    reserveDurable(prepare, identity, data, plan, compact, groups);
    db.exec('COMMIT');
    expect(inspectDurable(prepare).intent?.phase).toBe('RESERVED');
  } finally {
    db.close();
  }
});

actual(
  'W03C compiled replacement rejects a resealed contradictory latest witness in all pinned phases',
  async () => {
    for (const phase of ['RESERVED', 'EXECUTING', 'EFFECTS'] as const) {
      const directory = fixture();
      const first = launch(directory, phase, false, 0, true, true);
      const path = join(directory, 'market-monitor.qualification.db');
      try {
        await start(first.host);
        expect(
          first.host.admitObservation({
            ...quote,
            observedAt: '2026-12-04T14:02:00Z',
            receivedAt: '2026-12-04T14:02:01Z',
          }),
        ).toBe('ACCEPTED');
        await until(() => existsSync(first.marker) || !first.host.awaitingExit);
        expect(existsSync(first.marker)).toBe(true);
        const exit = once(first.child(), 'exit');
        expect(first.child().kill('SIGKILL')).toBe(true);
        expect(await exit).toEqual([null, 'SIGKILL']);
        await until(() => !first.host.awaitingExit);
        expect(first.host.observationStatus).toMatchObject({
          uncertain: 1n,
          syntheticCompleted: 0n,
        });
        const intact = inspect(directory);
        expect(intact.intent?.phase).toBe(phase);
        const valid = await compiled(directory);
        try {
          await start(valid);
          expect(valid.observationStatus.durablePinned).toBe(true);
          expect(valid.admitObservation(quote)).toBe('UNAVAILABLE');
        } finally {
          if (valid.awaitingExit) await stop(valid);
        }
        expect(inspect(directory)).toEqual(intact);
        const db = new DatabaseSync(path);
        try {
          const intent = intact.intent;
          if (!intent) throw new Error('Missing intent');
          expect(db.prepare('SELECT observed FROM latest').get()?.observed).toBe(
            phase === 'EFFECTS' ? '2026-12-04T14:02:00Z' : '2026-12-04T14:00:00Z',
          );
          const changed = JSON.parse(intent.plan) as {
            witnesses: [string, string, unknown[], string | null, unknown[] | null][];
          };
          const latest = changed.witnesses.find((w) => w[0] === 'latest');
          if (!latest?.[4]) throw new Error('Missing latest witness');
          expect(latest[4][2]).toBe('2026-12-04T14:00:00Z');
          latest[4][2] = '2026-12-04T14:01:00Z';
          const compact = JSON.stringify(changed);
          const binding = createHash('sha256')
            .update(
              JSON.stringify([
                intent.version,
                intent.protocol,
                intent.generation,
                intent.sequence,
                intent.digest,
                intent.count,
                intent.bytes,
                intent.batch,
                intent.seal,
                compact,
                intent.lossGroups,
              ]),
            )
            .digest('hex');
          const trigger = db
            .prepare("SELECT sql FROM sqlite_schema WHERE name='durable_intent_transition'")
            .get()?.sql;
          if (typeof trigger !== 'string') throw new Error('Missing fixture trigger');
          db.exec('BEGIN; DROP TRIGGER durable_intent_transition');
          db.prepare('UPDATE durable_intent SET plan=?,binding=?').run(compact, binding);
          db.exec(trigger);
          db.exec('COMMIT');
          expect(db.prepare('PRAGMA quick_check').get()?.quick_check).toBe('ok');
        } finally {
          db.close();
        }
        const before = readFileSync(path);
        const invalid = await compiled(directory);
        try {
          const states: string[] = [];
          // Observe the acceptance boundary while waiting for process exit.
          expect(invalid.start()).toBe(true);
          await until(() => {
            states.push(invalid.state);
            return invalid.state === 'FAILED' && !invalid.awaitingExit;
          });
          expect(states).not.toContain('READY');
          expect(invalid.failure).toBe('DATABASE_REJECTED');
          expect(invalid.admitObservation(quote)).toBe('UNAVAILABLE');
          expect(readFileSync(path)).toEqual(before);
        } finally {
          if (invalid.awaitingExit) await stop(invalid);
        }
      } finally {
        if (first.host.awaitingExit) await stop(first.host);
        rmSync(directory, { recursive: true });
      }
    }
  },
  30_000,
);

actual(
  'W03C rejects contradictory pinned witness evidence before fencing and guarded execution',
  async () => {
    for (const phase of ['RESERVED', 'EXECUTING'] as const) {
      const directory = fixture();
      // Change only the application-visible reservation read at the selected
      // boundary. The real compiled child still owns and operates the database.
      const { host } = launch(directory, phase, false, 0, true, true, true);
      try {
        await start(host);
        expect(
          host.admitObservation({
            ...quote,
            observedAt: '2026-12-04T14:02:00Z',
            receivedAt: '2026-12-04T14:02:01Z',
          }),
        ).toBe('ACCEPTED');
        await until(() => !host.awaitingExit);
        expect(host.failure).toBe('DATABASE_REJECTED');
        expect(host.observationStatus).toMatchObject({ uncertain: 1n, syntheticCompleted: 0n });
        const stored = inspect(directory);
        expect(stored.intent?.phase).toBe(phase);
        expect(stored).toMatchObject({ rows: 0, effects: 0, losses: 0, permits: 0 });
        const replacement = await compiled(directory);
        try {
          await start(replacement);
          expect(replacement.observationStatus.durablePinned).toBe(true);
          expect(replacement.admitObservation(quote)).toBe('UNAVAILABLE');
        } finally {
          if (replacement.awaitingExit) await stop(replacement);
        }
        expect(inspect(directory)).toEqual(stored);
      } finally {
        if (host.awaitingExit) await stop(host);
        rmSync(directory, { recursive: true });
      }
    }
  },
  20_000,
);
