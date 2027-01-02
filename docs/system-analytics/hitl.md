# HITL domain

## Purpose

A [personal Scratch view](external-personal-workspaces.md#private-scratch) points to the authorized Run HITL collection while a structured question is ready. Sending a message cannot answer a question. An answer from another authorized client removes the pointer on the next read.

**HITL** — human-in-the-loop — covers every transition where a run
needs an operator decision before it can continue. HITL is not a
sidecar feature; it is a first-class state of a run. The domain spans
three kinds of human ask, the lifecycle that surrounds them, and the
artifact protocol used when the worker is checkpointed.

## Assigned task-agent questions (Implemented)

An assigned primary agent (`runs.execution_role = 'primary'`) uses the
[task human ask contract](external-operations.md#agent-clarification-request-implemented--adr-136).
The server saves a `pending_termination` intent before checkpointing the owning
session. The Run parks in `NeedsInputIdle`. Inbox, Run Inspector and API lists
show the question only after the server verifies the checkpoint and captures
the parked workspace where required. While the intent is pending, an authorized
retry with the same per-turn key and payload continues activation. A changed
payload conflicts. Activation revokes the agent token, so it cannot read or
replay the receipt afterwards.

Web and the owning supervisor fingerprint the raw bytes of dirty tracked
and untracked files and recursively inspect Git links under a shared size
and time budget. Git can normalize different line endings to the same tree.
A submodule can also hide changes to its own children through local settings.
If a local parent repository cannot list its registered worktrees on Resume,
Web preserves the answer and checkpoint, re-parks the Run and allows retry
after the repository becomes available.

For a host-owned checkout, Web first requests `fingerprint=current`. This
parent Git summary remains usable by Gate Chat and dirty resolution even
when nested files exceed the writable limits. A host advertising
`writableFingerprintVersion: 1` supports a separate `fingerprint=writable`
read. Web binds the returned `restart.writableDigest` to HEAD, tree and
index and records the branch or detached `HEAD` in `restart.headRef`.
Web repeats discovery and verification before dispatch. Legacy `nestedDigest` alone
cannot verify ordinary files. Missing branch identity or exact byte proof
allows recording an assigned answer only (`representation`), with no
writable Resume. An upgrade cannot retroactively prove a past checkout.
Upgrade Web before supervisors during a rolling deployment. Older Web
clients reject additional fields in the current summary.

Resume requires the original workspace ID, host, ACP session, commit
and digest. Local worktrees must still match the parked checkout path,
parent repository and branch. A host-owned worktree must match its
recorded generation and the handle carried by the resume assignment.
An unsupported version, unknown limit marker or incomplete checkpoint
blocks dispatch. Web never fills missing identity from a live checkout.

For a writable checkout, a bounded Git listing that exceeds 16 MiB on Web
records `git_listing_bytes`. The supervisor's `workspace_diff_too_large`
refusal records `host_summary_bytes`. Either limit activates the question
for a recorded answer and blocks Resume with `writable_resume_snapshot_limit`.
Invalid UTF-8 paths in a host checkpoint return `unsupported_checkout` and
record a permanent `representation` limit. A timeout or unavailable execution
host leaves activation pending for retry. The direct writable read observes
the caller's checkpoint deadline and cancellation throughout the scan.

Idle expiry and Resume serialize on the Run row. Before abandonment the
sweeper rechecks the selected assignment, exact checkpoint time, elapsed
deadline and absence of a pending wake. A queued or promoted Resume and a
newer checkpoint invalidate that sweep. If expiry commits first, a late
answer cannot open a continuation.

If capture remains unavailable, abandonment can retire the pending intent
only after the original assignment has released the exact checkpointed
session. Abandonment supersedes unanswered questions and closes their open
clarifications. Answered questions retain their immutable receipts. A queued
new attempt that ends before prompt admission records `launch_cancelled` or
`launch_failed` on the original answer, even when the successor already
has a Run ID. See [assigned continuation](direct-agent-continuation.md)
and [ADR-256](../decisions/adr-256.md).

## ADR-148 removed-workspace boundary (Implemented)

Archive must preflight unanswered actionable HITL and refuse without a side
effect. It never resolves, deletes, or fabricates a HITL response. After an
explicit workspace removal, HITL/review/gate-chat/rework entry points repeat a
server-side workspace-presence guard and return `PRECONDITION`; the retained
run history and previously recorded HITL evidence remain readable.

## Domain entities

- **HITL request** — `hitl_requests` row. FK to `runs`.
- **Assignment** — `assignments` row (ADR-040) linked by `hitl_request_id`; this is
  the inbox and ownership primitive for open HITL work. `hitl_requests` still
  owns the payload and `responded_at` marker.
- **Kind** — `'permission' | 'form' | 'human' | 'agent_question' | 'decision_request' | 'infra_recovery' | 'budget_breach' | 'hook_trip' | 'node_interrupt'`
  (on `hitl_requests.kind`):
  - `agent_question` records an agent's request for human input. The
    [assigned primary path](#assigned-task-agent-questions-implemented)
    requires an active checkpoint before an answer.
  - `decision_request` records a private child decision under a graph review.
  - `permission` — binary approve/deny via ACP
    `session/request_permission`.
  - `form` — structured input whose schema is declared by a graph `form`
    node's `settings.form_schema` (intake — `runFormCollect`).
  - `human` — a graph `human_review` finish. The row stores the validated
    decision, transition, rework targets, workspace policies, and loop bound.
  - `infra_recovery` — opened by the flow engine when execution-policy
    `crashRetry=auto_retry` exhausts its in-run retries on a transient
    code (see [`execution-policy.md`](execution-policy.md)). The failed
    `ai_coding`/`cli` node's attempt is parked `NeedsInput` (worktree
    preserved) and the human answers with `optionId: "retry"` (resume
    re-runs the node) or `"abandon"` (run → `Failed`). Human-actor-only
    (a machine token can never answer it, like `human`); honors the run's
    `onStuck` axis (notify_only ⇒ HITL row but no assignment).
  - `budget_breach` — **(ADR-101 / ADR-125 — Implemented)** opened by the execution-policy
    `budget` axis watchdog when a run/task-scope token spend reaches 100%
    `maxTokens` (the ESCALATE rung, see [`execution-policy.md`](execution-policy.md)).
    The watchdog checkpoints the live session and retains the worktree.
    The Run parks in `NeedsInput` or, for `terminate_restorable`, `NeedsInputIdle`.
    For an owned agent prompt, `runs.budget_state.pauseCheckpoint` binds
    the issued checkpoint command to that prompt and saves the budget
    decision and disposition. Lease loss before delivery queues the same
    command for retry. Uncertain delivery retains its command ID for
    reconciliation. Web can replace an older terminal failure only when
    the ledger proves `not_sent` and the locked Run still owns the same
    prompt, session and assignment. If snapshot capture fails, a later sweep
    finishes that decision using the matching successful command and
    session incarnation, even if metering has changed. A permission that
    arrives during capture cannot take over the checkpoint. It stays off
    the pending list, rejects answers and reports `pending_termination`
    until the pause supersedes it. A checkout that cannot be verified
    retains its slot while the sweep continues with other Runs. Each full
    budget page advances the scan by Run ID and wraps around, so even a
    page of unmetered Runs cannot indefinitely delay a retained checkpoint.
    Permission expiry, budget and guardrail pauses for one agent prompt
    share a checkpoint owner under the Run lock. A halting guardrail takes
    precedence even if another sweep issued the command. It retains its rule
    and bounded `no_progress` diagnostics. For a tool halt, `haltToolTitle`
    stores only the single-line display title, capped at 160 Unicode code
    points. Immediate and recovered prompts and cards use the same title.
    Neither the checkpoint owner nor the card stores raw tool arguments.
    Recovery reconciles
    the original command on the original assignment. It distinguishes a
    definitive refusal from an unknown transport outcome. An expired host
    inventory entry alone cannot prove a successful stop.
    A budget restart can reuse a successful checkpoint of the same host,
    assignment, epoch and session after the host drops its inventory entry.
    A definitive refusal releases the claimed decision for retry or abandonment.
    It does not authorize a successor. An uncertain result retains the claim.
    For older overlapping claims, a proven guardrail checkpoint can
    retire a matching completed or provably unsent budget command. An
    uncertain delivery must first be reconciled. After resume the budget
    sweep evaluates the replacement assignment with fresh metering.
    The Run lock also serializes checkpoint issue with question admission.
    A pending question blocks issue. A retained budget checkpoint rejects
    a new agent question with `409 CONFLICT` (`budget_checkpoint_pending`).
    If older writers persisted both, question recovery defers to the
    recorded command. Only after proving that checkpoint and capturing the
    required snapshot does the budget decision supersede the unanswered
    `pending_termination` question and its open task clarification. The
    prompt and session must match. An active or answered question cannot
    be replaced this way.
    The card shows the breached
    _scope_ (Run/Task/Tree), _meter_, current vs limit, node progress, diff
    counts, gate summary, wall-clock, and resume count. The human answers one
    of four server-guarded options: **Raise & continue** (writes
    `runs.budget_state.ceilingOverride` for the breached scope, clears
    `notified[scope]`, and resumes), **Restart fresh** (old run → `Failed`,
    new attempt through the standard launcher with a fresh policy snapshot),
    **Park the result** (snapshot/export the worktree, archive the preserved ref,
    run → `Abandoned`), or **Discard** (run → `Failed` with `BUDGET_EXCEEDED`,
    optionally dropping the owned worktree/branch immediately). Human-actor-only
    (like `human`/`infra_recovery`); the `runId` is derived server-side from the
    HITL row, never a body field. A `tree`-scope breach has NO escalate rung —
    it terminates without a `budget_breach` HITL.
  - `hook_trip` — **(ADR-108 — Implemented)** opened by `escalateHookTrip` when
    a halting guardrail breaker (`repetition` / `no_progress`) trips on an
    unattended run (see [`guardrail-hooks.md`](guardrail-hooks.md)). The live
    session is checkpointed (spend stops) and the run is parked `NeedsInput`
    with the worktree KEPT. The human answers `optionId: "resume"` (re-enter via
    the run_kind's resume path — flow `runFlow` / agent runner claims
    `NeedsInput → Running` and respawns) or `"abort"` (run → `Failed`, reason
    `hook_trip_abandoned`). Human-actor-only (like
    `human`/`infra_recovery`/`budget_breach`): a machine/agent token can never
    dismiss its own trip. `path_guard` is deny-and-continue and never escalates.
  - `node_interrupt` — **(ADR-161 — Implemented)** opened by
    `POST /api/runs/{runId}/node-interrupt` when an operator pauses a live agent
    node mid-turn. Admitted only on a `Running` flow run whose current node has a
    `status='Running'` attempt and is `ai_coding | judge | orchestrator`; `cli`
    and `check` nodes refuse `PRECONDITION` naming the deferral. Reuses
    `escalateHookTrip`'s mechanics exactly — checkpoint pre-transaction
    (`EXECUTOR_UNAVAILABLE` re-throws with **no** mutation), `needs-input.json`
    written pre-transaction and unlinked on failure, then ONE transaction parks
    `NeedsInput` with the worktree KEPT. It emits `run.escalated` with
    `reason='node_interrupt'`, reusing the existing domain-event kind rather than
    adding one. The human answers one of four **server-owned** options —
    `resume`, `restart_node` (default), `restart_from`, `stop` — delivered on the
    same `availableOptions` channel `budget_breach` uses; see the option matrix
    below. Human-actor-only (like `human`/`infra_recovery`/`budget_breach`/
    `hook_trip`), enforced at the `respondToHitl` chokepoint before any mutation,
    with **no ext-API and no MCP surface**. `nodeId`, `nodeAttemptId`, and the
    supervisor session id are all server-state, never body fields.
- **Form schema** — JSON Schema-like object with required
  `schemaVersion: integer`. Field types: `string | number | boolean |
enum | array`.
- **`criticality`** — flow-author-declared importance of the HITL request.
  Stored on `hitl_requests.criticality` (text, nullable). Allowed values:
  `low | medium | high | critical`. Written ONCE at creation from the `human`
  node/step's `criticality` field; never updated after the row is inserted.
  Surfaces as a badge on the HITL form and as a sort key in the inbox (critical
  first). (Implemented)
- **`human_confidence`** — responder self-reported certainty at response time.
  Real in `[0,1]`; stored on `hitl_requests.human_confidence` (real, nullable)
  and echoed in `hitl_requests.response` jsonb as `{ confidence }`. Validated
  server-side: values outside `[0,1]` are rejected with 422. Written in the
  Phase-1 transaction of `respondToHitl`. Distinct from
  `GateVerdict.calibration.confidence` (ADR-048 AI-judge machine confidence on
  `gate_results.verdict`): `human_confidence` annotates a human decision;
  it does NOT re-gate readiness. (Implemented)
- **`needs-input.json`** — artifact written when a checkpointable
  structured-form request is raised.
- **`input-<stepId>.json`** — atomic-written response payload.
- **`dirty_summary`** — **(Implemented, ADR-082)** computed when a review gate
  opens (`statusPorcelain`, incl. untracked): file list + staged/unstaged/untracked
  counts. Carried on the gate/HITL payload; a dirty worktree never blocks the gate.
- **`review_tip_sha`** — **(Implemented, ADR-082)** branch tip SHA stamped per
  review-gate visit on `hitl_requests.review_tip_sha`; the base for the
  `since-last-review` diff scope.
- **`dirty_resolution`** — **(Implemented, ADR-082)** the reviewer's chosen
  dirty-worktree treatment on `hitl_requests.dirty_resolution`:
  `commit | discard | proceed` (nullable).
- **Diff scope** — **(Implemented, ADR-082)** the `scope` query param on
  `GET /api/runs/{runId}/diff`: `run | since-last-review | last-node | uncommitted`.
- **Gate-chat message** — **(Implemented, ADR-078)** a `gate_chat_messages` row:
  an answer-only Q&A turn between a reviewer (`role=user`) and the parked agent
  (`role=agent`) at a HITL pause. Carries `hitl_request_id`, `node_id`,
  `gate_attempt`, `body`, `acp_session_id`, `seq`, and `mutation_reverted`.
- **Chat checkpoint** — **(Implemented, ADR-078)** the single L3 neutrality
  baseline ref `refs/maister/chat-checkpoints/<runId>/<hitlRequestId>` (bounded at 1,
  captured at the first chat turn) via the ADR-079 checkpoint machinery.
- **Delivery-policy conflict assignment** — **(Implemented, ADR-087)** an
  `ai_rebase_merge` promotion conflict uses the existing `merge_conflict` assignment
  action kind and the current inbox / needs-you surfaces. Agent-driven conflict
  resolution may raise normal `permission`, `form`, or `human` HITL requests during the
  same run; it does not introduce a new HITL kind in this slice.

## Graph-only upgrade cancellation

Migration `0094` terminally closes unanswered HITL for each unfinished legacy
`steps[]` Flow run before that run becomes `Failed`. The request receives
`response = { cancelled: true, reason: "legacy_steps_engine_3_cutover", source:
"upgrade_cutover" }` and `responded_at`; any linked open or claimed assignment
becomes `cancelled` with a `system_closed` assignment event. This is terminal
upgrade cleanup: it never replays the request and is distinct from checkpoint
cancellation, where the same run may later resume.

## Three kinds — when to use which

| Kind         | Trigger                                                                                                           | Form?               | Loop on reject?                                                                                                                                          | Wire                             |
| ------------ | ----------------------------------------------------------------------------------------------------------------- | ------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------- |
| `permission` | Agent emits `session/request_permission` mid-step                                                                 | No (binary)         | No                                                                                                                                                       | Live ACP request/response        |
| `form`       | Agent writes `needs-input.json` mid-step, OR a graph `form` (intake) node is reached (`runFormCollect` writes it) | Yes (`form_schema`) | No                                                                                                                                                       | Artifact + ACP message OR resume |
| `human`      | Graph `human_review` node finish                                                                                  | Yes (`form_schema`) | Declared decisions drive the bounded rework loop                                                                                                   | Artifact only                    |

The decision tree:

```mermaid
flowchart TD
    Node{Graph node lifecycle?} -- runner-bearing --> AgentRun[agent runs]
    Node -- form --> FormNode[form intake node<br/>runFormCollect]
    Node -- human_review finish --> HumanStep[human review]
    AgentRun --> Ask{Agent needs input?}
    Ask -- binary tool/file permission --> Perm[kind=permission<br/>via session/request_permission]
    Ask -- structured data --> Form[kind=form<br/>write needs-input.json]
    FormNode --> Form
    HumanStep --> Review[kind=human<br/>store declared decisions and transitions]
```

## State machine — HITL request

This diagram shows live permission and file-based gates.
[Agent questions](#assigned-task-agent-questions-implemented) also track
activation, supersession and continuation outcome independently of the answer.

```mermaid
stateDiagram-v2
    [*] --> Open: agent emits request<br/>or writes needs-input.json
    Open --> Open: web activity bumps<br/>keepalive_until
    Open --> Open: host cap or sweeper checkpoints<br/>the session (run -> NeedsInputIdle)
    Open --> Responded: operator submits<br/>atomicWriteJson input-{step}.json
    Open --> Expired: 24h elapsed<br/>(run -> Abandoned)
    Responded --> [*]
    Expired --> [*]
```

The states are exactly `Open`, `Responded`, `Expired` — there is no
`Checkpointed` state, because **no host action closes a HITL request**
(Implemented — ADR-180). Parking a session is a property of the run and of the
ACP session, not of the request: a checkpointed session leaves the request
`Open` and answerable, and the answer resumes the session instead of failing it.

## Process flows

### Live path — permission request (Implemented)

```mermaid
sequenceDiagram
    participant A as Adapter
    participant SV as Supervisor
    participant R as Runner
    participant W as Web route
    participant DB as Postgres
    actor U as Operator

    A-->>SV: ACP requestPermission
    SV-->>R: SSE session.permission_request
    R->>DB: INSERT hitl_requests {kind=permission, schema.options}
    R->>DB: INSERT assignments {actionKind=permission}
    R->>DB: UPDATE runs SET status=NeedsInput
    W-->>U: UI renders approve/deny prompt
    U->>W: POST /api/runs/{runId}/hitl/{hitlRequestId}/respond {optionId}
    W->>DB: Phase 1: claim row, store response {optionId}
    W->>DB: Claim linked assignment for actor
    W->>SV: Phase 2: POST /sessions/{sessionId}/input {action=select, optionId}
    SV->>A: ACP response {outcome=selected, optionId}
    W->>DB: Phase 3: set responded_at
    W->>DB: Complete assignment after delivery
    A-->>SV: continues and emits session.update
    SV-->>R: session.update
    R->>DB: transition NeedsInput -> Running
```

### Structured form response (Implemented, checkpoint resume Designed)

```mermaid
sequenceDiagram
    participant R as Runner
    participant W as Web route
    participant FS as Filesystem
    participant DB as Postgres
    actor U as Operator

    Note over R: Earlier — form/human HITL row was created<br/>and run moved to NeedsInput.
    U->>W: Submit form response on run page
    U->>W: POST /api/runs/{runId}/hitl/{hitlRequestId}/respond {response}
    W->>DB: Phase 1: claim row, store response
    W->>FS: Phase 2: atomicWriteJson input-{stepId}.json
    W->>DB: Phase 3: set responded_at
    W-->>R: schedule runFlow
    R->>DB: claim NeedsInput -> Running
    R->>FS: read input-{stepId}.json
    Note over R: If checkpoint/resume lands, runner-owned resume<br/>uses acp_session_id instead of route-owned status flips.
```

### Graph `form` (intake) node — UI + output vars (Implemented — T4)

A graph `form` node's collection is rendered by `HitlDecisionControls`
(`web/components/board/hitl-decision-controls.tsx`): each `form_schema` field
shows its `options[]` as buttons **and** a free-text input (pick or type),
falling back to a raw-JSON textarea when the schema declares no `fields[]`. The
server re-validates the submitted object against the stored `form_schema`
(`assertHitlResponse` → 422 `NEEDS_INPUT` on a missing required field) before
persisting `input-{stepId}.json`; on resume `runFormCollect` returns that object
as the node's output vars (`node_attempts.vars`), read downstream as
`{{ steps.<id>.vars.<field> }}`. Unlike a `human` review, a `form` node carries
no decision — it finishes on `transitions.success`.

### Human-review response with declared graph rework

On a rework response the route validates the decision and target against the
server-stored allow-list, persists the response, marks downstream evidence
stale, and atomically moves `currentStepId` to the declared target. The loop is
bounded by the graph node's `rework.maxLoops`.

```mermaid
sequenceDiagram
    actor U as Operator
    participant W as Web route
    participant R as Runner
    participant FS as Filesystem
    participant DB as Postgres

    Note over W: Flow reached a human_review finish
    U->>W: Rework with decision, target, policy, and comments
    W->>DB: Validate allow-list, claim row, store response
    W->>FS: Phase 2: atomicWriteJson input-{nodeId}.json
    W->>DB: Phase 3: set responded_at
    W-->>R: schedule runFlow
    R->>DB: claim NeedsInput -> Running
    R->>R: read stored decision and rework contract
    R->>DB: mark downstream attempts/gates stale
    R->>DB: CAS currentStepId to declared target
    R->>R: open a fresh target node attempt
    Note over R: commentsVar is injected into the target context.
    Note over R: Exceeding rework.maxLoops fails closed.
```

### `ai_rebase_merge` HITL surfacing (Implemented, ADR-141)

Delivery-policy promotion does not create a parallel HITL lane. When
`strategy="ai_rebase_merge"` hits a rebase conflict, the promote service records the
failed command, conflicted paths, and promotion attempt id, then opens the same
`merge_conflict` assignment shape used by the current merge-conflict UX. The
current implementation reuses the shared rebase-merge side-effect lane and the
standard assignment/inbox contract; a future autonomous resolver may add normal
permission/form/human HITL rows if it needs a richer interaction model.

The UI acceptance for this designed slice is:

- Run detail promote panel: shows the conflict/degraded state, failing command, paths,
  and the current assignment link; empty state remains the existing no-open-HITL state.
- Board card / inbox: shows the standard needs-you affordance for any resolver request,
  with EN/RU labels for conflict, permission, and form states.
- Error states: unresolved conflict, permission denial, aborted resolver, and restore
  failure surface as typed promotion statuses, never by message-string matching.
- E2E owner: `web/e2e/multi-run-cost-policy.spec.ts` covers the delivery-policy
  surfaces; promote service tests pin `ai_rebase_merge` conflict-to-assignment
  behavior.

Logging requirements: INFO on resolver start/finish with `runId`, `promotionAttemptId`,
and assignment id; WARN on unresolved conflict, denied permission, abort, or restore
failure with bounded command/path context; no prompts, env values, or raw cost payloads in
logs.

### Declared review decisions

A graph `human_review` node declares **decisions**: the manifest declares
`finish.human.decisions` (e.g.
`approve`, `rework`) and a `transitions` map, and the runner stores the allowed
sets (`allowedDecisions`, `transitions`, `reworkTargets`, `workspacePolicies`)
in `hitl_requests.schema` at creation. The reviewer's `decision` /
`comments` / `workspacePolicy` ride **inside** the `response` payload; the
respond route validates them against that server-state allow-list **before** any
mutation (undeclared → 422), persists the resolved values to the
`decision`/`workspace_policy`/`rework_target` columns, and the graph runner reads
them on resume to drive the rework loop. No body field names a filesystem path
and no raw `goto_step` is accepted from the client. See
[`flow-graph.md`](flow-graph.md) and
[`../api/web.openapi.yaml`](../api/web.openapi.yaml).

**(Implemented — ADR-118) `rework.resetTargets` is server-side — no HITL wire
change.** When a `human` node declares `rework.resetTargets`, a `rework` decision
re-baselines the listed loop nodes' attempt counters server-side (inside the same
transaction as the rework). It is NOT a reviewer-selectable field and is NOT added
to `hitl_requests.schema` or the respond payload — the reviewer still chooses only
`decision`/`comments`/`workspacePolicy` from the existing allow-list. See
[`flow-graph.md`](flow-graph.md).

**(Implemented — ADR-072) review-gate loop fields + line-anchored comments.** For
a review gate the stored `hitl_requests.schema` additionally carries the
server-state fields `{ maxLoops, gateAttempt }` (`gateAttempt` = the 1-based
visit number of the current gate, initial visit = 1; `maxLoops` from the
node's `rework.maxLoops`, `null` when no rework is declared). The respond
route's validation rejects a `rework` decision with 422 (`NEEDS_INPUT`) when
`gateAttempt > maxLoops` — total allowed gate visits = `maxLoops + 1`; the
engine's `CONFIG` re-entry throw stays as the backstop. Line-anchored review
comments are drafted incrementally through the separate
`/api/runs/{runId}/review-comments` route family BEFORE the decision — never
through the respond route, whose two-phase commit, idempotency CAS, and
pristine `response`/`input-<stepId>.json` payloads are UNTOUCHED. At rework
consumption the runner composes the open comment threads into the node's
`commentsVar` payload (zero open threads ⇒ byte-identical to the raw
`comments` summary). Domain detail:
[`review-comments.md`](review-comments.md).

### `takeover` decision → manual handoff (Implemented)

The `human_review` node's `takeover` decision is **not** an artifact-write HITL
response like `approve`/`rework`. It drives a **run-state transition**
(`NeedsInput → HumanWorking`) through a dedicated route pair —
`POST /api/runs/{runId}/takeover/claim` and `.../takeover/return` — not through
the `respond` route. The live `permission` / `form` / `human` (approve/rework)
paths above are **unchanged**. Domain detail lives in
[`manual-takeover.md`](manual-takeover.md);
[ADR-030](../decisions.md#adr-030-manual-takeover-as-a-local-worktree-handoff-humanworking-status)
is the locked decision.

The decision tree at a `human_review` finish:

```mermaid
flowchart TD
    Review{human_review decision?} -- approve --> Approve[transitions.approve<br/>respond route, artifact write]
    Review -- rework --> Rework[transitions.rework<br/>respond route, artifact write]
    Review -- takeover --> Claim[POST takeover/claim<br/>state transition, NO artifact write]
    Claim --> HW[runs.status = HumanWorking<br/>worktree path + branch exposed]
    HW --> Edit[human edits worktree locally<br/>commits in place, no remote]
    Edit --> Return[POST takeover/return]
    Edit --> Release[release / abandon]
    Return --> Rerun[resume at transitions.takeover = checks<br/>staled gates rerun then fresh review]
    Release --> Back[runs.status = NeedsInput<br/>original review HITL re-opens]
```

The **return** path is a **two-phase commit** (mirrors the form/idle two-phase
contract but against the worktree, not the supervisor): a Phase-1 claim intent,
a Phase-2 git/ledger side-effect, then a Phase-3 AFTER-side marker.

```mermaid
sequenceDiagram
    actor U as Owner
    participant W as Web route
    participant DB as Postgres
    participant FS as Worktree
    participant R as Runner

    Note over W: Phase 1 - claim intent (no AFTER-side marker yet)
    U->>W: POST /api/runs/{runId}/takeover/return (empty body)
    W->>DB: SELECT ... FOR UPDATE assert status=HumanWorking AND owner=session.user
    Note over W: Phase 2 - git + ledger side-effect
    W->>FS: resolveBaseRef then git log base..branch then git diff base..branch
    W->>DB: recordTakeoverReturn returned_commits / returned_diff / base_ref on takeover attempt
    W->>DB: markDownstreamStale reentryNode + downstreamOf(reentryNode)
    Note over W: Phase 3 - AFTER-side marker
    W->>DB: markReturnedToRunning status=Running + takeover attempt ended_at
    W-->>R: queueMicrotask runFlow resume at transitions.takeover (checks)
    R->>DB: staled gates rerun over the human commits then fresh human_review
```

The `status='Running'` flip plus the takeover row's `ended_at` is the **AFTER-side
idempotency marker** — never set before the git/ledger side-effect completes. A
git-op failure in Phase 2 leaves the run `HumanWorking` with no ledger write and
no status flip (409 `CONFLICT`, retryable).

### Operator node interrupt — server-owned option matrix (ADR-161 — Implemented)

The `node_interrupt` card's options are derived on the server and delivered on
a dedicated `nodeInterrupt` field of the pending-HITL DTOs — the matrix plus the
`interruptedNodeId` it was raised at. It rides its own channel rather than
`budget_breach`'s `availableOptions` because it carries per-option
`enabled`/`disabledReason` and a ledger-derived `restartTargets` list that the
flat option list cannot express.

Every read model resolves it through ONE loader,
`loadNodeInterruptMatrices` (`lib/runs/node-interrupt.ts`), batched per run by
`resolveNodeInterruptMatrices` (`lib/queries/hitl-stage.ts`) for the inbox
surfaces:

| Read model | Surface | Resolves via |
| --- | --- | --- |
| `queries/run.ts` | run detail | `loadNodeInterruptMatrices` directly |
| `queries/hitl.ts` | per-project HITL inbox | `resolveNodeInterruptMatrices` |
| `queries/portfolio.ts` | cross-project inbox | `resolveNodeInterruptMatrices` |

Both reads (ledger + manifest) are paid only when an interrupt is actually
pending. The client renders what it is given and never re-derives availability;
a surface that did not receive a matrix degrades to the generic JSON responder
rather than guessing the option set.

Responses to `node_interrupt`, `infra_recovery` and `hook_trip` lock the owning
Run with `FOR NO KEY UPDATE` before the request, attempt or assignment. This
serializes owner changes while allowing a concurrent public claim to finish
its assignment-event foreign-key `KEY SHARE` lock. A node interrupt restart
closes and holds every active human assignment before
placement upgrades the Run lock to `FOR UPDATE`. The initial lock still conflicts
with session-create ACK projection's `FOR UPDATE`. A restart commits its selected
response,
`Reworked` attempt, cursor and successor assignment together; filesystem and
host effects remain outside this transaction. An already advanced attempt still
refuses the stale interrupt rather than creating another restart.

An operator's `resume` retry can wake the Run only when the recorded answer
is also `resume`. A different decision returns `CONFLICT`. The host-pressure
sweep rechecks open candidates under the same lock and skips any already
answered request. Its separate recovery pass re-drives only a recorded
`resume` on the latest request for the Run's current step.

| Option | Effect | Availability |
| --- | --- | --- |
| `resume` | `scheduleResume(runId)`; the runner owns `NeedsInput → Running` and the agent continues the **same** attempt via `session/resume`, keeping context. The runner flips only once the permission's `hitl_requests` row carries a `response` (stored in the respond route's Phase-1 transaction, before delivery); the update an adapter emits after a checkpoint CANCELLED the deferred never flips, so the NeedsInput-guarded checkpoint transitions cannot be raced into a stranded `Running` run | always |
| `restart_node` (**default**) | Close the parked attempt `Reworked` with `decision='operator_interrupt'`; `runGraph` appends a **fresh** attempt at the same node | always |
| `restart_from` | Same, targeting an earlier node, plus `markDownstreamStale` from the target | only when ≥1 other node has a prior attempt in this run |
| `stop` | Delegates to the existing `stopWorkbenchRun` terminal stop — no new stop semantics | always |

Three rules bind the matrix:

- **`restart_from` targets are ledger-derived, never topological.** The static
  graph has cycles, so "earlier" is not derivable from the manifest. The eligible
  set is exactly the nodes with at least one prior `node_attempts` row in THIS
  run; a target outside it is refused `PRECONDITION`. **Forward skips are out of
  scope** — skipping a node would bypass the artifacts it produces. Nodes that
  are also declared rework targets are flagged `recommended` for the UI, but that
  is presentation, not permission.
- **The correction is a prompt append, not a template variable.** The operator's
  free text is appended server-side as a fenced, labelled block — the same
  channel as the run-context pointer line — so it works on any node type, needs
  no `commentsVar` declaration, and can never throw a strict-mode
  unknown-variable `CONFIG` into the run. It is captured in
  `node_attempts.resolved_prompt` and applies to the restarted attempt only.
- **The restart mechanism is the `Reworked` close.** Because the closing row is
  `Reworked` rather than `NeedsInput`, `resumingThisNode` is false, so
  `reusesCurrentAttempt` is false and `runGraph` appends a fresh attempt. The
  workspace policy is applied against the target's `checkpoint_ref` **before**
  the ledger transaction (the ADR-079 rework ordering); a missing `checkpoint_ref`
  degrades to `keep` with a WARN and is never guessed.

Attempts closed with `decision='operator_interrupt'` are excluded from the flow's
`rework.maxLoops` budget and from both Observatory correction counters, and are
bounded per run by `MAISTER_MAX_OPERATOR_RESTARTS` (default `10`, `CONFLICT` on
breach). See [`run-continuation.md`](run-continuation.md) and
[`flow-graph.md`](flow-graph.md).

### Gate-chat at HITL pauses + workspace-neutrality (Implemented)

**(Implemented, [ADR-078](../decisions.md#adr-078-gate-chat-at-hitl-pauses-with-three-layer-workspace-neutrality).)**
At a `human`/`form` pause a reviewer can ask the parked agent an answer-only
question through **gate-chat**, persisted to `gate_chat_messages`. Chat NEVER
resolves the HITL and NEVER flips the run to `Running`.

**Availability (DD2)** — chat is enabled iff `runs.status ∈ {NeedsInput,
NeedsInputIdle}` AND the open HITL `kind ∈ {human, form}` AND the run's active
`run_sessions.acp_session_id ≠ null`. Excluded by construction: `permission`-kind (the
session is mid-prompt-turn — the in-flight `conn.prompt()` promise owns the
session), `HumanWorking` (manual takeover owns the worktree, no live agent
session), and the no-session case (explanatory empty state).

```mermaid
flowchart TD
    Q(["reviewer asks a question at a human/form pause"]) --> Avail{"available? status in NeedsInput or NeedsInputIdle AND kind in human or form AND acp_session_id not null"}
    Avail -- no --> Empty["disabled empty-state (permission-kind, HumanWorking, or no session)"]
    Avail -- "yes, NeedsInput (live)" --> Live["prompt the live session; reply streams over SSE; status stays NeedsInput"]
    Avail -- "yes, NeedsInputIdle" --> Idle["chat-resume: markResumed claim (Idle to NeedsInput) THEN respawn + session/resume + bump keepalive + prompt (approx 0.28 USD, surfaced first); lost claim = CONFLICT, failed spawn rolls the claim back"]
    Live --> Persist["persist gate_chat_messages (user then agent); HITL row untouched; never to Running"]
    Idle --> Persist
    Persist --> Reidle["sweeper re-idles; HITL still open"]
```

**Live vs idle (DD3).** `NeedsInput` (turn complete) → prompt the live session; the
reply streams over the SSE bridge as a `session.chat_turn` event; status stays
`NeedsInput`. `NeedsInputIdle` → **chat-resume**: `markResumed` claim
(Idle→NeedsInput) BEFORE the respawn with ACP `session/resume` on the active
`run_sessions.acp_session_id`, then keepalive bump + prompt, then the sweeper re-idles —
the same claim-before-spawn order as `resumeRun`, so a concurrent `/respond`
resume or second chat turn loses the CAS with `CONFLICT` and never spawns a
duplicate session; a failed spawn rolls the claim back to `NeedsInputIdle`.
Chat-resume MUST NOT call the resumed-session driver and
MUST NOT touch the `hitl_requests` row. **Allow-list invariant (tested):** chat may
drive `Idle→NeedsInput`; it NEVER drives `→Running` and NEVER writes
`hitl_requests.responded_at`. The chat prompt is tagged with the server-derived
marker `stepId = "gate-chat-<hitlRequestId>"` (dash, not colon — the supervisor
`SAFE_PATH_SEGMENT` rejects a colon and the marker names the per-step log file).
Chat input is NEVER Mustache-evaluated.

**Workspace-neutrality (DD11) — three layers; L3 is the only hard guarantee**
(consistent with the ADR-041 instructed-only model and the ADR-074 detect-after
sensor):

- **L1 Instruct.** Every chat prompt is prefixed server-side with a "read-only Q&A,
  do not modify the workspace" preamble (not user text).
- **L2 Permission auto-deny (best-effort).** A `readOnlyTurn` flag on the prompt +
  session record makes the supervisor `requestPermission` callback auto-reject
  unambiguous mutating `toolCall.kind` (`edit | write/create | delete | move`)
  BEFORE any SSE emit or pending-permission registration — so no
  `session.permission_request` fires and no `hitl_requests` row is created.
  `read`/`fetch` pass; `execute` (bash) passes and relies on L3. L2 is a **no-op**
  under `--dangerously-skip-permissions` / `permissionMode:allow` — hence L3.
- **L3 Mutation sensor (hard guarantee).** ONE known-good baseline is captured at
  the FIRST chat turn (`refs/maister/chat-checkpoints/<runId>/<hitlRequestId>`,
  bounded at 1, via the ADR-079 machinery) and EVERY subsequent turn is verified
  against it (`statusPorcelain` + `git diff`). On a delta the workspace is restored
  to the baseline (overlay + targeted deletion of only the rogue untracked paths
  absent from the baseline tree — never a blanket `git clean`, never touching
  `.maister/`), `gate_chat_messages.mutation_reverted` is set `true`, an
  Observatory-ready audit signal is emitted, and a UI notice rides the turn. L3 runs
  **unconditionally** and **fail-closed** (a sensor that cannot sense must not pass);
  it covers permissive runners where L2 is a no-op. The ref is GC'd when the HITL
  resolves; a mid-pause dirty-resolution (ADR-082) deletes it so the next turn
  re-anchors (no false un-discard).

**Feature-3 interplay.** When a later rework resumes the SAME session
([ADR-081](../decisions.md#adr-081-rework-session-policy-with-resume-by-default)
`session_policy: resume`), the rework prompt MUST explicitly lift the chat-time
read-only restriction, else the agent may refuse legitimate edits. Rework compose
([ADR-072](../decisions.md#adr-072-pr-grade-review-comments--review_comments-table-snapshot-anchoring-runner-side-rework-compose-open-gate-guard))
folds the chat history into `commentsVar`.

### Review-diff completeness — dirty-state protocol + scope switcher (Implemented)

**(Implemented, [ADR-082](../decisions.md#adr-082-review-diff-completeness-with-dirty-state-protocol-and-scope-switcher).)**
When a review gate opens, the runner computes `dirtySummary` via `statusPorcelain`
(incl. untracked) — **no auto-commit**. A dirty worktree does NOT block the gate;
the summary rides on the gate/HITL payload so the reviewer sees uncommitted work
instead of silently missing it.

```mermaid
flowchart TD
    Open(["review gate opens"]) --> St["statusPorcelain incl untracked produces dirtySummary"]
    St --> Clean{"dirty?"}
    Clean -- no --> Review["review proceeds; 4-mode diff scope switcher"]
    Clean -- yes --> Badge["gate payload carries dirtySummary (gate NOT blocked)"]
    Badge --> Choice{"reviewer dirty-resolution"}
    Choice -- commit --> Cm["snapshotDirtyWorktree (wip after node id); tip moves, scopes recompute"]
    Choice -- discard --> Ds["git restore --staged --worktree . then git clean -fd; maister assert; re-materialize"]
    Choice -- proceed --> Pr["review committed state; dirty badge stays"]
    Cm --> Del["delete gate-chat checkpoint ref (L3 re-anchors)"]
    Ds --> Del
    Pr --> Del
    Del --> Review
```

The reviewer's choice is recorded write-once on `hitl_requests.dirty_resolution`
(X-2PC: the intent is claimed via a guarded CAS before the git side-effect, so a
concurrent second resolution gets `CONFLICT` without running git; a git failure
rolls the claim back, returns 409, and leaves the gate open, unrecorded). **Discard is hard-guarded**:
`git clean -fd` (never `-fdx`), scoped `-C <worktree>`, with a `.maister/`
containment assertion, and re-runs launch materialization afterward
([ADR-079](../decisions.md#adr-079-node-workspacepolicy-execution-and-checkpoint-capture))
— `.maister/` is never touched. Every executed choice deletes the gate-chat
checkpoint ref (`refs/maister/chat-checkpoints/<runId>/<hitlRequestId>`) so the
ADR-078 L3 sensor re-anchors and never "reverts" an explicit Discard.

**4-mode diff scope switcher** — `scope` on `GET /api/runs/{runId}/diff`, all
sharing the
[ADR-066](../decisions.md#adr-066-editor-and-diff-rendering-stack-shiki-git-diff-view-codemirror)
`prepareDiff` pipeline + byte-cap guard:

| scope               | base → head                                     | base source                                                          |
| ------------------- | ----------------------------------------------- | -------------------------------------------------------------------- |
| `run` (default)     | `workspace.baseCommit..branch`                  | current behavior                                                     |
| `since-last-review` | `<prev-review-visit-sha>..branch`               | `hitl_requests.review_tip_sha` (stamped per review visit)            |
| `last-node`         | `<pre-attempt-checkpoint-sha>..branch`          | ADR-079 checkpoint ref of the latest completed agent node            |
| `uncommitted`       | `HEAD` vs working tree + untracked as additions | temp `GIT_INDEX_FILE` intent-to-add; the real index is never mutated |

A scope whose base ref is missing (pre-feature run, first review visit) is
hidden/disabled with a reason, never an error. Consumer-project review gates list
launch-materialized capability bundles in `dirtySummary` — known v1 noise
(ADR-079); the dogfood project is unaffected (its skills/agents are repo-local).

### Cross-project Inbox block and numeric badge (Implemented — ADR-057)

The portfolio home (`app/(app)/page.tsx`) renders a full cross-project
Inbox block listing every pending `HitlItem` across all projects visible
to the actor. The block absorbs the per-project `NeedsYouStrip`; the
compact numeric "Needs you (N)" badge on each `ProjectCard` and on the
portfolio header survives. The inline response component renders directly
inside the block so the operator can respond without navigating to the
run page. Access is RBAC-scoped: members see only their own projects;
admins see all.

**(WI-1 — Implemented)** A dedicated cross-project `/inbox` page is the primary
working surface: it reuses the same `getCrossProjectHitlInbox` query and renders
the project-grouped `HitlInboxList` of unified `HitlCard`s (respond controls
reuse `components/board/run-hitl-response.tsx`) above the social inbox, while the
portfolio home collapses both blocks into one compact "Needs you (N)" summary
card that links to `/inbox`. The card's three disclosure tiers and lazy
`inbox-context` load are detailed in the _Inbox card redesign_ section below. The
numeric badge follows the canonical `needsYou` formula owned by
[`social-board.md`](social-board.md).

```mermaid
sequenceDiagram
    participant H as portfolio home (RSC)
    participant Q as getCrossProjectHitlInbox
    participant DB as Postgres
    actor U as Operator
    participant W as Web route

    H->>Q: getCrossProjectHitlInbox(userId, globalRole)
    Q->>DB: SELECT hitl_requests JOIN assignments JOIN runs JOIN projects<br/>WHERE respondedAt IS NULL AND status IN (NeedsInput, NeedsInputIdle)<br/>AND (admin OR projectId IN member_projects)<br/>ORDER BY criticality DESC, created_at ASC
    DB-->>Q: HitlItem[] with schema, criticality, assignment state
    Q-->>H: HitlItem[]
    H->>H: render HitlInboxList of HitlCard (lazy inbox-context on expand)
    H->>H: render Needs-you badge = count(HitlItem[])
    U->>W: POST /api/runs/{runId}/hitl/{hitlRequestId}/respond (inline)
    W-->>H: onRespond callback triggers revalidation
```

### Inbox card redesign — 3-tier disclosure + lazy context (Implemented)

The cross-project `/inbox` and the per-project board render one unified
`HitlCard` with three disclosure tiers: **collapsed** (scan), **expanded**
(decide), and the **run page** (deep dive). The list query stays cheap; the
expensive context loads lazily only when a card is expanded.

- **Eager (the list query).** `getHitlInbox` (board) and
  `getCrossProjectHitlInbox` (portfolio) each add `tasks.title` and a
  `stage {label, type}` to every `HitlItem`. `label` is the originating
  `hitl_requests.step_id`; `type` is the node kind resolved from the run's
  compiled flow graph. To avoid an N+1 the resolver loads each distinct flow
  revision's manifest ONCE (`resolveManifest` + `compileManifest`) and maps every
  item's `step_id → nodeType`. An unresolved `step_id` logs a WARN and degrades to the
  raw label — the inbox always renders.
- **Lazy (`GET /api/runs/{runId}/inbox-context`).** On expand the browser fetches
  a read-only, project-scoped (`readBoard`) DTO
  `{ lastAgentMessage, gates[], diff, progress }`: `gates` + `progress` from
  `getRunNodeStatuses` (the current node attempt's gates + a done/total count);
  `lastAgentMessage` from the manager-owned `run_messages` projection of
  canonical execution events; `diff` from `prepareDiffSummary` over the run's raw
  git diff. Any field that cannot be read degrades to `null` (the card stays
  answerable); the route never 500s for a missing peek.

```mermaid
sequenceDiagram
    actor U as Operator
    participant C as HitlCard browser
    participant R as inbox-context route
    participant DB as Postgres
    participant FS as Repository/worktree filesystem

    U->>C: expand a card
    C->>R: GET inbox-context (readBoard on run.projectId)
    R->>DB: statuses + projected last agent message
    R->>R: prepareDiffSummary(raw git diff) -> files + and -
    R-->>C: lastAgentMessage, gates, diff, progress (partial-null on miss)
    C-->>U: expanded decision context
```

### HITL-over-MCP — hitl_list, hitl_inbox, and hitl_respond

Status: `hitl_list` / `hitl_respond` for permission/form HITL are Implemented
(ADR-055). `hitl_inbox` and global personal-token human response are Implemented
by migration `0076_user_access_tokens.sql`.

External token-scoped agents query and answer pending HITL via MCP tools
(`hitl_list`, `hitl_inbox`, `hitl_respond`) backed by external REST
routes. These routes enforce scope (D8) and actor-kind (D7) gates and
emit audit rows via `handleExt`. A token/agent actor may answer
`permission` and `form` HITL only; `human`-kind requests require a human
actor. Cross-project isolation is enforced by existence-hiding: a
`runId` that belongs to a different project returns 404, not 403.

Global personal tokens extend this model. `hitl_inbox` lists pending HITL across
the token owner's currently visible projects through `GET /api/v1/ext/hitl`.
Human, infra-recovery, and budget-breach HITL responses are accepted only from a
global personal user token whose owner is live, can `answerHitl` on the run
project, and holds the exact `hitl:respond:human` scope. The `*` wildcard does
not satisfy that human-response scope.

For an assigned primary agent question, both `hitl_inbox` and `hitl_list`
show the global personal reader `assignedQuestionVersion: 1` and
`requestedDisposition`. Send `chosenDisposition` next to `response` in
`hitl_respond` according to the stored request.

| Requested disposition | Personal-token response |
| --- | --- |
| `human_choice` | Choose `resume` or `record_only` explicitly. |
| `resume` | Omit the field to resume, or choose `record_only` to stay parked. |
| `record_only` | Omit the field or send `record_only`. |
| `new_attempt` | Send `record_only` to stay parked. Choosing a new attempt and confirming its launch require the browser. |

The answer receipt reports `state: recorded` (200) or `state: resume-queued`
(202) on first acceptance. A queued resume can still fail checkpoint
verification. See [assigned continuation recovery](direct-agent-continuation.md#edge-cases).

The assistant pulse's `needsYou` block is a separate, project-scoped read model
built from these same HITL and clarification rows. It is documented in
[assistant-activity.md](assistant-activity.md) and is NOT an alias of the
global personal-token inbox route `GET /api/v1/ext/hitl`.

```mermaid
sequenceDiagram
    participant MC as MCP client (agent)
    participant MT as hitl_list / hitl_respond tools
    participant ER as ext route (handleExt)
    participant DB as Postgres
    participant SV as hitl service (respondToHitl)
    actor AU as audit log

    MC->>MT: hitl_list {runId}
    MT->>ER: GET /api/v1/ext/runs/{runId}/hitl (bearer token)
    ER->>DB: verify token, resolve projectId
    ER->>DB: run.projectId != token.projectId -> 404 (existence-hide)
    ER->>DB: scopeLabel=hitl:read not in actor.scopes and not * -> 403 (D8)
    ER->>DB: SELECT hitl_requests WHERE runId AND respondedAt IS NULL
    ER->>AU: recordTokenAudit action=hitl_list
    ER-->>MT: 200 HitlItem[]
    MT-->>MC: pending HITL items

    MC->>MT: hitl_respond {runId, hitlRequestId, optionId/response, confidence}
    MT->>ER: POST /api/v1/ext/runs/{runId}/hitl/{hitlRequestId}/respond
    ER->>DB: verify token, existence-hide check
    ER->>DB: scopeLabel=hitl:respond not in actor.scopes and not * -> 403 (D8)
    ER->>DB: hitlRow.kind = human AND actor.kind != user -> 403 (D7)
    ER->>SV: respondToHitl({kind:api_token, tokenId, projectId, label}, input)
    SV->>DB: Phase 1: claim row, write response + human_confidence
    SV->>SV: Phase 2: deliverPermission OR atomicWriteJson
    SV->>DB: Phase 3: set responded_at
    ER->>AU: recordTokenAudit action=hitl_respond
    ER-->>MT: 200 / 202 / 409 / 422
    MT-->>MC: result
```

```mermaid
sequenceDiagram
    participant MC as MCP client (personal agent)
    participant MT as hitl_inbox tool
    participant ER as ext route
    participant DB as Postgres
    participant AU as audit log

    MC->>MT: hitl_inbox {}
    MT->>ER: GET /api/v1/ext/hitl (Bearer personal token)
    ER->>DB: verify token, load owner user
    ER->>DB: derive visible project ids from owner role/membership
    ER->>DB: SELECT pending hitl_requests across visible projects
    ER->>AU: token_audit_log scope=hitl:inbox:read project_id=null
    ER-->>MT: 200 cross-project HitlItem[]
    MT-->>MC: pending HITL items
```

## Keep-alive activity tracking

The flow below describes the implemented checkpoint/resume path:
activity pings extend `runs.keepalive_until`, the sweeper checkpoints
idle `NeedsInput` runs, and a later HITL response resumes the ACP session
via the `session/resume` call on `acp_session_id` (not a CLI flag).

**The web owns the deadline** (Implemented — ADR-180). `MAISTER_KEEPALIVE_MINUTES`
is a web variable; the supervisor does not read it and holds no per-permission
copy of the window. The host keeps one absolute backstop,
`MAISTER_PERMISSION_MAX_HOURS` (default 24), and when it fires the host performs
the **same graceful checkpoint** the sweeper's route performs — the open
deferreds are cancelled (journalled for replay), the child gets `SIGTERM`, and
`acp_session_id` stays resumable. A host give-up is never a reject and never a
`SIGKILL`.

While a run is in `NeedsInput`, the run-detail page is responsible for
keeping the worker alive:

```mermaid
flowchart TD
    Open["Open run page"] --> Send["POST /api/runs/[id]/activity"]
    Send --> DB["UPDATE keepalive_until =<br/>now + MAISTER_KEEPALIVE_MINUTES"]
    Focus["Window focus"] --> Send
    Type["Form field change"] --> Send
    Idle["Idle past the window<br/>OR tab closed"] --> Tick["system_sweep tick:<br/>now > keepalive_until"]
    Tick --> Checkpoint["supervisor checkpoint<br/>run -> NeedsInputIdle"]
    Cap["Host cap elapsed<br/>(MAISTER_PERMISSION_MAX_HOURS)"] --> Checkpoint
    Checkpoint --> Park["sweeper checkpointed arm:<br/>NeedsInput -> NeedsInputIdle<br/>regardless of keepalive_until"]
```

The checkpointed arm is what bounds a parked run whose operator keeps a tab
open: activity pings would otherwise hold `keepalive_until` in the future
forever, so a session the host already parked would never reach
`NeedsInputIdle` and the 24 h `Abandoned` rule could never reach it either.

Each worker scans up to 50 eligible Runs per tick, starting after the
previous page’s last Run ID and wrapping at the end. A missing checkout
retains its assignment and stays eligible on the next pass through the
list. Restarting a worker resets its scan position. The Run and checkpoint
records in PostgreSQL determine which obligations remain open.

Five paths now write `NeedsInput → NeedsInputIdle` — the sweeper's keep-alive
arm, its checkpointed arm, the flow driver's `markCheckpointedFromExit`, the
scratch event consumer's `parkPendingPermission` (also through
`markCheckpointedFromExit`), and the race-window answer — and they are safe
because all five go through `idleFromNeedsInput`'s CAS (Implemented — ADR-180).

## Form schema versioning

Every form payload includes a required `schemaVersion: integer`.
`validateFormSchemaVersion(payload, expected)` throws
`MaisterError("CONFIG")` on mismatch with both versions named.

```yaml
schemaVersion: 1
fields:
  - name: comment
    label: Reviewer comment
    type: string
    required: true
  - name: severity
    type: enum
    options: [low, medium, high]
  - name: confirm
    type: boolean
    default: false
```

### Ordinary Flow attempt questions (Implemented, ADR-220)

```mermaid
stateDiagram-v2
  [*] --> CheckpointPending
  CheckpointPending --> Open: exact attempt parked
  CheckpointPending --> Failed: checkpoint definitively rejected
  Open --> AnswerAccepted: current recipient claims answer
  AnswerAccepted --> Delivered: owned resume receipt
  AnswerAccepted --> AnswerAccepted: reconcile uncertain command
  CheckpointPending --> Closed: terminal Run or replaced attempt
  Open --> Closed: terminal Run or replaced attempt
  AnswerAccepted --> Closed: terminal Run or replaced attempt
  Delivered --> [*]
  Failed --> [*]
  Closed --> [*]
```

The node’s credential identifies its project, Run, attempt, assignment and prompt ordinal. The server captures the accepted prompt command and incarnation and commits the original checkpoint command before contacting its supervisor. Successful checkpoint evidence and the closed incarnation open one human assignment and revoke the issuing credential. Run detail and Inbox read the same question. The Run keeps its slot while siblings can work. A rejected checkpoint leaves the original prompt owner eligible to apply its real result. Replacing the attempt closes any unactivated question without creating human work.

The response transaction locks the Run, attempt and question in order and verifies the human’s current project membership. It claims one answer and queues its original visit. An identical submission from the same responder replays. The scheduler reacquires capacity, verifies the prior host and approved checkpoint and restores the same ACP handle. The canonical command ledger commits successor acceptance before the answer delivery projection runs. The projector and the recovery sweep match the immutable Run, attempt, ordinal, assignment and original ACP handle. A failed delivery projection logs a warning and can repair itself even after the attempt advances. The node’s normal result advances the graph.

Ordinary stop, terminal watchdog and budget paths, permission rejection,
HITL abort and child-cascade settlement close outstanding undelivered
questions in their settlement transaction. A bounded sweep handles terminal
rows left by other or older writers. It isolates and defers failed Runs
so they cannot starve later rows. Terminal Run and attempt state removes
response authority immediately. The close stamps `superseded_at`, preserves
any captured response and system-closes Inbox work. When a successor prompt
already proves delivery, its projection can finish after settlement. A
revoked responder or retired original host clears an impossible promotion
head so another eligible visit can proceed. The ordinary idle deadline
applies with no eligible answer. Recovery refreshes pinned host readiness
outside the transaction and retries temporary unavailability within the idle
window.

The canonical Run stream records separate accepted and delivered transitions
with stable event IDs. Reconnect replays both and refreshes the authorized read
model. Recovery selects the oldest still-authorized answer for another parked
visit when the queued answer loses current authority.
An accepted question awaiting delivery remains visible as `answer_stored`
in the Run and Inbox read models. It leaves the outstanding-decision list
and its “Needs you” count.

### Request types and gate contracts

- The three core kinds map to wire per the three-kinds table. Agent
  questions and child decisions use their own contracts. The four
  engine- or operator-opened kinds (`infra_recovery`, `budget_breach` — ADR-101;
  `hook_trip` — ADR-108; `node_interrupt` — ADR-161) park
  `NeedsInput` with the worktree kept and are Human-actor-only (a token actor
  NEVER answers them).
- **(ADR-161 — Implemented)** A `node_interrupt` request MUST idle to
  `NeedsInputIdle` and be abandoned at 24 h exactly like `hook_trip`, MUST NEVER
  be classified `Crashed` by the recovery sweep, and its `availableOptions` MUST
  be derived server-side — the client NEVER re-derives which options are
  available, and `restart_from` targets come from the ledger, never the graph.
- Every HITL request is persisted as a `hitl_requests` row before the
  run transitions to `NeedsInput`; UI never derives HITL state from
  supervisor in-memory state.
- Every new permission/form/human wait creates an open assignment (ADR-040); legacy
  HITL rows without assignments remain readable as compatibility data, but new
  inbox ownership/counts prefer assignments.
- **(Implemented, ADR-082)** A dirty worktree at a review gate NEVER blocks the
  gate; `dirtySummary` (from `statusPorcelain`, incl. untracked) rides on the gate
  payload and the reviewer's `commit | discard | proceed` choice is recorded on
  `hitl_requests.dirty_resolution` + audit in one transaction.
- **(Implemented, ADR-082)** Discard runs `git clean -fd` (never `-fdx`) scoped
  `-C <worktree>` with a `.maister/`-containment assert and re-materialization; it
  MUST NOT touch `.maister/`. Every executed dirty-resolution deletes the gate-chat
  checkpoint ref so the ADR-078 L3 sensor re-anchors.
- **(Implemented, ADR-082)** `GET /api/runs/{runId}/diff?scope=` accepts exactly
  `run | since-last-review | last-node | uncommitted` (allow-list); a missing-base
  scope is hidden/disabled with a reason, never an error; `uncommitted` renders via
  a temp `GIT_INDEX_FILE` and MUST NOT mutate the real index.
- **(Implemented, ADR-082)** `hitl_requests.review_tip_sha` is stamped with the
  branch tip (`headCommit`) at each review-gate visit; it is the base for the
  `since-last-review` scope.
- **(Implemented, ADR-078)** Gate-chat is available iff `runs.status ∈
{NeedsInput, NeedsInputIdle}` AND the open HITL `kind ∈ {human, form}` AND the
  run's active `run_sessions.acp_session_id ≠ null`; `permission`-kind and
  `HumanWorking` are excluded.
- **(Implemented, ADR-078)** A gate-chat turn NEVER resolves the HITL, NEVER
  writes `hitl_requests.responded_at`, and NEVER drives the run `→Running`; on
  `NeedsInputIdle` it may drive `Idle→NeedsInput` (chat-resume) and then re-idle.
- **(Implemented, ADR-078)** The L3 mutation sensor captures ONE baseline at the
  first chat turn, runs unconditionally + fail-closed on every turn, reverts any
  detected mutation to that baseline, sets `gate_chat_messages.mutation_reverted =
true`, and emits an audit signal — even under permissive runners where L2 is a
  no-op; the baseline ref is GC'd on HITL resolve and deleted by any dirty-resolution.
- **(Implemented, ADR-078)** Chat input is NEVER Mustache-evaluated; the L1
  preamble is server-side; the chat-prompt `stepId` marker uses a dash
  (`gate-chat-<hitlRequestId>`), never a colon.
- **(Implemented)** A run in `NeedsInput` extends `keepalive_until` by
  `MAISTER_KEEPALIVE_MINUTES` (default 30) on operator activity through
  `POST /api/runs/[id]/activity`.
- **(Implemented)** Idle past `keepalive_until` triggers checkpoint →
  run becomes `NeedsInputIdle` with `acp_session_id` retained. Supervisor
  `POST /sessions/:id/checkpoint` cancels pending permission deferreds
  with reason `checkpoint`, terminates the live adapter session, and lets
  the runner observe `session.exited.reason = "checkpoint"`.
- **(Implemented)** 24 h elapsed in `NeedsInputIdle` without response →
  run `Abandoned`, task → `Backlog`. This sweeper transition does not
  raise `HITL_TIMEOUT`.
### Response admission

- Every form payload includes `schemaVersion: integer`; mismatch with
  the Flow's declared version raises `CONFIG` with both versions
  named.
- Form-schema field types are exactly `string | number |
boolean | enum | array`; unknown type refused with `CONFIG` at Flow
  load.
- **(Implemented)** Operator responses go through
  `POST /api/runs/[runId]/hitl/[hitlRequestId]/respond`. Permission
  responses are routed through the supervisor's
  `POST /sessions/:id/input` (permission-only, discriminated `action:
"select" | "cancel"`). Form / `human` responses are written via
  `atomicWriteJson` (tmp + rename) to
  `.maister/<slug>/runs/<runId>/input-<stepId>.json` by the web tier
  AFTER the row-level CAS claim succeeds — concurrent double-submits
  with conflicting payloads return 409 before any artifact is
  touched, and same-payload retries are idempotent. The supervisor
  never writes input artifacts.
- `human_review` responses use the same two-phase commit + artifact-write
  contract as `form` (stored as `hitl_requests.kind = "human"`). The response
  carries a declared decision, comments, and optional workspace policy; the
  runner follows only the server-stored transition allow-list.
- **(Implemented)** A conflicting re-submit on an already-claimed
  `hitl_requests` row (different payload, `respondedAt IS NULL`) MUST
  return 409 before any artifact or supervisor side-effect runs.
  A same-payload retry on a delivered row (`respondedAt IS NOT NULL`)
  MUST be idempotent (200 + re-queue resume). The respond route MUST
  reject any `runs.status` outside `PENDING_FORM_RUN_STATUS =
{NeedsInput, NeedsInputIdle}` with 422.
- **(Implemented — ADR-125)** `budget_breach` uses the same row-lock discipline
  but with a four-option decision claim gate. Incoming payloads are canonicalized
  before comparison: legacy `{optionId:"raise", raiseTo:N}` and new
  `{optionId:"raise", response:{dimension?, newLimit:N}}` compare as the same
  raise decision, and bare `{optionId:"abandon"}` remains valid. Already
  delivered rows compare stored option+payload: same → idempotent; different →
  `CONFLICT`. Restart claims write `response.stage="claimed"` with
  `respondedAt IS NULL`; park claims write `response.stage="preserving"`
  because preservation is its first resumable phase. Same-payload retries
  re-drive the recorded stage. A fresh Run page offers **Retry delivery**
  from the stored restart request, including its original revision and
  settings token, even when no new preview or option is available.
  A definitive refusal during preparation or the final launchability
  check releases only the matching restart claim as `failed` once any
  issued checkpoint is reconciled. This includes a stale preview, loss of
  the selected host’s project grant (`host_ineligible`) and a new blocking
  task dependency. The dependency remains in force. Recovery checks the durable command ID against the Run,
  assignment, epoch and session. For an older claim without this field,
  Web consults the command ledger. A proven unissued checkpoint can
  release a stale decision. An ambiguous outcome retains the claim and
  retries the same command before accepting a different decision.
  `stage:"failed"` is pre-boundary and can be overwritten by any new option.
  `stage:"relaunch_failed"` is final because the old run is already terminal.
  Unavailable options fail with `PRECONDITION` before claim.
- **(Implemented — ADR-125)** The budget option matrix is server-owned and
  exposed on pending HITL DTOs as `availableOptions`; the UI MUST render that
  array instead of reimplementing predicates. Active non-failed claimed rows
  expose `claimStage` and are excluded from needs-you counts until completion or
  `stage:"failed"`. The progress DTO is read-only and field-degraded:
  missing diff/worktree → `diff:null`, missing cost rollup →
  `source:"no-data"` instead of fake zero, missing gate/ledger data →
  `unknown`/zero counts.
- **(Implemented)** `hitl_requests.criticality` MUST be written
  once at creation from the flow-author-declared `human` node/step
  `criticality` field (`low | medium | high | critical`) and MUST NOT
  be updated after insertion.
- **(Implemented)** `hitl_requests.human_confidence` MUST be a
  real in `[0,1]`; values outside that range MUST be rejected
  server-side with 422. `human_confidence` and `criticality` ANNOTATE
  a human decision; they MUST NOT re-gate readiness. The escalate-to-
  human decision stays the Flow's `human_review` gate, never the
  external actor's.
- **(Implemented)** A token or internal-agent actor MUST NOT
  satisfy a `hitl_requests.kind = "human"` request;
  `respondToHitl` MUST return 403 (`UNAUTHORIZED`) for any
  `actor.kind !== "user"` when `hitlRow.kind = "human"` (D7).
  Token actors are limited to answering `permission` and `form` HITL. A global
  personal token with exact `hitl:respond:human` is the Implemented exception: the
  external route converts it to `HitlActor.kind="user"` before calling
  `respondToHitl`.
- **(Implemented)** Both HITL ext routes (`GET …/hitl` scope
  `hitl:read`, `POST …/hitl/{id}/respond` scope `hitl:respond`) MUST
  enforce `handleExt({requireScope:true})`: the route's `scopeLabel`
  MUST be in `actor.scopes` or equal `"*"`; absent scope MUST return 403. A token actor MUST NOT create or skip a gate; gate placement
  stays the Flow's.
- **(Implemented)** `GET /api/v1/ext/hitl` MUST require a global personal user
  token and `hitl:inbox:read`, derive visible projects from the owner user, and
  write a `token_audit_log` row with `project_id IS NULL`.
- **(Implemented)** Human HITL through REST
  can be answered by a global personal user token with exact
  `hitl:respond:human`. Infra-recovery and budget-breach remain
  session-auth-only in ADR-125; external/MCP token actors still answer only
  `permission` and `form` unless a later ADR opens those kinds explicitly.
  For `human`, MCP/REST MUST require exact `hitl:respond:human`; `*` alone
  MUST return 403.
- **(Implemented — ADR-072)** A graph review gate's stored schema MUST carry
  server-state `{ maxLoops, gateAttempt }`; the respond route MUST reject a
  `rework` decision with 422 (`NEEDS_INPUT`) when `gateAttempt > maxLoops`
  (total gate visits = `maxLoops + 1`) BEFORE any artifact write or state
  mutation — the engine `CONFIG` throw remains the backstop only (it fires
  on a fresh-visit append, never on a resume-reuse re-entry). The
  rejection applies only when the stored schema carries both fields: a
  no-rework node stamps `maxLoops` null and legacy pre-ADR-072 rows lack
  the fields entirely, so the rule is vacuous there.
### Delivery, recovery and Inbox projections

- **(Implemented)** `hitl_requests.response` and `.responded_at`
  use two-phase commit semantics:
  - **(P0-4 — Implemented) Operator read state.** A pending row has
    `answerState = "open"` when `response IS NULL`, or `"answer_stored"` when
    `response IS NOT NULL AND responded_at IS NULL`. Derivation uses SQL null,
    not JSON truthiness. A delivered row leaves pending lists. The board,
    project/global inbox, run page and scratch detail expose a sanitized
    `storedResponse` public POST envelope alongside this state; the external
    run-scoped read does likewise, while external discovery exposes only
    `answerState`. `_`-prefixed keys are private at every depth. A stored
    legacy value that cannot be losslessly replayed remains read-only with
    `storedResponse: null`. Counts retain `responded_at IS NULL`, including
    stored permission answers during a live resume.
  - **Phase 1 (atomic claim).** `response` is stored under a row-level
    `SELECT ... FOR UPDATE` only if the row is unclaimed, or claimed
    with the same payload (idempotent retry). Different payload on
    retry → 409.
  - **Phase 2 (durable side-effect).** For permission, the supervisor
    deferred is resolved; for form/human, `input-<stepId>.json` is
    written from the STORED response.
  - **Phase 3 (delivered marker).** The respond route sets `responded_at`
    ONLY after the side-effect succeeds. The route does NOT flip `runs.status`
    back to `Running` — the runner owns that transition on resume so
    its `isResume` gate can match. `responded_at` alone means "no longer
    pending", not "delivered": a writer that closes an answered `permission`
    row without delivering it also writes `response._closed` (see
    [answers closed without delivery](#answers-closed-without-delivery-implemented)).
  - Retry classification: a supervisor 410 is dispatched on the host's
    `details.reason` and the permission's incarnation state, in ONE
    transaction that locks the run row first, then the HITL row, and **never
    writes `Failed` or `Crashed`** (Implemented — ADR-177 2026-09-26
    amendment). `session_checkpointed` (ADR-180) is the non-terminal
    race-window arm: an answer landing after the session was checkpointed but
    while the registry entry survives its 30 s terminal grace keeps the stored
    response and a NULL `responded_at`, parks the run through the shared
    `markCheckpointed` CAS, resumes on the existing idle branch of its run
    KIND (an agent run takes the agent idle claim, a scratch run the scratch
    idle claim, never the flow resume), and answers 202
    `{state:"resume-in-progress"}`. The host itself waits for the child's exit
    before answering an input that lands between the deferred cancel and the
    exit, so that window takes the same arm. `session_ended`, a reason-less
    410 from an older host (unproven is never terminal), or
    `permission_not_pending` while the permission's incarnation (the flow
    prompt's own, else the newest of the row's host session) is `crashed |
    exited | lost | deleted` keeps the stored answer (`responded_at` NULL),
    writes no run state and no event, and answers 409 `CONFLICT {reason:
    "session_ended"}`: the crash boundary that settles the run closes the row.
    `permission_not_pending` otherwise (a live or unknown incarnation: answered,
    cancelled or never raised) closes the HITL row (`responded_at = now()`,
    `_closed.reason = "permission_not_pending"`) and its response assignment in
    the same transaction and answers 410 `HITL_TIMEOUT {reason:
    "permission_not_pending"}` — except a same-payload retry, which answers 202
    `{state:"resume-in-progress"}` and closes nothing (the refusal may be the
    stale deferred a background resume already re-issued);
    supervisor 503 / network → `EXECUTOR_UNAVAILABLE`
    retryable (row stays claimed, `responded_at` NULL); artifact
    write I/O failure → 503 retryable. The operator-facing response says the
    answer is saved but delivery is pending and asks for an identical retry;
    agent runs may also resume automatically. It does not identify which host
    failure occurred.
  - Same-payload retry on an already-delivered row re-queues
    `runFlow` so a process crash between Phase 3 commit and the
    original microtask cannot strand the run in `NeedsInput`; its scratch
    self-heal (`markScratchPermissionDelivered`) moves the dialog `NeedsInput →
    Running` only while the dialog is still `NeedsInput` and no other
    permission row of the same host session is open (an earlier session's row
    holds no live request), so a stale retry never restarts a finished turn or
    unblocks the next request (2026-09-27 / 2026-09-28 review fixes).
- **(Designed)** HITL request lost during supervisor shutdown is
  recoverable via the standard `acp_session_id` resume on next launch —
  no separate reconciliation needed. Depends on checkpoint/resume
  landing the `session/resume` re-spawn path.
- **(Implemented — checkpoint/resume Codex review fix #1)** When the supervisor
  cancels a pending permission as part of a checkpoint flow (sweeper or
  `POST /sessions/:id/checkpoint`), the adapter resolves the deferred
  with `{outcome: "cancelled"}` and returns `stopReason: "end_turn"`
  from `prompt()` — the cancelled permission is journaled for replay
  on the next `session/resume`. The web runner-agent MUST observe
  `session.exited.reason="checkpoint"` on the SSE stream and suppress
  step success: it calls `markCheckpointedFromExit(runId)`
  (`NeedsInput → NeedsInputIdle`, same SQL as the sweeper's
  `markCheckpointed` with a distinct trigger marker in logs) and
  returns `errorCode: "STEP_CHECKPOINTED"` from the step. `runFlow`
  treats `STEP_CHECKPOINTED` as a pause (not a failure): mark the
  step_run NeedsInput, skip terminal write, `promoteNextPending` (slot
  is free, `NeedsInputIdle` does not count). Without this contract a
  checkpoint mid-permission would race the sweeper's idle transition
  and the step could be marked succeeded with an un-replayed
  permission.
- **(Implemented — checkpoint/resume Codex review fix #2)** Claimed-but-undelivered
  HITL intents (`hitl_requests.response IS NOT NULL AND respondedAt
IS NULL` joined to `runs.status='NeedsInput'`) are recovered on web
  boot via `web/lib/runs/resume-recovery.ts:runResumeRecoverySweep`.
  The sweep runs in `web/instrumentation-node.ts` before the scheduler timer
  starts and either re-schedules `scheduleResumedSessionDrive`
  against a live supervisor session OR atomically rolls the run back
  to `NeedsInputIdle` (status-guarded; intent preserved). Supervisor
  5xx during recovery → skip-this-boot; the scheduler-owned `system_sweep`
  keep-alive pass applies the 24 h TTL as the long-term safety net. Always-on,
  no flag.
- **(Implemented — checkpoint/resume Codex review fix #3)** Every resume-driver
  terminal transition (`completeResumedStepAndHandoff` last-step
  `Review`, `failResumedRun`, `crashResumedRun`) calls
  `promoteNextPending` after a successful status-guarded write —
  mirrors `runFlow`'s normal-path pattern at
  `web/lib/flows/runner.ts:586`. Failed status-guard (race lost) is
  detected via `{ok: false}` and skipped, so no double-promotion.
- **(WI-1 — Implemented)** The respondable cross-project HITL set surfaces on the
  dedicated `/inbox` page (inline respond preserved) in addition to the compact
  home summary; the "Needs you (N)" count is the canonical `needsYou` owned by
  [`social-board.md`](social-board.md) (`pendingHitlCount` = the
  `getCrossProjectHitlInbox(userId, role)` count), with RBAC scoping preserved.
- **(Implemented)** Every `HitlItem` MUST carry `taskTitle` and `stage {label,
type}`; the stage `type` MUST be resolved by compiling each distinct flow
  revision's manifest at most ONCE per list query (never per item), and an
  unresolved `step_id` MUST degrade to the raw label rather than throw.
- **(Implemented)** `GET /api/runs/{runId}/inbox-context` MUST be read-only, gated by
  `readBoard` on the run's project (foreign run → 403, missing → 404), return an
  explicit DTO `{ lastAgentMessage, gates[], diff, progress }` carrying no DB rows
  or server-only handles, and degrade any unreadable field to `null` (never 500
  for a missing peek).

### Structured Ask and personal acceptance (Implemented)

The [personal delivery contract](external-personal-hitl.md#delivery-recovery)
defines the recovery identity and eligibility. A committed form input queues
its Flow continuation in the same transaction as the delivery marker. The
continuation worker can recover the current waiting attempt after process loss.

[Structured Ask](structured-ask.md) adds a strict declaration and canonical values to the native question owners. First acceptance includes the note and immutable responder channel. The owning transaction commits the claim, answer, and required audit. Delivery completion records the native receipt. A replay compares the canonical answer including its note and native retry witnesses. A same-content replay checks the responder’s current domain and source authority before returning a receipt or retrying delivery. It retains the original channel and note. A different answer conflicts. A legacy browser retry sends the saved note alongside the stored replay envelope.

| Owner | Pending and open | Accepted and delivery | Terminal or stale |
| --- | --- | --- | --- |
| Flow form and ordinary Human review | The persisted request belongs to the current attempt and native waiting state. Review additionally validates transition and readiness. Rework requires exact source and feedback fingerprints. | Claim under the request lock. Stage the existing input artifact, record delivery and wake the Flow resume queue. Reconcile a committed claim or a matching already-produced artifact. | Close superseded attempts. Stale review witnesses refuse before claim. A recorded response remains visible under current disclosure. |
| Ordinary Flow node question | Open only after the exact prompt has checkpointed and the attempt is still eligible. | Accept under native run/attempt/request locks. Request the existing idle resume and reconcile against the host prompt receipt. | Closed node/turn cannot accept a new answer. Host reassignment fences delivery to an old prompt. |
| Task agent question | Activate only after the original execution is quiescent. | Update HITL and linked task clarification and schedule the existing retrigger once. | A newer task run supersedes the prior open question. |
| Specialist assignment | Active waiting question binds assignment, run and input revision. | Persist the answer and new input revision with the existing continuation intent. Check native idempotency key and content digest on replay. | Lost claimant, changed revision, or terminal assignment refuses new adoption. |
| User-origin task clarification | Only the current addressed recipient with task authority can answer. | Store using the native clarification CAS and emit its existing activity event. | A closed clarification retains its native refusal. |
| Personal Librarian | Private checkpoint-owned card becomes open after checkpoint. | Native owner authorizes the session, commits the card answer and resumes the turn once. | Reset, expiry or lost owner/source access closes or redacts the card. |
| Space discussion | One valid structured question may be published by a settled source turn in its current scope generation and context epoch. | Session, initiating respondent and live source authority are required. Commit accepted answer message and one new native turn in the same transaction. | Reject an old generation or context epoch and redact inaccessible history. |
| Scratch | Bind to the admitted run, current prompt and incarnation. Persist before checkpointing. | Use the Scratch owner and existing prompt dispatch. Recover by exact prompt receipt and current incarnation. | Stop or terminal closes open questions and fences late delivery. |

**R1-06.** Each accepted answer must have one immutable provenance record and at most one native continuation, including after a crash between claim and delivery.

**R1-07.** An eligible personal review decision must satisfy all ordinary review guards. Plan-review parents/children, restart and dirty-worktree mutation remain on their existing session paths. A live gate chat, stale fingerprints or outstanding required dirty resolution refuses adoption.

The project Run's decision history reads accepted Structured Ask answers and ordinary review decisions from their canonical HITL records. It requires current Run transcript and source disclosure on every page. Only answers with stored human provenance appear. Each entry identifies the responder by current display name or retained user ID, shows the recorded answer and optional note, and marks personal-token submissions. Dynamic selections use the current viewer's lookup authority. The history dates the request separately from the answer and uses the native acceptance timestamp where available. It retains an accepted answer even if delivery has yet to settle.

### External assistant access

A global personal credential with `hitl:read` can fetch a receipt through
`GET /api/v1/ext/runs/{runId}/hitl/{hitlRequestId}/answer` or
`hitl_answer_get`. The server checks current Run and knowledge access,
including Scratch authorship. An accepted answer retains its original channel.
The response reports the winner relative to the reader and omits token IDs,
private answer values and the original delivery command. A historical closure
without proof of acceptance has unknown delivery.

Delivery, file consumption and continuation each have independent evidence.
An authorized successor may appear after the source Run ends. The designed
retry operation accepts only the winning identity. Session-only actions and
private Librarian questions have no public decision branch. See the
[authority inventory](external-operations.md).

## Expectations

- **ASK-01:** Each scoped route exercised by `IT-ASK-01` must derive the `ask_human` owner and allowed origin from the current execution credential.
- **ASK-04:** `authorizeFlowNodeAnswerResume` must permit an accepted answer only on the original ACP session after rechecking current responder authority, checkpoint and assignment.

## Edge cases

- **24h elapsed in `NeedsInputIdle`** → run `Abandoned`, task →
  `Backlog`. This is a sweeper state transition, not `HITL_TIMEOUT`.
- **Form payload `schemaVersion` mismatch** → `CONFIG`. Worker stays
  in `NeedsInput`; operator sees a validation error in the form.
- **Unsupported field type in `form_schema`** → `CONFIG` at Flow load
  time (`web/lib/config.ts`).
- **Operator submits twice in quick succession** — the response
  route's row-level CAS (`SELECT ... FOR UPDATE` + conditional
  UPDATE) ensures only one submission claims the deferred. A
  same-payload retry is idempotent (200 + re-queue resume); a
  different-payload retry is rejected with 409 BEFORE any artifact
  or supervisor side-effect runs.
- **(Implemented, ADR-082) Discard path escapes the worktree** → the
  `.maister/`-containment assert hard-fails the discard with a mapped 409
  (`CONFLICT`/`PRECONDITION`); the gate stays open and no `dirty_resolution` is
  recorded.
- **(Implemented, ADR-082) Diff scope base ref missing** (pre-feature run,
  first review visit, no completed agent node yet) → that scope is hidden/disabled
  with a reason; the default `run` scope always resolves. Never an error.
- **(Implemented, ADR-078) Gate-chat on a `permission`-kind pause or
  `HumanWorking` run** → unavailable; the UI shows a disabled empty-state, not a chat
  box (the session is mid-prompt-turn or human-owned).
- **(Implemented, ADR-078) Idle gate-chat respawn fails** → the chat prompt's
  deferred is released, the turn errors without resolving the HITL, and the run stays
  `NeedsInputIdle` (never a partial `→Running`).
- **(Implemented, ADR-078) Agent mutates the workspace during a chat turn** → L3
  reverts to the first-turn baseline, marks `mutation_reverted=true`, and emits an
  audit signal; the turn's answer still renders with a revert notice.
- **Permission delivery returns 503** — the host may be restarting, parking,
  or past its 30-second registry grace. The web answer is already claimed:
  `responded_at` remains NULL and `response` holds the answer. The operator
  sees “Your answer is saved; delivery is pending. Retry delivery to send it,”
  with `details.reason = delivery_unavailable`. An identical retry is needed
  to resume a parked flow run after the terminal grace or to retry a failed
  form/human artifact write; agent runs can also resume automatically. The
  sweeper's checkpointed arm parks
  the run on its next tick after the registry disappears. Idle resume
  withdraws the unadmitted delivery intent and sends the stored answer to the
  resumed session (Implemented — ADR-180). The host's own 503 bodies remain
  reason-less; the web does not claim to know which host case occurred.
- **Permission answered after the session died** — inside the host's 30 s
  registry grace the host answers 410 `session_ended` (a crashed or exited
  entry) and the route answers 409 `CONFLICT {reason: "session_ended"}`
  without touching the run; the crash boundary settles the run and closes the
  row (see [respond refusal reasons](#respond-refusal-reasons-p0-4--implemented)).
  Past the grace the entry is gone and the host answers 503, the retryable
  park above.
- **Agent checkpoint handoff (ADR-180 correction, Implemented):** the real
  supervisor may record an original permission prompt as `succeeded` after
  checkpoint cancellation without a confirmed original `session.input`. A
  permission source with no confirmed input takes `continue` regardless of
  prompt/checkpoint order, reissues the permission, and marks the saved answer
  delivered only after the reissued input is acknowledged. A `result` grant
  without confirmed input is rejected as an invariant violation. Other pause
  kinds retain their existing classification.
- **Agent reads a malformed `input-<stepId>.json`** — adapter exits
  non-zero → `Crashed`. Operator decides whether to Recover or
  Discard.
- **Graph human review requests rework** — the decision is validated and stored,
  downstream evidence is marked stale, and the runner atomically reparks to the
  declared target with `commentsVar` injected. Exceeding `maxLoops` fails closed.
- **`session/request_permission` arrives while the supervisor is
  shutting down** — request lost; agent will retry on next launch
  through the standard `acp_session_id` resume.
- **Project, agent, or project-scoped user token calls ext HITL respond on a
  `human`-kind request** — `respondToHitl` returns
  `MaisterError("UNAUTHORIZED")` → HTTP 403 (D7). Response body MUST NOT reveal
  which HITL kind triggered the refusal. (Implemented)
- **Global personal token calls human HITL respond without exact
  `hitl:respond:human`** → HTTP 403 even when the token has `*`. Failure audit
  written with the run's server-derived `project_id`. (Implemented)
- **Token missing `hitl:read` or `hitl:respond` scope** →
  `handleExt({requireScope:true})` returns 403. Response MUST NOT
  leak which scopes the token holds (D8). (Implemented)
- **Project or agent token calls `GET /api/v1/ext/hitl`** → HTTP 403; the
  cross-project inbox is personal-token-only. (Implemented)
- **Global personal token owner loses project access before response** → HTTP
  403 or existence-hidden 404 per route family; no HITL row is claimed and the
  audit row records the server-derived target project. (Implemented)
- **Ext HITL route called with a `runId` from a different project** →
  existence-hide: 404, not 403. (Implemented)
- **`human_confidence` body value outside `[0,1]`** → server-side Zod
  validation fails → 422 (`NEEDS_INPUT`). (Implemented)
- **Graph review `rework` decision at an exhausted loop**
  (`schema.gateAttempt > schema.maxLoops`) → 422 (`NEEDS_INPUT`) at validate
  time — no artifact write, no state mutation; the reviewer can still
  approve. Without this rule a final-loop rework would die at the engine's
  fresh-append check when traversal returns to append visit `maxLoops + 2`
  and `CONFIG`-fail the whole run (that throw remains the backstop; it
  never fires on the resume re-entry processing a decision at the final
  allowed visit). (Implemented — ADR-072)

## Live vs idle HITL response paths

The `POST /api/runs/:runId/hitl/:hitlRequestId/respond` route branches
on the locked `runs.status` read inside the atomic-claim transaction:

```
                 lockedRun.status?
                       │
        ┌──────────────┴──────────────┐
        │                             │
   NeedsInput                  NeedsInputIdle
        │                             │
        ▼                             ▼
  Phase 2: deliverPermission     Phase 2: resumeRun
   (sync supervisor RPC)         (spawn fresh session)
        │                             │
        ▼                             ▼
   200 ok                         202 resume-in-progress
                                       │
                                       ▼
                             Phase 3 (async — runner-agent):
                             on next session.permission_request
                             from the resumed session, look up the
                             stored hitl_requests row and auto-deliver
                             the operator's intent against the NEW
                             requestId, then mark respondedAt with
                             audit { originalRequestId, reissuedRequestId,
                             deliveredViaResume: true }.
```

The idle branch dispatches on `runs.run_kind`: `flow` → `resumeRun`, `agent`
→ `runAgentIdleResume`, `scratch` → `runScratchIdleResume` (Implemented). The
scratch arm cap-gates under the scheduler lock (at cap: `resume_requested_at =
coalesce(resume_requested_at, now())` and 202 `{state:"resume-in-progress",
runStatus:"NeedsInputIdle"}`; the freed-slot gate's
scratch arm admits it later), CASes `NeedsInputIdle → Running`, respawns the
session with `session/resume`, and re-prompts the interrupted turn's own user
row (the newest `prompted` or launch row — never a newer `queued` or a
`steered` one); the scratch permission handler then rebinds the stored row to
the re-raised request (`requestId`, `supervisorSessionId`) and delivers the
stored option, keeping the dialog `Running` — only when the re-raised request's
tool call (less `toolCallId`, `status` and `_meta`) and options (`optionId` +
`kind`) match the stored ones;
otherwise the stored row closes `request_changed` and the request is asked
afresh. A resumed turn that completes without raising the permission goes
`WaitingForUser` and closes the stored row (`not_requested`). For a
project-less assistant the parked answer is accepted only from its launching
user holding the live edit lock (`assertParkedAssistantAnswerable` in the
claim, before anything is stored: another user `403 UNAUTHORIZED`, no lock
`409 edit_lock_not_held`), and the shared idle claim re-checks the lock for
both admissions (2026-09-27 review fix). The resume re-runs the actor gate for
every entry, the checkpointed-session arm included, while the run is still
parked, and withdraws a refused answer that request itself stored (2026-09-28
review fix). See
[scratch reconciliation](scratch-runs.md#reconciliation-grace-and-recover-implemented).

### Two-phase commit on the idle branch

#### Owned graph permission recovery

For owned graph node prompts, `resumeRun` reads any original input receipt and
full prompt output before taking the scheduler/capacity lock. The claim then
locks and rechecks the exact HITL, stored choice, attempt, source command and
assignments. A choice changed after the read invalidates the claim.

- Without an admitted input, the claim keeps the existing attempt, advances
  its prompt ordinal, and persists `action_resume.kind = permission`. HTTP 202
  precedes session creation; the leased graph driver restores the ACP handle,
  starts the authorized prompt and delivers the saved choice against the
  matching reissued permission. The original HITL ID and the resume audit
  fields above are preserved.
- With a confirmed successful original input and completed original prompt,
  `action_resume.kind = permission_result` binds that input, source incarnation
  and successful `session.checkpoint` command to the new assignment. The claim
  retains the original ordinal and full action snapshot, marks the HITL and
  human assignment responded, and makes the run Running atomically. The leased
  graph reducer processes the existing output, gates and cursor without another
  ACP prompt. The HITL audit retains the original delivery/source identities and
  adds `resultHandoffAssignmentId`; it does not claim a reissued request.
- Missing or non-completed input receipts and incomplete output are retryable
  refusals before the capacity claim, UNLESS the absence is itself proven. The
  one proven case is a host-confirmed missing input receipt whose delivery
  failed `EXECUTOR_UNAVAILABLE` and whose SOURCE prompt reconciles to a settled
  lost turn under the same run, host, assignment, epoch and target session:
  that is not a refusal but a `not_received` outcome, consumed inside the
  resume claim, which withdraws the undelivered intent and re-delivers the
  stored answer to the resumed session. The run stays `NeedsInput` throughout;
  no new prompt is authorized and no evidence is manufactured.
- A lost ACK alone never authorizes a new prompt. The old prompt owner remains
  fenced after release. A checkpoint event arriving after that release need not
  update the live incarnation projection; cleanup validates the exact
  acknowledged checkpoint command before skipping the historical session.

Repeated or gate permission checkpoints remain outside this implemented node
path. The table below describes the pre-owner resume path retained during the
Stage B migration.

| Phase | Layer                                   | DB write                                                                                                                                        | Side-effect                                                       |
| ----- | --------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------- |
| 1     | web route                               | atomic-claim: `UPDATE hitl_requests SET response=:intent WHERE id=:id AND respondedAt IS NULL` (FOR UPDATE)                                  | none                                                              |
| 2     | web route → `resumeRun(runId)`          | inside `markResumed`: `UPDATE runs SET status='NeedsInput', keepalive_until=now+N, checkpoint_at=null WHERE id=:id AND status='NeedsInputIdle'` | `POST /sessions` to supervisor with `resumeSessionId`             |
| 3     | runner-agent permission_request handler | `UPDATE hitl_requests SET respondedAt=now(), response=<merged>`                                                                                 | `POST /sessions/:id/input` to supervisor with the new `requestId` |
| 2'    | web route → race-window arm (ADR-180)   | `markCheckpointed(runId)` (the shared `idleFromNeedsInput` CAS), then `markResumed` as in phase 2                                              | supervisor answered 410 `session_checkpointed`; the route re-enters the idle branch and returns 202 `{state:"resume-in-progress"}` |

In the pre-owner path, the route returns 202 after Phase 2's 201 from the
supervisor and does not await Phase 3. Owned graph resumes use the durable
authorization described above and do not require synchronous session creation.

### Idempotency guards (idle branch)

The operator card follows this read sequence: claim answer → receive 202/503 →
show the chosen answer read-only immediately → refresh from the authoritative
row → retry delivery with the **identical public POST envelope** if needed →
remove the card only after `responded_at` is set. A failed refresh keeps the
card read-only and offers refresh; a new request id resets only that request's
local state. Loss of response permission removes the retry control but does
not hide a readable saved answer. A terminal 410 is shown through feedback
that survives removal of the card. Form/human replay retains the exact
canonical response and confidence; if sanitizing a legacy answer changes
its canonical value, no replay action is offered. Invalid permission data
never becomes a guessed Allow/Deny option.
The budget-breach `stage: "failed"` is a replaceable claim, not a delivery
retry: the expanded card retains the server-approved recovery options even
though the response column is non-null. Active stages and `relaunch_failed`
remain read-only. Scratch refusal feedback is scoped to its request id; a
terminal 410 remains visible after card removal until a newer request appears.

| Respond outcome | Durable read state | Card behavior |
| --- | --- | --- |
| 200 delivered | Absent after `responded_at` | Complete and refresh. |
| 202 `resume-in-progress`, `delivery-in-progress` | `answer_stored` | Show choice and retry delivery, disable new choices. |
| 202 `resume-queued` | Absent after `responded_at` (plan review) | Show a read-only recorded state until refresh removes the card; do not offer retry delivery. |
| 409 existing answer | `answer_stored` after reconciliation | Show the authoritative saved choice, not the losing tab's choice. |
| 409 `session_ended` | `answer_stored` until the crash boundary closes the row | Show the saved choice read-only with the ended-session copy and **no** retry control (the answer is not pending delivery); the card leaves when the boundary closes the row. |
| 410 `permission_not_pending` | Absent after `responded_at` | Explain that the request is no longer pending; complete and refresh. |
| 503 `delivery_unavailable` | `answer_stored` | Show saved answer; identical retry is allowed. |
| 503 `event_outbox_backpressure` | `answer_stored` | The same stored view, on ONE line — the refusal copy says the answer is saved, so the "Answer saved — delivery pending" line is not repeated beside it, before or after the refresh; identical retry is allowed (Implemented — ADR-183 amendment 2026-09-28; one predicate, `isStoredAnswerDeliveryReason`, for the run card, the inbox card and the scratch dialog). |

### Respond refusal reasons (P0-4 — Implemented)

These are web `details.reason` tokens, not the two top-level workspace
`reason` values or execution-host `ReasonToken`. The web and external respond
routes expose only `reason` and optional prompt-owner `causeCode`; MCP preserves
the public JSON body. Clients choose copy from `(code, details.reason)`, never
from `message`, and fall back to localized per-code copy for unknown reasons.

| Code | Token | Situation | Operator action | HTTP |
| --- | --- | --- | --- | --- |
| CONFLICT | `permission_resume_in_flight` | A resume owns delivery. | Wait for the run to continue. | 409 |
| CONFLICT | `assignment_fenced` | A newer execution owns the run. | Check the refreshed run. | 409 |
| PRECONDITION | `prompt_owner_deferred` | A recorded state change is pending. | Wait, then retry delivery if needed. | 409 |
| CONFLICT | `prompt_owner_invariant` | Execution consistency failed. | Inspect the diagnostic, then retry. | 409 |
| CONFLICT | `already_delivered` | The answer was delivered. | Check the refreshed run. | 409 |
| CONFLICT | `option_mismatch` | A different answer was saved. | Retry delivery of the stored answer. | 409 |
| CONFLICT | `not_awaiting_input` | The run or request no longer awaits input — also a request closed before anyone answered it (its session ended, or a scratch resume retired it), never "already delivered" (2026-09-28 review fix). | Check the refreshed run. | 409 |
| CONFLICT | `session_ended` | The agent session ended before the answer arrived; the answer was not delivered. | Wait for the run to be reconciled; if it can be recovered, Recover asks again. | 409 |
| CONFLICT | `edit_lock_not_held` | A parked (`NeedsInputIdle`) project-less assistant permission answered by its launching user without the live edit lock (refused before the answer is stored), or whose lock lapsed before the resume (the resume refuses, and withdraws the answer if that request stored it). Another user gets 403 `UNAUTHORIZED` on the same paths (2026-09-27 / 2026-09-28 review fixes). | Reopen the package editor, then answer again. | 409 |
| HITL_TIMEOUT | `permission_not_pending` | The session is live but the request is no longer pending (answered, cancelled or never raised). | Check the refreshed run. | 410 |
| HITL_TIMEOUT | `agent_session_ended` | Deprecated — no producer since 2026-09-26 (replaced by `session_ended`); kept in the enum for external clients. | — | 410 |
| HITL_TIMEOUT | `permission_delivery_rejected` | The checkpointed permission refused the original delivery during idle resume. | Relaunch the flow or agent run (a scratch run never reaches `resumeRun`, so never this arm). | 410 |
| EXECUTOR_UNAVAILABLE | `delivery_unavailable` | The claimed answer could not yet be delivered. | Retry delivery with the identical answer; agent resume may also finish automatically. | 503 |
| EXECUTOR_UNAVAILABLE | `event_outbox_backpressure` | The execution host refused the answer at its hard outbox bound; the answer is saved (ADR-183 D-M6). | Retry delivery once the host catches up. | 503 |

The `session_checkpointed` token belongs to the **host's** 410; web converts
that arm to 202 and never exposes it as a terminal HITL refusal. Interactive
parked-agent permission resumes (`runAgentIdleResume`) share the transactional
`HPL-02` host-capacity check and savepoint-guarded slot reservation with
background idle resumes (`claimAgentResumeSlot`), deferring to `202`
(`NeedsInputIdle`) without burning an epoch when the host is occupied while
preserving the HTTP `503` (`EXECUTOR_UNAVAILABLE`) retryable response when the
assigned placement host is offline. Loss of the delivery lease at either the
capacity check or slot reservation records `delivery_unavailable` on the saved
answer. Background attempts keep their queue position while the host is offline.

For [external token calls](external-operations.md), the idle-resume transaction
records one audit row for each 202, including a retry while another permission
choice is outstanding. A pending answer consumes no slot. Completing the set of
choices can resume the turn only once. An unavailable host gets no success audit.

The host's
two other 410 reasons — `session_ended` (the child crashed or exited) and
`permission_not_pending` (a live session with no such deferred) — map to 409
`session_ended` and 410 `permission_not_pending` above (Implemented). **The
crash boundary owns a dead session's answer** (Implemented — ADR-177
2026-09-26 amendment): the respond route never writes a terminal run status
for a permission the host no longer holds. The reconcile sweep does not load a
`NeedsInput` run (only an orphaned child of a gone coordinator), so the boundary that
crashes a `NeedsInput` flow run after a host restart is the owner application
of the prompt's `turn_lost` receipt — `closeTurnLostAttempt` →
`crashRunningRun`, which stamps `resume_target_step_id`, closes every open
HITL row and offers Recover; a recovered run asks again through a fresh
permission. When the adapter dies under a live host, the prompt receipt is
`rejected` and the node owner's ordinary failed-prompt path applies it. The
measured end state per class lives in the
[ADR-177 amendment](../decisions/adr-177.md) table; a flow permission whose
adapter crashed under a live host is closed at the node's re-entry by the
`session_crashed` evidence class, and an answer that reached the host first
keeps its choice but withdraws its refused `_delivery` intent. The terminal cause of a `Failed | Crashed | Abandoned` run is read from
its terminal domain event's `cause` (see
[domain events](domain-events.md#terminal-cause-implemented)), not from the
respond route.

An AI/skill gate permission whose adapter child dies under a live host follows
the same `session_crashed` cause when the accepted crash event matches the
gate command's assignment and incarnation. The owner or gate reattachment
closes the parked run as `Crashed`, stales only the interrupted evaluation and
closes its HITL row. Recover requires the retained completed parent action,
failed gate command and crashed-incarnation proof; it preserves prior gate
results and asks the interrupted gate again under a new assignment. Without
that proof, the run remains discard-only. A still-live gate park continues to
yield `gate_permission_pending`; the crash rule does not change that contract.

- Retry with same payload while `respondedAt IS NULL` AND
  `runs.status='NeedsInput'` (resume already in progress; runner-agent
  hasn't auto-delivered yet): 202 `{state:"resume-in-progress"}`.
- Retry with same payload after successful auto-deliver
  (respondedAt set): 200 idempotent — unless the row was closed undelivered
  (`response._closed`), which answers its reason's refusal (below).
- Retry after terminal `Failed` (Phase 2 failed terminally):
  410 `{terminal:true}`.
- Retry with different payload: 409 (the atomic-claim CAS rule).
- Supervisor answered 410 with `details.reason: "session_checkpointed"`
  (Implemented — ADR-180): **not** terminal — park through the shared CAS and
  resume, 202 `{state:"resume-in-progress"}`.
- Supervisor answered 410 `session_ended`, a reason-less 410, or
  `permission_not_pending` over a dead incarnation: 409 `session_ended`,
  answer kept; a same-payload retry asks the
  host again and lands in the same arm until the boundary closes the row.

#### Answers closed without delivery (Implemented)

`responded_at` says a request is no longer pending, not that its answer reached
the agent. Every writer that closes an ANSWERED `permission` row without
delivering it keeps the operator's answer and adds `response._closed = {reason,
at}` (SQL `closedAnswerResponse`, JS `closedAnswerMarker`,
`web/lib/hitl-closed-answer.ts`); an unanswered row and every other kind are
left as they are. The respond route reads the marker before its assignment
claim (the closers cancel a flow or agent row's assignment, whose refusal would
hide the reason), again in its Phase 1 claim (an identical retry of a closed
row — before its terminal-run refusal, since most boundaries that close a row
end the run too), and in its `HITL_TIMEOUT` arm (a boundary that
closed the row while this delivery was in flight) and answers the reason's
refusal — never `200` "already delivered", which would also move a scratch
dialog that has moved on (2026-09-27 review fix):

| `_closed.reason` | Written by | Retry answers |
| --- | --- | --- |
| `permission_not_pending` | the respond route's `HITL_TIMEOUT` arm on a live session that holds no such request | 410 `HITL_TIMEOUT {reason: "permission_not_pending"}` |
| `session_ended` | `crashRunningRun`'s close-out, scratch `closeOpenScratchPermissions`, agent finalization (`closeOpenHitl`), keep-alive Pass 2's TTL abandon, the resume driver's `markIntentAbandoned` | 409 `CONFLICT {reason: "session_ended"}` |
| `request_changed` | the scratch stored-answer rebind, when the resumed agent asks for another tool, input or choices | 409 `CONFLICT {reason: "not_awaiting_input"}` |
| `not_requested` | scratch turn completion (`closeAnswersOfEarlierSessions`), when the resumed turn finished without asking again | 409 `CONFLICT {reason: "not_awaiting_input"}` |
| `delivery_rejected` | flow and agent checkpointed-permission rejection (`failCheckpointedFlowPermission`, `failCheckpointedAgentPermission`) | 410 `HITL_TIMEOUT {reason: "permission_delivery_rejected", terminal: true}` |

A crash or finalization boundary that closes the row while a delivery is in
flight therefore turns that delivery's host refusal into 409 `session_ended`,
never 200. The answer read projections are unaffected: they read only
`optionId`, and a row with `responded_at` set is never `answer_stored`.

### Resume failures

The classification table mirrors `resumeRun(runId)` results:

| Supervisor status      | MaisterError         | HTTP                   | Run status                  |
| ---------------------- | -------------------- | ---------------------- | --------------------------- |
| 5xx / network          | EXECUTOR_UNAVAILABLE | 503 `{terminal:false}` | unchanged (NeedsInputIdle)  |
| 400 spawn refused      | CHECKPOINT           | 410 `{terminal:true}`  | Failed (via failResumedRun) |
| 201 empty acpSessionId | CHECKPOINT           | 410 `{terminal:true}`  | Failed                      |
| 404 unknown checkpoint | CHECKPOINT           | 410 `{terminal:true}`  | Failed                      |

`POST /sessions/:id/input` has its own 410, which is **not** in this table: a
session parked by a checkpoint answers `HITL_TIMEOUT` with
`details.reason: "session_checkpointed"` and is the non-terminal resume arm
(Implemented — ADR-180), never `failResumedRun`; `session_ended` and
`permission_not_pending` are routed by the respond refusal table above and
never fail the run either.

### Resume-prompt watchdog (deferred enforcement)

`MAISTER_RESUME_PROMPT_TIMEOUT_SECONDS` (default 60) bounds the wait
for the resumed session's first `session.permission_request`. On
expiry the runner-agent must call `crashResumedRun(runId)` → run
transitions to `Crashed` and the stored intent is closed with
`respondedAt=now()` (audit: `{abandonedReason:"resume-prompt-timeout"}`).
The helper exists in `web/lib/runs/state-transitions.ts`; the
runner-agent enforcement is queued for a follow-up patch.

## Ordinary Flow node question (Implemented)

The scoped `ask_human` route revalidates the attempt token and its exact Run,
ordinal, assignment epoch, owned prompt command, and session incarnation
before persisting a checkpoint request. An agent may call the route while
the prompt is being delivered or the session's activation is being recorded.
The route releases locks and subscribes to committed PostgreSQL notifications
before rereading those records. Changes to the exact command, session
incarnation or credential can wake a request on any Web process. Run and node
changes also prompt a read. Every wake rechecks ownership and requires an
accepted command and active incarnation before creating a question. At the
deadline or after a listener interruption, the route makes one final durable
check. If the exact source remains pending, the API returns HTTP 503 and the
caller can retry with the same request key.

## Agent question — task-bound clarification (Implemented — ADR-136)

`agent_question` records a standalone agent's request for clarification on a
task. [Assigned primary agents](#assigned-task-agent-questions-implemented)
park the original Run for a continuation decision.
[Operational agents](operational-agent-lifecycle.md#operational-business-question-continuation)
checkpoint and continue the same Run with their frozen result contract.

The termination and re-trigger flows below apply to **non-assigned code
delivery**. The server persists a `pending_termination` intent, terminates
the source session, then atomically activates the question, records its
immutable `task_clarifications` snapshot, revokes the source agent's token
and marks the source Run `Done`.

A matching listed session that exits before DELETE returns is confirmed absent
on its scoped `404` and follows the same activation path. Supervisor network or
5xx failures leave the durable intent pending for recovery; another 4xx or a
live session with a different ACP identity marks it failed without exposing an
Inbox assignment.

```mermaid
stateDiagram-v2
    [*] --> pending_termination: validated ask_human
    pending_termination --> active: source session confirmed absent
    pending_termination --> failed: non-retryable source termination refusal
    active --> answered: one human response wins
    active --> superseded: successor standalone launch wins
```

The active Inbox read model includes a terminal-origin `agent_question` only
when its activation state is `active`, `responded_at IS NULL`, and
`superseded_at IS NULL`; ordinary terminal-run HITL remains excluded. Response
and schema bodies are never written to structured logs. Creation, activation
retry/failure, answer, supersession count, and targeted re-trigger decision log
only IDs, kind, state, and row counts.

Human-ask field options are suggestions, including fields stored as `enum` in
existing questions. The human may supply a different string answer; required
textual answers must contain non-whitespace text. Object structure, declared
types and required fields remain validated. This rule belongs only to
`agent_question`: Flow forms, review decisions and structured outputs retain
their closed enum contracts. Answers preserve the human's original text.

The internal MCP `ask_human` input follows the canonical HTTP body
schema for Structured Ask and legacy `schemaVersion: 1` MAIster forms.
Legacy field names reserve `_delivery`, `_agentResume`, `_closed` and `_audit`.
An older answer containing a user field named `_delivery` remains readable.
Only a permission request interprets that field as delivery evidence. `validate:contracts` checks the
generated artifact, and the Docker-free CI lane typechecks, builds and tests the
internal MCP contract against the external API.

### Human answer and supersession transaction

For non-assigned code delivery, one answer wins under the request and task locks.

```mermaid
sequenceDiagram
    participant H as Human responder
    participant DB as Postgres
    participant O as Domain outbox
    H->>DB: lock active agent_question + task
    alt first valid answer
        DB->>DB: Answer clarification and supersede competing asks by winning request id
        DB->>O: insert task.clarification_answered targeted to requesting agent
        DB-->>H: 200 answered
    else same answer replay
        DB-->>H: 200 idempotent
    else conflicting or stale answer
        DB-->>H: 409 conflict
    end
```

The answer winner records `superseded_by_hitl_request_id`; a manual/domain
successor run instead records `superseded_by_run_id`. Exactly one provenance
column may be non-null. `responded_at` means a real human answer only, never a
supersession. The response endpoint rejects every non-`agent_question` branch
here and does not write an artifact, call `runFlow`, or call the supervisor.

## Flow Review Workspace feedback delivery (Implemented — ADR-138)

### Purpose

Turn a Flow review rework into a verifiable preview → claim → runner sequence.
Only the authenticated Review Workspace can make this decision; general HITL
remains unchanged.

### Entities

- **Preview** — side-effect-free `POST /api/runs/{runId}/hitl/{hitlRequestId}/review-feedback-preview`.
  URL ids locate rows; actor, project, Flow target, comments variable, workspace,
  threads, and chat are server-derived. The UI scopes the preview, errors and
  fingerprints to the Run and request. Replacing the card discards its dialog.
  Late responses cannot populate or refresh the next request's preview.
- **Fresh claim** — a session response with opaque review-source and feedback
  fingerprints, valid only for `response.decision = rework`.
- **Canonical retry** — stored response equality is structural (object-key
  order is irrelevant); it does not recompute a potentially later worktree or
  packet.
- **Gate-chat turn** — durable lifecycle row `pending | completed | failed |
  aborted`; only `completed` turns are packet input.

### Process

```mermaid
sequenceDiagram
    actor Reviewer
    participant W as Review Workspace
    participant H as HITL service
    participant DB as Postgres
    participant R as Graph runner
    Reviewer->>W: Request changes
    W->>H: POST review-feedback-preview {response}
    H->>DB: derive current source + packet
    H-->>W: target, counts, payload, opaque digests
    W->>H: POST respond with response + digests
    H->>DB: lock HITL, reject pending chat, recompute and compare
    H->>DB: store the validated response only
    H-->>R: schedule rework
    R->>R: load same packet service
    R->>DB: record human_note digest and included thread ids
```

### Expectations

- Preview accepts no body-controlled project, workspace, node, path, comment,
  target, or template identifiers. It returns `200` only for a live allowed
  rework decision and has no mutation or runner side effect.
- A pending chat turn returns retryable `409 PRECONDITION`. The prompt is
  performed outside a DB transaction. Lease expiry only requests cancellation;
  the owner waits for the prompt, completes L3 restore, and then writes its
  terminal abort. The response fence therefore survives until a late restore is
  impossible.
- R1 admits ordinary human review through a global personal token with exact
  `hitl:respond:human`, live review authority, and a retained workspace.
  Rework uses the external preview operation and both current fingerprints.
  A Plan review or a gate that still needs browser workspace remediation
  requires a session. The instance policy can require a session for all first
  acceptances. [Personal Human response contract](external-operations.md).
- Preview/runner logs use ids, counts, state, and SHA-256 digests only—never
  review summary, thread, chat, diff, or composed packet text.

### Edge cases

- A stale source/packet fingerprint, missing feedback consumer, or changed
  review gate → `409 PRECONDITION` with the HITL row still open.
- Same structurally equal response after a successful claim (object-key order is
  irrelevant) → existing idempotent response; different response → `409
  CONFLICT`.
- `approve` never needs preview fingerprints and retains current semantics.

### Condition wait operators (Implemented)

The session-only operateWait grant authorizes delivery, resolution, extension and cancellation. In a timeout-to-human handoff the actual HITL request owns the Decisions item once it exists. A routine wait carries no Decisions item.

See [the governing contract](waits.md).

## Linked artifacts

- Execution-host contract (ADR-166, Implemented): [`execution-hosts.md`](execution-hosts.md) — the permission-respond Phase-1 transaction also inserts the `session.input` command row; Phase 2 marks `responded_at` and the command `succeeded` in one transaction, and every persist-failure path cancels through a `session.input{action:"cancel"}` command.
- [ADR-138](../decisions.md#adr-138-flow-review-workspace--complete-working-tree-review-and-verified-rework-feedback-delivery),
  [`review-comments.md`](review-comments.md), [`flow-graph.md`](flow-graph.md),
  [`../api/web.openapi.yaml`](../api/web.openapi.yaml), and
  [`../api/external/operations.openapi.yaml`](../api/external/operations.openapi.yaml).

## Plan-review decision children (Implemented — ADR-137)

`decision_request` is a child of a graph-human parent, not an agent question
or a standalone Inbox entity. It exposes only server-allowed options and is
idempotent by `(run, source artifact, decision id)`. Nonfinal answers keep the
parent pending; the final answer atomically prepares the declared rework. A
parent rework system-closes unresolved children under the same parent/sibling
lock. Gate chat remains attached to the parent and never resolves a child.

A rework that asks an answered decision again, with the chosen option still
offered, keeps the answer: the child opens answered with `schema.carriedFrom`
and no assignment, and the parent records `planReview.carriedAnswers`. When
every decision of a round kept its answer, the parent waits for approval or a
commented rework, even at the `max_decision_reworks` bound.

## Linked artifacts

- ADRs: [ADR-006 Hybrid HITL](../decisions.md#adr-006-hybrid-hitl-keep-alive--checkpointresume),
  [ADR-008 Typed error taxonomy](../decisions.md#adr-008-typed-error-taxonomy-maistererror),
  ADR-054 (HITL assessment taxonomy — `criticality`/`human_confidence`; Implemented),
  ADR-055 (HITL response service + HITL-over-MCP + token-actor + D7/D8 gates; Implemented),
  ADR-056 (flat-runner `on_reject` atomic repark; Implemented),
  ADR-057 (HITL hybrid-surface composition — cross-project inbox; Implemented),
  [ADR-066 Diff rendering stack](../decisions.md#adr-066-editor-and-diff-rendering-stack-shiki-git-diff-view-codemirror) (ADR-082 scope-switcher reuse),
  [ADR-082 Review-diff completeness (Implemented)](../decisions.md#adr-082-review-diff-completeness-with-dirty-state-protocol-and-scope-switcher),
  [ADR-078 Gate-chat + workspace-neutrality (Implemented)](../decisions.md#adr-078-gate-chat-at-hitl-pauses-with-three-layer-workspace-neutrality),
  [ADR-180 Permission deadline has one owner (Implemented)](../decisions.md#adr-180-permission-deadline-has-one-owner)
  (amends ADR-006).
- ERD: [`../db/hitl-domain.md`](../db/hitl-domain.md).
- Config reference: [`../configuration.md`](../configuration.md)
  §`form_schema versioning`;
  §`Environment variables (server tier)` for
  `MAISTER_KEEPALIVE_MINUTES` (web) and `MAISTER_PERMISSION_MAX_HOURS` (host).
- API (external): [`../api/external/acp.asyncapi.yaml`](../api/external/acp.asyncapi.yaml)
  §`session.request_permission`.
- Related: [`runs.md`](runs.md), [`flows.md`](flows.md),
  [`external-operations.md`](external-operations.md),
  [`assistant-activity.md`](assistant-activity.md),
  [`flow-graph.md`](flow-graph.md) (graph review decisions),
  [`rework-session-selection.md`](rework-session-selection.md) (Implemented — ADR-252: target-session eligibility preview, `confirmationFingerprint`, `sessionPolicy`, and opt-in `fresh-attempt` full rework),
  [`review-comments.md`](review-comments.md) (Implemented — ADR-072:
  line-anchored review threads, `{maxLoops, gateAttempt}` schema fields,
  loop-exhaustion refusal).
- Source: `web/lib/config.ts` (`validateFormSchemaVersion`),
  `web/lib/atomic.ts` (`atomicWriteJson`),
  `web/lib/db/schema.ts` + `web/lib/db/schema/hitl-collaboration.ts` (`hitl_requests` table),
  `web/lib/services/agent-question.ts`, `web/lib/services/hitl.ts` (facade) +
  `web/lib/services/hitl/*` (`types.ts`, `shared.ts`, `resume-slots.ts`,
  `permission.ts`, `permission-idle-resume.ts`, `plan-review.ts`,
  `form-human.ts`, `budget-shared.ts`, `budget-restart.ts`, `budget-breach.ts`,
  `recovery-and-hooks.ts`, `node-interrupt.ts`, `agent-question.ts`),
  `web/app/api/v1/ext/projects/[slug]/tasks/[taskId]/human-asks/route.ts`,
  `web/app/api/v1/ext/runs/[runId]/hitl/route.ts`,
  `web/app/api/v1/ext/runs/[runId]/hitl/[hitlRequestId]/respond/route.ts`,
  `mcp/src/tools.ts`.
- SDD: [`../../.ai-factory/specs/feature-user-access-tokens.md`](../../.ai-factory/specs/feature-user-access-tokens.md).

## Media questions

Media claims participate in first acceptance and are delivered by the native owner. A separate consumer receipt establishes delivery. This extension is Designed. [Media question contract](media-questions.md)
