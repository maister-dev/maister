# Remote project workloads and delivery

**Status:** Partially implemented ([ADR-246](../decisions/adr-246.md)). The selected workload owns checkout, execution and publication locally; external MCP/provider/promotion and installed/physical checks (`RPW-04`..`RPW-07`, `RPW-12`, `EDGE-RPW-03`, `EDGE-RPW-04`, `EDGE-RPW-08`) remain `Planned` in the [acceptance matrix](remote-project-execution-traceability.md).

## Purpose

Carry a pinned Flow or project delivery agent from approved package to verified outcome on its assigned host. The primary stays configured. Remote operational agents, automatic credential distribution and execution isolation have separate owners.

## Domain entities

A package pin and a material key identify content. A physical key serializes work on a target store. An attempt owns its input and output digests. A named session binds the runner revision and adapter. A publication binds a reviewed candidate, destination and expected prior ref. A wait binds the corresponding revision and generation. See the [current ERDs](../db/README.md) and [storage contract](../database-schema.md#remote-project-execution).

## State machine

These are logical transitions. The persisted owners retain their own states.

```mermaid
stateDiagram-v2
    [*] --> Admitted
    Admitted --> Prepared: host setup and probes
    Admitted --> Failed: setup or probe failure
    Admitted --> Abandoned: stop or cancel before session
    Prepared --> Running: assignment confirmed
    Prepared --> Failed: startup failure
    Prepared --> Abandoned: stop or cancel
    Running --> Waiting: input or evidence
    Waiting --> Running: reauthorize and reacquire
    Waiting --> Failed: wait or input failure
    Waiting --> Abandoned: cancel or discard
    Running --> Repair: interrupted
    Running --> Failed: unrecoverable error
    Running --> Crashed: host or adapter crash
    Running --> Abandoned: stop or discard
    Repair --> Prepared: verified recovery
    Repair --> Failed: restore failed
    Repair --> Abandoned: discard
    Running --> Review: writable result
    Running --> Settled: valid result only
    Review --> Running: approved rework
    Review --> Delivered: verified Git receipt
    Review --> Abandoned: discard
    Delivered --> Settled
    Failed --> [*]
    Crashed --> [*]
    Abandoned --> [*]
    Settled --> [*]
```

## Process flows

This sequence shows the decision and evidence at each boundary.

```mermaid
sequenceDiagram
    participant W as Web scheduler
    participant B as Assigned host
    participant P as Approved provider
    W->>B: Pinned inputs and role-specific checks
    B-->>W: Setup and requirement receipts
    W->>B: Start attempt and sessions
    B-->>W: Outputs and terminal evidence
    W->>B: Read candidate and destination before locking
    W->>W: Verify witnesses and commit claim
    W->>B: Publish against reviewed prior ref
    B->>P: Push or create approved PR
    P-->>B: Exact target and revision
    B-->>W: Publication receipt
    W->>W: Match CI facts and settle once
```

### Separate decisions

Project package attachment does not authorize setup. Verify the declaration generation, runner revision and project trust again before any process or network call, including stdio probes. Bind setup to the physical exclusion key, package and member. Environment and model lookups are read-only. Return exactly one presence flag per requested name. An MCP probe needs a durable `mcp_probe` claim matching binding, server and transport. Keep environment values on the selected host. Confirm the installed platform facade through a permitted tool call and a denied control.

For steering, recheck adapter, incarnation, parent prompt, assignment and delivery lease. Preserve supported blocks exactly. Require `workspaceFileRefV1` and ordinal 0–29 for protected references. Outbound Steer excludes inline `resource` bytes and `resource_link` URIs because they lack sealed ownership and confinement evidence. Only proven unsent input can return to the queue. Respect outstanding Ask and permission priority. A child never inherits permission to dispose of a shared root.

Gate Chat in `NeedsInput` or `NeedsInputIdle` requires the pause owner and negotiated `workspace.git.recovery.v1`. Before the first prompt, `gate_chat_baseline` seals the worktree tree, the current commit (`expectedHead`) and the staged entries (`indexDigest`). Check all three before reusing the pause. If a reviewer stages or commits an edit between turns, refuse the next prompt and preserve the reviewer's work. Report a reverted mutation when any of the three changes during a turn. Only `gate_chat_rollback` can restore that verified checkpoint under the same claim after quiescence.

Keep network reads outside SQL locks. Compare preview, review, source, base and target again under the claim and immediately before effect. Reconcile PR identity and head after ambiguous success. Record Run status, result validity, human approval and provider delivery separately. A valid result-only Run needs no Git publication.

## Expectations

- **RPW-01:** Web owns catalog/pin resolution while `project_flow_link_publications` separates `local_path` from `host_managed` projections without touching Web `process.cwd()`.
- **RPW-02:** `project_dependency_setup_receipts` scopes setup proofs by `(execution_host_id, host_store_id, physical_key)` and executes trusted member setup strictly on the target host.
- **RPW-03:** W/H validates and rehydrates `workspace.run` `answerFiles`, executes frozen setup + requirement probes on B, and binds `MAISTER_FLOW_DIR`/commands/outputs to B.
- **RPW-04:** Runner revision smoke, presence-only `probeProjectEnvRefs`, scoped `resolveProjectModels`, bounded external `probeProjectMcp`, and `mcp.prepare` (rehydrated via `execution_command_requests`) execute exclusively on the selected candidate.
- **RPW-05:** Installed facade executable, approved HTTPS origin, per-session tool scopes, and materialized package skills are verified on B before opening remote project creation.
- **RPW-06:** `getWorkspacePublicationTarget`/`getWorkspacePullRequest` and outbound `workspace.publication` verify approved-binding destinations with hardened `executeWorkspaceGit` flags and local B credentials (zero Web `configuredPrCredential` forwarding).
- **RPW-07:** Outbound `workspace.observe_head`, scoped B CI/PR scans, and preflight-split manual `promoteRun` (zero network calls under SQL locks) bind observations to exact publication generation, issuer, and reviewed source/target.
- **RPW-08:** Host-owned restart preview, rescue, dirty resolution, and Gate Chat capture and rollback use claim-bound `guard_workspace_git_command.sql` (`RPE-M4`) with verified restoration before retry.
- **RPW-09:** Runner-backed and agent-backed consensus drafts, verifiers, synthesizers, and orchestrated children prepare owned `repo_read`/`none`/shared workspaces on B without Web paths, removing the blanket refusal in `web/lib/services/runs.ts` only under full demand checks.
- **RPW-10:** Outbound `session.steer` carries full `contentBlocks` (`text`, `runtime_object`, `workspace_file_ref` when supported) via `execution_command_requests` gated by adapter+lease verdict (compatible with Scratch `T26`). Takeover and Review rework return verify generation, clean tree, commit range, and sealed outputs.
- **RPW-11:** All supported `code_delivery` origins route without Web paths. Finalization settles by effective workspace mode (fixing `workspaceRows.length > 0` false Review and local `-ro` watchdog on host rows). Continuation recovery converges on original receipts across all 10 node kinds.
- **RPW-12:** Release qualification (`remote-project-journey-v1`, verified by `E2E-RPW-12` and `QL-RPW-12`) requires passing unseeded registration, Scratch inputs, EN/RU UI/doc parity, and physical delivery plus positive workspace disposal on both W and H at the same signed revision.

## Edge cases

- **EDGE-RPW-01:** Detach racing installation fences stale jobs. An old host's setup marker cannot qualify a replacement store. Return `host_setup_unverified`.
- **EDGE-RPW-02:** If a protected answer alias or tool is missing on the assigned workload, fail `PRECONDITION` before execution, even when present on the primary.
- **EDGE-RPW-03:** A mismatched runner or unauthorized MCP probe fails `PRECONDITION` before spawn. Return approved presence information only.
- **EDGE-RPW-04:** After uncertain push or PR creation return `effect_unconfirmed`. Reject mismatched destinations and stale signals. A blocked peer read cannot hold the SQL claim transaction.
- **EDGE-RPW-05:** A failed restore or lost Gate Chat rollback retains rescue evidence with `PRECONDITION` and blocks a new attempt.
- **EDGE-RPW-06:** On verifier restart, reuse the recorded round. Refuse sibling writes or impossible child capacity with `PRECONDITION` before consuming a slot.
- **EDGE-RPW-07:** Reconcile a lost steer receipt before requeue. For an empty or read-only owner, reject an unexpected change with `PRECONDITION` and never infer Review from a row count.
- **EDGE-RPW-08:** Incomplete qualification fails the CLI validators (`scripts/stage-d-qualification.mjs`, `scripts/remote-project-qualification.mjs`) with a non-zero exit and assertion failure naming the missing journey, negative control, out-of-scope executor, seeded project, or physical disposal proof.

## Linked artifacts

[Flow graph](flow-graph.md) · [Agents](agents.md) · [Workbench Git](workbench-git.md) · [Runner](../../web/lib/flows/graph/runner-graph.ts) · [Finalization](../../web/lib/agents/finalization.ts) · [Error taxonomy](../error-taxonomy.md) · [Channel](../api/execution-host-channel.openapi.yaml) · [Web](../api/web.openapi.yaml)
