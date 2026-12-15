import { describe, expect, it } from 'vitest';
import { compareStrategyPosition } from '../../src/core/execution/reconcile.js';
const position = (symbol: string, quantity: string) => ({
  symbol,
  quantity,
  side: 'long' as const,
  averageEntryPrice: '1',
  marketValue: '1',
  unrealizedProfitLoss: '0',
});
describe('execution reconciliation', () => {
  it('matches SPY and reports unrelated positions', () => {
    expect(
      compareStrategyPosition(
        'SPY',
        '10',
        [position('QQQ', '2'), position('SPY', '10')],
        ['td6-' + 'a'.repeat(40)],
      ),
    ).toEqual({ outcome: 'MATCH', foreignSymbols: ['QQQ'] });
  });
  it('fails closed on strategy position mismatch', () => {
    expect(compareStrategyPosition('SPY', '10', [position('SPY', '9')], [])).toEqual({
      outcome: 'MISMATCH',
      reason: 'RECONCILE_MISMATCH',
    });
  });
  it('fails closed on a foreign open order', () => {
    expect(compareStrategyPosition('SPY', '0', [], ['manual'])).toEqual({
      outcome: 'MISMATCH',
      reason: 'FOREIGN_ORDER',
    });
  });
});
