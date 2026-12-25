# Implementation Plan: R4 — Web Refactoring, Domain Layer Separation and Remaining Architectural Consolidation

**Branch:** `web_refactoring_domain_separation` (planning only — no branch creation, production edits, or test edits performed)
**Created:** 2026-12-25
**Plan File:** `.ai-factory/plans/web_refactoring_domain_separation.md`

## Settings

- **Methodology:** **SDD-driven (Spec-Driven Development)** + **TDD (`SPEC → RED → GREEN → REFACTOR`)** grounded in SOLID, KISS, DRY, and `.ai-factory/rules/{base,frontend,backend,database}.md`. Every phase is anchored to governing API contracts (`docs/api/*`), DB schema/migration/canonical-SQL immutability guarantees, and System Analytics / Screen contracts (`docs/system-analytics/*`, `docs/screens/*`).
- **Testing:** yes — strict `SPEC → RED → GREEN → REFACTOR` workflow per task (failing contract/boundary/characterization test or architectural guard written FIRST → minimal SOLID extraction/fix to turn GREEN → cleanup refactor keeping all owning suites GREEN; isolated `RED → GREEN` commits for confirmed behavioral defects in Phase 13), with minimum test overlap and zero trivial tests (see Section 1.6).
- **Logging:** standard — preserve all existing structured `pino` logging, correlation fields (`runId`, `assignmentId`, `hitlRequestId`, `projectId`, `userId`, `commandId`), secret-redaction guarantees, and diagnostic capabilities; introduce additional structured `DEBUG`/`WARN` diagnostics only where justified by new boundaries or crash/recovery seams.
- **Docs:** yes — SDD spec updates land atomically with their owning phase (`C2`, `C10`, `C11`, `C17`, `C18`, `C21a`–`C21c`) and undergo full final reconciliation in Phase 14 (`C22`) validated by `pnpm validate:docs:all` and `pnpm validate:contracts`.
- **Mode:** Planning only. Do not begin implementation without explicit authorization.

## Roadmap Linkage

- **Milestone:** "none"
- **Rationale:** Skipped by user — R4 is an internal engineering consolidation initiative and must not modify `.ai-factory/ROADMAP.md` or create roadmap milestones.

---

## 1. Architectural Baseline & Preserved R2/R1 Foundations

This plan is grounded in an AST-level structural audit of **3,816 production source files** across `web/`, `supervisor/src/`, `runtime/`, and `mcp/src/` (excluding `__tests__`, `test-support`, `e2e`, `dist`, `.next`, `node_modules`) in the current checkout.

### 1.1. Completed Foundations Preserved Verbatim

R4 builds directly on — and does **not** repeat — the completed R1 test infrastructure stabilization and R2 ten-domain core decomposition (recorded in `.ai-factory/patches/2026-12-25-01.12.md`):

- **Test infrastructure:** Typed fixtures (`web/test-support/{execution-host-seed,graph-run-seed,agent-run-seed,specialist-assignment-seed,portfolio-seed,delegation-seed,scratch-operator,durable-flow-task}.ts`), ephemeral PostgreSQL + template cloning (`pg-container.ts`), real-supervisor and fault-proxy fixtures, `scripts/test-inventory.mjs`, `scripts/observe-tests.mjs`, `scripts/ci-test-receipt.mjs`, and `scripts/validate-requirement-coverage.mjs`.
- **R2 decomposed domains (158 files, max function 498 LOC, 0 `any` / `as unknown as` / `as never`):**
  - `web/lib/db/schema/` (23 acyclic domain modules behind `web/lib/db/schema.ts`, no `server-only` for Drizzle CLI compatibility)
  - `web/lib/worktree/` (12 modules behind `web/lib/worktree.ts`, strict full-cycle ESLint guarded)
  - `web/lib/agents/` (`admission*`, `session-*`, `launch*`, `prompt-builder`, `profile-mcp`, `flow-agent-launch`, `external-launch`, `retry-preparation`)
  - `web/lib/services/hitl/` (`agent-question`, `budget-breach`, `budget-restart`, `form-human`, `node-interrupt`, `permission`, `permission-idle-resume`, `plan-review`, `resume-slots`, `shared`, `types`)
  - `web/lib/flows/graph/runner/` (`admission`, `attempt-lifecycle`, `capabilities`, `graph-utils`, `hitl`, `node-action`, `output-repair-{loop,state,turn}`, `post-action`, `post-action-artifacts`, `terminal`, `transitions`, `types`)
  - `web/lib/scratch-runs/` (`project-launch*`, `message-append`, `message-steer`, `crash-and-retry`, `local-package-assistant`, `idle-resume`, `queued-dispatch`, `lifecycle-control`, `owned-create-dispatch`, `pending-recovery`, `question-facade`)
  - `web/lib/runs/promote/` (`addressed`, `merge-delivery`, `pull-request`, `queries`, `scratch`, `shared-tree`, `types`, `workspace-flow`)
  - `web/lib/workbench-lifecycle/` (`addressed-disposal`, `claims`, `context`, `deps`, `git-ops`, `orchestrator-cascade`, `policy`, `removal`, `stop`, `stop-dispose`, `types`)
  - `supervisor/src/http-api/` and `supervisor/src/host-state/` (strict full-cycle ESLint guarded)
- **Existing architectural guards preserved:** Split strict vs static-only `import-x/no-cycle` blocks in `web/eslint.config.mjs` and `supervisor/eslint.config.mjs`, `no-restricted-imports` fences for `@/lib/supervisor-client`, `croner`, `import-maintenance`, and `lib/librarian/**` (ADR-213), `CLIENT_NAMESPACES` scanner (`i18n-client-namespaces.test.ts`), `runtime-data-boundary-inventory.test.ts`, `admission-incarnation-sites.test.ts`, `diagnostics-freshness.test.ts`, `confidence-advisory.test.ts`, `b-scope-compliance.test.ts`, `color-tokens.test.ts`, and `metadata-auth.test.ts`.

**Reopen policy:** Previously refactored R2 modules are reopened **only** where strictly justified:
1. `web/lib/agents/finalization.ts` (`prepareAgentFinalization`, 1,236L) — explicitly in R4 backend scope.
2. Surgical import redirections in R2/adjacent files to eliminate remaining static cycles in Phase 9 (e.g., `takeSchedulerLock` from `@/lib/scheduler/lock`).
3. Bounded deferred technical debt investigations in Phase 13 (`supervisor/src/host-state/{runtime-files-and-objects,workspaces}.ts`, `web/lib/workbench-lifecycle/{stop-dispose,addressed-disposal}.ts`, `web/lib/services/hitl/{permission-idle-resume,resume-slots}.ts`).

### 1.2. Verified Baseline Metrics

| Metric | Verified Baseline (Current Checkout) |
| --- | --- |
| Production files scanned (`web`, `supervisor/src`, `runtime`, `mcp/src`) | 3,816 |
| Non-API presentation files referencing DB/Drizzle/schema | **82 total**: **16** direct SQL/Drizzle/tx/mutation (12 pages + 2 layouts + `project-agents-panel.tsx` + `account/actions.ts`), **45** `getDb()` forwarding-only, **21** type-only schema imports |
| Client-boundary anomalies (`"use client"` reaching `server-only`, `web/lib/db/`, or `web/lib/queries/`) | **0** (must remain 0) |
| Primary 10 Web UI files (LOC / largest fn LOC) | `runs/[runId]/layout.tsx` (3,263 / 2,684), `launch-popover.tsx` (2,970 / 2,218), `librarian-panel.tsx` (2,262 / 1,190), `node-side-form.tsx` (2,083 / 1,683), `hitl-decision-controls.tsx` (1,981 / 644), `scratch-launcher.tsx` (1,621 / 1,252), `run-transcript-history.tsx` (1,579 / 1,340), `run-hitl-response.tsx` (1,465 / 1,246), `local-package-editor.tsx` (1,371 / 1,105), `tasks/[number]/page.tsx` (1,334 / 1,163) |
| Adjacent high-risk Web UI modules (in R4 scope) | `automation-schedule-modal.tsx` (1,323 / 1,070), `scratch-conversation.tsx` (1,300 / 1,151), `use-space-discussion.ts` (1,222 / 1,054), `scratch-runs/[runId]/layout.tsx` (517 / 430) |
| Remaining 9 backend orchestrators (file LOC / largest fn LOC) | `wss-gateway.ts` (2,619 / 2,401), `services/runs.ts` (3,118 / 2,247), `workspace-prepare-api.ts` (2,164 / 1,666), `execution-host/client.ts` (2,034 / 1,472 + `bind` 1,304), `reconcile.ts` (3,290 / 1,327), `scheduler.ts` (2,273 / 1,261), `agents/finalization.ts` (2,003 / 1,236), `wss-read-relay.ts` (1,671 / 1,218), `mcp/src/tools.ts` (3,678 / 1,201) |
| Static runtime SCCs (non-type value imports/re-exports) | **8 SCCs** (259 total files): sizes **220**, **19**, **7**, **4**, **3**, **2**, **2**, **2** |
| Static + dynamic-import SCCs (214 statically resolvable `import()`) | **5 SCCs**: sizes **530**, **7**, **4**, **2**, **2** |
| Notable unsafe casts in R4 targets | `services/runs.ts` (14 `any`, 10 `as unknown as`, 5 `as never`), `reconcile.ts` (2 `any`, 8 `as unknown as`), `scheduler.ts` (2 `any`, 1 `as unknown as`), `agents/page.tsx` (5 `any`), `settings/page.tsx` (1 `any`), `settings-panel.tsx` (1 `any`), `node-side-form.tsx` (2 `as unknown as`), `run-transcript-history.tsx` (12 `!`) |
| Environment note in current worktree | `node_modules` is not yet installed in this worktree (`pnpm install --frozen-lockfile` is a Phase 1 prerequisite before running live validation commands; Node `v26.13.1` is active). |

### 1.3. Target Architecture & Layering Rules

```text
Next.js Page / Layout / Server Component / Client Component
  ↓  (route params, URL state, i18n, layout composition, user interaction)
Application Query / Application Service  (web/lib/queries/* or owning web/lib/<domain>/*)
  ↓  (use-case coordination, authorized DTO/read-model assembly, transaction orchestration)
Domain Rules & Policies                  (pure eligibility, RBAC/grant predicates, state transitions)
  ↓  (deterministic business decisions, validation, narrow leaf types)
Persistence & Infrastructure             (Drizzle/SQL, Git/worktree, execution-host transport, FS)
```

- **No generic CRUD repositories, no universal DAO, no DI frameworks, no new global state libraries.** Every extracted query/service lives in `web/lib/queries/` or the existing owning domain directory (`web/lib/specialist-assignments/`, `web/lib/spaces/`, `web/lib/users/`, `web/lib/brain/`, `web/lib/scratch-runs/`).
- **Client/Server boundary invariant:** Client components import only browser-safe helpers, pure types, `@/lib/errors-core`, and literal `useTranslations("<ns>")` covered by `web/i18n/client-namespaces.ts`. Zero `server-only`, DB, or secret imports may enter the client graph.
- **Compatibility facades:** Every public export path (`launch-popover.tsx`, `hitl-decision-controls.tsx`, `run-hitl-response.tsx`, `librarian-panel.tsx`, `use-space-discussion.ts`, `node-side-form.tsx`, `local-package-editor.tsx`, `scratch-launcher.tsx`, `scratch-conversation.tsx`, `run-transcript-history.tsx`, `automation-schedule-modal.tsx`, `wss-gateway.ts`, `wss-read-relay.ts`, `execution-host/client.ts`, `workspace-prepare-api.ts`, `services/runs.ts`, `scheduler.ts`, `reconcile.ts`, `agents/finalization.ts`, `mcp/src/tools.ts`) retains its supported exports via explicit re-exports without introducing facade cycles.

### 1.4. Disposition of Additional Large Candidates (Outside R4 Core Scope)

The AST audit identified additional production functions between 600–980 LOC. To keep R4 bounded and reviewable, their explicit disposition is:

| Function | File | Lines | Disposition |
| --- | --- | ---: | --- |
| `POST` | `web/app/api/v1/ext/runs/plan/route.ts` | 977 | **Deferred (R5 / External API pass)** — Route handler with tight OpenAPI/delegation contract; no direct UI/SCC coupling in R4. |
| `createAcpConnection` | `supervisor/src/acp-client.ts` | 940 | **Deferred (R5 / Supervisor protocol pass)** — Self-contained ACP JSON-RPC framing/transport state machine; already acyclic. |
| `ProjectBoardPage` | `web/app/(app)/projects/[slug]/page.tsx` | 881 | **Assessed in Phase 3/8 (adjacent read-only inspection only)** — Already uses `getDb()` forwarding only (zero direct SQL/Drizzle); only shared task/agent projections overlapping `TaskDetailPage` are deduplicated. |
| `CronScheduleBuilder` | `web/components/schedules/cron-schedule-builder.tsx` | 820 | **Preserve as-is (R4 reuses)** — Recently standardized under ADR-240 (`docs/screens/components.md`); zero DB access; reuse in Phase 5. |
| `applyWorkspaceEvidence` | `web/lib/execution-host/events/workspace-prepare-projector.ts` | 817 | **Deferred** — Event projector; touched only if Phase 9/10 requires leaf type extraction. |
| `ManagedRemotesControl` | `web/components/board/panels/managed-remotes-control.tsx` | 814 | **Deferred (R5)** — Single-panel settings control; not among primary UI targets. |
| `prepareOwnedScratchCreate` | `web/lib/scratch-runs/owned-create-dispatch.ts` | 806 | **Preserve (R2 domain)** — Owned create state machine; no R4 reopening needed. |
| `runNewSession` | `web/lib/flows/runner-agent.ts` | 782 | **Deferred (R5)** — Legacy/agent runner helper; acyclic with respect to R4 targets. |
| `validateGraphManifest` | `web/lib/config.ts` | 766 | **Deferred (R5)** — Self-contained manifest validator; already leaf-like. |
| `handleExt` / `POST` delegate | `web/lib/tokens/ext-handler.ts` (764) / `app/api/v1/ext/runs/delegate/route.ts` (753) | 764 / 753 | **Deferred (R5 / External API pass)** — Outside R4 Web UI + core orchestrator scope. |
| `AttachEditModal` / `ReviewPanel` / `RunContinuationActions` / `SpaceManagePanel` / `PackageFileNavigator` / `SchedulerJobEditModal` | `web/components/**` | 692–743 | **Deferred (R5)** — Tracked in final architectural register; R4 interacts with them only as stable consumers/children. |

### 1.5. SDD Governing Specifications — API Contracts, DB Migrations/Triggers & System Analytics

R4 is **Spec-Driven (SDD)**: no code change may violate or silently drift from MAIster's executable OpenAPI/AsyncAPI contracts, physical DB schema/migrations/canonical-SQL triggers, or System Analytics / Screen requirements. Where a refactoring moves implementation ownership or Phase 13 clarifies/remediates a defect, the owning spec is updated **before or atomically with** the code checkpoint (never left stale until Phase 14) and gated by `pnpm validate:docs` / `pnpm validate:contracts`.

#### 1.5.1. API Contracts Matrix (Zero Unapproved Wire Drift)

| API / Wire Contract (`docs/api/*` & `runtime/*`) | Governing R4 Phases | SDD Rule & Automated Verification |
| --- | --- | --- |
| `docs/api/web.openapi.yaml` | Phases 2, 3, 4, 5, 6, 7, 8, 11, 13 | Zero route path, HTTP method, status code, refusal `details.reason`, or response-schema changes in Phases 2–12. Phase 13 (`C21a`, `C21c`) brings `removeAddressedWorkbench` (`409 CONFLICT busy`) and `runAgentIdleResume` (`202` queued vs `503` offline) into exact conformance with the documented contract. Verified via `pnpm validate:contracts` + route integration suites. |
| `docs/api/supervisor.openapi.yaml` | Phases 2, 9a, 10b, 13 (`C21b`) | Preserves all 26 workspace-preparation routes under `supervisor/src/workspace-prepare/*`, `GET /diagnostics` freshness (`DIAG-01..12`), and `503 EXECUTOR_UNAVAILABLE { reason: "runtime_storage_unavailable" }` latch semantics. Verified via `pnpm validate:contracts` + `supervisor` integration suite. |
| `docs/api/execution-host-channel.openapi.yaml` & `docs/api/async/execution-host-channel.asyncapi.yaml` & `docs/api/async/execution-host-events.asyncapi.yaml` | Phases 9a, 9b, 10a, 10b | Preserves exact WSS/HTTPS command envelope, multi-window 25 MiB object transfer frames, ACK watermarks, and `RuntimeEventEnvelope` spine across `runtime/` leaf extractions and WSS gateway/read-relay decomposition. Verified via `pnpm test:runtime` + `pnpm validate:contracts`. |
| `docs/api/async/{web-runs,librarian-stream,space-discussions,attention-stream,supervisor-sse}.asyncapi.yaml` | Phases 4, 7a, 7b | Preserves pointer-only SSE frames (zero message bodies/secrets on stream), canonical decimal cursor strings, and single-EventSource ownership (`RunStreamProvider`, `THREAD_SYNC_EVENT`). Verified via `pnpm validate:contracts` + DOM/E2E stream tests. |
| `docs/api/external/operations.openapi.yaml` & `mcp/src/operation-manifest.ts` | Phase 12 (`C20`) | Exact bidirectional bijection between `TOOL_SPECS`, `TOOL_OP`, `TOOLSETS`, and OpenAPI paths/schemas/scopes (`EXTM-01..04`). Verified via `mcp/src/__tests__/tool-contract.test.ts`, `verify:stdio-contract`, and `pnpm validate:contracts`. |

#### 1.5.2. Database Schema, Migrations & Canonical SQL Triggers Contract (Zero Schema/Migration Drift)

Per Section 17 constraints and `.ai-factory/rules/database.md`, R4 introduces **zero physical database schema changes and zero new migrations** across all three persistence lineages:

1. **Main PostgreSQL Drizzle lineage** (`web/lib/db/schema.ts`, `web/lib/db/schema/*.ts`, `web/lib/db/migrations/`): Unchanged. Verified by `web/lib/db/__tests__/migration-journal-integrity.test.ts`, `pnpm --filter maister-web db:erd --check`, and `git diff web/lib/db/migrations/` = empty.
2. **Brain PostgreSQL lineage** (`web/lib/brain/schema.ts`, `web/lib/db/brain-migrations/`): Unchanged. Verified by `migration-journal-integrity.test.ts` (covers both `main` and `brain` journals) and `db:erd --check`.
3. **Supervisor private SQLite store** (`supervisor/src/host-state/schema.ts`, currently v31): Unchanged; Phase 13 `C21b` fixes runtime `storage.write` guard enforcement without altering SQLite schema version or tables.
4. **Canonical PostgreSQL SQL guard functions & triggers** (`web/lib/db/canonical/*.sql`, `_triggers.sql`): Unchanged AND explicitly respected by R4 implementations — specifically:
   - `require_addressed_workspace_disposal_receipt.sql` (`released.payload->>'claimId' = OLD.lifecycle_operation_attempt_id`) constrains Phase 13 `C21a` (`removeAddressedWorkbench` pre-cascade claim replay).
   - `guard_stage_d_host_debit` and `execution_host_slot_reservations` constraints govern Phase 13 `C21c` (`runAgentIdleResume` slot debit parity with `HPL-02`).
   - `runs_task_launch_*`, `settle_task_launch_for_terminal_run`, and `guard_execution_host_registry_writer` govern Phase 11a/11b (`services/runs`, `scheduler`, `reconcile`, `finalization`).
   - Verified via `web/lib/db/__tests__/canonical-sql.integration.test.ts` (`pnpm --filter maister-web db:canonical-sql --check`).

#### 1.5.3. System Analytics & Screen Contracts Ownership Matrix (R5 / R5a Compliant)

All updates to `docs/system-analytics/*` obey `docs/CLAUDE.md` R5 (7 required sections in order), R5a (**≤12 top-level bullets in `Expectations`** enforced by `scripts/validate-docs-indexes.mjs`), R6 (explicit `Implemented`/`Designed` status), R7 (cross-reference, never duplicate; keep directory `README.md` indexes exact), and R9 (surgical edits only).

| Owning Spec Document(s) | Governing Requirement IDs / Invariants | R4 Phases | Required SDD Action (Atomic Checkpoint) |
| --- | --- | --- | --- |
| `docs/architecture.md`, `.ai-factory/ARCHITECTURE.md`, `AGENTS.md`, `web/CLAUDE.md` | Presentation → Application Query → Domain → Persistence boundary; acyclic module boundaries | Phases 2–4, 9, 10, 11, 12, 14 | Document presentation-to-query rule + ESLint guard (`C2`/`C15`); update C4/component ownership tables (`C22`). |
| `docs/system-analytics/host-diagnostics.md` | `DIAG-01..12` (`fresh` vs `snapshot` call-site bijection) | Phases 2 (`C2`), 10b (`C17`), 11a (`C18`) | Update `Freshness classes` table & `Linked artifacts` atomically if any `diagnostics` call site moves. |
| `docs/system-analytics/client-messages.md` | `CMSG-01..08` (minimal `CLIENT_NAMESPACES`, direct `useTranslations` from `next-intl`) | Phases 4b–8 (`C6`–`C13`) | Preserve zero namespace inflation and direct literal `useTranslations` calls across all extracted client modules. |
| `docs/system-analytics/workbench-lifecycle.md`, `docs/system-analytics/workbench-git.md` | ADR-148/181/228 `viewerUserId` attribution, `workspaces → runs` lock order, `lifecycle_operation_*` claim fencing | Phase 13 (`C21a`) | **Spec-first (`Task 13.0a`):** Document `stopThenArchive`/`stopThenDrop` `viewerUserId` reload invariant and addressed pre-cascade claim replay boundary. |
| `docs/supervisor.md`, `docs/configuration.md` | Physical storage headroom guard (8 MiB / `available === false` / `ENOSPC` latch), `workspace-prepare/*` routes | Phases 10b (`C17`), 13 (`C21b`) | **Spec-first (`Task 13.0b`):** Clarify single non-nested `storage.write` envelope across all `host-state/*` mutators including `insertWorkspaceWait`; update route registrar map (`C17`/`C22`). |
| `docs/system-analytics/hitl.md`, `docs/system-analytics/execution-host-placement.md`, `docs/system-analytics/execution-host-stage-d-traceability.md` | `HPL-02` (host capacity + `SAVEPOINT` `reserveRunHostCapacity`), `EDGE-HPL-04/05`, HITL respond `503` offline / `202` queued / `409` refusal taxonomy | Phases 6, 13 (`C21c`) | **Spec-first (`Task 13.0c`):** Clarify `runAgentIdleResume` enforces `HPL-02` host-capacity & slot reservation while keeping HTTP `503` offline refusal; update traceability test citation if added; verify ≤12 Expectations bullets. |
| `docs/system-analytics/external-mcp-transport.md`, `docs/system-analytics/external-api-mcp-traceability.md` | `EXTM-01..04`, `EDGE-EXTM-01..04` | Phase 12 (`C20`) | Preserve exact stdio/HTTP contract; update `Linked artifacts` source paths (`C20`/`C22`). |
| `docs/system-analytics/{agents,mcp-management,specialist-runtime,specialist-assignments,tasks,task-clarifications,task-launch-admission,scheduler,reconciliation-gc,execution-hosts,execution-host-channel,execution-runtime-objects,flows,flow-studio,librarian-surface,space-discussions,scratch-runs,scratch-input-delivery,ai-output-repair,rework-session-selection,clipboard-image-paste,run-peek-navigation,run-peek-data}.md` & `docs/screens/**` | Domain expectations, edge cases, EN/RU screen controls, `data-testid` anchors | Phases 2–12, 14 | Verify every invariant before refactoring; update `Linked artifacts` source paths in owning checkpoints / `C22` without duplicating specs. |

### 1.6. TDD Protocol (`SPEC → RED → GREEN → REFACTOR`), Anti-Overlap Test Pyramid & Design Standards

Every implementation task in Phases 2–13 executes a disciplined **four-step SDD+TDD cycle**:

1. **SPEC (Contract First):** Read the governing system-analytics requirement IDs, API/DB/screen contract, and source-sensitive guards listed in the task. Update the spec first if the checkpoint includes a spec clarification (`Task 13.0a–c`, `host-diagnostics.md`).
2. **RED (Failing Verification First):** Before writing production refactoring/fix code, introduce the failing check that defines the target contract or architectural boundary:
   - *Extracted pure/query/domain module:* Write the targeted spec test importing the planned module/function and asserting required behavior + edge cases (fails **RED** because the new boundary or guard does not yet exist).
   - *Architectural boundary / ESLint guard:* Enable the new `no-restricted-imports` presentation-DB rule (`C2`–`C5`), strict `import-x/no-cycle` rule (`C14`–`C15`), or expanded static scanner (`confidence-advisory.test.ts` on `lib/scheduler/*`) FIRST — confirm it fails **RED** on current violations!
   - *Behavioral defect (Phase 13):* Write the deterministic failing test reproducing the exact violated spec invariant (`C21a`, `C21b`, `C21c`) — confirm **RED**!
3. **GREEN (Minimal Cohesive Implementation):** Perform the extraction, cycle cut, or bounded defect fix so the new RED test/guard AND every existing owning suite pass **GREEN** on the first run.
4. **REFACTOR (SOLID, KISS, DRY & Code Conventions):** Inside the green safety net, remove dead code (only after full-monorepo grep including `__tests__/` and `scripts/`), replace `any`/`as unknown as`/`as never`/`!` casts with strict types, eliminate sequential query waterfalls and duplicated predicates, and re-verify **GREEN**.

#### Anti-Overlap & Zero-Trivial-Tests Pyramid Policy

To maximize defect detection with minimum test overlap and **zero trivial tests**:

| Behavior Category | Single Owning Test Tier (Do NOT Duplicate Across Tiers) | Explicitly Forbidden Trivial Tests |
| --- | --- | --- |
| Pure transformations, decision tables, window/pagination math, schema coercers, DSL patchers, SQL fragment builders | **Focused Unit Test** (`*.test.ts`) | Trivial getter/setter tests, re-export existence tests, or mocking every helper to assert a wrapper delegates to `fn()`. |
| Authorization, `readBoard` vs `readRepoFiles`, Drizzle/SQL queries, query-count budgets, DB transactions, `FOR UPDATE` / `SAVEPOINT`, Postgres triggers, storage headroom | **Real-PostgreSQL / Real-SQLite Integration Test** (`*.integration.test.ts`, using `pg-container.ts` / `openHostState`, plus `vi.spyOn(pool, "query")` for deterministic query-count assertions) | Mocking Drizzle/SQL query builders to assert fake rows or query call order. |
| Interactive Client Component state machines, race/abort cancellation, keyboard/Escape/focus isolation, clipboard paste | **DOM Interaction Test** (`*.dom.test.ts` / `*.interaction.test.ts`) only where behavior is browser-independent | Snapshot dumps of entire JSX trees or testing HeroUI primitive styling already covered by `b-scope-compliance.test.ts`. |
| Next.js RSC hydration, layout persistence (`?file=`/`?wb=`), real SSE reconnect, responsive desktop/mobile, EN/RU rendering, multi-surface E2E journeys | **Existing Playwright E2E Suite** (`web/e2e/*.spec.ts`) | Duplicating full-page E2E flows in jsdom mocks. |
| API/AsyncAPI/MCP schemas, i18n namespaces, cycle freedom, presentation-DB isolation, DB migration/canonical-SQL immutability | **Static Contract / ESLint / AST Validators** (`validate:contracts`, `exec eslint --quiet`, `i18n-client-namespaces`, `tool-contract`, `migration-journal-integrity`) | Manual inspection claims in place of automated checks. |

#### SOLID, KISS, DRY & MAIster Code Convention Enforcement

- **Single Responsibility (SRP):** One clear owner per module — presentation renders authorized DTOs; query loaders assemble authorized read models; domain modules decide eligibility/transitions; persistence executes typed Drizzle/SQL. Never trade one 2,000L component for one 2,000L hook.
- **Open/Closed & Interface Segregation (OCP/ISP):** Narrow explicit prop/option interfaces; avoid mega context objects or boolean-mode flags selecting unrelated behaviors (`PersonalLibrarianPanel` vs `SpaceDiscussionLibrarianPanel` stay distinct).
- **Dependency Inversion (DIP) without DI bloat:** Pass narrow typed dependencies (`db?: ExecutionDb`, explicit callback guards) at real test/isolation seams — never introduce DI containers, service locators, or generic CRUD repositories.
- **KISS & DRY:** Deduplicate genuinely identical domain policies (`grant-eligibility-sql.ts`, `usePanelPresentation`, `claimAgentIdleSlotInTx`) while preserving legitimate domain differences (e.g., `runAgentIdleResume` HTTP `503` vs `claimAgentResumeSlot` background queue; Agent vs Flow admission).
- **MAIster Rules (`.ai-factory/rules/{base,frontend,backend,database}.md`):** Strict TypeScript (`// FIXME(any):` required for any unavoidable `any`), `MaisterError` (`errors-core.ts` client / `errors.ts` server), structured `pino` logs with zero leaked secrets/credentials/raw paths, `server-only` on all new server query/domain modules (never on `lib/db/schema/*`), direct literal `useTranslations` from `next-intl`, and `pnpm` scripts only.

---

## 2. Commit Plan (22 Independent Checkpoints)

Every commit checkpoint is independently buildable, typechecked, linted, and verified by its owning test suites, SDD contract checks, and DB/doc invariants. Structural refactoring commits (`refactor(...)`) are strictly separated from confirmed behavioral defect fixes (`fix(...)` in Phase 13).

| Checkpoint | Phase | Conventional Commit Subject | Primary Scope & SDD/TDD Gates |
| --- | --- | --- | --- |
| **C1** | Phase 1 | `docs(plan): record R4 structural, dependency, and performance baselines` | Baseline snapshots, DB/API contract checksums, `test:inventory`, `db:erd --check`, `canonical-sql` baseline (no production edits) |
| **C2** | Phase 2 | `refactor(web): extract server queries for agents, mcps, settings, and project agents` | Pilot DB separation (5 files) + **incremental ESLint presentation-DB guard** + `host-diagnostics.md` alignment + deterministic query-count tests |
| **C3** | Phase 3a | `refactor(web): extract specialist settings and assignment execution-summary queries` | `settings/specialists`, `specialist-assignments` + shared `grant-eligibility-sql.ts` (7-state RED→GREEN) + expand ESLint guard |
| **C4** | Phase 3b | `refactor(web): separate remaining presentation DB queries and transaction sites` | 7 pages, `TaskDetailPage` sections, `scratch-runs/[runId]/layout`, 6 forwarding Server Components + expand ESLint guard |
| **C5** | Phase 4a | `refactor(web): extract run detail server read models and review loaders` | `runs/[runId]/layout.tsx` loaders/review builders + parallel batching + pre-render TOCTOU grant recheck + lock `runs/[runId]/layout.tsx` in ESLint guard |
| **C6** | Phase 4b | `refactor(web): decompose RunDetailLayout presentation sections and inspector composition` | `runs/[runId]/layout.tsx` header/inspector/HITL/center/workbench RSC sections + `CMSG-01..08` + 6 Playwright E2E specs |
| **C7** | Phase 5a | `refactor(web): decompose LaunchPopover state, preview, runner binding, and submission` | `launch-popover.tsx` → `components/board/launch/*` + `b-scope-compliance` |
| **C8** | Phase 5b | `refactor(web): decompose ScratchLauncher and AutomationScheduleModal` | `scratch-launcher.tsx` → `scratch/launcher/*`; `automation-schedule-modal.tsx` → `schedules/automation-modal/*` + `color-tokens` |
| **C9** | Phase 6a | `refactor(web): decompose HitlDecisionControls schema views and decision cards` | `hitl-decision-controls.tsx` → `components/board/hitl/*` (hook-free RSC parity) |
| **C10** | Phase 6b | `refactor(web): decompose RunHitlResponse controller, stored view, and confirm dialogs` | `run-hitl-response.tsx` → `components/board/hitl/*` + `validate:contracts` (`web.openapi.yaml`) |
| **C11** | Phase 7a | `refactor(web): decompose LibrarianPanel and useSpaceDiscussion` | `librarian-panel.tsx` → `librarian/panel/*`; `use-space-discussion.ts` → `spaces/discussion/*` + atomic `b-scope-compliance`, `UT-LUI-08`, AsyncAPI checks |
| **C12** | Phase 7b | `refactor(web): decompose RunTranscriptHistory and ScratchConversation` | `run-transcript-history.tsx` → `runs/transcript-history/*` (RED→GREEN window-math tests); `scratch-conversation.tsx` → `scratch/conversation/*` |
| **C13** | Phase 8 | `refactor(web): decompose NodeSideForm and LocalPackageEditor` | `node-side-form.tsx` → `flows/node-form/*`; `local-package-editor.tsx` → `studio/local-editor/*` + atomic `color-tokens.test.ts` |
| **C14** | Phase 9a | `refactor(arch): eliminate runtime, supervisor, librarian, flow, and space static cycles` | All 6 smaller SCCs (`7, 4, 3, 2, 2, 2` → **0**) + strict `import-x/no-cycle` RED→GREEN guards + `validate:contracts` |
| **C15** | Phase 9b | `refactor(arch): eliminate execution-host SCC-19 and reduce web/lib SCC-220` | SCC-19 → **0**; SCC-220 → ≤87 files (Wave A+B) + two-tier presentation-DB ESLint guard + strict cycle guards + `docs/architecture.md` rule update |
| **C16** | Phase 10a | `refactor(execution-host): decompose WSS gateway and read relay transports` | `wss-gateway.ts` → `transports/wss-gateway/*`; `wss-read-relay.ts` → `transports/wss-read-relay/*` + `validate:contracts` |
| **C17** | Phase 10b | `refactor(execution-host,supervisor): decompose execution-host client and workspace preparation API` | `execution-host/client.ts` → `client/*`; `supervisor/src/workspace-prepare-api.ts` → `workspace-prepare/*` + atomic `diagnostics-freshness` & `host-diagnostics.md` + `validate:contracts` |
| **C18** | Phase 11a | `refactor(web): decompose executeFlowLaunch and promoteNextPending with strict Db typing` | `services/runs.ts` → `services/runs/*`; `scheduler.ts` → `scheduler/*` (0 `type Db = any`) + `confidence-advisory` recursive scan + `canonical-sql` / `migration-journal-integrity` gates |
| **C19** | Phase 11b | `refactor(web): decompose runReconcileSweep and prepareAgentFinalization` | `reconcile.ts` → `reconcile/*`; `agents/finalization.ts` → `agents/finalization/*` + `runtime-data-boundary-inventory` + `canonical-sql` gate |
| **C20** | Phase 12 | `refactor(mcp): decompose MCP tool specs, dispatch, and domain routing` | `mcp/src/tools.ts` → `mcp/src/{specs,routing}/*` + `mcp/eslint.config.mjs` cycle guard + `tool-contract`, `verify:stdio-contract`, `validate:contracts` |
| **C21a–c** | Phase 13 | Isolated `fix(workbench)`, `fix(supervisor)`, `fix(hitl)` commits | Spec-first system-analytics updates (`Tasks 13.0a–c`) + strict RED → GREEN fixes (`C21a` workbench, `C21b` supervisor storage, `C21c` HITL `HPL-02`) + DB trigger & contract gates |
| **C22** | Phase 14 | `docs(arch): reconcile R4 ownership docs, architectural guards, and final qualification` | Remaining docs updates (`pnpm validate:docs:all`), SOLID/KISS/DRY audit (`Task 14.5`), final AST/perf comparison, full qualification matrix |

---

## 3. Detailed Phase-by-Phase Implementation Plan

---

### Phase 1 — Structural and Behavioral Baseline

- **Objective:** Lock a reproducible pre-refactoring baseline for dependencies, structural metrics, DB presentation sites, public contracts, source-sensitive inventories, test suite collection, and performance/resource metrics on an installed checkout before touching any production code.
- **Current source-level findings:**
  - AST audit verified 3,816 production files, 8 static runtime SCCs (`[220, 19, 7, 4, 3, 2, 2, 2]`), 5 static+dynamic SCCs (`[530, 7, 4, 2, 2]`), 0 client-boundary leaks, and 82 non-API presentation files with DB/Drizzle/schema references (16 direct query/SQL/tx/mutation, 45 `getDb()` forwarding, 21 type-only schema imports).
  - Current worktree has no `node_modules` installed yet; `pnpm install --frozen-lockfile` must run first to establish live build/test/typecheck/inventory baselines.
  - Nine source-sensitive architectural guards pin exact file paths or line numbers that R4 will touch: `runtime-data-boundary-inventory.ts`, `admission-incarnation-sites.test.ts`, `diagnostics-freshness.test.ts`, `confidence-advisory.test.ts`, `i18n-client-namespaces.test.ts`, `b-scope-compliance.test.ts`, `color-tokens.test.ts`, `metadata-auth.test.ts`, and `panel.dom.test.ts` (`UT-LUI-08`).
- **Affected files and symbols:** Read-only baseline capture across `web/`, `supervisor/`, `mcp/`, `runtime/`, `scripts/`. Baseline evidence stored privately under a local scratch directory (never committed with private paths or machine details).
- **Existing / Target responsibilities:** Verification-only phase; establishes ground truth for every before/after comparison in Phase 14.
- **Proposed module/directory structure:** None created in repo; reusable AST baseline script kept in developer scratch or `scripts/` only if adopted in Phase 14.
- **Dependency changes:** None.
- **Public APIs to preserve:** Establish frozen export manifest for all 10+4 UI targets and 9 backend targets (from AST export scan).
- **UI and behavioral invariants:** Capture current `CLIENT_NAMESPACES` (70 entries), `b-scope-compliance.test.ts` exemptions, and Playwright/Vitest test title digests via `pnpm --silent test:inventory`.
- **Existing mechanisms to reuse:** `pnpm --silent test:inventory`, `scripts/observe-tests.mjs`, `scripts/ci-test-receipt.mjs`, `pnpm validate:requirements`, `pnpm validate:contracts`, `pnpm validate:docs:all`.
- **Dead code / duplication candidates catalogued in baseline:**
  - Unused exports flagged across targets (to be verified against dynamic imports, scripts, and external contracts before removal): `LaunchPopoverProps`, `draftStorageKey`/`attachableSubject` (verify test imports), `HooksFormLabels`/`DecideFormLabels`/`ConsensusFormLabels`, `CONSENSUS_TECHNICAL_CODES`/`ConsensusTechnicalCode`/`ReviewLoopInfo`/`HitlFormFieldView`/`BudgetBreachView`/`HookTripView`/`ConsensusHitlView`, `RunHitlResponseProps`, `LockSnapshot`, `AutomationScheduleMode`/`OneTimePreflightResult`/`AdminRecurringScheduleTarget`/`AutomationScheduleModalProps`, `SpaceDiscussionStreamState`/`spaceDiscussionDraftKey`/`UseSpaceDiscussionOptions`/`UseSpaceDiscussionResult`, `ClaimedRelayWindow`/`RelayWindowAckLease`, `ReserveRuntimeObjectOptions`/`UploadRuntimeObjectOptions`/`RuntimeObjectDeleteOptions`, `RunSyncAttemptDTO`, `EffectivePoolCap`/`scratchPreCreateReadySql`/`ScratchCapacityDecision`/`ReleaseSlotOnIdleOptions`/`_maxConcurrentRunsFromEnv`/`_sqlBuilder`, `ReconcileAction`/`ReconcileReason`/`ReconcileDecision`/`RunReconcileSweepOptions`, `PreparedAgentFinalization`, `isDelegationAdmissionTool`.
- **Explicit implementation tasks:**
  - [x] **Task 1.1:** Install frozen workspace dependencies (`pnpm install --frozen-lockfile`) and verify runtime (`pnpm runtime:check`). *Logging:* Record Node version (`v24.x` / `v26.x`), OS, arch, and checkout SHA in the private baseline receipt.
  - [x] **Task 1.2:** Capture Docker-free baseline checks and timings using `node scripts/observe-tests.mjs cold`: `pnpm validate:docs:all`, `pnpm validate:contracts`, `pnpm validate:requirements`, `pnpm test:runtime`, `pnpm test:stage-ab-lane`, `pnpm --filter maister-web exec eslint --quiet .`, `pnpm --filter @maister/supervisor exec eslint --quiet .`, `pnpm --filter @maister/mcp exec eslint --quiet .`, typecheck for `maister-web`, `@maister/supervisor`, `@maister/mcp`, `@maister/stand-connector`, `pnpm --filter maister-web build`, and unit suites (`maister-web`, `@maister/supervisor`, `@maister/mcp`). *Logging:* Retain observer JSON (`elapsedMs`, `peakTreeKiB`, `exitCode`) and `web/.next` client chunk sizes for Run detail, Board, Studio, Scratch, and Librarian routes.
  - [x] **Task 1.3:** Run `pnpm --silent test:inventory` and save the JSON baseline (owner map, primary requirement links, file counts) plus record any pre-existing failures or platform qualification boundaries (e.g. macOS vs Linux isolation driver, native install targets). *Logging:* Record SHA, cache state (`cold`/`warm`), and worker limits (`MAISTER_TEST_MAX_WORKERS`).
  - [x] **Task 1.4:** Capture targeted database query counts and SSR latency baseline for the pilot routes (`/agents`, `/mcps`, `/settings`, `/runs/[runId]`, `/projects/[slug]/tasks/[number]`, `/specialist-assignments/[assignmentId]`) under local test PostgreSQL using deterministic `vi.spyOn(pool, "query")` instrumentation, plus confirm Vitest/Playwright witness mappings for every R4 target. *Logging:* No production code changes; record exact query counts per route in the private baseline receipt.
  - [x] **Task 1.5 (SDD Contract & DB Immutability Baseline):** Run `pnpm --filter maister-web db:erd --check`, `pnpm --filter maister-web test:unit lib/db/__tests__/migration-journal-integrity.test.ts`, and `pnpm --filter maister-web test:integration lib/db/__tests__/canonical-sql.integration.test.ts` (under Docker Postgres), and record SHA-256 digests of `docs/api/**/*.yaml`, `web/lib/db/migrations/**`, `web/lib/db/brain-migrations/**`, and `web/lib/db/canonical/**` to lock the zero-schema-drift / zero-wire-drift SDD baseline. *Logging:* Record digests and exit codes in the private baseline receipt.
- **Transaction and side-effect boundaries:** Read-only baseline execution.
- **Regression witnesses:** All Docker-free checks + `pnpm --silent test:inventory` + DB migration/canonical-SQL/ERD checks.
- **Required characterization coverage:** None added in Phase 1 (deferred to the phase owning each extraction via `SPEC → RED → GREEN → REFACTOR`).
- **Exact validation commands:**
  - `pnpm runtime:check`
  - `pnpm --silent test:inventory`
  - `pnpm validate:requirements`
  - `pnpm validate:contracts`
  - `pnpm validate:docs:all`
  - `pnpm --filter maister-web db:erd --check`
  - `pnpm --filter maister-web test:unit lib/db/__tests__/migration-journal-integrity.test.ts`
  - `pnpm --filter maister-web test:integration lib/db/__tests__/canonical-sql.integration.test.ts`
  - `pnpm test:runtime`
  - `pnpm test:stage-ab-lane`
  - `pnpm --filter maister-web exec eslint --quiet .`
  - `pnpm --filter @maister/supervisor exec eslint --quiet .`
  - `pnpm --filter @maister/mcp exec eslint --quiet .`
  - `pnpm --filter maister-web typecheck`
  - `pnpm --filter @maister/supervisor typecheck`
  - `pnpm --filter @maister/mcp typecheck`
  - `pnpm --filter maister-web test:unit`
  - `pnpm --filter @maister/supervisor test:unit`
  - `pnpm --filter @maister/mcp test:unit`
  - `pnpm --filter maister-web build`
- **Measurable acceptance criteria:** Baseline receipt records exact elapsed time, peak RSS (`peakTreeKiB`), build bundle metrics, exact test case counts, 0 unexpected failures, and frozen export/SCC tables.
- **Resource and performance checks:** Establish baseline thresholds (no >10% regression in typecheck/build duration or peak memory, 0 additional DB queries on extracted pages, no client JS size increase on refactored routes).
- **Risks & Rollback:** Risk of unattributed noise on a loaded host; mitigate by running `observe-tests.mjs` serially (`MAISTER_MAX_CONCURRENT_HEAVY_CHECKS=1`). Rollback: N/A (no code edits).
- **Commit checkpoint:** **C1** (optional baseline note if tracked, otherwise private evidence only).

---

### Phase 2 — Server-Side Query Extraction Pilot

- **Objective:** Establish the canonical MAIster presentation-to-query architecture on five bounded, low-to-medium-risk targets (`agents`, `mcps`, `settings`, `ProjectAgentsPanel`, and `account/actions.ts`), proving zero query regressions via deterministic pool query-count assertions, strict TypeScript DTOs (eliminating `any` casts), preserved authorization/diagnostics freshness, and an active ESLint presentation-DB guard before tackling complex screens.
- **Governing Specs (SDD):**
  - *System Analytics:* `docs/system-analytics/agents.md`, `docs/system-analytics/mcp-management.md`, `docs/system-analytics/host-diagnostics.md` (`DIAG-11`), `docs/system-analytics/instance-config.md`, `docs/system-analytics/identity-access.md` (`readBoard` vs `readRepoFiles`).
  - *Screens:* `docs/screens/mcps.md`, `docs/screens/settings.md`, `docs/screens/projects/settings.md`.
  - *API / DB:* Zero OpenAPI/schema/migration changes; `account/actions.ts` server-action signature preserved verbatim.
- **TDD Workflow (`SPEC → RED → GREEN → REFACTOR`) & Edge-Case Matrix:**
  1. **RED:** Write failing DB-backed integration specs (`web/lib/queries/__tests__/pilot-views.integration.test.ts` + `project-agents-view.integration.test.ts`) asserting: (a) `loadPlatformAgentsCatalogView` excludes archived projects in SQL and returns strict typed DTOs (`queryCount ≤ 2`); (b) `listPlatformMcpServersWithUsage` counts distinct active `project_id` where `kind='mcp' AND source='platform' AND disabled_at IS NULL` and excludes disabled/project-sourced rows (`queryCount ≤ 2`); (c) `loadProjectAgentsPanelData` with `canReadRepoFiles: false` omits `requestAtLaunch`/`assignmentReview` and never invokes `readDivergentAgentIds`, while `canReadRepoFiles: true` returns divergence + schedule fields in parallel; (d) `updateOwnProfileName` trims/persists only the authenticated `userId` row; AND add the scoped `no-restricted-imports` ESLint rule on these 5 pilot files FIRST (confirm **RED** against current direct imports).
  2. **GREEN:** Extract the 4 server-only query modules + `updateOwnProfileName`, wire the 5 presentation files, and turn both the new integration specs and ESLint guard **GREEN**.
  3. **REFACTOR:** Eliminate all 17+ unsafe casts (`any`, `as unknown as`, `as string`/`as Date`), verify SOLID/KISS/DRY (no redundant pass-through wrappers, `"server-only"` on new query files, `host-diagnostics.md` updated atomically if `getFreshPlatformDiagnostics` moves), and re-verify **GREEN**.
- **Current source-level findings:**
  1. `web/app/(app)/agents/page.tsx` (74L): Inline `loadAgentsView()` (`L42-74`) uses `const db = getDb() as any`, runs `db.select().from(agents)` and `db.select().from(projects)` with 4 `row: any` callbacks, and filters `!row.archivedAt` in JS instead of SQL `isNull(projects.archivedAt)`.
  2. `web/app/(app)/mcps/page.tsx` (78L): Casts `getDb() as unknown as NodePgDatabase<typeof schema>` (`L26`), selects 14 columns from `platformMcpServers` (`L27-45`), and runs raw `db.execute(sql\`SELECT capability_ref_id AS id, count(DISTINCT project_id)::text AS n FROM capability_records WHERE kind = 'mcp' AND source = 'platform' AND disabled_at IS NULL GROUP BY capability_ref_id\`)` (`L49-56`). Note `web/lib/queries/platform-mcp-catalog.ts` already exists for Studio MCP template catalog reads (different projection, without readiness/usage).
  3. `web/app/(app)/settings/page.tsx` (288L): Inline `loadPlatformRuntimeView()` (`L243-288`) uses `const db = getDb() as any`, calls `reconcilePlatformRunners({ db, diagnostics })`, selects `platformAcpRunners` and `platformRuntimeSettings`, and reads `getBrainSettings(db)` + `readMemoryAuthoringSettings(db)`. **Critical source-sensitive guard:** `web/lib/execution-host/__tests__/diagnostics-freshness.test.ts` pins `"app/(app)/settings/page.tsx": "fresh"` in `FRESHNESS_CLASSES` (exact bijection!).
  4. `web/components/agents/project-agents-panel.tsx` (155L): Server Component directly executes `getDb().select({ id: flows.flowRefId, label: flows.flowRefId }).from(flows).where(eq(flows.projectId, projectId))` (`L70-73`), calls `readDivergentAgentIds(getDb(), projectId, ...)`, and casts 10+ row fields (`as string`, `as Date`, `as boolean`, `as AgentConfigParam[]`). Note `canReadRepoFiles` gates both `readDivergentAgentIds` and redaction of `requestAtLaunch` / `assignmentReview` on schedules (`L115-123`).
  5. `web/app/(app)/account/actions.ts` (169L): `updateProfile` (`L55-76`) directly executes `await db().update(users).set({ name: parsed.data.name }).where(eq(users.id, user.id))` right alongside `changeOwnLocalPassword` from `@/lib/users`, while `db()` wraps `getDb()` solely for that single update!
- **Affected files and symbols:**
  - `web/app/(app)/agents/page.tsx` (`loadAgentsView`, `AgentsPage`)
  - `web/app/(app)/mcps/page.tsx` (`McpsPage`)
  - `web/app/(app)/settings/page.tsx` (`loadPlatformRuntimeView`, `SettingsPage`)
  - `web/components/agents/project-agents-panel.tsx` (`ProjectAgentsPanel`, `toRecommendedView`)
  - `web/app/(app)/account/actions.ts` (`updateProfile`, `db`)
  - `web/lib/users.ts` (add `updateOwnProfileName`)
  - `web/lib/execution-host/__tests__/diagnostics-freshness.test.ts` (if `getFreshPlatformDiagnostics` moves; or keep `getFreshPlatformDiagnostics()` in `settings/page.tsx` or move and update `FRESHNESS_CLASSES` atomically)
- **Existing vs target responsibilities:**
  - *Existing:* Pages/components construct Drizzle queries, raw SQL, `getDb() as any` casts, and row-to-DTO projections inline.
  - *Target:* Pages/components parse params/session/role, invoke a single typed query/service function from `web/lib/queries/*` or owning domain module, and render localized JSX. Zero `drizzle-orm` or `@/lib/db/schema` value imports remain in these 5 files.
- **Proposed module and directory structure:**
  - `web/lib/queries/platform-agents.ts` (new, `"server-only"`) — `PlatformAgentsCatalogView`, `loadPlatformAgentsCatalogView(db?)`
  - `web/lib/queries/platform-mcp-servers.ts` (new, `"server-only"`) — `PlatformMcpServerWithUsage`, `listPlatformMcpServersWithUsage(db?)` (shares table contract with `platform-mcp-catalog.ts` without conflating Studio template projection vs Admin management projection)
  - `web/lib/queries/platform-settings.ts` (new, `"server-only"`) — `PlatformRuntimeSettingsView`, `loadPlatformRuntimeSettingsView(diagnostics, db?)`
  - `web/lib/agents/project-agents-view.ts` (new, `"server-only"`) — `ProjectAgentsPanelData`, `loadProjectAgentsPanelData({ projectId, canReadRepoFiles, mcpRequirements, agentId }, db?)`
  - `web/lib/users.ts` (existing owner) — add `updateOwnProfileName(userId: string, name: string, db?)`
- **Dependency changes:** Pages/components drop direct `@/lib/db/schema`, `drizzle-orm`, and `@/lib/db/client` imports (except where passing optional `db` is omitted in favor of default `getDb()` inside the query owner). All 4 new query files sit strictly in the acyclic query layer (add to strict ESLint cycle block in Phase 9/2).
- **Public APIs to preserve:**
  - `AgentsPage`, `McpsPage`, `SettingsPage`, `generateMetadata` exports (`metadata-auth.test.ts`)
  - `ProjectAgentsPanel` props signature and rendered `AgentsAttachPanel` props
  - `updateProfile`, `updateAccountPassword`, `signOutUser`, `AccountProfileState`, `AccountPasswordState` in `web/app/(app)/account/actions.ts`
  - `McpServerRow` and `AgentsPanel` prop DTO shapes (serialized ISO strings, zero raw DB rows)
- **UI and behavioral invariants:**
  - `AgentsPage`: non-admin renders `t("forbidden")` without running any DB queries; archived projects excluded.
  - `McpsPage`: `requireGlobalRole("admin")` runs BEFORE any query; `usedByCount` counts distinct `project_id` where `kind='mcp' AND source='platform' AND disabled_at IS NULL`.
  - `SettingsPage`: `personalHosts` still loads for any active user; `reconcilePlatformRunners` still runs before reading `platformAcpRunners` using fresh diagnostics (`DIAG-11`).
  - `ProjectAgentsPanel`: `canReadRepoFiles === false` MUST skip `readDivergentAgentIds` and MUST strip `requestAtLaunch` and `assignmentReview` from schedules (`readBoard` vs `readRepoFiles`).
  - `account/actions.ts`: `updateProfile` preserves `requireActiveSession()`, Zod `1..120` trim validation, `log.info({ userId }, "profile updated")`, and `revalidatePath("/account")` + `revalidatePath("/")`.
- **Existing mechanisms to reuse:** `reviewedProjectAgents` (`web/lib/agents/project-links.ts`), `readDivergentAgentIds` (`web/lib/agents/project-instance-profile.ts`), `reconcilePlatformRunners`, `getBrainSettings`, `readMemoryAuthoringSettings`, `integritySettingsPageView`, `librarianSettingsView`, `agentDefinitionArtifactPath`, `web/lib/users.ts`.
- **Dead code & duplication candidates:** Remove 5 `any` casts in `agents/page.tsx`, 1 `as unknown as` in `mcps/page.tsx`, 1 `any` in `settings/page.tsx`, 10+ unsafe `as` casts in `project-agents-panel.tsx`, and the single-use `db()` helper in `account/actions.ts`. Replace JS `.filter((row) => !row.archivedAt)` in `agents/page.tsx` with SQL `isNull(projects.archivedAt)`.
- **Explicit implementation tasks (with Symbol → Destination & Logging):**
  - [ ] **Task 2.1:** Extract `loadAgentsView` (`web/app/(app)/agents/page.tsx:42-74`) → `loadPlatformAgentsCatalogView` in `web/lib/queries/platform-agents.ts` (preserving `AgentsPage` entry point; consumer: `agents/page.tsx`). Use typed Drizzle queries with `isNull(projects.archivedAt)` and explicit column selection; eliminate all `any`. *Logging:* Preserve existing behavior; no extra render-path INFO logs (optional `DEBUG` log only on query failure). *Verification:* New unit/integration characterization test + `b-scope-compliance.test.ts` + `agents/page.tsx` contract.
  - [ ] **Task 2.2:** Extract MCP server + usage aggregation (`web/app/(app)/mcps/page.tsx:26-62`) → `listPlatformMcpServersWithUsage` in `web/lib/queries/platform-mcp-servers.ts` (preserving `McpsPage`; consumer: `mcps/page.tsx`). Use typed `getDb()`, keep `requireGlobalRole("admin")` in page before query call, and validate `usedByCount` aggregation. *Logging:* None added on hot read path. *Verification:* `web/e2e/mcps.spec.ts` + new query integration test proving `disabled_at IS NULL` distinct project count.
  - [ ] **Task 2.3:** Extract `loadPlatformRuntimeView` (`web/app/(app)/settings/page.tsx:243-288`) → `loadPlatformRuntimeSettingsView` in `web/lib/queries/platform-settings.ts` (preserving `SettingsPage`; keep `getFreshPlatformDiagnostics()` in `settings/page.tsx` OR move it and atomically update BOTH `FRESHNESS_CLASSES` in `diagnostics-freshness.test.ts` AND the `Freshness classes` table in `docs/system-analytics/host-diagnostics.md`!). Eliminate `getDb() as any`. *Logging:* Preserve `reconcilePlatformRunners` structured logs. *Verification:* `web/app/(app)/settings/__tests__/page-contract.test.ts`, `diagnostics-freshness.test.ts`, `pnpm validate:docs`.
  - [ ] **Task 2.4:** Extract `ProjectAgentsPanel` data assembly (`web/components/agents/project-agents-panel.tsx:18-135`, `toRecommendedView`, `flows` query, `readDivergentAgentIds`, `effectiveMcpsFor`, `canReadRepoFiles` redaction) → `loadProjectAgentsPanelData` in `web/lib/agents/project-agents-view.ts` (preserving `ProjectAgentsPanel` props and rendering). Run `reviewedProjectAgents` and `flows` query in `Promise.all` (eliminating sequential waterfall). *Logging:* None added on render path. *Verification:* `web/lib/agents/__tests__/project-links.integration.test.ts` + new RED→GREEN integration test asserting `canReadRepoFiles: false` omits `requestAtLaunch`, `assignmentReview`, and `readDivergentAgentIds` and counts pool queries.
  - [ ] **Task 2.5:** Extract `users` update in `updateProfile` (`web/app/(app)/account/actions.ts:68-71`) → `updateOwnProfileName(userId, name)` in `web/lib/users.ts` (preserving `updateProfile` server action signature, validation, revalidation, and `log.info({ userId: user.id }, "profile updated")`). Remove `@/lib/db/client`, `@/lib/db/schema`, and `drizzle-orm` from `account/actions.ts`. *Logging:* Keep existing `log.info` in `account/actions.ts`; log user update failure at `ERROR` if DB write rejects. *Verification:* `web/components/account/__tests__/profile-form.dom.test.ts`, `password-form.dom.test.ts`, `sign-out-action.test.ts`.
  - [ ] **Task 2.6 (Incremental ESLint Guard — RED → GREEN):** Add a scoped `no-restricted-imports` rule block in `web/eslint.config.mjs` targeting the 5 pilot presentation files (forbidding `drizzle-orm`, `drizzle-orm/*`, `@/lib/db/client`, and non-type value imports from `@/lib/db/schema` while permitting `import type` from `@/lib/db/schema`), AND add the 4 new `web/lib/queries/*` + `web/lib/agents/project-agents-view.ts` files to strict `import-x/no-cycle`. Update `docs/architecture.md` / `.ai-factory/ARCHITECTURE.md` to record the presentation-to-query boundary rule. *Logging:* Config/docs only. *Verification:* `pnpm --filter maister-web exec eslint --quiet .` + `pnpm validate:docs`.
- **Transaction and side-effect boundaries:** `reconcilePlatformRunners` write side-effect remains explicit inside `loadPlatformRuntimeSettingsView` (same ordering: before `platformAcpRunners` select). `updateOwnProfileName` owns its single-row update.
- **Regression witnesses:** `web/app/(app)/settings/__tests__/page-contract.test.ts`, `web/lib/execution-host/__tests__/diagnostics-freshness.test.ts`, `web/lib/agents/__tests__/project-links.integration.test.ts`, `web/components/account/__tests__/{profile-form,password-form}.dom.test.ts`, `web/app/(app)/account/__tests__/sign-out-action.test.ts`, `web/components/ui/__tests__/b-scope-compliance.test.ts`, `web/e2e/mcps.spec.ts`.
- **Required characterization coverage (TDD RED → GREEN):** Add real-Postgres integration tests (`pilot-views.integration.test.ts`, `project-agents-view.integration.test.ts`) using `vi.spyOn(pool, "query")` to assert exact query counts, SQL archived-project exclusion, `usedByCount` distinct active project filter, and `canReadRepoFiles: false` schedule redaction + divergence skip.
- **Exact validation commands:**
  - `pnpm --filter maister-web typecheck`
  - `pnpm --filter maister-web exec eslint --quiet .`
  - `pnpm validate:docs`
  - `pnpm --filter maister-web test:unit app/\(app\)/settings/__tests__/page-contract.test.ts lib/execution-host/__tests__/diagnostics-freshness.test.ts components/ui/__tests__/b-scope-compliance.test.ts components/account/__tests__/profile-form.dom.test.ts app/\(app\)/account/__tests__/sign-out-action.test.ts`
  - `pnpm --filter maister-web test:integration lib/agents/__tests__/project-links.integration.test.ts lib/queries/__tests__/pilot-views.integration.test.ts lib/agents/__tests__/project-agents-view.integration.test.ts`
- **Measurable acceptance criteria:** 0 direct `drizzle-orm` / `@/lib/db/schema` value / `getDb()` calls in the 5 pilot files (enforced by ESLint); 0 `any` / `as unknown as` in the 5 files and 4 new modules; deterministic pool query counts ≤ baseline (`agents/page.tsx` filters archived projects in SQL; `ProjectAgentsPanel` parallelizes `flows` + `reviewedProjectAgents`); `diagnostics-freshness.test.ts` and `pnpm validate:docs` green.
- **Resource and performance checks:** Verify no additional queries on `/agents`, `/mcps`, `/settings`, `/projects/[slug]?tab=settings`.
- **Risks & Rollback:** Risk of breaking `diagnostics-freshness.test.ts` exact file bijection or `ProjectAgentsPanel` `readRepoFiles` redaction. Mitigate by keeping `getFreshPlatformDiagnostics()` call site explicitly registered and adding the redaction test before extracting. Rollback: single revert of **C2**.
- **Dependencies:** Phase 1.
- **Commit checkpoint:** **C2** (`refactor(web): extract server queries for agents, mcps, settings, and project agents`).

---

### Phase 3 — Remaining Web Persistence Separation

Split into two independently verifiable subphases: **3a** (Company Specialists & Specialist Assignments — highest SQL/policy density) and **3b** (Remaining 7 pages + Scratch layout + Server Component forwarding audit).

#### Phase 3a — Company Specialists Settings & Specialist Assignment Execution Summary

- **Objective:** Remove all hand-rolled raw SQL and inline transactions from `web/app/(app)/settings/specialists/page.tsx` and `web/app/(app)/specialist-assignments/[assignmentId]/page.tsx`, and unify the duplicated execution-host company/project grant + active offer SQL predicate with its domain owner under `web/lib/execution-host/`.
- **Governing Specs (SDD):** `docs/system-analytics/specialist-runtime.md`, `docs/system-analytics/specialist-assignments.md`, `docs/system-analytics/remote-operational-company.md`, `docs/system-analytics/execution-host-enrollment.md`, `docs/screens/settings-specialists.md`, `docs/screens/specialist-assignments.md`. Zero DB schema/migration or OpenAPI changes.
- **TDD (`SPEC → RED → GREEN → REFACTOR`) & Edge-Case Matrix:**
  1. **RED:** Write failing real-Postgres integration test (`web/lib/execution-host/__tests__/grant-eligibility-sql.integration.test.ts`) verifying all 7 grant/offer states (active grant, revoked grant, missing grant, withdrawn offer, offer revision mismatch, inactive owner user, retired host, plus `local_direct`/project-owned `null` grant status) AND verifying `loadCompanySpecialistsSettingsView` returns `[]` (never 404) when `targets:read` throws `UNAUTHORIZED` while `CONFIG`/`PRECONDITION` still surface unavailable; expand `web/eslint.config.mjs` presentation-DB guard to `settings/specialists/page.tsx` and `specialist-assignments/[assignmentId]/page.tsx` FIRST (**RED**).
  2. **GREEN:** Implement `grant-eligibility-sql.ts`, `settings-view.ts`, `detail-page-view.ts`, rewire both pages and `company-bindings.ts`/`project-bindings.ts` to share the single SQL predicate (DRY), turning tests + ESLint guard **GREEN**.
  3. **REFACTOR:** Eliminate duplicated company grant `EXISTS` SQL, verify `vi.spyOn(pool, "query")` query count ≤ baseline, and add new modules to strict `import-x/no-cycle`.
- **Current source-level findings:**
  1. `web/app/(app)/settings/specialists/page.tsx` (433L): Contains 4 inline DB/transaction helpers (`readSettings` L287–356, `readSelectedBinding` L358–377, `readInspectionComponents` L379–404, `readInspectionSchedules` L406–433) with raw SQL against `company_flow_bindings`, `company_specialist_bindings`, `stand_targets JOIN stand_components`, and `agent_schedules`, each guarded by `authorizeCompanyUserAction` inside `db.transaction(...)`.
  2. `web/app/(app)/specialist-assignments/[assignmentId]/page.tsx` (777L): `readAssignmentPage` (`L517-777`) coordinates 16+ domain calls AND embeds an **85-line raw SQL query** (`L624-715`) querying `runs LEFT JOIN execution_assignments LEFT JOIN execution_hosts LEFT JOIN execution_host_enrollments LEFT JOIN users` with inline `EXISTS` checks over `execution_host_company_grants`, `execution_host_company_offers`, `execution_host_project_grants`, and `execution_host_project_offers`. Notably, the exact company grant+offer `EXISTS` subquery is **copy-pasted verbatim twice** inside the same SQL statement (`L632-653` and `L680-701`), and overlaps the canonical grant/offer eligibility rules in `web/lib/execution-host/company-bindings.ts` (`L275, L341`) and `web/lib/execution-host/project-bindings.ts` (`L153, L211`)! Also `inputAttachments` (`L97-101`) is fetched separately in JSX render instead of inside the page query loader.
- **Affected files and symbols:**
  - `web/app/(app)/settings/specialists/page.tsx` (`readSettings`, `readSelectedBinding`, `readInspectionComponents`, `readInspectionSchedules`)
  - `web/app/(app)/specialist-assignments/[assignmentId]/page.tsx` (`readAssignmentPage`, raw execution-summary SQL)
  - `web/lib/specialist-assignments/workspace-view.ts` (existing read-model owner)
  - `web/lib/execution-host/grant-eligibility-sql.ts` (new pure Drizzle SQL fragment helper shared by `company-bindings.ts`, `project-bindings.ts`, and assignment execution summary)
- **Proposed module and directory structure:**
  - `web/lib/execution-host/grant-eligibility-sql.ts` — `activeCompanyHostGrantExistsSql(...)`, `activeProjectHostGrantExistsSql(...)` (single canonical SQL predicate for non-retired host + unrevoked enrollment + active owner user + non-withdrawn matching offer revision)
  - `web/lib/specialist-assignments/settings-view.ts` — `loadCompanySpecialistsSettingsView(userId, query, db?)` (consolidates `readSettings`, `readSelectedBinding`, `readInspectionComponents`, `readInspectionSchedules`, and inspector filtering)
  - `web/lib/specialist-assignments/detail-page-view.ts` (or added to `workspace-view.ts`) — `loadSpecialistAssignmentDetailView(userId, assignmentId, workCursor, db?)` + `readAssignmentExecutionSummary(db, { runId, owner })`
- **Dependency changes:** Both pages drop `drizzle-orm`, `sql`, and `@/lib/db/client`. `grant-eligibility-sql.ts` is a zero-cycle leaf importing only `drizzle-orm` (and schema types/tables if needed).
- **Public APIs to preserve:** `SpecialistsSettings`, `SpecialistAssignmentPage`, `generateMetadata` (`metadata-auth.test.ts`), `AssignmentExecutionSummaryCard` input contract.
- **UI and behavioral invariants:**
  - `settings/specialists`: `CONFIG`/`UNAUTHORIZED`/`PRECONDITION` → `notFound()`; missing `binding` → `notFound()`; `targets:read` `UNAUTHORIZED` degrades gracefully to `[]` for inspection schedules/components (does NOT 404 the whole settings page!).
  - `specialist-assignments/[assignmentId]`: Preserves exact `host_display_name` masking (returns `NULL` when host is retired, enrollment revoked, owner user inactive, or offer withdrawn/mismatched), exact `company_grant_status` (`active` vs `revoked` vs `missing` vs `null` for `local_direct`/project-owned), exact `operationalSafeReasonMessageKey` filtering, and cursor pagination (`workCursor`).
- **Explicit implementation tasks:**
  - [ ] **Task 3.1:** Audit `company-bindings.ts:275,341` and `project-bindings.ts:153,211` alongside `specialist-assignments/[assignmentId]/page.tsx:624-715`; extract canonical SQL predicate helpers (`activeCompanyHostGrantExistsSql`, `activeProjectHostGrantExistsSql`) into `web/lib/execution-host/grant-eligibility-sql.ts` proving 100% SQL semantic parity. *Logging:* Pure SQL builder — no logs. *Verification:* Characterization integration test covering active grant, revoked grant, missing grant, withdrawn offer, inactive owner user, retired host, and `local_direct` host.
  - [ ] **Task 3.2:** Extract `readAssignmentPage` + `listSpecialistInputAttachmentSummaries` + `readAssignmentExecutionSummary` (`web/app/(app)/specialist-assignments/[assignmentId]/page.tsx:97-101,517-777`) → `web/lib/specialist-assignments/detail-page-view.ts`, using `grant-eligibility-sql.ts` so the company grant `EXISTS` predicate is defined once, not duplicated. *Logging:* Preserve existing error classification (`UNAUTHORIZED`/`PRECONDITION` → typed unavailable result mapped to `notFound()` in page). *Verification:* `web/e2e/specialist-assignments.spec.ts` + integration test on `readAssignmentExecutionSummary`.
  - [ ] **Task 3.3:** Extract `readSettings`, `readSelectedBinding`, `readInspectionComponents`, `readInspectionSchedules` (`web/app/(app)/settings/specialists/page.tsx:287-433`) → `loadCompanySpecialistsSettingsView` in `web/lib/specialist-assignments/settings-view.ts`. Preserve transaction-bound `authorizeCompanyUserAction` checks and `targets:read` graceful `[]` degradation. *Logging:* No new render-path logs. *Verification:* `web/app/__tests__/metadata-auth.test.ts`, `b-scope-compliance.test.ts`, `web/e2e/company-brain.spec.ts`, `web/e2e/specialist-assignments.spec.ts`.
- **Transaction and side-effect boundaries:** Every `db.transaction` with `authorizeCompanyUserAction` moves verbatim into `settings-view.ts` (read-only tx-bound authorization preserved).
- **Regression witnesses:** `web/app/__tests__/metadata-auth.test.ts`, `web/components/ui/__tests__/b-scope-compliance.test.ts`, `web/e2e/specialist-assignments.spec.ts`, `web/e2e/company-brain.spec.ts`, `web/lib/execution-host/__tests__/company-bindings*.test.ts`.
- **Exact validation commands:**
  - `pnpm --filter maister-web typecheck`
  - `pnpm --filter maister-web exec eslint --quiet app/\(app\)/settings/specialists/page.tsx app/\(app\)/specialist-assignments/\[assignmentId\]/page.tsx lib/execution-host/grant-eligibility-sql.ts lib/specialist-assignments/settings-view.ts lib/specialist-assignments/detail-page-view.ts`
  - `pnpm --filter maister-web test:unit app/__tests__/metadata-auth.test.ts components/ui/__tests__/b-scope-compliance.test.ts`
  - `pnpm --filter maister-web test:integration lib/specialist-assignments/__tests__/`
- **Measurable acceptance criteria:** Zero `drizzle-orm` / `sql` / `getDb()` imports in `settings/specialists/page.tsx` and `specialist-assignments/[assignmentId]/page.tsx` (enforced by ESLint); zero duplicated grant/offer SQL subqueries across `detail-page-view.ts`, `company-bindings.ts`, and `project-bindings.ts`; all 7 grant/offer states + `targets:read` graceful degradation verified in Postgres integration tests; query count ≤ baseline.
- **Commit checkpoint:** **C3** (`refactor(web): extract specialist settings and assignment execution-summary queries`).

#### Phase 3b — Remaining Presentation Query/Transaction Sites, Task Detail Persistence & Scratch Layout

- **Objective:** Remove all remaining direct Drizzle/SQL/transaction sites across the remaining 7 pages (`tasks/[number]/page.tsx`, `brain/proposals/[proposalId]/draft/page.tsx`, `product/discussions/[discussionId]/page.tsx`, `product/projects/[slug]/new/page.tsx`, `knowledge/results/[runId]/[revision]/page.tsx`, `spaces/[spaceId]/initiatives/[initiativeId]/page.tsx`, `work/scratch-runs/[runId]/lesson-sources/[evidenceId]/page.tsx`) and `scratch-runs/[runId]/layout.tsx`, and decompose `TaskDetailPage` (1,163L) into cohesive presentation sections. Also classify and clean up the 6 forwarding Server Components outside App Router.
- **Governing Specs (SDD):** `docs/system-analytics/tasks.md`, `docs/system-analytics/task-clarifications.md`, `docs/system-analytics/task-launch-admission.md`, `docs/system-analytics/shared-knowledge-workspace.md`, `docs/system-analytics/space-discussions.md`, `docs/system-analytics/coordinated-release.md`, `docs/system-analytics/product-workspace.md`, `docs/system-analytics/run-results.md`, `docs/system-analytics/scratch-runs.md`, `docs/system-analytics/identity-access.md` (`readBoard` vs `readRepoFiles`), `docs/screens/projects/task-detail.md`, `docs/screens/runs/scratch-run.md`. Zero DB schema/migration or OpenAPI changes.
- **TDD (`SPEC → RED → GREEN → REFACTOR`) & Edge-Case Matrix:**
  1. **RED:** Write failing real-Postgres integration specs verifying: (a) `loadTaskDetailPageData` `recipientEligibleById` matrix (disabled account → false, project viewer → false, member/owner → true, global admin → true) + query count ≤ baseline; (b) `loadScratchRunLayoutData` TOCTOU failure on post-load revoked disclosure/access (`assertRunKnowledgeDisclosure` & `authorizeProjectScratchRun`); (c) `loadAppliedProposalDraft`, `loadRetainedResultPageView`, `loadAuthorizedScratchLessonEvidence`, `loadProductDiscussionPageData`, `loadEngineeringInitiativePageData` indistinguishable `notFound`/unavailable semantics on unauthorized vs missing resources; (d) `readAuthorizedRunFilePane` pre+post `readBlob` TOCTOU disclosure guard & `readRepoFiles` enforcement; AND expand ESLint presentation-DB guard to all 14 files FIRST (**RED**).
  2. **GREEN:** Implement the domain/query view modules and `web/components/tasks/*` presentation sections; turn all new specs, existing integration/E2E suites, and ESLint guard **GREEN**.
  3. **REFACTOR:** Parallelize independent post-auth queries in `loadTaskDetailPageData` & `loadScratchRunLayoutData`, remove `getDb() as any` in `settings-panel.tsx` and `as unknown as Db` in `scratch-runs/[runId]/layout.tsx`, verify SOLID/KISS/DRY (zero wrapper bloat on forwarding Server Components), and re-verify **GREEN**.
- **Current source-level findings:**
  1. `web/app/(app)/projects/[slug]/tasks/[number]/page.tsx` (1,334L; `TaskDetailPage` 1,163L):
     - Direct Drizzle join (`L214-232`) querying `users LEFT JOIN projectMembers` for clarification participant names and recipient eligibility (`accountStatus === "active"` AND `globalRole === "admin" || projectRole in ("member","admin","owner")`).
     - Sequential waterfall after `detail`/`role`: `clarificationPeople` → `Promise.all([translations, platformStatus, launchConfig])` → `openBlocking` → `qualification` → `qualificationExecutionContext` → `mentionCandidates` → `manualAgents` → `loadRunManifest` → `getRunNodeStatuses`.
     - Monolithic 1,163L JSX body mixing action rendering (`renderAction` 131L), statement/description, qualification, launch config, clarifications, dependencies/blockers, initiatives, attempt history, timing facts, and graph preview.
  2. `web/app/(app)/projects/[slug]/brain/proposals/[proposalId]/draft/page.tsx` (114L): Inline `readProposalDraft` (`L16-66`) opens `db.transaction` to coordinate `getBrainProposal` + `getAuthoredCapability` and verify `kind`, `status === "applied"`, `!capability.archivedAt`, and `revisionNumber === 1`.
  3. `web/app/(app)/product/discussions/[discussionId]/page.tsx` (178L): Inline Drizzle queries (`L80-137`) for `spaceDiscussionViewerStates.revision`, `projects` scope row, and `spaces INNER JOIN spaceMembers` bindable spaces (`status='active'`, `role in ('owner','contributor')`).
  4. `web/app/(app)/product/projects/[slug]/new/page.tsx` (113L): Inline Drizzle query (`L46-54`) joining `tasks INNER JOIN projects` for optional `?task=<num>` linked task badge.
  5. `web/app/(app)/knowledge/results/[runId]/[revision]/page.tsx` (157L): Inline Drizzle query (`L46-50`) reading `runs.runKind` to conditionally invoke `authorizeProjectScratchRun(..., "readBoard")` before `loadCompanyAssignmentInputForUser` and `loadRetainedResultForUser`.
  6. `web/app/(app)/spaces/[spaceId]/initiatives/[initiativeId]/page.tsx` (162L): Inline Drizzle query (`L87-91`) selecting `{ id, name }` from `projects` where `inArray(projects.id, agreement.participatingProjectIds)` when `canConfigure`.
  7. `web/app/(app)/work/scratch-runs/[runId]/lesson-sources/[evidenceId]/page.tsx` (88L): Inline `evidenceId` parsing (`message:` / `result:`) and `db.transaction((tx) => readScratchEvidence(...))` (`L51-67`).
  8. `web/app/(app)/scratch-runs/[runId]/layout.tsx` (516L): Direct `getDb().select({ source: scratchRuns.productSource })`, `getDb() as unknown as Db` cast, sequential data loads, and **critical TOCTOU dual `authorizeRead()` + `assertRunKnowledgeDisclosure()` immediately before render** (`L377-390`).
  9. **6 Forwarding Server Components outside App Router** (audited disposition):
     - `web/components/runs/run-autonomous-decisions.tsx` (69L), `web/components/brain/run-knowledge-navigation.tsx` (120L), `web/components/brain/knowledge-view.tsx` (`KnowledgeOwner` L131–145): Legitimate thin `getDb()` forwarding to existing domain queries; make `db` optional (defaulting to `getDb()` inside the domain query) so the components no longer import `getDb`, without adding wrapper layers.
     - `web/components/board/panels/settings-panel.tsx` (293L): Eliminate `getDb() as any` (`L111`) by typing `getBrainProjectConfig`'s `db` parameter; extract `loadProjectSettingsPanelExtras(project, isAdmin, actorUserId)` into `web/lib/queries/project-settings-panel.ts` (preserving `reconcileOriginRepoUrl` write-on-visit semantics explicitly).
     - `web/components/board/panels/repo-files-panel.tsx` (206L) and `web/components/runs/run-file-pane.tsx` (174L): Both own server-side `readRepoFiles` auth + Git blob preview + `run-file-pane`'s critical pre-and-post-read `assertRunKnowledgeDisclosure` + `authorizeScratchRead` TOCTOU guards. Extract pure authorized file-read use cases (`readAuthorizedProjectRepoFile` / `readAuthorizedRunFilePane`) into `web/lib/runs/file-pane-read.ts` (or keep `run-file-pane.tsx` thin rendering over it) while preserving exact check order and `readRepoFiles` separation.
- **Proposed module and directory structure:**
  - `web/lib/queries/task-detail-page.ts` — `loadTaskDetailPageData(slug, taskNumber, user)` (absorbs `clarificationPeople` + `recipientEligibleById`, parallelizes independent reads: `initiatives`, `reviewed`, `clarificationPeople`, `launchConfig`, `openBlocking`, `qualification`, `mentionCandidates`, `manualAgents`, `graph`)
  - `web/components/tasks/` (new presentation sections for `TaskDetailPage`): `task-header-actions.tsx` (`renderAction`, primary/secondary actions), `task-launch-config-section.tsx` (`LaunchConfigLabel`, next launch settings), `task-qualification-section.tsx`, `task-runs-history-section.tsx`
  - `web/lib/brain/proposal-draft-view.ts` — `loadAppliedProposalDraft(slug, proposalId, userId)`
  - `web/lib/spaces/discussion-page-view.ts` — `loadProductDiscussionPageData(user, discussionId, anchorMessageId)`
  - `web/lib/spaces/initiative-page-view.ts` — `loadEngineeringInitiativePageData(viewer, spaceId, initiativeId, releaseId)`
  - `web/lib/product-workspace/conversation-draft-view.ts` — `loadProjectConversationDraftView(user, slug, search)`
  - `web/lib/run-results/retained-result-view.ts` — `loadRetainedResultPageView(userId, runId, revision)`
  - `web/lib/knowledge-learning/scratch-evidence-view.ts` — `loadAuthorizedScratchLessonEvidence(userId, runId, evidenceId)`
  - `web/lib/queries/scratch-run-layout.ts` — `loadScratchRunLayoutData(user, runId)` (removes `getDb() as unknown as Db`, parallelizes independent reads, preserves post-load `assertRunKnowledgeDisclosure` + `authorizeProjectScratchRun` TOCTOU recheck before return!)
  - `web/lib/queries/project-settings-panel.ts` + `web/lib/runs/file-pane-read.ts` (optional thin extractions for `settings-panel.tsx`, `repo-files-panel.tsx`, `run-file-pane.tsx`)
- **Public APIs to preserve:** All App Router `default` page/layout exports, `generateMetadata` exports (`metadata-auth.test.ts`), `parseFilePaneFile` & `renderRunFilePane` exports, `RepoFilesPanel`, `SettingsPanel`, `KnowledgeOwner`, `RunKnowledgeNavigation`, `RunAutonomousDecisions`.
- **UI and behavioral invariants:**
  - `TaskDetailPage`: Exact `recipientEligibleById` predicate (`accountStatus === "active"` + `admin | member | owner`); exact `manualLaunchability` vs `forceLaunchability` rules; exact `data-testid`s (`task-completion-refusal`, `task-launch-config`, `task-more-actions`, `task-next-launch-settings`, `task-primary-action`, `task-qualification-section`, `task-run-aggregates`, `task-run-resolving`, `task-statement`).
  - `ScratchRunDetailLayout`: Preserves layout boundary (never moves heavy loads into `scratch-runs/[runId]/page.tsx`), preserves `RunStreamProvider`/`RunShell` ownership, and preserves dual `authorizeProjectScratchRun` + `assertRunKnowledgeDisclosure` revalidation immediately before render.
  - `RetainedResultPage`: Preserves final `loadRetainedResultForUser` admission recheck after `loadCompanyAssignmentInputForUser`, and returns `<KnowledgeUnavailable />` on invisible/unauthorized scratch or company sources.
  - `ProposalDraftPage` / `ScratchLessonSourcePage` / `ProductDiscussionPage` / `EngineeringInitiativePage` / `ProjectConversationDraft`: Preserve indistinguishable `notFound()` responses for unauthorized vs missing resources.
- **Explicit implementation tasks:**
  - [ ] **Task 3.4:** Extract `loadTaskDetailPageData` (`web/app/(app)/projects/[slug]/tasks/[number]/page.tsx:180-430`) → `web/lib/queries/task-detail-page.ts`, parallelizing independent post-auth queries and removing `users`/`projectMembers`/`drizzle-orm`/`getDb` from `page.tsx`; split `TaskDetailPage` JSX sections (`renderAction`, launch config, qualification, run history) into `web/components/tasks/*`. *Logging:* Preserve existing behavior; no new render-path logs. *Verification:* `web/app/__tests__/metadata-auth.test.ts`, `web/lib/queries/__tests__/board.integration.test.ts`, `web/e2e/task-launch-gating.spec.ts` + new characterization test for `recipientEligibleById` (disabled/viewer/member/admin).
  - [ ] **Task 3.5:** Extract `readProposalDraft` → `web/lib/brain/proposal-draft-view.ts`, `loadAuthorizedScratchLessonEvidence` → `web/lib/knowledge-learning/scratch-evidence-view.ts`, and `loadRetainedResultPageView` → `web/lib/run-results/retained-result-view.ts`. Preserve exact transaction boundaries and `notFound()`/`KnowledgeUnavailable` semantics. *Logging:* No new render-path logs. *Verification:* `metadata-auth.test.ts`, `web/e2e/company-brain.spec.ts`, `web/components/librarian/__tests__/scratch-lesson-review.dom.test.ts`.
  - [ ] **Task 3.6:** Extract `loadProductDiscussionPageData` → `web/lib/spaces/discussion-page-view.ts`, `loadEngineeringInitiativePageData` → `web/lib/spaces/initiative-page-view.ts`, and `loadProjectConversationDraftView` → `web/lib/product-workspace/conversation-draft-view.ts`. *Logging:* No new render-path logs. *Verification:* `metadata-auth.test.ts`, `web/e2e/spaces-delivery.spec.ts`, `web/e2e/product-workspace.spec.ts`.
  - [ ] **Task 3.7:** Extract `loadScratchRunLayoutData` (`web/app/(app)/scratch-runs/[runId]/layout.tsx:96-205,377-390`) → `web/lib/queries/scratch-run-layout.ts`, eliminating the direct `scratchRuns` select and `as unknown as Db` cast while keeping both pre-load and pre-return authorization/disclosure checks intact. *Logging:* No new render-path logs. *Verification:* `web/e2e/scratch-detail.spec.ts`, `web/e2e/scratch-launch.spec.ts`.
  - [ ] **Task 3.8:** Clean up the 6 forwarding Server Components outside App Router (`settings-panel.tsx` removes `getDb() as any` via `project-settings-panel.ts`; `run-file-pane.tsx` & `repo-files-panel.tsx` delegate authorized reads to `web/lib/runs/file-pane-read.ts` preserving `log.warn` on invalid paths and pre+post `readBlob` disclosure checks; `knowledge-view.tsx`, `run-knowledge-navigation.tsx`, `run-autonomous-decisions.tsx` rely on default `db = getDb()` in their existing query owners). *Logging:* Preserve `pino` `log.warn` in `repo-files-panel` and `run-file-pane` without logging rejected raw paths. *Verification:* `web/e2e/workbench-git.spec.ts`, `web/e2e/review-diff-scopes.spec.ts`.
- **Exact validation commands:**
  - `pnpm --filter maister-web typecheck`
  - `pnpm --filter maister-web exec eslint --quiet app/\(app\)/projects/\[slug\]/tasks/\[number\]/page.tsx app/\(app\)/scratch-runs/\[runId\]/layout.tsx app/\(app\)/product/ app/\(app\)/knowledge/results/ app/\(app\)/spaces/ app/\(app\)/work/scratch-runs/ components/tasks/ components/board/panels/ components/runs/run-file-pane.tsx`
  - `pnpm --filter maister-web test:unit app/__tests__/metadata-auth.test.ts components/ui/__tests__/b-scope-compliance.test.ts`
  - `pnpm --filter maister-web test:integration lib/queries/__tests__/board.integration.test.ts lib/product-workspace/__tests__/product-visibility-read-models.integration.test.ts`
- **Measurable acceptance criteria:** All 15 non-`runs/[runId]/layout` direct-DB presentation files have 0 direct `drizzle-orm` / `@/lib/db/schema` / `db.transaction` usage; `TaskDetailPage` function reduced from 1,163L to <250L; 0 `any` in `settings-panel.tsx`; 0 extra DB queries (and reduced sequential latency on `TaskDetailPage` & `ScratchRunDetailLayout`).
- **Commit checkpoint:** **C4** (`refactor(web): separate remaining presentation DB queries and transaction sites`).

---

### Phase 4 — Run Detail Architecture (`web/app/(app)/runs/[runId]/layout.tsx`)

Treat as the **highest-risk presentation refactoring**. Split into **Phase 4a** (server-side read models, review builders, DB/tx separation, parallel loading) and **Phase 4b** (presentation section decomposition).

#### Phase 4a — Run Detail Server Read Models, Review Builders & Pre-Render Disclosure

- **Objective:** Extract all direct DB queries (`workspaces`, `hitlRequests`, pre-render `transaction((tx) => grant(...))`), Git/addressed review preparation (`buildAddressedReviewPanelData`, `buildReviewPanelData`), and the sequential 20-query loading waterfall out of `web/app/(app)/runs/[runId]/layout.tsx` (3,263L) into cohesive, independently testable server read-model modules under `web/lib/queries/run-detail/`, while strictly preserving the persistent layout boundary and every authorization/disclosure recheck.
- **Governing Specs (SDD):** `docs/system-analytics/runs.md`, `docs/system-analytics/flow-graph.md`, `docs/system-analytics/hitl.md`, `docs/system-analytics/structured-ask.md`, `docs/system-analytics/review-comments.md`, `docs/system-analytics/run-peek-navigation.md`, `docs/system-analytics/run-peek-data.md`, `docs/system-analytics/identity-access.md`, `docs/screens/runs/{flow-run,run-inspector}.md`, `docs/api/async/web-runs.asyncapi.yaml`. Zero API/DB schema changes.
- **TDD (`SPEC → RED → GREEN → REFACTOR`) & Edge-Case Matrix:**
  1. **RED:** Write failing specs (`web/lib/queries/run-detail/__tests__/review-panel-data.test.ts` & `run-detail-loader.integration.test.ts`) covering: (a) addressed review before/after HEAD drift conflict (`observedCommit` mismatch → conflict/unavailable); (b) local review diff preparation failure → degraded summary fallback + `log.warn`; (c) ADR-071 D5 invariant (zero `statusPorcelain`/thread queries when no human review gate is pending); (d) `canReadRepoFiles: false` redaction (`personalReview`, `nativeInput`, consensus draft links); (e) pre-render TOCTOU `assertRunKnowledgeDisclosure` → unavailable & transactional `grant` failure → `notFound`; (f) deterministic `vi.spyOn(pool, "query")` query count ≤ baseline; AND add `runs/[runId]/layout.tsx` to the ESLint presentation-DB guard FIRST (**RED**).
  2. **GREEN:** Extract `review-panel-data.ts`, `structured-ask-projection.ts`, `run-detail-loader.ts`, wire `runs/[runId]/layout.tsx`, and turn all specs + ESLint guard **GREEN**.
  3. **REFACTOR:** Batch independent queries and `getTranslations(...)` calls in `Promise.all`, verify strict `import-x/no-cycle` on `web/lib/queries/run-detail/*`, and verify `?file=`/`?wb=`/`?diffview=` soft navigation does not re-execute layout loaders.
- **Current source-level findings:**
  - `web/app/(app)/runs/[runId]/layout.tsx` (3,263L; `RunDetailLayout` 2,684L @579–3262) mixes:
    1. Direct DB selects: `workspaces` (`L308` inside `buildAddressedReviewPanelData`), `hitlRequests` (`L631` for Structured Ask projections), and pre-render `getDb().transaction((tx) => grant(tx, detail.projectId, user.id))` (`L2243`).
    2. Git/addressed review loaders: `buildAddressedReviewPanelData` (69L @297–365) with before/after HEAD consistency check and `AbortSignal.timeout(8_000)`; `buildReviewPanelData` (138L @367–504) with `getCachedPreparedDiff`, `resolveBaseRef`, `diffRange`, `diffNameStatus`, `prepareDiff` fallback to `prepareDiffSummary`, and `resolveBaseCommit` drift token.
    3. Sequential data waterfall (`L684-787`): 8+ independent `await`s (`getRunTimelineAndCostSummary`, `getRunSettings`, `getRunCapabilityProfiles`, `getRunResolvedCapabilitySet`, `getRunPackageProvenance`, `readRunPeekChildren`, `loadRunPublicResult`, plus 8 separate sequential `await getTranslations(...)` calls!).
    4. Conditional expensive loaders guarded by exact predicates: flow graph compilation (`detail.runKind === "flow"`), human review gate threads + pre-review dirty detection (`statusPorcelain` + `getRunChangeSummary`, ONLY when pending gate is a human review gate — ADR-071 D5 perf rule!), `ReviewPanelData` + branch sync (`detail.status === "Review"`), `nextPendingTask`, `loadFailedNodeRestartTarget`, `readRunAttentionProjects`, `loadRunInjectedMemoryForViewer`.
    5. Post-load pre-render authorization & disclosure rechecks (`L2232-2244`): `assertRunKnowledgeDisclosure` + `getDb().transaction((tx) => grant(tx, detail.projectId, user.id))` immediately before memory load and JSX return.
  - Note `web/app/(app)/runs/[runId]/page.tsx` (61L) is the thin `?file=` child pane; ALL runId-scoped loads MUST stay in `layout.tsx` so `?file=`/`?wb=`/`?diffview=` navigation never re-runs them!
- **Affected files and symbols:**
  - `web/app/(app)/runs/[runId]/layout.tsx` (`buildAddressedReviewPanelData`, `buildReviewPanelData`, `RunDetailLayout` lines 280–2265)
  - `web/lib/queries/run-detail/` (new directory)
- **Proposed module and directory structure:**
  - `web/lib/queries/run-detail/review-panel-data.ts` — `ReviewPanelData`, `buildAddressedReviewPanelData`, `buildReviewPanelData` (preserves `requireLocalProjectPath`, `getCachedPreparedDiff`, before/after HEAD consistency check, and degraded summary fallback `log.warn`)
  - `web/lib/queries/run-detail/structured-ask-projection.ts` — `loadRunStructuredAskProjections(db, userId, detail)` (moves `hitlRequests` query from L631)
  - `web/lib/queries/run-detail/run-detail-loader.ts` — `loadRunDetailLayoutData(user, runId)` orchestrating:
    1. Initial auth (`getRunDetail`, `authorizeProjectScratchRun(..., "readBoard")`, `getProjectRole`, `assertRunKnowledgeDisclosure`)
    2. Parallel batch 1 (`Promise.all`): timeline+cost, settings, capabilityProfiles, resolvedSet, packageProvenance, initialChildPage, publicResult, structuredAsks, waitId, workspaceMode, personalReview, nativeInput (if `canReadRepoFiles`), runTiming, changeSummary
    3. Conditional review-gate / review-panel / sync / graph / attention loaders preserving ADR-071 D5 (zero extra work when no human review gate is pending)
    4. Pre-render TOCTOU recheck (`assertRunKnowledgeDisclosure` + transactional `grant(tx, detail.projectId, user.id)`) + viewer-authorized `loadRunInjectedMemoryForViewer`
- **Dependency changes:** `runs/[runId]/layout.tsx` drops `drizzle-orm`, `@/lib/db/schema` value imports (`hitlRequests`, `workspaces`), and `@/lib/db/client` (`getDb()`). Check that `web/lib/queries/run-detail/*` does NOT join any SCC in `web/lib/`.
- **Public APIs to preserve:** Default export `RunDetailLayout`, `web/app/(app)/runs/[runId]/page.tsx` unchanged, all RSC-to-Client prop contracts (`RunShell`, `RunStreamProvider`, `LiveRunInspector`, `ReviewPanel`, `RunHitlResponse`, `RunTranscriptHistory`, `WorkbenchPanel`, `RunPeekController`).
- **UI and behavioral invariants:**
  - Layout/page boundary preserved verbatim (`?file=`, `?wb=`, `?diffview=` re-render only `page.tsx`).
  - `readBoard` vs `readRepoFiles` preserved: consensus draft downloads, `personalReview`, `nativeInput`, and `productPresentation` remain gated on `canReadRepoFiles`.
  - Pre-render `assertRunKnowledgeDisclosure` → `<RunSourceUnavailable />` and transactional `grant` → `notFound()` preserved in exact order.
  - ADR-071 D5 preserved: review-gate thread counts and dirty porcelain checks run ONLY when a human review gate is pending.
  - Existing `log.warn` on diff preparation fallback preserved.
- **Explicit implementation tasks:**
  - [ ] **Task 4.1:** Extract `buildAddressedReviewPanelData` and `buildReviewPanelData` (`runs/[runId]/layout.tsx:282-504`) → `web/lib/queries/run-detail/review-panel-data.ts`. Preserve `pino` `log.warn` on diff preparation fallback and before/after `observedCommit` conflict guard. *Logging:* Keep existing `log.warn({ runId, err, fileCount }, "review panel diff preparation failed — degrading to summary without rich bundles")`. *Verification:* Add characterization unit/integration tests for legacy relaunch fallback, addressed HEAD drift conflict, and cache hit path.
  - [ ] **Task 4.2:** Extract Structured Ask query (`L625-639`) → `web/lib/queries/run-detail/structured-ask-projection.ts` and full authorized layout loader → `web/lib/queries/run-detail/run-detail-loader.ts`. Parallelize independent queries in `Promise.all` (and batch all `getTranslations(...)` calls in `Promise.all` in `layout.tsx`), strictly preserving initial authz, ADR-071 D5 gating, and pre-render TOCTOU `assertRunKnowledgeDisclosure` + `transaction(grant)` checks. *Logging:* Preserve existing structured logs; log `DEBUG` only if needed on degraded non-fatal optional loads (e.g., `loadAddressedRunnerCatalog` catch). *Verification:* Measure query count (≤ baseline) and SSR latency; run `web/e2e/review-diff-scopes.spec.ts`, `web/e2e/gate-chat.spec.ts`, `web/e2e/m11b-takeover.spec.ts`, `web/e2e/child-run-peek.spec.ts`, `web/e2e/r1-structured-ask.spec.ts`.
- **Commit checkpoint:** **C5** (`refactor(web): extract run detail server read models and review loaders`).

#### Phase 4b — Run Detail Presentation Section Decomposition

- **Objective:** Decompose the remaining ~1,800L of label mapping, inspector fact assembly, review/HITL rendering, and center/workbench JSX in `web/app/(app)/runs/[runId]/layout.tsx` into cohesive server presentation modules so `RunDetailLayout` becomes a readable ~200–300L composition root.
- **Current source-level findings:**
  - `RunDetailLayout` builds ~12 translation label maps (`shellLabels`, `inspectorLabels`, `workbenchTabLabels`, `workbenchFilesLabels`, `workbenchDiffLabels`, `reviewLabels`, `provenanceDecisionLabels`, `timingLabels`, `resultLabels`), computes inspector facts/actions, renders pending HITL/Plan-review/Structured-Ask cards, Review panel, Agent/Flow/Product center, Crashed/Recover section, Child Runs peek wiring, and Workbench panel — all inline in one function.
  - Contains 14 `data-testid` anchors that Playwright E2E specs assert directly (`agent-run-actions`, `file-tree-unavailable`, `next-pending-link`, `next-pending-task`, `pending-input-card`, `personal-review-answer`, `product-run-transcript`, `run-branch-delivery-published`, `run-crashed-section`, `run-delivery-policy-auto`, `run-not-recoverable`, `run-primary-result`, `run-runner-resolution-warnings`, `run-workbench`).
- **Proposed module and directory structure (Server Components & pure label/fact builders under `web/components/runs/detail/`):**
  - `web/components/runs/detail/run-detail-labels.ts` — pure server label assemblers (`buildRunShellLabels`, `buildInspectorLabels`, `buildWorkbenchLabels`, `buildReviewPanelLabels`, `buildProvenanceDecisionLabels`) keeping `getTranslations` server-side (zero impact on `CLIENT_NAMESPACES`!)
  - `web/components/runs/detail/run-detail-inspector.tsx` — inspector facts (cost/timing/worktree/status/policy), contextual action groups, `LiveRunInspector`, `RunKnowledgeNavigation`, `RunAutonomousDecisions`, `RunMemorySummary` composition
  - `web/components/runs/detail/run-detail-hitl-section.tsx` — pending HITL / Plan-review parent+children / Review-gate `ReviewWorkspace` / Structured Ask cards (`pending-input-card`, `personal-review-answer`)
  - `web/components/runs/detail/run-detail-center.tsx` — Flow / Agent / Operational / Product center, `ReviewPanel` / branch-delivery status, `run-crashed-section`, `run-primary-result`, `run-runner-resolution-warnings`, `next-pending-task`
  - `web/components/runs/detail/run-detail-workbench.tsx` — `WorkbenchPanel` (Files/Diff/Evidence/Timeline) + `children` slot preservation
- **Before-and-After Responsibility Map (`runs/[runId]/layout.tsx`):**
  ```text
  BEFORE: RunDetailLayout (2,684L)
    [Auth + DB + Git Review + 20 Queries + 12 i18n Maps + Inspector + HITL + Review + Center + Workbench]
  AFTER:
    runs/[runId]/layout.tsx (~220L): params -> loadRunDetailLayoutData() -> RunStreamProvider/RunShell composition
      ├─ lib/queries/run-detail/run-detail-loader.ts   (auth, parallel reads, TOCTOU grant recheck)
      ├─ lib/queries/run-detail/review-panel-data.ts   (addressed + local Git review diff/drift builders)
      ├─ lib/queries/run-detail/structured-ask-projection.ts
      └─ components/runs/detail/{labels,inspector,hitl-section,center,workbench}.tsx (pure RSC views)
  ```
- **UI and behavioral invariants:**
  - `RunStreamProvider`, `RunWorkbenchStreamProvider`, `RunChildrenProvider`, `RunPeekController`, and `RunShell` stay mounted in the exact same React tree hierarchy and key structure so live SSE streams, child Run peek state, and `?file=`/`?wb=`/`?diffview=` navigation never remount.
  - All 14 `data-testid`s, ARIA roles, `LocalTime` usage, EN/RU strings, and `CLIENT_NAMESPACES` stay byte-for-byte compatible.
- **Explicit implementation tasks:**
  - [ ] **Task 4.3:** Extract pure server label & formatting builders (`offersTakeover`, `staleSummaryText`, `formatTokens`, `formatDuration`, `workbenchRunStatus`, `unavailableChangeSummary`, and label map builders) → `web/components/runs/detail/run-detail-labels.ts`. Verify `formatDuration` vs existing `formatRunDuration` in `web/lib/runs/live-inspector.ts` and deduplicate if identical. *Logging:* Pure helpers — no logs.
  - [ ] **Task 4.4:** Extract Server Component subtrees (`run-detail-inspector.tsx`, `run-detail-hitl-section.tsx`, `run-detail-center.tsx`, `run-detail-workbench.tsx`) from `RunDetailLayout`, preserving exact component tree nesting under `RunStreamProvider` → `RunShell` and all 14 `data-testid`s. *Logging:* None added on render path.
- **Exact validation commands:**
  - `pnpm --filter maister-web typecheck`
  - `pnpm --filter maister-web build`
  - `pnpm --filter maister-web exec eslint --quiet app/\(app\)/runs/\[runId\]/layout.tsx lib/queries/run-detail/ components/runs/detail/`
  - `pnpm --filter maister-web test:unit lib/__tests__/i18n-client-namespaces.test.ts components/ui/__tests__/b-scope-compliance.test.ts app/__tests__/metadata-auth.test.ts`
  - `pnpm --filter maister-web test:e2e -- --project=authed e2e/review-diff-scopes.spec.ts e2e/gate-chat.spec.ts e2e/m11b-takeover.spec.ts e2e/child-run-peek.spec.ts e2e/r1-structured-ask.spec.ts e2e/workbench-git.spec.ts`
- **Measurable acceptance criteria:** `RunDetailLayout` reduced from 2,684L to <300L; 0 direct DB/Drizzle imports in `runs/[runId]/layout.tsx`; RSC payload size ≤ baseline; zero extra DB queries; `?file=` soft-navigation verified not to re-run layout loaders; all 6 E2E specs pass first-attempt.
- **Commit checkpoint:** **C6** (`refactor(web): decompose RunDetailLayout presentation sections and inspector composition`).

---

### Phase 5 — Launch and Scheduling Interfaces

Split into **Phase 5a** (`LaunchPopover`) and **Phase 5b** (`ScratchLauncher` and `AutomationScheduleModal`).

#### Phase 5a — Board Launch Popover (`web/components/board/launch-popover.tsx`)

- **Objective:** Decompose the 2,970L `launch-popover.tsx` (`LaunchPopoverContent`: 2,218L, 42 `useState`, 7 `useEffect`, 5 `useRef`, 166 JSX elements, 116 conditionals) into pure launch-policy/body builders, narrow state hooks, and focused form/dialog sections while preserving all 17 exported symbols, preview freshness, stale-response protection, and server-authoritative admission validation.
- **Governing Specs (SDD):** `docs/system-analytics/task-launch-admission.md`, `docs/system-analytics/execution-policy.md`, `docs/system-analytics/project-automations.md`, `docs/system-analytics/execution-host-placement.md`, `docs/system-analytics/client-messages.md` (`CMSG-01..08`), `docs/screens/chrome/launch-dialog.md`, `docs/api/web.openapi.yaml` (`TaskRunLaunchOptionsResponse`).
- **TDD (`SPEC → RED → GREEN → REFACTOR`) & Edge-Case Matrix:**
  1. **SPEC & RED:** Confirm all existing launch tests (`launch-popover.test.ts`, `launch-popover.dom.test.ts`, `launch-popover.interaction.test.ts`, `launch-intent.interaction.test.ts`) pass baseline; add targeted RED unit test(s) only for uncovered edge cases before extracting `launch-pure.ts` / hooks: (a) stale preview response arriving after `previewRequestVersion` increment is discarded; (b) closing modal aborts in-flight host pagination and clears `scheduleIdempotencyCache`; (c) `scheduleMode === true` forces `previewHostId = undefined`; (d) competing `launch_already_reserved` triggers fresh `/api/runs/launch-options` reload. (Avoid duplicating tests already in `launch-popover.test.ts`.)
  2. **GREEN:** Extract `launch-pure.ts`, `launch-budget-fields.tsx`, 4 focused hooks, and 3 section views; re-export all 17 symbols from `launch-popover.tsx`; register new `.tsx` files in `MIGRATED_B_SCOPE_FILES`.
  3. **REFACTOR:** Enforce SOLID/KISS/DRY (each hook owns ≤10 cohesive state values; zero pass-through prop wrappers; monorepo grep including `__tests__/` before touching any export; direct literal `useTranslations` calls).
- **Measurable acceptance criteria:** `LaunchPopoverContent` reduced from 2,218L / 42 `useState` to <300L composition root; all 17 exports & 5 `data-testid`s preserved; 0 new `CLIENT_NAMESPACES` entries; all 6 board unit/DOM tests + `b-scope-compliance` + `i18n-client-namespaces` + 2 Playwright E2E specs pass first-attempt.
- **Current source-level findings:**
  - `web/components/board/launch-popover.tsx` mixes 15 distinct responsibilities in one file:
    1. Pure helpers & budget formatting (`L1-635`): `deriveInitialDisclosureState`, `launchPreviewMatches`, `runnerLaunchErrorLabel`, `launchPreconditionMessage`, `effectiveLaunchVerdict`, `buildLaunchBody`, `buildScheduledLaunchBody`, `launchUnavailableReasonMessage`, `launchVerdictReasonMessage`, `launchRunnerResolutionWarnings`, `isBudgetFieldInvalid`, `budgetTextHasInvalid`, `pruneBudgetText`, `editedLaunchBudget`, `BudgetScopeFields`.
    2. Dialog/trigger hosting (`L638-740`): `BoardLaunchDialogs`, `LaunchPopoverTrigger`, `BoardLaunchTrigger`.
    3. `LaunchPopoverContent` (`L752-2969`): 42 `useState` variables spanning 7 independent concerns: (a) dialog open/busy/replacement/intent tracking (`useTaskLaunchIntent`); (b) one-time schedule form (`scheduleMode`, `scheduledLocalTime`, `scheduleTimezone`, `scheduleDisambiguation`, `scheduleIdempotencyCache`); (c) options & paginated enrolled hosts (`options`, `extraHosts`, `loadingHosts`, `hostPageRequest`, `optionsError`); (d) launch preview + race-versioning (`previewSelection`, `previewRequestVersion`, `authorizedPublication`); (e) runner binding & readiness (`flowRunnerDraft`, `bindingChoices`, `savingBinding`, `bindingFeedback`, `saveRunnerBinding`, `checkRunnerBinding`); (f) delivery & execution policy + budget axes (`baseBranch`, `targetBranch`, `policyStrategy`, `policyPush`, `policyTrigger`, `execPreset`, `execChecks`, `execHumanGate`, `execPromotion`, `execCompletion`, `execBudget`, `executionBaseline`, `executionEdits`, `budgetChanges`); (g) package updates (`packageVersions`, `packageVersionsOpen`, `setupNotice`, `applyPackageUpdate`).
  - Prod consumers (4): `tasks/[number]/page.tsx`, `board.tsx`, `flight-card.tsx`, `task-card.tsx`.
  - Test consumers (6+): `launch-popover.test.ts`, `launch-popover.dom.test.ts`, `launch-popover.interaction.test.ts`, `launch-intent.interaction.test.ts`, `task-card-delegated.test.ts`, `task-card-launch-reason.test.ts`, `b-scope-compliance.test.ts`, `primitives.test.ts`.
  - Note: `LaunchPopoverProps` is unused outside `launch-popover.tsx` in static scan (keep exported as public React props type).
- **Before-and-After State Ownership Map:**
  ```text
  BEFORE: LaunchPopoverContent (2,218L, 42 useState, 7 useEffect, 5 useRef)
    └─ Single flat component owning options, host pagination, preview fetch, runner binding,
       execution policy, budget text, package versions, scheduling, launch submit, and 1,300L JSX.

  AFTER: web/components/board/launch-popover.tsx (public facade re-exporting all 17 exports)
    ├─ web/components/board/launch/launch-pure.ts           (pure helpers: deriveInitialDisclosureState, launchPreviewMatches, buildLaunchBody, buildScheduledLaunchBody, verdict/error/warning mappers)
    ├─ web/components/board/launch/launch-budget-fields.tsx (isBudgetFieldInvalid, budgetTextHasInvalid, pruneBudgetText, editedLaunchBudget, BudgetScopeFields)
    ├─ web/components/board/launch/use-launch-options.ts    (options fetch, competing launch re-fetch, host pagination + AbortController, preview freshness + previewRequestVersion)
    ├─ web/components/board/launch/use-launch-policy.ts     (delivery policy, execution preset/axes, dirty edit set, budget text state + reset on options load)
    ├─ web/components/board/launch/use-runner-binding.ts    (flowRunnerDraft, bindingChoices, saveRunnerBinding, checkRunnerBinding, bindingFeedback)
    ├─ web/components/board/launch/use-launch-submit.ts     (launch, scheduleLaunch + scheduleIdempotencyCache, applyPackageUpdate, error classification)
    ├─ web/components/board/launch/launch-runner-section.tsx
    ├─ web/components/board/launch/launch-policy-section.tsx
    ├─ web/components/board/launch/launch-packages-section.tsx
    └─ web/components/board/launch/launch-popover-content.tsx (~250L composition inside ModalSurface)
  ```
- **Public APIs to preserve:** All 17 named exports from `web/components/board/launch-popover.tsx` (`BoardLaunchDialogs`, `LaunchPopover`, `LaunchPopoverProps`, `BudgetScopeFields`, and all 13 pure helpers tested by `launch-popover.test.ts`), all 5 `data-testid`s (`budget-unattended-hint`, `launch-advanced-options`, `launch-confirm-schedule`, `launch-package-versions`, `launch-runner-slots`), and `CLIENT_NAMESPACES` (`launch`, `run`, `apiErrors`).
- **UI and behavioral invariants:**
  - Closing the dialog aborts `hostPageRequest`, clears `scheduleIdempotencyCache`, and resets all ephemeral drafts identically to `closeLaunch()` (`L841-860`).
  - Preview requests reject stale responses via `AbortController` + `launchPreviewMatches`; `previewHostId` stays `undefined` when `scheduleMode === true`.
  - Competing `launch_already_reserved` triggers re-fetch of `/api/runs/launch-options` and observes `activeVersionedLaunch` / `activeLaunch` via `useTaskLaunchIntent`.
  - Reuses existing `OneTimeScheduleFields` (ADR-240) and `ModalSurface` (`z-[200]`, busy-lock dismissal).
- **Explicit implementation tasks:**
  - [ ] **Task 5.1:** Move pure helpers (`L1-626`) into `web/components/board/launch/launch-pure.ts` and `launch-budget-fields.tsx`, re-exporting verbatim from `launch-popover.tsx`. *Logging:* Pure client helpers — no logs. *Verification:* `launch-popover.test.ts`.
  - [ ] **Task 5.2:** Extract cohesive hooks (`use-launch-options.ts`, `use-launch-policy.ts`, `use-runner-binding.ts`, `use-launch-submit.ts`) preserving `AbortController` cleanup, `scheduleIdempotencyCache`, `useTaskLaunchIntent` integration, and exact `closeLaunch` reset contract. *Logging:* Keep client error surfacing via existing `tApiErrors` / `t` messages without leaking raw server internals.
  - [ ] **Task 5.3:** Extract section views (`launch-runner-section.tsx`, `launch-policy-section.tsx`, `launch-packages-section.tsx`, `launch-popover-content.tsx`) and update `MIGRATED_B_SCOPE_FILES` in `web/components/ui/__tests__/b-scope-compliance.test.ts` to include all new `.tsx` files under `components/board/launch/`. *Logging:* None. *Verification:* All 6 board launch tests + `b-scope-compliance.test.ts` + `i18n-client-namespaces.test.ts`.
- **Exact validation commands:**
  - `pnpm --filter maister-web typecheck`
  - `pnpm --filter maister-web exec eslint --quiet components/board/launch-popover.tsx components/board/launch/`
  - `pnpm --filter maister-web test:unit components/board/__tests__/launch-popover.test.ts components/board/__tests__/launch-popover.dom.test.ts components/board/__tests__/launch-popover.interaction.test.ts components/board/__tests__/launch-intent.interaction.test.ts components/ui/__tests__/b-scope-compliance.test.ts lib/__tests__/i18n-client-namespaces.test.ts`
  - `pnpm --filter maister-web test:e2e -- --project=authed e2e/task-launch-gating.spec.ts e2e/run-schedules.spec.ts`
- **Commit checkpoint:** **C7** (`refactor(web): decompose LaunchPopover state, preview, runner binding, and submission`).

#### Phase 5b — Scratch Launcher & Automation Schedule Modal (`scratch-launcher.tsx`, `automation-schedule-modal.tsx`)

- **Objective:** Decompose `web/components/scratch/scratch-launcher.tsx` (1,621L; 27 `useState`, 9 `useRef`, 4 `useEffect`) and `web/components/schedules/automation-schedule-modal.tsx` (1,323L; 24 `useState`, 2 `useEffect`) into focused state hooks, pure preflight/patch helpers, and section views; share genuine pure helpers (e.g., idempotency-key cache helper for scheduled/scratch launch submissions) without conflating Scratch and Board semantics.
- **Governing Specs (SDD):** `docs/system-analytics/scratch-runs.md`, `docs/system-analytics/scratch-input-delivery.md`, `docs/system-analytics/clipboard-image-paste.md` (`CLIP`), `docs/system-analytics/run-schedules.md`, `docs/system-analytics/project-automations.md`, `docs/system-analytics/client-messages.md` (`CMSG-01..08`), `docs/screens/components.md` (ADR-240).
- **TDD (`SPEC → RED → GREEN → REFACTOR`) & Edge-Case Matrix:**
  1. **RED:** Add failing unit/DOM tests for uncovered edge cases: (a) `ScratchLauncher` stop-before-navigation race (`openedRunIdRef` prevents navigating to a stopped accepted run) and project-mode vs project-independent visibility defaults; (b) `automation-schedule-pure.ts` ETag/revision stale-refresh conflict (`staleRefreshOccurred` + `idempotencyCacheRef` invalidation on payload change).
  2. **GREEN:** Extract `web/components/scratch/launcher/*` and `web/components/schedules/automation-modal/*`, preserving all public exports (verify all 4 flagged types against `__tests__/` before pruning any), updating `MIGRATED_B_SCOPE_FILES` and `color-tokens.test.ts` (`#f27f4c`) atomically.
  3. **REFACTOR:** Eliminate all 5 `!` non-null assertions in `automation-schedule-modal.tsx` via explicit narrowing; verify zero shared state bleed between Scratch and Board; confirm `CMSG-02`/`CMSG-03` green.
- **Measurable acceptance criteria:** `ScratchLauncher` <260L and `AutomationScheduleModal` <260L composition roots; 0 `!` non-null assertions in `automation-schedule-modal*`; `color-tokens.test.ts`, `b-scope-compliance.test.ts`, `i18n-client-namespaces.test.ts`, all 5 DOM/unit suites, and 3 E2E specs pass first-attempt.
- **Current source-level findings:**
  1. `web/components/scratch/scratch-launcher.tsx`:
     - Mixes project/placement/options loading (`L480-608`, 128L effect), capability catalog fetching (`L633-653`), workspace/branch/visibility/runner/workMode/reasoningEffort state (27 `useState`), image paste (`useImagePaste`), accepted-run receipt + stop (`stopAcceptedLaunch`), and a 158L `handleSubmit` (`L792-949`) + `CapabilityGroup` (59L).
     - **Static compliance trap:** `web/styles/__tests__/color-tokens.test.ts:19` pins `["components/scratch/scratch-launcher.tsx", new Set(["#f27f4c"])]`! Moving the `#f27f4c` accent class to a child component requires updating `ALLOWED_FILE_RULES` atomically (or keeping that badge in `scratch-launcher.tsx`).
     - Prod consumers (3): `product/projects/[slug]/new/page.tsx`, `scratch-runs/new/page.tsx`, `components/chrome/scratch-launch-popover.tsx`.
  2. `web/components/schedules/automation-schedule-modal.tsx`:
     - Exports 11 symbols including `evaluateOneTimeLaunchOptions`, `buildSchedulePatch`, `AutomationScheduleModal`.
     - 24 `useState` covering dual mode (`recurring` vs `one_time`), preflight options fetch + stale-revision refresh (`refreshStaleOneTime` 57L, `saveOneTime` 126L, `saveRecurring` 66L, `submitJson` 53L, `removeRecurring` 32L), `idempotencyCacheRef`, and 5 `!` non-null assertions.
     - Already reuses `CronScheduleBuilder`, `OneTimeScheduleFields`, `TimezoneCombobox`.
     - Prod consumers (3): `admin-run-schedule-modal.tsx`, `automations-panel.tsx`, `schedule-edit-modal.tsx`.
- **Proposed module and directory structure:**
  - `web/components/scratch/launcher/`:
    - `use-scratch-launch-options.ts` (project/placement options fetch, `skipNextFetchKeyRef`, capability catalog load, default adoption)
    - `use-scratch-launch-submit.ts` (`handleSubmit`, `stopAcceptedLaunch`, `launchIntent`, `launchAbortRef`, `submittingRef`, `acceptedRun` receipt)
    - `scratch-workspace-section.tsx` (project, placement, visibility, base/branch, workspaceName)
    - `scratch-runner-capabilities-section.tsx` (runner, workMode, reasoningEffort, `CapabilityGroup` for MCPs/rules/agents/restrictions)
    - `scratch-prompt-composer-section.tsx` (prompt, `useImagePaste`, attachments, `PastedImageStrip`, `ImageAttachButton`)
  - `web/components/schedules/automation-modal/`:
    - `automation-schedule-pure.ts` (`evaluateOneTimeLaunchOptions`, `buildSchedulePatch`, draft/patch types)
    - `use-one-time-schedule-preflight.ts` (launch options preflight fetch, retry nonce, stale ETag/revision refresh `refreshStaleOneTime`)
    - `use-automation-schedule-submit.ts` (`saveRecurring`, `saveOneTime`, `submitJson`, `removeRecurring`, `idempotencyCacheRef`)
    - `recurring-schedule-fields.tsx` & `one-time-schedule-section.tsx`
- **Public APIs to preserve:** `ScratchLauncher`, `ScratchLauncherProps` from `scratch-launcher.tsx`; all 11 exports from `automation-schedule-modal.tsx` (verify whether `AutomationScheduleMode`, `OneTimePreflightResult`, `AdminRecurringScheduleTarget`, `AutomationScheduleModalProps` are kept as public types).
- **UI and behavioral invariants:**
  - Scratch visibility defaults (`private`/`project`), `projectConversation` mode, `productSource` pinning, `linkedTaskId`, `onBusyChange` callback, `scratch-accepted-run-receipt` receipt + stop-before-navigation race protection (`openedRunIdRef`).
  - Automation modal: ETag/revision optimistic concurrency (`oneTimeEtag`, `oneTimeRevision`, `staleRefreshOccurred`), `idempotencyCacheRef`, `confirmingDelete` guard, and eliminating all 5 `!` non-null assertions.
- **Explicit implementation tasks:**
  - [ ] **Task 5.4:** Decompose `scratch-launcher.tsx` into `web/components/scratch/launcher/*`, preserving `ScratchLauncher` & `ScratchLauncherProps` facade; update `MIGRATED_B_SCOPE_FILES` in `b-scope-compliance.test.ts` and `ALLOWED_FILE_RULES` in `color-tokens.test.ts` if `#f27f4c` moves. *Logging:* Client-only — preserve existing localized error formatting (`formatLauncherError`).
  - [ ] **Task 5.5:** Decompose `automation-schedule-modal.tsx` into `web/components/schedules/automation-modal/*`, preserving all exports, removing the 5 `!` non-null assertions via explicit narrowing, and registering new `.tsx` files in `MIGRATED_B_SCOPE_FILES`. *Logging:* Client-only — preserve `apiErrors` localized messages.
- **Exact validation commands:**
  - `pnpm --filter maister-web typecheck`
  - `pnpm --filter maister-web exec eslint --quiet components/scratch/scratch-launcher.tsx components/scratch/launcher/ components/schedules/automation-schedule-modal.tsx components/schedules/automation-modal/`
  - `pnpm --filter maister-web test:unit components/scratch/__tests__/scratch-launcher.dom.test.ts components/scratch/__tests__/scratch-launcher-paste.dom.test.ts components/scratch/__tests__/scratch-visibility-controls.dom.test.ts components/chrome/__tests__/scratch-launch-popover.dom.test.ts components/schedules/__tests__/automation-schedule-modal.test.ts components/ui/__tests__/b-scope-compliance.test.ts styles/__tests__/color-tokens.test.ts lib/__tests__/i18n-client-namespaces.test.ts`
  - `pnpm --filter maister-web test:e2e -- --project=authed e2e/scratch-launch.spec.ts e2e/project-automations.spec.ts e2e/run-schedules.spec.ts`
- **Commit checkpoint:** **C8** (`refactor(web): decompose ScratchLauncher and AutomationScheduleModal`).

---

### Phase 6 — HITL and Decision Interfaces

Split into **Phase 6a** (`HitlDecisionControls`, pure stateless presentation & schema interpretation) and **Phase 6b** (`RunHitlResponse`, client submission controller, stored-answer view, and confirmation dialogs).

#### Phase 6a — HITL Decision Controls (`web/components/board/hitl-decision-controls.tsx`)

- **Objective:** Separate pure HITL schema parsers/coercers (`reviewLoopInfo`, `formFieldsFromSchema`, `coerceFormFieldValue`, `permissionOptionLabel`, `budgetBreachFromSchema`, `hookTripFromSchema`, `consensusHitlFromSchema`) and per-kind decision cards (`ConsensusHitlCard`, `BudgetBreachCard`, `HookTripCard`, `FormFieldControl`, `ReviewGateControls`) out of the 1,981L `hitl-decision-controls.tsx`, keeping the module hook-free and RSC-compatible.
- **Governing Specs (SDD):** `docs/system-analytics/hitl.md`, `docs/system-analytics/consensus.md`, `docs/system-analytics/execution-policy.md`, `docs/system-analytics/guardrail-hooks.md`, `docs/system-analytics/review-comments.md`, `docs/system-analytics/rework-session-selection.md` (`RWS`), `docs/system-analytics/structured-ask.md`.
- **TDD (`SPEC → RED → GREEN → REFACTOR`) & Edge-Case Matrix:**
  1. **RED:** Write failing unit tests targeting `hitl-schema-views.ts` edge cases not already duplicated in `hitl-decision-controls.test.ts`: `agent_question` `enum` coercion to `string` (preserving free-text entry), `reworkExhausted` boundary (`gateAttempt > maxLoops`), `planBlocked` approve disabling, malformed/unknown schema fallback returning `null` safely.
  2. **GREEN:** Extract `hitl-schema-views.ts`, `hitl-decision-labels.ts`, and the 5 decision card components; keep `hitl-decision-controls.tsx` hook-free (zero `"use client"`) and re-export all 24 symbols (grep monorepo including `__tests__/` before removing any unused type export).
  3. **REFACTOR:** Register new `.tsx` files in `MIGRATED_B_SCOPE_FILES`; verify zero server-side business rules duplicated in presentation.
- **Measurable acceptance criteria:** `HitlDecisionControls` dispatcher <200L; 0 `"use client"` directives added to `hitl-decision-controls.tsx` or pure schema helpers; all 24 exports & 39 `data-testid`s preserved; 0 `any`/`as unknown as`/`!`; all 5 owning unit/DOM suites green.
- **Current source-level findings:**
  - `hitl-decision-controls.tsx` (1,981L) is completely stateless (no `"use client"`, no hooks, 0 `any`, 0 `as unknown as`, 0 `!`), exporting 24 symbols (including 2 re-exports from `plan-review-view.ts` and 7 types/constants flagged unused outside the file — verify contract consumers before pruning; keep exported types that describe public helper return values).
  - Contains 9 substantial sub-components/helpers (`HitlDecisionControls` 644L, `ConsensusHitlCard` 234L, `ConsensusDraftCard` 109L, `FormFieldControl` 101L, `BudgetProgressBlock` 55L, `ConsensusExcerpt` 40L, `ConsensusTechnicalFailureRow` 36L, `CriticalityBadge` 26L, `budgetBreachFromSchema` 25L) and 39 `data-testid`s.
  - Prod consumers (3): `run-hitl-response.tsx`, `form-schema-builder.tsx` (Studio live preview!), `librarian-question.tsx` (`FormFieldControl`, `coerceFormFieldValue`).
- **Proposed module and directory structure (`web/components/board/hitl/`):**
  - `hitl-schema-views.ts` — pure schema narrowers/coercers (`reviewLoopInfo`, `FORM_FIELD_COERCERS`, `isJsonText`, `coerceFormFieldValue`, `formFieldsFromSchema`, `permissionOptionLabel`, `isRejectPermissionOption`, `budgetBreachFromSchema`, `hookTripFromSchema`, `consensusHitlFromSchema`, `fillTemplate`, `fillStringTemplate`, `labeledNumber`, plus associated types)
  - `hitl-decision-labels.ts` — `HitlDecisionControlsLabels`, `NodeInterruptOptionMatrixView`, `ReviewSchema`, `ReviewThreadCountsView`
  - `form-field-control.tsx` — `FormFieldControl` (reused by `librarian-question.tsx` via facade)
  - `consensus-hitl-card.tsx` — `ConsensusHitlCard`, `ConsensusDraftCard`, `ConsensusExcerpt`, `ConsensusDownloadLink`, `ConsensusTechnicalFailureRow`
  - `budget-breach-card.tsx` — `BudgetBreachCard`, `BudgetProgressBlock`, `optionById`, `budgetObservationText`
  - `hook-trip-card.tsx` — `HookTripCard` (`parseNoProgressDiagnostics` + toolCallTitle + resume/abort)
  - `review-gate-controls.tsx` — `ReviewGateControls` (PlanReviewOverview/Document/Assumptions, loop/thread chips, comments, approve open-thread warning, `reworkControls`, decision buttons)
  - `web/components/board/hitl-decision-controls.tsx` — thin dispatcher (~180L) + full backward-compatible re-exports
- **UI and behavioral invariants:**
  - Remains hook-free (no `"use client"` added) so both RSC and Client consumers keep identical bundle semantics.
  - `agent_question` `enum` fields continue coercing to `string` (`L1914`) so free text stays available alongside option chips.
  - Plan-review approve disabling (`planBlocked`), `reworkExhausted` (`gateAttempt > maxLoops`), and all 39 `data-testid`s preserved verbatim.
- **Explicit implementation tasks:**
  - [ ] **Task 6.1:** Extract pure schema parsers & coercers (`L67-621`) → `web/components/board/hitl/hitl-schema-views.ts` and label interfaces → `hitl-decision-labels.ts`. Keep all existing named exports re-exported from `hitl-decision-controls.tsx`. *Logging:* Pure helpers — no logs.
  - [ ] **Task 6.2:** Extract `FormFieldControl`, `ConsensusHitlCard` cluster, `BudgetBreachCard`, `HookTripCard`, and `ReviewGateControls` into `web/components/board/hitl/*`; reduce `HitlDecisionControls` to a clean kind dispatcher (~180L) and add all new `.tsx` files to `MIGRATED_B_SCOPE_FILES` in `b-scope-compliance.test.ts`. *Logging:* None.
- **Exact validation commands:**
  - `pnpm --filter maister-web typecheck`
  - `pnpm --filter maister-web exec eslint --quiet components/board/hitl-decision-controls.tsx components/board/hitl/`
  - `pnpm --filter maister-web test:unit components/board/__tests__/hitl-decision-controls.test.ts components/board/__tests__/consensus-hitl-card.dom.test.ts lib/flows/editor/__tests__/form-schema-edit.test.ts components/flows/__tests__/form-schema-builder.test.ts components/ui/__tests__/b-scope-compliance.test.ts`
- **Commit checkpoint:** **C9** (`refactor(web): decompose HitlDecisionControls schema views and decision cards`).

#### Phase 6b — HITL Response Submission (`web/components/board/run-hitl-response.tsx`)

- **Objective:** Decompose `LegacyRunHitlResponse` (1,246L, 19 `useState`, 3 `useRef`, 3 `useEffect`) in `web/components/board/run-hitl-response.tsx` into a request-keyed controller hook, server-aligned label mapper, stored-answer card, and confirmation dialogs, strictly preserving request identity, permission incarnation handling, rework confirmation fingerprints, and server-driven state transitions.
- **Governing Specs (SDD):** `docs/system-analytics/hitl.md` (respond refusal table & `_closed` answer semantics), `docs/system-analytics/rework-session-selection.md` (`POST review-feedback-preview` fingerprint), `docs/system-analytics/structured-ask.md`, `docs/system-analytics/client-messages.md` (`CMSG-01..08`), `docs/api/web.openapi.yaml` (HITL respond & rework preview routes).
- **TDD (`SPEC → RED → GREEN → REFACTOR`) & Edge-Case Matrix:**
  1. **RED:** Verify existing 5 HITL DOM/unit suites and add targeted RED test(s) only for any uncovered edge case in `useHitlResponseController`: (a) stale `requestKey` response discarded after `hitlRequestId` changes mid-flight; (b) `shouldRefreshPreviewOnRespondError` strips `confirmationFingerprint` and preserves prior error; (c) `budget_breach` `claimStage === "failed"` stays replaceable (`budgetClaimCanBeReplaced = true`); (d) `sessionEnded` hides Retry Delivery; (e) `isStaleViewErrorCode` calls `router.refresh()`.
  2. **GREEN:** Extract `build-hitl-labels.ts`, `use-hitl-response-controller.ts`, `hitl-stored-answer-card.tsx`, and `hitl-confirmation-dialogs.tsx`, keeping direct `useTranslations("run")` / `useTranslations("structuredAsk")` per `CMSG-03`.
  3. **REFACTOR:** Register new `.tsx` files in `MIGRATED_B_SCOPE_FILES`, run `pnpm validate:contracts` to verify zero OpenAPI drift on HITL routes, and verify zero server-rule duplication.
- **Measurable acceptance criteria:** `run-hitl-response.tsx` <150L; exact request payloads, confirmation fingerprints, `submissionOrdinal` dedup, and 8s `responseSlow` timer preserved; `pnpm validate:contracts`, `i18n-client-namespaces`, `b-scope-compliance`, all 5 unit/DOM tests, and 4 Playwright E2E specs pass first-attempt.
- **Current source-level findings:**
  - `RunHitlResponse` (`L181-217`) short-circuits valid `versionedStructuredAskPublicationSchema` declarations to `<RunStructuredAskCard key={props.hitlRequestId} />` before mounting `LegacyRunHitlResponse`.
  - `LegacyRunHitlResponse` (`L219-1464`) combines: request-keyed async state + `activeRequestKey`/`submissionOrdinal` race protection, `post()` (123L), `previewReviewRework()` (68L), budget restart/park/abandon handlers, a 200L i18n label map (`L826-1025`), stored-answer replay UI (`L1117-1223`), and 3 `ConfirmDialog`s (`L1239-1461`).
  - Prod consumers (2): `web/app/(app)/runs/[runId]/layout.tsx` and `web/components/inbox/hitl-panel.tsx`.
- **Proposed module and directory structure (extending `web/components/board/hitl/`):**
  - `build-hitl-labels.ts` — `buildHitlDecisionLabels(t, opts)` (extracting L826–1025 while `useTranslations("run")` stays directly inside the Client Component per CMSG-03!)
  - `use-hitl-response-controller.ts` — request-keyed state/refs/effects (`requestKey = ${runId}:${hitlRequestId}`, `activeRequestKey`, `submissionOrdinal`, 8s `responseSlow` timer, `storedActionRef` focus), `reportError`, `post`, `previewReviewRework`, `confirmReviewRework`, budget/form/decision handlers
  - `hitl-stored-answer-card.tsx` — `HitlResponseStatus` + stored/recorded answer view (`hitl-answer-recorded` / `hitl-answer-stored`, `viaToken`, Retry Delivery / Refresh Answer, `sessionEnded` suppression)
  - `hitl-confirmation-dialogs.tsx` — `BudgetRestartPreviewDialog`, `ReviewReworkPreviewDialog`, `BudgetAbandonConfirmDialog`
  - `web/components/board/run-hitl-response.tsx` — preserves `RunHitlResponse` + `RunHitlResponseProps` (~120L)
- **UI and behavioral invariants:**
  - `activeRequestKey.current === requestKey` checked after every `await`; `submissionOrdinal` preserves `hitl-terminal:${submissionId}` toast dedup.
  - `confirmReviewRework` sends `confirmationFingerprint` ONLY when `workspacePolicy !== "keep"` and `preview.confirmationFingerprint` is present; on `shouldRefreshPreviewOnRespondError`, strips `confirmationFingerprint` and refreshes preview with `preserveError: true`.
  - `budget_breach` `claimStage === "failed"` keeps `budgetClaimCanBeReplaced = true` (does not lock into `isStored`); network catch on restart caches `{ optionId: "restart", restartLaunch }` for safe replay.
  - `sessionEnded` (`errorReasons.session_ended*`) hides Retry Delivery; `isStaleViewErrorCode` triggers `startTransition(() => router.refresh())`.
  - Zero server-side HITL business rules duplicated in presentation; UI stays strictly aligned with `web/lib/services/hitl/*`.
- **Explicit implementation tasks:**
  - [ ] **Task 6.3:** Extract `buildHitlDecisionLabels` (`L826-1025`), `HitlStoredAnswerCard` (`L91-128, L1117-1223`), and `HitlConfirmationDialogs` (`L1239-1461`) into `web/components/board/hitl/*` (keeping direct `useTranslations("run")` / `useTranslations("structuredAsk")` calls per `i18n-client-namespaces.test.ts`). *Logging:* None.
  - [ ] **Task 6.4:** Extract `useHitlResponseController` (`L244-824`) into `web/components/board/hitl/use-hitl-response-controller.ts` and compose thin `RunHitlResponse` + `LegacyRunHitlResponse` in `run-hitl-response.tsx`; update `MIGRATED_B_SCOPE_FILES` in `b-scope-compliance.test.ts`. *Logging:* Preserve `feedback?.error` / localized diagnostic code surfacing without leaking secrets.
- **Exact validation commands:**
  - `pnpm --filter maister-web typecheck`
  - `pnpm --filter maister-web exec eslint --quiet components/board/run-hitl-response.tsx components/board/hitl/`
  - `pnpm --filter maister-web test:unit components/board/__tests__/run-hitl-response.test.ts components/board/__tests__/run-hitl-operator.dom.test.ts components/board/__tests__/hitl-response-stale-view.dom.test.ts components/board/__tests__/run-hitl-response-progress.dom.test.ts components/inbox/__tests__/hitl-panel.test.ts components/ui/__tests__/b-scope-compliance.test.ts lib/__tests__/i18n-client-namespaces.test.ts`
  - `pnpm validate:contracts`
  - `pnpm --filter maister-web test:e2e -- --project=authed e2e/m11a-review-rework.spec.ts e2e/consensus-resolution.spec.ts e2e/r1-structured-ask.spec.ts e2e/inbox.spec.ts`
- **Commit checkpoint:** **C10** (`refactor(web): decompose RunHitlResponse controller, stored view, and confirm dialogs`).

---

### Phase 7 — Conversations and Transcript Architecture

Split into **Phase 7a** (`LibrarianPanel` + `useSpaceDiscussion`) and **Phase 7b** (`RunTranscriptHistory` + `ScratchConversation`).

#### Phase 7a — Librarian Panel & Space Discussions (`librarian-panel.tsx`, `use-space-discussion.ts`)

- **Objective:** Decompose `web/components/librarian/librarian-panel.tsx` (2,262L; 33 `useState`, 18 `useRef`, 11 `useEffect`, 5 `!`) and `web/components/spaces/use-space-discussion.ts` (1,222L; 16 `useState`, 12 `useRef`, 8 `useEffect`, 2 `!`), isolating personal Librarian vs existing Space discussion vs new Space discussion lifecycles while unifying their shared presentation shell (`usePanelPresentation`) and keeping authority, drafts, attachments, memory disclosure, and SSE subscriptions strictly isolated.
- **Governing Specs (SDD):** `docs/system-analytics/librarian-surface.md` (`LUI`), `docs/system-analytics/librarian-conversation.md` (`LCV`), `docs/system-analytics/librarian-memory.md` (`LMM`), `docs/system-analytics/space-discussions.md` (`SDS`), `docs/system-analytics/clipboard-image-paste.md` (`CLIP`), `docs/system-analytics/client-messages.md` (`CMSG-01..08`), `docs/api/async/librarian-stream.asyncapi.yaml`, `docs/api/async/space-discussions.asyncapi.yaml`, `docs/screens/chrome/librarian-panel.md`.
- **TDD (`SPEC → RED → GREEN → REFACTOR`) & Edge-Case Matrix:**
  1. **RED:** Write focused pure unit tests for `space-discussion-messages.ts` (BigInt `seq` ordering, duplicate-seq dedup, retryable status) and `space-discussion-draft.ts` (`DRAFT_SYNC_EVENT` / `THREAD_SYNC_EVENT` isolation across `discussionId` & `ownerId` so drafts never cross users/Spaces/discussions); verify existing `panel.dom.test.ts`, `panel-image-paste.dom.test.ts`, and `discussion-image-paste.dom.test.ts` cover Space 401/403/404 `accessLost` fail-closed + docked Escape isolation + personal-mode switch hook ordering.
  2. **GREEN:** Decompose `use-space-discussion.ts` → `components/spaces/discussion/*` and `librarian-panel.tsx` → `components/librarian/panel/*`; unify `usePanelPresentation` cleanly across all 3 modes (DRY without merging distinct personal vs Space semantics — SRP!); atomically update `b-scope-compliance.test.ts` (3 `<textarea` line pins + `MIGRATED_B_SCOPE_FILES`) and `panel.dom.test.ts` (`UT-LUI-08` `sources`).
  3. **REFACTOR:** Eliminate all 7 `!` assertions (`librarian-panel.tsx` 5 + `use-space-discussion.ts` 2), check monorepo test references before removing any export, and run `pnpm validate:contracts` (AsyncAPI pointer-only stream parity).
- **Measurable acceptance criteria:** `librarian-panel.tsx` router shell <150L and `use-space-discussion.ts` facade <150L; 0 cross-context draft/attachment/SSE leaks; 1 unified `usePanelPresentation`; 0 `!` assertions; `UT-LUI-08`, `b-scope-compliance.test.ts`, `i18n-client-namespaces.test.ts`, `pnpm validate:contracts`, all 7 unit/DOM tests, and 3 Playwright E2E specs pass first-attempt.
- **Current source-level findings:**
  - `librarian-panel.tsx` hosts 3 distinct keyed conversation modes (`SpaceDiscussionLibrarianPanel` 406L, `SpaceNewLibrarianPanel` 303L, `LibrarianPanelBody` 1,190L) plus `usePanelPresentation` (87L — currently duplicated inside `LibrarianPanelBody` with extra `wasPeekSuspended` & `savedScrollRef` handling!).
  - `use-space-discussion.ts` mixes localStorage/Broadcast-style `DRAFT_SYNC_EVENT` + `THREAD_SYNC_EVENT` cross-tab/cross-surface sync, pure BigInt message merging, a 241L SSE `EventSource` + visibility + access-probe lifecycle (`L464-705`), and 8 mutation actions (`loadOlder`, `sendMessage`, `actOnTurn`, `putViewerState` with 409 retry, `toggleArchive`, `markReadThrough`, `previewBind`, `confirmBind`).
  - **Three mandatory static-analysis guards MUST be updated atomically in this commit:**
    1. `web/components/ui/__tests__/b-scope-compliance.test.ts:301-303`: line-numbered native `<textarea` exemptions (`librarian-panel.tsx:656`, `:977`, `:2025`) + `MIGRATED_B_SCOPE_FILES` for all new `.tsx` files!
    2. `web/components/librarian/__tests__/panel.dom.test.ts:997-1006` (`UT-LUI-08`): reads `librarian-panel.tsx` from disk to verify all `t("...")` keys exist in `en.json` — add the new `components/librarian/panel/*.tsx` files to `sources` so coverage is preserved!
    3. `web/lib/__tests__/i18n-client-namespaces.test.ts`: every extracted client component keeps direct literal `useTranslations(...)` from `next-intl`.
- **Before-and-After State & Subscription Ownership:**
  ```text
  LibrarianPanel (router shell keyed by routeContext — ZERO cross-context state bleed)
    ├─ [mode=space_discussion] -> SpaceDiscussionLibrarianPanel (key="${ownerId}:discussion:${id}")
    │     ├─ usePanelPresentation (unified: resize + modal a11y + focus restore)
    │     └─ useSpaceDiscussion (streamEnabled=false when on /product/discussions/:id -> receives THREAD_SYNC_EVENT!)
    ├─ [mode=space_new]        -> SpaceNewLibrarianPanel (key="${ownerId}:space:${id}")
    │     ├─ usePanelPresentation
    │     └─ spaceNewDiscussionDraftKey + POST /api/space-discussions
    └─ [mode=personal]         -> PersonalLibrarianPanel (key="${ownerId}")
          ├─ usePanelPresentation (with suspended/wasPeekSuspended + savedScrollRef restore hook)
          ├─ usePersonalLibrarianConversation (refresh, historyGeneration/segment/accessVersion guards, readOlderMessages, scroll/read-cursor, mutations)
          └─ PersonalLibrarianDialogs (reset confirm, clear preview confirm, PersonalMemoryForgetDialog, LibrarianMemoryDialog)

  useSpaceDiscussion (web/components/spaces/use-space-discussion.ts facade)
    ├─ web/components/spaces/discussion/space-discussion-draft.ts   (draft keys, DRAFT_SYNC_EVENT, THREAD_SYNC_EVENT)
    ├─ web/components/spaces/discussion/space-discussion-messages.ts (BigInt seq merge, retryable status)
    ├─ web/components/spaces/discussion/use-space-discussion-stream.ts (SSE EventSource + visibility + 401/403/404 access probe)
    └─ web/components/spaces/discussion/space-discussion-actions.ts (loadOlder, sendMessage, turn actions, viewer-state 409 retry, bind preview/confirm)
  ```
- **Public APIs to preserve:** `LibrarianPanel`, `draftStorageKey`, `attachableSubject`, `refusalKey` from `librarian-panel.tsx`; all 8 exports from `use-space-discussion.ts`; all 27 `data-testid`s in Librarian panel.
- **UI and behavioral invariants:**
  - Personal mode switch inside Space panels MUST continue running all parent hooks before returning `<PersonalLibrarianPanel key={ownerId} onReturnToSpace={...} />` (`panel-image-paste.dom.test.ts:304`).
  - Docked Escape stays on the panel root (never `window`) so nested modal/lightbox Escape does not dismiss the docked drawer (`panel-image-paste.dom.test.ts:237`).
  - `appliedAccess === accessTick` continues gating personal `<LibrarianWork>` and receipts; Space 401/403/404 fails closed (`accessLost`), clears state, closes SSE, and broadcasts `accessLost: true`.
  - All 3 native `<textarea>` composers preserve native caret selection, paste/drop image staging, `imagePaste.fingerprint` idempotency invalidation, and draft preservation on failure.
  - Eliminate all 5 `!` in `librarian-panel.tsx` and 2 `!` in `use-space-discussion.ts` where provably safe.
- **Explicit implementation tasks:**
  - [ ] **Task 7.1:** Decompose `use-space-discussion.ts` into `web/components/spaces/discussion/{space-discussion-draft,space-discussion-messages,use-space-discussion-stream,space-discussion-actions}.ts`, preserving `use-space-discussion.ts` as the exact public hook facade. *Logging:* Client-only — preserve error-key classification (`errorKey`).
  - [ ] **Task 7.2:** Decompose `librarian-panel.tsx` into `web/components/librarian/panel/{librarian-panel-helpers,use-panel-presentation,panel-shell,space-discussion-panel,space-new-panel,personal-librarian-panel,personal-librarian-dialogs,use-personal-librarian}.ts(x)`. Unify `usePanelPresentation` cleanly across all 3 modes (with optional `suspended` & `onRestoreScroll` hooks). *Logging:* Client-only — preserve `refusalKey` and localized alerts.
  - [ ] **Task 7.3:** Atomically update `b-scope-compliance.test.ts` (move the 3 `<textarea` exemptions to their exact new file:line locations and add new `.tsx` files to `MIGRATED_B_SCOPE_FILES`) and `panel.dom.test.ts` (`UT-LUI-08` `sources` array). *Logging:* Test update only.
- **Exact validation commands:**
  - `pnpm --filter maister-web typecheck`
  - `pnpm --filter maister-web exec eslint --quiet components/librarian/librarian-panel.tsx components/librarian/panel/ components/spaces/use-space-discussion.ts components/spaces/discussion/`
  - `pnpm --filter maister-web test:unit components/librarian/__tests__/panel.dom.test.ts components/librarian/__tests__/panel-image-paste.dom.test.ts components/runs/__tests__/surface-disclosure-wiring.dom.test.ts components/spaces/__tests__/discussion-image-paste.dom.test.ts lib/attachments/__tests__/clipboard-images.test.ts components/ui/__tests__/b-scope-compliance.test.ts lib/__tests__/i18n-client-namespaces.test.ts`
  - `pnpm validate:contracts`
  - `pnpm --filter maister-web test:e2e -- --project=authed e2e/librarian-panel.spec.ts e2e/clipboard-image-paste.spec.ts e2e/spaces-delivery.spec.ts`
- **Commit checkpoint:** **C11** (`refactor(web): decompose LibrarianPanel and useSpaceDiscussion`).

#### Phase 7b — Run Transcript History & Scratch Conversation (`run-transcript-history.tsx`, `scratch-conversation.tsx`)

- **Objective:** Decompose `web/components/runs/run-transcript-history.tsx` (1,579L; `RunTranscriptHistory` 1,340L, `refresh` 388L, 21 `useRef`s, 12 `!` non-null assertions) and `web/components/scratch/scratch-conversation.tsx` (1,300L; `ScratchConversationView` 1,151L, 11 `useState`, 6 `useEffect`) into pure window/merge algorithms, cohesive scroll/anchoring & pagination hooks, and clean presentation views while strictly preserving shared SSE subscriptions (zero polling / zero duplicate EventSources!), latest-first loading, scroll anchoring, and Scratch queueing/steering semantics.
- **Governing Specs (SDD):** `docs/system-analytics/run-trace.md` (`TRC`), `docs/system-analytics/run-peek-navigation.md`, `docs/system-analytics/run-peek-data.md`, `docs/system-analytics/scratch-runs.md`, `docs/system-analytics/scratch-input-delivery.md`, `docs/system-analytics/client-messages.md` (`CMSG-01..08`), `docs/api/async/web-runs.asyncapi.yaml`.
- **TDD (`SPEC → RED → GREEN → REFACTOR`) & Edge-Case Matrix:**
  1. **RED:** Write failing pure unit suite `web/components/runs/__tests__/transcript-window-model.test.ts` BEFORE extracting `transcript-window-model.ts`, covering: (a) `mergeRefresh` canonical seq ordering & duplicate prevention; (b) `mergeRefreshedWindows` multi-page reconciliation; (c) `appendPortion` splitting at `MAX_PORTION_BYTES` / `MAX_RETAINED_RECORDS` / `MAX_PAGES` bounds; (d) `productReadingPositions` LRU eviction at cap 20; (e) empty-page boundary (replacing all 12 `!` non-null assertions safely!).
  2. **GREEN:** Extract `web/components/runs/transcript-history/*` and `web/components/scratch/conversation/*`, keeping single shared `useRunPageStream()` subscription (zero polling / zero second `EventSource`), `adoptFailure` 403/404 fail-closed clear, and `transcript_attempt_changed` reset.
  3. **REFACTOR:** Eliminate all 12 `!` assertions in `run-transcript-history*`, register new `.tsx` files in `MIGRATED_B_SCOPE_FILES`, verify zero unused hooks/refs.
- **Measurable acceptance criteria:** `RunTranscriptHistory` <260L and `ScratchConversationView` <260L; 0 `!` non-null assertions in `run-transcript-history*`; 100% pass on new `transcript-window-model.test.ts`, all 7 unit/DOM tests, `b-scope-compliance`, `i18n-client-namespaces`, and 4 Playwright E2E specs (proving scroll anchoring, cursor pagination, child peek, and Scratch steering).
- **Current source-level findings:**
  1. `web/components/runs/run-transcript-history.tsx`:
     - Pure helpers (`L31-237`): `productReadingPositions` LRU cache (cap 20), `fetchTranscriptPage`, `retainedQuery`, `mergeRefresh` (45L), `mergeRefreshedWindows` (37L), `retainedRecordCount`, `appendPortion` (28L).
     - `RunTranscriptHistory` (`L239-1578`): 21 `useRef`s managing 4 distinct state domains: (a) network/generation/attempt concurrency (`controller`, `navigation`, `generation`, `revision`, `previousAttempt`, `seenBoundaries`, `activeWindow`); (b) scroll & anchor geometry (`host`, `end`, `following`, `positioned`, `scrollPosition`, `pendingAnchor`, `pendingBottom`); (c) live catch-up state (`historyRef`, `errorRef`, `liveCatchup`, `latestObserved`); (d) stable callback refs (`refreshRef`, `navigateRef`, `jumpRef`).
     - **12 `!` non-null assertions** (`pages.at(-1)!`, `updated.at(-1)!`, `bounded.at(-1)!`) can all be eliminated cleanly via a typed `NonEmptyPages` helper or `const last = pages.at(-1); if (!last) ...` guard!
     - Prod consumers (4): `product/shared/[runId]/page.tsx`, `runs/[runId]/layout.tsx`, `run-peek-transcript.tsx`, `run-transcript-panel.tsx`.
     - **Zero unit tests currently cover `mergeRefresh`, `mergeRefreshedWindows`, `appendPortion`, or `retainedRecordCount`!** Adding focused pure unit characterization tests before extraction will lock those invariants permanently.
  2. `web/components/scratch/scratch-conversation.tsx`:
     - Consumes `useScratchDetailPage`, `useRunPageStream`, `useCoalescedRefresh`.
     - Combines: Scratch history pagination & focus restoration (`historyNavigation`, `restoreNavigationFocus`), live HITL/permission answering (`pendingHitlKey`, `activeHitlRequestKey`, `localAnswer`, `hitlError`), capability catalog + live command fetching (`projectCatalogState`, `liveCommandsState`), message sending/queueing/steering/recovery (`pendingAction`, `branchDraft`, `deliveryNotice`), and header info propagation (`onHeaderInfo`).
     - Prod consumers (3): `scratch-result-workspace.tsx`, `local-package-editor.tsx`, `studio-ai-tab.tsx`.
- **Proposed module and directory structure:**
  - `web/components/runs/transcript-history/`:
    - `transcript-window-model.ts` — pure page-window math & constants (`MAX_PAGES`, `MAX_RETAINED_RECORDS`, `MAX_PORTION_BYTES`, `MAX_RETAINED_BYTES`, `fetchTranscriptPage`, `retainedQuery`, `mergeRefresh`, `mergeRefreshedWindows`, `retainedRecordCount`, `appendPortion`, `dedupeTranscriptMessages`, `productReadingPositions` LRU cache) — 0 `!` assertions
    - `use-transcript-scroll-anchor.ts` — `scrollOwner`, `viewport`, `retainScroll`, `useLayoutEffect` anchor/bottom restoration, `onScroll`/`onViewportChange` listeners (`NEAR_EDGE_PX`, `BOTTOM_PX`, nested peek `paddingBottom` & `parentPeekOpen` suppression)
    - `use-transcript-history-loader.ts` — `boundPages`, coalesced `refresh` split into `loadInitialOrReset`, `refreshVisibleWindow`, `catchUpLiveTail`, plus `navigate(direction)` & `jumpToLatest`, wired to existing `useRunPageStream` & `useRunPeek`
  - `web/components/scratch/conversation/`:
    - `use-scratch-composer-catalog.ts` (project capability catalog + live session commands effects `L291-363`)
    - `use-scratch-hitl-responder.ts` (active/latest HITL request key tracking, `localAnswer`, permission & question submission)
    - `use-scratch-session-actions.ts` (send/queue/steer/stop/recover/branch mutations, `pendingAction`, `deliveryNotice`)
    - `scratch-status-banners.tsx` (`scratch-context-limit`, `scratch-dispatch-unknown`, `scratch-host-paused`, `scratch-startup-blocked`, `scratch-turn-quarantined`)
- **Public APIs to preserve:** `RunTranscriptHistory` from `run-transcript-history.tsx`; `ScratchConversation`, `ScratchHeaderInfo` from `scratch-conversation.tsx`. All `data-testid`s (`run-transcript-history`, `transcript-earlier`, `transcript-history-loading`, `transcript-jump-latest`, `transcript-later`, `transcript-tail`, and all 10 `scratch-*` testids).
- **UI and behavioral invariants:**
  - Single shared SSE connection via `useRunPageStream()` — NEVER open a second `EventSource` or polling loop.
  - `[overflow-anchor:none]`, pixel-accurate anchor restoration across earlier-page prepend, `seenBoundaries` duplicate-fetch prevention, `transcript_attempt_changed` reset, and `403`/`404` fail-closed history clear (`adoptFailure`).
  - Scratch message ordering, queue admission, steering, recovery, Studio AI tab (`studio-ai-tab.tsx` & `local-package-editor.tsx`) integration, and `onHeaderInfo` callback semantics preserved identically.
- **Explicit implementation tasks:**
  - [ ] **Task 7.4:** Add characterization unit tests (`web/components/runs/__tests__/transcript-window-model.test.ts`) for `mergeRefresh`, `mergeRefreshedWindows`, `appendPortion` (byte/count cap split), and `retainedRecordCount`; then extract `web/components/runs/transcript-history/*` eliminating all 12 `!` non-null assertions in `run-transcript-history.tsx`. *Logging:* Client-only — no new logs.
  - [ ] **Task 7.5:** Decompose `scratch-conversation.tsx` into `web/components/scratch/conversation/*`, keeping `ScratchConversation` & `ScratchHeaderInfo` exports intact and registering new `.tsx` files in `MIGRATED_B_SCOPE_FILES` in `b-scope-compliance.test.ts`. *Logging:* Client-only — preserve localized error banners.
- **Exact validation commands:**
  - `pnpm --filter maister-web typecheck`
  - `pnpm --filter maister-web exec eslint --quiet components/runs/run-transcript-history.tsx components/runs/transcript-history/ components/scratch/scratch-conversation.tsx components/scratch/conversation/`
  - `pnpm --filter maister-web test:unit components/runs/__tests__/transcript-window-model.test.ts components/runs/__tests__/surface-disclosure-wiring.dom.test.ts components/scratch/__tests__/scratch-conversation-delivery.dom.test.ts components/scratch/__tests__/scratch-hitl-operator.dom.test.ts components/studio/__tests__/studio-ai-tab.dom.test.ts components/workbench/__tests__/media-review-surfaces.dom.test.ts components/ui/__tests__/b-scope-compliance.test.ts lib/__tests__/i18n-client-namespaces.test.ts`
  - `pnpm --filter maister-web test:e2e -- --project=authed e2e/run-transcript-history.spec.ts e2e/child-run-peek.spec.ts e2e/scratch-detail.spec.ts e2e/studio-ai-assistant.spec.ts`
- **Commit checkpoint:** **C12** (`refactor(web): decompose RunTranscriptHistory and ScratchConversation`).

---

### Phase 8 — Flow Editing and Studio

- **Objective:** Decompose `web/components/flows/node-form/node-side-form.tsx` (2,083L; `NodeSideForm` 1,683L, 2 `as unknown as` casts) and `web/components/studio/local-package-editor.tsx` (1,371L; `LocalPackageEditor` 1,105L, 22 `useState`, 13 `useCallback`, 3 `useEffect`) along typed node-kind and editor-concern boundaries, preserving Flow DSL unknown-field round-tripping, edit-lock ownership, dirty state, and compatibility across `FlowGraphEditor` and Studio's `FlowNodeInspector`.
- **Governing Specs (SDD):** `docs/flow-dsl.md`, `docs/system-analytics/flows.md`, `docs/system-analytics/flow-settings.md`, `docs/system-analytics/flow-studio.md`, `docs/system-analytics/local-packages.md`, `docs/system-analytics/ai-output-repair.md` (`AOR` / ADR-252 `engineMin` 3.18.0 gating), `docs/system-analytics/client-messages.md` (`CMSG-01..08`), `docs/screens/studio/editor.md`.
- **TDD (`SPEC → RED → GREEN → REFACTOR`) & Edge-Case Matrix:**
  1. **RED:** Write failing pure unit tests (`web/components/flows/node-form/__tests__/node-patch-helpers.test.ts`) BEFORE extracting `node-patch-helpers.ts`, asserting: (a) unknown/future Flow DSL keys on `NodeDef` round-trip byte-for-byte through every patcher; (b) actor-vs-runner XOR selection (`setNodeActorSource`) clears the opposing field without losing sibling settings; (c) `readOnly === true` never emits mutations; (d) `engineMin < 3.18.0` preserves existing AI output-repair block read-only without silent stripping.
  2. **GREEN:** Extract `node-patch-helpers.ts` + 6 node-section components under `web/components/flows/node-form/` and `web/components/studio/local-editor/*`, updating `color-tokens.test.ts` (`ALLOWED_FILE_RULES` for `#000000`) and `b-scope-compliance.test.ts` (`MIGRATED_B_SCOPE_FILES`) atomically.
  3. **REFACTOR:** Replace raw `as unknown as` casts in `node-side-form.tsx` with the single typed unknown-preserving patch helper; verify monorepo references before removing any export; verify zero changes to serialized YAML manifests.
- **Measurable acceptance criteria:** `NodeSideForm` <240L and `LocalPackageEditor` <240L composition roots; 0 raw `as unknown as` in `node-side-form.tsx`; 100% unknown-field round-trip fidelity; `node-patch-helpers.test.ts`, `node-side-form.test.ts`, `output-repair-roundtrip.test.ts`, `local-package-editor-blocking.test.ts`, `color-tokens.test.ts`, `b-scope-compliance.test.ts`, `i18n-client-namespaces.test.ts`, and 4 Playwright E2E specs pass first-attempt.
- **Current source-level findings:**
  1. `web/components/flows/node-form/node-side-form.tsx`:
     - Already delegates `wait` nodes to existing sibling `WaitFields` (`web/components/flows/node-form/wait-fields.tsx`) and gates to `GateForm` (`gate-form.tsx`), and reuses `MultiSelectField`, `ReferenceCombobox`, `SchemaRefField`, `StringListField`!
     - Yet `NodeSideForm` still inlines ~1,680L covering: generic record patching (`const n = node as unknown as Rec; onChange(next as unknown as NodeDef)` at L470, L482 — note unknown-field preservation MUST be retained via a typed patch helper rather than raw `as unknown as`!), actor/runner/session/enforcement settings, `ai_coding` / `command` / `check` / `judge` / `human` / `form` / `decide` / `consensus` / `delegate` sections, input/output/artifact produces, workspace policy, hooks, retry/rework + AI output repair (`engineMin` 3.18.0 gating — ADR-252), transitions editor, and presentation color/icon section!
     - **Static compliance trap:** `web/styles/__tests__/color-tokens.test.ts:18` pins `["components/flows/node-form/node-side-form.tsx", new Set(["#000000"])]` for `<input type="color" value={presentation?.color ?? "#000000"} />` (L2074)! Moving presentation controls into a child file requires updating `ALLOWED_FILE_RULES` atomically!
     - Prod consumers (3): `flow-graph-editor.tsx`, `studio/flow-node-inspector.tsx`, `lib/flows/node-side-form-labels.ts`.
  2. `web/components/studio/local-package-editor.tsx`:
     - Coordinates 22 `useState` variables across: package draft file loading & dirty tracking (`flowEditorDirty`, `packageFilesDirty`, `draftFiles`, `draftSource`, `beforeunload` warning effect), edit-lock banner & recovery (`useEditorLock`, `LockBanner`), catalog/upstream diff & divergence (`diffRefresh`, `changedCount`, `divergenceOpen`, `divergenceElement`, `reviewOpen`), publish & create-flow dialogs (`publishOpen`, `createFlowOpen`, `createFlowBusy`, `createFlowError`, `recoveringCreation`), Studio AI assistant panel (`useLibrarianHostComposer`, `aiOpen`, `aiHeader`, `assistantBusy`), and runner-sources fetch.
     - Prod consumer (1): `web/app/(app)/studio/edit/[id]/[[...path]]/page.tsx`.
- **Proposed module and directory structure:**
  - Extending `web/components/flows/node-form/`:
    - `node-patch-helpers.ts` — typed unknown-field-preserving node patchers (`patchNodeRecord`, `setNodeSetting`, `setNodeActorSource`, `setNodeSession`, `setNodeEnforcement`, `setNodeTransition`) replacing raw `as unknown as` with a single documented narrow record helper preserving all unknown DSL keys verbatim!
    - `node-actor-settings-section.tsx` — actor/runner XOR selector, session group selector, capability/MCP multiselect, enforcement rules, workspace policy
    - `node-consensus-section.tsx` — consensus participants, drafts, rounds, resolution settings
    - `node-decide-section.tsx` — `decide` node cases/branches editor
    - `node-hooks-rework-section.tsx` — guardrail hooks, retry/rework policy, and ADR-252 AI output repair controls (gated by `engineMin`)
    - `node-io-transitions-section.tsx` — input/output/produces/schema-ref, `NodeTargetField`, transitions editor, delegation controls
    - `node-presentation-section.tsx` — presentation style/color controls (update `color-tokens.test.ts` `ALLOWED_FILE_RULES` atomically!)
    - `web/components/flows/node-form/node-side-form.tsx` — preserves all 6 exports (`NodeSideForm`, `NodeSideFormLabels`, `HooksFormLabels`, `DecideFormLabels`, `ConsensusFormLabels`, `NodePresentationStyle`) (~220L composition)
  - New `web/components/studio/local-editor/`:
    - `use-local-package-draft.ts` — draft files/diff count/runner sources fetch effects, `flowEditorDirty`/`packageFilesDirty` unified dirty guard + `beforeunload` listener, `flowYamlRef`
    - `use-local-package-actions.ts` — `createFlow`, creation recovery, import/sync/publish modal coordination
    - `local-editor-header-and-banners.tsx` — breadcrumbs, dirty/commit indicators, `LockBanner`, `Banner`, blocking validation banner
    - `local-editor-ai-drawer.tsx` — Studio AI assistant header/toggle/panel composition (`StudioAiTab` + `useLibrarianHostComposer`)
    - `local-editor-dialogs.tsx` — `ChangeReviewDialog`, `PublishDialog`, `CreateFlowDialog`, `UpstreamDivergenceDrawer`
    - `web/components/studio/local-package-editor.tsx` — preserves `LocalPackageEditor`, `LocalPackageEditorLabels`, `LockSnapshot` (~220L)
- **UI and behavioral invariants:**
  - Unknown/unsupported Flow DSL fields round-trip **byte-for-byte** without silent stripping (`output-repair-roundtrip.test.ts`, `node-side-form.test.ts`).
  - `readOnly === true` stays a strict defense-in-depth no-op across every extracted editor section.
  - Runner XOR agent invariant (`patchSourceSelection`), `engineMin` 3.18.0 output-repair gating, editor dirty warnings, edit-lock blocking (`local-package-editor-blocking.test.ts`), draft vs published revision separation, and all 25 + 22 `data-testid`s preserved verbatim.
- **Explicit implementation tasks:**
  - [ ] **Task 8.1:** Extract `node-patch-helpers.ts` and the 6 node-section components under `web/components/flows/node-form/`, preserving all 6 public exports from `node-side-form.tsx` and unknown-field round-trip semantics. Update `color-tokens.test.ts` (`ALLOWED_FILE_RULES`) and `b-scope-compliance.test.ts` (`MIGRATED_B_SCOPE_FILES`) atomically. *Logging:* Pure client UI — no logs.
  - [ ] **Task 8.2:** Extract `web/components/studio/local-editor/*` hooks and sub-components from `local-package-editor.tsx`, preserving `LocalPackageEditor` & `LocalPackageEditorLabels` exports, `useEditorLock` lifecycle, and `StudioAiTab` integration; update `MIGRATED_B_SCOPE_FILES` in `b-scope-compliance.test.ts`. *Logging:* Client-only — preserve localized error banners.
- **Exact validation commands:**
  - `pnpm --filter maister-web typecheck`
  - `pnpm --filter maister-web exec eslint --quiet components/flows/node-form/ components/studio/local-package-editor.tsx components/studio/local-editor/`
  - `pnpm --filter maister-web test:unit components/flows/node-form/__tests__/node-side-form.test.ts lib/flows/editor/__tests__/output-repair-roundtrip.test.ts components/studio/__tests__/local-package-editor-blocking.test.ts components/ui/__tests__/b-scope-compliance.test.ts styles/__tests__/color-tokens.test.ts lib/__tests__/i18n-client-namespaces.test.ts`
  - `pnpm --filter maister-web test:e2e -- --project=authed e2e/flow-editor.spec.ts e2e/studio-local-edit.spec.ts e2e/studio-ai-assistant.spec.ts e2e/m38-decide-routing.spec.ts`
- **Commit checkpoint:** **C13** (`refactor(web): decompose NodeSideForm and LocalPackageEditor`).

---

### Phase 9 — Remaining Dependency Architecture

Split into **Phase 9a** (Eliminate all 6 smaller static SCCs — sizes 7, 4, 3, 2, 2, 2 → **0**) and **Phase 9b** (Eliminate execution-host SCC-19 → **0**, reduce `web/lib/` SCC-220 by ~60% from 220 → ≤87 files via proven leaf/boundary extractions, and extend ESLint architectural guards).

#### Graph Methodology (Verified AST Baseline)

- Parsed all 3,816 production files across `web/{app,components,lib,i18n}`, `supervisor/src`, `runtime`, and `mcp/src` with TypeScript's AST parser, resolving relative paths, `@/*` package aliases, `.ts`/`.tsx`/`.mts`/`.mjs`/index resolution, and value re-exports (`export { ... } from`, `export * from`).
- Strictly separated: (1) **static runtime value edges** (non-type imports/re-exports); (2) **statically resolvable dynamic `import("...")` edges** (214 edges total across production files); and (3) **type-only edges** (`import type`, `export type`, all-type named specifiers — excluded from runtime SCCs).
- Baseline static runtime SCCs: **8 SCCs** covering **259 files**: `[220, 19, 7, 4, 3, 2, 2, 2]`.
- Baseline static+dynamic SCCs: **5 SCCs** covering **545 files**: `[530, 7, 4, 2, 2]` (214 dynamic imports — concentrated in `web/lib/agents` [29], `runs` [24], `reconcile.ts` [19], `execution-host` [16], `services` [16], `tasks` [16], `flows` [13], `scheduler*` [23] — intentionally break static evaluation loops for outer dispatchers like `scheduler.ts`, `reconcile.ts`, `gc/`, and `workbench-lifecycle/orchestrator-cascade.ts`). **Rule:** NEVER replace a static import with a dynamic `import()` solely to hide a cycle; break cycles by extracting stable leaf contracts/helpers.

#### Phase 9a — Eliminate All Six Smaller Static SCCs (`7, 4, 3, 2, 2, 2` → `0`)

- **Objective:** Completely eliminate all 6 smaller static runtime SCCs across `runtime/`, `supervisor/src/`, `web/lib/flows/`, `web/lib/librarian/`, and `web/lib/brain/` + `web/lib/spaces/` by extracting stable leaf constants/predicates/helpers and re-exporting from original modules for 100% API compatibility.
- **Governing Specs (SDD):** `docs/api/execution-host-channel.openapi.yaml`, `docs/api/async/execution-host-channel.asyncapi.yaml`, `docs/system-analytics/execution-runtime-objects.md`, `docs/system-analytics/execution-prompt-lifecycle.md`, `docs/system-analytics/librarian-conversation.md` (ADR-213), `docs/system-analytics/space-discussions.md`, `docs/supervisor.md`.
- **TDD (`SPEC → RED → GREEN → REFACTOR`) & Edge-Case Checks:**
  1. **RED:** Add the target files (`supervisor/src/{prompt-confinement,runtime-objects,managed-project-effect,managed-remote,prepare-owned-workspace,workspace-source}.ts` and `web/lib/{flows/graph/prompt-owner,flows/graph/prompt-permission,librarian/reset,librarian/turn-recovery,brain/injected-memory-read,spaces/conversations,spaces/proposals}.ts`) to strict `import-x/no-cycle` FIRST and confirm ESLint fails **RED** on every cycle witness below!
  2. **GREEN:** Extract the 9 leaf modules and re-export from original entry points so ESLint `import-x/no-cycle`, `pnpm test:runtime`, `pnpm validate:contracts`, `admission-incarnation-sites.test.ts`, and ADR-213 `librarianGovernedImports` all turn **GREEN**.
  3. **REFACTOR:** Re-run Tarjan AST verification proving 0 static cycles in all 6 clusters; verify zero new dynamic `import()` added to hide cycles.
- **Measurable acceptance criteria:** All 6 SCCs (sizes `7, 4, 3, 2, 2, 2`) drop to **0**; 0 new dynamic `import()`; 100% backward-compatible re-exports; `pnpm test:runtime`, `pnpm validate:contracts`, `supervisor` & `web` strict `exec eslint --quiet .`, and `admission-incarnation-sites.test.ts` green.
- **Concrete Cycle Witnesses & Proven Cuts (verified via Tarjan SCC simulation):**

| Baseline SCC | Exact Cycle Witness (Source → Target `[Symbols]`) | Surgical Leaf Extraction (Cut) | Post-Cut SCC |
| --- | --- | --- | --- |
| **SCC-2a (Supervisor)** | `prompt-confinement.ts:29` → `runtime-objects.ts:59` `[MAX_RUNTIME_OBJECT_BYTES]` ↔ `runtime-objects.ts:57` → `prompt-confinement.ts:331` `[readStableRegularFile]` | Extract `MAX_RUNTIME_OBJECT_BYTES` → `supervisor/src/runtime-object-limits.ts` (re-export from `runtime-objects.ts`) | **0 (Acyclic)** |
| **SCC-2b (Flow Graph)** | `prompt-permission.ts:24` → `prompt-owner.ts:75` `[gatePromptOperationKey]` ↔ `prompt-owner.ts:22` → `prompt-permission.ts:342` `[parkCheckpointedGatePermission]` | Extract `gatePromptOperationKey` (+ `GatePromptOwner` type) → `web/lib/flows/graph/gate-prompt-key.ts` (re-export from `prompt-owner.ts`) | **0 (Acyclic)** |
| **SCC-2c (Librarian)** | `reset.ts:9` → `turn-recovery.ts:177` `[stopLibrarianTurn]` ↔ `turn-recovery.ts:11` → `reset.ts:180` `[sweepLibrarianResets]` | Extract `stopLibrarianTurn` → `web/lib/librarian/turn-stop.ts` (re-export from `turn-recovery.ts`); both `reset.ts` and `turn-recovery.ts` import `turn-stop.ts` | **0 (Acyclic)** |
| **SCC-3 (Brain / Spaces)** | `brain/injected-memory-read.ts:42` → `spaces/conversations.ts:296` `[authorizeDiscussionAccessInTx]`; `spaces/proposals.ts:25-26` → `spaces/conversations.ts:296,534` `[authorizeDiscussionAccessInTx, emitSpaceDiscussionEventInTx]` ↔ `spaces/conversations.ts:55,85` → `proposals.ts` `[findVisibleProposalHead]` & `injected-memory-read.ts` `[loadInjectedMemoryForViewer]` | Extract `authorizeDiscussionAccessInTx` + `emitSpaceDiscussionEventInTx` → `web/lib/spaces/discussion-access.ts` (re-export from `spaces/conversations.ts`) | **0 (Acyclic)** |
| **SCC-4 (Supervisor Workspace)** | `workspace-source.ts` → `managed-remote.ts:22` `[gitPolicy]`; `managed-remote.ts` → `workspace-source.ts` `[executeWorkspaceGitBytes]` & `managed-project-effect.ts` `[readProjectEffect, recordProjectEffect]`; `managed-project-effect.ts:21` → `prepare-owned-workspace.ts:203` `[privateDirectory]`; `prepare-owned-workspace.ts` → `workspace-source.ts` `[executeWorkspaceGit, nativeGitPath, repositoryGitPolicy]` | Extract `gitPolicy` → `supervisor/src/git-policy.ts` (re-export from `managed-remote.ts`) AND `privateDirectory` → `supervisor/src/workspace-paths.ts` (re-export from `prepare-owned-workspace.ts`) | **0 (Acyclic)** |
| **SCC-7 (`runtime/`)** | All 7 files (`execution-host-project-binding.ts`, `execution-host-project-operation.ts`, `execution-host-reads.ts`, `execution-host-registration.ts`, `managed-remote.ts`, `project-runner-probe.ts`, `repository-read.ts`, 13 internal edges) mutually import `exactRecord` & `isRuntimeEventWatermark` (from `execution-host-reads.ts`), `approvedGitLocator` (from `execution-host-project-binding.ts`), and `readProjectObject` (from `execution-host-project-operation.ts`) | Extract `exactRecord`, `isRuntimeEventWatermark` → `runtime/wire-primitives.ts`; `approvedGitLocator` → `runtime/git-locator.ts`; `readProjectObject` → `runtime/project-object-primitives.ts`; re-export from original `runtime/*.ts` modules | **0 (Acyclic)** |

- **Public APIs & Compatibility:** Every extracted symbol is explicitly re-exported from its original module so external callers, `supervisor` release bundles, `scripts/validate-contracts.mjs`, and `runtime/__tests__/*` keep identical import paths and wire schema identities. Check `runtime-data-boundary-inventory.ts` if any `privateDirectory` or `runtime/` FS call moves (none of the pure helpers above perform FS calls except `privateDirectory` in `supervisor/src/`, which is outside the web FS inventory).
- **Explicit implementation tasks:**
  - [ ] **Task 9.1:** Eliminate SCC-7 (`runtime/`): create `runtime/wire-primitives.ts`, `runtime/git-locator.ts`, `runtime/project-object-primitives.ts`, update imports across the 7 `runtime/*.ts` modules, and re-export from original entry points. *Logging:* Pure wire codecs — no logs. *Verification:* `pnpm test:runtime`, `pnpm validate:contracts`, `pnpm runtime:check`.
  - [ ] **Task 9.2:** Eliminate SCC-4 & SCC-2a (`supervisor/src/`): create `supervisor/src/runtime-object-limits.ts`, `supervisor/src/git-policy.ts`, `supervisor/src/workspace-paths.ts`, update imports & re-exports, and extend `supervisor/eslint.config.mjs` `import-x/no-cycle` block to cover `src/prompt-confinement.ts`, `src/runtime-objects.ts`, `src/runtime-object-limits.ts`, `src/managed-project-effect.ts`, `src/managed-remote.ts`, `src/prepare-owned-workspace.ts`, `src/workspace-source.ts`, `src/git-policy.ts`, `src/workspace-paths.ts`. *Logging:* Preserve existing `pino` logs.
  - [ ] **Task 9.3:** Eliminate SCC-2b (Flow graph), SCC-2c (Librarian), and SCC-3 (Brain/Spaces): create `web/lib/flows/graph/gate-prompt-key.ts`, `web/lib/librarian/turn-stop.ts`, `web/lib/spaces/discussion-access.ts`, re-export from original modules, verify `admission-incarnation-sites.test.ts` (keeps `lib/flows/graph/prompt-owner.ts`) and `librarianGovernedImports` in `web/eslint.config.mjs` (ensure `turn-stop.ts` obeys ADR-213!), and add these files to strict `import-x/no-cycle` in `web/eslint.config.mjs`. *Logging:* Preserve existing `pino` logs in `reset.ts`, `turn-recovery.ts`, `conversations.ts`.
- **Exact validation commands:**
  - `pnpm test:runtime`
  - `pnpm validate:contracts`
  - `pnpm --filter @maister/supervisor exec eslint --quiet .`
  - `pnpm --filter @maister/supervisor typecheck`
  - `pnpm --filter @maister/supervisor test:unit`
  - `pnpm --filter maister-web exec eslint --quiet lib/flows/graph/ lib/librarian/ lib/spaces/ lib/brain/injected-memory-read.ts`
  - `pnpm --filter maister-web typecheck`
  - `pnpm --filter maister-web test:unit lib/execution-host/__tests__/admission-incarnation-sites.test.ts lib/flows/graph/__tests__/ lib/librarian/__tests__/ lib/spaces/__tests__/`
- **Commit checkpoint:** **C14** (`refactor(arch): eliminate runtime, supervisor, librarian, flow, and space static cycles`).

#### Phase 9b — Eliminate Execution-Host SCC-19 & Incrementally Reduce Web SCC-220

- **Objective:** Collapse the 19-file execution-host SCC to **0** (100% acyclic), reduce the 220-file `web/lib/` SCC by **≥57–60%** (from **220 files → ≤87 files** across 3 small/bounded residual components via mathematically verified leaf extractions and barrel bypasses, without introducing fake dynamic imports or rewriting unrelated files), and lock down both strict `import-x/no-cycle` guards and the two-tier presentation-DB ESLint guard across `web/`.
- **Governing Specs (SDD):** `docs/architecture.md`, `.ai-factory/ARCHITECTURE.md`, `docs/system-analytics/execution-hosts.md`, `docs/system-analytics/execution-prompt-lifecycle.md`, `docs/system-analytics/execution-runtime-objects.md`, `docs/system-analytics/scheduler.md`.
- **TDD (`SPEC → RED → GREEN → REFACTOR`):**
  1. **RED:** Add the 19 execution-host files (`supervisor-client.ts`, `command-receipt.ts`, `create-intent.ts`, `default-transport.ts`, `transports/local-direct.ts`, `prompt-*`, `events/*`) to strict `import-x/no-cycle` FIRST (confirm **RED**), and write focused unit tests for newly extracted pure leaves (`receipt-primitives.ts`, `deliverer-policy.ts`, `launch-refusal.ts`, `keepalive-limits.ts`) where uncovered.
  2. **GREEN:** Execute SCC-19 cut + Cut 1 (`takeSchedulerLock` → `@/lib/scheduler/lock`) + Wave A + Wave B cuts; atomically update `runtime-data-boundary-inventory.ts` if `readCliOutputFile` moves (`cli-output-path.ts`); turn ESLint `import-x/no-cycle` and all execution-host/stage-D contract tests **GREEN**.
  3. **REFACTOR:** Finalize the **two-tier presentation-DB `no-restricted-imports` rule** in `web/eslint.config.mjs` (avoiding false positives on the 39 pure `getDb()` forwarding App Router pages) and verify `pnpm validate:docs` after updating `docs/architecture.md`.
- **Concrete Cycle Witnesses & Simulated Reductions:**
  1. **Execution-host SCC-19 (19 files, 30 edges → 0 files!):**
     - *Cycle witness:* `supervisor-client.ts:105` → `command-receipt.ts:25` `[legacyReceiptInFlight]` → `create-intent.ts` `[readCreateIntent]` → `agent-permission-handoff.ts` → `prompt-owners.ts` → `prompt-output.ts` → `default-transport.ts` → `transports/local-direct.ts` → `supervisor-client.ts`.
     - *Simulated cut (proven: SCCs → `[]`):*
       1. Extract `legacyReceiptInFlight` → `web/lib/execution-host/receipt-primitives.ts` (re-export from `command-receipt.ts`) so `supervisor-client.ts` (wire transport) never imports upward into `command-receipt.ts`.
       2. Split receipt parsing (`normalizeCommandReceiptV2` in `command-receipt.ts`) from create-intent cross-validation (move `readCreateIntent` invocation out of `command-receipt.ts:74` into `create-intent.ts` / caller `validateCommandReceiptWithCreateIntent` or pass optional validator callback from `create-intent.ts` consumers).
       3. Verify `local-direct.ts`, `default-transport.ts`, `command-receipt.ts`, `create-intent.ts`, `prompt-owners.ts`, `prompt-output.ts`, `prompt-evidence.ts`, `prompt-host-span.ts`, `runtime-objects.ts`, `events/{ingest,outbound-delivery,session-content}.ts`, `supervisor-client.ts` form **0 SCCs**, and add them to strict `import-x/no-cycle` in `web/eslint.config.mjs`!
  2. **Large Web SCC-220 (220 files, 675 edges → ≤87 files, -60%):**
     - *Cut 1 — Single-edge high-impact fix (220 → 122, frees **85 files** immediately!):* `web/lib/scheduler/lock.ts` **already exists** (`export async function takeSchedulerLock`), yet `web/lib/execution-host/project-binding-delivery.ts:19` (and 7 other files: `project-run-readiness.ts`, `runs/state-transitions.ts`, `tasks/launch-{agent-execution,dispatch-claim,execution,first-dispatch}.ts`, `tasks/qualification-admission.ts`) import `takeSchedulerLock` through the `web/lib/scheduler.ts` hub! Redirecting `takeSchedulerLock` to `@/lib/scheduler/lock` immediately shrinks SCC-220 to `[122, 10, 3]`!
     - *Wave A — Pure leaf symbol extractions + barrel bypass (220 → `[87, 7]`, total 94, **-57%**, frees **126 files**!):*
       1. Extract `countLiveRuns`, `effectivePoolCap`, `poolForRunKind` → `web/lib/scheduler/capacity.ts` (re-export from `scheduler.ts`).
       2. Bypass `web/lib/execution-host/index.ts` barrel from the 6 internal `web/lib/` callers inside the SCC (`mcp/readiness-host.ts`, `orchestrator/cascade.ts`, `runs/keepalive-sweeper.ts`, `runs/session-teardown.ts`, `runs/state-transitions.ts`, `scratch-runs/pending-settlement.ts`) to import directly from `client.ts`, `placement.ts`, `assignments.ts`, `deliverer.ts`.
       3. Extract pure leaf symbols from high-fan-in hubs (re-exporting from original modules):
          - `retryDigest` → `web/lib/agents/retry-digest.ts` (from `agents/retry-guards.ts`, sccIn=19)
          - `launchRefusal`, `taskLaunchSelectedConfiguration` → `web/lib/tasks/launch-refusal.ts` (from `tasks/launch-resolution.ts`, sccIn=16)
          - `usesHostWorkspacePreparation`, `workspacePreparationReadySql` → `web/lib/execution-host/workspace-prep-predicates.ts` (from `workspace-preparation.ts`, sccIn=17)
          - `COMMAND_POLICY`, `isFencedError`, `isUnknownOutcome`, `errorRecord` → `web/lib/execution-host/deliverer-policy.ts` (from `deliverer.ts`, sccIn=11)
          - `effectiveLimit`, `isSetLimit` → `web/lib/runs/keepalive-limits.ts` (from `runs/keepalive-sweeper.ts`)
          - `cliOutputFilePath`, `readCliOutputFile` → `web/lib/flows/graph/cli-output-path.ts` (from `flows/graph/node-output.ts`)
          - `baseTokenSumExpr` → `web/lib/runs/cost-sql.ts` (from `runs/cost-rollups.ts`)
          - `parseBoundRunId` → `web/lib/tokens/bound-run-id.ts` (from `tokens/verify.ts`)
          - `MAX_INSTALLATION_SOURCES` → `web/lib/agents/installation-limits.ts` (from `agents/installation-source-capture.ts`)
          - `scratchRunVisibleSql`, `runIdVisibleToViewerSql` → `web/lib/scratch-runs/visibility-sql.ts` (from `scratch-runs/visibility.ts`, sccIn=15)
     - *Wave B — 6 narrow structural boundary cuts (total 94 → `[81, 4, 2]`, total **87 files**, **-60%**, frees **133 files**!):*
       1. Decouple `execution-host/deliverer.ts` → `product-workspace/scratch-source.ts` (`assertProductScratchSourceAccess` passed as guard or extracted narrow leaf query).
       2. Extract `resolveKnowledgePrincipal` → `web/lib/brain/knowledge-principal.ts` (cuts `company/authority.ts` → `brain/knowledge-access.ts` and isolates `company/authority.ts` completely out of any SCC!).
       3. Extract `assertNativeRunKnowledgeInputs` narrow interface / leaf check to break `execution-host/client.ts` → `brain/knowledge-execution-access.ts`.
       4. Split pure restriction types/predicates out of `brain/knowledge-restrictions.ts` (cuts `knowledge-restrictions.ts` → `knowledge-access.ts`).
       5. Split `execution-host/workspace-preparation.ts` read queries from setup-authority/ledger command issuance (`workspace-preparation.ts` → `project-setup-authority.ts` & `ledger.ts`).
     - *Explicit residual boundary justification:* The remaining ~81-file core (`tasks/launch-*` ↔ `execution-host/project-placement/operations` ↔ `runs/state-transitions` ↔ `scheduler.ts`) reflects tightly coupled transactional launch/placement/dispatch/state-transition invariants; Phase 11 will further clarify `scheduler.ts` and `services/runs.ts` without artificially fragmenting transactions just to chase an arbitrary zero-cycle number.
  3. **Architectural ESLint enforcement (`web/eslint.config.mjs`):**
     - Add all newly acyclic modules (SCC-19 execution-host files, all extracted Wave A/B leaf modules, all `web/lib/queries/*` modules created in Phases 2–4) to the **strict full-cycle** `import-x/no-cycle` block (`maxDepth: 8`, NO `allowUnsafeDynamicCyclicDependency`).
     - Finalize the **two-tier presentation-DB `no-restricted-imports` rule** (building on the incremental guard introduced in `C2`–`C5`):
       - *Tier 1 (Global across ALL `web/app/(app)/**` and `web/components/**`):* Forbid ALL runtime imports of `drizzle-orm`, `drizzle-orm/*`, and non-type value imports from `@/lib/db/schema` (explicitly allowing `import type` from `@/lib/db/schema`). Zero exemptions!
       - *Tier 2 (Client/pool ban):* Forbid `@/lib/db/client` across ALL `web/components/**` and all migrated `web/app/(app)/**` routes, with an explicit **frozen, shrink-only allow-list** solely for the remaining 39 pure `getDb()`-forwarding App Router pages (zero new entries permitted; prevents breaking lint on legitimate thin forwarding pages while blocking all regressions).
- **Explicit implementation tasks:**
  - [ ] **Task 9.4:** Eliminate execution-host SCC-19 (`receipt-primitives.ts` + decouple `command-receipt.ts` → `create-intent.ts`); add all 19 files to strict `import-x/no-cycle` in `web/eslint.config.mjs`. *Logging:* Preserve existing receipt/transport logs. *Verification:* `pnpm --filter maister-web test:unit lib/execution-host/__tests__/` + `scripts/execution-host-stage-d-contracts.test.mjs`.
  - [ ] **Task 9.5:** Execute Cut 1 (`takeSchedulerLock` → `@/lib/scheduler/lock`) + Wave A (10 leaf extractions + `execution-host/index.ts` internal barrel bypass); re-run AST Tarjan verification confirming SCC-220 ≤ 94 total files (`[87, 7]`). *Logging:* Pure leaf helpers — preserve existing logs. *Verification:* Update `runtime-data-boundary-inventory.ts` if `readCliOutputFile` moves (`cli-output-path.ts`!).
  - [ ] **Task 9.6:** Execute Wave B (6 narrow boundary cuts) confirming total Web SCC ≤ 87 files (`[81, 4, 2]`), add newly acyclic modules to strict `import-x/no-cycle`, finalize the two-tier presentation-DB `no-restricted-imports` rule in `web/eslint.config.mjs`, and document the enforced boundaries in `docs/architecture.md` / `.ai-factory/ARCHITECTURE.md`. *Logging:* Preserve existing logs.
- **Measurable acceptance criteria:** Static SCCs reduced from `8 SCCs (259 files)` to `≤3 SCCs (≤87 files)` with **0** cycles in `runtime/`, `supervisor/src/`, execution-host transport core, `librarian/`, `flows/graph/prompt-*`, `spaces/`, and `web/lib/queries/*`; 0 new `import()` added solely to mask cycles; Tier 1 + Tier 2 presentation-DB ESLint rules green across the entire repo (`pnpm --filter maister-web exec eslint --quiet .`); `pnpm validate:docs` green.
- **Exact validation commands:**
  - `pnpm --filter maister-web exec eslint --quiet .`
  - `pnpm --filter maister-web typecheck`
  - `pnpm --filter maister-web test:unit lib/execution-host/__tests__/runtime-data-boundary-inventory.test.ts lib/execution-host/__tests__/admission-incarnation-sites.test.ts lib/tasks/__tests__/confidence-advisory.test.ts`
  - `node --test scripts/execution-host-stage-d-contracts.test.mjs`
  - Re-run AST SCC script verifying static SCCs drop from `8 SCCs (259 files)` to `≤3 SCCs (≤87 files)` with `0` SCCs in `runtime/`, `supervisor/src/`, `execution-host` transport core, `librarian/`, `flows/graph/prompt-*`, and `spaces/`.
- **Commit checkpoint:** **C15** (`refactor(arch): eliminate execution-host SCC-19 and reduce web/lib SCC-220`).

---

### Phase 10 — Execution-Host Transport Architecture

Split into **Phase 10a** (`wss-gateway.ts` + `wss-read-relay.ts`) and **Phase 10b** (`execution-host/client.ts` + `supervisor/src/workspace-prepare-api.ts`).

#### Phase 10a — WSS Gateway & WSS Read Relay (`wss-gateway.ts`, `wss-read-relay.ts`)

- **Objective:** Decompose `createExecutionHostWssGateway` (2,401L in `web/lib/execution-host/transports/wss-gateway.ts`, 2,619L) and `createWssReadRelay` (1,218L in `web/lib/execution-host/transports/wss-read-relay.ts`, 1,671L) into focused connection, ledger-command, binary/multi-window transfer, read-relay, and workspace/project operation modules while preserving every connection/attachment fence, delivery lease, backpressure/buffer limit, multi-window ack lease, and WSS/HTTPS fallback guarantee.
- **Governing Specs (SDD):** `docs/system-analytics/execution-host-channel.md` (`HCH-01..05`, `EDGE-HCH-01..05`), `docs/system-analytics/scratch-input-delivery.md` (25 MiB multi-window relay), `docs/api/execution-host-channel.openapi.yaml`, `docs/api/async/execution-host-channel.asyncapi.yaml`. Zero DB schema/migration or wire-frame changes.
- **TDD (`SPEC → RED → GREEN → REFACTOR`) & Edge-Case Matrix:**
  1. **SPEC & RED:** Confirm baseline pass on the 5 owning integration suites (including `stage-d-multi-window-relay-upgrade.integration.test.ts` and `wss-read-relay.integration.test.ts`); verify edge cases covered (connection disconnect mid-window, ack lease expiry before next window, stale generation refusal, 25 MiB cap enforcement, HTTPS fallback when WSS absent) and add targeted RED tests only for any uncovered seam in `lease-and-ack.ts` or `object-transfer.ts`.
  2. **GREEN:** Extract `transports/wss-gateway/*` and `transports/wss-read-relay/*` preserving exact `owner → enrollment → delivery → credential` `FOR UPDATE` lock order and `createExecutionHostWssGateway` / `createWssReadRelay` public exports (verify all 8 exports against `__tests__/` before touching any type).
  3. **REFACTOR:** Eliminate all 3 `!` assertions in `wss-gateway.ts`, verify strict `import-x/no-cycle` on the new transport submodules, and verify `pnpm validate:contracts`.
- **Measurable acceptance criteria:** `wss-gateway.ts` <220L and `wss-read-relay.ts` <180L; 0 `!` assertions; 0 new cycles; `pnpm validate:contracts` and all 5 owning transport/multi-window integration suites pass with 0 leaked sockets/leases.
- **Current source-level findings:**
  1. `web/lib/execution-host/transports/wss-gateway.ts` (2,619L, 3 `!`): Single factory `createExecutionHostWssGateway` embeds 27 closures (`monitor` 210L, `dispatchLocal` 90L, `handleLedgerFaultReply` 40L, `permitsProjectRelayOperation` 31L, `deliverLedgerCommand` 47L, `sendLedgerCommand` 55L, `recoverLedgerReply` 69L, `workspacePublication` 76L, `retireCommand` 45L, `reserveRuntimeObject` 31L, `checkedUpload` 43L, `sendWssObjectUpload` 28L, `sendWssMultiWindowUpload` 220L, `uploadRuntimeObject` 268L, `createSession` 42L, `reconcileBindings` 57L, `ensureHttpsEventConsumer` 40L, `openObject` 43L, `describeObjectTransfer` 91L, `upgrade` 66L).
  2. `web/lib/execution-host/transports/wss-read-relay.ts` (1,671L): Exports 8 symbols (`ClaimedRelayWindow` & `RelayWindowAckLease` unused externally — keep as part of relay contract types if referenced by `MultiWindowRelayConsumerHelpers`), contains 13 transaction/lock sites (`FOR UPDATE` across owner/enrollment/delivery/credential leases) and 16 closures (`expireStaleWindowRelaysInTx` 37L, `hasActiveWssAckLease` 75L, `acknowledgeRelayWindow` 110L, `makeMultiWindowConsumerHelpers` 166L, `handle` 165L, `claim` 61L, `listen` 47L, `admitRelay` 77L, `readAcrossGateways` 145L, `requestMultiWindowUpload` 289L, `produceNextWindow` 99L).
- **Control-Flow & Side-Effect Map:**
  ```text
  wss-gateway.ts (preserved createExecutionHostWssGateway facade)
    ├─ transports/wss-gateway/connection-monitor.ts  (upgrade, auth, attachment lifecycle, monitor heartbeat/reconnect, ensureHttpsEventConsumer)
    ├─ transports/wss-gateway/ledger-dispatch.ts     (dispatchLocal, deliverLedgerCommand, sendLedgerCommand, recoverLedgerReply, handleLedgerFaultReply, retireCommand)
    ├─ transports/wss-gateway/object-transfer.ts     (reserveRuntimeObject, checkedUpload, sendWssObjectUpload, sendWssMultiWindowUpload, uploadRuntimeObject, openObject, describeObjectTransfer, openWssObject)
    └─ transports/wss-gateway/domain-operations.ts   (createSession, prompt/workspace/project/company ops, workspacePublication, prepareMcp, verifyWorkspaceOutputs, reconcileBindings)

  wss-read-relay.ts (preserved exports facade)
    ├─ transports/wss-read-relay/lease-and-ack.ts    (databaseNowMs, databaseRemainingMs, expireStaleWindowRelaysInTx, hasActiveWssAckLease, acknowledgeRelayWindow)
    ├─ transports/wss-read-relay/relay-dispatcher.ts (listen pg_notify, admitRelay, claim, handle, report, readAcrossGateways)
    └─ transports/wss-read-relay/multi-window.ts     (captureObjectWindow, makeMultiWindowConsumerHelpers, tryClaimWindow, waitAndClaimWindow, requestMultiWindowUpload, produceNextWindow)
  ```
- **Transaction & side-effect invariants:** Preserve exact PostgreSQL `FOR UPDATE` lock order in `hasActiveWssAckLease` (`owner` → `enrollment` → `delivery` → `credential`), `pg_notify` wake channel sequencing, WSS frame ordering, buffer/window limits (`25 MiB` multi-window transfers), and clean teardown/cancellation propagation. Remove the 3 `!` assertions in `wss-gateway.ts`.
- **Explicit implementation tasks:**
  - [ ] **Task 10.1:** Decompose `wss-gateway.ts` into `web/lib/execution-host/transports/wss-gateway/{types,connection-monitor,ledger-dispatch,object-transfer,domain-operations}.ts`, preserving `createExecutionHostWssGateway` signature and removing the 3 `!` assertions. *Logging:* Preserve all existing structured `pino` gateway connection, lease, upload, and reconciliation logs verbatim.
  - [ ] **Task 10.2:** Decompose `wss-read-relay.ts` into `web/lib/execution-host/transports/wss-read-relay/{lease-and-ack,relay-dispatcher,multi-window}.ts`, preserving all 8 public exports and exact DB lock/transaction boundaries. *Logging:* Preserve all structured relay/ack/window diagnostics.
- **Exact validation commands:**
  - `pnpm --filter maister-web typecheck`
  - `pnpm --filter maister-web exec eslint --quiet lib/execution-host/transports/`
  - `pnpm validate:contracts`
  - `pnpm --filter maister-web test:integration lib/execution-host/transports/__tests__/wss-read-relay.integration.test.ts lib/execution-host/__tests__/project-operations.integration.test.ts lib/execution-host/__tests__/workspace-prepare-recovery.integration.test.ts lib/execution-host/__tests__/operational-profiles.integration.test.ts lib/db/__tests__/stage-d-multi-window-relay-upgrade.integration.test.ts`
- **Commit checkpoint:** **C16** (`refactor(execution-host): decompose WSS gateway and read relay transports`).

#### Phase 10b — Execution-Host Client & Supervisor Workspace Preparation API

- **Objective:** Decompose `createExecutionHosts` / `bind` (1,472L / 1,304L in `web/lib/execution-host/client.ts`, 2,034L) and `registerWorkspacePreparation` (1,666L in `supervisor/src/workspace-prepare-api.ts`, 2,164L) while preserving the `ExecutionHosts` / `BoundClient` / `HostAdminClient` contracts, narrow authority boundaries, `diagnostics-freshness.test.ts` bijection, and Supervisor path confinement / command replay / failure settlement guarantees.
- **Governing Specs (SDD):** `docs/system-analytics/execution-hosts.md`, `docs/system-analytics/host-diagnostics.md` (`DIAG-11`), `docs/system-analytics/execution-runtime-objects.md`, `docs/system-analytics/remote-project-workloads.md`, `docs/supervisor.md`, `docs/api/supervisor.openapi.yaml`. Zero OpenAPI route or SQLite schema changes.
- **TDD (`SPEC → RED → GREEN → REFACTOR`) & Edge-Case Matrix:**
  1. **RED:** Add `src/workspace-prepare-api.ts` + `src/workspace-prepare/**` to `supervisor/eslint.config.mjs` strict `import-x/no-cycle`; confirm `diagnostics-freshness.test.ts`, `runtime-data-boundary-inventory.test.ts`, and `supervisor` route/confinement/replay tests lock all 26 Fastify routes and `BoundClient` fence/upload edges.
  2. **GREEN:** Extract `web/lib/execution-host/client/*` (preserving `vi.mock("@/lib/execution-host/client")` across 61 test files and atomically updating BOTH `diagnostics-freshness.test.ts` AND `docs/system-analytics/host-diagnostics.md` if `.diagnostics(opts)` moves) and `supervisor/src/workspace-prepare/*` (mirroring R2 `supervisor/src/http-api/*`).
  3. **REFACTOR:** Check monorepo references including `__tests__/` before pruning any unused type export; run `pnpm validate:contracts` + `pnpm validate:docs`.
- **Measurable acceptance criteria:** `execution-host/client.ts` <200L and `supervisor/src/workspace-prepare-api.ts` <140L; all 26 Fastify routes and `ExecutionHosts` exports byte-for-byte compatible; strict `import-x/no-cycle` green across both trees; `diagnostics-freshness.test.ts`, `pnpm validate:contracts`, `pnpm validate:docs`, full `supervisor` unit+integration, and Web transport integration suites pass.
- **Current source-level findings:**
  1. `web/lib/execution-host/client.ts` (2,034L, 0 `any`, 0 `!`, 942 prod / 730 test consumers via `index.ts` or direct import!):
     - `bind()` (`L510-1813`, 1,304L) constructs the entire `BoundClient` object inline with 13 transaction/lock sites spanning: session create (`createSession` 69L + `attempt` 33L), retained delivery (`deliverRetained` 61L), workspace ops (`observeWaitHead`, `workspacePublication`), prompt & steer (`prompt`, `prepareSteer`, `reattachPermissionInput` 98L, `prepareQuestionCheckpoint` 81L, `deleteSession` 64L), and runtime objects (`reserveRuntimeObject` 151L, `uploadRuntimeObject` 196L, `deleteRuntimeObject` 101L) + `adminForRun` (72L) + `dispatchProjectOperation` (46L).
     - **Critical source-sensitive guard:** `web/lib/execution-host/__tests__/diagnostics-freshness.test.ts` pins `"lib/execution-host/client.ts": "fresh"` AND `FORWARDING_CALLS = new Set(["lib/execution-host/client.ts:.diagnostics(opts)"])`! If `.diagnostics(opts)` moves to `client/host-admin.ts`, update `FRESHNESS_CLASSES` and `FORWARDING_CALLS` atomically!
  2. `supervisor/src/workspace-prepare-api.ts` (2,164L, 0 `any`, 0 `!`):
     - Single consumer: `supervisor/src/http-api.ts`.
     - `registerWorkspacePreparation` (`L498-2163`, 1,666L) registers **26 Fastify routes** (`/v1/workspaces/:id`, `/status`, `/diff`, `/review-fingerprint`, `/attachment-captures`, `/output-verifications`, `/media-object`, `/publication-target`, `/log`, `/checkpoint`, `/restore`, `/publication`, `/sync`, `/preserve`, `DELETE /v1/workspaces/:id`, prepare/materialize/workload/cancel/receipt routes) plus `admit` (193L), `finish` (189L), `receiptBinding` (55L), `retainsReconciliationOwner` (27L).
     - Follows the exact R2 `supervisor/src/http-api/` registrar pattern (already strict full-cycle guarded!).
- **Proposed module and directory structure:**
  - `web/lib/execution-host/client/`:
    - `types.ts` — `CreateSessionOptions`, `PreparedInput`, `PreparedSteer`, `ReserveRuntimeObjectOptions`, `UploadRuntimeObjectOptions`, `RuntimeObjectDeleteOptions`, `BoundClient`, `HostAdminClient`, `ExecutionBinding`, `BindRunOptions`, `ExecutionHosts`, `ExecutionHostsDeps`
    - `bound-sessions.ts` — session creation, prompt, steer (`assertSteerDeliverySources`), `reattachPermissionInput`, `prepareQuestionCheckpoint`, `deleteSession`
    - `bound-runtime-objects.ts` — `guardUploadSource`, `reserveRuntimeObject`, `uploadRuntimeObject`, `deleteRuntimeObject`
    - `bound-workspace.ts` — `deliverRetained`, `observeWaitHead`, `workspacePublication`, workspace commands
    - `host-admin.ts` — `adminForRun`, `streamSession`, `HostAdminClient` builder, `dispatchProjectOperation`
    - `web/lib/execution-host/client.ts` — thin `createExecutionHosts` + `executionHosts` + full re-export facade (~180L)
  - `supervisor/src/workspace-prepare/`:
    - `admission-and-receipts.ts` — `receiptBinding`, `retainsReconciliationOwner`, `admit`, `finish`
    - `routes-reads.ts` — `GET /v1/workspaces/:id`, `/status`, `/diff`, `/review-fingerprint`, `/media-object`, `/publication-target`, `/log`, file/tree reads
    - `routes-lifecycle.ts` — prepare, materialize, `POST /checkpoint`, `/restore`, `/publication`, `/sync`, `/preserve`, `DELETE /v1/workspaces/:id`
    - `routes-workloads-and-outputs.ts` — `POST /attachment-captures`, `/output-verifications`, workload run/cancel/receipt routes
    - `supervisor/src/workspace-prepare-api.ts` — thin `registerWorkspacePreparation` registrar (~120L), added to `supervisor/eslint.config.mjs` strict `import-x/no-cycle` block!
- **Explicit implementation tasks:**
  - [ ] **Task 10.3:** Decompose `web/lib/execution-host/client.ts` into `web/lib/execution-host/client/*`, preserving every public export and `vi.mock("@/lib/execution-host/client")` test seam (61 test files mock/import it!). Atomically update BOTH `diagnostics-freshness.test.ts` AND `docs/system-analytics/host-diagnostics.md` if `.diagnostics(opts)` moves. *Logging:* Preserve all command-delivery, upload, and fence logs.
  - [ ] **Task 10.4:** Decompose `supervisor/src/workspace-prepare-api.ts` into `supervisor/src/workspace-prepare/*` mirroring `supervisor/src/http-api/*` conventions, and add `src/workspace-prepare-api.ts` + `src/workspace-prepare/**` to `supervisor/eslint.config.mjs` strict `import-x/no-cycle`. *Logging:* Preserve all Fastify route, admission, receipt, and confinement failure logs.
- **Exact validation commands:**
  - `pnpm --filter maister-web typecheck && pnpm --filter @maister/supervisor typecheck`
  - `pnpm --filter maister-web exec eslint --quiet lib/execution-host/client.ts lib/execution-host/client/`
  - `pnpm --filter @maister/supervisor exec eslint --quiet src/workspace-prepare-api.ts src/workspace-prepare/`
  - `pnpm validate:contracts && pnpm validate:docs`
  - `pnpm --filter maister-web test:unit lib/execution-host/__tests__/diagnostics-freshness.test.ts lib/execution-host/__tests__/runtime-data-boundary-inventory.test.ts`
  - `pnpm --filter @maister/supervisor test:unit && pnpm --filter @maister/supervisor test:integration`
  - `pnpm --filter maister-web test:integration lib/execution-host/__tests__/workspace-prepare-recovery.integration.test.ts lib/execution-host/__tests__/command-retirement.integration.test.ts lib/__tests__/permission-crash-boundary.integration.test.ts`
- **Commit checkpoint:** **C17** (`refactor(execution-host,supervisor): decompose execution-host client and workspace preparation API`).

---

### Phase 11 — Launch, Scheduling, Reconciliation and Finalization

Split into **Phase 11a** (`services/runs.ts` + `scheduler.ts`) and **Phase 11b** (`reconcile.ts` + `agents/finalization.ts`).

#### Phase 11a — Flow Launch Orchestration & Scheduler (`services/runs.ts`, `scheduler.ts`)

- **Objective:** Decompose `executeFlowLaunch` (2,247L in `web/lib/services/runs.ts`, 3,118L) and `promoteNextPending` (1,261L in `web/lib/scheduler.ts`, 2,273L), eliminate the obsolete `type Db = any` / `schemaModule as unknown as Record<string, any>` untyped DB patterns (removing 16 `any`, 11 `as unknown as`, and 5 `as never`!), and preserve exact transaction boundaries, advisory lock ordering, idempotency, evaluation/scheduled/agent-carrier admission nuances, and source-sensitive inventories.
- **Governing Specs (SDD):** `docs/system-analytics/task-launch-admission.md`, `docs/system-analytics/scheduler.md`, `docs/system-analytics/execution-host-placement.md` (`HPL-01..04`), `docs/system-analytics/task-queue.md` (`INV-5`, `INV-8`), `docs/system-analytics/host-diagnostics.md` (`DIAG-11`), `docs/api/web.openapi.yaml`, canonical SQL triggers (`runs_task_launch_*`, `settle_task_launch_for_terminal_run`). Zero DB schema/migration or scheduling-policy changes.
- **TDD (`SPEC → RED → GREEN → REFACTOR`) & Edge-Case Matrix:**
  1. **RED:** Extend `web/lib/tasks/__tests__/confidence-advisory.test.ts` (`INV-5`) to scan `lib/scheduler/**/*.ts` recursively BEFORE extracting scheduler modules; verify all 4 launch/scheduler integration suites cover C1/C2(`INV-8`)/C3 pools, fairness yield, evaluation idempotency, pre-commit workspace compensation, and concurrent advisory-lock promotion.
  2. **GREEN:** Extract `web/lib/services/runs/*` and `web/lib/scheduler/*`, atomically updating `runtime-data-boundary-inventory.ts`, `diagnostics-freshness.test.ts`, and `docs/system-analytics/host-diagnostics.md`. **Export check rule:** Grep the entire monorepo including `__tests__/` and `scripts/` before removing any flagged export (preserve test hooks like `_maxConcurrentRunsFromEnv` / `_sqlBuilder` if imported by any test!).
  3. **REFACTOR:** Replace every `type Db = any` and `schemaModule as unknown as Record<string, any>` with strict typed `Db`, eliminate all 16 `any` / 11 `as unknown as` / 5 `as never` / 3 `!`, and verify `migration-journal-integrity.test.ts` + `canonical-sql.integration.test.ts` + `pnpm validate:docs` green.
- **Measurable acceptance criteria:** `services/runs.ts` <80L and `scheduler.ts` <100L facades; **0** `any`, **0** `as unknown as`, **0** `as never` across both trees; all 171 scheduler test consumers + launch/admission/scheduler integration suites + `runtime-data-boundary-inventory` + `diagnostics-freshness` + `confidence-advisory` + `canonical-sql.integration.test.ts` pass green.
- **Current source-level findings:**
  1. `web/lib/services/runs.ts` (3,118L; 14 `any`, 10 `as unknown as`, 5 `as never`, 3 `!`):
     - `executeFlowLaunch` (`L621-2867`) executes a 7-stage pipeline inside one monolithic function: (1) input/source/scheduled/cron/evaluation validation; (2) project/task/package-version/ephemeral-pin/revision resolution & trust/engine-compatibility checks; (3) launchability gate (`classifyManualTaskLaunchability` vs `classifyForceRelaunchLaunchability`, ADR-119) & runner resolution (`assertCompiledFlowRolesLaunchable`, `appendRunnerResolutionWarningEvents`); (4) workspace selection & Git checkout/materialization (`assertPinnedBaseCommitReachable`, `materializeWorkspace`, `writeEvaluationFormInputs`); (5) atomic DB persistence transaction (`L2249-2740`: run allocation, `runs` insert with `evaluation_batch_item_id` idempotency, `evaluationParticipants`, `runSessions`, `mintPlacement`, `workspaces`, task `InFlight` transition); (6) `tryStartRun` capacity claim & background `startAllocatedFlow` dispatch; (7) failure compensation (worktree/capture rollback on pre-commit or post-commit failure).
     - **Source-sensitive guards touching `services/runs.ts`:**
       - `web/lib/execution-host/__tests__/fixtures/runtime-data-boundary-inventory.ts` (L1968, L3047, L3982 wrappers!) — MUST be updated atomically when `writeEvaluationFormInputs` / `materializeWorkspace` / worktree calls move!
       - `web/lib/execution-host/__tests__/diagnostics-freshness.test.ts` (`"lib/services/runs.ts": "fresh"`) — MUST be updated atomically if diagnostics call moves!
  2. `web/lib/scheduler.ts` (2,273L; 2 `any`, 1 `as unknown as`; 28 exports, 171 test consumers!):
     - Already has sibling `web/lib/scheduler/` directory (`lock.ts`, `budgets.ts`, `c2-eligibility.ts`, `start-allocated-run.ts`, `system-sweeps.ts`, `task-launch-source.ts`, etc.).
     - `promoteNextPending` (`L1001-2261`) mixes: pool selection (`flow`/`agent`/`librarian`), host-occupancy precheck, C1/C3 continuation candidate reading (`readContinuations` 111L, `acceptedInPool` 39L), fairness yielding (`yieldLastSlotToPeer` 28L), C2 Backlog task scan & reserve guard (`INV-8`), atomic claim transaction (`FOR UPDATE` on run/assignment/scratch + savepoint `tx.transaction`), and fire-and-forget post-lock dispatch (`doLaunch`, `scratch_create`, `run`, `runFlow`/`resumeRun`/`startAgentSession` with unhandled-rejection safety net).
     - **Source-sensitive guard:** `web/lib/tasks/__tests__/confidence-advisory.test.ts` (`INV-5`: checks `lib/scheduler.ts` never references `triage_confidence`) — extend it to scan all `lib/scheduler/*.ts` files (mirroring `collectTsFiles("lib/services/hitl")`)!
     - Verify 6 unused exports (`_maxConcurrentRunsFromEnv`, `_sqlBuilder`, `scratchPreCreateReadySql`, etc.) against tests/scripts before pruning any test-only hooks!
- **Proposed module and directory structure:**
  - `web/lib/services/runs/`:
    - `types.ts` — `LaunchRunInput`, `PromotionMode`, `LaunchRunContext`, `RunSyncAttemptDTO`, `RunDTO`
    - `flow-launch-resolve.ts` — input/source/evaluation/package-pin/flow-revision/runner resolution & validation (`assertCompiledFlowRolesLaunchable`, `appendRunnerResolutionWarningEvents`, `resolvePromotionMode`)
    - `flow-launch-workspace.ts` — `assertPinnedBaseCommitReachable`, `materializeWorkspace`, `writeEvaluationFormInputs`, pre-commit cleanup compensation
    - `flow-launch-persist.ts` — atomic launch transaction (`runs` + `runSessions` + `workspaces` + `evaluationParticipants` + `mintPlacement` + task status CAS, typed `Db` — 0 `any`!)
    - `flow-launch-dispatch.ts` — `executeFlowLaunch`, `startAllocatedFlow`, `launchRunStaged`, `launchTasklessAgentCarrierRun`, `launchAcceptedTaskRun`, `launchRun`
    - `run-dto.ts` — `getRunDTO` (typed `Db` — 0 `any`!)
    - `web/lib/services/runs.ts` — compatibility facade preserving all 12 exports (~50L)
  - Extending `web/lib/scheduler/`:
    - `capacity.ts` (expanded from Phase 9b) — `SchedulerPool`, `POOL_RUN_KINDS`, `poolForRunKind`, `maxConcurrent*Cap`, `capForPool`, `effectivePoolCap`, `countLiveRuns`, `orchestratorActiveChildrenAtCap`, `queuedRunHasAvailableSlots`, `scratchCapacityDecision`, `assertScratchCapacityAvailable*`, `assertAssistantCapacityAvailable*`
    - `admission.ts` — `tryStartRun`, `releaseSlotOnIdle`
    - `promotion-candidates.ts` — `queuedRunFifo`, `readContinuations`, `acceptedInPool`, `yieldLastSlotToPeer`, `resumeHandleForQueuedRun`, `taskLaunchPromotionOutcome`
    - `promotion-claim.ts` — transactional candidate selection & claim (C1, C2 reserve guard `INV-8`, C3, scratch_create) under `takeSchedulerLock`
    - `promotion-dispatch.ts` — post-lock fire-and-forget dispatch with unified sync+async catch guard (`promoteNextPending`)
    - `web/lib/scheduler.ts` — compatibility facade preserving all supported exports (~80L)
- **Transaction & side-effect invariants:**
  - Exact advisory lock (`takeSchedulerLock`) → pool cap → host capacity → row lock (`FOR UPDATE`) ordering preserved identically.
  - External Git/worktree preparation stays outside DB transactions; post-lock dispatch stays fire-and-forget with its single unhandled-rejection catch wrapper (`scheduler.ts:2173-2181`).
  - Zero scheduling policy changes; intentional differences between Agent and Flow admission preserved verbatim.
- **Explicit implementation tasks:**
  - [ ] **Task 11.1:** Decompose `web/lib/services/runs.ts` into `web/lib/services/runs/*`, replacing `type Db = any` and `schemaModule as unknown as Record<string, any>` with typed `Db` (0 `any`, 0 `as never`, 0 `as unknown as`), and atomically update `runtime-data-boundary-inventory.ts`, `diagnostics-freshness.test.ts`, and `docs/system-analytics/host-diagnostics.md`. *Logging:* Preserve all launch, compensation, and runner-warning structured logs.
  - [ ] **Task 11.2:** Decompose `web/lib/scheduler.ts` into `web/lib/scheduler/{capacity,admission,promotion-candidates,promotion-claim,promotion-dispatch}.ts`, replacing `type Db = any` with typed `Db`, preserving all exported signatures used by 171 test files (grep `__tests__/` before pruning any internal export!), and extending `confidence-advisory.test.ts` to scan `lib/scheduler/` recursively. *Logging:* Preserve all scheduler promotion, refusal, and dispatch-error logs.
- **Exact validation commands:**
  - `pnpm --filter maister-web typecheck`
  - `pnpm --filter maister-web exec eslint --quiet lib/services/runs.ts lib/services/runs/ lib/scheduler.ts lib/scheduler/`
  - `pnpm validate:docs && pnpm --filter maister-web db:erd --check`
  - `pnpm --filter maister-web test:unit lib/execution-host/__tests__/runtime-data-boundary-inventory.test.ts lib/execution-host/__tests__/diagnostics-freshness.test.ts lib/tasks/__tests__/confidence-advisory.test.ts lib/db/__tests__/migration-journal-integrity.test.ts`
  - `pnpm --filter maister-web test:integration app/api/__tests__/task-launch-admission.integration.test.ts app/api/runs/__tests__/launch-branch.integration.test.ts app/api/runs/__tests__/relaunch-gate.integration.test.ts app/api/runs/__tests__/route.enforcement.integration.test.ts lib/scheduler/__tests__/ lib/db/__tests__/canonical-sql.integration.test.ts`
- **Commit checkpoint:** **C18** (`refactor(web): decompose executeFlowLaunch and promoteNextPending with strict Db typing`).

#### Phase 11b — Recovery/Reconciliation & Agent Finalization (`reconcile.ts`, `agents/finalization.ts`)

- **Objective:** Decompose `runReconcileSweep` (1,327L in `web/lib/reconcile.ts`, 3,290L; 2 `any`, 8 `as unknown as`) and `prepareAgentFinalization` (1,236L in `web/lib/agents/finalization.ts`, 2,003L) into clean discovery, classification, transactional settlement, and post-commit cleanup modules while preserving recovery ordering, fencing, idempotency, and the canonical separation between execution completion, result validity, delivery, physical quiescence, and resource release.
- **Governing Specs (SDD):** `docs/system-analytics/reconciliation-gc.md` (ADR-033..036), `docs/system-analytics/run-results.md` (ADR-165), `docs/system-analytics/operational-agent-results.md`, `docs/system-analytics/operational-agent-lifecycle.md`, `docs/system-analytics/agents.md`, canonical SQL triggers (`validate_operational_terminal_result`, `runs_settle_task_launch`). Zero DB schema/migration changes.
- **TDD (`SPEC → RED → GREEN → REFACTOR`) & Edge-Case Matrix:**
  1. **SPEC & RED:** Confirm baseline pass on pure classify/evidence unit tests (`reconcile-classify.test.ts`, `reconcile-evidence.test.ts`, `agent-turn-lost-outcome.test.ts`) and 7 owning DB integration suites; verify edge cases (stale C2 claim, orphan shared tree, `runs → assignment → episode → human` `FOR UPDATE` deadlock-free ordering, L3 quarantine result handling, awaiting `promoteNextPending` promise rather than unawaited `void`).
  2. **GREEN:** Extract `web/lib/reconcile/*` and `web/lib/agents/finalization/*`, atomically updating `runtime-data-boundary-inventory.ts` for `cleanupAcceptedResources` and preserving canonical entry points (`prepareAgentRunFinalization`, `finalizeAgentRun`).
  3. **REFACTOR:** Eliminate all 2 `any` + 8 `as unknown as` casts in `reconcile*` by replacing `type Db = any` with strict typed `Db`; check monorepo references including `__tests__/` before pruning any export; verify `canonical-sql.integration.test.ts` green.
- **Measurable acceptance criteria:** `reconcile.ts` <70L and `agents/finalization.ts` <140L facades; **0** `any` and **0** `as unknown as` in `reconcile*` and `agents/finalization*`; `runtime-data-boundary-inventory.test.ts`, `canonical-sql.integration.test.ts`, all 3 unit suites, and all 7 integration suites pass green.
- **Current source-level findings:**
  1. `web/lib/reconcile.ts` (3,290L):
     - Pure classifier (`L413-893`): `classifyRunReconcile` (`classifyInner` 263L), `evidenceClassification` (41L), `mapReasonToCrashReason` (29L).
     - Independent sub-sweep helpers (`L952-1961`): `checkWorkspaceHandles` (74L), `stopGraphOnlyCutoverSessions` (47L), `reapAbandonedRunSessions` (55L), `remoteAbandonedRunSessions` (65L), `resolveGraceAnchor` (46L), `isTakeoverReturnCandidate` (33L), `observeCliDriver` (48L), `crashUnownedCli` (52L), `loadCandidates` (251L), `closeTerminalRunAssignments` (42L), `recoverOrphanSharedTrees` (107L).
     - `runReconcileSweep` (`L1963-3289`, 1,327L): runs independent recovery passes (flow node answers/questions, legacy pending scratch, expired scratch pre-create claims, stale C2 claims, orphan shared trees), loads active supervisor sessions + per-repo worktree sets + candidates, inspects host/evidence per candidate (`PER_PASS_CONCURRENCY`), classifies, executes transactional crash/recovery decisions (`evidenceCrash`, `FOR UPDATE`), closes terminal assignments, and promotes freed slots via `promoteNextPending` (returning promise, never unawaited `void`).
     - Eliminating `type Db = any` + `schemaModule as unknown as Record<string, any>` removes all 2 `any` and 8 `as unknown as ExecutionDb` casts!
  2. `web/lib/agents/finalization.ts` (2,003L; 0 `any`, 0 `!`):
     - `prepareAgentFinalization` (`L640-1875`, 1,236L) contains a 732L transactional `apply(tx)` closure (`L913-1644`) + 227L `afterCommit()` closure (`L1646-1872`) + 85L `cleanupAcceptedResources` (`L1741-1825`).
     - **Critical source-sensitive guard:** `runtime-data-boundary-inventory.ts` (L377, L1484, L4156) tracks `lib/agents/finalization.ts#cleanupAcceptedResources` calling `removeOwnedPlainAgentDirectory` — MUST be updated atomically if `cleanupAcceptedResources` moves!
     - Canonical lock ordering inside `apply(tx)`: `runs FOR UPDATE` → `execution_assignments FOR UPDATE` → `continuation_episode FOR UPDATE` → `hitl_requests FOR UPDATE` → result commit + status CAS + assignment release + message superseding + wake emission in ONE transaction!
- **Proposed module and directory structure:**
  - `web/lib/reconcile/`:
    - `classify.ts` — pure `classifyRunReconcile`, `classifyInner`, `evidenceClassification`, `mapReasonToCrashReason` + types
    - `candidates.ts` — `loadCandidates`, `resolveGraceAnchor`, `isTakeoverReturnCandidate`, `observeCliDriver`, `checkWorkspaceHandles`
    - `orphan-and-session-reap.ts` — `recoverOrphanSharedTrees`, `stopGraphOnlyCutoverSessions`, `reapAbandonedRunSessions`, `remoteAbandonedRunSessions`, `crashUnownedCli`, `closeTerminalRunAssignments`
    - `sweep.ts` — `runReconcileSweep` split into discrete typed stages (`runPreSweepRecoveries`, `collectHostAndWorktreeEvidence`, `settleReconcileCandidate`)
    - `web/lib/reconcile.ts` — compatibility facade preserving all 10 exports (~50L)
  - `web/lib/agents/finalization/`:
    - `types.ts` — `AgentTerminalOutcome`, `AgentFinalStatus`, `AgentFinalizeOptions`, `TERMINAL_CAS_SOURCE`, `AgentFinalizationApplication`, `PreparedAgentFinalization`, `agentTerminalCause`, `finalStatusForCleanAgentExit`
    - `context-and-evidence.ts` — `loadFinalizationContext`, pre-transaction public-result & L3 quarantine/workspace inspection
    - `transaction-apply.ts` — `applyAgentFinalizationInTx` (preserving exact `runs → assignment → episode → human` `FOR UPDATE` lock order and single-tx result+CAS+supersede+wake commit)
    - `post-commit-cleanup.ts` — `runAgentFinalizationAfterCommit`, `cleanupAcceptedResources` (update `runtime-data-boundary-inventory.ts` atomically!)
    - `undispatched-failure.ts` — `prepareUndispatchedAgentFailure`, `prepareCheckpointedAgentFailure`, `finalizeRevokedIdleAgentRun`
    - `web/lib/agents/finalization.ts` — canonical finalization entry point (`prepareAgentRunFinalization`, `finalizeAgentRun`, and all 11 exports preserved; ~120L)
- **Explicit implementation tasks:**
  - [ ] **Task 11.3:** Decompose `web/lib/reconcile.ts` into `web/lib/reconcile/*`, replacing `type Db = any` with typed `Db` (removing all 2 `any` + 8 `as unknown as`), keeping `reconcile.ts` facade and exact sweep ordering (C2 claims → orphan trees → candidate inventory → per-candidate settlement → `promoteNextPending`). *Logging:* Preserve all reconcile classification, crash-reason, and sweep-summary structured logs.
  - [ ] **Task 11.4:** Decompose `web/lib/agents/finalization.ts` into `web/lib/agents/finalization/*`, preserving canonical `prepareAgentRunFinalization` / `finalizeAgentRun` entry points, exact lock order, and updating `runtime-data-boundary-inventory.ts` atomically for `cleanupAcceptedResources`. *Logging:* Preserve all finalization CAS, quarantine, and cleanup logs.
- **Exact validation commands:**
  - `pnpm --filter maister-web typecheck`
  - `pnpm --filter maister-web exec eslint --quiet lib/reconcile.ts lib/reconcile/ lib/agents/finalization.ts lib/agents/finalization/`
  - `pnpm --filter maister-web test:unit lib/__tests__/reconcile-classify.test.ts lib/__tests__/reconcile-evidence.test.ts lib/agents/__tests__/agent-turn-lost-outcome.test.ts lib/execution-host/__tests__/runtime-data-boundary-inventory.test.ts`
  - `pnpm --filter maister-web test:integration lib/__tests__/reconcile-sweep.integration.test.ts lib/__tests__/reconcile-host-evidence.integration.test.ts lib/__tests__/reconcile-orphan-shared-tree.integration.test.ts lib/__tests__/reconcile-stale-claim.integration.test.ts lib/agents/__tests__/finalization-transaction.integration.test.ts lib/agents/__tests__/agent-run-result.integration.test.ts lib/agents/__tests__/remote-operational.integration.test.ts lib/db/__tests__/canonical-sql.integration.test.ts`
- **Commit checkpoint:** **C19** (`refactor(web): decompose runReconcileSweep and prepareAgentFinalization`).

---

### Phase 12 — MCP Routing Decomposition (`mcp/src/tools.ts`)

- **Objective:** Decompose the 3,678L `mcp/src/tools.ts` (1,893L inline `TOOL_SPECS`, 361L `dispatchTool`, 1,201L `resolveRouting`, 124L `toolSpecForToolset`) into domain-aligned tool spec registries, input normalization helpers, and domain-specific route resolvers — building on the partial extraction already started in `mcp/src/{agent,initiative,knowledge,librarian-vault,schedule,scratch,signal,space,space-repository,task-launch}-tools.ts` — while maintaining 100% OpenAPI/MCP contract parity across both stdio and Streamable HTTP transports.
- **Governing Specs (SDD):** `docs/system-analytics/external-mcp-transport.md` (`EXTM-01..04`, `EDGE-EXTM-01..04`), `docs/system-analytics/external-operations.md`, `docs/system-analytics/external-api-mcp-traceability.md`, `docs/api/external/operations.openapi.yaml`, `docs/api/web.openapi.yaml`. Zero tool name, JSON schema, scope, HTTP path, or error-code changes.
- **TDD (`SPEC → RED → GREEN → REFACTOR`) & Edge-Case Matrix:**
  1. **RED:** Write failing unit test asserting: (a) duplicate tool-name registration across `mcp/src/specs/*` throws eagerly at load time; (b) `coerceNumericArgs` and path-segment normalization reject traversal/non-finite inputs cleanly without `!` non-null assertions; AND enable `import-x/no-cycle` (`maxDepth: 8`) in `mcp/eslint.config.mjs`.
  2. **GREEN:** Extract `mcp/src/specs/*` and `mcp/src/routing/*` preserving byte-for-byte `TOOL_SPECS`, `dispatchTool`, `toolNamesForToolset`, `toolSpecForToolset`, and `isToolInToolset`; verify `tool-contract.test.ts` (1,155L OpenAPI bidirectional parity), `verify:stdio-contract` (`EXTM-02` pure JSON-RPC stdout), `mcp-packaged.integration.test.ts` (real stdio + Streamable HTTP), and `pnpm validate:contracts` all pass **GREEN**.
  3. **REFACTOR:** Eliminate all 4 `!` assertions and the `as unknown as` (`L76`) where cleanly typed; grep the full monorepo (including `__tests__/` and `web/`) before pruning `isDelegationAdmissionTool`; update `Linked artifacts` in `docs/system-analytics/external-mcp-transport.md`.
- **Measurable acceptance criteria:** `mcp/src/tools.ts` <220L; 0 `!` assertions; 0 cycles across `mcp/src/**` (ESLint enforced); 100% pass on `tool-contract.test.ts`, `verify:stdio-contract`, `mcp` unit+integration, `mcp-packaged.integration.test.ts`, and `pnpm validate:contracts`.
- **Current source-level findings:**
  - `mcp/src/tools.ts` exports 7 symbols (`ToolSpec`, `TOOL_SPECS`, `isDelegationAdmissionTool` [verify usage — flagged unused in static scan; check `mcp/` and `web/` before pruning], `dispatchTool`, `toolNamesForToolset`, `toolSpecForToolset`, `isToolInToolset`) and has 4 `!` assertions and 1 `as unknown as` (`L76`).
  - `resolveRouting` (`L2313-3513`, 1,201L) is a giant switch covering ~75 tools across 8 clear domains: (1) Operations / Observatory / Stand operations; (2) Projects, Tasks, Clarifications, Comments, Triage, Relations; (3) Flows, Runners & Evaluations; (4) Memory & Knowledge; (5) Runs, Artifacts, Media, Delegation & Plan; (6) Librarian & Specialist Assignments; (7) HITL & Ask Human; (8) Already-extracted domain modules (`agent-tools`, `scratch-tools`, `schedule-tools`, `space-tools`, `initiative-tools`, `signal-tools`, `task-launch-tools`).
  - `mcp/src/__tests__/tool-contract.test.ts` (1,155L!) enforces an **exact bidirectional contract** between `TOOL_SPECS`, `TOOL_OP` (`mcp/src/operation-manifest.ts`), `TOOLSETS` (`mcp/src/toolsets.ts`), and `docs/api/external/operations.openapi.yaml` + `docs/api/web.openapi.yaml` (every property, enum, bound, required set, nullable, union arm, credential class, and `x-required-scope`!).
  - `mcp/scripts/verify-stdio-contract.ts` verifies the built `dist/main.js` bundle over real stdio JSON-RPC.
- **Proposed module and directory structure (`mcp/src/domains/` + `mcp/src/routing/`):**
  - `mcp/src/specs/` — split the remaining inline `TOOL_SPECS` entries out of `tools.ts` into domain spec files (`tasks-specs.ts`, `runs-specs.ts`, `hitl-specs.ts`, `memory-specs.ts`, `evaluations-specs.ts`, `stand-and-ops-specs.ts`, `librarian-specs.ts`) composed into `TOOL_SPECS` with duplicate-key assertion!
  - `mcp/src/routing/`:
    - `types.ts` — `ResolvedRoute`, `RouteContext`, `coerceNumericArgs`, query/header normalization helpers (eliminating the 4 `!` assertions)
    - `projects-tasks-routing.ts` — `project_*`, `task_*`, `clarification_*`, `comment_*`, `triage_set`, `relation_*`, `work_list`, `decisions_list`, `activity_feed`
    - `runs-artifacts-routing.ts` — `run_*`, `product_artifact_publish`, `readiness_get`, `gate_report`, `activity_pulse`, `specialist_assignment_work_decide`
    - `hitl-routing.ts` — `hitl_*`, `ask_human`
    - `memory-eval-ops-routing.ts` — `memory*`, `agent_memory_write`, `evaluation_*`, `flow_list`, `runner_list`, `operation_get`, `observatory_summary`, `stand_operation_*`, `librarian_*`
  - `mcp/src/tools.ts` — thin composition root (~200L) assembling `TOOL_SPECS`, `dispatchTool`, `toolNamesForToolset`, `toolSpecForToolset`, `isToolInToolset` and delegating routing to domain routers!
  - Extend `mcp/eslint.config.mjs` with `import-x/no-cycle` (`maxDepth: 8`) across `src/**/*.ts`!
- **Public APIs & behavioral invariants:**
  - Byte-for-byte identical tool names, descriptions, JSON input schemas, `annotations.readOnlyHint`, toolset visibility (`personal-assistant`, `project-integration`, `installation`, `librarian`, legacy), HTTP methods, URL path segment encoding (`path-segment.ts`), headers (`Idempotency-Key`, `If-Match`, `X-Maister-*`), and error translation across stdio and Streamable HTTP.
- **Explicit implementation tasks:**
  - [ ] **Task 12.1:** Extract inline `TOOL_SPECS` groups from `mcp/src/tools.ts:1-1893` into `mcp/src/specs/*` with a load-time duplicate-tool-name guard, keeping `TOOL_SPECS` key-identical and order/schema-compatible. *Logging:* Pure declarations — no logs.
  - [ ] **Task 12.2:** Extract `resolveRouting` (`L2313-3513`) and `coerceNumericArgs` into `mcp/src/routing/*` domain resolvers, eliminate the 4 `!` assertions, keep `dispatchTool` & `toolSpecForToolset` clean in `mcp/src/tools.ts`, and enable `import-x/no-cycle` in `mcp/eslint.config.mjs`. Verify `isDelegationAdmissionTool` usage across the monorepo (remove only if confirmed dead). *Logging:* Preserve existing `pino` dispatch/transport logs without logging bearer tokens or headers.
- **Exact validation commands:**
  - `pnpm --filter @maister/mcp exec eslint --quiet .`
  - `pnpm --filter @maister/mcp typecheck`
  - `pnpm --filter @maister/mcp build`
  - `pnpm --filter @maister/mcp verify:stdio-contract`
  - `pnpm --filter @maister/mcp test:unit` (includes `tool-contract.test.ts`, `tools.test.ts`, `librarian-tools.test.ts`)
  - `pnpm --filter @maister/mcp test:integration`
  - `pnpm validate:contracts`
  - `pnpm --filter maister-web test:integration app/api/v1/ext/__tests__/mcp-packaged.integration.test.ts` (exercises real packaged stdio + Streamable HTTP!)
- **Commit checkpoint:** **C20** (`refactor(mcp): decompose MCP tool specs, dispatch, and domain routing`).

---

### Phase 13 — Deferred Technical Debt Investigation & Isolated Behavioral Remediations

**Strict separation rule:** Every confirmed defect gets its own deterministic RED → GREEN test and its own atomic `fix(...)` commit checkpoint — NEVER bundled with structural refactoring commits!

Based on our source-level investigation in this checkout, here is the verified disposition of all three Section 11 items plus the bounded register of additional discovered issues:

#### Checkpoint C21a — Workbench Lifecycle Viewer Attribution & Lock Boundary (`Section 11.2`)

- **Governing Specs (SDD):** `docs/system-analytics/workbench-lifecycle.md` (ADR-148/181/228), `docs/system-analytics/workbench-git.md`, `docs/api/web.openapi.yaml` (`/stop-archive`, `/stop-drop`, `/drop`), canonical Postgres trigger `web/lib/db/canonical/require_addressed_workspace_disposal_receipt.sql` (`released.payload->>'claimId' = OLD.lifecycle_operation_attempt_id`). Zero DB schema/migration changes.
1. **Confirmed Defect 11.2a — `stopThenArchive` & `stopThenDrop` drop `viewerUserId` on `parkedCtx` reload (`web/lib/workbench-lifecycle/stop-dispose.ts:86, 124`):**
   - *Violated contract:* `web/lib/workbench-lifecycle/context.ts:399-401` and `types.ts:177-180, 258-260` (ADR-181 D2: authenticated entry points must attach `viewerUserId = sessionUser.id` onto reloaded `LifecycleContext` so `claimLifecycleOperation` records `actorUserId: sessionUser.id`, matching `archiveWorkbench`, `dropWorkbench`, and the addressed branches at `stop-dispose.ts:71, 110`).
   - *RED → GREEN reproduction (`web/lib/workbench-lifecycle/__tests__/service.test.ts`):* Call `stopThenArchive("run-1", { deps: d })` and `stopThenDrop("run-1", { deps: d })` with `requireActiveSession` returning `{ id: "user-1" }` and `loadContext` returning a context without `viewerUserId`; assert `d.claimLifecycleOperation` receives `actorUserId: "user-1"`. Currently fails **RED** (`actorUserId: null`); setting `parkedCtx.viewerUserId = sessionUser.id` at `stop-dispose.ts:86, 124` turns **GREEN**.
2. **Confirmed Defect 11.2b — `lockAddressedDisposalRun(client, ...)` called outside a DB transaction in `removeAddressedWorkbench` (`web/lib/workbench-lifecycle/addressed-disposal.ts:840`):**
   - *Violated contract:* `lockAddressedDisposalRun` issues `SELECT ... FROM runs WHERE id = $1 FOR UPDATE NOWAIT`, but `removeAddressedWorkbench` passes the root autocommit `client` pool rather than a transaction `tx`. PostgreSQL releases the lock immediately after the `SELECT` returns, leaving a TOCTOU window where a concurrent `recover`/`rework-claim` can flip a parked orchestrator run to `Running` before `cascadeOrchestratorIfNeeded(run)` abandons its children, followed by `disposeAddressedWorkbench` failing with `PRECONDITION`.
   - *Airtight bounded fix design (replaces invalid read-only-preflight option and honors `require_addressed_workspace_disposal_receipt.sql` + `claims.ts` lock order):*
     - NEVER hold a `FOR UPDATE` DB lock across `cascadeOrchestratorIfNeeded` (which makes supervisor HTTP calls and takes `takeSchedulerLock`).
     - In `removeAddressedWorkbench` when `!workspace.removedAt`:
       1. Open a short DB transaction locking `workspaces` → `runs` (canonical `claims.ts:471` lock order), validate via `lockAddressedDisposalRun(tx, workspace, owner)`, and acquire `claimLifecycleOperation` → returns `{ run, attemptId }` committed on `workspaces.lifecycle_operation_*`.
       2. Outside the DB transaction, invoke `cascadeOrchestratorIfNeeded(run)`. Wrap in `try/catch`: if cascade fails with a non-transient error (not `EXECUTOR_UNAVAILABLE`), finalize the claim as `"failed"` via `finalizeLifecycleOperation` so the workspace is never stranded in `"claiming"` until lease expiry.
       3. Thread `preclaimedAttemptId: attemptId` into `disposeAddressedWorkbench` → `reserveAddressedDisposalInTx` so `claimLifecycleOperation` receives `replay: { attemptId: preclaimedAttemptId, assertOwner }` (avoiding self-conflict when no `workspace.preserve` row exists yet!) and inserts `workspace.preserve` / `workspace.release` with `claimId = attemptId`, satisfying `require_addressed_workspace_disposal_receipt.sql` (`released.payload->>'claimId' = OLD.lifecycle_operation_attempt_id`) atomically!
   - *Tasks (SPEC → RED → GREEN → REFACTOR):*
     - [ ] **Task 13.0a (Spec-First):** Amend `docs/system-analytics/workbench-lifecycle.md` (`Lifecycle operation claims` & `Combined stop + worktree ops`, respecting `docs/CLAUDE.md` R5/R5a) to state explicitly that `stopThenArchive`/`stopThenDrop` preserve `viewerUserId` across the post-stop context reload and that addressed orchestrator disposal acquires its durable lifecycle claim before cascading descendants outside the transaction and replays that claim ID into disposal settlement. *Logging:* Docs only. *Verification:* `pnpm validate:docs`.
     - [ ] **Task 13.1 (RED → GREEN):** Add failing test in `web/lib/workbench-lifecycle/__tests__/service.test.ts` asserting `actorUserId: "user-1"` for `stopThenArchive` and `stopThenDrop`; attach `parkedCtx.viewerUserId = sessionUser.id` in `stop-dispose.ts:86, 124`. *Logging:* Preserve existing lifecycle logs (now accurately carrying actor attribution).
     - [ ] **Task 13.2 (RED → GREEN):** Add real-Postgres integration test (`web/lib/workbench-lifecycle/__tests__/addressed-disposal-fence.integration.test.ts`) characterizing: (a) concurrent `recover` racing `removeAddressedWorkbench` before `cascadeOrchestratorIfNeeded` is refused cleanly (`409 CONFLICT busy`) and cannot flip a parent while children cascade; (b) cascade failure finalizes the pre-acquired claim to `"failed"` (reclaimable on retry); (c) happy-path addressed orchestrator drop replays `preclaimedAttemptId` through `workspace.preserve`/`workspace.release` and passes the Postgres `require_addressed_workspace_disposal_receipt` trigger. Implement the short-tx pre-claim + `preclaimedAttemptId` replay in `addressed-disposal.ts`. *Logging:* Log `WARN` on refused concurrent disposal claim and failed pre-cascade claim cleanup.
   - *Validation:* `pnpm validate:docs && pnpm --filter maister-web typecheck && pnpm --filter maister-web test:unit lib/workbench-lifecycle/__tests__/service.test.ts && pnpm --filter maister-web test:integration lib/workbench-lifecycle/__tests__/workbench-stop.integration.test.ts lib/workbench-lifecycle/__tests__/addressed-disposal-fence.integration.test.ts lib/db/__tests__/canonical-sql.integration.test.ts`
   - *Measurable acceptance criteria:* `lockAddressedDisposalRun` is NEVER called on an autocommit pool; `stopThenArchive`/`stopThenDrop` pass `actorUserId = sessionUser.id`; concurrent recover cannot race orchestrator cascade; `require_addressed_workspace_disposal_receipt` and `canonical-sql.integration.test.ts` green.
   - *Commit checkpoint:* **C21a** (`fix(workbench): preserve viewer attribution on stop-dispose and fence addressed cascade`).

#### Checkpoint C21b — Supervisor Storage Accounting (`Section 11.1`)

- **Governing Specs (SDD):** `docs/supervisor.md` (`state.sqlite` physical guard & runtime storage unavailability), `docs/configuration.md` (A/B stabilization resource budget), `docs/api/supervisor.openapi.yaml` (`503 EXECUTOR_UNAVAILABLE { reason: "runtime_storage_unavailable" }`). Zero SQLite v31 schema changes.
1. **Confirmed Defect 11.1a — Nested `storage.write` in `failRuntimeObjectInStore` → `updateRuntimeObject` (`supervisor/src/host-state/runtime-files-and-objects.ts:184, 203, 272`):**
   - *Violated contract:* `docs/supervisor.md:1323-1329` & `supervisor/src/sqlite-storage.ts:178` (single physical headroom guard per write; no WAL checkpoint inside active transactions). Outer `storage.write` starts `BEGIN IMMEDIATE`, then `updateRuntimeObject` re-enters `storage.write`, double-counting `cachedOps` (+2) and `cachedEstimatedBytes` (+64 KiB) and risking an in-transaction `physicalSnapshot()` with `wal_checkpoint` disabled (`!db.isTransaction === false`).
   - *Bounded fix:* Call `applyRuntimeObjectUpdate(db, id, ...)` directly inside `failRuntimeObjectInStore` (matching sibling `sealRuntimeObject` at `:404`), keeping one outer `storage.write` envelope.
   - *RED → GREEN test (`supervisor/src/__tests__/runtime-storage.integration.test.ts` or dedicated test):* Open file-backed `openHostState` with tight `stateMaxBytes` (or 15 prior writes), spy on `fs.statfsSync`, call `state.failRuntimeObject(id, "missing")`. **RED:** `statfsSync` called twice (`2`); **GREEN:** called once (`1`), row updated to `"missing"`, `runtime_object.state` event emitted atomically.
2. **Confirmed Defect 11.1b — `insertWorkspaceWait` bypasses `storage.write` (`supervisor/src/host-state/workspaces.ts:663-675`):**
   - *Violated contract:* `docs/configuration.md:1726-1741` & `docs/supervisor.md:1323-1342` (all runtime SQLite writes pass the physical guard, respect `available === false`, enforce 8 MiB headroom, and latch unavailable on `ENOSPC`/`SQLITE_FULL`). Every other mutator in `workspaces.ts` (10/10) uses `storage.write`.
   - *Bounded fix:* Wrap `insertWorkspaceWait` in `storage.write(() => { ... })`. Verify caller `observeWaitWorkspaceHead` (`supervisor/src/workspace-wait-head.ts:159`) propagates `runtime_storage_unavailable` cleanly through `runCommand`.
   - *RED → GREEN test:* (A) Latch storage unavailable via `reportRuntimeStorageFailure(ENOSPC)` and call `state.insertWorkspaceWait(witness)` — **RED:** commits row; **GREEN:** throws `HostRuntimeEventError("runtime_storage_unavailable")`, no row persisted. (B) Exhaust physical headroom (`statfsSync` or `PRAGMA max_page_count`) and call `insertWorkspaceWait` — **RED:** writes or fails unlatched; **GREEN:** throws `runtime_storage_unavailable` and latches `runtimeStorageAvailable() === false`.
   - *Tasks (SPEC → RED → GREEN → REFACTOR):*
     - [ ] **Task 13.0b (Spec-First):** Clarify `docs/supervisor.md:1323-1342` to explicitly state that every runtime SQLite mutator under `supervisor/src/host-state/*` (including `insertWorkspaceWait`) executes within a single non-nested `storage.write` envelope. *Logging:* Docs only. *Verification:* `pnpm validate:docs`.
     - [ ] **Task 13.3 (RED → GREEN):** Add storage-pressure characterization tests for `failRuntimeObject` (single `statfsSync` measurement) and `insertWorkspaceWait` (latched unavailable + headroom refusal + `observeWaitWorkspaceHead` error propagation); apply both fixes in `runtime-files-and-objects.ts` and `workspaces.ts`. *Logging:* Preserve `runtime-object-read-failed` `log.warn` and `runtime-storage-unavailable` `logger.error`.
   - *Validation:* `pnpm validate:docs && pnpm --filter @maister/supervisor typecheck && pnpm --filter @maister/supervisor test:unit && pnpm --filter @maister/supervisor test:integration`
   - *Measurable acceptance criteria:* `failRuntimeObject` triggers exactly 1 physical snapshot check per call; 11/11 mutators in `workspaces.ts` execute inside `storage.write`; `insertWorkspaceWait` refuses latched-unavailable & low-headroom states with `runtime_storage_unavailable`; zero SQLite schema version changes.
   - *Commit checkpoint:* **C21b** (`fix(supervisor): eliminate nested storage.write in failRuntimeObject and guard insertWorkspaceWait`).

#### Checkpoint C21c — HITL Agent Idle Resume Host Capacity Parity (`Section 11.3`)

- **Governing Specs (SDD):** `docs/system-analytics/execution-host-placement.md` (`HPL-02`, `EDGE-HPL-04`, `EDGE-HPL-05`), `docs/system-analytics/execution-host-stage-d-traceability.md`, `docs/system-analytics/hitl.md` (respond `503` offline / `202` queued contract), `docs/api/web.openapi.yaml`, canonical trigger `guard_stage_d_host_debit`. Zero DB schema/migration changes.
- **Confirmed Defect 11.3 — `runAgentIdleResume` omits `readHostCapacityWaitReason` and `reserveRunHostCapacity` SAVEPOINT (`web/lib/services/hitl/permission-idle-resume.ts:230-258` vs `resume-slots.ts:264-321`):**
  - *Intentional differences preserved (DO NOT blindly consolidate):*
    1. `runAgentIdleResume` returns HTTP `503` retryable response + calls `markDeliveryFailure` when `resolveRunPlacementHost` throws `EXECUTOR_UNAVAILABLE` (interactive HTTP permission response contract, `docs/system-analytics/hitl.md:1442, 1531`), whereas `claimAgentResumeSlot` defers silently (`{ outcome: "queued" }`) for background `hook_trip`/`budget_breach`/continuation wakes.
    2. `runAgentIdleResume` only handles `NeedsInputIdle` and threads `args.recordSuccessAudit?.(tx, 202)` into the claim transaction.
  - *Confirmed Stage D defect (`HPL-02`, `docs/system-analytics/execution-host-placement.md:57, 79`):*
    1. `runAgentIdleResume` checks ONLY global `countLiveRuns(tx, "agent") >= effectivePoolCap(tx, "agent").cap` — completely skipping `readHostCapacityWaitReason(tx, placementHost.id)` (bypassing `owner_slots`, `draining`, `unavailable`, and per-host `execution_host_pressure`)!
    2. `runAgentIdleResume` NEVER calls `reserveRunHostCapacity(tx, runId)` inside a `SAVEPOINT` — leaving **0 rows** in `execution_host_slot_reservations` for the newly minted active epoch, causing `reservedHostOccupancy` to undercount by 1 and allowing concurrent admissions to double-book the host!
    3. Concrete audit verification rule for `"pending"` arm (`permission-idle-resume.ts:254-279`): Check `docs/system-analytics/hitl.md` and `app/api/runs/[runId]/hitl/[hitlRequestId]/respond/__tests__/` before editing — ONLY add `args.recordSuccessAudit?.(tx, 202)` if a failing spec test proves missing audit row on 202 retry; otherwise explicitly record intentional omission in the spec/register.
  - *Bounded fix:* Extract a shared transactional helper `claimAgentIdleSlotInTx(tx, { runId, placementHost, recordSuccessAudit })` (used by both `runAgentIdleResume` and `claimAgentResumeSlot`'s `NeedsInputIdle` arm — DRY without conflating outer error semantics!) that enforces `readHostCapacityWaitReason` + agent pool cap + `SAVEPOINT` + `claimAgentIdleResumeInTransaction` + `reserveRunHostCapacity`, while keeping each caller's distinct outer HTTP `503` vs background-queue error handling intact!
  - *RED → GREEN tests (`web/lib/services/__tests__/hitl-agent-resume-cap.integration.test.ts`):*
    - Test A: Global agent cap = 5, pinned outbound host `owner_slots = 1` occupied by another running run → `respondToHitl` on parked agent permission currently **RED** (admits to `Running`, burns epoch 2); **GREEN** defers to `NeedsInputIdle`, preserves `checkpointAt`, stamps `resumeRequestedAt`, retains epoch 1.
    - Test B: Unoccupied host `owner_slots = 1` → `respondToHitl` admits to `Running` epoch 2; currently **RED** (0 rows in `execution_host_slot_reservations`, second parked run over-admits!); **GREEN** persists 1 slot reservation row for epoch 2 and second parked run defers `{ outcome: "queued" }`.
    - Test C (non-regression): Offline placement host (`EXECUTOR_UNAVAILABLE`) on interactive `respondToHitl` still returns HTTP `503` retryable response and calls `markDeliveryFailure` (preserving `hitl.md` contract!).
  - *Tasks (SPEC → RED → GREEN → REFACTOR):*
    - [ ] **Task 13.0c (Spec-First):** Amend `docs/system-analytics/hitl.md` and `docs/system-analytics/execution-host-placement.md` (preserving the ≤12-bullet R5a Expectations cap; update `execution-host-stage-d-traceability.md` if citing the new `HPL-02` test title) to clarify that interactive parked-agent permission resume enforces `HPL-02` per-host capacity and atomic slot reservation while keeping its HTTP `503` offline refusal. *Logging:* Docs only. *Verification:* `pnpm validate:docs && pnpm validate:requirements`.
    - [ ] **Task 13.4 (RED → GREEN):** Add Tests A, B, and C in `web/lib/services/__tests__/hitl-agent-resume-cap.integration.test.ts`; extract shared `claimAgentIdleSlotInTx` enforcing `readHostCapacityWaitReason` + `SAVEPOINT` + `reserveRunHostCapacity` for both `runAgentIdleResume` and `claimAgentResumeSlot` (`NeedsInputIdle`), while preserving `runAgentIdleResume`'s HTTP `503` offline contract and auditing `"pending"` per the concrete rule above. *Logging:* Log `DEBUG` on host-capacity deferral and `WARN` on `reserveRunHostCapacity` savepoint rollback (matching `resume-slots.ts:280, 310`).
  - *Validation:* `pnpm validate:docs && pnpm validate:contracts && pnpm validate:requirements && pnpm --filter maister-web test:integration lib/services/__tests__/hitl-agent-resume-cap.integration.test.ts app/api/runs/\[runId\]/hitl/\[hitlRequestId\]/respond/__tests__/host-pressure.integration.test.ts lib/agents/__tests__/remote-triager.integration.test.ts lib/db/__tests__/canonical-sql.integration.test.ts`
  - *Measurable acceptance criteria:* Occupied `owner_slots = 1` host defers parked agent permission resume cleanly without burning an epoch; admitted idle resume creates exactly 1 `execution_host_slot_reservations` row blocking concurrent over-admission; offline host still returns HTTP `503`; `HPL-02`, `canonical-sql.integration.test.ts`, `pnpm validate:docs`, and `pnpm validate:contracts` green.
  - *Commit checkpoint:* **C21c** (`fix(hitl): enforce per-host capacity and slot reservation on agent permission idle resume`).

#### Bounded Register of Additional Discovered Items (`Section 11.4`, Out of R4 Core Scope)

- **Adjacent host-capacity debit audit (deferred to R5 / follow-up ticket):** During Section 11.3 inspection, `web/lib/agents/turn-claim.ts:172-186` and `web/lib/runs/resume.ts:340-363` also appear to claim/resume without `reserveRunHostCapacity` — investigate separately with characterization tests rather than expanding R4 scope silently.
- **`SettingsPanel` write-on-render (`web/components/board/panels/settings-panel.tsx:76-85`):** `reconcileOriginRepoUrl` performs a DB write during a Server Component render when `isAdmin && project.repoPath !== null`. Intentional legacy reconciliation behavior; preserved verbatim in R4 and logged here for future explicit mutation-endpoint migration.
- **`runAgentIdleResume` `"pending"` branch audit omission (`permission-idle-resume.ts:254-279`) & `claimAgentResumeSlot` `"pending-evidence"` mapped to `"noop"` (`resume-slots.ts:319`):** Verify against `hitl.md` audit expectations during Task 13.4.

---

### Phase 14 — Architectural Consolidation and Final Qualification

- **Objective:** Reconcile all engineering documentation and architectural inventories, verify 100% public API compatibility, run the final AST structural/dependency/performance comparison against the Phase 1 baseline, and execute the complete local regression and production build qualification matrix while recording all remaining hosted/native/live qualification gates explicitly.
- **Documentation targets to update (per `docs/CLAUDE.md` R1–R9):**
  - `docs/architecture.md` — update Web component/query boundaries, new `web/lib/queries/*` and `web/lib/execution-host/client/*` / `transports/*` / `reconcile/*` / `scheduler/*` / `services/runs/*` / `agents/finalization/*` ownership, and `mcp/src/{specs,routing}/*`.
  - `docs/supervisor.md` — reflect `supervisor/src/workspace-prepare/*` registrar layout and `git-policy.ts` / `workspace-paths.ts` / `runtime-object-limits.ts` leaf modules.
  - `docs/screens/README.md`, `docs/screens/runs/{flow-run,scratch-run,run-inspector}.md`, `docs/screens/chrome/{launch-dialog,librarian-panel}.md`, `docs/screens/projects/task-detail.md`, `docs/screens/studio/editor.md`, `docs/screens/{mcps,settings-specialists,specialist-assignments}.md` — update source component paths where ownership moved to sub-modules (no visual/behavior changes).
  - `docs/system-analytics/{execution-hosts,scheduler,reconciliation-gc,hitl,agents,external-mcp-transport,flows}.md` — update Linked Artifacts source paths.
  - `AGENTS.md`, `web/CLAUDE.md`, `.ai-factory/ARCHITECTURE.md` — update "Find the owner" links and document the presentation-to-query boundary rule and ESLint guard.
  - **Preserve verbatim:** All historical ADRs (`docs/decisions/*`), migration history (`web/lib/db/migrations/*`, `web/lib/db/brain-migrations/*`), `.ai-factory/ROADMAP.md` (untouched!), and historical plans/evidence.
- **Explicit implementation tasks:**
  - [ ] **Task 14.1:** Reconcile all source-sensitive tests and architectural inventories (`runtime-data-boundary-inventory.ts`, `admission-incarnation-sites.test.ts`, `diagnostics-freshness.test.ts`, `confidence-advisory.test.ts`, `i18n-client-namespaces.test.ts`, `b-scope-compliance.test.ts`, `color-tokens.test.ts`, `metadata-auth.test.ts`, `panel.dom.test.ts`) and verify zero weakened rules or stale exemptions. *Logging:* None.
  - [ ] **Task 14.2:** Re-run the Phase 1 AST structural/SCC/DB-access/type-safety audit script and compile the quantitative before-and-after comparison table (file/function sizes, hooks/state counts, direct DB sites, SCC count & sizes, unused exports removed, casts eliminated, query counts, RSC payload / client bundle sizes, build/typecheck timings & peak RSS). *Logging:* Record commit SHA, Node version, OS/arch, and cache profile.
  - [ ] **Task 14.3:** Reconcile remaining engineering docs (`docs/architecture.md`, `docs/supervisor.md`, `docs/screens/*`, `docs/system-analytics/*`, `AGENTS.md`, `.ai-factory/ARCHITECTURE.md`) ensuring R5/R5a compliance (≤12 Expectations bullets) and zero broken links, then validate with `pnpm validate:docs:all` and `pnpm validate:contracts`. *Logging:* Docs only.
  - [ ] **Task 14.4:** Execute the complete local qualification matrix (Section 4 below, including `db:erd --check`, `migration-journal-integrity.test.ts`, and `canonical-sql.integration.test.ts` proving zero schema/migration/canonical-SQL drift) using `node scripts/observe-tests.mjs` and record any external hosted/native/live gates remaining before merge. *Logging:* Retain private observation receipts matching SHA and attempt.
  - [ ] **Task 14.5 (SOLID / KISS / DRY & MAIster Rules Audit Gate):** Verify across every new/modified file in R4 that: (a) zero unjustified `any` exists (any unavoidable `any` carries `// FIXME(any):`); (b) zero generic CRUD/DAO wrappers, DI frameworks, global state libraries, or trivial pass-through modules were introduced; (c) all new server query/domain modules carry `"server-only"` (and `web/lib/db/schema/*` does NOT); (d) all client code uses `errors-core.ts` and direct literal `useTranslations`; (e) zero secrets/credentials/raw paths appear in logs, SSE payloads, or RSC props; and (f) zero trivial or duplicated tests exist across the unit/integration/E2E tiers. *Logging:* Audit checklist recorded in closeout notes.
- **Commit checkpoint:** **C22** (`docs(arch): reconcile R4 ownership docs, architectural guards, and final qualification`).

---

### Phase Dependencies, Risk Register & Rollback Map

| Phase (Checkpoints) | Depends On | Primary Risks & Mitigations | Rollback Boundary |
| --- | --- | --- | --- |
| **Phase 1 (C1)** | None | Stale or noisy host baseline; run serially with `observe-tests.mjs` after `pnpm install --frozen-lockfile`; lock DB/API contract checksums (`Task 1.5`). | No code edits. |
| **Phase 2 (C2)** | Phase 1 | `diagnostics-freshness.test.ts` & `host-diagnostics.md` bijection on `settings/page.tsx`; `readRepoFiles` redaction in `ProjectAgentsPanel`. Mitigate with RED→GREEN integration tests + incremental ESLint guard (`Task 2.6`). | Revert `C2`. |
| **Phase 3a (C3)** | Phase 2 | Subtly diverging company/project host-grant SQL predicates; `targets:read` turning into 404. Mitigate with 7-state grant/offer RED→GREEN test + ESLint guard expansion. | Revert `C3`. |
| **Phase 3b (C4)** | Phase 2 | Losing pre-return TOCTOU `authorizeProjectScratchRun` + `assertRunKnowledgeDisclosure` in `scratch-runs/[runId]/layout.tsx` or `run-file-pane.tsx`. Mitigate with RED→GREEN TOCTOU specs + ESLint guard expansion. | Revert `C4`. |
| **Phase 4a–4b (C5–C6)** | Phase 2, 3b | Breaking persistent layout boundary (re-running loaders on `?file=`/`?wb=`), dropping ADR-071 D5 review-gate perf guard, or dropping pre-render transactional `grant(...)`. Mitigate with `C5` (loaders + ESLint lock) separated from `C6` (JSX) + 6 E2E specs. | Revert `C6`, or `C6` + `C5`. |
| **Phase 5a–5b (C7–C8)** | Phase 1 | Preview freshness races, `scheduleIdempotencyCache` loss on dialog reset, `color-tokens.test.ts` failure on `#f27f4c`. Mitigate with RED→GREEN edge tests + atomic `ALLOWED_FILE_RULES` update. | Revert `C8`, or `C7`. |
| **Phase 6a–6b (C9–C10)** | Phase 1 | Pushing `"use client"` into `hitl-decision-controls.tsx`, breaking `confirmationFingerprint` stripping on stale rework preview, or breaking `budget_breach` failed-claim replaceability. Mitigate with unit + `validate:contracts` + E2E rework/consensus suites. | Revert `C10`, or `C9`. |
| **Phase 7a–7b (C11–C12)** | Phase 1 | Cross-context draft/SSE leaks between Personal and Space panels; breaking `b-scope-compliance.test.ts` `<textarea` exemptions or `UT-LUI-08`; opening duplicate SSE streams in `RunTranscriptHistory`. Mitigate with atomic test updates, AsyncAPI `validate:contracts`, and RED→GREEN window-math tests. | Revert `C12`, or `C11`. |
| **Phase 8 (C13)** | Phase 1 | Stripping unknown Flow DSL keys or breaking `color-tokens.test.ts` (`#000000`) or edit-lock recovery. Mitigate with RED→GREEN `node-patch-helpers.test.ts`, `output-repair-roundtrip.test.ts`, `node-side-form.test.ts`, and `local-package-editor-blocking.test.ts`. | Revert `C13`. |
| **Phase 9a–9b (C14–C15)** | Phases 2–4 | Breaking `runtime-data-boundary-inventory.ts` (if `readCliOutputFile` moves), `admission-incarnation-sites.test.ts`, ADR-213 `librarianGovernedImports`, or breaking lint on the 39 pure-forwarding App Router pages. Mitigate with RED→GREEN strict `import-x/no-cycle` rules, Tarjan verification, and two-tier presentation-DB ESLint rule. | Revert `C15`, or `C14`. |
| **Phase 10a–10b (C16–C17)** | Phase 9b | Breaking WSS lease `FOR UPDATE` lock ordering, `diagnostics-freshness.test.ts` / `host-diagnostics.md` on `client.ts`, or `vi.mock("@/lib/execution-host/client")` in 61 tests. Mitigate by preserving `client.ts` facade + running `validate:contracts`, WSS multi-window, and supervisor integration suites. | Revert `C17`, or `C16`. |
| **Phase 11a–11b (C18–C19)** | Phase 9b (uses `scheduler/capacity.ts`) | Altering `FOR UPDATE` lock order in `scheduler`/`finalization`, deleting test-only exports, missing `runtime-data-boundary-inventory.ts` wrappers, or missing `confidence-advisory.test.ts` on `lib/scheduler/*`. Mitigate with full-repo export grep, atomic inventory updates, and `canonical-sql.integration.test.ts`. | Revert `C19`, or `C18`. |
| **Phase 12 (C20)** | Phase 1 | Schema/description/order drift in `TOOL_SPECS` or HTTP path/header encoding regressions across stdio & Streamable HTTP. Mitigate with RED→GREEN duplicate-key guard, `tool-contract.test.ts`, `verify:stdio-contract`, `validate:contracts`, and `mcp-packaged.integration.test.ts`. | Revert `C20`. |
| **Phase 13 (C21a–c)** | Phase 1 (independent of UI Phases 4–8; can run after Phase 1 or Phase 11) | Conflating behavioral fixes with refactors; self-conflicting `claimLifecycleOperation` on pre-cascade claim without `preclaimedAttemptId`; violating `require_addressed_workspace_disposal_receipt` or HTTP `503` offline contract in `runAgentIdleResume`. Mitigate via spec-first `Tasks 13.0a–c`, strict isolated RED→GREEN commits (`C21a`, `C21b`, `C21c`), and `canonical-sql.integration.test.ts`. | Revert any individual `C21a`/`C21b`/`C21c` independently. |
| **Phase 14 (C22)** | Phases 1–13 | Stale doc links/Mermaid/ERD, R5a >12 Expectations violations, or omitted external CI qualification disclosure. Mitigate with `pnpm validate:docs:all`, `pnpm validate:contracts`, `Task 14.5` SOLID/KISS/DRY audit, and full qualification matrix. | Revert `C22`. |

---

## 4. Final Qualification & Validation Matrix

Every command below is verified directly against `package.json`, `web/package.json`, `supervisor/package.json`, `mcp/package.json`, and `.github/workflows/ci.yml` in this checkout. Use read-only `exec eslint --quiet .` (NOT `pnpm lint`, which passes `--fix`) during qualification! Respect `MAISTER_MAX_CONCURRENT_HEAVY_CHECKS=1` on shared hosts and run Web production builds / E2E lanes sequentially (shared `.next` directory).

| Qualification Level | Exact Command(s) | Environment / Prerequisites | Required Evidence & Acceptance Claim |
| --- | --- | --- | --- |
| **1. Docker-free contracts, docs, DB-journal, inventory & lint** | `pnpm runtime:check`<br>`pnpm --silent test:inventory`<br>`pnpm validate:requirements`<br>`pnpm validate:contracts`<br>`pnpm validate:docs:all`<br>`pnpm --filter maister-web db:erd --check`<br>`pnpm --filter maister-web test:unit lib/db/__tests__/migration-journal-integrity.test.ts`<br>`pnpm test:runtime`<br>`pnpm test:stage-ab-lane`<br>`pnpm test:external-collection`<br>`pnpm --filter maister-web exec eslint --quiet .`<br>`pnpm --filter @maister/supervisor exec eslint --quiet .`<br>`pnpm --filter @maister/mcp exec eslint --quiet .` | Local macOS/Linux, Node `>=24.15.0 <25 \|\| >=26.13.0 <27`, no Docker (`DOCKER_HOST=tcp://127.0.0.1:1`) | 0 lint errors (including strict `import-x/no-cycle` & two-tier presentation-DB guard), all 23+ requirement groups green, OpenAPI/AsyncAPI/schema parity green, Mermaid/links/ADR/R5a/ERD (`db:erd --check`) green, main & Brain migration journals untouched and intact, `test:inventory` reconciled with 0 missing owners. |
| **2. Cross-package typecheck & Docker-free unit suites** | `pnpm --filter maister-web typecheck`<br>`pnpm --filter @maister/supervisor typecheck`<br>`pnpm --filter @maister/mcp typecheck`<br>`pnpm --filter @maister/stand-connector typecheck`<br>`pnpm --filter maister-web test:unit`<br>`pnpm --filter @maister/supervisor test:unit`<br>`pnpm --filter @maister/mcp build && pnpm --filter @maister/mcp verify:stdio-contract && pnpm --filter @maister/mcp test:unit && pnpm --filter @maister/mcp test:integration` | Local macOS/Linux, no Docker, `NODE_OPTIONS=--max-old-space-size=8192` for web typecheck | 0 TS errors across all 4 packages; 100% unit tests pass (10,741+ web unit, 604+ supervisor unit, MCP unit+wire+stdio contract); all source-sensitive guards pass (`runtime-data-boundary-inventory`, `admission-incarnation-sites`, `diagnostics-freshness`, `confidence-advisory`, `i18n-client-namespaces`, `b-scope-compliance`, `color-tokens`, `metadata-auth`, `tool-contract`). Measured elapsed time & peak RSS ≤ +10% of Phase 1 baseline. |
| **3. Production Next.js build & bundle/RSC check** | `MAISTER_BUILD_PROFILE=cold-no-maps node scripts/observe-tests.mjs cold pnpm --filter maister-web build` | Local macOS/Linux, no Docker, sequential build | Clean Next.js 16 production build; 0 client-boundary leaks; client chunk sizes for Run detail, Board, Studio, Scratch, Librarian ≤ baseline; build duration & peak RSS within baseline tolerance. |
| **4. Complete local DB, Canonical-SQL & Supervisor integration** | `pnpm --filter maister-web test:integration lib/db/__tests__/canonical-sql.integration.test.ts`<br>`pnpm --filter @maister/supervisor test:integration` (no args — full inventoried suite)<br>`pnpm --filter maister-web test:integration:ab`<br>`pnpm --filter maister-web test:integration:external`<br>`pnpm --filter maister-web test:integration:remainder` | Local macOS/Linux with Docker daemon running (ephemeral Testcontainers Postgres + real supervisor) | Zero canonical SQL/trigger drift (`db:canonical-sql --check` parity); full supervisor integration passes with 0 leaked processes/roots; Web A/B, External (including packaged MCP stdio+HTTP), and Remainder lanes pass with 0 leaks and verified collection receipts. |
| **5. Local browser qualification (Playwright)** | `pnpm --filter maister-web test:e2e:execution-ab`<br>`pnpm --filter maister-web test:e2e:librarian`<br>`pnpm --filter maister-web test:e2e:studio-catalog`<br>`pnpm --filter maister-web test:e2e:flow`<br>`pnpm --filter maister-web test:e2e` (sequential; or targeted CI subsets during phase checkpoints) | Local macOS/Linux with Docker + Chromium + Firefox installed | First-attempt passes (0 retries/skips) covering Run detail, `?file=`/`?wb=` navigation, child Run peek, Launch popover, Scheduling, HITL/Structured Ask/Rework/Consensus, Librarian/Space discussions, Scratch launch+detail, Transcript pagination/scroll anchor, Studio editor, Specialist assignments, EN/RU localization, keyboard/focus/modal a11y. |
| **6. Production isolation & multi-replica transport** | `pnpm --filter maister-web test:integration:isolation`<br>CI job `execution-stage-d-replicas` (`scripts/smoke-stage-d-web-replicas.ts --multi-window-transfers`) | macOS/Linux with Docker (note: full 6-part isolation runs on hosted `macos-15-intel` CI; Linux driver checked on Linux) | Proves WSS gateway, 25 MiB multi-window read relay, rolling recovery, HTTPS fallback, and process isolation across real Web replicas. |
| **7. Hosted CI, native platform & installed-runtime acceptance (External)** | GitHub Actions `.github/workflows/ci.yml`: `lint-typecheck-unit`, `node26-web-unit`, `node26-compatibility`, `execution-data-plane` (3 shards), `execution-runtime-supervisor` (Node 24 + 26), `execution-isolation` (6 parts + `complete`), `external-api-integration`, `external-browser-acceptance`, `librarian-acceptance`, `remote-project-browser-acceptance` (`ProjectUI` + `ReviewUI`), `company-brain-specialist-acceptance`, `studio-catalog-acceptance`, `structured-ask-artifact-acceptance`, `execution-image`, `execution-stage-d-replicas`, `execution-supervisor-native-install` (6 OS/arch targets), `execution-stage-d-artifacts` | Hosted GitHub Actions (`ubuntu-latest`, `ubuntu-24.04(-arm)`, `macos-15(-intel)`, `windows-2025`, `windows-11-arm`) | Required before merge for cross-OS native packaging (`darwin`/`linux`/`win32`), Node 24+26 matrix, signed systemd/OCI Stage D candidate, and production image split-user smoke. Local runs MUST NOT claim hosted CI or live-provider qualification. |
| **8. Live-provider qualification (Separate / Optional)** | `pnpm --filter maister-web test:e2e:live` (only if live-adapter credentials are configured; explicitly outside pure behavior-preserving R4 local acceptance) | Configured live ACP adapter credentials | Explicitly reported as **not executed** unless run with real provider evidence (adapter revision, runner, package revision, outcome). |

---

## 5. Performance & Resource Preservation Protocol

- **Baseline capture (Phase 1) vs Final check (Phase 14):** Compare comparable `cold` and `warm` executions (`observe-tests.mjs`, identical Node version, worker limits, and cache profile).
- **Hard preservation criteria:**
  1. **Database queries:** Zero extra queries on every refactored page/layout/component; measurable reduction in sequential query latency on `RunDetailLayout`, `TaskDetailPage`, `ProjectAgentsPanel`, and `ScratchRunDetailLayout` via safe `Promise.all` parallelization of independent post-auth queries.
  2. **Client JS & RSC payload:** No increase in `CLIENT_NAMESPACES`, no new client dependencies (`"use client"` never pushed upward into Server Components), and no increase in serialized RSC payloads (DTO projections strictly narrow, zero raw DB rows).
  3. **Live subscriptions & memory:** Zero duplicate SSE `EventSource` connections (`RunStreamProvider` shared across Run detail/transcript/peek; `THREAD_SYNC_EVENT` keeps Space panel + page on 1 SSE stream); zero leaked event listeners or timers on modal/panel unmount (`AbortController` cleanup verified).
  4. **Build, typecheck & runtime overhead:** Typecheck duration/memory, production build duration/memory, execution-host WSS/relay throughput (`wss-read-relay.integration.test.ts`), and scheduler/reconcile sweep duration remain within normal measurement noise (≤10% median variance over 3 matched runs; any >10% shift requires attribution before checkpoint acceptance).

---

## 6. Definition of Done & Final Comparison Checklist

R4 is complete when ALL of the following are verified with recorded evidence (commit SHA, package, platform, Node version, lane):

- [ ] All 16 direct-DB presentation files (12 pages + 2 layouts + `project-agents-panel.tsx` + `account/actions.ts`) contain zero direct Drizzle/SQL/transaction mutations, and all 6 forwarding Server Components are cleaned/classified.
- [ ] All 10 primary React/page targets + 3 adjacent high-risk UI modules (`scratch-conversation.tsx`, `automation-schedule-modal.tsx`, `use-space-discussion.ts`) are decomposed along cohesive responsibility boundaries with preserved exports, `data-testid`s, EN/RU copy, focus/keyboard/responsive behavior, and layout/page boundaries.
- [ ] All 9 remaining large backend production orchestrators (`wss-gateway`, `wss-read-relay`, `execution-host/client`, `workspace-prepare-api`, `services/runs`, `scheduler`, `reconcile`, `agents/finalization`, `mcp/src/tools`) are decomposed with preserved wire/HTTP/DB/MCP contracts and zero `type Db = any` casts.
- [ ] All 7 smaller static runtime SCCs (sizes `19, 7, 4, 3, 2, 2, 2`) are reduced to **0**, and `web/lib/` SCC-220 is reduced by **≥57–60%** (to ≤87 files) with strict ESLint `import-x/no-cycle` and presentation DB `no-restricted-imports` guards active.
- [ ] All confirmed Phase 13 defects (`stopThenArchive`/`stopThenDrop` `viewerUserId`, `removeAddressedWorkbench` lock/cascade fence, `failRuntimeObject` nested `storage.write`, `insertWorkspaceWait` storage guard, `runAgentIdleResume` host-capacity/slot-debit parity) are fixed in isolated RED → GREEN commits with zero behavioral changes bundled into refactoring commits.
- [ ] Confirmed dead code (verified across full monorepo including `__tests__/` and `scripts/`) and unsafe casts (`any`, `as unknown as`, `as never`, `!`) are removed without weakening contracts; `.ai-factory/ROADMAP.md`, physical DB schema, main/Brain/SQLite migrations (`migration-journal-integrity.test.ts`, `db:erd --check`), canonical SQL triggers (`canonical-sql.integration.test.ts`), and historical ADRs are untouched.
- [ ] All SDD API/AsyncAPI/MCP contracts (`pnpm validate:contracts`), System Analytics & Screen docs (`pnpm validate:docs:all`, R5/R5a ≤12 Expectations cap), source-sensitive inventories, TDD RED→GREEN→REFACTOR suites (zero trivial/overlapping tests), and SOLID/KISS/DRY/MAIster rule checks (`Task 14.5`) pass, and the final before-vs-after comparison table covers all 16 required dimensions (file/function sizes, component responsibilities, hook/state ownership, direct DB sites, dependency graph & SCCs, API compatibility, dead code removed, duplication eliminated, type safety, DB query counts, client payload/rendering, build/typecheck perf, runtime resources, regression coverage, and remaining architectural concerns).
