# Manual takeover domain

> **Status: Implemented (ADR-030).** Claim/return routes, migration `0011`
> (`node_attempts` takeover columns), and the `HumanWorking` status are all
> shipped. Implementation-status tags below reflect HEAD after the takeover
> slice landed.

## Purpose

**Manual takeover** is a LOCAL worktree handoff (Implemented). A reviewer
parked at a `human_review` node claims the run, edits its **existing**
worktree by hand on the same host, then returns it for re-validation. The domain
boundary is the takeover lifecycle (claim → human edit → return / release /
abandon), the read-only git ops that capture the human's work, the reuse of
graph-engine staleness to force a rerun, and the run-detail **timeline read
model** that renders the whole history. It does **not** cover branch targeting,
PR promotion, or the `merge`/`human_edit` node types (all promotion-slice
concerns), nor typed artifact instances (**ADR-037/038**). The locked decision is
[ADR-030](../decisions.md#adr-030-manual-takeover-as-a-local-worktree-handoff-humanworking-status).

## Domain entities

- **Takeover claim** — a run transition `NeedsInput → HumanWorking`
  (`runs.status`). Session-less by design; holds a concurrency slot and a
  worktree.
- **Manual takeover assignment** — an `assignments` row (ADR-040) with
  `action_kind='manual_takeover'`, created and claimed by the takeover actor
  after the `HumanWorking` CAS succeeds.
- **Takeover attempt** — the `node_attempts` row of the `human_review` node that
  carries the takeover columns `owner_user_id`, `base_ref`, `returned_commits`,
  `returned_diff` (raw `git log`/`git diff` text; nullable, populated only on
  return). See [`../db/runs-domain.md`](../db/runs-domain.md).
- **Exposed worktree** — the existing checkout on `workspaces.branch`. Legacy
  claims expose `workspaces.worktree_path`. Addressed claims expose the
  execution host ID and opaque workspace handle. See
  [selected supervisor ownership](execution-hosts.md#selected-supervisor-stage-c-implemented).
- **Owner** — `users.id` recorded in `node_attempts.owner_user_id` at claim.
  The owner is any project member with the `answerHitl` action; role-gated
  claim belongs to the assignments slice (**ADR-040**).
- **Base ref** — the `merge-base` of the run branch and the project default
  branch, resolved server-side by `resolveBaseRef`. The `<base>` of both ranges.
- **Validation re-entry node** — the `human_review` node's
  `transitions.takeover` target (a gate-bearing validation node — `checks`),
  resolved from the pinned manifest, never `implement`, never `human_edit`.
- **Read-only git ops** — `logRange` (`git log <base>..<branch>`),
  `diffRange` (`git diff <base>..<branch>`), `resolveBaseRef`
  (`git merge-base <mainBranch> <branch>`) in `web/lib/worktree.ts`.
- **Timeline read model** — `getRunTimeline(runId)` over `node_attempts` +
  `gate_results`, distinguishing **current vs stale** gates.

## State machine

The takeover slice of the run state machine (full machine in
[`runs.md`](runs.md)):

```mermaid
stateDiagram-v2
    NeedsInput --> HumanWorking: claim<br/>(human_review takeover decision)
    HumanWorking --> Running: return<br/>(rerun validation path)
    HumanWorking --> NeedsInput: release<br/>(no changes, review HITL re-opens)
    HumanWorking --> Abandoned: abandon
    Running --> NeedsInput: fresh human_review gate<br/>after staled gates rerun
```

`HumanWorking` is a REAL `runs.status` value (not an in-`Running` pointer move),
counts against the global cap, and is excluded from the startup recovery sweep —
see the four invariants in [`runs.md`](runs.md#manual-takeover-status-humanworking-implemented).

## Process flows

### Claim (Implemented)

```mermaid
sequenceDiagram
    actor U as Reviewer
    participant W as Web route
    participant DB as Postgres

    U->>W: POST /api/runs/{runId}/takeover/claim (empty body)
    W->>DB: requireActiveSession + requireProjectAction(answerHitl)
    W->>DB: load run + workspace, assert status=NeedsInput
    W->>DB: assert current node is human_review AND decisions include takeover
    W->>DB: markHumanWorking (CAS status=HumanWorking WHERE status=NeedsInput)
    W->>DB: complete active review assignment, if present
    W->>DB: claimTakeover (append takeover node_attempts row + owner_user_id)
    W->>DB: create + claim manual_takeover assignment
    W-->>U: 200 worktreePath / branch / ownerUserId
```

The claim returns context for the existing checkout. A selected-host claim
shows the supervisor and its opaque workspace handle. Use the approved access
path to that supervisor. An operator with access to its private state store
can match the handle to the retained, unreleased workspace and provide access
under the host's repository policy. Return uses that same checkout and expects
clean committed changes. A lost CAS
(concurrent claim) returns 409 `CONFLICT`; a wrong run state or non-`human_review`
node returns 409 `PRECONDITION`.

### Return — two-phase commit (Implemented)

```mermaid
sequenceDiagram
    actor U as Owner
    participant W as Web route
    participant DB as Postgres
    participant FS as Worktree
    participant R as Runner

    Note over W: Phase 1 - intent read (no AFTER-side marker)
    U->>W: POST /api/runs/{runId}/takeover/return (empty body)
    W->>DB: SELECT ... FOR UPDATE assert status=HumanWorking AND owner=session.user AND not terminal
    Note over W: Phase 2 - git + ledger side-effect
    W->>FS: resolveBaseRef (merge-base mainBranch branch)
    W->>FS: logRange (git log base..branch)
    W->>FS: diffRange (git diff base..branch)
    W->>DB: recordTakeoverReturn returned_commits / returned_diff / base_ref
    W->>DB: markDownstreamStale reentryNode + downstreamOf(reentryNode)
    Note over W: Phase 3 - AFTER-side marker
    W->>DB: markReturnedToRunning status=Running + takeover attempt ended_at
    W->>DB: complete manual_takeover assignment
    W-->>R: queueMicrotask runFlow resume at transitions.takeover (checks)
    R->>DB: staled gates rerun over the human commits then fresh human_review
```

The AFTER-side idempotency marker is the `status='Running'` flip plus the
takeover row's `ended_at` — never set before the git/ledger side-effect
completes. The full failure-classification table is in
[`../api/web.openapi.yaml`](../api/web.openapi.yaml) and the plan; the run
machine never partial-commits a return.

### Downstream staleness + rerun (Implemented)

On return, the re-entry node and everything after it go stale and rerun before
the run can reach a fresh review:

```mermaid
flowchart LR
    Resolve[resolve reentryNode =<br/>human_review transitions.takeover] --> Stale[markDownstreamStale<br/>reentryNode + downstreamOf]
    Stale --> Flip[re-entry + downstream node_attempts -> Stale<br/>their passed gate_results -> stale]
    Flip --> Resume[runner resumes at reentryNode]
    Resume --> Rerun[staled gates rerun over the human commits]
    Rerun --> Fresh[fresh human_review gate produced]
```

The explicit `reentryNode` inclusion is REQUIRED because the as-built
`downstreamOf` (exported from `web/lib/flows/graph/runner-graph.ts`)
**excludes its start node**, but the re-entry is a gate-bearing node whose prior
PASS validated *pre-takeover* code and MUST flip stale. `markDownstreamStale` is
the existing graph-engine 2-arg helper; no new staleness machinery is added.

### Timeline read model — current vs stale (Implemented)

`getRunTimeline(runId)` (extends `web/lib/queries/run.ts`) returns one ordered
read model over the append-only ledger:

- **Node attempts** — every `node_attempts` row (highest-attempt-wins ordering
  matches graph templating), with `decision`, `rework_from_node`, `acp_session_id`
  checkpoint refs, and the takeover columns `owner_user_id` / `returned_commits` /
  `returned_diff` / `base_ref`.
- **Gates** — joined `gate_results` (`kind` / `mode` / `status` / `verdict`),
  each flagged **current** or **stale** (`status='stale'`).
- **Handoff block** — for a takeover attempt: owner, elapsed time (from the
  takeover attempt `started_at`), branch, the returned commit list, and the
  returned raw diff (rendered in a `<pre>`, no syntax highlighting per the
  standing deferral).

The page reads `node_attempts` + `gate_results` + the takeover columns;
it never recomputes status from supervisor in-memory state. A minimal/legacy
linear run renders an empty-but-valid timeline (no crash).

## Expectations

- A takeover claim is allowed ONLY when `runs.status='NeedsInput'` AND the
  current `runs.current_step_id` node is a `human_review` node whose pinned
  manifest `finish.human.decisions` includes `takeover`; any other state →
  409 `PRECONDITION`.
- The claim transition is a status-guarded CAS
  (`status='HumanWorking' WHERE status='NeedsInput'`); a concurrent loser →
  409 `CONFLICT`. No two claims succeed for one run.
- Claim returns the existing `branch` and `ownerUserId`. A legacy claim returns
  the local `worktreePath`. An addressed claim returns a null path and adds
  `executionHostId` and `workspaceHandle`. It requires current `readRepoFiles`,
  an active assignment and a verified HEAD on the selected supervisor. The
  claim transaction checks the same assignment and review node before
  changing ownership.
- `HumanWorking` counts toward `MAISTER_MAX_CONCURRENT_RUNS` exactly like
  `Running`/`NeedsInput` through BOTH scheduler cap-check predicates.
- `HumanWorking` is session-less and is NEVER classified `Crashed` by
  `runResumeRecoverySweep` (its SELECT filters `status='NeedsInput'`).
- **(Implemented, ADR-081)** Rework `session_policy` resolution does NOT affect
  the takeover-return path: a returned takeover has no live agent session to resume,
  so downstream re-validation always dispatches a fresh session regardless of
  `session_policy`; takeover claim/return semantics are unchanged.
- The return route accepts an EMPTY body; `worktreePath`, `branch`, `baseRef`,
  and `ownerUserId` are ALL derived from server-state — NEVER a body field.
- Return is allowed ONLY when `runs.status='HumanWorking'` AND the session user
  equals `node_attempts.owner_user_id`; otherwise 409 `PRECONDITION` (wrong
  state) or 403 `UNAUTHORIZED` (non-owner). Owner-only is hard; "take over
  stale work" by another user is the assignments slice (**ADR-040**).
- Return is a two-phase commit: the AFTER-side marker
  (`status='Running'` + takeover `ended_at`) is set ONLY after `git log`/`git
  diff` + `recordTakeoverReturn` + `markDownstreamStale` all succeed.
- Assignment completion is part of that after-side transaction: the manual
  takeover assignment is completed only after artifacts, staleness, cursor, and
  `Running` status have committed.
- A dirty worktree on return (`git status --porcelain=v1 --untracked-files=all`
  non-empty — uncommitted tracked edits OR untracked files) is rejected 409
  `CONFLICT` BEFORE any ledger write, because the recorded `base..branch`
  log/diff captures committed work ONLY; the run stays `HumanWorking`, retryable
  after the operator commits or discards.
- An empty return (`base..branch` has zero commits) is rejected 409 `CONFLICT`
  BEFORE any ledger write — the route NEVER records an empty return; the run
  stays `HumanWorking`, retryable after the operator commits (or releases).
- A git-op failure (`logRange`/`diffRange`/`resolveBaseRef`) on return leaves the
  run `HumanWorking` with NO ledger write and NO status flip (409 `CONFLICT`,
  retryable); a ledger/staleness write throwing mid-side-effect → 503
  `EXECUTOR_UNAVAILABLE`, run stays `HumanWorking`.
- On return the runner stales `[reentryNode, ...downstreamOf(graph, reentryNode)]`
  — re-entry INCLUDED — and resumes at the `human_review` node's
  `transitions.takeover` target (`checks`), never `implement`, never `human_edit`.
- Return records the returned commit set + raw diff MINIMALLY as text on the
  takeover `node_attempts` row (`returned_commits`, `returned_diff`, `base_ref`);
  it creates NO typed artifact instances.
- Release without changes returns the run to `NeedsInput` (the original review
  HITL re-opens); abandon of a `HumanWorking` run runs `releaseHumanWorking`
  then the standard abandon transition and frees the slot via
  `promoteNextPending`.
- The run-detail timeline distinguishes current vs stale gates and shows ALL
  node attempts, decisions, checkpoints, handoffs, returned commits, and rerun
  results in ONE view.

## Edge cases

- **Claim on a non-`human_review` node or wrong status** → `PRECONDITION` (409).
  Run unchanged.
- **Concurrent claim (two reviewers)** — the CAS loser gets `CONFLICT` (409);
  exactly one owner is recorded.
- **Return by a non-owner** → `UNAUTHORIZED` (403). Run stays `HumanWorking`.
- **Return when already returned** (run now `Running`) → `PRECONDITION` (409),
  no re-import (idempotent terminal).
- **Abandon of a `HumanWorking` run** (`POST /api/runs/{runId}/abandon`) →
  `releaseHumanWorking` (`HumanWorking → NeedsInput`) precedes `markAbandoned`,
  because the abandon CAS guard excludes `HumanWorking`; then `promoteNextPending`
  frees the held slot. An already-terminal run loses the abandon CAS →
  `PRECONDITION` (409).
- **Dirty worktree on return** (uncommitted tracked edits OR untracked files —
  `git status --porcelain=v1 --untracked-files=all` non-empty) → `CONFLICT`
  (409); no ledger write, no status flip. The commit-ref-only `base..branch`
  log/diff would silently drop the work, so the route refuses; retryable after
  the operator commits or discards.
- **Empty return** (`base..branch` has zero commits) → `CONFLICT` (409); the
  route records NO empty return, no status flip, retryable after the operator
  commits or releases instead.
- **`git log`/`git diff`/`merge-base` fails** (worktree removed, git error) →
  `CONFLICT` (409); no ledger write, no status flip, retryable after the operator
  restores the worktree.
- **Ledger / `markDownstreamStale` throws mid-side-effect** →
  `EXECUTOR_UNAVAILABLE` (503); the `FOR UPDATE` re-read finds the run still
  `HumanWorking`, so a retry replays cleanly.
- **Oversized diff** — `diffRange` returns `{ text, truncated }` cut at
  `EXEC_MAX_BUFFER`; it does NOT throw. The takeover-return path re-appends the
  in-band marker to `returned_diff` so the stored evidence still flags the cut.
- **Ref/path injection** — `logRange`/`diffRange`/`resolveBaseRef` validate the
  branch (`branchNameSchema`), the worktree path (`absolutePathSchema`), and the
  base ref (`/^[A-Za-z0-9_./-]+$/`, no `..`); a bad ref → `CONFLICT`.
- **Process dies AFTER the return flip but BEFORE the runner attaches** — the
  return route flips `HumanWorking → Running` (the AFTER-side marker) and then
  `queueMicrotask(runFlow)`; a crash in that window strands the run in `Running`
  holding a cap slot, with no live runner. `runTakeoverReturnRecoverySweep`
  covers three recovery windows (S1, S2, S3 — Implemented, ADR-030 / ADR-160 / ADR-228):
  **S1** (`Review` rework claims and ADR-030 takeovers whose re-entry node's
  `gate_results` are still `stale` with no post-takeover non-takeover attempt),
  **S2** (`Failed`/`Crashed` `restart_node` and no-gates `complete_node` returns
  with zero stale gates, scoped to the **latest** returned claim row per run and
  `NOT EXISTS` any post-return non-takeover attempt on the run so multi-hop
  progress never false-positives), and **S3** (`complete_node` with
  `pre_finish.gates` open `human_rework` attempt with `finish_continuation IS
  NULL` and no unexpired `flow_driver_token` lease, executing gates with zero
  ACP spawns). **Action: RE-DISPATCH the graph runner**
  (resume at `runs.current_step_id`). This
  is SAFE because the graph runner's resume is CAS-guarded and idempotent: if a
  runner is already live the re-dispatch loses the claim and no-ops; if the resume
  pointer is genuinely stale the existing fail-closed path
  (`runner-graph.ts:379`) writes `Crashed`. A naive "`Running` + no live session
  → `Crashed`" sweep is REJECTED — it would false-positive on a legitimately
  session-less `command_check` gate executing after the return.

## Review-run rework claim (ADR-160 — Implemented)

[ADR-160](../decisions.md#adr-160-review-run-rework-claim-with-fast-forward-only-handoff-round-trip)
adds a **second** way into `HumanWorking`, from `Review` instead of `NeedsInput`.
It reuses this domain's substrate rather than forking it; the full contract lives
in [`run-continuation.md`](run-continuation.md). What follows is only the
delta, so neither file restates the other.

**Shared with the ADR-030 takeover, unchanged:**

- The `runs.status='HumanWorking'` value, its session-less-but-holds-a-worktree
  property, and its exclusion from `runResumeRecoverySweep`.
- The claim-row shape: a takeover-shaped `node_attempts` row with
  `owner_user_id` set and `ended_at` null, plus a `manual_takeover` assignment.
- The two-phase return skeleton — git reads and every refusal first, then ONE
  transaction for `recordTakeoverReturn` + artifacts + `markDownstreamStale` +
  the `Running` CAS + the cursor park.
- `runTakeoverReturnRecoverySweep`, which covers the crashed-before-dispatch
  window for both provenances across S1 (ADR-030), S2 (`Review` / `restart_node` /
  no-gates `complete_node`), and S3 (gates-only `complete_node` with
  `action_completion.source = 'human_rework'`); `reconcile.ts` excludes only
  actively pending S1/S2/S3 windows so post-return crashes on later nodes still
  reconcile normally.
- The abandon route checks `workbenchClaimHoldsTree` before releasing a
  human takeover. It locks the workspace `FOR UPDATE`, then the Run
  `FOR NO KEY UPDATE`. The latter serializes status changes while allowing
  an in-flight command to verify its Run foreign key and release its shared
  lock on the execution assignment.

**Differs from the ADR-030 takeover:**

| Axis | ADR-030 takeover (Implemented) | ADR-160 / ADR-228 rework claim (Implemented) |
| --- | --- | --- |
| Entry status | `NeedsInput` at a parked `human_review` node | `Review`, `Failed`, or `Crashed` (including `discard-only`) |
| Concurrency | enters from an already-counted status — no cap change | `Review`/`Failed`/`Crashed` are slot-free, so the claim **acquires** a slot and re-checks the cap under `takeSchedulerLock`; cap-full ⇒ `CONFLICT`, never `Pending` |
| Claim anchor | the `human_review` node the run is parked at | `Review`: the **last executed node**; `Failed`/`Crashed`: latest non-human `Failed` or open `Running` attempt (`ai_coding \| cli \| check`) |
| Provenance marker | no `decision` written on the claim row | `decision ∈ {'review_rework_claim', 'failed_rework_claim', 'crashed_rework_claim'}` |
| Re-entry node | the node's declared `transitions.takeover` | `Review`: manifest `reentry` → last executed `human` node's `transitions.takeover`; `Failed`/`Crashed`: `complete_node` (gates-only or next node / direct `Review`) or `restart_node` |
| Ingest | none — the human edits the worktree in place | `git fetch` + `merge --ff-only` against `published` or server-recorded `workspaces.handoff_*` before the dirty check; non-FF ⇒ `PRECONDITION`, no mutation |
| Release target | `NeedsInput` — the original review HITL re-opens | Exact provenance `originStatus` (`Review` / `Failed` / `Crashed`) |
| Eligibility | the parked node itself is the gate | allow-list: `run_kind='flow'`, `company_id IS NULL`, `agent_kind IS NULL`, `parent_run_id IS NULL`, `workspace_mode <> 'shared'`, non-evaluation lineage, non-specialist-linked, active project, local `legacy_path` workspace with `removed_at IS NULL AND archived_at IS NULL`, `!workbenchClaimHoldsTree` |
| Domain events | none | `run.rework_claimed` / `run.rework_returned`, in the same transaction as the domain write |
| Lifecycle actions | all `human-owned`-disabled | ADR-181 owner Git panel carve-out (`exportBranch`, `snapshotCommit`, `handoffBranch`, `discardChanges`, `update`, `openPr`, `reattach`) enabled **for the claim owner only** |

**One shared behaviour changed for both.** `markDownstreamStale` now picks, per
node, the latest attempt with `owner_user_id IS NULL`, so a claim row can never
shield a node's real last execution from gate staling. This was written for the
rework claim — whose anchor is by construction downstream of any re-entry — but
it is applied unconditionally, so it governs ADR-030 takeovers too. Whether it
changed observable ADR-030 behaviour was settled by test rather than by argument;
see ADR-160's consequences.

**ADR-228 extension (Implemented):** [ADR-228](../decisions.md#adr-228-failed-and-crashed-flow-node-rework-claim)
extends rework claims to top-level `Failed` and `Crashed` (including `discard-only`)
Flow runs anchored on `ai_coding | cli | check` (`decision ∈ {'review_rework_claim',
'failed_rework_claim', 'crashed_rework_claim'}`), returning on Release exclusively to
their provenance `originStatus`. Cross-route guard: `POST /api/runs/{runId}/takeover/return`
explicitly refuses any `isReworkClaimDecision(active.decision)` claim with `409 PRECONDITION`
(operators must use `/rework-claim/return`).

## Linked artifacts

- ADRs: [ADR-030 Manual takeover](../decisions.md#adr-030-manual-takeover-as-a-local-worktree-handoff-humanworking-status),
  [ADR-160 Review-run rework claim](../decisions.md#adr-160-review-run-rework-claim-with-fast-forward-only-handoff-round-trip),
  [ADR-228 Failed and Crashed rework claim](../decisions.md#adr-228-failed-and-crashed-flow-node-rework-claim),
  [ADR-011 Workspace lifecycle](../decisions.md#adr-011-workspace-lifecycle-via-git-worktree),
  [ADR-009 Global concurrency cap](../decisions.md#adr-009-global-concurrency-cap--3),
  [ADR-008 Typed error taxonomy](../decisions.md#adr-008-typed-error-taxonomy-maistererror),
  [ADR-027 node_attempts ledger](../decisions.md#adr-027-append-only-node_attempts-run-ledger),
  [ADR-029 Split M11](../decisions.md#adr-029-split-m11-into-m11a--m11b--m11c),
  [ADR-081 Rework session policy (Implemented)](../decisions.md#adr-081-rework-session-policy-with-resume-by-default).
- API: [`../api/web.openapi.yaml`](../api/web.openapi.yaml)
  (`/api/runs/{runId}/takeover/claim`, `.../takeover/return`,
  `/api/runs/{runId}/abandon`).
- ERD: [`../db/runs-domain.md`](../db/runs-domain.md) (`node_attempts` takeover
  columns), [`../database-schema.md`](../database-schema.md).
- Related: [`runs.md`](runs.md), [`hitl.md`](hitl.md), [`run-continuation.md`](run-continuation.md),
  [`flow-graph.md`](flow-graph.md) (ledger/staleness/rework),
  [`workspaces.md`](workspaces.md) (worktree + read-only git ops),
  [`../flow-dsl.md`](../flow-dsl.md) (`transitions.takeover` wiring).
- Source: `web/lib/worktree.ts` (`logRange`/`diffRange`/`resolveBaseRef`),
  `web/lib/flows/graph/ledger.ts` (`claimTakeover`/`recordTakeoverReturn`/
  `markDownstreamStale`), `web/lib/flows/graph/runner-graph.ts` (`downstreamOf`),
  `web/lib/runs/state-transitions.ts` (`markHumanWorking`/`markReturnedToRunning`/
  `releaseHumanWorking`), `web/lib/queries/run.ts` (`getRunTimeline`),
  `web/lib/scheduler.ts` (cap predicates), `web/lib/runs/resume-recovery.ts`.

## Product workspace (Implemented)

Product uses native task progress and takeover ownership. A claimed takeover shows its human owner and next permitted action. It does not count as a working agent. See the [Product workspace contract](product-workspace.md).
