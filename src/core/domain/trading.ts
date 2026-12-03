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

export interface ExecutionRequest {
  readonly id: ExecutionRequestId;
  readonly proposalId: TradeProposalId;
  readonly decisionRecordId: DecisionRecordId;
  readonly portfolioId: PortfolioId;
  readonly mode: 'PAPER';
  readonly authorizedAt: string;
}

export interface ExecutionResult {
  readonly requestId: ExecutionRequestId;
  readonly status: 'ACCEPTED' | 'REJECTED' | 'FAILED';
  readonly providerReference?: string;
  readonly occurredAt: string;
  readonly message?: string;
}
