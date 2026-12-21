# Operational agent persistence

**Status: Implemented — [ADR-195](../decisions/adr-195.md).** Main-lineage migrations
0199–0203 are qualified on fresh and seeded incremental owned test databases.
No owner database has been migrated by this implementation.

This view owns the operational additions; [agents](agents-domain.md),
[runs](runs-domain.md) and [attention](attention-domain.md) own existing fields.
The generated consolidated ERD changes with the implementation schema.

```mermaid
erDiagram
    USERS ||--o{ OPERATIONAL_RUN_ACKNOWLEDGEMENTS : acknowledges
    RUNS ||--o{ OPERATIONAL_RUN_ACKNOWLEDGEMENTS : reasons
    AGENTS ||--o{ RUNS : frozen_definition
    AGENTS {
        text kind "NOT NULL DEFAULT code_delivery; closed kind"
        jsonb completion_contract "nullable; operational_v1 declaration"
    }
    RUNS {
        text agent_kind "NULL legacy/non-agent; frozen on insert"
        jsonb result_contract "existing; new agent_operational member"
        jsonb operational_integrity_baseline "protected append-only generation evidence pointers"
        jsonb operational_terminal "write-once effective decision, no copied result body"
        jsonb operational_cleanup "shared agent or company-Flow resource intent, attempts, due time and claim"
    }
    OPERATIONAL_RUN_ACKNOWLEDGEMENTS {
        text user_id PK,FK "users CASCADE"
        text run_id PK,FK "runs CASCADE"
        text reason PK "operation_failure or cleanup_failure"
        integer revision PK "positive exact reason revision"
        timestamptz acknowledged_at "NOT NULL DEFAULT now"
    }
```

Catalog kind/completion SET and CLEAR are one update. Operational iff the supported
completion declaration exists. A new operational run inserts matching kind and
required built-in contract; historical rows remain null/default without backfill
by agent identity. Enforce admitted kind/contract immutability with a trigger.

Baseline metadata version 1 stores source HEAD, branch/ref and Git identity/index/
reflog/configuration digests, exact path/type/content hashes, ordered platform
generations and the server-owned workspace location. Its optional `contextMounts`
array freezes each `{mount, baseline}` descriptor/witness before the initial
primary baseline is written. Context witnesses have generation 1 without
materialization allowances and contain no nested mounts. The existing immutable
source trigger protects the entire array; this extension requires no migration.
A legacy baseline with mounted contexts but no witnesses fails closed, while
a run with no context mounts retains its existing semantics. It stores
no source bytes; diagnostic bytes use opaque runtime evidence objects.
Initial capture precedes prompt dispatch; generation additions are append-only
under the run fence. No source bytes enter the DB metadata.

Terminal version 1 contains status, cause, effectiveOutcome, successful,
resultRevision (nullable), integrity verdict/baseline ordinal, reason codes and
opaque evidence IDs. It commits with status/result/turn/outboxes, is write-once,
and permits successful=true only for Done/valid success/clean integrity.
Operational Review or delivery SHA fields refuse. Nonterminal rows have no terminal
receipt; cancellation/crash/launch failure receipts explicitly record unchecked
validation. Keep cross-row result linkage in the locked transaction/deferred
validation, never a cross-table CHECK.

Optional `validationDiagnostics` stores at most 20 platform-owned `{code,path}`
entries on that same immutable JSON receipt. Paths use only known schema fields
and indices, bounded to 128 characters; no rejected values or unknown keys are
copied. Old receipts omit the field. This additive diagnostic metadata changes no
table, CHECK, status or accepted result shape and requires no migration/backfill.

Cleanup version 1 stores resource kind/reference, state, armed revision/time,
attempts 0..5, dueAt, safe error and latest re-arm receipt. Rowless claim fields
are all-null or a complete attempt ID/owner/expiry tuple. Worktree claim remains
solely in existing workspaces lifecycle columns; their due time follows intent.
Due queries filter operational terminal candidates by intent state and deadline,
then advance a durable run-ID keyset cursor. Claims reassert kind/status/revision.

Acknowledgement PK is (user_id, run_id, reason, revision), with positive revision
and closed reason CHECKs. The leading user key supports reader exclusions; add a
run_id index for cascade/reason lookup. No diagnostic body is duplicated here.
Users/runs deletion cascades acknowledgements but does not bypass execution-command
protected-evidence deletion guards.

Fresh and seeded incremental upgrade, re-entrant migrator, named constraint
refusals, mutation guards, rollback and journal/hash/snapshot/schema/ERD parity
are mandatory. Never rewrite already applied migration bytes.

See [lifecycle](../system-analytics/operational-agent-lifecycle.md),
[results](../system-analytics/operational-agent-results.md), and
[database schema](../database-schema.md).

### Cleanup progress and forward migrations

`operational_cleanup_progress` stores the sweep's server-owned rotating run-ID
cursor and update time. It grants no deletion authority: workspace or rowless
leases still fence every effect. Migration 0201 adds this table and aligns the
shared-read combination check with launch validation; 0202 protects exact
ordered platform-generation prefixes and corrects the JSON operator grouping.
Migration 0203 extends the closed domain-event kind CHECK for the two operational
attention/cleanup facts. Migrations 0199/0200 remain unchanged. These new migrations have only been
applied to owned ephemeral integration databases during implementation.

## Designed activity extension

New activity/incident/attempt/retry fields are owned by [agent activity persistence](agent-activity-domain.md); qualification by [task qualification persistence](task-qualification-domain.md). Existing schema above remains authoritative until the additive migration lands.

Main `0251_company_flow_runtime` shares the existing bounded resource disposition with explicit company-owned v2 result-only Flows. The Flow retains its required `flow_export` result and leaves `operational_terminal` NULL; it does not become an operational agent. Only its owned plain directory and adapter material are eligible. The existing cleanup leases, five-attempt bound, evidence preservation, due-time sweep and workspace-release receipts remain authoritative. Current retained owner/path and source-integrity checks precede removal. The v1 operational completion contract and prior rows remain unchanged.

## Remote operational integrity and disposal (Implemented — ADR-251)

Additive main-lineage migrations `OA` (`0541_remote_operational_integrity`) and `OD` (`0542_remote_operational_disposal`) extend the operational persistence contract for addressed remote supervisors against predecessor `0540_external_scratch_input_drafts` (Brain lineage `0019` and historical journal gaps `[64, 69, 74, 75]` remain untouched).

This entity-relationship diagram shows the additive remote operational resource, observation, and diagnostic-object tables linked to existing `runs`, `workspaces`, and `execution_commands`.

```mermaid
erDiagram
    RUNS ||--o{ OPERATIONAL_WORKSPACE_RESOURCES : owns
    WORKSPACES ||--o{ OPERATIONAL_WORKSPACE_RESOURCES : binds
    EXECUTION_HOSTS ||--o{ OPERATIONAL_WORKSPACE_RESOURCES : hosts
    OPERATIONAL_WORKSPACE_RESOURCES ||--o{ OPERATIONAL_INTEGRITY_OBSERVATIONS : observes
    EXECUTION_COMMANDS ||--|| OPERATIONAL_INTEGRITY_OBSERVATIONS : witnesses
    EXECUTION_ASSIGNMENTS ||--o{ OPERATIONAL_INTEGRITY_OBSERVATIONS : fences
    RUNS ||--o{ EXECUTION_RUNTIME_OBJECTS : preserves_diagnostics
    OPERATIONAL_WORKSPACE_RESOURCES {
        text id PK
        text run_id FK "runs CASCADE"
        text owner_kind "project or company"
        text project_id FK "projects RESTRICT; XOR company_id"
        text company_id FK "companies RESTRICT; XOR project_id"
        text role "primary (ordinal 0) or context"
        integer ordinal "CHECK >= 0"
        text workspace_id FK "workspaces RESTRICT"
        text execution_host_id FK "execution_hosts RESTRICT"
        text host_store_id "1..128 chars"
        text execution_workspace_id "nullable ^ws_[0-9a-f]{32}$"
        integer workspace_generation "CHECK >= 1"
        text resource_kind "worktree, ephemeral_checkout, or plain_directory"
        text owned_branch_ref "nullable ^refs/heads/maister-op/..."
        text pinned_commit "nullable 40 or 64 hex"
        text context_vector_digest "nullable 64 hex"
        timestamptz removed_at "nullable"
    }
    OPERATIONAL_INTEGRITY_OBSERVATIONS {
        text id PK
        text run_id FK "runs RESTRICT"
        text resource_id FK "operational_workspace_resources RESTRICT"
        text command_id FK,UK "execution_commands RESTRICT"
        text execution_host_id FK "execution_hosts RESTRICT"
        text host_store_id "NOT NULL"
        text boot_id "NOT NULL"
        text assignment_id FK "execution_assignments RESTRICT"
        integer assignment_epoch "CHECK >= 1"
        text retained_claim_id "nullable"
        text stage "capture, advance, or verify"
        text verify_phase "non-null iff stage=verify"
        integer attempt "CHECK >= 1"
        integer prior_generation "non-null iff stage=advance"
        integer generation "capture=0, clean advance=prior+1, non-clean advance=prior"
        text baseline_digest "64 hex"
        text limits_digest "64 hex"
        text verdict "clean, changed, or indeterminate"
        text receipt_digest "64 hex"
        bigint outbox_sequence "CHECK >= 0"
        timestamptz observed_at "NOT NULL"
    }
```

### Canonical SQL guards and writer capability (`OA` / `0541` and `OD` / `0542`)

- **Writer capability:** `REMOTE_OPERATIONAL_WRITER_SETTING = "maister.remote_operational_writer"` (`'v1'`) in `web/lib/db/writer-capability.ts` protects `operational_integrity_observations` inserts and V3 baseline mutations while leaving legacy `maister.agent_preparation_writer = 'v2'` V1/V2 runs intact.
- **V3 baseline validator (`operational_host_baseline_v3_valid`):** Requires `version = 3`, `generation >= 0`, `resourceKind`, `capturedAt`, top-level `head`/`branch` (preserving `qualification.ts:863`), `observationId`, `baselineDigest`, `sourceDigest`, `sourceEntryCount`, `materializationDigest`, `contextVectorDigest`, `owner` (`executionHostId`, `hostStoreId`, `scopeKind`, `scopeId`, `resourceId`, `workspaceId`, `workspaceHandle`, `workspaceGeneration`), and Git metadata digests with zero raw host paths.
- **Enforced SQLSTATE `23514` counterexamples:**
  1. Direct `UPDATE`/`DELETE` tampering on `operational_integrity_observations` or insert without `maister.remote_operational_writer = 'v1'`.
  2. Issuing `workspace.materialize` before a committed `clean` `capture(0)` observation, or issuing `session.create`/`session.prompt` at V3 `generation = 0`.
  3. Advancing V3 `runs.operational_integrity_baseline` without a committed `clean` `advance` row (`prior_generation = OLD.generation`, `generation = NEW.generation`), switching V1/V2 to/from V3, or mutating frozen V3 source metadata.
  4. Issuing `workspace.prepare`, `workspace.materialize`, `workspace.run`, or `workspace.integrity.{capture,advance}` under specialist cancellation intent (`specialist_cancellation_command_guard`) or addressed Stop (`guard_addressed_stop_before_execution`).
  5. Setting `workspaces.removed_at` without matching verified `diagnostic_archive` preservation proof (`diagnosticManifestId`, `evidenceObjectIds`, `evidenceDigest`, `proof`) — except the narrow failed-`stageCPrepare` branch (`execution_workspace_id IS NULL`, `removal_kind IN ('reconciliation','retention_gc')`, `preservation_outcome = 'not_needed'`, terminal failed `workspace.prepare`, zero succeeded `workspace.prepare`).
  6. Issuing `workspace.publish` for `runs.agent_kind = 'operational'` (`operational_delivery_forbidden`).
- **Lock ordering:** Admission takes `takeSchedulerLock(tx)` -> origin/task/retry/specialist claim -> project/company and sorted sibling project rows -> sorted `execution_hosts` and grant rows -> `runs` -> `execution_assignments` -> `workspaces` -> `operational_workspace_resources` -> `workspace_input_captures` -> `execution_commands`. Non-admission locks `runs` -> `execution_assignments` -> `workspaces` -> `operational_workspace_resources` -> dependent command/turn/HITL/result rows and never performs host/Git/network I/O under SQL locks.

See [remote operational integrity](../system-analytics/remote-operational-integrity.md) and [ADR-251](../decisions/adr-251.md).
