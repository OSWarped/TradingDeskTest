# Milestone 00 remediation

The original independent review returned `REMEDIATION_REQUIRED`. After remediation, independent reverification returned `APPROVAL_RECOMMENDED_WITH_DEFERRED_ITEMS` and verified all six findings and the event provenance concern as resolved. The owner approved Milestone 00 on 2026-12-03 with the [documented deferred items](../DEFERRED_ITEMS.md). No blocking defects remain.

| Finding | Severity | Original behavior                                                              | Correction and regression evidence                                                                                                                                                                                                   |
| ------- | -------- | ------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| M00-01  | High     | Early stop cached a rejection and stranded a running host.                     | The single-use host coordinates stop with startup. Host tests hold an initializer open and check repeated requests, failure, terminal states, and heartbeat suppression.                                                             |
| M00-02  | High     | A failing disposer skipped remaining resources and could mask startup failure. | Cleanup attempts every initialized resource once in reverse order and aggregates failures. Host tests verify multiple failures, ordering, duplicate stops, and preservation of the startup cause.                                    |
| M00-03  | High     | The watchdog only set the eventual exit code and could be skipped.             | A referenced watchdog forces process exit with code 1. Child-process tests confirm watchdog cancellation, coalesced signal requests, and termination with a stalled disposer and live timer. The parent enforces a separate timeout. |
| M00-04  | Medium   | Values beyond the timer limit were accepted and coerced by Node.js.            | Both fields enforce integral milliseconds in the supported range. Boundary and invalid-input tests cover each field.                                                                                                                 |
| M00-05  | Medium   | The declared minimum fell below pinned development dependency requirements.    | The manifest, lock-file metadata, README, and runtime ADR specify Node.js 24 LTS. The pinned engine declarations were inspected and gates were run on 24.14.0.                                                                       |
| M00-06  | Low      | Raw error text could contain sensitive data.                                   | Logging retains fixed diagnostics and safe error summaries. Child-process tests use synthetic values in messages, stacks, causes, aggregate members, credential fields, and invalid startup configuration.                           |

Application events and market data events now expose branded event IDs. Proposal provenance uses the same brand. A type test verifies separation from correlation IDs.

## Verification

Formatting, lint, type checking, tests, production build, and the combined check passed on Windows with Node.js 24.14.0. The suite has 21 tests in five files, including five child-process tests covering startup, heartbeat, graceful shutdown, forced exit, invalid configuration, LIVE rejection, and safe logging.

The child processes invoked registered signal handlers using JavaScript events. Native Debian/systemd signal verification remains required before unattended deployment. The watchdog depends on a responsive event loop. Provider integration, durable provenance, financial risk controls, and monetary enforcement remain deferred.
