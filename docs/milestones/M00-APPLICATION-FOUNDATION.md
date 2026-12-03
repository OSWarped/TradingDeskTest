# Milestone 00 — Application Foundation

## Objective and scope

Establish a portable, executable TypeScript foundation: toolchain, validated paper-only configuration, structured logging, composition root, lifecycle/heartbeat/shutdown, minimal domain contracts, automated tests, and governing documentation.

Out of scope are brokerage/OpenAI/market-data integrations, functional agents, strategies, backtesting, portfolio accounting, risk calculations, order execution, persistence, dashboard/authentication, distributed systems, and production automation.

## Implementation tasks and acceptance criteria

- [x] Strict TypeScript ESM project and npm commands.
- [x] Runtime configuration rejects non-paper mode.
- [x] Structured logging and secret-field redaction.
- [x] Testable guarded lifecycle, heartbeat, resource cleanup, and signal host.
- [x] Provider-neutral proposal, risk, and execution vocabulary.
- [x] Unit/integration tests without external dependencies.
- [x] Charter, architecture, ADRs, roadmap, agent policy, and README.
- [x] Owner review and approval.

Acceptance requires dependency installation, passing format/lint/type/test/build gates, demonstrated process startup/heartbeat/shutdown, no secrets, and no actual trading functionality.

## Verification results

The results below describe the initial implementation. The independent review required remediation. See [M00 remediation](M00-REMEDIATION.md) for the current verification record and finding resolutions.

- `npm run format:check` — passed.
- `npm run lint` — passed.
- `npm run typecheck` — passed.
- `npm test` — passed: 3 files, 9 tests.
- `npm run build` — passed.
- `npm run check` — passed as the combined quality gate.
- `node dist/main.js` with a 100 ms test interval — observed `STARTING`, `RUNNING`, and repeated heartbeat logs. Graceful host shutdown and timer/resource cancellation passed automated tests. The Windows harness could not deliver a catchable POSIX signal to its child process, so process-level signal delivery remains to be rechecked on Debian/systemd when deployment work is authorized.
- `npm audit` during installation — 0 vulnerabilities reported.

These results were recorded on 2026-12-03 and do not constitute owner approval.

## Outstanding issues and owner approval

**Status: APPROVED.** The owner granted approval on 2026-12-03 following completion of the initial implementation, independent verification, remediation, and independent reverification. The original review required remediation. Reverification confirmed all six findings and the event provenance concern were resolved. All six quality gates passed, with 21 tests across five files. No blocking defects remain. The owner accepted the requirements in the [deferred-items register](../DEFERRED_ITEMS.md) subject to their resolution gates.
