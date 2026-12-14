import { describe, expect, it } from 'vitest';
import { Decimal } from '../../src/core/money/decimal.js';
import {
  affordableQuantity,
  fitWeights,
  runEngine,
  worstCaseBuyCost,
  worstCaseSellNet,
  type EngineOptions,
} from '../../src/core/backtest/engine.js';
import { computeMetrics } from '../../src/core/backtest/metrics.js';
import type { BarView, Strategy, StrategyDecision } from '../../src/core/backtest/strategy.js';
import { holdStrategy, rebalanceStrategy } from '../../src/core/strategies/strategies.js';
import type { ValidatedDataset } from '../../src/core/backtest/dataset.js';
import {
  centsToPrice,
  dataset,
  flat,
  policy,
  prng,
  wide,
  type BarSpec,
} from '../support/backtest-fixtures.js';

const d = Decimal.parse;

function options(
  data: ValidatedDataset,
  strategy: Strategy,
  overrides: Partial<EngineOptions> = {},
): EngineOptions {
  return {
    dataset: data,
    strategy,
    policy: policy(),
    initialCash: d('10000.00'),
    limitBandBps: d('50'),
    fromIndex: 0,
    toIndex: data.calendar.length - 1,
    riskGate: true,
    fitToPolicy: true,
    label: 'T',
    ...overrides,
  };
}

/** A test strategy that issues the given weights on the given days. */
function scripted(plan: Readonly<Record<number, Record<string, string>>>): Strategy {
  return {
    id: 'S-TEST',
    version: '1',
    parameters: {},
    decide(view: BarView): StrategyDecision | null {
      const weights = plan[view.today];
      return weights === undefined ? null : { weights, rebalance: true };
    },
  };
}

const fillDay: BarSpec = { o: '99', h: '101', l: '98', c: '100' };

describe('fill and fee arithmetic (owner fill model F1)', () => {
  it('buys whole shares at min(open, limit) with slippage and fee, exactly', () => {
    const data = dataset({ SPY: [flat('100'), fillDay, flat('100')] });
    const result = runEngine(options(data, holdStrategy('SPY')));
    // Target at day 0: weight fitted to 0.99; limit 100 × 1.005 = 100.50; floor(9900 / 100.50) = 98.
    expect(result.targets[0]).toMatchObject({
      issuedOn: '2020-01-06',
      shares: { SPY: '98' },
      settledOn: '2020-01-07',
      outcome: 'COMPLETE',
    });
    expect(result.trades).toEqual([
      {
        date: '2020-01-07',
        targetId: 'T-T1',
        symbol: 'SPY',
        side: 'BUY',
        quantity: '98',
        limitPrice: '100.50',
        fillPrice: '99',
        notional: '9702.00',
        slippage: '4.86',
        fee: '1.00',
        cashAfter: '292.14',
      },
    ]);
    expect(result.marks.map((mark) => mark.equity)).toEqual(['10000.00', '10092.14', '10092.14']);
    expect(result.decisions).toEqual({ approved: '1', rejected: '0' });
    expect(result.finalHoldings).toEqual({ SPY: '98' });
  });

  it('sells at max(open, limit) and credits proceeds net of slippage and fee', () => {
    const data = dataset({
      SPY: [flat('100'), fillDay, flat('100'), { o: '102', h: '103', l: '101', c: '102' }],
    });
    const result = runEngine(options(data, scripted({ 0: { SPY: '1' }, 2: {} })));
    const sell = result.trades[1];
    // Sell limit 100 × 0.995 = 99.50; open 102 is better: 98 × 102 = 9996.00.
    expect(sell).toMatchObject({
      side: 'SELL',
      quantity: '98',
      limitPrice: '99.50',
      fillPrice: '102',
    });
    expect(sell?.notional).toBe('9996.00');
    expect(sell?.slippage).toBe('5.00');
    expect(sell?.cashAfter).toBe('10282.14'); // 292.14 + 9996.00 − 5.00 − 1.00
    expect(result.finalHoldings).toEqual({});
  });

  it('requires the limit to be traded through: touching it does not fill', () => {
    const touch: BarSpec = { o: '101', h: '102', l: '100.5', c: '101' };
    const data = dataset({ SPY: [flat('100'), touch, wide('101', '2'), flat('101')] });
    const result = runEngine(options(data, holdStrategy('SPY')));
    expect(result.expired).toEqual([
      {
        date: '2020-01-07',
        targetId: 'T-T1',
        symbol: 'SPY',
        side: 'BUY',
        quantity: '98',
        limitPrice: '100.50',
      },
    ]);
    // Retried the next day from the new close and filled.
    expect(result.trades).toHaveLength(1);
    expect(result.trades[0]?.date).toBe('2020-01-08');
  });

  it('matches the evaluator rounding when sizing against cash', () => {
    const price = d('100.50');
    const slippage = d('5');
    const fee = d('1.00');
    expect(worstCaseBuyCost(price, d('98'), slippage, fee).toString()).toBe('9854.93');
    const quantity = affordableQuantity(d('9854.93'), price, slippage, fee);
    expect(quantity).toBe(98n);
    expect(affordableQuantity(d('9854.92'), price, slippage, fee)).toBe(97n);
    expect(affordableQuantity(d('1.00'), price, slippage, fee)).toBe(0n);
    expect(affordableQuantity(d('-5'), price, slippage, fee)).toBe(0n);
  });

  it('reserves same-day sell costs before sizing buys so cash cannot go negative', () => {
    const bars = Array.from({ length: 6 }, () => wide('0.10', '0.01'));
    const spy = Array.from({ length: 6 }, () => wide('100', '1'));
    const result = runEngine(
      options(
        dataset({ AGG: bars, GLD: bars, SPY: spy }),
        scripted({
          0: { AGG: '0.0002', SPY: '0.94' },
          2: { AGG: '0.000199', GLD: '0.0596', SPY: '0.9402' },
        }),
        {
          policy: policy({
            feePerOrderUsd: '1.00',
            slippageBps: '0',
            cashReservePct: '0.000001',
            maxPositionPct: '99',
          }),
          limitBandBps: d('0'),
        },
      ),
    );
    for (const mark of result.marks) expect(d(mark.cash).isNegative()).toBe(false);
    for (const trade of result.trades) expect(d(trade.cashAfter).isNegative()).toBe(false);
  });

  it('accumulates same-day sell shortfalls so cash cannot go negative (handoff follow-up)', () => {
    // Two cheap holdings whose fees exceed their proceeds. Each sell alone is
    // affordable from the 1.00 cash left after the buys; both together are not.
    const bars = Array.from({ length: 26 }, () => wide('0.10', '0.01'));
    const result = runEngine(
      options(
        dataset({ AGG: bars, GLD: bars }),
        scripted({ 0: { AGG: '0.04', GLD: '0.04' }, 2: {} }),
        {
          policy: policy({
            feePerOrderUsd: '1.00',
            slippageBps: '0',
            cashReservePct: '0.000001',
            maxPositionPct: '99',
          }),
          initialCash: d('3.20'),
          limitBandBps: d('0'),
        },
      ),
    );
    expect(
      result.trades.map((trade) => `${trade.side} ${trade.symbol} ${trade.cashAfter}`),
    ).toEqual(['BUY AGG 2.10', 'BUY GLD 1.00', 'SELL AGG 0.10']);
    // Only the safe prefix (AGG) is placed; GLD is skipped for cost on every decision day.
    expect(result.skippedCosts.map((order) => order.symbol)).toEqual(Array(20).fill('GLD'));
    expect(result.skippedCosts[0]?.date).toBe('2020-01-09');
    expect(result.targets[1]).toMatchObject({ outcome: 'EXPIRED', settledOn: '2020-02-05' });
    expect(result.finalHoldings).toEqual({ GLD: '1' });
    for (const mark of result.marks) expect(d(mark.cash).isNegative()).toBe(false);
    for (const trade of result.trades) expect(d(trade.cashAfter).isNegative()).toBe(false);
  });

  it('bounds a sell filled above its limit to within one cent of the limit result', () => {
    // At limit 10.00 a one-share sell credits 10.00 − 0.01 slippage; at 10.009 the
    // floored notional is still 10.00 but slippage rounds up to 0.02.
    const fill = (price: Decimal, slippageBps: Decimal, fee: Decimal) => {
      const exact = price.multiply(d('1'));
      return exact
        .divide(d('1'), 2, 'FLOOR')
        .subtract(exact.multiply(slippageBps).divide(d('10000'), 2, 'CEILING'))
        .subtract(fee);
    };
    expect(fill(d('10.009'), d('10'), d('0')).toString()).toBe('9.98');
    expect(worstCaseSellNet(d('10.00'), d('1'), d('10'), d('0')).toString()).toBe('9.98');
    expect(worstCaseSellNet(d('10.00'), d('1'), d('0'), d('1.00')).toString()).toBe('9.00');
    // Exhaustive check above a range of cent limits and slippage values.
    for (const limitCents of [1, 7, 99, 1000, 10001]) {
      const limit = Decimal.of(BigInt(limitCents), 2);
      for (const bps of ['0', '1', '10', '33.3', '9999']) {
        const slippageBps = d(bps);
        for (const quantity of ['1', '3', '250']) {
          const q = d(quantity);
          const bound = worstCaseSellNet(limit, q, slippageBps, d('0.25'));
          for (let step = 0n; step <= 300n; step += 1n) {
            const price = limit.add(Decimal.of(step, 4));
            const exact = price.multiply(q);
            const credit = exact
              .divide(d('1'), 2, 'FLOOR')
              .subtract(exact.multiply(slippageBps).divide(d('10000'), 2, 'CEILING'))
              .subtract(d('0.25'));
            expect(credit.compare(bound)).toBeGreaterThanOrEqual(0);
          }
        }
      }
    }
  });

  it('skips a sell whose above-limit fill could take cash one cent below zero', () => {
    const data = dataset({
      X: [
        flat('10.00'),
        { o: '10.00', h: '10.00', l: '9.99', c: '10.00' }, // buy fills at 10.00
        flat('10.00'),
        { o: '10.009', h: '10.02', l: '10.00', c: '10.01' }, // sell would fill at 10.009
        flat('10.01'),
      ],
    });
    const result = runEngine(
      options(data, scripted({ 0: { X: '0.5' }, 2: {} }), {
        policy: policy({ allowedSymbols: ['X'], feePerOrderUsd: '12.00', slippageBps: '10' }),
        initialCash: d('24.02'),
        limitBandBps: d('0'),
        riskGate: false,
        fitToPolicy: false,
      }),
    );
    // 24.02 − 10.00 − 0.01 − 12.00 = 2.01. Selling at 10.009 would credit
    // 10.00 − 0.02 − 12.00 = −2.02, leaving −0.01.
    expect(result.trades.map((trade) => trade.cashAfter)).toEqual(['2.01']);
    expect(result.skippedCosts.map((order) => order.date)).toEqual(['2020-01-09', '2020-01-10']);
    for (const mark of result.marks) expect(d(mark.cash).isNegative()).toBe(false);
  });

  it('fits weights to the position limit and the cash reserve', () => {
    const fitted = fitWeights(
      new Map([
        ['AGG', d('0.4')],
        ['SPY', d('0.6')],
      ]),
      policy({ maxPositionPct: '50', cashReservePct: '10' }).policy,
    );
    // C2: every weight is scaled by floor12(0.5 / 0.6), keeping the 3:2 mix; the
    // total then fits the 0.9 budget.
    expect(fitted.get('SPY')?.toString()).toBe('0.4999999999998');
    expect(fitted.get('AGG')?.toString()).toBe('0.3333333333332');
    const scaled = fitWeights(
      new Map([['SPY', d('1')]]),
      policy({ maxPositionPct: '95', cashReservePct: '5' }).policy,
    );
    expect(scaled.get('SPY')?.toString()).toBe('0.950000000000');
  });

  it('scales a 60/40 mix proportionally under a 10% position cap (C2 known answer)', () => {
    const fitted = fitWeights(
      new Map([
        ['AGG', d('0.4')],
        ['SPY', d('0.6')],
      ]),
      policy({ maxPositionPct: '10', cashReservePct: '5' }).policy,
    );
    // factor = floor12(0.1 / 0.6) = 0.166666666666 → 10% / 6.67%, the 3:2 mix kept.
    expect(fitted.get('SPY')?.toString()).toBe('0.0999999999996');
    expect(fitted.get('AGG')?.toString()).toBe('0.0666666666664');
    expect(
      fitted
        .get('SPY')
        ?.multiply(d('2'))
        .compare(fitted.get('AGG')?.multiply(d('3')) ?? d('0')),
    ).toBe(0);
  });
});

describe('risk gate (M04 evaluator, in-memory state)', () => {
  it('expires a continuously rejected target after exactly 20 decision days', () => {
    const bars = Array.from({ length: 25 }, () => wide('100', '1'));
    const result = runEngine(
      options(dataset({ SPY: bars }), holdStrategy('SPY'), {
        policy: policy({ allowedSymbols: ['AGG'] }),
      }),
    );
    expect(result.rejections).toHaveLength(20);
    expect(result.targets[0]?.outcome).toBe('EXPIRED');
    expect(result.targets[0]?.settledOn).toBe(result.rejections[19]?.date);
  });

  it('records rejected proposals with their reason codes and places nothing', () => {
    const data = dataset({ SPY: [flat('100'), fillDay, flat('100')] });
    const result = runEngine(
      options(data, holdStrategy('SPY'), { policy: policy({ allowedSymbols: ['AGG'] }) }),
    );
    expect(result.trades).toEqual([]);
    expect(result.rejections).toHaveLength(2);
    expect(result.rejections[0]?.reasons).toContain('INSTRUMENT_NOT_ALLOWED');
    expect(result.targets[0]?.outcome).toBe('OPEN');
    expect(result.decisions).toEqual({ approved: '0', rejected: '2' });
  });

  it('latches the drawdown kill switch and refuses later buys but not sells', () => {
    const data = dataset({
      SPY: [
        wide('100', '1'),
        wide('100', '1'), // buy fills
        wide('50', '1'), // crash; strategy exits
        wide('50', '1'), // sell fills
        wide('60', '1'), // buy attempt: refused
        wide('70', '1'),
        wide('80', '1'), // buy attempt: still refused
        wide('90', '1'),
      ],
    });
    const plan = { 0: { SPY: '1' }, 2: {}, 3: { SPY: '1' }, 5: {}, 6: { SPY: '1' } };
    const result = runEngine(
      options(data, scripted(plan), { policy: policy({ drawdownPct: '20' }) }),
    );
    expect(result.trades.map((trade) => trade.side)).toEqual(['BUY', 'SELL']);
    expect(result.rejections.map((rejection) => rejection.date)).toEqual([
      '2020-01-10',
      '2020-01-13',
      '2020-01-15',
    ]);
    for (const rejection of result.rejections)
      expect(rejection.reasons).toContain('DRAWDOWN_KILL_SWITCH');
    // The sell decision on 2020-01-09 already sees the breach and latches; sells stay allowed.
    expect(result.riskState).toMatchObject({ killSwitchLatched: true, latchedOn: '2020-01-09' });
    expect(result.riskState.peakEquity).toBe('10000.00');
  });

  it('retries a target refused by the daily-loss halt once the halt has passed (M05R-02)', () => {
    const data = dataset({
      AGG: Array.from({ length: 6 }, () => wide('10', '0.5')),
      SPY: [
        wide('100', '1'),
        wide('100', '1'), // SPY buy fills
        wide('80', '1'), // a 20% loss day; the strategy adds AGG
        wide('80', '1'), // decision on the session after the loss: halted
        wide('80', '1'), // the halt has passed: retried and filled
        wide('80', '1'),
      ],
    });
    const result = runEngine(
      options(data, scripted({ 0: { SPY: '0.9' }, 2: { AGG: '0.05', SPY: '0.9' } }), {
        policy: policy({ dailyLossPct: '5' }),
      }),
    );
    expect(result.rejections.map((rejection) => `${rejection.date} ${rejection.symbol}`)).toEqual([
      '2020-01-09 AGG',
      '2020-01-09 SPY',
    ]);
    for (const rejection of result.rejections)
      expect(rejection.reasons).toContain('DAILY_LOSS_HALT');
    expect(result.trades.map((trade) => `${trade.date} ${trade.side} ${trade.symbol}`)).toEqual([
      '2020-01-07 BUY SPY',
      '2020-01-10 BUY AGG',
      '2020-01-10 BUY SPY',
    ]);
    expect(result.targets[1]).toMatchObject({ outcome: 'COMPLETE', settledOn: '2020-01-10' });
    expect(result.finalHoldings).toEqual({
      AGG: result.targets[1]?.shares.AGG,
      SPY: result.targets[1]?.shares.SPY,
    });
  });

  it('applies the order rate limit across proposals of the same decision', () => {
    const series = [flat('100'), wide('100', '1'), wide('100', '1'), wide('100', '1')];
    const data = dataset({ AGG: series, SPY: series });
    const result = runEngine(
      options(data, rebalanceStrategy('SPY=0.5,AGG=0.4'), {
        policy: policy({ rateGlobalMax: '1', rateSymbolMax: '1' }),
      }),
    );
    expect(result.rejections).toHaveLength(1);
    expect(result.rejections[0]).toMatchObject({ date: '2020-01-07', symbol: 'SPY' });
    expect(result.rejections[0]?.reasons).toEqual(['ORDER_RATE_LIMIT']);
    // The approval leaves the 60 s window by the next decision, so SPY is bought then.
    expect(result.trades.map((trade) => `${trade.date} ${trade.symbol}`)).toEqual([
      '2020-01-07 AGG',
      '2020-01-08 SPY',
    ]);
    expect(result.targets[0]?.outcome).toBe('COMPLETE');
  });

  it('sizes every order inside cash, reserve and position limits (random property)', () => {
    const random = prng(20261213);
    for (let trial = 0; trial < 12; trial++) {
      const days = 60;
      const symbols = ['AGG', 'QQQ', 'SPY'];
      const series: Record<string, BarSpec[]> = {};
      for (const symbol of symbols) {
        let cents = 5000 + Math.floor(random() * 20000);
        series[symbol] = [];
        for (let day = 0; day < days; day++) {
          cents = Math.max(100, cents + Math.floor((random() - 0.5) * cents * 0.08));
          const spread = 1 + Math.floor(random() * cents * 0.02);
          series[symbol].push({
            o: centsToPrice(cents),
            h: centsToPrice(cents + spread),
            l: centsToPrice(Math.max(1, cents - spread)),
            c: centsToPrice(cents),
          });
        }
      }
      const plan: Record<number, Record<string, string>> = {};
      for (let day = 0; day < days; day += 1 + Math.floor(random() * 6)) {
        const weights: Record<string, string> = {};
        let left = 1000;
        for (const symbol of symbols) {
          const share = Math.floor(random() * left);
          left -= share;
          if (share > 0) weights[symbol] = Decimal.of(BigInt(share), 3).toString();
        }
        plan[day] = weights;
      }
      const reserve = String(1 + Math.floor(random() * 20));
      const cap = String(10 + Math.floor(random() * 70));
      const result = runEngine(
        options(dataset(series), scripted(plan), {
          policy: policy({ cashReservePct: reserve, maxPositionPct: cap, drawdownPct: '99' }),
          initialCash: d(centsToPrice(100000 + Math.floor(random() * 5000000))),
        }),
      );
      for (const mark of result.marks) {
        expect(d(mark.cash).isNegative()).toBe(false);
        expect(d(mark.equity).compare(d(mark.cash).add(d(mark.positionsValue)))).toBe(0);
      }
      for (const trade of result.trades) expect(d(trade.cashAfter).isNegative()).toBe(false);
      // After a buy fills, cash stays at or above the reserve sized from the
      // equity marked at the previous close (one cent of tolerance).
      const reservePct = d(reserve);
      for (const trade of result.trades) {
        if (trade.side !== 'BUY') continue;
        const day = result.marks.findIndex((mark) => mark.date === trade.date);
        const previous = result.marks[day - 1];
        if (previous === undefined) continue;
        const floor = d(previous.equity)
          .multiply(reservePct)
          .divide(d('100'), 2, 'CEILING')
          .subtract(d('0.01'));
        expect(d(trade.cashAfter).compare(floor)).toBeGreaterThanOrEqual(0);
      }
      for (const rejection of result.rejections)
        for (const reason of rejection.reasons)
          expect(['INSUFFICIENT_CASH', 'CASH_RESERVE', 'POSITION_LIMIT']).not.toContain(reason);
    }
  });
});

describe('cash invariant under same-day sells with fees (random property)', () => {
  it('never lets cash go negative with fees, cheap symbols and repeated full exits', () => {
    const random = prng(20261214);
    const symbols = ['AGG', 'GLD', 'IWM', 'QQQ'];
    let sameDaySells = 0;
    let skipped = 0;
    for (let trial = 0; trial < 40; trial++) {
      const days = 40;
      const series: Record<string, BarSpec[]> = {};
      for (const symbol of symbols) {
        // Cheap prices in ten-thousandths, so fills land on sub-cent prices.
        let price = 500 + Math.floor(random() * 5000);
        series[symbol] = [];
        for (let day = 0; day < days; day++) {
          price = Math.max(50, price + Math.floor((random() - 0.5) * price * 0.1));
          const spread = 1 + Math.floor(random() * price * 0.03);
          const open = price + Math.floor((random() - 0.5) * spread);
          series[symbol].push({
            o: Decimal.of(BigInt(Math.max(1, open)), 4).toString(),
            h: Decimal.of(BigInt(Math.max(price, open) + spread), 4).toString(),
            l: Decimal.of(BigInt(Math.max(1, Math.min(price, open) - spread)), 4).toString(),
            c: Decimal.of(BigInt(price), 4).toString(),
          });
        }
      }
      // Alternate between buying a random mix and exiting everything, so several
      // holdings are sold on the same decision day.
      const plan: Record<number, Record<string, string>> = {};
      for (let day = 0; day < days - 1; day += 2 + Math.floor(random() * 3)) {
        if (random() < 0.5) {
          plan[day] = {};
          continue;
        }
        const weights: Record<string, string> = {};
        let left = 900;
        for (const symbol of symbols) {
          const share = Math.floor(random() * left);
          left -= share;
          if (share > 0) weights[symbol] = Decimal.of(BigInt(share), 3).toString();
        }
        plan[day] = weights;
      }
      const fee = Decimal.of(BigInt(10 + Math.floor(random() * 190)), 2).toString();
      const slippage = String(Math.floor(random() * 60));
      const band = String(Math.floor(random() * 30));
      const riskGate = random() < 0.7;
      const result = runEngine(
        options(dataset(series), scripted(plan), {
          policy: policy({
            feePerOrderUsd: fee,
            slippageBps: slippage,
            cashReservePct: '0.000001',
            maxPositionPct: '99',
            dailyLossPct: '99',
            drawdownPct: '99',
          }),
          initialCash: d(centsToPrice(200 + Math.floor(random() * 3000))),
          limitBandBps: d(band),
          riskGate,
          fitToPolicy: riskGate,
        }),
      );
      for (const mark of result.marks) expect(d(mark.cash).isNegative()).toBe(false);
      for (const trade of result.trades) expect(d(trade.cashAfter).isNegative()).toBe(false);
      const sellsByDay = new Map<string, number>();
      for (const trade of result.trades)
        if (trade.side === 'SELL')
          sellsByDay.set(trade.date, (sellsByDay.get(trade.date) ?? 0) + 1);
      for (const count of sellsByDay.values()) if (count > 1) sameDaySells += 1;
      skipped += result.skippedCosts.length;
      for (const target of result.targets)
        expect(['OPEN', 'COMPLETE', 'CONSTRAINED', 'EXPIRED', 'SUPERSEDED']).toContain(
          target.outcome,
        );
    }
    // The generator must actually exercise the paths under test.
    expect(sameDaySells).toBeGreaterThan(0);
    expect(skipped).toBeGreaterThan(0);
  });
});

describe('engine behaviour', () => {
  it('skips orders without a reference price and expires orders without a bar', () => {
    const data = dataset({
      AGG: [flat('10'), flat('10'), flat('10'), flat('10')],
      SPY: [flat('100'), null, wide('100', '1'), wide('100', '1')],
    });
    const result = runEngine(
      options(data, holdStrategy('SPY'), { fitToPolicy: false, riskGate: false }),
    );
    // Day 1: SPY has no bar → expired. Day 2: no reference bar on day 1 → skipped. Day 3: fills.
    expect(result.expired.map((order) => order.date)).toEqual(['2020-01-07']);
    expect(result.trades.map((trade) => trade.date)).toEqual(['2020-01-09']);
  });

  it('treats a limit that rounds to 0.00 as unpriced instead of selling at it (M05R1R-05)', () => {
    const dip: BarSpec = { o: '0.01', h: '0.01', l: '0.005', c: '0.01' };
    const data = dataset({
      AGG: [
        flat('0.01'),
        dip, // AGG buy fills
        { o: '0.01', h: '0.01', l: '0.004', c: '0.004' }, // limit rounds to 0.00
        { o: '0.005', h: '0.006', l: '0.004', c: '0.005' },
        flat('0.005'),
      ],
      GLD: [flat('0.01'), dip, dip, dip, dip],
    });
    const result = runEngine(
      options(data, scripted({ 0: { AGG: '0.01' }, 2: { GLD: '0.5' } }), {
        policy: policy({ feePerOrderUsd: '0', slippageBps: '5000' }),
        initialCash: d('1.00'),
        limitBandBps: d('0'),
        riskGate: false,
        fitToPolicy: false,
      }),
    );
    // The AGG exit on 2020-01-09 would have used a 0.00 limit; it is skipped as unpriced.
    expect(
      result.trades.some((trade) => trade.side === 'SELL' && trade.date === '2020-01-09'),
    ).toBe(false);
    for (const mark of result.marks) expect(d(mark.cash).isNegative()).toBe(false);
    for (const trade of result.trades) expect(d(trade.cashAfter).isNegative()).toBe(false);
  });

  it('sizes a target at the close instead of dividing by a 0.00 limit (M05R1R-05, E2AR-01)', () => {
    const data = dataset({ SPY: [flat('0.004'), flat('0.004'), flat('0.004')] });
    const result = runEngine(
      options(data, holdStrategy('SPY'), { riskGate: false, fitToPolicy: false }),
    );
    // 10,000.00 at the 0.004 close; the 0.00 limit is never traded, so the target stays open.
    expect(result.targets[0]).toMatchObject({
      shares: { SPY: '2500000' },
      outcome: 'OPEN',
      settledOn: null,
    });
    expect(result.trades).toEqual([]);
  });

  it('still reduces a holding requested while its limit rounded to 0.00 (C489R-06)', () => {
    const data = dataset({
      AGG: [
        flat('0.01'),
        { o: '0.01', h: '0.011', l: '0.009', c: '0.01' }, // AGG buy fills
        flat('0.004'), // the second target is issued at a 0.004 close
        flat('0.05'), // the exit is unpriced today (0.00 limit)
        { o: '0.05', h: '0.06', l: '0.04', c: '0.05' }, // the exit fills
        flat('0.05'),
      ],
      GLD: [flat('1'), flat('1'), flat('1'), flat('1'), flat('1'), flat('1')],
    });
    const result = runEngine(
      options(data, scripted({ 0: { AGG: '0.9' }, 2: { AGG: '0.001', GLD: '0.5' } }), {
        policy: policy({ feePerOrderUsd: '0', slippageBps: '0' }),
        initialCash: d('10.00'),
        limitBandBps: d('0'),
        riskGate: false,
        fitToPolicy: false,
      }),
    );
    // 900 AGG bought at 0.01. The second target is issued at a 0.004 close: AGG is
    // sized at the close (4.60 x 0.001 / 0.004 = 1 share), not kept at 900.
    expect(result.targets[1]).toMatchObject({ shares: { AGG: '1', GLD: '2' } });
    const aggTrades = result.trades.filter((trade) => trade.symbol === 'AGG');
    expect(aggTrades.map((trade) => [trade.side, trade.quantity])).toEqual([
      ['BUY', '900'],
      ['SELL', '899'],
    ]);
    // The exit waits for a usable limit: it is not attempted at 0.00 the day after the dip.
    expect(aggTrades[1]?.date).toBe(data.calendar[4]);
  });

  it('keeps a holding whose weight is unchanged while its limit rounds to 0.00 (E2AR-01)', () => {
    const data = dataset({
      AGG: [
        flat('0.01'),
        { o: '0.01', h: '0.011', l: '0.009', c: '0.01' }, // AGG buy fills
        flat('0.004'), // the same weight is re-issued at a 0.004 close
        flat('0.05'),
        { o: '0.05', h: '0.06', l: '0.04', c: '0.05' },
        flat('0.05'),
      ],
    });
    const result = runEngine(
      options(data, scripted({ 0: { AGG: '0.9' }, 2: { AGG: '0.78' } }), {
        policy: policy({ feePerOrderUsd: '0', slippageBps: '0' }),
        initialCash: d('10.00'),
        limitBandBps: d('0'),
        riskGate: false,
        fitToPolicy: false,
      }),
    );
    // 4.60 x 0.78 / 0.004 = 897 shares, close to the 900 held: sizing at 0.01 would
    // have asked for 358 and sold 542 once the price recovered.
    expect(result.targets[1]).toMatchObject({ shares: { AGG: '897' } });
    const aggTrades = result.trades.filter((trade) => trade.symbol === 'AGG');
    expect(aggTrades.map((trade) => [trade.side, trade.quantity])).toEqual([
      ['BUY', '900'],
      ['SELL', '3'],
    ]);
  });

  it('refuses invalid ranges, cash and band', () => {
    const data = dataset({ SPY: [flat('100'), flat('100')] });
    const strategy = holdStrategy('SPY');
    expect(() => runEngine(options(data, strategy, { fromIndex: 1, toIndex: 0 }))).toThrow(
      expect.objectContaining({ category: 'range' }) as Error,
    );
    expect(() => runEngine(options(data, strategy, { toIndex: 2 }))).toThrow(
      expect.objectContaining({ category: 'range' }) as Error,
    );
    expect(() => runEngine(options(data, strategy, { initialCash: d('10.001') }))).toThrow(
      expect.objectContaining({ category: 'cash' }) as Error,
    );
    expect(() => runEngine(options(data, strategy, { limitBandBps: d('-1') }))).toThrow(
      expect.objectContaining({ category: 'band' }) as Error,
    );
  });

  it('refuses a strategy that returns invalid targets or throws', () => {
    const data = dataset({ SPY: [flat('100'), flat('100')] });
    expect(() => runEngine(options(data, scripted({ 0: { SPY: '2' } })))).toThrow(
      expect.objectContaining({ category: 'strategy' }) as Error,
    );
    const throwing: Strategy = {
      id: 'X',
      version: '1',
      parameters: {},
      decide: () => {
        throw new Error('boom');
      },
    };
    expect(() => runEngine(options(data, throwing))).toThrow(
      expect.objectContaining({ category: 'strategy' }) as Error,
    );
  });
});

describe('metrics (known answers computed independently)', () => {
  it('computes returns, CAGR, volatility, Sharpe and drawdown exactly', () => {
    const marks = ['100.00', '110.00', '99.00', '121.00'].map((equity, index) => ({
      date: `2020-01-0${String(index + 6)}`,
      cash: equity,
      positionsValue: '0.00',
      equity,
    }));
    const metrics = computeMetrics(marks, []);
    expect(metrics).toEqual({
      startEquity: '100.00',
      endEquity: '121.00',
      days: '4',
      totalReturn: '0.210000',
      annualizedReturn: '8994376.403477',
      annualizedVolatility: '2.582276',
      sharpe: '7.228766',
      maxDrawdown: '0.100000',
      maxDrawdownPeakDate: '2020-01-07',
      maxDrawdownTroughDate: '2020-01-08',
      trades: '0',
      turnover: '0.000000',
      totalFees: '0.00',
      totalSlippage: '0.00',
      averageExposure: '0.000000',
    });
  });

  it('reports no volatility or Sharpe for a flat or too-short series', () => {
    const flatMarks = ['100.00', '100.00', '100.00'].map((equity, index) => ({
      date: `2020-01-0${String(index + 6)}`,
      cash: equity,
      positionsValue: '0.00',
      equity,
    }));
    const metrics = computeMetrics(flatMarks, []);
    expect(metrics.annualizedVolatility).toBe('0.000000');
    expect(metrics.sharpe).toBeNull();
    expect(metrics.annualizedReturn).toBe('0.000000');
    expect(computeMetrics(flatMarks.slice(0, 1), []).annualizedReturn).toBeNull();
  });

  it('reports n/a instead of failing when short-run CAGR exceeds decimal bounds', () => {
    for (const end of ['150.00', '66.00']) {
      const marks = ['100.00', end].map((equity, index) => ({
        date: `2020-01-0${String(index + 6)}`,
        cash: equity,
        positionsValue: '0.00',
        equity,
      }));
      expect(computeMetrics(marks, []).annualizedReturn).toBeNull();
    }
  });
});
