---
title: "Observatory, Run costs, and budgets"
description: "Attribute token and time use to tasks, Runs, models, and runners, then set bounded execution policies."
---

MAIster records resource usage alongside the work that caused it. Each Run shows
the token and time cost of one attempt on one task, and Observatory aggregates
those records across projects, Flows, models, runners, and nodes.

Current accounting tracks tokens and elapsed time. Currency pricing and
`maxCostUsd` enforcement sit outside the current contract, so the UI never
displays token totals as an estimated dollar amount.

## Prerequisites

- At least one Run whose coding-agent adapter emitted usage records.
- Access to the Run, project Observatory, or portfolio Observatory.

## Cost of one task attempt

Open a task and choose a Run from its history. The Run workbench attributes:

- input tokens;
- output tokens;
- cache-read tokens;
- cache-creation tokens;
- resume or checkpoint overhead;
- elapsed Run and node-attempt time;
- the snapshotted model and runner session that produced the usage.

Multiple Runs of one task stay separate. A retry, alternative model, or
different Flow leaves previous attempt usage intact. You can use these records
to compare the economics of agent-assisted delivery.

## Use Observatory

Open **Observatory** for the visible project portfolio, or **Project →
Observatory** for one repository. Choose the cost view and a time window.

| Breakdown | Question it answers |
| --- | --- |
| Project | Which product or repository consumes the most agent capacity? |
| Flow | Which delivery process is expensive or retry-heavy? |
| Node | Which stage of planning, implementation, verification, or review drives usage? |
| Model | How much work maps to each model label? |
| Runner | How much work maps to each `<adapter>/<model>` session snapshot? |

The page also displays correction pressure, autonomy, human wait, gate firing,
control effectiveness, and evidence coverage. Read token counts beside those
signals: lower token usage is no gain when it creates more rework or weaker
evidence.

### Overview and saved URLs

**Overview** is the default view. It displays launched work per project, its
current stage, and outcomes such as delivered changes, open PRs, result-only
completion, or failures. Numeric Run counts link to the matching Run list.
Choose **Cost**, **Quality**, or **Harness** for deeper analysis.

Filters take effect on selection, and the URL stores the active view and period.
Preset periods follow UTC calendar days. A custom date range includes both
endpoint dates and spans up to 365 days; check the effective dates shown after
you apply it.

## Runner attribution

Runner totals read from immutable session snapshots. Historical usage keeps its
original label even if an administrator edits or deletes the catalog row later.

Attribution tracks each named Flow session. When a Flow assigns planning and
implementation to separate named sessions, Observatory splits their usage across
two runners. A single-session Flow, scratch Run, or standalone platform-agent
Run attributes all usage to its single default session. Any usage record without
a matching session appears under `unknown` without guesswork.

To compare price and performance across stages:

1. Assign distinct stages to separate named sessions.
2. Bind the intended runner and model to each slot.
3. Run several representative tasks.
4. Compare token totals, duration, rework, evidence, and quality.
5. Promote a cheaper or faster profile to the default after results stay stable
   across tasks of similar complexity.

## Compare alternatives in a Study

Observatory tracks aggregate trends. Use an
[Evaluation Study](/evaluation/run-comparison) when you want to compare several
Runs of one task under one method. A Study runs the same task across different
Flows, coding agents, models, capability overlays, and execution policies, then
combines objective metrics, AI judges, and a human verdict.

These results support decisions such as assigning a stronger model to planning
and judging, a lower-cost model to routine implementation, or a specific agent
to one class of task. Keep that choice inside a versioned Flow or shared recipe
so team members skip manual model switching.

## Budget ladder

Execution policies take defined actions as a Run approaches or crosses a limit:

1. **Warn** records the condition and lets work continue.
2. **Escalate** parks the Run and asks a person before spending more budget.
3. **Terminate** stops work with a typed budget-exceeded result.
4. When configured, MAIster keeps the terminated attempt restorable so its work
   product stays available.

Child Runs and platform agents consume visible, governed budgets. Orchestrator
nodes can also bound fan-out, depth, active children, wall-clock time, tokens,
child Run count, and consecutive failures.

Start with warnings on a qualified Flow and observe real Runs before setting
termination thresholds. Define separate policies for routine and high-complexity
tasks when their normal usage differs by a wide margin.

## Data freshness

Active Run totals carry a volatile marker because more usage can still arrive.
After completion, MAIster reconciles terminal Run rollups and allows a short
settling window for a late final usage record. Missing or stale derived data
appears as insufficient, never as a zero.

## Failure signals

- No cost row: the adapter emitted no usage, the Run is still settling, or
  reconciliation has not finished.
- `unknown` runner: usage exists without a verifiable matching session snapshot.
- Unexpected single runner bucket: the Flow used one shared default session;
  define named sessions to split attribution by stage.
- Budget escalation in Inbox: inspect current usage and work product before
  choosing continue, terminate, or restore.

## Related guides

- [Configure runners and models](/administration/runners-and-models)
- [Compare Runs](/evaluation/run-comparison)
- [Kanban board, tasks, and Runs](/product-tour/tasks-and-runs)
