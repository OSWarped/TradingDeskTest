import type { BrokerageReader, MarketDataReader } from '../core/contracts/provider-readers.js';

export async function verifyConnectivity(
  brokerage: BrokerageReader,
  marketData: MarketDataReader,
  symbol: string,
  signal: AbortSignal,
  now = Date.now(),
) {
  await brokerage.getAccount(signal);
  const positions = await brokerage.getPositions(signal);
  const clock = await brokerage.getMarketClock(signal);
  const quote = await marketData.getLatestQuote(symbol, signal);
  const trade = await marketData.getLatestTrade(symbol, signal);
  const end = now - 86_400_000;
  const page = await marketData.getHistoricalBars(
    {
      symbol,
      timeframe: '1Day',
      start: new Date(end - 14 * 86_400_000).toISOString(),
      end: new Date(end).toISOString(),
      limit: 5,
    },
    signal,
  );
  return {
    account: 'validated',
    positionCount: positions.length,
    marketOpen: clock.isOpen,
    symbol,
    feed: marketData.feed,
    quoteObservedAt: quote?.observedAt ?? null,
    tradeObservedAt: trade?.observedAt ?? null,
    barCount: page.bars.length,
    moreBarsAvailable: page.nextPageToken !== null,
  };
}
