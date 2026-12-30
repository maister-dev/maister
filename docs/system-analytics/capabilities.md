# Scoped capability materialization

> **Status: Implemented.** Materialization and delivery are **Implemented** —
> the import pipeline, carve-b reference validation, agent-aware name
> mapping (`agent-map`), per-session native materialization (`materialize`), ACP
> `newSession params.mcpServers` delivery, the `node_attempts.materialization_plan`
> ledger, scoped cleanup, and the run-detail capability view have all shipped to
> the current branch. **The `instructed → enforced` flip is now Implemented —
> [ADR-130](../decisions.md#adr-130-adapter-agnostic-capability-enforcement-at-the-acp-seam)**
> (`capability_guard`, this branch): `tools` / `mcps` flip to `enforced` via an
> adapter-agnostic supervisor↔ACP-seam interceptor, evidence-gated per adapter, and
> `hooks` is corrected to `enforced`. ADR-042's per-cell live-spike gating is
> superseded by that evidence gate. The four remaining classes stay `instructed`
> with documented reasons. Every "MUST" tagged `(ADR-130)` is now as-built. Locked
> decisions:
> [ADR-041](../decisions.md#adr-041-capability-registry-refs--agent-aware-mapping--runner-owned-native-materialization)
> (registry refs + agent-aware mapping + runner-owned native materialization),
> [ADR-042](../decisions.md#adr-042-conservative-spike-gated-enforcement-flip-claude-first)
> (conservative spike-gated flip, claude-first),
> [ADR-043](../decisions.md#adr-043-capability-import-reuses-the-flow-install-fetchtrustexecute-pipeline)
> (import reuses the flow-install pipeline),
> [ADR-044](../decisions.md#adr-044-capability-delivery-via-settingslocaljson--acp-newsession-cli-flag-mechanism-disproven)
> (delivery via `settings.local.json` + ACP `newSession`). Extends
> [flow-settings.md](flow-settings.md), which froze the
> `ENFORCEABILITY_BY_AGENT` table this domain flips.

## Purpose

This domain covers how a Flow run turns the **declared** node capability
settings ([ADR-031](../decisions.md#adr-031-node-typed-settings-schema-carve-b))
into **materialized, scoped, and — where proven — enforced** runtime boundaries.
It owns four things: (1) the **project capability registry** —
`capability_records` populated from `maister.yaml` plus git-pinned
`capability_imports`; (2) **resolution** of a node's abstract capability refs
(`mcps:[github]`, `tools:[edit]`, `restrictions:[…]`,
`settingsProfile`) against that registry into a deterministic per-agent profile;
(3) **native materialization** of concrete adapter config —
`<worktree>/.claude/settings.local.json` (tools/permissionMode) written **before**
the ACP session spawns, plus MCP servers delivered over ACP
`newSession params.mcpServers` carrying env-var **names only** — never a secret
VALUE on disk or the wire (ADR-044); and (4) the conservative, spike-gated flip of
`ENFORCEABILITY_BY_AGENT` cells from `instructed` to `enforced`. Scope spans
manager-owned policy resolution and host-private materialization — the supervisor resolves
`StartSessionRequest.mcpServers` env names → values from its own `process.env` at
spawn. The manager uploads the non-secret profile as a runtime object and sends
their opaque `capabilityProfileObjectId` and
`capabilityInstructionsObjectId`; it never sends a host filesystem path.
Manager retrieval of these objects follows the shared
[response verification contract](execution-runtime-objects.md#manager-response-verification);
host-private adapter materialization retains its existing ownership.
`adapterLaunch` remains a typed launch description. Out of scope and
deferred to **Phase 2**: a capability marketplace, sandboxing of untrusted import
sources, cross-project capability promotion, codex enforced mapping
(`config.toml` / `--sandbox`), and a Flow capability-designer UI.

## Domain entities

- **Capability record** (`capability_records`, Implemented for the Flow-run
  wiring; the table itself ships from the scratch era). One row per declared
  capability in a project. `kind ∈ {mcp, skill, rule, setting, restriction, tool,
  agent_definition, env_profile}`; `source ∈ {platform, project, flow-package}`;
  `enforceability ∈ {enforced, instructed, unsupported}`. Env values are redacted
  to key-names on ingest (R-SECRET). This domain ingests two previously-unwired
  kinds — `agent_definition` (from `maister.yaml agent_definitions[]`) and
  `env_profile` (from `env_profiles[]`) — generically. See
  [`../db/capabilities-domain.md`](../db/capabilities-domain.md).
- **Capability import** (`capability_imports`, **NEW** — Implemented). One row
  per `(projectId, capabilityRefId, resolvedRevision)`, mirroring
  `flow_revisions`: `source`, `versionTag`, `resolvedRevision` (40-hex SHA),
  `manifestDigest`, `manifest` (jsonb), `installedPath`, `setupStatus`,
  `packageStatus`, `trustStatus`, `createdAt`/`updatedAt`. Records a git-pinned
  capability package fetched into `~/.maister/capabilities/<id>@<sha[:12]>/`.
  Migration `0019`. See [`../db/capabilities-domain.md`](../db/capabilities-domain.md).
- **Resolved capability profile** (Implemented). The in-memory output of
  `resolveCapabilityProfile` — a deterministic, agent-support-gated selection of
  per-kind capabilities plus a `profileDigest` (stable across runs, changes when
  a resolved capability revision changes). For Flow runs it is NOT persisted in
  its own table; it is folded into the materialization plan (AD-2). The scratch
  path keeps using `scratch_capability_profiles` (scratch-only, unchanged).
- **Agent materialization** (delivery mechanism Implemented + CI-verified,
  enforcement still gated — see
  [ADR-044](../decisions.md#adr-044-capability-delivery-via-settingslocaljson--acp-newsession-cli-flag-mechanism-disproven)).
  The pure output of `web/lib/capabilities/agent-map.ts`
  `mapProfileToAgentArtifacts({ profile, agent, tools?, permissionMode? })`:
  `{ settingsLocal, mcpServers, skills }` — **no secret values**. `settingsLocal`
  is the `<worktree>/.claude/settings.local.json` body the claude SDK reads as its
  highest-precedence "local" tier (`permissions.allow` = the node `tools`
  allow-list; `permissions.defaultMode` maps `permissionMode`
  ask→default / allow→bypassPermissions / deny→plan; `null` when neither applies).
  `mcpServers` carries `env`/`headers` VALUE maps (ADR-179) delivered over ACP
  `newSession params.mcpServers`; an `env:NAME` reference travels UNRESOLVED and
  is resolved on the execution host from `process.env`, while a literal — the
  operator's declaration that the value is not a secret — travels as written. The
  value behind a reference never reaches the worktree, the wire, or the DB (no
  `.mcp.json`, no `adapterLaunch.env` secret values). The ONLY adapter-specific
  knowledge in the codebase. claude is materialized; codex returns empty
  (`{ settingsLocal: null, mcpServers: [], skills: [] }`, `instructed`-only at
  this stage).
- **Materialization plan** (`node_attempts.materialization_plan` jsonb, **NEW** —
  Designed, migration `0019`). The ledger record of what was resolved and
  materialized for one node attempt (AD-1):
  `{ profileDigest, resolvedRevisions:[{refId,kind,sha}], materializedFiles:[paths],
  enforcedClasses, instructedClasses, refusedClasses, cleanup:{status,error?,at} }`.
  Mirrors the existing `enforcement_snapshot` column; NOT an `artifact_instances`
  kind. See [`../db/runs-domain.md`](../db/runs-domain.md).
- **Enforcement class** (Designed for the flip; defined by ADR-031). One of the
  capability-bearing classes `mcps, tools, restrictions,
  permissionMode, workspaceAccess`, each carrying an `enforcement` intent
  `strict | instruct | off`.
- **Selected project-agent skill pins** (Implemented — ADR-255 P6, migration `0562`).
  Sparse `agent_project_links.selected_skill_pins` resolve against trusted attached
  package releases and catalog-enabled `project_ready_capability_imports` to exact
  per-skill tree digests (`web/lib/capabilities/selected-skills.ts`). Omitted vs
  explicit empty inheritance is preserved; upgrade drift is surfaced for explicit
  remapping or restore; and both workspace projection and isolated supervisor
  homes (`supervisor/src/package-skill-home.ts`) reject `hooks/`, `hooks.json`,
  `agents/`, symlinks, and digest mismatches (`package_skill_view_integrity`).

## State machines

### (a) Import lifecycle (Designed)

A `capability_imports` row tracks three independent dimensions: `packageStatus`
(the fetch/install lifecycle), `setupStatus` (whether `setup.sh` has run), and
`trustStatus` (the trust gate). The diagram models them as orthogonal regions.

```mermaid
stateDiagram-v2
    state "packageStatus" as PKG {
        [*] --> Discovered
        Discovered --> Installing: installCapabilityRevision (clone-by-tag)
        Installing --> Installed: gitRevParseHead + row recorded
        Installing --> Failed: clone / rev-parse error (FLOW_INSTALL)
        Failed --> Installing: retry import
        Installed --> Removed: entry removed from maister.yaml (disable records)
    }
    state "setupStatus" as SET {
        [*] --> not_required: manifest declares no setup
        [*] --> pending: manifest declares setup, never run
        pending --> done: runCapabilityRevisionSetup ok (trusted)
        pending --> failed: setup non-zero / timeout (retryable)
        failed --> done: re-run after trust-confirm / retry
        failed --> failed: re-run still non-zero
    }
    state "trustStatus" as TRU {
        [*] --> trusted_by_policy: local/file:// or matches TRUSTED prefixes
        [*] --> untrusted: third-party source
        untrusted --> trusted: POST .../trust {confirm:true}
    }
```

Setup execution is **physically separate** from fetch
([ADR-043](../decisions.md#adr-043-capability-import-reuses-the-flow-install-fetchtrustexecute-pipeline)):
`installCapabilityRevision` NEVER runs `setup.sh`; `runCapabilityRevisionSetup`
runs it ONLY when `trustStatus ∈ {trusted, trusted_by_policy}` AND
`setupStatus ∈ {pending, failed}` (idempotently re-runnable).

### (b) Per-node profile lifecycle (Designed)

For one `ai_coding`/`judge` node attempt, the capability profile moves through
resolve → materialize → active → cleaned, with restore on resume and a recoverable
cleanup substate persisted in `materialization_plan.cleanup`.

```mermaid
stateDiagram-v2
    [*] --> resolved: resolveCapabilityProfile (support-gated, profileDigest)
    resolved --> resolveFailed: enforced class unsupported by agent (CONFIG)
    resolveFailed --> [*]: node Failed, no plan row
    resolved --> materialized: write files (.maister/capabilities/<runId>/<nodeAttemptId>/)
    materialized --> materializeFailed: atomic write / path error
    materializeFailed --> [*]: node Failed, no plan row, stale files swept
    materialized --> active: plan written (write-once) + POST /sessions
    active --> cleaned: session scope ends, rm node dir (cleanup.done)
    active --> cleanupFailed: rm error (cleanup.failed, no throw on post-terminal seam)
    cleanupFailed --> cleaned: strict cleanup sweeper / worktree GC reclaims
    active --> restored: NeedsInputIdle session/resume re-materializes from persisted plan
    restored --> active: session re-attached
    active --> cancelled: run abandoned/checkpoint-discard (rm node dir, cleanup recorded)
```

The on-disk materialize happens **before** the `db.transaction` that writes the
plan + `markNodeRunning`; `POST /sessions` happens **after** commit. A death in
the spawn window is recovered by the existing `Running`-crash reconciler
([ADR-033](../decisions.md#adr-033-crash-reconciliation-model-startup--periodic-sweeper-allow-list-running-only));
on `session/resume`/re-dispatch the write-once plan row no-ops and files are restored
from the persisted plan, never re-resolved (immutability — AD-1).

## Process flows

### Resolve → materialize → spawn → cleanup (Designed)

The runner-owned hot path for one AI node, after the typed-settings enforcement
gate passes.

```mermaid
sequenceDiagram
    participant R as graph runner
    participant Res as resolveCapabilityProfile
    participant Map as agent-map
    participant FS as manager materialization workspace
    participant L as node_attempts ledger
    participant S as supervisor
    R->>Res: resolve(node.settings, agent, run-start catalog snapshot)
    Res-->>R: profile + profileDigest (or CONFIG if enforced+unsupported)
    R->>Map: mapProfileToAgentArtifacts({ profile, agent, tools, permissionMode })
    Map-->>R: { settingsLocal, mcpServers, skills } (no secret values)
    R->>FS: atomic write worktree .claude/settings.local.json (tools to allow, permissionMode to defaultMode)
    Note over R,L: db.transaction: setMaterializationPlan (write-once) + markNodeRunning
    R->>L: materialization_plan written
    R->>S: POST /sessions (capability object IDs + mcpServers by env-var NAME)
    S->>S: resolve both object IDs to host-private paths
    Note over S: newSession params.mcpServers — supervisor resolves env names to process.env values
    S-->>R: session/update stream
    Note over R,FS: on scope end (success/fail/checkpoint/abandon): rm node dir, record cleanup
```

### Import: fetch → trust → setup (Designed)

Mirrors the flow-install pipeline; fetch and execute are physically separate.

```mermaid
flowchart TD
    A[project register / refresh] --> B[for each capability_imports entry]
    B --> C[validate id+version: SAFE_PATH_SEGMENT + notDotRef]
    C -->|invalid| CR[refuse FLOW_INSTALL, write nothing]
    C -->|valid| D[installCapabilityRevision: git clone --branch tag]
    D --> E[gitRevParseHead: 40-hex SHA]
    E --> F[ensureCapabilityImportRow: SHA + digest + trustStatus + setupStatus]
    F --> G{trustStatus}
    G -->|trusted_by_policy| H[runCapabilityRevisionSetup if setupStatus in pending,failed]
    G -->|untrusted| I[stop: await trust-confirm route; setup.sh NOT run]
    H --> J[setupStatus = done]
    F --> K[upsertCapabilitiesFromConfig: ingest into capability_records]
```

### Trust-confirm route — two-phase order (Designed)

`POST /api/projects/[slug]/capabilities/[capabilityRefId]/trust`. Identifiers:
`slug` (url-param → project server-state), `capabilityRefId` (url-param,
validated against the project's import rows = server-state), body `{confirm:true}`
(no cross-resource locator). The **idempotency marker is `setupStatus`**, never
`trustStatus`.

```mermaid
sequenceDiagram
    participant U as UI confirm
    participant Rt as trust route
    participant DB as capability_imports (FOR UPDATE)
    participant Setup as runCapabilityRevisionSetup
    U->>Rt: POST .../trust {confirm:true}
    Rt->>DB: SELECT ... FOR UPDATE (assert import row)
    alt trusted and setupStatus in {done, not_required}
        Rt-->>U: 409 (nothing to do)
    else
        Rt->>DB: trustStatus = trusted   (BEFORE)
        Rt->>Setup: run setup.sh
        alt setup ok
            Rt->>DB: setupStatus = done   (AFTER)
            Rt-->>U: 200
        else setup non-zero / timeout
            Rt->>DB: setupStatus = failed (retryable)
            Rt-->>U: 503 (re-POST re-runs setup)
        end
    end
```

## Launch/runtime enforcement refusal — ALLOW-LIST (Designed)

The boundary stays the typed-settings machinery
([ADR-032](../decisions.md#adr-032-settings-enforcement-refusal-boundary)):
`evaluateNodeEnforcement` + `assertNodeLaunchable`, fired at BOTH the launch
precondition (`POST /api/runs`) and the per-node runtime build
(`runner-graph.ts`). ADR-130 flips cells in `ENFORCEABILITY_BY_AGENT` from
`instructed` to `enforced` and adds a second, **async evidence gate** for per-adapter
admission. The guard is an **allow-list of `enforced` cells** (never a deny-list);
launch proceeds iff every `strict` capability-bearing setting on every
`ai_coding`/`judge`/`orchestrator` node resolves to an `enforced` cell for the
resolved agent **and** clears the evidence gate.

**Mechanism per class (ADR-130, adapter-agnostic).** The enforcement point for
`tools`/`mcps` is the supervisor↔ACP-seam `capability_guard` interceptor
([`guardrail-hooks.md`](guardrail-hooks.md)) — **not** the `settings.local.json`
materialized-delivery channel (that channel still *materializes* the profile for the
agent's own use; the *enforcement* is the seam). The table is uniform across all six
adapters; per-adapter readiness is the `capabilityEnforcement` evidence gate, not a
cell.

| `(class)` | enforcement mechanism (ADR-130) | enforced? |
| --------- | ------------------------------- | --------- |
| `tools` | `capability_guard` **tool-name allow-list** at the ACP seam (identity from `_meta.claudeCode.toolName ?? title`) | **enforced** (all adapters; evidence-gated at launch) |
| `mcps` | `capability_guard` **MCP-server allow-list** at the ACP seam (server from `mcp__<server>__<tool>`) | **enforced** (all adapters; evidence-gated at launch) |
| `hooks` | supervisor guardrail interceptor (ADR-108) | **enforced** (all adapters; label corrected) |
| `skills` (legacy runtime cell) | Materialized instructions for pinned legacy settings. New Flow authoring uses package skill delivery. | instructed |
| `restrictions` | path-based `mustNotTouch` deny-sets → post-hoc `mutation-check` gate | instructed (permanent — a path deny-set is not a tool-identity allow-list) |
| `permissionMode` | `settings.local.json` `permissions.defaultMode` (claude-only, unverified) | instructed (permanent — 3-valued enum, not a tool-identity allow-list) |
| `workspaceAccess` | the platform-agent L1–L3 read-only stack (agent runs only; not wired to the flow seam) | instructed (follow-up — flow-node `workspaceAccess → readOnlySession` not yet delivered) |

The contract only ever tightens (`instructed → enforced`), never loosens. A `strict`
declaration on a still-`instructed` class refuses with `MaisterError("CONFIG")` (no
agent can enforce it); a `strict` `tools`/`mcps` whose resolved adapter lacks cached
`capabilityEnforcement` evidence (or uses skip-permissions, or has no declared
allow-set) refuses with `MaisterError("EXECUTOR_UNAVAILABLE")` / `CONFIG` from the
evidence gate. No new error code
([ADR-008](../decisions.md#adr-008-typed-error-taxonomy-maistererror) closed
union).

## Capability resolution precedence (Implemented)

**(Implemented)** The uniform local-first resolution order applies to **all** capability kinds (`mcp`, `skill`, `rule`, `agent_definition`, `restriction`, and any future kind): **project > platform > flow-package**. For `kind=mcp`, an explicit `project_mcp_bindings` row overrides this precedence for its ref (ADR-129, Implemented — see [mcp-management.md](mcp-management.md)).

Winner per `(kind, capability_ref_id)`: the highest-precedence record in the chain is used; lower-precedence records with the same `(kind, refId)` are **shadowed — no merge, no duplicate emitted**. This is consistent with the runner-resolution chain (root CLAUDE.md §5) and is enforced in `resolver.ts` via winner-per-`(kind, refId)` selection (`selectedRecords`), so no duplicate capability record for the same `(kind, refId)` reaches materialization.

Concretely:
- A project-scoped MCP with `id=github` shadows a platform-scoped MCP with the same id.
- A platform-scoped skill shadows a flow-package-scoped skill of the same
  full ID. Equal local slugs in distinct packages have different IDs.
- Same id + different params across scopes → higher-precedence record used; lower record not emitted.

This behavior is enforced inside `resolveCapabilityProfile` (`web/lib/capabilities/resolver.ts`) and tested in `resolver-precedence.test.ts` (see SDD M27 §9 test matrix). No duplicate capability record reaches materialization for the same `(kind, refId)`.

## Per-adapter materialization, generalized (Implemented)

Capability materialization is descriptor-driven across all six adapter
families via the per-adapter materialization target
(`{ mode, dir, redirectEnv?, supports }`). Claude, Gemini, and `agy` use cwd-local
directories (`.claude/`, `.gemini/`, `.agents/`); Codex/OpenCode/MiMo use composed per-session homes with redirect
env vars. The frozen table — modes, redirect env vars, and `supports` set per
adapter — lives in [acp-runners.md](acp-runners.md), §"Per-adapter
materialization target"; this section states only what this domain requires.

- **codex skills are now written (FR-C2).** codex uses `home-redirect`: spawn sets
  `CODEX_HOME` to a per-session **composed** dir — symlink the global `auth.json`
  + `config.toml` and per-skill symlinks of `~/.codex/skills/*` (restores
  global+project parity with claude), then materialize the project `skills/`
  (**project wins on name collision**). codex does not auto-read cwd `.codex/skills`
  yet (openai/codex#21907); flip to `cwd-dir` when it lands. Secrets stay
  server-side — `CODEX_HOME` content is run-dir-scoped, never streamed to the
  browser.
- **Subagent `.md` materialization is shared (FR-C4).** The `.claude/agents/<stem>.md`
  write is extracted from `resolveFlowBoundAgent`
  ([flow-binding.ts](../../web/lib/agents/flow-binding.ts)) into the shared
  materialize step ([materialize.ts](../../web/lib/capabilities/materialize.ts))
  and invoked for scratch. It runs only where the target's `supports.subagents`
  is true (currently **claude**); other adapters omit subagents → advisory-only
  (FR-E5), never a hard `CONFIG`. See [agents.md](agents.md).
- **Scratch policy = broad (FR-C3).** For scratch runs, materialize **all**
  enabled+trusted+runner-supported skills + subagents as **files** (lazy-loaded
  by the agent). `loadScratchCapabilityCatalog` applies effective attachment
  scope before both launcher defaults and dispatch. Project-shared package MCPs
  default to selected. Package-private MCPs require explicit selection, and a
  disabled project binding suppresses its default. Attached revisions predating
  scope retain their legacy implicit sharing.
- **Standalone package-agent materialization uses the pinned package.** A
  standalone `run_kind='agent'` session materializes the skill selection from
  the same project-pinned package install that supplied the effective
  `maister-agents/<stem>.md` definition. An omitted selection includes every
  skill in that package. The source roots are
  `manifest.spec.capabilities[*].path/skills`, not a flat package-root
  `skills/` directory and not the newest catalog projection. Claude sessions
  also materialize capability-local `agents/` from those member roots into
  `.claude/agents/`; non-Claude adapters omit subagents because their capability
  surface does not support them.
- **Standalone ownership is run-scoped (ADR-133, Implemented).** Cwd-local copies
  are tracked under `.maister/agent-materialization/` with per-run lifecycle
  state and a shared ownership index. Only normalized descriptor-root paths may
  be claimed. Terminal cleanup releases the run's ownership and removes a path
  only when no other live owner remains.
- **Generated cwd entries stay out of Git (Implemented).** Each skill or
  subagent MAIster actually writes gets an exact, root-anchored entry in the
  worktree-local `.gitignore`. Adapter roots such as `.claude/skills/`,
  `.gemini/skills/`, and `.agents/skills/` are never ignored wholesale, so repo-owned neighboring
  entries remain visible and committable. Redirected homes remain under the
  already-excluded `.maister/capabilities/` runtime tree. In a guarded writable
  worktree, the installer verifies the baseline file bytes and mode (or absence)
  before writing. The dispatch check accepts only the exact resulting digest
  and mode. Other edits still fail the check. The ignore file stays outside
  cleanup ownership. A `repo_read` session never adds these entries.
- **Skill files and prompts.** The session copy of a package skill uses the
  projection below. Web renders [prompt invocations](flow-settings.md)
  for the selected adapter. The supervisor forwards the assembled prompt
  unchanged.

### Project Run capability inventory

At admission the Run captures every attached package revision. Run preparation
stages skill trees under the checkout with their package identity. A session
receives only the discovery roots selected below. A child Flow resolves its
own package from its launch capture.

| Consumer | Discoverable package skills | MCP candidates before current binding, trust and adapter checks |
| --- | --- | --- |
| Unbound Flow node | Owning Flow package plus packages with skill sharing enabled | Owning package defaults or the node's explicit required/additional selection, plus project-shared refs |
| Session-agent node | Agent package selection, different owning Flow package and other shared libraries | Agent declaration, effective project-link additions and project-shared refs. The node's explicit `mcps` can narrow optional local refs. A missing `mcps.required` ref fails dispatch. Other unavailable candidates are withheld with a reason. |
| Standalone project agent | Agent package selection | Agent-declared refs are required. Project-link additions and project-shared refs are optional. |

Omitted agent skill selection includes the entire agent package. An empty
list suppresses that package's entire contribution, even if it shares skills.
Native MCP configuration and ACP must receive the same deduplicated server
set. A required unavailable binding fails before session creation. An
additional unavailable ref carries the existing withheld reason.

New Flow delivery captures carry `skillNamespaceVersion: 1`. Retain **every**
selected package provider, even when two local slugs or sealed digests are
equal. Each witness carries its source slug, owning install and revision,
source tree digest and [physical alias](packages.md#member-names). An alias
collision, including one with a native import, fails selection. Use the
[prompt grammar](flow-settings.md) to choose among visible providers.
Qualification cannot add a provider to the session.

Each projected directory bears its alias. In the session copy, the
[Markdown rewriter](../../runtime/package-skill-rewrite.ts) sets the root
`SKILL.md` frontmatter `name` and updates relative links and direct
`/check`, `$check` and `@skill:check` references to selected skills from the
same package, including calls in the skill description. It resolves
relative paths in links and inline code from each Markdown file, including
companions. It also recognizes `{skill-root}/../check` and
`{{skills_dir}}/check`. Unlabelled, text and Markdown fences can contain
instructions. In a fenced code example such as `sh` or `js`, only paths
with the explicit `{skill-root}/../` or `{{skills_dir}}/` prefix are
rewritten. Executable scripts and other non-Markdown assets retain their
contents. The installed tree and its recorded digest stay unchanged.

Legacy captures without that version retain their original selection.
For equal slugs they prefer the selected agent, then the owning Flow, then
shared packages. Equal-ranked providers require identical sealed digests
and resolve by package name and install ID. Missing or differing digests
at equal rank fail preflight.

A project with `core` (shared), `design` (private, Figma scoped to package) and `development` (private) pins all three. A development node sees development and core skills and no Figma. A design Flow binding a designer from design sees the selected design skills plus core. A child development Flow invoked from design receives development and core. A standalone designer with an empty skill list sees zero package skills. Disabling Figma stops a node requiring Figma and withholds it from a node where it is optional. A release or override change during execution leaves the captured selection intact. Recheck current authorization at dispatch and resume.

A parked standalone agent can retain the original trusted MCP descriptor
after the project adopts a different release of the same package. The
active attachment must still supply the logical ref, and the original
revision must still be trusted. Current bindings and overlays still apply.
Disabling the ref or revoking the original revision's trust refuses a required
standalone MCP.

For versioned project sessions the supervisor checks the selected tree digests
and prepares a private adapter home. A host-owned workspace receives the
sealed selection in `addressedPackageSkills`. The original `slug` and
`treeDigest` identify the source. The optional `projection` carries
`version: 1`, `packageName` and `alias`. The supervisor verifies each source
against its retained generation, derives the projected digest from the
selected same-package mapping and uses the same selection for
adapter discovery and progressive disclosure. An explicit empty list produces
an empty packaged skill view. Legacy workspace sessions use their existing
`packageSkillView` contract. Claude uses `CLAUDE_CONFIG_DIR`, Codex
uses `CODEX_HOME` and Gemini, OpenCode and MiMo use their own configuration
roots. `agy` does not expose an env-only skill-home redirect that preserves native login, so addressed `package-skill-home` explicitly refuses `agy` with `PRECONDITION` (`details.reason = "unsupported_adapter_skill_discovery"`, ADR-239). The selected package skill discovery inventory matches the
progressive-disclosure prompt. Private homes link the supported credential
files. For Claude, this supplies `.credentials.json` and starts without the
user's settings, memory, plugins or skills. Operators configure execution
credentials on each eligible supervisor. Authors place required skills in
packages and supply session policy through the runner and Flow configuration.
The skill view scopes adapter discovery. Package `agents/` for legacy
subagents still materialize in the shared worktree, where the session can
read files allowed by its workspace policy. The Run, owner, package pins,
profile digest and withheld reasons identify delivery in structured logs.

### Capability import and materialization contracts

These are the steady-state invariants the materialization code MUST satisfy
(Designed — they hold once that work lands, not before).

- A node-settings capability ref (`mcps/restrictions/settingsProfile/tools`)
  that names no `capability_records` row in the project registry MUST be refused
  with `MaisterError("CONFIG")` at BOTH project-register and run-launch, using the
  same ref-id map builder (closes the `config.ts:745` carve-b stub).
- The value behind a reference (an env-profile `env:NAME` OR an MCP-server
  `env:NAME` credential) MUST NEVER appear in the materialized
  `.maister/capabilities/**` tree, in `settings.local.json`, in
  `materialization_plan`, on the web→supervisor wire, in logs/SSE, or in any UI
  payload; it MUST reach the adapter ONLY as the reference itself — carried in
  the `mcpServers[].env`/`headers` maps over ACP `newSession` and resolved on the
  execution host from `process.env` (no `.mcp.json`, no `adapterLaunch.env` secret
  values).
- `node_attempts.materialization_plan` MUST be written **write-once** (`IS NULL`
  guard) inside the SAME `db.transaction` as `markNodeRunning`, before
  `POST /sessions`.
- The on-disk materialize MUST happen BEFORE that transaction (a failure is a
  clean node-Failed with no plan row) and `POST /sessions` MUST happen AFTER
  commit (a death there is recoverable by the `Running`-crash reconciler).
- A `capability_imports` row MUST be unique on `(projectId, capabilityRefId,
  resolvedRevision)`, record a 40-hex `resolvedRevision`, and persist
  `trustStatus`/`setupStatus`/`packageStatus` as orthogonal dimensions.
- `installCapabilityRevision` MUST NEVER run `setup.sh`; `setup.sh` MUST run ONLY
  via `runCapabilityRevisionSetup` gated on `trustStatus ∈ {trusted,
  trusted_by_policy}` AND `setupStatus ∈ {pending, failed}`.
- Every capability/import `id` and `version` reaching a path or git op MUST pass
  `SAFE_PATH_SEGMENT` + `notDotRef` at the Zod schema AND inside
  `systemCapabilityCachePath`; a traversal id MUST throw
  `MaisterError("FLOW_INSTALL")` and write nothing outside the cache.
- A platform administrator can confirm an untrusted bundle that needs no setup. A repeated confirmation of an already trusted, ready bundle returns 409. Known setup failure supports retry, while ambiguous execution requires an explicit, quiescence-checked recovery decision. Package members inherit the execution boundary of their originating package.
- `ENFORCEABILITY_BY_AGENT` MUST only ever flip `instructed → enforced`; the
  launch/runtime guard MUST stay an allow-list of `enforced` cells. Since ADR-130,
  `tools`/`mcps`/`hooks` are `enforced` for **all six** adapters (adapter-agnostic
  `capability_guard` seam); per-adapter admission for a `strict` `tools`/`mcps`
  launch MUST be the async `capabilityEnforcement` evidence gate, never a table cell.
- Legacy node materialization retains `materialization_plan.resolvedRevisions`.
  Versioned project sessions resolve selection from the captured Run pins and
  re-read live attachments, bindings and trust to verify current delivery
  authority. A mutable catalog change cannot substitute new package bytes or
  change a captured selection.
- Cleanup MUST be recoverable: post-terminal seams (abandon route, crash
  reconciler) MUST NEVER throw `CRASH`; a failure MUST record
  `materialization_plan.cleanup.failed` and stay operator-visible until the strict
  cleanup sweeper or the worktree GC reclaims the dir.
- Reusing a `slash-in-existing` session for a second AI node MUST be permitted iff
  its `materialization_plan.profileDigest` equals the new node's resolved digest;
  a mismatch MUST start a fresh session at a declared boundary or refuse with
  `MaisterError("CONFIG")`.
- **(Designed)** `resolveCapabilityProfile` MUST emit exactly ONE winner per
  `(kind, capability_ref_id)` using the precedence **project > platform >
  flow-package** across ALL capability kinds; a lower-precedence record with the
  same `(kind, refId)` MUST be shadowed (not merged, not emitted as a duplicate).
  This supersedes the current return-all/no-winner behavior and fixes the latent
  duplicate-materialization bug.

## Expectations

- **CAP-01:** New Flow authoring and release validation must refuse both `settings.skills` and `settings.enforcement.skills`; `IT-CAP-01` covers the retained legacy reader.
- **CAP-03:** Each project session must receive the effective capability inventory specified in the [decision table](#project-run-capability-inventory), as verified by `IT-CAP-03`.
- **CAP-04:** Each bound node must own a distinct ACP handle and adapter discovery root, as verified by `IT-CAP-04`.
- **CAP-06:** A design Run and a development Run in the same project must receive the owning Flow's private capabilities and the shared core, as verified by `E2E-CAP-06`.

## Edge cases

- **Mid-run capability change** → the run snapshots resolved revisions at run
  start into `materialization_plan.resolvedRevisions`; later nodes re-materialize
  from the snapshot, so a bumped `capability_records` revision does NOT affect the
  in-flight run. The plan is immutable per attempt.
- **Long-living session profile-digest mismatch** → for `slash-in-existing`,
  reusing a session whose `profileDigest` differs from the new node's resolved
  digest is refused: either a fresh session starts at a Flow-declared boundary, or
  the launch/runtime build throws `MaisterError("CONFIG")` ("capability profile
  changes mid-session require a declared session boundary").
- **Cleanup failure** → the node dir `rm` fails (e.g. busy FS); the seam records
  `cleanup.failed` + ERROR-logs and does NOT throw (post-terminal seams never
  raise `CRASH`); the strict cleanup sweeper removes it later, and the
  worktree GC is the final backstop. Surfaced as a cleanup-failed indicator in the
  run-detail capability view.
- **Unsupported-agent downgrade** → a capability resolved for an agent that does
  not support its `enforced` class: at resolve time an `enforced`-required-but-
  unsupported class throws `MaisterError("CONFIG")`; an `instructed`/`off` class
  on an unsupporting agent is downgraded to the handoff (instructions only), never
  silently dropped.
- **Secret never in worktree** → an MCP server's credential is delivered as a
  reference (`mcpServers[].env = {"GITHUB_TOKEN": "env:GITHUB_TOKEN"}`) over ACP
  `newSession`, resolved to its value only inside the supervisor's `process.env`
  at spawn; a grep of the worktree, the web→supervisor wire payload, the ledger,
  and the UI for that value returns absent (standing regression).
- **Untrusted import carrying `setup.sh`** → `installCapabilityRevision` records
  `trustStatus='untrusted'` and does NOT run the script; a sentinel the script
  would write is absent until an explicit trust-confirm + setup run.
- **Process dies after materialize, before the plan transaction** → no plan row;
  the node is retried; stale node-dir files are cleaned by the retry's pre-write,
  and the `Running`-crash reconciler covers a death after commit.

## Linked artifacts

- ADRs: [ADR-041](../decisions.md#adr-041-capability-registry-refs--agent-aware-mapping--runner-owned-native-materialization)
  (registry refs + agent-aware mapping + runner-owned materialization, ledger
  column, secret boundary, recoverable cleanup),
  [ADR-042](../decisions.md#adr-042-conservative-spike-gated-enforcement-flip-claude-first)
  (conservative spike-gated flip, claude-first, verdict table),
  [ADR-043](../decisions.md#adr-043-capability-import-reuses-the-flow-install-fetchtrustexecute-pipeline)
  (import reuses fetch→trust→execute, trust route, path-safety),
  [ADR-044](../decisions.md#adr-044-capability-delivery-via-settingslocaljson--acp-newsession-cli-flag-mechanism-disproven)
  (delivery via `settings.local.json` + ACP `newSession`, CLI-flag disproven),
  [ADR-031](../decisions.md#adr-031-node-typed-settings-schema-carve-b) (typed
  settings, carve (b)),
  [ADR-032](../decisions.md#adr-032-settings-enforcement-refusal-boundary)
  (refusal boundary),
  [ADR-021](../decisions.md#adr-021-flow-package-lifecycle-multi-revision-trust-and-compatibility)
  (flow lifecycle + setup.sh deferral),
  [ADR-008](../decisions.md#adr-008-typed-error-taxonomy-maistererror) (error
  taxonomy),
  [ADR-239](../decisions.md#adr-239-antigravity-cli-agy-as-a-distinct-acp-adapter-family)
  (`agy` `.agents/skills` cwd-dir materialization and Stage C/D `package-skill-home`
  `PRECONDITION` boundary).
- Companion spec: [flow-settings.md](flow-settings.md) (the frozen
  `ENFORCEABILITY_BY_AGENT` table and `evaluateNodeEnforcement` truth table this
  domain flips).
- DB: [database-schema.md](../database-schema.md) (narrative),
  [`../db/capabilities-domain.md`](../db/capabilities-domain.md)
  (`capability_records` + `capability_imports` ERD),
  [`../db/runs-domain.md`](../db/runs-domain.md)
  (`node_attempts.materialization_plan` column),
  [`../db/erd.md`](../db/erd.md) (consolidated).
- Config: [configuration.md](../configuration.md) (`capability_imports[]`,
  `agent_definitions[]`, `env_profiles[]`,
  `MAISTER_TRUSTED_CAPABILITY_SOURCE_PREFIXES`).
- DSL: [flow-dsl.md](../flow-dsl.md) (node-settings refs now registry-resolved).
- Errors: [error-taxonomy.md](../error-taxonomy.md) (`CONFIG`,
  `EXECUTOR_UNAVAILABLE`, `FLOW_INSTALL` capability-materialization callers).
- API: [`../api/web.openapi.yaml`](../api/web.openapi.yaml) (capability
  trust-confirm route).
- Source (Designed — paths the code will live at): `web/lib/capabilities/{types,
  catalog,resolver,materialize,agent-map,import}.ts`,
  `web/lib/flows/enforcement.ts`, `web/lib/flows/graph/{runner-graph,ledger}.ts`,
  `web/lib/flow-paths.ts`, `web/app/api/runs/route.ts`,
  `web/app/api/projects/[slug]/capabilities/[capabilityRefId]/trust/route.ts`.

Registration dependency processing follows the [dependency lifecycle](project-dependency-installation.md).
