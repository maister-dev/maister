# Architecture: Structured Modules (Technical Layers) + ACP Supervisor

## Overview

MAIster is split into **two Node processes** following Structured Modules
with technical-layer organization:

- **`web/`** — Next.js 16 monolith: UI + Route Handlers + server actions +
  Drizzle DB access + SSE bridge to supervisor. No agent processes.
- **`supervisor/`** — separate Node daemon: owns ACP sessions, spawns one
  agent process per session via the platform ACP runner registry
  (`claude`, `codex`, readiness-gated `gemini`, readiness-gated `opencode`,
  readiness-gated `mimo`),
  heartbeat watchdog, graceful checkpoint + respawn via the ACP
  `session/resume` call where the adapter strategy supports it. HTTP+SSE IPC.

Inside `web/`, two organizational axes coexist:

1. **Feature-folder routes** under `app/` (App Router convention): each
   user-visible area — `(portfolio)` (home grid), `projects`,
   `projects/[slug]` (board + Inbox block), `runs`, settings — gets its
   own folder with pages, server actions, and Route Handlers.
2. **Technical-layer modules** under `lib/`: cross-cutting infrastructure
   (`errors`, `atomic`, `worktree`, `config`, `flows`, `executors`,
   `supervisor-client`, `projects`, `scheduler`, `db`, `reconcile`)
   organized by concern, not by feature.

Native company identity and grant administration live in `web/lib/company/`; structured knowledge,
proposal review and evidence inspection extend `web/lib/brain/`. Session and bearer Route Handlers
share these server-only services, while generated MCP inputs preserve the same native contracts.
The `/knowledge` and `/settings/company-grants` server-rendered surfaces use these same services;
client mutation controls submit strict native requests and preserve uncertain delivery identities.
Private agent and personal librarian memory remain separate stores. Current contracts and persistence
boundaries live in `docs/system-analytics/company-brain.md` and `docs/db/company-brain-domain.md`.

Inside `supervisor/`, modules organized by concern: `acp-client`, `spawn`,
`heartbeat`, `checkpoint`, `http-api`.

This honors the post-ACP-revision structure without bolting on ceremony
the current target doesn't need. Migration to **Explicit Architecture** stays
trivial later: `lib/db/` becomes Infrastructure, the `MaisterError`
taxonomy becomes Domain, and use-case services move out of Route Handlers
into an Application layer; `supervisor/` already IS its own bounded
context.

## Decision Rationale

- **Project type:** Next.js control plane with a separate supervisor daemon.
  The default local deployment shares the host filesystem (ADR-023).
  Selected supervisors own their workspace generations through the same typed
  execution-host boundary (ADR-166, ADR-219).
- **Tech stack:** Next.js 16 App Router · TypeScript 5.6 (strict) · HeroUI
  v3 · Tailwind 4 · Drizzle ORM · Postgres 16 · ACP (Zed-standard) via
  separate `supervisor/` daemon · Node `child_process.spawn` for agent
  processes · environment-configured model routing · pnpm.
- **Team size:** 1 (solo dev).
- **Domain complexity:** Medium-High — multi-project registry, Flow
  plugin engine, multi-executor (claude + codex), workspace lifecycle,
  ACP session keep-alive + checkpoint+resume state machine, hybrid HITL
  (ACP + artifact), supervisor↔web IPC, global concurrency scheduler.
- **Scale:** one local supervisor by default. Stage C can route new assignments
  to the selected supervisor or its registered peer. The global cap is
  `MAISTER_MAX_CONCURRENT_RUNS=6`.
- **Key factors:**
  - ACP is the executor interface — the multi-executor pool is inherent,
    not bolted on later. The registry owns adapter launch args, provider
    compatibility, diagnostics, readiness, and resume strategy.
  - Crash isolation: agent processes belong in `supervisor/`, not
    Next.js, so HMR / dev-mode hot-reload doesn't kill live runs.
  - Next.js App Router already enforces feature-folder layout for routes,
    so adding bounded contexts on top inside `web/` would duplicate
    structure.
  - Cross-cutting concerns (errors, atomic writes, supervisor-client,
    git worktree, Flow plugin loader) are technical, not domain —
    natural fit for `lib/` modules organized by concern.

Why not single-process monolith? Agent processes need to outlive Next.js
HMR cycles in dev and Next.js restarts in prod; supervisor isolation
removes the failure mode where editing a UI file kills 3 running agents.

Why not Layered? The project has 7+ entities (`projects`, `tasks`,
`runs`, `workspaces`, `hitl_requests`, `flows`, `executors`) with
non-trivial invariants (multi-project registry, Flow plugin install
lifecycle, ACP session state machine, worktree lifecycle, global
concurrency scheduler, per-step executor override resolution). A flat
`src/services/`, `src/controllers/` layout would mix unrelated logic.

Why not Explicit Architecture? Decision matrix puts it at team size 5-30
and "high" domain complexity. Domain logic today is small enough that
Domain/Application/Infrastructure separation would add ceremony without
payoff. Refactor path stays open.

Why not Microservices beyond web/supervisor split? The two-process split
is the minimum that gives crash isolation. Further fragmentation needs a
separate operating-model decision.

## Folder Structure

```
mAIster/
├── .ai-factory/                    # AI Factory context (this doc lives here)
├── ~/.maister/flows/<id>@<tag>/    # Host-side Flow plugin install cache (system-wide)
├── .maister/                       # Runtime artifacts (NOT committed)
│   └── <project-slug>/             # One subtree per registered project
│       ├── flows/<id>/             # Symlink to ~/.maister/flows/<id>@<tag>/
│       └── runs/<run-id>/
│           ├── <step-id>.log       # Host-private diagnostic log; web never reads it
│           ├── needs-input.json    # HITL signal (structured form)
│           ├── input-<step-id>.json # HITL response (atomic write)
│           └── ...                 # Repository/worktree material; Stage C boundary
├── <execution-host-state>/         # Supervisor-private SQLite outbox/receipts + runtime objects
├── docs/                           # Product + engineering docs
│
├── supervisor/                     # ── ACP SUPERVISOR DAEMON ──
│   ├── package.json                # Separate npm package
│   ├── tsconfig.json
│   └── src/
│       ├── main.ts                 # HTTP+SSE API entry: POST /sessions, etc.
│       ├── acp-client.ts           # Zed-standard ACP client (one per session)
│       ├── spawn.ts                # child_process.spawn per session (claude/codex)
│       ├── heartbeat.ts            # crash detection → mark Crashed
│       ├── http-api.ts             # Route handlers (Fastify); the checkpoint route delegates to checkpoint-teardown.ts
│       ├── checkpoint-teardown.ts  # (Implemented — ADR-180) graceful park shared by the checkpoint route and the permission cap
│       ├── host-state.ts           # (Implemented — ADR-166) node:sqlite state store: identity, fences, handles, receipts
│       ├── execution-fence.ts      # (Implemented — ADR-166) envelope fence rules + lower-epoch eviction
│       ├── command-receipts.ts     # (Implemented — ADR-166) receipts: replay / join / turn_lost
│       └── workspace-registry.ts   # (Implemented — ADR-166) POST /workspaces/adopt + handle resolution
│
└── web/                            # ── NEXT.JS WEB TIER ──
    ├── app/                        # ── ROUTES & PRESENTATION (feature folders) ──
    │   ├── layout.tsx              # Root layout (Providers + Navbar w/ project switcher)
    │   ├── page.tsx                # Portfolio home (superset.sh-style grid + "Needs you (N)" badge)
    │   ├── projects/
    │   │   ├── page.tsx            # Projects list + "Add project" button
    │   │   ├── new/page.tsx        # Add-project form (clone/local/new repo; optional manifest)
    │   │   └── [slug]/
    │   │       ├── page.tsx        # Per-project board (Backlog | In Flight) + Inbox block
    │   │       ├── actions.ts      # Server actions: create-task, launch, discard-task, hitl-respond
    │   │       ├── components/     # Board-local components (columns, cards, Launch, HITL form)
    │   │       └── tasks/
    │   │           └── new/page.tsx # Task creation: title + prompt + Flow dropdown + executor override
    │   ├── runs/
    │   │   └── [id]/
    │   │       ├── page.tsx        # Run detail: status + logs + HITL + diff + activity-ping
    │   │       ├── actions.ts      # Server actions: mark-ready, merge, abandon, recover
    │   │       └── components/     # Run-detail-local components
    │   └── api/                    # ── ROUTE HANDLERS (controllers) ──
    │       ├── projects/
    │       │   ├── route.ts                  # POST /api/projects (register + install flows)
    │       │   └── [slug]/
    │       │       ├── route.ts              # DELETE (soft-archive)
    │       │       └── tasks/route.ts        # POST tasks (per-project)
    │       ├── runs/
    │       │   ├── route.ts                  # POST /api/runs (preconditions + supervisor session)
    │       │   └── [id]/
    │       │       ├── stream/route.ts       # GET SSE (bridges supervisor SSE)
    │       │       ├── hitl/[hitlRequestId]/respond/route.ts # POST HITL response
    │       │       ├── activity/route.ts     # POST keepalive bump
    │       │       ├── diff/route.ts         # GET git diff
    │       │       ├── merge/route.ts        # POST git merge --no-ff
    │       │       ├── abandon/route.ts      # POST abandon
    │       │       └── recover/route.ts      # POST recover (Crashed → session/resume)
    │       └── cron/
    │           └── gc/route.ts               # GET worktree + session GC (all projects)
    │
    ├── components/                 # ── SHARED PRESENTATION COMPONENTS ──
    │   ├── navbar.tsx              # HeroUI Navbar + project switcher + Needs-you badge
    │   ├── theme-switch.tsx        # next-themes toggle
    │   ├── icons.tsx               # Inline SVG icons
    │   ├── ui/primitives.ts        # tailwind-variants recipes: button/field/chip/tabs/pageHeader/modal + forest tokens
    │   ├── portfolio-card.tsx      # Workspace card on portfolio home
    │   ├── board-column.tsx        # Board column (Backlog / In Flight)
    │   ├── task-card.tsx           # Task card on board (carries Launch button when in Backlog)
    │   ├── hitl-form.tsx           # Inline form rendered from JSON Schema
    │   ├── inbox-block.tsx         # HITL Inbox panel on board page
    │   └── spaces/                 # Phase 1 Space UI (create-space-modal, space-overview, space-manage-panel, space-origin-bar, engineering-space-view); Phases 2–6 surfaces planned
    │
    ├── config/                     # ── SITE-LEVEL CONFIG (static) ──
    │   ├── site.ts                 # navItems (Portfolio/Projects/Settings)
    │   └── fonts.ts                # system font CSS variable class names
    │
    ├── lib/                        # ── TECHNICAL-LAYER MODULES (server-only by default; client-safe subset below) ──
    │   ├── errors.ts               # MaisterError discriminated union (expanded taxonomy)
    │   ├── atomic.ts               # atomicWriteJson (tmp + rename)
    │   ├── worktree.ts             # git worktree add/remove/list wrapper (project-scoped paths)
    │   ├── supervisor-client.ts    # HTTP+SSE local-direct transport to ../supervisor/ (importable only from lib/execution-host/**)
    │   ├── execution-host/         # (Implemented — ADR-166) registrar/resolver, assignments, command ledger+deliverer, adoption, recovery, BoundClient
    │   ├── config.ts               # maister.yaml v2 loader + flow.yaml manifest parser, zod-validated
    │   ├── flows.ts                # Flow plugin install: git clone --branch <tag>, symlink, manifest validation
    │   ├── executors.ts            # Executor registry + override resolution
    │   ├── projects.ts             # Project registry CRUD, recursive MAISTER_PROJECTS_DIR scan, Flow install on register
    │   ├── spaces/                 # (Phase 1 Implemented) access.ts, store.ts, overview.ts, http.ts, server-only; schemas.ts, types.ts, ui-helpers.ts client-safe; Phases 2–6 modules (conversations, proposals, confirm, initiatives, evidence, review, release-*) planned
    │   ├── scheduler.ts            # Global concurrency cap + Pending queue
    │   ├── reconcile.ts            # Startup: runs vs git worktree list vs supervisor sessions
    │   └── db/                     # ── PERSISTENCE LAYER ──
    │       ├── client.ts           # Typed Postgres Drizzle client
    │       ├── schema.ts           # projects, tasks, runs, workspaces, hitl_requests, flows, executors
    │       └── migrations/         # drizzle-kit output
    │
    ├── i18n/                       # ── INTERNATIONALIZATION ──
    │   ├── en/                     # English source-of-truth
    │   └── ru/                     # Russian translations (required from day one)
    │
    ├── styles/
    │   └── globals.css             # @tailwindcss + @heroui/styles
    │
    ├── types/                      # Shared TS types (browser+server safe)
    └── public/
```

The Flow wait storage module (`web/lib/waits`) owns occurrence and receipt
persistence under the exact project, run and attempt. Graph lifecycle and
scheduler admission own run status and assignment effects.

## Dependency Rules

**Strict direction — outer depends on inner, never the reverse:**

```
app/<route>/page.tsx     ─┐
                          ├──► lib/* (server-only by default) ──► lib/db/* (persistence)
app/api/*/route.ts       ─┘                                 ──► .maister/<project-slug>/runs/<run-id>/* (FS)
                                                            ──► lib/supervisor-client (HTTP+SSE to ../supervisor/)
app/<route>/actions.ts   ──► lib/* (via server-only import)
components/* ("use client") ──► client-safe lib/ subset (pure/zod-only) + `import type` from any lib/*

# Cross-process boundary (HTTP+SSE)
web/lib/supervisor-client ──HTTP──► supervisor/src/http-api  ──► supervisor/src/spawn ──► child_process.spawn (claude/codex)
                          ◄──SSE── supervisor/src/acp-client (Zed-standard ACP)
```

- ✅ Route Handler (`app/api/.../route.ts`) imports from `lib/*`.
- Operational agent routes delegate to `lib/runs/operational-attention.ts`;
  run detail, collect and automation history share
  `lib/run-results/operational-projection.ts`. The launcher freezes purpose and
  completion in `lib/agents/launch-contract.ts`; terminal finalization arms
  `lib/gc/operational-disposition.ts` after commit. These modules reuse the
  existing result, domain-event, execution-host and workspace lifecycle ledgers.
  [Operational contracts](../docs/system-analytics/operational-agents.md) own
  their validated combinations and recovery semantics.
- `lib/stand-operations/` owns reviewed stand configurations. The registry
  retains current company authority, exact runbook witnesses and one canonical
  systemd resource identity for aliases of the same configured unit.
- `lib/specialist-assignments/` owns business assignment state and immutable
  input/authority snapshots. It links the existing execution/result ledgers
  and emits content-free facts on the existing domain outbox. Current action
  and source access are checked in the transaction; historical grants never
  authorize current operations. Company assignment storage has no repository
  dependency. Company manual intake composes the existing native reservation
  transaction bodies, then wakes the existing pool scheduler after commit.
  Session API handlers only parse bounded input and return currently authorized
  DTOs. Project standalone intake preserves the original queued request before
  existing repository admission and links the assignment inside the existing Run
  transaction. Project coordinator intake freezes the exact provider and initial
  existing task while keeping private assignment input out of the shared task.
  Browser, personal-token and versioned existing project launch handlers reuse
  the same canonical intake/reader. Project route owner/attachment identity is
  server-resolved; late atomic receipt adoption cannot re-enter completed admission.
  Native project cron/event review metadata belongs to the existing schedule head
  and collection CAS; `lib/agents/project-source-review.ts` validates current
  settings authority and hashes the reviewed input. Null legacy history remains
  unknown. Explicit source review intent preserves ordinary editing/repair without
  a working pin. Reviewed project cron claims capture source v3 and reuse canonical
  assignment intake, the existing reserved Run and separate scheduled input v1;
  fresh admission validates the exact current source appointment and authority.
  Binding-source guards refuse downgraded claims. Project event assignment routing
  remains a separate T22 extension.
  Human task mentions of actual pinned professionals use that same project request
  service before the legacy busy check. A versioned internal source appointment
  revalidates the stored author/comment, existing claim/selector and reserved Run
  inside standalone/coordinator insertion; independent requests remain queued.
  Registered company cron dispatch extends the existing agent tick and trigger
  claim/reconciliation ledger; no new scheduler or attempt store is introduced.
  Native cron source enablement requires declared triggers, current creator
  authority, enabled reviewed bindings and a nonempty recurring request.
  The registered event consumer composes its existing project adapter with native
  company event intake. Native cron/event creation shares source receipts, current
  authority and reviewed binding validation. Event enablement additionally requires
  the receiving agent's current assignment-read grant and reviewed limit. The
  existing inbound event route negotiates a bounded company webhook envelope;
  actual personal-user attribution and canonical receipt identity survive token
  rotation, using the same native transaction as manual work. No parallel clock
  or attempt ledger is introduced.
  Verified assignment acceptance retains its gate; native company execution is implemented.
- ✅ Server Action (`app/.../actions.ts`) imports from `lib/*`.
- ✅ `lib/supervisor-client.ts` imports the wire error taxonomy plus a small set
  of client-safe pure modules (the execution-host lag predicate and default,
  adapter support, context mounts, runtime-object response shapes); it does not
  import DB or domain services.
- ✅ `proxy.ts` may dynamically import `lib/authz.ts` for the execution-host
  admin route's DB-authoritative pre-stream 403. That rewrite is what sets the
  literal status: `forbidden()` alone renders the boundary at 200 on a
  production build. Pages authorize again immediately BEFORE any detailed read
  — and before parsing request input, so an unauthorized caller learns nothing
  from a refusal.
- ✅ `lib/flows.ts` imports `lib/errors.ts`, `lib/atomic.ts`,
  `lib/config.ts`, `lib/db/*`.
- ✅ `lib/executors.ts` imports `lib/errors.ts`, `lib/db/*`.
- ✅ `lib/projects.ts` imports `lib/config.ts`, `lib/flows.ts`,
  `lib/executors.ts`, `lib/db/*`, `lib/errors.ts`.
- ✅ `lib/scheduler.ts` imports `lib/db/*` (to count `Running` rows) and
  `lib/errors.ts`.
- ✅ `lib/reconcile.ts` imports `lib/db/*`, `lib/worktree.ts`,
  `lib/supervisor-client.ts`, `lib/errors.ts`.
- ✅ `lib/db/schema.ts` and `lib/db/client.ts` are server-only and may use
  `node:*` modules.
- ✅ A Client Component (file with `"use client"`) value-imports modules
  from the **client-safe `lib/` subset** (defined below) and uses
  `import type` from any `lib/*` module (type-only imports are erased at
  build).
- ❌ A Client Component **value-imports a server-only `lib/*` module**
  (`@/lib/errors`, `@/lib/db/*`, `@/lib/authz`, `@/lib/worktree`,
  `@/lib/queries/*`, …) — server code leaks into the browser bundle.
- ❌ `components/*` uses `node:*` APIs, directly or transitively through
  a value import.
- ❌ `lib/errors.ts` imports from any other `lib/*` module (errors are
  innermost — pure types).
- ❌ Any `lib/*` module imports from `app/*` (the controller direction is
  one-way).
- ❌ Any `lib/*` module **directly spawns `claude` or `codex`** —
  agent processes are owned by `supervisor/`; web tier goes through
  `lib/supervisor-client.ts` only.
- ❌ Any `lib/*` module **imports from `supervisor/*`** — supervisor is
  a separate process; the only contract is the HTTP+SSE API.
- ❌ `app/api/*/route.ts` calls another `app/api/*/route.ts` directly. If
  two routes share logic, extract it into `lib/`.
- ❌ `lib/worktree.ts` constructs FS paths from raw user input. Project
  slugs come from `lib/projects.ts` (validated, kebab-case).

**Server-only enforcement:** prefer `"server-only"` import (Next.js
runtime guard) at the top of any `lib/` module that must never reach the
client bundle.

**Client-safe `lib/` subset (deliberate exception — ADR-075 / Flow Studio).**
`lib/` is server-only **by default**, but a deliberate subset is
client-importable so the Flow Studio editor can compile, lint, and
validate in the browser. A `lib/` module qualifies as client-safe ONLY
when it is pure computation or zod-only:

- no `node:*` import, no `@/lib/db/*` value import, no env/secret read;
- errors are thrown via `@/lib/errors-core` — NEVER `@/lib/errors`;
- type-only imports from server modules are fine (erased at build).

Representative members: `errors-core`, `config.schema`,
`flows/graph/{compile,topology,presentation-layout}`, `flows/editor/*`
(pure reducers), `flows/artifact-frontmatter`, `flows/artifact-validate`,
`flows/shell-lint`, `flows/authored-lint`, the `board/*-layout`
projections, `spaces/{types,schemas,ui-helpers}`, and the client UI utilities (`theme`, `i18n`,
`use-run-stream`, `use-run-workbench-stream`), plus the zod-only
`runs/peek-stream-contract` and type-only `runs/peek-types`. Everything else in `lib/` stays server-only and
should carry the `"server-only"` guard when it touches `node:*`, db, or
secrets.

⚠ Unit tests do NOT catch a `server-only` leak (they run in Node) — only
the dev/e2e client bundle does. After touching this boundary, smoke the
affected editor e2e (`m27-flow-editor.spec.ts` precedent).

## Layer / Module Communication

- **UI → Server work:** prefer **Server Actions** (`app/.../actions.ts`)
  for mutations triggered from forms. Use **Route Handlers** (`app/api/`)
  when you need a stable HTTP surface (SSE stream, cron, HITL response
  endpoint, activity ping).
- **Web ↔ supervisor:** HTTP + SSE only. `lib/execution-host/` is the
  single boundary (Implemented — ADR-166): domain code obtains a
  `BoundClient` via `executionHosts.forAssignment(assignment)` (every
  command carries a unique id + the assignment fence and is written to the
  `execution_commands` ledger before the wire call) or a `HostAdminClient`
  via `executionHosts.local()` or the paired `executionHosts.executionFor()`.
  `lib/supervisor-client.ts` is the transport behind that boundary.
  `MAISTER_SUPERVISOR_URL` configures loopback by default. Web routes a
  selected assignment by its pinned host key on a trusted network. That host
  owns checkout and workspace preparation, connects to selected HTTP MCP
  servers, and starts selected stdio servers and the bundled facade. Checkpoints
  stay with their original host and workspace. The execution-runtime data plane
  uses HTTP and SSE. [Operator settings](../docs/configuration.md#assigned-supervisor-mcps)
- **Live updates:** the supervisor commits redacted events to its private
  SQLite outbox and the manager ingests canonical Postgres rows. Next.js
  `app/api/runs/[id]/stream/route.ts` replays those rows exclusively after
  `lastEventId`; host log files are never a browser or projector authority.
- **Scheduler and event observability:** `lib/scheduler/` owns the one periodic
  clock and its fenced attempt summaries. `lib/execution-host/events/` owns
  sequence arithmetic and bounded Postgres read models; host head/backlog enter
  only through the negotiated supervisor health contract.
- **State transitions:** driven by **ACP notifications** (live path) and
  **artifact presence** (durable path, e.g. `needs-input.json`). Never by
  `fs.watch`, `chokidar`, or polling on the web tier. The state machine
  is split: supervisor owns process-level state (live / checkpointed /
  crashed); web tier owns run-level state (`Running | NeedsInput |
NeedsInputIdle | Review | Crashed | …`) reflected in the `runs` table.
- **HITL handoff:** adapter emits ACP `requestPermission` or the runner
  reaches a form/human step -> web tier records `hitl_requests` row ->
  UI renders an option picker or schema form -> response route performs
  a DB claim before resolving supervisor permission or writing
  `input-<step-id>.json` via `atomicWriteJson`. The runner owns
  `NeedsInput -> Running`.
- **Cross-`lib` calls:** allowed but unidirectional. Suggested layering
  inside `web/lib/` (lowest first): `errors` → `atomic` → `config` →
  `db` → `executors` → `flows` → `projects` → `worktree` →
  `supervisor-client` → `execution-host` → `scheduler` → `reconcile`. A
  lower module never imports a higher one.
- **Error surfacing:** all known domain failures bubble up as
  `MaisterError` instances with a discriminated `code`. UI branches on
  `code`, never on string matching.

## Key Principles

1. **ACP is the executor interface.** No bespoke adapter interface.
   claude + codex today. New executors land by adding to the
   `executors[]` registry — no code change in the call sites.
2. **Agent processes live in `supervisor/`, not Next.js.** Crash
   isolation matters: HMR / dev-mode hot reload must not kill live
   agents.
3. **ACP notifications + artifact presence are the source of truth.**
   State transitions driven by ACP events on the live path and artifact
   presence on the recovery path. Never `fs.watch`, `chokidar`, or
   polling. The web tier reflects state in the `runs` table; supervisor
   owns process-level state.
4. **Atomic writes to `.maister/`.** Every JSON the Flow / agent may
   read is written via `atomicWriteJson` (tmp + rename). Never
   partial-write.
5. **`lib/` is server-only by default.** Anything that touches
   `node:*`, `child_process`, `fs`, or secrets must live under `lib/`,
   carry the `"server-only"` guard, and never be value-imported by a
   Client Component. The pure/zod-only client-safe subset (see
   Dependency Rules) is the one documented exception.
6. **Surgical changes.** Every changed line traces to the user's request.
   Do not refactor adjacent code while you're there.
7. **Typed errors only.** `MaisterError` with discriminated `code` for
   known domain failures (expanded taxonomy: `EXECUTOR_UNAVAILABLE`,
   `FLOW_INSTALL`, `ACP_PROTOCOL`, `CHECKPOINT`). Never plain `Error`
   for domain errors.
8. **Scope labels guide planning, not blocking.** Treat `Implemented`,
   `Designed`, and `Phase 2` as current status labels. Useful work can
   move between labels when the implementation plan updates the contracts.
9. **Migration path is intentional.** Today's `web/lib/` modules map
   cleanly to tomorrow's Domain (errors, types), Application
   (supervisor-client, reconcile, scheduler), and Infrastructure (db,
   worktree, atomic, config, flows, executors) layers if Explicit
   Architecture becomes warranted. The web/supervisor split is the
   first bounded-context boundary; further fragmentation is Phase 2+.

## Code Examples

### Route Handler → lib/ (allowed direction)

```typescript
// app/api/runs/route.ts
import { spawnRun } from "@/lib/runner";
import { MaisterError } from "@/lib/errors";
import { db } from "@/lib/db/client";
import { runs } from "@/lib/db/schema";

export async function POST(req: Request) {
  const { taskId, workspacePath } = await req.json();

  try {
    const run = await spawnRun({ taskId, workspacePath });
    return Response.json(run, { status: 201 });
  } catch (err) {
    if (err instanceof MaisterError) {
      return Response.json(
        { code: err.code, message: err.message },
        { status: err.code === "PRECONDITION" ? 409 : 500 },
      );
    }
    throw err;
  }
}
```

### Typed Error (Domain-level invariant)

```typescript
// lib/errors.ts
export type MaisterErrorCode =
  | "PRECONDITION"
  | "SPAWN"
  | "NEEDS_INPUT"
  | "HITL_TIMEOUT"
  | "CRASH"
  | "CONFLICT"
  | "CONFIG";

export class MaisterError extends Error {
  readonly code: MaisterErrorCode;

  constructor(code: MaisterErrorCode, message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = "MaisterError";
    this.code = code;
  }
}
```

### Atomic write (always tmp + rename)

```typescript
// lib/atomic.ts
import { writeFile, rename, mkdir } from "node:fs/promises";
import { dirname } from "node:path";
import { randomUUID } from "node:crypto";

export async function atomicWriteJson(
  path: string,
  data: unknown,
): Promise<void> {
  await mkdir(dirname(path), { recursive: true });
  const tmpPath = `${path}.${randomUUID()}.tmp`;
  await writeFile(tmpPath, JSON.stringify(data, null, 2), { encoding: "utf8" });
  await rename(tmpPath, path);
}
```

### Web tier → supervisor (HTTP+SSE boundary)

```typescript
// web/lib/supervisor-client.ts (excerpt)
import { MaisterError } from "@/lib/errors";

const BASE = process.env.MAISTER_SUPERVISOR_URL ?? "http://localhost:7777";

export async function createSession(opts: {
  runId: string;
  projectSlug: string;
  worktreePath: string;
  executor: {
    agent: "claude" | "codex";
    model: string;
    env?: Record<string, string>;
  };
  flowManifest: unknown;
  prompt: string;
}): Promise<{ acpSessionId: string }> {
  const res = await fetch(`${BASE}/sessions`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(opts),
  });

  if (!res.ok) {
    const body = await res.json().catch(() => ({}));

    throw new MaisterError(
      body?.code ?? "SPAWN",
      body?.message ?? `supervisor POST /sessions ${res.status}`,
    );
  }

  return res.json();
}

export async function deliverInput(
  runId: string,
  stepId: string,
  value: unknown,
): Promise<void> {
  const res = await fetch(`${BASE}/sessions/${runId}/input`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ stepId, value }),
  });

  if (!res.ok) {
    throw new MaisterError("ACP_PROTOCOL", `deliverInput ${res.status}`);
  }
}
```

### Supervisor → ACP session + disk pipe (separate process)

```typescript
// supervisor/src/spawn.ts (excerpt)
import { spawn } from "node:child_process";
import { createWriteStream } from "node:fs";
import { join } from "node:path";

export function spawnAgent(opts: {
  agent: "claude" | "codex";
  resumeSessionId?: string;
  projectSlug: string;
  runId: string;
  stepId: string;
  cwd: string;
  env: NodeJS.ProcessEnv;
  onAcpEvent: (line: string, monotonicId: number) => void;
}): { kill: () => void } {
  const logPath = join(
    ".maister",
    opts.projectSlug,
    "runs",
    opts.runId,
    `${opts.stepId}.log`,
  );
  const fileStream = createWriteStream(logPath, { flags: "a" });

  const args = ["--acp"]; // pseudocode; exact adapter CLI verified by local spike

  // NOTE: resume is NOT a CLI flag — the ACP adapters ignore `--resume` on
  // argv. To resume, spawn fresh and call the ACP `session/resume` method on
  // opts.resumeSessionId (restores context, no history replay).
  const child = spawn(opts.agent, args, { cwd: opts.cwd, env: opts.env });

  let buffer = "";
  let monotonicId = 0;

  child.stdout.on("data", (chunk: Buffer) => {
    fileStream.write(chunk);
    buffer += chunk.toString("utf8");
    let nl;

    while ((nl = buffer.indexOf("\n")) !== -1) {
      const line = buffer.slice(0, nl);

      buffer = buffer.slice(nl + 1);
      opts.onAcpEvent(line, ++monotonicId);
    }
  });

  child.on("exit", () => fileStream.end());

  return { kill: () => child.kill() };
}
```

### Forbidden: Client Component importing a server-only `lib/` module

```typescript
// ❌ BAD — components/run-status.tsx
'use client';
import { db } from '@/lib/db/client';   // ← LEAKS server-only code into browser bundle

export function RunStatus({ runId }: { runId: string }) {
  const row = db.select().from(runs).where(eq(runs.id, runId));   // ← runs in browser
  return <span>{row[0].status}</span>;
}

// ✅ GOOD — fetch via Route Handler from the client
'use client';
import { useEffect, useState } from 'react';

export function RunStatus({ runId }: { runId: string }) {
  const [status, setStatus] = useState<string>('Loading');
  useEffect(() => {
    fetch(`/api/runs/${runId}`).then((r) => r.json()).then((d) => setStatus(d.status));
  }, [runId]);
  return <span>{status}</span>;
}
```

### Forbidden: Route Handler bypassing `lib/`

```typescript
// ❌ BAD — app/api/runs/[id]/merge/route.ts
import { execSync } from "node:child_process";

export async function POST(_req: Request, ctx: { params: { id: string } }) {
  execSync(`git merge --no-ff feature/${ctx.params.id}`); // ← logic in controller
  return Response.json({ ok: true });
}

// ✅ GOOD — orchestrate via lib/worktree.ts
import { mergeWorktree } from "@/lib/worktree";
import { MaisterError } from "@/lib/errors";

export async function POST(_req: Request, ctx: { params: { id: string } }) {
  try {
    await mergeWorktree(ctx.params.id);
    return Response.json({ ok: true });
  } catch (err) {
    if (err instanceof MaisterError && err.code === "CONFLICT") {
      return Response.json({ code: "CONFLICT" }, { status: 409 });
    }
    throw err;
  }
}
```

## Anti-Patterns

- ❌ **`fs.watch` / `chokidar` / polling for state transitions.** ACP
  notifications on the live path + artifact presence on the recovery
  path drive transitions. Adding a watcher introduces races.
- ❌ **Spawning `claude` / `codex` from `web/lib/*`.** Agent processes
  are owned by `supervisor/`. Web tier goes through
  `lib/supervisor-client.ts` only.
- ❌ **Importing from `supervisor/*` inside `web/*`.** Supervisor is a
  separate process. The only contract is the HTTP+SSE API.
- ❌ **String-matched errors.** `if (err.message.includes('conflict'))` is
  forbidden. Use `MaisterError.code`.
- ❌ **Partial-writing artifacts.** Direct `writeFile` into
  `.maister/<project-slug>/runs/<run-id>/` instead of `atomicWriteJson` will
  be read mid-write by the agent.
- ❌ **Server-only `lib/` module import from a Client Component.** Server
  code leaks into the browser bundle. Use Route Handlers / Server Actions
  as the boundary — or the documented client-safe subset for pure
  compile/validate logic. Client code throws via `@/lib/errors-core`,
  never `@/lib/errors`.
- ❌ **Layer skipping.** Route Handler running raw `execSync` instead of
  going through `lib/worktree.ts` or `lib/supervisor-client.ts`. Keep
  `app/api/` thin.
- ❌ **Bespoke executor adapter interfaces.** No `ExecutorAdapter`, no
  `FlowAdapter` beyond what `lib/executors.ts` and ACP provide. Adding
  Cursor / opencode / Aider is configuration, not a new interface.
- ❌ **Custom ACP extensions without an ADR.** Current target uses standard ACP
  only. Structured-form HITL goes via artifact, not custom notification.
- ❌ **Enforcing cost/time/regex guards without contract updates.** Parse-and-persist as
  metrics on disk only today. Enforcement is Phase 2.
- ❌ **Trusting Flow plugins from arbitrary sources.** Package installation and
  execution use the package trust gates. Studio imports reviewed artifacts from
  approved public catalogs, and an imported npm MCP requires assigned-host
  approval before execution ([ADR-221](../docs/decisions/adr-221.md)).
- ❌ **Anemic `MaisterError`.** Constructing `new Error('something failed')`
  for a known domain failure. If the error has a meaningful UI branch,
  it belongs in the `code` taxonomy.
- ❌ **Streaming or logging secrets.** API keys must never appear in SSE
  output, ACP `session/update` payloads visible to the browser, agent
  argv visible to the frontend, or committed code.
- ❌ **Implementing large scope without updating contracts.** Flow
  designer, background agents, Telegram, A/B runs, AI-Judge, extra
  executors, guard enforcement, and trust UI need explicit contract and
  roadmap updates before implementation.

## Project configuration persistence

`web/lib/project-config-persistence/` owns the typed DB export projection,
comment-preserving manifest patch, immutable review/receipt storage and the
reviewed Git publication protocol. Runtime settings and package services remain
the owners of application; routes must not write tracked manifests implicitly.
Repository mutations share the canonical common-Git-directory ownership fence;
Git effects run outside DB transactions. The API contract and owning analytics
in `docs/` define confirmation, concurrency, recovery and separate push.
