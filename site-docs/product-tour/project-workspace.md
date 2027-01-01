---
title: "Project workspace"
description: "See what each project tab does and where repository, package, automation, knowledge, and access settings live."
---

A project ties one Git repository to its tasks, workflows, execution history,
integrations, and rules. Open any project from the portfolio to enter this
workspace.

## Prerequisites

- Your repository is [connected as a project](/guides/register-a-project).
- Your account holds at least the project `viewer` role.

![Project workspace opened on the Kanban board](/assets/screens/en/project-board.png)

## Project tabs

On narrow screens, scroll the tab bar sideways. Several tabs have dedicated
URLs so you can link straight to a filter or item.

| Tab | What lives here |
| --- | --- |
| Board | Task board showing queued items, active runs, blockers, latest attempts, and launch buttons. The badge counts visible items. |
| Activity | Project events and changes in time order. |
| Observatory | Project metrics for delivery, human interventions, checks, run durations, and token spend. |
| Brain | Indexed repository sources, saved lessons, search history, and improvement proposals. Hidden until you turn on Project Brain. |
| Evaluations | Studies that compare multiple runs of the same task under recorded settings. |
| Repository | [Tracked files, branches, and Git controls](/product-tour/project-repository-and-packages). |
| Packages | [Attached workflow packages, pinned versions, trust status, upgrades, and local builds](/product-tour/project-repository-and-packages). |
| Integrations | Project-scoped API tokens and external access connections. |
| MCPs | Package MCP requirements, server bindings, project-local servers, overrides, trust status, and connection checks. |
| Automations | One-time launches, recurring task schedules, and active platform-agent bindings. |
| Agents | Open an agent’s work history, [private conversations](/guides/project-agent-conversations), memory, and definition. Configure its runner, triggers, Brain access, branch, and policies. |
| Members | Project roster with `owner`, `admin`, `member`, and `viewer` roles. |
| Webhooks | Outbound event subscriptions and delivery logs. |
| Settings | Project defaults, Brain toggle, agent behavior, and Git/delivery rules. |

## Recommended setup order

When you add a new project, configure the tabs in this order:

1. Check the repository path and default branch in **Repository** and **Settings**.
2. Attach a trusted workflow package in **Packages**.
3. Satisfy the package's MCP requirements in **MCPs**.
4. Set project defaults and attach needed agents in **Agents**.
5. Invite teammates in **Members** and add external tokens in **Integrations**.
6. Create a task on **Board**, and turn on recurring jobs in **Automations**
   after a manual run succeeds.

Following this sequence makes launch errors clear, since each prerequisite is
in place before a task asks for it.

## Packages inside a project

Each attached package stays versioned. Your project records the exact installed
revision it uses and whether executable files in that revision are trusted.
Click a package name to inspect its files, or click a Flow to view its graph.
Choose **Open in Studio** to edit a local fork rather than the read-only
installed revision.

You can attach a local package build the same way as an upstream release. If
its name clashes with the upstream package, rename the local copy in Studio,
commit your change, and cut a new version before attaching both.

## Project roles

| Role | What you can do |
| --- | --- |
| Viewer | Read the project, runs, check results, and Studies. |
| Member | Create and launch tasks and answer human-in-the-loop requests. |
| Admin | Manage members, agents, packages, integrations, and project settings. |
| Owner | Shares admin capabilities and marks primary project ownership. |

Global administrators have owner-level access. Adding someone to a project does
not create their MAIster account; create or activate the account first.

## Readiness and launch checks

You can launch a governed task once the project has a valid repository, at
least one launchable workflow, and Ready agent profiles for every session slot.
MAIster disables launch when a package lacks trust, an MCP requirement is
missing, an agent profile is offline, a workflow is incompatible, or a task
relation blocks admission. The screen keeps the task visible and explains the
blocker rather than falling back to an unexpected setting.

## Next steps

- Create and run tasks in [Board, tasks, and Runs](/product-tour/tasks-and-runs).
- Inspect past runs in [Run history and Run workspace](/product-tour/run-history-and-workbench).
- Edit workflows in [Flow Studio and package forks](/studio/flow-studio-and-packages).
- Configure [MCP bindings and secrets](/administration/mcp-and-secrets).
- Set up [platform agents and schedules](/administration/scheduler-and-platform-agents).
