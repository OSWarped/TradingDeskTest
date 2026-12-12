# Milestone 02 remediation

## R3-03C startup diagnostics

Startup projects integer success predicates from SQLite for quick checks, full recovery integrity checks, and foreign-key verification. Missing results, unexpected values, and statement failures reject startup through fixed existing error messages. Schema validation reads the numeric version, a constant existence marker, and the already bounded fixture token. SQLite still performs the underlying checks and may construct diagnostics internally.

The v4 qualification manifest keeps the 70 existing identities and adds ordinary and oversized CHECK and foreign-key fixtures, plus valid and unavailable startup cases. The oversized fixtures use the exact 1 MiB-plus-one table identifier pattern and instrument returned rows. They preserve pending intent and write no known loss. No operational storage, worker, or WAL changes were introduced.

## R3 allocation-boundary closure

R3-03A masks oversized generation and identity metadata at the SQLite result boundary. The exact 1 MiB generation regression observes NULL on repeated recovery while the intent remains ambiguous and cannot be replayed or settled. R3-03B masks oversized latest payloads in disposable recovery status. The exact JSON-string fixture runs in independent attested owned processes and checks both the SQLite result and JSON parser boundary. Status reports a null payload, LATEST_UNAVAILABLE and uncertain freshness.

The [materialization audit](../architecture/decisions/0010-monitor-sqlite.md#disposable-recovery-materialization-audit) records related guarded reads and unchanged logical budgets. The v3 qualification manifest retains the previous scenarios and pins both allocation reproductions and the storage-type/UTF-8 threshold case. The fingerprint stays a disposable reference. Physical capacity, broader containment, integrated shutdown and WAL qualification remain separate, as do DI-01 and DI-02.

## R3 complete durable evidence

The [v3 intent and v2 journal coverage matrix](../architecture/decisions/0010-monitor-sqlite.md#r3-fixture-evidence-coverage-intent-v3-journal-v2) records the columns and lifecycle exclusions. R3-01 binds the canonical ordered journal, receipt and table fingerprint to the phase and intent. Positive recovery verifies the complete covered post-state, not just rows named by optional references. R3-02 hashes all observation columns and checks inserted payloads against canonical input. Duplicate evidence binds the actual earlier row, including original receipt time and any existing condition. Reordering, inserting or removing effects, and altering received time are covered by fixture regressions.

R3-03 bounds a batch at 500 inputs, 512 KiB canonical input, 8 KiB per canonical observation and text field, 256 KiB each for intent and journal, and 1 KiB for the receipt. The canonical encoder walks bounded-depth and bounded-cardinality containers and counts UTF-8 before accumulating further output. The recovery parser also scans nesting and cardinality before JSON parsing. SQLite uses BLOB lengths and conditional projections to avoid exporting oversized documents or table text values into JavaScript. The slot has at most 513 KiB of combined document bytes before SQLite allocation overhead; the full proof is subject to the encoder's additional aggregate cap. This is logical evidence sizing, not a physical footprint guarantee. Reservation and receipt writes recheck the existing fixture page reserve before committing. Full-table hashing streams one row at a time, adds linear setup and reconciliation work on the disposable database, and has no throughput qualification for a future worker.

Fresh-process qualification reruns the exact removed-gap and changed-received probes, contradictory duplicate accounting and an oversized multibyte journal. Structural integrity remains intact in these deliberate corruption cases. Recovery retains the ambiguous intent, records no known loss and offers no replay. These tests are distinct from the existing process-kill tests. The v2 qualification manifest keeps the former identities and requires the R3 mutation, duplicate, byte-bound and fresh-process scenarios. Older unsupported intents remain conservatively unresolved.

Active gaps, latest uncertainty, condition arming and session closure metadata can change during startup. The ADR specifies which fields are excluded and why; recovery continues to enforce uncertainty independently. Coordinated rewriting of proofs and data, full native crash coverage, cross-session containment, integrated capacity and performance qualification, worker progression and operational WAL remain separate gates. M02-05 remains open, M02 remains unapproved, and the December 4 incident remains unattributed.

## R2 durable recovery evidence

[ADR 0010](../architecture/decisions/0010-monitor-sqlite.md#durable-recovery-evidence-contract-r2) defines the protocol and fault boundary. The v5 ledger uses a version 2 intent with ordered input identities and hashes, one durable execution fence, and per-input evidence written atomically with the actual store effects. The v4 migration leaves old unresolved slots ambiguous. Executing slots without validated evidence cannot be replayed, recorded as loss or retired. An explicitly reserved but never executing slot can be settled as known loss only after recovery. No successful follow-up write is required to retain ambiguity.

R2-01 and R2-02 regressions reproduce removal of a committed receipt and recasting an inserted trade as a duplicate. Both retain the slot, decline settlement and preserve the observation. The separate evidence-modification matrix covers category and latest counters, digest, generation, protocol version, missing and contradictory input effects, observation identity, invalid loss-summary shape and latest state. These are deliberate evidence edits, not crash observations. Checksums detect isolated discrepancies. Coordinated modification of rows, evidence and their checksums remains outside the fault model.

R2-03 adds an attested, native-owned DELETE fixture entry point for a dedicated temp directory and matching in-database token. Recovery exposes only status, reconciliation, settlement and close. Startup opens uncertainty gaps and disables existing condition eligibility. Native acquisition holds ownership through OS process exit. Directory ACLs, stable ancestors and a trusted source-built addon remain prerequisites. This is not a production WAL opener.

| Crash barrier                            | Observed outcome and bounds                                                                                                                                                                                                                                                                                                                                                                  |
| ---------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| After reservation, before batch BEGIN    | Forced creator exit in the native-owned fixture. No observations or receipt. Repeated fresh-process recovery returns NOT_COMMITTED with gaps; settlement records one known loss.                                                                                                                                                                                                             |
| After unexpected transaction termination | A trigger forces SQLite rollback, then the creator is killed. No observations or receipt. The durable EXECUTING fence persists. Repeated fresh-process recovery returns AMBIGUOUS with gaps, with no replay or known loss. Trigger rollback is not a kill inside SQLite.                                                                                                                     |
| After COMMIT before acknowledgement      | Forced creator exit after an actual store commit. The observation and effect evidence survive. Two fresh recovery processes are killed after inspection. A third validates COMMITTED and settles without replay or known loss.                                                                                                                                                               |
| Before and after loss settlement         | Separate process-kill fixtures verify intact intent and zero loss before settlement, and cleared intent, advanced watermark and loss metadata afterwards. Post-kill integrity and foreign keys are checked.                                                                                                                                                                                  |
| During write and COMMIT handling         | Unexpected transaction exit and busy execution-fence COMMIT are covered by injection. The current run does not claim forced termination within native writes or COMMIT.                                                                                                                                                                                                                      |
| Between observation inserts              | Input two's serialization signals after input one has executed. The parent kills the blocked child before input two is written. Repeated fresh-process recovery sees zero observations, preserves the EXECUTING intent, and records no known loss.                                                                                                                                           |
| Other barriers                           | No controlled current kill after BEGIN before first write, between last observation and receipt, immediately before COMMIT, inside settlement, inside startup invalidation, migration or generation rotation. Forced recovery interruptions occur after startup and reconciliation have returned, not during SQLite calls. The migration collision test establishes rollback and retry only. |

R2-04 rejects orphan WAL, SHM and rollback journals before legacy creation and leaves their directory and bytes intact. Existing DELETE databases retain SQLite-managed rollback-journal behavior. Existing WAL files and the qualification leaf remain forbidden to legacy callers. The preflight assumes a trusted directory and cannot eliminate arbitrary check-to-open pathname replacement.

R2-05 validates the exact versioned scenario identities and results in both installed and attested reports. Synthetic incomplete, failed, skipped and malformed reports are rejected. The qualification command verifies the signed runtime artifacts and source-builds the native addon.

Dedicated worker implementation, operational WAL, integrated checkpoint and capacity tests, cross-session and broader filesystem containment, and OS/power-loss durability remain outside this evidence. M02-05 remains open. DI-01 and DI-02 remain separate.

## Targeted remediation submitted for reverification

The [ADR](../architecture/decisions/0010-monitor-sqlite.md#targeted-code-review-remediation) maps CR-01 through CR-07 to the original reproductions and regression evidence. The receipt path now exercises real store writes in disposable DELETE databases. Native ownership is process-lifetime, and legacy paths reject the qualification namespace and WAL-format files before SQLite access. The source-build qualification command is documented with the native adapter.

Controlled process kills bracket loss settlement and check integrity, foreign keys, intent, watermark and loss rows. A kill inside a native SQLite settlement call, qualified production recovery, complete Windows topology tests and aggregate storage qualification remain outstanding. Dedicated worker progression, operational WAL adoption and M02 acceptance remain withheld. M02-05 remains open, the December 4 incident remains unattributed, and DI-01 and DI-02 remain separate.

## Controlled implementation progress

The owner authorized isolated implementation and qualification for the 16 GiB / 20 GiB SPY profile and the original 128 MiB / 192 MiB protective profile. The isolated Node 24.16.0 archive and executable matched the signed release manifest. The binary reported SQLite 3.53.0 with the exact pinned source ID, and the disposable settings probe verified WAL and FULL. Initial ownership and receipt components are in the worktree. Integrated writer and inspector gates, the worker lifecycle, physical containment, and sustained qualification are still pending. The installed runtime and existing monitoring path were preserved.

## Conditional architectural approval

[ADR 0010](../architecture/decisions/0010-monitor-sqlite.md#conditional-approval-closure) records the six closure conditions. The proposed reference is official Node 24.16.0 LTS for Windows x64, with patched SQLite 3.53.0 identified in the release source. Isolated binary attestation is a qualification gate. The design specifies a process-held Windows ownership handle, atomic receipts with durable dispatch intent, a five-second shutdown and fencing contract, and the expanded qualification measurements.

Disposable sizing found 853 bytes per quote and 1,069 bytes per condition-heavy trade, with approximately 164 bytes per separately measured receipt. At the short observed SPY rate, a single regular session projects to 2.34 GiB and five sessions to 11.71 GiB. The 128 MiB logical limit and proposed 192 MiB aggregate envelope are incompatible with that workload model. The ADR proposes owner-review tiers and makes enforceable physical admission a separate decision. Current limits and retention remain in force, and the results do not establish full-session operational rates or integrated WAL behavior.

The December 4 incident remains unattributed. M02-05 remains open and M02 remains unapproved. Implementation, operational WAL adoption, and any capacity change require authorization. DI-01 and DI-02 remain separate.

The initial independent review returned `REMEDIATION_REQUIRED`. M02-01 (High) allowed pre-disconnect trades received after reconnect to clear uncertainty and fire a crossing. Reproduction against the original store committed one crossing from two delayed pre-gap trades. M02-02 (Medium) accounted for three overflow drops in a capacity-two queue but recorded only the disconnect time. Reproduction observed those three drops and no discarded receipt bounds passed to persistence. Both corrections await independent reverification and owner approval.

## Recovery policy

The store separates historical acceptance from current-state eligibility. A structurally and semantically accepted delayed observation can be persisted and deduplicated without updating latest state, lifting uncertainty, or participating in conditions. Older and equal-timestamp observations never regress latest state.

An event must come from the sole open session, whose persisted readiness time follows authentication and confirmed subscriptions. Its receipt cannot precede readiness. While a channel gap is active, both the provider observation and local receipt must be strictly after the later of subscription readiness and the channel's latest gap-detection time, plus 60 seconds. Equality is ineligible. This guard accommodates the supported allowance for provider timestamps ahead of the local clock. It is a conservative clock-skew assumption, not a synchronization guarantee. Unready, ended, ambiguous, or missing session evidence leaves uncertainty in place. UTC comparisons retain all nine supported fractional digits. Provider times are preserved.

Quote and trade recover independently. The recovering session and cutoff are persisted with the gap closure, which denotes resumed current coverage. Historical loss remains unknown. The first eligible strict trade side arms a fresh baseline without firing. Equality may restore trade confidence but leaves a condition without a strict side disarmed. Subsequent eligible strict side changes can emit durable crossing records.

## Persistent loss and transactions

The monitor aggregates discarded observations by session, symbol, and channel, with counts and earliest/latest provider observation and local receipt times. It keeps summaries rather than payload lists. For the current subscription there are at most two groups per watched symbol in each flush. Overflow includes the rejected incoming batch and the discarded backlog. Disconnects, malformed frames, slow-client errors, both correction types, persistence failure, and graceful shutdown account for known queue discards. A malformed frame or provider interruption with no identifiable observations retains explicit unknown external loss. It does not add a fabricated count.

The store persists loss groups alongside the affected gap changes and keeps gap detection separate from estimated coverage loss. The stored start is no later than the earliest known discarded receipt. Normal retention preserves unresolved gap and loss metadata. Closed-gap records and their loss summaries are pruned in bounded batches.

Version 2 migrates version 1 transactionally by adding recovery metadata and a loss summary table. It preserves observations, latest state, sessions, and condition history. Prior gaps without provenance keep unknown loss and are never used as recovery evidence. Startup ends interrupted sessions, marks latest state uncertain, and disarms conditions. A new ready session supplies new eligibility evidence.

Recovery, observation insertion, latest-state changes, and condition state and events share one SQLite transaction. Session end, gap updates, and their supplied loss summaries share a separate transaction. An in-memory queue discard and its persistence are not atomic. If disk writes fail, the monitor fails closed and reports unrecorded known loss separately. Forced termination can lose uncommitted summaries. Reopening identifies an interrupted session and reinstates uncertainty, without inventing the lost counts.

## Verification

File-backed tests exercise pre-gap and in-gap replay, obsolete sessions, readiness, a one-nanosecond boundary difference, channel separation, equality rearming, consecutive interruptions, restart, migration, and recovery rollback. Loss tests cover overflow, multiple channels, graceful shutdown, correction and cancellation, persistence failure, unknown malformed-frame loss, and retention across reopen. The 117 existing tests remain present, with affected fixture assertions updated for the new readiness and loss contract.

Authenticated streaming is `NOT_RUN_AWAITING_OWNER`. DI-06 awaits independent reverification. Existing provider and deployment requirements remain in the [deferred-items register](../DEFERRED_ITEMS.md).

## Second remediation — M02-03

Independent reverification verified M02-01 and M02-02 as resolved and returned `REMEDIATION_REQUIRED` for M02-03 (Medium). The repro retained a delayed obsolete-session observation after pruning deleted the supporting session and closed gap. The store counted it as history-only at ingest, but the retained row had no eligibility metadata.

Schema v3 persists the ingest-time classification, bounded reason, and policy version on the observation row in the same transaction as observation and state processing. New observations use policy version `1`, covering the existing session and 60-second recovery policy. Eligibility decisions use this precedence:

| Classification   | Reason                                            | Meaning                                                                                                    |
| ---------------- | ------------------------------------------------- | ---------------------------------------------------------------------------------------------------------- |
| `HISTORY_ONLY`   | `SESSION_NOT_CURRENT`                             | Session is absent, ended, or ambiguous.                                                                    |
| `HISTORY_ONLY`   | `SESSION_NOT_READY`                               | The current session has no recorded readiness.                                                             |
| `HISTORY_ONLY`   | `RECEIPT_BEFORE_SESSION_READY`                    | Receipt precedes readiness.                                                                                |
| `HISTORY_ONLY`   | `RECOVERY_BOUNDARY_UNKNOWN`                       | An active gap has insufficient cutoff metadata.                                                            |
| `HISTORY_ONLY`   | `OBSERVATION_NOT_AFTER_RECOVERY_BOUNDARY`         | Observation time is at or before the cutoff.                                                               |
| `HISTORY_ONLY`   | `RECEIPT_NOT_AFTER_RECOVERY_BOUNDARY`             | Receipt time is at or before the cutoff.                                                                   |
| `STATE_ELIGIBLE` | `RECOVERY_ELIGIBLE` or `CURRENT_SESSION_ELIGIBLE` | Applicable session and recovery checks passed. Chronological ordering and any condition rules still apply. |
| `UNKNOWN`        | `LEGACY_UNKNOWN`                                  | Migration lacks a reliable ingest-time decision. Policy version is null.                                   |

An eligible observation can still be late and never update latest state. Eligibility is an ingest-time decision. It does not establish present freshness, complete historical coverage, or suitability for future research. Duplicate delivery and later recovery leave the original decision intact. SQLite rejects provenance updates and requires a classified decision on new inserts.

Migration from v2 to v3 adds metadata in place. Fresh and v1 databases advance through the existing migrations within one transaction. Legacy observations remain available, and condition references, known-loss summaries, and restart uncertainty rules are preserved. Retention prunes sessions and gaps as before, while eligibility stays with each surviving observation. The read-only inspector reports durable counts by classification and a bounded summary by reason and policy version.

File-backed tests cover the original prune-and-reopen case, duplicate delivery, precise reason selection, immutable metadata, populated v2 migration, and migration rollback. DI-06 and M02-03 remain subject to independent reverification. Owner approval and authenticated streaming verification remain pending.

## Sustained operational reliability

M02-05 reader/writer contention was independently reproduced. The exact SQLite code and transaction phase of the December 4 historical incident remain unknown. The writer now retries only a confirmed active SQLITE_BUSY COMMIT once, and the inspector reports per-query consistency.

A Windows synthetic run at a target 120 observations per second, seeded to 44,736,512 bytes, still exhausted the COMMIT retry with groups of four real inspector processes. It committed 1,140 paced observations before the failure. Of 40 inspector processes, 39 succeeded. The failed 12-observation transaction rolled back, and the longest writer call was about 517 ms. The burst phase was skipped after failure. M02-05 remains open pending architectural review and representative qualification.

The owner approved WAL with FULL durability, one dedicated writer worker, and read-only per-query inspectors as a design direction. [ADR 0010](../architecture/decisions/0010-monitor-sqlite.md) records the proposal, including a fixed SQLite runtime gate, one in-flight batch with a durable commit receipt, checkpoint starvation handling, proposed physical storage bounds, and a minimum 30-minute Windows qualification. Installed SQLite 3.51.2 falls within the upstream WAL-reset advisory. A reviewed fixed build is required before WAL qualification. The physical admission bound and ability to retain representative volume within the approved page budget remain review gates. Operational adoption and sustained qualification remain pending. M02-05 and M02 acceptance remain open. DI-01 and DI-02 remain separate.

M02-06 now reports storage utilization and protects the final 1/16 of main database pages from observation commits. When retention and the page budget conflict, the monitor fails closed and attempts to preserve gaps and loss in the reserve. The seven-day cutoff and 128 MiB default remain in force.

M02-07 reports bounded storage categories, numeric SQLite codes, operation and phase, transaction and rollback state, retry data and best-effort writer page settings. Durable metadata failure remains separately visible. Host liveness and market monitor health must be checked independently. Independent reverification and owner acceptance are pending. DI-01 and DI-02 remain separate.

### M02-W01 disposable child lifecycle

The W01 increment implements the isolated Windows host controller, attested persistence child and process-lifetime ownership wrapper described in [ADR 0010](../architecture/decisions/0010-monitor-sqlite.md#m02-w01--disposable-windows-lifecycle-implementation). The child uses a disposable DELETE/FULL database. Manifest version 5 adds W01 runtime, protocol, lifecycle, ownership and isolation scenarios while retaining earlier mandatory scenarios. Eligibility, observation dispatch, receipt reconciliation integration, WAL operation and capacity management remain later increments. W02 requires independent review and authorization. DI-01 and DI-02 stay separate. M02-05 remains open, M02 remains unapproved, operational WAL remains unauthorized, and the December 4 incident remains unattributed.

The installed Node 24.14.0 gate passed 222 tests with 20 skipped. The signed Node 24.16.0 gate verified the release signature and pinned artifacts, built the native adapter and passed 240 tests with 2 skipped. Manifest validation passed for both runs. W01 contributed 12 passes and 8 skips on the installed runtime, and 19 passes and 1 skip on the attested runtime. Windows tests observed one simultaneous owner, rejected a competitor while the disconnected owner still held its lease, and reacquired after OS-confirmed termination. The failed kill result and watchdog expiry were injected. The Windows processes, native lease and subsequent forced terminations were real.

In a focused isolation sample, the host recorded 87 heartbeats at a 10 ms cadence during 867 ms from the RECOVERING lifecycle status to READY. Event-loop delay was 10.08 ms at p99 and 10.11 ms maximum using 10 ms sampling resolution. The child stopped in 21.88 ms from stop request to confirmed exit. A separate compiled-entry smoke run from the installed host reached READY in 1.07 seconds and confirmed shutdown in 34.72 ms. These are fixture measurements. Permanent native-call hangs, parent-death supervision and sustained qualification remain open.

### W01-01 targeted remediation

Independent review reproduced a mismatch between the executable the host hashed and the one it launched, through caller mutation and Windows extension inference. The controller now captures immutable inputs before preflight and requires an exact drive-qualified `.exe` path. Manifest version 6 preserves all 93 prior scenario assignments and adds four mandatory cases, including both regressions against the compiled controller. Targeted independent reverification is required before further progression. See [ADR 0010](../architecture/decisions/0010-monitor-sqlite.md#w01-01-executable-launch-identity) for the trusted-filesystem contract.

A Windows comparison against the pre-remediation compiled controller reproduced both launch substitutions. With the corrected controller, the process image reported by Windows matched the requested copy of `node.exe` and its pinned SHA-256 after the caller mutated the options. The child reached READY and shut down normally. The extensionless path was rejected before spawn and created neither a lease file nor a database. The installed gate reported 224 passes and 22 skips. The signed gate reported 244 passes and 2 skips. No scenario was skipped on both runtimes. All 24 negative manifest checks for the four new cases rejected report mutations that removed, renamed, failed or unexpectedly skipped a required case.

### M02-W02 bounded synthetic observation transport

W02 adds the host-owned queue, bounded version 2 batch frames, separate receipt and synthetic terminal responses, and conservative accounting for interrupted dispatch. The existing W01 fixture and lifecycle run in the separate attested Windows process. [ADR 0010](../architecture/decisions/0010-monitor-sqlite.md#m02-w02--bounded-synthetic-observation-transport) records numeric limits, the conservation invariant and shutdown behavior. Manifest version 7 adds 14 mandatory W02 scenarios and preserves the earlier assignments. Independent review remains required. W03 durable evidence, operational integration, and operational WAL adoption remain unauthorized.

The separate-process Windows sample admitted 3,600 paced observations in 29.95 seconds, about 120 per second, then admitted 250 8 KiB observations in a burst. All 3,850 reached synthetic completion with no ambiguity or admission rejection. Queue high-water was 187 and maximum waiting residence was 84.1 ms. The final burst frame occupied 499,997 bytes. Host encoding took 1.53 ms, the local write callback arrived at 0.92 ms after dispatch, child validation and decoding took 7.92 ms, the host saw receipt at 9.30 ms and terminal completion at 9.41 ms. Host event-loop delay was 12.0 ms p99 and 37.7 ms maximum with 10 ms resolution. The measured RSS samples were 68.7 MiB host and 83.7 MiB child. The write callback measures local transport progress. These measurements concern synthetic transport, not SQLite ingestion.

Fault tests used actual pipe traffic and Windows child exits, including exit after receipt and exit before terminal acknowledgement. An injected failed kill and an injected stream-write failure remained distinct from OS-confirmed exits. Their unresolved batches stayed in the uncertain category. The installed gate passed 230 tests with 30 skips, and the signed gate passed 258 tests with 2 skips. All skips were complementary. Manifest validation rejected all 80 negative report mutations applied to the new mandatory identities across both runtimes.

### W02-01 and W02-02 targeted remediation

Independent review found that reentrant validation could exceed the observation count ceiling, and that an unsolicited shutdown acknowledgement could classify an unresolved workload as a graceful stop. Admission now guards validation and rechecks lifecycle and both limits before publication. Shutdown requires an issued command, matching acknowledgement, settled observation transport and a confirmed zero exit. Manifest version 8 preserves the 111 prior mandatory scenario assignments and adds five targeted cases. The compiled-controller reproduction uses a real Windows subprocess with observed exit code zero. The pending-write, duplicate, stale, absent-acknowledgement and timeout orderings also use controlled process and stream events. Independent targeted reverification remains required.

The original nested getter regression stopped at exactly 10,000 retained observations. The encoded-byte regression accepted the last item that fit and rejected a subsequent admission. The original shutdown probe reported FAILED with PROTOCOL_REJECTED, retained the single uncertain batch, and kept that workload closed after child replacement. The installed gate reported 234 passes and 31 skips. The signed gate reported 263 passes and 2 skips. All skips were complementary, and the manifest rejected all 36 negative report mutations for the five new cases.

The repeated Windows synthetic sample completed 3,600 paced observations and a 250-observation burst with zero rejection and zero uncertainty. It recorded a queue high-water of 187, maximum waiting residence of 77.4 ms, and host event-loop delay of 12.0 ms p99 and 44.2 ms maximum. The terminal response for the final burst frame arrived 8.98 ms after dispatch. These measurements concern the disposable synthetic transport.

### M02-W03A scalable persistence evidence design

The architect accepted W02 within the independently verified disposable Windows scope. [The W03A proposal](../architecture/decisions/0010-w03a-persistence-evidence.md) specifies guarded writes, durable classification, resource limits and differential review gates. Isolated probes confirmed trigger-origin authorization and transactional rollback behavior on the pinned runtime. Whole-snapshot equivalence for unrelated historical edits remains an explicit architectural decision. W03B and later increments remain unauthorized. M02-05 remains open, M02 remains unapproved, and operational integration and WAL adoption remain unauthorized.

### M02-W03B guarded transaction foundation

The architect subsequently accepted layered historical verification and authorized this disposable increment. [ADR 0010](../architecture/decisions/0010-monitor-sqlite.md#m02-w03b--disposable-guarded-transaction-foundation) records the private guarded writer, typed one-use permits, sealed plan, atomic mutation journal, retained catalog and W03C dependencies. The established reference remains unchanged. The local paired fixture checks observations, duplicate and late classification, provenance, latest state, gap recovery, condition effects and rollback. Manifest version 9 adds 14 scenarios to the existing 116. The historical sweep and integrated recovery remain deferred. W03C and subsequent increments require separate authorization.

On freshly created attested DELETE/FULL fixtures, four measured batches of 100 quotes per history size each used 200 permits, produced 200 journal records and accounted for 52,601 logical evidence bytes. At 1,000 and 10,000 starting historical rows, median fixture transaction time was 864 and 803 ms, respectively. Planning medians were 460 and 405 ms, guarded execution and journal generation 241 and 223 ms, and validation through commit 154 and 140 ms. Stage medians are calculated separately. SQLite allocated 17–19 and 16–20 additional pages per measured commit. Sampled process RSS was 198 and 241 MiB. Query plans used indexed identity, catalog, latest and active-gap access plus the single-entry partial active-session index. These small samples provide no evidence of a full-history validation scan. They leave limited headroom against the modeled 120 observation-per-second load, even before reservation, execution fencing and settlement. They establish neither production throughput nor a physical storage limit.

The installed Node 24.14.0 gate reported 247 passes and 32 skips. The signed Node 24.16.0 gate reported 277 passes and 2 skips. Every skipped test passed on the other runtime. Manifest checks preserved all 116 prior assignments and rejected all 108 missing, renamed, failed or unexpectedly skipped report mutations for the added scenarios. Independent review is pending.

### W03B targeted remediation

The correction validates observation semantics before guarded writes and before historical evidence is used. A separate raw in-memory negative fixture bypasses its observation INSERT triggers solely to build a catalog-valid contradictory row and test the read-side rejection. The guarded fixture exposes no such bypass. Paired verification retains ordinary duplicate parity and demonstrates the approved identity-conflict divergence. Manifest v10 adds five mandatory scenarios on both runtimes. The bounded statement registry retains the static authorizer and live permit checks. W03C remains unauthorized.

The installed and signed test reports yielded 252 passes with 32 skips and 282 passes with two skips, respectively. Every skip passed on the other runtime. Manifest v10 preserved the 130 prior assignments and rejected all 40 missing, renamed, failed or unexpectedly skipped report mutations applied to the new cases. Independent targeted reverification is pending.

Comparable signed Node 24.16.0 DELETE/FULL measurements used one warmup and five measured 100-quote batches at each history size. At 1,000 rows, median total time fell from 750 ms (735–774) to 66.9 ms (62.2–68.1). At 10,000 rows it fell from 727 ms (716–728) to 62.5 ms (60.2–63.8). The upper values are sample maxima rather than tail percentiles. Each warm batch went from 3,017 preparations across 21 SQL templates to zero new preparations. Median preparation time fell from 660 and 650 ms to zero. After history seeding, the first measured workload shape added nine distinct statements in about 4 ms at either size.

Warm medians at 1,000 and 10,000 rows were 17.0 and 16.1 ms for planning, including the historical lookups, 30.1 and 27.8 ms for guarded writes and journal generation, and 19.8 and 18.9 ms for final validation through commit. The commit call itself took 4.9 and 5.4 ms. Catalog checks and journal verification were timed within their containing phases. Warm samples used 52,101 logical evidence bytes and added 15–19 SQLite pages per commit in both versions. The optimized RSS samples were 164 and 187 MiB, versus 176 and 227 MiB for the comparison. These are discrete process samples. The result meets the provisional fixture timing objective without qualifying integrated throughput.

### M02-W03C durable reservation and execution fencing

The architect accepted W03B in its verified disposable scope and authorized W03C. The [W03C contract and failure matrix](../architecture/decisions/0010-w03a-persistence-evidence.md#w03c-durable-reservation-and-execution-fence) document the versioned slot, three commits, and replacement behavior. The implementation uses the existing attested Windows process lease and DELETE/FULL. It provides diagnostic status while keeping the host flight and its observation accounting unresolved. M02-05 remains open, M02 remains unapproved, and the December 4 incident remains unattributed.

The process cuts exercise termination before reservation, inside reservation, after reservation, after fencing, inside effects, and after the effects commit before delivery. Fresh child processes check unresolved-slot recognition and execution refusal. Separately, an injected exception rolls back guarded effects and leaves the fence intact. The local reference comparison exercises an inserted observation pair, a duplicate within the batch, eligibility provenance, latest state, gap recovery, and a condition event. The earlier W03B scenarios continue to cover wrong or missing mutations, historical semantic contradictions, and the approved divergence for conflicting identities. Removal of a committed gap reference, alteration of a committed received timestamp, and receipt-level duplicate misattribution remain required W03D/W04 probes. No phase permits inferred known loss.

Starting inventory at `08b795ccd9e99b98d3e920c92ed9ea319a8014bf` on `feature/m02-continuous-monitoring` comprised 12 modified tracked paths and 55 expanded untracked paths. W03C adds two untracked files, `src/infrastructure/persistence/durable-intent.ts` and `tests/integration/persistence-intent-fence.test.ts`. Its remaining changes are within the pre-existing inventory.

The signed Node 24.16.0 timing probe used one independent fresh fixture per history size, each with 100 quotes, 34,881 canonical input bytes, a 35,102-byte dispatch frame, 200 guarded effects, and 57,989 compact plan bytes. Seed writes and startup were outside the timed protocol. W03C cannot settle and reuse its slot for a warm second batch.

| Measurement                         |  1,000 prior rows | 10,000 prior rows |
| ----------------------------------- | ----------------: | ----------------: |
| Reservation stage, including plan   |           35.8 ms |           33.1 ms |
| Fence stage                         |           13.4 ms |            8.1 ms |
| Guarded effects stage               |           72.2 ms |           66.7 ms |
| Execution re-planning               |           26.3 ms |           19.6 ms |
| Outcome evidence construction       |            0.8 ms |            1.1 ms |
| Reservation/fence/effects COMMIT    | 4.46/4.45/5.56 ms | 4.15/3.50/5.28 ms |
| Total child protocol                |          122.5 ms |          108.6 ms |
| IPC receipt / effects diagnostic    |      6.5/130.5 ms |      5.8/115.7 ms |
| Sampled host event-loop p99         |           11.0 ms |           11.0 ms |
| New preparations / registry entries |             15/39 |             15/39 |
| Guard journal and outcome estimate  |      52,391 bytes |      52,391 bytes |
| Net page growth during effects      |                30 |                28 |
| Sampled host / child RSS            |  77.2 / 168.5 MiB |  77.8 / 191.5 MiB |

The statement count stays fixed across the two sample sizes and far below the per-row operation count. W03B's separately verified warm median was 69.5/67.5 ms with zero new warm preparations. W03C's first durable workload adds statement templates and two commits. Two single-batch samples cannot establish sustained throughput, latency percentiles for persistence, or scaling across an actual settlement cycle. The event-loop number covers only each short diagnostic interval. Page change covers the effects stage and does not measure total physical growth.

Manifest v11 preserves all 135 prior exact scenario identities and runtime assignments and adds five W03C scenarios, one mandatory on both runtimes and four on the signed runtime. Its report validator rejected all 24 deliberate missing, renamed, failed and unexpectedly skipped mutations for the new mandatory assignments. The installed Node 24.14.0 report counted 253 passed and 36 skipped. The signed Node 24.16.0 report counted 287 passed and two skipped. Every skipped identity passed on the other runtime.

| Suite                       | Installed skips | Signed skips |
| --------------------------- | --------------: | -----------: |
| Persistence child lifecycle |              10 |            1 |
| Guarded transaction         |               1 |            0 |
| Durable intent and fence    |               4 |            0 |
| Persistence observations    |               9 |            0 |
| Windows ownership           |               2 |            0 |
| WAL receipts reference      |               9 |            0 |
| Runtime attestation         |               1 |            1 |

The signed skips are the installed-runtime rejection cases in the lifecycle and runtime suites. Ending inventory comprises 12 modified tracked and 57 expanded untracked paths. Comparing the independently reviewed 106-file hash inventory identified nine existing changed files, all in the W03C implementation, manifest and documentation. The remaining prior file hashes matched.

### W03C targeted reservation remediation

Independent review identified two high-severity issues. Matching binding hashes did not establish the validity of a pinned reservation, and the compiled child could execute a batch with 61 loss groups. Shared validation now checks the structure and meaning of the reservation before it commits, on fresh inspection, and at the execution-fence and effects boundaries. The [updated W03C contract](../architecture/decisions/0010-w03a-persistence-evidence.md#targeted-w03c-remediation-contract) specifies the versioned group representation and bounds.

Regression fixtures recompute the binding for an invalid input count, missing outcomes, invalid compact JSON and bad group membership. The compiled replacement reports failure and leaves the fixture bytes unchanged. Additional checks cover extra or misattributed outcomes, wrong plan identity or seal, unsupported versions, contradictory phase metadata, and SQLite projection limits for oversized or ill-typed evidence. The compiled child accepts 60 groups with 61 deliveries and rejects 61 distinct groups before writing a reservation, fence, observations, journal or known-loss records. In both cases the W03C diagnostic leaves host retirement unresolved. The preserved process cuts compare pinned group evidence on replacement.

Manifest v12 adds four targeted scenario identities to the prior 140. W03C remains limited to disposable Windows qualification and independent targeted reverification is required. W03D remains unauthorized.

Three fresh signed Node 24.16.0 DELETE/FULL samples per history size used 100 quotes and 200 effects each. At 1,000 and 10,000 starting rows, protocol medians were 159.0 and 161.3 ms versus the prior independent 126.3 and 133.0 ms medians. Reservation validation took 14.8 and 16.7 ms, group construction 0.33 and 0.42 ms, and group comparison 0.15 ms at both sizes. Median reservation COMMIT calls took 4.21 and 4.04 ms. The fence stages took 22.1 and 24.9 ms, and the guarded effects stages 79.1 and 85.1 ms. A 10,000-row sample took 503.5 ms overall and 320.5 ms in the final COMMIT call. These short samples establish no tail latency or sustained throughput.

Each sample stored 34,881 canonical input bytes, 57,989 compact-plan bytes and 581 explicit group bytes. Journal and outcome evidence was estimated at 52,391 bytes. Both workloads added 15 statement preparations and used 39 registry entries. Median sampled host/child RSS was 81.8/168.6 MiB and 85.8/191.7 MiB, respectively.

The installed Node 24.14.0 qualification reported 255 passes and 38 skips. Its skips were 10 lifecycle, one guarded transaction, six durable reservation, nine observation transport, two native ownership, nine receipt, and one runtime-attestation case. The signed Node 24.16.0 qualification reported 291 passes and two skips for the installed-runtime rejection cases in the lifecycle and runtime suites. Every skipped identity passed on the complementary runtime. A comparison against v11 confirmed all 140 prior identities and runtime assignments, and v12 rejected all 24 deliberate missing, renamed, failing or unexpectedly skipped mutations of the new mandatory assignments.

Starting inventory was 12 modified tracked and 57 expanded untracked paths at `08b795ccd9e99b98d3e920c92ed9ea319a8014bf`. Closing inventory was 12 modified tracked and 58 expanded untracked paths. The only added path is `src/infrastructure/persistence/reservation-evidence.ts`. The other remediation edits are confined to the existing loss aggregation type signature, sealed-reference and guarded reservation code, regression tests, manifest, and these architecture and milestone records.

### W03C-R2 reservation witness correction

The reviewer changed a reserved prior-latest timestamp while preserving its original image hash and plan seal. R2 makes the historical commitment openable for the fields needed by planning, using verified scalar fields and a leaf commitment to the exact historical payload. The [witness coverage matrix and phase contract](../architecture/decisions/0010-w03a-persistence-evidence.md#w03c-r2-witness-semantic-binding) specify the supported representation and evidence limits.

The original test matrix stopped before checking witness evidence because the synthetic indexed lookup returned the prior quote for an unrelated trade identity. The fixture now matches the requested identity and preserves the accepted conflict rule. The matrix covers changes to latest identity, kind, time, payload leaf and uncertainty, observation identity and provenance, session readiness, gap cutoff, condition side and event origin, and inconsistent lookup and absence evidence. The compiled-child regression terminates the process and verifies both valid and contradictory replacement cases in RESERVED, EXECUTING and EFFECTS. Separate compiled-child probes supply a contradictory reservation read before fencing and before guarded effects and compare the resulting pinned evidence. The established process-cut, loss-group and reference scenarios remain in the suite.

Manifest v13 adds three R2 identities and retains the 144 prior assignments. R2 remains subject to targeted independent reverification. W03D remains unauthorized.

Both complete qualification gates passed. Installed Node 24.14.0 reported 256 passed and 40 skipped. Signed and attested Node 24.16.0 reported 294 passed and two skipped. Every skipped identity passed on the complementary path. Installed skips comprised 10 lifecycle, one guarded transaction, eight durable intent and fence, nine observation transport, two native ownership, nine receipt and one runtime-attestation scenario. The signed skips were the two installed-runtime rejection scenarios. Manifest v13 preserved all 144 former assignments and rejected all 16 missing, renamed, failing or unexpectedly skipped report mutations of its three new identities.

Three fresh DELETE/FULL samples per history size seeded one populated prior latest row. At 1,000 and 10,000 prior observations, protocol medians were 206.5 and 197.3 ms, with ranges of 203.5–235.0 and 193.9–249.9 ms. Witness construction across both planning passes took about 2.0 ms at either size. The reservation's witness replay and plan validation took 17.2 and 23.6 ms, respectively. Median reservation/fence/effects COMMIT calls were 4.36/3.99/5.60 ms and 4.93/5.24/6.32 ms. Each sample used 14,895 witness bytes and 58,757 bytes of the 256 KiB combined envelope, including 581 group bytes. The leaf accounted for 47 additional bytes for the one populated latest witness. The statement registry held 39 entries with 12 preparations. Sampled median child RSS was 168.1 and 191.9 MiB. These benchmarks overlap qualification runs and exercise a populated latest row, so the durations are not directly comparable with the earlier empty-latest samples. Sustained throughput remains deferred.

The compiled v4 child rejected a genuine v3 disposable fixture without changing its bytes. A separate check showed that an 8 KiB historical latest payload produces the same witness length as a one-byte payload while retaining a distinct commitment. Starting and ending inventory both contained 12 modified tracked and 58 expanded untracked paths, with no new file paths in R2.

### W03D durable receipt and live settlement

The architect accepted W03C and authorized W03D in disposable Windows qualification. The [W03D profile and interruption matrix](../architecture/decisions/0010-w03a-persistence-evidence.md#w03d-implementation-profile) specify the receipt, independent indexed validation, four commits, exact-once host retirement, bounded live reconciliation, and disarmed replacements. Manifest v14 adds seven mandatory identities and retains all 147 prior assignments.

The completed-cycle regressions cover duplicate and contradictory control messages, omitted acknowledgements, settlement authorization and confirmations, malformed receipt evidence, settlement rollback, and actual process termination across the effects and settlement boundaries. They also cover repeated settlement, including a batch composed entirely of a prior duplicate, and compare settled business results with the unchanged disposable reference. W03E and W04 remain unauthorized.

Both complete quality gates passed. Installed Node 24.14.0 reported 258 passed and 45 skipped. Signed and attested Node 24.16.0 reported 301 passed and two skipped. Every skipped identity passed on the complementary path. Installed skips comprised 10 lifecycle, five durable acknowledgement, one guarded transaction, eight durable intent and fence, nine observation transport, two native ownership, nine receipt and one runtime-attestation scenario. The signed skips were the installed-runtime rejection cases in lifecycle and attestation. Manifest v14 preserved 147 assignments and rejected all 36 missing, renamed, failing or unexpectedly skipped report mutations for the seven added identities.

The full-batch synthetic sample settled three consecutive 100-observation batches at 294.6 observations/second. The 120-observation/second modeled sample settled all 240 inputs at 115.9 observations/second including final drain. Its 17 batches held 7–19 inputs, with a median of 14. Both used isolated DELETE/FULL fixtures and a single transport flight.

| Measurement                        | Three full batches | Paced synthetic sample |
| ---------------------------------- | -----------------: | ---------------------: |
| Median reservation / fence         |       40.1/18.5 ms |            10.1/6.6 ms |
| Median guarded effects             |            84.0 ms |                17.7 ms |
| Median receipt validation          |           107.0 ms |                16.0 ms |
| Median settlement transaction      |            57.2 ms |                12.3 ms |
| Median dispatch to acknowledgement |           254.3 ms |                52.2 ms |
| Median host accounting retirement  |           0.056 ms |               0.038 ms |
| Median dispatch to confirmation    |           316.8 ms |                66.7 ms |
| Queue high-water / max residence   |         100/6.8 ms |            19/148.7 ms |
| Sampled host event-loop p99        |            13.5 ms |                12.0 ms |
| SQLite page count, before / after  |             50/155 |                  50/99 |

Median COMMIT calls in reservation, fence, effects and settlement order were 3.86/3.61/5.08/4.08 ms for full batches and 3.70/3.42/4.35/3.80 ms for paced batches. Combined plan and group evidence medians were 59,301 and 8,990 bytes. Journal and outcome evidence estimates were 52,401 and 7,337 bytes. The retained terminal metadata measured 412 bytes in both fixtures. The statement registry stayed at or below 45 entries. Each workload recorded up to 22 first-use preparations and zero at the sample median. Sampled host / median child RSS were 77.6/269.9 MiB and 78.4/251.2 MiB. Host latency sampling captured all three full cycles and 16 of 17 paced cycles. This bounded experiment establishes no sustained operational throughput.

The W03C diagnostic profile continued to open an authentic v4 fixture, while the v5 profile rejected a copy byte-for-byte. Starting inventory comprised 12 modified tracked and 58 expanded untracked paths at `08b795ccd9e99b98d3e920c92ed9ea319a8014bf`. Ending inventory comprises 12 modified tracked and 60 expanded untracked paths. The new paths are `src/infrastructure/persistence/durable-receipt.ts` and `tests/integration/persistence-durable-ack.test.ts`.

### W03D-R1 full-precision receipt timestamp ordering

The independent reviewer reproduced a receipt that selected a whole-second timestamp over a later fractional timestamp in the same second. Both original rows persisted correctly. The missing chronological comparison affected the derived receipt summary and the validator that rebuilt it. R1 shares the accepted UTC comparison with the existing bar code. The receipt compares the exact fractional digits and preserves the selected input's original text. Equal instants select the first inserted input in batch order. Duplicate deliveries do not add a candidate.

The mixed-precision unit and compiled-child regressions both reproduced the original defect before correction. The compiled regression checks the committed receipt before settlement authorization, checks the ACK and host accounting, then verifies watermark advancement and exact observation timestamps. The [receipt ordering and audit contract](../architecture/decisions/0010-w03a-persistence-evidence.md#w03d-r1-receipt-timestamp-ordering) limits the change to the receipt summary. Manifest v15 adds two mandatory identities and retains the 154 prior assignments. Independent targeted reverification remains required.

Both full quality gates and production builds passed. Installed Node 24.14.0 reported 259 passed and 46 skipped. Signed and attested Node 24.16.0 reported 303 passed and two skipped. Every skipped identity passed on the complementary runtime. Installed skips comprised 10 lifecycle, six durable acknowledgement, one guarded transaction, eight durable intent and fence, nine observation transport, two native ownership, nine receipt and one runtime-attestation scenario. The signed skips were the two installed-runtime rejection scenarios. Manifest v15 preserved 154 assignments and rejected all 12 deliberate report mutations for its two added scenarios.

The working-tree inventory went from 12 modified tracked paths and 60 expanded untracked paths to 12 and 61. The sole new path is `src/core/domain/utc-timestamp.ts`. The other changes are confined to the receipt builder, the existing bar utility export, the two regressions, the qualification manifest and the W03D records.

The repeated DELETE/FULL sample settled three full 100-input batches at 315.6 inputs/second, with median dispatch-to-ACK and dispatch-to-confirmation times of 239.9 and 293.8 ms. The 240-input run modeled at 120 inputs/second completed at 114.7 inputs/second including final drain, with 7–15 inputs per batch. Its median ACK and confirmation times were 49.3 and 62.8 ms, and queue high-water was 15. The 45-entry statement registry peak and 412-byte retained settlement record matched the previous sample. The bounded runs showed no material regression and leave sustained throughput qualification deferred.

### W03E integrated differential qualification

The architect accepted W03D within disposable Windows scope and authorized W03E. The [comparison matrix and newly demonstrated discrepancies](../architecture/decisions/0010-w03a-persistence-evidence.md#w03e-integrated-differential-qualification) record the compiled-child harness, deterministic partitions, explicit expected outcomes and limits of equivalence. Manifest v16 adds six signed-runtime scenario identities to the prior 156. The candidate and reference implementations remain unchanged.

The qualification exposed a material mixed-precision latest-state and loss-group ordering defect in v5 and a separate reference receipt discrepancy. Complete equivalence and progression remain subject to architectural review. W04 remains unauthorized.

Both complete quality gates passed, including production builds. Installed Windows x64 Node 24.14.0 reported 259 passed and 52 skipped. Signed Windows x64 Node 24.16.0 reported 309 passed and two skipped, with SQLite 3.53.0 and source ID `2026-04-09 11:41:38 4525003a53a7fc63ca75c59b22c79608659ca12f0131f52c18637f829977f20b`. Qualification verified the release signature, artifact and executable identity, and the runtime probe, and rebuilt the native adapter from source. Each skip passed on the complementary runtime. All 156 previous manifest assignments were identical, and the validator rejected all 24 remove, rename, fail and skip mutations for the six additions.

The repeated complete-cycle measurements used the accepted W03D candidate benchmark with disposable DELETE/FULL databases. The reference remained a correctness oracle with full-table fingerprinting, so candidate timings are reported independently.

| Candidate measurement                                  |       Five full batches | 120-input/s paced workload |
| ------------------------------------------------------ | ----------------------: | -------------------------: |
| Acknowledged inputs                                    |                     500 |                      1,800 |
| Production interval and final drain                    |    1,538.4 ms / 0.03 ms |     14,992.8 ms / 111.8 ms |
| Effective throughput including drain                   |          325.0 inputs/s |            119.17 inputs/s |
| Batch occupancy and settlements                        | 100 each, 5 settlements |      7–31, 129 settlements |
| Dispatch to durable ACK, median and range              |  232.9 ms (223.1–307.3) |       47.5 ms (41.3–186.0) |
| Dispatch to settlement confirmation, median and range  |  285.0 ms (272.8–365.4) |       60.6 ms (52.9–203.4) |
| Queue peak / end / maximum residence                   |        100 / 0 / 7.3 ms |          31 / 0 / 251.9 ms |
| Host event-loop p99                                    |                 12.0 ms |                    11.7 ms |
| Physical SQLite page count                             |               50 to 190 |                  50 to 377 |
| Host RSS sample / peak sampled child RSS               |        77.2 / 276.3 MiB |           63.5 / 280.0 MiB |
| Statement registry peak / retained settlement identity |          45 / 412 bytes |             45 / 413 bytes |

Median reservation, fence, guarded effects, receipt validation and settlement times were 37.2, 16.9, 78.5, 92.9 and 49.2 ms for full batches and 8.9, 6.0, 16.5, 14.0 and 11.2 ms for paced batches. The four separate native commit medians were 3.8, 3.6, 5.2 and 3.6 ms for full batches and 3.5, 3.4, 4.5 and 3.6 ms for paced batches. Paced queue samples fluctuated without sustained accumulation and drained fully. Both workloads ended with zero receipt, journal and input-chunk evidence for completed batches. The repeat remained close to the signed W03D complete-cycle baseline, with a longer paced final drain (111.8 versus 82.1 ms). These short samples leave sustained throughput, physical containment and operational memory qualification to W06.

The expanded dirty inventory went from 12 modified tracked paths and 61 untracked paths to 12 and 62. The sole additional path is the differential test. Comparison against the 109 reviewed file hashes found differences only in the two qualification records and scenario manifest. No runtime limits or implementation sources changed.

### W03E-R1 chronological integrity remediation

The authorized correction brings candidate and reference latest-state decisions, reservation loss extrema and receipt validation into agreement at full UTC precision. An adjacent readiness comparison could reject a ready timestamp finer than the stored start timestamp. The corrected boundary retains sub-nanosecond precision through the 60-second interval. Manifest v17 keeps all 162 v16 assignments, changes both historical characterizations to require correct behavior, and adds the attested mixed-precision partition scenario. Seven targeted differential scenarios passed. The [comparison matrix and reference lineage](../architecture/decisions/0010-w03a-persistence-evidence.md#w03e-r1-chronological-integrity) record the exact defects and unchanged evidence contracts.

Direct verification also identified mixed-precision historical retention predicates that can select newer rows or miss older rows. The retention implementation requires an architectural decision on a bounded indexed comparison for existing rows. No retention, schema, migration, storage or transaction-boundary change was made. Progression remains withheld. W04, operational integration and WAL adoption remain unauthorized.

The complete installed Node 24.14.0 gate passed with 259 tests passed and 53 skipped. The signed Node 24.16.0 gate passed with 310 tests passed and two skipped, including release signature and artifact verification, the SQLite 3.53.0 version and source ID probe, and the native adapter build. Both production builds passed. Every runtime-specific skip passed on the complementary runtime. Manifest validation preserved all 162 prior assignments, and rejected all 12 remove, rename, fail and skip mutations for the three corrected or added timestamp scenarios. Prior interruption, reconciliation and evidence-boundary tests passed.

The signed candidate benchmark returned 312.62 inputs per second with 295.7 ms median confirmation over five 100-input batches, versus 325.0 and 285.0 ms in W03E. The 1,800-input paced workload returned 119.02 inputs per second with 59.6 ms median confirmation, versus 119.17 and 60.6 ms. Paced queue peak fell from 31 to 24, drained to zero, and the final drain increased from 111.8 to 131.5 ms. Median durable acknowledgement was 242.0 ms for full batches and 47.0 ms paced. Host event-loop p99 was 11.0 and 12.0 ms respectively. Both runs peaked at 45 prepared statements and retired all temporary evidence. The measurements are bounded disposable DELETE/FULL samples. Sustained qualification remains W06.

The expanded dirty inventory remained 12 modified tracked paths and 62 untracked paths, with the same paths in both snapshots. Changes were confined to timestamp logic, the existing differential suite, the scenario manifest and these two records.

### W03E-R2 chronological retention

W03E-04 is corrected and exercised in the disposable receipt-store schema v6. Both original defect reproductions, exact cutoff and tied-instant cases, nanosecond and finer differences, repeat bounded pruning, original timestamp preservation, indexed access and existing-row migration are covered. The fixtures exercise a process cut before index commit, an index installation error and an injected pruning failure. The v17 manifest assignments are preserved and v18 adds two scenarios on both runtimes. The [architecture decision](../architecture/decisions/0010-w03a-persistence-evidence.md#w03e-r2-chronological-retention) records the key, migration and operational boundary.

The installed Windows Node 24.14.0 gate passed with 261 tests passed and 53 skipped. The signed Windows Node 24.16.0 gate passed with 312 tests passed and two skipped, including all seven integrated differential scenarios. Both production builds passed. The signed gate verified the release and executable, SQLite 3.53.0 source identity and native adapter source build. Every skip passed on the complementary runtime. Manifest v18 preserves 163 previous assignments and rejects all 16 remove, rename, fail and skip mutations for the two new scenarios.

All four pruning candidate plans were two-sided index searches without a temporary sort. The loss lookup used the covering gap index. The signed disposable retention sample upgraded 10,000 rows in 84.5 ms, growing from 819 to 952 SQLite pages. Thirty-two calls with limit 100 removed 1,500 eligible expired rows and preserved 1,000 protected expired rows and 7,500 nonexpired rows. Median pruning time was 1.78 ms, with a 0.47–7.82 ms range. SQLite integrity passed. The sample excludes operational migration and sustained qualification.

The unchanged candidate completed five 100-input batches at 302.94 inputs/s with 306.2 ms median confirmation, versus 312.62 inputs/s and 295.7 ms in W03E-R1. The 1,800-input paced sample ran at 119.53 inputs/s with 65.0 ms confirmation, versus 119.02 inputs/s and 59.6 ms. Its queue peaked at 39 versus 24 and drained to zero in 68.0 ms versus 131.5 ms. Both completed evidence retirement. The samples use disposable DELETE/FULL databases. Sustained qualification remains W06.

The expanded dirty inventory went from 12 modified tracked paths and 62 untracked paths to 12 and 63. The sole new path is the retention query module. The store, receipt tests, manifest and two qualification records were updated in place.

### W04A replacement-process inspection

The architect accepted W03E within its disposable Windows scope and authorized W04A. The [inspection contract and interruption matrix](../architecture/decisions/0010-w03a-persistence-evidence.md#w04a-replacement-process-inspection) describe exclusive replacement ownership, classification of pinned evidence and the fenced lifecycle. The contract leaves the accepted reference and all persistence transaction boundaries in place. Recovery actions, reconstruction and eligibility changes remain unauthorized.

The replacement tests used actual process cuts before and during reservation, at RESERVED, during and after execution fencing, during and after guarded effects, after receipt validation, and during and after settlement. A second native opener was rejected while the original process held ownership. Repeated inspection returned the same facts and left the database bytes stable after SQLite recovery. The tests also rejected dispatch to the inspection child, preserved an invalid receipt as AMBIGUOUS, rejected an incompatible schema without rewriting it, and matched the unchanged reference for all three identifiable outcomes. The reference effect failure was injected separately and is application rollback evidence.

| Signed DELETE/FULL COMMITTED inspection                                | 1,000 prior observations | 10,000 prior observations |
| ---------------------------------------------------------------------- | -----------------------: | ------------------------: |
| Host start to classified report                                        |                 391.4 ms |                  395.6 ms |
| Child startup before inspection                                        |                 182.1 ms |                  193.4 ms |
| Initial runtime attestation                                            |                  80.6 ms |                   82.3 ms |
| Native ownership acquisition                                           |                   2.2 ms |                    2.3 ms |
| Schema and startup integrity checks                                    |                  12.5 ms |                   26.3 ms |
| Bounded inspection including outcome classification                    |                  20.9 ms |                   20.3 ms |
| Receipt validation within inspection                                   |                  11.8 ms |                   10.8 ms |
| Remaining reservation inspection and classification within that sample |                   9.1 ms |                    9.5 ms |
| Prepared statement registry / sampled child RSS                        |           19 / 239.0 MiB |            19 / 239.4 MiB |

The benchmark verified indexed lookups for observation identity and the guarded catalog key. Schema and integrity checks are startup costs. The bounded inspection samples establish neither a throughput guarantee nor operational durability.

Both complete quality gates and builds passed. Installed Node 24.14.0 reported 261 passed and 57 skipped. Signed Node 24.16.0 and SQLite 3.53.0 reported 316 passed and two skipped. Release signature, artifact and executable identity, SQLite source identity and native source build verified. All skips passed on the complementary runtime. Manifest v19 retains the 165 v18 assignments, adds four attested scenarios and rejects all 16 remove, rename, fail and skip mutations of the new mandatory identities.

The expanded inventory went from 12 modified tracked paths and 63 untracked paths to 12 and 64. The sole new path is the versioned recovery inspection protocol. Source changes are confined to persistence lifecycle, guarded outcome inspection and frame handling, with qualification tests, manifest and these two records updated in place.

#### W04A-R1 recovery report immutability

The controller now keeps a detached and deeply frozen copy of its validated child report. The application regression attempts top-level and nested changes across reserved, execution-fenced, committed, absent and settled fixtures. The original implementation failed on the first attempted mutation. The [publication contract](../architecture/decisions/0010-w03a-persistence-evidence.md#w04a-r1-report-publication) describes the private snapshot, static read-only types and unchanged recovery authority.

Both complete gates and production builds passed. Installed Node 24.14.0 reported 261 passed and 58 skipped. Signed Node 24.16.0 and SQLite 3.53.0 reported 317 passed and two skipped, with release, artifact, executable, SQLite source identity and native source build verification. Every skip passed on the complementary runtime. Manifest v20 preserves all 169 v19 identities and adds the attested publication scenario. It rejected all four remove, rename, fail and skip report mutations for the addition.

Signed disposable COMMITTED inspection took 374.5 and 378.6 ms from host start to publication with 1,000 and 10,000 prior observations. Bounded inspection took 20.1 and 19.2 ms respectively, and both samples used 19 prepared statements. The previous independent samples took 374–388 and 391–394 ms end to end. These bounded samples do not establish sustained recovery performance. The expanded dirty inventory remained 12 modified tracked and 64 untracked paths. No file was added.

### W04B authorized recovery actions

A signed disposable reproduction reached NOT_COMMITTED with 60 original loss groups. The minimum 120 gap and loss effects exceed the accepted 64-control-effect cap, and the business plan rejects counting those effects as inserted or duplicate observations. No W04B action is enabled. The [architectural decision record](../architecture/decisions/0010-w03a-persistence-evidence.md#w04b-architectural-decision-required) details the proposed recovery-specific guarded attribution and bounded terminal record. W04A remains independently accepted in the disposable Windows scope.

The second signed probe also confirmed the v5 triggers reject advancement and retirement of the RESERVED slot, even with a matching sequence and reservation binding inserted into the terminal slot inside a disposable transaction. Rollback preserved the original database bytes. The probes were kept outside the repository. An illustrative maximum-width JSON layout used 623 bytes for authorization, 820 for terminal metadata and 964 for confirmation across the sample envelopes. These figures are feasibility measurements. A finalized codec and its enforced maxima remain part of the architectural decision.

Existing manifest v20 retains all 170 mandatory identities, including W04A-R1. Both complete gates and production builds passed. Installed Node 24.14.0 reported 261 passed and 58 skipped. Signed Node 24.16.0 and SQLite 3.53.0 reported 317 passed and two skipped. Every skip passed on the complementary runtime. The unchanged W04A inspection benchmark reported 373.6 and 413.5 ms to publication for 1,000 and 10,000 prior observations, with 19.2 and 22.8 ms bounded inspection and 19 statements at both sizes. W04B action benchmarks, process cuts, action-reference comparisons and mandatory scenarios remain pending implementation. The expanded worktree inventory stayed at 12 modified tracked paths and 64 untracked paths. Only these two qualification records were edited.

#### W04B-R1 evidence ceiling

The approved recovery-specific direction resolves the control-effect count blocker. A signed fixture established that the 240-effect fan-out can be reached and that the same valid NOT_COMMITTED reservation can fill the entire 256 KiB plan and group envelope. Its actual pinned plan and groups used 247,020 and 15,124 bytes. No additional recovery plan can coexist in that envelope without a different accounting or evidence lifetime contract. Normal limits and the W04A inspection path remain intact. The [cardinality proof and aggregate evidence decision](../architecture/decisions/0010-w03a-persistence-evidence.md#w04b-r1-recovery-fan-out-and-aggregate-evidence) record the blocker. Recovery actions remain disabled.

Both complete quality gates and production builds passed on the retained baseline. Installed Node 24.14.0 reported 261 passed and 58 skipped. Signed Node 24.16.0 with SQLite 3.53.0 reported 317 passed and two skipped. All skip identities were complementary, and manifest v20 matched its prior hash and validated all 170 mandatory scenarios. The signed W04A baseline repeated at 375.0 and 389.1 ms to report for 1,000 and 10,000 prior observations, with 19.0 and 20.2 ms of bounded inspection and 19 prepared statements at both histories. These were inspection samples. W04B action latency, terminal codec qualification, durable settlement at maximum fan-out, interruption, reference comparisons and repeat confirmation remain pending. The expanded inventory remained 12 modified tracked and 64 untracked paths, and only the two architecture and remediation records changed.

#### W04B-R2 streaming feasibility

The signed disposable prototype used a preflight effect commitment and incremental suffix proof before issuing each existing one-use guarded permit. It ran the saturated 60-group fixture while retaining all 262,144 bytes of original plan and group evidence, with no second encoded plan or temporary staging table. The maximum plan performed 240 effects. The [feasibility contract](../architecture/decisions/0010-w03a-persistence-evidence.md#w04b-r2-transaction-local-streaming-feasibility) records attribution, the atomic retirement prototype and terminal evidence continuity. Production recovery remains disabled.

The 240-effect run completed at both 1,000 and 10,000 prior observations in 1.81 and 1.76 seconds from replacement launch to confirmation. The shared-channel run completed 150 effects while retaining all 60 loss groups. Four Windows process cuts exercised restoration before commit and reconciliation after lost confirmation. A separate injected commitment mismatch refused the next permit and restored the original bytes. Subsequent independently checked postimages preserved latest values and times, condition thresholds and side, and the original loss-group fields.

Both complete gates and production builds passed. Installed Node 24.14.0 reported 261 passed and 58 skipped. Signed Node 24.16.0 with SQLite 3.53.0 reported 317 passed and two skipped. Manifest v20 matched its prior hash, validated all 170 mandatory scenarios, and all skip identities were complementary. The temporary prototype and signed probe ran outside the repository. Only the architecture and remediation records changed, and the expanded inventory stayed at 12 modified tracked paths and 64 untracked paths. Recovery integration, the committed-outcome action and production terminal and confirmation transport remain for architectural acceptance and subsequent W04B work.

#### W04B-R3 committed integration

The disposable child integrates explicit COMMITTED settlement, exact repeated authorization, and retained v1 and v2 confirmation reconciliation without resuming dispatch. A signed one-group NOT_COMMITTED reservation identified a separate blocker: the required gap update is three bytes over the accepted guarded permit image cap. Known-loss settlement remains disabled pending the [recovery permit decision](../architecture/decisions/0010-w03a-persistence-evidence.md#w04b-r3-committed-integration-and-recovery-permit-boundary). The saturated and shared streaming results remain prototype evidence.

The compiled child passed five new mandatory checks. They covered exact COMMITTED authorization and repetition, precommit rollback and postcommit lost confirmation, retained normal reconciliation and refusal of non-committed targets, the committed terminal codec, and signed recovery performance. The unchanged reference settled an already committed receipt without changing its observations. Integrated confirmation rechecks the canonical retained seal and watermark. The v2 body does not retain a row-by-row business locator after the original evidence retires, so later confirmation cannot recertify the current contents of every touched row.

The signed permit probe also verified that SQLite rebuilt the exact required next image from the original image and a 69-byte candidate delta, totaling 16,453 bytes of representation in this fixture. This is a representation probe. A production delta permit and its independent SQLite guard, explicit attribution and crash qualification still require an architectural decision.

| Integrated COMMITTED sample               | 1,000 prior observations | 10,000 prior observations |
| ----------------------------------------- | -----------------------: | ------------------------: |
| Replacement startup to inspection         |                 376.2 ms |                  380.0 ms |
| Inspection work inside child              |                  18.8 ms |                   21.0 ms |
| Revalidation and settlement before COMMIT |                  12.2 ms |                   11.9 ms |
| COMMIT                                    |                   3.8 ms |                    5.3 ms |
| Authorization to confirmation             |                  24.2 ms |                   21.7 ms |
| Repeat authorization to confirmation      |                   6.6 ms |                    7.1 ms |

Each sample reused the existing four original journal rows, used 19 statement templates for inspection and prepared two more during recovery, and wrote an 803-byte terminal body. The valid widest-field terminal sample was 866 bytes and its conservative width bound was 876 bytes. Rollback-journal size sampled before COMMIT was 33,344 bytes in each history. Child RSS was approximately 239 and 241 MiB. These measurements cover the integrated committed path. Known-loss action performance and the integrated 240-effect and 150-effect workloads remain pending.

Manifest v21 preserved all 170 prior assignments, added five and rejected 24 missing, renamed, failed or skipped report mutations. Both complete gates and production builds passed. Installed Node 24.14.0 reported 262 passed and 62 skipped. Signed Node 24.16.0 with SQLite 3.53.0 reported 322 passed and two skipped, with every skip covered on the complementary runtime. The expanded inventory went from 12 modified tracked paths and 64 untracked paths to 12 and 65. The versioned recovery-action module was the sole new path.

### W04B-R4 recovery-only permits

The disposable replacement child now supports explicitly authorized known-loss settlement and idempotent confirmation. The [R4 architecture and verification contract](../architecture/decisions/0010-w03a-persistence-evidence.md#w04b-r4-recovery-only-delta-permits-and-known-loss-settlement) records the exact row verification, permit budget, retained evidence and process cuts. Production operational integration, WAL adoption and W04C remain outside this increment. Whole-host accounting reconstruction and eligibility rebaseline still require their authorized increments. M02-05 remains open and M02 remains unapproved. DI-01 and DI-02 remain separate, and the December 4 incident remains unattributed.

Manifest v22 retains the 175 v21 scenario identities and runtime assignments and adds four R4 entries. The installed Node 24.14.0 report contains 263 passes and 65 skips. The signed Node 24.16.0 report contains 326 passes and two skips. Every skipped assertion passed on the complementary runtime. The manifest validator rejected all 20 missing, renamed, failed or skipped mandatory R4 fixture reports used in the negative audit. The signing and native build gate verified the Node release signature and artifact and executable pins, rebuilt the Windows addon, and attested SQLite 3.53.0 and the pinned source ID.

#### W04B-R5 targeted remediation

Terminal inspection and repeated authorization now refuse effect counts outside the bounds established by verified surviving loss groups. Known-loss recovery now includes the authorization time in existing-gap chronology and preserves the stored spelling of tied timestamps. The [R5 design contract](../architecture/decisions/0010-w03a-persistence-evidence.md#w04b-r5-terminal-integrity-and-gap-chronology) records the effect-count derivation and tie order. Both new signed regressions reproduced their corresponding failures against the prior compiled child. Manifest v23 carries forward the 179 existing assignments and adds the two R5 tests. W04B remains subject to targeted independent reverification.

On the signed runtime, the repeated 240-effect workload took approximately 1,542 ms from authorization to confirmation at 1,000 prior observations and 1,405 ms at 10,000. Repeat confirmation took 21 and 20 ms, respectively. Both runs used 240 journal rows and the same exact original evidence envelope. The shared 150-effect workload also passed. The samples show no material increase in repeat confirmation versus the independent pre-remediation samples, but they do not establish scaling or sustained performance.

Manifest v23 validates 181 mandatory assignments. The installed runtime test report records 263 passes and 67 skips. The signed runtime report records 328 passes and two skips. Every skip passed on the complementary runtime, and the manifest validator rejected eight missing, renamed, failed or skipped versions of the new mandatory results.

### W04C accounting implementation and resumption decision

The disposable candidate reconciles surviving-host counters from validated recovery confirmation and initializes a fresh replacement epoch with a bounded historical view. Prior volatile counts and external provider loss remain unknown after whole-host termination. Dedicated signed scenarios cover exact-once committed and known-loss retirement, epoch and confirmation mismatch, accounting conservation, fresh replacement initialization, and actual host interruption with volatile-only queued observations. Dispatch stays fenced. The [W04C decision record](../architecture/decisions/0010-w03a-persistence-evidence.md#w04c-host-accounting-and-resumption-design-dependency) records the durable generation and control-budget constraints and the proposed bounded resumption protocol.

The ordinary guarded planner accepted 64 synthetic controls and refused 65, 122 and 152. The signed accounting-only samples at 1,000 and 10,000 prior observations measured 456 to 497 ms to replacement inspection publication, 16 to 32 ms in bounded inspection, 20 to 28 ms for committed settlement, 51 to 53 ms for known-loss settlement and under 0.5 ms for in-memory retirement. The benchmark queued at most two inputs, used 18 to 19 statements at inspection, and retained one 790- to 803-byte terminal. RSS at inspection was approximately 239 to 241 MiB. Eligibility, time to resumption, and time to a fresh eligible observation are outside these measurements.

Manifest v24 retains the 181 prior scenario assignments and adds three signed-runtime accounting scenarios. The installed report recorded 263 passes and 70 skips. The signed report recorded 331 passes and two skips. Exact complementary skips were verified, and the manifest rejected all 12 altered reports for the new mandatory scenarios.

#### W04C-R1 identity separation and remaining permit decision

Qualified dispatch now carries a transport UUID independently of the generation and sequence used by durable evidence. Real Windows child tests reject stale transport, a legacy downgrade, an unrelated generation and the wrong next sequence before reservation. The earlier host accounting scenarios remain in force. The [R1 decision record](../architecture/decisions/0010-w03a-persistence-evidence.md#w04c-r1-identity-separation-and-single-row-rebaseline-conflict) documents the independently reproduced single-row rebaseline image and permit conflict. Dispatch remains fenced following recovery while this decision is open.

In signed DELETE/FULL samples at 1,000 and 10,000 prior observations, replacement inspection publication took 392 to 427 ms. The bounded inspection stage took 19 to 20 ms. Committed settlement took 19 to 20 ms, known-loss settlement took 45 to 52 ms, and host accounting reconciliation took under 0.25 ms. The samples used 18 to 19 statements at inspection, a peak queue depth of two and 790 to 803 terminal bytes. They end at host reconciliation, before checkpoint creation or authorization to dispatch.

Manifest v25 retains all 184 v24 assignments and adds the signed transport test and the cross-runtime representation regression. The reports recorded 264 passes and 71 skips on installed Node 24.14.0 and 333 passes and two skips on signed Node 24.16.0. Every skip passed on the complementary runtime, and the manifest validator rejected all 12 altered mandatory R1 reports.

#### W04C-R2 bounded gap lifecycle and durable reservation witness

The signed disposable lifecycle fixture updated the oversized interruption gap and closed it through the existing fresh observation eligibility planner. Independent regressions exercised maximum codec sizes and guarded rollback. The compiled durable candidate separately rejected a 16-input batch whose valid full gap witnesses alone filled the 256 KiB reservation limit. The [R2 decision record](../architecture/decisions/0010-w03a-persistence-evidence.md#w04c-r2-bounded-gap-lifecycle-and-durable-witness-decision) documents the full affected lifecycle, the bounded permit representation, and the proposed compatible gap witness. Checkpointed rebaseline and controlled writer resumption remain pending.

The signed reservation boundary control settled 15 wide-gap inputs at watermark one. Sixteen failed before reservation and left the original file unchanged. In the isolated signed DELETE/FULL fixture at 1,000 and 10,000 prior observations, the one-row interruption took 14.8 and 8.5 ms. One eligible closure took 16.4 and 9.6 ms, with three permits covering the observation, latest row and gap. Opening and closing yielded 16,392- and 16,454-byte images in those samples. The two operations grew the main-file page count by four and three pages, respectively. Sampled process RSS was 156 and 181 MiB. These are single-gap samples. Checkpoint and recovery-to-resumption measurements remain pending.

Manifest v26 retains all 186 prior assignments and adds four R2 scenarios. The installed runtime report recorded 266 passes and 73 skips, and the signed report recorded 337 passes and two skips. Each skip passed on the complementary runtime. All 24 altered mandatory reports for the R2 scenarios were rejected.

#### W04C-R3 compact durable gap witness and combined resource decision

The disposable schema v7 child writes plan v4 with complete live catalog verification and compact gap disclosures. The original v3 recovery path remains available on its accepted schema. The signed child processed the formerly refused 16-gap workload and a 100-input, 60-channel case at the exact 512 KiB canonical input limit. Windows process cuts qualified the compact recovery path. Further qualification demonstrated two simultaneous resource concerns outside the gap witness itself. The [R3 design and resource analysis](../architecture/decisions/0010-w03a-persistence-evidence.md#w04c-r3-compact-durable-gap-evidence-and-combined-resource-decision) records the measured limits and proposed coordinated resolution. Checkpointed resumption and the remaining whole-host matrix remain pending.

The two-leaf signed samples at 1,000 and 10,000 prior observations used 78,015 bytes of combined evidence for the 100-input history-only case. Compact witness construction took 43 and 59 ms, validation took 23 and 33 ms, and the child used 40 registered statements. A separate 16-closure committed recovery measured 519 and 1,150 ms to replacement report and 63 and 149 ms from recovery authorization through confirmation. The compact receipt path used 21 statements at inspection and an 805-byte retained terminal. The recovered main files measured 1,200,128 and 8,003,584 bytes. The samples ran alongside qualification activity and do not establish scaling, sustained throughput or recovery-to-resumption performance.

Manifest v27 preserves all 190 prior scenario assignments and adds three signed R3 scenarios. The installed report records 266 passes and 76 skips. The signed report records 340 passes and two skips. Exact complementary coverage passed, and the validator rejected all 12 altered mandatory R3 reports.

#### W04C-R4 combined evidence and writer resumption

The schema v8 qualification child settled all three formerly refused workloads. Prior duplicates preserved their original payloads and receipt times. Exact wide-gap updates retained both reasons and passed complete OLD and NEW checks. The [R4 architecture decision](../architecture/decisions/0010-w03a-persistence-evidence.md#w04c-r4-combined-evidence-and-checkpointed-resumption) records the v5 commitment, compatibility, 1 MiB reservation and 8 MiB working-image limits, and the disposable physical admission policy.

| Signed workload                                            | Plan + groups | Witnesses | Loss groups | Working images | Journal file |   Main file | Statements |
| ---------------------------------------------------------- | ------------: | --------: | ----------: | -------------: | -----------: | ----------: | ---------: |
| 60 wide closures                                           |      77,048 B |  28,604 B |    15,114 B |    2,028,422 B |    612,008 B | 1,032,192 B |         45 |
| 60 gap witnesses and 40 prior duplicates                   |      84,265 B |  46,661 B |    15,234 B |       32,990 B |     74,384 B | 1,380,352 B |         40 |
| 100 prior duplicates                                       |      76,044 B |  45,509 B |    15,234 B |            0 B |     29,240 B | 1,847,296 B |         36 |
| Exact 512 KiB, 60 wide closures and 40 in-batch duplicates |      83,208 B |  28,604 B |    15,234 B |    2,617,622 B |    612,008 B | 2,187,264 B |         45 |

These samples had 181, 60, zero and 181 business mutation permits respectively. Sampled RSS was 198,033,408, 178,089,984, 271,958,016 and 140,218,368 bytes. The workloads took about 485, 281, 211 and 676 ms respectively through the instrumented durable protocol. Witness construction took 36 to 59 ms and witness validation took 9 to 28 ms. The v8 exact-input case used all 60 groups and channels, with 40 redeliveries sharing the channels. The separate schema v7 control still requires 524,288 canonical input bytes and 78,015 evidence bytes. The resource-boundary fixture verifies exact byte acceptance and overflow refusal independently from full business loads. RSS and SQLite allocation samples do not establish operating-system memory or aggregate disk ceilings.

The maximum-shape process-cut tests also reopened a mixed v5 reservation and settled proven known loss, rolled back an interrupted 60-closure execution while retaining the ambiguous intent, and reopened a committed 60-closure receipt through committed recovery and terminal reconciliation. Repeat authorization returned the existing terminal. Inspection by another exclusively owned replacement verified the settled watermark and absent unresolved intent.

The signed replacement process completed the authorized 30-symbol, 152-effect rebaseline after real process cuts before and after checkpoint initialization, during and after the first chunk, during a later chunk, and immediately before and after completion. A separate matrix terminated the whole host around durable dispatch, recovery, accounting, checkpoint progress and resumed settlement. The legacy actual host exit case for volatile-only queued input remains mandatory. The tests verify original generation fencing, new accounting epochs, continuation without duplicated effects, and actual renewed settlement at sequences two, three and four. The resumed child verified history-only processing for stale input, prior uncertainty, fresh eligibility, wide-gap closure without lost chronology, condition rearming without fabrication, and a later attributable crossing. The inherited differential cases continue to use the unchanged corrected reference. The new resumed-writer cases use independent expected outcomes and database inspection.

| Signed recovery stage                                       | Approximately 1,000 historical observations, cut during the first chunk | Approximately 10,000 historical observations, cut after checkpoint completion |
| ----------------------------------------------------------- | ----------------------------------------------------------------------: | ----------------------------------------------------------------------------: |
| New process startup and report                              |                                                                  428 ms |                                                                        550 ms |
| Retained terminal reconciliation                            |                                                                 10.0 ms |                                                                        5.8 ms |
| Host accounting reconciliation                              |                                                                 0.24 ms |                                                                       0.05 ms |
| Authorized checkpoint continuation through resumed dispatch |                                                                  552 ms |                                                                         86 ms |
| First resumed settlement                                    |                                                                  120 ms |                                                                        136 ms |
| Fresh observation intake through its settlement             |                                                                  113 ms |                                                                        133 ms |
| Three sequential settlements total                          |                                                                  324 ms |                                                                        371 ms |
| Checkpoint size                                             |                                                                   783 B |                                                                         783 B |
| Main file after verified rebaseline                         |                                                             1,572,864 B |                                                                   8,380,416 B |
| Sampled child RSS                                           |                                                           264,822,784 B |                                                                 172,494,848 B |

The 1,000-row continuation spent about 436 ms across 30 guarded chunks, 56 ms on final effects and completion verification, and 4 ms on the completion commit. The 10,000-row continuation verified the existing completed checkpoint without executing its chunks again. The fresh intake-to-settlement sample includes the eligible wide-gap closure. The cohorts have different durable cut points. Test-driven eligible event times and deliberate eligibility waits are separate from processing latency. Three sequential single-observation settlements are a latency sample, with no sustained throughput claim.

Manifest v28 retains the 193 v27 scenario identities and runtime assignments and adds four R4 scenarios. Installed Node 24.14.0 recorded 267 passes and 79 skips. Signed Windows x64 Node 24.16.0 with SQLite 3.53.0 recorded 344 passes and two skips. Each skip passed on the complementary runtime. The manifest verifier rejected all 20 altered R4 reports covering removal, renaming, failure and skipping of a required scenario.

The preserved branch and HEAD began with 12 modified tracked paths and 69 untracked paths. Handoff has 12 modified tracked paths and 71 untracked paths, with the compact observation and rebaseline modules accounting for the two new paths. W04D depends on independent verification of the original-generation resumption fence, accounting reconciliation and fresh eligibility, followed by separate owner authorization. M02-05 remains open and M02 remains unapproved. Operational WAL and W05 remain unauthorized. DI-01 and DI-02 remain separate. The December 4 incident remains unattributed.

#### W04C-R5 repeated interruption and idle writer recovery

The two independent findings concern a replacement interrupted at the same durable watermark and a surviving host with an idle, fully reconciled writer. The checkpoint now records activation separately from completion before dispatch. An already activated operation cannot authorize another writer. A new interruption may establish a later eligibility boundary at the same watermark. Idle reconciliation compares the current authoritative confirmation to the bounded locally confirmed settlement and leaves all counters unchanged. The [R5 architecture decision](../architecture/decisions/0010-w03a-persistence-evidence.md#w04c-r5-activation-and-idle-recovery) records continuation and supersession rules.

The pre-R5 compiled writer reproduced both failures. The corrected signed cases passed for idle reconciliation, interruption after durable activation with a lost confirmation, and repeated interruption with no watermark advancement. After the second interruption, the 14:12 observation remained historical, and the fresh observation closed the gap using the 14:21 boundary. Manifest v29 preserves all 197 assignments from v28 and adds three signed cases. The installed gate recorded 267 passes and 82 skips, and the signed gate recorded 347 passes and two skips. All skips passed on the complementary runtime. The verifier rejected 12 altered R5 reports.

The activation checkpoint update added one transaction and 80 encoded bytes to a legacy checkpoint with the same fields. The 30-symbol sample occupied 863 bytes after activation. Instrumented samples took 4.8 to 9.6 ms for activation recording and 0.05 to 0.18 ms for idle accounting reconciliation. These are disposable process-recovery measurements.

#### W04D integrated recovery lifecycle

| Scenario                            | Compiled-child qualification                                                                                                                                                             |
| ----------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| A. Continuous execution             | New W04D mixed batches verify three settlements, original payload and receipt times, latest state, catalog links and two attributable crossings.                                         |
| B. Committed recovery               | New W04D process cut after effects commit. Recover the exact-input batch without replay, reconcile the original counts, rebaseline and activate, then settle sequences two through four. |
| C. Proven known loss                | New W04D RESERVED cut. Verify two original loss groups and unknown external loss, reconcile the surviving host, rebaseline, then settle historical, fresh and crossing observations.     |
| D. Ambiguous containment            | New W04D cut during execution. Roll back the effects, keep two uncertain observations and preserve the original EXECUTING reservation. Dispatch remains fenced.                          |
| E–F. Idle and repeated interruption | Mandatory R5 actual child cases verify zero-counter reconciliation, lost activation confirmation, same-watermark rebaseline and fresh eligibility.                                       |
| G. Whole-host replacement           | Mandatory R4 whole-host cuts and the existing volatile-only cut preserve a fresh accounting epoch, separately retained durable outcomes and unknown prior volatile counts.               |
| H. Interrupted rebaseline           | Mandatory R4 checkpoint cuts cover initialization, chunks, completion before activation and resumed durable dispatch.                                                                    |
| I. Maximum supported workload       | W04D recovers the exact 524,288-byte batch with 60 wide closures and 40 duplicates and settles again. The mandatory R4 30-symbol, 152-effect case qualifies the full rebaseline shape.   |

The three successful new lifecycle cohorts admit 114 observations in total. They account for 112 durable acknowledgements, comprising 69 inserts and 43 duplicates, and two proven losses. No inputs are abandoned in these cohorts. Six new batches settle across two recovered writers, and four condition events retain their originating observation IDs. The contained case is separate and retains two uncertain observations at watermark zero. The new cohorts measure a peak queue depth of 100. Existing differential qualification retains the unchanged reference.

In one signed sample, continuous batches settled in 86–117 ms. Committed recovery took 631 ms through replacement readiness, 149 ms for authorized recovery and 316 ms through rebaseline and activation. The corresponding known-loss stages took 406, 44 and 105 ms. First resumed settlements took approximately 95 and 102 ms, and the fresh eligible settlements took about 89 and 96 ms. These elapsed samples use fixed synthetic event timestamps and include fixture scheduling. They do not measure sustained throughput. W05 depends on independent W04D acceptance and separate authorization for physical capacity qualification.

In a second signed run, activated checkpoints measured 852 bytes after committed recovery and 851 bytes after known-loss recovery. Sampled registered statement counts peaked at 51 in the new scenarios. The largest sampled main file was 2,187,264 bytes, the largest sampled rollback journal during resumed settlements was 107,216 bytes, and sampled process RSS peaked at 284,217,344 bytes. These are allocations observed in the fixtures. SQLite page caps, logical evidence limits and process RSS measure different resources.

Manifest v30 preserves all 200 v29 scenario identities and runtime assignments and adds two attested scenarios. Installed Node 24.14.0 recorded 267 passes and 84 skips. Signed Node 24.16.0 with SQLite 3.53.0 recorded 349 passes and two skips. All 86 skips passed on the complementary runtime, and the verifier rejected all eight altered W04D reports.

#### W05A physical storage assessment

Read-only Windows storage queries verified separate local NTFS volumes with 4 KiB allocation units. C: is a 1 TB NVMe SSD with 374.3 GB free at the sample. D: is a 4 TB SATA HDD with 3.60 TB free. The [W05A storage assessment](../architecture/decisions/0010-monitor-sqlite.md#w05a-physical-storage-assessment-and-recommendation) recommends qualifying a 96 GiB main-file and 128 GiB aggregate active WAL/FULL tier on C:, with a 64 GiB independent free-space floor and snapshot and staging capacity on D:.

The bounded synthetic reference runs reproduced held-reader contention under DELETE/FULL and incomplete WAL checkpoint progress under a pinned reader. Mixed C: and D: WAL/FULL p95 transaction times were approximately 4 and 63 ms. The mixed WAL allocation probe measured 42,106,880 B across main, WAL and SHM before truncation. The projected representative retained main footprint ranges from about 16 GiB for one symbol to 225 GiB for 30 under the documented activity assumptions. The current production persistence path, 128 MiB budget and seven-day policy stay in force. W05B requires owner approval of the tier, workload and containment strategy. Archive entitlement, integrated WAL recovery, physical containment and operating-system or power-loss durability remain outside this result.

The full installed and signed gates passed, including production builds. Installed Node 24.14.0 reported 267 passes and 84 skips. Signed Node 24.16.0 with SQLite 3.53.0 reported 349 passes and two skips. Manifest v30 retained 202 mandatory identities and all 86 skips passed on the complementary runtime. The repository changes are limited to this record and the storage ADR.

#### W05B disposable integrated WAL and storage work

The [W05B storage contract](../architecture/decisions/0010-monitor-sqlite.md#w05b-disposable-wal-implementation-and-containment-gate) records the explicit WAL/FULL qualification mode, native allocation sampling, host-directory transaction profiles, checkpoint behavior, bounded chronological maintenance and verified snapshot/staged migration. The synthetic WAL tests exercise the compiled child and cover committed, proven-loss and ambiguous outcomes, idle and whole-host recovery, full checkpointed rebaseline and resumed eligibility.

The original plan included a fixed one GiB disposable VHDX. Provisioning stopped before disk creation because the shell lacked an elevated Windows administrator token. R1 supersedes the original fixed-volume acceptance requirement. Operational storage and runtime defaults remain in force.

In the held-reader test, the writer settled through watermark seven and then returned STORAGE_PRESSURE before another reservation. The last sample reported about 2.16 MB allocated to WAL and a passive checkpoint of 45 out of 471 frames. Once the reader closed, a fresh host inspected the original terminal, rebaselined, activated and settled the next sequence. Interrupted chronological pruning preserved the pre-prune rows and cleared no authoritative reservation. The normal pruning case deleted the strictly older row and retained the equivalent cutoff and later timestamps. The C:-writer to D:-stage runs restored the verified snapshot and verified a settled DELETE-to-WAL staged copy with the original source unchanged.

A short host/compiled-child comparison admitted 1,440 observations in 48 batches per mode. DELETE/FULL measured 110 observations/s with approximately 228/375/1,737 ms p50/p95/p99. WAL/FULL measured 168 observations/s with approximately 170/236/283 ms p50/p95/p99, an 8,190,592-byte peak sampled WAL length, and 30 peak queued observations in each mode. These sequential spot samples ran on C: during local qualification activity, with no held reader. They do not establish sustained rates or an isolated performance regression. The D: staging sample took about 709 ms for snapshot creation and 95 ms for restoration. The acceptance blockers remain physical containment and its admission contract, plus the remaining interrupted maintenance and migration evidence identified in the ADR.

Manifest v31 preserves all 202 prior mandatory identities and adds nine signed WAL scenarios. The final reports recorded 267 passes and 93 skips on installed Node 24.14.0, and 358 passes and two skips on signed Node 24.16.0 with SQLite 3.53.0. All 95 skips passed on the complementary runtime, and the manifest verifier rejected all 36 altered W05B reports. The first final signed attempt timed out on the existing exclusive-ownership scenario while a separate benchmark was running. The scenario passed in isolation and in the clean attested report.

#### W05B-R1 dedicated directories

The owner replaced the fixed-volume acceptance requirement with application-enforced capacity management in dedicated configurable directories. The [R1 storage contract](../architecture/decisions/0010-monitor-sqlite.md#w05b-r1-dedicated-directory-capacity-management) records the active and secondary accounting domains, explicit path checks, warning and recovery reserve behavior, and the residual risk of unrelated volume use and allocation races. The proposed operational paths, storage sizes and seven-day policy remain proposals for a later authorized rollout. No operational path was created.

R1 qualifies active auxiliary allocation, multi-window pruning, persisted historical audit, a cut during SQLite backup, a cut within staged migration, and refusal to snapshot unresolved committed effects. Earlier W05B release builds and qualification results remain the baseline. The previously observed ownership-test timeout and passing reruns are retained above.

The dedicated-directory pressure case charged a 4 MiB synthetic maintenance file and refused the next batch before reservation, keeping watermark one and its settled observation. The 36-observation prune ran through three windows, updated the catalog and preserved SQLite integrity. The follow-up windows exercised all seven guarded relations and reverse catalog membership. The C:-writer to D:-stage fixtures passed snapshot restoration and staged migration.

The 1,440-observation integrated repeat measured about 184 observations/s on WAL/FULL with 160/194/213 ms p50/p95/p99 settlement times. The matched DELETE/FULL sample measured about 164 observations/s and 179/203/249 ms. Both peaked at 30 queued observations. These are short samples rather than sustained results. The complete installed and signed gates and production builds passed. Manifest v32 retains all 211 prior assignments and adds three attested R1 cases. Installed Node recorded 267 passes and 96 skips. Signed Node recorded 361 passes and two skips. All 98 skips passed on the complementary runtime, and the verifier rejected all 12 altered R1 reports.

#### W05B-R2 cursor compatibility and snapshot validation

Both W05C findings reproduced in the pre-R2 compiled writer. The replacement with `[legacy-audit` returned `DATABASE_REJECTED` after recording watermark two. A settled database with an authentic orphaned receipt published and restored even though authoritative inspection returned `UNAVAILABLE`.

The [R2 storage contract](../architecture/decisions/0010-monitor-sqlite.md#w05b-r2-audit-format-and-snapshot-validation) records the bounded audit rewind for ambiguous schema-8 data, the atomic transition to the explicitly marked encoding, and the shared nonmutating durable-state validation. The mandatory disposable cases cover legacy cursor bytes including JSON lookalikes and maximum-width UTF-8, an R1 tuple, a forced exit during the format transaction, subsequent observations after two process replacements, and refusal to publish, restore or migrate contradictory durable state. Existing cases cover valid snapshots and migration, forward historical scans and the reverse catalog, interruption, reader pressure and recovery.

Both full runtime gates passed, including builds. Installed Node 24.14.0 reported 267 passes and 98 skips. Signed Node 24.16.0 with SQLite 3.53.0 reported 363 passes and two skips. Manifest v33 preserves all 214 prior mandatory identities and assignments and adds two attested regressions. All 100 skips passed on the complementary runtime, and the verifier rejected all eight altered reports. A four-case signed rerun also passed both R2 regressions and the valid C:-to-D: snapshot, restoration and staged migration cases.

In 60 paired synthetic reads, audit planning took 2.35 ms median for the first unversioned window and 2.27 ms for the equivalent versioned window. The shared settled-state validator including schema checks measured 19.55 ms median. Three basic slot reads measured 0.04 ms median as a comparison point. Five small snapshot operations measured 224.61 ms median for publication and 225.78 ms for restoration. These spot measurements cover the check and staging paths and do not estimate sustained throughput.

The dedicated-directory allocation model, scaled qualification targets and operative seven-day policy remain in force. M02-05 and M02-06 remain open pending targeted independent acceptance and subsequent qualification. M02 remains unapproved. The December 4 incident remains unattributed.

#### W05B-R3 authoritative snapshot profile compatibility

The pre-R3 compiled code reproduced the W05C finding. The valid stamp-9 WAL restore was recoverable at watermark two. After the staged artifact was switched to DELETE and given a matching completion digest, restoration still succeeded but both recovery profiles returned `DATABASE_REJECTED`.

The [profile matrix](../architecture/decisions/0010-monitor-sqlite.md#w05b-r3-persistence-profile-compatibility) records the shared application identity, exact layout, schema, effective journal and evidence rules used by the writer, recovery inspection and certification. Migration accepts the settled stamp-8 DELETE source and requires a WAL-compatible destination. The new signed regression checks valid stamp-9 restoration and actual recovery, refuses the incompatible artifact before restore allocation, refuses publication and migration of the mismatched source, and verifies byte-for-byte source preservation.

The post-R3 replay verified the control at watermark two and refused the incompatible candidate with `WAL_SNAPSHOT_SCHEMA_REJECTED`. Both full runtime checks and builds passed. Installed Node 24.14.0 reported 267 passes and 99 skips. Signed Node 24.16.0 with SQLite 3.53.0 reported 364 passes and two skips, including all 15 W05 cases. An eight-case signed rerun also passed, including valid C:-to-D: restoration and staged migration. Manifest v34 preserves all 216 earlier mandatory identities and runtime assignments and adds one signed case. The reports have exactly 101 complementary skips. The verifier rejected all four altered reports for the new case. Targeted independent reverification remains required before W05 acceptance.

#### W05B-R4 deterministic qualification time

The W05C-R3 review verified both W05C findings closed but found eight attested WAL qualification cases failing after 2026-12-11 14:29 UTC. The persistence child derives its WAL retention cutoff from the wall clock minus seven days unless a test supplies one. Those cases dated their observations 2026-12-04 and supplied no cutoff, so real maintenance began expiring fixture rows once the calendar passed the boundary. The `wal_maintenance.slot` UNIQUE failure came from the W05B-R2 fixture's raw legacy-row INSERT after the application had already written that slot. Application maintenance writes the slot with `INSERT OR REPLACE` and moved the database to stamp 9 without error.

The qualification harness now runs every WAL child on a fixed fixture clock of 2026-12-06T00:00Z, after every fixture timestamp, with the profile's seven-day retention giving a 2026-11-29T00:00Z cutoff. Explicit cutoffs that deliberately exercise pruning are unchanged. Production time behavior, seven-day retention and persistence source are unchanged. A new attested regression runs identical observations under the fixture clock and under a clock past the original boundary. The fixture clock expires nothing, leaves the stamp at 8 and writes no maintenance row. The later clock prunes only the row one millisecond before the cutoff, keeps the exact-cutoff and later rows, the active gap, open session and latest state, records the maintenance cutoff and audit cursor at stamp 9 and settles a subsequent batch.

Full attested runs in disposable copies differing only in the production fallback passed when that fallback was pinned to 2026-12-05, pinned to 2027-06-30 and replaced by an exception on any use. The watermark-two control with the fixture clock on the actual repository recovered as `AVAILABLE` and refused the incompatible candidate with `WAL_SNAPSHOT_SCHEMA_REJECTED`. Manifest v35 preserves all 217 v34 identities and runtime assignments and adds the attested R4 regression. Both complete runtime gates are recorded in the R4 evidence.

Two non-blocking review observations remain deliberately unchanged. Snapshot validation walks rows before checking profile compatibility, and a refused publication or migration can leave an empty unpublished staging directory. Both remain bounded and fail closed. Targeted independent reverification remains required before W05 acceptance.

## W05B-R4 deterministic qualification correction (in progress)

This section is an implementation record of the R4 step-1 and step-2 investigations. It is implementation evidence only. It is not acceptance, independent verification or owner approval. No source, test, manifest, script or configuration file was changed in either step.

### Baseline

- Date: 2026-12-11 (UTC 22:25 at the time of the check). Branch `auto/20261211222256`, HEAD `6189e2856bc76cdce267f60163c7848063cc5789`, with a clean working tree before this edit.
- Important: the baseline commit already contains R4 work. It contains the existing `#### W05B-R4 deterministic qualification time` subsection above, an ADR section (`0010-monitor-sqlite.md`, `### W05B-R4 deterministic qualification time`), manifest version 35 (`native/wal-owner/qualification-scenarios.ts:3`) and a new attested test, `W05B-R4 expires WAL fixtures only through explicit qualification retention clocks` (`tests/integration/persistence-durable-ack.test.ts:4602`). The claims in that earlier subsection about the complete gates, the pinned-fallback runs and the watermark-two control were not reproduced in this step. Treat them as unverified.
- `npm run check` on installed Node v24.14.0 exited 0. Prettier, ESLint, `tsc --noEmit`, Vitest and `tsc -p tsconfig.build.json` all completed. Vitest reported `Test Files 22 passed | 2 skipped (24)` and `Tests 267 passed | 100 skipped (367)`. The 100 skips are one more than the R3 installed baseline of 99, which matches the added attested R4 case. All eight affected tests use `actual` (`test.runIf(win32 && walRuntimePin.node)`, line 113), so they were skipped in this run and are not exercised by it. The signed gate (`native/wal-owner/qualify.ps1`) was not run in this step because it is outside this step's permissions.
- SHA-256 hashes, with the W05C-R3 review hashes from `td-w05c-r3-review-20261211150911/start-hashes.txt` and `end-hashes.txt` for comparison (start and end were identical):

| File                                                     | Current SHA-256                                                    | Matches W05C-R3 review?      |
| -------------------------------------------------------- | ------------------------------------------------------------------ | ---------------------------- |
| `src/infrastructure/persistence/child-entry.ts`          | `9cbbef844932dba971de7737d3f38f5d2916d1b29e46cb1ba5842c98a4f6f10b` | yes                          |
| `src/infrastructure/persistence/guarded-transaction.ts`  | `15f141480c400fe543d6734f9ebe27221e8d2f45e890ffe0276b3ee9cdcf0b1c` | yes                          |
| `src/infrastructure/persistence/wal-maintenance.ts`      | `1bfe5d6ceb8fd6d37270a055da656d336eb63e392faab5c397017c7c51b7dbc8` | yes                          |
| `src/config/wal-qualification-profile.ts`                | `196f1719a0d7cd2e3c34378f8d8fdf715e59dc8fc5e91547ba25661f5bd3875f` | not in compared subset       |
| `tests/integration/persistence-durable-ack.test.ts`      | `f9ee216ff9e76bf3964c667bd11b0589ec726325819046f8e8b72c90d6d0d9d6` | no (review: `8daba366…4510`) |
| `tests/integration/qualification-scenarios.test.ts`      | `6f49dce5d0a8ce77dfb0ff1e7ff5218f4d03f73ff350ba14e21f2502ceee792a` | yes                          |
| `native/wal-owner/qualification-scenarios.ts` (manifest) | `326bb8bd4f4e418d6e2f1ee3fdff33ff8b21c1754485f123a6412cdea9cc1e1f` | no (review: `d3aa5fb4…b5bb`) |
| `docs/milestones/M02-REMEDIATION.md` (before this edit)  | `4dd7508de36d357a4a4b6d1e819aa6a530b16752c4251b9840f9867764cfd3f2` | not compared                 |

The production persistence files are byte-identical to the tree that failed the signed gate. The test file and manifest have changed since then. The line numbers in the failing logs therefore refer to the earlier test file. For example, the slot INSERT was at line 4050–4051 in the failing run and is now at lines 4059–4060.

- Manifest content at baseline: 218 scenarios, of which 100 are attested, 116 are both and 2 are installed. This equals the v34 counts of 99/116/2 plus the one attested R4 case. Step 1 only counted the scenarios. Step 2 compared each identity individually; see "Step 2: v34 to v35 manifest identity comparison" below.

### Failing test identities

Source: the signed full report `C:\Users\blake\AppData\Local\Temp\td-wal-qualification-79a6b51a-bd92-428f-8bea-b2cbd0b0ba65\results.json`. It is a single-line JSON file, so every entry is at line 1. It reports `numTotalTests 366`, `numPassedTests 356`, `numFailedTests 8` and `numPendingTests 2`. Exactly eight tests have `"status":"failed"`. `signed.log` from the review directory names no tests. It only records `Attested test suite failed` at `qualify.ps1:68` (signed.log lines 67–74, `EXIT=1`). All eight titles appear verbatim in `tests/integration/persistence-durable-ack.test.ts`. They are top-level `actual(...)` tests with no `describe` ancestor. In manifest v35 each one is `runtime: 'attested'`, which is attested-only, the same assignment as in v34 per the review.

| #   | Exact title (verbatim)                                                                | Test file:line                       | Manifest line | Observed failure (results.json line 1)                                                              | Additional evidence                                                              |
| --- | ------------------------------------------------------------------------------------- | ------------------------------------ | ------------- | --------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------- |
| 1   | `W05B-R2 version-selects audit cursors across legacy WAL transition and interruption` | persistence-durable-ack.test.ts:3959 | 17            | `Error: UNIQUE constraint failed: wal_maintenance.slot`                                             | target.log 40–41, 84–96 (stack at test line 4051, `errcode: 1555`)               |
| 2   | `W05B-R1 accounts dedicated directory files before admitting normal WAL work`         | persistence-durable-ack.test.ts:4309 | 27            | watermark-state mismatch: `expected { …(15) } to match object { watermark: 1, intent: null, …(1) }` | target.log 47–48, 99–117: `observations` expected 1, received 0 (test line 4330) |
| 3   | `W05B checkpoints the real WAL writer and fails closed under a held reader`           | persistence-durable-ack.test.ts:4735 | 53            | `AssertionError: expected +0 to be 1 // Object.is equality`                                         | results.json only                                                                |
| 4   | `W05B runs compiled WAL FULL observations with durable attribution`                   | persistence-durable-ack.test.ts:5012 | 58            | watermark-state mismatch: `expected { …(15) } to match object { …(7) }`                             | results.json only                                                                |
| 5   | `W05B preserves committed known-loss and ambiguous outcomes under WAL FULL`           | persistence-durable-ack.test.ts:5292 | 63            | watermark-state mismatch: `expected { …(15) } to match object { …(8) }`                             | results.json only                                                                |
| 6   | `W05B resumes the full checkpointed monitoring scope under WAL FULL`                  | persistence-durable-ack.test.ts:5729 | 68            | eligibility mismatch: `expected undefined to be 'HISTORY_ONLY' // Object.is equality`               | results.json only                                                                |
| 7   | `W05B preserves whole-host recovery and replacement settlement under WAL FULL`        | persistence-durable-ack.test.ts:6007 | 73            | watermark-state mismatch: `expected { …(15) } to match object { watermark: 2, …(2) }`               | results.json only                                                                |
| 8   | `W05B reconciles idle WAL writers across repeated interruptions`                      | persistence-durable-ack.test.ts:6013 | 78            | eligibility mismatch: `expected {} to deeply equal { eligibility: 'HISTORY_ONLY' }`                 | results.json only                                                                |

The "watermark/eligibility" classification summarizes the first line of each failure message. Rows 3–5 and 7 are state-object or count mismatches. The full diff for each row is in `failureMessages` in results.json and was not expanded here.

Other evidence files in `td-w05c-r3-review-20261211150911`, all read-only:

- `clockdiag-diff.txt`: the disposable copy differed only at `child-entry.ts:105`, where it replaced `Date.now()` with `Date.parse('2026-12-09T23:00:00Z')`.
- `clockdiag-tests.log`: all eight tests passed in that copy (lines 64, 67, 75, 81, 92, 116, 118, 122). Line 125 records `Tests 8 passed | 48 skipped (56)`.
- `clockdiag-results.json`: 366 total, 361 passed, 3 failed and 2 pending. The three failures are W01 launch-specification tests and are not among the eight.
- `clockdiag-full.log`: contains only the JSON-report path line.
- `control.log`: the review's first watermark-two control script aborted with `assert.ok(before.row && before.catalog)` (lines 11–13), and no control result was recorded.
- `control-pinned.log`: in the clock-pinned copy, the control reported `AVAILABLE`, `schemaStamp` 9, `wal` and watermark 2 (line 2), and the restoration was rejected with `WAL_SNAPSHOT_SCHEMA_REJECTED` (line 3).
- `matrix.log`: 31 cases with 0 failures (line 32).
- `target.log`: in the review's targeted run, 2 failed, 6 passed and 48 skipped (lines 125–126). The two failures were rows 1 and 2.

The qualification directory `td-wal-qualification-79a6b51a-bd92-428f-8bea-b2cbd0b0ba65` exists. It contains `results.json`, `installed-results.json`, `checksums.txt` and an extracted Node 24.16.0 distribution. The session sandbox blocked directory listing and inline `node` parsing there, so the data above was extracted with Grep.

### Cutoff injection mechanism

- `src/infrastructure/persistence/child-entry.ts:57–66`: `runPersistenceChild(args, beforeOpen, synthetic)` accepts an optional `synthetic.walMaintenanceCutoff?: string` (line 64). The comment at lines 52–53 states that only a disposable test launcher supplies the synthetic options and that the compiled entry point never accepts hooks from arguments, IPC or the environment.
- `child-entry.ts:103–105`: `retentionCutoff = () => synthetic.walMaintenanceCutoff ?? new Date(Date.now() - disposableWalStorage.retentionDays * 86_400_000).toISOString()`. The fallback is the wall clock minus `retentionDays`, which is seven days in the profile.
- The cutoff is used in two places. At `child-entry.ts:253–259`, after each WAL settlement, the child prunes when `hasWalRetentionWork(cutoff)` is true and otherwise runs `maintainWal` every 64th sequence. At `child-entry.ts:413–421`, a 30-second idle maintenance timer calls `maintainWal(retentionCutoff(), barrier)`.
- Delivery path: the value is not passed as an environment variable, CLI argument or launch configuration. The test generates an ES-module source string that embeds the cutoff as a JSON literal, `walMaintenanceCutoff:${JSON.stringify(walMaintenanceCutoff)}` at `persistence-durable-ack.test.ts:509`. The host's injected `launch(spec)` spawns that source with `node --input-type=module --eval <source> -- ...spec.args` at lines 578–583. The child calls `runPersistenceChild(process.argv.slice(1), undefined, {...})` at line 490.
- Test helper: `launch(...)` at `persistence-durable-ack.test.ts:374–388`. The 11th parameter is `walMaintenanceCutoff: string = fixtureRetentionCutoff` (line 385). Lines 80–86 define `fixtureClock = '2026-12-06T00:00:00Z'`, `retentionCutoffAt(clock)` and `fixtureRetentionCutoff`, which is `'2026-11-29T00:00:00.000Z'` and is asserted at line 4609. The value is a full-precision ISO-8601 UTC string. Explicit cutoffs exist at line 3982 (`'2026-12-04T14:20:00Z'`, R2 replacement), line 4513 (`'2026-12-04T14:02:00.100Z'`, guarded retention rollback) and line 4608 (`retentionCutoffAt('2026-12-11T14:05:00Z')`, R4 regression).
- Second launcher: `exerciseWholeHostQualification` generates its own child source and passes `walMaintenanceCutoff:${JSON.stringify(fixtureRetentionCutoff)}` at line 5768.
- Per-test launch path at baseline. All eight already receive the fixture cutoff without production changes.
  1. R2 audit cursors: `launch(...)` at line 3969 omits the parameter, so the default applies. The replacements at lines 3970–3983 pass `'2026-12-04T14:20:00Z'`.
  2. R1 dedicated directory: `launch(...)` at line 4314 passes `undefined` explicitly at line 4325, so the default applies.
  3. Held reader: `launch(...)` at lines 4738 and 4804 pass `undefined` at lines 4749 and 4815, so the default applies.
  4. Continuous: `exerciseContinuousQualification` calls `launch(...)` at line 4900 and omits the parameter, so the default applies.
  5. Known-loss/ambiguous: `exerciseRecoveryQualification` calls `launch(...)` at line 5023 and omits the parameter, so the default applies.
  6. Checkpoint resume: `exerciseCheckpointQualification` calls `launch(...)` at line 5500 and omits the parameter, so the default applies.
  7. Whole-host: the custom child source passes the cutoff at line 5768, and the replacement `launch(...)` at line 5868 omits the parameter, so the default applies.
  8. Idle reconcile: `idleActivation(undefined, true, true)` calls `launch(...)` at line 119 and omits the parameter, so the default applies.
- In the tree that failed (review hash `8daba366…4510`), the default and the line-5768 injection evidently did not apply. That is consistent with the clock-pinned copy passing. This step did not inspect the earlier test source directly because no copy of it was available.
- Not yet reviewed: other `runPersistenceChild` launchers in `persistence-child-lifecycle.test.ts:391`, `persistence-evidence-differential.test.ts:163`, `persistence-intent-fence.test.ts:189` and `persistence-observations.test.ts:545`. It is not yet established whether any of them can reach WAL mode without a cutoff.

### Fixture observation timestamps

All lines refer to `tests/integration/persistence-durable-ack.test.ts`.

- Shared: `base.observedAt '2026-12-04T14:02:00Z'` and `receivedAt '2026-12-04T14:02:01Z'` (lines 98–99), used by `quote(i)` (lines 108–112). The generated child's seed `ready = '2026-12-04T14:00:00.000000000Z'` (line 489). `compactGapBatch` `seededAt '2026-12-04T14:01:30Z'` (line 3411).
- R2 audit cursors: retained `receivedAt '2026-12-04T14:29:00Z'` (line 4051). Rebaseline `at` values 14:10, 14:15 and 14:17 (lines 4066, 4080, 4092). `receivedAt` values 14:12:01, 14:16:01 and 14:18:01 (lines 4071, 4084, 4096).
- R1 dedicated directory: `quote(2500)` and `quote(2501)`, which use the base 14:02:00Z and 14:02:01Z.
- Held reader: `quote(1700)` and `quote(1800+)` use the base. Rebaseline `at '2026-12-04T14:10:00Z'` (line 4849). Observation 14:12:00Z and 14:12:01Z (lines 4861–4862).
- Continuous: `'2026-12-04T14:' + minute + ':00Z'`, `':01Z'` and `':02Z'` (lines 4926–4934).
- Known-loss/ambiguous: `at` 14:10:00Z (lines 5099, 5131). Observations 14:11:00Z–14:13:01Z (lines 5179–5197). `recovery_boundary '2026-12-04T14:11:00.000000000Z'` (line 5239). Combined workloads use `compactGapBatch`.
- Checkpoint resume: `at '2026-12-04T14:10:00.0000000001Z'` (line 5549). Observations 14:11:00.00000000001Z–14:12:01Z (lines 5626–5645). Expected latest 14:11:01.000000000Z (line 5674).
- Whole-host: session 14:00:00Z (line 5769). Known-loss `at` 14:08:00Z (line 5829). Rebaseline 14:10:00Z (lines 5847, 5963). Observation 14:12:00Z and 14:12:01Z (lines 5851, 5975–5976).
- Idle reconcile: 14:03:00Z and 14:03:01Z (lines 197–198), `at` 14:10 and 14:20 (lines 211, 243), 14:12:00Z and 14:12:01Z (lines 253–254), 14:22:00Z and 14:22:01Z (lines 282–283), `recovery_boundary` 14:21:00Z (line 289), `at` 14:30 and 14:40 (lines 301, 315).
- The latest fixture timestamp found is `2026-12-04T14:40:00Z` (line 315). With the seven-day fallback, every fixture row becomes prunable by `2026-12-11T14:40Z` at the latest, starting from 14:00Z. This agrees with the review's onset estimate of about 14:29 UTC. The fixed fixture clock of `2026-12-06T00:00:00Z` follows all of these timestamps.

### wal_maintenance.slot preliminary evidence

Root cause not yet established by a fresh reproduction in this step. The locations and the direct evidence are:

- DDL: `src/infrastructure/persistence/wal-maintenance.ts:14–22`, `CREATE TABLE wal_maintenance(slot INTEGER PRIMARY KEY CHECK(slot=1), …) STRICT`. The table can hold exactly one row.
- Production write: `src/infrastructure/persistence/guarded-transaction.ts:1425`, `INSERT OR REPLACE INTO wal_maintenance VALUES(1,?,?,?,?,?,?)`, inside `maintainWal` (lines 1410–1439). When the audit is not yet versioned, the same function sets `PRAGMA user_version=9` (line 1431). Production read: `wal-maintenance.ts:123`. No other `wal_maintenance` writes exist under `src/`.
- Test writes: `persistence-durable-ack.test.ts:4058–4060` uses a plain `INSERT INTO wal_maintenance VALUES(1,?,?,?,?,?,?)` on the killed writer's database to plant a legacy cursor. It then asserts `version: 8` (line 4064). The test file contains no other direct writes. Its reads are at lines 4036, 4382 and 4623.
- Direct evidence: in the failing run, the `UNIQUE constraint failed: wal_maintenance.slot` error (`ERR_SQLITE_ERROR`, errcode 1555) was thrown at the test's own INSERT, `tests/integration/persistence-durable-ack.test.ts:4051:14` (target.log 84–96). It was not thrown inside production code.
- The precondition, slot 1 already existing, is consistent with the application's `maintainWal` having written slot 1 during the initial wall-clock-cutoff settlement. The plain INSERT then collides with that row, while production's `INSERT OR REPLACE` would not. Step 1 also named the idle timer as a possible writer. Step 2 rules that out for this test (see "Step 2: wal_maintenance.slot root cause" below). Step 2 did not reproduce the sequence at runtime either.

### Step 2: v34 to v35 manifest identity comparison

Step 2 was run on 2026-12-11 on the same branch and HEAD (`6189e28`). The working tree contained only the step-1 edit to this file. The step-2 starting SHA-256 of this file was `29e1f590b9db139bc30a513b4e5dc2df6518fb35b7018a5cbbfd6dad0133f65c`.

No exact v34 manifest exists in any source searched, so the comparison below is a reconstruction. The sources were searched in this order:

1. Git history: `git log --all --oneline -- native/wal-owner/qualification-scenarios.ts` lists only `6189e28`, and that commit already contains version 35. Git holds no v34 revision.
2. Review and qualification directories: `td-w05c-r3-review-20261211150911` contains only logs, scripts and hash lists. It records the v34 hash `d3aa5fb44a0ab83cde9b397b2efbd8ba281f7390429b3d014d12217b2c03b5bb` (start-hashes.txt line 12) but no copy of the file. `td-wal-qualification-79a6b51a-bd92-428f-8bea-b2cbd0b0ba65` contains `results.json`, `installed-results.json`, `checksums.txt` (Node distribution checksums only) and the Node 24.16.0 distribution. The disposable clock-diagnostic copy named in `clockdiag-dir.txt` (`td-w05c-r3-clockdiag-5105ea6a`) no longer exists. Grep found 15 other copies of `native/wal-owner/qualification-scenarios.ts` under the OS temp directory, but their versions are 1–15. None declares `qualificationManifestVersion = 34` or `35`. The session sandbox did not allow SHA-256 hashing outside the repository, so these copies were identified by their version line.
3. Reconstruction source: the two v34 qualification reports in `td-wal-qualification-79a6b51a-…`. The signed `results.json` reports 366 tests: 356 passed, 8 failed and 2 skipped. The installed `installed-results.json` reports 366 tests: 267 passed, 0 failed and 99 skipped. Both totals match the v34 tree, which had 366 tests (v35 has 367). The repository was not hashed for these reports, and no SHA-256 was computed for them because hashing outside the repository was not permitted.

Method. `validateQualificationReport` (`native/wal-owner/qualification-scenarios.ts:1153–1171`) matches each scenario by suite file suffix and exact `title`. A scenario is mandatory (`passed`) for its own runtime and for `both`, and may be `skipped` or `passed` otherwise. The per-test `status`/`title` pairs and suite `name` values were extracted from both reports with Grep. Each test's v34 runtime was then inferred from the pair of statuses:

- ran in the signed report (`passed` or `failed`) and `skipped` in the installed report: `attested`
- `passed` in both reports: `both`
- `skipped` in the signed report and `passed` in the installed report: `installed`

The v35 entries were extracted from the repository manifest with `grep`/`tr`/`sed`/`sort` into `file|title|runtime` lines. They were then matched file by file against the report-derived lines. Node scripts could not be used because inline `node` and scripts outside the repository required interactive approval.

Result. Every report test in the ten manifest files is a manifest entry, and every v35 entry except the R4 regression appears in the v34 reports. For each one, the file, the exact title and the inferred runtime are identical.

| Runtime   | v34 (reconstructed) | v35 | Unchanged | Added | Removed | Reassigned |
| --------- | ------------------- | --- | --------- | ----- | ------- | ---------- |
| attested  | 99                  | 100 | 99        | 1     | 0       | 0          |
| both      | 116                 | 116 | 116       | 0     | 0       | 0          |
| installed | 2                   | 2   | 2         | 0     | 0       | 0          |
| Total     | 217                 | 218 | 217       | 1     | 0       | 0          |

Per file, as v34 report tests (attested/both/installed) followed by v35 entries:

- `inspect-market.test.ts`: 7 (0/7/0), 7 (0/7/0)
- `persistence-child-lifecycle.test.ts`: 24 (10/13/1), 24 (10/13/1). The installed-only entry is `W01 rejects the installed runtime before touching the fixture`.
- `persistence-durable-ack.test.ts`: 56 (51/5/0), 57 (52/5/0). The one addition is `W05B-R4 expires WAL fixtures only through explicit qualification retention clocks` (attested, manifest line 7, test line 4602). It is absent from both v34 reports.
- `persistence-evidence-differential.test.ts`: 7 (7/0/0), 7 (7/0/0)
- `persistence-guarded-transaction.test.ts`: 24 (2/22/0), 24 (2/22/0)
- `persistence-intent-fence.test.ts`: 12 (8/4/0), 12 (8/4/0)
- `persistence-observations.test.ts`: 19 (9/10/0), 19 (9/10/0)
- `wal-owner.test.ts`: 2 (2/0/0), 2 (2/0/0)
- `wal-receipts.test.ts`: 63 (9/54/0), 63 (9/54/0)
- `wal-runtime.test.ts`: 3 (1/1/1), 3 (1/1/1). The installed-only entry is `rejects the non-reference runtime before database access`.

Differences found: one. It is the addition of the attested R4 regression. The comparison found no renames, removals or runtime reassignments.

Limits of the reconstruction:

- The runtime is inferred from execution status, not read from the v34 source.
- A v34 `attested` entry whose test also passed on installed Node would look like `both`. All 99 inferred `attested` entries were in fact skipped on installed Node.
- A v34 entry that the reports never executed would not be visible.
- This report-based comparison alone shows only that v35 minus the R4 entry matches the v34 reports as executed. Byte identity was established separately. The R4 implementation and the targeted reverification each removed the R4 entry and version change from v35, and the result hashed to `d3aa5fb4…b5bb`, identical to the v34 file in R4's start inventory.

### Step 2: wal_maintenance.slot root cause

Classification: test fixture setup. The cause is a wall-clock-dependent precondition in the W05B-R2 fixture. Production maintenance did not violate the slot constraint. No remediation-required disposition candidate is recorded because the evidence does not show a production failure under a valid normal lifecycle.

Schema and writers:

- `src/infrastructure/persistence/wal-maintenance.ts:14–22` defines `wal_maintenance` with `slot INTEGER PRIMARY KEY CHECK(slot=1)`, so at most one row can exist.
- The only production writer is `guarded-transaction.ts:1425`, `INSERT OR REPLACE INTO wal_maintenance VALUES(1,?,?,?,?,?,?)`, inside `maintainWal` (lines 1410–1443). That method also sets `PRAGMA user_version=9` when the audit is not yet versioned (lines 1428–1435). `OR REPLACE` resolves a primary-key conflict on slot 1, so this statement cannot raise `UNIQUE constraint failed: wal_maintenance.slot`.
- Grep over `src/` finds no other `wal_maintenance` writes. The only plain `INSERT` is the test's legacy-row fixture at `tests/integration/persistence-durable-ack.test.ts:4058–4060` (lines 4049–4051 in the failing tree, per target.log 88–91).

Failing sequence in the v34 tree. Wall-clock fallback was in effect, and the review targeted run started at 15:19 UTC on 2026-12-11.

1. The test launches the initial writer at test line 3969 without an explicit cutoff. In the failing tree this used the child's fallback at `child-entry.ts:103–105`: wall clock minus `retentionDays` (seven days).
2. The test settles one retained observation whose `receivedAt` is `2026-12-04T14:29:00Z` (lines 4048–4054). Observation retention candidates are keyed on `received` (`src/infrastructure/monitor-retention.ts:12`, `18`, `44–48`). From `2026-12-11T14:29:00Z` onward, the wall-clock cutoff is later than that row, so the row is a retention candidate. That matches the review's onset of about 14:29 UTC.
3. At settlement, `child-entry.ts:252–257` sees `hasWalRetentionWork(cutoff)` (`guarded-transaction.ts:1398–1402`, `wal-maintenance.ts:30–35`) and calls `maintainWal`. That writes slot 1 with `INSERT OR REPLACE` and moves the stamp from 8 to 9. This is ordinary, valid retention of a row that really is older than seven days by the wall clock.
4. The test kills the writer (line 4055) and opens the database directly. Its plain `INSERT INTO wal_maintenance VALUES(1,…)` (lines 4058–4060) collides with the existing slot-1 row, and SQLite raises `SQLITE_CONSTRAINT_PRIMARYKEY`, extended code 1555 (target.log 84–96, stack at old line 4051:14, `errcode: 1555`). The fixture had assumed a schema-8 database with no maintenance row, and line 4064 asserts `version: 8`. That assumption held only while the wall clock was earlier than the retained row plus seven days.

Writers ruled out:

- The idle timer (`child-entry.ts:413–421`) fires only after 30 seconds. In the failing run the whole test took 682 ms (target.log line 40), so the timer cannot have written the row.
- The every-64th-settlement branch (`child-entry.ts:259`) cannot fire at sequence 1.

How pinning removes the collision:

- In the current test, `launch(...)` defaults `walMaintenanceCutoff` to `fixtureRetentionCutoff` (line 385). That value is `2026-11-29T00:00:00.000Z`: the fixed fixture clock `2026-12-06T00:00:00Z` minus seven days (lines 83–86). The cutoff reaches the child as a literal through `synthetic.walMaintenanceCutoff` (`child-entry.ts:104`).
- Every fixture row in this test is dated 2026-12-04, which is later than that cutoff. `hasWalRetentionWork` is therefore false at the first settlement, and `maintainWal` is not called. Slot 1 does not exist when the fixture inserts its legacy row, and the stamp stays at 8, as line 4064 requires.
- The replacement writers pass the explicit cutoff `'2026-12-04T14:20:00Z'` (line 3982). Under that cutoff the 14:12:01Z observation is pruned and the 14:29:00Z retained row is kept. That deliberately drives the legacy-to-versioned transition the test asserts (`version: 9` with cursors `'[1,[]]'` and `'[2,[]]'` at lines 4088 and 4099), independent of the calendar.
- Supporting evidence: the review's disposable copy changed only `child-entry.ts:105`, replacing `Date.now()` with `Date.parse('2026-12-09T23:00:00Z')` (clockdiag-diff.txt lines 1–5). That gives a cutoff of `2026-12-02T23:00:00Z`. With the failing test file otherwise unchanged, all eight failing tests passed, including this one (clockdiag-tests.log; step 1 lists lines 64–122 and the summary `Tests 8 passed | 48 skipped (56)` at line 125). The collision therefore depends only on the cutoff value.
- The R1 failure in the same targeted run (`observations` expected 1, received 0, target.log 99–117) fits the same mechanism: wall-clock maintenance pruned a fixture row.

Residual fixture assumptions. These are observations only, and nothing was changed. The fixture's no-maintenance precondition for the initial writer also relies on two conditions:

- the writer settling fewer than 64 sequences
- the writer being killed within 30 seconds of `READY`

Both conditions hold for this test.

Reproduction. A runtime reproduction was not possible in this step:

- The R2 test is `actual(...)`, which is `test.runIf(process.platform === 'win32' && process.version === walRuntimePin.node)` (test line 113). It needs the attested Node 24.16.0 runtime, and the installed runtime is v24.14.0. `npx vitest run tests/integration/persistence-durable-ack.test.ts -t "W05B-R2 version-selects audit cursors"` exited 0 with `Test Files 1 skipped (1)` and `Tests 57 skipped (57)`. The test was skipped, not exercised.
- A throwaway `node:sqlite` script in the OS temp directory could not be run, because running `node` on inline code or on a script outside the repository required interactive approval in this session. No such script was run. A comparison script (`compare.mjs`) was written to `%TEMP%\td-w05b-r4-step2-cmp\`, but it was never executed. Its deletion was denied by the session permissions, so it remains there. It reads only and contains no data.
- The signed `qualify.ps1` gate was not run because it is outside this task's permissions.

The root cause above therefore rests on the static trace and the review evidence. It is not a fresh runtime reproduction.

### Step 2 commands and hashes

Commands run in step 2, all read-only except the edit to this file:

- `git log --all --oneline -- native/wal-owner/qualification-scenarios.ts`: exit 0, one commit (`6189e28`).
- `git status --short` and `git diff --stat`: exit 0. Only `docs/milestones/M02-REMEDIATION.md` was modified.
- `grep -o "runtime: '[a-z]*'"` and `grep -o "file: '[^']*'"` over the manifest, piped to `sort | uniq -c`: exit 0. The output was 100 `attested`, 116 `both` and 3 `installed` matches, and one of the `installed` matches is the `validateQualificationReport` signature rather than a scenario. The same run gave the per-file counts listed above.
- The manifest extraction pipeline (`grep -E … | tr … | grep -oE … | sed -E … | sort`): exit 0, 218 entries.
- Grep (the ripgrep tool) on both v34 reports for `status`/`title` pairs and suite names.
- `npx vitest run tests/integration/persistence-durable-ack.test.ts -t "W05B-R2 version-selects audit cursors"`: exit 0, 57 skipped.
- `sha256sum` over the key files: exit 0.
- `npm run check` on installed Node v24.14.0 after the step-2 edit: exit 0. Prettier reported `All matched files use Prettier code style!`. ESLint, `tsc --noEmit`, Vitest and the build all completed. Vitest reported `Test Files 22 passed | 2 skipped (24)` and `Tests 267 passed | 100 skipped (367)`, the same as step 1. The attested R2 and R4 tests are among the skips.

SHA-256 of the key files. All were unchanged in step 2, and each matches step 1:

| File                                                    | SHA-256                                                            |
| ------------------------------------------------------- | ------------------------------------------------------------------ |
| `src/infrastructure/persistence/child-entry.ts`         | `9cbbef844932dba971de7737d3f38f5d2916d1b29e46cb1ba5842c98a4f6f10b` |
| `src/infrastructure/persistence/wal-maintenance.ts`     | `1bfe5d6ceb8fd6d37270a055da656d336eb63e392faab5c397017c7c51b7dbc8` |
| `src/infrastructure/persistence/guarded-transaction.ts` | `15f141480c400fe543d6734f9ebe27221e8d2f45e890ffe0276b3ee9cdcf0b1c` |
| `src/infrastructure/monitor-retention.ts`               | `11beb3021be62844e411bb01ec26132a12255954998c33c77a34faef29e97b50` |
| `native/wal-owner/qualification-scenarios.ts`           | `326bb8bd4f4e418d6e2f1ee3fdff33ff8b21c1754485f123a6412cdea9cc1e1f` |
| `tests/integration/persistence-durable-ack.test.ts`     | `f9ee216ff9e76bf3964c667bd11b0589ec726325819046f8e8b72c90d6d0d9d6` |

This file cannot contain its own final SHA-256. The value after the step-2 edit is reported in the step-2 handoff.

### Open items

- Pinning: confirm by signed execution that every affected fixture is pinned through the existing `walMaintenanceCutoff` path in the current tree, with no reliance on the wall-clock fallback. Review the other `runPersistenceChild` launchers listed above.
- Slot root cause: step 2 classified the cause as fixture setup by static trace and review evidence. A runtime reproduction on the attested runtime is still open. It should use a fresh disposable database with controlled cutoffs, and show that ordinary maintenance writes slot 1 without error and that the fixture's plain INSERT is the only colliding writer. Separately demonstrate normal pruning, exact-boundary retention, consistent metadata and later settlement. If production maintenance fails, stop with `W05B_REMEDIATION_REQUIRED`.
- Date independence: demonstrate fixture results under controlled clocks before and after the original seven-day boundary without changing the host clock. Retention cases must still prune.
- Watermark-two control: rerun the valid restored WAL control on the actual corrected worktree. Expect `AVAILABLE` at watermark 2 and `WAL_SNAPSHOT_SCHEMA_REJECTED` for the incompatible profile before destination allocation. The review's actual-repository attempt (`control.log`) aborted, and only the pinned copy passed.
- Journal-mode regression: rerun the original journal-mode regression on the actual repository.
- Gates: run both complete runtime gates, including the signed `qualify.ps1`, on the actual worktree. The step-2 identity comparison agrees with that subsection's claim that v35 preserves all 217 v34 identities and runtime assignments and adds one attested regression. It is a reconstruction from the v34 reports, not a comparison with the exact v34 file. That subsection's claims about the gates, the pinned-fallback runs and the watermark-two control remain unverified.

### Step 3: date independence and launcher audit

Step 3 was run on 2026-12-11 on branch `auto/20261211222256` at HEAD `7e1c69625ec71fc4af2d491f50a22d98a04c5868`, with a clean working tree before this edit. The step-3 starting SHA-256 of this file was `a77a01b12290e5604c2af823adf77e4b23a5d701dde3159f7489f47f25fef6d6`. This is implementation evidence only. It is not acceptance, independent verification or owner approval. No source, test, manifest, script or configuration file was changed. The conclusions below come from a static audit. None of the nine tests was executed in this step (see "Targeted attested-runtime attempt").

#### Fallback reachability

- The only wall-clock source in the child's retention path is `src/infrastructure/persistence/child-entry.ts:103–105`: `synthetic.walMaintenanceCutoff ?? new Date(Date.now() - …)`. The fallback runs only when `walMaintenanceCutoff` is `undefined` or `null`. Grep over `src/infrastructure/persistence` finds no other `Date.now` or `new Date()`.
- `retentionCutoff()` is called only inside WAL branches: the settlement branch `if (wal)` at `child-entry.ts:252–259` and the idle timer created under `if (wal)` at `child-entry.ts:413–421`. `wal` is true only for the `wal-settlement` and `wal-recovery` modes (`child-entry.ts:75`).
- The controller requests those modes only when `walQualification` is true and `settlementQualification` and `combinedEvidenceQualification` are also true (`src/infrastructure/persistence/child-controller.ts:223–226`, `583–590`). Every launch, including `start()` and `startRecovery()`, spawns through the single injected `this.dependencies.launch(specification)` call at `child-controller.ts:643`. Each test controller therefore reuses the child source it was built with for every original, restarted and recovery child.

#### Per-test cutoff paths

All references are to `tests/integration/persistence-durable-ack.test.ts`. The shared `launch(...)` helper (lines 374–388) declares `walMaintenanceCutoff: string = fixtureRetentionCutoff` (line 385). A JavaScript default parameter applies when the argument is omitted or `undefined`. The helper then embeds the value as a JSON string literal in the child source (`walMaintenanceCutoff:${JSON.stringify(walMaintenanceCutoff)}`, line 509), which the child passes to `runPersistenceChild` (line 490). `fixtureRetentionCutoff` is `retentionCutoffAt(fixtureClock)` with `fixtureClock = '2026-12-06T00:00:00Z'` (lines 83–86), which gives `'2026-11-29T00:00:00.000Z'` (asserted at line 4609). `retentionCutoffAt` uses only `Date.parse(clock)` of its literal argument (line 85), so the value does not depend on the wall clock. No call site passes `null` or a computed non-literal value.

Each test, with its title line, and its child launch paths:

1. `W05B-R2 version-selects audit cursors across legacy WAL transition and interruption` (3959). The initial `launch(...)` at 3969 passes 10 arguments, so the default applies. Every replacement goes through `replace` (3970–3983), which passes the literal `'2026-12-04T14:20:00Z'` at 3982. Recovery children reuse the same controllers.
2. `W05B-R1 accounts dedicated directory files before admitting normal WAL work` (4309). The single `launch(...)` at 4314–4328 passes `undefined` at 4325, so the default applies.
3. `W05B checkpoints the real WAL writer and fails closed under a held reader` (4735). `launch(...)` at 4738–4751 passes `undefined` at 4749. The replacement `launch(...)` at 4804–4817 passes `undefined` at 4815. The default applies to both.
4. `W05B runs compiled WAL FULL observations with durable attribution` (5012). `exerciseContinuousQualification(true)` (5013) calls `launch(...)` once, at 4900–4911, with 10 arguments, so the default applies.
5. `W05B preserves committed known-loss and ambiguous outcomes under WAL FULL` (5292). `exerciseRecoveryQualification(true)` (5293) calls `launch(...)` once per cut, at 5023–5034, with 10 arguments, so the default applies. Recovery children are started through `inspectReplacement(host)` (5064; helper at 1416–1417, `host.startRecovery()`), which reuses the same controller.
6. `W05B resumes the full checkpointed monitoring scope under WAL FULL` (5729). `exerciseCheckpointQualification(true)` (5730) calls `launch(...)` at 5500–5511 with 10 arguments, so the default applies. The fifth argument `cut` (5505) is the recovery barrier, not the cutoff. Restarts use `inspectReplacement(host)` (5523, 5565) on the same controller.
7. `W05B preserves whole-host recovery and replacement settlement under WAL FULL` (6007). The original and recovery children run the custom `childSource`, which passes `walMaintenanceCutoff:${JSON.stringify(fixtureRetentionCutoff)}` at 5768. The generated host spawns only that source (5790, 5797–5799). The test-side replacement `launch(...)` at 5868–5879 passes 10 arguments, so the default applies.
8. `W05B reconciles idle WAL writers across repeated interruptions` (6013). `idleActivation(undefined, true, true)` (6014) calls `launch(...)` once, at 119–130, with 10 arguments (`wal` last), so the default applies. Later restarts use `inspectReplacement(host)` (for example line 145) on the same controller. If the 30-second idle timer fires, it also calls `retentionCutoff()` and so receives the same literal.

R4 regression: `W05B-R4 expires WAL fixtures only through explicit qualification retention clocks` (4602). One `launch(...)` per loop iteration, at 4637–4649, passes `cutoff` at 4648. The loop is `for (const cutoff of [undefined, afterBoundary])` (4635). `undefined` takes the default (`'2026-11-29T00:00:00.000Z'`). `afterBoundary` is `retentionCutoffAt('2026-12-11T14:05:00Z')` (4608), asserted equal to `'2026-12-04T14:05:00.000Z'` (4610).

Finding: on static reading, every child launch path in the nine tests receives a fixed literal cutoff, and none reaches the `Date.now()` fallback at `child-entry.ts:103–105`. No exception was found.

#### Time-source grep

A grep of `tests/integration/persistence-durable-ack.test.ts` for `Date.now`, `new Date(`, `vi.useFakeTimers`, `setSystemTime` and `performance.now` found:

- `Date.now`: no hits.
- `vi.useFakeTimers` and `setSystemTime`: no hits. The host clock is not altered.
- `new Date(`: two hits. Line 85 is `retentionCutoffAt`, which derives its value from `Date.parse` of a literal clock argument. Line 1158 is `new Date(Date.parse('2026-12-04T14:03:00Z') + i)` in `W03D settled outcomes match the disposable reference for gap condition and duplicate effects`. That test launches a non-WAL child (`launch(directory, 'normal', true)` at 1136, so `walQualification` is false), and the value is derived from a literal. Neither hit can affect retention.
- `performance.now`: many hits, for example 174–178, 430–547 (inside the generated child source), 644–646 (the `Fixture deadline`), 4067/4105, 4929/4937, 5806–5809 (the generated host's `TIMEOUT`) and 5524–5590. Every hit is an elapsed-time measurement or a deadline. None feeds a timestamp, a fixture row or `walMaintenanceCutoff`, so none can affect retention.

#### R4 regression as controlled before and after evidence

Fixture rows (lines 4604–4607): `expired` `receivedAt '2026-12-04T14:04:59.999Z'`, `boundary` `'2026-12-04T14:05:00Z'`, `newer` `'2026-12-04T14:05:00.001Z'` and `later` `'2026-12-04T14:06:00Z'`. The test settles `expired`, `boundary` and `newer` to sequence 3 (4652–4653) and then `later` to sequence 4 (4654–4655).

- Before the original seven-day boundary. Clock `2026-12-06T00:00:00Z`, cutoff `'2026-11-29T00:00:00.000Z'` (default via `undefined`, 4635/4648, asserted at 4609). Assertions at 4667–4675: `version: 8` (stamp 8), all four `receivedAt` values kept, `catalog: 4`, `maintenance: []` (no maintenance row), `activeGaps: 1`, `openSessions: 1`, `integrity: 'ok'`. The fixture clock prunes nothing.
- After the boundary. Cutoff `retentionCutoffAt('2026-12-11T14:05:00Z')` = `'2026-12-04T14:05:00.000Z'` (4608, 4610). Assertions at 4678–4686: `version: 9` (stamp 9), `received` equal to `[boundary, newer, later]` (the row 1 ms before the cutoff is pruned, and the exact-boundary and newer rows are kept), `catalog: 3`, `maintenance: [{ cutoff: '2026-12-04T14:05:00.!' }]` (one maintenance row), `activeGaps: 1`, `openSessions: 1`, `integrity: 'ok'`. The stored cutoff `'2026-12-04T14:05:00.!'` is the chronological key that `chronologicalRetentionCutoff` produces for `2026-12-04T14:05:00.000Z` (`src/infrastructure/monitor-retention.ts:33–36`). Line 4687 asserts the audit cursor format `/^\[[0-8],\[/`. Line 4688 asserts that `latest` equals the fixed-clock result. Settlement maintenance runs at `child-entry.ts:252–259`, before the `SETTLED` frame is sent (`child-entry.ts:262`). The test observes `later` only after `waitSettled(host, 3n)` (4653), so the settlement of `later` (4654–4655) is a subsequent settlement after the maintenance write. Line 4657 asserts `intent: null` and `journal: 0` after stop.
- These two runs differ only in the injected cutoff, so this regression is the controlled before/after demonstration of date independence. It also exercises the runtime precondition of the `wal_maintenance.slot` collision: after a settlement whose cutoff is past a row's seven-day boundary, a maintenance row exists in slot 1 and the stamp is 9. That is exactly the state in which the W05B-R2 fixture's plain `INSERT INTO wal_maintenance VALUES(1,…)` (4058–4060) would collide.
- Limit: this regression is `actual(...)` (attested-only, line 113) and was not executed in this step. The evidence above is the test's assertions, not an observed run.

#### Other runPersistenceChild launchers (closes the step-1 item at line 663)

The question was whether any test in these files can run a child in WAL mode, and so reach WAL maintenance, without a fixed `walMaintenanceCutoff`. None of the four files mentions `walQualification`, `walMaintenanceCutoff`, `wal-settlement` or `wal-recovery`. Grep over `tests/` finds `walQualification` only in `persistence-durable-ack.test.ts` and, as the unrelated `walQualificationProfiles` import, in `wal-runtime.test.ts`.

- `tests/integration/persistence-child-lifecycle.test.ts`: the `synchronousWork` source (388–397) calls `runPersistenceChild` at 391 with only a `beforeOpen` hook. It runs under `harness(...)`, whose controller options are `{ directory, addon, executable }` (62–67) with no qualification flags. The other controllers (232, 242, 539, 550) also pass none. No child runs in WAL mode.
- `tests/integration/persistence-evidence-differential.test.ts`: `launch(...)` (155–167) calls `runPersistenceChild` at 163 with `durableBootstrap` and `durableCondition` only. The controller sets only `settlementQualification: true` (172–178), so the child mode is `settlement`, not WAL (`child-controller.ts:585–593`).
- `tests/integration/persistence-intent-fence.test.ts`: `launch(...)` (167–189) calls `runPersistenceChild` at 189. The controller sets only `durableQualification: true` (247–248). No WAL mode.
- `tests/integration/persistence-observations.test.ts`: `processFixture` (521–586) calls `runPersistenceChild` at 545 with `accept` and `execute` only. The controller options are `{ executable, directory, addon }` (535–536). The other controllers (305, 715) also pass no qualification flags. No WAL mode.

Conclusion: in these four files no test can reach `retentionCutoff()` or WAL maintenance, so none can become wall-clock dependent through the `child-entry.ts:103–105` fallback. No affected test titles exist. In `persistence-durable-ack.test.ts`, the compiled-entry launcher at 3127–3133 (`W04C whole-host termination leaves volatile-only input counts unavailable`) supplies no synthetic options, but it is not a WAL launcher (no `walQualification`, 3128–3129).

#### Targeted attested-runtime attempt

- Glob found `C:\Users\blake\AppData\Local\Temp\td-wal-qualification-79a6b51a-bd92-428f-8bea-b2cbd0b0ba65\node-v24.16.0-win-x64\node.exe`, and a signed-gate-built `wal_owner.node` in the same directory. The tests also require `TD_QUALIFICATION_OWNER_ADDON`, which `qualify.ps1` sets (lines 42–46 and 62, read but not run).
- Attempted, from the repository root:
  - `C:/Users/blake/AppData/Local/Temp/td-wal-qualification-79a6b51a-bd92-428f-8bea-b2cbd0b0ba65/node-v24.16.0-win-x64/node.exe --version`
  - `C:/Users/blake/AppData/Local/Temp/td-wal-qualification-79a6b51a-bd92-428f-8bea-b2cbd0b0ba65/node-v24.16.0-win-x64/node.exe node_modules/vitest/vitest.mjs run tests/integration/persistence-durable-ack.test.ts -t "W05B-R4 expires WAL fixtures only through explicit qualification retention clocks"`
  - two earlier forms that ran all nine titles through one anchored regex alternation
- Result: every attempt was refused by the session permission layer before execution (`This command requires approval`). No process started, so there is no exit code and there are no pass, fail or skip counts. Following the task rules, nothing was copied, no PowerShell was used, no environment or pin was changed and no other route was tried.
- Runtime proof for the eight tests and the R4 regression is therefore deferred to the orchestrator's signed gate.
- Not run in this step: the watermark-two control script, the journal-mode regression and the full attested gate (`native/wal-owner/qualify.ps1`). They remain for the signed gate or the owner. The claims in `control-pinned.log` and in the R4 subsection above (the paragraph about full attested runs, pinned fallbacks and the watermark-two control, line 585) remain unverified by this step.

### Step 3 commands and hashes

All commands were read-only except the edit to this file:

- Grep (the ripgrep tool) and Read over `tests/integration/persistence-durable-ack.test.ts`, the four other launcher test files, `src/infrastructure/persistence/child-entry.ts`, `child-controller.ts`, `guarded-transaction.ts`, `src/infrastructure/monitor-retention.ts` and `native/wal-owner/qualify.ps1` (read only).
- Glob for `**/node.exe` and `*.node` in the qualification directory: one match each.
- The attested-Node commands listed above: refused by the session before execution.
- `git status --short` before the edit: empty output (clean). `git log -1 --format=%H`: `7e1c69625ec71fc4af2d491f50a22d98a04c5868`.
- `sha256sum` over the key files: exit 0.
- `npm run check` after this edit: see below.

SHA-256 values. Each is identical to the step-2 table:

| File                                                    | SHA-256                                                            | Matches step 2? |
| ------------------------------------------------------- | ------------------------------------------------------------------ | --------------- |
| `src/infrastructure/persistence/child-entry.ts`         | `9cbbef844932dba971de7737d3f38f5d2916d1b29e46cb1ba5842c98a4f6f10b` | yes             |
| `src/infrastructure/persistence/guarded-transaction.ts` | `15f141480c400fe543d6734f9ebe27221e8d2f45e890ffe0276b3ee9cdcf0b1c` | yes             |
| `src/infrastructure/persistence/wal-maintenance.ts`     | `1bfe5d6ceb8fd6d37270a055da656d336eb63e392faab5c397017c7c51b7dbc8` | yes             |
| `src/infrastructure/monitor-retention.ts`               | `11beb3021be62844e411bb01ec26132a12255954998c33c77a34faef29e97b50` | yes             |
| `native/wal-owner/qualification-scenarios.ts`           | `326bb8bd4f4e418d6e2f1ee3fdff33ff8b21c1754485f123a6412cdea9cc1e1f` | yes             |
| `tests/integration/persistence-durable-ack.test.ts`     | `f9ee216ff9e76bf3964c667bd11b0589ec726325819046f8e8b72c90d6d0d9d6` | yes             |

`npm run check` on installed Node v24.14.0 after this edit exited 0. Prettier reported `All matched files use Prettier code style!`. ESLint, `tsc --noEmit`, Vitest and `tsc -p tsconfig.build.json` all completed. Vitest reported `Test Files 22 passed | 2 skipped (24)` and `Tests 267 passed | 100 skipped (367)`, the same as steps 1 and 2. The eight affected tests and the R4 regression are among the skips because they are attested-only. An earlier `npm run check` run during this step failed only at `format:check` on this file because a wide table was misaligned. That table was rewritten as a list before the passing run.

This file cannot contain its own final SHA-256. The value after the step-3 edit is reported in the step-3 handoff.
