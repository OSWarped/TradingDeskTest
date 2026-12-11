import { ChildProcess, spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { PassThrough, Writable } from 'node:stream';
import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { monitorEventLoopDelay, performance } from 'node:perf_hooks';
import { setTimeout as wait } from 'node:timers/promises';
import { expect, test } from 'vitest';
import { PersistenceChildController } from '../../src/infrastructure/persistence/child-controller.js';
import {
  decodeBatchReply,
  decodeDispatch,
  encodeDispatch,
  encodeObservation,
  observationLimits,
  pipeDecoder,
  type BatchReply,
} from '../../src/infrastructure/persistence/observation-protocol.js';
import { SyntheticObservationQueue } from '../../src/infrastructure/persistence/observation-queue.js';
import { evidenceHash } from '../../src/infrastructure/wal-receipts.js';
import { walRuntimePin } from '../../src/infrastructure/wal-runtime.js';

const generation = randomUUID();
const base = (id: string) => ({
  id,
  correlationId: 'synthetic',
  identity: id,
  sessionId: 'fixture',
  provider: 'synthetic',
  feed: 'fixture',
  symbol: 'SPY',
  observedAt: '2026-12-04T00:00:00Z',
  receivedAt: '2026-12-04T00:00:01Z',
  tape: 'A',
  conditions: ['R'],
});
const quote = (id = '1') => ({
  ...base(id),
  kind: 'quote',
  bid: '101.01',
  ask: '101.02',
  bidSize: '10',
  askSize: '11',
  bidExchange: 'V',
  askExchange: 'V',
});
const trade = (id: string) => ({
  ...base(id),
  kind: 'trade',
  tradeId: id,
  price: '101.01',
  size: '3',
  exchange: 'V',
});
const reply = (
  identity: ReturnType<typeof decodeDispatch>,
  type: BatchReply['type'],
): BatchReply => ({ ...identity, type, decodeUs: 1, rss: 123 });
const decodeFrame = (frame: string) => decodeDispatch(frame.slice(1, -1));
const checkConservation = (status: ReturnType<SyntheticObservationQueue['status']>) => {
  expect(status.admitted).toBe(
    BigInt(status.queued + status.forming + status.inFlight + status.childReceived) +
      status.syntheticCompleted +
      status.abandoned +
      status.rejectedDispatch +
      status.uncertain,
  );
};
const sized = (size: number) => {
  const item = quote();
  item.conditions = [
    'x'.repeat(size - Buffer.byteLength(encodeObservation({ ...item, conditions: [''] }))),
  ];
  return item;
};

test('W02 bounds admission by count, bytes and UTF-8 observation size', () => {
  const count = new SyntheticObservationQueue();
  for (let index = 0; index < observationLimits.queueCount; index++)
    expect(count.admit(quote(), () => true)).toBe('ACCEPTED');
  expect(count.admit(quote(), () => true)).toBe('FULL');
  expect(count.status().backpressure).toBe(true);
  checkConservation(count.status());
  const queue = new SyntheticObservationQueue();
  const max = sized(observationLimits.itemBytes);
  expect(Buffer.byteLength(encodeObservation(max))).toBe(observationLimits.itemBytes);
  expect(queue.admit(sized(observationLimits.itemBytes + 1), () => true)).toBe('INVALID');
  expect(queue.admit({ ...max, conditions: ['é'.repeat(4097)] }, () => true)).toBe('INVALID');
  const multibyte = { ...max, conditions: ['é'.repeat(2000)] };
  expect(queue.admit(multibyte, () => true)).toBe('ACCEPTED');
  expect(queue.admit({ ...quote(), ask: 1 }, () => true)).toBe('INVALID');
  let admitted = 1;
  while (queue.admit(max, () => true) === 'ACCEPTED') admitted++;
  expect(admitted).toBeLessThan(observationLimits.queueCount);
  expect(queue.status().encodedBytes).toBeLessThan(observationLimits.queueBytes);
  expect(queue.status().encodedBytes + observationLimits.itemBytes + 2).toBeGreaterThan(
    observationLimits.queueBytes,
  );
  expect(queue.status().backpressure).toBe(true);
  checkConservation(queue.status());
});

test('W02 blocks getter-triggered nested admission at the exact count and byte boundaries', () => {
  for (const boundary of ['count', 'bytes'] as const) {
    const queue = new SyntheticObservationQueue();
    const available = () => true;
    const itemBytes = observationLimits.itemBytes + 1;
    const fullItems = Math.floor((observationLimits.queueBytes - 1) / itemBytes);
    const count = boundary === 'count' ? observationLimits.queueCount - 1 : fullItems;
    const entry = boundary === 'count' ? quote() : sized(observationLimits.itemBytes);
    for (let i = 0; i < count; i++) expect(queue.admit(entry, available)).toBe('ACCEPTED');
    const last =
      boundary === 'count' ? quote() : sized(observationLimits.queueBytes - 2 - count * itemBytes);
    let nested: string | undefined;
    expect(
      queue.admit(
        {
          ...last,
          get id() {
            nested = queue.admit(quote(), available);
            checkConservation(queue.status());
            expect(queue.status().queued).toBe(count);
            return last.id;
          },
        },
        available,
      ),
    ).toBe('ACCEPTED');
    expect(nested).toBe('UNAVAILABLE');
    const status = queue.status();
    expect(status.queued).toBe(count + 1);
    expect(status.rejectedAdmission).toBe(1n);
    if (boundary === 'bytes') expect(status.encodedBytes + 1).toBe(observationLimits.queueBytes);
    expect(queue.admit(quote(), available)).toBe('FULL');
    checkConservation(queue.status());
  }
});

test('W02 discards failed snapshots and releases the admission guard after a throwing getter', () => {
  const queue = new SyntheticObservationQueue();
  const available = () => true;
  expect(
    queue.admit(
      {
        ...quote(),
        get id() {
          expect(queue.admit(quote('nested'), available)).toBe('UNAVAILABLE');
          throw new Error('synthetic getter failure');
        },
      },
      available,
    ),
  ).toBe('INVALID');
  expect(queue.status()).toMatchObject({
    admitted: 0n,
    queued: 0,
    encodedBytes: 0,
    rejectedAdmission: 2n,
  });
  checkConservation(queue.status());
  const source = quote();
  expect(
    queue.admit(
      {
        ...source,
        get conditions() {
          source.conditions.push('during');
          return source.conditions;
        },
      },
      available,
    ),
  ).toBe('ACCEPTED');
  source.conditions.push('after');
  expect(decodeFrame(queue.dispatch(process.pid, generation)).digest).toBe(
    evidenceHash([{ ...quote(), conditions: ['R', 'during'] }]),
  );
  checkConservation(queue.status());
});

test('W02 forms deterministic immutable FIFO batches within count and byte ceilings', () => {
  const queue = new SyntheticObservationQueue();
  const first = quote('first');
  queue.admit(first, () => true);
  first.id = 'mutated';
  first.conditions.push('changed');
  for (let index = 1; index <= 100; index++) queue.admit(trade(String(index)), () => true);
  const frame = queue.dispatch(process.pid, generation);
  const batch = decodeFrame(frame);
  expect(batch.count).toBe(100);
  expect(batch.digest).toBe(
    evidenceHash([
      quote('first'),
      ...Array.from({ length: 99 }, (_, index) => trade(String(index + 1))),
    ]),
  );
  expect(() => queue.dispatch(process.pid, generation)).toThrow();
  queue.receive(reply(batch, 'BATCH_RECEIVED'));
  expect(queue.status().childReceived).toBe(100);
  expect(queue.status().syntheticCompleted).toBe(0n);
  queue.receive(reply(batch, 'SYNTHETIC_COMPLETION'));
  expect(queue.status().syntheticCompleted).toBe(100n);
  const tail = decodeFrame(queue.dispatch(process.pid, generation));
  expect(tail.sequence).toBe(batch.sequence + 1);
  expect(tail.digest).toBe(evidenceHash([trade('100')]));
  checkConservation(queue.status());
  const large = new SyntheticObservationQueue();
  for (let index = 0; index < 63; index++) large.admit(sized(8192), () => true);
  large.admit(sized(8127), () => true);
  large.admit(quote(), () => true);
  const full = large.dispatch(process.pid, generation);
  expect(decodeFrame(full).bytes).toBe(observationLimits.batchBytes);
  expect(Buffer.byteLength(full)).toBeLessThan(observationLimits.dispatchFrameBytes);
  expect(large.status().queued).toBe(1);
  expect(() => encodeDispatch(process.pid, generation, 1, Array<string>(101).fill('x'))).toThrow();
  expect(() =>
    encodeDispatch(
      process.pid,
      generation,
      1,
      Array<string>(64).fill(encodeObservation(sized(8192))),
    ),
  ).toThrow();
});

test('W02 bounds mixed pipe frames before parsing and rejects invalid UTF-8 and truncation', () => {
  const accepted: string[] = [];
  let rejects = 0;
  const receive = (_kind: string, data: string) => accepted.push(JSON.parse(data) as string);
  const reject = () => {
    rejects++;
  };
  const create = () => pipeDecoder(observationLimits.dispatchFrameBytes, receive, reject);
  const decoder = create();
  decoder.push(Buffer.from('"a'));
  decoder.push(Buffer.from('"'));
  decoder.push(Buffer.from('\n@"b"\n"c"\n'));
  decoder.finish();
  expect(accepted).toEqual(['a', 'b', 'c']);
  const exactBytes = observationLimits.dispatchFrameBytes;
  const exact = Buffer.from('@' + JSON.stringify('x'.repeat(exactBytes - 4)) + '\n');
  expect(exact.length).toBe(exactBytes);
  create().push(exact);
  const oversized = create();
  oversized.push(Buffer.concat([exact.subarray(0, -1), Buffer.from(' \n')]));
  create().push(Buffer.from([64, 34, 0xc0, 34, 10]));
  create().push(Buffer.from('@{broken}\n'));
  const truncated = create();
  truncated.push(Buffer.from('@{"partial":'));
  truncated.finish();
  expect(accepted).toHaveLength(4);
  expect(rejects).toBe(4);
});

test('W02 rejects contradictory replies and conserves interrupted observations', () => {
  const queue = new SyntheticObservationQueue();
  queue.admit(quote(), () => true);
  const batch = decodeFrame(queue.dispatch(process.pid, generation));
  queue.admit(quote('waiting'), () => true);
  const received = reply(batch, 'BATCH_RECEIVED');
  for (const bad of [
    { ...received, generation: randomUUID() },
    { ...received, sequence: 9 },
    { ...received, digest: '0'.repeat(64) },
    { ...received, count: 2 },
    { ...received, bytes: 30 },
    reply(batch, 'SYNTHETIC_COMPLETION'),
  ])
    expect(() => queue.receive(bad)).toThrow();
  expect(() => decodeBatchReply(JSON.stringify({ ...received, type: 'COMMITTED' }))).toThrow();
  expect(queue.receive(received)).toBe('RECEIVED');
  expect(() => queue.receive(received)).toThrow();
  queue.interrupt();
  expect(queue.status()).toMatchObject({
    uncertain: 1n,
    abandoned: 1n,
    syntheticCompleted: 0n,
    uncertainBatch: { identity: batch, lastConfirmed: 'CHILD_RECEIVED' },
  });
  expect(() => queue.receive(reply(batch, 'SYNTHETIC_COMPLETION'))).toThrow();
  queue.interrupt();
  checkConservation(queue.status());
});

const attested = process.platform === 'win32' && process.version === walRuntimePin.node;
const actual = test.runIf(attested);

function controlledPeer() {
  const child = new ChildProcess() as ChildProcessWithoutNullStreams;
  const stdout = new PassThrough();
  let writeCallback: ((error?: Error | null) => void) | undefined;
  const writes: string[] = [];
  const stdin = new Writable({
    highWaterMark: 1,
    write(chunk: Buffer, _encoding: BufferEncoding, callback: (error?: Error | null) => void) {
      writes.push(chunk.toString());
      writeCallback = callback;
    },
  });
  Object.assign(child, { pid: 42, stdout, stdin, stderr: new PassThrough(), kill: () => true });
  const timers = new Map<number, () => void>();
  let identity = '';
  const host = new PersistenceChildController(
    { executable: process.execPath, directory: '', addon: '' },
    () => undefined,
    {
      launch({ args }) {
        identity = args[0] ?? '';
        return child;
      },
      schedule(callback, ms) {
        timers.set(ms, callback);
        return () => {
          timers.delete(ms);
        };
      },
    },
  );
  const message = (type: string, messageGeneration = identity) => {
    stdout.write(JSON.stringify({ v: 1, pid: 42, generation: messageGeneration, type }) + '\n');
  };
  host.start();
  for (const type of ['ATTESTING', 'ACQUIRING_OWNERSHIP', 'RECOVERING', 'READY']) message(type);
  return {
    host,
    writes,
    timers,
    message,
    reply(type: 'BATCH_RECEIVED' | 'SYNTHETIC_COMPLETION') {
      const batch = decodeFrame(writes[0] ?? '');
      stdout.write('@' + JSON.stringify({ ...reply(batch, type), pid: 42 }) + '\n');
    },
    settleWrite() {
      writeCallback?.();
    },
    exit() {
      child.emit('exit', 0);
      child.emit('close', 0);
    },
  };
}

test('W02 rechecks lifecycle eligibility when validation triggers shutdown or fencing', () => {
  for (const mode of ['shutdown', 'fence'] as const) {
    const { host, message, settleWrite, exit } = controlledPeer();
    host.admitObservation(quote('waiting'));
    expect(
      host.admitObservation({
        ...quote(),
        get id() {
          if (mode === 'shutdown') host.stop();
          else message('READY');
          return 'late';
        },
      }),
    ).toBe('UNAVAILABLE');
    expect(host.observationStatus).toMatchObject({
      admitted: 1n,
      abandoned: 1n,
      queued: 0,
      rejectedAdmission: 1n,
      encodedBytes: 0,
    });
    checkConservation(host.observationStatus);
    if (mode === 'shutdown') {
      settleWrite();
      message('SHUTDOWN_COMPLETE');
    }
    exit();
    expect(host.state).toBe(mode === 'shutdown' ? 'STOPPED' : 'FAILED');
  }
});

test('W02 rejects illegal shutdown acknowledgements and distinguishes zero exits from graceful completion', async () => {
  for (const mode of [
    'before',
    'pending-write',
    'duplicate',
    'stale',
    'missing',
    'no-work',
    'settled-work',
    'timeout',
  ] as const) {
    const peer = controlledPeer();
    const { host, message, reply, settleWrite, exit, timers, writes } = peer;
    if (mode === 'pending-write' || mode === 'settled-work' || mode === 'timeout') {
      host.admitObservation(quote());
      timers.get(observationLimits.flushMs)?.();
      expect(host.observationStatus.inFlight).toBe(1);
    }
    if (mode !== 'before') host.stop();
    if (mode === 'pending-write' || mode === 'settled-work') {
      reply('BATCH_RECEIVED');
      reply('SYNTHETIC_COMPLETION');
      expect(host.observationStatus.syntheticCompleted).toBe(1n);
      expect(host.observationStatus.pendingWrites).toBe(1);
      expect(writes).toHaveLength(1);
      if (mode === 'settled-work') {
        settleWrite();
        await new Promise<void>((resolve) => setImmediate(resolve));
        expect(writes[1]).toContain('SHUTDOWN');
      }
    }
    if (mode === 'timeout') {
      host.stop();
      timers.get(5000)?.();
      expect(host.observationStatus.uncertain).toBe(1n);
      expect(host.failure).toBe('DEADLINE');
    } else if (mode !== 'missing') {
      if (mode === 'duplicate' || mode === 'stale' || mode === 'no-work' || mode === 'settled-work')
        settleWrite();
      message('SHUTDOWN_COMPLETE', mode === 'stale' ? randomUUID() : undefined);
      if (mode === 'duplicate') message('SHUTDOWN_COMPLETE');
    }
    exit();
    const graceful = mode === 'no-work' || mode === 'settled-work';
    expect(host.state, mode).toBe(graceful ? 'STOPPED' : 'FAILED');
    if (!graceful)
      expect(host.failure, mode).toBe(
        mode === 'timeout'
          ? 'DEADLINE'
          : mode === 'missing'
            ? 'UNEXPECTED_EXIT'
            : 'PROTOCOL_REJECTED',
      );
    checkConservation(host.observationStatus);
  }
});

actual(
  'W02 compiled host rejects unsolicited shutdown acknowledgement with unresolved work and an actual zero exit',
  async () => {
    const compiled = new URL(
      '../../dist/infrastructure/persistence/child-controller.js',
      import.meta.url,
    );
    const { PersistenceChildController: Controller } = (await import(compiled.href)) as {
      PersistenceChildController: typeof PersistenceChildController;
    };
    const source = `
    const generation = process.argv[1];
    const send = type => process.stdout.write(JSON.stringify({v:1,pid:process.pid,generation,type})+'\\n');
    for (const type of ['ATTESTING','ACQUIRING_OWNERSHIP','RECOVERING','READY']) send(type);
    let input = '';
    process.stdin.on('data', chunk => {
      input += chunk;
      const end = input.indexOf('\\n');
      if (end < 0) return;
      if (input[0] !== '@' || JSON.parse(input.slice(1,end)).type !== 'BATCH_DISPATCH') process.exit(19);
      send('SHUTDOWN_COMPLETE');
      process.stdout.end(() => process.exit(0));
    });
  `;
    const children: ChildProcessWithoutNullStreams[] = [];
    const finishes: Promise<unknown>[] = [];
    const host = new Controller(
      { executable: process.execPath, directory: 'unused', addon: 'unused' },
      () => undefined,
      {
        launch({ executable, args, cwd, env }) {
          const child = spawn(executable, ['-e', source, '--', ...args], {
            cwd,
            env,
            stdio: ['pipe', 'pipe', 'pipe'],
          });
          children.push(child);
          finishes.push(once(child, 'close'));
          return child;
        },
        schedule(callback, ms) {
          const timer = setTimeout(callback, ms);
          return () => {
            clearTimeout(timer);
          };
        },
      },
    );
    try {
      await start(host);
      const original = children[0];
      if (!original) throw new Error('Missing first child');
      // Deliver the faulty reply after the real exit event so fencing cannot change its exit code.
      original.stdout.pause();
      const exited = once(original, 'exit');
      host.admitObservation(quote('unresolved'));
      await until(() => host.observationStatus.inFlight === 1);
      host.stop();
      expect(await exited).toEqual([0, null]);
      original.stdout.resume();
      await until(() => !host.awaitingExit);
      expect(host.state).toBe('FAILED');
      expect(host.failure).toBe('PROTOCOL_REJECTED');
      const status = host.observationStatus;
      expect(status).toMatchObject({
        uncertain: 1n,
        syntheticCompleted: 0n,
        uncertainBatch: {
          identity: { count: 1, sequence: 1, digest: evidenceHash([quote('unresolved')]) },
          lastConfirmed: 'DISPATCH_ATTEMPTED',
        },
      });
      checkConservation(status);
      await start(host);
      expect(host.admitObservation(quote())).toBe('UNAVAILABLE');
      expect(host.observationStatus.uncertainBatch).toEqual(status.uncertainBatch);
    } finally {
      const child = children.at(-1);
      if (host.awaitingExit) child?.kill('SIGKILL');
      await Promise.allSettled(finishes);
    }
  },
  20_000,
);

const entry = new URL('../../src/infrastructure/persistence/child-entry.ts', import.meta.url);
type Mode =
  'normal' | 'blocked' | 'rejected' | 'failed' | 'terminated' | 'executed-exit' | 'sync-blocked';
async function processFixture(
  mode: Mode,
  run: (
    host: PersistenceChildController,
    child: () => ChildProcessWithoutNullStreams,
    records: () => number,
  ) => Promise<void>,
) {
  const addon = process.env.TD_QUALIFICATION_OWNER_ADDON;
  if (!addon) throw new Error('Missing attested addon');
  const directory = mkdtempSync(join(realpathSync.native(tmpdir()), 'td-w01-'));
  let current: ChildProcessWithoutNullStreams | undefined;
  const closes: Promise<unknown>[] = [];
  let executions = 0;
  const host = new PersistenceChildController(
    { executable: process.execPath, directory, addon },
    () => undefined,
    {
      launch({ args, executable, env, cwd }) {
        const source = `
          import { runPersistenceChild } from ${JSON.stringify(entry.href)};
          import { setTimeout } from 'node:timers/promises';
          import { DatabaseSync } from 'node:sqlite';
          const mode = ${JSON.stringify(mode)};
          await runPersistenceChild(process.argv.slice(1), undefined, {
            accept: () => mode !== 'rejected',
            execute: async () => {
              process.stderr.write('executed\\n');
              if (mode === 'blocked') await setTimeout(1500);
              if (mode === 'failed') throw new Error('synthetic');
              if (mode === 'terminated') await new Promise(() => {});
              if (mode === 'executed-exit') process.exit(17);
              if (mode === 'sync-blocked') {
                const db = new DatabaseSync(':memory:');
                try {
                  db.prepare('WITH RECURSIVE c(n) AS (VALUES(0) UNION ALL SELECT n+1 FROM c WHERE n<100000000) SELECT sum(n) FROM c').get();
                } finally { db.close(); }
              }
            },
          });
        `;
        const child = spawn(
          executable,
          ['--import', 'tsx', '--input-type=module', '--eval', source, '--', ...args],
          {
            stdio: ['pipe', 'pipe', 'pipe'],
            windowsHide: true,
            env,
            cwd,
          },
        );
        child.stderr.on('data', (data: Buffer) => {
          executions += data.toString().split('executed\n').length - 1;
        });
        closes.push(once(child, 'close'));
        current = child;
        return child;
      },
      schedule(callback, duration) {
        const timer = setTimeout(callback, duration);
        return () => {
          clearTimeout(timer);
        };
      },
    },
  );
  try {
    await run(
      host,
      () => {
        if (!current) throw new Error('Missing child');
        return current;
      },
      () => executions,
    );
  } finally {
    if (host.awaitingExit) current?.kill('SIGKILL');
    await Promise.allSettled(closes);
    rmSync(directory, { recursive: true });
  }
}

async function until(predicate: () => boolean, timeout = 6000) {
  const deadline = performance.now() + timeout;
  while (!predicate()) {
    if (performance.now() >= deadline) throw new Error('Synthetic lifecycle barrier timed out');
    await wait(2);
  }
}
async function start(host: PersistenceChildController) {
  expect(host.start()).toBe(true);
  await until(() => host.state === 'READY' || host.state === 'FAILED');
  expect(host.state, host.failure).toBe('READY');
}

actual(
  'W02 sends paced and burst synthetic observations through the actual child and records transport metrics',
  async () => {
    await processFixture('normal', async (host) => {
      await start(host);
      const delay = monitorEventLoopDelay({ resolution: 10 });
      delay.enable();
      const launched = performance.now();
      try {
        const ticks = process.env.TD_W02_LONG_SAMPLE === '1' ? 300 : 40;
        for (let tick = 0; tick < ticks; tick++) {
          if (tick > 0) await wait(Math.max(0, launched + tick * 100 - performance.now()));
          for (let item = 0; item < 12; item++)
            expect(host.admitObservation(trade(String(tick * 12 + item)))).toBe('ACCEPTED');
        }
        await until(() => host.observationStatus.syntheticCompleted === BigInt(ticks * 12));
        const pacedMs = performance.now() - launched;
        for (let item = 0; item < 250; item++)
          expect(host.admitObservation(sized(8192))).toBe('ACCEPTED');
        await until(() => host.observationStatus.syntheticCompleted === BigInt(ticks * 12 + 250));
        const status = host.observationStatus;
        checkConservation(status);
        expect(status.uncertain).toBe(0n);
        expect(status.pendingWrites).toBe(0);
        console.info('W02 synthetic transport sample', {
          pacedMs,
          pacedObservations: ticks * 12,
          elapsedMs: performance.now() - launched,
          childBatch: status.lastBatch,
          hostRss: process.memoryUsage.rss(),
          queueHighWater: status.queueHighWater,
          maxResidenceMs: status.maxResidenceMs,
          eventLoopP99Ms: delay.percentile(99) / 1e6,
          eventLoopMaxMs: delay.max / 1e6,
        });
        host.stop();
        await until(() => !host.awaitingExit);
        expect(host.state).toBe('STOPPED');
      } finally {
        delay.disable();
      }
    });
  },
  45_000,
);

actual(
  'W02 preserves uncertainty when synthetic work exits before its terminal acknowledgement',
  async () => {
    await processFixture('executed-exit', async (host, child, executions) => {
      await start(host);
      host.admitObservation(quote());
      await until(() => !host.awaitingExit);
      expect(child().exitCode).toBe(17);
      expect(executions()).toBe(1);
      expect(host.observationStatus).toMatchObject({ uncertain: 1n, syntheticCompleted: 0n });
      checkConservation(host.observationStatus);
    });
  },
);

type TransportFault =
  | 'no-read'
  | 'partial-exit'
  | 'close-write'
  | 'duplicate'
  | 'unknown'
  | 'stale'
  | 'durable'
  | 'malformed'
  | 'drop-terminal';
async function transportFault(mode: TransportFault) {
  const source = `
    const generation = process.argv[1];
    const mode = ${JSON.stringify(mode)};
    const send = (type) => process.stdout.write(JSON.stringify({v:1,pid:process.pid,generation,type})+'\\n');
    for (const type of ['ATTESTING','ACQUIRING_OWNERSHIP','RECOVERING','READY']) send(type);
    const keepAlive = setInterval(() => {}, 1000);
    if (mode !== 'no-read' && mode !== 'close-write') {
      let pending = '';
      process.stdin.on('data',(chunk)=>{
        if (mode === 'partial-exit') process.exit(18);
        pending += chunk;
        if (!pending.includes('\\n')) return;
        const {items,type,...id}=JSON.parse(pending.slice(1,pending.indexOf('\\n')));
        let value={...id,pid:process.pid,type:'BATCH_RECEIVED',decodeUs:1,rss:1};
        if (mode==='unknown') value.sequence++;
        if (mode==='stale') value.generation='00000000-0000-4000-8000-000000000000';
        if (mode==='durable') value.type='COMMITTED';
        if (mode==='malformed') process.stdout.write('@{invalid}\\n');
        else {
          const frame='@'+JSON.stringify(value)+'\\n';
          process.stdout.write(mode==='duplicate' ? frame+frame : frame);
        }
      });
    }
  `;
  let child: ChildProcessWithoutNullStreams | undefined;
  let closed: Promise<unknown> | undefined;
  const host = new PersistenceChildController(
    { executable: process.execPath, directory: 'unused', addon: 'unused' },
    () => undefined,
    {
      launch({ executable, args, env, cwd }) {
        child = spawn(executable, ['-e', source, '--', ...args], {
          env,
          cwd,
          stdio: ['pipe', 'pipe', 'pipe'],
        });
        closed = once(child, 'close');
        if (mode === 'close-write') {
          const original = child.stdin.write.bind(child.stdin);
          child.stdin.write = ((...parameters: Parameters<typeof original>) => {
            child?.stdin.destroy();
            return original(...parameters);
          }) as typeof child.stdin.write;
        }
        return child;
      },
      schedule(callback, duration) {
        const timer = setTimeout(callback, duration);
        return () => {
          clearTimeout(timer);
        };
      },
    },
  );
  try {
    await start(host);
    const items = mode === 'no-read' || mode === 'partial-exit' ? 100 : 1;
    const input = sized(8192);
    for (let i = 0; i < items; i++) host.admitObservation(input);
    if (mode === 'no-read') {
      expect(host.observationStatus).toMatchObject({
        inFlight: 63,
        pendingWrites: 1,
        transportBackpressure: true,
      });
      expect(child?.kill('SIGKILL')).toBe(true);
    }
    if (mode === 'drop-terminal') await until(() => host.observationStatus.childReceived === 1);
    await until(() => !host.awaitingExit);
    checkConservation(host.observationStatus);
    expect(host.observationStatus.syntheticCompleted).toBe(0n);
    expect(host.observationStatus.uncertain).toBeGreaterThan(0n);
    expect(host.observationStatus.pendingWrites).toBe(0);
    if (mode === 'partial-exit') expect(child?.exitCode).toBe(18);
    else if (mode === 'close-write') expect(host.failure).toBe('DISCONNECTED');
    else if (mode === 'drop-terminal') expect(host.failure).toBe('DEADLINE');
    else if (mode !== 'no-read') expect(host.failure).toBe('PROTOCOL_REJECTED');
  } finally {
    if (host.awaitingExit) child?.kill('SIGKILL');
    await closed;
  }
}

test('W02 bounds actual pipe backpressure, partial transmission and write failure', async () => {
  for (const mode of ['no-read', 'partial-exit', 'close-write'] as const)
    await transportFault(mode);
}, 15_000);

test('W02 fences malformed, stale, duplicate, unknown and durable acknowledgements on the pipe', async () => {
  for (const mode of [
    'malformed',
    'stale',
    'duplicate',
    'unknown',
    'durable',
    'drop-terminal',
  ] as const)
    await transportFault(mode);
}, 15_000);

actual(
  'W02 carries uncertainty across actual process exit and fences dispatch after replacement',
  async () => {
    await processFixture('terminated', async (host, child) => {
      await start(host);
      expect(host.admitObservation(quote())).toBe('ACCEPTED');
      await until(() => host.observationStatus.childReceived === 1);
      host.admitObservation(quote('queued'));
      expect(host.start()).toBe(false);
      expect(child().kill('SIGKILL')).toBe(true);
      await until(() => !host.awaitingExit);
      expect(child().signalCode).toBe('SIGKILL');
      expect(host.observationStatus).toMatchObject({
        uncertain: 1n,
        abandoned: 1n,
        syntheticCompleted: 0n,
      });
      await start(host);
      expect(host.admitObservation(quote('other'))).toBe('UNAVAILABLE');
      host.stop();
      await until(() => !host.awaitingExit);
      checkConservation(host.observationStatus);
    });
  },
  20_000,
);

actual(
  'W02 abandons queued work explicitly and settles one received batch during shutdown',
  async () => {
    await processFixture('blocked', async (host) => {
      await start(host);
      host.admitObservation(quote());
      await until(() => host.observationStatus.childReceived === 1);
      for (let index = 0; index < 2050; index++) host.admitObservation(sized(8192));
      expect(host.observationStatus.rejectedAdmission).toBeGreaterThan(0n);
      expect(host.observationStatus.backpressure).toBe(true);
      host.stop();
      expect(host.admitObservation(quote())).toBe('UNAVAILABLE');
      await until(() => !host.awaitingExit);
      expect(host.state).toBe('STOPPED');
      expect(host.observationStatus).toMatchObject({
        syntheticCompleted: 1n,
        uncertain: 0n,
        queued: 0,
      });
      expect(host.observationStatus.abandoned).toBeGreaterThan(0n);
      checkConservation(host.observationStatus);
    });
  },
  20_000,
);

actual(
  'W02 distinguishes explicit rejection from uncertainty after synthetic failure',
  async () => {
    for (const mode of ['rejected', 'failed'] as const) {
      await processFixture(mode, async (host, _child, executions) => {
        await start(host);
        host.admitObservation(quote());
        if (mode === 'failed') {
          await until(() => !host.awaitingExit);
          expect(host.observationStatus.uncertain).toBe(1n);
        } else {
          await until(() => host.observationStatus.rejectedDispatch === 1n);
          expect(executions()).toBe(0);
          host.stop();
          await until(() => !host.awaitingExit);
        }
        checkConservation(host.observationStatus);
        expect(host.observationStatus.syntheticCompleted).toBe(0n);
      });
    }
  },
  20_000,
);

actual(
  'W02 child refuses duplicate and contradictory dispatches without repeated execution',
  async () => {
    for (const corrupt of [false, true]) {
      await processFixture('normal', async (host, child, executions) => {
        await start(host);
        host.admitObservation(quote());
        await until(() => host.observationStatus.syntheticCompleted === 1n);
        const generation = child().spawnargs.at(-4);
        if (!generation) throw new Error('Missing generation');
        child().stdin.write(
          encodeDispatch(process.pid, generation, 1, [
            encodeObservation(quote(corrupt ? 'other' : '1')),
          ]).frame,
        );
        await until(() => !host.awaitingExit);
        expect(host.failure).toBe('PROTOCOL_REJECTED');
        expect(executions()).toBe(1);
        checkConservation(host.observationStatus);
      });
    }
  },
  20_000,
);

actual(
  'W02 rejects wrong dispatch generation, sequence and digest before synthetic execution',
  async () => {
    for (const fault of ['generation', 'sequence', 'digest'] as const) {
      await processFixture('normal', async (host, child, executions) => {
        await start(host);
        const actualGeneration = child().spawnargs.at(-4);
        if (!actualGeneration) throw new Error('Missing generation');
        const { identity, frame } = encodeDispatch(
          process.pid,
          fault === 'generation' ? randomUUID() : actualGeneration,
          fault === 'sequence' ? 2 : 1,
          [encodeObservation(quote())],
        );
        child().stdin.write(
          fault === 'digest' ? frame.replace(identity.digest, '0'.repeat(64)) : frame,
        );
        await until(() => !host.awaitingExit);
        expect(host.failure).toBe('PROTOCOL_REJECTED');
        expect(executions()).toBe(0);
      });
    }
  },
  20_000,
);

actual(
  'W02 keeps an in-flight outcome uncertain and blocks replacement after failed termination',
  async () => {
    await processFixture('sync-blocked', async (host, child) => {
      await start(host);
      host.admitObservation(quote());
      await until(() => host.observationStatus.childReceived === 1);
      const process = child();
      const kill = process.kill.bind(process);
      process.kill = () => false;
      try {
        process.stdout.destroy(new Error('synthetic pipe cut'));
        await until(() => host.failure === 'TERMINATION_UNCONFIRMED');
        expect(host.awaitingExit).toBe(true);
        expect(host.start()).toBe(false);
        expect(host.observationStatus.uncertain).toBe(1n);
        expect(host.admitObservation(quote())).toBe('UNAVAILABLE');
      } finally {
        process.kill = kill;
        expect(kill('SIGKILL')).toBe(true);
        await until(() => !host.awaitingExit);
      }
      checkConservation(host.observationStatus);
    });
  },
  20_000,
);
