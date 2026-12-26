# CLAUDE.md — MAIster

MAIster runs reproducible delivery processes over private code. A project owns
one repository. Spaces coordinate work and review across projects under
explicit Space membership and each source's current access policy. Company
specialists can operate under explicit company grants with no repository
workspace. See the [product vision](docs/VISION.md), [Spaces contract](docs/system-analytics/multi-project-spaces.md)
and [specialist runtime](docs/system-analytics/specialist-runtime.md).

The [repository guide](AGENTS.md) maps code and scoped instructions. Use its
[harness-specific examples](AGENTS.md#calling-skills-and-commands) when giving
a skill invocation to a contributor.
[Architecture](docs/architecture.md) describes the topology, the
[ADR index](docs/decisions.md) records locked decisions, and the
[domain index](docs/system-analytics/README.md) leads to behavior and
acceptance criteria. Use the source and tests to establish implemented
behavior. Update the owning contract when changing it.

## Stack and development

Use pnpm and strict TypeScript. Web uses Next.js App Router, React, HeroUI,
Tailwind, and Drizzle over PostgreSQL. The supervisor uses Fastify and
hosts external ACP adapters. Refer to each package manifest and the lockfile
for exact versions. The root [Node runtime guard](runtime/node-version.ts)
covers the web and supervisor, while the [stand connector manifest](stand-connector/package.json)
specifies its own supported range.

## How to run

Follow [Getting Started](docs/getting-started.md) for environment files,
adapter setup, both migration lineages and seed data. From a configured
checkout, `docker compose up -d postgres` starts the development database
and `pnpm dev` starts web and supervisor. Use the package scripts so shared
hosts honor the concurrent-check budget. Match the validation lane to the
claim. See [test infrastructure](docs/system-analytics/test-infrastructure.md)
and [contributor validation](CONTRIBUTING.md#validate).

## Architectural decisions

### 1. ACP-driven execution with hybrid HITL

The supervisor owns agent processes and live permission requests. Drive live
Run transitions from ACP notifications and durable commands. Filesystem
watchers and polling loops must never drive these transitions. Recovery reads
persisted receipts, checkpoints and artifacts. The response route records the
human's answer and delivers or schedules it. The driver owns the transition
back to `Running`.

Web owns the sliding HITL keep-alive deadline (30 minutes by default). The
host's absolute permission deadline performs graceful teardown. Resume a
checkpointed session using the original ACP handle and the adapter's supported
protocol operation. See [HITL delivery and recovery](docs/system-analytics/hitl.md).

### 2. Durable execution-host event and runtime-data plane

Web domain code addresses hosts through `web/lib/execution-host/`. Use its
assignment-bound client for Run commands and its admin client for host-level
operations. The isolated `web/lib/supervisor-client.ts` implements the wire
transport. Persist a stable command ID and current assignment fence before
delivery. A fenced driver yields ownership. Prompt delivery also requires a
durable owner so recovery can settle its outcome. Retire command evidence
through the two-sided receipt protocol. See [execution hosts](docs/system-analytics/execution-hosts.md).

The host commits redacted, sequence-numbered events to its private SQLite
outbox before publishing. Web ingests into canonical Postgres state and
replays SSE from the recorded cursor. Use the auditable skip ledger for
permanently unresolvable events such as an unknown Run. Read runtime bytes
through authorized opaque object handles. Raw logs and runtime paths stay on
the owning host. See the [event plane](docs/system-analytics/execution-event-plane.md)
and [runtime objects](docs/system-analytics/execution-runtime-objects.md).

### 3. Typed error taxonomy

Raise `MaisterError` with a discriminated `code` for known domain failures.
Branch on the code and structured details. Preserve the cause and keep
secrets out of logs, browser events and user-facing messages. The shared
type lives in [runtime/maister-error.ts](runtime/maister-error.ts). For client
copy and status handling, use the [error taxonomy](docs/error-taxonomy.md).

### 4. Concurrency cap

Route admission through the existing scheduler. It serializes capacity claims
across projects and accounts for separate Flow/scratch, agent and Librarian
pools, plus selected-host capacity where applicable. Preserve each entry
point's queue or refusal behavior. Resuming parked work must reacquire both its
pool slot and per-host slot reservation (`HPL-02`).
See the [scheduler](web/lib/scheduler.ts) ([modules](web/lib/scheduler/)) and
[admission contract](docs/system-analytics/task-launch-admission.md).

### 5. Platform ACP runners

Resolve runners through the [runner resolver](web/lib/acp-runners/resolve.ts).
The project default precedes the platform default where that chain applies.
Keep the launch-time runner snapshot for execution and recovery. An adapter's
registry entry defines its binary and protocol strategy. Host diagnostics and
the required smoke evidence determine which capabilities can run. Store
provider secrets as environment references. See [ACP runners](docs/system-analytics/acp-runners.md).

### 6. Flow packages and typed-node graphs

The executable Flow DSL uses typed `nodes[]`, named transitions, bounded
rework and a `node_attempts` execution ledger. Preserve revision pins,
declared capability trust and engine compatibility at install, enablement and
launch. A published Studio draft enters the package installation, trust and
enablement path before it can execute. Reviewed catalog imports,
assigned-host execution approval and capability materialization each have
their own authority check. See the [Flow DSL](docs/flow-dsl.md), [engine
version](web/lib/flows/engine-version.ts) and [package lifecycle](docs/system-analytics/flow-packages.md).

### 7. Workspace lifecycle

Legacy project worktrees share local paths. For addressed execution, reserve
the Run, assignment and preparation intent before checkout. The selected
supervisor owns physical preparation, Git and runtime bytes. Recovery uses
the recorded host, epoch and generation. A stale heartbeat or expired claim
alone cannot establish that a process has stopped or a worktree is safe to
remove. For JSON artifacts read concurrently, publish atomically on the
owning filesystem (temporary file plus rename, using `atomicWriteJson` on
the web-owned path). See [ADR-219](docs/decisions/adr-219.md) and the
[preparation contract](docs/system-analytics/agent-preparation.md).

### 8. Promotion policy

Require readiness and the current promotion claim. Manual review is the
default. Authorized automation uses the same delivery path and must bind its
evidence to the reviewed source, base and publication generation.
`local_merge` uses `git merge --no-ff`. A PR-backed completion requires
confirmation of the merge on the expected target. A clean result-only Flow
can complete with a valid exported result without a promotion. Keep Run
status, result validity and Git delivery evidence distinct. See [autonomous
completion](docs/decisions/adr-217.md), [workbench Git](docs/system-analytics/workbench-git.md)
and [Run results](docs/system-analytics/run-results.md).

## ACP Spike Findings

The M0 Claude spike restored a conversation in a fresh process and measured
roughly $0.28 of cache creation for that conversation. The M8 fixture
verified lifecycle handling with a mock adapter. Today's adapter behavior is
defined by the [adapter registry](supervisor/src/adapter-registry.ts) and
[ACP client](supervisor/src/acp-client.ts). The [historical spike report](docs/spikes/2026-05-29-m8-spike-findings.md)
records the conditions behind the measurement.

## Conventions

- Keep changes focused and follow the existing package style. Reserve comments
  for invariants or non-obvious decisions. Justify an unavoidable `any` with
  `// FIXME(any):`.
- Respect the enforced ESLint boundaries: presentation modules stay free of
  direct Drizzle/`getDb()` access (`web/eslint.config.mjs`), and acyclic
  domains (`web/lib/queries/**`, `supervisor/src/`, `mcp/src/`, `runtime/`)
  carry strict `import-x/no-cycle` guards. Never mask a cycle with a fake
  dynamic `import()`. Use read-only `exec eslint --quiet .` during verification.
- Add user-visible web copy in English and Russian together. Use the shared
  UI controls, accessible interaction patterns and translation boundaries in
  the [web conventions](web/CLAUDE.md).
- Report qualification at the level actually exercised. A focused local run,
  a full suite, hosted CI, a live provider run and a deployed installation
  establish different things. The product validation goal is repeatable
  core-package execution on private projects with identifiable package,
  engine and runner revisions, review evidence and delivery outcomes.
