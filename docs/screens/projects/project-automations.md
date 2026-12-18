# Project Automations

- **Type:** project board tab.
- **Route:** `/projects/{slug}?tab=automations`; legacy
  `?tab=schedules` renders this tab.
- **Status:** Implemented (ADR-139, migration 0104; unified Variant A UX amended by ADR-240).
- **Source:** `web/components/automations/{automations-panel,automation-rows}.tsx`,
  `web/components/schedules/{automation-schedule-modal,schedule-edit-modal}.tsx`,
  `web/components/schedules/{cron-schedule-builder,one-time-schedule-fields,timezone-combobox}.tsx`,
  `web/components/board/launch-popover.tsx`, and
  `web/components/board/project-tabs.tsx`.

## List navigation

The tabs apply the group on the server. All omits `kind`. One-time
launches, recurring schedules and agent automations use their own URL selection
and continuation. Reload and browser history restore the selected tab.
Load More and refresh after a mutation use the current selection.

## JTBD

When I need a configured task to start later, I want to create and understand
its one-time automation alongside recurring task schedules and effective agent
bindings, so I can act on future work without learning scheduler internals or
accidentally creating a Run early.

## Roles & capabilities

| Role | Can see | Can do |
| --- | --- | --- |
| Project viewer | Aggregate rows, safe outcomes, detail links, resulting Runs | Inspect only |
| Project member | Same | Create, edit, cancel, and Run now one-time task launches when `manageSchedules`, `launchRun`, and applicable `launchUnattended` pass; use existing recurring controls |
| Project admin/owner | Same | Follow agent rows to the project Agents editor, where the binding itself remains authoritative |
| Global admin | Same project semantics | Inspect host-wide diagnostics at Scheduler; no project automation CRUD there |

## Navigation

```mermaid
flowchart TD
    Board["Project board"] --> Automations["Automations tab"]
    Launch["Task launch popover"] --> Schedule["Schedule run mode"]
    Schedule --> Automations
    Automations --> Run["Result Run detail"]
    Automations --> Agent["Project Agents binding editor"]
    Admin["Admin Scheduler"] --> Automations
```

The board renders **Automations** in place of the former visible Schedules tab.
New links use `?tab=automations`; the old query is a compatibility alias with a
documented future retirement, not a second surface.

## Layout and regions

- **Schedule run** is a sibling submit mode in the existing task launch
  popover (`OneTimeScheduleFields` compact mode + shared `draft.ts`). It
  preserves the exact validated Flow/runner/branch/policy selection that normal
  launch uses, forces `allowConcurrent=false`, uses `Confirm schedule` as the
  primary action and `Back to immediate launch` as secondary, and creates only
  an intent. It does not reserve capacity or create a Run before the due claim.
- **Unified Automation Schedule modal (Variant A, ADR-240)** (`AutomationScheduleModal`,
  `ModalSurface` `size="lg"`) is opened from the single primary CTA in the
  Automations header (pre-selecting `One-time` when on the One-time tab, else
  `Recurring`) as well as row Edit actions. In create mode it offers a segmented
  `One-time | Recurring` switch (disabling `One-time` with a localized reason
  when `canLaunchRun` is false). Recurring mode uses `CronScheduleBuilder`
  (`variant="full"`), an optional Name field (server derives from task title when
  blank), live EN/RU summary + next 3 fires, and collapsible Advanced options
  (auto-expanded on edit when non-default values exist). One-time mode reuses
  `OneTimeScheduleFields`, preflights `/api/runs/launch-options`, sends a stable
  per-draft `Idempotency-Key`, and edits via `If-Match` revision CAS.
- **Time controls** (`OneTimeScheduleFields` + `TimezoneCombobox`) show quick
  time chips in the selected zone, accessible Date + Time inputs, searchable
  IANA timezone combobox, live local + resolved UTC preview, and the normal
  60-second scheduler-tick expectation. A nonexistent spring-forward time shows
  field remediation; the DST disambiguation (`earlier` / `later`) control is
  hidden when unambiguous and rendered **only** when the local time is ambiguous.
- **Single unified Automation list** (`AutomationsPanel` — no duplicated
  `SchedulesPanel` section below it) filters rows from the aggregate reader:
  one-time task launch, recurring task schedule, agent cron, and agent event.
  It shows effective target, human timing summary + raw cron/event tokens,
  state, safe latest outcome, and a resulting Run link when present. The initial
  bounded page exposes **Load more** while its opaque cursor has another page. A
  successful mutation refreshes the first page for the group selected when it
  completes. If the current page's evidence is unavailable, the group tabs stay
  available so a reader can switch to an allowed group.
- **One-time detail/actions** retain the latest ETag/revision. Pending rows
  open `AutomationScheduleModal` for editing (replacing the inline amber form),
  cancel via busy-locked confirmation, or Run now; claimed and terminal rows
  expose their outcome with no misleading action. Conflicts refresh the safe
  latest DTO.
- **Recurring rows** display human cron summary + mono cron, timezone, overlap
  policy chip, and `queuedCatchUp` badge (`queueOnePending`), exposing inline
  `Pause/Resume` (`PATCH .../schedules/{id}`), `Trigger now` (`POST .../trigger`
  with localized `role="status"` banner), and `Edit` (hydrating fresh
  `ScheduleDTO` via `GET .../schedules/{id}` so edits work even after `Load more`).
  **Agent rows** show human cron summary (`agent_cron`) or localized event
  labels + active filter count chip (`agent_event`) and a **Manage agent
  automation** deep link to the single project Agents editor. They never render
  Run now in this phase.

No row renders scheduler job IDs, leases, worktree/repository paths, raw
targets, secret values, or raw provider errors.

## States

```mermaid
stateDiagram-v2
    [*] --> Loading
    Loading --> Empty: no automation rows
    Loading --> Ready: aggregate rows loaded
    Ready --> ScheduleModal: New schedule or Edit (one-time / recurring)
    ScheduleModal --> Ready: saved, deleted, conflict refreshed, or cancelled
    Ready --> RecurringAction: Pause / Resume or Trigger now
    RecurringAction --> Ready: updated or outcome banner shown
    Ready --> Dispatching: due claim or Run now wins
    Dispatching --> Ready: launched, retry waiting, or failed outcome
    Ready --> AgentSettings: Manage agent automation
    AgentSettings --> Ready: browser back
```

Busy state disables duplicate action submission. Errors use `aria-live` and
localized safe copy; actions use explicit textual labels and refresh the
returned aggregate state on success. No raw HTTP status, domain code, or server
message is displayed as user-facing text.

## Data and APIs

- Aggregate: `GET /api/projects/{slug}/automations?kind=&limit=&cursor=`.
  `kind` is optional and accepts `one_time_task_launch`,
  `recurring_task_schedule`, or `agent`. Omit it for All.
- Detail: `GET /api/projects/{slug}/automations/{kind}/{id}`.
- One-time intent: `POST /api/projects/{slug}/scheduled-launches`, then
  `GET/PATCH /api/projects/{slug}/scheduled-launches/{id}` and
  `POST .../{id}/cancel` or `POST .../{id}/run-now`.
- Creation supplies an opaque `Idempotency-Key`; mutation sends the exact
  quoted `If-Match` revision from the response ETag. A same key and same
  normalized request replays; a key used for a different request is a conflict.
- Recurring controls remain the existing `/schedules` contract, extended with
  `GET /api/projects/{slug}/schedules/{scheduleId}` for modal edit hydration and
  optional/clearable `name` (ADR-240). Agent binding configuration remains the
  existing project-agent PATCH contract.

Behavior, recovery, retry, and permissions live in
[project-automations.md](../../system-analytics/project-automations.md), not in
this surface document.

### External assistant handoff

One-time launches created by `scheduled_launch_create` appear under the same native automation ID. Read the current revision after another actor edits a launch. The combined review below is designed.

**Review next occurrences** / **Проверить ближайшие запуски**. Identify one-time, recurring task and agent rules separately. Show timezone, daylight-saving behavior, next occurrence, attempts and current holds. On a race with cancellation, display the admitted Run. A launch failure remains visible even after HTTP success. Use the native keyboard-accessible control, announce the outcome and return focus to the triggering element when dismissed.

## i18n

Server-rendered labels come from `automations` and `run`, while client components
use `projectSchedules`, `scheduleBuilder`, `apiErrors`, and `common` with matching
English and Russian copy. Every rendered aggregate state, outcome, schedule
rhythm/summary, DST prompt, retry state, action, and safe remediation has a
localized label.

## Linked artifacts

- Behavior: [project-automations.md](../../system-analytics/project-automations.md),
  [run-schedules.md](../../system-analytics/run-schedules.md), and
  [agents.md](../../system-analytics/agents.md).
- Related screens: [project-board.md](project-board.md),
  [project-settings-agents.md](project-settings-agents.md), and
  [../admin-scheduler.md](../admin-scheduler.md).
- API: [../../api/web.openapi.yaml](../../api/web.openapi.yaml).

## Operational agents

Agent automation resultingRun joins the actual Run status, kind and operational diagnostic outcome. Dispatch success (`launched`) remains separate from business completion; a launched operation may finish Failed with HTTP 403 diagnostics on its Run.
