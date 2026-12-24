import type {
  AccountSummary,
  BrokerageReader,
  MarketDataReader,
  PortfolioPosition,
} from '../core/contracts/provider-readers.js';
import {
  ideaStatuses,
  MeasurementError,
  type BenchmarkPoint,
  type DailyRecord,
  type MeasurementStore,
  type TradingActivity,
  type TradingSnapshot,
  type TrialSettings,
} from '../core/measurement/contracts.js';
import { isMarketHoliday } from '../core/measurement/calendar.js';
import { assessAccount, measuredOrders } from '../core/measurement/ledger.js';
import { renderScore } from '../core/measurement/report.js';
import { scoreTrial, settingsIdOf } from '../core/measurement/scoring.js';
import { plainAmount } from '../core/execution/target.js';
import { canonicalJson, digest, type CanonicalValue } from '../core/risk/canonical.js';
import { nanosPerSecond, parseInstant } from '../core/risk/instant.js';
import { ConfigurationError } from '../config/config.js';
import { canonicalDecimalString } from './backtest-fetch-command.js';
import { failure, parseFlags } from './backtest-arguments.js';
import { newYorkSessionOpen } from './trading-data.js';

/**
 * Owner-invoked scorekeeping (M07 Part 1A). It places no orders and changes no
 * trading or risk record.
 *
 * Exit codes: 2 usage, 1 failure (`{error, category}`), 0 success.
 */

const benchmarkSymbol = 'SPY';
const dayMs = 24 * 60 * 60 * 1000;
const namePattern = /^[a-z0-9][a-z0-9-]{0,39}$/;
const maxPages = 40;

export interface MeasurementIo {
  readonly write: (line: string) => void;
  readonly now: () => string;
}

/** What `start` and `record` need beyond the store. */
export interface MeasurementSources {
  readonly brokerage: BrokerageReader;
  readonly marketData: MarketDataReader;
  readonly snapshot: () => TradingSnapshot;
  readonly settings: TrialSettings;
}

export interface MeasurementDeps {
  readonly store: MeasurementStore;
  /** Resolved only by `start` and `record`, so `report` and `idea` need no provider. */
  readonly sources: () => MeasurementSources;
  readonly validatePath: (value: string, option: string) => string;
  readonly writeReport: (
    directory: string,
    name: string,
    files: Readonly<Record<string, string>>,
  ) => void;
}

const usage = [
  'Usage:',
  '  measure:start  --name <trial> --actor <owner> --reason <text> --confirm',
  '  measure:record',
  '  measure:report --out <dir> [--trial <trial>]',
  `  measure:idea   --id <id> --status <${ideaStatuses.join('|')}> [--idea <text> --prediction <text>] [--settings <text>] [--result-hash <sha256>] [--note <text>]`,
].join('\n');

type Benchmark = readonly [BenchmarkPoint, ...BenchmarkPoint[]];
const latest = (benchmark: Benchmark): BenchmarkPoint => benchmark.at(-1) ?? benchmark[0];

const shift = (date: string, days: number) =>
  new Date(Date.parse(`${date}T00:00:00Z`) + days * dayMs).toISOString().slice(0, 10);

/**
 * Weekdays strictly between two dates that were not market holidays. Any such
 * day means a bar is missing, so the session cannot be dated (M07R-05).
 */
function missingSessions(from: string, to: string): number {
  let count = 0;
  for (let date = shift(from, 1); date < to; date = shift(date, 1)) {
    const day = new Date(`${date}T00:00:00Z`).getUTCDay();
    if (day !== 0 && day !== 6 && !isMarketHoliday(date)) count += 1;
  }
  return count;
}

async function closes(
  reader: MarketDataReader,
  adjustment: 'raw' | 'all',
  from: string,
  to: string,
): Promise<ReadonlyMap<string, string>> {
  const result = new Map<string, string>();
  let previous = '';
  let pageToken: string | undefined;
  for (let page = 0; page < maxPages; page++) {
    const response = await reader.getHistoricalBars({
      symbol: benchmarkSymbol,
      timeframe: '1Day',
      start: `${from}T00:00:00Z`,
      end: `${to}T23:59:59Z`,
      limit: 500,
      adjustment,
      ...(pageToken === undefined ? {} : { pageToken }),
    });
    for (const bar of response.bars) {
      const date = bar.observedAt.slice(0, 10);
      const close = canonicalDecimalString(bar.close, 12);
      if (date <= previous || date < from || date > to || close === null || close === '0')
        throw new MeasurementError('benchmark');
      result.set(date, close);
      previous = date;
    }
    if (response.nextPageToken === null) return result;
    pageToken = response.nextPageToken;
  }
  throw new MeasurementError('benchmark');
}

interface LoadedBenchmark {
  readonly benchmark: Benchmark;
  /** The close before the latest, used to spot a `last_equity` that has not updated. */
  readonly previous: BenchmarkPoint | null;
}

/** SPY closes before `today`: all of them since `from`, or only the latest. */
async function loadBenchmark(
  reader: MarketDataReader,
  today: string,
  from: string | null,
): Promise<LoadedBenchmark> {
  const start = from ?? shift(today, -10);
  const end = shift(today, -1);
  const [raw, adjusted] = await Promise.all([
    closes(reader, 'raw', start, end),
    closes(reader, 'all', start, end),
  ]);
  const points = [...raw].map(([date, close]): BenchmarkPoint => {
    const other = adjusted.get(date);
    if (other === undefined) throw new MeasurementError('benchmark');
    return { date, raw: close, adjusted: other };
  });
  const [first, ...rest] = points;
  if (!first || adjusted.size !== raw.size) throw new MeasurementError('benchmark');
  const last = latest([first, ...rest]);
  if (missingSessions(last.date, today) > 0) throw new MeasurementError('session-unclear');
  const previous = points.at(-2) ?? null;
  if (from === null) return { benchmark: [last], previous };
  if (first.date !== from) throw new MeasurementError('benchmark');
  return { benchmark: [first, ...rest], previous };
}

interface AccountView {
  readonly summary: AccountSummary;
  readonly positions: readonly PortfolioPosition[];
  readonly benchmark: Benchmark;
  readonly previous: BenchmarkPoint | null;
}

interface Observation {
  readonly at: string;
  readonly snapshot: TradingSnapshot;
  /** Null when the market is closed: live equity is then not a closing value. */
  readonly account: AccountView | null;
}

/** Read everything once, and refuse if a trade cycle ran or wrote meanwhile. */
async function observe(sources: MeasurementSources, from: string | null): Promise<Observation> {
  const clock = await sources.brokerage.getMarketClock();
  const at = clock.observedAt;
  const now = parseInstant(at);
  if (now === null) throw new MeasurementError('clock');
  const read = () => {
    const snapshot = sources.snapshot();
    const lock = snapshot.cycleLockExpiresAt;
    if (lock !== null && BigInt(lock) > now / nanosPerSecond)
      throw new MeasurementError('cycle-running');
    return snapshot;
  };
  const before = read();
  if (!clock.isOpen) return { at, snapshot: before, account: null };
  const today = newYorkSessionOpen(at).slice(0, 10);
  const [summary, positions, { benchmark, previous }] = await Promise.all([
    sources.brokerage.getAccount(),
    sources.brokerage.getPositions(),
    loadBenchmark(sources.marketData, today, from),
  ]);
  const snapshot = read();
  const identity = (value: TradingSnapshot) => digest(value as unknown as CanonicalValue);
  if (identity(snapshot) !== identity(before)) throw new MeasurementError('cycle-running');
  return { at, snapshot, account: { summary, positions, benchmark, previous } };
}

/**
 * Everything the app has recorded: the measurement store's cumulative copy,
 * updated with the latest trading snapshot. The trading store may prune old
 * records (EXECUTION_RETENTION_DAYS); the copy keeps them (M07R-04).
 */
function fullHistory(stored: TradingActivity, fresh: TradingActivity): TradingActivity {
  const cycles = new Map(stored.cycles.map((cycle) => [cycle.cycleId, cycle]));
  for (const cycle of fresh.cycles) cycles.set(cycle.cycleId, cycle);
  const requests = new Map(stored.requests.map((request) => [request.requestId, request]));
  for (const request of fresh.requests) requests.set(request.requestId, request);
  const events = new Map(stored.orderEvents.map((event) => [event.seq, event]));
  for (const event of fresh.orderEvents) events.set(event.seq, event);
  return {
    cycles: [...cycles.values()].sort((a, b) => (a.at < b.at ? -1 : a.at > b.at ? 1 : 0)),
    requests: [...requests.values()].sort((a, b) => (a.requestId < b.requestId ? -1 : 1)),
    orderEvents: [...events.values()].sort((a, b) => (BigInt(a.seq) < BigInt(b.seq) ? -1 : 1)),
  };
}

/**
 * Settings must match what the trade cycle itself last used, not only this
 * process's environment, which can differ from the scheduled task's (M07R-03).
 * The latest completed cycle names its strategy, and its target key holds the
 * sizing limits and budget.
 */
function checkCycleSettings(activity: TradingActivity, settings: TrialSettings): void {
  const completed = activity.cycles
    .map((cycle) => JSON.parse(cycle.recordJson) as Record<string, unknown>)
    .filter((record) => record.outcome === 'COMPLETED');
  const strategy = completed.findLast((record) => typeof record.strategy === 'object')?.strategy as
    { id?: unknown; version?: unknown; parameters?: unknown } | undefined;
  const same = (a: unknown, b: unknown) =>
    canonicalJson(a as CanonicalValue) === canonicalJson(b as CanonicalValue);
  if (
    strategy &&
    (strategy.id !== settings.strategyId ||
      strategy.version !== settings.strategyVersion ||
      !same(strategy.parameters, settings.parameters))
  )
    throw new MeasurementError('settings-mismatch');
  const target = completed.findLast(
    (record) => typeof (record.target as { key?: unknown } | undefined)?.key === 'string',
  )?.target as { key: string } | undefined;
  if (!target) return;
  let key: Record<string, unknown>;
  try {
    key = JSON.parse(target.key) as Record<string, unknown>;
  } catch {
    throw new MeasurementError('activity');
  }
  if (
    key.strategy !== settings.strategyId ||
    key.version !== settings.strategyVersion ||
    !same(key.parameters, settings.parameters) ||
    key.maxPositionPct !== plainAmount(settings.maxPositionPct) ||
    key.cashReservePct !== plainAmount(settings.cashReservePct) ||
    key.budgetUsd !== plainAmount(settings.budgetUsd)
  )
    throw new MeasurementError('settings-mismatch');
}

function dailyRecord(
  seen: Observation,
  { summary, positions, benchmark, previous }: AccountView,
  history: TradingActivity,
  settingsId: string,
  previousBasis: string | null,
): DailyRecord {
  const close = latest(benchmark);
  const assessment = assessAccount({
    session: close.date,
    close: close.raw,
    previous: previous ? { session: previous.date, close: previous.raw } : null,
    symbol: benchmarkSymbol,
    account: summary,
    positions,
    orders: measuredOrders(history),
    previousBasis,
  });
  return { session: close.date, observedAt: seen.at, settingsId, ...assessment, benchmark };
}

async function start(args: readonly string[], deps: MeasurementDeps) {
  const flags = parseFlags(args, {
    values: ['--name', '--actor', '--reason'],
    booleans: ['--confirm'],
  });
  const name = flags?.values.get('--name') ?? '';
  const actor = flags?.values.get('--actor') ?? '';
  const reason = flags?.values.get('--reason') ?? '';
  if (
    !flags?.booleans.has('--confirm') ||
    !namePattern.test(name) ||
    !/^[!-~]{1,128}$/.test(actor) ||
    reason.trim() === '' ||
    reason.length > 1024
  )
    return null;
  if (deps.store.readTrial(name)) throw new MeasurementError('trial-exists');
  const sources = deps.sources();
  const seen = await observe(sources, null);
  if (!seen.account) throw new MeasurementError('market-closed');
  const { settings } = sources;
  const history = fullHistory(deps.store.activity(), seen.snapshot.activity);
  checkCycleSettings(history, settings);
  const settingsId = settingsIdOf(settings);
  const baseline = dailyRecord(seen, seen.account, history, settingsId, null);
  // A trial must start from a state the app can fully explain.
  if (baseline.problems.length > 0) throw new MeasurementError('positions-unexplained');
  if (baseline.cashBasis === null) throw new MeasurementError('orders-unsettled');
  deps.store.startTrial(
    { name, startedAt: seen.at, actor, reason, settings, settingsId, baseline },
    seen.snapshot,
  );
  return { trial: name, startSession: baseline.session };
}

async function record(args: readonly string[], deps: MeasurementDeps) {
  if (args.length > 0) return null;
  const { store } = deps;
  const sources = deps.sources();
  const trial = store.latestTrial();
  const seen = await observe(sources, trial?.baseline.session ?? null);
  const skipped = (reason: string) => {
    store.save(seen.at, seen.snapshot, null);
    return { activityCopied: true, valueRecorded: false, reason };
  };
  if (!trial) return skipped('no-trial');
  if (!seen.account) return skipped('market-closed');
  const known = [trial.baseline, ...store.records(trial.name)];
  const session = latest(seen.account.benchmark).date;
  if (known.some((entry) => entry.session >= session)) return skipped('already-recorded');
  const history = fullHistory(store.activity(), seen.snapshot.activity);
  try {
    checkCycleSettings(history, sources.settings);
  } catch (error) {
    // Keep the trading history even when the value is refused (M07RR-05).
    store.save(seen.at, seen.snapshot, null);
    throw error;
  }
  const daily = dailyRecord(
    seen,
    seen.account,
    history,
    settingsIdOf(sources.settings),
    known.findLast((entry) => entry.cashBasis !== null)?.cashBasis ?? null,
  );
  store.save(seen.at, seen.snapshot, { trial: trial.name, record: daily });
  return {
    activityCopied: true,
    valueRecorded: true,
    session,
    checked: daily.cashBasis !== null,
    problems: daily.problems,
    settingsChanged: daily.settingsId !== trial.settingsId,
  };
}

function report(args: readonly string[], deps: MeasurementDeps) {
  const flags = parseFlags(args, { values: ['--out', '--trial'] });
  const out = flags?.values.get('--out');
  if (!flags || !out) return null;
  const directory = deps.validatePath(out, '--out');
  const name = flags.values.get('--trial');
  const trial = name === undefined ? deps.store.latestTrial() : deps.store.readTrial(name);
  if (!trial) throw new MeasurementError('trial-unknown');
  const score = scoreTrial(trial, deps.store.records(trial.name), deps.store.activity());
  const json = canonicalJson(score as unknown as CanonicalValue);
  const folder = `${trial.name}-${score.lastSession}-${digest(json).slice(0, 12)}`;
  deps.writeReport(directory, folder, {
    'score.json': `${json}\n`,
    'report.md': renderScore(score),
  });
  return { report: folder, status: score.status, verdict: score.verdict };
}

function idea(args: readonly string[], io: MeasurementIo, deps: MeasurementDeps) {
  const flags = parseFlags(args, {
    values: ['--id', '--status', '--idea', '--prediction', '--settings', '--result-hash', '--note'],
  });
  if (!flags) return null;
  const { values } = flags;
  const id = values.get('--id') ?? '';
  const status = ideaStatuses.find((known) => known === values.get('--status'));
  const hash = values.get('--result-hash');
  if (
    !namePattern.test(id) ||
    status === undefined ||
    (hash !== undefined && !/^[0-9a-f]{64}$/.test(hash)) ||
    values.has('--idea') !== values.has('--prediction') ||
    [...values.values()].some((value) => value.trim() === '' || value.length > 2000)
  )
    return null;
  const optional = (key: string, flag: string) => {
    const value = values.get(flag);
    return value === undefined ? {} : { [key]: value };
  };
  deps.store.addIdea({
    id,
    at: io.now(),
    status,
    ...optional('idea', '--idea'),
    ...optional('prediction', '--prediction'),
    ...optional('settings', '--settings'),
    ...optional('resultHash', '--result-hash'),
    ...optional('note', '--note'),
  });
  return { idea: id, status };
}

export async function runMeasurementCommand(
  args: readonly string[],
  io: MeasurementIo,
  deps: MeasurementDeps,
): Promise<number> {
  const [command, ...rest] = args;
  try {
    let result: Readonly<Record<string, unknown>> | null = null;
    if (command === 'start') result = await start(rest, deps);
    else if (command === 'record') result = await record(rest, deps);
    else if (command === 'report') result = report(rest, deps);
    else if (command === 'idea') result = idea(rest, io, deps);
    io.write(result === null ? usage : JSON.stringify(result));
    return result === null ? 2 : 0;
  } catch (error) {
    // Configuration messages name the setting and never its value.
    io.write(
      error instanceof ConfigurationError ? error.message : failure('Measurement failed', error),
    );
    return 1;
  }
}
