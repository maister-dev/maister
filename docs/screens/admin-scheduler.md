# Scheduler

- **Type:** screen (admin).
- **Route:** `/admin/scheduler` (global admin only).
- **Status:** Implemented (scheduler admin; ADR-071 cockpit, typed target
  editor, ADR-139 one-time diagnostics, and ADR-241 unified 3-layer layout with
  editable system singletons in the Clock Card, cron + timezone engine jobs,
  and global-admin project schedule CRUD).
- **Source:** `web/app/(app)/admin/scheduler/page.tsx`,
  `web/components/admin/scheduler-clock-card.tsx`,
  `web/components/admin/scheduler-unified-table.tsx`,
  `web/components/admin/scheduler-unified-rows.tsx`,
  `web/components/admin/scheduler-job-edit-modal.tsx`,
  `web/components/admin/admin-run-schedule-modal.tsx`.

## Engine jobs paging and unified filtering

The Unified Schedules & Jobs table synchronizes `type`, `projectId` (active
project or `__global__`), `jobKind` (non-singleton kinds), and `state` filters
in the URL. When `type` is `run_schedule` or `one_time`, `jobKind` and the
`__global__` project option are hidden, cleared on selection, and ignored on
server parse, and engine-job pagination (`page > 1`) is ignored so those
project-scoped rows are never hidden behind a blank page. Engine jobs apply
`projectId`, `jobKind`, `state`, and active-project (`archived_at IS NULL`)
filters before counting and reading a 50-row repeatable-read snapshot
(`excludeSeededSingletons: true`). Project task schedules and one-time launches
are bounded to 200 active-project rows each and render on page 1 when `type` is
`all` (or always when filtered directly by `type`). A stale page after a
mutation loads the last valid page of the current selection. Clear restores all
filters and returns to page one.

## JTBD

When I administer the MAIster host, I want to understand which background clock
jobs are active, what each job targets, and which user-facing task schedules are
waiting to fire — so I can pause, repair, or inspect scheduler behavior without
guessing what raw JSON means.

## Roles & capabilities

| Role | Access |
| --- | --- |
| Global admin | Full scheduler page access; configure the 9 seeded system singletons in the Clock Card; filter by project/type/kind/state; create, edit, enable/disable, and delete custom engine jobs (interval or cron + timezone) and project task schedules (`run_schedules`) across any active project. |
| Everyone else | No nav item; the route and API return `UNAUTHORIZED` through `requireGlobalRole("admin")`. |

The hidden nav item is convenience only. The route, `/api/admin/scheduler-jobs`,
and `/api/admin/run-schedules` families are the authorization boundaries.

## Navigation

- **Entry:** the admin block of the [left rail](chrome/left-rail.md), alongside
  Users, MCPs, and Settings.
- **Related diagnostics:** the execution-host page links back here from its
  clock summary; see [`admin/execution-host.md`](admin/execution-host.md).
- **Within:** Unified table filters (`type`, `projectId`, `jobKind`, `state`)
  and engine-job pagination stay URL-synchronized; Clock Card singleton Edit
  buttons open the interval-only modal; "New task schedule" / schedule row Edit
  open `AdminRunScheduleModal`; "New engine job" / engine job row Edit open
  `SchedulerJobEditModal`.
- **Exit:** Project links and "Open schedules" buttons navigate to the owning
  project's Automations tab (`/projects/{slug}?tab=automations`); schedule last
  run chips navigate to `/runs/{lastRunId}`.

```mermaid
flowchart TD
    Rail["Left rail Scheduler"] --> Page["/admin/scheduler"]
    Page --> Clock["1. Scheduler clock + 9 system singletons"]
    Clock --> SingletonModal["Interval-only job modal<br/>PATCH /api/admin/scheduler-jobs/{jobId}"]
    Page --> Unified["2. Unified Schedules & Jobs table<br/>(Type · Project · Kind · State filters)"]
    Unified --> EngineModal["Engine job modal (Cron + TZ)<br/>POST/PATCH/DELETE /api/admin/scheduler-jobs"]
    Unified --> ScheduleModal["Project task schedule modal<br/>POST/PATCH/DELETE /api/admin/run-schedules"]
    Unified --> Project["/projects/{slug}?tab=automations"]
    Page --> Diagnostics["3. Queue diagnostics<br/>Brain index queue + Workspace reconciliation"]
```

## Layout & regions

- **Header** — admin eyebrow, page title, and concise scheduler purpose.
- **Scheduler clock & system singletons (Layer 1, ADR-241)** — the top card
  shows resolved driver, fallback interval, cron-token presence, local process
  tick state/outcome, overlap totals, and **all 9 global seeded system
  singletons** (`system_sweep.default`, `domain_event_dispatch.default`,
  `run_schedule.dispatcher`, `agent_tick.dispatcher`,
  `webhook_delivery.default`, `auto_launch_triaged.default`,
  `auto_promote.default`, `evaluation_dispatch.dispatcher`,
  `evaluation_suite_scan.dispatcher`). Each singleton row has an Edit action
  opening the simple interval-only modal (`cadenceIntervalSeconds`,
  `maxFailures`, `enabled`, no Delete). Seeded singletons are excluded from the
  unified table below so they are never duplicated.
- **Unified Schedules & Jobs table (Layer 2, ADR-241)** — sits immediately
  below the Clock Card and combines:
  - **Project task schedules (`run_schedules`)** with project link, task
    number/title, localized cron summary + raw cron/timezone + overlap policy,
    next fire + catch-up flag, last outcome/error/run link, and Edit action
    opening the shared `AutomationScheduleModal` backed by
    `/api/admin/run-schedules*`.
  - **Non-singleton engine jobs (`scheduler_jobs`)** — per-project scanners
    (`repo_delivery_scan`, `pr_state_scan`) and custom admin jobs (`command`,
    `flow_run`, `webhook_delivery`, custom `system_sweep`) with cron + timezone
    summary (or interval for legacy/scanner rows), target summary, failure
    counter, last attempt status/error, and Edit action opening the redesigned
    `SchedulerJobEditModal` (`CronScheduleBuilder` + `TimezoneCombobox` by
    default on create; interval or cron switching when editing existing
    interval jobs).
  - **One-time scheduled launches (`scheduled_task_launches`)** — read-only
    rows with project/task snapshot, state, next attempt, safe outcome/error,
    and link to Project Automations.
  - Supports URL-synchronized **Type**, **Project**, **Kind**, and **State**
    filters, C17 50-per-page snapshot pagination for engine jobs, and create
    actions for both project task schedules (with project picker) and engine
    jobs.
- **Queue diagnostics (Layer 3, bottom)** — `Brain index queue` and
  `Workspace reconciliation findings (ADR-148)` sit below the unified table so
  they never divide schedules from engine jobs.

### Admin and schedule controls

The Unified Schedules & Jobs table uses shared select filters and status chips. Create and
edit use the large [shared dialog](components.md) with a scrollable body,
fixed actions, and labeled controls. The project schedule editor uses the
same dialog for task, cadence, timezone, runner, and overlap choices.

Deleting a job or a schedule opens a shared confirmation. Cancel returns focus to the Delete button. System-managed jobs and seeded singleton rows have no Delete action. Duplicate job IDs and job-related refusals show localized feedback.

## States

```mermaid
stateDiagram-v2
    [*] --> Loading: server render
    Loading --> Live: jobs, schedules, or launches present
    Loading --> Empty: no items present
    Live --> FilteredEmpty: filters hide all matching rows
    Live --> EditingSingleton: open Clock Card singleton modal
    EditingSingleton --> Live: save or cancel
    Live --> EditingJob: open scheduler job modal
    EditingJob --> Live: save, delete, or cancel
    Live --> EditingSchedule: open admin run schedule modal
    EditingSchedule --> Live: save, delete, or cancel
    Live --> ProjectSchedules: open project link
    ProjectSchedules --> Live: browser back
```

Row state is derived from persisted scheduler fields:

```mermaid
stateDiagram-v2
    [*] --> Active: disabled_at is null
    Active --> Disabled: PATCH enabled=false
    Disabled --> Active: PATCH enabled=true<br/>clears consecutive_failures
    Active --> Attention: last attempt Failed or failure count > 0
    Attention --> Active: next successful attempt or manual re-enable
```

## Data & APIs

- System singletons (Layer 1): `listSystemSingletonSchedulerStatusRows()` reads
  the 9 seeded global dispatchers with latest attempt status from
  `scheduler_job_runs`.
- Unified table reads (Layer 2): `listActiveSchedulerProjects()`,
  `listSchedulerStatusPage({ excludeSeededSingletons: true })`,
  `listSchedulerRunScheduleOverviewRows({ limit: 200 })`, and
  `listSchedulerScheduledLaunchOverviewRows({ limit: 200 })`.
- Engine job mutations: `GET`, `POST`, `PATCH`, and `DELETE`
  `/api/admin/scheduler-jobs[/{jobId}]` (interval or cron + timezone per
  [ADR-241](../decisions.md#adr-241-cron-and-timezone-scheduling-for-engine-jobs-unified-admin-scheduler-view-and-global-admin-schedule-management));
  per-kind `target` shapes are described in
  [`../api/web.openapi.yaml`](../api/web.openapi.yaml).
- Global admin task schedule mutations: `GET`, `POST` `/api/admin/run-schedules`,
  `GET` `/api/admin/run-schedules/options`, and `GET`, `PATCH`, `DELETE`
  `/api/admin/run-schedules/{scheduleId}` (ADR-241).
- One-time diagnostics: read-only project-scoped intent projection;
  edits, cancel, and Run now stay in Project Automations.
- Behavior lives in
  [`../system-analytics/scheduler.md`](../system-analytics/scheduler.md) and
  [`../system-analytics/run-schedules.md`](../system-analytics/run-schedules.md).

## i18n

`adminScheduler` (page, Clock Card, unified table, filters, typed target editor,
project picker), `scheduleBuilder` (shared cron summary, timezone combobox,
overlap/task/one-time state labels), `projectSchedules` (overlap/modal error
labels), `apiErrors` (mutation failures), and `common` (pagination and shared
buttons).

## Linked artifacts

- API: [`../api/web.openapi.yaml`](../api/web.openapi.yaml).
- Behavior:
  [`../system-analytics/scheduler.md`](../system-analytics/scheduler.md),
  [`../system-analytics/run-schedules.md`](../system-analytics/run-schedules.md),
  [`../system-analytics/project-automations.md`](../system-analytics/project-automations.md).
- DB: [`../database-schema.md`](../database-schema.md),
  [`../db/scheduler-domain.md`](../db/scheduler-domain.md).
- ADR: [ADR-060](../decisions.md#adr-060-unified-scheduler-clock-and-polymorphic-job-budgets),
  [ADR-071](../decisions.md#adr-071-user-facing-run-schedules-on-the-m24-clock),
  [ADR-086](../decisions.md#adr-086-domain-event-outbox-as-the-shared-trigger-bus),
  [ADR-089](../decisions.md#adr-089-platform-agent-catalog-with-per-agent-runner-and-a-five-source-trigger-model),
  [ADR-240](../decisions.md#adr-240-structured-event-match-filters-and-unified-schedule-one-time-and-event-automation-ux),
  [ADR-241](../decisions.md#adr-241-cron-and-timezone-scheduling-for-engine-jobs-unified-admin-scheduler-view-and-global-admin-schedule-management).
- Source: `web/app/(app)/admin/scheduler/page.tsx`,
  `web/lib/queries/scheduler.ts`, `web/lib/scheduler/job-admin.ts`,
  `web/lib/scheduler/job-admin-schema.ts`,
  `web/lib/run-schedules/{queries,service}.ts`,
  `web/components/admin/scheduler-clock-card.tsx`,
  `web/components/admin/scheduler-singleton-edit-button.tsx`,
  `web/components/admin/scheduler-unified-table.tsx`,
  `web/components/admin/scheduler-job-edit-modal.tsx`,
  `web/components/admin/admin-run-schedule-modal.tsx`.
