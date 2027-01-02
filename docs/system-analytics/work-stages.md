# Work stages

## Purpose

The derived **work-stage vocabulary** — one comparable answer to "where is this
piece of work" for every task in the portfolio, whether or not it has ever
launched a run — and the cross-project work table that renders it. The domain
owns `WorkStage`, the pure classifier `deriveWorkStage`, and the batched read
model behind `/work`. It does **not** own the Kanban board's seven
`BoardColumn` values, the persisted `tasks.stage` column, or the inbox card's
node `StageChip`; [ADR-170](../decisions.md#adr-170-derived-work-stage-vocabulary-distinct-from-the-board-columns)
is the map between those four vocabularies. Nothing here is persisted. The
domain is **Implemented**.

## Domain entities

- **`WorkStage`** — the derived vocabulary: `Triage`, `Held`, `Ready`, `Queued`,
  `Executing`, `WaitingOnHuman`, `Review`, `Crashed`, `Promoted`, `Abandoned`.
  In-memory only; no column, no enum, no migration.
- **`deriveWorkStage`** — the pure classifier producing
  `{ stage, blocked, progress, promotedKind }`.
- **`blocked`** — a boolean attribute riding beside `stage`, set from the task's
  blocking relation count. Never a `WorkStage` member.
- **`clarificationPending`** (Designed —
  [ADR-189](../decisions.md#adr-189-addressed-task-clarification-before-execution),
  an ADR-170 amendment) — a second boolean attribute beside `stage`, mirroring
  `blocked`: set from the new classifier input `openBlockingClarificationCount`
  (open blocking user-origin `task_clarifications` rows on the task). Never a
  `WorkStage` member and never a task status; it names the same hold the
  launchability value `clarification_pending` enforces.
- **`promotedKind`** — `"merge" | "result"`, distinguishing a promoted branch
  from an ADR-165 result-only completion.
- **`tasks`** (persisted) — supplies `status`, `stage`, `triage_status`.
  See the [ERD](../db/erd.dbml).
- **`runs`** (persisted) — supplies `status`, `run_kind`, `execution_role`,
  `primary_attempt_number`, `agent_workspace`, `result_contract` and
  `delivery_policy_snapshot`. The linked workspace supplies `promotion_state`
  when present. *(Implemented — ADR-255)*
  Primary task stage derivation selects stamped primary execution runs
  (`execution_role = 'primary' AND primary_attempt_number IS NOT NULL`,
  including directly assigned standalone `agent` runs with or without a
  workspace) ahead of legacy unstamped workspace-backed `flow` runs; auxiliary
  helper runs never displace a task's primary stage.
- **`agent_project_links`** (persisted; Implemented — ADR-255) — supplies
  `assigned_agent_link_id` / `assignedAgentName` on `/work` and Board rows for
  tasks assigned directly to a project agent.
- **`task_relations`** (persisted) — supplies the blocking count behind `blocked`.
- **`task_clarifications`** (persisted; Designed — ADR-189) — supplies the open
  blocking count behind `clarificationPending`.

## State machine

`WorkStage` is derived per read, so this diagram describes the observable
progression of a task through the vocabulary rather than a persisted FSM. The
authoritative per-status mapping is the normative table in ADR-170 D2.

```mermaid
stateDiagram-v2
    [*] --> Triage: task created, no run
    Triage --> Ready: triage_status set to triaged
    Triage --> Held: triage_status set to flagged
    Held --> Ready: flag cleared
    Ready --> Queued: launched above the concurrency cap
    Ready --> Executing: launched with a free slot
    Queued --> Executing: slot frees
    Executing --> WaitingOnHuman: NeedsInput, NeedsInputIdle or HumanWorking
    WaitingOnHuman --> Executing: response resumes the run
    Executing --> Review: Run reaches Review or a non-code report awaits acceptance
    Executing --> Promoted: result-only completion
    Executing --> Crashed: run crashes
    Executing --> Ready: run Failed
    Executing --> Abandoned: run Abandoned
    Review --> Promoted: promotion finalizes or a human accepts the report
    Review --> Executing: rework re-enters the graph
    Crashed --> Executing: recover
    Crashed --> Ready: discard
    Promoted --> [*]
    Abandoned --> [*]
```

## Process flows

Classification of a single row. The run-status axis is an exhaustive
`satisfies Record<RunStatusValue, ...>` map, so an unmapped status is a compile
error rather than a runtime fallthrough.

```mermaid
flowchart TD
    A["task row + latest run row"] --> B{"run present?"}
    B -- no --> C{"triage_status"}
    C -- "NULL" --> D["Triage"]
    C -- "flagged" --> E["Held"]
    C -- "triaged" --> F["Ready"]
    B -- yes --> G{"workspaceRemoved and Review or Crashed?"}
    G -- yes --> F
    G -- no --> H["exhaustive RunStatusValue map"]
    H --> I{"Done?"}
    I -- no --> J["stage from the map"]
    I -- yes --> Q{"non-code report on a live task?"}
    Q -- yes --> R["Review, no promotedKind"]
    R --> N
    Q -- no --> K{"promotion_state"}
    K -- "none or null" --> L["Promoted, promotedKind result"]
    K -- "otherwise" --> M["Promoted, promotedKind merge"]
    D --> N{"blocking relations?"}
    E --> N
    F --> N
    J --> N
    L --> N
    M --> N
    N -- yes --> O["stage with blocked true"]
    N -- no --> P["stage with blocked false"]
```

The `/work` read model resolves visibility once, then batches. Its query count is
fixed by the number of read models it composes, never by the number of rows.

```mermaid
flowchart LR
    A["getVisibleProjectIds"] --> B["batched tasks + latest run"]
    B --> C["computeReadinessByRun, one bulk pass"]
    B --> D["buildFlightProgress, one batched node_attempts read"]
    B --> E["queryTokensByTaskIds"]
    B --> F["blocking relation counts"]
    B --> K["open blocking clarification counts, Designed ADR-189"]
    C --> G["deriveWorkStage per row, pure"]
    D --> G
    E --> G
    F --> G
    K --> G
    G --> H["work table rows"]
```

(Designed — ADR-189) `deriveWorkStage` gains the input
`openBlockingClarificationCount` and returns `clarificationPending` beside
`blocked`; the stage itself is unchanged by it, exactly as `blocked` leaves the
stage alone. Both callers — the `/work` read model and the board read model —
batch the count, so STG-08's row-independent query count still holds, and
`UT-STG-01`'s totality covers the new input. A held task keeps the stage it
already had (a task that never ran reads `Triage`, `Ready` or `Held`) with
`clarificationPending` true — no `Intake` stage is added, so STG-06 still holds.

## As built

- **C1 (Implemented):** `/work` filters and groups the authorized read model
  before slicing 50 rows. Group headings repeat across a boundary; the
  `getWorkTable` batching and its other consumers keep their existing reads.

- **Report acceptance** applies to primary `agent_task` Runs with a frozen
  `non_code_report` obligation and a non-writing workspace. Board, Work,
  Desk, Librarian and Spaces use the same evidence to distinguish a finished
  Run from an accepted result. The board column is `InDelivery` while the
  work stage is `Review`. Only [human acceptance](direct-agent-config-delivery.md)
  completes the task and marks the report as a promoted result.
- **Progress** comes from the node spine on Work. Board cards render their own
  progress and consume the shared stage, blocker and promotion fields.

## Expectations

- **STG-01:** `deriveWorkStage` MUST be total over `RUN_STATUS_VALUES` × task status × `triage_status`, enforced at compile time by an exhaustive `satisfies Record<RunStatusValue, ...>` map.
- **STG-02:** `deriveWorkStage` MUST be pure — no database handle, no clock read, and no `server-only` import.
- **STG-03:** A `Done` Run with null or `none` promotion state yields `Promoted` with `promotedKind: "result"`. A non-code report on a live task stays in `Review` with null `promotedKind` until accepted. An abandoned task with a non-code report stays `Abandoned`.
- **STG-04:** A `Failed` run MUST yield `Ready`; a `Crashed` run MUST yield `Crashed`.
- **STG-05:** `blocked` MUST be an attribute beside `stage` and MUST NEVER be a `WorkStage` member.
- **STG-06:** `Intake` and `Delivered` MUST NOT be `WorkStage` members until the PO-intake and delivery-report work ships.
- **STG-07:** No `WorkStage` value is ever persisted — no column, no enum, and no write path may store one.
- **STG-08:** `/work` MUST issue a number of queries that is independent of the number of rows returned.
- **STG-09:** `/work` MUST list tasks only from projects returned by `getVisibleProjectIds` for the requesting user.
- **STG-10:** Every `WorkStage` member MUST have both an EN and an RU label, and the two MUST differ.
- **STG-11:** A task whose own status is terminal (`Done`/`Abandoned`) MUST classify as settled (`Promoted`/`Abandoned`) even when it never launched a run — the task axis decides the no-run case before triage does.

## Edge cases

- **EDGE-STG-01:** Classify the newest primary attempt. An accepted correction retires its predecessor before the successor binds. If the correction is cancelled, use the task without an active Run and keep earlier attempts in history.
- **EDGE-STG-02:** `workspaceRemoved` together with a `Review` or `Crashed` run yields `Ready`, matching the existing board rule that a user-removed workspace turns a parked result into history and returns the task to a relaunchable lane.
- **EDGE-STG-03:** A task with no run is classified from its own STATUS first and from `triage_status` only if that status is still live. `abandonUnlaunchedTasks` sets `Abandoned` with `notExists(runs)` in its WHERE, so a run-less terminal task is not a corner case — it is the only shape that path produces, and reading it through triage alone rendered finished work as `Triage`/`Held`/`Ready` with working next-action links.

## Linked artifacts

- [ADR-170 — derived work-stage vocabulary](../decisions.md#adr-170-derived-work-stage-vocabulary-distinct-from-the-board-columns)
- [ADR-169 — the two canonical attention counters](../decisions.md#adr-169-two-canonical-attention-counters-decisions-and-updates)
- [ADR-189 — addressed task clarification before execution](../decisions.md#adr-189-addressed-task-clarification-before-execution) (Designed — the `clarificationPending` attribute)
- [M51 requirement traceability](m51-traceability.md)
- [Tasks and the board](tasks.md)
- [Screen reference — `/work`](../screens/work.md)
- [`web/lib/runs/run-status-values.ts`](../../web/lib/runs/run-status-values.ts)
- [`web/lib/board.ts`](../../web/lib/board.ts)
