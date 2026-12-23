# AI output repair

**Status:** Implemented ([ADR-252](../decisions/adr-252.md); live ACP / multi-host `QL-*` qualification tracked separately in the matrix). The [traceability matrix](ai-output-repair-traceability.md) maps every requirement and edge case to its enforcing tasks and primary tests.

## Purpose

Define the opt-in, bounded, same-attempt corrective interaction contract (`output.repair`, `compat.engine_min >= "3.18.0"`) for eligible AI-powered Flow nodes (`ai_coding`, `judge`, `orchestrator`), together with deterministic multi-issue output validation, redacted corrective feedback delivery, durable CAS authorization, crash recovery, execution accounting, canonical Run SSE notifications, side-effect boundaries, and legacy `output.result.on_mismatch` session-continuity hardening. File-level verification and Human Gate rework session selection are owned by [AI output verification](ai-output-verification.md) and [Rework session selection](rework-session-selection.md).

## Domain entities

- **Output repair policy** (`defaults.output_repair` / `node.output.repair`, `compat.engine_min >= "3.18.0"`): strict object `{ enabled, max_turns?, on_session_unavailable?, on_exhaustion? }` with default `max_turns = 2`, hard range `1..5`, and instance ceiling `MAISTER_MAX_OUTPUT_REPAIR_TURNS` (`0..5`, default `5`; `0` disables automatic repair instance-wide).
- **Declared change expectation** (`node.output.changes`): strict object `{ required: boolean, paths?: string[1..32] }` specifying when an AI node must modify repository files. Omitted for read-only nodes so legitimate no-op completions succeed.
- **Output repair ledger** (`node_attempts.output_repair`, `jsonb`, migration `0544`): compact, public-safe metadata (`pg_column_size <= 65,536` bytes, no full prompt bodies) storing `schemaVersion: 1`, `status`, `maxTurns` (`0..5`), `usedTurns` (`0..5`), write-once `originalFailure`, `rounds[]` (length equal to `usedTurns`, each with `promptSha256`, `promptBytes`, `sessionMode`, `commandId`, `promptOrdinal`, timestamps, bounded `<= 160`-char deficiency summaries, and staged `verifiedArtifacts`), and terminal `disposition`. See [AI output repair ERD](../db/ai-output-repair.md).
- **Output repair snapshot** (`node_attempts.output_repair_snapshot`, `jsonb`, migration `0544`): private ephemeral working state with closed keys `{ schemaVersion, validStructuredOutput, workspaceFileBaseline, pendingPrompt, pendingVerification }`. Holds the single active `pendingPrompt` (`{ round, deltaText, deltaSha256, fallbackText?, fallbackSha256? }`) and any in-flight `pendingVerification` pointer; both `pendingPrompt` and `pendingVerification` are cleared to `null` on terminal closure, and `output_repair_snapshot` is never selected by `getRunTimeline`.
- **Output repair resume intent** (`node_attempts.action_resume` with `kind: "output_repair"`, migration `0544`): discriminated branch carrying `round` (`1..5`), `sourceIncarnationId`, `promptSha256`, optional `fallbackPromptSha256` (required when `dispatchMode = "fresh_fallback"`), `onSessionUnavailable` (`fail | new_session`), `workspacePreserved: true`, `dispatchMode` (`live_reuse | session_resume | fresh_fallback`), `sourceCommandId`, `sourceAssignmentId`, `assignmentId`, `promptOrdinal`, and `resumeSessionId`.
- **Deficiency record**: classified output failure with deterministic `code`, `recoverable` flag, terminal `MaisterError` code, logical target identifier (`field`, `artifactId`, or logical relative `path`), and redacted summary.

## State machine

The diagram shows the durable progression of a single repair-enabled AI `node_attempts` row across `action_prompt_ordinal` turns, validation, three-tier dispatch, confirmed teardown, atomic artifact promotion, and terminal disposition.

```mermaid
stateDiagram-v2
    [*] --> Baseline : "host_owned checkpoint and baseline"
    Baseline --> TurnRunning : "ordinal=0 dispatched"
    TurnRunning --> Validating : "end_turn with actionCompletion"
    TurnRunning --> Parked : "permission, node_question, or interrupt"
    Parked --> TurnRunning : "resumed without incrementing usedTurns"
    TurnRunning --> TeardownFail : "infra, context_exhausted, max_output_tokens, or Stop"
    Validating --> TeardownPass : "0 deficiencies"
    Validating --> TeardownFail : "any non-recoverable deficiency"
    Validating --> RepairAuthorized : "recoverable, budget left, no Stop"
    Validating --> Exhausted : "recoverable and budget exhausted"
    RepairAuthorized --> LiveDispatch : "dispatchMode=live_reuse"
    RepairAuthorized --> ResumeDispatch : "dispatchMode=session_resume"
    RepairAuthorized --> FallbackDispatch : "dispatchMode=fresh_fallback"
    LiveDispatch --> ResumeDispatch : "pre-accept 404 promotes ordinal"
    ResumeDispatch --> FallbackDispatch : "CHECKPOINT with on_session_unavailable=new_session"
    ResumeDispatch --> TeardownFail : "CHECKPOINT with on_session_unavailable=fail"
    LiveDispatch --> TurnRunning : "session.prompt admitted"
    ResumeDispatch --> TurnRunning : "createOwnedSession and prompt admitted"
    FallbackDispatch --> TurnRunning : "fresh session and fallbackText admitted"
    Exhausted --> OnMismatchRoute : "on_exhaustion=on_mismatch"
    Exhausted --> TeardownFail : "on_exhaustion=fail"
    TeardownPass --> Promoting : "releaseKeptSession confirmed"
    Promoting --> PreFinishGates : "recordFiles current atomically"
    PreFinishGates --> TerminalSucceeded : "gates pass and run_results published"
    PreFinishGates --> TerminalFailed : "blocking gate fails"
    TeardownFail --> TerminalFailed : "releaseKeptSession and retainFailedOutputs"
```

## Process flows

**Partially implemented under [ADR-253](../decisions/adr-253.md) (host verification qualification across all correction modes remains `Planned` under `EDGE-ISO-19`).** A correction inside the same attempt retains the [admission decision](execution-isolation.md#lost-reply-checkpoint-and-re-entry). Check the current protected incarnation before sending another prompt. Replacing a process requires a fresh applied proof and preserves the repair ordinal.

The diagram shows the post-action validation and bounded corrective-turn loop before `pre_finish.gates`, artifact promotion, and `run_results` publication.

```mermaid
flowchart LR
    T0["Turn k completes"] --> V["Structured, plan_review, verifyWorkspaceOutputs, output.changes"]
    V -->|"Valid"| Close1["releaseKeptSession (confirmed teardown)"]
    Close1 --> Promote["recordFiles(current) and assertRuntimeObjectsReferenceable"]
    Promote --> Gates["pre_finish.gates"]
    Gates --> Pub["Publish run_results and transition"]
    V -->|"Recoverable and budget"| Auth["TX: authorizeOutputRepair CAS and assertFlowDriverCommit"]
    Auth --> Dispatch["live_reuse, session_resume, or fresh_fallback"]
    Dispatch --> V
    V -->|"Non-recoverable or exhausted"| Close2["releaseKeptSession and retainFailedOutputs"]
    Close2 --> Fail["Preserve originalFailure and close attempt"]
```

### Subcontracts

#### Lock order and authorization (`authorizeOutputRepair`)

1. Lock rows in canonical order: `runs (FOR NO KEY UPDATE)` → `execution_assignments (FOR NO KEY UPDATE)` → `run_sessions` / `run_session_incarnations` → `node_attempts (FOR UPDATE)` → `execution_commands`.
2. Require `runs.status = 'Running'`, `runs.company_cancellation_intent IS NULL`, `execution_assignments.state = 'active'`, `execution_assignments.addressed_stop_requested_at IS NULL` (`hasAddressedStop`), `currentBudgetTermination === null`, and `usedTurns < effectiveMaxTurns`.
3. Select initial `dispatchMode` (`live_reuse` → `session_resume` → `fresh_fallback` iff `onSessionUnavailable === "new_session"`), advance `action_prompt_ordinal` (`k → k + 1`), clear `action_completion`, persist compact `output_repair` and `output_repair_snapshot.pendingPrompt`, and call `assertFlowDriverCommit(tx, driver.claim)`. Losing CAS callers return `{ outcome: "already_advanced" }`.

#### Feedback prompt & redaction (`repair-feedback.ts`)

- `buildCorrectivePrompt()` returns `{ deltaText, deltaSha256, fallbackText?, fallbackSha256?, truncated }` deterministically from the attempt, round, expected contract, and deficiency list.
- Redacts via `runtime/evidence-redaction.ts` and `web/lib/execution-host/redact.ts`, strips absolute host paths and `file:` URIs, caps prompt snippets at 256 characters (160 characters in persisted `output_repair`), caps `deltaText` at 16 KiB (`fallbackText` adds at most 16 KiB redacted recap of `resolved_prompt`), wraps untrusted details in deterministic nonce-tagged fences (`<<<UNTRUSTED_VALIDATION_DETAIL:<8-hex>>>>` derived from `attemptId + round`), explains `stale_unchanged`, and lists preserved valid outputs.
- Legacy `on_mismatch: retry` reuses `templateReadsTopLevelVar` (`web/lib/flows/graph/compile.ts`) to append one idempotent fenced feedback block when `commentsVar` is absent or unreferenced, with zero duplication when referenced or replayed.

#### Side-effect boundaries

The Flow driver persists the repair outcome before releasing a kept session.
Stream publication propagates driver and assignment fences. For a new
`session.delete`, the bound client checks the driver's active claim under the
Run and assignment locks, then rechecks its lease and abort signal before
committing the command. This protects a successor on the same assignment.
Previously committed deletes remain recoverable by their original command ID.

`pre_finish.gates`, `recordFiles("current")`, `run_results`, `markDownstreamStale`, CI triggers, deployments, `publish`, Git push/PR, outbound webhooks, human approvals, and downstream nodes run once after final valid output only. `usedTurns` counts only `output_repair` rounds (never `permission`, `node_question`, `interrupt`, or pre-accept `404` ordinal promotions). MAIster does **not** claim exactly-once execution for arbitrary external tools invoked by an agent; permissions and guardrail `hooks` remain enforced on every turn.

#### Structured logging contract

Uses existing `pino` loggers governed by `LOG_LEVEL` (default `info`). Never log secrets, bearer tokens, raw environment values, absolute host paths, file contents, raw diff bytes, or raw prompt bodies.

| Event / Site | Level | Required safe correlation fields |
| --- | --- | --- |
| `output_repair.authorized`, `output_repair.ordinal_promoted` | `INFO` | `runId`, `nodeId`, `nodeAttemptId`, `attempt`, `promptOrdinal`, `round`, `maxTurns`, `assignmentId`, `assignmentEpoch`, `dispatchMode` |
| `output_repair.dispatched` | `INFO` | `runId`, `nodeId`, `nodeAttemptId`, `promptOrdinal`, `round`, `sessionMode`, `incarnationId`, `commandId` |
| `output_repair.resolved`, `output_repair.exhausted`, `output_repair.non_recoverable`, `output_repair.stopped` | `INFO` | `runId`, `nodeId`, `nodeAttemptId`, `usedTurns`, `durationMs`, `disposition`, `reason` |
| `output_repair.on_mismatch_exhausted` | `INFO` | `runId`, `nodeId`, `effectiveAttempt`, `maxLoops`, `onExhaustion` |
| Classification, truncation, `commentsVar` dedup, `already_advanced`, Tier 1→2 fallthrough, retained output reuse, `continuation-worker` pickup, `output.changes` count, `markNodeFailed` | `DEBUG` | `runId`, `nodeId`, `nodeAttemptId`, `deficiencyCount`, `truncated`, `deficiencyCodes`, `recoverable`, `deltaSha256`, `hasAcpSessionId`, `failureSite` |
| Kill switch `MAISTER_MAX_OUTPUT_REPAIR_TURNS=0`, manifest `CONFIG` rejection, legacy degradation, bypassed `on_mismatch`, `CHECKPOINT` refusal, `fresh_fallback`, `deleteSession` teardown yield, Stop/budget abort, non-recoverable abort | `WARN` | `runId`, `nodeId`, `flowName`, `ruleCode`, `reasonCode`, `requestedWorkspacePolicy`, `appliedWorkspacePolicy`, `assignmentId`, `assignmentEpoch` |
| Invalid `MAISTER_MAX_OUTPUT_REPAIR_TURNS`, `PromptOwnerInvariantError`, storage/constraint failure | `ERROR` | `runId`, `nodeAttemptId`, `commandId`, `incarnationId`, `errorCode` |

## Expectations

- **AOR-01:** Manifests without `output.repair` or `defaults.output_repair.enabled: true` preserve existing behavior; any new repair keyword (`output.repair`, `defaults.output_repair`, `output.changes`, AI `output.produces[].path`, `allow_empty`, `required_sections`, `rework.allow_session_override`) requires `compat.engine_min >= "3.18.0"`, rejects invalid shapes or non-AI nodes or `workspace: "none"` change requirements with `CONFIG`, rejects effective `defaults.output_repair.enabled: true` paired with `on_mismatch: "retry"` unless opted out with `output.repair: { enabled: false }`, and clamps effective `maxTurns` to `Math.min(policy.max_turns, envCeiling)` where `MAISTER_MAX_OUTPUT_REPAIR_TURNS` accepts integers `0..5` (`0` disables repair).
- **AOR-02:** Forward-only PostgreSQL migration `0544` preserves populated predecessor rows (including all 7 existing `action_resume` kinds), requires no supervisor SQLite bump (stays at `HOST_STATE_SCHEMA_VERSION = 31`), and enforces `NOT VALID` + `VALIDATE CONSTRAINT` CHECK invariants on `node_attempts.action_resume` (`output_repair` branch requiring `action_prompt_ordinal > 0`, `round` `1..5`, `workspacePreserved = true`, `dispatchMode`, and `fallbackPromptSha256` on `fresh_fallback`), `node_attempts.output_repair` (`maxTurns`/`usedTurns` `0..5`, `usedTurns <= maxTurns`, `jsonb_array_length(rounds) = usedTurns`, `pg_column_size <= 65536`), `node_attempts.output_repair_snapshot` (closed 5-key object), and `hitl_requests.session_policy` (`resume | new_session`).
- **AOR-03:** Every post-action `markNodeFailed` site in `runner/post-action-artifacts.ts` and `runner/output-repair-state.ts` (orchestrated via `runner-graph.ts`, including `failNodeAndBreak` callers in `runner/post-action.ts`) persists `acpSessionId` when `result?.acpSessionId` is in scope (across `ai_coding`, `judge`, `orchestrator`, named `sessions:`, explicit `new_session`, and `on_mismatch: <outcome>`), legacy local checkpoint degradation writes the actual applied `workspace_policy = "keep"`, and `host_owned` workspaces missing a verified checkpoint continue to fail closed with `workspace_checkpoint_unknown`.
- **AOR-04:** `validateStructuredOutputAll` collects up to `maxIssues = 25` deterministically sorted issues (preserving `validateStructuredOutput` first-error `message`); optional `output.result` (`required: false`) yields zero deficiencies when omitted and enters repair when emitted invalid; any `decide.from: output.<path>` value present in `Object.keys(node.transitions)` routes immediately with zero repair turns while an unmatched value yields `routing_value_invalid`; and any mixed batch containing a non-recoverable deficiency fails closed without entering repair.
- **AOR-05:** `buildCorrectivePrompt()` deterministically produces `deltaText` (`<= 16 KiB`), optional `fallbackText` (`+<= 16 KiB` recap), and SHA-256 digests with redacted secrets, stripped absolute host paths and `file:` URIs, deterministic nonce fences (`attemptId + round`), explicit `stale_unchanged` guidance, and preserved-output lists; legacy `on_mismatch: retry` appends one idempotent fenced feedback block when `templateReadsTopLevelVar` returns false and never duplicates feedback when referenced or replayed.
- **AOR-06:** `authorizeOutputRepair` commits atomically under the canonical lock order with `assertFlowDriverCommit`, rejects cancelled/stopped/budget-terminated/exhausted Runs, persists compact `output_repair` (`<= 65,536` bytes even at 5 full rounds) plus single active `pendingPrompt` in `output_repair_snapshot`, lets losing CAS callers observe `already_advanced`, and `admitNodePrompt` enforces the per-`dispatchMode` incarnation invariant (`live_reuse` same incarnation, `session_resume` new incarnation + same `acpSessionId`, `fresh_fallback` new incarnation + `onSessionUnavailable === "new_session"`).
- **AOR-07:** Repair-enabled AI nodes execute Tier 1 `live_reuse` on the kept-open session (`0` extra `createSession` calls, skipping persona/memory/ambient/media/original task-prompt replay) and Tier 2 `session_resume` via `acpSessionId` when the live process is gone and resume is supported, keeping one `node_attempts` row and validating both deterministic local runs and live `claude`/`codex` ACP adapters (`QL-AOR-07`).
- **AOR-08:** Post-action validation runs deterministic structured, `plan_review`, declared-file, and `output.changes` checks before `pre_finish.gates`, `recordFiles("current")`, and `run_results`; retains `output_repair_snapshot.validStructuredOutput` across rounds; leaves blocking quality-gate failures with their existing semantics; preserves write-once `originalFailure` and `rounds[]` while clearing `pendingPrompt`/`pendingVerification` on closure; and routes `on_exhaustion: "on_mismatch"` to the named non-self transition when exhausted.
- **AOR-09:** Read-only AI nodes without `output.changes.required: true` succeed with zero workspace edits; AI nodes declaring `output.changes.required: true` are included in `workspaceCheckpointTargets` / `hasMutationGate`, verified via `readAddressedWorkspaceReviewSnapshot` + `verifiedAttemptCheckpoint` on `host_owned` (and local read-only diff on legacy worktrees), and emit recoverable `changes_missing` when no matching file changed.
- **AOR-10:** Execution accounting spans all corrective turns on the single `node_attempts` row (`started_at..ended_at`, per-round timestamps/ordinals/session mode, summed `node_attempt_cost_rollups`), and canonical manager events (`node.output_repair.started`, `node.output_repair.round_completed`, `node.output_repair.resolved`, `node.output_repair.stopped`) emit via `appendManagerRunStreamEvent` with correlation metadata only.
- **AOR-11:** Downstream nodes, `pre_finish.gates`, `recordFiles("current")`, and `run_results` publication execute once within MAIster's controlled execution boundary after final valid output; MAIster does not duplicate publication across repair turns or crash recovery.

## Edge cases

- **EDGE-AOR-01:** Non-agent-correctable errors (`schema_unresolvable`, `cliOutputFilePath` escape, `manifest_config_invalid`) bypass `on_mismatch` routing and fail immediately with `CONFIG`. Exhausted `on_mismatch: retry` loops respect `rework.maxLoops` (including `reworkBaseline`) and route to `transitions[rework.onExhaustion]` when configured.
- **EDGE-AOR-02:** A proved pre-accept Tier 1 rejection (`404 session_not_found` / `session_exited`, `acceptedSequence IS NULL`) advances `action_prompt_ordinal` via `promoteRepairOrdinalOnPreAcceptSessionLoss` without incrementing `usedTurns`, avoiding collisions on `execution_commands_prompt_logical_operation_uq`. An ambiguous `unknown` prompt outcome is never automatically re-sent and yields to standard receipt reconciliation / `closeTurnLostAttempt`.
- **EDGE-AOR-03:** `owned-session-create.ts` refuses silent fresh-session fallback on `CHECKPOINT` during `output_repair` when `onSessionUnavailable === "fail"` (closing the attempt as `session_unavailable`). Only explicit `onSessionUnavailable === "new_session"` locks `dispatchMode = "fresh_fallback"` and `fallbackPromptSha256` before `createOwnedSession` so recovery never alters the payload under one `logicalOperationKey`.
- **EDGE-AOR-04:** On `host_owned` workspaces, an unconfirmed `deleteSession` in `releaseKeptSession()` throws `FlowPromptContinuationPending(appliedCommandId, err)` when `requireConfirmedTeardown` is true and the driver still owns the session. Ownership loss follows EDGE-AOR-06. `permission`, `node_question`, and `interrupt` resume turns advance `action_prompt_ordinal` without incrementing `usedTurns`. Revoked memory grants still fail closed in `admitNodePrompt` (`assertMemorySessionSources`). Duplicate events and restart replays never duplicate prompts or reset `usedTurns`.
- **EDGE-AOR-05:** `context_exhausted` and `max_output_tokens` stay out of automatic output repair per [ADR-215](../decisions/adr-215.md) (`ACP_PROTOCOL`). `context_exhausted` blocks all session reuse; `max_output_tokens` remains resumable on explicit human rework.
- **EDGE-AOR-06:** A company cancellation intent, addressed stop request or active `currentBudgetTermination` prevents further repair dispatch. The scoped driver yields without recording `node.output_repair.stopped` or issuing session deletion. [Stop](../../web/lib/runs/stop.ts) owns cancellation and addressed teardown. The [budget sweeper](../../web/lib/runs/keepalive-sweeper.ts) owns budget termination and confirms retirement before terminal settlement. A Run can remain `Running` in the interim. A driver losing its lease (`FlowDriverClaimLost`) or assignment (`assignment_fenced`) also yields. Already committed repair state remains intact and the new owner controls the session.

## Linked artifacts

- [ADR-252](../decisions/adr-252.md) · [ADR-063](../decisions/adr-063.md) · [ADR-103](../decisions/adr-103.md) · [ADR-165](../decisions/adr-165.md) · [ADR-175](../decisions/adr-175.md) · [ADR-215](../decisions/adr-215.md)
- [AI output repair traceability](ai-output-repair-traceability.md)
- [AI output repair ERD](../db/ai-output-repair.md) · [Consolidated ERD](../db/erd.dbml)
- [Implementation plan](../../.ai-factory/plans/ai_output_repair_plan.md)
- [AI output verification](ai-output-verification.md) · [Rework session selection](rework-session-selection.md) · [Flow graph](flow-graph.md) · [Execution prompt lifecycle](execution-prompt-lifecycle.md) · [Run results](run-results.md)
- [Web Runs AsyncAPI](../api/async/web-runs.asyncapi.yaml) · [Supervisor OpenAPI](../api/supervisor.openapi.yaml)
- Source: `web/lib/flows/graph/runner-graph.ts` (facade) + `web/lib/flows/graph/runner/output-repair-loop.ts`, `web/lib/flows/graph/runner/output-repair-state.ts`, `web/lib/flows/graph/runner/output-repair-turn.ts`, `web/lib/flows/graph/runner/post-action.ts`, `web/lib/flows/graph/runner/post-action-artifacts.ts`, `web/lib/flows/graph/output-repair.ts`, `web/lib/flows/graph/output-repair-runtime.ts`, `web/lib/flows/graph/repair-feedback.ts`, `web/lib/db/schema.ts` + `web/lib/db/schema/run-attempts-outcomes.ts` (`node_attempts`)
