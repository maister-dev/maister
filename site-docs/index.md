---
title: "MAIster documentation"
description: "Run AI agents across private repositories on your own servers, follow each step, and review results with your team."
---

MAIster gives your team a shared web workspace for running AI coding agents on
your own servers. Pick a task from a project board, choose a step-by-step
workflow (a **Flow**) and a server configured for that project, and launch the
work. Any teammate with project access can open the task, follow the run
history, answer agent questions, and review the diff. The Git working copy
stays on the server where the run started.

Not every task needs a code repository. External tools can also send requests
to company specialist agents through a
[webhook](/guides/company-specialist-webhooks).

## Start with the product tour

New to MAIster? Walk through the main screens before editing configuration:

- [Application map](/product-tour/application-map) introduces the project
  portfolio, shared Inbox, global settings, and navigation.
- [Personal librarian](/guides/personal-librarian) gives you a private chat to
  find, create, clarify, and launch tasks, then track their results.
- [Project workspace](/product-tour/project-workspace) explains each project
  tab, from the board and activity feed to packages, integrations, Brain, and
  settings.
- [Repository and project packages](/product-tour/project-repository-and-packages)
  shows how to browse code and attach upstream or local workflow packages.
- [Board, tasks, and Runs](/product-tour/tasks-and-runs) tracks work from the
  queue through one or more execution attempts.
- [Run history and Run workspace](/product-tour/run-history-and-workbench)
  covers the run log, workflow graph, step attempts, files, checks, and event
  timeline.

Once you know the layout, [install MAIster on your machine](/quickstart) and
connect your first repository.

## Set up the platform

| Goal | Guide |
| --- | --- |
| Add coding agents, model providers, and model profiles | [Runners and models](/administration/runners-and-models) |
| Invite teammates and issue scoped API tokens | [Users, tokens, and access](/administration/users-tokens-and-access) |
| Connect MCP servers without putting secrets in config files | [MCP and secrets](/administration/mcp-and-secrets) |
| Attach packaged agents and set up project triggers | [Project platform agents](/administration/project-platform-agents) |
| Schedule recurring tasks, workflows, checks, and agent runs | [Scheduler and project automations](/administration/scheduler-and-automations) |

## Build and edit workflows

In [Flow Studio](/studio/flow-studio-and-packages), you edit processes on a
visual graph, fork packaged workflows into local copies, and use an AI
assistant to draft bounded edits. Start with the
[AI assistant guide](/studio/ai-assistant), then read the
[node catalog](/studio/node-types) and
[structured results and Run context](/studio/structured-results-and-context) to
pass structured data between steps.

Import [skills and MCP servers into a package](/studio/flow-studio-and-packages#import-skills-and-mcp-servers),
then [attach a reviewed version to your project](/guides/package-sources-and-versions).
If your team delivers through pull requests, configure your workflow to
[wait for CI on the pushed commit](/guides/flow-waits-and-ci).

## Measure quality and cost

- [Compare Runs](/evaluation/run-comparison) across workflows, coding agents,
  models, tool sets, automated checks, AI judges, and human verdicts.
- Open [Observatory](/operations/costs-and-budgets) to break down token spend
  and elapsed time by task, step, agent profile, and model.
- Use [review, rework, and human takeover](/guides/review-rework-and-takeover)
  to inspect outputs, ask an agent for fixes, or edit code on your own machine
  and send it back through workflow checks.
- Set up [Project Brain, embeddings, and platform agents](/concepts/project-brain-and-agents)
  for repository search and governed agent memory.
- Review [company and project knowledge](/guides/company-brain) with its source
  evidence, edit proposals, and separate fact confirmation.
- Assign operational work to company specialists through the
  [stand-maintenance pilot](/guides/stand-maintenance) or an
  [inbound webhook](/guides/company-specialist-webhooks).

## For AI agents reading these docs

Each page has a unique title, stated prerequisites, observable outcomes, and
stable URLs. Self-hosted doc builds serve raw Markdown under `/markdown`, along
with `/llms.txt` and `/llms-full.txt`. Mint-hosted builds can also expose a
documentation MCP endpoint at `/mcp`.

Open the page closest to the task at hand, and keep every declared approval,
access, check, and delivery boundary intact.

## Where execution runs today

By default, the web app and its background execution service (the supervisor)
run on one server. To attach extra servers so teams can choose where tasks run,
read [Execution hosts](/operations/execution-hosts) for setup, limits, and
recovery. Cloud execution nodes are planned.
