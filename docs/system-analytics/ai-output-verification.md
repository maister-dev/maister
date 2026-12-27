# AI output verification

**Status:** Implemented ([ADR-252](../decisions/adr-252.md); live multi-host `QL-*` qualification tracked separately in the matrix). The [traceability matrix](ai-output-repair-traceability.md) maps every requirement and edge case to its enforcing tasks and primary tests.

## Purpose

Define the host-authoritative contract for verifying, checking freshness of, and sealing declared AI node file deliverables (`output.produces[].path`, `root: "workspace"`, `compat.engine_min >= "3.18.0"`) and `plan_review` output pairs across all four execution-host topologies (`L`, `D`, `W`, `H`), without granting the Web tier filesystem access to any supervisor workspace. The same-attempt repair loop is owned by [AI output repair](ai-output-repair.md).

## Domain entities

- **Output verification operation** (`verifyWorkspaceOutputs`, `session.output-verification.v1`, `required: true`): single negotiated control-profile execution-host operation (`85 → 86` in `runtime/execution-host-operations.json`, `<= MAX_HOST_OPERATIONS = 128`) exposed at `POST /v1/workspaces/:id/output-verifications` in `supervisor/src/workspace-prepare-api.ts` and relayed over `L`/`D`/`W`/`H` with zero new `COMMAND_KINDS` in `execution_commands`.
- **Workspace file baseline** (`node_attempts.output_repair_snapshot.workspaceFileBaseline`): pre-turn-0 map of declared artifact `id` / normalized logical `path` to `{ exists, sha256 }` captured by `verifyWorkspaceOutputs(mode: "baseline")` using `readConfinedWorkspaceFile({ discardBytes: true, computeSha256: true })`.
- **Pending verification witness** (`node_attempts.output_repair_snapshot.pendingVerification`): in-flight `{ commandId, mode, promptOrdinal, requestDigest, startedAt }` persisted before dispatching `verifyWorkspaceOutputs` so restart replays the deterministic UUIDv5 `commandId` against supervisor `command_receipts`.
- **Staged candidate seal** (`output_repair.rounds[r].verifiedArtifacts`): sealed runtime-object reference (`objectId`, `sha256`, `sizeBytes`, `mimeType`) produced by `sealWorkspaceOutput` with `source.workspaceDeclaredOutput` and held outside `artifact_instances` `current` rows until every declared output passes validation.
- **Immutable `plan_review` output revision** (`sealOutputRevision`): when `sealMode === "report_all"` is active on a live session and an already-`available` predeclared `plan_review` object's `producerPath` bytes changed, the supervisor seals a new immutable runtime object keyed by `revisionObjectId = deterministicUuid(object.id, commandId)` while keeping the original `objectId` untouched.

## State machine

The diagram shows the per-artifact verification and sealing lifecycle from pre-turn baseline through staged repair rounds to atomic `current` promotion or terminal `failed` retention.

```mermaid
stateDiagram-v2
    [*] --> Baselined : "mode=baseline before turn 0"
    Baselined --> Missing : "exit 2 not_found"
    Baselined --> StaleUnchanged : "sha256 equals baselineSha256"
    Baselined --> EmptyOrSections : "allow_empty=false size 0 or missing heading"
    Baselined --> NonRecoverable : "exit 3-10, file_roots NULL, or 503"
    Baselined --> StagedCandidate : "fresh valid file sealed via sealWorkspaceOutput"
    Missing --> StagedCandidate : "created on repair turn"
    StaleUnchanged --> StagedCandidate : "modified with new sha256"
    EmptyOrSections --> StagedCandidate : "repaired content"
    StagedCandidate --> Missing : "deleted during later repair round (file_disappeared)"
    StagedCandidate --> StaleUnchanged : "reverted to baseline sha256"
    StagedCandidate --> StagedCandidate : "unchanged candidate reused or replaced by new seal"
    StagedCandidate --> PromotedCurrent : "all declared outputs pass -> recordFiles(current)"
    StagedCandidate --> RetainedFailed : "terminal failure -> retainFailedOutputs"
    NonRecoverable --> RetainedFailed : "terminal failure -> retainFailedOutputs"
```

## Process flows

**Partially implemented for direct Darwin developer sessions under [ADR-253](../decisions/adr-253.md) (multi-turn verification recovery qualification remains `Planned` under `EDGE-ISO-19`).** Verification reads from the authorized producer path under the [assigned workspace boundary](execution-isolation.md#commands-and-independent-authorities). Replaying a verification receipt cannot grant a new writable path or replace a sealed revision.

The diagram shows how Web rehydrates declared paths from pinned `flow_revisions` and invokes `verifyWorkspaceOutputs` on the owning supervisor without touching the workspace filesystem.

```mermaid
sequenceDiagram
    participant R as Runner Graph (Web)
    participant C as Verification Control (Web)
    participant PG as PostgreSQL
    participant T as Transport (L/D/W/H)
    participant S as Workload Supervisor
    participant CR as Native Confined Reader

    R->>C: verifyDeclaredOutputs(attemptId, mode, promptOrdinal)
    C->>PG: Verify host_owned, active assignment, no Stop/cancel, driver claim, load pinned flow_revisions
    C->>PG: Persist pendingVerification (deterministic commandId, requestDigest)
    C->>T: POST /v1/workspaces/:id/output-verifications
    T->>S: Authenticated fenced request (deduped by in-flight map & command_receipts)
    S->>S: Verify workspace handle, generation, assignmentEpoch, storeId, file_roots witness
    loop Each declared file (1..13)
        S->>CR: readConfinedWorkspaceFile (exit codes 1-10)
        CR-->>S: Verified bytes/sha256 or typed failure exit code
        opt mode=verify and fresh valid file
            S->>S: sealWorkspaceOutput (or reuse matching priorCandidate)
        end
    end
    S->>S: Record durable command_receipts entry
    S-->>T: 200 OK (entries[], replayed)
    T-->>R: Authoritative entry statuses
```

### Subcontracts

#### Native confined-reader exit code mapping

`deploy/maister-confined-read.c` and `deploy/windows/confined_read_windows.go` are reused without modification. `supervisor/src/prompt-confinement.ts` exposes an internal typed failure reason while preserving `invalidFileRefError()` for default callers (`workspace_file_ref` and `readStableWorktreeFile`):

| Exit code | Native token | Verification `status` | Recoverable? |
| --- | --- | --- | --- |
| `1` | `EXIT_INVALID_ARGS` | HTTP `400 PRECONDITION` (`invalid_request`) | No |
| `2` | `EXIT_NOT_FOUND` | `missing` | Yes |
| `3` | `EXIT_SYMLINK` | `symlink_or_escape` | No |
| `4` | `EXIT_NOT_REGULAR` | `not_regular_file` | No |
| `5` | `EXIT_HARDLINK` | `hardlink_anomaly` | No |
| `6` | `EXIT_TOO_LARGE` | `too_large` | Yes |
| `7` | `EXIT_ROOT_CHANGED` | `workspace_root_unverified` | No |
| `8` | `EXIT_FILE_CHANGED` | `changed_during_read` | No |
| `9` | `EXIT_ACCESS` | `unreadable` | No |
| `10` | `EXIT_IO` | `unreadable` | No |

#### Structured logging contract

Uses existing `pino` loggers governed by `LOG_LEVEL` (default `info`). Never log absolute host paths, file contents, raw bytes, or credentials.

| Event / Site | Level | Required safe correlation fields |
| --- | --- | --- |
| `output_repair.baseline_captured` | `INFO` | `runId`, `nodeId`, `nodeAttemptId`, `fileCount`, `workspaceGeneration`, `assignmentId`, `transport` |
| `supervisor.output_verification.completed` | `INFO` | `runId`, `assignmentId`, `assignmentEpoch`, `mode`, `fileCount`, `sealedCount`, `statusCounts`, `durationMs`, `replayed` |
| `output_repair.artifacts_promoted`, `output_repair.artifacts_retained_failed` | `INFO` | `runId`, `nodeId`, `nodeAttemptId`, `count`, `validity` |
| Per-file verification, placement demand, `sealOutputRevision` outcome, artifact transition | `DEBUG` | `flowRefId`, `requiredCapabilities`, `hostKind`, `artifactId`, `status`, `sizeBytes`, `objectId`, `revisionObjectId`, `transition` (`new \| unchanged_candidate \| replaced \| disappeared`), `durationMs` |
| Placement refusal, unsafe evidence, fence/digest rejection, `plan_review` missing/invalid | `WARN` | `runId`, `executionHostId`, `missingCapability`, `commandId`, `reason`, `artifactId`, `status` |
| Baseline failure/fence, `storage_unavailable` (`503`) | `ERROR` | `runId`, `assignmentId`, `commandId`, `objectId`, `errorCode` |

### Interrupted verification

If the transport loses a response, recheck the driver, assignment, store,
workspace generation and persisted verification identity before one
immediate replay. Send the same command ID and request digest. A refusal,
invalid response or stale owner does not authorize another read.

If the reply is still unknown, leave the attempt running. A pending
baseline blocks the first prompt. A pending post-turn check preserves
the completed action and its original session owner. The next authorized
Flow driver resumes the same attempt and checks the retained digest
before contacting the host. It must recover the original receipt before
classifying an output, charging a repair turn or promoting an artifact.
The recovered receipt identifies the sealed bytes even if the workspace
changed after the original read. When the receipt reports a missing file,
preserve a matching live session for its authorized correction. An unknown
outcome never authorizes a new session.

## Expectations

- **AOV-01:** `runtime/execution-host-operations.json` registers `verifyWorkspaceOutputs` (`85 → 86`, `<= MAX_HOST_OPERATIONS = 128`) and `workloadVariants.verifyWorkspaceOutputs = { token: "session.output-verification.v1", required: true }`; `intersectOperations` drops the method when the token is absent; and `compileOperationDemand` / `retainedOperationDemand` (expanded to `ai_coding | judge | orchestrator`) plus `capability-decision.ts` refuse older `L`/`D`/`W`/`H` hosts lacking the token for Flows with AI `produces[].path` or `plan_review` repair.
- **AOV-02:** `POST /v1/workspaces/:id/output-verifications` (mounted in `supervisor/src/workspace-prepare-api.ts` with in-flight deduplication and SQLite v29 `command_receipts`) reads exclusively through `readConfinedWorkspaceFile` and `verifyWorkspaceFileRoot`, preserves `invalidFileRefError()` for default callers, seals fresh valid files via `sealWorkspaceOutput` (`source.workspaceDeclaredOutput`), and replays matching `commandId` receipts idempotently without re-reading the workspace.
- **AOV-03:** `web/lib/execution-host/workspace-output-verification-control.ts` enforces `host_owned`, `removedAt IS NULL`, active assignment, `addressedStopRequestedAt IS NULL`, `companyCancellationIntent IS NULL`, `assertFlowDriverClaim`, and `requireAppliedProjectBinding`, derives declared files strictly from pinned `flow_revisions`, operates identically across `L`, `D`, `W`, and `H` (including `sourceKind === "remote"` with zero `local_direct` fallback and zero Web `fs` calls), and is qualified across physical multi-host topologies (`QL-AOV-03`).
- **AOV-04:** When multiple declared files are missing or invalid (e.g., 2 of 3 or 0 of 3 present), or when file deficiencies occur alongside structured-output deficiencies, MAIster emits one consolidated corrective request listing all independently detectable deficiencies, preserves valid files, and re-validates the complete set before advancing.
- **AOV-05:** `verifyWorkspaceOutputs(mode: "baseline")` runs before turn 0 (with `discardBytes: true, computeSha256: true`) and never runs after the action starts. In `mode: "verify"`, a file is fresh only when absent in baseline, when its `sha256` differs from `baselineSha256`, or when it matches an already-sealed `priorCandidate` from the same attempt; byte-identical regeneration or reversion returns `stale_unchanged`.
- **AOV-06:** `allow_empty` defaults to `true` (0-byte `eot2` proofs signing JSON `null` without `Range`/`Content-Range` and binary files are valid); `allow_empty: false` checks `sizeBytes > 0` strictly without whitespace trimming; outbound sealed uploads support multi-window transfer up to 25 MiB across `<= 8 MiB` windows; and `required_sections` verifies declared Markdown headings on valid UTF-8 text files (`file_missing_sections` / `file_invalid_encoding`).
- **AOV-07:** `POST /v1/sessions` accepts optional `sealMode: "fail_fast" | "report_all"` (default `"fail_fast"`). Under `"report_all"`, prompt completion emits `runtimeObjectOutcomes` without aborting on the first missing predeclared object; `sealOutputRevision` seals a new immutable `revisionObjectId = deterministicUuid(object.id, commandId)` when an already-`available` `plan_review` object's `producerPath` bytes change (leaving the old `objectId` intact) and returns `already_sealed` when unchanged; and `planReviewOutputBindings` includes `promptOrdinal` in its UUIDv5 seed for Tier 2 sessions.
- **AOV-08:** Sealed candidate artifacts are staged in `output_repair.rounds[r].verifiedArtifacts` between rounds; neither `recordFiles("current")` nor `recordFiles("failed")` executes mid-repair (preserving any earlier attempt's `current` artifacts until terminal closure). Once every declared output passes, `recordFiles("current")` + `assertRuntimeObjectsReferenceable` + `assertFlowDriverCommit` promote the complete set atomically before `pre_finish.gates`.
- **AOV-09:** `validateArtifacts` permits workspace-backed AI `output.produces[].path` (`root: "workspace"`, up to `WORKSPACE_MAX_ARTIFACTS = 13`) at `compat.engine_min >= "3.18.0"`, keeps `visual_evidence` items on `retainAddressedVisualOutput` (excluded from `verifyWorkspaceOutputs` and auto-repair in v1), and preserves existing `cli`/`check` `root: "attempt"` sealing behavior unchanged.

## Edge cases

- **EDGE-AOV-01:** Every repair round re-verifies all declared files. A previously valid candidate that is deleted before a later round completes is reported as `file_disappeared`; a replaced file receives a fresh seal; a file reverted to `baselineSha256` is reported as `file_stale_unchanged`.
- **EDGE-AOV-02:** Unsafe or inaccessible confined-reader exit codes (`3` `symlink_or_escape`, `4` `not_regular_file`, `5` `hardlink_anomaly`, `7` `workspace_root_unverified`, `8` `changed_during_read`, `9/10` `unreadable`) and `503 EXECUTOR_UNAVAILABLE` (`runtime_storage_unavailable` / `evidence_storage_unavailable`) fail closed and never enter automatic agent repair; Windows native helper exit codes are qualified in Windows CI (`QL-EDGE-AOV-02`).
- **EDGE-AOV-03:** Pre-v29 upgraded supervisor workspaces whose `workspaces.file_roots` is `NULL` fail closed with `workspace_root_unverified`; the supervisor never backfills a root witness during verification.
- **EDGE-AOV-04:** A stale `assignmentEpoch`, wrong `assignmentId`, mismatched `storeId`, mismatched `workspaceGeneration`, or absent/released workspace (`404 workspace_released`) fails closed (`409 FENCED` on the supervisor wire, mapped to Web `MaisterError("CONFLICT")` with `assignment_fenced` / `workspace_fenced`) without reading or sealing files and without entering repair.
- **EDGE-AOV-05:** Manifest compilation rejects `produces[].path` on `workspace: "none"` Flows, invalid/non-public paths (via `isLiteralRepositoryPath` + `isPublicChangePath`), case-insensitive duplicate `produces[].path` (`normalized.toLowerCase()`), more than `WORKSPACE_MAX_ARTIFACTS = 13` AI file outputs, `required_sections` without `path` or on `visual_evidence`, `root: "attempt"` on AI nodes, and `root: "workspace"` on `cli`/`check` with `CONFIG`. Legacy non-`host_owned` local worktrees without a host workspace handle fail closed at runtime with `PRECONDITION` (`workspace_host_owned_required`) instead of reading via Web `fs`.
- **EDGE-AOV-06:** Reusing a `commandId` with a different canonical `requestDigest` returns `409 CONFLICT` (`command_digest_mismatch`). A mixed verification response containing both recoverable statuses (e.g., `missing`) and any non-recoverable status (e.g., `symlink_or_escape` or `storage_unavailable`) aborts automatic repair and fails closed.

## Linked artifacts

- [ADR-252](../decisions/adr-252.md) · [ADR-166](../decisions/adr-166.md) · [ADR-245](../decisions/adr-245.md) · [ADR-246](../decisions/adr-246.md)
- [AI output repair traceability](ai-output-repair-traceability.md)
- [AI output repair ERD](../db/ai-output-repair.md) · [Consolidated ERD](../db/erd.dbml)
- [Implementation plan](../../.ai-factory/plans/ai_output_repair_plan.md)
- [AI output repair](ai-output-repair.md) · [Remote project channel parity](remote-project-channel-parity.md) · [Execution runtime objects](execution-runtime-objects.md) · [Artifacts](artifacts.md)
- [Supervisor OpenAPI](../api/supervisor.openapi.yaml) · [Channel OpenAPI](../api/execution-host-channel.openapi.yaml) · [Channel AsyncAPI](../api/async/execution-host-channel.asyncapi.yaml)
