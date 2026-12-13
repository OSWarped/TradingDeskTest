import { validatePolicy, type RiskLimits } from '../../src/core/risk/policy.js';

/** The owner-selected M04 limits (authorization §3.4). */
export const ownerLimits: RiskLimits = {
  allowedSymbols: ['SPY', 'QQQ', 'VTI', 'IWM', 'DIA', 'AAPL', 'MSFT', 'NVDA', 'AMZN', 'GOOGL'],
  cashReservePct: '5',
  maxPositionPct: '10',
  maxPositions: '10',
  dailyLossPct: '2',
  drawdownPct: '15',
  rateWindowSeconds: '60',
  rateGlobalMax: '10',
  rateSymbolMax: '1',
  feePerOrderUsd: '0',
  slippageBps: '10',
  marketDataMaxAgeSeconds: '60',
  accountMaxAgeSeconds: '60',
  clockMaxAgeSeconds: '60',
  futureToleranceSeconds: '2',
};

export const ownerEnvironment = {
  RISK_ALLOWED_SYMBOLS: 'SPY,QQQ,VTI,IWM,DIA,AAPL,MSFT,NVDA,AMZN,GOOGL',
  RISK_CASH_RESERVE_PCT: '5',
  RISK_MAX_POSITION_PCT: '10',
  RISK_MAX_POSITIONS: '10',
  RISK_DAILY_LOSS_PCT: '2',
  RISK_DRAWDOWN_PCT: '15',
  RISK_RATE_WINDOW_SECONDS: '60',
  RISK_RATE_GLOBAL_MAX: '10',
  RISK_RATE_SYMBOL_MAX: '1',
  RISK_FEE_PER_ORDER_USD: '0',
  RISK_SLIPPAGE_BPS: '10',
  RISK_MARKET_DATA_MAX_AGE_SECONDS: '60',
  RISK_ACCOUNT_MAX_AGE_SECONDS: '60',
  RISK_CLOCK_MAX_AGE_SECONDS: '60',
  RISK_FUTURE_TOLERANCE_SECONDS: '2',
  RISK_DECISION_DB_MAX_MIB: '64',
  RISK_DECISION_RETENTION_DAYS: '365',
} as const;

export const policy = validatePolicy(ownerLimits);

export const T = '2026-12-14T15:00:00Z';

/** Shift the fixture instant by a signed nanosecond count, exactly. */
export function at(offsetNanos: bigint, base = T): string {
  const baseNs = BigInt(Date.parse(base)) * 1_000_000n;
  const total = baseNs + offsetNanos;
  const seconds = total / 1_000_000_000n;
  const fraction = total % 1_000_000_000n;
  const whole = new Date(Number(seconds) * 1000).toISOString().slice(0, 19);
  return fraction === 0n ? `${whole}Z` : `${whole}.${fraction.toString().padStart(9, '0')}Z`;
}

export const second = 1_000_000_000n;

type Mutable<T> = { -readonly [K in keyof T]: T[K] extends object ? Mutable<T[K]> : T[K] };

export function proposal(overrides: Record<string, unknown> = {}) {
  return {
    version: 2,
    id: 'proposal-1',
    instrument: { symbol: 'SPY', assetClass: 'ETF', currency: 'USD' },
    side: 'BUY',
    quantity: '10',
    orderType: 'LIMIT',
    limitPrice: '500.00',
    timeInForce: 'DAY',
    rationale: 'synthetic test proposal',
    strategyId: 'strategy-test',
    initiatingEventId: 'event-1',
    correlationId: 'correlation-1',
    createdAt: T,
    ...overrides,
  };
}

export function snapshot() {
  return {
    evaluatedAt: T,
    executionMode: 'PAPER',
    account: {
      asOf: T,
      summary: {
        status: 'ACTIVE',
        currency: 'USD',
        cash: '100000.00',
        equity: '100000.00',
        lastEquity: '100000.00',
        portfolioValue: '100000.00',
        buyingPower: '200000.00',
        tradingBlocked: false,
        accountBlocked: false,
        transfersBlocked: false,
      },
    },
    positions: {
      asOf: T,
      items: [] as {
        symbol: string;
        quantity: string;
        side: string;
        averageEntryPrice: string;
        marketValue: string;
        unrealizedProfitLoss: string;
      }[],
    },
    openOrders: {
      asOf: T,
      items: [] as {
        symbol: string;
        side: string;
        orderType: string;
        remainingQuantity: string;
        limitPrice: string;
      }[],
    },
    marketData: { symbol: 'SPY', kind: 'QUOTE', observedAt: T },
    clock: {
      observedAt: T,
      isOpen: true,
      nextOpen: '2026-12-15T14:30:00Z',
      nextClose: '2026-12-14T21:00:00Z',
    },
    riskState: {
      armed: true,
      peakEquity: null as string | null,
      killSwitchLatched: false,
      recentApprovals: [] as { symbol: string; decidedAt: string }[],
    },
  };
}

export type SnapshotFixture = Mutable<ReturnType<typeof snapshot>>;

export function position(symbol: string, quantity: string, side = 'long') {
  return {
    symbol,
    quantity,
    side,
    averageEntryPrice: '1.00',
    marketValue: '1.00',
    unrealizedProfitLoss: '0',
  };
}

export function order(symbol: string, side: string, remainingQuantity: string, limitPrice: string) {
  return { symbol, side, orderType: 'LIMIT', remainingQuantity, limitPrice };
}

/** Deterministic 32-bit PRNG (mulberry32) for fixed-seed property tests. */
export function prng(seed: number) {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** Random canonical non-negative decimal string with bounded digits and scale. */
export function randomDecimal(next: () => number, maxWhole = 12, maxScale = 6, negative = false) {
  const wholeDigits = 1 + Math.floor(next() * maxWhole);
  let whole = String(1 + Math.floor(next() * 9));
  for (let i = 1; i < wholeDigits; i++) whole += String(Math.floor(next() * 10));
  if (next() < 0.2) whole = '0';
  const scale = Math.floor(next() * (maxScale + 1));
  let fraction = '';
  for (let i = 0; i < scale; i++) fraction += String(Math.floor(next() * 10));
  const text = scale ? `${whole}.${fraction}` : whole;
  const zero = /^0(?:\.0*)?$/.test(text);
  return negative && !zero && next() < 0.5 ? `-${text}` : text;
}
