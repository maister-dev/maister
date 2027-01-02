# Platform ACP runner catalog domain

The [Stage D extension](execution-host-enrollment.md) defines the outbound execution-host contract.

See [context window guidance](acp-context.md) for the non-blocking Claude-compatible provider advisory.

## Purpose

The platform ACP runner catalog is the admin-owned, host-scoped registry of
launchable agent runtimes (`platform_acp_runners`). It answers a single
question: _which adapter + model + provider + permission policy combinations
may a run use on this host?_ This domain owns the **CRUD lifecycle** of that
catalog — create, read, update, delete, enable/disable, and platform-default
selection — exposed on the admin-gated `/settings` page. It does NOT own runner
**resolution** at launch (see [executors.md](executors.md)), readiness
**evaluation** (see [readiness.md](readiness.md)), the host-roots/host-tools
surface of the same page (see [instance-config.md](instance-config.md)), or model
**discovery/application** for the `model` field (see
[model-catalog.md](model-catalog.md), ADR-076). The
decision record for the delete guard and the in-`/settings` CRUD surface is
[ADR-065](../decisions.md#adr-065).

## ADR-148 workspace lifecycle boundary (Implemented)

ACP/session operations remain live-execution concerns. Archive refuses a run
with active assignment, takeover, or actionable HITL and never erases ACP
handles or session history merely to make a historical workbench removable.
After `removed_at`, runner/recovery entry points refuse before calling ACP. A
combined Stop & Archive/Drop stops first; a later preservation/removal failure
leaves the parked run and present worktree retryable rather than reviving ACP.

> **Unified runner & session model (Implemented).** Runner bindings move from
> the per-step `flow_runner_remaps` to **per-slot** > `(project_id, flow_revision_id, slot_key)` rows set at flow-connect / first
> launch, covering every session and consensus slot (never deduped by intent);
> the resolved host runner is snapshotted per session in `run_sessions`.
> Canonical: [`sessions.md`](sessions.md) /
> [ADR-114](../decisions.md#adr-114-unified-flow-runner-config-first-class-sessions-per-project-connect-time-bindings-and-run_sessions-as-the-sole-run-runner-source-of-truth).
> Flipped to as-built in ADR-114 Phase 7.

## Domain entities

- **`platform_acp_runners`** — one row per runner: `{ id, adapter, capability_agent,
model, provider (jsonb), env (jsonb), permission_policy, readiness_status,
readiness_reasons, enabled, created_at, updated_at }`. Persisted; see
  [db/projects-domain.md](../db/projects-domain.md).
- **`provider`** — discriminated union. Implemented kinds:
  `anthropic | anthropic_compatible | openai | openai_compatible |
google_gemini | google_vertex | google_gateway | agent_native`.
  Secret material is stored ONLY as `env:NAME` references
  (`^env:[A-Za-z_][A-Za-z0-9_]*$`). See [configuration.md](../configuration.md).
- **`env`** — optional child-process env override map for the selected ACP
  adapter. Keys are target env var names passed to the spawned adapter. Raw
  values are passed through literally; `env:NAME` values are resolved from the
  supervisor environment at launch.
- **Adapter support** — static adapter registry in
  `web/lib/acp-runners/adapter-support.ts`: `claude` → providers `anthropic |
anthropic_compatible`, policies `default | dangerously_skip_permissions`;
  `codex` → providers `openai | openai_compatible`, policy `default` only;
  `gemini` → Google provider kinds, policy `default`; `opencode` and `mimo` →
  `agent_native`, policy `default`; `agy` → `agent_native`, policies
  `default | dangerously_skip_permissions` (native default preset uses `default`,
  dangerous mode is explicit opt-in with deduplicated flag injection). Each
  support row also declares whether the
  adapter can be used for standalone read-only agent workspaces
  (`readOnlyCapable`) and whether read-only-session smoke is `required` or
  `not_required`; required rows become effective only when diagnostics carry
  successful read-only-session smoke evidence. Each row also declares
  `nativeSubagentProhibitionSmoke: "required"` in lockstep with
  `supervisor/src/adapter-registry.ts` (ADR-255 P6): the diagnostics/cache
  schema and fail-closed launch/resume gate are **Implemented**, while the live
  `adapter-smoke` prohibition probe/producer is **Designed**, so native runner
  subagent prohibition remains unproven and unavailable until that producer is
  implemented and caches fresh tuple-bound evidence.
  Gemini/OpenCode/MiMo/Antigravity CLI (`agy`) are code-owned adapter
  families, not operator-created arbitrary commands.
- **Runner presets** — static templates (`platformRunnerPresetRows()`) offered
  as create-form prefills and a collapsed read-only reference list; **not**
  catalog rows. As of [ADR-094](../decisions.md#adr-094) the seed **no longer
  inserts** this preset list into `platform_acp_runners`, so a fresh install
  starts with an empty runner catalog. (Implemented, ADR-094)
- **Default runners (bootstrapped, not seeded)** — `reconcilePlatformRunners`
  (`web/lib/acp-runners/native-defaults.ts`) inserts each **available**
  adapter's native default runner (`claude→claude-code`, `codex→codex-openai`,
  `gemini→gemini-cli`, `opencode→opencode-native`, `mimo→mimo-code-native`,
  `agy→agy-native`) at
  admin `/settings` load, driven by live supervisor diagnostics, **only while
  the catalog is empty**; a populated catalog changes only through explicit
  admin actions (the preset "create" buttons), so a deleted default stays
  deleted (ADR-094 amendment, 2026-09-09). It is the **single writer** of runner
  `readiness_status`/`readiness_reasons` outside create/edit and never
  auto-deletes a row. (Implemented, ADR-094)
- **`platform_runtime_settings.default_runner_id`** — NOT-NULL FK to a runner
  row (no cascade); the singleton platform default. The singleton is **created
  by the reconcile** (pointing at the first enabled `Ready` runner in adapter
  preference order, an adapter's native default before its other runners)
  rather than seeded;
  until then it is _absent_ (there is no null-default state), and readers fall
  back to "no platform default configured". (Implemented, ADR-094)
- **Usage references** — `loadRunnerUsageReferences()` computes every live and
  historical pointer at a runner (platform/project/flow defaults, flow-step
  remaps, active runs, historical run snapshots, scratch runs). The delete and
  disable guards key on this set.

## Runner slot intent resolution

Flow runner slots use the catalog as a hard-capability contract plus soft intent
metadata. Flow sessions first honor explicit overrides/bindings and compatible
configured defaults under the [session resolution contract](sessions.md#expectations).
The following intent matching rules apply when those choices have not resolved
the slot; consensus slots do not inherit session defaults:

- `capability_agent` is hard. A slot that asks for `claude` may only resolve to
  an enabled+ready `claude` runner; it must never fall back to `codex`,
  `gemini`, `opencode`, `mimo`, or `agy`.
- `model` and `provider.kind` are soft. One enabled+ready exact match on
  `(capability_agent, model, provider.kind)` resolves silently.
- More than one exact match is configuration ambiguity and raises
  `MaisterError("CONFIG")` so the project binds the slot explicitly.
- No enabled+ready runner for the requested `capability_agent` raises
  `MaisterError("EXECUTOR_UNAVAILABLE")`.
- When capability matches but no exact runner exists, the resolver chooses a
  same-capability fallback in this order: same base model after stripping one
  trailing bracket suffix (`claude-opus-4-8[1m]` → `claude-opus-4-8`), project
  default runner of that capability, then platform default runner of that
  capability. Disabled/not-ready defaults and defaults with another capability
  are skipped.

A soft fallback emits one `RunnerResolutionWarning` with
`code="runner_intent_soft_mismatch"`, `slotKey`, optional `sessionName`,
requested `{ capabilityAgent, model?, providerKind? }`, launched
`{ runnerId, capabilityAgent, model, providerKind }`, and an operator-facing
message such as `flow requested model=X/provider=Y, launched on runner R
(model=A/provider=B)`. The warning is returned by launch-options previews,
persisted on `run_sessions.resolution_warning`, appended as
`run.runner_resolution_warning` in the run event log after launch commit, and
shown on the run detail page. Warning payloads and logs never include provider
secrets, `env`, auth tokens, API keys, sidecar auth refs, or full provider
objects.

## Gemini/OpenCode/MiMo/Antigravity (`agy`) adapter-family contract (Implemented with readiness gates, ADR-084/ADR-085/ADR-239)

Gemini CLI, OpenCode, MiMo Code, and Antigravity CLI (`agy`) widen the runner catalog without changing
its ownership. They are new adapter families, not a new runner kind.

| Adapter    | Provider kinds                                     | Permission policies                         | Binary contract | Initial readiness                                                                                                             |
| ---------- | -------------------------------------------------- | ------------------------------------------- | --------------- | ----------------------------------------------------------------------------------------------------------------------------- |
| `gemini`   | `google_gemini`, `google_vertex`, `google_gateway` | `default`                                   | `gemini --acp`  | `NotReady` until CLI-native auth and SDK initialize/newSession smoke pass                                                     |
| `opencode` | `agent_native`                                     | `default`                                   | `opencode acp`  | Basic SDK initialize/newSession smoke passed locally; broader permissions/MCP/resume/model gates remain readiness constraints |
| `mimo`     | `agent_native`                                     | `default`                                   | `mimo acp`      | `NotReady` until binary is installed and SDK initialize/newSession smoke passes                                               |
| `agy`      | `agent_native`                                     | `default`, `dangerously_skip_permissions`   | `agy acp`       | Binary + `--version` probe verified on `agy 1.5.20`; generic smoke is advisory unless `error`; read-only/capability-enforcement/checkpoint remain smoke-gated |

Readiness reasons must distinguish these states:

- adapter id unsupported by this build;
- binary missing from PATH;
- explicit binary override path missing or non-executable;
- binary executable but version probe failed;
- binary executable but first-run state directory is not writable;
- provider kind unsupported by adapter;
- explicitly configured auth env ref missing;
- protocol initialize/newSession smoke missing or failed when the workflow
  requires the generic smoke result;
- read-only-session smoke missing, pending, skipped, stale, or failed when a
  `workspace: none | repo_read` standalone agent launch selects the adapter;
- resume/checkpoint strategy unsupported or unproven;
- model application channel unsupported or advisory-only;
- strict capability class unsupported by the resolved adapter.

The admin UI may let operators create disabled Gemini/OpenCode/MiMo/Antigravity (`agy`) runners before
all smoke gates pass, but it must not allow them as platform default or launch
targets until readiness is `Ready`.

## Read-only standalone capability evidence

`readOnlyCapable` is a descriptor-backed contract:

1. The static descriptor says the adapter family can support supervisor-side
   `readOnlySession` arbitration for standalone agent workspaces.
2. The static descriptor declares whether read-only-session smoke is `required`
   or `not_required` for that adapter family.
3. When smoke is required, supervisor diagnostics include adapter-specific
   `readOnlySession` evidence from a prompt/permission probe that exercised the
   adapter wire: write-like requests deny, read-like requests allow, unknown
   permission kinds deny, no HITL request leaks, and `pendingPermissions` stays
   empty.

The generic `smoke:acp` initialize/newSession path does not by itself prove the
permission wire. When invoked with `--read-only-session`, the smoke script opens
an ACP session and sends dedicated prompt probes. Nested
`smoke.readOnlySession.status="ok"` requires observed read-like allow,
write-like deny, and unknown-kind deny decisions. If those observations are
missing, the nested dimension is `error`, not `ok`.

The generic ACP smoke result (`adapter.smoke.status`) remains advisory for normal
runner readiness unless it is an explicit `error`; pending or skipped generic
smoke must not make an otherwise usable runner `NotReady`. Read-only standalone
launch is stricter: `workspace: none | repo_read` requires
`adapter.smoke.readOnlySession.status === "ok"` for any adapter whose descriptor
sets `readOnlySessionSmoke: required`; descriptors with
`readOnlySessionSmoke: not_required` do not perform this evidence gate. Missing,
pending, skipped, stale, or failed read-only-session evidence refuses the launch
with `MaisterError("EXECUTOR_UNAVAILABLE")` before worktree/cwd creation, run
insertion, or token issuance.

ADR-133 hardens this evidence contract (Implemented). Evidence is keyed by adapter
id, never `capability_agent`; the web and supervisor descriptor mirrors must
agree. Cache v1 remains valid for generic readiness; only nested read-only
`ok` evidence is derived as `stale` (a nested `error` remains `error`). Cache v2 adds a probe-contract version. Required evidence
is `ok` only when generic smoke is `ok`, the probe version matches, `checkedAt`
is not future-dated, and age is strictly less than seven days. The supported
producer invalidates old nested evidence before probing and writes `ok` only
after read allow, write deny, and unknown deny were all observed through ACP.
Diagnostics require `staleReason`: it is `probe_contract | freshness` exactly
when status is `stale`, otherwise `null`; UI copy branches on this
machine-readable discriminant, never on the English `reason`. The cache's
invalidation, probe, and final write run under one crash-released SQLite mutex,
so a generic smoke cannot be overwritten by an older read-only probe.

## Per-adapter materialization target (Implemented — capability composer, FR-C1/T0.4)

Each adapter family declares **how** MAIster places a run's materialized
capabilities (skills, subagents, MCP, config) so the spawned agent discovers
them. Web and supervisor own separate descriptor mirrors; contract tests keep
their adapter-id capability/evidence matrix aligned without a cross-process
runtime import. The web materializer dispatches from the web descriptor.

```ts
materialization: {
  mode: "cwd-dir" | "home-redirect";
  dir: string;            // cwd-relative subdir (cwd-dir) or the redirected home (home-redirect)
  redirectEnv?: string;   // env var the spawn sets to relocate the home (home-redirect only)
  supports: { skills: boolean; subagents: boolean; mcp: boolean; config: boolean };
}
```

Frozen 2026-06-16 against the locally-installed CLIs (claude 2.1.170, codex
0.125.0, gemini 0.46.0, opencode 1.16.2, mimo 0.1.0; extended 2026-12-06 with
agy 1.5.20). The redirect env and
`supports` set are verified from each CLI's `--help`/subcommands and bundle env
reads; the precise skill-write **subpath** per agent is proven by the
per-adapter smoke in T3.5 and tagged accordingly.

| Adapter    | mode            | dir / redirect env                             | layout                                                                                                                             | skills / subagents / mcp / config |
| ---------- | --------------- | ---------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------- | --------------------------------- |
| `claude`   | `cwd-dir`       | worktree `.claude/` (no redirect env)          | `skills/<slug>/SKILL.md`, `agents/<stem>.md`, `settings.local.json`                                                                | ✓ / ✓ / ✓ / ✓                     |
| `codex`    | `home-redirect` | `CODEX_HOME` → per-session composed dir        | `skills/<slug>/`, symlinked global `auth.json`+`config.toml`, MCP in `config.toml`                                                 | ✓ / ✗ / ✓ / ✓                     |
| `gemini`   | `cwd-dir`       | worktree `.gemini/` (no redirect env)          | `skills/<slug>/SKILL.md`; user auth/config stays in native `~/.gemini`; workspace `settings.json` can merge MCP/config when needed | ✓ / ✗ / ✓ / ✓                     |
| `opencode` | `home-redirect` | `OPENCODE_CONFIG_DIR`                          | `opencode.jsonc` (config+MCP), `agent/`; reads Claude-Code `.claude/skills` unless `OPENCODE_DISABLE_CLAUDE_CODE_SKILLS` _(T3.5)_  | ✓ / ✗ / ✓ / ✓                     |
| `mimo`     | `home-redirect` | `XDG_CONFIG_HOME`/`XDG_DATA_HOME` → `mimocode` | opencode-shaped; skills via `OPENCODE_SKILLS` / claude-compat _(T3.5)_                                                             | ✓ / ✗ / ✓ / ✓                     |
| `agy`      | `cwd-dir`       | worktree `.agents/` (no redirect env)          | `skills/<slug>/SKILL.md` (leased, preserves repo-tracked `.agents/skills/*`); native login stays in `~/.gemini/antigravity-cli`; Stage C/D `package-skill-home` refuses with `PRECONDITION` | ✓ / ✗ / ✓ / ✓                     |

Notes:

- For a projected package skill, `<slug>` in the discovery layout is its
  [physical alias](packages.md#member-names). The directory, `SKILL.md`
  name, prompt index and adapter invocation use the same alias.
- Read-only L2 is descriptor-selected: Claude uses its bounded
  `settings.local.json` tract; Codex, Gemini, OpenCode, MiMo, and `agy` select `none`.
  L1 permission arbitration and L3 dirt detection remain load-bearing.
- The OpenCode native-persona investigation did not establish a bounded,
  file-only runtime contract. ADR-133 therefore ships no OpenCode persona tract;
  only its proven skill-home materialization is active.

- **codex** does NOT auto-read cwd `.codex/skills` yet (openai/codex#21907) → it
  MUST use `home-redirect` with a **composed** `CODEX_HOME`: symlink the global
  `auth.json`/`config.toml` + per-skill symlinks of `~/.codex/skills/*`, then
  materialize the project `skills/` (**project wins on name collision**). Flip to
  `cwd-dir` when #21907 lands.
- **gemini** MUST NOT receive a per-run `GEMINI_CLI_HOME` for scratch capability
  skills. Gemini CLI merges user settings from native `~/.gemini/settings.json`
  with workspace settings under `<worktree>/.gemini/settings.json`, and discovers
  workspace skills from `<worktree>/.gemini/skills`. Keeping the native home is
  what preserves the operator's existing Gemini CLI login.
- **Gemini CLI-native auth** (`provider.kind: google_gemini` without
  `apiKeyEnv`) is left to Gemini CLI's native user configuration. MAIster does
  not call ACP `authenticate` and does not pass a Gemini API key in this mode;
  the spawned CLI reads the operator's default auth selection and credentials
  from `~/.gemini`.
- **Subagents stay claude-only** in this contract (FR-B3/FR-C4/D5): only `claude`
  has `subagents: true`. Empirically `opencode`/`mimo` expose a native `agent`
  surface (subagent-equivalent) and read Claude-Code `.claude/skills`; mapping
  MAIster subagents/skills onto them is recorded for a **future** widening and is
  NOT part of this contract — current scope materializes their MCP + (for
  skills, T3.5-verified) claude-compat skills only.
- A capability surface an agent genuinely lacks → that capability is delivered
  MCP-only or skipped with a run-time **WARN** (FR-E5), never a hard `CONFIG`.

## State machine

A runner row's observable lifecycle. `readiness_status` is recomputed
server-side on every create/update; `enabled` and deletion are explicit admin
actions. (All transitions Implemented.)

```mermaid
stateDiagram-v2
    [*] --> Enabled: POST (create)
    Enabled --> Enabled: PATCH (readiness recomputed)
    Enabled --> Disabled: PATCH enabled=false<br/>(refused if usage refs exist)
    Disabled --> Enabled: PATCH enabled=true
    Enabled --> Deleted: DELETE<br/>(refused if usage refs exist)
    Disabled --> Deleted: DELETE<br/>(refused if usage refs exist)
    Deleted --> [*]

    note right of Enabled
      readiness_status ∈ {Unknown, Ready, NotReady}
      derived by evaluateRunnerReadiness;
      only an enabled + Ready runner may be
      set as platform default.
    end note
```

## Process flows

**Partially implemented under [ADR-253](../decisions/adr-253.md) (`ISO-02`, `EDGE-ISO-14` implemented; protected remote runner smoke checks remain `Designed`).** A runner's restriction narrows the [effective isolation policy](execution-isolation.md#policy-resolution-and-limits). A change or clear advances its revision and invalidates prior readiness. A protected smoke check requires an authorized owner and a qualified profile before starting the adapter.

For enrolled supervisors, [Stage D readiness](execution-host-enrollment.md) ties a runner check to the named project, runner configuration, applied binding, negotiated workload profile and current observed build. The owner configures native credentials under the workload account. A live connection alone is insufficient for admission.

### Create (admin → POST)

```mermaid
sequenceDiagram
    participant A as Admin (/settings)
    participant M as AcpRunnerModal
    participant R as POST /api/admin/acp-runners
    participant DB as platform_acp_runners
    A->>M: Add runner (or "from preset")
    M->>M: validateRunnerDraft (adapter→providers/policies, env: refs, url)
    M->>R: buildCreateBody(draft)
    R->>R: requireGlobalRole("admin")
    R->>R: assertProviderSupported(adapter, kind, policy)
    R->>R: evaluateRunnerReadiness(...)
    R->>DB: INSERT ... onConflictDoNothing().returning({ id })
    alt returning() empty (id PK conflict — race-safe, no pre-SELECT)
        R-->>M: 409 CONFLICT (MaisterError)
    else inserted
        R-->>M: 201 { ok, id }
        M->>A: onSaved() → router.refresh()
    end
```

### Delete guard (admin → DELETE)

```mermaid
flowchart TD
    start([DELETE /api/admin/acp-runners/:id]) --> admin{requireGlobalRole<br/>admin?}
    admin -- no --> e403[403 UNAUTHORIZED]
    admin -- yes --> load{runner exists?}
    load -- no --> e409p[409 PRECONDITION]
    load -- yes --> refs[loadRunnerUsageReferences]
    refs --> guard{refs.length &gt; 0?}
    guard -- yes --> e409c[409 CONFLICT<br/>enumerate blockers]
    guard -- no --> del[DELETE row]
    del --> ok[204 No Content]
```

### Default-runner reconcile (admin → GET /settings) _(Implemented, ADR-094)_

The admin settings page fetches supervisor diagnostics, then runs
`reconcilePlatformRunners` before reading the catalog. It is the single writer of
stored runner readiness and the only path that materializes default runners.
When diagnostics are unavailable it is a no-op (last-known
readiness is preserved, not clobbered to `NotReady`).
The page always requests a fresh compute (`refresh=1`, Implemented — ADR-224);
the snapshot rules are in [host diagnostics](host-diagnostics.md).

```mermaid
sequenceDiagram
    participant A as Admin (/settings load)
    participant D as Supervisor /diagnostics
    participant RC as reconcilePlatformRunners
    participant DB as platform_acp_runners + runtime_settings
    A->>D: fetch diagnostics (refresh=1)
    alt diagnostics unavailable (null)
        A->>RC: reconcile(db, null)
        RC-->>A: no-op (preserve last-known readiness)
    else diagnostics available
        A->>RC: reconcile(db, diagnostics)
        RC->>DB: upsert-if-absent native default per available adapter
        RC->>RC: evaluateRunnerReadiness over all runner rows
        RC->>DB: persist runner readiness only for changed rows
        opt singleton absent and a Ready default exists
            RC->>DB: insert runtime_settings singleton at chosen default
        end
        RC-->>A: done
    end
    A->>DB: read rows (now honest)
```

## Steering (Implemented — ADR-182)

Steering injects a user message into an agent's RUNNING turn
([ADR-182](../decisions/adr-182.md)). Whether a session can be steered is an
adapter advertisement, never an adapter id:

- **Per session (authoritative).** The supervisor reads
  `initialize` → `_meta.steering.supported === true` once per ACP connection and
  records it on the session (`GET /sessions` `capabilities.steering.supported`,
  `POST /sessions` 201 `steeringSupported`, `session.created` payload
  `steeringSupported`). The manager persists it per incarnation
  (`run_session_incarnations.steering_supported`) at the create ACK and steers
  only when it is `TRUE`; NULL (not observed) and FALSE queue the message.
- **Per adapter family (informational).** The smoke script
  (`pnpm -C supervisor smoke:acp`) records the same field into the smoke cache
  entry; `/diagnostics` exposes it as `smoke.steering: {supported, checkedAt}`
  (`null` = no smoke evidence), and the admin runner-readiness surface shows it
  as a read-only "Steering" glyph. It never gates a launch.

The manager promises "delivered to the running turn", never "immediately":
when an injected message takes effect is the adapter's decision. The table
below is measured with `supervisor/scripts/measure-steering.ts`
(`MAISTER_MEASURE_STEERING=1`, real adapters, quiet host).

Measured 2026-09-26 on this host (adapter default models; `claude-agent-acp`
0.75.1, `codex-acp` 1.10.0). Scenario: "run `sleep 20` with your shell tool,
then print DONE", steered "print STEERED" on the first `tool_call` update.

| Family | Advertised | Outcome during a running tool call | `injected` latency | In-flight tool call | While a permission is pending | Extension frames on steer |
| --- | --- | --- | --- | --- | --- | --- |
| claude | yes | `injected`; the reply printed STEERED before DONE | 1 ms | not aborted — the prompt ran 35 s, past the 20 s sleep (the script observed no terminal `tool_call_update` status for it) | not observed — no permission was raised under this host's adapter configuration | none on steer (`_auth/status_update` only, emitted regardless) |
| codex | yes | `injected`; the reply printed STEERED before DONE | 2 ms | completed (`tool_call_update` `completed`; prompt 30 s) | not observed — no permission was raised under this host's adapter configuration | none on steer (`_auth/status_update` only, emitted regardless) |
| opencode | no (smoke 2026-09-26) | — (queued) | — | — | — | — |
| gemini | not measured — its `initialize` fails on this host ("client is no longer supported") | — | — | — | — | — |
| mimo | not measured — `initialize` timed out on this host | — | — | — | — | — |
| agy | no (`agy 1.5.20` spike 2026-12-06: `_meta.steering` absent) | — (queued) | — | — | — | — |

The `injected` latency is the adapter's acknowledgement, not the moment the
model acts on the text: in both families the running tool call was not
aborted (the sleep ran to its end) and the steered instruction was honoured in
the reply that followed it (STEERED before DONE). How long that takes depends
on what the turn is doing when the steer lands.

## Saving a revision-specific mapping (Implemented)

- The project mapping action names the enabled revision and declared slot. Validate the enabled pointer and pinned manifest at the write boundary, then upsert on the existing project/revision/slot key.
- Save a runner as `Mapped` and clear it as `Pending`. Removing a one-run override only restores configured resolution.
- A definitive failed save keeps the selection. A missing receipt leaves the save unconfirmed until an authorized scoped read or intentional retry confirms the value.

## Expectations

- A `platform_acp_runners.id` MUST be unique and match `^[A-Za-z0-9._-]+$`; a
  duplicate-id `POST` MUST return `MaisterError("CONFLICT")` (409), never a raw
  DB unique-violation 500. (Implemented)
- `DELETE /api/admin/acp-runners/{runnerId}` MUST return **204** only when
  `loadRunnerUsageReferences` returns zero references; otherwise it MUST return
  `MaisterError("CONFLICT")` (409) and MUST NOT delete the row. (Implemented)
- The DELETE guard MUST block on ANY usage reference kind — symmetric with the
  `assertCanDisable` guard used for `enabled=false`. (Implemented)
- `DELETE`/`PATCH` against an unknown `runnerId` MUST return
  `MaisterError("PRECONDITION")` (409). (Implemented)
- Every catalog write (`POST`/`PATCH`/`DELETE`) MUST require global role
  `admin`; a non-admin MUST receive 403 before any mutation. (Implemented)
- Secret material MUST persist only as `env:NAME` references; a raw token MUST
  be rejected with `MaisterError("CONFIG")` (422) and MUST NEVER be returned to
  the client or logged. (Implemented)
- Runner `env` values MAY be raw strings or `env:NAME` references; the map is
  editable through the create/edit modal and PATCH API. Values that start with
  `env:` but are not valid `env:NAME` references MUST be rejected with
  `MaisterError("CONFIG")` (422). (Implemented)
- `readiness_status`/`readiness_reasons` MUST be computed by
  `evaluateRunnerReadiness` on every `POST`/`PATCH`; caller-provided readiness
  MUST be ignored. (Implemented)
- A runner's `adapter`/`capability_agent` MUST be immutable after creation; the
  `PATCH` body MUST NOT accept an `adapter` field. (Implemented)
- `provider.kind` and `permission_policy` MUST be members of the runner's
  adapter support set; a mismatch MUST be rejected with
  `MaisterError("CONFIG")` (422). (Implemented)
- For `gemini`, `opencode`, `mimo`, and `agy`, readiness MUST remain `NotReady` unless
  diagnostics prove the binary can execute in the supervisor environment; a
  generic ACP smoke `error` also makes the adapter unavailable. Pending/skipped
  generic smoke is advisory for normal readiness, but a read-only standalone
  launch MUST require `adapter.smoke.readOnlySession.status="ok"` unless that
  adapter is explicitly documented as not requiring read-only-session smoke.
  (Implemented with ADR-084/ADR-085/ADR-090/ADR-239 gates)
- OpenCode installed-but-not-initializable MUST be distinct from OpenCode
  missing: a first-run writable-state failure is a readiness reason, not a raw 500. (Implemented, ADR-084)
- Gemini `loadSession` MUST NOT satisfy MAIster checkpoint readiness until an
  SDK smoke proves it preserves the checkpoint invariant. (Implemented gate,
  ADR-084)
- Setting `platform_runtime_settings.default_runner_id` MUST target an
  `enabled`, `Ready` runner; otherwise `MaisterError("PRECONDITION")` (409). (Implemented)
- The runner catalog MUST be readable and mutable only from the admin-gated
  `/settings` page, which MUST be reachable from the admin section of
  `web/components/chrome/left-rail.tsx`. (Implemented)
- After any catalog mutation the UI MUST re-fetch authoritative state via
  `router.refresh()` (no optimistic readiness). (Implemented)
- `reconcilePlatformRunners` MUST be the single writer of runner
  `readiness_status` outside the create/edit path: it recomputes runner readiness for ALL rows from live
  supervisor diagnostics and persists a row ONLY when its status or reasons
  changed (no `updated_at` churn). (Implemented, ADR-094)
- Native `anthropic`/`openai` readiness MUST be treated as adapter-binary
  availability, NOT credential verification — `evaluateRunnerReadiness` performs
  no API-key/login check for those kinds; the UI MUST label a `Ready` native
  runner "Available (ambient credentials — key/login not verified)", never an
  unqualified "Ready". (Implemented, ADR-094)
- When supervisor diagnostics are unavailable (null), the reconcile MUST be a
  no-op — it MUST NOT clobber runners to `NotReady`, materialize defaults, or
  write the singleton. (Implemented, ADR-094)

## Edge cases

- **Duplicate id on create** → `MaisterError("CONFLICT")` (409) via a race-safe
  insert (`onConflictDoNothing()` + empty `returning()`), never a pre-insert
  `SELECT` — two concurrent POSTs both passing a SELECT would surface a raw
  Postgres `23505` as a 500. See [error-taxonomy.md](../error-taxonomy.md).
- **Delete of a referenced runner** → `MaisterError("CONFLICT")` (409) listing
  the blocking kinds (platform/project/flow default, flow-step remap, active
  run, historical run snapshot, scratch run); the NOT-NULL FK
  `default_runner_id` is a second, DB-level guard for the platform-default case.
- **Unknown runnerId** on PATCH/DELETE → `MaisterError("PRECONDITION")` (409).
- **Adapter/provider/policy mismatch** → `MaisterError("CONFIG")` (422).
- **Raw (non-`env:`) secret** in a provider field → `MaisterError("CONFIG")` (422).
- **Gemini/OpenCode/MiMo/Antigravity (`agy`) runner created before binary install or required smoke passes** → row may be saved as
  disabled or `NotReady`, but launch/default selection is refused.
- **OpenCode binary exists but cannot create its state directory** → `NotReady`
  with an operator-visible writable-state reason; no launch attempt.
- **Gemini checkpoint requested before `loadSession` is proven compatible** →
  readiness refusal or `CHECKPOINT`, never a silent `newSession` fallback.

## Linked artifacts

- **API contract:** [`api/web.openapi.yaml`](../api/web.openapi.yaml) —
  `getAdminAcpRunners`, `postAdminAcpRunner`, `patchAdminAcpRunner`,
  `deleteAdminAcpRunner`.
- **Decision:** [ADR-065](../decisions.md#adr-065), [ADR-084](../decisions.md#adr-084-acp-adapter-families-for-gemini-cli-and-opencode), [ADR-085](../decisions.md#adr-085-mimo-code-as-a-distinct-acp-adapter-family), [ADR-094](../decisions.md#adr-094) (default-runner materialization + honest readiness), [ADR-239](../decisions.md#adr-239-antigravity-cli-agy-as-a-distinct-acp-adapter-family) (`agy` ACP adapter family).
- **Related domains:** [executors.md](executors.md) (resolution + routing),
  [readiness.md](readiness.md) (readiness evaluation),
  [instance-config.md](instance-config.md) (host roots / host tools on the same
  page), [capability-catalog.md](capability-catalog.md),
  [model-catalog.md](model-catalog.md) (model discovery + application, ADR-076).
  **(Implemented)** The platform MCP server admin CRUD (`platform_mcp_servers`
  table, `/api/admin/mcp-servers` routes, settings panel) mirrors this runner
  CRUD pattern precisely — same usage-guard delete, same `onConflictDoNothing`
  duplicate-id protection, same `admin`-only gate (ADR-065 precedent), and since
  ADR-179 the SAME value grammar as runner `env`: whole-value
  `literal | env:NAME`, one validator, literals accepted and only warned under a
  secret-shaped key. The key/value rows control is the same shared component.
  See [`mcp-management.md`](mcp-management.md).
- **Rail surface:** the left-rail "Runners readiness" block
  ([`../screens/chrome/left-rail.md`](../screens/chrome/left-rail.md)) surfaces
  each adapter's configured runners read-only (identity + enabled/readiness, no
  secrets) in a hover popover, with an admin-only click-through to this
  `/settings` catalog.
- **Errors:** [error-taxonomy.md](../error-taxonomy.md) —
  `CONFIG | CONFLICT | PRECONDITION`.
- **Source:** `web/app/api/admin/acp-runners/route.ts`,
  `web/app/api/admin/acp-runners/[runnerId]/route.ts`,
  `web/lib/acp-runners/native-defaults.ts` (ADR-094 reconcile),
  `web/lib/acp-runners/usage.ts`, `web/lib/acp-runners/runner-form.ts`,
  `web/components/settings/acp-runners-panel.tsx`,
  `web/components/settings/acp-runner-modal.tsx`,
  `web/components/settings/add-button.tsx` (shared `/settings` Add button),
  `web/components/chrome/left-rail.tsx`,
  `web/components/chrome/runners-readiness-rail.tsx`,
  `web/app/(app)/settings/page.tsx`.
