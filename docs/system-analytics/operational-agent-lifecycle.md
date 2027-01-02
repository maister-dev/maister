# Operational agent lifecycle

**Current preparation boundary:** [agent workspace preparation](agent-preparation.md) owns the implemented durable preparation claim, baseline, first-command handoff and shared physical disposal fence. The execution/result contracts below continue after that boundary. Local validation does not establish deployed or live-provider qualification.

## Purpose

**Implemented.** Own operational integrity, permission concurrency, resource disposition,
cleanup, retained evidence and actionable failure history. [Results](operational-agent-results.md)
owns business terminal mapping. Assigned primary task runs share the confirmed checkpoint
and continuation-episode durability mechanics without altering operational integrity or
read-only cleanup rules ([ADR-256](../decisions/adr-256.md),
[direct-agent-continuation.md](direct-agent-continuation.md)). This domain adds no new run status or tool approval.

## Domain entities

- Integrity baseline: platform-owned source/materialization content/type witnesses.
- Resource: owned worktree, plain none directory, detached read-only checkout, or shared-parent materialization.
- Cleanup intent: run-bound arming revision, due time, attempt budget and safe error.
- Lifecycle claim: existing workspace lease, or run-bound lease for rowless resources.
- Attention acknowledgement: per reader/run/reason/revision, independent of business state.
- Execution evidence: opaque runtime objects and protected host command receipts.

## State machine

Cleanup is independent of the committed business outcome. Live and checkpointed
runs retain their resources without a terminal cleanup intent.

```mermaid
stateDiagram-v2
    [*] --> Armed: Done / Failed / Abandoned terminal commit
    [*] --> Retained: Crashed terminal commit
    Retained --> Preserving: diagnostic deadline due and lease acquired
    Armed --> Preserving: lease acquired
    Preserving --> Removed: evidence preserved and local deletion recorded
    Removed --> Released: host handle release acknowledged
    Preserving --> Retry: failed preservation or safe removal
    Removed --> Retry: host release unknown
    Retry --> Preserving: due before removal and budget remains
    Retry --> Removed: due after recorded removal and budget remains
    Preserving --> Exhausted: fifth failed attempt
    Removed --> Exhausted: fifth failed release
    Exhausted --> Armed: authorized rearm before removal
    Exhausted --> Removed: authorized rearm after recorded removal
```

## Process flows

The terminal owner and cleanup owner communicate through durable intent.

```mermaid
flowchart TD
    A[Quiesce supervised execution] --> B[Verify output and source integrity]
    B --> C[Commit terminal receipt and cleanup intent]
    C --> D[Remove from active working-copy projections]
    C --> E[Post-commit cleanup or system-sweep backstop]
    E --> F[Claim resource and recheck holds]
    F --> G[Preserve exact unexpected bytes locally]
    G --> H[Remove owned resource and record disposition]
    H --> I[Release adopted host handle under original assignment]
    I --> J[History and evidence remain available]
```

### Recovery and resource matrix

| Run state                                        | Owned resource                         | Continuation / disposal                                                                                        |
| ------------------------------------------------ | -------------------------------------- | -------------------------------------------------------------------------------------------------------------- |
| Pending                                          | allocation/preparation only            | retain while any preparation/launch owner can act; cleanup requires fenced quiescent ownership                 |
| Running/NeedsInput                               | live session or business question      | normal permission/question handling; no destructive cleanup                                                    |
| NeedsInputIdle or nonterminal host-pressure park | checkpoint and original contract       | retain; request-bound continuation under existing admission cap                                                |
| Done/Failed/Abandoned                            | owned worktree/plain/detached resource | verify quiescence, preserve unexpected bytes, dispose promptly                                                 |
| Crashed                                          | owned resource                         | diagnostic hold until endedAt + gcAgeDays; then preserve/dispose unless command/recovery evidence holds remain |
| Any terminal                                     | shared-parent repo_read                | release only this run's leases/materialization/host handle; never reset/delete parent                          |
| Removed resource, release ACK missing            | host handle only                       | retry original fenced teardown command; do not recreate cwd                                                    |

Terminal standalone Crashed has no graph Recover action. Diagnose and reconcile
receipts before an explicit new attempt; live re-observation/checkpoint continuation
is different. Retry never rewrites old history or blindly replays external effects.

### Integrity boundary

Before model dispatch, `claimAgentPreparation` and `openAgentPreparation` bind
checkout creation, baseline and materialization to the exact Run/assignment epoch
under stable physical exclusion. Repository operations reuse the common-Git
mutation fence; plain directories retain their persistent manager-side mutex.
A baseline-less re-entry cannot delete/recreate an in-use checkout, and an expired
lease alone does not prove physical quiescence. The
[preparation contract](agent-preparation.md) owns ordering, recovery and child
process lifetime guarantees.

Initial context descriptors are persisted before checkout creation so partial
preparation retains a cleanup owner. Context-mount locks follow main-resource
ownership; cancellation invalidates publication before deferred physical cleanup.
Git/filesystem effects stay outside SQL transactions. All context mounts precede
the first baseline, and a real probe failure prevents session create/prompt.
The same baseline freezes each mount descriptor and its complete integrity witness;
continuations reuse those mounts without resetting or rematerializing them. Platform writes
append generation evidence under the existing ownership/run fences. Keep dynamic
runtime roots separate from immutable source. Home-redirect adapters use the server-derived managed sibling `<runId>-runtime`; the same cleanup intent owns its removal after quiescence. Cwd-based adapter files remain exact-hash materialization witnesses. Baselines live in manager-owned
metadata/opaque evidence, not agent-writable marker files.

After execution quiesces inspect history/HEAD (including commit-plus-revert), index,
tracked/untracked/ignored files, renamed paths and exact materialization contents.
The final verdict includes every frozen context repository, using the same
content/history checks and sibling-project allocation evidence as the primary
checkout. Missing context witnesses or mismatched mount descriptors fail closed;
legacy baselines without context mounts remain valid.
No broad .claude/.maister path exclusion proves integrity. Unexpected/tampered bytes
are preserved before restore/delete; failed probes or limits fail closed and do not
prove misconduct. Only attributable source-contract violation quarantines the agent.
Shared-parent unrelated changes are conflict, never authority to reset the parent.
**Implemented.** Each baseline, generation, verification or evidence capture loads one fresh committed [platform limits snapshot](../configuration.md#workspace-integrity-checks) before filesystem work. Configuration and database failure block the scan. A first limit refusal supplies its stage, primary or context resource, observed value and threshold in matching units. Capture publishes no partial witness and verification returns indeterminate. Publication and dispatch still require the existing integrity and ownership gates. A cleanup owner renews its actual claim during slow work and verifies it before publishing evidence or mutating resources. If preservation fails or the claim is lost, retain unpreserved resources. Archive budgets remain independent.

The failed cleanup attempt retains its first limit measurement in actual inspection order. The final cleanup error records the current blocker, which may be a separate failure during evidence preservation. Starting or rearming a retry clears the previous attempt's advice. A successful attempt clears it on release. The Assignment view batches authorized Company Flow summaries and shows cleanup failures independently of the Flow outcome, including a `Done` Flow with retained workspace evidence.

The run page explains the consequence using the failed check's retained values. Active global administrators get a link to the corresponding setting for size, duration or entries. Other authorized readers get the field and run ID to share with an admin. An oversized `config.worktree` directs the operator to the Git configuration source. Missing historical measurements are omitted. An incomplete check alone establishes neither a source edit nor safe removal. Do not follow symlinks into foreign roots. A replaced root symlink, Git local or
worktree configuration drift, or a new .git directory in a plain resource fails
verification. Configuration bytes are hashed with bounded no-follow reads; raw
configuration is never returned in the public projection.

### Cleanup protocol

Every terminal/GC path first branches on frozen kind and resource ownership:
agent finalization, workspace GC, plain-directory GC, ephemeral-agent GC,
materialization GC and startup reconciliation. Worktrees keep the existing workspace
lifecycle claim. Rowless resources use a run-bound CAS lease; no fabricated branch
row or second competing worktree claim. Unknown ownership/orphan metadata preserves
bytes and records diagnostic refusal. Root validation and lease fencing precede
every destructive action. A resumed/live generation or protected command prevents it.

Preservation is local-only even when gcArchivePush is enabled. Git preservation
is supplemented by opaque evidence for ignored/binary/materialization bytes not
represented by its snapshot. Persist preservation evidence, remove locally,
record removal, then release the host workspace through its released assignment.
Context mounts with changed or indeterminate integrity are preserved before
removal. A failed context removal enters the same bounded cleanup retry; it cannot
record a released workspace. A retry accepts already-removed mounts, while failed
existence probes remain errors. Operational mounts are owned by this disposition
protocol, not the legacy context GC backstop.
The legacy terminal context-release helper refuses operational ownership.
Reconciliation cancels an orphaned queued operational continuation through the
agent finalizer, preserving its terminal receipt and cleanup intent even when
no ACP session is live.
Unknown host liveness defers deletion; unknown release after deletion remains a
reconcilable command/cleanup state. Never set removedAt solely from a failed read.

Five attempts per arming; successive failure delays are 1m, 5m, 30m, 2h. Exhaustion
requires explicit re-arm. Renew long-operation leases and reject stale completion.
Durable keyset progress advances past held/missing/poison resources. Immediate
workspace cleanup cannot shorten endedAt + gcAgeDays runtime evidence retention;
existing stronger failure/command holds remain. Run/result/history rows are not GC'd.

### Human decisions and attention

Permissions retain run/session/request/option identity. One answered request cannot
settle another. Orphaned request persistence failure releases its deferred; ambiguous
delivery/ACK loss reconciles the same durable intent without cancellation or a
second answer. Checkpoint/reissue preserves original prompt provenance and SQL
supersession constraints. Normal business-question HITL remains separate and a
question answer never substitutes for required terminal output. Independent
operational questions are not superseded by a task-bound code successor. Sequential
questions retain each confirmed answer in the resumed frozen prompt. If a checkpoint
contains conflicting permission source generations, it becomes Crashed with retained
evidence and a reconciliation reason instead of replaying either ambiguous choice.

Active operational runs retain the authorized Stop action; delivery actions
remain forbidden. History distinguishes scheduler dispatch from business outcome.
Terminal operational
rows leave every active-working-copy projection immediately, even while cleanup is
held/failed. Authorized diagnostic evidence reads remain, without delivery actions.
Attention reasons are operation_failure (terminal receipt revision 1) and
cleanup_failure (monotonic cleanup revision). Acknowledgement is per reader; it
does not hide another reader's item or alter outcome. New revisions reopen attention.
Re-arm compares the expected revision, persists its latest re-arm receipt and returns
202; identical latest retries do not reset budget again, older/different requests
conflict. Lifecycle mutations emit transactional content-free invalidation facts;
same-count reason replacement still refreshes UI, while notification count-delta
policy is unchanged. Acknowledgement is not general unseen activity.

## Expectations

### Operational preparation recovery (Designed, [ADR-214](../decisions/adr-214.md))

- **APR-07:** The prompt owner rechecks the exact owner and turn before Run-level teardown and at terminal CAS. A superseded prompt settles its own application. Retained authorized result-resume ownership still applies through the result gate.
- **APR-09:** Authorized Stop on a proven undispatched successor commits Abandoned, supersedes its claimed resume turn, releases its assignment, revokes Run tokens and emits one actor-attributed cancellation fact. The locked proof precedes any host inventory or teardown call. This commit releases the scheduler slot while a predecessor may still need reconciliation. Dispatched or inconclusive current assignments require exact current-owner teardown and canonical proof.
- **APR-12:** Disposition waits for exact predecessor terminal evidence and fresh host process proof. It preserves bytes as required before removing only the Run-owned checkout and Git registration and releasing the adopted handle. Until then, checkout state stays retained and the disposition is diagnosable.


- **OPL-01:** Every terminal operational run leaves all active-copy read models, enforced by one frozen-kind/disposition predicate while history remains queryable.
- **OPL-02:** Failed operations and cleanup failures have safe actionable history/attention, enforced by terminal/cleanup receipts and per-reader acknowledgement keys.
- **OPL-03:** Independent runs and parallel permission requests retain distinct decisions and normal HITL, enforced by request ownership, admission and delivery CAS/receipts.
- **OPL-04:** Unexpected source/materialization changes never become accepted or promoted output, enforced by protected baseline validation, preserved diagnostics and server delivery guards.
- **OPL-05:** Destructive cleanup acts only on quiescent owned resources after durable preservation, enforced by lifecycle/run leases, root guards and every cleaner's operational branch.
- **OPL-06:** Cancellation/crash/checkpoint/new-attempt paths follow the recovery table, enforced by terminal cause, original snapshot and nonterminal continuation owners.
- **OPL-07:** Workspace disposal does not shorten evidence lifetime, enforced by independent operational retention deadline and command/object holds.
- **OPL-08:** Cleanup has bounded intent-scoped retries, fair progress and live invalidation, enforced by durable attempts/cursor/fences and transactional lifecycle events.

## Edge cases

- **EDGE-OPL-01:** Two requests, two runs, out-of-order answers and checkpoint races preserve each request and pending state (`CONFLICT` for stale answers).
- **EDGE-OPL-02:** Lost input ACK reconciles original intent; only proven orphan/refusal releases a deferred, with no automatic allow (`ACP_PROTOCOL`/`EXECUTOR_UNAVAILABLE`).
- **EDGE-OPL-03:** Cancel/crash/finalization racers have one terminal winner; no late successful output overwrites failure/cancellation.
- **EDGE-OPL-04:** Ignored files, staged changes, commit-plus-revert, symlinks, forged ownership and probe limits cannot pass as clean (`PRECONDITION`/`CONFLICT`).
- **EDGE-OPL-05:** Before/after terminal, preserve/archive/delete/record/release crash windows each converge from durable facts without business replay.
- **EDGE-OPL-06:** Preservation failure, expired lease, poison rows and attempt exhaustion preserve bytes and remain actionable; no unchecked retry loop.
- **EDGE-OPL-07:** Immediate cleanup and global archive publication settings cannot remove evidence early or publish an operational archive.
- **EDGE-OPL-08:** Exact per-reader/revision ack, changed reasons and same-count replacement preserve queue/count/live-update fidelity and authorization.

## Linked artifacts

- [Definitions](operational-agents.md), [results](operational-agent-results.md), [traceability](operational-agents-traceability.md), [persistence](../db/operational-agents-domain.md).
- Remote operational integrity and disposal (Implemented, [ADR-251](../decisions/adr-251.md)): [remote integrity](remote-operational-integrity.md), [remote execution](remote-operational-execution.md), [remote traceability](remote-operational-agents-traceability.md).
- [Workspaces](workspaces.md), [reconciliation/GC](reconciliation-gc.md), [attention](attention.md), [execution runtime objects](execution-runtime-objects.md).
- Source seams: `web/lib/agents/`, `web/lib/gc/`, `web/lib/queries/`, `web/lib/execution-host/`.

### Operational business-question continuation

The legacy agent-question service finalizes its source as Done and re-triggers a
new run. Operational questions instead capture the existing owned prompt proof
in the pending question transaction, enter NeedsInput, checkpoint the same ACP
session, and activate in NeedsInputIdle. The human answer retains the existing
form, clarification, assignment, grants and idempotency. It returns HTTP 202 with
`state: resume-queued` and queues the original
run through the agent resume cap; it cannot finalize that run or launch a second
operational attempt. The answer fact carries continuesSourceRun=true so the
legacy targeted re-trigger consumer yields. No tool permission is granted by a
business answer. A question pause uses the existing checkpoint proof/digest
handoff with a distinct agent_question discriminator; its internal answered
marker is never an ACP permission option. The resumed prompt retains the frozen original instructions and appends the confirmed form response. Its input is recomputed from the existing pause digest at every dispatch; no extra tool grant is required to read the answer.
A supported operational result and clean final integrity are still required.
Lost activation/answer delivery is reconciled from the same durable question and
checkpoint, without repeating external business actions.
