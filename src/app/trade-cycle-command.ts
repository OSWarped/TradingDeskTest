import type {
  AccountSummary,
  BrokerageReader,
  MarketDataReader,
} from '../core/contracts/provider-readers.js';
import type { ExecutionStore, PaperOrderPort, ProviderOrder } from '../core/execution/contracts.js';
import { Decimal } from '../core/money/decimal.js';
import type { StoredDecision } from '../core/risk/contracts.js';
import type { ValidatedPolicy } from '../core/risk/policy.js';
import type { ExecutionConfig } from '../config/execution-config.js';
import type { ApplicationResource } from './application-host.js';
import type { RiskManagement } from './risk-management.js';
import { createTradingCycle, type TradingCycleInput } from './trading-cycle.js';
import { loadCompletedSpyDataset, newYorkSessionOpen } from './trading-data.js';
import { createTradingSubmitter } from './trading-submitter.js';

export interface TradeCycleCommandDependencies {
  readonly brokerage: BrokerageReader;
  readonly marketData: MarketDataReader;
  readonly orders: PaperOrderPort;
  /** Owns the provider readers' lifecycle; initialized before and disposed after the cycle. */
  readonly providerResource: ApplicationResource;
  readonly store: ExecutionStore;
  readonly readDecision: (id: string) => StoredDecision | null;
  readonly riskState: () => { readonly armed: boolean; readonly killSwitchLatched: boolean };
  /**
   * Composes the M04 risk service. It must evaluate at the instant returned by
   * `evaluationTime`, which the command sets from the provider clock (M06RR-01).
   */
  readonly composeRisk: (evaluationTime: () => string) => RiskManagement;
  readonly policy: ValidatedPolicy;
  readonly execution: ExecutionConfig;
  /** Wall clock for submission bookkeeping only. */
  readonly now: () => string;
  readonly write: (line: string) => void;
}

/**
 * The SPY account's view of the account: Alpaca's margin multiplier is read only
 * for the Stage 2 cycle (M10), so it is dropped here and M06 records stay as before.
 */
export function withoutMultiplier(summary: AccountSummary): AccountSummary {
  return Object.fromEntries(
    Object.entries(summary).filter(([key]) => key !== 'multiplier'),
  ) as unknown as AccountSummary;
}

/**
 * Maps provider open orders to cycle inputs. Orders carrying this system's
 * `td6-` prefix must have a complete shape; foreign orders may not.
 */
export function mapOpenOrders(orders: readonly ProviderOrder[]): TradingCycleInput['openOrders'] {
  return orders.map((order) => {
    const owned = order.clientOrderId.startsWith('td6-');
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
 * Runs one `trade:cycle`: reads the provider state, runs the M06 cycle, writes
 * one JSON result line and returns the process exit code (0 only for COMPLETED).
 * Errors from the provider reads and the cycle propagate after both resources
 * are disposed. Errors from `composeRisk`, `initialize` or the provider
 * `dispose` propagate directly; the caller still closes its stores.
 */
export async function runTradeCycleCommand(deps: TradeCycleCommandDependencies): Promise<number> {
  let evaluationNow = '1970-01-01T00:00:00.000Z';
  const risk = deps.composeRisk(() => evaluationNow);
  const { brokerage, marketData, orders, store } = deps;
  const submitter = createTradingSubmitter(store, orders, deps.now);
  await deps.providerResource.initialize();
  try {
    const clock = await brokerage.getMarketClock();
    evaluationNow = clock.observedAt;
    const [account, positions, trade, dataset, openOrders] = await Promise.all([
      brokerage.getAccount().then(withoutMultiplier),
      brokerage.getPositions(),
      marketData.getLatestTrade('SPY'),
      loadCompletedSpyDataset(marketData, clock.observedAt),
      orders.list('open'),
    ]);
    if (!trade) throw new Error('No latest SPY trade');
    // Validate the stored order history before any refusal check, so a corrupt
    // record fails the command as a store error instead of being masked by, or
    // misreported as, a cycle refusal (C9R-01).
    store.expectedQuantity('SPY');
    const cycle = createTradingCycle({
      store,
      risk,
      riskState: deps.riskState,
      readDecision: deps.readDecision,
      policy: deps.policy,
      authorizationMaxAgeSeconds: deps.execution.authorizationMaxAgeSeconds,
      openDelayMinutes: deps.execution.openDelayMinutes,
      closeGuardMinutes: deps.execution.closeGuardMinutes,
      strategyBudgetUsd: deps.execution.strategyBudgetUsd,
      limitBandBps: deps.execution.limitBandBps,
      submit: (id) => submitter.submit(id),
      reconcileSubmitting: () => submitter.reconcileSubmitting(),
      refreshSubmitted: () => submitter.refreshSubmitted(),
      expectedQuantity: (symbol) => store.expectedQuantity(symbol),
      setEvaluationTime: (instant) => {
        evaluationNow = instant;
      },
      refreshState: async () => {
        const [freshAccount, freshPositions, freshTrade, freshClock, freshOrders] =
          await Promise.all([
            brokerage.getAccount().then(withoutMultiplier),
            brokerage.getPositions(),
            marketData.getLatestTrade('SPY'),
            brokerage.getMarketClock(),
            orders.list('open'),
          ]);
        if (!freshTrade) throw new Error('No latest SPY trade');
        return {
          account: freshAccount,
          positions: freshPositions,
          latestTrade: freshTrade,
          clock: freshClock,
          openOrders: mapOpenOrders(freshOrders),
        };
      },
    });
    const result = await cycle({
      now: clock.observedAt,
      sessionOpenAt: newYorkSessionOpen(clock.observedAt),
      dataset,
      account,
      positions,
      openOrders: mapOpenOrders(openOrders),
      latestTrade: trade,
      clock,
    });
    deps.write(JSON.stringify(result));
    return result.outcome === 'COMPLETED' ? 0 : 1;
  } finally {
    await deps.providerResource.dispose();
    await risk.resource.dispose();
  }
}
