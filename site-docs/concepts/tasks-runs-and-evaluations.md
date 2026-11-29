---
title: "Tasks, Runs, and evaluation"
description: "Model task dependencies, keep multiple implementation attempts, and compare results with repeatable evaluation methods."
---

A **Task** holds the goal your team wants to achieve. A **Run** records one
attempt to achieve it. Separating the two lets you retry after a failure, test
competing implementations, and compare models while keeping full history on
one task.

## Task graph and queue

Every task has a stable project key and optional typed relations:

- `blocks` and `depends_on` define delivery order;
- `parent_of` links a larger task to its subtasks;
- `requires` expresses a dependency that must succeed before an orchestrator
  continues;
- `duplicate_of` records triage decisions without losing context.

MAIster calculates launch eligibility from those relations and current task
states. Ready work enters a priority queue where concurrency limits, pause
flags, and free slots decide when a `Pending` Run begins. You see your queue
position instead of hitting an error whenever a server is busy.

## Multiple Runs per Task

One Task can hold any number of Runs. Each Run preserves its own workflow
version, agent profile and provider snapshot, working copy, check evidence,
cost, diff, and final state. Failed tries and alternative approaches live side
by side in the same history.

## Comparing implementations

An **Evaluation Study** compares two or more Runs of the same Task. You can
include existing Runs or launch fresh ones for the Study. MAIster freezes
bounded evidence snapshots and evaluates four dimensions on their own planes:

- objective facts: automated checks, output files, schema validation, diff
  size, duration, and token cost;
- independent AI assessments from a configured Judge Panel;
- deterministic score aggregation and disagreement highlights;
- an append-only human verdict: winner, tie, or inconclusive.

Evaluation Methods ship inside versioned packages. N-way, pairwise, and
tournament methods stay identifiable and auditable. When two Studies use
incompatible methods, MAIster displays them side by side instead of blending
them into one artificial score.
