import type { ExecutionRequest, TradeProposalV2 } from '../domain/trading.js';
import type { StoredDecision } from '../risk/contracts.js';
import type { StrategyTarget } from './target.js';

export type AuthorizationRefusal =
  | 'DECISION_MISSING'
  | 'DECISION_INVALID'
  | 'DECISION_REJECTED'
  | 'PROPOSAL_MISMATCH'
  | 'ATTRIBUTION_MISSING'
  | 'POLICY_MISMATCH'
  | 'AUTHORIZATION_STALE'
  | 'DUPLICATE_REQUEST'
  | 'MODE_NOT_PAPER'
  | 'TRADING_STOPPED';
export type AuthorizationResult =
  | { readonly outcome: 'AUTHORIZED'; readonly request: ExecutionRequest }
  | { readonly outcome: 'REFUSED'; readonly reason: AuthorizationRefusal };
export interface ExecutionAuthorizationInput {
  readonly proposal: TradeProposalV2;
  readonly decision: StoredDecision | null;
  readonly policyVersion: string;
  readonly configHash: string;
  readonly mode: string;
  readonly stopped: boolean;
  readonly requestExists: boolean;
  readonly now: string;
  readonly maxAgeSeconds: string;
}
export type ProviderOrderStatus =
  | 'new'
  | 'accepted'
  | 'partially_filled'
  | 'filled'
  | 'done_for_day'
  | 'canceled'
  | 'expired'
  | 'rejected'
  | 'replaced'
  | 'pending_cancel'
  | 'pending_replace'
  | 'pending_new'
  | 'accepted_for_bidding'
  | 'pending_review'
  | 'stopped'
  | 'suspended'
  | 'calculated'
  | 'held';
export interface ProviderOrder {
  readonly id: string;
  readonly clientOrderId: string;
  readonly symbol: string;
  readonly side: 'buy' | 'sell' | null;
  readonly quantity: string | null;
  readonly filledQuantity: string;
  readonly limitPrice: string | null;
  readonly averageFillPrice: string | null;
  readonly status: ProviderOrderStatus;
  readonly submittedAt: string | null;
  readonly filledAt: string | null;
}
export type SubmissionState = 'SUBMITTING' | 'SUBMITTED' | 'NOT_SUBMITTED';
export interface StoredExecutionRequest {
  readonly request: ExecutionRequest;
  readonly proposalJson: string;
  readonly state: SubmissionState;
  readonly providerOrderId: string | null;
  readonly updatedAt: string;
}
export interface ExecutionStore {
  isStopped(): boolean;
  requestExistsForDecision(decisionId: string): boolean;
  persistAuthorized(request: ExecutionRequest, proposalJson: string): void;
  readRequest(requestId: string): StoredExecutionRequest | null;
  listRequests(states?: readonly SubmissionState[]): readonly StoredExecutionRequest[];
  listActiveSubmitted(): readonly StoredExecutionRequest[];
  markSubmitted(requestId: string, providerOrderId: string, at: string): void;
  markNotSubmitted(requestId: string, at: string): void;
  appendOrderState(requestId: string, order: ProviderOrder, observedAt: string): void;
  acquireCycle(cycleId: string, now: string, leaseSeconds: string): boolean;
  completedCycleExists(sessionDate: string): boolean;
  releaseCycle(cycleId: string): void;
  recordCycle(cycleId: string, at: string, record: Readonly<Record<string, unknown>>): void;
  /** The target in the most recent cycle record that has one, or null. */
  latestTarget(): StrategyTarget | null;
  exportRecords(): Readonly<Record<string, unknown>>;
  expectedQuantity(symbol: string): string;
  setStopped(input: {
    readonly stopped: boolean;
    readonly actor: string;
    readonly reason: string;
    readonly at: string;
  }): void;
  close(): void;
}
export interface PaperOrderPort {
  submit(request: ExecutionRequest, signal?: AbortSignal): Promise<ProviderOrder>;
  findByClientOrderId(clientOrderId: string, signal?: AbortSignal): Promise<ProviderOrder | null>;
  list(
    status: 'open' | 'all',
    after?: string,
    signal?: AbortSignal,
  ): Promise<readonly ProviderOrder[]>;
  cancel(providerOrderId: string, signal?: AbortSignal): Promise<void>;
}
