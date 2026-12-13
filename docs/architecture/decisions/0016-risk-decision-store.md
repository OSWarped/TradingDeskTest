# ADR 0016: Risk decision persistence

- Status: Accepted with open findings (M04 owner acceptance 2026-12-12, effective on M02 approval; M04R-01 and M04R-02 open)
- Date: 2026-12-12

## Decision

Persist risk decisions in a separate SQLite database (M04 owner selection (k)). It is opened by `src/infrastructure/risk/sqlite-decision-store.ts` with `node:sqlite`.

- **Durability:** journal mode `DELETE`, `synchronous=FULL`, `trusted_schema=OFF`. There is no WAL. The store is unrelated to the monitor database and to the paused ADR 0010 storage track. It refuses a path with `-wal` or `-shm` sidecars and any path that is not a regular file.
- **Location.** The required key `RISK_DECISION_DB_PATH` names a `.db` file. Its real path (after resolving junctions) must lie outside `C:\TradingDesk\Data` and `D:\TradingDesk\Data` and must differ from `MARKET_DB_PATH`. Tests use temporary directories only. Open finding M04R-01: the check does not yet refuse `\\?\` or `\\.\` device prefixes or path segments ending in a dot or space, which can still resolve inside those roots.
- **Budget.** `RISK_DECISION_DB_MAX_MIB` (64) is enforced with `max_page_count`. When the budget would be exceeded the insert fails, the service returns `REJECTED`/`DECISION_NOT_RECORDED`, and the service becomes degraded.
- **Retention.** Decisions older than `RISK_DECISION_RETENTION_DAYS` (365) are deleted in batches of at most 500 before each evaluation. A write transaction happens only when something has expired. The recorded horizon only moves forward. Open finding M04R-02: a forward wall-clock jump therefore deletes records that are still inside the retention window.
- **Append-only, enforced by triggers:**
  - decisions cannot be updated, and can be deleted only below the recorded horizon;
  - owner actions cannot be updated or deleted;
  - the risk-state row cannot be deleted.
  - Arming, or clearing the kill-switch latch, requires an owner-action row written in the same instant.
- **Atomicity.** The store reads state, the evaluation runs, and the record and its effects (peak, latch) are appended, all in one `BEGIN IMMEDIATE` transaction. An approval is returned only after `COMMIT`.
- **Integrity.** Each record stores:
  - the canonical proposal and snapshot;
  - the snapshot digest and configuration hash;
  - reason codes and computed values as exact decimal strings;
  - a record hash over all of these.
    `verifyStoredDecision` checks the record hash and the snapshot digest.
- **Owner control.** The ports are split:
  - The evaluation port (`openRiskDecisionStore`) cannot arm the component or clear the latch.
  - The owner port (`openRiskOwnerControl`) is composed only into the owner-invoked `npm run risk:control` command. That command requires `--actor`, `--reason` and `--confirm`. Arming or re-arming records an owner action and resets the peak.

## Consequences

Account values are stored only in decision records and never logged. Logs carry the decision id, proposal id, outcome, reason codes and coarse failure categories. A write failure makes the service degraded, and it refuses all proposals until restart. The database is single-writer: it uses `BEGIN IMMEDIATE` with no busy timeout, so contention fails closed.
