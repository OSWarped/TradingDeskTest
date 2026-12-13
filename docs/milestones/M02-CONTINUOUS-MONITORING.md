# Milestone 02 — Continuous Market Monitoring

**Status: OWNER-APPROVED 2026-12-13, WITH ACCEPTED LIMITATIONS.** On 2026-12-13 the owner (OSWarped) approved Milestone 02 on the current operational storage (rollback journal `DELETE`, `synchronous=FULL`). M02-05 (reader/writer contention), M02-06 (storage capacity and budget) and the unattributed December 4 incident are accepted limitations, gated to the Operational Hardening milestone. The approval was given before the owner-run authenticated IEX stream verification, which remains `NOT_RUN_AWAITING_OWNER` and is scheduled for 2026-12-14. Any problem it finds is handled as a post-approval finding. The original independent review returned `REMEDIATION_REQUIRED`. See the [remediation record](M02-REMEDIATION.md) for both findings and the corrected behavior. Implementation is isolated on `feature/m02-continuous-monitoring` from approved M01.

## Protocol and lifecycle

The composition root wires a provider-neutral stream, market monitor, and store. Storage opens before the first connection attempt. The adapter uses the fixed IEX endpoint over TLS. It waits for Alpaca's connection acknowledgement, authenticates within the provider's 10-second window, validates authentication, and then sends explicit quote and trade subscriptions. Readiness requires acknowledgement of both exact symbol sets. Alpaca Basic permits up to 30 equities symbols. Use only one session with the same account and feed unless your entitlement permits more. [Alpaca protocol](https://docs.alpaca.markets/us/docs/streaming-market-data) · [Stock schemas](https://docs.alpaca.markets/us/docs/real-time-stock-pricing-data) · [Plan limits](https://docs.alpaca.markets/us/docs/about-market-data-api) · [Data FAQ](https://docs.alpaca.markets/us/docs/market-data-faq)

The connection, authentication, and subscription deadlines are separate. Authentication defaults to nine seconds. Ping/pong detects a half-open connection independently of quote activity. Transient losses, slow-client errors, and provider internal errors use bounded, jittered exponential backoff. An attempt closes before a replacement is opened. A ready session must last 60 seconds to reset the retry counter. Authentication, entitlement, connection-limit, unexpected upgrade, and subscription mismatches stop the loop. After a terminal failure or retry exhaustion, review the sanitized status and restart the process once the cause is resolved.

`ws` and its type declarations provide hard message-size and termination controls and configurable redirect handling. The native browser-compatible WebSocket API does not expose equivalent controls. SQLite uses Node.js 24's native synchronous API, which emits an experimental warning in 24.14.0. The used APIs are available across the existing Node.js 24 range. [Node globals](https://nodejs.org/download/release/v24.14.0/docs/api/globals.html#class-websocket) · [Node SQLite](https://nodejs.org/download/release/v24.14.0/docs/api/sqlite.html)

## Ingestion, identity, and gaps

JSON frames are capped at 256 KiB and 512 events. Wire response values stay inside the adapter. The JSON reviver retains original numeric tokens, UTC timestamps retain nine fractional digits, and unrequested symbols, unknown types, unreasonable future timestamps, and malformed frames are rejected. A malformed frame rejects all its observations and interrupts streaming. Zero quote sides become null. Trade corrections and cancel/errors are recognized separately. They mark the affected trade stream uncertain and clear queued history conservatively. A mixed correction and observation frame triggers reconnect. Full correction replay and reconciliation remain deferred.

Each normalized event has an internal UUID and a session correlation UUID. The trade dedupe key scopes the provider ID by provider, feed, symbol, tape, exchange, and UTC date. Alpaca documents a trade ID but does not guarantee global uniqueness in the cited schema. The quote key hashes observation time, both sides, sizes, exchanges, tape, and flags. Exact token representation is part of quote identity. Indistinguishable identical quotes may collapse, and different encodings of equivalent quote values may remain distinct. Deduplication survives restart while the observation identity remains retained.

The FIFO defaults to 10,000 observations and drains in batches of 100, one batch per event-loop turn. Overflow rejects the incoming batch, disconnects, discards pending observations, and records a gap with known loss bounds. Disconnects and interrupted process sessions also mark affected state uncertain. Current coverage resumes per symbol and channel only from the ready session and after the [post-gap eligibility boundary](M02-REMEDIATION.md#recovery-policy). Historical continuity remains unknown. Ineligible observations can be retained as history. Startup restores durable latest values as uncertain.

## Storage, conditions, and health

Schema version 3 is initialized transactionally or migrated in place from version 1 or 2. Observations and JSON payloads, latest state, sessions, gaps, known observation loss, condition state, and condition events use parameterized SQLite statements. Each observation retains its ingest-time eligibility decision independently of later session and gap pruning. Prices and precise timestamps use text. Fixed-width UTC fractions preserve chronological comparison. Observation insertion, eligibility, recovery, latest-state changes, condition arming, and condition events commit together. Unsupported versions and failed integrity checks fail startup. The SQL page cap defaults to 128 MiB. DELETE journaling with FULL sync protects commits subject to filesystem guarantees. The rollback journal can temporarily add disk usage above the database page budget. There is no WAL. Use one writer per database and plan external disk headroom.

Retention defaults to seven days from receipt. Periodic bounded pruning preserves latest state, unresolved gaps, active condition state and referenced observations. Eligible old condition events are pruned before their observations. Pruning frees pages for reuse rather than shrinking the database file. A write failure stops ingestion and reports degraded persistence. If the disk cannot accept a gap record, restart treats the interrupted session as uncertain.

Optional trade thresholds are diagnostic only. An initial strict side establishes a baseline, equality holds the previous side, and either strict crossing emits an event referencing its initiating observation. Trade gaps and startup disarm the persisted baseline so the next newer observation establishes a new one. A duplicate or late observation cannot fire a condition.

Periodic summaries separate process-local event, retry, and condition counters from queue depth, high-water mark, session uptime, readiness, persistence status, durable row counts, storage size, and per-channel freshness. Authentication secrets and wire payloads are excluded. Shutdown stops admission, commits at most one final batch, cancels the stream, and closes SQLite after socket cleanup. Additional uncommitted observations are discarded with the shutdown gap. Forced process termination can lose pending observations, while committed data is recovered from SQLite. Native signal verification and external supervision remain deployment requirements.

## Configuration, diagnostics, and evidence

See the [README](../../README.md#continuous-monitoring) and `.env.example`. Defaults differ from the proposal for authentication and database location. Runtime databases live under ignored `runtime-data/`. The read-only inspection command accepts a custom path. Git attributes keep project text LF across Windows and Linux.

The owner-run diagnostic uses an isolated temporary database and requires both a quote and a trade to commit. A subscribed connection with insufficient data is inconclusive. Status is **`NOT_RUN_AWAITING_OWNER`**. Automated tests inject sockets and synthetic credentials. File-backed tests cover normal reopen, interrupted sessions, persisted provenance, duplicate suppression, rollback, pruning, SQLite capacity and verified synthetic observation commits. Verification runs on Windows with Node.js 24.14.0. Authenticated payload compatibility, real market throughput, Debian signals, and production supervision remain unverified.

The original implementation passed all six quality gates with 117 tests across 11 files, including the 78 approved baseline tests. See the [remediation verification](M02-REMEDIATION.md#verification) for the current suite.

### After-hours synthetic diagnostic

`npm run verify:stream:test` uses the official always-available `wss://stream.data.alpaca.markets/v2/test` endpoint, authenticates with the configured Alpaca paper key pair, and requires acknowledgement of exactly the `FAKEPACA` quote and trade subscriptions. The test adapter shares handshake, reconnect, redirect, and frame validation controls with IEX. The official example shows synthetic quotes and the protocol also documents a `FAKEPACA` trade subscription. Success requires both channels to produce committed data within the configured window. [Alpaca WebSocket documentation](https://docs.alpaca.markets/us/docs/streaming-market-data)

The diagnostic labels all observations with feed `test`, reuses the bounded queue and schema-v3 SQLite writer, disables conditions, and rejects operational inputs at the synthetic database boundary. Normal configuration and the operational store reject the reserved synthetic symbol and feed as applicable. A unique temporary database is created independently of `MARKET_DB_PATH`, read for durable counts after closure, and removed during normal cleanup. Forced termination can leave a synthetic temporary directory. Do not import those files into market or research datasets.

The sanitized result separates authentication, subscription, synthetic persistence, and actual IEX verification. With the 60-second default window, committed synthetic observations can be `HISTORY_ONLY` under the unchanged recovery guard. Exit 0 means both synthetic channels committed observations, exit 2 means the stream subscribed but the sample was incomplete, and exit 1 means failure. The implementation and independent review used injected sockets. The owner-run result below is separate authenticated evidence.

### Owner-executed authenticated synthetic verification

**Authenticated synthetic test stream: `VERIFIED`.** On 2026-12-03 the owner ran `npm.cmd run verify:stream:test` with `STREAM_DIAGNOSTIC_WINDOW_MS=180000` and removed the override afterward. The diagnostic exited with code 0.

| Confirmed field                                         | Value                              |
| ------------------------------------------------------- | ---------------------------------- |
| `testStreamStatus`                                      | `VERIFIED`                         |
| `testStreamAuthenticated` / `testStreamSubscribed`      | `true` / `true`                    |
| `syntheticObservationsReceived`                         | 72                                 |
| `syntheticPersistenceHealthy`                           | `true`                             |
| `committedSyntheticQuotes` / `committedSyntheticTrades` | 36 / 1, totaling 37                |
| `finalConnectionState`                                  | `STREAMING`                        |
| `symbol` / `feed`                                       | `FAKEPACA` / `test`                |
| `dataSource`                                            | `SYNTHETIC_TEST_STREAM`            |
| `actualIexVerification`                                 | `NOT_PERFORMED_BY_TEST_DIAGNOSTIC` |

The received count is the run's observation callbacks plus known discards surfaced by the adapter, excluding counted rejected observations. The committed counts come from rows in the isolated SQLite database after the monitor stops. The output does not itemize the 35-observation difference. Duplicate suppression is possible, as are known discards during overload, reconnect, corrections, or shutdown. The captured result does not establish the cause. The copied eligibility fragment included counts of 14 and 23 without reliable labels. The breakdown remains unverified.

In a separate owner-executed 180-second rerun on 2026-12-03, the process again exited with code 0. The owner parsed the saved JSON and confirmed 15 `HISTORY_ONLY` and 23 `STATE_ELIGIBLE` observations, totaling 38 retained synthetic rows. These counts belong to the rerun. The first run's eligibility breakdown and the reason for its received-to-committed difference remain unverified.

**Actual IEX streaming: `NOT_RUN_AWAITING_OWNER`.** Trusted-state recovery against actual market observations has not been verified operationally. The synthetic result establishes authenticated test connectivity and synthetic quote and trade persistence. The actual IEX gate and explicit owner approval remain pending.
