# Triage domain

> **Status: Implemented.** Frozen design source:
> [`../superpowers/specs/2026-06-24-triager-agent-design.md`](../superpowers/specs/2026-06-24-triager-agent-design.md).
> Decisions: ADR-111 (generic agent-config framework), ADR-112 (triager agent +
> `duplicate_of`/`flagged` substrate + `auto_launch_triaged` tick). Everything in
> this file is **Implemented** unless a bullet tags it otherwise. Live-agent
> end-to-end triage is exercised manually only (the substrate paths are covered
> in CI via the mock ACP adapter).

## Purpose

The triage domain owns the **triager agent** and the generic **agent-config
framework** it is the first consumer of. The triager reads a freshly created or
re-queued task, detects duplicates, selects a Flow or project agent, forms
inter-task dependencies, evaluates clarity over **two distinct thresholds**
(routing vs execution), and optionally records an enqueue _intent_ — it never
launches a run itself. The scheduler admits eligible work on a capacity wake or
`auto_launch_triaged` sweep through the shared launch queue. This
domain owns the triage decision surface (`tasks.triage_status` values
`triaged`/`flagged`, the enqueue intent on `tasks.launch_mode`), the
`duplicate_of` relation kind, the `auto_launch_triaged` scheduler job, the
discovery MCP tools (`task_target_list`, `flow_list`, `runner_list`), and the per-instance config
contract. It does NOT own the platform-agent catalog/launch/trust substrate it
runs on ([agents.md](agents.md)), the run state machine ([runs.md](runs.md)),
the board/launchability model it writes verdicts into ([tasks.md](tasks.md)),
the relations/comments/inbox substrate ([social-board.md](social-board.md)), the
clock ([scheduler.md](scheduler.md)), the outbox ([domain-events.md](domain-events.md)),
or the orchestrator task-DAG it stays disjoint from ([orchestrator.md](orchestrator.md)).

The triager itself is a single **platform agent** shipped as
`maister-agents/triager.md` in a core package inside the `maister-plugins` repo,
configured per project instance. See [agents.md](agents.md) for platform-agent
configuration and [direct-agent-routing-automation.md](direct-agent-routing-automation.md)
for target authority and publication rules.

## Domain entities

- **Triager agent** (Implemented) — a platform agent (`maister-agents/triager.md`):
  `workspace: none`, `mode: session`, `risk_tier: read_only`,
  `triggers: [domain_event, manual]`,
  `recommended.events: [task.created, task.triage_requeued, task.comment_added]`.
  No `flow:` field ⇒ standalone `run_kind='agent'` session on the agent budget.
  Catalogued and launched on the platform-agent substrate ([agents.md](agents.md)).
- **Agent-config declaration** (Implemented) — the optional `config:` array in an
  agent's `.md` frontmatter: typed params (`boolean | enum | string | number`)
  with `default`/`label`/`description`. Parsed + strictly validated in
  `web/lib/agents/definition.ts` (bad schema → `MaisterError("CONFIG")`, row not
  written). The triager declares
  `auto_enqueue` (`off|when_confident|always`, default `off`),
  `detect_duplicates` (boolean, default `true`), and
  `intake_mode` (`triage_only|clarify`, default `clarify`).
- **`agents.config_schema`** (Implemented) — jsonb projection of the declared
  `config:` schema, synced at install/resync so the UI renders a form without
  re-reading the package. Migration 0071. See
  [db/agents-domain.md](../db/agents-domain.md).
- **`agent_project_links.config`** (Implemented) — jsonb per-instance values; `null`
  ⇒ all defaults. Written through the existing aggregating PATCH. Migration 0071.
- **`runs.agent_config`** (Implemented) — jsonb immutable launch snapshot of the
  resolved effective config (mirrors `runs.execution_policy`); injected into the
  agent system prompt at spawn. Migration 0071. See
  [db/runs-domain.md](../db/runs-domain.md).
- **`tasks.triage_status`** (Implemented) — Drizzle `text` enum widened to
  `triaged | flagged | NULL` (app-level enum widening only; the column is plain
  `text` with no DB CHECK — migration 0049 created it that way, so adding
  `flagged` needs no migration). `NULL` = untriaged
  (fresh, or a `clarify` task awaiting a human answer); `triaged` = verdict set,
  launchable; `flagged` = held, NOT launchable. See [tasks.md](tasks.md).
- **`tasks.launch_mode`** (Implemented) — the enqueue intent; `'auto'` is the only
  value the triager sets, and both scheduler admission paths consume it.
  Disjoint from the orchestrator's `auto_launch_run_plan` producer.
- **`tasks.launch_intent`** (Designed —
  [ADR-187](../decisions.md#adr-187-librarian-operation-ledger-confirmation-cards-and-launch-intent))
  — nullable text, CHECK `none | triage_only | triage_then_launch`
  (migration `0186`). `NULL` keeps today's behaviour on every non-librarian path.
  A task the personal librarian creates is written `none`; the librarian's
  send-to-triage op records `triage_only` or `triage_then_launch`. The intent
  bounds the enqueue intent above: only `NULL` (today's `enqueue` rule) or
  `triage_then_launch` lets `applyTriageVerdict` arm `launch_mode='auto'`, and C2
  admission skips a task whose intent is `none`. A human Launch click ignores
  it. Contract owner: [librarian-operations.md](librarian-operations.md)
  (`LOP-05`, `LOP-06`).
- **`task_relations.kind = duplicate_of`** (Implemented) — informational relation
  kind added to the enum + `task_relations_kind_check` DB constraint (migration
  0072). NON-blocking by construction: `getOpenRelationBlockers` queries only
  `blocks`/`depends_on`/`requires`. See [social-board.md](social-board.md).
- **`auto_launch_triaged` job** (Implemented) — a `systemManaged` singleton sweep on
  the polymorphic scheduler clock (budget 1, 60 s cadence) that launches
  eligible triaged tasks targeting either a Flow or an explicitly authorized
  automatic agent attachment. See [scheduler.md](scheduler.md).
- **Discovery MCP tools** (Implemented) — `task_target_list` (backed by
  `GET /api/v1/ext/projects/{slug}/task-targets`, gated by exact `tasks:triage`
  plus project authority and active project-bound qualifier run for agent
  tokens; returns launchable Flows and eligible project agent attachments),
  `flow_list`, and `runner_list` (read-only facade tools backed by ext GETs,
  gated by token scopes `flows:read` / `runners:read`). See
  [external-operations.md](external-operations.md).

## State machine

`tasks.triage_status` over the triage lifecycle. `NULL` doubles as
"awaiting-clarify-answer" (the open question lives in the comment thread + inbox,
no separate state). `flagged` is HELD — not launchable even if a human later
sets a `flowId`. `triaged` records the verdict; a separate enqueue intent
(`launch_mode='auto'`) is the signal the `auto_launch_triaged` tick acts on
(shown as a note, since the launch crosses into the run FSM in [runs.md](runs.md)).

```mermaid
stateDiagram-v2
    [*] --> Untriaged: task created (no flow)
    Untriaged --> Untriaged: clarify question asked<br/>(awaiting human reply; comment + inbox)
    Untriaged --> Triaged: triage_set verdict<br/>Flow or authorized agent route
    Untriaged --> Flagged: dedup hit OR triage_only unroutable<br/>OR clarify max-rounds (3)
    Triaged --> Untriaged: human "Send to triage"<br/>(task.triage_requeued, one tx)
    Flagged --> Untriaged: human clears flag<br/>(remove duplicate_of / re-send to triage)
    Triaged --> Triaged: enqueue intent set<br/>(launch_mode='auto' — auto_launch_triaged tick will launch when launchable)
    note right of Flagged
        HELD — classifyTaskLaunchability returns
        'flagged' (not launchable) even with flowId set
    end note
    note right of Triaged
        launchable; the tick launches only when
        launch_mode='auto' AND no live primary Run AND
        relation-unblocked (else stays triaged+blocked)
    end note
```

(Designed — ADR-187) The `Triaged → Triaged` enqueue self-transition gains a
precondition: `tasks.launch_intent` is `NULL` or `triage_then_launch`. Under
`none` or `triage_only` a verdict still stamps `triaged`, but `launch_mode`
stays `NULL` whatever the triager's `enqueue` says, so the tick never sees the
task. Flow (d) below shows where the intent is written and read.

## Process flows

### (a) Two-tier triage decision

The triager's per-run reasoning, executed entirely through the MCP facade
(`workspace: none`). Order: load context → dedup → routing-floor clarify/flag →
execution-clarity (mode-dependent) → dependencies → verdict → enqueue. The
**routing clarity floor is unconditional** (you cannot triage a black box); the
**execution clarity** threshold is configurable by `intake_mode`.

```mermaid
flowchart TD
    L[task.created / task.triage_requeued / task.comment_added trigger] --> CTX[load context:<br/>task_get + task_list backlog + task_target_list + runner_list]
    CTX --> DUP{detect_duplicates AND strong backlog match?}
    DUP -- yes --> DLINK[relation_add duplicate_of + comment_create + set flagged]
    DLINK --> STOP1([stop — no verdict, no enqueue])
    DUP -- no --> ROUTE{can select a target confidently?<br/>match the published routing guidance}
    ROUTE -- no, triage_only --> FLAG[set flagged — hand to human, reason in comment/activity]
    FLAG --> STOP2([stop])
    ROUTE -- no, clarify --> ASK[comment_create question + @mention creator → drives Needs you]
    ASK --> ROUNDS{clarify rounds < 3?}
    ROUNDS -- yes --> STOP3([stop — stays Untriaged; human reply re-triggers via task.comment_added])
    ROUNDS -- no --> FLAG
    ROUTE -- yes --> EXEC{intake_mode}
    EXEC -- clarify --> REFINE[optionally ask detail Qs + task_update prompt before triage]
    EXEC -- triage_only --> DEFER[defer detail to HITL during the Run]
    REFINE --> DEPS
    DEFER --> DEPS[relation_add depends_on / blocks for related-but-distinct tasks]
    DEPS --> VERDICT[triage_set qualification with Flow or agent routing]
    VERDICT --> ENQ{auto_enqueue}
    ENQ -- off --> STOP4([stop at launchable — human/scheduler launches])
    ENQ -- when_confident --> CONF{confident AND no open Qs/blockers?}
    CONF -- yes --> SET[request enqueue subject to intent and target authority]
    CONF -- no --> STOP4
    ENQ -- always --> SET
    SET --> STOP5([stop — scheduler owns admission])
```

### (b) `auto_launch_triaged` tick — dependency release + give-up

A `systemManaged` singleton sweep on the polymorphic scheduler clock (budget 1,
60 s) shares eligibility and admission with the slot-free gate. A blocked
dependency defers admission until it clears. Both paths exclude delegated
orchestrator tasks handled by `auto_launch_run_plan`. Agent routes must satisfy
[DAR-06](direct-agent-routing-automation.md) at publication and dispatch.

```mermaid
flowchart TD
    T([auto_launch_triaged tick or slot-free gate]) --> SCAN[scan candidates]
    SCAN --> P{triaged, auto armed, no delegation<br/>Flow or authorized agent attachment?}
    P -- no --> SKIP[skip]
    P -- yes --> LIVE{live primary Run or spent request key?}
    LIVE -- yes --> SKIP
    LIVE -- no --> CL{launchable and capacity available?}
    CL -- no --> WAIT[defer to next eligible wake]
    CL -- yes --> D2{failure cap reached or<br/>durable Flow cut-over failure for this arm?}
    D2 -- yes --> GIVEUP[conditionally disarm, flag and comment]
    D2 -- no --> LR[enqueueQualifiedAutomaticTaskLaunch]
    LR --> GU{admission result}
    GU -- terminal refusal --> GIVEUP
    GU -- transient refusal --> WAIT
    GU -- accepted --> RUN[queue for dispatch under target and capacity checks]
```

### (c) No-silent-stall guard

Flow discovery and verdict validation require an enabled, trusted project
Flow. The shared give-up check handles later terminal changes. Agent discovery
and publication apply the [routing contract](direct-agent-routing-automation.md).

```mermaid
flowchart TD
    R[read side: flow_list] --> RF[return ONLY launchable flows:<br/>enablementState ∈ Enabled, UpdateAvailable<br/>AND trustStatus ≠ untrusted]
    RF --> AGENT[triager can only pick launchable flows]
    AGENT --> W[write side: triage_set → validateVerdictRefs]
    W --> WV{verdict flow enabled AND trusted?<br/>reuse launch-options flowIssue check}
    WV -- no --> CFG[MaisterError CONFIG — 422 at triage time, no silent stall]
    WV -- yes --> OK[verdict stamped triaged]
    OK --> TICK[tick launches]
    TICK --> GB[give-up backstop: a flow that becomes unlaunchable AFTER a valid triage<br/>or the latest run carries the durable graph-only cut-over event<br/>→ shared CAS clears launch_mode, does not loop]
```

### (d) Launch intent from the personal librarian (Designed — ADR-187)

A librarian-created task is triaged like any other (the triager still runs on
`task.created` for dedup and clarifying questions) but is never auto-launched
unless its owner asked for that. The new ext route
`POST /api/v1/ext/projects/{slug}/tasks/{taskId}/send-to-triage {launchIntent}`
(scope `tasks:triage`, effectful, `Idempotency-Key` required for librarian
tokens) wraps `sendTaskToTriage` and writes the intent in the SAME transaction
that clears `triage_status` and emits `task.triage_requeued`. The full
triager `enqueue` × intent × project auto-enqueue outcome table is ADR-187's
D8 interaction table, tested by `IT-LOP-06`.

```mermaid
flowchart TD
    C[librarian task_create] --> N[tasks.launch_intent = none<br/>in the create transaction]
    S[send-to-triage with launchIntent] --> ST[sendTaskToTriage: triage_status NULL<br/>+ launch_intent + task.triage_requeued, one tx]
    N --> TR[triager runs on task.created]
    ST --> TR2[triager runs on task.triage_requeued]
    TR --> V[applyTriageVerdict]
    TR2 --> V
    V --> I{launch_intent}
    I -- NULL --> TODAY[today's rule: enqueue decides launch_mode]
    I -- none or triage_only --> NOARM[stamp triaged, launch_mode stays NULL]
    I -- triage_then_launch --> ARM[verdict may arm launch_mode='auto']
    TODAY --> C2[C2 admission: auto_launch_triaged]
    ARM --> C2
    NOARM --> HUMAN([stop at launchable — a human Launch click is unaffected])
    C2 --> SKIP{launch_intent = none?}
    SKIP -- yes --> HUMAN
    SKIP -- no --> LAUNCH[launchRun, standard preconditions]
```

## Expectations

- The triager MUST run `workspace: none`, `mode: session`, `risk_tier: read_only`
  on the platform-agent substrate, with NO `runs:launch` scope and NO
  `flow:` field (standalone `run_kind='agent'` session).
- An agent `config:` declaration MUST validate strictly in
  `web/lib/agents/definition.ts` (unknown type, enum without `values`, duplicate
  key, or `default ∉ values` → `MaisterError("CONFIG")`); the catalog row MUST
  NOT be written on a bad schema.
- `resolveAgentConfig` MUST merge instance value (`agent_project_links.config`)
  over declared default with exactly two tiers (no project/platform tier); a
  `null` instance value MUST yield all defaults and unknown instance keys MUST be
  ignored.
- The effective config MUST be snapshotted once at spawn into `runs.agent_config`
  and injected into the system prompt from that **snapshot**, never re-resolved
  from the mutable link/definition.
- `tasks.triage_status='flagged'` MUST be non-launchable in BOTH
  `classifyTaskLaunchability` AND `classifyManualTaskLaunchability` **even when
  `flow_id` is set**, with precedence
  `target_terminal > crashed > busy > flagged > blocked > unconfigured > launchable`.
- The `duplicate_of` relation kind MUST be informational only —
  `getOpenRelationBlockers` MUST query exactly `{blocks, depends_on, requires}`
  and MUST NEVER gate launch on `duplicate_of`.
- A legacy `triage_set` verdict or flag MUST update the triage status, enqueue
  intent, activity and token audit in one transaction. An authorized enqueue
  sets `launch_mode='auto'` and `launch_armed_at`. A flag, missing enqueue or
  prohibiting launch intent clears both. Structured qualification publication
  follows [DAR-03](direct-agent-routing-automation.md).
- A verdict `flowId` MUST resolve within the acting project using the
  [project Flow references](flow-packages.md#flow-references). Persist
  the resolved `flows.id` to `tasks.flow_id`. Refuse unresolved references with
  `MaisterError("CONFIG")` (422) whose message names the expected forms, the received
  value, and the project's valid refs.
- `triage_set` MUST reject a verdict whose `flowId` is not launchable
  (`enablementState ∉ {Enabled, UpdateAvailable}` OR `trustStatus = untrusted`)
  with `MaisterError("CONFIG")` (422) at triage time — the launchability gate runs on
  the RESOLVED id, so a ref MUST NOT bypass it.
- `flag` MUST be mutually exclusive with verdict fields (`flag` + any verdict →
  `MaisterError("CONFIG")`). Legacy top-level `enqueue:true` requires a Flow from
  the body or the locked task's existing `flow_id` (else 422 `CONFIG`).
  Structured `routing.enqueue:true` supports both Flow and agent targets under
  [DAR-06](direct-agent-routing-automation.md). Legacy flags and verdicts reject
  terminal tasks and active primary ownership with 409. A flag also holds
  undispatched reservations in the same transaction.
- `flow_list` MUST return only launchable flows (per the read-side guard) and
  `runner_list` MUST return only `enabled` runners; both MUST validate `slug`
  against the token's project and existence-hide cross-project access as 404.
- The `auto_launch_triaged` tick MUST be a `systemManaged` singleton (budget 1)
  admitting only eligible, triaged, auto-armed Flow or authorized agent tasks
  with no live primary Run. Delegated tasks belong to `auto_launch_run_plan`.
- Both C2 consumers MUST use `enqueueQualifiedAutomaticTaskLaunch`. Terminal
  configuration or precondition refusals, the failed-attempt cap and durable
  graph-only cut-over failures on the latest Flow Run (absent arm or arm no
  newer than the event) require a conditional hold and system comment.
  Capacity pressure and `EXECUTOR_UNAVAILABLE` remain retryable. Only primary
  `Failed` or `Abandoned` attempts started since the arm count against the cap.
  A stale worker cannot flag a replacement claim or consume a new arm. See
  [EDGE-DAR-03](direct-agent-routing-automation.md).
- A `clarify` loop MUST be bounded at 3 question rounds before falling back to
  `flagged`; the triager MUST reconstruct context statelessly per run from the
  task + its comment thread (`comment_list`).
- (ADR-121, Implemented) The ext triage op accepts `priority` + `confidence`
  INDEPENDENTLY of the `flag`/verdict fields — settable alongside either, or alone
  (a body with only `priority`/`confidence` is a pure update that does NOT stamp
  `triage_status`). When submitted with a [qualification](task-qualification.md),
  queue edits share its request key and transaction. A retry returns the stored
  receipt without overwriting later queue edits or repeating activity. Changing
  a supplied value, clearing it or omitting it on retry conflicts with 409.
  `confidence` is ADVISORY only and MUST NEVER influence a
  routing decision (INV-5); out-of-range → 422 `CONFIG`. See
  [`task-queue.md`](task-queue.md).

## Edge cases

- Older qualification receipts omit queue edits from their payload digest.
  The original, unexpired HTTP `Idempotency-Key` can still replay a mixed
  submission because its operation record verifies the entire body. With
  only the qualification key, a retry containing queue edits returns 409
  `qualification_request_conflict` when the stored digest cannot verify
  those fields. A matching assessment without queue fields remains replayable.
- **`clarify` exceeds max rounds (3)** → fall back to `tasks.triage_status='flagged'`
  (held); reason recorded in the comment + `task_activity`. No
  `MaisterError` (a domain outcome, not a fault).
- **Dedup hit** → `relation_add(duplicate_of)` + `comment_create` + `flagged`,
  NO verdict columns, NO enqueue; the task stays held until a human clears the
  flag.
- **`triage_only` cannot pick a launchable Flow or eligible agent target** → `flagged` (no questions in this mode);
  reason in the comment/activity. No `MaisterError`.
- **`triage_set` with a disabled/untrusted verdict flow** →
  `MaisterError("CONFIG")` (422), no silent stall.
- **`flag` combined with verdict fields**, or **legacy `enqueue:true` without a Flow** →
  `MaisterError("CONFIG")` (422).
- **Triaged + auto task blocked by a `depends_on`/`blocks` predecessor** → the
  tick leaves it `triaged + blocked`; it **self-launches** on a later tick once
  the blocker reaches `Done`/`Abandoned`. No `MaisterError`.
- **Global concurrency cap hit** → the scheduler defers admission or retains
  the accepted request in the queue until capacity becomes available.
- **Orchestrator collision** → an `auto_launch_run_plan` task
  (`parent_of`-under-orchestrator + `delegation_spec.agentId`) is excluded from
  the `auto_launch_triaged` predicate by construction; the two producers are
  disjoint. No `MaisterError`.
- **Stale flow after a valid triage** (flow disabled/untrusted post-triage, or
  the target branch becomes taken) → admission returns a terminal
  `MaisterError("PRECONDITION")`; the tick gives up (clears `launch_mode`,
  records a system comment / `flagged`) instead of looping.
- **Latest Flow run was terminalized by the graph-only cut-over** → before either
  C2 path creates another run, the shared eligibility check holds the task when
  its arm is absent or at/before the durable failure `occurred_at`; a human
  re-triage after updating the Flow creates a fresh arm and can launch it.
- **`flow_list`/`runner_list` for a slug outside the token's project** →
  `MaisterError("NOT_FOUND")` (404, existence-hide), failure audit written.
- **`triage_set` referencing a disabled-flow target via any path** →
  `MaisterError("CONFIG")` (the enablement/trust validation is the single guard).
- **Triager says `enqueue:true` on a task with `launch_intent='none'`**
  (Designed — ADR-187, `EDGE-LOP-04`) → the verdict is stamped `triaged`,
  `launch_mode` stays `NULL`, and C2 admits nothing. No `MaisterError` (a
  domain outcome). A send-to-triage retry with a different `launchIntent` under
  the same `Idempotency-Key` → `MaisterError("CONFLICT")`
  `details.reason:"idempotency_payload_mismatch"`.

## MCP facade

The triager reaches MAIster only through the thin MCP facade
([external-operations.md](external-operations.md)); it forwards the inbound
agent bearer verbatim to `/api/v1/ext`. Beyond the existing `task_get`,
`task_list`, `comment_create`/`comment_list`, `relation_add`/`relation_remove`,
and `triage_set` tools, this domain adds two read-only discovery tools and
extends the triage op.

Triager and the GitHub intake agents call `task_list` with the bound
project `slug` alone. The ordinary list covers all statuses. The Run
profile rejects pagination and status filters before HTTP dispatch.
See [MCP read profiles](external-mcp-transport.md#task-and-activity-reads-by-profile)
and [qualification skill delivery](task-qualification.md#operational-control-plane-permission-boundary).

| MCP tool                    | `inputSchema` | Backing ext route                         | Response (mirrors the ext GET)                                                                                          |
| --------------------------- | ------------- | ----------------------------------------- | ----------------------------------------------------------------------------------------------------------------------- |
| `task_target_list` (Implemented — ADR-255) | `{ slug }` | `GET /api/v1/ext/projects/{slug}/task-targets` | launchable Flows + eligible project agent attachments `{ flows, agents }` with safe `id`, labels, `routeWhen`, permitted `taskParticipation`, and `linkRevision`; requires exact `tasks:triage` plus project authority (and active project-bound qualifier run for agent tokens; never in `LIBRARIAN_TOOLSET` or `agents:read`) |
| `flow_list` (Implemented)   | `{ slug }`    | `GET /api/v1/ext/projects/{slug}/flows`   | per project flow `{ id, ref, metadata: { title, summary, route_when, labels } }`, **launchable-only** (read-side guard) |
| `runner_list` (Implemented) | `{ slug }`    | `GET /api/v1/ext/projects/{slug}/runners` | per enabled runner `{ id, adapter, model, capabilityAgent, readinessStatus }`                                           |
| `task_send_to_triage` (Designed — ADR-187) | `{ slug, taskId, launchIntent: "triage_only" \| "triage_then_launch", operationKey }` | `POST /api/v1/ext/projects/{slug}/tasks/{taskId}/send-to-triage` | the requeued task with its recorded `launchIntent`; `operationKey` is sent as `Idempotency-Key` |

- `flow_list` returns the "when/what to apply" the triager matches against
  (`metadata.route_when` / `metadata.summary`); all attached-package flows are
  available (no curation knob), filtered to `enablementState ∈ {Enabled,
UpdateAvailable}` ∧ `trustStatus ≠ untrusted`.
- `runner_list` returns the global enabled-runner catalog (runners are
  platform-scoped → no project filter).
- The triage op (`POST /api/v1/ext/projects/{slug}/tasks/{taskId}/triage`, MCP
  `triage_set`) gains two boolean body fields: `flag` (set
  `triage_status='flagged'`, mutually exclusive with verdict fields) and
  legacy `enqueue` (requires an effective Flow when true). Structured routes
  instead carry `routing.enqueue` for Flow or agent admission.
  Under [ADR-255](../decisions/adr-255.md) (Implemented), structured
  qualification submissions may additionally pass `expectedTargetRevision` and
  a strict `routing` union mutually exclusive with legacy `flowId`/`runnerId`/`enqueue`
  fields. A `flow` proposal can specify `runnerId`. Omitting it preserves the task
  runner only for the same [resolved Flow](task-qualification.md#structured-target-routing-and-proposed-vs-applied-views-implemented--adr-255).
  An `agent` proposal requires `attachmentId` and `expectedLinkRevision` and
  forbids `runnerId` and `model`. A `none` proposal cannot enqueue.
  `task_get` exposes task/target revisions alongside `qualification.proposedRouting`
  and `qualification.routingStatus` (`applied` / `proposed` / `stale` / `none`).

### HTTP identifier trust table

Locators are URL-params validated by `handleExt` against the token's project;
flag/enqueue are body booleans, not locators (safe).

| Surface                        | Identifier        | Trust                                              | On mismatch                         |
| ------------------------------ | ----------------- | -------------------------------------------------- | ----------------------------------- |
| `GET …/flows`, `GET …/runners` | `slug`            | url-param, validated vs token project              | 404 (existence-hide, cross-project) |
| `GET …/flows`, `GET …/runners` | `projectId`       | server-state (`ctx.projectId`), never a body field | —                                   |
| `POST …/tasks/{taskId}/triage` | `taskId`          | url-param, re-validated vs token project           | 404 (existence-hide, cross-project) |
| `POST …/tasks/{taskId}/triage` | `flag`, `enqueue` | body-controlled booleans (not locators)            | —                                   |
| `POST …/tasks/{taskId}/send-to-triage` (Designed) | `taskId` | url-param, re-validated vs the token's project, or vs the owner's live project role for a librarian token | 404 (existence-hide) |
| `POST …/tasks/{taskId}/send-to-triage` (Designed) | `launchIntent` | body-controlled enum (not a locator) | 422 `CONFIG` |

## Human-ask triage branch (Implemented — ADR-136)

The core triager may call `ask_human(..., { reTriggerMode: "triage" })` instead
of posting a task comment and self-triggering. Only the server-recognized
`core:triager` identity may select this mode. A human answer uses the existing
`sendTaskToTriage` transaction and emits `task.triage_requeued`; it MUST NOT
also create `task.clarification_answered`, launch the requester, or duplicate a
triage activity. Other agents retain the target-only clarification event.

## Linked artifacts

- **Decisions:** ADR-111 (generic agent-config framework — declare → project →
  instance → resolve → inject → snapshot); ADR-112 (triager agent, two-tier
  clarity, `duplicate_of`/`flagged`, `auto_launch_triaged` tick disjoint from
  ADR-098, `flow_list`/`runner_list`, `flows:read`/`runners:read` scopes, triage
  `flag`/`enqueue`, the no-silent-stall contract). See [decisions.md](../decisions.md).
  (Designed) [ADR-187](../decisions.md#adr-187-librarian-operation-ledger-confirmation-cards-and-launch-intent)
  (`tasks.launch_intent`, the send-to-triage route, the D8 interaction table);
  contract owner [librarian-operations.md](librarian-operations.md).
- **Substrate this builds on:** [agents.md](agents.md) (platform-agent catalog,
  per-project effective definition, trust gate, agent tokens, triage Q&A loop,
  `task.triage_requeued` emitter).
- **DB:** migration 0071 (`agents.config_schema`, `agent_project_links.config`,
  `runs.agent_config`), migration 0072 (`task_relations.kind += duplicate_of`,
  the `task_relations_kind_check` CHECK; `tasks.triage_status += flagged` is an
  app-level Drizzle text-enum widening with no DB constraint, so it carries no
  migration); narrative
  [database-schema.md](../database-schema.md), ERDs
  [db/agents-domain.md](../db/agents-domain.md),
  [db/runs-domain.md](../db/runs-domain.md).
- **Tasks + relations surface:** [tasks.md](tasks.md) (`flagged` launchability
  precedence, board chip), [social-board.md](social-board.md) (`duplicate_of`,
  non-blocking).
- **Scheduler:** [scheduler.md](scheduler.md) (`auto_launch_triaged` job kind on
  the polymorphic scheduler clock).
- **External surface + MCP:** [external-operations.md](external-operations.md)
  (`flow_list`/`runner_list`, scopes, triage `flag`/`enqueue`).
- **HTTP:** [`../api/external/operations.openapi.yaml`](../api/external/operations.openapi.yaml)
  (two GET paths, triage `POST` body `flag`/`enqueue`, scopes).
- **Source (Implemented):** `web/lib/agents/definition.ts` (config declaration +
  parse), `web/lib/agents/config.ts` (`resolveAgentConfig`),
  `web/lib/agents/launch.ts` (`runs.agent_config` snapshot + prompt injection),
  `web/lib/services/triage.ts` (`applyTriageVerdict`, `validateVerdictRefs`,
  `flag`/`enqueue`), `web/lib/runs/launchability.ts` (`flagged` arm in both
  classifiers), `web/lib/social/relations.ts` (`duplicate_of`,
  `getOpenRelationBlockers`), `web/lib/scheduler/handlers/auto-launch-triaged.ts`
  (the tick), `mcp/src/tools.ts` (`flow_list`/`runner_list`), and the new ext
  routes under `web/app/api/v1/ext/projects/[slug]/flows`/`runners`.

## Designed extension

The [agent activity and qualification contract](task-qualification.md) defines the accepted follow-up; current behavior above remains Implemented until its owning phase is qualified.
