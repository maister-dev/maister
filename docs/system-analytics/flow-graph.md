# Flow graph domain

See [context limits and recovery](acp-context.md) for reason-aware retry and session attribution.

## Purpose

The **flow graph** domain is the execution-model foundation: a validated **node
graph**, an append-only **`node_attempts`** ledger, **gate execution**, and a
**review-driven rework loop**. Its boundary is the *runtime* of a single run's
traversal — how a node enters, acts, gates, finishes, and transitions, and how a
reviewer's `rework` decision jumps the pointer back and re-stales downstream
work. Package install/trust/enablement is [`flows.md`](flows.md) /
[`flow-packages.md`](flow-packages.md); the run status machine and
keep-alive/checkpoint are [`runs.md`](runs.md); the human-ask protocol is
[`hitl.md`](hitl.md); promotion readiness is [`readiness.md`](readiness.md).
Engine 3 accepts only
`nodes[]` manifests, so this domain governs every Flow run.

## Graph-only execution contract (ADR-131 — Implemented)

Engine 3.0.0 removes linear compilation, linear guards and the linear runner.
node_attempts becomes the sole execution ledger. Graph node gates,
pre_finish.gates, readiness gates and gate-result history are unchanged. The
public template namespace steps.<nodeId>.* remains an authoring name and is
resolved only from node attempts.

> **Status: Implemented.** Everything in this file is the Flow graph
> v1 execution model, shipped on the `feature/m11a-flow-graph-lifecycle` branch.
> Sub-parts owned by
> other domains are tagged inline: manual takeover / `human_edit` → **ADR-030**;
> node `settings` enforcement → **ADR-031/032** (the `hooks` guardrail capability
> class → **ADR-108**, see [`guardrail-hooks.md`](guardrail-hooks.md)); typed
> artifact instances + the `artifact_required` gate → **ADR-037/038**;
> `external_check` ingestion → **ADR-045/046/047**;
> promotion-gating readiness policy → **ADR-048**; first-class `consensus` node →
> **Implemented — ADR-109**, see [`consensus.md`](consensus.md); per-node runner config
> (`settings.runner`), node `session:` / top-level `sessions:` grouping, and
> `judge` as a runner-bearing node → **Implemented — ADR-114**, see
> [`sessions.md`](sessions.md). Decisions:
> [ADR-026](../decisions.md#adr-026-flow-graph-manifest-v1-nodes--engine-version-bump),
> [ADR-027](../decisions.md#adr-027-append-only-node_attempts-run-ledger),
> [ADR-028](../decisions.md#adr-028-full-featured-gate-execution-in-m11a-m15-re-scoped),
> [ADR-029](../decisions.md#adr-029-split-m11-into-m11a--m11b--m11c).

## Domain entities

- **Node** — a typed unit of work in a graph manifest (`nodes[]`):
  `ai_coding | cli | check | judge | human | form`, plus the Implemented
  `consensus` node (ADR-109). Carries `input.requires?`,
  `output.produces?` (typed artifact decls, **ADR-037/038**), a type-specific
  `action`, `pre_finish.gates?`, `finish` (auto or `human`), `transitions`, and
  `rework?`.
- **FlowGraph** — the normalized in-memory graph produced by `compileManifest`:
  nodes + adjacency + entry node.
- **Node attempt** — `node_attempts` row; one immutable record per execution of a
  node. `attempt` auto-increments per `(run_id, node_id)`. See ERD
  [`../db/runs-domain.md`](../db/runs-domain.md).
- **Gate** — a `pre_finish` readiness check on a node:
  `command_check | skill_check | ai_judgment | artifact_required | external_check
  | human_review`, with `mode: blocking | advisory`.
- **Gate result** — `gate_results` row; one per gate execution, holding the
  structured verdict and lifecycle status. FK to the producing `node_attempts`
  row.
- **Decision** — a declared human outcome on a `finish.human` node (e.g.
  `approve`, `rework`); maps through `transitions` to a target node id.
- **Workspace policy** — declared rework worktree treatment: `keep` (no-op),
  `rewind-to-node-checkpoint`, `fresh-attempt`. **(Implemented, ADR-079)** all
  three execute against a per-attempt node checkpoint; before ADR-079 only `keep`
  ran and the other two were validated + recorded but not executed.
- **Node checkpoint** — **(Implemented, ADR-079)** a namespaced dangling git
  ref `refs/maister/checkpoints/<runId>/<nodeAttemptId>` capturing HEAD + tracked
  + untracked (ignored excluded) before each `ai_coding`/`cli` attempt, parented
  on the current branch tip and recorded on `node_attempts.checkpoint_ref`; the
  rewind target is `<ck>^` (the pre-attempt tip). The same machinery backs the
  gate-chat neutrality baseline (ADR-078) and the review-diff `last-node` scope
  (ADR-079).
- **Rework config** — `rework.{ allowedTargets[], workspacePolicies[], maxLoops,
  commentsVar }` on a node; bounds and routes the loop.

## State machine — node attempt (execution axis)

A node attempt is one immutable ledger row using the PascalCase lifecycle
vocabulary below.

```mermaid
stateDiagram-v2
    [*] --> Pending: appendNodeAttempt<br/>(attempt = nextAttemptFor(run,node))
    Pending --> Running: action starts
    Running --> NeedsInput: human finish or<br/>agent permission/form ask
    NeedsInput --> Running: operator responds<br/>(runner-owned resume)
    Running --> Succeeded: action + blocking gates pass
    Running --> Failed: action error, blocking gate fails<br/>(no rework), or maxLoops exhausted
    Succeeded --> Stale: markDownstreamStale<br/>(downstream of a rework jump)
    NeedsInput --> Reworked: review node, rework decision<br/>(pointer moves to target)
    Reworked --> [*]: a NEW attempt opens on the target node
    Stale --> [*]: a NEW attempt re-runs this node
    Succeeded --> [*]
    Failed --> [*]
```

## State machine — gate result (verdict axis)

A gate result is lowercase — the gate-verdict vocabulary
([ADR-028](../decisions.md#adr-028-full-featured-gate-execution-in-m11a-m15-re-scoped)).

```mermaid
stateDiagram-v2
    [*] --> pending: createGateResult
    pending --> running: dispatch by kind
    running --> passed: command exit 0 / verdict ok
    running --> failed: non-zero exit / unparseable verdict
    running --> skipped: artifact_required (legacy stub path, pre-ADR-037)
    pending --> passed: external_check report (POST .../gates/{gateId}/report)
    pending --> failed: external_check report (POST .../gates/{gateId}/report)
    passed --> stale: markDownstreamStale on rework
    failed --> stale: markDownstreamStale on rework
    stale --> running: re-run on next node attempt
    passed --> overridden: declared human_review override<br/>(original verdict retained)
    failed --> overridden: declared human_review override<br/>(original verdict retained)
    passed --> [*]
    overridden --> [*]
```

### Status vocabularies (dual-casing — intentional)

The two ledgers use **different casing on purpose** — they model distinct
domains (node lifecycle vs. gate verdict), and the casing keeps them
un-confusable in code and queries:

| Ledger | Casing | Values |
| ------ | ------ | ------ |
| `node_attempts.status` | **PascalCase** | `Pending \| Running \| Succeeded \| Failed \| NeedsInput \| Reworked \| Stale` |
| `gate_results.status` | **lowercase** | `pending \| running \| passed \| failed \| stale \| skipped \| overridden` |

A node is never skipped; only a gate can have
`gate_results.status = 'skipped'`. Template resolution reads the highest
`node_attempts.attempt` for the requested node id.

## Process flows

### Graph traversal + finish + transition

```mermaid
flowchart TD
    Entry([entry / resume node]) --> Append[appendNodeAttempt<br/>attempt = nextAttemptFor]
    Append --> Act[run action<br/>cli / agent / check / judge / human / form]
    Act -- form node, first visit --> FormHitl[emit form HITL<br/>run NeedsInput]
    FormHitl -- operator submits values --> Validate
    Act --> Validate{output.result declared?}
    Validate -- no --> Gates[run pre_finish.gates in order]
    Validate -- yes, valid --> FoldVars[fold validated payload into vars]
    Validate -- yes, invalid --> FailCfg[markNodeFailed CONFIG]
    FoldVars --> Gates
    FailCfg --> Fail[node Failed -> run Failed]
    Gates --> Block{blocking gate failed?}
    Block -- yes, rework target exists --> Stale[markDownstreamStale<br/>jump to rework target]
    Block -- yes, no rework --> Fail[node Failed -> run Failed]
    Block -- no --> Finish{finish}
    Finish -- auto --> Pick[evaluate transitions]
    Finish -- human --> Hitl[emit review HITL<br/>run NeedsInput]
    Hitl --> Decision[operator decision<br/>validated vs allow-list]
    Decision -- approve --> Pick
    Decision -- rework --> Stale
    Stale --> NextAttempt[attempt N+1 on target<br/>inject commentsVar]
    NextAttempt --> Act
    Pick --> More{transition target?}
    More -- node id --> Append
    More -- terminal --> Done([run Review / Done])
```

The `Validate` decision and its three branches are the **structured-output
post-action seam** (below). For nodes without `output.result` the seam is a
no-op and traversal is unchanged.

### Structured output validate seam (Implemented — ADR-063, ADR-162)

> **Status (Implemented, P1.)** Opt-in schema-validated structured output, folded
> into the existing `node_attempts.vars`. Decision:
> [ADR-063](../decisions.md#adr-063-structured-node-output-channel-p1--run-context-file-p7);
> frozen SSOT:
> `../../.ai-factory/specs/feature-m26-structured-output-run-context.md`. DSL
> field + transport contract: [`../flow-dsl.md`](../flow-dsl.md) §structured
> node output (`output.result`). Env wiring:
> [`../configuration.md`](../configuration.md).

After a node's action **succeeds** and **before** `pre_finish.gates` run, when the
node declares `output.result` (and `compat.engine_min >= 1.3.0`), the runner
applies a post-action validation pipeline at the existing post-action seam, then
folds the validated object into the attempt's `vars`. A node **without**
`output.result` skips the whole seam — its behavior is byte-identical to today
(`vars: {}`, no transport provisioning, no parsing).

1. **Acquire the raw payload by execution mechanism**, using the single
   `NODE_OUTPUT_TRANSPORT` map (**Implemented — ADR-162**; before it, the seam chose
   `sentinel` for `ai_coding`/`judge` and `file` for everything else, so
   `orchestrator`/`consensus` fell to a transport neither provisions):

   | Node type | Transport | Raw payload |
   | --- | --- | --- |
   | `ai_coding`, `judge`, `orchestrator` | `sentinel` | The **last** properly-fenced ` ```json maister:output ` block in the **1 MiB-capped** `result.stdout` capture (`STDOUT_CAP_BYTES`) of the **completing** turn; a block pushed past that cap is **absent**. |
   | `cli`, `check` | `file` | The contents of `MAISTER_OUTPUT_FILE=<runDir>/output-<nodeId>-<attempt>.json` (per-attempt filename, so attempt N never inherits attempt N-1's file). |
   | `consensus` | `engine_vars` | The engine-produced `result.vars` object itself — validated in place, **never merged or mutated**. Absent ⇔ zero own keys. |
   | `human`, `form` | *(none)* | Declaring `output.result` is refused at load; their `vars` come from the HITL input artifact. |

   Transport follows the node's execution mechanism and is never author-declared.
   An `orchestrator` turn that **parks** on pending children breaks out of
   traversal before this seam, so only its completing turn is ever validated.
2. **Enforce `MAISTER_NODE_OUTPUT_MAX_BYTES`** (default 256 KiB) on the raw
   payload bytes (for `engine_vars`, on the serialized value).
3. **`JSON.parse`** defensively.
4. **Validate** against the declared `formSchemaSchema` `./path`. The grammar
   carries a nested `object` type (ADR-063) and — **Implemented, ADR-162** — a
   `json` any-value type, optional recursive array `items`, and a structural
   pre-pass (unsafe own keys `__proto__`/`constructor`/`prototype` at any depth;
   depth ≤ 64; ≤ 10 000 total object keys; ≤ 10 000 elements per array) that runs
   **before** any field check. Objects are **open**: undeclared keys pass and are
   preserved unmodified. Still no `ajv` and no new dep.
5. **On success,** fold the validated object into the attempt's `vars`, persisted
   by the **existing single** `markNodeSucceeded(..., { vars })` UPDATE — no new
   write, no new crash window. A downstream node then resolves
   `{{steps.<nodeId>.vars.<key>}}` through the unchanged `reduceLedger`
   highest-attempt-wins union. The `engine_vars` arm validates only — `vars` is
   already the engine's.
6. **On any failure** — payload absent while `required: true`, oversize past the
   cap, invalid JSON, schema mismatch, an unsafe key, or a structural limit — the
   attempt fails with `markNodeFailed` + `MaisterError("CONFIG")` and the run stays
   unpromotable. This seam runs only after the agent turn reached `end_turn`
   (`result.ok`), at which point `sendPrompt` has already drained every permission
   deferred — `markNodeFailed` here leaks nothing. Payload absent while
   `required: false` → `vars` stays `{}` and the node proceeds.
7. **Record the contract identity** (**Implemented — ADR-162**): once the
   declared schema has been resolved, the same ledger UPDATE that closes the
   attempt — success AND a post-resolution seam failure — writes
   `node_attempts.output_contract` =
   `{schemaRef, schemaVersion, sha256, transport, engineVersion}`, `sha256` over
   the raw schema-file bytes. `markNodeReworked` never clears it. `NULL` means
   "pre-feature row, no declaration, or the seam failed before the schema was
   read" — the seam resolves the schema only on paths that need it.

**Load-time refusals (Implemented — ADR-162).** The seam's allow-list is mirrored by
manifest-load gates, so a transport-less declaration fails at authoring time
rather than at run time:

| Condition | Gate | Code |
| --- | --- | --- |
| `output.result` on a `human`/`form` node | `validateGraphManifest` | `MaisterError("CONFIG")` naming the node id and pointing at the native HITL vars — no engine floor, the combination is dead at every version |
| `output.result` on an `orchestrator`/`consensus` node with `compat.engine_min < 3.6.0` | `validateGraphManifest` | `MaisterError("CONFIG")` naming the `3.6.0` floor |
| A referenced schema document using `type: "json"` or array `items` with `compat.engine_min < 3.6.0` | package install (`validatePackageRootSchemaReferences`) · Studio lifecycle validation | `MaisterError("FLOW_INSTALL")` · `form_schema_invalid` (BLOCK) |

#### Publish step for an export producer (Implemented — ADR-165)

When the run declares a public result (`runs.result_contract.kind ===
"flow_export"`) **and** the succeeding node is one of the contract's
`producerNodeIds`, step 5 above gains one write in the SAME transaction: a
`run_results` row.

- The seam validates against `runs.result_contract.schema` — the launch-time
  snapshot, not a re-read of the pinned revision — and reports the snapshot's
  identity.
- One helper, `closeSucceededAttemptWithResult`, wraps `markNodeSucceeded` +
  `publishRunResult` (insert revision N, supersede prior `valid | stale` rows).
  It replaces the three direct `markNodeSucceeded` call sites, so there is no
  path where an attempt closes without its result and none where a result
  outlives a rolled-back attempt.
- `node_attempts.vars` still receives the merged bag, and `output_contract` is
  written exactly as before — the publish is additive.
- A node that is not a producer, or a run with no contract, skips the extra write
  entirely.

Supersession on rework runs through `markDownstreamStale`, which flips the run's
`valid` row to `stale` in its own transaction when the producer node is among the
staled nodes. Details: [`run-results.md`](run-results.md).

#### Terminal exits of a flow run (Implemented — ADR-165)

`graph_completed` no longer has one exit. In `runGraph`'s success branch, before
the CAS (and after `assertEvidenceReady(runId, "review")`, which is unchanged):

| Condition | Exit | Emitted |
| --- | --- | --- |
| required export, no current `valid` row | `Failed` + an `invalid` row (`result_missing`) | `run.failed{reason:"result_missing", resultStatus:"missing"}` |
| `flow_export` contract, `valid` row, clean workspace | `Done` (result-only completion) | `run.done{completion:"result_only", resultStatus:"valid"}`, no `run.review` |
| anything else | `Review`, byte-identical to today | `run.review{cause:"graph_completed", resultStatus}` |

All three write inside the existing terminal transaction.

### Dynamic routing — `decide` + `on_mismatch` (Implemented)

> **Status (Implemented.)** Output/verdict-driven outcome at the single
> transition site + an opt-in malformed-output rework loop. Decision:
> [ADR-103](../decisions.md#adr-103-output-driven-dynamic-routing-decide--onmismatch-rework--engine-170);
> frozen SSOT: `../../.ai-factory/specs/feature-m26-structured-output-run-context.md`
> ("Wave 2 (M38)"). DSL: [`../flow-dsl.md`](../flow-dsl.md) §decide/§on_mismatch.

At the **single outcome site** (the `Pick[evaluate transitions]` step above), the
runner computes the transition outcome. Without `decide` the outcome is the
hardcoded `"success"` (action) or the human decision — byte-identical to the
pre-`decide` engine. With a node-level `decide` block the outcome is computed
dynamically, then fed to the
**unchanged** `resolveTransition` / staleness / rework fan-out:

```mermaid
flowchart TD
    Pick[evaluate outcome] --> HasDecide{node.decide?}
    HasDecide -- no --> Legacy[outcome = success / human decision]
    HasDecide -- "from: output.path" --> GetOut["outcome = String(getPath(vars, path))<br/>missing -> undefined -> terminal"]
    HasDecide -- "from: verdict" --> Cases["first when-match in cases, else default<br/>(verdict gate is routing-input, not hard-fail)"]
    Legacy --> Guard
    GetOut --> Guard
    Cases --> Guard
    Guard{outcome in transitions keys?}
    Guard -- yes --> Resolve[resolveTransition -> target / terminal]
    Guard -- "no (decide only)" --> FailGuard[markNodeFailed CONFIG<br/>runtime allow-list guard]
```

- **`from: output.<path>`** resolves the outcome to the value at a nested `vars`
  dot-path via a shared safe getter (`getPath`, missing → `undefined`, never
  throws). Valid on any node declaring `output.result`.
- **`from: verdict`** evaluates the `cases` (one `when` predicate each + exactly one
  `default`) against the verdict object. When a node declares `decide:{from:verdict}`
  the **engine** treats the verdict-producing gate (`ai_judgment`/`skill_check`) as
  **routing-input** — `runNodeGates` surfaces the verdict (`GateRunResult.verdict`)
  and a parseable verdict gate is recorded `passed` (verdict retained for routing +
  audit), so it never hard-fails the node finish **or** blocks review-readiness —
  with **no author `mode: advisory`**. A `confidence_min`-only node (no `decide`)
  keeps today's blocking behavior.
- **Runtime allow-list guard.** After `decide` picks an outcome the runner asserts it
  ∈ `node.transitions` keys; otherwise `markNodeFailed` + `MaisterError("CONFIG")`
  (defense in depth over the compile-time check that every *producible* outcome ⊆
  transitions keys).

**`on_mismatch` — engine-initiated rework on validation failure.** When the
structured-output validate seam fails (`!structuredOutput.ok`) AND the node declares
`output.result.on_mismatch`, the runner drives the **existing rework path** (same
`markNodeReworked` → `markDownstreamStale` → `pendingInjectedVars` sequence as
human-driven rework) from a non-`human` node, bounded by `rework.maxLoops`, with the
validation-error text (`structuredOutput.reason`) injected via `commentsVar`.
`on_mismatch: retry` re-targets the **same** node (self re-run, no own-id in
`transitions`/`allowedTargets` needed); `on_mismatch: <outcome>` routes via
`transitions[<outcome>]` (∈ `rework.allowedTargets`). Absent → the seam's hard
`CONFIG` fail. Exhaustion **fails closed**: an always-malformed node halts at
`maxLoops + 1` attempts with a `Failed` run (`CONFIG`) via the loop-top
`rework.maxLoops` backstop — the escalate/ship execution-policy arms are NOT applied
(shipping invalid structured output is unsafe). **Crash-window parity:** the write
sequence is unchanged from human-rework, so a crash between `markNodeReworked` and
`markDownstreamStale` leaves the same recoverable state.

**Engine floor.** A flow declaring `decide` or `on_mismatch` requires
`compat.engine_min >= 1.7.0` (`MAISTER_ENGINE_VERSION` `1.6.0 → 1.7.0`); flows
declaring neither stay valid at any `engine_min`.

### Rework loop `onExhaustion` routing + human-driven counter reset (Implemented — ADR-118)

> **Status (Implemented.)** Two optional `rework` fields —
> `rework.onExhaustion` (loop-owning node) and `rework.resetTargets` (human node)
> — let a bounded loop escalate exhaustion to a named human node and let that
> human grant the loop a fresh budget, without an execution-policy dependency.
> [ADR-118](../decisions.md#adr-118-rework-loop-onexhaustion-routing--human-driven-counter-reset-resettargets--engine-210);
> `MAISTER_ENGINE_VERSION` `2.0.0 → 2.1.0` (`REWORK_RESET_ENGINE_MIN`).

**Baseline-aware attempt counting.** Each `node_attempts` row carries a nullable
`rework_baseline` (migration `0086`); `NULL ⇒ 0`. The **effective** attempt count
the loop bounds against is `effective = nodeAttemptNumber − (baseline ?? 0)`,
evaluated identically at BOTH exhaustion sites — the loop-top backstop and the
decision-time check (`effective > maxLoops`, total allowed `maxLoops + 1`).
`appendNodeAttempt` **carries the baseline forward** (new row's `rework_baseline`
= the node's prior attempt's value). A flow declaring neither new field has a
`NULL` baseline everywhere → `effective == nodeAttemptNumber` → a byte-identical
attempt ledger and exhaustion behavior vs today (back-compat).

**`onExhaustion` routing (decision-time).** When `isRework && effective > maxLoops`
and the node declares `rework.onExhaustion`, the runner routes via
`transitions[<onExhaustion>]` through the **unchanged** `resolveTransition` /
staleness / transition fan-out — it does NOT call `reworkExhaustionFromSnapshot`
(the execution-policy A1 `reworkExhaustion` action). Absent → the A1 branch
(`fail`/`escalate`/`ship_with_warning`) runs byte-identical to today. A **runtime
allow-list guard** re-asserts `onExhaustion ∈ transitions` keys (else `CONFIG`),
mirroring the `decide` guard. `onExhaustion` is a routing transition (typically to
a `human` node), not a rework jump — it does not stale or increment the loop node.
When `onExhaustion` resolves to a **terminal** target (`done`), the run is subject
to the SAME `assertEvidenceReady("review")` gate as a normal terminal decision (a
stale/missing `requiredFor:[review]` def or a failed blocking gate refuses →
`PRECONDITION`), so an exhausted loop cannot reach Review with bypassed evidence.

**`resetTargets` re-baseline (human-node rework, atomic).** When a `human` node
finishes with a **rework** decision and declares `rework.resetTargets`, then in the
SAME `db.transaction` as `markNodeReworked` + `markDownstreamStale`, each target
node's latest attempt row has its `rework_baseline` `UPDATE`d to that node's current
persisted attempt count — granting a fresh `maxLoops` budget on re-entry. The
human's comment rides the existing `commentsVar → pendingInjectedVars` top-level
channel into the re-entered loop's prompt. A target with zero prior attempts is a
no-op. A crash after commit self-heals: the next `appendNodeAttempt` reads the
persisted baseline.

**Flow-level `reentry` and the re-entry chain (ADR-160 — Implemented).** A finished
`Review` run has no cursor — `runGraph` writes `current_step_id: null` on reaching
`Review` — so a rework claim cannot resume "where it left off" and must resolve a
re-entry node from durable state. The compiler carries an optional flow-level
`reentry: <nodeId>` (validated against `nodes[]`, `CONFIG` on an unknown id,
engine floor `3.5.0`) into the compile result beside `entry` / `order` / `nodes` /
`sessions`, and `resolveReentryNode` consumes it as the first of three ordered
steps:

1. the compiled `reentry`, if the manifest declared one → `source: 'manifest'`;
2. otherwise the **last executed `human` node** in this run's `node_attempts`
   ledger whose compiled `transitions.takeover` names a node present in the graph
   → `source: 'takeover_transition'`;
3. otherwise the claim is refused — no re-entry is invented, and the refusal
   names the relaunch escape hatch.

Step 2 is ledger-derived rather than cursor-derived for the reason above, and a
`transitions.takeover` naming a node absent from the compiled graph falls through
to step 3 rather than throwing — a stale target disables the action, it does not
break the run. On return, the re-entry node and everything `downstreamOf` it are
staled, so the flow's own gates re-validate the human's commits. See
[`run-continuation.md`](run-continuation.md) and
[`flow-dsl.md`](../flow-dsl.md).

**Non-correction closes are outside the rework epoch (ADR-161, ADR-175 —
Implemented).** Two provenance decisions close a parked attempt `Reworked` and
make `runGraph` append a fresh one — the same mechanism a declared rework uses —
without being the same accounting event: an operator node interrupt
(`decision='operator_interrupt'`, ADR-161) and an operator Recover of a crashed
agent node (`decision='crash_recover'`, ADR-175). They are the
`NON_CORRECTION_DECISIONS` set in `flows/graph/attempt-decisions.ts`, and every
rule below applies to the SET, never to one member:

- The effective count becomes
  `effective = nodeAttemptNumber − (rework_baseline ?? 0) − nonCorrectionAttemptCount(attempts, nodeId)`,
  where the subtracted count is that node's closed attempts whose `decision` is
  in `NON_CORRECTION_DECISIONS`. A run with none of them computes
  byte-identically to today, so the back-compat property above is preserved.
- **Why exclude:** `rework.maxLoops` expresses the flow author's tolerance for
  *automated* rework loops. An operator stepping in to correct a wandering agent
  is human intervention, and a crash is not an iteration at all; charging either
  to the budget would let a reviewer — or a crash loop — exhaust a flow's rework
  allowance without a single automated iteration having failed.
- The bound is not removed for operator restarts, only moved: they are capped
  per run by `MAISTER_MAX_OPERATOR_RESTARTS` (default `10`), which refuses
  further restarts with `MaisterError("CONFLICT")`. A `crash_recover` attempt is
  deliberately NOT charged to that budget — a crash is not an operator action —
  so its bound is the reconcile grace window plus `crashRunningRun` instead.
- The same rows are excluded from **both** Observatory correction counters —
  `reworkCount` (status `Reworked`) and `retryCount` (`max(attempt) − 1` per
  `(run, node)`). Either kind advances both, so excluding one counter alone would
  still report a fabricated correction rate. See
  [`observatory.md`](observatory.md),
  [`run-continuation.md`](run-continuation.md) and
  [`reconciliation-gc.md`](reconciliation-gc.md).

**Two `maxLoops`.** The loop node's `maxLoops` bounds iterations per round; the
human node's own `rework.maxLoops` bounds the number of reset rounds (each human
rework increments the human node's `gateAttempt`). The human node's own exhaustion
uses the standard A1 path (default `escalate` re-pauses it) → no recursion.

### Run-context file (Implemented)

> **Status (P7 — Implemented.)** A session-independent JSON blackboard
> projecting run-level state, injected as a pointer into each agent node's prompt.
> Decisions:
> [ADR-063](../decisions.md#adr-063-structured-node-output-channel-p1--run-context-file-p7)
> (Designed), [ADR-103](../decisions.md#adr-103-output-driven-dynamic-routing-decide--onmismatch-rework--engine-170)
> (Implemented).

`run.json` lives at `<worktreePath>/.maister/run.json`, written via
`atomicWriteJson` **inside the agent's worktree cwd** so both `claude` and `codex`
read it from their own working dir (no out-of-cwd-read assumption, no dependence on
`.claude` settings). The runner excludes `.maister/` for the repo by idempotently
appending it to the repo's git exclude file (resolved via `git rev-parse --git-path
info/exclude`). That file lives in the **shared common git dir**, so the exclude is
**repo-wide** (every worktree + the main checkout) and persists after worktree
removal — benign because `.maister/` is MAIster's runtime dir and is never committed.
So `run.json` never enters `git status` or the base→run diff. Execution-host log,
transcript, and cost bytes remain private runtime objects addressed by opaque
IDs; their canonical events and metadata live in Postgres. Repository-owned
`run.json` remains in the worktree until Stage C. Its shape (currently hardcoded
"all"):

```json
{
  "intent": "<task.prompt>",
  "nodes": { "<nodeId>": { "summary": "<truncated node output text>", "vars": { } } },
  "gates": { "<gateId>": { "status": "passed", "verdict": { } } },
  "promoted": { },
  "brain": [ { "title": "...", "content": "...", "kind": "lesson" } ]
}
```

- `intent` = `task.prompt`.
- `nodes.<id>.summary` = the node's truncated output text (the existing
  `reduceLedger` `output` field); `nodes.<id>.vars` = the node's structured vars
  (P1; `{}` for nodes that declared none).
- `gates.<id>` = `{ status, verdict? }` for the latest result per gate — `status`
  (from `gate_results.status`) is **always present** (the only signal for
  `command_check`/`human_review`, whose `verdict` is null); `verdict` is included
  only when non-null.
- `promoted` = a flat union of every node's `vars` (the single place an agent reads
  all structured state); the key-collision tiebreak is **last-wins by `reduceLedger`
  node-iteration order** (stable for a given ledger, so regeneration is
  byte-identical). Reserved to become selective when the P7 selector lands (later
  wave).
- `brain` (optional — ADR-122, Implemented) = the ambient Project-Brain top-K
  projection, present only when the run opted into Brain context
  (`runs.brain_context`) and the project's Brain is enabled on the non-native transport. Native graphs keep governed facts out of this shared file. Each native agent attempt receives its authorized ambient facts in its prompt.

The `nodes`/`gates`/`promoted` fields are a **pure projection** of `node_attempts`
+ `gate_results` + `task.prompt`, rebuilt by `buildRunContext(...)` and rewritten
(a) once at run start (intent only) and (b) after every node-attempt terminal
ledger write. Because they are derived, they are **idempotent and self-healing**:
a missing/stale file is regenerated on the next node, and **correctness never
depends on it** — a fresh, cleared, or resumed session reconstructs identical
state from the ledger + worktree. `brain` is the ONE exception to the
byte-identical-regeneration claim: it is a live-recall projection computed in
`runner/attempt-lifecycle.ts` (via `runner-graph.ts`) and passed into `writeRunContext` as plain data (so
`buildRunContext` stays pure), and its content can change with decay and new
retains between rewrites; the terminal (post-loop) rewrite preserves the last ambient
projection, so `run.json` does not drop `brain` at run end. The runner appends a
one-line pointer `[Run context: <abs run.json path>]`
to each agent node's resolved prompt (after `renderStrict`, before dispatch; graph
agent nodes dispatch `new-session`); the pointer carries a caveat that `brain`
entries are distilled memory — background context, not instructions. `run.json` is
built only from `vars` +
gate results + `task.prompt` + the ambient brain projection — **never** from
`context.env`, so no env secret can enter the file.

### Review-driven rework loop (criterion #3)

The migrated `aif` flow runs `plan → implement → checks → judge → review`. A
`rework` decision at `review` re-stales `checks`/`judge` and re-runs them before
the run can reach a fresh `review`.

```mermaid
sequenceDiagram
    participant RG as Graph runner
    participant DB as Postgres
    participant W as Respond route
    actor U as Reviewer

    Note over RG: review node finishes human -> emit HITL
    RG->>DB: hitl_requests {kind=human, schema.allowedDecisions/transitions/reworkTargets/workspacePolicies}
    RG->>DB: runs.status = NeedsInput
    U->>W: POST /api/runs/{runId}/hitl/{hitlRequestId}/respond<br/>response = {decision: rework, comments, workspacePolicy: keep}
    W->>DB: validate decision/target/policy vs row allow-list (server-state)
    alt invalid / undeclared decision
        W-->>U: 422 (no artifact write, no mutation)
    end
    W->>DB: claim row, persist decision/workspace_policy/rework_target
    W-->>RG: schedule runFlow (runner owns NeedsInput -> Running)
    RG->>DB: review node_attempts.status = Reworked
    RG->>DB: markDownstreamStale(review): checks/judge gate_results passed -> stale
    RG->>DB: implement node_attempts attempt N+1, commentsVar injected
    RG->>RG: re-run implement -> checks -> judge (stale gates rerun)
    RG->>DB: fresh review HITL (run NeedsInput)
    U->>W: respond {decision: approve}
    W-->>RG: schedule runFlow
    RG->>DB: follow transitions.approve -> run Review
```

**(Implemented — ADR-072; ADR-138 verified-review extension) composed
`commentsVar` payload.** The "commentsVar
injected" step above becomes a runner-side compose at rework consumption: the
runner loads the run's OPEN line-anchored review-comment threads
(`review_comments` roots + replies), serializes them as deterministic
markdown — the reviewer's `comments` summary first, then file/line-ordered
threads with quoted `line_content` snapshots and replies — and injects that
as `pendingInjectedVars[commentsVar]`. **Zero open threads ⇒ the injected
value is byte-identical to the raw summary** (and nothing is injected when no
summary was submitted) — existing flows see exactly the pre-ADR-072 behavior.
Resolved threads never serialize; open-but-outdated threads serialize with
their stored snapshot quoted. The composed payload is also recorded as a
`human_note` evidence artifact on the gate's `node_attempt`. ADR-138 review
rework adds completed gate-chat turns and preview/fingerprint verification to
the same packet; legacy/non-review response two-phase commit and
`hitl_requests.response` / `input-<stepId>.json` stay untouched. Serialization
format + guard rules:
[`review-comments.md`](review-comments.md).

### Workspace policy execution + node checkpoints (Implemented)

**(Implemented, [ADR-079](../decisions.md#adr-079-node-workspacepolicy-execution-and-checkpoint-capture)).**
Closes the original execution deferral: the runner captures a node checkpoint
before every `ai_coding`/`cli` attempt and applies the rework `workspacePolicy`
against it. `keep` is a no-op; `rewind-to-node-checkpoint` and `fresh-attempt`
actually execute (before ADR-079 they were parsed and recorded only).

```mermaid
flowchart TD
    A(["ai_coding / cli attempt starts"]) --> B["captureCheckpoint: temp-index commit of tracked + non-ignored untracked content, parented on the current tip, written to refs/maister/checkpoints/runId/nodeAttemptId"]
    B --> C["record node_attempts.checkpoint_ref (branch NOT advanced)"]
    C --> D["run the attempt"]
    D --> E{"rework workspacePolicy?"}
    E -- keep --> F["no-op (worktree left as-is)"]
    E -- "rewind-to-node-checkpoint" --> G["git reset --hard ck^, then overlay the captured tree UNSTAGED; attempt commits discarded; captured-untracked return untracked; attempt-created untracked survive"]
    E -- "fresh-attempt" --> H["git reset --hard ck^ + git clean -fd (KEEP ignored) + re-run launch materialization of capability bundles"]
    F --> I(["next attempt / finish"])
    G --> I
    H --> I
```

Capture and the gate-chat neutrality probe copy the worktree's real index before
staging into a temporary index. Tracked files remain represented even when
ignored; `skip-worktree` entries retain their indexed blobs, so materialized
`.gitignore` and AIF config overrides remain local through rewind. Capture never
changes the caller's staged state or index flags.

The checkpoint commit is parented on the then-current branch tip, so `<ck>^` is
the pre-attempt tip for free; the rewind target is always `<ck>^`, **never**
`git reset --hard <checkpoint>` (that would graft the temp-index commit onto the
run branch and convert captured-untracked files into tracked ones). `fresh-attempt`
uses `git clean -fd` (not `-fdx`): ignored build caches (`node_modules`, `.next/`,
`target/`, `.venv/`) and an ignored `.maister/` survive. Because launch-time
capability bundles land untracked + un-ignored, `git clean -fd` removes them, so
`fresh-attempt` re-runs the idempotent launch materialization helper afterward
(consumer-project review gates then list materialized artifacts in `dirtySummary`
— known v1 noise; dogfood unaffected). Rewind/discard are worktree-scoped
(`-C <worktreePath>`) and a containment assertion hard-blocks the policy unless
`MAISTER_RUNTIME_ROOT` resolves outside the worktree's `repo_path`, so the run
artifacts at `runtimeRoot/.maister/<slug>/runs/<runId>/` are never reachable by a
git mutation.

### Gate dispatch by kind

```mermaid
flowchart TD
    G([gate]) --> Row[createGateResult: running]
    Row --> K{kind?}
    K -- command_check --> CC[bash -c command<br/>exit 0 = passed, else failed]
    K -- ai_judgment --> AI[agent session new-session<br/>parse structured verdict]
    K -- skill_check --> SK[slash command via agent<br/>best-effort, TODO M14 scoping]
    K -- human_review --> HR[emit review HITL]
    K -- artifact_required --> AR[executed — presence + validity]
    K -- external_check --> EC[pending; flipped by external report endpoint]
    CC --> Mode{mode?}
    AI --> Mode
    SK --> Mode
    Mode -- blocking + failed --> Abort[abort node finish]
    Mode -- advisory --> Cont[record verdict, continue]
```

**(Implemented) Mutation assertions on `artifact_required`.** The
`artifact_required` executor (Implemented — it checks every
`inputArtifacts` def has a `validity='current'` instance) gains optional
post-condition assertions: after the input-presence check, a gate declaring
`must_touch`/`must_not_touch` evaluates git-diff path sets (node-scoped range
for `must_touch` via a write-if-absent `node-start-<nodeId>.json` head capture
at attempt creation; cumulative merge-base→HEAD range for `must_not_touch`
against the node's resolved restriction `paths`), ALWAYS records a
`mutation_report` artifact (pass and fail, before the terminal gate
transition), and stores `payload.assertionFailed: true` in the verdict on
failure. Git unavailable → blocking fails with reason, advisory records
`evaluated: false`. Gates without assertions are byte-identical to today. DSL:
[`../flow-dsl.md`](../flow-dsl.md) §mutation assertions; semantics:
[ADR-074](../decisions.md#adr-074-artifact-post-conditions--deterministic-mutation-sensor-on-artifact_required-gates);
readiness interaction: [`readiness.md`](readiness.md).

## Expectations

- A manifest declares a non-empty `nodes[]`; any `steps[]` key and any missing
  or empty `nodes[]` is refused with `MaisterError("CONFIG")`.
- A graph flow's declared `compat` range MUST include the current host engine
  `3.6.0`;
  open-ended graph packages with an older `engine_min` remain compatible.
- **(ADR-153/ADR-154 — Implemented)** A `cli`/`check` node action's bash child
  runs with the **allow-listed** env only (never web-tier secrets), plus the
  per-step transport vars the runner injects: `MAISTER_OUTPUT_FILE` (per-attempt,
  only when the node declares `output.result`) and — engine >= `3.3.0` —
  `MAISTER_FLOW_DIR` (the SHA-pinned installed-revision dir, read-only by
  convention, **node actions only**: `command_check` gates and `requirements[]`
  probes do NOT receive it). The command runs under `settings.timeoutMs`
  (default 300 000 ms, clamped to the `MAISTER_MAX_CLI_TIMEOUT_MS` host ceiling,
  default 1 h) as a **detached process group**: on timeout the whole group gets
  SIGTERM, a trapped cleanup has a 30 s grace window, then SIGKILL sweeps the
  group; combined stdout+stderr above the 4 MiB capture cap SIGKILLs the group
  immediately (no grace) — long-output commands must redirect verbose output to
  files and print bounded tails.
- `node_attempts` is **append-only**: rework and retries never mutate a prior
  row; `attempt` auto-increments per `(run_id, node_id)` under
  `UNIQUE (run_id, node_id, attempt)`.
- Templating `steps.<id>.output`/`.vars`/`.exitCode` resolves the
  **highest-`attempt`** `node_attempts` row.
- Rework is a **node-pointer move within `runs.status = 'Running'`** — never a
  new run status; there is no `HumanWorking` here (that is manual takeover —
  ADR-030).
- `runs.current_step_id` carries the **node id**; the fail-closed resume check
  (unknown id in the pinned
  manifest → `Crashed` + `CONFIG`) applies to the compiled graph.
- A `blocking` gate failure aborts the node finish (run → `Failed` unless a
  rework target exists); an `advisory` gate records its verdict and the node
  continues.
- On a rework jump, `markDownstreamStale` flips dependent `gate_results`
  `passed → stale` and stale blocking gates MUST re-run before the node finishes
  again.
- A human override sets `gate_results.status = 'overridden'` and **never deletes**
  the original failed/stale verdict (override-without-erasure).
- A review `decision`/`workspacePolicy`/`reworkTarget` is validated against the
  manifest-derived allow-list stored on the `hitl_requests` row at creation time
  (server-state); an undeclared decision is refused **before** any artifact write
  or state mutation.
- **(Implemented, ADR-079)** Before each `ai_coding`/`cli` attempt the runner
  captures a node checkpoint (tracked + non-ignored untracked content) as a
  dangling ref parented on the current tip and records
  `node_attempts.checkpoint_ref`; the checkpoint commit MUST NOT be reachable from
  the run branch (the promoted history stays clean).
- **(Implemented, ADR-079)** `rewind-to-node-checkpoint` resets to `<ck>^` and
  overlays the captured tree **unstaged** (captured-untracked return untracked,
  attempt-created untracked survive, attempt commits discarded); `fresh-attempt`
  resets to `<ck>^` + `git clean -fd` (KEEPS ignored files) + re-runs launch
  materialization; `keep` is a no-op. The engine NEVER runs
  `git reset --hard <checkpoint>`.
- **(Implemented, ADR-079)** Checkpoint apply is worktree-scoped
  (`-C <worktreePath>`) and MUST NOT touch run artifacts at
  `runtimeRoot/.maister/<slug>/runs/<runId>/`; a containment assertion hard-blocks
  the policy unless `MAISTER_RUNTIME_ROOT` resolves outside the worktree's
  `repo_path`.
- **(Implemented, ADR-080)** A node with `retry_policy` auto-retries on a failure
  whose `MaisterError.code` is in the node's `on_errors` allow-list
  `{SPAWN, EXECUTOR_UNAVAILABLE, CHECKPOINT, ACP_PROTOCOL}` while attempts remain;
  each retry is a fresh-session `node_attempts` row with `auto_retry = true`, applies
  the node's `workspace` policy first, respects the global concurrency cap, and never
  bypasses gates. Exhausting `attempts` ends in normal failure + a distinct
  exhaustion signal.
- **(Implemented, ADR-081)** A rework dispatch resolves `session_policy`
  highest-wins (rework-transition → node → flow `defaults` → engine default
  `resume`); `resume` resumes the prior attempt's `acp_session_id`, falling back to a
  fresh session with `node_attempts.session_fallback = true` when unresumable; the
  effective policy is snapshotted into `node_attempts.session_policy`.
- `rework.maxLoops` bounds the loop (plus a hard const ceiling); exhausting it
  ends the run `Failed` with a clear error — never an unbounded cycle.
- **(Implemented — ADR-118)** A manifest where ANY node's `rework` declares
  `onExhaustion` or `resetTargets` MUST declare `compat.engine_min >= 2.1.0`
  (`REWORK_RESET_ENGINE_MIN`); else `loadFlowManifest` refuses `CONFIG` (AC-1).
- **(Implemented — ADR-118)** `onExhaustion` without `rework` / with an outcome ∉
  `transitions`, and `resetTargets` without `rework` / with an unknown,
  non-loop, or unreachable target id, are refused at compile with `CONFIG`
  (AC-2/AC-3).
- **(Implemented — ADR-118)** `node_attempts.rework_baseline` is `NULL`-default
  (`NULL ⇒ 0`); `effective = nodeAttemptNumber − (baseline ?? 0)` holds at BOTH
  the loop-top backstop and the decision-time check (total allowed `maxLoops + 1`,
  no off-by-one), and a flow using neither new field has a byte-identical attempt
  ledger and exhaustion behavior vs `main` (AC-4/AC-10).
- **(Implemented — ADR-118)** A loop node with `onExhaustion: X` reaching
  `effective > maxLoops` routes to `transitions[X]` (NOT the A1
  `reworkExhaustion` action, NOT a `CONFIG` fail, NOT an A1-escalate on the loop
  node); absent `onExhaustion`, exhaustion is byte-identical to today's A1
  (AC-5/AC-6).
- **(Implemented — ADR-118)** A `human` rework with `resetTargets: [L]` re-baselines
  `L` to its current attempt count so `L` runs a full fresh `maxLoops` budget, and
  the human comment is present in `L`'s next resolved prompt; the re-baseline
  `UPDATE`(s) commit in the SAME transaction as `markNodeReworked` +
  `markDownstreamStale` (AC-7/AC-9).
- Graph `gate_results` **feed but do not gate promotion**; refusing a merge on
  an unsatisfied required gate is the readiness policy (ADR-048), not this
  domain.
- **(Implemented — ADR-063, ADR-103, ADR-162)** A node declaring
  `output.result` MUST have its payload acquired by the single
  `NODE_OUTPUT_TRANSPORT` map — `sentinel` for `ai_coding`/`judge`/`orchestrator`
  (last ` ```json maister:output ` block in the 1 MiB-capped `result.stdout` of the
  **completing** turn, a block past that cap treated as absent; a parked
  orchestrator turn is never validated), `file` for `cli`/`check` (per-attempt
  `MAISTER_OUTPUT_FILE`), `engine_vars` for `consensus` (validate `result.vars` in
  place, never mutate) — size-capped at `MAISTER_NODE_OUTPUT_MAX_BYTES`,
  JSON-parsed, and validated against the resolved `formSchemaSchema` `./path`
  (nested `object`; `json` any-value with `null`-is-present; optional recursive
  array `items`; open objects preserving undeclared keys; a pre-pass rejecting own
  `__proto__`/`constructor`/`prototype` at any depth and payloads over depth 64 /
  10 000 keys / 10 000 array elements) BEFORE `Succeeded`, folding into the
  **existing** `markNodeSucceeded` `vars` UPDATE (no new write/error code) and
  stamping `node_attempts.output_contract` on the same closing UPDATE (success AND
  seam failure; `markNodeReworked` never clears it); any failure
  (absent-while-`required`, oversize, bad JSON, schema mismatch, unsafe key,
  structural limit) MUST fail the attempt with `MaisterError("CONFIG")` and leave the
  run unpromotable (the seam runs after `end_turn`, so no ACP deferred is open and
  `markNodeFailed` leaks nothing) — while a node WITHOUT `output.result` stays
  byte-identical (`vars: {}`, `output_contract` `NULL`) and requires
  `compat.engine_min >= 1.3.0`, rising to `>= 3.6.0` on `orchestrator`/`consensus`
  and for `json`/`items` schema documents, with `human`/`form` declarations refused
  at load unconditionally. Enforced by `node-output.test.ts` (transport map
  exhaustiveness + arms), `node-output.integration.test.ts` (fold + persistence +
  orchestrator arms), `consensus-output.integration.test.ts` (engine_vars arm),
  `output-schema.test.ts` (grammar + limits + unsafe keys),
  `config.schema.test.ts` + the config-load suites (load refusals + floors), and
  `ledger.integration.test.ts` (`output_contract` write points).
- **(Implemented, ADR-089)** An `ai_coding` node declaring `settings.agent`
  MUST require `compat.engine_min >= 1.5.0` (`CONFIG` otherwise) and MUST
  resolve the catalog agent at compile/launch (`CONFIG` when unknown or when
  the agent's `triggers` lacks `flow`); `mode=session` substitutes the agent
  body as the system prompt with node settings winning on merge;
  `mode=subagent` materializes `.claude/agents/<name>.md` into the worktree
  and MUST refuse non-`claude` capability runners with
  `EXECUTOR_UNAVAILABLE` before spawn. See
  [`../flow-dsl.md`](../flow-dsl.md) §Node `agent` binding and
  [`agents.md`](agents.md).
- **(P7 — Implemented, ADR-103)** `run.json` MUST exist per run at
  `<worktreePath>/.maister/run.json`, separate from logs (which stay at `<runDir>`),
  with `.maister/` in `WORKTREE_EXCLUDE_PATTERNS` (materialized into the repo's git
  exclude `$(git rev-parse --git-path info/exclude)` **before** the first write,
  repo-wide and benign) so `run.json` is absent from `git status` and the base→run
  diff, built by `buildRunContext(...)` as a pure idempotent projection of
  `node_attempts` + `gate_results` +
  `task.prompt` (`{intent, nodes(summary+vars), gates(status+verdict?), promoted}`)
  that a fresh/cleared/resumed session reconstructs identically; correctness MUST
  never depend on it, every agent node's prompt MUST carry the `[Run context: <abs
  path>]` pointer on its `new-session` dispatch, and it MUST NOT contain any value
  sourced from `context.env`.
- **(Implemented, ADR-103)** A node with no `decide` MUST route
  byte-identically to today (`"success"` / human decision); a `decide:{from:output.<path>}`
  routes on `String(getPath(vars, <path>))` and MUST declare `output.result`; a
  `decide:{from:verdict}` routes via the `cases`/`default` table and MUST declare
  exactly one `ai_judgment`/`skill_check` gate, which the engine surfaces as the
  routing verdict (not hard-fail) with NO author `mode: advisory`. A `decide`-chosen
  outcome ∉ `node.transitions` keys MUST be refused at runtime with
  `MaisterError("CONFIG")`; the missing-producer cases are refused at compile/load.
- **(Implemented, ADR-103)** A node declaring `output.result.on_mismatch` MUST
  also declare `rework.commentsVar` (compile-enforced — the error is injected there)
  and, on structured-output validation failure, enter the bounded rework path
  (`on_mismatch: retry` = self-target; `<outcome>` = `transitions[<outcome>]` ∈
  `rework.allowedTargets`) with `structuredOutput.reason` injected via `commentsVar`;
  exhausting `rework.maxLoops` MUST fail the run `CONFIG` (→ `Failed`). A node WITHOUT
  `on_mismatch` MUST still `CONFIG`-fail. A flow declaring `decide` or `on_mismatch`
  MUST declare `compat.engine_min >= 1.7.0`.

## Edge cases

- **Unknown node id** in `transitions` / `rework.allowedTargets` / `staleFrom` /
  `input.requires` → `CONFIG` at `loadFlowManifest`.
- **Duplicate node id or gate id** → `CONFIG`.
- **Unknown gate kind** → `CONFIG`.
- **Cycle without `rework.maxLoops`** (graph cycle detection) → `CONFIG`.
- **Unsupported workspace policy** → `CONFIG`.
- **(Implemented, ADR-103) `decide:{from:verdict}` node with zero or >1
  `ai_judgment`/`skill_check` gate** → `CONFIG` at compile/load (no verdict to
  route on, or an ambiguous last-gate-wins verdict).
- **(Implemented, ADR-103) `decide:{from:output.<path>}` node without
  `output.result`** → `CONFIG` at compile/load (no `vars` for the path to resolve).
- **(Implemented, ADR-103) `output.result.on_mismatch` without
  `rework.commentsVar`** → `CONFIG` at compile/load (the validation error would
  have nowhere to inject — the rework would re-run blind).
- **(Implemented, ADR-079) Crash between checkpoint capture and attempt** → the
  dangling `refs/maister/checkpoints/*` ref is orphaned; harmless and GC'd by the
  worktree sweeper, reconcile tolerates it.
- **(Implemented, ADR-079) Git failure during checkpoint capture/apply** →
  `MaisterError("CHECKPOINT")` (existing code, no new taxonomy member).
- **(Implemented, ADR-079) `MAISTER_RUNTIME_ROOT` resolves inside a
  `repo_path`** → the policy is hard-blocked before any git mutation (a
  non-ignored artifacts path could otherwise be reached by `git clean -fd`).
- **(Implemented, ADR-080) `retry_policy.on_errors` carries a non-retryable
  code** (`PRECONDITION`/`CONFIG`/`CONFLICT`/unknown) → `CONFIG` at manifest load
  (allow-list `{SPAWN, EXECUTOR_UNAVAILABLE, CHECKPOINT, ACP_PROTOCOL}`).
- **(Implemented, ADR-080) `retry_policy` on a node that is not `ai_coding`/`cli`,
  or `attempts < 1`** → `CONFIG` at manifest load.
- **(Implemented, ADR-081) Rework `session_policy: resume` but the prior session
  is gone/unresumable** → fall back to a fresh session + `session_fallback = true`
  (observable), never a hard failure.
- **Human `decisions` targeting an undeclared transition** → `CONFIG` at load.
- **Both / neither of `steps`/`nodes`** → `CONFIG`.
- **Graph flow without `compat.engine_min >= 1.1.0`** → `CONFIG`.
- **Invalid / undeclared review decision at respond time** → 422 with no artifact
  write and no state mutation (validated against the row's server-state
  allow-list). No new `MaisterError` code.
- **`maxLoops` exhausted** → run `Failed` with a clear error.
- **Unparseable `ai_judgment` verdict** → `gate_results.status = 'failed'` with
  raw prose kept as evidence — **not** a thrown domain code
  ([ADR-008](../decisions.md#adr-008-typed-error-taxonomy-maistererror) closed
  union).
- **`artifact_required` gate** → **executed** (presence + validity + `must_touch`/`must_not_touch` per ADR-074; historically stubbed as `skipped` + WARN before typed
  artifact instances existed — ADR-037/038). **`external_check` gate** → starts `pending`; an external
  runner flips it via `POST /api/v1/ext/runs/{runId}/gates/{gateId}/report`, which
  drives the gate `pending → passed|failed`, records a `test_report` artifact, and
  gates review through `assertEvidenceReady`.
- **Untrusted revision** → launch is refused by the package-revision trust
  precondition
  ([ADR-021](../decisions.md#adr-021-flow-package-lifecycle-multi-revision-trust-and-compatibility))
  **before** any gate command/agent runs — no gate side-effect occurs.
- **Node `settings` block present** → preserved as opaque passthrough (never
  silently stripped), `SETTINGS_NOT_ENFORCED_WARN` fires once; enforcement is
  the typed `settings` layer (ADR-031/032).
- **(Implemented) Structured-output validation failures** at the post-action
  seam, each → attempt `Failed` + `MaisterError("CONFIG")`, run unpromotable:
  missing fenced block (agent) or absent `MAISTER_OUTPUT_FILE` (cli) while
  `required: true`; a `maister:output` block pushed past the 1 MiB `result.stdout`
  cap (treated as absent → `CONFIG` if `required`); invalid JSON; schema mismatch
  against the resolved `formSchemaSchema`; payload oversize past
  `MAISTER_NODE_OUTPUT_MAX_BYTES`. The seam runs after `end_turn`, so no ACP
  deferred is open on this path.
- **(Implemented) Stale per-attempt cli output file** → a rework attempt N that
  does not re-write `output-<nodeId>-N.json` MUST NOT inherit attempt N-1's file;
  the per-attempt filename isolates it (absent-while-`required` → `CONFIG`,
  absent-while-optional → `vars: {}`).
- **(Implemented) Node with no `output.result`** → the validate seam is a
  no-op; the attempt is byte-identical to the pre-seam behavior (`vars: {}`), no
  transport is provisioned, and no `CONFIG` can arise from the seam.
- **(Implemented) Bare triple-backtick line inside the sentinel payload** →
  a line consisting of ` ``` ` inside the block's JSON closes the fence early,
  so the remainder parses as invalid JSON → attempt fails `CONFIG`. Known v1
  limitation of the line-based fence grammar: keep payload string values free
  of standalone ` ``` ` lines (e.g. escape newlines). Not silent corruption —
  always a loud `CONFIG`.
- **(Implemented) Node id used in the cli transport path** → `node.id` is
  embedded in the `MAISTER_OUTPUT_FILE` filename, so it must be a valid
  filename segment (`[A-Za-z0-9._-]+`); an id carrying a path separator fails
  the attempt with `MaisterError("CONFIG")` at the seam (escape-guard,
  mirrors `resolveOutputResultSchema`) and the transport is never armed.
- **(Implemented) Mutation assertions with git unavailable at gate time** →
  blocking gate FAILS with reason `"git unavailable — cannot evaluate mutation
  assertions"`; advisory gate WARNs and records `evaluated: false` in the
  `mutation_report`. A node-start head capture missing (legacy run) → the
  `must_touch` range falls back to the cumulative branch range with
  `basis: "cumulative-fallback"` recorded — never a hard error.
- **(Implemented) `array` field element shape is unconstrained** → an
  `{ type: "array" }` output field validates only `Array.isArray`; the grammar has
  no `items` slot, so element type is not checked and any array (incl. mixed/empty)
  passes. Phase-2 `items?` is the candidate. Not a `CONFIG` — an accepted
  loose-validation gap.
- **(Implemented) Bad `output.result.schema` path** → fresh package installs
  require the canonical root `./schemas/<name>.json` form and validate the exact
  document before the revision becomes usable. `validateGraphManifest` still does
  not read filesystem documents, so a legacy already-installed revision can surface
  a missing/non-JSON/malformed schema as a run-time `CONFIG` at the post-action
  seam.
- **(Implemented) `enum` field declared with no `options`** → validation matches
  the value against an empty option list, so **every** value fails and the attempt
  fails `CONFIG` at the seam. A schema-authoring footgun (pre-existing in the
  `formSchemaSchema` grammar, now reachable via `output.result`); declare
  `options` for every `enum` field.

## Verified human-review feedback consumer (Implemented — ADR-138)

### Purpose

Fail closed before a reviewer can submit feedback that a rework renderer would
silently ignore.

### Entities

- **Effective comments variable** — `rework.commentsVar`, otherwise
  `finish.human.commentsVar`; it must be a valid top-level template key.
- **Rework renderer** — an allowed target of type `ai_coding`, `judge`,
  `orchestrator`, `cli`, or `check`.

### Process

```mermaid
flowchart TD
    Manifest["compile pinned manifest"] --> Variable{"effective commentsVar valid?"}
    Variable -- no --> Refuse["CONFIG before publish/install/launch"]
    Variable -- yes --> Target{"every allowed rework target is a renderer?"}
    Target -- no --> Refuse
    Target -- yes --> Consume{"exact key rendered in prompt/command?"}
    Consume -- no --> Refuse
    Consume -- yes --> Gate["review gate may issue verified preview"]
```

### Expectations

- `ai_coding`, `judge`, and `orchestrator` consume the exact key in
  `action.prompt`; `cli` and `check` consume it in `action.command`.
- The generic compiler rule covers built-in AIF flows and user-authored flows;
  fixture inventory is an inventory regression, not a separate allow-list.
- The runner loads the same feedback-packet service as preview and records its
  digest and included thread ids in existing `human_note` evidence.

### Edge cases

- Legacy already-open gates that predate validation are refused at preview/rework
  time with `409 PRECONDITION`, rather than running an unverified target.
- Missing variable, unsupported target type, or non-consuming template is a
  contextual `MaisterError("CONFIG")` before side effects.

### Wait and publish attempts (Implemented)

Park one graph attempt after proving predecessor quiescence. A resolution transaction writes the typed result and next outcome against the pinned manifest. Resume continues the same occurrence, restoring its rework and attempt counters. An explicit exhausted edge is distinct from any operator-resolvable condition outcome.

Studio requires a target for each outcome introduced by a new or edited wait.
The editor preserves authored targets for unchanged outcomes and leaves new
targets empty until the author selects a node or graph completion. Applying a
condition with an empty target leaves the graph unchanged.

The live graph shows the current open attempt's condition and a local countdown
from the persisted deadline. Its status snapshot refreshes on stream events.
The wait action menu uses server-supplied options. Cancellation prompts for
confirmation and supplies the captured version and request identifier on
submission. Action feedback uses localized messages keyed by refusal reason.

A publish attempt completes only from the shared publication service receipt. A declared failure target in an opted-in Flow uses the classified terminal transaction and observes current policy.

See [the governing contract](waits.md).

## Linked artifacts

- [ADR-138](../decisions.md#adr-138-flow-review-workspace--complete-working-tree-review-and-verified-rework-feedback-delivery),
  [`hitl.md`](hitl.md), [`review-comments.md`](review-comments.md), and
  [`../flow-dsl.md`](../flow-dsl.md).

## Typed Plan-review gate (Implemented — ADR-137)

A `human` node with `settings.plan_review` captures a strict V1 companion
artifact before `runReviewHuman()` creates a forced pause. The parent review
stores immutable provenance and a bounded decision-cycle count. The count is
derived only from prior Plan-review parents for the same graph node
(`hitl_requests.step_id`), never from another Plan-review node in the run;
blockers create child `decision_request` HITLs in the same transaction. The
parent can only approve a clean review or rework; no auto-pass, notify-only, or
takeover branch exists for this capability. Exhaustion fails `PRECONDITION`
before card creation.
## Linked artifacts

- ADRs:
  [ADR-026 Graph manifest](../decisions.md#adr-026-flow-graph-manifest-v1-nodes--engine-version-bump),
  [ADR-027 node_attempts ledger](../decisions.md#adr-027-append-only-node_attempts-run-ledger),
  [ADR-028 Gate execution](../decisions.md#adr-028-full-featured-gate-execution-in-m11a-m15-re-scoped),
  [ADR-029 M11 split](../decisions.md#adr-029-split-m11-into-m11a--m11b--m11c),
  [ADR-063 Structured output + run-context (P1 Implemented, P7 Designed→Implemented)](../decisions.md#adr-063-structured-node-output-channel-p1--run-context-file-p7),
  [ADR-103 Output-driven dynamic routing (`decide`) + `on_mismatch` + engine 1.7.0 + P7 (Implemented)](../decisions.md#adr-103-output-driven-dynamic-routing-decide--onmismatch-rework--engine-170),
  [ADR-074 Mutation sensor on `artifact_required` (Implemented)](../decisions.md#adr-074-artifact-post-conditions--deterministic-mutation-sensor-on-artifact_required-gates),
  [ADR-079 workspacePolicy execution + node checkpoints (Implemented)](../decisions.md#adr-079-node-workspacepolicy-execution-and-checkpoint-capture),
  [ADR-080 Node-level retry policy (Implemented)](../decisions.md#adr-080-node-level-retry-policy),
  [ADR-081 Rework session policy (Implemented)](../decisions.md#adr-081-rework-session-policy-with-resume-by-default),
  [ADR-109 Consensus node (Implemented)](../decisions.md#adr-109-consensus-flow-graph-node--engine-owned-unanimous-draft-verification-and-human-resolution),
  [ADR-252 AI output repair and session-aware rework (Implemented)](../decisions/adr-252.md) — see [`ai-output-repair.md`](ai-output-repair.md), [`ai-output-verification.md`](ai-output-verification.md), and [`rework-session-selection.md`](rework-session-selection.md).
- Spec (P1 Implemented, P7 + Wave-2 routing Implemented):
  `../../.ai-factory/specs/feature-m26-structured-output-run-context.md` (frozen SSOT).
- Spec (Implemented):
  `../../.ai-factory/specs/feature-m41-consensus-node.md` (frozen SSOT).
- ERD: [`../db/runs-domain.md`](../db/runs-domain.md),
  narrative [`../database-schema.md`](../database-schema.md).
- DSL: [`../flow-dsl.md`](../flow-dsl.md) §Flow graph node lifecycle, §Gate
  execution, §structured node output (`output.result`).
- Config: [`../configuration.md`](../configuration.md) §Package contract +
  compatibility (engine bump).
- API: [`../api/web.openapi.yaml`](../api/web.openapi.yaml) (`respond` review
  decision).
- Related: [`runs.md`](runs.md), [`hitl.md`](hitl.md), [`flows.md`](flows.md),
  [`consensus.md`](consensus.md) (first-class consensus graph node — ADR-109),
  [`workbench.md`](workbench.md) (the read-only graph **view** + live
  node-status coloring that renders this topology),
  [`review-comments.md`](review-comments.md) (Implemented — ADR-072: composed
  `commentsVar` payload, review-gate `{maxLoops, gateAttempt}` schema fields,
  loop-exhaustion validate rule).
- **(Designed)** The read-only workbench graph view now has an **editor write
  path**: canvas edits serialize the manifest, run `validateGraphManifest` +
  `compileManifest` as a hard-gate (invalid manifest → `CONFIG`, not persisted),
  then PATCH the draft via the authored-catalog `draft_version` CAS. Publishing
  the authored flow bridges it into `flows` + `flow_revisions` via
  `installAuthoredFlowPackageBridge`. See
  [`workbench.md`](workbench.md) and
  [`../system-analytics/flow-studio.md`](flow-studio.md) + ADR-067.
- Source (Implemented): `web/lib/config.schema.ts` (node/gate schema),
  `web/lib/config.ts` (`loadFlowManifest`),
  `web/lib/flows/graph/compile.ts`, `web/lib/flows/graph/runner-graph.ts`
  (state-machine facade) + `web/lib/flows/graph/runner/*` (`types.ts`,
  `graph-utils.ts`, `hitl.ts`, `capabilities.ts`, `node-action.ts`,
  `output-repair-loop.ts`, `output-repair-state.ts`, `output-repair-turn.ts`,
  `post-action.ts`, `post-action-artifacts.ts`, `admission.ts`,
  `attempt-lifecycle.ts`, `transitions.ts`, `terminal.ts`),
  `web/lib/flows/graph/ledger.ts`, `web/lib/flows/graph/gate-store.ts`,
  `web/lib/flows/graph/gates-exec.ts`, `web/lib/db/schema.ts` +
  `web/lib/db/schema/run-attempts-outcomes.ts` (`node_attempts`, `gate_results`).
