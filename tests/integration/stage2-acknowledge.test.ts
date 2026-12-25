import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  AcknowledgeUsageError,
  parseAcknowledgeArguments,
  runAcknowledgeCommand,
} from '../../src/app/stage2-acknowledge-command.js';
import { openStage2ExecutionStore } from '../../src/infrastructure/execution/sqlite-stage2-store.js';

const AT = '2026-12-15T13:00:00Z';
const adjustment = [
  '--symbol',
  'ZZZ',
  '--from',
  '0',
  '--to',
  '5',
  '--actor',
  'owner',
  '--reason',
  'checked',
  '--confirm',
];
const degraded = ['--degraded', '--actor', 'owner', '--reason', 'checked', '--confirm'];

describe('parseAcknowledgeArguments', () => {
  it('parses both forms in any order', () => {
    expect(parseAcknowledgeArguments(adjustment)).toEqual({
      kind: 'ADJUSTMENT',
      symbol: 'ZZZ',
      fromQuantity: '0',
      toQuantity: '5',
      actor: 'owner',
      reason: 'checked',
    });
    expect(
      parseAcknowledgeArguments([
        '--confirm',
        '--reason',
        'checked',
        '--degraded',
        '--actor',
        'owner',
      ]),
    ).toEqual({
      kind: 'DEGRADED',
      actor: 'owner',
      reason: 'checked',
    });
  });

  it.each([
    ['no --confirm', adjustment.filter((a) => a !== '--confirm')],
    ['no --actor', ['--degraded', '--reason', 'r', '--confirm']],
    ['no --reason', ['--degraded', '--actor', 'a', '--confirm']],
    ['no --to', adjustment.filter((_, i) => i !== 4 && i !== 5)],
    ['both forms', [...degraded, '--symbol', 'ZZZ']],
    ['a repeated option', [...degraded, '--actor', 'other']],
    ['an unknown option', [...degraded, '--force']],
    ['a missing value', ['--degraded', '--confirm', '--reason', 'r', '--actor']],
    ['an option as a value', ['--degraded', '--confirm', '--reason', '--actor', 'a']],
    ['nothing', []],
  ])('refuses %s', (_name, argv) => {
    expect(() => parseAcknowledgeArguments(argv)).toThrow(AcknowledgeUsageError);
  });
});

describe('trade:acknowledge-adjustment', () => {
  let root: string;
  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'td-m10-ack-'));
  });
  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
  });
  const open = () =>
    openStage2ExecutionStore({
      path: join(root, 'stage2.db'),
      maxBytes: 64 * 1024 * 1024,
      retentionDays: 3650,
    });

  it('records an adjustment and writes one fixed line', () => {
    const store = open();
    try {
      const lines: string[] = [];
      expect(
        runAcknowledgeCommand(
          store,
          parseAcknowledgeArguments(adjustment),
          () => AT,
          (l) => lines.push(l),
        ),
      ).toBe(0);
      expect(lines.map((l) => JSON.parse(l) as unknown)).toEqual([
        {
          outcome: 'ADJUSTMENT_RECORDED',
          symbol: 'ZZZ',
          fromQuantity: '0',
          toQuantity: '5',
          at: AT,
        },
      ]);
      expect(Object.fromEntries(store.expectedQuantities())).toEqual({ ZZZ: '5' });
      // A second run with the same --from is stale and writes nothing.
      const again: string[] = [];
      expect(() =>
        runAcknowledgeCommand(
          store,
          parseAcknowledgeArguments(adjustment),
          () => AT,
          (l) => again.push(l),
        ),
      ).toThrow('adjustment-stale');
      expect(again).toEqual([]);
    } finally {
      store.close();
    }
  });

  it('records a degraded acknowledgment', () => {
    const store = open();
    try {
      const lines: string[] = [];
      expect(
        runAcknowledgeCommand(
          store,
          parseAcknowledgeArguments(degraded),
          () => AT,
          (l) => lines.push(l),
        ),
      ).toBe(0);
      expect(JSON.parse(lines[0] ?? '')).toEqual({ outcome: 'DEGRADED_ACKNOWLEDGED', at: AT });
      expect(store.latestDegradedAcknowledgment()).toBe(AT);
    } finally {
      store.close();
    }
  });

  it('lets the store refuse an invalid actor without writing a line', () => {
    const store = open();
    try {
      const lines: string[] = [];
      const request = parseAcknowledgeArguments([
        '--degraded',
        '--actor',
        'two words',
        '--reason',
        'r',
        '--confirm',
      ]);
      expect(() =>
        runAcknowledgeCommand(
          store,
          request,
          () => AT,
          (l) => lines.push(l),
        ),
      ).toThrow();
      expect(lines).toEqual([]);
      expect(store.latestDegradedAcknowledgment()).toBeNull();
    } finally {
      store.close();
    }
  });
});
