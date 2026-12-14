# ADR 0016: Risk decision persistence

- Status: Accepted with an owner-accepted known limitation (M04 owner acceptance 2026-12-12, effective on M02 approval). M04-R1 (2026-12-12) closed M04R-01 to M04R-05 after independent verification. M04-R2 (2026-12-12) closed M04R1R-01 to M04R1R-03 after independent verification. The owner accepted M04R2R-01 as a known limitation on 2026-12-13 (`\??\` real-path results are not refused; not reachable in production), and the `\??\` wording below was corrected (M04R2R-02).
- Date: 2026-12-12

## Decision

Persist risk decisions in a separate SQLite database (M04 owner selection (k)). It is opened by `src/infrastructure/risk/sqlite-decision-store.ts` with `node:sqlite`.

- **Durability:** journal mode `DELETE`, `synchronous=FULL`, `trusted_schema=OFF`. There is no WAL. The store is unrelated to the monitor database and to the paused ADR 0010 storage track. It refuses a path with `-wal` or `-shm` sidecars and any path that is not a regular file.
- **Location.** The required key `RISK_DECISION_DB_PATH` names a `.db` file on a local drive path. Tests use temporary directories only.
  - **Refused forms (M04-R1, M04R-01):** device and namespace prefixes (`\\?\`, `\\.\`, `\??\`, in any separator spelling); UNC and network paths; any path segment ending in a dot or a space; any `:` other than the drive colon (NTFS alternate data streams); and segments named after reserved DOS devices (`CON`, `PRN`, `AUX`, `NUL`, `COM1`–`COM9`, `LPT1`–`LPT9`, any case and extension). `.` and `..` navigation segments are allowed and are resolved before comparison.
  - **Roots.** Both the lexical path and the real path of the nearest existing ancestor (resolving junctions and symlinks) are compared case-insensitively, with separators normalized and trailing dots and spaces stripped per segment as Win32 does. Neither may lie in `C:\TradingDesk\Data` or `D:\TradingDesk\Data`.
  - **Resolved path (M04-R2, M04R1R-02).** The real path is re-checked after resolution. If a mapped drive, junction or symlink resolves to a UNC or network path, or to a `\\?\` or `\\.\` device or namespace form, the path is refused. **Known limitation (M04R2R-01, owner-accepted 2026-12-13):** a real-path result in the `\??\` form is not refused, because `path.resolve` rewrites it to a drive-relative path before the check. `realpathSync.native` does not return `\??\` forms, so this is not reachable in production. A `\??\` prefix in the configured value itself is still refused.
  - **Market database.** The path must differ from `MARKET_DB_PATH` after the same normalization. If `MARKET_DB_PATH`, or its resolved real path, uses a `\\?\` or `\\.\` device or namespace form or a UNC form, equality cannot be judged and the check refuses. A resolved `\??\` form is not refused (M04R2R-01). The monitor's own handling of `MARKET_DB_PATH` is unchanged.
  - **Not refused in `MARKET_DB_PATH` (M04-R2 selection K2):** alternate-data-stream and reserved device-name forms. The M04-R1 review judged this not a defect, because a named stream does not alias the main data stream.
  - **What is tested:**
    - every refused form above, on the raw value;
    - the resolved-path re-check, using an injected real-path double: for the decision path, `\\localhost\C$\…`, `\\?\UNC\`, `\\?\GLOBALROOT\`, `\\.\`, `//server/share` and `\??\C:\x` results (the last is refused by the stray-colon rule, not the namespace check); for the market path, `\\localhost\C$\…`, `\\?\UNC\`, `\\?\GLOBALROOT\` and `\\.\` results;
    - junction resolution for the market comparison, using a real directory junction in a temp tree;
    - the roots check through a real junction, with the double reporting the junction target as an operational root (selection J1), so no test touches a real root.

    Nothing outside this list is claimed. 8.3 short names are not refused.
- **Budget.** `RISK_DECISION_DB_MAX_MIB` (64) is enforced with `max_page_count`. When the budget would be exceeded the insert fails, the service returns `REJECTED`/`DECISION_NOT_RECORDED`, and the service becomes degraded. On open, the effective `max_page_count` is read back. If the database is already larger than the configured budget, SQLite would silently raise the limit, so opening is refused with category `budget` (M04-R1, M04R-03). Records are never truncated to fit.
- **Retention (M04-R1 selection R1, M04R-02).** Decisions older than `RISK_DECISION_RETENTION_DAYS` (365) are deleted in batches of at most 500 before each evaluation. A write transaction happens only when something has expired.
  - Age is measured from a stored **trusted instant** (`meta.trusted_now_ns`), never from the raw wall clock. A decision advances it, never backward and in the same transaction as the record, only when the independent market clock input corroborates the evaluation instant: the clock observation is no older than `RISK_CLOCK_MAX_AGE_SECONDS` and no further ahead than `RISK_FUTURE_TOLERANCE_SECONDS`.
  - **The value written** (M04-R2 selection A3, M04R1R-01) is `min(host instant, clock observation)`. With a correct provider clock input, the trusted instant therefore never exceeds the true time. A host clock that runs behind only lengthens retention.
  - **Forward host-clock errors:**
    - An error larger than the staleness window is not corroborated, so it never moves the horizon.
    - A smaller error is corroborated, but the provider clock caps the value written, so the error cannot carry the horizon forward either.
    - In both cases, with a correct clock input, no record younger than retention is deleted.
    - The decision is still recorded with its raw host timestamp. A record stamped in the future is kept until the trusted horizon passes it.
  - Until the first corroborated decision nothing is pruned. While no corroborated decision occurs, storage grows toward the budget, which fails closed.
  - Limits: a simultaneous jump of the host clock and of the provider clock input cannot be detected. A record stamped in the past by a backward jump expires according to its own timestamp.
  - The horizon recorded for the retention trigger (`prune_before_ns`) still only moves forward.
- **Schema.** Version `m04-risk-decisions-v2` (adds `trusted_now_ns`). A database with any other version, including v1, is refused with category `schema` and left unmodified (M04-R1 selection M1). The owner archives or deletes a v1 file manually.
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
  - The owner port (`openRiskOwnerControl`) is composed only into the owner-invoked `npm run risk:control` command. That command requires `--actor`, `--reason` and `--confirm`. Parsing is strict (M04-R1, M04R-04): a value may not be missing, empty or a `--` token, flags may not repeat, and unknown flags or stray arguments are usage errors (exit code 2) that open nothing. Arming or re-arming records an owner action and resets the peak.

## Consequences

Account values are stored only in decision records and never logged. Logs carry the decision id, proposal id, outcome, reason codes and coarse failure categories. A write failure makes the service degraded, and it refuses all proposals until restart.

Lock contention (M04-R1 selection L1, M04R-05) still fails closed, but it is transient. The service port uses no busy timeout. `SQLITE_BUSY` or `SQLITE_LOCKED` during pruning or recording rolls back and refuses only the current proposal (`REJECTED`/`DECISION_NOT_RECORDED`, logged as a warning with category `contention`). It does not degrade the service. Every other store failure remains sticky. The owner port waits up to 2000 ms for the lock, then `risk:control` fails with exit code 1 and category `contention`.

On open, each connection reads back its busy timeout (`PRAGMA busy_timeout`). If the value differs from the one requested, opening is refused with category `busy-timeout` (M04-R2, M04R1R-03). The infrastructure accessor `effectiveBusyTimeoutMs` reports the read-back value: 2000 for the owner port by default, and always 0 for the service port. It is not part of either core port.
