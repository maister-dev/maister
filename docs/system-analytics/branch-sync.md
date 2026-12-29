# Branch sync + AI conflict resolver

> Status: **Implemented** (ADR-141).

## Purpose

This domain owns the operator-driven **"sync with target"** operation for a
`Review` run whose branch has fallen behind its promotion target, the
**AI conflict resolver** that finishes a conflicted rebase/merge inside the run
worktree, the **reopen** path that pulls a `Done` run back to `Review` when its
PR conflicts, and the **resolver-backed `ai_rebase_merge`** promotion mode. The
boundary is the run-finishing path built on the shipped promotion substrate
(ADR-049/058/087) and delivery scanner (ADR-134); it does **not** cover PR-state
polling (that is [PR lifecycle tracking](../decisions.md#adr-140-pr-lifecycle-tracking),
ADR-140) beyond consuming the
conflict signal, and it explicitly excludes scratch runs, shared-tree runs
(`runs.workspace_mode='shared'`), experiment members, and orchestrator children
(`parent_run_id` set) in v1. Direct-agent task runs (`ADR-255` P7, Implemented)
preserve `promotion_hold` across every unattended delivery lane, enforce live
`projects.delivery_policy_restrictions` before publication, and keep automated
merge integration disabled.

## Domain entities

- **`run_sync_attempts`** — append-only per-attempt ledger (`node_attempts`-shaped:
  single plain-`text` `phase` column, no DB CHECK), UNIQUE `(run_id, attempt)`. Persisted;
  see [runs-domain ERD](../db/runs-domain.md).
- **`workspaces` PR + claim columns** — `pr_state`/`pr_has_conflicts`/`pr_merged_at`/
  `pr_merge_commit_sha` (ADR-140) and the shared
  `lifecycle_operation_name='sync'` claim slot (ADR-141), plus
  `promotion_state='reopened'` (app-level value, no CHECK).
- **`projects.sync_strategy_default`** (`rebase`|`merge`, default `rebase`) and
  **`projects.sync_runner_id`** (nullable `text` FK → `platform_acp_runners`, ON
  DELETE SET NULL) — the resolver runner default.
- **`run_sessions` `sync-<attempt>` row** — the fresh resolver ACP session identity
  (`runs` has no session column; dropped by ADR-114). Unique
  `(run_id, session_name)`.
- **`LifecycleOperationName='sync'`** — TS-only 6th lifecycle op, mutually exclusive
  with `archive|drop|exportBranch|snapshotCommit|handoffBranch`.

## State machine

Run status across an **agent-path** sync (mechanical sync never changes status).
`Review→Running` is cap-gated; the resolver may park in `NeedsInput` for HITL.

```mermaid
stateDiagram-v2
    [*] --> Review
    Review --> Running: markSyncFromReview (agent path, cap-gated, own locked tx after the conflict)
    Running --> NeedsInput: resolver permission_request
    NeedsInput --> Running: HITL respond (re-stamps agent_running_since)
    Running --> Review: verified + pushed / finalize + promoteNextPending
    Running --> Review: crash | verify-fail | lease-fail → abort, attempt failed
    Review --> Done: (unchanged) promoteRun
    Done --> Review: reopen (open/conflicted PR, top-level flow|agent)
```

The attempt `phase` machine (durable, written **before** each side effect):

```mermaid
stateDiagram-v2
    [*] --> starting
    starting --> rebasing
    starting --> already_in_target: candidate integration leaves the target unchanged
    rebasing --> succeeded: clean + verified + pushed (mechanical)
    rebasing --> agent_running: conflict + agent=true
    rebasing --> aborted: conflict + agent=false (restore pre-sync SHA)<br/>or ANY pre-session refusal with agent=true (cap, runner, fence, CAS)
    agent_running --> verifying: agent end_turn
    verifying --> pushing: gate passed
    verifying --> failed: gate failed → abort restore
    pushing --> succeeded
    pushing --> failed: lease rejected (local result kept)
    agent_running --> failed: crash | non-end_turn | duration cap
```

## Process flows

**Mechanical sync** (clean rebase, no agent):

```mermaid
sequenceDiagram
    actor Op as Operator
    participant Route as POST /api/runs/{runId}/sync
    participant Svc as sync-target.ts
    participant Git as worktree/git
    Op->>Route: sync {strategy, agent, push}
    Route->>Svc: eligibility + double fence
    Svc->>Git: ls-remote origin refs/heads/<branch> (capture remote_sha_before, published branch only)
    Svc->>Git: fetch + count commits only the publication has (push onto target/base only)
    alt some would be dropped and no human confirmed exactly remote_sha_before
        Svc-->>Op: 409 CONFLICT publication_diverged {remoteHead, remoteRef, remoteOnlyCommits}
    end
    Svc->>Svc: one tx {attempt#, starting row, "sync" claim}
    Svc->>Git: fetch origin (all refs — refreshes origin/<branch> too)
    Svc->>Git: ff local target from origin/<target>
    Svc->>Git: rebase run branch onto target
    Git-->>Svc: clean
    Svc->>Svc: verification gate (git diff --check, ancestor)
    Svc->>Git: push --force-with-lease=refs/heads/<branch>:<remote_sha_before>
    Svc->>Svc: reset review_entered_at, attempt succeeded, release claim
    Svc-->>Op: 200 {outcome: synced, behind, pushed}
```

**Agent resolver** (conflict path):

```mermaid
sequenceDiagram
    participant Svc as sync-target.ts
    participant State as markSyncFromReview
    participant Sup as supervisor-client
    participant Res as resolver session sync-N
    participant Gate as verification gate
    Svc->>State: Review to Running, cap-gated, in a SECOND locked tx (post-conflict)
    Svc->>Sup: createSession cwd=worktree, stamp agent_running_since
    Sup->>Res: fresh session, never resume
    Res->>Svc: permission_request to hitl_requests plus NeedsInput
    Note over Svc: HITL respond flips NeedsInput to Running, re-stamps agent_running_since
    Res-->>Svc: end_turn, tree resolved, NOT pushed
    Svc->>Gate: no rebase in progress, clean tree, no markers, ancestor
    Gate-->>Svc: pass
    Svc->>Sup: push force-with-lease, deleteSession
    Svc->>Svc: attempt succeeded, CAS Running to Review, promoteNextPending
```

**Reopen** (`Done → Review`):

```mermaid
sequenceDiagram
    actor Op as Operator
    participant Route as POST /api/runs/{runId}/reopen
    participant Svc as reopen service
    participant Git as worktree
    Op->>Route: reopen, open or conflicted PR
    Route->>Svc: eligibility, top-level flow or agent, PR open or conflicted
    opt workspace GCed
        Svc->>Git: addWorktreeForBranch, existing branch, no -b
    end
    Svc->>Svc: one tx Done to Review CAS, promotion_state=reopened, review_entered_at=now, task InFlight, run.review webhook
    Svc-->>Op: 200, card derives to OnReview, relations re-gate
```

**Resolver-backed `ai_rebase_merge`** (decision 19):

```mermaid
sequenceDiagram
    participant Prom as promoteRun(ai_rebase_merge)
    participant Core as shared rebase+verify core
    participant Res as sync-resolver
    Prom->>Core: rebase run branch onto target
    alt clean
        Core-->>Prom: finalize as rebase_merge → Done
    else conflict
        Prom->>Res: delegate under sync lifecycle claim (NOT promotion claim)
        Res-->>Prom: verified clean Review
        alt autoFinalize=false (default)
            Prom-->>Prom: stay Review, "re-promote to finish"
        else autoFinalize=true
            Prom->>Prom: best-effort promoteRun(rebase_merge) → Done (failure degrades to Review, W6 benign)
        end
    end
```

## PR body closing reference (Implemented — ADR-207)

Promotion-generated PR bodies (`pull_request` and the ai-rebase/sync paths that
open a PR) append the same `Closes <scope_key>#<n>` line as the Run Git panel
under the rule in [`workbench-git.md`](workbench-git.md#task-resolution-and-closing-references-implemented--adr-207).
Sync and rebase never rewrite an existing PR body.

## Expectations

- Mechanical sync on a clean-rebase branch MUST complete synchronously, update the
  behind indicator, clear the drift warning, push with `--force-with-lease` iff
  published, and leave `runs.status` unchanged — `Review` on the ADR-141 arm, the
  run's own parked status for an ADR-181 workbench update (whose admission is the
  workbench git policy; the ext twin keeps `status='Review'`).
- The local target MUST fast-forward from `origin/<target>` when FF-able; any
  divergence MUST refuse with `PRECONDITION` naming both SHAs.
- The attempt-number allocation, the durable `starting` row (`run_sync_attempts.phase`
  advances before each side effect), and the `"sync"` lifecycle claim MUST be exactly
  ONE `FOR UPDATE` transaction; a concurrent double-launch MUST yield exactly one
  attempt row and a `CONFLICT` for the loser.
- The agent path's `Review→Running` CAS MUST be a SECOND locked transaction, taken
  only after the rebase has conflicted, that re-checks the cap and the promotion
  fence under the same lock (see ADR-141).
- While a `"sync"` claim is active, `promote/archive/drop/exportBranch/snapshotCommit/
  handoffBranch` MUST refuse, and `promoteRun` MUST refuse while a sync claim is
  active (double fence, both directions).
- The resolver session MUST be fresh (never resume), work inside the run worktree,
  be recorded as a `run_sessions` `sync-<attempt>` row, and — even on a self-push —
  can only touch its OWN run branch, never the target; the bounded blast radius is
  documented in ADR-141.
- The verification gate MUST require: no rebase/merge in progress, clean tree,
  zero `git diff --check` conflict markers across the whole worktree, and target is
  an ancestor of the new HEAD — before any push or finalize.
- `agent=false` + conflict MUST abort cleanly, restore the pre-sync SHA (a reset,
  so it holds even when the operation's own state is gone), and return
  `outcome:'conflict'` with the conflicted paths (`conflictedFiles`) and no change.
- `--force-with-lease` MUST use the remote SHA of the branch's publication — the
  recorded `<published_remote>/<published_branch>`, else `origin/<internal>` —
  captured via `git ls-remote` BEFORE the fetch (never the post-fetch local
  tracking ref), and push the internal branch under that public name; an
  indeterminate SHA with `pr_url` set MUST refuse the push, and a lease rejection
  MUST fail the attempt (`CONFLICT`) while keeping the local rebase result (see
  ADR-141, ADR-181). Before the claim, a push onto the target or base MUST NOT
  drop commits only the publication has — commits the run branch never had
  (its reflog keeps the heads a rebase or a squash replaced), counted by patch,
  excluding the update's ref and every merge that is exactly what git makes of
  its two parents (one that resolved a conflict or carries an edit of its own
  counts) — unless a human confirmed exactly
  `remote_sha_before`
  through the web route's `expectedRemoteHead`; otherwise it is `CONFLICT`
  `publication_diverged` with nothing moved, for every caller (the ext API, the
  resolver-backed `ai_rebase_merge` and the panel alike; enforced by
  `assertPushKeepsPublication`).
- The agent path MUST hold its run-kind slot while `Running` or `NeedsInput`, MUST be
  cap-gated on `Review→Running` (refuse `CONFLICT` at cap, no queue), and MUST call
  `promoteNextPending` on finalize.
- The active-time duration cap (`SYNC_ATTEMPT_MAX_MINUTES=30`) MUST measure only
  continuous `Running` time from `agent_running_since` (re-stamped on every HITL
  resume); `NeedsInput` human-wait time MUST NOT count.
- Reopen MUST flip exactly `Done→Review` for eligible top-level `flow|agent` runs with
  an open/conflicted PR, set `promotion_state='reopened'`, exclude auto-promotion, and
  re-promotion MUST reuse the SAME provider PR.

## Edge cases

- **Non-FF local target divergence** → `PRECONDITION` (both SHAs). The attempt row
  EXISTS and settles `aborted`: the claim tx mints the `starting` row before the
  fetch, and the fast-forward is what fails.
- **Dirty worktree** → `PRECONDITION` with a snapshot-commit hint — and no attempt
  row, since the dirty check runs BEFORE the claim.
- **Ineligible run** (scratch / shared / experiment member / orchestrator child /
  wrong status/kind) → `PRECONDITION`.
- **Claim lost** (promotion claiming/done, lifecycle busy, cap reached) → `CONFLICT`.
- **Supervisor down / spawn fails** → `EXECUTOR_UNAVAILABLE`; conflicted state aborted
  first; every catch after `createSession` MUST `deleteSession`.
- **Agent turn crash / non-`end_turn` stop** → `CRASH`/attempt `failed`; abort restore.
- **Verification failure** (markers, incomplete rebase, non-ancestor) → attempt
  `failed`; deterministic abort.
- **Push lease rejected** (branch moved remotely) → `CONFLICT`; local result kept.
- **Publication has commits the push would drop** (a reviewer's fixup, a
  suggestion committed on the PR, a conflict resolved in an "Update branch"
  merge) → `CONFLICT` `publication_diverged` before the
  claim, nothing moved; the operator updates onto the publication or confirms
  that head in the git panel. The resolver's finalize and the recovery sweep
  push on the lease the admission checked. A retry after a lease rejection
  keeps the run's own commits its kept rebase replaced — the run branch's
  reflog records them; once it no longer does (expired, or
  `core.logAllRefUpdates` off), a clean rebase's copies still match by patch
  and anything else is refused, never guessed.
- **W1–W7 crash windows** → recovered by reconcile/sweep per the predicate table in
  ADR-141; a sync row never enters the flow reattach/redispatch arms, and is
  classified before the `worktree-gone → Crashed` arm.
- **Duration runaway** (30 min continuous `Running`) → W5 sweep kills session, aborts,
  `failed`, returns to `Review`.

## Conflict observed by a PR wait (Implemented)

A PR conflict can recover automatically when a completing Flow declares a
bounded rework edge for `conflict` and the pinned and live policies both allow
it. The wait must resolve from a current provider observation for the exact
publication. The Flow journals the wait, publication, released assignment,
deadline and selected graph target with the closing attempt, then parks in
Review with its slot released. The scheduler claims one existing ADR-141 sync
attempt on that host. The resolver has its existing active-time cap. Its local
merge preserves the prior publication history and leaves the remote push to
the Flow's publish node.

Successful settlement of that exact sync attempt queues the recorded graph
target through normal admission. It runs on the same host under a new epoch,
republishes, and requires fresh CI and review evidence. Superseded, failed,
held or expired handoffs stay in operator Review with a reason on the run
ledger. A human can still stop or abandon the run with existing operations.
Ordinary sync returns and operator-overridden conflict outcomes do not grant
this continuation.

See [the governing contract](waits.md).

## Linked artifacts

- ADRs: [ADR-140](../decisions.md#adr-140-pr-lifecycle-tracking),
  [ADR-141](../decisions.md#adr-141-branch-sync-with-ai-conflict-resolver-and-reopen).
- API: [`web.openapi.yaml`](../api/web.openapi.yaml) (`/api/runs/{runId}/sync`,
  `/reopen`), [`operations.openapi.yaml`](../api/external/operations.openapi.yaml)
  (ext sync/reopen + run DTO fields),
  [`outbound-webhooks.asyncapi.yaml`](../api/async/outbound-webhooks.asyncapi.yaml)
  (`run.pr_merged`/`run.pr_closed`/`run.pr_conflicts`).
- ERDs: [runs-domain](../db/runs-domain.md), [scheduler-domain](../db/scheduler-domain.md).
- Related: [workspaces](workspaces.md), [git-integration](git-integration.md),
  [scheduler](scheduler.md), [workbench-lifecycle](workbench-lifecycle.md),
  [tasks](tasks.md), [external-operations](external-operations.md),
  [error taxonomy](../error-taxonomy.md).
- Generalisation (ADR-181): [`workbench-git.md`](workbench-git.md) —
  `sync` admitted from every parked status with `onto: target | base | published`;
  the AI resolver stays `Review`-only.
- Source: `web/lib/runs/sync-target.ts`, `web/lib/runs/pr-adapter.ts`,
  `web/lib/runs/state-transitions.ts`, `web/lib/reconcile.ts`,
  `web/lib/scheduler/handlers/pr-state-scan.ts`, `web/lib/worktree.ts`.
```
