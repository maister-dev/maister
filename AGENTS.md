# MAIster repository guide

MAIster is a self-hosted workspace where product and engineering teams run
versioned Flows and agents across private projects. Start with the [product
overview](README.md).

## Before editing

- Read the [root operating contract](CLAUDE.md) and [web conventions](web/CLAUDE.md)
  before changing code. For work under `web/`, also read [web/AGENTS.md](web/AGENTS.md).
- For engineering documentation, follow [docs/CLAUDE.md](docs/CLAUDE.md).
  Public documentation has a separate audience and [authoring guide](site-docs/AGENTS.md).
- Keep each change scoped to the request. Run shell commands separately so
  failures and approvals identify the operation. Use the package scripts for
  validation and the [contributing guide](CONTRIBUTING.md) for test prerequisites.
- Check implementation claims against source and tests. Consult the current
  domain contract and its decisions when behavior and guidance disagree.
  `Implemented`, `Designed`, and `Phase 2` describe status. Historical plans
  record the reasoning at the time.

## Workspace

The [pnpm workspace manifest](pnpm-workspace.yaml) lists the packages. Each
package manifest owns its scripts and dependencies. The [root package
manifest](package.json) owns shared validation commands and the supported
server Node ranges. The stand connector has its own Node engine requirement.

| Package | Responsibility |
| --- | --- |
| [web](web/) | Next.js control plane, Route Handlers, server actions, Postgres state, scheduler and SSE replay. The signed-in app lives in `web/app/(app)/`. |
| [supervisor](supervisor/) | Fastify execution host. Owns ACP processes, durable command receipts, event outbox, runtime objects and host-owned workspaces. |
| [mcp](mcp/) | Serves MCP clients over stdio or Streamable HTTP and calls the web operations API with scoped credentials. |
| [stand-connector](stand-connector/) | Linux/systemd helper for reviewed stand targets, bounded operations and a durable receipt journal. |
| [site](site/) | Localized product website. |
| [site-docs](site-docs/) | Mintlify public EN/RU user, operator and integration guides. |

Shared wire types, schemas and runtime helpers live in [runtime/](runtime/).
Deployment files are under [deploy/](deploy/). The [default Compose
file](compose.yml) runs the development database. See the [deployment
guide](docs/deployment.md) for service layout and selected-supervisor setup.

## Find the owner

| When changing | Start here |
| --- | --- |
| Flow grammar, node execution or package pins | [Manifest parser](web/lib/flows/manifest-parser.ts), [runner](web/lib/flows/runner.ts) ([graph runner](web/lib/flows/graph/runner-graph.ts) & [runner modules](web/lib/flows/graph/runner/)), [packages](web/lib/packages/) and [Flow DSL](docs/flow-dsl.md) |
| Run admission, continuations, host commands or event projection | [Scheduler](web/lib/scheduler.ts) ([modules](web/lib/scheduler/)), [Flow launch](web/lib/services/runs.ts) ([modules](web/lib/services/runs/)), [reconcile](web/lib/reconcile.ts) ([modules](web/lib/reconcile/)), [workers](web/lib/workers/), [execution-host boundary](web/lib/execution-host/) ([client](web/lib/execution-host/client/), [WSS transports](web/lib/execution-host/transports/)) and [host contract](docs/system-analytics/execution-hosts.md) |
| Host behavior, ACP adapters or readiness | [Supervisor entry](supervisor/src/main.ts), [HTTP routes](supervisor/src/http-api.ts) ([registrars](supervisor/src/http-api/)), [workspace prepare API](supervisor/src/workspace-prepare-api.ts) ([registrars](supervisor/src/workspace-prepare/)), [host store](supervisor/src/host-state.ts) ([modules](supervisor/src/host-state/)), [adapter registry](supervisor/src/adapter-registry.ts) and [supervisor reference](docs/supervisor.md) |
| Task admission, agents, specialist assignments or results | [Tasks](web/lib/tasks/), [agents](web/lib/agents/) ([finalization](web/lib/agents/finalization/)), [HITL](web/lib/services/hitl.ts) ([handlers](web/lib/services/hitl/)), [assignment store](web/lib/specialist-assignments/store.ts) and [result ledger](web/lib/run-results/) |
| Worktrees, promotion, scratch or workbench lifecycle | [Worktree](web/lib/worktree.ts) ([modules](web/lib/worktree/)), [promotion](web/lib/runs/promote.ts) ([modules](web/lib/runs/promote/)), [scratch runs](web/lib/scratch-runs/service.ts) ([modules](web/lib/scratch-runs/)) and [workbench lifecycle](web/lib/workbench-lifecycle/) |
| Knowledge, access or cross-project coordination | [Brain](web/lib/brain/), [company authority](web/lib/company/), [Librarian](web/lib/librarian/) and [Spaces](web/lib/spaces/) |
| Memory retrieval, injection and disclosure | [Search and ranking](web/lib/brain/hybrid-search.ts), [ambient context](web/lib/brain/ambient-context.ts) and [viewer-authorized snapshot reads](web/lib/brain/injected-memory-read.ts) |
| Sign-in, identity providers or federated logout | [Authentication](web/lib/auth/), [identity and access](docs/system-analytics/identity-access.md) and [federation contract](docs/system-analytics/oidc-federation.md) |
| Database changes | [Drizzle schema](web/lib/db/schema.ts) ([domain modules](web/lib/db/schema/)), [migration guide](web/lib/db/README.md) and [data model index](docs/db/README.md) |
| User surfaces, server read models or API contracts | [Server queries](web/lib/queries/), [MCP specs & routing](mcp/src/tools.ts) ([specs](mcp/src/specs/), [routing](mcp/src/routing/)), [screen index](docs/screens/README.md), [domain index](docs/system-analytics/README.md) and [API schemas](docs/api/) |

## AI Factory

The [installation registry](.ai-factory.json) records managed skills and
agent files. Keep project-specific behavior for built-in skills in
[skill-context](.ai-factory/skill-context/). The [configuration](.ai-factory/config.yaml)
names the active [project and area rules](.ai-factory/rules/) and artifact paths.
The [engineering record](.ai-factory/README.md) explains plans, patches and
evolutions. Use the [roadmap](.ai-factory/ROADMAP.md) for milestone sequencing.

### Calling skills and commands

Use the bare skill name in shared instructions. When giving the user a command
to enter in chat, use the spelling for their harness.

| Development harness | Example | Project installation |
| --- | --- | --- |
| Claude Code | `/aif-plan --list` | [Claude skills](.claude/skills/) |
| Codex CLI | `$aif-plan --list` | [Codex CLI skills](.codex/skills/) |
| Codex App | `$aif-plan --list` | [Codex App skills](.agents/skills/) |

In Codex, `$generate-claudemd` bootstraps an `AGENTS.md` when the
[Codex helper](.agents/skills/generate-claudemd/SKILL.md) is available.
The [Claude helper](.claude/skills/generate-claudemd/SKILL.md) generates
`CLAUDE.md` and is marked `user-invocable: false`.

In portable MAIster Flow prompts, use `@skill:aif-plan` within its package
or `@skill:aif:aif-plan` to select it from package `aif` when available.
MAIster renders that [package skill](docs/system-analytics/packages.md#member-names)
as `$aif-s-aif-plan` for Codex and `/aif-s-aif-plan` for slash-based
adapters. For a command advertised by a live
ACP session, use its advertised spelling. For terminal commands, give the
actual package script, such as `pnpm validate:docs:all`.
[Skill rendering](web/lib/capabilities/token-normalizer.ts) · [Adapter catalog](web/lib/acp-runners/adapter-support.ts) · [Live commands](web/lib/capabilities/running-catalog.ts)
