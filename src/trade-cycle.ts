import { composeProviders, composeRiskManagement } from './app/composition-root.js';
import { createTradingCycle } from './app/trading-cycle.js';
import { loadCompletedSpyDataset, newYorkSessionOpen } from './app/trading-data.js';
import { createTradingSubmitter } from './app/trading-submitter.js';
import { loadConfig, ConfigurationError } from './config/config.js';
import { loadExecutionConfig } from './config/execution-config.js';
import { loadProviderConfig } from './config/provider-config.js';
import { loadRiskConfig } from './config/risk-config.js';
import { createPaperOrderPort } from './infrastructure/alpaca/orders.js';
import { openExecutionStore } from './infrastructure/execution/sqlite-execution-store.js';
import { Decimal } from './core/money/decimal.js';
import { createLogger } from './infrastructure/logging/logger.js';
import {
  openRiskDecisionStore,
  openRiskOwnerControl,
} from './infrastructure/risk/sqlite-decision-store.js';
async function main() {
  const application = loadConfig();
  const execution = loadExecutionConfig();
  const provider = loadProviderConfig();
  const riskConfig = loadRiskConfig();
  if (!provider.credentials)
    throw new ConfigurationError('Alpaca paper provider credentials are required');
  const providers = composeProviders(provider);
  if (!providers.brokerage || !providers.marketData || !providers.resource)
    throw new ConfigurationError('Both Alpaca readers are required');
  const brokerage = providers.brokerage;
  const marketData = providers.marketData;
  const store = openExecutionStore({
    path: execution.databasePath,
    maxBytes: execution.maxBytes,
    retentionDays: execution.retentionDays,
  });
  const readStore = openRiskDecisionStore({
    path: riskConfig.decisionDbPath,
    maxBytes: riskConfig.decisionDbMaxBytes,
    retentionDays: riskConfig.retentionDays,
  });
  const riskControl = openRiskOwnerControl({
    path: riskConfig.decisionDbPath,
    maxBytes: riskConfig.decisionDbMaxBytes,
    retentionDays: riskConfig.retentionDays,
  });
  let evaluationNow = '1970-01-01T00:00:00.000Z';
  const risk = composeRiskManagement(
    riskConfig,
    application,
    createLogger(application),
    () => evaluationNow,
  );
  const orderPort = createPaperOrderPort({
    credentials: provider.credentials(),
    timeoutMs: provider.timeoutMs,
  });
  const submitter = createTradingSubmitter(store, orderPort, () => new Date().toISOString());
  await providers.resource.initialize();
  try {
    const clock = await providers.brokerage.getMarketClock();
    evaluationNow = clock.observedAt;
    const [account, positions, trade, dataset, openOrders] = await Promise.all([
      providers.brokerage.getAccount(),
      providers.brokerage.getPositions(),
      providers.marketData.getLatestTrade('SPY'),
      loadCompletedSpyDataset(providers.marketData, clock.observedAt),
      orderPort.list('open'),
    ]);
    if (!trade) throw new Error('No latest SPY trade');
    const mapOpenOrders = (orders: Awaited<ReturnType<typeof orderPort.list>>) =>
      orders.map((order) => {
        const owned = order.clientOrderId.startsWith('td6-');
        if (owned && (order.quantity === null || order.side === null || order.limitPrice === null))
          throw new Error('Owned order has an invalid shape');
        return {
          clientOrderId: order.clientOrderId,
          symbol: order.symbol,
          side:
            order.side === null
              ? null
              : order.side === 'buy'
                ? ('BUY' as const)
                : ('SELL' as const),
          quantity:
            order.quantity === null
              ? null
              : Decimal.parse(order.quantity)
                  .subtract(Decimal.parse(order.filledQuantity))
                  .toString(),
          limitPrice: order.limitPrice,
        };
      });
    const cycle = createTradingCycle({
      store,
      risk,
      riskState: () => riskControl.status(),
      readDecision: (id) => readStore.readDecision(id),
      policy: riskConfig,
      authorizationMaxAgeSeconds: execution.authorizationMaxAgeSeconds,
      openDelayMinutes: execution.openDelayMinutes,
      closeGuardMinutes: execution.closeGuardMinutes,
      strategyBudgetUsd: execution.strategyBudgetUsd,
      limitBandBps: execution.limitBandBps,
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
            brokerage.getAccount(),
            brokerage.getPositions(),
            marketData.getLatestTrade('SPY'),
            brokerage.getMarketClock(),
            orderPort.list('open'),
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
      expectedStrategyQuantity: store.expectedQuantity('SPY'),
    });
    console.log(JSON.stringify(result));
    process.exitCode = result.outcome === 'COMPLETED' ? 0 : 1;
  } finally {
    await providers.resource.dispose();
    await risk.resource.dispose();
    readStore.close();
    riskControl.close();
    store.close();
  }
}
main().catch((error: unknown) => {
  console.error(
    error instanceof ConfigurationError
      ? error.message
      : JSON.stringify({ error: 'Trade cycle failed', category: 'unknown' }),
  );
  process.exitCode = 1;
});
