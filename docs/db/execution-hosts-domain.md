# Execution-host domain ERD

Tables for the local execution-host contract introduced by
[ADR-166](../decisions.md#adr-166-local-execution-host-contract--durable-host-identity-epoch-fenced-assignments-command-ledger-opaque-adopted-workspaces).
Behavior lives in
[`../system-analytics/execution-hosts.md`](../system-analytics/execution-hosts.md);
the narrative column reference is
[`../database-schema.md#execution-host-tables`](../database-schema.md#execution-host-tables-implemented--adr-166-migration-0130).

> **Status: Implemented schema foundations; Designed A/B stabilization corrections.** Migration `0130_execution_hosts` (single, additive,
> never data-dependent) adds the three tables, the four attribution columns,
> and the indexes below. Historical rows keep `execution_assignment_id = NULL`
> forever — the documented meaning is "pre-Stage-A, never placed".

Migration `0131_foamy_venom` adds canonical manager-owned protocol facts;
`0132_soft_loa` adds owner/event CHECK constraints. Historical mode is removed
by guarded `0135`/`0136`, not by these additive migrations: `execution_event_streams`, `execution_events`,
`execution_event_consumers`, `run_session_incarnations`,
`execution_data_plane_imports`, and `execution_event_ingest_failures`. The
canonical event payload is redacted metadata, never local content or a path;
the host keeps runtime bytes and SQLite outbox files private. See
[`execution-event-plane.md`](../system-analytics/execution-event-plane.md) and
[`execution-data-cutover.md`](../system-analytics/execution-data-cutover.md).

Migration `0180_agent_turn_steering` (ADR-182, Implemented) adds
`run_session_incarnations.steering_supported boolean NULL` — the adapter's
`initialize` advertisement for that incarnation, written at the create ACK
(NULL = not observed, treated as unsupported) — and widens
`execution_commands_kind_check` with `session.steer`.

Migration `0137_execution_projection_workers` adds indexed service ordering
on `execution_event_consumers.last_served_at` and the independent
`execution_projection_backfills` keyset cursor. The bootstrap cursor has no
run FK: deleting its last examined run must not restart the scan. Consumer
leases, domain application and retry/rearm behavior are defined in the
[event-plane worker contract](../system-analytics/execution-event-plane.md#durable-bounded-projection-and-reconciliation-workers).
Migration `0376_execution_event_consumer_horizon` (Implemented) adds
`execution_event_consumers.max_available_sequence bigint NOT NULL DEFAULT -1`
with `CHECK (max_available_sequence >= -1)`
(`execution_event_consumers_max_available_sequence_check`), backfills it from
`MAX(execution_events.run_sequence)` for accepted events, and adds partial index
`execution_event_consumers_due_service_idx ON (last_served_at ASC NULLS FIRST,
run_id, consumer_name) WHERE state <> 'poisoned' AND max_available_sequence >
COALESCE(last_run_sequence, -1)` so due claims avoid probing `execution_events`
for caught-up historical runs.

Migration `0160_runtime_object_declarations` adds paired immutable expected
size/hash to the `0133` runtime-object catalog. The sealed tuple remains separate:
a pending row may hold a matching ACK seal, while availability still requires a
canonical event. See the [native object reconciliation contract](../system-analytics/execution-runtime-objects.md#native-intent-and-seal-reconciliation-implemented--s31)
for first-intent backfill and historical binding rules.

Migration `0161_runtime_object_retention` adds the singleton
`execution_runtime_object_retention_progress` keyset marker, the nullable
`execution_runtime_objects.retention_hold` reason and the partial
`(created_at, id)` scan index over available/deleting rows, so the fair
retention sweep advances past protected objects and records why each was kept.
See the [fair retention contract](../system-analytics/execution-runtime-objects.md#fair-retention-implemented--s36).

Migration `0520_scratch_provisional_tombstones` indexes pending attachments in the same
keyset order (`execution_runtime_objects_pending_attachments_idx`) and extends
`execution_runtime_objects_metadata_state_check` for unsealed provisional
tombstones. Migration `0509` adds composite ownership. Migration `0523` applies the remaining parent immutability, null-FK and writer guards. An abandoned or blocked Scratch capture can surrender a
run-scoped reservation once its exact assignment, epoch, object, generation and
declared size/hash match and no command or reference still holds it. Deleting
and deleted rows preserve the original declaration and any ACK seal. An
unsealed reservation retains null size, hash and seal time throughout cleanup.
For multi-window relay constraints (columns and base CHECK from
`0506_stage_d_multi_window_relay`; `execution_host_read_relays_mw_transfer_uq`
and the tightened `execution_host_read_relays_transfer_ck` from
`0523_scratch_input_writer_guards`),
see the [multi-window relay and Scratch persistence table](../database-schema.md#multi-window-relay-and-scratch-input-delivery-persistence-implemented--adr-245).

Migration `0523_scratch_input_writer_guards` requires the Scratch delivery
writer capability for protected mutations. Ownership checks cover parent
updates, and foreign-key cleanup clears paired generation or epoch values.
A transfer ID belongs to at most one queued or running multi-window relay.

The [workspace Git command guard](../../web/lib/db/canonical/guard_workspace_git_command.sql)
binds recovery to the current assignment, host store, workspace generation and
fence. Migration `0524_workspace_gate_chat_recovery` also binds a chat checkpoint
and its rollback to the open review pause and pending turn. A pending chat turn excludes ordinary
driver writes. The turn retains its claim until the host verifies the restored
tree and Web records the outcome. Migration `0525_remote_project_guard_parity`
adds `require_remote_project_writer` triggers on flow-link and dependency-setup
tables, narrows `project_operation_due` to unretired due operations, adds
mutual-exclusion and overlap checks, and aligns `retained_workspace_captures`
cascades and FK indexes. See [Gate Chat recovery](../system-analytics/remote-project-workloads.md).

```mermaid
erDiagram
    EXECUTION_HOSTS ||--o{ EXECUTION_ASSIGNMENTS : "placed on (RESTRICT)"
    EXECUTION_HOSTS ||--o{ EXECUTION_COMMANDS : "addressed to (RESTRICT)"
    RUNS ||--o{ EXECUTION_ASSIGNMENTS : "one row per (run, epoch) (CASCADE)"
    RUNS ||--o{ EXECUTION_COMMANDS : "host-bound commands (CASCADE)"
    EXECUTION_ASSIGNMENTS ||--o{ EXECUTION_COMMANDS : "issued under (CASCADE)"
    EXECUTION_ASSIGNMENTS o|--o| EXECUTION_ASSIGNMENTS : "superseded_by_id (SET NULL)"
    EXECUTION_ASSIGNMENTS o|--o| RUNS : "runs.execution_assignment_id — the latest minted assignment (SET NULL)"
    EXECUTION_ASSIGNMENTS o|--o{ RUN_SESSIONS : "run_sessions.execution_assignment_id (SET NULL)"
    EXECUTION_ASSIGNMENTS o|--o{ NODE_ATTEMPTS : "node_attempts.execution_assignment_id (SET NULL)"
    EXECUTION_HOSTS ||--o| EXECUTION_HOST_PRESSURE : "execution_host_pressure.execution_host_id (CASCADE)"

    EXECUTION_HOSTS {
        text id PK
        text host_key "UNIQUE; supervisor-minted eh_<uuid> or the MAISTER_EXECUTION_HOST_KEY pin"
        text kind "CHECK: local_direct"
        text display_name
        jsonb transport "{kind:'local_direct'} — the URL is env, never stored"
        jsonb capabilities "DEFAULT {}; {protocolVersion, supervisorVersion, adapters[]}"
        text readiness "DEFAULT unknown; CHECK: unknown|ready|unavailable"
        text readiness_reason "nullable; no_identity | identity_changed | network | timeout | http | malformed"
        text last_boot_id "nullable; supervisor per-process bootId"
        timestamptz last_seen_at "nullable"
        timestamptz registered_at "DEFAULT now()"
        timestamptz updated_at "DEFAULT now()"
        timestamptz retired_at "nullable; partial UNIQUE (kind) WHERE kind='local_direct' AND retired_at IS NULL"
    }

    EXECUTION_HOST_PRESSURE {
        text execution_host_id PK "FK execution_hosts(id) CASCADE; a row exists while the manager last saw the host pressured (0182, ADR-183)"
        timestamptz pressured_since "NOT NULL; the episode start (host sample) or the first refusal"
        integer unacknowledged_at_start "nullable; CHECK >= 0; NULL until a pressured sample fills it when a refusal opened the record"
    }

    EXECUTION_ASSIGNMENTS {
        text id PK
        text run_id FK "runs(id) CASCADE; UNIQUE(run_id, epoch); partial UNIQUE(run_id) WHERE state='active'"
        text execution_host_id FK "execution_hosts(id) RESTRICT"
        integer epoch "CHECK >= 1; strictly increasing per run"
        text state "CHECK: active|superseded|released"
        text placement_reason "CHECK: launch|resume|recover|wait_resume|rework_return|gate_chat|sync_resolver|scratch_recover|node_interrupt|legacy_backfill"
        text execution_workspace_id "nullable; host-scoped opaque handle"
        timestamptz workspace_adopted_at "nullable"
        timestamptz lease_expires_at "nullable; reserved for future execution leases, unused through G2"
        text superseded_by_id FK "execution_assignments(id) SET NULL"
        text released_reason "nullable"
        timestamptz created_at "DEFAULT now()"
        timestamptz updated_at "DEFAULT now()"
        timestamptz ended_at "nullable; CHECK (state='active') = (ended_at IS NULL)"
    }

    EXECUTION_COMMANDS {
        text id PK "the command id carried on the wire (uuid)"
        text run_id FK "runs(id) CASCADE"
        text execution_assignment_id FK "execution_assignments(id) CASCADE"
        text execution_host_id FK "execution_hosts(id) RESTRICT"
        integer assignment_epoch "fence epoch snapshotted at issue"
        text kind "CHECK: runtime/command-kinds.ts lists the supported command families"
        text target_session_id "nullable; target session or opaque workspace handle according to kind"
        jsonb payload "DEFAULT {}; per-kind ALLOW-list diagnostic projection"
        jsonb create_intent "0146: private original create envelope, digest, exact Flow owner and generation"
        text state "DEFAULT queued; CHECK: queued|delivering|accepted|succeeded|failed|fenced"
        integer attempts "DEFAULT 0; CAS predicate on every transition"
        integer max_attempts "per-kind unknown-outcome retry budget"
        timestamptz next_attempt_at "nullable; backoff stamp while queued"
        timestamptz delivering_since "nullable; W2 age anchor (60 s)"
        timestamptz accepted_at "nullable; idempotency marker (prompt accepted)"
        timestamptz completed_at "nullable; CHECK (state IN terminal) = (completed_at IS NOT NULL)"
        jsonb result "nullable; e.g. {stopReason} / {sessionId, acpSessionId}"
        jsonb last_error "nullable; {code, reason?, message}"
        boolean driverless "DEFAULT false; recovery re-delivers only these"
        timestamptz created_at "DEFAULT now()"
        timestamptz updated_at "DEFAULT now()"
    }

    RUNS {
        text id PK
        text execution_assignment_id FK "0130: execution_assignments(id) SET NULL — the LATEST minted assignment (may be released; state says which is active); NULL = never placed"
    }

    RUN_SESSIONS {
        text id PK
        text execution_assignment_id FK "0130: execution_assignments(id) SET NULL — updated per spawn"
        text host_session_id "0130: nullable; supervisor session id written by the session.create ack"
        text acp_session_id "ADR-114: unchanged"
    }

    NODE_ATTEMPTS {
        text id PK
        text execution_assignment_id FK "0130: execution_assignments(id) SET NULL — stamped at attempt start, immutable"
    }
```

## Keys and constraints

- `execution_hosts_host_key_unique` — `UNIQUE (host_key)`.
- `execution_hosts_local_active_uq` — partial `UNIQUE (kind) WHERE kind =
'local_direct' AND retired_at IS NULL`: **at most one non-retired local
  host** (E-EH-01). The registrar's identity-change policy runs under a
  `SELECT … FOR UPDATE` of that one row.
- `execution_hosts_kind_check` (`local_direct`) and
  `execution_hosts_readiness_check` (`unknown|ready|unavailable`).
- `execution_assignments_run_epoch_uq` — `UNIQUE (run_id, epoch)`: a mint
  never reuses an epoch (E-EH-02, race backstop; `23505` → `CONFLICT`).
- `execution_assignments_run_active_uq` — partial `UNIQUE (run_id) WHERE
state = 'active'`: at most one active assignment per run (E-EH-02).
- `execution_assignments_epoch_check` (`epoch >= 1`),
  `execution_assignments_state_check`,
  `execution_assignments_placement_reason_check` (ten tokens), and
  `execution_assignments_active_shape_check` — `(state = 'active') =
(ended_at IS NULL)`, so an `active` row can never carry `ended_at` and a
  terminal row always does.
- `execution_commands_create_operation_uq` uniquely binds a Flow create operation/generation within its run and assignment. `execution_commands_create_intent_check` validates the command/fence binding and original request digest; prompt-owner fields remain independent.
- `execution_commands_kind_check` (twelve kinds from `runtime/command-kinds.ts`; `session.steer` since `0180`, ADR-182),
  `execution_commands_state_check` (six states), and
  `execution_commands_terminal_shape_check` — `(state IN ('succeeded',
'failed', 'fenced')) = (completed_at IS NOT NULL)`.
- `execution_commands_request_v2_check` and
  `execution_commands_terminal_evidence_check` (`0140`/`0141`, amended by
  `0176`) require the v2 request bytes and the receipt on a settled prompt,
  except on a retired tombstone (`retired_at` set), which keeps only the
  request digest, the terminal event and the evidence digest. The `0140`/`0141`
  immutability triggers exempt only the compaction that sets `retired_at`.
- `execution_commands.settled_from` (`0177`, Implemented — ADR-167 D5 amendment
  2026-09-23): `canonical | host_span`, written once by the evidence reducer
  when it first sets the digest (`execution_commands_settled_from_check`). The
  re-created `terminal_evidence_check` lets a `host_span` row hold the digest
  before `terminal_event_id` is bound; the re-created `0141` trigger makes the
  column immutable once set. Partial index
  `execution_commands_host_span_settled_idx (execution_host_id, completed_at)
  WHERE settled_from = 'host_span'` serves the per-host counts.
- `execution_commands.host_span_verdict` (`0178`, Implemented — ADR-177
  amendment 2026-09-23): `busy | refused`, the answer of the latest host-span
  read that did not settle the prompt (`execution_commands_host_span_verdict_check`).
  Cleared when a read claims the command and written when that claim is
  released, so NULL also means a read is in flight; the stream-lost resolver
  crashes only on `refused`.
- Indexes: `execution_assignments_host_state_idx (execution_host_id, state)`
  (the registrar's "does the old row still own active work" scan),
  `execution_commands_open_idx (state, next_attempt_at) WHERE state IN
('queued', 'delivering', 'accepted')` (the recovery pass and the deliverer's
  due scan — the predicate is mirrored by `loadOpenCommands`),
  `execution_commands_run_created_idx (run_id, created_at)` (per-run command
  history), `execution_commands_assignment_idx (execution_assignment_id)`,
  `runs_execution_assignment_idx (execution_assignment_id)`,
  `run_sessions_host_session_idx (host_session_id)` (the reconcile lookup by
  host session id), `run_sessions_assignment_idx (execution_assignment_id)`,
  `node_attempts_assignment_idx (execution_assignment_id)`.
- FK constraint names follow drizzle's `<table>_<col>_<reftable>_<refcol>_fk`
  convention; the exact set is listed in
  [`../database-schema.md`](../database-schema.md#execution-host-tables-implemented--adr-166-migration-0130).

## Cascade chain

```
runs
  ├── execution_assignments   (FK run_id,                  CASCADE)
  │     ├── execution_commands (FK execution_assignment_id, CASCADE)
  │     └── execution_assignments.superseded_by_id (self-ref,  SET NULL)
  ├── execution_commands      (FK run_id,                  CASCADE — also direct)
  ├── runs.execution_assignment_id          (FK → execution_assignments, SET NULL)
  ├── run_sessions.execution_assignment_id  (FK → execution_assignments, SET NULL)
  └── node_attempts.execution_assignment_id (FK → execution_assignments, SET NULL)

execution_hosts
  ├── execution_assignments.execution_host_id (RESTRICT — a host with history is retired, never deleted)
  └── execution_commands.execution_host_id    (RESTRICT)
```

Deleting a run drops its assignments and commands in one statement (the
project cascade reaches them through `runs`). An execution host is never
hard-deleted while any assignment or command references it — retirement is
`retired_at`, which is also what frees the partial unique index for the next
local host.

## Stabilization additions (Designed)

The [canonical field/constraint table](../database-schema.md#ab-stabilization-persistence-contract-designed)
owns exact future names and activation rules. The existing command ledger gains
private immutable request bytes, independent receipt/event evidence, owner
application claims and retirement confirmation. The consumer row gains fair
service order. The object catalog gains declared-versus-sealed identity,
import origin and deletion/examination intent. No generated ERD is changed
until the matching forward Drizzle migration exists.

## Retention

The [ACP context projections](runs-domain.md#acp-context-observations-implemented--adr-215)
use the physical identity of accepted events. The ledger joins their run, host,
assignment, epoch and host session to the matching incarnation. This is a
logical join. Context can commit before the incarnation exists in the lifecycle
projection.

```mermaid
erDiagram
    RUN_SESSION_INCARNATIONS o|..o{ RUN_CONTEXT_USAGE : "physical identity (logical join)"
    RUN_SESSION_INCARNATIONS o|..o{ RUN_CONTEXT_COMPACTIONS : "physical identity (logical join)"
```

Rebuild measurements from retained valid events and disclose partial coverage
when source data has been pruned. The existing canonical cursor claim and repair
path fence context projection transactions. See the
[recovery state machine](../system-analytics/acp-context.md#state-machine).

The existing age-only command/receipt pruning is incomplete (AB-10).
The [Designed retirement protocol](../system-analytics/execution-prompt-lifecycle.md#command-retirement-and-bounded-retry-policy-designed)
requires terminal ACK, owner disposition, terminal run/delivery holds and grace,
followed by host confirmation before compaction. Existing cascade FKs must not
remove protected commands or import proofs. No in-place migration amendment is
permitted; guarded forward corrections and a real run-delete race enforce this.

## Stage C workspace ownership migration (Implemented, ADR-219)

PostgreSQL migration `0379_stage_c_workspace_ownership` adds host ownership
to `workspaces` and permits absent path columns on addressed rows. The
existing `id` remains the logical identity. The migration preserves legacy
rows without guessing their host or adopting them. Legacy filesystem
operations require their actual local paths. An addressed row cannot enter
those operations with a substituted path.

| Form | Required fields and constraints |
|---|---|
| Legacy | Existing path and owner columns retain their original bytes and associations. Legacy path uniqueness remains over non-null values. Retirement does not remove associations. |
| Addressed preparing | The `host_owned` form has a restricted host FK, a positive generation and a pinned input digest. A composite FK ties its preparation assignment to the same Run and host. At most one addressed workspace per Run is live. Both path columns and the unassigned handle are null. |
| Addressed ready or retained | Same owner and generation plus supervisor handle. Unique live pair `(execution_host_id, execution_workspace_id)`. Shared children reference a root on the same host and hold no independent handle. |
| Ambiguous legacy | The migration preserves the original row and sets `legacy_host_adoption_issue=owner_unverified` when the current assignment has no exact handle or other host evidence conflicts. This diagnostic does not establish physical ownership. Addressed adoption, publication and disposal require an independently verified owner. |

Keep the existing unique active assignment per Run. An active execution
command carries the current assignment and epoch. A terminal lifecycle
command can retain an ended assignment as historical provenance, with
admission and application fenced by the workspace operation claim,
generation and operation number. An exclusive owner discriminator prevents
accepting a workspace operation under a session-only command kind. Use
restrictive owner references and apply result CAS before releasing the claim.

[Retained recovery](../database-schema.md#rpe-m4-recovery-and-takeover) uses
the workspace fence even after the original assignment is released. A failed
Run alone cannot authorize a restore.

Migration `0380_stage_c_prepare_command` adds the pending
`workspace.prepare` command to the existing execution ledger. Its target is
the logical workspace ID. A database guard requires the matching pending Run,
active assignment and epoch, host and input digest. The request fields
remain immutable during delivery and recovery. Session create and prompt
admission require a prepared handle on a host-owned workspace. Scratch
capabilities retain their selection before a host materializes it.

Migration `0381_stage_c_workspace_events` admits the typed workspace terminal
envelope on the existing event stream. The projection compares the selected
host's receipt to the committed stream ID, event ID, owner and request/outcome
digests. It updates the workspace and its active assignment in one
transaction. Checkout does not authorize a session until the host-owned
materialization generation is also present.

SQLite schema 19 upgrades a v18 store in one transaction. A private
`workspace_execution_state` row tracks generation, input and materialization
digests, and the operation claim and fence. The migration seeds the initial
metadata for existing workspace handles without asserting a verified input.
New workspaces receive the same initial state. The migration preserves the
host key, run fences, handles, stream position, receipts and tombstones. A
newer unsupported schema refuses before changing SQLite journal mode.

SQLite schema 20 retains the preparation mode in the private workspace row so
status reads survive checkout receipt retirement. For an existing v19 handle,
the migration uses a retained terminal receipt only if its host, Run, handle,
generation, input digest and workspace kind match. A missing or conflicting
witness leaves the mode unset and addressed status refuses the handle.

The addressed command writer will persist the accepted request digest before
physical effects and seal its terminal receipt with the corresponding outbox
event in one SQLite transaction. The legacy receipt and event formats continue
to use their existing journal.

G2 replaces the singleton active-host index after manager writers support
addressed routing. Host key uniqueness remains global. The active default
has at most one row. Operator descriptor IDs are unique and separate from
boot identity. For both stores, expand compatible reads first, backfill
verified owners under a writer fence, validate the data, then activate
addressed writes. Drain and take coordinated database, state and workspace
backups before crossing the incompatible-write boundary. Test both upgrade
orders, interruption, restore and refusal of an incompatible writer.

## Linked artifacts

- Decision: [ADR-166](../decisions.md#adr-166-local-execution-host-contract--durable-host-identity-epoch-fenced-assignments-command-ledger-opaque-adopted-workspaces).
- Behavior: [`../system-analytics/execution-hosts.md`](../system-analytics/execution-hosts.md).
- Column reference: [`../database-schema.md`](../database-schema.md).
- Related ERDs: [`runs-domain.md`](runs-domain.md) (`runs`, `run_sessions`,
  `node_attempts`).
- Wire: [`../api/supervisor.openapi.yaml`](../api/supervisor.openapi.yaml)
  (`CommandEnvelope`, `AdoptWorkspaceRequest`, `CommandReceipt`).
- Source (Implemented): `web/lib/db/schema.ts`,
  `web/lib/db/migrations/0130_execution_hosts.sql`,
  `web/lib/execution-host/{hosts,assignments,commands}.ts`.

## Company workspace owner in host SQLite

Host state schema 16 adds nullable `workspaces.company_id`; it does not add a
PostgreSQL ledger. Non-null ownership requires `_company` runtime namespace,
`directory` kind, no repository and no context mounts. A null owner requires a
legacy project/librarian namespace. The version-15 upgrade is additive and
preserves populated workspace rows without inferring company ownership. The
native Run/assignment capture remains the control-plane authority; a host handle
is an opaque execution resource. HTTP shape and replay semantics are owned by
[the runtime domain](../system-analytics/specialist-runtime.md#company-workspace-adoption)
and [supervisor API](../api/supervisor.openapi.yaml).

## Flow wait and delivery ownership (Designed)

A condition park retains the workspace and releases the last assignment
with wait provenance. Restore work on the same host and workspace under a
new epoch at admission. The only added released-epoch Git read is the
head observation against the exact wait workspace binding.

See the [storage contract](../database-schema.md#flow-waits-publication-and-autonomous-decisions-designed).

## Package and agent delivery

Migration `0404` adds `mcp.prepare` to `execution_commands.kind` alongside
the existing Stage C commands. A current assignment and a verified host
receipt identify each preparation effect. Installation bytes remain on the
execution host. See the [migration sequence](../database-schema.md#studio-package-delivery-project-agent-profiles-and-human-questions).

## Onboarding additions (Implemented)

The enrollment and challenge rows retain the existing Stage D lineage. Migration 0500 permits recovery challenges. Migration 0501 binds the runner-check claim and readiness profile to an exact approved source and runner. Migrations 0502 and 0503 store one mutable, constrained wait detail per request while preserving immutable replay.

```mermaid
erDiagram
    EXECUTION_HOST_ENROLLMENTS ||--o{ EXECUTION_HOST_CHALLENGES : authenticates
    EXECUTION_HOST_ENROLLMENTS ||--o{ EXECUTION_HOST_PROJECT_GRANTS : scopes
    EXECUTION_HOST_PROJECT_GRANTS ||--o{ EXECUTION_HOST_PROJECT_READINESS : verifies
    EXECUTION_HOST_PROJECT_GRANTS ||--o{ EXECUTION_HOST_RUNNER_CHECK_LOCKS : fences
    TASK_LAUNCH_REQUESTS ||--o| TASK_LAUNCH_SOURCE_WAITS : observes
```

See [native execution-host onboarding](../system-analytics/execution-host-onboarding.md).

## Personal registration storage (Implemented in migration 0504)

The policy lives on the registration instance and starts disabled. The account security revision advances with eligibility changes. An authorization keeps its immutable workload and key tuple. Committed receipts point to the original enrollment and credential. Candidates have a separate lifetime. Rate-limit buckets have no machine or project authority.

```mermaid
erDiagram
    USERS ||--o{ EXECUTION_HOST_INSTANCES : updates
    USERS ||--o{ EXECUTION_HOST_BROWSER_AUTHORIZATIONS : reviews
    EXECUTION_HOST_INSTANCES ||--o{ EXECUTION_HOST_BROWSER_AUTHORIZATIONS : governs
    EXECUTION_HOST_BROWSER_AUTHORIZATIONS ||--o{ EXECUTION_HOST_BROWSER_CANDIDATES : presents
    EXECUTION_HOST_BROWSER_AUTHORIZATIONS o|--o| EXECUTION_HOST_ENROLLMENTS : records
    EXECUTION_HOST_BROWSER_AUTHORIZATIONS o|--o| EXECUTION_HOST_CREDENTIALS : recovers
```

See the [browser authorization contract](../system-analytics/execution-host-browser-authorization.md) and the [generated ERD](erd.dbml).

Migration `0505_stage_d_browser_authorization_indexes` indexes reviewer ownership, committed approvals by owner and settlement time, and rate buckets by kind and expiry.

## Remote operational integrity and company SQLite storage (Implemented — ADR-251)

- **Command ledger (`OA` / `0541`):** `execution_commands_kind_check` adds `'workspace.integrity.capture'`, `'workspace.integrity.advance'`, and `'workspace.integrity.verify'` (classified `"workspace"` in `commandReceiptFamily`, non-retired under `WORKSPACE_COMMAND_SCHEMA`). Non-secret integrity request envelopes and fresh per-scan `readIntegrityCheckSettings(db)` snapshots live directly in `execution_commands.payload` via `redact.ts`; `execution_command_requests` is unchanged.
- **Diagnostic preservation index (`OD` / `0542`):** Adds `'diagnostic_archived'` to `workspaces_preservation_outcome_check` and partial index `execution_runtime_objects_diagnostic_available_idx` on `execution_runtime_objects(run_id) WHERE kind = 'diagnostic' AND state = 'available'`.
- **Supervisor SQLite `v30` (`29 -> 30`, Phase 1):** Adds `STRICT` tables `operational_integrity_snapshots` (`UNIQUE (workspace_id, workspace_generation, resource_role, resource_ordinal, generation)`, pointing to `<stateDirReal>/operational-integrity/` `0o700` blobs with `blob_sha256` and post-commit `acked_at`), `operational_integrity_commands`, and `operational_worktree_branches` (`branch_ref UNIQUE`). `assertSupportedHostStore` retains strict rejection of legacy isolation-pilot tables.
- **Supervisor SQLite `v31` (`30 -> 31`, Phase 5):** Adds `STRICT` table `host_company_bindings` (`company_id TEXT PK`, `revision`, `digest`, `applied_at`, `removed_at`) mirroring `host_project_bindings`.

See [remote operational integrity](../system-analytics/remote-operational-integrity.md), [remote operational company](../system-analytics/remote-operational-company.md), and [ADR-251](../decisions/adr-251.md).
