/* eslint-disable @typescript-eslint/no-unsafe-assignment -- Vitest asymmetric matchers are typed as any. */
import { DatabaseSync } from 'node:sqlite';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it, vi } from 'vitest';
import { sqliteOperations } from '../../src/infrastructure/sqlite-transaction.js';

const failure = (errcode: number) => Object.assign(new Error('private marker'), { errcode });

it('retries only the active COMMIT without running the transaction body twice', () => {
  const exec = vi
    .fn<(_sql: string) => void>()
    .mockImplementationOnce(() => undefined)
    .mockImplementationOnce(() => {
      throw failure(5);
    });
  const work = vi.fn(() => 42);
  const run = sqliteOperations({ exec, isTransaction: true }, () => ({}));
  expect(run('ingest', 1, true, work)).toBe(42);
  expect(exec.mock.calls).toEqual([['BEGIN IMMEDIATE'], ['COMMIT'], ['COMMIT']]);
  expect(work).toHaveBeenCalledOnce();
});

it.each([
  [5, 'contention'],
  [6, 'contention'],
  [13, 'capacity'],
  [1555, 'constraint'],
  [778, 'io'],
  [11, 'corruption'],
  [8, 'readonly'],
  [17, 'schema'],
  [1, 'unknown'],
])('classifies write failure %i without retry or diagnostic masking', (code, category) => {
  const exec = vi.fn();
  const run = sqliteOperations({ exec, isTransaction: true }, () => {
    throw Error('private');
  });
  expect(() =>
    run('ingest', 2, true, () => {
      throw failure(code);
    }),
  ).toThrow(
    expect.objectContaining({
      diagnostic: expect.objectContaining({
        category,
        sqliteResultCode: code,
        phase: 'write',
        retries: 0,
      }),
    }),
  );
  expect(exec.mock.calls).toEqual([['BEGIN IMMEDIATE'], ['ROLLBACK']]);
});

it('rejects further writes after rollback fails', () => {
  const exec = vi.fn((sql: string) => {
    if (sql === 'ROLLBACK') throw failure(778);
  });
  const run = sqliteOperations({ exec, isTransaction: true }, () => ({}));
  expect(() =>
    run('ingest', 2, true, () => {
      throw failure(5);
    }),
  ).toThrow(
    expect.objectContaining({
      diagnostic: expect.objectContaining({ rollback: 'failed', writerUsable: false }),
    }),
  );
  expect(() => {
    run('session_end', 0, true, () => undefined);
  }).toThrow();
  expect(exec.mock.calls).toEqual([['BEGIN IMMEDIATE'], ['ROLLBACK']]);
});

it('classifies failed BEGIN without executing work', () => {
  const exec = vi.fn(() => {
    throw failure(5);
  });
  const work = vi.fn(() => undefined);
  const run = sqliteOperations({ exec, isTransaction: false }, () => ({}));
  expect(() => {
    run('ingest', 2, true, work);
  }).toThrow(
    expect.objectContaining({
      diagnostic: expect.objectContaining({ phase: 'begin', retries: 0 }),
    }),
  );
  expect(work).not.toHaveBeenCalled();
});

it.each(['DELETE', 'WAL'])('compares held-reader durability in %s mode', (mode) => {
  const dir = mkdtempSync(join(tmpdir(), 'td-journal-'));
  const path = join(dir, 'market.db');
  try {
    const writer = new DatabaseSync(path);
    writer.exec(
      `PRAGMA journal_mode=${mode}; PRAGMA synchronous=FULL; CREATE TABLE sample (n INTEGER)`,
    );
    const reader = new DatabaseSync(path, { readOnly: true });
    try {
      reader.exec('BEGIN');
      const count = () => reader.prepare('SELECT count(*) AS n FROM sample').get()?.n;
      expect(count()).toBe(0);
      const run = sqliteOperations(writer, () => ({}));
      const write = () =>
        run('ingest', 1, true, () => {
          writer.exec('INSERT INTO sample VALUES (1)');
          return true;
        });
      if (mode === 'DELETE') {
        expect(write).toThrow(
          expect.objectContaining({
            diagnostic: expect.objectContaining({
              phase: 'commit',
              sqlitePrimaryCode: 5,
              rollback: 'succeeded',
              retries: 1,
            }),
          }),
        );
      } else write();
      expect(count()).toBe(0);
      reader.exec('COMMIT');
      if (mode === 'DELETE') write();
      expect(count()).toBe(1);
    } finally {
      reader.close();
      writer.close();
    }
    const reopened = new DatabaseSync(path, { readOnly: true });
    try {
      expect(reopened.prepare('SELECT count(*) AS n FROM sample').get()?.n).toBe(1);
    } finally {
      reopened.close();
    }
  } finally {
    rmSync(dir, { recursive: true });
  }
});
