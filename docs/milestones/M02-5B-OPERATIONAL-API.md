# M02.5B Application API and operational frontend

**OWNER_APPROVED** on 2026-12-03. See the [combined review and approval record](M02-5AB-REMEDIATION.md) for evidence and scope.

The isolated command center worktree uses approved M01 commit `08b795ccd9e99b98d3e920c92ed9ea319a8014bf`. M02 approval and actual IEX streaming verification are pending. The API exposes that monitoring capability as unavailable. The browser never opens SQLite or combines fixtures with operational results.

## Run locally

Use Node 24 and run these commands from the Command Center worktree.

```powershell
npm.cmd ci
npm.cmd run api
```

In a second terminal run `npm.cmd run dev:web -- --port 4173 --strictPort`. Open `http://127.0.0.1:4173` and select **Show operational**. Without provider configuration, Diagnostics still reports runtime information. Optionally run the original API-free host with `npm.cmd run dev`; the API process already starts the application host, so a second backend process is unnecessary.

For owner-run authenticated verification, set `BROKERAGE_PROVIDER=ALPACA`, `MARKET_DATA_PROVIDER=ALPACA`, `EXECUTION_MODE=PAPER`, and `ALPACA_DATA_FEED=iex` in the API terminal. Supply the existing paper credentials through that terminal's environment using the owner's secret-management process. Keep credentials out of Vite and browser storage. Start the API and manually inspect Command Center, Portfolio, the market clock, and a historical range in Market Monitor. Compare against the owner's paper account and source observations. The owner-authenticated evidence is preserved in the combined review and approval record.

For a local compiled check run `npm.cmd run build`, then `node dist/main.js --api` and, in another terminal, `npm.cmd exec vite -- preview --host 127.0.0.1 --port 4173 --strictPort`. Vite preview is a local verification server. External exposure requires separate owner approval, authentication and authorization, TLS and a reviewed same-origin deployment. Browser lifetime has no effect on the backend process.

## Endpoints

All routes use GET under `/api/v1/`. Successful envelopes carry a mode and UTC refresh timestamp.

| Route                                   | Data                                                                                                               |
| --------------------------------------- | ------------------------------------------------------------------------------------------------------------------ |
| `health`                                | API process response                                                                                               |
| `capabilities`                          | Configured M01 providers and explicit M02 unavailable state                                                        |
| `system/status`                         | Version, Node version, platform, uptime, resident memory, paper mode                                               |
| `brokerage/account`                     | Currency, equity, cash, buying power                                                                               |
| `brokerage/positions`                   | Symbol, side, quantity, market value, unrealized P/L                                                               |
| `market/clock`                          | Session state and timestamps                                                                                       |
| `market/quotes`, `market/trades/latest` | One symbol, IEX feed and source times                                                                              |
| `market/bars`                           | One symbol, four approved timeframes, UTC range up to 31 days, up to 200 provider bars and bounded next-page token |

API composition uses the existing lifecycle and injects the same approved provider interfaces. Native Node HTTP avoids adding Fastify for a small fixed GET surface. Shared Zod contracts validate queries, select response fields, and validate browser responses. The API caps concurrent handlers at eight, connections at 32, returned positions at 500, and provider request signals at eight seconds. The browser uses a same-origin loopback proxy, coalesces in-flight refreshes, cancels obsolete requests, and retries visible account/runtime snapshots at 60-second intervals with bounded backoff. Market queries are explicit. The chart uses numeric coordinates for display only and preserves original prices and volume in labels. It renders only returned bars.

The API also limits provider-backed route admission to 30 requests per process minute. The existing provider transport still governs retry and destination policy.

Demonstration uses fictional fixtures. Sandbox drafts and feedback stay in versioned browser storage. Operational mode consumes the API and reports failures explicitly. Future M02 monitoring and M03 research require owner authorization, approved backend contracts, and verified evidence. SSE should be considered when M02 introduces approved update sources. Sandbox persistence has a future repository boundary, with no authoritative write route.

Run `npm.cmd run check` for formatting, lint, types, tests and both builds. Automated verification uses synthetic providers.
