# Milestone 04 — Deterministic risk management

**Status: OWNER-ACCEPTED 2026-12-12, WITH OPEN FINDINGS. Effective on M02 approval.**

- **Authorization:** the owner (OSWarped), 2026-12-12.
- **Branch:** `feature/m04-risk-management`, from `a37adb8`, in parallel with Milestone 02.
- **Merge and acceptance:** M04 cannot be merged or accepted before M02 approval.
- **Independent review:** `M04_ACCEPTANCE_RECOMMENDED_WITH_NON_BLOCKING_FINDINGS` at `2f25b09`. See [Independent review and owner acceptance](#independent-review-and-owner-acceptance).
- **Owner acceptance:** recorded 2026-12-12 at the owner's direction. Under selection (a), the acceptance takes effect and merge is allowed only after M02 approval.
- **M04-R1 remediation:** authorized by the owner 2026-12-12. All five review findings were independently verified and closed on 2026-12-12 (`b8c2d3e`). Three new non-blocking findings (M04R1R-01 to M04R1R-03) were assigned to M04-R2. See [M04-R1 remediation](#m04-r1-remediation).
- **M04-R2 remediation:** authorized by the owner 2026-12-12. M04R1R-01 to M04R1R-03 were independently verified and closed on 2026-12-12 (`013e89b`). The two findings from that review are resolved: M04R2R-01 owner-accepted as a known limitation and M04R2R-02 corrected (2026-12-13). See [M04-R2 remediation](#m04-r2-remediation).

## Scope delivered

- **Lossless money (DI-05, [ADR 0014](../architecture/decisions/0014-lossless-money.md)).** An exact `bigint` decimal with canonical parsing, bounded digits and scale, explicit rounding modes, checked division, and USD-only `Money`.
- **Deterministic fail-closed evaluation (DI-08, [ADR 0015](../architecture/decisions/0015-risk-evaluation.md)).** A pure `evaluateRisk` with the owner-confirmed rule set, a closed reason-code enumeration, a configuration hash and a canonical snapshot digest. It never throws.
- **Contracts.**
  - `TradeProposalV2`: adds a LIMIT order type, limit price, DAY time in force and correlation id.
  - `RiskDecisionV2`: closed reason codes, policy version and hash, snapshot digest, and a recorded flag.
  - The risk snapshot and decision-record types.
  - An optional `AccountSummary.lastEquity`, mapped from `last_equity` on the existing paper account endpoint. No new endpoint.
- **Decision persistence ([ADR 0016](../architecture/decisions/0016-risk-decision-store.md)).** A separate rollback-journal SQLite database:
  - `synchronous=FULL`;
  - a 64 MiB budget enforced as a hard page limit;
  - 365-day retention;
  - append-only triggers;
  - atomic decision-plus-state transactions;
  - record hashes that can be verified on read-back.
- **Service and owner control.**
  - `createRiskManagement` returns APPROVED only after the record commits. If recording fails, it returns `REJECTED`/`DECISION_NOT_RECORDED` and becomes degraded.
  - `npm run risk:control` is the only path that arms the component or clears the kill switch. It requires `--actor`, `--reason` and `--confirm`, and records the action.
  - `composeRiskManagement` wires the service. `main.ts` does not start it, because there is no consumer until M05/M06.

M04 places no orders. It adds no write endpoint, creates no `ExecutionRequest`, and makes no AI calls.

## Rules and reason codes

| Rule                 | Reason codes                                                                                                                                                     | Applies to                                        |
| -------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------- |
| Fail closed          | `CONFIG_INVALID`, `INPUT_MISSING`, `INPUT_INVALID`, `ARITHMETIC_REFUSED`, `EVALUATION_ERROR`, `DECISION_NOT_RECORDED`                                            | All                                               |
| Arming               | `RISK_NOT_ARMED` (the store starts unarmed)                                                                                                                      | All                                               |
| Instrument and order | `CURRENCY_NOT_SUPPORTED`, `INSTRUMENT_NOT_ALLOWED`, `INSTRUMENT_CLASS_UNSUPPORTED`, `ORDER_TYPE_NOT_ALLOWED`, `TIME_IN_FORCE_NOT_ALLOWED`, `FRACTIONAL_QUANTITY` | All                                               |
| Long-only sells      | `SELL_EXCEEDS_HOLDING` (held long − open sells)                                                                                                                  | SELL                                              |
| Account guard        | `ACCOUNT_STATUS` (≠ `ACTIVE`), `ACCOUNT_BLOCKED`, `ACCOUNT_NEGATIVE_CASH`, `ACCOUNT_SHORT_POSITION`                                                              | All                                               |
| Cash-only            | `INSUFFICIENT_CASH`, `CASH_RESERVE`                                                                                                                              | BUY                                               |
| Exposure             | `POSITION_LIMIT`, `MAX_POSITIONS`                                                                                                                                | BUY                                               |
| Losses               | `DAILY_LOSS_HALT`, `DRAWDOWN_KILL_SWITCH` (latched)                                                                                                              | BUY (sells of held shares allowed, selection (g)) |
| Operations           | `MODE_NOT_PAPER`, `MARKET_CLOSED`, `STALE_MARKET_DATA`, `STALE_ACCOUNT`, `STALE_CLOCK`, `ORDER_RATE_LIMIT`                                                       | All                                               |

## Owner selections (recorded owner decisions)

| Selection             | Owner decision                                                                                                                                                                                                                                                                                                                      |
| --------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| (a) Baseline          | In parallel with M02, from `a37adb8`. No merge or acceptance before M02 approval.                                                                                                                                                                                                                                                   |
| (b) Git               | Commits to `feature/m04-risk-management` and pushes of that branch to origin only.                                                                                                                                                                                                                                                  |
| (c) Decimal           | In-house on `bigint`. No dependency.                                                                                                                                                                                                                                                                                                |
| (d) Instruments       | Allow-list: SPY, QQQ, VTI, IWM, DIA, AAPL, MSFT, NVDA, AMZN, GOOGL.                                                                                                                                                                                                                                                                 |
| (e) Fractional shares | Not allowed.                                                                                                                                                                                                                                                                                                                        |
| (f) Order types       | LIMIT with DAY time in force only.                                                                                                                                                                                                                                                                                                  |
| (g) Halted sells      | Exposure-reducing sells of held shares allowed during both halts.                                                                                                                                                                                                                                                                   |
| (h) Limits            | Cash reserve 5% of equity. Max position 10% of equity after fill. Max 10 positions. Daily loss 2% of start-of-day equity. Kill switch at 15% from peak. Rate limits: 10 approvals per rolling 60 s globally and 1 per symbol. Fees USD 0. Slippage 10 bps. Staleness 60 s for market data, account and clock. Future tolerance 2 s. |
| (i) Equity references | Start of day from `last_equity` on the existing account endpoint. Peak tracked locally from the first recorded equity after arming.                                                                                                                                                                                                 |
| (j) Open orders       | Supplied as input. A missing list refuses.                                                                                                                                                                                                                                                                                          |
| (k) Persistence       | Separate SQLite database, `DELETE` journal mode, `synchronous=FULL`. `RISK_DECISION_DB_PATH` must be outside the operational data roots and different from `MARKET_DB_PATH`. 64 MiB budget, 365-day retention.                                                                                                                      |
| Other                 | No signed `qualify.ps1` gate. Account values are never logged.                                                                                                                                                                                                                                                                      |

The limits are supplied through the required `RISK_*` environment keys listed in the README. The implementation has no defaults for them.

## Owner-confirmed interpretations

Each item below was implemented in the more restrictive direction. The owner confirmed all seven as implemented on 2026-12-12, together with the `risk:control` npm script added to `package.json` for the owner command. Item 7 still needs confirmation in a real trading session. If Alpaca does not roll `last_equity`, the halt stays active, which fails closed. This confirmation is not M04 acceptance. M04 acceptance is recorded separately below.

1. **Re-arm resets the peak.** Arming and re-arming both clear the recorded peak, so the next fresh equity becomes the new peak. Without this reset, re-arming after a 15% drawdown would latch again on the next evaluation. The authorization defines the first arm only.
2. **Open-order staleness.** Open orders use the account window (60 s). The authorization gives windows for market data, account and positions, and clock, but none for open orders.
3. **Open buys count toward exposure.** Position value after fill includes open buy orders for the symbol. The position count includes symbols with open buys.
4. **Rate-limit scope.** The rate limit counts approved sells as well as buys. An approval exactly 60 s old is outside the window.
5. **Engineering resource bounds.** These are not risk limits:
   - lists of at most 1,000 positions, orders and approvals;
   - identifiers ≤ 128 characters and rationale ≤ 4,096;
   - decimal inputs ≤ 38 digits and scale 18;
   - retention pruning in batches of at most 500.
6. **`CASH_RESERVE` duplicates `INSUFFICIENT_CASH`.** Rule 2 includes the reserve, so the two conditions are algebraically identical. Both codes are always reported together.
7. **The daily halt depends on the provider.** "Until the next trading session" relies on Alpaca rolling `last_equity` at each session.

## Tests

`npm run check` on installed Node v24.14.0 exits 0 with **482 passed / 100 skipped** (28 files passed, 2 skipped). The baseline at `a37adb8` was 267 / 100. The 215 additions are all new M04 tests, and the 100 skips are unchanged.

| File                                            | Tests | Coverage                                                                                                                                                                                                                     |
| ----------------------------------------------- | ----: | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `tests/unit/risk-evaluator.test.ts`             |    99 | Rules 1–7 on approve and reject paths, exact boundaries and ±1 step (cent, share or nanosecond), combined violations, the buying-power sweep, a fixed-seed cash property (1,000 cases), and determinism under permuted input |
| `tests/unit/money-decimal.test.ts`              |    47 | Canonical parsing and refusals, digit and scale bounds, half-ulp rounding in every mode, division by zero, overflow, and fixed-seed identities (2,000 pairs)                                                                 |
| `tests/unit/risk-config.test.ts`                |    46 | Every key required, boundary values, path rules (operational roots, `MARKET_DB_PATH`, extension)                                                                                                                             |
| `tests/integration/risk-decision-store.test.ts` |    11 | DELETE/FULL mode, unarmed start, records verified on read-back, rate limit fed from the store, latch across restart, owner-only clearing, triggers, budget exhaustion, retention, rollback, WAL-sidecar refusal              |
| `tests/integration/risk-management.test.ts`     |     7 | Approval only after recording, no account values in logs, rejection of spoofed caller state, degraded on recording or pruning failure, owner command confirmation, separation of the evaluation service from owner control   |
| `tests/unit/alpaca-last-equity.test.ts`         |     5 | `last_equity` mapping, absence and malformed values                                                                                                                                                                          |

All tests use synthetic data, injected time and temporary directories. None uses a network, credentials, real account, order or sleep.

## Known limitations

- **DI-07 provenance is not end to end.** The record carries strategy, initiating event, correlation and proposal, but the chain from monitoring through a strategy is M05/M06 work.
- **Execution is not implemented** (M06). An approval authorizes nothing.
- **Live account snapshots are not integrated.** No consumer assembles real snapshots yet, and `main.ts` does not start the service.
- **Real-session behavior is unverified** for the market-hours, staleness and `last_equity` rules.
- **Only one fractional-share setting is exercised.** Fractional shares are fixed off by owner selection (e). The alternative setting is not selectable and is not tested.

## Independent review and owner acceptance

An independent, read-only review of `2f25b09` returned `M04_ACCEPTANCE_RECOMMENDED_WITH_NON_BLOCKING_FINDINGS`. It reproduced the gate on installed Node v24.14.0 (482 passed / 100 skipped) and confirmed that all 215 new tests run. All eight checklist items passed. It found no defect in the money arithmetic, the rules, decision recording or owner control.

On 2026-12-12 the owner accepted M04 with the findings below recorded as open. Under owner selection (a), this acceptance takes effect, and the branch may be merged, only after M02 approval. The two non-blocking findings and the three observations are assigned to the targeted remediation M04-R1, which needs its own owner authorization. M04R-01 and M04R-02 must be closed before M06 enables paper order execution.

| ID      | Kind         | Finding                                                                                                                                                                                                                                                                                                                                                                               |
| ------- | ------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| M04R-01 | Non-blocking | The `RISK_DECISION_DB_PATH` check accepts Windows path forms that still resolve inside the operational data roots: `\\?\` and `\\.\` device prefixes, and path segments ending in a dot or space (for example `C:\TradingDesk\Data.\x.db`). The same gap affects the `MARKET_DB_PATH` comparison. Only owner configuration reaches it. ADR 0016 overstates the guarantee until fixed. |
| M04R-02 | Non-blocking | A forward wall-clock jump makes retention pruning permanently delete records that are still within 365 days, because the prune horizon only moves forward. Approvals, the kill switch and rate limits are unaffected.                                                                                                                                                                 |
| M04R-03 | Observation  | Lowering `RISK_DECISION_DB_MAX_MIB` on an existing database is silently capped at the current file size.                                                                                                                                                                                                                                                                              |
| M04R-04 | Observation  | `risk:control` takes the next token after a flag as its value, so `--reason --confirm` sets the reason to `--confirm`.                                                                                                                                                                                                                                                                |
| M04R-05 | Observation  | Lock contention between `risk:control` and the running service leaves the service degraded, refusing every proposal, until restart. This fails closed.                                                                                                                                                                                                                                |

## M04-R1 remediation

The owner authorized M04-R1 on 2026-12-12 with these selections: all three observations included, path refusals P1 and P2, retention approach R1, schema option M1, contention option L1 with a 2000 ms owner wait, and git scope G1. The baseline was `fab81a7` (482 passed / 100 skipped). No risk rule, limit, reason code, rounding policy, contract semantics or owner selection changed. The evaluator, money code and domain contracts are untouched.

| ID      | Status                      | Fix                                                                                                                                                                                                                                                                               |
| ------- | --------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| M04R-01 | `CLOSED (M04-R1, verified)` | `risk-config.ts` refuses device and namespace prefixes, UNC paths, segments ending in a dot or space, alternate data streams (P1) and reserved device names (P2). The roots and `MARKET_DB_PATH` comparisons strip trailing dots and spaces as Win32 does. ADR 0016 is corrected. |
| M04R-02 | `CLOSED (M04-R1, verified)` | Retention is measured from a trusted instant that advances only on evaluations corroborated by the market clock input (R1). The review's clock-jump scenario keeps the record. Schema `m04-risk-decisions-v2`; v1 files are refused unmodified (M1).                              |
| M04R-03 | `CLOSED (M04-R1, verified)` | Opening reads back `max_page_count` and refuses (category `budget`) a database already larger than the configured budget.                                                                                                                                                         |
| M04R-04 | `CLOSED (M04-R1, verified)` | `risk:control` refuses missing, empty or `--` values, repeated flags, unknown flags and stray arguments, as usage errors that open nothing.                                                                                                                                       |
| M04R-05 | `CLOSED (M04-R1, verified)` | Contention refuses only the current proposal and does not degrade the service (L1). Other store failures stay sticky. The owner command waits up to 2000 ms, then exits 1.                                                                                                        |

**Interpretations recorded for the owner:**

- `.` and `..` navigation segments are allowed in `RISK_DECISION_DB_PATH`: they are resolved before comparison. All other segments ending in a dot or a space are refused.
- Corroboration is checked in the service from the clock input, using the existing clock staleness window and future tolerance. The evaluator is unchanged.
- A record stamped in the past by a backward clock jump expires according to its own timestamp. R1 covers forward jumps only.
- Changing the store port required edits to existing store tests: the schema version expectation, the `decide` helper's new trusted-instant argument, and the pruning test, which now advances time with corroborated decisions. No assertion about risk outcomes changed.

**Owner decision (2026-12-12):** the owner accepted all four interpretations. A backward clock jump is recorded as a known limitation: a decision stamped in the past can be pruned early. Such a decision fails the clock check, so it is always a refusal. An independent review of `b8c2d3e` was started the same day.

**Independent verification (2026-12-12):** an independent, read-only review of `294f506` (fixes in `b8c2d3e`) returned `M04R1_VERIFIED_WITH_NON_BLOCKING_FINDINGS`. It reproduced the gate on Node v24.14.0 (543 passed / 100 skipped, no new skips), confirmed the change stayed within the authorized files, and could not bypass any of the five fixes. On the owner's direction, M04R-01 to M04R-05 are closed. Merge still requires M02 approval.

**Open findings from the M04-R1 review,** assigned to the targeted remediation M04-R2, which needs its own owner authorization and must be closed before M06:

| ID        | Severity      | Finding                                                                                                                                                                                                                                                         |
| --------- | ------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| M04R1R-01 | Low           | The trusted instant advances to the host time, not the corroborated clock time (`src/app/risk-management.ts`). A host clock running ahead within the clock staleness window can prune a record up to `clockMaxAgeSeconds` early. The error does not accumulate. |
| M04R1R-02 | Low           | The resolved real path is not re-checked for network or device forms (`src/config/risk-config.ts`). A mapped drive or link that resolves to a UNC path into an operational root would pass. Only owner configuration reaches it. Found by code reading.         |
| M04R1R-03 | Informational | Test gaps: no test of junction or link resolution in the location check, and no test that the owner port applies the 2000 ms busy wait.                                                                                                                         |

ADR 0016 overstates two points until M04-R2: that a forward clock jump "deletes nothing" (true only beyond the staleness window, see M04R1R-01), and that every listed path form is tested (junction resolution is not).

## M04-R2 remediation

The owner authorized M04-R2 on 2026-12-12 with these selections: A3 (the trusted instant is `min(host instant, clock observation)`), J1 (roots tested with an injected real-path double), K2 (`MARKET_DB_PATH` stream and device-name forms left as is, and noted in ADR 0016), G1 and E1. The baseline was `0d9c1d7` (543 passed / 100 skipped). No risk rule, limit, reason code, rounding policy, contract, port or earlier selection changed.

| ID        | Status                      | Fix                                                                                                                                                                                                                                                                                                                                          |
| --------- | --------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| M04R1R-01 | `CLOSED (M04-R2, verified)` | `risk-management.ts` writes `min(host instant, clock observation)` as the trusted instant. The reviewer's reproduction (host 59 s ahead, correct clock input) keeps `d-1`. Expiry is tested on provider time, exactly at 365 days and 1 ns later.                                                                                            |
| M04R1R-02 | `CLOSED (M04-R2, verified)` | `risk-config.ts` re-checks the resolved real path of both the decision path and the market path, and refuses UNC, `\\?\` and `\\.\` results. Resolved `\??\` results are not refused (M04R2R-01, owner-accepted known limitation). `validateDecisionDbPath` accepts an injected real-path function, which defaults to `realpathSync.native`. |
| M04R1R-03 | `CLOSED (M04-R2, verified)` | Real temp-tree junction tests cover the market comparison, and the roots are tested through a junction plus a double (J1). The store reads back `PRAGMA busy_timeout` and refuses a mismatch; tests confirm the owner default is 2000 and the service port is always 0, with no real wait. ADR 0016's two overclaims are corrected.          |

**Existing tests edited:** only the trusted-instant edge test that §3.1 of the authorization allows. It now expects the clock observation instead of the host instant.

**Independent verification (2026-12-12):** an independent, read-only review of `013e89b` returned `M04R2_VERIFIED_WITH_NON_BLOCKING_FINDINGS`. The final gate run on Node v24.14.0 passed with 568 passed / 100 skipped and no new skips. Two earlier runs under heavy load from another project timed out in untouched M02 and storage test files; those files pass alone, and the `0d9c1d7` baseline failed the same way under the same load. The review confirmed that the change stayed within the authorized files, that the 17 defect-targeting tests fail on the `0d9c1d7` code, and that no record younger than the retention period was pruned across host offsets up to +86,400 s and 360 randomized evaluations. On the owner's direction, M04R1R-01 to M04R1R-03 are closed. Merge still requires M02 approval.

**Findings from the M04-R2 review.** On 2026-12-13 the owner accepted M04R2R-01 as a known limitation, because it is not reachable in production. The documentation was corrected for M04R2R-02: ADR 0016 and the M04R1R-02 row above now state exactly which resolved forms are refused and tested.

| ID        | Severity            | Finding                                                                                                                                                                                                                                                                                                                                                                      |
| --------- | ------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| M04R2R-01 | Low / informational | `path.resolve` rewrites a real-path result of the form `\??\…` to `C:\??\…` before the network and device check (`src/config/risk-config.ts`), so `\??\UNC\…` is accepted for the decision path and all `\??\` forms for the market path. Not reachable in production: `realpathSync.native` does not return `\??\` forms. **Owner-accepted known limitation (2026-12-13).** |
| M04R2R-02 | Informational       | ADR 0016 and the M04-R2 table above state that `\??\` forms are refused and tested for both paths. M04R2R-01 shows that is not accurate, and the market-path tests cover four forms only. **Corrected (2026-12-13).**                                                                                                                                                        |
