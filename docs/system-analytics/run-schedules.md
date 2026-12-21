# Run schedules domain

## Purpose

This domain (**Implemented — ADR-071**) covers user-facing recurring schedules: a
per-project, member-gated `run_schedules` row that launches a REAL Flow run
for its task on a cron expression (5-field, IANA timezone) with an overlap
policy (`skip | queue_one | start_anyway`), pause/resume, trigger-now, and
last-fire feedback. Fires are driven by the EXISTING polymorphic scheduler tick
through ONE seeded dispatcher job — no second clock, no new timer, no cap
change. The boundary excludes `agent_tick` scheduling (E4), event/webhook
triggers, and flow-target schedules that mint a task per fire (Phase 2).

## Domain entities

- **Run schedule** (`run_schedules`, Implemented) — durable per-project
  schedule: target task, `cron_expr` + `timezone`, `overlap_policy`,
  `enabled`, precomputed `next_fire_at`, non-stacking `queue_one_pending`
  catch-up flag, and last-fire feedback (`last_fired_at`,
  `last_fire_outcome`, `last_fire_error`, `last_run_id`). ERD:
  [`../db/scheduler-domain.md`](../db/scheduler-domain.md).
- **Schedule dispatcher job** (`scheduler_jobs` row `run_schedule.dispatcher`,
  Implemented) — the ONE seeded engine job (`job_kind = 'run_schedule'`,
  60s cadence, budget 1, `max_failures` 3) whose handler claims due schedule
  rows. Disabling it on `/admin/scheduler` is the global kill switch.
- **Fire** — one dispatch decision for one schedule row: either a launch
  through `launchRun` (one `runs` row + workspace + worktree, attempt N+1)
  or a recorded skip/queue outcome. Outcome enum: `launched | queued_pending
| catchup_queued | skipped_task_busy | skipped_cap |
skipped_target_terminal | skipped_crashed | launch_failed |
incompatible_disabled | dispatching`,
  plus `skipped_blocked` (Implemented, ADR-078 — task has open relation
  blockers), `skipped_unconfigured` (Implemented, ADR-089 — the task
  has no flow yet; simple-intent tasks await a triage verdict or a human
  filling the launch fields), `skipped_flagged` (Implemented, ADR-112 — a
  triage-held task is not eligible for unattended execution), and
  `skipped_clarification_pending` (Implemented — task has an open clarification
  awaiting a human answer).
- **Launchability classifier** (`classifyTaskLaunchability`, Implemented) —
  shared single source of truth for "can this task launch", encoding the
  board retry rule (latest run `Failed | Abandoned` → launchable, attempt
  N+1). Used by `launchRun` itself and by the dispatcher's policy decision.
- **Automations tab** (project board `?tab=automations`, Implemented, ADR-139) —
  the aggregate view for `readBoard`, including the existing recurring
  `manageSchedules` affordances (member). `?tab=schedules` remains a
  compatibility alias.
- **Admin Scheduler unified view & global-admin CRUD** (`/admin/scheduler`,
  Implemented — ADR-241) — global-admin management of active-project
  `run_schedules` alongside non-singleton engine jobs and read-only one-time
  launches. Global admins filter by type, project, kind, and state; create,
  edit, enable/disable, or delete project task schedules via dedicated
  `/api/admin/run-schedules*` endpoints (`requireGlobalRole("admin")`,
  delegating to the canonical `run-schedules` service without relaxing
  project-member RBAC on `/api/projects/{slug}/schedules*`); and follow links
  to `/runs/{lastRunId}` or `/projects/{slug}?tab=automations`.
- **Schedule builder & presets** (project Automations tab, Implemented — ADR-240) —
  guided Variant A visual builder (`Interval · Daily · Weekly · Monthly · Cron`)
  backed by a pure client-safe preview helper (`web/lib/run-schedules/cron-builder.ts`)
  tested for next-fire parity against `web/lib/run-schedules/cron.ts`. The builder
  writes the same 5-field `cron_expr` string as manual input, preserves exotic
  expressions verbatim in the `Cron` tab, and does not change dispatch semantics.
  `croner` remains imported exclusively by `web/lib/run-schedules/cron.ts`.

## State machine

A schedule row has one persisted axis (`enabled`) plus the per-fire decision
applied every dispatcher tick while it is enabled and due.

```mermaid
stateDiagram-v2
    [*] --> Active: POST create<br/>next_fire_at precomputed
    Active --> Paused: PATCH enabled=false<br/>clears queue_one_pending
    Active --> Paused: structured graph-only incompatibility<br/>clears queue_one_pending
    Paused --> Active: PATCH enabled=true<br/>recompute next_fire_at from now
    Active --> Active: tick fire decision<br/>(launch or skip or queue)
    Paused --> Paused: trigger-now allowed<br/>(explicit user intent)
    Active --> [*]: DELETE (hard)
    Paused --> [*]: DELETE (hard)
```

The per-fire decision (overlap policy × blocked dimensions, in precedence
order) is the DQ7 matrix:

| Condition (precedence order)                                   | `skip`                    | `queue_one`                                                         | `start_anyway`                                                                                                                     |
| -------------------------------------------------------------- | ------------------------- | ------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------- |
| `target_terminal` (task or latest run Done, task Abandoned)    | `skipped_target_terminal` | `skipped_target_terminal` (no flag)                                 | `skipped_target_terminal`                                                                                                          |
| `crashed` (latest run Crashed — owes recover/discard)          | `skipped_crashed`         | `skipped_crashed` (no flag)                                         | `skipped_crashed`                                                                                                                  |
| `busy` (active run on the task)                                | `skipped_task_busy`       | flag + `catchup_queued`                                             | `skipped_task_busy` — a second concurrent run per task is structurally impossible; `start_anyway` overrides only the CAP dimension |
| `flagged` (triage-held task)                                   | `skipped_flagged`         | `skipped_flagged` (existing flag kept)                              | `skipped_flagged` — a human must clear the hold first                                                                              |
| `blocked` (Implemented, ADR-078 — open relation blockers)      | `skipped_blocked`         | `skipped_blocked` (existing flag kept — fires once unblocked)       | `skipped_blocked` — relations gate launching under every policy                                                                    |
| `unconfigured` (Implemented, ADR-089 — task has no flow) | `skipped_unconfigured`    | `skipped_unconfigured` (existing flag kept — fires once configured) | `skipped_unconfigured` — a flowless task cannot launch under any policy                                                            |
| cap full (task launchable)                                     | `skipped_cap`             | flag + `catchup_queued`                                             | `launchRun` → run lands `Pending` + queue position (`queued_pending`)                                                              |
| free                                                           | launch                    | launch (+ clear flag)                                               | launch                                                                                                                             |

### Classifier split for manual relaunch (Implemented, ADR-087)

Schedules keep their conservative classifier intent even though manual
"Run again" allows `Done`, `Review`, and `Crashed` targets. A schedule fire is
automation, not an explicit human retry click:

- `target_terminal` (`Done` task/latest run or task `Abandoned`) still records
  `skipped_target_terminal` and clears any queued catch-up.
- `crashed` still records `skipped_crashed` and keeps an existing
  `queue_one_pending` flag, because the run owes a recover/discard or an
  explicit manual relaunch.
- `Review` remains `busy` for schedule dispatch unless a future ADR opts
  schedules into review replays. This prevents a schedule from spawning a new
  attempt while a human is reviewing or promoting the previous one.
- Relation blockers continue to gate every policy and never create a run.

Implementation may share helper code with manual launchability, but the
schedule-facing API must expose the schedule intent explicitly so future manual
states cannot silently change the overlap matrix.

## Process flows

### Project Automations compatibility (Implemented)

The one-time task-launch intent is a distinct
`scheduled_task_launches` domain shown with recurring rows in the project
Automations aggregate. It reuses this dispatcher's seeded clock but has a
durable pre-Git reservation and recovery matrix. It does **not** change this
domain's recurring overlap policies, row ownership, catch-up behavior, or W1
and W2 crash semantics. See
[project-automations.md](project-automations.md) for the one-time contract.

The visible project tab is renamed from **Schedules** to **Automations**.
`?tab=schedules` remains a compatibility alias while newly rendered links use
`?tab=automations`; recurring mutations remain the `/schedules` API family.

### Dispatcher tick (single-claim due-OR-catchup)

The polymorphic scheduler tick claims the `run_schedule.dispatcher` job; the handler then
claims schedule rows in one query and runs the two-phase fire pipeline per
row.

```mermaid
flowchart TD
    Tick[scheduler tick claims run_schedule.dispatcher] --> Claim[tx1: SELECT FOR UPDATE SKIP LOCKED<br/>enabled AND due OR queue_one_pending<br/>not freshly dispatching within 300s<br/>JOIN projects: archived_at IS NULL<br/>LIMIT 10 ORDER BY next_fire_at]
    Claim --> Decide[read task + latest run + countLiveRuns<br/>+ slots reserved earlier in the batch<br/>decision per overlap matrix]
    Decide -- skip or catchup_queued --> NonLaunch[write final outcome + flag<br/>advance next_fire_at from now]
    NonLaunch --> Commit1[COMMIT tx1 — done]
    Decide -- launch path --> Intent[write last_fire_outcome=dispatching<br/>last_fired_at=now, advance next_fire_at<br/>clear queue_one_pending]
    Intent --> Commit2[COMMIT tx1]
    Commit2 --> Launch[launchRun outside the row lock<br/>worktree + its own DB tx]
    Launch --> Tx2["tx2: CAS final outcome WHERE<br/>last_fire_outcome=dispatching<br/>AND last_fired_at=staged stamp (fence)<br/>launched, queued_pending, launch_failed, or incompatible_disabled<br/>+ last_run_id + last_fire_error"]
    Tx2 -- 0 rows updated --> Stale[WARN stale dispatch result dropped]
    Tx2 -- 1 row updated --> Done[summary into recordJobAttemptResult]
```

Catch-up collapses by construction: `next_fire_at` is recomputed from NOW at
claim time, so a schedule overdue by N slots fires exactly once (mirrors the
engine's "catch-up without backfill").

### Trigger-now

```mermaid
sequenceDiagram
    participant U as Member
    participant R as POST .../schedules/:id/trigger
    participant D as dispatchScheduleNow
    participant L as launchRun
    U->>R: click Trigger now
    R->>D: scheduleId + actorUserId
    D->>D: claim row by id (FOR UPDATE SKIP LOCKED)
    alt row locked OR dispatching fresher than 300s
        D-->>R: MaisterError CONFLICT
        R-->>U: 409 dispatch in progress
    else claimed
        D->>D: same policy+fire core as the tick<br/>next_fire_at NOT advanced
        D->>L: launch when policy allows
        D-->>R: outcome, runId?, queuePosition?, errorCode?
        R-->>U: 200 outcome toast
    end
```

Trigger-now is allowed on a paused schedule (explicit user intent), respects
the overlap policy and the cap (no bypass), and never advances
`next_fire_at` — manual fires are out-of-band of the cron rhythm.

### queue_one catch-up cycle

```mermaid
flowchart TD
    Due[due fire on queue_one schedule] --> Blocked{task busy or cap full?}
    Blocked -- no --> Fire[launch + clear flag]
    Blocked -- yes --> Flag[set queue_one_pending<br/>queued_fire_at=now<br/>outcome catchup_queued]
    Flag --> NextTick[next tick claims flagged row<br/>even when not due]
    NextTick --> Still{still blocked?}
    Still -- yes --> Keep[flag stays — retry next tick]
    Still -- no --> Catchup[launch WITHOUT advancing next_fire_at<br/>clear flag]
    Fire --> Note[a successful due fire also satisfies<br/>the catch-up — no double launch]
```

The flag is non-stacking: at most ONE queued catch-up regardless of how many
fires were missed. `Pending` runs from `start_anyway` keep strict priority —
the existing engine promotes them on slot release, before any tick-driven
catch-up.

### Admin Scheduler and project schedule editors (ADR-240, ADR-241)

```mermaid
flowchart TD
    Admin["Global admin opens /admin/scheduler"] --> Unified["Unified Schedules & Jobs table<br/>project + task + cron + next fire + last outcome"]
    Unified --> AdminEdit["Create/edit via AdminRunScheduleModal<br/>/api/admin/run-schedules*"]
    Unified --> ProjectLink["Open project Automations tab"]
    ProjectLink --> ProjectSchedules["/projects/{slug}?tab=automations"]
    ProjectSchedules --> ProjectEdit["Create/edit via AutomationScheduleModal<br/>/api/projects/{slug}/schedules*"]
    AdminEdit --> Mode{"Builder mode"}
    ProjectEdit --> Mode
    Mode -- Interval/Daily/Weekly/Monthly --> Cron["Build 5-field cronExpr"]
    Mode -- Cron tab --> Manual["Preserve manual cronExpr"]
```

### Optional name, auth-first ordering, and single-schedule read (Implemented — ADR-240)

- **Optional / clearable `name`:** `run_schedules.name` remains `NOT NULL` (zero
  migration on `run_schedules`). On `POST /api/projects/{slug}/schedules`,
  omitted, `null`, or blank `name` deterministically derives a default from the
  authoritative `tasks.title` (trimmed, ≤ 120 chars; fallback `"Scheduled run"`),
  never embedding `cron_expr` so later cron edits cannot leave stale text. On
  `PATCH /api/projects/{slug}/schedules/{scheduleId}`, `name: null` or blank
  `""` clears any custom label and re-derives from `tasks.title`
  (SET/CLEAR/RE-SET symmetry).
- **Auth-first & single-item read:** Every `/api/projects/{slug}/schedules*`
  route authenticates (`requireActiveSession`), resolves the project, and
  enforces `readBoard` or `manageSchedules` **before** JSON parsing or
  validation. `GET /api/projects/{slug}/schedules/{scheduleId}` (`readBoard`)
  returns `{ schedule: ScheduleDTO }` for project-owned rows and bare `404` for
  missing or foreign schedules.

## Expectations

- Every fire MUST create runs only through `launchRun` with its full
  preconditions, gates, HITL, and promotion (no side-channel run creation);
  schedule launchability MUST be tested separately from manual launchability so
  `Done`, `Review`, and `Crashed` manual relaunch support never starts due
  schedules unless this contract is updated first.
- The polymorphic scheduler tick (`run_schedule.dispatcher`, 60s fixed-interval
  cadence, budget 1) MUST remain the only clock for `run_schedules` (no new
  timer, `fs.watch`, or run-state polling; non-singleton `scheduler_jobs` may
  also use cron + timezone mode per ADR-241 migration `0488`, while all 9
  seeded system singletons remain interval-only).
- A due schedule MUST fire at most once per slot (`FOR UPDATE SKIP LOCKED` +
  `dispatching` guard), advancing `next_fire_at` from NOW at claim time so
  missed slots collapse into one fire with no backfill.
- Launch intent (`last_fire_outcome = 'dispatching'`) MUST commit before
  `launchRun`, and final outcome writes MUST be CAS-guarded on `'dispatching'`
  AND the staged `last_fired_at` fencing token so stale results are dropped
  with a WARN instead of clobbering newer edits, deletes, or reclaims.
- Cap checks MUST reuse `countLiveRuns` / `maxConcurrentRunsCap` from
  `web/lib/scheduler.ts`; `start_anyway` rides the `Pending` queue and never
  bypasses the cap.
- `queue_one_pending` MUST be non-stacking, set only when a `queue_one` fire is
  blocked by `busy`/cap, consumed without advancing `next_fire_at`, cleared by
  launch intent, `skipped_target_terminal`, or pause, and kept by
  `skipped_crashed`.
- A refused fire (`launch_failed` or skip) MUST record its outcome on the
  schedule row while the dispatcher attempt records `Succeeded`; graph-only
  manifest incompatibility records `incompatible_disabled`, clears
  `queue_one_pending`, and sets only that schedule's `enabled=false`.
- Project-scoped mutating routes (`/api/projects/{slug}/schedules*`) MUST
  require `manageSchedules` (member), while listing and single-item `GET`
  require `readBoard` (bare `404` for foreign/missing). Dedicated global-admin
  routes (`/api/admin/run-schedules*`, Implemented — ADR-241) MUST require
  `requireGlobalRole("admin")` before JSON parsing, restrict reads and writes
  to non-archived projects (bare `404` for missing/archived schedules or
  options; `409 PRECONDITION` on create against an archived/missing project),
  and delegate to the same `run-schedules` service without relaxing project
  RBAC. Cron fires pass `actorUserId: null` while trigger-now and admin edits
  pass the acting user's id.
- Optional or blank `name` on create/patch MUST derive deterministically from
  authoritative `tasks.title` (≤ 120 chars; fallback `"Scheduled run"`) without
  embedding `cron_expr`, keeping `run_schedules.name` `NOT NULL` with no table
  migration.
- `/admin/scheduler` displays active-project `run_schedules` inside the unified
  Schedules & Jobs table (schedule name, project link, task number/title,
  enabled state, localized cron summary + raw cron/timezone, next fire, queued
  catch-up state, last outcome/error, last run link/status) with global-admin
  create/edit/disable/delete controls and a direct link to
  `/projects/{slug}?tab=automations`.
- `cron_expr` MUST be 5-field and `timezone` a valid IANA name validated by the
  single-import `croner` wrapper (`web/lib/run-schedules/cron.ts`, `MaisterError("CONFIG")`,
  zero timers); UI builder presets are pure client-safe helpers that preserve
  unknown or complex expressions verbatim in `Cron` mode.
- Schedules of archived projects MUST never be claimed; deleting a task
  cascades its schedules away while `last_run_id` (`ON DELETE SET NULL`) keeps
  launched runs untouched.

The [external schedule API](external-agents-and-schedules.md) projects retained history from [migration 0535](../db/scheduler-domain.md) with safe reason codes. An operation receipt and its manual occurrence commit together before dispatch. A queued catch-up reuses its first stamp until launch, cancellation or a terminal refusal. A recovery after admission checks the native intent even when the Run has already finished. The [calendar preview](external-agents-and-schedules.md#unified-calendar-implemented) uses the same cron rule as dispatch.

## Edge cases

- **W1 before native admission**. Commit the history record and schedule stamp together. A stale lease resumes the original key. Check revision and enabled state under lock. Explicit manual fires retain their paused-schedule exception.
- **W2 after native admission**. Recover the accepted task launch by the same source key. Reconcile its Run with the original attempt under the current lease. A stale worker cannot settle a successor.
- **Trigger-now during dispatch**. A repeated external key returns the existing attempt. A different key conflicts. A native trigger can observe an accepted intent without advancing the cadence. An edit or deletion can fence an unaccepted claim. After acceptance a competing change reports the winning occurrence.
- **Batch slot reservation**: within one dispatcher batch, launches staged
  earlier count as occupied slots for later rows — `skip`/`queue_one`
  schedules never overshoot the cap into `Pending` runs the policy opted out
  of; only an EXTERNAL concurrent launch can produce the documented benign
  `queued_pending` race.
- **Trigger-now racing the tick on the same due second**: the row lock
  serializes them; the loser observes the winner's run as `busy` → policy
  outcome, no duplicate. For `start_anyway` with cap headroom the worst case
  is one manual + one cron run — both explicitly requested.
- **DST**: skipped local times (spring-forward) fire at the next valid
  instant; the repeated hour (fall-back) fires once — croner's documented
  behavior, asserted in the wrapper's unit fixtures.
- **`target_terminal` / `crashed` skips**: recorded as
  `skipped_target_terminal` / `skipped_crashed` under EVERY policy and never
  set the `queue_one` flag — the task owes a human action (board retry rules
  in [`tasks.md`](tasks.md)).
- **`blocked` skip (Implemented, ADR-078)**: recorded as `skipped_blocked`
  under EVERY policy with the blocker `KEY-N` list in the dispatcher attempt
  summary; never sets the `queue_one` flag but KEEPS an existing one (like
  `crashed` — the block is recoverable: the blocker finishing or the
  relation being removed unblocks the catch-up). Relation semantics live in
  [`tasks.md`](tasks.md).
- **Archived project**: the claim query JOINs `projects` and excludes
  `archived_at IS NOT NULL` rows — archived projects never fire.
- **Invalid `cron_expr` / `timezone` / never-matching expression** on
  create/edit: `MaisterError("CONFIG")` → `400` on project-scoped routes and
  `422` on `/api/admin/run-schedules*` (via `adminErrorResponse`).
- **Cross-project `taskId`** on create: `MaisterError("PRECONDITION")` → 409;
  schedule lookups from another project's slug → 404.
- **Terminal task (`Done` / `Abandoned`)** on create:
  `MaisterError("PRECONDITION")` → 409 — such a schedule could only ever
  record `skipped_target_terminal`; the modal's task picker hides terminal
  tasks for the same reason.
- **Redundant `enabled: true`** on an already-active schedule (e.g. bundled
  with a rename): does NOT re-arm `next_fire_at` — only the Paused→Active
  transition recomputes it, so a due fire is never silently pushed forward.
- **`launchRun` refusal** (dirty repo, branch taken, supervisor down, …):
  recorded as `launch_failed` with `last_fire_error = "CODE: reason"` for known admission reasons or a bounded local message
  (bounded ≤ 500 chars); the dispatcher does not throw. A typed graph-only
  manifest incompatibility (`legacy_steps`, `invalid_manifest`, or
  `engine_incompatible` in `MaisterError.details`) instead records
  `incompatible_disabled`, clears any catch-up, and pauses only that schedule.
  The visible bounded reason remains in `last_fire_error`; repair the Flow and
  explicitly re-enable to resume cron firing.
- **Dispatcher auto-disable**: 3 consecutive ENGINE-level failures (handler
  crash, lease expiry — not schedule-level refusals) disable the dispatcher
  job; admin re-enable on `/admin/scheduler` is the documented kill-switch
  recovery.
- **Batch truncation**: more than 10 due schedules in one tick — the
  remainder stays due for the next tick; the attempt summary carries a
  structured `truncated` flag plus a WARN log.

## Linked artifacts

- API: [`../api/web.openapi.yaml`](../api/web.openapi.yaml)
  (`/api/projects/{slug}/schedules` and global-admin `/api/admin/run-schedules` families).
- DB: [`../database-schema.md`](../database-schema.md),
  [`../db/scheduler-domain.md`](../db/scheduler-domain.md), and
  [`../db/erd.md`](../db/erd.md).
- ADR: [ADR-071](../decisions.md#adr-071-user-facing-run-schedules-on-the-m24-clock),
  [ADR-060](../decisions.md#adr-060-unified-scheduler-clock-and-polymorphic-job-budgets),
  [ADR-009](../decisions.md#adr-009-global-concurrency-cap--3),
  [ADR-240](../decisions.md#adr-240-structured-event-match-filters-and-unified-schedule-one-time-and-event-automation-ux),
  [ADR-241](../decisions.md#adr-241-cron-and-timezone-scheduling-for-engine-jobs-unified-admin-scheduler-view-and-global-admin-schedule-management).
- Engine domain: [`scheduler.md`](scheduler.md); board retry rules:
  [`tasks.md`](tasks.md).
- Source seams: `web/lib/run-schedules/{cron,cron-builder,timezones,service,queries,dispatch}.ts`,
  `web/lib/runs/launchability.ts`, `web/lib/scheduler/{jobs,tick-service,budgets}.ts`,
  `web/lib/services/runs.ts`, `web/lib/scheduler.ts`,
  `web/app/api/admin/run-schedules/{route.ts,options/route.ts,[scheduleId]/route.ts}`,
  `web/components/schedules/{automation-schedule-modal,cron-schedule-builder}.tsx`,
  `web/components/admin/{admin-run-schedule-modal,scheduler-unified-table}.tsx`,
  `web/components/automations/automations-panel.tsx`, and
  `web/app/(app)/admin/scheduler/page.tsx`.
