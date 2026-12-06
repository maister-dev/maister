---
title: "Execution hosts"
description: "Configure an assigned supervisor, its MCP cache, and the route back to the web service."
---

An execution host is the supervisor boundary that owns ACP sessions, agent
processes, and execution workspaces. The web service routes commands through a
durable host identity and Run assignment contract; a URL or filesystem path
alone never establishes ownership.

## Current topology

A default installation runs the web service and one trusted supervisor on the
same machine. Operators can also map a supervisor key to a private remote
endpoint. The web service sends commands to the host recorded in the Run
assignment. Each host needs the repository and workspace storage required by the
Runs it accepts.

The host contract provides:

- durable host identity across supervisor restarts;
- increasing assignment epochs and stale-driver fencing;
- a durable command ledger and idempotent host receipts;
- opaque workspace handles for normal session operations;
- attributable sessions and node attempts tied to each assignment;
- durable event replay across reconnects and restarts;
- runtime content addressed through opaque object references.

## Enrolled supervisors

In an installation with enrollment enabled, open **Settings → Execution hosts**
and give the operator the headless enrollment command and its short-lived
invitation. Use a verified supervisor release and preserve its state across
upgrades. The host connects outbound over port 443, preferring WSS. A proxy
that blocks Upgrade can still carry authenticated HTTPS long polling.
Each additional enrolled supervisor uses the same command. Enrollment requires
no per-host setting or restart on the web service.

The inventory shows the active transport and its limitations, software build,
execution backend, environments, and occupied and total slots. An offline host
retains its last observed metadata. Approve repository access in the project’s
execution host settings. A personal host also needs an offer from its owner.
Git and runner credentials stay with the workload account. Choose **Any
eligible supervisor** for new project Runs or choose a particular supervisor.
Work can wait for repository verification or a free slot. After placement,
the Run and its workspace retain the same owner. A connected supervisor needs
current repository, runner and transport readiness for that project to take
queued work.

## Event delivery and lag

The supervisor writes events to durable storage before delivering them. The web
service accepts bounded batches and acknowledges committed progress, so
interrupted delivery replays without data loss. A slow subscriber pauses and
catches up from stored events when its connection drains again; slow consumption
does not trigger a disconnect.

Host-to-web delivery and downstream processing into transcript, artifact, and
usage views can lag at separate rates. Stream diagnostics separate measurable
backlog from unknown or stale data. A live connection proves an open stream and
does not prove that the displayed Run state is up to date. Inspect logs on both
services when progress stops.

The sidebar reads runner readiness from a cached diagnostics snapshot.
Operations that record runner readiness or require current launch evidence
request fresh diagnostics from the host. If MAIster refuses a launch while the
sidebar still shows **Ready**, inspect the launch refusal reason on the selected
supervisor.

## When the host pauses work

When the web service falls behind on acknowledging events, the supervisor can
pause event producers and refuse new work. A long pause can checkpoint an active
session for later continuation. Retained, acknowledged history differs from
undelivered backlog; a long conversation does not mean the web service is
behind.

Open **Settings → Execution host** to inspect the pressure state, duration,
backlog, and **Refusing new work** reason. That reason distinguishes storage
limits, unacknowledged backlog limits, retained backlog limits, and control
reserve limits. Check web ingestion, Postgres availability, supervisor logs, and
free disk space before raising capacity limits.

![Execution host diagnostics screen showing registered hosts, event streams, and projection consumers](/assets/screens/en/execution-hosts.png)

- A Flow node paused for host pressure shows the reason and defaults to
  **Resume as-is**. MAIster attempts automatic resume once the host admits work
  again and capacity allows. Stop and restart controls remain available.
  Ordinary human decisions still wait for a person and never auto-resolve this
  way.
- Platform-agent work can park for later continuation. New Flow and agent Runs
  wait while the host refuses admission.
- A scratch dialog displays a host-paused notice. Follow its send or recovery
  action after the host recovers; queued messages follow the
  [delivery and recovery rules](/guides/message-a-running-agent).
- A permission answer can stay saved with delivery pending. Retry that same
  answer once the host catches up, because the agent may not have received it
  yet.

Do not delete runtime state to clear a host pause. If the queue fails to drain
or a Flow stays paused after recovery, keep the Run ID, refusal reason, host
diagnostics, and web and supervisor logs for investigation.

## Preserve state during upgrades

Back up Postgres, the supervisor's durable state and runtime content, and
repository/worktree storage together. Keeping the worktree without the database,
or the database without the worktree, leaves a Run incomplete. Keep the host
identity stable across service restarts, and never clear supervisor state to fix
a stalled stream. Use the reported recovery action and retain diagnostics as
described in [Troubleshooting](/operations/troubleshooting).

## Route a Run to a remote supervisor

1. Give each supervisor a stable `MAISTER_EXECUTION_HOST_KEY` and private
   persistent state. Confirm its key in `GET /health`. Set
   `MAISTER_WORKSPACE_REPOSITORIES` to the approved project sources and give the
   supervisor Git access so it prepares its own checkouts and workspaces.
2. On the web service, set `MAISTER_SUPERVISOR_URL` and
   `MAISTER_SELECTED_EXECUTION_HOST_KEY` for the primary supervisor. Configure a
   second trusted endpoint with `MAISTER_ADDITIONAL_EXECUTION_HOSTS`. Protect
   the listener on a private network or behind an authenticated tunnel. From the
   board, you can select any supervisor eligible for that project.
3. On the web service and each supervisor running the scoped MAIster MCP facade,
   set the same reachable `MAISTER_API_BASE_URL`. The supervisor executes its
   local facade binary for scoped operations such as asking a human. Keep the
   original supervisor state and workspace so checkpointed sessions can resume.

When a Flow requires strict tools and MCP controls or read-only execution,
MAIster checks runner evidence on the selected supervisor. Versioned Flow
sessions open private adapter configuration directories. For Claude, the
supervisor links the operator-managed `.credentials.json` file; user settings,
memory, plugins, and skills stay outside that directory. Bundle required skills
in packages and configure execution credentials on every eligible host.
Antigravity CLI (`agy`) does not yet support host-owned packaged skill
isolation; sessions targeting `agy` with host-isolated packaged skills are
refused with a precondition error.

To restrict host selection to specific projects, set
`MAISTER_SELECTED_EXECUTION_HOST_PROJECT_IDS` to a JSON array of project IDs on
the web service. You can also control the primary supervisor's capacity and
draining state on the web service with
`MAISTER_SELECTED_EXECUTION_HOST_MAX_CONCURRENT_RUNS` and
`MAISTER_SELECTED_EXECUTION_HOST_DRAIN=1`.

The static direct transport supports one primary supervisor plus one additional
supervisor. Give each direct supervisor its own `MAISTER_WORKSPACE_REPOSITORIES` map
(on the supervisor host) and register the additional host via
`MAISTER_ADDITIONAL_EXECUTION_HOSTS` (on the web service):

```json
// Supervisor environment: MAISTER_WORKSPACE_REPOSITORIES
{
  "proj_payments": {
    "remoteUrl": "git@github.com:org/payments.git",
    "defaultBranch": "main"
  }
}
```

```json
// Web service environment: MAISTER_ADDITIONAL_EXECUTION_HOSTS
[
  {
    "url": "https://supervisor-eu.internal:7777",
    "hostKey": "eh_eu_worker_01",
    "displayName": "EU build host",
    "projectIds": ["proj_payments"],
    "maxConcurrentRuns": 4,
    "draining": false
  }
]
```

Set `draining` to `true` and reload the web service to stop assigning new work
to that host while existing Runs finish. Keep the endpoint configured while it
still owns existing Runs. After an outage, restore network access, the original
supervisor state, and its worktrees so the web service can reconcile pending
operations.

### Separate model keys and agent subscriptions per host

Each execution host spawns its own coding-agent adapters and resolves
`env:NAME` references and CLI logins locally. As a result, separate connected
supervisors can run with different model API keys, different agent
subscriptions, different outbound network access, or separate hardware pools—for
example, one supervisor bound to a team's Claude/Codex account for internal
repositories and a second supervisor with isolated API keys for another project
perimeter. Ensure every runner profile you expect to launch on a host has its
binary and credentials present on that host.

## Prepare the selected MCP servers

HTTP MCP connections originate on the assigned execution host. Verify its DNS,
outbound network access, and server-specific environment bindings. For npm/stdio
servers, review the exact distribution in Flow Studio and copy the descriptor
SHA-256 from the preview to `MAISTER_MCP_ALLOWED_DIGESTS` on every eligible
host. Keep `MAISTER_MCP_CACHE_DIR` on persistent, host-owned storage writable by
the supervisor. On first use, the host validates the exact tarball and
executable; on reuse, it rechecks cached bytes and active approval. A fresh host
needs registry access for its first install.

If preparation fails, inspect the host key, assignment epoch, command ID, and
digest in the supervisor receipt. Verify the configured source, supported
runtime, and host approval before retrying. Bind per-server secrets with
`env:MAISTER_MCP_SECRET_<NAME>` on the selected MCP server. See
[Package sources and versions](/guides/package-sources-and-versions) for the
import and adoption workflow.
