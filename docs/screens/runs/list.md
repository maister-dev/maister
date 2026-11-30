# Runs ledger

## ADR-140 target state (Designed)

The ledger retains Archive/Drop/Discard rows at their historical status and
shows a localized workspace-removed fact plus optional archive-ref evidence.
It does not remove the run, transcript, cost, or evidence from history and does
not attempt a worktree read to render an absent workspace.

## Cut-over terminalized legacy row (ADR-131 — Implemented)

The row is a terminal Failed result with an engine-3 cut-over reason and
timestamp, not a recoverable crash. It links to retained history and exposes no
recovery or retry action.

- **Type:** screen.
- **Route:** `/runs` (session-required).
- **Status:** Implemented as the platform/project-visible run ledger reached
  from the left rail Active workspaces **See all** link.
- **Source:** `web/app/(app)/runs/page.tsx`, backed by
  `web/lib/queries/runs-list.ts`.

## JTBD

When I leave the active-workspaces rail, I want a durable list of all visible
runs, not only live worktrees, so I can find scheduled launches, terminal runs,
failed attempts, scratch work, and external starts by project, date, state, and
runner.

## Roles & capabilities

| Role | Sees |
| --- | --- |
| Project viewer/member/admin | Runs in projects where they have membership. |
| Global admin | Runs across every non-archived project. |

The page is read-only. Opening a row delegates to the existing run detail route,
where action availability is re-checked by the run/workbench APIs.

## Navigation

- **Entry:** Active workspaces rail header **See all** (`/runs`), deep-linked
  filters, the linking run cells of the Observatory overview table
  (**Implemented, ADR-178** — `?project=&from=&to=&kind=&bucket=`, written by
  this screen's own `filtersToParams`), and future project/scheduler links. The
  overview's per-flow sub-rows and its Platform row do NOT link here: this
  screen has no flow filter, and its `INNER JOIN projects` cannot return a
  project-less run.
- **Row click:** flow and standalone agent rows open `/runs/{runId}`; scratch
  rows open `/scratch-runs/{runId}`.
- **Project link:** opens `/projects/{slug}`.

```mermaid
flowchart TD
    Rail["Active workspaces · See all"] --> Runs["Runs ledger /runs"]
    Runs --> Flow["Run detail /runs/ID"]
    Runs --> Scratch["Scratch detail /scratch-runs/ID"]
    Runs --> Project["Project board /projects/SLUG"]
```

## Layout & regions

1. **Header** - page title and short purpose text.
2. **URL-backed filters** - project, state, source, runner, inclusive date
   range, and — **(Implemented, ADR-178)** — run kind (`kind`) and outcome bucket
   (`bucket`). C3 (Implemented): selections and dates apply immediately, and Clear
   filters appears while a filter is active. The URL is shareable and
   the browser back button works.
3. **Run history table** - recent runs first. Columns show run/task identity,
   project, status, source, started time, duration, runner, and token total.
   (Implemented — ADR-208) The single duration column becomes **Duration** and
   **Execution** ([run timing](../../system-analytics/runs.md#run-timing)),
   right-aligned with `tabular-nums`. Start time and the task completion time
   appear in the viewer's timezone. The completion time appears below the run
   status when an activity event names that run.
4. **Pagination** - page-based previous/next controls, with page number in the
   URL.

## Data & APIs

- `requireActiveSession()` gates the page.
- `listRunsPage()` reads `runs`, `projects`, optional `tasks`, `flows`,
  `workspaces`, `run_cost_rollups`, and the schedule whose `last_run_id`
  matches the run. Task completion time comes from the latest matching
  `task_completed` event for that task, project, and run.
- **(Implemented, ADR-178)** The `bucket` filter reuses the Observatory's shared
  `runOutcomeBucketSql` fragment over the run's latest `workspaces` row, so a
  count shown there equals `totalRows` here for the same params. The lateral is
  joined only when `bucket` is set — every other page load would otherwise pay
  for a per-row subquery nothing reads.
- **(Implemented, ADR-178)** `listRunsPage` is `INNER JOIN projects`, so a run
  with `project_id IS NULL` (today: the Studio assistant scratch run, ADR-097)
  is not reachable from this screen under any filter. A project-less mode is
  Phase-2 backlog.
- RBAC is embedded in the query: global admins read all non-archived projects;
  other users read only project-member rows.
- No new write model or API route is introduced.

Behavior belongs in [`../../system-analytics/runs.md`](../../system-analytics/runs.md);
this screen doc describes the surface.

## Operational agents

Operational history retains the actual terminal outcome after disposable workspace removal. Terminal operational Runs are historical even while diagnostic resources are retained; existing code-delivery review and retention semantics are unchanged.
