import { ChildProcess, spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import {
  copyFileSync,
  existsSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { monitorEventLoopDelay, performance } from 'node:perf_hooks';
import { fileURLToPath } from 'node:url';
import { afterEach, expect, test } from 'vitest';
import {
  encodeLifecycle,
  lifecycleDecoder,
  lifecycleDeadlines,
  lifecycleFrameBytes,
  PersistenceChildController,
  type LifecycleState,
} from '../../src/infrastructure/persistence/child-controller.js';
import { walRuntimePin } from '../../src/infrastructure/wal-runtime.js';

const entry = new URL('../../src/infrastructure/persistence/child-entry.ts', import.meta.url);
const addon = process.env.TD_QUALIFICATION_OWNER_ADDON;
const reference = process.version === walRuntimePin.node && process.platform === 'win32';
const nativeTest = test.runIf(reference);
const fixtureDirectories: string[] = [];
const exits: { process: ChildProcessWithoutNullStreams; closed: Promise<void> }[] = [];

function fixture(): string {
  const directory = mkdtempSync(join(realpathSync.native(tmpdir()), 'td-w01-'));
  fixtureDirectories.push(directory);
  return directory;
}

afterEach(async () => {
  const children = exits.splice(0);
  for (const { process: child } of children)
    if (child.exitCode === null && child.signalCode === null) forceKill(child);
  await Promise.all(children.map(({ closed }) => closed));
  for (const directory of fixtureDirectories.splice(0)) rmSync(directory, { recursive: true });
}, 15_000);

const forceKill = (child: ChildProcessWithoutNullStreams) =>
  ChildProcess.prototype.kill.call(child, 'SIGKILL');

function harness(
  directory: string,
  config: {
    executable?: string;
    script?: string;
    fakeTime?: boolean;
    failKill?: boolean;
  } = {},
) {
  let child: ChildProcessWithoutNullStreams | undefined;
  let timer: { run: () => void; milliseconds: number } | undefined;
  const history: LifecycleState[] = [];
  const host = new PersistenceChildController(
    {
      directory,
      addon: addon ?? join(directory, 'wal_owner.node'),
      executable: config.executable ?? process.execPath,
    },
    () => history.push(host.state),
    {
      launch({ args, executable, cwd, env }) {
        const command = config.script
          ? ['--import', 'tsx', '--input-type=module', '--eval', config.script, '--', ...args]
          : ['--import', 'tsx', fileURLToPath(entry), ...args];
        const launched = spawn(executable, command, {
          stdio: ['pipe', 'pipe', 'pipe'],
          windowsHide: true,
          cwd,
          env,
        });
        child = launched;
        exits.push({
          process: launched,
          closed: new Promise((resolve) => launched.once('close', resolve)),
        });
        if (config.failKill) launched.kill = () => false;
        return launched;
      },
      schedule(run, milliseconds) {
        if (!config.fakeTime) {
          const timeout = setTimeout(run, milliseconds);
          return () => {
            clearTimeout(timeout);
          };
        }
        const next = { run, milliseconds };
        timer = next;
        return () => {
          if (timer === next) timer = undefined;
        };
      },
    },
  );
  return {
    host,
    history,
    get child() {
      if (!child) throw new Error('child not spawned');
      return child;
    },
    expire(milliseconds: number) {
      expect(timer?.milliseconds).toBe(milliseconds);
      timer?.run();
    },
  };
}

const waitFor = (predicate: () => boolean) =>
  new Promise<void>((resolve, reject) => {
    const deadline = performance.now() + 8_000;
    const poll = () => {
      try {
        if (predicate()) resolve();
        else if (performance.now() >= deadline) reject(new Error('Lifecycle barrier timed out'));
        else setImmediate(poll);
      } catch (error) {
        reject(error instanceof Error ? error : new Error('Lifecycle assertion failed'));
      }
    };
    poll();
  });
const waitReady = (host: PersistenceChildController) =>
  waitFor(() => {
    if (host.state === 'FAILED' || host.state === 'FENCED') throw new Error(host.failure);
    return host.state === 'READY';
  });
const waitExit = (host: PersistenceChildController) => waitFor(() => !host.awaitingExit);

async function compiledController() {
  // Qualification builds the entry before running these default-launch tests.
  const compiled = new URL(
    '../../dist/infrastructure/persistence/child-controller.js',
    import.meta.url,
  );
  const module = (await import(compiled.href)) as {
    PersistenceChildController: typeof PersistenceChildController;
  };
  return module.PersistenceChildController;
}

nativeTest(
  'W01 launches the attested executable from an immutable compiled launch specification',
  async () => {
    const legacy = process.env.TD_QUALIFICATION_LEGACY_NODE;
    if (!legacy || !addon) throw new Error('Missing qualification inputs');
    const controller = await compiledController();
    const runtime = fixture();
    const approved = fixture();
    const alternate = fixture();
    const executable = join(runtime, 'node.exe');
    const unsupported = join(runtime, 'unsupported.exe');
    copyFileSync(process.execPath, executable);
    copyFileSync(legacy, unsupported);
    const options = { executable, directory: approved, addon };
    const oldTemp = process.env.TEMP;
    let mutated = false;
    const host = new controller(options, () => {
      if (host.state !== 'STARTING') return;
      options.executable = unsupported;
      options.directory = alternate;
      options.addon = join(alternate, 'missing.node');
      process.env.TEMP = alternate;
      mutated = true;
    });
    try {
      expect(host.start()).toBe(true);
      await waitReady(host);
      expect(mutated).toBe(true);
      // READY requires the compiled child's independent executable and SQLite attestation.
      expect(existsSync(join(approved, 'market-monitor.qualification.db'))).toBe(true);
      expect(existsSync(join(alternate, 'market-monitor.owner'))).toBe(false);
    } finally {
      if (oldTemp === undefined) delete process.env.TEMP;
      else process.env.TEMP = oldTemp;
      host.stop();
      await waitExit(host);
    }
    expect(host.state).toBe('STOPPED');
  },
  20_000,
);

nativeTest(
  'W01 rejects Windows executable extension resolution before the compiled controller spawns',
  async () => {
    const legacy = process.env.TD_QUALIFICATION_LEGACY_NODE;
    if (!legacy || !addon) throw new Error('Missing qualification inputs');
    const controller = await compiledController();
    const runtime = fixture();
    const directory = fixture();
    const executable = join(runtime, 'reference');
    copyFileSync(process.execPath, executable);
    copyFileSync(legacy, executable + '.exe');
    const states: LifecycleState[] = [];
    const host = new controller({ executable, directory, addon }, () => states.push(host.state));
    try {
      expect(host.start()).toBe(false);
      expect(states).toEqual(['FAILED']);
      expect(host.failure).toBe('SPAWN_FAILED');
      expect(host.awaitingExit).toBe(false);
      expect(existsSync(join(directory, 'market-monitor.owner'))).toBe(false);
      expect(existsSync(join(directory, 'market-monitor.qualification.db'))).toBe(false);
    } finally {
      host.stop();
      await waitExit(host);
    }
  },
  20_000,
);

test('W01 rejects ambiguous Windows executable paths before preflight', () => {
  for (const executable of [
    'node.exe',
    '.\\node.exe',
    '\\node.exe',
    'C:node.exe',
    'C:\\runtime\\node',
    'C:\\runtime.\\node.exe',
    'C:\\runtime\\..\\node.exe',
    'C:\\runtime\\node.exe:stream.exe',
    'C:\\runtime\\CON.exe',
  ]) {
    const host = new PersistenceChildController({ executable, directory: '', addon: '' });
    expect(host.start()).toBe(false);
    expect(host.failure).toBe('SPAWN_FAILED');
  }
});

test('W01 freezes launch arguments and uses the same specification for verification and spawn', async () => {
  let checked: object | undefined;
  let same = false;
  let rejectedArgumentMutation = false;
  const host = new PersistenceChildController(
    { executable: process.execPath, directory: 'synthetic-directory', addon: 'synthetic-addon' },
    () => undefined,
    {
      verifyExecutable(specification) {
        checked = specification;
        rejectedArgumentMutation = !Reflect.set(specification.args, 2, 'changed-directory');
        expect(Object.isFrozen(specification.env)).toBe(true);
        expect(Object.isFrozen(specification)).toBe(true);
        return Promise.resolve(true);
      },
      launch(specification) {
        same = checked === specification;
        expect(specification.args[2]).toBe('synthetic-directory');
        throw new Error('Synthetic launch failure');
      },
      schedule: () => () => undefined,
    },
  );
  expect(host.start()).toBe(true);
  await waitFor(() => host.state === 'FAILED');
  expect(same).toBe(true);
  expect(rejectedArgumentMutation).toBe(true);
  expect(host.failure).toBe('SPAWN_FAILED');
});

test.runIf(!reference)(
  'W01 rejects the installed runtime before touching the fixture',
  async () => {
    const directory = fixture();
    const { host, history } = harness(directory);
    expect(host.start()).toBe(true);
    await waitExit(host);
    expect(history).toContain('ATTESTING');
    expect(history).not.toContain('ACQUIRING_OWNERSHIP');
    expect(host.failure).toBe('RUNTIME_REJECTED');
    expect(existsSync(join(directory, 'market-monitor.owner'))).toBe(false);
    expect(existsSync(join(directory, 'market-monitor.qualification.db'))).toBe(false);
  },
);

nativeTest(
  'W01 attests the separate executable and rejects an unsupported selected executable',
  async () => {
    const executable = process.env.TD_QUALIFICATION_LEGACY_NODE;
    if (!executable) throw new Error('Missing installed runtime path');
    const directory = fixture();
    const { host } = harness(directory, { executable });
    host.start();
    await waitExit(host);
    expect(host.failure).toBe('RUNTIME_REJECTED');
    expect(existsSync(join(directory, 'market-monitor.owner'))).toBe(false);
  },
);

nativeTest(
  'W01 verifies startup transitions, graceful shutdown and explicit replacement',
  async () => {
    const { host, history } = harness(fixture());
    const started = performance.now();
    host.start();
    await waitReady(host);
    const startupMs = performance.now() - started;
    expect(history).toEqual([
      'STARTING',
      'ATTESTING',
      'ACQUIRING_OWNERSHIP',
      'RECOVERING',
      'READY',
    ]);
    const shutdown = performance.now();
    host.stop();
    host.stop();
    expect(host.start()).toBe(false);
    await waitExit(host);
    expect(history.slice(-2)).toEqual(['STOPPING', 'STOPPED']);
    console.info('W01 startup/shutdown milliseconds', {
      startup: startupMs,
      shutdown: performance.now() - shutdown,
    });
    expect(host.start()).toBe(true);
    await waitReady(host);
    host.stop();
    await waitExit(host);
    expect(host.state).toBe('STOPPED');
  },
);

nativeTest('W01 handles stop immediately after launch and during attestation', async () => {
  for (const immediately of [true, false]) {
    const { host, history } = harness(fixture());
    host.start();
    if (!immediately) await waitFor(() => history.includes('ATTESTING'));
    host.stop();
    await waitExit(host);
    expect(history).not.toContain('READY');
    expect(host.state).toBe('STOPPED');
  }
});

nativeTest(
  'W01 rejects an unauthorized namespace and leaves synthetic operational files untouched',
  async () => {
    const directory = join(fixture(), '..');
    const { host } = harness(directory);
    host.start();
    await waitExit(host);
    expect(host.failure).toBe('PATH_REJECTED');
    const valid = fixture();
    const synthetic = join(valid, 'market-monitor.db');
    writeFileSync(synthetic, 'synthetic marker');
    const denied = harness(synthetic);
    denied.host.start();
    await waitExit(denied.host);
    expect(denied.host.failure).toBe('PATH_REJECTED');
    expect(existsSync(join(valid, 'market-monitor.owner'))).toBe(false);
    expect(readFileSync(synthetic, 'utf8')).toBe('synthetic marker');
  },
);

nativeTest(
  'W01 chooses one simultaneous owner and reacquires after actual unexpected termination',
  async () => {
    const directory = fixture();
    const left = harness(directory);
    const right = harness(directory);
    left.host.start();
    right.host.start();
    await waitFor(
      () =>
        [left, right].some(({ host }) => host.state === 'READY') &&
        [left, right].some(({ host }) => host.state === 'FAILED'),
    );
    const [owner, contender] = left.host.state === 'READY' ? [left, right] : [right, left];
    expect(contender.host.failure).toBe('OWNER_REJECTED');
    expect(forceKill(owner.child)).toBe(true);
    await waitExit(owner.host);
    expect(owner.host.state).toBe('FAILED');
    expect(owner.child.signalCode).toBe('SIGKILL');
    expect(contender.host.start()).toBe(true);
    await waitReady(contender.host);
    contender.host.stop();
    await waitExit(contender.host);
  },
);

const synchronousWork = (iterations: number) => `
  import { DatabaseSync } from 'node:sqlite';
  import { runPersistenceChild } from ${JSON.stringify(entry.href)};
  await runPersistenceChild(process.argv.slice(1), () => {
    const db = new DatabaseSync(':memory:');
    try {
      db.prepare('WITH RECURSIVE c(n) AS (VALUES(0) UNION ALL SELECT n+1 FROM c WHERE n < ${String(iterations)}) SELECT sum(n) FROM c').get();
    } finally { db.close(); }
  });
`;

nativeTest(
  'W01 retains native ownership after disconnection and failed termination until actual exit',
  async () => {
    const directory = fixture();
    const owner = harness(directory, {
      fakeTime: true,
      failKill: true,
      script: synchronousWork(100_000_000),
    });
    owner.host.start();
    await waitFor(() => owner.host.state === 'RECOVERING');
    owner.child.stdout.destroy(new Error('synthetic transport cut'));
    await waitFor(() => owner.host.state === 'FENCED');
    owner.expire(lifecycleDeadlines.exitConfirmation);
    expect(owner.host.failure).toBe('TERMINATION_UNCONFIRMED');
    expect(owner.host.awaitingExit).toBe(true);
    expect(owner.host.start()).toBe(false);
    const contender = harness(directory);
    contender.host.start();
    await waitExit(contender.host);
    expect(contender.host.failure).toBe('OWNER_REJECTED');
    expect(forceKill(owner.child)).toBe(true);
    await waitExit(owner.host);
    expect(owner.child.signalCode).toBe('SIGKILL');
    contender.host.start();
    await waitReady(contender.host);
    contender.host.stop();
    await waitExit(contender.host);
  },
);

nativeTest(
  'W01 escalates an expired graceful deadline and confirms actual forced exit',
  async () => {
    const owner = harness(fixture(), { fakeTime: true, script: synchronousWork(100_000_000) });
    owner.host.start();
    await waitFor(() => owner.host.state === 'RECOVERING');
    owner.host.stop();
    owner.expire(lifecycleDeadlines.shutdown);
    expect(owner.host.state).toBe('FENCED');
    expect(owner.host.start()).toBe(false);
    await waitExit(owner.host);
    expect(owner.child.signalCode).toBe('SIGKILL');
    expect(owner.host.failure).toBe('DEADLINE');
  },
);

nativeTest('W01 measures host responsiveness during synchronous child SQLite work', async () => {
  const { host, history } = harness(fixture(), { script: synchronousWork(4_000_000) });
  const delay = monitorEventLoopDelay({ resolution: 10 });
  let beats = 0;
  const beat = setInterval(() => {
    if (host.state === 'RECOVERING') beats++;
  }, 10);
  delay.enable();
  try {
    host.start();
    await waitFor(() => history.includes('RECOVERING'));
    const recovering = performance.now();
    await waitReady(host);
    const recoveryMs = performance.now() - recovering;
    const stopping = performance.now();
    host.stop();
    await waitExit(host);
    expect(host.state).toBe('STOPPED');
    expect(beats).toBeGreaterThan(2);
    console.info('W01 isolation sample', {
      beats,
      recoveryMs,
      shutdownMs: performance.now() - stopping,
      hostP99Ms: delay.percentile(99) / 1e6,
      hostMaxMs: delay.max / 1e6,
    });
  } finally {
    delay.disable();
    clearInterval(beat);
  }
});

test.each([
  ['malformed', 'not json with PRIVATE_MARKER\\n'],
  ['oversized', 'X'.repeat(lifecycleFrameBytes + 1)],
  ['unexpected', 'READY'],
  ['stale', 'ATTESTING'],
  ['duplicate', 'ATTESTING'],
  ['wrong-pid', 'ATTESTING'],
  ['wrong-version', 'ATTESTING'],
] as const)('W01 rejects %s lifecycle frames with fixed diagnostics', async (scenario, value) => {
  const generation = '00000000-0000-4000-8000-000000000000';
  const fixtureFrame = encodeLifecycle(generation, 42, 'ATTESTING');
  const script = `
    const gen = process.argv[1];
    const frame = JSON.parse(${JSON.stringify(fixtureFrame)});
    frame.pid = process.pid + ${scenario === 'wrong-pid' ? '1' : '0'};
    frame.v = ${scenario === 'wrong-version' ? '2' : '1'};
    frame.generation = ${scenario === 'stale' ? JSON.stringify(generation) : 'gen'};
    frame.type = ${JSON.stringify(value === 'READY' ? 'READY' : 'ATTESTING')};
    const behavior = ${JSON.stringify(scenario)};
    if (behavior === 'oversized') process.stdout.write('X'.repeat(${String(lifecycleFrameBytes)} + 1));
    else if (behavior === 'malformed') process.stdout.write('not json PRIVATE_MARKER\\n');
    else process.stdout.write((JSON.stringify(frame) + '\\n').repeat(behavior === 'duplicate' ? 2 : 1));
    process.stdin.resume();
  `;
  const { host, history } = harness(fixture(), { script });
  host.start();
  await waitExit(host);
  expect(history).not.toContain('READY');
  expect(host.failure).toBe('PROTOCOL_REJECTED');
});

test('W01 rejects truncated lifecycle frames with fixed diagnostics', () => {
  let received = false;
  let rejected = false;
  const decoder = lifecycleDecoder(
    () => {
      received = true;
    },
    () => {
      rejected = true;
    },
  );
  decoder.push(Buffer.from('{"v":1,"type":"PRIVATE_MARKER"'));
  decoder.finish();
  expect(received).toBe(false);
  expect(rejected).toBe(true);
});

test('W01 rejects startup when the selected executable cannot be spawned', async () => {
  const directory = fixture();
  const { host } = harness(directory, { executable: join(directory, 'missing.exe') });
  host.start();
  await waitExit(host);
  expect(host.state).toBe('FAILED');
  expect(host.failure).toBe('SPAWN_FAILED');
});

test('W01 host rejects an executable hash mismatch before spawning', async () => {
  const directory = fixture();
  const executable = join(directory, 'unqualified.exe');
  writeFileSync(executable, 'synthetic non-executable');
  const host = new PersistenceChildController({ directory, executable, addon: '' });
  expect(host.start()).toBe(true);
  await waitFor(() => host.state === 'FAILED');
  expect(host.failure).toBe('RUNTIME_REJECTED');
  expect(host.awaitingExit).toBe(false);
  expect(existsSync(join(directory, 'market-monitor.owner'))).toBe(false);
});

test('W01 cancels preflight without allowing a late spawn', async () => {
  let complete: (valid: boolean) => void = () => undefined;
  let launches = 0;
  const host = new PersistenceChildController(
    { directory: fixture(), executable: process.execPath, addon: '' },
    () => undefined,
    {
      verifyExecutable: () =>
        new Promise((resolve) => {
          complete = resolve;
        }),
      launch: () => {
        launches++;
        throw new Error('Unexpected spawn');
      },
      schedule: () => () => undefined,
    },
  );
  expect(host.start()).toBe(true);
  host.stop();
  complete(true);
  await Promise.resolve();
  expect(host.state).toBe('STOPPED');
  expect(launches).toBe(0);
});
