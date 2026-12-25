# Milestone 10 — Multi-Stock Rule-Based Paper Trading

**Status: P1 ACCEPTED by the owner on 2026-12-18 as working tooling (`feature/m10-multi-stock`, not merged). Independently reviewed at `e74b5f3` and re-reviewed at `3c7f497`, no blocking findings. Holdout left unused by owner decision. S-MOM is not approved for P2. P2 not started.**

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

1. **First universe build** (rule U1 version 1, `universe-7f89ccd5…`). The owner's review found TSM (an ADR the name filter missed) and both Alphabet share classes. **Amendment 02** made rule U1 version 2: TSM excluded by symbol, one share class per issuer. The version-1 file no longer validates.
2. **Universe rebuilt** under version 2. LULU and FISV replaced TSM and GOOG; the other 48 names are unchanged. The owner-reviewed file is `universe-527d3d314af9b7df.json`, content hash `527d3d314af9b7df892d07557fd3ae440e4c3446cf683cf6a84cd743cf65e80e`. The hash detects accidental change, not deliberate edits (M10R-03); `backtest:fetch --universe` prints `universeContentHash` so a fetch can be matched to this value.
3. **Dataset fetched:** `dataset-30bc2e46c6691a4a…`, 50 members plus SPY, bars from 2020-07-27 (IEX's start) to 2026-11-30, holdout from 2024-12-01. IEX has no bars for NYSE-listed stocks on 2021-10-25, so S-MOM became version 2 with `maxMissing = 3`. The owner approved the change in the working session; Amendment 03 (signed 2026-12-18, selection G-3) records it (M10R-01).
4. **Development run** `6314c4ac6b49548c` with the Stage 2 policy (10% position cap, 5% reserve, 12 positions, 2% daily loss, 15% drawdown, 25 orders per minute): S-MOM −20.18% against +85.18% for buy-and-hold SPY. The kill switch latched on 2022-02-04 and blocked every later order. A diagnostic run with the drawdown limit at 99% (`b53df426ef23a19b`, not a Stage 2 result) ended +15.33% with a 34.24% maximum drawdown.
5. **Trend-filter variant** (S-MOM version 3, `trendDays=100` on SPY, off by default), owner-requested: run `20679a3256ea7a07` ended −15.59% (maximum drawdown 19.61%); the kill switch latched on 2022-01-20, the day after SPY closed below its 100-day average on 2022-01-19 (it had also dipped below for single sessions on 2021-09-30, 2021-10-04 and 2021-10-12). Needing 100 SPY closes, the filter held cash until 2020-12-15; the 147-session momentum lookback kept the strategy in cash until March 2021 in any case. The diagnostic at a 99% drawdown limit (`1e6b604cdc37475f`) ended −4.89% with a 33.30% maximum drawdown, worse than without the filter. The filter did not help on this period.

The four development runs in items 4 and 5 were made with code committed afterwards (`b5b5e85`, `e74b5f3`). The independent reviewer re-ran all four offline at the clean head `e74b5f3` and got identical results. S-MOM versions 4 and 5 (review fixes M10R-02, M10RR-03) change only how missing SPY bars are handled; SPY has no gaps in this dataset, and the re-reviewer and the working session both reproduced runs `6314c4ac6b49548c` (79824.76) and `20679a3256ea7a07` (84414.31) at the later versions.

**Deviations accepted in Amendment 03 (signed 2026-12-18, selection D-ACCEPT):** the universe screen fetches raw bars in batches of up to 100 symbols per request on the approved bars endpoint, not one symbol per request as authorization §4.7 describes (M10R-05); the universe format is named `m10-universe-v1` in code, not `stage2-universe-v1` (M10R-06).

## Owner decision (2026-12-18)

On 2026-12-18 the owner (OSWarped) accepted P1 as working tooling and left the holdout unused, directing in the working session: "accept P1 and leave the holdout unused". The decision follows the [P1 report](M10-P1-REPORT.md). Acceptance covers the tooling (stock-list rule, universe build, dataset fetch, S-MOM backtests); it makes no claim that S-MOM or any strategy is profitable.

- **Holdout:** unused. The 2024-12-01 to 2026-11-30 holdout of `dataset-30bc2e46c6691a4a…` stays unseen, kept for a future strategy that first does well on the development period. Any such strategy, and any use of the trend filter (Amendment 03, T-KEEP-OFF), needs its own amendment.
- **P2:** not started, and not to start with S-MOM. P2 still needs the M07 Part 1A merge and a separate owner go-ahead.
- **Merge:** the branch is not merged to `main`; merging is a separate owner decision.

## P2a (Amendment 04, signed 2026-12-24): build only

Amendment 04 splits P2: P2a builds the machinery offline; P2b (paper trading in the Stage 2 account) needs a new strategy approved by its own amendment, one holdout run, the owner's go-ahead after seeing it, and an owner-created Stage 2 account and env file. No strategy is approved, so `trade:cycle-multi` refuses before reading any configuration (CMD-REFUSE).

- **Built so far:** the multi-symbol cycle and planner, the M04 SELL-only rule, account isolation (`paper-stage2`, `td10-`), the Stage 2 store with owner acknowledgments (`32597c8`); the Stage 2 settings, sector-file format, data loader, `trade:cycle-multi` and `trade:acknowledge-adjustment` (`927989e`).
- **Sector file (SM-FILE), owner-approved 2026-12-24:** `sectors-8ce35d86733be7c0.json`, content hash `8ce35d86733be7c04329b774ecbdba99edef2fa0946fe22751aed93d256d8015`, tied to universe `527d3d314af9b7df…`. The working session drafted it from current GICS classifications (after the March 2023 change), not from an MSCI or S&P feed; the classifications are current, not point-in-time. Counts: Information Technology 15, Financials 10, Consumer Discretionary 9, Communication Services 6, Health Care 4, Industrials 3, Consumer Staples 2, Energy 1. The owner (OSWarped) reviewed the draft and directed in the working session: "approve the sector file as drafted". Any change makes a new file with a new hash.

## Not done yet

- **P2a:**
  - scorekeeping extension SC1;
  - the runbook, ADRs and README / ROADMAP / ARCHITECTURE updates;
  - an independent review of P2a.
- **Open owner decision:** stopping the Stage 2 account. `trade:stop` covers only the SPY account (`td6-`); a Stage 2 stop needs a new script or an option, which Amendment 04 does not authorize.
- **P2b:** not authorized (see above).

## Overlap with M07 (Amendment 01, C4)

P1 does not edit the M07 Part 1A scorekeeping modules or ADR 0021. Three files that M07 also changed get additive edits in hunks away from M07's:

- `src/core/strategies/strategies.ts`: the `S-MOM` id, defaults and factory case;
- `src/app/backtest-arguments.ts`: a `UniverseError` error-category prefix;
- `package.json`: the `universe:build` script.

The docs (README, ROADMAP, ARCHITECTURE) also get additive paragraphs away from M07's edits.

## Verification

- **Baseline gate at `a221696`:** 853 passed / 100 skipped (evidence `gate-baseline-a221696.log`).
- **U1 version 2:** `npm run check` exits 0 with 957 passed / 100 skipped (evidence `gate-p1-u1v2.log`). **S-MOM version 2** (`b5b5e85`): 965 passed / 100 skipped (`gate-p1-mom-v2.log`). **S-MOM version 3** (`e74b5f3`): 976 passed / 100 skipped (`gate-p1-mom-v3.log`, `gate-p1-commit3.log`); probe P17 (mid-month exit ignored) was caught (`defect-probes-mom-v3.log`). Two more defect probes (symbol exclusion ignored, share classes not merged) were caught (`defect-probes-u1v2.log`).
- **Independent review of `e74b5f3`:** no blocking findings; one major (M10R-01, missing amendment) and six minor or nit findings (report `review-p1-e74b5f3.md`). Fixed in `c56ba5d`: M10R-02 (trend gaps), M10R-03 (stricter universe validation; hash printed on fetch), M10R-04 (this record), M10R-07 (tests). M10R-01, -05 and -06 are settled by Amendment 03, signed 2026-12-18. Gate at `c56ba5d`: 997 passed / 100 skipped (`gate-p1-review-fixes.log`); probes P18–P22 caught (`defect-probes-review-fixes.log`).
- **Re-review of `3c7f497`:** no blocking findings; M10R-01..07 resolved or settled; four new minor or nit findings (report `rereview-p1-3c7f497.md`). Fixes for M10RR-01 (this record and the README), M10RR-02 (window, counts and fetch-time checks), M10RR-03 (S-MOM version 5: trend state carried at most 5 sessions; comment corrected) and M10RR-04 (tests): gate 1009 passed / 100 skipped (`gate-p1-rereview-fixes.log`); probes P23–P28 caught (`defect-probes-rereview-fixes.log`).
- **P1 code gate at `a293d90`:** `npm run check` exits 0 with 947 passed / 100 skipped. The 94 new tests are in 4 new files, plus 2 tests added to the dataset tests. No existing test was changed except for those additions (evidence `gate-p1-wip-3.log`).
- **Defect probes:** 14 deliberate defects, each caught by its tests, with the sources restored afterwards (evidence `defect-probes-p1.log`):
  - momentum ignoring the skip window, gaps or exclusions;
  - the universe dropping the $5 floor, name exclusions, the history minimum or the hash check;
  - `backtest:fetch` trusting an unvalidated universe file;
  - the transport allowing other exchanges, or the large cap on every endpoint;
  - the batch reader accepting unrequested symbols or oversized pages;
  - duplicate assets;
  - out-of-order pages.
- **Scope:** no change under `src/core/risk`, `src/core/execution`, the M06 cycle, or the M07 scorekeeping modules.
