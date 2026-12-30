# Workspaces domain

The [Stage D extension](execution-host-placement.md) defines the outbound execution-host contract.

## Purpose

A **workspace** is the git worktree where a run executes. Every run
gets a fresh worktree under `.maister/<slug>/runs/<runId>/`, isolated
from other concurrent runs on the same project. Workspace lifecycle
covers creation, active workspace visibility, promotion, archival, and
reconciliation on host or process restart.

Operational agent semantics are **Implemented** in the [operational lifecycle](operational-agent-lifecycle.md),
[result contract](operational-agent-results.md) and [definition contract](operational-agents.md).
They preserve this domain's existing code-delivery behavior.

## Domain entities

- **Workspace row** — `workspaces` table. One row per run.
- **Worktree path** — absolute filesystem path, globally UNIQUE.
- **Branch** — derived by the launcher. Task runs use the project branch
  prefix plus a task/run slug. Scratch runs may use a validated
  operator-provided branch/workspace name.
- **Base branch** — branch selected at launch; the run branch is created from
  this branch's launch-time commit. Validated against `listBranches` before use.
- **Base commit** — the resolved launch-time commit of the base branch
  (`resolveBaseCommit`), recorded as `workspaces.base_commit` and passed as the
  `startPoint` to `git worktree add`. The run branch forks from this exact commit.
- **Target branch** — branch selected for promotion. Defaults to the base
  branch but can differ for engineer-controlled workflows. For **flow** runs
  branch targeting (ADR-058) relaxes the scratch hard-lock that pinned the
  target to the base (`assertPromotionTargetAllowed`). Must exist (validated on
  launch and promote).
- **Promotion mode** — `local_merge | pull_request` (`workspaces.promotion_mode`).
  Resolved at launch from the override chain (launch override > project
  `promotion.mode` > default `local_merge`); a per-run snapshot, not live-synced.
- **Delivery policy** (Implemented, ADR-087) — typed run snapshot resolving
  project default -> launch override -> promote-time override. It supersedes
  `promotion_mode` for new Flow runs while preserving legacy compatibility:
  `local_merge` maps to `strategy=merge`, `pull_request` maps to
  `strategy=pull_request`. Scratch runs keep their target-locked promotion
  (ADR-058) — since ADR-181 in all three modes, targeted at
  `scratch_runs.target_branch ?? base_branch`.
- **Durable promotion claim (Implemented)** — the serialization point for
  idempotent promotion, held on the workspace row (1:1 with the run):
  - `promotion_state` — `none | claiming | done | failed | reopened`. CAS'd to `claiming`
    in a short tx **committed BEFORE any side-effect**; the single concurrency
    gate (not a held row lock).
  - `promotion_attempt_id` — a fresh opaque token (e.g. `crypto.randomUUID()`)
    minted on each claim. The finalize transaction is keyed on it, so a slow or
    crashed attempt whose token was re-minted by a stale reclaim cannot
    double-finalize.
  - `promotion_claimed_at` — claim timestamp; a `claiming` row older than
    `MAISTER_PROMOTION_CLAIM_TIMEOUT_SECONDS` (default 300) is reclaimable.
  - `promotion_owner_user_id` — actor who claimed the promotion.
  - `pr_url` / `pr_number` — recorded on a successful `pull_request` promotion
    (**Implemented**); `pr_url` is also the
    idempotency key that turns a re-promote into a PR update rather than a
    duplicate.
  - `promoted_at` — set in the finalize tx alongside `runs.status = Done`.
- **Parent repo** — `projects.repo_path`. The worktree shares `.git`
  with the parent.
- **Active workspace group** — Implemented. The left rail groups active Flow
  and scratch workspaces by project. Each group shows project name, active
  count, latest activity, and a project-scoped scratch `+` action.
- **Active workspace row** — Implemented. A visible run/workspace row with
  branch or scratch name, run kind, executor profile, launched-by user, status
  label, status dot, relative time, and run/scratch detail link.
- **Read-only range git ops (Implemented)** — `logRange`
  (`git log <base>..<branch>`), `diffRange` (`git diff <base>..<branch>`), and
  `resolveBaseRef` (`git merge-base <mainBranch> <branch>`) in
  `web/lib/worktree.ts`, used by the manual-takeover return to capture the
  human's commits + diff against the existing worktree. No merge, push, or
  checkout-switch. See [`manual-takeover.md`](manual-takeover.md).
- **PR lifecycle state (Implemented, ADR-140)** — five workspace columns track the
  provider state of a MAIster-created PR (`workspaces.pr_url`), polled by the
  `pr_state_scan` scheduler job (provider CLI/REST only — no git mutation, zero
  agent tokens): `pr_state` (`open | merged | closed`, NULL = never checked),
  `pr_has_conflicts` (NULL = unknown), `pr_merged_at`, `pr_merge_commit_sha`
  (the **provider** merge commit — provenance only, NEVER `runs.merge_commit_sha`,
  which stays owned by the ADR-134 delivery scan). `pr_state` is written ONLY from
  a SUCCESSFUL read — a failed one (including a 404, which may be a permission
  denial rather than a deleted PR) leaves it untouched. Each state edge emits a
  webhook and the merged edge also writes a `run_pr_merged` task-activity entry;
  the conflict flag raises the reopen affordance. Scan cadence, edge guards, and
  provider reads live in [`branch-sync.md`](branch-sync.md) (R7).
- **Reopen (Implemented, ADR-141)** — a `Done` top-level (`parent_run_id IS NULL`)
  `flow | agent` run whose PR is still open or conflicted can be flipped
  `Done → Review`, which sets `workspaces.promotion_state = 'reopened'` (an
  app-level value, no PG CHECK), clears `scheduled_removal_at`, and re-stamps
  `runs.review_entered_at`. `reopened` is reclaimable by `promoteRun` but is
  EXCLUDED from auto-promotion; a GC'd worktree is re-attached to the existing
  run branch (no `-b`). Reopen flow detail lives in
  [`branch-sync.md`](branch-sync.md) (R7).
- **Sync lifecycle claim (Implemented, ADR-141)** — "sync with target" is a 6th
  `workspaces.lifecycle_operation_name` value `sync` (app-level, no PG CHECK)
  claiming the existing `lifecycle_operation_*` slot, so it is mutually exclusive
  with `archive | drop | exportBranch | snapshotCommit | handoffBranch` for free.
  Because promotion and lifecycle claims do not otherwise cross-guard, an explicit
  **double fence** is added: the sync claim tx refuses when
  `promotion_state ∈ {claiming, done}` (unless `reopened`), and `promoteRun`'s
  claim tx refuses when an active `lifecycle_operation_name = 'sync'` claim exists.
  The sync pipeline, attempt ledger (`run_sync_attempts`), and AI conflict
  resolver session are specified in [`branch-sync.md`](branch-sync.md) (R7 — not
  restated here).

## Lifecycle state machine

```mermaid
stateDiagram-v2
    [*] --> Created: git worktree add
    Created --> Active: run promoted to Running
    Active --> Merged: promotion succeeds<br/>run status=Done
    Active --> Stale: run terminal<br/>(Failed | Crashed | Abandoned)
    Stale --> Removed: GC cron after 7d<br/>git worktree remove
    Merged --> Removed: GC cron after 7d
    Active --> ConflictReview: local promotion conflict<br/>run stays Review
    ConflictReview --> Active: operator resolves<br/>and retries promotion
    ConflictReview --> Stale: operator abandons
    Removed --> [*]
```

### Graceful GC lifecycle (Implemented)

[ADR-035](../decisions.md#adr-035) refines the terminal tail of the
lifecycle above into a **preserve-then-prune** countdown. On the `Abandoned`/
`Done` transition the run stamps `workspaces.scheduled_removal_at = ended_at +
MAISTER_GC_AGE_DAYS` (default 14); the worktree then sits in a TTL countdown,
is **archived** (preserved) by the GC sweep, and only then **pruned**. Full GC
domain detail — both delivery surfaces, the cron route, and the preserve
flowchart — lives in [`reconciliation-gc.md`](reconciliation-gc.md). The GC
state is **derived** from `scheduled_removal_at`, `archived_at`, and
`removed_at` (no `gc_state` enum column).

```mermaid
stateDiagram-v2
    [*] --> Countdown: run terminal (Abandoned/Done)<br/>scheduled_removal_at stamped (migration 0015)
    Countdown --> Countdown: now < effective deadline<br/>TTL ramp green to amber to red
    Countdown --> Archived: GC sweep preserve<br/>archived_branch + archived_at set
    Archived --> Pruned: removeOwnedWorktree<br/>removed_at set
    Countdown --> Pruned: clean + merged<br/>nothing to preserve
    Pruned --> [*]
    Pruned --> [*]: reopen (Done only, ADR-141)<br/>re-attach worktree, clear scheduled_removal_at/archived_at/removed_at
```

## Process flows

**Partially implemented for direct Darwin developer sessions under [ADR-253](../decisions/adr-253.md) (`ISO-06` implemented; concurrency/alias and Linux workspace qualification remain `Planned` under `EDGE-ISO-18`).** A protected workspace stays with its [physical owner](execution-isolation.md#lost-reply-checkpoint-and-re-entry) through checkpoint, cancellation and reconciliation. Verify the exact checkout generation, all descendant scopes and the existing disposal conditions before reusing a path. A successful Git operation proves only its own effect.

### Create a worktree (Implemented)

```mermaid
sequenceDiagram
    participant W as Web tier
    participant FS as Filesystem
    participant DB as Postgres

    W->>DB: read project (repo_path, branch_prefix, default_branch)
    W->>W: baseBranch = launch.baseBranch ?? default_branch
    W->>W: targetBranch = launch.targetBranch ?? baseBranch
    W->>W: branchName = launch branch name<br/>(task-derived or scratch-provided)
    W->>W: worktreePath = .maister/{slug}/runs/{runId}/
    W->>FS: git -C {repo_path} rev-parse {baseBranch}
    W->>FS: git -C {repo_path} worktree add {worktreePath} -b {branchName} {baseBranch}
    alt git error
        FS-->>W: non-zero exit
        W-->>W: throw MaisterError(PRECONDITION)
    end
    W->>DB: INSERT workspaces { run_id, project_id, branch, base_branch, base_commit, target_branch, worktree_path, parent_repo_path }
```

### Result-only completion (Implemented — ADR-165)

Not every `Done` is a promotion. A **flow** run that declares `result.export`,
published a `valid` public result and changed nothing finishes `Running → Done`
without ever entering `Review` ([`runs.md`](runs.md), [`run-results.md`](run-results.md)).
From this domain's point of view it is a **terminal with no git side effect**:

| Concern | Promote on Review | Result-only completion |
| --- | --- | --- |
| `workspaces.promotion_state` | `claiming → done` | stays `'none'` |
| `promotion_attempt_id` | minted | never minted |
| git / PR side effect | `git merge --no-ff` or a PR | **none** |
| `runs.promoted_head_sha` / `merge_commit_sha` | set | stay NULL |
| `runs.diff_stat` | the promoted delta | `{files:0, additions:0, deletions:0}` |
| webhook | `run.promoted` then `run.done` | `run.done` only |
| `workspaces.scheduled_removal_at` | `now + MAISTER_GC_AGE_DAYS` | `now + MAISTER_GC_AGE_DAYS` — identical |
| `workspaces.promotion_hold` | re-checked under the claim | **never consulted** — nothing is promoted |

The GC shape is therefore the ordinary one: `scheduled_removal_at` is stamped on
the terminal transition and the preserve-then-prune countdown above runs
unchanged. The clean-workspace precondition (`base_commit..branch` empty AND the
working tree clean; a NULL `base_commit` is not clean) is a READ taken before the
terminal transaction — safe because no session is live at the terminal branch,
and the run row's own CAS is what makes the flip single-winner.

### Promote on Review — shared service over both run kinds (Implemented)

Promotion is the product action after `Review`.
[ADR-058](../decisions.md#adr-058-branch-targeting-at-launch-shared-promotion-service-promote-time-readiness-re-gate-m18m15-carve)
introduces a **shared `promoteRun` service** that drives **both** scratch and
flow run kinds for `local_merge`; the `pull_request` mode
([ADR-049](../decisions.md#adr-049-pr-promotion-via-a-hybrid-provider-pradapter-credential-model-b-reverses-the-gh-is-never-invoked-invariant))
is **Implemented**. Both modes terminate at the existing
`Done` (no new `runs.status`). Since ADR-181 a PR can also be opened BEFORE any
promotion and a PR-backed run parked in `Crashed | Failed | Abandoned` finalized
through the same PR finalize (`POST /api/runs/{runId}/pr` and `/pr/finalize`,
[`workbench-git.md`](workbench-git.md)). The service is retry-safe through a **durable
promotion claim**: a fresh `promotion_attempt_id` is minted and
`promotion_state` is CAS'd to `claiming` in a short transaction **committed
BEFORE any git/PR side-effect**, then the side-effect runs with **no lock
held**, then a finalize transaction **keyed on the attempt token** flips `Done`.
The claim — not a held row lock — is the single serialization point
(§ *Concurrent promote & stale-claim reclaim* below).

#### `local_merge` promotion (Implemented)

```mermaid
sequenceDiagram
    actor U as Operator
    participant W as promoteRun (web tier)
    participant DB as Postgres
    participant FS as git (host)

    U->>W: POST /api/runs/[id]/promote (mode=local_merge, reviewedTargetCommit)
    Note over W,DB: Claim tx (short, commits BEFORE side-effect)
    W->>DB: Read run, SELECT workspace FOR UPDATE
    W->>W: assert initial status=Review, authorize project
    W->>DB: assert no active workbench claim and promotion claim is reclaimable
    W->>DB: re-read nonshared status=Review, assert readiness ready/overridden
    W->>FS: assert reviewedTargetCommit == live target HEAD (unless allowTargetDrift)
    alt guard fails
        W->>DB: ROLLBACK
        W-->>U: 409 PRECONDITION or CONFLICT (run stays Review, no claim)
    else claim ok
        W->>DB: mint promotion_attempt_id, CAS promotion_state=claiming, COMMIT
    end
    Note over W,FS: Side-effect (NO lock held)
    W->>FS: git switch target then git merge --no-ff run branch
    alt merge clean
        FS-->>W: exit 0
        Note over W,DB: Finalize tx, keyed on attempt token
        W->>DB: SELECT FOR UPDATE, assert promotion_state=claiming AND attempt_id matches
        alt token superseded
            W-->>U: 409 CONFLICT (superseded by newer attempt, writes nothing)
        else token matches
            W->>DB: CAS Done, promoted_at, scheduledRemovalAt, record commit_set artifact
            W-->>U: 200 Done
        end
    else conflict
        FS-->>W: non-zero exit
        W->>FS: git merge --abort
        W->>DB: CAS promotion_state=failed (token-matched), createMergeConflictAssignment
        W-->>U: 409 CONFLICT (run stays Review, conflict assignment created)
    end
```

#### `pull_request` promotion (Implemented)

```mermaid
sequenceDiagram
    actor U as Operator
    participant W as promoteRun (web tier)
    participant DB as Postgres
    participant FS as git (host)
    participant PA as PrAdapter

    U->>W: POST /api/runs/[id]/promote (mode=pull_request, reviewedTargetCommit)
    Note over W,DB: Claim tx (mints attempt token, commits BEFORE side-effect)
    W->>DB: SELECT workspace FOR UPDATE, assert initial Review/authorization/no-active-claim
    W->>DB: re-check nonshared status, readiness and target drift
    W->>DB: mint promotion_attempt_id, CAS promotion_state=claiming, COMMIT
    opt a PR is recorded (ADR-181)
        W->>PA: getPrState(pr_number)
        alt merged on the provider, at the worktree HEAD
            W->>DB: finalize as it stands (no squash, push or second PR)
            W-->>U: 200 Done
        else merged without the worktree HEAD
            W->>DB: promotion_state=failed (token-matched)
            W-->>U: 409 PRECONDITION merged_pr_behind
        end
    end
    Note over W,PA: Side-effect (NO lock held)
    W->>PA: preflight by provider (CLI on PATH or token set, remote configured)
    alt provider generic or preflight fails
        W->>DB: finalize CAS promotion_state=failed (token-matched)
        W-->>U: 409 PRECONDITION (run stays Review)
    end
    W->>FS: pushBranch run branch (host credentials)
    W->>PA: createOrUpdatePr (idempotent by stored pr_url or provider query)
    alt push rejected or PR-API 5xx (transient)
        PA-->>W: failure
        W-->>U: 503 EXECUTOR_UNAVAILABLE (run stays Review, no pr_url, leave claiming)
    else ok
        PA-->>W: { url, number }
        Note over W,DB: Finalize tx, keyed on attempt token
        W->>DB: SELECT FOR UPDATE, assert promotion_state=claiming AND attempt_id matches
        W->>DB: CAS Done, promoted_at, pr_url, pr_number, record commit_set artifact (pr_url in payload)
        W-->>U: 200 Done (pullRequestUrl, prNumber)
    end
```

#### Promotion outcomes (Implemented; both `local_merge` and `pull_request` rows)

| Outcome | HTTP | Run / claim effect |
|---------|------|--------------------|
| Success (`local_merge` clean / PR created-or-updated) | 200 | `runs.status = Done`, `promotion_state = done`, `promoted_at` set; PR mode adds `pr_url`/`pr_number` |
| Readiness not ready/stale | 409 `PRECONDITION` | no claim; run stays `Review` (retry after gate passes/overridden) |
| Target advanced since review (drift, no override) | 409 `PRECONDITION` | no claim; run stays `Review` (re-review, then `allowTargetDrift`) |
| Target branch invalid/missing | 409 `PRECONDITION` | run stays `Review` |
| `local_merge` conflict | 409 `CONFLICT` | `promotion_state = failed`; run stays `Review` + conflict assignment (no auto-resolve) |
| PR preflight fail (CLI/token/remote missing, `generic` provider) | 409 `PRECONDITION` | `promotion_state = failed`; run stays `Review` |
| Concurrent promote (a fresh active `claiming` already present) | 409 `CONFLICT` | unchanged; wait for the in-flight promotion |
| Push rejected / PR-API 5xx (transient) | **503 `EXECUTOR_UNAVAILABLE`** | leaves `claiming`; run stays `Review`, **no `pr_url`**; idempotently retryable |
| Recorded PR already merged on the provider, at the worktree `HEAD` (ADR-181) | 200 | finalized as it stands: `Done`, no squash, push or second PR |
| Recorded PR merged without the worktree's `HEAD` (ADR-181) | 409 `PRECONDITION` `merged_pr_behind` | `promotion_state = failed`; run stays `Review` |
| Provider unreadable while the scan saw the PR merged (ADR-181) | **503 `EXECUTOR_UNAVAILABLE`** | leaves `claiming`; nothing pushed |
| Finalize superseded by a same-user stale reclaim | 409 `CONFLICT` | superseded attempt writes NOTHING; the reclaiming attempt owns finalize |
| Already `Done` / non-`Review` (retry after success) | 409 | terminal — no re-attempt |

No new `MaisterError` code is added — the closed union
([ADR-008](../decisions.md#adr-008-typed-error-taxonomy-maistererror)) already
covers `PRECONDITION`, `CONFLICT`, and `EXECUTOR_UNAVAILABLE`.

#### Delivery-policy promotion (Implemented, ADR-087)

New Flow runs snapshot a `DeliveryPolicy`:

```ts
type DeliveryPolicy = {
  strategy:
    | "merge"
    | "rebase_merge"
    | "pull_request"
    | "ai_rebase_merge"
    | "publish_branch";
  push: "never" | "on_success";
  trigger: "manual" | "auto_on_ready";
  targetBranch?: string;
};
```

Promotion still uses the durable claim and per-attempt token. Policy changes
only choose the side-effect path and the default UI selection:

| Strategy | Side effect | Claim/finalize model |
| --- | --- | --- |
| `merge` | `git merge --no-ff` from run branch into target branch | Existing `local_merge` claim, readiness re-gate, target-drift token, conflict assignment, finalize CAS. |
| `pull_request` | Push run branch and create/update provider PR/MR | Existing PR claim and idempotent PR lookup/update. |
| `rebase_merge` | Rebase run branch onto target, then merge | Same claim and finalize token; on conflict abort/restore and surface command/path/status. |
| `ai_rebase_merge` | Rebase run branch onto target, resolver-backed (ADR-141, Implemented) | Clean rebase → finalize to `Done` exactly like `rebase_merge`. Conflict → delegate to the branch-sync AI resolver under the **sync** lifecycle claim (NOT the promotion claim, so no promotion crash window); with `autoFinalize=false` (default) the run returns to `Review` for a manual clean re-promote (two-step), with `autoFinalize=true` a best-effort chained `promoteRun(rebase_merge)` finalizes to `Done` (failure degrades to the clean-`Review` two-step, benign W6). See [branch-sync.md](branch-sync.md). |
| `publish_branch` | Push the run branch under its public name; the target branch is untouched (Implemented, migration `0228`) | Task launch or an eligible agent attachment can select this strategy. The claim pins the destination in `workspaces.branch_delivery`. Fresh corrections create a new ref. An existing-branch update requires explicit manual confirmation of `reviewedSource`, `reviewedTargetCommit` and the expected public head under [ADR-257](../decisions/adr-257.md). A rejected push leaves the Run in Review. |

`push=on_success` means push the successfully delivered target or run branch only
after the local side-effect succeeds. Push rejection is a degradation/refusal
state surfaced with the failing command and path context; it never silently
marks the run `Done` unless the Phase A contract for that exact strategy says
local success is final.

`trigger=auto_on_ready` fires only from `Review` after the readiness gate is
ready/overridden. If readiness is stale/not-ready or any command fails, the run
stays `Review`, the policy degrades to manual for that run, and the UI shows the
typed reason. The run-detail banner can cancel auto-delivery by CAS-ing the run
snapshot from `auto_on_ready` to `manual`; project defaults are untouched.

#### Concurrent promote & stale-claim reclaim (Implemented)

The durable claim + per-attempt token guarantees **exactly one side-effect** per
promotion even under concurrency and crash. Two mechanisms compose: the
attempt-token CAS prevents a **double finalize**; the stored `pr_url` (+ a
provider query) prevents a **double side-effect** for PR mode
(**Implemented**). A `local_merge` re-merge of an already-merged
source is a no-op (`Already up to date`).

For workspace-backed promotion, a contender that observed `Review` checks the
locked workspace's ownership before reading a potentially changed target or
re-reading the run's status. An active claim, or a winner that completed while
the contender waited, yields `CONFLICT`; the winner's own merge is not reported
as independent target drift. A new request that initially observes a terminal
run remains `PRECONDITION`. Authorization precedes the ownership refusal. A
claimable nonshared run still re-reads status under the workspace lock before
minting a claim, preserving the concurrent-rework fence. Readiness and genuine
target drift retain their existing refusals for claimable requests.

```mermaid
flowchart TD
    Start([promote attempt]) --> Claim{promotion_state?}
    Claim -- claiming, fresh --> Reject[409 CONFLICT: promotion already in progress]
    Claim -- none or failed --> Mint[mint fresh promotion_attempt_id, CAS to claiming, COMMIT]
    Claim -- claiming, older than CLAIM_TIMEOUT --> Reclaim[re-mint promotion_attempt_id, overwrite stale token, COMMIT]
    Mint --> Side[run side-effect, no lock held]
    Reclaim --> Side
    Side --> Final{finalize: attempt_id still matches?}
    Final -- yes --> Done[CAS Done, promoted_at, pr_url, write artifact]
    Final -- no, re-minted by a reclaim --> Superseded[409 CONFLICT: write nothing, reclaiming attempt owns finalize]
```

Two crash windows live **between the claim commit and the finalize commit**,
recovered by the timeout reclaim + idempotent side-effect (no held lock, no
background sweeper):

- **`local_merge`** — the target may already carry the `--no-ff` merge commit
  while the run is still `Review`, `promotion_state = claiming`. Once the claim
  ages past `MAISTER_PROMOTION_CLAIM_TIMEOUT_SECONDS`, a re-promote reclaims it;
  the re-merge is a no-op and the attempt finalizes `Done`.
- **`pull_request`** (**Implemented**) — the PR may
  be pushed/created while `pr_url` is not yet stored, `promotion_state =
  claiming`. The reclaiming re-promote's `createOrUpdatePr` detects the existing
  PR for `(run branch → target)` via the provider (`gh pr list --head` / `glab
  mr list` / Gitea `GET …/pulls`) and **updates instead of duplicating**, then
  finalizes. `pr_url`/`promoted_at` are AFTER-side writes, so a crash never
  strands a half-recorded PR.

A stale reclaim **re-mints** `promotion_attempt_id` and overwrites the prior
token, so even if the crashed/slow original attempt later resumes, its finalize
CAS no longer matches and is refused `409 CONFLICT` — a second `Done` or `pr_url`
is impossible.

### Reconciliation on startup (Designed)

Compares three sources of truth:

```mermaid
flowchart TD
    Start([web or supervisor boot]) --> Q1[runs table<br/>SELECT * WHERE status IN<br/>Running, NeedsInput]
    Start --> Q2[git worktree list per project]
    Start --> Q3[supervisor GET /sessions]
    Q1 --> Compare[compare three sets]
    Q2 --> Compare
    Q3 --> Compare
    Compare --> Each{for each Running row}
    Each --> Live{supervisor has<br/>live session?}
    Live -- yes --> OK[no action]
    Live -- no --> Cp{acp_session_id<br/>present?}
    Cp -- yes --> Recover[status=Crashed,<br/>surface Recover or Discard]
    Cp -- no --> Crash[status=Crashed,<br/>only Discard offered]
    Each --> NeedsInputIdle{NeedsInputIdle row<br/>with valid checkpoint?}
    NeedsInputIdle -- yes --> Keep[no action]
    NeedsInputIdle -- no --> Crash
```

> [ADR-033](../decisions.md#adr-033) makes this reconcile **allow-list
> `Running`-only** and adds a grace guard plus a retry-safety split (read-only
> `check`/`judge` gate nodes re-dispatch; `cli` nodes crash). The
> "runs vs `git worktree list`" branch becomes the `worktree-gone → Crashed`
> classification. The full classifier and the GC lifecycle live in
> [`reconciliation-gc.md`](reconciliation-gc.md).

### Project-grouped active workspaces (Implemented)

```mermaid
sequenceDiagram
    participant L as Left rail
    participant W as Web tier
    participant DB as Postgres

    L->>W: render app layout
    W->>DB: select visible active runs with workspaces
    DB-->>W: Flow and scratch rows joined to project, executor, creator
    W->>W: map status from runs.status and scratch_runs.dialog_status
    W->>W: group by project and compute active counts
    W-->>L: RailWorkspaceGroup[]
    L-->>L: render project header, count, plus action, rows
```

Active workspace rows use `runs.status` for Flow rows and combine
`runs.status` with `scratch_runs.dialog_status` for scratch rows. Scratch
`WaitingForUser` is displayed as its own label even though the shared
`runs.status` remains `Running`.

### Garbage collection

A scheduler-owned system sweep GCs only `Done`/`Abandoned` worktrees after the
configured 14-day default; `Review`, `Crashed`, `Failed`, and all live/HITL
states remain until an explicit lifecycle action.

```mermaid
flowchart LR
    Cron[GET /api/cron/gc] --> Select[SELECT workspaces<br/>WHERE run.status IN Done, Abandoned<br/>AND run.ended_at < now - 7d<br/>AND removed_at IS NULL]
    Select --> Remove[git worktree remove --force]
    Remove --> Update[UPDATE workspaces SET removed_at=now]
    Update --> Done([next row])
```

### Preserve-then-prune GC (Implemented)

[ADR-035](../decisions.md#adr-035) replaces the single-step removal above
with a graceful, destructive-safe sweep delivered by the claimed
`system_sweep.default` scheduler job. The token-guarded cron route only makes
that job due; it does not run a second cleanup implementation. The candidate select uses the
**effective deadline** so pre-0015 terminal runs (null `scheduled_removal_at`)
are still collected. Every removal is gated on preserve success; GC archives a
branch, it NEVER merges to main/target.

```mermaid
flowchart TD
    Sweep([sweeper tick or POST /api/cron/gc]) --> Select[SELECT workspaces<br/>WHERE removed_at IS NULL<br/>AND run.status IN Abandoned, Done<br/>AND COALESCE scheduled_removal_at,<br/>ended_at + MAISTER_GC_AGE_DAYS <= now]
    Select --> Porcelain[statusPorcelain --untracked-files=all]
    Porcelain --> Dirty{dirty?}
    Dirty -- yes --> Snap[git add -A && git commit --no-verify<br/>maister: GC snapshot of runId]
    Dirty -- no --> Div{logRange base..branch non-empty?}
    Snap --> Arch[git branch -f maister/archive/runId HEAD<br/>set archived_branch + archived_at]
    Div -- yes --> Arch
    Div -- no --> Nothing[nothing to preserve]
    Arch --> Ok{preserve ok?}
    Nothing --> Ok
    Ok -- yes --> Remove[removeOwnedWorktree force<br/>set removed_at]
    Ok -- no --> Skip[skip row, log WARN,<br/>retry next tick]
    Remove --> Done([next row])
```

### Worktree TTL color ramp (Implemented)

Read models surface a derived `ttlState` for `Abandoned`/`Done` workspaces so
the portfolio rail, board, and run-detail can render a countdown to GC removal.
The effective deadline mirrors the GC sweep exactly:
`effectiveRemovalAt = scheduled_removal_at ?? (ended_at + MAISTER_GC_AGE_DAYS)`.

```mermaid
flowchart LR
    Now([render time now]) --> Eff[effectiveRemovalAt =<br/>scheduled_removal_at ?? ended_at + MAISTER_GC_AGE_DAYS]
    Eff --> Due{now >= effectiveRemovalAt?}
    Due -- yes --> Red[due: red]
    Due -- no --> Warn{now >= effectiveRemovalAt - MAISTER_GC_WARNING_DAYS?}
    Warn -- yes --> Amber[warning: amber]
    Warn -- no --> Green[active: green]
    Eff --> Arch{archived_at set?}
    Arch -- yes --> ArchInd[archived indication]
    Eff --> Pruned{removed_at set?}
    Pruned -- yes --> PrunedInd[pruned indication]
```

## Host-owned workspaces Stage C (Implemented)

The [Stage D placement contract](execution-host-placement.md) extends new workspace preparation to enrolled supervisors with a verified source binding. Existing shared or resumed work retains its original workspace host. The provisionally reserved Run ID becomes the assignment owner when the Run is inserted.

[ADR-219](../decisions/adr-219.md) separates the project source, host-local
materialization, logical Run workspace and physical incarnation. Web first
commits owner and frozen input under an assignment. The host canonicalizes
the physical root, checks the source and exact commit, and accepts at most one
writer for the root. Its successful receipt supplies an opaque handle.

After workspace preparation, one manager worker publishes the frozen input
capture under a PostgreSQL lease on that capture. Renew the lease and verify
current Run and grant authority before each object and before reserving
materialization. Another worker can resume after expiry using the original
object identities and digests. A busy upload leaves the bound Run waiting.

| Mode | Physical ownership and compatibility |
|---|---|
| Own Git worktree | Private project/host cache and a fresh writable Run branch at the pinned commit. A moved ref is irrelevant to that Run. An unavailable commit prevents checkout. |
| Shared child | The root retains the host and physical ownership. The child uses that handle via the existing writer exclusion. An explicit conflicting host selection refuses before effects. |
| Read-only checkout/context | Each mount pins its authorized project and commit, with read-only permissions enforced by the host. No independent writer is admitted on that handle. |
| Plain directory/scratch | Reuse the applicable host-managed workspace mode. An operator-provided directory is eligible only through a host-approved local provisioning record. |
| Workspace-less | Preserve empty-directory execution and current scratch, company and librarian semantics. When a directory is needed for execution the selected host creates it. |
| Pre-cutover path | Preserve historical associations. Adopt the workspace under the original known host after identity and canonical path checks. Conflicting or absent ownership produces a repair finding. |

The logical reservation advances from preparing to ready only after Web
applies the matching receipt. A lost response or failed apply leaves the
original owner in reconciliation. Completion retains the owner through
Review and later operations. Delete only after fenced disposition.
Compare a physical writer by host and canonical root, including aliases.
Different hosts may use the same path string. Validate both cases with
independent real stores in C-02, C-06 and C-13.

The addressed status operation checks the retained generation on the owner.
For Git it verifies the worktree identity and current HEAD around a bounded
status read. The result exposes the observed commit, branch versus detached
state and clean versus dirty state without exposing the private path.
The Run Git panel reads those fields through the existing project-authorized
Git state endpoint. A host-owned workspace has no manager Git path to inspect.

The host produces review patches from the prepared handle and a reachable
base and head. A working tree patch uses a temporary index to include
non-ignored untracked files. The supervisor ages the copied index so Git
checks file contents when cached size and modification time still match.
The host seals at most 64 KiB through the
runtime object plane. The Run diff route verifies the catalogue, checks
current `readRepoFiles` before capture and before response, and renders the
same bounded bytes. Review-source and checkpoint scopes require their own
owner evidence.

### Read-only run evidence (Implemented)

An addressed bounded text preview uses the selected allocation and current generation. Review keeps its full source witness. [R1 contract](external-operations.md).


## Expectations

- Exactly one worktree per run, rooted at
  `.maister/<slug>/runs/<runId>/`; no cross-project bleed.
- Standalone agent package materialization is session-owned even when the cwd is
  shared: per-run ownership and a cwd index prevent one terminal run from
  deleting another run's adapter files. The `runs.agent_workspace` snapshot,
  not a mutable agent definition, selects terminal cleanup behavior.
- `workspaces.worktree_path` is globally UNIQUE across all projects;
  enforced at the DB layer.
- Branch names are validated before reaching `git worktree add ... -b`; task
  runs are generated from server state and scratch runs may use a validated
  launch-time name.
- Launch can select `base_branch` and optional `target_branch`.
  `target_branch` defaults to `base_branch`; `base_branch` defaults to
  `project.default_branch`.
- Worktree creation records `base_branch`, `base_commit`,
  `branch`, `target_branch`, and promotion mode in the run ledger. Runs are not
  hard-coded to start from or promote to `main`.
- Worktree creation runs preconditions (clean parent, branch free,
  path free) BEFORE the `git worktree add` call; failure throws
  `PRECONDITION` with no filesystem side effect.
- Worktree shares `.git` with the parent repo at
  `projects.repo_path`; the parent is the single source of truth.
- Local promotion merge policy is `git merge --no-ff` ONLY; conflict always
  invokes `git merge --abort`, leaves the run in `Review`, and creates a
  manual-resolution assignment.
- **(Implemented)** A **flow** run MUST be promotable from `Review` through
  the shared `promoteRun` service; `local_merge` finalizes at the existing `Done`
  (no new `runs.status`) and the scratch path stays behavior-identical
  (regression-pinned). `pull_request` also finalizes at `Done`.
- **(Implemented)** Promotion MUST be idempotent: a fresh `promotion_attempt_id`
  is minted and `promotion_state` is CAS'd to `claiming` and **committed BEFORE**
  any git/PR side-effect; the finalize tx is keyed on that token so a superseded
  attempt writes NOTHING. `pr_url` is the PR dedup key (re-promote
  updates, never duplicates).
- **(Implemented)** Two concurrent promotes of the same run MUST yield exactly
  ONE side-effect — one `Done`, one `409 CONFLICT`; a `claiming` claim older than
  `MAISTER_PROMOTION_CLAIM_TIMEOUT_SECONDS` is reclaimable and re-minting the
  token blocks a crashed/slow original from double-finalizing.
- **(Implemented)** Promotion MUST refuse `PRECONDITION` (no claim, run stays
  `Review`) when readiness is not ready/stale (`assertEvidenceReady(runId,
  "review")`, overridden gates satisfy it) or when the target advanced since
  review (`reviewedTargetCommit` ≠ live target HEAD) unless `allowTargetDrift`.
- **(Implemented)** Pull-request promotion is provider-dispatched through the
  hybrid `PrAdapter` (github→`gh`, gitlab→`glab`, gitea+gitverse→Gitea REST API,
  generic→`PRECONDITION`); PR creation MUST be idempotent (existing PR updated, not
  duplicated). The provider boundary (`gh`/`glab` exec + Gitea-API `fetch`) is
  MOCKED in CI and exercised live in manual verification (see
  [`git-integration.md`](git-integration.md)).
- Full Flow reconciliation across Next.js boot, supervisor boot, git worktrees,
  and live sessions is designed. Scratch recovery is implemented through the
  explicit recover route for crashed scratch sessions.
- GC removes worktrees of runs in `Done | Abandoned | Failed` (`Failed` since
  ADR-181) older than 7 d, preserving each first;
  GC failures log and continue without setting `removed_at`.
- **(Implemented)** GC MUST select terminal candidates by
  `COALESCE(workspaces.scheduled_removal_at, runs.ended_at + MAISTER_GC_AGE_DAYS) <= now()`
  (default age 14 d) and MUST preserve before pruning: dirty tracked + untracked
  state is snapshot-committed onto `maister/archive/<runId>`, and
  `removeOwnedWorktree` runs ONLY when preserve succeeds. See
  [`reconciliation-gc.md`](reconciliation-gc.md).
- **(Implemented)** GC MUST NOT merge into main/target; preservation is the
  archive branch (+ optional push when `MAISTER_GC_ARCHIVE_PUSH=true`, default
  `false`) only.
- **(Implemented)** Operator archive/drop/export/snapshot/handoff actions
  — and, since ADR-181, the run git panel's publish, discard, update, PR and
  re-attach — use the same workspace row and preserve/remove helpers but are
  explicit UI actions, not background GC; an operator archive/drop pushes its
  archive ref only when `MAISTER_GC_ARCHIVE_PUSH=true`. Their allow-list,
  durable operation claim, and trust boundary live in
  [`workbench-lifecycle.md`](workbench-lifecycle.md) and
  [`workbench-git.md`](workbench-git.md).
- Workspace lifecycle ends at `Removed`; rows are NEVER hard-deleted —
  `removed_at` is set instead.
- Active workspace rail groups MUST include both `flow` and `scratch` runs
  visible to the current user and MUST keep task board queries filtered to
  `runs.run_kind = 'flow'`.
- Active workspace status labels MUST distinguish `Running`,
  `WaitingForUser`, `NeedsInput`, `NeedsInputIdle`, `HumanWorking`, `Review`,
  `Crashed` and (ADR-181, a parked workbench) `Failed`; `WaitingForUser` is scratch-specific and maps from
  `scratch_runs.dialog_status` while `runs.status = 'Running'`.
- Each project group MUST expose a scratch launch `+` action with that project
  preselected and MUST show launched-by display when `runs.created_by_user_id`
  or legacy scratch creator metadata is available.
- **(Implemented)** The manual-takeover return reads the EXISTING worktree
  through read-only range ops (`logRange`/`diffRange`/`resolveBaseRef`) ONLY; it
  creates NO new branch/target/PR and performs no push, merge, or
  checkout-switch (the worktree is already on the run branch). A failed git op
  raises `CONFLICT`. See [`manual-takeover.md`](manual-takeover.md).
- **(Implemented, ADR-141)** A `sync` lifecycle claim and a `promoteRun` promotion
  claim MUST be mutually exclusive on the same workspace: the sync claim refuses
  `CONFLICT` when `promotion_state ∈ {claiming, done}` unless it is `reopened`,
  and `promoteRun` refuses when an active `lifecycle_operation_name = 'sync'`
  claim exists — the double fence is enforced and tested in both directions.

## Edge cases

- **`PRECONDITION`** — dirty parent repo (uncommitted changes), branch
  already exists, worktree path already exists.
- **Worktree path collision across projects** — globally UNIQUE
  enforcement at the DB layer.
- **Parent repo deleted** — reconciliation flags every active run on
  the project as `Crashed`; project transitions to a degraded state
  (Phase 2 will define).
- **`CONFLICT`** — `git merge --no-ff` exited non-zero. Run stays
  `Review`, worktree stays Active, parent repo is restored via
  `git merge --abort`. **(Implemented)** a stale-claim reclaim that finalizes
  after a same-user re-mint also surfaces `CONFLICT` ("superseded by a newer
  attempt") and writes nothing.
- **`git worktree remove` fails** (locked worktree, missing dir) — GC
  logs and continues; row stays without `removed_at`. Operator can
  force-cleanup manually.
- **(Implemented) Concurrent promotions of the same run** — serialized by the
  durable `promotion_state` claim keyed on `promotion_attempt_id` (committed
  before the side-effect); exactly one finalizes `Done`, the other gets `409
  CONFLICT`. Supersedes the prior single-writer assumption.
- **(Implemented) Target advanced since review (drift)** — `reviewedTargetCommit`
  ≠ live target HEAD → `PRECONDITION`. **(Implemented)** the panel re-renders against
  the new HEAD and offers "Promote anyway" (`allowTargetDrift`).
- **(Implemented) Crash between claim and finalize** — a durable
  `promotion_state='claiming'` row; reclaimable past
  `MAISTER_PROMOTION_CLAIM_TIMEOUT_SECONDS`, the idempotent side-effect makes the
  re-promote a no-op (local merge) — or a PR update (provider query) for
  `pull_request` — then it finalizes `Done`.
- **(Implemented) Legacy pre-ADR-058 workspace (null branch metadata)** — promote
  derives fallbacks (`target_branch ?? project.default_branch`, diff base via
  `resolveBaseRef`) or refuses `PRECONDITION` ("relaunch to promote"); never a
  silent null into git.
- **(Implemented) Concurrent lifecycle action** — archive/drop/export/
  snapshot/handoff are serialized by `workspaces.lifecycle_operation_*`. A
  losing claim returns `409 CONFLICT`; a transient push failure leaves the
  operation retryable rather than marking promotion done.

## Implemented: delivery-root evidence and worktree provenance (ADR-134)

**Status: Implemented.** A workspace remains the mutable worktree lifecycle row;
final delivery evidence belongs to `runs` because a shared workspace can serve
several runs. An own workspace's promoted run is its delivery root. In shared
mode exactly one root run owns the tree-level SHA/stat and its run kind bucket;
sibling rows stay null rather than receiving a fabricated line split. The same
root owns a shared-tree PR's body and provisional source head; all tree children
settle together, but only that root can receive scanner-finalized evidence.

Every common worktree-creation path (flow, scratch, and worktree agent)
atomically write managed run metadata, enable Git worktree configuration, and
install the worktree-local trailer hook/template. Shared-worktree reuse keeps
root metadata; entering a graph node may update only the optional Node pointer.
GC can remove a worktree without removing persisted final evidence. Installation
failure compensates the new branch/worktree before it returns a typed error.

### ADR-148 provenance v2 and reconciliation (Implemented)

Every new writable Flow, scratch, own-agent, and shared allocator worktree
write an atomically replaced `.maister-managed/provenance` v2 document with
`version`, `runId`, `projectId`, canonical `parentRepoPath`, branch, workspace
kind, and `createdAt`. It is correlation evidence for reconciliation, not
standalone deletion authority. The reader remains explicitly compatible with
v1 for reporting/exact recovery only; v1 never gains autonomous deletion
authority. Before a v2 candidate can be rescued or removed, the reconciler
independently proves its root containment, canonical Git registration, database
absence, no live session, grace expiry, and final lease fence.

## Auto-promotion lanes (ADR-126, Implemented)

### Purpose

Auto-promotion lanes remove the human click on `promoteRun` for **project-scoped,
path/content-bounded diff classes** while changing nothing else about promotion.
A system sweep (`auto_promote` scheduler job) evaluates every `Review` flow run
each tick and, when the run's whole diff falls inside exactly one enabled lane
(`docs | tests | deps | config`) and readiness is green, promotes it through the
**same** `promoteRun` choke point used by humans. Everything outside an enabled
lane behaves exactly as today. The boundary of this section is the lane
config, the eligibility predicate, the sweep, and the promotion attribution
delta; it does NOT touch readiness, gate, delivery-policy, or `promoteRun`
merge/PR semantics (those live above and in [`readiness.md`](readiness.md) /
[`execution-policy.md`](execution-policy.md)). Everything here is **Designed**.

### Domain entities

- **Auto-promotion config** — `projects.auto_promotion` jsonb (validated by
  `autoPromotionConfigSchema`). NULL ⇒ shipped defaults with the master toggle
  OFF; malformed ⇒ treated as disabled (fail-closed). See ERD
  [`../db/runs-domain.md`](../db/runs-domain.md).
- **Lane** — one of `docs | tests | deps | config` with `enabled`, optional
  `mode`, `delayMinutes` (default 10), `requireExternalCheckId`, and
  `excludeGlobs`. Fixed built-in path-glob sets per class; `BUILT_IN_LANES` ships
  all four enabled.
- **Hard deny-list** — `HARD_DENY_GLOBS`, a non-configurable security boundary
  (`.github/workflows/**`, `.env*`, `maister.yaml`, `CLAUDE.md`/`AGENTS.md`/
  `GEMINI.md`, `.claude/**`/`.codex/**`/`.agents/**`/`.ai-factory/**`), evaluated
  before lane matching against both `path` and rename `oldPath`.
- **Promotion hold** — `runs.promotion_hold` jsonb
  (`{source:'user'|'system'|'launch', reason?, createdAt}`); NULL ⇒ no hold.
  Never cleared by state transitions (survives rework).
- **Review anchor** — `runs.review_entered_at` timestamptz, stamped at every flow
  Review-flip, read by PK, consumed by no domain-event consumer; the grace-window
  origin. NULL ⇒ fail-closed.
- **Promotion lane marker** — `workspaces.promotion_lane` text, written by
  `promoteRun` finalize when the input carries auto-promotion attribution; the
  queryable "auto" glyph datum.
- **Evaluation verdict** — `AutoPromotionEvaluation`, the discriminated result of
  the ONE shared `evaluateAutoPromotion` function (the sweep decision AND the
  run-detail panel DTO): `eligible | held | ineligible | disabled |
  not_applicable`.

### Verdict state machine

The classifier that both the sweep and the run-detail panel call. A `Review`
flow run is evaluated each tick and lands in exactly one verdict family; every
non-`eligible` verdict is fail-to-manual (the human Promote button is
unaffected). `Promoted` is terminal for the sweep — the candidate predicate
excludes `Done` runs.

```mermaid
stateDiagram-v2
    [*] --> Evaluating: auto_promote tick reads a Review flow run
    Evaluating --> Disabled: MAISTER_AUTO_PROMOTION off<br/>OR project master enabled false
    Evaluating --> NotApplicable: status/run_kind/no_task<br/>OR parent_run_id set<br/>OR workspace_mode shared<br/>OR already auto_on_ready
    Evaluating --> Held: runs.promotion_hold not null
    Evaluating --> Ineligible: deny_list / no_lane / ambiguous_lane / empty_diff<br/>deps_content / checks_not_strict / pending_hitl<br/>readiness_not_green / external_check_* / no_review_anchor<br/>grace_pending / config_invalid
    Evaluating --> Eligible: all predicate terms hold
    Eligible --> Promoted: promoteRun autoOnReady success
    Eligible --> Held: promoteRun CONFLICT or terminal PRECONDITION or CONFIG<br/>CAS runs.promotion_hold source system + one comment
    Eligible --> Ineligible: promoteRun EXECUTOR_UNAVAILABLE or transient<br/>skip, retry next tick
    Ineligible --> Evaluating: state changes, re-evaluated next tick
    NotApplicable --> Evaluating: re-evaluated next tick
    Held --> Evaluating: hold released, re-evaluated next tick
    Promoted --> [*]
```

### Process flow — the sweep

The `auto_promote` handler mirrors `auto_launch_triaged`: a cheap SQL prefilter,
a FULL re-evaluation per candidate at claim time, then a single call into
`promoteRun` with system attribution. Cross-caller race safety is `promoteRun`'s
existing claim token; the sweep's own singleton lease (budget 1) prevents
overlapping ticks during a long merge.

```mermaid
flowchart TD
    Tick([auto_promote singleton tick]) --> Env{MAISTER_AUTO_PROMOTION off?}
    Env -- yes --> Skip[skip tick]
    Env -- no --> Pre[SQL prefilter: status Review AND run_kind flow<br/>AND task_id not null AND parent_run_id null<br/>AND workspace_mode not shared AND promotion_hold null<br/>AND projects.auto_promotion not null, LIMIT 20]
    Pre --> Loop{next candidate}
    Loop -- none --> End([done])
    Loop -- candidate --> Eval[evaluateAutoPromotion: deny-list, one-lane-all-files,<br/>deps content check, strict checks, no HITL,<br/>readiness green, external check, grace elapsed]
    Eval --> V{verdict eligible?}
    V -- no --> Loop
    V -- yes --> Promote[promoteRun autoOnReady true,<br/>attribution source auto_promotion + laneClass,<br/>system ctx]
    Promote --> Ok{outcome?}
    Ok -- success --> Comment[tx: workspaces.promotion_lane set in finalize;<br/>addTaskComment system: lane, file count, readiness ok, run link]
    Ok -- "CONFLICT / terminal PRECONDITION / CONFIG" --> Hold[one tx: CAS promotion_hold source system<br/>WHERE promotion_hold null RETURNING;<br/>if row, addTaskComment system reason same tx]
    Ok -- "EXECUTOR_UNAVAILABLE / transient" --> Loop
    Comment --> Loop
    Hold --> Loop
```

### Expectations

- Auto-promotion MUST call the SAME `promoteRun` with the same
  `assertEvidenceReady("review")` re-gate and blocking-gate checks; there is no
  second promotion path and no evidence/readiness rule is relaxed (the
  `autoOnReady: true` waiver is the pre-existing system-promotion semantics).
  (INV-1)
- `HARD_DENY_GLOBS` MUST be evaluated before lanes, MUST NOT be configurable, and
  a deny-listed file — including a rename target OR source (`oldPath`) — MUST
  defeat EVERY lane, with the offending files named on the panel. (INV-2)
- The predicate MUST be fail-closed: unknown/zero/ambiguous lane, malformed
  config, missing `runs.review_entered_at` anchor, non-strict checks
  (`checksFromSnapshot(execution_policy) !== 'strict'`), pending HITL, or a
  stale/failed/missing blocking gate ⇒ not eligible, silently, and always
  fail-to-manual (the human Promote is unaffected). (INV-3)
- A blocking `human_review` gate MUST NEVER be satisfied by this feature. (INV-4)
- Exactly one promotion MUST win under concurrency (sweep vs human vs ext): the
  loser gets `MaisterError("CONFLICT")`; there is exactly one terminal
  transition, guaranteed by `promoteRun`'s existing `promotion_attempt_id` claim
  token. (INV-5)
- Conflict give-up MUST equal today's manual conflict semantics PLUS
  `runs.promotion_hold={source:'system'}` PLUS exactly ONE system comment,
  CAS-guarded on `promotion_hold IS NULL`; a held run MUST NEVER be retried until
  explicitly released. (INV-6)
- The `deps` lane MUST admit ONLY registry-version-specifier value changes on
  both-sided dependency-block keys; non-version specifiers
  (`file:`/`link:`/`portal:`/`git`/`github:`/`ssh:`/`http(s)`/`workspace:`/
  `npm:`-alias/path), additions/removals/out-of-block changes/parse failures, AND
  lockfile-only diffs (no manifest change) MUST disqualify without throwing; a
  lockfile riding a validated manifest passes a best-effort non-registry-resolution
  scan (full per-format consequence-proof is a Phase-2 residual, R4). (INV-7)
- Scratch, orchestrator-child (`parent_run_id IS NOT NULL`), shared-workspace
  (`workspace_mode='shared'`), and — once its substrate lands — non-concluded-
  experiment-member runs MUST NEVER be candidates, by design. (INV-8)
- Grace timing MUST derive from `runs.review_entered_at` (stamped at each
  Review-flip, consumed by no domain-event consumer); rework re-entry re-stamps
  and restarts the window; NULL ⇒ not eligible. (INV-9)
- The sweep and the run-detail panel MUST render from ONE `evaluateAutoPromotion`
  function — byte-identical verdicts for identical state. (INV-10)
- `MAISTER_AUTO_PROMOTION=off` AND the project master toggle MUST each stop NEW
  promotions within one tick while in-flight `promoteRun` calls complete; the
  master default is OFF; a never-configured project gets the four shipped lanes +
  10-minute grace the moment the master flips ON. (INV-11)
- Every auto-promotion MUST be attributable from the task thread alone (one
  system comment: lane, file count, readiness ✓, run link) AND from data
  (`workspaces.promotion_lane` non-null, system actor on the existing
  `run.done` webhook/domain events); all new strings ship EN+RU and this feature
  adds exactly one migration and no new `MaisterError` code. (INV-12, INV-13)

### Edge cases

- **`empty_diff` (E1)** — a zero-file diff ⇒ ineligible, skipped; no promotion,
  no error. Fail-to-manual.
- **`CONFLICT` / target branch deleted (E2)** — the promote aborts, the run stays
  `Review`, the give-up hold+comment names the missing target branch. Maps to
  `MaisterError("CONFLICT")`.
- **`external_check_missing` (E3)** — a lane's `requireExternalCheckId` is not
  declared in the compiled FlowGraph gate set at all ⇒ ineligible with the misconfig
  surfaced on the panel (distinct from `external_check_not_passed`, where the id is
  declared but its `gate_results` latest status is not passed/overridden). Fail-to-manual.
- **Lane disabled between ticks (E4)** — the full re-evaluation at claim time
  re-reads config, so a lane an operator disabled mid-grace skips on the next
  tick; no promotion fires under a since-disabled lane.
- **Manual promote during grace (E5)** — a human promotes while the run is in its
  grace window; the candidate is gone (status no longer `Review`) on the next
  tick, so there is no double comment or double promotion. Serialized by the
  `promoteRun` claim; loser (if any) gets `MaisterError("CONFLICT")`.
- **Hold across rework (E6)** — `runs.promotion_hold` is never cleared by state
  transitions, so a `{source:'launch'}` or `{source:'user'}` hold survives a
  rework loop and the run stays out of the sweep until explicitly released.
- **Promotion-mode change mid-grace (E7)** — the current lane config is read at
  claim time, so a lane `mode` changed during the grace window takes effect on
  the promoting tick (no stale snapshot).
- **Singleton lease vs long merge (E8)** — the `auto_promote` job is a budget-1
  systemManaged singleton; its `claimDueJobs` CAS prevents a second tick from
  overlapping an in-flight long merge.
- **Deny via rename (E9)** — a rename INTO `.claude/` (or any deny path) from an
  allowed path is caught because the deny-list checks both `path` and rename
  `oldPath`; the whole diff is disqualified. Fail-to-manual.
- **i18n verbatim files (E10)** — `files`/`detail` in a verdict are rendered
  untranslated (verbatim paths); only the `reasonCode` labels are translated
  (EN+RU).
- **Terminal `PRECONDITION` give-up** — stale/not-green readiness at promote time
  after an eligible evaluation is treated as terminal give-up (needs human eyes):
  hold + one comment, mapping to `MaisterError("PRECONDITION")`. A transient
  `MaisterError("EXECUTOR_UNAVAILABLE")` instead skips with no hold and retries.

### Retention and publication generations (Implemented)

Open waits and resolved Pending continuations pin the workspace through readmission. Shared publication receipts advance projected branch and PR fields with an expected generation CAS. Older provider results cannot mutate a replacement PR.

See [the governing contract](waits.md).

## Linked artifacts

- Execution-host contract (ADR-166, Implemented): [`execution-hosts.md`](execution-hosts.md) — the worktree path is adopted once per host handle into an opaque host-scoped `executionWorkspaceId` (the host refuses a wiped or released handle and the client re-adopts once) (validated against `MAISTER_WORKSPACE_ROOTS`, which MUST mirror a moved `MAISTER_WORKTREES_ROOT`); GC worktree removal issues a driverless `workspace.release`.
- ADR: [ADR-126 Auto-promotion lanes](../decisions.md#adr-126-auto-promotion-lanes)
  (Proposed). Full requirements, predicate terms 1–17, invariants INV-1…13, edge
  cases E1…E10, and the test matrix live in the SDD plan
  `.ai-factory/plans/auto-promotion-lanes.md`.
- Boundary docs (no duplication, R7):
  [`execution-policy.md`](execution-policy.md) (the C1 `auto_on_ready` autopilot
  that OR-combines with lanes — such runs are `not_applicable`),
  [`readiness.md`](readiness.md) (the readiness gate lanes read, never relax),
  [`scheduler.md`](scheduler.md) (the `auto_promote` job kind).
- Source (all Implemented): `web/lib/auto-promotion/config.ts` (schemas +
  `BUILT_IN_LANES` + `resolveAutoPromotionConfig` + `autoPromotionEnabledFromEnv`),
  `web/lib/auto-promotion/classify.ts` (deny-list + lane classifier),
  `web/lib/auto-promotion/deps-check.ts` (manifest + lockfile content check),
  `web/lib/auto-promotion/evaluate.ts` (the ONE shared `evaluateAutoPromotion`),
  `web/lib/scheduler/handlers/auto-promote.ts` (the sweep), plus the
  attribution delta in `web/lib/runs/promote.ts` (facade) +
  `web/lib/runs/promote/*`.
- DB: migration `0089_auto_promotion_lanes` (four columns —
  `projects.auto_promotion`, `runs.promotion_hold`, `runs.review_entered_at`,
  `workspaces.promotion_lane`) — [`../db/runs-domain.md`](../db/runs-domain.md).
- API: `PATCH /api/projects/{slug}/settings` (`autoPromotion`),
  `PUT|DELETE /api/runs/{runId}/promotion-hold`,
  `GET /api/runs/{runId}/auto-promotion`, and the `auto_promote` `jobKind` on
  `GET|POST /api/cron/tick` — [`../api/web.openapi.yaml`](../api/web.openapi.yaml).
- Config: [`../configuration.md`](../configuration.md) (`MAISTER_AUTO_PROMOTION`).
- Error taxonomy: [`../error-taxonomy.md`](../error-taxonomy.md) (`CONFLICT` /
  `PRECONDITION` — the sweep reuses these; no new code).

## Read-only sibling-repo context mounts (ADR-157, Implemented)

### Purpose

A **context mount** is an ephemeral, detached, read-only checkout of *another*
project's repo, materialized inside the consuming run's own run dir so an
`ai_coding` / `judge` / `orchestrator` session (or a platform-agent run) can
**read** a sibling repo while working in its own worktree. It is not a second
workspace: no branch, no `workspaces` row, no promotion path, no cross-repo
delivery. `project = repo` is unchanged — a mount only widens what one session
can *read*. The declaration surface, engine floor, and launch refusals live in
[`flow-settings.md`](flow-settings.md) and
[`agents.md`](agents.md) (R7); this section owns the **mount lifecycle**:
path, creation, launch snapshot, enforcement layers, and release. Everything
here is **Implemented**.

### Domain entities

- **Context-repo declaration** — `settings.context_repos` on an `ai_coding` /
  `judge` / `orchestrator` node, or `agent_project_links.context_repos` on a
  platform-agent attachment. Each entry is `{project: <slug>, ref?: <ref>}`,
  at most 8. A declaration is an *intent*; it is never what the terminal path
  reads.
- **Mount root** — `<runDir>/context/<siblingSlug>/`, where `runDir =
  .maister/<consuming-slug>/runs/<runId>/`. This is **outside**
  `worktreesRoot()` and **inside** the existing prompt-confinement allow-set
  (`worktreePath ∪ runDir ∪ repoPath`, assembled per session in the supervisor),
  so **no supervisor confinement change is required** and the workspace
  reconciler never sees the path — see
  [`reconciliation-gc.md`](reconciliation-gc.md) for why that placement is
  load-bearing rather than incidental.
- **Mount snapshot** — `runs.context_mounts jsonb`, written at spawn as
  `[{projectId, slug, repoPath, mountPath, committish, ref?}]`. The launch-time
  decision the terminal path and crash recovery read. A manifest or an
  attachment can drift after launch; the snapshot cannot. This shape is
  **DB-internal and never goes on the wire**: `contextMountsToWire` projects it
  to the supervisor's `{slug, path, ref, commit}` contract at the `createSession`
  boundary — the single place the request body is built, so the projection cannot
  be forgotten by a future caller. `ref` is the branch name the launch resolved
  (falling back to `committish` for legacy rows without it) and `commit` is the
  resolved sha; the two are reported separately, so they must not be collapsed.
  The 8-mount bound is enforced by **two independent constants** across the
  package boundary — web `CONTEXT_REPOS_MAX` (read by `config.schema.ts`) and the
  supervisor's own `.max(8)`, which does not import it — so the two are reconciled
  ONLY by the wire-contract guard below. A genuinely shared constant would be
  structurally better but needs the supervisor to import from web or from a third
  shared module; that packaging decision is open, and until it lands the guard is
  load-bearing rather than belt-and-braces.
- **Sibling repo** — the donor project's `projects.repo_path`. It owns the git
  metadata for every mount taken from it (`.git/worktrees/<name>`), which is why
  release is a two-sided operation.

### Mount lifecycle

```mermaid
stateDiagram-v2
    [*] --> Declared: settings.context_repos on the node<br/>or agent_project_links.context_repos
    Declared --> Refused: unknown or archived slug,<br/>unresolvable ref, missing readRepoFiles
    Declared --> Resolved: slug to active project,<br/>ref to committish, read grant checked
    Resolved --> Mounted: removeWorktree force, then addDetachedWorktree<br/>at runDir/context/siblingSlug
    Mounted --> Snapshotted: runs.context_mounts written in the<br/>same transaction as the run insert
    Snapshotted --> InUse: POST /sessions carries contextMounts<br/>write-class calls into a mount are denied
    InUse --> Released: terminal choke reads the SNAPSHOT:<br/>dirty-check, removeWorktree per sibling,<br/>git worktree prune
    Mounted --> Orphaned: crash before the snapshot commits
    Snapshotted --> Orphaned: crash before the terminal choke runs
    Orphaned --> Released: GC backstop reaps by path shape alone
    Released --> [*]
    Refused --> [*]
```

### Creation

Mounts are created with the **existing, already-parameterized**
`addDetachedWorktree({projectRepoPath: sibling.repoPath, worktreePath,
committish})` — a detached checkout with **no branch**, pointed at the sibling's
repo rather than the consuming project's. Nothing in that helper changes.

Creation is **remove-first**: `removeWorktree(force)` on the mount path, then
`addDetachedWorktree`. A crashed prior spawn of the *same* run leaves a mount
path occupied, and `git worktree add` refuses an existing path with
`PRECONDITION`; remove-first makes the respawn recoverable instead of
permanently wedged. This mirrors the ADR-090 ephemeral `-ro` checkout path.

### Release

Release reads `runs.context_mounts`, **never** the manifest or the attachment.
For each snapshot entry it calls `removeWorktree` against **that sibling's**
`repoPath`, then runs `git worktree prune` on every touched sibling repo. Both
halves are required: without the sibling-side removal the sibling repo
accumulates stale `.git/worktrees/<name>` registrations that no sweep in the
consuming project will ever notice.

**Release is status-gated, which is what makes it callable unconditionally.**
`releaseRunContextMounts` returns `skippedLive: true` when `runs.status` is still
in `CONTEXT_MOUNT_LIVE_RUN_STATUSES` — the same allow-list the GC backstop uses.
Each call site therefore invokes it unconditionally right after its own terminal
write, and a run that is not actually terminal no-ops: a `pull_request` promotion
that leaves the run in `Review`, and an `ai_rebase_merge` deferred to the AI
resolver, both release nothing. Reading "terminal release" without this gate
would wrongly imply that promotion always releases.

**Coverage is four chokes, not universal.** Release is wired at
`runGraph`'s `Failed`/`Crashed` arms, `finalizeAgentRun`'s post-commit block,
`markAbandoned`, and `promoteRun`. It is deliberately **not** wired at the
long-tail terminalizers (the keep-alive sweeper's TTL abandon, orchestrator
cascade, HITL and agent-question services, scratch discard) — there is no single
choke there, and those runs' mounts are reclaimed by the GC backstop within one
`system_sweep` tick. That is the same deferral the run's own worktree already
relies on, not a gap.

**The snapshot is never cleared.** `runs.context_mounts` stays as launch
provenance after release, so a second release call is a no-op by design. This is
why the dirty-check carries an explicit `gone` verdict alongside `clean`: without
it, an already-removed mount path would make `git status` throw, be classified
`indeterminate`, and produce a spurious L3 violation plus a spurious agent
quarantine.

### Read-only enforcement — three layers, honestly labeled

ADR-041's trust boundary is **untouched** by this feature; these layers add no
new trust axis and change no capability class.

| Layer | Mechanism | What it covers |
| ----- | --------- | -------------- |
| **L1** | the existing `readOnlySession` flag on the supervisor session request | `none` / `repo_read` **agent** runs **only**. A writable-worktree session — every flow `ai_coding` / `judge` / `orchestrator` run, and every `agent_workspace: worktree` agent run — **cannot** use it: a session-wide read-only would break the run's own work. L1 therefore covers none of the flow-node mount cases. |
| **L2** | a supervisor-side path guard denying every write-class tool call whose resolved path is under any declared mount root, evaluated in the same permission handler as the guardrail-hook `pathGuard` and comparing both the lexical and realpath-normalized forms so a symlinked ancestor cannot hide a path | every session that carries mounts, writable or not. **Unconditional whenever mounts exist** — deliberately NOT opt-in via `settings.hooks`, because the read-only contract is the mount's whole point, and an opt-in guard would make the contract a flow-author's choice. Bounded by adapter path reporting — see the `unverifiable` caveat below. |
| **L3** | a terminal dirty-check per mount (`git status --porcelain`) → WARN + quarantine evidence in the one-transaction shape the ADR-090 dirty-watchdog already uses | detection after the fact. The mount is discarded regardless — it is detached with no branch, so nothing legitimate is lost. |

**L2's position in the permission handler is load-bearing.** The guard runs
**after** the guardrail interceptor (ADR-108) — so a denied write still feeds the
`repetition` / `no_progress` liveness breakers instead of looping forever — and
**before** `capability_guard` and the B1 auto-approve arm. The B1 ordering is the
critical half: a session launched with `permissions=auto_approve` (every
`unattended` run) auto-selects the allow option inline, so an L2 guard placed
after B1 would be silently voided on exactly the runs that most need it. A
refactor that moves this call is a read-only-contract regression even though
nothing about the guard itself changed.

**"Unconditional" has one honest bound: adapter path reporting.** The guard
matches on `toolCall.locations`. When an adapter reports no location,
`resolveContextMountDecision` returns `unverifiable` and the call **proceeds** —
deliberately not a deny, since denying every unlocated write would break writes
to the session's own worktree on the kind-only adapters (gemini / opencode /
mimo / agy). The supervisor WARNs once per session and L3 is the backstop for that
window. So L2 is unconditional in *intent* and in *arming*, but its per-call
coverage is exactly "write-class tool calls the adapter localizes" — not "all
filesystem writes by the agent process".

**Why L3 matters even though mounts are ephemeral.** `git worktree add --detach`
writes a `.git` **file** into the mount that points into the **sibling's**
`.git/worktrees/<name>`. An escaped write is therefore not confined to throwaway
checkout content — it can reach the sibling repo's own metadata. L3 is the
evidence that a bypass happened at all; without it a mount that was written to
and then removed leaves no trace.

### Ordering and the residual crash window

Git side-effects run **before** the durable status write, and the snapshot is
written in the **same transaction as the run insert**. That ordering leaves
exactly one residual window: a crash **between mount creation and the snapshot
commit** leaves an orphan directory that no row references. It is reaped by the
GC backstop on **path shape alone** (`.maister/*/runs/*/context/*` with a
terminal or absent owning run), which is why the backstop cannot be replaced by
a snapshot-driven cleanup — see [`reconciliation-gc.md`](reconciliation-gc.md).
The reverse ordering (snapshot first) would trade this window for a worse one: a
recorded mount that was never created, which the terminal path would then try to
remove from a sibling repo that never registered it.

### Expectations

- A context mount MUST be created at `<runDir>/context/<siblingSlug>/` via
  `addDetachedWorktree` against the **sibling's** `projects.repo_path` —
  detached, no branch — and MUST NEVER be placed under `worktreesRoot()`.
  (Implemented — ADR-157)
- `runs.context_mounts` MUST be written in the same transaction as the run
  insert and MUST be the ONLY input to terminal release and crash recovery;
  neither path may re-derive mounts from the manifest or the attachment.
  (Implemented — ADR-157)
- Terminal release MUST call `removeWorktree` against EACH sibling's
  `projects.repo_path` and then `git worktree prune` on every touched sibling
  repo, so no sibling accumulates a stale worktree registration.
  (Implemented — ADR-157)
- Release MUST no-op (`skippedLive`) while `runs.status` is in
  `CONTEXT_MOUNT_LIVE_RUN_STATUSES`, so a `pull_request` promotion that leaves
  the run in `Review` NEVER releases its mounts. (Implemented — ADR-157)
- A session carrying context mounts MUST have every **localized** write-class
  tool call whose resolved path is under a declared mount root denied at the
  supervisor permission handler, armed unconditionally and independent of
  `settings.hooks`; a call the adapter does not localize resolves
  `unverifiable`, proceeds, and MUST WARN once per session.
  (Implemented — ADR-157)
- The L2 guard MUST run after the guardrail interceptor and BEFORE the B1
  auto-approve arm, so a `permissions=auto_approve` session can NEVER bypass it.
  (Implemented — ADR-157)
- A mount whose `git status --porcelain` is non-empty at the terminal choke MUST
  raise a WARN with quarantine evidence and MUST still be removed.
  (Implemented — ADR-157)

### Edge cases

- **Mount path occupied by a crashed prior spawn of the same run** — creation is
  remove-first (`removeWorktree(force)` then `addDetachedWorktree`), so the
  respawn succeeds instead of raising `MaisterError("PRECONDITION")` on
  "worktree path already exists".
- **Crash between mount creation and snapshot commit** — an orphan directory
  with no row referencing it; reaped by the GC backstop on path shape. The only
  residual window in this lifecycle.
- **`removeWorktree` fails at the terminal choke** (locked sibling worktree,
  missing dir) — the terminal transition is NOT blocked; the mount stays on disk
  and the GC backstop retries it under its own bounded-retry policy.
- **Sibling project archived or its repo removed while a run holds a mount** —
  release still targets the snapshotted `repoPath`; a failing `git worktree
  prune` degrades to a WARN and the backstop retries, since a mount is never
  authority for the sibling repo's state.
- **A write reaches the mount despite L2** — L3's dirty-check raises the WARN +
  quarantine evidence; removal proceeds. Detection, not prevention — L2 is the
  prevention layer and its coverage claim is exactly "write-class tool calls at
  the ACP seam", not "all filesystem writes by the agent process".

### Linked artifacts

- ADR:
  [ADR-157](../decisions.md#adr-157-read-only-sibling-repo-context-mounts)
  (Implemented).
- Declaration surfaces (R7 — not restated here):
  [`flow-settings.md`](flow-settings.md) (`settings.context_repos`, the
  `CONTEXT_REPOS_ENGINE_MIN` floor, launch refusals),
  [`agents.md`](agents.md) (`agent_project_links.context_repos`, the workspace
  axis and the ADR-090 read-only layers this reuses).
- GC + reconciler boundary: [`reconciliation-gc.md`](reconciliation-gc.md)
  (the backstop sweep, and why mounts are out of the workspace reconciler's
  scan scope by path).
- Enforcement seam: [`guardrail-hooks.md`](guardrail-hooks.md) (the permission
  handler and the `path_guard` resolver L2 reuses).
- DB: `runs.context_mounts` (migration `0124`) —
  [`../db/runs-domain.md`](../db/runs-domain.md).
- Supervisor wire: `contextMounts[]` on `POST /sessions` —
  [`../api/supervisor.openapi.yaml`](../api/supervisor.openapi.yaml),
  [`../supervisor.md`](../supervisor.md) (`MAISTER_CONTEXT_REPOS` child env).
- Source: `web/lib/worktree.ts` (facade) + `web/lib/worktree/lifecycle.ts` (`addDetachedWorktree`, `removeWorktree`),
  `web/lib/context-mounts/service.ts` (resolve + materialize + release),
  `web/lib/context-mounts/launch.ts` (the snapshot write),
  `web/lib/context-mounts/types.ts` (`contextMountsToWire`, the snapshot→wire
  projection), `web/lib/context-mounts/terminal.ts` (`releaseRunContextMounts`,
  `CONTEXT_MOUNT_LIVE_RUN_STATUSES`, `checkContextMountDirt`),
  `supervisor/src/context-mounts.ts` (`resolveContextMountDecision`, the L2
  guard evaluated in `supervisor/src/acp-client.ts`).
- Wire-contract guard: `web/lib/context-mounts/__tests__/wire-contract.test.ts`
  imports and executes the supervisor's real `StartSessionRequestSchema`, so a
  change to `ContextMountSchema` fails that test rather than only production. It
  is self-maintaining by construction — the deliberate cross-package import is
  the guard, not a layering violation to tidy away. It pins the raw-snapshot
  rejection (the bug that shipped), the mapped-payload acceptance, and the
  cardinality bound in **both** drift directions: the accept and reject cases are
  derived from `CONTEXT_REPOS_MAX` rather than a literal `8`, so raising the web
  constant alone fails the accept case and raising the supervisor bound alone
  fails the reject case.
- Error taxonomy: [`../error-taxonomy.md`](../error-taxonomy.md)
  (`PRECONDITION`, `CONFIG` — reused; no new code).
## Linked artifacts

- ADRs: [ADR-011 Workspace lifecycle](../decisions.md#adr-011-workspace-lifecycle-via-git-worktree),
  [ADR-012 Local promotion merge policy](../decisions.md#adr-012-local-promotion-merge-policy---no-ff-abort-on-conflict),
  [ADR-058 Branch targeting + shared promotion + promote-time readiness re-gate](../decisions.md#adr-058-branch-targeting-at-launch-shared-promotion-service-promote-time-readiness-re-gate-m18m15-carve)
  (Implemented),
  [ADR-049 PR promotion via a hybrid provider `PrAdapter`](../decisions.md#adr-049-pr-promotion-via-a-hybrid-provider-pradapter-credential-model-b-reverses-the-gh-is-never-invoked-invariant)
  (Implemented),
  [ADR-140 PR lifecycle tracking](../decisions.md#adr-140-pr-lifecycle-tracking)
  (Implemented),
  [ADR-141 Branch sync with AI conflict resolver and reopen](../decisions.md#adr-141-branch-sync-with-ai-conflict-resolver-and-reopen)
  (Implemented),
  [ADR-245 Authoritative file capabilities, multi-window runtime objects, and durable Scratch input delivery](../decisions.md#adr-245-authoritative-file-capabilities-multi-window-runtime-objects-and-durable-scratch-input-delivery)
  (Implemented; see [`scratch-input-delivery.md`](scratch-input-delivery.md) for SQLite v29 root identity, native `workspace_file_ref` confinement, and `Pending` Scratch stop quiescence),
  [ADR-251 Remote operational agent execution, supervisor-owned integrity, and company host authorization](../decisions.md#adr-251-remote-operational-agent-execution-supervisor-owned-integrity-and-company-host-authorization)
  (Partially implemented; see [`remote-operational-integrity.md`](remote-operational-integrity.md) and [`../db/specialist-assignments-domain.md`](../db/specialist-assignments-domain.md) for `diagnostic_archive`, exclusive operational worktree branches, and nullable company `workspaces` ownership),
  [ADR-257 Cross-run existing-branch continuation authority](../decisions/adr-257.md)
  (Implemented; see [`cross-run-branch-continuation.md`](cross-run-branch-continuation.md) for four-ref separation, manual-only confirmation, versioned `branch_delivery` receipts, and update-existing-only push semantics).
- ERD: [`../db/runs-domain.md`](../db/runs-domain.md) (workspaces table — base/
  target/promotion claim columns from ADR-058, lifecycle operation claim columns
  from the workbench lifecycle and ADR-148, and the Implemented ADR-140
  PR-state columns + ADR-141 `run_sync_attempts` ledger).
- Config reference: [`../configuration.md`](../configuration.md)
  (`promotion.mode`, `MAISTER_PROMOTION_CLAIM_TIMEOUT_SECONDS`).
- Related: [`runs.md`](runs.md) (flow `Review → Done` promotion path),
  [`branch-sync.md`](branch-sync.md) (Implemented — PR lifecycle scan, target
  sync, AI conflict resolver, reopen; ADR-140/141),
  [`projects.md`](projects.md),
  [`git-integration.md`](git-integration.md) (push + provider PR dispatch),
  [`workbench-lifecycle.md`](workbench-lifecycle.md) (operator stop/archive/
  drop/snapshot/export/handoff actions),
  [`artifacts.md`](artifacts.md) (promotion `commit_set`/`diff` artifact),
  [`workbench.md`](workbench.md) (the worktree is the **tracked-file
  source** for the read-only file-tree + base→run diff).
- Source: `web/lib/worktree.ts` (facade) + `web/lib/worktree/*` (`branches.ts`,
  `delivery-history.ts`, `diff.ts`, `git-exec.ts`, `lifecycle.ts`, `preview.ts`,
  `promotion.ts`, `remotes.ts`, `schemas.ts`, `sync.ts`, `tree.ts`,
  `working-tree.ts`); scratch recovery routes under
  `web/app/api/scratch-runs/[runId]/recover/`. **(Implemented)**
  `web/lib/runs/promote.ts` (shared `promoteRun` facade) + `web/lib/runs/promote/*`
  (`types.ts`, `queries.ts`, `shared-tree.ts`, `addressed.ts`,
  `merge-delivery.ts`, `pull-request.ts`, `workspace-flow.ts`, `scratch.ts`),
  `web/lib/runs/pr-adapter.ts`.
  Full Flow reconciliation remains designed.

