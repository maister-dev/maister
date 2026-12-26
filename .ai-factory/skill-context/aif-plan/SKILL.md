# Project rules for aif-plan

> Maintained by `aif-evolve`. Last updated: 2026-12-02.
> Based on: existing MAIster review rules and 223 patches in the current evolution.

Use the rules below when a planned change crosses the stated boundary. Use the
installed skill for plan discovery, mode, naming, progress and handoff.

## Scope and contracts

- Start from the normal user, API, scheduler or recovery entry point. Identify the current
  owner and reusable service. A project is a repository and an authorization boundary.
  Company or Space work needs its own owner, scoped sources and grants. Distinguish
  company, project and cross-project behavior, even when the screens look alike.
  [Domain index](../../../docs/system-analytics/README.md)
- For a changed product scenario, identify its governing analytics and observable
  acceptance cases. If the design needs a new invariant, write down its meaning before
  implementing it. Amend the affected contract and its consumers in the same delivery.
  Preserve previously shipped revisions and historical evidence. A bounded repair can
  point to an existing requirement.
  [Documentation rules](../../../docs/CLAUDE.md)
- Trace each changed HTTP route and refusal to the corresponding web, supervisor or
  external OpenAPI operation. An SSE route has an HTTP handshake and an AsyncAPI channel.
  Include agent-facing grammar, tool schemas and MCP dispatch when those consumers can see
  the change. For a changed screen, identify its EN/RU controls and screen contract.
  [API contracts](../../../docs/api/) · [Scope across surfaces](../../patches/2026-09-17-09.57.md)
- Trace a runtime dependency from the consuming process to the relevant package,
  executable, image, Compose service, mount, permissions and documented configuration.
  Production, local-direct, addressed host and stand-connector deployments can have
  different owners. Give unsupported placements an explicit boundary.
  [Configuration](../../../docs/configuration.md)
- Plan Web presentation work along the enforced `app/(app)/` & `components/` →
  `server-only` `web/lib/queries/` (or owning domain) → persistence boundary, keeping
  heavy loaders in persistent layouts and acyclic trees free of cycles
  (`web/eslint.config.mjs`, `supervisor/eslint.config.mjs`, `mcp/eslint.config.mjs`).
  When moving symbols out of facades, list affected source-sensitive inventories and
  leaf Vitest mock seams in the plan.
  [Frontend rules](../../rules/frontend.md) · [Backend rules](../../rules/backend.md)

## Ownership, admission and authority

- Identify each durable owner from intake through reservation, launch, queued work,
  terminal settlement and retry. For project and company paths, name the input revision,
  runner, Flow revision, physical host and assignment fence consumed by the worker. Check
  every independent producer, including previously stored requests. A reservation can
  succeed before a Run is bound.
  [Admission](../../../docs/system-analytics/task-launch-admission.md) · [Accepted work](../../patches/2026-11-04-04.03.md)
- For a pin, snapshot or replay, list all readers that must consume the frozen source,
  including fan-out, prompts, continuation, results and cleanup. Name the current facts
  rechecked at each disclosure or effect, such as active grant, source access, assignment
  epoch or project membership. Cover revocation after preview and prior to commit.
  [Current authority at write](../../patches/2026-11-30-12.58.md)
- Pick the read permission from the most sensitive field exposed in the actual response,
  including counts, evidence, RSC props and fallback queries. Apply ownership restrictions
  at the writer. Cross-owner references can require source access as well as destination
  access. Include an authorized reader, an unauthorized reader and a mixed-scope result.
  [Identity and access](../../../docs/system-analytics/identity-access.md)
- Derive cross-resource IDs and paths from the authenticated principal and authorized
  server state. If the caller supplies an expected revision, owner, token or Git head,
  compare it with the authoritative identity at the effect. A destructive confirmation
  must bind to the exact facts shown.
  [Confirmed Git identity](../../patches/2026-09-25-15.40.md)
- Keep fetch, trust and execution distinct when a package or repository contains
  executable hooks. Specify what is checked before the first possible execution. Design
  config projections for set, clear, re-set and replay. Preview, picker, save and launch
  must resolve the same roles and distinguish an inherited value from an explicit
  override. Include a reachable way to satisfy the precondition.
  [Launch role selection](../../patches/2026-09-14-16.25.md) · [Dependency installation](../../../docs/system-analytics/project-dependency-installation.md)

## Persistence, concurrency and recovery

- State the invariant, all its writers and the lock key. A global quota, root-run limit or
  physical workspace may cover several rows or aliases. Include foreign-key locks and
  agreed acquisition order. A CAS must recheck the facts admission used, and a losing
  writer needs a specified result. Design the two-connection or two-owner case that
  actually opens this window.
  [Lock order](../../patches/2026-09-24-21.40.md)
- For work spanning a DB transaction and a host, filesystem, Git or provider, distinguish
  durable intent, external acceptance, observed effect, applied outcome and release. Name
  the idempotency key, its stable inputs and the response to a changed payload under that
  key. Specify how to resolve an ambiguous post-effect failure. Scope compensation to
  resources owned by that attempt, up to its last reversible step. For HITL delivery,
  plan each response against the host reason and the permission's incarnation. A legacy
  reasonless 410 preserves the saved answer for the owner that settles the Run.
  [Operational lifecycle](../../../docs/system-analytics/operational-agent-lifecycle.md) · [HITL](../../../docs/system-analytics/hitl.md)
- For parked or multi-owner work, map each reachable crash window to its durable witness
  and the worker that can advance it, including death during recovery. Cover callback
  release on failure, timeout and disconnect, and specify the operator's next action after
  a refusal. Confirm the installed scheduler, projection or resume path actually reaches
  the partial state.
  [Durable prompt ownership](../../../docs/system-analytics/execution-prompt-lifecycle.md) · [Recovery test](../../patches/2026-09-22-15.06.md)
- A new status or kind can affect admission, capacity claims, waiter signals, recovery,
  HITL, board/rail/portfolio queries, result validity and disposition independently. List
  the consumers of the changed fact. Use a positive witness for a destructive or terminal
  decision. Separate process exit, physical quiescence, valid result, delivery and
  cleanup.
  [Run results](../../../docs/system-analytics/run-results.md)
- For recurring workers, plan bounded per-intent attempts, deterministic scan order,
  advancement past ineligible items, isolated poison handling and a durable deadline
  owner. Identify who renews a lease, which errors can be retried and how a full queue
  makes progress. For related policy axes, include the combined case that could bypass
  either limit.
  [Accepted deadlines](../../patches/2026-11-06-16.17.md)
- For destructive migrations, trace old rows, foreign-key effects, raw SQL readers,
  fixtures and writers. Plan an unambiguous backfill or an explicit refusal, historical
  upgrade proof and any required cutover reconciliation. Allocate ADR/migration numbers
  from the actual target branch and lineage, then recheck ordering and shared constraints
  at integration.
  [Database rules](../../rules/database.md)

## Acceptance

- Name the observable outcome and the cheapest lane that reaches it. For actual isolation,
  name the host topology and process identity. For a UI journey, specify the visible rows,
  action, focus or history state after navigation. For publication, name the actual
  destination and its receipt.
  [Review destination](../../patches/2026-11-22-10.36.md)
- Name the exact package script and CI gate from this checkout. A plan that promises full
  documentation coverage uses `pnpm validate:docs:all`. Specify focused checks by phase
  and wider gates at the checkpoint that needs them. A test belongs to a runner that
  collects it and a failure must identify the original behavior. Record any remaining live
  or hosted gate with its expected source, platform and artifact.
  [Gate selection](../../patches/2026-11-28-12.07.md) · [Test infrastructure](../../../docs/system-analytics/test-infrastructure.md)
