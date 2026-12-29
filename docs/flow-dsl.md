# Flow DSL Reference

This document describes the Flow DSL used by `flow.yaml` manifests inside
Flow plugins, plus how the runner interprets it.

Package install, trust, enablement, upgrade, rollback, and removal are tracked
separately from the DSL itself. See
[`system-analytics/flow-packages.md`](system-analytics/flow-packages.md) for
the package lifecycle (ADR-021).

Authored Flows use the same `flow.yaml` DSL. The platform `/flows` editor may
store invalid draft YAML while an author is working, but publish/export/install
requires the manifest and graph validation described in this document. Authoring
does not run `setup.sh`, scripts, agents, or hooks.

### Media forms (Designed)

A package using a Structured Ask v2 declaration requires engine 3.17.0 and admission for its declared media bindings. Named outputs resolve to a sealed attachment before the form opens. A file answer becomes a canonical attachment ID in the native output. A declared and authorized consumer gets the verified file. [Media question contract](system-analytics/media-questions.md)

### Structured Ask forms

A `form` node can use a version 1 Structured Ask document in
`settings.form_schema` when the Flow requires engine 3.16.0 or later. Both
inline and referenced declarations use the same validator. Existing
`form_schema` documents retain their behavior, and `output.result.schema`
continues to use the result grammar. See the
[Structured Ask contract](system-analytics/structured-ask.md#version-1-declaration-and-answer).

For dependent questions, ask only independent questions in the first request.
Use that answer to choose the next round. A section organizes questions in
the form. Flow transitions or the next agent turn determine what to ask next.

## Node types

A Flow is a directed graph declared through `nodes[]`. Every node has a unique
`id`, a typed lifecycle, and explicit transitions. The executable node types are
`ai_coding`, `orchestrator`, `consensus`, `judge`, `cli`, `check`, `human`,
and `form`; unsupported `steps[]` manifests are rejected at every persisted
ingest boundary. An id is a 1–128-character safe path segment: it starts with
an ASCII letter or digit and may then use letters, digits, `.`, `_`, or `-`.
The reserved ids `__proto__`, `constructor`, and `prototype` are invalid.

## Plain-workspace result-only declaration (Designed runtime, T20.1)

A coordinator package declares this closed manifest contract:

```yaml
compat: { engine_min: 3.12.0 }
execution: { workspace: none, completion: result }
result:
  export:
    schema: ./schemas/diagnosis.json
    from: [diagnose]
    required: true
```

The declaration is optional. Absence preserves the existing repository lifecycle
and does not add defaults or rewrite retained manifests. A present declaration
requires both literal values, no additional keys and a declared engine minimum
of at least 3.12.0. It never supplies an owner, user, grant or repository: ownership
comes from the server's project or company binding. A required result export is
mandatory; process exit or agent prose does not replace it.

The initial contract admits `ai_coding`, `orchestrator`, `human` and `form` nodes.
It refuses other node types, repository context mounts, writable workspace access,
launch setup/probes, repository `diff`/`commit_set` outputs, repository plan
review and pre-finish gates before admission. Human review uses
explicit `human`/`form` nodes, and output validation uses the existing required
result contract. The initial native path refuses package/node `mcps`, node
`restrictions`, `tools`, `settingsProfile`, `artifactAccess`,
`enforcement`, `hooks`, implicit AI/coordinator finish review and
permission-mode overrides. Current reviewed professional policy supplies the
exact native knowledge MCP-only surface. Role and runner policies still require
action-time preflight; metadata cannot grant tools or cooperation rights.

Engine 3.12.0 executes this explicit native subset through the existing graph
driver, node/command/result ledgers and current reviewed company binding. Older
engines refuse the declaration before execution. See
[the specialist runtime contract](system-analytics/specialist-runtime.md).

The company prompt context uses `assignment.id`, `assignment.inputRevision`,
`assignment.inputSha256` and the exact frozen objective fields: `objective`,
`expectedOutcome`, `input`, `targetIds`, `inputRefs`, `constraints`,
`expectedResult`, and `verification`. It supplies the real `run.id` and company
`run.owner`, with no `task`, task attempt number or `run.projectSlug`. Strict
references to repository-only paths fail. Shared executor/steps/artifacts and
filtered environment keep their existing semantics. Native dispatch, explicit
form/human waits, required results, cancellation and checkpoint/restart recovery
are qualified with controlled ACP; real companion/stand qualification is separate.

Explicit retry and rework workspace policies must be `keep`. Omitted retry
workspace policy still defaults to repository checkpoint rewind and is refused
for this declaration. Human `allowTakeover` and `allowFurtherTracks` are refused
because their repository delivery paths are outside this subset.

## Flow graph node lifecycle (Implemented)

> **Status.** Flow graph v1 — the `nodes[]` manifest, node-lifecycle
> compile, the append-only `node_attempts` ledger, the review-driven rework
> loop, and gate execution — is **Implemented**, shipped on the
> `feature/m11a-flow-graph-lifecycle` branch. Sub-parts that landed
> separately are tagged
> inline: the node `settings` block → **Implemented (typed-settings subset)** (typed
> shape + launch-time enforcement boundary; capability-reference resolution and
> per-session materialization are **Implemented** — capability materialization,
> ADR-041/044); typed artifact instances
> (`input.requires` / `output.produces`) → **Implemented** (typed artifacts,
> ADR-037/038). Decisions:
> [ADR-026](decisions.md#adr-026-flow-graph-manifest-v1-nodes--engine-version-bump),
> [ADR-027](decisions.md#adr-027-append-only-node_attempts-run-ledger),
> [ADR-028](decisions.md#adr-028-full-featured-gate-execution-in-m11a-m15-re-scoped),
> [ADR-029](decisions.md#adr-029-split-m11-into-m11a--m11b--m11c). The node
> lifecycle state machine, traversal, staleness, and rework loop are drawn in
> [`system-analytics/flow-graph.md`](system-analytics/flow-graph.md).

The graph-only cut-over started with engine 3.0.0: manifests require a non-empty
top-level `nodes[]`. The parser and compiler reject any manifest containing
`steps[]` with the locked migration message: `legacy steps[] flows are not
supported since engine 3.0.0; republish the package with nodes[]`. The current
host engine is `3.17.0`. Operational agents retain their 3.9.0 package floor,
and native evidence findings require 3.11.0. Graph packages remain
compatible when their declared `compat` range includes that version. They do not
need to raise an open-ended historical `engine_min`.

```yaml
nodes:
  - id: implement
    type: ai_coding
    input:
      requires:
        - task.prompt
        - steps.plan.output
        - artifact: plan-summary
          kind: generic_file
    # settings: Implemented — typed per-node-type shape, validated
    # at compile time; OPTIONAL. The per-class `enforcement` intent gates launch
    # (strict on a class the build cannot enforce → refusal). the settings layer resolves NO
    # capability refs and materializes NOTHING — ref resolution + per-session
    # materialization are Implemented (ADR-041/044).
    settings:
      runner_type: acp
      runner: claude-code
      thinkingEffort: high
      mcps: [github, filesystem]
      settingsProfile: codex-default-step
      tools:
        codex: [shell, apply_patch]
        claude: [Read, Edit, Bash]
      restrictions:
        - no-global-installs
        - no-secret-env
      permissionMode: ask
      hooks: # guardrail hooks (ADR-108); requires compat.engine_min >= 1.8.0
        repetition: { max: 5 } # liveness breaker — consecutive identical calls
        noProgress: { maxTurns: 150 } # completed operations without new evidence
        pathGuard:
          allowedPaths: ["src/**", "tests/**"] # always opt-in
      enforcement:
        restrictions: strict # strict | instruct (default) | off, per class
        hooks: instruct
      limits:
        maxDurationMinutes: 45
        maxCostUsd: 5
    action:
      prompt: "@skill:aif-implement {{ task.prompt }}"
    output:
      produces:
        - id: implementation-log
          kind: log
          path: ".maister/{{ run.id }}/implement.log"
          visibility: internal
        - id: implementation-diff
          kind: diff
          path: "."
          visibility: shared
          requiredFor: [review]
    pre_finish:
      gates:
        - id: format
          kind: command_check
          mode: blocking
          command: "pnpm prettier --check ."
          output:
            id: format-report
            kind: lint_report
        - id: test
          kind: command_check
          mode: blocking
          command: "pnpm test"
          output:
            id: test-report
            kind: test_report
        - id: implementation-quality
          kind: ai_judgment
          mode: advisory
          prompt: "Review the diff against the task requirements."
          output:
            id: quality-judgment
            kind: ai_judgment
        - id: internal-review
          kind: skill_check
          mode: blocking
          skill: aif-review
          command: "/aif-review"
          inputArtifacts: [implementation-diff, test-report]
          output:
            id: internal-review-result
            kind: ai_judgment
    finish:
      human:
        role: maintainer
        decisions: [approve, rework, takeover]
    transitions:
      approve: review
      rework: implement
      takeover:
        checks # (Implemented): takeover returns to a real
        # validation node (`checks`) so the gates rerun over
        # the human's commits — NOT `implement`, which could clobber them.
    rework:
      allowedTargets: [implement]
      # (Implemented, ADR-076) all three execute against the node's
      # pre-attempt checkpoint: keep (no-op), rewind-to-node-checkpoint,
      # fresh-attempt. Originally only keep ran.
      workspacePolicies: [keep, rewind-to-node-checkpoint, fresh-attempt]
      maxLoops: 3
      commentsVar: review_comments
```

> The `transitions` above reference upstream node ids (`review`, `checks`) that
> are **gate-bearing validation nodes elided from this snippet for brevity** —
> the snippet shows the review node. A complete graph
> wires `… → checks → … → review`; `transitions.takeover: checks` therefore
> re-enters that validation node so its gates rerun over the human's commits.

Lifecycle sections:

| section       | purpose                                                                                         |
| ------------- | ----------------------------------------------------------------------------------------------- |
| `input`       | Declares required artifacts, prior outputs, human answers, and environment.                     |
| `settings`    | Holds type-specific capability, role, policy, timeout, cost, and restriction controls.          |
| `action`      | Performs the node work: AI coding, orchestration, consensus, CLI, check, judge, human, or form. |
| `output`      | Declares typed artifacts the node produces for later inputs, gates, review, and merge.          |
| `pre_finish`  | Runs Flow-declared gates before the node can finish.                                            |
| `finish`      | Captures final gates such as human review, branch return, or merge acceptance.                  |
| `transitions` | Maps declared outcomes to declared node ids.                                                    |
| `rework`      | Defines allowed targets, workspace policy, loop limits, and where comments become later input.  |

**Node `retry_safe?` (boolean, default `false`).** A per-node opt-in that gates operator crash-recovery
re-dispatch of a **session-less** node (`cli`/`check`/`guard`/`human`/`form`).
A `Crashed` run whose recover target is session-less is redispatch-recoverable
only when its config declares `retry_safe: true` — re-running a session-less
node repeats its side effects (accepted-risk). Agent nodes (`ai_coding`,
`judge`, `orchestrator`) ignore `retry_safe` (they recover via
`session/resume`, never a fresh re-run — ADR-175). A `consensus` node follows
the session-less rule with two evidence overrides from its latest attempt: a
quarantined verifier/synthesis command (disagreeing terminal evidence) makes
it discard-only even with `retry_safe: true`, and an applied incomplete
synthesis (`consensus_synthesis_incomplete`) redispatches a fresh attempt even
with `retry_safe: false`. See
[ADR-034](decisions.md#adr-034-crashed-run-recovery-semantics-hybrid---resume--re-dispatch-durable-marker-first-cap-re-admission)
and [`system-analytics/reconciliation-gc.md`](system-analytics/reconciliation-gc.md).

**Node `settings` — Implemented (typed-settings subset).** The `settings` block is parsed
into a typed, per-node-type discriminated shape and validated at compile time
(the original opaque passthrough and the `SETTINGS_NOT_ENFORCED_WARN` no longer
exist). It is **OPTIONAL on every node type except `form`** — a settings-less
node validates and runs unchanged, and absence of `settings` NEVER triggers a
refusal. The sole exception is the `form` (intake) node, whose `settings` is
**required** because its `settings.form_schema` (the JSON form doc it collects
against) is mandatory. **The typed-settings layer
performs no materialization**: it neither resolves capability references nor
writes any per-session settings file (those are capability materialization,
below).

**`form` (intake) node — Implemented (T4).** A `form` node is the one node type
with **no `action`**: it collects values against its required
`settings.form_schema` (a JSON form doc), pauses the run as a `kind:"form"` HITL
(`runFormCollect`), and on response finishes via `transitions.success` with the
submitted object exposed as the node's output vars (`node_attempts.vars`, read
downstream as `{{ steps.<id>.vars.<field> }}`). Unlike a `human` review node it
carries no decision. See [`system-analytics/hitl.md`](system-analytics/hitl.md).

For a Structured Ask v2 form, `settings.form_attachment_bindings` maps the
form's attachment placeholders to `{ node, output }` pairs. `node` names an
upstream producer and `output` names its declared output. The latest producer
attempt must have succeeded. At intake the form binds the publication for its
finalized execution-object artifact. A historical output without such an
artifact must have exactly one available publication from that attempt.
A missing or ambiguous publication prevents the question from opening.

Node-specific settings are intentionally first-class product configuration:
AI-coding nodes constrain ACP runner targets, agent definitions, MCP servers, tools,
thinking effort, permissions, workspace access, and limits. Human nodes
constrain project roles, allowed decisions, manual takeover, further tracks,
SLA/staleness hints, and return requirements. CLI/check/judge nodes constrain
commands, environment policy, artifact inputs/outputs, timeout, and failure
classification.

Package the skills a Flow uses alongside it. Agent prompts can refer to those
skills directly. The current authoring and cut validator rejects
`settings.skills` and `settings.enforcement.skills`. The install and adoption
readers retain the original bytes and compat behavior of previously
published versions, including when rolling back. See
[ADR-222](decisions/adr-222.md).

**Per-class `enforcement` intent.** Each of the six capability classes —
`mcps`, `tools`, `restrictions`, `permissionMode`, `workspaceAccess`,
`hooks` (Implemented — ADR-108 and ADR-130) —
carries an optional `enforcement` intent of `strict | instruct | off`, default
`instruct`, declared in `settings.enforcement`. At launch, MAIster evaluates each
declared class against the static `ENFORCEABILITY_BY_AGENT` table for the
resolved agent. If an `ai_coding`/`judge` node declares `enforcement: strict` on
a class MAIster cannot strictly enforce for that agent, the launch is **refused**
before any worktree/run/workspace side-effect — `MaisterError("CONFIG")` when no
agent can enforce the class at all, or `MaisterError("EXECUTOR_UNAVAILABLE")`
when some agent can but the resolved one cannot. **No new error code** is
introduced ([ADR-008](decisions.md#adr-008-typed-error-taxonomy-maistererror)
closed union). The full truth table, the frozen `ENFORCEABILITY_BY_AGENT` seed
(originally all-`instructed`), and the refusal allow-list are specified in
[`system-analytics/flow-settings.md`](system-analytics/flow-settings.md);
rationale is in [ADR-032](decisions.md#adr-032-settings-enforcement-refusal-boundary).

**`hooks` capability class (Implemented — ADR-108 and ADR-130).** The capability class
`hooks` declares the per-tool-call guardrail rules enforced at the supervisor↔ACP
seam — `repetition` (consecutive-identical-call cap), `noProgress`
(completed operations without new evidence), and `pathGuard.allowedPaths` (an opt-in writable set).
The block is sparse (every key optional); `enforcement.hooks` follows the same
`strict | instruct (default) | off` intent. The supervisor guardrail interceptor
enforces `hooks` across supported adapters (`enforced` in
`ENFORCEABILITY_BY_AGENT`). A
node/agent declaring `hooks` requires `compat.engine_min >= 1.8.0`
(`MAISTER_ENGINE_VERSION` bumps `1.7.0 → 1.8.0`); flows without `hooks` stay valid
at any `engine_min`. Under the `unattended` execution-policy preset the two
liveness breakers auto-arm (caps 5 / 15 from `MAISTER_HOOK_*`) unless the node sets
`hooks.disabled: true`; `path_guard` is always opt-in. Full design:
[`system-analytics/guardrail-hooks.md`](system-analytics/guardrail-hooks.md).

**Capability materialization (Implemented) — registry-resolved refs and native materialization.**
Every `settings.mcps[]`, `settings.restrictions[]`,
`settings.settingsProfile`, and `settings.tools.{claude|codex}[]` entry is
validated at project-load and run-launch time against the project capability
registry (`capability_records`). An unknown ref, or a ref present in the
registry but not supported for the selected executor agent, is rejected with
`MaisterError("CONFIG")` before any worktree/run side-effect (see ADR-041 and
[`configuration.md`](configuration.md) §cross-reference-checks). This validation
is the "carve-b" boundary — originally a stub, with resolution deferred.

The resolved profile is agent-aware: the same abstract tool id (e.g.
`tools: [shell]`) maps to different concrete Claude or Codex tool names via
`web/lib/capabilities/agent-map.ts`. The materialization layer also flips `ENFORCEABILITY_BY_AGENT`
cells `instructed → enforced` as spike-verified materialization lands (the
contract only ever tightens, never loosens — see ADR-042).

**Node `settings.mcps` required vs additional distinction (Implemented).**
`settings.mcps` is extended to discriminate REQUIRED from ADDITIONAL MCP refs.
A bare `string[]` remains back-compat (treated as `additional`). The explicit form:

```yaml
settings:
  mcps:
    required: [github] # launch refused if cannot resolve+materialize
    additional: [filesystem] # non-fatal if absent; session augmented if present
```

`judge` settings carry the same extension. The `required` / `additional` split is
validated by `config.schema.ts:mcpCapabilitySchema`. A REQUIRED MCP that cannot
resolve+materialize at launch throws `MaisterError("CONFIG")` (unknown ref) or
`MaisterError("EXECUTOR_UNAVAILABLE")` (agent does not support it); an ADDITIONAL
MCP that is absent is silently non-fatal. For long-living `slash-in-existing`
sessions the resolved MCP profile is shared across nodes via the existing
`profileDigest` consistency (see `runner-agent.ts`). See
[`configuration.md`](configuration.md) §MCP capability template and
[`system-analytics/flow-studio.md`](system-analytics/flow-studio.md).

**Flow-package top-level `mcps?` declaration (Implemented).**
A `flow.yaml` may declare `mcps?` at the top level to list the capability ref-ids
the flow package requires as MCP capabilities. This is validated by the
`validateGraphManifest` hard-gate: an unknown ref (not present in any
`capability_records` for the project) → `CONFIG` (422). Removing an `mcps?`
entry from the flow package and republishing clears the requirement (SET/CLEAR
symmetry). Re-adding it restores the requirement. Example:

```yaml
schemaVersion: 1
name: bugfix
mcps:
  - github # capability ref-id; validated at publish/install time
  - filesystem
nodes:
  - id: implement
    type: ai_coding
    action: { prompt: "Implement the task" }
    transitions: { success: done }
```

See `config.schema.ts:flowYamlV1Schema` (`mcps?` field) and
[`system-analytics/flow-studio.md`](system-analytics/flow-studio.md).

The requirement is a ref-id list; the MCP server it resolves to carries its own
configuration. In a **package manifest** (`maister-package.yaml`), an `mcps[]`
template entry declares that configuration: `env` as the legacy `env:NAME`
string list (normalized at load to a map) or a `Record<name, value>` map, plus
optional `headers: Record<name, value>` and `bearerTokenEnv` (`env:NAME`, http
only). Every value is whole-value `literal | env:NAME` under the shared grammar
in [`configuration.md`](configuration.md) (ADR-179).

A required MCP ref whose transport the launch adapter cannot use refuses the
launch with `EXECUTOR_UNAVAILABLE` before any workspace is created — `codex`
cannot use `sse`. An ADDITIONAL ref is withheld with the persisted reason
`agent-unsupported-transport` instead. See
[`system-analytics/mcp-management.md`](system-analytics/mcp-management.md).

For long-living ACP sessions (`slash-in-existing` mode), every AI node that
reuses the session MUST share the same resolved `profileDigest`. On digest
mismatch, the runner either starts a fresh session at a Flow-declared session
boundary, or rejects with `MaisterError("CONFIG")` ("capability profile changes
mid-session require a declared session boundary"). This is enforced by comparing
`node_attempts.materialization_plan.profileDigest` across the session scope
(see ADR-041, AC #5 and #9).

The runner enforces the resolved profile at the AI session scope. For a
per-node session, the profile is effectively node-scoped: before the node
starts, the runner materializes the node's MCP config,
adapter `settings.json` or equivalent settings file, environment profile, and
tool restrictions, then removes/restores them when the node ends. For a
long-living ACP session, MCPs, settings, and tool restrictions are
session-wide: every AI node inside that session must share the same resolved
capability profile. If a later node needs different capabilities, the Flow must
declare a new session boundary unless the adapter supports explicit safe profile
swap. None of this materialization is part of the typed-settings validation
layer.

**Review-driven rework (Implemented).** Human review does not execute
arbitrary `goto_step`. The Flow declares allowed decisions and targets; the
reviewer chooses one allowed decision, adds structured instructions, and chooses
an allowed workspace policy. The submitted decision is validated against the
manifest-derived allow-list stored on the `hitl_requests` row at creation time
(server-state, never body-trusted). Any rework return marks downstream gates,
checks, and AI judgments **stale**; the run cannot reach a fresh review until
the Flow-declared validation path reruns and produces current results. In a
graph flow, review routing is expressed only by node `transitions` and
`finish.human.decisions`; arbitrary `goto_step` is not part of engine 3.

**`rework.commentsVar` composed payload — (Implemented — ADR-072, ADR-138
verified-review extension).** The value
injected as the top-level `{{ <commentsVar> }}` template var on the rework
target's next attempt becomes a _composed_ payload: the reviewer's free-text
`comments` summary first, then the run's OPEN line-anchored review-comment
threads serialized as deterministic markdown (file/line-ordered, each root's
exact `line_content` snapshot quoted, replies included; resolved threads never
serialize). **Backward-compatible by construction:** with zero open threads
the injected value is byte-identical to the raw summary (and nothing is
injected when no summary was submitted) — no flow.yaml grammar change, no
engine version bump; `{{ review_comments }}` keeps working as-is. For an
ADR-138 review rework, the same packet also includes completed gate-chat turns
and is previewed/fingerprint-verified before claim. Format and guard rules:
[`system-analytics/review-comments.md`](system-analytics/review-comments.md).

**Manual takeover — local-handoff subset (Implemented).** Manual takeover is
a LOCAL worktree handoff ([ADR-030](decisions.md#adr-030-manual-takeover-as-a-local-worktree-handoff-humanworking-status)),
NOT a `human_edit` node type. It is a run-state transition off the existing
`human_review` node: the reviewer's `takeover` decision drives
`NeedsInput → HumanWorking` (a real `runs.status`), MAIster exposes the EXISTING
worktree path + run branch (`workspaces.branch` — no new branch/target/PR/push/
remote), the reviewer commits in place on the same host, and a UI **Return**
records the returned commit set (`git log <base>..<branch>`) + raw diff
(`git diff <base>..<branch>`) on the takeover `node_attempts` row, marks the
`transitions.takeover` validation node (`checks`) + its downstream STALE (via
`markDownstreamStale`), and resumes the runner so those gates rerun and a fresh
`human_review` gate is produced. The run-detail **timeline** (the runs domain)
renders owner, elapsed time, branch, returned commits, returned diff, stale-vs-
current gates, and rerun results in one view. See
[`system-analytics/manual-takeover.md`](system-analytics/manual-takeover.md) and
[`system-analytics/runs.md`](system-analytics/runs.md#manual-takeover-status-humanworking-implemented).

Two halves remain deferred:

- **Typed `commit_set` / `diff` artifact instances (Designed).** Manual takeover
  records raw `git log`/`git diff` TEXT in the ledger only; the typed artifact
  instances + evidence-graph explorer land with the typed-artifact graph (below).
- **Additional node types.** Engine 3.0.0 does not reserve `human_edit` or
  `merge` node types. Add a type to the schema, compiler, runner, contracts,
  and this reference together before documenting it as available.

## Sessions and the unified runner config (Implemented)

**(Implemented, ADR-114; requires `compat.engine_min >= 2.0.0`.)** One
**unified runner config** replaces the three divergent runner shapes
(`runner_profiles` values, per-node `settings.runner`, consensus
participant/synthesizer runner). Its fields: `runner_type`, `capability_agent`,
`adapter?`, `model?`, `model_family?`, `provider?`, `permission_policy`,
`sidecar?`, plus new `effort?` (the `thinkingEffort` enum) and `env?` (a
passthrough NAME → `env:NAME` map; never secret literals). Any runner slot —
`runner_profiles` values, `sessions[].runner`, node `settings.runner`
(`ai_coding` / `orchestrator` / `judge`), and consensus participant/synthesizer
`runner` — accepts a **profile-ref string** OR an inline **object**. Node
capability settings (mcps / restrictions / tools / enforcement / hooks)
stay on the node, unchanged.

A flow groups nodes into **sessions** — one ACP process + one continuous
`acp_session_id` resumed in graph order:

- a node with **neither** `session:` nor `runner:` joins the implicit
  **`default`** session (zero ceremony — preserves single-session behavior);
- a node with **`runner:`** and no `session:` gets its own **solo** session;
- a node with **`session: <name>`** joins that top-level `sessions:` group.

Sessions execute **sequentially**, share the run's single worktree, and a switch
between sessions reuses checkpoint → `session/resume` (≈ `$0.28`/respawn).
**`judge` is now an ordinary runner-bearing node** (`runner:` / `session:`);
`judge.settings.model` is removed. `consensus` is **excluded** from `sessions:`
and uses the unified runner config for its participants/synthesizer.

`flow.yaml` never names a concrete host runner or a secret: runner intent
(agent + model + provider) is bound to a host runner **per project at
connect-time / first launch** ([sessions.md](system-analytics/sessions.md)), and
`env` values stay `env:NAME` references. An undefined `session:` reference, a
`consensus` node placed in `sessions:`, or an unbound slot fails with
`MaisterError("CONFIG")`; a slot with no resolvable host runner fails with
`MaisterError("EXECUTOR_UNAVAILABLE")` — no new error code.

```yaml
sessions:
  review: # a named, shared session
    runner: claude-opus # profile-ref OR inline object
nodes:
  - id: implement
    type: ai_coding # no session:/runner: → 'default' session
  - id: judge
    type: judge
    runner: # inline unified runner config
      capability_agent: claude
      model: claude-opus-4-8
      effort: high
      env: { ANTHROPIC_LOG: "env:ANTHROPIC_LOG" }
  - id: review
    type: ai_coding
    session: review # joins the named 'review' session
```

## Node `retry_policy` (Implemented)

**Implemented (ADR-215).** `on_reasons` requires `compat.engine_min >= 3.13.0`. Provide at least one nonempty selector list. The rule matches an explicit `on_errors` code or an explicit `on_reasons` match on `ACP_PROTOCOL`. The admitted reasons are `context_exhausted` and `max_output_tokens`. Reason-only rules inherit no broad code selector. Choose `workspace: keep` to retain changes. The retry starts fresh. Rework requesting `resume` on the attributable `context_exhausted` session selects `new_session` and records `session_fallback`. An output cap alone does not invalidate the prior context.

**(Implemented, [ADR-080](decisions.md#adr-080-node-level-retry-policy).)** An
optional `retry_policy` on `ai_coding` / `cli` nodes auto-retries the node on
transient infrastructure failures without bouncing the run to a human.

```yaml
nodes:
  - id: implement
    type: ai_coding
    retry_policy:
      attempts: 3 # integer >= 1 (total attempts incl. the first)
      on_errors: [SPAWN, EXECUTOR_UNAVAILABLE, ACP_PROTOCOL, CHECKPOINT]
      workspace: rewind-to-node-checkpoint
```

- **`attempts`** — integer `>= 1`; total attempts including the first. `< 1` →
  `MaisterError("CONFIG")` at manifest load.
- **`on_errors`** — the `MaisterError.code`s that trigger an auto-retry, validated
  at manifest load against the **retryable allow-list**
  `{ SPAWN, EXECUTOR_UNAVAILABLE, CHECKPOINT, ACP_PROTOCOL }`. Any other code (e.g.
  `PRECONDITION`, `CONFIG`, `CONFLICT`) or an unknown value → `CONFIG`. It is an
  allow-list, not a deny-list: only infrastructure codes retry; logic/precondition
  failures still stop the run.
- **`workspace`** — the workspace policy applied (via the ADR-079 checkpoint engine)
  BEFORE each retry attempt; `rewind-to-node-checkpoint` resets to the pre-attempt
  checkpoint.

For an input overflow, preserve the workspace and start a fresh session with:

```yaml
retry_policy:
  attempts: 2
  on_reasons: [context_exhausted]
  workspace: keep
```

A matching code or typed reason with attempts remaining applies
`workspace`, then appends a **fresh-session** attempt
(`node_attempts.auto_retry = true`), respecting the global concurrency cap and
never bypassing gates. Exhausting `attempts` ends in normal node failure plus a
distinct exhaustion signal. `retry_policy` is valid ONLY on `ai_coding` / `cli`
(zod refine, else `CONFIG`).

**Engine floor.** Declaring `retry_policy` (or the
[ADR-081](decisions.md#adr-081-rework-session-policy-with-resume-by-default)
`session_policy` / `defaults`) requires `compat.engine_min >= 1.4.0`, else
`CONFIG`. Reason selectors raise only their own feature floor to `3.13.0` (see
[`configuration.md`](configuration.md) §Engine floors). Flows using none of
these keys stay valid at any `engine_min`.

## Node `agent` binding (Implemented)

**(Implemented, [ADR-089](decisions.md#adr-089-platform-agent-catalog-with-per-agent-runner-and-a-five-source-trigger-model).)**
An optional `agent: <agent-id>` on `ai_coding` node settings binds the node to
a catalog agent — `maister-agents/<stem>.md` inside a flow package (dir converged
per ADR-105), referenced by its
package-qualified id `<packageName>:<stem>` (ADR-106; was `<flowRefId>:<stem>`,
ADR-089; no bare-stem same-package sugar in v1) — instead of relying solely on the
inline prompt.

```yaml
nodes:
  - id: review
    type: ai_coding
    action:
      prompt: "Review the diff for {{ task.title }}"
    settings:
      agent: aif:code-reviewer # package-qualified catalog agent id
```

- **Resolution** — the binding resolves through the HOST RUN project's pinned
  revision of the providing package behind the flow-launch enablement+trust
  gates (RD4); the effective definition's `triggers` must include `flow`,
  else `MaisterError("CONFIG")`.
- **`mode: session` agents** use the agent persona as the system prompt and
  the node’s `action.prompt` as the task. A saved prompt on the project agent
  instance supplies the local persona. The node receives the agent’s selected
  package skills and its effective MCPs, including project additions and shared
  servers. Its `settings.mcps` can refine the local selection. Required MCPs
  must pass preflight.
- **`mode: subagent` agents** — the `.md` is materialized into the run
  worktree's `.claude/agents/<stem>.md` (the file STEM — a `:` in the
  filename is hostile to the convention) so the Claude session can
  self-delegate. Requires a runner whose `capability_agent` is `claude`;
  any other resolved runner → `MaisterError("EXECUTOR_UNAVAILABLE")` before
  spawn (the partial-runner-independence boundary, ADR-089).
- **Runner** — flow-bound nodes keep the existing six-tier flow resolution
  chain; the agent's own `runner` binding participates only in standalone
  agent runs.
- The parent Flow Run owns each bound node’s logical ACP session. Sibling nodes
  have separate conversation handles and capability homes. A checkpointed
  question resumes the answering node’s own session; the Inbox and Run view
  refer to the same human assignment. [Ordinary Flow questions](system-analytics/hitl.md)

**Engine floor.** Declaring `settings.agent` requires
`compat.engine_min >= 1.5.0`, else `CONFIG`; `MAISTER_ENGINE_VERSION` bumps
`1.4.0 → 1.5.0`. Flows without the key stay valid at any `engine_min`.

## Platform-agent `.md` frontmatter (Implemented; package-authoring additions Implemented — ADR-106)

A platform agent is `maister-agents/<stem>.md` at a package ROOT; its catalog id
is `<packageName>:<stem>` (ADR-106). The frontmatter is parsed by
`agentDefinitionFrontmatterSchema` (`web/lib/agents/definition.ts`) — **strict**:
an unknown key is refused with `MaisterError("CONFIG")` (ADR-089; the dead
`scope`/`project` keys are refused loudly). Parsing never executes the body.

```yaml
---
name: Code reviewer # required
description: Reviews diffs for ... # required
runner: claude-code # optional — the agent's own runner (tier-3 of the standalone chain)
workspace: repo_read # required — none | repo_read | worktree
workspace_ref: trigger # optional — 'trigger' | <branch>; ONLY with workspace=repo_read
mode: session # required — session | subagent
triggers: [manual, cron] # required, ≥1 — manual | cron | domain_event | webhook | flow
risk_tier: read_only # required — read_only | standard | destructive
flow: bugfix # (ADR-106) optional — a same-package flow id the agent drives
capability_profile:
  skills: [code-review] # slugs in the agent's providing package
  mcps: [github, postgres] # logical server references
recommended: # optional — SEEDS the attach panel + per-project instance defaults
  runner: claude-code
  branch_base: develop # (ADR-106) seeds agents.branch_base (default: project main)
  cron: { expr: "0 9 * * 1", timezone: "Europe/Amsterdam" }
  events: [task.created]
  executionPolicy: # (ADR-106) projection over ExecutionPolicy
    autoApply: full # off | permissions | full
    onBudgetBreach: terminate_restorable # escalate | terminate | terminate_restorable
---
The agent persona / system prompt (the body; MUST be non-empty).
```

**ADR-106 additions (Implemented).**

- **`flow`** (top-level, optional, capabilityRefId-shaped) — the same-package flow
  the agent drives, projected to the `agents.flow_ref` column. It MUST be a member
  of the providing package manifest's `flows[].id`
  (`package_installs.manifest.spec.flows[].id`); otherwise the definition is
  reported invalid and never registered, and a later package upgrade that removes
  the referenced flow re-flags it on resync (launch then refuses `PRECONDITION`).
  With `flow` set, a launch runs that flow as a `run_kind='flow'` run with the
  agent persona injected on every `ai_coding` node; without it, the launch is a
  standalone `run_kind='agent'` ACP session — see
  [system-analytics/agents.md](system-analytics/agents.md).
- **`recommended.branch_base`** (optional) — projected to the `agents.branch_base`
  column; the agent's base branch, default = the project main branch, overridable
  per project on `agent_project_links.branch_base`.
- **`recommended.executionPolicy`** (optional) — `{ autoApply?, onBudgetBreach? }`,
  a projection over the rich `ExecutionPolicy`
  ([system-analytics/execution-policy.md](system-analytics/execution-policy.md))
  resolved (instance override → `recommended` → project/platform default) and
  snapshotted onto `runs.execution_policy` at launch. `autoApply`: `off` (normal
  HITL) | `permissions` (auto-approve ACP tool permissions; `human`/`form` still
  pause) | `full` (also auto-pass `human` review). `onBudgetBreach`: `escalate` |
  `terminate` | `terminate_restorable`. Each is a closed enum — an out-of-enum
  value is refused `CONFIG`.
- **`capability_profile`** accepts `skills?: string[]` and `mcps?: string[]`.
  Each list accepts up to 32 capability references and deduplicates them in
  first-seen order. Omitting `skills` selects the providing package’s available
  skills; `skills: []` selects none from that package. MCPs resolve through
  current project bindings, trust and adapter compatibility checks. Studio
  validates references when committing, cutting or publishing the package.
  [Agent definitions and project instances](system-analytics/agents.md)

**Cross-field rules** (Implemented): `mode=subagent` allows ONLY the `flow`
trigger; `workspace_ref` is valid ONLY with `workspace=repo_read`; `triggers` must
not repeat; `recommended.cron` is server-validated (expr + IANA timezone) at
registration. `recommended` only SEEDS defaults — the per-project instance
(`agent_project_links`: `enabled`, `runner_override_id`, `branch_base`,
`execution_policy_override`, `schedules`) overrides every field.

## Node `orchestrator` (Implemented)

**(Implemented, [ADR-098](decisions.md#adr-098-orchestrator-engine--supervisory-node-governed-run-tree-delegation-toolset-success-gated-task-dag-idle-checkpoint-waitresume).)**
`type: orchestrator` is a long-lived **SUPERVISORY** node, not a run-to-terminal
step. The flow **parks** on it: the node spawns and coordinates **child Runs**,
idle-checkpoints while blocked (run status `WaitingOnChildren`, which holds **no**
scheduler slot), and transitions downstream — to the normal judge / readiness /
promote path — only when the agent declares the goal met. Governance is
structural: every delegation hop routes through this one node, so policy, gates,
HITL, and audit attach there.

```yaml
nodes:
  - id: orchestrate
    type: orchestrator
    action:
      prompt: "Decompose {{ task.prompt }} into child tasks, dispatch them, and merge the results."
    settings:
      runner: claude-code # inherits the ai_coding capability shape
      thinkingEffort: high
      mcps: [github]
      delegation: # v2 — Implemented, ADR-165, engine_min >= 3.7.0
        max_depth: 2 # optional; ABSOLUTE depth from the tree root;
        # effective = min(env, this ?? 2)
        max_fanout: 6 # optional; effective = min(env, this ?? 6)
        max_active_children: 3 # optional; effective = min(pool cap, this ?? 3)
        budget: # REQUIRED and complete at engine_min >= 3.7.0
          max_tokens: 2000000
          wall_clock_minutes: 120
          max_child_runs: 12
          consecutive_failures: 3
    transitions:
      success: review
```

- **`action.prompt`** — the coordinator instruction, templated like any
  agent-executed node.
- **Capability settings** — an `orchestrator` node **inherits the `ai_coding`
  capability settings shape** (`runner`, `model`, `thinkingEffort`, `mcps`,
  `tools`, `permissionMode`, `limits`, `restrictions`, `enforcement`,
  …); the same registry resolution and per-class `enforcement` intent
  apply.
- **`delegation` sub-block** (optional) — `max_fanout` and `max_depth` (the
  run-tree recursion bound). When omitted they default to env
  `MAISTER_MAX_ORCHESTRATOR_FANOUT` (`16`) and `MAISTER_ORCHESTRATOR_MAX_DEPTH`
  (`3`). An over-fanout or over-depth request is refused with
  `MaisterError("CONFIG")`; no partial run-tree is created.
  **(Implemented — [ADR-165](decisions.md#adr-165-governed-recursive-agent-harness--public-run-results-result-profiles-effective-recursion-bounds-result-only-completion))**
  the node-level bounds become **live for `compat.engine_min >= 3.7.0` manifests
  only**; below the floor they stay exactly what ADR-163 made them — parsed and
  ignored, with the platform env values enforced, byte for byte. At or above the
  floor:

  | Key | Effective value | Default when omitted |
  | --- | --- | --- |
  | `max_depth` | `min(MAISTER_ORCHESTRATOR_MAX_DEPTH, declared)` | `2` |
  | `max_fanout` | `min(MAISTER_MAX_ORCHESTRATOR_FANOUT, declared)` | `6` |
  | `max_active_children` | `min(pool cap for the child kind, declared)` | `3` |
  | `budget` | normalized to the internal shape | **no default — required** |

  **`max_depth` counts ABSOLUTE depth from the TREE root** (the root run is
  depth 0), not depth relative to the declaring node, and admission min-merges
  the declaration with the ROOT's — so the tightest declaration anywhere on the
  ancestor chain binds. A flow that will run as a CHILD must therefore declare
  the depth its own children will occupy **in the whole tree**: a research flow
  nested one level down, whose agents sit at depth 2, needs `max_depth: 2` even
  though it adds only one level of its own. Declaring the relative number
  instead refuses the very fan-out the flow exists for, with
  `delegation depth limit reached`.

  `max_fanout` counts the orchestrator's LIVE children of BOTH kinds (agent +
  flow), not the size of one `run_plan` batch, and is applied by one shared
  helper inside every child launcher's run-insert transaction. Over-depth,
  over-fan-out and over-budget requests are refused with `MaisterError("CONFIG")`
  and no partial run-tree. `max_active_children` is **not** a refusal — a child
  over the cap stays `Pending` and starts when a sibling frees a slot.
  `budget.max_child_runs` binds at **every ancestor** (subtree count);
  `max_tokens` / `wall_clock_minutes` / `consecutive_failures` bind at the tree
  **root**, min-merged into the ADR-101 budget ladder. Declaring any v2 key below
  `3.7.0`, or an orchestrator node at or above `3.7.0` with an incomplete
  `budget`, is refused at load with `CONFIG`.
  See [`system-analytics/orchestrator.md`](system-analytics/orchestrator.md)
  §Bounds and budgets.

\*\*Delegation semantics (brief; full contract in
[ADR-098](decisions.md#adr-098-orchestrator-engine--supervisory-node-governed-run-tree-delegation-toolset-success-gated-task-dag-idle-checkpoint-waitresume)

- [`system-analytics/orchestrator.md`](system-analytics/orchestrator.md)).** The
  orchestrator coordinates through a **delegation toolset\*\* exposed over the MAIster
  MCP facade (a per-launch ephemeral `agent:<id>` token scoped `runs:delegate`,
  materialized into the orchestrator session's ACP `mcpServers` for
  `orchestrator` nodes only, revoked on terminal):

* `run_delegate` — spawn one child from EXACTLY ONE target
  (**[ADR-163](decisions.md#adr-163-flow-target-delegation--carrier-task-shared-admission-canonical-flow-launcher)**: `target.agentId` or `target.flowId`, a discriminated
  union). For `target.flowId`, use a UUID or a [qualified reference](system-analytics/flow-packages.md#flow-references)
  such as `team-api:review`. An AGENT target spawns `as-task` (a child task + run, board card via
  `parent_of`) or `as-run` (a child run only, `runs.parent_run_id`, workbench
  subtree, **no** board card). A FLOW target spawns a governed multi-node
  process through the canonical Flow launcher; because a flow run cannot exist
  without a task, it ALWAYS gets a server-minted carrier task linked
  `parent_of`, in both modes. Flow targets accept only `title` and
  `runnerOverride` — `workspace`, `workspaceMode`, `persistent`, and
  `addressableKey` are agent-only and are REFUSED, never ignored.
* `run_plan` — write a **success-gated** task DAG (N child tasks wired by the
  `requires` relation kind, which releases a dependent **only** on `Done` —
  `Failed`/`Abandoned` keeps it blocked and wakes the orchestrator) in one
  transaction after pre-tx cycle / depth / fanout validation. A batch may MIX
  agent and flow entries (**[ADR-163](decisions.md#adr-163-flow-target-delegation--carrier-task-shared-admission-canonical-flow-launcher)**); each created task records its
  target kind in `delegation_spec`, and the as-plan auto-launcher dispatches on
  it.
* `run_collect` — read each child's terminal status, `{{ steps.<id>.output }}`
  stdout var, produced-artifact manifest, and base→run diff ref (never the child
  worktree directly — the reviewer-isolation contract).
* `run_cancel` — stop a child run. **[ADR-163](decisions.md#adr-163-flow-target-delegation--carrier-task-shared-admission-canonical-flow-launcher)** — the child ends
  `Abandoned` for BOTH kinds (a flow child's worktree is retained until GC; owner
  decision at the 2026-09-02 review); a HUMAN stop of a flow child keeps `Review`.
  `run_rework` and `run_message` do NOT apply to a flow child and are refused
  `PRECONDITION`.

Children are **catalog-resolved governed Runs** (the effective definition through
the project's enabled + trusted catalog, ADR-089/090; never runtime-authored) —
each is a real Run with a worktree, gates, promotion, the concurrency cap, and a
launch-time snapshot. They form a run-tree via `runs.parent_run_id` /
`runs.root_run_id`. As with `ai_coding`, **all capability classes resolve as
`instructed`** (no `enforced` cell) at this milestone.

**Engine floor.** A flow declaring an `orchestrator` node requires
`compat.engine_min >= 1.6.0`, else the manifest is refused at load with
`MaisterError("CONFIG")`; `MAISTER_ENGINE_VERSION` bumps `1.5.0 → 1.6.0` (the
orchestrator node debuts at `1.6.0`, the new engine floor). Flows without an
`orchestrator` node stay valid at any `engine_min`.

> **Persistent-swarm Layer 2 is Implemented (ADR-099).** Addressable long-lived
> child sessions (`runs.persistent`/`addressable_key`, re-messaged via
> `run_message`), star-routed messaging through the orchestrator, shared-vs-own
> worktree modes (`workspace_mode`), and per-agent read-only enforcement ship
> as part of Layer 2 (**Implemented — see
> [ADR-099](decisions.md#adr-099-persistent-swarm-layer-2--addressable-sessions-star-routed-messaging-worktree-modes-per-agent-read-only)**).
> The one carve-out remains **path-scoped** write enforcement ("tester edits only
> tests"): a `strict` path-scope declaration is still refused (`CONFIG`) until the
> deferred policy layer lands — maister enforces read-only-vs-full only, so
> path-scope ships `instructed`-only **(Phase 2)**.

## Node `consensus` (Implemented)

Native evidence-enrolled parents cannot use runner-only participants: a runner
does not identify an authorized receiving professional role. This path refuses
with `native_professional_role_required` before creating a child run/session;
native research cooperation uses declared agent/Flow delegation with inherited
source policy. Legacy consensus participants retain the contract below. See
[native evidence boundaries](system-analytics/evidence-findings.md#native-recipient-and-reentry-boundaries).

**(Implemented, [ADR-109](decisions.md#adr-109-consensus-flow-graph-node--engine-owned-unanimous-draft-verification-and-human-resolution).)**
`type: consensus` is an engine-owned supervisory node for high-stakes planning
or review decisions where one agent answer is not enough. It fans out read-only
draft child runs, parks the parent as `WaitingOnChildren`, cross-verifies drafts
with a deterministic rotation, tallies unanimous agreement over declared
material axes, and either synthesizes one answer or escalates to human HITL.

```yaml
compat:
  engine_min: 1.9.0

nodes:
  - id: decide_release_plan
    type: consensus
    prompt: |
      Produce a release plan for the package authoring milestone.
    participants:
      - id: architect
        agent: architecture-reviewer
      - id: implementer
        runner: codex
      - id: qa
        agent: qa-reviewer
    workspace:
      mode: repo_read
    material_axes:
      - scope_matches_milestone
      - migration_order_is_safe
      - human_handoff_is_clear
    rounds:
      mode: iterate
      max: 3
    on_no_consensus: escalate
    synthesizer:
      agent: plan-synthesizer
    output:
      produces:
        - id: consensus_plan
          kind: plan
          current: true
        - id: debate_log
          kind: human_note
          current: true
    transitions:
      success: implement
```

- **`prompt`** — the shared problem statement for every draft participant. It
  is rendered with the same strict Mustache context as `action.prompt`
  (`{{ task.prompt }}`, `{{ steps.<id>.vars.<name> }}`,
  `{{ artifacts.<id>.content }}`, …) before the first draft is launched; an
  unknown variable fails the node with `CONFIG` and no draft child is created.
  Each draft prompt ends with the engine trailer requiring the complete final-message draft, noting that file writes are refused and file references are not the deliverable. Later rounds carry the addressed verdict, that participant's own prior draft, and bounded union critique plus separate technical notes. All agent-authored values enter a static template as `consensus.*` data; they are never re-rendered. Engines before `3.8.0` forwarded the prompt literally, so a
  flow that relies on the rendering SHOULD declare `compat.engine_min >= 3.8.0`.
- **`participants[]`** — 2..`MAISTER_MAX_ORCHESTRATOR_FANOUT` read-only draft
  authors. Each entry declares exactly one stable `id` plus either `agent` or
  `runner`; stale runtime resolution fails with `PRECONDITION`, not fallback.
- **`workspace.mode`** — defaults to `repo_read`. v1 forbids writable competing
  code drafts; participant overrides may stay read-only only.
- **`material_axes[]`** — non-empty author-declared booleans verifiers must cover.
  Consensus is reached only when every verifier returns `verdict: "agree"` and
  every declared axis is `true`.
- **`rounds`** — `mode: single_pass | iterate` (default `single_pass`) plus
  bounded `max`. A partial draft is retained with its stop reason, cannot be verified or agree, and can be picked by a human. Automatic iteration carries each participant's addressed verdict and own prior draft. Parsed material rows/failed axes or drafter-side reasons justify re-fan; verifier-side technical failures alone escalate immediately to HITL, even with rounds remaining. Human `re-run-round` explicitly carries the pinned source-round critique.
- **`on_no_consensus`** — v1 supports `escalate`; the engine creates a bounded
  HITL payload with draft/debate artifact refs, capped labeled excerpts, draft
  `complete | partial | unavailable` state, an `escalationReason`
  (`technical_only | rounds_exhausted | single_pass`) and additive
  `technicalFailures[]` (`verifierId`, `targetParticipantId`, `parseStatus`,
  `errorCode`, `targetSlot`). Partial draft choices are labeled and pickable;
  unavailable slots retain their original `pick-draft-N` numbering but server
  validation rejects their selection with `NEEDS_INPUT`. Full draft text is
  agent output and downloads only for readers with `readRepoFiles`. Response
  shape and decision names are unchanged.
- **`synthesizer`** — a non-voting role declared as `agent` or `runner`. It writes
  the mandatory `consensus_plan` (`kind: plan`) and `debate_log`
  (`kind: human_note`) artifacts before the node follows `transitions.success`.

Cross-verification verdict output is parsed fail-closed:

```json
{
  "verdict": "agree",
  "axes": {
    "scope_matches_milestone": true
  },
  "disagreements": [
    {
      "axis": "scope_matches_milestone",
      "claim": "The plan includes writable code drafts.",
      "counter_evidence": "The node is declared read-only in v1."
    }
  ],
  "confidence": 0.72
}
```

`confidence` is advisory only. Missing axes, unknown axes, malformed JSON, or
unknown verdict strings count as `disagree` and are persisted in
`consensus_round_verdicts` for recovery and audit.

The fixed draft trailer and own-prior-draft prompt change alter engine prompt content, not the Flow DSL or manifest shape; they require no engine-version bump. The one engine text-slot bound is `CONSENSUS_PROMPT_TEXT_CAP_BYTES = 65,536` UTF-8 bytes with an explicit dropped-byte marker and structured truncation metadata; see [consensus analytics](system-analytics/consensus.md#p0-5-v2-execution-contract-implemented).

**Engine floor.** Declaring a `consensus` node requires
`compat.engine_min >= 1.9.0`, else the manifest is refused at load with
`MaisterError("CONFIG")`. Flows without a `consensus` node stay valid at their
existing engine floor.

## Node `decide` dynamic routing (Implemented)

**(Implemented, [ADR-103](decisions.md#adr-103-output-driven-dynamic-routing-decide--onmismatch-rework--engine-170).)**
By default a non-`human` node finishes with the outcome `"success"` and follows
`transitions.success`. A node-level **`decide`** block lets it instead route on
**its own structured output** (`from: output.<dot.path>`) or on a gate/judge
**verdict** (`from: verdict`). When `decide` is absent, routing is byte-identical
to today (action → `"success"`; `human` → its chosen decision).

```yaml
# Route on the node's own validated structured output (nested dot-path).
nodes:
  - id: triage
    type: ai_coding
    action:
      { prompt: "Classify {{ task.prompt }}; end with a maister:output block." }
    output:
      result: { schema: ./schemas/triage.json } # must declare output.result
    decide:
      from: output.triage.outcome # nested path into the validated vars
    transitions: # every PRODUCIBLE outcome needs a target
      bug: fix
      feature: design
      question: answer

  # Route on a verdict-producing gate (ai_judgment / skill_check).
  - id: review
    type: judge
    action: { prompt: "Judge the diff. Emit { verdict, confidence }." }
    pre_finish:
      gates:
        - { id: q, kind: ai_judgment, mode: blocking }
    decide:
      from: verdict
      cases:
        - { when: "confidence >= 0.8", target: approve } # one predicate per case
        - { when: "confidence < 0.4", target: rework }
        - { default: true, target: human } # EXACTLY ONE default
    transitions:
      approve: promote
      rework: implement
      human: gate
    rework:
      allowedTargets: [implement]
      workspacePolicies: [keep]
      maxLoops: 3
```

- **`from`** — `verdict` **or** `output.<dot.path>` (`^output\.<seg>(\.<seg>)*$`,
  `seg = [A-Za-z_][A-Za-z0-9_]*`). Any other value is refused at load (`CONFIG`).
- **`from: output.<path>`** — outcome = `String(getPath(vars, <path>))` resolved by
  a safe nested getter (missing → no transition → terminal/Review, never a throw).
  Works on any node declaring `output.result`
  (`ai_coding | judge | orchestrator | cli | check | consensus`).
- **`from: verdict`** — outcome = the first `cases` entry whose `when` matches the
  verdict object (`verdict`, `confidence`, nested fields), else the `default`.
  Works on any node with a verdict-producing gate. The **engine** makes that gate
  **routing-input** (it no longer hard-fails the node) — **no `mode: advisory`
  needed**. A `confidence_min`-only node (no `decide`) keeps today's blocking
  behavior; it is also expressible as a 2-case `decide:{from:verdict}` (sugar).

**`when` grammar v1.** `"<field> <op> <number>"`, ops `>= > <= < == !=`, `<field>` a
nested dot-path (e.g. `verdict.confidence`). One predicate per case; AND/OR compound
is future headroom, not v1.

**Verification.** Compile-time: a `from: verdict` node MUST declare exactly one
`ai_judgment`/`skill_check` gate (the verdict it routes on), every `case.target` ⊆
`transitions` keys, exactly one `default`, each `when` parses; a `from: output` node
MUST declare `output.result` (else `vars` is empty and routing always terminates),
and only its `from` syntax is checked (the value set is data-dependent). Runtime: an
allow-list guard refuses a `decide`-chosen outcome ∉ `transitions` keys with
`CONFIG` (defense in depth).

**Engine floor.** A flow declaring `decide` requires `compat.engine_min >= 1.7.0`,
else the manifest is refused at load (`CONFIG`); `MAISTER_ENGINE_VERSION` bumps
`1.6.0 → 1.7.0`. Flows without `decide` (and without `on_mismatch`) stay valid at
any `engine_min`.

## `output.result.on_mismatch` malformed-output rework (Implemented)

**(Implemented, [ADR-103](decisions.md#adr-103-output-driven-dynamic-routing-decide--onmismatch-rework--engine-170).)**
When a node's structured output fails validation (ADR-063 P1), the default is a hard
`CONFIG` fail. `output.result.on_mismatch` opts the node into an **engine-initiated
rework loop** instead — bounded by `rework.maxLoops`, with the validation-error text
injected into the node's `commentsVar` so the agent's next attempt sees what to fix.

```yaml
nodes:
  - id: extract
    type: ai_coding
    action: { prompt: "Extract fields. {{ fix_notes }}" }
    output:
      result:
        schema: ./schemas/extract.json
        on_mismatch: retry # reserved literal = re-run THIS node with the error fed back
    rework:
      allowedTargets: [extract] # not required for `retry`, but `rework` block IS
      workspacePolicies: [keep]
      maxLoops: 2
      commentsVar: fix_notes
```

- **`on_mismatch: retry`** — self-target re-run of the same node with
  `structuredOutput.reason` in `commentsVar`. Requires a `rework` block **with
  `commentsVar`** (compile-enforced — the error injects there; the block also carries
  `maxLoops`/workspace/session policy) but **not** the node's own id in
  `transitions`/`rework.allowedTargets`. Each retry creates a new attempt.
  For an AI node, the runner saves the rejected attempt's ACP session ID and
  requests the same conversation by default. The usual
  [rework session policy](#rework-session_policy-implemented) applies, including
  explicit `new_session` and fallback when the conversation is unavailable.
- **`on_mismatch: <outcome>`** — routes via `transitions[<outcome>]` to another node
  that MUST be ∈ `rework.allowedTargets`; requires a `rework` block.
- **Absent (default)** — today's hard `CONFIG` fail, unchanged.

`maxLoops` exhaustion **fails closed**: an always-malformed node halts at
`maxLoops + 1` attempts with a `Failed` run (`CONFIG`, via the loop-top
`rework.maxLoops` backstop). The escalate/ship execution-policy arms are NOT applied
to malformed-output exhaustion — shipping invalid structured output is unsafe.
Declaring `on_mismatch` (like `decide`) requires `compat.engine_min >= 1.7.0`.

## `output.repair`, declared AI files, and rework session controls (Implemented — ADR-252)

**(Implemented, [ADR-252](decisions/adr-252.md), `compat.engine_min >= "3.18.0"`.)**
Eligible AI nodes (`ai_coding`, `judge`, `orchestrator`) can opt into bounded same-attempt corrective turns via `output.repair` (or Flow-level `defaults.output_repair`, with `max_turns` `1..5`, default `2`, clamped by `MAISTER_MAX_OUTPUT_REPAIR_TURNS`), declare verifiable repository change expectations via `output.changes: { required, paths? }`, and declare workspace output files via `output.produces[].{ id, kind, path, allow_empty?, required_sections? }`. Human rework nodes can additionally declare `rework.allow_session_override: true` to permit per-rework session overrides, and `fresh-attempt` in `rework.workspacePolicies` to offer full rework with isolated prompt context and locked `new_session`. See [AI output repair](system-analytics/ai-output-repair.md), [AI output verification](system-analytics/ai-output-verification.md), and [Rework session selection](system-analytics/rework-session-selection.md) for the governing contracts.

## Rework loop `onExhaustion` routing + human-driven reset (Implemented — ADR-118)

**(Implemented, [ADR-118](decisions.md#adr-118-rework-loop-onexhaustion-routing--human-driven-counter-reset-resettargets--engine-210).)**
Two optional `rework` fields let a bounded auto fix↔verify↔review loop escalate
to a human deterministically on `maxLoops` exhaustion, and let that human restart
the loop with a fresh budget — bounded, no execution-policy dependency.

```yaml
nodes:
  # The loop-owning node: route exhaustion to a human node instead of the
  # execution-policy A1 reworkExhaustion action.
  - id: verify
    type: judge
    transitions:
      success: review
      fix: implement # the in-budget rework jump
      exhausted: human_final # NEW: where onExhaustion routes
    rework:
      allowedTargets: [implement]
      workspacePolicies: [keep]
      maxLoops: 3
      commentsVar: review_comments
      onExhaustion: exhausted # NEW: outcome key (any transitions key)

  # The human node: a rework decision re-baselines the loop node's counter,
  # granting it a full fresh maxLoops budget on re-entry.
  - id: human_final
    type: human
    finish:
      human:
        decisions: [approve, retry_loop, stop]
    transitions:
      approve: review
      retry_loop: implement
      stop: done
    rework:
      allowedTargets: [implement]
      workspacePolicies: [keep]
      maxLoops: 3 # bounds the number of RESET ROUNDS (not loop iters)
      commentsVar: human_notes
      resetTargets: [verify] # NEW: loop nodes whose counter is re-baselined
```

- **`rework.onExhaustion: <outcome>`** (string, a `transitions` key) — on
  effective-attempt exhaustion the runner routes via `transitions[<outcome>]`
  through the **unchanged** transition fan-out, INSTEAD of the execution-policy
  **A1 `reworkExhaustion`** action. Absent → the A1 branch
  (`fail`/`escalate`/`ship_with_warning`) runs byte-identical to today. It is a
  routing transition (typically to a `human` node), not a rework jump — it does
  not stale or increment the loop node further.
- **`rework.resetTargets: [<nodeId>...]`** (non-empty array) — on a `human` node;
  a **rework** decision re-baselines each listed loop node's attempt counter to
  its current attempt count, so the node runs a full fresh `maxLoops` budget on
  re-entry. The reviewer's `commentsVar` comment rides into the re-entered loop's
  prompt as today. The reset commits in the same transaction as the human rework.

**Validation (compile/load, `CONFIG`):**

- `onExhaustion` present without `rework`, or with an outcome ∉ `transitions`
  keys → refused.
- `resetTargets` present without `rework` → refused.
- any `resetTargets[i]` that is not a graph node id, not itself a rework-loop
  node (has no `rework`), or not reachable from the human node via its
  `rework.allowedTargets` transitive forward chain → refused.
- A manifest where ANY node's `rework` declares `onExhaustion` or `resetTargets`
  MUST declare `compat.engine_min >= 2.1.0` (`REWORK_RESET_ENGINE_MIN`); else
  `loadFlowManifest` refuses (`CONFIG`).

**Two `maxLoops` bound the system.** The loop node's `maxLoops` bounds iterations
**per round**; the human node's own `rework.maxLoops` bounds the number of
**reset rounds** (each human rework increments the human node's `gateAttempt`).
The human node's own exhaustion uses the standard A1 path (default `escalate`
re-pauses it — "rounds spent, approve or end") → no recursion, naturally bounded.
See [`system-analytics/flow-graph.md`](system-analytics/flow-graph.md) for the
baseline-aware attempt counting and routing semantics.

## Rework `session_policy` (Implemented)

**(Implemented, [ADR-081](decisions.md#adr-081-rework-session-policy-with-resume-by-default).)**
`session_policy` controls whether a rework re-uses the prior attempt's agent
session (keeping the critique context) or starts fresh.

```yaml
defaults:
  session_policy: resume # flow-level default for all rework

nodes:
  - id: implement
    type: ai_coding
    session_policy: resume # node-level override
    rework:
      allowedTargets: [implement]
      session_policy: new_session # per-transition override (highest priority)
```

- **Values** — `resume | new_session`.
- **Resolution (highest wins)** — rework-transition `rework.session_policy` → node
  `session_policy` → flow `defaults.session_policy` → engine default **`resume`** (a
  deliberate flip from the earlier implicit `new_session`).
- **`resume`** resumes the prior attempt's `acp_session_id` via the
  [ADR-006](decisions.md#adr-006-hybrid-hitl-keep-alive--checkpointresume) idle
  checkpoint / ACP `session/resume` path (the ~$0.28 respawn buys back the critique
  context — surfaced in the UI). An idle/checkpointed prior session still resumes.
- **Fallback** — if the prior session is gone or unresumable, the engine falls back
  to `new_session` and sets `node_attempts.session_fallback = true`. The effective
  policy is snapshotted into `node_attempts.session_policy`.
- **DD11 interplay** — when a rework resumes the SAME session, the rework prompt MUST
  lift any gate-chat read-only restriction
  ([ADR-078](decisions.md#adr-078-gate-chat-at-hitl-pauses-with-three-layer-workspace-neutrality)),
  else the agent may refuse legitimate edits.
- **Manual-takeover** ([ADR-030](decisions.md#adr-030-manual-takeover-as-a-local-worktree-handoff-humanworking-status))
  is unaffected (no live session to resume); slash-in-existing dispatch is unchanged.

Engine floor `>= 1.4.0` (shared with `retry_policy`; see above).

## Flow `requirements` (ADR-091 — Implemented)

A flow may declare host/runtime preconditions that are probed at launch, BEFORE
any worktree or ACP session is created. This is how a CLI-driven package (e.g.
`openspec`, which shells out to the `openspec` binary from `cli` nodes) declares
the external tool it needs:

```yaml
requirements:
  - name: "openspec CLI present"
    probe: "command -v openspec"
    hint: "run the os-init flow, or: npm i -g @fission-ai/openspec@1.4.1"
  - name: "node >= 20"
    probe: 'node -e "process.exit(+process.versions.node.split(''.'')[0] >= 20 ? 0 : 1)"'
```

- Each `probe` runs with `bash -c` in the **project repo** (10s timeout). A
  non-zero exit or a timeout marks the requirement unmet.
- If any are unmet, the launch is refused with a single `PRECONDITION` listing
  every failure and its `hint` — no worktree, session, or token spend.
- **Check-only.** MAIster never auto-installs; remediation is the package's
  `setup.sh` or an init-style flow's job (gated by `exec_trust`). The `hint`
  points the operator at it.
- A probe is general — it covers a binary (`command -v`), a version
  (`node -e ...`), network reachability, or project state (`test -d openspec`).
- **Per-flow**, not package-wide: an installer flow that provisions the
  dependency omits the requirement it satisfies, avoiding a chicken-and-egg
  block.
- Additive + launch-checked (the runner/engine never read it at compile) →
  **no `compat.engine_min` floor**.

Fields: `name` (required), `probe` (required shell command), `hint` (optional
remediation string). Probes run with runner authority, like `command_check`
gates — only trusted flows reach this path. See
[ADR-091](decisions.md#adr-091-flow-requirements-launch-precondition).

## Flow `reentry` (ADR-160 — Implemented)

A flow may declare, at the **top level beside `nodes`**, the node an operator's
[rework claim](system-analytics/run-continuation.md) re-enters the graph at when
a finished `Review` run is taken back for correction:

```yaml
schemaVersion: 1
name: Bugfix
compat:
  engine_min: 3.5.0
reentry: verify # must name a node id present in nodes[]
nodes:
  - id: implement
    type: ai_coding
    transitions:
      success: verify
  - id: verify
    type: check
    transitions:
      success: review
  - id: review
    type: human
    transitions:
      approve: done
```

- **It is the first link in a three-step resolution chain**, not the only one.
  The claim resolves its re-entry node as: (1) this `reentry` key; else (2) the
  last executed `human` node in the run's ledger whose compiled
  `transitions.takeover` names a node present in the graph; else (3) the claim is
  refused, pointing the operator at launching a new run from the branch. Declaring
  `reentry` therefore **wins over** a present takeover transition, and is the way
  a flow with no `human` node becomes claimable at all.
- **Compile-validated.** `reentry` naming a node id absent from `nodes[]` is
  refused at load with `CONFIG` naming the offending id — the same treatment as
  an unknown transition target.
- **Engine floor.** Declaring `reentry` requires `compat.engine_min >= 3.5.0`,
  else `CONFIG`; `MAISTER_ENGINE_VERSION` bumps `3.4.0 → 3.5.0`. The gate is on
  the **manifest**, not on `nodes` — the key is flow-level. Flows without
  `reentry` stay valid at any `engine_min` and compile byte-identically to today.
- **Compile-time only — never persisted to a DB column.** It participates in the
  compiled graph and nowhere else, so the YAML→DB SET/CLEAR symmetry rule does
  not apply to it: republishing a manifest with `reentry` removed simply
  recompiles without it, with no stale column left behind and nothing to reset.
- **The operator can never override it.** Re-entry is resolved from server state
  only; no route accepts a re-entry node from the request body.
- Round-trip preserved by Flow Studio: authoring a draft and publishing it must
  not drop the key, even though v1 ships no Studio editor for it.

See [ADR-160](decisions.md#adr-160-review-run-rework-claim-with-fast-forward-only-handoff-round-trip)
and [`system-analytics/run-continuation.md`](system-analytics/run-continuation.md).

## Flow result export (`result.export`) (Implemented — ADR-165)

A flow may declare, at the **top level beside `nodes`**, the schema and the
producer set of its **public run result** — the value a delegating orchestrator
reads through `run_collect`, and the fact that lets the run finish without a
human review step:

```yaml
schemaVersion: 1
name: RAH Research
compat:
  engine_min: 3.7.0
result:
  export:
    schema: ./schemas/research-result.v1.json   # the contract; a package-root JSON doc
    from: [orchestrate]                          # every permitted producer node
    required: true                               # default
nodes:
  - id: orchestrate
    type: orchestrator
    output:
      result:
        schema: ./schemas/research-result.v1.json   # MUST be the same document
        required: true
    transitions:
      success: done
```

- **The schema file is the contract.** It is an ordinary package-root
  `./schemas/<name>.json` `form_schema` document — the same grammar, the same
  loader, and the same limits as `output.result` (open objects, `json` fields,
  recursive `items`, depth ≤ 64, ≤ 10 000 keys, ≤ 10 000 array elements, the
  256 KiB `MAISTER_NODE_OUTPUT_MAX_BYTES` cap). `.yaml` schema documents are not
  accepted anywhere. There is exactly ONE validator.
- **Load-validated (all `CONFIG`, naming the node and the reason).** Every
  `from[]` entry must (a) name a node present in `nodes[]`, (b) not be a `human`
  or `form` node — they have no structured-output transport at any version, (c)
  declare `output.result`, and (d) declare the SAME normalized `schema` path as
  the export. When the export is `required`, each producer's
  `output.result.required` is **forced** `true` in the loaded manifest.
- **Engine floor.** Declaring `result.export` requires
  `compat.engine_min >= 3.7.0`, else `CONFIG` naming the floor;
  `MAISTER_ENGINE_VERSION` bumps `3.6.0 → 3.7.0`. The gate is on the
  **manifest** — flows without `result` stay valid at any `engine_min` and
  compile byte-identically to today.
- **Resolved against the PINNED revision.** The launcher resolves the schema from
  `flow_revisions.installed_path` **before** the worktree is created and
  snapshots it on `runs.result_contract`. Re-pointing the flow's enabled revision
  afterwards changes neither the snapshot nor which schema the seam validates
  against. An unresolvable schema refuses `CONFIG` with zero `runs` /
  `workspaces` rows written.
- **Latest valid publish wins.** Each producer node that succeeds publishes a
  new revision; the previous one is superseded in the same transaction. Rework
  that stales a producer without re-running it marks the result `stale`.
- **Completion gate.** At `graph_completed`, a `required` export with no current
  `valid` result fails the run (`CONFIG`, `run.failed{reason:"result_missing"}`)
  instead of reaching `Review`. A human-resolved `Review` flip (operator stop,
  rework release, sync return) never fails the run.
- **Result-only completion.** A run that holds a `valid` result and left its
  workspace clean (`base_commit..branch` empty AND the working tree clean)
  finishes `Running → Done` **without** entering `Review` and without promoting
  anything. Any other success exit is `Review`, unchanged. A research flow
  therefore needs no coordinator discipline to clean up after it.
- **Compile-time only for the graph; snapshotted for the run.** `result.export`
  participates in the compiled manifest and in `runs.result_contract`; removing
  it from a republished manifest simply recompiles without it, and old runs keep
  reading their own snapshot.

See [ADR-165](decisions.md#adr-165-governed-recursive-agent-harness--public-run-results-result-profiles-effective-recursion-bounds-result-only-completion)
and [`system-analytics/run-results.md`](system-analytics/run-results.md).

## Gate execution (Implemented)

> **Status.** Gate execution is **Implemented** (per
> [ADR-028](decisions.md#adr-028-full-featured-gate-execution-in-m11a-m15-re-scoped)).
> The gate STATUS lifecycle, structured
> verdicts, blocking/advisory modes, staleness propagation, and
> override-without-erasure live here, not in the readiness layer. Readiness
> (below) keeps only the
> readiness-policy DSL, verdict calibration, and `external_check` ingestion.

A node's `pre_finish.gates` run in declared order before the node can finish.
Each gate writes a `gate_results` row. Gate kinds and their execution
status:

| kind                | purpose                                                                                                               | execution                                                                                                                                                       |
| ------------------- | --------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `command_check`     | Runs formatter, test, lint, typecheck, build, or custom command via `bash -c`; exit 0 = `passed`, else `failed`.      | **Executes**                                                                                                                                                    |
| `ai_judgment`       | Produces a structured model verdict over the diff/logs/requirements via an agent session (defaults to `new-session`). | **Executes**                                                                                                                                                    |
| `human_review`      | Captures approve/rework decisions through the review HITL.                                                            | **Executes**                                                                                                                                                    |
| `skill_check`       | Runs an internal slash command (e.g. `/aif-review`) via an agent session.                                             | **Executes (best-effort)** — no capability scoping until capability materialization (ADR-041)                                                                   |
| `artifact_required` | Verifies required evidence exists and is current.                                                                     | **Executes** — presence + validity, plus `must_touch`/`must_not_touch` mutation assertions (ADR-037/ADR-074)                                                    |
| `external_check`    | Waits for CI / another system to report through the operations API.                                                   | **Executes** → report ingestion via `POST /api/v1/ext/runs/{runId}/gates/{gateId}/report` flips `pending → passed\|failed` and records a `test_report` artifact |

### `gates[].external` block (Implemented)

`external_check` gates accept an optional additive `external` block. Old manifests without it remain valid; **no engine-version bump** is required.

```yaml
- id: ci
  kind: external_check
  mode: blocking
  external:
    description: "GitHub Actions full test suite on the run branch." # optional
    staleOnNewCommit: true # optional; default true
```

| field              | type             | default | meaning                                                                                                                                                                                                                                                                    |
| ------------------ | ---------------- | ------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `description`      | `string` (min 1) | (none)  | Human-readable label surfaced in the `GET /api/v1/ext/runs/{runId}/readiness` response so CI consumers know what each gate expects.                                                                                                                                        |
| `staleOnNewCommit` | `boolean`        | `true`  | When `true` (or absent), a new gate report that carries a different `commitSha` than the current `passed` report supersedes the prior result and marks the gate `stale`. Set to `false` to opt out of commit-based staleness for gates whose result is commit-independent. |

The block is meaningful only for `kind: external_check`. Placing it on any other gate kind is a manifest validation error (`CONFIG`).

### `gates[].must_touch` / `gates[].must_not_touch` mutation assertions (Implemented)

> **Status (Implemented).** Deterministic post-condition assertions over the
> run worktree's git diff, valid ONLY on `kind: artifact_required` gates.
> Rationale, range semantics, and the `mutation_report` shape are normative in
> [ADR-074](decisions.md#adr-074-artifact-post-conditions--deterministic-mutation-sensor-on-artifact_required-gates)
> — not restated here.

```yaml
- id: impl-mutation
  kind: artifact_required
  mode: blocking
  inputArtifacts: [implementation-diff]
  must_touch: ["src/**", "web/lib/**"] # ≥1 glob; fail when the node's diff touches NONE
  must_not_touch: restrictions # v1: the only legal value
  output:
    id: impl-mutation-report
    kind: mutation_report # declared output kind MUST be mutation_report
```

| field             | type                     | meaning                                                                                                                                                                                                                                     |
| ----------------- | ------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `must_touch?`     | `string[]` (min 1 glob)  | The gate FAILS when the **node-scoped** diff range (since this node's first attempt started; cumulative fallback when no start capture exists) touches NONE of the globs. Matched with `picomatch`, `dot: true`, repo-relative POSIX paths. |
| `must_not_touch?` | `"restrictions"` literal | The gate FAILS when the **cumulative** branch diff (merge-base vs main → HEAD) touches any `paths` entry of the node's resolved restriction set. Restrictions without `paths` are reported `unmatchable`, never failed on.                  |

Both assertions evaluate under the gate's existing `mode`
(`blocking | advisory`). Declaring either field on any other gate kind is a
manifest validation error (`CONFIG`). When assertions are configured the gate
ALWAYS records a `mutation_report` artifact (pass AND fail; see
[`system-analytics/artifacts.md`](system-analytics/artifacts.md)). When git is
unavailable at gate time a blocking gate FAILS (a sensor that cannot sense must
not pass); an advisory gate records `evaluated: false`.

**Restriction `paths` (capability config — Implemented).** A `restriction`
capability gains an optional machine-readable subset:

```yaml
kind: restriction
id: no-engine-edits
content: "Do not modify the flow engine or generated migrations."
paths: # optional; the subset the mutation sensor can check
  - "web/lib/flows/graph/**"
  - "web/lib/db/migrations/**"
```

The same record feeds instruction materialization AND this sensor (single
source of truth; ADR-041 strict enforcement reads the same field later).
`paths` is capability config, not graph-manifest surface — additive, no engine
floor.

**Engine gate — no bump.** `MAISTER_ENGINE_VERSION` stays `1.3.0`. The existing
`compat.engine_min >= 1.3.0` manifest check (introduced for `output.result`)
is **widened**: a manifest declaring `must_touch`/`must_not_touch` OR a
gate `output.kind: mutation_report` is rejected with `MaisterError("CONFIG")`
unless `compat.engine_min >= 1.3.0`. Flows using neither feature stay valid at
any `engine_min`.

Every gate has `mode: blocking | advisory`, optional input artifacts, an
optional produced artifact, stale-from dependencies, and a status:
`pending | running | passed | failed | stale | skipped | overridden`. A
`blocking` gate failure aborts the node finish (the run goes `Failed` unless a
rework target is available); an `advisory` gate records its result and the node
continues.

AI and skill gates produce **structured verdicts**: `{ verdict, confidence,
reasons, recommendedAction }`. Readable prose is still stored as evidence, but
UI readiness reads the typed result. An unparseable verdict is recorded as
`gate_results.status = 'failed'` with the raw prose kept as evidence — **no new
`MaisterError` code** is thrown
([ADR-008](decisions.md#adr-008-typed-error-taxonomy-maistererror) closed union).

**Staleness.** When a reviewer reworks (or returns a manual takeover —
Implemented), `markDownstreamStale` flips dependent `gate_results`
`passed → stale`; a stale blocking gate must rerun before the node can finish
again.

**Override without erasure.** A human override is allowed only through a declared
`human_review` decision; it sets the gate `overridden` and records the deciding
HITL, but it **never deletes** the original failed/stale verdict.

> **Gates feed but do NOT gate promotion.** Writing a `gate_results` row
> does not block merge by itself. Promotion readiness (refusing merge on a missing/
> failed/stale required gate) is the readiness / merge-enforcement policy described below.

## Typed artifacts and evidence graph (Implemented)

Flow graph nodes can declare typed artifacts as inputs and outputs. Runtime
records artifact metadata in the database and keeps payloads in the run
directory, worktree, or git repository. The first artifact kinds are:
`diff`, `log`, `test_report`, `lint_report`, `ai_judgment`, `human_note`,
`commit_set`, `checkpoint`, `preview`, `generic_file`, and `plan`.

Each artifact instance belongs to a run, node, and attempt. It records the
artifact definition id, kind, producer, uri/path, hash, size, created time, and
validity: `current`, `stale`, `superseded`, `failed`, or `skipped`.

**`output.produces[]`.** A node's `output` block declares the typed artifacts it
produces. Each entry:

| field          | type                                   | meaning                                                                                                                                         |
| -------------- | -------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------- |
| `id`           | string, **unique within the manifest** | Stable artifact id other nodes' `input.requires` and `artifact_required` gates reference.                                                       |
| `kind`         | enum (closed catalog)                  | One of `diff`, `log`, `test_report`, `lint_report`, `ai_judgment`, `human_note`, `commit_set`, `checkpoint`, `preview`, `generic_file`, `plan`. |
| `schema?`      | string                                 | Optional schema id/ref describing the payload shape.                                                                                            |
| `path?`        | string                                 | Optional run-relative / worktree path to the payload.                                                                                           |
| `ref?`         | string                                 | Optional git ref (used by `commit_set` / `diff`).                                                                                               |
| `visibility?`  | `internal` \| `shared`                 | Who may read the artifact. **Declared/recorded here; access enforcement lives in capability materialization (ADR-041).**                        |
| `retention?`   | `run` \| `ephemeral`                   | Lifetime policy. **Declared/recorded here; enforcement lives in capability materialization (ADR-041).**                                         |
| `requiredFor?` | (`"review"` \| `"merge"`)[]            | Phases this artifact blocks if missing/stale. It is a field ON a `produces[]` entry, so the artifact is always produced by the declaring node.  |

For an addressed `cli` or `check`, write nonvisual `path` outputs relative
to `dirname "$MAISTER_OUTPUT_FILE"`. Each attempt has a fresh directory.
The host accepts up to thirteen regular files of up to 25 MiB each.
Links and changing files fail verification. Review and downstream nodes
read sealed objects from the producing attempt. An earlier report cannot
satisfy a new attempt. See [the host contract](system-analytics/remote-project-channel-parity.md).

`visual_evidence` optionally labels a declared file output as
`{role: screenshot}`, `{role: recording}`, `{role: report}`,
`{role: baseline, pair: checkout}` or `{role: actual, pair: checkout}`.
The Run gallery uses the matching pair to compare sealed files. A named
publication is available for review as soon as it seals. The Flow evaluates
its declared artifact and gate through their existing validity rules.

For Playwright demonstrations and failure recordings, close each recording
context before publishing its declared output. Keep the finalized file at
its declared worktree path and submit its `named_output` attachment while
the attempt is still active. Use a separate intent for each clip. Wait for
the sealed receipt before reporting the test command's original exit status.
An absent or truncated recording remains unavailable; recording publication
does not change the gate result. The [visual review contract](system-analytics/media-review.md)
defines the pilot formats and the separate chunked WebM profile.

**`input.requires[]`.** A node's `input` block declares the typed artifacts it
consumes. Each entry is **either** a bare artifact id (string) — referencing an
`output.produces[].id` — **or** an object `{ artifact, kind }` that additionally
pins the expected `kind`. An unknown ref or `kind` mismatch is a manifest
violation (`CONFIG`). A required input that is missing or `stale` at runtime
fails the node BEFORE its action (`PRECONDITION`).

**`input.form_answers[]` — file answers from a predecessor form.** With
`compat.engine_min: 3.17.0`, bind a v2 file or image field using
`{ form: intake, field: correction, as: LAYOUT }`. The agent receives a file
resource named `LAYOUT`. An addressed CLI or check receives a private, read-only
path in `MAISTER_ANSWER_LAYOUT`. The form output keeps its attachment ID.
See [package form recipients](system-analytics/media-questions.md#package-form-recipients).

**`input.requires[].inline: true` — auto body injection (P2,
[ADR-120](decisions.md#adr-120-artifact-body-injection-into-prompts)).** The
object form accepts an optional `inline: true` flag:

```yaml
input:
  requires:
    - { artifact: plan-summary, kind: plan, inline: true }
```

When set, the runner appends a deterministic, XML-tag-delimited block to the
node's **rendered** prompt:

```
<artifact id="plan-summary" kind="plan">
…resolved body verbatim…
</artifact>
```

so the author needs zero prompt edits for forward-handoff. The injected block is a
`{{ artifacts.plan-summary.content }}` **template tag** (resolved later by the
shared `renderStrict`), never a string-concatenated body — an artifact body
containing literal `{{ … }}` is therefore passed verbatim, not re-rendered. The XML
tag is chosen over a markdown ` ``` ` fence because artifact bodies routinely
contain fences (diffs, code, logs); an XML delimiter does not collide (D1).

- **Dedup (D2):** if the node's `action.prompt` (the auto-append target) already
  references `{{ artifacts.X.content }}`, the engine does NOT auto-append for `X`
  and emits a `WARN` — manual placement wins, the body is injected exactly once
  into the action prompt. (Gate `prompt`s are rendered in separate agent sessions,
  so a `{{ artifacts.X.content }}` there is not a double-injection of the action
  prompt and never suppresses the inline append; the gate-prompt + `cli.command`
  scan feeds content _resolution_ and the engine _floor_, not this dedup.)
- **Node-type restriction (D12):** `inline: true` is valid ONLY on prompt-bearing
  nodes — `ai_coding` / `judge` / `orchestrator`. On `cli` / `check` / `human` /
  `form` it is refused at manifest validation (`CONFIG`) — auto-appending an XML
  block to a shell `command` would corrupt it, and `human`/`form` have no prompt.
  Manual `{{ artifacts.X.content }}` still renders in any template (incl.
  `cli.command`).
- **Engine floor (D5):** declaring `inline: true` requires
  `compat.engine_min >= 2.2.0` (see the engine-floor note below).
- **Injectable id grammar:** an `inline: true` artifact id is interpolated into
  the auto-append XML attribute AND a dotted Mustache path, so it MUST be a slug
  matching `^[A-Za-z0-9_-]+$`. A non-slug id (containing `.`, `:`, quotes, spaces)
  is refused at manifest validation (`CONFIG`) rather than rendering malformed XML
  / an unresolvable template at run time.

**`artifact_required` gate.** This gate references artifact ids through its
`inputArtifacts` field and **passes ONLY when every referenced artifact instance
is `current`** (not missing, `stale`, `superseded`, `failed`, or `skipped`).

- `mode: blocking` — an unsatisfied gate is a **blocking failure that stops the
  node finishing**. Placed in a `human_review` node's `pre_finish`, this is the
  **review-refusal mechanism**: review cannot complete until the required
  evidence is `current`.
- `mode: advisory` — an unsatisfied gate is **recorded non-blocking**; the node
  continues.

**Manifest validation (`CONFIG`).** At load/validate time the manifest is
rejected (`CONFIG`) for: a duplicate `output.produces[].id` within the manifest;
an `input.requires` ref (bare id or `{ artifact, kind }`) to an unknown artifact
id; an `input.requires` object whose declared `kind` mismatches the producing
artifact's `kind`; an unsupported artifact `kind`; an invalid `path`/`ref`; an
`artifact_required` gate whose `inputArtifacts` reference unknown artifact ids; or
an `input.requires[].inline: true` on a non-prompt node
(`cli`/`check`/`human`/`form` — D12).

**Engine floor — artifact body injection (P2,
[ADR-120](decisions.md#adr-120-artifact-body-injection-into-prompts)).** BOTH
surfaces require `compat.engine_min >= 2.2.0`: (a) any `input.requires[].inline:
true` entry, AND (b) any `{{ artifacts.<id>.content }}` reference in a node's
`action.prompt`, `cli.command`, or **the field a `pre_finish` gate actually
renders** — an `ai_judgment` gate's `prompt`, or a `skill_check`/`command_check`
gate's `command` (the scan matches the gate executor exactly, so load-time and
runtime detection never drift). Surface (b) is detected by a **delimiter-aware
manifest-load template scan**
(matches only inside `{{ … }}` tags, sharing the runtime `collectContentArtifactIds`
regex — so load-time and runtime detection never drift); a bare-text
`artifacts.x.content` mention outside `{{ }}` is NOT gated. A manifest using either
surface below `2.2.0` is refused at load (`CONFIG`); `MAISTER_ENGINE_VERSION` bumps
`2.1.0 → 2.2.0`. Flows using neither stay valid at any `engine_min`.

The run detail UI includes an evidence graph explorer. It connects task inputs,
node attempts, artifacts, gates, human decisions, returned commits, and merge
readiness. This graph is read-only: it helps the operator inspect evidence,
filter by node/kind/state, open raw payloads, and understand which stale or
missing artifact blocks review or merge. It is not the Flow designer.

Deferred for now: content-addressed blob storage, artifact marketplace,
benchmark datasets, rich preview sandboxing, cross-run artifact reuse, full
payload-schema validation for every artifact kind, provider-specific CI apps,
and CI ingestion beyond the generic external gate report contract.

## Structured node output channel (`output.result`) (Implemented — ADR-063 P1)

> **Status (Implemented).** Opt-in schema-validated structured output for
> every graph node type, folded into the existing `node_attempts.vars` channel.
> Decisions: [ADR-063](decisions.md#adr-063-structured-node-output-channel-p1--run-context-file-p7)
> and [ADR-162](decisions.md#adr-162-universal-structured-node-result--transport-matrix-open-json-grammar-schema-identity)
> (per-node-type transport matrix, open JSON grammar, per-attempt schema
> identity, engine `3.6.0`); frozen SSOT:
> `.ai-factory/specs/feature-m26-structured-output-run-context.md`. The
> post-action validate seam, the run-context file, and the per-node-type
> transport are drawn in
> [`system-analytics/flow-graph.md`](system-analytics/flow-graph.md).

`human`/HITL nodes write a structured result into `node_attempts.vars` through
their input artifact; every other node type leaves `vars: {}` unless it declares
`output.result`, which lets it emit a **schema-validated** structured result into
that same `vars` channel. Declaration is **opt-in** per node; a node without
`output.result` behaves byte-identically (no transport provisioning, no parsing).

**Result vs evidence.** `output.result` is the node's **result** — a small typed
object other nodes route and template on. `output.produces[]` is **evidence** —
artifacts with bodies, recorded in `artifact_instances`. A result MUST NOT carry
an artifact body, and an artifact id that appears inside a payload is inert data:
nothing in the engine dereferences it. `stdout` is the third plane —
diagnostics. See [`system-analytics/artifacts.md`](system-analytics/artifacts.md).

**`output.result`.** A new field on a node's `output` block, **sibling of
`output.produces[]`**:

```yaml
output:
  result:
    schema: ./schemas/plan-output.json # canonical package-root schema reference
    required: false # default false
  produces: # unchanged
    - id: plan-summary
      kind: generic_file
```

| field       | type    | meaning                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| ----------- | ------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `schema`    | string  | A **package-root schema reference** (not inline): canonical `./schemas/<name>.json`, with the legacy bare form normalized. Every install path rejects non-root, escaping, missing, malformed, or grammar-invalid references before the revision is usable; runtime resolves the same file from the installed flow revision's `schemas/` directory. Grammar: `string \| number \| boolean \| enum \| array \| object \| json` — see **Schema grammar** below. Still no `ajv` and no new dep. |
| `required?` | boolean | Default `false`. When `true`, an absent payload fails the attempt; when `false`, an absent payload leaves `vars: {}` and the node proceeds. It excuses **absence only** — a present-but-invalid payload always fails.                                                                                                                                                                                                                                                                       |

**Per-node-type output transport.** Transport is chosen by the node's execution
mechanism, not declared:

| Node types                                            | Transport     | How the payload is acquired                                                                                                                                                                                                                                                                                                                                            |
| ----------------------------------------------------- | ------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `ai_coding`, `judge`, `orchestrator` (agent-executed) | `sentinel`    | The agent ends its response with a **single** sentinel-tagged fenced block ` ```json maister:output … ``` `; the runner extracts the **last** such block from the **1 MiB-capped** `result.stdout` capture (a block pushed past the cap is treated as **absent** → `CONFIG` if `required`). The agent writes **no file** (it cannot write outside its worktree `cwd`). |
| `cli`, `check` (cli-executed)                         | `file`        | The runner injects `MAISTER_OUTPUT_FILE=<runDir>/output-<nodeId>-<attempt>.json` into the command env; the command writes its JSON there and the runner reads that file. The filename is **per-attempt**, so a non-writing rework attempt never inherits a prior attempt's file.                                                                                       |
| `consensus` (engine-executed)                         | `engine_vars` | The engine-produced `result.vars` object IS the payload — validated **in place**, never merged or mutated. Absent means zero own keys. The byte cap applies to the serialized value.                                                                                                                                                                                   |
| `human`, `form`                                       | _(none)_      | Their `vars` come from the HITL input artifact. Declaring `output.result` on them is **refused at manifest load** (`CONFIG`) at every engine version — the combination has never had a transport.                                                                                                                                                                      |

An **orchestrator is validated only on the turn that completes it**. A turn that
parks on pending children yields before the seam, so a `required: true`
coordinator never fails a park.

### Schema grammar

Field types: `string`, `number`, `boolean`, `enum` (with `options`), `array`,
`object` (with recursive `fields`), and `json`.

- **`json`** accepts any JSON value — scalar, `null`, array, or object. For
  `json` **and only `json`**, an explicit JSON `null` is a **present** value;
  absence means the key is missing. Every other type treats `null` as absent, so
  a `required` non-`json` field is violated by `null`.
- **`array` items.** `array` takes an optional recursive nameless
  `items: { type, options?, fields?, items? }`. With `items`, every element is
  validated and a violation names `field[i]`. Without `items` the array is
  untyped and accepts mixed or empty content.
- **Objects are open.** The validator iterates the schema's fields, never the
  payload's keys. Undeclared keys — top level or at any depth inside a declared
  `object` — pass validation and are **preserved unmodified** into
  `node_attempts.vars`. There is no `additionalProperties` knob.

```yaml
# schemas/plan-output.json
{
  "schemaVersion": 1,
  "fields":
    [
      {
        "name": "verdict",
        "type": "enum",
        "options": ["pass", "fail"],
        "required": true,
      },
      { "name": "tags", "type": "array", "items": { "type": "string" } },
      { "name": "payload", "type": "json" },
    ],
}
```

### Payload bounds

Enforced on every payload, before any field check, and shared by HITL form
responses and Brain lesson distillation (the same validator):

| Bound                                                      | Value   | On breach                                   |
| ---------------------------------------------------------- | ------- | ------------------------------------------- |
| `MAISTER_NODE_OUTPUT_MAX_BYTES`                            | 256 KiB | `CONFIG` before parsing                     |
| Nesting depth                                              | 64      | `CONFIG` naming the limit and the JSON path |
| Total object keys (whole payload)                          | 10 000  | `CONFIG` naming the limit                   |
| Array length (any single array)                            | 10 000  | `CONFIG` naming the limit and the JSON path |
| Own key `__proto__`/`constructor`/`prototype` at any depth | —       | `CONFIG` naming the JSON path               |

Only the byte cap is env-tunable; the structural bounds are constants, and the
byte cap already subsumes per-string length.

**Engine gates.** Any flow using `output.result` on **any** node MUST declare
`compat.engine_min >= 1.3.0`; a manifest that declares it without that floor is
rejected with `MaisterError("CONFIG")` (mirrors the `ARTIFACT_ENGINE_MIN = 1.2.0`
gate). Two additions raise the floor to **`3.6.0`** (ADR-162):

- `output.result` on an **`orchestrator`** or **`consensus`** node — refused at
  manifest load below the floor, naming it.
- A referenced schema document using **`type: "json"`** or array **`items`** —
  refused at package install (`MaisterError("FLOW_INSTALL")`) and BLOCKed by
  Studio lifecycle validation (`form_schema_invalid`). When several flows
  reference one document, the **lowest** declared `engine_min` decides.

`output.result` on a `human`/`form` node is refused **unconditionally** — no
floor, because no engine version has a transport for it. A flow that does not
declare `output.result` stays valid at any `engine_min` (back-compat).

**Cost note for `consensus`.** `on_mismatch` on a consensus node reworks the
node, which re-runs the whole draft fan-out and cross-verification — materially
more expensive than an `ai_coding` retry. Set `rework.maxLoops` deliberately.

**Per-attempt contract identity.** Each attempt that reaches validation records
`node_attempts.output_contract` =
`{schemaRef, schemaVersion, sha256, transport, engineVersion}` on the same write
that closes it, so a package edit under a stable ref is detectable after the
fact. It is engine metadata: no API response exposes it. The post-action validate seam, the size cap
(`MAISTER_NODE_OUTPUT_MAX_BYTES`), and the run-context file are specified in
[`system-analytics/flow-graph.md`](system-analytics/flow-graph.md); env wiring is
in [`configuration.md`](configuration.md). Rationale lives in
[ADR-063](decisions.md#adr-063-structured-node-output-channel-p1--run-context-file-p7)
— not restated here.

## Readiness policy and verdict calibration (Implemented)

> **Re-scoped (ADR-028).** The graph engine annexed gate _execution_ — the kinds, status
> lifecycle, structured verdicts, blocking/advisory modes, staleness, and
> override-without-erasure now live under **Gate execution** above. This section
> keeps only the readiness-policy DSL, verdict calibration, and `external_check`
> ingestion.

Flow plugins distribute readiness policy with the Flow. Project config supplies
reusable command profiles, skill mappings, capabilities, env profiles, and
default limits, but the Flow declares which gates are required for its delivery
process, and the readiness policy decides when a run may promote.

Review and merge refuse when any required blocking gate is missing, pending,
running, failed, stale, or skipped. **Gate execution records gate results but does not
enforce this promotion-gating** — refusing a merge on an unsatisfied required
gate is the readiness / merge-enforcement check. Human override stays a declared
`human_review` decision that produces a human-note artifact and never deletes
the failed evidence (override-without-erasure itself ships with gate execution).

Verdict calibration tunes confidence thresholds per gate / Flow. `external_check`
ingestion — the report contract that lets CI or another external system satisfy
a `pending` gate — is delivered with the external operations API (see the
operations-API section below); the readiness policy that consumes it lives here.

## External operations API and MCP facade (Implemented)

Flow plugins may declare `external_check` gates when evidence must arrive from
outside the runner: CI, a local script, a repository-hosted check, or another
tool. The runner creates the pending gate result and exposes a report contract
through the project-scoped operations API. External systems do not mutate run
state directly; they attach evidence to the gate.

An external check report `POST /api/v1/ext/runs/{runId}/gates/{gateId}/report`
carries this body (the `gateId` is in the URL, not the body):

| field            | purpose                                                             |
| ---------------- | ------------------------------------------------------------------- |
| `status`         | `passed` or `failed`. A gate with no report stays `pending`.        |
| `externalRunUrl` | Optional URL to the external job/check.                             |
| `commitSha`      | Optional commit checked by the external system. Used for staleness. |
| `summary`        | Short human-readable result.                                        |
| `payload`        | Structured reporter-specific details.                               |

The server records `reporterTokenId` and `reportedAt` in the gate verdict from
the authenticated token — they are not client-supplied.

The report becomes a normal artifact in the run evidence graph. If the
dependent commit, upstream artifact, or gate input changes, the external check
becomes stale and must be reported again or overridden through human review.

The MAIster MCP server exposes a thin facade over the operations API: 10 tools
(create/list/get/update task; launch/get run; get readiness; report a gate
result; list and respond to HITL requests) where the token is authorized. The
two HITL tools — `hitl_list` and `hitl_respond` — are backed by the
`GET /api/v1/ext/runs/{runId}/hitl` (`hitl:read`) and
`POST /api/v1/ext/runs/{runId}/hitl/{hitlRequestId}/respond` (`hitl:respond`)
ext routes (Implemented). MCP tools never bypass Flow validation,
token authorization, readiness, or artifact recording.

## Node actions, review, and gates

`cli`, `ai_coding`, `check`, and `judge` actions, `form` collection,
`human_review` decisions, and `pre_finish` gates are all graph-node lifecycle
concerns. Rework is expressed only through validated node `transitions`,
`finish.human.decisions`, and `rework`; there is no linear step/guard subsystem.
Blocking policy is implemented through graph gates and promotion readiness.

**cli/check command timeout (Implemented).** A cli/check node's
`action.command` runs under a wall-clock timeout: `settings.timeoutMs` when
declared, else the `300000` ms default. The effective value is clamped to the
host ceiling `MAISTER_MAX_CLI_TIMEOUT_MS`
([`configuration.md`](configuration.md#environment-variables-server-tier),
default 1 h) — a request above the ceiling clamps with a warn log, it never
fails validation. The command is spawned as its own **process group**; on
timeout the whole group is signalled (SIGTERM, then SIGKILL after a 30 s grace
so a `trap`-based cleanup can finish), so grandchildren such as
`docker compose` services do not outlive the node. A timed-out attempt fails
with `exitCode: -1` and errorCode `PRECONDITION`. `command_check` gate
commands always run under the default timeout — a node's `settings.timeoutMs`
does not apply to its gates, and gates declare no timeout of their own.

`criticality` (`low | medium | high | critical`) is an optional, write-once
severity on graph HITL requests. Responder `confidence` is a response-time
self-report (`0..1`) stored on `hitl_requests.human_confidence`; it is not a
manifest field.

## Templating

Templates use Mustache strict mode (`mustache@4`). Undefined paths throw
`MaisterError("CONFIG", "undefined template var: <path>")` instead of
rendering as empty string. HTML escaping is disabled — prompts/commands
are not HTML.

**Default operator (Implemented — ADR-115).** Prompt authors may guard values that
can legitimately be absent with `{{ <dotpath> ?? '<literal>' }}` or
`{{ <dotpath> ?? "<literal>" }}`. The guarded form renders the resolved value
when present and the quoted literal when the path is missing or present-but-
`undefined`; it never throws for that absence. Bare `{{ <dotpath> }}` remains
strict and still throws `CONFIG` on missing/undefined values. The operator is
render-time only, does not change the manifest shape, and does not require an
engine-floor bump.

Context paths available inside templates:

| path                      | source                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| ------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `task.id`                 | `tasks.id`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| `task.title`              | `tasks.title`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| `task.prompt`             | `tasks.prompt`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| `task.attemptNumber`      | `tasks.attempt_number`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| `run.id`                  | `runs.id`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| `run.attemptNumber`       | mirrors `task.attemptNumber` until run-level attempts land                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| `run.projectSlug`         | `projects.slug`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| `executor.id`             | Resolved platform ACP runner id                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| `executor.agent`          | Adapter-registry identity, e.g. `claude` or `codex`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| `executor.model`          | Snapshotted runner model label                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| `steps.<id>.output`       | `node_attempts.stdout` (highest attempt), truncated to 8 KiB                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| `steps.<id>.vars.<name>`  | `node_attempts.vars` jsonb (highest attempt)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| `steps.<id>.exitCode`     | `node_attempts.exit_code` (highest attempt)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| `env.<KEY>`               | filtered process.env (see below)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| `artifacts.<id>.kind`     | current artifact instance kind                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| `artifacts.<id>.uri`      | current artifact locator URI; optional, use `??` if it may be absent                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| `artifacts.<id>.validity` | artifact validity (`current`, `stale`, etc.)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| `artifacts.<id>.nodeId`   | producing node id; optional, use `??` if it may be absent                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| `artifacts.<id>.content`  | **(P2, ADR-120)** resolved body of the `current` artifact (diff/log/plan/test-report text, or pretty-printed JSON for a `gate-verdict`/`hitl-response` locator). Capped at the injection seam to `MAISTER_ARTIFACT_INLINE_MAX_BYTES` (256 KiB); for a `file` or `git-log` locator the read itself is bounded to the cap (a huge payload never loads fully into the web process; an oversized log truncates instead of throwing). Optional — use `??` if it may be absent. **Requires `compat.engine_min >= 2.2.0`.** Graph `nodes[]` only. |

Highest-attempt-wins: when a node has been retried or reworked, `steps.<id>`
resolves to the highest-`attempt` `node_attempts` row. The `steps` namespace is
retained as a stable template API name; it does not imply a `steps[]` manifest
or a `step_runs` table
([ADR-027](decisions.md#adr-027-append-only-node_attempts-run-ledger)).
Current templates use `executor.*`; `runner.*` is not a template-context alias.

## env whitelist + secret blocklist

`env.*` exposes a filtered subset of `process.env`. Deny patterns (case-
insensitive):

```
*TOKEN*  *KEY*  *SECRET*  *PASSWORD*  *AUTH*
ANTHROPIC_*  OPENAI_*  DB_URL  MAISTER_SUPERVISOR_URL
*CREDENTIAL*  *PRIVATE*
```

Allow patterns: `LANG`, `LC_*`, `TZ`, `PATH`, `HOME`, `USER`, `SHELL`,
`TERM`. Tests may inject extra allow patterns via the
`envWhitelist: RegExp[]` arg of `buildContext()`.

**Child process env
([ADR-153](decisions.md#adr-153-flow-child-process-env-isolation--allow-listed-env-for-clicheckprobe-children),
Implemented).** The bash child a `cli`/`check` node command, a
`command_check` gate, or a `requirements[]` probe runs in does NOT inherit
the web process env. It receives only the allow patterns above, plus
`TMPDIR`, `SSH_AUTH_SOCK`, `NODE_ENV`, and the per-step transport vars the
runner injects (`MAISTER_OUTPUT_FILE`). Web-tier secrets (`DB_URL`, provider
keys) are never present in a flow command's environment — nor in anything it
spawns. A command that needs an allow-listed host value can also read it
directly (e.g. `$HOME`); values outside the allow-list can only arrive via
`{{ env.* }}` interpolation, which the deny patterns above filter. The
`MAISTER_CLI_INHERIT_ENV` host env var (see
[configuration.md](configuration.md)) temporarily restores full inheritance
for not-yet-migrated packages. **(Implemented — ADR-157)** `MAISTER_CONTEXT_REPOS`
is deliberately NOT on this allow-list: read-only sibling mounts are an
ACP-session concept, so the var reaches the adapter child only — see
[`settings.context_repos`](#settingscontext_repos--read-only-sibling-repo-mounts-designed--adr-157).

**`MAISTER_FLOW_DIR` — packaged-script execution
([ADR-154](decisions.md#adr-154-maister_flow_dir-for-clicheck-node-actions--packaged-script-execution--engine-330),
Implemented, engine >= 3.3.0).** A `cli`/`check` **node action** additionally
receives `MAISTER_FLOW_DIR=<installed flow revision dir>` (the SHA-pinned
install path), so a package can execute the script files it ships instead of
inlining them into `action.command`:

```yaml
action:
  command: 'bash "${MAISTER_FLOW_DIR:?env-e2e requires MAIster engine >= 3.3.0 (MAISTER_FLOW_DIR missing)}/scripts/run-e2e.sh" "maister-run-{{ run.id }}"'
```

The dir is **read-only by convention** (it is the shared installed revision —
write to the worktree cwd or to `dirname "$MAISTER_OUTPUT_FILE"` instead).
It is the **flow revision dir**, not the package root: install materializes
the flow's subdir plus the package-root `schemas/` — so a package MUST ship
node-executed scripts INSIDE the flow dir (`flows/<id>/scripts/…`), which the
command then reaches as `$MAISTER_FLOW_DIR/scripts/…`.
Scope v1 is node actions ONLY: `command_check` gates and `requirements[]`
probes do NOT receive the var. A flow relying on it MUST declare
`compat.engine_min >= 3.3.0` — enforced at load time: the manifest loader
scans cli/check `action.command` strings for `MAISTER_FLOW_DIR` and refuses
with `CONFIG` below that floor (gate commands and probes are outside the
scan). On engines that predate the gate the `:?` guard shown above converts
the missing var into an actionable one-line failure.

## Node output vars

Structured node output is persisted in `node_attempts.vars`. Downstream
templates resolve the highest attempt through the stable
`steps.<node-id>.vars` namespace.

## ACP wire

The supervisor speaks ACP via `@agentclientprotocol/sdk@0.22.1`'s
`ClientSideConnection`. Logical ACP sessions are recorded in `run_sessions`;
node attempts reference the session that owns their turn.

- `initialize` is called once at connection time.
- `newSession` produces the `acpSessionId` (persisted on `run_sessions.acp_session_id`).
- `prompt` is the per-turn driver; its `PromptResponse.stopReason` IS
  the end-of-turn detector — no marker hunting, no idle-timeout
  fallback.
- `sessionUpdate` notifications stream during the turn; the supervisor
  re-emits them as `session.update` SSE events.
- `requestPermission` emits `session.permission_request`; the runner
  persists a permission HITL row and moves the run to `NeedsInput`.
  The user response route calls `POST /sessions/:id/input` with
  `{kind:"permission", action:"select", requestId, optionId}`.

## Run state machine

```
Pending  ─tryStartRun─►  Running  ─runFlow─►  Review     (success)
                                    │
                                    └──┬──►   Failed     (step ok=false / throw)
                                       ├──►   Crashed    (crash-class error)
                                       └──►   NeedsInput (permission/form/human)
                                                  │
                                                  └──► Running (runner-owned resume)
```

The checkpoint path adds `NeedsInput -> NeedsInputIdle -> Running` via
`acp_session_id` resume; the supervisor checkpoint endpoint and web resume
driver are implemented.

In a graph flow the review-driven rework loop is a **node-
pointer move inside `Running`**, not a new run status: a `rework` decision on a
review node sets the node pointer back to the rework target, marks downstream
gates stale, and continues — the rework loop itself involves no `HumanWorking`
status (that belongs to manual takeover). The full node lifecycle state machine lives in
[`system-analytics/flow-graph.md`](system-analytics/flow-graph.md).

## Example minimal `flow.yaml`

```yaml
schemaVersion: 1
name: greet
compat:
  engine_min: 3.0.0
nodes:
  - id: hello
    type: cli
    action:
      command: "echo Hello, {{ task.prompt }}"
    transitions: {}
```

Install: `pnpm install-flow --source /abs/path/to/this/dir --version
local-dev --flow-id greet --project <slug>`.

Launch a run: `POST /api/runs` with `{ taskId }` (after seeding a task
that references this flow).

## Package contract fields (ADR-021)

Beyond `steps`, a `flow.yaml` may declare optional package-contract fields
(ADR-021): `compat: { engine_min, engine_max }`, and the opaque string lists
`capabilities`, `gates`, `artifacts`, `external_ops`. They are recorded in
`flow_revisions.contract`, digested into `flow_revisions.manifest_digest`, and
shown in the Flow Packages UI. Only `compat` + `schemaVersion` are enforced at
enablement/launch (`web/lib/flows/engine-version.ts`); the lists are opaque
until later engine work gives them runtime meaning. See
[`configuration.md`](configuration.md) and
[`system-analytics/flow-packages.md`](system-analytics/flow-packages.md).

### `result_profiles` in `maister-package.yaml` (Implemented — ADR-165)

A **package** manifest may declare named agent result contracts. They are the
only way a delegated **agent** child gets a public result: `run_delegate` /
`run_plan` select one by NAME, never by path.

```yaml
# maister-package.yaml
schemaVersion: 1
name: rah
result_profiles:
  research:
    schema: ./schemas/research-result.v1.json
  triage:
    schema: ./schemas/triage-result.v1.json
flows:
  - id: rah-root
    path: flows/rah-root
```

- **Name grammar** — `/^[A-Za-z0-9._-]{1,64}$/`. The block is `.strict()`, like
  the rest of `maister-package.yaml`: an unknown key inside a profile is a parse
  error.
- **Schema location** — a package-root `./schemas/*.json` document only. Install
  already copies package-root `schemas/` into every member flow's
  `installedPath/schemas/`, so no new materialization path exists.
- **Resolved at install** into `flow_revisions.result_profiles` for **every**
  member flow, in the same statement that writes the revision — there is no
  window in which a revision exists without its profile map. A profile pointing
  at a missing, malformed or escaping file, or one using `json` / typed array
  `items` below a member flow's engine floor, fails the install with
  `MaisterError("FLOW_INSTALL")` and the revision goes `Failed`; no partial map
  is written.
- **Resolved at delegation** against the PARENT run's pinned revision, so a
  profile deleted from a newer package revision still resolves for a run pinned
  to the older one. An unknown name, a flow target, or `persistent: true` is
  refused `CONFIG` 422.
- Requires the parent flow's `compat.engine_min >= 3.7.0`.

See [`system-analytics/run-results.md`](system-analytics/run-results.md).

### Skill discovery for Flow nodes

Use `@skill:check` in `action.prompt` for a skill shipped by the Flow's own
package. A child Flow has its own package context. To call a skill from a
shared library, write the qualified reference `@skill:team-api:check`.
This also disambiguates two packages exporting `check`. Package and agent
declarations still determine the [session inventory](system-analytics/capabilities.md#project-run-capability-inventory).
For a self-contained Flow, ship all required skills in its package.

MAIster resolves the reference against the Run's pinned packages and emits
the adapter's command using the [physical name](system-analytics/packages.md#member-names).
Keep package versions, generated aliases and adapter sigils out of the YAML.

The binding above applies to agent prompts. A `skill_check` gate still
uses its explicit command or a native slash command constructed from
`skill`. Use an agent node for a portable packaged invocation.

## Authored package files

An authored Flow package is portable when `flow.yaml` is accompanied by typed
text artifacts that can be committed to git and imported into another MAIster
installation. The DSL remains the execution contract; package files carry the
supporting artifacts.

Supported authored package artifact kinds:

| Kind               | Purpose                                                         |
| ------------------ | --------------------------------------------------------------- |
| `skill`            | Agent skill instructions shipped with the Flow package.         |
| `rule`             | Project or Flow-specific rule text.                             |
| `script`           | CLI/helper script shipped with the package.                     |
| `agent_definition` | Adapter or agent profile material.                              |
| `schema`           | JSON schema such as HITL form schemas.                          |
| `template`         | Text templates used by scripts or agents.                       |
| `readme`           | Human package documentation.                                    |
| `setup`            | Setup hook content; executed only by trust-gated package setup. |
| `asset`            | Unclassified portable text files retained during import.        |

Before publish/export, package file paths must be safe relative text paths with
no duplicate normalized path and no file-vs-directory collisions. Package file
content must be valid UTF-8 text. Authored package validation also re-runs
manifest schema checks, graph checks, and engine compatibility checks. Project
reference checks run on project-context install, load, and launch paths that
provide role/capability registries.

## Human-review feedback consumer (Implemented — ADR-138)

For a `human` node whose allowed decision can rework, compilation must prove the
feedback reaches every allowed target before the Flow can be published,
installed, or launched. The effective variable is `rework.commentsVar`, falling
back to `finish.human.commentsVar`; it is a valid top-level template key. Each
target must be a renderer and reference that exact key in the field it renders:
`action.prompt` for `ai_coding`, `judge`, and `orchestrator`; `action.command`
for `cli` and `check`. Missing keys, non-renderer targets, and non-consuming
templates fail with contextual `CONFIG` before a reviewer can lose feedback.

The generated rework input is server-composed from the review summary, open
threads, and completed gate-chat turns. Its byte format is stable. The review
workspace previews the exact packet and target before fresh submission; the
runner verifies/records the same packet digest when consuming it. This adds no
DSL syntax and preserves the existing `commentsVar` transport.

## `settings.context_repos` — read-only sibling-repo mounts (Implemented — ADR-157)

**(Designed — [ADR-157](decisions.md#adr-157-read-only-sibling-repo-context-mounts),
engine >= 3.4.0.)** A node may declare sibling projects whose repositories the
session gets to **read** — the answer to "this change needs the API contract from
the other repo" without giving the run a second writable workspace.
`project = repo` is unchanged: one run still owns exactly one worktree.

```yaml
settings:
  context_repos:
    - project: other-service # project SLUG, resolved at launch
      ref: main # optional; default = that project's default branch
```

- `project` — a MAIster project **slug**, resolved at launch against the
  registered projects. Unknown or archived → the launch is refused
  `MaisterError("PRECONDITION")` naming the slug.
- `ref` — optional committish (branch, tag, or sha). Absent ⇒ that project's
  default branch. Resolution does **no auto-fetch**; an unresolvable ref refuses
  the launch with `PRECONDITION`.
- The array is capped at **8** entries.

**Node types.** `context_repos` is accepted on **`ai_coding`, `judge`, and
`orchestrator` only** — the three node types that dispatch to the same
ACP-session arm. `cli` and `check` are **excluded by design**: they are not ACP
sessions, and declaring the key on one is a schema rejection, not a silent
no-op. (Consistently, the derived `MAISTER_CONTEXT_REPOS` env var never reaches
a `cli`/`check` child — ADR-153 gives those an allow-listed env and this var is
deliberately not on that list. See §env whitelist + secret blocklist.)

**Engine floor.** `CONTEXT_REPOS_ENGINE_MIN = "3.4.0"`; `MAISTER_ENGINE_VERSION`
moves `3.3.0 → 3.4.0`. The floor is enforced at **manifest load time**, mirroring
the ADR-154 `MAISTER_FLOW_DIR` gate: a manifest declaring `context_repos` whose
`compat.engine_min` is below `3.4.0` is refused with `MaisterError("CONFIG")`,
and the message names the required bump. Flows that declare no `context_repos`
stay valid at any `engine_min`.

**Materialization + lifecycle.** Each declaration becomes a detached, read-only
checkout at `<runDir>/context/<siblingSlug>/` — that is
`.maister/<consuming-slug>/runs/<runId>/context/<siblingSlug>/`. That location is
load-bearing twice over: it sits **outside** the worktrees root, so the sibling
project's workspace reconciler never sees a foreign checkout as a stray
worktree, and it sits **inside** the existing prompt-confinement allow-set, so no
supervisor confinement change is implied. The resolved set is snapshotted on
`runs.context_mounts` at launch; the terminal path and the GC backstop read that
snapshot, never the manifest, which can drift after launch.

**Read-only is enforced, not merely declared.** The supervisor receives the
resolved set as the `contextMounts[]` field on `POST /sessions` and denies every
write-class tool call resolving under a mount root, unconditionally, in the same
permission handler that evaluates `hooks.pathGuard`. A terminal dirty-check per
mount (`git status --porcelain`) records quarantine evidence if anything slipped
through; the mount is discarded either way (it is detached, on no branch).
Consent in v1 is the launching user's `readRepoFiles` grant on each sibling
project — a missing grant refuses the launch with `PRECONDITION` naming the
project. Platform-agent runs declare the same mounts through their project
attachment instead, where the attaching admin is the consent event.

See [`supervisor.md`](supervisor.md) for the wire field and the derived
`MAISTER_CONTEXT_REPOS` child env var,
[`configuration.md`](configuration.md) for `MAISTER_CONTEXT_MOUNT_ENABLED`, and
[`system-analytics/flow-settings.md`](system-analytics/flow-settings.md) for the
mount lifecycle state machine.

## See also

- `docs/flow-aif-plugin.md` — walkthrough of the bundled `aif` plugin.
- `docs/system-analytics/flow-packages.md` — package lifecycle, trust, revisions.
- `docs/flow-installer.md` — install pipeline + local-source path.
- `docs/supervisor.md` — ACP wire, SSE events, prompt endpoint.
- `docs/getting-started.md` — end-to-end "Launch a run" recipe.

## `settings.plan_review` (Implemented — ADR-137)

Only a `human` node may opt in. It names current `plan-document` and
`plan-review` artifacts, `comments_var`, ordered `answers_var`, a declared
`rework` transition, and a positive `max_decision_reworks`. It requires engine
`3.1.0`, exactly `approve|rework` outcomes, and an approve transition that is
outside the node's declared rework targets.
The compiler rejects auto-pass, notify-only, safe-forward, takeover, implicit
node-id/prompt matching, missing artifacts, and unbounded cycles. Runtime
forces the human pause; decision answers re-enter only the declared target.
`max_decision_reworks` bounds the reworks that answered new decisions. A
re-asked decision keeps its earlier answer while its chosen option is still
offered, and a round with nothing left to ask pauses for approval.

## Durable wait and publication nodes (Implemented)

A project Flow can await a condition with engine minimum 3.14.0. Put the
condition selector in `on` and declare every result in `transitions`.
A wait's positive integer `timeout` is in seconds. For a timer, `on.after`
is a positive integer or `on.until` is an RFC 3339 instant. This example
runs the normal completion path after sixty seconds and gives timeout and
cancellation their own edges.

```yaml
compat: { engine_min: "3.14.0" }
nodes:
  - id: delay
    type: wait
    on: { kind: timer, after: 60 }
    timeout: 120
    transitions: { elapsed: done, timeout: on_timeout, cancelled: on_cancel }
```

| Selector | Additional fields | Outcome keys |
| --- | --- | --- |
| `timer` | Exactly one of `after`, `until` | elapsed, timeout, cancelled |
| `comment` | Optional `actor` with `type` and `id` | commented, timeout, cancelled |
| `run` | `run_id`; exactly one of `relation` (parent/child) or directed `relation_id` | done, failed, review, crashed, abandoned, timeout, cancelled |
| `signal` | `name`, finite `outcomes`, optional `payload_schema`, optional `bind: head_sha` | declared keys, timeout, cancelled; stale if bound |
| `ci` | `publication` node ID, `transport` (push/pull), required `checks` (exact provider labels, up to 256 characters each), declared `issuer` and push `name`. `provider_issuer` is required on a push CI node used by `autonomous_completion`. | success, failure, cancelled, timeout, stale |
| `pr` | `publication` node ID with a PR receipt | merged, closed, conflict, timeout, cancelled, stale |

Missing timeout or cancellation routes, an undeclared signal outcome, a
remote schema reference or a cycle without a bounded rework declaration
are configuration errors. The resolver freezes the current input and graph
revision. Rework creates a fresh occurrence. The attempt's wait-result
is bounded data and includes provenance. It cannot supply command input or
interpolation syntax.

Each resolved attempt exports `steps.<id>.vars.waitData.kind`. Timer data includes
`dueAt` and `deadline`, comment data includes `taskId`, related-run data includes
`runId`, and signal data includes `name` and the boolean `hasPayload`. CI and PR
data include `publicationId`, and CI includes an array of declared `failedChecks`.
In a graph agent action prompt, `{{ steps.<id>.vars.waitData.content }}`
requests a separate quoted JSON record for the latest successful wait attempt.
Signal payloads retain their JSON types. Comment content is read from its exact
project and task and appears as a JSON `text` field. The prompt renderer inserts
this bounded record after instruction and capability rendering. CLI and check
commands can read the public fields above. Content is available only at the
agent prompt sink and through the authorized wait detail.

Engine minimum 3.14.0 adds `publish` with PR mode absent, draft or ready,
plus CI and PR wait selectors. A provider wait must reference the successful
publication on its current path. Engine minimum 3.15.0 adds explicit
terminal failure targets such as `{ end: failed, reason: wait_timeout }`.
The existing `failed` node ID remains valid as a string target.

For evidence-gated completion on 3.15.0, declare `autonomous_completion`
on the reviewed Flow. Set `ci` to a CI wait node ID, `gates` to the
required blocking `{ node, gate }` pairs, and `review` to a blocking
AI judgment pair. Each pair names the producing node and its pre-finish
gate. Optional `failure_reasons` lists the classified terminal outcomes
that the Flow can authorize. At launch the server freezes the declaration
and the project limits with the pinned revision. Live limits can narrow
the grant.

See [waits](system-analytics/waits.md) for precedence, authority and resume
semantics and [execution policy](system-analytics/execution-policy.md) for
completion grants and refusal behavior.

Other valid `on` values (with outcome routes as listed above) include
`{ kind: comment, actor: { type: user, id: reviewer-1 } }`,
`{ kind: run, run_id: run-1, relation_id: relation-1 }`,
`{ kind: signal, name: build, outcomes: [pass, fail], bind: head_sha }`,
`{ kind: ci, publication: publish, transport: pull, checks: [test], issuer: github-main }`
and `{ kind: pr, publication: publish }`. Phase B examples require 3.14.0.

For push delivery, `issuer` identifies the authorized project signal token.
The callback can advance the graph after the exact publication ref is verified.
With `autonomous_completion`, `provider_issuer` names the check publisher for a
separate current provider scan. Both source identities require project approval.
A callback alone supplies no promotion authority.

Refused variants include a timer with both `after` and `until`, a comment
restricted to an unknown actor kind, a self-referencing run, a signal
declaring the engine-owned `timeout` result, a CI declaration with an empty
check list, and a PR wait referencing a publication that omits a PR.
