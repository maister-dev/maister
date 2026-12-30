# Projects domain ERD

Tables for project registration and the immediate fanout. See
[`../system-analytics/projects.md`](../system-analytics/projects.md) for
process flows and [`../system-analytics/executors.md`](../system-analytics/executors.md)
and [`../system-analytics/flows.md`](../system-analytics/flows.md) for
each entity's behavior.

```mermaid
erDiagram
    PROJECTS ||--o{ FLOWS : "flows[] in maister.yaml"
    PROJECTS ||--o{ PROJECT_MCP_BINDINGS : "ref → MCP target (ADR-129)"
    PLATFORM_ACP_RUNNERS ||--o{ PROJECTS : "default_runner_id override"
    PLATFORM_ACP_RUNNERS ||--o{ PROJECT_FLOW_RUNNER_DEFAULTS : "attachment default"
    FLOWS ||--o{ PROJECT_FLOW_RUNNER_DEFAULTS : "runner binding"

    PROJECTS ||--o{ PROJECT_DEPENDENCY_DECLARATIONS : owns
    PROJECT_DEPENDENCY_DECLARATIONS ||--o{ PROJECT_DEPENDENCY_ATTEMPTS : "generation and attempt"
    USERS ||--o{ PROJECT_DEPENDENCY_ATTEMPTS : authorizes
    PROJECT_PACKAGE_ATTACHMENTS o|--o| PROJECT_DEPENDENCY_DECLARATIONS : "effective attachment"
    PROJECTS ||--o{ PRODUCT_TASK_MATERIAL_RECEIPTS : "handoff intent namespace"
    USERS ||--o{ PRODUCT_TASK_MATERIAL_RECEIPTS : "request actor"
    TASKS ||--o{ PRODUCT_TASK_MATERIAL_RECEIPTS : "destination receipt"
    TASKS ||--o{ PRODUCT_TASK_MATERIALS : "retained attachments"
    RUNS o|--o{ PRODUCT_TASK_MATERIALS : "original conversation"
    PRODUCT_ARTIFACT_REVISIONS o|--o{ PRODUCT_TASK_MATERIALS : "exact revision"

    USERS {
        text id PK
        text workspace_mode "engineering or product"
    }

    PRODUCT_TASK_MATERIALS {
        text id PK
        text task_id FK
        text run_id FK
        text revision_id FK
        text kind
        text fingerprint
        jsonb discussion
        timestamptz created_at
    }

    PRODUCT_TASK_MATERIAL_RECEIPTS {
        text id PK
        text actor_id FK
        text project_id FK
        text intent_key
        text request_digest
        text task_id FK
        jsonb material_ids
    }

    PROJECT_DEPENDENCY_DECLARATIONS {
        text id PK
        text project_id FK
        text kind
        text logical_id
        integer generation
        jsonb desired
        text effective_attachment_id FK
        text effective_revision
        integer effective_generation
    }

    PROJECT_DEPENDENCY_ATTEMPTS {
        text id PK
        text declaration_id FK
        integer generation
        integer attempt_no
        text actor_user_id FK
        text retry_of_attempt_id FK
        text status
        text claim_token
        timestamp lease_expires_at
        jsonb checkpoint
    }

    PROJECT_DEPENDENCY_SETUP_RECEIPTS {
        text material_key PK
        text physical_key UK
        text script_digest
        text content_witness
        text status
        text claim_token
        text owner_host
        integer owner_pid
    }

    PROJECTS {
        text id PK
        text slug UK "kebab-case derived from name"
        text name
        text repo_path UK "resolved on-disk dir"
        text repo_url "nullable origin URL (ADR-025)"
        text provider "nullable: github|gitlab|gitea|gitverse|generic"
        text main_branch "current column; product default_branch"
        text branch_prefix "default 'maister/'"
        text maister_yaml_path "nullable manifest locator; content status is independent of path"
        text default_runner_id "platform runner override"
        text promotion_mode "project-default promotion mode (local_merge|pull_request); override-chain source (§3.4)"
        jsonb delivery_policy_default "ADR-085 Designed: strategy/push/trigger/targetBranch"
        jsonb execution_policy_default "migration 0055: default execution policy {preset,overrides}, nullable"
        jsonb task_queue_settings "ADR-121 (0087) / ADR-255 (0560): {edgeDrain?,maxInFlightAuto?,allowAgentAutoLaunch?}, nullable (NULL = env defaults, allowAgentAutoLaunch defaults false)"
        jsonb auto_promotion "ADR-126 (0089): lane config {enabled,lanes[]}, nullable (NULL = defaults+master OFF)"
        text public_branch_template "NOT NULL default feature/{task_key}-{slug} (ADR-181, 0179): publish-name template"
        timestamp created_at
        timestamp archived_at "soft archive"
    }

    FLOWS {
        text id PK
        text project_id FK
        text flow_ref_id "id from maister.yaml flows[]"
        text source "git URL"
        text version "tag (lock semantics)"
        text revision "git SHA; mutable current pointer"
        text installed_path "current pointer; runs use flow_revision"
        jsonb manifest "parsed flow.yaml"
        integer schema_version
        text version_binding "ADR-069 Designed: pinned|latest (DEFAULT latest)"
        timestamp created_at
    }

    PLATFORM_ACP_RUNNERS {
        text id PK
        text adapter "claude|codex|gemini|opencode|mimo|agy"
        text capability_agent "claude|codex|gemini|opencode|mimo|agy"
        text model
        jsonb provider
        text permission_policy
        text readiness_status
        boolean enabled
    }

    PLATFORM_MCP_SERVERS {
        text id PK
        text description "ADR-179: nullable operator note"
        text transport "stdio|sse|http"
        text command "nullable; stdio only"
        jsonb args "DEFAULT []"
        jsonb env "ADR-179: Record name to literal or env:NAME; DEFAULT {}"
        text url "nullable; sse|http only"
        jsonb headers "ADR-179: Record header to literal or env:NAME; DEFAULT {}"
        text bearer_token_env "ADR-179: nullable env:NAME; sse|http only"
        jsonb supported_agents "DEFAULT [claude,codex,gemini,opencode,mimo,agy]"
        text trust_status "untrusted|trusted|trusted_by_policy (DEFAULT untrusted)"
        text readiness_status "Unknown|Ready|NotReady (DEFAULT Unknown)"
        jsonb readiness_reasons "DEFAULT []"
        text last_probe_status "ADR-132 Designed: nullable Ok|Failed"
        timestamp last_probe_at "ADR-132 Designed: nullable"
        text last_probe_reason "ADR-132 Designed: nullable"
        boolean enabled "DEFAULT true"
        timestamp created_at
        timestamp updated_at
    }

    PROJECT_FLOW_RUNNER_DEFAULTS {
        text id PK
        text project_id FK
        text flow_id FK
        text runner_id FK "nullable = inherit"
        timestamp created_at
        timestamp updated_at
    }

    PROJECT_MCP_BINDINGS {
        text id PK
        text project_id FK "cascade"
        text ref_id "capability ref bound, e.g. github"
        text target_kind "platform|project|package (CHECK)"
        text target_id "platform_mcp_servers.id | capability_records.id"
        boolean enabled "DEFAULT true; false = explicit opt-out"
        jsonb config_overlay "DEFAULT {}; ADR-179: replaces VALUES for declared keys"
        text recommended_hint "nullable; studio hint mirror"
        text created_by "nullable; audit user id"
        timestamp created_at
        timestamp updated_at
    }
```

> **Note (ADR-255, migration `0563` — Implemented):** `projects` gains sparse
> nullable `delivery_policy_restrictions jsonb` (checked by
> `projects_delivery_policy_restrictions_check`) to separate mandatory
> project-wide delivery limits (`allowedStrategies`, `allowAutoPush`,
> `allowAutoTrigger`, `allowedTargetBranches`,
> `requirePullRequestForProtectedTargets`) from `delivery_policy_default`.
> Migration `0566_assignment_authority_fences` requires the compatible
> `maister.direct_task_assignment_writer = 'v1'` for inserts specifying restrictions
> or `task_queue_settings.allowAgentAutoLaunch`, and for updates changing either.
> Migration `0567_assignment_recovery_guards` also requires this writer to change
> `delivery_policy_default` while restrictions exist.
>
> **Note (ADR-064):** `FLOW_GRAPH_LAYOUTS` was dropped in migration `0030`.
> Authored flow-graph node positions now live in the `flow.yaml` `presentation`
> section, not a DB table.

Package management **(Implemented, ADR-088)** groups several flows + a capability
bundle under one platform-installed package attached per project; member
`flows` / `capability_imports` rows join the group via nullable
`package_install_id` FKs:

```mermaid
erDiagram
    PACKAGE_SOURCES ||--o{ PACKAGE_INSTALLS : "discovered + installed from"
    PACKAGE_INSTALLS ||--o{ PROJECT_PACKAGE_ATTACHMENTS : "attached per project"
    PROJECTS ||--o{ PROJECT_PACKAGE_ATTACHMENTS : "enablement"
    PACKAGE_INSTALLS ||--o{ FLOWS : "package_install_id (nullable FK)"
    PACKAGE_INSTALLS ||--o{ CAPABILITY_IMPORTS : "package_install_id (nullable FK)"
    PACKAGE_INSTALLS ||--o{ LOCAL_PACKAGES : "source_install_id + last_cut_install_id (nullable)"
    LOCAL_PACKAGES ||--o{ PACKAGE_INSTALLS : "source_local_package_id (nullable; cut provenance)"
    USERS ||--o{ LOCAL_PACKAGES : "created_by / locked_by_user_id"

    PACKAGE_SOURCES {
        text id PK
        text url UK "git URL, or abs host path for kind local"
        text kind "git or local; NOT NULL DEFAULT git (ADR-132, 0097)"
        text base_branch "nullable; publish PR base, git sources only (ADR-132, 0097)"
        boolean enabled "DEFAULT true"
        text note "nullable"
        jsonb discovered "cached: [{name, tags[]}] DEFAULT []"
        timestamp last_checked_at "nullable"
        timestamp created_at
        timestamp updated_at
    }

    PACKAGE_INSTALLS {
        text id PK
        text source_url "git URL or file:// local dir"
        text name "package name from maister-package.yaml"
        text version_label "raw tag aif/v2.0.0 or local-digest12"
        text resolved_revision "tag SHA or content digest"
        jsonb manifest "parsed maister-package.yaml + inventory"
        text manifest_digest
        text installed_path
        text package_status "Installing|Installed|Failed|Removed"
        text trust_status "untrusted|trusted|trusted_by_policy"
        text source_local_package_id FK "nullable; cut provenance (SET NULL, ADR-107)"
        text source_commit_sha "nullable; working-dir HEAD at cut (ADR-107)"
        timestamp created_at
        timestamp updated_at
    }

    PROJECT_PACKAGE_ATTACHMENTS {
        text id PK
        text project_id FK "cascade"
        text package_install_id FK "restrict"
        text package_name "denormalized for uniqueness"
        timestamp attached_at
    }

    LOCAL_PACKAGES {
        text id PK
        text name
        text slug UK "kebab; working-dir name"
        text working_dir "abs path under localPackagesRoot(); server-only"
        text status "active|archived (DEFAULT active)"
        text source_install_id FK "nullable; fork lineage (SET NULL); advanced by sync (ADR-132)"
        text source_repo_url "nullable; fork git source (ADR-113 publish preselect)"
        text source_ref "nullable; base commit/tag forked from; advanced by sync"
        text branch_name "nullable; fork branch in working_dir"
        text last_cut_install_id FK "nullable; latest cut revision (SET NULL)"
        text last_pushed_branch "nullable; PR-to-source publish branch (ADR-113)"
        text last_pr_url "nullable; opened PR URL (ADR-113)"
        jsonb sync_state "nullable; durable upstream-sync intent (ADR-132, 0097)"
        text locked_by_user_id FK "nullable; current editor (SET NULL)"
        text locked_by_session "nullable; session holding the lock"
        timestamp lock_expires_at "nullable; lock TTL (mirrors runs.keepalive_until)"
        text created_by FK "nullable; author (SET NULL)"
        timestamp created_at
        timestamp updated_at
    }
```

Editable **local packages** **(Implemented, ADR-096 — Phase C)** add a platform-scoped,
git-backed working directory you author/fork artifacts in and **cut versions** from
(the cut exports the dir cleanly and calls the same installer →
a `local-<digest>` `package_installs` revision, which a project `member` then
attaches). `working_dir` is server-only; the `locked_*`/`lock_expires_at` columns
mirror `runs.keepalive_until` for a session-scoped edit lock; `source_*` +
`branch_name` capture fork lineage — the base for the ADR-113 PR-to-source
publish and the ADR-132 divergence/sync (an upstream sync advances
`source_install_id`/`source_ref` and drives the `sync_state` jsonb:
`{targetInstallId, targetRef, conflictedFiles, startedAt}`, NULL = no sync in
flight). **(Canonical Create Flow, migration `0115`)** `creation_state` is a
private nullable hash-only state for an in-flight first-Flow or additional-Flow
write; its paired ignored filesystem journal holds the private recovery input
and any backup bytes. It has no client projection, blocks competing package
mutations, and enables deterministic crash recovery across the DB, working
tree, and initial git commit.

### Personal librarian references (Designed — ADR-185, ADR-190)

Two librarian references reach this domain: the platform setting naming the
runner every librarian turn uses (migration `0184`), and project-scoped personal
memory (migration `0190`). The librarian tables are drawn in
[`librarian-domain.md`](librarian-domain.md); only the edges appear here.

```mermaid
erDiagram
    PLATFORM_ACP_RUNNERS |o--o| PLATFORM_RUNTIME_SETTINGS : "librarian_runner_id (Designed, SET NULL)"
    PROJECTS |o--o{ LIBRARIAN_MEMORY_ITEMS : "scope project (Designed, cascade)"

    PLATFORM_RUNTIME_SETTINGS {
        boolean librarian_enabled "Designed 0184: NOT NULL DEFAULT false"
        text librarian_runner_id FK "Designed 0184: NULL -> platform_acp_runners SET NULL"
        integer workspace_integrity_max_size_mib "nullable override, 0360"
        integer workspace_integrity_max_duration_seconds "nullable override, 0360"
        integer workspace_integrity_max_entries "nullable override, 0360"
    }
```

Deleting the runner clears `librarian_runner_id`; the librarian then has no
ready runner and admission refuses. Deleting a project removes the
project-scoped memory items its members kept about it.

## Constraints

- `projects.slug` UNIQUE — kebab-case slug derivation collisions
  rejected at register time.
- `projects.repo_path` UNIQUE — one repo, one project. Archived
  projects' `repo_path` stays reserved.
- `flows_project_ref_uq` on `(project_id, flow_ref_id)` — same shape
  as project Flow ids.
- `project_flow_runner_defaults_project_flow_uq` on `(project_id, flow_id)` —
  one project Flow runner binding per attachment.
- **(Implemented, ADR-088)** `package_installs` UNIQUE on
  `(source_url, name, resolved_revision)` — installed package revisions are
  immutable and content-addressed.
- **(Implemented, ADR-088)** `project_package_attachments` UNIQUE on
  `(project_id, package_name)` — at most one attached version of a package per
  project.
- **(Implemented, ADR-129)** `project_mcp_bindings` UNIQUE on `(project_id, ref_id)`
  — exactly one binding per ref per project; `target_kind` carries a CHECK
  (`platform|project|package`); `project_id` FK CASCADE.
- **(Implemented, ADR-096)** `local_packages.slug` UNIQUE — platform-scoped
  working-package identity; the working-dir name derives from it. `working_dir`
  is never exposed to the client; `source_install_id` / `last_cut_install_id`
  FKs are `SET NULL` on install delete (lineage is advisory, not load-bearing —
  ADR-132 divergence/sync degrade to a typed `CONFIG` when it is gone).
- **(Implemented, migration `0058`)** `local_packages_default_per_project` — a
  **partial-unique** index on `(project_id) WHERE is_default` enforcing at most
  one default "virtual" local package per project. `project_id` (FK `projects`,
  CASCADE) is **nullable**: NULL for named, platform-scoped local packages; set
  only on the per-project default that element-level forks land in.

## Notes

- `projects.repo_url` and `projects.provider` are nullable metadata
  captured at register time ([ADR-025](../decisions.md#adr-025-project-repo-onboarding--url-clone-or-local-path-host-credential-auth-configurable-roots)):
  the clone source / existing `origin`, and the auto-detected host tag.
  `repo_path` is the resolved on-disk dir, not read from `maister.yaml`.
- `projects.maister_yaml_path` **(Implemented, ADR-093/194, migration `0054`)**
  is a nullable manifest locator. Registration without a manifest leaves it
  `NULL` and the repo untouched; semantic status comes from committed content
  comparison, independently of the locator. No backfill changes existing paths. See
  [`../system-analytics/projects.md`](../system-analytics/projects.md).
- `projects.default_runner_id` references a platform runner override; null means
  inherit the platform default.
- `projects.delivery_policy_default` **(Designed, ADR-085, migration `0047`)**
  stores the project default `DeliveryPolicy`. Null rows map from the legacy
  `promotion_mode` value, and project settings writes use one aggregate PATCH so
  partial settings updates cannot apply after another sub-section fails.
- `projects.execution_policy_default` **(Implemented, migration `0055`)** stores
  the project default execution-control policy (`{preset, overrides?}`). Null
  resolves through launch override → task → project → `supervised`; the resolved
  policy is snapshotted on `runs.execution_policy` at launch.
- `flows.manifest` stores the **parsed** graph-only `flow.yaml` — typed nodes,
  portable runner profiles, etc. Source of truth for the runtime step
  loader; the on-disk `flow.yaml` is only read on install / refresh.
- `flows.version_binding` **(Designed — ADR-069)**: `pinned` resolves `flows.enabled_revision_id`; `latest` picks the newest published `flow_revisions` row for the `flow_ref_id`, never a draft.
- Project Flow runner defaults live in `project_flow_runner_defaults`.
- The planned package-revision lifecycle (ADR-021) splits immutable Flow
  package revisions from project Flow
  enablement. Until that lands, `flows` is still the mutable current pointer;
  run safety comes from `runs.flow_revision`.
- `flow_revisions.exec_trust` **(Designed)**: second independent trust axis. `untrusted | trusted`. Gates `runRevisionSetup` (setup.sh) and MCP stdio command spawn. Default `untrusted`; requires an explicit operator flip. Drawn in the narrative; `FLOW_REVISIONS` is not included in this partial ERD.
- `platform_mcp_servers` **(Implemented — ADR-070)**: platform-admin-managed MCP server catalog. No FK to other tables in this diagram. Mirrors `platform_acp_runners` in admin CRUD surface. **(ADR-129 Implemented)** `trust_status` becomes load-bearing at materialization (untrusted ⇒ visible-but-withheld); `last_probe_status`/`last_probe_at`/`last_probe_reason` cache the admin global health probe (never a secret value). **(ADR-179 Implemented, migration `0172`)** `env`/`headers` are `Record<name, value>` maps whose values are whole-value `literal | env:NAME`, plus `bearer_token_env` (`env:NAME`, sse/http only, composed into `Authorization: Bearer` on the host and appended LAST) and a free-text `description`; they replaced the two pre-ADR-179 name-list columns. A LITERAL is the operator's declaration that the value is not a secret; the value behind a REFERENCE is never stored and is resolved only on the execution host. `readiness_status`/`readiness_reasons` are recomputed on every write from host env-ref presence (`POST /diagnostics/env-refs`) crossed with adapter availability.
- `project_mcp_bindings` **(Implemented, ADR-129)**: the explicit binding of a capability `ref_id` to a concrete MCP target within one project. FK `project_id` → `projects` (CASCADE). UNIQUE `(project_id, ref_id)` — one binding per ref per project. An enabled binding's target WINS over `project > platform > flow-package` precedence; a disabled binding makes the ref unresolvable (explicit opt-out); an absent binding leaves resolution unchanged (grandfather). **(ADR-179)** `config_overlay` replaces the VALUE for a key the target declares and PRESERVES the key — the key is the server's contract; slots are the keys of the target's `env`/`headers` maps, overlay values use the same `literal | env:NAME` grammar, and `bearerTokenEnv` is overridable for an http/sse target. Migration `0172` leaves stored overlay rows untouched. See [`../system-analytics/mcp-management.md`](../system-analytics/mcp-management.md).
- ADR-084/ADR-239 DB audit: runner adapter/capability-agent columns are SQL `text`
  without CHECK/enum constraints, so adding `gemini`, `opencode`, `mimo`, and `agy` is a
  TypeScript/schema contract change, not a SQL DDL migration for runner rows.
  Migrations `0044_mcp_supported_agents_all_adapters.sql`,
  `0045_mcp_supported_agents_mimo.sql`, and
  `0484_mcp_supported_agents_agy.sql` change the MCP `supported_agents`
  default for new rows to all six adapter families; `0045` and `0484` only
  backfill rows that exactly matched the previous all-adapter default (`0484`
  also widens exact-default `capability_records` rows across `platform` MCPs,
  `flow-package` `skill`/`mcp`/`restriction`/`agent_definition` rows, and
  `project` authored rows while leaving custom subsets, non-authored project
  rows, and `project_mcp_bindings` untouched).

- **(Implemented, ADR-088)** `flows.package_install_id` and
  `capability_imports.package_install_id` are nullable FKs (`ON DELETE SET
NULL` is NOT used — group removal happens through the detach transaction;
  the FK exists for grouping/joins). Standalone flows keep the column null.

## Linked artifacts

- Process flows: [`../system-analytics/projects.md`](../system-analytics/projects.md),
  [`../system-analytics/packages.md`](../system-analytics/packages.md) (Implemented, ADR-088).
- Config: [`../configuration.md`](../configuration.md) §`maister.yaml v2`.
- Source: `web/lib/db/schema.ts`.

## Explicit configuration commit entities (Implemented — ADR-194)

Main migrations 0194–0198 own these entities and guards; the Drizzle schema,
journal/snapshots and generated consolidated DBML describe the applied model.

```mermaid
erDiagram
    PROJECTS ||--o{ PROJECT_CONFIG_PERSIST_OPERATIONS : owns
    USERS ||--o{ PROJECT_CONFIG_PERSIST_OPERATIONS : reviews
    PROJECT_CONFIG_PERSIST_OPERATIONS ||--o{ PROJECT_CONFIG_PUSH_INTENTS : publishes
    PROJECT_CONFIG_PERSIST_OPERATIONS {
        text id PK
        text project_id FK
        text actor_user_id FK
        text repository_key
        text state
        jsonb snapshot
        text snapshot_digest
        timestamp expires_at
        timestamp accepted_at
        text owner_token
        integer owner_process_id
        text prepared_sha
        text committed_sha
        timestamp completed_at
        text error_reason
        text cleanup_state
        timestamp cleanup_checked_at
        text cleanup_reason
        boolean used_default_author
        timestamp created_at
        timestamp updated_at
    }
    PROJECT_CONFIG_PUSH_INTENTS {
        text id PK
        text operation_id FK
        text project_id FK
        text actor_user_id FK
        text state
        jsonb snapshot
        text snapshot_digest
        timestamp expires_at
        timestamp accepted_at
        text owner_token
        integer owner_process_id
        integer process_group
        timestamp completed_at
        text error_reason
        text cleanup_state
        timestamp cleanup_checked_at
        text cleanup_reason
        timestamp created_at
        timestamp updated_at
    }
```

`projects.config_export_revision` is a monotonic nonnegative bigint, default 0,
not persistence provenance. All new evidence FKs restrict deletion. Active-state
partial uniqueness, immutable snapshot guards and lifecycle CHECKs are specified
in the [schema narrative](../database-schema.md#project-configuration-persistence-implemented--adr-194).
The [domain contract](../system-analytics/project-config-persistence.md) owns the
state machine and crash-window outcomes. Existing source/locator data is preserved.

As of migration 0369 each desired package pin owns its export revision. Its
insert, removal or coordinate edit participates in the current publication
fence. Installation status, retries and effective-attachment switches can
progress while a user reviews the same YAML. The [Git persistence contract](../system-analytics/project-config-persistence.md#lock-and-recovery-contract-implemented)
defines the review and confirmation behavior.

## Flow wait and delivery ownership (Designed)

The project stores approved publication and CI-source policy with a
revision. The platform settings row stores a revisioned live stop. Launch
snapshots pin authority and at-decision reads can only narrow it. An empty
or malformed policy is off.

See the [storage contract](../database-schema.md#flow-waits-publication-and-autonomous-decisions-designed).

## Durable project dependency requests (Implemented)

Migrations 0369–0371 introduce project-owned declaration heads and generation-bound processing attempts. A unique project/kind/ref key preserves separate Flow and capability namespaces. Project-scoped serialization also enforces the package-versus-standalone collision rule. An attempt can be claimed only once at a time. Due and expired leases are indexed. Current generation and claim predicates fence project effects. A same-project foreign key prevents interpreting another project's attachment as the effective installation.

Backfill existing package attachments from their effective name, source, version and source subpath inside the migration transaction. Preserve export revision, optional path, actual revision and historical Run links. Leave historical attempt and actor absent. Stop previous writers before the cutover and drain accepted Git operations. Failed validation aborts the migration with affected IDs. A second migration run creates no work. See [dependency installation](../system-analytics/project-dependency-installation.md).

Migration 0374 records pending Flow links in `project_flow_link_publications`. A project mutation commits its operation ID, workspace root and affected Flow references with the native enablement or removal. The primary key covers the operation and Flow reference. The due-time index lets the dependency worker reclaim pending filesystem work after a process exits. The project foreign key cascades on project deletion. Attachment deletion retains the pending removal until the worker reconciles the current Flow row and acknowledges the link. An occupied unmanaged entry or unavailable filesystem leaves a reason and a later retry time. Committed installation attempts retain their application checkpoint while link publication is pending.

The source guard rejects embedded HTTPS user information, SSH passwords, query strings, fragments and unsupported remote schemes. Upgrade diagnostics identify only the project, declaration and attachment. For a pre-0369 database repair the indicated installed source and retry the transaction. For already applied 0369 or 0370, correct the indicated declaration and native coordinates before retrying. The corrected 0370 preflight accepts bracketed IPv6 addresses with an embedded IPv4 suffix. Boot and migration checks also recognize the original 0370 checksum at its exact journal position. Migration 0371 validates the same textual formats as registration and package edits. Network URLs accept ports 0 through 65535. Use percent encoding for URL path spaces. Absolute filesystem paths can contain literal spaces. If an immutable attempt already contains unsafe coordinates, restore the matching pre-cutover backup and repair its source before upgrade.

Migration 0372 reconciles import selection against the [effective capability rows](capabilities-domain.md). Migration 0373 adds a unique physical setup key and separate script and content evidence. Before cutover, drain workers and setup processes that use the previous receipt format. Keep the database and cached revision directories together. The new writer can match an old receipt to a canonical target, kind and revision using the original script bytes. A changed or missing original script can leave a receipt unidentifiable. Restore the original cached inputs from a verified backup to reconcile an affected historical target before authorizing another dispatch. Preserve the receipt and its recorded outcome throughout recovery. A verified new cache publication with independent revision evidence can proceed while the historical target awaits repair.

## Product workspace (Implemented)

Account mode and the unique task material receipt are defined in the [schema contract](../database-schema.md#product-workspace-persistence-implemented).

## Multi-project Spaces (Implemented — ADR-229, ADR-230)

Migrations `0420` and `0425` allow one native project (`1 repo = 1 project`) to enroll in `0..N` Spaces via `space_projects` and declare enrolled release targets via `space_release_targets` (`ON DELETE CASCADE` on project deletion). See [`spaces-domain.md`](spaces-domain.md).

### Personal-token Human answer audit correlation (Designed)

See the [R1 migration contract](../database-schema.md#structured-ask-and-personal-answer-persistence-designed).

## Shared Knowledge workspace (Implemented)

Each project carries a nullable knowledge-language choice and prospective lesson-suggestion generation. The installation default and current built-in or override revision pointers belong to the platform runtime singleton.

| Table | Durable key and role |
| --- | --- |
| `memory_authoring_revisions` | `id` addresses an immutable application-built or override Markdown revision and digest. An override references its built-in base. |
| `memory_authoring_decisions` | `installation_revision` records activation, publication or restoration and references the chosen guide revision. |

The `maister_retain_task_lesson_generation` trigger snapshots an eligible task Run's activation generation on its first terminal domain event. The scheduling behavior is in the [event contract](../system-analytics/domain-events.md#shared-knowledge-workspace-implemented).

[Workspace contract](../system-analytics/shared-knowledge-workspace.md).
