# Observatory domain

> **Status: Implemented.** Observatory is the Wave-1 read-only metrics surface
> for correction pressure, autonomy, and repeatable harvestable signals. It
> builds on the graph engine's `node_attempts` ledger, the typed-artifact
> evidence index, readiness verdict calibration, and HITL timing rows. Locked decision:
> [ADR-059](../decisions.md#adr-059-read-only-observatory-formulas-and-harvest-priority).
> The **harness adequacy & coherence** layer below is **(Implemented)** —
> sensor firing-rate, never-fired flags, per-control effectiveness, and the
> per-flow coverage map. Locked decision:
> [ADR-073](../decisions.md#adr-073-harness-adequacy--coherence-metrics-read-only-observatory-extension).

## Purpose

Observatory turns the existing run, node, gate, HITL, and artifact ledgers into
read-only operational metrics. Its boundary is aggregate read models and UI
surfaces for portfolio, project, flow, artifact, and node drill-downs. It does
not mutate Flow definitions, create recommendations, schedule work, inspect raw
payloads, or add persistence. The goal is to prove which correction and
autonomy patterns are repeatable enough to justify a later write-side learning
loop.

Implemented surfaces are `web/lib/queries/observatory.ts`,
`web/lib/queries/observatory-core.ts`,
`web/lib/queries/observatory-signals.ts`, `/observatory`, and
`/projects/[slug]/observatory`. They reuse existing tables only.

## Domain entities

- **Observatory scope** — the visible project set plus optional filters:
  `projectId`, `flowId`, `nodeId`, `artifactKind`, `artifactDefId`, and the
  Observatory period below. Scoping is by `runs.started_at`.
- **Observatory period (Implemented, ADR-178)** — the half-open UTC-day interval
  `[since, until)` every windowed read shares. Expressed in the URL either as a
  preset (`windowDays=7|30|90`, any other integer clamped to `1..365`) or as an
  inclusive custom range (`from=YYYY-MM-DD&to=YYYY-MM-DD`); `from`/`to` wins when
  both are present, absent resolves to `windowDays=30`, and a span over 365 days
  moves `since` forward and marks the period `clamped`. `from > to` or an
  unparsable date drops the custom range and the preset default applies. The
  resolver takes an explicit `now` and produces whole UTC days, so a preset
  window starts at 00:00Z of its first day.
- **Overview row (Implemented, ADR-178)** — one aggregate row per visible project
  (plus a totals row, and on the project page one sub-row per `flows.flow_ref_id`
  and per flow-less run kind): tasks in work / taken into work, run counts per
  `run_kind`, and run counts per outcome bucket.
- **Outcome bucket (Implemented, ADR-178)** — the exactly-one classification of a
  run into `Queued | Executing | WaitingOnHuman | Review | Crashed | Delivered |
PrOpen | ResultOnly | Failed | Abandoned`. The in-flight five are
  `WORK_IN_FLIGHT_STAGES` (`web/lib/work/stage.ts`) by name; the settled five
  refine them with the promotion and PR-lifecycle facts (ADR-140/141). Workspace
  columns are read from the run's **latest** `workspaces` row (`ORDER BY
created_at DESC, id ASC LIMIT 1`) — `workspaces.run_id` is not unique. Never
  persisted.
- **Platform row (Implemented, ADR-178)** — the overview row for runs with
  `project_id IS NULL` (today: the Studio assistant scratch run, ADR-097). Read
  only for a global `admin`, rendered only when it holds at least one run in the
  period, and its task cells are empty.
- **Correction metric** — a DTO containing `runCount`, `reworkCount`,
  `retryCount`, `correctionRate`, grouping keys, and display metadata that marks
  the value as an unbounded pressure ratio.
- **Autonomy metric** — a DTO containing `totalSeconds`, `waitSeconds`,
  `openWaitCount`, `autonomyScore`, `volatile`, and
  `reviewDwellExcluded=true`.
- **Signal cluster** — a read-only observation with `kind`, `title`, `scope`,
  `occurrenceCount`, `affectedRunCount`, `affectedProjectCount`,
  `priorityScore`, redacted examples when text is explicitly approved, and
  drill-down parameters.
- **Contributing evidence** — run ids, node attempts, gate results,
  HITL waits, and artifact-instance links that explain an aggregate row without
  exposing server-only handles or raw payloads.
- **Sensor firing stats (Implemented)** — per `(projectId, flowId, nodeId,
gateId)` group and per gate `kind` rollup: terminal-status counts
  (`passed/failed/stale/skipped/overridden`), `executions`, and `fail_rate`
  per the ADR-073 formulas.
- **Never-fired flag (Implemented)** — a per-gate boolean raised when a
  declared, sufficiently-executed gate has zero `failed + stale` results in the
  window; threshold `MAISTER_HARNESS_NEVER_FIRED_MIN` (default 10) is read at
  the query layer and passed into the pure rollup as a parameter.
- **Control effectiveness (Implemented)** — per-gate rework-follow rates +
  lift, and per-capability (`runs.resolved_capability_set.capabilities[].refId`)
  with/without correction-rate comparison; runs with a null capability set are
  excluded.
- **Coverage map (Implemented)** — per flow (revisions used by scoped runs,
  joined via `runs.flow_revision_id`): per-node declared gate counts by `mode`,
  blocking count, guide-side presence (skills/rules/restrictions in node
  `settings`), and the "guides without sensors" imbalance flag.

## State machine

Observatory has no persisted state machine. It is a pure classification and
aggregation layer over current rows. Active runs are included in metrics but
MUST carry `volatile=true` because their attempts, waits, and ending timestamp
can still change.

## Cost dimension (ADR-087 cost accounting + ADR-101 budget + ADR-117 reconcile/runner)

The cost dimension is read-only and groups derived token/cost rollups by
project, Flow, and node. **(Implemented, ADR-178)** Every cost read is scoped to the
Observatory period by the joined `runs.started_at ∈ [since, until)` — cost is not
a lifetime total. It does not read raw prompts, raw adapter lines, env
values, or secret-bearing payloads. Its source inputs are:

- `runs.started_at`, `runs.ended_at`, `runs.flow_id`, `runs.flow_revision_id`,
  `run_sessions.runner_snapshot` (per session), and the run-level cost rollup
  (`run_cost_rollups`, incl. its `by_model` and `by_runner` jsonb breakdowns);
- `node_attempts.started_at`, `node_attempts.ended_at`, and node-attempt cost
  rollups;
- enriched `cost.jsonl` records as the reconciliation source of truth — read
  **only** on the reconcile write paths below, never in the read path.

Token kinds are `input`, `output`, `cache_read`, and `cache_creation`.
Resume tax is the subtotal of records marked as resume/checkpoint overhead.
Active run cost rows render `volatile=true` for the same reason active autonomy
rows do: open runs can still append cost records or finish node attempts.

The UI adds a cost tab/filter set to the existing Observatory surfaces. It is
view-only: no write route, no background job, no recommendation mutation, and
no Flow/package edits. Rollups may be persisted by the runs domain for
efficient reads, but Observatory only consumes them through bulk read-model
queries and reconciles labels/denominators with the rest of the page.

### Model & runner breakdown (Implemented, ADR-117)

The project/portfolio model + runner breakdown and the two reconcile triggers
below are **Implemented**. The base token totals (ADR-087) and budget pressure
(ADR-101) were already **Implemented**.

`getProjectObservatory` / `getPortfolioObservatory` expose, alongside the flat
token totals, two grouped breakdowns over the persisted rollup columns:

- **`byModel`** — keyed by the cost record `model` string (`"unknown"` when
  absent), summed across every in-scope `run_cost_rollups.by_model`.
- **`byRunner`** — keyed by a snapshot-derived stable label `runnerKey =
"<adapter>/<model>"` (e.g. `claude/claude-sonnet-4-6`), summed across every
  in-scope `run_cost_rollups.by_runner`. The key is derived from
  `run_sessions.runner_snapshot` (not the catalog FK), so a deleted runner row
  never erases historical attribution. Cost with no matching `run_sessions` row
  buckets under `"unknown"`.
- **`byFlow` (Implemented, ADR-178)** — keyed by `flows.flow_ref_id` joined from
  `run_cost_rollups.flow_id`, with `scratch` and `agent` pseudo-rows carrying the
  flow-less kinds, and an `"unknown"` row for a flow run whose `flows` row is
  gone — attribution is never erased by a deleted catalog row. Sorted like the
  other two (totalTokens desc, then key).

**Conditional by-runner precision.** The multi-runner split is _exact_ only when
a flow declares multiple logical sessions (distinct `sessionName` per node →
distinct `run_sessions` rows with distinct snapshots). A single-session flow,
and every scratch/agent run, maps all cost to one runner via `sessionName =
"default"` — correct, not a loss. There is no per-node runner split below session
granularity.

Both breakdowns are pure reads over the two jsonb columns — they add **no** new
HTTP surface (the project/portfolio Observatory is RSC).

### Reconcile triggers (ADR-117)

`run_cost_rollups` rows are written only by `reconcileRunCostRollups`. Because
Observatory is read-only, reconciliation runs on **write paths** only, via two
triggers with split roles:

- **`system_sweep` backstop — the completeness guarantee.** Keys on
  `runs.ended_at` (set on _every_ terminal transition, NULL for active runs),
  **not** a terminal-status allow-list and **not** a domain event. This is
  required because **scratch success emits no terminal domain event** (`run.done`
  is emitted only by promotion; only `run.failed` / `run.crashed` /
  TTL-`run.abandoned` are emitted) — an `ended_at`-keyed sweep is therefore the
  only reliable way to include a finished scratch run that fired no event, plus
  pre-existing history and late cost-flush races. Progress is tracked by the
  durable `runs.cost_reconciled_at` marker (stamped on every attempt) so an
  unreconcilable run settles after one attempt (no starvation of newer runs) and
  a pre-`0083` rollup with empty `by_runner` is backfilled once. Predicate:
  `ended_at IS NOT NULL AND ended_at > now − lookback AND (cost_reconciled_at IS
NULL OR cost_reconciled_at < ended_at + SETTLE_GRACE)`. `SETTLE_GRACE` (~2 min)
  forces one extra re-reconcile so the supervisor's async final `cost.jsonl`
  flush is captured; a settled run is skipped. Lookback =
  `MAISTER_COST_RECONCILE_LOOKBACK_HOURS` (default 168h). See
  [scheduler.md](scheduler.md).
- **`cost-rollup-reconcile` domain-event consumer — the low-latency fast-path.**
  Subscribes to the existing terminal kinds (`run.done | run.failed |
run.crashed | run.abandoned`; no new event kind), `startFrom: "now"`
  (forward-only — the sweep owns backfill). It is **poison-safe**: it reconciles
  each run inside a per-run try/catch that logs WARN and never throws, so a
  single permanently-failing run cannot stall the dispatch cursor. It is a
  fast-path for terminals that _do_ emit, **never** the completeness guarantee.
  See [domain-events.md](domain-events.md).

Both rely on `reconcileRunCostRollups` idempotency (at-least-once dispatch +
sweep re-reconcile); a re-reconcile after a runner/session change refreshes
`by_runner` with no stale buckets.

### TS contract

```ts
interface CostDimensionRow {
  key: string; // model string, or "<adapter>/<model>", or "unknown"
  label: string; // display label (same as key today)
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheCreationTokens: number;
  totalTokens: number; // sum of the four kinds
}

interface ObservatoryCostSummary {
  // …existing flat totals (inputTokens, …, resumeTokens, totalTokens,
  // projectCount, flowCount, nodeCount)…
  byModel: CostDimensionRow[]; // sorted by totalTokens desc, then key
  byRunner: CostDimensionRow[]; // sorted by totalTokens desc, then key
  byFlow: CostDimensionRow[]; // (Implemented, ADR-178) flow_ref_id + scratch/agent
}
```

The cost tab also surfaces **budget pressure** (ADR-101, Implemented): a
read-only count of token-budget breaches in the window, sourced project-scoped
from `domain_events` — escalations (`kind = 'run.escalated'`,
`payload->>'reason' = 'budget_exceeded'`) and terminations (`kind =
'run.failed'`, `payload->>'reason' in ('budget_exceeded', 'BUDGET_EXCEEDED',
'budget_breach', 'budget_restart', 'budget_abandoned')` — the terminate reason
is not normalized across flow/scratch/agent/tree-root and ADR-125 adds restart
and human-abandon reasons). `budget_parked` is intentionally excluded because
that path emits `run.abandoned` after preserving the work product. The WARN rung
is a `logExecPolicyAction` log line with no domain event and is therefore NOT
surfaced here. One grouped scan, no per-run loop, no new route.

UI/test acceptance:

| Surface                               | Acceptance and states                                                                                                                                                                                                        | Test owner                                                                                                          |
| ------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------- |
| Portfolio Observatory cost tab/filter | Groups by project and Flow, shows token totals by kind, model breakdown, resume-tax subtotal, honest denominators, volatile marker for active runs, and useful empty state for no cost rows. All labels have EN/RU messages. | `web/e2e/multi-run-cost-policy.spec.ts`; `web/lib/queries/__tests__/observatory-cost*.test.ts`                      |
| Project/node drill-down               | Filters preserve URL-synchronized Observatory state, show node-attempt token totals/durations, and render "insufficient data" instead of fake zeroes when the denominator is too small.                                      | `web/e2e/multi-run-cost-policy.spec.ts`; pure rollup tests                                                          |
| Read-only failure mode                | Missing or stale derived rollups show a bounded warning/empty row; the UI never triggers recomputation through a mutating HTTP route and never polls raw `cost.jsonl`.                                                       | `web/e2e/multi-run-cost-policy.spec.ts`; query integration tests                                                    |
| Runner breakdown card                 | Portfolio + project cost tab render a "By runner" card with `<adapter>/<model>` rows, an `"unknown"` row for unattributed cost, an empty-state row, and EN/RU labels.                                                        | `web/components/observatory/__tests__/observatory-components.test.ts`; `web/e2e/observatory-cost-breakdown.spec.ts` |

### Acceptance & edge-case register (ADR-117)

Each criterion maps to exactly one owning test (minimum overlap — the sweep-only
and poison cases live only in the Phase-2 integration specs, not duplicated at
the unit layer).

| Criterion / edge case                                                                 | Owning test                                 |
| ------------------------------------------------------------------------------------- | ------------------------------------------- |
| Scratch run included without being opened (rollup written by a trigger)               | `cost-rollup-reconcile.integration.test.ts` |
| Scratch success with **no** terminal event → included via the `ended_at` sweep        | `cost-reconcile-sweep.integration.test.ts`  |
| Multi-model split in `by_model`                                                       | `cost-rollups.test.ts`                      |
| Multi-session flow → multi-runner split in `by_runner`                                | `cost-rollups.integration.test.ts`          |
| Single-session flow with N nodes → exactly one runner bucket (D2a)                    | `cost-rollups.integration.test.ts`          |
| `"unknown"` runner bucket (cost record with no `run_sessions` row)                    | `cost-rollups.integration.test.ts`          |
| Idempotent re-reconcile after session runner change → no stale `by_runner` key        | `cost-rollups.integration.test.ts`          |
| Poison-message safety: always-failing run never stalls the consumer cursor            | `cost-rollup-reconcile.integration.test.ts` |
| Late cost-flush captured via `SETTLE_GRACE` re-reconcile                              | `cost-reconcile-sweep.integration.test.ts`  |
| Long-settled rollup skipped (no redundant disk read)                                  | `cost-reconcile-sweep.integration.test.ts`  |
| Read-only boundary: `getCostSummary` performs no reconcile / no `cost.jsonl` read     | `observatory-cost.integration.test.ts`      |
| Resume tax not double-counted into the session bucket                                 | `cost-rollups.test.ts`                      |
| Project-less local-package run handled gracefully                                     | `cost-rollup-reconcile.integration.test.ts` |
| Empty project → `byModel: []`, `byRunner: []`                                         | `observatory-cost.integration.test.ts`      |
| Project/portfolio `byModel` + `byRunner` summed across runs, sorted deterministically | `observatory-cost.integration.test.ts`      |

## Process flows

### Aggregate read path

The read model batches by visible project and run ids, then reduces in memory
through pure helpers.

```mermaid
flowchart TD
    U[Authenticated user] --> V[Resolve visible projects]
    V --> F[Apply lookback and filter params]
    F --> R[Bulk read runs]
    R --> N[Bulk read node_attempts]
    R --> G[Bulk read gate_results]
    R --> H[Bulk read hitl_requests]
    R --> A[Bulk read artifact_instances]
    N --> C[rollupCorrectionMetrics]
    H --> AU[rollupAutonomyMetrics]
    G --> S[rankSignalClusters]
    A --> C
    C --> DTO[Observatory DTOs]
    AU --> DTO
    S --> DTO
    DTO --> UI[Portfolio, project, and node drill-down]
```

### Correction rate formula

`correction_rate = (rework_count + retry_count) / run_count`

- `run_count` is the distinct count of `runs.id` in scope where
  `run_kind = 'flow'` and at least one `node_attempts` row exists.
- `rework_count` counts `node_attempts.status = 'Reworked'`, MINUS the rows
  whose `decision` is a non-correction provenance marker (see below). The status
  is written by the graph runner after a manifest-declared rework transition is
  selected — and also by the two re-entries that reuse the same mechanism
  without being corrections.
- `retry_count` is the sum of `max(node_attempts.attempt) - 1` per
  `(run_id, node_id)`, MINUS that node's non-correction closes.
- **Non-correction closes (ADR-161, ADR-175).** `decision='operator_interrupt'`
  (an operator node interrupt) and `decision='crash_recover'` (an operator
  Recover of a crashed agent node) each advance `attempt` exactly like a genuine
  retry, so both counters subtract them — the `NON_CORRECTION_DECISIONS` set in
  `flows/graph/attempt-decisions.ts`. Excluding them from `rework_count` alone
  would still report a fabricated rate, because `retry_count` would keep
  counting the same event. See [`flow-graph.md`](flow-graph.md).
- Artifact grouping joins `artifact_instances` through `node_attempt_id` when
  available and otherwise groups by `kind`.
- The result is an unbounded pressure ratio. A value greater than `1` means
  more than one correction event per run.

Worked examples use `now = 2026-06-05T12:00:00.000Z`.

| Example                              | Rows in scope                                                                                                | Expected                                                          |
| ------------------------------------ | ------------------------------------------------------------------------------------------------------------ | ----------------------------------------------------------------- |
| No runs                              | zero eligible flow runs                                                                                      | `runCount=0`, `correctionRate=0`, empty groups                    |
| Rework plus second human review      | one run, node `implement` attempts `1,2`; node `review` attempts `1,2`; first review has `status='Reworked'` | `runCount=1`, `retryCount=2`, `reworkCount=1`, `correctionRate=3` |
| Legacy run without node attempts     | one flow run, zero `node_attempts`                                                                           | excluded from denominator and numerator                           |
| Artifact with null `artifact_def_id` | artifact linked to a contributing node attempt with `kind='log'`                                             | included in artifact bucket `kind:log`                            |

### Autonomy Score formula

`autonomy_score = 1 - sum(gate_wait_time) / total_run_time`

```mermaid
flowchart TD
    R[Run interval started_at to ended_at or now] --> W[Collect HITL wait intervals]
    W --> C[Clamp waits to run interval]
    C --> M[Merge overlapping intervals]
    M --> S[Sum merged wait seconds]
    R --> T[Compute total run seconds]
    S --> A[1 - waitSeconds / totalSeconds]
    T --> A
    A --> O[Clamp final score to 0..1]
```

- `gate_wait_time` is built from `hitl_requests.created_at` to
  `coalesce(responded_at, now)`.
- Every wait interval is clamped to the run interval
  `[started_at, coalesce(ended_at, now)]`.
- Overlapping waits are merged before summing.
- `total_run_time` uses `coalesce(runs.ended_at, now) - runs.started_at` and is
  clamped to at least one second.
- Review and promotion dwell without a `hitl_requests` row are excluded in the
  current scope.
  The UI MUST label this metric as HITL wait share and carry
  `reviewDwellExcluded=true`.

Worked examples use `now = 2026-06-05T12:00:00.000Z`.

| Example                   | Rows in scope                                                                | Expected                                                                                         |
| ------------------------- | ---------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------ |
| Active run with open HITL | run `11:00..now`, one open HITL `11:30..now`                                 | `totalSeconds=3600`, `waitSeconds=1800`, `openWaitCount=1`, `autonomyScore=0.5`, `volatile=true` |
| Overlapping waits         | run `10:00..11:00`, waits `10:10..10:30` and `10:20..10:40`                  | merged wait is `10:10..10:40`, `waitSeconds=1800`, `autonomyScore=0.5`                           |
| Review dwell without HITL | run `10:00..11:00`, no `hitl_requests`, run sat in `Review` after completion | `waitSeconds=0`, `autonomyScore=1`, `reviewDwellExcluded=true`                                   |
| Zero-duration run         | run starts and ends at same timestamp                                        | denominator clamps to one second                                                                 |

### Signal clustering

Signal clustering ranks repeatable structured observations. It never offers a
mutation action.

```mermaid
flowchart TD
    H[hitl_requests structured columns] --> R[Rework clusters]
    G[gate_results status and verdict JSON] --> GV[Gate verdict clusters]
    N[node_attempts attempts and errors] --> RT[Retry clusters]
    A[artifact_instances kind and definition ids] --> RT
    R --> P[Repeatability priority]
    GV --> P
    RT --> P
    P --> L[Top signals list]
```

- Rework clusters use `hitl_requests.decision`, `rework_target`,
  `workspace_policy`, `step_id`, and joined `runs.flow_id`. Optional
  node-attempt context joins on `(run_id, node_id = step_id)`.
- Gate clusters use `gate_results.kind`, `gate_id`, `status`,
  `verdict.verdict`, `verdict.calibration.outcome`,
  `verdict.recommendedAction`, and normalized `verdict.reasons[]`.
- Retry clusters use `(flow_id, node_id, node_type, error_code, exit_code)`,
  plus artifact kind/definition ids when linked.
- `priorityScore` is derived from occurrence count, affected run count, affected
  project count, and extra weight for failed or stale blocking gates.
- The HITL `criticality` and `human_confidence` fields are optional future
  multipliers.

### Harness adequacy & coherence rollup (Implemented)

The harness layer answers "is the harness sensing anything, and do its controls
matter" over the same scoped window. It extends the existing bulk read path
with two run columns (`runs.resolved_capability_set`, `runs.flow_revision_id`)
and exactly ONE new bulk SELECT (`flow_revisions` by the distinct revision ids
of scoped runs, manifests parsed in TS). All formulas are normative in
[ADR-073](../decisions.md#adr-073-harness-adequacy--coherence-metrics-read-only-observatory-extension)
and are not restated here.

```mermaid
flowchart TD
    R[Bulk read runs incl. resolved_capability_set + flow_revision_id] --> FR[Bulk read flow_revisions for distinct revision ids]
    R --> G[Bulk read gate_results]
    R --> N[Bulk read node_attempts]
    FR --> DM[Parse manifests: declared gates + node settings guides]
    G --> FS[rollupGateFiringStats]
    DM --> NF[detectNeverFired with minExecutions param]
    FS --> NF
    G --> CE[rollupControlEffectiveness: gate failed/passed vs rework-follow]
    N --> CE
    R --> CAP[rollupCapabilityEffectiveness: with vs without refId]
    N --> CAP
    DM --> CM[buildCoverageMap: gates by mode + guides per node]
    FS --> CM
    NF --> DTO[harness DTO: firing, neverFired, effectiveness, coverage]
    CE --> DTO
    CAP --> DTO
    CM --> DTO
    DTO --> UI[Harness section on portfolio + project observatory pages]
```

- The rollups are pure functions over bulk rows; the never-fired threshold
  (`MAISTER_HARNESS_NEVER_FIRED_MIN`, default 10) is read once at the query
  layer (instance-config pattern) and passed in as `minExecutions` (ADR-059
  explicit-parameter style).
- Declared gates come from `flow_revisions.manifest` →
  `nodes[].pre_finish.gates[]`; guide-side presence comes from node `settings`
  (selected skills/rules/restrictions). The declared set per flow is the union
  across the revisions used by scoped runs.
- Display follows the honest-N rule: every rate renders with its denominator,
  and groups with fewer than 3 executions render "—", never `0%`.

- Observatory MUST be read-only: no DB writes, filesystem writes, supervisor
  calls, background jobs, or state-changing routes are part of the
  Observatory surface.
- Cost dimensions (ADR-087 totals, ADR-117 model/runner breakdown) MUST preserve
  the read-only boundary: Observatory reads derived cost rollups and bulk
  run/node rows only; it never triggers recomputation through a mutating route,
  never calls any `reconcile*` function, and never reads raw `cost.jsonl`
  payloads in a request loop. Reconciliation lives only on the ADR-117 write
  paths (the `cost-rollup-reconcile` consumer and the `system_sweep` backstop).
- Formula helpers MUST accept an explicit `now` and MUST NOT call `Date.now()`
  internally.
- `correction_rate` MUST use `node_attempts.status = 'Reworked'` for rework
  and `max(attempt) - 1` per `(run_id, node_id)` for retries, and MUST subtract
  the run-node's `NON_CORRECTION_DECISIONS` closes (`operator_interrupt`,
  `crash_recover`) from **both** terms — never from one.
- `correction_rate` MUST be rendered as an unbounded pressure ratio, never as a
  percentage.
- Autonomy wait time MUST clamp HITL intervals to their run interval and merge
  overlaps before summing.
- Active runs MUST be included by default and marked `volatile=true`.
- Review or promotion dwell without `hitl_requests` MUST be excluded and exposed
  as `reviewDwellExcluded=true`.
- Portfolio, project, and node drill-down surfaces MUST use shared rollup
  helpers for formula consistency.
- Read-model queries MUST bulk-fetch by visible project and run ids; per-run
  query loops are forbidden.
- Child bucket `runCount` values MUST reconcile to parent rows by set union, not
  by numeric sum.
- Signal clusters MUST use structured metadata first and MUST NOT read raw
  prompts, raw artifact payloads, cost payloads, env values, or secret-bearing
  fields.
- UI labels MUST say signals or patterns, not recommendations or automatic
  fixes.
- **(Implemented)** Harness rollups MUST be computed on-the-fly from the
  bulk rows with exactly ONE additional bulk SELECT (`flow_revisions` by
  distinct scoped revision ids) — no caching, no read-model table, no per-run
  query loops, no schema change, no new HTTP route.
- **(Implemented)** The never-fired flag MUST raise only when the gate is
  declared in ≥1 revision used by scoped runs AND
  `executions >= MAISTER_HARNESS_NEVER_FIRED_MIN` AND `failed + stale == 0`;
  the threshold MUST be passed into the pure rollup as a parameter, never read
  from env inside it.
- **(Implemented)** Capability effectiveness MUST exclude runs whose
  `runs.resolved_capability_set` is null (never counted as "without"); coverage
  MUST exclude runs whose `runs.flow_revision_id` is null from the declared
  side while keeping their firing stats.
- **(Implemented)** Every harness rate MUST render with its denominator, and
  any group with `executions < 3` MUST render as "—" (insufficient data), never
  as `0%`.
- **(ADR-101 / ADR-125 — Implemented)** Budget surfacing MUST read
  `domain_events` project-scoped by `occurred_at` within the window via ONE grouped SELECT
  (escalations = `run.escalated`/`budget_exceeded`; terminations =
  `run.failed`/{`budget_exceeded`, `BUDGET_EXCEEDED`, `budget_breach`,
  `budget_restart`, `budget_abandoned`}); it MUST count only budget-reason
  failed events, MUST exclude `run.abandoned`/`budget_parked`, MUST NOT surface
  the WARN rung (no domain event), and MUST stay read-only (no actions, EN+RU
  labels).

## Overview read model (Implemented, ADR-178)

The overview answers, for one period, **what was launched per project, where it
is now, and what came out**. It is `getObservatoryOverview` in
`web/lib/queries/observatory-overview.ts` — grouped SELECTs only, no new table,
no new route.

### Period resolution (D1)

| Input | `since` | `until` |
| --- | --- | --- |
| `windowDays=N` (preset or clamped `1..365`) | `startOfUtcDay(now) − (N − 1) days` | `startOfUtcDay(now) + 1 day` |
| `from=A&to=B` (both inclusive, `A ≤ B`) | `dateStart(A)` | `nextDateStart(B)` |
| both present | custom wins | custom wins |
| `from > to`, or an unparsable date | preset default applies | preset default applies |
| span > 365 days | moved forward to `until − 365 days`, `clamped = true` | unchanged |

The resolver takes an explicit `now` (never `Date.now()` internally) and uses the
same `dateStart` / `nextDateStart` helpers `/runs` filters by, which is what
makes the drill-down counts match. The filter bar renders the **effective**
values, never the requested ones.

### Launched work (D2)

Apply [private turn visibility](project-agent-conversations.md#edge-cases)
before aggregation. Only rows with `runs.agent_conversation_id IS NULL`
contribute to portfolio and project totals, breakdowns, outcome buckets,
agentization, funnel, cost or budget. This also applies to the conversation
owner, global administrators and reads without a viewer. A stale rollup or
event cannot make a private Run visible. Preserve unattributed legacy events
under the existing budget rules.

- **Runs**: one row per run with `runs.started_at ∈ [since, until)`, grouped by
  `run_kind` (`flow | scratch | agent`). Orchestrator children count as runs of
  their own kind.
- **Tasks in work in the period**: a task with ≥ 1 `flow` run whose in-work
  interval `[started_at, settled_at)` overlaps the period, i.e.
  `started_at < until AND (NOT settled OR ended_at IS NULL OR ended_at >
since)`. Both bounds are strict: a run that settled exactly at `since` belongs
  to the PREVIOUS period, not to both.
  **`settled` is the D3 classifier** (`runSettledSql` — the bucket `CASE`
  tested against the settled five), never a second status list. So a `Review`
  or `Crashed` run is in flight — a crashed run owes a recover/discard decision
  and a Review run awaits promotion — until its workspace is REMOVED, which D3
  already calls `Abandoned`; discarding the worktree closes the task's interval
  on both axes at once. A hand-kept status list would have said "Review and
  Crashed are never settled", and one crashed run nobody ever discarded would
  have held its task in "in work" in every future window.
  The `ended_at IS NULL` arm keeps a settled run that carries no end timestamp
  OPEN: we cannot prove when it settled, and claiming it settled before `since`
  would silently drop the task from the period.
- **Tasks taken into work in the period**: tasks whose `min(runs.started_at)`
  over their flow runs falls inside the period. No new column: `tasks.status =
'InFlight'` is written in the launching run's insert transaction
  (`web/lib/services/runs.ts`), so that minimum is the durable moment.
- Agent and scratch runs never contribute to the task columns.

Worked examples, all with `now = 2026-06-05T12:00:00.000Z` and `windowDays=30`
(so `since = 2026-05-07T00:00:00.000Z`, `until = 2026-06-06T00:00:00.000Z`):

| Fixture | Runs counted | `tasksInWork` | `tasksStarted` |
| --- | --- | --- | --- |
| Task launched `2026-04-20`, its only flow run still `Review` (`ended_at 2026-04-25`), worktree present | 0 (started before `since`) | 1 (not settled → interval open) | 0 |
| Same task, worktree REMOVED (D3: `Abandoned`) | 0 | 0 (settled at `ended_at`, before `since`) | 0 |
| Task first launched `2026-05-20`, run still `Running` | 1 | 1 | 1 |
| Task launched `2026-03-01`, run `Done` with `ended_at 2026-03-05` | 0 | 0 (settled before `since`) | 0 |
| Task launched `2026-04-10`, first run `Failed 2026-04-12`, second run started `2026-05-21` and `Done 2026-05-30` | 1 (the second) | 1 (second run overlaps) | 0 (earliest start precedes `since`) |
| Task launched `2026-05-10`, run `Done` with `ended_at 2026-05-12` | 1 | 1 (settled inside the period) | 1 |

### Outcome buckets (D3)

The classification is generated from `BUCKET_BY_RUN_STATUS` plus two refinement
arms, emitted as ONE SQL `CASE` fragment (`runOutcomeBucketSql`) that the
overview `GROUP BY`, the `/runs` ledger `bucket` predicate, and — through
`runSettledSql` — the D2 task-overlap rule all use. Workspace
columns come from `latestWorkspaceLateralSql` — the newest `workspaces` row by
`(created_at DESC, id ASC)`, the same row the ledger already reads its branch
from.

The rules below are an allow-list, stated exactly as the SQL gates them. The
table is byte-identical to the one in ADR-178 and the design record.

| Bucket | Rule |
| --- | --- |
| `Queued` | `status = Pending` |
| `Executing` | `status ∈ {Running, WaitingOnChildren}` |
| `WaitingOnHuman` | `status ∈ {NeedsInput, NeedsInputIdle, HumanWorking}` |
| `Review` | `status = Review` and the workspace is not removed |
| `Crashed` | `status = Crashed` and the workspace is not removed |
| `Delivered` | `status = Done` and `workspaces.promotion_state = 'done'` and (`promotion_mode <> 'pull_request'` or `pr_state = 'merged'`) |
| `PrOpen` | `status = Done` and `promotion_state = 'done'` and `promotion_mode = 'pull_request'` and `pr_state ∈ {open, NULL}` |
| `ResultOnly` | `status = Done` and (`promotion_state = 'none'` or no workspace row) — ADR-165 result-only flows, agent runs without a worktree |
| `Failed` | `status = Failed` |
| `Abandoned` | `status = Abandoned`; **or** `Done` + `pull_request` + `pr_state = 'closed'` (closed without merge); **or** `Review` / `Crashed` with `workspaces.removed_at` set (the board's "historical evidence" rule in `deriveStage` / `deriveWorkStage`) |

`BUCKET_BY_RUN_STATUS satisfies Record<RunStatus, RunOutcomeBucket>` makes a
twelfth run status a compile error rather than a silently mis-bucketed column,
mirroring `STAGE_BY_RUN_STATUS`. The in-flight five equal `WORK_IN_FLIGHT_STAGES`
by name, so the Desk and the Observatory never disagree on a word.

The `Delivered` rule above reads `promotion_state = 'done'`, but the SQL does
NOT gate on it: `workspaces.promotion_state` is a plain `text NOT NULL DEFAULT
'none'` with no CHECK and no coupling to `runs.status`, so "a `Done` run never
carries `claiming` / `failed` / `reopened`" is an argument about the promotion
code, not a constraint. Those three combinations fall through the refinements to
the status map and classify as `Delivered`; the D3 matrix seeds and asserts
them, so a row nobody expects lands somewhere explicit instead of vanishing from
a total.

### Rows and visibility (D4)

Rows are the caller's visible projects (`getVisibleProjects`) sorted by name,
plus a totals row. The **Platform row** aggregates `project_id IS NULL` runs and
is read ONLY when the caller's `globalRole === "admin"` AND no `project=` filter
is in effect — a Platform row beside a single-project view answers a question
the reader did not ask. It never widens the project scope of any other query,
and its task cells stay empty, as do every sub-row's: the breakdown splits runs
by flow and kind, and tasks are counted per project only. On the project
page the row is followed by one sub-row per `flows.flow_ref_id` plus `scratch`
and `agent` sub-rows.

### Count = list

A numeric run cell that links opens `/runs?project=&from=&to=&kind=&bucket=`,
and its count MUST equal that page's `totalRows` for the same params. The
guarantee has two halves: the same day-aligned bounds (D1) and the same bucket
fragment (D3). The Observatory writes those param names by CALLING the ledger's
own `filtersToParams` (`web/lib/runs/list-params.ts`). Task cells link to the
project board instead.

**A cell links only when the ledger can reproduce it.** Two row classes cannot
be, and render as plain numbers:

- a **per-flow sub-row** — the ledger has no flow filter, so the link would open
  a list holding every flow's runs in that bucket. The `scratch` / `agent`
  sub-rows link normally, because `kind=` narrows them exactly;
- the **Platform row** — it counts `project_id IS NULL` runs and
  `listRunsPage` is `INNER JOIN projects`, so those runs are unreachable there.
  A link carrying no `project=` does not narrow to them; it WIDENS to every
  project's runs, which is the same defect in the other direction.

**A cell's link carries every kind constraint the cell was counted under**, and
there are three: the bar's selected `runKind`, the row's own kind (a `scratch` /
`agent` sub-row), and — in the three Runs columns — the column's kind. The read
model applies the selection to every count, so under `runKind=scratch` a project
row's bucket cells hold scratch runs alone and a link without `kind=scratch`
opens all three kinds. Where those constraints name DIFFERENT kinds the cell
counts nothing, and it renders as a plain number rather than linking: the Flow
column of a `scratch` sub-row reads `0` because the row holds no flow run, so a
`kind=flow` link would put the project's whole flow list behind a zero.

A cell whose count the ledger cannot reproduce opens nothing rather than a wrong
list. The database half of the Platform claim is pinned in
`lib/queries/__tests__/runs-list.integration.test.ts`; giving `/runs` a
project-less mode would make those cells linkable and is Phase-2 backlog.

## Implemented: agentization and run-kind scope (ADR-134)

**Status: Implemented.** ADR-134 extends the per-project, read-only Observatory
with delivery attribution. It does not change promotion policy, make a git
network call from a page request, write a row, or surface a portfolio headline.

### Entities and calculation

- **AI delivery evidence** is final, cleaned `runs.diff_stat` plus the final
  target SHA(s); it exists only for a promoted delivery root.
- **Repository delivery cache** is a daily, branch-scoped denominator written by
  the `repo_delivery_scan` scheduler job after fetching `origin`.
- **Agentization** is `(AI additions + AI deletions) / (repository additions +
  repository deletions)`. The secondary rate compares AI-attributed merge/PR
  delivery units with all target merge/PR units.
- **Run-kind segment** is `all | flow | scratch | agent`. Invalid or absent
  query values resolve to `all`; a REPEATED one takes its first value, like
  every other Observatory param (`firstNonEmpty`). Resolving a repeat to the
  default instead let a repeated `view=` return a non-nullish `overview` and so
  defeat the drill-down default (D6), landing a flow/node/artifact link on a
  table its filters do not touch.

Each cached delivery reference also retains its own cleaned commit delta. A
rebase/fast-forward root is deduplicated by its final target SHA for the
headline, while its trailered commits contribute their individual deltas to the
daily trend. First-parent commits do not become merge/PR units merely because
they are MAIster-attributed.

```mermaid
flowchart LR
    Repo["origin/<target branch>"] --> Scan["repo_delivery_scan<br/>background only"]
    Scan --> Cache["repo_delivery_rollups<br/>fetched_at + cleaned daily deltas"]
    Promoted["promoted run root"] --> Evidence["runs final SHA + diff_stat"]
    Cache --> Read["project Observatory pure read"]
    Evidence --> Read
    Read --> Panel["lines %, merge/PR ratio, trend, freshness"]
```

### Scope and states

The agentization numerator includes project-scoped promoted `flow`, `scratch`,
and worktree-backed `agent` roots. A concrete kind narrows only the AI
numerator; the repository denominator remains all delivery on the target
branch. Project-less scratch and non-promotable agent sessions are absent by
eligibility, not hidden under a different kind. Shared worktree delivery is
root-owned; siblings do not receive copied line totals.

| Panel family | `all` / `flow` | `scratch` / `agent` |
| --- | --- | --- |
| Correction, autonomy, signals, harness, artifacts, coverage, node drill-down | Flow-ledger values, visibly labeled **flow runs** | Not applicable — flow ledger only |
| Cost | All-kind breakdown or selected kind, windowed by run start (ADR-178) | Selected-kind rows |
| Budget | Windowed kind breakdown plus `unattributed_legacy` in `all` | Selected-kind rows; legacy excluded |
| Agentization and all-run funnel | All eligible delivery roots/runs | Selected kind |

```mermaid
stateDiagram-v2
    [*] --> Insufficient: cache missing / zero denominator / low N
    [*] --> Fresh: cache + sufficient denominator
    Fresh --> Volatile: nonterminal project run exists
    Volatile --> Fresh: all active runs terminal
    Fresh --> Insufficient: cache no longer covers selected window
```

`fetched_at`, zero and low-denominator states, ambiguous PR attribution, and
the volatile marker are displayed honestly; the page never estimates a rate.
The read model uses bulk queries, explicit `now`, fixed query count for one or
many rows, and no fetch/reconcile/seed side effect. EN and RU render the same
labels and states. The complete calculation and test contract are in
[`../../.ai-factory/specs/feature-observatory-agentization-provenance.md`](../../.ai-factory/specs/feature-observatory-agentization-provenance.md).

## Filter navigation

Both Observatory routes use the same canonical URL serializer and
[filter state provider](../../web/components/observatory/observatory-filter-state.tsx).
The provider composes in-flight filter changes, keeps only the destination
view's drill-down keys, and discards pending edits when history changes.
Clear restores the 30-day window and removes optional project, Run kind, and
drill-down selections. Project Observatory stays scoped to its route project.
[Filter interaction tests](../../web/components/observatory/__tests__/observatory-filter-bar.test.ts)
cover filter composition, Clear, and view transitions. The
[Observatory browser test](../../web/e2e/m23-observatory.spec.ts) covers both routes.

## Expectations

- The Observatory MUST be read-only: no page/API in this domain writes a row,
  changes promotion state, or makes a git network call from a request.
- Aggregates MUST include only visible projects and shared Runs. Adding a
  [private turn](../../web/lib/agent-conversations/__tests__/privacy.integration.test.ts)
  MUST leave the result unchanged. An empty scope MUST return zero-valued
  metrics and empty states.
- Correction rate, Autonomy Score, and signal clusters MUST be derived from
  the `node_attempts`/`gate_results`/HITL ledgers exactly as persisted —
  no synthetic or interpolated events.
- Cost surfaces MUST read `run_cost_rollups`/`node_attempt_cost_rollups`
  (token counts; USD is deliberately absent) and MUST agree with the
  execution-policy budget state they annotate.
- Overlapping HITL wait intervals on one run MUST be merged so attention time
  never exceeds wall-clock run time.
- Delivery attribution (ADR-134) MUST classify by `run_kind` and agent
  identity without altering any underlying metric definition.
- **(Implemented, ADR-178)** The shared `runOutcomeBucketSql` fragment MUST be the
  only run-outcome classifier: the overview `GROUP BY`, the `/runs` `bucket`
  predicate and the D2 task-overlap rule (via `runSettledSql`) use it, and no
  second TS-side or status-list classification exists.
- **(Implemented, ADR-178)** An overview cell MUST render as a link only when
  `/runs` can reproduce its exact population — never for a per-flow sub-row or
  the Platform row.
- **(Implemented, ADR-178)** `BUCKET_BY_RUN_STATUS` MUST be declared `satisfies
Record<RunStatus, RunOutcomeBucket>`, so a new `runs.status` value is a compile
  error rather than an unbucketed run.
- **(Implemented, ADR-178)** The project-less (`project_id IS NULL`) group MUST be
  read only when the caller's `globalRole === "admin"`.
- **(Implemented, ADR-178)** The overview MUST issue a fixed number of queries
  independent of the project count.
- **C15 (ADR-178):** Period helpers MUST take an explicit `now` and produce whole
  UTC days (`[startOfUtcDay(...), startOfUtcDay(...) + 1 day)`), with complete
  custom date pairs preserved across eligible view and filter transitions.

## Edge cases

- Empty scope returns zero-valued metrics and useful empty states, not an error.
- Legacy flow runs without `node_attempts` rows are excluded from
  `runCount` and surfaced only as legacy-no-ledger query diagnostics.
- Active runs with open HITL waits are volatile and may change between refreshes.
- Overlapping HITL rows on the same run are merged to prevent wait time from
  exceeding total run time.
- Missing artifact definitions fall back to artifact `kind` buckets.
- Text extraction is disabled by default; any later bounded text subset requires
  redaction tests before it can appear in examples.
- A performance need for new indexes is a migration task, not an implicit
  read-model change.
- **(Implemented)** A gate with zero executions in the window (declared but
  never run — e.g. its node never executed) is NOT never-fired-flagged: the
  flag requires the execution threshold; the coverage map still lists the gate
  as declared.
- **(Implemented)** Null `runs.resolved_capability_set` (pre-ADR-069
  launches) thins capability-effectiveness denominators; such runs are dropped
  from both sides of the comparison and the honest-N denominator shows it.
- **(Implemented)** Revision drift — scoped runs spanning multiple revisions
  of the same flow — makes the declared-gate set the UNION across used
  revisions; a gate present in only one revision still appears, with its firing
  stats from the runs that declared it. A manifest that fails to parse skips
  that revision with a WARN and the coverage map omits it.
- **(Implemented, ADR-178)** A `Done` + `pull_request` run whose `pr_state` is NULL
  (the `pr_state_scan` job has not read it yet) buckets as `PrOpen`, not as
  `Delivered` — an unscanned PR is not evidence of a merge.
- **(Implemented, ADR-178)** A `Review` or `Crashed` run whose workspace carries
  `removed_at` buckets as `Abandoned`: the work product is gone and the run
  cannot be relaunched from it. The SAME evidence closes its task's in-work
  interval (D2 reads D3), so discarding a long-parked crash also drops its task
  out of the task columns — intended, and the only thing that bounds a `Crashed`
  interval, which is otherwise open forever.
- **(Implemented, ADR-178)** A run with several `workspaces` rows classifies by the
  newest (`created_at DESC, id ASC`) — an older promoted row does not outvote a
  newer removed one.
- **(Implemented, ADR-178)** Project-less runs are aggregated into the Platform row
  for global admins and are simply absent for everyone else; they never appear
  inside a project row. Their cells do not link: `/runs` is
  `INNER JOIN projects` and cannot return them (see "Count = list").
- **(Implemented, ADR-178)** The task-overlap aggregate is unbounded in time by
  design — `min(runs.started_at)` must see a task's whole history to know when
  it was taken into work — so its cost tracks the scoped projects' total
  flow-run count, not the selected period, and it carries the latest-workspace
  lateral over that whole set (the settled test reads `removed_at`). An index,
  or a `tasks.first_run_started_at` column, becomes an explicit migration task
  only if volume proves the need (ADR-059).
- **(Implemented, ADR-178)** A requested period longer than 365 days is clamped by
  moving `since` forward; the filter bar renders the clamped values, so the page
  never implies it read data it did not.
- **(Implemented, ADR-178)** Agentization over a period the `repo_delivery_rollups`
  cache does not reach (`REPO_DELIVERY_WINDOW_DAYS = 365`) resolves to
  "insufficient" — the period never fabricates a denominator. The rollup
  verifies CONTIGUOUS bucket coverage of `[since, until)` before publishing a
  rate, so a PARTLY covered custom range is insufficient too. The cache is a
  ROLLING window that `repo_delivery_scan` deletes and rewrites on every pass,
  so a custom range straddling its horizon returns only the covered tail;
  reporting a rate over that tail would answer a different question from the one
  the period asked. A leading gap, an interior hole and a short tail all read
  the same.
- **(Implemented, ADR-178)** `from > to` or an unparsable date is not an error: the
  custom range is dropped, the preset default applies, and the bar shows what was
  actually used.
- **(Implemented, ADR-178)** The overview's empty state asks about BOTH axes.
  Tasks are states and runs are events (D2), so a task whose only flow run
  started before the period and is still open is real work in the window with no
  run cell to show for it; a runs-only emptiness test would delete the table
  carrying that number.
- **(Implemented, ADR-178)** A drill-down param a view does not own is dropped at
  parse (`parseObservatorySearchParams`), not merely left out of the tab href.
  `filters` and `current` are both derived there, so an invisible filter cannot
  survive a bookmark, a pasted URL or a stale link: the artifact pair reaches
  only Quality, flow and node only Quality and Harness. Without it a
  `?view=harness&artifactDefId=…` narrowed `loadObservatoryRows` behind a bar
  that renders no artifact control, and `?view=overview&flowId=…` narrowed
  `getCostSummary` behind one that renders no flow control.

## Autonomous decision and reversal counts (Implemented)

Count each observed autonomous delivery or classified failure once using its decision receipt and terminal time. Count verified human reversals at their verified reversal time, keyed to the exact original decision and inverse commit. Refusals, pending effects, unrelated commits and reopening by itself contribute zero. Human attribution currently uses an authenticated GitHub.com merged pull request and a Git-verified inverse on the target history. An unattributed revert contributes zero. Apply the same project and period access to both counters.

An authorized operator can report the exact revert commit from the original
completed decision in the Run inspector. The receipt is recorded after provider
and Git verification, and submitting the same commit again returns that receipt.

See [the governing contract](execution-policy.md).

## Linked artifacts

- ADR: [ADR-059](../decisions.md#adr-059-read-only-observatory-formulas-and-harvest-priority)
- ADR (harness layer):
  [ADR-073](../decisions.md#adr-073-harness-adequacy--coherence-metrics-read-only-observatory-extension)
- ADR (overview, period, views):
  [ADR-178](../decisions.md#adr-178-observatory-overview-table-day-aligned-period-url-views-and-auto-apply-filters)
  and its design record
  [`../plans/2026-09-21-observatory-overview-and-navigation-design.md`](../plans/2026-09-21-observatory-overview-and-navigation-design.md)
- Env knob (Implemented): `MAISTER_HARNESS_NEVER_FIRED_MIN` —
  [`../configuration.md`](../configuration.md) env table (host env only,
  ADR-023 — never compose files)
- Run state: [`runs.md`](runs.md)
- HITL timing and response semantics: [`hitl.md`](hitl.md)
- Node attempts and rework: [`flow-graph.md`](flow-graph.md)
- Readiness verdict calibration: [`readiness.md`](readiness.md)
- Artifact evidence index: [`artifacts.md`](artifacts.md)
- DB schema reference: [`../database-schema.md`](../database-schema.md)
- Web API: no OpenAPI change because Observatory uses server-component
  read models, not external HTTP API routes.
- Source: [ADR-134](../decisions.md#adr-134-observatory-agentization-and-commit-provenance),
  [`scheduler.md`](scheduler.md), [`runs.md`](runs.md), and
  [`../screens/observatory.md`](../screens/observatory.md).
