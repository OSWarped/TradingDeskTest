/** Scorekeeping contracts (M07 Part 1A, ADR 0021). Every amount is an exact decimal string. */

export class MeasurementError extends Error {
  public constructor(readonly category: string) {
    super(`Measurement refused: ${category}`);
    this.name = 'MeasurementError';
  }
}

/** Everything that must stay the same for results to belong to one trial. */
export interface TrialSettings {
  readonly strategyId: string;
  readonly strategyVersion: string;
  readonly parameters: Readonly<Record<string, string>>;
  readonly budgetUsd: string;
  readonly limitBandBps: string;
  readonly maxPositionPct: string;
  readonly cashReservePct: string;
  readonly riskConfigHash: string;
}

/** One SPY close: as traded, and adjusted for splits and dividends. */
export interface BenchmarkPoint {
  readonly date: string;
  readonly raw: string;
  readonly adjusted: string;
}

export type RecordProblem = 'UNEXPLAINED_CASH' | 'UNEXPLAINED_POSITION';

/** The account at the close of `session`, observed during the next session. */
export interface DailyRecord {
  readonly session: string;
  readonly observedAt: string;
  readonly equity: string;
  readonly settingsId: string;
  /**
   * Cash with every recorded fill undone. It only changes when money moves
   * without a recorded fill. Null while an order's final state is unknown.
   */
  readonly cashBasis: string | null;
  /** Holdings valued at the session's close, or null while an order is unsettled. */
  readonly positionsValue: string | null;
  readonly problems: readonly RecordProblem[];
  /** SPY from the trial's first session to this one, read in one request. */
  readonly benchmark: readonly BenchmarkPoint[];
}

export interface Trial {
  readonly name: string;
  readonly startedAt: string;
  readonly actor: string;
  readonly reason: string;
  readonly settings: TrialSettings;
  readonly settingsId: string;
  readonly baseline: DailyRecord;
}

export interface CopiedCycle {
  readonly cycleId: string;
  readonly at: string;
  readonly recordJson: string;
}
export interface CopiedRequest {
  readonly requestId: string;
  readonly requestJson: string;
  readonly state: string;
}
export interface CopiedOrderEvent {
  readonly seq: string;
  readonly requestId: string;
  readonly observedAt: string;
  readonly orderJson: string;
}
export interface TradingActivity {
  readonly cycles: readonly CopiedCycle[];
  readonly requests: readonly CopiedRequest[];
  readonly orderEvents: readonly CopiedOrderEvent[];
}

/** A consistent copy of what the trading and risk databases say. */
export interface TradingSnapshot {
  readonly activity: TradingActivity;
  readonly stopped: boolean;
  readonly armed: boolean;
  readonly killSwitchLatched: boolean;
  /** When the trade cycle lock expires, in epoch seconds, or null when it is free. */
  readonly cycleLockExpiresAt: string | null;
}

export const ideaStatuses = ['PROPOSED', 'TESTING', 'SUPPORTED', 'REJECTED', 'RETIRED'] as const;
export interface IdeaEntry {
  readonly id: string;
  readonly at: string;
  readonly status: (typeof ideaStatuses)[number];
  /** Required in an idea's first entry, and fixed from then on. */
  readonly idea?: string;
  readonly prediction?: string;
  readonly settings?: string;
  readonly resultHash?: string;
  readonly note?: string;
}

export interface MeasurementStore {
  latestTrial(): Trial | null;
  readTrial(name: string): Trial | null;
  records(trialName: string): readonly DailyRecord[];
  activity(): TradingActivity;
  startTrial(trial: Trial, snapshot: TradingSnapshot): void;
  /** Copy activity and, when given, append one daily record, in one transaction. */
  save(
    at: string,
    snapshot: TradingSnapshot,
    daily: { trial: string; record: DailyRecord } | null,
  ): void;
  ideas(): readonly IdeaEntry[];
  addIdea(entry: IdeaEntry): void;
  close(): void;
}
