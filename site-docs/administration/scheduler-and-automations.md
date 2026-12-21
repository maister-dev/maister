---
title: "Scheduler and project automations"
description: "Run the shared clock, schedule task and Flow launches, monitor jobs, and choose the correct trigger surface."
---

MAIster runs one scheduler clock for task schedules, agent triggers, webhook
delivery, repository checks, Evaluation Lab work, and maintenance jobs. Global
administrators run that clock; project members schedule project work in
**Project → Automations** and **Project → Agents**.

## Start the clock

Set `MAISTER_CRON_TOKEN` on the web process. In production, call `GET` or
`POST /api/cron/tick` from an external cron service with
`X-Maister-Cron-Token: <token>` or `Authorization: Bearer <token>`.

On a single-host installation, you can enable the in-process timer:

```dotenv
MAISTER_CRON_TOKEN=<server-only secret>
MAISTER_SCHEDULER_TIMER_ENABLED=true
MAISTER_SCHEDULER_TICK_INTERVAL_SECONDS=60
```

Run one clock source per installation. An empty cron token disables the
endpoint and returns `503`.

## Inspect global jobs

![Global scheduler diagnostics](/assets/screens/en/scheduler.png)

Open **Scheduler** as a global administrator. The table shows job kind, target
summary, cadence, next run, enabled state, consecutive failures, and last
attempt. Links on the page jump back to each project's task schedules and
one-time launch intents.

The clock card reports the active driver, interval, token configuration, active
ticks, and last tick outcome. **Partial** means at least one claimed job failed
or skipped execution; **Failed** means the tick itself failed. Clock counters
belong to the current web process and reset on restart, while MAIster keeps job
history across restarts. Inspect the dedicated maintenance and event-dispatch
rows even when you filter the main job list.

The maintenance job's execution diagnostics separate host event backlog,
processing backlog, blocked consumers, commands, and worker health. MAIster
marks missing samples as unavailable. Subscriber pause counters can rise during
normal catch-up, so check progress and backlog before treating a pause as a
broken connection. See [Execution hosts](/operations/execution-hosts).

You can add two operator job types on this screen:

- **Flow run** targets a task and starts it with your chosen branches and
  runners.
- **Command** runs an HTTP health request or a host ping.

Command jobs never run arbitrary shell text. Place external scripts behind an
authenticated HTTP endpoint. Pick a Flow or a platform agent if the work needs
repository context, agent tools, budgets, evidence, or human decisions.

## Schedule project work

**Project → Automations** brings together three kinds of scheduled work:

1. One-time task launch. Open the task launch form, choose **Schedule**, and
   set local date, time, timezone, and DST handling. MAIster saves an intent
   and creates the Run once a scheduler tick claims it.
2. Recurring task schedule. Set a cron expression, timezone, catch-up policy,
   branches, Flow, and runner choices.
3. Platform-agent cron or event bindings. This tab lists their status and links
   back to **Project → Agents**, where you edit them.

Click **Run now** on an eligible pending one-time intent to start it ahead of
schedule. Claimed and terminal intents stay in history without edit controls.

## Diagnose a missed launch

1. Open **Project → Automations** and inspect the intent or binding state, next
   run time, timezone, and latest safe outcome.
2. Confirm that no blocking relation holds the task and that its Flow, runners,
   package trust, and MCP bindings are ready.
3. For an agent trigger, open the attachment in **Project → Agents** and
   confirm that both the agent and the trigger binding are enabled. If a
   scheduled or event-driven operational agent was refused before creating a
   Run (for example, missing host authorization, unsupported workspace profile,
   unavailable runner, or exhausted host capacity), the localized refusal reason
   appears directly on its row in **Project → Automations**.
4. Open the global **Scheduler** screen to inspect the dispatcher job, recent
   ticks, failure count, and last error code.

The scheduler claims due work with leases and idempotency keys, so repeating a
tick never spawns a second Run for the same claimed intent.

## Manage project schedules through MCP

Use a personal token, either global or bound to the project. To edit an agent
rule, the owner needs permission to edit project settings, read repository
files and launch Runs.

Use `schedules:read` and `schedule_list` to find the schedule in its project.
Select the matching family and review the local time, time zone and next
occurrence, especially across daylight saving changes.

| Schedule | Guard for a change | Where to check dispatch |
| --- | --- | --- |
| One-time launch | Copy the quoted `etag` to `ifMatch` | `scheduled_launch_attempts` |
| Recurring task | Send its current `expectedRevision` | `task_schedule_attempts` |
| Agent rule | Review the latest binding and `impactDigest` | `agent_schedule_attempts` |

Use `schedules:manage` for configuration and `schedules:trigger` for a manual
fire. On conflict, read the current schedule and preview again. On a timeout,
retry with the original key. A saved rule can still miss a launch. Check the
attempt outcome before following its Run. See the [MCP examples](/administration/mcp-and-secrets).

## Related pages

- [Project platform agents](/administration/project-platform-agents)
- [Run history and Run workspace](/product-tour/run-history-and-workbench)
- [Deployment](/operations/deployment)
