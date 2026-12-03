# Observatory

## Header

Routes: `/observatory` and `/projects/{slug}/observatory`.

Status: existing process/cost Observatory and the ADR-134 agentization,
run-kind segment, funnel, and scope labels are Implemented. The ADR-178 overview
table, period model, URL view axis, and auto-apply filter bar are
**Implemented**.

Sources: `web/app/(app)/observatory/page.tsx`,
`web/app/(app)/projects/[slug]/observatory/page.tsx`, and
`web/components/observatory/*`.

## JTBD

When I need to understand delivery and operating quality for a project, I want
to inspect read-only AI-attributed delivery, cost, budget, and flow-ledger
signals so I can make a human decision without this surface changing work.

## Roles & capabilities

| Role | Capability |
| --- | --- |
| Project viewer/member/admin/owner | Read the Observatory only for visible projects. *(Implemented — ADR-233)* Non-admin members/viewers have other users' `private` scratch runs excluded from all Observatory counts, token/cost rollups, and funnels via `scratchRunVisibleSql`. |
| Global viewer/member/admin | Read the portfolio scope permitted by existing project visibility (with non-admin viewers/members excluding other users' `private` scratches). |
| Global admin | Has no write privilege on this surface; scheduler administration is elsewhere. *(Implemented — ADR-233)* Sees anonymized aggregate counts, tokens, and costs including `private` scratch runs in Observatory overview and cost rollups, while `/runs` drill-down still omits non-author `private` scratches (`404 run_unavailable` on point routes). |

## Navigation

The project board links to its project Observatory. The portfolio route can
narrow to a project; flow and node drill-down links preserve the current
window and valid `runKind` segment.

**(Implemented, ADR-178)** Both routes carry a **view axis** in the URL:
`?view=overview|cost|quality|harness`, default `overview`. A link that carries
`flowId`, `nodeId`, `artifactKind` or `artifactDefId` **without** `view` defaults
to `quality`, so pre-existing drill-down links land where their filters apply.
The view tab bar is the shared `Tabs` primitive in href mode
([`components.md`](components.md)); on the project route it sits below
`ProjectTabs`.

Two entry points reach a specific view: the Desk digest `tokens` tile opens
`/observatory?view=cost`, and every numeric run cell of the overview table opens
`/runs?project=&from=&to=&kind=&bucket=` — the ledger filtered to exactly that
cell. Task cells open the project board instead.

```mermaid
flowchart LR
    Board["Project board"] --> ProjectObs["/projects/{slug}/observatory"]
    Portfolio["/observatory"] --> ProjectObs
    Desk["Desk digest · tokens tile"] --> Cost["/observatory?view=cost"]
    Portfolio --> Ledger["/runs?project&from&to&kind&bucket"]
    ProjectObs --> Flow["flow / node drill-down (view=quality)"]
```

## Layout & regions

Page order on both routes **(Implemented, ADR-178)**: header → filter bar → view
tabs → the selected view. The filter bar is mounted **once, above** the view
switch, so text typed but not yet committed survives a view change.

| View | Portfolio | Project |
| --- | --- | --- |
| Overview | overview table with totals and the Platform row; compact cost strip (period total, top models / runners / flows, link to Cost) | overview row plus per-flow breakdown; compact cost strip; Agentization; Run autonomy funnel |
| Cost | token tiles, By model, By runner, **By flow**, By run kind, Budget pressure | same |
| Quality | correction tiles; per-project quality table; node heatmap; Autonomy Score; Signals; Artifacts | correction tiles; per-flow quality table; heatmap; Autonomy Score; Signals; Artifacts; node drill-down |
| Harness | Sensor firing, Control effectiveness, Coverage map | same |

### Overview table (Implemented)

Column groups, left to right: **Project** · **Tasks** (in work, taken into work)
· **Runs** (flow, scratch, agent) · **In flight** (queued, executing, waiting on
human, review, crashed) · **Settled** (delivered, PR open, result only, failed,
abandoned). Then a totals row, and — for a global admin with at least one
project-less run in the period and no `project=` filter in effect — a
**Platform** row whose task cells are empty. Sub-rows leave their task cells
empty too: the breakdown splits runs, not tasks.

The table appears whenever the period holds work on EITHER axis. A period with
tasks still in work but no run started inside it still renders — the tasks are
the number that case exists to show. The empty state is for a period holding
neither.

The table does **not** drop columns responsively: it lives in one
`overflow-x-auto` container with a `min-w-[…]`, so the page itself never scrolls
horizontally and no `<th>`/`<td>` pair can fall out of step. A `live` band marks
a table holding at least one in-flight run (the existing `volatile` convention).

A numeric run cell is a link into the ledger, filtered to exactly that cell —
**when the ledger can reproduce it.** The link carries every kind constraint the
cell was counted under: the bar's selected run kind, the row's own kind, and the
column's kind. Three classes stay plain numbers: a per-flow sub-row on the
project page (the ledger has no flow filter); the **Platform** row (the ledger is
`INNER JOIN projects`, so it can never return a project-less run — and a link
without `project=` widens to every project instead of narrowing); and a cell
whose constraints name different kinds, such as the Flow column of a `scratch`
sub-row, which reads `0` precisely because the row holds no flow run. *(Designed
— ADR-233)* For global admins, overview `scratch` cells include anonymized
`private` scratches in the aggregate count while the linked `/runs` ledger
filters them out when the admin is not the author. See
[`../system-analytics/observatory.md`](../system-analytics/observatory.md)
→ "Count = list".

Below it sits the **compact cost strip**: the period token total, the top three
models / runners / flows, and a link to the Cost view.

### Filter bar (Implemented)

One client-owned bar, **no Apply button**. Fields by view:

| Field | Views |
| --- | --- |
| Period (`7d` / `30d` / `90d` presets, plus `from` / `to` dates) | all |
| Run kind (`all \| flow \| scratch \| agent`) | all |
| Project (`project=<slug>`) | portfolio only |
| Flow, Node | Quality, Harness |
| Artifact kind, Artifact definition | Quality |

That table is the FILTER contract, not just the render one: a param the view
does not own is dropped when the URL is parsed, so a bookmark or a stale link
cannot narrow the page through a control it does not show.

Presets and selects apply immediately. The date controls apply a complete
range together and show the effective UTC dates after clamping. Flow, node and
artifact search apply after 300 ms of inactivity. A field’s Clear removes that
field immediately. The bar’s Clear restores the 30-day period, the default Run
kind, all visible projects in the portfolio, and no drill-down filters. It
keeps the current view and project path. View links carry pending changes and
drafts that the destination supports. Browser history discards unapplied
drafts and restores the URL selection. See [shared filter controls](components.md).

### Existing regions

The project page also shows:

- agentization panel: lines headline, merge/PR secondary rate, a daily
  target-branch-share bar chart (with gaps rather than fabricated zeroes for
  insufficient daily evidence), flow/scratch/agent buckets, volatility and
  `as of` freshness;
- all-run autonomy/human-touch/promotion funnel;
- cost and budget kind attribution;
- visible `flow runs` scope labels on correction, autonomy, signals, harness,
  artifact, coverage, and node panels. The Harness coverage card is a
  node-by-control matrix: guide count, blocking/advisory gate counts, and
  observed executions; amber rows mark guides without sensors. Sensor firing
  stays compact when it has no gate executions and does not stretch to match a
  taller adjacent card.

For scratch or agent selection, flow-ledger panels show an explicit
not-applicable state instead of relabeling flow-only values; **(Implemented,
ADR-178)** that state becomes the whole Quality and Harness view, and the Quality
layout uses a responsive grid with `items-start` and no fixed aside, so an empty
ledger is one short card rather than a viewport. The portfolio route does not
show agentization or the funnel.

## States

```mermaid
stateDiagram-v2
    [*] --> Loading
    Loading --> Ready: cached denominator and sufficient N
    Loading --> Insufficient: cache missing / low N / zero denominator
    Ready --> Volatile: active project run exists
    Volatile --> Ready: active runs terminal
    Ready --> FlowOnlyNA: scratch or agent segment on flow ledger
    FlowOnlyNA --> Ready: all or flow segment
    Ready --> Pending: filter changed (aria-busy, ADR-178)
    Pending --> Ready: server component re-rendered
    Loading --> ReadError: authorized read failure
```

No state has a reconcile, fetch, promotion, target, benchmark, A/B, or
write-back action. Missing/ambiguous PR attribution or unavailable cache stays
insufficient, never estimated.

**(Implemented, ADR-178)** Two additional states:

- **Pending** — a filter change is in flight. The bar sets `aria-busy` and shows
  a text-plus-color indicator until the server component has re-rendered; the
  previous content stays visible and nothing is cleared.
- **Uncommitted draft** — a free-text field holds text the URL does not carry.
  The value stays on screen and an accessible hint (`aria-describedby`) says it
  is awaiting the debounce or navigation.
- **View × run kind not applicable** — with `runKind ∈ {scratch, agent}`, the
  Quality and Harness views render the flow-ledger not-applicable state as the
  **whole** view. Overview and Cost stay fully populated for those kinds.

## Data & APIs

Server-component queries bulk-read final `runs` delivery evidence,
`repo_delivery_rollups`, cost/budget rows, and existing ledger data. The
repository scanner alone fetches and writes its cache; no public page API is
introduced. See [`../system-analytics/observatory.md`](../system-analytics/observatory.md)
and [`../system-analytics/scheduler.md`](../system-analytics/scheduler.md).

**(Implemented, ADR-178)** The overview adds `getObservatoryOverview`
(`web/lib/queries/observatory-overview.ts`): two grouped SELECTs on the portfolio
— runs by `(project_id, run_kind, bucket)` and tasks by `project_id` — plus one
more on the project route for the per-flow / per-kind sub-rows. The query count is
**fixed**, independent of how many projects are visible. Still RSC only: no new
route, no migration, no index. *(Implemented — ADR-233)* `observatory.ts` and
`observatory-overview.ts` retain `private` scratches in aggregate counts/tokens/costs
for global admins and filter other users' `private` scratches out via
`scratchRunVisibleSql` for non-admin members and viewers.

## i18n

`web/messages/en.json` and `web/messages/ru.json` carry every new segment,
scope, freshness, insufficiency, volatility, kind, and not-applicable label;
the parity test requires matching key sets.

**(Implemented, ADR-178)** New families: `observatory.views.*` (the four view
names plus the tablist's accessible `label`),
`observatory.period.*` (presets, from/to, clamped, pending), `observatory.overview.*`
(title, column groups, project/platform/total, empty, live hint, open-in-ledger),
`observatory.uncommitted` (the not-applied draft hint),
`observatory.cost.byFlowTitle` + `observatory.cost.periodScoped` (replacing
`costBreakdown.storedLifetime`), `observatory.quality.*`, `runsList.filters.{kind,bucket}`.

Two **top-level** namespaces carry vocabulary more than one screen renders, so
no two surfaces can end up with different words for one value:

- **`runBucket.*`** — the ten D3 outcome names, read by the overview table and
  the `/runs` ledger's outcome select.
- **`runKind.*`** — `flow` / `scratch` / `agent`, read by the overview table's
  Runs columns, the filter bar's run-kind select, the Agentization panel's
  buckets, the By-flow cost card's flow-less pseudo-rows, and the `/runs`
  ledger's kind select. It replaces the per-surface copies under
  `observatory.overview.kind.*` and `observatory.agentization.*`, which had
  already drifted in RU ("Флоу" vs "Flow", "Черновой" vs "Scratch").

## Linked artifacts

- [ADR-134](../decisions.md#adr-134-observatory-agentization-and-commit-provenance)
- [ADR-178](../decisions.md#adr-178-observatory-overview-table-day-aligned-period-url-views-and-auto-apply-filters)
- [ADR-233](../decisions.md#adr-233-per-conversation-visibility-controls-for-project-scoped-scratch-runs)
- [`components.md`](components.md)
- [`runs/list.md`](runs/list.md)
- [`../system-analytics/observatory.md`](../system-analytics/observatory.md)
- [`../system-analytics/runs.md`](../system-analytics/runs.md)
- [`../db/runs-domain.md`](../db/runs-domain.md)
