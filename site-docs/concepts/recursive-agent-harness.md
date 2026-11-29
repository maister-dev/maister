---
title: "Recursive Agent Harness (RAH)"
description: "Coordinate nested agents and workflows with structured results, strict budgets, independent checks, and human review."
---

Recursive Agent Harness (RAH) is MAIster's model for coordinating multi-agent
work without losing visibility. An `orchestrator` node launches bounded child
Runs, waits for them without tying up an active agent session, collects their
structured outputs, and feeds the combined result into standard verification
and human review.

## Standard layout

```text
orchestrator → writer → independent judge → human review → delivery
      └──── read-only research agents or Flows ────┘
```

In this layout, only one writer modifies the Git working copy. Research child
Runs stay read-only and publish schema-checked public results. The coordinator
fetches those outputs by Run ID rather than parsing free-form chat messages.

## Controls that stay in place

Hidden subagents often obscure spend, errors, and provenance. RAH keeps every
control active across the whole tree:

- every child is a tracked Run inside a visible tree;
- depth, fan-out, active children, total children, tokens, duration, and
  failure budgets stay capped and snapshotted;
- child agents and child workflows share the same admission queue;
- output schemas, versions, producer IDs, validity flags, and file manifests
  stay saved;
- errors follow bounded rework loops or escalate to a person;
- independent verification and the standard readiness gate still run before any
  code merges.

## Research without code changes

A research workflow that publishes a valid structured result and leaves the
working copy clean can finish as `Done` without opening an empty diff review.
Any Run that edits repository files follows the standard Review and delivery
path.
