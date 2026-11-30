# Run continuation domain

> **Status: Implemented (ADR-160 / ADR-161 / ADR-228).** All three halves are shipped — the
> `Review` rework claim (eligibility, claim/return/release, fast-forward-only
> ingest, re-entry resolution, the owner carve-out, and the claim/return domain
> events behind migration `0125`), the operator node interrupt (the
> `node_interrupt` HITL, the server-owned option matrix, the corrective
> restart, and the accounting rules that keep it out of the rework budget and
> both correction counters), and the `Failed` / `Crashed` flow-node rework claim
> extension (**Implemented — ADR-228**, migration `0419`).

## Purpose

**Run continuation** covers the two operator-initiated ways to put an already-
launched flow run back under the graph's control after it has left the agent's
hands. **(A) Rework claim** (Implemented — [ADR-160](../decisions.md#adr-160-review-run-rework-claim-with-fast-forward-only-handoff-round-trip) for `Review`; [ADR-228](../decisions.md#adr-228-failed-and-crashed-flow-node-rework-claim) for `Failed` and `Crashed`)
takes a run in `Review`, `Failed`, or `Crashed` (anchored on `ai_coding | cli | check`, including `discard-only` crashes), hands its existing local worktree to a human, ingests `published` or server-recorded `handoff` commits by fast-forward only, and either re-enters from `Review`, restarts the anchor node (`restart_node`), or continues past an `ai_coding` anchor (`complete_node`, running `pre_finish.gates` without spawning an ACP agent or advancing directly).
**(B) Node interrupt** (Implemented — [ADR-161](../decisions.md#adr-161-operator-node-interrupt-with-corrective-restart))
pauses one live agent node mid-turn and offers a corrective restart. The domain
boundary is the operator's re-entry into a run's own graph: eligibility, the claim
ledger row, the fast-forward ingest, re-entry resolution, the interrupt option
matrix, and the accounting rules that keep both invisible to rework budgets and
correction metrics. It does **not** cover the `NeedsInput`-parked reviewer handoff
([`manual-takeover.md`](manual-takeover.md) — ADR-030, Implemented), branch
rebase/merge onto a moved target ([`branch-sync.md`](branch-sync.md) — ADR-141,
Implemented), promotion ([`readiness.md`](readiness.md)), or workspace removal
([`workbench-lifecycle.md`](workbench-lifecycle.md)).

## Domain entities

- **Rework claim** (Implemented — ADR-160 / ADR-228) — a run transition `Review | Failed | Crashed → HumanWorking`
  (`runs.status`). Session-less; **acquires** a concurrency slot, because
  `countLiveRuns` counts `Running|NeedsInput|HumanWorking` and `Review`, `Failed`, and `Crashed` are
  slot-free. `Failed`/`Crashed` entry requires `prepareTaskLaunchRecovery` (`task_launch_intents` `settled → run_bound`) and host quiescence for `Crashed`.
- **Claim attempt row** (Implemented — ADR-160 / ADR-228) — a takeover-shaped `node_attempts` row
  appended at the **last executed node** (`Review`) or the latest non-human `ai_coding | cli | check` attempt (`Failed` / `Crashed`), carrying `owner_user_id`,
  `decision ∈ {'review_rework_claim', 'failed_rework_claim', 'crashed_rework_claim'}` (`REWORK_CLAIM_DECISIONS`), preserved `rework_baseline`, and `claim_head_sha`. That `decision` value distinguishes rework-claim provenance from an ADR-030 takeover row. Persisted in
  [`db/runs-domain.md`](../db/runs-domain.md).
- **Handoff branch metadata** *(Implemented — ADR-228)* — `workspaces.handoff_branch`, `handoff_remote`, and `handoff_at` (all-null or all-non-null via `workspaces_handoff_shape_check`, migration `0419`), persisted atomically by `POST /api/runs/{runId}/handoff-branch` upon push success and validated on Return when `source.kind = "handoff"`.
- **Re-entry node** (Implemented) — the graph node the run resumes at, resolved
  server-side by the ordered chain in *Process flows*. Never operator-chosen.
- **Human-rework gates attempt** *(Implemented — ADR-228)* — for `ai_coding` `complete_node` with `pre_finish.gates`, an execution attempt (`owner_user_id = NULL`, `placement_reason = 'rework_return'`) carrying `action_completion.source = "human_rework"`, skipping agent spawn and worktree capability materialization, and excluded (alongside `failed_rework_claim` and `crashed_rework_claim`) from `rework.maxLoops` and both Observatory auto-correction counters.
- **Flow-level `reentry` field** (Implemented) — an optional manifest key beside
  `nodes`, engine floor `3.5.0`, compile-validated against the graph. Compile-time
  only; never persisted to a DB column. See [`flow-dsl.md`](../flow-dsl.md).
- **Node interrupt request** (Implemented) — a `hitl_requests` row with
  `kind='node_interrupt'` plus its `assignments` row with
  `action_kind='node_interrupt'`. Neither column has a DB CHECK; both enums live
  in the Drizzle `text(..., { enum: [...] })` type.
  Its `schema` jsonb carries `cause` (`operator | host_pressure`) and `actor`
  (`{type: "user", id}` or `{type: "system"}`); a `resume` answer's `response`
  records `{optionId, actor, cause}` (Implemented — ADR-183). The option matrix
  is still computed on every read, so the extra keys are inert.
- **Interrupt resume handle** (Implemented — ADR-183) — every interrupt park
  clears `action_completion` and advances `action_prompt_ordinal`; when the
  parked prompt ran on a session incarnation it also writes
  `node_attempts.action_resume = {version: 1, kind: "interrupt", cause,
  sourceCommandId, sourceAssignmentId, assignmentId, promptOrdinal,
  resumeSessionId}` on the parked attempt, so a `resume` re-enters the node with
  `session/resume` on the same ACP session. With no incarnation (a refused
  create or prompt) it writes no handle and the resume starts fresh.
- **Operator restart attempt** (Implemented) — a `node_attempts` row closed
  `Reworked` with `decision='operator_interrupt'`. Excluded from
  `rework.maxLoops` accounting and from both Observatory correction counters.
- **Domain events** (Implemented for ADR-160; ADR-161 reuses `run.escalated`) — `run.rework_claimed` and `run.rework_returned`
  (migration `0125` extends `domain_events_kind_check` to 13 kinds). The interrupt
  reuses the existing `run.escalated` with `reason='node_interrupt'`. See
  [`domain-events.md`](domain-events.md).

## State machine

Feature A — the rework claim round-trip (Implemented — ADR-160 / ADR-228):

```mermaid
stateDiagram-v2
    [*] --> Review: graph reached terminal review
    [*] --> Failed: node or gate failed
    [*] --> Crashed: execution crashed (incl. discard-only)
    Review --> HumanWorking: rework claim (ADR-160)<br/>allow-list + cap re-check
    Failed --> HumanWorking: rework claim (ADR-228)<br/>anchor + launch recovery + cap re-check
    Crashed --> HumanWorking: rework claim (ADR-228)<br/>quiescence + anchor + launch recovery
    HumanWorking --> Running: return (Review / restart_node / complete_node with gates / non-terminal)
    HumanWorking --> Review: release from Review OR terminal no-gates complete_node
    HumanWorking --> Failed: release from failed_rework_claim
    HumanWorking --> Crashed: release from crashed_rework_claim
    HumanWorking --> HumanWorking: return or claim refused
    HumanWorking --> Abandoned: abandonRun
    Running --> Review: gates pass / terminal review
    Running --> Failed: blocking gate fails on complete_node
    Review --> [*]: promote
```

Feature B — the soft node interrupt (Implemented):

```mermaid
stateDiagram-v2
    [*] --> Running: agent node executing
    Running --> NeedsInput: operator interrupt (ADR-161)<br/>checkpoint pre-tx, then one park tx
    Running --> NeedsInput: host-pressure park (ADR-183)<br/>system interrupt, no checkpoint call
    Running --> Running: interrupt refused<br/>PRECONDITION / CONFLICT / 503
    NeedsInput --> Running: resume<br/>claimNodeInterruptResume, session/resume, same attempt
    NeedsInput --> Running: restart_node<br/>attempt closed Reworked/operator_interrupt
    NeedsInput --> Running: restart_from<br/>+ downstream staled
    NeedsInput --> Review: stop<br/>existing terminal stop
    NeedsInput --> NeedsInputIdle: keep-alive idle sweep
    NeedsInputIdle --> Running: stored response respawns + resumes
    NeedsInputIdle --> Running: system resume when the host recovers (ADR-183)
    NeedsInputIdle --> Abandoned: 24 h sweep
```

## Process flows

Review-origin re-entry resolution — ordered, server-state only (Implemented, ADR-160). It is ledger-derived
because `runGraph` writes `current_step_id: null` on reaching `Review` (`Failed`/`Crashed` claims use anchor resolution below and emit `reentryNodeId: null`):

```mermaid
flowchart TD
    A[claim requested] --> B{manifest declares<br/>flow-level reentry?}
    B -- yes --> C[source = manifest]
    B -- no --> D[scan ledger for the LAST executed<br/>node whose compiled type is human]
    D --> E{its transitions.takeover<br/>names a node in the graph?}
    E -- yes --> F[source = takeover_transition]
    E -- no --> G[refuse: no_reentry_declared<br/>message names relaunch escape hatch]
    C --> H[claim proceeds]
    F --> H
```

Review-origin return — two-phase commit, all git reads and refusals before any ledger write
(Implemented, ADR-160; see the ADR-228 diagram below for `Failed`/`Crashed` modes and handoff ingest):

```mermaid
sequenceDiagram
    participant U as Operator
    participant R as return route
    participant G as git (worktree)
    participant D as Postgres
    U->>R: POST rework-claim/return {remote?, source?, summary?}
    R->>D: FOR UPDATE workspaces + runs, assert HumanWorking + owner + REWORK_CLAIM_DECISIONS + !busy
    Note over R,D: Phase 1 — intent only, no AFTER-side marker
    R->>G: fetch remote (no refspec)
    R->>G: merge --ff-only remote/branch
    G-->>R: non-FF ⇒ PRECONDITION {command, SHAs, aheadBy, behindBy}
    R->>G: status --porcelain (dirty ⇒ CONFLICT)
    R->>G: countOperatorCommits past claim_head_sha (Review zero commits ⇒ CONFLICT)
    Note over R,G: Phase 2a — every refusal leaves state unchanged
    R->>D: ONE tx (FOR UPDATE workspaces + runs): verify claim id/owner + markDownstreamStale +<br/>record return + artifacts + CAS Running + cursor=reentry + complete assignment + domain event
    Note over R,D: Phase 2b — rollback ⇒ 503, run stays HumanWorking
    R->>R: queueMicrotask(runFlow)
```

Node interrupt and its option matrix (Implemented). The option set is server-owned
and delivered on the existing `availableOptions` channel:

```mermaid
flowchart TD
    A[POST node-interrupt] --> B{Running + flow +<br/>Running attempt + agent node?}
    B -- no --> C[PRECONDITION<br/>cli/check names the deferral]
    B -- yes --> D[checkpointSession pre-tx]
    D -- EXECUTOR_UNAVAILABLE --> E[re-throw 503, no mutation]
    D -- ok or other failure --> F[write needs-input.json pre-tx]
    F --> G[ONE tx: CAS NeedsInput + markNodeNeedsInput +<br/>completion cleared, ordinal +1, resume handle +<br/>HITL + assignment + webhook + run.escalated]
    G --> H{operator picks}
    H --> I[resume — claimNodeInterruptResume, same attempt, session/resume]
    H --> J[restart_node — default]
    H --> K[restart_from — ledger-derived targets only]
    H --> L[stop — existing terminal stop]
    J --> M[apply workspace policy vs checkpoint_ref BEFORE tx]
    K --> M
    M --> N[close attempt Reworked/operator_interrupt<br/>+ stale downstream when target differs]
    N --> O[runGraph appends a FRESH attempt]
```

## Host-pressure park (Implemented — ADR-183)

When the execution host parks a node's session under outbox pressure (the
pause bound checkpoints it with `cause: "outbox_pressure"`) or refuses the
node's `session.create` / first `session.prompt` with `event_outbox_backpressure`,
the node is parked, not failed. The classification is persisted where both the
live driver and a replaying continuation worker read it: the prompt owner maps
a host-pressure failure (`isHostPressureFailure`: a `session_checkpointed`
rejection with `cause: "outbox_pressure"`, or a refused admission) to the
node's `action_completion.result = {ok: false, errorCode:
"EXECUTOR_UNAVAILABLE", reason: "host_pressured"}` before its `turn_lost` arm,
and the runner's common failure branch parks on `reason === "host_pressured"`
before `markNodeFailed`. A create refusal reaches the same park from the live
catch. A park the driver cannot commit becomes a driver yield (`parkOrYield`),
replayed by the flow continuation worker from the stored completion.

```mermaid
sequenceDiagram
    participant H as Execution host
    participant R as Runner / prompt owner
    participant D as Postgres
    participant S as system_sweep
    H->>H: producer paused ≥ PRODUCER_PAUSE_MAX_MS → checkpoint (cause outbox_pressure)
    H-->>R: session.exited{checkpoint}, then prompt rejected {session_checkpointed}
    R->>D: action_completion {EXECUTOR_UNAVAILABLE, host_pressured}
    R->>D: ONE tx: node_interrupt{cause host_pressure, actor system} +<br/>CAS Running→NeedsInput + same attempt NeedsInput +<br/>completion cleared, ordinal +1,<br/>action_resume{kind interrupt, resumeSessionId} + run.escalated
    Note over D: keep-alive Pass 1b idles the run to NeedsInputIdle, slot freed
    S->>H: GET /health?includeStream=true → newWorkRefusedBy null
    S->>D: for up to 25 open host-pressure interrupts<br/>applyNodeInterruptResume(actor system)
    D->>R: claimNodeInterruptResume → runFlow, or markResumed when idle<br/>(deferred when over cap or fenced)
    R->>H: session.create {resumeSessionId} → session/resume, same attempt
    S->>D: record deleted (pressured_since ≤ sampledAt) → promoteNextPending up to each pool's cap, on every admitting sample
```

The system answer is a server-internal call of `applyNodeInterruptResume`, the
same application the operator's `resume` reaches through `respondToHitl`: it
locks the row, sets `responded_at` and `response = {optionId: "resume", actor:
{type: "system"}, cause}`, closes the open assignment, and claims through
`claimNodeInterruptResume`: a `NeedsInput` run is re-driven with `runFlow`; a
`NeedsInputIdle` run mints a `resume` generation through `markResumed` under
the fenced flow cap, whose hook `authorizeNodeInterruptResume` rebinds the
parked attempt and its handle; over cap or fenced the claim is deferred —
never `resume_requested_at`, whose promotion re-enters through crash recovery.
On any sample on which the host admits new work (`newWorkRefusedBy: null`;
an older host: `pressured: false`) the sweep answers only rows whose
`schema.cause` is `host_pressure`, at most `HOST_PRESSURE_RESUME_BATCH = 25`
per tick oldest first; a row the operator answered meanwhile is skipped by the
`responded_at` guard. Every sample it also re-claims up to 25 interrupts
already answered `resume` whose run is still parked (operator answers
included). A throwing claim logs `run-host-pressure-resume-failed` and backs
off: after k consecutive throws the row is retried after 2^(k−1) ticks (at most
16), for the auto-resume and the re-drive alike; the third consecutive throw and
every doubling after it log `run-host-pressure-resume-stuck` at ERROR, and a
success resets the count — the sweep never gives up on a row (ADR-183
amendment 2026-09-28: an answered row has no card, so "left to the operator"
had no operator). Keep-alive Pass 2 never TTL-abandons a host-parked run: it
skips a flow run whose latest `node_interrupt` at its current node carries
`cause: "host_pressure"` (open or answered `resume`) and every run with
`resume_requested_at` set. The
operator keeps every option (`stop`, `restart_node`, `restart_from`, `resume`)
with unchanged semantics; the card reads `nodeInterrupt.hostPaused`.

Recovery windows (normative — the implementation must satisfy each):

| # | State after the crash or gap | Owner that finishes it |
| --- | --- | --- |
| W1 | Host parked; `session.exited{cause}` and the rejection not yet ingested | catch-up ingest → lifecycle projector → prompt owner classifies |
| W2 | Rejection folded, park transaction not committed | the driver yields (`parkOrYield`); the flow continuation worker replays the stored `action_completion` into the park |
| W3 | `NeedsInput` interrupt, incarnation `checkpointed`, not yet idled | keep-alive Pass 1b (idempotent CAS). When the rejection was applied before `session.created` projected, the create is judged stale and the incarnation projects `lost`: no Pass 1b, and the run keeps its slot in `NeedsInput` until the auto-resume or Pass 1 at `keepalive_until`; a refusal park (no incarnation) idles at `keepalive_until` |
| W4 | Auto-resume answered (`responded_at` set), claim not taken | the `system_sweep` re-drives `claimNodeInterruptResume` every tick (a same-payload retry also re-claims); over cap or fenced the claim stays deferred — never `resume_requested_at` |
| W5 | Host pressured again during the resumed create | a new park (a new interrupt row), logged per cycle |
| W6 | Operator answered `stop` / `restart_*` before the auto-resume | the operator's arm; the auto-resume finds no open row |
| W7 | Manager restart with open host-pressure interrupts and a stale record | the next sweep re-samples health: clears and resumes, or keeps them parked |
| W9 | Refusal set the record; the host cleared within the sweep interval | at most one sweep of unnecessary queueing |
| W10 | A sample fetched before a refusal committed | the delete matches `pressured_since <= sampledAt`: the record survives (`held`) |
| W11 | Record deleted, drain not run (process death or a throw) | the next admitting sample drains both pools |
| W12 | Local host re-registered while its old row held a record | the next admitting sample drains |
| W13 | Auto-resume or re-drive keeps throwing | per-row backoff + ERROR `run-host-pressure-resume-stuck`; retried until it succeeds or an operator answers |
| W14 | Host-parked run idle past `MAISTER_NEEDSINPUTIDLE_TTL_HOURS` | not abandoned: Pass 2 skips it; the auto-resume owns it |

(W8 is the agent park — [agents](agents.md).)

## Failed and Crashed node rework claim (Implemented — ADR-228)

Anchor selection and Return mode resolution determine which failed or crashed nodes can enter `HumanWorking` and whether Return restarts the anchor node or completes it directly:

```mermaid
flowchart TD
    A[Failed or Crashed flow run] --> B{Latest non-human attempt<br/>Failed or open Running?}
    B -- no --> R1[Refuse: no_failed_anchor_attempt]
    B -- yes --> C{node_type in<br/>ai_coding, cli, check?}
    C -- no --> R2[Refuse: unsupported_anchor_node_type]
    C -- yes --> D[Claim admits worktree<br/>including discard-only crashes]
    D --> E{Return anchor node_type}
    E -- cli or check --> F[restart_node only<br/>complete_node refused]
    E -- ai_coding --> G{output.result.required or<br/>decide.from starts with output.?}
    G -- yes --> H[complete_node disabled<br/>restart_node allowed]
    G -- no --> I[Default complete_node<br/>opt-in restart_node]
```

Handoff-branch ingest, worktree `output.produces` capture, single-transaction ledger commit, and gates-only continuation execute as a strict two-phase commit:

```mermaid
sequenceDiagram
    participant U as Owner
    participant R as Return service
    participant G as Git / Worktree
    participant D as Postgres
    participant F as runner-graph
    U->>R: POST rework-claim/return {mode?, source?, summary?, allowEmptyCommits?}
    R->>D: Phase 1: FOR UPDATE workspaces + runs, verify owner & !busy
    R->>R: Resolve mode & evaluateCompleteNodePreflight
    R->>G: Phase 2a: ingestForReworkReturn (published or workspaces.handoff_*)
    R->>G: Phase 2a: clean tree + commit count past claim_head_sha + two-pass produces staging
    R->>D: Phase 2b ONE tx (FOR UPDATE workspaces + runs): re-verify claim id/owner/!busy, close crashed attempt, markDownstreamStale, record summary/artifacts, assertEvidenceReady (if terminal), CAS Running or Review (endedAt+reviewEnteredAt+run.review), run.rework_returned
    alt restart_node or no-gates non-terminal complete_node
        R->>F: dispatch runFlow (next node or anchor restart)
    else complete_node with pre_finish.gates
        R->>F: dispatch runFlow with action_completion.source = human_rework
        F->>F: skip executeNodeAction & materializeNodeCapabilities, run runNodeGates
    else terminal no-gates complete_node
        R->>R: deliverRunIfAutoReady + projectRunEvents + promoteNextPending()
    end
```

- **Output-contract preflight**: `evaluateCompleteNodePreflight` refuses `complete_node` before any DB write when `output.result.required === true` (`complete_node_requires_structured_output`), `decide.from` starts with `"output."` (`complete_node_requires_decide_output`), `transitions.success` ends in a classified failure (`complete_node_terminal_failure_transition`), the node is a `plan_review` producer (`complete_node_requires_plan_review_artifacts`), a terminal no-gates node belongs to a flow with a required/result-only `resultContract` (`complete_node_requires_result_contract`), a required file-based `output.produces` entry is missing (`missing_produced_file`) or fails path confinement/symlink/size checks (`invalid_produced_path`), or a non-path, non-`diff`/non-`commit_set` required `output.produces` entry has empty `summary` (`missing_produced_artifact`).
- **Budget & Observatory accounting**: `failed_rework_claim`, `crashed_rework_claim`, and `action_completion.source === "human_rework"` join `NON_CORRECTION_DECISIONS`, excluding them from `rework.maxLoops` and both Observatory counters (`retryCount`, `reworkCount`) while `claimTakeover` preserves `rework_baseline`.

## Expectations

- A rework claim MUST be admitted only by the strict allow-list (`runs.status ∈ {'Review','Failed','Crashed'}`, `run_kind='flow'`, `company_id IS NULL`, `parent_run_id IS NULL`, `agent_kind IS NULL`, `workspace_mode <> 'shared'`, non-evaluation lineage, not in `specialist_run_links`, active project, local `legacy_path` workspace with `removed_at IS NULL AND archived_at IS NULL`, and `!workbenchClaimHoldsTree`) re-verified inside the claim transaction (`rework-claim.ts`, `rework-claim-service.ts`). *(Implemented)*
- A `Failed` or `Crashed` claim MUST enforce `assertInteractiveLaunchOrigin` and `recoverRun` in the route handler, verify host quiescence pre-tx for `Crashed`, enforce `prepareTaskLaunchRecovery` (`guard_task_launch_intent()` `0419`) under `takeSchedulerLock(tx)` with `workspaces → runs` lock order, refuse a full flow cap with `MaisterError("CONFLICT")` (never `Pending`), preserve `claim_head_sha` and `rework_baseline`, clear `workspaces.scheduled_removal_at`, and leave any open crashed `Running` attempt untouched until Return (`claim/route.ts`, `claimRunForRework`, `claimTakeover`). *(Implemented)*
- On `Failed` and `Crashed` claims, `resolveFailedOrCrashedClaimAnchor` MUST select the latest `owner_user_id IS NULL` attempt (`Failed` or open `Running`, including `discard-only`) whose `node_type ∈ {'ai_coding','cli','check'}` matches the compiled graph, and the `workspaces → runs FOR UPDATE` transaction MUST atomically commit both the `HumanWorking` CAS and the claim row (`review_rework_claim` / `failed_rework_claim` / `crashed_rework_claim`). *(Implemented)*
- While `runs.status='HumanWorking'`, the owner matching `openReworkClaimOwnerUserId` (covering all three `REWORK_CLAIM_DECISIONS`) MUST receive the ADR-181 owner Git panel carve-out, non-owners MUST see `human-owned`, and `POST /takeover/return` MUST refuse any rework claim with `MaisterError("PRECONDITION")` (`policy.ts`, `takeover/return/route.ts`). *(Implemented)*
- `POST /rework-claim/release` MUST be owner-only, refuse if `workbenchClaimHoldsTree`, return the run exclusively to its provenance `originStatus` (`Review | Failed | Crashed`), close only the claim row (restoring `workspaces.scheduled_removal_at` when returning to `Failed` and settling `task_launch_intents` via `runs_settle_task_launch`), and call `promoteNextPending({ db })` after commit (`releaseRunReworkClaim`). *(Implemented)*
- Return ingest MUST execute `git fetch` plus `merge --ff-only` against `published` or server-recorded `workspaces.handoff_*` (persisted atomically on `POST /handoff-branch` push success under `workspaces_handoff_shape_check`), refusing divergence or unrecorded/mismatched handoff targets with `MaisterError("PRECONDITION")` and zero mutation while treating missing remote/upstream as a local-only no-op (`rework-claim-ingest.ts`, `createWorkbenchHandoffBranch`). *(Implemented)*
- Return MUST enforce a clean worktree (`CONFLICT dirty_worktree`), measure operator commits from `node_attempts.claim_head_sha` (`>= 1` on `Review`; `0` on `Failed`/`Crashed` requires `allowEmptyCommits: true` or refuses `CONFLICT empty_commits_confirmation_required`), and enforce the server mode/preflight matrix (`cli`/`check` → `restart_node`; `ai_coding` → `complete_node` unless blocked by `evaluateCompleteNodePreflight`, with two-pass size-capped `realpath`-confined `output.produces` capture) before any DB write (`rework-claim-service.ts`, `rework-claim-produces.ts`). *(Implemented)*
- Return MUST re-lock `workspaces → runs FOR UPDATE` in Phase 2b to verify the exact claim id, owner, and `!workbenchClaimHoldsTree`, then commit in ONE Postgres transaction: closing open crashed attempts `Failed`, `markDownstreamStale` (excluding `anchorNode` on `complete_node` and skipping `owner_user_id IS NOT NULL`), recording `summary`/artifacts, CAS to `Running` (clearing `ended_at`/`resume_target_step_id`) or terminal `Review` (after `assertEvidenceReady("review")`, stamping `ended_at` + `review_entered_at`, `graph_completed` cause, and `run.review` webhook), assignment completion, and enriched `run.rework_returned`, surfacing rollback as `MaisterError("EXECUTOR_UNAVAILABLE")` (`rework-claim-service.ts`, `state-transitions.ts`, `ledger.ts`). *(Implemented)*
- A `complete_node` return with `pre_finish.gates` MUST append a `Running` attempt with `action_completion.source='human_rework'`, and `runner-graph.ts` MUST skip `executeNodeAction` (zero ACP spawn) and `materializeNodeCapabilities` (computing in-memory package-aware `restrictionPaths`), executing `runNodeGates` and routing or failing back to `Failed`; `runTakeoverReturnRecoverySweep` MUST recover stranded S1, S2, and S3 returns while `reconcile.ts` excludes only actively pending S1/S2/S3 windows (`runner-graph.ts`, `resume-recovery.ts`, `reconcile.ts`). *(Implemented)*
- A node interrupt MUST be admitted only on a `Running` flow run whose current node has a `Running` attempt of type `ai_coding | judge | orchestrator` (refusing `cli`/`check` with `MaisterError("PRECONDITION")`), re-asserting BOTH `runs.current_step_id` and the attempt's `Running` status inside the park transaction (`CONFLICT` on lost race) (`node-interrupt`). *(Implemented)*
- Answering a `node_interrupt` MUST commit the HITL response before applying any workspace policy (only the CAS-winning request or a byte-identical replay may apply it), confirm irreversible `stop` or non-`keep` restarts, restrict `restart_from` to ledger-derived nodes (staling `[target, ...downstreamOf(target)]`), inject operator text as a fenced prompt append, and wake via cap-safe `claimGraphResumeSlot` or `claimNodeInterruptResume` (`hitl/respond`, `applyNodeInterruptResume`). *(Implemented)*
- Accounting MUST exclude `operator_interrupt` (bounded by `MAISTER_MAX_OPERATOR_RESTARTS`), `failed_rework_claim`, `crashed_rework_claim`, and `action_completion.source='human_rework'` from `rework.maxLoops` effective-attempt counts and from BOTH Observatory auto-correction counters (`retryCount`, `reworkCount`) (`rework-baseline.ts`, `observatory-core.ts`). *(Implemented)*

## Edge cases

Refusal matrix — each row is phrased as the allow-list the code uses (Implemented — ADR-160 / ADR-161 / ADR-228):

| Condition | Code | HTTP | Surface |
| --- | --- | --- | --- |
| `runs.status` not in `{Review, Failed, Crashed}` at claim | `PRECONDITION` | 409 | claim |
| `run_kind` not in `{flow}` | `PRECONDITION` | 409 | claim — message names branch sync / relaunch |
| `company_id`, `agent_kind`, `parent_run_id`, `specialist_run_links`, `projects.archived_at`, or `workspaces.archived_at` set | `PRECONDITION` | 409 | claim |
| `workspace_mode='shared'` / launched evaluation lineage / `host_owned` workspace | `PRECONDITION` | 409 | claim |
| workspace absent or `removed_at` set | `PRECONDITION` | 409 | claim |
| `workbenchClaimHoldsTree(workspace)` active (`workspace_busy`) | `CONFLICT` | 409 | claim / return / release / abandon |
| `Crashed` local execution host unreachable | `EXECUTOR_UNAVAILABLE` | 503 | claim |
| `Crashed` live supervisor session (`execution_host_not_quiescent`) | `CONFLICT` | 409 | claim |
| stale `Failed`/`Crashed` vs newer `task_launch_intents` (`launch_recovery_conflict` / `launch_recovery_unresumable`) | `CONFLICT` / `PRECONDITION` | 409 | claim |
| no `ai_coding \| cli \| check` anchor (`unsupported_anchor_node_type` / `no_failed_anchor_attempt`) | `PRECONDITION` | 409 | claim |
| missing/wrong `Origin` (`launch_interactive_origin_required`) or missing `recoverRun` on `Failed`/`Crashed` claim | `UNAUTHORIZED` | 403 | claim |
| invalid server origin configuration (`launch_origin_configuration_invalid`) on `Failed`/`Crashed` claim | `CONFIG` | 400 | claim |
| re-entry unresolved (`Review` claim) | `PRECONDITION` | 409 | claim — message names relaunch |
| concurrency cap full | `CONFLICT` | 409 | claim — never `Pending` |
| `Review \| Failed \| Crashed → HumanWorking` CAS lost | `CONFLICT` | 409 | claim |
| actor is not `owner_user_id` | `UNAUTHORIZED` | 403 | return / release |
| claim is an ADR-030 takeover, not in `REWORK_CLAIM_DECISIONS` | `PRECONDITION` | 409 | return — use `/takeover/return` (and `/takeover/return` refuses rework claims) |
| `remote` not in `listRemotes()`, unrecorded `handoff` (`handoff_branch_not_recorded`), or remote mismatch (`handoff_remote_mismatch`) | `PRECONDITION` | 409 | return |
| branch not fast-forwardable | `PRECONDITION` | 409 | return — carries `{command, localSha, remoteSha, aheadBy, behindBy, instructions[]}` |
| `complete_node` unsupported (`complete_node_unsupported_for_node_type`, `complete_node_requires_structured_output`, `complete_node_requires_decide_output`, `complete_node_terminal_failure_transition`, `complete_node_requires_plan_review_artifacts`, `complete_node_requires_result_contract`) or invalid/missing produce (`invalid_produced_path`, `missing_produced_file`, `missing_produced_artifact`) | `PRECONDITION` | 409 | return |
| worktree dirty (`dirty_worktree`), 0-commit `Review` return, 0-commit `Failed`/`Crashed` return without `allowEmptyCommits: true` (`empty_commits_confirmation_required`), or Phase 2b CAS/claim-owner fence lost | `CONFLICT` | 409 | return — no ledger write |
| conflicting `remote` and `source.remote` or unknown JSON keys | `CONFIG` | 400 | return |
| terminal `complete_node` readiness unsatisfied (`assertEvidenceReady("review")`, `evidence_not_ready`) | `PRECONDITION` | 409 | return |
| return ledger tx failed | `EXECUTOR_UNAVAILABLE` | 503 | return — retryable, still `HumanWorking` |
| `reentry` below engine floor `3.5.0` or naming an unknown node | `CONFIG` | 400 | manifest compile |
| interrupt admission term unmet (`cli`/`check` names the deferral) | `PRECONDITION` | 409 | node-interrupt |
| `Running → NeedsInput` CAS lost to node completion | `CONFLICT` | 409 | node-interrupt |
| `checkpointSession` undeliverable | `EXECUTOR_UNAVAILABLE` | 503 | node-interrupt — re-thrown, no mutation |
| machine/agent actor answering `node_interrupt` | `UNAUTHORIZED` | 403 | `respondToHitl` chokepoint |
| `restart_from` target has no prior attempt in this run | `PRECONDITION` | 409 | hitl respond — no forward skips |
| `MAISTER_MAX_OPERATOR_RESTARTS` reached | `CONFLICT` | 409 | hitl respond |

The machine-actor row has no system exception (ADR-183): the host-pressure
auto-resume never goes through `respondToHitl` — the `system_sweep` calls
`applyNodeInterruptResume` directly — so no token, route or body field can
answer a `node_interrupt` as `system`.

Crash windows — accepted residuals, each recovered rather than prevented (Implemented — ADR-160 / ADR-161 / ADR-183 / ADR-228):

| Window | Durable state | Recovery |
| --- | --- | --- |
| **CA1** claim tx committed, response lost | `HumanWorking`, open claim row, `scheduled_removal_at=NULL` | None needed — the claim is the durable intent; a retry loses the CAS → `CONFLICT`. |
| **CA2** fetch/FF + `output.produces` staged into `nodeRunDir`, Phase 2b tx not committed | `HumanWorking`, worktree/staging advanced | Idempotent — FF and staging are no-ops on retry; the operator re-clicks Return. |
| **CA3** return committed (`Review`, `restart_node`, or no-gates non-terminal `complete_node`), `runFlow` never dispatched | `Running`, cursor at target node | `runTakeoverReturnRecoverySweep` S1/S2 re-dispatches (scoped to latest returned claim row + `NOT EXISTS` post-return non-takeover attempt). |
| **CA4** return committed for gates-only `complete_node`, `runFlow` never dispatched | `Running`, cursor at anchor, open `human_rework` attempt (`finish_continuation IS NULL`) | `runTakeoverReturnRecoverySweep` S3 re-dispatches `runFlow` executing gates with 0 ACP spawns. |
| **CA5** partial Phase 2b ledger write | impossible | All Phase 2b return writes are ONE transaction; rollback ⇒ `EXECUTOR_UNAVAILABLE` 503 with run still `HumanWorking`. |
| **CA6** release committed (`Review \| Failed \| Crashed`), `promoteNextPending` killed | Run settled; `task_launch_intents` settled via trigger | Next scheduler tick drains `Pending`. |
| **CA7** terminal no-gates `complete_node` settled `Review`, `promoteNextPending` killed | Run settled in `Review` | Next scheduler tick drains `Pending`. |
| **CB1** checkpoint delivered, park tx not committed | `Running`, agent SIGTERMed | `needs-input.json` unlinked in the catch; the runner's `STEP_CHECKPOINTED` path parks on the same state. |
| **CB2** checkpoint `EXECUTOR_UNAVAILABLE` | no mutation | Re-thrown 503; run stays `Running`. No split-brain. |
| **CB3** restart recorded, `runFlow` not dispatched | `NeedsInput`, attempt `Reworked` | The HITL already-delivered self-heal branch re-drives `scheduleResume`. |
| **CB4** workspace policy applied, ledger tx not committed | worktree rewound | Idempotent — re-deciding re-applies against the same `checkpoint_ref`. |
| **CB5** interrupted run idled then abandoned at 24 h | terminal | Inherited `hook_trip` behaviour; both sweeper passes include `node_interrupt`. |
| **CB6** host-pressure rejection folded, park tx not committed (ADR-183 W2) | node attempt `Running`, `action_completion` holds `host_pressured` | The driver yields; the continuation worker's replay of the stored completion reaches the same park branch. |
| **CB7** auto-resume answered, claim not taken (ADR-183 W4) | `responded_at` set, run `NeedsInputIdle` | The `system_sweep` re-drives `claimNodeInterruptResume` every tick; over cap or fenced the claim stays deferred (never `resume_requested_at`). |

Degradations that are not refusals (Implemented): a `checkpoint_ref` missing at
restart time degrades to workspace policy `keep` with a WARN and is never guessed;
gates staled by a return move through the ordinary `gate_results` lifecycle and
throw nothing.

## Crash recovery of a condition wait (Implemented)

Before a park, the graph records intent and the exact predecessor command. Reconciliation retries quiescence on the same assignment until the original attempt start plus the manifest timeout. On expiry the clock closes the occurrence and fences the assignment through the classified crash transition. Once resolved, recover the persisted next edge and its dispatch claim. A newer epoch adopts the same logical key after fencing the old driver.

See [the governing contract](waits.md).

## Linked artifacts

- **ADRs** — [ADR-160](../decisions.md#adr-160-review-run-rework-claim-with-fast-forward-only-handoff-round-trip),
  [ADR-161](../decisions.md#adr-161-operator-node-interrupt-with-corrective-restart),
  [ADR-228](../decisions.md#adr-228-failed-and-crashed-flow-node-rework-claim);
  precedents [ADR-030](../decisions.md#adr-030-manual-takeover-as-a-local-worktree-handoff-humanworking-status)
  manual takeover, [ADR-141](../decisions.md#adr-141-branch-sync-with-ai-conflict-resolver-and-reopen) branch sync,
  [ADR-086](../decisions.md#adr-086-domain-event-outbox-as-the-shared-trigger-bus) domain events.
- **Spec** — `.ai-factory/specs/run-continuation-controls.spec.md` and `.ai-factory/specs/failed-crashed-rework-claim.spec.md` (REQ / AC / test-id matrices).
- **Analytics** — [`runs.md`](runs.md), [`manual-takeover.md`](manual-takeover.md),
  [`hitl.md`](hitl.md), [`workbench-lifecycle.md`](workbench-lifecycle.md),
  [`flow-graph.md`](flow-graph.md), [`domain-events.md`](domain-events.md),
  [`branch-sync.md`](branch-sync.md).
- **API** — [`api/web.openapi.yaml`](../api/web.openapi.yaml) (`run-continuation` tag),
  [`api/async/web-runs.asyncapi.yaml`](../api/async/web-runs.asyncapi.yaml),
  [`api/async/outbound-webhooks.asyncapi.yaml`](../api/async/outbound-webhooks.asyncapi.yaml).
- **DB** — [`database-schema.md`](../database-schema.md), [`db/domain-events.md`](../db/domain-events.md),
  [`db/runs-domain.md`](../db/runs-domain.md); migrations `0125`, `0419` (`0419_rework_claim_failed_crashed`).
- **DSL** — [`flow-dsl.md`](../flow-dsl.md), `web/lib/config.schema.ts`,
  `web/lib/flows/flow-dsl-grammar.ts`.
- **Errors** — [`error-taxonomy.md`](../error-taxonomy.md) (no new code; cell entries only).
