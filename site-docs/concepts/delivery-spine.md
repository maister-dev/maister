---
title: "The delivery spine"
description: "How a task moves through MAIster from connecting a repository to reviewed code delivery."
---

AI agents write open-ended code and plans, so MAIster surrounds their work with
a small, predictable set of rules. Agents handle reasoning and edits while
MAIster records who owns each task, step state, check results, budgets, human
decisions, and code delivery.

## Ten steps from repository to merge

1. **Space and Project**: connects each Git repository with its delivery rules,
   and optionally groups several repositories in a
   [multi-project Space](/guides/spaces-and-coordinated-release) with a
   [Product view](/guides/product-workspace).
2. **Flow package**: supplies a versioned, tag-pinned workflow with bundled or
   catalog-imported skills and MCP definitions.
3. **Task or scratch run**: defines the goal you want to reach, whether created
   on a board, confirmed from a Space initiative, or started in Scratch chat.
4. **Run**: records one immutable attempt to complete that work.
5. **Working copy**: isolates file changes on its own Git branch on the assigned
   supervisor host.
6. **Agent sessions (ACP)**: run coding agents with the skills, MCP servers, and
   tools scoped for that session (from the package, project bindings, and
   agent profile).
7. **Human checkpoints**: pause the workflow at points where your team must
   answer a mid-Flow question, fill a form, or approve an action.
8. **Checks and evidence**: verify that required files, tests, and checks exist
   and match the latest code.
9. **Review**: lets a person inspect the diff, checks, or product outcome before
   anything ships.
10. **Delivery (promotion)**: opens a pull request, publishes a branch, runs a
    local merge, or completes a coordinated Space release.

## What stays predictable

- Pinned workflow and agent profile versions
- Node state transitions
- Working copy and Git branch ownership
- Attempt history and event log
- Budget caps and rework loop limits
- Required check and artifact status
- Recorded human decisions
- Delivery target branch and final result

## What stays open-ended

Prompts, agent reasoning, code diffs, reports, and structured outputs vary from
one attempt to the next. A workflow enforces the checks and boundaries that
matter without trying to script every line an agent writes.

## Where state and files live

The web app saves run state, human decisions, and check references in Postgres.
The assigned background execution service (the supervisor) owns the Git working
copy and runs the agent sessions. When a project lets you pick an execution
server, review, branch publishing, and recovery all read from the working copy
on that chosen supervisor. Read [Execution hosts](/operations/execution-hosts)
for setup details.
