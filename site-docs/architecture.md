---
title: "MAIster architecture"
description: "See how one web service coordinates projects, schedules, shared knowledge, and agent harnesses across execution hosts."
---

MAIster is a self-hosted platform for running agent workflows across projects.
Your team works in one web application while supervisors on your machines run
agents and maintain their working copies.

## Solution architecture

In this example, two project queues have work running at the same time.
A teammate requests a change to the API project. Codex implements it and a
separate Claude Code session reviews it. A schedule starts an autonomous
documentation agent on a different host. Each Run has an assigned supervisor
and its own Git working copy.

![A team, API clients, and schedules submit work to MAIster Web. Web manages the API and Docs project queues and stores Run history and the Brain index in PostgreSQL. Two supervisors exchange commands and events with Web and run work in parallel.](/assets/architecture/solution-architecture-en.webp)

**MAIster Web** is the control plane. The Next.js application serves the UI
and API, checks project access, runs the Flow engine, and schedules work. In
the browser, teams manage [projects, members, and task queues](/product-tour/project-workspace).
They can attach versioned packages from the [catalog](/studio/flow-studio-and-packages)
to make Flows, skills, and MCP server definitions available in their projects.
People also see Run history, inspect changes and checks, and answer agent
questions. A personal agent or external system can
request a launch through the API with an [access token](/administration/users-tokens-and-access)
that grants the operation. The scheduler can start Flows and
[autonomous platform agents](/administration/scheduler-and-platform-agents)
on a schedule or in response to configured events.

**A supervisor** is a Node.js service built with Fastify. It runs on the
execution host, prepares workspaces, launches agent processes, and reports
their progress to Web. Web assigns a Run to an eligible supervisor with
repository access, a ready runner, and available capacity. Several projects
can run in parallel, on one supervisor with multiple slots or across several
[execution hosts](/operations/execution-hosts). The default installation puts
Web and a supervisor on the same machine. An enrolled supervisor initiates
an outbound **WSS** connection to Web. If WSS is unavailable, it can use
authenticated **HTTPS long polling**. Commands and events travel between Web
and the supervisor over the active transport.

A **harness** is the agent runtime that receives prompts, uses tools, and
works in the repository, for example Codex or Claude Code. A supervisor can
start separate instances of different installed harnesses. A Run follows a
pinned Flow revision, and that Flow can assign planning, coding, and
verification nodes to different runner profiles. Nodes that share a named
session use the same runner and conversation.
[Sessions and runners](/studio/node-types#sessions-and-runners)

## Business architecture and capability coverage

This map follows the work a team manages in MAIster. The supporting
capabilities apply across every step.

![MAIster covers work organization, workflow design, execution, review and delivery, and knowledge reuse. Lessons inform new work. Access, budgets, observability, and API and MCP integrations support every stage.](/assets/architecture/capability-map-en.webp)

Teams can coordinate related repositories in [Spaces](/guides/spaces-and-coordinated-release),
standardize their work in [Flow Studio](/studio/flow-studio-and-packages), and
follow Run status, checks, artifacts, and costs across projects. The
[review and promotion workflow](/guides/review-and-promote) records human
decisions and repository delivery. [User and project access](/administration/users-tokens-and-access)
and [cost controls](/operations/costs-and-budgets) apply across this workflow.

## One Run, from request to result

Take the API Run above. A teammate asks for input validation in an endpoint.
Codex implements the change, automated tests check it, and a separate
Claude Code session reviews it before a person decides in Web.

![Web assigns a Run from a project queue to Host A. The supervisor prepares the worktree and agent capabilities. Codex implements the change, tests run, and Claude Code reviews it. Progress, task statuses, tool calls, and questions appear in Web alongside the diff and evidence.](/assets/architecture/run-journey-en.webp)

1. **Register the launch.** Web checks access and records the selected Flow
   revision, Git target, and runner profiles. The request can wait for an
   eligible host or a free slot.
2. **Prepare the Git worktree.** The assigned supervisor creates the Run's
   own working copy from the selected base. The agent can change files
   while the target branch remains available for other work.
3. **Prepare the agent session.** MAIster makes the approved skills, MCP server
   configuration, and applicable agent definitions from the pinned package
   and project settings available in the format the harness expects. Native
   agent definitions depend on [adapter support](/reference/agent-runtimes).
   Each session gets the capabilities it is allowed to use.
4. **Execute the nodes.** The supervisor starts the harness and manages its
   session over **ACP** (Agent Client Protocol). The harness uses **MCP**
   (Model Context Protocol) to call configured tools. Through the scoped
   [MAIster MCP facade](/administration/mcp-and-secrets), an agent can access
   authorized platform operations, recall knowledge, or send a [question to a
   person](/guides/human-in-the-loop). A question appears as an event during
   the Run and creates a request in the Web Inbox. The answer is routed back
   to the Run. The Flow tracks each attempt and can run checks or request rework.
5. **Follow progress and review the result in Web.** The supervisor records events
   before sending them. Web stores accepted events in PostgreSQL and streams
   updates to the browser over **SSE** (Server-Sent Events), with replay after
   reconnecting. The [Run page](/product-tour/run-history-and-workbench) shows
   progress through the Flow, step attempts, and the Run log, including tool
   calls reported by the harness. The [project board](/product-tour/tasks-and-runs)
   shows each task's status. For review, open the diff, test outputs, and
   other evidence. A reviewer can accept the result, request rework, or
   [promote the change](/guides/review-and-promote).

## Shared knowledge across hosts

Brain is a platform service that gives people and agents a common place to
search project knowledge and retain lessons across Runs. When a Run is
assigned to another eligible host, the agent can retrieve authorized knowledge
through the same MAIster MCP tools. [Project Brain](/concepts/project-brain-and-agents)
searches indexed repository content and retained knowledge with full-text
search. A configured embedding provider adds vector search over meaning.
MAIster applies project access and [company knowledge](/guides/company-brain)
grants when serving knowledge.

See [Deployment](/operations/deployment), [Execution hosts](/operations/execution-hosts),
and [Project automations](/administration/scheduler-and-automations) for setup.
