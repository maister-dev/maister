# Cross-run branch continuation

**Status:** Implemented ([ADR-257](../decisions/adr-257.md), linked to [ADR-255](../decisions/adr-255.md), [ADR-141](../decisions/adr-141.md), [ADR-181](../decisions/adr-181.md), [ADR-219](../decisions/adr-219.md), and [ADR-246](../decisions/adr-246.md)). The [traceability matrix](direct-agent-assignment-traceability.md) maps every `XRB-*` requirement and `EDGE-XRB-*` edge case to its enforcing tasks and primary tests.

## Purpose

Define narrowly scoped, human-confirmed publication of a successor Run's commits onto a verified predecessor Run's existing remote branch and open pull request across local-direct, addressed, WSS, and HTTPS-polling execution hosts without weakening protected base-branch guards, rewriting shared history, or duplicating pull requests.

## Domain entities

- **Four-ref successor witness** (`tasks/launch-continuation.ts`, `workspaces`): immutable versioned witness separating (1) approved preparation source ref + exact reviewed SHA (`feature/cart@A`), (2) unique local/detached working ref (`maister/<run>`), (3) authorized existing published destination (`origin/feature/cart` expected at `A`), and (4) protected integration target (`origin/main@B`), plus prior Run ID, attributable publication receipt, repository IDs, and open PR identity when present.
- **Optional retained-workspace update capability** (`runtime/execution-host-operations.json`): optional `sendRetainedWorkspaceCommand` workload variant negotiated via `parseExecutionHostCapabilities` and intersected across local-direct, addressed, WSS, and polling hosts while keeping supervisor SQLite at `v34` and workspace request version `1`.
- **Existing-branch promotion attempt & `branchDelivery` receipt** (`workspaces`, `execution_commands`): versioned receipt persisted before a Git push, keyed to promotion attempt, predecessor Run, canonical repository/ref, expected prior head, observed head, and durable host command ID for addressed execution, leaving Flow-only `run_publications` untouched.

## State machine

The diagram shows the manual confirmation, pre-effect lease verification, update-existing push, post-effect verification, and ambiguous-outcome reconciliation states.

```mermaid
stateDiagram-v2
    [*] --> PreviewConfirmed : "manual confirmation + host capability verified"
    PreviewConfirmed --> LeaseClaimed : "persist promotion attempt + durable command ID"
    LeaseClaimed --> RefusedPreEffect : "PR closed, target moved, non-FF, or lease mismatch"
    RefusedPreEffect --> PreviewConfirmed : "target advanced, reviewer confirms its refreshed tip"
    LeaseClaimed --> UpdatingRemote : "reviewed target, exact lease and fast-forward push"
    UpdatingRemote --> VerifiedUpdated : "remote head matches new SHA + original PR confirmed"
    UpdatingRemote --> PushedPrUnverified : "head moved as expected, PR read failed"
    PushedPrUnverified --> VerifiedUpdated : "local retry confirms recorded head and original PR"
    PushedPrUnverified --> ConflictRefresh : "checkout or destination changed"
    UpdatingRemote --> AmbiguousReconcile : "lost reply or competing remote advance"
    AmbiguousReconcile --> VerifiedUpdated : "pinned candidate observed and original PR verified"
    AmbiguousReconcile --> LeaseClaimed : "prior head unchanged, retry authorized and rechecked"
    AmbiguousReconcile --> ConflictRefresh : "remote moved elsewhere, retain evidence"
```

## Process flows

For an addressed publication, reserve the command ID before writing the
workspace claim. Write the claim and its continuation receipt first, then
insert `workspace.publish` in the same transaction. The database checks
the claim ID, released assignment, handle, generation and next fence at
insertion. A refused insert rolls back the claim. Only a committed command
can reach the host. [Work history](project-agent-work-history.md) links
the two publication generations after the original PR is verified.

The diagram shows a successor Run preparing from a verified prior published commit and updating the original open PR's remote branch without rewriting history.

```mermaid
sequenceDiagram
    participant U as Authorized reviewer
    participant W as Web Git and promotion
    participant D as PostgreSQL
    participant H as Owning supervisor
    participant R as Remote Git and PR provider
    U->>W: Confirm candidate C, target B, prior head A and original PR
    W->>D: Verify capability, persist promotion attempt and command ID
    W->>H: workspace.publish with expected.head=C, expectedPriorHead=A and baseCommit=B
    H->>R: Verify exact destination A, open PR and reviewed target B
    H->>R: Push verified fast-forward C with lease A
    R-->>H: New head C confirmed
    H->>R: Re-read remote head and original PR base/head
    H-->>W: Return observed publication and original PR identity
    W->>D: Persist branchDelivery generation and confirmed PR state
```

### Cross-Run Git authority contract (Implemented — [ADR-257](../decisions/adr-257.md))

1. **Prior publication is identity, never write authority:** Every cross-Run update requires fresh manual human confirmation (even for branch-only delivery — never auto-normalized by `publish_branch` or auto-delivery) and verified host capability before reservation or host command emission.
2. **Preserve base-branch protections:** Separating preparation source ref from protected integration target ensures `runs/promote/{addressed,merge-delivery}.ts` never needs a blanket exemption allowing `remoteBranch === workspace.baseBranch`.
3. **Update-existing-only Git semantics:** Disallow unconditional force push, create-on-miss, `allowTargetDrift`, or ancestry-rewriting squash. Require exact `expectedPriorHead` lease + fast-forward ancestry over the reviewed prior head, preserve the separate `export-branch` force-only `expectedHead` contract, and reconcile lost responses strictly through the pinned command/attempt receipt and observed remote state.

A supervisor-owned checkout uses the approved project repository as the
destination, even when that repository has no upstream. At preparation the
observed branch tip must still equal the reviewed head. An ancestor that
remains reachable after a later push fails this check. For an existing PR,
the recorded PR base takes precedence over the original launch default.

A legacy local checkout compares the origin fetch URL and its single effective
push URL with the recorded repository identity. Host names are normalized,
but repository paths remain case-sensitive. Absolute paths and `file:` URLs
use explicit `file:` identities that retain the full path including any
`.git` suffix. A historical path-only digest cannot distinguish those local
destinations. Such a receipt requires a new verified publication.
The witness binds the permitted
delivery strategy. An original PR requires `pull_request`, while a branch
without a PR requires `publish_branch`. A mismatch fails before claiming.

### Confirmation and target changes

Capturing the witness requires a live, exact remote integration ref and commit.
A stale local tracking ref cannot supply that proof. The witness preserves the
target branch and its launch-time commit. Review can authorize a newer commit
on that same target through `reviewedTargetCommit`. It cannot change the
destination lease, base branch, predecessor or PR identity. If the target moves
again, refresh Review and confirm the updated target. A missing or unverified
target blocks a new push. If the supervisor has already confirmed the PR
update and Web finalization was interrupted, Retry verification can finish
the same command after the target disappears. The command, claim, reviewer,
source and original PR must still match.

The [Git panel](../../web/components/workbench/git-panel-publish.tsx) binds
confirmation to the displayed Run, candidate head, target head, destination,
PR, receipt and observed remote state. Both local and supervisor-owned
checkouts bind `reviewedSource.head` and `reviewedSource.fingerprint`. A changed observation or a dirty checkout
invalidates the dialog. Web rechecks the reviewed source and target at
admission. For local continuations, each remote head check and the leased
push use the verified repository URL for that command. If the remote
changes after the push, a matching commit in the other repository cannot
confirm delivery. Restore the original destination to reconcile the receipt.
The [supervisor](../../supervisor/src/workspace-publish.ts) verifies
the candidate, review digest, destination lease, linked PR and the separate
`updateExisting.baseRef` and `baseCommit` immediately before a new effect.
An older command without the base pair may reconcile an observed push only.
Local publication reads the live integration branch immediately before push.
Every branch push excludes tags and recursive submodule pushes. Local
handoff and publication follow Git links in the index, including embedded
repositories without `.gitmodules`, even when display settings hide edits.

A private checkout or verified archive at a different commit blocks reuse
of the old publication. The reviewer must preserve and reconcile the change.
Handoff verifies the retained ref and checkout outside the scheduler
transaction. Settlement locks the workspace before the Run and checks its
observed version. Lock contention, including during successor admission,
rolls back the claim. Web waits outside the scheduler lock and repeats the
external observation before retrying. External Git writers must pause during transfer. A
later local edit belongs to the predecessor and cannot change the pinned
successor seed.

An existing PR carries its original task-resolution decision into the
successor. The update preserves the authored PR body and any generated
issue-closing instruction. Confirmation authorizes one candidate. Ordinary
export, handoff and sync pushes remain unavailable after verification.
Budget Park also excludes Export for these workspaces. A local checkout
can still use Snapshot. A host-owned continuation has no Park mode. Web checks the
witness before accepting the decision, before reserving a new command and
again at the supervisor command authority boundary.

With continuation off, a correction uses a distinct public name and a
create-only lease. Before publication, Workbench binds its displayed
candidate, repository, remote, naming inputs and existing publication to
the review. The request includes the chosen name even without edits.
The lifecycle owner rechecks the review before pushing. Later updates
to this correction’s own branch require the same repository, its recorded
head as an exact lease and the immutable candidate commit. Sync retains
the verified destination and records the resulting head for the next
update. Recovery can replay a correction push only at the persisted
push phase and candidate. It checks the repository before accepting a
landed push. Before updating a correction, Web stores the claim, repository
digest, remote, branch, prior head and candidate in
`branchDelivery.pendingUpdate`. If the private checkout advances after
a creation or update landed, recovery records the original candidate
and returns `review_source_changed`. Review the newer commit against the
verified publication before approving a separate push. A competing head
cannot prove delivery even if it matches the newer checkout.

After observing an absent destination and authorizing
the effect, Web records the claim, repository digest, remote, branch and
exact source commit in `branchDelivery.pendingCreation`. A retry can
reconcile that attempt at the recorded commit without another push.
A pre-existing equal ref without that evidence, a definitive rejection
or a competing head cannot prove creation. Recording the verified
publication consumes the pending attempt. Workbench shows the recorded
destination while creation is unsettled. A new Workbench push requires
explicit confirmation of the name, pending attempt and current commit,
the same repository and remote, and proof that the previous ref is absent.
An unchanged promotion can retry against its own receipt. An already landed
ref can be verified without another push. A definitive collision leaves no
new ownership. After a verified alternate export, promotion checks that
publication instead of retrying the occupied destination.
For supervisor-owned corrections, a definitive creation refusal allows a
reviewer to submit `freshBranchName` for the same Run. Web rechecks the
reviewed source and dedicated destination, then reserves a new command
with an absent-ref lease. A pending command only accepts its own destination.

### Interrupted publication

A local `indeterminate` receipt permits a retry only for the same attempt,
repository, candidate and destination. If the remote still equals the exact
prior head, a reviewer can retry the leased push after renewed validation.
If the remote already equals the pinned candidate, recovery only verifies
the effect. A third head or a missing branch blocks either path. An addressed
replay follows the pinned host command and retains unresolved ownership when
the result cannot be attributed.

If a local push succeeds and the provider read fails, the attempt retains a
`pushed_unverified_pr` receipt. Manual retry checks the recorded attempt,
repository, refs, checkout and remote head, then reads the original PR
without a second push. Completion requires the expected open PR at the
recorded base and new head. A changed candidate or remote blocks completion.

## Expectations

- **XRB-01:** Cross-Run branch continuation persists four independent references (approved preparation ref@SHA, unique local/detached working ref, authorized existing published ref@expected-head, and protected integration target) alongside prior Run, attributable publication receipt, repository IDs, and PR identity without relaxing base/default-branch guards.
  The current remote ref must independently match the recorded publication commit and repository. A workspace publication records the verified remote, branch, head and repository digest in `branchDelivery.publishedSource`. A later checkout or archive cannot establish what was pushed.
- **XRB-02:** An optional `sendRetainedWorkspaceCommand` workload variant is declared in `runtime/execution-host-operations.json`, parsed strictly by `parseExecutionHostCapabilities`, negotiated across local-direct, addressed, WSS, and HTTPS polling transports, and retains SQLite `v34` and workspace request version `1` with unchanged replay for older receipts.
- **XRB-03:** Promotion admission binds a local promotion attempt (and durable host command ID for addressed execution) and versioned `branchDelivery` receipt to the verified predecessor, canonical repo/ref, expected prior head, and fast-forward ancestry before any push, preserving existing `run_publications` Flow constraints and `guard_retained_workspace_publication` / `hold_unsettled_workspace_publication` fences.
- **XRB-04:** A local or supervisor push must use the reviewed candidate, exact existing-branch lease and reviewed integration target. A delayed first execution or a replay that still needs to push repeats these checks. Require fast-forward ancestry and verify the original open PR before and after publication. A changed base, head or PR prevents confirmation of the new generation. Neither `allowTargetDrift` nor ancestry-rewriting squash is allowed.
- **XRB-05:** Authorized reads expose the source, destination, reviewed SHA, original PR and conflict state. Review and Workbench require fresh manual confirmation for the displayed source, integration target and publication. A changed fingerprint, target, lease, PR or receipt invalidates consent. Refresh permits explicit review of an advanced integration tip while keeping the destination lease fixed. Automatic delivery and independent export or sync cannot bypass confirmation.

## Edge cases

- **EDGE-XRB-01:** An older or downgraded execution host lacking the negotiated retained-workspace update capability is refused before preparation or push, leaving the host command ledger empty and older receipts replayable unchanged. (`EXECUTOR_UNAVAILABLE`, `PRECONDITION`)
- **EDGE-XRB-02:** On a lost push reply or a competing third-party advance on the remote branch, recovery reconciles strictly against the pinned command/attempt receipt and observed remote head (never attributing a matching head blindly and never rewriting remote history), reporting push vs PR verification independently and exposing refreshed conflict inspection. (`CONFLICT`, `CRASH`)

## Linked artifacts

- [ADR-257](../decisions/adr-257.md) · [ADR-255](../decisions/adr-255.md) · [ADR-141](../decisions/adr-141.md) · [ADR-181](../decisions/adr-181.md) · [ADR-219](../decisions/adr-219.md) · [ADR-246](../decisions/adr-246.md)
- [Traceability matrix](direct-agent-assignment-traceability.md) · [Implementation plan](../../.ai-factory/plans/feature-direct-task-assignment-to-project-agents.md)
- [Direct task assignment](direct-task-assignment.md) · [Direct agent continuation](direct-agent-continuation.md) · [Workbench git](workbench-git.md) · [Workspaces](workspaces.md) · [Git integration](git-integration.md) · [Execution hosts](execution-hosts.md)
- [Runs ERD](../db/runs-domain.md) · [Execution hosts ERD](../db/execution-hosts-domain.md)
- [Stage C Workspace Schema](../api/stage-c-workspace.schema.yaml) · [Stage C Workspace Examples](../api/stage-c-workspace-examples.yaml) · [Supervisor OpenAPI](../api/supervisor.openapi.yaml) · [Execution Host Channel OpenAPI](../api/execution-host-channel.openapi.yaml)
