---
title: "MAIster documentation"
description: "Build delivery flows, run platform and project AI agents with persistent memory, and coordinate multi-repository work on your own servers."
---

In MAIster, your team can start with ready-made delivery packages (**Flows**) or
build its own rules, then share and reuse them across projects — for a single
repository or across several repos through initiatives in **Spaces**. Human
tasks and agent work live on one board showing progress, acceptance checks, and
what is ready to ship.

Assign a task to a **project agent**, open its work history, and
[ask about a specific Run in private](/guides/project-agent-conversations).
Check the sources in the reply and decide what the agent should remember
for future tasks. Changes pass through team review or move forward
automatically under your project rules.

When you want quick chat mode without setting up a pipeline, open a **Scratch
Run** (`Cmd/Ctrl+K`) or your **Personal Librarian** and turn repeated work into
a reusable Flow later. Everything runs on your own servers across one or more
supervisor hosts, with different models, harnesses, API keys, and subscriptions
for each job.

## Choose your starting path

- **Building team delivery processes?** Start with the product tour below, then
  [assemble packages with public skills and MCPs](/studio/skills-and-mcp-catalog).
- **Setting up platform or project agents?** Read
  [Project platform agents](/administration/project-platform-agents),
  [Scheduler and platform agents](/administration/scheduler-and-platform-agents),
  and [Run an operational agent](/guides/operational-agents).
- **Coordinating product scope across repositories?** Read
  [Work in the Product view](/guides/product-workspace) and
  [Multi-project Spaces and coordinated release](/guides/spaces-and-coordinated-release).
- **Working solo or trying chat first?** Read
  [Solo workflow and Scratch Runs](/guides/solo-workflow-and-scratch-runs) and
  [Personal librarian](/guides/personal-librarian).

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

Read the [MAIster architecture overview](/architecture) to see how the web
service, PostgreSQL, and execution hosts work together during a Run.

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

[Assemble packages with public skills and MCPs](/studio/skills-and-mcp-catalog)
from `skills.sh`, approved GitHub repositories, and the official MCP Registry,
then [attach a reviewed version to your project](/guides/package-sources-and-versions).
If your team delivers through pull requests, configure your workflow to
[wait for CI on the pushed commit](/guides/flow-waits-and-ci).

## Platform and project agents

Packaged agents run inside a project with the permissions you grant or at
the platform level without a code repository. Assign them to Flow
steps, give them standalone tasks, summon them with `@mentions` in task
comments, or trigger them on schedules, platform events, and webhooks:

- [Talk to a project agent](/guides/project-agent-conversations) shows how to
  compare attempts, discuss a memory revision, and propose a lasting change.
- [Project platform agents](/administration/project-platform-agents) covers
  authoring agents in Flow Studio, attaching them to projects, editing prompts
  and MCPs, persistent Markdown memory, and trigger bindings.
- [Scheduler and platform agents](/administration/scheduler-and-platform-agents)
  explains the shared cron clock, event triggers, and built-in agents such as
  `core:triager` and `core:improver`.
- [Run an operational agent](/guides/operational-agents) explains structured
  results, task qualification, `@mention` summons, and failed-run retries.
- [Diagnose and restart a configured stand](/guides/stand-maintenance) and
  [Send a specialist request by webhook](/guides/company-specialist-webhooks)
  cover repo-free operational work, log inspection, and approved stand restarts.
- [Project Brain, embeddings, and platform agents](/concepts/project-brain-and-agents)
  and [company and project knowledge](/guides/company-brain) explain repository
  indexing, agent memory vaults, and evidence-backed knowledge review.

## Measure quality and cost

- [Compare Runs](/evaluation/run-comparison) across workflows, coding harnesses,
  models, tool sets, automated checks, AI judges, and human verdicts.
- Open [Observatory](/operations/costs-and-budgets) to break down token spend
  and elapsed time by task, step, agent profile, and model.
- Use [review, rework, and human takeover](/guides/review-rework-and-takeover)
  to inspect outputs, ask an agent for fixes, or edit code on your own machine
  and send it back through workflow checks.

## For AI agents reading these docs

Each page has a unique title, stated prerequisites, observable outcomes, and
stable URLs. Self-hosted doc builds serve raw Markdown under `/markdown`, along
with `/llms.txt` and `/llms-full.txt`. Mint-hosted builds can also expose a
documentation MCP endpoint at `/mcp`.

Open the page closest to the task at hand, and keep every declared approval,
access, check, and delivery boundary intact.

## Where execution runs today

By default, the web app and its background execution service (the supervisor)
run on one server. You can also connect additional supervisor hosts per project:
each host owns its Git working copies, caches, and MCP verification, and reads
its own local environment and CLI logins—so separate hosts can run with
different model API keys or agent subscriptions. Read
[Execution hosts](/operations/execution-hosts) for multi-host setup, limits,
and recovery. Cloud execution nodes are planned.
