---
title: "Flow node and gate types"
description: "Pick the right execution, coordination, validation, or human node and gate kind for each part of a Flow graph."
---

A Flow is a directed graph defined in `flow.yaml`. Each node uses one execution
model and declared outcome transitions. Gates attach to a node boundary and run
before that node finishes.

## Prerequisites

- A local package open in [Flow Studio](/studio/flow-studio-and-packages).
- A non-empty `nodes[]` graph. MAIster rejects legacy `steps[]` manifests.

## Executable node types

| Type | Use it for | Execution and output |
| --- | --- | --- |
| `ai_coding` | Planning, coding, repository analysis, or any standard agent turn. | Runs in an ACP session, can use a writable worktree and chosen capabilities, and can emit evidence artifacts and a structured result. |
| `orchestrator` | Decomposing work and governing child Runs. | Long-lived ACP coordinator that parks while child Runs execute, collects their results, and resumes within fan-out, depth, active-child, time, token, and failure limits. |
| `consensus` | Independent proposals followed by cross-checking and synthesis. | MAIster runs at least two participants in read-only workspaces, records rounds and disagreements, then invokes a separate synthesizer. |
| `judge` | An AI assessment kept independent from implementation. | Uses an ACP runner and judge capabilities, emits a verdict or structured result, and routes to approval, rework, or a person. |
| `cli` | A package script or deterministic command that changes files or produces outputs. | Runs a command in the worktree, can write structured JSON to `MAISTER_OUTPUT_FILE`, and supports bounded automatic retries for transient infrastructure errors. |
| `check` | A deterministic validation command. | Uses the same command execution as `cli` for validation checks and omits the agent retry policy. |
| `publish` | Pushing a Run branch and opening a draft or ready PR. | Uses the project's branch template and the publication approval recorded at launch. |
| `wait` | Waiting for a timer, task comment, related Run, named signal, CI, or PR. | Keeps the worktree and frees the execution slot. Resolves once and queues the declared continuation. |
| `human` | Review, approval, escalation, or manual takeover decisions. | Creates a human-in-the-loop request with declared decisions, roles, assignees, severity, and rework options. Submitted values become node variables. |
| `form` | Collecting typed input before later work. | Pauses for fields defined by a schema, has no `action`, follows `transitions.success`, and exposes submitted fields as node variables. |

Match each step to the right source of authority. Use `check` for a
deterministic test, `judge` for an AI assessment, and `human` when
accountability or missing business context requires a person.

`publish` and `wait` require engine `3.14.0` or later. For a `wait` node,
declare a condition in `on`, a timeout in seconds, and a transition for each
possible outcome. Read [Wait for CI and complete a Flow](/guides/flow-waits-and-ci)
for a complete publish and wait example.

## Common node sections

| Section | Purpose |
| --- | --- |
| `input.requires` | Declares prior outputs or current artifacts that must exist. Prompt-bearing nodes can inline artifact bodies. |
| `settings` | Selects runner, session, capabilities, permissions, limits, workspace access, roles, or command policy according to node type. |
| `action` | Contains the ACP prompt or command. A `form` node has no `action`. |
| `output.produces` | Declares typed evidence such as a diff, test report, log, judgment, plan, or checkpoint. |
| `output.result` | Declares a small schema-validated JSON value for downstream templates and routing. |
| `pre_finish.gates` | Runs blocking or advisory checks before the node can finish. |
| `finish.human` | Requests a final human decision at the node boundary. |
| `transitions` | Maps outcomes such as `success`, `approve`, or `rework` to another node or `done`. |
| `rework` | Bounds correction loops, allowed targets, workspace behavior, and feedback injection. |
| `decide` | Derives a transition outcome from structured output or a verdict. |

## Gate types

| Kind | What it proves |
| --- | --- |
| `command_check` | A local command exited with the required result. |
| `skill_check` | A named review or verification skill evaluated the work. |
| `ai_judgment` | An AI evaluator returned a calibrated verdict. |
| `artifact_required` | Required evidence exists and any declared path-mutation assertions hold. |
| `external_check` | CI or another external system reported a signed result through the external API. |
| `human_review` | A person inspected the work and chose an allowed decision. |

Blocking gates stop the node from finishing. Advisory gates record evidence and
let the graph continue. A verdict read by `decide` feeds routing, and the node's
cases choose the next step.

## Sessions and runners

Runner-bearing nodes can share a named session or declare their own slot. Nodes
in one named session share a single runner and conversation history. Separate
sessions bind distinct adapter, model, or provider profiles, so one Flow can
pair different coding agents for planning, implementation, and verification.

Consensus participant and synthesizer slots follow the same declaration rules.
MAIster resolves every runner slot before execution and pins the snapshot onto
the Run.

## Rework and retry

- `retry_policy` repeats an `ai_coding` or `cli` node after selected transient
  infrastructure errors, and can restore the node checkpoint first.
- `rework` runs a graph-level correction loop started by a reviewer, a verdict,
  or a structured-result mismatch. Rework can jump back to an earlier node and
  marks downstream attempts and evidence stale.
- `retry_safe` allows an operator to re-dispatch a session-less crashed node.
  Enable it only if repeating that node's side effects is safe.

Set a bound on every automatic loop. Route to a human escalation if the Flow
cannot reach a safe decision within the declared attempts.

With `compat.engine_min: "3.13.0"` or later, an `ai_coding` node can retry a
specific token limit. This configuration starts a fresh session on the same
workspace if input exceeds the context window:

```yaml
retry_policy:
  attempts: 2
  on_reasons: [context_exhausted]
  workspace: keep
```

Add `max_output_tokens` to match responses that hit their output cap. Omit a
broad `on_errors` selector if retries should trigger only for the listed
reasons.

## Evidence, structured results, and logs

Keep these three output channels separate:

- **Evidence** is durable proof for review and promotion.
- **Structured results** carry compact typed values for later nodes and dynamic
  routing.
- **Standard output and event logs** explain execution for debugging and do not
  act as a typed result contract.

Continue to
[Structured results and Run context](/studio/structured-results-and-context) for
exact transports and template paths.
