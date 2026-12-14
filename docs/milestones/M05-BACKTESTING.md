# Milestone 05 — Strategy development and backtesting

**Status: OWNER-ACCEPTED 2026-12-14, WITH KNOWN LIMITATIONS. Independently reverified through `b9c61d7`.**

- **Authorization:** signed by the owner (OSWarped) on 2026-12-13 (`M05-AUTHORIZATION.md`).
- **Branch:** `feature/m05-backtesting`, from `50b1023` (`feature/m04-risk-management`), worked in a separate worktree. M02 and M04 are not merged, so this branch stacks on M04.
- **Owner acceptance:** recorded 2026-12-14 at the owner's direction, at `b9c61d7`, with B9R-04 accepted as a known limitation. See [Owner acceptance](#owner-acceptance). Merging to `main` happens only at the owner's request, after M02 and M04.
- **Claim:** the harness produces deterministic, reproducible results under stated assumptions. **No claim is made that any strategy is profitable.**

## Owner selections

| Selection       | Value                                                                                                                          |
| --------------- | ------------------------------------------------------------------------------------------------------------------------------ |
| PHASE           | P1: data, engine, risk, metrics, strategies and commands                                                                       |
| BASE / WHEN     | B1, worktree from `50b1023`; W1, no CPU-heavy runs during the 2026-12-14 IEX check                                             |
| DATA / ADJ / TF | D1 `backtest:fetch` via the M01 reader; A2 `adjustment=all`; `1Day` only                                                       |
| UNIV            | SPY, QQQ, IWM, AGG, GLD; 2017-01-01 to 2026-11-30; holdout the last 24 months (from 2024-12-01)                                |
| BENCH / CASH    | SPY buy-and-hold; $100,000                                                                                                     |
| FILL            | F1 (traded through); limit band 50 bps; no volume cap                                                                          |
| RISK            | R1: an owner-supplied backtest policy file. The owner adds AGG and GLD to its allow-list; the live M04 allow-list is unchanged |
| NUM             | N1: decimal everywhere                                                                                                         |
| STRAT           | S-HOLD (self-check), S-TREND (SPY, N = 200), S-REBAL (60% SPY / 40% AGG, monthly)                                              |
| PKG             | YES: `backtest:fetch` and `backtest:run` scripts                                                                               |
| OUT             | datasets `C:\Users\blake\TradingDeskBacktest\datasets`; results `C:\Users\blake\TradingDeskBacktest\results`                   |
| FETCH-RUN       | N: fixtures only; the owner runs the commands later                                                                            |
| G / E           | G1; evidence `C:\Users\blake\AppData\Local\Temp\td-m05-evidence`                                                               |

## Scope delivered

- **Datasets.** A hashed, validated daily-bar document with an all-or-nothing loader and a calendar that reports gaps.
- **Strategies.** A strategy contract whose bar view refuses future access, and the three owner-selected strategies.
- **Engine.** The decision, risk, fill, mark and signal timeline described in [ADR 0017](../architecture/decisions/0017-backtesting-engine.md):
  - whole-share sizing that matches the M04 evaluator's cash rounding exactly;
  - fill model F1;
  - every proposal evaluated by the pure M04 `evaluateRisk`, with in-memory peak equity, kill switch and rate-limit state.
- **Benchmark, baseline and self-check.** SPY buy-and-hold, the cash baseline, and an S-HOLD self-check (gated versus ungated, both fitted to the policy).
- **Metrics.** Total return, CAGR, volatility, Sharpe, maximum drawdown with dates, turnover, fees, slippage and exposure. All are exact decimals.
- **Holdout guard and manifest.** The holdout guard, a run manifest, and byte-identical `result.json` plus `report.md` per run.
- **Commands.** `npm run backtest:fetch` and `npm run backtest:run`, with strict argument parsing and exit codes 2 (usage), 1 (`{error, category}`) and 0. Paths are validated outside the operational roots.
- **M01 change for A2.** The bars request takes an optional `adjustment` (`raw` | `all`). The transport sends `raw` unless asked, and refuses any other value.

## Usage

```sh
npm.cmd run backtest:fetch -- --out C:\Users\blake\TradingDeskBacktest\datasets
npm.cmd run backtest:run -- --dataset <dataset file> --policy C:\Users\blake\TradingDeskBacktest\policy\backtest-policy.json --strategy S-TREND --out C:\Users\blake\TradingDeskBacktest\results
```

- **Fetch defaults.** `backtest:fetch` defaults to the owner's universe, range and holdout. It needs the existing Alpaca market-data settings in `.env`.
- **Run options.** `backtest:run` accepts `--param key=value` (for example `smaDays=200` or `weights=SPY=0.6,AGG=0.4`), `--from`/`--to`, `--holdout`, `--cash`, `--limit-band-bps` and `--benchmark`.
- **Policy file.** A JSON object with the M04 limit names: `allowedSymbols`, `cashReservePct`, `maxPositionPct`, `maxPositions`, `dailyLossPct`, `drawdownPct`, `rateWindowSeconds`, `rateGlobalMax`, `rateSymbolMax`, `feePerOrderUsd`, `slippageBps`, `marketDataMaxAgeSeconds`, `accountMaxAgeSeconds`, `clockMaxAgeSeconds` and `futureToleranceSeconds`. Every value is a decimal string, and it is validated by the M04 `validatePolicy`.

## Interpretations

1. **Self-check.** The authorization says S-HOLD "must match the benchmark exactly". Every valid M04 policy has a position cap below 100% and a reserve above 0%, so a risk-gated S-HOLD cannot equal an uncapped buy-and-hold. The self-check therefore compares S-HOLD through the risk gate with the same policy-fitted target without the gate. That proves the gate approves exactly what the engine sizes. The uncapped benchmark is reported separately. See ADR 0017.
2. **Policy file format (R1).** M04 reads its limits from environment variables, not a file. The backtest policy file is a JSON object with the same field names, validated by the same `validatePolicy`.
3. **Simulated ages.** Every simulated input is stamped at the decision instant, so the data-age, account-age, clock-age and market-closed rules always pass; no result can contain `STALE_*` or `MARKET_CLOSED`. The daily-loss halt compares the last two closes, so it fires on the session after a losing session, which is stricter at the open than live M04. The owner accepted both on 2026-12-13 (06b ACCEPT). See ADR 0017, "Simulated risk inputs".
4. **CAGR.** The authorization named a decimal square root for N1. CAGR also needs a fractional power, so fixed-point `ln` and `exp` were added under the same discipline and tests.
5. **Target settlement.** The authorization did not specify how long an unfilled target is pursued. The engine retries each day from the latest close and gives up after 20 decision days (`EXPIRED`).
6. **Fetch output.** `backtest:fetch` prints the dataset file name, hash and bar counts, not the directory, following the no-paths logging rule.
7. **Weight fitting.** Strategy weights are fitted to the policy's position cap and reserve before shares are computed, so orders are not systematically rejected. The evaluator remains the authority on every order.

## Not done (by selection)

- No `backtest:fetch` against the provider and no real-data runs (FETCH-RUN = N). Every test uses fixtures and a fake reader, with no network.
- No order placement, `ExecutionRequest`, AI, parameter search, intraday data, dashboard or storage-track work.

## Verification

- **Gate.** `npm run check` exits 0 on two consecutive runs: 40 test files passed and 2 skipped; 684 tests passed and 100 skipped. The baseline at `50b1023` was 568 passed and 100 skipped. The 116 new tests are in 8 new files, and no existing test was changed.
- **Defect probes.** Five deliberately broken variants each fail their defect test, and the sources were restored byte-identical (local probes, not committed):
  - a bar view that allows future access;
  - buy sizing that ignores cash;
  - fills on a touched limit;
  - a nondeterministic manifest;
  - a missing holdout guard.
- **Scope.** No change under `src/core/risk`, `src/infrastructure/risk`, `src/config/risk-config.ts`, `native`, the persistence or storage track, `vitest.config.ts` or `package-lock.json`. `.gitignore` needed no entries, because datasets and results live outside the repository.
- **Evidence.** The probe logs, the per-file results and every gate run are in the evidence folder.

## M05-R1 remediation

The owner authorized M05-R1 on 2026-12-13 with selections S1, R1, L1, P0, N1, 06a ACCEPT, 06b ACCEPT, C2, W1 and G1. Engine version `m05-engine-v2` reserves same-day sell costs, skips cost-negative sells that could make cash negative, retries rejected targets for at most 20 decision days, requires dataset hashes for runs, freezes strategy-visible data, and reports bounded CAGR as `n/a` when it cannot be computed. Weight fitting now scales proportionally, preserving the requested mix. Results and reports include requested and effective weights, policy caps, a policy-capped buy-and-hold comparison, late-starting IEX data findings and the accepted simulation semantics. M05-R1 was independently reverified through `b9c61d7`, and the owner accepted M05 on 2026-12-14 (see [Owner acceptance](#owner-acceptance)).

**M05-R1 follow-up (2026-12-14), committed as `e7fb55f` with the owner's in-session approval, in addition to the single commit G1 allowed.** After `2e92efd`, two gaps in the S1 sell guard were found and corrected within the M05-R1 cash invariant:

- **Cumulative same-day sells.** Each sell was checked against the same starting cash, so two sells that were each affordable could together take cash below 0. The guard now accumulates the worst-case shortfalls of the sells already placed in the decision.
- **Above-limit fills.** The worst case was taken at the limit, but a fill above the limit can credit one cent less (unchanged floored notional, slippage rounded up by a cent). With slippage above zero, the guard now subtracts one more cent.

Regression tests cover both cases, plus a fixed-seed property test with fees, cheap sub-cent prices and repeated full exits. The engine version stays `m05-engine-v2`, because no results from `2e92efd` have been produced or accepted.

**Data limitation (M05R-03).** Every `result.json` and `report.md` states: "Alpaca IEX history is limited (roughly 2016 onward); a dataset may begin later than requested." Under L1, a symbol whose first bar is more than 10 calendar days after the requested start is listed as a data-quality finding.

**Independent reverification of `e7fb55f` (2026-12-14).** It returned `M05R1_VERIFIED_WITH_NON_BLOCKING_FINDINGS`: every code fix works as authorized, and the gate passed with 693 passed / 100 skipped. The findings were mostly missing tests and documentation (M05R1R-01 to -04 and -06), plus one engine edge case (M05R1R-05). Report: `C:\Users\blake\AppData\Local\Temp\td-m05-r1-review\M05-R1-INDEPENDENT-REVIEW.md`.

**Second follow-up (2026-12-14, committed as `c489aad` at the owner's request).**

- **Tests (M05R1R-01).** Added the reproductions the authorization required:
  - the daily-loss-halt retry (M05R-02);
  - a `backtest:run` refusal of a dataset whose hash was removed or left stale to move the holdout (M05R-04);
  - a run that completes with CAGR `n/a` (M05R-05);
  - a run-level tamper test (M05R-07);
  - the cash-reserve assertion in the property test (M05R-01);
  - the 10- versus 11-day L1 boundary;
  - the 60/40 known answer under a 10% cap and the report lines for effective weights and capped count (M05R-08).
- **Evidence (M05R1R-02).** Fail-before logs for the `2e92efd` tests and the changed-assertion table, in the M05-R1 evidence folder.
- **Documentation (M05R1R-03, -04, -06).** ADR 0017 now covers:
  - C2 fitting;
  - the policy-capped row;
  - CAGR `n/a`;
  - the 06b strictness;
  - sell-cost reservation in buy sizing.

  This record, README and ROADMAP were refreshed. A stale test comment was fixed, and the v1-only `REJECTED` outcome is documented.

- **Engine edge case (M05R1R-05).** A limit that rounds to 0.00 is treated as unpriced. Before, it could take ungated cash to −0.01, which the M04 gate already refused, or throw division by zero at target issue. The division happened before the risk gate, so it could also fail a `backtest:run` as `unknown` when a close rounded the limit to 0.00.

**Independent reverification of `c489aad` (2026-12-14).** It returned `C489AAD_VERIFIED_WITH_NON_BLOCKING_FINDINGS`: M05R1R-01 to -06 are closed, and the gate passed with 702 passed / 100 skipped. Report: `C:\Users\blake\AppData\Local\Temp\td-m05-r1-review\C489AAD-INDEPENDENT-REVIEW.md`.

**Third follow-up (2026-12-14, committed as `e2aeff3` at the owner's request).**

- **Zero-limit sizing (C489R-06).** At target issue, a symbol whose limit rounds to 0.00 kept its current holding, so a request to reduce, but not exit, a sub-cent holding was dropped without a record. It is now sized at 0.01, the smallest usable price, which asks for no more shares than the weight allows at the issue-day price. Execution keeps treating the symbol as unpriced until its limit is usable, and the target expires after 20 decision days if it never is. _Superseded by the final cleanup below: the symbol is now sized at its close (E2AR-01)._ The engine version stays `m05-engine-v2`, because no results have been produced or accepted.
- **Tests.** A regression test reduces a holding requested at a 0.004 close once the price recovers; it fails on `c489aad`. The CAGR report test now checks the Annualized cell of the benchmark row, not any `n/a` in the report (C489R-04).
- **Wording.** Records and comments now say a limit "rounds to 0.00" instead of "a close below half a cent" (C489R-03). This entry, ADR 0017's status and ARCHITECTURE were updated (C489R-01, -02, -08).
- **Owner confirmations (C489R-07).** Confirmed by the owner on 2026-12-14; see [Owner acceptance](#owner-acceptance).

**Independent reverification of `e2aeff3` (2026-12-14).** It returned `E2AEFF3_VERIFIED_WITH_NON_BLOCKING_FINDINGS`: C489R-01 to -04, -06 and -08 are closed, C489R-07 awaits the owner, and the gate passed with 703 passed / 100 skipped. A 10,000-run fuzz found no exceptions, negative cash or orders at a 0.00 limit. Report: `C:\Users\blake\AppData\Local\Temp\td-m05-r1-review\E2AEFF3-INDEPENDENT-REVIEW.md`.

**Final cleanup (2026-12-14, requested by the owner after the `e2aeff3` review).**

- **Sizing at the close (E2AR-01).** Sizing a 0.00-limit symbol at 0.01 under-sized every positive weight by close / 0.01, so re-issuing the same weight forced a partial sale. The symbol is now sized at its close, which the dataset guarantees is positive. A regression test keeps 897 of 900 shares where 0.01 sizing asked for 358; it fails on `e2aeff3`.
- **Test (E2AR-03).** The 0.00-limit sizing test asserts the target stays `OPEN` with no settlement date.
- **Status wording (E2AR-02).** README, ROADMAP, ARCHITECTURE, ADR 0017 and this record were aligned on one status line, since updated to owner acceptance.

**Independent reverification of `b9c61d7` (2026-12-14).** It returned `B9C61D7_VERIFIED_WITH_NON_BLOCKING_FINDINGS`: E2AR-01 to -03 are closed and the gate passed with 704 passed / 100 skipped. A 10,000-run fuzz, with a 4,000-run control on the `e2aeff3` engine, found no exceptions, negative cash or orders at a 0.00 limit. Gated and ungated S-HOLD differ only where the daily-loss halt or drawdown kill switch rejects orders, the class already known before this change. Findings B9R-01 to -03 (documentation) are resolved in this record; B9R-04 is accepted below. Report: `C:\Users\blake\AppData\Local\Temp\td-m05-r1-review\B9C61D7-INDEPENDENT-REVIEW.md`.

## Owner acceptance

On 2026-12-14 the owner accepted M05 at `b9c61d7` and confirmed C489R-07:

- **Extra commits.** The owner approved the four commits beyond G1's single commit: `e7fb55f`, `c489aad`, `e2aeff3` and `b9c61d7`.
- **W1 window.** The owner ended the 14:30–21:00 UTC quiet window early on 2026-12-14 by reporting the IEX check complete and directing the checks to run ("the IEX check is done, run the checks now").
- **Known limitation (B9R-04).** Sizing uses the cent-rounded limit, so for closes below about 0.10 it can differ noticeably from the close (for example, a 0.006 close sizes 537 shares of a holding the same weight would keep at 900), and sizing jumps between a 0.005 and a 0.0051 close. This does not affect the owner's universe (SPY, QQQ, IWM, AGG, GLD).
- **Earlier items.** The simulation semantics the owner accepted on 2026-12-13 (06a, 06b) and the documented IEX data-history limitation (M05R-03, flagged under L1) stand.

The acceptance makes no claim that any strategy is profitable. M05 places no orders; paper trading is M06.
