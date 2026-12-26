# Architecture

> Read [`VISION.md`](VISION.md) for the product spine and
> [`decisions.md`](decisions.md) for the why behind every locked
> choice. This file is the **how**: C4 diagrams, components, and
> their contracts.

Implementation status legend: **Implemented** present in the current branch ·
**Designed** accepted contract, not yet coded · **Phase 2** later scope.

Current state: web foundation, DB schema, Flow installer/runner, executor
resolution, scheduler, `POST /api/runs`, durable run SSE, HITL response
delivery, project registration, diff/promotion routes, keep-alive
checkpoint/resume, scratch-run recovery, and the personal librarian are
implemented. The librarian uses a project-less run, its own scheduler pool,
per-owner conversation SSE, per-turn owner-bound tokens, MCP-only sessions,
and a domain-event follow-up consumer. See
[`system-analytics/librarian-conversation.md`](system-analytics/librarian-conversation.md)
and [`system-analytics/librarian-authority.md`](system-analytics/librarian-authority.md)
for the exact boundaries. GC remains designed.

## C4 Context — system and its world

The MAIster control plane talks to a relational database and assigns Runs to
a supervisor. The assigned supervisor spawns coding-agent CLIs, which connect
to their configured inference providers.

```mermaid
C4Context
    title MAIster — System Context

    Person(operator, "Operator", "Solo-technical CEO / CIO / staff engineer running several projects in parallel.")

    System(maister, "MAIster", "Control plane: portfolio, board, runs, HITL, diff review, promotion.")

    System_Ext(anthropic, "Anthropic API", "Claude Sonnet / Haiku / Opus inference. Default LLM provider.")
    System_Ext(openai, "OpenAI Codex API", "Codex (GPT-5-Codex) inference for the codex executor.")
    System_Ext(thirdparty, "Third-party LLM provider", "Anthropic-API-compatible: z.ai GLM, OpenRouter, anyscale. Configured through runner environment.")
    System_Ext(git, "Git host", "GitHub or self-hosted git remote for parent repos and Flow plugins.")
    System_Ext(fs, "Host filesystem", "Parent repos, .maister/ subtree, system Flow cache.")

    Rel(operator, maister, "Registers projects, launches tasks, reviews diffs, answers HITL", "HTTPS")
    Rel(maister, anthropic, "Claude inference", "HTTPS (via claude-agent-acp)")
    Rel(maister, openai, "Codex inference", "HTTPS (via codex-acp)")
    Rel(maister, thirdparty, "Alternative inference", "HTTPS")
    Rel(maister, git, "Clones Flow plugins, may push promoted run branches", "HTTPS / SSH")
    Rel(maister, fs, "Reads parent repos, writes .maister/ subtree", "POSIX")
```

**Personas.**

- **Operator** — primary persona. One human running several projects.
  Credentials auth + global/project RBAC are implemented (`web/lib/authz.ts`);
  still effectively single-operator (no team invites yet).
- _(Phase 2)_ Small-team member — receives HITL items via the same UI.

**External systems.**

- **Anthropic API** — default LLM. Reached by `claude-agent-acp` over
  HTTPS using `ANTHROPIC_API_KEY` (or `ANTHROPIC_AUTH_TOKEN` when
  routed).
- **OpenAI Codex API** — backing for the codex executor, reached by
  `codex-acp`.
- **Third-party LLM provider** — any Anthropic-API-compatible endpoint
  (z.ai GLM, OpenRouter, anyscale) configured per-executor via
  runner provider configuration and `executor.env`.
- **Git host** — GitHub or self-hosted. Read-only for Flow plugin
  install. Push semantics for promoted run branches are operator-controlled.
- **Host filesystem** — parent repos at `projects.repo_path`,
  per-run worktrees at `.maister/<slug>/runs/<run-id>/`, system Flow
  cache at `~/.maister/flows/<id>@<tag>/`.

## C4 Container — deployable units

MAIster ships as two long-running Node processes plus a Postgres
instance on ONE host. Repository/worktree/Git operations remain local and
shared under ADR-023 for legacy execution. The Stage C pilot uses selected
supervisors with private local workspaces. For a
`canonical_events_v1` run, Postgres is the durable owner of execution events,
read models, browser replay, prompt results, and runtime-object metadata. The
supervisor retains ACP processes and private runtime files, exposing their
content only through typed opaque-object routes. Runtime event/cost files are
not manager inputs: the private host outbox feeds canonical Postgres state.
The web tier addresses the supervisor as a registered **execution
host** with a durable identity, per-run epoch-fenced **execution assignments**,
an enveloped **command ledger**, and opaque adopted-workspace handles (Implemented —
[ADR-166](decisions.md#adr-166-local-execution-host-contract--durable-host-identity-epoch-fenced-assignments-command-ledger-opaque-adopted-workspaces);
[`system-analytics/execution-hosts.md`](system-analytics/execution-hosts.md)).

```mermaid
C4Container
    title MAIster — Container View

    Person(operator, "Operator")

    System_Boundary(maister, "MAIster") {
        Container(web, "Web tier", "Next.js 16 / React 19 / HeroUI v3", "UI + Route Handlers + server actions + Drizzle access. Bridges SSE to the browser.")
        Container(supervisor, "Supervisor daemon", "Node 24 / Fastify / pino", "Owns ACP sessions, spawns adapter binaries, heartbeat, cost accounting.")
        ContainerDb(pg, "Database", "Postgres 16", "Projects, ACP runners, flows, tasks, runs, workspaces, HITL requests.")
        Container_Boundary(adapters, "Per-session spawned adapters") {
            Container(claude_acp, "claude-agent-acp", "Node binary", "ACP adapter wrapping @anthropic-ai/claude-agent-sdk.")
            Container(codex_acp, "codex-acp", "Node binary", "ACP adapter bundling @openai/codex.")
        }
    }

    System_Ext(anthropic, "Anthropic API", "HTTPS")
    System_Ext(openai, "OpenAI Codex API", "HTTPS")
    System_Ext(thirdparty, "Third-party LLM", "Anthropic-compatible HTTPS")
    System_Ext(git, "Git host")
    System_Ext(fs, "Host filesystem")

    Rel(operator, web, "Uses", "HTTPS / SSE")
    Rel(web, pg, "Reads / writes via Drizzle", "TCP 5432")
    Rel(web, supervisor, "Session lifecycle + SSE bridge", "HTTP + SSE")
    Rel(web, fs, "git worktree add/remove/list, .maister/ atomic writes", "POSIX")
    Rel(web, git, "Clones Flow plugins on project register", "HTTPS / SSH")

    Rel(supervisor, claude_acp, "child_process.spawn", "stdio JSONL")
    Rel(supervisor, codex_acp, "child_process.spawn", "stdio JSONL")
    Rel(supervisor, fs, "Writes private step diagnostics + state.sqlite outbox", "POSIX")

    Rel(claude_acp, anthropic, "Inference", "HTTPS")
    Rel(claude_acp, thirdparty, "Inference (runner env)", "HTTPS")
    Rel(codex_acp, openai, "Inference", "HTTPS")
```

**Containers.**

| Container           | Status      | Tech                                               | Purpose                                                                                                                                                                                                                                                                                                                                                                                               |
| ------------------- | ----------- | -------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Web tier            | Implemented | Next.js 16 + React 19 + HeroUI v3 + Tailwind 4     | Route Handlers for run launch, HITL response, and durable run SSE; Drizzle access; Flow runner.                                                                                                                                                                                                                                                                                                       |
| Supervisor daemon   | Implemented | Node 24 + Fastify + pino + Zod                     | Owns ACP sessions, private runtime files, durable host outbox, heartbeat, canonical cost facts, and permission deferreds. Also the local execution host: durable identity + fences + receipts + adopted-workspace handles in private `node:sqlite`.                                                                           |
| Database            | Implemented | Postgres 16                                        | Persistent state for projects, ACP runners, flows, tasks, runs, workspaces, node attempts, HITL, canonical execution events, event consumers, prompt lifecycle, and runtime-object catalog.                                                                                                                                                                                               |
| `claude-agent-acp`  | Implemented | `@agentclientprotocol/claude-agent-acp@0.109.1`     | ACP adapter wrapping Claude Agent SDK. One process per session.                                                                                                                                                                                                                                                                                                                                       |
| `codex-acp`         | Implemented | `@agentclientprotocol/codex-acp@2.9.0`             | ACP adapter bundling Codex. One process per session.                                                                                                                                                                                                                                                                                                                                                  |
| MCP facade (`mcp/`) | Implemented | `@maister/mcp` — `@modelcontextprotocol/sdk`, Node | Standalone workspace package exposing external MCP tools as a thin REST client of `/api/v1/ext`, incl. `hitl_inbox`, `hitl_list`, and `hitl_respond` (ADR-055). Streamable-HTTP (default, remote): forwards per-request inbound bearer to the REST layer; no ambient token. stdio (local): reads `MAISTER_PROJECT_TOKEN`, then `MAISTER_ACCESS_TOKEN` as fallback. Zero DB/web coupling. See ADR-047. |

**Inter-container contracts.**

- **Web ↔ Supervisor** — HTTP + SSE.
  Contract: [`api/supervisor.openapi.yaml`](api/supervisor.openapi.yaml) (REST routes)
  - [`api/async/supervisor-sse.asyncapi.yaml`](api/async/supervisor-sse.asyncapi.yaml) (SSE event stream).
    Client: `web/lib/execution-host/` (Implemented — ADR-166: `BoundClient` per
    assignment + `HostAdminClient`; `web/lib/supervisor-client.ts` is its
    local-direct transport, importable only inside that module — lint-fenced).
- **Web ↔ Database** — Drizzle ORM over `postgres` driver.
  Contract: [`database-schema.md`](database-schema.md) + [`db/erd.md`](db/erd.md).
- **Supervisor ↔ Adapter** — stdio JSONL (Adapter binary speaks ACP
  on stdin/stdout). One child per session, spawned with
  `cwd = worktreePath` and merged env. The supervisor emits raw
  `session.line`, parsed `session.update`, `session.permission_request`,
  and terminal events.

## C4 Component — Supervisor (Implemented)

The supervisor owns process lifecycle and the ACP boundary:

```mermaid
C4Component
    title Supervisor — Component View

    Container_Boundary(supervisor, "Supervisor daemon") {
        Component(main, "main.ts", "Node entrypoint", "Fastify boot, pino logger, graceful shutdown.")
        Component(http_api, "http-api.ts + http-api/*", "Fastify routes", "POST/DELETE /sessions, asynchronous POST /sessions/:id/prompts, host outbox replay/ACK, checkpoint, permission input.")
        Component(spawn, "spawn.ts", "child_process.spawn dispatch", "Picks binary by agent, builds env, byte-frames stdout, writes an exclusive incarnation .log.")
        Component(registry, "registry.ts", "In-memory Map", "Session records + per-session event ring buffer (1000 entries).")
        Component(heartbeat, "heartbeat.ts", "Lifecycle watcher", "exit/error -> session.exited/crashed; orphan-PID detection every interval.")
        Component(cost, "cost.ts", "Stream observer", "Lenient JSON parse, emits usage.recorded to the durable host outbox.")
        Component(outbox, "runtime-event-publisher.ts", "Host outbox publisher", "Commits redacted host event before live publication.")
        Component(pending, "pending-permissions.ts", "Deferred registry", "Parks ACP permission requests until web responds or timeout fires.")
        Component(types, "types.ts", "Zod schemas + types", "StartSessionRequest, SessionEvent union, SupervisorError, httpStatusForCode.")
        Component(model_catalog, "model-catalog/", "Model resolver (ADR-076)", "ModelSource registry, ACP-probe/provider/curated sources, in-memory TTL cache, passive harvest.")
        Component(host_state, "host-state.ts + host-state/* + execution-fence.ts + command-receipts.ts + workspace-registry.ts", "Execution-host substrate (Implemented, ADR-166)", "node:sqlite state store: host identity, per-run epoch fences + eviction, command receipts, adopted-workspace handles.")
    }

    ContainerDb_Ext(fs, "Filesystem", ".maister/{slug}/runs/{runId}/")
    Container_Ext(child, "Adapter binary", "claude-agent-acp / codex-acp")
    Container_Ext(web, "Web tier", "Next.js")

    Rel(web, http_api, "REST + SSE", "HTTP")

    Rel(http_api, spawn, "spawnSession()")
    Rel(http_api, registry, "register / get / list / subscribe")
    Rel(http_api, heartbeat, "attachHeartbeat()")
    Rel(http_api, cost, "attachCost()")
    Rel(http_api, pending, "resolve/cancel permission")
    Rel(http_api, types, "Zod parse / error mapping")
    Rel(http_api, model_catalog, "resolveModelCatalog()")
    Rel(http_api, host_state, "parseCommandBody() + runCommand(): fence, receipt, resolveForSession()")
    Rel(host_state, fs, "state.sqlite under .maister/execution-host/")
    Rel(model_catalog, child, "ACP probe: initialize + session/new + teardown", "stdio JSONL")

    Rel(spawn, child, "child_process.spawn", "stdio JSONL")
    Rel(spawn, fs, "Write incarnation .log", "createWriteStream")

    Rel(heartbeat, registry, "emit terminal event")
    Rel(cost, outbox, "usage.recorded")
    Rel(outbox, fs, "state.sqlite durable outbox", "node:sqlite")

    Rel(main, http_api, "registerRoutes()")
    Rel(main, heartbeat, "startHeartbeatWatcher()")
    Rel(main, registry, "new SessionRegistry()")
```

**Component table — Supervisor.**

| Name                  | File                                                          | Purpose                                                | Responsibilities                                                                                                                                                                                                                                  | Dependencies                                                              |
| --------------------- | ------------------------------------------------------------- | ------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------- |
| `main`                | `supervisor/src/main.ts`                                      | Process entrypoint.                                    | Read env, build Fastify + pino, wire components, listen, graceful shutdown.                                                                                                                                                                       | `http-api`, `registry`, `heartbeat`.                                      |
| `http-api`            | `supervisor/src/http-api.ts` + `supervisor/src/http-api/*` | HTTP surface.                                          | Public registrar (`http-api.ts`) wiring domain route modules (`routes-*`), command runner, prompt engine, session create, diagnostics probe, context, and error mapping. | `spawn`, `registry`, `heartbeat`, `cost`, `pending-permissions`, `types`. |
| `spawn`               | `supervisor/src/spawn.ts`                                     | Process launcher.                                      | Pick binary by `executor.agent`, merge env, byte-frame stdout, write exclusive `<hostSessionId>.log`, emit `session.line` events. (Resume is NOT a spawn arg — it is the ACP `session/resume` call in `acp-client.ts`; the adapters ignore `--resume` on argv.)   | `registry` (channel constant), `types`.                                   |
| `registry`            | `supervisor/src/registry.ts`                                  | In-memory session table.                               | Register, get, list, subscribe, snapshotEvents (1000-entry ring), markIntentionalShutdown.                                                                                                                                                        | `types`.                                                                  |
| `heartbeat`           | `supervisor/src/heartbeat.ts`                                 | Lifecycle watcher.                                     | exit/error → `session.exited`/`session.crashed`, orphan-PID polling via `process.kill(pid, 0)`.                                                                                                                                                   | `registry`, `types`.                                                      |
| `cost`                | `supervisor/src/cost.ts`                                      | Cost accounting.                                       | Emits bounded `usage.recorded` facts into the durable host outbox.                                                                                                             | `registry` (channel constant), `runtime-event-publisher`.                 |
| `runtime-event-publisher` | `supervisor/src/runtime-event-publisher.ts`              | Host event durability.                                 | Commits redacted events to the SQLite outbox before publication.                                                                                                                                          | `host-state`.                                                                |
| `pending-permissions` | `supervisor/src/pending-permissions.ts`                       | Permission deferreds.                                  | Resolve or cancel ACP `requestPermission` handles by `(sessionId, requestId)`.                                                                                                                                                                    | `types`.                                                                  |
| `types`               | `supervisor/src/types.ts`                                     | Schemas + error.                                       | Zod request/event schemas, `SessionEvent` union, `SupervisorError` class, `httpStatusForCode()`.                                                                                                                                                  | `zod`.                                                                    |
| `model-catalog`       | `supervisor/src/model-catalog/*`                              | Model discovery resolver (ADR-076). **Implemented.**   | `ModelSource` registry keyed by `(adapter, provider.kind)`; ACP-probe/provider/curated sources; in-memory TTL cache; passive harvest. Serves `POST /model-catalog/resolve`; resolves `env:NAME` secrets supervisor-side only, never returns them. | `spawn` (`buildChildEnv`), `runner-provisioner`, `acp-client`, `types`.   |
| `host-state`          | `supervisor/src/host-state.ts` + `supervisor/src/host-state/*` | Execution-host state store. **Implemented — ADR-167.** | Public `openHostState` barrel (`host-state.ts`) composing `schema`, `context`, `bindings`, `fences-and-processes`, `outbox`, `pruner`, `receipts`, `runtime-files-and-objects`, `workspaces`, and `types` over `state.sqlite` (WAL). | `node:sqlite`.                                                            |
| `runtime-objects`    | `supervisor/src/runtime-objects.ts`                           | Host-private object registry.                           | Reserves, atomically seals, ranges, and tombstones bytes under the execution-host state root; public contracts expose only object IDs and verified metadata.                                                                                     | `host-state`, `runtime-event-publisher`.                                  |
| `execution-fence`     | `supervisor/src/execution-fence.ts`                           | Fence enforcement. **Implemented — ADR-166.**          | `hostKey` / `runId` / epoch / `assignmentId` rules in order; persist the high-water BEFORE execution; evict lower-epoch live sessions (`session.exited {reason: fenced}`).                                                                        | `host-state`, `registry`, `pending-permissions`, `types`.                 |
| `command-receipts`    | `supervisor/src/command-receipts.ts`                          | Idempotency receipts. **Implemented — ADR-166.**       | Replay `completed` / `rejected` receipts verbatim (`X-Maister-Command-Replayed`), join in-flight duplicates, `turn_lost` for accepted-without-in-flight (repaired at boot, before any reclamation); serves `GET /commands/:id` and the D6 `POST /commands/:id/retirement` handshake, which compacts a receipt to a tombstone rather than deleting it — receipts are never reclaimed by age.                                                              | `host-state`, `types`.                                                    |
| `workspace-prepare-api` | `supervisor/src/workspace-prepare-api.ts` + `supervisor/src/workspace-prepare/*` | Addressed workspace preparation & operations. **Implemented.** | Thin Fastify registrar wiring `admission-and-receipts`, `routes-reads`, `routes-lifecycle`, and `routes-workloads-and-outputs` with shared leaf policies (`git-policy.ts`, `workspace-paths.ts`, `runtime-object-limits.ts`). | `host-state`, `workspace-registry`, `runtime-objects`, `types`. |
| `workspace-registry`  | `supervisor/src/workspace-registry.ts` + `workspace-roots.ts` | Opaque workspace handles. **Implemented — ADR-166.**   | `POST /workspaces/adopt` validation per kind against `MAISTER_WORKSPACE_ROOTS`; `(runId, realpath)` idempotency; `resolveForSession(handle)` — the ONE path-derivation function feeding spawn, confinement, cost, and the events log.             | `host-state`, `node:fs`, `types`.                                         |

The `model-catalog` resolver (Implemented, ADR-076) is the supervisor's
model-discovery surface: `POST /model-catalog/resolve` fans a runner draft across
pluggable `ModelSource`s and caches the merged result in memory. The web tier
reaches it via `web/lib/supervisor-client.ts` `resolveModelSuggestions()`, proxied
through the admin-gated `POST /api/admin/acp-runners/model-suggestions`. See
[`system-analytics/model-catalog.md`](system-analytics/model-catalog.md).

## C4 Component — Web foundation (Implemented)

The web tier owns persistence, Flow execution, and the browser-facing routes.

```mermaid
C4Component
    title Web foundation — Component View

    Container_Boundary(web, "Web tier") {
        Component(errors, "lib/errors.ts", "MaisterError class", "Discriminated union over 11 codes. UI branches on code, never on message.")
        Component(atomic, "lib/atomic.ts", "Atomic file writer", "tmp + rename. Used for needs-input.json, input-{step}.json, etc.")
        Component(config_schema, "lib/config.schema.ts", "Zod schemas", "maister.yaml v2, flow.yaml v1, form_schema. Single source of truth for types.")
        Component(config, "lib/config.ts", "YAML loader", "Reads maister.yaml / flow.yaml, runs schema + cross-reference checks, throws MaisterError(CONFIG).")
        Component(supervisor_client, "lib/execution-host/ + lib/supervisor-client.ts", "Execution-host client (Implemented, ADR-166)", "Registrar/resolver, assignment mint, command ledger + deliverer, BoundClient per assignment; supervisor-client.ts is the local-direct transport.")
        Component(db_schema, "lib/db/schema.ts + schema/*", "Drizzle schema", "335 tables across 23 domain modules, FKs with cascade, indexes.")
        Component(db_client, "lib/db/client.ts", "Drizzle factory", "buildClient, getDb (lazy singleton), maskUrl.")
        Component(flow_runner, "lib/flows/runner.ts + graph/runner-graph.ts + graph/runner/*", "Flow runner", "Traverses graph nodes, persists attempts and gates, pauses on NeedsInput, and resumes from durable inputs.")
        Component(run_api, "app/api/runs/*", "Route Handlers", "Launch runs, durable run SSE, HITL responses.")
    }

    ContainerDb_Ext(pg, "Database", "Postgres 16")
    Container_Ext(supervisor, "Supervisor", "Fastify")
    ContainerDb_Ext(fs, "Filesystem", ".maister/ subtree")

    Rel(config, errors, "throws MaisterError(CONFIG)")
    Rel(supervisor_client, errors, "throws MaisterError(...)")
    Rel(db_client, errors, "throws MaisterError(CONFIG)")

    Rel(config, config_schema, "Zod parse")
    Rel(supervisor_client, supervisor, "REST + SSE", "HTTP")
    Rel(db_client, pg, "Drizzle queries", "TCP")
    Rel(atomic, fs, "tmp + rename", "POSIX")
    Rel(flow_runner, supervisor_client, "sessions + prompts + permission cancel")
    Rel(run_api, flow_runner, "background runFlow()")
```

**Component table — Web foundation.**

| Name                                                | File                                       | Purpose                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        | Dependencies                                                                                            |
| --------------------------------------------------- | ------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------- |
| `lib/errors`                                        | `web/lib/errors.ts`                        | `MaisterError` + `isMaisterError` type guard.                                                                                                                                                                                                                                                                                                                                                                                                                                                  | (none)                                                                                                  |
| `lib/atomic`                                        | `web/lib/atomic.ts`                        | `atomicWriteJson(path, data)` — tmp + rename.                                                                                                                                                                                                                                                                                                                                                                                                                                                  | `node:fs/promises`, `node:crypto`, `pino`.                                                              |
| `lib/config.schema`                                 | `web/lib/config.schema.ts`                 | Zod schemas for `maister.yaml` v2, `flow.yaml` v1, `form_schema`.                                                                                                                                                                                                                                                                                                                                                                                                                              | `zod`.                                                                                                  |
| `lib/config`                                        | `web/lib/config.ts`                        | `loadProjectConfig`, `loadFlowManifest`, `validateFormSchemaVersion`.                                                                                                                                                                                                                                                                                                                                                                                                                          | `lib/config.schema`, `lib/errors`, `yaml`, `pino`.                                                      |
| `lib/supervisor-client`                             | `web/lib/supervisor-client.ts`             | Local-direct wire for create, asynchronous `startPrompt`, prompt receipt, input, cancel, checkpoint, session listing, host outbox replay/ACK, and opaque runtime objects. It is transport-only behind `lib/execution-host/`.                                                                                                          | `lib/errors`, `pino`.                                                                                   |
| `lib/execution-host`                                | `web/lib/execution-host/*`                 | (Implemented — ADR-166) `registrar` (health → `execution_hosts` policy), `resolver` (30 s memo), `assignments` (`mintAssignment` in the claim tx, release), `commands` + `redact` (ledger rows), `ledger` + `deliverer` (per-kind policy table, CAS FSM, retry budgets), `adoption` (lazy `workspace.adopt` from server state), `recovery` (W1/W2/W4 + retention), `placement` (`mintPlacement` inside the claim tx; `ensureAssignment`, the Stage-A lazy mint for never-placed runs), `legacy` (`reportLegacyActiveRuns()`), `client.ts` + `client/*` (`bound-sessions`, `bound-runtime-objects`, `bound-workspace`, `host-admin`, `types`), and `transports/{wss-gateway/*,wss-read-relay/*,local-direct.ts}`. | `lib/db`, `lib/errors`, `lib/supervisor-client` (transport only), `pino`.                               |
| `lib/queries`                                       | `web/lib/queries/*`                        | Acyclic `server-only` presentation read models and DTO assemblers (agents, MCPs, platform settings, task detail, scratch run layout, `run-detail/*`, portfolio, project catalog, HITL views) invoked by App Router pages, layouts, and Server Components. | `lib/db`, `lib/authz`, domain policies.                                                                 |
| `lib/workers`                                       | `web/lib/workers/*`                        | (Implemented — ADR-176) `runtime` — the composition root for four durable workers, imported ONLY by `instrumentation-node.ts` and deliberately outside `lib/execution-host/` (every domain registry imports that package, so a registry inside it closes a load-time cycle). It composes six production `PromptOwnerRegistry`s covering all six `PROMPT_OWNER_SHAPES` kinds, asserts that key set (`CONFIG` on disagreement, and on a duplicate kind), and starts/stops prompt-owner recovery, Flow/Agent continuation and accepted-launch recovery behind four `Symbol.for` process slots. Local launch-worker qualification is recorded with the [launch contract](system-analytics/task-launch-admission.md#durable-launch-worker-implemented). `health` — the read side, with NO domain import, so the `system_sweep` summary can report worker health cycle-free. | `lib/db/client`, `lib/errors`, `lib/server-lifecycle`, six owner registries, two continuation workers, `lib/tasks/launch-worker`. |
| `lib/db/schema`                                     | `web/lib/db/schema.ts` + `web/lib/db/schema/*` | Drizzle public barrel re-exporting 23 acyclic domain modules (335 tables; no `import "server-only"` for unshimmed Drizzle CLI compatibility); see the [canonical database schema](database-schema.md) and generated [ERD](db/erd.dbml).                                                              | `drizzle-orm/pg-core`.                                                                                  |
| `lib/db/client`                                     | `web/lib/db/client.ts`                     | Drizzle client factory + lazy singleton.                                                                                                                                                                                                                                                                                                                                                                                                                                                       | `drizzle-orm`, `lib/errors`.                                                                            |
| `lib/flows/runner`                                  | `web/lib/flows/runner.ts` + `web/lib/flows/graph/runner-graph.ts` + `web/lib/flows/graph/runner/*` | Flow graph execution and resume gate (`runner-graph.ts` state machine + `runner/*` submodules for admission, attempts, capabilities, HITL, node actions, output repair, post-action, transitions, and terminal settlement). | `flows/*`, `db/schema`, `scheduler`, `execution-host` (Implemented — ADR-166; was `supervisor-client`). |
| `app/api/runs`                                      | `web/app/api/runs/route.ts`                | Launch a run from a Backlog task.                                                                                                                                                                                                                                                                                                                                                                                                                                                              | `db`, `worktree`, `scheduler`, `flows/runner`.                                                          |
| `app/api/runs/[runId]/stream`                       | `web/app/api/runs/[runId]/stream/route.ts` | Browser-facing durable run SSE replaying only manager-owned `execution_events` by run sequence.                                                                                                                                                                                                                                                                                                                       | `db`, `execution_events`.                                                               |
| `app/api/runs/[runId]/hitl/[hitlRequestId]/respond` | Route Handler                              | HITL response two-phase claim, permission delivery or atomic artifact write, runner wake-up.                                                                                                                                                                                                                                                                                                                                                                                                   | `db`, `atomic`, `execution-host` (Implemented — ADR-166; was `supervisor-client`), `flows/runner`.      |

Run workbench peek reads are owned by `web/lib/runs/peek-read-model.ts` and
`transcript-page.ts`, using the existing authorization, transcript, result and
terminal-cause projections. `peek-wake.ts` owns the shared PostgreSQL listener;
`app/api/runs/[runId]/peek/stream` supplies isolated main/selected contexts through
one workbench transport. The controlled `components/runs/run-peek-*` components
own navigation and panel presentation. See the [navigation](system-analytics/run-peek-navigation.md),
[data](system-analytics/run-peek-data.md), [HTTP](api/web.openapi.yaml) and
[SSE](api/async/web-runs.asyncapi.yaml) contracts. The canonical per-Run replay
stream remains available to its existing consumers.

## Component map — remaining pieces

These components are implemented unless the status column says otherwise:

| Component                                                    | File                                                  | Purpose                                                                                                                                                                                                                                       | Status      |
| ------------------------------------------------------------ | ----------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------- |
| `app/api/projects/route.ts`                                  | Route Handler                                         | Register projects from a local path or repo source, slug derivation, slug + repo_path uniqueness, Flow plugin install on register, owner membership.                                                                                          | Implemented |
| `lib/flows`                                                  | `web/lib/flows.ts`                                    | Flow plugin loader: `git clone --branch <tag>`, symlink into project subtree, manifest validation.                                                                                                                                            | Implemented |
| `lib/acp-runners`                                            | `web/lib/acp-runners/*`                               | Platform runner catalog + `resolveRunner()` precedence chain — owned by [`system-analytics/executors.md`](system-analytics/executors.md).                                                                                                     | Implemented |
| `lib/worktree`                                               | `web/lib/worktree.ts` + `web/lib/worktree/*`          | Public barrel + domain modules (`branches`, `delivery-history`, `diff`, `git-exec`, `lifecycle`, `preview`, `promotion`, `remotes`, `schemas`, `sync`, `tree`, `working-tree`) for `git worktree add/remove/list` and repo-scoped Git operations. | Implemented |
| `lib/scheduler`                                              | `web/lib/scheduler.ts` + `web/lib/scheduler/*`        | Global/pool/host concurrency caps (`capacity.ts`), admission (`admission.ts`), candidate selection (`promotion-candidates.ts`), transactional claim (`promotion-claim.ts`), and post-lock dispatch (`promotion-dispatch.ts`). | Implemented |
| `lib/services/runs`                                          | `web/lib/services/runs.ts` + `web/lib/services/runs/*` | Flow launch orchestration (`flow-launch-resolve`, `flow-launch-workspace`, `flow-launch-persist`, `flow-launch-dispatch`, `run-dto`, `types`). | Implemented |
| `lib/reconcile`                                              | `web/lib/reconcile.ts` + `web/lib/reconcile/*`        | Periodic reconciliation sweep (`classify`, `candidates`, `orphan-and-session-reap`, `sweep`) for crashed sessions, stale claims, and orphan trees. | Implemented |
| `lib/agents/finalization`                                    | `web/lib/agents/finalization.ts` + `web/lib/agents/finalization/*` | Canonical agent run terminalization (`context-and-evidence`, `transaction-apply`, `post-commit-cleanup`, `prepare`, `undispatched-failure`, `types`). | Implemented |
| `app/api/projects/[slug]/tasks/route.ts`                     | Route Handler                                         | Create tasks → `Backlog`.                                                                                                                                                                                                                     | Implemented |
| `app/api/runs/route.ts`                                      | Route Handler                                         | Precondition + ACP runner resolution (delegates to `lib/acp-runners/resolve`, snapshots runner identity) + worktree add + supervisor `POST /sessions`.                                                                                        | Implemented |
| `app/api/runs/[runId]/stream/route.ts`                       | Route Handler                                         | SSE bridge replaying only canonical manager events by run sequence.                                                                                                  | Implemented |
| `app/api/runs/[runId]/hitl/[hitlRequestId]/respond/route.ts` | Route Handler                                         | Two-phase HITL response, permission delivery, atomic input artifact, runner wake-up.                                                                                                                                                          | Implemented |
| `app/api/runs/[id]/activity/route.ts`                        | Route Handler                                         | Bump `keepalive_until` by 30 min while user on the page.                                                                                                                                                                                      | Implemented |
| `app/api/runs/[id]/diff/route.ts`                            | Route Handler                                         | Raw `git diff` rendered in `<pre>`.                                                                                                                                                                                                           | Implemented |
| `app/api/runs/[id]/promote/route.ts`                         | Route Handler                                         | Promote the run branch by delivery-policy mode (`merge`/`rebase_merge`/`ai_rebase_merge`/`pull_request`) — owned by [`system-analytics/workspaces.md`](system-analytics/workspaces.md) + [`branch-sync.md`](system-analytics/branch-sync.md). | Implemented |
| `app/api/scratch-runs/[runId]/recover/route.ts`              | Route Handler                                         | Recover a crashed scratch session through the stored ACP session id.                                                                                                                                                                          | Implemented |
| Projector                                                    | `web/lib/projector/artifact-projector.ts`             | Web-side. Derives tool-call evidence from ordered canonical `execution_events`; it never drives run state.                                                                            | Implemented |
| ArtifactStore                                                | `web/lib/flows/graph/artifact-store.ts`               | Web-side. CRUD + lifecycle (record / supersede / stale / fail) over the `artifact_instances` evidence index.                                                                                                                                  | Implemented |
| MCP facade                                                   | `mcp/src/tools.ts` + `mcp/src/{specs,routing}/*`      | Standalone `@maister/mcp`: domain-split external MCP tool specs and REST route resolvers for `/api/v1/ext` — owned by [`system-analytics/external-operations.md`](system-analytics/external-operations.md).                                     | Implemented |
| Cross-project HITL inbox                                     | `web/lib/queries/portfolio.ts` + `app/(app)/page.tsx` | Portfolio block listing pending HITL across visible projects (ADR-057) — behavior owned by [`system-analytics/hitl.md`](system-analytics/hitl.md).                                                                                            | Implemented |
| Project Brain                                                | `web/lib/brain/*`                                     | Owned + indexed memory tiers with recall/retain MCP tools (ADR-122/127/128; own migration lineage) — owned by [`system-analytics/project-brain.md`](system-analytics/project-brain.md).                                                       | Implemented |
| Company Brain                                                | `web/lib/brain/knowledge-records.ts` + `web/lib/company/grants.ts` | Company- and project-owned knowledge records with immutable revisions, evidence witnesses, proposal review, separate confirmation and explicit company grants (ADR-202) — owned by [`system-analytics/company-brain.md`](system-analytics/company-brain.md). | Implemented |
| Specialist assignments                                       | `web/lib/specialist-assignments/*`                    | Durable company/project assignments to specialists and coordinator Flows over the existing Run, session and Inbox ledgers (ADR-203) — owned by [`system-analytics/specialist-assignments.md`](system-analytics/specialist-assignments.md). | Implemented |
| Stand operations                                             | `web/lib/stand-operations/*` + `stand-connector/src/main.ts` | Reviewed stand targets, exact restart intents, effect reconciliation and independent verification; `stand-connector` is the Linux/systemd target helper reached over mTLS (ADR-205) — owned by [`system-analytics/stand-maintenance.md`](system-analytics/stand-maintenance.md). | Implemented |

## Dependency rules

Enforced automatically where noted via ESLint (`web/eslint.config.mjs`,
`supervisor/eslint.config.mjs`, `mcp/eslint.config.mjs`), production client
builds, and source-sensitive unit guards; remaining invariants are checked by
review:

1. **`web/lib/` is server-only by default.** Server modules in `web/lib/` import
   `"server-only"` at the top, except explicitly client-safe modules
   (`web/lib/errors-core.ts`, pure shared schemas/types) and
   `web/lib/db/schema.ts` + `web/lib/db/schema/*` (which intentionally omit
   `"server-only"` for unshimmed Drizzle CLI compatibility). No Client Component
   may import server-only modules or DB/filesystem/secret boundaries from `lib/`.
2. **`supervisor/src/` may not import from `web/`.** They are separate
   workspaces; the only contract is the HTTP+SSE wire.
3. **`MaisterError` is thrown at the boundary, not above.** Validate
   user input, external APIs, subprocess exits, file reads. Trust
   internal invariants (no defensive `MaisterError` on impossible
   states).
4. **No `chokidar` / `fs.watch` / polling for state transitions.**
   Live path: supervisor ACP notifications → SSE. Recovery path:
   supervisor heartbeat + reconcile on startup.
5. **Postgres is the only database backend.** `drizzle-orm/pg-core` defines the
   schema and `DB_URL` must use `postgres://` or `postgresql://`.
6. **No re-exports of `pino` / `zod` / `yaml`.** Components import from
   the dep directly.
7. **Presentation modules stay free of direct database queries.** Next.js
   pages, layouts, Server Components, and route actions delegate queries and
   mutations to typed `server-only` modules in `web/lib/queries/` or the
   owning domain under `web/lib/`. In `app/(app)/**` and `components/**`,
   `web/eslint.config.mjs` prohibits Drizzle imports and allows only type
   imports from the schema barrel and its domain modules. The same rule
   applies to relative imports and aliases. Only 39 named App Router files
   may forward `getDb()`. New siblings inherit the restriction.
8. **Acyclic module boundaries.** ESLint checks `runtime/` and `supervisor/src/`
   with the same uncapped `import-x/no-cycle` rule. Run
   `pnpm --filter @maister/supervisor exec eslint --quiet . ../runtime` to
   cover both. The Web rule checks the WSS gateway and selected launch paths
   without a depth cap. MCP sources, Web queries and selected transport,
   receipt and policy modules use a depth of eight. Outer dispatchers,
   including the execution-host client facade and bound clients, prohibit
   static cycles while allowing lazy dispatch. The exact scopes live in
   [root](../eslint.config.mjs), [supervisor](../supervisor/eslint.config.mjs),
   [MCP](../mcp/eslint.config.mjs) and [Web](../web/eslint.config.mjs) configs.

## Data flow — Launch to Review (Implemented)

`POST /api/runs` creates the workspace and DB rows. `runFlow()` owns step
execution and moves the run to `Review` on success.

```mermaid
sequenceDiagram
    actor U as Operator
    participant W as Web tier
    participant DB as Postgres
    participant FS as Filesystem
    participant S as Supervisor
    participant A as Adapter (claude-agent-acp)
    participant LLM as Anthropic API

    U->>W: Click Launch on Backlog task
    W->>DB: Load project, task, platform runners, flow row + manifest
    W->>W: resolveRunner() — precedence chain → {runnerId, runnerResolutionTier}
    W->>FS: git worktree add under worktree root
    W->>DB: Insert workspace + run(status=Pending), task -> InFlight
    W->>DB: tryStartRun claims a concurrency slot
    W->>W: runFlow(runId) in background
    W->>S: POST /sessions { runId, projectSlug, worktreePath, stepId, executor }
    S->>A: spawn claude-agent-acp with merged runner environment
    A-->>S: spawn event fires
    S-->>W: 201 { sessionId, pid, acpSessionId }
    W->>DB: run_sessions.acp_session_id = acpSessionId

    A->>LLM: Inference call
    LLM-->>A: Streamed response
    A-->>S: stdout JSONL (one line per ACP event)
    S->>FS: Write exclusive {hostSessionId}.log
    S->>FS: Append private incarnation log and commit state.sqlite outbox event
    S-->>W: manager consumes durable runtime-events / ACK

    Note over U,W: Browser streams GET /api/runs/{runId}/stream<br/>from manager Postgres events with Last-Event-ID

    A->>A: exit 0 on step complete
    A-->>S: child exit event
    S->>S: heartbeat updates record.status=exited
    S-->>W: SSE session.exited (terminal)
    W->>DB: mark step succeeded, continue Flow
    W->>DB: runs.status=Review, ended_at=now
```

## Data flow — HITL keep-alive + resume (Implemented)

Permission HITL, form/human rows, atomic response artifacts, and runner-owned
resume from `NeedsInput` are implemented. Keep-alive checkpoint to
`NeedsInputIdle` is implemented through the web sweeper and supervisor
checkpoint endpoint.

```mermaid
stateDiagram-v2
    [*] --> Running

    Running --> NeedsInput: agent emits session/request_permission<br/>or writes needs-input.json
    NeedsInput --> NeedsInput: user activity on run page<br/>bumps keepalive_until +30min
    NeedsInput --> NeedsInputIdle: now > keepalive_until<br/>(graceful checkpoint, agent exits)
    NeedsInput --> Running: user submits input<br/>(supervisor delivers via ACP)
    NeedsInputIdle --> Running: user submits input<br/>(respawn + session/resume)
    NeedsInputIdle --> Abandoned: 24h elapsed<br/>without response

    Running --> Review: agent exits 0
    Running --> Crashed: agent exits non-zero<br/>or heartbeat dead

    Crashed --> Running: user clicks Recover<br/>(graph re-entry at the crashed node,<br/>resuming that node's acp_session_id)
    Crashed --> WaitingOnChildren: user clicks Recover<br/>on a coordinator whose children are unsettled
    Crashed --> Abandoned: user clicks Discard

    Review --> Done: user clicks Promote<br/>(local merge succeeds)
    Review --> Review: conflict on local promotion<br/>(stays in Review)

    Done --> [*]
    Abandoned --> [*]
```

## Deployment

The default deployment runs `web` and `supervisor` on one host and uses Docker
Compose only for Postgres. `compose.yml` defines the local Postgres service;
`compose.production.yml` is the hardened production overlay. The shared
host filesystem is required for legacy workspaces (ADR-023; documented as a Stage-A limitation by
ADR-166): both processes resolve `.maister/` from the same
`MAISTER_RUNTIME_ROOT`, the supervisor keeps its execution-host state under
`<runtimeRoot>/.maister/execution-host/`, and its `MAISTER_WORKSPACE_ROOTS`
must mirror the web tier's worktrees / local-packages roots.

```mermaid
flowchart LR
    subgraph host[Single host]
        web[web<br/>Next.js<br/>:3000<br/>host process]
        supervisor[supervisor<br/>Fastify<br/>:7777<br/>host process]
        subgraph compose[docker compose]
            pg[(postgres<br/>:5432)]
        end
        fs[(Host filesystem<br/>parent repos<br/>.maister/<br/>~/.maister/flows/)]
    end

    browser[Operator's browser] -->|HTTPS / SSE| web
    web -->|HTTP + SSE| supervisor
    web -->|TCP| pg
    web -->|POSIX| fs
    supervisor -->|POSIX| fs
    supervisor -->|child_process.spawn| adapter[claude-agent-acp<br/>codex-acp]
    adapter -->|HTTPS| llm[(Anthropic / OpenAI /<br/>third-party LLM)]
```

The supervisor is addressed as a registered execution host
(`execution_hosts`, `kind='local_direct'`); `MAISTER_SUPERVISOR_URL` is
transport configuration read at call time by the local-direct transport,
never stored. The HTTP+SSE wire is described in
[`api/supervisor.openapi.yaml`](api/supervisor.openapi.yaml). Stage C lets the
owning supervisor prepare and operate addressed workspaces in the [selected
supervisor pilot](deployment.md#selected-supervisor-local-pilot). The two-supervisor
fixture is locally qualified. The physical two-host gate remains open.
Stage B uses the host outbox and opaque APIs for runtime data (ADR-167).

## Typed Plan-review artifact boundary (Implemented — ADR-137)

The graph runner, not ACP or the browser, captures and validates the confined
plan document and `plan-review.json` outputs. It persists immutable artifact
instances before one atomic parent/child HITL creation transaction. A final
decision uses the normal graph input artifact and `runFlow()` recovery path;
it does not add a supervisor protocol or a run status. Cross-tier events expose
only IDs, counts, and state, never plan or answer bodies.

## Where to read next

- Implemented operational lifecycle events: [`api/async/operational-lifecycle.asyncapi.yaml`](api/async/operational-lifecycle.asyncapi.yaml), with semantics in [`system-analytics/operational-agent-lifecycle.md`](system-analytics/operational-agent-lifecycle.md).
- API contracts: [`api/supervisor.openapi.yaml`](api/supervisor.openapi.yaml),
  [`api/async/supervisor-sse.asyncapi.yaml`](api/async/supervisor-sse.asyncapi.yaml).
- Database: [`db/erd.md`](db/erd.md), [`database-schema.md`](database-schema.md).
- Why each piece is shaped this way: [`decisions.md`](decisions.md).
- Per-domain process flows, state machines, edge cases:
  [`system-analytics/`](system-analytics/).
- Local dev: [`getting-started.md`](getting-started.md).
- Supervisor prose reference: [`supervisor.md`](supervisor.md).
