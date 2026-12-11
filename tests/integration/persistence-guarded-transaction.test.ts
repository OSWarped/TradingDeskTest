import { encodeObservation } from '../../src/infrastructure/persistence/observation-protocol.js';
import {
  disclosePriorObservation,
  hashPriorObservationWitness,
} from '../../src/infrastructure/persistence/compact-observation.js';
import {
  encodeCheckpoint,
  readCheckpoint,
} from '../../src/infrastructure/persistence/rebaseline.js';
import { combinedSettlementSchema } from '../../src/infrastructure/persistence/durable-intent.js';
import { combinedPlanEvidenceBytes } from '../../src/infrastructure/persistence/reservation-evidence.js';
import { randomUUID } from 'node:crypto';
import { DatabaseSync, type StatementSync } from 'node:sqlite';
import { expect, test, vi } from 'vitest';
import { loadMonitorConfig } from '../../src/config/monitor-config.js';
import { loadProviderConfig } from '../../src/config/provider-config.js';
import { withReceiptMonitorFixture } from '../../src/infrastructure/sqlite-monitor-store.js';
import { decodeFrame, normalizeFrame } from '../../src/infrastructure/alpaca/stream-events.js';
import {
  guardedSchema,
  installGuardedSchema,
  protectGuardedSchema,
  tableNames,
  operations,
} from '../../src/infrastructure/persistence/guarded-schema.js';
import {
  hashImage,
  hashCombinedDurableImage,
  combinedWorkingImageBytes,
  validateObservationImage,
  planObservations,
  sealPlan,
  type Effect,
  type InputOutcome,
} from '../../src/infrastructure/persistence/effect-plan.js';
import {
  GuardedFixture,
  readVerifiedRow,
} from '../../src/infrastructure/persistence/guarded-transaction.js';
import {
  encodeLifecycleGapDelta,
  interruptedGap,
  installGapLifecycleSchema,
  maxClosureDeltaBytes,
  maxClosedGapImageBytes,
  maxInterruptionDeltaBytes,
} from '../../src/infrastructure/persistence/gap-lifecycle.js';
import { walRuntimePin } from '../../src/infrastructure/wal-runtime.js';

const ready = '2025-01-02T14:00:00.000000000Z';
const at = '2025-01-02T14:02:01.000000000Z';
const session = ['fixture', ready, ready, null, null] as const;
const gap = [
  1,
  'SPY',
  'trade',
  ready,
  null,
  'disconnected',
  'disconnected',
  ready,
  null,
  null,
  1,
] as const;
const seed: Effect = {
  table: 'sessions',
  operation: 'INSERT',
  before: null,
  after: session,
  input: null,
};
const openGap: Effect = {
  table: 'gaps',
  operation: 'INSERT',
  before: null,
  after: gap,
  input: null,
};
const observations = (ordinal: number, price = 10, observed = at, received = at) =>
  normalizeFrame(
    decodeFrame(
      JSON.stringify([
        { T: 't', S: 'SPY', i: ordinal, x: 'V', p: price, s: 1, c: [], z: 'B', t: observed },
      ]),
    ),
    new Set(['SPY']),
    'fixture',
    received,
  ).observations;
const event = (ordinal: number, price = 10, observed = at, received = at) => {
  const row = observations(ordinal, price, observed, received)[0];
  if (!row) throw new Error('Missing synthetic observation');
  return row;
};
const fixture = (run: (f: GuardedFixture) => void) => {
  const f = new GuardedFixture();
  try {
    run(f);
  } finally {
    f.close();
  }
};
const context = (db: DatabaseSync, effects = 2) => {
  const tx = randomUUID();
  const batch = randomUUID();
  db.prepare('INSERT INTO guard_context VALUES (1,?,?,1,?,?,1)').run(
    tx,
    batch,
    Buffer.alloc(32),
    effects,
  );
  return { tx, batch };
};
const permit = (
  db: DatabaseSync,
  options: ReturnType<typeof context>,
  overrides: {
    table?: string;
    op?: string;
    key?: string;
    before?: string | null;
    after?: string | null;
    ordinal?: number;
  } = {},
) => {
  const before = overrides.before ?? null;
  const after = overrides.after === undefined ? JSON.stringify(session) : overrides.after;
  const digest = (value: string | null) =>
    value && Buffer.from(hashImage(JSON.parse(value) as never), 'hex');
  db.prepare('INSERT INTO guard_permit VALUES (1,?,?,1,?,?,?,?,?,?,zeroblob(32),?,?)').run(
    options.tx,
    options.batch,
    overrides.ordinal ?? 0,
    overrides.table ?? 'sessions',
    overrides.op ?? 'INSERT',
    overrides.key ?? '["fixture"]',
    before,
    after,
    digest(before),
    digest(after),
  );
};

test('W03B guards exact operation, table, row, prior and result within one batch', () => {
  const db = new DatabaseSync(':memory:');
  try {
    installGuardedSchema(db);
    const names = db
      .prepare("SELECT name FROM sqlite_schema WHERE type='trigger'")
      .all()
      .map((row) => row.name);
    expect(names).toHaveLength(tableNames.length * operations.length * 2);
    protectGuardedSchema(db);
    const insert = db.prepare('INSERT INTO sessions VALUES (?,?,?,?,?)');
    db.exec('BEGIN');
    const identity = context(db);
    expect(() => insert.run(...session)).toThrow('GUARD_PERMIT_REJECTED');
    for (const invalid of [
      { table: 'gaps' },
      { op: 'UPDATE' },
      { key: '["other"]' },
      { after: '[]' },
      { ordinal: 1 },
    ]) {
      permit(db, identity, invalid);
      expect(() => insert.run(...session)).toThrow('GUARD_PERMIT_REJECTED');
      db.exec('DELETE FROM guard_permit');
    }
    for (const mismatch of [
      { ...identity, batch: randomUUID() },
      { ...identity, tx: randomUUID() },
    ]) {
      permit(db, mismatch);
      expect(() => insert.run(...session)).toThrow('GUARD_PERMIT_REJECTED');
      db.exec('DELETE FROM guard_permit');
    }
    permit(db, identity);
    expect(insert.run(...session).changes).toBe(1);
    expect(db.prepare('SELECT slot FROM guard_permit').get()).toBeUndefined();
    expect(() => insert.run(...session)).toThrow('GUARD_PERMIT_REJECTED');
    permit(db, identity, { op: 'UPDATE', ordinal: 1, before: '[]' });
    expect(() => {
      db.exec("UPDATE sessions SET ready=ready WHERE id='fixture'");
    }).toThrow('GUARD_PERMIT_REJECTED');
    expect(() => {
      db.exec('UPDATE guard_journal SET key_hash=zeroblob(32)');
    }).toThrow('not authorized');
    expect(() => {
      db.exec('DELETE FROM guard_catalog');
    }).toThrow('not authorized');
    expect(() => {
      db.exec('DROP TRIGGER check_sessions_insert');
    }).toThrow('not authorized');
    db.exec('ROLLBACK');
    expect(db.prepare('SELECT ordinal FROM guard_journal').get()).toBeUndefined();
    expect(db.prepare('SELECT slot FROM guard_permit').get()).toBeUndefined();
    expect(readVerifiedRow(db, 'sessions', ['fixture'])).toBeNull();
    db.exec('BEGIN');
    const closed = context(db);
    db.exec('UPDATE guard_context SET active=0 WHERE slot=1; COMMIT');
    permit(db, closed);
    expect(() => insert.run(...session)).toThrow('GUARD_PERMIT_REJECTED');
  } finally {
    db.close();
  }
});

test('W03B seals immutable plans and rejects oversized or contradictory attribution', () => {
  const row: (string | null)[] = [...session];
  const effect: Effect = { ...seed, after: row };
  const sealed = sealPlan(randomUUID(), [effect], []);
  row[0] = 'other';
  expect(sealed.effects[0]?.after?.[0]).toBe('fixture');
  expect(Reflect.set(sealed.effects[0] ?? {}, 'operation', 'DELETE')).toBe(false);
  expect(Reflect.set(sealed.effects[0]?.after ?? [], '0', 'other')).toBe(false);
  expect(() => sealPlan(randomUUID(), Array<Effect>(865).fill(seed), [])).toThrow();
  expect(() => sealPlan(randomUUID(), Array<Effect>(65).fill(seed), [])).toThrow();
  expect(() =>
    sealPlan(randomUUID(), [{ ...seed, after: ['é'.repeat(4097), ...session.slice(1)] }], []),
  ).toThrow();
  expect(() =>
    sealPlan(randomUUID(), [{ ...seed, after: ['é'.repeat(4096), ...session.slice(1)] }], []),
  ).not.toThrow();
  const forged = [
    { row: 'x', inputHash: 'a'.repeat(64), outcome: 'inserted', disposition: 'state' },
  ] as const;
  expect(() => sealPlan(randomUUID(), [], forged)).toThrow();
  expect(() =>
    sealPlan(
      randomUUID(),
      [{ ...seed, input: 0 }],
      [
        {
          ...forged[0],
          outcome: 'prior_duplicate',
          disposition: 'duplicate',
        },
      ],
    ),
  ).toThrow();
});

test('W03B journals reversing and repeated effects and rolls back the complete transaction on write failure', () => {
  fixture((f) => {
    const update = [...session.slice(0, 2), at, null, null];
    const result = f.applyControls([
      seed,
      { ...seed, operation: 'UPDATE', before: session, after: update },
      { ...seed, operation: 'DELETE', before: update, after: null },
    ]);
    expect(result.mutations.map((row) => row.op)).toEqual(['INSERT', 'UPDATE', 'DELETE']);
    expect(result.mutations[0]?.next_hash).toBe(result.mutations[1]?.prior_hash);
    expect(result.mutations[1]?.next_hash).toBe(result.mutations[2]?.prior_hash);
    expect(f.read('sessions', ['fixture'])).toBeNull();
    expect(() =>
      f.applyControls([seed, { ...seed, after: ['other', ready, ready, null, null] }]),
    ).toThrow('GUARDED_TRANSACTION_REJECTED');
    expect(f.read('sessions', ['fixture'])).toBeNull();
    expect(f.read('sessions', ['other'])).toBeNull();
    expect(f.applyControls([seed]).mutations).toHaveLength(1);
  });
});

test.each(['missing', 'contradictory', 'wrong type', 'extra'] as const)(
  'W03B rejects %s queried mutation evidence and rolls back protected writes',
  (fault) => {
    fixture((f) => {
      const db = new DatabaseSync(':memory:');
      const template = db.prepare('SELECT 1');
      const prototype = Object.getPrototypeOf(template) as StatementSync;
      const original = prototype.all;
      const spy = vi.spyOn(prototype, 'all').mockImplementation(function (
        this: StatementSync,
        ...args: Parameters<StatementSync['all']>
      ) {
        const rows = original.apply(this, args);
        if (!this.sourceSQL.includes('FROM guard_journal ORDER BY ordinal')) return rows;
        if (fault === 'missing') return [];
        if (fault === 'extra') return [...rows, ...rows];
        const row = rows[0];
        if (row) row.next_hash = fault === 'wrong type' ? 'changed' : Buffer.alloc(32, 1);
        return rows;
      });
      try {
        expect(() => f.applyControls([seed])).toThrow('GUARDED_TRANSACTION_REJECTED');
        expect(f.read('sessions', ['fixture'])).toBeNull();
      } finally {
        spy.mockRestore();
        db.close();
      }
      expect(f.applyControls([seed]).mutations).toHaveLength(1);
    });
  },
);

test('W03B detects changed, missing and unexpected historical rows before relying on an indexed witness', () => {
  const db = new DatabaseSync(':memory:');
  try {
    installGuardedSchema(db);
    db.exec('BEGIN');
    permit(db, context(db));
    db.prepare('INSERT INTO sessions VALUES (?,?,?,?,?)').run(...session);
    db.exec('COMMIT');
    expect(readVerifiedRow(db, 'sessions', [], 'active-session')).toEqual(session);
    // Simulate edits outside the accepted guarded SQL path in this probe only.
    db.exec(
      'DROP TRIGGER check_sessions_update; DROP TRIGGER record_sessions_update; DROP TRIGGER check_sessions_delete; DROP TRIGGER record_sessions_delete',
    );
    db.exec("UPDATE sessions SET ready='tampered'");
    expect(() => readVerifiedRow(db, 'sessions', [], 'active-session')).toThrow(
      'GUARDED_HISTORICAL_EVIDENCE_REJECTED',
    );
    expect(() =>
      planObservations(
        [event(1)],
        (table, values, witness) => readVerifiedRow(db, table, values, witness),
        undefined,
        () => randomUUID(),
      ),
    ).toThrow('GUARDED_HISTORICAL_EVIDENCE_REJECTED');
    db.exec('DELETE FROM sessions');
    expect(() => readVerifiedRow(db, 'sessions', [], 'active-session')).toThrow(
      'GUARDED_HISTORICAL_EVIDENCE_REJECTED',
    );
    db.exec(
      'DROP TRIGGER check_sessions_insert; DROP TRIGGER record_sessions_insert; DELETE FROM guard_catalog',
    );
    db.prepare('INSERT INTO sessions VALUES (?,?,?,?,?)').run(...session);
    expect(() => readVerifiedRow(db, 'sessions', [], 'active-session')).toThrow(
      'GUARDED_HISTORICAL_EVIDENCE_REJECTED',
    );
  } finally {
    db.close();
  }
});

test('W03B attributes duplicates, complete recovery gap and condition effects without extra writes', () => {
  fixture((f) => {
    f.applyControls([seed, openGap]);
    const first = event(1);
    const later = event(2, 12, '2025-01-02T14:02:02.000000000Z');
    const condition = { symbol: 'SPY', threshold: '11' };
    const result = f.applyObservations([first, first, later], condition);
    expect(result.outcomes.map((x) => x.outcome)).toEqual([
      'inserted',
      'batch_duplicate',
      'inserted',
    ]);
    expect(result.mutations.map((row) => row.table_name)).toEqual([
      'observations',
      'latest',
      'gaps',
      'condition_state',
      'observations',
      'latest',
      'condition_state',
      'conditions',
    ]);
    expect(f.read('gaps', [1])?.slice(7, 10)).toEqual([
      ready,
      'fixture',
      '2025-01-02T14:01:00.000000000Z',
    ]);
    expect(f.read('observations', [first.id])?.[5]).toBe(first.receivedAt);
    expect(f.read('conditions', [later.id], 'originator')?.[4]).toBe('above');
    const duplicate = f.applyObservations(
      [{ ...later, receivedAt: '2025-01-02T14:03:00.000000000Z' }],
      condition,
    );
    expect(duplicate.outcomes[0]?.outcome).toBe('prior_duplicate');
    expect(duplicate.mutations).toHaveLength(0);
    expect(f.read('observations', [later.id])?.[5]).toBe(later.receivedAt);
    expect(() => f.applyObservations([{ ...later, price: '99' }], condition)).toThrow(
      'GUARDED_IDENTITY_COLLISION',
    );
  });
});

test('W03B rejects semantic contradictions through guarded observation insert and update', () => {
  fixture((f) => {
    const e = event(1);
    const row = [
      e.id,
      e.identity,
      e.symbol,
      e.kind,
      e.observedAt,
      e.receivedAt,
      JSON.stringify(e),
      'HISTORY_ONLY',
      'SESSION_NOT_CURRENT',
      1,
    ] as const;
    const insert: Effect = {
      table: 'observations',
      operation: 'INSERT',
      before: null,
      after: row,
      input: null,
    };
    const mismatch = [...row];
    mismatch[0] = 'actual-row';
    mismatch[5] = '2025-01-02T14:03:00.000000000Z';
    expect(() => f.applyControls([seed, { ...insert, after: mismatch }])).toThrow(
      'GUARDED_TRANSACTION_REJECTED',
    );
    expect(f.read('observations', ['actual-row'])).toBeNull();
    expect(f.read('sessions', [session[0]])).toBeNull();
    f.applyControls([insert]);
    const updated = [...row];
    updated[5] = '2025-01-02T14:03:00.000000000Z';
    expect(() =>
      f.applyControls([{ ...insert, operation: 'UPDATE', before: row, after: updated }]),
    ).toThrow('GUARDED_TRANSACTION_REJECTED');
    expect(f.read('observations', [e.id])).toEqual(row);
  });
});

test('W03B rejects catalog-valid historical contradictions and verifies the durable condition origin', () => {
  const e = event(1);
  const base = [
    e.id,
    e.identity,
    e.symbol,
    e.kind,
    e.observedAt,
    e.receivedAt,
    JSON.stringify(e),
    'HISTORY_ONLY',
    'SESSION_NOT_CURRENT',
    1,
  ] as const;
  for (const [column, value] of [
    [0, 'actual-row'],
    [1, 'other-identity'],
    [2, 'QQQ'],
    [3, 'quote'],
    [4, ready],
    [5, ready],
    [8, 'CURRENT_SESSION_ELIGIBLE'],
    [9, 2],
    [-1, null],
  ] as const) {
    const db = new DatabaseSync(':memory:');
    try {
      installGuardedSchema(db);
      // Fixture-only construction bypasses the observation insert triggers on
      // this raw in-memory connection. Its witness deliberately matches.
      db.exec('DROP TRIGGER check_observations_insert; DROP TRIGGER record_observations_insert');
      const row: (string | number)[] = [...base];
      if (column >= 0 && value !== null) row[column] = value;
      db.exec('PRAGMA ignore_check_constraints=ON');
      db.prepare('INSERT INTO observations VALUES (?,?,?,?,?,?,?,?,?,?)').run(...row);
      db.prepare("INSERT INTO guard_catalog VALUES('observations',?,?,?)").run(
        JSON.stringify([row[0]]),
        row[1] ?? null,
        Buffer.from(hashImage(row), 'hex'),
      );
      const read = (
        table: Parameters<typeof readVerifiedRow>[1],
        values: Parameters<typeof readVerifiedRow>[2],
        witness?: Parameters<typeof readVerifiedRow>[3],
      ) => readVerifiedRow(db, table, values, witness);
      const incoming = {
        ...e,
        identity: row[1],
        id: 'incoming',
        receivedAt: '2025-01-02T14:03:00.000000000Z',
      };
      if (column >= 0)
        expect(() => planObservations([incoming], read, undefined, () => randomUUID())).toThrow(
          'GUARDED_OBSERVATION_SEMANTICS_REJECTED',
        );
      else {
        expect(
          planObservations([incoming], read, undefined, () => randomUUID()).outcomes[0],
        ).toMatchObject({ row: e.id, outcome: 'prior_duplicate' });
        db.prepare("INSERT INTO guard_catalog VALUES('conditions',?,?,zeroblob(32))").run(
          JSON.stringify(['missing']),
          e.id,
        );
        expect(() => planObservations([incoming], read, undefined, () => randomUUID())).toThrow(
          'GUARDED_HISTORICAL_EVIDENCE_REJECTED',
        );
      }
    } finally {
      db.close();
    }
  }
});

test('W03B fences incompatible identity content while the unchanged reference keeps the first observation', async () => {
  const config = loadMonitorConfig(loadProviderConfig({}), { MARKET_STREAM_SYMBOLS: 'SPY' });
  const first = event(1);
  const conflict = { ...first, price: '99' };
  await withReceiptMonitorFixture(config, ({ reopen }) => {
    const ref = reopen().receiptFixture;
    if (!ref) throw new Error('Missing reference');
    const run = ref.activate();
    ref.reserve(run, 1, [first, conflict]);
    expect(ref.commit(run, 1, [first, conflict])).toMatchObject({ accepted: 1, duplicates: 1 });
  });
  fixture((f) => {
    expect(() => f.applyObservations([first, conflict])).toThrow('GUARDED_IDENTITY_COLLISION');
    expect(f.read('observations', [first.id])).toBeNull();
    f.applyObservations([first]);
    const original = f.read('observations', [first.id]);
    expect(() => f.applyObservations([conflict])).toThrow('GUARDED_IDENTITY_COLLISION');
    expect(f.read('observations', [first.id])).toEqual(original);
  });
});

test('W03B reuses connection-owned statements across batches and rollback and prevents use after close', () => {
  const f = new GuardedFixture();
  const prepare = vi.spyOn(DatabaseSync.prototype, 'prepare');
  try {
    const first = f.applyControls([seed]);
    expect(prepare).toHaveBeenCalled();
    prepare.mockClear();
    expect(() => f.applyControls([seed])).toThrow('GUARDED_TRANSACTION_REJECTED');
    const alternate = { ...seed, after: ['second', ready, ready, ready, null] };
    const next = f.applyControls([alternate]);
    expect(next.batch).not.toBe(first.batch);
    expect(prepare).not.toHaveBeenCalled();
    expect(f.read('sessions', ['second'])).toEqual(alternate.after);
  } finally {
    prepare.mockRestore();
    f.close();
  }
  expect(() => f.read('sessions', ['second'])).toThrow('GUARDED_FIXTURE_CLOSED');
});

test('W03B prepared SQL remains subject to live permits under a static authorizer', () => {
  const db = new DatabaseSync(':memory:');
  try {
    installGuardedSchema(db);
    protectGuardedSchema(db);
    const insert = db.prepare('INSERT INTO sessions VALUES (?,?,?,?,?)');
    expect(() => insert.run(...session)).toThrow('GUARD_PERMIT_REJECTED');
    db.exec('BEGIN');
    permit(db, context(db));
    expect(insert.run(...session).changes).toBe(1);
    expect(() => insert.run(...session)).toThrow('GUARD_PERMIT_REJECTED');
    db.exec('ROLLBACK');
    expect(() => insert.run(...session)).toThrow('GUARD_PERMIT_REJECTED');
    expect(() => {
      db.exec('DROP TRIGGER check_sessions_insert');
    }).toThrow('not authorized');
    expect(() => db.prepare('INSERT INTO guard_catalog VALUES (?,?,?,?)')).toThrow(
      'not authorized',
    );
    expect(() => db.prepare('UPDATE guard_journal SET ordinal=0')).toThrow('not authorized');
  } finally {
    db.close();
  }
});

test.each(['missing gap', 'changed received timestamp'] as const)(
  'W03B rolls back the whole observation batch on a %s',
  (fault) => {
    fixture((f) => {
      f.applyControls([seed, openGap]);
      const observation = event(1);
      const db = new DatabaseSync(':memory:');
      const prototype = Object.getPrototypeOf(db.prepare('SELECT 1')) as StatementSync;
      const original = prototype.run;
      const spy = vi.spyOn(prototype, 'run').mockImplementation(function (
        this: StatementSync,
        ...args: Parameters<StatementSync['run']>
      ) {
        if (fault === 'missing gap' && this.sourceSQL.startsWith('UPDATE gaps SET'))
          return { changes: 0, lastInsertRowid: 0 };
        if (
          fault === 'changed received timestamp' &&
          this.sourceSQL.startsWith('INSERT INTO observations')
        )
          Reflect.set(args, 5, '2025-01-02T14:02:03.000000000Z');
        return original.apply(this, args);
      });
      try {
        expect(() => f.applyObservations([observation])).toThrow('GUARDED_TRANSACTION_REJECTED');
      } finally {
        spy.mockRestore();
        db.close();
      }
      expect(f.read('observations', [observation.id])).toBeNull();
      expect(f.read('latest', ['SPY', 'trade'])).toBeNull();
      expect(f.read('gaps', [1])).toEqual(gap);
      expect(f.applyObservations([observation]).outcomes[0]?.disposition).toBe('state');
    });
  },
);

test('W03B matches disposable reference observations, gaps, provenance and condition outcomes', async () => {
  const config = {
    ...loadMonitorConfig(loadProviderConfig({}), { MARKET_STREAM_SYMBOLS: 'SPY' }),
    condition: { symbol: 'SPY', threshold: '11' },
  };
  const f = new GuardedFixture();
  try {
    await withReceiptMonitorFixture(
      config,
      ({ path, reopen }) => {
        const store = reopen();
        store.sessionStarted('fixture', ready);
        store.sessionReady('fixture', ready);
        store.invalidate(['SPY'], 'disconnected', ready, 'trade', undefined);
        f.applyControls([seed, openGap]);
        const first = event(1);
        const second = event(2, 12, '2025-01-02T14:02:02.000000000Z');
        const last = event(3, 8, '2025-01-02T14:01:59.000000000Z');
        const batch = [first, first, second, last];
        const ref = store.receiptFixture;
        if (!ref) throw new Error('Missing reference');
        const run = ref.activate();
        ref.reserve(run, 1, batch);
        const expected = ref.commit(run, 1, batch);
        const candidate = f.applyObservations(batch, config.condition);
        expect(candidate.outcomes.map((row) => row.disposition)).toEqual([
          'state',
          'duplicate',
          'state',
          'late',
        ]);
        expect(expected).toMatchObject({ accepted: 3, duplicates: 1, conditions: 1, late: 1 });
        const db = new DatabaseSync(path, { readOnly: true });
        try {
          const compare = (
            table: 'observations' | 'latest',
            key: readonly string[],
            sql: string,
          ) => {
            const a = f.read(table, key);
            const b = db.prepare(sql).get(...key);
            if (!a || !b) throw new Error('Missing differential row');
            const left = [...a];
            const right = Object.values(b);
            const payloadIndex = table === 'observations' ? 6 : 3;
            left[payloadIndex] = JSON.stringify(
              JSON.parse(String(left[payloadIndex])),
              Object.keys(first).sort(),
            );
            right[payloadIndex] = JSON.stringify(
              JSON.parse(String(right[payloadIndex])),
              Object.keys(first).sort(),
            );
            expect(left).toEqual(right);
          };
          for (const row of [first, second, last])
            compare('observations', [row.id], 'SELECT * FROM observations WHERE id=?');
          compare('latest', ['SPY', 'trade'], 'SELECT * FROM latest WHERE symbol=? AND kind=?');
          expect(f.read('gaps', [1])?.slice(8, 10)).toEqual(
            Object.values(
              db
                .prepare(
                  "SELECT recovered_session,recovery_boundary FROM gaps WHERE symbol='SPY' AND kind='trade'",
                )
                .get() ?? {},
            ),
          );
          expect(f.read('conditions', [second.id], 'originator')?.slice(1)).toEqual(
            Object.values(
              db
                .prepare(
                  'SELECT trigger_id,detected,symbol,direction FROM conditions WHERE trigger_id=?',
                )
                .get(second.id) ?? {},
            ),
          );
          expect(f.read('condition_state', ['SPY'])).toEqual(
            Object.values(
              db.prepare('SELECT * FROM condition_state WHERE symbol=?').get('SPY') ?? {},
            ),
          );
        } finally {
          db.close();
        }
        const committed = ref.pending();
        if (!committed?.intent) throw new Error('Missing committed reference intent');
        ref.settle(committed.intent);
        const survivor = event(4);
        const collision = { ...event(5), id: survivor.id };
        ref.reserve(run, 2, [survivor, collision]);
        expect(() => ref.commit(run, 2, [survivor, collision])).toThrow();
        expect(() => f.applyObservations([survivor, collision], config.condition)).toThrow(
          'GUARDED_TRANSACTION_REJECTED',
        );
        expect(f.read('observations', [survivor.id])).toBeNull();
        const reopened = new DatabaseSync(path, { readOnly: true });
        try {
          expect(
            reopened.prepare('SELECT id FROM observations WHERE id=?').get(survivor.id),
          ).toBeUndefined();
          expect(ref.pending()?.outcome).toBe('AMBIGUOUS');
        } finally {
          reopened.close();
        }
      },
      () => ready,
    );
  } finally {
    f.close();
  }
});

test('W03B refuses a preexisting schema and installs a disposable version atomically', () => {
  const db = new DatabaseSync(':memory:');
  try {
    const original = db.exec.bind(db);
    const spy = vi.spyOn(db, 'exec').mockImplementation((sql) => {
      if (sql === guardedSchema) {
        original('CREATE TABLE partial(id INTEGER)');
        throw new Error('synthetic migration interruption');
      }
      original(sql);
    });
    try {
      expect(() => {
        installGuardedSchema(db);
      }).toThrow('GUARDED_SCHEMA_REJECTED');
    } finally {
      spy.mockRestore();
    }
    expect(db.prepare('SELECT name FROM sqlite_schema').get()).toBeUndefined();
    installGuardedSchema(db);
    expect(db.prepare('PRAGMA user_version').get()?.user_version).toBe(1);
    expect(() => {
      installGuardedSchema(db);
    }).toThrow('GUARDED_SCHEMA_REJECTED');
  } finally {
    db.close();
  }
});

test.runIf(process.version === walRuntimePin.node && process.platform === 'win32')(
  'W03B executes a guarded transaction on the attested DELETE FULL disposable file',
  () => {
    const f = new GuardedFixture('file');
    try {
      f.applyControls([seed]);
      const result = f.applyObservations(observations(1));
      expect(result.outcomes[0]?.outcome).toBe('inserted');
      expect(result.mutations).toHaveLength(2);
    } finally {
      f.close();
    }
  },
);

test('W04C-R1 proves a single accepted gap exceeds ordinary rebaseline image bounds', async () => {
  const previous: (string | number | null)[] = [
    1,
    'SPY',
    'quote',
    ready,
    null,
    '',
    'disconnected',
    ready,
    null,
    null,
    1,
  ];
  const remaining = 16384 - Buffer.byteLength(JSON.stringify(previous));
  previous[5] = '"'.repeat(Math.floor(remaining / 2)) + 'a'.repeat(remaining % 2);
  const next = [...previous];
  next[6] = 'process_interruption';
  next[7] = at;
  const config = loadMonitorConfig(loadProviderConfig({}), { MARKET_STREAM_SYMBOLS: 'SPY' });
  let now = ready;
  await withReceiptMonitorFixture(
    config,
    ({ path, reopen }) => {
      const store = reopen();
      store.sessionStarted('fixture', ready);
      store.sessionReady('fixture', ready);
      const writer = new DatabaseSync(path);
      try {
        writer
          .prepare(
            `UPDATE gaps SET started=?,resumed=?,reason=?,latest_reason=?,detected=?,
        recovered_session=?,recovery_boundary=?,external_loss_unknown=? WHERE symbol='SPY' AND kind='quote'`,
          )
          .run(ready, null, previous[5] ?? '', 'disconnected', ready, null, null, 1);
      } finally {
        writer.close();
      }
      now = at;
      reopen();
      const reader = new DatabaseSync(path, { readOnly: true });
      try {
        expect(
          reader
            .prepare(
              "SELECT started,reason,latest_reason,detected FROM gaps WHERE symbol='SPY' AND kind='quote'",
            )
            .get(),
        ).toEqual({
          started: ready,
          reason: previous[5],
          latest_reason: 'process_interruption',
          detected: at,
        });
      } finally {
        reader.close();
      }
    },
    () => now,
  );
  const update: Effect = {
    table: 'gaps',
    input: null,
    operation: 'UPDATE',
    before: previous,
    after: next,
  };
  expect(Buffer.byteLength(JSON.stringify(previous))).toBe(16384);
  expect(Buffer.byteLength(JSON.stringify(next))).toBe(16392);
  const recovered = [...next];
  recovered[4] = at;
  recovered[8] = 'replacement';
  recovered[9] = at;
  expect(() => sealPlan(randomUUID(), [{ ...update, before: next, after: recovered }], [])).toThrow(
    'GUARDED_PLAN_REJECTED',
  );
  fixture((f) => {
    f.applyControls([{ ...update, operation: 'INSERT', before: null, after: previous }]);
    expect(f.read('gaps', [1])).toEqual(previous);
    expect(() => f.applyControls([update])).toThrow('GUARDED_TRANSACTION_REJECTED');
    expect(f.read('gaps', [1])).toEqual(previous);
  });
  const db = new DatabaseSync(':memory:');
  try {
    installGuardedSchema(db);
    const json = db.prepare('SELECT json_array(?,?,?,?,?,?,?,?,?,?,?) AS image');
    const beforeImage = String(
      json.get(...previous.map((cell) => (typeof cell === 'number' ? BigInt(cell) : cell)))?.image,
    );
    const nextImage = String(
      json.get(...next.map((cell) => (typeof cell === 'number' ? BigInt(cell) : cell)))?.image,
    );
    expect(Buffer.byteLength(beforeImage) + Buffer.byteLength(nextImage)).toBe(32776);
    const ownership = context(db, 1);
    const permit = db.prepare('INSERT INTO guard_permit VALUES(1,?,?,?,?,?,?,?,?,?,?,?,?)');
    expect(() =>
      permit.run(
        ownership.tx,
        ownership.batch,
        1,
        0,
        'gaps',
        'UPDATE',
        '[1]',
        beforeImage,
        nextImage,
        Buffer.alloc(32),
        Buffer.alloc(32),
        Buffer.alloc(32),
      ),
    ).toThrow('32768');
  } finally {
    db.close();
  }
});

test.runIf(process.platform === 'win32' && process.version === walRuntimePin.node)(
  'W04C-R2 closes an oversized guarded gap only after qualified eligible observation',
  () => {
    const f = new GuardedFixture('gap-lifecycle-file');
    try {
      const prior: (string | number | null)[] = [...gap];
      const remaining = 16384 - Buffer.byteLength(JSON.stringify(prior));
      prior[5] =
        String(prior[5]) + '"'.repeat(Math.floor(remaining / 2)) + 'a'.repeat(remaining % 2);
      expect(Buffer.byteLength(JSON.stringify(prior))).toBe(16384);
      f.applyControls([seed, { ...openGap, after: prior }]);
      const first = f.rebaselineGap('SPY', 'trade', at, ready);
      expect(first.mutations).toHaveLength(1);
      const opened = [...prior];
      opened[6] = 'process_interruption';
      opened[7] = at;
      expect(Buffer.byteLength(JSON.stringify(opened))).toBe(16392);
      expect(f.read('gaps', [1])).toEqual(opened);
      const second = '2025-01-02T14:02:01.0000000001Z';
      f.rebaselineGap('SPY', 'trade', second, ready);
      opened[7] = second;
      const before = '2025-01-02T14:03:01.00000000001Z';
      const boundary = '2025-01-02T14:03:01.0000000001Z';
      const fresh = '2025-01-02T14:03:01.0000000002Z';
      const policy = { symbol: 'SPY', threshold: '11' };
      const old = { ...event(701, 12), observedAt: before, receivedAt: before };
      f.applyObservations([old], policy);
      expect(f.read('observations', [old.id])?.slice(7, 9)).toEqual([
        'HISTORY_ONLY',
        'OBSERVATION_NOT_AFTER_RECOVERY_BOUNDARY',
      ]);
      expect(f.read('gaps', [1])).toEqual(opened);
      expect(f.read('condition_state', ['SPY'])).toBeNull();
      const eligible = { ...event(702, 12), observedAt: fresh, receivedAt: fresh };
      const applied = f.applyObservations([eligible], policy);
      const closed = [...opened];
      closed[4] = fresh;
      closed[8] = 'fixture';
      closed[9] = boundary;
      expect(f.read('gaps', [1])).toEqual(closed);
      expect(applied.mutations.find((effect) => effect.table_name === 'gaps')).toMatchObject({
        prior_hash: hashImage(opened),
        next_hash: hashImage(closed),
        op: 'UPDATE',
      });
      expect(f.read('observations', [eligible.id])?.slice(7, 9)).toEqual([
        'STATE_ELIGIBLE',
        'RECOVERY_ELIGIBLE',
      ]);
      expect(f.read('condition_state', ['SPY'])?.[3]).toBe(1);
      expect(f.read('conditions', [eligible.id], 'originator')).toBeNull();
      const crossing = event(703, 10, '2025-01-02T14:04:01Z', '2025-01-02T14:04:01Z');
      f.applyObservations([crossing], policy);
      expect(f.read('conditions', [crossing.id], 'originator')?.[4]).toBe('below');
      f.applyControls([{ ...openGap, after: [2, ...gap.slice(1)] }]);
      expect(f.read('gaps', [1])).toEqual(closed);
      expect(f.read('gaps', ['SPY', 'trade'], 'active-gap')?.[0]).toBe(2);
    } finally {
      f.close();
    }
  },
);

test('W04C-R2 bounds exact maximum-width gap images and fixed transition codecs', () => {
  const time = '2026-12-04T14:00:00.1234567890123456789Z';
  const later = '2026-12-04T14:01:00.1234567890123456789Z';
  const prior = [
    Number.MAX_SAFE_INTEGER,
    'S'.repeat(15),
    'quote',
    time,
    null,
    '"'.repeat(8191),
    'process_interruption',
    time,
    null,
    null,
    1,
  ];
  const interrupted = interruptedGap(prior, later, time);
  expect(Buffer.byteLength(JSON.stringify(interrupted))).toBe(16555);
  expect(Buffer.byteLength(encodeLifecycleGapDelta('rebaseline', prior, interrupted))).toBe(
    maxInterruptionDeltaBytes,
  );
  const closed = [...interrupted];
  closed[4] = later;
  closed[8] = String.fromCharCode(1).repeat(128);
  closed[9] = time;
  expect(Buffer.byteLength(JSON.stringify(closed))).toBe(maxClosedGapImageBytes);
  expect(Buffer.byteLength(encodeLifecycleGapDelta('eligibility', interrupted, closed))).toBe(
    maxClosureDeltaBytes,
  );
  const modified = [...closed];
  modified[5] = 'unauthorized';
  expect(() => encodeLifecycleGapDelta('eligibility', interrupted, modified)).toThrow();
  modified[5] = closed[5] ?? null;
  modified[8] = String.fromCharCode(1).repeat(129);
  expect(() => encodeLifecycleGapDelta('eligibility', interrupted, modified)).toThrow();
  expect(() => encodeLifecycleGapDelta('rebaseline', prior, closed)).toThrow();
});

test('W04C-R2 rejects mismatched and reused guarded gap deltas with atomic rollback', () => {
  const db = new DatabaseSync(':memory:');
  try {
    installGuardedSchema(db);
    installGapLifecycleSchema(db);
    protectGuardedSchema(db);
    const owner = randomUUID();
    const transaction = randomUUID();
    const context = db.prepare('INSERT INTO guard_context VALUES(1,?,?,1,?,2,1,?)');
    const permit = db.prepare('INSERT INTO guard_permit VALUES(1,?,?,?,?,?,?,?,?,?,?,?,?,?)');
    const predecessor = [...gap];
    const successor = interruptedGap(predecessor, at, ready);
    const old = JSON.stringify(predecessor);
    const valid = encodeLifecycleGapDelta('rebaseline', predecessor, successor);
    const materialized = () => readVerifiedRow(db, 'gaps', [1]);
    context.run(transaction, owner, Buffer.alloc(32), null);
    permit.run(
      transaction,
      owner,
      1,
      0,
      'gaps',
      'INSERT',
      '[1]',
      null,
      old,
      Buffer.from(hashImage([1]), 'hex'),
      null,
      Buffer.from(hashImage(predecessor), 'hex'),
      null,
    );
    db.prepare('INSERT INTO gaps VALUES(?,?,?,?,?,?,?,?,?,?,?)').run(...predecessor);
    db.exec('DELETE FROM guard_journal; DELETE FROM guard_context');
    const update = db.prepare(
      'UPDATE gaps SET started=?, reason=?,latest_reason=?,detected=?,external_loss_unknown=? WHERE id=1',
    );
    for (const fault of [
      'OLD',
      'NEW',
      'IDENTITY',
      'ORDINAL',
      'VERSION',
      'PURPOSE',
      'TYPE',
      'SIZE',
      'REUSE',
      'VALID',
    ]) {
      db.exec('BEGIN IMMEDIATE');
      try {
        context.run(
          transaction,
          owner,
          Buffer.alloc(32),
          fault === 'PURPOSE' ? 'eligibility' : 'rebaseline',
        );
        const delta =
          fault === 'VERSION'
            ? valid.replace('"v":1', '"v":2')
            : fault === 'TYPE'
              ? '{"v":1,"started":1,"detected":null}'
              : fault === 'SIZE'
                ? 'x'.repeat(32769)
                : valid;
        const issue = () =>
          permit.run(
            transaction,
            owner,
            1,
            fault === 'ORDINAL' ? 1 : 0,
            'gaps',
            'UPDATE',
            fault === 'IDENTITY' ? '[2]' : '[1]',
            fault === 'OLD' ? old.replace('disconnected', 'wrong') : old,
            delta,
            Buffer.from(hashImage([1]), 'hex'),
            Buffer.from(hashImage(predecessor), 'hex'),
            Buffer.from(hashImage(successor), 'hex'),
            'rebaseline',
          );
        const change = () =>
          update.run(
            ready,
            fault === 'NEW' ? 'unauthorized' : 'disconnected',
            'process_interruption',
            at,
            1,
          );
        if (fault === 'SIZE') {
          expect(issue).toThrow('32768');
        } else {
          issue();
          if (fault === 'REUSE' || fault === 'VALID') {
            expect(change().changes).toBe(1);
            expect(materialized()).toEqual(successor);
            expect(db.prepare('SELECT count(*) AS count FROM guard_permit').get()?.count).toBe(0);
            if (fault === 'REUSE') expect(change).toThrow('GUARD_PERMIT_REJECTED');
          } else expect(change).toThrow('GUARD_PERMIT_REJECTED');
        }
      } finally {
        db.exec('ROLLBACK');
      }
      expect(materialized()).toEqual(predecessor);
      expect(db.prepare('SELECT count(*) AS count FROM guard_journal').get()?.count).toBe(0);
    }
  } finally {
    db.close();
  }
});

test('W04C-R4 bounds compact provenance and checkpoint representations', () => {
  const item = event(1451);
  const prior = { ...item, correlationId: '"'.repeat(1000) };
  const payload = encodeObservation(prior) + '\t ';
  const row = [
    prior.id,
    prior.identity,
    prior.symbol,
    prior.kind,
    prior.observedAt,
    prior.receivedAt,
    payload,
    'STATE_ELIGIBLE',
    'CURRENT_SESSION_ELIGIBLE',
    1,
  ];
  const disclosed = disclosePriorObservation(row, validateObservationImage(row));
  expect(Buffer.byteLength(JSON.stringify(disclosed))).toBeLessThan(1024);
  expect(disclosed).not.toContain(payload);
  expect(hashPriorObservationWitness(disclosed)).toBe(
    hashCombinedDurableImage('observations', row),
  );
  for (const change of [
    [...row.slice(0, 6), payload + ' ', ...row.slice(7)],
    [
      ...row.slice(0, 5),
      '2025-01-02T14:02:02Z',
      encodeObservation({ ...prior, receivedAt: '2025-01-02T14:02:02Z' }),
      ...row.slice(7),
    ],
  ])
    expect(hashCombinedDurableImage('observations', change)).not.toBe(
      hashPriorObservationWitness(disclosed),
    );
  expect(() =>
    hashPriorObservationWitness([...disclosed.slice(0, 6), 3, ...disclosed.slice(7)]),
  ).toThrow();
  const t = '2025-01-02T14:02:02.1234567890123456789Z';
  const hash = 'f'.repeat(64);
  const max = Number.MAX_SAFE_INTEGER;
  const checkpoint = {
    v: 1,
    operation: randomUUID(),
    generation: randomUUID(),
    watermark: max,
    initiator: randomUUID(),
    authorization: randomUUID(),
    terminal: hash,
    prior: hash,
    session: randomUUID(),
    at: t,
    started: t,
    scope: hash,
    plan: hash,
    progress: hash,
    firstGap: max - 59,
    cursor: 30,
    complete: true,
    activation: hash,
  } as const;
  const body = encodeCheckpoint(checkpoint);
  expect(Buffer.byteLength(body)).toBeLessThanOrEqual(1024);
  expect(readCheckpoint(body)).toEqual(checkpoint);
  expect(() => readCheckpoint(body.replace('"v":1', '"v":2'))).toThrow();
  expect(() => readCheckpoint(body.padEnd(1025, ' '))).toThrow();
  expect(() => readCheckpoint(body.replace('"cursor":30', '"cursor":"30"'))).toThrow();

  // Exercise the actual encoded ceiling independently of workload shape.
  const workingEffects: Effect[] = [];
  const outcomes: InputOutcome[] = [];
  const imageSize = (effect: Effect) =>
    Buffer.byteLength(JSON.stringify([effect.before, effect.after]));
  let remaining = combinedWorkingImageBytes;
  for (let i = 0; i < 100; i++) {
    const input = event(2000 + i);
    const insert: Effect = {
      table: 'observations',
      operation: 'INSERT',
      input: i,
      before: null,
      after: [
        input.id,
        input.identity,
        input.symbol,
        input.kind,
        input.observedAt,
        input.receivedAt,
        encodeObservation(input),
        'STATE_ELIGIBLE',
        'CURRENT_SESSION_ELIGIBLE',
        1,
      ],
    };
    workingEffects.push(insert);
    remaining -= imageSize(insert);
    outcomes.push({ row: input.id, inputHash: hash, outcome: 'inserted', disposition: 'history' });
  }
  const full = 'x'.repeat(8192);
  for (const [index, outcome] of outcomes.entries()) {
    for (let entry = 0; entry < 7; entry++) {
      const oldRow = ['SPY', 'trade', ready, '', 0] as const;
      const base: Effect = {
        table: 'latest',
        operation: 'UPDATE',
        input: index,
        before: oldRow,
        after: oldRow,
      };
      const overhead = imageSize(base);
      const payload = Math.min(remaining - overhead, 16384);
      if (payload < 1) break;
      const split = Math.min(8192, payload);
      const effect: Effect = {
        ...base,
        before: ['SPY', 'trade', ready, full.slice(0, split), 0],
        after: ['SPY', 'trade', ready, full.slice(0, payload - split), 0],
      };
      workingEffects.push(effect);
      remaining -= imageSize(effect);
      outcomes[index] = { ...outcome, disposition: 'state' };
    }
    if (remaining === 0) break;
  }
  expect(remaining).toBe(0);
  expect(
    sealPlan(randomUUID(), workingEffects, outcomes, undefined, true, combinedWorkingImageBytes)
      .imageBytes,
  ).toBe(combinedWorkingImageBytes);
  expect(() =>
    sealPlan(
      randomUUID(),
      workingEffects,
      outcomes,
      undefined,
      true,
      combinedWorkingImageBytes - 1,
    ),
  ).toThrow('GUARDED_PLAN_REJECTED');

  const database = new DatabaseSync(':memory:');
  try {
    installGuardedSchema(database, combinedSettlementSchema);
    const generation = randomUUID();
    database.prepare('INSERT INTO durable_generation VALUES(1,1,?,0,0)').run(generation);
    const insert = database.prepare(
      "INSERT INTO durable_intent VALUES(1,3,?,1,2,?,1,2,?,?,?,?,?,'RESERVED',NULL,NULL,NULL)",
    );
    for (const excess of [0, 1]) {
      database.exec('BEGIN IMMEDIATE');
      try {
        const write = () =>
          insert.run(
            generation,
            hash,
            randomUUID(),
            hash,
            ' '.repeat(combinedPlanEvidenceBytes - 2 + excess),
            '{}',
            hash,
          );
        if (excess === 0) expect(write().changes).toBe(1);
        else expect(write).toThrow('CHECK constraint failed');
      } finally {
        database.exec('ROLLBACK');
      }
    }
    expect(database.prepare('SELECT count(*) AS n FROM durable_intent').get()?.n).toBe(0);
  } finally {
    database.close();
  }
});
