# AGENTS.md

> Structural map for AI agents and new contributors. Read this file first to
> orient yourself, then drill into the referenced documents.
>
> Maintained by `/aif`. Update when the project structure changes
> significantly. The Documentation section is maintained by `/aif-docs`.

## Project Overview

**MAIster is the self-hosted execution and governance layer for reproducible
AI-powered SDLC processes over private code.** Current validation wedge:
processes from core packages running across internal/private projects through
the Web control plane, ACP supervisor, graph-only Flow engine, multi-workspace
execution, HITL, evidence, review, and promotion. External ACP adapters remain
the agent runtimes.

Full description: `.ai-factory/DESCRIPTION.md`.

## Tech Stack

- **Framework:** Next.js 16.2 (App Router)
- **Language:** TypeScript 5.6 (strict)
- **UI library:** HeroUI v3 (`@heroui/react` 3.2.6)
- **Styling:** Tailwind CSS 4 + `tailwind-variants`
- **Database:** Postgres 16 via Drizzle ORM
- **Supervisor daemon (`supervisor/`):** Fastify 5 + pino + zod; ACP via
  `@agentclientprotocol/sdk@2.0.2` spawning `claude-agent-acp@0.109.1`,
  `codex-acp@2.9.0`, and readiness-gated `gemini --acp`, `opencode acp`,
  and `mimo acp` adapter binaries
- **Tests:** vitest (unit + integration), Playwright (E2E)
- **Package manager:** pnpm (monorepo workspace: `web` + `supervisor`)
- **Node:** 24

## Project Structure

```
mAIster/
├── .ai-factory/                # AI Factory project context
│   ├── config.yaml             # AI Factory configuration (language, paths, git)
│   ├── DESCRIPTION.md          # Project specification
│   ├── ARCHITECTURE.md         # Architecture pattern, folder structure, deps
│   ├── ROADMAP.md              # Roadmap and completed work
│   ├── plans/                  # Full-mode /aif-plan output, branch-keyed
│   └── rules/                  # Project conventions for AI agents
│       ├── base.md             # Project-wide rules
│       ├── frontend.md         # Web-tier rules (HeroUI, RSC, lint)
│       ├── backend.md          # Server-tier rules (subprocess, SSE, errors)
│       └── database.md         # Drizzle / Postgres rules
├── .github/                    # Public issue forms and pull-request template
│   ├── ISSUE_TEMPLATE/
│   └── PULL_REQUEST_TEMPLATE.md
├── .agents/                    # Codex agent bundles (do not hand-edit)
├── .claude/                    # Claude skills + agents (managed via /aif)
├── .codex/                     # Codex skills + config.toml
├── .mcp.json                   # MCP servers: github, filesystem, postgres,
│                               #              chromeDevtools, playwright
├── .ai-factory.json            # AI Factory installed-skills registry
├── .pre-commit-config.yaml     # Pre-commit hooks: lint/typecheck/prettier (web + supervisor)
├── pnpm-workspace.yaml         # Monorepo: web + supervisor + site + site-docs
├── pnpm-lock.yaml              # Frozen lockfile (root)
├── Dockerfile                  # Single image; web/supervisor selected via command:
├── compose.yml                 # Postgres only; web + supervisor run on the host
├── compose.production.yml      # Prod hardening: read_only, cap_drop, tmpfs
├── docs/                       # Product & engineering documentation
│   ├── VISION.md
│   ├── PRODUCT_VIEW.md
│   ├── supervisor.md           # HTTP+SSE API, lifecycle, event/object plane
│   ├── configuration.md
│   ├── database-schema.md
│   ├── error-taxonomy.md
│   ├── getting-started.md
│   ├── architecture.md
│   ├── decisions.md
│   ├── api/
│   ├── db/
│   └── system-analytics/
├── site/                       # Public EN/RU product landing (Next.js)
│   ├── app/                    # Localized routes + GitHub repository proxy
│   ├── components/             # Landing UI; reuses the web login SpineGraph
│   ├── lib/                    # Localized copy, locale and GitHub contracts
│   └── public/                 # Landing-only generated/static artwork
├── site-docs/                  # Public EN/RU user docs (Mintlify + Markdown)
│   ├── concepts/               # Public product concepts
│   ├── guides/                 # Public task-oriented guides
│   ├── operations/             # Public operator guides
│   ├── reference/              # Public manifest and runtime reference
│   ├── ru/                     # Russian public-doc parity tree
│   └── docs.json               # Navigation, theme, AI-context integrations
├── supervisor/                 # ── ACP SUPERVISOR DAEMON ──
│   ├── src/
│   │   ├── main.ts             # Fastify boot + graceful shutdown
│   │   ├── http-api.ts         # 6 routes (POST/DELETE/GET /sessions, SSE, checkpoint/input stubs)
│   │   ├── spawn.ts            # child_process dispatch (claude-agent-acp | codex-acp)
│   │   ├── heartbeat.ts        # exit/error → session.exited/crashed + orphan watcher
│   │   ├── cost.ts             # cache/input/output usage normalization
│   │   ├── registry.ts         # In-memory SessionRecord map + per-session event ring buffer
│   │   ├── types.ts            # Zod schemas + SessionEvent union + SupervisorError
│   │   └── __tests__/          # unit and integration suites
│   ├── test/fixtures/
│   │   └── fake-acp.mjs        # Stand-in for the real ACP binary in tests
│   ├── package.json            # @maister/supervisor; tsx runtime
│   ├── tsconfig.json
│   ├── vitest.workspace.ts     # unit | integration split
│   └── eslint.config.mjs
├── web/                        # ── NEXT.JS WEB TIER ──
│   ├── app/                    # App Router (layout, pages, api/, server actions)
│   ├── components/             # HeroUI-based React components
│   ├── config/                 # Site config (navItems), fonts
│   ├── lib/                    # Server-only modules (errors, atomic, config, db, supervisor-client)
│   ├── i18n/                   # EN + RU translations (required from day one)
│   ├── styles/                 # globals.css (Tailwind 4 + HeroUI styles)
│   ├── types/                  # Shared TS types
│   ├── public/                 # Static assets
│   ├── CLAUDE.md               # Web slice conventions — READ THIS
│   ├── package.json            # Dependencies, scripts (dev/build/start/lint)
│   ├── tsconfig.json           # strict, @/* path alias
│   ├── next.config.mjs
│   ├── eslint.config.mjs       # ESLint 9 flat config
│   └── postcss.config.mjs      # @tailwindcss/postcss
├── CLAUDE.md                   # Root project instructions for AI agents
├── AGENTS.md                   # This file
├── README.md                   # Landing page: quick start, docs index
├── CONTRIBUTING.md             # Development and contribution workflow
├── SECURITY.md                 # Private vulnerability-reporting policy
├── CODE_OF_CONDUCT.md          # Contributor Covenant 2.1
├── .env.example                # Server env vars (web + supervisor)
├── .dockerignore
├── LICENSE                     # MIT
└── .gitignore
```

Two Node processes: `web/` (Next.js — UI + Route Handlers + server actions
+ Drizzle DB access + SSE bridge) and `supervisor/` (Fastify daemon —
owns ACP sessions and spawns agent processes). They communicate over
HTTP+SSE through `web/lib/supervisor-client.ts`; the supervisor runs as a
separate process on the supported single host. Stage B removes the web
runtime-data mount; Stage C owns remote repository/workspace placement.

## Key Entry Points

| File | Purpose |
| ---- | ------- |
| `web/app/layout.tsx` | Root layout: Providers + Navbar + container |
| `web/app/page.tsx` | Home page (template stub — to replace with portfolio grid) |
| `web/app/providers.tsx` | next-themes ThemeProvider wrapper |
| `web/app/error.tsx` | Root error boundary |
| `web/lib/supervisor-client.ts` | The ONLY place `web/` talks to `supervisor/` (HTTP+SSE) |
| `web/lib/errors.ts` | `MaisterError` discriminated union (11 codes) |
| `web/lib/db/schema.ts` | Drizzle schema; `node_attempts` is the sole Flow execution ledger |
| `web/lib/company/grants.ts` | Current administrator company grants, content-guarded delivery and exact-revision revocation |
| `web/lib/brain/knowledge-proposal-read.ts` | Source-authorized native proposal review queue and publication inspection |
| `web/app/(app)/knowledge/` | Native EN/RU knowledge, exact revisions, evidence and proposal review |
| `web/app/(app)/settings/company-grants/` | Explicit company authority administration without a project |
| `web/lib/brain/knowledge-records.ts` | Structured company/project records, exact revisions and current source access |
| `web/lib/tokens/owned-ext-handler.ts` | Shared bearer verification and audit for operations without a project requirement |
| `web/lib/agents/activity-queries.ts` | Scoped active executions and retained run/attempt history |
| `web/lib/agents/company-run-read-access.ts` | Current company reader/source and human lifecycle action authority, independent of execution eligibility |
| `web/lib/waits/store.ts` | Transactional Flow wait state, signal receipts, and versioned deadline extensions |
| `web/lib/runs/stop.ts` | Native Run stop owner dispatch and current company cancellation through shared operational finalization |
| `web/lib/tasks/qualification.ts` | Versioned request assessments and authoritative admission |
| `web/components/agents/` | Project agent history, grouped incidents, retries and qualification controls |
| `web/lib/agents/launch-contract.ts` | Immutable agent kind, definition and operational completion snapshots |
| `web/lib/agents/trigger-binding-snapshot.ts` | Owner-aware trigger configuration witnesses; existing request snapshots stay v1 and company dispatch is separately gated |
| `web/lib/agents/retry-snapshot.ts` | Retained v1/v2 project and v3 company retry reading without rewriting historical bytes |
| `web/lib/agents/company-agent-context.ts` | Current company agent preflight and immutable server-owned execution capture |
| `web/lib/agents/company-run-credential-owner.ts` | Current company run/input/configuration/account authority for ephemeral credentials |
| `web/lib/agents/company-flow-bindings.ts` | Reviewed company coordinator pins and immutable configuration/routing receipts; execution remains separately gated |
| `web/lib/agents/company-bindings.ts` | Explicit company role pins and immutable configuration receipts, independent of projects |
| `web/lib/agents/company-session-context.ts` | Frozen company input and role, current dispatch authority, source checks and separate prompt planes |
| `web/lib/agents/company-run-read-access.ts` | Current explicit company reader authority and exact retained input/source disclosure for historical execution content |
| `web/lib/agents/company-agent-launch.ts` | Atomic company Run reservation with exact input, frozen session and native host placement |
| `web/lib/assignments/company-ownership.ts` | Existing human-work company ownership, stable user/system attribution and current claim/answer authority |
| `web/lib/agents/company-flow-context.ts` | Exact company coordinator preflight, current authority and pinned result identity |
| `web/lib/agents/company-flow-launch.ts` | Atomic native company graph reservation on existing Run/session/placement ledgers |
| `web/lib/agents/company-flow-session-context.ts` | Restore exact company graph input, current authority, pinned export and frozen runners without repository records |
| `web/lib/agents/company-flow-persona.ts` | Resolve current reviewed company node professionals through the shared Flow persona/attestation path |
| `web/lib/agents/company-flow-enforcement.ts` | Current attested role/limits enforce shared native MCP-only tool policy on company graph dispatch |
| `web/lib/agents/company-flow-materialization.ts` | Current company/frozen-session policy through shared capability evidence, file ownership and materialization contracts |
| `web/lib/agents/company-flow-workspace.ts` | Empty native source baseline, current integrity and existing lease-owned platform generations |
| `web/lib/run-results/company-flow-terminal.ts` | Required result, current driver/result witnesses and physical quiescence before native company graph settlement/disposition |
| `web/app/api/specialist-assignments/` | Company/project specialist and coordinator manual submission, personal-token API, current authority and exact input inspection |
| `web/app/(app)/specialist-assignments/` | EN/RU assignment intake, progress, evidence, recovery and verified acceptance |
| `web/lib/specialist-assignments/store.ts` | Durable company/project assignment heads, frozen input history, current authority, CAS and existing-run links |
| `web/lib/specialist-assignments/delegated-intake.ts` | Original logical work identity, exact work revisions and bounded continuation backed by retained results or a proved read-only child interruption |
| `web/lib/stand-operations/` | Reviewed stand targets, exact restart intent, current authority, effect reconciliation, authorized recovery and independent verification |
| `stand-connector/src/main.ts` | Linux/systemd target helper with mTLS, bounded service operations and a durable SQLite journal |
| `web/lib/stand-operations/target-registry.ts` | Reviewed company stand configurations, exact runbook witnesses and canonical systemd component identities |
| `web/lib/specialist-assignments/project-routed-manual-intake.ts` | Versioned existing project launch entry; server-resolved owner/attachment and shared manual delivery identity |
| `web/lib/specialist-assignments/project-comment-intake.ts` | Native human task mentions; independent canonical work, current author/source authority and exact source appointments in existing Run admission |
| `web/lib/agents/project-source-review.ts` | Native project cron/event review authority and exact content digest; server-only metadata under existing source collection CAS |
| `web/lib/specialist-assignments/project-cron-intake.ts` | Reviewed native project cron assignments; exact v3 source appointment, original scheduled input, current reviewer authority and the existing reserved Run |
| `web/lib/agents/company-cron-dispatch.ts` | Bounded company lane in the existing registered agent tick; exact native source/Run receipts, current-authority cron enablement and owner-aware recovery |
| `web/lib/agents/company-event-dispatch.ts` | Native company event adapter in the registered consumer; reviewed source creation, exact receipts, source-sharing grants and inherited event-chain bounds |
| `web/lib/agents/company-webhook-http.ts` | Authenticated company branch of the existing inbound agent event route; versioned bounded envelope and canonical delivery receipt |
| `web/lib/specialist-assignments/company-trigger-intake.ts` | Shared transactional cron/event intake and native reservation; source adapters validate original identity and inherited restrictions |
| `web/lib/run-results/operational-projection.ts` | Shared operational diagnostic projection for run details, collect and automation history |
| `web/lib/gc/operational-disposition.ts` | Durable operational cleanup through existing workspace lifecycle claims |
| `web/lib/execution-host/events/projection-runtime.ts` | Autonomous canonical projection registry and worker activation |
| `web/lib/config.ts` | `maister.yaml` v2 loader (zod-validated) |
| `web/lib/project-config-persistence/` | Reviewed configuration projection, commit/push intents, Git publication and recovery |
| `web/lib/spaces/` | Phase 1 Space aggregate (`access.ts`, `store.ts`, `overview.ts`, `http.ts`, `schemas.ts`, `types.ts`, `ui-helpers.ts`); Phases 2–6 discussion/proposal/review/release modules remain planned |
| `web/components/spaces/` | Phase 1 Space UI (`create-space-modal.tsx`, `space-overview.tsx`, `space-manage-panel.tsx`, `space-origin-bar.tsx`, `engineering-space-view.tsx`); Phases 2–6 surfaces remain planned |
| `web/app/(app)/product/spaces/[spaceId]/` | Product Space overview and management route (Phase 1 Implemented) |
| `web/app/(app)/spaces/[spaceId]/` | Engineering Space project coordination route (Phase 1 Implemented; release matrix Phases 5–6) |
| `site/app/[locale]/page.tsx` | Public localized landing page |
| `site/app/api/github/route.ts` | Validated live GitHub repository widget endpoint |
| `site-docs/docs.json` | Public Markdown docs navigation, theme, and AI context |
| `site-docs/AGENTS.md` | Public-doc authoring boundary; excludes internal `docs/` |
| `supervisor/src/main.ts` | Supervisor daemon entrypoint (Fastify on `:7777`) |
| `supervisor/src/http-api.ts` | Six HTTP routes + SSE bridge |
| `supervisor/src/diagnostics-cache.ts` | Pure in-memory TTL/SWR/singleflight policy for `GET /diagnostics` (ADR-224) |
| `web/i18n/client-namespaces.ts` | Minimal covering root client i18n namespace list enforced by AST scanner (ADR-225) |
| `supervisor/src/spawn.ts` | `child_process.spawn` dispatcher (claude-agent-acp / codex-acp) |
| `supervisor/package.json` | `@maister/supervisor`; scripts: `dev`, `start`, `test:unit`, `test:integration` |
| `pnpm-workspace.yaml` | Monorepo: `web` + `supervisor` + `site` + `site-docs` |
| `.mcp.json` | MCP server configuration |

## Documentation

| Document | Path | Description |
| -------- | ---- | ----------- |
| README | `README.md` | Landing page: quick start, key features, docs table |
| Contributing | `CONTRIBUTING.md` | Setup, validation, PR, privacy, and AI-assistance expectations |
| Security Policy | `SECURITY.md` | Supported versions and private vulnerability-reporting path |
| Code of Conduct | `CODE_OF_CONDUCT.md` | Community behavior and enforcement policy |
| Getting Started | `docs/getting-started.md` | Install, dev workflow, first run |
| Russian Guide | `docs/ru/README.md` | Purpose, workflow, operator guide |
| Supervisor | `docs/supervisor.md` | ACP daemon: HTTP+SSE API, lifecycle, durable events, runtime objects, env vars |
| Database Schema | `docs/database-schema.md` | 179 tables, FK cascade chain, indexes, Drizzle workflow |
| Error Taxonomy | `docs/error-taxonomy.md` | `MaisterError` codes — when each fires, what the UI does |
| Configuration | `docs/configuration.md` | `maister.yaml` v2 + `flow.yaml` v1 + `form_schema` versioning + env vars |
| Project configuration persistence | `docs/system-analytics/project-config-persistence.md` | Reviewed export, commits, recovery and push; Implemented |
| Vision | `docs/VISION.md` | One-liner, product spine, principles, validation goal |
| Product View | `docs/PRODUCT_VIEW.md` | Lean Canvas, JTBD, gaps, MVP / Phase 2 / Later |
| Architecture | `docs/architecture.md` | Current system architecture, C4 diagrams, data flows |
| Decisions | `docs/decisions.md` | ADRs and locked technical decisions |
| Company Brain design | `docs/system-analytics/company-brain.md` | Native structured ownership, review, evidence and EN/RU UI; CB0 and installed CB1 pilot locally qualified |
| Agent activity design | `docs/system-analytics/agent-activity-history.md` | Active executions and retained history |
| Task qualification design | `docs/system-analytics/task-qualification.md` | Incoming requests and admission contracts |
| Task launch admission | `docs/system-analytics/task-launch-admission.md` | Explicit manual authority and qualified automation |
| Agent preparation | `docs/system-analytics/agent-preparation.md` | Fenced checkout, baseline, handoff and cleanup |
| Host diagnostics | `docs/system-analytics/host-diagnostics.md` | Supervisor `GET /diagnostics` snapshot policy and web freshness classes |
| Client messages | `docs/system-analytics/client-messages.md` | Root `NextIntlClientProvider` message pruning and scanner contract |
| System Analytics | `docs/system-analytics/` | Domain flows for projects, runs, HITL, executors, Flow DSL, and test database infrastructure |
| Screens Reference | `docs/screens/README.md` | User-facing screens and shared chrome |
| API Contracts | `docs/api/` | Web/supervisor OpenAPI and SSE AsyncAPI contracts |
| README (web) | `web/README.md` | HeroUI template README — replace when something to say |
| Public documentation | `site-docs/` | Published EN/RU product docs authored as Markdown; separate from internal `docs/` |
| Run Git guide | `site-docs/guides/run-git.md` | Worktree changes, publication, PRs, restoration, staged-work rescue; EN/RU |
| Agent messaging guide | `site-docs/guides/message-a-running-agent.md` | Steering, queued messages, recovery; EN/RU |
| Personal librarian guide | `site-docs/guides/personal-librarian.md` | Tasks, knowledge and agent-note confirmations, personal memory and history; EN/RU |

## AI Context Files

| File | Purpose |
| ---- | ------- |
| `AGENTS.md` | This file — structural map for AI agents and new contributors |
| `CLAUDE.md` | Root project instructions: product spine, locked architectural decisions, conventions |
| `web/CLAUDE.md` | Web/Next.js slice: stack details, scripts, structure, HeroUI conventions |
| `.ai-factory/DESCRIPTION.md` | Project specification synthesized from product docs |
| `.ai-factory/ARCHITECTURE.md` | Architecture pattern, folder structure, dependency rules, code examples |
| `.ai-factory/config.yaml` | AI Factory configuration (language, paths, git settings) |
| `.ai-factory/ROADMAP.md` | Roadmap and completed work |
| `.ai-factory/rules/base.md` | Project-wide conventions extracted from CLAUDE.md files |
| `.ai-factory/rules/frontend.md` | Web-tier rules (HeroUI, RSC, lint) |
| `.ai-factory/rules/backend.md` | Server-tier rules (supervisor, SSE, errors, concurrency) |
| `.ai-factory/rules/database.md` | Drizzle / Postgres rules |

When this file disagrees with `CLAUDE.md` or `docs/`, those win — update
this file.

## Agent Rules

- **Decompose shell commands** — run each command separately, not chained,
  so failures surface clearly and approvals stay scoped.
  - Wrong (combined): `git checkout main && git pull`
  - Right (decomposed): first `git checkout main`, then
    `git pull origin main`
- **Read `CLAUDE.md` and `web/CLAUDE.md` first** before touching any code.
  Both files encode product spine, current implementation boundaries, and
  project conventions.
- **Surgical changes only** — every changed line must trace directly to the
  user's request. Do not refactor adjacent code while you're there.
- **Throw `MaisterError` with `code`** for known domain failures. Never use
  plain `Error` for domain errors. UI branches on `code`, never on string
  matching.
- **Atomic writes to `.maister/`** — always tmp + rename via
  `atomicWriteJson`. The Flow may read mid-write otherwise.
- **No `chokidar` / `fs.watch` / polling.** State transitions are driven
  by ACP notifications (live path) plus artifact presence (recovery path);
  process exit codes feed the heartbeat-promoted crash event.
- **Agent processes live in `supervisor/`, not `web/`.** The web tier
  reaches the supervisor through `web/lib/supervisor-client.ts` only.
  ACP sessions are held live across permission HITL; designed checkpoint
  resume uses the same `acp_session_id` handle.
- **Scope labels are descriptive, not blockers** — use docs labels
  (`Implemented`, `Designed`, `Phase 2`) to explain trade-offs. Do not
  block useful work solely because an old planning note called it out of
  scope.
