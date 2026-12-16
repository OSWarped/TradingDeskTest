import { describe, expect, it } from 'vitest';
import { clientOrderId } from '../../src/core/execution/authorizer.js';
import { isPaperExecutionRequest } from '../../src/core/execution/validation.js';

const valid = () => ({
  id: 'request-1',
  proposalId: 'proposal-1',
  decisionRecordId: 'decision-1',
  strategyId: 'S-TREND',
  initiatingEventId: 'event-1',
  correlationId: 'cycle-1',
  portfolioId: 'paper-main',
  mode: 'PAPER',
  authorizedAt: '2026-12-15T15:00:00Z',
  clientOrderId: clientOrderId('decision-1'),
  order: {
    symbol: 'SPY',
    side: 'BUY',
    quantity: '1',
    orderType: 'LIMIT',
    limitPrice: '100.50',
    timeInForce: 'DAY',
  },
});

describe('persisted execution request validation', () => {
  it('accepts a complete deterministic paper request', () => {
    expect(isPaperExecutionRequest(valid())).toBe(true);
  });

  it.each([
    ['fractional quantity', { order: { quantity: '1.5' } }],
    ['negative quantity', { order: { quantity: '-1' } }],
    ['negative limit', { order: { limitPrice: '-2' } }],
    ['sub-cent limit', { order: { limitPrice: '100.501' } }],
    ['wrong client id', { clientOrderId: `td6-${'a'.repeat(40)}` }],
    ['wrong portfolio', { portfolioId: 'other' }],
    ['empty strategy id', { strategyId: '' }],
    ['missing initiating event', { initiatingEventId: '' }],
  ])('refuses %s', (_name, change) => {
    const request = valid() as Record<string, unknown>;
    if ('order' in change)
      request.order = { ...(request.order as Record<string, unknown>), ...change.order };
    else Object.assign(request, change);
    expect(isPaperExecutionRequest(request)).toBe(false);
  });
});
