import { afterEach, describe, expect, it } from 'vitest';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { openExecutionStore } from '../../src/infrastructure/execution/sqlite-execution-store.js';
import type { ExecutionRequest } from '../../src/core/domain/trading.js';
import { clientOrderId } from '../../src/core/execution/authorizer.js';
const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});
const request = (id = 'r1', decision = 'd1'): ExecutionRequest => ({
  id: id as ExecutionRequest['id'],
  proposalId: 'p1' as ExecutionRequest['proposalId'],
  decisionRecordId: decision as ExecutionRequest['decisionRecordId'],
  strategyId: 'S-TREND' as ExecutionRequest['strategyId'],
  initiatingEventId: 'e1' as ExecutionRequest['initiatingEventId'],
  correlationId: 'c1' as ExecutionRequest['correlationId'],
  portfolioId: 'paper-main' as ExecutionRequest['portfolioId'],
  mode: 'PAPER',
  authorizedAt: '2026-12-15T15:00:00Z',
  clientOrderId: clientOrderId(decision),
  order: {
    symbol: 'SPY',
    side: 'BUY',
    quantity: '2',
    orderType: 'LIMIT',
    limitPrice: '100.50',
    timeInForce: 'DAY',
  },
});
let lastPath = '';
function store() {
  const root = mkdtempSync(join(tmpdir(), 'm06-store-'));
  roots.push(root);
  lastPath = join(root, 'execution.db');
  return openExecutionStore({
    path: lastPath,
    maxBytes: 64 * 1024 * 1024,
    retentionDays: 3650,
  });
}
describe('execution store', () => {
  it('persists before submission and enforces one request per decision', () => {
    const db = store();
    try {
      db.persistAuthorized(request(), '{}');
      expect(db.readRequest('r1')?.state).toBe('SUBMITTING');
      expect(() => {
        db.persistAuthorized(request('r2'), '{}');
      }).toThrow();
      db.markSubmitted('r1', 'order_1', '2026-12-15T15:00:01Z');
      expect(db.readRequest('r1')).toMatchObject({
        state: 'SUBMITTED',
        providerOrderId: 'order_1',
      });
    } finally {
      db.close();
    }
  });
  it('records stop/resume and refuses a concurrent cycle lease', () => {
    const db = store();
    try {
      db.setStopped({ stopped: true, actor: 'owner', reason: 'test', at: '2026-12-15T15:00:00Z' });
      expect(db.isStopped()).toBe(true);
      db.setStopped({
        stopped: false,
        actor: 'owner',
        reason: 'resume',
        at: '2026-12-15T15:00:01Z',
      });
      expect(db.isStopped()).toBe(false);
      expect(db.acquireCycle('c1', '2026-12-15T15:00:00Z', '60')).toBe(true);
      expect(db.acquireCycle('c2', '2026-12-15T15:00:30Z', '60')).toBe(false);
      db.releaseCycle('c1');
      expect(db.acquireCycle('c2', '2026-12-15T15:00:30Z', '60')).toBe(true);
    } finally {
      db.close();
    }
  });
  it('derives expected holdings from latest provider fill states', () => {
    const db = store();
    try {
      db.persistAuthorized(request(), '{}');
      db.markSubmitted('r1', 'order_1', '2026-12-15T15:00:01Z');
      db.appendOrderState(
        'r1',
        {
          id: 'order_1',
          clientOrderId: request().clientOrderId,
          symbol: 'SPY',
          side: 'buy',
          quantity: '2',
          filledQuantity: '1',
          limitPrice: '100.50',
          averageFillPrice: '100',
          status: 'partially_filled',
          submittedAt: '2026-12-15T15:00:00Z',
          filledAt: '2026-12-15T15:00:02Z',
        },
        '2026-12-15T15:00:02Z',
      );
      expect(db.expectedQuantity('SPY')).toBe('1');
    } finally {
      db.close();
    }
  });
  it('prunes only terminal history beyond the configured retention horizon', () => {
    const db = store();
    try {
      db.persistAuthorized(request(), '{}');
      db.markSubmitted('r1', 'order_1', '2026-12-15T15:00:01Z');
      db.appendOrderState(
        'r1',
        {
          id: 'order_1',
          clientOrderId: request().clientOrderId,
          symbol: 'SPY',
          side: 'buy',
          quantity: '2',
          filledQuantity: '2',
          limitPrice: '100.50',
          averageFillPrice: '100',
          status: 'filled',
          submittedAt: '2026-12-15T15:00:00Z',
          filledAt: '2026-12-15T15:00:02Z',
        },
        '2026-12-15T15:00:02Z',
      );
      db.recordCycle('future', '2040-12-15T15:00:00Z', {});
      expect(db.listRequests()).toEqual([]);
    } finally {
      db.close();
    }
  });
  it('keeps partial fills active and removes terminal orders from refresh work', () => {
    const db = store();
    try {
      db.persistAuthorized(request(), '{}');
      db.markSubmitted('r1', 'order_1', '2026-12-15T15:00:01Z');
      const state = (status: 'partially_filled' | 'expired' | 'canceled') => ({
        id: 'order_1',
        clientOrderId: request().clientOrderId,
        symbol: 'SPY',
        side: 'buy' as const,
        quantity: '2',
        filledQuantity: '1',
        limitPrice: '100.50',
        averageFillPrice: '100',
        status,
        submittedAt: '2026-12-15T15:00:00Z',
        filledAt: null,
      });
      db.appendOrderState('r1', state('partially_filled'), '2026-12-15T15:00:02Z');
      expect(db.listActiveSubmitted()).toHaveLength(1);
      db.appendOrderState('r1', state('expired'), '2026-12-15T21:00:00Z');
      expect(db.listActiveSubmitted()).toHaveLength(0);
      db.appendOrderState('r1', state('canceled'), '2026-12-15T21:00:01Z');
      expect(db.listActiveSubmitted()).toHaveLength(0);
      expect(db.expectedQuantity('SPY')).toBe('1');
    } finally {
      db.close();
    }
  });
  it('finds a completed cycle only for its own session date', () => {
    const db = store();
    try {
      db.recordCycle('refused', '2026-12-15T15:00:00Z', { outcome: 'REFUSED' });
      expect(db.completedCycleExists('2026-12-15')).toBe(false);
      db.recordCycle('done', '2026-12-15T15:05:00Z', { outcome: 'COMPLETED' });
      expect(db.completedCycleExists('2026-12-15')).toBe(true);
      expect(db.completedCycleExists('2026-12-16')).toBe(false);
      expect(db.completedCycleExists('2026-12-14')).toBe(false);
    } finally {
      db.close();
    }
  });
  it('keeps one stored order state per distinct provider state', () => {
    const db = store();
    try {
      db.persistAuthorized(request(), '{}');
      db.markSubmitted('r1', 'order_1', '2026-12-15T15:00:01Z');
      const state = {
        id: 'order_1',
        clientOrderId: request().clientOrderId,
        symbol: 'SPY',
        side: 'buy' as const,
        quantity: '2',
        filledQuantity: '0',
        limitPrice: '100.50',
        averageFillPrice: null,
        status: 'new' as const,
        submittedAt: '2026-12-15T15:00:00Z',
        filledAt: null,
      };
      db.appendOrderState('r1', state, '2026-12-15T15:00:02Z');
      db.appendOrderState('r1', state, '2026-12-15T15:00:03Z');
      expect(db.exportRecords().orderEvents).toHaveLength(1);
      db.appendOrderState('r1', { ...state, status: 'accepted' }, '2026-12-15T15:00:04Z');
      expect(db.exportRecords().orderEvents).toHaveLength(2);
    } finally {
      db.close();
    }
  });
  it('uses a rollback journal with full sync, one request per decision, and append-only cycles', () => {
    const db = store();
    db.recordCycle('c1', '2026-12-15T15:00:00Z', { outcome: 'COMPLETED' });
    db.close();
    const raw = new DatabaseSync(lastPath);
    try {
      expect(raw.prepare('PRAGMA journal_mode').get()).toEqual({ journal_mode: 'delete' });
      const requests = raw
        .prepare("SELECT sql FROM sqlite_master WHERE type='table' AND name='requests'")
        .get() as { sql: string };
      expect(requests.sql).toContain('decision_id TEXT NOT NULL UNIQUE');
      expect(() => {
        raw.exec("UPDATE cycle_records SET record_json='{}'");
      }).toThrow(/EXECUTION_APPEND_ONLY/);
    } finally {
      raw.close();
    }
    // synchronous is per connection, so check the store sets it on every open.
    const source = readFileSync(
      new URL('../../src/infrastructure/execution/sqlite-execution-store.ts', import.meta.url),
      'utf8',
    );
    expect(source).toContain('PRAGMA journal_mode=DELETE; PRAGMA synchronous=FULL');
  });
  it('refuses to total a stored order state without a filled quantity (M06R2-01)', () => {
    const db = store();
    db.persistAuthorized(request(), '{}');
    db.close();
    const raw = new DatabaseSync(lastPath);
    try {
      raw
        .prepare(
          'INSERT INTO order_events(request_id,observed_at,observed_at_ns,order_json) VALUES(?,?,?,?)',
        )
        .run('r1', '2026-12-15T15:00:02Z', 1_765_810_802_000_000_000n, '{"status":"new"}');
    } finally {
      raw.close();
    }
    const reopened = openExecutionStore({
      path: lastPath,
      maxBytes: 64 * 1024 * 1024,
      retentionDays: 3650,
    });
    try {
      expect(() => reopened.expectedQuantity('SPY')).toThrow('Execution store failure: state');
    } finally {
      reopened.close();
    }
  });
  it('refuses to delete cycle records inside the retention window (M06R2-01)', () => {
    const db = store();
    db.recordCycle('c1', '2026-12-15T15:00:00Z', { outcome: 'COMPLETED' });
    db.close();
    const raw = new DatabaseSync(lastPath);
    try {
      expect(() => {
        raw.exec("DELETE FROM cycle_records WHERE cycle_id='c1'");
      }).toThrow(/EXECUTION_RETENTION_ONLY/);
      expect(raw.prepare('SELECT COUNT(*) AS n FROM cycle_records').get()).toEqual({ n: 1 });
    } finally {
      raw.close();
    }
  });
});
