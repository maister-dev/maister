# Task queue (priority-ordered dependency-draining admission)

**Implemented locally — ADR-121/200.** The [launch admission contract](task-launch-admission.md)
owns immutable decisions, manual/automatic authority and compatibility. Final
combined acceptance and deployed qualification remain separate.

## Purpose

Order and bound eligible task execution under existing Flow/agent capacity pools,
parent limits and operator pause. Queue admission consumes an accepted request;
choosing task configuration alone never authorizes execution.

## Domain entities

- **Task priority** — live `low | normal | high | urgent`, ordered by
  `web/lib/tasks/criticality.ts` (`100/200/300/400`); it is not frozen into
  execution authority.
- **Accepted launch intent** — one immutable request, ordinary task reservation,
  due time and preparation ownership. Held requests retain their reservation.
- **Preparation slot** — reserved under the scheduler lock before Git effects;
  transferred to a bound Pending Run and then its Running slot without double count.
- **Automatic task arm** — current accepted Ready assessment plus independent
  `launchMode=auto`, triaged state and compatible launch intent.
- **Queue settings** — project `edgeDrain` / `maxInFlightAuto` overrides, explicit project opt-in `allowAgentAutoLaunch` (default `false`, never inferred from `edgeDrain`; migration `0560`, [ADR-255](../decisions/adr-255.md) P5), and configured Flow-only manual reserve; `triageConfidence` remains advisory.
- **Pool-scoped C2 claims and shared automatic footprint** (Implemented — [ADR-255](../decisions/adr-255.md) P5, migration `0561`) — `countOutstandingC2Claims(db, pool)` scopes outstanding C2 claims to `flow` or `agent`; `tasks.queue_claim_generation` fences `clearC2Claim` and `sweepStaleQueueClaims` against delayed cleanup after claim replacement on the same task ID; `maxInFlightAuto` counts nonterminal qualified automatic Flow and direct-agent primary work combined (through Review and parking, excluding delegated children and source-owned `serverExecution` work, subtracting own debit once across transfer/resume), while `MAISTER_TASK_QUEUE_AUTO_RESERVE` remains Flow-only.
- **Actionable launch blockers** (Implemented — [ADR-255](../decisions/adr-255.md) P5 `DAR-09`) — `classifyTaskLaunchStatus` (`web/lib/tasks/task-next-action.ts`), Board (`web/lib/queries/board.ts`), Work (`web/lib/queries/work-table.ts`), Task Detail, and Launch Status controls project `assigned_manual_start` (“Assigned · manual start”), `launch_pending` (an active manual request, including V2 source preparation), `automatic_queued`, `paused`, `stale_qualification`, `stale_routing`, `capacity_wait`, and `attachment_capacity_wait` consistently in EN/RU without spurious comments or repeated activity. A repin that removes the assigned agent’s manual trigger marks the route stale while the accepted assessment stays current. Restoring the eligible pin restores the unused automatic arm. An active request stays visible for tracking and authorized cancellation even if new settings prevent a replacement preview. Next directs users to track a pending request, review a paused queue or revisit stale qualification.
- **Pause** — `queuePaused` holds new manual/automatic dispatch and automatic
  continuation until explicitly cleared.
- **Per-attachment concurrency cap** (`agent_project_links.max_concurrent_runs`, Implemented — [ADR-255](../decisions/adr-255.md) P2) — optional positive integer ceiling on concurrent project standalone sessions attributed to one attachment, debited once across `preparing`, uncommitted `run_bound` `Pending`, and live `Running` slots (`web/lib/scheduler/attachment-capacity.ts`). Saturated attachments report `launch_attachment_capacity_wait`, are filtered before bounded candidate windows (`limit(poolCap)` / `limit(100)`), and wake automatically on slot release or limit expansion without preempting live sessions.
- **Resume request** — existing `resumeRequestedAt` FIFO intent for idle work;
  failed-child wake retains its separate owner and cannot answer open HITL.

Persistence is owned by [launch/preparation](../db/task-launch-domain.md) and
[runs](../db/runs-domain.md).

## State machine

Accepted intent state and Run state are distinct; the owning contract carries the
complete state machine. This projection shows queue-to-capacity transfer.

```mermaid
stateDiagram-v2
  [*] --> Queued: Explicit manual or qualified automatic acceptance
  Queued --> Preparing: Current authority + capacity + fenced claim
  Preparing --> BoundPending: Same immutable Run identity bound
  BoundPending --> Running: Revalidate and commit first dispatch
  BoundPending --> Queued: Capacity unavailable, keep linked Run
  Queued --> Held: Changed input/settings or revoked authority
  Preparing --> Held: Proven refusal or exhausted failure budget
  Held --> Cancelled: Explicit cancel or replace original
  Running --> [*]: Existing terminal/idle lifecycle
```

Replacement cancels the original and atomically creates a separately queued
successor; it never changes the original frozen authority.

## Process flows

Qualification publication requests automatic acceptance after commit. The
scheduler and its existing backstop converge on the same durable request.

```mermaid
flowchart TD
  A[Qualification published / scheduler tick] --> B[Check current assessment and automatic arm]
  B --> C[enqueueQualifiedAutomaticTaskLaunch]
  C --> D[Existing reservation or one keyed accepted intent]
  D --> E[Scheduler capacity lock and task reservation]
  E --> F{Eligible capacity and source limits?}
  F -- no --> G[Remain queued, no Git or model effect]
  F -- yes --> H[Claim immutable preparation identity]
  H --> I[Owned workspace preparation outside SQL]
  I --> J[Atomic Run binding and first-dispatch revalidation]
```

`promoteNextPending`, `claimTaskLaunchIntent` and `tryStartRun` share the scheduler
capacity lock. `countLiveRuns` includes preparing intents and bound Pending
reservations; the candidate's own reservation is subtracted once. Qualified task
drain also applies manual reserve and per-project automatic share. Explicit
scheduled/evaluation/agent-source operations keep their source limits and global
pool cap; they do not become the C2 task-drain policy merely because their basis
is automatic. Parent-created work additionally uses the existing fanout/depth/tree
budget. [Admission](task-launch-admission.md) owns this source matrix.

The existing `auto-launch-triaged` backstop and `runSystemSweep` reconcile accepted
requests. No client polling or second execution engine is introduced. Priority,
FIFO and relation readiness still select work; acceptance, preparation and model
execution remain different outcomes.

### Autonomous accepted-request service (Implemented)

The [durable launch worker](task-launch-admission.md#durable-launch-worker-implemented)
serves one Flow and one Agent slot under the existing web worker runtime.
Advisory pool wakes and startup/database-deadline reconciliation call the same
shared scheduler; they cannot promote a selected intent ahead of eligible work
or bypass its authority. Expired preparation and bound-but-undispatched requests
remain recoverable without an HTTP callback or cron tick. The existing scheduler
and host backstops retain their responsibilities.

Local queue, restart and combined browser qualification are recorded with the
[launch contract](task-launch-admission.md#durable-launch-worker-implemented).
Hosted and production acceptance remain separate.
Required combined acceptance uses real PostgreSQL/Git fixtures: a busy owned
repository released after acceptance and several rapid acceptances progress without HTTP `after` or
cron; restart discovers expired preparation and bound-undispatched work; blocked
work in either pool does not starve its other eligible candidates or the other
pool. Repeated wakes and competing worker instances preserve one binding and
first dispatch. A no-progress pass waits, and stop admits no new claim while
joining active shared dispatch without an independent lease release. Existing
authorization, cap, retry and fencing assertions remain required.

## Expectations

- **TQ-01:** Ordinary repeated/competing manual and automatic requests cannot
  duplicate delivery, enforced by the task reservation lock, active partial
  unique index and principal/project/operation/key payload comparison.
- **TQ-02:** Capacity includes pre-run preparation and actual execution exactly
  once, enforced by scheduler-lock accounting and first-dispatch transfer.
- **TQ-03:** Automatic task drain requires current accepted qualification and its
  independent arm, enforced by `armedAutomaticTaskLaunchBasis` and frozen
  dispatch checks. A manual decision never arms future revisions.
- **TQ-04:** Input/settings changes before dispatch hold the original request,
  enforced by queued-edit locks and current semantic/settings/runner checks.
- **TQ-05:** Queue pause, blockers, target availability, workspace isolation,
  Flow gates and current authority remain effective, enforced by common admission
  and dispatch paths rather than a button state.
- **TQ-06:** Capacity/ownership contention consumes no genuine failure attempt;
  bounded preparation failures retain their cause, enforced by intent attempts,
  due times and typed hold reasons. Qualification findings are not rewritten.
- **TQ-07:** Historical v1 occupancy, already-running work and continuation remain
  protected. Old incomplete pre-dispatch input is held rather than reconstructed;
  migration guards and the common dispatch reader enforce that compatibility.

- Eligible work uses the shared criticality dictionary and deterministic class/FIFO
  ordering, enforced by `admission-selector.ts` and the scheduler candidate sorter.
  Priority cannot override a blocker, pause, capacity limit or missing authority;
  confidence is read by the Observatory, not routing.
- Automatic drain intents rank as `C2` (below manual `C1` requests at equal
  priority), and `edgeDrain=false` pauses both fresh C2 task-drain selection
  (both Flow and direct-agent pools in production `auto-launch-triaged` and
  `promoteNextPending`) and queued automatic drain intents (`acceptedInPool` and
  `tryStartRun`), while manual `C1` work, already-bound non-auto Pending work,
  and explicit idle continuation (`C3`) retain their cap-safe paths. The
  scheduler, `resumeRun` and agent idle-resume checks enforce the same pool cap.
  A new idle claim competes against eligible work by live priority, with
  C3 before C1 before C2 at equal priority and FIFO within a class. A live
  session continuing in its existing slot needs no new claim.
- The project queue editor submits its original `expectedTaskQueueSettings`
  alongside the replacement. A conflicting save returns 409
  `task_queue_settings_changed` before any setting or armed task changes.
  Reloading discards the draft. Turning off automatic agent launch disarms
  waiting agent tasks. Turning it back on requires a fresh arm.
- When automatic drain pauses, reconciliation releases an undispatched
  retained host reservation once no attempted command or session owns it.
  The same Pending Run, preparation and selected host remain pinned.
  A retry needs fresh capacity on that host before it can continue.
- Gating relation writes cannot create a new cycle, enforced by the relation
  service's transaction/advisory lock and cycle check. Existing mutually blocked
  work remains visible and requires explicit relation repair.

## Edge cases

- Invalid priority/confidence values refuse through the shared field mapper and
  database CHECKs; the configured queue settings are validated independently.
- No free slot: retain the accepted request; a Run may not exist yet. A bound
  Pending Run can return to queued ownership without a new attempt or workspace.
- Parent fanout full: keep the child queued with `launch_parent_capacity_wait`,
  before allocation, without consuming the preparation failure budget.
- Attachment concurrency limit full: keep queued work with
  `launch_attachment_capacity_wait` without preempting live work; per-pool
  reconciliation (`reconcileTaskLaunchIntents`) and the per-pool launch worker
  (`readPoolWork`) filter saturated attachments so blocked rows in the `agent`
  pool never starve the `flow` pool or unsaturated peer attachments. Expired
  `preparing` leases return cleanly to `queued` without clearing an unverified
  host owner, and non-capacity preparation errors advance with bounded retries
  and exponential backoff.
- Current assessment/evidence stale: automatic launch refuses or holds;
  authorized manual admission remains independent of qualification.
- Lost acceptance response: replay the exact key/body; changing payload with the
  same key conflicts. A receipt is not a successful execution.
- Stale worker, expired lease or restart: re-entry retains the exact allocation;
  current durable claims and physical exclusion prevent unsafe recreation/cleanup.
- Existing `queue_claimed_at` values remain compatibility/reconciliation facts
  for historical C2 owners; they are not a manual grant or an alternative current
  task-launch reservation.

## Pending wait continuations (Implemented)

Use queued-at time and the existing priority pools, while retaining the original run start for accounting. Both Pending-to-Running entry points hold the scheduler lock before cap counting and recheck the stop fence, host, workspace, project and sibling constraints.

See [the governing contract](waits.md).

## Linked artifacts

- [Launch admission](task-launch-admission.md), [preparation](agent-preparation.md),
  [qualification](task-qualification.md), [scheduler](scheduler.md).
- Sources: `web/lib/tasks/launch-automatic-enqueue.ts`, `launch-dispatch-claim.ts`,
  `launch-capacity.ts`, `web/lib/scheduler.ts`, `web/lib/scheduler/c2-eligibility.ts`,
  `web/lib/scheduler/handlers/auto-launch-triaged.ts`.
- Real behavior coverage: `web/lib/tasks/__tests__/launch-intent.integration.test.ts`,
  `web/lib/scheduler/__tests__/tick.integration.test.ts`,
  `web/e2e/task-launch-gating.spec.ts`.
- [Queue configuration](../configuration.md), [Web API](../api/web.openapi.yaml),
  [external API](../api/external/operations.openapi.yaml),
  [relations](social-board.md) and [HITL](hitl.md).
