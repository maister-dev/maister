# Failed and Crashed Flow Node Rework Claim — handoff round-trip + gates-only completion (ADR-228)

Status: **Implemented (ADR-228; amends ADR-160).** All `REQ-FC1..REQ-FC18` and `AC-FC1..AC-FC22` verified green.
Date: 2026-11-29
Branch: `extend_rework_claim_nodes`

## Purpose

[ADR-160](../../docs/decisions/adr-160.md) introduced rework claim (`Review → HumanWorking → Running`) solely for finished `Review` runs. When a top-level project Flow run terminates in `Failed` (including after `rework.maxLoops` exhaustion) or `Crashed` (explicitly including `discard-only` crashes with an open `Running` attempt on `ai_coding | cli | check`), an operator currently has no way to take the existing worktree into `HumanWorking`, fix code locally or via a handoff branch, and either:

- **`restart_node`**: re-run the failed/crashed anchor node (`ai_coding | cli | check`) over the human's commits without checkpoint rewind, OR
- **`complete_node`** (`ai_coding` only, when `output.result.required !== true` and `decide.from` does not read `output.*`): record human completion (`summary` → `stdout`, worktree `output.produces` files captured and staged), run `pre_finish.gates` with zero ACP agent spawn and zero worktree capability materialization (or settle directly to `Review` / advance downstream if there are no `pre_finish.gates`).

This spec extends ADR-160's existing `/api/runs/{runId}/rework-claim/{claim,return,release}` endpoints, adds durable `workspaces.handoff_*` persistence on `POST /api/runs/{runId}/handoff-branch`, adds migration `0419_rework_claim_failed_crashed`, and introduces zero new `runs.status` values, zero new `MaisterErrorCode` values, zero new `domain_events.kind` values, and zero new environment variables.

## Scope source

- Plan: [`../plans/extend_rework_claim_nodes.md`](../plans/extend_rework_claim_nodes.md)
- Precedent spec: [`run-continuation-controls.spec.md`](run-continuation-controls.spec.md)
- ADRs: [ADR-228](../../docs/decisions/adr-228.md) and [ADR-160](../../docs/decisions/adr-160.md) in [`docs/decisions.md`](../../docs/decisions.md)
- Analytics: [`docs/system-analytics/run-continuation.md`](../../docs/system-analytics/run-continuation.md), [`manual-takeover.md`](../../docs/system-analytics/manual-takeover.md), [`workbench-git.md`](../../docs/system-analytics/workbench-git.md)

## Verified baseline (read before implementing)

All 18 baseline anchors (**A1–A18**) verified against `HEAD` of `extend_rework_claim_nodes` shape this contract:

- **A1–A4 (`task_launch_intents` reservation fences)**:
  - `A1` (`web/lib/db/migrations/0224_task_launch_dispatch_receipt.sql:67-80`): `runs_task_launch_execution_reservation` (`BEFORE UPDATE OF status ON runs`) requires `task_launch_intents.state = 'run_bound'` before `runs.status` transitions `Failed | Crashed → HumanWorking`.
  - `A2` (`web/lib/db/migrations/0366_failed_flow_node_restart.sql:59-67`): `guard_task_launch_intent()` currently allows `settled → run_bound` for `OLD.terminal_outcome = 'Crashed'`, and for `OLD.terminal_outcome = 'Failed'` only when an active `placement_reason = 'node_restart'` exists. Migration `0419` extends this trigger to also admit an open `failed_rework_claim` row on a `Failed` top-level project Flow.
  - `A3` (`web/lib/db/migrations/0224_task_launch_dispatch_receipt.sql:42-65`): `runs_settle_task_launch` (`AFTER UPDATE OF status ON runs DEFERRABLE INITIALLY DEFERRED`) automatically settles `task_launch_intents` from `run_bound → settled` with `terminal_outcome = NEW.status` when `runs.status` transitions to `Failed | Crashed | Done | Abandoned`. Release (`HumanWorking → Failed | Crashed`) gets this automatically at commit.
  - `A4` (`web/lib/db/migrations/0225_task_launch_agent_preparation.sql:557-591`): `guard_task_launch_shared_reservation()` blocks legacy runs (`task_launch_intent_id IS NULL`) transitioning into `HumanWorking` if an active `task_launch_intents` row already owns the task (`23514`, constraint `task_launch_shared_reservation`).
- **A5 (`tasks.status` invariance)**: `tasks.status` stays `InFlight` when a Flow run fails (`web/lib/board.ts:67-111`, `web/lib/runs/recover.ts`); the board derives the `Backlog` column dynamically from latest run status `Failed`, while `task_launch_intents` is the real launch reservation fence. Claim and Release do NOT mutate `tasks.status`.
- **A6–A7 (`workspaces` handoff & GC TTL)**:
  - `A6` (`web/lib/db/schema.ts:6166-6397`, `web/lib/workbench-lifecycle/service.ts:1714-1750`): `workspaces` stores `published_branch` / `published_remote` / `published_at` (with `workspaces_published_shape_check`) and currently has no handoff columns; `createWorkbenchHandoffBranch` clears its transient lifecycle claim on `"done"` without persisting branch/remote metadata.
  - `A7` (`web/lib/gc/workspace-gc.ts:296-306`, `web/lib/runs/run-status-sets.ts:35-38`): `workspaces.scheduled_removal_at` is `NULL` on ordinary `Failed` flow runs; retention GC includes `Failed` via `WORKTREE_TTL_RUN_STATUSES` with fallback `COALESCE(scheduled_removal_at, runs.ended_at + gcAgeDays())`. `HumanWorking` is excluded from `WORKTREE_TTL_RUN_STATUSES`; clearing `scheduled_removal_at = NULL` on Claim also clears any prior GC retry/reattach timestamp.
- **A8–A11 (ledger, capability materialization & context reduction)**:
  - `A8` (`web/lib/db/schema.ts:7118,7228-7231`): `node_attempts.decision` is plain nullable `text` with no DB CHECK; `node_attempts_action_completion_check` validates `{ version: 1, promptOrdinal: action_prompt_ordinal, result: { ok: boolean, ... }, originalOutput: {...} }` and permits additional metadata fields (`source: "human_rework"`).
  - `A9` (`web/lib/flows/graph/runner-graph.ts:4166-4383`): `runner-graph.ts` calls `materializeNodeCapabilities` (`:4166-4320`) before `if (completedAction)` (`:4338`). Leaving that unchanged on a `human_rework` gates-only attempt would write `.claude/settings.local.json` into the clean worktree and call `admin.diagnostics()` before `command_check` / `must_not_touch` gates run.
  - `A10` (`web/lib/flows/graph/gates-exec.ts:948-1027`): `legacyMutationEvidence` for `must_touch`/`must_not_touch` gates reads `startHead` from `readNodeStartHead(runDir, node.id)` (falling back to `cumulative.base`) and reads `ctx.restrictionPaths` — it does not require `workspaceCheckpointRef` or worktree capability materialization.
  - `A11` (`web/lib/flows/context.ts:34-57`): `reduceLedger` implements highest-attempt-wins per `nodeId` across all `node_attempts` rows and maps `steps[nodeId].output = truncateOutput(na.stdout, cap)`. Storing human `summary` on `stdout` exposes it automatically as `steps.<nodeId>.output`.
- **A12–A18 (takeover, sweep, queries, webhooks & test/i18n wiring)**:
  - `A12` (`web/lib/flows/graph/ledger.ts:555-604`): `claimTakeover` (`:578-588`) currently omits `reworkBaseline` (inserting `NULL`), silently resetting a prior `rework.resetTargets` baseline to `0`.
  - `A13` (`web/lib/runs/resume-recovery.ts:430-520`): `fetchStrandedTakeoverRuns` (`:444-520`) requires `staleGates.length > 0`, scans all historical takeover rows instead of latest-per-run, and filters `freshReentry` by `node_id = current_step_id` (risking false positives after multi-hop progress).
  - `A14` (`web/app/api/runs/[runId]/takeover/return/route.ts:250-290`): does NOT check `active.decision`, leaving a cross-route bypass if called on a rework claim.
  - `A15` (`web/lib/queries/board.ts:690-715`, `web/lib/queries/work-table.ts:281-308`): filter active `HumanWorking` owner queries by `eq(nodeAttempts.nodeType, "human")`, hiding the owner for claims anchored on `ai_coding | cli | check`.
  - `A16` (`web/app/api/runs/[runId]/abandon/route.ts:194-216`): already handles `HumanWorking` via `releaseHumanWorking` → `markAbandoned` (closing the claim row and settling `task_launch_intents` via `runs_settle_task_launch`).
  - `A17` (`docs/api/async/outbound-webhooks.asyncapi.yaml:590-644`, `web/lib/db/schema.ts:10710-10713`): `outbound-webhooks.asyncapi.yaml` sets `additionalProperties: false` on `DataRunReworkClaimed` and `DataRunReworkReturned`; `domain_events_kind_check` already includes `run.rework_claimed` and `run.rework_returned`.
  - `A18` (`web/vitest.workspace.ts:27-77`, `web/i18n/client-namespaces.ts:15-63`): `vitest.workspace.ts` already globs `lib/**/*.test.ts`, `components/**/*.test.ts`, `app/**/__tests__/**/*.test.ts` (`unit`) and `lib/**/*.integration.test.ts`, `app/**/*.integration.test.ts` (`integration`); `CLIENT_NAMESPACES` already includes `"runContinuation"`, `"run"`, `"checkoutContext"`, and `"apiErrors"`.

---

## Requirements — Failed & Crashed Rework Claim (REQ-FC1..REQ-FC18)

| ID | Requirement (normative) | Enforcement Point |
| --- | --- | --- |
| **REQ-FC1** | `assertReworkClaimEligible` MUST be a strict allow-list admitting `runs.status ∈ {"Review", "Failed", "Crashed"}` ONLY when `run_kind='flow'`, `company_id IS NULL`, `parent_run_id IS NULL`, `agent_kind IS NULL`, `workspace_mode <> 'shared'`, not launched evaluation lineage, not in `specialist_run_links`, `projects.archived_at IS NULL`, `workspace` exists with `removed_at IS NULL AND archived_at IS NULL`, local `worktreePath` present (`ownership_kind = 'legacy_path'`), and `!workbenchClaimHoldsTree(workspace)`. Every check MUST be re-verified inside the Claim transaction under row locks. | `rework-claim.ts` + Claim tx (`FOR UPDATE`) |
| **REQ-FC2** | For `Failed` / `Crashed` claims (explicitly including `discard-only` crashes), the anchor attempt MUST be the latest `owner_user_id IS NULL` attempt (`started_at DESC, attempt DESC, id DESC`) with `status = 'Failed'` or (`status = 'Running' AND ended_at IS NULL`), whose `node_type ∈ {"ai_coding", "cli", "check"}` and matches the pinned compiled graph node. | `resolveFailedOrCrashedClaimAnchor` + Claim tx |
| **REQ-FC3** | Claim on a `Crashed` run MUST verify execution-host quiescence pre-tx (`localHost` reachable AND `hosts.inventoryForRun(runId)` contains zero `status === 'live'` sessions). Unreachable host → `503 EXECUTOR_UNAVAILABLE`; live session → `409 CONFLICT { details.reason: "execution_host_not_quiescent" }`. | `rework-claim-service.ts` pre-tx |
| **REQ-FC4** | Claim on `Failed` / `Crashed` MUST run `assertInteractiveLaunchOrigin(req)`, `requireProjectAction(projectId, "recoverRun")`, and `prepareTaskLaunchRecovery(tx, runId, authority, originStatus)` inside the Claim transaction after `takeSchedulerLock(tx)` so a stale Run NEVER usurps a newer task launch reservation (`409 CONFLICT launch_recovery_conflict` / `409 PRECONDITION launch_recovery_unresumable`). Migration `0419` MUST extend `guard_task_launch_intent()` to admit `settled → run_bound` from `Failed` when an open `failed_rework_claim` row exists; legacy runs catch `23514 task_launch_shared_reservation` → `409 CONFLICT`. | Claim route + `guard_task_launch_intent()` (`0419`) + `prepareTaskLaunchRecovery` |
| **REQ-FC5** | Claim MUST re-check `countLiveRuns(tx, "flow") < maxConcurrentRunsCap()` under `takeSchedulerLock(tx)` (`409 CONFLICT` when full, NEVER queue `Pending`), MUST allow a dirty worktree at Claim time while capturing `claim_head_sha` pre-tx, MUST clear `workspaces.scheduled_removal_at = NULL`, MUST record provenance `decision ∈ {"review_rework_claim", "failed_rework_claim", "crashed_rework_claim"}` (carrying forward `reworkBaseline`), and MUST leave any open crashed `Running` attempt untouched until Return. | Claim tx + `claimTakeover` |
| **REQ-FC6** | `openReworkClaimOwnerUserId` MUST recognize all three `REWORK_CLAIM_DECISIONS`, granting the ADR-181 owner-only Git panel carve-out (`Commit`, `Discard`, `Publish`, `Handoff`, `Sync`, `Open PR`, `Reattach` for owner; `human-owned` for non-owners; `stop`/`archive`/`drop`/`finalizePr` always disabled). `/takeover/return` MUST refuse any `isReworkClaimDecision(active.decision)` claim with `409 PRECONDITION`. | `rework-claim.ts` + `workbench-git/policy.ts` + `takeover/return/route.ts` |
| **REQ-FC7** | `POST /rework-claim/release` MUST be owner-only, refuse if `workbenchClaimHoldsTree(workspace)`, CAS `HumanWorking → originStatus` derived solely from `active.decision` (`Review \| Failed \| Crashed`), close ONLY the claim row (`endActiveTakeover`, leaving any open crashed attempt untouched so `Recover` stays eligible), restore `workspaces.scheduled_removal_at = now + gcAgeDays()` when returning to `Failed`, settle `task_launch_intents` via `runs_settle_task_launch`, complete the assignment, and call `promoteNextPending()` after commit. | Release tx + `runs_settle_task_launch` trigger |
| **REQ-FC8** | `POST /api/runs/[runId]/handoff-branch` (`createWorkbenchHandoffBranch`) MUST persist `{ handoff_branch, handoff_remote, handoff_at }` onto `workspaces` in the same finalization transaction after push succeeds (enforced by `workspaces_handoff_shape_check` in migration `0419`), and MUST NOT write those columns on failed push. | Migration `0419` + `workbench-lifecycle/service.ts` |
| **REQ-FC9** | `ingestForReworkReturn` MUST support `source.kind = "published"` (default, ADR-181 `published_remote`/`published_branch`) and `source.kind = "handoff"` (strictly server-validated against `workspaces.handoff_branch`/`handoff_remote`; unrecorded → `409 PRECONDITION handoff_branch_not_recorded`; remote mismatch → `409 PRECONDITION handoff_remote_mismatch`). Ingest MUST remain strictly `git fetch <remote>` + `git merge --ff-only <remote>/<branch>`, preserving the non-FF `PRECONDITION` payload `{ command, localSha, remoteSha, aheadBy, behindBy, instructions[] }` with zero state mutation; missing remote or absent upstream MUST remain a local-only no-op. | `rework-claim-ingest.ts` |
| **REQ-FC10** | Return MUST require a clean worktree (`409 CONFLICT dirty_worktree` before any DB mutation). Zero-commit policy past `claim_head_sha`: `Review` strictly requires ≥1 new commit (`409 CONFLICT`); `Failed` / `Crashed` with `0` commits MUST refuse `409 CONFLICT { details: { reason: "empty_commits_confirmation_required", claimHeadSha, operatorCommitCount: 0 } }` unless `allowEmptyCommits: true` is explicitly passed. | `rework-claim-service.ts` Phase 2a |
| **REQ-FC11** | Return MUST strictly validate optional body `{ remote?, mode?, source?: { kind, remote? }, summary?, allowEmptyCommits? }` (rejecting unknown keys & conflicting `remote`/`source.remote` with `400 CONFIG`). Mode matrix MUST be server-enforced: `Review` forbids `mode`/`allowEmptyCommits`; `cli` / `check` admit ONLY `"restart_node"` (`"complete_node"` → `409 PRECONDITION complete_node_unsupported_for_node_type`); `ai_coding` defaults to `"complete_node"` with `"restart_node"` as explicit opt-in. | Return zod schema + `resolveFailedReturnMode` |
| **REQ-FC12** | `complete_node` preflight (Phase 2a, before any DB mutation) MUST refuse with typed `409 PRECONDITION` (leaving `restart_node` available) if: (a) `node.output.result.required === true` (`complete_node_requires_structured_output`), (b) `node.decide.from` starts with `"output."` (`complete_node_requires_decide_output`), (c) a required file-based `output.produces` entry with `path` is missing on disk (`missing_produced_file` naming `path`, verified with lexical + `realpath` worktree confinement and atomically staged into `nodeRunDir/<path>`), or (d) a non-path, non-`diff`/non-`commit_set` required `output.produces` entry has empty `summary` (`missing_produced_artifact`). | `evaluateCompleteNodePreflight` + `rework-claim-produces.ts` |
| **REQ-FC13** | Return Phase 2b MUST execute in **ONE** atomic Postgres transaction: close any still-open crashed attempt (`owner_user_id IS NULL AND status = 'Running' AND ended_at IS NULL`) as `Failed`, record return evidence + optional `summary` (`stdout`, exposed as `steps.<nodeId>.output`) on the claim attempt, record/refresh git (`diff`, `commit_set`) and captured `output.produces` artifacts, clear `runs.ended_at` & `resume_target_step_id`, apply `CRASH_RECOVER_BUDGET_RESET`, CAS `HumanWorking → Running` (or `Review` on terminal no-gates `complete_node`), park `current_step_id`, complete the assignment, and emit `run.rework_returned` (domain event + webhook) enriched with `originStatus`, `returnMode`, and `source`. Rollback MUST return `503 EXECUTOR_UNAVAILABLE` with the run still `HumanWorking`. | `rework-claim-service.ts` Phase 2b tx |
| **REQ-FC14** | `restart_node` MUST stale `[anchor.nodeId, ...downstreamOf(graph, anchor.nodeId)]`, park `current_step_id = anchor.nodeId`, stamp `executionAssignmentId` on the claimed fresh attempt, and dispatch `runFlow` over current commits with **no checkpoint rewind**. | Return tx + `runner-graph.ts` (`isTakeoverResume`) |
| **REQ-FC15** | `complete_node` on `ai_coding` MUST branch on `pre_finish.gates`: **(a) With `pre_finish.gates`**: insert a gates-only execution attempt (`owner_user_id = NULL`, `status = 'Running'`, `execution_assignment_id = flipped.assignment.id`, `action_completion = { version: 1, commandId: null, promptOrdinal: 0, source: "human_rework", result: { ok: true, stdout: summary ?? "", vars: {} }, originalOutput: { kind: "absent" } }`); `runner-graph.ts` MUST skip `executeNodeAction` (ZERO ACP agent spawn) AND skip worktree agent-capability materialization (computing pure `restrictionPaths` in memory for `must_not_touch` gates), execute `runNodeGates`, route via `decide` / `transitions.success` (or settle `Review` if terminal `done`), and on blocking gate failure fail the attempt and Run back to `Failed` for iterative claim. **(b) Without `pre_finish.gates`**: mark the claim attempt `Succeeded` (with `stdout = summary`), stale downstream if needed, and either advance `current_step_id = next` + dispatch `runFlow`, or (when terminal `done`) check `assertEvidenceReady("review")`, settle directly to `Review`, and call `promoteNextPending()`. | Return tx + `runner-graph.ts` (`completedAction`) |
| **REQ-FC16** | `runTakeoverReturnRecoverySweep` (`web/lib/runs/resume-recovery.ts`) MUST recover process death between Return commit and `runFlow` dispatch for ALL three windows: S1 (`Review` claim with stale gates), S2 (`Failed`/`Crashed` `restart_node` or no-gates `complete_node` with 0 stale gates, scoped to the **latest** returned claim row and `NOT EXISTS` *any* post-return non-takeover attempt on the run), and S3 (`complete_node` WITH `pre_finish.gates` open `human_rework` attempt with `finish_continuation IS NULL` and no unexpired driver lease). | `resume-recovery.ts` + `ledger.ts` |
| **REQ-FC17** | Human rework attempts (`failed_rework_claim`, `crashed_rework_claim`, and `action_completion.source === "human_rework"`) MUST be excluded from `rework.maxLoops` effective-attempt accounting AND from BOTH Observatory auto-correction counters (`retryCount`, `reworkCount`), allowing a human to rescue a Run even after `rework.maxLoops` exhaustion, while keeping `review_rework_claim` behavior unchanged. | `attempt-decisions.ts` + `rework-baseline.ts` + `observatory.ts` / `observatory-core.ts` |
| **REQ-FC18** | Server read models (`queries/run.ts`, `queries/board.ts`, `queries/work-table.ts`) and UI (`runs/[runId]/layout.tsx`, `RunContinuationActions`, EN+RU `messages/*.json`) MUST surface Claim on eligible `Failed`/`Crashed` runs, show non-human anchor `HumanWorking` owners on board/work-table, show dirty-worktree guidance + Git panel link (`?git=publish`/`?git=tree`), expose Return mode selection, handoff branch source selector, optional `summary`, and zero-commit confirmation via typed `code`/`details.reason` (never string-matching error prose), and keep `CLIENT_NAMESPACES` exact & EN↔RU 100% in parity. | `queries/{run,board,work-table}.ts`, `layout.tsx`, `run-continuation-actions.tsx`, `messages/{en,ru}.json` |

### Domain Constants & Provenance Rules

- **Decision constants (`web/lib/flows/graph/attempt-decisions.ts`, pure/client-safe)**:
  - `REVIEW_REWORK_CLAIM_DECISION = "review_rework_claim"`
  - `FAILED_REWORK_CLAIM_DECISION = "failed_rework_claim"`
  - `CRASHED_REWORK_CLAIM_DECISION = "crashed_rework_claim"`
  - `REWORK_CLAIM_DECISIONS = [REVIEW_REWORK_CLAIM_DECISION, FAILED_REWORK_CLAIM_DECISION, CRASHED_REWORK_CLAIM_DECISION] as const`
  - `NON_CORRECTION_DECISIONS` adds `FAILED_REWORK_CLAIM_DECISION` and `CRASHED_REWORK_CLAIM_DECISION` (`REVIEW_REWORK_CLAIM_DECISION` stays excluded from `NON_CORRECTION_DECISIONS`).
  - Helpers: `isReworkClaimDecision(d)`, `reworkClaimOriginStatus(decision)`, `reworkClaimDecisionForStatus(status)`.
- **Eligibility constants (`web/lib/runs/rework-claim.ts`)**:
  - `REWORK_CLAIM_ELIGIBLE_STATUSES = ["Review", "Failed", "Crashed"] as const`
  - `FAILED_CLAIM_ANCHOR_NODE_TYPES = ["ai_coding", "cli", "check"] as const`
- **Action completion marker (`web/lib/flows/graph/action-completion.ts`)**:
  - `FlowActionCompletion.source?: "human_rework"`
  - `buildHumanReworkActionCompletion(summary: string | null)` writes `{ version: 1, commandId: null, promptOrdinal: 0, source: "human_rework", result: { ok: true, stdout: summary ?? "", vars: {} }, originalOutput: { kind: "absent" } }`.

### Fixed Lock Ordering & Crash Windows (`CA1..CA7`)

- **Fixed lock order (never invert)**: `takeSchedulerLock(tx)` → `lockTaskLaunchReservation(tx, taskId)` (via `prepareTaskLaunchRecovery`) → `runs FOR UPDATE` → `workspaces FOR UPDATE`.

| Window | Failure point | Durable state & recovery behavior |
| --- | --- | --- |
| **CA1** | Claim committed, HTTP response lost | Run is `HumanWorking` with open claim row and `scheduled_removal_at = NULL`; UI reads it and any duplicate Claim hits CAS → `409 CONFLICT`. |
| **CA2** | Ingest FF + worktree `output.produces` staged into `nodeRunDir`, Phase 2b tx not committed | Run stays `HumanWorking` with zero ledger writes; retry repeats FF and atomic file staging idempotently. |
| **CA3** | Return committed for `Review`, `restart_node`, or no-gates non-terminal `complete_node`, `runFlow` never dispatched | Run is `Running` with `current_step_id` set; recovered by `runTakeoverReturnRecoverySweep` (S1/S2 — latest returned claim row + `NOT EXISTS` any non-takeover attempt with `started_at > takeover.started_at`). |
| **CA4** | Return committed for gates-only `complete_node`, `runFlow` never dispatched | Run is `Running` with `current_step_id` set and open `human_rework` attempt (`finish_continuation IS NULL`); recovered by `runTakeoverReturnRecoverySweep` (S3 — executes gates with 0 ACP spawns). |
| **CA5** | Partial Phase 2b ledger write | Impossible — Phase 2b is a single Postgres transaction; rollback returns `503 EXECUTOR_UNAVAILABLE` with run still `HumanWorking`. |
| **CA6** | Release committed (`Review \| Failed \| Crashed`), `promoteNextPending` killed | Run already settled and `task_launch_intents` settled via trigger; next scheduler tick drains `Pending`. |
| **CA7** | Terminal no-gates `complete_node` settled `Review`, `promoteNextPending` killed | Run already settled in `Review`; next scheduler tick drains `Pending`. |

---

## API and Webhook Wire Contract

### 1. `POST /api/runs/{runId}/rework-claim/claim`

- **Request body**: empty.
- **`200 OK` JSON (`additionalProperties: false`)**:
  - `worktreePath: string`
  - `branch: string`
  - `ownerUserId: string`
  - `originStatus: "Review" | "Failed" | "Crashed"`
  - `anchorNodeId: string`
  - `anchorNodeType: string`
  - `reentryNodeId: string | null` (`null` for `Failed`/`Crashed`)
  - `reentrySource: "manifest" | "takeover_transition" | null` (`null` for `Failed`/`Crashed`)
- **Refusals**:
  - `401 UNAUTHENTICATED`
  - `403 UNAUTHORIZED | PASSWORD_CHANGE_REQUIRED | ACCOUNT_INACTIVE` (`assertInteractiveLaunchOrigin(req)` + `requireProjectAction(projectId, "recoverRun")` enforced for `Failed`/`Crashed`, alongside `answerHitl`)
  - `404 PRECONDITION` (run not found / not visible)
  - `409 PRECONDITION | CONFLICT` (eligibility allow-list, anchor missing/unsupported, `execution_host_not_quiescent`, `launch_recovery_conflict`, `launch_recovery_unresumable`, `workspace_busy`, cap full, CAS lost)
  - `503 EXECUTOR_UNAVAILABLE` (local execution host unreachable during `Crashed` quiescence check)

| Identifier / Field | Label | Trust / Derivation Rule |
| --- | --- | --- |
| `runId` | `url-param` | Access-controlled via `loadRunProjectId` + `requireProjectAction(projectId, "answerHitl")` (+ `"recoverRun"` & `assertInteractiveLaunchOrigin(req)` for `Failed`/`Crashed`). |
| `user.id` | `auth-context` | DB-authoritative `requireActiveSession()` / `interactiveTaskLaunchPrincipal()`. |
| `projectId`, `originStatus`, `anchorNodeId`, `anchorNodeType`, `reentryNodeId`, `worktreePath`, `branch`, `claimHeadSha` | `server-state` | Derived strictly from DB + pinned manifest + local git HEAD. Empty request body. |

### 2. `POST /api/runs/{runId}/rework-claim/return`

- **Request body (optional JSON object, `additionalProperties: false`)**:
  - `remote?: string` (`minLength: 1, maxLength: 255`)
  - `mode?: "complete_node" | "restart_node"`
  - `source?: { kind: "published" | "handoff"; remote?: string }`
  - `summary?: string` (trimmed plain string, `maxLength: 16384`)
  - `allowEmptyCommits?: boolean`
  - Validation: if both `remote` and `source.remote` are supplied and differ → `400 CONFIG`. Unknown keys → `400 CONFIG`. `mode` or `allowEmptyCommits` supplied on a `Review` claim → `400 CONFIG`.
- **`200 OK` JSON (`additionalProperties: false`)**:
  - `ok: true`
  - `runStatus: "Running" | "Review"` (`"Review"` on terminal no-gates `complete_node`)
  - `returnedCommitCount: number` (integer `>= 0`)
  - `fastForwarded: boolean`
  - `originStatus: "Review" | "Failed" | "Crashed"`
  - `returnMode: "reentry" | "complete_node" | "restart_node"`
  - `source: "published" | "handoff" | "local"`
  - `reentryNodeId: string | null`
- **Refusals**: `400 CONFIG`, `401 UNAUTHENTICATED`, `403 UNAUTHORIZED` (non-owner), `404 PRECONDITION`, `409 PRECONDITION | CONFLICT`, `503 EXECUTOR_UNAVAILABLE` (Phase 2b tx rollback; run stays `HumanWorking`).

| Identifier / Field | Label | Trust / Derivation Rule |
| --- | --- | --- |
| `runId` | `url-param` | Access-controlled via `loadRunProjectId` + `requireProjectAction(projectId, "answerHitl")`. |
| `user.id` | `auth-context` | Must equal `active.ownerUserId` (`403 UNAUTHORIZED` otherwise). |
| `originStatus`, `anchorNodeId`, `anchorNodeType`, `reentryNode`, `worktreePath`, `branch`, `parentRepoPath`, `published*`, `handoff*`, `claimHeadSha` | `server-state` | Derived strictly from locked DB rows + pinned manifest. Never read from body. |
| `mode` | `body-controlled` | Strict enum `"complete_node" \| "restart_node"`; server-enforced against `originStatus` & `anchorNodeType`. |
| `source` (`{ kind, remote? }`) & legacy `remote` | `body-controlled` | `kind` strict enum `"published" \| "handoff"`; `remote` allow-listed against `listRemotes()`; `"handoff"` cross-checked against recorded `workspaces.handoff_branch` & `workspaces.handoff_remote`. |
| `summary` | `body-controlled` | Optional trimmed plain string `<= 16,384` chars; persisted as `stdout` only. |
| `allowEmptyCommits` | `body-controlled` | Optional boolean; permitted only on `Failed`/`Crashed` claims. |

### 3. `POST /api/runs/{runId}/rework-claim/release`

- **Request body**: empty.
- **`200 OK` JSON (`additionalProperties: false`)**:
  - `ok: true`
  - `runStatus: "Review" | "Failed" | "Crashed"`
- **Refusals**: `401 UNAUTHENTICATED`, `403 UNAUTHORIZED` (non-owner), `404 PRECONDITION`, `409 PRECONDITION | CONFLICT` (including `workspace_busy` when `workbenchClaimHoldsTree(workspace)`).

| Identifier / Field | Label | Trust / Derivation Rule |
| --- | --- | --- |
| `runId` | `url-param` | Access-controlled via `loadRunProjectId` + `requireProjectAction(projectId, "answerHitl")`. |
| `user.id` | `auth-context` | Must equal `active.ownerUserId` (`403 UNAUTHORIZED` otherwise). |
| `originStatus`, `active.nodeId`, `scheduledRemovalAt` | `server-state` | Derived from `active.decision` provenance and `gcAgeDays()`. Empty request body. |

### 4. `POST /api/runs/{runId}/handoff-branch`

- Existing strict body `{ remote, handoffBranch }` and existing `200 OK` `{ ok: true, runId, branch, handoffBranch, remote, pushedRef, headCommit, checkoutCommands }`.
- After push succeeds, `createWorkbenchHandoffBranch` atomically persists `workspaces.handoff_branch`, `workspaces.handoff_remote`, and `workspaces.handoff_at` alongside releasing the `"handoffBranch"` lifecycle claim (enforced by `workspaces_handoff_shape_check`). Failed push leaves all three columns untouched (`NULL` or prior value).

| Identifier / Field | Label | Trust / Derivation Rule |
| --- | --- | --- |
| `runId` | `url-param` | Existing auth (`requireActiveSession` + `promoteRun` + `requireReworkClaimOwner` under lock when `HumanWorking`). |
| `remote`, `handoffBranch` | `body-controlled` | Existing strict `remoteNameSchema` (allow-listed) + `branchNameSchema` (collision-checked); persisted to `workspaces.handoff_*` only after push succeeds. |

### 5. Typed `MaisterError` `details.reason` Catalog (No New `MaisterErrorCode`)

All refusals reuse existing `MaisterErrorCode` values (`PRECONDITION`, `CONFLICT`, `CONFIG`, `UNAUTHORIZED`, `EXECUTOR_UNAVAILABLE`), unified across `claim`/`return`/`release` via `web/lib/runs/rework-claim-http.ts` so `err.details` is always serialized:

| `details.reason` | `MaisterErrorCode` / HTTP | Route(s) | Trigger & Payload |
| --- | --- | --- | --- |
| `human_owned` | `PRECONDITION` / 409 (or 403 carve-out) | Git / takeover actions | Existing `requireReworkClaimOwner` when non-owner attempts owner-reserved action during `HumanWorking`. |
| `execution_host_not_quiescent` | `CONFLICT` / 409 | `claim` (`Crashed`) | `hosts.inventoryForRun(runId)` contains at least one `status === 'live'` session. |
| `launch_recovery_conflict` | `CONFLICT` / 409 | `claim` (`Failed`/`Crashed`) | Newer active `task_launch_intents` owns the task, or `23514 task_launch_shared_reservation`. |
| `launch_recovery_unresumable` | `PRECONDITION` / 409 | `claim` (`Failed`/`Crashed`) | `prepareTaskLaunchRecovery` marks the run's launch intent unresumable. |
| `no_failed_anchor_attempt` | `PRECONDITION` / 409 | `claim` (`Failed`/`Crashed`) | No `owner_user_id IS NULL` attempt (`Failed` or open `Running`) matches the compiled graph. |
| `unsupported_anchor_node_type` | `PRECONDITION` / 409 | `claim` (`Failed`/`Crashed`) | Latest non-human attempt `node_type` is not in `ai_coding \| cli \| check`; details `{ reason, nodeType }`. |
| `launch_interactive_origin_required` | `UNAUTHORIZED` / 403 | `claim` (`Failed`/`Crashed`) | Missing or cross-origin interactive `Origin` header (`assertInteractiveLaunchOrigin`). |
| `launch_origin_configuration_invalid` | `CONFIG` / 400 | `claim` (`Failed`/`Crashed`) | Invalid server origin allow-list configuration (`assertInteractiveLaunchOrigin`). |
| `workspace_busy` | `CONFLICT` / 409 | `claim`, `return`, `release`, `abandon` | `workbenchClaimHoldsTree(workspace)` is true. |
| `dirty_worktree` | `CONFLICT` / 409 | `return` | `git status --porcelain` is non-empty. |
| `empty_commits_confirmation_required` | `CONFLICT` / 409 | `return` (`Failed`/`Crashed`) | `0` operator commits past `claim_head_sha` and `allowEmptyCommits !== true`; details `{ reason, claimHeadSha, operatorCommitCount: 0 }`. |
| `handoff_branch_not_recorded` | `PRECONDITION` / 409 | `return` | `source.kind = "handoff"` when `workspaces.handoff_branch` or `handoff_remote` is `NULL`. |
| `handoff_remote_mismatch` | `PRECONDITION` / 409 | `return` | `source.kind = "handoff"` with `source.remote` differing from `workspaces.handoff_remote`; details `{ reason, requestedRemote, handoffRemote }`. |
| `complete_node_unsupported_for_node_type` | `PRECONDITION` / 409 | `return` | `mode = "complete_node"` on `cli` or `check` anchor node; details `{ reason, nodeType }`. |
| `complete_node_requires_structured_output` | `PRECONDITION` / 409 | `return` | `mode = "complete_node"` on `ai_coding` node with `output.result.required === true`. |
| `complete_node_requires_decide_output` | `PRECONDITION` / 409 | `return` | `mode = "complete_node"` on `ai_coding` node whose `decide.from` starts with `"output."`. |
| `complete_node_terminal_failure_transition` | `PRECONDITION` / 409 | `return` | `mode = "complete_node"` on `ai_coding` node whose `transitions.success` ends in a classified failure. |
| `complete_node_requires_plan_review_artifacts` | `PRECONDITION` / 409 | `return` | `mode = "complete_node"` on an `ai_coding` `plan_review` producer node requiring host-sealed runtime objects. |
| `complete_node_requires_result_contract` | `PRECONDITION` / 409 | `return` | `mode = "complete_node"` on a terminal no-gates `ai_coding` node of a flow with a required/result-only `resultContract`. |
| `missing_produced_file` | `PRECONDITION` / 409 | `return` | Required file-based `output.produces` entry missing on disk; details `{ reason, artifactId, path }`. |
| `invalid_produced_path` | `PRECONDITION` / 409 | `return` | Declared `output.produces[].path` is non-relative, contains NUL/`..`, traverses/targets a symlink, targets a directory, or exceeds the size cap; details `{ reason, artifactId, path }`. |
| `missing_produced_artifact` | `PRECONDITION` / 409 | `return` | Non-path, non-`diff`/non-`commit_set` required `output.produces` entry with empty `summary`; details `{ reason, artifactId }`. |
| `evidence_not_ready` | `PRECONDITION` / 409 | `return` | Terminal no-gates `complete_node` failed `assertEvidenceReady("review")`; details `{ reason, reasons[] }`. |
| *(non-FF divergence)* | `PRECONDITION` / 409 | `return` | Existing `{ command, localSha, remoteSha, aheadBy, behindBy, instructions[] }`. |

### 6. Outbound Webhooks & Domain Events (`outbound-webhooks.asyncapi.yaml` + `domain_events`)

- **No new `domain_events.kind` values**: `domain_events_kind_check` already includes `run.rework_claimed` and `run.rework_returned`. Neither kind is run-terminal or run-settled.
- **`DataRunReworkClaimed`** (`additionalProperties: false`, `required: [ownerUserId]`):
  - `ownerUserId: string`
  - `originStatus?: "Review" | "Failed" | "Crashed"`
  - `anchorNodeId?: string | null`
  - `anchorNodeType?: string`
  - `reentryNodeId?: string | null`
  - `reentrySource?: "manifest" | "takeover_transition" | null`
- **`DataRunReworkReturned`** (`additionalProperties: false`, `required: [ownerUserId, returnedCommitCount, fastForwarded]`):
  - `ownerUserId: string`
  - `originStatus?: "Review" | "Failed" | "Crashed"`
  - `returnMode?: "reentry" | "complete_node" | "restart_node"`
  - `source?: "published" | "handoff" | "local"`
  - `reentryNodeId?: string | null`
  - `returnedCommitCount: integer`
  - `fastForwarded: boolean`
  - `remote?: string | null`

---

## DB contract — migration `0419_rework_claim_failed_crashed`

### Forward SQL (`web/lib/db/migrations/0419_rework_claim_failed_crashed.sql`)

```sql
ALTER TABLE "workspaces" ADD COLUMN "handoff_branch" text;--> statement-breakpoint
ALTER TABLE "workspaces" ADD COLUMN "handoff_remote" text;--> statement-breakpoint
ALTER TABLE "workspaces" ADD COLUMN "handoff_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "workspaces" ADD CONSTRAINT "workspaces_handoff_shape_check" CHECK ((("workspaces"."handoff_branch" IS NULL AND "workspaces"."handoff_remote" IS NULL AND "workspaces"."handoff_at" IS NULL) OR ("workspaces"."handoff_branch" IS NOT NULL AND "workspaces"."handoff_remote" IS NOT NULL AND "workspaces"."handoff_at" IS NOT NULL)));--> statement-breakpoint
CREATE OR REPLACE FUNCTION public.guard_task_launch_intent()
 RETURNS trigger
 LANGUAGE plpgsql
AS $function$
DECLARE target tasks%ROWTYPE; assessment task_qualifications%ROWTYPE; slot jsonb; seen_slots text[]:=ARRAY[]::text[];
BEGIN
  IF current_setting('maister.task_launch_writer',true) IS DISTINCT FROM 'v3' THEN
    RAISE EXCEPTION 'Task launch writer v3 required; keep incompatible writers stopped under upgrade maintenance'
      USING ERRCODE='23514',CONSTRAINT='task_launch_writer_capability';
  END IF;
  IF TG_OP='UPDATE' THEN
    IF OLD.cancellation_receipt IS NOT NULL AND OLD.cancellation_receipt IS DISTINCT FROM NEW.cancellation_receipt
      OR OLD.cancellation_receipt IS NULL AND NEW.cancellation_receipt IS NOT NULL AND NOT (
        OLD.state<>'cancelled' AND NEW.state='cancelled' AND NEW.cancellation_receipt->'expectedStateVersion'=to_jsonb(OLD.state_version)
      ) IS TRUE THEN
      RAISE EXCEPTION 'Cancellation receipt is immutable and must bind the accepted state version'
        USING ERRCODE='23514',CONSTRAINT='task_launch_intents_cancellation_immutable';
    END IF;
    IF NEW.attempts<OLD.attempts OR NEW.attempts>OLD.attempts+1
      OR NEW.attempts>OLD.attempts AND NOT (OLD.state='preparing' AND NEW.state IN ('queued','held','failed')) THEN
      RAISE EXCEPTION 'Preparation failure budget is monotonic and scoped to this launch'
        USING ERRCODE='23514',CONSTRAINT='task_launch_intents_attempts_fenced';
    END IF;
    IF OLD.state='preparing' AND OLD.lease_expires_at<=clock_timestamp()
      AND NEW.state NOT IN ('held','cancelled') AND NOT (NEW.state='preparing' AND NEW.lease_token IS DISTINCT FROM OLD.lease_token) THEN
      RAISE EXCEPTION 'Expired launch worker must reacquire ownership before publication'
        USING ERRCODE='23514',CONSTRAINT='task_launch_intents_lease_fenced';
    END IF;
    IF OLD.run_id IS NOT NULL AND NEW.run_id IS NULL AND OLD.state IN ('settled','cancelled','failed')
      AND ROW(NEW.state,NEW.reason,NEW.original_run_id,NEW.attempts,NEW.terminal_outcome,NEW.dispatch_committed_at)
        IS NOT DISTINCT FROM ROW(OLD.state,OLD.reason,OLD.original_run_id,OLD.attempts,OLD.terminal_outcome,OLD.dispatch_committed_at) THEN
      NEW.state_version:=OLD.state_version+1;
      NEW.updated_at:=clock_timestamp();
    END IF;
    IF ROW(OLD.id,OLD.schema_version,OLD.project_id,OLD.task_id,OLD.principal_kind,OLD.principal_id,OLD.actor_user_id,
        OLD.launch_source,OLD.operation,OLD.request_key,OLD.payload_digest,OLD.task_revision,OLD.input_revision,
        OLD.input_digest,OLD.input_snapshot,OLD.settings_digest,OLD.settings_snapshot,OLD.basis,OLD.reservation_lane,
        OLD.replaces_intent_id,OLD.source_run_id,OLD.accepted_at)
      IS DISTINCT FROM ROW(NEW.id,NEW.schema_version,NEW.project_id,NEW.task_id,NEW.principal_kind,NEW.principal_id,NEW.actor_user_id,
        NEW.launch_source,NEW.operation,NEW.request_key,NEW.payload_digest,NEW.task_revision,NEW.input_revision,
        NEW.input_digest,NEW.input_snapshot,NEW.settings_digest,NEW.settings_snapshot,NEW.basis,NEW.reservation_lane,
        NEW.replaces_intent_id,NEW.source_run_id,NEW.accepted_at)
      OR OLD.original_run_id IS NOT NULL AND OLD.original_run_id IS DISTINCT FROM NEW.original_run_id
      OR OLD.dispatch_committed_at IS NOT NULL AND OLD.dispatch_committed_at IS DISTINCT FROM NEW.dispatch_committed_at THEN
      RAISE EXCEPTION 'Accepted task launch request is immutable'
        USING ERRCODE='23514',CONSTRAINT='task_launch_intents_request_immutable';
    END IF;
    IF NEW.state IS DISTINCT FROM OLD.state AND NOT (
      OLD.state='queued' AND NEW.state IN ('preparing','held','cancelled') OR
      OLD.state IN ('queued','preparing') AND NEW.state='settled' AND NEW.run_id IS NOT NULL AND EXISTS(SELECT 1 FROM runs WHERE id=NEW.run_id AND status=NEW.terminal_outcome) OR
      OLD.state='preparing' AND NEW.state IN ('queued','run_bound','held','cancelled','failed') OR
      OLD.state='held' AND (NEW.state IN ('queued','cancelled') OR NEW.state='settled' AND NEW.run_id IS NOT NULL AND EXISTS(SELECT 1 FROM runs WHERE id=NEW.run_id AND status=NEW.terminal_outcome)) OR
      OLD.state='run_bound' AND (NEW.state IN ('held','cancelled','settled') OR NEW.state='queued'
        AND NEW.reason='launch_capacity_wait' AND OLD.dispatch_committed_at IS NULL AND NEW.run_id=OLD.run_id
        AND NEW.preparation_identity IS NOT NULL AND EXISTS(SELECT 1 FROM runs WHERE id=NEW.run_id AND status='Pending')
        AND NOT EXISTS(SELECT 1 FROM execution_commands WHERE run_id=NEW.run_id AND kind IN ('session.create','session.prompt'))) OR
      OLD.state='settled' AND NEW.state='run_bound' AND NEW.run_id=OLD.run_id AND (
        OLD.terminal_outcome='Crashed'
        OR OLD.terminal_outcome='Failed' AND (
          EXISTS(
            SELECT 1 FROM runs execution
            JOIN execution_assignments placement ON placement.id=execution.execution_assignment_id
            WHERE execution.id=NEW.run_id AND execution.status='Failed' AND execution.run_kind='flow'
              AND execution.company_id IS NULL AND execution.parent_run_id IS NULL
              AND placement.run_id=execution.id AND placement.state='active' AND placement.placement_reason='node_restart'
          )
          OR EXISTS(
            SELECT 1 FROM runs execution
            JOIN node_attempts claim_row ON claim_row.run_id=execution.id
            WHERE execution.id=NEW.run_id AND execution.status='Failed' AND execution.run_kind='flow'
              AND execution.company_id IS NULL AND execution.parent_run_id IS NULL
              AND claim_row.owner_user_id IS NOT NULL AND claim_row.ended_at IS NULL
              AND claim_row.decision='failed_rework_claim'
          )
        )
      )
    ) THEN
      RAISE EXCEPTION 'Task launch state transition is not allowed'
        USING ERRCODE='23514',CONSTRAINT='task_launch_intents_transition_check';
    END IF;
    IF OLD.dispatch_committed_at IS NOT NULL AND NEW.state IN ('held','cancelled') THEN
      RAISE EXCEPTION 'Execution already committed; use Stop for this run'
        USING ERRCODE='23514',CONSTRAINT='task_launch_intents_dispatch_committed';
    END IF;
    IF ROW(NEW.state,NEW.reason,NEW.run_id,NEW.original_run_id,NEW.attempts,NEW.terminal_outcome,NEW.dispatch_committed_at)
      IS DISTINCT FROM ROW(OLD.state,OLD.reason,OLD.run_id,OLD.original_run_id,OLD.attempts,OLD.terminal_outcome,OLD.dispatch_committed_at) THEN
      IF NEW.state_version<>OLD.state_version+1 THEN
        RAISE EXCEPTION 'Task launch transition requires the next state version'
          USING ERRCODE='23514',CONSTRAINT='task_launch_intents_state_version';
      END IF;
    ELSIF NEW.state_version<>OLD.state_version THEN
      RAISE EXCEPTION 'Lease renewal cannot invent a task launch transition'
        USING ERRCODE='23514',CONSTRAINT='task_launch_intents_state_version';
    END IF;
  ELSE
    IF NEW.input_snapshot->'version' IS DISTINCT FROM '2'::jsonb
      OR NEW.settings_snapshot->'version' IS DISTINCT FROM '2'::jsonb
      OR NOT (jsonb_typeof(NEW.settings_snapshot->'capabilityResolutionDigest')='string' AND NEW.settings_snapshot->>'capabilityResolutionDigest' ~ '^[0-9a-f]{64}$') IS TRUE
      OR NOT NEW.settings_snapshot ? 'resolvedCapabilitySet'
      OR NOT (NEW.settings_snapshot->>'kind'='flow' AND NEW.settings_snapshot->'resolvedCapabilitySet'->>'flowRevisionId'=NEW.settings_snapshot->>'flowRevisionId'
        AND jsonb_typeof(NEW.settings_snapshot->'resolvedCapabilitySet'->'capabilities')='array'
        AND jsonb_typeof(NEW.settings_snapshot->'resolvedCapabilitySet'->'mcps')='array'
        OR NEW.settings_snapshot->>'kind'='agent' AND NEW.settings_snapshot->'resolvedCapabilitySet'='null'::jsonb) IS TRUE THEN
      RAISE EXCEPTION 'New launches require complete version 2 execution snapshots'
        USING ERRCODE='23514',CONSTRAINT='task_launch_intents_execution_input_required';
    END IF;
    IF NOT (jsonb_typeof(NEW.input_snapshot->'clarifications')='array'
      AND jsonb_array_length(NEW.input_snapshot->'clarifications')<=20) IS TRUE THEN
      RAISE EXCEPTION 'Execution clarification projection exceeds its bound'
        USING ERRCODE='23514',CONSTRAINT='task_launch_intents_execution_input_required';
    END IF;
    IF EXISTS(SELECT 1 FROM jsonb_array_elements(NEW.input_snapshot->'clarifications') entry(value)
      LEFT JOIN task_clarifications clarification ON clarification.id=entry.value->>'id' AND clarification.task_id=NEW.task_id
      WHERE clarification.id IS NULL OR entry.value->'seq' IS DISTINCT FROM to_jsonb(clarification.seq)
        OR clarification.answered_at IS NULL OR clarification.superseded_at IS NOT NULL
        OR clarification.answer IS DISTINCT FROM entry.value->'answer'
        OR NOT (jsonb_typeof(entry.value->'question')='string' AND starts_with(clarification.question,entry.value->>'question')) IS TRUE)
      OR coalesce((SELECT jsonb_agg(entry.value->>'id') FROM jsonb_array_elements(NEW.input_snapshot->'clarifications') entry(value)),'[]'::jsonb)
        IS DISTINCT FROM coalesce((SELECT jsonb_agg(clarification.id ORDER BY clarification.seq,clarification.id)
          FROM (SELECT id,seq FROM task_clarifications WHERE task_id=NEW.task_id AND answered_at IS NOT NULL
            AND superseded_at IS NULL AND answer IS NOT NULL AND answer<>'null'::jsonb ORDER BY seq,id LIMIT 20) clarification),'[]'::jsonb) THEN
      RAISE EXCEPTION 'Execution clarification projection must freeze the current task context'
        USING ERRCODE='23514',CONSTRAINT='task_launch_intents_execution_input_required';
    END IF;
    IF NOT (
      NEW.input_snapshot ?& ARRAY['version','projectId','taskId','number','title','prompt','statementRevision','sourceVersion','target','deliveryTarget','clarifications']
      AND NEW.settings_snapshot ?& ARRAY['version','kind','workspace','agentId','definitionSha256','flowId','flowRefId','flowRevisionId','packageInstallId','sessions','baseBranch','baseCommit','targetBranch','promotionMode','autoPromote','deliveryPolicy','executionPolicy','taskSettingsDigest','resolutionToken']
      AND jsonb_typeof(NEW.input_snapshot->'number')='number' AND (NEW.input_snapshot->>'number')::numeric>0
      AND jsonb_typeof(NEW.input_snapshot->'target')='string' AND length(NEW.input_snapshot->>'target') BETWEEN 1 AND 256
      AND jsonb_typeof(NEW.input_snapshot->'deliveryTarget')='string' AND length(NEW.input_snapshot->>'deliveryTarget') BETWEEN 1 AND 256
      AND (NEW.settings_snapshot->>'kind'='flow' AND NEW.settings_snapshot->>'workspace'='worktree' AND length(NEW.settings_snapshot->>'flowId') BETWEEN 1 AND 256
        AND length(NEW.settings_snapshot->>'flowRefId') BETWEEN 1 AND 256
        AND length(NEW.settings_snapshot->>'flowRevisionId') BETWEEN 1 AND 256
        OR NEW.settings_snapshot->>'kind'='agent' AND NEW.settings_snapshot->>'workspace' IN ('none','repo_read','worktree') AND length(NEW.settings_snapshot->>'agentId') BETWEEN 1 AND 256
        AND NEW.settings_snapshot->>'definitionSha256' ~ '^[0-9a-f]{64}$')
      AND length(NEW.settings_snapshot->>'baseBranch') BETWEEN 1 AND 256
      AND length(NEW.settings_snapshot->>'targetBranch') BETWEEN 1 AND 256
      AND NEW.settings_snapshot->>'promotionMode' IN ('local_merge','rebase_merge','pull_request')
      AND NEW.settings_snapshot->>'taskSettingsDigest' ~ '^[0-9a-f]{64}$'
      AND NEW.settings_snapshot->>'resolutionToken' ~ '^[0-9a-f]{64}$'
      AND jsonb_typeof(NEW.settings_snapshot->'sessions')='array'
    ) IS TRUE THEN
      RAISE EXCEPTION 'Task launch snapshots are incomplete or malformed'
        USING ERRCODE='23514',CONSTRAINT='task_launch_intents_snapshot_check';
    END IF;
    FOR slot IN SELECT value FROM jsonb_array_elements(NEW.settings_snapshot->'sessions') LOOP
      IF NOT (jsonb_typeof(slot)='object' AND slot ?& ARRAY['sessionName','runnerId','runnerSnapshot','runnerConfigDigest']
        AND jsonb_typeof(slot->'sessionName')='string' AND length(slot->>'sessionName') BETWEEN 1 AND 256
        AND jsonb_typeof(slot->'runnerId')='string' AND length(slot->>'runnerId') BETWEEN 1 AND 256
        AND jsonb_typeof(slot->'runnerSnapshot')='object' AND slot->'runnerSnapshot'->>'id'=slot->>'runnerId'
        AND NOT slot->'runnerSnapshot' ?| ARRAY['env','provider']
        AND slot->>'runnerConfigDigest' ~ '^[0-9a-f]{64}$'
        AND NOT slot->>'sessionName'=ANY(seen_slots)) IS TRUE THEN
        RAISE EXCEPTION 'Task launch runner metadata must be unique, bounded and credential-free'
          USING ERRCODE='23514',CONSTRAINT='task_launch_intents_snapshot_check';
      END IF;
      seen_slots:=array_append(seen_slots,slot->>'sessionName');
    END LOOP;
    SELECT * INTO target FROM tasks WHERE id=NEW.task_id AND project_id=NEW.project_id FOR SHARE;
    IF NOT FOUND OR target.revision<>NEW.task_revision OR target.qualification_input_revision<>NEW.input_revision
      OR target.title IS DISTINCT FROM NEW.input_snapshot->>'title' OR target.prompt IS DISTINCT FROM NEW.input_snapshot->>'prompt' THEN
      RAISE EXCEPTION 'Task launch must freeze the current task input'
        USING ERRCODE='23514',CONSTRAINT='task_launch_intents_input_current';
    END IF;
    IF NEW.state<>'queued' OR NEW.run_id IS NOT NULL OR NEW.original_run_id IS NOT NULL OR NEW.state_version<>1
      OR NEW.dispatch_committed_at IS NOT NULL OR NEW.attempts<>0 THEN
      RAISE EXCEPTION 'A new launch starts queued without execution authority'
        USING ERRCODE='23514',CONSTRAINT='task_launch_intents_initial_state';
    END IF;
    IF NEW.basis->>'kind'='automatic' THEN
      SELECT * INTO assessment FROM task_qualifications WHERE id=NEW.basis->>'qualificationId'
        AND project_id=NEW.project_id AND task_id=NEW.task_id;
      IF NOT FOUND OR assessment.publication_state<>'accepted' OR assessment.value->>'decision'<>'ready'
        OR assessment.input_revision<>target.qualification_input_revision OR assessment.input_digest IS DISTINCT FROM NEW.basis->>'qualificationInputDigest'
        OR assessment.id IS DISTINCT FROM target.current_qualification_id OR assessment.revision IS DISTINCT FROM target.current_qualification_revision
        OR to_jsonb(assessment.revision) IS DISTINCT FROM NEW.basis->'qualificationRevision'
        OR assessment.evidence_target IS DISTINCT FROM NEW.basis->>'evidenceTarget'
        OR assessment.evidence_sha IS DISTINCT FROM NEW.basis->>'evidenceSha'
        OR NEW.settings_snapshot->>'workspace'<>'none' AND assessment.evidence_sha IS DISTINCT FROM NEW.settings_snapshot->>'baseCommit' THEN
        RAISE EXCEPTION 'Automatic task launch requires current accepted qualification'
          USING ERRCODE='23514',CONSTRAINT='task_launch_intents_automatic_admission';
      END IF;
    END IF;
    IF NEW.basis->>'kind'='execution_child' AND NOT (
      target.qualification_mode='execution_child' AND target.qualification_child_proof=NEW.basis->'parent'
      AND EXISTS(SELECT 1 FROM runs parent WHERE parent.id=NEW.basis->'parent'->>'parentRunId'
        AND parent.project_id=NEW.project_id AND parent.agent_kind IS DISTINCT FROM 'operational'
        AND parent.status IN ('Running','NeedsInput','NeedsInputIdle','HumanWorking','WaitingOnChildren','Review')
        AND parent.task_id IS NOT DISTINCT FROM NEW.basis->'parent'->>'parentTaskId')
    ) IS TRUE THEN
      RAISE EXCEPTION 'Execution child launch requires its live admitted parent proof'
        USING ERRCODE='23514',CONSTRAINT='task_launch_intents_parent_admission';
    END IF;
  END IF;
  IF NEW.state='preparing' AND NOT (length(NEW.lease_token) BETWEEN 1 AND 256
      AND NEW.lease_expires_at>clock_timestamp() AND NEW.lease_expires_at<=clock_timestamp()+interval '61 seconds') IS TRUE THEN
    RAISE EXCEPTION 'Preparing launch requires a bounded current owner lease'
      USING ERRCODE='23514',CONSTRAINT='task_launch_intents_lease_required';
  END IF;
  IF NEW.run_id IS NOT NULL AND NOT EXISTS(SELECT 1 FROM runs WHERE id=NEW.run_id AND task_id=NEW.task_id
      AND project_id=NEW.project_id AND task_launch_intent_id=NEW.id) THEN
    RAISE EXCEPTION 'Task launch run binding does not match its request'
      USING ERRCODE='23514',CONSTRAINT='task_launch_intents_run_binding';
  END IF;
  IF NEW.state='settled' AND NEW.run_id IS NOT NULL AND NOT EXISTS(SELECT 1 FROM runs WHERE id=NEW.run_id AND status=NEW.terminal_outcome)
      OR NEW.state='cancelled' AND NEW.run_id IS NOT NULL AND NOT EXISTS(SELECT 1 FROM runs WHERE id=NEW.run_id AND status='Abandoned') THEN
    RAISE EXCEPTION 'Bound launch settlement requires its terminal run transition'
      USING ERRCODE='23514',CONSTRAINT='task_launch_intents_terminal_binding';
  END IF;
  RETURN NEW;
END $function$;
```

### Rollback SQL (valid when no active `failed_rework_claim` transition is in flight)

```sql
CREATE OR REPLACE FUNCTION public.guard_task_launch_intent()
 RETURNS trigger
 LANGUAGE plpgsql
AS $function$
DECLARE target tasks%ROWTYPE; assessment task_qualifications%ROWTYPE; slot jsonb; seen_slots text[]:=ARRAY[]::text[];
BEGIN
  IF current_setting('maister.task_launch_writer',true) IS DISTINCT FROM 'v3' THEN
    RAISE EXCEPTION 'Task launch writer v3 required; keep incompatible writers stopped under upgrade maintenance'
      USING ERRCODE='23514',CONSTRAINT='task_launch_writer_capability';
  END IF;
  IF TG_OP='UPDATE' THEN
    IF OLD.cancellation_receipt IS NOT NULL AND OLD.cancellation_receipt IS DISTINCT FROM NEW.cancellation_receipt
      OR OLD.cancellation_receipt IS NULL AND NEW.cancellation_receipt IS NOT NULL AND NOT (
        OLD.state<>'cancelled' AND NEW.state='cancelled' AND NEW.cancellation_receipt->'expectedStateVersion'=to_jsonb(OLD.state_version)
      ) IS TRUE THEN
      RAISE EXCEPTION 'Cancellation receipt is immutable and must bind the accepted state version'
        USING ERRCODE='23514',CONSTRAINT='task_launch_intents_cancellation_immutable';
    END IF;
    IF NEW.attempts<OLD.attempts OR NEW.attempts>OLD.attempts+1
      OR NEW.attempts>OLD.attempts AND NOT (OLD.state='preparing' AND NEW.state IN ('queued','held','failed')) THEN
      RAISE EXCEPTION 'Preparation failure budget is monotonic and scoped to this launch'
        USING ERRCODE='23514',CONSTRAINT='task_launch_intents_attempts_fenced';
    END IF;
    IF OLD.state='preparing' AND OLD.lease_expires_at<=clock_timestamp()
      AND NEW.state NOT IN ('held','cancelled') AND NOT (NEW.state='preparing' AND NEW.lease_token IS DISTINCT FROM OLD.lease_token) THEN
      RAISE EXCEPTION 'Expired launch worker must reacquire ownership before publication'
        USING ERRCODE='23514',CONSTRAINT='task_launch_intents_lease_fenced';
    END IF;
    IF OLD.run_id IS NOT NULL AND NEW.run_id IS NULL AND OLD.state IN ('settled','cancelled','failed')
      AND ROW(NEW.state,NEW.reason,NEW.original_run_id,NEW.attempts,NEW.terminal_outcome,NEW.dispatch_committed_at)
        IS NOT DISTINCT FROM ROW(OLD.state,OLD.reason,OLD.original_run_id,OLD.attempts,OLD.terminal_outcome,OLD.dispatch_committed_at) THEN
      NEW.state_version:=OLD.state_version+1;
      NEW.updated_at:=clock_timestamp();
    END IF;
    IF ROW(OLD.id,OLD.schema_version,OLD.project_id,OLD.task_id,OLD.principal_kind,OLD.principal_id,OLD.actor_user_id,
        OLD.launch_source,OLD.operation,OLD.request_key,OLD.payload_digest,OLD.task_revision,OLD.input_revision,
        OLD.input_digest,OLD.input_snapshot,OLD.settings_digest,OLD.settings_snapshot,OLD.basis,OLD.reservation_lane,
        OLD.replaces_intent_id,OLD.source_run_id,OLD.accepted_at)
      IS DISTINCT FROM ROW(NEW.id,NEW.schema_version,NEW.project_id,NEW.task_id,NEW.principal_kind,NEW.principal_id,NEW.actor_user_id,
        NEW.launch_source,NEW.operation,NEW.request_key,NEW.payload_digest,NEW.task_revision,NEW.input_revision,
        NEW.input_digest,NEW.input_snapshot,NEW.settings_digest,NEW.settings_snapshot,NEW.basis,NEW.reservation_lane,
        NEW.replaces_intent_id,NEW.source_run_id,NEW.accepted_at)
      OR OLD.original_run_id IS NOT NULL AND OLD.original_run_id IS DISTINCT FROM NEW.original_run_id
      OR OLD.dispatch_committed_at IS NOT NULL AND OLD.dispatch_committed_at IS DISTINCT FROM NEW.dispatch_committed_at THEN
      RAISE EXCEPTION 'Accepted task launch request is immutable'
        USING ERRCODE='23514',CONSTRAINT='task_launch_intents_request_immutable';
    END IF;
    IF NEW.state IS DISTINCT FROM OLD.state AND NOT (
      OLD.state='queued' AND NEW.state IN ('preparing','held','cancelled') OR
      OLD.state IN ('queued','preparing') AND NEW.state='settled' AND NEW.run_id IS NOT NULL AND EXISTS(SELECT 1 FROM runs WHERE id=NEW.run_id AND status=NEW.terminal_outcome) OR
      OLD.state='preparing' AND NEW.state IN ('queued','run_bound','held','cancelled','failed') OR
      OLD.state='held' AND (NEW.state IN ('queued','cancelled') OR NEW.state='settled' AND NEW.run_id IS NOT NULL AND EXISTS(SELECT 1 FROM runs WHERE id=NEW.run_id AND status=NEW.terminal_outcome)) OR
      OLD.state='run_bound' AND (NEW.state IN ('held','cancelled','settled') OR NEW.state='queued'
        AND NEW.reason='launch_capacity_wait' AND OLD.dispatch_committed_at IS NULL AND NEW.run_id=OLD.run_id
        AND NEW.preparation_identity IS NOT NULL AND EXISTS(SELECT 1 FROM runs WHERE id=NEW.run_id AND status='Pending')
        AND NOT EXISTS(SELECT 1 FROM execution_commands WHERE run_id=NEW.run_id AND kind IN ('session.create','session.prompt'))) OR
      OLD.state='settled' AND NEW.state='run_bound' AND NEW.run_id=OLD.run_id AND (
        OLD.terminal_outcome='Crashed' OR OLD.terminal_outcome='Failed' AND EXISTS(
          SELECT 1 FROM runs execution
          JOIN execution_assignments placement ON placement.id=execution.execution_assignment_id
          WHERE execution.id=NEW.run_id AND execution.status='Failed' AND execution.run_kind='flow'
            AND execution.company_id IS NULL AND execution.parent_run_id IS NULL
            AND placement.run_id=execution.id AND placement.state='active' AND placement.placement_reason='node_restart'
        )
      )
    ) THEN
      RAISE EXCEPTION 'Task launch state transition is not allowed'
        USING ERRCODE='23514',CONSTRAINT='task_launch_intents_transition_check';
    END IF;
    IF OLD.dispatch_committed_at IS NOT NULL AND NEW.state IN ('held','cancelled') THEN
      RAISE EXCEPTION 'Execution already committed; use Stop for this run'
        USING ERRCODE='23514',CONSTRAINT='task_launch_intents_dispatch_committed';
    END IF;
    IF ROW(NEW.state,NEW.reason,NEW.run_id,NEW.original_run_id,NEW.attempts,NEW.terminal_outcome,NEW.dispatch_committed_at)
      IS DISTINCT FROM ROW(OLD.state,OLD.reason,OLD.run_id,OLD.original_run_id,OLD.attempts,OLD.terminal_outcome,OLD.dispatch_committed_at) THEN
      IF NEW.state_version<>OLD.state_version+1 THEN
        RAISE EXCEPTION 'Task launch transition requires the next state version'
          USING ERRCODE='23514',CONSTRAINT='task_launch_intents_state_version';
      END IF;
    ELSIF NEW.state_version<>OLD.state_version THEN
      RAISE EXCEPTION 'Lease renewal cannot invent a task launch transition'
        USING ERRCODE='23514',CONSTRAINT='task_launch_intents_state_version';
    END IF;
  ELSE
    IF NEW.input_snapshot->'version' IS DISTINCT FROM '2'::jsonb
      OR NEW.settings_snapshot->'version' IS DISTINCT FROM '2'::jsonb
      OR NOT (jsonb_typeof(NEW.settings_snapshot->'capabilityResolutionDigest')='string' AND NEW.settings_snapshot->>'capabilityResolutionDigest' ~ '^[0-9a-f]{64}$') IS TRUE
      OR NOT NEW.settings_snapshot ? 'resolvedCapabilitySet'
      OR NOT (NEW.settings_snapshot->>'kind'='flow' AND NEW.settings_snapshot->'resolvedCapabilitySet'->>'flowRevisionId'=NEW.settings_snapshot->>'flowRevisionId'
        AND jsonb_typeof(NEW.settings_snapshot->'resolvedCapabilitySet'->'capabilities')='array'
        AND jsonb_typeof(NEW.settings_snapshot->'resolvedCapabilitySet'->'mcps')='array'
        OR NEW.settings_snapshot->>'kind'='agent' AND NEW.settings_snapshot->'resolvedCapabilitySet'='null'::jsonb) IS TRUE THEN
      RAISE EXCEPTION 'New launches require complete version 2 execution snapshots'
        USING ERRCODE='23514',CONSTRAINT='task_launch_intents_execution_input_required';
    END IF;
    IF NOT (jsonb_typeof(NEW.input_snapshot->'clarifications')='array'
      AND jsonb_array_length(NEW.input_snapshot->'clarifications')<=20) IS TRUE THEN
      RAISE EXCEPTION 'Execution clarification projection exceeds its bound'
        USING ERRCODE='23514',CONSTRAINT='task_launch_intents_execution_input_required';
    END IF;
    IF EXISTS(SELECT 1 FROM jsonb_array_elements(NEW.input_snapshot->'clarifications') entry(value)
      LEFT JOIN task_clarifications clarification ON clarification.id=entry.value->>'id' AND clarification.task_id=NEW.task_id
      WHERE clarification.id IS NULL OR entry.value->'seq' IS DISTINCT FROM to_jsonb(clarification.seq)
        OR clarification.answered_at IS NULL OR clarification.superseded_at IS NOT NULL
        OR clarification.answer IS DISTINCT FROM entry.value->'answer'
        OR NOT (jsonb_typeof(entry.value->'question')='string' AND starts_with(clarification.question,entry.value->>'question')) IS TRUE)
      OR coalesce((SELECT jsonb_agg(entry.value->>'id') FROM jsonb_array_elements(NEW.input_snapshot->'clarifications') entry(value)),'[]'::jsonb)
        IS DISTINCT FROM coalesce((SELECT jsonb_agg(clarification.id ORDER BY clarification.seq,clarification.id)
          FROM (SELECT id,seq FROM task_clarifications WHERE task_id=NEW.task_id AND answered_at IS NOT NULL
            AND superseded_at IS NULL AND answer IS NOT NULL AND answer<>'null'::jsonb ORDER BY seq,id LIMIT 20) clarification),'[]'::jsonb) THEN
      RAISE EXCEPTION 'Execution clarification projection must freeze the current task context'
        USING ERRCODE='23514',CONSTRAINT='task_launch_intents_execution_input_required';
    END IF;
    IF NOT (
      NEW.input_snapshot ?& ARRAY['version','projectId','taskId','number','title','prompt','statementRevision','sourceVersion','target','deliveryTarget','clarifications']
      AND NEW.settings_snapshot ?& ARRAY['version','kind','workspace','agentId','definitionSha256','flowId','flowRefId','flowRevisionId','packageInstallId','sessions','baseBranch','baseCommit','targetBranch','promotionMode','autoPromote','deliveryPolicy','executionPolicy','taskSettingsDigest','resolutionToken']
      AND jsonb_typeof(NEW.input_snapshot->'number')='number' AND (NEW.input_snapshot->>'number')::numeric>0
      AND jsonb_typeof(NEW.input_snapshot->'target')='string' AND length(NEW.input_snapshot->>'target') BETWEEN 1 AND 256
      AND jsonb_typeof(NEW.input_snapshot->'deliveryTarget')='string' AND length(NEW.input_snapshot->>'deliveryTarget') BETWEEN 1 AND 256
      AND (NEW.settings_snapshot->>'kind'='flow' AND NEW.settings_snapshot->>'workspace'='worktree' AND length(NEW.settings_snapshot->>'flowId') BETWEEN 1 AND 256
        AND length(NEW.settings_snapshot->>'flowRefId') BETWEEN 1 AND 256
        AND length(NEW.settings_snapshot->>'flowRevisionId') BETWEEN 1 AND 256
        OR NEW.settings_snapshot->>'kind'='agent' AND NEW.settings_snapshot->>'workspace' IN ('none','repo_read','worktree') AND length(NEW.settings_snapshot->>'agentId') BETWEEN 1 AND 256
        AND NEW.settings_snapshot->>'definitionSha256' ~ '^[0-9a-f]{64}$')
      AND length(NEW.settings_snapshot->>'baseBranch') BETWEEN 1 AND 256
      AND length(NEW.settings_snapshot->>'targetBranch') BETWEEN 1 AND 256
      AND NEW.settings_snapshot->>'promotionMode' IN ('local_merge','rebase_merge','pull_request')
      AND NEW.settings_snapshot->>'taskSettingsDigest' ~ '^[0-9a-f]{64}$'
      AND NEW.settings_snapshot->>'resolutionToken' ~ '^[0-9a-f]{64}$'
      AND jsonb_typeof(NEW.settings_snapshot->'sessions')='array'
    ) IS TRUE THEN
      RAISE EXCEPTION 'Task launch snapshots are incomplete or malformed'
        USING ERRCODE='23514',CONSTRAINT='task_launch_intents_snapshot_check';
    END IF;
    FOR slot IN SELECT value FROM jsonb_array_elements(NEW.settings_snapshot->'sessions') LOOP
      IF NOT (jsonb_typeof(slot)='object' AND slot ?& ARRAY['sessionName','runnerId','runnerSnapshot','runnerConfigDigest']
        AND jsonb_typeof(slot->'sessionName')='string' AND length(slot->>'sessionName') BETWEEN 1 AND 256
        AND jsonb_typeof(slot->'runnerId')='string' AND length(slot->>'runnerId') BETWEEN 1 AND 256
        AND jsonb_typeof(slot->'runnerSnapshot')='object' AND slot->'runnerSnapshot'->>'id'=slot->>'runnerId'
        AND NOT slot->'runnerSnapshot' ?| ARRAY['env','provider']
        AND slot->>'runnerConfigDigest' ~ '^[0-9a-f]{64}$'
        AND NOT slot->>'sessionName'=ANY(seen_slots)) IS TRUE THEN
        RAISE EXCEPTION 'Task launch runner metadata must be unique, bounded and credential-free'
          USING ERRCODE='23514',CONSTRAINT='task_launch_intents_snapshot_check';
      END IF;
      seen_slots:=array_append(seen_slots,slot->>'sessionName');
    END LOOP;
    SELECT * INTO target FROM tasks WHERE id=NEW.task_id AND project_id=NEW.project_id FOR SHARE;
    IF NOT FOUND OR target.revision<>NEW.task_revision OR target.qualification_input_revision<>NEW.input_revision
      OR target.title IS DISTINCT FROM NEW.input_snapshot->>'title' OR target.prompt IS DISTINCT FROM NEW.input_snapshot->>'prompt' THEN
      RAISE EXCEPTION 'Task launch must freeze the current task input'
        USING ERRCODE='23514',CONSTRAINT='task_launch_intents_input_current';
    END IF;
    IF NEW.state<>'queued' OR NEW.run_id IS NOT NULL OR NEW.original_run_id IS NOT NULL OR NEW.state_version<>1
      OR NEW.dispatch_committed_at IS NOT NULL OR NEW.attempts<>0 THEN
      RAISE EXCEPTION 'A new launch starts queued without execution authority'
        USING ERRCODE='23514',CONSTRAINT='task_launch_intents_initial_state';
    END IF;
    IF NEW.basis->>'kind'='automatic' THEN
      SELECT * INTO assessment FROM task_qualifications WHERE id=NEW.basis->>'qualificationId'
        AND project_id=NEW.project_id AND task_id=NEW.task_id;
      IF NOT FOUND OR assessment.publication_state<>'accepted' OR assessment.value->>'decision'<>'ready'
        OR assessment.input_revision<>target.qualification_input_revision OR assessment.input_digest IS DISTINCT FROM NEW.basis->>'qualificationInputDigest'
        OR assessment.id IS DISTINCT FROM target.current_qualification_id OR assessment.revision IS DISTINCT FROM target.current_qualification_revision
        OR to_jsonb(assessment.revision) IS DISTINCT FROM NEW.basis->'qualificationRevision'
        OR assessment.evidence_target IS DISTINCT FROM NEW.basis->>'evidenceTarget'
        OR assessment.evidence_sha IS DISTINCT FROM NEW.basis->>'evidenceSha'
        OR NEW.settings_snapshot->>'workspace'<>'none' AND assessment.evidence_sha IS DISTINCT FROM NEW.settings_snapshot->>'baseCommit' THEN
        RAISE EXCEPTION 'Automatic task launch requires current accepted qualification'
          USING ERRCODE='23514',CONSTRAINT='task_launch_intents_automatic_admission';
      END IF;
    END IF;
    IF NEW.basis->>'kind'='execution_child' AND NOT (
      target.qualification_mode='execution_child' AND target.qualification_child_proof=NEW.basis->'parent'
      AND EXISTS(SELECT 1 FROM runs parent WHERE parent.id=NEW.basis->'parent'->>'parentRunId'
        AND parent.project_id=NEW.project_id AND parent.agent_kind IS DISTINCT FROM 'operational'
        AND parent.status IN ('Running','NeedsInput','NeedsInputIdle','HumanWorking','WaitingOnChildren','Review')
        AND parent.task_id IS NOT DISTINCT FROM NEW.basis->'parent'->>'parentTaskId')
    ) IS TRUE THEN
      RAISE EXCEPTION 'Execution child launch requires its live admitted parent proof'
        USING ERRCODE='23514',CONSTRAINT='task_launch_intents_parent_admission';
    END IF;
  END IF;
  IF NEW.state='preparing' AND NOT (length(NEW.lease_token) BETWEEN 1 AND 256
      AND NEW.lease_expires_at>clock_timestamp() AND NEW.lease_expires_at<=clock_timestamp()+interval '61 seconds') IS TRUE THEN
    RAISE EXCEPTION 'Preparing launch requires a bounded current owner lease'
      USING ERRCODE='23514',CONSTRAINT='task_launch_intents_lease_required';
  END IF;
  IF NEW.run_id IS NOT NULL AND NOT EXISTS(SELECT 1 FROM runs WHERE id=NEW.run_id AND task_id=NEW.task_id
      AND project_id=NEW.project_id AND task_launch_intent_id=NEW.id) THEN
    RAISE EXCEPTION 'Task launch run binding does not match its request'
      USING ERRCODE='23514',CONSTRAINT='task_launch_intents_run_binding';
  END IF;
  IF NEW.state='settled' AND NEW.run_id IS NOT NULL AND NOT EXISTS(SELECT 1 FROM runs WHERE id=NEW.run_id AND status=NEW.terminal_outcome)
      OR NEW.state='cancelled' AND NEW.run_id IS NOT NULL AND NOT EXISTS(SELECT 1 FROM runs WHERE id=NEW.run_id AND status='Abandoned') THEN
    RAISE EXCEPTION 'Bound launch settlement requires its terminal run transition'
      USING ERRCODE='23514',CONSTRAINT='task_launch_intents_terminal_binding';
  END IF;
  RETURN NEW;
END $function$;--> statement-breakpoint
ALTER TABLE "workspaces" DROP CONSTRAINT "workspaces_handoff_shape_check";--> statement-breakpoint
ALTER TABLE "workspaces" DROP COLUMN "handoff_at";--> statement-breakpoint
ALTER TABLE "workspaces" DROP COLUMN "handoff_remote";--> statement-breakpoint
ALTER TABLE "workspaces" DROP COLUMN "handoff_branch";
```

### 4-Leg Verification Checklist (Task 4)

1. `web/lib/db/migrations/0419_rework_claim_failed_crashed.sql` (forward DDL + full `guard_task_launch_intent()`).
2. `web/lib/db/migrations/meta/_journal.json` (`idx: 419`, `tag: "0419_rework_claim_failed_crashed"`, monotonic `when` > `418`'s `when`).
3. `web/lib/db/migrations/meta/0419_snapshot.json` (clean delta from `0418_snapshot.json`: add `handoff_branch`, `handoff_remote`, `handoff_at` to `tables["public.workspaces"].columns`, and `workspaces_handoff_shape_check` to `tables["public.workspaces"].checkConstraints` with `value` matching `web/lib/db/schema.ts` character-for-character).
4. `web/lib/db/schema.ts` + `docs/db/erd.dbml` (`drizzle-kit generate` reports zero schema diff; `pnpm --filter maister-web db:erd --check` passes).

Note: No new indexes are required because `workspaces_run_created_idx` (migration `0410`) and `node_attempts_run_idx` already cover all hot-path reads.

---

## System-analytics contract

`docs/system-analytics/run-continuation.md` MUST satisfy `docs/CLAUDE.md`:

- **R2**: Mermaid is the only authored diagramming language, every diagram stays `< 50,000` chars and `<= 25` nodes, and every diagram is preceded by a one-sentence prose annotation naming its purpose.
- **R5**: Exact section order: Purpose → Domain entities → State machine (`stateDiagram-v2`) → Process flows → `## Host-pressure park` → `## Failed and Crashed node rework claim (Implemented — ADR-228)` → Expectations → Edge cases → Linked artifacts.
- **R5a**: Expectations MUST contain `<= 12` normative RFC-2119 bullets (one sentence each, testable, referencing identifiers verbatim, no duplication of diagrams or Edge cases).
- **R6**: Every described piece carries `(Implemented)` / `(Designed)` / `(Phase 2)`; no milestone labels (`M11a`, `M43`, etc.).
- **R7**: Cross-reference ADRs rather than restating their rationale.

Companion updates shipped alongside ADR-228: `docs/system-analytics/manual-takeover.md`, `docs/system-analytics/workbench-git.md`, `docs/system-analytics/workbench-lifecycle.md`, `docs/system-analytics/README.md`, `docs/database-schema.md`, `docs/db/runs-domain.md`, `docs/db/erd.dbml`, `docs/error-taxonomy.md`, `docs/screens/runs/flow-run.md`, `docs/api/web.openapi.yaml`, and `docs/api/async/outbound-webhooks.asyncapi.yaml`.

---

## Acceptance criteria traceability

`unit` = `vitest --project unit`; `integ` = `vitest --project integration` (real PG16 + real git).

| AC | Criterion | Requirements | Test ID & Project |
| --- | --- | --- | --- |
| **AC-FC1** | Migration `0419` enforces `workspaces_handoff_shape_check` (all-null or all-non-null), `guard_task_launch_intent()` admits `settled → run_bound` for `Failed` iff an open `failed_rework_claim` row exists (and rejects without it), `drizzle-kit generate` has zero diff, and `db:erd --check` passes. | REQ-FC4, REQ-FC8 | **T-FC1** (`integ`, `web/lib/db/__tests__/migration-rework-claim-failed-crashed.integration.test.ts`) |
| **AC-FC2** | `failed_rework_claim`, `crashed_rework_claim`, and `actionCompletion.source = "human_rework"` are excluded from `rework.maxLoops` (`nonCorrectionAttemptCount`) AND BOTH Observatory counters (`retryCount`, `reworkCount`); `review_rework_claim` remains unchanged; `claimTakeover` preserves `reworkBaseline`. | REQ-FC5, REQ-FC17 | **T-FC2** (`unit`, `web/lib/flows/graph/__tests__/operator-restart-budget.test.ts` + `web/lib/queries/__tests__/observatory-operator-restarts.test.ts`) |
| **AC-FC3** | `createWorkbenchHandoffBranch` persists `handoff_branch`/`handoff_remote`/`handoff_at` atomically on push success and leaves them `NULL` on push failure; `loadWorkbenchGitFacts` projects them. | REQ-FC8 | **T-FC3** (`unit`, `web/lib/workbench-lifecycle/__tests__/handoff.test.ts`) |
| **AC-FC4** | `assertReworkClaimEligible` admits `{Review, Failed, Crashed}` and refuses every disallowed status & top-level allow-list term (`companyId`, `agentKind`, `parentRunId`, `shared`, `isLaunchedLineage`, `isSpecialistLinked`, `projectArchivedAt`, `removedAt`, `archivedAt`, `claimBusy`, non-legacy workspace); `resolveFailedOrCrashedClaimAnchor` admits `{ai_coding, cli, check}` (Failed or open Running, including `discard-only`) and refuses `{judge, human, form, orchestrator, consensus, wait}` or missing anchor. | REQ-FC1, REQ-FC2 | **T-FC4** (`unit`, `web/lib/runs/__tests__/rework-claim-eligibility.test.ts`) |
| **AC-FC5** | `resolveFailedReturnMode` enforces `cli`/`check` → `restart_node` only and `ai_coding` → default `complete_node` + opt-in `restart_node`; `evaluateCompleteNodePreflight` refuses `output.result.required: true` and `decide.from: "output.*"` with typed `PRECONDITION` reasons. | REQ-FC11, REQ-FC12 | **T-FC5** (`unit`, `web/lib/runs/__tests__/rework-claim-eligibility.test.ts`) |
| **AC-FC6** | `openReworkClaimOwnerUserId` + `deriveWorkbenchGitActions` grant `Commit`/`Discard`/`Publish`/`Handoff`/`Sync`/`Open PR`/`Reattach` to the owner of `failed_rework_claim` and `crashed_rework_claim`, refuse non-owners with `human-owned`, and keep `stop`/`archive`/`drop`/`finalizePr` disabled for all. | REQ-FC6 | **T-FC6** (`unit`, `web/lib/workbench-lifecycle/__tests__/policy-rework-claim-carve-out.test.ts` + `web/lib/workbench-git/__tests__/policy.test.ts`) |
| **AC-FC7** | `POST /rework-claim/claim` on `Failed` & `Crashed` (`discard-only`) admits dirty worktree, captures `claim_head_sha`, clears `scheduled_removal_at`, leaves open crashed attempt untouched, emits `run.rework_claimed` with `originStatus`/`anchorNodeType`, refuses `Crashed` with live supervisor session (`409 execution_host_not_quiescent`) or unreachable host (`503`), and enforces `Origin` on `Failed`/`Crashed`. | REQ-FC1..FC5 | **T-FC7** (`integ`, `web/app/api/runs/[runId]/rework-claim/__tests__/rework-claim-failed-crashed.integration.test.ts`) |
| **AC-FC8** | Owner of a `Failed`/`Crashed` rework claim succeeds on real Git panel actions (`Publish`, `Handoff`, `Commit`) while non-owner gets `403`/`human-owned`; `POST /takeover/return` refuses any rework claim (`review/failed/crashed`) with `409 PRECONDITION`. | REQ-FC6 | **T-FC8** (`integ`, `web/app/api/runs/[runId]/rework-claim/__tests__/rework-claim-failed-crashed.integration.test.ts`) |
| **AC-FC9** | Two-racer invariants: (a) two distinct `Failed` runs racing the last global flow slot (`MAISTER_MAX_CONCURRENT_RUNS=1`) serialize via `takeSchedulerLock` → 1 wins, 1 gets `409 CONFLICT` (never `Pending`); (b) stale `Failed` run Claim after a newer task launch reservation → `409 CONFLICT launch_recovery_conflict`; (c) two concurrent Claims on same `Failed` run → 1 wins, 1 gets `409 CONFLICT` (never `23505`); (d) live lifecycle/promotion claim blocks Claim & Release. | REQ-FC1, REQ-FC4, REQ-FC5 | **T-FC9** (`integ`, `web/app/api/runs/[runId]/rework-claim/__tests__/rework-claim-failed-crashed.integration.test.ts`) |
| **AC-FC10** | `POST /rework-claim/release` returns `Failed` claim → `Failed` (restores `scheduled_removal_at`, settles `task_launch_intents` via trigger, calls `promoteNextPending`, allows subsequent new launch or re-claim) and returns `Crashed` claim → `Crashed` (preserves open crashed attempt intact + standard `Recover` still succeeds). | REQ-FC7 | **T-FC10** (`integ`, `web/app/api/runs/[runId]/rework-claim/__tests__/rework-claim-failed-crashed.integration.test.ts`) |
| **AC-FC11** | `ingestForReworkReturn` resolves `published` vs server-recorded `handoff` branches, refuses missing `handoff` (`handoff_branch_not_recorded`) or remote mismatch (`handoff_remote_mismatch`), preserves non-FF `PRECONDITION` payload, and treats missing remote/upstream as local-only no-op. | REQ-FC9 | **T-FC11** (`unit`, `web/lib/runs/__tests__/rework-claim-ingest.test.ts`) |
| **AC-FC12** | `captureReworkProducedFiles` confines `produces.path` lexically + via `realpath` inside `worktreePath` (rejects `../` and symlink escape), refuses missing required file with `PRECONDITION { reason: "missing_produced_file", path }`, checks non-path non-git required produces against `summary`, and atomically stages worktree files into `nodeRunDir/<path>`. | REQ-FC12 | **T-FC12** (`unit`, `web/lib/runs/__tests__/rework-claim-produces.test.ts`) |
| **AC-FC13** | Real-Git `published` round-trip: `Failed` dirty `ai_coding` → Claim → Commit + Publish → external clone pushes fix → Return `complete_node` with `summary` → FF ingest, `summary` exposed as `steps.<node>.output`, downstream node runs to `Review`; plus terminal `done` (no gates) checks `assertEvidenceReady("review")` and settles directly to `Review` + frees slot. | REQ-FC9, REQ-FC13, REQ-FC15 | **T-FC13** (`integ`, `web/app/api/runs/[runId]/rework-claim/__tests__/rework-claim-failed-crashed.integration.test.ts`) |
| **AC-FC14** | Real-Git `handoff` round-trip: `Crashed` `discard-only` → Claim → `POST /handoff-branch` (persists `workspaces.handoff_*`) → external clone pushes fix → Return `{ source: { kind: "handoff" } }` FF-ingests and continues; diverged handoff branch refuses `PRECONDITION` with SHAs/counts/instructions leaving branch, ledger, and `HumanWorking` unchanged. | REQ-FC8, REQ-FC9, REQ-FC13 | **T-FC14** (`integ`, `web/app/api/runs/[runId]/rework-claim/__tests__/rework-claim-failed-crashed.integration.test.ts`) |
| **AC-FC15** | Dirty worktree refuses Return (`409 CONFLICT dirty_worktree`); `Failed`/`Crashed` Return with 0 commits past `claim_head_sha` refuses `409 CONFLICT { details.reason: "empty_commits_confirmation_required" }` with zero mutation and succeeds when retried with `allowEmptyCommits: true`; `Review` still strictly refuses 0 commits; Phase 2b tx rollback returns `503` leaving run `HumanWorking`. | REQ-FC10, REQ-FC13 | **T-FC15** (`integ`, `web/app/api/runs/[runId]/rework-claim/__tests__/rework-claim-failed-crashed.integration.test.ts`) |
| **AC-FC16** | Mode matrix & output contract integration: `cli`/`check` refuse `complete_node` and succeed `restart_node` without checkpoint rewind; `ai_coding` with `output.result.required` or `decide.from: output.*` refuses `complete_node` and succeeds `restart_node`; worktree file-based `output.produces` refuses when missing and captures `current` artifact readable via `resolveArtifactContent` when present; `run.rework_returned` carries `{ originStatus, returnMode, source }`. | REQ-FC11..FC14 | **T-FC16** (`integ`, `web/app/api/runs/[runId]/rework-claim/__tests__/rework-claim-failed-crashed.integration.test.ts`) |
| **AC-FC17** | Gates-only `complete_node` execution: `ai_coding` with `pre_finish.gates` (`command_check` + `artifact_required` `must_not_touch`) runs `runNodeGates` with **ZERO** ACP `session.create`/`session.prompt` calls and **ZERO** worktree capability-materialization writes; passing gates route via `decide`/`transitions.success` (or settle `Review` if terminal `done`); failing blocking gate fails attempt & Run to `Failed` enabling a second Claim→Fix→Return pass to succeed. | REQ-FC15 | **T-FC17** (`integ`, `web/app/api/runs/[runId]/rework-claim/__tests__/rework-claim-failed-crashed.integration.test.ts`) |
| **AC-FC18** | `rework.maxLoops` exhaustion rescue + Observatory end-to-end: Run that exhausted `rework.maxLoops` into `Failed` is claimed and rescued via both `complete_node` and `restart_node`, `reworkBaseline` survives Claim, and Observatory auto-correction counters (`retryCount`, `reworkCount`) exclude all human rework attempts. | REQ-FC17 | **T-FC18** (`integ`, `web/app/api/runs/[runId]/rework-claim/__tests__/rework-claim-failed-crashed.integration.test.ts`) |
| **AC-FC19** | `runTakeoverReturnRecoverySweep` recovers: S2 (`Failed`/`Crashed` `restart_node` and no-gates `complete_node` with 0 stale gates), S3 (`complete_node` WITH `pre_finish.gates` open `human_rework` attempt, running gates without agent spawn), AND negative case proving a run that already ran a post-return node and advanced to a later node is NOT spuriously re-dispatched. | REQ-FC16 | **T-FC19** (`integ`, `web/app/api/runs/[runId]/rework-claim/__tests__/rework-claim-failed-crashed.integration.test.ts`) |
| **AC-FC20** | `RunContinuationActions` renders Claim on `Failed`/`Crashed`, Git panel dirty-worktree guidance link while `HumanWorking`, `ai_coding` mode radio (with disabled `complete_node` preflight message), `cli`/`check` restart-only notice, handoff source selector when `handoffSource` present, `summary` input, and `empty_commits_confirmation_required` inline confirmation resubmit; EN↔RU parity & `CLIENT_NAMESPACES` exactness pass. | REQ-FC18 | **T-FC20** (`unit`, `web/components/runs/__tests__/run-continuation-actions.test.ts` + `web/lib/__tests__/i18n-client-namespaces.test.ts` + `web/lib/__tests__/i18n-parity.test.ts`) |
| **AC-FC21** | Server read models (`getRunDetail` `deriveRunContinuation`, `queries/board.ts`, `queries/work-table.ts`) expose `Failed`/`Crashed` claim availability, `completeNodeDisabledReason`, `handoffSource`, and render non-human-anchored `HumanWorking` claims with their real owner user. | REQ-FC18 | **T-FC21** (`integ`, `web/app/api/runs/[runId]/rework-claim/__tests__/rework-claim-failed-crashed.integration.test.ts`) |
| **AC-FC22** | Full regression & contract gates pass with 0 failures: existing ADR-160/ADR-181/takeover/recover/launch-continuation suites, `typecheck`, `lint` (0 new warnings), `test:unit`, `validate:docs:all`, `validate:contracts`, `db:erd --check`, and all `AC-FC1..AC-FC21` mapped to green `T-FC*` tests. | All | **T-FC22** (Phase 5 conformance & CI gate walk) |

---

## Non-goals (this change)

- No merge, rebase, or AI conflict resolution on ingest (fast-forward only; divergence refuses `PRECONDITION`).
- No `host_owned` local ingest (strictly `ownership_kind = 'legacy_path'` with local `worktreePath`).
- No `judge`, `human`, `form`, `orchestrator`, `consensus`, or `wait` node claiming (`FAILED_CLAIM_ANCHOR_NODE_TYPES = ["ai_coding", "cli", "check"]`).
- No `run_kind ∈ {agent, scratch}`, no `company_id IS NOT NULL`, no `parent_run_id IS NOT NULL`, no `workspace_mode = 'shared'`, no launched evaluation lineage, no `specialist_run_links` runs.
- No new `runs.status` value, no new `node_attempts.status` value, no new `MaisterErrorCode`, no new `domain_events.kind` value, and no new environment variables.
- No `complete_node` when `node.output.result.required === true` or `node.decide.from` starts with `"output."` (use `restart_node`).

## Linked artifacts

- Plan: [`../plans/extend_rework_claim_nodes.md`](../plans/extend_rework_claim_nodes.md)
- Precedent spec: [`run-continuation-controls.spec.md`](run-continuation-controls.spec.md)
- ADRs: [ADR-228](../../docs/decisions/adr-228.md), [ADR-160](../../docs/decisions/adr-160.md) in [`docs/decisions.md`](../../docs/decisions.md)
- Analytics: [`docs/system-analytics/run-continuation.md`](../../docs/system-analytics/run-continuation.md), [`manual-takeover.md`](../../docs/system-analytics/manual-takeover.md), [`workbench-git.md`](../../docs/system-analytics/workbench-git.md)
- API & Webhooks: [`docs/api/web.openapi.yaml`](../../docs/api/web.openapi.yaml), [`docs/api/async/outbound-webhooks.asyncapi.yaml`](../../docs/api/async/outbound-webhooks.asyncapi.yaml)
- DB & Errors & Screen: [`docs/database-schema.md`](../../docs/database-schema.md), [`docs/db/runs-domain.md`](../../docs/db/runs-domain.md), [`docs/error-taxonomy.md`](../../docs/error-taxonomy.md), [`docs/screens/runs/flow-run.md`](../../docs/screens/runs/flow-run.md)
