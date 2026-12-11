import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { expect, it } from 'vitest';
import { loadProviderConfig } from '../../src/config/provider-config.js';
import { loadMonitorConfig } from '../../src/config/monitor-config.js';
import { openMonitorStore } from '../../src/infrastructure/sqlite-monitor-store.js';
import type { MarketObservation } from '../../src/core/contracts/market-stream.js';
import type { EventId, CorrelationId } from '../../src/core/domain/identifiers.js';

const providers = loadProviderConfig({
  MARKET_DATA_PROVIDER: 'ALPACA',
  ALPACA_API_KEY_ID: 'mock-key',
  ALPACA_API_SECRET_KEY: 'mock-secret',
});
const config = loadMonitorConfig(providers, {
  MARKET_STREAM_ENABLED: 'true',
  MARKET_STREAM_SYMBOLS: 'SPY',
  CONDITION_MONITORING_ENABLED: 'true',
  CONDITION_THRESHOLD: '1.000000000000000000001',
});
const at = '2025-01-02T14:00:00.000Z';
function trade(id: string, instant: string, price: string): MarketObservation {
  return {
    id: id as EventId,
    correlationId: 'session' as CorrelationId,
    identity: id,
    sessionId: 'session',
    provider: 'alpaca',
    feed: 'iex',
    symbol: 'SPY',
    observedAt: instant,
    receivedAt: at,
    tape: 'B',
    kind: 'trade',
    tradeId: id,
    price,
    size: '1',
    exchange: 'V',
    conditions: [],
  };
}
const event = (id: string, ns: string, price: string) =>
  trade(id, `2025-01-02T14:00:00.${ns.padStart(9, '0')}Z`, price);

it('recovers durable state, suppresses duplicates and gap crossings, and prunes without losing latest state', () => {
  const dir = mkdtempSync(join(tmpdir(), 'monitor-test-'));
  const path = join(dir, 'store.db');
  try {
    const ready = '2025-01-02T13:58:59.000Z';
    const a = openMonitorStore(config, path, () => ready);
    const first = event('first', '1', '1');
    try {
      a.sessionStarted('session', ready);
      a.sessionReady('session', ready);
      expect(a.write([first]).conditions).toBe(0);
      expect(a.write([event('equal', '2', '1.000000000000000000001')]).conditions).toBe(0);
      expect(a.write([event('cross', '3', '1.000000000000000000002')]).conditions).toBe(1);
      expect(a.write([event('same', '4', '2')]).conditions).toBe(0);
      expect(a.write([event('late', '2', '0.5')]).late).toBe(1);
      expect(a.status(500, Date.parse(at))).toMatchObject({
        observations: 5,
        activeGaps: 1,
        freshness: [{ symbol: 'SPY', quote: 'missing', trade: 'fresh' }],
      });
    } finally {
      a.close();
    }
    const restart = '2025-01-02T14:00:10.000Z';
    const recovery = (id: string, ns: string, price: string): MarketObservation => ({
      ...event(id, ns, price),
      sessionId: 'next',
      receivedAt: '2025-01-02T14:01:12.001Z',
      observedAt: `2025-01-02T14:01:12.${ns.padStart(9, '0')}Z`,
    });
    const b = openMonitorStore(config, path, () => restart);
    try {
      expect(b.status(500, Date.parse(at))).toMatchObject({
        observations: 5,
        activeGaps: 2,
        freshness: [{ trade: 'uncertain' }],
      });
      expect(b.write([first]).duplicates).toBe(1);
      b.sessionStarted('next', restart);
      b.sessionReady('next', restart);
      expect(b.write([recovery('after-gap', '5', '1')]).conditions).toBe(0);
      expect(b.write([recovery('above', '6', '2'), recovery('below', '7', '1')]).conditions).toBe(
        2,
      );
      const inspect = new DatabaseSync(path, { readOnly: true });
      try {
        expect(inspect.prepare('PRAGMA user_version').get()?.user_version).toBe(3);
        expect(
          inspect
            .prepare('SELECT trigger_id FROM conditions ORDER BY rowid')
            .all()
            .map((r) => r.trigger_id),
        ).toEqual(['cross', 'above', 'below']);
        expect(
          inspect.prepare("SELECT reason FROM sessions WHERE id='session'").get()?.reason,
        ).toBe('process_interruption');
      } finally {
        inspect.close();
      }
      b.prune('2026-01-01T00:00:00.000Z', 100);
      expect(b.status(500, Date.parse('2025-01-02T14:01:13Z'))).toMatchObject({
        observations: 0,
        durableConditions: 0,
        latest: [{ observed: '2025-01-02T14:01:12.000000007Z' }],
        freshness: [{ quote: 'missing', trade: 'stale' }],
      });
    } finally {
      b.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

it('rolls back the whole transaction and refuses unsupported schema versions', () => {
  const dir = mkdtempSync(join(tmpdir(), 'monitor-rollback-'));
  const path = join(dir, 'store.db');
  try {
    const store = openMonitorStore(config, path);
    try {
      const first = event('duplicate-id', '1', '1');
      expect(() => store.write([first, { ...first, identity: 'other' }])).toThrow();
      expect(store.status(1000, Date.parse(at))).toMatchObject({
        observations: 0,
        latest: [],
        durableConditions: 0,
      });
    } finally {
      store.close();
    }
    const schema = new DatabaseSync(path);
    schema.exec('PRAGMA user_version=99');
    schema.close();
    expect(() => openMonitorStore(config, path)).toThrow('Unsupported monitoring schema version');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

it('enforces the SQLite page high-water limit without reporting a failed batch as committed', () => {
  const dir = mkdtempSync(join(tmpdir(), 'monitor-limit-'));
  const path = join(dir, 'store.db');
  const store = openMonitorStore({ ...config, MARKET_DB_MAX_MIB: 2 }, path);
  try {
    const sample = { ...event('identity', '1', '1'), conditions: ['x'.repeat(2 * 1024 * 1024)] };
    expect(() => store.write([sample])).toThrow();
    expect(store.status(500, Date.parse(at))).toMatchObject({
      observations: 0,
      durableConditions: 0,
    });
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

it('preserves the seven-day window and records gap loss inside the 128 MiB limit', () => {
  const dir = mkdtempSync(join(tmpdir(), 'monitor-reserve-'));
  const path = join(dir, 'store.db');
  try {
    const store = openMonitorStore(config, path, () => at);
    try {
      store.sessionStarted('session', at);
      const large = 'x'.repeat(1024 * 1024);
      const write = (i: number) =>
        store.write([{ ...event(String(i), String(i), '1'), conditions: [large] }]);
      for (let i = 0; i < 110; i++) write(i);
      expect(store.status(500, Date.parse(at))).toMatchObject({
        storage: { capacityState: 'warning', maxPageCount: 32768, reserve: 2048, journalBytes: 0 },
      });
      store.prune('2024-12-26T14:00:00.000Z', 100);
      let accepted = 110;
      let stopped = false;
      for (; accepted < 128; accepted++) {
        try {
          write(accepted);
        } catch (error) {
          expect(error).toMatchObject({
            diagnostic: {
              category: 'capacity',
              capacityProtection: 'retention_budget_conflict',
              rollback: 'succeeded',
            },
          });
          stopped = true;
          break;
        }
      }
      expect(stopped).toBe(true);
      store.sessionEnded('session', at, 'storage_failure', [
        {
          sessionId: 'session',
          symbol: 'SPY',
          kind: 'trade',
          count: 1,
          earliestObservedAt: at,
          latestObservedAt: at,
          earliestReceivedAt: at,
          latestReceivedAt: at,
        },
      ]);
      expect(store.status(500, Date.parse(at))).toMatchObject({
        observations: accepted,
        retainedKnownLoss: 1,
        activeGaps: 2,
      });
    } finally {
      store.close();
    }
    const reopened = openMonitorStore(config, path, () => at);
    try {
      expect(reopened.status(500, Date.parse(at))).toMatchObject({ retainedKnownLoss: 1 });
    } finally {
      reopened.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
