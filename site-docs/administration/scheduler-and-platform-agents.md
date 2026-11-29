---
title: "Scheduler and platform agents"
description: "Enable the scheduler clock, inspect jobs, attach package-defined agents, and configure manual, cron, event, webhook, Flow, or mention triggers."
---

The scheduler runs MAIster's shared background clock. Platform agents are
named, package-defined actors that launch through the same Run ledger, runner
catalog, budgets, permissions, and Inbox as Flow work.

## Prerequisites

- Global `admin` access for the Scheduler screen.
- A trusted package containing `maister-agents/*.md` definitions.
- Project `admin` or `owner` access to attach and configure an agent.

## Enable scheduler ticks

In production, trigger the authenticated scheduler endpoint from an external
cron service. Set a server-only secret on the web process:

```dotenv
MAISTER_CRON_TOKEN=<store this outside version control>
```

Call `GET` or `POST /api/cron/tick` with either `X-Maister-Cron-Token: <token>`
or `Authorization: Bearer <token>`. An empty `MAISTER_CRON_TOKEN` disables the
endpoint and returns `503`.

For a single-host setup, MAIster can run an in-process fallback timer:

```dotenv
MAISTER_CRON_TOKEN=<store this outside version control>
MAISTER_SCHEDULER_TIMER_ENABLED=true
MAISTER_SCHEDULER_TICK_INTERVAL_SECONDS=60
```

Run one clock strategy per deployment. The built-in timer lives inside the web
process for single-host setups; an external cron service is easier to monitor
in production.

## Inspect the scheduler

Open **Scheduler** as a global administrator. The page lists job kind, target,
cadence, next run, enabled state, failure count, last attempt, one-time launch
diagnostics, task schedules, and workspace-reconciliation findings.

That shared clock drives system sweeps, task schedules, webhook delivery,
domain events, auto-launch, auto-promotion, repository and pull-request scans,
Evaluation Lab dispatch, and platform-agent schedules. You can inspect and
pause system-managed jobs where the UI allows it, and edit project schedules
in **Project → Automations**.

## Attach a platform agent

![Platform-agent catalog and project attachments](/assets/screens/en/platform-agents.png)

1. Attach and trust the package that defines the agent.
2. Open **Project → Agents**.
3. Attach the agent and review its package, risk tier, workspace mode, and
   recommended configuration.
4. Choose a runner override if the package default does not fit.
5. Grant Project Brain read or write access only if the agent needs it.
6. Configure triggers and execution policy.
7. Enable the attachment, then launch it by hand once before turning on
   recurring or event-driven triggers.

The attachment serves as the project grant. Disabling it turns off its
schedules and revokes live agent tokens. Re-enabling schedules never revives
old tokens.

## Trigger types

| Trigger | Typical use |
| --- | --- |
| Manual | Test or launch an agent on demand. |
| Cron | Run periodic monitoring, maintenance, or knowledge updates. |
| Domain event | React to task, Run, gate, or other recorded MAIster events. |
| Webhook | Let an authenticated external system request an agent launch. |
| Flow binding | Use a package-defined agent as a node persona inside a delivery Flow. |
| Mention | Summon the agent with `@agent-id` in a task comment. |

Every trigger passes through the same launch gate: the package must be attached
and trusted, the catalog entry and project attachment must be enabled, the
definition must pass validation, the runner must be ready, and budgets must
admit the work.

## Built-in agent examples

| Agent | Responsibility |
| --- | --- |
| `core:triager` | Classifies a task and proposes its Flow, runner, branches, priority, relations, and clarification or enqueue intent. |
| `core:improver` | Finds recurring Project Brain evidence and drafts small improvements for human review. |
| `core:experiment-judge` | Scores blinded Study participants against a versioned rubric; it cannot pick or promote the winner. |

The scheduler monitors repositories and pull requests. If a pull request hits a
merge conflict, the scheduler launches a separate ACP resolver session for that
single conflict. Each resolver session runs within strict bounds and writes to
the audit trail.

## Project Automations

**Project → Automations** combines three read models while keeping their
distinct owners clear:

- one-time task launch intents;
- recurring task schedules;
- effective platform-agent trigger bindings.

Check this tab first if a scheduled task missed its launch. Move to the global
**Scheduler** screen once you confirm the project configuration is sound and
need to inspect the clock or dispatcher.

## Failure signals

- No ticks: check `MAISTER_CRON_TOKEN`, the fallback timer or external cron,
  and the last Scheduler attempt.
- Repeated failures: inspect the typed job target and safe error code; MAIster
  can disable a job after it hits its failure threshold.
- Agent unavailable: confirm that the package is attached, trusted, and
  enabled, then check runner readiness, workspace compatibility, and the
  trigger declaration.
- Event loop suppressed: MAIster skips self-triggering events and enforces
  agent chain-depth limits to stop ping-pong loops.

## Related guides

- [Project platform agents](/administration/project-platform-agents)
- [Scheduler and project automations](/administration/scheduler-and-automations)
- [Project workspace](/product-tour/project-workspace)
- [Project Brain and platform agents](/concepts/project-brain-and-agents)
- [Costs and execution budgets](/operations/costs-and-budgets)
