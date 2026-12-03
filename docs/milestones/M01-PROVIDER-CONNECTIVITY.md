# Milestone 01 — Brokerage and market data connectivity

**Status: APPROVED.** The owner approved Milestone 01 on 2026-12-03 with the [documented deferred items](../DEFERRED_ITEMS.md). The milestone delivers optional read-only brokerage and US equities data readers. The approved starting point was `ecfeee1e230760471969214a3398eaaeb3393308` (`m00-approved`).

## Capabilities and sources

| GET endpoint                             | Output                                                                                       | Reference                                                                                                                                                                                                                                                |
| ---------------------------------------- | -------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Paper `/v2/account`                      | Status, currency, cash, equity, portfolio value, buying power, and restriction flags         | [Account reference](https://docs.alpaca.markets/us/reference/getaccount-1), [account fields](https://docs.alpaca.markets/us/docs/account-plans)                                                                                                          |
| Paper `/v2/positions`                    | Positions with symbol, side, quantity, average entry price, market value, and unrealized P/L | [Positions reference](https://docs.alpaca.markets/us/reference/getallopenpositions), [position example](https://docs.alpaca.markets/us/docs/position-average-entry-price-calculation)                                                                    |
| Paper `/v2/clock`                        | UTC provider time, open state, next open and close                                           | [Clock reference](https://docs.alpaca.markets/us/v1.1/reference/getclock-1)                                                                                                                                                                              |
| Data `/v2/stocks/{symbol}/quotes/latest` | Bid and ask prices and sizes, source and timestamps                                          | [Single-symbol quote](https://docs.alpaca.markets/us/reference/stocklatestquotesingle-1)                                                                                                                                                                 |
| Data `/v2/stocks/{symbol}/trades/latest` | Trade price and size, source and timestamps                                                  | [Single-symbol trade](https://docs.alpaca.markets/us/reference/stocklatesttradesingle-1)                                                                                                                                                                 |
| Data `/v2/stocks/bars`                   | Single-symbol OHLCV page and opaque continuation token                                       | [Historical bars](https://docs.alpaca.markets/us/reference/stockbars), [FAQ response examples](https://docs.alpaca.markets/us/docs/market-data-faq), [official field mapping](https://github.com/alpacahq/alpaca-py/blob/master/alpaca/data/mappings.py) |

The versionless clock reference was inaccessible. Alpaca's versioned official reference supplied the route and response fields. The bars page was supplemented with Alpaca's FAQ and official SDK field mapping. The implementation uses the fixed origins and API key headers described in [paper trading](https://docs.alpaca.markets/us/docs/paper-trading), [authentication](https://docs.alpaca.markets/us/docs/authentication), and [market data](https://docs.alpaca.markets/us/docs/about-market-data-api).

## Boundaries and limits

- Configure either reader independently using `NONE` or `ALPACA`. Enabled readers require a complete paper key pair. `iex` is the only supported feed. See the README for setup.
- Route only the six listed GET operations to the fixed HTTPS origins. Reject redirects and discard error bodies. Paper credentials can have permissions beyond the operations implemented here.
- Bound each operation to 100–15,000 ms total (default 5,000) and 0–3 retries (default 2). Retry transient network errors and selected HTTP 5xx or 429 responses with bounded jitter. Respect Retry-After and Alpaca rate-limit reset on 429 or 503. Return the failure when the suggested delay exceeds two seconds or the remaining budget. Alpaca's market-data 403 is ambiguous, so the adapter reports authorization or entitlement without parsing the error body.
- Cap bodies at 2 MB and historical pages at 500 bars. Accept explicit start/end and one of `1Min`, `5Min`, `1Hour`, or `1Day`. Pass an opaque continuation token with the same request to retrieve one further page. The adapter performs no automatic page accumulation.
- Bid or ask price zero indicates an absent side. Null latest payloads and empty bar pages remain absent data. The latest trade and historical close remain distinct values. Observed time and receipt time are separate, and the caller determines freshness.
- Preserve broker decimal strings. Convert market JSON numeric tokens to their original strings using Node.js reviver source text, including exponent notation where present. Validate token types and syntax. The app preserves digits returned on the wire and cannot recover precision lost upstream. Scale, rounding, arithmetic and broader monetary enforcement remain DI-05 work.
- DI-03 coverage includes schemas for consumed provider data and tests for malformed prices, timestamps, and page sizes. DI-04 coverage includes private credential handling, fixed diagnostics, rejected redirects, and synthetic checks for secret-bearing responses, headers, and exception causes. These controls remain requirements for future adapters.

## Verification and approval

The initial implementation completed with 52 tests. Independent verification returned `REMEDIATION_REQUIRED` for historical bar semantics. After remediation, independent reverification verified M01-01 as resolved and returned `APPROVAL_RECOMMENDED_WITH_DEFERRED_ITEMS`. All six quality gates and all 78 tests across eight files passed, including the 21 M00 regression tests. No blocking defects remain. See [M01 remediation](M01-REMEDIATION.md) for the regression evidence.

On Windows with Node.js 24.14.0, formatting, lint, type checking, tests, production compilation, and the combined check passed. All 52 tests across seven files passed, including the 21 baseline tests. Verification used mocked fetch, synthetic credentials, fixture JSON, and subprocess checks of the host. The suite covers disabled startup, initialization rollback, request and retry cancellation, routing, credentials, provider failures, and boundary validation.

### Owner-executed authenticated diagnostic

Authenticated connectivity status is **`VERIFIED`**. On 2026-12-03, the owner ran `npm.cmd run verify:alpaca` locally against the actual Alpaca Paper Trading and IEX market data APIs. The following output is owner-provided evidence from that authenticated request sequence, separate from the mocked automated tests.

```json
{
  "account": "validated",
  "positionCount": 0,
  "marketOpen": false,
  "symbol": "SPY",
  "feed": "iex",
  "quoteObservedAt": "2026-12-03T21:00:00.012220738Z",
  "tradeObservedAt": "2026-12-03T20:59:59.912252414Z",
  "barCount": 5,
  "moreBarsAvailable": true
}
```

The successful run exercised all six authorized read-only endpoints. Native Debian/systemd verification remains a deployment gate. This milestone introduces no order or account mutation path, monitoring loop, or financial calculations.
