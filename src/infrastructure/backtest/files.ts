import {
  closeSync,
  existsSync,
  fsyncSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  statSync,
  writeSync,
  rmSync,
} from 'node:fs';
import { join } from 'node:path';

/**
 * Backtest file I/O (M05 §3.7). Reads are size-bounded; writes never replace an
 * existing file: each file is written to a temporary name, flushed and renamed.
 */

export const maxDatasetBytes = 64 * 1024 * 1024;
export const maxPolicyBytes = 64 * 1024;

export class BacktestFileError extends Error {
  public constructor(readonly category: 'read' | 'size' | 'parse' | 'exists' | 'write') {
    super(`Backtest file operation refused: ${category}`);
    this.name = 'BacktestFileError';
  }
}

export function readJsonFile(path: string, maxBytes: number): unknown {
  let text: string;
  try {
    if (statSync(path).size > maxBytes) throw new BacktestFileError('size');
    text = readFileSync(path, 'utf8');
  } catch (error) {
    if (error instanceof BacktestFileError) throw error;
    throw new BacktestFileError('read');
  }
  try {
    return JSON.parse(text) as unknown;
  } catch {
    throw new BacktestFileError('parse');
  }
}

function writeNew(path: string, content: string): void {
  if (existsSync(path)) throw new BacktestFileError('exists');
  const temporary = `${path}.partial`;
  let descriptor: number | undefined;
  try {
    descriptor = openSync(temporary, 'wx');
    writeSync(descriptor, content, null, 'utf8');
    fsyncSync(descriptor);
    closeSync(descriptor);
    descriptor = undefined;
    if (existsSync(path)) throw new BacktestFileError('exists');
    renameSync(temporary, path);
  } catch (error) {
    if (descriptor !== undefined) closeSync(descriptor);
    rmSync(temporary, { force: true });
    if (error instanceof BacktestFileError) throw error;
    throw new BacktestFileError('write');
  }
}

/** Write a dataset file into `directory` (created if missing); refuses to replace one. */
export function writeDatasetFile(directory: string, name: string, content: string): void {
  try {
    mkdirSync(directory, { recursive: true });
  } catch {
    throw new BacktestFileError('write');
  }
  writeNew(join(directory, name), content);
}

/** Create `directory/runId` and write the run's files; refuses an existing run directory. */
export function writeRunFiles(
  directory: string,
  runId: string,
  files: Readonly<Record<string, string>>,
): void {
  const target = join(directory, runId);
  try {
    mkdirSync(directory, { recursive: true });
  } catch {
    throw new BacktestFileError('write');
  }
  try {
    mkdirSync(target);
  } catch {
    throw new BacktestFileError(existsSync(target) ? 'exists' : 'write');
  }
  for (const [name, content] of Object.entries(files)) writeNew(join(target, name), content);
}
