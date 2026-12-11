import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { linkSync, mkdtempSync, renameSync, rmSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { expect, it } from 'vitest';

const addon = process.env.TD_QUALIFICATION_OWNER_ADDON;
const attempt = `
  const native = require(process.argv[1]);
  try {
    const lease = native.acquire(process.argv[2]);
    if (process.argv[3] === 'hold') {
      const db = new (require('node:sqlite').DatabaseSync)(lease.databasePath);
      db.exec('PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL; CREATE TABLE fixture (id INTEGER)');
      process.send('held');
      process.on('message', () => {
        if (typeof native.release !== 'undefined') throw new Error('Premature release exposed');
        global.gc();
        db.exec('INSERT INTO fixture VALUES (1)');
        process.send('fenced-but-writing');
      });
    } else {
      console.log('acquired');
    }
  } catch (error) {
    console.log(error.code);
    process.exitCode = 1;
  }
`;

it.skipIf(process.platform !== 'win32' || !addon)(
  'rejects aliases while the cross-process owner lives and acquires after forced exit',
  async () => {
    if (!addon) throw new Error('Missing qualification addon');
    const root = mkdtempSync(join(tmpdir(), 'td-wal-owner-'));
    const directory = mkdtempSync(join(root, 'market-'));
    const alias = join(root, 'junction');
    symlinkSync(directory, alias, 'junction');
    const options = { encoding: 'utf8' as const, timeout: 5_000 };
    const child = spawn(
      process.execPath,
      ['--expose-gc', '-e', attempt, addon, directory, 'hold'],
      {
        stdio: ['ignore', 'ignore', 'inherit', 'ipc'],
      },
    );
    const exited = once(child, 'exit');
    try {
      const events: unknown[] = await Promise.race([once(child, 'message'), exited]);
      const [message] = events;
      expect(message).toBe('held');
      expect(() => {
        renameSync(
          join(directory, 'market-monitor.qualification.db'),
          join(directory, 'replacement.db'),
        );
      }).toThrow();
      const fenced = once(child, 'message');
      child.send('simulate-failed-termination');
      expect(await Promise.race([fenced, exited])).toContain('fenced-but-writing');
      for (const target of [
        directory,
        join(dirname(directory), basename(directory).toUpperCase()),
        alias,
      ]) {
        const result = spawnSync(process.execPath, ['-e', attempt, addon, target], options);
        expect(result.stdout.trim()).toBe('WAL_OWNER_ALREADY_HELD');
        expect(result.status).toBe(1);
      }
      child.kill('SIGKILL');
      await exited;
      expect(
        spawnSync(process.execPath, ['-e', attempt, addon, alias], options).stdout.trim(),
      ).toBe('acquired');

      const original = join(directory, 'market-monitor.qualification.db');
      linkSync(original, join(root, 'other.db'));
      expect(
        spawnSync(process.execPath, ['-e', attempt, addon, directory], options).stdout.trim(),
      ).toBe('WAL_OWNER_PATH_UNSUPPORTED');
    } finally {
      if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
      await exited;
      rmSync(root, { recursive: true, force: true });
    }
  },
  15_000,
);

it.skipIf(process.platform !== 'win32' || !addon)(
  'selects exactly one process during simultaneous first creation',
  async () => {
    if (!addon) throw new Error('Missing qualification addon');
    const directory = mkdtempSync(join(tmpdir(), 'td-wal-owner-race-'));
    const contender = `
      const native = require(process.argv[1]);
      process.send('ready');
      process.once('message', () => {
        try {
          native.acquire(process.argv[2]);
          process.send('owner');
          process.once('message', () => process.disconnect());
        } catch (error) { process.send(error.code); }
      });
    `;
    const children = Array.from({ length: 2 }, () =>
      spawn(process.execPath, ['-e', contender, addon, directory], {
        stdio: ['ignore', 'ignore', 'inherit', 'ipc'],
      }),
    );
    const processes = children.map((child) => ({ child, exited: once(child, 'exit') }));
    const next = ({ child, exited }: (typeof processes)[number]): Promise<unknown[]> =>
      Promise.race([once(child, 'message'), exited]);
    try {
      const ready = await Promise.all(processes.map(next));
      expect(ready.map(([message]) => message)).toEqual(['ready', 'ready']);
      const outcomes = processes.map(next);
      for (const child of children) child.send('start');
      const results: unknown[][] = await Promise.all(outcomes);
      expect(results.flat()).toContain('owner');
      expect(results.flat()).toContain('WAL_OWNER_ALREADY_HELD');
    } finally {
      for (const child of children)
        if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
      await Promise.all(processes.map(({ exited }) => exited));
      rmSync(directory, { recursive: true, force: true });
    }
  },
  15_000,
);
