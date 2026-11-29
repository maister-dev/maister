---
title: "Path to agentization"
description: "Adopt AI agents in four stages: Scratch Runs, Flows, Policies, and Platform Agents."
---

Moving to autonomous agents works better in stages than in one leap. MAIster
breaks adoption into four levels. Each level introduces one reusable building
block and shifts your attention up a notch without giving up visibility or
accountability.

## The four levels

| Level | MAIster building block | Your role | What MAIster handles |
| --- | --- | --- | --- |
| **Pair work** | **Scratch Run** | Frame the problem, guide the chat, and decide what to keep | Isolates a Git working copy and records the runner, chat, files, cost, and outcome |
| **Human in the loop** | **Flow** | Approve tool permissions, fill forms, and review plans and diffs | Runs a versioned step graph and pauses at declared human checkpoints |
| **Checks and oversight** | **Policy** | Set risk limits and handle escalations | Runs automated checks, independent AI judges, consensus, bounded rework loops, budgets, and delivery rules |
| **Autonomous** | **Platform Agent** | Define the mandate, access grants, budget, triggers, and review rules | Executes scheduled or event-driven work with its own identity, Project Brain access, memory, and full run history |

In practice, teams move left to right:

```text
Scratch Run  →  Flow  →  Policy  →  Platform Agent
pair work       HITL     oversight   autonomous
```

## When to move to the next level

Advance once the previous level runs with predictable results:

1. A **Scratch Run** reveals a sequence of steps you keep repeating.
2. A **Flow** turns those steps, required checks, and human approvals into a
   versioned workflow.
3. A **Policy** sets clear rules for retries, verification, budgets, escalation,
   and safe delivery.
4. A **Platform Agent** takes on a bounded recurring job and launches the same
   tracked Runs and workflows rather than working around them.

Even at full autonomy, nothing disappears into a black box. Platform-agent
Runs, child Runs, check results, budgets, human interventions, and outcomes all
stay visible and inspectable in the same control plane.
