export interface AccountSummary {
  readonly status: string;
  readonly currency: string;
  readonly cash: string;
  readonly equity: string;
  readonly portfolioValue: string;
  readonly buyingPower: string;
  readonly tradingBlocked: boolean;
  readonly accountBlocked: boolean;
  readonly transfersBlocked: boolean;
  /** Prior-session closing equity (Alpaca `last_equity`), when the provider supplies it. */
  readonly lastEquity?: string;
  /** Alpaca's buying-power multiplier as sent; only the Stage 2 cycle reads it (M10 §4.4). */
  readonly multiplier?: string;
}

export interface PortfolioPosition {
  readonly symbol: string;
  readonly quantity: string;
  readonly side: 'long' | 'short';
  readonly averageEntryPrice: string;
  readonly marketValue: string;
  readonly unrealizedProfitLoss: string;
}

export interface MarketClock {
  readonly observedAt: string;
  readonly isOpen: boolean;
  readonly nextOpen: string;
  readonly nextClose: string;
}

export interface MarketObservation {
  readonly provider: string;
  readonly feed: string;
  readonly symbol: string;
  readonly observedAt: string;
  readonly receivedAt: string;
}

export interface StockQuote extends MarketObservation {
  readonly bidPrice: string | null;
  readonly askPrice: string | null;
  readonly bidSize: string;
  readonly askSize: string;
}

export interface StockTrade extends MarketObservation {
  readonly tradePrice: string;
  readonly size: string;
}

export interface HistoricalBar extends MarketObservation {
  readonly open: string;
  readonly high: string;
  readonly low: string;
  readonly close: string;
  readonly volume: string;
}

export interface HistoricalBarsRequest {
  readonly symbol: string;
  readonly timeframe: '1Min' | '5Min' | '1Hour' | '1Day';
  readonly start: string;
  readonly end: string;
  readonly limit: number;
  readonly pageToken?: string;
  /**
   * Corporate-action adjustment (M05 owner selection A2). Omitted means `raw`,
   * the M01 behaviour; `all` adjusts for splits and dividends.
   */
  readonly adjustment?: 'raw' | 'all';
}

export interface HistoricalBarsPage {
  readonly bars: readonly HistoricalBar[];
  readonly nextPageToken: string | null;
}

export interface BrokerageReader {
  readonly provider: string;
  getAccount(signal?: AbortSignal): Promise<AccountSummary>;
  getPositions(signal?: AbortSignal): Promise<readonly PortfolioPosition[]>;
  getMarketClock(signal?: AbortSignal): Promise<MarketClock>;
}

export interface MarketDataReader {
  readonly provider: string;
  readonly feed: string;
  getLatestQuote(symbol: string, signal?: AbortSignal): Promise<StockQuote | null>;
  getLatestTrade(symbol: string, signal?: AbortSignal): Promise<StockTrade | null>;
  getHistoricalBars(
    request: HistoricalBarsRequest,
    signal?: AbortSignal,
  ): Promise<HistoricalBarsPage>;
}

/** An active, listed US equity as reported by the brokerage (M10). Untrusted text is bounded. */
export interface EquityAsset {
  readonly symbol: string;
  readonly name: string;
  readonly exchange: 'NYSE' | 'NASDAQ';
  readonly tradable: boolean;
}

/** Read-only asset listing (M10 owner selection DATA). */
export interface AssetReader {
  readonly provider: string;
  listActiveEquities(
    exchange: 'NYSE' | 'NASDAQ',
    signal?: AbortSignal,
  ): Promise<readonly EquityAsset[]>;
}

/** One page of daily bars for up to 100 symbols (M10 universe screen). */
export interface DailyBarsBatchRequest {
  /** Sorted, unique, 1–100 symbols. */
  readonly symbols: readonly string[];
  readonly start: string;
  readonly end: string;
  /** Bars across all symbols on one page, 1–10000. */
  readonly limit: number;
  readonly pageToken?: string;
  readonly adjustment: 'raw' | 'all';
}

export interface DailyBarsBatchPage {
  readonly bars: Readonly<Record<string, readonly HistoricalBar[]>>;
  readonly nextPageToken: string | null;
}

export interface MarketDataBatchReader {
  readonly provider: string;
  readonly feed: string;
  getDailyBarsBatch(
    request: DailyBarsBatchRequest,
    signal?: AbortSignal,
  ): Promise<DailyBarsBatchPage>;
}
