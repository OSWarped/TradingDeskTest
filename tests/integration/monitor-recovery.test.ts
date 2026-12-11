import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { spawnSync } from 'node:child_process';
import { describe, expect, it } from 'vitest';
import { openMonitorStore } from '../../src/infrastructure/sqlite-monitor-store.js';
import { loadMonitorConfig } from '../../src/config/monitor-config.js';
import { loadProviderConfig } from '../../src/config/provider-config.js';
import type { MarketObservation, ObservationLoss } from '../../src/core/contracts/market-stream.js';
import type { CorrelationId, EventId } from '../../src/core/domain/identifiers.js';
import { addLosses } from '../../src/app/observation-loss.js';

const config = {
  ...loadMonitorConfig(loadProviderConfig({}), { MARKET_STREAM_SYMBOLS: 'SPY,QQQ' }),
  condition: { symbol: 'SPY', threshold: '10' },
};
const time = (suffix: string) => `2025-01-02T14:${suffix}Z`;
const trade = (
  id: string,
  observed: string,
  received: string,
  sessionId = 'old',
  price = '9',
): MarketObservation => ({
  id: id as EventId,
  identity: id,
  correlationId: sessionId as CorrelationId,
  sessionId,
  provider: 'alpaca',
  feed: 'iex',
  symbol: 'SPY',
  kind: 'trade',
  tradeId: id,
  price,
  size: '1',
  exchange: 'V',
  observedAt: time(observed),
  receivedAt: time(received),
  conditions: [],
  tape: 'B',
});
const quote = (event: MarketObservation): MarketObservation => ({
  ...event,
  kind: 'quote',
  bid: '9',
  ask: '10',
  bidSize: '1',
  askSize: '1',
  bidExchange: 'V',
  askExchange: 'V',
});

function removeV3Metadata(db: DatabaseSync) {
  db.exec(`
    DROP TRIGGER observation_eligibility_required;
    DROP TRIGGER observation_eligibility_immutable;
    ALTER TABLE observations DROP COLUMN eligibility_policy_version;
    ALTER TABLE observations DROP COLUMN eligibility_reason;
    ALTER TABLE observations DROP COLUMN eligibility;
    PRAGMA user_version=2;
  `);
}

function withDatabase(test: (path: string) => void) {
  const dir = mkdtempSync(join(tmpdir(), 'm02-recovery-'));
  try {
    test(join(dir, 'test.db'));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

describe('post-gap recovery', () => {
  it('rejects the original false crossing and keeps replay history without restoring either channel', () => {
    withDatabase((path) => {
      const db = openMonitorStore(config, path, () => time('00:00.000'));
      try {
        db.sessionStarted('old', time('00:00.000'));
        db.sessionReady('old', time('00:00.000'));
        const initial = trade('initial', '01:00.000000001', '01:00.001');
        expect(db.write([initial]).historyOnly).toBe(0);
        db.sessionEnded('old', time('01:10.000'), 'disconnect');
        db.sessionStarted('new', time('01:11.000'));
        expect(
          db.write([trade('unready', '03:00.000000001', '03:00.001', 'new')]).historyOnly,
        ).toBe(1);
        db.sessionReady('new', time('01:12.000'));
        const delayed = [
          trade('a', '01:02.000000001', '01:13.000', 'new'),
          trade('b', '01:03.000000001', '01:13.000', 'new', '11'),
          trade('in-gap', '01:11.000000001', '02:13.000', 'new', '12'),
          trade('obsolete', '02:13.000000001', '02:13.001', 'old', '12'),
          trade('early-receipt', '02:13.000000001', '01:11.999', 'new', '12'),
          trade('before', '02:11.999999999', '02:13.000', 'new', '11'),
          trade('exact', '02:12.000000000', '02:13.000', 'new', '11'),
        ];
        expect(db.write(delayed)).toMatchObject({ accepted: 7, historyOnly: 7, conditions: 0 });
        expect(db.status(60_000, Date.parse(time('02:13.000')))).toMatchObject({
          observations: 9,
          activeGaps: 4,
          durableConditions: 0,
          latest: [{ observed: initial.observedAt, uncertain: 1 }],
        });
        const provenance = new DatabaseSync(path, { readOnly: true });
        try {
          const select = provenance.prepare(
            'SELECT eligibility,eligibility_reason,eligibility_policy_version FROM observations WHERE id=?',
          );
          for (const [id, reason] of [
            ['unready', 'SESSION_NOT_READY'],
            ['obsolete', 'SESSION_NOT_CURRENT'],
            ['early-receipt', 'RECEIPT_BEFORE_SESSION_READY'],
            ['exact', 'OBSERVATION_NOT_AFTER_RECOVERY_BOUNDARY'],
            ['before', 'OBSERVATION_NOT_AFTER_RECOVERY_BOUNDARY'],
          ] as const) {
            expect(select.get(id)).toMatchObject({
              eligibility: 'HISTORY_ONLY',
              eligibility_reason: reason,
              eligibility_policy_version: 1,
            });
          }
        } finally {
          provenance.close();
        }
        const first = trade('first', '02:12.000000001', '02:12.001', 'new', '10');
        expect(db.write([first]).conditions).toBe(0);
        expect(db.status(60_000, Date.parse(time('02:13.000')))).toMatchObject({
          activeGaps: 3,
          freshness: [
            { trade: 'fresh', quote: 'missing' },
            { trade: 'missing', quote: 'missing' },
          ],
        });
        expect(
          db.write([trade('baseline', '02:12.000000002', '02:12.001', 'new', '11')]).conditions,
        ).toBe(0);
        expect(
          db.write([trade('cross', '02:12.000000003', '02:12.001', 'new', '9')]).conditions,
        ).toBe(1);
        expect(
          db.write([quote(trade('quote', '02:12.000000001', '02:12.001', 'new'))]).historyOnly,
        ).toBe(0);
        expect(db.status(60_000, Date.parse(time('02:13.000')))).toMatchObject({
          activeGaps: 2,
          durableConditions: 1,
        });
      } finally {
        db.close();
      }
    });
  });

  it('rolls back recovery and uses a fresh boundary after a second interruption and reopen', () => {
    withDatabase((path) => {
      const db = openMonitorStore(config, path, () => time('00:00.000'));
      try {
        db.sessionStarted('old', time('00:00.000'));
        db.sessionReady('old', time('00:00.000'));
        const eligible = trade('rollback', '01:00.000000001', '01:00.001');
        expect(() => db.write([eligible, { ...eligible, identity: 'conflict' }])).toThrow();
        expect(db.status(1000, 0)).toMatchObject({
          observations: 0,
          latest: [],
          activeGaps: 4,
          durableConditions: 0,
        });
        db.sessionEnded('old', time('01:10.000'), 'disconnect');
        db.sessionStarted('second', time('01:11.000'));
        db.sessionReady('second', time('01:12.000'));
      } finally {
        db.close();
      }
      const reopened = openMonitorStore(config, path, () => time('01:30.000'));
      try {
        reopened.sessionStarted('third', time('01:31.000'));
        reopened.sessionReady('third', time('01:32.000'));
        expect(
          reopened.write([
            trade('second', '02:33.000000001', '02:33.001', 'second'),
            trade('expired-boundary', '02:12.000000001', '02:33.001', 'third'),
          ]),
        ).toMatchObject({ historyOnly: 2, conditions: 0 });
        expect(
          reopened.write([trade('third', '02:32.000000001', '02:32.001', 'third')]).historyOnly,
        ).toBe(0);
        expect(reopened.status(1000, Date.parse(time('02:33.000')))).toMatchObject({
          activeGaps: 3,
          observations: 3,
        });
      } finally {
        reopened.close();
      }
    });
  });
});

it('persists bounded grouped loss and removes neither active gaps nor their loss summaries during pruning', () => {
  withDatabase((path) => {
    const db = openMonitorStore(config, path, () => time('00:00.000'));
    const first = trade('one', '01:01.000000001', '01:02.000');
    const second = trade('two', '01:01.000000002', '01:03.000');
    const third = { ...quote(trade('three', '01:01.000000003', '01:04.000')), symbol: 'QQQ' };
    const groups = new Map<string, ObservationLoss>();
    // Two admitted events and the rejected overflow event each contribute once.
    addLosses(groups, [first, second, third]);
    expect(groups.size).toBe(2);
    try {
      db.sessionStarted('old', time('00:00.000'));
      db.sessionReady('old', time('00:00.000'));
      db.write([trade('baseline', '01:00.000000001', '01:00.001')]);
      db.sessionEnded('old', time('01:10.000'), 'queue_overflow', [...groups.values()]);
    } finally {
      db.close();
    }
    const reopened = openMonitorStore(config, path, () => time('01:20.000'));
    try {
      reopened.prune(time('59:00.000'), 100);
      expect(reopened.status(1000, 0)).toMatchObject({
        retainedKnownLoss: 3,
        activeGaps: 4,
        observations: 0,
      });
      const read = new DatabaseSync(path, { readOnly: true });
      try {
        expect(read.prepare('SELECT * FROM observation_losses ORDER BY id').all()).toMatchObject([
          {
            session_id: 'old',
            symbol: 'SPY',
            kind: 'trade',
            count: 2,
            first_observed: first.observedAt,
            last_observed: second.observedAt,
            first_received: first.receivedAt,
            last_received: second.receivedAt,
            reason: 'queue_overflow',
            detected: time('01:10.000000000'),
          },
          {
            session_id: 'old',
            symbol: 'QQQ',
            kind: 'quote',
            count: 1,
            first_received: third.receivedAt,
          },
        ]);
        expect(
          read
            .prepare(
              "SELECT started,external_loss_unknown FROM gaps WHERE symbol='SPY' AND kind='trade' AND resumed IS NULL",
            )
            .get(),
        ).toMatchObject({ started: time('01:02.000000000'), external_loss_unknown: 1 });
      } finally {
        read.close();
      }
    } finally {
      reopened.close();
    }
  });
});

it('retains ingest eligibility across pruning, reconnect, duplicate delivery, and reopen', () => {
  withDatabase((path) => {
    const db = openMonitorStore(config, path, () => time('00:00.000'));
    const delayed = trade('delayed', '01:04.000000001', '05:00.000');
    try {
      db.sessionStarted('old', time('00:00.000'));
      db.sessionReady('old', time('00:00.000'));
      db.sessionEnded('old', time('00:01.000'), 'disconnect');
      db.sessionStarted('next', time('00:02.000'));
      db.sessionReady('next', time('00:02.000'));
      expect(db.write([delayed]).historyOnly).toBe(1);
      expect(
        db.write([trade('recovery', '01:03.000000001', '01:03.001', 'next')]).historyOnly,
      ).toBe(0);
      const recovered = new DatabaseSync(path, { readOnly: true });
      try {
        expect(
          recovered
            .prepare(
              "SELECT eligibility,eligibility_reason,eligibility_policy_version FROM observations WHERE id='recovery'",
            )
            .get(),
        ).toMatchObject({
          eligibility: 'STATE_ELIGIBLE',
          eligibility_reason: 'RECOVERY_ELIGIBLE',
          eligibility_policy_version: 1,
        });
      } finally {
        recovered.close();
      }
      expect(db.write([{ ...delayed, sessionId: 'next' }]).duplicates).toBe(1);
      expect(db.write([trade('new', '01:04.000000002', '05:00.000', 'next')]).historyOnly).toBe(0);
      // A valid session/recovery decision does not override chronological ordering.
      expect(db.write([trade('late', '01:04.000000001', '05:01.000', 'next')]).late).toBe(1);
      expect(db.write([trade('receipt', '01:04.000000003', '00:01.999', 'next')]).historyOnly).toBe(
        1,
      );
      db.invalidate(['QQQ'], 'disconnect', time('05:00.000'), 'trade');
      expect(
        db.write([
          { ...trade('receipt-boundary', '06:00.000000001', '06:00.000', 'next'), symbol: 'QQQ' },
        ]).historyOnly,
      ).toBe(1);
      db.prune(time('03:00.000'), 100);
    } finally {
      db.close();
    }

    const reopened = openMonitorStore(config, path, () => time('06:05.000'));
    try {
      const read = new DatabaseSync(path, { readOnly: true });
      try {
        expect(read.prepare("SELECT count(*) AS n FROM sessions WHERE id='old'").get()?.n).toBe(0);
        expect(
          read.prepare('SELECT count(*) AS n FROM gaps WHERE resumed IS NOT NULL').get()?.n,
        ).toBe(0);
        expect(
          read
            .prepare(
              'SELECT id,eligibility,eligibility_reason,eligibility_policy_version FROM observations ORDER BY id',
            )
            .all(),
        ).toEqual([
          {
            id: 'delayed',
            eligibility: 'HISTORY_ONLY',
            eligibility_reason: 'SESSION_NOT_CURRENT',
            eligibility_policy_version: 1,
          },
          {
            id: 'late',
            eligibility: 'STATE_ELIGIBLE',
            eligibility_reason: 'CURRENT_SESSION_ELIGIBLE',
            eligibility_policy_version: 1,
          },
          {
            id: 'new',
            eligibility: 'STATE_ELIGIBLE',
            eligibility_reason: 'CURRENT_SESSION_ELIGIBLE',
            eligibility_policy_version: 1,
          },
          {
            id: 'receipt-boundary',
            eligibility: 'HISTORY_ONLY',
            eligibility_reason: 'RECEIPT_NOT_AFTER_RECOVERY_BOUNDARY',
            eligibility_policy_version: 1,
          },
        ]);
      } finally {
        read.close();
      }
      const inspection = spawnSync(
        process.execPath,
        ['--import', 'tsx', 'src/inspect-market.ts', path],
        {
          encoding: 'utf8',
          timeout: 5_000,
        },
      );
      expect(inspection.status).toBe(0);
      expect(JSON.parse(inspection.stdout) as unknown).toMatchObject({
        eligibilityCounts: [
          { eligibility: 'HISTORY_ONLY', count: 2 },
          { eligibility: 'STATE_ELIGIBLE', count: 2 },
        ],
      });
    } finally {
      reopened.close();
    }
  });
});

it('migrates populated v2 data with unknown eligibility and preserves condition and loss provenance', () => {
  withDatabase((path) => {
    const first = openMonitorStore(config, path, () => time('00:00.000'));
    try {
      first.sessionStarted('old', time('00:00.000'));
      first.sessionReady('old', time('00:00.000'));
      first.write([
        trade('base', '01:01.000000001', '01:01.001'),
        trade('cross', '01:02.000000001', '01:02.001', 'old', '11'),
      ]);
      first.sessionEnded('old', time('01:04.000'), 'queue_overflow', [
        {
          sessionId: 'old',
          symbol: 'SPY',
          kind: 'trade',
          count: 1,
          earliestObservedAt: time('01:03.000000001'),
          latestObservedAt: time('01:03.000000001'),
          earliestReceivedAt: time('01:03.001'),
          latestReceivedAt: time('01:03.001'),
        },
      ]);
    } finally {
      first.close();
    }
    const legacy = new DatabaseSync(path);
    try {
      removeV3Metadata(legacy);
    } finally {
      legacy.close();
    }
    for (let run = 0; run < 2; run++) {
      const migrated = openMonitorStore(config, path, () => time('02:00.000'));
      try {
        expect(migrated.status(1000, 0)).toMatchObject({
          observations: run === 0 ? 2 : 1,
          durableConditions: 1,
          retainedKnownLoss: 1,
          latest: [{ uncertain: 1 }],
        });
        migrated.prune(time('01:01.500'), 100);
        const read = new DatabaseSync(path);
        try {
          expect(
            read
              .prepare(
                "SELECT eligibility,eligibility_reason,eligibility_policy_version,observed FROM observations WHERE id='cross'",
              )
              .get(),
          ).toMatchObject({
            eligibility: 'UNKNOWN',
            eligibility_reason: 'LEGACY_UNKNOWN',
            eligibility_policy_version: null,
            observed: time('01:02.000000001'),
          });
          expect(read.prepare('SELECT trigger_id FROM conditions').get()?.trigger_id).toBe('cross');
          expect(read.prepare('PRAGMA foreign_key_check').all()).toEqual([]);
          expect(() => {
            read.exec(
              "UPDATE observations SET eligibility='STATE_ELIGIBLE',eligibility_reason='CURRENT_SESSION_ELIGIBLE',eligibility_policy_version=1 WHERE id='cross'",
            );
          }).toThrow(/immutable/);
        } finally {
          read.close();
        }
      } finally {
        migrated.close();
      }
    }
  });
});

it('rolls back a failed v2 eligibility migration without promoting legacy data', () => {
  withDatabase((path) => {
    openMonitorStore(config, path, () => time('00:00.000')).close();
    const legacy = new DatabaseSync(path);
    try {
      removeV3Metadata(legacy);
      legacy.exec('ALTER TABLE observations ADD COLUMN eligibility_reason TEXT');
    } finally {
      legacy.close();
    }
    expect(() => openMonitorStore(config, path)).toThrow('Monitoring storage operation failed');
    const read = new DatabaseSync(path, { readOnly: true });
    try {
      expect(read.prepare('PRAGMA user_version').get()?.user_version).toBe(2);
      expect(
        read
          .prepare('PRAGMA table_info(observations)')
          .all()
          .map((row) => row.name),
      ).not.toContain('eligibility');
    } finally {
      read.close();
    }
  });
});

it('migrates a version-one database in place and preserves observations as uncertain', () => {
  withDatabase((path) => {
    const old = openMonitorStore(config, path, () => time('00:00.000'));
    try {
      old.sessionStarted('old', time('00:00.000'));
      old.sessionReady('old', time('00:00.000'));
      old.write([trade('retained', '01:00.000000001', '01:00.002')]);
    } finally {
      old.close();
    }
    const legacy = new DatabaseSync(path);
    try {
      removeV3Metadata(legacy);
      legacy.exec(`DROP TABLE observation_losses;
      ALTER TABLE gaps DROP COLUMN detected;
      ALTER TABLE gaps DROP COLUMN recovered_session;
      ALTER TABLE gaps DROP COLUMN recovery_boundary;
      ALTER TABLE gaps DROP COLUMN external_loss_unknown;
      PRAGMA user_version=1;`);
    } finally {
      legacy.close();
    }
    const migrated = openMonitorStore(config, path, () => time('02:00.000'));
    try {
      expect(migrated.status(1000, 0)).toMatchObject({
        observations: 1,
        latest: [{ uncertain: 1 }],
        retainedKnownLoss: 0,
      });
      const read = new DatabaseSync(path, { readOnly: true });
      try {
        expect(read.prepare('PRAGMA user_version').get()?.user_version).toBe(3);
      } finally {
        read.close();
      }
    } finally {
      migrated.close();
    }
  });
});

it('rolls back gap metadata on write failure and records malformed-frame loss as unknown', () => {
  withDatabase((path) => {
    const db = openMonitorStore(config, path, () => time('00:00.000'));
    try {
      db.sessionStarted('old', time('00:00.000'));
      db.sessionReady('old', time('00:00.000'));
      const first = trade('first', '01:00.000000001', '01:00.002');
      db.write([first]);
      expect(() => {
        db.sessionEnded('old', time('01:10.000'), 'queue_overflow', [
          {
            sessionId: 'old',
            symbol: 'SPY',
            kind: 'trade',
            count: 0,
            earliestObservedAt: first.observedAt,
            latestObservedAt: first.observedAt,
            earliestReceivedAt: first.receivedAt,
            latestReceivedAt: first.receivedAt,
          },
        ]);
      }).toThrow();
      expect(db.status(1000, Date.parse(time('01:00.500')))).toMatchObject({
        latest: [{ uncertain: 0 }],
        activeGaps: 3,
        retainedKnownLoss: 0,
      });
      db.sessionEnded('old', time('01:11.000'), 'invalid_frame');
      const read = new DatabaseSync(path, { readOnly: true });
      try {
        expect(
          read
            .prepare(
              "SELECT latest_reason,external_loss_unknown FROM gaps WHERE kind='trade' AND symbol='SPY' AND resumed IS NULL",
            )
            .get(),
        ).toMatchObject({ latest_reason: 'invalid_frame', external_loss_unknown: 1 });
        expect(read.prepare('SELECT count(*) AS count FROM observation_losses').get()?.count).toBe(
          0,
        );
      } finally {
        read.close();
      }
    } finally {
      db.close();
    }
  });
});
