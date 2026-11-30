---
title: "Application map"
description: "Find the MAIster screens for projects, pending decisions, runs, Flow Studio, administration, and account settings."
---

Use this map to orient yourself in MAIster before opening a task-specific guide.
Daily project work stays separate from installation-wide settings, while every
run and human decision lands in one shared record.

## Prerequisites

- An active MAIster account.
- Membership in at least one project, unless you are a global administrator.

![MAIster application shell with primary navigation and an open project](/assets/screens/en/application-shell.png)

Screenshot data is illustrative. Navigation items depend on your global role
and project permissions.

## Primary navigation

| Area | What you do there |
| --- | --- |
| Engineering / Product switch (top bar) | Toggle between full engineering screens (`Alt+2`) and the conversation-first [Product view](/guides/product-workspace) (`Alt+1`) over the same projects and permissions. |
| Spaces (Product view & Engineering links) | Coordinate [multi-project Spaces](/guides/spaces-and-coordinated-release): shared discussions, Space Librarian, cross-repo initiatives, outcome review, and coordinated release. |
| Launch run (`Cmd/Ctrl+K`) | Open a [Scratch Run](/guides/solo-workflow-and-scratch-runs) in dialogue mode or resume an idle session from anywhere. |
| Desk / Work / Activity | Track active runs, find tasks across projects, and catch up on recent events. |
| Librarian (top bar) | Open a private chat to find, create, clarify, launch, and track work. |
| Projects | Open the portfolio, connect repositories, and enter a project workspace. |
| Inbox | Answer permission prompts, forms, reviews, escalations, assignments, and task questions addressed to you. Automated transitions stay out of the Inbox. |
| Knowledge | Search [company and project knowledge](/guides/company-brain), inspect source evidence, and review edit proposals. Results include only records you have access to read. |
| Runs | Browse workflow, scratch, and platform-agent runs across projects you can access. |
| Studio | Browse package sources, inspect installed packages, fork them, and edit local copies. |
| Agents | View the platform-agent catalog and sync agent definitions from packages. |
| MCPs | Manage the installation-wide MCP server catalog and trust status. |
| Observatory | Review delivery metrics, human interventions, check results, durations, and token spend across projects. |
| Settings | Configure execution servers, agent profiles (ACP runners), model providers, webhooks, Project Brain providers, company access, and company specialists. |
| Users and Scheduler | Manage user accounts and background jobs. Visible only to global administrators. |
| Account | Update your profile and password, and issue personal API tokens. |

## Start from Desk, Work, or Activity

**Desk** (`/`) gathers runs in flight, pending decisions, and recent events on
one screen. Five stage tiles filter the table in place. Expand a row to answer
a pending request, recover a crashed run, inspect recent events, or jump to
review. Delivery actions (merge or pull request) happen on the Run page.

**Work** (`/work`) lists tasks across every project you can see, including
tasks that have not run yet. Filter and group by project, stage, or items
waiting on you. Each row links to the task, run, or blocker that owns the next
step. Filters stay in the URL so you can share them; named views save to your
current browser. The **Specialist assignments** link opens work
[assigned to company specialists](/guides/stand-maintenance), with or without a
repository.

**Activity** (`/activity`) lists changes in time order. Reading events or
marking them read never clears an Inbox decision. **Needs you** counts pending
decisions. A separate Inbox badge tracks pending
[knowledge and memory reviews](/guides/company-brain#review-publication-and-confirmation-separately).
**Updates** tracks unread activity. You can turn on browser push notifications
in Account on supported browsers.

Global administrators land on Desk after sign-in; members and viewers land on
Work. Both screens enforce project access rules. The project portfolio stays
available at `/projects`.

## Your personal librarian

Click **Librarian** in the top bar to open a side panel that keeps one private
conversation as you move across screens. Attach the current page as context
when you want, inspect linked tasks and results, and manage your personal
memory. Its status dot shows a reply in progress, an unread reply, or a
question waiting on you; your normal Inbox counters stay separate. An
administrator must turn on the librarian and pick an eligible agent profile
first. Read [the personal librarian guide](/guides/personal-librarian) to start.

## Core working surfaces

![Project portfolio with active projects and work in progress](/assets/screens/en/project-portfolio.png)

Each main screen answers one practical question:

- **Portfolio**: where is work running right now?
- **Project workspace**: what should happen next in this repository?
- **Inbox**: what needs my decision?
- **Run page**: what happened step by step during this attempt?

Jump straight to the surface that fits what you have in front of you:

- A quick solo task or investigation: press `Cmd/Ctrl+K` for a
  [Scratch Run](/guides/solo-workflow-and-scratch-runs).
- Product scope, prototype previews, or multi-repo initiatives: switch to
  **Product** view ([guide](/guides/product-workspace)) or open a
  [Space](/guides/spaces-and-coordinated-release).
- A repository: [connect a project](/guides/register-a-project), then open its
  [project workspace](/product-tour/project-workspace).
- A feature request or bug report: add a task on the
  [project board](/product-tour/tasks-and-runs).
- A workflow, skill, or MCP package: open
  [Flow Studio](/studio/flow-studio-and-packages) or the
  [public catalog import guide](/studio/skills-and-mcp-catalog).
- Competing approaches to test: create a
  [comparison Study](/evaluation/run-comparison).
- A question or alert from an agent: open **Inbox** and follow the link to its
  task or Run.

## Roles at a glance

Global roles govern installation-wide screens. Project roles govern work inside
one repository.

| Role | What you can do |
| --- | --- |
| Global viewer | Read installation-wide screens available to the account. |
| Global member | Work inside projects and runs where project membership permits. |
| Global admin | Manage users, scheduler jobs, agent profiles, MCP servers, and platform settings. |
| Project viewer | Read the board, tasks, runs, check evidence, Studies, and project settings. |
| Project member | Create and edit tasks, launch work, answer agent requests, and conclude Studies. |
| Project admin or owner | Manage project members, packages, agents, integrations, and project settings. |

A global administrator has owner-level access to every project. Hiding a menu
item only keeps the UI tidy; the server checks permissions again on every
request.

## Signs something is off

You are in the right place when the page header names the project, task, Run,
or package you want to change. Pause and check your context if:

- a project or admin tab is missing (your account may lack the required role);
- an action is disabled with a readiness, trust, or compatibility message;
- an item appears in history but cannot launch (MAIster keeps old records
  readable without treating outdated configuration as runnable).

## Next steps

- Explore the [project workspace](/product-tour/project-workspace).
- Follow a task through the [board and Run screen](/product-tour/tasks-and-runs).
- Set up the platform with the [runners](/administration/runners-and-models),
  [access](/administration/users-tokens-and-access), and
  [MCP](/administration/mcp-and-secrets) guides.
