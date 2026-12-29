# Platform agents domain

## Purpose

Platform agents (Implemented — ADR-089/090) are first-class `.md`-defined actors — a
triager, reviewers, monitors, coders — shipped as `maister-agents/<stem>.md`
files INSIDE flow packages (same trust contour, versioning, and Studio authoring
path), projected into a platform catalog, attached to projects, executed on the
existing `runs` substrate, and triggered from five sources (manual, cron, domain
event, webhook, flow binding). Boundary: this domain owns the agent catalog
(`agents`, `agent_project_links`), trigger bindings (`agent_schedules`), the
agent-run launch path (per-project effective-definition resolution, workspace
axis, runner chain, read-only enforcement, quarantine), the per-agent runner
policy, agent tokens, and the triage verdict surface on tasks. It does NOT own
the run state machine ([runs.md](runs.md)), the execution-policy axis model
([execution-policy.md](execution-policy.md)), the budget terminal path
([execution-policy.md](execution-policy.md) + ADR-101/102), the outbox mechanics
([domain-events.md](domain-events.md)), the social substrate it writes through
([social-board.md](social-board.md)), the clock ([scheduler.md](scheduler.md)),
or capability enforcement (materialize-only per ADR-041/043 —
[flow-settings.md](flow-settings.md)).

**Status convention.** ADR-106 re-keyed agent identity from per-flow to
**per-package** and added optional same-package flow enrichment, a per-agent
runner policy, branch base, and trigger-toggle coupling. Those pieces are tagged
**(Implemented — ADR-106)** below. At HEAD the runtime IS the **per-package**
model (id `<packageName>:<stem>`, registration scanning
`package_installs.installed_path/maister-agents/`). The unchanged mechanics
(workspace axis, dirty-watchdog, agent tokens, triage loop, cron/event dispatch)
stay **(Implemented)**.

**Platform agents vs Claude subagents — two kinds.** A package's `.md` agents
split into package-root `maister-agents/<stem>.md` (**platform-agent**
definitions — strict frontmatter, rich view + structural editor, catalogued) and
`capability/**/agents/*.md` (**Claude subagents** — lenient + open frontmatter,
materialized into the run's `.claude/agents/` at launch, NOT catalogued). The
subagent schema types the known Claude-Code fields
(`name`/`description`/`tools`/`model`/`color`) AND preserves unknown/custom keys as
passthrough (contrast the strict platform-agent schema, where unknown → `CONFIG`);
the New-Subagent template uses `model: inherit` with `tools` omitted.

**Canonical platform-agent directory (Implemented — ADR-105).** The
registry/effective-definition/lifecycle read paths converged onto package-root
`maister-agents/<stem>.md` — the same directory the Studio viewer/BOM/attach read.
Root `agents/` is no longer a platform-agent location (existing `agents/`-shipping
packages break — owner-accepted). Subagents keep `capability/<id>/agents/` and are
a distinct first-class authored `subagent` kind (path-distinguishable by depth;
LENIENT schema — `lib/agents/subagent-definition.ts`).

**Package identity & gating (Implemented — ADR-106).** The catalog row's provenance
is `package_name` (= `package_installs.name`), the id is `<packageName>:<stem>`,
and the EFFECTIVE definition for a launch in project P resolves through P's
ATTACHED install of that package → `package_installs.installed_path/maister-agents/<stem>.md`.
The launch gate is the three-term allow-list **attached + trusted + enabled**
(below). This closes the F4 split: before ADR-106 a package-root agent was registered
per-flow against `flow_revisions.installed_path` (a per-flow cache subdir that did
not contain the package-root `maister-agents/`).

**Cross-project reach + sibling context (Implemented — ADR-156/157).** Two additive
axes on the SAME attachment row, both deny-by-default and neither needing a new
table: `cross_project_reach` lets an agent's per-launch token act inside a
SIBLING project through the ext facade, bounded by the
`CROSS_PROJECT_AGENT_SCOPES` allow-list and the `runs.agent_chain_depth` budget;
`context_repos` mounts sibling repos read-only under the run dir so the session
can read them. The scope subset and the token-authority rules live in
[identity-access.md](identity-access.md); the flow-node half of the mounts lives
in [flow-settings.md](flow-settings.md) + [workspaces.md](workspaces.md) (R7 —
not restated here).

Operational agent semantics are **Implemented** in the [operational lifecycle](operational-agent-lifecycle.md),
[result contract](operational-agent-results.md) and [definition contract](operational-agents.md).
They preserve this domain's existing code-delivery behavior.

**Effective project-attachment profile and capability controls (Implemented — ADR-255 P6, migration `0562`).**
`resolveEffectiveProjectAgentProfile` (`web/lib/agents/project-instance-profile.ts`) provides one typed preview/save/preflight/accept projection separating `linkRevision` from `schedulesRevision` (v1 profile reads keep `schedulesRevision`) and hashing execution-relevant settings, `selected_skill_pins`, `tool_authority_override`, and `native_subagent_policy` into `taskAgentAttachmentDigest`. Sparse skill selection resolves against trusted catalog-enabled `project_ready_capability_imports`, surfaces upgrade drift without silent substitution, and prevents foreign `agents/` or `hooks/` assets from entering materialized homes. Strict tool/MCP allowlists and `native_subagent_policy = 'forbidden'` propagate into `SessionEnforcementProfile` across session creation and resume only when fresh host/adapter smoke evidence is verified; the fail-closed refusal gate and `guardrail-hooks` enforcement seam are **Implemented**, while the live `adapter-smoke` producer for `nativeSubagentProhibition` is **Designed** (so `forbidden` fails closed until that producer ships). See [direct-agent-config-delivery.md](direct-agent-config-delivery.md).

## Domain entities

- **`agent_turns`** — accepted immutable agent input, its ordinal and exact
  assignment/session/command binding. The shared prompt owner applies retained
  output and acknowledges a turn with the existing finalization or park
  transition. Initial, message, rework, completed-turn resume and checkpointed
  permission, hook and budget pause paths use this boundary; global continuation-worker activation is
  held until the S2 gate. See the owning
  [prompt lifecycle contract](execution-prompt-lifecycle.md#agent-checkpoint-permission-handoff-implemented)
  for source proofs, checkpoint handoffs and failure handling.
  A `steer` row (`variant = 'steer'`, `parent_turn_id` = the dispatched parent)
  is a message injected into the running turn (Implemented — ADR-182): it owns
  no prompt, is invisible to every owned-turn reader (`OWNED_TURN_VARIANTS`),
  and a host refusal supersedes it with an ordinary successor message — itself
  `superseded` when the run closed meanwhile (`CLOSES_MESSAGE_TURNS`). A
  steer-mode message to a `NeedsInputIdle` run finds no running turn and is
  queued
  ([steering contract](execution-prompt-lifecycle.md#steering-a-running-turn-implemented--adr-182)).
  A message turn whose prompt the execution host parked under outbox pressure
  (the rejection names `session_checkpointed` with `cause: "outbox_pressure"`)
  is superseded the same way — its successor keeps the parent's variant and
  text, keyed `message:requeue:<turnId>` — and the run parks through the agent
  park; a parked `initial`/`resume` generation is closed `applied` with no
  successor and repeated by the resume generation (Implemented — ADR-183).
- **`agents`** (Implemented) — catalog projection over
  `maister-agents/<stem>.md` inside the providing package's NEWEST Installed
  revision: `{ id (PK, package-qualified <packageName>:<stem>), package_name
  (NOT NULL — was flow_ref_id), version_label, origin (git|authored), name,
  description, runner_id?, workspace (none|repo_read|worktree), workspace_ref?,
  mode (session|subagent), triggers jsonb, capability_profile jsonb?, risk_tier
  (read_only|standard|destructive), recommended jsonb? (extended with
  executionPolicy; **ADR-151 — Implemented** adds `mention?: boolean`, which
  prefills a `trigger_type='mention'` binding row in the attach/edit modal —
  a recommendation only, never an implicit grant),
  flow_ref? (NEW — same-package flow id), branch_base? (NEW),
  source_path (server-only), enabled, quarantined_at?, quarantine_reason? }`.
  Admin DTOs expose only logical `definitionPath = maister-agents/<stem>.md`;
  invalid-resync DTOs expose `artifactPath`, never an absolute host path. Index
  `agents_package_name_idx` (was `agents_flow_ref_idx`). The package file is the
  source of truth; registration after install finalize (and `resync`) re-syncs
  every column (SET/CLEAR symmetric); rows whose providing package vanished are
  disabled, never deleted. A missing `maister-agents/` directory is a normal
  empty package, but any other directory-enumeration failure stops the resync
  with `CONFIG` before the missing-row calculation, preserving the current
  catalog projection. See [db/agents-domain.md](../db/agents-domain.md).
- **`agent_project_links`** (Implemented) — attachment +
  per-project INSTANCE overrides: `{ agent_id, project_id, enabled,
  runner_override_id?, branch_base? (NEW), execution_policy_override? jsonb (NEW),
  can_read_brain, can_write_brain (ADR-122 — Implemented)
  }`, `UNIQUE(agent_id, project_id)`. Attach requires the providing package
  attached+trusted in the project; the attach panel pre-fills from the
  definition's `recommended` block. The instance row overrides EVERY policy field
  (runner, branch base, autoApply, onBudgetBreach). The two per-link Brain toggles
  (`canReadBrain`/`canWriteBrain`, default false) are edited on the attach/edit
  modal and surface as a `brain:rw` chip on the attached row; they gate the agent
  token's `memory_recall`/`memory_clusters` and
  `memory_retain`/`memory_propose` access
  ([project-brain.md](project-brain.md)).
  **(Implemented — ADR-156)** `cross_project_reach boolean NOT NULL DEFAULT false`
  is a further per-link axis beside `can_read_brain` / `can_write_brain` /
  `memory_enabled`: on an ENABLED link in project B it admits an agent token
  minted for ANY project into B, within `CROSS_PROJECT_AGENT_SCOPES` (migration
  `0123`). The attachment IS the grant — the owner's per-project attach
  confirmation is the consent event, so no separate grant table exists.
  **(Implemented — ADR-157)** `context_repos jsonb` (nullable, migration `0124`)
  declares the read-only sibling repos a launch mounts. The ATTACHMENT is the
  config point; the definition's `recommended.context_repos` is PREFILL ONLY —
  package slugs are not portable across installations, so a definition can never
  bind a real project by itself (the same convention as the ADR-089
  `recommended` bindings).
- **`agent_schedules`** (Implemented; amended by ADR-240) — trigger bindings per (agent, project):
  `trigger_type='cron'` rows carry `cron_expr + timezone + next_fire_at +
  last_fired_at`; `trigger_type='event'` rows carry `event_match` JSONB with
  `kinds` (up to 32 values from `AGENT_TRIGGER_EVENT_KINDS`) and optional
  structured `filters` (`flowIds`, `actorTypes`, `causes`, `taskStatuses`,
  `runKinds`, migration `0485_agent_event_match_filters.sql`). Filters are
  normalized (deduplicated, sorted, empty axes omitted so filterless rows
  serialize identically as `{ kinds }`) and refused on `cron`/`mention` bindings
  with `CONFIG`. Package frontmatter `recommended` also supports optional
  `eventFilters` when `recommended.events` is non-empty (prefill only).
  Project event filters accept the Flow UUID or any [Flow reference](flow-packages.md#flow-references)
  that identifies this Flow uniquely. An ambiguous local name matches neither provider.
  Created/replaced only through the project-link `schedules` patch, seeded in
  the UI from `recommended`. (Implemented — ADR-106) An agent disable cascades
  `enabled=false` onto these rows.
  **(ADR-151 — Implemented)** a third value `trigger_type='mention'` carries NO
  cron and NO `event_match` columns and grants an agent summonability by
  `@<agentId>` in a task comment — at most ONE enabled mention row per
  `(agent, project)`. It needs no `agent_schedules` migration: `trigger_type`
  is plain `text` with a TS-only enum and no value CHECK, and both shape
  CHECKs are `<>`-guarded. The cron tick and the generic event matcher filter
  their own `trigger_type` explicitly, so neither observes a mention row.
  Behavior is owned by [`agent-mentions.md`](agent-mentions.md).

  **Project Automations extension (Implemented, ADR-139):** the existing project-agent PATCH
  remains the only binding editor and reconciles stable binding IDs under a
  schedules revision instead of deleting unchanged rows. It retains
  telemetry (`last_attempt_at`, fence, safe outcome/code/message, and
  `last_run_id`) for unchanged bindings. `runs.agent_schedule_id` identifies
  the producing binding. A stale full-replacement PATCH is `CONFLICT`; no
  Automations route mutates agent schedules.
- **Per-agent runner policy** (Implemented — ADR-106) — `recommended.executionPolicy:
  { autoApply?: 'off'|'permissions'|'full'; onBudgetBreach?:
  'escalate'|'terminate'|'terminate_restorable' }` SEEDS the defaults; the
  instance (`agent_project_links.execution_policy_override`) overrides. Resolved
  and snapshotted onto `runs.execution_policy` at spawn — a projection over the
  rich `ExecutionPolicy` axis model ([execution-policy.md](execution-policy.md)).
- **Agent runs** (Implemented) — `runs` rows with `run_kind='agent'`, nullable
  `agent_id`, `trigger_source (manual|cron|domain_event|webhook|flow)`,
  `trigger_event_id?` (source number), `agent_event_claim_id?` (project claim), `trigger_payload?` (≤ 32 KB). Budgeted by
  `MAISTER_MAX_CONCURRENT_AGENTS` (default 3), separate from the flow/scratch pool.
  (Implemented — ADR-106) A with-`flow_ref` launch produces a `run_kind='flow'` run
  carrying `runs.agent_id` (the persona + policy source) — NOT a `run_kind='agent'`
  run. An [assigned primary agent](direct-task-assignment.md#expectations)
  binds an immutable `runs.primary_attempt_number`, advances the task to
  `InFlight` and updates the `tasks.attempt_number` high-water mark. Auxiliary
  helpers, including triage agents, leave both task fields unchanged.
  **(Implemented — ADR-156/157)** two launch snapshots ride the run row:
  `agent_chain_depth integer NOT NULL DEFAULT 0` (the trigger-chain budget,
  migration `0123`) and `context_mounts jsonb` (the resolved
  `[{projectId, slug, repoPath, mountPath, committish}]` mount set, migration
  `0124`). Both are written at the run INSERT and READ — never re-derived — by
  the reach, terminal, and recovery paths.
- **Agent tokens** (Implemented) — `project_tokens` rows with `token_kind='agent'`
  and `agent_id`. Regular project agents receive the
  [`AGENT_TOKEN_SCOPES` grants](../../web/types/token-scopes.ts) with any
  [appointed stand scopes](../../web/lib/agents/tokens.ts) for that Run.
  Terminal transitions, including a crash, revoke the Run's tokens in
  the same transaction that settles its questions and releases its assignment.
  A replacement attempt receives its own credential. Repeated reconciliation
  of the crashed Run cannot retire the replacement's credential. Link detach,
  link disable and GC also revoke tokens. The actor is
  `{ type: 'agent', id: agent_id }`.
  **(Implemented — ADR-156)** `tasks:create` joins `AGENT_TOKEN_SCOPES` — a
  SAME-project privilege expansion as much as a cross-project one, since every
  agent in every project gains task creation the moment the grant lands
  ([identity-access.md](identity-access.md)). The token itself stays
  single-project by binding (`project_tokens.project_id`, name
  `agent-run:<runId>`); crossing is a per-request decision, never a second token.
- **Triage verdict surface** (Implemented) — `tasks.flow_id` nullable +
  verdict columns; the `unconfigured` launchability value; the
  `task.triage_requeued` emitter. See [tasks.md](tasks.md).

## State machine

Agent catalog lifecycle (`agents` row; the agent-run lifecycle is the standard run
FSM in [runs.md](runs.md) — no new run statuses).

```mermaid
stateDiagram-v2
    [*] --> Registered: .md parsed OK — row upserted
    Registered --> Disabled: enabled = false (admin toggle OR link disable)
    Disabled --> Registered: enabled = true
    Registered --> Quarantined: dirty-watchdog hit<br/>quarantined_at + reason set
    Quarantined --> Registered: explicit un-quarantine action
    Registered --> Disabled: providing package/file missing on resync
    note right of Disabled: (Implemented — ADR-106) a project-link disable<br/>also flips that project's agent_schedules.enabled=false<br/>and revokes live agent tokens
```

## Process flows

### (a) Registration / re-sync — per package (Implemented — ADR-106; supersedes the original per-flow scan)

Definitions ship inside flow packages; package-level registration runs at the end
of `installPackageRevision` AFTER the member flow installs, scanning the PACKAGE
ROOT `maister-agents/` dir and projecting one catalog row per file under
`<packageName>:<stem>`. Parsing never executes content; invalid files are
reported, never written.

```mermaid
flowchart TD
    I[package reaches packageStatus=Installed] --> S[scan package_installs.installed_path/maister-agents/*.md]
    S --> P{frontmatter valid?<br/>strict schema; flow ref in manifest.spec.flows}
    P -- no --> R[reported in the registration summary — row NOT written]
    P -- yes --> U[upsert agents row under packageName:stem<br/>package_name provenance + SET/CLEAR symmetric]
    RS[resync] --> N[newest Installed package_installs per name wins]
    N --> S
    RS --> D[rows whose providing package/file vanished → enabled=false]
```

### (b) Standalone launch (manual / cron / domain_event / webhook share this path) (Implemented; gating + policy snapshot Implemented — ADR-106)

The four standalone triggers converge on one launch service; only the entry and
trigger metadata differ. The launch gate is the **attached + trusted + enabled**
allow-list, resolved against the project's ATTACHED package install.

```mermaid
sequenceDiagram
    participant E as trigger entry
    participant L as launchAgentRun
    participant G as gate (allow-list)
    participant R as runner resolver
    participant S as supervisor
    E->>L: agent_id, project_id, task_id?, trigger meta
    L->>G: ATTACHED — project_package_attachments(projectId, packageName) exists
    L->>G: TRUSTED — package_installs.trust_status ∈ {trusted, trusted_by_policy}
    L->>G: ENABLED — agent_project_links.enabled AND agents.enabled AND quarantined_at IS NULL
    Note over G: any other state → PRECONDITION (allow-list, reject by default)
    L->>L: resolve EFFECTIVE definition — attached install's pinned revision →<br/>package_installs.installed_path/maister-agents/stem.md
    L->>L: guards on the effective parse — risk_tier != destructive, mode=session, trigger declared
    L->>L: resolve executionPolicy (instance → recommended → project/platform) + branch base
    L->>L: final workspace = launch override ?? effective definition workspace
    L->>R: launch override → link override → effective runner → project default → platform default<br/>with final workspace compatibility + readOnlyCapable evidence
    R-->>L: snapshot or EXECUTOR_UNAVAILABLE before side effects
    L->>L: workspace axis (none / repo_read[+workspace_ref] / worktree)
    L->>L: INSERT runs (kind=agent, trigger_*, execution_policy snapshot, branch base) + budget check
    L->>S: spawn — re-resolve effective, package skill materialization, profile MCPs (exec-trust gated),<br/>POST /sessions (readOnlySession, facade + token env)
```

For `workspace: none | repo_read`, runner compatibility is stricter than normal
runner readiness. The selected adapter must have descriptor `readOnlyCapable`
support and ok read-only-session smoke evidence from supervisor diagnostics (or
an explicit not-required classification). The check runs before any worktree,
detached checkout, `runs` row, or agent token is created. `permission_policy:
dangerously_skip_permissions` remains refused for read-only workspaces, and
`mode: subagent` remains claude-only.

Standalone package-agent launches materialize package skills from the same
attached, trusted, pinned package install that supplied the effective
`maister-agents/<stem>.md` definition. Skill roots are discovered through the
package manifest's capability member roots
(`manifest.spec.capabilities[*].path/skills`), not through a flat package-root
`skills/` directory and not through the newest catalog projection. For Claude,
the same capability member roots also materialize `agents/` into
`.claude/agents/`; non-Claude adapters omit subagents because their descriptor
surface does not support them.

ADR-133 ownership hardening (Implemented) replaces the singleton package-skills
manifest with a cwd ownership index plus per-run records under
`.maister/agent-materialization/`. Records transition
`preparing -> active -> releasing` under a per-cwd SQLite transaction mutex.
The mutex is held for the complete ownership mutation and released by the OS if
its process exits, so there is no stale pathname takeover or late observer that
can remove a fresh owner. Paths are normalized, confined to descriptor-approved
roots, and checked component-by-component for symlinks before intent, mutation,
and deletion; the direct cwd is also rejected when symlinked and the metadata
root uses the same fail-closed check.

Capability profile roots and flow-bound Claude subagent files use that same
lease, so profile/subagent cleanup has the same missing-run recovery authority
as package skills. The shared `.claude/settings.local.json` marker encodes both
writer kind (`capability` or `agent-l2`) and run id; a foreign or malformed
marker is a conflict, never an adoption. A capability write also leases its
settings/marker/backup/operation paths and writes a durable operation record
**before** backing up or replacing user settings. Recovery uses that record to
restore an original file, remove an interrupted MAIster-created file, or retain
an untouched original when the crash preceded its backup. Only that explicit
settings lease can trigger capability-settings reclaim; an adapter-home-only
run never waits on or removes another run's Claude settings. After restore, the
generic lease release drops ownership but preserves a restored user settings
file.

Only an index lease proves active ownership. An interrupted `preparing` intent
with zero lease owners is rolled back only through its recorded, path-prevalidated
paths; a non-empty foreign lease always preserves the path. Committed leases
recover into `active`. Release prevalidates every candidate before deleting
anything and keeps an active record on validation failure, so rework can
re-materialize rather than hitting a poisoned
`releasing` record. Terminal DB state commits before filesystem release. A
corrupt ownership record makes L3 indeterminate and quarantines fail-closed
without rolling back the terminal run. Release failures retain the record and
are retried by system and GC sweeps for terminal or missing runs; `Review`
retains materialization for rework. The terminal finalizer releases a
non-worktree `Crashed` run; the ownership GC retries a remaining crashed `none`
or `repo_read` record using `runs.agent_workspace`, while preserving a crashed
`worktree` record for resume. The capability sweep makes the same distinction
and never reclaims a crash-recoverable agent worktree. An ephemeral `repo_read`
checkout is retained when its release fails so its GC can retry release before
removal. Cleanup never removes a user-owned entry or an entry still leased by
another run. Cleanup cwd comes from persisted
run/workspace/project provenance, so runner-only consensus drafts and histories
whose `agent_id` was set to NULL still release post-commit.

### (c) Optional-flow enrichment — "agent drives a flow" (Implemented — ADR-106)

The agent's `flow_ref` is local to its providing package. Resolve that
member against the installed [Flow reference](flow-packages.md#flow-references)
even if another package supplies a Flow with the same local name.

When the effective agent declares a same-package `flow_ref`, launch branches on
the discriminant BEFORE routing: it launches that flow as a normal **flow run**
(`run_kind='flow'`, flow pool, worktree, the flow engine drives nodes/gates/
rework/promotion) carrying `runs.agent_id` (the persona + policy source) +
`flowId`, and injects the agent's `.md` body as the persona/system layer on EVERY
`ai_coding` node — augment, not replace (the node keeps its own task prompt; order
persona-then-task), reusing the `mode=session` flow-binding injection across all
nodes. Without `flow_ref` the launch is the standalone `run_kind='agent'` ACP
session of flow (b).

```mermaid
flowchart TD
    L[launchAgentRun — effective definition resolved] --> B{agent has flow_ref?}
    B -- no --> A[run_kind=agent — standalone ACP session<br/>agent pool, workspace axis, agent token]
    B -- yes --> F[resolve same-package flow_ref → flow run<br/>run_kind=flow, runs.agent_id + flowId, flow pool, worktree]
    F --> N[on EVERY ai_coding node: inject agent .md as persona/system<br/>augment-not-replace, persona-then-task — reuse mode=session]
    N --> ENG[flow engine drives nodes/gates/rework/promotion<br/>budget escalate + raise-resume, human-node auto-pass inherited]
```

### (d) Cron + event dispatch (Implemented; disable-coupling Implemented — ADR-106)

The seeded singleton `agent_tick.dispatcher` job (60 s) claims due cron rows
atomically; the `agent_triggers` outbox consumer claims event matches by run-row
insert. Both recover stranded `Pending` agent runs via
`promoteNextPending(kind='agent')` on the tick.

```mermaid
flowchart TD
    T([agent_tick.dispatcher tick / 60s]) --> Q[scan agent_schedules cron rows<br/>enabled AND next_fire_at <= now]
    Q --> CL{atomic claim — UPDATE SET next_fire_at = next<br/>WHERE id = ? AND next_fire_at <= now RETURNING}
    CL -- zero rows --> SKIP[another tick won — skip]
    CL -- claimed --> LA[launchAgentRun trigger_source=cron — gate re-checked]
    T --> PR[promoteNextPending kind=agent — recovery sweep]
    D([agent_triggers consumer batch]) --> M[match kind+project to event rows × links<br/>JOIN agents.enabled AND agent_project_links.enabled — skip self-actored events]
    M --> INS{INSERT Pending run with scoped event claim if keyed<br/>ON CONFLICT DO NOTHING}
    INS -- conflict --> DUP[duplicate redelivery — exactly-one converges]
    INS -- inserted --> LB[tryStartRun trigger_source=domain_event]
```

**Binding telemetry and event ownership (Implemented, ADR-139).** Cron dispatch
passes its `agentScheduleId` through the launch service and fences telemetry writes by
the attempt marker. An event may match several bindings for one agent. The
consumer handles an eligible directed mention first. Generic matches use
`agent_schedule_id ASC`. The first eligible binding owns the [scoped event
claim](../db/agents-domain.md#m-evt) across binding changes. Other matches record a
safe suppressed/deduplicated outcome instead of falsely reporting a separate
Run. The project Automations aggregate is read-only for these rows and links to
the single Settings editor.

**Structured event filters, fan-out ownership, and review digest (Implemented — ADR-240).**
When an event binding carries `event_match.filters` (bounded to 4096 serialized
UTF-8 JSON bytes and valid PostgreSQL text tokens; `taskStatuses` capped at 4
and disallowed on company schedules), both project (`triggers.ts`) and company
(`company-event-dispatch.ts`) dispatchers evaluate `evaluateAgentEventFilter`
using **AND across axes, OR within each axis, and fail-closed** when the event
context lacks a filtered attribute. Project dispatch lazily resolves
`tasks.status` via `event.taskId ?? producing.taskId` (covering `gate.failed`
and `run.operational_cleanup_changed` where `event.taskId` is `NULL`), company
dispatch resolves coordinator flow identity from
`runs.companyExecutionSnapshot` / `runs.flowRevisionId` (with `flows` fallback),
and cause matching inspects candidate tokens from both `payload.reason` and
`payload.cause` (covering `run.escalated` `budget_exceeded`, `node_interrupt`,
and `hook_trip`). Non-matching bindings skip **before** claiming telemetry or
taking deterministic fan-out ownership so matching sibling bindings still fire,
and `claimEventAgentAttempt` revalidates `event_match` under `FOR UPDATE` before
capturing `binding_snapshot` so concurrent filter narrowing cannot admit a
non-matching event. `PATCH /api/projects/{slug}/agents/{agentId}` refuses any
`eventFilters` property (including explicit `null`) on `cron`/`mention` bindings
with `422 CONFIG`, and preserves the existing single-enabled-owner-per-`eventKind`
rule per `(agent, project)`. `projectSourceContentDigest`,
`captureTriggerBindingSnapshot`, `guard_project_reviewed_trigger_insert()`,
`project_event_retry_source_matches()`, `check_company_trigger_attempt_scope()`,
and `company_event_retry_source()` include canonical codepoint-sorted
`eventFilters` only when present, preserving byte-identical SHA-256 digests and
DB guard compatibility for all existing filterless `{ kinds }` rows. Malformed
stored `event_match.filters` refuse with `CONFIG` without throwing (persisting
`last_error_code = 'project_event_source_kinds_invalid'` on project bindings and
`'CONFIG'` on company bindings).

### (e) Triage Q&A loop (Implemented)

The triager converges over several turns by asking questions as ordinary task
comments; structural loop-termination is the self-exclusion guard.

```mermaid
sequenceDiagram
    participant H as human
    participant B as outbox bus
    participant A as triager agent run
    participant T as task
    H->>T: create task (title + prompt, no flow)
    T->>B: task.created
    B->>A: trigger (event subscription)
    alt verdict ready
        A->>T: POST triage — flow/runner/branch/policy, stamps triage_status='triaged'
    else needs input
        A->>T: comment_create (agent actor) — question
        Note over B: agent-actored comment event — self-exclusion guard: NOT re-triggered
        H->>T: reply comment
        T->>B: task.comment_added (user actor)
        B->>A: re-trigger — context carries comment + thread tail
    end
    H->>T: optional "Send to triage" — triage_status=NULL + task.triage_requeued emit (one tx)
```

### (f) Per-node flow binding (Implemented)

`settings.agent` on an `ai_coding` node (engine ≥ 1.5.0) selects a
package-qualified agent. The Flow Run owns the node attempt. A session-mode
binding opens a logical ACP session and capability home specific to this
node. Its persona and capability selection come from the Run’s captured
package and project-agent profile. [Node settings and discovery](../flow-dsl.md#node-agent-binding-implemented)

```mermaid
flowchart TD
    N[node settings agent: id] --> V{compile validation<br/>agent exists AND triggers includes flow?}
    V -- no --> C[CONFIG at save/launch]
    V -- yes --> M{mode}
    M -- session --> S[Private node session with effective persona,<br/>node task prompt and selected capabilities]
    M -- subagent --> K{runner capability_agent = claude?}
    K -- no --> EU[EXECUTOR_UNAVAILABLE before spawn]
    K -- yes --> W[lease-owned materialize .claude/agents/name.md into worktree]
```

### (g) Runner policy: auto-apply + budget breach (Implemented — ADR-106)

The agent's effective `executionPolicy` (instance override → `recommended` →
project/platform default) is snapshotted onto `runs.execution_policy` at spawn, a
projection over the rich axis model. `autoApply` drives the HITL boundary;
`onBudgetBreach` drives the budget terminal path
([execution-policy.md](execution-policy.md), `keepalive-sweeper.ts`).

```mermaid
flowchart TD
    AA{autoApply at the HITL boundary} -->|off| ASK[permissions=ask, humanGate=stop — normal HITL]
    AA -->|permissions| P1[auto-approve permission HITL; human/form still pause]
    AA -->|full| P2[auto-approve permission + auto-pass human review]
    AA -.->|always| FP[form + infra_recovery ALWAYS pause; budget_breach never auto-applied]
    OB{onBudgetBreach on token/failure/wallclock breach} -->|escalate| ES[live pause + budget_breach HITL, HOLD slot<br/>raise-resume: runFlow if flow / session/resume if agent]
    OB -->|terminate| TE[Failed — non-recoverable]
    OB -->|terminate_restorable| TR[ONE tx: checkpoint keep acp_session_id +<br/>free slot promoteNextPending + NeedsInputIdle + budget_breach HITL<br/>restore = raise budget + session/resume]
    OB -.->|unset| DEF[preserve run_kind default<br/>flow non-tree → escalate; else terminate]
```

### (h) Dirty-watchdog + quarantine (Implemented)

For `none`/`repo_read` runs the no-write invariant is verified at the terminal
transition, inside the terminal choke point.

```mermaid
flowchart TD
    P[pre-spawn: statusPorcelain snapshot — MUST be clean] --> RUN[agent run executes]
    RUN --> TT([terminal transition — inside the choke point])
    TT --> RST[restore manifest-tracked L2 files]
    RST --> CHK{statusPorcelain dirty beyond manifest?}
    CHK -- no --> OK[revoke agent token — terminal flip commits]
    CHK -- yes --> QT[ONE tx: agents.quarantined_at + reason,<br/>system comment if task-bound, agent_quarantined activity]
    QT --> REF[every later launch refused PRECONDITION until explicit un-quarantine]
```

### (i) Subagent materialization for scratch (Designed — FR-C4)

Today subagent `.md` materialization happens only for flow-bound `subagent` nodes
(flow (f) calls `resolveFlowBoundAgent`). The Unified Capability Composer extracts
that write into a shared materialize step and invokes it for scratch runs too — so
a claude scratch session surfaces the project's coder subagents as `@<name>`
references alongside skills. Claude-only by descriptor (codex omits subagent
files; references stay advisory-only). Materialization is part of the staged
launch and is cleaned up with the worktree/session on a failed launch.

### (j) Generic agent-config framework (Implemented — ADR-111)

An agent `.md` MAY declare a typed `config:` block — an array of parameter
declarations `{ key, type ∈ {boolean, enum, string, number}, default?, label?,
description?, values? (enum only) }`. Parsing is strict in
`web/lib/agents/definition.ts`: an unknown type, a duplicate key, an `enum`
without `values`, or a `default` outside `values` → `MaisterError("CONFIG")`
and the catalog row is not written (same boundary as any invalid frontmatter).
The declared schema is projected at install/resync onto `agents.config_schema`
(jsonb, SET/CLEAR symmetric like every other synced column) so the UI renders a
form without re-reading the package. Per-instance values live in
`agent_project_links.config` (jsonb, `null` ⇒ all defaults), written through the
ONE aggregating project-link PATCH — validated at write time against the
EFFECTIVE project-pinned definition (the same `maister-agents/<stem>.md` a launch
resolves), NOT the mutable `agents.config_schema` catalog projection (which is
re-keyed from the package's newest install at every resync), so a per-project
version pin never diverges config validation from what a launch actually runs.
`resolveAgentConfig(declared, instanceValue)`
merges two levels only (instance value → declared default; no project/platform
tier). The resolved config is snapshotted ONCE at spawn into `runs.agent_config`
(jsonb, immutable, exactly like `runs.execution_policy`) and injected into the
system prompt as an "Effective configuration" block read from the SNAPSHOT —
never re-resolved from the (mutable) link or definition. The triager (flow (k))
is its first consumer.

```mermaid
flowchart TD
    D[agent .md config: block] --> P{strict parse<br/>type/values/default/dup-key valid?}
    P -- no --> C[MaisterError CONFIG — row not written]
    P -- yes --> SCH[project onto agents.config_schema<br/>SET/CLEAR symmetric at install/resync]
    SCH --> INST[agent_project_links.config — per-instance values<br/>one aggregating PATCH; null ⇒ defaults]
    INST --> RES[resolveAgentConfig: instance value → declared default<br/>two levels only]
    RES --> SNAP[snapshot ONCE at spawn → runs.agent_config jsonb immutable]
    SNAP --> INJ[inject Effective configuration block into system prompt<br/>read from snapshot, never re-resolve]
```

### (k) Triager agent (Implemented — ADR-112)

The triager is the first config-framework consumer: a single platform agent
shipped in the `maister-plugins` core package, `workspace: none`,
`risk_tier: read_only`, `triggers: [domain_event, manual]`, with
`recommended.events: [task.created, task.triage_requeued, task.comment_added]`.
Its `config:` knobs are `auto_enqueue (off|when_confident|always, default off)`,
`detect_duplicates (boolean, default true)`, and `intake_mode
(triage_only|clarify, default clarify)`. It runs as a standalone
`run_kind='agent'` session (no `flow_ref`) and reads/writes only through the MCP
facade. Its clarity model has two tiers: a **routing-clarity floor** (enforced
in BOTH modes — it cannot triage a task it cannot route, so it always asks under
`clarify` or sets `flagged` under `triage_only`) and **execution clarity** (per
`intake_mode` — `clarify` refines the statement before triaging; `triage_only`
defers detail questions to the flow's own HITL during the run). On a strong
duplicate match (when `detect_duplicates`) it records `duplicate_of` via
`relation_add`, comments, and sets the task `flagged` — no verdict, no enqueue.
Otherwise it sets the verdict via `triage_set` (flow/runner/base branch) and,
per `auto_enqueue`, sets the enqueue intent `launchMode='auto'`; it NEVER
launches a run itself (a system-authority tick does — see
[scheduler.md](scheduler.md)). Full behavior, the `triaged`/`flagged` state
machine, the dedup/clarify/enqueue/tick-launch flows, and edge cases live in
[`triage.md`](triage.md) (R7 — not restated here).

### (l) Cross-project facade reach (Implemented — ADR-156)

The ext facade refuses any project a token is not bound to. `canAgentReachProject`
is the third arm at both refusal sites in `ext-handler.ts` — it runs only for
`token_kind='agent'` and only decides whether to CONTINUE; it never widens the
scope check that already ran. The checks are ordered cheapest-first and every
outcome is a single `reason`, so the WARN payload and the unit truth table share
one vocabulary. The calling run comes from the token's deterministic
`agent-run:<runId>` name (already parsed as `boundRunId`), never from a request
field.

```mermaid
flowchart TD
    REQ[ext request — token_kind=agent with agent_id<br/>addressed project ≠ the token's project_id] --> S{scopeLabel ∈ CROSS_PROJECT_AGENT_SCOPES?}
    S -- no --> D1[reason=scope_not_in_subset]
    S -- yes --> L{agent_project_links row for this agent in the TARGET project?}
    L -- no --> D2[reason=no_link]
    L -- yes --> E{that link enabled?}
    E -- no --> D3[reason=link_disabled]
    E -- yes --> R{cross_project_reach = true?}
    R -- no --> D4[reason=reach_off]
    R -- yes --> C{calling run agent_chain_depth &lt; MAISTER_MAX_AGENT_CHAIN_DEPTH?}
    C -- no --> D5[reason=chain_depth_exhausted]
    C -- yes --> OK[reason=ok — handleExt continues into work<br/>audit row: projectId = TARGET, actor label agent:id]
    D1 --> H
    D2 --> H
    D3 --> H
    D4 --> H
    D5 --> H
    H[existence-hidden 404 — never a 403: an agent must never be able to probe for project existence<br/>WARN carries the reason; audit row: projectId = TARGET, actor label agent:id]
```

### (m) Agent chain depth (Implemented — ADR-156)

One counter closes two mutual-triggering loops — cross-project ping-pong
(A-agent acts in B, the B-side event triggers a B-agent, which acts in A) and the
same-project A↔B pair that `tasks:create` opens (existing self-exclusion filters
only an agent's OWN events). Depth is decided at launch, snapshotted, and read by
both enforcement points.

```mermaid
flowchart TD
    T{trigger source} -->|manual / cron / webhook / flow binding| Z[seed depth = 0]
    T -->|domain_event| A{producing event actor_type = agent?}
    A -- no --> Z
    A -- yes --> RID{domain_events.run_id resolvable?}
    RID -- no --> CAP
    RID -- yes --> INH[depth = that run's agent_chain_depth + 1]
    INH --> GATE{depth &lt; MAISTER_MAX_AGENT_CHAIN_DEPTH — default 2?}
    GATE -- no --> CAP
    GATE -- yes --> Z2[carry the computed depth]
    Z --> SNAP
    Z2 --> SNAP
    CAP[ENFORCEMENT 1 — launch path: REFUSE, WARN, SKIP the candidate<br/>never throw: the domain-event consumer is idempotent, a throw redelivers the window forever<br/>a NULL run_id on an agent-authored event lands here — fail closed, never seed 0]
    SNAP[INSERT runs — snapshot runs.agent_chain_depth, immutable for the run's lifetime]
    SNAP --> REACH[ENFORCEMENT 2 — canAgentReachProject reads the snapshot on every cross-project call<br/>breach → existence-hidden 404 with reason=chain_depth_exhausted]
```

### (n) Agent-run context-mount lifecycle (Implemented — ADR-157)

An agent run mounts each declared sibling repo as a detached, read-only checkout
under its OWN run dir — outside `worktreesRoot()`, so the sibling project's
workspace reconciler never sees it, and inside the existing prompt-confinement
allow-set, so the supervisor needs no confinement change. `L1` (`readOnlySession`)
is available only to `workspace: none | repo_read` runs; a `worktree` run's own
work would break under a session-wide read-only, so `L2`/`L3` carry it there.
`MAISTER_CONTEXT_MOUNT_ENABLED=false` disables the whole path.

```mermaid
flowchart TD
    DEC[DECLARE — agent_project_links.context_repos on the attachment<br/>write-time check: the admin holds readRepoFiles on every sibling; recommended is prefill only] --> RES{RESOLVE at launch<br/>slug → active project, ref → committish}
    RES -- unknown or archived slug, or unresolvable ref --> PRE[MaisterError PRECONDITION naming the slug — no auto-fetch, no mount, no run]
    RES -- ok --> MNT[MOUNT — addDetachedWorktree against the SIBLING repo at<br/>.maister/consuming-slug/runs/runId/context/sibling-slug/]
    MNT --> SNAP[SNAPSHOT runs.context_mounts in the same tx as the run insert<br/>projectId, slug, repoPath, mountPath, committish]
    SNAP --> USE[USE read-only — L1 readOnlySession for none/repo_read runs,<br/>L2 unconditional supervisor path guard over every mount root,<br/>MAISTER_CONTEXT_REPOS + the prompt preamble tell the agent the mounts exist]
    USE --> TERM[TERMINAL — L3 dirty-check per mount, then releaseContextMounts reading runs.context_mounts:<br/>removeWorktree against each SIBLING repo, then git worktree prune]
    TERM --> GC[GC BACKSTOP — system_sweep reaps .maister/*/runs/*/context/* whose owning run is terminal or absent]
    MNT -. crash before the snapshot commits — the one accepted residual window .-> GC
```


## Scheduled request input (Implemented)

Per-cron current input and immutable claim/run retention are specified in [scheduled agent requests](scheduled-agent-requests.md). Protected request bodies are stored separately from viewer-safe trigger telemetry; existing admission, completion and permission policies remain authoritative.

### Company specialist extension (Implemented / Designed)

The [specialist runtime contract](specialist-runtime.md) owns implemented company bindings, standalone/result-only graph execution and scoped invocation. Existing project admission remains authoritative for repository work. Assignment-scoped delegation, exact-result acceptance, replacement-owner recovery and the stand pilot remain Designed in the [cooperation contract](specialist-cooperation.md).

### Installation agent binding (Implemented — ADR-211)

The reviewed company binding grants explicit installation reach as described in the [specialist runtime contract](specialist-runtime.md#installation-agent-authority-implemented--adr-211). It resolves a separate installation vault using the [agent memory contract](agent-memory.md).

### Project agent persona and MCP additions (Implemented)

| Operation | Authority and enforcement | Observable result |
| --- | --- | --- |
| Inspect adopted persona | `getAgentDefinitionView` requires repository-file read permission and resolves the attached package pin. | Readers receive the effective and adopted package text. A difference after line-ending normalization exposes the accessible divergence icon, tooltip and read-only diff. |
| Save or restore persona | The project-link PATCH requires `editSettings` and `readRepoFiles`. `updateAgentLink` checks `expectedInstallId` under the attachment lock and compares `schedulesRevision` in the link update. | A nonblank override is stored with normalized line endings. `promptOverride: null` restores use of the package text. A stale adoption pin or link revision returns `409 CONFLICT` and rolls back the write. |
| Save MCP additions | The same PATCH atomically replaces the link's `additionalMcpRefs` after `connectedAgentMcpRefs` validates their current project catalog and bindings. | The saved list contains unique logical refs. An enabled trusted platform target selected by the project's binding can satisfy the package requirement using its same canonical ref. Clearing the additions leaves inherited package declarations and shared project refs in the effective selection. |
| Launch or retry | `captureProjectAgentProfile` records the exact pin, prompt digest and origin, link revision and selected refs when a standalone manual or triggered launch or a session-bound Flow node consumes the profile. | New launches see the effective saved profile. Existing Runs and retries read their frozen witnesses. Dispatch and resume still check current binding authority, trust and runner support. |

The Designed [private conversation profile](project-agent-conversations.md) reuses the current attachment and persona under a strictly bounded execution policy. An ordinary agent's task privileges do not carry into a conversation.

## Expectations

- **CAP-05:** (Implemented) The project-link PATCH must update only the addressed instance after the permission and revision checks above, with `IT-CAP-05` verifying stale-write rejection, isolated persistence and exact execution inputs and `E2E-CAP-05` verifying keyboard use, diff, save and restore in both locales.

- Identity MUST be package-qualified `<packageName>:<stem>` (packageName =
  `package_installs.name`); registration MUST scan
  `package_installs.installed_path/maister-agents/*.md`, project once per package,
  never execute `.md` content, and never write an invalid definition. *(Implemented —
  ADR-106.)*
- Re-registration MUST sync every parsed column with SET/CLEAR symmetry;
  `resyncAgents` MUST project the newest Installed `package_installs` per `name`
  and disable (never delete) rows whose providing package or file vanished.
- An agent's `flow` MUST be a member of `package_installs.manifest.spec.flows[].id`
  or be reported invalid + never written; a later upgrade that removes it MUST
  re-flag on resync so launch refuses `PRECONDITION`. *(Implemented — ADR-106.)*
- A launch MUST pass the allow-list — package ATTACHED
  (`project_package_attachments` for `(projectId, packageName)`) + install TRUSTED
  (`package_installs.trust_status ∈ {trusted, trusted_by_policy}`) + agent ENABLED
  (`agent_project_links.enabled` AND `agents.enabled` AND `quarantined_at IS
  NULL`) — any other state refused `PRECONDITION`. *(Implemented — ADR-106.)*
- The EFFECTIVE definition MUST resolve through the attached install's pinned
  revision → `package_installs.installed_path/maister-agents/<stem>.md`, at launch
  and again at spawn; `projectId` MUST be server-derived, never a body field.
- A read-only standalone launch MUST resolve runner compatibility against the
  final launch workspace (`input.workspace ?? effective.workspace`) before any
  worktree, detached checkout, `runs` row, or agent token is created; non-proven
  read-only adapters MUST fail with `MaisterError("EXECUTOR_UNAVAILABLE")`.
- For `workspace: none | repo_read`, a non-claude runner MUST require descriptor
  `readOnlyCapable` support. When its descriptor sets
  `readOnlySessionSmoke: required`, ok read-only-session smoke evidence is also
  required; missing, pending, skipped, stale, or failed evidence MUST fail
  closed.
- Launch MUST branch on has-`flow_ref`: no flow → `run_kind='agent'` (standalone
  ACP session, `MAISTER_MAX_CONCURRENT_AGENTS` pool); flow → `run_kind='flow'`
  (the same-package flow run, `runs.agent_id` + `flowId`, the agent `.md` injected
  on EVERY `ai_coding` node, augment-not-replace, persona-then-task). *(Implemented —
  ADR-106.)*
- The effective `executionPolicy` MUST resolve instance override → agent
  `recommended` → project/platform default and snapshot onto `runs.execution_policy`
  at spawn; the HITL and budget-terminal paths MUST read the snapshot, never
  re-derive from the catalog. *(Implemented — ADR-106.)*
- `autoApply` MUST map to the `permissions`/`humanGate` axes (off → ask/stop;
  permissions → auto_approve/stop; full → auto_approve/auto_pass); `form` and
  `infra_recovery` HITL MUST always pause, and `budget_breach` MUST never be
  auto-applied. *(Implemented — ADR-106.)*
- `onBudgetBreach` MUST drive the budget terminal — `escalate` = live pause + hold
  slot (raise-resume `runFlow` for flow, `session/resume` for agent); `terminate`
  → `Failed`; `terminate_restorable` → ONE-tx checkpoint + free slot +
  `NeedsInputIdle` + `budget_breach` HITL, restore = raise + `session/resume`;
  UNSET MUST preserve the run_kind default. *(Implemented — ADR-106.)*
- `branch_base` MUST resolve `agent_project_links.branch_base` →
  `recommended.branch_base` → the project main branch, and snapshot onto the run
  at launch. *(Implemented — ADR-106.)*
- Disabling an agent's project link MUST disable its `agent_schedules` rows AND
  revoke live agent tokens; enabling MUST re-enable the schedules but NOT the
  revoked ephemeral tokens. *(Implemented — ADR-106.)*
- A cron fire MUST be claimed by the atomic `UPDATE … SET next_fire_at = <next>
  WHERE id = ? AND next_fire_at <= now() RETURNING` (one winner, no backfill); an
  event spawn MUST acquire the scoped claim before a task or initial Run.
  Redelivery converges on the same effect. The `agent_triggers` consumer MUST skip an event whose
  `(actor_type, actor_id)` equals the matched agent.
- A `none`/`repo_read` run MUST require a clean `statusPorcelain` baseline
  (`PRECONDITION` otherwise) unless `workspace_ref` resolves; the `readOnlySession`
  MUST auto-deny write-class permissions and create no `hitl_requests`; the
  dirty-watchdog + token revoke MUST run inside the terminal choke point with no
  `runs` writes after the terminal flip; agent tokens MUST stay per-launch
  ephemeral with the fixed scope set and the `{type:'agent', id}` actor, never
  logged/streamed/client-visible.
- A standalone package-agent Run MUST resolve skills from its pinned providing package.
  Omitting `capability_profile.skills` selects the whole bundle. An explicit list
  selects exactly those package-local source slugs, including zero for an
  empty list. The [physical aliases](packages.md#member-names) apply when
  preparing the session. Claude
  runs MUST also materialize capability-local subagents from those roots into
  `.claude/agents/`; non-Claude runs MUST omit subagents. User-owned same-name
  skill or subagent entries MUST be preserved.
- `capability_profile` frontmatter MUST be strict `{ skills?: string[], mcps?: string[] }`; unknown
  keys such as `mcp_servers` or `restrictions` MUST be reported as
  `MaisterError("CONFIG")` during registration/resync and no invalid row may be
  written.
- Studio draft save MUST preserve invalid `capability_profile` text/value in the
  canonical `maister-agents/*.md` artifact so inline feedback and lifecycle
  validation inspect the same state. Commit, cut-version, and publish MUST refuse
  blocking artifact issues; publish MUST revalidate the complete clean committed
  baseline before selecting a target or mutating Git state.
- A now-invalid existing definition MUST be reported with logical `artifactPath`
  over HTTP while its last valid row remains byte-for-byte unchanged; the
  absolute source path stays server-only for reads/logs. A genuinely missing
  definition retains the existing disable behavior.
- A non-`ENOENT` package-agent directory read failure is not a missing
  definition: resync returns `CONFIG`/HTTP 422 before it can disable any rows.
  A per-definition filesystem/DB failure is reported with the stable generic
  diagnostic `agent definition could not be read or indexed`; raw paths and
  error details remain structured server logs.
- **(ADR-130)** The adapter-agnostic `capability_guard` seam enforces strict
  `tools`/`mcps` for **Flow `ai_coding`/`judge`/`orchestrator` nodes**, including
  eligible `settings.agent` session bindings. `StartSessionRequest` carries the
  evidence-gated `enforcementProfile` derived from node enforcement intent and
  the effective MCP server inventory. The pinned package agent supplies the
  persona, unless the captured project link overrides it. The session resolver
  applies the agent's skill selection and MCP declaration and the node's own
  MCP settings. Standalone project agents use their admitted effective
  capability profile and their own workspace/risk policy. New project-agent
  profiles carry `skillNamespaceVersion: 1`. Resolve skill tokens in the
  captured persona in the agent's package context. Preserve quoted task
  evidence, memory and continuation text. New local standalone company
  and installation-agent sessions also resolve persona mentions against
  the selected skills in the agent's package. Remote company sessions and
  MCP-only company Flows keep their existing delivery contract. See
  [session capability delivery](capabilities.md#project-run-capability-inventory),
  [guardrail hooks](guardrail-hooks.md) and [Flow settings](flow-settings.md).
- An agent token minted for project A MUST reach project B only when an ENABLED
  `agent_project_links` row for that agent exists in B with
  `cross_project_reach = true`. *(Implemented — ADR-156.)*
- Cross-project reach MUST be limited to `CROSS_PROJECT_AGENT_SCOPES`, evaluated
  as an ALLOW-LIST, so a scope later added to `TOKEN_SCOPES` or
  `AGENT_TOKEN_SCOPES` never silently gains reach. *(Implemented — ADR-156.)*
- Every cross-project reach denial MUST be an existence-hidden 404 (never a 403)
  and MUST be audited with `projectId` = the TARGET project and the actor label
  `agent:<id>`. *(Implemented — ADR-156.)*
- `runs.agent_chain_depth` MUST be snapshotted at the run INSERT and MUST NEVER
  be re-derived from a mutable projection afterwards. *(Implemented — ADR-156.)*
- An agent-authored domain event whose `domain_events.run_id` is NULL MUST be
  treated as already at `MAISTER_MAX_AGENT_CHAIN_DEPTH` — fail closed, never
  seed `0`. *(Implemented — ADR-156.)*
- A launch refused by the chain-depth cap MUST WARN and skip the candidate and
  MUST NEVER throw, because the domain-event consumer is idempotent and a throw
  redelivers the whole window forever. *(Implemented — ADR-156.)*
- A context mount MUST be read-only and MUST live under the run dir
  (`.maister/<slug>/runs/<runId>/context/<siblingSlug>/`), never under
  `worktreesRoot()`. *(Implemented — ADR-157.)*
- `runs.context_mounts` MUST be the sole source the terminal and recovery paths
  read when releasing mounts. *(Implemented — ADR-157.)*
- Structured `event_match.filters` MUST evaluate AND across axes, OR within each
  axis, and fail-closed when the event context lacks a filtered attribute;
  non-matching bindings MUST skip before telemetry claim or deterministic
  fan-out ownership, and `claimEventAgentAttempt` MUST revalidate `event_match`,
  `triggerType`, and `projectSourceReview` under `FOR UPDATE` on the caller's
  transaction handle `tx` before advancing `lastAttemptFence` or capturing
  `binding_snapshot`. *(Implemented — ADR-240.)*
- Canonical `eventFilters` MUST be omitted from `event_match`,
  `binding_snapshot`, and `projectSourceContentDigest` when empty or absent so
  pre-existing filterless `{ kinds }` bindings retain byte-identical review
  digests and guard compatibility across migration `0485`. *(Implemented — ADR-240.)*

## Edge cases

- **Invalid frontmatter (incl. the dead `scope`/`project` keys, or a `flow` not in
  the package manifest)** → reported in the registration summary; the catalog row
  is untouched. Id collisions are impossible by construction (package-qualified).
- **Providing package not attached/trusted in the project, or the agent disabled/
  quarantined, or the pinned version missing the agent file** →
  `MaisterError("PRECONDITION")` at launch (the allow-list).
- **A package upgrade removes an agent's referenced `flow_ref`** → resync re-flags
  the agent invalid; a with-flow launch refuses `PRECONDITION`.
- **`workspace_ref` unresolvable (unknown branch, payload without `branch`/`ref`,
  non-`run.*` event, cron/manual trigger)** → `MaisterError("PRECONDITION")` at
  launch — no auto-fetch in v1.
- **Runner tier resolves to a missing/disabled/not-ready runner, or an
  incompatibility rule fires** → `MaisterError("EXECUTOR_UNAVAILABLE")` before
  spawn; no run row.
- **Read-only-session smoke evidence missing or not ok for a read-only
  standalone non-claude runner** → `MaisterError("EXECUTOR_UNAVAILABLE")` before
  worktree/cwd creation, `runs` insert, or token issuance.
- **Pinned package skill record points at a missing member-root file** →
  `MaisterError("CONFIG")` with `agentId`, `packageInstallId`, and
  `capabilityRefId`; no partial materialization.
- **Unsupported `capability_profile` keys (such as `mcp_servers` or `restrictions`)**
  → invalid-definition reporting during registration/resync; no invalid `agents`
  row is written.
- **Budget breach with `onBudgetBreach='terminate_restorable'`** → the run lands in
  the recoverable `NeedsInputIdle` (NOT `Failed`), its slot frees (a queued run
  promotes), and a budget raise + `session/resume` restores it. *(Implemented —
  ADR-106.)*
- **Agent budget full** → run enters `Pending` with a per-kind queue position; the
  flow pool is unaffected.
- **Execution host pressured while an agent turn runs** → the host checkpoints the
  paused producer (`cause: "outbox_pressure"`) and rejects the prompt
  `ACP_PROTOCOL {reason: "session_checkpointed", cause: "outbox_pressure"}`. In
  the same transaction as the ledger write (and only while the run is
  `Running`), the owner application settles the turn by variant — a message
  (`live_message` / `persistent_message`) is superseded by a successor carrying
  the SAME variant and text (`logical_key = message:requeue:<turnId>`); an
  `initial` / `resume` generation is closed `applied` with no successor, and the
  resume generation repeats it on the same ACP session — and parks the run
  through `applyAgentPark(tx, runId, {cause: "host_pressure"})` —
  `NeedsInputIdle`, `resume_requested_at` set, assignment released `parked` —
  for one-shot and persistent runs alike; never `Failed{agent_prompt_failed}`.
  `rework` and `consensus_draft` turns keep their existing failure settlement:
  their input is not the agent's base prompt.
  Once the host-pressure fence lifts, the agent continuation worker claims it
  through `claimAgentResumeSlot` and the park-recovery branch binds the
  successor to `session/resume` on the same ACP session. The message is
  therefore delivered **at least once** (as ADR-182 EDGE-STR-09); a same-key
  retry of the superseded message answers with the successor. A dispatch the host
  refused for outbox pressure supersedes a claimed message turn with the same
  successor and parks the run; a claimed generation turn cannot be repeated
  from a refused dispatch (the resume invariant needs an applied predecessor),
  so it keeps the create-failure settlement — `Failed
  {agent_session_create_failed}`, whether the host refused its workspace
  adoption or its create — reachable only in the W9 window, since the refusal
  itself sets the pressure record and, since the ADR-183 amendment of
  2026-09-28, only a health sample reporting `newWorkRefusedBy: null` lifts
  the fence again, so the fence never reopens into a host that still refuses.
  *(Implemented — ADR-183, recovery window W8.)*
- **The turn's prompt is quarantined while still `accepted`** — its terminal
  event could not be stored (`execution_event_skips` `payload_unstorable`,
  `causeCode: "terminal_unstorable"`) or its receipt disagreed → the wait reads
  the command as final, not pending (`AgentPromptQuarantined`), and the driver
  that meets it — issuing or re-driving — stops the session, finalizes the run
  `Crashed` with reason `owner_poisoned` and closes the turn `superseded`,
  instead of a `Running` turn nobody applies. A stop the host cannot confirm,
  or a fenced one, leaves the run to the next driver. A consensus draft ends
  the same way (Implemented — ADR-184 amendment 2026-09-28).
- **Crash between claim and spawn** → the run row is `Pending`;
  `promoteNextPending(kind='agent')` on the next tick recovers it.
- **Human edits the parent checkout during a `repo_read` run** → possible
  false-positive quarantine; accepted per ADR-090 (reason recorded, un-quarantine
  is one click).
- **Providing package removed from the cache** → `resync` disables the catalog rows
  (attachments and run history keep their FK anchor); there is no agent delete
  endpoint — definitions leave through their package.
- **Unknown or archived sibling slug in `context_repos` at resolve time** →
  `MaisterError("PRECONDITION")` naming the slug; no mount is created and no run
  starts. *(Implemented — ADR-157.)*
- **Sibling `ref` unresolvable in the sibling repo** →
  `MaisterError("PRECONDITION")`; there is NO auto-fetch, matching the ADR-090
  `workspace_ref` v1 rule. *(Implemented — ADR-157.)*
- **A project admin attaches `context_repos` naming a sibling they lack
  `readRepoFiles` on** → `MaisterError("PRECONDITION")` at WRITE time on the
  attach route, not at launch — the attach is the consent event, so an
  unauthorized declaration must never be persisted. *(Implemented — ADR-157.)*
- **A code-delivery mount is dirty at the terminal dirty-check** → WARN +
  quarantine evidence; legacy best-effort removal proceeds. Operational mounts
  instead participate in pre-terminal integrity validation and durable
  preserve-before-delete cleanup; see [operational lifecycle](operational-agent-lifecycle.md).
  *(Implemented — ADR-157, ADR-195.)*
- **`eventFilters` sent on a `cron` or `mention` schedule row (including explicit
  `null`) via `PATCH /api/projects/{slug}/agents/{agentId}`** → `422 CONFIG`;
  the transaction writes nothing. *(Implemented — ADR-240.)*
- **`recommended.eventFilters` declared without non-empty `recommended.events`
  (including `{}`), or `taskStatuses` passed on a company event schedule** →
  rejected with `CONFIG` at schema validation. *(Implemented — ADR-240.)*
- **Malformed stored `event_match.filters` (or non-matching narrowed filters
  discovered under `FOR UPDATE`)** → malformed rows refuse without throwing
  (`last_error_code = 'project_event_source_kinds_invalid'` on project rows,
  `'CONFIG'` on company rows); concurrent filter narrowing or in-place
  `triggerType` change skips cleanly under `FOR UPDATE` with no telemetry write.
  *(Implemented — ADR-240.)*

## Implemented: worktree-agent delivery attribution (ADR-134)

**Status: Implemented.** Worktree-backed agent runs install the same mandatory
Run-ID provenance hook as flow and scratch worktrees. Only a promotable agent
with final target delivery evidence joins the project `agent` bucket;
`none`/`repo_read` sessions do not. This reuses the agent promotion substrate
and does not change its launch, policy, or enforcement behavior.

## Human-ask activation and re-trigger (Implemented — ADR-136)

An attached, enabled, non-quarantined platform agent with `hitl:request` may
create a clarification only through the server-derived task/project/agent
identity. The request body contains no run, agent, or project identifiers.
`reTriggerMode='agent'` is the default; `triage` is accepted only for
`core:triager` and maps to its existing `task.triage_requeued` helper.
An [assigned primary question](direct-agent-continuation.md#process-flows)
uses a per-turn `requestKey`. The service confirms checkpoint and retirement
on the owning host, records the workspace evidence and revokes the issuing
token before activating the question in `NeedsInputIdle`. Only verified
checkouts can resume a writable session. A permanent snapshot limit still
allows the owner to record the answer or pursue an eligible new attempt.
The continuation owner suppresses duplicate `task.clarification_answered` launches.
Operational agents checkpoint and resume the same run under the
[operational continuation contract](operational-agent-lifecycle.md#operational-business-question-continuation).

The following termination and re-trigger sequence applies to legacy
code-delivery questions outside the assigned primary path.

```mermaid
sequenceDiagram
    participant A as Agent token
    participant W as Web service
    participant S as Supervisor
    participant D as DB
    A->>W: ask_human(question, FormSchemaV1, mode)
    W->>D: persist pending_termination intent
    W->>S: deleteSession(server-held source session)
    S-->>W: confirmed absent
    W->>D: activate ask + snapshot clarification + source Done
```

The reconciliation sweep retries durable pending termination through the
existing reconciliation path; it does not add a scheduler, environment switch,
poller, or ACP interactivity. A fresh launch supersedes only questions
owned by the predecessor it replaces. An auxiliary launch leaves a parked
primary question answerable. An answer to a legacy ask emits one
target-only `task.clarification_answered` event whose consumer bypasses ordinary
event schedule matching but still applies attachment, enabled, quarantine, and
single-active-run guards.

## Linked artifacts

- Execution-host contract (ADR-166, Implemented): [`execution-hosts.md`](execution-hosts.md) — agent `worktree` / `repo_read` / `none` workspaces adopt as `git_worktree` / `repo_checkout` / `directory` handles, and the idle branch of `sendAgentMessage` mints a `resume` assignment (one shared claim helper, `claimAgentIdleResumeInTransaction`, also serves the HITL agent-idle response and `claimAgentResumeSlot`).
- **Decisions:** [ADR-089](../decisions.md#adr-089-platform-agent-catalog-with-per-agent-runner-and-a-five-source-trigger-model),
  [ADR-090](../decisions.md#adr-090-agent-workspace-axis-with-three-layer-read-only-enforcement-and-quarantine),
  [ADR-106](../decisions.md#adr-106-package-based-platform-agents--package-identity-attachment-gating-optional-flow-enrichment-and-per-agent-runner-policy)
  (package identity, gating, optional-flow, runner policy);
  [ADR-156](../decisions.md#adr-156-cross-project-agent-facade-reach) (Implemented —
  cross-project facade reach, scope subset, agent chain depth),
  [ADR-157](../decisions.md#adr-157-read-only-sibling-repo-context-mounts)
  (Implemented — read-only sibling context mounts);
  [ADR-240](../decisions.md#adr-240-structured-event-match-filters-and-unified-schedule-one-time-and-event-automation-ux)
  (structured `event_match.filters`, package `recommended.eventFilters`, `eventKinds` cap 32); boundary kept from
  ADR-041/043 (materialize-only); policy axes ADR-095/101/102.
- **DB:** [`db/agents-domain.md`](../db/agents-domain.md),
  [`db/runs-domain.md`](../db/runs-domain.md),
  [`database-schema.md`](../database-schema.md) (migrations `0049`/`0050`/`0068`/`0485`).
- **Execution policy:** [`execution-policy.md`](execution-policy.md) (preset + axis
  model, budget terminal path, `*FromSnapshot` resolvers).
- **Triggers:** [`scheduler.md`](scheduler.md) (`agent_tick.dispatcher`),
  [`domain-events.md`](domain-events.md) (`agent_triggers` consumer,
  `task.triage_requeued` emitter), [`run-schedules.md`](run-schedules.md),
  [`agent-mentions.md`](agent-mentions.md) (`trigger_type='mention'` bindings
  and the directed `@<agentId>` summon branch, ADR-151).
- **Agent memory:** [`agent-memory.md`](agent-memory.md) describes the activated project vault and the legacy cutover window.
- **Cross-project + sibling context (Implemented, ADR-155/156/157):**
  [`identity-access.md`](identity-access.md) (the `CROSS_PROJECT_AGENT_SCOPES`
  subset, the `tasks:create` grant, token authority at the cross-project seam),
  [`flow-settings.md`](flow-settings.md) + [`workspaces.md`](workspaces.md) (the
  flow-node declaration and the mount mechanics),
  [`reconciliation-gc.md`](reconciliation-gc.md) (why mounts are out of the
  workspace reconciler's scan scope), [`social-board.md`](social-board.md)
  (cross-project task relations, ADR-155). Planned source:
  `web/lib/agents/cross-project-reach.ts`,
  `web/lib/context-mounts/service.ts`.
- **Tasks surface:** [`tasks.md`](tasks.md) (simple-intent creation, verdict
  columns, `unconfigured`, card pre-launch editing).
- [Public project agents](external-agents-and-schedules.md) cover discovery, reviewed bindings, launch, attempts and authorized retry.
- **External surface:** [`external-operations.md`](external-operations.md) (triage
  + relations ops, agent tokens, MCP tools).
- **HTTP:** [`../api/web.openapi.yaml`](../api/web.openapi.yaml) (admin catalog
  list/read/toggle/un-quarantine/resync, project attach/enable/launch, webhook
  event route, run DTO fields);
  [`../api/supervisor.openapi.yaml`](../api/supervisor.openapi.yaml)
  (`readOnlySession`).
- **Flow binding + agent frontmatter:** [`flow-graph.md`](flow-graph.md) +
  [`../flow-dsl.md`](../flow-dsl.md) (`agent:` node field; agent `.md` frontmatter
  `flow`/`branch_base`/`recommended.executionPolicy`, engine `1.5.0`).
- **Screen:** [`../screens/projects/project-settings-agents.md`](../screens/projects/project-settings-agents.md)
  (project-settings Agents panel — attach/enable, triggers, runner override,
  autoApply/onBudgetBreach, branch base).
- **Source (Implemented):** `web/lib/agents/*` (`definition.ts`, `registry.ts`,
  `effective.ts`, retained facade `launch.ts` plus extracted launch/session/admission
  modules `admission.ts`, `admission-types.ts`, `admission-worktree.ts`,
  `admission-persist.ts`, `session-driver.ts`, `session-retained-turn.ts`,
  `session-consensus-draft.ts`, `session-prompt-assembly.ts`,
  `session-workspace-prep.ts`, `session-consumer.ts`,
  `launch-runtime.ts`, `launch-types.ts`, `execution-binding.ts`,
  `interactive-turns.ts`, `persistent-park.ts`, `prompt-builder.ts`,
  `profile-mcp.ts`, `facade-mcp.ts`, `flow-agent-launch.ts`,
  `external-dispatch-guard.ts`, `workspace-ref.ts`, `workspace-paths.ts`,
  `qualification-policy.ts`, `trigger-source.ts`, `finalization.ts` +
  `finalization/*`; `flow-binding.ts`,
  `project-links.ts`, `triggers.ts`, `company-event-dispatch.ts`,
  `company-event-schedules.ts`, `event-match.ts`, `dirty-watchdog.ts`,
  `tokens.ts`),
  `web/lib/domain-events/event-catalog.ts`,
  `web/lib/packages/attach.ts` (registration wiring, Implemented — ADR-106),
  `web/lib/runs/keepalive-sweeper.ts` (budget terminal),
  `web/lib/scheduler/handlers/agent-tick.ts`, `web/lib/domain-events/consumers.ts`.

## Operational agents

Operational definitions separate kind, execution mode, workspace access and approval policy. The immutable launch and compatibility rules are owned by [operational agents](operational-agents.md); code-delivery defaults are unchanged.

## Designed extension

The [agent activity and qualification contract](agent-activity-history.md) defines the accepted follow-up; current behavior above remains Implemented until its owning phase is qualified.

## Operational preparation recovery (Designed)

Operational continuation uses the frozen Run definition and the durable preparation admission rules in [Agent workspace preparation](agent-preparation.md).

## Direct task assignment (Implemented)

Opt-in project-agent task participation, exclusive target selection, per-attachment concurrency limits, standalone `agent_task` results, writable continuation, and verified routing/automation are owned by [Direct task assignment](direct-task-assignment.md) ([ADR-255](../decisions/adr-255.md)) and its sibling contracts in the [traceability matrix](direct-agent-assignment-traceability.md).
