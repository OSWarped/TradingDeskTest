import type {
  AgentId,
  CorrelationId,
  DecisionRecordId,
  EventId,
  ExecutionRequestId,
  PortfolioId,
  StrategyId,
  TradeProposalId,
} from './identifiers.js';
import type { RiskReasonCode } from './risk-reasons.js';

export interface FinancialInstrument {
  readonly symbol: string;
  readonly assetClass: 'EQUITY' | 'ETF';
  readonly exchange?: string;
  readonly currency: string;
}

export interface MarketDataEvent {
  readonly id: EventId;
  readonly type: 'QUOTE' | 'TRADE' | 'BAR' | 'MARKET_STATUS';
  readonly instrument: FinancialInstrument;
  readonly observedAt: string;
  readonly receivedAt: string;
  readonly correlationId: CorrelationId;
  readonly payload: Readonly<Record<string, unknown>>;
}

export interface TradeProposal {
  readonly id: TradeProposalId;
  readonly instrument: FinancialInstrument;
  readonly side: 'BUY' | 'SELL';
  readonly quantity: string;
  readonly rationale: string;
  readonly strategyId: StrategyId;
  readonly agentId?: AgentId;
  readonly initiatingEventId: EventId;
  readonly createdAt: string;
}

export interface RiskDecision {
  readonly proposalId: TradeProposalId;
  readonly decisionRecordId: DecisionRecordId;
  readonly outcome: 'APPROVED' | 'REJECTED';
  readonly reasons: readonly string[];
  readonly decidedAt: string;
}

/**
 * Versioned, evaluable proposal (ADR 0015). It extends the original contract
 * with the order shape the risk evaluator needs. It is still intent only: it
 * authorizes nothing.
 */
export interface TradeProposalV2 extends TradeProposal {
  readonly version: 2;
  readonly orderType: 'LIMIT';
  readonly limitPrice: string;
  readonly timeInForce: 'DAY';
  readonly correlationId: CorrelationId;
}

/**
 * Versioned risk decision with closed reason codes and the policy and input
 * digests it was made under. `reasons` is empty only when `outcome` is APPROVED.
 */
export interface RiskDecisionV2 {
  readonly version: 2;
  readonly proposalId: TradeProposalId | null;
  readonly decisionRecordId: DecisionRecordId;
  readonly outcome: 'APPROVED' | 'REJECTED';
  readonly reasons: readonly RiskReasonCode[];
  readonly policyVersion: string;
  readonly configHash: string;
  readonly snapshotDigest: string | null;
  readonly decidedAt: string;
  readonly recorded: boolean;
}

export interface ExecutionRequest {
  readonly id: ExecutionRequestId;
  readonly proposalId: TradeProposalId;
  readonly decisionRecordId: DecisionRecordId;
  readonly strategyId: StrategyId;
  readonly initiatingEventId: EventId;
  readonly correlationId: CorrelationId;
  readonly portfolioId: PortfolioId;
  readonly mode: 'PAPER';
  readonly authorizedAt: string;
  readonly clientOrderId: string;
  readonly order: {
    readonly symbol: string;
    readonly side: 'BUY' | 'SELL';
    readonly quantity: string;
    readonly orderType: 'LIMIT';
    readonly limitPrice: string;
    readonly timeInForce: 'DAY';
  };
}

export interface ExecutionResult {
  readonly requestId: ExecutionRequestId;
  readonly status: 'ACCEPTED' | 'REJECTED' | 'FAILED';
  readonly providerReference?: string;
  readonly occurredAt: string;
  readonly message?: string;
}
