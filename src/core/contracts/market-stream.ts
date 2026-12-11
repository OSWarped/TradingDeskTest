import type { CorrelationId, EventId } from '../domain/identifiers.js';

export type MarketObservation = {
  readonly id: EventId;
  readonly correlationId: CorrelationId;
  readonly identity: string;
  readonly sessionId: string;
  readonly provider: string;
  readonly feed: string;
  readonly symbol: string;
  readonly observedAt: string;
  readonly receivedAt: string;
  readonly tape: string;
} & (
  | {
      readonly kind: 'quote';
      readonly bid: string | null;
      readonly ask: string | null;
      readonly bidSize: string;
      readonly askSize: string;
      readonly bidExchange: string;
      readonly askExchange: string;
      readonly conditions: readonly string[];
    }
  | {
      readonly kind: 'trade';
      readonly tradeId: string;
      readonly price: string;
      readonly size: string;
      readonly exchange: string;
      readonly conditions: readonly string[];
    }
);

export type StreamState =
  | 'DISCONNECTED'
  | 'CONNECTING'
  | 'AUTHENTICATING'
  | 'SUBSCRIBING'
  | 'STREAMING'
  | 'RECONNECT_WAIT'
  | 'FAILED'
  | 'STOPPING'
  | 'STOPPED';

export interface MarketConditionEvent {
  readonly id: EventId;
  readonly initiatingEventId: EventId;
  readonly detectedAt: string;
  readonly symbol: string;
  readonly direction: 'above' | 'below';
}

export interface StreamCallbacks {
  state(state: StreamState, session: string, reason?: string): void;
  message(): void;
  rejected(observationCount?: number): void;
  observations(batch: readonly MarketObservation[]): boolean;
  correction(symbol: string, reason?: 'trade_correction' | 'trade_cancellation'): void;
  discarded?(batch: readonly MarketObservation[]): void;
}

export interface MarketStream {
  run(callbacks: StreamCallbacks, signal: AbortSignal): Promise<void>;
}

export interface ObservationLoss {
  readonly sessionId: string;
  readonly symbol: string;
  readonly kind: MarketObservation['kind'];
  readonly count: number;
  readonly earliestObservedAt: string;
  readonly latestObservedAt: string;
  readonly earliestReceivedAt: string;
  readonly latestReceivedAt: string;
}

export interface MonitorStore {
  sessionStarted(session: string, at: string): void;
  sessionReady(session: string, at: string): void;
  sessionEnded(
    session: string,
    at: string,
    reason: string,
    losses?: readonly ObservationLoss[],
  ): void;
  invalidate(
    symbols: readonly string[],
    reason: string,
    at: string,
    kind?: 'quote' | 'trade',
    losses?: readonly ObservationLoss[],
  ): void;
  write(batch: readonly MarketObservation[]): {
    accepted: number;
    duplicates: number;
    late: number;
    conditions: number;
    quotes: number;
    trades: number;
    latestObservedAt: string | null;
    historyOnly?: number;
  };
  prune(before: string, limit: number): void;
  status(staleAfterMs: number, now: number): Record<string, unknown>;
  close(): void;
}
