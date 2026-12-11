import { z } from 'zod';

export const qualificationManifestVersion = 35;
export const qualificationScenarios = [
  {
    file: 'persistence-durable-ack.test.ts',
    title: 'W05B-R4 expires WAL fixtures only through explicit qualification retention clocks',
    runtime: 'attested',
  },
  {
    file: 'persistence-durable-ack.test.ts',
    title: 'W05B-R3 certifies only snapshots compatible with the WAL recovery profile',
    runtime: 'attested',
  },
  {
    file: 'persistence-durable-ack.test.ts',
    title: 'W05B-R2 version-selects audit cursors across legacy WAL transition and interruption',
    runtime: 'attested',
  },
  {
    file: 'persistence-durable-ack.test.ts',
    title: 'W05B-R2 denies publication and restoration of contradictory settled receipts',
    runtime: 'attested',
  },
  {
    file: 'persistence-durable-ack.test.ts',
    title: 'W05B-R1 accounts dedicated directory files before admitting normal WAL work',
    runtime: 'attested',
  },
  {
    file: 'persistence-durable-ack.test.ts',
    title: 'W05B-R1 drains multiple guarded retention windows and advances historical audit',
    runtime: 'attested',
  },
  {
    file: 'persistence-durable-ack.test.ts',
    title: 'W05B-R1 refuses interrupted SQLite backup and migration artifacts',
    runtime: 'attested',
  },
  {
    file: 'persistence-durable-ack.test.ts',
    title:
      'W05B verifies guarded WAL retention cutoff rollback and consistent snapshot restoration',
    runtime: 'attested',
  },
  {
    file: 'persistence-durable-ack.test.ts',
    title: 'W05B migrates only a verified settled disposable DELETE snapshot',
    runtime: 'attested',
  },
  {
    file: 'persistence-durable-ack.test.ts',
    title: 'W05B checkpoints the real WAL writer and fails closed under a held reader',
    runtime: 'attested',
  },
  {
    file: 'persistence-durable-ack.test.ts',
    title: 'W05B runs compiled WAL FULL observations with durable attribution',
    runtime: 'attested',
  },
  {
    file: 'persistence-durable-ack.test.ts',
    title: 'W05B preserves committed known-loss and ambiguous outcomes under WAL FULL',
    runtime: 'attested',
  },
  {
    file: 'persistence-durable-ack.test.ts',
    title: 'W05B resumes the full checkpointed monitoring scope under WAL FULL',
    runtime: 'attested',
  },
  {
    file: 'persistence-durable-ack.test.ts',
    title: 'W05B preserves whole-host recovery and replacement settlement under WAL FULL',
    runtime: 'attested',
  },
  {
    file: 'persistence-durable-ack.test.ts',
    title: 'W05B reconciles idle WAL writers across repeated interruptions',
    runtime: 'attested',
  },
  {
    file: 'persistence-durable-ack.test.ts',
    title: 'W05B refuses a missing disposable WAL location',
    runtime: 'attested',
  },
  {
    file: 'persistence-durable-ack.test.ts',
    title: 'W04D verifies continuous mixed batches and durable attribution',
    runtime: 'attested',
  },
  {
    file: 'persistence-durable-ack.test.ts',
    title:
      'W04D joins committed and known-loss recovery to resumed settlement and contains ambiguity',
    runtime: 'attested',
  },
  {
    file: 'persistence-durable-ack.test.ts',
    title: 'W04C-R5 reconciles a fully confirmed idle writer with zero counter changes',
    runtime: 'attested',
  },
  {
    file: 'persistence-durable-ack.test.ts',
    title: 'W04C-R5 refuses reactivation after activation confirmation is lost',
    runtime: 'attested',
  },
  {
    file: 'persistence-durable-ack.test.ts',
    title: 'W04C-R5 combines idle resumption with repeated interruption at the same watermark',
    runtime: 'attested',
  },
  {
    file: 'persistence-durable-ack.test.ts',
    title:
      'W04C-R4 settles all three combined workloads with compact provenance and bounded images',
    runtime: 'attested',
  },
  {
    file: 'persistence-durable-ack.test.ts',
    title: 'W04C-R4 checkpoints rebaseline and resumes an actual replacement writer',
    runtime: 'attested',
  },
  {
    file: 'persistence-durable-ack.test.ts',
    title: 'W04C-R4 preserves durable facts across whole-host recovery and resumption cuts',
    runtime: 'attested',
  },
  {
    file: 'persistence-guarded-transaction.test.ts',
    title: 'W04C-R4 bounds compact provenance and checkpoint representations',
    runtime: 'both',
  },
  {
    file: 'persistence-durable-ack.test.ts',
    title: 'W04C-R3 verifies compact gap evidence through compiled reservation and recovery phases',
    runtime: 'attested',
  },
  {
    file: 'persistence-durable-ack.test.ts',
    title: 'W04C-R3 measures combined compact workloads against remaining evidence budgets',
    runtime: 'attested',
  },
  {
    file: 'persistence-durable-ack.test.ts',
    title: 'W04C-R3 refuses compact recovery when the complete live catalog proof is contradictory',
    runtime: 'attested',
  },
  {
    file: 'persistence-guarded-transaction.test.ts',
    title: 'W04C-R2 closes an oversized guarded gap only after qualified eligible observation',
    runtime: 'attested',
  },
  {
    file: 'persistence-guarded-transaction.test.ts',
    title: 'W04C-R2 bounds exact maximum-width gap images and fixed transition codecs',
    runtime: 'both',
  },
  {
    file: 'persistence-guarded-transaction.test.ts',
    title: 'W04C-R2 rejects mismatched and reused guarded gap deltas with atomic rollback',
    runtime: 'both',
  },
  {
    file: 'persistence-durable-ack.test.ts',
    title: 'W04C-R2 reproduces reservation exhaustion from sixteen accepted wide gap witnesses',
    runtime: 'attested',
  },
  {
    file: 'persistence-durable-ack.test.ts',
    title:
      'W04C-R1 separates durable generation from replacement transport and rejects stale dispatch',
    runtime: 'attested',
  },
  {
    file: 'persistence-guarded-transaction.test.ts',
    title: 'W04C-R1 proves a single accepted gap exceeds ordinary rebaseline image bounds',
    runtime: 'both',
  },
  {
    file: 'persistence-durable-ack.test.ts',
    title: 'W04C reconciles surviving-host committed and known-loss accounting exactly once',
    runtime: 'attested',
  },
  {
    file: 'persistence-durable-ack.test.ts',
    title: 'W04C opens a fresh whole-host epoch without inferring volatile counts',
    runtime: 'attested',
  },
  {
    file: 'persistence-durable-ack.test.ts',
    title: 'W04C whole-host termination leaves volatile-only input counts unavailable',
    runtime: 'attested',
  },
  {
    file: 'persistence-durable-ack.test.ts',
    title: 'W04B-R5 rejects impossible retained terminal effect cardinality',
    runtime: 'attested',
  },
  {
    file: 'persistence-durable-ack.test.ts',
    title: 'W04B-R5 preserves existing-gap recovery chronology at full precision',
    runtime: 'attested',
  },
  {
    file: 'persistence-durable-ack.test.ts',
    title:
      'W04B-R4 settles the original full-image permit overflow and retains exact loss evidence',
    runtime: 'attested',
  },
  {
    file: 'persistence-durable-ack.test.ts',
    title: 'W04B-R4 streams maximum reservations across process cuts and shared dependencies',
    runtime: 'attested',
  },
  {
    file: 'persistence-durable-ack.test.ts',
    title: 'W04B-R4 bounds each recovery delta and the maximum-width retained terminal',
    runtime: 'both',
  },
  {
    file: 'persistence-durable-ack.test.ts',
    title: 'W04B-R4 rejects incorrect OLD and unauthorized NEW images and rolls back',
    runtime: 'attested',
  },
  {
    file: 'persistence-durable-ack.test.ts',
    title:
      'W04B-R3 settles validated committed recovery and reconciles the exact retained identity',
    runtime: 'attested',
  },
  {
    file: 'persistence-durable-ack.test.ts',
    title:
      'W04B-R3 preserves atomic committed recovery across a transaction cut and lost confirmation',
    runtime: 'attested',
  },
  {
    file: 'persistence-durable-ack.test.ts',
    title: 'W04B-R3 reconciles normal settlement and refuses a non-committed recovery target',
    runtime: 'attested',
  },
  {
    file: 'persistence-durable-ack.test.ts',
    title: 'W04B-R3 bounds and validates the committed recovery terminal codec',
    runtime: 'both',
  },
  {
    file: 'persistence-durable-ack.test.ts',
    title: 'W04B-R3 measures integrated committed recovery across bounded prior histories',
    runtime: 'attested',
  },
  {
    file: 'persistence-durable-ack.test.ts',
    title: 'W04A-R1 publishes an immutable recovery report for each durable outcome',
    runtime: 'attested',
  },
  {
    file: 'persistence-durable-ack.test.ts',
    title: 'W04A recovers absent and reserved outcomes across process cuts while fencing execution',
    runtime: 'attested',
  },
  {
    file: 'persistence-durable-ack.test.ts',
    title:
      'W04A classifies execution-fenced outcomes conservatively and validates committed receipts after process cuts',
    runtime: 'attested',
  },
  {
    file: 'persistence-durable-ack.test.ts',
    title: 'W04A preserves invalid durable evidence without replay or settlement',
    runtime: 'attested',
  },
  {
    file: 'persistence-durable-ack.test.ts',
    title: 'W04A measures indexed replacement inspection with bounded prior histories',
    runtime: 'attested',
  },
  {
    file: 'wal-receipts.test.ts',
    title: 'prunes mixed-precision history with bounded chronological index ranges',
    runtime: 'both',
  },
  {
    file: 'wal-receipts.test.ts',
    title:
      'restores existing receipt rows and rolls back failed retention index installation and pruning',
    runtime: 'both',
  },
  {
    file: 'persistence-evidence-differential.test.ts',
    title: 'W03E-R1 preserves mixed-precision state across chronological batch partitions',
    runtime: 'attested',
  },
  {
    file: 'persistence-evidence-differential.test.ts',
    title:
      'W03E compares settled mixed observations and verifies gap and condition outcomes independently',
    runtime: 'attested',
  },
  {
    file: 'persistence-evidence-differential.test.ts',
    title:
      'W03E deterministic generated outcomes are invariant across singleton intermediate and full partitions',
    runtime: 'attested',
  },
  {
    file: 'persistence-evidence-differential.test.ts',
    title: 'W03E preserves the approved immutable identity conflict divergence through settlement',
    runtime: 'attested',
  },
  {
    file: 'persistence-evidence-differential.test.ts',
    title:
      'W03E characterizes mixed-precision receipt divergence on supported cross-channel inputs',
    runtime: 'attested',
  },
  {
    file: 'persistence-evidence-differential.test.ts',
    title: 'W03E reproduces the unresolved same-channel timestamp ordering defect',
    runtime: 'attested',
  },
  {
    file: 'persistence-evidence-differential.test.ts',
    title: 'W03E v5 settles sixty groups and preserves the rejected sixty-one group boundary',
    runtime: 'attested',
  },
  {
    file: 'persistence-durable-ack.test.ts',
    title: 'W03D selects the original latest inserted timestamp at full precision',
    runtime: 'both',
  },
  {
    file: 'persistence-durable-ack.test.ts',
    title:
      'W03D compiled child preserves and acknowledges the chronological latest mixed precision timestamp',
    runtime: 'attested',
  },
  {
    file: 'persistence-durable-ack.test.ts',
    title:
      'W03D validates indexed terminal and untouched evidence against the original attributed plan',
    runtime: 'both',
  },
  {
    file: 'persistence-durable-ack.test.ts',
    title: 'W03D rejects unsupported contradictory and out of order terminal protocol messages',
    runtime: 'both',
  },
  {
    file: 'persistence-durable-ack.test.ts',
    title:
      'W03D acknowledges exact counts once and settles sequential batches before releasing the slot',
    runtime: 'attested',
  },
  {
    file: 'persistence-durable-ack.test.ts',
    title: 'W03D retries lost acknowledgement and confirmation on the live process without replay',
    runtime: 'attested',
  },
  {
    file: 'persistence-durable-ack.test.ts',
    title:
      'W03D preserves evidence and accounting on invalid receipt and failed or contradictory settlement',
    runtime: 'attested',
  },
  {
    file: 'persistence-durable-ack.test.ts',
    title: 'W03D process cuts preserve committed receipt and atomic settlement boundaries',
    runtime: 'attested',
  },
  {
    file: 'persistence-durable-ack.test.ts',
    title:
      'W03D settled outcomes match the disposable reference for gap condition and duplicate effects',
    runtime: 'attested',
  },
  {
    file: 'persistence-intent-fence.test.ts',
    title: 'W03C binds planner-consumed witness fields to their original image commitments',
    runtime: 'both',
  },
  {
    file: 'persistence-intent-fence.test.ts',
    title:
      'W03C compiled replacement rejects a resealed contradictory latest witness in all pinned phases',
    runtime: 'attested',
  },
  {
    file: 'persistence-intent-fence.test.ts',
    title:
      'W03C rejects contradictory pinned witness evidence before fencing and guarded execution',
    runtime: 'attested',
  },
  {
    file: 'persistence-intent-fence.test.ts',
    title: 'W03C rejects self-consistently bound contradictory reservations before writing',
    runtime: 'both',
  },
  {
    file: 'persistence-intent-fence.test.ts',
    title:
      'W03C fresh compiled child rejects and preserves contradictory reservation and loss-group evidence',
    runtime: 'attested',
  },
  {
    file: 'persistence-intent-fence.test.ts',
    title: 'W03C compiled child accepts exactly 60 loss groups and rejects 61 before reservation',
    runtime: 'attested',
  },
  {
    file: 'persistence-intent-fence.test.ts',
    title: 'W03C bounds persisted reservation values before inspecting contradictory metadata',
    runtime: 'both',
  },
  {
    file: 'persistence-intent-fence.test.ts',
    title: 'W03C bounds input evidence and prevents replacing a reservation, fence or generation',
    runtime: 'both',
  },
  {
    file: 'persistence-intent-fence.test.ts',
    title:
      'W03C compiled child preserves atomic effects and outcome evidence without retiring host accounting',
    runtime: 'attested',
  },
  {
    file: 'persistence-intent-fence.test.ts',
    title:
      'W03C matches the reference for guarded observations, recovery gap and condition effects',
    runtime: 'attested',
  },
  {
    file: 'persistence-intent-fence.test.ts',
    title: 'W03C durably pins each process-cut boundary and refuses replacement execution',
    runtime: 'attested',
  },
  {
    file: 'persistence-intent-fence.test.ts',
    title:
      'W03C diagnostics preserve host accounting and guarded failure retains the execution fence',
    runtime: 'attested',
  },
  {
    file: 'persistence-guarded-transaction.test.ts',
    title: 'W03B rejects semantic contradictions through guarded observation insert and update',
    runtime: 'both',
  },
  {
    file: 'persistence-guarded-transaction.test.ts',
    title:
      'W03B rejects catalog-valid historical contradictions and verifies the durable condition origin',
    runtime: 'both',
  },
  {
    file: 'persistence-guarded-transaction.test.ts',
    title:
      'W03B fences incompatible identity content while the unchanged reference keeps the first observation',
    runtime: 'both',
  },
  {
    file: 'persistence-guarded-transaction.test.ts',
    title:
      'W03B reuses connection-owned statements across batches and rollback and prevents use after close',
    runtime: 'both',
  },
  {
    file: 'persistence-guarded-transaction.test.ts',
    title: 'W03B prepared SQL remains subject to live permits under a static authorizer',
    runtime: 'both',
  },
  {
    file: 'persistence-guarded-transaction.test.ts',
    title: 'W03B guards exact operation, table, row, prior and result within one batch',
    runtime: 'both',
  },
  {
    file: 'persistence-guarded-transaction.test.ts',
    title: 'W03B seals immutable plans and rejects oversized or contradictory attribution',
    runtime: 'both',
  },
  {
    file: 'persistence-guarded-transaction.test.ts',
    title:
      'W03B journals reversing and repeated effects and rolls back the complete transaction on write failure',
    runtime: 'both',
  },
  {
    file: 'persistence-guarded-transaction.test.ts',
    title: 'W03B rejects missing queried mutation evidence and rolls back protected writes',
    runtime: 'both',
  },
  {
    file: 'persistence-guarded-transaction.test.ts',
    title: 'W03B rejects contradictory queried mutation evidence and rolls back protected writes',
    runtime: 'both',
  },
  {
    file: 'persistence-guarded-transaction.test.ts',
    title: 'W03B rejects wrong type queried mutation evidence and rolls back protected writes',
    runtime: 'both',
  },
  {
    file: 'persistence-guarded-transaction.test.ts',
    title: 'W03B rejects extra queried mutation evidence and rolls back protected writes',
    runtime: 'both',
  },
  {
    file: 'persistence-guarded-transaction.test.ts',
    title:
      'W03B detects changed, missing and unexpected historical rows before relying on an indexed witness',
    runtime: 'both',
  },
  {
    file: 'persistence-guarded-transaction.test.ts',
    title:
      'W03B attributes duplicates, complete recovery gap and condition effects without extra writes',
    runtime: 'both',
  },
  {
    file: 'persistence-guarded-transaction.test.ts',
    title: 'W03B rolls back the whole observation batch on a missing gap',
    runtime: 'both',
  },
  {
    file: 'persistence-guarded-transaction.test.ts',
    title: 'W03B rolls back the whole observation batch on a changed received timestamp',
    runtime: 'both',
  },
  {
    file: 'persistence-guarded-transaction.test.ts',
    title:
      'W03B matches disposable reference observations, gaps, provenance and condition outcomes',
    runtime: 'both',
  },
  {
    file: 'persistence-guarded-transaction.test.ts',
    title: 'W03B refuses a preexisting schema and installs a disposable version atomically',
    runtime: 'both',
  },
  {
    file: 'persistence-guarded-transaction.test.ts',
    title: 'W03B executes a guarded transaction on the attested DELETE FULL disposable file',
    runtime: 'attested',
  },
  {
    file: 'persistence-observations.test.ts',
    title: 'W02 blocks getter-triggered nested admission at the exact count and byte boundaries',
    runtime: 'both',
  },
  {
    file: 'persistence-observations.test.ts',
    title: 'W02 discards failed snapshots and releases the admission guard after a throwing getter',
    runtime: 'both',
  },
  {
    file: 'persistence-observations.test.ts',
    title: 'W02 rechecks lifecycle eligibility when validation triggers shutdown or fencing',
    runtime: 'both',
  },
  {
    file: 'persistence-observations.test.ts',
    title:
      'W02 rejects illegal shutdown acknowledgements and distinguishes zero exits from graceful completion',
    runtime: 'both',
  },
  {
    file: 'persistence-observations.test.ts',
    title:
      'W02 compiled host rejects unsolicited shutdown acknowledgement with unresolved work and an actual zero exit',
    runtime: 'attested',
  },
  {
    file: 'persistence-observations.test.ts',
    title: 'W02 bounds admission by count, bytes and UTF-8 observation size',
    runtime: 'both',
  },
  {
    file: 'persistence-observations.test.ts',
    title: 'W02 forms deterministic immutable FIFO batches within count and byte ceilings',
    runtime: 'both',
  },
  {
    file: 'persistence-observations.test.ts',
    title: 'W02 bounds mixed pipe frames before parsing and rejects invalid UTF-8 and truncation',
    runtime: 'both',
  },
  {
    file: 'persistence-observations.test.ts',
    title: 'W02 rejects contradictory replies and conserves interrupted observations',
    runtime: 'both',
  },
  {
    file: 'persistence-observations.test.ts',
    title:
      'W02 sends paced and burst synthetic observations through the actual child and records transport metrics',
    runtime: 'attested',
  },
  {
    file: 'persistence-observations.test.ts',
    title:
      'W02 preserves uncertainty when synthetic work exits before its terminal acknowledgement',
    runtime: 'attested',
  },
  {
    file: 'persistence-observations.test.ts',
    title: 'W02 bounds actual pipe backpressure, partial transmission and write failure',
    runtime: 'both',
  },
  {
    file: 'persistence-observations.test.ts',
    title:
      'W02 fences malformed, stale, duplicate, unknown and durable acknowledgements on the pipe',
    runtime: 'both',
  },
  {
    file: 'persistence-observations.test.ts',
    title:
      'W02 carries uncertainty across actual process exit and fences dispatch after replacement',
    runtime: 'attested',
  },
  {
    file: 'persistence-observations.test.ts',
    title: 'W02 abandons queued work explicitly and settles one received batch during shutdown',
    runtime: 'attested',
  },
  {
    file: 'persistence-observations.test.ts',
    title: 'W02 distinguishes explicit rejection from uncertainty after synthetic failure',
    runtime: 'attested',
  },
  {
    file: 'persistence-observations.test.ts',
    title: 'W02 child refuses duplicate and contradictory dispatches without repeated execution',
    runtime: 'attested',
  },
  {
    file: 'persistence-observations.test.ts',
    title: 'W02 rejects wrong dispatch generation, sequence and digest before synthetic execution',
    runtime: 'attested',
  },
  {
    file: 'persistence-observations.test.ts',
    title:
      'W02 keeps an in-flight outcome uncertain and blocks replacement after failed termination',
    runtime: 'attested',
  },
  {
    file: 'persistence-child-lifecycle.test.ts',
    title: 'W01 launches the attested executable from an immutable compiled launch specification',
    runtime: 'attested',
  },
  {
    file: 'persistence-child-lifecycle.test.ts',
    title:
      'W01 rejects Windows executable extension resolution before the compiled controller spawns',
    runtime: 'attested',
  },
  {
    file: 'persistence-child-lifecycle.test.ts',
    title: 'W01 rejects ambiguous Windows executable paths before preflight',
    runtime: 'both',
  },
  {
    file: 'persistence-child-lifecycle.test.ts',
    title:
      'W01 freezes launch arguments and uses the same specification for verification and spawn',
    runtime: 'both',
  },
  {
    file: 'persistence-child-lifecycle.test.ts',
    title: 'W01 host rejects an executable hash mismatch before spawning',
    runtime: 'both',
  },
  {
    file: 'persistence-child-lifecycle.test.ts',
    title: 'W01 cancels preflight without allowing a late spawn',
    runtime: 'both',
  },
  {
    file: 'persistence-child-lifecycle.test.ts',
    title: 'W01 rejects the installed runtime before touching the fixture',
    runtime: 'installed',
  },
  {
    file: 'persistence-child-lifecycle.test.ts',
    title: 'W01 attests the separate executable and rejects an unsupported selected executable',
    runtime: 'attested',
  },
  {
    file: 'persistence-child-lifecycle.test.ts',
    title: 'W01 verifies startup transitions, graceful shutdown and explicit replacement',
    runtime: 'attested',
  },
  {
    file: 'persistence-child-lifecycle.test.ts',
    title: 'W01 handles stop immediately after launch and during attestation',
    runtime: 'attested',
  },
  {
    file: 'persistence-child-lifecycle.test.ts',
    title: 'W01 rejects an unauthorized namespace and leaves synthetic operational files untouched',
    runtime: 'attested',
  },
  {
    file: 'persistence-child-lifecycle.test.ts',
    title: 'W01 chooses one simultaneous owner and reacquires after actual unexpected termination',
    runtime: 'attested',
  },
  {
    file: 'persistence-child-lifecycle.test.ts',
    title:
      'W01 retains native ownership after disconnection and failed termination until actual exit',
    runtime: 'attested',
  },
  {
    file: 'persistence-child-lifecycle.test.ts',
    title: 'W01 escalates an expired graceful deadline and confirms actual forced exit',
    runtime: 'attested',
  },
  {
    file: 'persistence-child-lifecycle.test.ts',
    title: 'W01 measures host responsiveness during synchronous child SQLite work',
    runtime: 'attested',
  },
  {
    file: 'persistence-child-lifecycle.test.ts',
    title: 'W01 rejects malformed lifecycle frames with fixed diagnostics',
    runtime: 'both',
  },
  {
    file: 'persistence-child-lifecycle.test.ts',
    title: 'W01 rejects oversized lifecycle frames with fixed diagnostics',
    runtime: 'both',
  },
  {
    file: 'persistence-child-lifecycle.test.ts',
    title: 'W01 rejects unexpected lifecycle frames with fixed diagnostics',
    runtime: 'both',
  },
  {
    file: 'persistence-child-lifecycle.test.ts',
    title: 'W01 rejects stale lifecycle frames with fixed diagnostics',
    runtime: 'both',
  },
  {
    file: 'persistence-child-lifecycle.test.ts',
    title: 'W01 rejects duplicate lifecycle frames with fixed diagnostics',
    runtime: 'both',
  },
  {
    file: 'persistence-child-lifecycle.test.ts',
    title: 'W01 rejects wrong-pid lifecycle frames with fixed diagnostics',
    runtime: 'both',
  },
  {
    file: 'persistence-child-lifecycle.test.ts',
    title: 'W01 rejects wrong-version lifecycle frames with fixed diagnostics',
    runtime: 'both',
  },
  {
    file: 'persistence-child-lifecycle.test.ts',
    title: 'W01 rejects truncated lifecycle frames with fixed diagnostics',
    runtime: 'both',
  },
  {
    file: 'persistence-child-lifecycle.test.ts',
    title: 'W01 rejects startup when the selected executable cannot be spawned',
    runtime: 'both',
  },
  {
    file: 'wal-receipts.test.ts',
    title: 'projects ordinary and oversized quick-check failures without diagnostic text',
    runtime: 'both',
  },
  {
    file: 'wal-receipts.test.ts',
    title: 'projects ordinary and oversized foreign-key failures without table names',
    runtime: 'both',
  },
  {
    file: 'wal-receipts.test.ts',
    title: 'accepts valid startup checks and fails closed on unavailable or unexpected predicates',
    runtime: 'both',
  },
  {
    file: 'wal-receipts.test.ts',
    title: 'masks a 1 MiB generation value at the SQLite result boundary',
    runtime: 'both',
  },
  {
    file: 'wal-receipts.test.ts',
    title: 'reconciles oversized-latest-payload evidence in independent owned processes',
    runtime: 'attested',
  },
  {
    file: 'wal-receipts.test.ts',
    title: 'guards SQLite text types and UTF-8 byte boundaries before projection',
    runtime: 'both',
  },
  {
    file: 'wal-receipts.test.ts',
    title: 'rolls back unaccounted writes inside the attributable effect transaction',
    runtime: 'both',
  },
  {
    file: 'wal-receipts.test.ts',
    title: 'reconciles removed-gap evidence in independent owned processes',
    runtime: 'attested',
  },
  {
    file: 'wal-receipts.test.ts',
    title: 'reconciles changed-received evidence in independent owned processes',
    runtime: 'attested',
  },
  {
    file: 'wal-receipts.test.ts',
    title: 'reconciles duplicate-accounting evidence in independent owned processes',
    runtime: 'attested',
  },
  {
    file: 'wal-receipts.test.ts',
    title: 'reconciles oversized-evidence evidence in independent owned processes',
    runtime: 'attested',
  },
  {
    file: 'wal-receipts.test.ts',
    title:
      'preserves prior and within-batch duplicates and rejects unexpected duplicate-associated effects',
    runtime: 'both',
  },
  {
    file: 'wal-receipts.test.ts',
    title: 'rejects oversized UTF-8 input before reserving an intent',
    runtime: 'both',
  },
  {
    file: 'wal-receipts.test.ts',
    title: 'keeps modified durable evidence ambiguous: removed closed gap reference',
    runtime: 'both',
  },
  {
    file: 'wal-receipts.test.ts',
    title: 'keeps modified durable evidence ambiguous: removed durable closed gap',
    runtime: 'both',
  },
  {
    file: 'wal-receipts.test.ts',
    title: 'keeps modified durable evidence ambiguous: unexpected closed gap',
    runtime: 'both',
  },
  {
    file: 'wal-receipts.test.ts',
    title: 'keeps modified durable evidence ambiguous: wrong recovered gap contents',
    runtime: 'both',
  },
  {
    file: 'wal-receipts.test.ts',
    title: 'keeps modified durable evidence ambiguous: wrong sequence',
    runtime: 'both',
  },
  {
    file: 'wal-receipts.test.ts',
    title: 'keeps modified durable evidence ambiguous: oversized receipt',
    runtime: 'both',
  },
  {
    file: 'wal-receipts.test.ts',
    title: 'keeps modified durable evidence ambiguous: malformed receipt',
    runtime: 'both',
  },
  {
    file: 'wal-receipts.test.ts',
    title: 'keeps modified durable evidence ambiguous: excessive effect cardinality',
    runtime: 'both',
  },
  {
    file: 'wal-receipts.test.ts',
    title: 'keeps modified durable evidence ambiguous: oversized field',
    runtime: 'both',
  },
  {
    file: 'wal-receipts.test.ts',
    title: 'keeps modified durable evidence ambiguous: observation column id',
    runtime: 'both',
  },
  {
    file: 'wal-receipts.test.ts',
    title: 'keeps modified durable evidence ambiguous: observation column symbol',
    runtime: 'both',
  },
  {
    file: 'wal-receipts.test.ts',
    title: 'keeps modified durable evidence ambiguous: observation column kind',
    runtime: 'both',
  },
  {
    file: 'wal-receipts.test.ts',
    title: 'keeps modified durable evidence ambiguous: observation column observed',
    runtime: 'both',
  },
  {
    file: 'wal-receipts.test.ts',
    title: 'keeps modified durable evidence ambiguous: observation column received',
    runtime: 'both',
  },
  {
    file: 'wal-receipts.test.ts',
    title: 'keeps modified durable evidence ambiguous: observation column payload',
    runtime: 'both',
  },
  {
    file: 'wal-receipts.test.ts',
    title: 'keeps modified durable evidence ambiguous: observation eligibility reason',
    runtime: 'both',
  },
  {
    file: 'wal-receipts.test.ts',
    title: 'keeps modified durable evidence ambiguous: observation eligibility and policy',
    runtime: 'both',
  },
  {
    file: 'wal-receipts.test.ts',
    title: 'keeps modified durable evidence ambiguous: missing evidence field version',
    runtime: 'both',
  },
  {
    file: 'wal-receipts.test.ts',
    title: 'keeps modified durable evidence ambiguous: missing evidence field digest',
    runtime: 'both',
  },
  {
    file: 'wal-receipts.test.ts',
    title: 'keeps modified durable evidence ambiguous: missing evidence field effects',
    runtime: 'both',
  },
  {
    file: 'wal-receipts.test.ts',
    title: 'keeps modified durable evidence ambiguous: missing evidence field snapshot',
    runtime: 'both',
  },
  {
    file: 'wal-receipts.test.ts',
    title: 'keeps modified durable evidence ambiguous: missing evidence field effects[0].row',
    runtime: 'both',
  },
  {
    file: 'wal-receipts.test.ts',
    title: 'keeps modified durable evidence ambiguous: missing evidence field effects[0].hash',
    runtime: 'both',
  },
  {
    file: 'wal-receipts.test.ts',
    title:
      'keeps modified durable evidence ambiguous: missing evidence field effects[0].disposition',
    runtime: 'both',
  },
  {
    file: 'wal-receipts.test.ts',
    title: 'keeps modified durable evidence ambiguous: missing evidence field effects[0].condition',
    runtime: 'both',
  },
  {
    file: 'wal-receipts.test.ts',
    title: 'keeps modified durable evidence ambiguous: missing evidence field effects[0].gap',
    runtime: 'both',
  },
  {
    file: 'inspect-market.test.ts',
    title: 'rejects orphan sidecars: -wal',
    runtime: 'both',
  },
  {
    file: 'inspect-market.test.ts',
    title: 'rejects orphan sidecars: -shm',
    runtime: 'both',
  },
  {
    file: 'inspect-market.test.ts',
    title: 'rejects orphan sidecars: -journal',
    runtime: 'both',
  },
  {
    file: 'inspect-market.test.ts',
    title: 'rejects orphan sidecars: all',
    runtime: 'both',
  },
  {
    file: 'inspect-market.test.ts',
    title: 'rejects a WAL header before the legacy inspector or writer modifies the target',
    runtime: 'both',
  },
  {
    file: 'inspect-market.test.ts',
    title:
      'inspects MARKET_DB_PATH from a synthetic env file with the production store open and closed',
    runtime: 'both',
  },
  {
    file: 'inspect-market.test.ts',
    title:
      'reports sanitized categories for missing, unopenable, incompatible, invalid and locked databases',
    runtime: 'both',
  },
  {
    file: 'wal-owner.test.ts',
    title: 'rejects aliases while the cross-process owner lives and acquires after forced exit',
    runtime: 'attested',
  },
  {
    file: 'wal-owner.test.ts',
    title: 'selects exactly one process during simultaneous first creation',
    runtime: 'attested',
  },
  {
    file: 'wal-receipts.test.ts',
    title: 'reconciles reserved evidence in independent owned processes',
    runtime: 'attested',
  },
  {
    file: 'wal-receipts.test.ts',
    title: 'reconciles executing evidence in independent owned processes',
    runtime: 'attested',
  },
  {
    file: 'wal-receipts.test.ts',
    title: 'reconciles between-inserts evidence in independent owned processes',
    runtime: 'attested',
  },
  {
    file: 'wal-receipts.test.ts',
    title: 'reconciles committed evidence in independent owned processes',
    runtime: 'attested',
  },
  {
    file: 'wal-receipts.test.ts',
    title: 'preserves atomic loss state on process termination before settlement',
    runtime: 'both',
  },
  {
    file: 'wal-receipts.test.ts',
    title: 'preserves atomic loss state on process termination after settlement',
    runtime: 'both',
  },
  {
    file: 'wal-receipts.test.ts',
    title: 'rolls back a partial receipt migration and can retry on the disposable database',
    runtime: 'both',
  },
  {
    file: 'wal-receipts.test.ts',
    title: 'leaves an unexpectedly ended observation transaction unresolved after fixture reopen',
    runtime: 'both',
  },
  {
    file: 'wal-receipts.test.ts',
    title:
      'commits the actual observation and receipt together and recovers a lost acknowledgement',
    runtime: 'both',
  },
  {
    file: 'wal-receipts.test.ts',
    title: 'settles known loss only when the execution fence never committed',
    runtime: 'both',
  },
  {
    file: 'wal-receipts.test.ts',
    title: 'rejects contradictory durable receipts and malformed loss summaries',
    runtime: 'both',
  },
  {
    file: 'wal-receipts.test.ts',
    title: 'keeps modified durable evidence ambiguous: removed receipt',
    runtime: 'both',
  },
  {
    file: 'wal-receipts.test.ts',
    title: 'keeps modified durable evidence ambiguous: insert recast as duplicate',
    runtime: 'both',
  },
  {
    file: 'wal-receipts.test.ts',
    title: 'keeps modified durable evidence ambiguous: missing effects',
    runtime: 'both',
  },
  {
    file: 'wal-receipts.test.ts',
    title: 'keeps modified durable evidence ambiguous: wrong digest',
    runtime: 'both',
  },
  {
    file: 'wal-receipts.test.ts',
    title: 'keeps modified durable evidence ambiguous: wrong generation',
    runtime: 'both',
  },
  {
    file: 'wal-receipts.test.ts',
    title: 'keeps modified durable evidence ambiguous: wrong version',
    runtime: 'both',
  },
  {
    file: 'wal-receipts.test.ts',
    title: 'keeps modified durable evidence ambiguous: wrong category',
    runtime: 'both',
  },
  {
    file: 'wal-receipts.test.ts',
    title: 'keeps modified durable evidence ambiguous: wrong latest timestamp',
    runtime: 'both',
  },
  {
    file: 'wal-receipts.test.ts',
    title: 'keeps modified durable evidence ambiguous: wrong observation identity',
    runtime: 'both',
  },
  {
    file: 'wal-receipts.test.ts',
    title: 'keeps modified durable evidence ambiguous: wrong per-input outcome',
    runtime: 'both',
  },
  {
    file: 'wal-receipts.test.ts',
    title: 'keeps modified durable evidence ambiguous: wrong derived state',
    runtime: 'both',
  },
  {
    file: 'wal-runtime.test.ts',
    title: 'rejects the non-reference runtime before database access',
    runtime: 'installed',
  },
  {
    file: 'wal-runtime.test.ts',
    title: 'attests the pinned executable and verifies disposable WAL FULL settings',
    runtime: 'attested',
  },
  {
    file: 'wal-runtime.test.ts',
    title:
      'keeps qualification profiles single-symbol with distinct reserves and seven-day retention',
    runtime: 'both',
  },
] as const;

const reportSchema = z.object({
  success: z.literal(true),
  testResults: z.array(
    z.object({
      name: z.string(),
      assertionResults: z.array(z.object({ title: z.string(), status: z.string() })),
    }),
  ),
});

export function validateQualificationReport(input: unknown, runtime: 'installed' | 'attested') {
  const report = reportSchema.parse(input);
  for (const { file, title, runtime: required } of qualificationScenarios) {
    const suites = report.testResults.filter((suite) =>
      suite.name.replaceAll('\\', '/').endsWith('/tests/integration/' + file),
    );
    const suite = suites[0];
    if (suites.length !== 1 || !suite)
      throw new Error('Missing or duplicate qualification suite: ' + file);
    const matches = suite.assertionResults.filter((test) => test.title === title);
    const status = matches[0]?.status;
    const mandatory = required === 'both' || required === runtime;
    if (
      matches.length !== 1 ||
      (mandatory ? status !== 'passed' : status !== 'skipped' && status !== 'passed')
    )
      throw new Error('Qualification scenario failed or missing: ' + title);
  }
}
