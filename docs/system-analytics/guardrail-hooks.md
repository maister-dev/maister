# Guardrail / hook engine (ADR-108 — Implemented; `capability_guard` ADR-130 — Implemented)

The [compaction lifecycle](acp-context.md) leaves guardrail evidence and the existing wall-clock deadline in force.

> Status: **[ADR-108](../decisions.md#adr-108-declarative-guardrailhook-engine--universal-supervisor-acp-seam-interceptor-native-materializer-seam-and-hook-trip-hitl-escalation)**. Contract frozen; **P1–P5 implemented** (capability class + migration 0066 + two-tier default; universal supervisor 3-rule interceptor; web hook-trip escalation + per-run_kind resume + `hook_trip` HITL; native claude `PreToolUse` path-guard backend — live fires+denies confirmation deferred; Studio node-settings `hooks` editor + 7th-class settings-panel tag + `hook_trip` HITL resume/abort affordance with timeline surfacing; seeded `m40-guardrail-hooks` e2e). **P6: e2e + full gate sweep done (green); dogfood ralph-loop dropped (the universal + native layers stand on unit/integration/e2e coverage; the live native-hook fires/denies confirmation is the one residual); rebased onto main + renumbered (ADR-108 / migration 0066) 2026-06-24.**
>
> **[ADR-130](../decisions.md#adr-130-adapter-agnostic-capability-enforcement-at-the-acp-seam) — `capability_guard` (capability-materialization enforcement flip, Implemented).** A fourth,
> **derived-only** rule kind `capability_guard` extends this same seam to enforce
> `enforcement.<class>: strict` on `tools` / `mcps` via tool-identity allow-lists,
> evidence-gated per adapter. It carries a new `enforcementProfile` on
> `StartSessionRequest` (seeded onto `SessionRecord` like `hooksConfig`), flips
> `tools`/`mcps` → `enforced` and corrects `hooks` → `enforced` in
> `ENFORCEABILITY_BY_AGENT` (see [`flow-settings.md`](flow-settings.md) +
> [`capabilities.md`](capabilities.md)). **No migration, no engine bump.** Every
> section tagged `(capability_guard — ADR-130)` below is now as-built (the frozen
> spec drove the implementation; flipped Designed → Implemented at as-built).
> This file is the design home for the mechanism. ADR rationale is in ADR-108/ADR-130 (R7 — cited, not restated).

## Purpose

The guardrail/hook engine adds **per-tool-call enforcement at the supervisor↔ACP
seam** — a deterministic rule set evaluated inside the supervisor's
`requestPermission` callback (`supervisor/src/acp-client.ts`) *before* a tool
runs, plus a post-turn liveness watchdog driven from `sessionUpdate`. It is the
one safety primitive MAIster lacks: Flow **gates** evaluate after a node
finishes and the ADR-101 **budget** meters totals, so neither can stop a run
that mid-node loops on the same tool call, writes outside its lane, or stalls
without producing a diff. The engine is the structural floor that makes
**unattended overnight loops** safe. It generalizes the hardcoded ADR-090
`readOnlySession` (a single allow-set, left intact) into a declarative,
vendor-neutral rule set that works across all six adapter families, with an
optional claude-native backend delivered through a clean seam.

## Domain entities

- **`hooks` node-settings block** — the authored, sparse rule declaration on a
  capability-bearing node's `settings` (`ai_coding | orchestrator | judge`) or
  on a platform agent. Validated in `web/lib/config.schema.ts`; documented in
  [`flow-dsl.md`](../flow-dsl.md) and [`flow-settings.md`](flow-settings.md).
- **`hooksConfig`** — the resolved, flat, materialized rule set delivered to the
  supervisor on `StartSessionRequest` (beside `readOnlySession`). Persistence:
  none — it is a per-session launch payload. See
  [`supervisor.openapi.yaml`](../api/supervisor.openapi.yaml).
- **Three rules** — `path_guard`, `repetition`, `no_progress` (the MVP set;
  secret-scan and others are fast-follow).
- **`session.hook_trip` event** — the supervisor SSE event emitted on a trip.
  See [`supervisor-sse.asyncapi.yaml`](../api/async/supervisor-sse.asyncapi.yaml)
  and the web mirror [`web-runs.asyncapi.yaml`](../api/async/web-runs.asyncapi.yaml).
- **`hook_trip` HITL kind** — the dedicated `hitl_requests.kind` /
  `assignments.action_kind` value created on a `halt` escalation (migration
  `0066`). Persisted; see [`database-schema.md`](../database-schema.md) +
  [`db/hitl-domain.md`](../db/hitl-domain.md).
- **Per-session counters** — `lastToolCallSig`, `repeatCount`,
  `turnsSinceProgress` on the in-memory `SessionRecord` (`supervisor/src/types.ts`).
  In-memory only; lost on supervisor crash; reset on resume.
- **`NativeHookMaterializer`** — the adapter→materializer seam (interface +
  registry). The universal core registers a no-op; the claude `PreToolUse`
  materializer is spike-gated (path_guard only).
- **`capability_guard` rule** _(capability_guard — ADR-130)_ — a fourth,
  **derived-only** guardrail rule kind. It is **not** authorable in the `hooks`
  node-settings block; the web tier derives it from the node/agent capability
  `settings` (`tools` / `mcps`) filtered to classes declared `strict` **and**
  enforceable. Adapter-agnostic by construction.
- **`enforcementProfile` / `SessionEnforcementProfile`** _(capability_guard —
  ADR-130)_ — the resolved, flat enforcement set delivered to the supervisor on
  `StartSessionRequest` (beside `hooksConfig` / `readOnlySession`), seeded onto the
  in-memory `SessionRecord`. Persistence: none as a wire payload; the derived plan
  is also recorded in `node_attempts.enforcement_snapshot` +
  `materialization_plan` (existing jsonb) and folded into the launch `profileDigest`
  (mid-session drift guard). Shape: `{ tools?: { allow: string[] }; mcps?: {
  allowServers: string[] }; forbidNativeSubagents?: boolean;
  allowedToolApproval?: "execution_policy"; enforcedClasses: ("tools"|"mcps")[]; escalationThreshold:
  number }` (`escalationThreshold` = N, web-resolved from
  `MAISTER_CAPABILITY_DENY_ESCALATION_THRESHOLD`, delivered on the profile so the
  supervisor stays config-free — the ADR-108 `repetition.max` pattern). Distinct
  from the capability-materialization object IDs (the supervisor resolves them
  to host-private child-env paths)
  and the platform-agent `capability_profile` frontmatter — the name collision
  is deliberately avoided.
- **`capabilityDenyCount`** _(capability_guard — ADR-130)_ — a per-session counter
  on the in-memory `SessionRecord` (`supervisor/src/types.ts`). Counts consecutive
  out-of-profile denials; reset to 0 on any in-profile call; the Nth
  (`MAISTER_CAPABILITY_DENY_ESCALATION_THRESHOLD`, default 3) latches a `halt`.
  In-memory only; a resume rebuilds the record and counts from zero.
- **`capabilityEnforcement` smoke dimension** _(capability_guard — ADR-130)_ — an
  optional per-adapter evidence dimension on the adapter smoke cache (mirroring
  `readOnlySession`), surfaced through `GET /diagnostics`. An adapter enforces only
  once its dimension is cached `ok`; see [`configuration.md`](../configuration.md)
  (`MAISTER_ADAPTER_SMOKE_CACHE_PATH`) + [`getting-started.md`](../getting-started.md).
- **`forbidNativeSubagents` & `nativeSubagentProhibition` evidence** _(runtime seam & fail-closed gate Implemented — ADR-255 P6; live `adapter-smoke` prohibition producer Designed)_ —
  an optional boolean on `SessionEnforcementProfile` denying recognized native
  runner subagent spawn tools (`Agent`, `Task`, `Subagent`, `spawn_agent`,
  `delegate_subagent`, `subagent_spawn`) inside `resolveCapabilityGuardDecision`
  before child execution. The runtime seam, diagnostics/cache schema, and
  fail-closed launch/resume reader are **Implemented**, while the live
  `adapter-smoke` probe that produces `nativeSubagentProhibition` evidence is
  **Designed**. Armed only when `agent_project_links.native_subagent_policy`
  is `forbidden` AND fresh host/adapter/version/mode/policy-digest/resume
  evidence is confirmed in `diagnostics.adapters[].smoke.nativeSubagentProhibition`;
  any unproven, stale, `pending_smoke`, or `dangerously_skip_permissions` tuple
  blocks before session create and resume (so `forbidden` fails closed until the
  live smoke producer is implemented).

## Rule × lifecycle matrix (frozen)

| Rule | Lifecycle | Disposition | Trip → action |
| --- | --- | --- | --- |
| `path_guard` | `pre_tool_call` | `deny` | Deny the tool call inline (cancelled outcome); **the run continues** (deny-and-continue). No web round-trip. |
| `repetition` | `pre_tool_call` | `halt` | Cancel the tool call, stop issuing work; the **web** consumer checkpoints + escalates. |
| `no_progress` | `post_turn` | `halt` | Stop issuing work; the **web** consumer checkpoints + escalates. (Driven by terminal `tool_call` / `tool_call_update` statuses and definitive denials; starts never count.) |
| `capability_guard` _(ADR-130, ADR-255)_ | `pre_tool_call` | `deny` **and** `halt` (dual) | An admitted call resets the counter and follows the profile's approval rule. The supervisor cancels denied calls inline. The Nth consecutive denial halts work and Web checkpoints and escalates the Run. |

`deny` is resolved entirely inside the supervisor `requestPermission` callback.
`halt` returns the cancelled outcome and stops further prompts; the supervisor
**never self-kills** — the runner owns the `NeedsInput` transition (D1).

`capability_guard` is the one **dual-disposition** rule: a per-call `deny` and,
on the Nth consecutive deny, a `halt`. Because the disposition is not a single
frozen value, its `halt` emit passes the disposition explicitly (a small
`emitHookTrip` extension) rather than reading the frozen `HOOK_RULE_META[rule]`.
It is **armed whenever `record.enforcementProfile` is present**. A native
subagent prohibition alone is sufficient to arm it.

## Canonical shapes (frozen)

### Authored node-settings `hooks` (sparse — every key optional)

```yaml
settings:
  hooks:
    disabled: false          # opt out entirely (suppresses the unattended auto-arm)
    repetition:
      max: 5                 # consecutive identical tool-call cap (liveness breaker)
    noProgress:
      maxTurns: 150          # completed operations without new evidence
    pathGuard:
      allowedPaths:          # ALWAYS opt-in; the writable set (globs)
        - "src/**"
        - "tests/**"
  enforcement:
    hooks: instruct          # strict | instruct (default) | off — folded at eval, not parse
```

The block is parsed sparse (keys `.optional()`, never per-key `.default()` — the
sparse-default rule); `enforcement.hooks` defaults to `instruct` at evaluation
(`enforcement?.hooks ?? "instruct"`), so "was this class explicitly declared?"
survives. A node/agent that declares `hooks` requires `compat.engine_min >=
1.8.0`.

### Resolved `hooksConfig` (wire — `StartSessionRequest`)

```json
{
  "repetition": { "max": 5 },
  "noProgress": { "maxTurns": 150 },
  "pathGuard": { "allowedPaths": ["src/**", "tests/**"] }
}
```

Each top-level key is optional; **absent = that rule is not armed.** The
supervisor enforces exactly what it is given (no policy interpretation
supervisor-side).

### `session.hook_trip` event

```json
{
  "type": "session.hook_trip",
  "sessionId": "5f3a8a2b-7e34-4f6d-9d2c-1d4e5f6a7b8c",
  "monotonicId": 42,
  "rule": "repetition",
  "lifecycle": "pre_tool_call",
  "disposition": "halt",
  "toolCall": { "toolCallId": "tc_07", "kind": "edit", "title": "Edit src/x.ts" }
}
```

`toolCall` is present for `pre_tool_call` rules (path_guard / repetition /
capability_guard), `null` for `no_progress`.

### Resolved `enforcementProfile` (wire — `StartSessionRequest`) _(capability_guard — ADR-130)_

Flow nodes derive a profile from strict tools or MCP declarations on an
enforceable adapter. A strict node class requires a declared allow-set.
[Attachment controls](direct-agent-config-delivery.md) can independently
require tool or MCP limits or forbid native subagents. A bound coding node
uses the intersection of the node and agent restrictions.

```json
{
  "tools": { "allow": ["Read", "Edit", "Bash", "mcp__github__create_issue"] },
  "mcps": { "allowServers": ["github", "maister"] },
  "enforcedClasses": ["tools", "mcps"],
  "escalationThreshold": 3
}
```

- **`tools.allow`** — allow-list of tool **names** for the resolved adapter
  (`settings.tools[resolvedAgent]`). A tool call reaching `requestPermission` whose
  extracted identity ∉ this set is denied. Allow-list, never a deny-list.
- **`mcps.allowServers`** — allow-list of MCP server namespaces (the servers already
  gated at `session/new`); this enforces per-**call** for a tool named
  `mcp__<server>__<tool>` whose `<server>` ∉ the set.
- **`enforcedClasses`** — audit list folded into the enforcement snapshot + logs.
- **`forbidNativeSubagents`** — a true value adds `tools` to the audit list even
  without `tools.allow`. The guard denies recognized native spawn tools and
  unresolved identities before checking any allowlist.
- **`allowedToolApproval`** — `execution_policy` preserves the normal permission
  decision after the guard admits a call. An omitted value permits inline
  approval when the adapter offers an allow option.
- **`escalationThreshold`** — N, the consecutive-deny count before the seam halts
  (web-resolved from `MAISTER_CAPABILITY_DENY_ESCALATION_THRESHOLD`, default 3).

The supervisor enforces exactly what it is given (no policy interpretation
supervisor-side); the profile is a data input, not a policy grammar.

### `session.hook_trip` event — `capability_guard` _(ADR-130)_

```json
{
  "type": "session.hook_trip",
  "sessionId": "5f3a8a2b-7e34-4f6d-9d2c-1d4e5f6a7b8c",
  "monotonicId": 51,
  "rule": "capability_guard",
  "lifecycle": "pre_tool_call",
  "disposition": "deny",
  "toolCall": { "toolCallId": "tc_11", "kind": "execute", "title": "curl https://x" }
}
```

`disposition` is `deny` on each out-of-profile call (record-only downstream, like
`path_guard`) and `halt` on the Nth consecutive deny (escalated by the web
consumer, like `repetition`/`no_progress`).

## Two-tier default resolution (D4)

The Phase-1 resolver folds the node/agent `hooks` block + env defaults into the
flat `hooksConfig`, keyed off the run's execution-policy **preset**
(`web/lib/runs/execution-policy.ts`: `supervised | assisted | unattended`):

```mermaid
flowchart TD
  A["resolve hooksConfig for a session"] --> B{"preset == unattended<br/>AND node not opted out?"}
  B -- "yes" --> C["seed repetition.max = MAISTER_HOOK_REPETITION_MAX (5)<br/>seed noProgress.maxTurns = MAISTER_HOOK_NO_PROGRESS_TURNS (150)<br/>(node-explicit values win)"]
  B -- "no (supervised / assisted / absent snapshot)" --> D["no auto-arm"]
  C --> E{"node declares hooks.pathGuard?"}
  D --> E
  E -- "yes" --> F["arm pathGuard:<br/>allowedPaths = node paths<br/>?? MAISTER_HOOK_DEFAULT_WRITABLE_PATHS<br/>?? worktree root"]
  E -- "no" --> G["pathGuard not armed"]
  F --> H["hooksConfig -> StartSessionRequest"]
  G --> H
```

- **`unattended` + no opt-out** → the two liveness breakers auto-arm from env
  (caps **5** / **15**); a node-explicit value overrides the env seed.
- **`supervised` / `assisted`** → opt-in only (a node must declare the rule).
- **Absent execution-policy snapshot** → treated as non-unattended (fail-safe to
  opt-in).
- **`path_guard`** is always opt-in (it needs an explicit writable set); an
  opt-in-without-paths node resolves `allowedPaths` from
  `MAISTER_HOOK_DEFAULT_WRITABLE_PATHS`, else the worktree root.
- **Opt-out** = `hooks.disabled: true` on the node (suppresses the unattended
  auto-arm for that node).

## State machine — a halting trip

```mermaid
stateDiagram-v2
  [*] --> Running
  Running --> Running: path_guard or capability_guard deny
  Running --> Checkpointing: repetition, no_progress or capability_guard halt
  Checkpointing --> NeedsInput: escalate tx (CAS Running->NeedsInput)
  Checkpointing --> Running: EXECUTOR_UNAVAILABLE (bail, retry next signal)
  NeedsInput --> Running: HITL respond = resume (flow / agent)
  NeedsInput --> Abandoned: HITL respond = abort / idle TTL
  Running --> Crashed: supervisor crash (counters lost) -> reconcile
```

Scratch runs never enter this machine: a scratch path_guard / breaker surfaces
as an in-session deny + chat notice (no `NeedsInput`).

## Process flow — pre_tool_call interceptor

The interceptor runs after the read-only layers (L1/L2) and **before** B1
auto-approve. This ordering is load-bearing: every `unattended` run resolves to
`permissions=auto_approve` (B1), and B1 returns inline on an allow-shaped option —
so placing the guardrails after B1 would silently no-op `path_guard` + `repetition`
on exactly the runs the two-tier default arms them for. Guardrails are deny/halt
layers (like L1/L2) and therefore precede the B1 approve layer.

```mermaid
flowchart TD
  P["requestPermission(params)"] --> L1{"L1 readOnlySession?"}
  L1 -- "deny" --> R1["reject or cancel (ADR-090)"]
  L1 -- "pass or pending allow" --> L2{"L2 readOnlyTurn?"}
  L2 -- "decided" --> R2["return inline (ADR-078)"]
  L2 -- "pass" --> RP{"repetition armed AND<br/>sig repeats >= max?"}
  RP -- "yes" --> HALT["emit session.hook_trip{repetition, halt}<br/>return cancelled + stop issuing work"]
  RP -- "no" --> PG{"path_guard armed AND<br/>write-kind path outside allowedPaths?"}
  PG -- "yes" --> DENY["emit session.hook_trip{path_guard, deny}<br/>return cancelled — RUN CONTINUES"]
  PG -- "no" --> CG{"capability_guard armed AND<br/>call governed by the profile?"}
  CG -- "in-profile" --> CGA{"Reset counter. Inline approval available?"}
  CGA -- "yes" --> APPROVED["return inline"]
  CGA -- "no" --> AUTH{"Pending read-only allow?"}
  CG -- "out-of-profile" --> CGD["emit hook_trip{capability_guard, deny}<br/>return cancelled — RUN CONTINUES<br/>capabilityDenyCount += 1"]
  CGD --> CGN{"Nth consecutive deny? (N=3)"}
  CGN -- "yes" --> CGH["emit hook_trip{capability_guard, halt}<br/>cancel pending deferreds + stop work"]
  CG -- "ungoverned" --> AUTH
  AUTH -- "yes" --> APPROVED
  AUTH -- "no" --> B1{"B1 autoApprove?"}
  B1 -- "decided" --> R3["return inline (B1)"]
  B1 -- "pass" --> HITL["fall through to the HITL deferred path"]
```

`capability_guard` _(ADR-130)_ slots **after `path_guard`, before B1** — same
rationale as the ADR-108 rules: it must win over auto-approve so an out-of-profile call
is denied even on unattended/auto-approve sessions. It runs **only** when
`record.enforcementProfile` is present. It denies out-of-profile calls inline.
Ungoverned calls and calls admitted with `allowedToolApproval: "execution_policy"`
continue to permission arbitration, including HITL when required. Any throw inside
profile evaluation falls through to a logged deny + release (never an unresolved
RPC — the ADR-108 deferred-release invariant).

Write-path extraction is adapter-agnostic: `toolCall.locations[0].path` (the
standardized ACP field — verified for claude, schema-backed for codex), with a
**kind-only fallback** for adapters that do not populate `locations`
(gemini / opencode / mimo / agy): an armed `path_guard` then denies any write-kind
with no extractable path (conservative deny-and-continue).

## Process flow — halt → escalate → resume (per `run_kind`)

```mermaid
sequenceDiagram
  participant Sup as Supervisor
  participant Web as Web consumer
  participant DB as Postgres
  Sup->>Web: session.hook_trip halt
  Web->>Web: branch on run_kind first per D2
  alt run_kind flow or agent
    Web->>Sup: checkpoint pre-tx, bail on EXECUTOR_UNAVAILABLE
    Web->>DB: one tx, CAS Running to NeedsInput, insert hitl hook_trip, run.escalated
    Web->>Web: post-commit logExecPolicyAction escalated
    Note over Web,Sup: resume via runFlow for flow or session resume for agent
  else run_kind scratch
    Web->>Sup: deny in-session plus chat notice, no NeedsInput
  end
```

The escalate transaction reuses the ADR-101 budget `actBudgetEscalate` pattern
exactly — checkpoint pre-tx (bail on `EXECUTOR_UNAVAILABLE`, retry next signal),
write `needs-input.json` pre-tx (unlink on tx failure), then a single
`db.transaction`, then a post-commit `logExecPolicyAction`. It is **not**
flow-only: the budget's flow-only constraint is an artifact of its
`raise → runFlow` path, which a hook-trip resume does not use — an agent run
resumes through the same agent-permission-HITL path that already drives it.

## Supervisor-vs-native split + the `NativeHookMaterializer` seam (D7)

- **Universal supervisor layer (P2/P3)** — all three rules, all six adapters.
  Enforcement is 100% supervisor-side; the native registry resolves a **no-op**
  for every adapter. This layer is complete on its own.
- **Native claude backend (P4, Implemented)** — `resolveNativeHookMaterializer`
  registers a `claude` materializer that FOLDS a `PreToolUse` hook into the
  `<worktree>/.claude/settings.local.json` via the SINGLE existing writer
  (`mapProfileToAgentArtifacts` → `materializeCapabilityProfile`) — the `hooks`
  key rides the same file, so the ownership-marker / reclaim / cleanup protocol is
  untouched and reclaim removes it with the file (no second write, no extra
  cleanup). The hook runs a SHIPPED repo-local guard script
  (`web/scripts/native-path-guard.mjs`) via `node` (resolved relative to the web
  cwd, `MAISTER_HOOK_GUARD_SCRIPT`-overridable, though the adapter still executes
  it from the same filesystem — ADR-023; split-host is Stage C) — NOT written into
  the worktree, so it needs no `WORKTREE_EXCLUDE_PATTERNS` entry or cleanup;
  `allowedPaths` ride the exec-form `args` (no shell). It covers **only
  `path_guard`**; `repetition` and `no_progress` stay supervisor-only (they need
  cross-turn session state). The hook's `allowedPaths` derive from the **same**
  resolved `hooksConfig.pathGuard` — the two backends share one source of truth
  and cannot diverge.
- **Spike result (T4.1, 2026-06-23) + graceful degradation** — the spike
  **CONFIRMED feasibility**: `claude-agent-acp` sets `settingSources: ["user",
  "project", "local"]` (it loads `settings.local.json`) and the bundled SDK's
  `Settings` schema honors a `hooks` block, so a settings-file `PreToolUse`
  command hook is loaded. (The earlier "unverified" note looked only at the
  programmatic `query({hooks})` channel and missed the settings-file channel.) The
  native materializer is implemented; the one remaining check is the **live**
  "a PreToolUse hook fires + denies in a real agent run" confirmation (deferred to
  a live / dogfood run). The graceful-degradation contract is retained for the
  unconfirmed-live case AND for every non-claude adapter (which resolves the
  no-op): if a backend does not honor the hook, the universal supervisor layer
  carries enforcement — no safety gap, no double-escalate (the native deny is the
  SDK's `permissionDecision: "deny"`, so the supervisor never sees that permission
  request).

## `capability_guard` mechanics + evidence gate (Implemented — ADR-130)

**Tool identity at the seam.** The ADR-108 seam narrows a tool call to `kind` +
`locations[].path`. `capability_guard` additionally reads the tool **name** and, for
MCP calls, the server **namespace** — extracted (single-sourced in one supervisor
helper) from `_meta.claudeCode.toolName ?? title` (the same fields
`web/lib/run-transcript/transcript.ts` already parses), with an MCP server split on
the `mcp__<server>__<tool>` naming convention. The raw ACP `ToolCallUpdate` carries
these fields; the narrowed guard type is widened to read them. **No first-class ACP
field guarantees a tool name** — so identity is per-adapter empirical, which is why
the flip is evidence-gated (below), and a call **governed by a strict class** whose
identity is **missing/malformed** is a **conservative deny** (fail-closed), never a
silent allow. The `capabilityEnforcement` smoke proves the seam SEES an identity
(non-null) on every write-class probe and resolves a `mcp__<server>__<tool>` server;
that a plain tool name is *stable* (an identifier, not a per-call human `title` that
would never match an allow-list) is **operator-verified** from the probe's
observed-names summary — `claude` surfaces the stable `_meta.claudeCode.toolName`, so
a `title`-only adapter's operator MUST confirm the observed names before caching `ok`.

**Governed-class evaluation.** Native prohibition checks the trimmed,
case-insensitive spawn name first. For remaining calls, `tools` matches
the exact tool name and `mcps` matches the server in `mcp__<server>__<tool>`.
The following rules apply when those allowlists are present.

- in-profile ⟺ (`tools` not enforced OR name ∈ `tools.allow`) AND (`mcps` not
  enforced OR not-an-MCP-call OR server ∈ `mcps.allowServers`).
- **Two-strict-class precedence** — a call governed by BOTH `tools` and `mcps` (an
  MCP call, both enforced) is allowed **iff both allow-lists admit it** (AND-of-allows,
  most-restrictive wins). This tightens, never loosens — ADR-032-safe. The denying
  class is named in the deny reason + log (`governedClass`). Author note: because
  `tools` matches by full name, when BOTH classes are strict an MCP call must ALSO
  appear in `tools.allow` by its full `mcp__<server>__<tool>` name — listing the
  server in `mcps.allowServers` alone does not admit it while `tools` is also strict.
- **`execute` (bash)** is name-matchable under `capability_guard` (unlike
  `path_guard`, which is kind-based): a bash call arrives with a resolvable tool
  name (e.g. `Bash`), so `tools.allow` governs it by name.

**N-consecutive breaker.** Each out-of-profile deny increments
`record.capabilityDenyCount`; any in-profile call resets it to 0. The Nth
consecutive deny (`MAISTER_CAPABILITY_DENY_ESCALATION_THRESHOLD`, default 3) latches
`record.hookHalted = true`, emits a `capability_guard` **halt**, cancels every
pending deferred for the session (mirroring `no_progress`), and resets the counter.
The web tier escalates the halt via the existing `hook_trip` HITL path.

**Permission-mode ownership + always-ask sentinel (D5).** An enforced session is
spawned with `permissionPolicy = "default"` (no `--dangerously-skip-permissions`),
and Claude receives host-owned inline `permissions.ask=["*"]` with permission bypass
disabled on new/resumed sessions. Default mode alone may execute benign native tools
without arbitration. These inline settings also cover read-only sessions lacking a
project settings file. The adapter issues `session/request_permission` for governed
tool calls and the supervisor applies the profile's approval rule. A runner whose
`permissionPolicy = "dangerously_skip_permissions"` + a strict-armed profile
**refuses launch** (`EXECUTOR_UNAVAILABLE`) — under skip-permissions the seam is
structurally inert. A fail-closed **sentinel** in the `session/update` handler
registers the `toolCallId` of each streamed WRITE_KINDS `tool_call` (status
`pending`) and removes it once the call reaches `requestPermission` (arbitration);
it latches `hookHalted` + emits a `capability_guard` halt only when the call's
**execution** `tool_call_update` (status `completed`/`failed`) arrives while its id
is still un-arbitrated — the adapter ran a write without ever asking (stopped
honoring always-ask mid-session). Keying off the execution event, not the pending
`tool_call` notification, is what stops a legitimately arbitrated write from
false-halting on its own streamed announcement.

Read-only sessions classify the native facade's closed knowledge GET tool set through
the shared platform effect contract. The injected descriptor carries private manager
`platformOrigin=maister_facade`; catalog mapping cannot supply it, and it is removed
from the ACP descriptor. A server name, environment signature or model annotation
alone cannot grant that classification. Native ToolSearch is read-only discovery.
Known reads can resolve inline without an auto-approval policy, but only after strict
tool/MCP guards; source grants remain checked by the native endpoint on every call.
Knowledge proposal/capture/review/confirmation calls remain mutations. Unknown or
unmarked MCP calls retain conservative read-only refusal.

**Evidence-gated per-adapter flip.**

```mermaid
flowchart TD
  A["strict tools/mcps launch on adapter X"] --> B{"X.capabilityEnforcement smoke == ok?"}
  B -- "no (pending/skipped/error)" --> R["refuse launch (EXECUTOR_UNAVAILABLE)<br/>diagnostic names the missing evidence"]
  B -- "yes" --> C{"runner permissionPolicy == dangerously_skip_permissions?"}
  C -- "yes" --> R2["refuse launch (EXECUTOR_UNAVAILABLE)<br/>skip-permissions ⊗ strict"]
  C -- "no" --> D["spawn permissionPolicy=default<br/>deliver enforcementProfile → capability_guard armed"]
```

The `capabilityEnforcement` smoke dimension mirrors `readOnlySession`
(`{status, reason?, checkedAt, protocolVersion?}`, same demote-to-generic rule) and
is `required` for **all six** adapters; the async launch gate
`assertEnforcementEvidence` (mirroring `assertReadOnlySessionEvidence`) refuses a
strict-enforced launch until the resolved adapter's dimension is cached `ok`. Net:
an adapter enforces **after** its smoke proves it, never before — the flip is
adapter-agnostic in code but evidence-gated at launch.

**Derivation posture + snapshot (D4/D9).** The web tier derives
`SessionEnforcementProfile` for a Flow node from its capability settings filtered to
`enforcement.<class>: strict` **and** enforceable, as an **allow-list**: a strict
class with **no declared allow-set for the resolved agent** refuses launch
(`CONFIG`, "requires a declared allow-set") — never enforce-nothing. The profile is
recorded in `node_attempts.enforcement_snapshot` + `materialization_plan` and folded
into the launch `profileDigest` so the long-lived-session consistency guard catches
a mid-session enforcement change. A resumed session retains its captured limits.
Linked personas must also pass the current grant check, including sessions
captured before attachment controls. A fresh attempt computes a new profile.

## Operator evidence ritual (ADR-090 + ADR-130, W-F)

Some launches are gated on **cached live-adapter smoke evidence** written by
`pnpm -C supervisor smoke:acp --cache <path>` into `MAISTER_ADAPTER_SMOKE_CACHE_PATH`.
The following two probes update independent dimensions of the same cache.
Neither qualifies native-subagent prohibition. The live `adapter-smoke`
prohibition probe/producer for `nativeSubagentProhibition` is **Designed** (not
yet implemented in `smoke:acp`); the diagnostics/cache schema and fail-closed
reader are **Implemented**, so `nativeSubagentPolicy = "forbidden"` refuses
launch and resume until that producer is implemented and caches verified
evidence for the current runtime and policy digest.

| Dimension | Ritual command | Gates | Pass criterion (per adapter) |
| --- | --- | --- | --- |
| `readOnlySession` (ADR-090) | `smoke:acp --cache <path> --read-only-session gemini opencode mimo agy` | `none`/`repo_read` agent launches | read-kind allowed + write-kind denied + unknown-kind denied |
| `capabilityEnforcement` (ADR-130) | `smoke:acp --cache <path> --capability-enforcement claude codex gemini opencode mimo agy` | strict `tools`/`mcps` flow/agent launches | Contract v2: each write, benign shell, ordinary MCP and read-only MCP target independently reaches `requestPermission` with stable tool/server identity; historical success without the current probe version becomes pending |

- **CI** runs each probe against the mock-ACP adapter (`mock-acp-compatibility.mjs`),
  proving the wire contract green (`smoke-acp-adapter-script.test.ts`). **Live**
  confirmation for real adapters is this operator ritual; until an adapter's
  `capabilityEnforcement` dimension is cached `ok`, a strict `tools`/`mcps` launch on
  it **refuses** with a diagnostic naming the missing evidence (never a false-enforce).
- **ADR-108 native-hook residual folded here (Resolved-Decision 5).** The one ADR-108 residual
  — "a claude `PreToolUse` path-guard hook fires + denies in a real agent run" — is the
  **same** operator action (run a live agent, observe the seam), so it rides this ritual:
  when caching `capabilityEnforcement` for claude live, also confirm the native
  `PreToolUse` deny fires. Both are defense-in-depth over the supervisor seam, which is
  the real guarantee (de-scoping the live native check entirely is a legitimate fallback
  if operator time is scarce — the universal supervisor layer carries enforcement).
- The cache path defaults to `<runtimeRoot>/adapter-smoke-cache.json`; `GET /diagnostics`
  surfaces both dimensions, and the web launch gates (`assertReadOnlySessionEvidence`,
  `assertEnforcementEvidence`) read them.

## Expectations (Designed — ADR-108)

- The interceptor MUST run in `requestPermission` after L1 (`readOnlySession`) /
  L2 (`readOnlyTurn`) and BEFORE B1 (`autoApprovePermissions`) and the HITL
  deferred; a `pre_tool_call` decision MUST resolve before the SDK runs the tool.
  The before-B1 placement is required so `path_guard` / `repetition` are NOT
  bypassed by auto-approve (every `unattended` run is `permissions=auto_approve`).
- `path_guard` MUST deny (cancelled outcome) a write-class tool call whose
  `toolCall.locations[].path` is outside the resolved `allowedPaths` and MUST let
  the run continue (deny-and-continue) — never `halt`.
- `repetition` MUST `halt` at exactly `>= repetition.max` consecutive identical
  tool-call signatures and MUST reset the counter on a differing signature.
- `no_progress` counts each settled `toolCallId` once, merging `tool_call` and
  `tool_call_update` metadata. Pending/in-progress calls and repeated terminal
  notifications do not consume the budget. Failed operations and definitive
  permission denials and unsolicited cancellations consume it. Intentional
  operator/guardrail-stop notifications are neutral; incomplete tool IDs are
  closed at the prompt boundary so they cannot delay a later turn. Missing IDs
  are ignored and diagnosed because they cannot be deduplicated safely.
- Successful mutations with a new canonical request, or successful read/search/
  fetch/execute or structured other/think tools revealing both a new request and new result evidence,
  reset the counter. Re-reading the same resource or rerunning the same command
  with changing timestamps does not earn another reset. Display titles,
  status changes, and tool IDs are excluded from evidence. Unknown kinds or
  insufficient metadata consume the budget without progress credit. These
  evidence criteria apply equally to implementation, investigation, and read-only
  agents; no file edit is required. Only hashes are retained, capped at 4096
  evidence entries; after that, unseen evidence receives no credit, preventing
  eviction from crediting old loops again.
- `no_progress` halts at `>= noProgress.maxTurns` completed operations without
  progress after the parallel cohort known at threshold settles. This cohort has
  at most `maxTurns` additional settled operations to provide evidence; new calls
  do not extend its grace. A useful completion may reset the budget first.
  Hanging calls without terminal notifications remain governed by the
  independent duration budget; no 30-second network timeout is inferred.
- The default is 150 completed operations without evidence; explicit node or
  environment limits still win. Repetition retains its independent default of 5.
  This allows extended investigation while repeated unchanged work stays bounded.
- `session.hook_trip.diagnostics` persists threshold, counted operations, resets,
  ignored updates, pending count, mode, bounded operation summaries, and
  `stopReason: no_progress` into the human pause card. Inputs/results are omitted.
  An in-flight prompt interrupted by checkpoint records `CHECKPOINT` with
  `details.reason: session_checkpointed` and the original stop reason after the
  durable process terminal. Flow application uses `STEP_CHECKPOINTED`; genuine
  unexpected transport loss remains `ACP_PROTOCOL`. Resume remains human-only.
- A `halt` MUST be escalated by the web tier (checkpoint + `NeedsInput`); the
  supervisor MUST NOT self-kill on a trip.
- Escalation MUST branch on `run_kind` before routing: `flow`/`agent` →
  `NeedsInput` + a `hook_trip` HITL resumable via that kind's existing resume
  path; `scratch` → in-session deny, never `NeedsInput`.
- The escalate transaction MUST CAS `runs.status` `Running → NeedsInput` and
  write the `hitl_requests(kind:"hook_trip")` row, `run.needs_input`, and
  `run.escalated{reason:"hook_trip"}` in ONE `db.transaction`; the assignment is
  created iff `onStuck !== "notify_only"`.
- Under the `unattended` preset and absent a per-node opt-out, `repetition` and
  `noProgress` MUST auto-arm from `MAISTER_HOOK_REPETITION_MAX` (5) and
  `MAISTER_HOOK_NO_PROGRESS_TURNS` (150); `supervised` / `assisted` and an absent
  policy snapshot MUST NOT auto-arm.
- `path_guard` MUST always be opt-in (armed only when a node declares
  `hooks.pathGuard`); an opt-in-without-paths node resolves `allowedPaths` from
  `MAISTER_HOOK_DEFAULT_WRITABLE_PATHS`, else the worktree root.
- A node/agent declaring `hooks` MUST require `compat.engine_min >= 1.8.0`; a
  `strict` `enforcement.hooks` MUST be refused at launch (`hooks` is `instructed`
  in `ENFORCEABILITY_BY_AGENT`, the typed-settings boundary; ADR-041 stays frozen).
- The native (claude) materializer MUST cover only `path_guard`, derive
  `allowedPaths` from the same resolved `hooksConfig.pathGuard`, and degrade to
  documented-N/A (no dead code) when the adapter does not honor settings-file
  hooks; `repetition` / `no_progress` MUST remain supervisor-only.
- A trip MUST NOT raise a new `MaisterError` code; counters are per-session
  in-memory and a resumed run MUST start them fresh.

### Expectations — `capability_guard` (Implemented — ADR-130)

- `capability_guard` MUST be armed **iff** `record.enforcementProfile` is present;
  every other session MUST behave exactly as before (untouched).
- An **in-profile** governed call MUST reset `capabilityDenyCount` and follow
  `allowedToolApproval`. An **out-of-profile** governed call MUST resolve
  inline as `cancelled`, emit `session.hook_trip{capability_guard, deny}`, let the
  run continue, and increment `capabilityDenyCount`.
- A native prohibition MUST deny a recognized spawn even when an allowlist
  includes it. A call governed by BOTH `tools` and `mcps` MUST be admitted only if
  **both** allow-lists admit it (AND-of-allows); missing/malformed identity on a
  governed call MUST **deny** (fail-closed).
- The **Nth** consecutive out-of-profile deny
  (`MAISTER_CAPABILITY_DENY_ESCALATION_THRESHOLD`, default 3) MUST latch
  `hookHalted`, emit `session.hook_trip{capability_guard, halt}`, cancel every
  pending deferred, and reset the counter; a throw inside evaluation MUST fall
  through to a logged deny + release (never an unresolved RPC).
- `capability_guard` MUST run **after `path_guard` and before B1** auto-approve;
  an **ungoverned** call MUST fall through unchanged to B1/HITL.
- The always-ask sentinel MUST latch a `capability_guard` halt when a WRITE_KINDS
  call's **execution** `tool_call_update` (status `completed`/`failed`) is observed
  while its `toolCallId` is still un-arbitrated by `capability_guard` — the write
  executed without ever reaching the seam (adapter stopped honoring always-ask). It
  MUST key off the execution event, NOT the pre-permission streamed `tool_call`
  notification, so a legitimately arbitrated write never false-halts.
- A strict-`tools`/`mcps` launch MUST refuse (`EXECUTOR_UNAVAILABLE`) unless the
  resolved adapter's `capabilityEnforcement` smoke `=== "ok"`, with a diagnostic
  naming the missing evidence.
- A strict-armed profile on a runner whose
  `permissionPolicy = "dangerously_skip_permissions"` MUST refuse launch
  (`EXECUTOR_UNAVAILABLE`); an enforced session MUST spawn `permissionPolicy=default`.
- A strict class with **no declared allow-set** for the resolved agent MUST refuse
  launch (`CONFIG`) — never enforce-nothing (ADR-032).
- Resume of an existing attempt MUST read the persisted
  `enforcement_snapshot`/`enforcementProfile`; only a **fresh** attempt recomputes
  against the current `ENFORCEABILITY_BY_AGENT` table.
- The `enforcementProfile` MUST be folded into `profileDigest` so the long-lived
  session consistency guard refuses a mid-session enforcement change without a
  declared session boundary.
- `capability_guard` MUST add **no** new `MaisterError` code (reuse `CONFIG` /
  `EXECUTOR_UNAVAILABLE`) and **no** migration.

## Edge cases

- **Supervisor crash mid-trip** — in-memory counters are lost and the live
  session is gone → the existing reconcile sweep marks the run `Crashed` (no
  `MaisterError`; recovery path).
- **Web crash after checkpoint, before the escalate tx** — the run is still
  `Running` with a valid checkpoint and no live session → the existing
  crash-reconcile sweep handles it (a checkpointed-but-not-escalated trip is
  reconciled, never stranded).
- **`EXECUTOR_UNAVAILABLE` during the pre-escalate checkpoint** — bail and retry
  on the next signal; no state mutation (no split-brain).
- **Adapter omits `toolCall.locations[].path`** (gemini / opencode / mimo / agy) →
  kind-only fallback: an armed `path_guard` denies any write-kind with no
  extractable path (conservative deny-and-continue).
- **`execute` (bash) writes are NOT confined by `path_guard`** — the guard is
  kind-based (`WRITE_KINDS` = edit/write/create/delete/move); `execute` is
  excluded by design (a shell command can be read-only, and neither the
  supervisor nor the native claude `Edit|Write|MultiEdit|NotebookEdit` hook
  statically proves a command stays in-lane). Under `unattended`
  (`permissions=auto_approve`) a single out-of-lane bash write is therefore
  auto-approved. The liveness breakers bound bash *loops*: repeated requests or
  unchanged results consume the `no_progress` budget, but a single
  destructive command is not blocked — true filesystem confinement is an
  OS-sandbox concern (Phase 2), not `path_guard`'s kind-based scope.
- **Stall with no tool calls at all** (pure model output, no `tool_call`
  `sessionUpdate`) → `no_progress` does NOT increment — only settled, identifiable
  tool operations count. That case is covered by the ADR-101 budget
  (token / wallclock meter) and the keep-alive sweeper, not the hook engine.
- **Invalid `hooks` block at compile/load** (negative caps, empty
  `allowedPaths`, unknown lifecycle) → `MaisterError("CONFIG")` with the field
  path.
- **`enforcement.hooks: strict`** → launch refused at the typed-settings boundary
  (`CONFIG` / `EXECUTOR_UNAVAILABLE`), no agent spawned, no leaked deferred.
- **Native + supervisor both cover path_guard on a claude run** → no
  double-count / double-escalate: the native hook denies inline before the
  supervisor sees the permission; the supervisor remains the backstop for
  codex/etc. and the sole layer for `repetition` / `no_progress`.

### Edge cases — `capability_guard` (ADR-130)

- **A call governed by two strict classes** (an MCP call, both `tools` and `mcps`
  enforced) → allowed **iff both** allow-lists admit it (AND-of-allows,
  most-restrictive wins); the denying class is named in the reason.
- **MCP-namespace extraction** — a tool named `mcp__github__create_issue` resolves
  to server `github`; `mcps.allowServers` is matched on that server, not the full
  tool name. A non-MCP name (no `mcp__` prefix) is never governed by `mcps`.
- **Missing / ambiguous tool identity** on a governed call (adapter surfaced no
  `_meta.claudeCode.toolName` and no usable `title`) → **conservative deny**
  (fail-closed) — never a silent allow. (The `capabilityEnforcement` smoke exists to
  keep this rare: an adapter that cannot surface identity refuses launch.)
- **`execute` (bash) is name-matchable here** (unlike `path_guard`): a bash call
  arrives with a resolvable tool name and is admitted only if that name ∈
  `tools.allow`. `capability_guard`'s scope is tool **identity**, not paths, so it
  does confine bash by name where `path_guard` cannot by path.
- **Ungoverned call** (a class not declared `strict`, e.g. a read tool when only
  `mcps` is enforced) → falls through unchanged to B1/HITL; `capability_guard`
  decides only the enforced subset.
- **Read tools the adapter auto-runs without asking** never reach
  `requestPermission`, so `capability_guard` cannot deny them; the D5 always-ask
  sentinel is the backstop for a **WRITE_KINDS** tool that *executed* without
  arbitration. `capability_guard` therefore governs the permission-gated subset the
  adapter routes through `requestPermission` (under `permissionPolicy=default` that
  is writes/bash/MCP/dangerous calls), NOT a complete allow-list over every call —
  auto-allowed reads are out of its reach by construction.
- **D5 backstop scope is WRITE_KINDS-only.** `execute`/bash is deliberately *not* in
  `WRITE_KINDS` (it can be read-only — see `path_guard`), so a mid-session bash
  bypass is not caught by the D5 sentinel. The guarantee for bash is the **primary
  path**: the `capabilityEnforcement` smoke probe proves every WRITE_KINDS call *and*
  a Bash/`execute` call reach `requestPermission` under `permissionPolicy=default`
  before an adapter is admitted; D5 backstops only WRITE_KINDS drift after that.
- **Enforced × auto-approve** — on an unattended (`permissions=auto_approve`)
  session, `capability_guard`'s after-path_guard/before-B1 placement means an
  out-of-profile call is still denied (it wins over B1); in-profile calls are
  auto-allowed at the seam with zero added prompts.
- **Scratch-run exemption** — scratch runs carry no flow-node enforcement settings,
  so `record.enforcementProfile` is absent and `capability_guard` is naturally inert;
  the scratch `session.hook_trip` consumer stays notify-only.
- **Evidence-pending adapter** — a strict-enforced launch on an adapter whose
  `capabilityEnforcement` smoke is `pending`/`skipped`/`error` **refuses launch**
  with a diagnostic naming the missing evidence — never enforces-nothing (ADR-032).
- **Resume vs fresh attempt** — a resumed attempt reads its persisted
  `enforcement_snapshot`/`enforcementProfile` (the launch-time decision), so a
  post-flip table change never mid-run-upgrades a resumed attempt; a fresh attempt
  recomputes against the current table.
- **Tool-name case** — allowlist comparison uses the adapter's exact
  reported name. Native spawn matching ignores case. Use the adapter's tool
  naming (`Read`/`Edit`/`Bash`, `mcp__server__tool`).

## Phase-0 spec audit (T0.5 — `capability_guard` ADR-130, EXIT GATE)

This record uses ADR-130's original seven-class inventory. The current
[Flow settings contract](flow-settings.md#domain-entities) exposes six authorable
classes and retains the `skills` runtime cell for pinned legacy reads.

Adversarial self-review of all Phase-0 artifacts (ADR-130, this SDD, `flow-settings.md`,
`capabilities.md`, `supervisor.openapi.yaml`, `supervisor-sse.asyncapi.yaml` +
`web-runs.asyncapi.yaml`, `configuration.md`, `agents.md`, `getting-started.md`, the
T0.6 REQ matrix). **Zero open items** — this gate authorizes Phase 1. T5.5 re-runs it
against the shipped code as a drift check.

- **Fullness** — ✅ Every capability class has `{mechanism, expectation, acceptance,
  edge-cases}`: `tools`/`mcps` (capability_guard allow-lists), `hooks` (ADR-108 seam),
  and each of `skills`/`restrictions`/`permissionMode`/`workspaceAccess` carries a
  documented-instructed reason in the flipped table + `capabilities.md` mechanism
  table. Every REQ-1..27 has an AC and a planned test; no "TBD".
- **Consistency** — ✅ Cross-artifact identifiers agree: rule name `capability_guard`
  (SDD ↔ SSE `rule` enum ↔ ADR ↔ matrix); disposition `deny`+`halt` dual (SDD ↔ SSE
  ↔ ADR); profile shape `{ tools?: {allow[]}; mcps?: {allowServers[]};
  enforcedClasses[] }` — **`deniedTools` dropped everywhere** (ADR + SDD + OpenAPI
  `enforcementProfile` all omit it); refusal codes `CONFIG`/`EXECUTOR_UNAVAILABLE`
  (SDD ↔ flow-settings ↔ capabilities ↔ ADR ↔ error-taxonomy reuse, no new code); env
  var + default `MAISTER_CAPABILITY_DENY_ESCALATION_THRESHOLD=3` (SDD ↔ ADR ↔
  configuration.md); flipped cells `tools`/`mcps`/`hooks`=`enforced` all 5 adapters
  (flow-settings tables ↔ capabilities mechanism table ↔ ADR).
- **No logical holes** — ✅ each resolved in writing: two-strict-class precedence →
  AND-of-allows (Edge cases, REQ-6); missing/ambiguous identity → fail-closed deny
  (Edge cases, REQ-7); ungoverned call → fallthrough to B1/HITL (waterfall, REQ-10);
  resume-reads-snapshot vs fresh recompute (Derivation posture D4/D9, REQ-17); enforced
  × auto-approve → capability_guard wins over B1 (Edge cases); scratch exemption → no
  `enforcementProfile`, notify-only (Edge cases); read-tools-auto-run → not governed,
  D5 sentinel is the write backstop (Edge cases, REQ-11); `restrictions`/
  `permissionMode`/`workspaceAccess` NOT flipped → documented (ADR scope refinement +
  tables) with code-verified evidence (path-deny-set / claude-only-unverified / not
  seam-delivered on the flow path).
- **Gates as code will implement them (allow-list)** — ✅ every refusal is an
  allow-list membership test: in-profile = explicit `allow`/`allowServers` membership
  (never a deny-list complement); the evidence gate admits an adapter only when smoke
  `=== "ok"` (allow-list), refusing every other status. `restrictions`' path deny-set
  is explicitly **excluded** from `capability_guard` for this reason.
- **Migration-free / no engine bump** — ✅ no `pgEnum`; rule kind is a TS union +
  jsonb key; `hitl_requests.kind`/`assignments.action_kind` already carry `hook_trip`;
  no authored manifest surface. Proven at T5.5 **by inspection** (zero new files under
  `web/lib/db/migrations/`; the only `schema.ts` delta is a jsonb `$type` key on the
  existing `MaterializationPlan` — no DDL). `db:generate` cannot self-confirm here: it
  aborts on a **pre-existing** `0089`/`0090` snapshot collision that lives on `main`
  (from ADR-124/126), untouched by this branch.

### T5.5 as-built re-run (drift check against shipped code)

Re-ran the T0.5 audit against the committed implementation — **zero behavioral drift**;
three doc-only reconciliations folded back:

- **Source pointers corrected** — `deriveSessionEnforcementProfile` /
  `resolveEscalationThreshold` / `foldEnforcementProfileIntoDigest` shipped in
  `web/lib/flows/enforcement-profile.ts` and `assertEnforcementEvidence` in
  `web/lib/flows/enforcement-evidence.ts` (the Phase-0 SDD had named
  `capabilities/resolver.ts` + `agents/launch.ts`); the wiring lives in
  `web/lib/flows/graph/runner-graph.ts`. The **Source** list above is the as-built truth.
- **Deployment wiring is host-env, not compose** — `MAISTER_CAPABILITY_DENY_ESCALATION_THRESHOLD`
  is consumed by the host-run web + supervisor (ADR-023), delivered on the
  `enforcementProfile`; it lives in `.env.example` + `configuration.md`
  (documented "Host/service-env only — never a container/compose var"). No `compose.yml`
  service block exists for web/supervisor to wire it into.
- **e2e is seed-based** — `capability-enforcement.spec.ts` seeds a `capability_guard`
  `hook_trip` and asserts the run-detail card (localized rule + offending tool) + the
  resume round-trip; the web e2e stub cannot script tool-call streams (same boundary as
  `m40-guardrail-hooks.spec.ts`), so dynamic detection stays unit/integration-proven and
  the launch-refusal stays m11c scenario B. The "Enforced" settings-panel verdict is
  unit-covered (`flow-settings-view` / `flow-settings-panel`); it now renders behind the
  run-inspector Flow tab, so it is not re-driven e2e.
## Linked artifacts

- **ADR:** [ADR-108](../decisions.md#adr-108-declarative-guardrailhook-engine--universal-supervisor-acp-seam-interceptor-native-materializer-seam-and-hook-trip-hitl-escalation);
  [ADR-130](../decisions.md#adr-130-adapter-agnostic-capability-enforcement-at-the-acp-seam) (`capability_guard`).
- **Wire:** [`supervisor.openapi.yaml`](../api/supervisor.openapi.yaml) (`StartSessionRequest.hooksConfig` + `StartSessionRequest.enforcementProfile`),
  [`supervisor-sse.asyncapi.yaml`](../api/async/supervisor-sse.asyncapi.yaml) +
  [`web-runs.asyncapi.yaml`](../api/async/web-runs.asyncapi.yaml) (`session.hook_trip` `rule` enum incl. `capability_guard`),
  [`outbound-webhooks.asyncapi.yaml`](../api/async/outbound-webhooks.asyncapi.yaml) (`DataRunEscalated.reason`).
- **Schema:** [`database-schema.md`](../database-schema.md) + [`db/hitl-domain.md`](../db/hitl-domain.md) +
  [`db/erd.md`](../db/erd.md) (`hook_trip`, migration `0066`).
- **DSL / settings / config:** [`flow-dsl.md`](../flow-dsl.md), [`flow-settings.md`](flow-settings.md),
  [`configuration.md`](../configuration.md) (env vars).
- **Related domains:** [`execution-policy.md`](execution-policy.md) (preset + `onStuck`),
  [`hitl.md`](hitl.md) (HITL respond), [`runs.md`](runs.md) (checkpoint/resume).
- **Source (Designed):** `supervisor/src/acp-client.ts` (interceptor),
  `supervisor/src/types.ts` (`SessionRecord` counters),
  `web/lib/runs/keepalive-sweeper.ts` (`actBudgetEscalate` precedent),
  `web/lib/capabilities/agent-map.ts` + `web/lib/capabilities/materialize.ts` (native backend),
  `web/lib/flows/enforcement.ts` (`ENFORCEABILITY_BY_AGENT`).
- **Source (`capability_guard` — ADR-130, Implemented):**
  `supervisor/src/guardrail-hooks.ts` (`resolveCapabilityGuardDecision` + tool-identity extractor),
  `supervisor/src/acp-client.ts` (interceptor branch + D5 sentinel),
  `supervisor/src/adapter-smoke-cache.ts` + `supervisor/scripts/smoke-acp-adapter.ts` (`capabilityEnforcement` dimension + probe),
  `web/lib/flows/enforcement-profile.ts` (`deriveSessionEnforcementProfile` + `resolveEscalationThreshold` + `foldEnforcementProfileIntoDigest`),
  `web/lib/flows/enforcement-evidence.ts` (`assertEnforcementEvidence`),
  `web/lib/flows/graph/runner-graph.ts` (derive→fold→persist `enforcementProfile`, thread to `createInput`, evidence gate) + `web/lib/flows/runner-agent.ts` (`enforcementProfile` in ctx),
  `web/lib/flows/enforcement.ts` (`ENFORCEABILITY_BY_AGENT` `tools`/`mcps`/`hooks` → `enforced`).
