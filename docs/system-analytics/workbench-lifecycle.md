# Workbench lifecycle domain

> **Status: Implemented.** This contract covers operator actions
> for stopped, stale, crashed, finished, and no-longer-useful run workbenches.
> It extends the read-only workbench with explicit lifecycle controls while
> reusing the existing run status enum, workspace archive columns, supervisor
> session model, and git worktree helpers.

## Purpose

When an operator sees a stale, stopped, crashed, finished, or no-longer-useful
workbench in a sidebar, project panel, or run detail view, they need to decide
its fate there: stop live cost, preserve useful work, free disk, or hand the
branch to a local developer without spelunking through git.

When an operator stops an active run, MAIster should terminate the live
supervisor session and finalize the run by its kind — a flow run rests in
`Review`, an agent run is finalized to `Abandoned` (terminal) through its own
agent-termination path — leaving the worktree present for inspection, archive,
or drop instead of treating the operator stop as a crash.
**(Implemented — runKind-dispatched stop.)**

When an operator already knows a live flow or scratch run should be preserved or
discarded, MAIster should offer one-click **Stop & archive** and **Stop & drop**
that stop the run and then run the worktree op, instead of forcing a stop, a
wait for `Review`, then a separate second click. **(Implemented.)**

When an operator archives or drops a workbench, MAIster must preserve recoverable
work before any prune. Archive records the preservation result, removes the
owned worktree, and retains the run's historical status; Drop preserves first,
then removes only an owned worktree and marks non-`Done` runs `Abandoned`.

When an operator exports a branch, MAIster should push the existing run branch
to the selected remote and provide checkout commands. Dirty work is committed
first through the explicit snapshot commit sub-action.

When an operator wants to continue outside MAIster without final promotion,
MAIster should create a separate handoff branch at the workbench HEAD, push it
to a selected existing remote, and show copyable checkout commands while leaving
the run in its current review/terminal state.

## ADR-148 lifecycle contract (Implemented)

ADR-148 replaces the conflicting earlier GC and workbench-lifecycle
workspace-retention behavior in this
document. A run's status is immutable execution history; workspace presence is
a separate axis. The behavior below is implemented.

| Status | Automatic cleanup | Archive | Drop / Discard |
| --- | --- | --- | --- |
| `Pending`, `Running`, `HumanWorking`, `NeedsInput`, `NeedsInputIdle` | never | refuse or use the existing Stop & Archive path | refuse or use Stop & Drop |
| `WaitingOnChildren` | never | refuse; existing subtree abandon/cascade is the remediation | refuse; existing subtree abandon/cascade is the remediation |
| `Review`, `Crashed`, `Failed` | never | preserve, remove, retain original status | preserve, remove, set `Abandoned` |
| `Done`, `Abandoned` | due `MAISTER_GC_AGE_DAYS` only | preserve, remove, retain status | preserve, remove; `Done` stays `Done` |

Archive preflights active assignment, takeover, and unanswered actionable HITL.
It returns `409 PRECONDITION` without a Git side effect when any is active; it
does not synthesize HITL responses or erase assignments/session history. On
success `removed_at` makes Recover and every worktree-backed action refuse with
`PRECONDITION`, while the run remains visible as non-actionable history.

Every successful user removal (`archive`, `drop`, or `discard`) returns:

```json
{
  "ok": true,
  "runId": "uuid",
  "operation": "archive|drop|discard",
  "runStatus": "Review|Crashed|Failed|Done|Abandoned",
  "workspaceRemoved": true,
  "idempotent": false,
  "preservationOutcome": "not_needed|ref_created|snapshot_created",
  "archivedBranch": "optional-ref"
}
```

The body is empty, authorization is derived from the run through
`recoverRun`, and identical completed replay returns the established result
with `idempotent: true`; a conflicting completed intent returns `409 CONFLICT`.
`retention_gc` and `reconciliation` are internal dispositions, never request
body values. JSONL and other runtime-artifact retention are unchanged.

## Domain entities

- **Workbench** — the visible run/workspace unit in the left rail, portfolio
  cards, project active workspace panel, board/run detail views, and scratch
  detail.
- **Stop** — terminate a live supervisor session and finalize the run by its
  kind: a flow run lands in `Review`; a scratch run lands in `Review` when it
  has a live worktree, otherwise `Abandoned`; an agent run is finalized to
  `Abandoned` (terminal) via `finalizeAgentRun`. `POST /api/runs/{runId}/stop`
  dispatches on `runs.run_kind` (allow-listed `flow | scratch | agent`); the
  scratch detail surface keeps the dedicated `POST /api/scratch-runs/{runId}/stop`
  route, which now delegates to the same shared scratch-stop primitive.
  **(Implemented — runKind-dispatched stop.)**
- **Stop & archive** — one combined action for a live flow or scratch run: stop
  first, then **Archive** the parked worktree. **(Implemented.)**
- **Stop & drop** — one combined action: stop first, then **Drop** the worktree.
  For flow runs this is `POST /api/runs/{runId}/stop-drop`; for scratch runs it
  reuses the existing single-transaction `POST /api/scratch-runs/{runId}/discard`
  (stop session + remove worktree → `Abandoned`). **(Implemented.)**
- **Archive** — call `preserveWorktree`, record `workspaces.archived_branch` and
  `archived_at`, remove the owned worktree, and retain run history.
- **Drop** — call `preserveWorktree`, remove the owned worktree with
  `removeOwnedWorktree`, record `removed_at`, and mark non-`Done` runs
  `Abandoned`.
- **Export branch** — optionally snapshot dirty files, then push the run branch
  with host git credentials. Export does not mark the run `Done`; promotion is
  still the merge/PR completion action.
- **Snapshot commit** — explicit operator action that commits dirty tracked and
  untracked work on the server-owned run branch. It does not push, archive,
  drop, promote, or create a branch.
- **Handoff branch** — operator-named continuation branch created at the
  workbench HEAD without switching the MAIster worktree away from its run
  branch. Existing local or remote handoff refs are reused only when they
  already point at the same workbench HEAD; different-head refs are conflicts.

## State and action matrix

| Run status / dialog                                                         | Stop                 | Archive                   | Drop                       | Export |
| --------------------------------------------------------------------------- | -------------------- | ------------------------- | -------------------------- | ------ |
| `Running` flow                                                              | yes -> `Review`      | no                        | no                         | no     |
| `NeedsInput` / `NeedsInputIdle`                                             | yes -> `Review`      | no                        | no                         | no     |
| live scratch dialog (`Starting`, `WaitingForUser`, `Running`, `NeedsInput`) | yes via scratch stop | no                        | no                         | no     |
| live agent (`Running` / `NeedsInput` / `NeedsInputIdle`)                    | yes -> `Abandoned`   | no                        | no                         | no     |
| `HumanWorking` (non-owner, or an ADR-030 takeover)                          | no                   | no                        | no                         | no     |
| `HumanWorking` holding an ADR-160 / ADR-228 rework claim, viewed by the claim owner | no                   | no                        | no                         | yes (Implemented) |
| `Review`                                                                    | no-op hidden         | yes                       | yes                        | yes    |
| `Crashed`                                                                   | no                   | yes while worktree exists | yes                        | yes    |
| `Done`                                                                      | no                   | yes until pruned          | yes, status remains `Done` | yes    |
| `Abandoned` / `Failed`                                                      | no                   | yes while worktree exists | yes                        | yes    |

The matrix is implemented as an allow-list in the ONE workbench git policy
(`web/lib/workbench-git/policy.ts`, which `web/lib/workbench-lifecycle/policy.ts`
re-exports). Unknown future statuses expose no actions until deliberately
added. Since ADR-181 the git actions are policy actions beside these four —
commit (`snapshotCommit`), `discardChanges`, publish (`exportBranch`),
`update`, `openPr`, `finalizePr` and `reattach` — and the run git panel
([`workbench-git.md`](workbench-git.md)) replaces the Export dialog; the
handoff branch form lives in its Publish section, and snapshot, handoff and
their metadata read still gate on `exportBranch`. Branch **sync** (ADR-141) is
the panel's `update`: the web route admits it in every parked status through
the policy, while the ext twin keeps its `Review`-only arm (top-level
`flow`/`agent`, `workspace_mode <> 'shared'`, non-experiment); see
[`branch-sync.md`](branch-sync.md). The combined
**Stop & archive** / **Stop & drop** below are not new policy actions either:
they compose the existing `stop` (live) and `archive`/`drop` (parked) actions
server-side so the operator clicks once.

### ADR-160 / ADR-228 rework-claim owner carve-out (Implemented)

`HumanWorking` disables **every** action with the reason `human-owned`. The
ADR-160 / ADR-228 rework claim pokes exactly one hole in that, and only for one actor:

- **Scope.** When `runStatus === 'HumanWorking'` **and** the viewer matches the
  claim's `owner_user_id` **and** the workspace is present and not removed,
  the owner gets the git set (ADR-181: publish, commit, discard, update, open
  PR, reattach). `stop`, `archive`, `drop` and `finalizePr` stay `human-owned`
  for the owner too — the run is mid-handoff, and removing its worktree or
  changing its status under the operator editing it is never the right
  default.
- **Why one flag opens four surfaces.** `snapshotWorkbenchCommit`,
  `createWorkbenchHandoffBranch`, and `getWorkbenchHandoffMetadata` all gate on
  `requireActionAllowed(ctx, "exportBranch")`, so enabling that single action is
  what makes the whole export/snapshot/handoff loop reachable during a claim.
  That coupling is deliberate and load-bearing: the claim exists precisely so the
  operator can get the branch out to another machine and push fixes back.
- **Non-owner is refused identically to no-claim.** A different member viewing a
  claimed run sees `human-owned` on all four, so the carve-out can never be used
  to race the owner. The policy input carries `claimOwnerUserId` and
  `viewerUserId`; every other status × owner combination keeps today's derived
  action set byte-for-byte.
- **The ADR-030 takeover is unchanged.** Its claim row carries no
  `decision ∈ {'review_rework_claim', 'failed_rework_claim', 'crashed_rework_claim'}` (`openReworkClaimOwnerUserId`), so it does not open the carve-out.

## Combined stop + worktree ops

`Stop & archive` and `Stop & drop` exist because the bare `stop` action lands a
run in a parked state (`Review` for flow/scratch with a worktree) from which the
operator usually wants the very next worktree op. Composing them server-side
keeps a single call with a single error path (the project's "one aggregating
endpoint over a client saga" convention).

The stop step commits first.
`stopFlowWorkbench` lands a flow run in `Review` (`stop.ts`, re-exported via `service.ts`), the shared
scratch-stop primitive lands a live scratch run in `Review` when it has a
worktree (`scratch-runs/state.ts` `dialogStatusAfterSupervisorStop`), and
`Review` satisfies `requireActionAllowed(ctx, "archive" | "drop")`. The
combined action checks the parked Run again and passes the authenticated
user ID to the lifecycle claim as `actorUserId`, just like standalone Archive
and Drop. The claim uses that ID for authorization and persists the operation,
attempt, expected status and lease.

- `Stop & archive` (`POST /api/runs/{runId}/stop-archive`, flow + scratch):
  stop, preserve recoverable work, then remove the owned worktree and retain
  the parked Run status.
- `Stop & drop` (`POST /api/runs/{runId}/stop-drop`, flow): stop, then
  `dropWorkbench` — worktree removed, non-`Done` run → `Abandoned`.
- Scratch `Stop & drop` is **not** a new route: it reuses
  `POST /api/scratch-runs/{runId}/discard`, which already stops the session and
  removes the worktree in one transaction (→ `Abandoned`).

Because the stop commit is durable before the worktree op, no two-phase
idempotency marker is added; the crash/failure windows degrade to the parked
state, from which the plain `Archive`/`Drop` actions complete the work:

| Failure                                                   | HTTP                 | Run state                                       | Recovery                               |
| --------------------------------------------------------- | -------------------- | ----------------------------------------------- | -------------------------------------- |
| Stop step fails                                           | 5xx / 409            | unchanged (still live)                          | retry the combined action              |
| Stop ok, archive/drop fails                               | that op's error code | `Review` (worktree intact)                      | plain `Archive` / `Drop` from the menu |
| Process crash between stop-commit and archive/drop-commit | —                    | `Review`, no orphan (worktree op never started) | plain `Archive` / `Drop`               |

Combined `Stop & *` for `runKind=agent` is out of scope this iteration; an agent
row exposes only the plain (terminating) `Stop`.

## Budget-breach preserve/drop composites

`budget_breach` (ADR-125) composes a narrower lifecycle path from the same
workbench primitives but does **not** call the generic `stop`,
`stopThenArchive`, or `stopThenDrop` dispatcher. The generic stop contract parks
flow/scratch work in `Review`; a budget operator choosing **Park the result**
means "preserve the work and stop this run", so the budget composite owns a
preserve-then-terminal transition:

- **Park / snapshot**: checkpoint any active session defensively, snapshot dirty
  work on the run branch when needed, archive the preserved ref, then mark the
  run `Abandoned` with `reason="budget_parked"`.
- **Park / export**: validate the requested branch name, reject local/remote
  collisions, snapshot dirty work first, create/push the exported branch through
  the existing branch/export primitives, archive the exported ref, then mark the
  run `Abandoned`.
- **Discard with dropWorkspace**: first run the default budget abandon terminal
  path (`Failed`, `BUDGET_EXCEEDED`), then remove the owned worktree and run
  branch. The final run status remains `Failed`; no-workspace rows accept the
  flag as a no-op and the UI hides the destructive variant.

The budget composite shares the lifecycle claim discipline where it performs
git/filesystem preservation, but its idempotency marker is the
`hitl_requests.response.stage` field. Failures before the first preservation
write set `stage:"failed"` and allow the operator to answer again; after a ref
is preserved, only same-payload completion is allowed.

## Route contracts and trust boundary

| Route                                    | Purpose                                                                                                                | Trusted identifiers                                                                         |
| ---------------------------------------- | ---------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------- |
| `POST /api/runs/{runId}/stop`            | Stop a live workbench, dispatched on `run_kind` (flow → `Review`, scratch → `Review`/`Abandoned`, agent → `Abandoned`) | `runId` is URL-param; `run_kind`, project, ACP session, and workspace metadata are DB state |
| `POST /api/runs/{runId}/stop-archive`    | Stop then archive a live flow or scratch run (Implemented)                                                             | `runId` is URL-param; body empty; project, session, and paths are DB state                  |
| `POST /api/runs/{runId}/stop-drop`       | Stop then drop a live flow run (Implemented); scratch reuses `/discard`                                                | `runId` is URL-param; body empty; project, session, and paths are DB state                  |
| `POST /api/runs/{runId}/archive`         | Preserve worktree into `maister/archive/{runId}`                                                                       | branch, paths, base ref, and project are DB state                                           |
| `POST /api/runs/{runId}/drop`            | Preserve then remove an owned worktree                                                                                 | worktree path and allowed root are server state                                             |
| `POST /api/runs/{runId}/export-branch`   | Push the run branch; optional force-with-lease retry                                                                   | remote, force and `expectedHead` are body-controlled; branch and paths are DB state         |
| `GET /api/runs/{runId}/handoff-metadata` | Read dirty state, remotes, suggested branch, and checkout preview                                                      | runId is URL-param; branch and paths are DB state                                           |
| `POST /api/runs/{runId}/snapshot-commit` | Commit dirty work on the run branch                                                                                    | commit message is body-controlled; branch and paths are DB state                            |
| `POST /api/runs/{runId}/handoff-branch`  | Create and push a continuation branch                                                                                  | remote and handoff branch are body-controlled; current branch, HEAD, and paths are DB state |

All routes require a session and project membership at `member` or above. Stop,
stop-archive, stop-drop, archive, and drop use `recoverRun` (the combined routes
authorize once for the whole composed operation); export uses `promoteRun`
because it performs a remote git write. Handoff metadata, snapshot commit, and handoff branch also
use `promoteRun` because they expose or mutate remote-continuation git state. No
route trusts body-provided project ids, worktree paths, current run branches, or
session ids. Strict JSON body schemas reject unknown fields before the service
sees them.

## Lifecycle operation claims

Archive, drop, export, snapshot commit, and handoff branch use a durable
single-owner claim on `workspaces.lifecycle_operation_state`,
`lifecycle_operation_claimed_at`, `lifecycle_operation_attempt_id`, and
`lifecycle_operation_name`. The claim is committed before git or filesystem side
effects and finalized only by the same attempt token. Stale `claiming` rows are
reclaimable using the same timeout as promotion claims. Transient push failures
leave the claim retryable; non-transient failures finalize as `failed`.
**(Implemented, ADR-181)** The claim also DECIDES on the status its operation
was admitted with (`lifecycle_operation_expected_run_status`): once the slot is
known free it locks the `runs` row (workspace row first, then run — the sync
claim's order) and refuses `CONFLICT` `details.reason: busy` unless
`runs.status` still equals it, so a recover that flipped `Crashed → Running`
after the admission wins; the recovers in turn refuse while a claim is live
([`workbench-git.md`](workbench-git.md)).

For host-owned Flow Drop and Discard, each transaction that abandons
descendants first locks the parent workspace and Run, verifies the original
assignment, generation, operation and attempt, and renews the live lease.
User actions also recheck the project recovery grant. The same checks apply
when admitting a receipt-backed child's `session.delete` command and before
issuing or replaying `workspace.preserve` after the cascade. Supervisor calls
run outside those transactions. If recovery or another claimant takes over,
the old cascade stops before its next mutation. Completed child retirements
remain durable.

**(Implemented, ADR-141)** Branch **sync** adds a sixth `lifecycle_operation_name`
value `"sync"` (TS-only — `lifecycle_operation_name` is plain `text` with no
CHECK). It claims the SAME `lifecycle_operation_*` slot, so it is mutually
exclusive with `archive | drop | exportBranch | snapshotCommit | handoffBranch`
for free: a held `"sync"` claim blocks archive/drop/export/snapshot/handoff and
vice versa, with no extra wiring. Beyond that shared slot, sync adds an explicit
**cross-column double fence with promotion** (since ADR-181 C26 every
lifecycle claim refuses a live promotion claim and `promoteRun` refuses any live
lifecycle claim, under the same `FOR UPDATE` workspace row lock): the
sync-claim transaction refuses when
`promotion_state ∈ {claiming, done}` (unless `reopened`), and `promoteRun`'s
claim transaction refuses when an active `lifecycle_operation_name='sync'` claim
exists. Both directions are matrix-tested. See [`branch-sync.md`](branch-sync.md).

## Expectations

- Lifecycle controls render from one shared DTO:
  `deriveWorkbenchLifecycleActions(...) -> enabled action ids`.
- The UI uses a shared `WorkbenchLifecycleActions` component across left rail,
  portfolio/project workspace rows, and run detail.
- Stop resolves a run's live supervisor sessions by the server-owned `runId`
  on each `listSessions()` record — NEVER by `run_sessions.acp_session_id`,
  which is still null while a node is mid-prompt (the graph runner persists it
  only after the dispatch returns) — before calling `deleteSession(sessionId)`.
  Matching by the null column would miss the live process and park the run
  terminal while the agent keeps mutating the worktree (split-brain). Raw
  supervisor handles are never serialized to the browser.
- Stop dispatches on `runs.run_kind` (allow-listed `flow | scratch | agent`,
  unknown → `PRECONDITION`): flow → `Review`, scratch → `Review` with a live
  worktree else `Abandoned`, agent → `Abandoned` via `finalizeAgentRun`. The
  agent path MUST call `deleteSession` to kill the live supervisor session —
  `finalizeAgentRun` only flips status and nulls `acp_session_id`, it never
  deletes the session — and finalizing frees the agent pool slot through the
  `MAISTER_MAX_CONCURRENT_AGENTS` promotion contract. (Implemented.)
- `Stop & archive` / `Stop & drop` commit the stop (parked status) before the
  worktree op; a worktree-op failure leaves the run in `Review`, retryable
  through the plain `Archive`/`Drop` action — never partially committed. Scratch
  `Stop & drop` reuses `/discard`. (Implemented.)
- Archive/drop refuse live write states instead of racing the agent.
- Preserve failure returns `409 CONFLICT` and no archive/drop mutation happens.
- Drop removes only a path under `worktreesRoot()` through `removeOwnedWorktree`.
- Export refuses dirty work unless `snapshotDirty=true` and `commitMessage` is
  non-empty. The UI normally commits first through `snapshot-commit`, then pushes
  a clean run branch. Non-fast-forward push rejection is `409 CONFLICT` with
  `pushRejected=non_fast_forward`, `canForce=true`, a retry hint and the
  observed `remoteHead` + `remoteRef`; a forced retry sends `force=true` with
  that `expectedHead` and leases exactly it (ADR-181). Other transient push
  failures are `503 EXECUTOR_UNAVAILABLE`.
- Handoff metadata lists server-discovered remotes. `origin` is only the
  default when it exists; otherwise the first validated remote is the default.
- Snapshot commit refuses clean worktrees and returns the new HEAD commit when
  dirty work was committed.
- Handoff branch refuses dirty worktrees, missing remotes, and different-head
  local or remote branch collisions before pushing the new branch. Same-head
  refs are idempotent retry evidence: a local same-head ref is reused after a
  transient push failure, and a remote same-head ref completes a lost-ack retry.
- Drop persists removal only if the run status still matches the status read
  before the owned worktree removal; stale run-status updates fail with
  `409 CONFLICT`.
- Export and handoff success states include non-chained checkout commands.
- EN and RU labels are shipped together under `workbenchLifecycle`.

### Acceptance criteria (per-surface)

- Project Flow detail places the authorized **Stop run** action in the Run metadata row (Implemented). Other workbench surfaces retain their existing Stop controls.
- A `Review`/terminal workbench with a present worktree shows **Archive**,
  **Drop**, and **Export**. The Export dialog contains snapshot commit and
  optional handoff branch controls.
- A removed worktree shows no lifecycle actions.
- `POST /api/runs/{runId}/archive` records the archive ref only after
  `preserveWorktree` succeeds.
- `POST /api/runs/{runId}/drop` calls preserve before remove and records removal
  only after owned removal succeeds and the run-status CAS still matches.
  For a host-owned Flow, Drop and Discard claim the workspace before retiring
  children. Only after the cascade succeeds can the same live owner enqueue
  `workspace.preserve`. A rejected cascade leaves no new command for recovery
  and releases only its own unissued claim for retry. A retry after command
  issuance reconciles the original receipt and fence for the same operation.
  An unsettled retained capture returns `409 CONFLICT` with
  `details.reason = retained_workspace_capture_pending` before claiming.
- `POST /api/runs/{runId}/stop` terminates a live `runKind=agent` run — kills the
  live supervisor session via `deleteSession` and finalizes it to `Abandoned`
  through `finalizeAgentRun` — instead of raising the old flow-only
  `PRECONDITION`. (Implemented.)
- `POST /api/runs/{runId}/stop-archive` (flow + scratch) and
  `POST /api/runs/{runId}/stop-drop` (flow) stop first, then run the worktree op,
  returning the worktree-op result; a worktree-op failure leaves the run in
  `Review`. Scratch `Stop & drop` reuses `/discard`. (Implemented.)
- `POST /api/runs/{runId}/export-branch` refuses dirty work without explicit
  snapshot consent, pushes the server-owned run branch, returns `pushedRef`, and
  exposes a force-with-lease retry only for non-fast-forward conflicts.
- `POST /api/runs/{runId}/snapshot-commit` commits dirty work exactly once under
  the lifecycle claim and does not push or change run status.
- `POST /api/runs/{runId}/handoff-branch` pushes only the requested handoff
  branch, reuses same-head refs on retry, and does not switch the MAIster
  worktree branch.
- Focused tests cover policy, service orchestration, route wrappers, read-model
  projection, real-git behavior, race/idempotency, UI dialogs, and Playwright
  smoke coverage across the visible panels.

## Edge cases

- Archive/Drop on an active-status run (`Pending`…`NeedsInputIdle`,
  `HumanWorking`) → refused; the combined Stop & Archive / Stop & Drop path is
  the remediation.
- `WaitingOnChildren` → archive/drop refused; the subtree abandon/cascade is
  the remediation.
- Drop whose run-status CAS no longer matches (state moved concurrently) →
  no removal recorded; the operation reports the conflict instead of
  clobbering.
- A lifecycle operation while the `sync` claim (ADR-141) holds the slot →
  `MaisterError("CONFLICT")`; claims are exclusive per workspace.
- Archive-ref record is written ONLY after `preserveWorktree` succeeds — a
  preserve failure leaves the workspace unarchived and actionable. The API
  returns `CONFLICT` with `reason: workspace_preservation_failed`, or
  `workspace_git_identity_invalid` when Git cannot resolve the archive author
  or committer. Identity is checked before staging. The UI explains the cause
  in EN/RU and asks the operator to configure the server user's Git identity
  before retrying. The web log retains the Git error and
  workspace/base-ref context. A failed lifecycle claim is reclaimable on retry.

## Linked artifacts

- API: [`../api/web.openapi.yaml`](../api/web.openapi.yaml)
  (`/api/runs/{runId}/stop`, `stop-archive`, `stop-drop`, `archive`, `drop`,
  `export-branch`, `handoff-metadata`, `snapshot-commit`, and `handoff-branch`;
  scratch `Stop & drop` reuses `/api/scratch-runs/{runId}/discard`).
- ERD: [`../db/runs-domain.md`](../db/runs-domain.md) and
  [`../db/erd.md`](../db/erd.md) (`workspaces.lifecycle_operation_*`).
- Related domains: [`workbench.md`](workbench.md), [`workspaces.md`](workspaces.md),
  [`direct-agent-continuation.md`](direct-agent-continuation.md) (Implemented
  for P3/P8 — Return for corrections requires a verified preserved snapshot ref
  on `workspaces.archived_branch`/`archived_commit` before superseding an
  unpublished `Review` primary agent Run and reconstructs an isolated worktree
  from those preserved bytes without mutating the predecessor worktree),
  [`scratch-runs.md`](scratch-runs.md), [`runs.md`](runs.md),
  [`git-integration.md`](git-integration.md),
  [`reconciliation-gc.md`](reconciliation-gc.md), and
  [`branch-sync.md`](branch-sync.md) (the `sync` lifecycle op + promotion double
  fence).
- Successor for the git actions (ADR-181): [`workbench-git.md`](workbench-git.md)
  — one status-independent policy, publish under a public name, update, PR
  before promotion, discard, re-attach; archive/drop stay here.
- Source: `web/lib/workbench-lifecycle/service.ts` (facade) +
  `web/lib/workbench-lifecycle/*` (`types.ts`, `db.ts`,
  `orchestrator-cascade.ts`, `context.ts`, `claims.ts`, `deps.ts`,
  `addressed-disposal.ts`, `removal.ts`, `git-ops.ts`, `stop.ts`,
  `stop-dispose.ts`, `budget-park.ts`, `policy.ts`),
  `web/components/workbench/lifecycle-actions.tsx`,
  `web/lib/worktree.ts` (facade) + `web/lib/worktree/*`.
