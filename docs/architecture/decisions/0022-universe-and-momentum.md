# ADR 0022: M10 stock universe and cross-sectional momentum

**Status:** proposed (M10 P1, 2026-12-18).

## Context

M10 (Stage 2 of the AI trader scope) trades a broad set of US stocks with a fixed, rule-based strategy before any AI is involved. Its first phase, P1, must:

- choose the stocks reproducibly;
- implement the strategy the owner fixed in advance (MOM-10);
- validate it once on the untouched holdout before any paper order.

The exploration backtests of 2026-12-17 used a hand-picked list of today's large caps, which builds in hindsight. M05 datasets were limited to 20 symbols, and the app had no way to list tradeable assets.

## Decision

1. **Universe rule U1 (`src/core/universe`).** A pure function of three inputs: the active NYSE and NASDAQ equity list, a session calendar taken from SPY's daily bars, and raw (unadjusted) daily IEX bars.
   - **Excluded:** non-tradeable assets; names matching fixed fund, depositary and non-common-share patterns; symbols with fewer than 54 bars in the 60 sessions ending on 2020-10-23, or no bar on that date; closes below $5; and the symbols in a fixed, owner-reviewed list of foreign issuers whose provider name lacks depositary words (rule version 2, M10 Amendment 02: `TSM`).
   - **One share class per issuer (rule version 2).** After ranking, a listing whose issuer (its name before any "Class" or "Common/Capital Stock" words, lower-cased, punctuation removed) already appears higher is dropped, and the list fills from below. For example, GOOGL is kept and GOOG dropped.
   - **Ranking:** the remaining stocks are ranked by average dollar volume (close × volume, averaged over the bars present, rounded HALF_EVEN to cents), with ties broken by symbol. The top 50 are kept, and fewer than 50 eligible is refused.
   - **Output:** the document `m10-universe-v1` records the rule, exclusion counts, the window and each member's reason (rank, close, average dollar volume, bars). It is hashed over canonical JSON, without the fetch time. Reading a file back checks its exact keys (top level, window, counts, members), that the counts add up, a UTC fetch time, well-formed provider and feed names, the rule, and every member against U1 (excluded symbols and names, one issuer per share class, the $5 floor, bar counts, volume order). The hash detects accidental change only; it is not a signature, so the owner-reviewed hash is recorded in the milestone record and `backtest:fetch --universe` prints it.
2. **Point-in-time, frozen.** Ranking on 2020 data, not today's, reduces hindsight. The list is frozen and never re-screened within the trial.
3. **Asset endpoint.** `GET /v2/assets` on the paper host, with only these fixed parameters: `status=active`, `asset_class=us_equity`, `exchange=NYSE|NASDAQ`.
   - Its response cap is 16 MB. Every other endpoint keeps the 2 MB cap.
   - Rows are schema-checked: exchange, class and status must match the request; names are bounded and free of control characters; duplicates are refused.
   - Symbols outside the project pattern are dropped, because the app cannot fetch or trade them.
4. **Batch bars.** A new reader method on the already-approved bars endpoint takes 1–100 sorted symbols and up to 10,000 bars per page. It checks that only requested symbols appear, that each symbol's bars ascend and stay in range, and that the page limit and token rules hold. The command also checks ordering across pages.
5. **S-MOM (`src/core/strategies/momentum.ts`).**
   - **When:** on the first session of each month.
   - **Scoring:** each non-excluded symbol with bars on t − L − S, t − S and t, and at most maxMissing missing sessions from t − L − S to t, is scored by close[t − S] ÷ close[t − L − S] − 1.
   - **Picks:** the top K (ties by symbol) get 1/K each, truncated to 12 places. Everything else is cash.
   - **Defaults:** K = 10, L = 126, S = 21, exclude = SPY, maxMissing = 3 (version 2). The tolerance exists because IEX has no bars for NYSE-listed stocks on 2021-10-25; requiring every session would leave all NYSE members unscored for about six months.
   - **Optional trend filter (version 3, off by default):** with `trendDays` > 0 the strategy is invested only while `trendSymbol` (SPY) closes strictly above its `trendDays` average, checked every session; it goes to cash the session the filter turns off and picks again the session it turns back on. Versions 4 and 5 (review fixes M10R-02, M10RR-03): the average uses the last `trendDays` closes that exist, skipping gaps, and a session without a trend bar carries the last known state for at most 5 sessions (`maxTrendCarry`), after which the filter is off. A short SPY gap neither sells the portfolio nor switches the filter off for `trendDays` sessions, and stale trend data never keeps the portfolio invested.
   - **Purity:** decimal-only, with no clock or I/O, behind the M05 `Strategy` contract.
6. **M05 datasets** may hold 60 symbols: 50 members, the benchmark and headroom. `backtest:fetch --universe <file>` validates a universe file's hash and fetches its members plus SPY.

## Consequences

- **Survivorship bias.** The candidate pool is today's asset list, so companies delisted since 2020 are missing. Every universe document states this.
- **Imperfect name exclusions.** An ADR or fund whose name lacks the listed words can pass, so the owner reviews the member list. The first build found one (TSM), now excluded by symbol. Some ordinary companies with "Trust" in their name are excluded.
- **IEX volume only.** IEX volume is a small share of consolidated volume, so ranks reflect IEX activity.
- **Rebalance load.** A monthly rebalance at K = 10 can need up to 20 orders. The P2 risk policy must allow that (M10 §4.4).
- **No trading in P1.** Paper trading of S-MOM, the SELL-only rule, the sector cap and the account isolation are P2 work.
