import { randomUUID } from 'node:crypto';
import type {
  AccountSummary,
  MarketClock,
  PortfolioPosition,
  StockTrade,
} from '../core/contracts/provider-readers.js';
import type { TradeProposalV2 } from '../core/domain/trading.js';
import type { PaperAccount } from '../core/execution/accounts.js';
import { authorizeExecution } from '../core/execution/authorizer.js';
import type { ProviderOrder, Stage2ExecutionStore } from '../core/execution/contracts.js';
import { reconcileHoldings } from '../core/execution/multi-reconcile.js';
import { planOrders } from '../core/execution/multi-sizing.js';
import { targetShares } from '../core/execution/sizing.js';
import {
  continueTarget,
  issueTarget,
  targetExhausted,
  targetKey,
  targetNeedsBuy,
  targetReached,
  type StrategyTarget,
} from '../core/execution/target.js';
import type { ValidatedDataset } from '../core/backtest/dataset.js';
import { BarView, validateTargets, type Strategy } from '../core/backtest/strategy.js';
import { Decimal } from '../core/money/decimal.js';
import { canonicalJson, digest, type CanonicalValue } from '../core/risk/canonical.js';
import type { RiskMarketInputs, StoredDecision } from '../core/risk/contracts.js';
import { parseInstant, secondsToNanos } from '../core/risk/instant.js';
import type { ValidatedPolicy } from '../core/risk/policy.js';
import type { RiskManagement } from './risk-management.js';
import type { CycleRefusal } from './trading-cycle.js';

/**
 * One daily cycle of the Stage 2 multi-symbol account (M10 §4.6). It follows the
 * M06 cycle: lock, once per session, stop and risk checks, the trading window,
 * reconciliation before anything else, then the drawdown rule. Every order gets
 * its own M04 decision and authorization. Unlike M06, a per-order refusal is
 * recorded and the remaining orders continue; a submission error stops the cycle.
 *
 * The strategy is injected. Whether a strategy may trade at all is decided before
 * this cycle is composed (`approvedStage2Strategies`).
 */

export type MultiCycleRefusal =
  CycleRefusal | 'ACCOUNT_NOT_CASH' | 'STRATEGY_INVALID' | 'ORDER_CAP' | 'NEGATIVE_CASH';

export interface MultiOpenOrder {
  readonly clientOrderId: string;
  readonly symbol: string;
  readonly side: 'BUY' | 'SELL' | null;
  readonly quantity: string | null;
  readonly limitPrice: string | null;
}

export interface MultiSnapshot {
  readonly account: AccountSummary;
  readonly positions: readonly PortfolioPosition[];
  readonly openOrders: readonly MultiOpenOrder[];
  /** Latest trades for the requested symbols; a missing symbol has none. */
  readonly latestTrades: ReadonlyMap<string, StockTrade>;
  readonly clock: MarketClock;
}

export interface MultiCycleInput {
  readonly now: string;
  readonly sessionOpenAt: string;
  readonly cycleId?: string;
  readonly dataset: ValidatedDataset;
  readonly clock: MarketClock;
}

export interface MultiCycleOptions {
  readonly store: Stage2ExecutionStore;
  readonly account: PaperAccount;
  readonly risk: RiskManagement;
  readonly riskState: () => { readonly armed: boolean; readonly killSwitchLatched: boolean };
  readonly readDecision: (id: string) => StoredDecision | null;
  readonly policy: ValidatedPolicy;
  readonly strategy: Strategy;
  readonly sectors: ReadonlyMap<string, string>;
  readonly sectorCapPct: string;
  /** At most 2K + 2 orders per cycle (M10 CYCLE). */
  readonly maxOrders: string;
  /** Consecutive degraded cycles before new buys are blocked (M10 CORP, X). */
  readonly degradedCycleLimit: string;
  readonly authorizationMaxAgeSeconds: string;
  readonly openDelayMinutes: string;
  readonly closeGuardMinutes: string;
  readonly strategyBudgetUsd: string;
  readonly limitBandBps: string;
  readonly submit: (requestId: string) => Promise<ProviderOrder>;
  readonly reconcileSubmitting: () => Promise<void>;
  readonly refreshSubmitted: () => Promise<readonly ProviderOrder[]>;
  readonly refreshState: (symbols: readonly string[]) => Promise<MultiSnapshot>;
  readonly setEvaluationTime: (instant: string) => void;
  readonly newId?: () => string;
}

const one = Decimal.parse('1');

export function createMultiTradingCycle(options: MultiCycleOptions) {
  const newId = options.newId ?? randomUUID;
  const prefix = options.account.clientOrderPrefix;
  return async (input: MultiCycleInput) => {
    const cycleId = input.cycleId ?? newId();
    if (!options.store.acquireCycle(cycleId, input.now, '300'))
      return { outcome: 'REFUSED' as const, reason: 'LOCK_HELD' as MultiCycleRefusal };
    const reasons: string[] = [];
    const proposalRecords: Record<string, unknown>[] = [];
    const detail: Record<string, unknown> = {};
    let cycleRecorded = false;
    let target: StrategyTarget | null = null;
    const fail = (reason: MultiCycleRefusal) => {
      options.store.recordCycle(cycleId, input.now, {
        outcome: 'REFUSED',
        reason,
        recordedAt: input.now,
        providerClock: { observedAt: input.clock.observedAt, nextClose: input.clock.nextClose },
        datasetHash: input.dataset.contentHash,
        reasons: [...new Set(reasons)].sort(),
        proposals: proposalRecords,
        ...detail,
        ...(target === null ? {} : { target }),
      });
      cycleRecorded = true;
      return { outcome: 'REFUSED' as const, reason };
    };
    try {
      if (options.store.completedCycleExists(input.sessionOpenAt.slice(0, 10)))
        return fail('ALREADY_COMPLETED');
      if (options.store.isStopped()) return fail('TRADING_STOPPED');
      if (options.risk.status().degraded || !options.riskState().armed)
        return fail('RISK_UNAVAILABLE');
      const open = parseInstant(input.sessionOpenAt);
      const inWindow = (clock: MarketClock) => {
        const now = parseInstant(clock.observedAt);
        const close = parseInstant(clock.nextClose);
        return (
          now !== null &&
          open !== null &&
          close !== null &&
          now >= open + secondsToNanos(BigInt(options.openDelayMinutes) * 60n) &&
          now <= close - secondsToNanos(BigInt(options.closeGuardMinutes) * 60n)
        );
      };
      if (!input.clock.isOpen) return fail('MARKET_CLOSED');
      if (!inWindow(input.clock)) return fail('OUTSIDE_WINDOW');

      // Reconcile first, then read everything fresh.
      await options.reconcileSubmitting();
      const providerOrders = await options.refreshSubmitted();
      const { strategy, dataset } = { strategy: options.strategy, dataset: input.dataset };
      const decision = strategy.decide(new BarView(dataset, dataset.calendar.length - 1));
      const previous = options.store.latestTarget();
      const expected = options.store.expectedQuantities();
      const symbols = [
        ...new Set([
          ...expected.keys(),
          ...Object.keys(decision?.weights ?? {}),
          ...Object.keys(previous?.shares ?? {}),
        ]),
      ].sort();
      const snapshot = await options.refreshState(symbols);
      options.setEvaluationTime(snapshot.clock.observedAt);
      if (!snapshot.clock.isOpen) return fail('MARKET_CLOSED');
      if (!inWindow(snapshot.clock)) return fail('OUTSIDE_WINDOW');

      // Every open-market cycle applies the drawdown rule, with or without an order.
      const observed = options.risk.observeAccount({
        asOf: snapshot.clock.observedAt,
        summary: snapshot.account,
      });
      if (!observed.recorded) return fail('RISK_UNAVAILABLE');
      const latched = observed.killSwitchLatched;
      if (latched) reasons.push('DRAWDOWN_KILL_SWITCH');

      const comparison = reconcileHoldings({
        expected,
        positions: snapshot.positions,
        openOrderClientIds: snapshot.openOrders.map((order) => order.clientOrderId),
        clientOrderPrefix: prefix,
      });
      if (comparison.outcome === 'MISMATCH') {
        detail.mismatchedSymbols = comparison.symbols;
        return fail(comparison.reason);
      }
      if (
        snapshot.openOrders.some(
          (order) => order.limitPrice === null || order.quantity === null || order.side === null,
        )
      )
        return fail('RECONCILE_MISMATCH');
      // Cash-only (M10 §4.4): no negative cash, and no margin multiplier above 1.
      let multiplier: Decimal | null = null;
      try {
        multiplier =
          snapshot.account.multiplier === undefined
            ? null
            : Decimal.parse(snapshot.account.multiplier);
      } catch {
        multiplier = null;
      }
      if (
        multiplier === null ||
        multiplier.compare(one) > 0 ||
        Decimal.parse(snapshot.account.cash).isNegative()
      )
        return fail('ACCOUNT_NOT_CASH');

      // Fresh prices only: a latest trade within the policy's market-data age.
      const observedAt = parseInstant(snapshot.clock.observedAt) ?? 0n;
      const maxAge = secondsToNanos(BigInt(options.policy.policy.marketDataMaxAgeSeconds));
      const referencePrices = new Map<string, Decimal>();
      for (const symbol of symbols) {
        const trade = snapshot.latestTrades.get(symbol);
        const at = trade ? parseInstant(trade.observedAt) : null;
        if (trade && at !== null && at <= observedAt && observedAt - at <= maxAge)
          referencePrices.set(symbol, Decimal.parse(trade.tradePrice));
      }
      const lastDay = dataset.calendar.length - 1;
      const holdings = new Map(
        snapshot.positions.map((position) => [position.symbol, Decimal.parse(position.quantity)]),
      );
      // A held universe symbol also needs a completed bar on the last session. A
      // symbol that left the universe is outside the dataset and needs only a price.
      const degraded = [...holdings.keys()]
        .filter(
          (symbol) =>
            !referencePrices.has(symbol) ||
            (options.policy.policy.allowedSymbols.includes(symbol) &&
              dataset.series.get(symbol)?.[lastDay] === undefined),
        )
        .sort();

      // Degraded symbols (M10 CORP): after X consecutive cycles, buys stop until acknowledged.
      const last = options.store.latestCompletedCycle();
      const acknowledged = options.store.latestDegradedAcknowledgment();
      const lastAt = typeof last?.recordedAt === 'string' ? parseInstant(last.recordedAt) : null;
      const ackAt = acknowledged === null ? null : parseInstant(acknowledged);
      const reset = ackAt !== null && (lastAt === null || ackAt > lastAt);
      const stored = last?.degradedCycles ?? '0';
      // A corrupt count fails the cycle closed rather than resetting the block.
      if (typeof stored !== 'string' || !/^(0|[1-9]\d{0,5})$/.test(stored))
        throw new Error('Invalid degraded-cycle count');
      const priorCycles = reset ? 0n : BigInt(stored);
      const degradedCycles = degraded.length > 0 ? priorCycles + 1n : 0n;
      const buysBlocked =
        (!reset && last?.degradedBlocked === true) ||
        degradedCycles >= BigInt(options.degradedCycleLimit);
      if (degraded.length > 0) reasons.push('DEGRADED_SYMBOL');
      if (buysBlocked) reasons.push('DEGRADED_BLOCK');
      Object.assign(detail, {
        degradedSymbols: degraded,
        degradedCycles: degradedCycles.toString(),
        degradedBlocked: buysBlocked,
      });
      const buysAllowed = !latched && !buysBlocked;

      // The target: a new decision issues one, otherwise the current one continues.
      let weights: ReadonlyMap<string, Decimal> | null = null;
      if (decision !== null) {
        try {
          weights = validateTargets(decision.weights, dataset.content.symbols);
        } catch {
          return fail('STRATEGY_INVALID');
        }
        if ([...weights.keys()].some((s) => !options.policy.policy.allowedSymbols.includes(s)))
          return fail('STRATEGY_INVALID');
      }
      const session = input.sessionOpenAt.slice(0, 10);
      const equity = Decimal.parse(snapshot.account.equity);
      const limitBandBps = Decimal.parse(options.limitBandBps);
      const key =
        weights === null
          ? null
          : canonicalJson({
              ...(JSON.parse(
                targetKey(strategy, weights, options.policy.policy, options.strategyBudgetUsd),
              ) as Record<string, CanonicalValue>),
              ...(decision?.rebalance === true ? { rebalance: session } : {}),
            });
      let current: StrategyTarget | null;
      if (key === null || previous?.key === key)
        current = previous === null ? null : latched ? previous : continueTarget(previous, session);
      else if (weights !== null && [...weights.keys()].every((s) => referencePrices.has(s)))
        current = issueTarget(
          key,
          targetShares({
            weights,
            policy: options.policy,
            equity,
            budget: Decimal.parse(options.strategyBudgetUsd),
            referencePrices,
            limitBandBps,
          }),
          session,
        );
      else {
        // A target is sized only from fresh prices for every symbol it holds.
        reasons.push('TARGET_DEFERRED');
        current = previous === null ? null : continueTarget(previous, session);
      }

      const ownOrders = snapshot.openOrders.flatMap((order) =>
        order.side === null || order.quantity === null || order.limitPrice === null
          ? []
          : [
              {
                symbol: order.symbol,
                side: order.side,
                remainingQuantity: Decimal.parse(order.quantity),
                limitPrice: Decimal.parse(order.limitPrice),
              },
            ],
      );
      let planned: readonly {
        symbol: string;
        side: 'BUY' | 'SELL';
        quantity: string;
        limitPrice: string;
      }[] = [];
      if (current !== null && current.outcome === 'OPEN' && !targetExhausted(current)) {
        const plan = planOrders({
          shares: new Map(Object.entries(current.shares).map(([s, q]) => [s, Decimal.parse(q)])),
          policy: options.policy,
          equity,
          cash: Decimal.parse(snapshot.account.cash),
          holdings,
          openOrders: ownOrders,
          referencePrices,
          limitBandBps,
          sectors: options.sectors,
          sectorCapPct: Decimal.parse(options.sectorCapPct),
          maxOrders: BigInt(options.maxOrders),
        });
        if (plan.outcome === 'REFUSED') return fail(plan.reason);
        planned = plan.orders;
        Object.assign(detail, { skipped: plan.skipped, projectedCash: plan.projectedCash });
      }
      const orders = buysAllowed ? planned : planned.filter((order) => order.side === 'SELL');

      if (current === null) target = null;
      else if (current.outcome !== 'OPEN') target = current;
      else if (ownOrders.length === 0 && targetReached(current, holdings))
        target = { ...current, outcome: 'COMPLETE' };
      else if (targetExhausted(current)) target = { ...current, outcome: 'EXPIRED' };
      else if (planned.length === 0 && ownOrders.length === 0 && buysAllowed)
        target = { ...current, outcome: 'CONSTRAINED' };
      // While buys are blocked a new target that needs buys is not adopted, as in M06.
      else
        target =
          !buysAllowed && targetNeedsBuy(current, holdings) && previous?.key !== current.key
            ? previous
            : current;
      if (orders.length > 0 && target !== null && previous?.key !== target.key)
        options.store.recordCycle(`${cycleId}:target`, input.now, {
          outcome: 'TARGET_ISSUED',
          recordedAt: input.now,
          target,
        });

      const initiatingEventId = digest({
        dataset: dataset.contentHash,
        strategy: strategy.id,
        version: strategy.version,
        parameters: strategy.parameters,
      });
      let submitted = 0;
      // Orders submitted earlier in this cycle are open orders for every later
      // evaluation, so M04 reserves their cash and counts their positions.
      const riskOpenOrders = ownOrders.map((o) => ({
        symbol: o.symbol,
        side: o.side,
        orderType: 'LIMIT' as const,
        remainingQuantity: o.remainingQuantity.toString(),
        limitPrice: o.limitPrice.toString(),
      }));
      for (const order of orders) {
        const trade = snapshot.latestTrades.get(order.symbol);
        if (!trade) continue;
        const proposal: TradeProposalV2 = {
          version: 2,
          id: newId() as TradeProposalV2['id'],
          instrument: { symbol: order.symbol, assetClass: 'EQUITY', currency: 'USD' },
          side: order.side,
          quantity: order.quantity,
          rationale: 'M10 multi-symbol target',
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
          openOrders: { asOf: snapshot.clock.observedAt, items: [...riskOpenOrders] },
          marketData: { symbol: order.symbol, kind: 'TRADE', observedAt: trade.observedAt },
          clock: snapshot.clock,
        };
        const riskDecision = options.risk.evaluate(proposal, riskInputs);
        if (riskDecision.outcome !== 'APPROVED' || !riskDecision.recorded) {
          // A per-order refusal is recorded and the remaining orders continue.
          reasons.push(...riskDecision.reasons);
          proposalRecords.push({
            proposal,
            decisionId: riskDecision.decisionRecordId,
            outcome: riskDecision.outcome,
            reasons: riskDecision.reasons,
          });
          continue;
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
            account: options.account,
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
          continue;
        }
        options.store.persistAuthorized(
          authorization.request,
          canonicalJson(proposal as unknown as CanonicalValue),
        );
        // A submission error propagates: no further order is submitted this cycle.
        const providerOrder = await options.submit(authorization.request.id);
        riskOpenOrders.push({
          symbol: order.symbol,
          side: order.side,
          orderType: 'LIMIT',
          remainingQuantity: order.quantity,
          limitPrice: order.limitPrice,
        });
        proposalRecords.push({
          proposal,
          decisionId: riskDecision.decisionRecordId,
          outcome: 'SUBMITTED',
          requestId: authorization.request.id,
          providerOrderId: providerOrder.id,
        });
        submitted += 1;
      }
      const record = {
        outcome: 'COMPLETED',
        recordedAt: input.now,
        providerClock: {
          observedAt: snapshot.clock.observedAt,
          nextOpen: snapshot.clock.nextOpen,
          nextClose: snapshot.clock.nextClose,
        },
        datasetHash: dataset.contentHash,
        strategy: { id: strategy.id, version: strategy.version, parameters: strategy.parameters },
        signal: decision?.weights ?? null,
        targets: orders,
        ...(target === null ? {} : { target }),
        ...detail,
        killSwitchLatched: latched,
        proposals: proposalRecords,
        reconcile: {
          providerOrders: providerOrders.map((order) => ({
            id: order.id,
            status: order.status,
            filledQuantity: order.filledQuantity,
          })),
        },
        accountSnapshot: {
          equity: snapshot.account.equity,
          cash: snapshot.account.cash,
          portfolioValue: snapshot.account.portfolioValue,
        },
        referencePrices: Object.fromEntries(
          [...referencePrices].map(([symbol, price]) => [symbol, price.toString()]),
        ),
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
          return {
            outcome: 'REFUSED' as const,
            reason: 'SUBMISSION_UNCERTAIN' as MultiCycleRefusal,
          };
        }
      }
      return { outcome: 'REFUSED' as const, reason: 'SUBMISSION_UNCERTAIN' as MultiCycleRefusal };
    } finally {
      options.store.releaseCycle(cycleId);
    }
  };
}
