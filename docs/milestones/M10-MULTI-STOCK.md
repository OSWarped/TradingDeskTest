# Milestone 10 — Multi-Stock Rule-Based Paper Trading

**Status: P1 IN PROGRESS on `feature/m10-multi-stock`. Not independently reviewed. P2 not started.**

- **Authorization:** signed by the owner (OSWarped) on 2026-12-18 (`STAGE2-AUTHORIZATION.md`), with Amendment 01 (`M10-AMENDMENT-01.md`), both in `%TEMP%\td-stage2-authorization`.
- **Amendment 01:** BASE `BR2-P1` and IMPL `S1`.
  - P1 starts from local `main` at `a221696`, in the worktree `TradingDeskTest-m10`, and is built by the owner's working session.
  - P2 waits for the M07 Part 1A merge and the owner's separate go-ahead after the P1 holdout.
- **Scope:** Stage 2 of the AI trader scope (`docs/proposals/AI-TRADER-SCOPE.md`, which is on `feature/m07-scorekeeping` until M07 merges).
- **Claim (when complete):** several stocks can be traded, reconciled and stopped safely on paper, and unexplained holdings still halt trading. **No claim is made that any strategy is profitable.**

## Owner selections

| Selection                   | Value                                                                                 |
| --------------------------- | ------------------------------------------------------------------------------------- |
| ID / BASE / PHASE           | M10; BR2-P1 (Amendment 01); P1 and P2, with P2 gated on the owner                     |
| ACCT                        | A1: a separate Alpaca paper account, stores and risk state (P2)                       |
| UNIV                        | U1-50: rule U1, N = 50, selection date 2020-10-23; version 2 per Amendment 02         |
| STRAT                       | MOM-10: K = 10, L = 126, S = 21, monthly, equal weight                                |
| DD / SECT / CORP            | 15% kill switch; 30% sector cap; C1, with a degraded-symbol block after 3 cycles (P2) |
| CYCLE / DATA / SCORE        | 22 orders per cycle; `GET /v2/assets` approved; SC1 M07 extension (P2)                |
| SCHED / BUDGET              | E2, an owner-created task at 9:55 am ET; $100,000 (P2)                                |
| DEPS / PKG / VERIFY / W / G | N0; YES; V1; W1; G1                                                                   |
| Evidence                    | `C:\Users\blake\AppData\Local\Temp\td-m10-evidence`                                   |

## P1 scope delivered so far

- **Universe rule U1:** `src/core/universe/universe.ts`. See [ADR 0022](../architecture/decisions/0022-universe-and-momentum.md).
- **Read-only asset listing:** `GET /v2/assets` (paper host) with fixed parameters and a separate bounded body cap. Batch daily bars use the approved bars endpoint.
- **S-MOM strategy:** `src/core/strategies/momentum.ts`, registered as `S-MOM` with the MOM-10 defaults.
- **M05 datasets:** up to 60 symbols. `backtest:fetch --universe <file>` fetches a hash-checked universe's members plus SPY.
- **`universe:build` command:** `npm run universe:build -- --out <dir>`. It is owner-invoked and read-only, and it prints only file names, hashes, member symbols and counts.

## P1 real-data step so far (2026-12-18, owner-approved, outside 9:40–10:10 am ET)

Data files live outside the repository and are never committed.

1. **First universe build** (rule U1 version 1, universe-7f89ccd5…). The owner's review found TSM (an ADR the name filter missed) and both Alphabet share classes. **Amendment 02** made rule U1 version 2: TSM excluded by symbol, one share class per issuer. The version-1 file no longer validates.
2. **Universe rebuilt** under version 2: universe-527d3d314af9b7df…. LULU and FISV replaced TSM and GOOG; the other 48 names are unchanged.
3. **Dataset fetched:** dataset-30bc2e46c6691a4a…, 50 members plus SPY, bars from 2020-07-27 (IEX's start) to 2026-11-30, holdout from 2024-12-01. IEX has no bars for NYSE-listed stocks on 2021-10-25, so S-MOM became version 2 with maxMissing = 3 (the owner approved the change).
4. **Development run** 6314c4ac6b49548c with the Stage 2 policy (10% position cap, 5% reserve, 12 positions, 2% daily loss, 15% drawdown, 25 orders per minute): S-MOM −20.18% against +85.18% for buy-and-hold SPY. The kill switch latched on 2022-02-04 and blocked every later order. A diagnostic run with the drawdown limit at 99% (53df426ef23a19b, not a Stage 2 result) ended +15.33% with a 34.24% maximum drawdown.
5. **Trend-filter variant** (S-MOM version 3, `trendDays=100` on SPY, off by default), owner-requested: run `20679a3256ea7a07` ended −15.59% (maximum drawdown 19.61%); the kill switch latched on 2022-01-20, the day after SPY first closed below its 100-day average. The diagnostic at a 99% drawdown limit (`1e6b604cdc37475f`) ended −4.89% with a 33.30% maximum drawdown, worse than without the filter. The filter did not help on this period.

## Not done yet

- **Holdout run.** Not run. The owner decides whether to run it as is or to change the strategy first (any change is tested on the development period only).
- **The P1 report** to the owner.
- **Independent review** of P1.
- **All P2 work:**
  - the multi-symbol cycle;
  - the M04 SELL-only rule;
  - the sector map and cap;
  - account isolation;
  - the acknowledgment command;
  - scorekeeping extension SC1;
  - the runbook.

## Overlap with M07 (Amendment 01, C4)

P1 does not edit the M07 Part 1A scorekeeping modules or ADR 0021. Three files that M07 also changed get additive edits in hunks away from M07's:

- `src/core/strategies/strategies.ts`: the `S-MOM` id, defaults and factory case;
- `src/app/backtest-arguments.ts`: a `UniverseError` error-category prefix;
- `package.json`: the `universe:build` script.

The docs (README, ROADMAP, ARCHITECTURE) also get additive paragraphs away from M07's edits.

## Verification

- **Baseline gate at `a221696`:** 853 passed / 100 skipped (evidence `gate-baseline-a221696.log`).
- **U1 version 2 and S-MOM version 2:** `npm run check` exits 0 with 965 passed / 100 skipped (evidence `gate-p1-u1v2.log`, `gate-p1-mom-v2.log`). Two more defect probes (symbol exclusion ignored, share classes not merged) were caught (`defect-probes-u1v2.log`).
- **P1 code gate:** `npm run check` exits 0 with 947 passed / 100 skipped. The 94 new tests are in 4 new files, plus 2 tests added to the dataset tests. No existing test was changed except for those additions (evidence `gate-p1-wip-3.log`).
- **Defect probes:** 14 deliberate defects, each caught by its tests, with the sources restored afterwards (evidence `defect-probes-p1.log`):
  - momentum ignoring the skip window, gaps or exclusions;
  - the universe dropping the $5 floor, name exclusions, the history minimum or the hash check;
  - `backtest:fetch` trusting an unvalidated universe file;
  - the transport allowing other exchanges, or the large cap on every endpoint;
  - the batch reader accepting unrequested symbols or oversized pages;
  - duplicate assets;
  - out-of-order pages.
- **Scope:** no change under `src/core/risk`, `src/core/execution`, the M06 cycle, or the M07 scorekeeping modules.
