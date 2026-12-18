# M10 P1 report: a 50-stock list and a momentum backtest

**Date:** 2026-12-18 · **Branch:** `feature/m10-multi-stock` at `6d8e304` · **Status:** P1 accepted by the owner on 2026-12-18 as working tooling. The holdout was left unused by owner decision.

## Bottom line

P1 works as a tool, and the strategy it tested does not.

- **The tool works.** The project can now pick a fixed list of 50 US stocks by a written rule, download their history, and backtest a strategy that holds the strongest 10. Two independent reviews found no blocking problems.
- **The strategy does not.** On the development period (October 2020 to November 2024), the momentum strategy S-MOM lost money under the Stage 2 risk rules: **−20.2%**, while simply holding SPY made **+85.2%**. Adding a "go to cash when SPY is weak" check didn't fix it (−15.6%).
- **Recommendation.** Don't run the one-time holdout test on S-MOM, and don't start P2 paper trading with it. Accept P1 as working tooling that can be reused for other strategy ideas.

## What P1 built

| Piece                          | What it does                                                                                                                                                                                                                                                                                           |
| ------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Stock-list rule U1 (version 2) | Ranks active NYSE and NASDAQ common stocks by average daily dollar volume over the 60 trading days ending 2020-10-23 and keeps the top 50. It excludes funds, ADRs (including TSM by name), warrants and preferred shares, stocks under $5 and short histories, and keeps one share class per company. |
| `universe:build`               | Owner-run, read-only. Lists the stocks from Alpaca's paper account endpoint and writes a fingerprinted (hashed) list file.                                                                                                                                                                             |
| `backtest:fetch --universe`    | Downloads daily prices for the list plus SPY, and prints the list's fingerprint.                                                                                                                                                                                                                       |
| Strategy S-MOM (version 5)     | On the first trading day of each month, ranks stocks by their 6-month return, skipping the latest month, and holds the top 10 at 10% each. It allows up to 3 missing price days. An optional SPY trend check is off by default.                                                                        |
| Safety                         | No order path was added. Nothing in risk, execution, the SPY trade cycle or M07 scorekeeping changed.                                                                                                                                                                                                  |

## The 50 stocks

AAPL, ADBE, AMD, AMGN, AMZN, BA, BAC, BKNG, BRK.B, C, CHTR, COST, CRM, CSCO, CVX, DIS, DOCU, FDX, FIS, FISV, GOOGL, HD, INTC, JNJ, JPM, LOW, LRCX, LULU, MA, MELI, META, MSFT, NFLX, NOW, NVDA, PTON, PYPL, QCOM, SHOP, TMO, TSLA, TWLO, UNH, UNP, V, VZ, W, WMT, XYZ, ZM.

- **How the list was settled.** The first build included TSM, an ADR the name filter missed, and both Alphabet share classes. Your review led to Amendment 02 (rule version 2), and LULU and FISV took their places.
- **Picked as of 2020.** The list was ranked on 2020 data, not today's, so it includes stocks that later fell hard (ZM, PTON, DOCU, W). That makes the test fairer.
- **Survivorship bias.** Only companies still listed today could be screened. Ones that disappeared since 2020, such as Twitter, are missing, which flatters any result.

## Data

- **Source:** daily prices from Alpaca's free IEX feed, adjusted for splits and dividends.
- **Range:** 2020-07-27 (IEX's earliest date) to 2026-11-30. Prices from 2024-12-01 on are held back for the holdout.
- **One gap:** IEX has no prices for NYSE-listed stocks on 2021-10-25. That's why S-MOM allows 3 missing days (Amendment 03).
- **Warm-up:** the strategy needs about 7 months of history, so its first picks were in March 2021.

## Results (development period only)

Starting with $100,000. The Stage 2 policy rules are:

- 10% maximum per stock and a 5% cash reserve;
- at most 12 positions;
- a 2% daily-loss halt;
- a 15% drawdown kill switch that never re-arms.

| Run                                                           | End value | Return     | Worst drop | Notes                          |
| ------------------------------------------------------------- | --------- | ---------- | ---------- | ------------------------------ |
| **S-MOM, as signed** (`6314c4ac6b49548c`)                     | $79,825   | **−20.2%** | 26.0%      | Kill switch latched 2022-02-04 |
| S-MOM + SPY trend check (`20679a3256ea7a07`)                  | $84,414   | −15.6%     | 19.6%      | Kill switch latched 2022-01-20 |
| Diagnostic: S-MOM, kill switch off (`b53df426ef23a19b`)       | $115,325  | +15.3%     | 34.2%      | Not a Stage 2 result           |
| Diagnostic: trend check, kill switch off (`1e6b604cdc37475f`) | $95,115   | −4.9%      | 33.3%      | Not a Stage 2 result           |
| Buy and hold SPY                                              | $185,184  | +85.2%     | 24.3%      | Benchmark                      |

Counting only from March 2021, when the strategy started picking, the comparison is no better. S-MOM made +15.3% without the kill switch; SPY made +67.2%.

### What happened

1. **March to November 2021:** about break-even, holding that year's leaders such as TSLA, ZM, PTON and MELI.
2. **November 2021 to February 2022:** fast-growth stocks fell sharply while SPY was still near its highs. Momentum was holding exactly those stocks, so the account fell 15% and the kill switch latched.
3. **After that:** the kill switch blocked every order. The account ended in cash at about $80,000 and missed the 2023–2024 recovery.
4. **Without the kill switch** the strategy recovered, but its worst drop (34%) was deeper than SPY's (24%), and it still trailed SPY by a wide margin.

### Why the trend check didn't help

- **It came too late.** SPY didn't close below its 100-day average until 2022-01-19, after the momentum stocks had already fallen.
- **It switched in and out too often.** In 2022 it moved in and out several times and lost money on the round trips.

### What this teaches

- **Momentum can turn fast.** It does well while leaders keep leading, and badly when the market rotates away from them, as it did in late 2021.
- **A latched kill switch limits the loss but also stops recovery.** That trade-off is deliberate in the Stage 2 rules. Here it held the loss to about 20%.
- **Holding SPY was hard to beat.** These four years were strong for the index. A strategy has to beat holding it, not just make money.
- **The test is short.** Four years with one sharp rotation is a small sample. These results don't prove momentum never works; they show this setup didn't work here.

## Verification

- **Tests:** `npm run check` passes at `6d8e304`, with 1,009 passed and 100 skipped. That's 156 more than the baseline at `a221696` (853 passed).
- **Deliberate breaks:** 28 in all, each caught by the tests, with the code restored afterwards.
- **Independent review at `e74b5f3`:** no blocking findings, with one major and six minor or nit findings. All were fixed or settled by Amendment 03.
- **Re-review at `3c7f497`:** no blocking findings and four minor or nit findings, fixed in `6d8e304`.
- **Reproducibility:** both reviewers and this session re-ran the main backtests offline from committed code and got identical results.
- **Evidence:** test logs, break-test logs and both review reports are in `%TEMP%\td-m10-evidence`.

## Authorization trail

- **Stage 2 authorization (M10):** signed 2026-12-18.
- **Amendment 01:** start P1 now; P2 waits for the M07 merge.
- **Amendment 02:** stock-list rule version 2.
- **Amendment 03:** allow 3 missing days (G-3); trend check kept but off (T-KEEP-OFF); development runs accepted (R-ACCEPT); batch download and file name accepted (D-ACCEPT).

## Decisions for the owner

1. **Holdout test.** Recommended: **don't run it on S-MOM.** It can be used only once, and the development result already rules S-MOM out for P2. Keep it for a strategy that first does well on the development period.
2. **Accept P1.** Recommended: **accept it as working tooling.** That covers the stock list, the data download and the backtests. Accepting P1 says nothing about whether S-MOM is profitable.
3. **P2 (paper trading many stocks).** Recommended: **don't start P2 with S-MOM.** P2 still needs M07 merged and your separate go-ahead. A different strategy idea can be tested with the P1 tooling first. Any new strategy or rule change needs its own amendment and development run before the holdout.

Your live paper trading stays as it is: SPY with the 100-day trend rule, unaffected by M10.

## Owner decision

On 2026-12-18 the owner (OSWarped) accepted P1 as working tooling and left the holdout unused, directing in the working session: "accept P1 and leave the holdout unused". Decisions 1 and 2 were taken as recommended. On decision 3, P2 has not started and S-MOM is not approved for it.
