# Domain-event outbox ERD

Tables for the shared domain-event trigger bus introduced by ADR-086.
See [`../system-analytics/domain-events.md`](../system-analytics/domain-events.md)
for the dispatch mechanics, the kind taxonomy, and the consumer contract, and
[`../database-schema.md`](../database-schema.md) for the column-level narrative.

> **Status: Implemented.** Migration `0046_domain_events.sql` (additive,
> forward-only, no down-migration) adds both tables.

```mermaid
erDiagram
    PROJECTS o|--o{ DOMAIN_EVENTS : "project owner"
    COMPANIES o|--o{ DOMAIN_EVENTS : "company owner"
    TASKS o|--o{ DOMAIN_EVENTS : "task-scoped facts (nullable FK)"
    RUNS o|--o{ DOMAIN_EVENTS : "run-scoped facts (nullable FK)"

    DOMAIN_EVENTS {
        bigint id PK "GENERATED ALWAYS AS IDENTITY — dispatch ordering key"
        text kind "code-owned taxonomy; CHECK-enforced"
        text project_id FK "NULL -> projects(id) ON DELETE CASCADE; exclusive owner"
        text company_id FK "NULL -> companies(id) ON DELETE RESTRICT; exclusive owner"
        text task_id FK "NULL -> tasks(id) ON DELETE CASCADE; task.* kinds"
        text run_id FK "NULL -> runs(id) ON DELETE CASCADE; run.* and gate.* kinds"
        text actor_type "NULL; user|system|agent CHECK — ADR-083 polymorphic pair"
        text actor_id "NULL; polymorphic actor id"
        jsonb payload "NOT NULL; ids, keys, titles, statuses only — never secrets"
        timestamptz occurred_at "NOT NULL; domain time"
        timestamptz created_at "NOT NULL DEFAULT now()"
        xid8 tx_id "NOT NULL DEFAULT pg_current_xact_id(); commit-visibility horizon"
    }

    DOMAIN_EVENT_CONSUMERS {
        text consumer_id PK "registry id, e.g. noop"
        bigint cursor_event_id "NOT NULL DEFAULT 0; last dispatched domain_events.id"
        timestamptz lease_expires_at "NULL; CAS claim lease, 5 min TTL"
        timestamptz last_dispatched_at "NULL"
        text last_error "NULL; truncated"
        integer consecutive_failures "NOT NULL DEFAULT 0"
        timestamptz created_at
        timestamptz updated_at
    }
```

`domain_event_consumers` has no FK edges — `consumer_id` keys the code-owned
registry (`DOMAIN_EVENT_CONSUMERS` in `web/lib/domain-events/consumers.ts`),
not a table.

## Keys and constraints

| Table | Constraint | Columns | Purpose |
| ----- | ---------- | ------- | ------- |
| `domain_events` | `CHECK` | `kind` | Code-owned taxonomy in `web/lib/domain-events/taxonomy.ts`, mirrored by the generated schema CHECK. Migration `0342` adds the project-scoped `run.pr_merged` kind (Implemented, ADR-207). |
| `domain_events` | `CHECK` | `project_id`, `company_id` | Exactly one owner. Company metadata facts have no task/run; company terminal/cleanup/wait/attention facts require a run and no task (`0242_company_run_terminal_events`, `0246_company_hitl_wait_events`, `0247_company_operational_attention`). |
| `domain_events` | Trigger (`0242_company_run_terminal_events`/`0251_company_flow_runtime`) | Company run/owner/kind | A run fact must reference an existing company operational agent or exact v2 result-only company Flow with the same owner. Company event ownership, run/task identity and kind cannot be retargeted. |
| `domain_events` | `CHECK` | `actor_type` | `user \| system \| agent` (NULL allowed). |
| `domain_event_consumers` | `PK` | `consumer_id` | One cursor row per registered consumer. |

## Indexes

Dispatch reads are PK-range scans (`id > cursor ORDER BY id`); the table is
append-only and events are trigger material, so it carries only narrow partial
indexes for the read models that query it:

| Index | Columns | Predicate | Serves |
| ----- | ------- | --------- | ------ |
| `domain_events_m43_cutover_run_occurred_idx` | `(run_id, occurred_at)` | `kind = 'run.failed'` and the M43 cut-over `reason`/`source` | cut-over history by run |
| `domain_events_m43_cutover_task_occurred_idx` | `(task_id, occurred_at)` | the same, `task_id IS NOT NULL` | stale C2 claims by task |
| `domain_events_run_terminal_idx` (migration `0181`, Implemented) | `(run_id, occurred_at DESC, id DESC)` | `kind IN ('run.done', 'run.failed', 'run.crashed', 'run.abandoned')` | the run terminal-cause read (`loadRunTerminalCause`) — the newest terminal event of a run, kind-matched to its status |
| `domain_events_project_occurred_idx` (migration `0410`, Implemented) | `(project_id, occurred_at DESC, id DESC)` | `project_id IS NOT NULL` | the activity feed, the Observatory budget summary and the attention-stream scan (IDX-06) |

## Cursor and claim model

- **Failure backoff** — a consumer with `consecutive_failures > 0` is deferred
  (no writes) until `updated_at + min(60s · 2^consecutive_failures, 1h)`;
  `updated_at` carries the failure timestamp for the whole window because the
  deferral never touches the row.
- **Claim** — `UPDATE domain_event_consumers SET lease_expires_at = now() +
  5min WHERE consumer_id = $1 AND (lease_expires_at IS NULL OR
  lease_expires_at < now()) AND consecutive_failures = $preRead RETURNING
  cursor_event_id`. Zero rows ⇒ another dispatcher holds the lease, or it
  recorded a fresh failure after the backoff check ⇒ skip (no double-claim
  under concurrent ticks, no retry inside a freshly opened backoff window).
- **Read window** — `id > cursor_event_id AND tx_id <
  pg_snapshot_xmin(pg_current_snapshot()) ORDER BY id LIMIT 100`. The xid8
  horizon holds back events past the oldest active transaction so a
  late-committing lower `id` can never be skipped.
- **Advance** — CAS fenced on the cursor value read at claim; a zombie
  dispatcher returning after lease reap + reclaim no-ops. At-least-once
  overall; consumers are idempotent.

## Cascade chain

```
projects
  └── domain_events  (FK project_id, ON DELETE CASCADE)

tasks
  └── domain_events  (FK task_id,    ON DELETE CASCADE, nullable)

runs
  └── domain_events  (FK run_id,     ON DELETE CASCADE, nullable)
```

Events are trigger material, not the audit log — `task_activity` (ADR-083) and
the run ledgers keep the durable audit role, so cascade-on-delete is correct
here (matching `webhook_events`).

## Retention

None in this stage: `domain_events` is unbounded append-only (volume ≈ a few
rows per run/task interaction). Pruning lands with the first real consumer and
MUST honor `min(cursor_event_id)` across registered consumers.

## Linked artifacts

- Process flows: [`../system-analytics/domain-events.md`](../system-analytics/domain-events.md).
- Global ERD: [`erd.md`](erd.md).
- Narrative: [`../database-schema.md`](../database-schema.md).
- Decision record: ADR-086 in [`../decisions.md`](../decisions.md).
- Source (Implemented): `web/lib/db/schema.ts` (migration `0046_domain_events.sql`).

Company Run facts use an explicit retained company owner. Main `0251_company_flow_runtime` extends the existing reference guard from finite operational agents to exact v2 workspace-none Flow captures with a pinned required export and no project/Task/project-Flow. It also admits the existing `run.escalated` kind for company work. The guard preserves immutable event ownership and rejects cross-owner Run references. Project webhook subscriptions do not receive company work; assignment result delivery has its own destination contract.

## Flow wait and delivery ownership (Designed)

Wait and decision events use the existing durable project-owned outbox.
Enforce closed kind and ownership checks. Body fields are versioned
identifiers, audited actor and fact time. The consumer checkpoints normally
and catches up eligible facts on committed registration. Adoption never
advances an execution-host stream cursor.

See the [storage contract](../database-schema.md#flow-waits-publication-and-autonomous-decisions-designed).

## Multi-project Spaces cross-project confirmation outbox (Implemented — ADR-230)

Proposal confirmation (`0423`) emits existing native `task.*` outbox events inside the same transaction for each materialized project task using its owning `project_id`, while Space-level notifications and SSE invalidations ride `space_discussion_events` (`0422`) and [`spaces-domain.md`](spaces-domain.md).
