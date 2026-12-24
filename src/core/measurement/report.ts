import { Decimal } from '../money/decimal.js';
import { minimumSessions, type Score, type Series } from './scoring.js';

/** Readable report, rendered only from the score. */

const percent = (value: string | null) =>
  value === null
    ? 'n/a'
    : `${Decimal.parse(value).multiply(Decimal.parse('100')).rescale(2, 'HALF_EVEN').toString()}%`;
const dollars = (value: string | null) =>
  value === null ? 'n/a' : value.startsWith('-') ? `-$${value.slice(1)}` : `$${value}`;

function verdictText(score: Score): string {
  switch (score.verdict) {
    case 'AHEAD':
      return 'Ahead of SPY. This is not proof of skill: luck can last longer than one trial.';
    case 'BEHIND':
      return 'Not ahead of SPY. Holding SPY did as well or better.';
    case 'DEPENDS_ON_DIVIDENDS':
      return 'Too close to call: ahead of the SPY price, but not once SPY dividends are counted.';
    case 'TOO_EARLY':
      return `Too early to say: ${score.sessions} of ${String(minimumSessions)} sessions.`;
    case 'UNCHECKED':
      return score.status === 'ENDED'
        ? 'No verdict: the trial ended, and its last counted value was saved while an order was unsettled, so it can never be checked.'
        : 'No verdict yet: the latest value was saved while an order was unsettled. Run trade:status, then record again on the next session.';
    case 'NOT_VALID':
      return 'No verdict: the account changed in a way this app did not cause.';
  }
}

const reasons: Readonly<Record<string, string>> = {
  UNEXPLAINED_CASH:
    'cash changed without a recorded trade (deposit, withdrawal, reset or dividend)',
  UNEXPLAINED_POSITION: 'the holdings do not match the recorded trades',
  MISDATED: 'a value was saved against the wrong session',
  SETTINGS_CHANGED: 'the strategy, budget or risk settings changed',
};

const row = (name: string, value: Series) =>
  `| ${name} | ${dollars(value.endValue)} | ${dollars(value.profit)} | ${percent(value.totalReturn)} | ${percent(value.maxDrawdown)} |`;

export function renderScore(score: Score): string {
  const { settings } = score;
  return [
    `# Paper trial: ${score.trial}`,
    '',
    `**${verdictText(score)}**`,
    '',
    ...(score.stopped
      ? [
          `**${score.status}** from ${score.stopped.session}: ${score.stopped.reason
            .split(', ')
            .map((reason) => reasons[reason] ?? reason)
            .join('; ')}. Results below stop before that session.`,
          '',
        ]
      : []),
    `From the close of ${score.startSession} to the close of ${score.lastSession}, starting with ${dollars(score.startValue)}.`,
    '',
    '| | End value | Profit or loss | Return | Worst drop |',
    '| --- | --- | --- | --- | --- |',
    row('This account', score.account),
    row('All in SPY, with dividends', score.spy),
    row('All in SPY, without dividends', score.spyWithoutDividends),
    row('SPY up to the position cap', score.spyAtPositionCap),
    '',
    `Difference from SPY with dividends: ${dollars(score.difference)}.`,
    ...(score.account.annualizedReturn === null
      ? []
      : [`Annualized account return: ${percent(score.account.annualizedReturn)}.`]),
    `Average share invested: ${percent(score.averageInvested)}.`,
    '',
    '## Trades',
    '',
    ...(score.trades.length === 0
      ? ['None.']
      : [
          '| Date | Trade | Price | Profit or loss | Cost against sizing price |',
          '| --- | --- | --- | --- | --- |',
          ...score.trades.map(
            (trade) =>
              `| ${trade.date} | ${trade.side} ${trade.quantity} ${trade.symbol} | $${trade.price} | ${trade.side === 'BUY' ? '' : dollars(trade.profit)} | ${dollars(trade.cost)} |`,
          ),
        ]),
    '',
    `- Profit or loss on shares sold: ${dollars(score.realizedProfit)}`,
    `- Profit or loss on shares still held: ${dollars(score.unrealizedProfit)}`,
    `- Estimated trading cost: ${dollars(score.tradingCost)}${score.tradesWithoutReference === '0' ? '' : `, leaving out ${score.tradesWithoutReference} trades with no sizing price`}`,
    '',
    '## Data quality',
    '',
    `- Missing sessions: ${score.missingSessions.length === 0 ? 'none' : `${score.missingSessions.join(', ')}. The overall return is still right, but a worse drop inside a gap would not show.`}`,
    `- Sessions saved before an order was settled, so not fully checked: ${score.uncheckedSessions.length === 0 ? 'none' : score.uncheckedSessions.join(', ')}`,
    `- Orders still unsettled: ${score.unsettledOrders}`,
    '- SPY prices come from the IEX feed and can differ slightly from official closes.',
    '- Paper fills are optimistic. Real trading would usually cost more.',
    '',
    '## Settings',
    '',
    `- Strategy: ${settings.strategyId} v${settings.strategyVersion} ${Object.entries(
      settings.parameters,
    )
      .map(([key, value]) => `${key}=${value}`)
      .join(' ')}`,
    `- Budget ${dollars(settings.budgetUsd)}, position cap ${settings.maxPositionPct}%, cash reserve ${settings.cashReservePct}%, limit band ${settings.limitBandBps} bps`,
    `- Risk settings: ${settings.riskConfigHash}`,
    '',
  ].join('\n');
}
