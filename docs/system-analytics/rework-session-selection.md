# Rework session selection

**Status:** Implemented ([ADR-252](../decisions/adr-252.md)). The [traceability matrix](ai-output-repair-traceability.md) maps every requirement and edge case to its enforcing tasks and primary tests.

## Purpose

Define session selection, target-session eligibility inspection, opt-in full rework (`fresh-attempt`), Human Gate rework controls, Run UI output-repair visibility, and Flow Studio authoring for MAIster Flow runs, preserving explicit author intent and backward compatibility with existing Flow packages while integrating safely with `host_owned` workspaces, Gate Chat rollbacks, and external/MCP surfaces.

## Domain entities

- **Target session eligibility** (`reworkTargets[]` from `web/lib/runs/rework-session-eligibility.ts`): server-derived projection per allowed rework target containing `targetNodeId`, `allowedWorkspacePolicies`, `resolvedSessionPolicy`, `policySource` (`rework-transition | node | flow-defaults | engine-default`), `sessionLocked`, `allowSessionOverride`, `defaultSessionPolicyByWorkspace`, `eligibility` (`{ eligible, reason, hint?, sourceNodeId?, sourceSessionName? }`), and `hasVerifiedCheckpoint`. Never exposes raw `acpSessionId` secrets or absolute host paths.
- **Rework session policy override** (`hitl_requests.session_policy`, `text`, migration `0544`): nullable column constrained to `'resume' | 'new_session'`, persisted when a human responder submits a rework decision and revalidated at execution time.
- **Confirmation fingerprint** (`confirmationFingerprint`, lowercase 64-hex SHA-256): returned by `POST review-feedback-preview` and binding `getWorkspaceReviewFingerprint` plus `verifiedAttemptCheckpoint` (on `host_owned`), `targetNodeId`, `workspacePolicy`, `sessionPolicy`, and `eligibility.reason`.
- **Full rework (`fresh-attempt`)**: destructive rework mode offered strictly when `rework.workspacePolicies` explicitly lists `"fresh-attempt"`. Restores the latest executable attempt's `snapshot^` via `verifiedAttemptCheckpoint`, filters the target node's prior attempts out of `reduceLedger`, marks its prior `current` artifacts `stale`/`superseded`, and locks `sessionPolicy` to `new_session`.
- **Public run-timeline attempt projection** (`getRunTimeline`, `web/lib/queries/run.ts`): exposes `workspacePolicy`, `sessionPolicy`, `sessionFallback`, `checkpointRef`, `actionPromptOrdinal`, and `outputRepair` while strictly omitting `outputRepairSnapshot`.

## State machine

The diagram shows how an operator previews a Human Gate rework decision, confirms workspace and session policies against a host-backed fingerprint, and how the runner revalidates eligibility before dispatching the reworked target attempt.

```mermaid
stateDiagram-v2
    [*] --> GateOpen : "human review HITL awaiting response"
    GateOpen --> Previewed : "POST review-feedback-preview computes eligibility and fingerprint"
    Previewed --> Previewed : "operator changes workspacePolicy or sessionPolicy"
    Previewed --> Rejected409 : "stale fingerprint, locked policy, or live Gate Chat"
    Rejected409 --> Previewed : "UI refreshes preview"
    Previewed --> Answered : "POST respond claims decision and session_policy"
    Answered --> Answered : "identical replay returns 200 before fingerprint check"
    Answered --> RunnerRevalidate : "runner enters rework target"
    RunnerRevalidate --> FreshAttempt : "workspacePolicy=fresh-attempt"
    RunnerRevalidate --> ResumedSession : "effective resume and still eligible"
    RunnerRevalidate --> DowngradedFresh : "effective resume but now ineligible (sessionFallback=true)"
    RunnerRevalidate --> NewSession : "effective new_session"
    FreshAttempt --> [*] : "restore snapshot^, filter reduceLedger, start new_session"
    ResumedSession --> [*] : "resume target or shared named session"
    DowngradedFresh --> [*] : "start new_session with WARN log"
    NewSession --> [*] : "start new_session"
```

## Process flows

**Partially implemented under [ADR-253](../decisions/adr-253.md) (full rework host verification remains `Planned` under `EDGE-ISO-19`).** Choosing a fresh process for rework requires a new [application witness](execution-isolation.md#lost-reply-checkpoint-and-re-entry). The choice cannot remove the admitted requirement or release the previous process obligation.

The diagram shows the session-selection and confirmation interaction across Human Gate UI, Web API (or external/MCP), supervisor review fingerprint, and graph runner.

```mermaid
sequenceDiagram
    actor U as Operator
    participant UI as Human Gate UI
    participant API as Web / Ext API
    participant E as Eligibility Resolver
    participant S as Supervisor (host_owned)
    participant RG as Runner Graph

    U->>UI: Choose rework and workspacePolicy
    UI->>API: POST .../review-feedback-preview (workspacePolicy, sessionPolicy)
    API->>E: resolveReworkTargets(run, hitlRequest, graph)
    API->>S: GET /v1/workspaces/:id/review-fingerprint
    S-->>API: Workspace fingerprint
    API-->>UI: 200 reworkTargets[] + confirmationFingerprint
    U->>UI: Confirm (destructive dialog if workspacePolicy != keep)
    UI->>API: POST .../respond (response.sessionPolicy, confirmationFingerprint)
    API->>API: Check same-payload idempotency BEFORE fingerprint check
    API->>API: requireNoLiveGateChatTurn & validate policy/checkpoint/fingerprint
    API-->>UI: 200 OK (echoed sessionPolicy, workspacePolicy)
    RG->>E: Revalidate eligibility at execution time
    RG->>S: applyGraphWorkspacePolicy (if rewind or fresh-attempt)
    RG->>RG: Filter reduceLedger (if fresh-attempt) & launch target attempt
```

### Subcontracts

#### Precedence and workspace-policy interaction

| Workspace policy | Effective 4-level policy | Target eligible? | Interactive UI default | Omitted API/MCP caller | Override allowed? |
| --- | --- | --- | --- | --- | --- |
| `keep` | `resume` | Yes | `resume` | `resume` | Continue / Start new |
| `keep` | `resume` | No | `new_session` | `new_session` | Locked + reason badge |
| `keep` | Explicit `new_session` | Any | `new_session` | `new_session` | Locked unless `allow_session_override: true` and eligible |
| `rewind-to-node-checkpoint` | `resume` | Yes | `new_session` | `new_session` (`engine_min >= 3.18.0`); legacy (`< 3.18.0`) | Start new / Continue (stale-context warning) |
| `rewind-to-node-checkpoint` | `new_session` or ineligible | Any / No | `new_session` | `new_session` | Locked (unless override and eligible) |
| `fresh-attempt` (only if listed) | Any | Any | `new_session` | `new_session` | Always locked to `new_session` |

#### Structured logging contract

Uses existing `pino` loggers governed by `LOG_LEVEL` (default `info`). Never emit raw `acpSessionId` secrets, console secrets in client components, raw prompt bodies, or `outputRepairSnapshot`.

| Event / Site | Level | Required safe correlation fields |
| --- | --- | --- |
| `hitl.rework_session_selected` | `INFO` | `runId`, `hitlRequestId`, `targetNodeId`, `workspacePolicy`, `sessionPolicy`, `policySource`, `fullRework` |
| Compatibility suite summary | `INFO` | `flowsValidated`, `skippedExternal`, `durationMs` |
| `hitl.rework_eligibility.resolved`, idempotent replay, `getRunTimeline`, `transcript-page`, `authored-lint` | `DEBUG` | `runId`, `hitlRequestId`, `targetNodeId`, `eligible`, `reason`, `resolvedPolicy`, `source`, `locked`, `attemptCount`, `hasOutputRepair`, `diagnosticCount`, `errorCodes` |
| Missing runner metadata, runtime session downgrade, `409` stale fingerprint, client-to-server lint drift | `WARN` | `runId`, `hitlRequestId`, `targetNodeId`, `reason`, `sessionFallback` |
| Persistence / internal resolution failure | `ERROR` | `runId`, `hitlRequestId`, `errorCode` |

## Expectations

- **RWS-01:** Session policy resolution preserves the existing 4-level precedence (`rework` transition → target node → Flow `defaults` → engine default `resume`). Explicit `new_session` stays locked unless `rework.allow_session_override: true` (`engine_min >= "3.18.0"`) and the target session is eligible; `keep` with an eligible target defaults to `resume`.
- **RWS-02:** `web/lib/runs/rework-session-eligibility.ts` powers `POST /api/runs/{runId}/hitl/{hitlRequestId}/review-feedback-preview` and `POST /api/v1/ext/runs/{runId}/hitl/{hitlRequestId}/review-feedback-preview` (both strictly POST-only with server-derived locators and existing RBAC enforced before lookup), returning `reworkTargets[]` and `confirmationFingerprint` backed by `getWorkspaceReviewFingerprint` and `verifiedAttemptCheckpoint` on `host_owned` without Web Git access.
- **RWS-03:** `sessionPolicy` and `confirmationFingerprint` are validated and forwarded consistently across `hitl-validate.ts`, `web/lib/services/hitl.ts` (persisting `hitl_requests.session_policy`), web and external `/respond`, MCP `hitl_review_preview` / `hitl_respond` (`mcp/src/tools.ts`), and `web/lib/librarian/card-decisions.ts`.
- **RWS-04:** `fresh-attempt` ("Full rework") is offered strictly when `rework.workspacePolicies` lists `"fresh-attempt"`. Executing it invokes `workspace.restore` with `policy: "fresh-attempt"` against `verifiedAttemptCheckpoint` (latest executable attempt's `snapshot^`, clean `baseTree`), filters the target node's prior attempts out of `reduceLedger` while retaining earlier nodes and `commentsVar`, marks the target's prior `current` artifacts `stale`/`superseded`, and locks `sessionPolicy` to `new_session`.
- **RWS-05:** On `rewind-to-node-checkpoint`, interactive UI always pre-selects and submits `new_session`; non-interactive API/MCP callers omitting `sessionPolicy` keep legacy 4-level resolution when `compat.engine_min < "3.18.0"` and default to `new_session` when `compat.engine_min >= "3.18.0"`.
- **RWS-06:** Human Gate rework UI (`run-hitl-response.tsx`, `hitl-decision-controls.tsx`, `hitl-panel.tsx`, `hitl-card.tsx`, `hitl-task-card.tsx`) replaces hardcoded `workspacePolicies[0]` with workspace and conditional session pickers, lock/ineligibility badges (`aria-describedby`), stale-context warning on `rewind` + `resume`, "Full rework — discards changes since the last attempt of `<target>`" copy for `fresh-attempt`, and fingerprint-bound destructive confirmation that refreshes preview on `409`.
- **RWS-07:** `getRunTimeline` exposes `workspacePolicy`, `sessionPolicy`, `sessionFallback`, `checkpointRef`, `actionPromptOrdinal`, and `outputRepair` while strictly omitting `outputRepairSnapshot`; `GET /api/runs/{runId}/transcript` accepts optional `attemptId` validated to belong to `runId`; and Run UI renders `Repair 1 of 2` (`aria-live="polite"`), expandable repair history, and transcript corrective-turn badges over `RunWorkbenchStreamProvider` with zero client polling and no `Failed` flash on successful repair.
- **RWS-08:** Flow Studio (`node-side-form.tsx`, `flow-metadata-form.tsx`, `web/lib/flows/editor/*`, `authored-lint.ts`) supports sparse YAML round-tripping for `output.repair`, `output.changes`, AI `output.produces` (`path`, `allow_empty`, `required_sections` when `engine_min >= 3.18.0`), `session_policy`, `allow_session_override`, and `defaults.*` without mutating `< 3.18.0` manifests; EN/RU keys match in `web/messages/{en,ru}.json`; `web/i18n/client-namespaces.ts` stays minimal; and keyboard/ARIA controls remain accessible.
- **RWS-09:** All bundled fixtures (`web/test-fixtures/*`) and all 49 `maister-plugins` manifests (when `MAISTER_PLUGINS_DIR` is set) remain valid and backward-compatible without rewriting deliberate `new_session` transitions.

## Edge cases

- **EDGE-RWS-01:** A first-time visit to a rework target (such as `fix`) returns `eligible: false, reason: "no_prior_session"` and cannot inherit the `implement`, `reviewer`, or `host_owned` Gate Chat conversation.
- **EDGE-RWS-02:** Named sessions (`sessions:`) preserve their declared ownership; a `context_exhausted` session returns `eligible: false, reason: "context_exhausted"` and cannot be resumed, whereas `max_output_tokens` remains eligible with `hint: "previous_turn_hit_output_token_limit"`.
- **EDGE-RWS-03:** Adapters without `session/resume` support (such as `gemini`) return `eligible: false, reason: "adapter_unsupported"`; incompatible runner snapshots return `runner_incompatible`. If eligibility is lost between preview/respond and execution time, the runner downgrades to `new_session`, sets `sessionFallback: true`, and emits a `WARN` log.
- **EDGE-RWS-04:** Same-payload idempotent replay of `POST .../respond` returns `200 OK` because idempotency is evaluated **before** `requireReviewPreviewFingerprints`. A changed payload on an already-answered HITL, a stale `confirmationFingerprint` (`stale_review_preview_fingerprint`), or requesting `resume` when locked to `new_session` (`session_policy_locked`) returns `409 CONFLICT`. Expired/superseded HITL rows return `410 GONE`.
- **EDGE-RWS-05:** While a Gate Chat turn is pending (including a `"deferred_terminal"` turn whose rollback deferred) or `workspaces.gitRecoveryClaim->'recovery'->>'claimId' = hitlRequestId`, `requireNoLiveGateChatTurn` refuses preview/respond with `409 CONFLICT`. On `host_owned`, submitting `workspacePolicy !== "keep"` without a retained `verifiedAttemptCheckpoint` fails closed with `workspace_checkpoint_unknown`.
- **EDGE-RWS-06:** Submitting `fresh-attempt` when not declared in `rework.workspacePolicies` is rejected (`PRECONDITION`). Compiling a prompt that references `{{ steps.<target>.* }}` on a `fresh-attempt`-capable target is rejected/flagged at compile time so `renderStrict` cannot fail unexpectedly at runtime.

## Linked artifacts

- [ADR-252](../decisions/adr-252.md) · [ADR-081](../decisions/adr-081.md) · [ADR-114](../decisions/adr-114.md) · [ADR-215](../decisions/adr-215.md)
- [AI output repair traceability](ai-output-repair-traceability.md)
- [AI output repair ERD](../db/ai-output-repair.md) · [Consolidated ERD](../db/erd.dbml)
- [Implementation plan](../../.ai-factory/plans/ai_output_repair_plan.md)
- [AI output repair](ai-output-repair.md) · [HITL](hitl.md) · [Sessions](sessions.md) · [Flow Studio](flow-studio.md) · [Client messages](client-messages.md)
- [Web OpenAPI](../api/web.openapi.yaml) · [External operations OpenAPI](../api/external/operations.openapi.yaml) · [Web Runs AsyncAPI](../api/async/web-runs.asyncapi.yaml)
