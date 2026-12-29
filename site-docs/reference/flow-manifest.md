---
title: "Flow manifest reference"
description: "Define a versioned graph of agent, command, check, human, and orchestration nodes in flow.yaml."
---

`flow.yaml` defines the package contract for a delivery process. Schema version
1 specifies metadata, compatibility, nodes, transitions, inputs, outputs, gates,
and bounded rework.

## Refer to a skill

Suppose both `team-api` and `team-ui` provide a skill named `check`. In a
Flow from `team-api`, you can call both in the same node if `team-ui` shares
its skill with that session.

```yaml
action:
  prompt: "Run @skill:check on the API, then @skill:team-ui:check on the client."
```

The first reference selects the Flow's own skill. The second names the
package explicitly. Outside the owning package a short name must identify
one available skill. If MAIster reports an ambiguous name, use
`@skill:<package>:<slug>`. If it reports an unavailable skill, check the
attached version, sharing settings and the agent's skill selection.

Keep the original skill names in your package. MAIster prepares a copy for
the session and updates its `SKILL.md` name, relative Markdown links and
direct calls to other selected skills in that package. For example, Codex
receives `$team-api-s-check` and Claude receives `/team-api-s-check`. You
can upgrade the [package version](/guides/package-sources-and-versions)
without editing these references.

## Shape

```yaml
schemaVersion: 1
name: Feature delivery
compat:
  engine_min: 3.0.0
nodes:
  - id: implement
    type: ai_coding
    action:
      prompt: "Implement the task: {{ task.prompt }}"
    transitions:
      success: verify
  - id: verify
    type: check
    action:
      command: git diff --check
    transitions:
      success: review
      failure: review
  - id: review
    type: human
    finish:
      human:
        decisions: [approve, rework]
    transitions:
      approve: done
      rework: implement
    rework:
      allowedTargets: [implement]
      workspacePolicies: [keep]
      maxLoops: 3
      commentsVar: review_comments
```

Execution starts at the first node. Use the reserved `done` transition target to
complete the Flow; define no node with that type. This example relies on the
resolved default runner and a whitespace check. Add your project's tests and
required evidence before using a Flow for delivery. The reviewer inspects a
failed check before requesting rework.

The current engine version is **3.18.0**. Keep `compat.engine_min` at the
earliest version that supports your Flow's contracts. Flows that render a
consensus draft prompt with Run context before fan-out must declare
`engine_min: 3.8.0`. MAIster inserts participant output into verifier and
synthesizer prompts as plain data and leaves template-like syntax in that output
unexpanded.

Set `compat.engine_min: "3.14.0"` or higher for `publish` and `wait` nodes,
`"3.15.0"` or higher for `autonomous_completion` and classified terminal failure
targets, and `"3.18.0"` or higher for same-attempt AI output repair
(`output.repair` and `defaults.output_repair`), explicit repository change
expectations (`output.changes`), AI workspace file deliverables
(`output.produces[].path` with optional `allow_empty` and `required_sections`),
and per-rework session override permissions (`rework.allow_session_override`).
See [wait for CI and complete a Flow](/guides/flow-waits-and-ci) and
[Structured results and Run context](/studio/structured-results-and-context).

## Authoring rules

Set `settings.productArtifacts: true` on an `ai_coding` node in a project task
Flow so that node can publish a versioned Product preview.

- Give every node a stable unique identifier.
- Declare all transition targets.
- Bound every rework loop with `maxLoops`.
- Pick a specific runner or inherit the default on purpose.
- Declare required inputs and evidence as schema fields so MAIster enforces them
  outside prompt text.
- Add setup scripts only to packages whose executable code you trust.
- Raise `compat.engine_min` only when the Flow needs a newer contract.

## Installation contract

MAIster validates the graph and engine compatibility before any package can run.
Installation records the resolved revision and trust status. Editing the package
source leaves active Runs on their installed revision.
