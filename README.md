# MAIster

> A self-hosted workspace for product, engineering, and AI agents across private
> repositories and multi-host supervisors, running on your own infrastructure.

[Website (EN)](https://imaister.dev/en) · [Сайт (RU)](https://imaister.dev/ru) ·
[Public documentation](https://docs.imaister.dev) · [Документация на русском](https://docs.imaister.dev/ru) ·
[Getting started](docs/getting-started.md) ·
[Architecture](docs/architecture.md) ·
[Releasing](RELEASING.md)

> **Status: beta until v1.0** — the beta ends with full multi-host support.
> Versioning and release mechanics are described in [RELEASING.md](RELEASING.md).

Engineers assemble repeatable delivery pipelines (**Flows**) and assign different
harnesses and models per step. Product owners and PMs switch to **Product view**
over the same projects to track progress, preview versioned artifacts, and run
multi-project **Spaces** with a Space Librarian, initiative outcome reviews, and
coordinated releases. Solo engineers can start in familiar chat mode via
**Scratch Runs** (`Cmd/Ctrl+K`) and their **Personal Librarian**, then turn
repeating tasks into pinned Flows whenever they want automated checks.

## The 60-second model

```text
Space / Project → version-pinned Flow (or Scratch chat) → host-owned worktree
                → mixed ACP agents & models → human input + evidence gates
                → review → PR, published branch, local merge, or coordinated Space release
```

- **Two views, one source of truth:** switch between **Engineering** and
  **Product** views over the same projects, tasks, Runs, and permissions, and
  group multiple repositories into **Spaces**.
- **Solo chat or full pipelines:** work in conversational **Scratch Runs** and
  your **Personal Librarian**, or pin versioned Flow packages with gates,
  bounded rework, consensus, and orchestration.
- **Fast package assembly:** import skills from `skills.sh` or approved GitHub
  repos and servers from the official MCP Registry inside **Flow Studio**,
  review commits and SHA-256 digests, and scope capabilities per session.
- **Distributed multi-host execution:** connect one or more supervisor hosts per
  project. Each supervisor owns its Git worktrees, MCP cache, and local
  environment, so separate hosts can run with different model API keys or agent
  subscriptions.
- **Evidence before delivery:** validate typed artifacts, checks, human review,
  and 2x2 Space compatibility matrices before work ships.

Teams can also assign work outside a repository, for example to a
[company specialist responding to an incoming event](site-docs/guides/company-specialist-webhooks.md).
Cloud execution nodes are planned.

## What is here

| Area           | Purpose                                                                 |
| -------------- | ----------------------------------------------------------------------- |
| `web/`         | Next.js control plane, Postgres state, boards, review, and promotion    |
| `supervisor/`  | Fastify daemon that owns ACP sessions and agent processes               |
| `mcp/`         | MCP facade for governed agent access to MAIster operations              |
| `stand-connector/` | Linux/systemd helper for governed stand diagnosis and restarts      |
| `site/`        | EN/RU product website published at [imaister.dev](https://imaister.dev) |
| `site-docs/`   | EN/RU public product documentation                                      |
| `docs/`        | Engineering contracts, architecture, APIs, and operating details        |
| `.ai-factory/` | Plans, adversarial reviews, ADR context, and the design record          |

The web tier and supervisor run as separate Node processes and communicate
over HTTP and server-sent events. The default deployment runs both on one host.
When launching a Flow from the board, a project member can choose a host
configured for that project. Its supervisor prepares the worktree and handles Git publication
and checkpoint recovery there. PostgreSQL stores durable control plane state.
External ACP adapters remain the agent runtimes. [Deployment guide](docs/deployment.md#selected-supervisor-local-pilot)

## Quick start

Prerequisites: Node 24, pnpm, Git, Docker with Compose, and a coding agent
signed in on this host (Claude Code, Codex, Gemini CLI, OpenCode, or MiMo).
Only Postgres runs in Docker; the web tier and the supervisor run on the host
because they spawn agent CLIs and work on local git repositories. Linux and
macOS are supported; on Windows run everything inside WSL2 with Docker
Desktop's WSL integration.

One command clones the repository, installs dependencies, writes the env files
with a generated `AUTH_SECRET`, starts Postgres, applies the migrations, and
builds the MCP facade:

```bash
curl -fsSL https://imaister.dev/quickstart.sh | bash
```

The script is [`scripts/quickstart.sh`](scripts/quickstart.sh). Read it first if
you prefer, then run `./scripts/quickstart.sh` from a checkout; it never
overwrites an existing env file and is safe to repeat. Then start both host
processes:

```bash
cd maister
pnpm dev        # supervisor on :7777, web on :3000
```

Open `http://localhost:3000/login` and sign in as `admin@maister.local` with
the password `maister-admin`; the first login asks for a new one. Before the
first Run, open **Settings → ACP runners**: on a fresh install the first visit
registers a native runner for each adapter found on the host (for example
`claude-code`); wait for **Ready**. Then
add a repository under **Projects → Add project** (a manifest that names a
`default_runner` needs that runner **Ready** first).

<details>
<summary>The same steps by hand</summary>

```bash
git clone https://github.com/maister-dev/maister.git
cd maister
pnpm install --frozen-lockfile

cp .env.example .env
cp web/.env.sample web/.env.local
cp supervisor/.env.sample supervisor/.env

# Put the output in AUTH_SECRET in web/.env.local before starting the web tier.
openssl rand -base64 33

docker compose up -d --wait postgres
pnpm --filter maister-web db:migrate
pnpm --filter maister-web db:migrate:brain
pnpm --filter @maister/mcp build
```

Then run the two processes in separate terminals:

```bash
pnpm --filter @maister/supervisor dev    # http://localhost:7777
pnpm --filter maister-web dev            # http://localhost:3000
```

</details>

The complete setup, adapter requirements, database workflow, and first-run
checks are in [Getting Started](docs/getting-started.md).

## Project status

MAIster is under active development and is already dogfooded for governed agent
delivery. It is suitable for evaluation and self-hosted experimentation, not a
turnkey production platform. Current productization gaps include stronger
process/container isolation, OIDC/SSO/MFA and organization administration,
automated backup/restore drills, notification routing, and broader end-to-end
qualification. See the [Product View](docs/PRODUCT_VIEW.md) for current scope.

## Coding agents

MAIster drives coding agents through the
[Agent Client Protocol (ACP)](https://agentclientprotocol.com) and its
vendor-neutral [SDK](https://github.com/agentclientprotocol/agent-client-protocol).
The supervisor spawns one adapter process per session and enforces
capabilities at that boundary.

| Agent                                                     | ACP adapter                                                                 | Status                                          |
| --------------------------------------------------------- | --------------------------------------------------------------------------- | ----------------------------------------------- |
| [Claude Code](https://claude.com/product/claude-code)     | [claude-agent-acp](https://github.com/agentclientprotocol/claude-agent-acp) | Ready by default                                |
| [Codex](https://github.com/openai/codex)                  | [codex-acp](https://github.com/agentclientprotocol/codex-acp)               | Ready by default                                |
| [Gemini CLI](https://github.com/google-gemini/gemini-cli) | built in (`gemini --acp`)                                                   | Gated by adapter diagnostics and smoke evidence |
| [OpenCode](https://github.com/anomalyco/opencode)         | built in (`opencode acp`)                                                   | Gated by adapter diagnostics and smoke evidence |
| [MiMo Code](https://github.com/XiaomiMiMo/MiMo-Code)      | built in (`mimo acp`)                                                       | Gated by adapter diagnostics and smoke evidence |

Agents run with the authentication configured on each execution host, including
subscription-backed sessions. Because every supervisor reads its own local
environment and CLI logins, different connected hosts can use different model
API keys or agent subscriptions. API providers such as Anthropic, OpenAI,
Google, OpenRouter, and compatible gateways are runner configuration, with
secrets referenced by environment variable name only, and one Flow can mix
different harnesses and models across steps.

## Packages and the methods behind them

Ready-made Flow packages live in
[maister-plugins](https://github.com/maister-dev/maister-plugins). Each package
is pinned by its own git tag and installs from **Settings → Package sources**.

| Package                                                                         | Built on                                                                                                                                                                                                            |
| ------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `aif`                                                                           | [AI Factory](https://github.com/lee-to/ai-factory): spec-driven delivery Flows (dev, bugfix, evolve, roadmap, init, loop, qa) with the vendored skills and agents                                                   |
| `pstack`                                                                        | [pstack](https://github.com/cursor/plugins/tree/main/pstack): evidence-first engineering Flows with typed result profiles and an Evaluation Method                                                                  |
| `superpowers`                                                                   | [Superpowers](https://github.com/obra/superpowers): governed Flows with structured design, verification, and review handoffs                                                                                        |
| `openspec`                                                                      | [OpenSpec](https://github.com/Fission-AI/OpenSpec): spec-driven change Flows with typed change and review handoffs                                                                                                  |
| `spec-kit`                                                                      | [Spec Kit](https://github.com/github/spec-kit): Spec-Driven Development Flows                                                                                                                                       |
| `bmad-bmm`                                                                      | [BMAD Method](https://github.com/bmad-code-org/BMAD-METHOD): planning and build Flows, upstream skills, and platform agents                                                                                         |
| `bmad-tea`                                                                      | [BMAD Test Architect](https://github.com/bmad-code-org/bmad-method-test-architecture-enterprise): quality Flows and the Murat agent                                                                                 |
| `bmad-cis`                                                                      | [BMAD Creative Intelligence Suite](https://github.com/bmad-code-org/bmad-module-creative-intelligence-suite): a governed discovery Flow and creative agents                                                         |
| `core`, `core-java`, `core-react`, `core-pg`, `core-skill-authoring`, `env-e2e` | First-party MAIster packages: triage, Project Brain, and evaluation agents; stack skills for Java, React, and PostgreSQL; skill authoring; an ephemeral docker-compose end-to-end environment as readiness evidence |

## Documentation

| Start here                                          | What it answers                                  |
| --------------------------------------------------- | ------------------------------------------------ |
| [Public docs](https://docs.imaister.dev)            | How to understand and operate MAIster            |
| [Getting Started](docs/getting-started.md)          | How to install, configure, and run locally       |
| [Personal librarian](docs/librarian.md)             | Conversation, task routing, privacy and setup    |
| [Configuration](docs/configuration.md)              | Environment, `maister.yaml`, and Flow contracts  |
| [Architecture](docs/architecture.md)                | Process boundaries and data flows                |
| [System analytics](docs/system-analytics/README.md) | Domain behavior and state machines               |
| [API contracts](docs/api/)                          | Web, supervisor, external API, and event schemas |

MAIster is built with [AI Factory](https://github.com/lee-to/ai-factory), and
the repository deliberately keeps that engineering record in
[`.ai-factory/`](.ai-factory/): implementation plans, reviews, and the reasoning
that shaped the current architecture. The same method ships as the `aif`
package above.

## Contributing and security

Contributions are welcome. Start with [CONTRIBUTING.md](CONTRIBUTING.md), follow
the [Code of Conduct](CODE_OF_CONDUCT.md), and use the private route described
in [SECURITY.md](SECURITY.md) for vulnerabilities. Please do not open public
security issues.

## License

MAIster is available under the [MIT License](LICENSE).
