import type { ApplicationResource } from './application-host.js';
import type { ApplicationLogger } from '../infrastructure/logging/logger.js';
import type { DecisionRecordId, TradeProposalId } from '../core/domain/identifiers.js';
import { orderReasonCodes, type RiskReasonCode } from '../core/domain/risk-reasons.js';
import type { RiskDecisionV2 } from '../core/domain/trading.js';
import type { RiskDecisionStore, RiskEvaluation, RiskSnapshot } from '../core/risk/contracts.js';
import { evaluateRisk } from '../core/risk/evaluator.js';
import { parseInstant, secondsToNanos } from '../core/risk/instant.js';
import type { ValidatedPolicy } from '../core/risk/policy.js';

/**
 * Risk decision service (M04). It evaluates an untrusted proposal against
 * caller-supplied market inputs plus durable risk state read from the store,
 * records every decision and returns APPROVED only after the record committed.
 * It places no orders and creates no execution request.
 */
export interface RiskManagement {
  evaluate(proposal: unknown, inputs: unknown): RiskDecisionV2;
  status(): { readonly degraded: boolean };
  readonly resource: ApplicationResource;
}

export interface RiskManagementOptions {
  readonly policy: ValidatedPolicy;
  readonly store: RiskDecisionStore;
  readonly executionMode: string;
  /** Injected UTC instant source (canonical ISO-8601 with Z). */
  readonly now: () => string;
  readonly newDecisionId: () => string;
  readonly logger: ApplicationLogger;
}

const inputKeys = ['account', 'positions', 'openOrders', 'marketData', 'clock'] as const;

function pickInputs(inputs: unknown): Record<string, unknown> {
  const picked: Record<string, unknown> = {};
  if (typeof inputs !== 'object' || inputs === null || Array.isArray(inputs)) return picked;
  for (const key of inputKeys) picked[key] = (inputs as Record<string, unknown>)[key];
  return picked;
}

export function createRiskManagement(options: RiskManagementOptions): RiskManagement {
  const { policy, store, logger } = options;
  let degraded = false;

  const unrecorded = (
    decidedAt: string,
    decisionId: string,
    evaluation: RiskEvaluation | undefined,
    extra: RiskReasonCode,
  ): RiskDecisionV2 => ({
    version: 2,
    proposalId: (evaluation?.attribution.proposalId ?? null) as TradeProposalId | null,
    decisionRecordId: decisionId as DecisionRecordId,
    outcome: 'REJECTED',
    reasons: orderReasonCodes([...(evaluation?.reasons ?? []), extra]),
    policyVersion: policy.policy.policyVersion,
    configHash: policy.configHash,
    snapshotDigest: evaluation?.snapshotDigest ?? null,
    decidedAt,
    recorded: false,
  });

  const degrade = (stage: string, error: unknown) => {
    if (!degraded)
      logger.error(
        {
          stage,
          category:
            typeof error === 'object' && error !== null && 'category' in error
              ? String(error.category)
              : 'unknown',
        },
        'Risk decision store degraded; all proposals are refused',
      );
    degraded = true;
  };

  function evaluate(proposal: unknown, inputs: unknown): RiskDecisionV2 {
    let decidedAt = '';
    let decisionId = '';
    let evaluation: RiskEvaluation | undefined;
    try {
      decidedAt = options.now();
      decisionId = options.newDecisionId();
      const at = parseInstant(decidedAt);
      if (at === null) return unrecorded(decidedAt, decisionId, undefined, 'EVALUATION_ERROR');
      if (degraded) return unrecorded(decidedAt, decisionId, undefined, 'DECISION_NOT_RECORDED');
      let picked: Record<string, unknown>;
      try {
        picked = pickInputs(inputs);
      } catch {
        picked = {};
      }
      try {
        store.prune(at);
      } catch (error) {
        degrade('prune', error);
        return unrecorded(decidedAt, decisionId, undefined, 'DECISION_NOT_RECORDED');
      }
      const windowStart = at - secondsToNanos(BigInt(policy.policy.rateWindowSeconds));
      store.decide(windowStart, (riskState) => {
        const snapshot: Partial<RiskSnapshot> & Record<string, unknown> = {
          ...picked,
          evaluatedAt: decidedAt,
          executionMode: options.executionMode,
          riskState,
        };
        evaluation = evaluateRisk(policy, proposal, snapshot);
        return { decisionId, decidedAt, evaluation };
      });
    } catch (error) {
      degrade('record', error);
      return unrecorded(decidedAt, decisionId, evaluation, 'DECISION_NOT_RECORDED');
    }
    if (!evaluation) return unrecorded(decidedAt, decisionId, undefined, 'EVALUATION_ERROR');
    logger.info(
      {
        decisionId,
        proposalId: evaluation.attribution.proposalId,
        outcome: evaluation.outcome,
        reasons: evaluation.reasons,
      },
      'Risk decision recorded',
    );
    return {
      version: 2,
      proposalId: evaluation.attribution.proposalId as TradeProposalId | null,
      decisionRecordId: decisionId as DecisionRecordId,
      outcome: evaluation.outcome,
      reasons: evaluation.reasons,
      policyVersion: evaluation.policyVersion,
      configHash: evaluation.configHash,
      snapshotDigest: evaluation.snapshotDigest,
      decidedAt,
      recorded: true,
    };
  }

  return {
    evaluate,
    status: () => ({ degraded }),
    resource: {
      name: 'risk-decision-store',
      initialize: () => Promise.resolve(),
      dispose: () => {
        store.close();
        return Promise.resolve();
      },
    },
  };
}
