# Direct agent configuration, results, and delivery

**Status:** Implemented ([ADR-255](../decisions/adr-255.md); P1, P6, P7, and P10 complete). The [traceability matrix](direct-agent-assignment-traceability.md) maps every `DAD-*` requirement and `EDGE-DAD-*` edge case to its enforcing tasks and primary tests.

## Purpose

Define the versioned standalone `agent_task` result contract (P1), unified effective project-attachment configuration with pinned skill selection and enforceable tool/native-subagent controls (P6), layered delivery defaults, effect-time publication reauthorization, and human acceptance of frozen non-code obligations (P7), and clean-byte installation/upgrade of the bounded reference `project-team` package (P10).

## Domain entities

- **Standalone `agent_task` result contract** (`run_results`, `runs.result_contract`): server-owned schema and hash pinned at acceptance (`producer = 'agent_session'`), validating one bounded `json maister:output` block (`outcome`, `summary`, `work`, `verification`, `limitations`, optional issues and authorized evidence references) within `MAISTER_NODE_OUTPUT_MAX_BYTES`. See [runs ERD](../db/runs-domain.md).
- **Effective attachment profile** (`agent_project_links`, `agents/project-instance-profile.ts`): unified preview/save/preflight/accept projection separating `linkRevision` from `schedulesRevision` and hashing execution-relevant settings, selected skill pins, tool/MCP grants, and native-subagent policy into `taskAgentAttachmentDigest`.
- **Pinned skill selection** (`agent_project_links`, `capabilities/package-skills.ts`): sparse selection referencing trusted, catalog-enabled attached package releases resolved to per-skill tree digests and materialized into isolated host session homes.
- **Layered delivery policy & obligation** (`projects`, `agent_project_links`, `runs`): separates project defaults from mandatory project restrictions, layers sparse attachment overrides and permitted launch choices, freezes code-delivery vs non-code-report obligation at acceptance, and keeps `resolvesTask` server-owned on primary Runs only.
- **Non-code human acceptance** (`services/task-completion.ts`, `task_activity`): session-authenticated `editTask` + evidence-read acceptance bound to exact latest primary Run, `target_revision`, `result_revision`/hash, and retained artifact version, recorded atomically in `task_activity`.

## State machine

The diagram shows the standalone `agent_task` result validation, delivery obligation resolution, and closure transitions for code and non-code primary agent Runs.

```mermaid
stateDiagram-v2
    [*] --> Executing : "pinned agent_task contract + frozen obligation"
    Executing --> ValidatingOutput : "final turn completed"
    ValidatingOutput --> FailedInvalid : "missing, oversized, or malformed output"
    ValidatingOutput --> ReviewNonCompletable : "valid partial or blocked outcome"
    ValidatingOutput --> ReviewCode : "valid complete + code obligation"
    ValidatingOutput --> PendingAcceptance : "valid complete + non-code obligation"
    ReviewCode --> DeliveredAwaitingMerge : "delivered through the recorded PR"
    ReviewCode --> Delivered : "merge or reviewed branch publication"
    Delivered --> TaskDone : "authorized completion with current delivery evidence"
    DeliveredAwaitingMerge --> TaskDone : "matching provider merge and task resolution grant"
    PendingAcceptance --> TaskDone : "exact-revision human acceptance"
```

## Process flows

[Instruction changes](project-agent-improvement.md) use the same project
attachment and binding review as settings. Compare a retained historical
prompt only when its Run witness and digest verify. When it is unavailable,
show that gap alongside the current inherited text and any project override.
The reviewed replacement or reset affects future launches. Earlier Runs
keep their captured profile, skills, tools and delivery policy.

The diagram shows configuration pinning, authorized asset materialization, result validation, and code vs non-code task completion across Web, PostgreSQL, and execution host.

```mermaid
flowchart LR
    Cfg["Admin edits profile, skills, MCPs, delivery"] --> Pin["Validate trust, imports, restrictions, linkRevision"]
    Pin --> Acc["Launch freezes digest, contract hash, obligation"]
    Acc --> Mat["Supervisor materializes only selected skill assets and policy"]
    Mat --> Fin["Atomic finalization validates agent_task output"]
    Fin -->|"Code obligation"| Git["Reauthorize promotion / observe confirmed PR merge"]
    Fin -->|"Non-code obligation"| Hum["Session human acceptance on exact result/artifact revision"]
    Git --> Done["Complete task + release success dependencies"]
    Hum --> Done
```

A current report, lint report, judgment or mutation report supplies a recorded
artifact ID. Its retention state cannot establish a pass or failure. For new
results, each `verification.observedChecks` entry contains only
`verificationId`. An asserted status or summary fails finalization with
`reference_invalid`. Agents place their conclusions in
`verification.reportedChecks`. Historical v1 entries remain readable and
the task page labels only their artifact identity as observed.

For non-code acceptance, the task page and completion service bind each
referenced artifact and observed verification to a current retained SHA-256.
Without explicit references they bind the Run's current report artifacts, if
any. A bare ID, missing digest or conflicting hash prevents acceptance. The
completion transaction locks the retained evidence while recording the decision.

### Attachment controls and launch checks

The [agent editor](../../web/components/board/panels/agents-attach-capability-controls.tsx)
starts an explicit selection from the providing package's skills. Remapping a
release keeps the package, bundle and slug together. A missing owner stays
visible until an administrator removes the pin or restores inheritance.
Qualifiers must retain their own package's `task-qualification` skill. The
inline procedure uses the same package-local aliases as the host copy.

For an enabled attachment opting into manual or automatic task assignment,
[external binding preview](../../web/lib/agents/external-binding.ts) checks
the proposed configuration, including inherited runner selection, host
compatibility and isolation, before the link exists. Preview and the
[attachment service](../../web/lib/agents/project-links.ts) check an MCP
allowlist against required servers, shared grants and connected instance
additions. A disconnected addition alone cannot authorize a server. For an
opted-in link, an edit evaluates isolation with the proposed runner, policy,
selected skills and effective MCP grants together. Removing the last
incompatible grant can restore eligibility in that same edit. The attachment editor shows native-subagent prohibition availability for the
proposed runner, including the inherited choice, against the saved tool policy.
The fail-closed runtime/UI refusal gate and `guardrail-hooks` enforcement seam
are **Implemented**, while the live `adapter-smoke` evidence producer for
`nativeSubagentProhibition` is **Designed**, so strict prohibition currently
discloses as unavailable and refuses launch/resume until verified smoke evidence
is produced.

Required servers can be connected after configuration. Launch and session
preparation refuse a missing required binding (`required_mcp_binding_missing`)
even with inherited permissions. An omitted MCP allowlist inherits the
effective grants. An empty list denies all external servers and is invalid
if any are required. The platform facade keeps its own authorization.
Strict enforcement requires an explicit tool or MCP allowlist, and explicitly
setting `strictEnforcement: false` alongside `allowedTools` or
`allowedMcpServers` is refused as a contradictory `CONFIG` override rather than
silently downgrading an allowlist. An empty tool allowlist is invalid.

Alongside the attachment digest, [task launch](../../web/lib/tasks/launch-agent-resolution.ts)
checks `agentTaskLaunchCapabilityDigest` at preview, acceptance and first
dispatch. This covers project bindings, package sharing revisions, active
configuration overlay digests, imports and capability records. Writable
continuation rechecks the admitted profile against current grants. Revoking
an admitted server or tool, requiring strict enforcement or forbidding
native subagents for a session admitted without those restrictions blocks
resume and preserves the checkpoint. New grants cannot expand that session.
Resume verifies each selected skill's current attachment, trust, readiness
and tree digest even when its saved pin is unchanged. A refusal preserves
the checkpoint with `resumed_link_revoked`. A fresh addressed launch compares
the selection used to prepare files with the locked profile before binding.

[Retry admission](../../web/lib/agents/retry-guards.ts) checks the frozen
profile against current grants before a successor can reuse it. Removing a
skill, withholding an optional MCP or narrowing a tool allowlist can invalidate
the retained profile even when a new launch would be eligible. The
[Flow runner](../../web/lib/flows/graph/runner/capabilities.ts) applies the
effective attachment controls to session agents bound to `ai_coding` nodes.
An omitted node selection inherits the permitted set. An explicit selection
cannot restore a capability withheld by the attachment. For a linked session
captured before per-agent controls, only the digest-verified original definition
can establish required MCPs. Dispatch checks the retained grants against the
live link and refuses a newly restricted session before creation. Offline isolation
also accounts for cross-package skills and shared or additional MCPs.

The settings view shows project defaults and restrictions separately so an
administrator can correct an incompatible default with an attachment override.
For a local `repo_read` task agent without a workspace reference, admission
and preparation require a clean parent checkout at the accepted commit.
Materialization writes leased files and leaves the checkout's `.gitignore`
and Git index intact.

### Publication controls

The attachment editor and launch form resolve the effective strategy, push,
trigger and target from the same policy layers. An inherited `base_derived`
target follows the effective base. An explicit target keeps its value even
when it matches the original default. A Flow-backed helper applies the
attachment override to the Flow preview, accepted policy and workspace.
A reviewed manual trigger holds automatic delivery even when the project
execution policy normally promotes on readiness. Flow carriers can select
AI rebase and merge when their project allows it.

The effective workspace decides which delivery controls apply. A helper
can change its workspace when permitted. An assigned primary keeps its
declared workspace. A fixed `repo_read` reference also fixes the source
branch through preparation. Read-only preparation verifies the source
without requiring an unused integration destination to exist. For report-only agents (`none` or `repo_read`)
the editor shows human acceptance and allows removal of a saved Git policy.
Project auto-merge settings do not turn a report into a publication.

Selecting only `publish_branch` for a new branch visibly implies `on_success` and `auto_on_ready` even when
the inherited defaults are manual. An explicit incompatible override fails
validation. A [correction preview](../../web/lib/tasks/return-for-corrections.ts)
binds the resolved destination, obligation and settings token to the preview
digest. A new branch uses current attachment settings. Continuing a verified
prior publication keeps its destination, PR identity and manual trigger.
A changed preview requires renewed confirmation.
For a completed `rebase_merge`, the correction starts from the promoted
target commit (`runs.promoted_head_sha`). The retained checkout can still
point to a commit rewritten during integration. Missing or invalid delivery
evidence blocks the correction with `delivered_commit_unattributable`.
For a merged PR, the promoted head identifies the source and cannot replace
the provider's merge commit.

The Launch form preserves a manual promotion hold on immediate and
scheduled requests. For a Flow using a pull request, the preview warns
when releasing that hold would allow the execution policy to publish
automatically. Creating the PR pushes its source branch. A standalone
agent cannot inherit automatic delivery from a Flow execution policy.

For an assigned primary Run, the launch form sets `autoPromote` from the
resolved delivery trigger. The service derives the same default when the
field is omitted. Only `publish_branch` and `pull_request` support automatic
publication on local projects. On remote projects an assigned agent's
inherited PR or branch policy requires manual review, with `autoPromote=false`.
An explicit request for automatic delivery fails with `delivery_policy_inconsistent`.
The worker retains its manual-review guard for earlier Runs.
Ordinary automatic branch publication requires `push=on_success` and
`trigger=auto_on_ready`. Setting either `allowAutoPush` or `allowAutoTrigger`
to false disables that choice and blocks automatic PR publication. A manual
PR remains available when the strategy, target and push policy permit it.
[Existing-branch updates](cross-run-branch-continuation.md) always require
human confirmation. A manual supervisor-owned continuation can carry
`push=on_success` under `allowAutoPush=false` because that push requires
explicit confirmation. A public branch derived from an upstream or template
must differ from the project main, workspace base and integration target
before publication, including a squashed PR update.
Local continuations recheck publication authority and project restrictions
after reading the remote integration head. Refusal leaves the remote branch
unchanged and creates no push receipt.

Review sends only `strategy`, `push`, `trigger` and `targetBranch` in a
`deliveryPolicyOverride`. The server owns the Run's obligation, target
origin and task resolution grant. Web stores the reviewed policy in its
command ledger. Before sending `workspace.publish`, Web rechecks the
actor's `promoteRun` and `readRepoFiles` grants and current project
restrictions. A legacy command without that policy needs a fresh review
when restrictions apply. A policy refusal releases the matching promotion
claim only if the command is known to be unsent. An uncertain outcome
requires [receipt reconciliation](git-integration.md#git-and-terminal-operations-on-the-selected-host-stage-c-implemented).

Generated GitHub issue-closing text follows the latest primary Run's
ownership of the current task target. An unstamped Flow can own only
revision zero. A competing ordinary launch intent or pending source request
suppresses the reference, even before a newer Run exists. Web checks it
again after local provider lookup or before dispatching a host command.
A stale confirmation fails with `closing_reference_changed` on Workbench
and Review. A retry can create the PR without the obsolete reference.
Reusing an existing PR leaves its body intact.

The [PR scanner](../../web/lib/scheduler/handlers/pr-state-scan.ts) binds a
provider observation to the recorded repository, PR number and URL, promotion
attempt, head and base ref. Before local finalization it uses the retained
published head. After finalization it checks the promoted SHA and recorded
target. A missing or changed provider head or base cannot establish a merge.
A PR added to a branch-only delivery cannot trigger automatic completion.
Only the latest primary code delivery with a recorded policy can change
`resolvesTask`. The choice freezes once promotion is claimed, delivery
finishes or a PR is recorded.
If automated publication fails, the service changes only the trigger to manual.

## Expectations

- **DAD-01:** Standalone primary `code_delivery` agent Runs pin a versioned server-owned `agent_task` contract (`producer = 'agent_session'`) at acceptance, inject output instructions on initial and resumed final turns, validate one bounded `json maister:output` block against retained artifact identity atomically in finalization, fail missing/malformed output explicitly, and keep valid `partial`/`blocked` results readable in `Review` (or non-writing `Done`) while blocking promotion and task completion.
- **DAD-02:** Code delivery requires a valid `complete` result on the latest primary Run for the current task target, readiness and attributable delivery. [Automatic merge completion](tasks.md#completion-after-a-confirmed-merge) additionally requires the actual `pull_request` strategy, matching provider PR identity, promoted head and integration base, confirmed merge and `resolvesTask` authority. A mismatched observation cannot close the task or release dependencies. Issue-closing text also requires current primary authority.
- **DAD-03:** Admin preview, reviewed external binding, task preview, acceptance, replay, recovery, and continuation share one effective profile projection (`linkRevision` distinct from `schedulesRevision`) and include selected skill pins, tool/MCP grants, and native-subagent policy in `taskAgentAttachmentDigest`.
- **DAD-04:** Sparse skill selection resolves each chosen skill against trusted, catalog-enabled `project_ready_capability_imports` on attached package releases to an immutable tree digest, preserves omitted=all vs explicit-empty inheritance, rejects duplicates, collisions, unsafe paths, missing setup, and unauthorized hooks, and surfaces upgrade drift for explicit remapping or restore.
- **DAD-05:** Capability materialization transfers only authorized selected skills and required relative resources into per-session host homes with verified digests and owned cleanup. Retry and Flow-bound sessions enforce current skill grants and reject stale or withdrawn pins. Unrelated definitions, hooks, sibling projects and local absolute paths stay outside the transfer.
- **DAD-06:** The effective profile distinguishes required, shared, additional and withheld MCPs from the platform facade. Session creation, resume, retry and Flow-bound agents enforce current MCP grants, tool allowlists and native-subagent controls. Removing a grant blocks reuse of broader frozen authority. A missing required binding blocks launch.
- **DAD-07:** The attachment editor, launch, Return for corrections and Review show the resolved strategy, push, trigger and destination before confirmation. Admission uses those values or refuses stale input. Mandatory project restrictions apply independently of defaults and sparse overrides. Explicit integration targets retain their origin separately from the preparation base.
- **DAD-08:** Asynchronous publication must match the accepted policy or explicit Review override. At effect time each lane checks the durable principal, current grants, mandatory restrictions and holds. An existing-branch update rechecks these conditions after acquiring the workspace receipt lock. A refusal rolls back the unissued receipt and leaves the remote head unchanged. A refusal cannot restore a stale task-resolution choice. Graph auto-promotion remains Flow-only and direct-agent auto-merge is forbidden. The [orchestrator and as-plan consumer](../decisions/adr-100.md) may request `local_merge` with `push: never` for a delegated child with a recorded parent, no primary role and no `agent_task` contract. [Shared-tree settlement](../decisions/adr-102.md) still requires the whole tree to be ready.
- **DAD-09:** Eligible non-writing `code_delivery` sessions (`repo_read` or `none`) freeze a non-code report obligation before acceptance that cannot be downgraded from a code obligation by a one-shot override or empty diff, and complete only through explicit human acceptance (`editTask` + live evidence read rights) bound to the exact latest primary Run, `target_revision`, result revision/hash, and retained artifact version, audited atomically in `task_activity`.
- **DAD-10:** Task Result, Review, REST, and MCP surfaces offer context-appropriate review actions for code vs retained non-code reports (keeping new non-code acceptance session-only unless equivalent personal confirmation is proved) and keep retained reports viewable after workspace cleanup.
- **DAD-11:** The reference `project-team` package provides bounded, installation-neutral `developer.md`, `developer-complex.md`, `designer.md`, `ops.md`, and read-only `github-feedback.md` examples keeping all site-specific schedules, repositories, runner IDs, MCP bindings, credentials, and delivery preferences out of the manifest.
- **DAD-12:** Hermetic fixture and explicit clean-byte candidate package harnesses verify untrusted refusal → reviewed trust → activation, prototype-to-team pin upgrades, and complete tree/skill digest equality for both `core` and `project-team`.

## Edge cases

- **EDGE-DAD-01:** Setting native-subagent policy to `forbidden` requires verified runtime enforcement and fresh host/adapter/mode/policy-digest evidence from `adapter-smoke` / `guardrail-hooks`. The fail-closed refusal gate, diagnostics/cache reader, UI disclosure, and `guardrail-hooks` seam are **Implemented**, while the live `adapter-smoke` prohibition probe/producer is **Designed**; any unproven or stale tuple (including every adapter until the live smoke producer is implemented, `pending_smoke` adapters, or `dangerously_skip_permissions` bypasses) is refused before launch/resume and visibly disclosed as unavailable without relaxing offline Codex isolation. (`PRECONDITION`, `EXECUTOR_UNAVAILABLE`)
- **EDGE-DAD-02:** Revoked publication authority, missing durable actor, unsupported addressed automation, or a concurrent `switch_to_manual` hold racing effect-time automated publication halts publication cleanly and leaves an actionable manual delivery control with zero unauthorized push. (`UNAUTHORIZED`, `CONFLICT`)
- **EDGE-DAD-03:** Attempting human acceptance against a changed, invalid, partial, blocked, withdrawn, redacted, or viewer-inaccessible non-code result or artifact fails with `CONFLICT` (`evidence_changed`) or `UNAUTHORIZED` and never closes the task. (`CONFLICT`, `UNAUTHORIZED`, `PRECONDITION`)

## Linked artifacts

- [ADR-255](../decisions/adr-255.md) · [ADR-106](../decisions/adr-106.md) · [ADR-130](../decisions/adr-130.md) · [ADR-165](../decisions/adr-165.md) · [ADR-217](../decisions/adr-217.md) · [ADR-222](../decisions/adr-222.md) · [ADR-253](../decisions/adr-253.md)
- [Traceability matrix](direct-agent-assignment-traceability.md) · [Implementation plan](../../.ai-factory/plans/feature-direct-task-assignment-to-project-agents.md)
- [Direct task assignment](direct-task-assignment.md) · [Run results](run-results.md) · [Capabilities](capabilities.md) · [Guardrail hooks](guardrail-hooks.md) · [Execution policy](execution-policy.md) · [Execution isolation](execution-isolation.md) · [Project configuration persistence](project-config-persistence.md)
- [Agents ERD](../db/agents-domain.md) · [Runs ERD](../db/runs-domain.md) · [Capabilities ERD](../db/capabilities-domain.md)
- [Web OpenAPI](../api/web.openapi.yaml) · [External Operations OpenAPI](../api/external/operations.openapi.yaml) · [Supervisor OpenAPI](../api/supervisor.openapi.yaml)
