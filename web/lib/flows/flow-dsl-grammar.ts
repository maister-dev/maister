// SSOT for the Flow DSL grammar shown to the Studio assistant (every turn) and
// shipped as the `/flow-authoring` skill's `references/flow-dsl.md`. Pure +
// deterministic. A drift guard (flow-dsl-grammar.test.ts) introspects
// config.schema.ts and fails if any node type / settings key / enum value is
// absent here. This file also documents prompt render/storage conventions that
// live outside Zod, so the assistant and the `/flow-authoring` skill stay aligned
// with runtime prompt resolution.

export function buildFlowDslGrammar(): string {
  return GRAMMAR;
}

const GRAMMAR = `# Flow DSL grammar (authoritative, typed-node graph)

This reference is generated from the runtime Zod schema (\`config.schema.ts\`) plus
the prompt render/storage contracts, and is drift-guarded — when it lists a field,
type, enum value, skill mention form, or template expression form, that is the
accepted shape. A flow manifest declares a non-empty \`nodes[]\` runtime graph
wired by named \`transitions\`. Engine 3.0.0 refuses legacy \`steps[]\`
manifests; republish them as node graphs.

## Manifest header

\`\`\`yaml
schemaVersion: 1
name: my-flow
runner_profiles:
  claude-code: { capability_agent: claude, adapter: claude, model: claude-sonnet-4-6, provider: { kind: anthropic } }
compat: { engine_min: 3.0.0 }   # graph-only authoring baseline
reentry: verify                  # optional; engine_min >= 3.5.0 (ADR-160)
nodes: [ ... ]                   # required and non-empty
\`\`\`

- \`reentry\` (engine_min >= 3.5.0, ADR-160) is a FLOW-LEVEL key naming the node
  an operator's rework claim re-enters the graph at after a finished \`Review\`
  run is taken back for correction. It MUST name a node id present in
  \`nodes[]\` or the manifest fails to compile (CONFIG). It is the first link of
  a three-step chain — declared \`reentry\`, else the last executed \`human\`
  node's \`transitions.takeover\` target, else the claim is refused — so
  declaring it WINS over a present takeover transition, and it is what makes a
  flow with no \`human\` node claimable at all. Compile-time only: it is never
  persisted to a DB column, and an operator can never override it.

## Plain-workspace result declaration (runtime qualification pending)

The optional manifest-level \`execution\` is a strict object:

\`\`\`yaml
compat: { engine_min: 3.12.0 }
execution: { workspace: none, completion: result }
result:
  export: { schema: ./schemas/diagnosis.json, from: [diagnose], required: true }
\`\`\`

This declaration requires \`engine_min >= 3.12.0\` and a mandatory result export.
It does not carry ownership or grants; the server binding supplies those.
Absent \`execution\` preserves existing repository behavior without new defaults.
The declared subset allows only \`ai_coding\`, \`orchestrator\`, \`human\`, and
\`form\` nodes. It refuses \`setup\`, shell \`requirements\`, pre-finish gates,
repository \`context_repos\`, writable workspace access, human \`allowTakeover\`
and \`allowFurtherTracks\`, repository \`diff\`/\`commit_set\` outputs and
repository \`plan_review\`. AI/coordinator \`finish.human\` is refused in favor
of an explicit human node. Explicit retry and rework workspace policies must be
\`keep\`; an omitted retry workspace policy retains its repository rewind default
and is therefore refused here. Use explicit human/form nodes and required result
validation. Company result-only graphs require engine 3.12.0 or newer and a
current reviewed company binding. Enablement and launch enforce the declared
engine range before execution; no project carrier or repository is synthesized.
The initial native company path also refuses package/node \`mcps\`, node
\`restrictions\`, \`tools\`, \`settingsProfile\`, \`artifactAccess\`, \`enforcement\`,
\`hooks\` and permission-mode overrides. Its current reviewed professional policy
supplies the exact native knowledge MCP-only surface; project capability defaults
and ambient built-in tools cannot enter through this declaration.

The company graph prompt contract uses \`assignment.id\`, \`assignment.inputRevision\`,
\`assignment.inputSha256\`, and the frozen objective fields \`assignment.objective\`,
\`assignment.expectedOutcome\`, \`assignment.input\`, \`assignment.targetIds\`,
\`assignment.inputRefs\`, \`assignment.constraints\`, \`assignment.expectedResult\`,
and \`assignment.verification\`. Its real \`run.id\` and company \`run.owner\` do
not imply a Task: \`task.*\`, \`run.attemptNumber\` and \`run.projectSlug\` are
absent for company execution. Undefined repository-only references fail strict
rendering. Shared \`executor\`, \`steps\`, \`artifacts\` and filtered \`env\`
semantics are unchanged. Input text is inserted once, never reparsed as templates.
Native company dispatch and project-assignment wiring still require runtime
qualification; this context contract alone does not enable company execution.

## Node types (discriminated by \`type\`)

Fields common to every node: \`id\`, \`type\`, \`transitions\`, \`input\`, \`output\`,
\`pre_finish\`, \`finish\`, \`rework\`, \`decide\`, \`retry_safe\`, \`session\`.

- **ai_coding** — an ACP agent coding session. \`action: { prompt }\` (required).
  \`settings\` = ai_coding settings (below). May add \`retry_policy\` and
  \`session_policy\`.
- **orchestrator** — a supervisory agent session that spawns and coordinates
  child runs/tasks. \`action: { prompt }\`. \`settings\` = ai_coding settings plus a
  \`delegation\` block (v2, ADR-165):
  \`{ max_depth, max_fanout, max_active_children, budget }\`. At
  \`compat.engine_min >= 3.7.0\` these are LIVE: the effective bound is
  \`min(instance ceiling, declared)\` — an author can only LOWER a ceiling, never
  raise it — and the defaults when omitted are depth 2, fan-out 6, active
  children 3. \`max_depth\` counts ABSOLUTE depth from the TREE root and is
  min-merged with the root's, so a flow that may run as a CHILD must declare the
  depth its own children will occupy in the whole tree, not the levels it adds:
  a research flow nested one level down, whose agents sit at depth 2, needs
  \`max_depth: 2\`. \`budget: { max_tokens, wall_clock_minutes, max_child_runs,
  consecutive_failures }\` is REQUIRED and COMPLETE on an orchestrator at that
  floor. \`max_child_runs\` binds at EVERY ancestor; the other three bind at the
  tree ROOT. Going over \`max_active_children\` is NOT a refusal — the child stays
  \`Pending\` and starts when a sibling frees a slot. Below \`3.7.0\` the whole
  block stays advisory and the instance ceilings alone bind.
- **consensus** — a FIRST-CLASS multi-agent agreement node. Emit
  \`type: consensus\` directly with \`prompt\`, \`participants\` (≥2, each
  \`{ id, agent|runner, workspace? }\`), a \`synthesizer\` (\`{ agent|runner }\`),
  \`material_axes\` (≥1), \`workspace\`, \`rounds: { mode, max }\`, and
  \`on_no_consensus\`. It MUST also declare \`output.produces\` with EXACTLY these
  two artifacts or compile fails (CONFIG):
  \`{ id: consensus_plan, kind: plan, current: true }\` and
  \`{ id: debate_log, kind: human_note, current: true }\`. N independent drafters
  fan out and the synthesizer merges them into one result. The node
  \`prompt\` is template-rendered like \`action.prompt\` (\`{{ task.prompt }}\`,
  \`{{ steps.<id>.vars.<name> }}\`, \`{{ artifacts.<id>.content }}\`); a flow that
  relies on it SHOULD declare \`compat.engine_min >= 3.8.0\` — older engines
  forward the literal text to the drafters. **NEVER emulate
  consensus with two judge nodes** — it is a native fan-out/merge node.
- **judge** — an LLM verdict (no code changes). \`action: { prompt }\`. A
  RUNNER-BEARING node: it resolves via \`settings.runner\` (or its \`session:\`).
  \`settings\` = judge settings (below).
- **cli** — a shell command, no agent. \`action: { command }\`. \`settings\` =
  cli/check settings. May add \`retry_policy\`.
- **check** — a shell command, gate-style. \`action: { command }\`. \`settings\` =
  cli/check settings.
- **human** — a HITL decision. No \`action\`; \`finish.human:
  { role, decisions, commentsVar }\`. \`settings\` = human settings.
- **form** — a HITL form collection. No \`action\`; \`settings.form_schema\`
  (required) is the JSON form it collects against, finishing on
  \`transitions.success\`.

## Structured Ask form nodes (engine_min >= 3.16.0)

A form node's schema may be a legacy document with \`schemaVersion\` and
\`fields\`, or Structured Ask v1 with \`kind: "structured_ask"\`,
\`version: 1\` and ordered \`sections\`. Each question has a unique \`id\`,
\`type\`, \`label\` and \`required\`. The response has an \`answers\` map
keyed by question ID. Use another form node or \`ask_human\` round after
reading the first answer when later questions depend on it. Result exports,
result profiles and \`output.result.schema\` use the legacy grammar.

## Durable waits (engine_min >= 3.14.0)

A \`type: wait\` node declares \`timeout\` in positive seconds, an \`on\`
condition and one transition for each outcome. Wait nodes have no session,
action or settings. Their typed \`wait-result\` is supplied by the engine.
Use the output as data only. \`steps.<id>.vars.waitData\` contains typed condition
metadata. A literal \`{{ steps.<id>.vars.waitData.content }}\` in an agent action
requests a separate untrusted JSON record at dispatch. Command templates only see
the metadata.

- \`on: { kind: timer, after: 60 }\` (or supply RFC 3339 \`until\`) routes
  \`elapsed\`, \`timeout\` and \`cancelled\`.
- \`kind: comment\` optionally restricts \`actor: { type, id }\` and routes
  \`commented\`, \`timeout\` and \`cancelled\`.
- \`kind: run\` takes \`run_id\` and exactly one of \`relation\` (parent or child)
  or \`relation_id\`; it routes \`done\`, \`failed\`, \`review\`, \`crashed\`,
  \`abandoned\`, \`timeout\` and \`cancelled\`.
- \`kind: signal\` requires \`name\`, unique declared \`outcomes\`, optional
  bounded \`payload_schema\` and optional \`bind: head_sha\`. Supply routes for the
  declared outcomes, \`timeout\`, \`cancelled\` and \`stale\` when bound.
- Starting at 3.14.0, \`type: publish\` and \`kind: ci\` bind checks to a
  publication. CI takes \`publication\`, \`transport\`, \`checks\` and \`issuer\`.
  Push CI also takes a signal \`name\`; to use it for \`autonomous_completion\`
  at 3.15.0, declare an independently approved \`provider_issuer\`.

## Node \`settings\` by type

- **ai_coding / orchestrator**: \`runner_type\`, \`runner\`, \`agent\`, \`model\`,
  \`thinkingEffort\`, \`mcps\`, \`tools\`, \`settingsProfile\`,
  \`workspaceAccess\`, \`artifactAccess\`, \`permissionMode\`, \`limits\`,
  \`restrictions\`, \`enforcement\`, \`hooks\`, \`context_repos\`
  (orchestrator also: \`delegation\`).
- In a project task Flow, an **ai_coding** node can opt in with
  \`settings.productArtifacts: true\` to publish a versioned Product preview.
- **judge**: \`runner\`, \`mcps\`, \`tools\`, \`restrictions\`,
  \`permissionMode\`, \`thinkingEffort\`, \`limits\`, \`enforcement\`, \`hooks\`,
  \`context_repos\` (\`settings.model\` was REMOVED — judge is runner-bearing).
- \`context_repos\` (engine_min >= 3.4.0, ADR-157) declares READ-ONLY sibling
  repos this node's session may read: \`[{ project: <slug>, ref?: <branch> }]\`,
  at most 8. Each is checked out detached under the run dir and every write into
  it is denied. Available on ai_coding / judge / orchestrator ONLY — \`cli\` and
  \`check\` are not ACP sessions and reject the key.
- **human**: \`roles\`, \`assignees\`, \`decisions\`, \`allowFurtherTracks\`,
  \`allowTakeover\`, \`slaHours\`, \`stalenessHint\`, \`returnRequires\`,
  \`criticality\`, and optional \`plan_review\` (engine_min >= 3.1.0):
  \`{ plan_document_artifact, plan_review_artifact, comments_var, answers_var,
  rework_transition, max_decision_reworks }\`.
- **form**: \`form_schema\`, \`roles\`, \`criticality\`,
  \`form_attachment_bindings\` (Structured Ask v2, engine >= 3.17.0).
  Bind each attachment placeholder to a predecessor's \`{ node, output }\`.
  A downstream recipient can bind a file or image answer with
  \`input.form_answers[]\` entries \`{ form, field, as }\`.
- **cli / check**: \`command\`, \`timeoutMs\`, \`environmentPolicy\`,
  \`inputArtifacts\`, \`outputArtifacts\`, \`failureClass\`.

## Enums

- \`thinkingEffort\`: low | medium | high
- \`permissionMode\`: ask | allow | deny
- \`workspaceAccess\`: read | write | none
- \`criticality\`: low | medium | high | critical
- \`environmentPolicy\`: inherit | clean | whitelist
- \`failureClass\`: blocking | advisory | retryable
- gate \`kind\`: command_check | skill_check | ai_judgment | artifact_required | external_check | human_review
- gate \`mode\`: blocking | advisory
- \`rework.workspacePolicies\` / \`retry_policy.workspace\`: keep | rewind-to-node-checkpoint | fresh-attempt
- \`retry_policy\`: total attempts, one or both nonempty selector lists (OR), and workspace.
  \`on_errors\`: SPAWN | EXECUTOR_UNAVAILABLE | CHECKPOINT | ACP_PROTOCOL (engine 1.4.0+).
  \`on_reasons\`: context_exhausted | max_output_tokens (engine 3.13.0+).
  To retry an overflow in a fresh session and keep files, set \`on_reasons: [context_exhausted]\` and \`workspace: keep\`.
- consensus \`rounds.mode\`: single_pass | iterate
- consensus \`on_no_consensus\`: escalate
- \`enforcement\` per-class mode: strict | instruct | off
- \`session_policy\`: resume | new_session

## Typed Plan review (engine_min >= 3.1.0)

A \`human\` node may declare \`settings.plan_review\` to bind immutable plan
evidence to a bounded decision/rework lifecycle. Both artifact ids MUST name
artifacts required by the review node, \`comments_var\` MUST match the node's
rework feedback variable, \`answers_var\` receives the accepted defaults or
explicit answers, \`rework_transition\` MUST name the declared rework outcome,
and \`max_decision_reworks\` MUST be positive. The parent human outcomes are
exactly \`approve | rework\`; manual takeover is not part of this boundary.

## Consensus workspace shape

Consensus \`workspace\` fields are objects, never bare strings. Both the
node-level \`workspace\` and any participant-level \`workspace\` use this exact
shape:

\`\`\`yaml
workspace: { mode: repo_read }
participants:
  - id: architect
    runner: codex
    workspace: { mode: repo_read }
\`\`\`

Do not write a scalar workspace value such as \`workspace: repo_read\`; package
validation rejects it because the runtime expects \`{ mode: repo_read }\`.

## Sessions & the unified runner config (engine_min >= 2.0.0)

A flow groups runner-bearing nodes into **sessions** — one ACP process + one
continuous \`acp_session_id\` resumed in graph order. A node opts in via a
top-level \`session: <name>\` field (a key in the manifest \`sessions:\` map):

\`\`\`yaml
sessions:
  review: { runner: claude-opus }   # runner is a profile-ref OR an inline config
nodes:
  - { id: implement, type: ai_coding, action: { prompt: ... } }   # implicit 'default' session
  - { id: review, type: ai_coding, session: review, action: { prompt: ... } }
\`\`\`

- A node with neither \`session:\` nor \`settings.runner\` joins the implicit
  **\`default\`** session; \`settings.runner\` + no \`session:\` → a solo session.
- \`judge\` is runner-bearing — it resolves via \`settings.runner\` (or its
  \`session:\`); \`judge.settings.model\` is REMOVED.
- \`consensus\` is EXCLUDED from \`sessions:\` — a consensus node MUST NOT declare a
  \`session:\` (compile fails CONFIG); its participants/synthesizer carry their own
  \`runner\`.
- A node \`session:\` that is neither \`default\` nor a declared \`sessions:\` key
  fails to compile (CONFIG).

**Unified runner config** — \`runner_profiles\` values, \`sessions[].runner\`, node
\`settings.runner\`, and consensus participant/synthesizer \`runner\` all accept the
same shape (a profile-ref string OR an inline object):
\`{ runner_type, capability_agent, adapter?, model?, model_family?, provider?, permission_policy, effort?, env? }\`.
\`effort\` is the thinking effort (low | medium | high); \`env\` is a passthrough
NAME map whose values are \`env:NAME\` references only (never literal secrets).

## Gates — \`pre_finish.gates[]\` (these BLOCK)

Each gate: \`{ id, kind, mode, command?, prompt?, skill?, inputArtifacts?,
output?, staleFrom?, external?, calibration?, must_touch?, must_not_touch? }\`.
A \`blocking\` gate that fails halts the node; \`advisory\` only records a signal.
\`must_touch\`/\`must_not_touch\` are valid ONLY on \`kind: artifact_required\`.

## Typed artifacts

- \`output.produces: [{ id, kind, requiredFor?: [review|merge] }]\`
- \`output.result: { schema, required?, on_mismatch? }\` — opt-in structured output
- \`input.requires: [{ artifact: <id>, kind, inline?: true }]\`

Artifact \`kind\` is a platform artifact kind (e.g. \`diff\`, \`test_report\`,
\`ai_judgment\`, \`generic_file\`). A required-but-absent artifact fails as
PRECONDITION.

### Structured node result (\`output.result\`, ADR-063 + ADR-162)

\`output.produces\` is EVIDENCE (artifact bodies); \`output.result\` is the node's
RESULT — a small typed object folded into \`node_attempts.vars\` that later nodes
read as \`{{ steps.<id>.vars.<key> }}\` and \`decide: { from: output.<path> }\`
routes on. Never put an artifact body in a result.

\`schema\` REFERENCES a package-root document — \`./schemas/<name>.json\`. The
schema file IS the contract: reference it, never restate its fields in the
manifest.

**Transport is fixed by node type — never declared:**

| Node type | How the result is produced |
| --- | --- |
| \`ai_coding\`, \`judge\`, \`orchestrator\` | The agent ends its turn with a sentinel-tagged JSON block (exact form below); the LAST such block in the 1 MiB-capped stdout wins. An orchestrator is read only on the turn that completes it — a turn parking on children is never validated. |
| \`cli\`, \`check\` | The command writes its JSON to \`\$MAISTER_OUTPUT_FILE\` (injected per attempt). |
| \`consensus\` | The engine's own \`vars\` are validated in place — nothing to emit. |
| \`human\`, \`form\`, \`wait\` | NO configurable channel. Declaring \`output.result\` on them is REFUSED at load. |

The sentinel block, verbatim — an opening fence tagged \`json maister:output\`,
the JSON object, then a bare closing fence:

\`\`\`\`
\`\`\`json maister:output
{ "verdict": "pass", "tags": ["a"] }
\`\`\`
\`\`\`\`

Prompt the agent for that block in the node's own \`action.prompt\` — the engine
never injects the instruction.

**Schema grammar:** \`string | number | boolean | enum | array | object | json\`.
\`json\` accepts any JSON value and is the ONLY type where an explicit \`null\`
counts as present. \`array\` takes an optional recursive \`items: { type, ... }\`;
without it the array is untyped. Objects are OPEN — undeclared keys pass and are
preserved verbatim into \`vars\`.

**Bounds** (before any field check): payload <= 256 KiB
(\`MAISTER_NODE_OUTPUT_MAX_BYTES\`), nesting depth <= 64, <= 10 000 total object
keys, <= 10 000 elements per array, and an own key \`__proto__\`/\`constructor\`/
\`prototype\` at any depth is rejected.

**Engine floors:** \`output.result\` anywhere needs
\`compat.engine_min >= 1.3.0\`; on \`orchestrator\`/\`consensus\`, and for any
schema document using \`json\` or \`items\`, it needs \`compat.engine_min >= 3.6.0\`.
The flow-level \`result.export\`, \`delegation.max_active_children\` and
\`delegation.budget\` need \`compat.engine_min >= 3.7.0\`.
\`required: true\` excuses ABSENCE only — a present-but-invalid payload always
fails \`CONFIG\` unless \`on_mismatch\` routes it into rework.

### AI output repair (engine_min >= 3.18.0, ADR-252)

Opt-in bounded same-attempt corrective loop for \`ai_coding\`, \`judge\`, and
\`orchestrator\` nodes. Any new keyword below requires
\`compat.engine_min >= 3.18.0\`:

- \`defaults.output_repair\` / \`output.repair\` (strict):
  \`{ enabled: boolean, max_turns?: 1..5, on_session_unavailable?: fail | new_session, on_exhaustion?: fail | on_mismatch }\`.
  Default \`max_turns\` is \`2\`, default \`on_session_unavailable\` is \`fail\`,
  default \`on_exhaustion\` is \`fail\`. Omit the optional keys when
  \`enabled: false\`. Effective \`output.repair.enabled: true\` cannot be combined
  with \`output.result.on_mismatch: retry\` unless the node opts out with
  \`output.repair: { enabled: false }\`.
- \`output.changes\` (strict, AI nodes with a workspace only):
  \`{ required: boolean, paths?: string[1..32] }\`. Refused when
  \`execution.workspace: none\`.
- AI \`output.produces[]\` may declare \`path\` (up to 13 unique normalized
  case-insensitive literal repository paths), \`allow_empty\` (default \`true\`,
  strict byte check), \`required_sections\` (1..25 Markdown headings, 1..160
  chars, not on \`visual_evidence\`), and \`root: workspace\` (\`cli\`/\`check\`
  keep \`root: attempt\`).

### Public run result (\`result.export\`, ADR-165; requires \`compat.engine_min >= 3.7.0\`)

\`output.result\` is a NODE's result. \`result.export\` is the whole RUN's — the
one value a delegating orchestrator reads back through \`run_collect\`. Declare it
at the TOP LEVEL, beside \`nodes\`:

\`\`\`yaml
result:
  export:
    schema: ./schemas/research-result.v1.json   # same package-root JSON document
    from: [orchestrate]                          # every permitted producer node
    required: true                               # default
\`\`\`

Load rules (all CONFIG): each \`from\` entry must name an existing node, must not
be \`human\`/\`form\`, must declare \`output.result\`, and must declare the SAME
\`schema\` path. Under a required export a producer's \`output.result.required\` is
FORCED true. The launcher resolves the schema from the PINNED revision before
the worktree exists and snapshots it on the run, so re-pointing the flow later
changes nothing for a run already in flight.

**Result-only completion.** A run that declares \`result.export\`, published a
valid result, and changed NOTHING in its worktree finishes \`Running -> Done\`
WITHOUT a Review step and without promoting anything. Any other success exit is
\`Review\`, exactly as before. This is what lets a research flow be delegated and
then clean up after itself — the coordinator only collects.

At \`graph_completed\` a REQUIRED export with no valid result FAILS the run
(\`run.failed{reason: "result_missing"}\`) instead of reaching Review.

### Operational agents (engine 3.9.0, ADR-195) and routing guidance (engine 3.19.0, ADR-255)

Package-root agents (\`maister-agents/<stem>.md\`) may declare an optional
bounded \`route_when\` string (\`1..2,000\` non-whitespace characters) describing
suitable tasks, complexity, constraints, exclusions, and expected output.
Declaring \`route_when\` on any agent definition (explicit or omitted \`kind\`)
requires package \`compat.engine_min >= 3.19.0\`. \`route_when\` is untrusted
routing guidance with no tool or launch authority and may be replaced or
restored per project attachment.

Package-root agents may declare \`kind: operational\` and
\`completion: { contract: operational_v1 }\`; the PACKAGE must declare
\`compat.engine_min >= 3.9.0\`. Omitted kind remains \`code_delivery\`.
Operational agents are finite standalone sessions with their own completion
boundary. Do not bind them as Flow personas/subagents or give them a delegated
\`resultProfile\`, persistent session or shared writable workspace. Workspace
access and permission approval remain separate axes. Their required final
\`json maister:output\` value is validated against the frozen platform contract;
complete success, including zero new work, finishes Done without code delivery.
Partial/blocked/failed execution remains an actionable failure with evidence.

### Delegated agent results (\`result_profiles\` + \`resultProfile\`, ADR-165)

A delegated AGENT child publishes its result under a NAMED contract the PACKAGE
declares in \`maister-package.yaml\`:

\`\`\`yaml
result_profiles:
  research:
    schema: ./schemas/research-result.v1.json
\`\`\`

The orchestrator selects one by NAME on \`run_delegate\` / \`run_plan\`
(\`resultProfile: "research"\`), never by path; the name resolves against the
PARENT run's pinned revision. The child must end its final turn with the same
\`json maister:output\` sentinel block. A missing or invalid required result FAILS
the child. \`resultProfile\` is refused on a flow target (a flow declares its own
\`result.export\`) and with \`persistent: true\`.

**\`run_collect\` v2.** Read \`result.value\` — the validated public result — not
the deprecated \`outputText\`. \`resultStatus\` says why it is absent
(\`pending | valid | absent | missing | stale | invalid | unavailable\`) and
\`resultFailure\` carries the reason. Collect is idempotent and shows only DIRECT
children.

### Artifact body injection (ADR-120; requires \`compat.engine_min >= 2.2.0\`)

Forward a prior artifact's resolved **body** into a prompt (not just its metadata):

- \`{{ artifacts.<id>.content }}\` — manual placement of the \`current\` artifact's
  body (diff/log/plan/test-report text, or pretty-printed JSON for a
  \`gate-verdict\`/\`hitl-response\` locator). Optional — use the guarded form
  \`{{ artifacts.<id>.content ?? '' }}\` when it may be absent. Usable in
  \`action.prompt\`, \`cli.command\`, and the field a gate renders (an
  \`ai_judgment\` gate's \`prompt\`, a \`skill_check\`/\`command_check\` gate's
  \`command\`).
- \`input.requires: [{ artifact: <id>, kind, inline: true }]\` — auto-appends an
  XML block \`<artifact id="<id>" kind="<kind>">…body…</artifact>\` to the node's
  rendered \`action.prompt\` (dedup-guarded if the prompt already references the
  body manually). Valid ONLY on prompt-bearing nodes (\`ai_coding\`/\`judge\`/
  \`orchestrator\`); refused on \`cli\`/\`check\`/\`human\`/\`form\` (\`CONFIG\`).
- A body-injectable artifact id MUST be a slug (\`^[A-Za-z0-9_-]+\$\`).
- The body is capped at 256 KiB (\`MAISTER_ARTIFACT_INLINE_MAX_BYTES\`) at
  injection; declaring either surface requires \`compat.engine_min >= 2.2.0\`.

## Prompt authoring: skills and template variables

- In \`action.prompt\`, use the storage-canonical skill mention \`@skill:<slug>\`
  for package skills, for example \`@skill:aif-fix\` or \`@skill:aif-commit\`.
  Prefer local names for skills shipped by this package. To select a skill
  from another available package use \`@skill:<package>:<slug>\`, for example
  \`@skill:core-pg:database-migrations\`. Qualification does not enable sharing.
  The runner derives the physical name and adapter-specific invocation syntax
  at launch time. Keep generated names and slash or dollar sigils out of stored
  Flow YAML.
- Use the selected node's variable catalog when it is available. Insert the
  catalog's \`insertText\` value inside \`{{ ... }}\` exactly.
- Bare variables are safe only when the catalog says
  \`availability=definite\` and \`presence=required\`, for example
  \`{{ task.prompt }}\`.
- Optional/conditional variables MUST use the guarded default form
  \`{{ <path> ?? '<literal>' }}\`, for example \`{{ task.title ?? '' }}\`,
  \`{{ artifacts.plan_doc.uri ?? '' }}\`, or
  \`{{ steps.plan.vars.notes ?? 'none' }}\`.
- \`env.*\` variables are runtime-provided and deliberately unenumerated; use
  them only when the runner environment supplies the key, and prefer a guarded
  default unless absence is a hard failure.

## Transitions, rework, decide

\`transitions\` maps a node's decision/outcome to the next node id (\`done\` is the
implicit terminal). \`rework: { allowedTargets, workspacePolicies, maxLoops,
commentsVar?, session_policy?, allow_session_override? }\` bounds a feedback
loop (\`allow_session_override\`, default \`false\`, requires
\`compat.engine_min >= 3.18.0\` and permits an operator to override an explicit
\`new_session\` policy when the target session is eligible). \`decide: { from, cases? }\`
routes dynamically (\`from: verdict\` with a \`cases\` table, or
\`from: output.<dot.path>\`).

For a \`human\` node with a declared rework transition, \`commentsVar\` is required
(from \`rework.commentsVar\` or \`finish.human.commentsVar\`) and must be a
top-level template key. Every \`rework.allowedTargets\` destination must be an
\`ai_coding\`, \`judge\`, \`orchestrator\`, \`cli\`, or \`check\` renderer that reads that
exact key in its rendered \`action.prompt\` or \`action.command\`. Use
\`{{ review_comments }}\` or a guarded \`{{ review_comments ?? '' }}\` form. The
compiler rejects a Flow that could otherwise drop reviewer feedback.

## Complete example

\`\`\`yaml
schemaVersion: 1
name: bugfix
runner_profiles:
  claude-code: { capability_agent: claude, adapter: claude, model: claude-sonnet-4-6, provider: { kind: anthropic } }
compat: { engine_min: 3.0.0 }
nodes:
  - id: fix
    type: ai_coding
    action:
      prompt: |
        @skill:aif-fix {{ task.prompt }}
        {{ review_comments ?? '' }}
    output:
      produces:
        - id: impl-diff
          kind: diff
          requiredFor: [review]
    transitions:
      success: review

  - id: review
    type: human
    input:
      requires:
        - artifact: impl-diff
          kind: diff
    pre_finish:
      gates:
        - id: impl-diff-required
          kind: artifact_required
          mode: blocking
          inputArtifacts: [impl-diff]
    finish:
      human:
        role: maintainer
        decisions: [approve, rework]
        commentsVar: review_comments
    transitions:
      approve: commit
      rework: fix
    rework:
      allowedTargets: [fix]
      workspacePolicies: [rewind-to-node-checkpoint]
      maxLoops: 3
      commentsVar: review_comments

  - id: commit
    type: ai_coding
    action: { prompt: "@skill:aif-commit" }
    transitions:
      success: done
\`\`\`

\`done\` is the implicit terminal target — no node needs to declare it.

## Templating

Prompts/commands use strict Mustache tokens. The expression grammar is either a
bare path (\`{{ task.prompt }}\`, \`{{ steps.<id>.output }}\`) or a path with a
string-literal default (\`{{ <path> ?? '<literal>' }}\`). Unknown variables throw
CONFIG. Optional or conditionally available paths should be defaulted because an
unguarded absent value can fail at runtime.
`;
