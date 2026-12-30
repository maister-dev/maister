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
    ReviewCode --> DeliveredAwaitingMerge : "reviewed push / PR opened"
    ReviewCode --> TaskDone : "local_merge or reviewed branch-only obligation"
    DeliveredAwaitingMerge --> TaskDone : "confirmed PR merge on expected target"
    PendingAcceptance --> TaskDone : "exact-revision human acceptance"
```

## Process flows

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

The [attachment service](../../web/lib/agents/project-links.ts) validates
required MCPs on both attach and edit. A binding can be connected after
configuration. Launch and session preparation check the current grants and
refuse a missing required server. An omitted MCP allowlist inherits the
effective grants. An empty list denies all external servers, including when
another field changes. The platform facade keeps its own authorization.
Strict enforcement requires an explicit tool or MCP allowlist. An empty tool
allowlist is invalid.

The settings view shows project defaults and restrictions separately so an
administrator can correct an incompatible default with an attachment override.
For a local `repo_read` task agent without a workspace reference, admission
and preparation require a clean parent checkout at the accepted commit.
Materialization writes leased files and leaves the checkout's `.gitignore`
and Git index intact.

## Expectations

- **DAD-01:** Standalone primary `code_delivery` agent Runs pin a versioned server-owned `agent_task` contract (`producer = 'agent_session'`) at acceptance, inject output instructions on initial and resumed final turns, validate one bounded `json maister:output` block against retained artifact identity atomically in finalization, fail missing/malformed output explicitly, and keep valid `partial`/`blocked` results readable in `Review` (or non-writing `Done`) while blocking promotion and task completion.
- **DAD-02:** Completing a code-obligated assigned task requires a valid `complete` `agent_task` result on the current latest primary Run plus reviewed head, readiness, attributable delivery, and confirmed target merge where applicable, exposing manual delivery strategies in P1 (widened in P7 by layered project restrictions, attachment delivery overrides, automatic PR/push publication, and explicit non-code human acceptance under `DAD-07`–`DAD-10`), restricting `PATCH /api/runs/{runId}/delivery-policy` `resolvesTask` to primary Runs, and gating issue-closing text on current primary authority.
- **DAD-03:** Admin preview, reviewed external binding, task preview, acceptance, replay, recovery, and continuation share one effective profile projection (`linkRevision` distinct from `schedulesRevision`) and include selected skill pins, tool/MCP grants, and native-subagent policy in `taskAgentAttachmentDigest`.
- **DAD-04:** Sparse skill selection resolves each chosen skill against trusted, catalog-enabled `project_ready_capability_imports` on attached package releases to an immutable tree digest, preserves omitted=all vs explicit-empty inheritance, rejects duplicates, collisions, unsafe paths, missing setup, and unauthorized hooks, and surfaces upgrade drift for explicit remapping or restore.
- **DAD-05:** Capability materialization transfers only selected skill assets and required relative resources into atomic per-session host homes with verified digests and owned cleanup, preventing unrelated agent definitions, hooks, sibling projects, or local absolute paths from entering the transfer.
- **DAD-06:** MCP and tool authority surfaces required, shared, additional, and withheld MCPs separately from the platform facade, blocks missing required bindings, applies sparse allowlists within existing policy ceilings without minting broader scopes, and propagates validated enforcement profiles into session creation and resume.
- **DAD-07:** Delivery policy separates mandatory project restrictions from project defaults, layers sparse attachment overrides and permitted launch choices (`assertNoBlindShip`), preserves explicit integration-target origin separately from preparation-base fallback, and rejects inconsistent manual/auto-push combinations.
- **DAD-08:** Automated publication paths (`runs/auto-delivery.ts`, `scheduler/handlers/auto-promote.ts`, `agents/finalization/post-commit-cleanup.ts`) reauthorize a durable principal and current publication grants at effect time, enforce promotion holds across every lane, keep graph auto-promotion strictly Flow-scoped, and never enable direct-agent auto-merge.
- **DAD-09:** Eligible non-writing `code_delivery` sessions (`repo_read` or `none`) freeze a non-code report obligation before acceptance that cannot be downgraded from a code obligation by a one-shot override or empty diff, and complete only through explicit human acceptance (`editTask` + live evidence read rights) bound to the exact latest primary Run, `target_revision`, result revision/hash, and retained artifact version, audited atomically in `task_activity`.
- **DAD-10:** Task Result, Review, REST, and MCP surfaces offer context-appropriate review actions for code vs retained non-code reports (keeping new non-code acceptance session-only unless equivalent personal confirmation is proved) and keep retained reports viewable after workspace cleanup.
- **DAD-11:** The reference `project-team` package provides bounded, installation-neutral `developer.md`, `developer-complex.md`, `designer.md`, `ops.md`, and read-only `github-feedback.md` examples keeping all site-specific schedules, repositories, runner IDs, MCP bindings, credentials, and delivery preferences out of the manifest.
- **DAD-12:** Hermetic fixture and explicit clean-byte candidate package harnesses verify untrusted refusal → reviewed trust → activation, prototype-to-team pin upgrades, and complete tree/skill digest equality for both `core` and `project-team`.

## Edge cases

- **EDGE-DAD-01:** Setting native-subagent policy to `forbidden` requires verified runtime enforcement and fresh host/adapter/mode/policy-digest evidence from `adapter-smoke` / `guardrail-hooks`; any unproven or stale tuple (including `pending_smoke` adapters or `dangerously_skip_permissions` bypasses) is refused before launch/resume and visibly disclosed as unavailable without relaxing offline Codex isolation. (`PRECONDITION`, `EXECUTOR_UNAVAILABLE`)
- **EDGE-DAD-02:** Revoked publication authority, missing durable actor, unsupported addressed automation, or a concurrent `switch_to_manual` hold racing effect-time automated publication halts publication cleanly and leaves an actionable manual delivery control with zero unauthorized push. (`UNAUTHORIZED`, `CONFLICT`)
- **EDGE-DAD-03:** Attempting human acceptance against a changed, invalid, partial, blocked, withdrawn, redacted, or viewer-inaccessible non-code result or artifact fails with `CONFLICT` (`evidence_changed`) or `UNAUTHORIZED` and never closes the task. (`CONFLICT`, `UNAUTHORIZED`, `PRECONDITION`)

## Linked artifacts

- [ADR-255](../decisions/adr-255.md) · [ADR-106](../decisions/adr-106.md) · [ADR-130](../decisions/adr-130.md) · [ADR-165](../decisions/adr-165.md) · [ADR-217](../decisions/adr-217.md) · [ADR-222](../decisions/adr-222.md) · [ADR-253](../decisions/adr-253.md)
- [Traceability matrix](direct-agent-assignment-traceability.md) · [Implementation plan](../../.ai-factory/plans/feature-direct-task-assignment-to-project-agents.md)
- [Direct task assignment](direct-task-assignment.md) · [Run results](run-results.md) · [Capabilities](capabilities.md) · [Guardrail hooks](guardrail-hooks.md) · [Execution policy](execution-policy.md) · [Execution isolation](execution-isolation.md) · [Project configuration persistence](project-config-persistence.md)
- [Agents ERD](../db/agents-domain.md) · [Runs ERD](../db/runs-domain.md) · [Capabilities ERD](../db/capabilities-domain.md)
- [Web OpenAPI](../api/web.openapi.yaml) · [External Operations OpenAPI](../api/external/operations.openapi.yaml) · [Supervisor OpenAPI](../api/supervisor.openapi.yaml)
