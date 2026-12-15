import { afterEach, describe, expect, it } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { openExecutionStore } from '../../src/infrastructure/execution/sqlite-execution-store.js';
import type { ExecutionRequest } from '../../src/core/domain/trading.js';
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
  clientOrderId: `td6-${decision.padEnd(40, 'a').slice(0, 40)}`,
  order: {
    symbol: 'SPY',
    side: 'BUY',
    quantity: '2',
    orderType: 'LIMIT',
    limitPrice: '100.50',
    timeInForce: 'DAY',
  },
});
function store() {
  const root = mkdtempSync(join(tmpdir(), 'm06-store-'));
  roots.push(root);
  return openExecutionStore({
    path: join(root, 'execution.db'),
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
});
