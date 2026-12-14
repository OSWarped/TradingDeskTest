# ADR 0017: Daily-bar backtesting engine

- Status: Proposed (M05-R1 implemented 2026-12-13; independently reverified through `e2aeff3` on 2026-12-14; awaiting owner acceptance)
- Date: 2026-12-13

## Context

Milestone 05 needs reproducible strategy experiments on historical bars. They must be measured against a benchmark and must go through the same deterministic risk controls as live paper trading (M04). The owner's selections are recorded in the [Milestone 05 record](../../milestones/M05-BACKTESTING.md). The tick-level storage track is paused, and this design does not depend on it.

## Decision

### Datasets

- A dataset is one immutable JSON document (`m05-dataset-v1`). It holds daily bars for a sorted list of symbols, the requested range, the holdout start, the provider, the feed and the adjustment mode. Alpaca IEX history is limited (roughly 2016 onward), so a dataset may begin later than requested; reports flag symbols starting more than ten calendar days late.
- Its identity is the SHA-256 of its canonical content. `fetchedAt` is informational and is not hashed. A runnable document must contain a matching `contentHash`; a missing or mismatched hash is refused (`integrity`).
- Validation is all or nothing (`src/core/backtest/dataset.ts`):
  - canonical decimal prices with at most 12 places;
  - a consistent OHLC range;
  - integer volume;
  - timestamps at midnight America/New_York (04:00Z or 05:00Z), the same on a given date for every symbol;
  - strictly increasing dates, no duplicates, every date inside the range;
  - at most 20 symbols and 10,000 bars per symbol.
- The calendar is the union of bar dates. A symbol missing a bar on a calendar date is a gap. A gap is reported and is never filled with invented prices.
- `backtest:fetch` builds datasets through the existing M01 bars reader: IEX feed, `1Day`, `adjustment=all` (selection A2). The M01 transport now accepts an `adjustment` query of `raw` or `all` only, and sends `raw` when the caller omits it, so existing callers are unchanged. Provider number tokens, including exponent forms, are converted to canonical decimals without passing through a JavaScript number.

### Strategy contract and look-ahead

- A strategy is a pure object `{ id, version, parameters, decide(view) }` (`src/core/backtest/strategy.ts`). It returns target weights (each ≥ 0, summing to ≤ 1), or null to keep the current target. It may set `rebalance` to re-issue unchanged weights, for example on a monthly rebalance.
- `BarView` exposes bars only up to and including the current day. Every accessor throws `FutureAccessError` for a later index, and the view never returns the underlying arrays.
- A development run never constructs a view past the day before the holdout.

### Engine timeline

The engine is `src/core/backtest/engine.ts`. For calendar day _d_:

1. **Decision** at _d_'s session start + 09:30 (America/New_York, taken from the bar timestamp, so daylight saving is handled by the data). Orders toward the pending target are sized from the account as marked at _d−1_'s close:
   - sells first, then buys;
   - buys are capped by whole-share affordability against `cash − open-buy reservations − worst-case fees and slippage of the sells placed that day − reserve` (sell proceeds are never counted), using exactly the evaluator's rounding (notional and slippage rounded up to cents, plus the fee, compared with cash rounded down);
   - buys are also capped by the position limit when the run is fitted to the policy;
   - limits are _d−1_'s close × (1 ± `limitBandBps`), rounded HALF_EVEN to cents. A limit that rounds to 0.00 (a close up to about half a cent, depending on the band) is not a usable price: the symbol is treated as unpriced for the day, and at target issue its shares are sized at the close itself, which the dataset guarantees is positive.
2. **Risk.** Each order becomes a `TradeProposalV2` (LIMIT/DAY, attributed to the strategy, the target and the bar) and is evaluated with the pure M04 `evaluateRisk`. Rejections are recorded with their reason codes. Earlier approvals in the same decision are passed as open orders.
3. **Fill** under owner selection F1, against bar _d_:
   - a buy fills only if _low < limit_, at min(open, limit);
   - a sell fills only if _high > limit_, at max(open, limit);
   - slippage (`slippageBps`, rounded up to cents) and `feePerOrderUsd` are charged against the trade;
   - unfilled orders expire at the end of the day;
   - there are no partial fills and no volume cap (selection: none).
4. **Mark** at _d_'s close. Gaps carry the previous close.
5. **Signal.** The strategy sees bars up to _d_. A new target is issued when the weights change or `rebalance` is set. It is converted to whole shares at _d_'s close: `floor(equity × weight / buy limit)`.

A target is settled when the holdings equal it (`COMPLETE`). A fully rejected decision keeps the target open and is retried until the existing 20-decision-day limit, then becomes `EXPIRED`. A target can also settle `CONSTRAINED` when nothing can be ordered or `SUPERSEDED` when replaced. A symbol without a price on _d−1_ is skipped for that day and keeps the target open. Same-day sell fees and worst-case slippage are reserved before buy sizing, and sell proceeds are never counted toward buys. A sell is skipped and recorded (`skippedCosts`) when cash plus the worst-case shortfalls of the sells already placed that day, plus its own, would be negative. Only negative net effects accumulate, because each sell may fill or expire independently. The worst-case net effect of a sell is taken at its limit, less one extra cent when slippage is non-zero: a fill above the limit can keep the floored notional while the rounded-up slippage rises by a cent.

### Simulated risk inputs

The evaluator checks data ages, clock state and losses. The engine builds every snapshot from simulated, self-consistent instants:

- **Instants.** `evaluatedAt`, the account, position, open-order and market-data instants, and the clock `observedAt` all equal the decision instant. The data-age, account-age, clock-age and market-closed rules therefore always pass; a backtest cannot produce `STALE_*` or `MARKET_CLOSED`. They protect live feeds and have no meaning for a daily-bar replay.
- **Clock.** `isOpen` is true. `nextClose` is the session start + 16:00, and `nextOpen` is the next session's decision instant.
- **Account.** `equity` is the mark at _d−1_'s close and `lastEquity` the mark at _d−2_'s close. The daily-loss halt therefore means "the last session lost at least `dailyLossPct`". That is stricter at the open than live M04 (owner selection 06b ACCEPT): live, `lastEquity` is the previous close, so at the open the halt fires only on a loss since that close, not on the previous session's loss. A target refused by the halt stays open and is retried on later decision days (R1). `cash` is the simulated cash. `buyingPower` equals cash and is never read.
- **Risk state.** The armed flag is true, the run being owner-started. Peak equity, the kill-switch latch and recent approvals are held in memory and updated from each evaluation's effects, as the M04 store applies them: the peak only rises and the latch is never cleared. A latched kill switch therefore stops all buying for the rest of the run, because a backtest has no owner to re-arm it.

The M04 decision store is never opened, and no M04 code was changed.

### Benchmark, baseline and self-check

- **Benchmark.** Buy-and-hold of the benchmark symbol (`SPY`), on the same engine with the same fill model, fees and slippage, without the risk gate and without fitting to the policy. It is the reference "just buy the index".
- **Cash.** The starting cash held flat.
- **Self-check.** S-HOLD of the benchmark symbol is run twice with the targets fitted to the policy: once through the risk gate and once without it. The two must be equal mark for mark and trade for trade, with no rejections.
  - This is a deliberate interpretation of the authorization's "S-HOLD must match the benchmark exactly".
  - Every valid M04 policy has `maxPositionPct` < 100 and `cashReservePct` > 0, so a risk-gated S-HOLD can never hold as much as an uncapped buy-and-hold.
  - The check instead proves that the risk gate approves exactly what the engine sizes within the policy (owner selection 06a ACCEPT). The uncapped benchmark is reported separately.
- **Policy-capped buy-and-hold.** The ungated, policy-fitted S-HOLD run that the self-check computes is also reported as its own row ("Policy-capped buy-and-hold", `cappedBenchmark` in `result.json`). It shows what buy-and-hold achieves under the same position cap and reserve, so a capped strategy is compared fairly.

### Weight fitting (owner selection C2)

Before shares are computed, target weights are scaled proportionally: every weight is multiplied by `min(1, maxPositionPct / largest weight, (100 − cashReservePct) / total)`, at 12 decimal places rounded down. The requested mix is kept and less is invested. For example, 60/40 under a 10% cap becomes 0.0999999999996 / 0.0666666666664. Every target records its requested weights, effective weights and whether it was capped. Reports show the policy caps, how many targets were capped, and the first target's requested and effective weights.

### Metrics

`src/core/backtest/metrics.ts` and `decimal-math.ts`:

- Exact decimals only (selection N1). Square root, natural logarithm and exponential are fixed-point `bigint` routines with 12 guard digits. They are tested against values computed independently with Python's `decimal` module.
- Daily returns are taken at 12 places. Annualization uses 252 trading days.
- CAGR is `(E_end / E_start)^(252 / n) − 1`. When that value leaves the decimal bounds (for example a large move over a few days), CAGR is reported as `null` (`n/a` in the report) and the run completes (owner selection N1). Volatility is the sample standard deviation × √252. Sharpe uses a risk-free rate of 0.
- Maximum drawdown is reported with its peak and trough dates. Turnover is traded notional / average equity. Exposure is the average of positions value / equity.

### Holdout and reproducibility

- **Holdout.** The holdout start is part of the dataset's required hashed content. Editing it without recomputing the hash is refused; recomputing creates a different attributable dataset recorded in the manifest.
  - Development runs must end before it.
  - Holdout runs need `--holdout`, must start on or after it, and are labelled in the result and the report.
- **Run manifest:** engine version, code version (git commit, with `-dirty` when the tree has changes), dataset hash and adjustment, strategy id, version, parameters and their hash, policy version and configuration hash, period, starting cash, benchmark, fill model and limit band. The run id is the first 16 hex digits of the manifest hash.
- **Determinism.** The result is a pure function of the manifest. `result.json` is canonical JSON (sorted keys, two-space indentation), and a test checks that two runs are byte-identical.
- **Output.** `report.md` is rendered only from the result. Run directories are never replaced.

### Boundaries

- No orders, no `ExecutionRequest` and no AI.
- No database: datasets, policies and results are owner-located files. They must be local paths outside the operational data roots, and this is checked on the resolved and the real path.
- `backtest:run` uses no network, clock or environment.
- `backtest:fetch` is owner-invoked, reads only the existing approved bars endpoint, and prints only the dataset file name, its hash and bar counts.

## Consequences

- **Constrained strategies.** Strategy results are bounded by the owner's M04 limits. For example, a `maxPositionPct` of 10 limits a single-ETF strategy to about 10% invested, and the report shows that against the uncapped benchmark.
- **Fill realism.** Daily-bar fills are optimistic about intraday paths and pessimistic about touching limits. Real fill quality is an M06 measurement.
- **Data.** IEX daily data differs from consolidated data. Adjusted prices embed later corporate actions. Both are stated in every report.
- **Approximations.** Settlement, interest on cash and taxes are not modelled.

## Alternatives considered

- **Re-implementing the risk rules inside the engine.** Rejected: the backtest would drift from the live controls. The engine calls the same pure evaluator instead.
- **Using the M04 decision store per run.** Rejected: durable per-run SQLite state adds I/O and retention concerns without adding fidelity. The in-memory state follows the store's effect rules.
- **Floating-point statistics (N2).** Not selected by the owner.
