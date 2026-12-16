import { describe, expect, it } from 'vitest';
import { authorizeExecution, clientOrderId } from '../../src/core/execution/authorizer.js';
import {
  digest,
  sha256Hex,
  canonicalJson,
  type CanonicalValue,
} from '../../src/core/risk/canonical.js';
import type { StoredDecision } from '../../src/core/risk/contracts.js';
import type { TradeProposalV2 } from '../../src/core/domain/trading.js';

const proposal: TradeProposalV2 = {
  version: 2,
  id: 'p1' as TradeProposalV2['id'],
  instrument: { symbol: 'SPY', assetClass: 'ETF', currency: 'USD' },
  side: 'BUY',
  quantity: '10',
  rationale: 'test',
  strategyId: 'S-TREND' as TradeProposalV2['strategyId'],
  initiatingEventId: 'event-1' as TradeProposalV2['initiatingEventId'],
  correlationId: 'cycle-1' as TradeProposalV2['correlationId'],
  createdAt: '2026-12-15T15:00:00Z',
  orderType: 'LIMIT',
  limitPrice: '100.50',
  timeInForce: 'DAY',
};
function stored(overrides: Partial<StoredDecision> = {}): StoredDecision {
  const base: Omit<StoredDecision, 'recordHash'> = {
    decisionId: 'decision-1',
    decidedAt: '2026-12-15T15:00:00Z',
    outcome: 'APPROVED',
    reasons: [],
    attribution: {
      proposalId: 'p1',
      strategyId: 'S-TREND',
      agentId: null,
      initiatingEventId: 'event-1',
      correlationId: 'cycle-1',
      symbol: 'SPY',
      side: 'BUY',
    },
    policyVersion: 'm04-risk-policy-v1',
    configHash: 'hash',
    snapshotDigest: null,
    proposalJson: canonicalJson(proposal as unknown as CanonicalValue),
    snapshotJson: null,
    computed: {},
  };
  const value = { ...base, ...overrides };
  return {
    ...value,
    recordHash: digest({
      decisionId: value.decisionId,
      decidedAt: value.decidedAt,
      outcome: value.outcome,
      reasons: value.reasons,
      attribution: { ...value.attribution },
      policyVersion: value.policyVersion,
      configHash: value.configHash,
      snapshotDigest: value.snapshotDigest,
      proposalJson: value.proposalJson,
      snapshotJson: value.snapshotJson,
      computed: { ...value.computed },
    }),
  };
}
const input = (overrides: Record<string, unknown> = {}) => ({
  proposal,
  decision: stored(),
  policyVersion: 'm04-risk-policy-v1',
  configHash: 'hash',
  mode: 'PAPER',
  stopped: false,
  requestExists: false,
  now: '2026-12-15T15:00:10Z',
  maxAgeSeconds: '30',
  ...overrides,
});
describe('deterministic execution authorizer', () => {
  it('creates one attributable paper request and deterministic client id', () => {
    const result = authorizeExecution(input(), () => 'request-1');
    expect(result.outcome).toBe('AUTHORIZED');
    if (result.outcome === 'AUTHORIZED') {
      expect(result.request).toMatchObject({
        id: 'request-1',
        strategyId: 'S-TREND',
        portfolioId: 'paper-main',
        mode: 'PAPER',
        clientOrderId: clientOrderId('decision-1'),
        order: { symbol: 'SPY', quantity: '10', orderType: 'LIMIT', timeInForce: 'DAY' },
      });
      expect(result.request.clientOrderId).toBe(`td6-${sha256Hex('decision-1').slice(0, 40)}`);
    }
  });
  it.each([
    ['DECISION_MISSING', { decision: null }],
    ['DECISION_INVALID', { decision: { ...stored(), recordHash: 'bad' } }],
    ['DECISION_INVALID', { decision: stored({ snapshotJson: '{}', snapshotDigest: 'tampered' }) }],
    [
      'DECISION_REJECTED',
      { decision: stored({ outcome: 'REJECTED', reasons: ['RISK_NOT_ARMED'] }) },
    ],
    ['PROPOSAL_MISMATCH', { decision: stored({ proposalJson: '{}' }) }],
    ['POLICY_MISMATCH', { configHash: 'other' }],
    ['AUTHORIZATION_STALE', { now: '2026-12-15T15:00:31Z' }],
    ['AUTHORIZATION_STALE', { decision: stored({ decidedAt: '2026-12-15T15:00:11Z' }) }],
    ['DUPLICATE_REQUEST', { requestExists: true }],
    ['MODE_NOT_PAPER', { mode: 'LIVE' }],
    ['TRADING_STOPPED', { stopped: true }],
  ] as const)('refuses %s', (reason, override) => {
    expect(authorizeExecution(input(override))).toEqual({ outcome: 'REFUSED', reason });
  });
  it('refuses missing proposal attribution after verifying the matching decision', () => {
    const unattributed = { ...proposal, strategyId: '' as TradeProposalV2['strategyId'] };
    const matching = stored({
      proposalJson: canonicalJson(unattributed as unknown as CanonicalValue),
    });
    expect(authorizeExecution(input({ proposal: unattributed, decision: matching }))).toEqual({
      outcome: 'REFUSED',
      reason: 'ATTRIBUTION_MISSING',
    });
  });
});
