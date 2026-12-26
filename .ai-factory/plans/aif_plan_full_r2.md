# Implementation Plan: R2 — Core Code Refactoring, Domain Decomposition and Dependency Architecture

Branch: `aif_plan_full_r2`
Created: 2026-12-23
Revised: 2026-12-26 (local review fixes over `0baa69cba`, based on `master` `32d7f9cf2`)
Status: Implementation complete. Qualification remains open. §9 separates earlier checks at `bfb6e7cf2` and `4d7546880` from the review worktree, outstanding baseline measurements and unexecuted lanes.

## Settings

- Testing: yes
- Logging: preserve existing structured logging, logger component names, redaction rules, and diagnostic event payloads; add diagnostics only where explicitly justified
- Docs: yes — update current engineering documentation and ownership references without rewriting historical ADRs or historical plans

## Roadmap Linkage

Milestone: "none"
Rationale: Skipped by user ("Roadmap linkage: skip. Do not modify ROADMAP.md or create milestones.").

---

## 1. Executive Summary & Architectural Baseline

This plan defines a behavior-preserving, incrementally verifiable refactoring of MAIster's ten largest production modules (76,790 lines combined) and the directly coupled dependency cycles, duplication, type-safety escapes, and structural boundaries around them.

The original structural baseline at `00487e595` covered 6,382 files. Section 9 gives the narrower scope and results of the review-time checks.

### 1.1 Primary Module Structural Baseline

| # | File | Total LOC | Code LOC | Exports (Runtime / Type) | Top-Level Fns | Fan-In (Prod / Test) | Fan-Out (Static / Type / Dyn / Ext) | Transitive Fan-Out (Static / Full) | Mutable Globals | `any` / `as unknown as` / `!` | Explicit Tx / Catch | Static SCC / Full SCC |
|---|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---|
| 1 | `web/lib/db/schema.ts` | 20,237 | 18,640 | 554 (354 / 200) | 5 | 1,134 / 725 | 21 / 66 / 0 / 2 | 52 / 88 | 0 | 0 / 0 / 0 | 0 / 0 | None / None\* |
| 2 | `web/lib/flows/graph/runner-graph.ts` | 9,432 | 7,880 | 8 (8 / 0) | 34 | 4 / 12 | 132 / 18 / 5 / 6 | 1,013 / 1,232 | 0 | 1 / 2 / 11 | 29 / 35 | None / 515-SCC |
| 3 | `web/lib/agents/launch.ts` | 8,621 | 7,452 | 47 (36 / 11) | 73 | 48 / 71 | 157 / 24 / 11 / 7 | 927 / 1,232 | 0 | 19 / 7 / 5 | 18 / 22 | **254-SCC** / 515-SCC |
| 4 | `web/lib/services/hitl.ts` | 8,256 | 6,971 | 13 (8 / 5) | 63 | 11 / 35 | 84 / 7 / 18 / 6 | 1,082 / 1,248 | 5 (+1 stateful backoff) | **87** / 1 / 1 | 33 / 22 | None / None |
| 5 | `web/lib/scratch-runs/service.ts` | 7,284 | 6,428 | 37 (27 / 10) | 59 | 35 / 29 | 95 / 17 / 0 / 5 | 1,001 / 1,232 | 3 (read-only sets) | 4 / 1 / 2 | 18 / 23 | None / 515-SCC |
| 6 | `supervisor/src/host-state.ts` | 5,062 | 4,587 | 50 (22 / 28) | 32 | 55 / 34 | 16 / 4 / 0 / 5 | 56 / 56 | 0 | 0 / 0 / 1 | 14 SQLite / 24 | None / None |
| 7 | `web/lib/worktree.ts` | 5,055 | 3,987 | 142 (92 / 50) | 125 | 90 / 90 | 14 / 0 / 0 / 8 | 48 / 48 | 1 (`repoPromotionLocks`) | 0 / 0 / 1 | 0 / 87 | None / None |
| 8 | `supervisor/src/http-api.ts` | 4,783 | 4,156 | 7 (3 / 4) | 22 | 1 / 5 | 59 / 7 / 0 / 10 | 161 / 161 | 3 (read-only sets) | 0 / 1 / 2 | 0 / 19 | None / None |
| 9 | `web/lib/runs/promote.ts` | 4,200 | 3,500 | 9 (6 / 3) | 50 | 9 / 12 | 40 / 8 / 3 / 5 | 945 / 1,232 | 2 (read-only sets) | **22** / 1 / 0 | 12 / 12 | None / 515-SCC |
| 10 | `web/lib/workbench-lifecycle/service.ts` | 3,860 | 3,307 | 51 (28 / 23) | 68 | 23 / 28 | 36 / 7 / 12 / 7 | 931 / 1,232 | 0 | 0 / **11** / 0 | 6 / 10 | None / 515-SCC |
| **Total** | **10 primary modules** | **76,790** | **66,908** | **918 (574 / 344)** | **531** | — | — | — | — | **133 / 24 / 23** | — | — |

\*Note on `web/lib/db/schema.ts`: has **354 runtime exports** (`Object.keys(mainSchema).length === 354`), **200 erased TypeScript type exports** (`554` total AST exports), **0** runtime dynamic imports, and **0** runtime cycles; 14 inline `import("...").Type` expressions inside `$type<...>()` are type-only references. Separately, `web/lib/db/schema.ts` has a static type-only path `schema.ts -> agents/retry-types.ts -> agents/launch.ts` that Phase 5 eliminates via `web/lib/agents/trigger-source.ts`.

### 1.2 Monster Function Complexity Baseline

| Function | File & Lines | LOC | Cyclomatic | Cognitive | Max Nesting | Notable Nested Closures |
|---|---|---:|---:|---:|---:|---|
| `runGraph` | `web/lib/flows/graph/runner-graph.ts:2986-9403` | 6,418 | 1,092 | 2,438 | 8 | `parkNodeForInput` (121L), `scheduleAutoRetry` (100L), `handleRepairExhausted` (99L), `closeRepairCancelled` (84L) |
| `registerRoutes` | `supervisor/src/http-api.ts:843-4763` | 3,921 | 452 | 939 | 6 | `executePromptTurn` (340L), `runAsyncPromptCommand` (202L), `executeSteer` (135L), `runCommand` (115L), `preparePromptContentBlocks` (114L) |
| `openHostState` | `supervisor/src/host-state.ts:1608-4107` | 2,500 | 293 | 467 | 4 | `settleLostSessionReceipt` (97L) + ~70 inline object methods over shared SQLite closure |
| `launchAgentRunWithAdmission` | `web/lib/agents/launch.ts:1657-3733` | 2,077 | 435 | 741 | 8 | `allocateAndPersist` (1,155L, CC 221, Cog 380) |
| `driveAgentSession` | `web/lib/agents/launch.ts:5943-7996` | 2,054 | 405 | 822 | 6 | `prepareAndDispatch` (1,344L, CC 259, Cog 452), `appendFacade` (83L) |
| `launchScratchRunStaged` | `web/lib/scratch-runs/service.ts:1737-3345` | 1,609 | 208 | 388 | 5 | `persistScratchRunTx` (296L), `startLocalSession` (280L) |
| `handlePermissionResponse` | `web/lib/services/hitl.ts:1286-2683` | 1,398 | 150 | 311 | 5 | `runScratchIdleResume` (171L), `runAgentIdleResume` (167L), `runIdleResume` (166L) |
| `promoteWorkspaceRun` | `web/lib/runs/promote.ts:736-1516` | 781 | 136 | 214 | 4 | `finalizeWorkspaceDelivery` (374L), `finalizePullRequest` (381L), `promoteScratchRun` (351L) |
| `appendScratchUserMessage` | `web/lib/scratch-runs/service.ts:5362-6121` | 760 | 83 | 151 | 4 | `dispatchQueuedScratchMessages` (615L), `launchLocalPackageAssistantStaged` (569L), `stopAuthorizedScratch` (460L) |
| `handleFormHumanResponse` | `web/lib/services/hitl.ts:3821-4553` | 733 | 97 | 151 | 3 | `handleNodeInterruptResponse` (566L), `respondToHitl` (491L), `handleBudgetBreachResponse` (466L), `handleBudgetRestartIntent` (392L) |

Distinguishing declarative from executable complexity:
- `web/lib/db/schema.ts` (20,237 LOC) is 99.8% declarative DDL (335 `pgTable` declarations, 18,285 table lines, 200 exported type aliases, 0 control-flow complexity). Its engineering cost is compiler memory/type-inference pressure (which originally motivated downstream monoliths to cast `schemaModule as unknown as Record<string, any>` and `type Db = any`), merge contention, and navigation opacity.
- The other 9 files (56,553 LOC) contain dense executable orchestration, transaction coordination, fencing, external side effects, and crash recovery.
- **Measurement scope discipline**: All structural comparisons in Phase 1, per-checkpoint gates, and Phase 12 measure **both** the retained compatibility facades **and** every extracted implementation module (largest file, largest function, cyclomatic/cognitive complexity, max nesting, fan-in/fan-out, and mutable state). Shrinking a facade merely by hiding a 2,000-line function in a sibling file is explicitly rejected.

---

## 2. Cross-Cutting Architectural Findings & Invariants

### 2.1 Dependency Graph, Cycle Topology & Early Enforcement

Across the monorepo, TypeScript AST analysis identified **7 static runtime SCCs** (5 across `web/` + `runtime/`, 2 inside `supervisor/src/`) and **6 full (static + dynamic) runtime SCCs**:

1. **Giant Static SCC (254 nodes, top hub = `web/lib/agents/launch.ts`, degree 64):**
   - **Only 3 incoming static value edges** enter `web/lib/agents/launch.ts` from inside this SCC:
     - **Cycle A**: `web/lib/flows/graph/consensus/admission.ts:27` and `web/lib/flows/graph/consensus/roles.ts:32` import `resolveAgentLaunchRuntime` from `web/lib/agents/launch.ts`.
     - **Cycle B**: `web/lib/tasks/launch-dispatch-claim.ts:47` imports `agentWorktreeBranchName` from `web/lib/agents/launch.ts` (which also closes `scheduler.ts -> launch-dispatch-claim.ts -> launch.ts`).
   - **Hidden Transitive Trap in Cycle A**: `loadAgentContext` (`launch.ts:840`) calls `effectiveTaskQualificationPolicy` from `web/lib/tasks/qualification.ts:61` (a 1-line pure helper whose **only** caller in the repo is `launch.ts`). Because `tasks/qualification.ts` statically imports `services/triage.ts -> tasks/qualification-admission.ts -> consensus/admission.ts`, moving `loadAgentContext` to `agents/launch-runtime.ts` WITHOUT moving `effectiveTaskQualificationPolicy` to a leaf (`agents/qualification-policy.ts`) would immediately re-close Cycle A.
   - **Verified Post-Phase-5 Static SCC Scope (Honest R2/R3 Boundary)**: Simulating the removal of all 3 incoming static value edges into `web/lib/agents/launch.ts` removes `launch.ts` completely from **all** static runtime SCCs (`0` static SCCs touching any of the 10 primary modules), while leaving a **220-file underlying static SCC** centered on `brain/knowledge-access.ts`, `brain/knowledge-run-disclosure.ts`, `tasks/launch-resolution.ts`, `execution-host/workspace-preparation.ts`, `scheduler.ts`, `runs/state-transitions.ts`, `execution-host/index.ts`, and `execution-host/client.ts`. Consistent with the R2/R3 separation, R2 eliminates every cycle directly anchored in the 10 primary modules and introduces **zero new cycles** inside extracted module graphs, while recording the 220-file residual SCC in Section 10 for dedicated follow-up dependency restructuring.
   - **Static Type-Only Back-Edges into `launch.ts` (6)**: `carrier-launch-authority.ts`, `task-trigger-reservation.ts`, `tasks/launch-agent-execution.ts`, `tasks/launch-agent-resolution.ts`, `tasks/launch-server-source.ts`, and `agents/retry-types.ts` (which pulls `web/lib/db/schema.ts` into a type-edge toward `launch.ts`). Putting `AgentTriggerSource` in its own zero-dependency leaf `web/lib/agents/trigger-source.ts` eliminates both the `schema.ts -> launch.ts` path AND prevents a `launch-types.ts <-> retry-types.ts` cycle.
2. **Dynamic-Import-Concealed Full SCC (515 nodes, touching 5 primary modules):**
   - `web/lib/agents/launch.ts` ↔ `tasks/launch-agent-execution.ts`, `tasks/launch-agent-resolution.ts`, `agents/flow-launch-authority.ts`, `agents/external-launch.ts`, `consensus/agent-slots.ts`, `execution-host/adoption.ts`, `scratch-runs/knowledge-credential.ts`, `scheduler.ts`.
   - `web/lib/scratch-runs/service.ts` ↔ `scratch-runs/owned-create-dispatch.ts` (6 dynamic reverse imports into `service.ts`), `create-continuation.ts`, `events.ts`, `prompt-owner.ts`, `idle-resume.ts`, `pending-recovery.ts`.
   - `web/lib/runs/promote.ts` ↔ `runs/sync-target.ts` / `runs/sync-addressed-resolver.ts`.
   - `web/lib/workbench-lifecycle/service.ts` ↔ `runs/stop.ts`.
   - `web/lib/flows/graph/runner-graph.ts` ↔ `flows/runner.ts`.
3. **Zero-Cycle Verification of Every Proposed Decomposition (AST-Verified):**
   Every proposed intra-domain decomposition in Phases 2–11 was verified against actual top-level call graphs and cross-module imports to guarantee **zero** cycles:
   - Phase 5: `trigger-source.ts` breaks `launch-types.ts <-> retry-types.ts`.
   - Phase 6: `execution-binding.ts` breaks `session-driver.ts <-> session-consumer.ts`; `persistent-park.ts` breaks `session-consumer.ts -> interactive-turns.ts -> session-driver.ts -> session-consumer.ts`; direct `./finalization` imports break `session-driver.ts <-> admission.ts`; `external-dispatch-guard.ts` breaks `admission.ts -> session-driver.ts -> external-launch.ts -> admission.ts`.
   - Phase 7: `budget-shared.ts` breaks `budget-breach.ts <-> budget-restart.ts`.
   - Phase 9A: `releaseTerminalRunMounts` inside `promote/queries.ts` (below facade) breaks `pull-request.ts <-> promote.ts`.
   - Phase 9B: `orchestrator-cascade.ts` breaks `stop.ts <-> deps.ts`; `assertWorkspaceRemovalAllowed` in `context.ts` and `recordPreservation` in `addressed-disposal.ts` eliminate `claims.ts <-> addressed-disposal.ts` and `deps.ts <-> addressed-disposal.ts`; `stop-dispose.ts` separation breaks `workbench-lifecycle <-> runs/stop.ts`.
4. **Early Automated Dependency Validation (Phase 1 -> Every Checkpoint):**
   - Do **not** wait until Phase 12 to validate cycles. Phase 1 retains a reproducible TypeScript AST structural & dependency analyzer covering static runtime imports, dynamic `import()` edges, type-only imports, `@/` path aliases, and barrel re-exports.
   - Every commit checkpoint (Commits 1–19) runs this analyzer to fail closed on: (a) any new cycle inside a refactored domain directory (static, dynamic, or type-only), (b) any growth in repo-wide static/full SCC count or size, and (c) any unaccounted complexity increase across extracted implementation modules.
   - Phase 12 additionally cements scoped `import-x/no-cycle` ESLint rules over all refactored directories using already-installed `eslint-plugin-import-x`.

### 2.2 Global Root Cause of `any` & `as unknown as` Escapes

132 of the 133 `any` occurrences across all 10 primary files trace to ONE historical workaround (`// FIXME(any): dual drizzle-orm peer-dep variants`):
- `web/lib/services/hitl.ts:262` (87 `any`), `web/lib/runs/promote.ts:137` (22 `any`), `web/lib/agents/launch.ts:550` (19 `any`), `web/lib/scratch-runs/service.ts:357` (4 `any`), and `web/lib/flows/graph/runner-graph.ts:429` (1 `any`) all do `schemaModule as unknown as Record<string, any>` and `type Db = any`.
- `pnpm-lock.yaml` now resolves to a **single** `drizzle-orm@0.45.4` version, and newer sibling modules (`finalization.ts`, `owned-create-dispatch.ts`, `hitl-answer-receipt.ts`) already use typed `ExecutionDb` (`@/lib/execution-host/db`) and direct schema imports with zero `any`.
- In `web/lib/workbench-lifecycle/service.ts`, 7 of the 11 `as unknown as` casts are redundant `db() as unknown as ExecutionDb` casts; the remaining 4 (`tx as unknown as ExecutionDb`) resolve cleanly with `type QueryDb = ExecutionDb | ExecutionDbTransaction`.
- **Separation of mechanical extraction from type tightening / deduplication**: In high-risk phases (Phases 6, 7, 10), separate mechanical file decomposition from deduplication and `any` removal across distinct verified tasks or commits so any test regression isolates cleanly to structural moves vs semantic/type edits.
- **Unit-test fake-DB compatibility invariant**: `hitl.test.ts`, `promote-service.test.ts`, and `promote-pr.test.ts` pass minimal fake DB objects to public entrypoints (`respondToHitl`, `promoteRun`), and `promote-service.test.ts` expects single-run `tx.update(runs).set(...).where(...)` NOT to call `.returning()`. Preserve narrow `Db` boundary compatibility on public entrypoints while eliminating internal `any` completely.

### 2.3 Dead Code Disposition Registry

| Classification | File | Symbol(s) | Verification Evidence | Disposition |
|---|---|---|---|---|
| **Confirmed dead** | `web/lib/worktree.ts` | `showFileAtHead` (L1837) | 0 internal, 0 prod, 0 test refs repo-wide | Remove in Phase 2 |
| **Confirmed dead** | `web/lib/worktree.ts` | `localBranchExists` (L1971) + `LocalBranchExistsArgs` (L1966) | 0 internal, 0 prod, 0 test refs (only prose mention in `docs/system-analytics/git-integration.md:58`) | Remove in Phase 2 + update doc note in Phase 12 |
| **Confirmed dead** | `web/lib/worktree.ts` | `remoteBranchExists` (L2020) + `RemoteBranchExistsArgs` (L2014) | 0 runtime refs anywhere; only static listing in `runtime-data-boundary-inventory.ts:4465` + prose in `git-integration.md:58` | Remove in Phase 2 + remove inventory entry atomically |
| **Confirmed dead** | `web/lib/worktree.ts` | `isGitRepo` (L1802) | 0 refs from `@/lib/worktree`; all callers use `web/lib/repo-source.ts#isGitRepo` | Remove in Phase 2 |
| **Confirmed dead** | `web/lib/worktree.ts` | `baseShaSchema` (L3665, local) | Exact duplicate of `gitCommitSchema` (L134) | Collapse onto `gitCommitSchema` in Phase 2 |
| **Confirmed dead** | `supervisor/src/http-api.ts` | `InputBody` (L253), `CheckpointResponse` (L247) | 0 refs in `supervisor/`, `web/`, `runtime/`, `mcp/` (web defines its own independent type) | Remove in Phase 3 |
| **Confirmed dead** | `supervisor/src/http-api.ts` | `versionProbeArgs` (L593, local) | Single-use 1-line wrapper returning `runtime.versionProbeArgs` | Inline in Phase 3 |
| **Confirmed dead** | `web/lib/flows/graph/runner-graph.ts` | `runDir` (L470, local) | Exact duplicate of `web/lib/flows/graph/mutation-check.ts#runDirPath` | Replace with `runDirPath` in Phase 10A |
| **Confirmed dead** | `web/lib/scratch-runs/service.ts` | `followUpFlowAssistantPrompt` (L4356, local) | Byte-for-byte duplicate of `groundedFlowAssistantPrompt` (L4342) | Unify into `formatFlowAssistantPrompt` in Phase 8 |
| **Confirmed dead (resolved)** | `web/lib/worktree.ts` | `commitFile` (L1903) + `CommitFileArgs`/`CommitFileResult` | 0 prod callers; all 4 integration test callers migrated to `web/test-support/git-remote-fixture.ts#commitFile` | **Removed in Phase 12 (`e30166e3d`)**; 0 remaining `@/lib/worktree` references |
| **Confirmed dead (resolved)** | `supervisor/src/host-state.ts` | `SOFT_RUNTIME_EVENT_OUTBOX_BYTES`, `MAX_RUNTIME_EVENT_OUTBOX_BYTES`, `RUNTIME_EVENT_ACK_PRUNE_GRACE_MS`, `HARD_RUNTIME_EVENT_OUTBOX_BYTES`, `TERMINAL_RUNTIME_EVENT_RESERVE_BYTES` (L182-192); `HostState.getCompanyBinding` (L532) | Audited 0 prod, test, doc, or OpenAPI/wire references repo-wide (5 constants were duplicate aliases of `DEFAULT_RUNTIME_LIMITS.*`) | **Removed in Phase 12 (`e30166e3d`)** |
| **Unresolved / Needs Proof** | `web/lib/agents/launch.ts` | `finalizeAgentRun` (L4735, 6-line shim), `newAgentSessionConsumerState` (L8013) | `finalizeAgentRun` has 6 prod callers + 20 tests; canonical owner is `./finalization` | Migrate internal/prod callers to `./finalization` in Phase 6; **retain** re-export on `launch.ts` facade for API compatibility |
| **Unresolved / Needs Proof** | `web/lib/services/hitl.ts` | `claimNodeInterruptResume` (L6458), `applyNodeInterruptResume` (L6522), `HOST_PRESSURE_RESUME_BATCH` (L6585) | Exported, used internally & tested via `hitl-node-interrupt.integration.test.ts` | **Retain** on `hitl.ts` facade (recovery & test API) |
| **Unresolved / Needs Proof** | `web/lib/workbench-lifecycle/service.ts` | `stopFlowWorkbench` (L2453) | 0 prod callers, 2 test suites (`routes.test.ts`, `service.test.ts`) | **Retain** on `service.ts` facade (tested compatibility API) |
| **MUST RETAIN** | Multiple | Legacy unowned permission paths (`recordAgentPermissionRequest`, `tryAutoDeliverAgentPermission`), `runtime_event_frames` boot purge, legacy reasonless 410 branch in `hitl.ts`, `scratchMessages = runMessages` alias, 38 `*Args`/`*Result` parameter types in `worktree.ts`, `EmptyPayloadSchema`/`SpawnOverrides`/`runtimeEventSupervisorError` in `http-api.ts` | Protect migration upgrades, crash boundaries, public TypeScript signatures, and test contracts | **Retain permanently** |

### 2.4 Static Guardrails & Test-Mock Invariants (Mandatory Co-Update Matrix)

Every phase that moves code out of a primary file MUST co-update these static invariants in the **same commit**:

1. **`web/lib/execution-host/__tests__/fixtures/runtime-data-boundary-inventory.ts`** (enforced by `runtime-data-boundary-inventory.test.ts` via **`test:unit`** — fails on unclassified, stale, duplicate callsites, OR unlisted exported fs wrappers):
   - **Scanner same-module effect propagation rule (`web/test-support/filesystem-ownership.ts:1145-1174`)**: `scanFilesystemOwnership` propagates filesystem/process effects ONLY through **same-module** local calls (`moduleFn.calls`), and follows barrel re-exports (`resolveWrapper`, `REEXPORT_DEPTH = 4`) to the defining module. Moving a direct `execFileAsync` / `spawn` / `node:fs` helper into a separate imported file WITHOUT keeping `pathGeneric: true` wrapper ownership intact can silently drop wrapper detection and external caller-site auditing!
   - **Phase 2 (`worktree.ts`)**: Keep `resolveBaseRef` and `resolveRefSha` calling `execFileAsync("git", ...)` directly inside `web/lib/worktree/branches.ts` so `inspectDeliveryBase`, `inspectSourceCommit`, and `verifyTrackedPathAbsent` remain natively detected **`pathGeneric: true`** wrappers and all 6 external caller sites (`promote/pull-request.ts`, `sync-target.ts`, `brain/indexer.ts`, `brain/sources.ts`) stay statically audited. For shared low-level FS/process helpers in `worktree/git-exec.ts` (`streamGitTruncatedTo`, `withTempIndexCopy`, `withIntentToAddTempIndex`, `pathExists`), classify them `pathGeneric: true` in `filesystemWrapperInventory` so every calling `worktree/*.ts` module stays explicitly classified in `filesystemOwnershipInventory` (zero silent loss of wrapper coverage). Remove dead `remoteBranchExists` row atomically.
   - **Phase 3 (`supervisor/src/http-api.ts`)**: Not in `web/` inventory, **BUT** `scripts/execution-host-stage-d-contracts.test.mjs:1069` reads `supervisor/src/http-api.ts` off disk asserting `httpApi.includes("OPERATIONAL_WORKSPACE_HEADER")` -> atomically update line 1069 to read `supervisor/src/http-api/routes-health-capabilities.ts` (where `GET /capabilities` moves) and verify with `node --test scripts/execution-host-stage-d-contracts.test.mjs` and `pnpm test:stage-ab-lane`!
   - **Phase 6 (`agents/launch.ts`)**:
     - `runtime-data-boundary-inventory.ts`: 5 direct/wrapper callsites (L457–462, L1493–1508: `launchAgentRunWithAdmission` `mkdir`, `packageSkillMaterializationRoots` `stat`, `prepareAndDispatch` `mkdir`/`lstat`, `applyAgentMemoryForLaunch` `atomicWriteText`) and exported wrappers (`launchAcceptedTaskAgentRun`, `launchAgentRun`, `launchConsensusDraftAgentRun` -> `admission.ts`; `startAgentSession` -> `session-driver.ts`; `packageSkillMaterializationRoots` -> `profile-mcp.ts`).
     - **`web/lib/execution-host/__tests__/admission-incarnation-sites.test.ts:22`**: `"lib/agents/launch.ts"` checks `ADMISSIBLE_PROMPT_INCARNATION_STATES` (currently at L6228 in `driveAgentSession` and L8220 in `reobserveAgentSession`) -> add `"lib/agents/session-consumer.ts"` in Commit 5 (Phase 6A) and replace `"lib/agents/launch.ts"` with `"lib/agents/session-driver.ts"` in Commit 6 (Phase 6B)!
     - **`web/lib/execution-host/__tests__/diagnostics-freshness.test.ts:37`**: `"lib/agents/launch.ts": "fresh"` checks `placementTransport.diagnostics({ refresh: true })` (L2310 & L2328 in `launchAgentRunWithAdmission`) -> update to `"lib/agents/admission.ts": "fresh"` in Commit 7 (Phase 6C)!
   - **Phase 7 (`services/hitl.ts`)**:
     - `runtime-data-boundary-inventory.ts` (L2976–2997): 4 `atomicWriteJson` callsites moved to `lib/services/hitl/plan-review.ts` (3) and `lib/services/hitl/form-human.ts` (1).
     - **`runtime-data-boundary-inventory.test.ts` (L192 & L213)**: reads `lib/services/hitl.ts` off disk and injects `await atomicWriteJson(...)` without adding an import -> retarget L192 & L213 to `lib/services/hitl/form-human.ts` atomically in Commit 8, preserving both negative-control mutation proofs!
     - **`web/lib/tasks/__tests__/confidence-advisory.test.ts:16`**: scans `ADMISSION_PATHS` (`lib/services/hitl.ts`) for `triage_confidence` -> expand the guard in Commit 8 to scan `lib/services/hitl.ts` **plus every `.ts` file under `lib/services/hitl/`** (entire extracted directory, never a subset)!
     - **`web/lib/runs/__tests__/hitl-single-writer.test.ts`**: static grep forbidding `insert(hitlRequests)` outside `lib/runs/hitl-create.ts` (run on every Phase 7 checkpoint).
   - **Phase 8 (`scratch-runs/service.ts`)**: 2 `"repository-worktree"` wrapper callsites (L2932–2940: `assertScratchBranchFiles` -> `project-launch.ts`, `readStagedBranchUploads` -> `branch-publish.ts`).
   - **Phase 9 (`runs/promote.ts` & `workbench-lifecycle/service.ts`)**: 1 callsite in `promote.ts` (L2789–2799: `inspectDeliveryBase` -> `promote/pull-request.ts`) and 1 callsite in `workbench-lifecycle/service.ts` (L3060–3064: `worktreeExists` -> `workbench-lifecycle/deps.ts`, **MUST remain non-exported** so no new exported filesystem wrapper is introduced).
   - **Phase 10 (`flows/graph/runner-graph.ts`)**:
     - `runtime-data-boundary-inventory.ts`: 2 `repository-worktree` callsites (L238–254 -> `runner/capabilities.ts`), 10 `manager-flow-state` callsites (L2146–2169 -> `runner/hitl.ts`, `runner/post-action.ts`, `runner/attempt-lifecycle.ts`), and wrapper entries (L4201–4205).
     - **`web/lib/execution-host/__tests__/diagnostics-freshness.test.ts:41`**: `"lib/flows/graph/runner-graph.ts": "fresh"` checks both `admin.diagnostics({ refresh: true })` sites (L4547 enforcement gate & L4769 capability materialization) -> BOTH move into `lib/flows/graph/runner/capabilities.ts`, so move `"lib/flows/graph/runner-graph.ts": "fresh"` -> `"lib/flows/graph/runner/capabilities.ts": "fresh"` in Commit 14 (Phase 10C)!
2. **Vitest `vi.mock` / `vi.spyOn` & Runtime Import Contracts**:
   - **Phase 2 (7 namespace-spy suites on `@/lib/worktree`)**: `app/api/__tests__/task-launch-admission.integration.test.ts`, `app/api/__tests__/task-launch-external.integration.test.ts`, `lib/agents/__tests__/preparation-ownership.integration.test.ts`, `app/api/runs/[runId]/__tests__/promote-flow.integration.test.ts`, `lib/agents/__tests__/retry.integration.test.ts`, `lib/gc/__tests__/operational-disposition.integration.test.ts`, and `lib/__tests__/git-remotes.test.ts` -> verify ALL 7 pass against the thin `web/lib/worktree.ts` barrel!
   - **Phase 5**: `web/lib/flows/graph/consensus/__tests__/roles.test.ts:10` mocks `@/lib/agents/launch` for `resolveAgentLaunchRuntime` -> update to `@/lib/agents/launch-runtime`.
   - **Phase 8 (7 `vi.mock("@/lib/scratch-runs/service")` suites)**: ALL 7 (`app/api/runs/[runId]/activity/__tests__/route.test.ts`, `app/api/runs/[runId]/stream/__tests__/route.test.ts`, `app/api/scratch-runs/[runId]/discard/__tests__/route.test.ts`, `app/api/studio/local-packages/[id]/assistant/__tests__/route.test.ts`, `app/api/studio/local-packages/__tests__/assistant-attachments.test.ts`, `lib/product-workspace/__tests__/product-visibility-read-models.integration.test.ts`, `lib/scratch-runs/__tests__/scratch-redrive.integration.test.ts`) MUST be explicitly executed; keep external callers invoking `wakeQueuedScratchDispatch` through `@/lib/scratch-runs/service` so `scratch-redrive.integration.test.ts` retains interception.
   - **Phase 11 (`web/lib/db/schema.ts`)**: `web/drizzle.config.ts:8` AND `web/scripts/smoke-production-split-users.ts:154` explicitly import `./lib/db/schema.ts` -> keep `web/lib/db/schema.ts` as a `.ts` file (never `schema/index.ts`) and **NEVER** add `import "server-only"` (would crash unshimmed `drizzle-kit` CLI!).
   - **Phase 10**: `web/scripts/smoke-stage-d-web-replicas.ts:297` asserts structured log messages & `"flow-runner-graph"` logger name -> preserve exact logger names and message strings across all extracted runner submodules.

---

## 3. Commit Plan (19 Planned Checkpoints) & Dependency-Aware Rollback Matrix

Each high-risk phase separates mechanical extraction from deduplication/type-tightening and splits the heaviest orchestration boundaries into smaller independently verifiable checkpoints.

| Commit | Phase | Commit Message | Depends On | Rollback Scope |
|---|---|---|---|---|
| *(baseline)* | **Phase 1** | *(read-only baseline receipts & reusable untracked AST/cycle analyzer in `<evidence>/`)* | Clean HEAD | Read-only; discard `<evidence>/` |
| **Commit 1** | **Phase 2** | `refactor(web): decompose worktree git operations into web/lib/worktree/* and remove confirmed dead code` | Phase 1 | Independently revertible (unless Phase 9A/9B/10 reference updated inventory lines; cleanly cherry-pick/revert if no later inventory conflict) |
| **Commit 2** | **Phase 3** | `refactor(supervisor): decompose http-api registerRoutes into domain route registrars and command runner` | Phase 1 | **Independently revertible** (isolated to `supervisor/` + `execution-host-stage-d-contracts.test.mjs`) |
| **Commit 3** | **Phase 4** | `refactor(supervisor): decompose host-state SQLite store into supervisor/src/host-state/*` | Phase 1 | **Independently revertible** (isolated to `supervisor/src/host-state*`) |
| **Commit 4** | **Phase 5** | `refactor(web): extract agent launch runtime, trigger-source, types, workspace naming, and facade leaves to break Cycles A and B` | Phase 1 | Base of Agent chain — reverting requires first reverting Commits 5–7 (and any Commit 10–17 consumer using Phase 5 leaf paths directly) |
| **Commit 5** | **Phase 6A** | `refactor(web): extract agent execution binding, persistent park, prompt builder, profile MCP, consumer, and interactive turns` | Commit 4 | Sequential in Agent chain — reverting requires first reverting Commits 6–7 |
| **Commit 6** | **Phase 6B** | `refactor(web): extract agent flow-launch diversion, external dispatch guard, and session driver modules` | Commit 5 | Sequential in Agent chain — reverting requires first reverting Commit 7 |
| **Commit 7** | **Phase 6C** | `refactor(web): extract agent admission core, finalize launch.ts barrel, and update diagnostics/incarnation guards` | Commit 6 | Tip of Agent chain — independently revertible back to Commit 6 |
| **Commit 8** | **Phase 7A** | `refactor(web): mechanically extract HITL handlers into web/lib/services/hitl/* and update static guards` | Phase 1 (rec. Commit 7) | Base of HITL chain — reverting requires first reverting Commit 9 |
| **Commit 9** | **Phase 7B** | `refactor(web): consolidate HITL response/terminal helpers and eliminate internal untyped schema casts` | Commit 8 | Tip of HITL chain — independently revertible back to Commit 8 |
| **Commit 10** | **Phase 8** | `refactor(web): decompose scratch lifecycle into web/lib/scratch-runs/* and break owned-create-dispatch cycles` | Phase 1 (rec. Commit 9) | Independently revertible (except inventory context lines if later commits touch nearby entries) |
| **Commit 11** | **Phase 9A** | `refactor(web): decompose run promotion into web/lib/runs/promote/* with explicit merge/PR/scratch settlement` | Phase 2 (rec. Commit 1) | Base of `resolveWorkspacePublishName` if shared with Commit 12 — revert Commit 12 before Commit 11 |
| **Commit 12** | **Phase 9B** | `refactor(web): decompose workbench lifecycle operations into web/lib/workbench-lifecycle/* and break runs/stop cycle` | Commit 11 | Tip of Phase 9 chain — independently revertible back to Commit 11 |
| **Commit 13** | **Phase 10A–10B** | `refactor(web): extract flow graph pure helpers, runner types, and unified HITL escalation modules` | Phase 1 (rec. Commits 4–12) | Base of Graph chain — revert in reverse order (17 -> 16 -> 15 -> 14 -> 13) |
| **Commit 14** | **Phase 10C** | `refactor(web): extract flow graph capability materialization and node action dispatch modules` | Commit 13 | Sequential in Graph chain — revert 17 -> 16 -> 15 -> 14 |
| **Commit 15** | **Phase 10D-1** | `refactor(web): extract ADR-252 output repair loop with exhaustive 8-outcome discriminated union` | Commit 14 | Sequential in Graph chain — revert 17 -> 16 -> 15 |
| **Commit 16** | **Phase 10D-2** | `refactor(web): extract flow graph post-action validation, on_mismatch, gates, and artifact capture` | Commit 15 | Sequential in Graph chain — revert 17 -> 16 |
| **Commit 17** | **Phase 10E** | `refactor(web): extract flow graph admission, attempt lifecycle, transitions, and project terminal settlement` | Commit 16 | Tip of Graph chain — independently revertible back to Commit 16 |
| **Commit 18** | **Phase 11** | `refactor(web): decompose Drizzle schema into 23 acyclic domain modules under web/lib/db/schema/*` | Phase 1 (rec. Commit 17) | **Independently revertible** (preserves exact `web/lib/db/schema.ts` exports; zero physical DB or migration change) |
| **Commit 19** | **Phase 12** | `chore(arch): add scoped cycle lint guards, finalize dead-code cleanup, and update engineering docs` | Commits 1–18 | **Independently revertible** (lint rules, doc updates, and final dead-code disposition) |

> **Rollback discipline**: Never revert a foundational commit out of order across a sequential chain (`4 -> 5 -> 6 -> 7`, `8 -> 9`, `11 -> 12`, `13 -> 14 -> 15 -> 16 -> 17`). Roll back in reverse topological order within a chain; cross-package commits (`Commit 2`, `Commit 3`, `Commit 18`) remain completely orthogonal to Web domain chains.

---

## 4. Detailed Phase-by-Phase Implementation Plan

### Phase 1 — Reproducible Structural Analyzer, Compatibility Inventory & Full Baseline

#### Objective
Freeze a reproducible structural, dependency-cycle, public-API compatibility, execution-level test-inventory, performance, and transactional SQL query-count baseline on clean HEAD before editing any production file, and retain the AST structural/cycle analyzer for **mandatory execution at every commit checkpoint (Commits 1–19)**.

#### Current Implementation Findings
- Source tree has 76,790 LOC across the 10 primary files, 7 static runtime SCCs (led by the 254-node SCC around `web/lib/agents/launch.ts`), 6 full SCCs (515-node SCC touching 5 primary files), 335 Drizzle `pgTable` definitions (`354` runtime exports / `200` type exports) with 3 FK SCCs, and 133 `any` + 24 `as unknown as` occurrences.
- Existing observation, inventory, and case-comparison scripts (`scripts/test-inventory.mjs`, `scripts/observe-tests.mjs`, `scripts/compare-test-cases.mjs`, `web/scripts/generate-erd-dbml.ts`) are already in the repository and must be reused directly.

#### Files & Artifacts Affected
- Private evidence & retained tool directory `<evidence>/` (e.g., `.ai-factory/evidence/r2/` untracked or conversation scratch dir outside production bundles):
  - `r2-ast-check.mjs` + `r2-ast-config.json` (reproducible TypeScript AST analyzer & comparator covering static runtime imports, dynamic `import()` edges, type-only imports, `@/` aliases, barrel re-exports, Tarjan SCCs, per-file & per-function LOC/CC/Cog/nesting/mutable-state/exports for **both** facades **and** extracted implementation modules)
  - `baseline-ast.json`, `baseline-api-inventory.json`, `baseline-schema-meta.json`
  - `baseline-test-inventory.json` + Vitest/Node JSON execution reports for `--reference ... --report ...` parity
  - `baseline-resources/*.json` (`observe-tests.mjs` schema-4 receipts) + `baseline-query-counts.json` + `baseline-thresholds.json`
- Zero production code or test code changes in Phase 1.

#### Existing Implementations to Reuse
- `pnpm --silent test:inventory` and `node scripts/test-inventory.mjs --reference <ref> --report <actual>` (`scripts/test-inventory.mjs`)
- `node scripts/observe-tests.mjs cold|warm <command>` (`scripts/observe-tests.mjs`)
- `scripts/compare-test-cases.mjs`
- `web/lib/execution-host/__tests__/runtime-data-boundary-inventory.test.ts` (run via `test:unit`)

#### Explicit Steps & Tasks
- [x] **Task 1.1 — Environment & Execution-Paired Test Inventory Baseline**: Capture clean starting commit SHA, Node/pnpm/OS/Docker versions, run `pnpm runtime:check`, and capture:
  1. Static tracked inventory: `pnpm --silent test:inventory > <evidence>/baseline-test-inventory.json`.
  2. Capture Vitest discovery and execution JSON for Web unit and Supervisor unit and integration at `00487e595`. Pair each discovery with its own execution using §5.2. Compare the successful case identities across revisions separately, preserving repeated titles and mapping replacements in §9.
  - *Logging*: retain stdout/stderr JSON receipts in `<evidence>/`; log exact revision, platform, and worker caps (`MAISTER_TEST_MAX_WORKERS`, `NODE_OPTIONS`).
- [ ] **Task 1.2 — Retain Reproducible Structural & Dependency Analyzer**: Package the TypeScript AST analyzer (`<evidence>/r2-ast-check.mjs` + `r2-ast-config.json`) supporting two modes: `--capture <out.json>` and `--compare <baseline.json> --check-dirs <refactored-dirs>`. Capture `<evidence>/baseline-ast.json` (per-file LOC/code LOC, top functions LOC/CC/cognitive/nesting, mutable globals, `any`/`as unknown as`, fan-in/fan-out, static/dynamic/type-only graphs resolving `@/` aliases & barrel re-exports, Tarjan SCCs), `<evidence>/baseline-api-inventory.json` (every exported runtime/type symbol, overload, class, and runtime identity across all 10 primary files), and `<evidence>/baseline-schema-meta.json` (`Object.keys(mainSchema)` = 354 runtime keys + normalized `getTableConfig` for all 335 tables).
  - *Logging*: record exact analyzer version, file count, and runtime in `<evidence>/baseline-meta.json`.
- [ ] **Task 1.3 — Complete Performance, Build & Transactional Query-Count Baseline**: Run matched baseline observations via `node scripts/observe-tests.mjs` covering **every** metric required in the Phase 12 comparison table:
  1. `NODE_OPTIONS=--max-old-space-size=8192 pnpm --filter maister-web typecheck` (3 warm runs)
  2. `pnpm --filter @maister/supervisor typecheck` (3 warm runs)
  3. `pnpm --filter maister-web build` (1 cold + 1 warm run)
  4. `pnpm --filter maister-web test:unit` (3 warm runs, including `lib/execution-host/__tests__/runtime-data-boundary-inventory.test.ts` which is a **unit** suite!)
  5. `pnpm --filter @maister/supervisor test:unit` (3 warm runs)
  6. `pnpm --filter @maister/supervisor test:integration` (1 warm baseline run)
  7. Representative Web Postgres integration probes (`lib/db/__tests__/schema.integration.test.ts`, `lib/flows/graph/__tests__/output-repair.integration.test.ts`, `lib/agents/__tests__/launch-worktree-modes.integration.test.ts`, `lib/services/__tests__/hitl.integration.test.ts`, `lib/runs/__tests__/promote-shared-tree.integration.test.ts`) + capture hot-path SQL query counts inside critical transactions (agent admission tx, HITL permission claim tx, scratch append tx, promote finalize tx, graph node-close tx) into `<evidence>/baseline-query-counts.json` using PostgreSQL `pg_stat_statements` or query-counter instrumentation on the isolated test DB.
  - *Logging*: retain `resources.json` per observation; explicitly record any pre-existing failing case with base-SHA proof.
- [ ] **Task 1.4 — Freeze Regression Thresholds & Checkpoint Gate Script**: Write `<evidence>/baseline-thresholds.json`: typecheck & production build wall time `<= +10%`, peak RSS `<= +10%`, unit/integration median runtime `<= +10%`, transactional SQL query count delta `<= 0` on measured hot paths, `0` new static/dynamic/type cycles in refactored directories, `0` dropped test cases/requirement IDs, and `0` schema/ERD drift.
  - *Logging*: store frozen thresholds and exact comparison invocation in `<evidence>/baseline-thresholds.json`.

**Evidence status.** The original private analyzer, checkpoint receipts, frozen threshold file and matched benchmark series are unavailable in this checkout. The numeric criteria above remain in force. A review-time source scan cannot establish the full historical results.

#### Exact Validation Commands
```bash
pnpm runtime:check
pnpm --silent test:inventory > <evidence>/baseline-test-inventory.json
pnpm validate:docs:structure
pnpm validate:contracts:schemas
pnpm validate:requirements
pnpm --filter maister-web exec eslint .
pnpm --filter @maister/supervisor exec eslint .
NODE_OPTIONS=--max-old-space-size=8192 node scripts/observe-tests.mjs warm pnpm --filter maister-web typecheck
node scripts/observe-tests.mjs warm pnpm --filter @maister/supervisor typecheck
node scripts/observe-tests.mjs cold pnpm --filter maister-web build
node scripts/observe-tests.mjs warm pnpm --filter maister-web build
node scripts/observe-tests.mjs warm pnpm --filter maister-web test:unit
node scripts/observe-tests.mjs warm pnpm --filter @maister/supervisor test:unit
node scripts/observe-tests.mjs warm pnpm --filter @maister/supervisor test:integration
```

#### Acceptance Criteria, Risks & Rollback
- **Acceptance**: All baseline receipts, retained AST/cycle analyzer, execution JSON reports, build/integration resource baselines, and hot-path query counts captured on clean HEAD; all Docker-free checks green (or pre-existing failures separated with base-SHA proof); thresholds frozen.
- **Risks**: Unclean checkout or concurrent heavy checks distorting memory/time baselines. Mitigate by setting `MAISTER_MAX_CONCURRENT_HEAVY_CHECKS=1` on shared hosts and keeping `cold`/`warm` cache profiles identical.
- **Rollback**: Read-only phase; delete `<evidence>/`.

---

### Phase 2 — Refactoring Methodology Pilot: `web/lib/worktree.ts`

#### Objective
Establish and validate the R2 decomposition methodology (strictly acyclic submodule DAG, thin compatibility facade, atomic `runtime-data-boundary-inventory.ts` migration preserving `pathGeneric: true` wrapper coverage, dead-code removal with proof, `vi.spyOn` verification, and AST cycle check) on `web/lib/worktree.ts` (5,055 LOC, 142 exports, 90 prod / 90 test consumers, 0 runtime cycles).

#### Current Implementation Findings
- Combines 11 distinct Git/worktree responsibility groups: low-level exec & locking, worktree checkout lifecycle, branch/ref queries, diff/log/streaming + temp-index working-tree inspection, isolated preview/media snapshots, tree/blob reads, delivery forensics, merge/rebase promotion, remote/push transport, working-tree status/snapshot/squash/discard/rescue, and branch sync/conflict detection.
- **Git environment invariant (`web/lib/worktree.ts:75-88`)**:
  - `cLocaleGitEnv()` is built dynamically per call (`{ ...process.env, LC_ALL: "C" }`) so test overrides to `HOME` / `GIT_CONFIG_GLOBAL` take effect.
  - `NETWORK_GIT_ENV` is currently snapshotted at module load as `{ ...process.env, GIT_TERMINAL_PROMPT: "0", GIT_SSH_COMMAND: "ssh -o BatchMode=yes", LC_ALL: "C" }` (preserving SSH batch mode and NOT clearing `GIT_ASKPASS`). **Preserve both `cLocaleGitEnv` and `NETWORK_GIT_ENV` verbatim during extraction!**
- **Filesystem ownership scanner invariant (`web/test-support/filesystem-ownership.ts:1145-1174`)**:
  - The scanner computes effect propagation ONLY through **same-module** local calls.
  - `web/lib/worktree.ts` owns 19 direct fs/child_process callsites, 26 wrapper entries, and **3 `pathGeneric: true` wrappers** (`inspectDeliveryBase`, `inspectSourceCommit`, `verifyTrackedPathAbsent`) whose external callers (`promote.ts`, `sync-target.ts`, `brain/indexer.ts`, `brain/sources.ts`) are enumerated ONLY because `resolveBaseRef` and `resolveRefSha` live in the same module as their `execFileAsync("git", ...)` calls.
  - Therefore, keep `resolveBaseRef` and `resolveRefSha` calling `execFileAsync("git", ...)` directly inside `web/lib/worktree/branches.ts` (and keep domain-specific direct `execFileAsync` / `fs` calls inside their owning `worktree/*.ts` modules where they already exist), AND mark any shared low-level FS/process wrappers exported by `worktree/git-exec.ts` (`streamGitTruncatedTo`, `withTempIndexCopy`, `withIntentToAddTempIndex`, `pathExists`) as **`pathGeneric: true`** in `filesystemWrapperInventory` so wrapper coverage never silently decreases.
- Duplicates `--numstat -z` parsing (L665–702 vs L3073–3149), `errorText` inline extraction (9 sites), diff-range streaming setup (3 sites), promotion branch-switch/restore boilerplate (2 sites), `gitDir` sync-state probes (2 sites), `baseShaSchema` vs `gitCommitSchema`, and `revListLeftRightCounts` vs `aheadBehindCounts`.
- Contains 4 confirmed dead exports (`showFileAtHead`, `localBranchExists` + `LocalBranchExistsArgs`, `remoteBranchExists` + `RemoteBranchExistsArgs`, `isGitRepo`) and 1 prod-dead / test-only export (`commitFile` + args/result types, imported by 4 integration tests).

#### Before & After Responsibility Map (AST-Verified 0 Cycles)

```mermaid
flowchart TD
    Facade["web/lib/worktree.ts (thin server-only barrel, ~120 LOC)"]
    S["worktree/schemas.ts (Zod schemas, validate, DIFF_TRUNCATED_MARKER)"]
    E["worktree/git-exec.ts (runGit, cLocaleGitEnv, NETWORK_GIT_ENV, streamGitTruncatedTo, repoPromotionLocks, temp-index, errorText)"]
    B["worktree/branches.ts (refs, base commit, upstream, direct execFileAsync in resolveBaseRef/resolveRefSha -> inspectDeliveryBase/SourceCommit/verifyTrackedPathAbsent)"]
    W["worktree/working-tree.ts (status, snapshot, squash, discard, rescue refs, commitFile)"]
    D["worktree/diff.ts (diffRange, diffWorkingTree, logRange, unified numstat/name-status)"]
    PV["worktree/preview.ts (isolated worktree change preview & media snapshot)"]
    T["worktree/tree.ts (listTree, readBlob, listRegularRepositoryFiles)"]
    DH["worktree/delivery-history.ts (first-parent history, evidence-bound merge, reversal)"]
    PR["worktree/promotion.ts (promoteLocalMerge, promoteRebaseMerge)"]
    L["worktree/lifecycle.ts (add/detach/reattach/remove/prune/list worktrees)"]
    R["worktree/remotes.ts (GitPushRejectedError, pushBranch, fetch, pull, remotes)"]
    SY["worktree/sync.ts (fastForward, rebase/merge onto ref, abortSync, conflict markers, forceWithLease)"]

    Facade --> S & E & B & W & D & PV & T & DH & PR & L & R & SY
    L --> B & E & S
    R --> B & W & E & S
    SY --> B & R & E & S
    B & W & D & PV & T & DH & PR --> E & S
```

#### Proposed Module & Directory Structure (`web/lib/worktree/`)
- `web/lib/worktree/schemas.ts` (Layer 0, pure): `absolutePathSchema`, `branchNameSchema` re-export, `gitRefSchema`, `mergeBaseRefSchema`, `gitCommitSchema`, `repoRelPathSchema`, `remoteNameSchema`, `commitMessageSchema`, `runIdSchema`, `DIFF_TRUNCATED_MARKER`, `RESCUE_REF_ROOT`, `validate`.
- `web/lib/worktree/git-exec.ts` (Layer 1): `cLocaleGitEnv` (dynamic per-call), `NETWORK_GIT_ENV` (exact module-load snapshot preserving `GIT_TERMINAL_PROMPT: "0"`, `GIT_SSH_COMMAND: "ssh -o BatchMode=yes"`, `LC_ALL: "C"` — never clearing `GIT_ASKPASS`), `runGit`, `streamGitTruncatedTo` (`pathGeneric: true`), `withRepoPromotionLock` (+ singleton `repoPromotionLocks`), `withTempIndexCopy` (`pathGeneric: true`), `withIntentToAddTempIndex` (`pathGeneric: true`), `errorText`, `asError`, `isGitMissingRef`, `gitConfigValue`, `commitIdentityArgs`, `currentBranch`, `abortMerge`, `abortRebase`, `unmergedFiles`, `promotionHasUnmergedFiles`, `isAncestor`, `revListLeftRightCounts`, `resolveGitDir`, `pathExists` (`pathGeneric: true`).
- `web/lib/worktree/branches.ts` (Layer 2): `resolveBaseCommit`, `assertBaseCommitReachable`, `branchExists`, `removeBranch`, `listBranches`, `hasTagContainingCommit`, `getDefaultBranch`, `currentBranchName`, `headCommit`, `localBranchHead`, `remoteTrackingBranchHead`, `createBranchAtHead`, `createLocalBranchAt`, `branchUpstream`, `branchHasUpstream`, `setBranchUpstream`, `resolveBaseRef` (retains direct `execFileAsync` so `inspectDeliveryBase` stays a `pathGeneric: true` wrapper!), `resolveRefSha` (retains direct `execFileAsync` so `inspectSourceCommit` and `verifyTrackedPathAbsent` stay `pathGeneric: true` wrappers!), `inspectSourceCommit`, `verifyTrackedPathAbsent`, `inspectDeliveryBase`.
- `web/lib/worktree/working-tree.ts` (Layer 2): `statusPorcelain`, `snapshotDirtyWorktree`, `squashRunBranch`, `discardWorktree`, `rescueRestoreCommand`, `listRescueRefs`, `writeRescueRef`, `discardWorktreeChanges`, plus `commitFile` (retained until Phase 12 audit).
- `web/lib/worktree/diff.ts` (Layer 2): `diffRunWorkspaceFileMetadata`, `diffRunWorkspace`, `logRange`, `logRangeBounded`, `diffRange`, `diffRangeBounded`, `diffWorkingTree` (retains direct `execFileAsync`), `diffNameStatus`, `diffChangeStats`, `diffWorkingTreeChangeStats` (retains direct `execFileAsync`), plus unified NUL-terminated `--name-status -z` / `--numstat -z` parser helpers keeping lenient vs strict contracts explicit via typed parser options.
- `web/lib/worktree/preview.ts` (Layer 2): `verifyPreviewWorktreePath` (`realpath`), `readLocalWorktreeChangePreview`, `readLocalWorktreeMedia`, `readLocalCommittedWorkspace`, `readLocalWorktreeSnapshot` (`utimes` + `isolatedGitPreviewObjects`), `withLocalWorkspacePreview`.
- `web/lib/worktree/tree.ts` (Layer 2): `listRegularRepositoryFiles`, `listTree`, `readBlob` (retains direct `execFileAsync`).
- `web/lib/worktree/delivery-history.ts` (Layer 2): `firstParentDeliveryHistory`, `deliveryHistoryStats`, `deliveryCommitStats`, `findEvidenceBoundMerge`, `findTargetMergeByRunId`, `verifyDeliveredCommitReversal`.
- `web/lib/worktree/promotion.ts` (Layer 2): `promoteLocalMerge`, `promoteRebaseMerge` + shared internal `withTargetBranchCheckout` helper.
- `web/lib/worktree/lifecycle.ts` (Layer 3): `addWorktree`, `addDetachedWorktree`, `pruneWorktrees` (retains direct `execFileAsync`), `removeWorktree`, `removeOwnedWorktree`, `listWorktrees`, `parsePorcelain`, `addWorktreeForBranch`.
- `web/lib/worktree/remotes.ts` (Layer 3): `GitPushRejectedError` (single canonical class definition), `isNonFastForwardPush`, `pushBranch` (retains direct `execFileAsync` + `NETWORK_GIT_ENV`), `remoteOnlyCommitCount`, `mergeOnlyJoinsItsParents`, `listRemotes`, `remoteAdd`, `remoteSetUrl`, `remoteRemove`, `listRemoteUrls`, `getRemoteUrl`, `fetchRemote` (retains direct `execFileAsync`), `pullRemote`, `remoteBranchHead` (retains direct `execFileAsync`).
- `web/lib/worktree/sync.ts` (Layer 4): `fastForwardWorktreeToRef`, `remoteTrackingRefExists`, `aheadBehindCounts`, `ffUpdateLocalBranch`, `rebaseOntoRef`, `mergeFromRef`, `syncOperationInProgress`, `abortSyncOperation`, `restoreWorktreeToCommit`, `hasConflictMarkers` (retains direct `execFileAsync`), `forceWithLeasePush`.
- `web/lib/worktree.ts` (Layer 5): `"server-only"` public barrel re-exporting all 74 active functions (including `commitFile`), 45 active types, 4 schemas/constants, and `GitPushRejectedError`.

#### Public APIs & Behavioral Invariants to Preserve
- Preserve all 194 consumers' imports from `@/lib/worktree`, exact `GitPushRejectedError` prototype chain (`instanceof GitPushRejectedError && isMaisterError(err)`), `repoPromotionLocks` singleton identity, and `vi.spyOn(worktree, ...)` configurability across all 7 namespace-spy suites.
- Preserve every subtle Git guard: dynamic `cLocaleGitEnv()`, exact `NETWORK_GIT_ENV` (module-load snapshot + `GIT_SSH_COMMAND: "ssh -o BatchMode=yes"` + `GIT_TERMINAL_PROMPT: "0"` + `LC_ALL: "C"`), 2-dot (`base..branch`) diffs, `addWorktree` provenance failure rollback (`worktree remove --force` + `branch -D`), temp-index copy + `utimes(1,1)` racy-git defense + `isolatedGitPreviewObjects`, `writeRescueRef` 2nd-parent staged index + empty old-oid, `git clean -fd` (never `-fdx`) + containment check, `pullRemote` 503-fetch vs 409-merge split, `merge-base --is-ancestor` check before divergence claim, `squashRunBranch` `HEAD^{tree}` identity guard, `redactUrl` on all remote stderr, `getDefaultBranch` `--show-prefix === ""` root check, `hasConflictMarkers` `sinceRef...HEAD` range, and exact `--end-of-options` argv parity (omitted on `resolveRefSha`).
- **Existing implementations to reuse**: `executeRepositoryGit` / `executeRepositoryGitBytes` (`lib/project-config-persistence/git-process.ts`), `withRepositoryMutationFence` (`repository-lock.ts`), `installWorktreeProvenance` (`worktree-provenance.ts`), `isolatedGitPreviewObjects` (`runtime/git-preview-objects.ts`), `branchNameSchema` (`lib/git-ref-names.ts`), `tracePreparationOperation` (`lib/agents/preparation-trace.ts`).

#### Explicit Extraction Tasks
- [x] **Task 2.1**: Extract `web/lib/worktree/schemas.ts` (drop duplicate `baseShaSchema` in favor of `gitCommitSchema`) and `web/lib/worktree/git-exec.ts` (preserving exact `cLocaleGitEnv` AND exact `NETWORK_GIT_ENV` module-load snapshot with `GIT_SSH_COMMAND: "ssh -o BatchMode=yes"`, `streamGitTruncatedTo`, `withRepoPromotionLock`, `withTempIndexCopy`, `withIntentToAddTempIndex`, `errorText`, `abortMerge`/`abortRebase`, `unmergedFiles`, `isAncestor`, `revListLeftRightCounts`, `resolveGitDir`, `pathExists`).
  - *Logging*: preserve `pino({ name: "worktree" })` logger and existing truncation/timeout/cleanup `warn`/`info` events with exact structured keys (`repoPath`, `worktreePath`, `branch`, `maxBytes`, `truncated`).
- [x] **Task 2.2**: Extract Layer 2 modules: `branches.ts` (retaining direct `execFileAsync` inside `resolveBaseRef`/`resolveRefSha`), `working-tree.ts`, `diff.ts`, `preview.ts`, `tree.ts`, `delivery-history.ts`, `promotion.ts` (shared `withTargetBranchCheckout`). Remove confirmed dead exports `showFileAtHead`, `localBranchExists` (`LocalBranchExistsArgs`), `remoteBranchExists` (`RemoteBranchExistsArgs`), and `isGitRepo`. Consolidate inline `(e.stderr ?? e.message)` catches onto `errorText(err)`.
  - *Logging*: preserve `redactUrl` redaction on all remote/branch error logs and preserve `squashRunBranch` fallback `warn` and `promoteLocalMerge`/`promoteRebaseMerge` branch-restore `warn` logs.
- [x] **Task 2.3**: Extract Layer 3–4 modules (`lifecycle.ts`, `remotes.ts`, `sync.ts`) and replace `web/lib/worktree.ts` with the thin `"server-only"` re-export facade preserving all active exports and `GitPushRejectedError` identity. Run `<evidence>/r2-ast-check.mjs --compare <evidence>/baseline-ast.json --check-dirs web/lib/worktree` to verify 0 cycles and measure extracted-module metrics.
  - *Logging*: preserve `tracePreparationOperation("checkout.add_detached" | "checkout.remove", ...)` spans and `pushBranch`/`pullRemote`/`forceWithLeasePush` structured logs.
- [x] **Task 2.4**: Update `web/lib/execution-host/__tests__/fixtures/runtime-data-boundary-inventory.ts` atomically: relocate all 19 direct callsites to their new `lib/worktree/*.ts` modules, classify `lib/worktree/git-exec.ts` shared helpers (`streamGitTruncatedTo`, `withTempIndexCopy`, `withIntentToAddTempIndex`, `pathExists`) as `pathGeneric: true` and classify their callsites in `diff.ts`/`working-tree.ts`/`preview.ts`/`sync.ts`, confirm `lib/worktree/branches.ts#{inspectDeliveryBase,inspectSourceCommit,verifyTrackedPathAbsent}` remain `pathGeneric: true` wrappers with all 6 external caller sites (`promote.ts`, `sync-target.ts`, `brain/indexer.ts`, `brain/sources.ts`) preserved, and remove the dead `remoteBranchExists` wrapper row. Run `runtime-data-boundary-inventory.test.ts` and all 7 `vi.spyOn(worktree, ...)` suites!
  - *Logging*: document exact scanner wrapper-detection parity (zero dropped `pathGeneric: true` external callers) in Commit 1 notes.

#### Regression Witnesses & Exact Validation Commands
- **Unit, Static Guard & AST Gate**:
  ```bash
  node <evidence>/r2-ast-check.mjs --compare <evidence>/baseline-ast.json --check-dirs web/lib/worktree
  pnpm --filter maister-web typecheck
  pnpm --filter maister-web exec eslint lib/worktree.ts lib/worktree
  pnpm --filter maister-web test:unit \
    lib/execution-host/__tests__/runtime-data-boundary-inventory.test.ts \
    lib/__tests__/worktree.test.ts \
    lib/__tests__/worktree-range.test.ts \
    lib/__tests__/worktree-tree.test.ts \
    lib/__tests__/worktree-sync.test.ts \
    lib/__tests__/worktree-default-branch.test.ts \
    lib/__tests__/worktree-diff-namestatus.test.ts \
    lib/__tests__/worktree-remote-branches.test.ts \
    lib/__tests__/push-branch-redaction.test.ts \
    lib/__tests__/remote-only-commit-count.test.ts \
    lib/__tests__/rescue-ref-index.test.ts \
    lib/__tests__/resolve-ref-sha.test.ts \
    lib/__tests__/squash-run-branch.test.ts \
    lib/__tests__/git-remotes.test.ts \
    lib/runs/__tests__/promote-service.test.ts
  ```
- **Focused Integration (ALL 7 `vi.spyOn` suites + real-git witnesses)**:
  ```bash
  pnpm --filter maister-web test:integration \
    app/api/__tests__/task-launch-admission.integration.test.ts \
    app/api/__tests__/task-launch-external.integration.test.ts \
    lib/agents/__tests__/preparation-ownership.integration.test.ts \
    app/api/runs/\[runId\]/__tests__/promote-flow.integration.test.ts \
    lib/agents/__tests__/retry.integration.test.ts \
    lib/gc/__tests__/operational-disposition.integration.test.ts \
    lib/__tests__/project-pull.integration.test.ts \
    lib/__tests__/worktree-provenance-config-lock.integration.test.ts \
    lib/workbench-lifecycle/__tests__/real-git.integration.test.ts \
    lib/workbench-git/__tests__/publish.integration.test.ts \
    lib/workbench-git/__tests__/discard.integration.test.ts \
    lib/runs/__tests__/sync-target.integration.test.ts
  ```
- **Characterization Gate**: Existing 15 unit suites + 12 integration suites cover all branches; verify `NETWORK_GIT_ENV` SSH batch mode behavior via `push-branch-redaction.test.ts` and `git-remotes.test.ts` before extraction.

#### Measurable Acceptance Criteria, Risk & Rollback
- **Acceptance**: `web/lib/worktree.ts` <= 150 LOC facade; 12 cohesive acyclic modules under `web/lib/worktree/` (0 cycles verified by AST gate); 4 confirmed dead exports removed; `runtime-data-boundary-inventory.test.ts` passes with 0 unclassified/stale/duplicate entries and 100% preserved `pathGeneric: true` caller auditing; all 15 unit + 12 integration suites (including all 7 spy suites) pass GREEN -> GREEN.
- **Risks**: (1) `vi.spyOn(worktree, fn)` failing on ESM re-export getters in Vitest -> verified immediately across all 7 spy suites; (2) `revListLeftRightCounts` vs `aheadBehindCounts` reversed argument order -> keep both signatures intact and unit-tested; (3) silent reduction in `filesystem-ownership.ts` wrapper coverage -> prevented by keeping `resolveBaseRef`/`resolveRefSha` direct `execFileAsync` inside `branches.ts` and marking `git-exec.ts` helpers `pathGeneric: true`.
- **Dependencies**: Phase 1 baseline complete.
- **Rollback**: Commit 1 independently revertible (`git revert`); zero DB or wire impact.
- **Commit Checkpoint**: **Commit 1** (after Tasks 2.1–2.4 pass all Phase 2 commands + pilot retrospective confirming conventions for Phases 3–11).

---

### Phase 3 — Supervisor HTTP Decomposition (`supervisor/src/http-api.ts`)

#### Objective
Decompose `registerRoutes` (3,921 LOC, CC 452, cognitive 939) inside `supervisor/src/http-api.ts` (4,783 LOC) into cohesive domain route registrars preserving all **41 direct route registrations** and 2 sub-registrars in **exact existing registration order**, a shared enveloped-command runner, an isolated turn-execution/steering engine, and an adapter diagnostics probe module, while preserving exact root Fastify encapsulation, hook/error-handler precedence, streaming/backpressure lifecycle, and wire/OpenAPI/Stage-D contract parity.

#### Current Implementation Findings
- `registerRoutes` binds **41 direct `app.<method>` routes** plus 2 sub-registrars (`registerLivePreviewApi` at L2561, `registerWorkspacePreparation` at L2562) inside a single 3,921-line closure, together with 5 lifecycle hooks (`onRequest`, `addContentTypeParser`, `onClose`, `preClose`, 2× `onReady`), the global 6-tier `setErrorHandler`, 4 command runners (`runCommand`, `runRestartableUploadCommand`, `runRuntimeObjectDeleteCommand`, `runAsyncPromptCommand`), and the prompt/steering execution engine (`executePromptTurn` 340L, `executeSteer` 135L, `preparePromptContentBlocks` 114L).
- **Exact current route registration order (MUST preserve verbatim!)**:
  1. `GET /health` (L2431), `GET /capabilities` (L2495)
  2. `registerLivePreviewApi` (L2561), `registerWorkspacePreparation` (L2562)
  3. `GET /v1/repositories/:repositoryId/refs` (L2575), `POST /v1/repositories/resolve-revision` (L2599)
  4. `/runtime-objects*` (7 routes, L2653–2957)
  5. `/runtime-events*` (4 routes, L3031–3174)
  6. `GET /diagnostics` (L3231), `POST /diagnostics/env-refs` (L3245)
  7. `/stand-operations/*` (5 routes, L3260–3325)
  8. `/workspaces/*` (5 routes, L3339–3589) & `/commands/*` (2 routes, L3633–3682)
  9. `/sessions*` (9 routes, L3713–4606)
  10. `POST /model-catalog/resolve` (L4644), `POST /mcp/prepare` (L4690), `POST /mcp-probe` (L4740)
- **Initialization-order hazard**: `GET /capabilities` (L2495) currently closes over `const workspaceSources` declared *below* it at L2560 — initializing `workspaceSources` upfront inside `createHttpApiContext` eliminates this TDZ hazard cleanly.
- **Stage D static contract test trap**: `scripts/execution-host-stage-d-contracts.test.mjs:1069` directly reads `supervisor/src/http-api.ts` asserting `httpApi.includes("OPERATIONAL_WORKSPACE_HEADER")` -> must be co-updated to read `supervisor/src/http-api/routes-health-capabilities.ts` in the same commit!
- **Dead code**: `InputBody` (L253) and `CheckpointResponse` (L247) have 0 references across the monorepo; `versionProbeArgs` (L593) is a 1-line single-use wrapper.
- **Duplication**:
  - Runtime object UUID param validation (`z.string().guid().safeParse(...)` -> `runtime_object_missing`) copy-pasted 4× across `GET`/`PUT`/`GET content`/`DELETE /runtime-objects/:id` (L2683, L2706, L2831, L2958).
  - Receipt persistence (`if (event) putReceiptWithRuntimeEvent else putReceipt`), replay header setting (`X-Maister-Command-Replayed`), and 204-vs-body reply emission repeated across all 4 command runners (L1112–1559).
  - 4 stand read routes (`/receipt`, `/observe`, `/verify`, `/logs`, L3287–3335) repeat identical schema parse + missing-transport `PRECONDITION` guard + send.
- **Fastify Encapsulation Invariant**: `supervisor/src/main.ts` registers `/_workload/*` and binding routes directly on root `app` before calling `registerRoutes`. `registerRoutes` MUST continue registering plain functions `registerXxxRoutes(ctx)` on the **root `FastifyInstance`** (NEVER `app.register(...)` child plugins) so `onRequest` host-key verification, `application/octet-stream` parser, `preClose` subscriber teardown, `onReady` recovery hooks, and `setErrorHandler` apply uniformly across every route.

#### Before & After Responsibility Map (Exact Registration Order, 0 Cycles)

```mermaid
flowchart TD
    Main["supervisor/src/main.ts"] --> Entry["supervisor/src/http-api.ts (registerRoutes root composition + public re-exports, ~220 LOC)"]
    Entry --> Ctx["http-api/context.ts (HttpApiContext, upfront workspaceSources, hooks, error handler, parsers)"]
    Entry --> Cmd["http-api/command-runner.ts (parseCommandBody, receiptAdmission, 4 command runners, shared persist/send helpers)"]
    Entry --> Diag["http-api/diagnostics-probe.ts (probeAdapterVersion, diagnoseAdapterBinary, computeSupervisorDiagnostics)"]
    Entry --> Turn["http-api/prompt-engine.ts (preparePromptContentBlocks, executePromptTurn, executeSteer, cancelUnownedTurn)"]
    Entry -->|"1"| R1["http-api/routes-health-capabilities.ts (/health, /capabilities)"]
    Entry -->|"2"| Sub["Existing: registerLivePreviewApi + registerWorkspacePreparation"]
    Entry -->|"3"| R2["http-api/routes-repositories.ts (/v1/repositories/*)"]
    Entry -->|"4"| R3["http-api/routes-runtime-objects.ts (7 /runtime-objects* routes)"]
    Entry -->|"5"| R4["http-api/routes-runtime-events.ts (4 /runtime-events* routes)"]
    Entry -->|"6"| R5["http-api/routes-diagnostics.ts (/diagnostics, /diagnostics/env-refs)"]
    Entry -->|"7"| R6["http-api/routes-stand-operations.ts (5 /stand-operations/* routes)"]
    Entry -->|"8"| R7["http-api/routes-workspaces-commands.ts (5 /workspaces/*, 2 /commands/*)"]
    Entry -->|"9"| R8["http-api/routes-sessions.ts (9 /sessions* routes)"]
    Entry -->|"10"| R9["http-api/routes-catalog-mcp.ts (3 catalog/mcp routes)"]
    R1 & R2 & R3 & R4 & R5 & R6 & R7 & R8 & R9 --> Ctx
    R3 & R6 & R7 & R8 & R9 --> Cmd
    R8 --> Turn
    R5 --> Diag
```

#### Proposed Module & Directory Structure (`supervisor/src/http-api/`)
*(No `supervisor/src/http-api/index.ts`; keep `supervisor/src/http-api.ts` as the unambiguous entry point.)*
- `supervisor/src/http-api/types.ts`: `RegisterRoutesOptions`, `SpawnOverrides`, `EmptyPayloadSchema`, `InputBodySchema`, `SessionIdParams`, `CommandIdParams`, `ParsedCommand`, `SessionCommandKind`, `SESSION_COMMAND_KIND_SET`, `isSessionCommandKind`, `INTENTIONALLY_PARKED`, `SESSION_STATUSES`, `SUPERVISOR_STARTED_AT_MS`, `SUPERVISOR_VERSION`.
- `supervisor/src/http-api/context.ts`: `HttpApiContext` (initializes `receipts`, `runtimeObjects`, `sharedMediaProfiles`, `runtimeEvents`, `runtimeEventSubscribers`, `workspaces`, `turnWorkspaceViews`, **`workspaceSources` initialized upfront before any route registration**, `diagnostics` cache, `fenceLog`, `parkPausedProducer`), `registerRootHooksAndErrorHandler(ctx)` (preserving exact 6-step `setErrorHandler` precedence, `onRequest` host-key check, `application/octet-stream` parser, `onClose` storage unsubscribe, `preClose` subscriber close, `onReady` #1 process+prompt recovery, synchronous `runtimeObjects.recoverAfterRestart` + receipt completion, `onReady` #2 `sweepAllTurnViews`), query/cursor helpers (`countSessionsByStatus`, `parseHealthStreamOption`, `parseDiagnosticsRefresh`, `parseRuntimeEventCursor`, `waitForRuntimeEventAppend`, `parseRuntimeObjectIdParam`, `throwIfFenced`, `runtimeEventSupervisorError`).
- `supervisor/src/http-api/diagnostics-probe.ts`: `isExecutableFile`, `findExecutablePath`, `diagnosticEnvRefs`, `PROBE_ALLOWED_ENV_NAMES`, `sanitizedProbeEnv`, `appendBounded`, `probeAdapterVersion` (preserving detached POSIX group kill `-child.pid`), `diagnoseAdapterBinary`, `computeSupervisorDiagnostics`, `smokeCacheVersion`.
- `supervisor/src/http-api/command-runner.ts`: `receiptAdmission` (canonical ADR-183 D-D1 table), `parseCommandBody`, `createCommandEvent`, `emitCommandEvent`, `commandStatus`, `requirePriorEpochRetirement`, shared `persistCommandReceipt` & `sendCommandOutcome` helpers, `runCommand`, `runRestartableUploadCommand`, `assertRuntimeObjectDeleteFence`, `runRuntimeObjectDeleteCommand`, `runAsyncPromptCommand`.
- `supervisor/src/http-api/prompt-engine.ts`: `workspaceFileRootsForTurn`, `preparePromptContentBlocks`, `awaitSteerBarrier`, `steerRefusal`, `isPromptActive`, `assertSteerable`, `executeSteer`, `cancelUnownedTurn`, `throwIfParkedByPressure`, `throwIfProducerOutputFailed`, `executePromptTurn`.
- **9 Root Route Registrars invoked in exact original order**:
  1. `routes-health-capabilities.ts`: `GET /health`, `GET /capabilities` *(referenced by `scripts/execution-host-stage-d-contracts.test.mjs:1069`)*
  2. *(existing `registerLivePreviewApi` + `registerWorkspacePreparation`)*
  3. `routes-repositories.ts`: `GET /v1/repositories/:repositoryId/refs`, `POST /v1/repositories/resolve-revision`
  4. `routes-runtime-objects.ts`: `runtimeObjectEvent` + all 7 `/runtime-objects*` routes using single `parseRuntimeObjectIdParam(req.params)`
  5. `routes-runtime-events.ts`: 4 `/runtime-events*` routes (`GET /runtime-events` SSE, `GET /runtime-events/page` local-socket-only guard `req.raw.socket.remoteAddress !== undefined`, `GET /runtime-events/span`, `POST /runtime-events/ack`)
  6. `routes-diagnostics.ts`: `GET /diagnostics`, `POST /diagnostics/env-refs`
  7. `routes-stand-operations.ts`: 5 `/stand-operations/*` routes (with small helper for transport-configured check)
  8. `routes-workspaces-commands.ts`: 5 `/workspaces*` routes + 2 `/commands*` routes
  9. `routes-sessions.ts`: all 9 `/sessions*` routes (lifecycle, prompts, cancel, SSE stream, checkpoint, input, steer)
  10. `routes-catalog-mcp.ts`: `/model-catalog/resolve`, `/mcp/prepare`, `/mcp-probe`
- `supervisor/src/http-api.ts`: re-exports `registerRoutes`, `RegisterRoutesOptions`, `SpawnOverrides`, `EmptyPayloadSchema`, `runtimeEventSupervisorError`; wires `createHttpApiContext` -> `registerRootHooksAndErrorHandler` -> registrars 1..10 in exact original order.

#### Public APIs & Behavioral Invariants to Preserve
- Public exports preserved verbatim: `registerRoutes`, `RegisterRoutesOptions`, `SpawnOverrides`, `EmptyPayloadSchema`, `runtimeEventSupervisorError`. Dead exports `InputBody` and `CheckpointResponse` removed.
- Exact OpenAPI (`docs/api/supervisor.openapi.yaml`) and AsyncAPI (`docs/api/async/supervisor-sse.asyncapi.yaml`) parity: all 41 direct routes + 2 sub-registrars, exact registration order, status codes (202 async prompt, 204 delete, 409/410/413/416/503), `X-Maister-Command-Replayed` header, `bodyLimit: 4096` on `/shared-publication`, local-socket-only 404 on `/runtime-events/page`, SSE headers (`X-Accel-Buffering: no`) & `Last-Event-ID` replay before `writeHead` (so lost floor answers 409, not empty 200), backpressure pause on subscriber sink, D6 boot `turn_lost` repair before serving retirement, and `preClose` (never `onClose`) subscriber shutdown.
- **Existing implementations to reuse**: `registerLivePreviewApi`, `registerWorkspacePreparation` (disposition recorded in Section 10 — do not expand Phase 3 to rewrite `workspace-prepare-api.ts`), `createDiagnosticsCache`, `CommandReceipts`, `applyFence`, `WorkspaceRegistry`, `TurnWorkspaceViews`, `RuntimeObjectStore`, `RuntimeEventPublisher`, `RuntimeEventSubscribers`.

#### Explicit Extraction Tasks
- [x] **Task 3.1**: Extract `supervisor/src/http-api/types.ts` and `supervisor/src/http-api/diagnostics-probe.ts` (removing dead `InputBody`, `CheckpointResponse`, and inlining `versionProbeArgs`).
  - *Logging*: preserve `diagnostics.cache` child logger and all probe timeout/error `warn`/`debug` entries without logging env-var values.
- [x] **Task 3.2**: Extract `supervisor/src/http-api/context.ts` (initializing `workspaceSources` upfront before route registration, preserving exact hook registration order and 6-tier `setErrorHandler` precedence) and `supervisor/src/http-api/command-runner.ts` (consolidating `persistCommandReceipt` and `sendCommandOutcome` across the 4 runners while preserving exact admission/fence/replay semantics).
  - *Logging*: preserve `fenceLog`, `runtime-event-stream-opened`, `runtime-event-acknowledged`, `runtime-event-span-unavailable`, and command-rejection structured logs.
- [x] **Task 3.3**: Extract `supervisor/src/http-api/prompt-engine.ts` (`preparePromptContentBlocks`, `executePromptTurn`, `executeSteer`, `cancelUnownedTurn`, pressure/output guards).
  - *Logging*: preserve `steer route` warnings, turn-view cleanup logs, and pressure-park structured diagnostics.
- [x] **Task 3.4**: Extract all 9 route registrar modules in exact registration order (`routes-health-capabilities.ts` -> `routes-repositories.ts` -> `routes-runtime-objects.ts` -> `routes-runtime-events.ts` -> `routes-diagnostics.ts` -> `routes-stand-operations.ts` -> `routes-workspaces-commands.ts` -> `routes-sessions.ts` -> `routes-catalog-mcp.ts`) using shared `parseRuntimeObjectIdParam`, and reduce `supervisor/src/http-api.ts` to the root composition facade (~220 LOC). Atomically update `scripts/execution-host-stage-d-contracts.test.mjs:1069` to read `supervisor/src/http-api/routes-health-capabilities.ts` for `OPERATIONAL_WORKSPACE_HEADER`. Run AST cycle gate on `supervisor/src/http-api`.
  - *Logging*: preserve every `http GET/POST/DELETE ...` structured info/debug log field (`status`, `cache`, `transport`, `latencyMs`, `executionWorkspaceId`, `commandId`).

#### Regression Witnesses & Exact Validation Commands
```bash
node <evidence>/r2-ast-check.mjs --compare <evidence>/baseline-ast.json --check-dirs supervisor/src/http-api
pnpm --filter @maister/supervisor typecheck
pnpm --filter @maister/supervisor exec eslint .
pnpm --filter @maister/supervisor test:unit
pnpm --filter @maister/supervisor test:integration
pnpm --filter @maister/supervisor test:integration:ab
node --test scripts/execution-host-stage-d-contracts.test.mjs
pnpm test:stage-ab-lane
pnpm validate:contracts:schemas
```
Key direct witnesses inside the above suites: `checkpoint.test.ts`, `outbox-refusal-wire.test.ts`, `cancel-route.test.ts`, `steer-route.test.ts`, `strict-envelope.integration.test.ts`, `diagnostics-route.integration.test.ts`, `env-refs.integration.test.ts`, `model-catalog-{route,e2e}.integration.test.ts`, `runtime-{objects,publication,event-outbox,event-ack,event-span,event-backpressure,event-pressure}.integration.test.ts`, `command-receipts.integration.test.ts`, `workspace-{adoption,preparation,confined-read,file-ref}.integration.test.ts`, `permission-{cap,roundtrip}.integration.test.ts`, `output-{verification,seal-revisions,memory}.integration.test.ts`, `stand-transport.integration.test.ts`, `wss-workload-control.integration.test.ts`, `https-poll-multi-window.integration.test.ts`, `main-wiring.test.ts`, `openapi-examples.test.ts`, `scripts/execution-host-stage-d-contracts.test.mjs`.

#### Measurable Acceptance Criteria, Risk & Rollback
- **Acceptance**: `supervisor/src/http-api.ts` <= 250 LOC; all 41 direct routes + 2 sub-registrars registered on root `app` in exact original order; largest function in `http-api/*` <= 350 LOC (`executePromptTurn` cleanly isolated); `workspaceSources` initialized before `/capabilities`; 0 cycles verified by AST gate; `@maister/supervisor` typecheck, lint, unit, full `test:integration`, `test:integration:ab`, `execution-host-stage-d-contracts.test.mjs`, `test:stage-ab-lane`, and `validate:contracts:schemas` all pass GREEN -> GREEN.
- **Risks**: Fastify encapsulation drift if child plugins were used (avoided by plain root registrars); subtle hook ordering change breaking `onReady` D6 boot repair or `preClose` SSE drain (verified by `command-receipts.integration.test.ts`, `shutdown.test.ts`, `main-wiring.test.ts`).
- **Dependencies**: Phase 1 baseline (independent of Phase 2, follows Phase 2 pilot sign-off).
- **Rollback**: Commit 2 is independently revertible (`git revert`); zero schema or web impact.
- **Commit Checkpoint**: **Commit 2** (after Tasks 3.1–3.4 pass all Supervisor & Stage D contract checks).

---

### Phase 4 — Supervisor Persistence Decomposition (`supervisor/src/host-state.ts`)

#### Objective
Decompose `openHostState` (2,500 LOC, CC 293, cognitive 467) and surrounding SQLite DDL/migration/pruner code in `supervisor/src/host-state.ts` (5,062 LOC) into narrow, single-owner storage modules under `supervisor/src/host-state/` while preserving single-connection handle ownership, prepared-statement caching, every `BEGIN IMMEDIATE` atomic transaction boundary, every distinct active-workload SQL predicate, exact `storage.write` accounting semantics, v0..v31 upgrade compatibility, and exact shutdown ordering.

#### Current Implementation Findings
- `supervisor/src/host-state.ts` already delegates 5 subsystems to sibling files (`non-run-receipts.ts`, `operational-integrity-store.ts`, `outbox-budget.ts`, `outbox-ack.ts`, `runtime-file-budget.ts`), yet still embeds ~760 LOC of DDL + v0..v31 migrations, 2,500 LOC inside `openHostState`, and ~950 LOC of outbox/audit/pruner helpers.
- All multi-statement mutations use flat `BEGIN IMMEDIATE ... COMMIT` (zero `SAVEPOINT`s), repeated ~14 times with identical `ROLLBACK` boilerplate.
- **CRITICAL Behavioral Preservation #1 — Four Semantically Distinct Active-Workload Predicates (DO NOT MERGE!)**:
  1. `outstandingWorkspaceWorkloads` (L2546): host-wide `kind = 'workspace.run'` where `phase = 'accepted' OR (phase = 'completed' AND json_extract(body_json, '$.result.quiescence') = 'uncertain')` (no `physicalKey`).
  2. `checkOperationalWorkspaceQuiescence` (L3081–3106): matches `workload.phase = 'accepted'` OR unretired physical-key workload, AND matches EITHER `$.workspaceProcess.physicalKey = ?` OR an active `workspaces` row on `real_path` matching `workspaceTarget.handle` / `run_id` — so an `accepted` workload blocks quiescence **before** acquiring a physical process key!
  3. `recordWorkspaceWorkloadProcess` (L3250–3256): excludes self (`active.command_id <> command_receipts.command_id`) and checks ONLY the unretired physical-key fragment (NOT `phase = 'accepted'`).
  4. `claimWorkspaceGitOperation` (L3345–3349): checks ONLY the unretired physical-key fragment for `workload.kind = 'workspace.run'`.
  - **Rule**: Keep all 4 queries semantically distinct! Share **only** the identical 3-line SQL predicate fragment `unretiredPhysicalWorkloadPredicate(alias)` (`json_extract(${alias}.body_json, '$.workspaceProcess.physicalKey') = ? AND json_extract(${alias}.body_json, '$.workspaceProcessRetired') IS NOT 1 AND json_extract(${alias}.body_json, '$.result.quiescence') IS NOT 'proved'`) across sites #2, #3, and #4.
- **CRITICAL Behavioral Preservation #2 — Exact `storage.write` Semantics in `failRuntimeObject` & `insertWorkspaceWait`**:
  - `sqlite-storage.ts#storage.write` increments `cachedOps`, adds `delta` to `cachedEstimatedBytes`, evaluates `fits(measure(...))`, and invokes `markFailed(error)` on failure.
  - `failRuntimeObject` (L3541) currently invokes `state.updateRuntimeObject(...)` (a nested `storage.write`) inside an already-open `storage.write` + `BEGIN IMMEDIATE`, and `insertWorkspaceWait` (L3391) omits `storage.write`.
  - **Rule**: **Preserve BOTH behaviors verbatim during Phase 4 extraction** (`failRuntimeObject` continues invoking `updateRuntimeObject` through `storage.write`; `insertWorkspaceWait` stays unchanged). Record any future deduplication in Section 10 requiring dedicated storage-pressure characterization.
- **Critical atomic boundaries** that MUST stay single-transaction: `putReceiptWithRuntimeEvent`, `putReceipt`, `ackRuntimeEvents`, `pruneAcknowledgedRuntimeEvents`, `tryReserveRuntimeFrame` (TEMP tables + `observeCapacity()` only — never `notifyCapacity()`), `registerSessionProcess`, `retireReceipt`, `failRuntimeObject`, and `reserveRuntimeObject`/`sealCapturedRuntimeObject`/`sealRuntimeObject`.
- **Schema/boot invariants**: `assertSupportedHostStore` MUST run BEFORE `PRAGMA journal_mode = WAL` or any DDL so divergent isolation-pilot stores are rejected untouched; v25->v27 vs v26->v27 table rebuild (3-valued-logic CHECK bug); v27/v28->v29 dual-lineage convergence; boot `DELETE` of legacy `runtime_event_frames`/`runtime_frame_file_credits` and boot `seedMissingSessionProcesses`.
- **Dead-code candidates to audit**: 5 unused outbox limit aliases (`SOFT_RUNTIME_EVENT_OUTBOX_BYTES`, `MAX_RUNTIME_EVENT_OUTBOX_BYTES`, `RUNTIME_EVENT_ACK_PRUNE_GRACE_MS`, `HARD_RUNTIME_EVENT_OUTBOX_BYTES`, `TERMINAL_RUNTIME_EVENT_RESERVE_BYTES`) and `HostState.getCompanyBinding` (0 callers anywhere).

#### Before & After Responsibility Map (AST-Verified 0 Cycles)

```mermaid
flowchart TD
    Entry["supervisor/src/host-state.ts (openHostState boot assembler + public barrel, ~200 LOC)"]
    Types["host-state/types.ts (HostState, row types, errors, constants, dir/key utils)"]
    Schema["host-state/schema.ts (DDL fragments, assertSupportedHostStore, v0..v31 migrations)"]
    Ctx["host-state/context.ts (HostStateContext, withImmediateTransaction, storage/capacity listeners)"]
    Bind["host-state/bindings.ts (project & company bindings)"]
    Fence["host-state/fences-and-processes.ts (run fences & session_process_obligations)"]
    WS["host-state/workspaces.ts (workspaces, execution_state, quiescence, Git claims, waits — 4 distinct workload predicates)"]
    Outbox["host-state/outbox.ts (appendRuntimeEventInTransaction, replay, span, ACK, health, audit, frames)"]
    Files["host-state/runtime-files-and-objects.ts (runtime_files budget/spools & runtime_objects, preserving failRuntimeObject storage.write)"]
    Rec["host-state/receipts.ts (command_receipts, wallets, putReceiptWithRuntimeEvent, retire, restart recovery)"]
    Prune["host-state/pruner.ts (startBoundedPruner, startRuntimeEventPruner)"]

    Entry --> Types & Schema & Ctx & Bind & Fence & WS & Outbox & Files & Rec & Prune
    Rec --> Outbox & Fence & Ctx & Types
    Files --> Outbox & Ctx & Types
    Outbox & Bind & Fence & WS --> Ctx & Types
    Prune --> Types
    Schema --> Types
    Ctx --> Types
```

#### Proposed Module & Directory Structure (`supervisor/src/host-state/`)
*(No `host-state/index.ts`; `supervisor/src/host-state.ts` remains the public entry point.)*
- `supervisor/src/host-state/types.ts` (~480 LOC): all public interfaces/types, `HostKeyConflictError`, `HostStateUnwritableError`, `HostRuntimeEventError` re-export, constants (`HOST_STATE_SCHEMA_VERSION = 31`, `RUNTIME_EVENT_HEALTH_SNAPSHOT_SQL`, etc.), `keyPrefix`, `defaultHostStateDir`, `hostStateDirFromEnv`, `mintHostKey`, `isUnconfirmedWorkspaceReceipt`.
- `supervisor/src/host-state/context.ts` (~280 LOC): `HostStateContext` carrying the ONE shared `reuseSqliteStatements(db)` handle & `SqliteStorage` instance, `withImmediateTransaction(db, fn)`, `withRuntimeFileWrite(ctx, fn)`, physical headroom & capacity/event listener registry, `observeCapacity`, `notifyCapacity`, `notifyRuntimeEventListeners`, `sumBudgetPartitions`, `estimateRuntimeEventBytes`.
- `supervisor/src/host-state/schema.ts` (~760 LOC): all DDL fragments, `SCHEMA`, `assertSupportedHostStore`, `seedMissingSessionProcesses`, `MIGRATE_V0_TO_V1`..`MIGRATE_V22_TO_V23`, `migrateV13ToV14`, `migrateV15ToV16`, and `applySchema` (v0..v31 verbatim).
- `supervisor/src/host-state/bindings.ts` (~200 LOC): `applyHostProjectBinding`, `applyHostCompanyBinding`, `createBindingsStore`.
- `supervisor/src/host-state/fences-and-processes.ts` (~240 LOC): `createFencesAndProcessesStore` (`getFence`, `setFence`, `registerSessionProcess`, `outstandingWorkspaceWorkloads` [predicate #1 preserved verbatim], `pendingSessionProcesses`, `sessionProcessesForRun`, `releaseSessionProcess`, `releaseSessionProcessesFromPriorBoot`).
- `supervisor/src/host-state/workspaces.ts` (~480 LOC): `unretiredPhysicalWorkloadPredicate(alias)` (3-line shared SQL fragment ONLY) + `createWorkspacesStore` preserving all 3 distinct physical-workspace workload queries (`checkOperationalWorkspaceQuiescence` [predicate #2 with `accepted` pre-key check], `recordWorkspaceWorkloadProcess` [predicate #3 excluding self], `claimWorkspaceGitOperation` [predicate #4]), `toWorkspaceRow`, path/execution-state/git-claim/wait (preserving `insertWorkspaceWait` verbatim)/insert/release methods.
- `supervisor/src/host-state/outbox.ts` (~850 LOC): `parseHostEventSequence`, `hostEventSequenceSortKey`, `validateRuntimeEventLimit`, `runtimeEventPage`, `toHostRuntimeEventRow`, `getRuntimeEventStream`, `ensureRuntimeEventStream`, `runtimeEventOutboxStats`, `runtimeEventHealthSnapshot`, `runtimeEventPressureEpisode`, `appendRuntimeEventInTransaction`, `auditRuntimeEventState`, and `createOutboxStore`.
- `supervisor/src/host-state/runtime-files-and-objects.ts` (~320 LOC): `createRuntimeFilesAndObjectsStore` (file budget/spools + runtime objects; imports `appendRuntimeEventInTransaction` from `./outbox`; preserves `failRuntimeObject`'s exact call to `updateRuntimeObject` through `storage.write`!).
- `supervisor/src/host-state/receipts.ts` (~680 LOC): `RECEIPT_COLUMNS`, `RETIRED_RECEIPT_BODY`, `toCommandReceiptRow`, `writeReceiptRow`, `admitRuntimeReceipt`, `logAdmissionRefusal`, `createReceiptsStore` (imports `appendRuntimeEventInTransaction` from `./outbox` and `pendingSessionProcesses` from `./fences-and-processes`; keeps `putReceiptWithRuntimeEvent` single-transaction atomic).
- `supervisor/src/host-state/pruner.ts` (~260 LOC): `startBoundedPruner`, `startRuntimeEventPruner`.
- `supervisor/src/host-state.ts` (~200 LOC): `openHostState` boot sequence (exact order: dir/open -> `user_version <= 31` + `assertSupportedHostStore` BEFORE WAL -> PRAGMAs -> `applySchema` -> `storeId` + `seedMissingSessionProcesses` -> TEMP tables -> `reuseSqliteStatements` -> `hostKey` -> 3 startup audits -> `createSqliteStorage` -> `HostStateContext` -> legacy frame table purge -> `observeCapacity()` -> assemble `HostState` with `projectReceiptStore` & `createOperationalIntegrityStore` -> `inventoryRuntimeFiles`) + public re-exports.

#### Characterization Gate (Before Extraction)
- Verify pre-extraction GREEN baseline of `host-state-stage-d.integration.test.ts` (pre-WAL divergent-store refusal, v25/v26->v27 rebuild), `operational-integrity-upgrade.integration.test.ts` (quiescence with accepted workload prior to physical process key), `runtime-storage.integration.test.ts` (headroom & `failRuntimeObject` storage failure), `runtime-event-outbox.integration.test.ts` (`EXPLAIN QUERY PLAN` + atomicity), and `outbox-pressure-semantics.integration.test.ts`. Add a focused unit/integration characterization test ONLY if `checkOperationalWorkspaceQuiescence` blocking on an `accepted` workload without `workspaceProcess.physicalKey` lacks a direct witness.

#### Explicit Extraction Tasks
- [x] **Task 4.1**: Run pre-extraction characterization check on the 5 suites above; extract `supervisor/src/host-state/types.ts`, `schema.ts`, and `context.ts` (including `withImmediateTransaction` and `sumBudgetPartitions`). Audit the 5 unused outbox limit constants and `HostState.getCompanyBinding`; retain unless proven zero external/doc contract references.
  - *Logging*: preserve `runtime-file-pressure-changed`, `outbox-pressure-changed`, and `execution-host-identity` structured log fields exactly.
- [x] **Task 4.2**: Extract `bindings.ts`, `fences-and-processes.ts`, `workspaces.ts` (keeping all 4 active-workload predicates semantically distinct, sharing only `unretiredPhysicalWorkloadPredicate(alias)`), `outbox.ts`, and `runtime-files-and-objects.ts` (preserving exact `updateRuntimeObject` / `storage.write` call inside `failRuntimeObject` and exact `insertWorkspaceWait` behavior).
  - *Logging*: preserve all admission refusal, operational quiescence, and `runtime-object-read-failed` diagnostic logs.
- [x] **Task 4.3**: Extract `receipts.ts` (keeping `putReceiptWithRuntimeEvent` and `ackRuntimeEvents` single-transaction atomic) and `pruner.ts`; turn `supervisor/src/host-state.ts` into the boot assembler & public re-export barrel (~200 LOC). Run AST cycle gate on `supervisor/src/host-state` and verify `main.ts` shutdown ordering (`stopRuntimeEventPruner` -> `app.close` + session drain -> `hostState.close`).
  - *Logging*: preserve `logAdmissionRefusal`, pruner pass summaries, and startup audit failure messages verbatim.

#### Regression Witnesses & Exact Validation Commands
```bash
node <evidence>/r2-ast-check.mjs --compare <evidence>/baseline-ast.json --check-dirs supervisor/src/host-state
pnpm --filter @maister/supervisor typecheck
pnpm --filter @maister/supervisor exec eslint .
pnpm --filter @maister/supervisor test:unit
pnpm --filter @maister/supervisor test:integration
pnpm --filter @maister/supervisor test:integration:ab
```
Key direct witnesses: `host-identity.integration.test.ts`, `host-state-v23.integration.test.ts`, `host-state-stage-d.integration.test.ts`, `workspace-file-ref.integration.test.ts`, `operational-integrity-upgrade.integration.test.ts`, `non-run-receipts.integration.test.ts`, `command-receipts.integration.test.ts`, `runtime-event-outbox.integration.test.ts`, `runtime-storage.integration.test.ts`, `runtime-objects.integration.test.ts`, `workspace-preparation.integration.test.ts`, `outbox-pressure-semantics.integration.test.ts`, `outbox-admission-kinds.integration.test.ts`, `bounded-pruner.test.ts`, `runtime-file-{budget,inventory}.integration.test.ts`, `execution-fence.integration.test.ts`, `session-process-ownership.integration.test.ts`, `main-wiring.test.ts`.

#### Measurable Acceptance Criteria, Risk & Rollback
- **Acceptance**: `supervisor/src/host-state.ts` <= 220 LOC; `openHostState` reduced from 2,500 LOC to ~120 LOC boot assembler; SQLite schema version stays at 31 with zero schema/DDL diff; all 4 active-workload predicates and `failRuntimeObject` nested `storage.write` preserved verbatim; 0 cycles verified by AST gate; all v0..v31 upgrades, `EXPLAIN QUERY PLAN`, pressure semantics, and full Supervisor integration & A/B lanes pass GREEN -> GREEN.
- **Risks**: Accidentally firing `notifyCapacity()` inside `tryReserveRuntimeFrame` instead of `observeCapacity()`; splitting `putReceiptWithRuntimeEvent` or `ackRuntimeEvents` across two transactions; merging active-workload predicates. All explicitly prevented by design and tested directly.
- **Dependencies**: Phase 1 baseline (independent of Phase 3; recommended after Commit 2).
- **Rollback**: Commit 3 is independently revertible; SQLite on-disk format unchanged.
- **Commit Checkpoint**: **Commit 3** (after Tasks 4.1–4.3 pass all Supervisor checks).

---

### Phase 5 — Agent Dependency Architecture & Cycle Elimination

#### Objective
Eliminate `web/lib/agents/launch.ts` from the 254-node static runtime SCC (breaking both Cycle A and Cycle B cleanly through correct leaf ownership), remove all 6 static type-only cycles into `launch.ts` (including `web/lib/db/schema.ts -> retry-types.ts -> launch.ts`) **without** creating a `launch-types.ts <-> retry-types.ts` cycle, and convert 9+ dynamic-import cycle workarounds across `tasks/`, `consensus/`, `execution-host/`, `scratch-runs/`, `flows/`, and `agents/` into clean static imports.

#### Current Implementation Findings
- `web/lib/agents/launch.ts` is the #1 hub (degree 64) of a 254-node static runtime SCC solely because of **3 incoming static value edges**:
  1. `web/lib/flows/graph/consensus/admission.ts:27` -> `resolveAgentLaunchRuntime` (**Cycle A**)
  2. `web/lib/flows/graph/consensus/roles.ts:32` -> `resolveAgentLaunchRuntime` (**Cycle A**)
  3. `web/lib/tasks/launch-dispatch-claim.ts:47` -> `agentWorktreeBranchName` (**Cycle B**, also closing `scheduler.ts -> launch-dispatch-claim.ts -> launch.ts`)
- **Hidden Cycle A trap**: `loadAgentContext` (`launch.ts:840`) imports `effectiveTaskQualificationPolicy` from `web/lib/tasks/qualification.ts:61`, which transitively reaches `consensus/admission.ts`. Extracting `loadAgentContext` into `agents/launch-runtime.ts` without moving `effectiveTaskQualificationPolicy` to `agents/qualification-policy.ts` would immediately re-close Cycle A.
- **Hidden Type-Cycle trap (`launch-types.ts <-> retry-types.ts`)**: `retry-types.ts:5` imports `AgentTriggerSource` from `launch.ts`, while `LaunchAgentRunInput` (in `launch-types.ts`) imports `AgentRetryClaim`/`AgentRetryIntent` from `retry-types.ts`. Extracting `AgentTriggerSource` into its own zero-dependency leaf **`web/lib/agents/trigger-source.ts`** breaks this cycle completely AND cuts `web/lib/db/schema.ts -> agents/retry-types.ts -> agents/launch.ts`.
- **Honest scope of remaining static SCC**: Removing the 3 incoming static value edges removes `web/lib/agents/launch.ts` from **all** static runtime SCCs (`0` static SCCs touch any R2 primary file); a 220-file underlying static SCC remains across `brain/`, `tasks/`, `scheduler.ts`, `runs/state-transitions.ts`, and `execution-host/` and is explicitly tracked in Section 10 (R3 dependency architecture scope).
- **9 dynamic-import sites hiding cycles** ready for clean static imports:
  1. `tasks/launch-agent-execution.ts:483` (`resolveAgentLaunchRuntime`) -> `@/lib/agents/launch-runtime`
  2. `tasks/launch-agent-resolution.ts:684,718,916` (`resolveAgentLaunchRuntime`, `resolveAgentContextExecutionPolicy`, `resolveWorkspaceRefCommittish`) -> `@/lib/agents/launch-runtime` + `@/lib/agents/workspace-ref`
  3. `tasks/launch-options.ts:150` (`loadAgentContext`) -> `@/lib/agents/launch-runtime`
  4. `agents/flow-launch-authority.ts:280,299` (`loadAgentContext`) -> `./launch-runtime`
  5. `execution-host/adoption.ts:407` (`agentWorkdirPath`, `agentReadOnlyWorkdirPath`, `sharedAgentWorktreePath`) -> `@/lib/agents/workspace-paths`
  6. `scratch-runs/knowledge-credential.ts:120` (`agentFacadeMcpServerForRun`) -> `@/lib/agents/facade-mcp`
  7. `flows/graph/consensus/agent-slots.ts:63` (`resolveAgentLaunchRuntime`) -> `@/lib/agents/launch-runtime`
  8. `reconcile.ts:1859` (`sharedAgentWorktreePath`) -> `@/lib/agents/workspace-paths`
  9. `flows/runner-agent.ts:2267` (`agentFacadeMcpServerForRun`) -> `@/lib/agents/facade-mcp`

#### Dependency Graph Before & After Phase 5 (AST-Verified 0 Cycles)

```mermaid
flowchart LR
    subgraph Before["Before Phase 5 (254-node static SCC + type & dynamic cycles)"]
        L1["agents/launch.ts (hub, 8621 LOC)"]
        RT1["agents/retry-types.ts"]
        SC0["db/schema.ts"]
        CA1["consensus/admission.ts + roles.ts"]
        TQ1["tasks/qualification.ts"]
        LE1["tasks/launch-agent-execution.ts"]
        LD1["tasks/launch-dispatch-claim.ts"]
        SC0 -.type.-> RT1 -.type.-> L1
        L1 -->|assertConsensusDraftAdmission| CA1
        CA1 -->|resolveAgentLaunchRuntime| L1
        L1 -->|effectiveTaskQualificationPolicy| TQ1 -->|via triage| CA1
        L1 -->|assertAcceptedTaskAgentLaunchExecution| LE1 --> LD1 -->|agentWorktreeBranchName| L1
        LE1 -.dyn.-> L1
    end

    subgraph After["After Phase 5 (launch.ts in 0 static SCCs; 0 type cycles)"]
        TS["agents/trigger-source.ts (AgentTriggerSource leaf)"]
        RT2["agents/retry-types.ts"]
        WP["agents/workspace-paths.ts (+agentWorktreeBranchName, +sharedAgentWorktreeBranchName)"]
        QP["agents/qualification-policy.ts (+effectiveTaskQualificationPolicy)"]
        LT["agents/launch-types.ts (LaunchAgentRunInput, AgentLaunchError, predicates)"]
        LR["agents/launch-runtime.ts (loadAgentContext, resolveRunnerForAgent, resolveAgentLaunchRuntime)"]
        FM["agents/facade-mcp.ts (agentFacadeMcpServer, agentFacadeMcpServerForRun)"]
        WR["agents/workspace-ref.ts (resolveWorkspaceRefCommittish)"]
        CA2["consensus/admission.ts + roles.ts + agent-slots.ts"]
        LE2["tasks/launch-agent-execution.ts + resolution.ts"]
        LD2["tasks/launch-dispatch-claim.ts"]
        L2["agents/launch.ts (re-exports leaves)"]

        RT2 -.type.-> TS
        LT -.type.-> TS & RT2
        L2 --> CA2 & LE2 & LR & WP & LT & FM & WR
        CA2 -->|static| LR
        LE2 -->|static| LR & WR & LT
        LE2 --> LD2 -->|static| WP
        LR --> QP & LT
    end
```

#### Proposed Leaf Modules (Phase 5)
1. **`web/lib/agents/trigger-source.ts`** (new zero-dependency leaf): `AgentTriggerSource` (re-exported by `launch-types.ts` and `launch.ts`).
2. **`web/lib/agents/workspace-paths.ts`** (extend existing leaf): add `branchSafeSegment` (private), `agentWorktreeBranchName`, `sharedAgentWorktreeBranchName`.
3. **`web/lib/agents/qualification-policy.ts`** (extend existing leaf): host `effectiveTaskQualificationPolicy` (re-export from `web/lib/tasks/qualification.ts` for backwards compatibility).
4. **`web/lib/agents/launch-types.ts`** (new pure leaf): re-exports `AgentTriggerSource` from `./trigger-source`; defines `LaunchAgentRunInput`, `AllocatedAgentRunResult`, `LaunchAgentRunResult`, `AgentLaunchErrorKind`, `AgentLaunchError`, `isAgentLaunchError`, `hidesAgentExistenceForLaunch`, `publicAgentLaunchMessage`, `LoadedAgentContext`, `AgentLaunchRuntime`, `AgentExecution`, `SendAgentMessageResult`, `ReworkChildRunResult`, `AgentSessionConsumerState`, `AgentSessionStartOptions`, `AgentSessionObservation`.
5. **`web/lib/agents/launch-runtime.ts`** (new acyclic leaf): `loadAgentContext`, `resolveRunnerForAgent`, `resolveAgentContextExecutionPolicy`, `resolveAgentLaunchRuntime` (typed with `ExecutionDb`, zero `any`).
6. **`web/lib/agents/facade-mcp.ts`** (new acyclic leaf): `agentFacadeMcpServer`, `agentFacadeDescriptor` (internal), `agentFacadeMcpServerForRun`.
7. **`web/lib/agents/workspace-ref.ts`** (new focused module): `resolveWorkspaceRefCommittish`.
8. **`web/lib/agents/launch.ts`**: retains full compatibility re-exports of every moved symbol so external consumers and existing `vi.mock("@/lib/agents/launch")` suites stay intact.

#### Public APIs & Behavioral Invariants to Preserve
- Preserve `AgentLaunchError` prototype chain (`instanceof AgentLaunchError && isMaisterError(err)`), `isAgentLaunchError`, `hidesAgentExistenceForLaunch`, `publicAgentLaunchMessage`.
- Preserve all 47 exports from `@/lib/agents/launch` via direct re-exports.
- **Required test update**: `web/lib/flows/graph/consensus/__tests__/roles.test.ts:10` changes `vi.mock("@/lib/agents/launch", ...)` to `vi.mock("@/lib/agents/launch-runtime", ...)` because `consensus/roles.ts` now imports `resolveAgentLaunchRuntime` directly from `@/lib/agents/launch-runtime`.
- Zero `runtime-data-boundary-inventory.ts` changes needed in Phase 5 (none of the 5 FS callsites or 6 FS wrappers in `launch.ts` move in Phase 5).

#### Explicit Extraction Tasks
- [x] **Task 5.1**: Move `agentWorktreeBranchName` (+ `branchSafeSegment`, `sharedAgentWorktreeBranchName`) into `web/lib/agents/workspace-paths.ts` and update `tasks/launch-dispatch-claim.ts:47`, `tasks/launch-agent-resolution.ts:624`, `execution-host/adoption.ts:407`, and `reconcile.ts:1859` to import statically from `@/lib/agents/workspace-paths`. Re-export from `launch.ts`.
  - *Logging*: pure path/branch helpers; preserve existing caller error logs verbatim.
- [x] **Task 5.2**: Create zero-dependency leaf `web/lib/agents/trigger-source.ts` (`AgentTriggerSource`), move `effectiveTaskQualificationPolicy` into `web/lib/agents/qualification-policy.ts` (re-export from `web/lib/tasks/qualification.ts`), and extract `web/lib/agents/launch-types.ts`. Update `retry-types.ts:5` and `retry-preparation.ts:14` to import `AgentTriggerSource` from `./trigger-source`, and update all remaining type-only back-edge importers (`carrier-launch-authority.ts`, `task-trigger-reservation.ts`, `tasks/launch-agent-execution.ts`, `tasks/launch-agent-resolution.ts`, `tasks/launch-server-source.ts`) to import from `@/lib/agents/launch-types` (confirming 0 cycle between `launch-types.ts` and `retry-types.ts`, and 0 type edge from `db/schema.ts` to `launch.ts`).
  - *Logging*: preserve `AgentLaunchError` structured `details` and `publicAgentLaunchMessage` redaction semantics.
- [x] **Task 5.3**: Extract `web/lib/agents/launch-runtime.ts` (`loadAgentContext`, `resolveRunnerForAgent`, `resolveAgentContextExecutionPolicy`, `resolveAgentLaunchRuntime`) using typed `ExecutionDb`. Switch `consensus/admission.ts:27`, `consensus/roles.ts:32`, `consensus/agent-slots.ts:63`, `tasks/launch-agent-execution.ts:483`, `tasks/launch-agent-resolution.ts:684`, `tasks/launch-options.ts:150`, `agents/flow-launch-authority.ts:280,299`, `external-catalog.ts`, `external-event-sources.ts`, and `retry-preparation.ts` to static imports from `@/lib/agents/launch-runtime`. Update `web/lib/flows/graph/consensus/__tests__/roles.test.ts:10` mock path.
  - *Logging*: preserve existing structured context-loading refusal reasons and debug/warn logs.
- [x] **Task 5.4**: Extract `web/lib/agents/facade-mcp.ts` (`agentFacadeMcpServer`, `agentFacadeMcpServerForRun`) and `web/lib/agents/workspace-ref.ts` (`resolveWorkspaceRefCommittish`). Switch `scratch-runs/knowledge-credential.ts:120`, `flows/runner-agent.ts:2267`, `flows/graph/runner-graph.ts`, `product-workspace/scratch-publication-capability.ts`, `scratch-runs/question-facade.ts`, and `tasks/launch-agent-resolution.ts:718,916` to static imports. Keep the default local Git reader in `workspace-ref-local.ts` for the public launch API. Task resolution supplies its scoped resolver to the leaf. Verify zero static runtime cycles through `launch.ts` and zero cycles through the seven leaves in the runtime graph (including dynamic imports) and the separate type-only graph. Report the combined graph independently in §9.
  - *Logging*: preserve facade MCP token-scope diagnostic logs and workspace-ref resolution error details.

#### Regression Witnesses & Exact Validation Commands
```bash
node <evidence>/r2-ast-check.mjs --compare <evidence>/baseline-ast.json --check-dirs web/lib/agents/trigger-source.ts,web/lib/agents/workspace-paths.ts,web/lib/agents/qualification-policy.ts,web/lib/agents/launch-types.ts,web/lib/agents/launch-runtime.ts,web/lib/agents/facade-mcp.ts,web/lib/agents/workspace-ref.ts
pnpm --filter maister-web typecheck
pnpm --filter maister-web exec eslint lib/agents/launch.ts lib/agents/trigger-source.ts lib/agents/workspace-paths.ts lib/agents/qualification-policy.ts lib/agents/launch-types.ts lib/agents/launch-runtime.ts lib/agents/facade-mcp.ts lib/agents/workspace-ref.ts lib/agents/retry-types.ts
pnpm --filter maister-web test:unit \
  lib/agents/__tests__/launch.test.ts \
  lib/flows/graph/consensus/__tests__/roles.test.ts \
  lib/execution-host/__tests__/runtime-data-boundary-inventory.test.ts
pnpm --filter maister-web test:integration \
  lib/flows/graph/__tests__/consensus-prompt-owners.integration.test.ts \
  lib/tasks/__tests__/launch-agent-admission.integration.test.ts \
  lib/tasks/__tests__/launch-selection.integration.test.ts \
  lib/execution-host/__tests__/adoption.integration.test.ts \
  lib/agents/__tests__/launch-worktree-modes.integration.test.ts \
  lib/agents/__tests__/retry.integration.test.ts
```

#### Measurable Acceptance Criteria, Risk & Rollback
- **Acceptance**: AST Tarjan SCC check confirms `web/lib/agents/launch.ts` is in **0 static runtime SCCs** (reducing the giant SCC from 254 -> 220 nodes); Cycle A, Cycle B, and `launch-types <-> retry-types` eliminated with 0 new cycles; 9 dynamic imports converted to clean static imports; `web/lib/db/schema.ts` has 0 type edge into `launch.ts`; all unit & integration tests pass GREEN -> GREEN.
- **Risks**: Missing a `vi.mock("@/lib/agents/launch")` that mocks `resolveAgentLaunchRuntime`/`loadAgentContext` (audited all 8 sites; only `consensus/__tests__/roles.test.ts:10` mocks `resolveAgentLaunchRuntime`).
- **Dependencies**: Phase 1 baseline (follows Phase 2 pilot conventions).
- **Rollback**: Commit 4 is the base of the Agent chain (must revert Commits 5–7 first if already applied).
- **Commit Checkpoint**: **Commit 4** (after Tasks 5.1–5.4 pass AST SCC verification + Phase 5 test suite).

---

### Phase 6 — Agent Launch & Execution Lifecycle (`web/lib/agents/launch.ts`)

#### Objective
Decompose the remaining ~7,600 lines of `web/lib/agents/launch.ts` — specifically `launchAgentRunWithAdmission` (2,077 LOC, CC 435, containing `allocateAndPersist` 1,155 LOC) and `driveAgentSession` (2,054 LOC, CC 405, containing `prepareAndDispatch` 1,344 LOC) — across **3 focused, AST-verified acyclic checkpoints (6A, 6B, 6C -> Commits 5, 6, 7)**, eliminating all 19 `any` and 7 `as unknown as` casts while strictly preserving exact transaction allocation order, complete lock-acquisition order, branded admission evidence, and all static guards (`runtime-data-boundary-inventory`, `admission-incarnation-sites`, `diagnostics-freshness`).

#### Current Implementation Findings
- After Phase 5 extracts the 7 acyclic leaves, `web/lib/agents/launch.ts` still bundles 9 distinct concerns: execution binding (`bindAgentExecution`), persistent parking (`parkPersistentAgent`), prompt/memory/ambient assembly, profile MCP & package-skill roots, stream consumer & observer supervision, interactive messaging/steering/rework, agent-driven Flow diversion, session driving/preparation (`startAgentSession`/`driveAgentSession`/`prepareAndDispatch`), and admission + persistence (`launchAgentRunWithAdmission`/`allocateAndPersist`).
- **Four cycle traps resolved explicitly in the target DAG**:
  1. `bindAgentExecution` (`launch.ts:5301`) is called by BOTH `session-driver` and `session-consumer` (`reobserveAgentSession`, L8233) -> extracted into lower-layer leaf **`web/lib/agents/execution-binding.ts`**.
  2. `parkPersistentAgent` (`launch.ts:4749`) is called by `consumeAgentSession` (L8393), while `sendAgentMessage`/`reworkChildRun` call `startAgentSession` (`session-driver`) -> separated into its own leaf **`web/lib/agents/persistent-park.ts`** (keeping `interactive-turns.ts` strictly above `session-driver.ts`).
  3. `finalizeAgentRun` (`launch.ts:4735`) is called by `session-driver.ts` -> import directly from canonical owner `./finalization` (never through `admission.ts` or `launch.ts`!).
  4. `startAgentSession` (`launch.ts:5802`) dynamically imports `assertExternalAgentDispatch` from `./external-launch`, which statically imports `launchAgentRun` (`admission.ts`) -> extract `assertExternalAgentDispatch` (with its local `fence` helper) into leaf **`web/lib/agents/external-dispatch-guard.ts`** (re-exported by `external-launch.ts`), cleanly breaking `admission -> session-driver -> external-launch -> admission`!
- **CRITICAL Behavioral Preservation — Exact Admission Allocation & Lock Order (`web/lib/agents/launch.ts:2600-3580`)**:
  - **Before `_db.transaction`**: ONLY local worktree allocation (`!hostPreparesWorkspace`: `addWorktree` or `allocateAgentRetryWorktree` + `ensureWorktreeProvenance` + orphan claim) runs before the transaction!
  - **Inside `_db.transaction` (`persistAdmittedAgentRunTx`) — exact acquisition & write order MUST be preserved verbatim**:
    1. `lockAgentEventClaim` (when `eventClaim || input.trigger.issuer`)
    2. `acceptedExecution.beginBinding(tx)` (when `acceptedExecution`)
    3. `takeSchedulerLock` + `assertChildPlacement` (if `inheritedPlacement`) OR `input.externalAdmission.bind` -> `takeSchedulerLock` + `assertInteractiveProjectPlacement` (if `interactivePlacement`) OR `takeSchedulerLock` (if `hostPreparesWorkspace && operational && !inheritedPlacement`)
    4. `assertTaskLaunchUserAuthority` (when `input.userId && !specialistAssignment && !acceptedExecution`)
    5. `retainDelegatedWorkInTransaction` (if `input.delegatedWork`)
    6. `assertAgentRetryClaim` (if `input.retryClaim`)
    7. `prepareProjectAssignmentAdmission` (if `specialistAssignment`)
    8. `tasks FOR UPDATE` + `verifyQualificationSourceInTx` + `loadTaskQualificationInput` + `concurrentQualificationReason` (if qualifier)
    9. `taskAdmission.apply(tx)` (if `taskAdmission`)
    10. `lockDelegationParent` + `admitDelegatedChild` (if `input.parentRunId`)
    11. `lockDraftSource` (if `draftSource && draftIdentity`)
    12. `liveAgentScheduleId` + `loadCronLaunchEvidence` + `captureProjectAgentProfile` + `lockProjectAutomationSource`
    13. `tx.insert(runs).onConflictDoNothing()` -> `linkInitialEventRun` -> `bindDelegatedWorkRunInTransaction` -> `tx.insert(runSessions)` -> `mintPlacement` -> `reserveRunHostCapacity`
    14. **Host workspace reservation happens HERE inside the transaction**: `workspaces FOR SHARE` (shared host-owned root) -> **`reserveHostWorkspace`** (+ `operationalWorkspaceResources` inserts for primary & context mounts) **OR** local `tx.insert(workspaces).onConflictDoNothing({ target: workspaces.worktreePath })`!
    15. `linkSpecialistAssignmentRunInTransaction` / `activateInitialSpecialistAssignmentRunInTransaction` + `assertNativeRunKnowledgeInputsInTransaction` -> `recordAgentRetrySuccessor` -> `cancelOpenAgentQuestionsForTaskInTransaction` -> `acceptedExecution.bindRun(tx)`.
  - **On `!inserted` or `catch`**: compensating `removeWorktree` runs ONLY when `worktreePath && allocatedWorktree && !input.retryClaim && !acceptedExecution`.
- **Static Guardrails referencing `lib/agents/launch.ts` (ALL 3 MUST BE CO-UPDATED!)**:
  1. `runtime-data-boundary-inventory.ts` (5 callsites + 6 wrappers).
  2. `web/lib/execution-host/__tests__/admission-incarnation-sites.test.ts:22` (`ADMISSIBLE_PROMPT_INCARNATION_STATES` at L6228 in `driveAgentSession` and L8220 in `reobserveAgentSession` -> add `lib/agents/session-consumer.ts` in Commit 5, replace `lib/agents/launch.ts` with `lib/agents/session-driver.ts` in Commit 6!).
  3. `web/lib/execution-host/__tests__/diagnostics-freshness.test.ts:37` (`"lib/agents/launch.ts": "fresh"` for L2310 & L2328 -> update to `"lib/agents/admission.ts": "fresh"` in Commit 7!).
- **Type escapes**: `schemaModule as unknown as Record<string, any>` (L550) and `type Db = any` (L552) cause all 19 `any` annotations and all 7 `as unknown as ExecutionDb` casts.

#### Before & After Responsibility Map (AST-Verified 0 Cycles)

```mermaid
flowchart TD
    Facade["web/lib/agents/launch.ts (~70 LOC barrel + overloads)"]
    P5["Phase 5 leaves: trigger-source, launch-types, launch-runtime, workspace-paths, workspace-ref, facade-mcp"]
    EB["agents/execution-binding.ts (bindAgentExecution, resolveAgentExecution)"]
    PP["agents/persistent-park.ts (parkPersistentAgent)"]
    EDG["agents/external-dispatch-guard.ts (assertExternalAgentDispatch)"]
    PB["agents/prompt-builder.ts (context blocks, memory launch, ambient assembly, buildAgentPrompt)"]
    PM["agents/profile-mcp.ts (resolveAgentProfileMcpServers, packageSkillMaterializationRoots)"]
    SC["agents/session-consumer.ts (consumeAgentSession, supervise/observe/reobserve, legacy permission replay)"]
    SD["agents/session-driver.ts (startAgentSession, driveAgentSession -> 5 sub-stages; imports ./finalization directly)"]
    IT["agents/interactive-turns.ts (sendAgentMessage, sendDelegatedAgentSteer, reworkChildRun)"]
    FA["agents/flow-agent-launch.ts (launchAgentDrivenFlowRun + shared flow-overlay helper)"]
    AD["agents/admission.ts (launchAgentRun overloads, launchAcceptedTaskAgentRun, launchConsensusDraftAgentRun -> preflight / local-worktree / atomic persist tx w/ reserveHostWorkspace / activate)"]

    Facade --> P5 & EB & PP & PB & PM & SC & SD & IT & FA & AD
    AD --> FA & SD & P5
    IT --> SD & P5
    SD --> PB & PM & SC & EB & EDG & P5
    SC --> EB & PP & P5
    PB & PM & FA & EB & PP & EDG --> P5
```

#### Proposed Module & Directory Structure (`web/lib/agents/` — 3 Checkpoints)

- **Subphase 6A (Commit 5 — Supporting Execution Subsystems & Shared Leaves):**
  1. `web/lib/agents/execution-binding.ts` (~80 LOC): `bindAgentExecution`, `resolveAgentExecution`.
  2. `web/lib/agents/persistent-park.ts` (~120 LOC): `parkPersistentAgent`.
  3. `web/lib/agents/prompt-builder.ts` (~750 LOC): `triggerContextBlock`, `domainEventKind`, `domainEventPayload`, `taskCommentTriggerContextBlock`, `taskContextBlock`, `configContextBlock`, `projectScopeBlock`, `memoryBlock`, `resolveAgentMemoryForLaunch`, `applyAgentMemoryForLaunch` *(inventory: `atomicWriteText`)*, `buildAgentPrompt`, `buildProjectAgentAmbientQuery`, `resolveStandaloneAgentAmbientBlock`, `consensusDraftPayload`, `consensusDraftPromptBlock`, `consensusAgentDraftPrompt`. Typed with narrow `AgentPromptRunInput` (`Pick<Run, ...>`) to eliminate 13 `Record<string, any>` params while keeping `launch.test.ts` partial mocks ergonomic.
  4. `web/lib/agents/profile-mcp.ts` (~150 LOC): `resolveAgentProfileMcpServers`, `packageSkillMaterializationRoots` *(inventory: `stat`)*.
  5. `web/lib/agents/session-consumer.ts` (~630 LOC): `newAgentSessionConsumerState`, `AGENT_CONSUMER_MAX_ATTEMPTS`, `superviseAgentSession`, `superviseRetainedAgentSession`, `observeAgentSession`, `observeOwnedAgentSession`, `reobserveAgentSession` *(contains `ADMISSIBLE_PROMPT_INCARNATION_STATES` -> add to `admission-incarnation-sites.test.ts`!)*, `consumeAgentSession`, `recordAgentPermissionRequest`, `findStoredAgentPermissionIntent`, `tryAutoDeliverAgentPermission`. Imports `bindAgentExecution` from `./execution-binding` and `parkPersistentAgent` from `./persistent-park` (0 cycles!).
  6. `web/lib/agents/interactive-turns.ts` (~340 LOC): `steerClientFor`, `deliverAgentSteer`, `agentMessageAnswer`, `sendAgentMessage`, `sendDelegatedAgentSteer`, `reworkChildRun` (consolidating duplicated shared-vs-own workspace promotion-fence tx into `claimAgentReworkInTx` while preserving identical lock order: `takeSchedulerLock` -> pool cap -> `workspaces FOR UPDATE` -> `claimReworkGeneration`).

- **Subphase 6B (Commit 6 — Flow Diversion, External Dispatch Guard & Session Driver):**
  7. `web/lib/agents/external-dispatch-guard.ts` (~90 LOC): `assertExternalAgentDispatch` (extracted from `external-launch.ts`, re-exported by `external-launch.ts`).
  8. `web/lib/agents/flow-agent-launch.ts` (~180 LOC): `launchAgentDrivenFlowRun` + shared `buildAgentFlowLaunchOverlay` helper reused by `flow-launch-authority.ts`.
  9. `web/lib/agents/session-driver.ts` (+ focused internal `session-workspace-prep.ts` if >700 LOC): `startAgentSession` *(wrapper)*, `driveAgentSession` *(contains `ADMISSIBLE_PROMPT_INCARNATION_STATES` -> replaces `launch.ts` in `admission-incarnation-sites.test.ts`!)*, `prepareAndDispatch` decomposed into 5 explicit phases: `(a) resolveTurnAndFence`, `(b) resolveDispatchDomainContext`, `(c) prepareLocalWorkspaceAndBaseline` *(inventory: `mkdir`, `lstat`)*, `(d) assemblePromptAndCapabilities`, `(e) bindCreateAndDispatchTurn` (incl. `dispatchStoredAgentTurn`, `prepareAgentSpecialistInputMedia`, `endQuarantinedAgentRun`, `startConsensusRunnerDraftSession`, `runnerDelegationSnapshot`). Imports `finalizeAgentRun` directly from `./finalization`, `bindAgentExecution` from `./execution-binding`, `assertExternalAgentDispatch` from `./external-dispatch-guard`, and canonical `ConsensusDraftPayload` from `flows/graph/consensus/drafts.ts`.

- **Subphase 6C (Commit 7 — Admission Core & `launch.ts` Facade Finalization):**
  10. `web/lib/agents/admission.ts` (+ focused internal `admission-persist.ts` if >800 LOC): `launchAgentRun` (preserving exact 2 TypeScript overloads!), `launchAcceptedTaskAgentRun` *(wrapper)*, `launchConsensusDraftAgentRun` *(wrapper)*, `launchAgentRunWithAdmission` decomposed cleanly into:
      - `(a) validateAdmissionProvenance`
      - `(b) preflightPlacementAndReadiness` *(contains `placementTransport.diagnostics({ refresh: true })` -> moves `diagnostics-freshness.test.ts:37` here!)*
      - `(c) allocateLocalWorktreeIfNeeded` (ONLY local `!hostPreparesWorkspace` worktree allocation & provenance check before tx)
      - `(d) persistAdmittedAgentRunTx` (single atomic DB transaction preserving the exact 15-step lock & write order above, INCLUDING `lockAgentEventClaim`, `acceptedExecution.beginBinding`, `tx.insert(runs)`, `mintPlacement`, `reserveRunHostCapacity`, **`reserveHostWorkspace`** inside tx, and `acceptedExecution.bindRun`)
      - `(e) activateOrWakeAdmittedRun` + compensating `removeWorktree` (`allocatedWorktree && !retryClaim && !acceptedExecution`) *(inventory: `mkdir`)*.
  11. `web/lib/agents/launch.ts` (~70 LOC barrel): typed re-exports preserving all 47 public exports, overloads, and `finalizeAgentRun` compatibility re-export from `./finalization` (zero `type Db = any`, zero `schemaModule as Record<string, any>`, zero `as unknown as ExecutionDb`). Migrate internal prod callers (`reconcile.ts`, `keepalive-sweeper.ts`, `evaluations/dispatcher/tick.ts`, `workbench-lifecycle/service.ts`) from `@/lib/agents/launch#finalizeAgentRun` to `@/lib/agents/finalization`.

#### Characterization Gate (Before Extraction)
- Verify GREEN baseline before Commit 5 on: `launch-worktree-modes.integration.test.ts`, `launch-chain-cap-side-effects.integration.test.ts`, `launch-agent-admission.integration.test.ts` (accepted execution binding + event claims + `reserveHostWorkspace` inside tx), `persistent-park.integration.test.ts`, `shared-tree-rework-fence.integration.test.ts`, `host-pressure-park.integration.test.ts`, `prompt-quarantine.integration.test.ts`, and `remote-operational.integration.test.ts` (operational workspace resources inside tx). Verify all 8 `vi.mock("@/lib/agents/launch")` suites pass before and after Commit 7.

#### Explicit Extraction Tasks
- [x] **Task 6.1 (6A)**: Extract `execution-binding.ts`, `persistent-park.ts`, `prompt-builder.ts` (narrow `AgentPromptRunInput`, eliminating 13 `Record<string, any>`), and `profile-mcp.ts` with strict `ExecutionDb`. Update `runtime-data-boundary-inventory.ts` for `applyAgentMemoryForLaunch` (`atomicWriteText`) and `packageSkillMaterializationRoots` (`stat`).
  - *Logging*: preserve ambient omission warnings (`assertAmbientDeliveryCanBeOmitted`), memory snapshot debug logs, and MCP overlay diagnostics; never log resolved secret values.
- [x] **Task 6.2 (6A)**: Extract `session-consumer.ts` (importing `bindAgentExecution` and `parkPersistentAgent` downward) and `interactive-turns.ts` (consolidating `reworkChildRun` shared/own promotion-fence tx). Update `admission-incarnation-sites.test.ts` to include `"lib/agents/session-consumer.ts"` and update `runtime-data-boundary-inventory.ts` wrapper rows for `sendAgentMessage`/`reworkChildRun`/`packageSkillMaterializationRoots`. Run AST cycle gate + Phase 6A verification (**Commit 5**).
  - *Logging*: preserve `superviseAgentSession` exponential backoff/attempt logs, `consumeAgentSession` permission/hook_trip/exit logs, and `reworkChildRun` conflict logs.
- [x] **Task 6.3 (6B)**: Extract `external-dispatch-guard.ts` (from `external-launch.ts`), `flow-agent-launch.ts` (deduplicating `buildAgentFlowLaunchOverlay` with `flow-launch-authority.ts`), and `session-driver.ts` (decomposing `driveAgentSession` & `prepareAndDispatch` into 5 explicit stages; importing `finalizeAgentRun` directly from `./finalization`; eliminating `any` & `as unknown as ExecutionDb` inside driver). Atomically update `admission-incarnation-sites.test.ts` (replace `"lib/agents/launch.ts"` with `"lib/agents/session-driver.ts"`) and `runtime-data-boundary-inventory.ts` (`prepareAndDispatch` `mkdir`/`lstat` + `startAgentSession` wrapper). Run AST cycle gate + Phase 6B verification (**Commit 6**).
  - *Logging*: preserve preparation lease, continuation settlement, integrity check, host-pressure park, and quarantine structured logs.
- [x] **Task 6.4 (6C)**: Extract `admission.ts` (decomposing `launchAgentRunWithAdmission` & `allocateAndPersist` while preserving local-worktree-before-tx, `reserveHostWorkspace`-inside-tx after `mintPlacement`/`reserveRunHostCapacity`, exact 15-step lock order, `launchAgentRun` overloads, and branded admission evidence guards) and reduce `web/lib/agents/launch.ts` to the ~70 LOC compatibility barrel (migrating internal prod `finalizeAgentRun` callers to `./finalization`). Atomically update `diagnostics-freshness.test.ts:37` (`"lib/agents/admission.ts": "fresh"`) and `runtime-data-boundary-inventory.ts` (`launchAgentRunWithAdmission` `mkdir` + admission wrappers). Run AST cycle gate + full Phase 6C verification (**Commit 7**).
  - *Logging*: preserve admission refusal, event-winner dedup, worktree rollback, `reserved pending host-owned operational workspace`, and undispatched failure settlement structured logs.

#### Regression Witnesses & Exact Validation Commands
```bash
node <evidence>/r2-ast-check.mjs --compare <evidence>/baseline-ast.json --check-dirs web/lib/agents/execution-binding.ts,web/lib/agents/persistent-park.ts,web/lib/agents/external-dispatch-guard.ts,web/lib/agents/prompt-builder.ts,web/lib/agents/profile-mcp.ts,web/lib/agents/session-consumer.ts,web/lib/agents/interactive-turns.ts,web/lib/agents/flow-agent-launch.ts,web/lib/agents/session-driver.ts,web/lib/agents/admission.ts
pnpm --filter maister-web typecheck
pnpm --filter maister-web exec eslint lib/agents
pnpm --filter maister-web test:unit \
  lib/agents/__tests__/launch.test.ts \
  lib/agents/__tests__/agent-session-supervisor.test.ts \
  lib/execution-host/__tests__/runtime-data-boundary-inventory.test.ts \
  lib/execution-host/__tests__/admission-incarnation-sites.test.ts \
  lib/execution-host/__tests__/diagnostics-freshness.test.ts \
  app/api/projects/\[slug\]/agents/\[agentId\]/launch/__tests__/route.test.ts
pnpm --filter maister-web test:integration \
  lib/agents/__tests__/launch-worktree-modes.integration.test.ts \
  lib/agents/__tests__/launch-config-snapshot.integration.test.ts \
  lib/agents/__tests__/launch-chain-cap-side-effects.integration.test.ts \
  lib/agents/__tests__/agent-flow-launch.integration.test.ts \
  lib/agents/__tests__/prompt-owners.integration.test.ts \
  lib/agents/__tests__/prompt-quarantine.integration.test.ts \
  lib/agents/__tests__/agent-steering.integration.test.ts \
  lib/agents/__tests__/persistent-park.integration.test.ts \
  lib/agents/__tests__/shared-tree-rework-fence.integration.test.ts \
  lib/agents/__tests__/host-pressure-park.integration.test.ts \
  lib/agents/__tests__/memory-launch.integration.test.ts \
  lib/agents/__tests__/remote-operational.integration.test.ts \
  lib/agents/__tests__/remote-intake.integration.test.ts \
  lib/agents/__tests__/remote-triager.integration.test.ts \
  lib/specialist-assignments/__tests__/remote-company.integration.test.ts \
  lib/flows/graph/__tests__/consensus-prompt-owners.integration.test.ts \
  lib/tasks/__tests__/launch-agent-admission.integration.test.ts \
  lib/services/__tests__/hitl-hook-trip.integration.test.ts \
  lib/services/__tests__/hitl-budget-breach.integration.test.ts
# At Commit 7 (end of Phase 6): run Web A/B lane as well
pnpm --filter maister-web test:integration:ab
```

#### Measurable Acceptance Criteria, Risk & Rollback
- **Acceptance**: `web/lib/agents/launch.ts` <= 80 LOC barrel; `launchAgentRunWithAdmission` (2,077L) and `driveAgentSession` (2,054L) decomposed into cohesive single-stage functions with 0 cycles verified by AST gate; `any` drops 19 -> 0 and `as unknown as` drops 7 -> 0; exact allocation & 15-step lock order preserved (`reserveHostWorkspace` strictly inside tx after `mintPlacement`/`reserveRunHostCapacity`); all 3 static guards (`runtime-data-boundary-inventory`, `admission-incarnation-sites`, `diagnostics-freshness`), all 8 `vi.mock("@/lib/agents/launch")` suites, 19 focused integration suites, and Web A/B lane pass GREEN -> GREEN.
- **Risks**: Breaking `startAgentSession` mock interception in downstream integration tests if callers bypass the facade unexpectedly (verified explicitly at Commit 7 including `hitl-hook-trip` and `hitl-budget-breach`).
- **Dependencies**: Phase 5 (Commit 4) complete.
- **Rollback**: Reverse order within Agent chain (`Commit 7 -> Commit 6 -> Commit 5`).
- **Commit Checkpoints**: **Commit 5** (6A: Tasks 6.1–6.2), **Commit 6** (6B: Task 6.3), **Commit 7** (6C: Task 6.4).

---

### Phase 7 — HITL Response Processing (`web/lib/services/hitl.ts`)

#### Objective
Decompose `web/lib/services/hitl.ts` (8,256 LOC, 87 `any`, 18 dynamic imports, 33 explicit transactions) across **two clean checkpoints separating mechanical extraction (7A -> Commit 8) from safe deduplication and type tightening (7B -> Commit 9)** into request-kind-specific domain handlers and shared primitives under `web/lib/services/hitl/`, preserving zero cycles (`budget-shared.ts` below `budget-restart.ts` and `budget-breach.ts`), every lock-order/CAS/idempotency/legacy-410/ADR-252 invariant, and full directory coverage in `confidence-advisory.test.ts`.

#### Current Implementation Findings
- `respondToHitl` (491 LOC) dispatches across 11 distinct HITL request kinds (`permission`, `scratchQuestionSource`, `agent_question` [flow-node / specialist-assignment / task-clarification], `infra_recovery`, `budget_breach` [incl. `restart`], `hook_trip`, `node_interrupt`, `decision_request`, `human` plan-review parent, and `form`/`human` review).
- `handlePermissionResponse` (1,398 LOC, CC 150, cognitive 311) embeds 518 LOC of nested idle-resume closures (`runIdleResume` 166L, `runAgentIdleResume` 167L, `runScratchIdleResume` 171L) alongside Phase 1 claim tx, Phase 2 live delivery, and the 258-line `HITL_TIMEOUT` (410) branch (including `session_checkpointed`, legacy reasonless 410, dead incarnation, noop-idempotent, and `permission_not_pending`).
- **Cycle resolved explicitly**: `handleBudgetRestartIntent` (L4792, L4857) calls `checkpointBudgetLiveSession` (L5513) and `terminalizeBudgetRun` (L5234), while `handleBudgetBreachResponse` calls `handleBudgetRestartIntent`. Placing `checkpointBudgetLiveSession`, `terminalizeBudgetRun`, `BudgetBreachSchema`, `parseBudgetBreachSchema`, `stagedBudgetDecision`, `setBudgetBreachStage`, `markBudgetParkedRun`, `preflightParkExportBranch`, `addBudgetSystemComment*`, and `performBudgetPark` in **`web/lib/services/hitl/budget-shared.ts`** makes `budget-breach -> budget-restart -> budget-shared` strictly acyclic (AST-verified 0 cycles across all 13 modules!).
- **All 87 `any` annotations** stem from L262 (`schemaModule as unknown as Record<string, any>`). Eliminating them in a dedicated second commit (**7B / Commit 9**) keeps mechanical extraction (**7A / Commit 8**) strictly behavior-preserving and trivial to audit.
- **Redundant dynamic imports (2)**: `handlePermissionResponse` L2495 dynamically imports `markCheckpointed` from `@/lib/runs/state-transitions` (already statically imported at L164); `handleNodeInterruptResponse` L6767 dynamically imports `stopWorkbenchRun` from `@/lib/workbench-lifecycle/service` (already statically imported at L216). Also L874 uses inline `import("@/lib/tokens/verify").PublicCredential` instead of top-level `import type`.
- **Duplication (consolidated in 7B / Commit 9)**:
  - 503 retryable delivery response builder repeated 6×.
  - Terminal `Failed` + close flow node questions + release assignment + emit `run.failed` webhook & domain event + close assignments duplicated across `handleInfraRecoveryResponse` (L5031–5085), `terminalizeBudgetRun` (L5234–5309), and `handleHookTripResponse` (L6290–6350) — keeping per-kind webhook/reason fields explicit!
  - Structured Ask allowed-keys validation repeated 4× inside `respondToHitl`.
- **Static Guard Traps (CRITICAL — Co-Updated in Commit 8)**:
  1. `runtime-data-boundary-inventory.ts` (L2976–2997): 4 `atomicWriteJson` callsites moved to `hitl/plan-review.ts` (3) and `hitl/form-human.ts` (1).
  2. **`runtime-data-boundary-inventory.test.ts` (L192 & L213)**: reads `lib/services/hitl.ts` off disk and injects `await atomicWriteJson(...)` -> retarget BOTH lines to `lib/services/hitl/form-human.ts`!
  3. **`web/lib/tasks/__tests__/confidence-advisory.test.ts`**: expand `ADMISSION_PATHS` (or add a directory walk) so the guard scans `lib/services/hitl.ts` **AND EVERY `.ts` file under `lib/services/hitl/`** (complete directory coverage, zero gaps!).

#### Before & After Dependency Diagram (AST-Verified 0 Cycles)

```mermaid
flowchart TD
    Facade["web/lib/services/hitl.ts (~220 LOC: respondToHitl + 13 public re-exports)"]
    T["hitl/types.ts"]
    SH["hitl/shared.ts"]
    RS["hitl/resume-slots.ts"]
    PIR["hitl/permission-idle-resume.ts"]
    PERM["hitl/permission.ts"]
    PR["hitl/plan-review.ts"]
    FH["hitl/form-human.ts (target of inventory mutation test)"]
    BS["hitl/budget-shared.ts (checkpointBudgetLiveSession, terminalizeBudgetRun, park/stage helpers)"]
    BR["hitl/budget-restart.ts (handleBudgetRestartIntent)"]
    BB["hitl/budget-breach.ts (handleBudgetBreachResponse)"]
    RH["hitl/recovery-and-hooks.ts (infra_recovery, hook_trip)"]
    NI["hitl/node-interrupt.ts (single interruptResumeBackoff singleton)"]
    AQ["hitl/agent-question.ts"]

    Facade --> PERM & PR & FH & BB & BR & RH & NI & AQ & RS & SH & T
    BB --> BR & BS & RS & SH & T
    BR --> BS & RS & SH & T
    PERM --> PIR & RS & SH & T
    PIR --> RS & SH & T
    PR & FH & BS & RH & NI & AQ --> RS & SH & T
    RS --> SH & T
    SH --> T
```

#### Proposed Module & Directory Structure (`web/lib/services/hitl/` — 13 Modules)
*(Do NOT touch the 8 existing sibling helpers `hitl-answer-receipt.ts`, `hitl-continuation.ts`, `hitl-delivery-recovery.ts`, `hitl-media-claim.ts`, `host-pressure-resume-backoff.ts`, `human-hitl-authority.ts`, `personal-hitl-review.ts`, `read-hitl-answer.ts`.)*
- `hitl/types.ts`: `HitlDb`, `HitlActor`, `RespondInput`, `HandlerArgs`, `ResponseAssignmentClaim`, `AgentResumeClaim`, `NodeInterruptResumeClaim`, `HostPausedInterruptSummary`, `PENDING_HITL_RUN_STATUS`, `TERMINAL_RUN_STATUS`, `AGENT_QUESTION_SOURCE_STATUSES`, `AGENT_QUESTION_SOURCE_STATUS_SET`, `BudgetBreachAction`, `BudgetBreachResponse`, `ReviewDecisionPayload`, `ReviewPreviewFingerprints`, `PermissionClaim`, `FormClaim`, `PlanReviewParentState`, `PlanReviewHandoff`, `AgentQuestionResponseOutcome`.
- `hitl/shared.ts`: `log = pino({ name: "hitl-service" })`, `lockHitlRow`, `stableJson`, `payloadsEqual`, `deliveryUnavailableReason`, `retryableDeliveryResponse`, `resolveAnswerAttribution`, `retainCompanyPermissionConsent`, `claimAssignmentForResponse`, `completeResponseAssignment`, `recordSuccessAuditInTransaction`, `assignmentResponsePayload`, `authorizeCompanyHitlResponder`, `closedUnansweredRefusal`, `closedAnswerRefusal`, `terminalizeHitlRunFailedInTx` (added in 7B).
- `hitl/resume-slots.ts`: `scheduleResume`, `claimGraphResumeSlot`, `claimAgentResumeSlot` (`SAVEPOINT agent_resume_claim` / `agent_idle_resume_claim`), `claimAndResumeAgentRun`, `scheduleBudgetBreachResume`.
- `hitl/permission-idle-resume.ts`: `runIdleResume`, `runAgentIdleResume` (preserving existing capacity semantics verbatim!), `runScratchIdleResume`, `runIdleResumeForKind`.
- `hitl/permission.ts`: `DEAD_INCARNATION_STATES`, `permissionIncarnationState`, `withDeliveryReplayed`, `markScratchPermissionDelivered`, `markSyncResolverPermissionDelivered`, `handlePermissionResponse` (Phase 1 claim -> Phase 2 live delivery -> explicit `handlePermissionTimeout410` preserving `session_checkpointed`, **legacy reasonless 410**, dead incarnation, noop-idempotent, and `permission_not_pending`).
- `hitl/plan-review.ts`: `lockPlanReviewParent`..`handlePlanReviewParentResponse` *(inventory: 3 `atomicWriteJson` callsites)*.
- `hitl/form-human.ts`: `REVIEW_REWORK_TRANSPORT_KEYS`, `requireReviewPreviewFingerprints`, `handleFormHumanResponse` (preserving exact EDGE-RWS-04 ordering: `already-delivered` & `sameAnswer` BEFORE `requireReviewPreviewFingerprints` BEFORE `assertPersonalReviewWorkspaceReady`, ADR-252 `session_policy_locked` & `confirmationFingerprint`, and Structured Ask media claims) *(inventory: 1 `atomicWriteJson` callsite; new target for `runtime-data-boundary-inventory.test.ts:192,213`)*.
- `hitl/budget-shared.ts`: `BudgetBreachSchema`, `loadBudgetBreachAvailabilityContext`, `parseBudgetBreachSchema`, `stagedBudgetDecision`, `setBudgetBreachStage`, `terminalizeBudgetRun`, `markBudgetParkedRun`, `preflightParkExportBranch`, `addBudgetSystemComment*`, `checkpointBudgetLiveSession`, `performBudgetPark`.
- `hitl/budget-restart.ts`: `assertBudgetRestartRunAvailable`, `preflightBudgetRestartLaunchability`, `handleBudgetRestartIntent`.
- `hitl/budget-breach.ts`: `handleBudgetBreachResponse`.
- `hitl/recovery-and-hooks.ts`: `handleInfraRecoveryResponse`, `handleHookTripResponse`.
- `hitl/node-interrupt.ts`: `HOST_PRESSURE_RESUME_BATCH`, single process-wide `interruptResumeBackoff = createResumeBackoff()`, `claimNodeInterruptResume` (NEVER stamps `resumeRequestedAt` on `NeedsInputIdle`), `lockNodeInterruptRun` (`FOR NO KEY UPDATE`), `applyNodeInterruptResume`, `noteInterruptResumeFailure`, `resumeHostPausedInterrupts`, `handleNodeInterruptResponse`.
- `hitl/agent-question.ts`: `handleAgentQuestionResponse`.
- `web/lib/services/hitl.ts` (~220 LOC): public facade re-exporting all 13 public symbols/types + `respondToHitl` dispatcher.

#### Transaction & Lock-Ordering Matrix (MUST Preserve Verbatim)

| Handler | Exact Lock Order | External Side Effects (Strictly Outside Tx) |
|---|---|---|
| `handlePermissionResponse` | `(lockScratchRunRows if projectScratch)` -> `runs FOR UPDATE` -> `hitl_requests FOR UPDATE` | `prepared.deliver({ onAck })`, `runIdleResumeForKind`, best-effort `cancel` |
| `handlePlanReview*` | `runs FOR UPDATE` -> `pg_advisory_xact_lock(hashtext(parentId))` -> `parent hitl` -> `child hitl` -> `siblings ORDER BY id ASC FOR UPDATE` | `atomicWriteJson(input-<stepId>.json)`, `scheduleResume` |
| `handleFormHumanResponse` | `runs FOR UPDATE` -> `hitl_requests FOR UPDATE` (Phase 3: `runs FOR NO KEY UPDATE`) | `atomicWriteJson(input-<stepId>.json)`, `claimGraphResumeSlot`, `scheduleResume` |
| `handleBudgetRestartIntent` | `takeSchedulerLock` -> `assertTaskLaunchUserAuthority` -> `lockTaskLaunchReservation` -> `runs FOR UPDATE` -> `execution_assignments ORDER BY id ASC` -> `hitl_requests FOR UPDATE` -> `task_launch_intents FOR UPDATE` | `prepareInteractiveTaskLaunchHandoff`, `checkpointBudgetLiveSession`, `wakeAcceptedTaskLaunch` |
| `handleNodeInterruptResponse` | `runs FOR NO KEY UPDATE` -> `hitl_requests FOR UPDATE` | `stopWorkbenchRun`, `applyWorkspacePolicy`, `scheduleResume` |
| `handleAgentQuestionResponse` | `runs` -> `tasks` -> `hitl_requests` -> `task_clarifications` -> `assignments` -> `sibling hitl_requests` (all `FOR UPDATE`) | `runEventWakeBus.wake(runId)` |
| `claimAgentResumeSlot` | `takeSchedulerLock` -> `runs FOR UPDATE` + `SAVEPOINT agent[_idle]_resume_claim` | `resolveRunPlacementHost`, `startAgentSession` |

#### Characterization Gate (Before Extraction)
- Verify GREEN baseline before Commit 8 across all 15 HITL integration suites (`hitl.integration.test.ts`, `hitl-permission-ledger.integration.test.ts`, `hitl-budget-breach.integration.test.ts`, `hitl-hook-trip.integration.test.ts`, `hitl-node-interrupt.integration.test.ts`, `hitl-agent-resume-cap.integration.test.ts`, `hitl-rework-session.integration.test.ts`, `permission-crash-boundary.integration.test.ts`, `scratch-idle-resume*.integration.test.ts`).

#### Explicit Extraction Tasks (Split 7A Mechanical vs 7B Deduplication & Typing)
- [x] **Task 7.1 (7A — Mechanical Extraction, Part 1)**: Extract `hitl/{types,shared,resume-slots,permission-idle-resume,permission}.ts` mechanically (making `markCheckpointed` static; preserving exact `HITL_TIMEOUT` 410 state machine including legacy reasonless 410 and `session_checkpointed` incarnation join).
  - *Logging*: preserve `pino({ name: "hitl-service" })` logger and all delivery/replay/legacy-410/cancel/resume-slot structured logs.
- [x] **Task 7.2 (7A — Mechanical Extraction, Part 2 + Static Guards)**: Extract `hitl/{plan-review,form-human,budget-shared,budget-restart,budget-breach,recovery-and-hooks,node-interrupt,agent-question}.ts` mechanically (retaining single `interruptResumeBackoff` singleton; making `stopWorkbenchRun` static) and reduce `web/lib/services/hitl.ts` to the dispatcher + 13-export public facade. Atomically update `runtime-data-boundary-inventory.ts` (4 `atomicWriteJson` entries), `runtime-data-boundary-inventory.test.ts:192,213` (-> `lib/services/hitl/form-human.ts`), and `confidence-advisory.test.ts` (scanning `lib/services/hitl.ts` + **all** `.ts` files under `lib/services/hitl/`). Verify AST 0-cycle gate + full Phase 7 test suite (**Commit 8**).
  - *Logging*: preserve `logExecPolicyAction`, budget park/restart stage logs, and host-pressure backoff diagnostic logs.
- [x] **Task 7.3 (7B — Safe Deduplication & Full Type Tightening)**: Eliminate all **87** internal `any` annotations (`schemaModule as unknown as Record<string, any>` -> direct typed Drizzle table imports + `ExecutionDb`, narrowing `HitlDb` once at public boundaries to keep `hitl.test.ts` fake DB compatible); consolidate the 6× 503 `retryableDeliveryResponse` builder, shared `terminalizeHitlRunFailedInTx` across `infra_recovery`/`budget-shared`/`hook_trip` (keeping per-kind webhook/reason payloads explicit), and 4× Structured Ask body-key validation in `respondToHitl`. Verify AST gate + full Phase 7 test suite (**Commit 9**).
  - *Logging*: zero changes to observable log names, levels, or fields.

#### Regression Witnesses & Exact Validation Commands
```bash
node <evidence>/r2-ast-check.mjs --compare <evidence>/baseline-ast.json --check-dirs web/lib/services/hitl
pnpm --filter maister-web typecheck
pnpm --filter maister-web exec eslint lib/services/hitl.ts lib/services/hitl
pnpm --filter maister-web test:unit \
  lib/services/__tests__/hitl.test.ts \
  lib/services/__tests__/host-pressure-resume-backoff.test.ts \
  app/api/__tests__/hitl-respond-raiseto.test.ts \
  lib/scheduler/__tests__/system-sweeps.test.ts \
  lib/execution-host/__tests__/runtime-data-boundary-inventory.test.ts \
  lib/tasks/__tests__/confidence-advisory.test.ts \
  lib/runs/__tests__/hitl-single-writer.test.ts
pnpm --filter maister-web test:integration \
  lib/services/__tests__/hitl.integration.test.ts \
  lib/services/__tests__/hitl-permission-ledger.integration.test.ts \
  lib/services/__tests__/hitl-budget-breach.integration.test.ts \
  lib/services/__tests__/hitl-hook-trip.integration.test.ts \
  lib/services/__tests__/hitl-node-interrupt.integration.test.ts \
  lib/services/__tests__/hitl-agent-resume-cap.integration.test.ts \
  lib/services/__tests__/agent-question.integration.test.ts \
  lib/services/__tests__/flow-node-question.integration.test.ts \
  lib/flows/graph/__tests__/hitl-rework-session.integration.test.ts \
  lib/flows/graph/__tests__/permission-resume.integration.test.ts \
  lib/flows/graph/__tests__/gate-permission-resume.integration.test.ts \
  lib/execution-host/__tests__/host-pressure-park.integration.test.ts \
  lib/__tests__/permission-crash-boundary.integration.test.ts \
  lib/scratch-runs/__tests__/scratch-idle-resume.integration.test.ts \
  lib/scratch-runs/__tests__/scratch-idle-resume-assistant.integration.test.ts
```

#### Measurable Acceptance Criteria, Risk & Rollback
- **Acceptance**: `web/lib/services/hitl.ts` <= 250 LOC; 13 cohesive acyclic modules under `web/lib/services/hitl/` (0 cycles verified by AST gate); internal `any` count drops from **87 -> 0** at Commit 9; `confidence-advisory.test.ts` covers the entire `lib/services/hitl/` directory; `runtime-data-boundary-inventory.test.ts` (with retargeted mutation tests) and `hitl-single-writer.test.ts` pass; all 15 HITL integration suites pass GREEN -> GREEN at BOTH Commit 8 and Commit 9.
- **Risks**: Accidentally splitting `interruptResumeBackoff` into two instances (prevented by single definition in `node-interrupt.ts`); breaking `hitl.test.ts` fake-DB typing (mitigated by `HitlDb` boundary union); altering EDGE-RWS-04 idempotency-before-fingerprint check order (verified by `hitl-rework-session.integration.test.ts`).
- **Dependencies**: Phase 5–6 recommended before Phase 7.
- **Rollback**: Reverse order (`Commit 9 -> Commit 8`).
- **Commit Checkpoints**: **Commit 8** (7A: Tasks 7.1–7.2), **Commit 9** (7B: Task 7.3).

---

### Phase 8 — Scratch Lifecycle (`web/lib/scratch-runs/service.ts`)

#### Objective
Decompose `web/lib/scratch-runs/service.ts` (7,284 LOC, 37 exports) into acyclic domain modules alongside existing siblings in `web/lib/scratch-runs/`, cleanly separate project-bound Scratch Runs from the project-independent Studio / Local-Package Assistant, break all 6 dynamic reverse-cycle imports from `owned-create-dispatch.ts -> service.ts`, eliminate all 4 `any` annotations and repeated status/prompt/failure boilerplate, and preserve exact async-generator behavior across **Addressed, Local, and Replay** launch paths, ADR-245 provisional upload receipts, B2/B3/B6/T26/T28 guards, and ALL 7 `vi.mock("@/lib/scratch-runs/service")` contracts.

#### Current Implementation Findings
- Five functions account for >4,000 lines: `launchScratchRunStaged` (1,609 LOC, async generator), `appendScratchUserMessage` (760 LOC), `dispatchQueuedScratchMessages` (615 LOC), `launchLocalPackageAssistantStaged` (569 LOC, async generator), and `stopAuthorizedScratch` (460 LOC).
- **CRITICAL Behavioral Preservation — Three Distinct `launchScratchRunStaged` Generator Paths**:
  1. **Replay (`findScratchLaunchReplay`)**: can return an existing `ScratchRunResponse` immediately **without yielding ANY progress event** (pre-tx L1819, in-tx L2159/L2172/L2453, or post-prep L2707).
  2. **Addressed Launch (`effectivePlacement.addressed`)**: yields `precondition` -> `workspace_preparing` -> **returns `Pending` immediately** (does NOT continue to `materializing`/`spawning`/`session_ready`!).
  3. **Local Launch**: yields `precondition` -> `worktree_created` -> `materializing` -> `spawning` -> `session_ready` (and returns early without yielding `session_ready` if `startLocalSession()` returns null because a durable dispatch owner retained the launch, L3024).
  - **Rule**: Never force Addressed, Local, and Replay paths through a single uniform progress-yield pipeline; preserve each branch's exact yield/return semantics!
- **Reverse imports**: remove all six dynamic imports from `owned-create-dispatch.ts` to the service. The prompt registry and queue wake share one composition site in `events.ts`. A callback supplies the sender to `queued-dispatch.ts`. Package replay uses `package-turn.ts` directly.
- **Mock coverage**: the external recovery fold calls the service facade. `scratch-redrive.integration.test.ts` drops that wake and checks restart behavior. Live turns and the prompt owner use the internal dispatcher. Keep the seven facade mock suites in Phase 8 verification.
- **Duplication**:
  - `groundedFlowAssistantPrompt` (L4342) and `followUpFlowAssistantPrompt` (L4356) are byte-for-byte identical.
  - `launchResponse({...})` 13-field object literal repeated 7× in `launchScratchRunStaged`; `localPackageAssistantResponse` 3× in `launchLocalPackageAssistantStaged`.
  - `sendLocalPackageAssistantMessage` (L6436–6501) duplicates `failScratchMessageTurn` (L5276–5360).
  - `dispatchQueuedScratchMessages` duplicates sender-grant + disclosure + `blockedSenderGrantFields` between pre-flight B6 (L4703–4830) and in-tx T26 (L5028–5072).
- **`runtime-data-boundary-inventory.ts` (L2932–2940)**: 2 `"repository-worktree"` wrapper callsites (`assertScratchBranchFiles` -> `project-launch.ts`, `readStagedBranchUploads` -> `branch-publish.ts`).

#### Proposed Module & Directory Structure (`web/lib/scratch-runs/` — AST-Verified 0 Cycles)
*(Zero filename collisions with existing ~67 sibling files in `web/lib/scratch-runs/`.)*
- `web/lib/scratch-runs/service-types.ts`: all exported & internal DTO/input/result types, `launchResponse`, `messageResponse`, `buildScratchLaunchResponse`, `scratchPolicy`, `downgradeNotes`, `storedAttachmentValues`, `uploadedObjectIds`, `storeUploadedFiles`, `loadScratchRows`, `scratchExecution`, `assertLocalPackageAssistantActor`, `SCRATCH_ACTIVE_STATUSES`, `TERMINAL_SCRATCH_STATUSES`, `QUEUED_DISPATCH_LOCK_SEED`.
- `web/lib/scratch-runs/ambient-service.ts` *(breaks `owned-create-dispatch` cycle)*: `resolveScratchCompanyId`, `assembleScratchAmbientContext`, `persistScratchAmbientSnapshotInTx`.
- `web/lib/scratch-runs/crash-and-retry.ts` *(breaks `owned-create-dispatch`, `idle-resume`, `pending-recovery` cycles)*: `markScratchCrashed` (preserving B3 pre-create kill refusal after `session.create` exists), `noteScratchAdmissionYield`, `markScratchPromptRetryable`, `failScratchMessageTurn`.
- `web/lib/scratch-runs/branch-publish.ts` *(breaks `owned-create-dispatch` cycle)*: `publishScratchBranchHistory` *(inventory: `readStagedBranchUploads`)*.
- `web/lib/scratch-runs/project-launch-helpers.ts`: `scratchPlacementRefusals`, `DEFINITIVE_LOCAL_PRE_CREATE_REASONS`, `SCRATCH_LAUNCH_REQUEST_LOCK_SEED`, `loadProject`, `runnerProviderKind`, `runnerCatalogEntry`, `resolveScratchRunner`, `validateLinkedTask`, `resolveScratchBranch` (`PRIVATE_SCRATCH_BRANCH_PREFIX`), `isDefinitiveLocalPreCreateError`, `releaseLocalLaunchPreCreate`.
- `web/lib/scratch-runs/project-launch.ts`: `launchScratchRunStaged` (decomposed internally into `preflightScratchLaunch`, `persistScratchRunTx`, `launchAddressedScratch` [returns `Pending` after `workspace_preparing`], `launchLocalScratchAndStartSession` [continues to `session_ready` unless retained], preserving zero-yield Replay short-circuits!), `launchScratchUntilReady`, `launchCheckpointBranchUntilReady`, `completeScratchLaunch`, `launchScratchRun` *(inventory: `assertScratchBranchFiles`)*.
- `web/lib/scratch-runs/local-package-assistant.ts` *(project-independent boundary)*: `resolveLocalPackageAssistantRunner`, `listLocalPackageAssistantRunners`, `loadActiveLocalPackage`, `postProcessRecoveredPackageTurn`, `applyRecordedPackageTurn`, `launchLocalPackageAssistantStaged`, `launchLocalPackageAssistant`, `localPackageAssistantResponse`, unified `formatFlowAssistantPrompt`, `sendLocalPackageAssistantMessage` (reusing `failScratchMessageTurn`).
- `web/lib/scratch-runs/message-append.ts`: `prepareBusyScratchSteer`, `deliverBusyScratchSteer`, `appendScratchUserMessage`, `sendScratchUserMessage`.
- `web/lib/scratch-runs/queued-dispatch.ts`: `queueScratchRecoverMessageBehind`, shared `evaluateQueuedSenderAccess` helper (preserving `noWait: true` + `55P03` fallback), `wakeQueuedScratchDispatch`, `dispatchQueuedScratchMessages`.
- `web/lib/scratch-runs/lifecycle-control.ts`: `PRE_CREATE_STAGES`, `isPreCreateStage`, `isScratchWorkspaceActive`, `assertNoUnresolvedScratchCreateHandoff`, `deleteScratchSupervisorSessionIfLive`, `interruptScratchRun`, `stopScratchWorkbench`, `stopScratchSlotAsAdmin`, `stopCommittedAddressedScratchStop`, `stopAuthorizedScratch` (preserving B2 post-settle live incarnation sweep before capacity release and T28 `claimAddressedRunStop`).
- `web/lib/scratch-runs/service.ts` (~130 LOC facade): re-exports all 37 public symbols/types verbatim (incl. `assertLocalPackageAssistantActor` and `wakeQueuedScratchDispatch`).

#### Transaction, Lock-Ordering & Behavioral Invariants
- Canonical lock order `runs -> scratch_runs` via `lockScratchRunRows`; advisory lock seeds `297311` (`launchKey`) and `SCRATCH_LAUNCH_REQUEST_LOCK_SEED = 297312` (`launchRequestId`) with `23505` replay catch.
- ADR-245 provisional upload lifecycle: stage `scratch_turn_input_captures` (`messageId: null`) -> upload (`finalize: "uploads_only"`) -> atomic commit tx binds `scratch_attachments` + finalizes `published` + deletes `scratch_turn_input_bytes` -> `abandonProvisional` compensation on failure/concurrent replay.
- `scratch-ask:*` messages always dispatch before ordinary queued messages (`sequence ASC`); `Pending`/pre-create/unstarted Scratch stops MUST settle to `Abandoned`, never `Review`.

#### Characterization Gate (Before Extraction)
- Verify GREEN baseline before Commit 10 across `scratch-phase3/4/5-lifecycle`, `scratch-placement` (Addressed `Pending` return after `workspace_preparing`), `scratch-redrive`, `scratch-input-delivery`, and all 7 `vi.mock("@/lib/scratch-runs/service")` suites.

#### Explicit Extraction Tasks
- [x] **Task 8.1**: Extract `service-types.ts`, `ambient-service.ts`, `crash-and-retry.ts`, and `branch-publish.ts` using strict `ExecutionDb` (eliminating all 4 `any` annotations). Import each owner directly in `owned-create-dispatch.ts` and pass the selected execution hosts through pre-create, prompt failure, idle resume and recovery cleanup.
  - *Logging*: preserve `pino({ name: "scratch-service" })` logger and all crash, retryable-turn, and provisional-cleanup structured logs.
- [x] **Task 8.2**: Extract `project-launch-helpers.ts`, `project-launch.ts` (decomposing `launchScratchRunStaged` while strictly preserving Addressed `Pending`-after-`workspace_preparing`, Local `session_ready` / retained-no-yield, and zero-yield Replay branches), and `local-package-assistant.ts` (unifying `groundedFlowAssistantPrompt`/`followUpFlowAssistantPrompt` and reusing `failScratchMessageTurn`).
  - *Logging*: preserve stage-progress diagnostics, placement refusal retry logs, and assistant action-log writes.
- [x] **Task 8.3**: Extract `message-append.ts`, `queued-dispatch.ts` (consolidating B6/T26 sender-grant evaluation while retaining `55P03` fallback), and `lifecycle-control.ts`. Reduce `web/lib/scratch-runs/service.ts` to the ~130 LOC facade. Atomically update `runtime-data-boundary-inventory.ts` (L2932–2940: move `assertScratchBranchFiles` to `project-launch.ts` and `readStagedBranchUploads` to `branch-publish.ts`). Run AST cycle gate + full Phase 8 verification (**Commit 10**).
  - *Logging*: preserve B2/B3/B6/T26/T28 diagnostic logs and steer-refusal-to-queue logs.

#### Regression Witnesses & Exact Validation Commands
```bash
node <evidence>/r2-ast-check.mjs --compare <evidence>/baseline-ast.json --check-dirs web/lib/scratch-runs
pnpm --filter maister-web typecheck
pnpm --filter maister-web exec eslint lib/scratch-runs
# Unit tests INCLUDING all unit vi.mock("@/lib/scratch-runs/service") suites:
pnpm --filter maister-web test:unit \
  lib/scratch-runs/__tests__/services.test.ts \
  lib/scratch-runs/__tests__/dialog.test.ts \
  lib/scratch-runs/__tests__/visibility.test.ts \
  lib/execution-host/__tests__/runtime-data-boundary-inventory.test.ts \
  app/api/runs/\[runId\]/activity/__tests__/route.test.ts \
  app/api/runs/\[runId\]/stream/__tests__/route.test.ts \
  app/api/scratch-runs/\[runId\]/discard/__tests__/route.test.ts \
  app/api/studio/local-packages/\[id\]/assistant/__tests__/route.test.ts \
  app/api/studio/local-packages/__tests__/assistant-attachments.test.ts
# Integration tests INCLUDING both integration vi.mock("@/lib/scratch-runs/service") suites:
pnpm --filter maister-web test:integration \
  lib/product-workspace/__tests__/product-visibility-read-models.integration.test.ts \
  lib/scratch-runs/__tests__/scratch-phase3-lifecycle.integration.test.ts \
  lib/scratch-runs/__tests__/scratch-phase4-resources.integration.test.ts \
  lib/scratch-runs/__tests__/scratch-phase5-lifecycle.integration.test.ts \
  lib/scratch-runs/__tests__/scratch-phase6-security.integration.test.ts \
  lib/scratch-runs/__tests__/scratch-phase6-shared-consumers.integration.test.ts \
  lib/scratch-runs/__tests__/scratch-input-delivery.integration.test.ts \
  lib/scratch-runs/__tests__/scratch-placement.integration.test.ts \
  lib/scratch-runs/__tests__/scratch-steering.integration.test.ts \
  lib/scratch-runs/__tests__/scratch-redrive.integration.test.ts \
  lib/scratch-runs/__tests__/scratch-host-pressure.integration.test.ts \
  lib/scratch-runs/__tests__/local-package-assistant.integration.test.ts \
  lib/scratch-runs/__tests__/prompt-owners.integration.test.ts \
  lib/scratch-runs/__tests__/incarnation-terminal.integration.test.ts \
  lib/scratch-runs/__tests__/permission-terminal.integration.test.ts \
  lib/brain/__tests__/ambient-runs-and-scratch.integration.test.ts
```

#### Measurable Acceptance Criteria, Risk & Rollback
- **Acceptance**: `web/lib/scratch-runs/service.ts` <= 150 LOC facade; Project Scratch and Studio Local-Package Assistant separated cleanly; all 6 `owned-create-dispatch.ts -> service.ts` dynamic reverse cycles removed; 0 new cycles verified by AST gate; `any` count drops 4 -> 0; Addressed / Local / Replay generator semantics preserved verbatim; `runtime-data-boundary-inventory.test.ts`, **all 7** `vi.mock("@/lib/scratch-runs/service")` suites, and all 16 integration suites pass GREEN -> GREEN.
- **Risks**: Breaking `scratch-redrive.integration.test.ts` spy on `wakeQueuedScratchDispatch` (explicitly guarded); altering Addressed vs Local vs Replay generator yield timing (explicitly preserved & verified).
- **Dependencies**: Phase 5–7 recommended before Phase 8.
- **Rollback**: Commit 10 independently revertible.
- **Commit Checkpoint**: **Commit 10** (after Tasks 8.1–8.3 pass all Phase 8 commands).

---

### Phase 9 — Promotion & Workbench Lifecycle (`web/lib/runs/promote.ts` & `web/lib/workbench-lifecycle/service.ts`)

#### Objective
Decompose both `web/lib/runs/promote.ts` (4,200 LOC, 22 `any`) and `web/lib/workbench-lifecycle/service.ts` (3,860 LOC, 51 exports, 11 `as unknown as`) in two independently verified subphases (**9A -> Commit 11** and **9B -> Commit 12**), eliminating all intra-domain and cross-domain cycles (`pull-request <-> promote`, `stop <-> deps`, `claims <-> addressed-disposal`, `workbench-lifecycle <-> runs/stop`), preserving the exact 3-way promotion settlement distinctions, fake-DB compatibility, private `worktreeExists` boundary, and destructive lifecycle guards.

#### Current Implementation Findings
- **Clean layering to preserve**: `promote.ts` and `workbench-lifecycle/service.ts` do **NOT** import each other. Both depend downward on leaf modules (`runs/lifecycle-claim.ts`, `workbench-git/policy.ts`, `workbench-git/publication.ts`, `workbench-git/pull-request.ts`, `execution-host/workspace-retained-operation.ts`), while `workbench-git/service.ts` consumes both.
- **In `web/lib/runs/promote.ts` (Phase 9A)**:
  - **CRITICAL Behavioral Preservation — Three Distinct Settlement Contracts**:
    1. **Normal local/rebase merge (`finalizeWorkspaceDelivery`, L1685–1710)**: shared-tree update filters strictly on `eq(runs.status, "Review")` (never clobbering siblings reworked back to `Running`).
    2. **Pull request & parked PR finalization (`finalizePullRequest`, L3108–3175)**: shared-tree update filters on `or(eq(runs.status, "Review"), eq(runs.id, runId))` so ADR-181 D12 parked PR finalization also settles the target run outside `Review`, **AND** includes the Scratch dialog settlement arm (`if (claim.run.runKind === "scratch")`) onto `claim.resolvedTarget`.
    3. **Local Scratch merge (`promoteScratchRun`, L4005–4070)**: runs its own Scratch dialog settlement (`dialogStatus: "Done"`, `supervisorSessionId: null`, `targetBranch`), single-run update, assignment close, and `run.promoted` + `run.done` emission.
    - **Rule**: Shared sibling helpers in `promote/shared-tree.ts` MUST take explicit typed options (`includeTargetRunOutsideReview: boolean`) and NEVER collapse Scratch dialog settlement into workspace merge settlement!
  - **Cycle resolved explicitly (`pull-request.ts <-> promote.ts`)**: `finalizeParkedPullRequest` (L3527) AND `promoteRun` (L4117) both call `releaseTerminalRunMounts` (L4148). Placing `releaseTerminalRunMounts` (preserving its lazy `await import("@/lib/context-mounts/terminal")`) in **`web/lib/runs/promote/queries.ts`** (below the public facade) ensures BOTH `pull-request.ts` and `promote.ts` depend downward — 0 cycles!
  - **Fake-DB `.returning()` seam (L1684)**: single-run `tx.update(runs).set(...).where(...)` MUST NOT call `.returning()` (`promote-service.test.ts` fake DB lacks `.returning()` on single-run updates).
  - **Reversed lock order invariant**: `finalizeWorkspaceDelivery` locks `runs FOR UPDATE` FIRST then `workspaces FOR UPDATE` when `addressedCommand` is set (L1531–1535), paired with `inspectAddressedPromotion`'s `runs FOR NO KEY UPDATE NOWAIT` (PG `55P03` -> `CONFLICT`).
  - All 22 `any` annotations come from L136–141 (`schemaModule as unknown as Record<string, any>` + `type Db = any`).
  - `runtime-data-boundary-inventory.ts` L2789–2799: 1 entry (`promotePullRequestSideEffect -> lib/worktree/branches.ts#inspectDeliveryBase`).
- **In `web/lib/workbench-lifecycle/service.ts` (Phase 9B)**:
  - **Three cycles resolved explicitly (AST-verified 0 cycles across all 10 modules!)**:
    1. `defaultWorkbenchLifecycleDeps` (in `deps.ts`) references `cascadeOrchestratorIfNeeded` (previously in `stop.ts`), while `stop.ts` calls `depsFromOptions` (`deps.ts`) -> move `cascadeOrchestratorIfNeeded` into independent lower-layer leaf **`web/lib/workbench-lifecycle/orchestrator-cascade.ts`**!
    2. `defaultWorkbenchLifecycleDeps` (in `deps.ts`) references `assertWorkspaceRemovalAllowed`, while `addressed-disposal.ts` sits above `deps.ts` -> place `assertWorkspaceRemovalAllowed`, `isReplayableRemoval`, `throwRemovedWorkspaceConflict` in **`web/lib/workbench-lifecycle/context.ts`** (below `deps.ts`)!
    3. `recordPreservation` calls `requirePreservationOutcome` -> place `recordPreservation` in **`web/lib/workbench-lifecycle/addressed-disposal.ts`** alongside `preservePresentWorkspace` / `requirePreservationOutcome` / `prepareWorkspaceRemoval` (not in `claims.ts`)!
    4. Active external cycle `workbench-lifecycle/service.ts <-> runs/stop.ts`: `runs/stop.ts` imports `StopWorkbenchRunResult` (`types.ts`) and `stopWorkbenchRun` (`stop.ts`), while `stop-dispose.ts` (`stopForAddressedDisposal`, `stopThenArchive`, `stopThenDrop`) stays separated above `runs/stop.ts` -> 0 cycles!
  - Deduplicates the 10× copy-pasted session auth + context load prologue via `loadAuthorizedSessionContext`/`loadTokenScopedContext`, eliminates all 11 `as unknown as` casts (`db(): ExecutionDb` + `QueryDb = ExecutionDb | ExecutionDbTransaction`), and preserves `worktreeExists` (`node:fs/promises.access`) as **private (non-exported)** inside `deps.ts` (`runtime-data-boundary-inventory.ts` L3060–3064).
  - Preserves existing documented quirks untouched during pure refactoring (recorded in Section 10).

#### Before & After Dependency Diagrams (AST-Verified 0 Cycles)

```mermaid
flowchart TD
    subgraph P9A["Phase 9A: web/lib/runs/promote/* (0 cycles)"]
        PF["promote.ts (~90 LOC facade)"]
        PT["promote/types.ts (enginePromotion symbol)"]
        PQ["promote/queries.ts (+releaseTerminalRunMounts lazy)"]
        PST["promote/shared-tree.ts (explicit Review vs Review-or-target)"]
        PA["promote/addressed.ts"]
        PM["promote/merge-delivery.ts"]
        PPR["promote/pull-request.ts (incl. scratch PR dialog arm)"]
        PWF["promote/workspace-flow.ts"]
        PSC["promote/scratch.ts"]
        PF --> PWF & PSC & PPR & PQ & PT
        PWF & PSC --> PPR & PM & PA & PST & PQ & PT
        PPR --> PM & PA & PST & PQ & PT
        PM & PA & PST --> PQ & PT
        PQ --> PT
    end

    subgraph P9B["Phase 9B: web/lib/workbench-lifecycle/* (0 cycles)"]
        WF["workbench-lifecycle/service.ts (~90 LOC barrel)"]
        WT["types.ts + db.ts (QueryDb)"]
        WO["orchestrator-cascade.ts (cascadeOrchestratorIfNeeded)"]
        WC["context.ts (+assertWorkspaceRemovalAllowed, 10x auth prologue)"]
        WCL["claims.ts (claim/renew/finalize/archive/drop/stopped)"]
        WD["deps.ts (private worktreeExists, defaultWorkbenchLifecycleDeps)"]
        WAD["addressed-disposal.ts (+recordPreservation, prepareWorkspaceRemoval)"]
        WR["removal.ts (archive/drop/discard)"]
        WG["git-ops.ts (handoff/snapshot/export)"]
        WS["stop.ts (stopWorkbenchRun, stopFlowWorkbench)"]
        WSD["stop-dispose.ts (stopForAddressedDisposal -> runs/stop.ts -> stop.ts)"]
        WF --> WSD & WS & WR & WG & WAD & WD & WCL & WC & WT
        WSD --> WS & WR & WAD & WD & WC & WT
        WR --> WAD & WD & WCL & WC & WT
        WS & WG & WAD --> WD & WCL & WC & WO & WT
        WD --> WCL & WC & WO & WT
        WCL & WC & WO --> WT
    end
```

#### Explicit Extraction Tasks
- [x] **Task 9.1 (9A)**: Add shared `resolveWorkspacePublishName` helper in `web/lib/workbench-git/publication.ts` (reused by `promote/queries.ts` and `workbench-lifecycle/git-ops.ts`) and extract `web/lib/runs/promote/{types,queries,shared-tree}.ts` (putting `releaseTerminalRunMounts` inside `queries.ts`, eliminating all 22 `any` annotations while preserving `PromoteDb` boundary compatibility, single-run non-`.returning()` update behavior, and explicit `includeTargetRunOutsideReview` option distinguishing normal merge from parked PR finalization).
  - *Logging*: preserve `pino({ name: "promote" })` logger and shared-tree conflict/revalidation structured logs.
- [x] **Task 9.2 (9A)**: Extract `web/lib/runs/promote/{addressed,merge-delivery,pull-request,workspace-flow,scratch}.ts` (preserving the Scratch dialog settlement arm inside `pull-request.ts` and separate Scratch local merge inside `scratch.ts`) and turn `web/lib/runs/promote.ts` into the ~90 LOC public facade preserving `enginePromotion` symbol enforcement. Atomically update `runtime-data-boundary-inventory.ts` L2789 (`lib/runs/promote.ts` -> `lib/runs/promote/pull-request.ts`). Run AST cycle gate + Phase 9A validation (**Commit 11**).
  - *Logging*: preserve autonomous decision audit logs, target-drift logs, PR creation/finalization logs, and addressed command settlement diagnostics.
- [x] **Task 9.3 (9B)**: Extract `web/lib/workbench-lifecycle/{types,db,orchestrator-cascade,context,claims,deps}.ts` (eliminating all 11 `as unknown as` casts; keeping `cascadeOrchestratorIfNeeded` in `orchestrator-cascade.ts`, `assertWorkspaceRemovalAllowed` in `context.ts`, and `worktreeExists` **non-exported** in `deps.ts`). Atomically update `runtime-data-boundary-inventory.ts` L3060 (`lib/workbench-lifecycle/service.ts` -> `lib/workbench-lifecycle/deps.ts`).
  - *Logging*: preserve claim acquisition, lease renewal, orchestrator cascade, and drop/archive persistence structured logs.
- [x] **Task 9.4 (9B)**: Extract `web/lib/workbench-lifecycle/{addressed-disposal,removal,git-ops,stop,stop-dispose}.ts` (keeping `recordPreservation` inside `addressed-disposal.ts`) and turn `web/lib/workbench-lifecycle/service.ts` into the ~90 LOC re-export barrel preserving all 51 exports. Update `web/lib/runs/stop.ts` imports to `@/lib/workbench-lifecycle/stop` and `@/lib/workbench-lifecycle/types` (confirming 0 cycle between `runs/stop.ts` and `workbench-lifecycle/*`). Run AST cycle gate + Phase 9B validation (**Commit 12**).
  - *Logging*: preserve addressed preserve/release receipt logs, orchestrator cascade logs, and git-ops export/handoff/snapshot diagnostics.

#### Regression Witnesses & Exact Validation Commands
- **Commit 11 (Phase 9A — Promotion)**:
  ```bash
  node <evidence>/r2-ast-check.mjs --compare <evidence>/baseline-ast.json --check-dirs web/lib/runs/promote,web/lib/runs/promote.ts
  pnpm --filter maister-web typecheck
  pnpm --filter maister-web exec eslint lib/runs/promote.ts lib/runs/promote lib/workbench-git/publication.ts
  pnpm --filter maister-web test:unit \
    lib/runs/__tests__/promote-service.test.ts \
    lib/runs/__tests__/promote-pr.test.ts \
    app/api/runs/\[runId\]/promote/__tests__/route.test.ts \
    app/api/runs/\[runId\]/promote/__tests__/route-status.test.ts \
    lib/execution-host/__tests__/runtime-data-boundary-inventory.test.ts
  pnpm --filter maister-web test:integration \
    lib/runs/__tests__/promote-shared-tree.integration.test.ts \
    lib/runs/__tests__/auto-promote-race.integration.test.ts \
    lib/runs/__tests__/auto-delivery.integration.test.ts \
    lib/runs/__tests__/shared-tree-auto-launch.integration.test.ts \
    lib/runs/__tests__/sync-target.integration.test.ts \
    lib/runs/__tests__/reopen.integration.test.ts \
    app/api/runs/\[runId\]/__tests__/promote-flow.integration.test.ts \
    lib/workbench-git/__tests__/publish.integration.test.ts \
    lib/workbench-git/__tests__/pr-finalize.integration.test.ts \
    lib/execution-host/__tests__/inherited-workspace.integration.test.ts \
    lib/flows/graph/__tests__/ci-publication.integration.test.ts
  ```
- **Commit 12 (Phase 9B — Workbench Lifecycle)**:
  ```bash
  node <evidence>/r2-ast-check.mjs --compare <evidence>/baseline-ast.json --check-dirs web/lib/workbench-lifecycle,web/lib/runs/stop.ts
  pnpm --filter maister-web typecheck
  pnpm --filter maister-web exec eslint lib/workbench-lifecycle lib/runs/stop.ts
  pnpm --filter maister-web test:unit \
    lib/workbench-lifecycle/__tests__/service.test.ts \
    lib/workbench-lifecycle/__tests__/handoff.test.ts \
    lib/workbench-lifecycle/__tests__/race.test.ts \
    lib/workbench-lifecycle/__tests__/policy.test.ts \
    app/api/runs/\[runId\]/workbench-lifecycle/__tests__/routes.test.ts \
    lib/execution-host/__tests__/runtime-data-boundary-inventory.test.ts
  pnpm --filter maister-web test:integration \
    lib/workbench-lifecycle/__tests__/lifecycle-claim.integration.test.ts \
    lib/workbench-lifecycle/__tests__/real-git.integration.test.ts \
    lib/workbench-lifecycle/__tests__/workbench-stop.integration.test.ts \
    lib/workbench-lifecycle/__tests__/delegated-cancel-teardown.integration.test.ts \
    lib/workbench-lifecycle/__tests__/carve-out-production.integration.test.ts \
    lib/workbench-lifecycle/__tests__/commit-without-remote.integration.test.ts \
    lib/workbench-git/__tests__/discard.integration.test.ts \
    lib/workbench-git/__tests__/lifecycle-race.integration.test.ts \
    lib/execution-host/__tests__/inherited-workspace.integration.test.ts \
    lib/gc/__tests__/workspace-gc.integration.test.ts \
    lib/gc/__tests__/workspace-reconciler.integration.test.ts
  ```

#### Measurable Acceptance Criteria, Risk & Rollback
- **Acceptance**: `promote.ts` <= 100 LOC & `workbench-lifecycle/service.ts` <= 100 LOC facades; `any` in `promote` drops 22 -> 0; `as unknown as` in `workbench-lifecycle` drops 11 -> 0; 0 cycles verified by AST gate across both `promote/*` and `workbench-lifecycle/*` + `runs/stop.ts`; 3-way promotion settlement distinctions preserved; `runtime-data-boundary-inventory.test.ts` passes with 0 errors and zero new exported wrappers; all Phase 9A & 9B tests pass GREEN -> GREEN.
- **Risks**: Breaking `promote-service.test.ts` fake DB if `.returning()` is added to single-run update (explicitly preserved); accidentally exporting `worktreeExists` from `deps.ts` (explicitly kept private).
- **Dependencies**: Phase 2 (`worktree.ts`) recommended first; Commit 12 uses `resolveWorkspacePublishName` introduced in Commit 11.
- **Rollback**: Revert Commit 12 before Commit 11.
- **Commit Checkpoints**: **Commit 11** (9A: Tasks 9.1–9.2), **Commit 12** (9B: Tasks 9.3–9.4).

---

### Phase 10 — Flow Graph Runner Decomposition (`web/lib/flows/graph/runner-graph.ts`)

#### Objective
Incrementally decompose MAIster's highest-complexity orchestrator — `web/lib/flows/graph/runner-graph.ts` (9,432 LOC; `runGraph` = 6,418 LOC, cyclomatic 1,092, cognitive 2,438, max nesting 8) — across **5 independently verifiable subphases and 5 focused commit checkpoints (Commits 13–17)**, separating the ADR-252 output repair loop (`10D-1 / Commit 15`) from the post-action validation/gates/artifacts pipeline (`10D-2 / Commit 16`), preserving an **exhaustive 8-variant discriminated union** for output-repair outcomes, keeping **`finalizeCompanyFlowRun` as a completely independent owner** outside any project terminal transaction helper, and strictly reusing all existing sibling owners under `web/lib/flows/graph/`.

#### Current Implementation Findings
- `runner-graph.ts` has 8 exports (`planReviewCaptureTargetForProducer`, `countPlanReviewDecisionReworks`, `carryPlanReviewAnswers`, `runReviewHuman`, `runFormCollect`, `downstreamOf`, `collectDeclaredCommentsVars`, `runGraph`), 34 top-level functions, 5 dynamic imports, 26 explicit `db.transaction` blocks, 12 `runtime-data-boundary-inventory.ts` callsites + 3 wrappers, and `diagnostics-freshness.test.ts:41` (`"lib/flows/graph/runner-graph.ts": "fresh"` for BOTH L4547 enforcement gate & L4769 capability materialization).
- **Existing sibling owners already in `web/lib/flows/graph/` (MUST reuse, never duplicate)**: `output-repair.ts`, `output-repair-runtime.ts`, `repair-feedback.ts`, `action-resume.ts`, `action-completion.ts`, `finish-continuation.ts`, `driver-claim.ts`, `driver-db.ts`, `driver-lifetime.ts`, `runner-core.ts`, `node-output.ts`, `ledger.ts`, `artifact-store.ts`, `artifact-content.ts`, `artifact-inject.ts`, `default-artifacts.ts`, `gate-store.ts`, `gates-exec.ts`, `attempt-decisions.ts`, `rework-baseline.ts`, `mutation-check.ts` (replace private `runDir` L470 with `mutation-check.ts#runDirPath`).
- **CRITICAL Behavioral Preservation #1 — Exhaustive 8-Outcome Output-Repair Contract (`runner-graph.ts:5004-5011`)**:
  `repairOutcomeAction` has **8 distinct control-flow outcomes** (NOT 4!):
  ```ts
  export type OutputRepairLoopOutcome =
    | { kind: "proceed"; result: NodeResult; structuredOutput: StructuredOutputOutcome }
    | { kind: "proceed_raw"; result: NodeResult; structuredOutput: StructuredOutputOutcome }
    | { kind: "proceed_validated"; result: NodeResult; structuredOutput: StructuredOutputOutcome }
    | { kind: "on_mismatch"; result: NodeResult; structuredOutput: StructuredOutputOutcome }
    | { kind: "fail_terminal"; result: NodeResult; failureSite: string; errorCode: MaisterErrorCode; message: string }
    | { kind: "break"; needsInput: boolean; failed: boolean; errorCode?: MaisterErrorCode | null; errorReason?: string }
    | { kind: "continue" } // auto-retry scheduled; advance to next while-loop iteration
    | { kind: "return" };  // driver yielded, fenced, or cancelled; exit runGraph immediately
  ```
  `executeNodeWithOutputRepair` returns this exhaustive 8-variant discriminated union (with `sealedArtifacts` attached to `result` whenever `declaredAiFiles.length > 0 && stagedVerifiedArtifacts.length > 0 && result`), and `runGraph` handles every variant with a compile-time `assertNever` check so zero distinction between retry, rework (`on_mismatch`), suspension (`needsInput` + `break`), termination (`fail_terminal` / `failed` + `break`), immediate yield (`return`), and artifact promotion (`sealedArtifacts`) can ever be lost. *(Post-extraction cleanup in `04121cd13` & `bd57ae917` removed the dead constant-`false` `aiFilesPromoted` / `initialAiFilesPromoted` plumbing; `post-action-artifacts.ts` tracks live `aiFilesPromoted` locally when promoting verified files before pre-finish gates.)*
- **CRITICAL Behavioral Preservation #2 — Independent Company Flow Finalization (`web/lib/run-results/company-flow-terminal.ts`)**:
  `finalizeCompanyFlowRun` performs **pre-transaction** quiescence waits (`waitForAgentExecutionQuiescence` / `assertAgentExecutionQuiescent` / `assertAgentCancellationExecutionQuiescent`) and `inspectOperationalRun`, then runs its own atomic DB transaction (`runs` CAS + token revocation + HITL closure + assignment close + domain event), and finally performs **post-commit** `disposeOperationalRun(run.id, { db: args.rootDb, hosts: args.hosts })`.
  - **Rule**: In `runner/terminal.ts`, invoke `finalizeCompanyFlowRun` directly as an **independent owner** at the top of `settleTerminalRun` for `isCompanyFlowRun(loaded)` (followed by `safeProject()` and `promoteAfterExit(rootDb, ...)` and immediate `return`) — NEVER fold Company Flow finalization into a unified project terminal transaction helper! Only the project-run terminal branches (`Crashed`, `Failed`, `failed_result_missing`, `Review`) share a narrow project-run terminal-write helper (`settleProjectRunTerminalInTx`).
- **Closure state decomposition**: `runGraph`'s implicit closure splits cleanly into 4 explicit typed records (`GraphRunEnv`, `GraphTraversalState`, `NodeAttemptContext`, `OutputRepairLoopState`).
- **ADR-252 & fencing invariants**:
  - `db` (fenced via `flowDriverDatabase`) vs `rootDb` (unfenced, strictly for operations outliving the lease or crossing runs).
  - A driver that has lost ownership must yield its kept session. Recheck the driver at deletion admission and commit, even if the assignment epoch is unchanged. An active stop or budget owner handles retirement as defined in [EDGE-AOR-06](../../docs/system-analytics/ai-output-repair.md).
  - `output_repair` preserves `node_attempts` row and advances `action_prompt_ordinal`; proved pre-accept Tier 1 loss advances `action_prompt_ordinal` WITHOUT incrementing `usedTurns`; Tier 2 -> Tier 3 fallback locks `dispatchMode = "fresh_fallback"` + `fallbackPromptSha256` before `createOwnedSession`; `context_exhausted` / `max_output_tokens` NEVER enter repair; `declaredAiFiles` fail closed (`workspace_host_owned_required`) on legacy local worktrees and promote atomically via `recordFiles("current")` BEFORE `pre_finish.gates`; `fresh-attempt` restores `snapshot^` via `verifiedAttemptCheckpoint`, filters prior attempts out of `reduceLedger`, and locks `sessionPolicy` to `new_session`.
  - Pre-rewind `closeCoordinatorDelegation` (L7287, L8471) MUST commit orchestrator token revocation BEFORE Git rewind.
  - `web/scripts/smoke-stage-d-web-replicas.ts:297` asserts logger name `"flow-runner-graph"` and exact log strings (`driver-yielded`, `runGraph top-level error`, `node action threw`, `auto_retry`) — preserve verbatim across all extracted submodules.

#### Before & After Architecture Diagram (AST-Verified 0 Cycles)

```mermaid
flowchart TD
    Runner["web/lib/flows/runner.ts"] --> Facade["web/lib/flows/graph/runner-graph.ts (~260 LOC: 8 re-exports + flat runGraph loop)"]
    Facade --> Types["runner/types.ts (GraphRunEnv, GraphTraversalState, NodeAttemptContext, graphLog, event helpers)"]
    Facade --> Pure["runner/graph-utils.ts (pure: downstreamOf, collectDeclaredCommentsVars, planReview helpers, resume/retry/fallback decisions)"]
    Facade --> Admit["runner/admission.ts (admitGraphTraversal: single-winner CAS claim, stale-pointer fail-closed, pre-loop prep)"]
    Facade --> Attempt["runner/attempt-lifecycle.ts (prepareNodeAttempt, parkConditionWaitNode, applyGraphWorkspacePolicy, scheduleAutoRetry, recordActionFailure)"]
    Facade --> Caps["runner/capabilities.ts (materializeNodeCapabilities, enforcement gate + both diagnostics({ refresh: true }) sites)"]
    Facade --> Repair["runner/output-repair-loop.ts (ADR-252 loop returning exhaustive 8-variant OutputRepairLoopOutcome)"]
    Facade --> Post["runner/post-action.ts (parkNodeForInput, closeCoordinatorDelegation, closeNodeCompletion, on_mismatch, pre_finish gates, artifacts)"]
    Facade --> Trans["runner/transitions.ts (settleNodeTransition: decide, review evidence guard, rework exhaustion, rework + fresh-attempt, forward close)"]
    Facade --> Term["runner/terminal.ts (independent finalizeCompanyFlowRun branch + project-run terminal exits + promoteAfterExit)"]
    Repair --> Action["runner/node-action.ts (executeNodeAction, runOrchestratorStep, checkpointCoordinatorSession, resolveNodeArtifactContents)"]
    Action & Trans & Attempt --> Hitl["runner/hitl.ts (unified writeNeedsInputAndPersistHitl, runReviewHuman, runFormCollect, escalateAutoRetryExhaustion)"]
    Term -.independent owner.-> CoTerm["Existing: lib/run-results/company-flow-terminal.ts#finalizeCompanyFlowRun"]
    Repair -.reuses.-> Siblings["Existing owners: output-repair*.ts, repair-feedback.ts, action-resume.ts, ledger.ts, artifact-store.ts, gates-exec.ts"]
```

#### State Ownership & Transition Table (`runGraph` Main Loop)

| Stage | Input State | Atomic DB Tx (Fenced `db`) | External Effects (Outside Tx) | Output Transition |
|---|---|---|---|---|
| **Admission** (`admission.ts`) | `loaded`, `opts` | CAS `NeedsInput -> Running` / `resumeStartedAt` clear / `takeover` attempt append / stale-pointer `Crashed` | `prepareCompanyFlowWorkspace`, `assertTaskAdmissionForDispatch`, `restoreInterruptedWorkspace`, `applyNodeRestartCheckpoint` | `GraphRunEnv` + initial `currentNodeId` or early yield |
| **Attempt Prep** (`attempt-lifecycle.ts`) | `currentNodeId`, `priorAttempts` | `appendNodeAttempt` + `setSessionFallback` + `runs.currentStepId` + `finishConditionWaitResume`; `setCheckpointRef` | `writeRunContext`, `captureCheckpoint` / `workspace.checkpoint`, `captureNodeStartHead`, `markNodeRunning` | `NodeAttemptContext` (or `parkConditionWaitNode` return) |
| **Pre-Dispatch** (`capabilities.ts`) | `NodeAttemptContext` | `setEnforcementSnapshot`, `setMaterializationPlan`, `writeDelegationBoundsIfChanged` | `admin.diagnostics({ refresh: true })` (both sites), `resolveNodeArtifactContents`, `materializeNodeCapabilities`, `materializePackageSessionSkills` | Ready to execute or `markNodeFailed` + `break` |
| **Action + ADR-252 Repair** (`output-repair-loop.ts` + `node-action.ts`) | `NodeAttemptContext`, `repairPolicy` | `promoteRepairOrdinalOnPreAcceptSessionLoss`, `authorizeOutputRepair`, `persistLocalActionCompletion`, `persistOutputRepairState` | `dispatchAiWorkspaceVerification` (`baseline`/`verify`), `executeNodeAction`, `evaluatePlanReviewOutputs`, `releaseKeptSession` (`finally`) | Exhaustive 8-variant `OutputRepairLoopOutcome`: `proceed` \| `proceed_raw` \| `proceed_validated` \| `on_mismatch` \| `fail_terminal` \| `break` \| `continue` \| `return` (+ `aiFilesPromoted`, `sealedArtifacts`) |
| **Post-Action + Gates + Artifacts** (`post-action.ts`) | `OutputRepairLoopOutcome` (`proceed*` / `on_mismatch` / `fail_terminal`) | `parkNodeForInput`, `recordFiles`, `recordVisualArtifact`, `closeCoordinatorDelegation` (pre-rewind), `closeNodeCompletion` (`on_mismatch`) | `validateNodeStructuredOutput`, `applyGraphWorkspacePolicy` (pre-tx), `runNodeGates`, `capturePlanReviewArtifacts`, `readAddressedWorkspacePatch`, `recordDefaultArtifacts` | Ready for transition eval, parked (`NeedsInput`), reworked (`continue`), or failed (`break`) |
| **Transition & Rework** (`transitions.ts`) | `decideVerdict`, `result`, `graph` | `closeCoordinatorDelegation` (pre-rewind), `closeNodeCompletion` (rework/forward/exhaustion + `persistFinishContinuation` + `prConflict` `Review`) | `assertEvidenceReady`, `applyGraphWorkspacePolicy` (pre-tx), `runReviewHuman` (on escalate), `cleanupNodeMaterialization`, `safeProject` | Next `currentNodeId`, `null` (exit loop), or paused |
| **Terminal Settlement — Company Flow** (`terminal.ts` -> `company-flow-terminal.ts`) | `isCompanyFlowRun(loaded)` | Independent `finalizeCompanyFlowRun` tx (after pre-tx quiescence & integrity verification) | Pre-tx quiescence & `inspectOperationalRun`; post-commit `disposeOperationalRun(rootDb)`; `safeProject` + `promoteAfterExit(rootDb)` | Independent terminal exit |
| **Terminal Settlement — Project Flow** (`terminal.ts`) | `!isCompanyFlowRun(loaded)` | `Crashed` / `Failed` / `finalizeClassifiedFlowFailure` / `failed_result_missing` / `done_result_only` / `Review` | `resolvePublicResult`, `decideFlowTerminalExit`, `systemCloseActiveAssignmentsForRun(rootDb)`, `deliverRunIfAutoReady(rootDb)`, `releaseRunContextMounts(rootDb)`, `revokeOrchestratorRunTokensForRun(rootDb)`, `promoteAfterExit(rootDb)` | Terminal exit + next pending promotion |

#### Characterization Gate (Before Extraction)
- Verify GREEN baseline before Commit 13 across `output-repair*.integration.test.ts`, `hitl-rework-session.integration.test.ts`, `run-result-flow-terminal.integration.test.ts`, `crash-recover-continuation.integration.test.ts`, `driver-claim.integration.test.ts`, and `company-flow` terminal tests. Add focused unit tests in 10A for extracted pure decision helpers (`classifyResumeModes`, `evaluateAutoRetryEligibility`, `selectNextRepairFallbackMode`).

#### Incremental Subphases & Explicit Extraction Tasks (5 Checkpoints: Commits 13–17)

- **Subphase 10A–10B — Pure Graph Utils, Runner Types & Unified HITL (Commit 13):**
  - [x] **Task 10.1 (10A)**: Extract `web/lib/flows/graph/runner/types.ts` (replacing private `runDir` with `../mutation-check#runDirPath`; removing the 1 `schemaModule as unknown as Record<string, any>` at L429 via direct typed imports; exporting `graphLog = pino({ name: "flow-runner-graph" })`) and `web/lib/flows/graph/runner/graph-utils.ts` (pure functions: `downstreamOf`, `collectDeclaredCommentsVars`, `planReviewSettingsForNode`, `planReviewCaptureTargetForProducer`, `planReviewRoundAnswers`, `answerDecisionId`, `countPlanReviewDecisionReworks`, `latestAnsweredPlanReviewRound`, `carryPlanReviewAnswers`, `resolveForwardShipOutcome`, plus pure decision extractors `classifyResumeModes`, `restoreContinuationState`, `evaluateAutoRetryEligibility`, `selectNextRepairFallbackMode`). Re-export the 5 pure public exports from `runner-graph.ts`. Add unit tests for the extracted pure decision functions.
    - *Logging*: preserve exact `"flow-runner-graph"` logger name and `emitNeedsInputStreamEvent`/`emitRunEscalated` structured fields.
  - [x] **Task 10.2 (10B)**: Extract `web/lib/flows/graph/runner/hitl.ts` (`runInTransaction`, unified `writeNeedsInputAndPersistHitl` consolidating `atomicWriteJson` + conditional tx + `unlink` rollback across `runReviewHuman`, `runFormCollect`, and `escalateAutoRetryExhaustion`, `tryReadInputArtifact`, `loadPlanReviewParentSchema`, `runReviewHuman`, `runFormCollect`, `escalateAutoRetryExhaustion`, `findLatestRespondedHitl`, `recordComposedCommentsEvidence`). Re-export `runReviewHuman` and `runFormCollect` from `runner-graph.ts`. Atomically migrate the 8 HITL fs/wrapper callsites + wrapper entries in `runtime-data-boundary-inventory.ts` to `lib/flows/graph/runner/hitl.ts`. Run AST cycle gate + Commit 13 tests.
    - *Logging*: preserve `log.error` on `needs-input.json` cleanup failure, auto-pass/ship-with-warning escalation logs, and `hitl.requested` webhook emission.

- **Subphase 10C — Capabilities & Node Action Dispatch (Commit 14):**
  - [x] **Task 10.3 (10C)**: Extract `web/lib/flows/graph/runner/capabilities.ts` (`productArtifactsEnabled`, `resolveNodeRestrictionPaths`, `materializeNodeCapabilities`, `prepareNodeCapabilitiesAndEnforcement` encapsulating BOTH `admin.diagnostics({ refresh: true })` sites [L4547 & L4769], `prepareSessionCapabilities`, and `writeDelegationBoundsIfChanged`; make `readDataPlaneMediaCapability`/`readMediaQuestionVersion` static imports) and `web/lib/flows/graph/runner/node-action.ts` (`countPendingChildren`, `runOrchestratorStep`, `checkpointCoordinatorSession`, `resolveNodeArtifactContents`, `executeNodeAction`). Atomically update `runtime-data-boundary-inventory.ts` (`materializeNodeCapabilities` 2 `repository-worktree` entries -> `runner/capabilities.ts`) AND `web/lib/execution-host/__tests__/diagnostics-freshness.test.ts:41` (`"lib/flows/graph/runner/capabilities.ts": "fresh"`). Run AST cycle gate + Commit 14 tests.
    - *Logging*: preserve enforcement refusal, MCP gate, skill materialization, and `node action threw` structured logs.

- **Subphase 10D-1 — ADR-252 Output Repair Loop (Commit 15 — Isolated High-Risk Checkpoint):**
  - [x] **Task 10.4 (10D-1)**: Extract `web/lib/flows/graph/runner/output-repair-loop.ts` (L4934–6667: `executeNodeWithOutputRepair` returning the exhaustive 8-variant `OutputRepairLoopOutcome` discriminated union; encapsulating baseline verification, `repairTurnLoop`, Tier 1/2/3 dispatch + pre-accept loss promotion, post-turn verification + `reconcileArtifactCandidates`, `evaluatePlanReviewOutputs` + `evaluateAiAttemptOutputs`, unified `closeAndEmitRepairState` replacing 7× close+persist+emit+log triads, `handleRepairExhausted`, `sealedArtifacts` projection, and `finally { await dropKeptSession(); }` — strictly reusing `../output-repair.ts`, `../output-repair-runtime.ts`, `../repair-feedback.ts`, `../action-resume.ts`). Verify AST gate + ALL ADR-252 unit/integration suites + `pnpm validate:ai-output-repair-coverage` + **full Web A/B integration lane (`test:integration:ab`)** at Commit 15!
    - *Logging*: preserve all `output_repair` structured diagnostic events (`started`, `round_completed`, `resolved`, `stopped`, `exhausted`, `pre_accept_loss`) and never log raw untrusted prompt text.

- **Subphase 10D-2 — Post-Action Validation, `on_mismatch`, Gates & Artifacts (Commit 16):**
  - [x] **Task 10.5 (10D-2)**: Extract `web/lib/flows/graph/runner/post-action.ts` (L6669–8015: `parkNodeForInput`, `closeCoordinatorDelegation`, `closeNodeCompletion`, `finishWaitApplication`, `createOutputArtifactRecorder`, `runPostActionValidationAndOnMismatch`, `runPreFinishGates`, `captureAndRecordNodeArtifacts`, plus shared `failNodeAndBreak` helper replacing 8× error-wrap/fail patterns). Atomically migrate `node:fs/promises.stat` callsite (L7677) in `runtime-data-boundary-inventory.ts` to `lib/flows/graph/runner/post-action.ts` (and register its wrapper entry). Run AST cycle gate + Commit 16 tests.
    - *Logging*: preserve `auto_retry`, `on_mismatch`, gate failure, artifact capture, and coordinator-park logs.

- **Subphase 10E — Admission, Attempt Lifecycle, Transitions & Terminal Settlement (Commit 17):**
  - [x] **Task 10.6 (10E)**: Extract `web/lib/flows/graph/runner/admission.ts` (`admitGraphTraversal`), `web/lib/flows/graph/runner/attempt-lifecycle.ts` (`applyGraphWorkspacePolicy`, `scheduleAutoRetry`, `recordActionFailure`, `prepareNodeAttempt`, `parkConditionWaitNode`), `web/lib/flows/graph/runner/transitions.ts` (`assertReviewEvidenceReady`, `settleNodeTransition`), and `web/lib/flows/graph/runner/terminal.ts` (`settleTerminalRun` keeping `finalizeCompanyFlowRun` as a **completely independent branch** outside any project-run terminal tx helper, and unifying only the project-run terminal CAS/cleanup helpers; `promoteAfterExit`). Reduce `web/lib/flows/graph/runner-graph.ts` to the ~260 LOC facade + transparent top-level `runGraph` state machine with exhaustive `assertNever` dispatch on `OutputRepairLoopOutcome`. Atomically migrate `captureNodeStartHead` callsite to `runner/attempt-lifecycle.ts` and reconcile `wrappers(...)` in `runtime-data-boundary-inventory.ts`. Run AST cycle gate + full web unit + Phase 10E integration + **full Web A/B integration lane (`test:integration:ab`)** at Commit 17!
    - *Logging*: preserve `driver-yielded`, `runGraph top-level error`, `stale_resume_pointer`, `degrade-to-keep` WARN, and terminal settlement structured logs required by `smoke-stage-d-web-replicas.ts:297`.

#### Regression Witnesses & Exact Validation Commands (Aligned Per Checkpoint!)
- **Commit 13 (10A–10B — Focused Pure & HITL Verification)**:
  ```bash
  node <evidence>/r2-ast-check.mjs --compare <evidence>/baseline-ast.json --check-dirs web/lib/flows/graph/runner
  pnpm --filter maister-web typecheck
  pnpm --filter maister-web exec eslint lib/flows/graph/runner-graph.ts lib/flows/graph/runner
  pnpm --filter maister-web test:unit \
    lib/flows/graph/__tests__/runner-graph.m17.test.ts \
    lib/flows/graph/__tests__/runner-graph-form.test.ts \
    lib/flows/graph/__tests__/runner-graph-plan-review.test.ts \
    lib/flows/graph/__tests__/runner-graph-plan-review-host-artifact.test.ts \
    lib/flows/graph/__tests__/rework-comments.test.ts \
    lib/flows/__tests__/plan-review-manifest.test.ts \
    lib/flows/__tests__/delegatable-flow-isolation.test.ts \
    lib/execution-host/__tests__/runtime-data-boundary-inventory.test.ts
  pnpm --filter maister-web test:integration \
    lib/flows/graph/__tests__/runner-graph.integration.test.ts \
    lib/flows/graph/__tests__/dirty-protocol.integration.test.ts \
    lib/flows/graph/__tests__/review-comments-compose.integration.test.ts \
    lib/flows/graph/__tests__/plan-review-decisions.integration.test.ts \
    lib/flows/graph/__tests__/retry-policy.integration.test.ts
  ```
- **Commit 14 (10C — Focused Capabilities & Action Verification)**:
  ```bash
  node <evidence>/r2-ast-check.mjs --compare <evidence>/baseline-ast.json --check-dirs web/lib/flows/graph/runner
  pnpm --filter maister-web typecheck
  pnpm --filter maister-web test:unit \
    lib/execution-host/__tests__/runtime-data-boundary-inventory.test.ts \
    lib/execution-host/__tests__/diagnostics-freshness.test.ts
  pnpm --filter maister-web test:integration \
    lib/flows/graph/__tests__/runner-graph.enforcement.integration.test.ts \
    lib/flows/graph/__tests__/runner-graph.materialize.integration.test.ts \
    lib/flows/graph/__tests__/runner-graph.matplan.integration.test.ts \
    lib/flows/graph/__tests__/exec-trust-mcp-gate.integration.test.ts \
    lib/flows/graph/__tests__/artifact-inject.integration.test.ts \
    lib/flows/graph/__tests__/orchestrator-node.integration.test.ts \
    lib/flows/graph/__tests__/orchestrator-park.integration.test.ts \
    lib/flows/graph/__tests__/consensus-output.integration.test.ts \
    lib/flows/graph/__tests__/ci-publication.integration.test.ts
  ```
- **Commit 15 (10D-1 — Full ADR-252 + Stage A/B Repair Checkpoint)**:
  ```bash
  node <evidence>/r2-ast-check.mjs --compare <evidence>/baseline-ast.json --check-dirs web/lib/flows/graph/runner
  pnpm --filter maister-web typecheck
  pnpm validate:ai-output-repair-coverage
  pnpm --filter maister-web test:unit \
    lib/flows/graph/__tests__/output-repair-classify.test.ts \
    lib/flows/graph/__tests__/repair-feedback.test.ts \
    lib/flows/graph/__tests__/node-output.test.ts \
    lib/execution-host/__tests__/runtime-data-boundary-inventory.test.ts
  pnpm --filter maister-web test:integration \
    lib/flows/graph/__tests__/output-repair.integration.test.ts \
    lib/flows/graph/__tests__/output-repair-files.integration.test.ts \
    lib/flows/graph/__tests__/output-repair-recovery.integration.test.ts \
    lib/flows/graph/__tests__/output-repair-compat.integration.test.ts \
    lib/flows/graph/__tests__/authorize-output-repair.integration.test.ts \
    lib/flows/graph/__tests__/repair-feedback.integration.test.ts \
    lib/flows/graph/__tests__/prompt-owners.integration.test.ts \
    lib/flows/graph/__tests__/permission-resume.integration.test.ts \
    lib/flows/graph/__tests__/gate-permission-resume.integration.test.ts
  pnpm --filter maister-web test:integration:ab
  ```
- **Commit 16 (10D-2 — Focused Post-Action, Gates & Artifacts Verification)**:
  ```bash
  node <evidence>/r2-ast-check.mjs --compare <evidence>/baseline-ast.json --check-dirs web/lib/flows/graph/runner
  pnpm --filter maister-web typecheck
  pnpm --filter maister-web test:unit \
    lib/flows/graph/__tests__/node-output.test.ts \
    lib/execution-host/__tests__/runtime-data-boundary-inventory.test.ts
  pnpm --filter maister-web test:integration \
    lib/flows/graph/__tests__/runner-graph-on-mismatch.integration.test.ts \
    lib/flows/graph/__tests__/runner-graph-artifacts.integration.test.ts \
    lib/flows/graph/__tests__/output-producer.integration.test.ts \
    lib/flows/graph/__tests__/gates-exec.integration.test.ts \
    lib/flows/graph/__tests__/node-output.integration.test.ts
  ```
- **Commit 17 (10E — Full Graph Runner + Terminal + Stage A/B Checkpoint)**:
  ```bash
  node <evidence>/r2-ast-check.mjs --compare <evidence>/baseline-ast.json --check-dirs web/lib/flows/graph/runner,web/lib/flows/graph/runner-graph.ts
  pnpm --filter maister-web typecheck
  pnpm --filter maister-web exec eslint lib/flows/graph/runner-graph.ts lib/flows/graph/runner
  pnpm validate:ai-output-repair-coverage
  pnpm --filter maister-web test:unit
  pnpm --filter maister-web test:integration \
    lib/flows/graph/__tests__/hitl-rework-session.integration.test.ts \
    lib/flows/graph/__tests__/session-policy.integration.test.ts \
    lib/flows/graph/__tests__/runner-graph-session-continuity.integration.test.ts \
    lib/flows/graph/__tests__/runner-graph-rework-reset.integration.test.ts \
    lib/flows/graph/__tests__/runner-graph-decide-routing.integration.test.ts \
    lib/flows/graph/__tests__/workspace-policy.integration.test.ts \
    lib/flows/graph/__tests__/condition-wait-park.integration.test.ts \
    lib/flows/graph/__tests__/driver-claim.integration.test.ts \
    lib/flows/graph/__tests__/crash-recover-continuation.integration.test.ts \
    lib/flows/graph/__tests__/run-result-flow-terminal.integration.test.ts \
    lib/flows/__tests__/crash-resume.integration.test.ts \
    app/api/runs/\[runId\]/takeover/__tests__/takeover-lifecycle-fixes.integration.test.ts
  pnpm --filter maister-web test:integration:ab
  ```

#### Measurable Acceptance Criteria, Risk & Rollback
- **Acceptance**: `web/lib/flows/graph/runner-graph.ts` <= 300 LOC; `runGraph` reduced from 6,418 LOC (CC 1,092, Cog 2,438) to a transparent ~180 LOC state-machine loop; 10 cohesive acyclic modules under `web/lib/flows/graph/runner/` (0 cycles verified by AST gate); exhaustive 8-variant `OutputRepairLoopOutcome` preserved; `finalizeCompanyFlowRun` preserved as independent pre-tx/tx/post-commit owner; all 44 implemented ADR-252 requirements (`pnpm validate:ai-output-repair-coverage`), `runtime-data-boundary-inventory.test.ts`, `diagnostics-freshness.test.ts`, full web unit suite, and full Web A/B integration lane pass GREEN -> GREEN at Commits 15 and 17.
- **Risks**: Highest-risk phase in R2 due to `db` vs `rootDb` fencing, `keptSession` release on fence, pre-rewind token revocation, and company vs project terminal ordering. Mitigated by 5 focused checkpoints (10A–10B, 10C, 10D-1, 10D-2, 10E) with owning integration suites at every commit and full Stage A/B verification at Commits 15 and 17.
- **Dependencies**: Phases 5–9 recommended prior so downstream imports (`agents/facade-mcp`, `hitl`, `promote`, `worktree`) are already stable.
- **Rollback**: Reverse order within Graph chain (`Commit 17 -> 16 -> 15 -> 14 -> 13`).
- **Commit Checkpoints**: **Commit 13** (10A–10B), **Commit 14** (10C), **Commit 15** (10D-1), **Commit 16** (10D-2), **Commit 17** (10E).

---

### Phase 11 — Database Schema Decomposition (`web/lib/db/schema.ts`)

#### Objective
Decompose the 20,237-line `web/lib/db/schema.ts` (335 `pgTable` declarations, **354 runtime exports** / **200 erased TypeScript type exports** = 554 total AST exports, 1,134 prod / 725 test direct consumers) into **23 strictly acyclic domain modules** + `shared.ts` under `web/lib/db/schema/`, keeping `web/lib/db/schema.ts` as the exact `.ts` public barrel (with **NO `import "server-only"`** so unshimmed Drizzle CLI works seamlessly!), with **zero physical database changes**, **zero migration/journal/snapshot diff**, **byte-for-byte identical `docs/db/erd.dbml`**, **zero canonical SQL drift**, and **identical Drizzle object identity and type inference**.

#### Current Implementation Findings
- **335 `pgTable` declarations**, **0 `pgEnum` declarations**, **1 runtime alias** (`export const scratchMessages = runMessages` + `export type ScratchMessage = RunMessage`), **9 private helpers/customTypes** (`inLiteralList`, `runContextIdentity`, `humanAnswerAttributionShape`, `humanAnswerNoteShape`, `hostOperationColumns`, `executionTransferBytes`, `xid8`, `tsvector`, `dialogueAttachmentBytes`), **21 const arrays** (18 exported), **200 exported TypeScript type declarations** (erased at runtime), and **14 inline `import(...)` type expressions** inside `$type<...>()` (plus 7 top-level `../../../runtime/...` imports that shift to `../../../../runtime/...` inside `web/lib/db/schema/*.ts`).
- **Verified Runtime vs Type Export Baseline**:
  - Runtime exports (`Object.keys(mainSchema)`): **354** (335 tables + 1 alias `scratchMessages` + 18 exported const arrays/tuples).
  - Erased TypeScript type exports: **200** (verified via TypeScript AST export inventory).
  - Total AST exports: **554**.
- **Verified FK Strongly Connected Components (3 — all kept strictly intra-file!)**:
  1. `[localPackages, packageInstalls]` (2 tables) -> intra-file in `flows-packages.ts`
  2. `[tasks, taskQualifications, taskLaunchRequests, taskLaunchIntents, scheduledTaskLaunches, runs, executionAssignments]` (7 tables) -> intra-file in `runs-core.ts`
  3. `[evaluationLaunchBatchItems, evaluationParticipants]` (2 tables) -> intra-file in `evaluations.ts`
- **Hard architectural & tooling constraints verified**:
  1. **`NO import "server-only"`**: Current `web/lib/db/schema.ts` intentionally omits `import "server-only"` so unshimmed `drizzle-kit generate` / `drizzle-kit check` / `drizzle-kit studio` can load `./lib/db/schema.ts` directly. **NEVER** add `import "server-only"` to `web/lib/db/schema.ts` or any file under `web/lib/db/schema/`!
  2. **Explicit `.ts` file required**: `web/drizzle.config.ts:8` (`schema: "./lib/db/schema.ts"`) and `web/scripts/smoke-production-split-users.ts:154` (`import ... from "./lib/db/schema.ts"`) REQUIRE `web/lib/db/schema.ts` to remain a `.ts` file (do **NOT** create `web/lib/db/schema/index.ts`).
  3. **Lexicographical ESM namespace order**: `web/scripts/generate-erd-dbml.ts` relies on `import * as mainSchema from "@/lib/db/schema"` and `dedupeByIdentity({ ...mainSchema, ...brainSchema })`. Per ECMA-262 §10.4.6 (`ModuleNamespaceCreate`), ESM namespace keys enumerate lexicographically (`"runMessages" < "scratchMessages"` always holds), guaranteeing byte-for-byte identical `docs/db/erd.dbml` (363 tables, 817 refs) as long as `shared.ts` private helpers are **NOT** re-exported from `web/lib/db/schema.ts`.
  4. Main (`web/lib/db/migrations/`, 541 entries `0000`–`0544`) and Brain (`web/lib/brain/schema.ts` + `web/lib/db/brain-migrations/`) lineages remain completely separate; zero tests parse `web/lib/db/schema.ts` via `fs.readFileSync`.

#### Proposed Acyclic 23-Module DAG under `web/lib/db/schema/` (Verified Kahn Topological Order)

| Batch | # | Module (`web/lib/db/schema/...`) | Tables / ~LOC | Intra-File SCC / Key Contents | Imports Only From Earlier Modules |
|---|---|---|---:|---|---|
| **11A** | 0 | `shared.ts` | 0T / ~90L | `inLiteralList`, `executionTransferBytes`, `xid8`, `tsvector`, `dialogueAttachmentBytes`, `humanAnswerAttributionShape`, `humanAnswerNoteShape` (**NEVER** re-exported from barrel!) | *(none)* |
| **11A** | 1 | `auth.ts` | 7T / ~190L | `users`, `accounts`, `oidcLogout*`, `sessions`, `verificationTokens` | `shared` |
| **11A** | 2 | `execution-hosts.ts` | 22T / ~808L | `companies`, `companyGrants`, `executionHosts`, enrollment/credentials/challenges/browserAuth/invitations/delivery/relays/companyGrants/losses/pressure | `shared`, `auth` |
| **11A** | 3 | `agent-memory.ts` | 18T / ~665L | `agentMemoryVaults`, `agentMemoryNotes`, revisions/payloads/redactions/injections/cutover/import/index/links/proposals/promotions | `shared`, `execution-hosts` |
| **11A** | 4 | `platform.ts` | 5T / ~230L | `platformAcpRunners`, `memoryAuthoringRevisions`, `memoryAuthoringDecisions`, `platformRuntimeSettings`, `platformMcpServers` | `shared` |
| **11A** | 5 | `projects.ts` | 19T / ~975L | `projects`, `actorIdentities`, `schedulerJobs*`, `projectMcpBindings`, `executionHostProject*`, `projectMembers`, `projectRegistration*`, `projectHostOperations`, `projectTransfer*`, `projectConfig*` (+ local `hostOperationColumns`), `operationalCleanupProgress` | `shared`, `auth`, `execution-hosts`, `platform` |
| **11A** | 6 | `flows-packages.ts` | 18T / ~825L | **FK SCC #1 (`localPackages <-> packageInstalls`)**, `flowRevisions`, `flows`, `projectFlowRoles`, `capability*`, `authoredCapabilities*`, `packageSources`, `projectPackageAttachments`, `projectDependency*`, `projectFlowLinkPublications` | `shared`, `auth`, `execution-hosts`, `platform`, `projects` |
| **11A** | 7 | `agents-catalog.ts` | 10T / ~639L | `agents`, `agentProjectLinks`, `agentProjectMcpAdditions`, `agentSchedules`, `agentEventClaims`, `agentEventQuarantine`, `companySpecialistBindings*`, `companyFlowBindings*` | `shared`, `execution-hosts`, `flows-packages`, `platform`, `projects` |
| **11B** | 8 | `runs-core.ts` | 15T / ~1,548L | **FK SCC #2 (7T: `tasks`, `taskQualifications`, `taskLaunchRequests`, `taskLaunchIntents`, `scheduledTaskLaunches`, `runs`, `executionAssignments`)** + `productRunArchives`, `scheduledTaskLaunchAttempts/Events`, `operationalRunAcknowledgements`, `executionHostSlotReservations`, `taskLaunch*` | `shared`, `agents-catalog`, `auth`, `execution-hosts`, `flows-packages`, `platform`, `projects` |
| **11B** | 9 | `agents-runtime.ts` | 11T / ~539L | `agentTriggerAttempts`, `agentPreparationOperations`, `agentContinuationEpisodes`, `agentIncident*`, `agentActivityCutovers`, `agentRetryIntents`, `agentInstallationRun*` | `shared`, `agents-catalog`, `auth`, `execution-hosts`, `projects`, `runs-core` |
| **11B** | 10 | `domain-events.ts` | 3T / ~138L | `domainEvents`, `domainEventConsumers`, `userActivityCursors` | `shared`, `auth`, `execution-hosts`, `projects`, `runs-core` |
| **11B** | 11 | `evaluations.ts` | 23T / ~1,141L | **FK SCC #3 (`evaluationLaunchBatchItems <-> evaluationParticipants`)** + all `evaluation*` tables | `shared`, `agents-catalog`, `auth`, `flows-packages`, `projects`, `runs-core` |
| **11B** | 12 | `run-attempts-outcomes.ts` | 16T / ~1,021L | `flowNodeRestartCheckpoints`, `nodeAttempts`, `nodeAttemptCostRollups`, `gateResults`, `runCostRollups`, `repoDeliveryRollups`, `runAutonomous*`, `runContext*` (+ local `runContextIdentity`), `runResults`, `artifactInstances`, `consensusRoundVerdicts`, `runSchedules*` | `shared`, `auth`, `flows-packages`, `platform`, `projects`, `runs-core` |
| **11B** | 13 | `execution-data-plane.ts` | 14T / ~1,112L | `runSessions`, `runSessionIncarnations`, `agentTurns`, `executionEvent*`, `executionCommands*`, `executionRuntimeObjects*`, `executionProjectionBackfills`, `executionDataPlaneImports` | `shared`, `auth`, `execution-hosts`, `platform`, `run-attempts-outcomes`, `runs-core` |
| **11B** | 14 | `spaces.ts` | 23T / ~1,092L | `spaces`, `spaceMembers`, `spaceProjects`, `spaceReferences`, `spaceOrphanRecoveries`, `spaceIdempotencyRecords`, `spaceDiscussion*`, `spaceProposal*`, `spaceInitiative*`, `spaceAgreementRevisions`, `spaceReview*`, `spaceCriterionEvidence` | `shared`, `auth`, `platform`, `projects`, `runs-core` |
| **11C** | 15 | `specialists.ts` | 11T / ~714L | `specialistAssignments`, `specialistAssignmentControlReceipts`, `specialistOwnerClaims`, `specialistInput/ContextRevisions`, `specialistWork*`, `specialistAcceptances`, `specialistRunLinks`, `specialistIntake/DeliveryReceipts` | `shared`, `auth`, `execution-data-plane`, `execution-hosts`, `projects`, `run-attempts-outcomes`, `runs-core` |
| **11C** | 16 | `workspaces.ts` | 12T / ~958L | `workspaces`, `workspaceInput*`, `runSyncAttempts`, `workspaceReconciliationFindings`, `runPublications*`, `runWaits*`, `operationalWorkspaceResources`, `operationalIntegrityObservations` | `shared`, `auth`, `execution-data-plane`, `execution-hosts`, `projects`, `run-attempts-outcomes`, `runs-core` |
| **11C** | 17 | `scratch-product.ts` | 15T / ~937L | `scratchRuns`, `runMessages` (**+ `export const scratchMessages = runMessages`**), `scratchTurnCheckpoints`, `scratchCheckpointMessageVersions`, `runTranscriptStates`, `scratchAttachments`, `scratchTurnInput*`, `scratchCapabilityProfiles`, `productArtifact*`, `productTaskMaterial*`, `flowAssistantActions` | `shared`, `auth`, `execution-data-plane`, `flows-packages`, `projects`, `run-attempts-outcomes`, `runs-core`, `workspaces` |
| **11C** | 18 | `librarian.ts` | 20T / ~976L | All `librarian*` tables + `knowledgeNavigationReceipts`, `scratchLessonSourceAudiences` | `shared`, `auth`, `domain-events`, `platform`, `projects`, `run-attempts-outcomes`, `runs-core`, `scratch-product` |
| **11C** | 19 | `media-previews.ts` | 11T / ~302L | `mediaPublications`, `retainedWorkspaceCaptures`, `productGalleryFeedback`, `mediaSharedLocations`, `webPreview*`, `livePreview*`, `chunkedRecordings`, `recordingChunks` | `shared`, `auth`, `execution-data-plane`, `execution-hosts`, `projects`, `runs-core`, `scratch-product`, `workspaces` |
| **11C** | 20 | `tokens-webhooks-notifications.ts` | 18T / ~923L | `projectTokens`, `executionHost*RunTokenGrants`, `externalOperations`, `externalScratchInputDrafts`, `tokenAuditLog`, `tokenLifecycleEvents`, `webhook*`, `pushSubscriptions`, `notification*`, `initiativeHoldTransitions`, `attentionPublicationStates` | `shared`, `agents-catalog`, `agents-runtime`, `auth`, `execution-hosts`, `librarian`, `projects`, `run-attempts-outcomes`, `runs-core`, `scratch-product`, `spaces`, `specialists` |
| **11C** | 21 | `space-releases.ts` | 9T / ~488L | All `spaceRelease*` tables | `shared`, `auth`, `flows-packages`, `projects`, `spaces`, `tokens-webhooks-notifications` |
| **11C** | 22 | `stands.ts` | 14T / ~548L | All `stand*` tables | `shared`, `auth`, `execution-hosts`, `specialists`, `tokens-webhooks-notifications` |
| **11C** | 23 | `hitl-collaboration.ts` | 21T / ~1,516L | `assignments`, `assignmentEvents`, `hitlRequests`, `hitlApiAnswerReceipts`, `taskClarifications`, `reviewComments`, `gateChat*`, `taskRelations/Comments/Activity/Subscribers/StatementRevisions/ExternalSources`, `inbox*`, `mediaQuestionSubjects`, `hitlMedia*`, `dialogueAttachments` | `shared`, `auth`, `execution-data-plane`, `execution-hosts`, `librarian`, `media-previews`, `projects`, `run-attempts-outcomes`, `runs-core`, `scratch-product`, `spaces`, `specialists`, `stands` |

#### Explicit Extraction Tasks & 6-Step Schema Equivalence Proof
- [x] **Task 11.1**: Extract Batch 11A (`shared.ts` + modules #1–#7: `auth`, `execution-hosts`, `agent-memory`, `platform`, `projects`, `flows-packages`, `agents-catalog`), updating `../../../runtime/` imports to `../../../../runtime/` and promoting inline `import(...)` types to `import type`. Re-export modules #1–#7 (NOT `shared.ts`) from `web/lib/db/schema.ts` (without adding `import "server-only"`!) and verify intermediate `typecheck` + `pnpm --filter maister-web db:erd --check`.
  - *Logging*: declarative schema only; log verification metadata diff count (= 0).
- [x] **Task 11.2**: Extract Batch 11B (modules #8–#14) and Batch 11C (modules #15–#23, preserving `scratchMessages = runMessages` & `ScratchMessage = RunMessage` in `scratch-product.ts`), relocating each exported `$inferSelect` type alias alongside its owning table module so `web/lib/db/schema.ts` becomes a ~45-line pure `export *` barrel over the 23 domain modules (**no `import "server-only"`**!). Run AST cycle gate on `web/lib/db/schema`.
  - *Logging*: declarative schema only.
- [x] **Task 11.3**: Execute the **6-Step Schema Equivalence Verification Procedure** and benchmark `typecheck` & `build` wall time & peak RSS under `observe-tests.mjs`:
  1. **Runtime & AST export parity diff** against Phase 1 `<evidence>/baseline-schema-meta.json`: exact `Object.keys(mainSchema)` equality (**354 runtime exports**), AST export parity (**200 erased TypeScript type exports**, **554 total**), `mainSchema.scratchMessages === mainSchema.runMessages`, and zero diff on normalized `getTableConfig(table)` across all 335 tables.
  2. **Read-only Typecheck & Lint**: `NODE_OPTIONS=--max-old-space-size=8192 node scripts/observe-tests.mjs warm pnpm --filter maister-web typecheck` + `pnpm --filter maister-web exec eslint lib/db/schema.ts lib/db/schema` + `node scripts/observe-tests.mjs warm pnpm --filter maister-web build`.
  3. **Zero migration/snapshot drift (unshimmed Drizzle CLI proof)**: run `pnpm --filter maister-web db:generate --name __verify_noop__` (MUST print `No schema changes, nothing to migrate`, exit 0 without `server-only` errors, and produce 0 new `.sql` files and 0 diff in `web/lib/db/migrations/meta/_journal.json` or `*_snapshot.json`) + `pnpm --filter maister-web exec drizzle-kit check`.
  4. **Byte-for-byte ERD parity**: `pnpm --filter maister-web db:erd --check` (`363 tables`, 0 diff in `docs/db/erd.dbml`) + `pnpm validate:docs:structure`.
  5. **Physical DB, Journal & Read-Only Canonical SQL Checks**: `pnpm --filter maister-web test:unit lib/db/__tests__/migration-journal-integrity.test.ts lib/db/__tests__/resolve-profile-isolation.test.ts` + `pnpm --filter maister-web test:integration lib/db/__tests__/schema.integration.test.ts lib/db/__tests__/canonical-sql.integration.test.ts` + **`pnpm --filter maister-web db:canonical-sql --check`** (NEVER omit `--check`!).
  6. **Explicit unshimmed & shimmed `.ts` import smoke**: verify both `tsx -e 'import * as s from "./lib/db/schema.ts"; console.log(Object.keys(s).length)'` (= 354, unshimmed!) AND `tsx --import ./scripts/_register-shim.mjs -e 'import * as s from "./lib/db/schema.ts"; console.log(Object.keys(s).length)'` (= 354, matching `smoke-production-split-users.ts:154`).
  - *Logging*: capture exact command outputs and `resources.json` typecheck/build RSS & duration comparison in `<evidence>/phase11-schema-equivalence.json`.

#### Measurable Acceptance Criteria, Risk & Rollback
- **Acceptance**: `web/lib/db/schema.ts` <= 60 LOC barrel (with **NO `import "server-only"`**); 23 strictly acyclic domain files + `shared.ts` (0 cycles verified by AST gate); exact **354 runtime exports** & **200 TypeScript type exports**; 0 diff in `getTableConfig` for all 335 tables; unshimmed `drizzle-kit generate` reports zero changes; `docs/db/erd.dbml` byte-for-byte unchanged; `db:canonical-sql --check` exits 0; zero diff in `migrations/`; typecheck & build wall time/peak RSS within Phase 1 thresholds; `schema.integration.test.ts`, `canonical-sql.integration.test.ts`, `migration-journal-integrity.test.ts`, and `resolve-profile-isolation.test.ts` pass GREEN -> GREEN.
- **Risks**: (1) TypeScript typecheck regression from barrel re-export indirection -> measured directly in Task 11.3 with `observe-tests.mjs`; (2) accidentally re-exporting `shared.ts` helpers causing `Object.keys(mainSchema)` drift -> prevented and verified by Step 1; (3) accidentally introducing `import "server-only"` breaking unshimmed `drizzle-kit` -> explicitly forbidden and proved by Steps 3 & 6.
- **Dependencies**: Phase 1 baseline (recommended after Phases 5–10 so downstream typed Drizzle imports are already clean and measurable).
- **Rollback**: Commit 18 is independently revertible; zero physical database impact.
- **Commit Checkpoint**: **Commit 18** (after Tasks 11.1–11.3 pass all 6 schema equivalence gates).

---

### Phase 12 — Architectural Consolidation, Permanent Cycle Guards, Documentation & Final Qualification

#### Objective
Reconcile all public API inventories, measure **both facades and extracted implementation modules** against Phase 1 baselines, complete remaining audited dead-code dispositions, install permanent scoped `import-x/no-cycle` ESLint rules over all refactored domains, update current engineering documentation and ownership maps, compare full before-and-after structural, query-count, and performance metrics, and execute the complete Tier 2 local qualification matrix with execution-paired `test:inventory --reference ... --report ...` verification.

#### Explicit Consolidation Tasks
- [ ] **Task 12.1 — Reconcile Inventories, Extracted-Module Metrics & Dead-Code Dispositions**: Re-run `<evidence>/r2-ast-check.mjs --compare <evidence>/baseline-ast.json` across the entire refactored tree. Confirm 100% preserved active public API signatures, overloads, types, error classes, and runtime identities across all 10 facades. Produce complete structural metrics for **both** the 10 facades **and** all extracted implementation modules (largest extracted file/function, cyclomatic/cognitive complexity, max nesting, fan-in/fan-out, mutable state, `any`/`as unknown as`). Finalize disposition of Phase 2's test-only `commitFile` (migrate the 4 integration tests to `web/test-support/git-remote-fixture.ts` and remove from `worktree/working-tree.ts`, OR explicitly document retention) and Phase 4's audited constants/`getCompanyBinding` only where proven zero compatibility obligation.
  - *Logging*: write `<evidence>/post-r2-ast.json` and full before/after diff table.
- [x] **Task 12.2 — Permanent cycle and boundary lint guards**. The authoritative file lists are in `web/eslint.config.mjs` and `supervisor/eslint.config.mjs`. Both use `import-x/no-cycle` with external packages excluded.
  - The seven Phase 5 leaves have unbounded runtime checks including dynamic imports. Other strict Web groups and the Supervisor groups use depth 8.
  - Outer dispatchers and their callees, including `execution-binding.ts`, `prompt-builder.ts` and the local Git adapter, use the unbounded Web rule with `allowUnsafeDynamicCyclicDependency`. Scratch also rejects lazy imports of its service facade within the package.
  - These rules do not prove type-only or full dynamic acyclicity. Measure those graphs separately with aliases, re-exports and implementation modules included. See §9 for the observed scope.
  - Use `exec eslint --fix-dry-run .` for Web CI parity. Its lint script applies import sorting and checks the resulting source again. A single `--quiet` pass missed the resulting cycles through execution-host recovery. Supervisor runs `exec eslint .`.

- [x] **Task 12.3 — Engineering Documentation & Ownership Reference Updates**: Update ONLY current architecture and ownership docs (NEVER rewrite historical ADRs or historical plans!):
  - `docs/architecture.md`: update component table rows for `http-api` (`supervisor/src/http-api.ts` + `http-api/*`), `host-state` (`supervisor/src/host-state.ts` + `host-state/*`), `lib/db/schema` (`web/lib/db/schema.ts` + `schema/*`, 335 tables), `lib/worktree` (`web/lib/worktree.ts` + `worktree/*`), and `lib/flows/runner`.
  - `docs/database-schema.md` & `web/lib/db/README.md`: document the `web/lib/db/schema/*.ts` domain structure and `web/lib/db/schema.ts` public barrel (explicitly noting no `import "server-only"` for Drizzle CLI compatibility) while preserving exact `db:generate` and `db:erd` workflows.
  - `docs/supervisor.md`: update route/state internal layout pointers referencing `http-api.ts` / `host-state.ts`.
  - `AGENTS.md` & `.ai-factory/ARCHITECTURE.md`: update "Find the owner" / persistence / workspace links where new domain directories clarify ownership (keeping facades linked).
  - `docs/system-analytics/git-integration.md` (L58): remove stale prose reference to deleted dead helpers `localBranchExists`/`remoteBranchExists`.
  - Relevant `docs/system-analytics/*.md` **Linked artifacts** sections (`agents.md`, `hitl.md`, `scratch-runs.md`, `workspaces.md`, `workbench-lifecycle.md`, `flow-graph.md`, `ai-output-repair.md`, `execution-hosts.md`): add concise pointers to the new submodule directories alongside retained facade entrypoints.
  - **ADR assessment**: No new ADR is required solely for behavior-preserving internal file decomposition; record this explicitly in Phase 12 sign-off.
  - *Logging*: verify zero broken links or ERD/contract drift via `pnpm validate:docs:all` and `pnpm validate:contracts`.
- [ ] **Task 12.4 — Complete local qualification**. Historical runs verified all cross-package typechecks, read-only `eslint --quiet .`, docs/contracts/requirements/schema/ERD/canonical-SQL validators, full unit suites (`web` `1,116/1,116`, `supervisor` `60/60`, `mcp` `6/6`), `maister-web` production build, full `supervisor` integration (`69/69`) + `supervisor` Stage A/B (`21/21`), `mcp` build + stdio contract (`19` scopes) + integration (`2/2`), `stand-connector` integration (`9/9`), full `web` Stage A/B (`84/84`, `1,298` tests), full `web` External (`39/39`, `550` tests, `53` collection IDs), and `38` targeted owning PostgreSQL integration suites (`17` domain-wide + `21` promote/workbench/flow remainder, `483` tests) at pre-rebase `bfb6e7cf2`, then rebased linearly onto `master` (`32d7f9cf2`, tip `4d7546880` for the rebased branch) and re-verified `validate:docs:all`, `validate:contracts`, read-only `eslint --quiet .`, all 4 package `typecheck`s, `test:stage-ab-lane` (`77/77`), `browser-failure` + `migration-journal-integrity` + `runtime-data-boundary-inventory` (`30/30`), and `4` `master`-overlapping PostgreSQL integration suites (`abandon`, `prompt-owners`, `local-package-assistant`, `schema`: `77/77`, `0` leaks) on `darwin/arm64` (`Node 26.13.1`, `Docker 29.4.2`). Remaining unexecuted Tier 2 (`test:integration:remainder` beyond the targeted suites, Playwright E2E acceptance lanes) and Tier 3–6 (`test:integration:isolation`, native supervisor install, Docker split-user/Stage D replica images, hosted Linux/Windows CI on Node 24/26, live-provider `QL-*`) gates are recorded explicitly in §9 below.

#### Commit Checkpoint
- **Commit 19 qualification remains open** (after Tasks 12.1–12.4 pass all Docker-free, doc/contract, read-only lint, typecheck, execution-paired inventory, and Tier 2 regression gates).

---

## 5. Complete Validation & Final Qualification Matrix

All commands below were verified directly against `package.json`, `web/package.json`, `supervisor/package.json`, `mcp/package.json`, `stand-connector/package.json`, `scripts/test-inventory.mjs`, `web/scripts/generate-canonical-sql.ts`, and `.github/workflows/ci.yml` in the current checkout.

### 5.1 Qualification Tiers (Keep Strictly Distinct in Evidence Reports)

| Tier | Scope & What It Proves | Exact Commands | When Required |
|---|---|---|---|
| **Tier 1: Focused Local Verification** | Fast inner-loop AST cycle gate, compilation, read-only lint, static boundary guards, and owning unit/integration witnesses for one extraction | `node <evidence>/r2-ast-check.mjs ...`, `pnpm --filter <pkg> typecheck`, `pnpm --filter <pkg> exec eslint <paths>`, `pnpm --filter <pkg> test:unit <files>`, `pnpm --filter maister-web test:integration <files>`, `pnpm --filter @maister/supervisor exec vitest run --project integration <files>` | Every subphase task & before every commit checkpoint (Commits 1–18) |
| **Tier 2: Complete Local Regression Verification** | Full Docker-free + full Postgres + full Supervisor + MCP + Stand Connector + production build + Playwright E2E acceptance + execution-paired `test:inventory` parity on developer host | See §5.2 complete command list (strictly read-only `exec eslint .`, `db:canonical-sql --check`, execution-paired `test:inventory --reference ... --report ...`) | Phase 12 Final Qualification (Commit 19); run Web & Supervisor A/B lanes earlier at Commits 2, 3, 7, 15, 17 |
| **Tier 3: Native Platform Qualification** | Platform-specific OS process isolation, macOS Darwin isolation parts 1–6, Linux isolation driver, Windows service & native signed supervisor install | `pnpm --filter maister-web test:integration:isolation`, `pnpm qualify:supervisor:native-install`, `pnpm test:supervisor-onboarding` | Hosted CI / target-OS validation (`execution-isolation` on `macos-15-intel`, `execution-supervisor-native-install` 6-target matrix) |
| **Tier 4: Production & Installed-Runtime Qualification** | Docker multi-stage production image, split Linux service users, two-supervisor addressed execution, Stage D Web replicas + multi-window 25 MiB relay, signed systemd/OCI supervisor artifacts & TLS proxy | CI jobs `execution-image`, `execution-stage-d-replicas`, `execution-stage-d-artifacts` (`smoke-production-image.ts`, `smoke-production-split-users.ts`, `smoke-stage-d-web-replicas.ts`, `qualify-stage-d.ts`, `assigned-host-mcp.qualification.test.ts`) | Hosted CI on PR/master (or explicit local Docker+Linux qualification) |
| **Tier 5: Hosted CI Acceptance** | Full `.github/workflows/ci.yml` matrix across Node `24.22.3` and `26.13.1`, including `node26-web-unit`, `node26-compatibility`, `ci-test-receipt.mjs` digests, and `compare-web-shards.mjs` balance check | GitHub Actions `ci.yml` (with `integration` label for `integration` remainder + `browser-acceptance`) | PR merge gate (separate from local verification; never claimed locally) |
| **Tier 6: Live-Provider Qualification** | Opt-in live LLM/provider/network profiles (`QL-*` in ADR-252, `scratch-runs/context-provider`, `spaces-compatibility`, etc.) | `pnpm --filter maister-web test:qualification <file>` (with provisioned env) | Explicitly out of automated R2 gate; record as `Remaining external/live` unless explicitly provisioned |

### 5.2 Complete Tier 2 Local Regression Command Matrix (Phase 12)

Run sequentially on a shared host (set `MAISTER_MAX_CONCURRENT_HEAVY_CHECKS=1` and `MAISTER_TEST_MAX_WORKERS=2` for unit / `1` for DB/browser where constrained; serialize all `maister-web build` / E2E commands):

```bash
# 1. Runtime, AST Cycle Gate, Docs, Contracts & Schema Gates (Docker-free except canonical-sql)
pnpm runtime:check
node <evidence>/r2-ast-check.mjs --compare <evidence>/baseline-ast.json
pnpm validate:docs:all
pnpm validate:contracts
pnpm validate:requirements
pnpm test:runtime
pnpm test:stage-ab-lane
pnpm test:external-collection
pnpm test:supervisor-onboarding
pnpm --filter maister-web db:erd --check
DB_URL=postgres://test:test@localhost:5432/maister pnpm --filter maister-web exec drizzle-kit check
pnpm --filter maister-web db:canonical-sql --check

# 2. Package Typecheck, Read-Only Lint (NEVER --fix!) & Production Build (Docker-free)
NODE_OPTIONS=--max-old-space-size=8192 pnpm --filter maister-web typecheck
pnpm --filter maister-web exec eslint --fix-dry-run .
pnpm --filter @maister/supervisor typecheck
pnpm --filter @maister/supervisor exec eslint .
pnpm --filter @maister/mcp typecheck
pnpm --filter @maister/mcp build
pnpm --filter @maister/mcp verify:stdio-contract
pnpm --filter @maister/stand-connector typecheck
pnpm --filter maister-web build

# 3. Run steps 3–5 once per checkout with a separate absolute evidence directory.
# Capture executable discovery, including parameterized and generated cases.
pnpm --filter maister-web exec vitest list --project unit --no-staticParse --json="$evidence/web-list.json"
pnpm --filter @maister/supervisor exec vitest list --project unit --no-staticParse --json="$evidence/sup-list.json"
pnpm --filter @maister/supervisor exec vitest list --project integration --no-staticParse --json="$evidence/int-list.json"
pnpm --filter maister-web test:unit --reporter=default --reporter=json --outputFile="$evidence/web.json"
pnpm --filter @maister/supervisor test:unit --reporter=default --reporter=json --outputFile="$evidence/sup.json"
pnpm --filter @maister/mcp test:unit

# 4. Supervisor, MCP & Stand Connector Integration + Execution JSON Report
pnpm --filter @maister/supervisor test:integration
# Copy the successful lane-complete reportPath into "$evidence/int.json".
pnpm --filter @maister/supervisor test:integration:ab
pnpm --filter @maister/mcp test:integration
pnpm --filter @maister/stand-connector test:integration

# 5. Compare discovery to actual passing cases on the same checkout.
node scripts/test-inventory.mjs \
  --reference "$evidence/web-list.json" \
  --report "$evidence/web.json" \
  --reference "$evidence/sup-list.json" \
  --report "$evidence/sup.json" \
  --reference "$evidence/int-list.json" \
  --report "$evidence/int.json" \
  > "$evidence/test-inventory.json"

# 6. Web Integration Partitions (Mutually Exclusive Owners, Docker Required)
pnpm --filter maister-web test:integration:ab
pnpm --filter maister-web test:integration:external
pnpm --filter maister-web test:integration:remainder
pnpm --filter maister-web test:integration:isolation   # platform-dependent (Darwin/Linux isolation)

# 7. Playwright E2E Acceptance (Docker Required, Run Sequentially — Shared .next Build)
pnpm --filter maister-web test:e2e:execution-ab
pnpm --filter maister-web test:e2e:flow
pnpm --filter maister-web test:e2e:studio-catalog
pnpm --filter maister-web test:e2e:librarian
pnpm --filter maister-web test:e2e
```

---

## 6. Performance & Resource Preservation Protocol

1. **Tooling**: Use `node scripts/observe-tests.mjs cold|warm <command>` (schema 4 `resources.json`: `peakTreeKiB`, `peakRoleKiB`, elapsed wall time, `pool-created`/`pool-retirement`, `durationMs` on migrations).
2. **Comparison discipline**: Same machine, same Node version (`24.x` / `26.x`), same `MAISTER_TEST_MAX_WORKERS`, same `NODE_OPTIONS`, same cache state (`warm` vs `cold`), 3-run median + range before (Phase 1) and after (Phase 11 & Phase 12).
3. **Specific risk checkpoints**:
   - **Phase 11 (`web/lib/db/schema.ts`)**: measure `NODE_OPTIONS=--max-old-space-size=8192 pnpm --filter maister-web typecheck` wall time & peak RSS + `pnpm --filter maister-web build` before and after extracting the 23 modules (verify barrel re-exports do not increase TypeScript peak memory or build time > +10%).
   - **Phases 3 & 4 (`supervisor/`)**: compare `supervisor test:integration` elapsed time & RSS against Phase 1 baseline; verify `runtime-event-outbox.integration.test.ts` `EXPLAIN QUERY PLAN` passes and `output-memory.integration.test.ts` / `runtime-file-budget.integration.test.ts` stay within memory caps.
   - **Phases 5–10 (`web/lib/`)**: compare hot-path transactional SQL query counts against Phase 1 `<evidence>/baseline-query-counts.json` (zero added DB round trips or locks inside any critical section), verify hot-path PostgreSQL query plan tests (`lag-read-model.integration.test.ts`, `query-plan*.integration.test.ts`), ensure no closures retain large execution contexts across async turns, and verify clean module initialization without duplicate singletons.
4. **Regression thresholds (frozen in Phase 1)**:
   - Typecheck / production build wall time & peak RSS: `<= +10%` vs Phase 1 median (investigate & fix any breach before advancing commit).
   - Unit / integration suite median runtime: `<= +10%` vs Phase 1 median under identical worker caps.
   - Hot-path transactional DB query counts & lock retention on extracted transaction helpers: `<= 0` delta (zero additional queries or locks inside any critical section).

---

## 7. Documentation & Architectural Consistency Rules

- **Update current owners (Phase 12, Commit 19)**: `docs/architecture.md`, `docs/database-schema.md`, `docs/supervisor.md`, `web/lib/db/README.md`, `AGENTS.md`, `.ai-factory/ARCHITECTURE.md`, `docs/system-analytics/git-integration.md` (remove dead helper mention), and **Linked artifacts** sections of `docs/system-analytics/{agents,hitl,scratch-runs,workspaces,workbench-lifecycle,flow-graph,ai-output-repair,execution-hosts}.md`.
- **Preserve history**: Do **NOT** edit accepted ADR decision text or anchors under `docs/decisions/`, do **NOT** rewrite historical plans under `docs/plans/` or `.ai-factory/plans/`, and do **NOT** create a separate architectural handbook.
- **ADR policy**: R2 is strictly behavior-preserving internal decomposition and requires **no new ADR**. If an unforeseen cross-boundary behavioral trade-off surfaces during implementation, stop and evaluate a dedicated ADR separately rather than bundling it into a refactoring commit.

---

## 8. Constraints & Non-Goals

- Do NOT modify `.ai-factory/ROADMAP.md` or create roadmap milestones.
- Do NOT introduce new product functionality, UI redesigns, React/TSX refactoring, or the separate UI data-access separation initiative.
- Do NOT change public APIs, overloads, wire contracts, OpenAPI/AsyncAPI specs, authorization semantics, Flow DSL semantics, or engine compatibility.
- Do NOT change physical database schemas, add `import "server-only"` to `web/lib/db/schema*`, commit empty migrations, or alter migration journals/snapshots.
- Do NOT replace Drizzle, Fastify, Next.js, Vitest, Playwright, or ACP adapters, and do NOT introduce a DI framework, class hierarchies, microservices, generic CRUD repositories, or new workspace packages.
- Do NOT weaken tests, weaken `runtime-data-boundary-inventory.ts` / `diagnostics-freshness.test.ts` / `admission-incarnation-sites.test.ts` / `confidence-advisory.test.ts` / `execution-host-stage-d-contracts.test.mjs`, add skips/retries, run `eslint --fix` or mutating `db:canonical-sql` without `--check` during qualification, or hide dependency cycles behind new dynamic imports.
- Do NOT mix unrelated bug fixes or storage-accounting changes (see Section 10.3) into refactoring commits.

---

## 9. Definition of Done & Final Qualification Comparison Template

R2 is complete ONLY when:
1. All 10 primary modules are decomposed along their true domain boundaries with thin compatibility facades preserving all public exports, overloads, types, error prototypes, and runtime singletons — AND extracted implementation modules themselves exhibit genuine complexity reduction (not merely moved monoliths).
2. Confirmed dead code is removed with evidence; unresolved candidates are explicitly documented with disposition proof.
3. Unnecessary syntactic and semantic duplication is eliminated without conflating distinct domain contracts (exact `NETWORK_GIT_ENV`, 4 host-state workload predicates, Addressed/Local/Replay Scratch generators, 3-way Promotion settlement, 8-variant repair outcomes, independent `finalizeCompanyFlowRun`).
4. Keep workspace reservation inside its transaction and maintain Run → HITL lock order. `failRuntimeObject` commits the state change and outbox evidence in one SQLite write. Only a missing intent is a read refusal.
5. `web/lib/agents/launch.ts` is in 0 static runtime SCCs (Cycle A & Cycle B eliminated); all 6 type-only cycles into `launch.ts`, all 6 `owned-create-dispatch -> scratch-runs/service` reverse imports, `session-driver <-> external-launch`, and `workbench-lifecycle <-> runs/stop` are eliminated; **zero new static, dynamic, or type cycles** exist across all extracted modules; scoped `import-x/no-cycle` guards are green.
6. All 133 `any` and 24 `as unknown as` escapes across the 10 primary modules are eliminated (or explicitly justified inline with `// FIXME(any):` where strictly required by external fake-DB test boundaries).
7. `web/lib/db/schema.ts` decomposition proves zero physical DB change, zero migration/journal drift, exact **354 runtime exports** / **200 TypeScript type exports**, unshimmed Drizzle CLI compatibility (no `import "server-only"`), byte-for-byte identical `docs/db/erd.dbml`, clean `db:canonical-sql --check`, and zero `getTableConfig` diff across all 335 tables.
8. All static guardrails (`runtime-data-boundary-inventory.test.ts` with preserved `pathGeneric: true` caller coverage, `diagnostics-freshness.test.ts`, `admission-incarnation-sites.test.ts`, `confidence-advisory.test.ts` over full `lib/services/hitl/`, `hitl-single-writer.test.ts`, and `scripts/execution-host-stage-d-contracts.test.mjs`) pass with exact updated ownership paths and preserved negative-control assertions.
9. Require exact discovery/execution parity per checkout, zero skipped cases and zero lost requirement IDs. Any baseline case identity absent from the final execution requires an explicit replacement witness and review. Report every rename. All Tier 1 and Tier 2 gates must pass, with Tier 3–6 qualified separately by revision and platform.
10. Current engineering docs accurately point to the new module owners (`pnpm validate:docs:all` and `pnpm validate:contracts` pass).
11. Performance, memory, build, and transactional query-count measurements confirm no material regression against Phase 1 thresholds.
12. The final before-and-after report explicitly evaluates whether an experienced engineer can read, review, modify, and extend each subsystem locally without reconstructing thousands of intertwined lines.

### Historical comparison (Measured on `bfb6e7cf2` & rebased `4d7546880` over `master` `32d7f9cf2`, `darwin/arm64`, `Node 26.13.1`, `Docker 29.4.2`)

| Dimension | Baseline (`00487e595`) | Post-R2 (`4d7546880` / `bfb6e7cf2`) | Delta / Evidence |
|---|---:|---:|---|
| Primary facades LOC (10 files) | 76,790 LOC total (max 20,237 / 9,432) | **1,169 LOC** total (19–294 LOC each; all <= 300 LOC) | `-75,621` facade LOC (`-98.5%`) across 158 cohesive domain files |
| **Extracted implementation modules**: largest function LOC / CC / Cog / nesting | `runGraph`: 6,418 LOC / CC 1,092 / Cog 2,438 / depth 8 | `executeNodeAction`: **498 LOC** / CC **46** / Cog **53** / depth **3** (`runner/node-action.ts`) | `-92.2%` max function LOC, `-95.8%` CC, `-97.8%` Cog; every R2 function <= 500 LOC |
| Mutable module-level state across facades + extracted modules | 14 baseline sites | Explicit singletons & read-only sets only (`repoPromotionLocks`, `interruptResumeBackoff`, immutable sets) | Zero hidden mutable singletons introduced |
| Static runtime SCCs | 254-node SCC containing `launch.ts` | 221-node SCC containing `workspace-ref.ts` | The launch facade left the cycle, but the local Git reader still linked a Phase 5 leaf to the scheduler. |
| Runtime graph including dynamic imports | 515-node SCC | 530-node SCC | The pre-fix Scratch directory contained a 16-module cycle missed by the selected-file scan. |
| Public exports preserved (Runtime / Type) | 574 runtime / 344 type (918 total) | **564 runtime / 338 type** (100% of active API preserved verbatim) | AST parity audit (`00487e595 -> bfb6e7cf2`): exact match on 7 facades; only 10 confirmed dead values & 6 confirmed dead types removed on `worktree`, `http-api`, `host-state` |
| Dead code removed | 0 | **10 values + 6 types + `HostState.getCompanyBinding` + duplicate local helpers** | `isGitRepo`, `showFileAtHead`, `commitFile` (+2 types), `localBranchExists` (+type), `remoteBranchExists` (+type), `InputBody`, `CheckpointResponse`, 5 `*_RUNTIME_EVENT_OUTBOX_*`/`*_GRACE_MS` constants, `getCompanyBinding`, `runDir`, `baseShaSchema`, `followUpFlowAssistantPrompt`, constant-`false` `aiFilesPromoted` |
| Duplication eliminated | 18+ cross-module & intra-module clusters | Consolidated under single domain owners | Distinct domain contracts preserved verbatim (`NETWORK_GIT_ENV`, 4 host-state workload predicates, Addressed/Local/Replay Scratch, 3-way Promotion, 8-variant repair union, independent `finalizeCompanyFlowRun`) |
| `any` / `as unknown as` / `as never` across all 158 R2 files | 133 / 24 / 10 | **0 / 0 / 0** | Typed `ExecutionDb` + direct Drizzle table imports across all 10 domains |
| Docs, contracts, requirements & static guards | Passing baseline | **100% PASS** (`0` errors) | `validate:docs:all` (`706` Mermaid, `1,260` ADR anchors, `7,334` links), `validate:contracts`, `validate:requirements`, `runtime-data-boundary-inventory` (`9/9`), `admission-incarnation-sites` (`12/12`), `diagnostics-freshness` (`1/1`), `confidence-advisory` (`1/1`), Stage D contracts (`10/10`) |
| Typecheck, read-only lint & production build | Baseline | **100% PASS** (`0` errors) | `maister-web` typecheck (`56.12s`, `7,123,082K` with `NODE_OPTIONS=--max-old-space-size=8192`), `supervisor`/`mcp`/`stand-connector` typecheck, read-only `eslint --quiet .`, `mcp build` (`942.3kb`, `15ms`) + stdio contract (`19` scopes), `maister-web build` (`2m29s`: compile `105s`, TS `37.4s`) |
| Unit & non-DB suites (local `darwin/arm64`) | Baseline | **100% PASS** (`0` failures) | `web test:unit` (`1,116/1,116` files, `10,765` tests, `82.08s`), `supervisor test:unit` (`60/60`, `611` tests), `mcp test:unit` (`6/6`, `1,177` tests, `1.27s`), `test:runtime`, `test:stage-ab-lane` (`77/77`), `test:external-collection` (`4/4`), `test:supervisor-onboarding` (`27/27`) |
| Supervisor, MCP, Stand Connector & Web PostgreSQL integration (local `darwin/arm64`) | Baseline | **100% PASS** (`0` failures, `0` leaks) | `supervisor test:integration` (`69/69`, `564` tests, `69.75s`) + `test:integration:ab` (`21/21`, `241` tests, `35.72s`); `mcp test:integration` (`2/2`, `53` tests); `stand-connector test:integration` (`9/9`); `web test:integration:ab` (`84/84`, `1,298` tests, `24m52s`); `web test:integration:external` (`39/39`, `550` tests, `53` IDs, `3m06s`); `38` targeted owning Web PostgreSQL suites (`17` domain-wide `236/236` + `21` promote/workbench/flow `247/247`) |
| Physical DB schema, `erd.dbml` & canonical SQL diff | 335 main tables / 354 runtime exports / 363 ERD tables | **0 SQL / 0 journal / 0 DBML / 0 canonical diff** | `drizzle-kit check` PASS, `db:erd --check` (`363` tables), `db:canonical-sql --check` (`340` files current over `541` main + `19` brain migrations), `schema.integration.test.ts` & `canonical-sql.integration.test.ts` PASS |
| Remaining unexecuted qualification boundary | — | Explicit Tier 2 remainder/E2E & Tier 3–6 hosted CI | Unexecuted locally: full `web test:integration:remainder` beyond the 38 targeted suites, `web test:integration:isolation`, Playwright E2E lanes (`test:e2e*`), Docker split-user / Stage D replica images (Tier 4), hosted Linux/Windows CI & Node 24 matrix (Tier 5), and live-provider `QL-*` suites (Tier 6). Matched `observe-tests.mjs` 3-run median query-count benchmarks were not captured on a clean `00487e595` baseline checkout; supervisor 3-run RSS variance (`4.41–4.78 GiB`, `0` leaks) is documented in `.ai-factory/patches/2026-12-25-01.12.md`. |

---

### Review verification on 2026-12-26

The local worktree includes the review fixes over `0baa69cba` on macOS arm64 with Node 26.13.1. The baseline is a separate clean checkout of `00487e595`. Both revisions ran discovery and execution through `scripts/test-inventory.mjs` as described in §5.2.

| Suite | Baseline passed / declared | Worktree passed / declared | Added identities | Replaced identities |
|---|---:|---:|---:|---:|
| Web unit | 10,714 / 10,714 | 10,767 / 10,767 | 54 | 1 |
| Supervisor unit | 603 / 603 | 612 / 612 | 9 | 0 |
| Supervisor integration | 563 / 563 | 565 / 565 | 2 | 0 |

Comparing multisets by file, project and structured title preserves repeated names. The one missing baseline title in `admission-incarnation-sites.test.ts` named `lib/agents/launch.ts`. Both `session-retained-turn.ts` and `session-consumer.ts` now run its unchanged shared allow-list assertion. Those two identities are included in the 54 additions. All 828 primary test IDs remain present. This ID check is separate from executing each requirement's owning suite.

The dependency scan covered 2,375 production TypeScript files under `web/lib`, `supervisor/src` and `runtime`, resolving relative imports, `@/`, re-exports and literal dynamic imports. No changed module belonged to a cycle wholly inside any of the ten domains. The Scratch directory's 16-module runtime cycle is gone. The largest cross-domain static runtime component fell from 221 to 220 modules. The largest component including dynamic imports remains 530. None of the seven Phase 5 leaves participates in either runtime graph's cycles or a pure type-only cycle. The mixed graph including type edges still has a 936-module component. Existing unrelated Agent cycles and cross-domain components remain in §10's scope.

The typed graph runner uses the execution-host database type internally and the existing HITL boundary type for form and review entrypoints. The legacy `runner-core.ts` public database alias remains outside the extraction. A schema AST check against `master` matched all 567 declarations after normalizing exports and type-only import syntax. Drizzle metadata and all 340 canonical SQL files passed their checks.

Across 27 selected Web integration files, 591 distinct cases passed after counting repeated suites once. These cover contested HITL decisions, addressed disposal, Flow repair and takeover, launch, reconciliation, Scratch redrive and worker startup. The first production boot overlapped a second test invocation rebuilding `.next` and failed before case execution. A fresh isolated build passed all 10 boot cases. Web and Supervisor typechecks and read-only lint passed. The contract, documentation and requirement validators, 77 Stage A/B harness tests and 10 Stage D contract tests passed. See the [review patch](../patches/2026-12-26-12.06.md) for the fault scenarios.

**Still open.** The remaining Web partitions and browser lanes, including Firefox, need verification for Tier 2. Full historical checkpoint evidence, comparable three-run resource measurements and transactional SQL counts are still missing. The additional locks and post-cascade transaction for safe disposal require measurement under §6. No Tier 3–6 result is inferred from these runs.

---

## 10. Residual Complexity & Deferred Architecture Register

This register records substantial functions, dependency clusters, and existing behavioral quirks that sit **outside** the R2 ten-module pure-refactoring scope so they remain visible for future engineering initiatives without expanding R2 delivery risk or modifying `ROADMAP.md`.

### 10.1 Large Production Functions Outside R2 Primary Scope (AST-Verified)

| Function | File & Lines | Function LOC | File LOC | Relation to R2 & Recommended Disposition |
|---|---|---:|---:|---|
| `createExecutionHostWssGateway` | `web/lib/execution-host/transports/wss-gateway.ts:218-2618` | 2,401 | 2,619 | High-priority post-R2 follow-up (WSS transport frame/relay/reconnect decomposition). Outside R2 scope. |
| `executeFlowLaunch` | `web/lib/services/runs.ts:621-2867` | 2,247 | 3,118 | Assess boundary compatibility with `flow-agent-launch.ts` alongside Phase 6; defer internal decomposition post-R2 to avoid coupling flow launch rewrite into Agent refactor. |
| `registerWorkspacePreparation` | `supervisor/src/workspace-prepare-api.ts:498-2163` | 1,666 | 2,164 | Preserve exact wiring & registration position in Phase 3 (`http-api.ts`); defer internal decomposition post-R2. |
| `createExecutionHosts` | `web/lib/execution-host/client.ts:502-1973` | 1,472 | 2,034 | Hub of both the 19-node `execution-host/` SCC and the 220-node static SCC; defer to R3 dependency architecture follow-up. |
| `runReconcileSweep` | `web/lib/reconcile.ts:1957-3283` | 1,327 | 3,284 | Phase 5 removes its dynamic import of `sharedAgentWorktreePath` and Phase 6 migrates its `finalizeAgentRun` call to `./finalization`; defer sweep decomposition to recovery architecture follow-up. |
| `promoteNextPending` | `web/lib/scheduler.ts:1001-2261` | 1,261 | 2,273 | Hub of the 220-node static SCC; Phase 5 breaks Cycle B (`scheduler -> launch-dispatch-claim -> launch`); defer scheduler decomposition to admission architecture follow-up. |
| `prepareAgentFinalization` | `web/lib/agents/finalization.ts:640-1875` | 1,236 | 2,003 | Reuse as canonical `finalizeAgentRun` owner in Phase 6 (`session-driver.ts` + prod callers); defer internal decomposition post-R2. |
| `resolveRouting` | `mcp/src/tools.ts:2313-3513` | 1,201 | 3,678 | Outside Web/Supervisor core scope; defer to dedicated MCP package decomposition follow-up. |

### 10.2 Pre-Existing Residual Dependency SCCs (R3 Dependency Architecture Scope)

- **220-file static runtime SCC** remaining in `web/lib/` after Phase 5 removes `web/lib/agents/launch.ts` (top hubs: `brain/knowledge-access.ts`, `brain/knowledge-run-disclosure.ts`, `tasks/launch-resolution.ts`, `brain/knowledge-restrictions.ts`, `execution-host/workspace-preparation.ts`, `agents/retry-guards.ts`, `scheduler.ts`, `runs/state-transitions.ts`, `tasks/launch-execution.ts`, `execution-host/index.ts`, `execution-host/client.ts`).
- **19-file static SCC** inside `web/lib/execution-host/` (`default-transport`, `prompt-owners`, `command-receipt`, `supervisor-client`).
- **7-file static SCC** inside `runtime/` (`execution-host-{project-binding,project-operation,reads,registration}`, `managed-remote`, `project-runner-probe`, `repository-read`).
- **Small pre-existing SCCs**: `web/lib/brain/injected-memory-read.ts` + `spaces/{conversations,proposals}.ts` (3 nodes); `web/lib/librarian/{reset,turn-recovery}.ts` (2 nodes); `supervisor/src/` 4-node workspace-source SCC and 2-node `prompt-confinement <-> runtime-objects` SCC.

### 10.3 Observed Non-Blocking Quirks & Deferred Optimizations (Explicitly Excluded From R2 Pure-Refactoring Commits)

1. **`failRuntimeObject`** uses the single-write update introduced in `4d7546880`. A missing intent returns `stream_corrupt` without degrading storage. Any failure while appending evidence rolls back and marks storage unavailable, including corruption of the event stream.
2. **`supervisor/src/host-state.ts#insertWorkspaceWait` (L3391)**: Preserved verbatim during pure Phase 4 extraction (`759bab009`); subsequently wrapped in `storage.write(...)` with RED -> GREEN test coverage in dedicated bugfix commit `4d7546880`.
3. **Addressed disposal** preserves the parking actor and transactional reservation from `4d7546880`. A Flow drop or discard reserves the claim, retires children and then rechecks ownership and authority before issuing a recoverable preservation command.
4. **`web/lib/services/hitl.ts#runAgentIdleResume` vs `claimAgentResumeSlot`**: Subtle capacity-check difference between idle permission resume and direct agent resume. Preserved verbatim in Phase 7; never unify without dedicated domain-contract review.
