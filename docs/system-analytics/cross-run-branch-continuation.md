# Cross-run branch continuation

**Status:** Implemented ([ADR-257](../decisions/adr-257.md), linked to [ADR-255](../decisions/adr-255.md), [ADR-141](../decisions/adr-141.md), [ADR-181](../decisions/adr-181.md), [ADR-219](../decisions/adr-219.md), and [ADR-246](../decisions/adr-246.md)). The [traceability matrix](direct-agent-assignment-traceability.md) maps every `XRB-*` requirement and `EDGE-XRB-*` edge case to its enforcing tasks and primary tests.

## Purpose

Define narrowly scoped, human-confirmed publication of a successor Run's commits onto a verified predecessor Run's existing remote branch and open pull request across local-direct, addressed, WSS, and HTTPS-polling execution hosts without weakening protected base-branch guards, rewriting shared history, or duplicating pull requests.

## Domain entities

- **Four-ref successor witness** (`tasks/launch-continuation.ts`, `workspaces`): immutable versioned witness separating (1) approved preparation source ref + exact reviewed SHA (`feature/cart@A`), (2) unique local/detached working ref (`maister/<run>`), (3) authorized existing published destination (`origin/feature/cart` expected at `A`), and (4) protected integration target (`origin/main@B`), plus prior Run ID, attributable publication receipt, repository IDs, and open PR identity when present.
- **Optional retained-workspace update capability** (`runtime/execution-host-operations.json`): optional `sendRetainedWorkspaceCommand` workload variant negotiated via `parseExecutionHostCapabilities` and intersected across local-direct, addressed, WSS, and polling hosts while keeping supervisor SQLite at `v34` and workspace request version `1`.
- **Existing-branch promotion attempt & `branchDelivery` receipt** (`workspaces`, `execution_commands`): versioned receipt persisted before any Git call, keyed to promotion attempt, predecessor Run, canonical repository/ref, expected prior head, observed head, and durable host command ID for addressed execution, leaving Flow-only `run_publications` untouched.

## State machine

The diagram shows the manual confirmation, pre-effect lease verification, update-existing push, post-effect verification, and ambiguous-outcome reconciliation states.

```mermaid
stateDiagram-v2
    [*] --> PreviewConfirmed : "manual confirmation + host capability verified"
    PreviewConfirmed --> LeaseClaimed : "persist promotion attempt + durable command ID"
    LeaseClaimed --> RefusedPreEffect : "PR closed, target moved, non-FF, or lease mismatch"
    LeaseClaimed --> UpdatingRemote : "exact expected-old lease + fast-forward push"
    UpdatingRemote --> VerifiedUpdated : "remote head matches new SHA + original PR confirmed"
    UpdatingRemote --> PushedPrUnverified : "head moved as expected, PR read failed"
    PushedPrUnverified --> VerifiedUpdated : "local retry confirms recorded head and original PR"
    PushedPrUnverified --> ConflictRefresh : "checkout or destination changed"
    UpdatingRemote --> AmbiguousReconcile : "lost reply or competing remote advance"
    AmbiguousReconcile --> VerifiedUpdated : "command receipt proves own update"
    AmbiguousReconcile --> ConflictRefresh : "remote moved elsewhere; retain evidence"
```

## Process flows

The diagram shows a successor Run preparing from a verified prior published commit and updating the original open PR's remote branch without rewriting history.

```mermaid
sequenceDiagram
    participant U as Authorized reviewer
    participant W as Web Git and promotion
    participant D as PostgreSQL
    participant H as Owning supervisor
    participant R as Remote Git and PR provider
    U->>W: Confirm update of existing branch and original PR
    W->>D: Verify capability, persist promotion attempt and command ID
    W->>H: sendRetainedWorkspaceCommand (update-existing, expectedOldHead=A)
    H->>R: Verify open PR identity, fast-forward ancestry, push with lease=A
    R-->>H: New head C confirmed
    H->>R: Re-read remote head and original PR base/head
    H-->>W: Signed effect receipt (priorHead=A, newHead=C, prUrl)
    W->>D: Persist branchDelivery generation and confirmed PR state
```

### Cross-Run Git authority contract (Implemented — [ADR-257](../decisions/adr-257.md))

1. **Prior publication is identity, never write authority:** Every cross-Run update requires fresh manual human confirmation (even for branch-only delivery — never auto-normalized by `publish_branch` or auto-delivery) and verified host capability before reservation or host command emission.
2. **Preserve base-branch protections:** Separating preparation source ref from protected integration target ensures `runs/promote/{addressed,merge-delivery}.ts` never needs a blanket exemption allowing `remoteBranch === workspace.baseBranch`.
3. **Update-existing-only Git semantics:** Disallow unconditional force push, create-on-miss, `allowTargetDrift`, or ancestry-rewriting squash. Require exact `expectedOldHead` lease + fast-forward ancestry over the reviewed prior head, preserve the separate `export-branch` force-only `expectedHead` contract, and reconcile lost responses strictly through the pinned command/attempt receipt and observed remote state.

A supervisor-owned checkout uses the approved project repository as the
destination, even when that repository has no upstream. At preparation the
observed branch tip must still equal the reviewed head. An ancestor that
remains reachable after a later push fails this check. For an existing PR,
the recorded PR base takes precedence over the original launch default.

A legacy local checkout compares the origin fetch URL and its single effective
push URL with the recorded repository identity. Host names are normalized,
but repository paths remain case-sensitive. The witness binds the permitted
delivery strategy. An original PR requires `pull_request`, while a branch
without a PR requires `publish_branch`. A mismatch fails before claiming.

## Expectations

- **XRB-01:** Cross-Run branch continuation persists four independent references (approved preparation ref@SHA, unique local/detached working ref, authorized existing published ref@expected-head, and protected integration target) alongside prior Run, attributable publication receipt, repository IDs, and PR identity without relaxing base/default-branch guards.
  The current remote ref must independently match the recorded publication commit and repository. A workspace publication records the verified remote, branch, head and repository digest in `branchDelivery.publishedSource`. A later checkout or archive cannot establish what was pushed.
- **XRB-02:** An optional `sendRetainedWorkspaceCommand` workload variant is declared in `runtime/execution-host-operations.json`, parsed strictly by `parseExecutionHostCapabilities`, negotiated across local-direct, addressed, WSS, and HTTPS polling transports, and retains SQLite `v34` and workspace request version `1` with unchanged replay for older receipts.
- **XRB-03:** Promotion admission binds a local promotion attempt (and durable host command ID for addressed execution) and versioned `branchDelivery` receipt to the verified predecessor, canonical repo/ref, expected prior head, and fast-forward ancestry before any Git call, preserving existing `run_publications` Flow constraints and `guard_retained_workspace_publication` / `hold_unsettled_workspace_publication` fences.
- **XRB-04:** Supervisor and promotion Git execution enforces update-existing-only semantics with exact expected-old lease, fast-forward ancestry (disallowing `allowTargetDrift` and ancestry-rewriting squash), pre-effect verification of the original open PR identity, and post-effect confirmation of remote head and PR base/head before persisting the new generation.
- **XRB-05:** Task, Review, Workbench Git, REST, and MCP surfaces display source, destination, reviewed SHA, original PR, and conflicts, require fresh manual confirmation (blocking `publish_branch` auto-delivery and independent export/sync bypasses), and expose safe inspection/recovery actions on closed PR, moved target, or remote drift.

## Edge cases

If a local push succeeds and the provider read fails, the attempt retains a
`pushed_unverified_pr` receipt. Manual retry checks the recorded attempt,
repository, refs, checkout and remote head, then reads the original PR
without a second push. Completion requires the expected open PR at the
recorded base and new head. A changed candidate or remote blocks completion.

- **EDGE-XRB-01:** An older or downgraded execution host lacking the negotiated retained-workspace update capability is refused before preparation or push, leaving the host command ledger empty and older receipts replayable unchanged. (`EXECUTOR_UNAVAILABLE`, `PRECONDITION`)
- **EDGE-XRB-02:** On a lost push reply or a competing third-party advance on the remote branch, recovery reconciles strictly against the pinned command/attempt receipt and observed remote head (never attributing a matching head blindly and never rewriting remote history), reporting push vs PR verification independently and exposing refreshed conflict inspection. (`CONFLICT`, `CRASH`)

## Linked artifacts

- [ADR-257](../decisions/adr-257.md) · [ADR-255](../decisions/adr-255.md) · [ADR-141](../decisions/adr-141.md) · [ADR-181](../decisions/adr-181.md) · [ADR-219](../decisions/adr-219.md) · [ADR-246](../decisions/adr-246.md)
- [Traceability matrix](direct-agent-assignment-traceability.md) · [Implementation plan](../../.ai-factory/plans/feature-direct-task-assignment-to-project-agents.md)
- [Direct task assignment](direct-task-assignment.md) · [Direct agent continuation](direct-agent-continuation.md) · [Workbench git](workbench-git.md) · [Workspaces](workspaces.md) · [Git integration](git-integration.md) · [Execution hosts](execution-hosts.md)
- [Runs ERD](../db/runs-domain.md) · [Execution hosts ERD](../db/execution-hosts-domain.md)
- [Stage C Workspace Schema](../api/stage-c-workspace.schema.yaml) · [Stage C Workspace Examples](../api/stage-c-workspace-examples.yaml) · [Supervisor OpenAPI](../api/supervisor.openapi.yaml) · [Execution Host Channel OpenAPI](../api/execution-host-channel.openapi.yaml)
