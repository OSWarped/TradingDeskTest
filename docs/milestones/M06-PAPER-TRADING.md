# Milestone 06 — autonomous paper trading

**Status: IMPLEMENTED, AWAITING QUALITY-GATE COMPLETION, OPTIONAL OWNER-OBSERVED PAPER VERIFICATION, INDEPENDENT REVIEW AND OWNER ACCEPTANCE.**

## Authorized scope

The owner authorized M06 on 2026-12-15 from `d3f7212` on `feature/m06-paper-trading`. It runs S-TREND on SPY with SMA100 through the recorded M04 risk decision, a separate deterministic execution authorization, a durable execution request and an idempotent Alpaca paper LIMIT/DAY order. It is owner-run once per trading day, at least 15 minutes after the open and 60 minutes before the close.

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

## Verification

Tests use fake transports, injected times and temporary SQLite databases. They make no network calls and require no credentials or real account. Final gate results, defect-variant probes, optional V1 evidence and independent-review disposition must be added truthfully before owner acceptance.
