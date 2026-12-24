import { randomUUID } from 'node:crypto';
import type { DecisionRecordId, ExecutionRequestId, PortfolioId } from '../domain/identifiers.js';
import type { ExecutionRequest } from '../domain/trading.js';
import { canonicalJson, digest, sha256Hex, type CanonicalValue } from '../risk/canonical.js';
import { parseInstant, secondsToNanos } from '../risk/instant.js';
import { spyAccount, type PaperAccount } from './accounts.js';
import type { AuthorizationResult, ExecutionAuthorizationInput } from './contracts.js';
const id = /^[!-~]{1,128}$/;
function verified(decision: NonNullable<ExecutionAuthorizationInput['decision']>): boolean {
  const expected = digest({
    decisionId: decision.decisionId,
    decidedAt: decision.decidedAt,
    outcome: decision.outcome,
    reasons: decision.reasons,
    attribution: { ...decision.attribution },
    policyVersion: decision.policyVersion,
    configHash: decision.configHash,
    snapshotDigest: decision.snapshotDigest,
    proposalJson: decision.proposalJson,
    snapshotJson: decision.snapshotJson,
    computed: { ...decision.computed },
  });
  return (
    expected === decision.recordHash &&
    (decision.snapshotJson === null
      ? decision.snapshotDigest === null
      : sha256Hex(decision.snapshotJson) === decision.snapshotDigest)
  );
}
export function clientOrderId(
  decisionRecordId: string,
  account: PaperAccount = spyAccount,
): string {
  return `${account.clientOrderPrefix}${sha256Hex(decisionRecordId).slice(0, 40)}`;
}
export function authorizeExecution(
  input: ExecutionAuthorizationInput,
  newRequestId: () => string = randomUUID,
): AuthorizationResult {
  const decision = input.decision;
  if (decision === null) return { outcome: 'REFUSED', reason: 'DECISION_MISSING' };
  if (!verified(decision)) return { outcome: 'REFUSED', reason: 'DECISION_INVALID' };
  if (decision.outcome !== 'APPROVED') return { outcome: 'REFUSED', reason: 'DECISION_REJECTED' };
  const proposalJson = canonicalJson(input.proposal as unknown as CanonicalValue);
  if (
    decision.proposalJson !== proposalJson ||
    decision.attribution.proposalId !== input.proposal.id
  )
    return { outcome: 'REFUSED', reason: 'PROPOSAL_MISMATCH' };
  if (
    !id.test(input.proposal.strategyId) ||
    !id.test(input.proposal.initiatingEventId) ||
    !id.test(input.proposal.correlationId)
  )
    return { outcome: 'REFUSED', reason: 'ATTRIBUTION_MISSING' };
  if (decision.policyVersion !== input.policyVersion || decision.configHash !== input.configHash)
    return { outcome: 'REFUSED', reason: 'POLICY_MISMATCH' };
  const now = parseInstant(input.now);
  const decided = parseInstant(decision.decidedAt);
  if (
    now === null ||
    decided === null ||
    now < decided ||
    now - decided > secondsToNanos(BigInt(input.maxAgeSeconds))
  )
    return { outcome: 'REFUSED', reason: 'AUTHORIZATION_STALE' };
  if (input.requestExists) return { outcome: 'REFUSED', reason: 'DUPLICATE_REQUEST' };
  if (input.mode !== 'PAPER') return { outcome: 'REFUSED', reason: 'MODE_NOT_PAPER' };
  if (input.stopped) return { outcome: 'REFUSED', reason: 'TRADING_STOPPED' };
  const account = input.account ?? spyAccount;
  const request: ExecutionRequest = Object.freeze({
    id: newRequestId() as ExecutionRequestId,
    proposalId: input.proposal.id,
    decisionRecordId: decision.decisionId as DecisionRecordId,
    strategyId: input.proposal.strategyId,
    initiatingEventId: input.proposal.initiatingEventId,
    correlationId: input.proposal.correlationId,
    portfolioId: account.portfolioId as PortfolioId,
    mode: 'PAPER',
    authorizedAt: input.now,
    clientOrderId: clientOrderId(decision.decisionId, account),
    order: Object.freeze({
      symbol: input.proposal.instrument.symbol,
      side: input.proposal.side,
      quantity: input.proposal.quantity,
      orderType: 'LIMIT',
      limitPrice: input.proposal.limitPrice,
      timeInForce: 'DAY',
    }),
  });
  return { outcome: 'AUTHORIZED', request };
}
