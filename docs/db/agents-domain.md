# Platform agents ERD

Tables for the platform-agent substrate (ADR-089/ADR-090): the agent
catalog index, project attachments, trigger bindings, plus the agent-shaped
columns added to `runs`, `tasks`, and `project_tokens`. See
[`../system-analytics/agents.md`](../system-analytics/agents.md) for process
flows and [`../database-schema.md`](../database-schema.md) for the
column-level narrative.

> **Status: Implemented.** Migration `0049_platform_agents.sql` adds `agents` +
> `agent_project_links`, reworks the dead scheduler-clock-era `agent_schedules`
> shape (ADR-060) in
> place, and alters `runs` / `tasks` / `project_tokens`;
> `0051_agents_package_source.sql` reshapes `agents` to package provenance
> (drops `scope`/`project_id`, adds `flow_ref_id`/`version_label`/`origin`/
> `recommended`/`workspace_ref` — ADR-089 rework).
>
> **(Implemented — ADR-106, migration `0068`)** the catalog is re-keyed per-package:
> `agents.flow_ref_id` → `package_name` (NOT NULL, = `package_installs.name`),
> reindex `agents_flow_ref_idx` → `agents_package_name_idx`, add `agents.flow_ref`
> + `agents.branch_base`, extend `recommended` with `executionPolicy`, and add
> `agent_project_links.branch_base` + `agent_project_links.execution_policy_override`.
> The ERD/tables below show the post-0068 shape; the pre-0068 columns they
> replace are noted inline.
>
> **(Implemented — ADR-139, migration `0104`)** stable agent schedule IDs are
> reconciled under `agent_project_links.schedules_revision`; bindings retain
> fenced latest-attempt telemetry and `runs.agent_schedule_id` records the
> binding that launched an agent run.
>
> **(Implemented — ADR-156, migration `0123`; ADR-157, migration `0124`)** the
> attachment gains two per-project axes — `cross_project_reach` (boolean NOT NULL
> DEFAULT false) and `context_repos` (jsonb NULL). Both are additive with
> pre-migration-honest seeds (no reach / no mounts), so neither needs a backfill.
> The matching Run-side launch snapshots `runs.agent_chain_depth` and
> `runs.context_mounts` are drawn in [`runs-domain.md`](runs-domain.md).
>
> **(Implemented — ADR-255, migrations `0562`–`0563`, `0565`)** `agent_project_links`
> gains sparse `selected_skill_pins jsonb`, `tool_authority_override jsonb`,
> `native_subagent_policy text`, and `delivery_policy_override jsonb` (checked
> by `agent_project_links_delivery_policy_override_check`). Editing these controls
> advances `link_revision`. Schedule and prompt or additional MCP edits also
> advance `schedules_revision`.
>
> **Implemented — migrations `0566`–`0567`.** New agent launch intents and Runs
> must charge the same project attachment as their execution witness.
> Migration `0568` wakes target readers on every change of `link_revision`,
> including edits to prompt, configuration, base branch and execution policy.
> A primary launch checks
> the task's selected link, enabled state and participation. Automatic launches
> additionally require `automatic` participation and the project's
> `allowAgentAutoLaunch` switch. See [task launch](task-launch-domain.md).
>
> Main `0254` adds nullable `agent_schedules.project_source_review` for a
> server-recorded native cron/event review. Legacy rows remain unknown, and no
> Brain/user FK is added. The [review contract](../system-analytics/specialist-assignments.md#project-automation-review)
> defines authority and digest semantics; native dispatch qualification is defined in that contract.
> Main `0255` adds reviewed project binding snapshot v3 to the existing claim
> contract. Its reference guard refuses v1 capture from a currently reviewed
> source, keeping old workers from bypassing native review. Existing v1/v2
> history stays unchanged; the separate scheduled input remains v1.

```mermaid
erDiagram
    PLATFORM_ACP_RUNNERS ||--o{ AGENTS : "default runner (SET NULL)"
    AGENTS ||--o{ AGENT_PROJECT_LINKS : "attachments"
    PROJECTS ||--o{ AGENT_PROJECT_LINKS : "attached agents"
    PLATFORM_ACP_RUNNERS ||--o{ AGENT_PROJECT_LINKS : "runner override (SET NULL)"
    AGENTS ||--o{ AGENT_SCHEDULES : "cron + event bindings"
    PROJECTS ||--o{ AGENT_SCHEDULES : "per-project bindings"
    AGENTS ||--o{ RUNS : "agent runs (SET NULL)"
    AGENT_SCHEDULES ||--o{ RUNS : "trigger provenance (SET NULL, ADR-139)"
    AGENTS ||--o{ PROJECT_TOKENS : "ephemeral agent tokens (CASCADE)"
    RUNS ||--o{ AGENT_TURNS : "accepted input (CASCADE)"
    EXECUTION_ASSIGNMENTS o|--o{ AGENT_TURNS : "claimed generation (RESTRICT)"
    RUN_SESSIONS o|--o{ AGENT_TURNS : "logical session (RESTRICT)"
    RUN_SESSION_INCARNATIONS o|--o{ AGENT_TURNS : "concrete prompt source (RESTRICT)"
    EXECUTION_COMMANDS o|--o| AGENT_TURNS : "immutable prompt or steer (RESTRICT)"
    AGENT_TURNS o|--o{ AGENT_TURNS : "steer parent (CASCADE, ADR-182)"

    AGENT_TURNS {
        text id PK
        text run_id FK
        integer ordinal "immutable run-local order"
        text variant "initial|resume|rework|live_message|persistent_message|consensus_draft|steer"
        text logical_key "immutable retry key"
        text prompt "immutable original input"
        text state "queued|claimed|dispatched|applied|superseded"
        text parent_turn_id FK "set iff variant = steer (0180, ADR-182)"
        text execution_assignment_id FK
        integer assignment_epoch
        text run_session_id FK
        text incarnation_id FK
        text command_id FK
        jsonb parked_workspace_snapshot "optional writable host-pressure checkpoint"
        timestamptz created_at
        timestamptz updated_at
        timestamptz completed_at
    }

    AGENTS {
        text id PK "package-qualified packageName:stem (ADR-106; was flowRefId:stem)"
        text package_name "NOT NULL — providing package = package_installs.name (ADR-106; was flow_ref_id)"
        text version_label "NOT NULL — newest registered revision"
        text origin "git|authored"
        text name "NOT NULL — frontmatter"
        text description "NOT NULL — frontmatter"
        text runner_id FK "NULL -> platform_acp_runners(id) SET NULL"
        text workspace "none|repo_read|worktree (ADR-090)"
        text workspace_ref "NULL — trigger|branch; repo_read only"
        text mode "session|subagent"
        jsonb triggers "NOT NULL — subset of manual|cron|domain_event|webhook|flow"
        jsonb capability_profile "NULL — ADR-041 capability-profile shape"
        text risk_tier "read_only|standard|destructive"
        jsonb recommended "NULL — runner/branch_base/cron/events/eventFilters/mention/executionPolicy seed (ADR-106, ADR-151, ADR-240)"
        text flow_ref "NULL — same-package flow the agent drives (ADR-106)"
        text branch_base "NULL — agent branch base, default project main (ADR-106)"
        jsonb config_schema "NULL — declared typed config-param schema (Implemented ADR-111, 0071)"
        text source_path "NOT NULL — maister-agents/stem.md in the newest revision"
        boolean enabled "NOT NULL DEFAULT true"
        timestamptz quarantined_at "NULL — dirty-watchdog flag"
        text quarantine_reason "NULL"
        timestamptz created_at
        timestamptz updated_at
    }

    AGENT_PROJECT_LINKS {
        text id PK "uuid"
        text agent_id FK "NOT NULL -> agents(id) CASCADE"
        text project_id FK "NOT NULL -> projects(id) CASCADE"
        boolean enabled "NOT NULL DEFAULT true"
        text runner_override_id FK "NULL -> platform_acp_runners(id) SET NULL"
        text branch_base "NULL — instance override of branch base (ADR-106)"
        jsonb execution_policy_override "NULL — instance override of autoApply/onBudgetBreach (ADR-106)"
        jsonb config "NULL — per-instance config values; NULL ⇒ declared defaults (Implemented ADR-111, 0071)"
        boolean can_read_brain "NOT NULL DEFAULT false — gates memory recall (ADR-122, 0088)"
        boolean can_write_brain "NOT NULL DEFAULT false — gates memory retain, separate write axis (ADR-122, 0088)"
        boolean memory_enabled "NOT NULL DEFAULT false — gates agent-memory injection + agent_memory_write; SEPARATE store from Brain (ADR-152, 0122)"
        boolean cross_project_reach "Designed — NOT NULL DEFAULT false — lets an agent token minted in ANOTHER project act here, limited to CROSS_PROJECT_AGENT_SCOPES; the attachment IS the grant (ADR-156, 0123)"
        jsonb context_repos "Designed — NULL — declared read-only sibling repos [{project, ref?}], max 8; NULL = no mounts (ADR-157, 0124)"
        text task_participation "off by default, manual or automatic"
        integer max_concurrent_runs "NULL or positive, per attachment"
        text route_when_override "NULL or 1 to 2000 characters"
        jsonb delivery_policy_override "Subject to mandatory project restrictions"
        jsonb selected_skill_pins "NULL — sparse explicit package skill pins; NULL inherits provider skills (ADR-255 P6, 0562)"
        jsonb tool_authority_override "NULL — sparse per-attachment MCP/tool authority allowlist & withheld optional MCPs (ADR-255 P6, 0562)"
        text native_subagent_policy "NOT NULL DEFAULT inherited — inherited|allowed|forbidden native runner subagent control (ADR-255 P6, 0562)"
        integer schedules_revision "NOT NULL DEFAULT 1 — full-replacement CAS fence (ADR-139)"
        integer link_revision "NOT NULL DEFAULT 1 — monotonic attachment revision advanced by trigger (0532/0534)"
        timestamptz created_at
        timestamptz updated_at
    }

    AGENT_SCHEDULES {
        text id PK "uuid — reworked in place from the dead scheduler-era shape"
        text agent_id FK "NOT NULL -> agents(id) CASCADE (was text agent_ref)"
        text project_id FK "NOT NULL -> projects(id) CASCADE"
        text trigger_type "cron|event|mention (mention: ADR-151, no migration - plain text, no value CHECK)"
        text cron_expr "cron rows: NOT NULL, 5-field croner-validated"
        text timezone "cron rows: NOT NULL, IANA"
        timestamptz next_fire_at "cron rows: NOT NULL — atomic-claim key"
        timestamptz last_fired_at "NULL"
        jsonb event_match "event rows: NOT NULL object — kinds subset of ADR-086 taxonomy + optional non-empty filters object (ADR-240, migration 0485)"
        boolean enabled "NOT NULL DEFAULT true"
        timestamptz last_attempt_at "ADR-139 telemetry"
        integer last_attempt_fence "ADR-139 fenced telemetry write"
        text last_outcome "ADR-139 safe outcome"
        text last_error_code "ADR-139 safe error code"
        text last_error_message "ADR-139 sanitized remediation"
        text last_run_id "ADR-139 runs(id) SET NULL"
        timestamptz created_at
        timestamptz updated_at
    }
```

Dropped from the prior scheduler-era shape (zero readers/writers existed): `agent_ref`
(text), `scheduler_job_id` (per-schedule job bridge — replaced by the seeded
singleton `agent_tick.dispatcher`), `desired_state` (`continuous` is the
future Mγ stage).

The `agent_turns` storage and production message admission are implemented.
Messages retain FIFO order across capacity claims and persistent parks. Initial
turns retain their input before owned creation; rework input commits with its
new assignment and invalidation of the prior public result. Migration `0156`
adds the `consensus_draft` variant so a consensus participant child owns its
draft input, create and completion. Migration `0180` adds the `steer` variant
(ADR-182): a message injected into the running turn, linked to it by
`parent_turn_id` and excluded from the one-active-turn partial index; a host
refusal supersedes it with an ordinary successor message. Under host outbox
pressure, the interrupted writable primary turn retains the checkout proof
for the next generation in the same ACP session. The accepted input,
binding and state constraints are defined in the
[schema reference](../database-schema.md#agent_turns-implemented).

## Sibling-table alters (same migration)

| Table | Change |
| ----- | ------ |
| `runs` | `run_kind` gains `'agent'`; new `agent_id` (FK `agents` SET NULL), `trigger_source` (`manual\|cron\|domain_event\|webhook\|flow\|scheduled`, NULL), `trigger_event_id` (bigint, NULL), `trigger_payload` (jsonb, NULL), `agent_workspace` (`none\|repo_read\|worktree`, NULL; migration `0052`) — snapshot of the run's effective workspace axis at spawn; terminal L3 enforcement gates off this, not the mutable catalog index. ADR-139 adds nullable `agent_schedule_id` (FK SET NULL) as binding provenance. |
| `tasks` | `flow_id` → NULLABLE; new `triage_status` (`'triaged'` \| NULL), `runner_id` (FK SET NULL), `target_branch` (text NULL), `promotion_mode` (`local_merge\|pull_request`, NULL). |
| `project_tokens` | `token_kind` gains `'agent'`; new `agent_id` (FK `agents` CASCADE, NULL; CHECK `token_kind='agent'` ⇔ `agent_id IS NOT NULL`). |

### Human-ask provenance (Implemented — ADR-136)

`task_clarifications.origin_agent_id` is an immutable source snapshot rather
than a cascading FK. It identifies the requesting platform agent even if the
agent, source run, or original HITL row is later removed. Re-trigger dispatch
uses the stored agent identity and the target-only domain-event payload; it does
not trust a request body for an agent identifier.

## Keys and constraints

| Table | Constraint | Columns | Purpose |
| ----- | ---------- | ------- | ------- |
| `agent_project_links` | `UNIQUE` | `(agent_id, project_id)` | One attachment per pair. |
| `agent_schedules` | `CHECK` | cron rows: `cron_expr/timezone/next_fire_at NOT NULL`; event rows: `event_match` object with optional non-empty object `filters` (ADR-240, migration `0485`) | Row shape per `trigger_type`. Both CHECKs are `<>`-guarded, so **(ADR-151 — Implemented)** `trigger_type='mention'` rows (all-null cron/event columns) pass unchanged and need NO migration; `trigger_type` itself carries no value CHECK. Migration `0485` also updates `agent_trigger_attempt_shape_check` and project/company trigger guard functions (`guard_project_reviewed_trigger_insert`, `project_event_retry_source_matches`, `check_company_trigger_attempt_scope`, `company_event_retry_source`) for `eventFilters` parity while keeping `kinds` array validation in runtime dispatchers for `IT-CBS-04` corruption qualification. At most one ENABLED mention row per `(agent_id, project_id)` is enforced in `updateAgentLink`, not by a constraint. |
| `tasks` and `runs` | partial `UNIQUE` | `agent_event_claim_id` | One auto-task and one initial project Run per [scoped claim](#m-evt). Company event claims use company/professional/subscription/event under [native source guards](specialist-assignments-domain.md#canonical-intake-receipts). |
| `project_tokens` | `CHECK` | `(token_kind='agent') = (agent_id IS NOT NULL)` | Agent tokens always carry the agent identity. |

## Indexes

| Table | Index | Columns | Purpose |
| ----- | ----- | ------- | ------- |
| `agents` | `agents_package_name_idx` (ADR-106; was `agents_flow_ref_idx`) | `(package_name)` | Providing-package lookups (registration/resync, available-list filter). |
| `agent_project_links` | `agent_project_links_project_idx` | `(project_id)` | Attached-agents-per-project reads. |
| `agent_schedules` | `agent_schedules_project_agent_idx` | `(project_id, agent_id)` | Binding lookups. |
| `agent_schedules` | `agent_schedules_due_cron_idx` | `(trigger_type, enabled, next_fire_at)` | Due-cron scan on the `agent_tick.dispatcher` tick. |

## Cascade chain

```
agents
  ├── agent_project_links  (FK agent_id,  ON DELETE CASCADE)
  ├── agent_schedules      (FK agent_id,  ON DELETE CASCADE)
  ├── project_tokens       (FK agent_id,  ON DELETE CASCADE — ephemeral agent tokens)
  └── runs.agent_id        (ON DELETE SET NULL — run history survives catalog deletes)

projects
  ├── agent_project_links  (FK project_id, ON DELETE CASCADE)
  └── agent_schedules      (FK project_id, ON DELETE CASCADE)
```

There is no admin delete endpoint for package-sourced agents; definitions
leave through their providing package, and `resync` disables missing catalog
rows instead of deleting them. The `ON DELETE` actions remain FK backstops for
future/admin maintenance paths and preserve terminal run history.

**Migration 0068 data policy (Implemented — ADR-106).** The per-flow → per-package
re-key is destructive to the catalog only: migration 0068 runs `DELETE FROM
agents` (which CASCADE-deletes `agent_project_links` + `agent_schedules`, and
SET-NULLs `runs.agent_id` so run history survives) before/while reshaping the
columns, then a post-migration resync (startup reconcile + admin
`POST /api/admin/agents/resync`) re-projects the catalog from installed packages
under the new `package_name` key.

## Project trigger and binding cutover (Implemented)

### M-EVT

**Implemented (0528–0529).** The [allocation service](../../web/lib/agents/event-claims.ts) serializes keyed launches with a session advisory lock on the claim ID. A dedicated connection keeps this lock across short transactions and workspace preparation. Dispatch starts after the Run commits. This requires session affinity. Lost connections release the lock. A new owner verifies source, digest and carrier before continuing. A keyed Flow carrier reserves the attempt's Run ID or uses the claim UUID when there is no native attempt. It advances the task counter only when binding the Run. A leftover checkout must match the registered branch, base commit, path and provenance and be clean. Retain ambiguous workspaces for inspection. A task-bound queued intent survives the upgrade when its native event, system principal and frozen reservation prove a single matching attempt and reserved Run. Its existing task remains separate from a generated carrier.

Migration 0528 adds scoped claims and `tasks_agent_event_claim_uq` alongside the old indexes. Before cutover `tasks_agent_trigger_event_uq` covers `(agent_id, trigger_event_id)` for all non-null event numbers. `runs_agent_trigger_event_uq` covers that pair only on initial non-company Runs. Migration 0529 activates the project writer guards, then removes both old indexes. Deploy [claim-aware task writers](../../web/lib/services/tasks.ts) before that switch. An older ordinary insert names the obsolete arbiter even when unkeyed and fails with SQLSTATE `42P10`.

1. Add `agent_event_claims` with `id text PRIMARY KEY`, required `project_id text` referencing projects, `source_agent_id text`, `trigger_source text`, `issuer_kind text`, `issuer_key text`, `external_event_id bigint CHECK (external_event_id > 0)`, `payload_digest text`, `created_at timestamptz` and nullable `issuer_token_id text`, `task_id text`, `run_id text`. Enforce a unique tuple of project, source agent, trigger source, issuer key and event number. Require token identity for webhook claims. A native project domain event uses one issuer namespace and the digest of the immutable source before any rule-specific enrichment. A mention and a matching generic event share the claim even after a binding is recreated. The native trigger selector chooses one winner deterministically and suppresses the loser. Keep individual binding IDs only on attempt telemetry. Test both delivery orders and redelivery after reconfiguration. Retain issuer and effect identifiers as immutable historical values after deletion. Add nullable `agent_event_claim_id` references to tasks, Runs and `agent_trigger_attempts`. Restrict claim deletion while referenced. Index attempts by claim. Unique non-null task claims and unique initial non-company Run claims exclude replacements from winning a second time.
2. Under the source lock acquire the claim before task number allocation, carrier, attempt and initial Run. Fill each effect locator only once. Validate project, source agent, issuer, origin and digest before adoption or mention self-exclusion. A second connection waits for the claim and observes either the committed winner or a clean rollback. Recovery attaches a stranded task to the existing claim before starting its first Run. Backfill only provable source/issuer pairs. Persist ambiguous legacy numbers in `agent_event_quarantine` keyed by project, source agent, event number and known trigger source (use a reserved all-sources marker if unknown). Retain these tombstones independently of legacy row deletion. Under the same source lock reject adoption and fresh claims matching either the known source or all-sources marker with `agent_event_identity_unknown` until audited reconciliation.
3. Deploy both insert paths with compatible arbiters while the original uniqueness still holds. Drain all predecessor writers. In the cutover transaction lock affected tables in fixed order, repeat backfill and quarantine for late writes, assert the expanded indexes are valid, then enable a BEFORE INSERT OR UPDATE guard on project event identity. Reject missing or mismatched claims and any affected writer whose `current_setting('maister.agent_event_claim_writer', true) IS DISTINCT FROM 'v1'`. Set this transaction-locally on reviewed writers only. Unrelated updates, company events and non-event inserts keep their own contracts. Remove the two obsolete indexes only after activating the guard. Verify the old writer is rejected before admitting distinct issuers. After cutover retry an ambiguous number with a new valid issuer on a second connection. Prove refusal locally and success in another project.
4. Preserve `guard_project_replacement_event_run`, `guard_taskless_agent_carrier_immutable`, `assert_taskless_agent_carrier_scope`, `project_webhook_retry_receipt`, `company_webhook_retry_source_owner` and `agent_memory_capture_external_source`. Check the same-number distinct-project, distinct-source and distinct-token cases against both indexes, including carrier-only recovery. See [ADR-248](../decisions/adr-248.md).

### M-AGLINK

Migration `0532` adds `agent_project_links.link_revision integer NOT NULL DEFAULT 1 CHECK (link_revision >= 1)`. Keep the unique agent/project pair. Attach requires absence. Serialize by project and agent, lock the link then affected schedule rows in ID order. Compare immutable link ID, installed revision, expected link revision, schedule revision and impact digest before any update or detach. Increment the link revision on every configuration change, including enablement and override. Migration `0534` enforces exactly one increment per update with a before-update trigger, including foreign key resets after runner deletion. A schedule save advances its own revision. Change native detach to acquire the link before deleting schedules, matching update and save. Revalidate both before dispatch. Race a schedule save against detach and a stale edit against detach/reattach with the same numeric revision.

## Linked artifacts

- Process flows: [`../system-analytics/agents.md`](../system-analytics/agents.md).
- Global ERD: [`erd.md`](erd.md); run columns also in [`runs-domain.md`](runs-domain.md).
- Narrative: [`../database-schema.md`](../database-schema.md).
- Decision records: ADR-089, ADR-090, ADR-106 (per-package re-key),
  [ADR-240](../decisions.md#adr-240-structured-event-match-filters-and-unified-schedule-one-time-and-event-automation-ux) in
  [`../decisions.md`](../decisions.md).
- Source (Implemented): `web/lib/db/schema.ts` (migration `0049_platform_agents.sql`);
  per-package reshape `web/lib/db/migrations/0068_m39_package_agents.sql` (Implemented — ADR-106);
  structured `event_match.filters` `web/lib/db/migrations/0485_agent_event_match_filters.sql` (Implemented — ADR-240).

## Operational agents

The `kind` and `completion_contract` definition columns default to code delivery and no operational contract. Registry SET/CLEAR/re-SET follows package bytes. Runs snapshot launch semantics; catalog resync never reclassifies historical attempts. See [operational persistence](operational-agents-domain.md).

## Designed activity extension

New activity/incident/attempt/retry fields are owned by [agent activity persistence](agent-activity-domain.md); qualification by [task qualification persistence](task-qualification-domain.md). Existing schema above remains authoritative until the additive migration lands.

## Scheduled agent request input (Implemented)

The [owning input contract](../system-analytics/scheduled-agent-requests.md) defines normalization, claim serialization, authorized successor inheritance and release/rollback constraints.

| Column | Additive contract |
| --- | --- |
| agent_schedules.request_at_launch | Nullable text; null default; cron-only nonempty strings of at most 8000 code points. Desired input for future claims. |
| agent_trigger_attempts.scheduled_request_snapshot | Nullable jsonb; null default; strict version-1 envelope; IDs match the claim; immutable under the existing identity guard. Protected separately from safe binding metadata. |
| runs.scheduled_request_snapshot | Nullable jsonb; null default; exact immutable copy, including authorized successors with a different current trigger source. |

No historical input is inferred. Snapshot origin IDs are non-FK retained audit values. Existing schedule navigation FK remains SET NULL; key-share existence resolution preserves legacy cron launch after source deletion. Native reviewed admission additionally validates its current source appointment. Guards permit unrelated settlement/lifecycle updates. CHECKs distinguish SQL NULL, JSON null and missing keys; schema, generated SQL, journal and matching snapshot must agree. No new table/index is introduced.

The additive input fields have no independent lifecycle or cascade.

```mermaid
erDiagram
  agent_schedules {
    text request_at_launch "nullable cron input"
  }
  agent_trigger_attempts {
    jsonb scheduled_request_snapshot "nullable immutable protected input"
  }
  runs {
    jsonb scheduled_request_snapshot "nullable immutable protected input"
  }
  agent_schedules ||--o{ agent_trigger_attempts : "claim retains non-FK identity"
  agent_trigger_attempts ||--o| runs : "reserved launch receipt"
```

## Agent memory vault (Implemented)

The main lineage owns vault data and the lexical index. This relational model
uses database-generated text UUIDs and UTC timestamps. Owner project and
agent IDs are retained identity values. Live attachment matching is performed
on the access path, so detaching cannot cascade to history. An installation
vault uses the existing singleton company ID and the qualified catalog agent ID.

```mermaid
erDiagram
    agent_memory_vaults ||--o{ agent_memory_notes : contains
    agent_memory_vaults ||--o{ agent_memory_operations : records
    agent_memory_notes ||--|{ agent_memory_revisions : versions
    agent_memory_revisions ||--o| agent_memory_revision_payloads : contains
    agent_memory_operations ||--o{ agent_memory_revisions : applies
    agent_memory_operations ||--o{ agent_memory_operation_revisions : references
    agent_memory_revisions ||--o{ agent_memory_operation_revisions : resolves
    agent_memory_vaults ||--o{ agent_memory_injections : captures
    agent_memory_vaults ||--o{ agent_memory_import_receipts : imports
    agent_memory_operations ||--o| agent_memory_proposals : awaits
    agent_memory_revisions ||--o{ agent_memory_tags : indexes
    agent_memory_revisions ||--o{ agent_memory_links : indexes
    agent_memory_revisions ||--o| agent_memory_search : indexes
    agent_memory_revisions ||--o{ agent_memory_embeddings : projects
```

| Relation | Identity, fields and constraints | Retention and invalidation |
| --- | --- | --- |
| `agent_memory_vaults` | `id` PK, `agent_id` text, mutually exclusive `project_id` and `company_id` text, `generation` bigint default 0, nonnegative `note_count`, `content_chars`, `content_bytes` default 0, `created_at`. Partial unique keys over `(project_id, agent_id)` and `(company_id, agent_id)`. Company FK to `companies.id` restricts delete. | Project and catalog identities survive detach and retirement. The current reviewed attachment supplies enablement and policy. |
| `agent_memory_notes` | `id` PK, `vault_id` FK, `path`, `head_revision_id`, `deleted_at` nullable. Unique `(vault_id,id)`. Active `(vault_id,path)` partial unique with deterministic byte order. The head FK to `revisions(vault_id,note_id,id)` is deferred to transaction commit. | Keep tombstones. New creation after a delete uses a new note ID. Reject active file and directory-prefix collisions under the vault row lock. |
| `agent_memory_revisions` | `id` PK, `vault_id,note_id` composite FK, `parent_revision_id` nullable same-note FK, optional `operation_id` same-vault FK, `path`, `kind`, `content_sha256` nullable only for tombstones, `size_chars`, `size_bytes`, typed immutable `author` and `source_restrictions` JSON, sorted unique `source_project_ids` text array and `created_at`. Unique `(vault_id,note_id,id)`. At most one first revision and one child per predecessor. Index history by `(vault_id,note_id,created_at,id)`. | Immutable metadata. Both authoring Run/session and node-attempt identifiers are retained identity values so operational cleanup cannot erase provenance. Author JSON distinguishes human, librarian via human, agent session and operator import. |
| `agent_memory_revision_payloads` | PK/FK `(vault_id,note_id,revision_id)`. `content` text holds the exact UTF-8 text. Tombstones carry no payload. | Immutable while present. Only the redaction transaction removes it, with the exact revision redaction record. |
| `agent_memory_redactions` | PK/FK `(vault_id,note_id,revision_id)`. Current global admin ID, bounded reason, `created_at`. | Original metadata remains. The row denies derivative reads and future effects before projection cleanup. |
| `agent_memory_operations`, `agent_memory_operation_revisions` | Operation PK `id`, unique `(vault_id,id)` and `(vault_id,principal_key,request_key)`, `command_kind`, canonical `command_digest`, `outcome`, and `created_at`. Reference row key `(vault_id,operation_id,role,ordinal)` and same-vault composite FKs to operation and `(vault_id,note_id,revision_id)`. Roles separate base and result. | Outcome receipt and revision pointers commit with the write. Diffs resolve from currently authorized payload references. |
| `agent_memory_injections` | PK `id`, `vault_id`, retained `run_id`, nullable `node_attempt_id`, `session_key`, protocol version and hash, canonical ordered tree descriptor, optional same-vault index revision FK, descriptor digest, rendered size, `application_state`, application receipt ID, `created_at`. Unique `(run_id,session_key)`. | Immutable staged descriptor. Settlement changes only application fields. Only acknowledged application receipts enter the Run aggregate. |
| `agent_memory_cutover`, `agent_memory_import_receipts` | Singleton `agent_memory_cutover` with positive generation on activation and activation timestamp, absent means before activation. Import receipt PK `id`, generation, source kind, canonical root-relative legacy identity, source digest and byte length, state, timestamps, optional `vault_id,note_id,revision_id` composite FK, and retained `run_id` for snapshots or `source_project_id,source_agent_id` for note owners. Unique `(generation,source_kind,source_identity)`. Run snapshot text is stored in a guarded import payload keyed by the receipt. | No SQL reads host files. Verified live owner, destination and digest authorize cleanup. Unmatched historical snapshots remain on disk. |
| Tags, aliases, links, lexical search | `agent_memory_tags` and `agent_memory_aliases` key by exact source revision and canonical term. `agent_memory_links` keys by exact source revision and occurrence ordinal and stores the parsed target. `agent_memory_search` uses an exact revision composite key and generated `tsvector`, with a GIN index. All have a same-vault revision FK. | Rebuildable projections. Recheck current visible heads. Resolve aliases and backlinks against currently visible candidates. |
| `agent_memory_proposals`, `agent_memory_proposal_payloads` | Same-vault operation FK, exact base refs, content-free change summaries, immutable source and author, and separately stored typed command. Index pending by `(vault_id,created_at,id)`. | Proposal quota is independent of live quota. Settlement retains the effect receipt. Exact-source redaction removes affected payloads and withdraws pending rows. |
| `agent_memory_promotions` | Exact same-vault revision FK and operation FK, with the resulting governed proposal ID. | The witness resolves the vault payload under current source authority. |
| `inbox_review_receipts` | Actor-scoped request key, digest and receipt ID. | A batch item commits this receipt with its domain decision. |
| Brain `agent_memory_embeddings` | Rebuildable exact revision FK. Primary key `(vault_id,note_id,revision_id,model,dimensions,generation)`. Leases fence retryable work. | Optional Brain migration `0012` follows main. Search joins only the visible current head and configured generation. |

### Review rationale (Implemented)

`agent_memory_proposals.decision_reason` adds nullable text under the existing
proposal identity. A stored value is trimmed, contains 1–2,000 characters,
and is permitted only for `accepted` or `rejected` rows. A missing reason
stays NULL for existing rows and compatible clients. Set reason, reviewer,
timestamp and applied operation in the settlement transaction with the Inbox
receipt. Clear reasons on proposals dependent on an erased revision under
the same redaction transaction that removes their command payload. The
original actor, outcome and operation identities remain governed by current
access.

```mermaid
erDiagram
    agent_memory_proposals {
        text id PK
        text decision_reason "nullable protected rationale"
    }
    agent_memory_operations ||--o| agent_memory_proposals : proposes
```

Unless noted otherwise, FKs within retained vault history restrict deletes.
Only rebuildable projections may cascade from their exact owners. Vault
services acquire the vault row before changing the head, quota or generation.
Positive and missing numbers use bounded integers at the command boundary.

| Migration | Applied delta | Upgrade fixture and postcondition |
| --- | --- | --- |
| Main 0343 | Vaults, notes, revisions, payloads, redaction metadata, operations, injections and import/cutover tables. Add nullable `runs.agent_memory_hash_format` with accepted values `legacy-file-v1` and `vault-manifest-v1`. | Seed 0342 with enabled and disabled attachments, detached legacy inventory and a Run with raw hash. New history starts empty. Backfill the format only where the old hash is non-null. Preserve its bytes. |
| Main 0344 | Deferred exact head FK, immutable revision and payload guards, and append-only/redaction transition guards. | A cross-vault or cross-note pointer, changed history or an unauthorized payload delete fails. Same-transaction real redaction succeeds. |
| Main 0345 | Native source capture v2 permits exact vault revision references. | Existing v1 receipt bytes stay unchanged. A v1 receipt cannot include a vault revision reference. |
| Main 0346 | Main tag/alias/link and lexical projections. | Existing heads are indexed by the resumable builder. Installing this migration needs no vector extension. |
| Brain 0012 | Optional vault embedding projection keyed by the exact main revision. | Upgrading 0011 keeps existing Brain data and embeddings. The main-only database remains usable. |
| Main 0347 | Project write policy default `auto`, immutable capture of external input and vault proposal/decision receipts. | Unknown historical execution provenance cannot authorize automatic writes. Existing settings retain their meaning. |
| Main 0348–0349 | Reviewed installation reach, versioned execution principal and exact disclosure provenance. See the [company domain](company-brain-domain.md). | Legacy grant or historical execution gains no new scope. Provenance that cannot resolve remains unavailable. |
| Main 0354 | Stable owner on note import receipts, backfilled from an exact retained destination when available. | A published receipt retains its original project and agent. An interrupted pre-upgrade inventory with no destination remains unclassified. |
| Main 0355 | Permit one terminal `revoked` reason on installation Run credentials, including previously rotated credentials. | Run finalization retires the entire credential family. Recorded reasons, scope bindings and revocation remain protected against later changes that would restore access. |

## Package and agent delivery

Migration `0403` adds nullable `agent_project_links.prompt_override`. Null
inherits the package persona. A value must contain non-whitespace text and is
limited to 65,536 characters. `agent_project_mcp_additions` has primary key
`(link_id, ref_id)`, with `link_id` cascading from `agent_project_links.id`.
The checked `ref_id` is a safe path segment of 1–128 characters. Persona and
MCP additions share the link revision precondition. `runs.project_agent_profile`
is nullable JSONB recording the standalone Run's admitted profile for recovery.
See the [migration sequence](../database-schema.md#studio-package-delivery-project-agent-profiles-and-human-questions).

## Multilingual vault index and ambient snapshots (Implemented — ADR-236, ADR-234)

Main migration `0441_ambient_memory_defaults` extends `agent_memory_note_index` with `body_snippet` and multilingual FTS/trigram GIN indexes so Agent Vault search shares the hybrid core (`hybrid-search.ts`) alongside mean-pooled HNSW vectors in `agent_memory_embeddings` (Implemented).

```mermaid
erDiagram
    AGENT_MEMORY_REVISIONS ||--o| AGENT_MEMORY_NOTE_INDEX : "head lexical+trgm projection (0346 + 0441)"
    AGENT_MEMORY_REVISIONS ||--o{ AGENT_MEMORY_EMBEDDINGS : "mean-pooled HNSW vector (0012)"
    AGENT_MEMORY_NOTE_INDEX {
        text vault_id PK
        text note_id PK
        text revision_id FK
        text path "pg_trgm GIN"
        text body_snippet "Implemented (0441): left(content, 4000) backfilled from payloads"
        tsvector document "0346"
    }
    AGENT_MEMORY_EMBEDDINGS {
        text vault_id PK
        text note_id PK
        text revision_id PK
        text model PK
        integer dimensions PK
        integer generation PK
        vector vector "L2-normalized mean of splitForEmbedding segments + partial HNSW"
    }
```

- **Main `0441` (`agent_memory_note_index.body_snippet`):** Nullable `text` populated as `content.slice(0, 4000)` by `agent-memory-vault/indexes.ts` and backfilled from `agent_memory_revision_payloads` during migration `0441`; indexed with GIN `maister_build_multilingual_tsv(path, body_snippet, ...)` and GIN `gin_trgm_ops` on `path` and `left(body_snippet, 4000)`.
- **HNSW & mean-pooling (`agent_memory_embeddings`):** Retains primary key `(vault_id, note_id, revision_id, model, dimensions, generation)` untouched; `embedding-sweep.ts` embeds `splitForEmbedding` segments for notes >8,000 chars and stores their L2-normalized mean vector with partial expression HNSW index (`ensureAgentMemoryEmbeddingIndex`).
- **Decision records (Implemented):** [ADR-236](../decisions.md#adr-236-universal-multilingual-hybrid-retrieval-quantized-cursor-v2-lexical-only-degradation-and-dual-owner-indexing), [ADR-234](../decisions.md#adr-234-invisible-by-default-ambient-memory-injection-adr-213-relevance-guard-and-live-rbac-inline-disclosure).

## Direct task assignment opt-in (Implemented — ADR-255, migration `0553`)

The project-scoped unique key `(project_id, id)` supports the deferred task
attachment foreign key (0553). Participation defaults to `off`. Automatic
admission requires both `automatic` and project opt-in (0560). The nullable
positive concurrency cap applies to project agent Runs and reserved preparations
including helpers (0555). See the [index predicates](../database-schema.md)
for the two legacy attribution paths. The writer guard covers participation,
limits and attachment settings even when participation is off (0565), and
migration `0580` widens `guard_agent_project_link_assignment_writer()` on
`UPDATE` to require the direct-assignment writer whenever any of the 7
direct-assignment columns is non-default on `OLD` or `NEW` or any of the 12
execution-affecting columns (`enabled`, `runner_override_id`,
`prompt_override`, `memory_enabled`, `memory_write_policy`, `branch_base`,
`execution_policy_override`, `config`, `can_read_brain`, `can_write_brain`,
`cross_project_reach`, `context_repos`) changes while tasks are assigned to
the link.
[Direct task assignment](../system-analytics/direct-task-assignment.md)
defines eligibility, detach and invalidation behavior.
