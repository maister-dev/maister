# Implementation Plan: Extend ADR-160 Rework Claim to Failed and Crashed Flow Nodes

Branch: `extend_rework_claim_nodes` (worktree; no new branch created)
Created: 2026-11-29
Refined: 2026-11-29 (SDD + per-task RED→GREEN→REFACTOR TDD pass)

## Settings
- Testing: yes — TDD (`RED → GREEN → REFACTOR`) per implementation task; unit (`--project unit`) + real-PG/real-Git integration (`--project integration`); zero trivial or overlapping tests
- Logging: verbose (`pino` `DEBUG` on eligibility/anchor/preflight/CAS/lock/git/sweep boundaries, `INFO` on state commits, `WARN` on typed refusals, `ERROR` on unhandled failures; secrets never logged)
- Docs: yes — Phase 0 SDD spec + ADR + system analytics + OpenAPI/AsyncAPI + DB ERD frozen BEFORE code; mandatory docs checkpoint at completion

## Roadmap Linkage
Milestone: "none"
Rationale: Skipped by user — standalone continuation capability extending ADR-160 independently of Stage C/D milestones.

---

## Reserved Numbers (Allocated Up Front)

| Artifact | Number | Source of Truth |
|---|---|---|
| ADR | **ADR-228** | `docs/decisions/adr-227.md` is max at HEAD (`docs/decisions.md` index) |
| ADR amendment | **ADR-160** | Dated `**Amendments:**` bullet appended to `docs/decisions/adr-160.md` and mirrored in `docs/decisions.md` (original decision prose immutable) |
| Drizzle migration | **`0419_rework_claim_failed_crashed`** | `web/lib/db/migrations/meta/_journal.json` `max(idx) = 418` (`0418_product_publication_recovery`) |

- **4-leg migration contract**: SQL (`0419_rework_claim_failed_crashed.sql`) + `_journal.json` entry (monotonic `when`) + `meta/0419_snapshot.json` (authoring from `0418_snapshot.json` with exact delta) + `web/lib/db/schema.ts` — verified by `drizzle-kit generate` reporting zero schema diff and `pnpm --filter maister-web db:erd --check`.
- **Rebase/renumber pass**: If parallel branches claim `ADR-228` or migration `0419` on `master` before merge, run a dedicated renumber pass after rebasing (including prose greps `pre-0419`/`since 0419` and `scripts/validate-docs-adr-anchors.mjs`).

---

## Verified Anchors (Read at HEAD Before Designing)

Every fact below was verified directly against source files in this worktree. Tasks must not contradict these anchors.

| # | Fact | Location |
|---|---|---|
| **A1** | `runs_task_launch_execution_reservation` (`BEFORE UPDATE OF status ON runs`) requires `task_launch_intents.state = 'run_bound'` **before** `runs.status` transitions `Failed \| Crashed → HumanWorking`. | `web/lib/db/migrations/0224_task_launch_dispatch_receipt.sql:67-80` |
| **A2** | `guard_task_launch_intent()` currently allows `settled → run_bound` for `OLD.terminal_outcome = 'Crashed'`, and for `OLD.terminal_outcome = 'Failed'` **only** when an active `placement_reason = 'node_restart'` exists. Migration `0419` MUST extend this trigger to also admit an open `failed_rework_claim` row on a `Failed` top-level project Flow. | `web/lib/db/migrations/0366_failed_flow_node_restart.sql:59-67` |
| **A3** | `runs_settle_task_launch` (`AFTER UPDATE OF status ON runs DEFERRABLE INITIALLY DEFERRED`) automatically settles `task_launch_intents` from `run_bound → settled` with `terminal_outcome = NEW.status` when `runs.status` transitions to `Failed \| Crashed \| Done \| Abandoned`. Release (`HumanWorking → Failed \| Crashed`) gets this automatically at commit. | `web/lib/db/migrations/0224_task_launch_dispatch_receipt.sql:42-65` |
| **A4** | `guard_task_launch_shared_reservation()` blocks legacy runs (`task_launch_intent_id IS NULL`) transitioning into `HumanWorking` if an active `task_launch_intents` row already owns the task (`23514`, constraint `task_launch_shared_reservation`). | `web/lib/db/migrations/0225_task_launch_agent_preparation.sql:557-591` |
| **A5** | `tasks.status` stays `InFlight` when a Flow run fails (the board derives the `Backlog` column dynamically from latest run status `Failed`; `task_launch_intents` is the real launch reservation fence). Claim/Release do NOT mutate `tasks.status`. | `web/lib/board.ts:67-111`, `web/lib/runs/recover.ts` |
| **A6** | `workspaces` currently stores `published_branch` / `published_remote` / `published_at` (with `workspaces_published_shape_check`), and **no** handoff columns. `createWorkbenchHandoffBranch` clears its transient lifecycle claim on `"done"` without persisting branch/remote metadata. | `web/lib/db/schema.ts:6166-6397`, `web/lib/workbench-lifecycle/service.ts:1714-1750` |
| **A7** | `workspaces.scheduled_removal_at` is `NULL` on ordinary `Failed` flow runs; retention GC includes `Failed` via `WORKTREE_TTL_RUN_STATUSES` with fallback `COALESCE(scheduled_removal_at, runs.ended_at + gcAgeDays())`. `HumanWorking` is excluded from `WORKTREE_TTL_RUN_STATUSES`; clearing `scheduled_removal_at = NULL` on Claim also clears any prior GC retry/reattach timestamp. | `web/lib/gc/workspace-gc.ts:296-306`, `web/lib/runs/run-status-sets.ts:35-38` |
| **A8** | `node_attempts.decision` is plain nullable `text` with **no DB CHECK**. `node_attempts_action_completion_check` validates `{ version: 1, promptOrdinal: action_prompt_ordinal, result: { ok: boolean, ... }, originalOutput: {...} }` and permits additional metadata fields (`source: "human_rework"`). | `web/lib/db/schema.ts:7118,7228-7231` |
| **A9** | `runner-graph.ts` calls `materializeNodeCapabilities` (`:4166-4320`) **before** `if (completedAction)` (`:4338`). Leaving that unchanged on a `human_rework` gates-only attempt would write `.claude/settings.local.json` into the clean worktree and call `admin.diagnostics()` before `command_check` / `must_not_touch` gates run. | `web/lib/flows/graph/runner-graph.ts:4166-4383` |
| **A10** | `legacyMutationEvidence` for `must_touch`/`must_not_touch` gates reads `startHead` from `readNodeStartHead(runDir, node.id)` (falling back to `cumulative.base`) and reads `ctx.restrictionPaths` — it does not require `workspaceCheckpointRef` or worktree capability materialization. | `web/lib/flows/graph/gates-exec.ts:948-1027` |
| **A11** | `reduceLedger` (`web/lib/flows/context.ts:34-57`) implements highest-attempt-wins per `nodeId` across ALL `node_attempts` rows and maps `steps[nodeId].output = truncateOutput(na.stdout, cap)`. Storing human `summary` on `stdout` exposes it automatically as `steps.<nodeId>.output`. | `web/lib/flows/context.ts:34-57` |
| **A12** | `claimTakeover` (`ledger.ts:578-588`) currently omits `reworkBaseline` (inserting `NULL`), which silently resets a prior `rework.resetTargets` baseline to `0`. | `web/lib/flows/graph/ledger.ts:555-604` |
| **A13** | `fetchStrandedTakeoverRuns` (`resume-recovery.ts:444-520`) requires `staleGates.length > 0`, scans all historical takeover rows instead of latest-per-run, and filters `freshReentry` by `node_id = current_step_id` (risking false positives after multi-hop progress). | `web/lib/runs/resume-recovery.ts:430-520` |
| **A14** | `web/app/api/runs/[runId]/takeover/return/route.ts:250` does NOT check `active.decision` — leaving a cross-route bypass if called on a rework claim. | `web/app/api/runs/[runId]/takeover/return/route.ts:250-290` |
| **A15** | `web/lib/queries/board.ts:703` and `web/lib/queries/work-table.ts:304` filter active `HumanWorking` owner queries by `eq(nodeAttempts.nodeType, "human")`, hiding the owner for claims anchored on `ai_coding \| cli \| check`. | `web/lib/queries/board.ts:690-715`, `web/lib/queries/work-table.ts:281-308` |
| **A16** | `abandon/route.ts:199-203` already handles `HumanWorking` via `releaseHumanWorking` → `markAbandoned` (closing the claim row and settling `task_launch_intents` via `runs_settle_task_launch`). | `web/app/api/runs/[runId]/abandon/route.ts:194-216` |
| **A17** | `outbound-webhooks.asyncapi.yaml` sets `additionalProperties: false` on `DataRunReworkClaimed` and `DataRunReworkReturned`; `domain_events_kind_check` already includes `run.rework_claimed` and `run.rework_returned` (no new event kinds needed). | `docs/api/async/outbound-webhooks.asyncapi.yaml:590-644`, `web/lib/db/schema.ts:10710-10713` |
| **A18** | `web/vitest.workspace.ts` already globs `lib/**/*.test.ts`, `components/**/*.test.ts`, `app/**/__tests__/**/*.test.ts` (`unit`) and `lib/**/*.integration.test.ts`, `app/**/*.integration.test.ts` (`integration`). `web/i18n/client-namespaces.ts` already includes `"runContinuation"`, `"run"`, `"checkoutContext"`, `"apiErrors"`. | `web/vitest.workspace.ts:27-77`, `web/i18n/client-namespaces.ts:15-63` |

---

## Spec-Driven Development (SDD) Contract

**The frozen SDD specification is the single source of truth for WHAT; this plan is the source of truth for HOW and in what order.**

Task 0 creates [`.ai-factory/specs/failed-crashed-rework-claim.spec.md`](../specs/failed-crashed-rework-claim.spec.md) (following [`.ai-factory/specs/run-continuation-controls.spec.md`](../specs/run-continuation-controls.spec.md)), containing:
1. Normative requirement catalog **`REQ-FC1`..`REQ-FC18`** (RFC-2119 MUST/NEVER, each naming its exact enforcement point).
2. Exact OpenAPI 3.0.3 (`web.openapi.yaml`) and AsyncAPI 2.6.0 (`outbound-webhooks.asyncapi.yaml`) wire schemas, per-route identifier trust tables, and typed error `details.reason` catalog.
3. Exact Migration `0419` forward DDL, trigger SQL, rollback SQL, and 4-leg verification checklist.
4. System-analytics contract complying with `docs/CLAUDE.md` R2, R4, R5, R5a, R6, R7.
5. Complete **1:1 Acceptance Criteria Traceability Matrix (`AC-FC1`..`AC-FC22` → `T-FC1`..`T-FC22`)**.

**Binding SDD Rules:**
1. **No code task (Phases 1–4) begins until Phase 0 (Tasks 0–3) is frozen and passes `pnpm validate:docs:all` + `pnpm validate:contracts`.**
2. **Every implementation task cites the exact `REQ-FC*` and `AC-FC*` IDs it satisfies.** Work without a `REQ-FC*` is out of scope — amend the spec first or cut it.
3. **Every test block tags its `T-FC*` ID** in its `describe`/`it` title (e.g., `it("T-FC7: ...")`) so conformance is greppable from source.
4. **Spec drift is a defect.** If implementation uncovers a spec inaccuracy, amend `.spec.md`, ADR-228, analytics, and OpenAPI/AsyncAPI in the **same commit**.
5. **No phase exits with an unsatisfied `AC-FC*` or a red test.**

---

## TDD Charter & SOLID / KISS / DRY Standards

Implementation is **RED → GREEN → REFACTOR per task** (never test-after):

- **RED**: Write the named `T-FC*` test(s) first in the named Vitest project (`unit` or `integration`). Execute them and **observe them fail for the intended missing behavior/invariant**. A test that passes before implementation is a tautology — rewrite or delete it.
- **GREEN**: Implement the minimum spec-compliant code to turn those `T-FC*` tests green. No speculative flags, no unused options, no copy-pasted logic.
- **REFACTOR**: Clean up structure under green tests enforcing:
  - **SOLID (SRP / DIP)**: Keep `app/api/runs/[runId]/rework-claim/*/route.ts` thin HTTP adapters (parse → auth → delegate → `errorResponse`, per `.ai-factory/rules/backend.md`). Separate pure domain rules (`rework-claim.ts`), git ingest (`rework-claim-ingest.ts`), worktree file capture (`rework-claim-produces.ts`), shared route error mapping (`rework-claim-http.ts`), and transactional orchestration (`rework-claim-service.ts`).
  - **KISS**: Reuse existing seams (`node_attempts.action_completion` + `isDurableContinuation`, `runs_settle_task_launch` trigger, `openReworkClaimOwnerUserId`, `runTakeoverReturnRecoverySweep`, `NON_CORRECTION_DECISIONS`, HeroUI v3 primitives). Zero new `runs.status`, zero new `MaisterErrorCode`, zero new env vars, zero new sweeps.
  - **DRY**: Single SSOT constants (`REWORK_CLAIM_DECISIONS`, `REWORK_CLAIM_ELIGIBLE_STATUSES`, `FAILED_CLAIM_ANCHOR_NODE_TYPES`, `NON_CORRECTION_DECISIONS`), single `openReworkClaimOwnerUserId` predicate, single shared `reworkClaimErrorResponse` mapper across `claim`/`return`/`release`.
  - **Test hygiene (minimum overlap, zero trivial tests)**: Each invariant has **one** authoritative test at the lowest layer that truly exercises it (pure unit tests for allow-lists, anchor selection, mode matrix, output preflight, accounting math, path confinement, ingest remote resolution, policy matrix, UI states; real-Postgres/real-Git integration tests only for DB triggers, transactional CAS/locks/racers, real git FF round-trips, gates-only runner execution, and crash sweeps).

---

## Normative Requirements Summary (`REQ-FC1`..`REQ-FC18`)

> Frozen verbatim into `.ai-factory/specs/failed-crashed-rework-claim.spec.md` in Task 0.

| ID | Normative Requirement (RFC-2119) | Enforcement Point |
|---|---|---|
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

---

## Acceptance Criteria Traceability Matrix (`AC-FC1`..`AC-FC22` → `T-FC1`..`T-FC22`)

> Each `T-FC*` is the single authoritative test for its invariant — minimal overlap, zero trivial tests. `unit` = `vitest --project unit`; `integ` = `vitest --project integration` (real PG16 + real git).

| AC | Criterion | REQs | Test ID & Project |
|---|---|---|---|
| **AC-FC1** | Migration `0419` enforces `workspaces_handoff_shape_check` (all-null or all-non-null), `guard_task_launch_intent()` admits `settled → run_bound` for `Failed` iff an open `failed_rework_claim` row exists (and rejects without it), `drizzle-kit generate` has zero diff, and `db:erd --check` passes. | REQ-FC4, REQ-FC8 | **T-FC1** (`integ`, `web/lib/db/__tests__/migration-rework-claim-failed-crashed.integration.test.ts`) |
| **AC-FC2** | `failed_rework_claim`, `crashed_rework_claim`, and `actionCompletion.source = "human_rework"` are excluded from `rework.maxLoops` (`nonCorrectionAttemptCount`) AND BOTH Observatory counters (`retryCount`, `reworkCount`); `review_rework_claim` remains unchanged; `claimTakeover` preserves `reworkBaseline`. | REQ-FC5, REQ-FC17 | **T-FC2** (`unit`, `operator-restart-budget.test.ts` + `observatory-operator-restarts.test.ts`) |
| **AC-FC3** | `createWorkbenchHandoffBranch` persists `handoff_branch`/`handoff_remote`/`handoff_at` atomically on push success and leaves them `NULL` on push failure; `loadWorkbenchGitFacts` projects them. | REQ-FC8 | **T-FC3** (`unit`, `web/lib/workbench-lifecycle/__tests__/handoff.test.ts`) |
| **AC-FC4** | `assertReworkClaimEligible` admits `{Review, Failed, Crashed}` and refuses every disallowed status & top-level allow-list term (`companyId`, `agentKind`, `parentRunId`, `shared`, `isLaunchedLineage`, `isSpecialistLinked`, `projectArchivedAt`, `removedAt`, `archivedAt`, `claimBusy`, non-legacy workspace); `resolveFailedOrCrashedClaimAnchor` admits `{ai_coding, cli, check}` (Failed or open Running, including `discard-only`) and refuses `{judge, human, form, orchestrator, consensus, wait}` or missing anchor. | REQ-FC1, REQ-FC2 | **T-FC4** (`unit`, `web/lib/runs/__tests__/rework-claim-eligibility.test.ts` — migrates L50–65) |
| **AC-FC5** | `resolveFailedReturnMode` enforces `cli`/`check` → `restart_node` only and `ai_coding` → default `complete_node` + opt-in `restart_node`; `evaluateCompleteNodePreflight` refuses `output.result.required: true` and `decide.from: "output.*"` with typed `PRECONDITION` reasons. | REQ-FC11, REQ-FC12 | **T-FC5** (`unit`, `web/lib/runs/__tests__/rework-claim-eligibility.test.ts`) |
| **AC-FC6** | `openReworkClaimOwnerUserId` + `deriveWorkbenchGitActions` grant `Commit`/`Discard`/`Publish`/`Handoff`/`Sync`/`Open PR`/`Reattach` to the owner of `failed_rework_claim` and `crashed_rework_claim`, refuse non-owners with `human-owned`, and keep `stop`/`archive`/`drop`/`finalizePr` disabled for all. | REQ-FC6 | **T-FC6** (`unit`, `policy-rework-claim-carve-out.test.ts` + `workbench-git/__tests__/policy.test.ts`) |
| **AC-FC7** | `POST /rework-claim/claim` on `Failed` & `Crashed` (`discard-only`) admits dirty worktree, captures `claim_head_sha`, clears `scheduled_removal_at`, leaves open crashed attempt untouched, emits `run.rework_claimed` with `originStatus`/`anchorNodeType`, refuses `Crashed` with live supervisor session (`409 execution_host_not_quiescent`) or unreachable host (`503`), and enforces `Origin` on `Failed`/`Crashed`. | REQ-FC1..FC5 | **T-FC7** (`integ`, `rework-claim-failed-crashed.integration.test.ts`) |
| **AC-FC8** | Owner of a `Failed`/`Crashed` rework claim succeeds on real Git panel actions (`Publish`, `Handoff`, `Commit`) while non-owner gets `403`/`human-owned`; `POST /takeover/return` refuses any rework claim (`review/failed/crashed`) with `409 PRECONDITION`. | REQ-FC6 | **T-FC8** (`integ`, `rework-claim-failed-crashed.integration.test.ts`) |
| **AC-FC9** | Two-racer invariants: (a) two distinct `Failed` runs racing the last global flow slot (`MAISTER_MAX_CONCURRENT_RUNS=1`) serialize via `takeSchedulerLock` → 1 wins, 1 gets `409 CONFLICT` (never `Pending`); (b) stale `Failed` run Claim after a newer task launch reservation → `409 CONFLICT launch_recovery_conflict`; (c) two concurrent Claims on same `Failed` run → 1 wins, 1 gets `409 CONFLICT` (never `23505`); (d) live lifecycle/promotion claim blocks Claim & Release. | REQ-FC1, REQ-FC4, REQ-FC5 | **T-FC9** (`integ`, `rework-claim-failed-crashed.integration.test.ts`) |
| **AC-FC10** | `POST /rework-claim/release` returns `Failed` claim → `Failed` (restores `scheduled_removal_at`, settles `task_launch_intents` via trigger, calls `promoteNextPending`, allows subsequent new launch or re-claim) and returns `Crashed` claim → `Crashed` (preserves open crashed attempt intact + standard `Recover` still succeeds). | REQ-FC7 | **T-FC10** (`integ`, `rework-claim-failed-crashed.integration.test.ts`) |
| **AC-FC11** | `ingestForReworkReturn` resolves `published` vs server-recorded `handoff` branches, refuses missing `handoff` (`handoff_branch_not_recorded`) or remote mismatch (`handoff_remote_mismatch`), preserves non-FF `PRECONDITION` payload, and treats missing remote/upstream as local-only no-op. | REQ-FC9 | **T-FC11** (`unit`, `web/lib/runs/__tests__/rework-claim-ingest.test.ts`) |
| **AC-FC12** | `captureReworkProducedFiles` confines `produces.path` lexically + via `realpath` inside `worktreePath` (rejects `../` and symlink escape), refuses missing required file with `PRECONDITION { reason: "missing_produced_file", path }`, checks non-path non-git required produces against `summary`, and atomically stages worktree files into `nodeRunDir/<path>`. | REQ-FC12 | **T-FC12** (`unit`, `web/lib/runs/__tests__/rework-claim-produces.test.ts`) |
| **AC-FC13** | Real-Git `published` round-trip: `Failed` dirty `ai_coding` → Claim → Commit + Publish → external clone pushes fix → Return `complete_node` with `summary` → FF ingest, `summary` exposed as `steps.<node>.output`, downstream node runs to `Review`; plus terminal `done` (no gates) checks `assertEvidenceReady("review")` and settles directly to `Review` + frees slot. | REQ-FC9, REQ-FC13, REQ-FC15 | **T-FC13** (`integ`, `rework-claim-failed-crashed.integration.test.ts`) |
| **AC-FC14** | Real-Git `handoff` round-trip: `Crashed` `discard-only` → Claim → `POST /handoff-branch` (persists `workspaces.handoff_*`) → external clone pushes fix → Return `{ source: { kind: "handoff" } }` FF-ingests and continues; diverged handoff branch refuses `PRECONDITION` with SHAs/counts/instructions leaving branch, ledger, and `HumanWorking` unchanged. | REQ-FC8, REQ-FC9, REQ-FC13 | **T-FC14** (`integ`, `rework-claim-failed-crashed.integration.test.ts`) |
| **AC-FC15** | Dirty worktree refuses Return (`409 CONFLICT dirty_worktree`); `Failed`/`Crashed` Return with 0 commits past `claim_head_sha` refuses `409 CONFLICT { details.reason: "empty_commits_confirmation_required" }` with zero mutation and succeeds when retried with `allowEmptyCommits: true`; `Review` still strictly refuses 0 commits; Phase 2b tx rollback returns `503` leaving run `HumanWorking`. | REQ-FC10, REQ-FC13 | **T-FC15** (`integ`, `rework-claim-failed-crashed.integration.test.ts`) |
| **AC-FC16** | Mode matrix & output contract integration: `cli`/`check` refuse `complete_node` and succeed `restart_node` without checkpoint rewind; `ai_coding` with `output.result.required` or `decide.from: output.*` refuses `complete_node` and succeeds `restart_node`; worktree file-based `output.produces` refuses when missing and captures `current` artifact readable via `resolveArtifactContent` when present; `run.rework_returned` carries `{ originStatus, returnMode, source }`. | REQ-FC11..FC14 | **T-FC16** (`integ`, `rework-claim-failed-crashed.integration.test.ts`) |
| **AC-FC17** | Gates-only `complete_node` execution: `ai_coding` with `pre_finish.gates` (`command_check` + `artifact_required` `must_not_touch`) runs `runNodeGates` with **ZERO** ACP `session.create`/`session.prompt` calls and **ZERO** worktree capability-materialization writes; passing gates advance via `decide`/`transitions.success` (or settle `Review` if terminal `done`); failing blocking gate fails attempt & Run to `Failed` enabling a second Claim→Fix→Return pass to succeed. | REQ-FC15 | **T-FC17** (`integ`, `rework-claim-failed-crashed.integration.test.ts`) |
| **AC-FC18** | `rework.maxLoops` exhaustion rescue + Observatory end-to-end: Run that exhausted `rework.maxLoops` into `Failed` is claimed and rescued via both `complete_node` and `restart_node`, `reworkBaseline` survives Claim, and Observatory auto-correction counters (`retryCount`, `reworkCount`) exclude all human rework attempts. | REQ-FC17 | **T-FC18** (`integ`, `rework-claim-failed-crashed.integration.test.ts`) |
| **AC-FC19** | `runTakeoverReturnRecoverySweep` recovers: S2 (`Failed`/`Crashed` `restart_node` and no-gates `complete_node` with 0 stale gates), S3 (`complete_node` WITH `pre_finish.gates` open `human_rework` attempt, running gates without agent spawn), AND negative case proving a run that already ran a post-return node and advanced to a later node is NOT spuriously re-dispatched. | REQ-FC16 | **T-FC19** (`integ`, `rework-claim-failed-crashed.integration.test.ts`) |
| **AC-FC20** | `RunContinuationActions` renders Claim on `Failed`/`Crashed`, Git panel dirty-worktree guidance link while `HumanWorking`, `ai_coding` mode radio (with disabled `complete_node` preflight message), `cli`/`check` restart-only notice, handoff source selector when `handoffSource` present, `summary` input, and `empty_commits_confirmation_required` inline confirmation resubmit; EN↔RU parity & `CLIENT_NAMESPACES` exactness pass. | REQ-FC18 | **T-FC20** (`unit`, `run-continuation-actions.test.ts` + `i18n-client-namespaces.test.ts` + `i18n-parity.test.ts`) |
| **AC-FC21** | Server read models (`getRunDetail` `deriveRunContinuation`, `queries/board.ts`, `queries/work-table.ts`) expose `Failed`/`Crashed` claim availability, `completeNodeDisabledReason`, `handoffSource`, and render non-human-anchored `HumanWorking` claims with their real owner user. | REQ-FC18 | **T-FC21** (`integ`, `rework-claim-failed-crashed.integration.test.ts`) |
| **AC-FC22** | Full regression & contract gates pass with 0 failures: existing ADR-160/ADR-181/takeover/recover/launch-continuation suites, `typecheck`, `lint` (0 new warnings), `test:unit`, `validate:docs:all`, `validate:contracts`, `db:erd --check`, and all `AC-FC1..AC-FC21` mapped to green `T-FC*` tests. | All | **T-FC22** (Phase 5 conformance & CI gate walk) |

---

## Wire, DB & Structural Contracts (Locked Reference)

### Route Identifier Trust Table (Must Mirror into `docs/api/web.openapi.yaml` Descriptions)

| Route | Identifier / Field | Label | Trust / Derivation Rule |
|---|---|---|---|
| `POST /api/runs/{runId}/rework-claim/claim` | `runId` | `url-param` | Access-controlled via `loadRunProjectId` + `requireProjectAction(projectId, "answerHitl")` (+ `"recoverRun"` & `assertInteractiveLaunchOrigin(req)` for `Failed`/`Crashed`). |
| | `user.id` | `auth-context` | DB-authoritative `requireActiveSession()` / `interactiveTaskLaunchPrincipal()`. |
| | `projectId`, `originStatus`, `anchorNodeId`, `anchorNodeType`, `reentryNodeId`, `worktreePath`, `branch`, `claimHeadSha` | `server-state` | Derived strictly from DB + pinned manifest + local git HEAD. Empty request body. |
| `POST /api/runs/{runId}/rework-claim/release` | `runId` | `url-param` | Access-controlled via `loadRunProjectId` + `requireProjectAction(projectId, "answerHitl")`. |
| | `user.id` | `auth-context` | Must equal `active.ownerUserId` (`403 UNAUTHORIZED` otherwise). |
| | `originStatus`, `active.nodeId`, `scheduledRemovalAt` | `server-state` | Derived from `active.decision` provenance and `gcAgeDays()`. Empty request body. |
| `POST /api/runs/{runId}/rework-claim/return` | `runId` | `url-param` | Access-controlled via `loadRunProjectId` + `requireProjectAction(projectId, "answerHitl")`. |
| | `user.id` | `auth-context` | Must equal `active.ownerUserId` (`403 UNAUTHORIZED` otherwise). |
| | `originStatus`, `anchorNodeId`, `anchorNodeType`, `reentryNode`, `worktreePath`, `branch`, `parentRepoPath`, `published*`, `handoff*`, `claimHeadSha` | `server-state` | Derived strictly from locked DB rows + pinned manifest. Never read from body. |
| | `mode` | `body-controlled` | Strict enum `"complete_node" \| "restart_node"`; server-enforced against `originStatus` & `anchorNodeType`. |
| | `source` (`{ kind, remote? }`) & legacy `remote` | `body-controlled` | `kind` strict enum `"published" \| "handoff"`; `remote` allow-listed against `listRemotes()`; `"handoff"` cross-checked against recorded `workspaces.handoff_branch` & `workspaces.handoff_remote`. |
| | `summary` | `body-controlled` | Optional trimmed plain string ≤ 16,384 chars; persisted as `stdout` only. |
| | `allowEmptyCommits` | `body-controlled` | Optional boolean; permitted only on `Failed`/`Crashed` claims. |
| `POST /api/runs/{runId}/handoff-branch` | `runId` | `url-param` | Existing auth (`requireActiveSession` + `promoteRun` + `requireReworkClaimOwner` under lock when `HumanWorking`). |
| | `remote`, `handoffBranch` | `body-controlled` | Existing strict `remoteNameSchema` (allow-listed) + `branchNameSchema` (collision-checked); persisted to `workspaces.handoff_*` only after push succeeds. |

### Exact Migration `0419_rework_claim_failed_crashed.sql` Contract

- **Forward SQL**:
  ```sql
  ALTER TABLE "workspaces" ADD COLUMN "handoff_branch" text;--> statement-breakpoint
  ALTER TABLE "workspaces" ADD COLUMN "handoff_remote" text;--> statement-breakpoint
  ALTER TABLE "workspaces" ADD COLUMN "handoff_at" timestamp with time zone;--> statement-breakpoint
  ALTER TABLE "workspaces" ADD CONSTRAINT "workspaces_handoff_shape_check" CHECK ((("workspaces"."handoff_branch" IS NULL AND "workspaces"."handoff_remote" IS NULL AND "workspaces"."handoff_at" IS NULL) OR ("workspaces"."handoff_branch" IS NOT NULL AND "workspaces"."handoff_remote" IS NOT NULL AND "workspaces"."handoff_at" IS NOT NULL)));--> statement-breakpoint
  CREATE OR REPLACE FUNCTION public.guard_task_launch_intent()
   RETURNS trigger
   LANGUAGE plpgsql
  AS $function$
  -- Identical to 0366_failed_flow_node_restart.sql except lines 59-67 widened to:
  -- OLD.state='settled' AND NEW.state='run_bound' AND NEW.run_id=OLD.run_id AND (
  --   OLD.terminal_outcome='Crashed'
  --   OR OLD.terminal_outcome='Failed' AND (
  --     EXISTS(
  --       SELECT 1 FROM runs execution
  --       JOIN execution_assignments placement ON placement.id=execution.execution_assignment_id
  --       WHERE execution.id=NEW.run_id AND execution.status='Failed' AND execution.run_kind='flow'
  --         AND execution.company_id IS NULL AND execution.parent_run_id IS NULL
  --         AND placement.run_id=execution.id AND placement.state='active' AND placement.placement_reason='node_restart'
  --     )
  --     OR EXISTS(
  --       SELECT 1 FROM runs execution
  --       JOIN node_attempts claim_row ON claim_row.run_id=execution.id
  --       WHERE execution.id=NEW.run_id AND execution.status='Failed' AND execution.run_kind='flow'
  --         AND execution.company_id IS NULL AND execution.parent_run_id IS NULL
  --         AND claim_row.owner_user_id IS NOT NULL AND claim_row.ended_at IS NULL
  --         AND claim_row.decision='failed_rework_claim'
  --     )
  --   )
  -- )
  $function$;
  ```
- **Rollback SQL** (recorded in spec; valid when no active `failed_rework_claim` transition is in flight): restore `0366` `guard_task_launch_intent()` body, `DROP CONSTRAINT "workspaces_handoff_shape_check"`, drop `handoff_branch`, `handoff_remote`, `handoff_at`.
- **Indexes**: Hot-path reads on `workspaces` (`WHERE run_id = $1`) are already covered by `workspaces_run_created_idx` (migration `0410`); `node_attempts` queries by `run_id` are covered by `node_attempts_run_idx`. No new index needed.

### Lock Ordering, Two-Phase Commit & Crash Windows (CA1–CA7)

- **Fixed lock order** (never invert): `takeSchedulerLock(tx)` → `lockTaskLaunchReservation(tx, taskId)` (via `prepareTaskLaunchRecovery`) → `runs FOR UPDATE` → `workspaces FOR UPDATE`.
- **Crash windows** (all normative, covered by `T-FC15` / `T-FC19`):
  - **CA1** (Claim committed, response lost): `HumanWorking` + open claim row + `scheduled_removal_at = NULL`; retry hits CAS → `409 CONFLICT`.
  - **CA2** (Ingest FF + worktree file copy into `nodeRunDir` done, Phase 2b tx not committed): `HumanWorking`, zero ledger writes; retry is idempotent.
  - **CA3** (Return committed for `Review`, `restart_node`, or no-gates non-terminal `complete_node`, `runFlow` never dispatched): recovered by `runTakeoverReturnRecoverySweep` (S1/S2 — latest returned claim row, `NOT EXISTS` any non-takeover attempt with `started_at > takeover.started_at`).
  - **CA4** (Return committed for gates-only `complete_node`, `runFlow` never dispatched): recovered by `runTakeoverReturnRecoverySweep` (S3 — open `Running` attempt on `current_step_id` with `execution_assignment_id = activeAssignment.id`, `placement_reason = 'rework_return'`, `action_completion->>'source' = 'human_rework'`, `finish_continuation IS NULL`, no unexpired driver lease).
  - **CA5** (Partial Phase 2b write): impossible — single Postgres tx; rollback → `503 EXECUTOR_UNAVAILABLE`, run stays `HumanWorking`.
  - **CA6 / CA7** (Release or terminal no-gates `complete_node` committed, `promoteNextPending` killed): run already settled in `Review`/`Failed`/`Crashed`; next scheduler tick drains `Pending`.
- **Deployment touchpoints**: **None.** No new env vars, config files, sidecars, or ports. `Dockerfile`, `compose*.yml`, and `.env.example` require no changes.

### Contract Surface Checklist (Verified by `/aif-verify`)

| Surface Changed | Canonical Spec / Artifact |
|---|---|
| Formal SDD requirements & AC/test matrix | `.ai-factory/specs/failed-crashed-rework-claim.spec.md` |
| ADRs | `docs/decisions/adr-228.md`, `docs/decisions/adr-160.md` (amendment), `docs/decisions.md` |
| REST API (`claim`, `return`, `release`, `handoff-branch`) | `docs/api/web.openapi.yaml` (with per-route identifier trust tables) |
| Outbound webhooks (`run.rework_claimed`, `run.rework_returned`) | `docs/api/async/outbound-webhooks.asyncapi.yaml` (`additionalProperties: false` preserved) |
| Error refusal taxonomy (no new `MaisterErrorCode`) | `docs/error-taxonomy.md` |
| DB schema, CHECK, trigger & ERD | `0419_*.sql` + `_journal.json` + `meta/0419_snapshot.json` + `web/lib/db/schema.ts` + `docs/database-schema.md` + `docs/db/runs-domain.md` + `docs/db/erd.dbml` |
| System analytics (`docs/CLAUDE.md` R2/R5/R5a/R6) | `docs/system-analytics/run-continuation.md`, `docs/system-analytics/manual-takeover.md`, `docs/system-analytics/workbench-git.md` |
| Run detail screen reference | `docs/screens/runs/flow-run.md` |

---

## Commit Plan

- **Commit 1** (after Phase 0, Tasks 0–3): `docs(adr-228): freeze SDD spec, analytics, and API contracts for failed/crashed rework claim`
- **Commit 2** (after Phase 1, Tasks 4–6): `feat(db,rework-claim): add migration 0419, provenance accounting, and handoff branch persistence`
- **Commit 3** (after Phase 2, Tasks 7–9): `feat(rework-claim): extend eligibility, claim safety gates, release restoration, and takeover guard`
- **Commit 4** (after Phase 3, Tasks 10–12): `feat(rework-claim,flows): add handoff ingest, complete_node gates-only execution, and crash recovery`
- **Commit 5** (after Phase 4, Tasks 13–14): `feat(ui,i18n): surface failed/crashed rework claim, return controls, and non-human anchor owners`
- **Commit 6** (after Phase 5, Task 15): `docs(adr-228): flip status to Implemented after SDD conformance and full verification`

---

## Tasks

### Phase 0: SDD Spec, ADR, Analytics & API Contract Freeze (Docs-First)

> **Phase 0 Exit Criteria**: `.ai-factory/specs/failed-crashed-rework-claim.spec.md`, ADR-228 + ADR-160 amendment, system analytics (R2/R5/R5a/R6 compliant), DB docs, error taxonomy, screen doc, OpenAPI, and AsyncAPI are complete, mutually consistent, tagged `(Designed)`, and pass `pnpm validate:docs:all` and `pnpm validate:contracts`.

- [x] **Task 0: Author formal SDD specification `.ai-factory/specs/failed-crashed-rework-claim.spec.md`**
  - Create `.ai-factory/specs/failed-crashed-rework-claim.spec.md` modeled on `.ai-factory/specs/run-continuation-controls.spec.md`.
  - Freeze: Purpose, Verified Baseline (citing Anchors A1–A18), normative `REQ-FC1..REQ-FC18` with enforcement points, complete API & webhook wire contract (paths, request/response JSON shapes, status codes, typed `details.reason` catalog, per-route identifier trust tables), exact Migration `0419` forward & rollback SQL, system-analytics contract, Non-goals (no merge/rebase/AI conflict resolution on ingest, no `host_owned` local ingest, no `judge`/`human`/`orchestrator`/`consensus` claiming, no new `runs.status` or `MaisterErrorCode`), and the 1:1 `AC-FC1..AC-FC22 → T-FC1..T-FC22` traceability matrix.
  - **Files**: `.ai-factory/specs/failed-crashed-rework-claim.spec.md` (new)
  - **Logging requirements**: N/A (spec freeze).

- [x] **Task 1: Author ADR-228, amend ADR-160, and update `docs/decisions.md`** (depends on 0)
  - Create `docs/decisions/adr-228.md` (`Status: Accepted` / `Designed` until Phase 5, `Date: 2026-11-29`) capturing all locked architectural trade-offs and rejected alternatives: origin-status provenance (`failed_rework_claim` / `crashed_rework_claim`), allow-list & anchor selection (`ai_coding | cli | check`, admitting `discard-only`), `guard_task_launch_intent()` trigger extension vs minting a fake placement on Claim, durable `workspaces.handoff_*` vs unvalidated client branch names, gates-only `complete_node` via `actionCompletion.source = "human_rework"` + skipping worktree materialization vs adding a new runner status, `NON_CORRECTION_DECISIONS` + `human_rework` exclusion from `rework.maxLoops` & Observatory, and multi-hop-safe `runTakeoverReturnRecoverySweep` (S1/S2/S3).
  - Append a dated `**Amendments:**` bullet to `docs/decisions/adr-160.md` cross-referencing ADR-228 (leaving original decision text immutable).
  - Add `ADR-228` index row + stub to `docs/decisions.md` and mirror ADR-160's amended status in `docs/decisions.md` (enforced by `validate-docs-adr-anchors.mjs` + `validate-docs-indexes.mjs`).
  - **Files**: `docs/decisions/adr-228.md` (new), `docs/decisions/adr-160.md`, `docs/decisions.md`
  - **Logging requirements**: N/A (ADR authoring).

- [x] **Task 2: Update system analytics, DB docs, error taxonomy, and screen reference (`docs/CLAUDE.md` R2/R5/R5a/R6)** (depends on 0, 1)
  - Update `docs/system-analytics/run-continuation.md`:
    - Extend Feature A `stateDiagram-v2` with `Failed | Crashed → HumanWorking`, Release → `Review | Failed | Crashed`, Return (`restart_node` / `complete_node` with/without gates) → `Running` / `Review` / `Failed`.
    - Add a dedicated topical section `## Failed and Crashed node rework claim (Designed — ADR-228)` between Process flows and Expectations (per `docs/CLAUDE.md` R5) containing: anchor/mode-matrix flowchart, handoff/published Return sequence diagram, output-contract preflight rules, and gates-only execution flow.
    - Keep `## Expectations` strictly normative (RFC-2119, testable, each bullet naming its enforcement point, deduplicated to respect R5a), update the allow-list Refusal Matrix with every new refusal row, and expand the Crash Windows table to CA1–CA7. Link `.ai-factory/specs/failed-crashed-rework-claim.spec.md` and ADR-228 in `## Linked artifacts`.
  - Update `docs/system-analytics/manual-takeover.md` (boundary vs ADR-228 failed/crashed claims, `/takeover/return` refusal of rework claims, extended `runTakeoverReturnRecoverySweep` S1/S2/S3).
  - Update `docs/system-analytics/workbench-git.md` (ADR-181 `HumanWorking` owner carve-out widened to all 3 `REWORK_CLAIM_DECISIONS`; durable `workspaces.handoff_*` persisted by `POST /handoff-branch`).
  - Update `docs/database-schema.md` and `docs/db/runs-domain.md` (narrative + Mermaid `erDiagram` for `workspaces.handoff_branch`, `handoff_remote`, `handoff_at`, `workspaces_handoff_shape_check`, and `guard_task_launch_intent()`).
  - Update `docs/error-taxonomy.md` with typed cell entries (`execution_host_not_quiescent`, `launch_recovery_conflict`, `empty_commits_confirmation_required`, `dirty_worktree`, `handoff_branch_not_recorded`, `handoff_remote_mismatch`, `complete_node_unsupported_for_node_type`, `complete_node_requires_structured_output`, `complete_node_requires_decide_output`, `missing_produced_file`, `missing_produced_artifact`, `unsupported_anchor_node_type`, `no_failed_anchor_attempt`).
  - Update `docs/screens/runs/flow-run.md` (Claim on `Failed`/`Crashed`, dirty-worktree Git panel link, Return mode/source/summary/zero-commit UI).
  - **Files**: `docs/system-analytics/run-continuation.md`, `docs/system-analytics/manual-takeover.md`, `docs/system-analytics/workbench-git.md`, `docs/database-schema.md`, `docs/db/runs-domain.md`, `docs/error-taxonomy.md`, `docs/screens/runs/flow-run.md`
  - **Logging requirements**: N/A (docs only).

- [x] **Task 3: Update OpenAPI 3.0.3 & AsyncAPI 2.6.0 contracts and pass Phase 0 validation gates** (depends on 0, 1, 2)
  - Update `docs/api/web.openapi.yaml`:
    - Embed the per-route identifier trust table in the `description` of `claim`, `return`, `release`, and `handoff-branch` (matching repo convention at `web.openapi.yaml:7596-7627`) and use shared `$ref`s (`Unauthenticated`, `Forbidden`, `MaisterErrorBody`).
    - `POST /api/runs/{runId}/rework-claim/claim`: document `Failed`/`Crashed` admission, 200 payload (`worktreePath`, `branch`, `ownerUserId`, `originStatus`, `anchorNodeId`, `anchorNodeType`, nullable `reentryNodeId`/`reentrySource`), 409 examples (`notEligible`, `execution_host_not_quiescent`, `launch_recovery_conflict`, `capFull`), and 503 (`EXECUTOR_UNAVAILABLE`).
    - `POST /api/runs/{runId}/rework-claim/return`: add strict optional body schema (`remote?`, `mode?: enum[complete_node, restart_node]`, `source?: { kind: enum[published, handoff], remote? }`, `summary?` maxLength 16384, `allowEmptyCommits?`); 200 schema (`ok`, `runStatus: enum[Running, Review]`, `returnedCommitCount`, `fastForwarded`, `originStatus`, `returnMode`, `source`, nullable `reentryNodeId`); 409 examples (`empty_commits_confirmation_required`, `dirty_worktree`, `nonFastForward`, `handoff_branch_not_recorded`, `complete_node_*`, `missing_produced_file`, `missing_produced_artifact`).
    - `POST /api/runs/{runId}/rework-claim/release`: widen 200 `runStatus` enum to `[Review, Failed, Crashed]`; document `workspace_busy` 409.
    - `POST /api/runs/{runId}/handoff-branch`: document durable `workspaces.handoff_*` persistence.
  - Update `docs/api/async/outbound-webhooks.asyncapi.yaml`:
    - Update `DataRunReworkClaimed` (`originStatus?: enum[Review, Failed, Crashed]`, `anchorNodeType?`, nullable/optional `reentryNodeId`/`reentrySource`) and `DataRunReworkReturned` (`originStatus?: enum[Review, Failed, Crashed]`, `returnMode?: enum[reentry, complete_node, restart_node]`, `source?: enum[published, handoff, local]`, nullable `reentryNodeId`), keeping `additionalProperties: false` valid for both legacy and new payloads.
  - Run decomposed Phase 0 validation gates:
    1. `pnpm validate:docs:all`
    2. `pnpm validate:contracts`
  - **Files**: `docs/api/web.openapi.yaml`, `docs/api/async/outbound-webhooks.asyncapi.yaml`
  - **Logging requirements**: N/A (contract freeze; zero validator errors before entering Phase 1).

<!-- Commit checkpoint 1: tasks 0-3 -->

---

### Phase 1: Schema Migration, Provenance Accounting & Handoff Persistence (TDD)

> **Phase 1 Exit Criteria**: `T-FC1`, `T-FC2`, `T-FC3` pass RED → GREEN → REFACTOR; `drizzle-kit generate` reports zero diff; `pnpm --filter maister-web db:erd --check`, `typecheck`, `lint`, and touched unit/integration suites are green.

- [x] **Task 4: Migration `0419_rework_claim_failed_crashed` + Drizzle schema + ERD (TDD: `T-FC1`)** (depends on 3)
  - **Traces to**: `REQ-FC4`, `REQ-FC8` · `AC-FC1`
  - **RED (`T-FC1`, `--project integration`)**: Create `web/lib/db/__tests__/migration-rework-claim-failed-crashed.integration.test.ts` (real PG16 via `test-support/pg-container.ts`) asserting:
    1. `workspaces` accepts all-null and all-non-null `(handoff_branch, handoff_remote, handoff_at)` and rejects partial sets with `23514` (`workspaces_handoff_shape_check`).
    2. `guard_task_launch_intent()` rejects `settled → run_bound` on a `Failed` run when neither `node_restart` placement nor an open `failed_rework_claim` row exists (`23514 task_launch_intents_transition_check`), and **admits** it when an open `failed_rework_claim` row exists on that `Failed` top-level project Flow (and rejects if the claim row is closed or belongs to another run).
    - Run `T-FC1` and observe RED (missing columns / trigger rejects `failed_rework_claim`).
  - **GREEN**:
    - Edit `web/lib/db/schema.ts` (`workspaces`: `handoffBranch`, `handoffRemote`, `handoffAt`, `workspaces_handoff_shape_check`).
    - Author migration `0419` 4-leg bundle: `web/lib/db/migrations/0419_rework_claim_failed_crashed.sql`, `_journal.json` entry (`idx: 419`), `meta/0419_snapshot.json` (clean delta from `0418_snapshot.json`).
    - Regenerate consolidated ERD (`pnpm --filter maister-web db:erd`).
    - Run `T-FC1` and verify GREEN.
  - **REFACTOR**: Confirm `drizzle-kit generate` reports "No schema changes", `pnpm --filter maister-web db:erd --check` passes, and `0419` SQL matches the frozen spec verbatim.
  - **Files**: `web/lib/db/schema.ts`, `web/lib/db/migrations/0419_rework_claim_failed_crashed.sql`, `web/lib/db/migrations/meta/_journal.json`, `web/lib/db/migrations/meta/0419_snapshot.json`, `docs/db/erd.dbml`, `web/lib/db/__tests__/migration-rework-claim-failed-crashed.integration.test.ts` (new)
  - **Logging requirements**: Integration test logs container/migration failure causes cleanly without uncaught pool rejections.

- [x] **Task 5: Provenance decisions, ledger helpers & `rework.maxLoops` / Observatory exclusion (TDD: `T-FC2`)** (depends on 4)
  - **Traces to**: `REQ-FC5`, `REQ-FC15`, `REQ-FC17` · `AC-FC2`
  - **RED (`T-FC2`, `--project unit`)**: Extend `web/lib/flows/graph/__tests__/operator-restart-budget.test.ts` and `web/lib/queries/__tests__/observatory-operator-restarts.test.ts` with `T-FC2` cases verifying:
    - `isReworkClaimDecision`, `reworkClaimOriginStatus`, `reworkClaimDecisionForStatus` round-trip all 3 decisions and reject unknown/null values.
    - `failed_rework_claim`, `crashed_rework_claim`, and `actionCompletion.source = "human_rework"` (even when `decision` is overwritten by a verdict like `"pass"` or `status = "Failed"`) are excluded from `nonCorrectionAttemptCount` AND from BOTH Observatory counters (`retryCount`, `reworkCount`), while `review_rework_claim` retains existing behavior.
    - `claimTakeover` carries forward `reworkBaseline` from the prior attempt on `(runId, nodeId)` instead of resetting to `null`.
    - Run `T-FC2` and observe RED.
  - **GREEN**:
    - Update `web/lib/flows/graph/attempt-decisions.ts`: add `FAILED_REWORK_CLAIM_DECISION`, `CRASHED_REWORK_CLAIM_DECISION`, `REWORK_CLAIM_DECISIONS`, `ReworkClaimDecision`, `isReworkClaimDecision`, `reworkClaimOriginStatus`, `reworkClaimDecisionForStatus`; append the two new constants to `NON_CORRECTION_DECISIONS`.
    - Update `web/lib/flows/graph/action-completion.ts`: add optional `source?: "human_rework"` to `FlowActionCompletion` + `buildHumanReworkActionCompletion(summary: string | null)`.
    - Update `web/lib/flows/graph/ledger.ts`: re-export new decision helpers; preserve prior `reworkBaseline` in `claimTakeover`; add optional `stdout?: string | null` and `status?: NodeAttemptStatus` to `recordTakeoverReturn`; add `appendHumanReworkGatesAttempt`.
    - Update `web/lib/flows/graph/rework-baseline.ts` (`nonCorrectionAttemptCount`) and `web/lib/queries/observatory.ts` + `web/lib/queries/observatory-core.ts` (`rollupCorrectionMetrics`: select `isHumanReworkCompletion` via `(${nodeAttempts.actionCompletion}->>'source' = 'human_rework')` and subtract alongside `NON_CORRECTION_DECISIONS`).
    - Run `T-FC2` and verify GREEN.
  - **REFACTOR**: Confirm `attempt-decisions.ts` stays pure/client-safe (no `server-only`/DB imports), zero duplication of decision lists, and `typecheck` + `lint` clean.
  - **Files**: `web/lib/flows/graph/attempt-decisions.ts`, `web/lib/flows/graph/action-completion.ts`, `web/lib/flows/graph/ledger.ts`, `web/lib/flows/graph/rework-baseline.ts`, `web/lib/queries/observatory.ts`, `web/lib/queries/observatory-core.ts`, `web/lib/flows/graph/__tests__/operator-restart-budget.test.ts`, `web/lib/queries/__tests__/observatory-operator-restarts.test.ts`
  - **Logging requirements**:
    - `DEBUG` in `ledger.ts`: `[ledger.claimTakeover]` `{ runId, nodeId, attempt, decision, inheritedReworkBaseline }`, `[ledger.recordTakeoverReturn]` `{ nodeAttemptId, hasStdout, status }`, `[ledger.appendHumanReworkGatesAttempt]` `{ nodeAttemptId, runId, nodeId, assignmentId }`.
    - `DEBUG` in `rework-baseline.ts` / `observatory-core.ts`: log non-zero human-rework exclusions via `LOG_LEVEL`-controlled logger (pure helpers stay logger-free).

- [x] **Task 6: Durable handoff branch recording in `createWorkbenchHandoffBranch` & `WorkbenchGitFacts` (TDD: `T-FC3`)** (depends on 4)
  - **Traces to**: `REQ-FC8` · `AC-FC3`
  - **RED (`T-FC3`, `--project unit`)**: Extend `web/lib/workbench-lifecycle/__tests__/handoff.test.ts` with `T-FC3` cases asserting:
    - On push success, `createWorkbenchHandoffBranch` records `{ handoffBranch, handoffRemote: remote, handoffAt }` atomically with releasing the `"handoffBranch"` lifecycle claim.
    - On transient (`EXECUTOR_UNAVAILABLE`) or permanent push failure, `recordHandoffBranch` is NOT called (zero stale handoff metadata).
    - `loadWorkbenchGitFacts` / `loadGitState` project `handoffBranch` and `handoffRemote`.
    - Run `T-FC3` and observe RED.
  - **GREEN**:
    - Update `web/lib/workbench-lifecycle/service.ts`: add `handoffBranch`, `handoffRemote`, `handoffAt` to `LifecycleWorkspace` & `loadLifecycleContext`; extend `finalizeLifecycleOperation` (or add `recordHandoffAndFinalize` dep) to write `{ handoffBranch, handoffRemote, handoffAt }` together with `RELEASED_LIFECYCLE_CLAIM` in one DB update when `createWorkbenchHandoffBranch` succeeds.
    - Update `web/lib/workbench-git/facts.ts` and `web/lib/workbench-git/read-model.ts` to expose `handoffBranch: string | null` and `handoffRemote: string | null`.
    - Run `T-FC3` and verify GREEN.
  - **REFACTOR**: Keep `WorkbenchLifecycleDeps` backwards-compatible for existing unit tests; verify `lint` & `typecheck` clean.
  - **Files**: `web/lib/workbench-lifecycle/service.ts`, `web/lib/workbench-git/facts.ts`, `web/lib/workbench-git/read-model.ts`, `web/lib/workbench-lifecycle/__tests__/handoff.test.ts`
  - **Logging requirements**:
    - `DEBUG`: `[workbench-lifecycle.handoff]` `{ runId, workspaceId, remote, handoffBranch }` before claim & before finalization.
    - `INFO`: `[workbench-lifecycle.handoff]` durable metadata persisted `{ runId, workspaceId, handoffRemote, handoffBranch }`.
    - `WARN` / `ERROR`: push/finalize failures with `{ runId, workspaceId, code, err }`, noting `handoff_*` left untouched.

<!-- Commit checkpoint 2: tasks 4-6 -->

---

### Phase 2: Eligibility, Claim Safety Gates, Owner Carve-Out & Origin-Status Release (TDD)

> **Phase 2 Exit Criteria**: `T-FC4`, `T-FC5`, `T-FC6`, `T-FC7`, `T-FC8`, `T-FC9`, `T-FC10` pass RED → GREEN → REFACTOR; existing `rework-claim-eligibility.test.ts`, `rework-claim.integration.test.ts`, `carve-out-production.integration.test.ts`, `lifecycle-race.integration.test.ts`, and `pool-cap-fence.test.ts` remain green.

- [x] **Task 7: Pure eligibility allow-list, anchor selection, mode/preflight rules & owner predicate (TDD: `T-FC4`, `T-FC5`, `T-FC6`)** (depends on 5)
  - **Traces to**: `REQ-FC1`, `REQ-FC2`, `REQ-FC6`, `REQ-FC11`, `REQ-FC12` · `AC-FC4`, `AC-FC5`, `AC-FC6`
  - **RED (`T-FC4`, `T-FC5`, `T-FC6`, `--project unit`)**:
    - Migrate `web/lib/runs/__tests__/rework-claim-eligibility.test.ts` (L50–65: move `"Failed"` and `"Crashed"` into positive allow-list tests) and add `T-FC4` (every allow-list refusal term + `resolveFailedOrCrashedClaimAnchor` across all node types & `discard-only` open attempts) and `T-FC5` (`resolveFailedReturnMode` & `evaluateCompleteNodePreflight`).
    - Extend `web/lib/workbench-lifecycle/__tests__/policy-rework-claim-carve-out.test.ts` and `web/lib/workbench-git/__tests__/policy.test.ts` with `T-FC6` (verifying `openReworkClaimOwnerUserId` + owner carve-out for `failed_rework_claim` and `crashed_rework_claim`, non-owner `human-owned`, and `OWNER_FORBIDDEN`).
    - Run `T-FC4`, `T-FC5`, `T-FC6` and observe RED.
  - **GREEN**:
    - Update `web/lib/runs/rework-claim.ts` (keeping pure functions cleanly factored, SRP):
      - `openReworkClaimOwnerUserId`: match `isReworkClaimDecision(claim?.decision)`.
      - `REWORK_CLAIM_ELIGIBLE_STATUSES = ["Review", "Failed", "Crashed"] as const`; widen `assertReworkClaimEligible` with full allow-list (`companyId === null`, `agentKind === null`, `!isSpecialistLinked`, `projectArchivedAt === null`, `workspace.archivedAt === null`, `workspace.removedAt === null`, `!claimBusy`, `ownershipKind !== "host_owned"` & non-empty `worktreePath`).
      - `FAILED_CLAIM_ANCHOR_NODE_TYPES = ["ai_coding", "cli", "check"] as const`; export `resolveFailedOrCrashedClaimAnchor(graph, ledger)`.
      - Export `resolveFailedReturnMode(node, requestedMode)` and `evaluateCompleteNodePreflight(node)`.
    - Update `web/lib/runs/state-transitions.ts`: add `markReworkClaim(runId, expectedFromStatus, userId, opts)` (delegated to by `markReworkClaimFromReview`) and `markStatusFromReworkClaim(runId, targetStatus: "Failed" | "Crashed", opts)`.
    - Run `T-FC4`, `T-FC5`, `T-FC6` and verify GREEN.
  - **REFACTOR**: Eliminate duplicated status/type literals across `rework-claim.ts` and `state-transitions.ts`; ensure `lint` & `typecheck` clean.
  - **Files**: `web/lib/runs/rework-claim.ts`, `web/lib/runs/state-transitions.ts`, `web/lib/runs/__tests__/rework-claim-eligibility.test.ts`, `web/lib/workbench-lifecycle/__tests__/policy-rework-claim-carve-out.test.ts`, `web/lib/workbench-git/__tests__/policy.test.ts`
  - **Logging requirements**:
    - `DEBUG` in `state-transitions.ts`: `[state-transitions.markReworkClaim]` `{ runId, fromStatus, toStatus: "HumanWorking", ok }` and `[state-transitions.markStatusFromReworkClaim]` `{ runId, toStatus, ok }`.
    - `INFO` in `state-transitions.ts`: committed status transitions. (Pure predicates in `rework-claim.ts` remain side-effect-free.)

- [x] **Task 8: Transactional Claim service, `POST /rework-claim/claim`, and `/takeover/return` guard (TDD: `T-FC7`, `T-FC8`, `T-FC9`)** (depends on 6, 7)
  - **Traces to**: `REQ-FC1`..`REQ-FC6` · `AC-FC7`, `AC-FC8`, `AC-FC9`
  - **RED (`T-FC7`, `T-FC8`, `T-FC9`, `--project integration`)**: Create `web/app/api/runs/[runId]/rework-claim/__tests__/rework-claim-failed-crashed.integration.test.ts` (hoisting route imports in `beforeAll` per `web/CLAUDE.md`; mocking supervisor health/inventory seam cleanly) with:
    - `T-FC7`: `Failed` dirty-worktree claim (`claim_head_sha` captured, `scheduled_removal_at` cleared, `failed_rework_claim` recorded, `run.rework_claimed` emitted with `originStatus`/`anchorNodeType`); `Crashed` `discard-only` claim leaving open `Running` attempt untouched; `Crashed` with live supervisor session refused (`409 execution_host_not_quiescent`); unreachable host refused (`503`); missing/mismatched `Origin` refused on `Failed`/`Crashed`.
    - `T-FC8`: Positive owner grant for `Commit`/`Publish`/`Handoff` on `Failed`/`Crashed` `HumanWorking` claim + non-owner refusal; `POST /takeover/return` refuses `review_rework_claim`, `failed_rework_claim`, and `crashed_rework_claim` (`409 PRECONDITION`).
    - `T-FC9`: Two-racer integration tests (two different `Failed` runs racing last global cap slot under `takeSchedulerLock`; stale `Failed` run Claim vs newer `task_launch_intents`; concurrent Claims on same `Failed` run; active lifecycle/promotion claim blocking Claim).
    - Run `T-FC7..T-FC9` and observe RED.
  - **GREEN**:
    - Create `web/lib/runs/rework-claim-http.ts` (DRY shared `httpStatusForCode` + `reworkClaimErrorResponse` preserving `err.details`, mapping `EXECUTOR_UNAVAILABLE → 503`).
    - Create `web/lib/runs/rework-claim-service.ts` (`claimRunForRework`) implementing the exact lock order & safety gates (`REQ-FC1`..`REQ-FC5`):
      - Pre-tx: eligibility check, `Crashed` quiescence check (`localHost` + `hosts.inventoryForRun(runId)`), anchor resolution, `captureClaimHead` (dirty allowed).
      - Single tx: `takeSchedulerLock(tx)` → `prepareTaskLaunchRecovery` (`Failed`/`Crashed`) → cap check (`409 CONFLICT`, never `Pending`) → lock `runs` & `workspaces` `FOR UPDATE` → re-verify eligibility, `projects.archivedAt`, `specialist_run_links`, `!workbenchClaimHoldsTree`, anchor → for `Failed`/`Crashed`: `claimTakeover` (`failed_rework_claim` / `crashed_rework_claim`) → `reservation.apply()` → `markReworkClaim` → clear `workspaces.scheduled_removal_at = null`; for `Review`: preserve CAS-first → `claimTakeover` → clear `scheduled_removal_at = null` → assignment + `run.rework_claimed` domain event & webhook. Catch `23514 task_launch_shared_reservation` → `409 CONFLICT launch_recovery_conflict`.
    - Refactor `web/app/api/runs/[runId]/rework-claim/claim/route.ts` into a thin adapter (auth → `assertInteractiveLaunchOrigin(req)` + `recoverRun` for `Failed`/`Crashed` → `claimRunForRework` → response) — preserving `web/lib/__tests__/pool-cap-fence.test.ts` compatibility!
    - Add `if (isReworkClaimDecision(active.decision)) throw new MaisterError("PRECONDITION", ...)` guard in `web/app/api/runs/[runId]/takeover/return/route.ts:264`.
    - Run `T-FC7..T-FC9` + existing `rework-claim.integration.test.ts` + `pool-cap-fence.test.ts` and verify GREEN.
  - **REFACTOR**: Confirm thin controller boundary (`claim/route.ts` < 120 lines), zero duplicated error-mapping code, `lint` & `typecheck` clean.
  - **Files**: `web/lib/runs/rework-claim-http.ts` (new), `web/lib/runs/rework-claim-service.ts` (new), `web/app/api/runs/[runId]/rework-claim/claim/route.ts`, `web/app/api/runs/[runId]/takeover/return/route.ts`, `web/app/api/runs/[runId]/rework-claim/__tests__/rework-claim-failed-crashed.integration.test.ts` (new)
  - **Logging requirements**:
    - `DEBUG`: `[rework-claim.claim]` eligibility snapshot, quiescence inventory count, `prepareTaskLaunchRecovery` disposition, `liveCount/cap`, `anchorAttemptId/nodeType`, `claimHeadSha`.
    - `INFO`: `[rework-claim.claim]` committed `{ runId, ownerUserId, originStatus, anchorNodeId, anchorNodeType, assignmentId }`.
    - `WARN` / `ERROR`: typed refusals with `{ runId, code, reason, status }`; unhandled errors without secret values.

- [x] **Task 9: Origin-status Release (`HumanWorking → Review | Failed | Crashed`) (TDD: `T-FC10`)** (depends on 8)
  - **Traces to**: `REQ-FC7` · `AC-FC10`
  - **RED (`T-FC10`, `--project integration`)**: Add `T-FC10` cases to `rework-claim-failed-crashed.integration.test.ts` asserting:
    - Release of `failed_rework_claim` → `runs.status = 'Failed'`, claim row closed, `workspaces.scheduled_removal_at` restored (`> now`), `task_launch_intents` settled back to `settled`/`Failed` (allowing a subsequent new launch OR re-claim), `promoteNextPending` promotes a queued `Pending` run.
    - Release of `crashed_rework_claim` → `runs.status = 'Crashed'`, claim row closed, open crashed `Running` attempt still untouched, standard `resumeCrashedRun` (`Recover`) remains eligible and succeeds.
    - Release refused with `409 CONFLICT workspace_busy` while an owner Git operation holds the lifecycle claim.
    - Run `T-FC10` and observe RED.
  - **GREEN**:
    - Add `releaseRunReworkClaim` in `web/lib/runs/rework-claim-service.ts`: lock `runs` & `workspaces` `FOR UPDATE`, verify `HumanWorking`, owner, `isReworkClaimDecision(active.decision)`, `!workbenchClaimHoldsTree(workspace)`, derive `originStatus = reworkClaimOriginStatus(active.decision)`, CAS `HumanWorking → originStatus` (`markReviewFromReworkClaim` for `Review`; `markStatusFromReworkClaim` for `Failed`/`Crashed`), `endActiveTakeover`, restore `workspaces.scheduled_removal_at = new Date(Date.now() + gcAgeDays() * 86_400_000)` when `originStatus === "Failed"`, complete assignment; call `promoteNextPending()` after commit.
    - Refactor `web/app/api/runs/[runId]/rework-claim/release/route.ts` into a thin adapter using `rework-claim-http.ts` + `releaseRunReworkClaim`.
    - Run `T-FC10` + existing `rework-claim.integration.test.ts` and verify GREEN.
  - **REFACTOR**: Confirm `release/route.ts` stays thin and DRY; `lint` & `typecheck` clean.
  - **Files**: `web/lib/runs/rework-claim-service.ts`, `web/app/api/runs/[runId]/rework-claim/release/route.ts`, `web/app/api/runs/[runId]/rework-claim/__tests__/rework-claim-failed-crashed.integration.test.ts`
  - **Logging requirements**:
    - `DEBUG`: `[rework-claim.release]` `{ runId, activeAttemptId, decision, originStatus, workspaceBusy, restoredScheduledRemovalAt }`.
    - `INFO`: `[rework-claim.release]` committed `{ runId, ownerUserId, originStatus, scheduledRemovalRestored }` and `promoteNextPending` triggered.
    - `WARN` / `ERROR`: typed refusals and unhandled exceptions.

<!-- Commit checkpoint 3: tasks 7-9 -->

---

### Phase 3: Handoff Ingest, Return Execution, Gates-Only Continuation & Crash Recovery (TDD)

> **Phase 3 Exit Criteria**: `T-FC11`..`T-FC19` pass RED → GREEN → REFACTOR; real-git round-trips (`published` & `handoff`), gates-only `complete_node` (zero ACP spawn, clean worktree), `rework.maxLoops` exhaustion rescue, and `runTakeoverReturnRecoverySweep` S1/S2/S3 are 100% green.

- [x] **Task 10: Handoff-aware Git ingest & confined worktree `output.produces` capture (TDD: `T-FC11`, `T-FC12`)** (depends on 6, 7)
  - **Traces to**: `REQ-FC9`, `REQ-FC12` · `AC-FC11`, `AC-FC12`
  - **RED (`T-FC11`, `T-FC12`, `--project unit`)**:
    - Create `web/lib/runs/__tests__/rework-claim-ingest.test.ts` (`T-FC11`): `published` default, `handoff` branch ingest using server-recorded `{ remote, branch }`, `handoff_branch_not_recorded`, `handoff_remote_mismatch`, unknown remote allow-list refusal, non-FF `PRECONDITION` payload `{ command, localSha, remoteSha, aheadBy, behindBy, instructions[] }`, missing remote / absent upstream local-only no-op.
    - Create `web/lib/runs/__tests__/rework-claim-produces.test.ts` (`T-FC12`): regular file in worktree staged atomically to `nodeRunDir/<path>` with sha256 & sizeBytes; fallback to `nodeRunDir`; lexical `../` & symlink escape rejected; missing required file refuses `PRECONDITION { details.reason: "missing_produced_file", artifactId, path }`; non-path non-git required produces refuses `missing_produced_artifact` when `summary` empty and succeeds when `summary` non-empty.
    - Run `T-FC11`, `T-FC12` and observe RED.
  - **GREEN**:
    - Update `web/lib/runs/rework-claim-ingest.ts`: add `source?: { kind: "published" | "handoff"; remote?: string | null } | null` and `handoff?: { remote: string; branch: string } | null` to `ReworkIngestArgs`; return enriched `{ fastForwarded, before, after, remote, source: "published" | "handoff" | "local", ingestedBranch }` preserving strict `git fetch` + `merge --ff-only`.
    - Create `web/lib/runs/rework-claim-produces.ts`: pure worktree-confined `captureReworkProducedFiles` using lexical + `realpath` confinement and atomic tmp+rename staging into `nodeRunDir`.
    - Run `T-FC11`, `T-FC12` and verify GREEN.
  - **REFACTOR**: Share path confinement helper cleanly (no duplicate path traversal logic); `lint` & `typecheck` clean.
  - **Files**: `web/lib/runs/rework-claim-ingest.ts`, `web/lib/runs/rework-claim-produces.ts` (new), `web/lib/runs/__tests__/rework-claim-ingest.test.ts` (new), `web/lib/runs/__tests__/rework-claim-produces.test.ts` (new)
  - **Logging requirements**:
    - `DEBUG`: `[rework-ingest]` `{ runId, sourceKind, requestedRemote, resolvedRemote, targetBranch }`; `[rework-produces]` `{ runId, nodeId, artifactId, path, origin, sha256, sizeBytes }`.
    - `INFO`: `[rework-ingest]` done `{ runId, source, remote, ingestedBranch, fastForwarded }`.
    - `WARN`: refusal reasons (`handoff_branch_not_recorded`, `missing_produced_file`, path-confinement rejection).

- [x] **Task 11: Return orchestration (`POST /rework-claim/return`) for `restart_node` & `complete_node` (TDD: `T-FC13`, `T-FC14`, `T-FC15`, `T-FC16`)** (depends on 8, 9, 10)
  - **Traces to**: `REQ-FC9`..`REQ-FC15` · `AC-FC13`, `AC-FC14`, `AC-FC15`, `AC-FC16`
  - **RED (`T-FC13..T-FC16`, `--project integration`)**: Add to `rework-claim-failed-crashed.integration.test.ts`:
    - `T-FC13`: Real-Git `published` round-trip (`Failed` dirty → Claim → Commit + Publish → external push → Return `complete_node` with `summary` → FF ingest → `steps.<node>.output` = `summary` → downstream runs to `Review`; plus terminal `done` no-gates direct `Review` settlement & evidence-readiness refusal).
    - `T-FC14`: Real-Git `handoff` round-trip (`Crashed` `discard-only` → Claim → `POST /handoff-branch` → external push → Return `{ source: { kind: "handoff" } }` succeeds; diverged handoff refuses `PRECONDITION` with SHAs/counts/instructions leaving state unchanged).
    - `T-FC15`: Dirty worktree refusal (`dirty_worktree`); zero-commit refusal (`empty_commits_confirmation_required`) + `allowEmptyCommits: true` retry; `Review` still refuses 0 commits; Phase 2b tx failure → `503` leaving `HumanWorking`.
    - `T-FC16`: Mode matrix (`cli`/`check` refuse `complete_node` & succeed `restart_node` without checkpoint rewind; `ai_coding` `output.result.required` & `decide.from: output.*` refuse `complete_node` & succeed `restart_node`; worktree file `output.produces` missing refusal + present capture readable via `resolveArtifactContent`; enriched `run.rework_returned` payload).
    - Run `T-FC13..T-FC16` and observe RED.
  - **GREEN**:
    - Implement `returnRunFromReworkClaim` in `web/lib/runs/rework-claim-service.ts` covering Phase 1 (intent lock + mode matrix + output preflight), Phase 2a (ingest + clean-tree + commit-count + zero-commit policy + `captureReworkProducedFiles`), Phase 2b (single atomic tx: close open crashed attempt as `Failed`, record return + `summary`, refresh git & captured `output.produces` artifacts, clear `endedAt`/`resumeTargetStepId`, apply `CRASH_RECOVER_BUDGET_RESET`, execute `Review` / `restart_node` / `complete_node` with-or-without `pre_finish.gates`, complete assignment, emit enriched `run.rework_returned`), and Phase 3 (`runFlow` dispatch or `promoteNextPending` on direct `Review`).
    - Use `localHost` for `legacy_path` `Failed`/`Crashed` placement host resolution (preventing false failure on a retired/identity-changed old assignment host).
    - Refactor `web/app/api/runs/[runId]/rework-claim/return/route.ts` into a thin adapter with strict zod `bodySchema` (`remote?`, `mode?`, `source?`, `summary?`, `allowEmptyCommits?`, rejecting conflicting `remote`/`source.remote`).
    - Run `T-FC13..T-FC16` + existing `rework-claim.integration.test.ts` and verify GREEN.
  - **REFACTOR**: Extract per-branch Phase 2b helpers (`applyRestartNodeReturn`, `applyCompleteNodeWithGatesReturn`, `applyCompleteNodeWithoutGatesReturn`) inside `rework-claim-service.ts` so every function is small, readable, and single-responsibility (SOLID/KISS); verify `lint` & `typecheck` clean.
  - **Files**: `web/lib/runs/rework-claim-service.ts`, `web/app/api/runs/[runId]/rework-claim/return/route.ts`, `web/app/api/runs/[runId]/rework-claim/__tests__/rework-claim-failed-crashed.integration.test.ts`
  - **Logging requirements**:
    - `DEBUG`: `[rework-claim.return]` Phase 1 (`originStatus`, `returnMode`, `hasPreFinishGates`, `nextNodeId`), Phase 2a (`operatorCommitCount`, `allowEmptyCommits`, `ingestSource`, `capturedProducesCount`), Phase 2b (`closedCrashedAttempts`, `targetStepId`, `runStatus`).
    - `INFO`: `[rework-claim.return]` committed `{ runId, originStatus, returnMode, source, runStatus, reentryNodeId, returnedCommitCount, fastForwarded }`.
    - `WARN` / `ERROR`: typed refusals, Phase 2b tx rollback (503), and background `runFlow` error.

- [x] **Task 12: Gates-only `complete_node` in `runner-graph.ts`, `rework.maxLoops` rescue & multi-hop-safe crash recovery sweep (TDD: `T-FC17`, `T-FC18`, `T-FC19`)** (depends on 5, 11)
  - **Traces to**: `REQ-FC14`, `REQ-FC15`, `REQ-FC16`, `REQ-FC17` · `AC-FC17`, `AC-FC18`, `AC-FC19`
  - **RED (`T-FC17`, `T-FC18`, `T-FC19`, `--project integration`)**: Add to `rework-claim-failed-crashed.integration.test.ts`:
    - `T-FC17`: `ai_coding` node with `pre_finish.gates` (`command_check` checking clean worktree + `artifact_required` `must_not_touch`): spy confirms **ZERO** ACP `session.create`/`session.prompt` calls and **ZERO** `.claude/settings.local.json` writes into worktree; passing gates route via `decide` / `transitions.success` (and separate terminal `done` → `Review` case); failing blocking gate marks attempt & Run `Failed`, then second Claim→Fix→Return passes!
    - `T-FC18`: `ai_coding` node that exhausted `rework.maxLoops` into `Failed` is claimed (`failed_rework_claim`) and rescued via both `complete_node` and `restart_node`; `reworkBaseline` preserved; Observatory auto-correction query confirms `retryCount` & `reworkCount` exclude human rework attempts.
    - `T-FC19`: `runTakeoverReturnRecoverySweep` recovers S2 (`Failed`/`Crashed` `restart_node` & no-gates `complete_node` with 0 stale gates), S3 (`complete_node` WITH `pre_finish.gates` open `human_rework` attempt, executing gates with 0 ACP spawns), AND negative test verifying a returned run that already executed a post-return node and moved to a later node is NOT falsely re-dispatched.
    - Run `T-FC17..T-FC19` and observe RED.
  - **GREEN**:
    - Update `web/lib/flows/graph/runner-graph.ts`:
      - When `completedAction?.source === "human_rework"`, skip `materializeNodeCapabilities` (no worktree file writes, no `admin.diagnostics()` call) and compute pure in-memory `restrictionPaths` via a focused helper (`resolveNodeRestrictionPaths(node, catalog)`) for `must_not_touch` gates.
      - In `isTakeoverResume` claim (`:2870-2872`), stamp `executionAssignmentId: execution?.client.assignment.id ?? loaded.run.executionAssignmentId ?? null` across all node types (`ai_coding`, `cli`, `check`).
      - Verify `completedAction` skips `executeNodeAction` and flows cleanly through `runNodeGates` → `output.produces` → `decide` → `closeNodeCompletion` / `markNodeFailed`.
    - Update `web/lib/flows/graph/ledger.ts` (`hasPendingTakeoverResume`): pick the **latest** returned takeover row (`started_at DESC, attempt DESC, id DESC`) and check `NOT EXISTS (non-takeover attempt for run_id with started_at > takeover_row.started_at)`.
    - Update `web/lib/runs/resume-recovery.ts` (`fetchStrandedTakeoverRuns`):
      - Select latest returned claim row per `Running` run (`DISTINCT ON (runs.id)`).
      - S1 (`review_rework_claim` / ADR-030 `decision IS NULL`): keep `staleGates.length > 0` + no post-takeover non-takeover attempt on the run.
      - S2 (`failed_rework_claim` / `crashed_rework_claim`): omit `staleGates` requirement; require `current_step_id IS NOT NULL` + no post-takeover non-takeover attempt on the run.
      - S3 (gates-only `complete_node`): union `Running` runs with `current_step_id IS NOT NULL`, active `execution_assignments` (`placement_reason = 'rework_return'`), open `Running` attempt on `current_step_id` (`execution_assignment_id = activeAssignment.id`, `action_completion->>'source' = 'human_rework'`, `finish_continuation IS NULL`), and no unexpired `flow_driver_token` lease.
    - Run `T-FC17..T-FC19` + existing `resume-recovery.integration.test.ts` and verify GREEN.
  - **REFACTOR**: Verify zero duplication between `hasPendingTakeoverResume` and `fetchStrandedTakeoverRuns` temporal boundary semantics; `lint` & `typecheck` clean.
  - **Files**: `web/lib/flows/graph/runner-graph.ts`, `web/lib/flows/graph/ledger.ts`, `web/lib/runs/resume-recovery.ts`, `web/app/api/runs/[runId]/rework-claim/__tests__/rework-claim-failed-crashed.integration.test.ts`
  - **Logging requirements**:
    - `DEBUG` in `runner-graph.ts`: `[runner-graph.humanReworkGates]` `{ runId, nodeId, nodeAttemptId, gateCount, hasRestrictionPaths }` when bypassing agent action & capability materialization.
    - `INFO` in `runner-graph.ts`: gates-only completion outcome (`passed` + `nextNodeId` or `failed` + `blockingFailedGateId`).
    - `DEBUG` / `INFO` in `resume-recovery.ts`: `[resume-recovery.takeoverSweep]` `{ s1Count, s2Count, s3Count, reDispatched }`.

<!-- Commit checkpoint 4: tasks 10-12 -->

---

### Phase 4: Read Models, UI & Bilingual EN/RU i18n (TDD)

> **Phase 4 Exit Criteria**: `T-FC20` and `T-FC21` pass RED → GREEN → REFACTOR; `i18n-client-namespaces.test.ts`, `i18n-parity.test.ts`, `board-takeover.integration.test.ts`, `typecheck`, and `lint` (0 new warnings) are green.

- [ ] **Task 13: Server read models (`run.ts`, `board.ts`, `work-table.ts`) & run-detail `layout.tsx` (TDD: `T-FC21`)** (depends on 7, 11)
  - **Traces to**: `REQ-FC18` · `AC-FC21`
  - **RED (`T-FC21`, `--project integration`)**: Add `T-FC21` cases to `rework-claim-failed-crashed.integration.test.ts` asserting:
    - `getRunDetail` `continuation` reports `reworkClaimAvailable: true` on eligible `Failed` and `Crashed` (`discard-only`) runs with `originStatus`, `anchorNodeId`, `anchorNodeType`, `allowedReturnModes`, `defaultReturnMode`, `completeNodeDisabledReason`, `publishedSource`, and `handoffSource` (after `POST /handoff-branch`).
    - Ineligible `Failed` run (e.g., `judge` anchor or active lifecycle claim) reports `reworkClaimAvailable: false` with structured `disabledReason`.
    - `queries/board.ts` and `queries/work-table.ts` return the real owner user (and `"dev"` badge) for a `HumanWorking` run claimed on an `ai_coding` / `cli` / `check` anchor (not `null`!).
    - Run `T-FC21` and observe RED.
  - **GREEN**:
    - Update `web/lib/queries/run.ts`: extend `RunContinuation` DTO and `deriveRunContinuation` to recognize all 3 `REWORK_CLAIM_DECISIONS`, admit `Review | Failed | Crashed | HumanWorking`, run the full allow-list + anchor + `evaluateCompleteNodePreflight`, and project `publishedSource` / `handoffSource` from `workspaces` without SSR git shell-out.
    - Fix `web/lib/queries/board.ts:703` and `web/lib/queries/work-table.ts:304`: drop `eq(nodeAttempts.nodeType, "human")` from active `HumanWorking` owner queries (matching `run.ts:739` and `work-overview.ts:236`).
    - Update `web/app/(app)/runs/[runId]/layout.tsx`:
      - Mount `<RunContinuationActions>` for `claim !== null || reworkClaimAvailable || (["Review", "Failed", "Crashed"].includes(detail.status) && disabledReason !== null)` with `gitPanelPublishHref` / `gitPanelTreeHref` built via `buildGitPanelHref`.
      - Refine `nextAction` priority (`L1938-1970`): recoverable `Crashed` keeps `#run-recovery` primary; `discard-only` `Crashed` with `reworkClaimAvailable` promotes `#run-handoff`.
      - Add localized `decisionLabel` arms (`L1145-1162`) for `review_rework_claim`, `failed_rework_claim`, `crashed_rework_claim`, and `operator_interrupt`.
    - Run `T-FC21` + existing `board-takeover.integration.test.ts` and verify GREEN.
  - **REFACTOR**: Confirm `deriveRunContinuation` delegates directly to `rework-claim.ts` pure helpers (zero duplicated eligibility/preflight logic); `lint` & `typecheck` clean.
  - **Files**: `web/lib/queries/run.ts`, `web/lib/queries/board.ts`, `web/lib/queries/work-table.ts`, `web/app/(app)/runs/[runId]/layout.tsx`, `web/app/api/runs/[runId]/rework-claim/__tests__/rework-claim-failed-crashed.integration.test.ts`
  - **Logging requirements**:
    - `DEBUG` in `queries/run.ts` (`deriveRunContinuation`): `[queries.runContinuation]` `{ runId, status, originStatus, reworkClaimAvailable, disabledReason, anchorNodeId, anchorNodeType, defaultReturnMode, completeNodeDisabledReason, hasHandoffSource }`.

- [ ] **Task 14: `RunContinuationActions` HeroUI v3 UI & EN/RU i18n catalogs (TDD: `T-FC20`)** (depends on 13)
  - **Traces to**: `REQ-FC18` · `AC-FC20`
  - **RED (`T-FC20`, `--project unit`)**: Update `web/components/runs/__tests__/run-continuation-actions.test.ts` with `T-FC20` tests asserting:
    - Unclaimed `Failed` / `Crashed` renders Claim button with anchor node/type context (and disabled state + reason when ineligible).
    - Claimed `HumanWorking` owner view renders dirty-worktree guidance + Git panel deep link (`?git=publish` / `?git=tree`), Release button indicating `originStatus`, and Return controls:
      - `ai_coding`: mode selection (`Continue after <node>` default vs `Restart <node>`); when `completeNodeDisabledReason` is set, `Continue after <node>` is disabled with localized explanation and `Restart <node>` is selected.
      - `cli` / `check`: restart-only notice (`Restarts <node>`).
      - Handoff branch source selector rendered iff `handoffSource !== null`.
      - Optional `summary` input sent in POST body.
      - `409 CONFLICT` with `details.reason === "empty_commits_confirmation_required"` surfaces inline confirmation banner and resubmits with `allowEmptyCommits: true`.
      - Typed `PRECONDITION` (`missing_produced_file` naming `details.path`, non-FF divergence commands) and `CONFLICT` (`dirty_worktree`) render via `code`/`details.reason` (never string-matching prose).
    - Run `T-FC20` and observe RED.
  - **GREEN**:
    - Update `web/components/runs/run-continuation-actions.tsx` using HeroUI v3 (`@heroui/react`), `@heroicons/react`, Tailwind 4 + `forest-*` tokens (per `.ai-factory/rules/frontend.md`; icon + label affordances; no other UI library; no `console.log`).
    - Add full EN + RU keys under existing `"runContinuation"` and `"run"` namespaces in `web/messages/en.json` and `web/messages/ru.json` (zero changes to `web/i18n/client-namespaces.ts`).
    - Run `T-FC20` + `web/lib/__tests__/i18n-client-namespaces.test.ts` + `web/lib/__tests__/i18n-parity.test.ts` and verify GREEN.
  - **REFACTOR**: Keep Return form sub-section modular (clean prop types, sorted JSX props per ESLint `react/jsx-sort-props`, zero new ESLint warnings); `lint` & `typecheck` clean.
  - **Files**: `web/components/runs/run-continuation-actions.tsx`, `web/messages/en.json`, `web/messages/ru.json`, `web/components/runs/__tests__/run-continuation-actions.test.ts`
  - **Logging requirements**: Client component emits no `console.log`; surfaces structured server error codes/reasons via localized UI copy.

<!-- Commit checkpoint 5: tasks 13-14 -->

---

### Phase 5: SDD Traceability Conformance, Regression & Final Verification Gate

> **Phase 5 Exit Criteria**: Every `AC-FC1..AC-FC22` is verified green by its mapped `T-FC*` test; zero spec drift; all doc status tags flipped `Designed → Implemented`; every repo validation gate passes with 0 failures.

- [ ] **Task 15: SDD conformance walk, doc status flip (`Designed → Implemented`), and full verification gates (TDD/SDD: `T-FC22`)** (depends on 12, 14)
  - **Traces to**: All `REQ-FC1..REQ-FC18` · `AC-FC22`
  - **Conformance walk**:
    1. Grep every `T-FC1`..`T-FC21` across `web/` and confirm 100% of `AC-FC1..AC-FC21` in `.ai-factory/specs/failed-crashed-rework-claim.spec.md` map to a passing, non-skipped test.
    2. Audit actual diff against `.ai-factory/specs/failed-crashed-rework-claim.spec.md`, `docs/api/web.openapi.yaml`, `docs/api/async/outbound-webhooks.asyncapi.yaml`, and `docs/system-analytics/run-continuation.md` — fix any drift in the same commit.
    3. Flip status tags from `Designed` → `Implemented` in `.ai-factory/specs/failed-crashed-rework-claim.spec.md`, `docs/decisions/adr-228.md`, `docs/decisions.md`, `docs/system-analytics/run-continuation.md`, `docs/system-analytics/manual-takeover.md`, and `docs/system-analytics/workbench-git.md`.
  - **Decomposed verification commands** (run each separately per `AGENTS.md`):
    1. `pnpm --filter maister-web typecheck`
    2. `pnpm --filter maister-web lint` (verify 0 errors and 0 new warnings)
    3. `pnpm --filter maister-web test:unit`
    4. `pnpm --filter maister-web exec vitest run --project integration web/lib/db/__tests__/migration-rework-claim-failed-crashed.integration.test.ts`
    5. `pnpm --filter maister-web exec vitest run --project integration web/app/api/runs/[runId]/rework-claim/__tests__/rework-claim-failed-crashed.integration.test.ts`
    6. `pnpm --filter maister-web exec vitest run --project integration web/app/api/runs/[runId]/rework-claim/__tests__/rework-claim.integration.test.ts`
    7. `pnpm --filter maister-web exec vitest run --project integration web/lib/workbench-lifecycle/__tests__/carve-out-production.integration.test.ts`
    8. `pnpm --filter maister-web exec vitest run --project integration web/lib/workbench-git/__tests__/lifecycle-race.integration.test.ts`
    9. `pnpm --filter maister-web exec vitest run --project integration web/lib/flows/graph/__tests__/stale-ignores-claim-rows.integration.test.ts`
    10. `pnpm --filter maister-web exec vitest run --project integration web/lib/queries/__tests__/board-takeover.integration.test.ts`
    11. `pnpm --filter maister-web exec vitest run --project integration web/lib/runs/__tests__/resume-recovery.integration.test.ts`
    12. `pnpm --filter maister-web exec vitest run --project integration web/lib/tasks/__tests__/launch-continuation.integration.test.ts`
    13. `pnpm validate:docs:all`
    14. `pnpm validate:contracts`
    15. `pnpm --filter maister-web db:erd --check`
  - **Files**: `.ai-factory/specs/failed-crashed-rework-claim.spec.md`, `docs/decisions/adr-228.md`, `docs/decisions.md`, `docs/system-analytics/run-continuation.md`, `docs/system-analytics/manual-takeover.md`, `docs/system-analytics/workbench-git.md`
  - **Logging requirements**: Confirm no test leaves unhandled rejections, leaked PG pools, or `console.log` calls in production code.

<!-- Commit checkpoint 6: task 15 -->
