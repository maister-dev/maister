# Implementation Plan: Per-Conversation Visibility Controls (`private` | `project`) for Project-Scoped Scratch Runs

Branch: `scratch_run_visibility_controls`
Created: 2026-12-01
Refined: 2026-12-02 (SDD + TDD RED→GREEN→REFACTOR + Parallel `/teamwork` Topology)

## Settings

- Testing: yes (strict TDD: RED → GREEN → REFACTOR in every wave/lane; non-overlapping test ownership; zero trivial tests)
- Logging: verbose (structured `pino` DEBUG/INFO/WARN/ERROR; zero private-content leakage)
- Docs: yes (SDD Phase-0 spec freeze before any code + mandatory completion verification)
- Architecture discipline: SOLID, KISS, DRY, strict project conventions (`CLAUDE.md`, `web/CLAUDE.md`, `docs/CLAUDE.md`, `.ai-factory/rules/*`)

## Roadmap Linkage

Milestone: "none"
Rationale: Standalone cross-workspace privacy and governance capability for project-scoped scratch runs across Engineering and Product workspaces.

## Reserved Global Numbers & Pre-Merge Renumber Pass

- **ADR:** `ADR-233` (`docs/decisions.md` + `docs/decisions/adr-233.md`; `max` at HEAD is `ADR-232`).
- **Drizzle migration:** `0440_scratch_run_visibility.sql` (`idx: 440` in `web/lib/db/migrations/meta/_journal.json` + `meta/0440_snapshot.json`; `max` at HEAD is `idx: 439`).
- **Consolidated ERD:** Regenerate `docs/db/erd.dbml` via `pnpm --filter maister-web db:erd` (never hand-edit; enforced by `pnpm validate:docs:all`).
- **Renumber pass (mandatory before merge):** After rebasing onto `master`, verify `max(ADR-NNN)` and `max(idx)` in `_journal.json`; renumber `ADR-233` and/or `0440` (SQL file, `_journal.json`, snapshot, `docs/db/erd.dbml`, `docs/database-schema.md`, `docs/db/runs-domain.md`, and prose references) if `master` advanced, then confirm `drizzle-kit generate` reports "No schema changes" and `pnpm validate:docs:all` passes.

## Deployment Touchpoints

- Migration `0440` requires the [non-rolling Web cutover](../../docs/deployment.md#16-scratch-conversation-visibility-adr-233). The migration CLI checks for other database sessions before applying the visibility schema.

---

## SDD Specification & Traceability Matrix

Every requirement (`VIS-*`) and edge case (`EDGE-VIS-*`) below is frozen in **Wave 0** documentation before any code is written and mapped to **one authoritative TDD test owner** (eliminating duplicate tests and trivial assertions).

### Functional & Security Requirements (`VIS-01` .. `VIS-20`)

| ID | Normative Requirement | Primary Enforcement Point | Authoritative Test Owner |
| --- | --- | --- | --- |
| `VIS-01` | `scratch_runs` carries `visibility` (`'private' \| 'project'`, `NOT NULL`, default `'private'`), audit columns `visibility_changed_at` / `visibility_changed_by`, enum CHECK, linked-task CHECK, and `(project_id, visibility, created_by_user_id)` partial index. | Migration `0440` + `web/lib/db/schema.ts` | `migration-0440-scratch-visibility.integration.test.ts` (Wave 1) |
| `VIS-02` | Pre-existing `scratch_runs` rows backfill to `'project'`; newly launched project scratch runs default to `'private'` unless `visibility: "project"` is specified or `linkedTaskId` is set. | Migration `0440` + `launchScratchRunStaged` | `migration-0440-scratch-visibility.integration.test.ts` + `visibility-foundation.integration.test.ts` (Wave 1) |
| `VIS-03` | When `visibility = 'project'`, existing project RBAC holds unchanged (`readScratchRun` for `viewer+`, `operateScratchRun` / `renameScratchRun` for `member+`, `readRepoFiles` for Product rail/files/transcript). | `authorizeProjectScratchRun` (`visibility.ts`) | `visibility.test.ts` (unit, Wave 1) + `scratch-visibility-routes.integration.test.ts` (Wave 2A) |
| `VIS-04` | When `visibility = 'private'`, ONLY the author (`scratch_runs.created_by_user_id === viewer.id`) retaining active project membership/action may read, stream SSE, post messages, answer HITL, inspect diff/files/artifacts/commands/transcript/peek, rename, operate, or change visibility. | `authorizeProjectScratchRun` (`visibility.ts`) | `visibility.test.ts` (Wave 1) + `scratch-visibility-routes.integration.test.ts` (Wave 2A) + `runs-and-ext-visibility.integration.test.ts` (Wave 2B) |
| `VIS-05` | All non-authors — **including global admins** — have zero access to private scratch content, titles, prompts, transcripts, diffs, files, or artifacts; protected reads fail closed with the existing unavailable-resource body. Ordinary browser routes use `404 PRECONDITION` with `details.reason: run_unavailable` or RSC `notFound()`. External Run routes use generic `404 NOT_FOUND`. | `authorizeProjectScratchRun` + `unavailableScratchRun` | `scratch-visibility-routes.integration.test.ts` (Wave 2A) + `runs-and-ext-visibility.integration.test.ts` (Wave 2B) |
| `VIS-06` | Non-personal project/service/agent tokens (`ownerUserId === null`) on `/api/v1/ext/*` and MCP NEVER see or mutate `private` scratch runs (404 / omitted from lists); personal tokens (including admin personal tokens) enforce `ownerUserId === created_by_user_id` on `private` scratches. | `authorizeProjectScratchRun` + `scratchRunVisibleSql(ownerUserId ?? null)` | `runs-and-ext-visibility.integration.test.ts` (Wave 2B) |
| `VIS-07` | Product read models (`getProjectConversations`, `loadProjectConversationSummaries`, `getArchivedProjectConversations`, `getProductWorkOverview`, `Spaces` overview) filter by `scratchRunVisibleSql(viewer.id)` and return `visibility`, `isOwn`, `authorName`, `authorInitials`. | `conversations.ts` + `work-overview.ts` | `product-visibility-read-models.integration.test.ts` (Wave 2A) |
| `VIS-08` | Engineering & attention read models (Portfolio, active workspace rail, Project board active workspaces, `/runs`, HITL `/inbox`, `decisions`, `updates`, `/activity`, `AttentionStream`, notification digests) filter by `scratchRunVisibleSql` / `runIdVisibleToViewerSql` for all roles including global admins. | `portfolio.ts`, `project.ts`, `runs-list.ts`, `hitl.ts`, `decisions.ts`, `updates.ts`, `activity-feed.ts`, `attention/stream/route.ts`, `notifications/*` | `read-models-attention-visibility.integration.test.ts` (Wave 2C) |
| `VIS-09` | Private Scratch facts stay available to authorized attention and system consumers. Project webhooks and automation cannot admit facts emitted while private or facts whose Run is private when they are admitted. | Project event outbox, owning automation consumers, and `webhook-delivery.ts` | `read-models-attention-visibility.integration.test.ts` and `triggers.integration.test.ts` |
| `VIS-10` | Global admins see anonymized operational metadata for active private scratches on `/admin/execution-host` Active Slots: `author`, `project`, `type: "private_scratch"`, `status`, `elapsedMs`, `executionMs` (via `loadRunTimings`), and `usage` (input, output, cache and total tokens), with `title: null`, `href: null`, `canOpen: false` — zero prompt/transcript/diff leakage. | `web/lib/execution-host/admin-status.ts` | `admin-telemetry-and-stop.integration.test.ts` (Wave 2C / Wave 4) |
| `VIS-11` | Global admins can operationally stop a stuck active slot via `POST /api/admin/execution-host/slots/[runId]/stop` (honoring `promoteNextPending` slot release), receiving strictly `{ ok, runId, runStatus, supervisorStopped }` with zero content fields and while still getting `404` on all content routes. | `stopOperationalSlotAsAdmin` (`web/lib/runs/stop.ts`) + admin route | `admin-telemetry-and-stop.integration.test.ts` (Wave 2B / Wave 4) |
| `VIS-12` | Observatory & cost rollups include private scratches in aggregate counts/tokens/costs for global admins (anonymized, no drill-down leakage in `/runs`), and filter other users' private scratches out for non-admin members/viewers. | `observatory.ts` + `observatory-overview.ts` | `admin-telemetry-and-stop.integration.test.ts` (Wave 2C) |
| `VIS-13` | Author can transition `private -> project` via `PATCH /api/scratch-runs/[runId]/visibility` (with UI confirmation warning that project members gain history & diff access); teammates immediately gain project-RBAC access. | `updateScratchRunVisibility` + `ScratchVisibilityControl` | `scratch-visibility-routes.integration.test.ts` (Wave 2A) + `scratch-visibility-controls.dom.test.ts` (Wave 3A) |
| `VIS-14` | Author can transition `project -> private` ONLY when `linked_task_id IS NULL` and no `product_task_materials` reference exists; upon hiding, teammates immediately lose point access (`404`) and the conversation disappears from teammates' rails, lists, and personal archives. | `updateScratchRunVisibility` + `scratchRunVisibleSql` | `scratch-visibility-routes.integration.test.ts` (Wave 2A) + `visibility-e2e-races.integration.test.ts` (Wave 4) |
| `VIS-15` | Linking a `private` scratch to a task — via post-launch `POST /api/scratch-runs/[runId]/link-task` OR via Product task handoff (`attachProductTaskMaterial`) — atomically promotes `visibility` to `'project'` in the SAME transaction, after the author acknowledges the sharing notice and the server verifies consent against the locked Scratch row. | `linkScratchRunToTask` + `attachProductTaskMaterial` + `ScratchLinkTaskDialog` + `TaskHandoff` | `scratch-visibility-routes.integration.test.ts` (Wave 2A) + `scratch-visibility-controls.dom.test.ts` (Wave 3A) |
| `VIS-16` | Launch UI (`ScratchLauncher` shared by Engineering `/scratch-runs/new` and Product `/product/projects/[slug]/new`) exposes segmented toggle `Private` (default) / `Project team`, locked to `Project team` when `linkedTaskId` is present; conversation header (`/scratch-runs/[runId]`) exposes clickable control for author and read-only `Project team` indicator for teammates. | `ScratchLauncher`, `ScratchVisibilityControl`, `RunHeader`, `ScratchRunDetailLayout` | `scratch-visibility-controls.dom.test.ts` (Wave 3A) |
| `VIS-17` | Product rail splits each expanded project into **My conversations** (top; subtle lock icon for `private`, team icon for `project`) and collapsible **Team conversations** below (collapsed by default unless active route is a teammate's conversation; shows author name/initials). | `web/components/product-workspace/project-rail.tsx` | `project-rail-visibility.dom.test.ts` (Wave 3B) |
| `VIS-18` | `product_run_archives` stays strictly personal per user: any teammate with access to a `project` scratch can archive/restore for themselves without affecting the author or others; button tooltip/aria-label reads `"Move to my archive"` / `"Переместить в мой архив"`. | `product_run_archives` + `setPersonalRunArchive` + `project-rail.tsx` | `product-visibility-read-models.integration.test.ts` (Wave 2A) + `project-rail-visibility.dom.test.ts` (Wave 3B) |
| `VIS-19` | Full EN + RU copy across all new/modified client & server UI surfaces, passing `CLIENT_NAMESPACES` AST enforcement (`i18n-client-namespaces.test.ts`) and EN/RU key parity. | `web/messages/{en,ru}.json` + `web/i18n/client-namespaces.ts` | `i18n-client-namespaces.test.ts` (Wave 3.0 & Wave 4) |
| `VIS-20` | Background system sweeps (`reconcile`, `keepalive-sweeper`, `workspace-gc`, `continuation-worker`, global concurrency cap `MAISTER_MAX_CONCURRENT_RUNS`) continue operating system-wide over `private` scratches identically to `project` scratches. | System workers unfiltered by viewer visibility | Verified by existing sweep suites + explicit assertion in `visibility-e2e-races.integration.test.ts` (Wave 4) |

### Boundary & Failure Edge Cases (`EDGE-VIS-01` .. `EDGE-VIS-14`)

| ID | Edge Case | Expected Behavior / Error Contract | Authoritative Test Owner |
| --- | --- | --- | --- |
| `EDGE-VIS-01` | Global admin requests another user's private Scratch Run through detail, stream, diff, files, transcript, HITL, or the external Run API. | Browser Run endpoints return `404 PRECONDITION` with `details.reason: run_unavailable`. External Run endpoints return generic `404 NOT_FOUND`. Structured Ask lookups keep their unavailable-question or unavailable-resource response. | `scratch-visibility-routes.integration.test.ts` + `runs-and-ext-visibility.integration.test.ts` |
| `EDGE-VIS-02` | Author of a `private` scratch is removed from the project (loses active project membership) | Author gets `404 run_unavailable` on direct routes and run disappears from all lists/rails. | `scratch-visibility-routes.integration.test.ts` |
| `EDGE-VIS-03` | Author of a `private` scratch is demoted to project `viewer` | Author retains read access (`readScratchRun`), loses write/mutate access (`operateScratchRun` → `403 UNAUTHORIZED`). | `visibility.test.ts` + `scratch-visibility-routes.integration.test.ts` |
| `EDGE-VIS-04` | Launch request specifies `{ visibility: "private", linkedTaskId: "<uuid>" }` | Rejected before worktree/DB/supervisor side effects with `409 PRECONDITION { reason: "linked_task_requires_project_visibility" }`. | `visibility-foundation.integration.test.ts` |
| `EDGE-VIS-05` | `launchKey` replay with same vs different `visibility` | Matching launch visibility returns the original Run and its current visibility. Pre-0440 receipts replay their original body and implicit Project team mode. A changed launch intent returns `409 CONFLICT`. | `visibility-foundation.integration.test.ts` |
| `EDGE-VIS-06` | Author attempts `project -> private` while `linked_task_id IS NOT NULL` OR `product_task_materials` row exists | Rejected `409 CONFLICT { reason: "scratch_linked_to_task" }`; DB CHECK also backstops `(linked_task_id IS NOT NULL, visibility = 'private')`. | `migration-0440-scratch-visibility.integration.test.ts` + `scratch-visibility-routes.integration.test.ts` |
| `EDGE-VIS-07` | Non-author attempts `PATCH /visibility` on a `project` scratch vs `private` scratch | `403 UNAUTHORIZED { reason: "scratch_visibility_author_only" }` on `project` scratch; `404 run_unavailable` on `private` scratch. | `scratch-visibility-routes.integration.test.ts` |
| `EDGE-VIS-08` | `POST /link-task` with same `taskId` vs different `taskId` (already linked) vs task from another project | Same `taskId` → idempotent `200 { alreadyLinked: true, promotedVisibility: false }`; different `taskId` → `409 CONFLICT { reason: "scratch_already_linked" }`; foreign project task → `409 PRECONDITION`. | `scratch-visibility-routes.integration.test.ts` |
| `EDGE-VIS-09` | Concurrent `POST /link-task` vs `PATCH /visibility { visibility: "private" }` | Serialized under `lockScratchRunRows(tx, runId)`; second racer parks (`pg_stat_activity` verified in concurrency test); if hiding wins, an unconfirmed link is refused and leaves the Run private and unlinked. The final DB state satisfies `linked_task_id IS NULL OR visibility = 'project'`. | `visibility-e2e-races.integration.test.ts` (Wave 4) |
| `EDGE-VIS-10` | `attachProductTaskMaterial` on a `private` scratch already vs not yet linked, and lock-contention safety | Uses `FOR NO KEY UPDATE NOWAIT` on `runs` + `FOR UPDATE NOWAIT` on `scratch_runs` (no lock-upgrade deadlock; contention maps to `run_write_busy`), promotes `visibility -> 'project'`, sets `linked_task_id` ONLY if currently NULL, and rejects non-authors `404` BEFORE receipt lookup. | `product-visibility-read-models.integration.test.ts` |
| `EDGE-VIS-11` | Teammate archives a `project` scratch, then author switches it `project -> private`, then later back `private -> project` | Hidden from teammate's rail AND archive while `private`; personal `product_run_archives` row stays untouched and reappears cleanly if re-shared. | `product-visibility-read-models.integration.test.ts` |
| `EDGE-VIS-12` | Orphan/partial `runs` row with `run_kind = 'scratch'` and missing `scratch_runs` row | Fails closed (`404` on point access, omitted from SQL list queries) — never leaks as visible. | `visibility.test.ts` + `visibility-foundation.integration.test.ts` |
| `EDGE-VIS-13` | Private scratch emits HITL permission / crash / completion | Author's `decisions`/`updates`/`AttentionStream` fire normally; teammates' and global admins' counters, `/activity`, and `AttentionStream` emit ZERO ticks/events; project webhooks emit ZERO external deliveries. | `read-models-attention-visibility.integration.test.ts` |
| `EDGE-VIS-14` | Canary private title/prompt string checked against admin Active Slots response, admin stop response, and captured structured logs | Canary string is strictly ABSENT from all admin operational JSON payloads and all `pino` log outputs. | `visibility-e2e-races.integration.test.ts` (Wave 4) |

---

## Engineering Standards (SOLID, KISS, DRY & Project Conventions)

- **Single Responsibility (SRP):**
  - `visibility-contract.ts` owns pure types/Zod schemas only (client-safe).
  - `visibility.ts` owns point-access authorization + reusable SQL predicates only (`server-only`).
  - `visibility-service.ts` owns transactional state transitions (`updateScratchRunVisibility`, `linkScratchRunToTask`) under `lockScratchRunRows`.
  - Route handlers under `app/api/**` remain thin controllers: validate → call `web/lib/*` → format response.
- **DRY (Zero Duplicated Policy or Math):**
  - Every route and query imports `authorizeProjectScratchRun` / `scratchRunVisibleSql` / `runIdVisibleToViewerSql` — zero hand-rolled `visibility = 'project' OR created_by_user_id = ...` snippets scattered across query files.
  - Admin Active Slots reuses `loadRunTimings` (`web/lib/queries/run-timing.ts`, ADR-208) and `run_cost_rollups` directly — never re-implements duration or token aggregation.
  - UI confirmations reuse the project's shared `ConfirmDialog` over `ModalSurface` (`web/components/ui/*`), HeroUI v3 wrappers (`Button`, `StatusChip`, etc.), `@heroicons/react` (`LockClosedIcon`, `UsersIcon`, `LinkIcon`, `StopIcon`), and `forest-*` tokens — zero hand-rolled modals/SVGs.
- **KISS & Strict Conventions:**
  - Strict TypeScript (no `any` unless existing `// FIXME(any):` drizzle peer-dep idiom), `import "server-only"` on all server modules, `MaisterError` discriminated codes only (never string-matched errors), zero `console.log`, zero new ESLint warnings (`jsx-sort-props`, `import/order`, `padding-line-between-statements`, `unused-imports`).
  - Route tests hoist `await import("../route")` into `beforeAll` (per `web/CLAUDE.md` rule).

---

## Parallel `/teamwork` Execution Topology & File Ownership

Designed for conflict-free parallel execution with `/teamwork`. **Shared files (`schema.ts`, `scratch-runs/service.ts`, `messages/*.json`, `web.openapi.yaml`) have a single owner in serial waves/barriers**, while Waves 2 and 3 fan out across strictly disjoint file sets.

```mermaid
flowchart LR
    W0["Wave 0 (Serial SDD Freeze)<br/>Tasks 0.1–0.2: ADR-233, Analytics, OpenAPI, AsyncAPI, ERD, Screens"]
    W1["Wave 1 (Serial Core Foundation — TDD)<br/>Tasks 1.1–1.3: Migration 0440 + db:erd, visibility choke-point & service, launch visibility"]

    L2A["Lane 2A (Parallel — TDD)<br/>Scratch routes, visibility & link-task APIs,<br/>Product workspace read models & task handoff"]
    L2B["Lane 2B (Parallel — TDD)<br/>Shared /api/runs/*, HITL, workbench/stop,<br/>Admin operational stop, /api/v1/ext/* & MCP"]
    L2C["Lane 2C (Parallel — TDD)<br/>Portfolio, rail, /runs, /inbox, decisions/updates,<br/>/activity, AttentionStream, webhooks, Admin Active Slots & Observatory"]

    B30["Barrier 3.0 (Serial i18n Contract)<br/>EN/RU messages + CLIENT_NAMESPACES"]
    L3A["Lane 3A (Parallel — TDD)<br/>ScratchLauncher toggle, Header control,<br/>Link-to-Task dialog, TaskHandoff notice"]
    L3B["Lane 3B (Parallel — TDD)<br/>Product rail My/Team grouping + archive label,<br/>Admin Active Slots UI"]

    W4["Wave 4 (Serial Closeout & Adversarial Gate)<br/>Cross-surface concurrency/canary integration,<br/>legacy test cleanup, docs flip, full gates"]

    W0 --> W1
    W1 --> L2A
    W1 --> L2B
    W1 --> L2C
    L2A --> B30
    L2B --> B30
    L2C --> B30
    B30 --> L3A
    B30 --> L3B
    L3A --> W4
    L3B --> W4
```

### Frozen Shared Interface Contracts (Locked at End of Wave 1 Before Fan-Out)

All Wave 2 & Wave 3 parallel lanes compile directly against these Wave-1 exports:

1. **`web/lib/scratch-runs/visibility-contract.ts`** (client-safe):
   - `export const SCRATCH_VISIBILITIES = ["private", "project"] as const;`
   - `export type ScratchVisibility = (typeof SCRATCH_VISIBILITIES)[number];`
   - `export const scratchVisibilitySchema: z.ZodEnum<["private", "project"]>;`
   - `export const patchScratchVisibilitySchema: z.ZodObject<{ visibility: typeof scratchVisibilitySchema }>;`
   - `export const linkScratchTaskSchema: z.ZodObject<{ taskId: z.ZodString }>;`
2. **`web/lib/scratch-runs/visibility.ts`** (`server-only`):
   - `export function unavailableScratchRun(): MaisterError;`
   - `export function isRunUnavailableError(err: unknown): boolean;`
   - `export function canViewerReadScratchRun(input: { visibility: ScratchVisibility | null; createdByUserId: string | null; viewerUserId: string | null }): boolean;`
   - `export function authorizeProjectScratchRun(db: Db, runId: string, viewerUserId: string | null, action: ProjectAction, opts?: { allowMissingScratchRowForNonScratch?: boolean }): Promise<AuthorizedScratchRun>;`
   - `export function assertScratchRunVisibleForActor(db: Db, runId: string, viewerUserId: string | null): Promise<void>;`
   - `export function scratchRunVisibleSql(viewerUserId: string | null, aliases?: { runs?: string; scratchRuns?: string }): SQL;`
   - `export function runIdVisibleToViewerSql(runIdCol: SQL, viewerUserId: string | null): SQL;`
3. **`web/lib/scratch-runs/visibility-service.ts`** (`server-only`):
   - `export function updateScratchRunVisibility(input: { db?: Db; runId: string; viewerUserId: string; visibility: ScratchVisibility }): Promise<UpdateScratchVisibilityResult>;`
   - `export function linkScratchRunToTask(input: { db?: Db; runId: string; viewerUserId: string; taskId: string }): Promise<LinkScratchTaskResult>;`

### Strict Non-Overlapping File Ownership Matrix (Waves 2 & 3)

| Parallel Lane | Exclusive Write Ownership (Zero Overlap) | Read-Only Dependencies |
| --- | --- | --- |
| **Lane 2A** | `web/app/api/scratch-runs/**`, `web/app/(app)/scratch-runs/[runId]/**`, `web/app/(app)/product/shared/[runId]/page.tsx`, `web/lib/product-workspace/**`, `web/lib/spaces/overview.ts`, owned unit/integration test files | Wave 1 `visibility*.ts`, `schema.ts` |
| **Lane 2B** | `web/lib/runs/{peek-read-model,promote,change-summary,stop}.ts`, `web/lib/execution-host/runtime-object-access.ts`, `web/lib/services/hitl.ts`, `web/lib/workbench-lifecycle/service.ts`, `web/lib/workbench-git/**`, `web/lib/queries/run.ts`, `web/app/api/runs/[runId]/**`, `web/app/(app)/runs/[runId]/layout.tsx`, `web/app/api/admin/execution-host/slots/[runId]/stop/route.ts`, `web/app/api/v1/ext/**`, `web/lib/ext-activity/**`, owned test files | Wave 1 `visibility*.ts`, `schema.ts` |
| **Lane 2C** | `web/lib/queries/{portfolio,project,runs-list,hitl,decisions,updates,activity-feed,observatory,observatory-overview}.ts`, `web/app/api/attention/stream/route.ts`, `web/lib/notifications/**`, `web/lib/webhooks/{knowledge-policy,outbox,fanout}.ts`, `web/lib/execution-host/admin-status.ts`, owned test files | Wave 1 `visibility*.ts`, `web/lib/queries/run-timing.ts` |
| **Barrier 3.0** | `web/messages/en.json`, `web/messages/ru.json`, `web/i18n/client-namespaces.ts` | Wave 0 i18n key manifest |
| **Lane 3A** | `web/components/scratch/{scratch-launcher,scratch-conversation,scratch-visibility-control,scratch-link-task-dialog}.tsx`, `web/components/runs/run-header.tsx`, `web/components/product-workspace/{launch-request,task-handoff}.tsx`, `web/app/(app)/scratch-runs/[runId]/layout.tsx` (header control mount), owned UI tests | Barrier 3.0 i18n keys, Wave 2A routes |
| **Lane 3B** | `web/components/product-workspace/project-rail.tsx`, `web/components/admin/{execution-host-active-slots,execution-host-status}.tsx`, owned UI tests | Barrier 3.0 i18n keys, Wave 2A/2B/2C DTOs & admin stop route |

---

## Architectural Decisions & Contracts

### 1. Data Model & DB Invariants (`scratch_runs`, Migration `0440`)

| Column / Constraint / Index | Definition | Enforcement |
| --- | --- | --- |
| `visibility` | `text("visibility", { enum: ["private", "project"] }).notNull().default("private")` | Per-conversation visibility mode (`VIS-01`). |
| `visibility_changed_at` | `timestamp("visibility_changed_at", { withTimezone: true, mode: "date" })` | Audit timestamp set on manual toggle or task-link/handoff promotion. |
| `visibility_changed_by` | `text("visibility_changed_by").references(() => users.id, { onDelete: "set null" })` | Audit actor user ID. |
| `scratch_runs_visibility_check` | `CHECK (visibility IN ('private', 'project'))` | Closed enum invariant. |
| `scratch_runs_linked_task_visibility_check` | `CHECK (linked_task_id IS NULL OR visibility = 'project')` | Guarantees no task-linked scratch run can ever be `private` (`EDGE-VIS-06`). |
| `scratch_runs_project_visibility_owner_idx` | Partial index on `(project_id, visibility, created_by_user_id) WHERE project_id IS NOT NULL` | Index-backed visibility filtering for project lists/rails/ledgers. |

- **Migration `0440_scratch_run_visibility.sql` execution order (4-leg contract: `schema.ts` + SQL + `_journal.json` + `meta/0440_snapshot.json` + `db:erd`):**
  1. `ALTER TABLE "scratch_runs" ADD COLUMN "visibility" text;`
  2. `UPDATE "scratch_runs" SET "visibility" = 'project' WHERE "visibility" IS NULL;` (backward-compatible backfill — ensures every existing row including linked rows satisfies the CHECK constraint).
  3. `ALTER TABLE "scratch_runs" ALTER COLUMN "visibility" SET DEFAULT 'private', ALTER COLUMN "visibility" SET NOT NULL;`
  4. Add `visibility_changed_at`, `visibility_changed_by`, both CHECK constraints, and partial index.
- **Project-less local-package assistant runs (`project_id IS NULL, local_package_id IS NOT NULL`):** Creator-only per ADR-097; default `'private'` aligns cleanly.

### 2. HTTP Route Identifier Trust-Boundary & Data-Class Authorization Matrix

| Route | Identifiers & Trust Labels | Data Class | Authz Gate & Error Contract |
| --- | --- | --- | --- |
| `POST /api/scratch-runs` | `auth-context`: `viewer.id`; `body-controlled`: `projectId` (verified active membership), `linkedTaskId` (verified in `projectId`), `visibility` (enum) | Scratch launch | `requireProjectAction(projectId, "launchRun")`; `{ visibility: "private", linkedTaskId }` → `409 PRECONDITION { reason: "linked_task_requires_project_visibility" }`; omitted `visibility` defaults to `"project"` if `linkedTaskId` set, else `"private"`. |
| `GET /api/scratch-runs/[runId]` | `url-param`: `runId`; `auth-context`: `viewer.id`; `server-state`: `run.projectId`, `scratch.{visibility,createdByUserId,linkedTaskId}` | Scratch content | `authorizeProjectScratchRun(readScratchRun)` → `404 PRECONDITION { reason: "run_unavailable" }` on private non-author / missing / no project access. |
| `PATCH /api/scratch-runs/[runId]` | `url-param`: `runId`; `auth-context`: `viewer.id`; `server-state`: `run.projectId`, `scratch.*`; `body-controlled`: `name` (1..200) | Scratch metadata | `authorizeProjectScratchRun(renameScratchRun)` → `404 run_unavailable` on private non-author. |
| `PATCH /api/scratch-runs/[runId]/visibility` *(new)* | `url-param`: `runId`; `auth-context`: `viewer.id`; `server-state`: `run.projectId`, `scratch.{createdByUserId,visibility,linkedTaskId}`; `body-controlled`: `visibility` (`private\|project`) | Visibility governance | Author-only + active `operateScratchRun`; `404 run_unavailable` if private non-author; `403 UNAUTHORIZED { reason: "scratch_visibility_author_only" }` if project non-author; `409 CONFLICT { reason: "scratch_linked_to_task" }` if `linked_task_id IS NOT NULL` OR `product_task_materials` exists. |
| `POST /api/scratch-runs/[runId]/link-task` *(new)* | `url-param`: `runId`; `auth-context`: `viewer.id`; `server-state`: `run.projectId`, `scratch.*`; `body-controlled`: `taskId` (UUID verified in `tasks` WHERE `project_id = run.projectId`) | Task linkage + promotion | `authorizeProjectScratchRun(operateScratchRun)`; same `taskId` → idempotent `200 { alreadyLinked: true }`; different existing `linkedTaskId` → `409 CONFLICT { reason: "scratch_already_linked" }`; foreign task → `409 PRECONDITION`; atomically promotes `private -> project` in same tx. |
| `POST /api/scratch-runs/[runId]/{messages,stop,interrupt,discard,recover}` & `GET .../commands` | `url-param`: `runId`; `auth-context`: `viewer.id`; `server-state`: `run.projectId`, `scratch.*` | Scratch content / execution | `authorizeProjectScratchRun(operateScratchRun\|readScratchRun)` → `404 run_unavailable` on private non-author. |
| Shared `/api/runs/[runId]/*` (stream, activity, diff, change-summary, cost-summary, files, artifacts, transcript, runtime-objects, peek, peek/stream, inbox-context, hitl/*, promote, stop, drop, discard, archive, reattach, abandon, git-*, pr/*, review-comments, results) | `url-param`: `runId`; `auth-context`: `viewer.id`; `server-state`: `run.{projectId,runKind}`, `scratch.*` | Run content / diff / files / HITL / lifecycle | `authorizeProjectScratchRun` when `runKind === "scratch"` → `404 run_unavailable` on private non-author (before any content/state read or mutation). |
| `POST /api/projects/[slug]/task-material` | `url-param`: `slug`; `auth-context`: `viewer.id`; `server-state`: `project.id`, `run.*`, `scratch.*`; `body-controlled`: `runId`, `intentKey`, `revisionId`, `discussion`, `destination` | Product task handoff | Locks `runs FOR NO KEY UPDATE NOWAIT` + `scratch_runs FOR UPDATE NOWAIT` when `runKind === "scratch"` (zero lock-upgrade deadlock); enforces scratch visibility BEFORE receipt lookup; promotes `private -> project` and sets `linked_task_id` only if NULL in same tx. |
| `POST /api/admin/execution-host/slots/[runId]/stop` *(new)* | `url-param`: `runId`; `auth-context`: `admin.id` (`globalRole = admin`); `server-state`: `run.{projectId,runKind,status}`, `scratch.visibility` | Anonymized operational control | `requireGlobalRole("admin")`; stoppable allow-list `status ∈ {Pending, Running, NeedsInput, NeedsInputIdle, HumanWorking}`; calls `promoteNextPending`; returns ONLY `{ ok: true, runId, runStatus, supervisorStopped }` (zero content fields). |
| `/api/v1/ext/*` & MCP facade | `url-param`: `runId`; `auth-context`: `token.actor.ownerUserId ?? null`; `server-state`: `run.*`, `scratch.*` | External API / MCP | `authorizeProjectScratchRun` + `scratchRunVisibleSql(ownerUserId ?? null)` → `404` / omitted for project tokens (`ownerUserId = null`) and non-author personal tokens (including admin personal tokens). |

### 3. Lock Ordering & Concurrency Invariants

- **Invariant scope = lock scope:**
  - `updateScratchRunVisibility` and `linkScratchRunToTask` both take `lockScratchRunRows(tx, runId)` (`runs FOR NO KEY UPDATE`, then `scratch_runs FOR UPDATE`) inside one transaction before inspecting `visibility` / `linked_task_id` / `product_task_materials` and writing.
  - `attachProductTaskMaterial` (`web/lib/product-workspace/task-material.ts`) takes `projects FOR NO KEY UPDATE` (if `create`) → `lockProjectWriteGrant` → (for `runKind === "scratch"`) `runs FOR NO KEY UPDATE NOWAIT` → `scratch_runs FOR UPDATE NOWAIT` (consistent lock order, no `SHARE -> NO KEY UPDATE` lock upgrade, preserves `55P03` → `run_write_busy`).
  - `product_run_archives` rows of other users are NEVER deleted when an author switches `project -> private`; visibility filtering hides them immediately and preserves user archive preferences if re-shared.

### 4. Outbound Webhooks & Attention Isolation

- `web/lib/webhooks/knowledge-policy.ts` (`projectWebhookDataSql`): extend to redact private scratch payloads (`visibility = 'private'`), AND suppress project-webhook subscription fanout in `web/lib/webhooks/fanout.ts` (or outbox fanout) so external project webhooks receive ZERO deliveries for private scratches.
- `web/lib/queries/updates.ts`, `web/lib/queries/activity-feed.ts`, and `web/app/api/attention/stream/route.ts`: filter `domain_events.run_id`, `webhook_events.run_id`, and `workspaces.run_id` using `runIdVisibleToViewerSql(..., viewer.id)`.

### 5. Pre-Agreed i18n Key Manifest (Frozen in Wave 0, Landed in Barrier 3.0)

Namespaces (all verified in `web/i18n/client-namespaces.ts` — add `"adminExecutionHost"` to `CLIENT_NAMESPACES` for the new `ExecutionHostActiveSlots` client component):
- `scratch`: `visibility.label`, `visibility.private`, `visibility.project`, `visibility.privateHint`, `visibility.projectHint`, `visibility.linkedLockedHint`, `visibility.readOnlyProject`, `visibility.confirmShareTitle`, `visibility.confirmShareBody`, `visibility.confirmShareAction`, `visibility.confirmHideTitle`, `visibility.confirmHideBody`, `visibility.confirmHideAction`, `visibility.linkedCannotHide`, `linkTask.button`, `linkTask.dialogTitle`, `linkTask.searchPlaceholder`, `linkTask.privatePromoteNotice`, `linkTask.confirmAction`, `linkTask.linkedBadge`.
- `productWorkspace`: `myConversations`, `teamConversations`, `moveToMyArchive`, `restoreFromMyArchive`, `visibilityPrivate`, `visibilityProject`, `handoffPrivatePromoteNotice`.
- `adminExecutionHost`: `activeSlots.title`, `activeSlots.subtitle`, `activeSlots.empty`, `activeSlots.typePrivateScratch`, `activeSlots.typeProjectScratch`, `activeSlots.typeFlow`, `activeSlots.typeAgent`, `activeSlots.fields.{author,project,type,status,elapsed,execution,usage,actions}`, `activeSlots.stopButton`, `activeSlots.stopConfirmTitle`, `activeSlots.stopConfirmBody`, `activeSlots.stopConfirmAction`, `activeSlots.stopSuccess`, `activeSlots.stopFailed`.
- `apiErrors`: `run_unavailable`, `scratch_linked_to_task`, `scratch_visibility_author_only`, `scratch_already_linked`, `linked_task_requires_project_visibility`.

---

## Commit Plan

- **Commit 1** (Wave 0 — Tasks 0.1–0.2): `docs(scratch): specify per-conversation visibility controls and contracts (ADR-233)`
- **Commit 2** (Wave 1 — Tasks 1.1–1.3): `feat(scratch): add visibility schema, migration 0440, central choke-point, and launch default`
- **Commit 3** (Wave 2 — Lanes 2A, 2B, 2C merged): `feat(scratch): enforce visibility across APIs, read models, attention, webhooks, and admin active slots`
- **Commit 4** (Wave 3 — Barrier 3.0 + Lanes 3A, 3B merged): `feat(ui): add scratch visibility controls, task-link promotion, Product rail grouping, Admin Active Slots UI, and EN/RU copy`
- **Commit 5** (Wave 4 — Tasks 4.1–4.3): `test(scratch): finalize cross-surface concurrency/canary integration suites, migrate legacy tests, and mark ADR-233 implemented`
- **Commit 6** (Post-review remediation): `fix(scratch): enforce visibility at read and effect boundaries`
- **Commit 7** (Second review remediation): `fix(scratch): close revocation and rollout gaps`

---

## Tasks (SDD → TDD RED → GREEN → REFACTOR, Parallel `/teamwork` Ready)

### Wave 0: SDD Specification Freeze (Serial — Blocking Prerequisite for All Code)

- [x] **Task 0.1: Author ADR-233 and update system-analytics & DB schema/ERD specs**
  - **Lane:** Wave 0 (Serial) · **Traces to:** `VIS-01`..`VIS-20`, `EDGE-VIS-01`..`EDGE-VIS-14`
  - **Owned files:** `docs/decisions.md`, `docs/decisions/adr-233.md`, `docs/system-analytics/scratch-runs.md`, `docs/system-analytics/product-workspace.md`, `docs/system-analytics/execution-hosts.md`, `docs/database-schema.md`, `docs/db/runs-domain.md`.
  - **Deliverables:**
    - Create `docs/decisions/adr-233.md` and stub/index entry in `docs/decisions.md` locking every decision in §Architectural Decisions (including `launchRun` action name, `linked_task_id` CHECK invariant, lock ordering in `attachProductTaskMaterial`, outbound webhook suppression, unlink out-of-scope, admin operational telemetry + stop).
    - Update `docs/system-analytics/scratch-runs.md` (following `docs/CLAUDE.md` R5/R5a/R6/R7): add `visibility` columns to Domain entities, add the normative allow-list visibility & transition tables, update the Expectations section (replace legacy V1 member-operates-all line; every bullet names its enforcement point; stay ≤12 bullets or split topical section per R5a), add `EDGE-VIS-*` edge cases, and add the new structured log events (`scratch_run.visibility.changed`, `scratch_run.visibility.denied`, `scratch_run.task_linked`, `admin.operational_stop`) to the telemetry table. Tag new sections `(Designed)`.
    - Update `docs/system-analytics/product-workspace.md` (My vs collapsible Team conversations grouping, personal archive semantics, task-handoff atomic promotion & lock ordering) and `docs/system-analytics/execution-hosts.md` (Active Slots anonymized operational telemetry via `loadRunTimings` + admin operational stop).
    - Update BOTH `docs/database-schema.md` (narrative table/columns/CHECK/index) AND `docs/db/runs-domain.md` (Mermaid `erDiagram`).
  - **Logging:** Document structured log events + zero-content-logging invariant in `docs/system-analytics/scratch-runs.md`.

- [x] **Task 0.2: Update OpenAPI, AsyncAPI, and Screen reference contracts & run Wave 0 docs gate** (depends on 0.1)
  - **Lane:** Wave 0 (Serial) · **Traces to:** `VIS-05`, `VIS-08`, `VIS-10`, `VIS-11`, `VIS-13`..`VIS-18`
  - **Owned files:** `docs/api/web.openapi.yaml`, `docs/api/async/web-runs.asyncapi.yaml`, `docs/api/async/attention-stream.asyncapi.yaml`, `docs/screens/runs/scratch-run.md`, `docs/screens/chrome/left-rail.md`, `docs/screens/admin/execution-host.md`, `docs/screens/observatory.md`.
  - **Deliverables:**
    - Update `docs/api/web.openapi.yaml` (OpenAPI 3.0.3): `POST /api/scratch-runs` `visibility` field + `409 linked_task_requires_project_visibility`; `GET /api/scratch-runs/{runId}` visibility & owner fields + `404 run_unavailable`; new `PATCH /api/scratch-runs/{runId}/visibility`; new `POST /api/scratch-runs/{runId}/link-task`; new `POST /api/admin/execution-host/slots/{runId}/stop`; `404 run_unavailable` on shared run & ext-API routes.
    - Update `docs/api/async/web-runs.asyncapi.yaml` and `docs/api/async/attention-stream.asyncapi.yaml` documenting private-scratch filtering.
    - Update `docs/screens/runs/scratch-run.md`, `docs/screens/chrome/left-rail.md`, `docs/screens/admin/execution-host.md`, and `docs/screens/observatory.md` (linking to `system-analytics/*` per R7).
  - **Logging:** N/A (spec task).
  - **Wave 0 Exit Gate:** Run `pnpm validate:docs:all`, `pnpm validate:contracts`, and OpenAPI/AsyncAPI validation (`npx @redocly/cli lint docs/api/web.openapi.yaml`) — zero errors before entering Wave 1.
<!-- Commit checkpoint 1: Wave 0 (tasks 0.1–0.2) -->

---

### Wave 1: Core Schema, Migration `0440`, Central Visibility Choke-Point & Launch Default (Serial Foundation — Strict TDD)

- [x] **Task 1.1: TDD — Schema columns, CHECK constraints, partial index, migration `0440`, and `db:erd`** (depends on 0.2)
  - **Lane:** Wave 1 (Serial) · **Traces to:** `VIS-01`, `VIS-02`, `EDGE-VIS-06`
  - **Owned files:** `web/lib/db/schema.ts`, `web/lib/db/migrations/0440_scratch_run_visibility.sql`, `web/lib/db/migrations/meta/_journal.json`, `web/lib/db/migrations/meta/0440_snapshot.json`, `docs/db/erd.dbml`, `web/lib/db/__tests__/migration-0440-scratch-visibility.integration.test.ts`.
  - **TDD Cycle:**
    - **RED:** Write `web/lib/db/__tests__/migration-0440-scratch-visibility.integration.test.ts` (vitest `integration` project, `pg-container.ts`) applying migrations up to `0439`, inserting a pre-existing `scratch_runs` row (and one with `linked_task_id`), running `0440`, and asserting: pre-existing rows backfill to `'project'`; newly inserted row without `visibility` defaults to `'private'`; invalid visibility fails `scratch_runs_visibility_check`; `(linked_task_id IS NOT NULL, visibility = 'private')` fails `scratch_runs_linked_task_visibility_check`; partial index exists. Run to confirm RED.
    - **GREEN:** Update `web/lib/db/schema.ts`, generate/author `0440_scratch_run_visibility.sql` + `_journal.json` + `0440_snapshot.json`, run `pnpm --filter maister-web db:erd` to regenerate `docs/db/erd.dbml`. Run integration test to confirm GREEN.
    - **REFACTOR:** Confirm `drizzle-kit generate` reports "No schema changes" and `pnpm --filter maister-web db:erd --check` passes.
  - **Logging:** Migration test logs SQLSTATE assertions only; no runtime logger in schema file.

- [x] **Task 1.2: TDD — Client-safe visibility contract, central server-only choke-point, and transactional visibility/link-task services** (depends on 1.1)
  - **Lane:** Wave 1 (Serial) · **Traces to:** `VIS-03`, `VIS-04`, `VIS-05`, `VIS-06`, `VIS-13`, `VIS-14`, `VIS-15`, `EDGE-VIS-03`, `EDGE-VIS-06`, `EDGE-VIS-07`, `EDGE-VIS-08`, `EDGE-VIS-12`
  - **Owned files:** `web/lib/scratch-runs/visibility-contract.ts`, `web/lib/scratch-runs/visibility.ts`, `web/lib/scratch-runs/visibility-service.ts`, `web/lib/scratch-runs/__tests__/visibility.test.ts`, `web/lib/scratch-runs/__tests__/visibility-foundation.integration.test.ts`.
  - **TDD Cycle:**
    - **RED:**
      - Write `web/lib/scratch-runs/__tests__/visibility.test.ts` (vitest `unit` project): pure matrix covering `canViewerReadScratchRun`, Zod schemas, `isRunUnavailableError`, demoted-viewer author read-yes/mutate-no (`EDGE-VIS-03`), null token (`VIS-06`), missing `scratch_runs` row fail-closed (`EDGE-VIS-12`).
      - Write `web/lib/scratch-runs/__tests__/visibility-foundation.integration.test.ts` (vitest `integration` project): DB-backed tests for `authorizeProjectScratchRun`, `scratchRunVisibleSql`, `runIdVisibleToViewerSql`, `updateScratchRunVisibility` (author share/hide, non-author 404/403, linked-task & `product_task_materials` 409 refusal, idempotent no-op), and `linkScratchRunToTask` (atomic `private -> project` promotion, idempotent same-task, `409 scratch_already_linked` different-task, foreign-project refusal). Run to confirm RED.
    - **GREEN:** Implement `visibility-contract.ts` (pure/zod-only), `visibility.ts` (`import "server-only"`, single choke-point + SQL predicates), and `visibility-service.ts` (`lockScratchRunRows` single-tx transitions). Run tests to confirm GREEN.
    - **REFACTOR:** Ensure zero duplicate predicates or redundant DB round-trips; freeze exported signatures for Wave 2 fan-out.
  - **Logging (verbose):** `pino({ name: "scratch-visibility", level: process.env.LOG_LEVEL ?? "info" })`:
    - `DEBUG` on guard entry/pass and lock acquisition (`{ runId, projectId, viewerUserId, visibility, action }`).
    - `INFO` on `scratch_run.visibility.changed` (`{ runId, projectId, actorUserId, fromVisibility, toVisibility, trigger }`) and `scratch_run.task_linked` (`{ runId, projectId, actorUserId, taskId, promotedVisibility }`).
    - `WARN` on `scratch_run.visibility.denied` and transition refusals (`{ runId, projectId, viewerUserId, reason, action }`) — NEVER log prompt, title, or content.

- [x] **Task 1.3: TDD — Launch default `'private'`, `linkedTaskId` launch enforcement, `launchDigest` replay parity, `sendScratchUserMessage` guard & shared test seed alignment** (depends on 1.2)
  - **Lane:** Wave 1 (Serial) · **Traces to:** `VIS-02`, `VIS-04`, `EDGE-VIS-04`, `EDGE-VIS-05`
  - **Owned files:** `web/lib/scratch-runs/types.ts`, `web/lib/scratch-runs/dialog.ts`, `web/lib/scratch-runs/service.ts`, `web/test-support/execution-host-seed.ts`, plus additions to `web/lib/scratch-runs/__tests__/visibility-foundation.integration.test.ts`.
  - **TDD Cycle:**
    - **RED:** Add integration cases to `visibility-foundation.integration.test.ts`: default `'private'` launch; explicit `'project'` launch; omitted visibility with `linkedTaskId` defaults to `'project'`; explicit `{ visibility: "private", linkedTaskId }` throws `PRECONDITION { reason: "linked_task_requires_project_visibility" }` before any worktree/DB side effect (`EDGE-VIS-04`); `launchKey` replay returns persisted `visibility` on identical payload and throws `409 CONFLICT` on mismatched `visibility` (`EDGE-VIS-05`); `sendScratchUserMessage` denies non-author on `private` scratch with `run_unavailable`. Run to confirm RED.
    - **GREEN:** Update `types.ts`, `dialog.ts`, and `service.ts` (`launchScratchRunStaged`, `replay()`, `launchResponse`, `sendScratchUserMessage` calling `authorizeProjectScratchRun`). Update `web/test-support/execution-host-seed.ts` (`seedRun`) so scratch-kind fixtures can opt into explicit `visibility` / `createdByUserId` cleanly without hiding unrelated non-scratch tests. Run to confirm GREEN.
    - **REFACTOR:** Keep `service.ts` changes strictly surgical so no Wave 2 lane needs to touch `service.ts`.
  - **Logging (verbose):** Log resolved `visibility` (never prompt) in `scratch_run.launch.requested` (`INFO`), refusal reason in `scratch_run.launch.rejected` (`WARN`), and replay hit at `DEBUG`.
  - **Wave 1 Exit Gate:** `pnpm --filter maister-web typecheck`, `pnpm --filter maister-web test:unit web/lib/scratch-runs/__tests__/visibility.test.ts`, and Wave 1 integration suites GREEN.
<!-- Commit checkpoint 2: Wave 1 (tasks 1.1–1.3) -->

---

### Wave 2: Backend Enforcement, Read Models & Admin Telemetry (3 Parallel `/teamwork` Lanes — Strict TDD)

> **Parallelism contract:** Lanes **2A**, **2B**, and **2C** run concurrently on strictly disjoint file sets (see File Ownership Matrix). All three depend ONLY on Wave 1's frozen interfaces.

- [x] **Task 2A: [Parallel Lane 2A] TDD — `/api/scratch-runs/**`, visibility & link-task routes, scratch RSC pages, and Product workspace read models & task handoff** (depends on 1.3)
  - **Lane:** Wave 2 — Lane 2A (Parallel with 2B, 2C) · **Traces to:** `VIS-03`, `VIS-04`, `VIS-05`, `VIS-07`, `VIS-13`, `VIS-14`, `VIS-15`, `VIS-18`, `EDGE-VIS-01`, `EDGE-VIS-02`, `EDGE-VIS-06`, `EDGE-VIS-07`, `EDGE-VIS-08`, `EDGE-VIS-10`, `EDGE-VIS-11`
  - **Owned files:**
    - Routes: `web/app/api/scratch-runs/route.ts`, `web/app/api/scratch-runs/[runId]/route.ts`, `web/app/api/scratch-runs/[runId]/{messages,commands,stop,interrupt,discard,recover}/route.ts`, `web/app/api/scratch-runs/[runId]/visibility/route.ts` *(new)*, `web/app/api/scratch-runs/[runId]/link-task/route.ts` *(new)*.
    - Pages: `web/app/(app)/scratch-runs/[runId]/{layout,page}.tsx`, `web/app/(app)/product/shared/[runId]/page.tsx`.
    - Product lib: `web/lib/product-workspace/{conversations,work-overview,task-material,artifact-read,artifact-target,artifact-feedback,scratch-source}.ts`, `web/lib/spaces/overview.ts`.
    - Tests (new + migrated for owned routes/lib): `web/app/api/scratch-runs/__tests__/scratch-visibility-routes.integration.test.ts` *(new)*, `web/lib/product-workspace/__tests__/product-visibility-read-models.integration.test.ts` *(new)*, plus migrating `web/app/api/scratch-runs/[runId]/__tests__/route.{test,integration.test}.ts`, `web/app/api/scratch-runs/[runId]/{commands,messages,stop,interrupt,discard,recover}/__tests__/route.test.ts`, and `web/lib/product-workspace/__tests__/product-workspace-queries.integration.test.ts`.
  - **TDD Cycle:**
    - **RED:** Write `scratch-visibility-routes.integration.test.ts` (hoisting route imports in `beforeAll`) covering: author read/rename/message/commands/stop/interrupt/discard/recover on `private` (positive); teammate AND global admin `404 run_unavailable` across all `/api/scratch-runs/[runId]/*` routes (`EDGE-VIS-01`); removed author `404` (`EDGE-VIS-02`); `PATCH /visibility` author share/hide, non-author `404`/`403`, linked-task `409`; `POST /link-task` atomic promotion, idempotent same-task, `409 scratch_already_linked`, cross-project task `409`. Write `product-visibility-read-models.integration.test.ts` covering: `getProjectConversations`, `loadProjectConversationSummaries`, `getArchivedProjectConversations`, `getProductWorkOverview`, `Spaces` overview filtering + `isOwn`/`authorName`/`authorInitials` DTO fields; personal archive isolation + hide/re-share preservation (`EDGE-VIS-11`); `attachProductTaskMaterial` `FOR NO KEY UPDATE NOWAIT` atomic promotion without overwriting existing `linked_task_id` and non-author `404` before receipt lookup (`EDGE-VIS-10`); `artifact-read`/`artifact-target`/`artifact-feedback`/`scratch-source` non-author refusal on private scratches. Run to confirm RED.
    - **GREEN:** Wire `authorizeProjectScratchRun` + `404 run_unavailable` error mapping into all owned scratch routes & RSC layouts; implement `PATCH /visibility` and `POST /link-task`; wire `scratchRunVisibleSql` & author metadata into `conversations.ts` and `work-overview.ts`; update `task-material.ts` with lock-upgrade-safe `FOR NO KEY UPDATE NOWAIT` + atomic promotion; update owned migrated test fixtures. Run to confirm GREEN.
    - **REFACTOR:** Extract shared `scratchRouteErrorResponse(err)` helper (DRY — eliminates duplicated 404/403/409 mapping across 9 scratch route files!).
  - **Logging (verbose):** `DEBUG` on route entry (`{ route, runId, userId }`), `INFO` on visibility/link/handoff promotion, `WARN` on `404`/`403`/`409` refusals (never prompt/title).

- [x] **Task 2B: [Parallel Lane 2B] TDD — Shared `/api/runs/[runId]/**`, HITL, workbench/stop, Admin Operational Stop route, and `/api/v1/ext/**` + MCP** (depends on 1.3)
  - **Lane:** Wave 2 — Lane 2B (Parallel with 2A, 2C) · **Traces to:** `VIS-04`, `VIS-05`, `VIS-06`, `VIS-11`, `EDGE-VIS-01`
  - **Owned files:**
    - Core run seams: `web/lib/runs/{peek-read-model,promote,change-summary,stop}.ts`, `web/lib/execution-host/runtime-object-access.ts`, `web/lib/services/hitl.ts`, `web/lib/workbench-lifecycle/service.ts`, `web/lib/workbench-git/{service,read-model,pull-request}.ts`, `web/lib/queries/run.ts`.
    - Shared run routes & page: `web/app/api/runs/[runId]/**/route.ts` (`stream`, `activity`, `diff`, `change-summary`, `cost-summary`, `files`, `artifacts`, `transcript`, `inbox-context`, `git-log`, `git-state`, `pr`, `pr/finalize`, `export-branch`, `handoff-branch`, `handoff-metadata`, `snapshot-commit`, `discard-changes`, `abandon`, `review-comments`, `hitl/[hitlRequestId]/{respond,chat,dirty-resolution,review-feedback-preview}`, `results`, `stop`, `drop`, `discard`, `archive`, `stop-archive`, `stop-drop`, `reattach`, `promote`), `web/app/(app)/runs/[runId]/layout.tsx`.
    - Admin operational stop route: `web/app/api/admin/execution-host/slots/[runId]/stop/route.ts` *(new)*.
    - Ext-API & MCP: `web/app/api/v1/ext/**`, `web/lib/ext-activity/{service,needs-you,promotable}.ts`.
    - Tests (new + migrated for owned files): `web/app/api/runs/__tests__/runs-and-ext-visibility.integration.test.ts` *(new)*, plus migrating `web/app/api/runs/[runId]/{diff,change-summary,cost-summary,promote}/__tests__/route.test.ts`, `web/app/api/runs/[runId]/pr/__tests__/route.integration.test.ts`, `web/lib/services/__tests__/hitl.test.ts`, `web/lib/ext-activity/__tests__/run-activity-prompt-exposure.integration.test.ts`.
  - **TDD Cycle:**
    - **RED:** Write `runs-and-ext-visibility.integration.test.ts` (hoisting imports in `beforeAll`) asserting:
      - Author can access `/api/runs/[id]/{stream,diff,files,transcript,change-summary,cost-summary,peek,hitl/.../respond}` (positive); teammate AND global admin get `404 run_unavailable` across every one of those routes (negative, `EDGE-VIS-01`).
      - `/api/v1/ext/runs`, `/ext/runs/[id]`, `/ext/runs/[id]/activity`, `/ext/runs/[id]/hitl`, `/ext/runs/[id]/operator-message`, `/ext/runs/[id]/{stop,discard,recover}`, `/ext/hitl`, `/ext/decisions`, `/ext/activity`, `/ext/activity/feed`: author's personal token sees own private scratch; non-author personal token, global-admin personal token, AND project token (`ownerUserId = null`) get `404` / omitted (`VIS-06`).
      - `POST /api/admin/execution-host/slots/[runId]/stop`: non-admin gets `403`; global admin stops active private scratch (releasing concurrency slot via `promoteNextPending`) and response keys are STRICTLY `["ok", "runId", "runStatus", "supervisorStopped"]` with zero content fields, while `GET /api/runs/[id]/diff` still returns `404` (`VIS-11`).
      - Run to confirm RED.
    - **GREEN:** Wire `assertScratchRunVisibleForActor` / `authorizeProjectScratchRun` into `authorizePeekRun`, `runtime-object-access.ts`, `respondToHitl`, `workbench-lifecycle/service.ts`, `workbench-git/*`, `promote.ts`, `change-summary.ts`, all `/api/runs/[runId]/*` routes, `/runs/[runId]/layout.tsx`, and all `/api/v1/ext/*` + `ext-activity/*`. Implement `stopOperationalSlotAsAdmin` in `web/lib/runs/stop.ts` (with internal-only `{ allowAdminPrivateScratchOperationalStop: true }` passed strictly from `stopOperationalSlotAsAdmin` after `requireGlobalRole("admin")` and active-status allow-list check) and thin route `POST /api/admin/execution-host/slots/[runId]/stop`. Migrate owned unit/integration fixtures. Run to confirm GREEN.
    - **REFACTOR:** Centralize `runUnavailableTo404` response handling in `workbench-lifecycle/route-utils.ts` and shared ext-API helper (DRY).
  - **Logging (verbose):** `DEBUG` on shared-seam scratch guard + token actor resolution; `WARN` on `404` denial (`{ route, runId, viewerUserId, tokenKind }`); `INFO` audit entry `admin.operational_stop` (`{ adminUserId, runId, projectId, runKind, visibility, nextStatus, supervisorStopped }`).

- [x] **Task 2C: [Parallel Lane 2C] TDD — Engineering/Attention Read Models, Outbound Webhooks, Admin Active Slots Telemetry & Observatory Scoping** (depends on 1.3)
  - **Lane:** Wave 2 — Lane 2C (Parallel with 2A, 2B) · **Traces to:** `VIS-08`, `VIS-09`, `VIS-10`, `VIS-12`, `EDGE-VIS-13`
  - **Owned files:**
    - Queries: `web/lib/queries/{portfolio,project,runs-list,hitl,decisions,updates,activity-feed,observatory,observatory-overview}.ts`.
    - Attention & notifications: `web/app/api/attention/stream/route.ts`, `web/lib/notifications/{attention-consumer,attention-publication,digest-trigger}.ts`.
    - Webhooks: `web/lib/webhooks/{knowledge-policy,outbox,fanout}.ts` (verify exact fanout module name).
    - Admin telemetry: `web/lib/execution-host/admin-status.ts`.
    - Tests (new + migrated for owned files): `web/lib/queries/__tests__/read-models-attention-visibility.integration.test.ts` *(new)*, `web/lib/execution-host/__tests__/admin-telemetry-and-stop.integration.test.ts` *(new)*, plus migrating `web/lib/queries/__tests__/runs-list.integration.test.ts` and `web/lib/queries/__tests__/portfolio.integration.test.ts`.
  - **TDD Cycle:**
    - **RED:**
      - Write `read-models-attention-visibility.integration.test.ts` asserting: private scratch (with open HITL, `domain_events`, `webhook_events`) is visible to author and completely omitted for teammates AND global admins in `getPortfolio`, `getRailWorkspaceGroups`, `getProjectPageData`, `listRunsPage`, `getHitlInbox`, `computeDecisionsQueue`, `getUpdatesCount`, `getCrossProjectActivityFeed`, `scanChangedProjects` (`AttentionStream`), and per-user `attention-publication` / `digest-trigger`; project webhook subscription receives ZERO deliveries and redacted payload for private scratch (`VIS-08`, `VIS-09`, `EDGE-VIS-13`).
      - Write `admin-telemetry-and-stop.integration.test.ts` asserting: `getAdminExecutionHostStatus` `activeSlots` returns anonymized metadata (`author`, `project`, `type: "private_scratch"`, `status`, `elapsedMs`, `executionMs`, `usage`, `title: null`, `href: null`, `canOpen: false`, `canOperationalStop: true`) for another user's active private scratch (zero prompt/name/branch/errorMessage fields); Observatory overview & cost rollups include private scratches in global admin aggregate totals and exclude other users' private scratches for non-admin members (`VIS-10`, `VIS-12`).
      - Run to confirm RED.
    - **GREEN:** Apply `scratchRunVisibleSql(viewerId)` and `runIdVisibleToViewerSql(..., viewerId)` across all owned read models, `AttentionStream` (`domain_events.run_id`, `webhook_events.run_id`, `workspaces.run_id`), and notifications; suppress external project-webhook fanout + extend `projectWebhookDataSql` for `visibility = 'private'`; implement `activeSlots` in `admin-status.ts` reusing `loadRunTimings` (`web/lib/queries/run-timing.ts`) and `run_cost_rollups` without selecting content columns; apply role-aware Observatory filtering (`admin` keeps aggregates, non-admin filters by `scratchRunVisibleSql(userId)`). Migrate owned fixtures (`runs-list.integration.test.ts`, `portfolio.integration.test.ts`). Run to confirm GREEN.
    - **REFACTOR:** Confirm zero raw duplicated SQL predicates — every query calls `scratchRunVisibleSql` or `runIdVisibleToViewerSql`.
  - **Logging (verbose):** `DEBUG` on filtered read-model/attention counts (`{ surface, viewerId, returnedCount }`), `DEBUG` on `activeSlots` (`{ adminUserId, totalActiveSlots, anonymizedPrivateCount }`), `DEBUG` on private-scratch project webhook suppression (`{ eventId, runId }`).
  - **Wave 2 Merge Gate:** After Lanes 2A, 2B, 2C complete: run `pnpm --filter maister-web typecheck`, `pnpm --filter maister-web lint`, and all Wave 2 unit + integration suites — 100% GREEN before Wave 3.
<!-- Commit checkpoint 3: Wave 2 (Lanes 2A, 2B, 2C merged) -->

---

### Wave 3: i18n Barrier + Frontend UI Controls (2 Parallel `/teamwork` Lanes — Strict TDD)

- [x] **Task 3.0: [Serial Barrier] Land EN + RU i18n catalogs and update `CLIENT_NAMESPACES`** (depends on 2A, 2B, 2C)
  - **Lane:** Wave 3 — Barrier 3.0 (Serial, single owner of JSON catalogs so Lanes 3A & 3B run conflict-free) · **Traces to:** `VIS-19`
  - **Owned files:** `web/messages/en.json`, `web/messages/ru.json`, `web/i18n/client-namespaces.ts`.
  - **Deliverables:**
    - Add every key from the §Pre-Agreed i18n Key Manifest to BOTH `web/messages/en.json` and `web/messages/ru.json` (idiomatic English and Russian copy, zero raw error codes).
    - Add `"adminExecutionHost"` to `CLIENT_NAMESPACES` in `web/i18n/client-namespaces.ts` (note: verified once Lane 3B mounts `useTranslations("adminExecutionHost")`).
  - **Logging:** N/A (i18n catalogs).

- [x] **Task 3A: [Parallel Lane 3A] TDD — Launcher visibility toggle, Header visibility control, Post-launch Link-to-Task dialog, and Product `TaskHandoff` notice** (depends on 3.0)
  - **Lane:** Wave 3 — Lane 3A (Parallel with 3B) · **Traces to:** `VIS-13`, `VIS-14`, `VIS-15`, `VIS-16`
  - **Owned files:** `web/components/scratch/scratch-launcher.tsx`, `web/components/product-workspace/launch-request.tsx`, `web/components/scratch/scratch-visibility-control.tsx` *(new)*, `web/components/scratch/scratch-link-task-dialog.tsx` *(new)*, `web/components/runs/run-header.tsx`, `web/components/scratch/scratch-conversation.tsx`, `web/components/product-workspace/task-handoff.tsx`, `web/app/(app)/scratch-runs/[runId]/layout.tsx`, `web/components/scratch/__tests__/scratch-visibility-controls.dom.test.ts` *(new)*.
  - **TDD Cycle:**
    - **RED:** Write `web/components/scratch/__tests__/scratch-visibility-controls.dom.test.ts` (vitest `unit` project) covering:
      - `ScratchLauncher` defaults to `private`, toggles `private <-> project`, includes `visibility` in launch payload, and locks to `project` with inline hint when `linkedTaskId` is set.
      - `ScratchVisibilityControl`: author sees clickable button + `ConfirmDialog` (share warning for `private -> project`; hide warning for `project -> private`; disabled with reason when `linkedTaskId` is set); teammate sees read-only `Project team` badge.
      - `ScratchLinkTaskDialog`: shows automatic promotion warning banner when `visibility === "private"`, submits `POST /api/scratch-runs/[runId]/link-task`.
      - `TaskHandoff`: renders promotion notice when `scratchVisibility === "private"`.
      - Run to confirm RED.
    - **GREEN:** Implement all components using HeroUI v3 wrappers, `@heroicons/react` (`LockClosedIcon`, `UsersIcon`, `LinkIcon`), and shared `ConfirmDialog` over `ModalSurface`; mount in `ScratchRunDetailLayout` / `RunHeader` so both Engineering and Product views of `/scratch-runs/[runId]` render the exact same controls. Run to confirm GREEN.
    - **REFACTOR:** Ensure zero `console.log`, clean `react/jsx-sort-props`, and client-safe imports only (`visibility-contract.ts`, never `visibility.ts`).
  - **Logging:** Client components surface localized error messages via shared feedback/alerts; zero browser console logging.

- [x] **Task 3B: [Parallel Lane 3B] TDD — Product rail My/Team grouping + personal archive clarity, and Admin Execution Host Active Slots UI** (depends on 3.0)
  - **Lane:** Wave 3 — Lane 3B (Parallel with 3A) · **Traces to:** `VIS-10`, `VIS-11`, `VIS-17`, `VIS-18`
  - **Owned files:** `web/components/product-workspace/project-rail.tsx`, `web/components/admin/execution-host-active-slots.tsx` *(new)*, `web/components/admin/execution-host-status.tsx`, `web/components/product-workspace/__tests__/project-rail-visibility.dom.test.ts` *(new)*, `web/components/admin/__tests__/execution-host-active-slots.dom.test.ts` *(new)*.
  - **TDD Cycle:**
    - **RED:**
      - Write `project-rail-visibility.dom.test.ts` (vitest `unit` project): splits conversations into **My conversations** (top, lock icon for `private`, team icon for `project`) and **Team conversations** (below, collapsed by default, auto-expanded when active `pathname` matches a teammate conversation, renders author name/initials); personal archive button carries `"Move to my archive"` tooltip & `aria-label` on both own and team items.
      - Write `execution-host-active-slots.dom.test.ts` (vitest `unit` project): renders anonymized `Private scratch` badge with author/project/status/elapsed/execution/usage and NO title or href link; renders operational Stop button + `ConfirmDialog` calling `POST /api/admin/execution-host/slots/[runId]/stop`.
      - Run to confirm RED.
    - **GREEN:** Implement rail grouping + archive tooltip/aria-label in `project-rail.tsx`; create `execution-host-active-slots.tsx` and wire into `execution-host-status.tsx` (using HeroUI v3 wrappers, `@heroicons/react`, `ConfirmDialog`). Run to confirm GREEN.
    - **REFACTOR:** Extract small pure grouping helper (`partitionProjectConversations`) for clarity (KISS/SRP).
  - **Logging:** Localized client alerts only; server operational stop logs audit entry.
  - **Wave 3 Merge Gate:** Run `pnpm --filter maister-web test:unit lib/__tests__/i18n-client-namespaces.test.ts`, `pnpm --filter maister-web typecheck`, `pnpm --filter maister-web lint`, and Wave 3 unit tests — 100% GREEN.
<!-- Commit checkpoint 4: Wave 3 (Barrier 3.0 + Lanes 3A, 3B merged) -->

---

### Wave 4: Cross-Surface Concurrency/Canary Integration, Legacy Suite Closeout & Adversarial Verification (Serial)

- [x] **Task 4.1: TDD — Cross-surface concurrency racer, log-canary privacy check, system-sweep invariance & E2E seed alignment** (depends on 3A, 3B)
  - **Lane:** Wave 4 (Serial) · **Traces to:** `VIS-14`, `VIS-20`, `EDGE-VIS-09`, `EDGE-VIS-14`
  - **Owned files:** `web/lib/scratch-runs/__tests__/visibility-e2e-races.integration.test.ts` *(new)*, `web/e2e/_seed/seed-e2e.ts` (explicit `visibility: "project"` on multi-user seeded shared scratches where needed).
  - **TDD Cycle:**
    - **RED → GREEN:** Write `visibility-e2e-races.integration.test.ts` (vitest `integration` project, `pg-container.ts`) covering strictly cross-cutting invariants not already tested in Wave 2:
      1. **Two-racer DB lock concurrency test (`EDGE-VIS-09`):** Concurrent `linkScratchRunToTask` vs `updateScratchRunVisibility({ visibility: "private" })` on the same run using two real Postgres connections — winner holds `lockScratchRunRows` uncommitted, loser verified parked via `pg_stat_activity`, final state ALWAYS satisfies `linked_task_id IS NULL OR visibility = 'project'`.
      2. **Canary privacy audit (`EDGE-VIS-14`):** Seed private scratch with unique canary prompt/title (`CANARY_SECRET_9917`), capture structured `pino` logs + admin `activeSlots` JSON + `POST /api/admin/execution-host/slots/[runId]/stop` JSON + non-author 404 bodies — assert `CANARY_SECRET_9917` appears ZERO times across every output.
      3. **System-sweep invariance (`VIS-20`):** Confirm private scratch counts against `MAISTER_MAX_CONCURRENT_RUNS` and is picked up by reconcile/GC/keepalive queries identically to `project` scratches.
      4. Confirm runner discovery (`vitest --project unit --list` & `vitest --project integration --list`) includes every test file added across Waves 1–4.
  - **Logging (verbose):** Directly tests structured log output for required context fields and zero private-content leakage.

- [x] **Task 4.2: Flip Phase-0 `(Designed)` tags to `(Implemented)` and verify full docs & contract gates** (depends on 4.1)
  - **Lane:** Wave 4 (Serial) · **Traces to:** SDD docs parity
  - **Owned files:** `docs/decisions/adr-233.md`, `docs/decisions.md`, `docs/system-analytics/{scratch-runs,product-workspace,execution-hosts}.md`.
  - **Deliverables:**
    - Update implementation-status tags from `(Designed)` to `(Implemented)` where shipped, ensuring zero prose/table/code drift.
    - Run `pnpm validate:docs:all`, `pnpm validate:contracts`, `pnpm --filter maister-web db:erd --check`, and `npx @redocly/cli lint docs/api/web.openapi.yaml` — zero errors.
  - **Logging:** N/A (docs closeout).

- [x] **Task 4.3: Full Validation Gates & Adversarial Self-Review Closeout** (depends on 4.2)
  - **Lane:** Wave 4 (Serial) · **Traces to:** All `VIS-01`..`VIS-20`, `EDGE-VIS-01`..`EDGE-VIS-14`
  - **Validation commands (every gate MUST be green; zero new lint warnings):**
    1. `pnpm --filter maister-web typecheck`
    2. `pnpm --filter maister-web lint`
    3. `pnpm --filter maister-web test:unit`
    4. `pnpm --filter maister-web test:integration` (all new & migrated scratch, product-workspace, runs, ext-activity, portfolio, runs-list, attention, observatory, execution-host, and migration suites — zero failures and zero unexpected skips. Configured lane exclusions must be accounted for separately from the selected tests.)
    5. `drizzle-kit generate` → "No schema changes"
    6. `pnpm validate:docs:all` and `pnpm validate:contracts`
  - **Adversarial review checklist (explicitly audit before declaring done):**
    - Grep every route under `web/app/api/runs/[runId]/**`, `web/app/api/scratch-runs/**`, and `web/app/api/v1/ext/**` to verify ZERO routes bypass `authorizeProjectScratchRun` or leak `403` vs `404` on private scratches.
    - Verify global admin gets `404` on EVERY content route and sees ONLY anonymized operational metadata on `/admin/execution-host` + aggregate rollups on `/observatory`.
    - Verify zero `server-only` imports leaked into any `"use client"` component (`pnpm --filter maister-web build` or client-bundle smoke check).
    - Verify pre-merge renumber checklist for `ADR-233` and migration `0440` if `master` has moved.
      Rebased onto local `master` at `3ebb171c7` and allocated ADR-233 and migration 0440 after checking the master index and journal.
  - **Logging:** Confirm production log levels respect `process.env.LOG_LEVEL` and zero sensitive content or `console.log` statements exist in the diff.
  - **Pre-rebase qualification:** Node 24.22.3 qualified the Wave 4 implementation at `6098608c8`. Full integration passed 6,979 tests with 11 configured skips. All 296 tests in the 27 new or migrated integration suites passed, including both PostgreSQL lock orders, the operational privacy canary, and the worker and capacity checks. Full unit passed 9,903 tests. The final test-only fixture cleanup passed its focused UI rerun, typecheck, and lint. Production build, docs, contracts, ERD, and Drizzle schema checks passed. Redocly reported zero errors.
<!-- Commit checkpoint 5: Wave 4 (tasks 4.1–4.3) -->

### Post-review remediation

- [x] Enforce current visibility at managed Git discovery and base admission, Structured Ask lookup, Scratch message acceptance, and streamed downloads. Preserve private archives locally and withhold managed refs without an authorized receipt.
- [x] Retain launch replay across migration 0440. Suppress external webhook fanout for events emitted while private and recheck later transitions before outbound delivery.
- [x] Require same-origin session mutations and admit Company cancellation through its existing owner. Show scope-appropriate slot controls and identify a stop by its opaque Run ID.
- [x] Invalidate open Product conversation lists and personal archives via the shared attention stream. Keep the browser and external refusal contracts and the token-only Active Slots usage contract consistent.
- [x] Consolidate overlapping external refusal coverage and verify the affected integration boundaries. The 12-suite run passed 114 tests. The Git launch matrix passed 71 tests. The real-supervisor Scratch suites passed 25 tests, and both Chromium acceptance scenarios passed against the production build with a fixture-only loopback bind.

The full Web unit run passed 10,016 tests and failed one metadata convention test. The same predicate flags the same two unchanged Work subpages on local `master` at `3ebb171c7`. This result is independent of the prior full integration qualification at `6098608c8`.

### Second review remediation

- [x] Recheck Scratch detail before sending it. Serialize rename, recovery admission, and permission acceptance with hiding. The 53-test Scratch, HITL, and external API run passed, including all four delayed-request regressions and checks for unchanged durable state.
- [x] Record the project automation audience when a Scratch fact is emitted. Recheck that audience before scheduling, queued prompt admission, and Brain provider or publication work. The five PostgreSQL suites passed 77 tests.
- [x] Require a non-rolling migration 0440 cutover. Verify that the CLI refuses an active predecessor, including one whose session type is masked from the migration role, and that the old journal refuses the applied migration. Verify staged migration and legacy import. [Deployment instructions](../../docs/deployment.md#16-scratch-conversation-visibility-adr-233)
- [x] Restore tag-only Git reads where the managed refs are authorized. Report the winning Scratch state when an admin stop loses settlement. Align API contracts and both locales, including the notice that previously published Git work remains available. The Git and stop integration run passed 31 tests, and the focused unit and UI run passed 52 tests.
- [x] Align the browser and external refusal criteria and link ADR-233 from M51. Both Chromium scenarios, typecheck, changed-line lint, docs, API contracts, ERD, and Drizzle schema verification passed.

The real-supervisor Scratch suites passed 25 tests. The full Web unit run passed 10,016 tests and retained the same metadata convention failure on the same two unchanged `master` pages. The nine runtime-data inventory tests passed after recording the cutover's temporary migration-root cleanup.

### Third review remediation

- [x] Apply current Scratch visibility to each retained Product follow-up source. Recheck before admitting the initial source payload and before showing derived content. A teammate loses access when the source is hidden, while an eligible source owner retains access.
- [x] Recheck Scratch authority after loading delayed diff, file, transcript, change summary, and external Run data. The existing unavailable responses carry no assembled content.
- [x] Fence Scratch interrupt admission under the Run and Scratch locks. Hiding first leaves the command ledger and host untouched. A cancellation admitted first uses the recorded assignment and session.
- [x] Require explicit sharing consent against the locked Scratch row for task links and Product handoff. Preserve the selection and intent after a stale form receives the refusal. Keep the HTTP task-link assertions and remove the duplicate service matrix.
- [x] Link the required non-rolling cutover in the deployment section and align the REST, analytics, and screen contracts with the repaired behavior.

Local qualification on Node 24.22.3 covered 96 focused PostgreSQL and real-supervisor tests across eight suites. The final four-suite rerun passed 44 tests, including the personal Run token source check. Two Chromium scenarios passed against the production build. Documentation, API contracts, and the ERD checks passed. The isolated full Web unit suite passed 10,017 tests and reproduced the same metadata convention failure as `master`.

<!-- Commit checkpoint 8: Third review remediation -->
