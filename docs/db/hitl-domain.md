# HITL domain ERD

This diagram covers native HITL questions, answer receipts, review threads
(ADR-072) and the gate chat coordinator (ADR-138). See
[`../system-analytics/hitl.md`](../system-analytics/hitl.md) and
[`../system-analytics/review-comments.md`](../system-analytics/review-comments.md)
for process flows.

```mermaid
erDiagram
    RUNS ||--o{ HITL_REQUESTS : "raises during execution"
    HITL_REQUESTS ||--o| HITL_API_ANSWER_RECEIPTS : "ordinary API winner"
    RUNS ||--o{ REVIEW_COMMENTS : "review threads (ADR-072)"
    HITL_REQUESTS ||--o{ REVIEW_COMMENTS : "authoring gate visit (ADR-072)"
    USERS ||--o{ REVIEW_COMMENTS : "author / resolver (SET NULL)"
    REVIEW_COMMENTS ||--o{ REVIEW_COMMENTS : "replies (parent_id, cascade)"
    MEDIA_PUBLICATIONS o|--o{ REVIEW_COMMENTS : "same Run image publication"
    RUNS ||--o{ GATE_CHAT_MESSAGES : "gate-chat turns (ADR-078)"
    HITL_REQUESTS ||--o{ GATE_CHAT_MESSAGES : "pause of authoring (ADR-078)"
    USERS ||--o{ GATE_CHAT_MESSAGES : "author (SET NULL)"
    RUNS ||--o{ GATE_CHAT_TURNS : "durable prompt coordinator (ADR-138)"
    HITL_REQUESTS ||--o{ GATE_CHAT_TURNS : "fenced review pause (ADR-138)"
    GATE_CHAT_MESSAGES ||--o{ GATE_CHAT_TURNS : "user / optional agent message"

    HITL_REQUESTS {
        text id PK
        text run_id FK
        text step_id "Flow step / node that raised it"
        text kind "permission | form | human | infra_recovery | budget_breach | hook_trip"
        jsonb schema "form_schema or permission descriptor (+ review allow-list; ADR-072: + maxLoops/gateAttempt)"
        text prompt "human-readable rationale"
        jsonb response "operator's answer (NULL while open)"
        text decision "review decision (claimed from response.decision)"
        text workspace_policy "chosen rework workspace policy"
        text rework_target "resolved rework target node"
        text criticality "Implemented ADR-054: flow-declared low|medium|high|critical (write-once at creation, NULL if undeclared)"
        real human_confidence "Implemented ADR-054: responder self-report 0..1 (written at respond time, NULL while open)"
        text review_tip_sha "0041: branch tip SHA per review-gate visit (since-last-review diff base, ADR-082)"
        text dirty_resolution "0041: commit|discard|proceed reviewer dirty-worktree choice (nullable, ADR-082)"
        timestamp responded_at "native closure"
        text accepted_id UK
        timestamp answer_accepted_at
        timestamp closed_undelivered_at
        text delivery_command_id UK
        int delivery_attempt_count
        text last_delivery_error_code
        text last_delivery_error_reason
        bigint retrigger_event_id
        integer assigned_question_version
        integer assigned_question_turn_ordinal
        text assigned_question_request_key
        text assigned_question_payload_digest
        text requested_disposition
        text chosen_disposition
        text continuation_instruction
        text successor_run_id
        text continuation_outcome
        text continuation_reason
        timestamp created_at
    }
    HITL_API_ANSWER_RECEIPTS {
        text hitl_request_id PK,FK
        text token_id
        text owner_user_id
        text credential_class
        timestamp accepted_at
        text answer_digest
    }

    GATE_CHAT_MESSAGES {
        text id PK "randomUUID (ADR-078, migration 0041)"
        text run_id FK "NOT NULL -> runs(id) ON DELETE CASCADE"
        text hitl_request_id FK "NOT NULL -> hitl_requests(id) ON DELETE CASCADE - the pause"
        text node_id "NOT NULL - gate node id"
        integer gate_attempt "NOT NULL - gate visit number"
        text role "NOT NULL - user | agent"
        text author_user_id FK "NULL -> users(id) ON DELETE SET NULL"
        text author_label "snapshot - survives user deletion"
        text body "NOT NULL - turn text"
        text acp_session_id "session that produced/answered (server-only)"
        integer seq "NOT NULL - monotonic per hitl_request_id"
        boolean mutation_reverted "DEFAULT false - L3 reverted a mutation (DD11)"
        timestamp created_at
    }

    GATE_CHAT_TURNS {
        text id PK "randomUUID (ADR-137, migration 0100)"
        text run_id FK "NOT NULL -> runs(id) ON DELETE CASCADE"
        text hitl_request_id FK "NOT NULL -> hitl_requests(id) ON DELETE CASCADE"
        text user_message_id FK "NOT NULL -> gate_chat_messages(id) ON DELETE CASCADE"
        text agent_message_id FK "NULL -> gate_chat_messages(id) ON DELETE SET NULL"
        text state "pending|completed|failed|aborted"
        timestamp lease_expires_at "pending owner deadline"
        text error_code "terminal failure/abort reason"
        timestamp completed_at "terminal timestamp"
        timestamp created_at
    }

    REVIEW_COMMENTS {
        text id PK "randomUUID (ADR-072, migration 0039)"
        text run_id FK "NOT NULL -> runs(id) ON DELETE CASCADE"
        text hitl_request_id FK "NOT NULL -> hitl_requests(id) ON DELETE CASCADE - gate visit of authoring"
        text node_id "NOT NULL - review node id"
        integer gate_attempt "NOT NULL - gate visit number (iteration tag)"
        text parent_id FK "NULL = root; -> review_comments(id) ON DELETE CASCADE (1-level threads)"
        text author_user_id FK "NULL -> users(id) ON DELETE SET NULL"
        text author_label "snapshot - survives user deletion"
        text file_path "anchor (root only - CHECK)"
        text side "old | new (root only)"
        integer line "1-based on that side (root only)"
        text line_content "server-extracted snapshot (root only)"
        text image_publication_id FK "same Run, image root only"
        jsonb image_anchor "original and oriented digests, generation and normalized region"
        text image_intent "one accepted image comment per author, Run and intent"
        text image_request_digest "fences exact retry"
        text body "NOT NULL - non-empty, max 10000 chars"
        text status "NOT NULL - open | resolved DEFAULT open (roots only)"
        text resolved_by_user_id FK "NULL -> users(id) ON DELETE SET NULL"
        timestamp resolved_at "set on resolve, cleared on re-open"
        timestamp created_at
        timestamp updated_at "set on edit/resolve/re-open"
    }
```

Migration `0436` adds an image root shape alongside existing diff roots and
replies. The compound foreign key binds image comments to a publication in
the same Run. `product_gallery_feedback` pairs a sealed source image revision
with the accepted native Scratch message and the exact recipient. The
native message and visual receipt commit together. Older rows keep their
line anchors and have null image columns.
Legacy project Scratch workspaces with a missing base pointer inherit the
same Run's recorded launch commit. This preserves the historical source of
truth for new context links in those workspaces.

> **(Designed, migration `0010`.)** The `decision`, `workspace_policy`,
> and `rework_target` columns are populated only for a graph `human_review`
> HITL. The reviewer's choice rides inside the `response` form payload; the
> respond route validates it against the manifest-derived allow-list stored in
> `schema` at creation and copies the resolved values into these columns at claim
> time. See [`../system-analytics/flow-graph.md`](../system-analytics/flow-graph.md).

> **(Implemented, migration `0025`.)** The HITL assessment taxonomy (ADR-054):
> - `criticality` — flow-author-declared severity (`low | medium | high | critical`,
>   enforced at the app layer), copied from the `human` node/step manifest into the
>   row at INSERT. **Write-once**: set at creation, never updated; `NULL` when the
>   Flow author leaves it undeclared (no DB default).
> - `human_confidence` — the responder's self-reported certainty in `[0, 1]`,
>   written in the respond service's Phase-1 transaction and **also echoed into the
>   `response` jsonb** as `{ confidence: <number> }`. `NULL` while the row is open.
>   This is the *human* responder's self-report — distinct from the AI-judge
>   `GateVerdict.confidence` on `gate_results.verdict` (machine confidence). The two
>   are never conflated.

> **(ADR-072 — Implemented, migration `0039`.)** `review_comments` stores
> line-anchored, 1-level-threaded review comments drafted at an open review
> gate. A **root** row (`parent_id IS NULL`) carries the anchor —
> `(file_path, side ∈ old|new, line)` + the exact server-extracted
> `line_content` snapshot — and the `open|resolved` status; a **reply**
> (`parent_id = root.id`) carries neither (DB CHECK: anchor fields non-null ⇔
> root). Rows FK the `hitl_requests` row of their authoring gate visit
> (cascade) and tag `gate_attempt`, so threads survive across rework
> iterations within one run; `author_user_id`/`resolved_by_user_id` are
> SET-NULL user FKs with an `author_label` snapshot. Placement
> (`inline | outdated`) is computed at read time against the current diff —
> never stored. For the review-gate rows themselves, the stored `schema`
> additionally carries server-state `{ maxLoops, gateAttempt }` so the
> respond route can reject a rework decision past the loop boundary
> (`gateAttempt > maxLoops`; total visits = `maxLoops + 1`). See
> [`../system-analytics/review-comments.md`](../system-analytics/review-comments.md).

> **(ADR-138 — Implemented, migration `0101`; terminal-invariant follow-up
> `0102`.)** `gate_chat_turns` is the
> durable, one-active-turn coordinator for ACP-backed review chat. It FK-cascades
> from both `runs` and `hitl_requests`; its required `user_message_id` cascades
> with the transcript and optional `agent_message_id` is SET NULL. A pending row
> carries the lease and has no terminal fields. Reconciliation claims an expired
> lease before requesting ACP cancellation; it does not release the response
> fence until L3 workspace restore completes and the row becomes terminal.
> Completed rows require their agent message and terminal timestamp with no
> error; failed/aborted rows require a terminal timestamp and error with no
> agent message. Indexes are
> `(hitl_request_id, state)` and a partial unique `(hitl_request_id)` where
> `state='pending'`.

## In-jsonb shape — `schema` column

For `kind=form` and `kind=human`, `schema` stores the form schema and
is validated by `formSchemaSchema` in `web/lib/config.schema.ts`. For
`kind=permission`, `schema` stores `{ requestId, options, toolCall,
supervisorSessionId }`.

```mermaid
classDiagram
    class FormSchema {
        +integer schemaVersion
        +FormField[] fields
    }
    class FormField {
        +string name
        +string label?
        +'string'|'number'|'boolean'|'enum'|'array' type
        +boolean required?
        +unknown default?
        +string[] options?
    }
    FormSchema *-- FormField
```

The `schemaVersion` integer is mandatory. Mismatched versions throw
`MaisterError("CONFIG")` via `validateFormSchemaVersion`.

## In-jsonb shape — `response` column

Shape varies by kind:

| Kind | Response shape |
| ---- | -------------- |
| `permission` | `{ optionId: string }` |
| `form` | An object whose keys match `schema.fields[].name`, with the matching `type`. |
| `human` | Form-shaped object, optionally including review fields such as `{ rejected?: boolean, comments?: string }`. **(Designed)** a graph `human_review` payload carries `{ decision, comments?, workspacePolicy? }` validated against the row's `schema` allow-list and mirrored into the `decision`/`workspace_policy`/`rework_target` columns. |

**(Implemented — ADR-054.)** On any `form`/`human`/review response the responder's
self-reported `human_confidence` is echoed into `response` as `{ confidence: <number> }`
(`0..1`), alongside whatever the kind's payload already carries. The canonical
store for the value is the `human_confidence` column; the `response.confidence`
echo keeps the answer self-describing without a separate read.

Free-form `additionalProperties` are tolerated (forward-compat).

## Constraints

- `hitl_requests_run_idx` on `(run_id)` — pending HITL panel queries.
- No UNIQUE on `(run_id, step_id)` — one step can raise multiple HITL
  asks over a run's lifetime.
- **(ADR-072)** `review_comments` CHECK: `(file_path, side, line,
  line_content)` non-null **iff** `parent_id IS NULL` (anchored roots vs
  anchor-less replies). Indexes: `review_comments_run_created_idx`
  `(run_id, created_at)`, `review_comments_run_status_idx`
  `(run_id, status)`, `review_comments_hitl_request_idx`
  `(hitl_request_id)`, `review_comments_parent_idx` `(parent_id)`.
- **(ADR-138)** `gate_chat_turns` CHECK: only `pending` may retain a non-null
  lease, and it must have neither terminal timestamp nor error. A completed row
  requires its agent message and timestamp without an error; failed/aborted
  rows require timestamp plus error and no agent message. The partial unique
  index permits at most one `pending` coordinator per HITL request.

### Human-ask extension (Implemented — ADR-136)

```mermaid
erDiagram
    TASKS ||--o{ HITL_REQUESTS : "agent_question task_id"
    TASKS ||--o{ TASK_CLARIFICATIONS : "owns history"
    HITL_REQUESTS ||--o| TASK_CLARIFICATIONS : "source snapshot no cascade FK"
    RUNS ||--o{ TASK_CLARIFICATIONS : "origin successor snapshots"

    HITL_REQUESTS {
        text kind "agent_question"
        text task_id "required only for agent_question"
        text activation_state "pending_termination active failed"
        timestamp superseded_at
        text superseded_by_hitl_request_id "answer winner"
        text superseded_by_run_id "successor run"
    }
    TASK_CLARIFICATIONS {
        text id PK
        text task_id FK "task-owned cascade"
        integer seq "unique per task"
        text source_hitl_request_id UK "snapshot no cascade FK"
        text origin_run_id "snapshot"
        text origin_agent_id "snapshot"
        jsonb question_schema
        jsonb answer
        timestamp answered_at
    }
```

Exactly one supersession provenance is allowed. A history row persists after its
source request or run is removed; question and answer bodies are never logged.

### User-origin clarification extension (Designed — ADR-189)

Migration `0188` widens `task_clarifications` so a user can address a question
about a task to another user before any run exists — no `hitl_requests` row and
no run back it, and `hitl_requests.run_id` stays NOT NULL. Agent-origin rows are
backfilled `origin_kind='agent_run'` and keep their shape.

```mermaid
erDiagram
    TASKS ||--o{ TASK_CLARIFICATIONS : "owns history (both origins)"
    HITL_REQUESTS |o--o| TASK_CLARIFICATIONS : "agent_run origin only, snapshot"
    LIBRARIAN_MESSAGES |o--o{ TASK_CLARIFICATIONS : "source_message_id (SET NULL)"
    TASK_CLARIFICATIONS |o..o| TASK_CLARIFICATIONS : "superseded_by_clarification_id (no FK)"
    LIBRARIAN_OPERATIONS |o..o| TASK_CLARIFICATIONS : "requested_via_operation_id (UNIQUE, no FK)"

    TASK_CLARIFICATIONS {
        text origin_kind "agent_run|user"
        text source_hitl_request_id "now NULL for user origin"
        text origin_run_id "now NULL for user origin"
        text origin_agent_id "now NULL for user origin"
        jsonb question_schema "now nullable"
        text retrigger_mode "agent|triage|none; none iff user origin"
        text requester_user_id "user origin, snapshot"
        text recipient_user_id "user origin, snapshot"
        text reason "NULL"
        text answer_format "NULL|text|choice|yes_no"
        boolean blocking "DEFAULT false"
        text status "open|answered|cancelled|superseded"
        text cancel_reason "required when cancelled"
        text superseded_by_clarification_id "correction successor"
        text answered_via_operation_id UK "native answer identity"
        text source_message_id FK "NULL -> librarian_messages SET NULL"
        text requested_via_operation_id "NULL, UNIQUE"
    }
```

- `task_clarifications_origin_shape_check` — an `agent_run` row keeps its HITL,
  run, agent and schema snapshot and a non-`none` retrigger mode; a `user` row
  has none of them, names requester and recipient, and has
  `retrigger_mode='none'`.
- `task_clarifications_status_shape_check` — `answered` exactly when answered
  and not superseded, `superseded` exactly when `superseded_at` is set, and
  `cancelled` requires `cancel_reason`; an answer is never overwritten — a
  correction creates the successor first.
- `task_clarifications_supersession_check` is re-derived: a superseded row names
  exactly one successor — HITL request, run or clarification.
- An open, blocking user-origin row makes the task's launchability
  `clarification_pending`; its creation also writes an `inbox_items` row
  (`clarification_requested`) for the recipient — see
  [`attention-domain.md`](attention-domain.md).
- Exact DDL: [`../database-schema.md`](../database-schema.md#personal-librarian-tables-designed--adr-183188-migrations-01810188).

### Agent checkpoint pause extension (Implemented)

Source-bound agent permissions also use `superseded_at` and
`superseded_by_hitl_request_id` when a hook/budget checkpoint cancels them.
Migration `0155` verifies the exact original command and pause association;
`responded_at` stays null and the cancelled source cannot be reactivated.
The private JSONB handoff and runtime transitions are defined once in
[the prompt lifecycle](../system-analytics/execution-prompt-lifecycle.md#agent-hook-and-budget-checkpoint-handoffs-implemented).

## Lifecycle

```
open (response IS NULL, responded_at IS NULL)
  -> claimed (response populated, responded_at IS NULL)
  -> delivered (response populated, responded_at IS NOT NULL)
  -> closed undelivered (permission only: response carries _closed {reason, at},
     responded_at IS NOT NULL; an identical retry is refused, never 200)
  -> timed out (permission deferred -> Failed; designed idle timeout -> Abandoned)
open -> closed unanswered (response IS NULL, responded_at IS NOT NULL: a boundary
     or a scratch idle resume closed a request nobody answered; a retry answers
     409 not_awaiting_input)
```

`responded_at` means "no longer pending", not "delivered"; the `_closed`
reasons are listed in
[`../database-schema.md`](../database-schema.md#hitl_requests) (2026-09-27
review fix).

The row is never deleted (cascades from `runs` and `projects` only).

## Answer receipts and delivery recovery (M-HITL)

Main `0526_hitl_answer_receipts` implements native acceptance, API provenance,
closure and continuation witnesses. The guard rejects replacement of a bound
command, retrigger or successor. It records closure when the existing permission
owner writes its terminal reason. Main `0527_clarification_answer_identity`
adds the native clarification operation ID. The guard also preserves the
accepted Structured Ask declaration, response and note during delivery recovery.

Extend `hitl_requests` with nullable `answer_accepted_at timestamptz`, `delivery_command_id text`, `last_delivery_error_code text`, `last_delivery_error_reason text`, `retrigger_event_id bigint`, `successor_run_id text` and `closed_undelivered_at timestamptz`. Add `delivery_attempt_count integer NOT NULL DEFAULT 0 CHECK (delivery_attempt_count >= 0)`. Zero on an old row does not prove a delivery was never attempted. Add indexes on non-null retrigger and successor IDs, and a unique partial index on the stable non-null delivery command. Preserve the IDs as historical witnesses independently of Run and domain-event retention. Verify ownership when linking and again on lookup.

Keep the Human `answer_attribution` check unchanged. For ordinary API winners add `hitl_api_answer_receipts` keyed by `hitl_request_id text REFERENCES hitl_requests(id) ON DELETE CASCADE`, with immutable `token_id text`, nullable `owner_user_id text`, credential class P/U/S, `accepted_at timestamptz` and a canonical answer digest. Require a non-null owner exactly for P/U. Never grant Human privileges from this receipt. Preserve the existing Flow acceptance record, specialist subject and 14-key `specialist_answer` guard. Do not infer acceptance from historical `responded_at`. A missing witness is unknown.

Preserve native lock order across submit, retry, draft cancellation and cleanup. Ordinary permissions use Run → HITL → token. Task questions use Run → task → HITL → token → clarification. Scratch uses Scratch → HITL → grant → token. Flow uses Run → grant/token → attempt → HITL. Assignment responses use principal → Run → assignment → HITL. Lock the receipt last. Commit the normalized answer, receipt and recovery identity before host I/O. Reconcile the stable command or retrigger before attempting another delivery. Closing an undeliverable permission is terminal and distinct from delivery. Allocate a unique nullable `accepted_id text` on the winning commit, including a closed-undelivered permission with proven acceptance. Never synthesize it on unknown history. Retry by that identity, comparing the stored winner and using the original command. A new HTTP key cannot produce another effect. Add `continuation_outcome text` and `continuation_reason text` for durable pending, queued, continued, refused, skipped and terminal states. The agent trigger consumer records the outcome by retrigger ID for `task.clarification_answered`, and the triage consumer for `task.triage_requeued`. An operational continuation records the original Run. Reconcile interrupted consumers against their native attempt or successor before retrying. Flow media delivery is proven only by the native file consumer receipt. Race a session and a token, then two recovery workers. Assert one accepted payload, one live command and at most one successor.

Migration `0527` adds nullable `task_clarifications.answered_via_operation_id text UNIQUE` with no forward dependency on M-OPS. Use a domain-separated digest of credential, project, task, clarification and optional client key. Unkeyed retries use the original native submission identity. Follow the [answer transaction](../../web/lib/tasks/clarification-requests.ts) through token, active recipient, clarification, task and current write grant. Authorize before comparing stored attribution, canonical answer and note. Resolve identical replay before the open-state precondition. A concurrent different PAT or Web answer cannot inherit the first receipt or release a hold twice.

## Linked artifacts

- Process flows: [`../system-analytics/hitl.md`](../system-analytics/hitl.md),
  [`../system-analytics/review-comments.md`](../system-analytics/review-comments.md)
  (Implemented — ADR-072).
- Config: [`../configuration.md`](../configuration.md) §`form_schema versioning`.
- Source: `web/lib/db/schema.ts` (`hitl_requests`, `review_comments`, and
  `gate_chat_turns` tables — migrations `0039`, `0101`, and `0102`),
  `web/lib/config.schema.ts` (`formSchemaSchema`),
  `web/lib/config.ts` (`validateFormSchemaVersion`).

## Plan-review decision children (Implemented — ADR-137 / migration `0100`)

```text
parent human review
  └── decision_request (same run, one source artifact + decision id)
```

Each child holds a direct parent FK, immutable source-artifact FK, and contract
decision ID. The database permits only the row shape; the locked service proves
the parent schema and same-run relationship. `UNIQUE (run_id, source_artifact_id,
decision_id) WHERE kind='decision_request'` is the replay guard. Open children
are queried by `(parent_hitl_request_id, created_at)` and are system-closed when
the parent starts ordinary rework. A child response accepts exactly one
top-level `optionId`; extra fields are rejected before the stored response can
change.

## Package and agent delivery

An ordinary Flow question belongs to its exact Run, attempt, turn and epoch.
Migration `0406` adds the composite FK `(run_id, flow_node_attempt_id)` to
`node_attempts(run_id, id)` with `ON DELETE CASCADE`. A partial unique index
on `(flow_node_attempt_id, schema.flowQuestion.promptOrdinal)` limits the
attempt to one question per turn. `flow_request_key` and the query's prompt
owner and token witnesses admit exact replay. `flow_answer_accepted_at` and
`flow_answer_user_id` record the authorized answer. The user FK uses
`ON DELETE RESTRICT`. `responded_at` records delivery proved by the successor
prompt and `flow_reconciled_at` timestamps background recovery attempts. `0407`
allows an undelivered question to close with `superseded_at` and empty
successor fields. The closing transaction also system-closes any active
assignment. See the [detailed row contract](../database-schema.md#hitl_requests).

Migration `0409` adds cross-process notifications for committed prompt, incarnation and question ownership changes. It does not add a persisted question field.

### HITL first acceptance and immutable channel (Designed)

See the [R1 migration contract](../database-schema.md#structured-ask-and-personal-answer-persistence-designed).

## Assigned question custody (Implemented, ADR-256)

Migration `0556` binds each question to its Run, turn ordinal, request key and
payload digest. A Run may have one unanswered, unsuperseded question in
`pending_termination` or `active`. The partial unique indexes protect retries
and the open question independently. The answer receipt guard (0557) enforces
the [continuation transitions](../system-analytics/direct-agent-continuation.md).
Migration `0566` requires a current assignment writer for assigned-question writes.
