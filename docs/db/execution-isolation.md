# Execution isolation persistence

**Partially implemented.** The [execution isolation contract](../system-analytics/execution-isolation.md)
owns policy resolution and authorization. This article specifies storage,
enforcement and recovery for that contract. The predecessor is MAIster
`b0620f5e3` with main PostgreSQL migration `0544_output_repair_and_rework_session`
and supervisor SQLite v31. PostgreSQL [0545](../../web/lib/db/migrations/0545_execution_isolation.sql)
and supervisor [SQLite v32](../../supervisor/src/isolation-store.ts) add storage and
writer guards. PostgreSQL [0546](../../web/lib/db/migrations/0546_isolation_command_expiry.sql)
checks intent expiry for new session effects. [SQLite v33](../../supervisor/src/protected-session-home-store.ts)
retains the ACP slot and the private HOME witness for checkpoint recovery.
Admission starts in `prepare`. The release and recovery scenarios
below still require qualification with the application writers.

## Ownership

The diagram relates the private PostgreSQL records to existing owners.
The task intent supplies capture for its Run. The Run supplies its own capture
for taskless admissions. Each protected execution takes one of the command
and operation paths.

```mermaid
erDiagram
    TASK_LAUNCH_REQUESTS ||--o| TASK_LAUNCH_INTENTS : promotes
    TASK_LAUNCH_INTENTS o|--o| RUNS : supplies_capture
    RUNS ||--o{ EXECUTION_ASSIGNMENTS : owns
    EXECUTION_ASSIGNMENTS ||--o{ EXECUTION_COMMANDS : fences
    RUNS ||--o{ RUN_SESSIONS : owns
    RUN_SESSIONS ||--o{ RUN_SESSION_INCARNATIONS : creates
    EXECUTION_COMMANDS o|--o| EXECUTION_ISOLATION_BINDINGS : command_owner
    PROJECT_HOST_OPERATIONS o|--o| EXECUTION_ISOLATION_BINDINGS : operation_owner
    RUN_SESSION_INCARNATIONS o|--o| EXECUTION_ISOLATION_BINDINGS : applied_session
```

## PostgreSQL policy and admission

Unless specified otherwise, columns below are nullable without defaults.
`sha256` in the tables means PostgreSQL `text` checked against
`^[a-f0-9]{64}$`. Timestamps use `timestamptz`. Use the existing canonical
digest encoder for each typed value at its contract boundary. Application code
checks the digest against canonical bytes. SQL checks the shape and compares
the bound digests across records.

| Existing owner | Columns and constraints |
| --- | --- |
| `platform_runtime_settings`, `platform_acp_runners`, `projects` | `isolation_revision bigint NOT NULL DEFAULT 0 CHECK (isolation_revision BETWEEN 0 AND 9007199254740991)`, `isolation_policy jsonb`. `CHECK (isolation_revision > 0 OR isolation_policy IS NULL)`. A non-null policy is the typed `ExecutionIsolationPolicyRestriction` from the [settings API](../api/web.openapi.yaml), with a 16384-byte canonical bound. `NULL` at revision zero denotes no edit, and `NULL` at a positive revision is an inherited-policy tombstone. Only the singleton platform row may carry the platform policy. Existing primary keys remain the scope owners. |
| `platform_runtime_settings` singleton | `isolation_admission_state text NOT NULL DEFAULT 'prepare' CHECK (isolation_admission_state IN ('prepare','active','drain'))`. An absent singleton means prepare, revision zero and no policy. A locking admission read uses `isolation_platform_settings()` to serialize first creation with the absent-row check. The first writer creates the row in prepare. Activation requires a separate capable update. A revised or activated row cannot be deleted. After activation the control can move between `active` and `drain`. Drain retains the writer floor and refuses new required admissions. |
| `task_launch_requests` | `isolation_capture_version smallint`. A new protected-writer reservation stores version 1 and a private `request_witness.isolation` object with `version: 1`, `slots` in frozen settings slot order, and `workspace`, which is a workspace-command decision witness or JSON null. Each witness entry holds `slot`, `sourceRevisions` and `decisionDigest`. Require 1–64 unique session slots and a 65536-byte bound on the nested witness. The witness contributes to both metadata and settings tokens. Reuse the replay namespace, client payload digest and request uniqueness. Retain the witness on the original request through source discovery and settlement. |
| `task_launch_intents` | `isolation_capture_version smallint`. Version 1 requires the matching reservation witness, a decision at each `settings_snapshot.sessions[*].isolationDecision`, and `settings_snapshot.isolationWorkspaceDecision` for applicable workspace commands or JSON null if the class is absent. Keep settings envelope v2 and cover additions in `settings_digest` and the 131072-byte total CHECK. Preserve each unique `sessionName` verbatim, including leading dots, underscores and hyphens in Flow names matching `^[A-Za-z0-9._-]{1,128}$`. Generated slots such as logical consensus roles retain `^[A-Za-z0-9][A-Za-z0-9._:-]{0,255}$`. This admission grammar grants no native process authority. Keep the existing 1–64 slot bound. Include repair-capable slots even if their process has yet to start. |
| `runs` | `isolation_capture_version smallint`, `isolation_decisions jsonb`. A version-1 task Run uses its immutable `task_launch_intent_id` and leaves `isolation_decisions` SQL NULL. A version-1 taskless Run stores `{slots, workspace}` with the same decision shapes, unique by session slot key and limited to 131072 bytes. Enforce the Run's existing project or company authority and frozen runner/workspace choices when admitting it. |
| `project_host_operations` | `isolation_capture_version smallint`, `isolation_decision jsonb`. Version 1 stores one decision for the applicable operation. `dependency_setup` and `mcp_probe` use `project_id`, purpose, and the original host and store on this owner. Leave the existing registration, authority and idempotency checks in force. |

Use `CHECK (isolation_capture_version IS NULL OR isolation_capture_version=1)`
on every version column. Add a corresponding shape CHECK with two explicit
branches. The NULL branch requires the proposed private field or nested
key to be absent. The version-1 branch requires every field described above.
A required JSON property whose value is missing or JSON null fails validation.
Use `IS TRUE` on composite SQL predicates. Verify JSON types before array
expansion or numeric conversion.

A decision records `version`, `slot`, resolved `runnerId` or JSON null,
`required`, `policy`, `policyDigest` and `sourceRevisions`. The operation's
slot key is its declared purpose. The `required` boolean records whether
isolation is mandatory. The policy uses the [private wire schema](../api/execution-isolation.schema.yaml)
and the policy digest covers the effective policy alone. The enclosing
capture, including `required` and provenance, contributes to the settings
digest and the per-slot decision digest in the reservation witness.
`sourceRevisions` holds `platform` as an integer, `project` and `runner`
as `{ id, revision }` or JSON null where inapplicable, and `authorityDigest`
as a SHA-256 digest. Zero is an unedited settings owner. Compute the authority
digest from the canonical server-resolved set of `{ kind, id, owner, revision }`
for approved references, sorted by kind, owner and ID. Use the defining
authority's immutable revision or content digest. A mutable alias without
either cannot grant a protected effect. Recompute the witness during task
promotion. At dispatch, verify the current grant still authorizes the same
definition and assigned source and checkout. A reduced or revoked grant
can remove authority to perform an effect. An ID remap requires a new
admission. A non-Run operation additionally pins its existing
`grant_revision`, `source_revision` and `checkout_generation` as applicable.
A taskless company Run binds the decision to its frozen
company execution snapshot at admission. Declared IDs refer to settings
owners when captured. Historical provenance survives subsequent owner
edits and deletion.

Use an immutable SQL shape predicate shared by the relevant CHECKs. Accept
only specified keys and their declared JSON types. Check version, boolean,
mode enums, lowercase digest, integer settings revision in
`[0,9007199254740991]`, unique slot keys and declared limit ranges. Validate
arrays of opaque grant IDs with at most 32 values of 1–128 characters per
array. Check each enclosing decision at `octet_length(decision::text) <=
20480`, with the aggregate settings limit still applying. The typed
boundary checks the 16384-byte canonical policy limit, ordering, policy
coherence and digest equality. The route and wire profile bounds apply at
their own boundaries. Refuse malformed input before writing a reservation.

Settings writers use a compare-and-set on the authorized owner and
`isolation_revision = :expected`, update revision to `:expected + 1`, and
write audit and readiness invalidation in that transaction. A clear uses
the same update with SQL NULL. Exhausted revision space fails before
arithmetic. On a zero-row result reauthorize the read of the current
revision and return conflict for a still-visible owner. A losing edit
produces no readiness or audit change. Prevent direct UPDATEs that alter
the policy without the next revision, or reset the revision.

Each successful settings mutation appends one private row to
`execution_isolation_setting_edits` in the same transaction. Record only the
scope (`platform`, `runner` or `project`), owner ID, resulting revision, actor
user ID, clear flag and database time. A generated event ID distinguishes edits
across deletion and recreation of a runner. Never serialize the policy or
provider data into this audit trail. The API uses the owner's revision for
readiness invalidation. A rolled-back aggregate change leaves no edit record.

### Worked capture

The [protected create fixture](../api/execution-isolation.schema.yaml) uses
`run-abc`, runner `codex-default` and slot `default`. A project editor on
`project-a` PATCHes `expectedRevision: 7` with `{ required: true, network: "none" }`.
The committed revision is 8. Platform and runner settings revision 1
approve the `codex` tool at installation grant revision 1. The project
inherits that grant. The capture uses these source revisions and the
fixture's effective policy.

```yaml
slot: default
runnerId: codex-default
required: true
sourceRevisions:
  platform: 1
  project: { id: project-a, revision: 8 }
  runner: { id: codex-default, revision: 1 }
  authorityDigest: f8da7403b1a6163f7093729197ee998f8b71f3befc4113c8d34eda3e0d525550
policyDigest: 0ef34f9f3d68c89fa3c5267c38acf26a675fd6299a450d7587032e092bfbe0cb
```

With `version: 1` and the fixture's full `policy`, canonical serialization
of that decision gives `decisionDigest`
`ab3b9ace3d7acbe043e53a3562076e9a44a511b7bb05b5d5f5eb140d3c16ecbc`.
The request witness records the slot, source revisions and that decision
digest. Promotion validates the same tuple and stores the whole decision in
the slot snapshot. The assignment transaction creates command
`3c3d4e5f-6a7b-4c8d-9e0f-1a2b3c4d5e6f` under epoch 3 and stores its
binding with the same authority digest, fixture's host/store, original boot,
capability digest and workspace generation 1. A valid first application stores execution
`91e5402c-c01b-4c59-aff0-9a6c0474e8d7` and the incarnation for that receipt's
host session. An accepted replay returns the original owner even if revision
8 is later cleared. A pending request racing the clear refuses source
promotion as `launch_settings_changed`.

## PostgreSQL execution binding

`execution_isolation_bindings` stores one row for each protected command or
operation, starting before dispatch. Unprotected capture and predecessor
rows have no such binding. Fields without `NOT NULL` below may be NULL
only in the combinations specified after the table.

| Column | Type and role |
| --- | --- |
| `id` | `uuid PRIMARY KEY`, generated at admission of the binding |
| `owner_kind` | `text NOT NULL CHECK (owner_kind IN ('acp_session','workspace_command','project_setup','mcp_probe'))` |
| `command_id`, `run_id`, `assignment_id`, `assignment_epoch` | `text`, `text`, `text`, `integer`. Command tuple from `execution_commands`. Epoch at least 1 when present. |
| `operation_id` | `uuid`, from `project_host_operations.id` |
| `execution_host_id`, `host_key`, `host_store_id`, `host_boot_id`, `capability_digest` | `text NOT NULL` for each, with `sha256` shape for the digest. Frozen selected host, authenticated store, supervisor boot and negotiated build/driver capability from `isolationIntent.target`. The OS boot witness stays on the host. |
| `workspace_handle`, `workspace_generation` | `text`, `integer`. Either both absent when the scope has no adopted workspace handle, or both present with positive generation. Operations with separate checkout owners still bind that generation through the operation row. |
| `slot_key`, `session_name`, `create_generation` | `text`, `text`, `integer`. All present for ACP only. The slot key follows `AdmissionSlot` and names the frozen role, including a logical consensus slot. `session_name` is the actual logical session addressed by the command. Validate the mapping under the frozen create owner, and its non-negative generation (`>= 0`, with initial create at generation `0`). |
| `policy_digest`, `authority_digest`, `request_digest` | `sha256 NOT NULL` for each. Policy and authority come from the captured decision and must match the intent and applied proof. The request digest covers the frozen dispatch intent and transport-independent owner. |
| `isolation_intent` | `jsonb`. Private `isolationIntent` for dispatch and replay, shape checked and limited to 20480 bytes. Present until the owner receipt is compacted. For ACP, require exact equality with `execution_commands.create_intent.isolationIntent`. |
| `execution_id`, `incarnation_id` | `uuid`, `text`. Host's opaque scope ID may first arrive with application or retirement proof. The incarnation ID appears only with applied ACP evidence under the current owner. |
| `driver`, `applied_digest`, `applied_at` | `text`, `sha256`, `timestamptz`. Present together and require `execution_id`. Drivers are `darwin_seatbelt` or `linux_bwrap`. Digest covers validated `isolationApplied`. ACP also matches the proof and outer host session IDs to the same incarnation. |
| `state`, `hold_reason`, `stop_requested_at` | `state text NOT NULL` in `pending,applied,retiring,held,retired`. `hold_reason text` in `receipt_unavailable,proof_mismatch,scope_unverified,owner_conflict`, present exactly in `held`. `stop_requested_at timestamptz` is a write-once stop fence. |
| `retirement_kind`, `retirement_digest`, `physical_retired_at` | `text` in `scope_empty,boot_changed,no_start`, `sha256`, `timestamptz`. Present together exactly when retired. Digest and observed time come from `IsolationRetirement.evidenceDigest` and `observedAt`. `no_start` requires absence of an applied tuple and `execution_id`, plus positive no-start evidence. Other kinds require `execution_id`. |
| `next_retry_at`, `retry_deadline_at`, `claim_token`, `claim_expires_at` | `timestamptz`, `timestamptz NOT NULL`, `uuid`, `timestamptz`. Seed the automatic retry deadline from the command's intent expiry or the operation's `deadline_at`, whichever expires first where both are applicable. The deadline bounds automatic receipt reconciliation and never implies retirement. Claim token and expiry have the same nullness. Retired rows have neither a due time nor a claim. |
| `compacted_at` | `timestamptz`. Present only in `retired`, and iff `isolation_intent` is SQL NULL. |

Enforce the owner XOR in SQL with `num_nonnulls(command_id,operation_id)=1`.
The command branch requires non-null `run_id,assignment_id,assignment_epoch`
and an ACP or workspace owner kind. The operation branch requires all three
NULL and a setup or MCP owner kind. A binding in `applied` requires the full
applied tuple. An ACP applied tuple requires its incarnation and the other
owner branches require a NULL incarnation. The tuple may survive transition
to `retiring`, `held` and `retired`. A `pending` row has no applied tuple.
`retiring` requires a stop fence, which also blocks any return to `applied`.
An unresolved `held` row may apply once matching proof and current authority
arrive while the stop fence is still absent. A naturally completed operation
may retire directly with matching proof. `retired` is terminal. Once set,
application and retirement evidence is write-once. A stale receipt can
remain in original command history without changing this binding or the
successor.

| Foreign key | Matching rule and deletion |
| --- | --- |
| `(command_id,run_id,assignment_id,execution_host_id,assignment_epoch)` | References a corresponding UNIQUE tuple on `execution_commands(id,run_id,execution_assignment_id,execution_host_id,assignment_epoch)`. Use `ON DELETE CASCADE` with the command's existing retirement/delete guard extended to refuse deleting an unresolved binding. |
| `(assignment_id,run_id,execution_host_id,assignment_epoch)` | References a corresponding UNIQUE tuple on `execution_assignments(id,run_id,execution_host_id,epoch)`. Use `ON DELETE NO ACTION DEFERRABLE INITIALLY DEFERRED` to allow the existing Run/assignment/command cascade after settlement. |
| `(operation_id,execution_host_id,host_store_id)` | References a corresponding UNIQUE tuple on `project_host_operations(id,execution_host_id,host_store_id)`. Use `ON DELETE CASCADE` only for an owner already eligible for deletion under retention and the retirement guard. |
| `(incarnation_id,run_id,assignment_id,execution_host_id,assignment_epoch)` | References a corresponding UNIQUE tuple on `run_session_incarnations(id,run_id,execution_assignment_id,execution_host_id,assignment_epoch)`. Use `ON DELETE NO ACTION DEFERRABLE INITIALLY DEFERRED`. A protected incarnation remains addressable while its command owner is retained. The bind transaction checks the logical session name and host session ID. |

Use `MATCH SIMPLE` for nullable foreign keys with the owner and application
CHECKs above. Verify command kind, operation purpose, captured slot and
digest, correct tenant, host key/store binding and target generation against
their authoritative parents in the owner transaction and guard. An ACP
command binds to the captured slot of its own Run through its existing
create owner. A workspace command binds to that Run's captured workspace
decision and generation. Verify its concrete CLI/node demand against this
decision and the existing addressed command profile. A setup or MCP operation binds to the
decision of the same `project_host_operations` row. A runner readiness
lock, probe ID or registration inspection supplies no protected operation
receipt. Protected runner probes require a durable owner with equivalent
authority and lifetime, to be resolved at T14a/T30 before enabling the
workload. Protected company and installation MCP probes likewise refuse
admission until a scoped operation with equivalent authority, receipt and
recovery exists. The project operation schema covers project probes only.

Use partial UNIQUE indexes on each of `command_id`, `operation_id`,
`incarnation_id` and `(execution_host_id,host_store_id,execution_id)` with the
nullable identity present. The recovery index is
`(execution_host_id,host_store_id,next_retry_at,id)` WHERE
`state <> 'retired' AND next_retry_at IS NOT NULL`. Index
`(execution_host_id,workspace_handle,host_store_id,workspace_generation)`
WHERE `state <> 'retired' AND workspace_handle IS NOT NULL` for addressed
release/cleanup checks (matching predicates that filter by host and workspace
handle before checking store or generation). When retirement sweeps a Run or
assignment, index `(run_id,assignment_id,id)` WHERE
`run_id IS NOT NULL AND state <> 'retired'`. For Run projection reads across
both active and historical bindings, maintain the unfiltered index
`isolation_binding_run_projection_idx` on `(run_id,assignment_id,slot_key)`.
Verify the due scan, cleanup blockers and projection reads using `EXPLAIN` on
representative populated stores.

To keep runner isolation revisions strictly monotonic even when a runner ID is
deleted and recreated (migration `0547_isolation_revisions_and_compaction`),
maintain `runner_isolation_revision_floors(runner_id PRIMARY KEY, min_revision)`
via `guard_isolation_settings` on `platform_acp_runners` `DELETE` and `INSERT`.
Deleting a runner records `GREATEST(existing, OLD.isolation_revision + 1)`, so
recreating the same runner ID starts at `min_revision` (without policy) or
`min_revision + 1` (with initial policy) and stale forms, launch tokens and
audit records can never collide on a recycled revision.

## Transactions and writer guards

| Write | Order, predicate and losing outcome |
| --- | --- |
| Versioned task launch and source promotion | Scheduler lock → the existing task reservation/request lock → current actor/task authority → platform settings → project settings → distinct runner rows in ID order. Lock settings `FOR SHARE`. Edit writers take row write locks in the same order where they touch more than one scope. With settings locked, recompute source revisions and digests. Preserve the existing promotion CAS on request ID, policy version 2, `pending_source`, state version, payload and metadata digest, host selection and `source_deadline > statement_timestamp()`. Include the stored isolation witness in that CAS. Mismatch returns the established changed-settings outcome and rolls back intent, capacity and audit writes. An authorized identical replay returns its retained envelope or result. A changed request payload conflicts. |
| Taskless and non-Run admission | Use the existing launch owner transaction, including external admission bind or trigger claim. Hold the appropriate settings rows while validating and capturing decisions. Insert actor and owner facts, receipt identity and capture atomically. Project host operations retain their existing scoped-key uniqueness and claim/lease. |
| Run command allocation | Run `FOR NO KEY UPDATE` → active assignment `FOR NO KEY UPDATE` → current domain create owner → logical session when applicable. Match whole address and capture before inserting the command and binding in one transaction. The unique original create owner and generation arbitrate retries. A loser rereads that original command and compares the canonical request. Different bytes conflict. |
| ACP acknowledgement or event/recovery fold | Use the existing Run and assignment locks → domain create owner as applicable → logical session `FOR UPDATE` → incarnation `FOR UPDATE` → binding update. Before the write, check assignment epoch/current pointer, command generation and applied proof by original command/host/store. Accept a matching authenticated immediate success, retained completed receipt, or durably ingested `session.created` event carrying the same proof. The event-first arm can bind before receipt recovery. Persist the folded evidence, insert or validate the incarnation and set the applied tuple in the same transaction. Exact duplicates converge on the stored tuple. A conflicting, stale or missing proof cannot expose a usable binding. |
| Corrective prompt, input or steer | Follow the existing prompt-owner and node-attempt locks, then the addressed command owner. Recheck the original or valid replacement incarnation, current assignment and applied binding during admission and before delivery. A protected command requires `isolation_intent.expiresAt` strictly after the current database clock, including on a retry that retains its delivery state. Expiry still allows recording historical evidence, settling a prior effect and retiring the scope. Preserve the existing action resume/repair ordinal, command key and verification owner. A duplicate turn settles through its original durable ledger. |
| Non-Run acknowledgement, cleanup and retirement | Lock the addressed operation/command with its normal owner and current claim. Compare stable request identity, host/store and evidence, then commit receipt and isolation result together. Commit the Web stop fence before forwarding Stop. The host closes routes before native teardown. Retry under the existing owner. A stale claim loses without changing the successor. |

Keep host RPC, native verification, Git, filesystem and provider work outside
PostgreSQL transactions. After each external step, reacquire the owner and
recheck current predicates before applying the result.

Extend the effective
[envelope guard](../../web/lib/db/canonical/guard_stage_d_launch_envelope.sql),
[intent guard](../../web/lib/db/canonical/guard_task_launch_intent.sql),
[Run binding guard](../../web/lib/db/canonical/guard_run_task_launch_binding.sql)
and [immutable create intent guard](../../web/lib/db/canonical/guard_immutable_session_create_intent.sql).
Gate inserts and owner transitions even when a caller omits all isolation
columns. Keep legacy rows readable and their original capture immutable.
Use BEFORE guards for version/authority/immutability and deferred constraint
triggers for the required command-to-binding and applied-incarnation
relationships. The direct prompt and workspace release writers must look up
the protected binding by owner, including when updating an existing row.
Check the frozen Run decision on each protected `workspace.release` claim and
reclaim, including delivery retries that retain the same command state.
Retiring and compacting a binding clears its process hold. The writer
requirement remains in force even after policy settings have been cleared.

Declare `maister.isolation_writer = 'v1'` on every capable pool and migration
connection through [writer capability](../../web/lib/db/writer-capability.ts).
Preserve `maister.remote_operational_writer = 'v1'` and the existing writer
declarations. In `prepare`, only capable writers can set new fields and
policy edits carrying a requirement remain blocked. At `active` or
`drain`, all new execution-admission writer paths in scope must carry the
capability and a complete current capture, including a valid `required:
false` capture when permitted by the settings. The checks read the
authoritative scope settings and frozen capture, including when older
callers omit the fields. Guard binding, prompt, receipt retirement and
cleanup writes concerning protected evidence even after settings clear.
An absent or wrong writer setting fails with a named constraint. It is a
schema compatibility floor. Authorization remains with the owning path.

For a retained protected `workspace.run`, the
[workspace projector](../../web/lib/execution-host/events/workspace-prepare-projector.ts)
checks the authenticated store and receipt against the original request.
Inside the locked command transaction the
[binding writer](../../web/lib/execution-host/workspace-isolation-retirement.ts)
records first application before retirement. The existing address guard
requires the current assignment, workspace and host boot for first application.
After a reboot, an authenticated peer on the original store can report
historical retirement. The address check still requires the same current
assignment and workspace. The original command retains the evidence, and
no first application is recorded on the new boot. A changed store, an
unresolved Stop or conflicting replay cannot authorize this transition.
The writer records retirement and the command outcome in one commit.
A failed transition rolls both back. A rejected command needs matching
retirement evidence. Stop may record local `no_start` only for a locked,
pending owner whose command provably never reached the transport. An unknown
delivery cannot use this path. The original host receipt remains authoritative.

Before activation, drain legacy in-flight work on its existing owners or
retain it under the original hold. After activation a previously accepted
launch without capture cannot promote into a required scope or start a
protected process. Existing authorized history remains readable with no
verified isolation claim. An eligible new admission captures the current
policy through the normal owner path.

Maintain the existing command-compaction predicates, including seven-day
terminal retention and the live Run exclusion. Add a matching positive
physical-retirement witness, durable host-first receipt retirement, and the
protected owner CAS. The once-only compaction sets `compacted_at` with
`retired_at` on the owner and clears private intent and receipt bodies in
the same transaction (for `execution_commands`, clearing `create_intent`,
`request_canonical_json`, `receipt_evidence`, and `workspace.run`
`payload.isolationIntent`; for protected `project_host_operations` — including
`dependency_setup` rows retired on `succeeded`, `failed`, or `cancelled` and
`mcp_probe` rows settled/retired on their host scope — stripping
`isolationIntent` from `request_payload` and setting `receipt_ref = NULL`,
enforced by `guard_project_operation_source`,
`guard_project_operation_settlement`, and `guard_isolation_binding`). Terminal
post-compaction setup consumers verify ownership, material identity, digests,
and positive retirement via `readCompactedProjectSetup` (`web/lib/execution-host/project-setup-isolation.ts`)
rather than reparsing stripped live `isolationIntent` payloads. Keep
owner, generation, policy, authority, request, application and retirement
digests, outcome and correlation IDs. Subsequent identical
retirement acknowledgements return the retained outcome. Late events
addressed to that tuple may advance ordinary ingest cursors. They cannot
recreate a binding or rerun a command.

## Supervisor SQLite v32

The new private `isolation_process_scopes` sidecar uses three distinct
existing receipt paths. ACP attaches a real
`session_process_obligations` record at registration. Workspace commands
and non-Run work keep their native receipt owner. The existing v31
`posix_pgid` and `win32_job` rows and CHECKs stay as shipped.

```mermaid
erDiagram
    COMMAND_RECEIPTS o|--o| ISOLATION_PROCESS_SCOPES : command_owner
    NON_RUN_COMMAND_RECEIPTS o|--o| ISOLATION_PROCESS_SCOPES : operation_owner
    SESSION_PROCESS_OBLIGATIONS o|--o| ISOLATION_PROCESS_SCOPES : registered_acp_owner
```

| SQLite columns | Type and constraints |
| --- | --- |
| `execution_id`, `owner_kind` | `TEXT PRIMARY KEY NOT NULL` with UUID shape, `TEXT NOT NULL` with the PostgreSQL owner enum. Allocate the ID before any launcher effect. |
| `command_id`, `operation_id`, `session_process_command_id` | `TEXT UNIQUE` each. FKs to `command_receipts.command_id`, `non_run_command_receipts.operation_id`, `session_process_obligations.command_id` respectively with `ON DELETE RESTRICT`. Enforce exactly one receipt owner. Require an actual matching session process at ACP registration. Other owners keep the session reference NULL. |
| `run_id`, `assignment_id`, `epoch` | `TEXT`, `TEXT`, `INTEGER`. Present only for commands and exact match to the existing receipt and fence at admission. Positive integers require `typeof(epoch)='integer'`. Operation authority matches its authenticated receipt. |
| `host_key`, `store_id`, `supervisor_boot_id`, `os_boot_identity`, `pid_namespace`, `capability_digest` | `TEXT NOT NULL` each, non-empty and bounded. Key/store use the opened store's identity. Scope registration verifies the active capability digest, authenticated supervisor boot and actual OS boot and namespace. |
| `workspace_handle`, `workspace_generation` | `TEXT`, `INTEGER`, present together when the target references an adopted workspace. Generation has positive integer type. |
| `physical_key`, `physical_generation` | `TEXT`, `INTEGER`, present together for an addressed filesystem owner. Use the existing workspace or managed-checkout physical identity and positive integer generation validated under the owner lock. A managed checkout can supply physical ownership without an adopted workspace handle. |
| `policy_digest`, `authority_digest`, `request_digest`, `driver`, `native_scope_key`, `native_witness_json` | `TEXT` each. Digests are required and lowercase hex of length 64. Verify the authority digest against locally authorized definitions and revisions before starting. Driver required and in the two-value native enum. Native scope key and bounded, typed private witness appear at registration. Validate JSON using `CASE WHEN json_valid(...) THEN ... ELSE 0 END`, measuring at most 16384 bytes. The compiled policy and witness never enter runtime object or browser projections. |
| `phase`, `registered_at`, `applied_at`, `applied_digest` | `phase TEXT NOT NULL` in `pending,registered,applied,retiring,held,retired`. Remaining fields `TEXT`. Use ISO 8601 UTC timestamps checked with `datetime(...)` and lowercase digest CHECK. Registration time and native scope key appear together. An ACP row also requires its session process FK at registration. Applied stamp and digest appear together and require a registration. |
| `retirement_kind`, `retired_at`, `retirement_digest`, `retired_os_boot_identity` | `TEXT`. Kind, time and digest are present together iff retired. An OS boot-change witness has a non-null, different observed OS boot identity in the same store. `scope_empty` requires a registered scope witness, and `no_start` requires absence of registration and application plus affirmative host proof. |
| `next_retry_at`, `hold_reason`, `compacted_at` | Nullable `TEXT`. Held rows retain a reason in `scope_unverified,owner_conflict` and retired rows have no due time. `compacted_at` marks the once-only clearing of `native_witness_json` during receipt compaction after physical retirement. Require the witness iff registration exists and compaction has yet to occur. |

Use explicit `IS NOT NULL` predicates and `COALESCE(predicate,0)` where
nullable SQLite values could otherwise satisfy a CHECK. Enforce matching
receipt kind, command/assignment or operation authority, store identity
and workspace generation inside the same `BEGIN IMMEDIATE` transaction
with guard triggers for direct writes. Enable and verify FK enforcement
on the host connection. Enforce unique active native scope by
`(store_id,os_boot_identity,pid_namespace,driver,native_scope_key)` with
`WHERE phase <> 'retired' AND native_scope_key IS NOT NULL`. Index pending
recovery by `(store_id,next_retry_at,execution_id)` for due, non-retired
rows, workspace cleanup by `(store_id,physical_key,physical_generation)` for
unresolved addressed targets, active Run checks by
`isolation_scope_active_run_idx (run_id) WHERE phase <> 'retired' AND run_id IS NOT NULL`,
and active workspace handle checks by
`isolation_scope_active_workspace_idx (workspace_handle) WHERE phase <> 'retired' AND workspace_handle IS NOT NULL`.

Commit the accepted receipt and reserved scope ID before asking the native
driver to prepare the gated owner. After preparation, commit scope and ACP
obligation registration together before releasing the gate. After independent
application proof, persist its digest and the receipt/event evidence before
announcing usability. A crash between reservation and registration is
resolved by the original scope ID using positive native evidence. If the
driver cannot identify or retire that scope, persist a hold. The same scope
row and durable receipt arbitrate replay. Hold a pending or unproven owner
during startup and never dispatch it as new work. Confirm either an empty
native scope, a different authoritative OS boot under the same store, or
positive no-start. A closed pipe, expired lease or new supervisor boot
provides no physical-release authority. Update scope retirement and the
applicable existing release/receipt fence atomically. Retain the correlation
row through receipt compaction, with only the safe durable witness after
the host's existing retention rules permit pruning the private material.

## Durable protected ACP checkpoints in SQLite v33

The v33 `protected_session_homes` sidecar records the private HOME identity of
each protected ACP create. Upgrade v32 in one transaction. Existing scopes
keep their original evidence and acquire no inferred checkpoint or HOME.
Store the exact `acp_slot` on the isolation scope in the accepted create
transaction, before HOME preparation. Preserve it through receipt
compaction and early positive no-start retirement. Older scopes without a
slot gain no inferred value.

| Field | Storage and validation |
| --- | --- |
| `sequence`, `command_id` | INTEGER primary key for creation order and unique TEXT foreign key to the original isolation scope. The accepted receipt and pending scope must agree at insertion. |
| `origin_command_id`, `checkpoint_command_id` | TEXT references to this table. A fresh create is its own origin with a NULL predecessor. A resume keeps the original HOME owner and consumes one exact checkpoint under a unique predecessor claim. |
| `slot`, `runner_digest`, `workspace_digest`, `home_digest` | Bounded TEXT slot and three lowercase SHA-256 digests for the normalized runner/model, current materialization, and captured HOME directory and environment identities. Raw paths, environment values, models, intent bodies and launch payloads are excluded. |
| `host_session_id`, `acp_session_id` | Nullable TEXT, filled together once with the actual initialized ACP result when its original protected create receipt and application commit. A resumed create must return the predecessor's ACP handle. |
| `checkpoint_event_id`, `retirement_digest` | Nullable TEXT, set together once by the canonical terminal event for the exact session and checkpoint reason. Require the original scope to record positive retirement and its native process obligation to be released. Keep these references after outbox pruning and receipt body compaction. |

Resolve continuation through the latest applied owner of the logical slot.
Match the original run, assignment, epoch, host installation and store,
workspace handle and generation, materialization, policy, authority, runner
and model. The new create requires independently current boot and capability
evidence. Reopen the original HOME only when its filesystem identities still
match. Commit the predecessor claim with the new HOME witness before native
launch. The same command may repeat its exact witness. A different command
cannot consume that checkpoint again. A fresh session in the same attempt
starts with a different HOME owner and no copied ACP handle.

## Protected MCP companion in SQLite v34

**Implemented in the [host store](../../supervisor/src/isolation-mcp-facade-store.ts).** A protected internal MCP façade is a child of exactly one
ACP execution. It is neither a second create command nor an independent
`mcp_probe`. Keep the unique receipt and session process obligation on the
parent. The supervisor owns the companion independently of the adapter.

| Private `isolation_mcp_facades` data | Required behavior |
| --- | --- |
| `parent_execution_id`, `execution_id` | One row per parent. Reference `isolation_process_scopes.execution_id` with deletion restricted. The child has its own immutable UUID. Reserve it with the pending ACP owner in one transaction, before any native effect. Do not reconstruct children for historical Runs. |
| Authority and registration | Pin the reviewed authority digest. Inherit the exact host, store, OS boot, PID namespace and driver from the immutable parent. Register a bounded native witness and scope key while the child is gated. Reject a key already used by a live parent or child in the same namespace, regardless of registration order. Never persist credentials, URLs, IPC paths or message data. |
| Lifecycle and retirement | Only a registered companion can accompany application of its parent. Reject parent retirement or compaction while a companion lacks affirmative retirement. Record the independent retirement digest and retain it after compaction. A never-started child requires positive no-start evidence. A changed OS boot must match the original installation and differ from the captured boot. An uncertain child holds its parent and therefore its workspace. |

Recover the companion before the parent, including after a supervisor
restart. A missing listener, leader exit, reused PID or private cleanup
is insufficient proof. The original command and retirement protocol
remain authoritative for Web. An unqualified host refuses the combined
configuration before launching either process.

Upgrade populated v33 stores in a separate additive transaction. Never
replay the v33 column addition. Validate the predecessor before changing
the journal, check foreign keys and advance the version last. Test rollback,
reopen, current schema validation and refusal by older readers. Earlier
stores retain the v32 and v33 upgrade invariants.

## Recovery queries and populated upgrades

1. Discover newly terminal Web bindings using bounded pages of the
   `(run_id,assignment_id,id)` index. Inspect only a page of unresolved
   command owners per transaction. Recheck eligibility under their existing
   locks. Schedule a first lookup when the command and its lifecycle permit
   one. Preserve a live lease and leave an expired hold with no due time
   untouched. Advance past contended owners and wrap to revisit them.
   Rotate through a bounded page of hosts. Keep discovery, host selection
   and due cursors separate in `operational_cleanup_progress`. Use dedicated
   isolation keys and leave the disposition worker's `default` row untouched.
   A cursor determines scan order and confers no ownership.

   Scan due bindings for the exact original `execution_host_id,host_store_id`.
   Filter to `state <> 'retired'`, `next_retry_at <= :now` and claim absent or
   expired. Order by `next_retry_at,id` and take at most the existing
   command retirement batch size (100) `FOR UPDATE SKIP LOCKED`. Share the
   claim budget among current stores. An inaccessible or replaced store
   cannot consume the entire budget ahead of an eligible current owner.
   Apply local backoff to an unavailable owner without issuing a transport
   request to the replacement or marking the original scope retired. Set a
   unique token and expiry before release. The lease covers the bounded
   receipt lookup and fold. A timed-out lookup leaves the owner intact.
   Carry the returned owner keys to the original host receipt lookup outside
   the transaction. Fold only under the returned token and current owner
   locks. Advance retry time after each failure so another eligible row can
   progress. At the deadline persist the hold and clear the automatic due
   time. An authorized operator can claim one bounded verification of the
   original owner through the same path without extending launch authority.
   A lost worker yields to the next claim only after expiry.
2. On supervisor reopen select unresolved scopes under its `store_id`,
   ordered by next due time and `execution_id`. Recover the original
   `pending,registered,applied,retiring,held` owners before opening conflicting
   work or releasing a physical resource. Due retry selects using the
   partial index above. Address-held checks include rows with no due time.
   Look up the exact command or operation FK and require matching request,
   owner, authority and policy digests. Never accept an applied observation from a
   replacement store for that binding.
3. An event-first create with incomplete proof commits the event cursor and
   arms durable reconciliation for the original command. The same validator
   is used for immediate acknowledgement and receipt recovery. During
   cancellation, applied evidence may explain the historical effect. Only
   the active binding and its current fence can enable input, and only
   physical-retirement proof can release the hold.

Use a PostgreSQL fixture seeded by `startMainPostgresTestDbUpTo` at
`0544_output_repair_and_rework_session`, and a v31 SQLite file created by the
predecessor supervisor at the pinned revision. Create and reopen those
stores with predecessor code and writer classes. Changing only a version
number on a new schema does not establish predecessor compatibility.
Seed external launch and delivery receipts, pending task source state,
operational V3 manifests and observations, diagnostic disposal, company
bindings and real registered/unproven process obligations. Include populated
`node_attempts.output_repair`, `output_repair_snapshot`,
`action_resume.kind = 'output_repair'` and `hitl_requests.session_policy`.
Preserve null legacy root witnesses, outbox sequence and acknowledgement
offsets, receipt identity, leases and retained evidence. Leave older
launches visibly unverified. Preserve the existing
[0544 output-repair migration test](../../web/lib/db/__tests__/output-repair-migration.integration.test.ts)
and
[operational integrity and company upgrade tests](../../supervisor/src/__tests__/operational-integrity-upgrade.integration.test.ts).

| Stage | Required observation |
| --- | --- |
| Prepare | Deploy readers able to parse both old and new records before activation. Apply PostgreSQL migrations from 0545 through the current journal tip in order for both deployment orders. Include [0549](../../web/lib/db/migrations/0549_isolation_workspace_run_compaction.sql) for retirement of terminal `workspace.run` payloads and [0550](../../web/lib/db/migrations/0550_isolation_slot_and_release_writer.sql) for admission names and protected release claims. On an upgraded database, compact an eligible pre-0549 workload with its binding and verify retained retirement evidence. Check the journal, snapshot ID chain, increasing tags/indices/timestamps, canonical SQL and generated ERD. Use `upgradeMainTestDb` on the populated predecessor. Run clean install, a repeated no-op migration, and `db:check` on the isolated target. |
| PostgreSQL contract | Declare current capability on each independent fixture connection using `declareCurrentTestDatabaseWriter`. Use a separate old writer to exercise direct missing-decision insert and downgrade attempts during active enforcement. Verify actual migration-session lock/statement timeouts and session settings after success, lock timeout and rollback. Test the settings/source-promotion race and binding/retirement CAS with two connections and controlled barriers. |
| Supervisor upgrade | Validate the existing fingerprint and version before journal-mode changes or SQL writes. Check the v32 scope, v33 checkpoint and v34 companion tables, required columns, foreign keys, triggers and indexes while keeping the [pilot-store refusal](../../supervisor/src/host-state.ts). Install missing isolation structures under `BEGIN IMMEDIATE`, check foreign keys and set `user_version=34` last. Verify fresh v34, interrupted upgrade rollback, successful retry, reopen, populated v31, v32 and v33 upgrades and refusal by predecessor binaries. For a rejected pilot fixture compare original bytes and ensure no alternate store was created. |
| Mixed deployment | Run both upgrade orders and interrupt between stores. Readers can inspect historical evidence. Enable protected admissions only when writer floor and the selected host's negotiated isolation support are present. An older Web worker cannot perform protected writes or claim new admissions once enforced. A v31, v32 or v33 supervisor cannot open v34 and an old peer cannot negotiate protected work. Keep supported readers through drain. |
| Protected crash and compaction | Admit once after activation, lose the initial reply and reopen with the original host/store. Recover the same registered owner or preserve the hold. With matching proof, bind once, checkpoint, and resume the original handle under a newly verified incarnation when it requires a new process. Crash after positive host retirement but before PostgreSQL compaction. Repeat host retirement and compact once. Replay a late acknowledgement and verify no new incarnation or prompt. |
| Rollback | Switch to `drain` before attempting binary rollback. Keep the current reader and drain worker, the store schema and the writer floor. Settle or retain each original owner under its original store and policy. A legacy peer must refuse incompatible work. Restore protected admissions only after the compatible pair and the required qualification evidence return. |

Reader and writer qualification remains open until T11 and T38 exercise the
generated schema and the actual two-store fixtures. The v31 seed and the
predecessor PostgreSQL test are required independent witnesses. These
checks leave the Brain lineage and production stores outside the rehearsal.
