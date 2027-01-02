# Direct agent continuation

**Status:** Implemented ([ADR-256](../decisions/adr-256.md); linked to [ADR-255](../decisions/adr-255.md), [ADR-136](../decisions/adr-136.md), [ADR-232](../decisions/adr-232.md), and [ADR-237](../decisions/adr-237.md); P3, P8, and P10 complete). The [traceability matrix](direct-agent-assignment-traceability.md) maps every `DAC-*` requirement and `EDGE-DAC-*` edge case to its enforcing tasks and primary tests.

## Purpose

Define safe human-in-the-loop questions and writable-workspace continuation for assigned primary project agent Runs (P3), authorized return-for-corrections into a linked fresh successor attempt (P8), and verified learning/vault retrieval across subsequent tasks (P10), ensuring neither uncommitted edits nor task reservations are lost or duplicated.

## Domain entities

- **Assigned human question turn** (`hitl_requests`, `task_clarifications`): versioned extension of task `human-asks` bound to `(run_id, turn_ordinal, request_key)` with payload digest, bounded untrusted `continuationInstruction` (`1..2000` chars), orthogonal disposition (`resume | new_attempt | record_only | human_choice`), and partial uniqueness allowing at most one open unsuperseded assigned question per Run. See [HITL ERD](../db/hitl-domain.md).
- **Writable session checkpoint** (`execution_assignments`, `run_session_incarnations`, `hitl_requests`): confirmed supervisor checkpoint receipt paired with original host, ACP session handle, assignment epoch, session incarnation, workspace handle/generation, and observed tracked/untracked/committed state before token revocation and parking.
- **Atomic predecessor-to-successor handoff** (`task_launch_requests`, `task_launch_intents`, `runs`): single-transaction transfer following `budget-restart` semantics that supersedes an active parked or `Review` predecessor as `Abandoned` and settles its `run_bound` intent before inserting the ordinary successor intent/request so `task_launch_intents_active_task_uq` and immediate source guards remain satisfied without a second reservation lane.
- **Return-for-corrections preview & successor context** (`tasks/return-for-corrections.ts`, `POST /api/runs/{runId}/return-preview`, `POST /api/runs/{runId}/return`): Implemented (P8). Authorized session-only preview binding task, latest primary Run, responsible attachment link, reviewed result/head, selected feedback comments/revisions, preserved seed custody (`workspaces.archived_branch`/`archived_commit`), and current configuration fingerprint; atomic submission hands off the single task reservation into one linked ordinary successor (`returnLineage` projected on task history and authorized `RunDTO` reads) while preserving `Done` rows/receipts immutably and blocking helper/external comment triggers.
- **Verified attachment lesson** (`agent_memory_vaults`): private per-attachment vault revision created/reviewed under CAS and consulted via `memory_search`/`memory` on subsequent tasks, separated from Project Brain unless explicitly promoted.

## State machine

The diagram shows an assigned primary Run parking on a confirmed checkpoint, recording a human answer with its agreed disposition, and either resuming the exact writable session, holding as `record_only`, or transferring atomically to a reviewed successor.

```mermaid
stateDiagram-v2
    [*] --> RunningPrimary : "assigned primary executing"
    RunningPrimary --> CheckpointPending : "human-asks with requestKey"
    CheckpointPending --> RunningPrimary : "checkpoint refused before teardown"
    CheckpointPending --> CheckpointPending : "retry missing workspace evidence"
    CheckpointPending --> ParkedNeedsInput : "confirmed checkpoint + verified workspace + token revoked"
    ParkedNeedsInput --> ResumeQueued : "answer + disposition=resume"
    ParkedNeedsInput --> RecordOnlyPaused : "answer + disposition=record_only"
    ParkedNeedsInput --> TransferPending : "answer + confirmed new_attempt"
    ResumeQueued --> RunningPrimary : "verified workspace + slot + driver prompt ACK"
    ResumeQueued --> RecordOnlyPaused : "missing worktree / unsupported adapter"
    RecordOnlyPaused --> ResumeQueued : "explicit Resume action"
    RecordOnlyPaused --> EndedAttempt : "explicit End action"
    TransferPending --> SuccessorAdmitted : "atomic settle predecessor + insert successor"
    TransferPending --> RecordOnlyPaused : "transfer rolled back / seed unpreserved"
    SuccessorAdmitted --> SuccessorRefused : "launch failed or cancelled before binding"
```

## Process flows

The diagram shows the P3 question/answer/resume flow and the P8 return-for-corrections successor handoff across Web, PostgreSQL, continuation worker, and execution host.

Return admission and [historical inspection](project-agent-retrospectives.md)
use the same [feedback references](../../web/lib/tasks/return-feedback.ts).
Inspection verifies retained receipts without rerunning admission or preview.

```mermaid
sequenceDiagram
    participant A as Assigned agent
    participant W as Web HITL and launch
    participant D as PostgreSQL
    participant H as Owning supervisor
    A->>W: POST human-asks (requestKey, disposition, instruction)
    W->>H: Checkpoint active session and confirm retirement
    H-->>W: Exact checkpoint receipt and workspace state
    W->>D: Revoke old token, activate question, park Run
    W->>D: Human answers (audit + choice + media persisted first)
    alt disposition = resume
        W->>D: Claim capacity and verify workspace/session match
        W->>H: Resume original ACP handle with exact answer
        H-->>W: Confirmed prompt acceptance (marks continued)
    else disposition = new_attempt or P8 return
        W->>D: Atomic lock, settle predecessor, insert linked successor
        W->>H: Reconstruct isolated worktree from verified preserved seed
    end
```

### Writable checkpoint and successor contract (Implemented — ADR-256)

1. **Question contract & isolation:** Keep legacy `reTriggerMode` valid for non-assigned callers. Add orthogonal versioned disposition fields strictly on task-bound assigned asks; explicitly exclude them from `scopedHumanAskBodySchema` so private/scoped forms never inherit task fields. Require a bounded per-turn `requestKey` on new assigned asks, keyed to Run, turn, and caller; after parking, reject receipt reads from the revoked issuing token even on identical replay.
2. **Checkpoint & continuation invariants:** Park only after confirmed checkpoint and retirement on the owning host. Record `continued` only for the matching Run, turn and prompt command with verified admission. A transport acknowledgement alone is insufficient. Terminal application must reconcile the same turn if it precedes driver recovery. Branch on verified resumed intent before initial materialization, pristine HEAD, and first-effect checks in `tasks/launch-first-dispatch.ts` and `agents/session-workspace-prep.ts` so dirty tracked/untracked files and local commits are verified and preserved instead of reset or recreated. Explicit operator actions on an answered parked checkpoint use browser-session-only `POST /api/runs/{runId}/hitl/{hitlRequestId}/assigned-action` (`resume`, `new_attempt`, `end`), validating under the Run lock that `hitlRequestId` owns the current parked turn and assignment generation.
3. **Single-reservation handoff.** `transferPredecessorTaskLaunchReservation` in `tasks/launch-handoff.ts` follows the [canonical lock order](direct-task-assignment.md#canonical-lock-order-and-logging-contract), including the task reservation before the workspace and Run. It verifies predecessor, target, consent, current grants, seed custody and absence of competing work. A [guarded handoff](../decisions/adr-256.md#guarded-handoff-locks) releases all locks before waiting for a contested host or other required row and verifies the checkout again outside the transaction. In one transaction it marks a parked or `Review` predecessor `Abandoned`, settles its `run_bound` intent, advances the state version and emits the launch change **before** inserting the successor intent/request. Keep `Done` predecessors and settled receipts immutable. On P8 return of a `Done` task, transition the task to `InFlight` and re-gate undispatched dependents when the successor receipt commits.

### Answer delivery, cancellation, and resumption recovery (Implemented — ADR-256)

- **Disposition authority & replay:** Personal tokens with exact `hitl:respond:human` scope may choose `resume` or `record_only` when permitted; choosing and confirming `new_attempt` both require an interactive same-origin session with current launch authority. Confirmation and authorized replay of the same request wake the ordinary launch queue; overlapping identical requests inspect the committed decision under the request-key lock even if the predecessor already changed.
- **Source termination & successor cancellation:** When a source ends (including abandonment after permanent host loss), Web first reconciles any admitted same-Run prompt; an outstanding untransferred continuation becomes `refused` with `session_ended`, while a committed transfer retains its successor even before a Run binds. If the successor is cancelled or fails before binding, the accepted answer stays immutable and its continuation becomes `refused` (`launch_cancelled` or `launch_failed`) with no pending launch shown. A fresh budget restart requires current checkpoint ownership, whereas replay of an existing durable park can finish after terminalization.
- **Pre-dispatch drift, media & teardown recovery:** A pre-dispatch `resume_blocked` release preserves the original checkpoint, answer, and any existing successor binding while waking waiting peers and requesting promotion from the agent pool. For an unconfirmed `new_attempt` answer, explicit Resume binds the same Run only on prompt acceptance so a transfer remains possible after a pre-dispatch refusal; repeating a committed confirmation with the same authorized principal and request key returns its existing receipt. MCP target drift detected before the claim leaves the Run parked without allocating a new assignment, and drift during prompt assembly before any session command releases the claim and restores the checkpoint — both recording `resumed_link_revoked`. A parked refusal with undelivered media reports `nextAction: open_web` even when `fileDelivery: pending`; a queued retry reports `wait`, and delivery requires proof from the consuming prompt. Restoring the grant allows retrying Resume or confirming an eligible unbound New Attempt after rechecking current authority. A blocked teardown exposes a separate recheck action for the current settlement observation, rejecting a stale observation with `CONFLICT`.

#### Recovery ownership

A delayed question worker must match the pending question, originating
prompt command, assignment and incarnation at checkpoint issuance and
again before parking. A stale selection cannot stop a resumed session.
Failed activations remain historical. They cannot claim an unanswered
question slot or block a subsequent budget or permission checkpoint.

Host pressure can interrupt a directly assigned writable primary without
a human question. Before releasing its assignment, the interrupted turn
records the workspace proof once in `agent_turns.parked_workspace_snapshot`
(migration `0581`). The resume owner uses the interrupted turn and original
ACP session to verify that proof. A pressure park grants no human approval.
Question-driven Resume continues to require the matching answer and
checkpoint. Never infer a proof for an older parked turn from the current
checkout. A permanent bound or unsupported representation records the
limitation once, releases capacity and leaves the Run in `NeedsInputIdle`
without an automatic wake. A stale wake cannot claim that checkout.
If the parent repository disappears before dispatch, a pressure wake releases
its slot and returns to `NeedsInputIdle`. The next wake is due after 60 seconds.
Only a superseded, command-free wake released as `pressure_resume_blocked`
on the same host may be skipped to reach the original proof. Each retry
rechecks the original checkout and ACP session. A host that cannot prove
the writable representation supports recording the answer only.
See the [writable checkpoint contract](hitl.md) for mixed-version hosts.

### Return-for-corrections preview, seed verification, and settlement (Implemented — ADR-256)

- **Preview digest vs free-form instructions:** `POST /api/runs/{runId}/return-preview` pins `previewDigest` to server-verified state (`runId`, task/target/link revisions, seed, selected comments and content digests, branch continuation witness, config fingerprint, destination, and reopen flag) while excluding free-form `instructions` so editing instructions does not invalidate the preview digest. `instructions` is still accepted on preview for formatting/size checks, validated on submit against the 16 KiB UTF-8 total formatted feedback cap, and hashed into the `Idempotency-Key` submission replay digest (`submissionDigest`).
- **Live checkout & archive seed custody:** A live host-owned workspace requires a clean status from its original handle and generation (a detached checkout supplies a commit without a branch ref); an unreadable, stale, or dirty checkout blocks Return even when an existing published branch is selected, and the source verifier must resolve the exact commit. A removed checkout without a preservation receipt may use a verified published branch as its seed, whereas any private archive ref, commit, or `snapshot_created` receipt makes archive verification mandatory — a missing/unreadable archive, incomplete receipt, or private commit differing from the selected branch seed leaves `seed_unpreserved` across all existing-branch options. A host-owned archive also requires the original supervisor to verify the released handle, generation, and repository at preview and restoration.
- **Out-of-transaction checkout verification & settlement retry:** For remote repositories, automatic placement, and host-owned checkouts, preview binds the placement policy and project revisions (pinning the original host for host-owned checkouts). Return and New Attempt verify the checkout outside the database transaction (`verifySeed`), releasing all locks on contention and re-observing the checkout before retrying. Settlement rechecks selected comment digests, workspace row version, placement, isolation, and predecessor ownership under the reservation lock, and dispatch verifies the pinned seed again; any refusal leaves the predecessor and accepted answer intact.

## Expectations

- **DAC-01:** Assigned task `human-asks` accept versioned disposition (`resume | new_attempt | record_only | human_choice`), bounded per-turn `requestKey`, and optional untrusted `continuationInstruction` (`1..2000` chars) across REST, generated schemas, and MCP (`hitl-routing.ts`), rejecting contradictory triage modes, unsupported versions, and schema leakage into `scopedHumanAskBodySchema`.
- **DAC-02:** Database constraints enforce per-Run `(run_id, turn_ordinal, request_key)` uniqueness with payload digest, at most one unanswered unsuperseded assigned question per Run, answer-receipt immutability under `guard_hitl_answer_receipt.sql`, and atomic predecessor settlement before successor insertion with no second reservation lane.
- **DAC-03:** Pending assigned questions bind to the Run, turn ordinal, command, assignment epoch and session incarnation. Only the server can set checkpoint data such as `parkedWorkspaceSnapshot` or answer metadata such as `_agentResume`. Legacy form declarations and submitted answers cannot assign these reserved fields. Web activates a writable question only after the owning host confirms checkpoint and retirement, Web captures the workspace state and the old agent token is revoked. A permanent snapshot bound (entry count, file size, total size or unsupported representation) records the limiting axis and activates the question without offering writable Resume. The operator can record the answer, preserve work for a new attempt or end the parked Run. A transient capture failure returns `EXECUTOR_UNAVAILABLE` and leaves the question pending for recovery. Recovery rotates through bounded batches and checks each owning host independently, including when the default host is unavailable. Until activation, `hitl_answer_get` returns `pending_termination`, `nextAction: wait` and `retryAllowed: false`. Supersession takes precedence. A refusal before teardown preserves the live source. Sibling cancellation is confined to the predecessor.
- **DAC-04:** The service commits the human answer, chosen disposition, Structured Ask v2 media claims, and audit before any delivery, suppresses duplicate launches through `task.clarification_answered`, enforces per-disposition authority (`hitl:respond:human` for `resume`/`record_only`; interactive same-origin session with launch authority for `new_attempt`), and settles cancelled or failed unbound successors cleanly without mutating accepted answers.
- **DAC-05:** Before an answered assigned question wakes its parked Run, Web checks retained MCP identities against the current bindings, releases and configuration digests. A matching server name alone is insufficient. One fenced continuation claim reacquires pool, link and host slots. Before dispatch, Resume verifies the supplying package's trust and frozen definition, selected skill attachments and digests, current grants and MCP identities, the original host and ACP session, adapter readiness, workspace handle and generation, committed HEAD and dirty tracked and untracked bytes including changed submodule contents. Loss of required adapter enforcement evidence blocks dispatch and leaves the checkpoint retryable after support is restored. For a host-owned checkout, the live `restart.headRef` must match the recorded symbolic branch or detached `HEAD`, and `headState` must agree. Missing identity, a branch switch at the same commit or a revoked MCP grant blocks dispatch and preserves the checkpoint. Resume retains edits and commits without a reset. Permission recovery also verifies the owning command and workspace snapshot. Only prompt admission marks the answer `continued`.
- **DAC-06:** Inbox, Run Inspector, and Task surfaces display the active question, source Run, feasible continuation dispositions, capacity wait, unsupported-resume or workspace-drift blockers, and actionable Retry/Inspect/Preserve/Stop controls in EN/RU while preserving drafts and focus.
- **DAC-07:** Same-origin session-only `POST /api/runs/{runId}/return-preview` builds a bounded, authorized feedback and seed preview binding task, latest primary Run, responsible attachment link, reviewed result/head, selected review comments/revisions, branch continuation, source access, and current configuration fingerprint into `previewDigest` (excluding free-form `instructions`, which is validated on submit and bound into the `Idempotency-Key` replay digest) without launching, pushing, or mutating state.
- **DAC-08:** An authorized return with current `editTask` and `launchRun` grants creates one ordinary successor. Acceptance supersedes a `Review` owner only after verified preservation. For a completed task, acceptance reopens the task to `InFlight` and re-gates undispatched dependents. The accepted intent permanently supersedes the previous primary Run for completion, even if that successor fails or is cancelled before binding. A late merge or repeated acceptance of the old result cannot complete the reopened task or unblock dependents. The old `Done` Run and delivery receipts remain immutable. A replay with changed reviewed input fails even after settlement.
- **DAC-09:** Successor preparation reconstructs an isolated worktree strictly from verified committed or preserved snapshot bytes (or retained result only for non-code tasks), verifies live/archived checkout custody outside the transaction with lock-contention re-observation and in-transaction comment/version rechecks, and extends `brain/knowledge-run-disclosure.ts` with bounded, cycle-safe, per-source authorization across consumed predecessor evidence before prompt assembly, result projection, or sharing.
- **DAC-10:** Task Result and Run Review surfaces expose Return for Corrections with preview/confirmation, project linked successor attempt lineage in authorized REST/MCP reads, preserve Flow `run_rework` semantics, and prevent helper or external agent comments from triggering a return.
- **DAC-11:** The reference `developer.md` and `developer-complex.md` agent definitions declare the required engine floor, `route_when`, and verified correction/vault retrieval procedures (`memory_search`/`memory` verification before CAS writes) while keeping runner/model choices in project settings.
- **DAC-12:** An end-to-end team journey demonstrates an approved private attachment correction note guiding a subsequent task with real retrieval/injection evidence, strict per-attachment vault isolation, zero routine comments, and SSE refresh after review.

## Edge cases

- **EDGE-DAC-01:** If an atomic predecessor-to-successor transfer rolls back before or after settlement, or encounters a competing Resume/End/abandon/return race, PostgreSQL restores the predecessor's active ownership and saved answer cleanly so zero orphan successors and zero dual-live attempts ever exist. (`CONFLICT`, `CRASH`)
- **EDGE-DAC-02:** A `record_only` answer (or unconfirmed `new_attempt`) suppresses generic continuation workers, C3 resume, permission handoff, and directed `task.clarification_answered` wakes, clearing stale pending wakes so no unintended prompt or relaunch occurs until an explicit authorized Resume, End, or confirmed successor action runs. (`PRECONDITION`, `CONFLICT`)
- **EDGE-DAC-03:** If the retained worktree vanished, local commits were lost, dirty bytes changed unexpectedly, MCP/skill grants drifted (`resumed_link_revoked`), or the adapter lacks verified writable resume support (including `pending_smoke` adapters), continuation refuses before sending a prompt, releases any pre-dispatch claim while preserving the original checkpoint, answer, and successor options, wakes waiting peers, and leaves the operator actionable Repair/Retry, Preserve, End, or teardown-recheck controls. (`PRECONDITION`, `EXECUTOR_UNAVAILABLE`, `CONFLICT`)

## Linked artifacts

- [ADR-255](../decisions/adr-255.md) · [ADR-256](../decisions/adr-256.md) · [ADR-136](../decisions/adr-136.md) · [ADR-220](../decisions/adr-220.md) · [ADR-232](../decisions/adr-232.md) · [ADR-237](../decisions/adr-237.md)
- [Traceability matrix](direct-agent-assignment-traceability.md) · [Implementation plan](../../.ai-factory/plans/feature-direct-task-assignment-to-project-agents.md)
- [Direct task assignment](direct-task-assignment.md) · [HITL](hitl.md) · [Structured Ask](structured-ask.md) · [Task clarifications](task-clarifications.md) · [Agent memory](agent-memory.md) · [Workbench lifecycle](workbench-lifecycle.md)
- [HITL ERD](../db/hitl-domain.md) · [Task launch ERD](../db/task-launch-domain.md) · [Brain ERD](../db/brain-domain.md)
- [Web OpenAPI](../api/web.openapi.yaml) · [External Operations OpenAPI](../api/external/operations.openapi.yaml) · [Supervisor OpenAPI](../api/supervisor.openapi.yaml)
