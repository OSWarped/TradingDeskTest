# Milestone 06 — autonomous paper trading

**Status: OWNER-ACCEPTED 2026-12-15 AT `9349ec1`, WITH KNOWN MINOR ITEMS. Merged to `main`. SCHED amended to `E2` on 2026-12-15.**

## Authorized scope

The owner authorized M06 on 2026-12-15 from `d3f7212` on `feature/m06-paper-trading`. It runs S-TREND on SPY with SMA100 through the recorded M04 risk decision, a separate deterministic execution authorization, a durable execution request and an idempotent Alpaca paper LIMIT/DAY order. It runs once per trading day, at least 15 minutes after the open and 60 minutes before the close.

The strategy sizes against at most $100,000. The owner may set the live M04 maximum position to 60%; no agent reads or edits `.env`. The allow-list and every other M04 rule remain unchanged. Latest IEX trade is the reference and the limit band is 50 bps. Unfilled DAY orders expire and the next cycle resizes from reconciled holdings.

## Safety and restart behavior

- The only order origin is `https://paper-api.alpaca.markets`; a `PK` paper key prefix is required.
- A proposal is never authorization. The authorizer verifies the persisted decision, canonical proposal, policy identity, attribution, freshness, stop state and uniqueness.
- Requests persist before POST. POST is never retried. Uncertain submissions resolve by deterministic client order id.
- Every cycle reconciles first and fails closed on foreign orders or unexplained SPY positions.
- `trade:stop` and `trade:resume` are owner-confirmed durable controls. M04 kill-switch behavior is unchanged.
- The execution store is rollback-journal/FULL, bounded to 64 MiB, configured for 3,650-day retention, and unrelated to the paused WAL work.
- Logs and command summaries contain fixed categories and counts, not account values, prices, quantities, paths, credentials or provider messages.

## Commands

The owner supplies configuration through the process environment. The commands do not open `.env` files.

```text
npm.cmd run trade:cycle
npm.cmd run trade:stop -- --actor <owner> --reason <text> --confirm
npm.cmd run trade:resume -- --actor <owner> --reason <text> --confirm
npm.cmd run trade:status
npm.cmd run trade:export -- --out <directory>
```

M06 records cycle, request, submission and fill evidence for M07. It computes no performance claims. Backtests remain historical hypotheses; M06 alone is not evidence of profitability.

**Backtest caveats.** SMA100 was chosen after the owner saw the M05 development results (2018-11 to 2024-11), where it beat SMA200. The 24-month holdout (2024-12 to 2026-11) has been used once, for this configuration, and cannot validate further tuning. Paper trading is therefore the out-of-sample evidence for this strategy, and its results should be read with that selection in mind.

## Verification

Tests use fake transports, injected times and temporary SQLite databases. They make no network calls and require no credentials or real account. Final gate results, defect-variant probes, optional V1 evidence and independent-review disposition must be added truthfully before owner acceptance.

The owner-observed V1 cycle completed on 2026-12-15 with no order required by the current signal; status reconciliation and canonical export succeeded. The first independent review returned `REMEDIATION_REQUIRED`. Remediation adds a durable same-session guard, pending-order-aware sizing, fresh post-reconcile snapshots, strict durable-request validation, bounded order I/O, full provider-status handling, position-aware status, terminal-order retirement, and expanded deterministic tests. The remediation quality gate passes 764 active tests across 50 files, with 100 existing opt-in tests skipped; all five isolated mutation probes are detected.

**Second remediation (2026-12-15; dates in this record are America/Chicago).** An independent review of that remediation returned `REMEDIATION_REQUIRED` with findings M06RR-01 to -07. The follow-up:

- **Evaluation time (M06RR-01, High).** The M04 risk service evaluated at the cycle's first clock read while its inputs came from the later post-reconcile snapshot, so any cycle where more than 2 s separated the reads was refused `INPUT_INVALID` and could never place an order. The cycle now sets the evaluation instant from the fresh snapshot clock before any proposal is evaluated. A test with the real M04 service and a 3 s gap now submits; it fails without the fix.
- **Order discovery (M06RR-02).** Listing accepts any bounded printable symbol (options, crypto) and a null submission time for foreign orders, so they are classified as `FOREIGN_ORDER` and `trade:stop` can still cancel this system's orders. Orders with the `td6-` prefix are still validated strictly, and a full page of 500 open orders fails closed instead of being truncated.
- **Tests (M06RR-03).** New or replaced tests cover a definite 404 versus any other lookup failure, the response byte cap and request deadline (the earlier tests passed without them), submission failure, reconcile ordering, a stop set during reconciliation, incomplete own orders, the B1 budget, short positions, the same-session store query, the journal and sync settings, one request per decision, append-only cycles, resume without confirmation, and non-SUBMITTING submission.
- **Owner controls (M06RR-04).** `trade:stop`, `trade:resume` and `trade:export` no longer require the brokerage reader; only `trade:status` reads positions. They still need the paper credentials, so `trade:control` refuses to start (before setting the stop flag) when no provider is configured as `ALPACA`.
- **Documentation (M06RR-05).** The backtest caveats above.
- **Probe script (M06RR-06).** The broken-variant probe script was moved out of the repository into the evidence folder (`td-m06-evidence\probes`), and the `eslint.config.js` change that ignored it was reverted.

The second-remediation gate passed with 791 tests passed and 100 existing opt-in tests skipped.

**Independent reverification of the second remediation (2026-12-15).** It returned `M06R2_VERIFIED_WITH_NON_BLOCKING_FINDINGS`: M06RR-01 to -06 are closed, the gate passed with 791 passed / 100 skipped, and every §4.2 broken variant is still detected. End to end with the real M04 service, cycles with 3 s and 20 s between the clock reads each submitted one order. Report: `C:\Users\blake\AppData\Local\Temp\td-m06-evidence\remediation2-review\M06-REMEDIATION2-INDEPENDENT-REVIEW.md`.

**Follow-up for M06R2-02 (2026-12-15), committed with the remediation as `9349ec1`.** Listing now also accepts foreign orders with an empty symbol or side (as multi-leg option orders can report), a client id containing spaces, or no filled quantity, so `trade:stop` can still cancel this system's orders while they are open. Orders with the `td6-` prefix remain strictly validated, including the filled quantity. Gate: 791 passed / 100 skipped (existing tests were extended; no test cases were added).

**Known minor items (not fixed):**

- **M06R2-01.** Addressed by the entry-point test follow-up below, except that the two entry files themselves are still imported by no test (A0R-01, partly closed).
- **M06R2-03.** The latest trade and the clock are read in parallel. If the trade's timestamp is more than 2 s ahead of the clock, M04 refuses the proposal (`INPUT_INVALID`) and that day's cycle places no order. This fails closed.
- **M06R2-04.**
  - The 30 s authorization freshness check measures an age of 0, because authorization runs at the same snapshot instant as the decision.
  - Arming risk uses local wall time while evaluation uses the provider clock.
  - A `td6-` order missing from the store is not cross-checked.
- **M06RR-07 items unchanged.**
  - A fill landing between the reconcile reads gives a transient `RECONCILE_MISMATCH`.
  - Provider read failures are recorded as `SUBMISSION_UNCERTAIN`.
  - Provider reads happen before the preflight checks.
  - Buy affordability uses account-wide cash.

**Independent review of the M06R2-02 follow-up (2026-12-15).** It returned `M06R2F_VERIFIED_WITH_NON_BLOCKING_FINDINGS` on `9349ec1`: exactly the claimed five files changed, the gate passed with 791 passed / 100 skipped, and all eight mutations of the follow-up were caught. Its three Info findings: a manually created order with a malformed `td6-` id makes `trade:stop` cancel nothing and exit 1 (the stop flag is still set; this predates the follow-up), and two record and commit-message wording points corrected here. The `9349ec1` commit message cites the second reverification without noting that it preceded the M06R2-02 follow-up; this record is the accurate account. Report: `C:\Users\blake\AppData\Local\Temp\td-m06-evidence\remediation3-review\M06R2-02-FOLLOWUP-REVIEW.md`.

## Owner acceptance

On 2026-12-15 the owner accepted M06 at `9349ec1`, with the known minor items above (M06R2-01, -03, -04, the M06R2F Info findings, and the unchanged M06RR-07 items) accepted as limitations. The acceptance makes no claim that the strategy is profitable; backtests remain hypotheses, and paper trading is the out-of-sample evidence. At the owner's request M06 was later merged to `main`. Live trading remains out of scope.

## Entry-point test follow-up (M06R2-01)

On 2026-12-16, at the owner's request, the wiring in `src/trade-cycle.ts` and `src/trade-control.ts` moved into injectable application functions so it can be tested without a network: `runTradeCycleCommand` and `mapOpenOrders` in `src/app/trade-cycle-command.ts`, and `runTradeControlCommand` and `brokeragePositions` in `src/app/trading-control-command.ts`. The entry points now only load configuration, open the stores, compose the real providers and set the exit code. On every success path the provider calls, their order and grouping, the guards, the exit codes and the output are unchanged. Error paths changed slightly: `trade:cycle` now closes its stores when construction or provider disposal fails, and `trade:control` closes its store when provider disposal fails (previously those stores stayed open until exit); and with a non-`PK` key `trade:control` now fails after the reader transport is created but before it is initialized, and no longer disposes it. No package dependency, limit, endpoint or schema changes.

New tests run the cycle command end to end against a real temporary execution store and the real M04 risk service, with only Alpaca faked. They cover:

- risk evaluated at the fresh snapshot clock;
- exit code 0 only for `COMPLETED`;
- one result line;
- disposal on success, refusal and error;
- a missing latest trade;
- open-order mapping;
- the control wrapper's lazy position reads and disposal.

They also close the four surviving mutations listed under M06R2-01:

- sizing from the first-read cash;
- the store's `expectedQuantity` validation;
- the `cycle_records` retention trigger;
- dropping the caller's abort signal.

All 14 targeted mutations are caught (`a0a543d`).

**Independent review of `a0a543d` (2026-12-16).** It returned `A0A543D_VERIFIED_WITH_NON_BLOCKING_FINDINGS`: the gate reproduced 815 passed / 100 skipped, all 14 claimed mutations were caught, and no behavioural change was found on any success path. Of 11 further mutations, 9 survived. Report: `C:\Users\blake\AppData\Local\Temp\td-m06-evidence\entrypoint-review\A0A543D-INDEPENDENT-REVIEW.md`.

**Second follow-up for the review findings (`c9d93bd`).**

- **A0R-01 (partly closed).** `composeRiskManagement` now requires its evaluation-time argument, so deleting it in `src/trade-cycle.ts` is a type error instead of a silent fall-back to wall time. The entry files are still imported by no test, so a `trade:control` that stops passing the brokerage reader, or a cycle entry that stops closing its store, would still go unnoticed. That remains open.
- **A0R-02 (closed).** The fake provider now returns different data on its second read. New tests prove that the command passes the fresh account, positions and open orders to the cycle.
- **A0R-03 (closed by removal).** `TradingCycleInput.expectedStrategyQuantity` was never read; the cycle reconciles through `options.expectedQuantity`. The dead field is removed. A new test reconciles a held position against the quantity the store recorded, which catches a hard-coded expected quantity.
- **A0R-06 and A0R-07 (closed).** The wording above and the `runTradeCycleCommand` comment now describe the error paths accurately.
- **A0R-04, A0R-05, A0R-08 and A0R-09.** Informational; no change.

All six targeted mutations for this follow-up are caught. Gate: 819 passed / 100 skipped.

**Independent review of `c9d93bd` (2026-12-16).** It returned `C9D93BD_VERIFIED_WITH_NON_BLOCKING_FINDINGS`: the gate reproduced 819 passed / 100 skipped, and every claimed mutation was caught. Report: `C:\Users\blake\AppData\Local\Temp\td-m06-evidence\entrypoint-review\C9D93BD-INDEPENDENT-REVIEW.md`. Its findings:

- **C9R-01 (Low).** Removing the unused input also removed the command's early read of the stored order history. A corrupt record then surfaced only inside the cycle: masked by `MARKET_CLOSED` on a closed day, or misreported as `SUBMISSION_UNCERTAIN` on an open one. Both still failed closed.
- **C9R-02 (Low).** One sentence above misdescribed the non-`PK` and store-closing error paths.
- **C9R-03 (Low).** No test caught a fresh snapshot that kept the first read's latest trade, account blocked flags or non-SPY positions.
- **C9R-04 to C9R-06 (Info).** Replacing the evaluation time with wall time in the entry file is still not caught (part of A0R-01). `TradingCycleInput` still carries four first-read fields the cycle never reads. This record did not yet name `c9d93bd`.

**Third follow-up for the `c9d93bd` findings (`a2f64da`).**

- **C9R-01 (closed).** The command again validates the stored order history before the cycle runs. A corrupt record fails the command as a store error, with no result line or cycle record, even when the market is closed.
- **C9R-02 and C9R-06 (closed).** The error-path wording above is corrected, and this record names `c9d93bd` and its review.
- **C9R-03 (closed for the price, `tradingBlocked` and non-SPY positions).** New tests prove the command passes the fresh latest trade price (the recorded reference price), a fresh `tradingBlocked` flag (a block that appears only in the fresh read is refused) and fresh non-SPY positions (reported as foreign symbols). The `accountBlocked` flag and the trade's timestamp were covered only by the final commit below.
- **C9R-04 (open, with A0R-01).** The entry files remain untested.
- **C9R-05 (deferred).** Removing the unused first-read inputs would change which provider reads happen, so it is left for a later change.

All four targeted mutations for this follow-up are caught. Gate: 823 passed / 100 skipped.

**Independent review of `a2f64da` (2026-12-16).** It returned `A2F64DA_VERIFIED_WITH_NON_BLOCKING_FINDINGS`, and `MERGE_RECOMMENDED_WITH_NOTES` for the whole branch `71f473c..a2f64da`: on success paths the scheduled `trade:cycle` behaves exactly as on `main`, and nothing blocks the merge. The gate reproduced 823 passed / 100 skipped; two earlier runs failed only on 5 s timeouts in untouched test files under heavy machine load (A0R-08). Report: `C:\Users\blake\AppData\Local\Temp\td-m06-evidence\entrypoint-review\A2F64DA-INDEPENDENT-REVIEW.md`. Its findings:

- **A2R-01 (Low).** The error-path sentence above wrongly said `trade:control` already closed its store when provider disposal failed.
- **A2R-02 (Low).** Only `tradingBlocked` was proven to come from the fresh read; a stale `accountBlocked` went unnoticed.
- **A2R-03 (Info).** The blocked test did not pin the `ACCOUNT_BLOCKED` reason, and a fresh trade carrying the first read's timestamp went unnoticed.
- **A2R-04 (Info).** This record did not give the third follow-up's gate or review.

**Final tests-and-docs commit for the `a2f64da` findings.** No application code changed.

- **A2R-01 and A2R-04 (closed).** The error-path sentence above is corrected, and this record gives the third follow-up's gate and review.
- **A2R-02 and A2R-03 (closed).** The blocked test runs for both `tradingBlocked` and `accountBlocked` and asserts the `ACCOUNT_BLOCKED` reason. A new test gives the first read a two-minute-old trade, so the cycle completes only if it ages the reference trade by the fresh read.
- **Still open.** The entry files remain untested (A0R-01, C9R-04). Removing the unused first-read inputs is deferred (C9R-05).

All 25 targeted mutations across the branch are caught, including the review's M1 (stale `accountBlocked`) and M3 (stale trade timestamp).

## Amendment 01: scheduled cycle (SCHED E2)

On 2026-12-15 the owner signed M06 Amendment 01, changing SCHED from `E1` (owner runs the cycle by hand) to `E2`. The owner may now create a Windows Task Scheduler task that runs the cycle on weekdays at 9:50 am New York time, following the [scheduled cycle runbook](../operations/SCHEDULED-TRADE-CYCLE.md). The amendment adds documentation only: no code, script, dependency or limit changes. No agent creates, enables or runs the task. Every cycle guard is unchanged; closed days, early or late runs and repeat runs are still refused. The owner checks status daily for at least the first four weeks and disables the task on `SUBMISSION_UNCERTAIN`, `RECONCILE_MISMATCH`, `FOREIGN_ORDER` or a latched kill switch. Disabling the task returns M06 to `E1`.

## Follow-up: fixed targets and drawdown observation

**Status: ACCEPTED by the owner on 2026-12-17 at `64a0e66`, with ADR 0020.** The owner asked for a draft of two fixes: the cycle resizes only when its target changes, and it applies the drawdown rule every cycle while still allowing strategy exits after the kill switch latches. See [ADR 0020](../architecture/decisions/0020-fixed-targets-and-drawdown-observation.md). On 2026-12-16 the owner also decided that the scheduled task stays enabled when the kill switch latches, replacing that one disable condition in Amendment 01, so strategy exits can still run. This applies once the change is merged.

**Independent review of `4d3731f` (2026-12-16).** The reviewer advised holding the merge until finding 1 was fixed, and found no bad interaction between the merged branches. The follow-up:

- **Finding 1, High (fixed).** A crash after submitting an order could lose the new target, so an older settled target could later keep the system from trading. A new target is now saved before any order is submitted.
- **Finding 2, Low (fixed).** Sessions blocked by the kill switch no longer count toward a target's 20 sessions.
- **Finding 3, Low (fixed).** Sizing limits are compared by value, not by how they are written.
- **Finding 4, Low (documented).** The cycle does not cancel a buy that is already open when the switch latches. See ADR 0020.
- **Test gaps.** New tests cover the survivors the review listed. All 18 targeted broken versions are caught.

The review also saw one 5-second timeout in `inspect-market.test.ts`, which these changes do not touch. It passed on the reviewer's second run.

**Independent review of the follow-up (recorded 2026-12-17).** The reviewer checked the uncommitted follow-up and found no new High or Medium problem in the code. The response:

- **Finding 1, Medium (tests only).** After merging `613cd3b` from `main`, four tests failed because they expected one cycle record and did not exclude the new `TARGET_ISSUED` record. The fix is a filter in one test helper, applied with that merge.
- **Finding 2, Low (fixed).** A latched session could settle a part-filled buy as `CONSTRAINED` when the position cap fell below the holding. It now stays open and resumes after re-arming.
- **Finding 3, Low (fixed).** New tests cover the five broken versions that got through.

**Independent review of `64a0e66` (recorded 2026-12-17).** The reviewer found the branch ready to merge, with no High or Medium findings. `npm run check` passed (853 passed, 100 skipped). Two Low findings were deferred until after the merge and are fixed on `feature/m07-scorekeeping`, awaiting review:

- **Finding 1, Low (fixed).** While latched, an open buy that already covers a new, smaller target lets that target be adopted at the reduced equity. The system then bought less than intended after re-arming. Open orders no longer count as held when deciding whether to adopt a target.
- **Finding 2, Low (fixed).** No test failed if latched sessions counted toward the 20-session limit. A test now covers a latched exit that stays unfilled for more than 20 sessions.

The owner accepted the fixes and ADR 0020 on 2026-12-17 and directed the merge into `main`.
