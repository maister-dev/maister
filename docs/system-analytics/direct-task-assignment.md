# Direct task assignment

**Status:** Implemented ([ADR-255](../decisions/adr-255.md); P1–P2 complete). The [traceability matrix](direct-agent-assignment-traceability.md) maps every `DTA-*` requirement and `EDGE-DTA-*` edge case to its enforcing tasks and primary tests.

## Purpose

Define how a project task exclusively targets either a Flow or an opted-in attached project agent, how an authorized launch binds exactly one authoritative primary Run without turning helper or triage Runs into executors, how task projections and attention streams stay disclosure-safe, and how per-attachment concurrency limits share capacity fairly across manual, queued, trigger, and resumed work.

## Domain entities

- **Execution target** (`tasks.flow_id`, `tasks.assigned_agent_link_id`, `tasks.target_revision`, `tasks.target_source`): mutually exclusive or both-null project-scoped selector (`{ kind: "unassigned" | "flow" | "agent" }`) with compound same-project FKs to `flows(project_id, id)` and `agent_project_links(project_id, id)` and monotonic `target_revision`. See [task launch ERD](../db/task-launch-domain.md) and [agents ERD](../db/agents-domain.md).
- **Attachment participation & capacity settings** (`agent_project_links`): opt-in `task_participation` (`off | manual | automatic`, default `off`), optional positive integer `max_concurrent_runs`, and `link_revision` separate from `schedules_revision`.
- **Execution witness** (`task_launch_requests`, `task_launch_intents`, `runs`): versioned, immutable server-owned record capturing `execution_role` (`primary | auxiliary`), target identity, `target_revision`, semantic input revision, `taskAgentAttachmentDigest`, and optional predecessor reference.
- **Primary attempt identity** (`runs.execution_role`, `runs.primary_attempt_number`): write-once stamp copied from `preparationIdentity.taskAttemptNumber` on newly bound primary Runs, protected by a partial unique index on `(task_id, primary_attempt_number)` while keeping `tasks.attempt_number` as the monotonic high-water mark.
- **Writer capability fence** (`maister.direct_task_assignment_writer = 'v1'`): PostgreSQL session GUC paired with `maister.task_launch_writer = 'v3'` in `web/lib/db/writer-capability.ts` to block legacy v3-only binaries from writing new target, link-participation, or primary-witness states.

## State machine

The diagram shows the durable progression of a task's execution target and primary attempt ownership from assignment through binding, review, reopen, and completion.

```mermaid
stateDiagram-v2
    [*] --> Unassigned : "create task without target"
    [*] --> AssignedAgent : "create with eligible attachment"
    [*] --> AssignedFlow : "create with project Flow"
    Unassigned --> AssignedAgent : "explicit user select"
    Unassigned --> AssignedFlow : "explicit user select"
    AssignedAgent --> Unassigned : "explicit clear (no live owner)"
    AssignedFlow --> Unassigned : "explicit clear (no live owner)"
    AssignedAgent --> QueuedPrimary : "authorized launch (expected target_revision)"
    QueuedPrimary --> BoundPrimary : "fenced claim + primary_attempt_number"
    BoundPrimary --> ReviewOwner : "clean worktree / non-code review"
    BoundPrimary --> RetryableBacklog : "Failed or Abandoned primary"
    ReviewOwner --> DoneTask : "verified delivery or human acceptance"
    ReviewOwner --> QueuedPrimary : "return for corrections (supersedes Review)"
    DoneTask --> ReviewOwner : "authorized reopen (holds reservation)"
    DoneTask --> QueuedPrimary : "return for corrections (reopens Done to InFlight)"
    RetryableBacklog --> AssignedFlow : "protected reassign (clears old arm)"
    RetryableBacklog --> AssignedAgent : "protected reassign (clears old arm)"
```

## Process flows

The diagram shows the P1 manual assignment, preview, fenced binding, and reviewed delivery sequence across browser/external APIs, PostgreSQL, scheduler, and execution host.

```mermaid
sequenceDiagram
    participant U as Authorized user
    participant W as Web control plane
    participant D as PostgreSQL
    participant S as Scheduler and host
    U->>W: Create or patch task with executionTarget and expectedRevision
    W->>D: Lock task and verify same-project eligible attachment
    D-->>W: Commit target_revision bump and assignment activity
    U->>W: Preview and launch assigned target with expectedTargetRevision
    W->>D: Lock reservation, freeze digest and witness, persist intent
    D-->>U: Immutable TaskLaunchReceiptV2
    S->>D: Claim capacity (pool + link + host), bind primary Run once
    S->>S: Execute standalone session and emit agent_task result
    U->>W: Review diff and checks, promote, complete task
    W->>D: Lock reservation and verify current primary delivery evidence
```

### Assignment wire contract and refusal matrix (Implemented)

An ordinary V2 Flow request and its promoted intent freeze the same canonical
Flow ID and effective target and input revisions. A one-shot Flow on an
explicitly unassigned task leaves the task unassigned. Saving a different Flow
advances the target revision when the source is verified. Both paths produce
a primary attempt.

Only revision zero can use unstamped historical Flow evidence for manual
completion, completion after merge or reopen. Reassignment invalidates that
evidence even if the original target is later restored. A reopened Flow in
Review blocks ordinary launch reservations even when its original Run predates
launch intents.

| Surface | Positive contract | Legacy compatibility | Key refusals and redaction |
| --- | --- | --- | --- |
| `POST /api/projects/{slug}/tasks` and `POST /api/v1/ext/projects/{slug}/tasks` | Both accept an optional `executionTarget` (`unassigned \| flow \| agent`). Session creation returns `taskId`, `number` and `taskKey`. Public token creation returns `taskId` and the bound `source` when supplied. | A legacy `flowId` may replace the selector. [External operations](../api/external/operations.openapi.yaml) describes the separate Librarian receipt. | Both refuse revision guards and mixed aliases with `422 CONFIG`. Explicit external targets require a user-backed token with exact `tasks:create` and live project authority. |
| `PATCH/PUT /api/projects/{slug}/tasks/{number}` | Both accept `executionTarget` and optional `expectedRevision` and `expectedTargetRevision`. Both return `ok`, `revision`, `targetRevision` and `executionTarget`. | Legacy `PUT` with `flowId: null` preserves an assigned agent. An explicit clear uses `executionTarget.kind=unassigned`. | Mixed aliases or a Flow runner for an agent return `422 CONFIG`. A stale revision, changed target or active owner returns `409 CONFLICT`. An ineligible target returns `422 PRECONDITION`. |
| `GET/PATCH /api/v1/ext/projects/{slug}/tasks/{taskId}` | Both return the task projection including `executionTarget`, `targetRevision`, `targetSource` and `latestPrimaryRunId`. PATCH accepts title, prompt and target edits with optional task and target revision guards. | `latestRunId` retains its legacy meaning. External PATCH accepts only `executionTarget` for assignment edits. | Explicit target writes require a user-backed token with exact `tasks:update` and live project authority. Refusals hide private project and attachment identifiers. |
| `GET/PATCH/DELETE /api/projects/{slug}/agents[/{agentId}]` | Resolve qualified agent to one authorized `agent_project_links` row; return attachment identity and participation. The settings page reads origins, eligibility and assignment counts from its authorized server projection and applies reviewed edits/detachments. | Existing links default to `taskParticipation: "off"` and `maxConcurrentRuns: null`. | `409 CONFLICT` (`agent_binding_changed`, `agent_detach_assigned_tasks_exist`, `agent_detach_active_owner`); `422 PRECONDITION` (`target_ineligible`); `422 CONFIG` on invalid participation, cap, skills, or tool authority. Never echo credentials, env values, or raw host paths. |
| `GET /api/v1/ext/projects/{slug}/agents[/{agentId}]`, `POST .../binding/preview`, `PATCH/PUT .../binding`, `POST .../binding/detach`, `POST .../preflight` | External bearer surface for inspecting bindings, computing detach/config impact previews, applying reviewed attachment updates, detaching links, and running launch preflight under explicit `agents:*` scopes. | Preserves existing attachment identity and defaults (`taskParticipation: "off"`, `maxConcurrentRuns: null`). | `409 CONFLICT` (`agent_binding_changed`, `agent_detach_assigned_tasks_exist`, `agent_detach_active_owner`); `422 PRECONDITION` (`target_ineligible`). Never echo credentials, env values, or raw host paths. |
| `POST/GET /api/task-launch-intents`, `/api/runs/launch-options`, `/api/projects/{slug}/agents/{agentId}/launch` | Browser/ext task launch freezes `executionWitness` (`primary`) from server-derived operation and locked task; helper `/agents/{agentId}/launch` always stamps `auxiliary`. | Existing Flow and v1/v2 launch envelopes remain readable; `TaskRunLaunchOptionsResponse.task.flowId` remains nullable. | `422 PRECONDITION` (`target_ineligible`), `CONFIG` (`execution_target_runner_forbidden`); `409 CONFLICT` (`assignment_changed`, `launch_settings_changed`, `concurrent_primary_agent_forbidden`); `400 CONFIG` on caller-supplied role. |
| `POST /api/projects/{slug}/tasks/{number}/complete`, `POST /api/runs/{runId}/reopen`, `PATCH /api/runs/{runId}/delivery-policy` | Complete verifies current primary Run, valid `agent_task` result, and delivery/merge proof; reopen requires no competing reservation and bumps `tasks.revision`; `delivery-policy` handles `switch_to_manual` and primary-only `set_task_resolution` (`resolvesTask`). | Unstamped historical Flow tasks retain legacy completion/reopen semantics while target is unchanged. | `409 CONFLICT` (`competing_reservation`, `superseded_by_newer_attempt`, `reopen_superseded_by_newer_attempt`, `assignment_changed`, `evidence_changed`, `delivery_already_started`, `superseded_attempt_cannot_resolve_task`); `409 PRECONDITION` on incomplete results (`result_not_complete`) or ineligible resolution targets (`run_has_no_task`, `auxiliary_run_cannot_resolve_task`, `task_resolution_unavailable`). |
| `GET /api/attention/stream` (`attention-stream.asyncapi.yaml`) | Emits content-free invalidation tick on target-only task edits and participation/disable link changes for authorized project readers. | Preserves existing closed `AttentionTickEvent` spine and `web-runs.asyncapi.yaml` cursor replay. | Suppresses events for unauthorized/revoked readers; never carries prompt, diff, or link-config bodies. |

Session writes require same-origin requests. Bearer endpoints retain their
credential and project grants. Board and Task Detail suppress relation
counterparts outside the reader’s visible projects. For verification, an
observed artifact proves a record exists. A reported pass or failure is an
agent claim and must remain labeled with its source through acceptance.

### Canonical lock order and logging contract

Acquire the scheduler advisory lock only for capacity work, and acquire any launch request-key lock (`1818326382`) before row locks. Never acquire the scheduler lock while holding a project, task, HITL or link lock.

- Follow the unified canonical lock order across all project, task, launch, agent, package and Run writers: `projects` (in the final required strength: `FOR SHARE`, `FOR NO KEY UPDATE`, or `FOR UPDATE`, sorted by `id` when multi-project) `->` `[parent]` `->` `lockTaskLaunchReservation` (`1818326383`, sorted `taskIds` ascending) `->` `[workspaces (ORDER BY id)]` `->` `runs (ORDER BY id FOR UPDATE)` `[-> execution_hosts]` `->` `execution_assignments` / `task_launch_intents` / `task_launch_requests` / `hitl_requests` `->` `tasks (ORDER BY id FOR UPDATE)` `->` `agents` / package attachments / installs `->` `agent_project_links (ORDER BY id)` `->` `agent_schedules (ORDER BY id)`.
- Reopen, correction handoff, rework claim and delivery finalization lock the retained workspace before its Run, matching promotion, hold and delivery-policy writers. First dispatch locks the project for shared access before the Run and locks the task before the attachment for shared access, rechecking authorization in the transaction that records the first effect.
- For detach, disarm (`updateAgentLink`, `PATCH /settings`), and package member removal (`deleteMemberEnablements`), lock `projects` first (`FOR NO KEY UPDATE` or `FOR UPDATE`), then reserve the sorted set of affected tasks (`lockTaskLaunchReservation`), then lock affected Runs (`ORDER BY id FOR UPDATE`), intents/requests, tasks (`ORDER BY id FOR UPDATE`), and `agent_project_links` (`ORDER BY id FOR UPDATE`) last, then recheck impact. A changed set requires a new review.

Log structured safe correlation IDs (`projectId`, `taskId`, `targetRevision`, `linkId`, `requestId`, `intentId`, `runId`, `primaryAttemptNumber`, `reason`) via existing Pino loggers. Never log prompts, answers, credentials, raw config, Git URLs, or runtime paths.

The [assignment witness](../db/project-agent-conversations.md#assignment-evidence) records each agent side before a link disappears. [Work history](project-agent-work-history.md) reads those facts separately from primary responsibility and acceptance.

### Target eligibility and auxiliary role isolation (Implemented)

- **Workspace-free manual execution:** A manual agent with `workspace=none` needs a permitted host and runner and can proceed on a host without Git resolution. Automatic qualification evidence still requires verification of its repository revision.
- **Auxiliary helper isolation and replacement:** A helper retains its `auxiliary` role across preview, acceptance, source verification, replacement, retry, and budget restart — including an explicit standalone agent launched on a task without an agent assignment. V1 and V2 replacement compare the locked predecessor with the resolved successor and refuse a role change with `launch_state_changed`. A helper may differ from the assigned target; launch authority comes from the server and predecessor witness even when both roles use the same attachment.
- **Placement and degraded preview tracking:** Legacy Flow previews offer direct hosts only, whereas versioned placement enables enrolled host choices. If a required MCP disconnects or a selected skill changes after acceptance, an authorized Board viewer can still track and cancel the existing reservation while preview returns `settingsToken: null` until settings are eligible again.

## Expectations

- **DTA-01:** Forward-only PostgreSQL schema and canonical SQL guards enforce `maister.direct_task_assignment_writer = 'v1'` alongside `v3`, add `UNIQUE (project_id, id)` on `flows` and `agent_project_links`, bind `tasks(project_id, assigned_agent_link_id)` and `tasks(project_id, flow_id)` with mutual exclusion and deferred `NO ACTION` link-deletion checks, store immutable primary execution witnesses, and enforce partial unique `(task_id, primary_attempt_number)` across populated upgrades.
- **DTA-02:** A shared target-eligibility projection (`tasks/execution-target.ts`) evaluates enabled trusted project links with compatible enabled pins, finite `mode=session`, `kind=code_delivery`, no Flow binding, manual trigger, a source resolvable without a triggering event (excluding `workspace_ref: trigger`), permitted risk, eligible workspace (`worktree` for code-delivery obligations; `repo_read` or `none` for frozen non-code report obligations per `DAD-09`), and supported runner/host identically across picker, write, preview, settings review/restore, detach impact, and first dispatch, excluding qualifiers, operational, specialist-only, shared, installation, and `mode=subagent` links.
- **DTA-03:** Browser POST, PATCH and PUT recheck the active account and current project write grant in the mutation transaction after taking the allocation or edit locks. Loss of authority returns `403` without consuming a task number, invalidating an arm or emitting activity. Explicit task target create, patch, clear, and protected reassignment mutate `tasks.flow_id`, `tasks.assigned_agent_link_id`, `tasks.target_revision`, and `tasks.target_source` atomically under lock with one assignment activity row, invalidate stale arms/routing on reassignment, hold changed pre-dispatch work, refuse active owners, and reject mixed aliases, stale revisions, and Flow runner fields on agent targets. An ordinary interactive launch that persists a different Flow applies the same invalidation. It clears `launch_mode`, `launch_armed_at`, `queue_claimed_at` and the old `triaged` stamp while preserving independent holds. Switching back to the original Flow cannot reactivate cancelled automatic work.
- **DTA-04:** Browser, external REST, and MCP task-assignment endpoints distinguish task numbers from internal IDs, require user-backed `P`/`U` credentials with exact non-wildcard `tasks:create` or `tasks:update` scopes and project authority for explicit target edits, preserve legacy Flow payloads and `PUT` non-clearing semantics, and round-trip idempotent operation replay and typed conflicts without leaking private fields.
- **DTA-05:** Assigned task-launch preview, acceptance, and first dispatch compare target, `target_revision`, link, `taskAgentAttachmentDigest` (covering participation, prompt origin/hash, additional MCP identities, and memory write policy), `agentTaskLaunchCapabilityDigest` (including effective MCP binding, overlay and package scope revisions), and isolation authority witness before reservation and dispatch, rejecting pre-accept drift, holding incompatible accepted intents, and preserving auxiliary helper launch separation.
- **DTA-06:** Binding an assigned primary Run stamps server-derived `execution_role = 'primary'` and allocated `primary_attempt_number` once, advances the task to `InFlight` with one launch activity row, keeps helper/triage/trigger launches strictly `auxiliary` across launch/replace/retry/budget-restart, limits task-wide question cancellation to superseded owners, surfaces adapter question support in preview, and refuses any primary question lacking a `requestKey` before creating a checkpoint or interrupting the active session.
- **DTA-07:** One shared primary selector (`tasks/primary-execution.ts`) chooses the highest stamped `primary_attempt_number` (falling back to historical Flow ordering only for unstamped legacy history) across launchability, next-action, reopen, budget restart, and retry authority, keeping `runs/recover.ts` Flow-only and requiring explicit linked retries for terminal agents.
- **DTA-08:** Board, New Task, Project Settings Agents, Task Detail, and Work surfaces present one grouped Execution Target picker (EN/RU), launch confirmation with one-shot runner preview, primary attempt history separated from auxiliary runs, and zero routine start/finish comments while preserving accessible HeroUI controls and stale-edit feedback.
- **DTA-09:** Scoped task target edits and relevant `agent_project_links` changes (disable, participation, capacity) trigger content-free attention SSE refresh on authorized open pages even when board status and counters remain unchanged, keeping cursor-replayed Run streams separate and suppressing unauthorized disclosures.
- **DTA-10:** Administrators can configure an optional positive integer `max_concurrent_runs` per `agent_project_links` row without preempting running sessions, conservatively counting legacy unstamped in-flight project sessions against their matching link until settlement without relabeling historical rows.
- **DTA-11:** Scheduler, launch dispatch, and host capacity accounting debit each owning attachment exactly once across preparing, bound uncommitted `Pending`, and `Running` states, check pool and attachment ceilings before pinning physical host slots on taskless/trigger paths, and release debits cleanly on terminalization or preparation failure.
- **DTA-12:** Queue promotion, interactive turns, permission handoff, and idle resume filter saturated attachments before bounded candidate limits, preserve priority descending and C3-before-C1-before-C2 ordering, recheck Run locks before host capacity inside the claim savepoint, and leave zero leaked claims or blocked peers when a host or link is full. A fresh or accepted task with no eligible placement consumes no hypothetical pool or attachment capacity. An already reserved Pending owner still competes for a pool slot. A private turn can displace a Flow from the last shared host slot only after successful preflight outside the scheduler lock and reselection under the lock.

## Edge cases

- **EDGE-DTA-01:** `readBoard`-only viewers, revoked principals, and cross-project tokens receive safe status only and never see `readRepoFiles`-gated `agent_task` results, diffs, or hidden identifiers across `run-detail-loader`, `peek-read-model`, `run-result-dto`, `retained-result`, `librarian/view`, `spaces`, `work-overview`, `board`, and `work-table`, while workspace-free and detached-pin historical runs remain safely readable. (`UNAUTHORIZED`, `NOT_FOUND`)
- **EDGE-DTA-02:** Reconciliation and queue sweeps (`tasks/launch-dispatch.ts`, `scheduler/system-sweeps.ts`) rotate past saturated attachments and poisoned intents with bounded per-intent retry backoff so a full page of blocked rows in one pool cannot starve eligible peers in another pool or across agents. (`CONFLICT`, `PRECONDITION`)
- **EDGE-DTA-03:** Raw SQL inserts or updates under a `v3`-only writer session, forged `execution_role = 'primary'` or `primary_attempt_number` without a matching `task_launch_intent_id`, caller-supplied roles, unclaimed coherent-looking witnesses, and `concurrent` reservation lanes on primary agent intents are rejected by database constraints and triggers before committing. (`CONFIG`, `CONFLICT`)
- **EDGE-DTA-04:** A reopened current primary Run in `Review` (whose launch intent is already `settled`) actively blocks competing ordinary launches, reassignments, and concurrent completions under `lockTaskLaunchReservation`, while a stale reopen racing a newer reservation, promotion, or confirmed merge fails with `CONFLICT` and rolls back only its own workspace revival. (`CONFLICT`, `PRECONDITION`)

## Linked artifacts

- [ADR-255](../decisions/adr-255.md) · [ADR-018](../decisions/adr-018.md) · [ADR-089](../decisions/adr-089.md) · [ADR-119](../decisions/adr-119.md) · [ADR-200](../decisions/adr-200.md) · [ADR-207](../decisions/adr-207.md) · [ADR-248](../decisions/adr-248.md)
- [Traceability matrix](direct-agent-assignment-traceability.md) · [Implementation plan](../../.ai-factory/plans/feature-direct-task-assignment-to-project-agents.md)
- [Tasks](tasks.md) · [Agents](agents.md) · [Runs](runs.md) · [Task launch admission](task-launch-admission.md) · [Scheduler](scheduler.md) · [Attention](attention.md)
- [Agents ERD](../db/agents-domain.md) · [Runs ERD](../db/runs-domain.md) · [Task launch ERD](../db/task-launch-domain.md) · [Consolidated ERD](../db/erd.dbml)
- [Web OpenAPI](../api/web.openapi.yaml) · [External Operations OpenAPI](../api/external/operations.openapi.yaml) · [Attention Stream AsyncAPI](../api/async/attention-stream.asyncapi.yaml) · [Web Runs AsyncAPI](../api/async/web-runs.asyncapi.yaml)
