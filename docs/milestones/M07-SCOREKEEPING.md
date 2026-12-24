# Milestone 07: scorekeeping and dashboard (AI trader Stage 1)

**Status: SCOPE AUTHORIZED BY THE OWNER 2026-12-16. On 2026-12-17 the owner directed work on Part 1A to start on `feature/m07-scorekeeping`. Part 1A was independently reviewed at `e27f60e` and re-reviewed at `538cbb5`, with no blocking findings either time, and the findings of both are fixed. M07 Amendment 01 was signed by the owner on 2026-12-21. Part 1A was accepted by the owner on 2026-12-24 at `0dae510` and merged into `main`. Part 1B is not started.** See [ADR 0021](../architecture/decisions/0021-scorekeeping.md).

Authorized under [AI trader: proposed scope](../proposals/AI-TRADER-SCOPE.md), Stage 1 only. Later on 2026-12-16 the owner added a view-only dashboard to Stage 1.

It is built in two parts, each tested and reviewed: **1A scorekeeping**, then **1B dashboard**, so the dashboard shows numbers that have already been checked.

## Question it answers

Is the paper account making money, and is it doing better than putting the same amount into SPY on the same day and leaving it there?

It places no orders, changes no limits and uses no AI. A failure in either part must not affect trading.

## Part 1A as built

Differences from the plan below:

- The trading and risk databases are copied as plain files instead of being read through the M06 export, so recording can never make a trade cycle fail. Confirmed by M07 Amendment 01, signed 2026-12-21 (selections S-STAGE1, C-COPY, N-READS, V-CLOSE, F-INCLUDE; review finding M07R-10).
- Risk refusal reasons come from the copied cycle records. Individual M04 decision records are not copied. Amendment 01 C2 covers this in substance.
- `last_equity` must be within $1 plus 0.1% of the shares' value of cash plus shares at the session's close, and no closer to the value at the previous session's close (M07R-01). The second rule applies only when the two closes' expected values differ by more than that tolerance. On a quieter day the two cannot be told apart, so a value that has not updated yet is accepted, and it is then off by less than the tolerance (M07RR-01, M07RR-07).
- A value recorded while an order is unsettled is marked unchecked and is not confirmed later. While the latest counted value is unchecked the report gives no verdict (`UNCHECKED`). Run `trade:status` first to settle orders (M07R-02). If the trial has ended, the report says that value can never be checked (M07RR-02).
- The settings must match what the trade cycle itself last used: the strategy in the latest completed cycle, and the budget and sizing limits in its target. Otherwise recording refuses with `settings-mismatch`, and still copies that day's trading history (M07R-03, M07RR-05). The price-limit band and the risk settings fingerprint are not in the cycle's target, so they are compared only with this process's settings.
- Account checks use the measurement store's full copy of the trading history, so M06 retention pruning cannot break a trial (M07R-04).
- A weekday without a SPY bar is accepted only if it is an NYSE holiday (`src/core/measurement/calendar.ts`); otherwise recording refuses with `session-unclear` so it can be retried later (M07R-05).
- Stored records are validated before they are saved and when read back, and the store confirms its journal and sync settings (M07R-07, M07RR-06).
- The measurement database and report folder must be outside the repository; leftover temporary copies are removed and ignored by git; the database must differ from the others by real path (M07R-08, M07R-09). The repository check uses Windows path comparison and real paths, and also covers the main checkout when run from a git worktree (M07RR-03).
- The report also lists profit or loss for each sale.
- Known behaviour of the M06 fix `3b3a4a6` on this branch (Amendment 01, F-INCLUDE): while the kill switch is latched with an open buy, a sell can still be computed toward the target that was not adopted. The M04 rule limits it to shares held, and it lasts only until re-arming.

Reviews (reports in `%TEMP%\td-m07-evidence\`):

- `review-p1a-e27f60e.md`: no blocking findings, 12 findings (M07R-01..12). Fixed in `538cbb5`; M07R-10 settled by Amendment 01. Gate 911 passed / 100 skipped.
- `review-p1a-538cbb5.md`: all 12 resolved, no blocking findings, one minor and six nits (M07RR-01..07), all fixed in `317635f`. Gate at `317635f`: `npm run check` passed on 2026-12-24, 918 passed / 100 skipped (`gate-m07-317635f.log`). Earlier runs on 2026-12-21 timed out in two unrelated tests (`monitor-storage`, `trading-targets`) while other programs held the CPU at about 70%. Ten deliberate breaks of the new checks all caught (`defect-probes-m07-rereview-fixes.log`).

Acceptance does not cover the real-account checks. Still to confirm with the real paper account: the four items under "To verify while building", and the owner's five-day comparison. Nothing has been run against the real account.

# Part 1A: scorekeeping

## Commands

| Command          | What it does                                                                                   |
| ---------------- | ---------------------------------------------------------------------------------------------- |
| `measure:start`  | Owner-confirmed. Starts a named trial and fixes its starting value, date and settings.         |
| `measure:record` | Saves one daily record. Safe to repeat: a second run for the same day adds nothing.            |
| `measure:report` | Writes a readable report and a JSON file to a folder the owner chooses outside the repository. |
| `measure:idea`   | Adds an idea, or a later result for one, to the permanent list of everything tried.            |

## Daily record

Run once per trading day while the market is open, after the trade cycle.

- **Activity copy**: each cycle's outcome, orders, fills, risk decisions with refusal reasons, and whether trading is stopped, risk is armed or the kill switch has tripped. This part also works when the market is closed. It refuses while a trade cycle is running.

- **Account value** for the previous session, from Alpaca's `last_equity`. Live equity keeps moving after the close, so it is not used as the closing value.
- **Session date**, from the latest completed SPY daily bar. No account value is saved when the market is closed or the date is unclear.
- **Current cash and positions**, used for checks.
- **Settings identity**: strategy, parameters, budget and risk configuration hash.

A missed day stays visible as a gap. It is never estimated. Overall return is still correct across a gap, but a worst drop inside it could be missed, and the report says so.

## Checks before a result counts

- **Unexplained cash.** Cash changes between records must match the app's recorded fills to within $1. A deposit, withdrawal, account reset or manual trade marks the trial `BROKEN` from that date.
- **Changed settings.** A change to the strategy, budget or risk limits ends the trial. A new one must be started.
- **Failed read.** Invalid or missing provider data saves nothing and exits with an error.

## Report

- Profit or loss in dollars and percent.
- The same starting amount in SPY, with dividends, and the difference.
- SPY held only up to the strategy's position cap, so lower risk is not mistaken for skill.
- Worst drop from a peak, for the account and for SPY.
- Number of trades, average share invested, and estimated trading cost: fill price against the reference price when the order was sized.
- Gaps, broken checks and settings.
- **A plain verdict:** ahead, behind, or too early to say. It stays "too early to say" for the first 60 sessions, and annualized figures are hidden until then.

Calculations reuse the M05 exact-decimal metrics, so backtest and paper figures are comparable.

## Ideas list

Each entry has an id, the idea, a prediction written before testing, its test settings and result hash, and a status. Entries are append-only. It starts with the two versions already tested, the 200-day and 100-day SPY trend rules, and notes that the backtest holdout has been used once.

## Scorekeeping design

- A pure scoring module in `core`, commands in `app`, and a separate SQLite store in `infrastructure`, using the same durable settings as the M06 store.
- New setting `MEASUREMENT_DB_PATH`, outside the repository and distinct from the other databases.
- Uses only the existing account, positions, clock and bars reads. No new provider endpoint or dependency.
- Reads M06 fills from plain-file copies of the trading and risk databases (see "Part 1A as built"); the plan said through the M06 export. It changes no trading or risk record.
- Logs contain categories and counts, not account values.

# Part 1B: view-only dashboard

Built from the owner-approved Command Center (`feature/m02-5d-operational-experience`, `a770390`), which was never merged. It already has a React front end and a local server that accepts only read requests from this computer.

## Pages

| Page                           | Shows                                                                                      |
| ------------------------------ | ------------------------------------------------------------------------------------------ |
| Overview                       | Profit or loss against SPY, the verdict, the last cycle, and anything that needs attention |
| Performance                    | Account and SPY over time, worst drops, costs, gaps and broken checks                      |
| Trading cycles                 | Each day's result, signal and target, or why it refused                                    |
| Trade journal                  | Each order, its risk decision, its fill and the reason for it                              |
| Risk                           | Armed, stopped and kill switch status, current limits, and refusal reasons                 |
| Ideas                          | Everything tried, with predictions and results                                             |
| Portfolio, Market, Diagnostics | The existing pages, using real data                                                        |

The AI Agents, Strategy Arena, Learning Center, Achievements and other demonstration pages are removed from the menu. They return only when a later authorized stage gives them real data. There is no demonstration mode, so made-up results can never appear beside real ones.

## Rules

- **View only.** No stop, resume, arm, trade or settings controls. The owner's typed commands remain the only way to do those.
- **This computer only.** It listens on `127.0.0.1`, with the existing origin and host checks. Wider access needs a login, encryption and separate approval.
- **It never opens the trading databases.** The trading stores do not wait for locks, so even a reader could make a trade cycle fail. The dashboard reads only the copy made by `measure:record`.
- **Every page says how old its data is.** Trading and risk status is correct as of the last record, not live, and is marked stale after one missed trading day.
- **Missing data is shown as missing**, never as zero.
- **No secrets.** Credentials, file paths and raw provider errors never reach the browser.
- Text from stored records is always shown as plain text.

## Work involved

- Bring the branch up to date. A trial merge with `main` conflicts in six files: `README.md`, `package.json`, `package-lock.json`, `src/main.ts`, `src/app/composition-root.ts` and `src/infrastructure/alpaca/readers.ts`. The trading code's version wins wherever safety rules differ.
- New packages, already used on that branch: React, React DOM, React Router, Lucide icons and Vite, plus their test tools. These need a security check before merging.
- Add read-only routes for the new pages to the existing server, with strict response checks.
- One command to start the dashboard.

## To verify while building

1. That `last_equity` changes to the previous session's close by the time the command runs. M04 also left this unconfirmed. If it does not, recording refuses and the plan returns to the owner.
2. Whether Alpaca paper accounts credit dividends. If not, the report must also show SPY without dividends, or the comparison is unfair to the strategy.
3. How far IEX closing prices differ from official SPY closes. The `last_equity` check allows 0.1% of the shares' value; if real differences are larger, recording refuses and the tolerance returns to the owner.
4. Whether Alpaca paper charges regulatory fees on sales (SEC fee, FINRA TAF). Cash may drift by at most $1 per record, so a fee above that on a sale would break a trial (M07R-11).

## Done when

- The same stored records always produce the same report.
- A hand-calculated example matches to the cent.
- Tests cover gaps, repeated runs, deposits, changed settings, splits in the benchmark, bad provider data and a database failure, without network access.
- Deliberately broken versions of each check are caught by a test.
- `npm run check` passes, and an independent review is complete.
- The dashboard matches the report to the cent, and tests show that its server refuses every non-read request and every request from another site.
- A trade cycle completes normally while the dashboard is open and refreshing.
- The dashboard has been checked in a real browser for empty, stale, broken-trial and normal data.
- The owner has compared recorded values with the Alpaca dashboard for five trading days.

## Before implementation starts

1. Review and merge the M06 fixes. Done 2026-12-17: accepted by the owner and merged into `main` at `a221696`.
2. Branch `feature/m07-scorekeeping` from the updated `main` for Part 1A.
3. Start Part 1B, on its own branch, after Part 1A is reviewed.

## Owner choices

| Choice                    | Suggested                                                 |
| ------------------------- | --------------------------------------------------------- |
| Sessions before a verdict | 60                                                        |
| First trial               | The current SPY trend strategy, after the M06 fixes merge |
| Who runs `measure:record` | The owner by hand at first; scheduling decided later      |
