# AI trader: proposed scope

**Status: direction and Stage 1 approved by the owner on 2026-12-16. Stages 2 to 5 are not authorized. Nothing is built.** Values marked _placeholder_ are suggestions for the owner to confirm or change.

## Goal

Start with a fixed amount of paper money. Let an AI study the market, choose which US stocks and ETFs to trade and when, and explain every choice before it acts. Score the results objectively, feed the scores back to it, and find out whether it beats simply holding SPY.

Profit is the goal, not a promise. A clear "this does not work" is also a useful result.

## Decisions needed

| #   | Decision                                    | Suggested                                                                            |
| --- | ------------------------------------------- | ------------------------------------------------------------------------------------ |
| 1   | Starting paper funds for the AI             | $100,000 (_placeholder_)                                                             |
| 2   | Monthly AI spending limit, real money       | $25, and at most $1 per day (_placeholder_)                                          |
| 3   | Reinvest profits                            | Yes                                                                                  |
| 4   | Account                                     | A separate Alpaca paper account for the AI; the SPY strategy keeps its own           |
| 5   | Largest single position                     | 10% of the account                                                                   |
| 6   | Replace the fixed symbol list with a screen | Yes, using the rules under "Which stocks"                                            |
| 7   | AI provider and model                       | Decide at Stage 3; only an OpenAI connection test exists, and it is not yet accepted |
| 8   | News and earnings data source               | Decide at Stage 3, after checking cost, licensing and history                        |
| 9   | Roadmap order                               | M07, then multi-stock trading, then M03, then M09                                    |

The $25 limit covers AI usage only. Any paid data subscription is extra and needs its own approval.

## Rules that do not change

- Paper trading only. No real money or live endpoints.
- Long-only and cash-only: no margin, short sales, options, crypto, or leveraged or inverse ETFs.
- Whole shares and LIMIT/DAY orders only.
- The AI proposes; it never authorizes. Every order passes the M04 risk rules and M06 authorization. The AI cannot change limits, arm risk, clear the kill switch or resume trading.
- AI output, news and filings are untrusted. Text in a news story must never act as an instruction.
- If the AI is unavailable, over budget or returns something invalid, it places no new trade. Exits already recorded still run.

Documented M04 limits stay in force: 5% cash reserve, 10 positions, no buys after a 2% daily loss, and a kill switch at 15% below the peak. A position cap raised for the SPY strategy must not apply to the AI account.

## Which stocks

Each day, ordinary code selects the stocks the AI may consider. Suggested filter, all _placeholder_:

- active, tradeable US-listed common stocks and ordinary ETFs;
- price of at least $5;
- average traded value of at least $20 million a day;
- at least 250 trading days of history;
- at most 50 names a day.

The list, the filter version and the reason each name qualified are recorded. A held stock that drops off the list can still be sold, but not bought. Today's risk rules refuse both, so this needs a deliberate M04 change.

The app's IEX feed covers only part of US trading volume. Volume filters need either a fuller feed or thresholds validated for IEX.

## What the AI records before each trade

1. Symbol, direction and proposed size.
2. The reason, in plain language, with references to the evidence it was given.
3. The strongest case against the trade.
4. A prediction: expected return against SPY, a date, and a probability.
5. What would prove it wrong, as an exit price and an exit date that code can check.

The record is stored before the order and cannot be edited. Proposals with missing fields or invented evidence are refused. "No trade" is always a valid answer.

When a prediction comes due, the AI writes a short review of what happened and why. Reviews are labeled as hypotheses, because a believable explanation is not proof.

## Reward and penalty

Code computes the score; the AI never grades itself.

| Measure                                        | Effect                                    |
| ---------------------------------------------- | ----------------------------------------- |
| Return after costs, compared with SPY          | Main reward or penalty                    |
| Depth of losses from the peak                  | Extra penalty                             |
| Stated confidence compared with actual results | Rewards honesty, penalizes overconfidence |
| Broken or refused proposals                    | Penalty                                   |

The exact formula is fixed and versioned before Stage 3 starts. Changing it starts a new trial.

Scores are used in two ways:

- **Memory.** Before new decisions, the AI sees its scored history, including losses and retired ideas. This does not retrain the model.
- **Funding.** In Stage 5, approaches that score well receive more paper money and poor ones receive less, within limits the owner sets.

## Stages

Each stage needs its own owner authorization, tests and review.

### Stage 1: scorekeeping and view-only dashboard (M07)

Daily account value, profit or loss, worst drop, costs, and the same money held in SPY from the same date. Also a record of every idea tried, and a local view-only dashboard. Each later stage adds its own pages, such as agent activity and AI spending in Stage 3.

**Done when** results can be reproduced from stored records and match the paper account.

### Stage 2: multi-stock data and trading

Daily screen, multi-symbol data, cycles, sizing and reconciliation. Handles splits, symbol changes, halts and delistings. Proven first with a simple rule-based strategy and no AI.

**Done when** several stocks can be traded, reconciled and stopped safely, and unexplained holdings still halt trading.

### Stage 3: AI picks, scored but not traded (M03)

Read-only AI research, stored decisions, reviews, memory and a durable spending limit. No orders.

**Passes when** (_placeholder_) it has at least 60 scored predictions over at least 8 weeks, beats SPY after estimated costs, has confidence that is better than guessing, and never exceeds its budget. The owner then decides on Stage 4. These numbers are a minimum for continuing, not proof of skill.

### Stage 4: AI trades paper funds

The AI account starts with the approved funds and may trade once a day. Strategy, prompt, model and scoring stay fixed during a trial.

**Judged after** (_placeholder_) 6 months, against SPY and the rule-based strategy from Stage 2.

### Stage 5: competing strategies (M09)

Several approaches with separate books and score-based funding.

## Keeping the results honest

- **Forward results count most.** An AI model may already know how past markets turned out, so backtests of its ideas are for finding faults, not for proving skill.
- **Every attempt counts.** Failed and abandoned ideas stay in the record, because testing many ideas produces lucky winners.
- **No mid-trial changes.** A new model, prompt, filter or score starts a new trial.
- **Paper fills are optimistic.** Estimated trading costs are always deducted.

## Main risks

| Risk                                          | Response                                                                           |
| --------------------------------------------- | ---------------------------------------------------------------------------------- |
| The AI loses money or trails SPY              | Stage 3 finds this out before paper funds are used                                 |
| Prices fall sharply between daily cycles      | Small positions; exits are checked once a day, so losses can exceed the exit       |
| Several holdings fall together                | Add a sector limit in Stage 2                                                      |
| AI costs run up                               | Cost is reserved before each call; calls stop at the daily or monthly limit        |
| A $25 budget is too small for useful research | Measure cost per decision early in Stage 3; lower the stock count or ask the owner |

## Before Stage 1

- Review and merge the M06 fixes in `5d79a72`, so scoring starts from stable trading rules.
- Reconcile them with the separate work on `test/m06-entrypoint-coverage`, which changes some of the same files.

## Not included

Real-money trading, intraday trading, model training, dashboard controls or remote access, unattended server deployment, and the paused storage work.

## Owner decision

On 2026-12-16 the owner approved the overall direction, including the roadmap order, and authorized Stage 1 only. The owner then added the view-only dashboard to Stage 1. See the [Stage 1 plan](../milestones/M07-SCOREKEEPING.md).

The owner did not change the suggested values, but has not confirmed them one by one. Decisions 1 to 8 must be confirmed before the stage that depends on them.

This does not authorize Stages 2 to 5.
