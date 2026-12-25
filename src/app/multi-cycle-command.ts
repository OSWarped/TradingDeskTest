import type { BrokerageReader, MarketDataReader } from '../core/contracts/provider-readers.js';
import type { Strategy } from '../core/backtest/strategy.js';
import { stage2Account } from '../core/execution/accounts.js';
import type {
  PaperOrderPort,
  ProviderOrder,
  Stage2ExecutionStore,
} from '../core/execution/contracts.js';
import { Decimal } from '../core/money/decimal.js';
import type { StoredDecision } from '../core/risk/contracts.js';
import type { ValidatedPolicy } from '../core/risk/policy.js';
import type { ExecutionConfig } from '../config/execution-config.js';
import { checkStage2Policy, stage2Limits } from '../config/stage2-config.js';
import type { ApplicationResource } from './application-host.js';
import { createMultiTradingCycle, type MultiOpenOrder } from './multi-trading-cycle.js';
import { loadCompletedDataset, loadLatestTrades } from './multi-trading-data.js';
import type { RiskManagement } from './risk-management.js';
import { newYorkSessionOpen } from './trading-data.js';
import { createTradingSubmitter } from './trading-submitter.js';

export interface MultiCycleCommandDependencies {
  readonly brokerage: BrokerageReader;
  readonly marketData: MarketDataReader;
  readonly orders: PaperOrderPort;
  readonly providerResource: ApplicationResource;
  readonly store: Stage2ExecutionStore;
  readonly readDecision: (id: string) => StoredDecision | null;
  readonly riskState: () => { readonly armed: boolean; readonly killSwitchLatched: boolean };
  readonly composeRisk: (evaluationTime: () => string) => RiskManagement;
  readonly policy: ValidatedPolicy;
  readonly execution: ExecutionConfig;
  readonly strategy: Strategy;
  /** The universe members, from the hash-checked universe file. */
  readonly universe: readonly string[];
  readonly sectors: ReadonlyMap<string, string>;
  readonly now: () => string;
  readonly write: (line: string) => void;
}

/** Open orders as cycle inputs. Orders with the Stage 2 prefix must have a complete shape. */
export function mapStage2OpenOrders(orders: readonly ProviderOrder[]): readonly MultiOpenOrder[] {
  return orders.map((order) => {
    const owned = order.clientOrderId.startsWith(stage2Account.clientOrderPrefix);
    if (owned && (order.quantity === null || order.side === null || order.limitPrice === null))
      throw new Error('Owned order has an invalid shape');
    return {
      clientOrderId: order.clientOrderId,
      symbol: order.symbol,
      side: order.side === null ? null : order.side === 'buy' ? 'BUY' : 'SELL',
      quantity:
        order.quantity === null
          ? null
          : Decimal.parse(order.quantity).subtract(Decimal.parse(order.filledQuantity)).toString(),
      limitPrice: order.limitPrice,
    };
  });
}

/**
 * Runs one `trade:cycle-multi` for the Stage 2 account (M10 §4.6) and writes one
 * JSON result line. The M04 limits are checked against the universe before any
 * provider call. Exit code 0 only for COMPLETED.
 */
export async function runMultiCycleCommand(deps: MultiCycleCommandDependencies): Promise<number> {
  checkStage2Policy(deps.policy, deps.universe);
  let evaluationNow = '1970-01-01T00:00:00.000Z';
  const risk = deps.composeRisk(() => evaluationNow);
  const { brokerage, marketData, orders, store } = deps;
  const submitter = createTradingSubmitter(store, orders, deps.now, stage2Account);
  await deps.providerResource.initialize();
  try {
    // Validate the stored history before any provider read is used (as M06 C9R-01).
    const held = [...store.expectedQuantities().keys()];
    const clock = await brokerage.getMarketClock();
    evaluationNow = clock.observedAt;
    const dataset = await loadCompletedDataset(marketData, deps.universe, clock.observedAt);
    const cycle = createMultiTradingCycle({
      store,
      account: stage2Account,
      risk,
      riskState: deps.riskState,
      readDecision: deps.readDecision,
      policy: deps.policy,
      strategy: deps.strategy,
      sectors: deps.sectors,
      sectorCapPct: stage2Limits.sectorCapPct,
      maxOrders: stage2Limits.maxOrders,
      degradedCycleLimit: stage2Limits.degradedCycleLimit,
      authorizationMaxAgeSeconds: deps.execution.authorizationMaxAgeSeconds,
      openDelayMinutes: deps.execution.openDelayMinutes,
      closeGuardMinutes: deps.execution.closeGuardMinutes,
      strategyBudgetUsd: deps.execution.strategyBudgetUsd,
      limitBandBps: deps.execution.limitBandBps,
      submit: (id) => submitter.submit(id),
      reconcileSubmitting: () => submitter.reconcileSubmitting(),
      refreshSubmitted: () => submitter.refreshSubmitted(),
      setEvaluationTime: (instant) => {
        evaluationNow = instant;
      },
      refreshState: async (symbols) => {
        const [account, positions, freshClock, openOrders] = await Promise.all([
          brokerage.getAccount(),
          brokerage.getPositions(),
          brokerage.getMarketClock(),
          orders.list('open'),
        ]);
        const wanted = [...new Set([...symbols, ...held, ...positions.map((p) => p.symbol)])];
        return {
          account,
          positions,
          clock: freshClock,
          openOrders: mapStage2OpenOrders(openOrders),
          latestTrades: await loadLatestTrades(marketData, wanted),
        };
      },
    });
    const result = await cycle({
      now: clock.observedAt,
      sessionOpenAt: newYorkSessionOpen(clock.observedAt),
      dataset,
      clock,
    });
    deps.write(JSON.stringify(result));
    return result.outcome === 'COMPLETED' ? 0 : 1;
  } finally {
    await deps.providerResource.dispose();
    await risk.resource.dispose();
  }
}
