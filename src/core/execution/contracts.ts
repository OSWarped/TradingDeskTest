import type { ExecutionRequest, TradeProposalV2 } from '../domain/trading.js';
import type { StoredDecision } from '../risk/contracts.js';
import type { PaperAccount } from './accounts.js';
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
  /** The account the request is for; the SPY account (M06) when absent. */
  readonly account?: PaperAccount;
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

/** An owner-acknowledged change in a broker position, such as a split (M10 §4.5, C1). */
export interface PositionAdjustment {
  readonly symbol: string;
  readonly fromQuantity: string;
  readonly toQuantity: string;
  readonly actor: string;
  readonly reason: string;
  readonly at: string;
}

export interface OwnerAcknowledgment {
  readonly actor: string;
  readonly reason: string;
  readonly at: string;
}

/** The Stage 2 account's store: the M06 store plus owner acknowledgments (M10 §4.5). */
export interface Stage2ExecutionStore extends ExecutionStore {
  /** Filled shares by symbol plus acknowledged adjustments; zero quantities omitted. */
  expectedQuantities(): ReadonlyMap<string, string>;
  /** Refused unless `fromQuantity` is what the store expects now. */
  recordAdjustment(adjustment: PositionAdjustment): void;
  acknowledgeDegraded(acknowledgment: OwnerAcknowledgment): void;
  /** The instant of the latest degraded-symbol acknowledgment, or null. */
  latestDegradedAcknowledgment(): string | null;
  /** The most recent COMPLETED cycle record, or null. */
  latestCompletedCycle(): Readonly<Record<string, unknown>> | null;
}
