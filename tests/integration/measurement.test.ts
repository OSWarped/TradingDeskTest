import { spawnSync } from 'node:child_process';
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  runMeasurementCommand,
  type MeasurementSources,
} from '../../src/app/measurement-command.js';
import {
  loadMeasurementDbPath,
  repositoryRoot,
  repositoryRoots,
  validateMeasurementPath,
} from '../../src/config/measurement-config.js';
import { isMarketHoliday, nyseHolidays } from '../../src/core/measurement/calendar.js';
import type { HistoricalBar } from '../../src/core/contracts/provider-readers.js';
import type { ExecutionRequest } from '../../src/core/domain/trading.js';
import { clientOrderId } from '../../src/core/execution/authorizer.js';
import type { ProviderOrderStatus } from '../../src/core/execution/contracts.js';
import type { TrialSettings } from '../../src/core/measurement/contracts.js';
import type { Score } from '../../src/core/measurement/scoring.js';
import { writeRunFiles } from '../../src/infrastructure/backtest/files.js';
import { openExecutionStore } from '../../src/infrastructure/execution/sqlite-execution-store.js';
import { openMeasurementStore } from '../../src/infrastructure/measurement/sqlite-measurement-store.js';
import {
  copyQuietDatabase,
  readTradingSnapshot,
} from '../../src/infrastructure/measurement/trading-snapshot.js';
import { openRiskDecisionStore } from '../../src/infrastructure/risk/sqlite-decision-store.js';

/** Real trading, risk and measurement databases with a fake provider. */

const baseSettings: TrialSettings = {
  strategyId: 'S-TREND',
  strategyVersion: '1',
  parameters: { symbol: 'SPY', smaDays: '100' },
  budgetUsd: '100000',
  limitBandBps: '50',
  maxPositionPct: '10',
  cashReservePct: '5',
  riskConfigHash: 'a'.repeat(64),
};
// [date, close as traded, close adjusted for dividends]. Monday to Friday.
const market: [string, string, string][] = [
  ['2026-12-14', '500', '490'],
  ['2026-12-15', '510', '500'],
  ['2026-12-16', '505', '505'],
  ['2026-12-17', '520', '520'],
  ['2026-12-18', '520', '520'],
];
let root: string;
let cleanup: (() => void)[];

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'td-m07-'));
  cleanup = [];
});
afterEach(() => {
  for (const work of cleanup) work();
  rmSync(root, { recursive: true, force: true });
});

interface Day {
  readonly equity?: string | null;
  readonly cash?: string;
  readonly held?: string;
  readonly other?: boolean;
  readonly open?: boolean;
  readonly settings?: Partial<TrialSettings>;
  readonly bars?: [string, string, string][];
  /** Runs while the provider is being read. */
  readonly during?: () => void;
}

function desk() {
  const executionPath = join(root, 'execution.db');
  const riskPath = join(root, 'risk.db');
  const storePath = join(root, 'measurement.db');
  const execution = openExecutionStore({
    path: executionPath,
    maxBytes: 64 * 1024 * 1024,
    retentionDays: 3650,
  });
  openRiskDecisionStore({ path: riskPath, maxBytes: 64 * 1024 * 1024, retentionDays: 365 }).close();
  const store = openMeasurementStore({ path: storePath });
  cleanup.push(() => {
    execution.close();
    store.close();
  });
  let sequence = 0;

  /** One cycle's order, as the trade cycle records it. */
  function order(
    date: string,
    side: 'BUY' | 'SELL',
    quantity: string,
    options: {
      price?: string;
      filled?: string;
      status?: ProviderOrderStatus;
      reference?: string | null;
    } = {},
  ) {
    const id = `r${String(++sequence)}`;
    const at = `${date}T15:00:00Z`;
    const request: ExecutionRequest = {
      id: id as ExecutionRequest['id'],
      proposalId: `p-${id}` as ExecutionRequest['proposalId'],
      decisionRecordId: `d-${id}` as ExecutionRequest['decisionRecordId'],
      strategyId: 'S-TREND' as ExecutionRequest['strategyId'],
      initiatingEventId: 'e' as ExecutionRequest['initiatingEventId'],
      correlationId: `c-${id}` as ExecutionRequest['correlationId'],
      portfolioId: 'paper-main' as ExecutionRequest['portfolioId'],
      mode: 'PAPER',
      authorizedAt: at,
      clientOrderId: clientOrderId(`d-${id}`),
      order: {
        symbol: 'SPY',
        side,
        quantity,
        orderType: 'LIMIT',
        limitPrice: '520',
        timeInForce: 'DAY',
      },
    };
    execution.persistAuthorized(request, '{}');
    execution.markSubmitted(id, `o-${id}`, at);
    const settle = (
      filled: string,
      price: string | null,
      status: ProviderOrderStatus = 'filled',
      observedAt = at,
    ) => {
      execution.appendOrderState(
        id,
        {
          id: `o-${id}`,
          clientOrderId: request.clientOrderId,
          symbol: 'SPY',
          side: side === 'BUY' ? 'buy' : 'sell',
          quantity,
          filledQuantity: filled,
          limitPrice: '520',
          averageFillPrice: price,
          status,
          submittedAt: at,
          filledAt: null,
        },
        observedAt,
      );
    };
    const filled = options.filled ?? quantity;
    settle(filled, filled === '0' ? null : (options.price ?? '500'), options.status);
    if (options.reference !== null)
      execution.recordCycle(`c-${id}`, at, {
        outcome: 'COMPLETED',
        referencePrice: options.reference ?? options.price ?? '500',
        proposals: [{ requestId: id }],
      });
    return settle;
  }

  async function run(command: readonly string[], date = '2026-12-18', day: Day = {}) {
    const bars = day.bars ?? market;
    const cash = day.cash ?? '100000';
    const clock = {
      observedAt: `${date}T15:30:00Z`,
      isOpen: day.open ?? true,
      nextOpen: `${date}T14:30:00Z`,
      nextClose: `${date}T21:00:00Z`,
    };
    const position = (symbol: string, quantity: string) => ({
      symbol,
      quantity,
      side: 'long' as const,
      averageEntryPrice: '1',
      marketValue: '1',
      unrealizedProfitLoss: '0',
    });
    const sources: MeasurementSources = {
      settings: { ...baseSettings, ...day.settings },
      snapshot: () =>
        readTradingSnapshot({
          executionDbPath: executionPath,
          riskDbPath: riskPath,
          workPath: storePath,
        }),
      brokerage: {
        provider: 'fake',
        getMarketClock: () => Promise.resolve(clock),
        getPositions: () =>
          Promise.resolve([
            ...((day.held ?? '0') === '0' ? [] : [position('SPY', day.held ?? '0')]),
            ...(day.other ? [position('QQQ', '1')] : []),
          ]),
        getAccount: () => {
          day.during?.();
          return Promise.resolve({
            status: 'ACTIVE',
            currency: 'USD',
            cash,
            equity: '1',
            portfolioValue: '1',
            buyingPower: '1',
            tradingBlocked: false,
            accountBlocked: false,
            transfersBlocked: false,
            ...(day.equity === null ? {} : { lastEquity: day.equity ?? cash }),
          });
        },
      },
      marketData: {
        provider: 'fake',
        feed: 'iex',
        getLatestQuote: () => Promise.resolve(null),
        getLatestTrade: () => Promise.resolve(null),
        getHistoricalBars: (request) =>
          Promise.resolve({
            nextPageToken: null,
            bars: bars
              .filter(([d]) => d >= request.start.slice(0, 10) && d <= request.end.slice(0, 10))
              .map(([d, raw, adjusted]): HistoricalBar => {
                const close = request.adjustment === 'all' ? adjusted : raw;
                return {
                  provider: 'fake',
                  feed: 'iex',
                  symbol: 'SPY',
                  observedAt: `${d}T05:00:00Z`,
                  receivedAt: `${d}T05:00:00Z`,
                  open: close,
                  high: close,
                  low: close,
                  close,
                  volume: '1',
                };
              }),
          }),
      },
    };
    const lines: string[] = [];
    const code = await runMeasurementCommand(
      command,
      { write: (line) => lines.push(line), now: () => clock.observedAt },
      {
        store,
        sources: () => sources,
        validatePath: (value) => value,
        writeReport: writeRunFiles,
      },
    );
    const line = lines[0] ?? '';
    return {
      code,
      output: (line.startsWith('{') ? JSON.parse(line) : line) as Record<string, unknown>,
    };
  }
  const start = (date = '2026-12-15', day: Day = {}, name = 'first') =>
    run(['start', '--name', name, '--actor', 'owner', '--reason', 'test', '--confirm'], date, day);
  let reports = 0;
  async function report(...extra: string[]) {
    const out = join(root, `out-${String(++reports)}`);
    const { code } = await run(['report', '--out', out, ...extra]);
    expect(code).toBe(0);
    const folder = join(out, readdirSync(out)[0] ?? '');
    const json = readFileSync(join(folder, 'score.json'), 'utf8');
    return {
      json,
      score: JSON.parse(json) as Score,
      text: readFileSync(join(folder, 'report.md'), 'utf8'),
    };
  }
  return { execution, store, storePath, executionPath, riskPath, order, run, start, report };
}

/** Buy 20 at 502, hold two closes, then sell at 515. Worked out by hand. */
async function workedExample() {
  const d = desk();
  expect((await d.start()).output).toEqual({ trial: 'first', startSession: '2026-12-14' });
  d.order('2026-12-15', 'BUY', '20', { price: '502', reference: '500' });
  // Cash 100,000 - 20 x 502 = 89,960. Closes: 89,960 + 20 x 510, then + 20 x 505.
  for (const [date, equity] of [
    ['2026-12-16', '100160'],
    ['2026-12-17', '100060'],
  ] as const)
    expect((await d.run(['record'], date, { cash: '89960', held: '20', equity })).output).toEqual({
      activityCopied: true,
      valueRecorded: true,
      session: date === '2026-12-16' ? '2026-12-15' : '2026-12-16',
      checked: true,
      problems: [],
      settingsChanged: false,
    });
  d.order('2026-12-17', 'SELL', '20', { price: '515', reference: '516' });
  expect((await d.run(['record'], '2026-12-18', { cash: '100260' })).code).toBe(0);
  return d;
}

describe('a worked example', () => {
  it('matches the hand calculation to the cent', async () => {
    const { report } = await workedExample();
    const { score, text } = await report();
    expect(score).toMatchObject({
      status: 'ACTIVE',
      stopped: null,
      verdict: 'TOO_EARLY',
      startSession: '2026-12-14',
      lastSession: '2026-12-17',
      sessions: '3',
      missingSessions: [],
      startValue: '100000.00',
      // Worst drop 100 / 100,160.
      account: {
        endValue: '100260.00',
        profit: '260.00',
        totalReturn: '0.002600',
        maxDrawdown: '0.000998',
        annualizedReturn: null,
      },
      // 100,000 x 520/490, and x 520/500 without dividends.
      spy: { endValue: '106122.45', profit: '6122.45', maxDrawdown: '0.000000' },
      spyWithoutDividends: { endValue: '104000.00', maxDrawdown: '0.009804' },
      // Only 10,000 of it invested.
      spyAtPositionCap: { endValue: '100612.24' },
      difference: '-5862.45',
      // (0 + 10,200/100,160 + 10,100/100,060 + 0) / 4.
      averageInvested: '0.050694',
      // 20 x 2 over the sizing price, and 20 x 1 under it.
      tradingCost: '60.00',
      realizedProfit: '260.00',
      unrealizedProfit: '0.00',
      tradesWithoutReference: '0',
      unsettledOrders: '0',
    });
    expect(score.trades).toEqual([
      {
        date: '2026-12-15',
        symbol: 'SPY',
        side: 'BUY',
        quantity: '20',
        price: '502',
        profit: null,
        cost: '40.00',
      },
      {
        date: '2026-12-17',
        symbol: 'SPY',
        side: 'SELL',
        quantity: '20',
        price: '515',
        profit: '260.00',
        cost: '20.00',
      },
    ]);
    expect(text).toContain('Too early to say: 3 of 60 sessions.');
    expect(text).toContain('| This account | $100260.00 | $260.00 | 0.26% | 0.10% |');
  });

  it('gives the same report from the same records, and never overwrites one', async () => {
    const { run, report } = await workedExample();
    expect((await report()).json).toBe((await report()).json);
    const out = join(root, 'again');
    expect((await run(['report', '--out', out])).code).toBe(0);
    expect((await run(['report', '--out', out])).output).toMatchObject({ category: 'file-exists' });
  });
});

describe('measure:record', () => {
  it('adds nothing on a second run for the same day', async () => {
    const { start, run, store } = desk();
    expect((await start()).code).toBe(0);
    expect((await run(['record'], '2026-12-15')).output).toMatchObject({
      valueRecorded: false,
      reason: 'already-recorded',
    });
    await run(['record'], '2026-12-16');
    expect((await run(['record'], '2026-12-16')).output.reason).toBe('already-recorded');
    expect(store.records('first')).toHaveLength(1);
  });

  it('shows a missed day as a gap and never fills it in', async () => {
    const { start, run, report } = desk();
    await start();
    await run(['record'], '2026-12-18');
    const { score, text } = await report();
    expect(score.missingSessions).toEqual(['2026-12-15', '2026-12-16']);
    expect(score.daily.map((day) => day.account)).toEqual(['100000.00', null, null, '100000.00']);
    expect(text).toContain('Missing sessions: 2026-12-15, 2026-12-16.');
  });

  it('copies activity but no value when the market is closed or no trial exists', async () => {
    const { order, start, run, store } = desk();
    expect((await run(['record'], '2026-12-15')).output.reason).toBe('no-trial');
    await start();
    order('2026-12-15', 'BUY', '20');
    expect((await run(['record'], '2026-12-16', { open: false })).output).toEqual({
      activityCopied: true,
      valueRecorded: false,
      reason: 'market-closed',
    });
    expect(store.activity().requests).toHaveLength(1);
    expect(store.records('first')).toHaveLength(0);
  });

  it('leaves a trade made this morning out of the previous close', async () => {
    const { order, start, run, report } = desk();
    await start();
    order('2026-12-16', 'BUY', '20', { price: '502' });
    // The account held only cash at the close of the 15th.
    expect(
      (await run(['record'], '2026-12-16', { cash: '89960', held: '20', equity: '100000' })).output,
    ).toMatchObject({ valueRecorded: true, checked: true, problems: [] });
    expect((await report()).score).toMatchObject({
      lastSession: '2026-12-15',
      trades: [],
      averageInvested: '0.000000',
      unrealizedProfit: '0.00',
    });
  });

  it('waits for an unsettled order instead of reporting a false problem', async () => {
    const { order, start, run, report } = desk();
    await start();
    const settle = order('2026-12-15', 'BUY', '20', { filled: '0', status: 'accepted' });
    // The order has filled, but the app has not seen that yet.
    expect(
      (await run(['record'], '2026-12-16', { cash: '90000', held: '20', equity: '100200' })).output,
    ).toMatchObject({ valueRecorded: true, checked: false, problems: [] });
    const unchecked = await report();
    expect(unchecked.score).toMatchObject({
      verdict: 'UNCHECKED',
      unsettledOrders: '1',
      unrealizedProfit: null,
      uncheckedSessions: ['2026-12-15'],
    });
    expect(unchecked.text).toContain('No verdict yet');
    settle('20', '500', 'filled', '2026-12-17T15:00:00Z');
    expect(
      (await run(['record'], '2026-12-17', { cash: '90000', held: '20', equity: '100100' })).output,
    ).toMatchObject({ checked: true, problems: [] });
    // 20 x (505 - 500) still held.
    expect((await report()).score).toMatchObject({
      status: 'ACTIVE',
      verdict: 'TOO_EARLY',
      unrealizedProfit: '100.00',
    });
  });

  it.each([
    [
      'a closing value that has not updated',
      { equity: '100000', cash: '89960', held: '20' },
      'measure-last-equity-unconfirmed',
    ],
    ['a missing closing value', { equity: null, cash: '89960', held: '20' }, 'measure-last-equity'],
    ['a gap in recent prices', { bars: market.slice(0, 1) }, 'measure-session-unclear'],
    ['no prices', { bars: [] }, 'measure-benchmark'],
    [
      'a negative close',
      { bars: [...market.slice(0, 2), ['2026-12-16', '-5', '-5']] },
      'measure-benchmark',
    ],
    [
      'a zero price',
      { bars: [...market.slice(0, 2), ['2026-12-16', '0', '0']] },
      'measure-benchmark',
    ],
    ['a missing first session', { bars: market.slice(1) }, 'measure-benchmark'],
  ] as [string, Day, string][])('saves nothing for %s', async (_name, day, category) => {
    const { order, start, run, store } = desk();
    await start();
    order('2026-12-16', 'BUY', '20', { price: '502' });
    // Moves the account far enough from the old close to notice.
    const bars = day.bars ?? [
      ...market.slice(0, 2),
      ['2026-12-16', '600', '600'],
      ...market.slice(3),
    ];
    const date = day.bars ? '2026-12-17' : '2026-12-18';
    expect(await run(['record'], date, { ...day, bars })).toEqual({
      code: 1,
      output: { error: 'Measurement failed', category },
    });
    expect(store.records('first')).toHaveLength(0);
    expect(store.activity().requests).toHaveLength(0);
  });
});

describe('pruned trading history', () => {
  it('keeps checking against the copied history after the trading store prunes it', async () => {
    const { order, start, run, executionPath, store } = desk();
    await start();
    order('2026-12-15', 'BUY', '20', { price: '502' });
    const held = { cash: '89960', held: '20' };
    await run(['record'], '2026-12-16', { ...held, equity: '100160' });
    // A short retention period prunes the filled buy from the trading store.
    const short = openExecutionStore({
      path: executionPath,
      maxBytes: 64 * 1024 * 1024,
      retentionDays: 1,
    });
    short.recordCycle('prune', '2026-12-17T15:00:00Z', { outcome: 'REFUSED' });
    short.close();
    expect(
      (await run(['record'], '2026-12-17', { ...held, equity: '100060' })).output,
    ).toMatchObject({
      checked: true,
      problems: [],
    });
    expect(store.activity().requests).toHaveLength(1);
  });
});

describe('checks before a result counts', () => {
  it('breaks the trial on an unexplained deposit of more than a dollar', async () => {
    const { start, run, report } = desk();
    await start();
    expect((await run(['record'], '2026-12-16', { cash: '100001' })).output.problems).toEqual([]);
    expect((await run(['record'], '2026-12-17', { cash: '100002.01' })).output.problems).toEqual([
      'UNEXPLAINED_CASH',
    ]);
    await run(['record'], '2026-12-18', { cash: '100002.01' });
    const { score, text } = await report();
    expect(score).toMatchObject({
      status: 'BROKEN',
      verdict: 'NOT_VALID',
      stopped: { session: '2026-12-16', reason: 'UNEXPLAINED_CASH' },
      lastSession: '2026-12-15',
      account: { endValue: '100001.00' },
    });
    expect(text).toContain('**BROKEN** from 2026-12-16');
  });

  it.each([
    ['a different SPY quantity', { held: '19' }],
    ['another holding', { held: '20', other: true }],
  ])('breaks the trial on %s', async (_name, day) => {
    const { order, start, run, report } = desk();
    await start();
    order('2026-12-15', 'BUY', '20');
    const result = await run(['record'], '2026-12-16', {
      cash: '90000',
      equity: '100200',
      ...day,
    });
    expect(result.output.problems).toEqual(['UNEXPLAINED_POSITION']);
    expect((await report()).score.status).toBe('BROKEN');
  });

  it('says an ended trial whose last counted value is unchecked can never be checked', async () => {
    const { order, start, run, report } = desk();
    await start();
    order('2026-12-15', 'BUY', '20', { filled: '0', status: 'accepted' });
    await run(['record'], '2026-12-16', { cash: '90000', held: '20', equity: '100200' });
    await run(['record'], '2026-12-17', {
      cash: '90000',
      held: '20',
      equity: '100100',
      settings: { maxPositionPct: '20' },
    });
    const ended = await report();
    expect(ended.score).toMatchObject({ status: 'ENDED', verdict: 'UNCHECKED' });
    expect(ended.text).toContain('can never be checked');
    expect(ended.text).not.toContain('record again');
  });

  it('ends the trial when the settings change, but not when they are rewritten', async () => {
    const { start, run, report } = desk();
    await start();
    await run(['record'], '2026-12-16', { settings: { budgetUsd: '100000.00' } });
    expect((await report()).score.status).toBe('ACTIVE');
    await run(['record'], '2026-12-17', { settings: { maxPositionPct: '20' } });
    expect((await report()).score).toMatchObject({
      status: 'ENDED',
      verdict: 'TOO_EARLY',
      stopped: { session: '2026-12-16', reason: 'SETTINGS_CHANGED' },
      lastSession: '2026-12-15',
    });
  });

  it('refuses a late bar for an ordinary weekday instead of misdating the value', async () => {
    const { start, run, store } = desk();
    await start();
    // The 16th is not a holiday, so its missing bar is late data: retry later.
    const late = market.filter(([date]) => date !== '2026-12-16');
    expect((await run(['record'], '2026-12-17', { bars: late })).output).toEqual({
      error: 'Measurement failed',
      category: 'measure-session-unclear',
    });
    expect(store.records('first')).toHaveLength(0);
    expect((await run(['record'], '2026-12-17')).output.session).toBe('2026-12-16');
  });

  it('accepts a market holiday, and still breaks the trial if the market was open after all', async () => {
    // Christmas 2026 is a Friday.
    const december: [string, string, string][] = [
      ...market,
      ['2026-12-21', '520', '520'],
      ['2026-12-22', '520', '520'],
      ['2026-12-23', '520', '520'],
      ['2026-12-24', '520', '520'],
    ];
    const { start, run, report } = desk();
    await start();
    expect((await run(['record'], '2026-12-28', { bars: december })).output.session).toBe(
      '2026-12-24',
    );
    expect((await report()).score.status).toBe('ACTIVE');
    // Had the market traded on the 25th, the value dated the 24th was misdated.
    await run(['record'], '2026-12-29', {
      bars: [...december, ['2026-12-25', '520', '520'], ['2026-12-28', '520', '520']],
    });
    expect((await report()).score.stopped).toEqual({ session: '2026-12-24', reason: 'MISDATED' });
  });

  it('accepts a quiet day it cannot tell apart from the previous close', async () => {
    const quiet: [string, string, string][] = [
      ['2026-12-14', '500', '500'],
      ['2026-12-15', '500.2', '500.2'],
    ];
    const { order, start, run } = desk();
    order('2026-12-11', 'BUY', '20', { price: '500' });
    const held = { cash: '90000', held: '20', bars: quiet };
    expect((await start('2026-12-15', { ...held, equity: '100000' })).code).toBe(0);
    // 0.3% of the shares' value away from the close: more than IEX and official closes differ.
    expect((await run(['record'], '2026-12-16', { ...held, equity: '100034' })).output).toEqual({
      error: 'Measurement failed',
      category: 'measure-last-equity-unconfirmed',
    });
    // SPY moved 0.04%: the two closes are $4 apart, inside the $11 tolerance, so the
    // stale-value rule cannot apply and a value equal to the old close is accepted (M07RR-01).
    expect(
      (await run(['record'], '2026-12-16', { ...held, equity: '100000' })).output,
    ).toMatchObject({ valueRecorded: true, checked: true, problems: [] });
  });

  it('refuses a closing value that has not updated when the closes differ by more than the tolerance', async () => {
    const moved: [string, string, string][] = [
      ['2026-12-14', '500', '500'],
      ['2026-12-15', '500.6', '500.6'],
    ];
    const { order, start, run, store } = desk();
    order('2026-12-11', 'BUY', '200', { price: '500' });
    const held = { cash: '0', held: '200', bars: moved };
    expect((await start('2026-12-15', { ...held, equity: '100000' })).code).toBe(0);
    // Expected 100120, previous 100000, tolerance $101.12: 100050 is within it but nearer the old close.
    expect((await run(['record'], '2026-12-16', { ...held, equity: '100050' })).output).toEqual({
      error: 'Measurement failed',
      category: 'measure-last-equity-unconfirmed',
    });
    expect(store.records('first')).toHaveLength(0);
    expect(
      (await run(['record'], '2026-12-16', { ...held, equity: '100070' })).output,
    ).toMatchObject({ valueRecorded: true, checked: true, problems: [] });
  });

  it('checks the settings the trade cycle itself last used', async () => {
    const { start, run, store, execution } = desk();
    const cycle = (at: string, overrides: Record<string, unknown>) => {
      const key = {
        strategy: 'S-TREND',
        version: '1',
        parameters: { symbol: 'SPY', smaDays: '100' },
        weights: { SPY: '1' },
        maxPositionPct: '10',
        cashReservePct: '5',
        budgetUsd: '100000',
        ...overrides,
      };
      execution.recordCycle(at, `${at}T15:00:00Z`, {
        outcome: 'COMPLETED',
        strategy: { id: 'S-TREND', version: '1', parameters: { symbol: 'SPY', smaDays: '100' } },
        target: { key: JSON.stringify(key) },
      });
    };
    // The scheduled task ran with a 20% position cap; this process's settings say 10%.
    cycle('2026-12-11', { maxPositionPct: '20' });
    expect((await start()).output.category).toBe('measure-settings-mismatch');
    cycle('2026-12-14', {});
    expect((await start()).code).toBe(0);
    // The same check on a daily record; the trading history is still copied (M07RR-05).
    cycle('2026-12-15', { cashReservePct: '10' });
    const before = store.activity().cycles.length;
    expect((await run(['record'], '2026-12-16')).output.category).toBe('measure-settings-mismatch');
    expect(store.records('first')).toHaveLength(0);
    expect(store.activity().cycles.length).toBe(before + 1);
  });

  it('uses the adjusted price across a split', async () => {
    const { start, run, report } = desk();
    await start();
    const split: [string, string, string][] = [
      ['2026-12-14', '500', '250'],
      ['2026-12-15', '255', '255'],
    ];
    await run(['record'], '2026-12-16', { bars: split });
    const { score } = await report();
    expect(score.spyWithoutDividends.endValue).toBe('102000.00');
    expect(score.spy.endValue).toBe('102000.00');
  });
});

describe('measure:start', () => {
  it('needs confirmation and a new name', async () => {
    const { run, start } = desk();
    expect((await run(['start', '--name', 'x', '--actor', 'o', '--reason', 'r'])).code).toBe(2);
    expect((await run(['nonsense'])).code).toBe(2);
    await start();
    expect((await start()).output.category).toBe('measure-trial-exists');
  });

  it.each([
    ['closed market', { open: false }, 'measure-market-closed'],
    ['unexplained holding', { held: '5' }, 'measure-positions-unexplained'],
    ['other holding', { other: true }, 'measure-positions-unexplained'],
    ['wrong closing value', { equity: '99000' }, 'measure-last-equity-unconfirmed'],
  ] as [string, Day, string][])('refuses a %s', async (_name, day, category) => {
    const { start, store } = desk();
    expect((await start('2026-12-15', day)).output.category).toBe(category);
    expect(store.latestTrial()).toBeNull();
  });

  it('refuses while an order is unsettled', async () => {
    const { order, start } = desk();
    order('2026-12-15', 'BUY', '20', { filled: '0', status: 'new' });
    expect((await start()).output.category).toBe('measure-orders-unsettled');
  });

  it('counts shares bought before the trial at what they cost', async () => {
    const { order, start, run, report } = desk();
    order('2026-12-14', 'BUY', '20', { price: '480' });
    const held = { cash: '90400', held: '20' };
    await start('2026-12-15', { ...held, equity: '100400' });
    await run(['record'], '2026-12-16', { ...held, equity: '100600' });
    expect((await report()).score).toMatchObject({
      trades: [],
      startValue: '100400.00',
      account: { profit: '200.00' },
      unrealizedProfit: '600.00',
    });
  });

  it('keeps an earlier trial readable after a new one starts', async () => {
    const { start, run, report } = desk();
    await start();
    await run(['record'], '2026-12-16');
    await start('2026-12-17', {}, 'second');
    expect((await report()).score.trial).toBe('second');
    expect((await report('--trial', 'first')).score).toMatchObject({
      trial: 'first',
      sessions: '1',
    });
  });
});

describe('reading the trading databases', () => {
  it('never locks or changes them, and leaves no copy behind', async () => {
    const { start, run, execution, executionPath } = desk();
    const before = readFileSync(executionPath);
    await start();
    await run(['record'], '2026-12-16');
    expect(readFileSync(executionPath).equals(before)).toBe(true);
    expect(readdirSync(root).filter((name) => name.endsWith('.copy'))).toEqual([]);
    // The trading store, which never waits for a lock, can still write.
    expect(execution.acquireCycle('c', '2026-12-16T15:00:00Z', '300')).toBe(true);
  });

  it('refuses while a trade cycle holds the lock, and accepts an expired one', async () => {
    const { start, execution } = desk();
    execution.acquireCycle('c', '2026-12-15T15:29:00Z', '300');
    expect((await start()).output.category).toBe('measure-cycle-running');
    execution.releaseCycle('c');
    execution.acquireCycle('c', '2026-12-15T15:20:00Z', '300');
    expect((await start()).code).toBe(0);
  });

  it('refuses when a cycle writes while the account is being read', async () => {
    const { start, execution, store } = desk();
    const during = () => {
      execution.recordCycle('quick', '2026-12-15T15:30:01Z', { outcome: 'REFUSED' });
    };
    expect((await start('2026-12-15', { during })).output.category).toBe('measure-cycle-running');
    expect(store.latestTrial()).toBeNull();
  });

  it('refuses a database that is being written', () => {
    const { executionPath } = desk();
    const target = join(root, 'target.db');
    writeFileSync(`${executionPath}-journal`, 'x');
    expect(() => {
      copyQuietDatabase(executionPath, target);
    }).toThrow('trading-busy');
    rmSync(`${executionPath}-journal`);
    let reads = 0;
    expect(() => {
      copyQuietDatabase(executionPath, target, (path) =>
        Buffer.concat([readFileSync(path), Buffer.from([reads++])]),
      );
    }).toThrow('trading-busy');
    expect(() => {
      copyQuietDatabase(join(root, 'absent.db'), target);
    }).toThrow('source-read');
    expect(existsSync(target)).toBe(false);
  });

  it('refuses a copy when the file changes between its two identical reads', () => {
    const { executionPath } = desk();
    const target = join(root, 'target.db');
    const original = readFileSync(executionPath);
    // A write lands after the reads: both reads match, but the size changed.
    expect(() => {
      copyQuietDatabase(executionPath, target, () => {
        appendFileSync(executionPath, 'x');
        return original;
      });
    }).toThrow('trading-busy');
    writeFileSync(executionPath, original);
    // Same size, but the file was modified meanwhile.
    expect(() => {
      copyQuietDatabase(executionPath, target, () => {
        utimesSync(executionPath, new Date(2030, 0, 1), new Date(2030, 0, 1));
        return original;
      });
    }).toThrow('trading-busy');
    expect(existsSync(target)).toBe(false);
  });

  it('refuses a trading database larger than the copy limit', () => {
    const { executionPath } = desk();
    expect(() => {
      copyQuietDatabase(executionPath, join(root, 'target.db'), undefined, 1024n);
    }).toThrow('source-size');
  });

  it('refuses when the trading history no longer matches its copy', async () => {
    const { order, start, run, store, executionPath, storePath, riskPath } = desk();
    order('2026-12-11', 'BUY', '1', { filled: '0', status: 'expired' });
    await start();
    const snapshot = readTradingSnapshot({
      executionDbPath: executionPath,
      riskDbPath: riskPath,
      workPath: storePath,
    });
    const [cycle] = snapshot.activity.cycles;
    if (!cycle) throw new Error('missing cycle');
    expect(() => {
      store.save(
        '2026-12-16T15:00:00Z',
        {
          ...snapshot,
          activity: { ...snapshot.activity, cycles: [{ ...cycle, recordJson: '{}' }] },
        },
        null,
      );
    }).toThrow('source-changed');
    expect((await run(['record'], '2026-12-16')).code).toBe(0);
  });
});

describe('measurement store', () => {
  it('refuses changes to saved history', async () => {
    const { storePath } = await workedExample();
    const db = new DatabaseSync(storePath);
    try {
      for (const table of [
        'trials',
        'daily',
        'cycles',
        'order_events',
        'status',
        'ideas',
        'requests',
      ])
        expect(() => {
          db.exec(`DELETE FROM ${table}`);
        }, table).toThrow('APPEND_ONLY');
      expect(() => {
        db.exec("UPDATE daily SET record_json='{}'");
      }).toThrow('APPEND_ONLY');
      expect(() => {
        db.exec("UPDATE requests SET request_json='{}'");
      }).toThrow('APPEND_ONLY');
    } finally {
      db.close();
    }
  });

  it('saves nothing when the store fails during a save', async () => {
    const { start, store, executionPath, riskPath, storePath } = desk();
    await start();
    const snapshot = readTradingSnapshot({
      executionDbPath: executionPath,
      riskDbPath: riskPath,
      workPath: storePath,
    });
    const before = store.activity();
    const record = store.latestTrial()?.baseline;
    if (!record) throw new Error('missing baseline');
    // A record for an unknown trial breaks the foreign key inside the transaction.
    expect(() => {
      store.save('2026-12-16T15:30:00Z', snapshot, {
        trial: 'unknown',
        record: { ...record, session: '2026-12-15' },
      });
    }).toThrow('store');
    expect(store.activity()).toEqual(before);
    expect(store.records('unknown')).toHaveLength(0);
  });

  it('refuses a stored record that does not have the saved shape', async () => {
    const { start, storePath, store } = desk();
    await start();
    const db = new DatabaseSync(storePath);
    try {
      db.prepare('INSERT INTO daily(trial, session, record_json) VALUES(?,?,?)').run(
        'first',
        '2026-12-15',
        '{"session":"2026-12-15"}',
      );
    } finally {
      db.close();
    }
    expect(() => store.records('first')).toThrow('store-record');
  });

  it('refuses a store that cannot keep a rollback journal on disk', () => {
    // An in-memory database keeps journal_mode=memory whatever is asked.
    expect(() => openMeasurementStore({ path: ':memory:' })).toThrow('store-settings');
  });

  it('refuses to save a record it could not read back', async () => {
    const { start, store, executionPath, riskPath, storePath } = desk();
    await start();
    const snapshot = readTradingSnapshot({
      executionDbPath: executionPath,
      riskDbPath: riskPath,
      workPath: storePath,
    });
    const record = store.latestTrial()?.baseline;
    if (!record) throw new Error('missing baseline');
    const before = store.activity();
    expect(() => {
      store.save('2026-12-16T15:30:00Z', snapshot, {
        trial: 'first',
        record: { ...record, session: '2026-12-16', cashBasis: `1.${'1'.repeat(19)}` },
      });
    }).toThrow('record-invalid');
    expect(store.records('first')).toHaveLength(0);
    expect(store.activity()).toEqual(before);
    expect(() => {
      store.addIdea({ id: 'x', at: 'not a time', status: 'PROPOSED', idea: 'a', prediction: 'b' });
    }).toThrow('record-invalid');
  });

  it('removes copies left behind by a run that was killed', () => {
    const { storePath } = desk();
    const stale = `${storePath}.0b8d3c1e-8a7f-4a52-9d3e-0f2c4b6a8e10.copy`;
    const other = join(root, 'keep.copy');
    writeFileSync(stale, 'trading data');
    writeFileSync(other, 'not ours');
    openMeasurementStore({ path: storePath }).close();
    expect(existsSync(stale)).toBe(false);
    expect(existsSync(other)).toBe(true);
  });

  it('refuses a file that is not a measurement database', () => {
    const path = join(root, 'other.db');
    writeFileSync(path, 'not a database at all, only some text'.repeat(40));
    expect(() => openMeasurementStore({ path })).toThrow('store');
  });

  it('keeps every idea, with a prediction written first', async () => {
    const { run, store } = desk();
    expect(store.ideas().map((entry) => entry.id)).toEqual(['spy-trend-200', 'spy-trend-100']);
    const add = (...args: string[]) => run(['idea', '--id', 'new-idea', ...args]);
    expect((await add('--status', 'TESTING')).output.category).toBe('measure-idea-unknown');
    expect((await add('--status', 'PROPOSED', '--idea', 'Buy dips')).code).toBe(2);
    const first = ['--status', 'PROPOSED', '--idea', 'Buy dips', '--prediction', 'Beats SPY'];
    expect((await add(...first)).code).toBe(0);
    expect((await add(...first)).output.category).toBe('measure-idea-exists');
    expect((await add('--status', 'REJECTED', '--result-hash', 'b'.repeat(64))).code).toBe(0);
    expect(store.ideas().slice(2)).toMatchObject([
      { status: 'PROPOSED', prediction: 'Beats SPY' },
      { status: 'REJECTED', resultHash: 'b'.repeat(64) },
    ]);
  });

  it('needs its own local database path', () => {
    const path = join(root, 'm.db');
    expect(loadMeasurementDbPath({ MEASUREMENT_DB_PATH: path })).toBe(path);
    for (const env of [
      {},
      { MEASUREMENT_DB_PATH: 'relative.db' },
      { MEASUREMENT_DB_PATH: '\\\\server\\share\\m.db' },
      { MEASUREMENT_DB_PATH: path, EXECUTION_DB_PATH: path.toUpperCase() },
      { MEASUREMENT_DB_PATH: path, RISK_DECISION_DB_PATH: path },
    ])
      expect(() => loadMeasurementDbPath(env)).toThrow('MEASUREMENT_DB_PATH');
  });

  it('refuses paths inside the repository', () => {
    const repository = join(root, 'repo');
    const inside = join(repository, 'data', 'm.db');
    expect(() =>
      loadMeasurementDbPath({ MEASUREMENT_DB_PATH: inside }, (p) => p, repository),
    ).toThrow('MEASUREMENT_DB_PATH must be outside the repository');
    expect(() =>
      validateMeasurementPath(join(repository, 'out'), '--out', (p) => p, repository),
    ).toThrow('--out must be outside the repository');
    expect(validateMeasurementPath(join(root, 'out'), '--out', (p) => p, repository)).toBe(
      join(root, 'out'),
    );
  });

  it('refuses repository paths written another way or reached through a junction', () => {
    const repository = join(root, 'repo');
    const junction = join(root, 'link');
    mkdirSync(junction);
    const realpath = (p: string) =>
      p.toLowerCase().startsWith(junction.toLowerCase())
        ? repository + p.slice(junction.length)
        : p;
    for (const value of [`${repository}. \\m.db`, join(junction, 'new', 'm.db')])
      expect(() => validateMeasurementPath(value, '--out', realpath, repository)).toThrow(
        '--out must be outside the repository',
      );
  });

  it('treats the main checkout of a git worktree as the repository too', () => {
    const worktree = join(root, 'wt');
    const main = join(root, 'main');
    mkdirSync(worktree);
    writeFileSync(join(worktree, '.git'), `gitdir: ${main}/.git/worktrees/wt\n`);
    expect(repositoryRoots(worktree)).toEqual([worktree, main]);
    expect(repositoryRoots(main)).toEqual([main]);
    expect(() =>
      validateMeasurementPath(join(main, 'data', 'm.db'), '--out', (p) => p, worktree),
    ).toThrow('--out must be outside the repository');
  });

  it('compares real paths, so another name for the trading database is refused', () => {
    const own = join(root, 'm.db');
    const alias = join(root, 'alias.db');
    writeFileSync(own, '');
    writeFileSync(alias, '');
    const realpath = (p: string) => (p.toLowerCase() === alias.toLowerCase() ? own : p);
    expect(() =>
      loadMeasurementDbPath(
        { MEASUREMENT_DB_PATH: own, EXECUTION_DB_PATH: alias },
        realpath,
        join(root, 'repo'),
      ),
    ).toThrow('MEASUREMENT_DB_PATH must be distinct');
  });
});

describe('market holidays', () => {
  it('lists the NYSE holidays, with weekend rules', () => {
    expect(nyseHolidays(2026)).toEqual([
      '2026-01-01',
      '2026-01-19',
      '2026-02-16',
      '2026-04-03',
      '2026-05-25',
      '2026-06-19',
      '2026-07-03',
      '2026-09-07',
      '2026-11-26',
      '2026-12-25',
    ]);
    // New Year's Day 2022 was a Saturday and was not observed on the Friday before.
    expect(nyseHolidays(2022)).not.toContain('2021-12-31');
    expect(nyseHolidays(2022)).toContain('2022-06-20');
    expect(nyseHolidays(2021)).not.toContain('2021-06-18');
    expect(nyseHolidays(2027)).toContain('2027-03-26');
    expect(isMarketHoliday('2025-01-09')).toBe(true);
    expect(isMarketHoliday('2026-12-24')).toBe(false);
  });
});

describe('the measure entry point', () => {
  const entry = fileURLToPath(new URL('../../src/measure.ts', import.meta.url));
  const loader = import.meta.resolve('tsx');
  const measure = (path: string, args: string[]) =>
    spawnSync(process.execPath, ['--import', loader, entry, ...args], {
      cwd: root,
      env: { SystemRoot: process.env.SystemRoot, MEASUREMENT_DB_PATH: path },
      encoding: 'utf8',
      timeout: 30_000,
    });

  it('creates no database for a mistyped command or a refused report folder', () => {
    const path = join(root, 'store', 'm.db');
    expect(measure(path, ['recrod']).status).toBe(2);
    expect(measure(path, ['report', '--out', join(repositoryRoot, 'out')]).status).toBe(1);
    expect(existsSync(join(root, 'store'))).toBe(false);
  }, 90_000);
});
