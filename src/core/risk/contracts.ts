import type {
  AccountSummary,
  MarketClock,
  PortfolioPosition,
} from '../contracts/provider-readers.js';
import type { RiskReasonCode } from '../domain/risk-reasons.js';

/** An open order as supplied by the caller (owner selection (j)). */
export interface OpenOrder {
  readonly symbol: string;
  readonly side: 'BUY' | 'SELL';
  readonly orderType: 'LIMIT';
  readonly remainingQuantity: string;
  readonly limitPrice: string;
}

/**
 * Market and account inputs a caller supplies for one evaluation. Every element
 * carries its own observation instant. `openOrders.items` must be present; an
 * empty list is an explicit assertion that no orders are open.
 */
export interface RiskMarketInputs {
  readonly account: { readonly asOf: string; readonly summary: AccountSummary };
  readonly positions: { readonly asOf: string; readonly items: readonly PortfolioPosition[] };
  readonly openOrders: { readonly asOf: string; readonly items: readonly OpenOrder[] };
  readonly marketData: {
    readonly symbol: string;
    readonly kind: 'QUOTE' | 'TRADE';
    readonly observedAt: string;
  };
  readonly clock: MarketClock;
}

export interface RecentApproval {
  readonly symbol: string;
  readonly decidedAt: string;
}

/** Durable risk state, read from the decision store, never from the caller. */
export interface RiskState {
  readonly armed: boolean;
  readonly peakEquity: string | null;
  readonly killSwitchLatched: boolean;
  readonly recentApprovals: readonly RecentApproval[];
}

/** The complete, immutable input of one evaluation. */
export interface RiskSnapshot extends RiskMarketInputs {
  readonly evaluatedAt: string;
  readonly executionMode: string;
  readonly riskState: RiskState;
}

/** State changes the evaluator asks the store to persist with the decision. */
export interface RiskStateEffects {
  /** New peak equity to persist, or null to leave the peak unchanged. */
  readonly peakEquity: string | null;
  readonly latchKillSwitch: boolean;
}

export interface DecisionAttribution {
  readonly proposalId: string | null;
  readonly strategyId: string | null;
  readonly agentId: string | null;
  readonly initiatingEventId: string | null;
  readonly correlationId: string | null;
  readonly symbol: string | null;
  readonly side: 'BUY' | 'SELL' | null;
}

export interface RiskEvaluation {
  readonly outcome: 'APPROVED' | 'REJECTED';
  readonly reasons: readonly RiskReasonCode[];
  readonly attribution: DecisionAttribution;
  /** Canonical JSON of the proposal as evaluated, or null when it was not a valid object. */
  readonly proposalJson: string | null;
  /** Canonical JSON of the normalized snapshot, or null when it could not be normalized. */
  readonly snapshotJson: string | null;
  readonly snapshotDigest: string | null;
  /** Exact decimal strings of each rule's computed values. */
  readonly computed: Readonly<Record<string, string>>;
  readonly effects: RiskStateEffects;
  readonly policyVersion: string;
  readonly configHash: string;
}

/** A durable decision record (DI-07 groundwork). */
export interface DecisionRecord {
  readonly decisionId: string;
  readonly decidedAt: string;
  readonly evaluation: RiskEvaluation;
}

export interface StoredDecision {
  readonly decisionId: string;
  readonly decidedAt: string;
  readonly outcome: 'APPROVED' | 'REJECTED';
  readonly reasons: readonly RiskReasonCode[];
  readonly attribution: DecisionAttribution;
  readonly policyVersion: string;
  readonly configHash: string;
  readonly snapshotDigest: string | null;
  readonly proposalJson: string | null;
  readonly snapshotJson: string | null;
  readonly computed: Readonly<Record<string, string>>;
  readonly recordHash: string;
}

/**
 * Port used by the evaluation service. It has no operation that arms the
 * component or clears the kill switch.
 */
export interface RiskDecisionStore {
  /**
   * In one durable transaction: read state (with every approval decided strictly
   * after `approvalsAfterNs`), let `decide` build the record, append it and apply
   * its state effects. When `trustedNowNs` is not null (the evaluation instant was
   * corroborated by the independent market clock), the store's trusted instant
   * advances to it, never backward. Throws if the record cannot be made durable.
   */
  decide(
    approvalsAfterNs: bigint,
    decide: (state: RiskState) => DecisionRecord,
    trustedNowNs: bigint | null,
  ): DecisionRecord;
  /**
   * In one durable transaction: read the risk state and apply the effects of an
   * account observation that has no proposal. It can raise the peak and latch the
   * kill switch, never clear it. Returns the state after the effects.
   */
  observe(
    at: string,
    observe: (state: Omit<RiskState, 'recentApprovals'>) => RiskStateEffects,
  ): { readonly armed: boolean; readonly killSwitchLatched: boolean };
  /**
   * Delete at most one bounded batch of decisions older than the retention
   * horizon, measured from the stored trusted instant, never from the wall clock.
   */
  prune(): number;
  readDecision(decisionId: string): StoredDecision | null;
  close(): void;
}

/** Owner-only port. It is composed only into the owner-invoked control command. */
export interface RiskOwnerControl {
  arm(input: { readonly actor: string; readonly reason: string; readonly at: string }): {
    readonly action: 'ARM' | 'REARM';
  };
  status(): { readonly armed: boolean; readonly killSwitchLatched: boolean };
  close(): void;
}
