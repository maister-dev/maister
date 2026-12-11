# Domain-event outbox domain

## Purpose

The domain-event outbox (**Implemented**, ADR-086) is MAIster's shared
**trigger bus**: an immutable, append-only log of curated domain facts
(`domain_events`), written from the domain layer in the SAME transaction as the
state change, and a per-consumer cursor dispatcher running on the polymorphic
scheduler clock.
Multiple independent consumers — the implemented `agent_triggers` dispatcher,
the outbound-webhooks drainer (after its later re-point), notifiers — each consume
the same log at their own pace with at-least-once delivery and cursor catch-up
after outages. Boundary: this domain owns the fact log, the consumer-cursor
mechanics, and the dispatch job; it does NOT own any delivery channel (webhooks
keep their own outbox until re-pointed — [outbound-webhooks.md](outbound-webhooks.md)),
the run state machine ([runs.md](runs.md)), the social-board audit feed
(`task_activity` stays the user-facing activity log, ADR-083), or the clock it
borrows ([scheduler.md](scheduler.md)).

## Cut-over event (ADR-131 — Implemented)

Each migration-0093 CAS winner emits exactly one existing run.failed event with
reason legacy_steps_engine_3_cutover and source upgrade_cutover. A shared
predicate suppresses Ralph relaunch, configured-agent triggers, Brain harvest
and source reindex. Cost reconciliation may consume it; a graph parent may
observe its failed child; success-gated dependents do not launch.

## Domain entities

- **`domain_events`** (Implemented) — the append-only fact log. One row per
  emitted domain fact: `{ id (bigint identity, dispatch ordering key), kind,
project_id, task_id?, run_id?, actor_type?, actor_id?, payload, occurred_at,
created_at, tx_id (xid8, commit-visibility horizon) }`. The polymorphic
  `(actor_type, actor_id)` pair mirrors `task_activity` (ADR-083). No
  UPDATE/DELETE app paths; FKs cascade on project/task/run delete (events are
  trigger material, not the audit log). See [db/domain-events.md](../db/domain-events.md).
- **`domain_event_consumers`** (Implemented) — one cursor row per registered
  consumer: `{ consumer_id (PK), cursor_event_id, lease_expires_at?,
last_dispatched_at?, last_error?, consecutive_failures }`. Claim/advance
  mechanics below. See [db/domain-events.md](../db/domain-events.md).
- **Internal projection events** — `agent.activity_changed`, `agent.incident_changed`,
  `task.qualification_changed` and `task.launch_changed` invalidate read models
  without triggering agents or inflating update counts. Launch-state events carry
  intent ID, state/version, admission basis and a bounded reason; no task content,
  runner credentials or assessment evidence. Their emitter is the launch-intent
  transaction described in [task-launch-admission.md](task-launch-admission.md).
- **Execution and task taxonomy** (Implemented):
  `task.created`, `task.comment_added`, `task.triage_requeued`,
  `task.clarification_answered`, `run.done`,
  `run.failed`, `run.crashed`, `run.abandoned`, `run.review`,
  `run.review_opened` (Implemented), `run.needs_input` (Implemented),
  `run.escalated`,
  `run.rework_claimed` (Implemented), `run.rework_returned` (Implemented),
  `gate.failed`. `run.review` (ADR-100) is the settled-not-terminal signal a
  delegated child emits on reaching Review (wakes a parked orchestrator).
  `run.escalated` is the execution-policy B3 on-stuck signal (emitted when a
  human gate cannot auto-pass; migration `0056`). **(ADR-101 — Implemented)** the
  budget axis reuses this SAME kind (no new kind) with `reason=budget_exceeded`
  in its `payload` when a run/task-scope budget escalates to a `budget_breach`
  HITL.
  **(ADR-161 — Implemented)** the operator node interrupt ALSO reuses
  `run.escalated` (no new kind) with `reason=node_interrupt` in its `payload`.
  **(ADR-160 — Implemented)** `run.rework_claimed` and `run.rework_returned` are the
  two genuinely new kinds: an operator taking a finished `Review` run back for
  rework, and returning it. Both are emitted with `actor_type='user'` inside the
  SAME transaction as their domain write, and **neither belongs to
  `RUN_TERMINAL_EVENT_KINDS` or `RUN_SETTLED_EVENT_KINDS`** — adding them there
  would make an orchestrator treat a claimed child as settled. They cost
  migration `0125` (a CHECK-only rewrite of `domain_events_kind_check` from 11 to
  13 kinds, the same shape `0099_agent_human_ask.sql` used).
  `task.triage_requeued` was registered with no emitter; its emitter is the
  "Send to triage" action (Implemented — `triage_status = NULL` + emit +
  `triage_requeued` activity in one transaction, ADR-089). Extension rule:
  one taxonomy entry + emit site(s) in the owning domain transaction + one
  doc row + a CHECK update via migration — **plus a fourth point discovered by
  ADR-160**: `PulseEventKind` is a type alias of `DomainEventKind`, so
  `mapDomainEvent` in `web/lib/ext-activity/domain-events.ts` (an exhaustive
  `switch` with no `default` arm) and its
  `docs/api/external/operations.openapi.yaml` `ExtPulseEventKind` mirror move
  with every new kind.
  **(Implemented, ADR-098)** The four run-terminal kinds (`run.done`,
  `run.failed`, `run.crashed`, `run.abandoned`) have their `payload`
  **widened** with `parent_run_id` (the emitting run's `runs.parent_run_id`;
  `null` for a parentless run) without adding a kind — letting the
  orchestrator consumers route a child-terminal fact to its parent
  orchestrator and to any dependent auto-tasks.
  **(Implemented, ADR-100, migration 0060)** One new kind `run.review`
  is added (the CHECK extended to 9 kinds): a DELEGATED child reaching
  `Review` (a diff awaiting the coordinator). It is **settled but NOT
  terminal** (`Review → Done` via promote / `Review → Running` via rework),
  carries `parent_run_id`, and is emitted ONLY for a child with a parent (a
  top-level Review emits nothing). It wakes a parked orchestrator to
  collect/promote/rework and drives as-plan auto-promote. The payload stays
  ids/keys/statuses only (no secrets).
  **(Implemented, ADR-163 — migration-free)** `run.review` gains a **SECOND
  emitter**: the flow graph runner's `Review` branch, in the SAME transaction as
  the status flip and gated on `parent_run_id != null` — matching the agent
  launcher's rule exactly. Before this the branch emitted only
  `emitWebhookEvent`, so a delegated FLOW child reaching `Review` would never
  wake a parent parked in `WaitingOnChildren`. No new kind, no CHECK change:
  `run.review` is already in `DOMAIN_EVENT_KINDS` and in
  `domain_events_kind_check`. Blast radius at the moment of the change is exactly
  ZERO — no delegated flow child exists before it. The widened population's
  consumer sweep:

  | Consumer                                                                       | Filter                                                                                                                | Effect of a FLOW `run.review`                                                                                                                               |
  | ------------------------------------------------------------------------------ | --------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------- |
  | `orchestrator_resume`                                                          | `isRunSettledEventKind`; branches on the PARENT's `run_kind`, child-agnostic                                          | works unchanged — this is the wake path the emit exists for                                                                                                 |
  | `auto_launch_run_plan`                                                         | `isRunSettledEventKind` AND `payload.runKind ∈ {agent, flow}` (an allow-list — `scratch` and any later kind stay out) | dispatches a released dependent on its `delegation_spec` kind and auto-promotes an as-plan flow child's `Review` when `payload.cause` is a completion cause |
  | `agent_triggers`                                                               | generic `eventMatch.kinds` allow-list                                                                                 | an agent bound to `run.review` now ALSO fires on delegated flow children — an intended widening                                                             |
  | `ralph_loop`                                                                   | `run.failed` only                                                                                                     | unaffected                                                                                                                                                  |
  | `cost_rollup_reconcile`                                                        | `isRunTerminalEventKind`                                                                                              | unaffected (`run.review` is settled-not-terminal, so excluded)                                                                                              |
  | `memory_harvest`                                                               | run-terminal + `gate.failed`                                                                                          | unaffected                                                                                                                                                  |
  | `source_reindex`                                                               | brain kinds                                                                                                           | unaffected                                                                                                                                                  |
  | **(ADR-151 — Implemented)** `task.comment_added` has its `payload` **widened** |
  | with an optional `mentionedAgentIds: string[]` (deduped resolved agent ids,    |
  | omitted when empty) — a migration-free widening, since the payload is          |
  | free-form jsonb with no runtime validation. It carries directed summons to     |
  | the `agent_triggers` consumer's additive mention branch; see                   |
  | [agent-mentions.md](agent-mentions.md).                                        |

  **(Implemented — ADR-165)** three further **migration-free** payload widenings on
  existing kinds (no new kind, no CHECK change, free-form jsonb):

  | Kind         | Added field                               | Values                                                                     |
  | ------------ | ----------------------------------------- | -------------------------------------------------------------------------- |
  | `run.review` | `resultStatus`                            | `pending \| valid \| absent \| missing \| stale \| invalid \| unavailable` |
  | `run.done`   | `resultStatus`, `completion`              | `completion ∈ {promoted, result_only}`                                     |
  | `run.failed` | `resultStatus`; `reason` gains two values | `reason += result_missing \| result_invalid`                               |

  Consumer sweep for the widening — every consumer either ignores the new fields
  or is explicitly changed:

  | Consumer                        | Filter                               | Effect                                                                                                                                                                                  |
  | ------------------------------- | ------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
  | `orchestrator_resume`           | settled set, routed by `parentRunId` | **reads nothing new**; a `run.done{completion:"result_only"}` wakes the parent exactly like any success-side settle, and `run.failed{reason:"result_missing"}` wakes it unconditionally |
  | `auto_launch_run_plan`          | settled set                          | unchanged — it branches on `cause`, not `resultStatus`; a result-only `run.done` advances the as-plan task and releases its `requires` dependents like any `run.done`                   |
  | `agent_triggers`                | generic kind allow-list              | unaffected                                                                                                                                                                              |
  | `ralph_loop`                    | `run.failed` only                    | **changed** — see the D18 row below                                                                                                                                                     |
  | `cost_rollup_reconcile`         | `isRunTerminalEventKind`             | unaffected                                                                                                                                                                              |
  | `memory_harvest`                | run-terminal + `gate.failed`         | unaffected                                                                                                                                                                              |
  | `brain_source_reindex`          | run-terminal                         | unaffected                                                                                                                                                                              |
  | `mapDomainEvent` (ext activity) | kind switch                          | unaffected — it never reads unknown payload keys                                                                                                                                        |

  **(Implemented)** `run.failed | run.crashed | run.abandoned` payloads carry a
  typed `cause` block (the run's terminal cause) — see
  [Terminal cause](#terminal-cause-implemented); no consumer above branches on
  it, but `agent_triggers` forwards the whole payload, `cause` included, into a
  triggered agent's prompt — which is why `cause` carries tokens only — and
  `run.review` keeps its own string `cause`.
  **(Designed — ADR-189)** two new kinds, `task.clarification_requested` and
  `task.clarification_cancelled`, for the user-origin clarification a person
  addresses to another before any run exists; the existing
  `task.clarification_answered` is reused for its answer. Migration `0188`
  re-derives `domain_events_kind_check` as migration `0167`'s 15 kinds plus
  these two, and fixes the `schema.ts` CHECK mirror, which still lists 13. Each
  new kind is emitted inside the clarification service's transaction beside a
  `task_activity` twin, and every answer path — agent-origin
  (`web/lib/services/hitl.ts`) and user-origin alike — now writes a
  `clarification_answered` twin beside `task.clarification_answered`, so all
  three kinds belong to
  `TASK_ACTIVITY_TWINNED_EVENT_KINDS` and none is counted by `updates` from this
  log ([attention.md](attention.md)). The extension rule's fourth point applies:
  `mapDomainEvent` and the `ExtPulseEventKind` mirror gain both kinds. Payloads
  carry ids, the task key and statuses only — never the question or the answer
  text.

- **`ralph_loop` consumer** (Implemented; **Designed change — ADR-165 D18**) —
  relaunches a task-backed **flow** run on `run.failed` when the execution policy
  says `ralph_loop` and the failed run is its task's latest. It has never checked
  `parent_run_id`, so a delegated flow child would be relaunched **lineage-less**:
  a new run with no `parent_run_id`, which the orchestrator never collects and
  which never wakes it. ADR-165 skips (and logs) any run with
  `parent_run_id IS NOT NULL`; a parentless run is relaunched exactly as before.
  The orchestrator owns retries of its own children — bounded rework or human
  escalation at the parent, per [`orchestrator.md`](orchestrator.md).
- **`domain_event_dispatch` job kind** (Implemented) — singleton dispatcher on
  the polymorphic scheduler clock (one seeded `domain_event_dispatch.default`
  job, cadence 60s,
  budget `domainEventDispatch: 1`, not user-creatable). See
  [scheduler.md](scheduler.md).
- **Consumer registry + `noop` consumer** (Implemented) — code-owned
  `DOMAIN_EVENT_CONSUMERS` array (`web/lib/domain-events/consumers.ts`); each
  entry declares `{ id, startFrom: "beginning" | "now", handle(events) }`. v1
  ships exactly one permanently-registered `noop` consumer (`startFrom: "now"`)
  as the live proof of the seam and an ops liveness signal.
- **`agent_triggers` consumer** (Implemented, ADR-089) — the first real
  consumer (`startFrom: "now"`): matches each event's kind + project against
  enabled `agent_schedules` event rows joined to enabled
  `agent_project_links`, skips events actored by the matched agent itself
  (the self-exclusion anti-loop guard), and claims each spawn by inserting
  the `Pending` agent run under the partial UNIQUE
  `(agent_id, trigger_event_id)` — at-least-once redelivery converges to
  exactly one run. See [agents.md](agents.md).
- **`auto_launch_run_plan` consumer** (Implemented, ADR-098/097) — the
  as-plan DAG consumer (`startFrom: "now"`) reacting to the SETTLED set
  (run-terminal kinds + `run.review`). Using the `parent_run_id` widened onto
  each settled payload, it: (1) **advances the producer task** — a successful
  as-plan child (`run.done`) flips its OWN `launch_mode='auto'` task `Done`,
  the `requires` success-gate's release condition; (2) **clears `requires`
  blockers + launches the dependent** — discovers the orchestrator's
  `parent_of` sibling tasks and, for each now-unblocked
  `launch_mode='auto'` dependent, calls `launchAgentRun` **directly**
  (cap admission happens inside that call, NOT via a separate
  `promoteNextPending` mark), idempotent under the per-task
  `hasAnyRun` belt; and (3) **auto-promotes an as-plan child** — on
  `run.review` for a `launch_mode='auto'` child whose `payload.cause` is a
  completion (`graph_completed` / `agent_exit`) it promotes it (system actor,
  `local_merge`) so the auto-DAG flows without a live coordinator (a merge
  conflict leaves the child in `Review`, logged; manual as-run children are
  coordinator-driven via `run_promote`, not promoted here; an `operator_stop`,
  `rework_released`, `sync_returned` or cause-less `run.review` wakes the parent
  but is never promoted — fail-closed, **Implemented — ADR-163 amendment**). It
  branches on `run_kind`/parent-linkage BEFORE acting. See
  [orchestrator.md](orchestrator.md).
- **`orchestrator_resume` consumer** (Implemented, ADR-098/097) — the
  parked-coordinator wake consumer (`startFrom: "now"`), a SIBLING of
  `auto_launch_run_plan` and the ONLY consumer that wakes the parent. It
  reacts to the SETTLED set (run-terminal kinds + `run.review`): a child that
  ended `Failed`/`Crashed`/`Abandoned` ALWAYS wakes the parent; a child that
  settled success-side (`run.done` OR `run.review`) wakes it only once no
  pending (non-settled, `SETTLED_RUN_STATUSES`) sibling remains. The wake is a
  single-winner CAS `WaitingOnChildren → Running` + `session/resume` on the
  retained `acp_session_id`, closing the child's status + the `node_attempts`
  cursor in one transaction. It branches on `run_kind`/parent-linkage BEFORE
  driving any run into the flow resume driver (a child driven into the
  flow-only path would `Crash` context-less). See [agents.md](agents.md) and
  ADR-098/100.
- **`cost-rollup-reconcile` consumer** (ADR-117 — Implemented) — a low-latency
  fast-path that reconciles
  `run_cost_rollups` seconds after a terminal that _does_ emit. Subscribes to the
  existing run-terminal kinds (`run.done | run.failed | run.crashed |
run.abandoned`; NO new event kind), `startFrom: "now"` (forward-only — the
  `system_sweep` backstop owns historical backfill; see [scheduler.md](scheduler.md)
  and [observatory.md](observatory.md)). `handle(events[])` filters to terminal
  kinds, dedupes `runId`, and calls `reconcileRunCostRollups` for each **inside a
  per-run try/catch that logs WARN and never throws** — the dispatcher `break`s
  without advancing the cursor on a `handle` throw, so an always-failing run would
  otherwise stall the cursor (poison message). Self-exclusion is N/A (it spawns no
  run). It is a fast-path ONLY, never the completeness guarantee: scratch success
  emits no terminal event, so the `ended_at`-keyed sweep is what guarantees
  inclusion. Idempotent via `reconcileRunCostRollups` (delete-then-insert +
  `onConflictDoUpdate`).
- **`memory_harvest` consumer** (ADR-122 and ADR-242 — Implemented) — the Project Brain harvest
  consumer (`startFrom: "now"`): matches `RUN_TERMINAL_EVENT_KINDS` + `gate.failed`
  (`run.review` excluded). Task-backed Runs may create evidence-backed review proposals
  under the prospective project setting. Scratch is skipped by this consumer.
  Eligible legacy non-task events on enabled projects distill Run or gate context
  and call `retain` with provenance FKs. In the legacy path, transient errors
  (`EMBEDDING_UNAVAILABLE`, network, deterministic provider-4xx `CONFIG`, distill
  config cleared) THROW so the cursor holds and the window redelivers; permanent
  failures (schema-invalid distill output after one in-process retry) log +
  skip-advance. At-least-once redelivery is idempotent via the
  `brain_harvested_events` ledger written in `retain`'s transaction (F4). See
  [project-brain.md](project-brain.md).
- **`brain_source_reindex` consumer** (ADR-127 — Implemented) — the Project-Brain
  source-index consumer (`startFrom: "now"`): matches run-terminal domain events
  and enqueues source-scoped `brain_index_jobs` with reason `event` for enabled
  sources on enabled Brain projects. It is idempotent under the queued/running
  job guard plus the recorded `domainEventId` in `resumable_cursor`; external
  repository edits are still manual reindex, not watched.
- **`librarian_followup` consumer** (Designed —
  [ADR-187](../decisions.md#adr-187-librarian-operation-ledger-confirmation-cards-and-launch-intent))
  — the personal librarian's follow-up delivery (`startFrom: "now"`), registered
  in `DOMAIN_EVENT_CONSUMERS`. Kinds: `run.done | run.failed | run.crashed |
run.abandoned | run.review | run.review_opened | run.needs_input |
run.escalated | run.rework_claimed | run.rework_returned | gate.failed |
task.clarification_answered | task.clarification_cancelled` (there is no
  `run.launched`; a queued run's start is read live when the card renders). A
  task is followed by a conversation when a `librarian_task_links` row or a
  succeeded `librarian_operations` row targets it. For each follower it inserts
  one `librarian_updates` row, idempotent under UNIQUE `(conversation_id,
domain_event_id)`, and an `author_kind='update'` message carrying a
  deterministic card — no model turn, no token. The owner's read access to the
  task is checked at insert and again at render; lost access records
  `skipped_no_access`. Delivery retries at most 5 times with backoff, then
  records `failed` with `last_error_code` and lets the cursor advance, so one
  poison event never stalls the consumer; it never repeats a business effect.
  Self-exclusion is N/A (it spawns no run). Contract owner:
  [librarian-operations.md](librarian-operations.md) (`LOP-11`, `LOP-12`).

## State machine

The consumer-cursor lifecycle (`domain_event_consumers` row). All transitions
Implemented.

```mermaid
stateDiagram-v2
    [*] --> Registered: ensureConsumerRows ON CONFLICT DO NOTHING<br/>cursor = 0 (beginning) or MAX(id) (now)
    Registered --> Claimed: CAS lease_expires_at = now + 5min<br/>WHERE lease NULL or expired<br/>AND consecutive_failures unchanged since pre-read
    Claimed --> Advanced: handle ok — cursor CAS to last id<br/>lease NULL, consecutive_failures = 0
    Claimed --> FailedPass: handle throws — cursor unchanged<br/>lease NULL, consecutive_failures + 1, last_error set
    Claimed --> LeaseExpired: process died mid-handle<br/>lease lapses after TTL
    LeaseExpired --> Claimed: next tick reclaims — redelivery
    Advanced --> Claimed: next tick, more events
    FailedPass --> Claimed: retries same window after backoff<br/>min(60s · 2^failures, 1h) since the failure write
    Advanced --> Registered: idle — no events past cursor
```

A zombie dispatcher returning after its lease was reaped and the consumer
reclaimed cannot clobber the cursor: the advance is a CAS fenced on the cursor
value read at claim — it no-ops, converging to a duplicate delivery
(at-least-once), never a lost one.

## Process flows

### (a) Capture — same-transaction outbox INSERT (Implemented)

Capture rides the existing domain write path, exactly like the webhook outbox
(ADR-077). `emitDomainEvent` performs ONE INSERT into `domain_events` inside
the SAME transaction as the domain write — no reads, no joins, no network. It
fires only on the CAS-winner path; a losing CAS emits nothing. During the
webhooks-coexistence period, run-terminal and gate-failed sites emit BOTH the
webhook row and the domain row adjacently in the same transaction.

```mermaid
flowchart TD
    T([domain write: task / comment / run terminal / gate failed]) --> CAS{CAS or insert wins?}
    CAS -- no --> NOEMIT[no emit — loser path]
    CAS -- yes --> INS[INSERT domain_events<br/>kind, project_id, task_id?, run_id?, actor, payload, occurred_at<br/>tx_id = pg_current_xact_id]
    INS --> COMMIT[(commit with the same tx)]
    COMMIT --> DONE[write path continues — no network]
```

### (b) Dispatch tick — claim, read window, handle, advance (Implemented)

The `domain_event_dispatch` handler iterates registered consumers. Per
consumer: claim the cursor row by CAS lease, read the next window gated by the
xid8 commit horizon, invoke `handle(events)`, advance the cursor by fenced CAS.
Up to 10 batches of 100 per consumer per tick; the remainder waits for the next
tick.

```mermaid
sequenceDiagram
    participant H as domain_event_dispatch handler
    participant C as domain_event_consumers
    participant E as domain_events
    participant X as consumer.handle
    H->>C: ensureConsumerRows (ON CONFLICT DO NOTHING)
    H->>C: read consecutive_failures + updated_at
    Note over H,C: inside the failure-backoff window<br/>min(60s · 2^failures, 1h) → defer, no writes
    H->>C: CAS claim — lease_expires_at = now + 5min WHERE lease NULL or expired AND failures unchanged
    C-->>H: cursor_event_id (zero rows = another claimer or a fresh failure — skip)
    loop up to 10 batches
        H->>E: SELECT WHERE id > cursor AND tx_id < pg_snapshot_xmin(pg_current_snapshot()) ORDER BY id LIMIT 100
        E-->>H: events (empty = done)
        H->>X: handle(events)
        alt handle ok
            H->>C: CAS advance — cursor = last id, lease NULL, failures = 0 (fenced on claimed cursor)
        else handle throws
            H->>C: lease NULL, consecutive_failures + 1, last_error (cursor unchanged)
        end
    end
```

### (c) Catch-up and the commit horizon (Implemented)

Missed ticks need no special path: events accumulate, the cursor stays put, and
the next tick drains the backlog in batches — recovery IS the cursor. The xid8
horizon (`tx_id < pg_snapshot_xmin(pg_current_snapshot())`) closes the
out-of-order-commit hole: identity `id` order is assignment order, not commit
order, so a plain `id > cursor` read could advance past a still-open
transaction's lower id and lose it forever. The horizon holds back ALL events
past the oldest active transaction until it resolves.

```mermaid
flowchart TD
    A[tx A starts, inserts id=100, stays open] --> B[tx B inserts id=101, commits]
    B --> D{dispatch reads<br/>id > cursor AND tx_id < snapshot xmin}
    D -- horizon holds --> H[sees nothing — 101 held back behind open tx A]
    A2[tx A commits or aborts] --> D2[next tick reads 100 and 101 in id order]
    H --> A2
```

## Terminal cause (Implemented)

A run that ends `Failed | Crashed | Abandoned` names why on its terminal
domain event. The payload of `run.failed | run.crashed | run.abandoned` gains
`cause: TerminalCause` (`web/lib/domain-events/taxonomy.ts`):

```ts
type TerminalCauseSource =
  | "graph"
  | "hitl"
  | "sweeper"
  | "scratch"
  | "agent"
  | "reconcile"
  | "resume"
  | "operator"
  | "orchestrator"
  | "workbench"
  | "legacy";
type TerminalCause = {
  code: MaisterErrorCode | null;
  reason?: string;
  source: TerminalCauseSource;
};
```

`emitDomainEvent`'s input is discriminated on kind, so a terminal emit without
`cause` does not compile; `run.done` and every other kind are unchanged, and the
existing top-level `reason` / `errorCode` keys keep their values. `reason` is
the emitter's own token, snake_case where MAIster mints it (`agent_turn_lost`,
`turn_lost`, `agent_session_gone`, `budget_breach`, `ttl`, `max_duration`,
`user`, `orphan`, `child_cancel`, `workbench`, `result_missing`,
`consensus_no_draft_available`, `stop`, `discard`, …; the orchestrator
cascade writes `cascade/<token>`, the one two-segment form the reader accepts).
`cause` never carries a
message: payloads reach agent prompts (`agent_triggers`) and `distill`
(`memory_harvest`), and the human copy is composed from `code` + `reason`; the
raw message stays where it lives (`scratch_runs.error_message`,
`node_attempts`). Scratch stop and scratch discard, which wrote `Abandoned`
without an event, now emit `run.abandoned {cause: {code: null, reason: "stop" |
"discard", source: "operator"}}` for a project run — exactly once, because each
re-reads the dialog under the run's locks inside its terminal transaction and a
loser emits nothing. A scratch crash names its reason too: the reconcile
sweep's crash carries the crash reason's token (`agent_session_gone`, …) and
the budget kill `budget_breach`.

**Tokens only, enforced at the write** (2026-09-27 review fix).
`emitDomainEvent` (`web/lib/domain-events/outbox.ts`) is the one write every
terminal emitter goes through, and it passes the cause's reason through
`terminalCauseReason()` (`taxonomy.ts`): snake_case, a `:<message>` suffix
dropped, then `^[a-z][a-z0-9_]{0,63}(/[a-z][a-z0-9_]{0,63})?$` — anything else
drops the reason (WARN `terminal-cause-reason-normalized`) and keeps `code` and
`source`. Agent finalization applies the same normalizer, and it and
`resumeFailureCause` drop a reason that only repeats a `MaisterErrorCode`: a resume
failure `supervisor-<CODE>` records `{code: <CODE>, reason:
"supervisor_refused"}`, a reason that is itself a code (`CHECKPOINT`) records
`{code}` alone, and anything else `{code: "CRASH", reason: <token before
':'>}`. `TERMINAL_CAUSE_REASONS` registers every token a MAIster emitter
writes; each registered token and every `MaisterErrorCode` has EN and RU copy
(pinned by `components/runs/__tests__/terminal-cause-notice.test.ts`), and a
reason without copy is never the notice's primary text.

**Read rule.** `loadRunTerminalCause(db, runId, status)`
(`web/lib/runs/terminal-cause.ts`) returns null unless `status ∈ {Failed,
Crashed, Abandoned}`; otherwise it reads the newest event of the kind that
matches the status (`run.failed` for `Failed`, …, the one map
`TERMINAL_CAUSE_KIND_FOR_STATUS` in `taxonomy.ts`) ordered `occurred_at DESC, id
DESC`, served by the partial index `domain_events_run_terminal_idx` (migration
`0181`). Matching the kind is what keeps a recovered run honest: a run that
crashed, recovered and then finished `Done` reads null, and a `Failed` run whose
only event is an older `run.crashed` reads null rather than the wrong cause.
A stored `cause` with a malformed reason keeps its `code` and `source`:
`parseTerminalCause` drops only the reason, never the whole cause.
An event written before `cause` existed (and the 0094 cut-over rows) is read
through a legacy synthesis from `payload.reason` / `payload.errorCode`: `code`
is whichever of the two is a `MaisterErrorCode` (else null), and `reason` is the
old reason normalized to snake_case when it is not the code itself — kept only
if it is a well-formed token, so an old prose reason (an error message) never
reaches the cause: `{code, reason?, source: "legacy"}`, or null when the old
payload names neither. A project-less run can never have an event
(`domain_events.project_id` is NOT NULL), so a `Crashed` or `Failed` scratch
detail with no matching event falls back to `{code: scratch_runs.error_code,
source: "scratch"}` when that column holds a `MaisterErrorCode` (an
`Abandoned` one never does: a stop's cause is not the dialog's last error).
The cause reaches the flow/agent run page, the scratch
detail, the external `RunDTO.terminalCause` and MCP `run_get`; the webhook
`data` is unchanged.

### Company knowledge and specialist extension (Implemented / Designed)

The [operational lifecycle AsyncAPI](../api/async/operational-lifecycle.asyncapi.yaml) defines content-free owner-aware facts. Implemented `knowledge.record_changed` and `specialist.assignment_changed` emit in their owning transaction and advance existing durable consumer cursors; they are excluded from ordinary agent trigger selection. Native knowledge reads apply current service access rather than depending on a new projection consumer. The registered `specialist_assignment_delivery` consumer handles exact captured result availability through existing delivery transports. Assignment-owner continuation wakes and `stand.operation_changed` reconciliation remain Designed with their owning cooperation/stand writers; no such consumer is implied by taxonomy or schema presence. Current project events retain their owner and schema. Source/target bodies and credentials never enter metadata payloads.

## Confirmed PR merge event (Implemented — ADR-207)

`run.pr_merged` is emitted by `pr_state_scan` inside the merged-edge transaction
(same transaction as `workspaces.pr_state='merged'` and the `run_pr_merged`
task_activity twin), exactly once per workspace (column-guarded edge), and only
for a task-bound Run — a task-less Run has nothing to complete. Payload:
`{runId, taskId, workspaceId, prNumber, mergeCommitSha, mergedAt, runKind,
parentRunId}`. It is distinct from the outbound webhook of the same
name (ADR-140), which is unchanged.

| Membership | Decision |
| --- | --- |
| `DOMAIN_EVENT_KINDS` + `domain_events_kind_check` | member (migration `0342`) |
| Agent triggers (`AGENT_TRIGGER_EVENT_KINDS`) | **excluded** via `PLATFORM_ONLY_EVENT_KINDS` — completion is platform-owned |
| `ATTENTION_PLANE_EVENT_KINDS` | member through `OPERATIONAL_ATTENTION_EVENT_KINDS` (invalidate-only, never counted — the `run_pr_merged` activity twin is the counted fact; `ATTENTION_EVENT_KINDS` would double-count it) |
| `RUN_TERMINAL_EVENT_KINDS` / `RUN_SETTLED_EVENT_KINDS` | **not** a member (orchestrator resume, cost rollup, memory harvest and source reindex never see it) |
| Ext activity pulse (`PulseEventKind`, `mapDomainEvent`) | member, mapped as a run update |

Consumer `task_delivery_completion` handles exactly `run.pr_merged | run.done`;
the decision table lives in [`tasks.md`](tasks.md#completion-after-a-confirmed-merge).
Skips and deterministic refusals advance the cursor; only unexpected errors
throw for dispatcher retry.

### Shared Knowledge workspace (Implemented)

The task-completion branch of `memory_harvest` carries the activation generation observed at terminal intake. The dispatcher rechecks it on delivery and uses the shared proposal receipt. Earlier or disabled generations have no task publication effect. See [ADR-242](../decisions/adr-242.md).

[Workspace contract](shared-knowledge-workspace.md).

## Expectations

- The `emitDomainEvent` INSERT MUST share the transaction of its domain write
  and MUST fire only on the CAS-winner path; if the domain write does not
  commit, the event row MUST NOT exist.
- `domain_events` MUST be append-only: no UPDATE or DELETE application paths;
  any future pruning MUST honor `min(cursor_event_id)` across registered
  consumers (no pruning in this stage).
- `domain_events.kind` MUST be one of the 15 taxonomy kinds (CHECK-enforced);
  `task.triage_requeued` MUST be emitted only by the "Send to triage"
  action (Implemented) — no other emitter.
- The dispatch read window MUST be exactly `id > cursor_event_id AND tx_id <
pg_snapshot_xmin(pg_current_snapshot()) ORDER BY id LIMIT batch` — a
  late-committing lower id MUST hold back all later ids until it resolves.
- A consumer claim MUST be a CAS on `lease_expires_at` (claim only when NULL or
  expired); concurrent dispatch passes MUST yield exactly one active claimer
  per consumer.
- The cursor advance MUST be a CAS fenced on the `cursor_event_id` value read
  at claim; a zombie advance after lease reap + reclaim MUST no-op.
- Delivery MUST be at-least-once: a handler failure or a crash before advance
  MUST redeliver the same window on a later tick; consumers MUST be idempotent.
  **(Implemented, ADR-098/097)** the orchestrator engine registers TWO
  sibling consumers reacting to the SETTLED set (run-terminal kinds +
  `run.review`), each branching on `run_kind`/parent-linkage first:
  `auto_launch_run_plan` MUST clear `requires` blockers (released only on a
  producer's `Done`), launch each unblocked `launch_mode='auto'` dependent via
  `launchAgentRun` (cap admission inside that call), and auto-promote an
  as-plan child reaching `Review`; `orchestrator_resume` MUST be the only
  consumer that wakes the parent out of `WaitingOnChildren` (single-winner CAS
  - `session/resume`). **(Implemented — ADR-163)** `auto_launch_run_plan`'s
    `run_kind` gate MUST be an ALLOW-LIST (`agent | flow`), never a deny-check, so
    a kind added later stays rejected by default; it MUST dispatch the candidate
    launch on the task's `delegation_spec` kind; the depth/fan-out bound is decided
    by `admitDelegatedChild()` inside the launcher's run-insert transaction (this
    edge has no fast path); and a typed release-time refusal MUST be posted as a
    system comment on the task, which stays `Backlog`/`auto`.
- A handler failure MUST increment `consecutive_failures`, set `last_error`,
  release the lease, and leave the cursor unchanged; a subsequent success MUST
  reset `consecutive_failures` to 0. Redelivery of the failed window MUST wait
  out an exponential backoff — `min(60s · 2^consecutive_failures, 1h)` anchored
  on the failure write's `updated_at` (a deferral performs no writes, so the
  anchor survives the window; the claim additionally CASes on
  `consecutive_failures` so a concurrently recorded failure is never retried
  inside its own window). Backoff delays the same window, never skips past it.
  There is NO auto-disable in this stage.
- Consumer registration MUST seed the cursor row idempotently (`ON CONFLICT DO
NOTHING`) honoring `startFrom`: `"beginning"` = 0, `"now"` = current
  `MAX(id)`.
- `domain_event_dispatch` MUST be a seeded singleton (60s cadence, budget 1)
  and MUST be rejected by `createSchedulerJobSchema` (not user-creatable).
- During webhooks coexistence, every run-terminal and gate-failed
  `emitWebhookEvent` MUST have a paired `emitDomainEvent` in the same
  transaction (grep-gated), and the webhook-less sites (`createTask`,
  `addTaskComment`, scratch stop and scratch discard's `run.abandoned`) MUST
  emit the domain event in their existing or newly-wrapped transaction;
  `runPass2` now emits both.
- `domain_events.payload` MUST carry ids, keys, titles, and statuses only —
  never secrets, env values, tokens, or raw agent output. **(Implemented —
  ADR-098)** the four run-terminal payloads MUST additionally carry
  `parent_run_id` (the emitting run's `runs.parent_run_id`, `null` when
  parentless) WITHOUT introducing a new kind. **(Implemented — ADR-100,
  migration 0060)** the settled-not-terminal `run.review` kind MUST be emitted
  ONLY for a child with a parent and MUST carry `parent_run_id`.
  **(Implemented — ADR-163)** every `run.review` emitter — the agent launcher's
  `finalizeAgentRun` and, through the one `emitDelegatedReviewIfChild` helper,
  the flow graph runner's `Review` branch, the operator stop and the ADR-160 /
  ADR-141 Review re-entries — MUST emit inside the SAME transaction as the
  status flip; a status a settled-event
  consumer waits on that nothing emits is a deadlock, not a missing feature.
  **(Implemented — ADR-163 amendment)** every `run.review` payload MUST carry
  `cause ∈ RUN_REVIEW_CAUSES` (`graph_completed | agent_exit | operator_stop |
rework_released | sync_returned`); the emit helper requires it at the type
  level so no writer can default to "completed". **(Implemented)** every
  `run.failed | run.crashed | run.abandoned` payload MUST carry `cause:
{code, reason?, source}`, required by the emit helper's type, and `cause`
  MUST carry tokens only (a `MaisterErrorCode`, a snake_case reason token, a
  source) — never a message or other text, enforced by `emitDomainEvent`'s
  `terminalCauseReason()` normalizer.

## Edge cases

- **Long-running open transaction anywhere in the DB** → the horizon holds back
  all later events until it resolves (head-of-line stall, never loss). Domain
  transactions are short and migrations run offline; dispatch resumes on the
  next tick. No error.
- **Lease expiry mid-handle** (process death) → the next tick reclaims and
  redelivers the window; the consumer absorbs the duplicate (idempotence). No
  error.
- **Consumer removed from the registry** → its cursor row stays dormant
  (no claim, no advance); cleanup is deferred until pruning lands. No error.
- **Empty registry** → the dispatch handler no-ops with an INFO summary. No
  error.
- **Persistently failing consumer** → retries forever with exponential backoff
  (settling at one retry per hour at the cap, not one per tick — a stuck head
  batch with a paid side effect burns money hourly, not minutely);
  `consecutive_failures` + `last_error` + the pass summary's `deferred` count
  are the observability surface (WARN log per failing pass, INFO per deferral).
  Poison-pill / dead-letter policy remains open (tracked in the roadmap backlog): eight real consumers are registered, so the original "first-real-consumer" framing no longer applies — the per-consumer failure backoff (capped at one attempt/hour) is today's only backstop.
- **Project/task/run hard delete** → FK cascade removes the events; the
  durable audit trail is `task_activity` / run ledgers, not this log.

## Targeted clarification re-trigger (Implemented — ADR-136)

`task.clarification_answered` is a Postgres outbox kind with the requesting
agent as its sole target. It is an internal DB/analytics contract, not an
AsyncAPI channel and not an ACP message. The consumer treats a delivered event
as handled after the target-only launch decision, including a refusal caused by
attachment, disablement, quarantine, or an existing active run; it never fans
out through ordinary event-trigger schedules. The triager mode emits the
pre-existing `task.triage_requeued` event instead.

(Designed — ADR-189) A user-origin answer emits the same kind with no
requesting agent (`origin_kind='user'`, `retrigger_mode='none'`). The re-trigger
branch treats it as handled without a launch decision; its reader is the
`librarian_followup` consumer, which delivers the answer to the requester's
conversation only while the requester can still read the task.

## Flow wait and decision events (Implemented)

Event kinds are run.wait_registered, run.wait_delivery_recorded, run.wait_resolved, run.wait_closed, run.workspace_head_changed, run.publication_observed, run.ci_observed, run.pr_observed and run.autonomous_decision. Each v1 envelope has projectId, runId, actor, event identity, occurrence time and an opaque source or receipt reference. Producer and state commit together and replay deduplicates by source fact, occurrence and phase.

Only the wait resolver matches these facts against open waits. Registration requests catch-up after commit. Current owner and head binding are rechecked before applying. Autonomous-decision facts can feed Observatory and the run projection. Keep these events outside agent-trigger, outbound-webhook and terminal-kind sets. Browser consumers see content-free workbench or attention invalidations.

See [the governing contract](waits.md).

## Linked artifacts

- **Decision:** [ADR-086](../decisions.md#adr-086-domain-event-outbox-as-the-shared-trigger-bus).
- **Librarian additions (Designed):** [ADR-187](../decisions.md#adr-187-librarian-operation-ledger-confirmation-cards-and-launch-intent)
  (the `librarian_followup` consumer) and
  [ADR-189](../decisions.md#adr-189-addressed-task-clarification-before-execution)
  (`task.clarification_requested`, `task.clarification_cancelled`); contracts in
  [librarian-operations.md](librarian-operations.md) and
  [task-clarifications.md](task-clarifications.md).
- **Orchestrator consumers (Implemented):** [ADR-098](../decisions.md#adr-098-orchestrator-engine--supervisory-node-governed-run-tree-delegation-toolset-success-gated-task-dag-idle-checkpoint-waitresume)
  / [ADR-100](../decisions.md#adr-100-delegated-child-review-settle--promoterework)
  — the `auto_launch_run_plan` + `orchestrator_resume` sibling consumers, the
  run-terminal `parent_run_id` payload widening, the settled-not-terminal
  `run.review` kind (migration 0060), the success-gated `requires` relation,
  and the `WaitingOnChildren` resume.
- **Spec freeze:** [`../../.ai-factory/specs/domain-event-outbox.spec.md`](../../.ai-factory/specs/domain-event-outbox.spec.md).
- **DB:** [`db/domain-events.md`](../db/domain-events.md) and
  [`database-schema.md`](../database-schema.md) — the two tables (migration
  `0046`).
- **First real consumer (Implemented):** [`agents.md`](agents.md) — the
  `agent_triggers` consumer and the triage Q&A loop.
- **Background clock:** [`scheduler.md`](scheduler.md) — the
  `domain_event_dispatch` job kind, `domainEventDispatch: 1` budget, and the
  `domain_event_dispatch.default` 60s seed.
- **Coexisting sibling:** [`outbound-webhooks.md`](outbound-webhooks.md) — the
  webhook outbox keeps its own capture until its drainer is re-pointed at
  `domain_events` (it then becomes a registered consumer).
- **Actor model:** [`social-board.md`](social-board.md) — the polymorphic
  `(actor_type, actor_id)` pair (ADR-083).
- **Source (Implemented):** `web/lib/domain-events/*` (`taxonomy.ts`, `outbox.ts`,
  `consumers.ts`, `dispatch.ts`),
  `web/lib/scheduler/handlers/domain-event-dispatch.ts`.
