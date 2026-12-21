---
title: "Structured results and Run context"
description: "Validate node output, reuse values through Flow variables, route on structured fields, and keep results separate from evidence."
---

Structured results let one node publish a compact JSON object that later nodes
read without parsing free-form text. MAIster validates that JSON against a
package schema and stores it on the node attempt.

## Prerequisites

- A graph Flow with a `schemas/*.json` file at the package root.
- A `compat.engine_min` version supporting the result features your Flow uses.

## Declare a result

```yaml
nodes:
  - id: plan
    type: ai_coding
    action:
      prompt: "Plan {{ task.prompt }} and return a structured result."
    output:
      result:
        schema: ./schemas/plan-output.json
        required: true
      produces:
        - id: plan-document
          kind: plan
          path: plan.md
```

The structured result and `plan-document` stay separate. Store compact routing
fields such as `risk`, `components`, or `recommended_runner` in the result;
point the evidence entry at the full reviewable plan body.

Example schema:

```json
{
  "schemaVersion": 1,
  "fields": [
    {
      "name": "risk",
      "type": "enum",
      "options": ["low", "medium", "high"],
      "required": true
    },
    {
      "name": "components",
      "type": "array",
      "items": { "type": "string" }
    },
    { "name": "details", "type": "json" }
  ]
}
```

Schemas support `string`, `number`, `boolean`, `enum`, `array`, `object`, and
`json`. Objects stay open: MAIster validates declared fields and keeps extra
keys. `MAISTER_NODE_OUTPUT_MAX_BYTES` caps total payload size at 256 KiB by
default.

## Node JSON transports

| Node type | Transport |
| --- | --- |
| `ai_coding`, `judge`, `orchestrator` | End the final response with a fenced code block tagged `json maister:output`. MAIster reads the last valid fenced block. |
| `cli`, `check` | Write JSON to the per-attempt file path in `MAISTER_OUTPUT_FILE`. |
| `consensus` | MAIster validates the result object produced by the consensus engine. |
| `human`, `form` | Submitted human and form values become node variables on their own; declaring `output.result` is invalid. |

For an agent response, end with a fenced block like this:

````markdown
```json maister:output
{"risk":"medium","components":["web","supervisor"]}
```
````

With `required: true`, a missing block or file fails the attempt. Any present
JSON that fails parsing or schema validation fails the attempt even when
`required` is `false`.

## Reuse results downstream

MAIster stores validated fields in `node_attempts.vars` and exposes them through
the template namespace:

```yaml
- id: implement
  type: ai_coding
  action:
    prompt: >-
      Implement {{ task.prompt }}.
      Planning risk: {{ steps.plan.vars.risk }}.
```

Common template paths:

| Path | Value |
| --- | --- |
| `task.id`, `task.title`, `task.prompt` | Task identity and requested outcome. |
| `run.id` | Current Run identity. |
| `executor.model` | Snapshotted model label for the active runner. |
| `steps.<id>.output` | Truncated text output of the latest attempt. |
| `steps.<id>.vars.<field>` | Validated structured value from the latest attempt. |
| `steps.<id>.exitCode` | Command exit code from the latest attempt. |
| `artifacts.<id>.kind`, `.uri`, `.validity`, `.nodeId` | Current evidence metadata. |
| `artifacts.<id>.content` | Bounded body of a current artifact for prompt-bearing nodes. |

Templates enforce strict paths. A missing bare path stops with a configuration
error. Add a fallback default only when absence is expected:

```text
{{ steps.plan.vars.risk ?? "unknown" }}
```

After a retry or rework, `steps.<id>` resolves to the highest attempt number.
Earlier attempts stay in the Run ledger for audit.

## Route on a structured value

```yaml
decide:
  from: output.risk
transitions:
  low: implement-fast
  medium: implement
  high: human-review
```

Declare a transition for every value the node can produce. You can also route on
an AI or skill verdict with `from: verdict` and an ordered cases table ending in
one default case.

## Recover from a schema mismatch

By default, malformed structured output fails the Run. To give the producer a
bounded correction loop, set `output.result.on_mismatch` alongside a `rework`
block:

```yaml
output:
  result:
    schema: ./schemas/plan-output.json
    required: true
    on_mismatch: retry
rework:
  allowedTargets: [plan]
  workspacePolicies: [keep]
  maxLoops: 2
  commentsVar: result_errors
```

MAIster writes the validation error into `result_errors`. Exhausting the loop
fails closed; MAIster rejects invalid data.

## Bounded same-attempt output repair

Flows targeting `compat.engine_min: "3.18.0"` or higher can opt an AI node
(`ai_coding`, `judge`, or `orchestrator`) into same-attempt output repair so the
agent fixes missing structured fields, invalid routing values, missing declared
files (`output.produces[].path`), missing Markdown sections, or missing required
changes (`output.changes.required: true`) inside the same conversation without
re-running workspace preparation or downstream steps:

```yaml
output:
  result:
    schema: ./schemas/plan-output.json
    required: true
  produces:
    - id: implementation-plan
      kind: plan
      path: docs/plan.md
      required_sections: ["## Summary", "## Verification"]
  repair:
    enabled: true
    max_turns: 2
    on_session_unavailable: fail
    on_exhaustion: fail
```

MAIster validates every declared output together, sends one concise corrective
prompt listing only the missing or invalid items while preserving valid work,
and promotes declared files atomically once every check passes. Instance
operators can cap or disable automatic repair globally with
`MAISTER_MAX_OUTPUT_REPAIR_TURNS` (`0..5`, default `5`; `0` disables repair).
A valid negative verdict or blocking quality-gate failure never enters output
repair.

## The Run context file

MAIster writes task intent, latest node summaries and variables, gate statuses,
promoted values, and optional Project Brain context into `.maister/run.json`
inside the worktree. Each agent prompt receives a pointer to this file. MAIster
rebuilds `.maister/run.json` from the ledger after each node transition and
excludes it from Git.

This file serves as a session-independent shared board. Flow execution relies on
the ledger and strict templates, so a resumed or replacement session
reconstructs the same state.

## Public Run results

A Flow can export a schema-validated Run result for a parent orchestrator or an
Evaluation Study. Top-level `result.export` names the schema and permitted
producer nodes. The export uses the pinned Flow revision and keeps its own
revision history; rework can mark an older result stale or superseded.

Use public results for delegation and evaluation contracts. Use
`output.produces[]` for files, diffs, reports, and other evidence that a person
or gate inspects.

## Failure signals

- **Missing required payload**: the producer node did not use its assigned
  transport (`json maister:output` block or `MAISTER_OUTPUT_FILE`).
- **Schema mismatch**: inspect the reported field path and compare the payload
  against the pinned schema.
- **Undefined template variable**: add a real upstream dependency or an
  intentional default; never substitute an empty string.
- **Stale result after rework**: rerun the producer node before collecting or
  finalizing results.
