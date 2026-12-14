# Milestone 05 — Strategy development and backtesting

**Status: M05-R1 IMPLEMENTED 2026-12-13, AWAITING INDEPENDENT REVERIFICATION AND OWNER ACCEPTANCE.**

- **Authorization:** signed by the owner (OSWarped) on 2026-12-13 (`M05-AUTHORIZATION.md`).
- **Branch:** `feature/m05-backtesting`, from `50b1023` (`feature/m04-risk-management`), worked in a separate worktree. M02 and M04 are not merged, so this branch stacks on M04.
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
3. **Simulated ages.** The evaluator's data-age and clock-age rules are satisfied by construction: every simulated input is stamped at the decision instant. The daily-loss halt compares the last two closes. See ADR 0017, "Simulated risk inputs".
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

The owner authorized M05-R1 on 2026-12-13 with selections S1, R1, L1, P0, N1, 06a ACCEPT, 06b ACCEPT, C2, W1 and G1. Engine version `m05-engine-v2` reserves same-day sell costs, skips cost-negative sells that could make cash negative, retries rejected targets for at most 20 decision days, requires dataset hashes for runs, freezes strategy-visible data, and reports bounded CAGR as `n/a` when it cannot be computed. Weight fitting now scales proportionally, preserving the requested mix. Results and reports include requested and effective weights, policy caps, a policy-capped buy-and-hold comparison, late-starting IEX data findings and the accepted simulation semantics. M05-R1 remains subject to independent reverification; this record does not mark owner acceptance.

**M05-R1 follow-up (2026-12-14, uncommitted pending owner approval).** After `2e92efd`, two gaps in the S1 sell guard were found and corrected within the M05-R1 cash invariant:

- **Cumulative same-day sells.** Each sell was checked against the same starting cash, so two sells that were each affordable could together take cash below 0. The guard now accumulates the worst-case shortfalls of the sells already placed in the decision.
- **Above-limit fills.** The worst case was taken at the limit, but a fill above the limit can credit one cent less (unchanged floored notional, slippage rounded up by a cent). With slippage above zero, the guard now subtracts one more cent.

Regression tests cover both cases, plus a fixed-seed property test with fees, cheap sub-cent prices and repeated full exits. The engine version stays `m05-engine-v2`, because no results from `2e92efd` have been produced or accepted.
