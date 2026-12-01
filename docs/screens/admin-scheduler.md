# Scheduler

- **Type:** screen (admin).
- **Route:** `/admin/scheduler` (global admin only).
- **Status:** Implemented (scheduler admin; ADR-071 cockpit, typed target
  editor, task schedules overview, and ADR-139 one-time diagnostics).
- **Source:** `web/app/(app)/admin/scheduler/page.tsx`,
  `web/components/admin/scheduler-jobs-table.tsx`,
  `web/components/admin/scheduler-clock-card.tsx`,
  `web/components/admin/scheduler-job-edit-modal.tsx`,
  `web/components/admin/scheduler-run-schedules-overview.tsx`.

## Engine jobs paging

The Engine Jobs table applies kind and disabled-state filters before
counting and reading. It displays 50 jobs per page. A stale page after a
mutation loads the last valid page of the current selection. Clear restores
all job kinds and states and returns to page one.

## JTBD

When I administer the MAIster host, I want to understand which background clock
jobs are active, what each job targets, and which user-facing task schedules are
waiting to fire — so I can pause, repair, or inspect scheduler behavior without
guessing what raw JSON means.

## Roles & capabilities

| Role | Access |
| --- | --- |
| Global admin | Full scheduler page access; list Engine jobs, create custom jobs, edit allowed fields, pause/resume jobs, and open project schedule links. |
| Everyone else | No nav item; the route and API return `UNAUTHORIZED` through `requireGlobalRole("admin")`. |

The hidden nav item is convenience only. The route and
`/api/admin/scheduler-jobs` family are the authorization boundaries.

## Navigation

- **Entry:** the admin block of the [left rail](chrome/left-rail.md), alongside
  Users, MCPs, and Settings.
- **Related diagnostics:** the execution-host page links back here from its
  clock summary; see [`admin/execution-host.md`](admin/execution-host.md).
- **Within:** Engine job filters stay URL-synchronized; "New job" and per-row
  edit open the scheduler job modal.
- **Exit:** Task schedule rows link to the owning project schedule tab
  (`/projects/{slug}?tab=automations`) for project-scoped edits.

```mermaid
flowchart TD
    Rail["Left rail Scheduler"] --> Page["/admin/scheduler"]
    Page --> Engine["Engine jobs region"]
    Page --> Schedules["Task schedules overview"]
    Engine --> Modal["Scheduler job modal"]
    Modal --> Save["POST/PATCH /api/admin/scheduler-jobs"]
    Modal --> Delete["DELETE /api/admin/scheduler-jobs/{jobId}<br/>custom jobs only in UI"]
    Schedules --> Project["/projects/{slug}?tab=automations"]
```

## Layout & regions

- **Header** — admin eyebrow, page title, and concise scheduler purpose.
- **Scheduler clock** — the first standalone card shows resolved driver,
  fallback interval, cron-token presence, local process tick state/outcome and
  overlap totals. It always shows durable last/next activity for
  `system_sweep.default` and `domain_event_dispatch.default`, even when the
  general job list is capped. Process counters are labeled as reset-on-restart;
  durable attempts are cluster evidence. Missing, disabled, overdue,
  never-observed and partial/failure states are explicit.
- **Engine jobs** — full-width view-only table over `scheduler_jobs` plus last
  `scheduler_job_runs` attempt. The table shows job id, kind, target summary,
  cadence, next run, enabled/disabled state, failure count, last attempt
  status/error, and row actions. Filters cover every DB-supported job kind,
  including seeded-only dispatchers.
- **Scheduler job modal** — create/edit surface for allowed Engine jobs. The
  primary target editor is typed: command jobs use HTTP/host ping fields,
  `flow_run` jobs use task id plus optional runner/base/target branches, and
  seeded singleton rows show no target fields. A read-only advanced target
  preview may appear for diagnostics.
- **Task schedules overview** — read-only cross-project table over
  `run_schedules`, joined to project, task, and last run. It shows schedule
  name, project link, task number/title, enabled state, cron/timezone, next
  fire, catch-up flag, last outcome/error, and last run status/link when
  available. It does not create global schedule CRUD.
- **One-time launch diagnostics** — a read-only bounded list over pending,
  dispatching, retrying, and terminal scheduled task-launch intents. It shows
  project/task snapshot, state, safe outcome/error code, and attempt count. It
  links to Project Automations for member actions and never exposes reservation
  paths, branches, raw request data, or global mutation controls.
- **Workspace reconciliation findings (ADR-148, Implemented)** — a read-only,
  cursor-paginated list of observed/held/retrying/failed/quarantined/resolved
  cleanup findings. It shows only finding identity, state, root-relative safe
  display path, correlated run/project identifiers, timestamps, rescue result,
  and sanitized error/result codes. It has no re-arm, delete, or arbitrary-path
  action; only global admins can call the backing API.
- **Brain index queue** — retains queue state only. Clock configuration and
  guidance do not live inside this card.

### Admin and schedule controls

The Engine jobs table uses shared select filters and status chips. Create and
edit use the large [shared dialog](components.md) with a scrollable body,
fixed actions, and labeled controls. The project schedule editor uses the
same dialog for task, cadence, timezone, runner, and overlap choices.

Deleting a job or a schedule opens a shared confirmation. Cancel returns focus to the Delete button. System-managed jobs and seeded singleton rows have no Delete action. Duplicate job IDs and job-related refusals show localized feedback.

## States

```mermaid
stateDiagram-v2
    [*] --> Loading: server render
    Loading --> Live: jobs or schedules present
    Loading --> Empty: no jobs and no schedules
    Live --> FilteredEmpty: filters hide all engine jobs
    Live --> EditingJob: open scheduler job modal
    EditingJob --> Live: save, delete, or cancel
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

- Engine jobs: `listSchedulerStatusRows()` selects `scheduler_jobs` and the
  latest attempt from `scheduler_job_runs`.
- Engine job mutations: `GET`, `POST`, `PATCH`, and `DELETE`
  `/api/admin/scheduler-jobs[/{jobId}]`; per-kind `target` shapes are described
  in [`../api/web.openapi.yaml`](../api/web.openapi.yaml).
- Task schedules overview: read-only query over `run_schedules` joined to
  `projects`, `tasks`, and `runs`. Edits stay in the project schedule surface.
- One-time diagnostics: read-only project-scoped intent projection;
  edits, cancel, and Run now stay in Project Automations.
- Behavior lives in
  [`../system-analytics/scheduler.md`](../system-analytics/scheduler.md) and
  [`../system-analytics/run-schedules.md`](../system-analytics/run-schedules.md).

## i18n

`adminScheduler` (page, table, filters, typed target editor),
`projectSchedules` (schedule labels/outcomes reused in the overview),
`apiErrors` (mutation failures), and `common` where shared buttons are reused.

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
  [ADR-089](../decisions.md#adr-089-platform-agent-catalog-with-per-agent-runner-and-a-five-source-trigger-model).
- Source: `web/app/(app)/admin/scheduler/page.tsx`,
  `web/lib/queries/scheduler.ts`, `web/lib/scheduler/job-admin.ts`,
  `web/lib/scheduler/job-admin-schema.ts`,
  `web/components/admin/scheduler-clock-card.tsx`,
  `web/components/admin/scheduler-jobs-table.tsx`,
  `web/components/admin/scheduler-job-edit-modal.tsx`,
  `web/components/admin/scheduler-run-schedules-overview.tsx`.
