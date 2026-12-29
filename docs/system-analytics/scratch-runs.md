# Scratch runs domain

The [context meter](acp-context.md) uses the current scratch incarnation. Summaries require current transcript-content authority.

## Purpose

A **scratch run** is a manually started coding-agent workspace outside the task
board. It gives the operator a conversation-style ACP runner session inside a
MAIster-managed worktree, while keeping branch state, uploaded context,
capability choices, HITL, diff review, and active workspace visibility under
the same web, database, supervisor, and worktree contracts as Flow runs.

**Stage B transition (Designed):** scratch prompt and attachment traffic use
the shared [execution-prompt-lifecycle.md](execution-prompt-lifecycle.md) and
[execution-runtime-objects.md](execution-runtime-objects.md) seams. The
`scratch_runs.supervisor_session_id` mirror remains only until the proven
canonical-incarnation migration in [execution-data-cutover.md](execution-data-cutover.md).

## ADR-148 workspace removal (Implemented)

Scratch Discard joins the shared fenced preserve-first protocol and returns the
common lifecycle-removal DTO. It removes an owned worktree only after durable
preservation evidence and then retains the run as `Abandoned`; uploaded/runtime
artifacts remain retained. A scratch run with `removed_at` has retained history
but no Recover, Files/Diff, branch export, or other worktree-backed action.

## Domain entities

- **Run substrate** - Implemented. Scratch uses `runs`,
  `workspaces`, supervisor sessions, HITL rows, diff/promote routes, and active
  workspace queries already shared with Flow runs.
- **Scratch run** - Implemented. A `runs` row with
  `run_kind = "scratch"`, one project, one effective platform runner, nullable
  `task_id`, nullable `flow_id`, nullable `flow_revision_id`,
  `flow_version = "scratch"`, `flow_revision = "manual"`, and
  `created_by_user_id`.
- **Project-less local-package assistant run** (ADR-097) -
  Implemented. A scratch run rooted at a local-package `working_dir` with
  **no project and no managed worktree**: `runs.project_id` and
  `scratch_runs.project_id` are **NULL**, `scratch_runs.local_package_id`
  carries the owner, and `runs.local_package_id` is the launch snapshot. There
  is **no `workspaces` row** (it runs IN the existing git-backed working dir).
  A DB CHECK enforces exactly one of `project_id` / `local_package_id`. Launched
  by `launchLocalPackageAssistant`; the supervisor session confines
  content-block file URIs to the `working_dir` (`confineRoot`) and uses
  `readOnlySession: true`. It holds the **separate assistant concurrency
  budget** (`MAISTER_MAX_CONCURRENT_ASSISTANTS`, default 5 — counted by
  `assertAssistantCapacity*` on `local_package_id`), never the flow/scratch
  delivery pool, and the reconcile sweep now also scans `project_id IS NULL`
  runs so a dead/idle assistant session is crashed and its slot freed. Manual
  drop is the `project_id`-less branch of `POST /api/scratch-runs/{runId}/
  discard` (gated by `created_by_user_id`). Pre-insert materialization failures
  compensate profile/skill artifacts immediately; its capability root is
  lease-owned so missing-run GC can retry a failed compensation. `Abandoned`
  stop/discard reclaims only the matching run-owned materialization while
  `Crashed` retains it for recovery until explicit discard transitions it to
  `Abandoned`.
  Flow/package edits are
  server-applied structured
  actions per
  [ADR-110](../decisions.md#adr-110-flow-studio-ai-assistant-read-only-acp--structured-server-applied-actions);
  redacted action metadata is stored only in the run artifact tree
  (`flow-assistant-actions.jsonl`) and the transcript stores sanitized
  `flow_action_result` system messages. See
  [`studio-ai-assistant.md`](studio-ai-assistant.md).
- **Runner profile** - Implemented. The selected runner is a
  `platform_acp_runners.id`, not the adapter/capability agent family. Multiple
  runners may use the same ACP adapter with different model, provider,
  permission policy, or sidecar settings.
- **Scratch workspace** - Implemented. One `workspaces` row and one
  MAIster-created git worktree for the scratch branch. The workspace stays
  outside board attempts and appears in project-grouped active workspace views.
- **Scratch metadata** - Implemented. `scratch_runs` is keyed by `run_id` and
  stores name, initial prompt, legacy `plan_mode`, `work_mode`,
  `reasoning_effort`, optional links (`linked_task_id`, `linked_issue_url`),
  base/target branch metadata, `dialog_status`, creator (`created_by_user_id`),
  error fields, last message timestamps, and *(Implemented — ADR-233)*
  `visibility` (`'private' | 'project'`, default `'private'`),
  `visibility_changed_at`, and `visibility_changed_by`.
- **Host-session authority** - Implemented (ADR-167, migration `0134`). The
  live scratch target is `run_sessions.host_session_id`; immutable
  `run_session_incarnations` records each host lifecycle. The removed
  `scratch_runs.supervisor_session_id` mirror is neither read nor written.
- **Run message** - Implemented. `run_messages` (generalized from
  `scratch_messages`, migration `0085`; shared with flow node transcripts — see
  [`runs.md`](runs.md) "Run transparency") is an append-only dialog
  ledger with monotonic `sequence`, `role`, `content`,
  optional `supervisor_event_id`, and timestamps (scratch rows have NULL
  `node_attempt_id`). System rows may contain typed
  JSON payloads such as `permission`, `hook_trip`, and the Studio assistant's
  sanitized `flow_action_result`; raw Flow assistant action JSON is not stored
  as assistant markdown.
- **Scratch attachment** - Implemented ([ADR-245](../decisions/adr-245.md), [Scratch input delivery](scratch-input-delivery.md)). `scratch_attachments` stores metadata attachments (`issue_url`, `file_path`, `text_note`) and uploaded files (`uploaded_file`) attached to either launch context or a specific message. New writes populate deterministic `ordinal` (`ORDER BY ordinal ASC NULLS LAST, created_at ASC, id ASC`) and bind uploaded files to Run-scoped `attachment` runtime objects (`runtime_object_id → execution_runtime_objects`, `storage_path = null`); `ordinal` and `runtime_object_id` remain internal DB columns and are not emitted in the public `ScratchAttachment` API schema. Historical pre-0507 rows retain server-only `storage_path` and rootless `artifactRef` in `value`.
- **Uploaded file artifact** - Implemented ([ADR-245](../decisions/adr-245.md)). Uploaded bytes stage transiently in `scratch_turn_input_bytes` under per-turn `scratch_turn_input_captures` / `scratch_turn_input_items` and are published as Run-scoped `attachment` runtime objects on the owning execution host (`execution_runtime_objects`), never inside the git worktree, with transient `bytea` rows deleted atomically once verified. Pre-0507 local rows remain readable from their legacy run artifact tree.
- **Addressed Scratch pre-create lifecycle & `requestId`** - Implemented ([ADR-245](../decisions/adr-245.md)). `GET /api/scratch-runs/launch-options` requires project `launchRun` permission (`member+`, matching `GET /api/runs/launch-options`) and returns `Cache-Control: private, no-store`. Ordinary launch and follow-up retries carry optional `requestId` UUID (`scratch_runs.launch_request_id`, strictly separate from `launch_key` so ordinary retries never confer `product_scratch` capability). Addressed launches commit `Pending`/`Starting` ownership, host capacity debit, and `pre_create_stage` durably before workspace preparation, input publication, and explicit scheduler `scratch_create` dispatch; repository `file_path` references travel as host-confined `type: "workspace_file_ref"` blocks resolved strictly on the owning supervisor.
- **Command-box launcher** - Implemented. Scratch intake is a prompt-first
  command box, not a constantly expanded setup form. Optional workspace/branch
  names sit above the prompt; machine, project, base branch, and submit sit in
  the footer; executor, attachments, work policy, and capabilities live in
  compact expandable controls.
- **Scratch capability profile** - Implemented. Selected platform/project/
  Flow-package MCPs, skills, rules, agent definitions, and restrictions resolve
  through the capability catalog, then snapshot into
  `scratch_capability_profiles`, `profile.json`, and `instructions.md`.
- **Native runner provisioning** - Designed. Merged per-run `.mcp.json`,
  adapter settings such as `settings.local.json`, worktree-visible skill/agent
  directories, and native tool policy files are future provisioning work.
  Current V1 is a profile/instructions handoff through `adapterLaunch.env`.
- **Work mode** - Implemented. `auto`, `plan_first`, and `manual_approval` are
  launch policy metadata. `plan_first` maps to legacy
  `plan_mode = "plan-first"`; other modes map to `plan_mode = "off"`.
  `manual_approval` is prompt policy, not a new ACP permission gate.
- **Active workspace group** - Implemented. The left rail groups active Flow and
  scratch workspaces by project and each project header exposes a `+` launcher
  action preselecting that project.
- **Shared workbench lifecycle actions** - Implemented. Scratch detail
  uses the same visible lifecycle component as Flow workbenches for stopped and
  terminal workspaces. Live scratch stop still uses the scratch stop route;
  stopped scratch drop goes through the shared preserve-first run workbench
  drop route.

## Scratch detail UI hierarchy (Implemented)

The scratch detail rework keeps the conversation as the primary surface and
adds the same run shell, inspector, and secondary workbench used by
workspace-backed Flow and agent runs:

- **Conversation center** owns the transcript, composer, permission/HITL cards,
  recover prompt, attachments, and latest tool activity.
- **Right inspector** shows scratch run facts, branch/worktree context, change
  size, Session summary, capability profile, and server-derived lifecycle or
  delivery actions.
- **Workbench tabs** provide Files, Diff, Evidence, and Timeline without
  replacing the conversation as the landing view.
- **Diff** uses `GET /api/runs/{runId}/diff` and the shared prepared diff
  renderer (`files`/`perFile`); the raw `diff` string is omitted unless
  `?raw=1` is requested (Implemented).

## State machine

Scratch dialog status lives on `scratch_runs.dialog_status`; shared lifecycle
status remains on `runs.status`.

```mermaid
stateDiagram-v2
    [*] --> Starting: launch accepted
    Starting --> Running: canonical run session bound
    Starting --> Crashed: setup or spawn failure

    Running --> WaitingForUser: prompt completed
    WaitingForUser --> Running: user sends message
    Running --> Running: user message steered or queued
    WaitingForUser --> Running: queued message dispatched
    WaitingForUser --> Running: queued row re-driven (continuation worker)
    Running --> NeedsInput: ACP permission request
    NeedsInput --> Running: operator responds
    NeedsInput --> NeedsInputIdle: host cap parks the permission (runs.status; dialog stays NeedsInput)
    NeedsInputIdle --> Running: stored answer (respawn + session/resume)
    NeedsInputIdle --> Abandoned: never answered, Pass 2 TTL
    NeedsInput --> Crashed: session.crashed (projection)
    Running --> Crashed: supervisor crash

    WaitingForUser --> Review: operator stops session
    Running --> Review: operator stops session
    Review --> Done: promote succeeds
    Review --> Review: promotion conflict
    Review --> Abandoned: drop/discard

    Crashed --> Running: Recover (CAS on runs.status = Crashed)
    Crashed --> WaitingForUser: recover with messages queued (oldest dispatched next)
    WaitingForUser --> Abandoned: discard
    Crashed --> Abandoned: drop/discard

    Done --> [*]
    Abandoned --> [*]
```

| `scratch_runs.dialog_status` | `runs.status` | Active workspace label | Meaning |
| --- | --- | --- | --- |
| `Starting` | `Running` | `Running` | Setup, worktree, session, or first prompt is in flight. A message is refused `409 CONFLICT` — there is no session to steer or queue for yet (Implemented — ADR-182). |
| `Running` | `Running` | `Running` | A prompt is actively running in the supervisor session. A message sent now is appended at once and steered into the running turn or queued for the next one (`run_messages.delivery`); the status does not change (Implemented — ADR-182). |
| `WaitingForUser` | `Running` | `WaitingForUser` | Session is live and idle between dialog turns. |
| `NeedsInput` | `NeedsInput` | `NeedsInput` | ACP permission or HITL input is waiting for the operator. |
| `NeedsInput` | `NeedsInputIdle` | `NeedsInputIdle` | The host's absolute permission cap parked the session; the stored answer resumes it through `runScratchIdleResume` (respawn + `session/resume`), and Recover is refused `next: "respond"` (Implemented). |
| n/a | `HumanWorking` | `HumanWorking` | Manual takeover state from the shared run lifecycle. |
| `Review` | `Review` | `Review` | Session is stopped and changes are ready for diff, promote, or discard. |
| `Crashed` | `Crashed` | `Crashed` | Supervisor, event projection, or delivery failed and recovery is required; Recover is a CAS on `runs.status = 'Crashed'` (Implemented). |
| `Crashed` | `Failed` | `Failed` | A budget stop (or another definitive terminal) ended the dialog; Recover is refused `scratch_not_recoverable` and queued rows read "Not sent" (Implemented). |
| `Done` | `Done` | hidden | Scratch work was promoted or completed. |
| `Abandoned` | `Abandoned` | hidden | Scratch workspace was discarded. |

A project scratch turn's `Running -> WaitingForUser` transition is applied by
that turn's own prompt owner, inside the command application transaction (see
[prompt lifecycle](execution-prompt-lifecycle.md#project-scratch-dialog-turn-implemented)),
so the next message is admitted exactly when the previous result is durable and
a dead web process cannot strand the dialog in `Running`.

Session creation has its own pre-incarnation owner. Project scratch and package
assistant launches persist the exact create request and private first-turn
continuation before contacting the host. If host inventory is unconfirmed, the
accepted Run remains `Running` with dialog `Starting`; this is not a ready
session or a crashed launch. The existing continuation worker can rediscover it
without a session incarnation and reuses the original command and assignment.
The acknowledged create hands off the frozen prompt to the normal prompt owner,
or moves an empty launch to `WaitingForUser` without sending a prompt.

Once the initial prompt has a durable command, losing the foreground wait
returns the existing Run ID and current dialog state. The prompt owner can
finish that same command. This response acknowledges launch only. A missing,
failed, fenced, or quarantined command cannot take this path.

Recover and idle resume freeze their source message and attachment references
before creating the replacement session, and retain that recovery assignment
while inventory is pending. Package continuations also retain their
structured-action identity and original edit-lock generation. A changed,
expired, or transferred lock fences delayed creation and prompt dispatch;
recovery never rebuilds its accepted context from current package files. These
private continuation bytes are not part of public Run DTOs or owner logs.
The recovery continuation also freezes the locked pre-claim Run status, current
step and queued-resume timestamp. A definitive create refusal restores that
snapshot and releases only its own assignment; an initial-create refusal uses
the existing crashed-launch path. Readiness deferral does neither. A stopped
Run or a newer assignment fences both handoff and failure handling.
If session creation was acknowledged but freezing the first-turn intent fails
with an uncertain database error, the live session and its assignment remain
owned. The dialog stays `Starting`; no model prompt or cleanup is issued. The
same worker replays the original acknowledgement and completes the handoff
after repair. Diagnostics distinguish this `scratch_create_handoff` stage from
create admission and retain safe SQLSTATE, constraint and cause identities
without SQL text, parameters, prompt contents or runner environment values.

## Process flows

### Start scratch run — local-direct happy path (Implemented)

The diagram shows the local-direct launch path. For addressed and multi-window upload launches (where Web commits `Pending` + `scratch_turn_input_bytes` first, yields `precondition`/`workspace_preparing` after commit, and publishes runtime objects through the supervisor), see [Scratch input delivery](scratch-input-delivery.md#process-flows).

```mermaid
sequenceDiagram
    actor U as Operator
    participant UI as Web UI
    participant W as Web tier
    participant DB as Postgres
    participant FS as Filesystem
    participant SV as Supervisor

    U->>UI: Click project plus or global scratch launch
    UI->>W: GET /api/scratch-runs/launch-options?projectId
    W->>DB: Load visible projects, branches, executor profiles, capabilities
    W-->>UI: Defaults and grouped runner/capability options
    U->>UI: Choose name, branch, prompt, runner, mode, effort, files
    U->>UI: Select MCPs, skills, agent packs, rules, restrictions
    UI->>W: POST /api/scratch-runs JSON or multipart
    W->>DB: Validate project role, executor profile, links, capabilities
    W->>SV: GET /health
    alt supervisor unavailable
        W-->>UI: 503 EXECUTOR_UNAVAILABLE
    end
    W->>DB: Pre-check shared scratch capacity
    W-->>UI: event-stream opens, frame precondition
    W->>FS: Resolve base branch and scratch branch
    W->>FS: git worktree add -b branch base
    W-->>UI: frame worktree_created
    W-->>UI: frame materializing(adapter)
    W->>FS: Materialize profile.json and instructions.md
    W->>DB: Re-check cap and commit run, workspace, scratch rows, staged turn_input_bytes, profile
    W->>SV: Reserve & upload launch uploads as Run-scoped runtime objects, link attachments, delete staging bytes
    W-->>UI: frame spawning
    W->>SV: POST /sessions with executor profile and adapterLaunch.env
    SV-->>W: 201 session handles
    W->>DB: Store supervisor and ACP session handles
    W-->>UI: frame session_ready
    W->>SV: POST /sessions/{sessionId}/prompt
    W-->>UI: frame launch_result (ScratchRunResponse)
```

A private launch uses an opaque managed branch. A Project team launch can
provide `branchName` or let the server generate it. An explicit branch name on
a private launch is refused before worktree creation.

### Dialog turn with uploads — local-direct happy path (Implemented)

For outbound multi-window uploads and `workspace_file_ref` confinement, see [Scratch input delivery](scratch-input-delivery.md#process-flows).

```mermaid
sequenceDiagram
    actor U as Operator
    participant UI as Scratch dialog
    participant W as Web tier
    participant DB as Postgres
    participant SV as Supervisor
    participant A as ACP adapter

    U->>UI: Send prompt with metadata or binary attachments
    UI->>W: POST /api/scratch-runs/{runId}/messages
    W->>DB: Lock run, verify input-ready dialog status, stage turn_input_captures/items/bytes
    W->>SV: Reserve & upload binary uploads as Run-scoped runtime objects
    W->>DB: Link ordered attachment rows, insert user message, delete transient staging bytes
    W->>SV: POST /sessions/{sessionId}/prompt
    SV->>A: ACP prompt with attachment references
    A-->>SV: session.update stream
    SV-->>W: session events
    W->>DB: Append assistant/tool messages from events
    W->>DB: Set WaitingForUser only when prompt finishes cleanly
    W-->>UI: 202 message response
```

File-write failure happens before the message row is visible and returns a
retryable `EXECUTOR_UNAVAILABLE`. Prompt-delivery failure after the DB commit
keeps the user message visible and uses the existing retryable/crashed dialog
status handling.

Message rules while the agent is busy (Implemented — [ADR-182](../decisions/adr-182.md)):

- `WaitingForUser` → the prompt arm: the message becomes the next turn at
  once — unless older rows are still `delivery = 'queued'`; then the new row is
  appended `queued` behind them and the oldest is dispatched first.
- `Running` → the busy arm: the row is appended with
  `delivery = 'steered'` (a `session.steer` names the running scratch prompt,
  whose incarnation advertised steering) or `delivery = 'queued'`; the dialog
  status is unchanged and the route answers 202 at acceptance with `delivery`
  (no `stopReason`). A refused steer flips the row `steered → queued`. A steer
  whose outcome is still unknown is answered `steered`: the row and its command
  are durable and the receipt fold settles them (an error would invite a
  resend — scratch has no idempotency key).
- `Starting`, `NeedsInput`, `Review`, `Crashed`, `Done`, `Abandoned` →
  `409 CONFLICT` (`Starting` has no session to steer or queue for yet; the
  composer offers no Send). `NeedsInput` keeps its refusal because the operator
  answers the pending permission in the panel; an agent run accepts a message
  there because its messages come from coordinators that cannot see a panel
  (ADR-182 D6).
- Queued rows are dispatched oldest first by `dispatchQueuedScratchMessages`
  after the previous turn's `WaitingForUser` commit, after a refused steer
  (live, or folded by recovery), by a send that finds older rows queued, and by
  a Recover — whose own message joins the queue behind them; the CAS
  `queued → prompted` guarantees one prompt per row. The composer has no
  client-side queue: a reload loses nothing.
- A queued row on a dialog that ended (`Review`, `Done`, `Abandoned` — a
  workbench Stop included) is never sent; the transcript reads it "Not sent".
  On a `Crashed` dialog it stays "Queued": Recover sends it first.
- The dispatch is detached from the turn that ends: the scratch prompt owner's
  `afterCommit` wakes `dispatchQueuedScratchMessages` without awaiting it, so
  the previous turn's application commits and returns while the dispatched
  turn still runs. Busy-arm rows leave the running turn's open transcript rows
  and usage alone — a steer's acceptance event closes the assistant row, a
  queued row's own dispatch starts the next turn.
- Local-package assistant runs (the Flow Studio dock, ADR-097) keep the
  `WaitingForUser`-only gate: the service refuses their busy send `CONFLICT`
  on every route — the generic message route included — and their composer
  offers only Stop while the agent works.

### Branch from a user request

A project Scratch Run with a retained local Git worktree can branch at a
recorded turn boundary. Immediately
before a user request is dispatched as a new agent turn, MAIster captures the
Git workspace and records which conversation content precedes that request.
A queued request gets its boundary when it reaches dispatch. An instruction
steered into an active turn shares that turn and has no separate pre-turn
checkpoint. Older messages carry a branch action only if a checkpoint exists.

The operator can edit the selected request and choose which original
attachments to send. Submission uses normal Scratch launch admission. The new
Run receives its own workspace and a fresh agent session with the recorded
conversation prefix. The selected request is sent once with the operator's
edits. The UI opens the new Run as soon as its session is ready, so the
operator can follow the reply live. Later messages and later workspace edits
stay in the source Run. An imported history row keeps its original checkpoint
in the source Run. New turns in the child receive their own checkpoints.
The child branch starts at the recorded Git HEAD. Captured workspace changes
appear as unstaged edits, and captured untracked files remain untracked.
Ignored untracked files fall outside the snapshot. External actions such as
publishing a pull request retain their original outcomes.

Branch admission requires permission to launch a Run and read repository
files, along with access to the source conversation. Readers of a derived Run
must retain access to its source chain and to the protected knowledge carried
through that chain. Git publication also checks the inherited source audience.
Project automations retain the audience at event creation and recheck source
visibility before execution.
The [Run data model](../db/runs-domain.md) records the
source request and the conversation versions at each boundary.

### Permission HITL in scratch dialog (Implemented)

P0-4's read-only saved-answer and reason feedback contract is specified in
[HITL](hitl.md#respond-refusal-reasons-p0-4--implemented). Scratch uses that
shared reason map; a `409 session_ended` names the ended session and offers
no retry (the crash boundary settles the dialog and closes the row), a
`410 permission_not_pending` closes the card, and a pending 202 or saved 503
retains the answer and offers only identical-payload retry. The scratch detail refresh must not clear refusal
feedback or reopen stored choices.

A delivered answer moves the dialog (and the run) `NeedsInput → Running` only
while the dialog is still `NeedsInput` and the run has no other open permission
row of the same host session (`markScratchPermissionDelivered`; an earlier
session's row holds no live request — 2026-09-28), so a stale retry of a delivered answer
never restarts a finished turn (`WaitingForUser`) or unblocks the next
request's dialog. A **parked** (`NeedsInputIdle`) project-less assistant
permission is answerable only by its launching user holding the live edit lock
— Recover's ADR-097 gate, checked in the respond route's claim under the run
lock before the answer is stored (`assertParkedAssistantAnswerable`): another
user gets `403 UNAUTHORIZED`, the launching user without the lock `409 CONFLICT
{reason: "edit_lock_not_held"}`, and nothing is stored either way. The same
gate runs again at the resume itself (`runScratchIdleResume`), which every
entry passes. That includes the checkpointed-session arm, whose answer was
stored while the run still read `NeedsInput`. It gates only a run still
parked: one another admission already moved is left to the claim's race. A
refusal there withdraws an answer that request itself stored (`response =
NULL`), so nothing can resume on it later; an identical answer already stored
belongs to whoever gave it and stays (2026-09-28 review fixes). A live
(`NeedsInput`) assistant permission stays answerable as before (ADR-096): only
the resume writes into the working dir (2026-09-27 review fix).

```mermaid
sequenceDiagram
    participant A as ACP adapter
    participant SV as Supervisor
    participant W as Web tier
    participant DB as Postgres
    actor U as Operator

    A-->>SV: session.permission_request
    SV-->>W: session.permission_request event
    W->>DB: Insert hitl_requests row
    W->>DB: Set scratch dialog NeedsInput
    W-->>U: Render permission card inside dialog
    U->>W: POST /api/runs/{runId}/hitl/{hitlRequestId}/respond
    W->>DB: Claim response
    W->>SV: POST /sessions/{sessionId}/input
    SV-->>A: Selected option or cancellation
    W->>DB: Set scratch dialog Running if still NeedsInput with no other open request
```

### Recover, review, promote, or discard (Implemented)

```mermaid
sequenceDiagram
    actor U as Operator
    participant UI as Scratch dialog
    participant W as Web tier
    participant DB as Postgres
    participant FS as Filesystem
    participant SV as Supervisor

    alt recover
        U->>UI: Recover crashed scratch run
        UI->>W: POST /api/scratch-runs/{runId}/recover
        W->>DB: Authenticate, then authorize on a minimal run lookup
        W->>DB: Load server-owned run, workspace, and ACP handles
        W->>DB: CAS runs.status Crashed -> Running (a lost CAS answers 409 CONFLICT)
        W->>SV: POST /sessions with resume handle
        W->>DB: Append the Recover text as a user row
        W->>SV: POST /sessions/{sessionId}/prompt
        W-->>UI: 202 recovered dialog state
    else review
        U->>UI: Stop session
        UI->>W: POST /api/scratch-runs/{runId}/stop
        W->>SV: DELETE /sessions/{sessionId}
        W->>DB: Set Review
        UI->>W: GET /api/runs/{runId}/diff
        W->>FS: git diff base...scratch branch
        W-->>UI: Shared diff DTO without uploaded files
    else promote or discard
        U->>UI: Promote or discard
        UI->>W: POST promote or discard route
        W->>FS: Merge or remove worktree
        W->>DB: Set Done or Abandoned
    end
```

Promotion (ADR-181) takes the inspector's mode — `local_merge`, `rebase_merge`
or `pull_request` — target-locked to `scratch_runs.target_branch ??
base_branch` (another target is `409 PRECONDITION`). A rebase lands the target
by fast-forward and records no merge commit; a PR goes through the workspace
run's publish and open cores (public branch name, find-or-create by head/base)
and the PR finalize settles the dialog `Done`. The scratch claim refuses while
any workbench operation holds the tree. `pr_state_scan` does not track scratch
PRs, so the git panel shows their state as not tracked.

Discard removes the worktree but does not delete uploaded run artifacts in V1.
Uploaded artifact retention is part of future typed artifact/blob-store policy.

Stop and discard re-read the dialog under the run's locks (`runs`, then
`scratch_runs`) inside their terminal transaction. A terminal loser changes no
status and emits no duplicate event. Discard still records a worktree removal
it already performed.

**R9 S2 contract (Implemented):** The winning Stop
(`Review` or `Abandoned`), non-workbench Discard, and shared workbench
`recordDrop` transaction closes every open permission row with `responded_at`
and the existing `_closed.reason = session_ended` marker. The operator's stored
choice remains evidence; `superseded_at` stays unchanged. Status and closure
commit together or neither commits. A repeated terminal call repairs legacy
open rows under the same run lock without another host deletion or event.
If Recover won that lock first, terminal replay must not close the successor's
permissions. A late stored-answer retry receives the existing closed-session
conflict and sends no input. Package Stop uses the creator gate without an edit
lock, matching package Discard; project runs retain `operateScratchRun`.

Permission notifications recheck the current incarnation and eligible dialog
state under the same run → scratch locks before inserting a request, rebinding
a stored answer or projecting `NeedsInput`. A notification already read when
Stop/Discard commits cannot reopen the terminal dialog or create another open
permission. A predecessor's notification cannot change its successor's
permission or deliver a stored answer to the old session.

The shared scratch authority lock takes `runs FOR NO KEY UPDATE`, then
`scratch_runs FOR UPDATE`. Canonical Scratch transcript writers take
`runs FOR KEY SHARE` and `scratch_runs FOR NO KEY UPDATE` before the transcript
allocator. This keeps the lesson audience stable while its trigger captures
each message and gives permission, recovery and projection writers the same
lock order. The PostgreSQL permission-terminal suite verifies that both
writers commit, preserving the message sequence and the open permission.

### Scratch terminal consumer incarnation fence (Implemented — R9 S3)

A scratch terminal observer must recheck the observed incarnation against the
run's current default-session incarnation under the run → scratch row locks,
before parking a permission or projecting exit/crash status. Host-session IDs
locate those incarnation rows; the incarnation IDs decide ownership, never the
resumable ACP handle. A stale terminal changes no status, permission or event
and logs `scratch-stale-incarnation-terminal-ignored`. Current terminals still
apply when lifecycle projection already marked their incarnation ended; Stop
and Discard's terminal state remains fenced against a late observer.

The actual runtime-events proxy can delay an old exit beyond successor create
ACK, but canonical ingestion labels that arrival `stale_epoch`; it does not
reach this observer. The owning transactional control explicitly supplies a
previously read old event after the successor is bound, alongside current-ended
incarnation and permission-park controls. It does not claim a reproduced live
network race.

## Reconciliation, grace and Recover (Implemented)

A scratch run has no compiled node, so the reconcile sweep treats it like an
agent run: a run with a live host session is skipped (`live-scratch-session`),
a run without one is skipped inside the grace window (`grace-window`,
`MAISTER_RECONCILE_GRACE_SECONDS`) and crashed past it (`agent-session-gone` →
`markScratchCrashed`). The **grace anchor** of a scratch run (project or
project-less) is the newer of its newest `role = 'user'` `run_messages.created_at`
and `runs.resume_started_at`, falling back to `runs.started_at`; an agent run
reads `runs.started_at` and a flow run its newest node attempt. Every scratch
host effect writes `runs.resume_started_at = now()` in the transaction that
commits its intent — the launch insert, a send's and the queued dispatch's
dialog flip to `Running`, the Recover claim and the idle-resume claim — and
turn completion and `markScratchCrashed` clear it. A retryable failure does not
clear it; every queued dispatch (a re-drive included) stamps it again, but the
re-drive never selects a run without an admissible incarnation, so a dead
session is never re-driven and its window runs out.

The recovery windows below are normative; each cell names its owner.

| State | Live owner | Owner after a web death / dead session |
| --- | --- | --- |
| run row committed, create not ACKed (launch or Recover) | the launching request | within grace: `grace-window` skip (anchor = the launch row / `resume_started_at`); past grace: `agent-session-gone` → `markScratchCrashed` → Recover |
| dialog `Running`, prompt in flight, session live | the prompt owner | `live-scratch-session` skip; the prompt owner worker applies the terminal |
| dialog `WaitingForUser`, session live, `queued` row (a process death between the completion commit and the detached dispatch) | the `afterCommit` dispatcher | the agent continuation worker's scratch arm, within one pass after `scratch_runs.updated_at + 5 s` |
| dialog `WaitingForUser`, `queued` row, no admissible incarnation | — | the scratch arm does not select the run (its query requires an admissible incarnation); the sweep crashes past grace; Recover sends the row first |
| dialog `WaitingForUser` after an admission yield or a queued dispatch's failed host bind (row back to `queued`, `error_code` set) | — | the scratch arm retries each pass while the incarnation stays admissible (each dispatch re-stamps the grace anchor); a failure after a command was issued leaves the row `prompted`, never re-sent |
| runs `Crashed`, dialog `Crashed` | — | Recover (CAS on `Crashed`); queued rows are sent first, then the Recover text |
| runs `Failed` (budget), dialog `Crashed` | — | terminal; Recover refused `scratch_not_recoverable`; queued rows read "Not sent" |
| runs `NeedsInputIdle`, dialog `NeedsInput` (host cap park) | — | the stored answer → `runScratchIdleResume` → respawn + `session/resume` → the re-raised permission is answered from the stored row; Recover refused with `next: "respond"` |
| runs `NeedsInputIdle` never answered, past the TTL | — | keep-alive Pass 2 abandons the run **and** the dialog (`Abandoned`); queued rows read "Not sent" |
| dialog `Review`, `Done` or `Abandoned` | — | terminal; queued rows read "Not sent" |

### Commit-to-admission recovery (Implemented — ADR-192 / R9 S1)

The continuation worker also owns a Running dialog left between its prompt-ready
commit and `session.prompt` admission. [ADR-192](../decisions.md#adr-192-durable-scratch-prompt-intent-before-command-admission)
requires each winning writer to freeze the exact owner and payload in that
status transaction. The sender and re-drive verify the snapshot under the
ledger admission transaction; an older completed operation on the same
incarnation does not block a later turn. An unsettled operation does.

Queued Scratch delivery loads the oldest row’s exact message, sequence and sender. After ambient lookup, admission rechecks the same queue head before claiming it. A historical message with an unknown sender can be dispatched without ambient facts. New ambient source witnesses are retained before dispatch and rechecked when serving shared transcripts, live events and HITL content.

| Durable state at a continuation visit | Required disposition |
| --- | --- |
| Running, current versioned intent, no command with its operation key | Under the run lock, use the frozen owner and payload in `issueOwnedPrompt`'s admission transaction; after commit, dispatch the original command once. Age only wakes the visit, never proves absence. |
| Running, current intent, command present in any unresolved, terminal-unapplied or retired state | Leave delivery to that command's owner/recovery; never generate another key or host effect for the row. |
| Running, intent bound to a prior assignment or incarnation | Refuse the stale intent and let the current status/owner transition win; never send it into a successor session. |
| Running, no intent (pre-upgrade or mixed-version writer) | Delivery is unknown. Surface a durable diagnostic directing the operator to Stop, then start a new run; the Crashed-run Recover API does not apply after Stop. Do not guess an owner or requeue a `prompted` row. |
| WaitingForUser with a queued row | The existing FIFO scratch arm remains the only dispatcher. Recover text queued behind earlier rows is a message operation when selected. |

S1 acceptance requires production-web death at each launch, queued dispatch,
direct send, Recover and D-A8 commit cut, followed by initialization on the
same DB and host. For new intents, one eligible continuation visit MUST admit
or find the original command; at most one ACP prompt effect may occur for its
logical operation. A package turn MUST retain its action ID, edit-lock
generation and prompt context. A null-intent legacy row MUST make the
limitation visible and MUST NOT send a prompt. The production restart controls live in
`dispatch-window.integration.test.ts` and run serially in the isolation lane.
Permission notices are idempotent by run, host session and request ID under the
run lock. Concurrent live/restarted observers must neither create a second HITL
row nor turn a successfully resumed stored answer back into NeedsInput.
The same-incarnation owner, terminal-unapplied command and tombstone controls
live in `prompt-owners.integration.test.ts`. Local evidence does not close the
hosted S5.2 gate.

**Recover** (`POST /api/scratch-runs/{runId}/recover`) is a CAS on
`runs.status = 'Crashed'`; the dialog must read `Crashed` too. It authenticates
before it parses the body and authorizes (project `operateScratchRun`, or the
ADR-097 assistant gate) on a minimal run lookup before the full recovery-row
load, whose `PRECONDITION` refusals name workspace, runner and package state
(2026-09-27 review fix). A refused Recover writes nothing and mints no
placement:

| `runs.status` | Host session | Answer |
| --- | --- | --- |
| `Crashed` | — | `202`; the claim CASes `Crashed → Running` and mints the `scratch_recover` placement |
| `Crashed`, dialog not `Crashed` | — | `409 CONFLICT {reason: "scratch_not_recoverable", status: "Crashed"}` — refused before the claim, or by the dialog check inside it |
| `Failed` | — | `409 CONFLICT {reason: "scratch_not_recoverable", status: "Failed"}` — a budget stop is deliberate |
| `NeedsInputIdle` | parked | `409 CONFLICT {reason: "scratch_not_recoverable", status: "NeedsInputIdle", next: "respond"}` — the stored answer resumes it |
| `Running`, `NeedsInput`, `Pending` | dead | `409 CONFLICT {reason: "scratch_not_recoverable", status}` — the sweep owns the crash; the operator waits at most one grace window |
| any, dialog `Review` or a live host session | live | `200 {action: "open"}` (unchanged) |

After the claim commits, the `202 {runId, action, dialogStatus}` body adds
`stopReason` when the recovery prompt ran; `delivery: "queued"` (with
`dialogStatus: "WaitingForUser"`) when the Recover text queued behind rows that
waited out the crash or its prompt's admission yielded (project runs); and
nothing more when the prompt was issued and awaits its owner's durable
application (`ScratchPromptContinuationPending` — the recovery is under way,
not refused). A fenced or
superseded yield still refuses, and a project-less assistant's yielded Recover
prompt keeps its row `prompted` and answers `503 EXECUTOR_UNAVAILABLE`
(2026-09-27 review fix).

**The queue survives the admission yield.** When a turn's prompt yields
before admission (`PromptIncarnationPending` — no durable incarnation yet, so no
prompt command was issued), `markScratchPromptRetryable` CASes the turn's row
`run_messages.delivery` `prompted → queued` (the launch row `NULL → queued`) in
the transaction that sets the dialog `WaitingForUser` with
`error_code`/`error_message`, so the row keeps its `sequence` and FIFO place,
and the send or Recover answers `202 {delivery: "queued"}` rather than an error
that would invite a second copy. A queued dispatch binds its host before its
winning claim and records a
bind refusal under the run lock while the dialog still waits. Its row remains
`queued` without a prompt-ready commit. A failure after admission never
turns an unresolved command back into a queued row. A bind refusal therefore cannot strand a `prompted` row under a Running
dialog.
Any other retryable failure came after a prompt command was issued: a re-send
under the same logical key would only re-attach to that command, whose own
recovery settles it, so the row stays `prompted` and the dialog `WaitingForUser`
with the error. An idle-resume re-prompt that fails returns only a row that
never owned a message-key command — the launch row (`delivery` NULL); a
`prompted` message row stays `prompted`, because re-driving it would collide
with its earlier command under `scratch_message:message:<id>:…` (2026-09-27
review fix). A local-package
assistant turn is never re-queued — its `package_*` owner carries the
operator's edit-lock generation, which no background dispatcher holds. A
definitive failure keeps `markScratchCrashed`: the row stays `prompted` (it was
sent and refused), Recover does not resend it, and the crash panel names why
through the run's terminal cause. A wait that ends before the prompt owner
applied (`ScratchPromptContinuationPending` — the host went away mid-turn) is
neither: the driver writes nothing, the durable owner worker applies the
command's outcome once it settles, and a host that never returns leaves the run
to the reconcile sweep's grace rule. Recover persists its text as a user row
before prompting, so on a project run a yield keeps it as a `queued` row
instead of dropping it; an assistant's row stays `prompted` and the Recover
answers `503`. A project launch whose first prompt's admission yields returns
its launch row to the queue the same way and answers its ordinary launch result
(`runStatus: "Running"`, `dialogStatus: "WaitingForUser"`) instead of
`EXECUTOR_UNAVAILABLE`, which would invite a second launch of the same work; a
project-less assistant launch still throws (2026-09-27 review fix).

**The scratch arm of the agent continuation worker** selects project
(`project_id IS NOT NULL`) `run_kind = 'scratch'` runs — a local-package
assistant never re-queues a row, see above — that are `Running` with the dialog `WaitingForUser` for at least
5 s (`scratch_runs.updated_at`), hold a `queued` row, and have a default run
session whose incarnation is admissible on the run's active assignment. It
wakes `dispatchQueuedScratchMessages` detached and never awaits the turn; the
dispatcher's `lockScratchRunRows`, its `WaitingForUser` check and the `queued →
prompted` CAS make a concurrent live wake a no-op, and `ORDER BY sequence`
keeps FIFO. The wake is fire-and-forget: its failure logs WARN
`scratch-redrive-failed` and the next pass retries. There is no attempt
counter: a re-queued row is retried each pass while its incarnation stays
admissible; only a turn that issued nothing — an admission yield or a failed
host bind of the queued dispatch — returns it to the queue.

**Idle resume after a host park.** A scratch permission is parked only by the
host's absolute cap (`MAISTER_PERMISSION_MAX_HOURS`). The turn's scratch event
consumer sees the host's `session.exited{reason: "checkpoint"}` while the
dialog is `NeedsInput` and parks the run through the shared `NeedsInput →
NeedsInputIdle` CAS (`markCheckpointedFromExit`, `markCheckpointed`'s SQL with
its own audit line), leaving the dialog `NeedsInput` and
the request open; the keep-alive sweeper's checkpointed arm and the respond
route's race-window arm park through the same CAS, so whichever runs first wins
(a checkpoint exit with no pending permission still ends the turn
`WaitingForUser`). The parked turn's own driver finds its prompt owner's
application `superseded`, or — when its wait ends before the owner applied, as
it does if the host goes down first — leaves the command to the durable owner
worker (`ScratchPromptContinuationPending`, the agent and flow drivers'
continuation rule), and yields like a fenced one: it writes nothing, so it can
never crash the run a later resume claims.

The operator's answer is stored and `runScratchIdleResume` runs: under the
scheduler lock `claimScratchIdleResume` re-checks the run is a `NeedsInputIdle`
scratch run and, for a project-less assistant, that its launching user still
holds the edit lock (outcome `not_locked`: the freed-slot gate — which has no
actor — leaves the run queued behind the others, `resume_requested_at =
now()`; the respond route's own resume gate refuses first, in the same
transaction, and withdraws the answer when that request stored it), cap-gates (a project run against the
flow/scratch pool through the host-pressure fence `effectivePoolCap` — a pressured host queues it like a full pool, ADR-183 D9 — a project-less assistant against
`MAISTER_MAX_CONCURRENT_ASSISTANTS`; at cap it stamps `resume_requested_at =
coalesce(resume_requested_at, now())` and answers `202 {state:
"resume-in-progress", runStatus: "NeedsInputIdle"}`), otherwise CASes
`NeedsInputIdle → Running` and mints a `resume` placement. The claim returns
that placement and the state it replaced (`status`, `current_step_id`,
`resume_requested_at`); a failure after it — loading the respawn rows, a
missing ACP handle, the create — rolls the claim back through
`rollbackScratchClaim` to exactly that state, queue key included, so a run the
freed-slot gate admitted goes back to its place in the C3 queue instead of
staying `Running` with no session. The gate drives the placement its own claim
minted, never a post-commit re-read of `runs.execution_assignment_id`, which a
newer generation could have replaced (2026-09-27 review fix).

The drive respawns the session with `session/resume` and re-prompts the
interrupted turn's own user row: the newest whose `delivery` is `prompted` or
NULL (the launch row), never a newer `queued` row (its own next turn) nor a
`steered` one (folded into the turn the resumed session restores). The owner
variant is `recovery`, the variant a Recover prompt uses for project and
assistant runs alike. When the resumed agent raises the permission again, the
scratch permission handler finds the answer stored for an EARLIER host session
(a request answered on the live session is its own delivery in flight, never an
answer for the next one) and delivers it only to the same request: the
canonical JSON of its `toolCall` without `toolCallId`, `status` and `_meta`
(the adapter mints a fresh `toolCallId` per call, and a subagent call's `_meta`
parent id) plus each option's `optionId` and `kind` (an option `name` can carry
session state, such as ExitPlanMode's context usage) must match the stored
row's; a request that cannot be canonicalized never fits. Option ids alone never
prove fit — they are the same for every tool. With several answers stored (the
host keeps parallel requests pending together), the one whose identity matches
is chosen, else the newest. When nothing matches and the park held several
requests, nothing is retired: this may be another of them, re-raised first, so
the stored answers wait for their own re-raise or the turn's completion
(`not_requested`), and this request is asked afresh (2026-09-28 review fixes).
A match rebinds that row in place (`requestId`, `options`, `toolCall`,
`supervisorSessionId`) and delivers the stored option through the enveloped
input command, stamping `responded_at` on the ack — no new request and no
`NeedsInput` flip. The ack writes no status: the dialog is already `Running`,
and an ack that lands after the turn completed or the run was stopped must not
undo either. The resume itself closes every request of an earlier session that
nobody answered (`responded_at` set, no answer; a retry answers `409
not_awaiting_input`): the resumed agent re-raises what it still needs. A failed delivery surfaces the request (`NeedsInput`, for the
operator's retry) only while the run and dialog are still `Running` and the row
is still unanswered and bound to that session and request (2026-09-28 review
fix). A mismatch in a single-request park closes the stored row undelivered (`responded_at`
set, `response._closed.reason = "request_changed"`; closed, not superseded — a
permission row supersedes only under an agent checkpoint pause, which
migration `0155`'s check and trigger enforce)
and records the new request as a fresh HITL row with the dialog `NeedsInput`
(2026-09-27 review fix). The turn's event consumer resumes the
new session's stream from the notices written since THAT session's first
incarnation: monotonic ids restart at 1 per host session, so an older session's
higher ids would make the host drop the re-raised request. A resumed turn that
completes without raising it goes `WaitingForUser` and the stored row is
closed (`_closed.reason = "not_requested"`). Every scratch terminal
(`markScratchCrashed`, a live `session.crashed`) closes the run's open
permission requests (a stored answer is marked `_closed.reason =
"session_ended"`), so a Recover's fresh session never inherits an answer given
to a dead one. The freed-slot admission gate forks `agent | scratch |
flow`, so a cap-deferred scratch answer is admitted on a freed slot by the same
claim. A host that is down at respawn answers `503` `delivery_unavailable`;
the claim rolls back and the run stays `NeedsInputIdle` with the answer kept.

## Capability composer lifecycle (Designed — FR-A/C/D/F)

The unified capability composer replaces the scratch prompt `<textarea>` with a
token-aware editor and threads a single autocomplete contract through three
phases. The token grammar, including package-qualified skill references, the
per-adapter materialization-target table, and the normalizer/matcher truth table
are frozen elsewhere and are **not** restated here: see
[acp-runners.md](acp-runners.md) (materialization targets per adapter) and
[flow-settings.md](flow-settings.md) (canonical-token normalizer + raw-text
matcher).

### Three-phase autocomplete source (Designed)

```mermaid
stateDiagram-v2
    [*] --> IntentEntry: composer opened (no session)
    IntentEntry --> IntentEntry: runner switch (re-filter + chip re-normalize)
    IntentEntry --> Submit: send prompt
    Submit --> Running: session_ready
    Running --> Running: available_commands_update (latest wins)
    Running --> [*]: stop / promote / discard
```

- **Intent entry (no session) (Designed).** Autocomplete is the **static
  enriched catalog** from `getProjectCapabilityCatalog`, filtered to the
  project's enabled+trusted packages and to the chosen runner's support. A
  runner switch during entry is an **instant client-side re-filter plus chip
  re-normalization** to the new runner's wire form — **no materialization, no
  spawn** happens during entry (D1, D10). Native/global agent commands are not
  shown yet because no session exists.
- **Submit (Implemented).** Materialization runs for the **final** chosen runner
  (broad policy below). The launch POST streams progress until the terminal
  result or sanitized error. Local worktree creation and materialization run
  before commit. The first committed frame supplies the Run ID and dialog URL
  at `spawning` (local) or `workspace_preparing` (addressed). The launcher
  opens the durable Run, which may still be `Pending` or `Starting`. Only
  acknowledged sessions can emit `session_ready`. See the
  [launch stream contract](../api/async/web-runs.asyncapi.yaml).
- **Running (Designed).** Autocomplete keeps the static project-skill catalog as
  the floor, then adds the live ACP `available_commands_update` snapshot
  (latest-wins per session — the feature stops discarding this event) plus static
  subagents (claude-only; subagents never appear in the `availableCommands`
  stream). The static floor prevents a freshly resumed or slow-to-report session
  from losing package-skill suggestions; live commands add native/global runner
  commands and enrich matching skills with live descriptions/hints. The snapshot
  is exposed scratch-only via `GET /api/scratch-runs/[runId]/commands`, returning
  `[{ name, description, hint? }]` (FR-A2). Names are surfaced **as emitted**
  (codex `$x`, claude bare / `mcp:`); the composer maps them to canonical refs
  through the catalog.

### Scratch materialization policy (Implemented — broad)

Scratch materialization is **broad**. On submit, MAIster materializes
**all** enabled+trusted+runner-
supported **skills + subagents** as **files** for the final runner (per the
adapter materialization target in [acp-runners.md](acp-runners.md)). Skill and
subagent files are **lazy-loaded by the agent** — MAIster materializes the files
and does **not** dump their instructions into the prompt. **MCP stays
selected/defaults** because each stdio MCP is a live process (D7, FR-C3).

Project Scratch has no implicit package owner. First messages and follow-ups
use the [launch snapshot](../database-schema.md#scratch_capability_profiles)
to resolve skill tokens. Use `@skill:team-api:check` to disambiguate a
short name shared by packages. The local adapter home uses the same
[package aliases](packages.md#member-names) as the addressed path, where
Web projects the files before sealing the Scratch workspace inputs.
Older profiles without a captured package selection keep their previous
names.

Because skills are always broad, the launch UI presents them as **read-only
"all included"** (no skill scoping). A submitted `capabilities.skillIds` is
**ignored** — not validated and not honored — and the launcher does not send
one. MCP/rules/restrictions/agent-definition selections are still honored.

## Structured logs

Scratch implementation logs are structured application logs (`pino`), not
user-visible dialog messages. Logs MUST include stable identifiers and MUST NOT
include private scratch titles, prompts, diffs, file contents, uploaded file
bytes, branch names of private runs in admin/denied logs, API tokens, executor
environment values, or secret material (zero-content-logging invariant).

| Event | Level | Required context |
| --- | --- | --- |
| `scratch_run.launch.requested` | INFO | `projectId`, `userId`, effective `visibility`, effective `runnerId`, resolution tier, `baseBranch`, optional branch presence, work mode, reasoning effort, attachment counts and bytes |
| `scratch_run.launch.rejected` | WARN | `projectId`, `userId`, `code`, field/reason, proof no later side effect occurred when applicable |
| `scratch_run.upload.stored` | INFO | `runId`, `messageId` or `launch`, `projectId`, `userId`, `fileName`, `byteSize`, `sha256` |
| `scratch_run.upload.rejected` | WARN | `runId` when available, `projectId`, `userId`, `code`, limit/path reason |
| `scratch_run.prompt.sent` | INFO | `runId`, `messageId`, `sequence`, `attachmentCount`, `uploadedByteSize` |
| `scratch_run.prompt.completed` | INFO | `runId`, `messageId`, stop reason, next dialog status |
| `scratch_run.capabilities.materialized` | INFO | `runId`, selected ids by kind, profile digest, downgrade count |
| `scratch_run.workspace_groups.query_failed` | WARN | project ids or run ids involved, error code/message only |
| `scratch_run.visibility.changed` *(Implemented)* | INFO | `runId`, `projectId`, `actorUserId`, `fromVisibility`, `toVisibility`, `trigger` (`manual` \| `link_task` \| `task_material`) |
| `scratch_run.visibility.denied` *(Implemented)* | WARN | `runId`, `projectId`, `viewerUserId`, `reason`, `action`, `tokenKind` (never prompt or title) |
| `scratch_run.task_linked` *(Implemented)* | INFO | `runId`, `projectId`, `actorUserId`, `taskId`, `promotedVisibility` |
| `admin.operational_stop` *(Implemented)* | INFO | `adminUserId`, `runId`, `projectId`, `runKind`, `visibility`, `nextStatus`, `supervisorStopped` (never prompt or title) |

### S5.2 durable reply ownership (implemented; hosted CI qualification pending)

The production partition control P1 exposed a lost reply after web death: the
command owner completed, but the request-local transcript writer was gone.
Reply text, thoughts, tool updates and usage must have one durable canonical
writer. User messages and local notices, including Studio Flow assistant action
results, share its allocator lock. Completion
waits for the transcript cursor through terminal command evidence before
unlocking a subsequent turn. See the [event-plane ownership contract](execution-event-plane.md).
P1 and a subsequent-turn control must preserve one reply per command and ordered
user/assistant rows across restart; disabling durable scratch projection must
restore P1's missing-result failure.

Deploy this ownership change with the old web instances stopped before the new
instances start (operator steps: [deployment](../deployment.md) §15). Mixed
versions would retain the old request-local reply writer beside the new
canonical writer and are not qualified. Retained messages remain
in place; this change does not rewind cursors or repair previously skipped
history automatically.

### Scratch Structured Ask (Implemented)

The request binds to the exact admitted prompt and incarnation. Stop and terminal settlement close its open questions. [R1 contract](hitl.md).

## Per-conversation visibility controls (Implemented — ADR-233)

The [personal Scratch API](external-personal-workspaces.md#private-scratch) restricts every view and message to the project Run author. A shared Run remains absent from peer token listings. A new text message compares the current user message ID while holding the native Run and dialog locks. The stop service verifies the actor before teardown and at command admission. The administrative slot stop independently checks its administrator session. Web and external requests use the same recovery and discard services. A reviewed excerpt creates a literal comment without linking the conversation. Only a confirmed link can widen visibility through this interface.

Project-scoped scratch runs carry an explicit `visibility` (`'private' | 'project'`,
`NOT NULL`) with `'private'` as the default for new launches. Migration 0440 backfills pre-existing rows to `'project'`. Point guards and SQL predicates in `web/lib/scratch-runs/visibility.ts` share the Scratch ownership policy across application reads and actions.

### Visibility allow-list and authorization matrix (Implemented)

| Visibility | Viewer relationship | Project RBAC check | Outcome |
| --- | --- | --- | --- |
| `'private'` | Author (`created_by_user_id === viewer.id`) | `requireProjectAction(projectId, action)` (`readScratchRun` for `viewer+`, `operateScratchRun`/`renameScratchRun` for `member+`) | Allowed if active membership & action hold; `404 PRECONDITION { reason: "run_unavailable" }` if removed from project (`EDGE-VIS-02`), `403 UNAUTHORIZED` if demoted to `viewer` on mutate (`EDGE-VIS-03`). |
| `'private'` | Any non-author (member, owner, **or global admin**) | Ignored for disclosure | The browser or external unavailable-resource refusal below protects title, prompt, diff, file, transcript, HITL and existence (`EDGE-VIS-01`). |
| `'private'` | External API / MCP token (`ownerUserId === null`, project/service/agent) | — | Omitted from lists and generic `404 NOT_FOUND` on external Run access (`VIS-06`). Personal tokens check `ownerUserId === created_by_user_id`. |
| `'project'` | Any active project reader / global admin | Standard `requireProjectAction` (`readScratchRun` / `operateScratchRun` / `renameScratchRun` / `readRepoFiles`) | Existing project RBAC holds unchanged (`VIS-03`). |
| Missing `scratch_runs` row for `run_kind = 'scratch'` | Any actor | — | The surface returns its unavailable-resource refusal. Lists omit the Run through `scratchRunVisibleSql` (`EDGE-VIS-12`). |

### Visibility state transitions and task-link promotion (Implemented)

| Operation | Preconditions & lock order | State transition & invariants | Refusal contract |
| --- | --- | --- | --- |
| `POST /api/scratch-runs` (`launchScratchRunStaged`) | `requireProjectAction(projectId, "launchRun")`; `visibility` normalized (`"project"` if `linkedTaskId` set and omitted, else `"private"`) and hashed into `launchDigest` | Inserts `scratch_runs.visibility`; identical `launchKey` replay returns original run; pre-0440 receipts use the original digest and implicit Project team launch mode; a changed launch visibility rejects | `{ visibility: "private", linkedTaskId }` → `409 PRECONDITION { reason: "linked_task_requires_project_visibility" }`; `launchKey` mismatch → `409 CONFLICT` |
| `PATCH /api/scratch-runs/{runId}/visibility` (`updateScratchRunVisibility`) | Same-origin author session + active `operateScratchRun`; acquires `lockScratchRunRows(tx, runId)` (`runs FOR NO KEY UPDATE` → `scratch_runs FOR UPDATE`) | Updates `visibility`, `visibility_changed_at`, `visibility_changed_by`; idempotent no-op if unchanged; hiding refuses if `linked_task_id IS NOT NULL` or `product_task_materials` row exists | Non-author on `private` → `404 run_unavailable`; non-author on `project` → `403 UNAUTHORIZED { reason: "scratch_visibility_author_only" }`; linked → `409 CONFLICT { reason: "scratch_linked_to_task" }` |
| `POST /api/scratch-runs/{runId}/link-task` (`linkScratchRunToTask`) | Same-origin session + `authorizeProjectScratchRun(operateScratchRun)`; acquires `lockScratchRunRows(tx, runId)`; verifies `taskId` belongs to `run.projectId`; requires `confirmShare: true` if currently private | Sets `linked_task_id = taskId` and atomically promotes `private -> project` (recording `visibility_changed_at`/`visibility_changed_by`) in same tx; unlinking is out of scope | Same `taskId` → idempotent `200 { alreadyLinked: true, promotedVisibility: false }`; different `linkedTaskId` → `409 CONFLICT { reason: "scratch_already_linked" }`; foreign task → `409 PRECONDITION` |
| `POST /api/projects/{slug}/task-material` (`attachProductTaskMaterial`) | Locks `projects FOR NO KEY UPDATE` (if `create`) → `lockProjectWriteGrant` → `runs FOR NO KEY UPDATE NOWAIT` → `scratch_runs FOR UPDATE NOWAIT` | Checks scratch visibility before receipt lookup and author acknowledgement before a new private attachment; promotes `private -> project` and sets `linked_task_id` only if currently `NULL` in same tx | Non-author on `private` → `404 run_unavailable`; lock contention (`55P03`) → `409 CONFLICT { reason: "run_write_busy" }` |

### Git, request, and stream boundaries

Private launches use an opaque managed branch. Custom names require Project team visibility. Shared project Git catalogs, tree and file reads, and launch-base admission enforce current Scratch ownership and visibility for managed local refs and their commits. A permitted base is pinned before checkout. The rule governs application entry points in legacy shared repositories. Upstream references retain their existing repository authority. Automatic archiving preserves private Scratch work locally, and managed refs without a workspace or archive receipt stay hidden. A visibility change governs later MAIster access and cannot recall material already published.

A Git tag can retain a release commit after its branch is removed. The application can resolve such a source when every managed Scratch and archive ref is authorized for the current audience. Legacy shared clones with hidden or unclassified managed refs require a visible containing branch for those commits.

After a Scratch retains personal memory, branch export, branch handoff, PR creation and PR finalization return `409 CONFLICT` with `scratch_personal_memory_protected`. Git action availability follows the same rule. The operator can start a fresh project-visible Scratch to share new work.

Ordinary browser content refusals use `404 PRECONDITION` with `details.reason: run_unavailable`. External Run routes use generic `404 NOT_FOUND` with `message: resource not found`. Structured Ask option reads apply the same visibility policy and retain their unavailable-question or unavailable-resource body. Run-issued Product publication remains scoped to the current owner, assignment and producing turn.

Point checks gate the initial read. Scratch detail checks again after assembling the response and uses the current visibility and linkage metadata. Diff, file lists, transcript pages, and external reads check again before returning content after I/O. Rename, message admission, recovery placement, permission acceptance, and interrupt command admission authorize under the Run and Scratch locks. Recovery admission retains the placement and prompt in one transaction. A permission denied at the lock leaves its answer and assignment untouched. An admitted recovery, answer, or cancel command proceeds through its existing durable delivery owner. A Product follow-up retains the pinned source’s current visibility in addition to its own. Transcript, artifact and runtime-object streams recheck visibility before returning the next chunk after a hide.

### Read-model, webhook, admin, and sweep isolation (Implemented)

- **Read models & attention:** Portfolio, active workspace rail, Project board, `/runs`, HITL `/inbox`, `decisions`, `updates`, `/activity`, `AttentionStream`, notification digests, and Product workspace queries filter via `scratchRunVisibleSql` / `runIdVisibleToViewerSql` for all roles including global admins. The attention stream emits a project-scoped `conversations` invalidation on visibility changes so open Product rails and personal archives re-read current state.
- **Outbound webhooks:** The outbox records private-at-emission facts for internal attention and consumes their external fanout eligibility in the same insert. The delivery worker suppresses currently private Runs at fanout and checks again at the sender after destination resolution. A later share does not publish previously private facts.
- **Project automation:** The domain outbox records whether a fact was emitted by a private Scratch Run. Project agent schedules, reviewed event appointments, and Brain consumers check both that retained restriction and current visibility before admitting a new effect. A later share leaves prior private facts restricted. Attention and system consumers still receive their authorized facts.
- **Admin operational telemetry & stop:** Global admins see anonymized slot telemetry on `/admin/execution-host` (`loadRunTimings` + `run_cost_rollups`, `type: "private_scratch"`, `title: null`, `href: null`, `canOpen: false`, `canOperationalStop: true`) and anonymized aggregate counts/costs on `/observatory` (with `/runs` drill-down still omitting non-author private scratches), and can stop stuck slots via `POST /api/admin/execution-host/slots/{runId}/stop` (`stopOperationalSlotAsAdmin`, calling `promoteNextPending`, returning strictly `{ ok, runId, runStatus, supervisorStopped }`) while still getting `404` on all content routes. See [execution-hosts.md](execution-hosts.md).
- **System sweeps:** `reconcile`, `keepalive-sweeper`, `workspace-gc`, `continuation-worker`, and `MAISTER_MAX_CONCURRENT_RUNS` continue operating system-wide over `private` scratches identically to `project` scratches.

### Shared Knowledge workspace (Implemented)

Both audiences use currently granted project read tools. Private Scratch can use personal recall when enabled. Personal disclosure or selection of private learning evidence fences the Run to the owner. Project sharing then requires a clean successor with independent session and workspace.

[Workspace contract](shared-knowledge-workspace.md).

Projectless Flow Studio Scratch uses the owner-only `scratch-personal-memory` tool profile when memory use is enabled. It admits personal search and exact read during an accepted turn and checks the current owner, assignment and preference before returning content. The first eligible prompt pins the effective guide and personal knowledge language.

New project and Studio Scratch Runs record that lesson sources are tracked from launch. Assistant messages and results can support a lesson even when the agent never used a Knowledge tool. Extraction checks the recorded audience and source restrictions. A lesson from a checkpoint branch also depends on its source Runs. Project lessons require every ancestor to remain project-visible, and personal lessons require every ancestor to remain readable by the owner. For older Runs whose source history cannot be established, an independently attributed owner message can still be selected.

An accepted private lesson retains the exact personal revisions and project grants used by its source. Reading, searching, or reusing a derived page, and replaying a dependent answer, require the owner to retain access to those sources. Forget, expiry, source deletion, and lost grants also apply through a chain of accepted lessons.

## Expectations

- Scratch launch MUST select an effective platform ACP runner without collapsing runners that share an adapter, keep the prompt as the primary command-box surface with compact expandable selectors, and resolve an omitted `branchName` from server state.
- Scratch launch MUST validate project visibility, runner readiness, branch availability, shared live-session capacity, prompt/file rules (empty prompt with uploaded files rejected `400 CONFIG` `validation_error`; empty prompt without uploads opens a waiting dialog), capability IDs, upload limits, and the `{ visibility: "private", linkedTaskId }` prohibition (`linked_task_requires_project_visibility`) before any filesystem, DB, or supervisor side effect.
- Scratch uploads MUST NEVER be written under `workspaces.worktree_path`; new uploads MUST stage durably and publish as Run-scoped `attachment` runtime objects (`execution_runtime_objects`, `storage_path = null`, deterministic `ordinal`, Implemented — `ADR-245`), while historical pre-0507 rows remain server-only with rootless `artifactRef` and zero raw host paths exposed in API responses.
- Scratch dialog message sends MUST be append-only with monotonic sequence per run and serialized under `lockScratchRunRows` (`runs FOR NO KEY UPDATE` then `scratch_runs FOR UPDATE`), allowing at most one owned prompt per run with steers/queued rows reconciled via `dispatchQueuedScratchMessages` (`ADR-182`).
- Scratch capability selection MUST snapshot platform/project/Flow-package choices before supervisor session start and (in V1) pass profile/instructions handoff without claiming native adapter provisioning.
- Newly launched project-scoped scratch runs MUST default `scratch_runs.visibility` to `'private'` (unless `visibility: "project"` is requested or `linkedTaskId` is set; pre-existing rows backfill to `'project'`), and `linked_task_id IS NULL OR visibility = 'project'` MUST hold atomically under `lockScratchRunRows` and `scratch_runs_linked_task_visibility_check` (`Implemented`, `ADR-233`).
- When `scratch_runs.visibility = 'private'`, `authorizeProjectScratchRun`, `scratchRunVisibleSql`, and `runIdVisibleToViewerSql` MUST restrict read, stream, mutate, HITL, workbench, and `/api/v1/ext/**` access exclusively to `created_by_user_id` with active project action (or matching personal `ownerUserId`), failing closed for all non-authors including global admins and non-personal tokens with the browser or external `404` contract above (`Implemented`, `ADR-233`).
- Project-less local-package assistant runs (`project_id IS NULL`, `local_package_id` set) MUST hold the separate `MAISTER_MAX_CONCURRENT_ASSISTANTS` pool without consuming `MAISTER_MAX_CONCURRENT_RUNS` and MUST be crashed by the reconcile sweep (`loadCandidates` / `classifyRunReconcile`) when their supervisor session dies past the grace window.
- Project-grouped active workspace views MUST include visible Flow and scratch runs and distinguish `Running`, `WaitingForUser`, `NeedsInput`, `NeedsInputIdle`, `HumanWorking`, `Review`, and `Crashed`, while task boards MUST filter strictly to `runs.run_kind = "flow"`.
- Scratch detail MUST keep the transcript and composer as the primary landing surface with Files, Diff (`files`/`perFile` renderer, uploads excluded from git diff), Evidence, and Timeline in secondary workbench tabs alongside [`workbench-lifecycle.md`](workbench-lifecycle.md) actions.

## Edge cases

| Case | Response / behavior |
| --- | --- |
| Invisible project or project without membership | `409 PRECONDITION`; no filesystem or supervisor side effects. |
| Missing/unready runner override or unsupported runner profile | `409 PRECONDITION` or `503 EXECUTOR_UNAVAILABLE` depending on validation vs runtime availability. |
| Empty input | A launch without a prompt or uploaded files opens a waiting dialog. A binary launch requires a prompt. A follow-up with empty content requires a `file_path` in either encoding or a binary `files` part, including a [pasted image](clipboard-image-paste.md). Notes and issue URLs alone are insufficient. Invalid requests return `400 CONFIG` without side effects. |
| Invalid base branch or branch name | `409 PRECONDITION`; no worktree is created. |
| Scratch branch already exists or worktree path is occupied | `409 PRECONDITION` or `409 CONFLICT`; no supervisor session is started. |
| Shared live-session capacity is full | `409 CONFLICT` or `409 PRECONDITION`; launch capacity is not queued (the message queue is per dialog and server-side — ADR-182). |
| Too many files or oversized file/multipart payload | `413 CONFIG` (`reason: "payload_too_large"` or `"json_body_too_large"`) for streaming/payload byte caps, or `409 PRECONDITION` for per-file/count limits; no DB attachment row is committed. |
| Unsafe upload filename/path after sanitization | `409 PRECONDITION`; no file is written outside the run artifact tree. |
| File write failure | `503 EXECUTOR_UNAVAILABLE`; launch cleanup is best effort and message rows remain invisible. |
| Second message while `Running` | `202` with `delivery: "steered"` or `"queued"`; the running prompt is untouched and the row is appended at once (Implemented — ADR-182). A message while `Starting` (no session yet), `NeedsInput` or a terminal state stays `409 CONFLICT`. |
| Steer refused after the turn ended | The row flips `steered → queued` and, the dialog being `WaitingForUser`, is dispatched by the conversion; a concurrent dispatcher finds the dialog `Running` (or loses the `delivery` CAS) and returns `{dispatched: false}` — one prompt, no error. |
| Web process dies between the previous turn's completion and the queued dispatch, or a dispatched queued row fails retryably | The rows stay `queued` and visible ("Queued") — a row whose prompt yielded before admission returns to `queued` at its `sequence`; the agent continuation worker's scratch arm re-drives the oldest once the dialog has been `WaitingForUser` for 5 s and the session is admissible (Implemented — ADR-182 A4 closed). |
| A steer's answer is lost and its outcome is unknown | `202` `delivery: "steered"`; the receipt fold settles it later — injected (stays "Steered") or refused (flips to "Queued" and the fold wakes the dispatcher). |
| The dialog ends (Stop, `Done`, `Abandoned`) or crashes with rows `queued` | Ended (or runs `Failed`): the rows are never sent and read "Not sent". Crashed: Recover queues its own message behind them and the oldest is sent first. |
| Recover on a run that is not `Crashed` | Checked in order: a removed workspace or a `Done`/`Abandoned` dialog → `409 PRECONDITION`; a `Review` dialog or a live host session → `200 {action: "open"}`; otherwise a run or dialog that is not `Crashed` → `409 CONFLICT {reason: "scratch_not_recoverable", status, next?}` (`Failed` terminal; `NeedsInputIdle` → `next: "respond"`; a live status with a dead session waits for the sweep). No placement, no status change. A lost Recover CAS answers `409 CONFLICT` without a reason. |
| Supervisor unavailable before launch | `503 EXECUTOR_UNAVAILABLE`; no worktree, DB run, or upload side effect occurs. |
| Supervisor prompt delivery fails after message commit | Admission yield, or a queued dispatch's failed host bind whatever its code (nothing was issued): the dialog goes `WaitingForUser` with `error_code`, the row returns to `queued` for the re-drive and the send answers `202 queued`. Another retryable failure (the command was issued): the dialog goes `WaitingForUser` with `error_code`, the row stays `prompted` and the command's recovery settles it. Definitive: the dialog crashes and the row stays `prompted` (Recover does not resend it). The user message stays visible. |
| Execution host parks the turn under outbox pressure (prompt rejected `session_checkpointed`, or the prompt refused `event_outbox_backpressure`) | The retryable arm (`markScratchPromptRetryable`) keeps the dialog `WaitingForUser` and records `scratch_runs.error_metadata = {cause: "host_pressure"}` beside `error_code`/`error_message`; the detail DTO exposes `errorMetadata.cause` and the conversation shows the `scratch.hostPaused` notice while the cause is set and the dialog is `WaitingForUser` (Implemented — ADR-183). The next Send still targets the existing host session: the send-time `session/resume` of a checkpointed scratch session is not handled here (ADR-182's A4, closed 2026-09-26, re-drives queued rows only once the session is admissible) — until it lands, a send after a host park may fail and the operator Recovers. |
| The turn's prompt is quarantined while still `accepted` — its terminal event could not be stored (`execution_event_skips` `payload_unstorable`, `terminal_unstorable`) or its receipt disagreed | The turn fails instead of yielding forever: the dialog goes `WaitingForUser` with `error_code: "CONFLICT"` and `scratch_runs.error_metadata = {reason: "prompt_terminal_conflict", causeCode}`; the row stays `prompted` and is not resent; the send (or Recover) answers `409 CONFLICT` for the typed conflict; the next Send starts a new turn. Every scratch turn meets it in `sendScratchPromptAndProjectEvents`, once its events stopped projecting (Implemented — ADR-184 amendment 2026-09-28). |
| Permission answered after the host session ended (host 410 `session_ended`, a reason-less 410, or `permission_not_pending` over a `crashed \| exited \| lost \| deleted` incarnation) | `409 CONFLICT {reason: "session_ended"}`; the respond route writes no run or dialog state and keeps the answer; the `session.crashed` projection crashes the dialog and closes its open permission rows (Implemented — ADR-177 2026-09-26). `410 {reason: "permission_not_pending"}` on a live session closes the row and its response assignment in one transaction. A `session_checkpointed` 410 parks the run `NeedsInputIdle` and the answer resumes it, never `Crashed`. |
| Identical retry of an answer whose row was closed undelivered (`response._closed`) | Refused with the closing reason, never `200` "already delivered": `session_ended` → `409 CONFLICT {reason: "session_ended"}`, `request_changed` / `not_requested` → `409 CONFLICT {reason: "not_awaiting_input"}`, `permission_not_pending` → `410`; the dialog is not moved (2026-09-27 review fix). |
| Parked assistant permission answered by another user, or by its launching user without the edit lock | `403 UNAUTHORIZED` or `409 CONFLICT {reason: "edit_lock_not_held"}`; nothing is stored and the run stays `NeedsInputIdle` (2026-09-27 review fix). An answer the live path stored just before the host parked the session gets the same refusal at the resume while the run is still parked; the run is parked, and the answer withdrawn if that request stored it (2026-09-28 review fix). |
| A stop or discard races another terminal writer | Re-read under the run's locks, stop writes nothing once the dialog is terminal and discard once it is `Done \| Abandoned`, so the loser emits nothing and `run.abandoned` is emitted once (2026-09-27 review fix). |
| Promote merge conflict | `409 CONFLICT`; run remains `Review` and the worktree stays available. |
| Shared lifecycle drop from scratch detail | Preserve first, remove only a MAIster-owned worktree, set `removed_at`, and mark non-`Done` runs/dialog metadata `Abandoned`. |
| Composer launch canceled mid-stream (Implemented — FR-F2) | Before commit the server cancels preparation and cleans up the temporary worktree and branch. After commit a disconnect leaves the Run with its durable owner. Retry the same `requestId` to recover a lost response. Use Stop when available to request quiescence. |
| Recovering a `Crashed` scratch run under `<RunStreamProvider>` (`EDGE-PERF-05`, Implemented) | Opening a `Crashed` scratch run holds 0 `/api/runs/{runId}/stream` sockets; a successful `recover()` calls `router.refresh()` so `ScratchRunDetailLayout` re-renders with `Running` and re-activates `<RunStreamProvider>` without wiping error alerts or re-fetching the static capability catalog. |
| `EDGE-VIS-01` *(Implemented)*: Non-author (including global admin) requests `private` scratch route (`/api/scratch-runs/{runId}*`, `/api/runs/{runId}/*`, `/api/v1/ext/runs/{runId}*`, HITL) | Browser routes use their unavailable Run `404` or RSC `notFound()`. External Run routes use generic `404 NOT_FOUND`. Both omit private content. |
| `EDGE-VIS-02` *(Implemented)*: Author of a `private` scratch is removed from the project | Author receives `404 PRECONDITION { reason: "run_unavailable" }` on point routes and the run disappears from all lists and rails. |
| `EDGE-VIS-03` *(Implemented)*: Author of a `private` scratch is demoted to project `viewer` | Author retains read access (`readScratchRun`), loses write/mutate/visibility access (`operateScratchRun` → `403 UNAUTHORIZED`). |
| `EDGE-VIS-04` *(Implemented)*: Launch request supplies `{ visibility: "private", linkedTaskId }` | Refused before worktree, DB, or supervisor side effects with `409 PRECONDITION { reason: "linked_task_requires_project_visibility" }`. |
| `EDGE-VIS-05` *(Implemented)*: `launchKey` replay with identical vs changed `visibility` | Identical effective `visibility` replays the original run; changed `visibility` under the same `launchKey` refuses with `409 CONFLICT`. |
| `EDGE-VIS-06` *(Implemented)*: Author attempts `project -> private` while `linked_task_id IS NOT NULL` or `product_task_materials` exists | Refused `409 CONFLICT { reason: "scratch_linked_to_task" }`; DB CHECK `scratch_runs_linked_task_visibility_check` also rejects `(linked_task_id IS NOT NULL, visibility = 'private')`. |
| `EDGE-VIS-07` *(Implemented)*: Non-author attempts `PATCH /visibility` on `project` vs `private` scratch | `403 UNAUTHORIZED { reason: "scratch_visibility_author_only" }` on `project` scratch; `404 PRECONDITION { reason: "run_unavailable" }` on `private` scratch. |
| `EDGE-VIS-08` *(Implemented)*: `POST /link-task` with same `taskId`, different `taskId`, or foreign-project task | Same `taskId` → idempotent `200 { alreadyLinked: true, promotedVisibility: false }`; different `taskId` → `409 CONFLICT { reason: "scratch_already_linked" }`; foreign-project task → `409 PRECONDITION`; unconfirmed private source → `409 CONFLICT { reason: "scratch_share_confirmation_required" }`. |
| `EDGE-VIS-09` *(Implemented)*: Concurrent `POST /link-task` vs `PATCH /visibility { visibility: "private" }` | Serialized under `lockScratchRunRows(tx, runId)`; second racer waits. If hiding wins, an unconfirmed link leaves the Run private and unlinked. Final DB state always satisfies `linked_task_id IS NULL OR visibility = 'project'`. |
| `EDGE-VIS-10` *(Implemented)*: `attachProductTaskMaterial` on `private` scratch or under row lock contention | Locks `runs FOR NO KEY UPDATE NOWAIT` → `scratch_runs FOR UPDATE NOWAIT` (`55P03` → `409 CONFLICT { reason: "run_write_busy" }`), checks visibility before receipt lookup (`404 run_unavailable` for non-author), promotes `visibility -> 'project'`, and sets `linked_task_id` only if currently `NULL`. |
| `EDGE-VIS-11` *(Implemented)*: Teammate archives a `project` scratch, author hides (`project -> private`), then re-shares (`private -> project`) | Hidden from teammate's rail and archive while `private`; personal `product_run_archives` row stays intact and reappears on re-share. |
| `EDGE-VIS-12` *(Implemented)*: Orphan `runs` row (`run_kind = 'scratch'`) missing its `scratch_runs` row | Fails closed (`404 PRECONDITION { reason: "run_unavailable" }` on point access, omitted from `scratchRunVisibleSql` list queries). |
| `EDGE-VIS-13` *(Implemented)*: Private scratch emits HITL permission, crash, completion, or webhook event | Author's `decisions`/`updates`/`AttentionStream` update normally; teammates and global admins receive zero ticks/events and external project webhooks emit zero deliveries. |
| `EDGE-VIS-14` *(Implemented)*: Admin Active Slots, operational stop, and structured logs on a `private` scratch | Private title, prompt, branch, and error text are strictly absent from `/admin/execution-host` Active Slots, `POST /api/admin/execution-host/slots/{runId}/stop` response, and all `pino` logs. |
| Hiding commits while a teammate is reading detail, renaming, recovering, or answering a permission | Detail returns `404` before releasing assembled content. Rename, recovery, and permission acceptance return `404` and leave the title, placement, prompt, answer, and assignment unchanged. |
| A private Scratch fact reaches the project automation cursor, or a shared Run becomes private before admission | No trigger attempt or project knowledge effect is admitted. The fact remains available to authorized attention and system recovery. |

## Acceptance Criteria

- Command-box scratch launch shows optional name/branch fields above the
  prompt, machine label plus project/base-branch selectors in the footer, and a
  launch button in the same composer surface.
- Runner selector, attachment controls, work mode, reasoning effort, and
  capability selections are reachable through compact expandable controls and
  are not all expanded by default.
- Launch from a project-group `+` opens scratch launch with that project
  preselected.
- Private visibility fixes the branch to a managed name. Project team accepts
  an explicit name or uses the generated fallback when it is blank.
- Launch and message routes accept JSON for metadata-only requests and
  multipart for mixed metadata plus binary files.
- Uploaded launch files and message files appear in scratch detail with
  filename, MIME type, byte size, SHA-256, and rootless artifact reference.
- Uploaded files do not appear in git diff or promote output because they are
  outside the worktree.
- Work mode and reasoning effort are persisted and visible in scratch detail.
- The selected executor profile, launched-by user, and status label appear in
  active workspace rows.
- Project-grouped active workspace queries return Flow and scratch rows grouped
  by visible project with truthful active counts.
- Native runner provisioning remains explicitly Designed until a later milestone
  implements adapter-native MCP/settings/skills/restrictions files.

## Implemented: scratch delivery attribution (ADR-134)

**Status: Implemented.** Project-scoped scratch worktrees use the same managed
commit-provenance installation as flow and worktree-agent worktrees. A taskless
scratch run emits `Maister-Run-Id` but never invents Task or Flow trailers. A
promoted scratch delivery persists final SHA and cleaned diff evidence through
its scratch finalizer, then contributes to the `scratch` agentization bucket.
Project-less local-package scratch remains outside every project rollup.

This is a read-model extension only: scratch promotion policy, workspace
retention, chat, and runner provisioning remain unchanged. A no-worktree or
non-promotable scratch session has no delivery evidence.

## UI completion presentation contract (Implemented)

Scratch keeps its existing SSE and lifecycle contract. The UI completion batch
may show connection liveness as `connecting`, `live`, `reconnecting`, or
`disconnected`, reconnect with the retained `lastEventId`, and provide an
accessible manual reconnect action. This is browser presentation state only:
it does not poll, create a second stream wire contract, change
`runs.status`/`scratch_runs.dialog_status`, or alter prompt/recovery semantics.

`ScratchRunDetailLayout` owns the single `<RunStreamProvider>` subscription
shared by `ScratchConversation` and `LiveRunInspector` (Implemented — at most one
`/api/runs/{runId}/stream` socket per scratch tab). Only tick-only
(`retain: false`) run streams pause when `document.visibilityState === "hidden"`
and catch up via one coalesced refresh on `"visible"` (retained transcript
streams keep their socket open so in-memory event arrays do not drop frames
across background tab switches); `ScratchConversation` uses leading-coalescing refresh throttling
(250 ms) instead of trailing debounces and calls `router.refresh()` after a
successful `recover()` so a recovered `Crashed` run re-activates
`<RunStreamProvider>` (Implemented). It cancels retry timers and closes the
EventSource on unmount, run replacement, or terminal state, so an inactive
conversation cannot retain a live reconnect loop. Connection errors are
localized feedback, not browser console diagnostics or raw server messages.

## Linked artifacts

- Execution-host contract (ADR-166, Implemented): [`execution-hosts.md`](execution-hosts.md) — scratch launch mints the `launch` assignment and adopts the worktree, the recover route mints `scratch_recover`, interrupt is a `session.cancel` command, and `scratch_runs.supervisor_session_id` is mirrored into `run_sessions.host_session_id` until Stage B.
- Input delivery, placement, and multi-window runtime objects (Implemented): [ADR-245](../decisions/adr-245.md), [`scratch-input-delivery.md`](scratch-input-delivery.md), and [`scratch-input-delivery-traceability.md`](scratch-input-delivery-traceability.md).
- Visibility decision (Implemented): [ADR-233](../decisions/adr-233.md).
- Clipboard image paste & inline attachment previews (Implemented): [`clipboard-image-paste.md`](clipboard-image-paste.md) (`GET /api/scratch-runs/{runId}/attachments/{attachmentId}/preview` returning `413 preview_too_large` for `> 8 MiB` passive previews, same-origin CSRF guard on cookie-backed JSON and multipart requests, launch empty-prompt-with-files `400 CONFIG`, and `ADR-245` upload support on capable addressed supervisors with `409 PRECONDITION` on genuinely unsupported hosts).
- Product model: [`../PRODUCT_VIEW.md`](../PRODUCT_VIEW.md).
- Run lifecycle: [`runs.md`](runs.md).
- Workspace lifecycle: [`workspaces.md`](workspaces.md).
- Capability registry: [`../configuration.md`](../configuration.md).
- Error taxonomy: [`../error-taxonomy.md`](../error-taxonomy.md).
- Web API contract: [`../api/web.openapi.yaml`](../api/web.openapi.yaml).
- SSE contract: [`../api/async/web-runs.asyncapi.yaml`](../api/async/web-runs.asyncapi.yaml).
- DB references: [`../db/runs-domain.md`](../db/runs-domain.md),
  [`../database-schema.md`](../database-schema.md).
- **Parallel to (Implemented, ADR-078):** gate-chat at HITL pauses is the same
  CHAT SHAPE bound to `gate_chat_messages`, but it does not share this module:
  it owns `web/lib/services/gate-chat.ts` and its own prompt owner. The
  table-agnostic projector factory that once joined them was removed when
  scratch reply projection moved onto the canonical transcript projector; see
  [`hitl.md`](hitl.md) §Gate-chat.
- Source areas: `web/app/api/scratch-runs/*`,
  `web/components/scratch/*`, `web/lib/scratch-runs/service.ts` (facade) +
  `web/lib/scratch-runs/*` (incl. `service-types.ts`, `ambient-service.ts`,
  `crash-and-retry.ts`, `branch-publish.ts`, `project-launch-helpers.ts`,
  `project-launch-persist.ts`, `project-launch-local.ts`, `project-launch.ts`,
  `local-package-assistant.ts`, `package-turn.ts`, `message-steer.ts`,
  `message-append.ts`, `events.ts`, `prompt-owner.ts`, `queued-dispatch.ts`,
  `lifecycle-control.ts`),
  `web/lib/capabilities/*`, `web/lib/queries/portfolio.ts`,
  `web/lib/db/schema.ts` + `web/lib/db/schema/scratch-product.ts`,
  `web/lib/supervisor-client.ts`, and
  `supervisor/src/http-api.ts` + `supervisor/src/http-api/*`.

## Product workspace (Implemented)

Product uses native project scratch admission and message receipts. The draft is scoped to viewer and project before admission, then to the Run. First-send retries compare the original actor, project, retry key and canonical launch input before admitting another Run. See the [Product workspace contract](product-workspace.md).
