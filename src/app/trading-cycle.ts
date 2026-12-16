import { randomUUID } from 'node:crypto';
import type {
  AccountSummary,
  MarketClock,
  PortfolioPosition,
  StockTrade,
} from '../core/contracts/provider-readers.js';
import type { TradeProposalV2 } from '../core/domain/trading.js';
import type { ExecutionStore, ProviderOrder } from '../core/execution/contracts.js';
import { authorizeExecution } from '../core/execution/authorizer.js';
import { compareStrategyPosition } from '../core/execution/reconcile.js';
import { liveTargetOrders } from '../core/execution/sizing.js';
import { BarView, validateTargets } from '../core/backtest/strategy.js';
import type { ValidatedDataset } from '../core/backtest/dataset.js';
import { Decimal } from '../core/money/decimal.js';
import type { RiskMarketInputs, StoredDecision } from '../core/risk/contracts.js';
import type { ValidatedPolicy } from '../core/risk/policy.js';
import { canonicalJson, digest, type CanonicalValue } from '../core/risk/canonical.js';
import { parseInstant, secondsToNanos } from '../core/risk/instant.js';
import { trendStrategy } from '../core/strategies/strategies.js';
import type { RiskManagement } from './risk-management.js';

export type CycleRefusal =
  | 'LOCK_HELD'
  | 'ALREADY_COMPLETED'
  | 'TRADING_STOPPED'
  | 'RISK_UNAVAILABLE'
  | 'MARKET_CLOSED'
  | 'OUTSIDE_WINDOW'
  | 'RECONCILE_MISMATCH'
  | 'FOREIGN_ORDER'
  | 'NO_SIGNAL'
  | 'AUTHORIZATION_REFUSED'
  | 'SUBMISSION_UNCERTAIN';
export interface TradingCycleInput {
  readonly now: string;
  readonly sessionOpenAt: string;
  readonly cycleId?: string;
  readonly dataset: ValidatedDataset;
  readonly account: AccountSummary;
  readonly positions: readonly PortfolioPosition[];
  readonly openOrders: readonly {
    readonly clientOrderId: string;
    readonly symbol: string;
    readonly side: 'BUY' | 'SELL' | null;
    readonly quantity: string | null;
    readonly limitPrice: string | null;
  }[];
  readonly latestTrade: StockTrade;
  readonly clock: MarketClock;
  readonly expectedStrategyQuantity: string;
}
export interface TradingCycleOptions {
  readonly store: ExecutionStore;
  readonly risk: RiskManagement;
  readonly riskState: () => { readonly armed: boolean; readonly killSwitchLatched: boolean };
  readonly readDecision: (id: string) => StoredDecision | null;
  readonly policy: ValidatedPolicy;
  readonly authorizationMaxAgeSeconds: string;
  readonly openDelayMinutes: string;
  readonly closeGuardMinutes: string;
  readonly strategyBudgetUsd: string;
  readonly limitBandBps: string;
  readonly submit: (requestId: string) => Promise<ProviderOrder>;
  readonly reconcileSubmitting: () => Promise<void>;
  readonly refreshSubmitted: () => Promise<readonly ProviderOrder[]>;
  readonly refreshState: () => Promise<{
    readonly account: AccountSummary;
    readonly positions: readonly PortfolioPosition[];
    readonly openOrders: TradingCycleInput['openOrders'];
    readonly latestTrade: StockTrade;
    readonly clock: MarketClock;
  }>;
  readonly expectedQuantity: (symbol: string) => string;
  /**
   * Sets the instant the M04 risk service evaluates at. The cycle calls it with
   * the post-reconcile snapshot clock, so the risk inputs are never ahead of the
   * evaluation instant (M06RR-01).
   */
  readonly setEvaluationTime: (instant: string) => void;
  readonly newId?: () => string;
}

const refused = (reason: CycleRefusal) => ({ outcome: 'REFUSED' as const, reason });
export function createTradingCycle(options: TradingCycleOptions) {
  const newId = options.newId ?? randomUUID;
  return async (input: TradingCycleInput) => {
    const cycleId = input.cycleId ?? newId();
    if (!options.store.acquireCycle(cycleId, input.now, '300')) return refused('LOCK_HELD');
    const reasons: string[] = [];
    const proposalRecords: Record<string, unknown>[] = [];
    let submitted = 0;
    let cycleRecorded = false;
    const fail = (reason: CycleRefusal) => {
      options.store.recordCycle(cycleId, input.now, {
        outcome: 'REFUSED',
        reason,
        providerClock: { observedAt: input.clock.observedAt, nextClose: input.clock.nextClose },
        datasetHash: input.dataset.contentHash,
        reasons: [...new Set(reasons)].sort(),
        proposals: proposalRecords,
      });
      cycleRecorded = true;
      return refused(reason);
    };
    try {
      if (options.store.completedCycleExists(input.sessionOpenAt.slice(0, 10)))
        return fail('ALREADY_COMPLETED');
      if (options.store.isStopped()) return fail('TRADING_STOPPED');
      const riskState = options.riskState();
      if (options.risk.status().degraded || !riskState.armed || riskState.killSwitchLatched)
        return fail('RISK_UNAVAILABLE');
      const now = parseInstant(input.now);
      const open = parseInstant(input.sessionOpenAt);
      const close = parseInstant(input.clock.nextClose);
      if (!input.clock.isOpen) return fail('MARKET_CLOSED');
      if (
        now === null ||
        open === null ||
        close === null ||
        now < open + secondsToNanos(BigInt(options.openDelayMinutes) * 60n) ||
        now > close - secondsToNanos(BigInt(options.closeGuardMinutes) * 60n)
      )
        return fail('OUTSIDE_WINDOW');
      await options.reconcileSubmitting();
      const providerOrders = await options.refreshSubmitted();
      const snapshot = await options.refreshState();
      options.setEvaluationTime(snapshot.clock.observedAt);
      const freshNow = parseInstant(snapshot.clock.observedAt);
      const freshClose = parseInstant(snapshot.clock.nextClose);
      if (!snapshot.clock.isOpen) return fail('MARKET_CLOSED');
      if (
        freshNow === null ||
        freshClose === null ||
        freshNow < open + secondsToNanos(BigInt(options.openDelayMinutes) * 60n) ||
        freshNow > freshClose - secondsToNanos(BigInt(options.closeGuardMinutes) * 60n)
      )
        return fail('OUTSIDE_WINDOW');
      const comparison = compareStrategyPosition(
        'SPY',
        options.expectedQuantity('SPY'),
        snapshot.positions,
        snapshot.openOrders.map((order) => order.clientOrderId),
      );
      if (comparison.outcome === 'MISMATCH') return fail(comparison.reason);
      if (
        snapshot.openOrders.some(
          (order) =>
            order.clientOrderId.startsWith('td6-') &&
            (order.limitPrice === null || order.quantity === null || order.side === null),
        )
      )
        return fail('RECONCILE_MISMATCH');
      const strategy = trendStrategy('SPY', '100');
      const view = new BarView(input.dataset, input.dataset.calendar.length - 1);
      const decision = strategy.decide(view);
      if (decision === null) return fail('NO_SIGNAL');
      const weights = validateTargets(decision.weights, input.dataset.content.symbols);
      const holdings = new Map(
        snapshot.positions
          .filter((p) => p.symbol === 'SPY')
          .map((p) => [p.symbol, Decimal.parse(p.quantity)]),
      );
      const orders = liveTargetOrders({
        weights,
        policy: options.policy,
        equity: Decimal.parse(snapshot.account.equity),
        budget: Decimal.parse(options.strategyBudgetUsd),
        cash: Decimal.parse(snapshot.account.cash),
        holdings,
        openOrders: snapshot.openOrders
          .filter(
            (
              order,
            ): order is typeof order & {
              readonly side: 'BUY' | 'SELL';
              readonly quantity: string;
            } =>
              order.clientOrderId.startsWith('td6-') &&
              order.side !== null &&
              order.quantity !== null,
          )
          .map((order) => ({
            symbol: order.symbol,
            side: order.side,
            remainingQuantity: Decimal.parse(order.quantity),
          })),
        referencePrices: new Map([['SPY', Decimal.parse(snapshot.latestTrade.tradePrice)]]),
        limitBandBps: Decimal.parse(options.limitBandBps),
      });
      const initiatingEventId = digest({
        dataset: input.dataset.contentHash,
        strategy: strategy.id,
        version: strategy.version,
        parameters: strategy.parameters,
      });
      for (const order of orders) {
        const proposal: TradeProposalV2 = {
          version: 2,
          id: newId() as TradeProposalV2['id'],
          instrument: { symbol: order.symbol, assetClass: 'ETF', currency: 'USD' },
          side: order.side,
          quantity: order.quantity,
          rationale: 'M06 S-TREND target',
          strategyId: strategy.id as TradeProposalV2['strategyId'],
          initiatingEventId: initiatingEventId as TradeProposalV2['initiatingEventId'],
          correlationId: cycleId as TradeProposalV2['correlationId'],
          createdAt: snapshot.clock.observedAt,
          orderType: 'LIMIT',
          limitPrice: order.limitPrice,
          timeInForce: 'DAY',
        };
        const riskInputs: RiskMarketInputs = {
          account: { asOf: snapshot.clock.observedAt, summary: snapshot.account },
          positions: { asOf: snapshot.clock.observedAt, items: snapshot.positions },
          openOrders: {
            asOf: snapshot.clock.observedAt,
            items: snapshot.openOrders
              .filter(
                (
                  o,
                ): o is typeof o & {
                  readonly side: 'BUY' | 'SELL';
                  readonly quantity: string;
                  readonly limitPrice: string;
                } => o.side !== null && o.quantity !== null && o.limitPrice !== null,
              )
              .map((o) => ({
                symbol: o.symbol,
                side: o.side,
                orderType: 'LIMIT',
                remainingQuantity: o.quantity,
                limitPrice: o.limitPrice,
              })),
          },
          marketData: {
            symbol: 'SPY',
            kind: 'TRADE',
            observedAt: snapshot.latestTrade.observedAt,
          },
          clock: snapshot.clock,
        };
        const riskDecision = options.risk.evaluate(proposal, riskInputs);
        if (riskDecision.outcome !== 'APPROVED' || !riskDecision.recorded) {
          reasons.push(...riskDecision.reasons);
          proposalRecords.push({
            proposal,
            decisionId: riskDecision.decisionRecordId,
            outcome: riskDecision.outcome,
            reasons: riskDecision.reasons,
          });
          return fail('AUTHORIZATION_REFUSED');
        }
        const authorization = authorizeExecution(
          {
            proposal,
            decision: options.readDecision(riskDecision.decisionRecordId),
            policyVersion: options.policy.policy.policyVersion,
            configHash: options.policy.configHash,
            mode: 'PAPER',
            stopped: options.store.isStopped(),
            requestExists: options.store.requestExistsForDecision(riskDecision.decisionRecordId),
            now: snapshot.clock.observedAt,
            maxAgeSeconds: options.authorizationMaxAgeSeconds,
          },
          newId,
        );
        if (authorization.outcome === 'REFUSED') {
          reasons.push(authorization.reason);
          proposalRecords.push({
            proposal,
            decisionId: riskDecision.decisionRecordId,
            outcome: 'AUTHORIZATION_REFUSED',
            reasons: [authorization.reason],
          });
          return fail('AUTHORIZATION_REFUSED');
        }
        options.store.persistAuthorized(
          authorization.request,
          canonicalJson(proposal as unknown as CanonicalValue),
        );
        const providerOrder = await options.submit(authorization.request.id);
        proposalRecords.push({
          proposal,
          decisionId: riskDecision.decisionRecordId,
          outcome: 'SUBMITTED',
          requestId: authorization.request.id,
          providerOrderId: providerOrder.id,
        });
        submitted += 1;
      }
      const finalBar = input.dataset.series.get('SPY')?.at(-1);
      const record = {
        outcome: 'COMPLETED',
        providerClock: {
          observedAt: snapshot.clock.observedAt,
          nextOpen: snapshot.clock.nextOpen,
          nextClose: snapshot.clock.nextClose,
        },
        datasetHash: input.dataset.contentHash,
        strategy: { id: strategy.id, version: strategy.version, parameters: strategy.parameters },
        signal: decision.weights,
        targets: orders,
        proposals: proposalRecords,
        reconcile: {
          providerOrders: providerOrders.map((order) => ({
            id: order.id,
            status: order.status,
            filledQuantity: order.filledQuantity,
          })),
          foreignSymbols: comparison.foreignSymbols,
        },
        accountSnapshot: {
          equity: snapshot.account.equity,
          cash: snapshot.account.cash,
          portfolioValue: snapshot.account.portfolioValue,
        },
        referencePrice: snapshot.latestTrade.tradePrice,
        spyClose: finalBar?.close.toString() ?? null,
        orders: String(orders.length),
        submitted: String(submitted),
        reasons: [...new Set(reasons)].sort(),
        reconciledOrders: String(providerOrders.length),
      };
      options.store.recordCycle(cycleId, input.now, record);
      cycleRecorded = true;
      return {
        outcome: 'COMPLETED' as const,
        cycleId,
        submitted: String(submitted),
        reasons: record.reasons,
      };
    } catch {
      if (!cycleRecorded) {
        try {
          return fail('SUBMISSION_UNCERTAIN');
        } catch {
          return refused('SUBMISSION_UNCERTAIN');
        }
      }
      return refused('SUBMISSION_UNCERTAIN');
    } finally {
      options.store.releaseCycle(cycleId);
    }
  };
}
