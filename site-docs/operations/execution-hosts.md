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

## Connect an execution host

1. [Verify and install the CLI](#install-the-verified-cli) for your OS and architecture. Personal browser authorization requires a compatible Web release and CLI. An instance administrator enables **Personal host registration** under **Settings → Execution hosts**. An active member or administrator can then connect a personal computer without a per-computer invitation.
2. Open a terminal on the computer and run the command against the HTTPS address you use for MAIster.

   ```bash
   maister-supervisor start --web https://maister.example.com
   ```

   Your OS may ask for permission to start the installed services. Where automatic browser opening is available, MAIster opens the default browser in your desktop session. If a window does not open, visit the verification address shown in the terminal and enter the code. You can do this on another device.
3. Sign in if needed. Check the instance, account, computer name, platform, fingerprint and matching confirmation code. Select **Connect computer**. Only approve a request you started. The CLI waits for an authenticated connection. The computer appears under **Personal execution hosts** and can be offered to a project. Project or repository access still requires separate approval.
4. For a personal host, open **Settings → Personal execution hosts** in the left rail. Select your host and project, then choose **Offer to project**. The project administrator opens **Settings → Execution hosts** on the project board, verifies the repository and tracked branch and selects **Approve repository access**. You can use **Refresh status** in your personal host list to see when the supervisor confirms the repository.
5. **Connected to Web** confirms the connection. To run project work, the host operator must also configure [Git and the runner](#workload). In the project's execution host settings, the project administrator selects the runner, confirms the provider request beside this host and selects **Check runner**. Wait for **Ready to run this project with the selected runner**. MAIster verifies model access, the approved Git branch and outbound access from the installed MCP façade to Web.
6. On the board, choose **Launch** on a new task or **Run again** on a previous task. In **Supervisor**, select this host by name, then choose **Launch**. A pinned launch waits for that host if readiness or capacity changes.
7. Check the assigned supervisor and host ID in the launch dialog. Choose **Open Run** and verify the result. Record the Run ID, assigned host ID and result. Compare the assigned host ID with `hostId` in `maister-supervisor status`.

If the host is connected but the binding is still pending, the project administrator should verify that approval covers the displayed source. If the host has disconnected, the host operator runs the start command shown in **Personal execution hosts** or the invitation panel. If live updates stop, the project administrator selects **Reload execution hosts** in the project settings. The board updates the wait reason while it verifies the source. If a runner check is active, wait for it to finish. During cooldown, retry at the time shown. If Git fails, fix access to the exact approved branch under the workload identity. If runner access fails, the workload operator fixes the adapter or provider credentials. After a failed or interrupted check, the project administrator must run **Check runner** again, even if an earlier check passed.

If a browser request expires, is cancelled, or is rejected, start again from your computer. After a network interruption, repeat the same command and keep the connector state so it can recover a successful registration. If you see a different account, select **Wrong account?**, then **Cancel** and **Sign out**. Run the command again and sign in as the intended owner. If you reload after approval, the same browser session can show the result while the request is still available. Ask an instance administrator to revoke an unexpected registration.

### Connect with an administrator invitation

Use an invitation for an instance-managed host, a build without browser authorization or non-interactive setup. The instance administrator chooses a personal or shared owner and generates a single-use invitation in **Settings → Execution hosts**. Get the invitation through a private channel. On a current build, run:

```bash
maister-supervisor start --web https://maister.example.com --invitation
```

Paste the full invitation at the hidden prompt. Older builds use the start command without that flag. Use standard input with a secret store for scripts. Both workflows connect outbound using WSS or authenticated HTTPS long polling on port 443. The connector creates and keeps its private key locally. The workload account owns Git and provider access.

### Install the verified CLI

Use only a build approved for your OS and CPU. If your administrator has no approved build for this combination, stop before requesting an invitation. Obtain the archive, its SHA-256 file and signature, and the approved build ID from your release administrator. Obtain the trusted verification key independently. Verify the Ed25519 signature of the SHA-256 file and compare its digest with the archive before extracting the installer. In each example, `candidate` is the directory containing the single signed archive and its two verification files, `verified` is the extracted tree, and `trusted.pem` is the verification key.

### macOS

Use the matching Apple Silicon or Intel archive. Install a system Node.js build (24.15+ within 24.x, or 26.13+ within 26.x). The Node executable and its parent directories must be owned by root and protected against writes by other accounts. Use the actual protected Node path. The example uses `/opt/node/bin/node`. A user-managed Homebrew or nvm installation does not meet the ownership requirement.

```bash
sudo /opt/node/bin/node ./verified/deploy/maister-supervisor.mjs install-service \
  --release-dir ./candidate --verification-key ./trusted.pem --build-id BUILD_UUID
```

The installer creates the system launchd jobs and adds `/opt/maister-supervisor/bin` through `/etc/paths.d/maister-supervisor`. Open a new login shell and verify that `command -v maister-supervisor` prints `/opt/maister-supervisor/bin/maister-supervisor`. The command can request administrator permission in the terminal when it starts or stops them.

If installation stops during account creation, repeat the same verified install command. If the installer reports conflicting accounts, ask the system administrator to check the service identities before retrying.

### Linux

Use the archive for your architecture on a systemd host. Install a supported, root-owned Node.js executable on a protected system path. Use your actual Node path in the installation command.

```bash
sudo /opt/node/bin/node ./verified/deploy/maister-supervisor.mjs install-service \
  --release-dir ./candidate --verification-key ./trusted.pem --build-id BUILD_UUID
```

The installer adds the command, two systemd services, and their private workload socket. The command can request sudo permission in the terminal. The workload uses private temporary storage for runner checks.

### Windows

Use the native x64 or arm64 archive and a matching supported Node.js installation. Open an elevated PowerShell window for installation and service management.

```powershell
node .\verified\deploy\maister-supervisor.mjs install-service `
  --release-dir .\candidate --verification-key .\trusted.pem --build-id BUILD_UUID
```

The installer provisions the workload and connector as separate Windows services and adds the CLI to the machine path. Open a new regular terminal in your local desktop session for personal browser authorization and approve the Windows UAC prompt. For invitations, scripted starts and administrative commands, use an elevated terminal. Install Git for Windows system-wide with Bash at `%ProgramFiles%\Git\bin\bash.exe`. Put Git and any additional adapters on the machine path before starting the services. Run `maister-supervisor --help` for Windows commands. Use Bash scripts with a shebang for executable Flow assets. If only the workload started, run `maister-supervisor service stop`. The connector checks locally that work has finished without reconnecting to Web. To retry installation, stop the services first and keep the original service accounts. Windows currently declines work requiring a read-only checkout, protected context repositories or protected form answers for shell steps. Select a host that supports those protections for such tasks.

## Workload

Host assignment selects the machine that runs an agent. By default, coding
agents run with the workload account's access to processes, files and the
network. A successful runner check confirms readiness for that runner.

Open **Settings → Execution hosts** as an instance administrator and read the
**Execution isolation** status for the host. **Legacy execution only** means
the host supports the existing execution mode. **Isolation unavailable** shows
the current corrective action. A verified capability describes the host.
For each launch, check the selected **Supervisor** and the available execution
options in the [task launch dialog](/product-tour/tasks-and-runs#review-the-isolation-preview).

Administrators can review the platform ceiling, runner policy and project
restrictions in [Runners and models](/administration/runners-and-models#review-execution-isolation-restrictions).
Required isolation is unavailable for coding Runs on the installed supervisor.
An attempt to save `required: true` at the current revision returns HTTP 409
with `isolation_settings_unavailable` and leaves the policy unchanged. Keep a
Run paused when it requires this protection. For a launch with an unavailable
execution slot, use the action displayed for that slot.

If a dependency setup requires isolation, check the selected host and
the setup result before retrying. A missing reply can leave the original
operation pending. Wait for the host to confirm whether it started.
Running `setup.sh` yourself bypasses that check and can repeat an installation.

If a runner or MCP check requires isolation that the host cannot provide,
the check stops before launching a process. Review the selected host and
the current policy. An earlier successful check cannot authorize this launch.

The package includes the Claude and Codex ACP adapters. On macOS and Linux, the workload searches the verified Node directory and the packaged adapter directory first. On Windows, it runs the bundled adapters with the installed Node executable.

Provide Git access for the installed workload account. For an SSH remote, use a dedicated repository key and a trusted `known_hosts` entry. Put them under `.ssh` in the workload home. Use the default key filename for your key type, such as `id_ed25519`, or specify `IdentityFile` in that account's SSH configuration. Give the key only the repository access the project needs. Add write access if the Flow needs to publish changes.

| Platform | Workload identity | Workload home |
| --- | --- | --- |
| macOS | `_maisterworkload` | `/var/db/maister-supervisor-workload` |
| Linux | `maister-workload` | `/var/lib/maister-supervisor-workload` |
| Windows | `NT SERVICE\MAIsterWorkload` | `%ProgramData%\MAIster Supervisor Workload` |

On macOS and Linux, give the workload account ownership of the Git private files, with `0700` on `.ssh` and `0600` on the key. On Windows, create new files inside the existing protected workload directory so they inherit its service ACL. For Windows OpenSSH, set the private key owner to `NT SERVICE\MAIsterWorkload` and check its ACL with `icacls`. Keep the workload identity, Administrators and SYSTEM as the only principals with access.

For Claude with the Anthropic provider, provision the API key from your secret store. Place the single-line key in `anthropic-api-key` in the workload home. On macOS and Linux, the file must belong to the workload account and have mode `0600`. On Windows, create the file inside the protected workload directory and verify that it inherits the workload service ACL. The supervisor reads it when it starts a Claude process or checks that runner. Select the named Claude runner in project settings and use **Check runner** to verify model access. For other runners, follow their workload account authentication instructions. See [Runners and models](/administration/runners-and-models).

Credentials supplied directly to a runner can be read by that process. This
includes environment values and credential files placed within its permitted
read scope. Give each runner and host only the provider and repository
permissions needed for the assigned work.

## Repeat start, stop, and recover

- On macOS and Linux, approve the administrator prompt when managing services, pausing or resuming. On Windows, use an elevated PowerShell window.
- Run `maister-supervisor status` to check service, enrollment and connection. A connected host reports `projectReadiness` as `check_in_web`. Check the exact project and runner in project settings.
- Run the same `maister-supervisor start --web https://maister.example.com` command after stopping or rebooting. An enrolled host reuses its host identity and credential. With an active connection the command returns successfully without prompting.
- Use `maister-supervisor service stop` to stop the services and preserve enrollment and workload state. If active work or a runner check prevents a safe stop, admission stays paused. Let the work finish and retry the stop. A manual `maister-supervisor pause` survives a restart. Use `maister-supervisor resume` to accept work again. When upgrading, stop first and rerun `install-service` with the new signed candidate and `--upgrade`.
- On macOS and Linux, stop the services before moving Node. Rerun the verified `install-service` command for the same build using the new protected Node path.
- Ctrl-C cancels terminal input or waiting, including an open input pipe. If service startup already completed, the services keep running. Retry the same command after an interruption or network error. A committed enrollment can recover with its original key even when the invitation has expired. If the exchange never committed, enter the same invitation when prompted. If the format is invalid, paste the complete invitation again. If Web reports `invitation_already_used`, ask the instance administrator for a fresh invitation and repeat the start command. For an identity conflict, preserve the local state and ask the administrator to check the existing host. If Web confirms an unused invitation has expired or been cancelled, ask the instance administrator for a replacement. For a revoked host or a different Web origin, ask the administrator to check the existing registration before changing anything.

For automation, send the invitation on standard input through your secret store. These examples use a restricted temporary file containing just the invitation. Remove the file using your secret store cleanup after the command finishes.

```bash
maister-supervisor start --web https://maister.example.com --invitation-stdin < "$invitation_file"
```

```powershell
Get-Content -LiteralPath $invitationFile -Raw |
  maister-supervisor start --web https://maister.example.com --invitation-stdin
```

The installed launcher leaves standard input unread when the existing credential is enough. For the transport, credential and assignment contracts, see the [engineering reference](https://github.com/maister-dev/maister/blob/master/docs/supervisor.md#installed-onboarding).

### Recover a scope held pending proof

Open the affected Run and check **Overview → Execution isolation** in the
[Run inspector](/product-tour/run-history-and-workbench#check-execution-isolation-evidence).
**Scope held pending proof** means the assigned supervisor still needs to
confirm retirement. Keep the assigned host's state and workspace in place.
For active work, use the Run's **Stop** control when available. If the assigned
host is disconnected, reconnect it using the same Web origin and existing
enrollment, then reload the Run to check the evidence again.

Wait for **Scope retirement verified** before treating the scope as retired.
Keep the Run ID, assigned host ID and visible reason if the hold persists.
Preserve the supervisor's logs and follow
[Troubleshooting](/operations/troubleshooting) to investigate the original host.
Leave the held workspace and its capacity assigned while verification is pending.

### Recover an assigned agent after a question

An assigned agent can pause for human input. MAIster offers the question once
the owning supervisor confirms the checkpoint and retires the previous process.
Keep that host, session and working copy intact. Resume checks the original
session, current permissions, workspace contents and available capacity.
A saved answer can wait in the queue without starting a second Run.

If resume is blocked, inspect the reason in **Inbox** or on the Run. Reconnect
the original host or restore the required access before retrying. Preserve
local edits before confirming a new attempt, when available. For a
[return for corrections](/guides/review-and-promote), the owning supervisor
must verify the exact starting point. A changed or unreadable workspace can
block the handoff.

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

Include each supervisor's entire state directory with its write-ahead log and the connector identity in the coordinated backup. **Older supervisor binaries cannot reopen the upgraded state.**

1. Drain active work and stop all older Web processes that write data.
2. Apply all migrations from the new release with `pnpm --filter maister-web db:migrate`. Complete the [Web upgrade](/operations/deployment) on all replicas before accepting new work.
3. Upgrade each host's workload and connector together. Check the connection and project readiness.

Older workspaces without a recorded root identity still support text and runtime-object uploads. To send `file_path` references, finish active work, release the workspace and adopt a fresh one. Hosts limited to a single transfer window reject requests over 8 MiB and unsupported remote file references while existing Runs continue.

## Run a project through an outbound connection

[Register the repository](/guides/register-a-project) on a host with Git access. Web can manage the project without mounting its files. Check the project grant, the host's confirmation of the source and runner readiness. A connected host can still lack a required operation or tool.

Choose an eligible host or use automatic placement. A pinned launch waits for its selected host when that host is unavailable. Keep the host's state and workspace intact during an interruption. Reconnect the original host and check the operation result before trying again. An existing Run keeps its owner across WebSocket and HTTPS polling reconnects.

## Route a Run to a remote supervisor

The following settings apply to a supervisor reachable through a direct endpoint.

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

## File transfers and Structured Ask capabilities

Enrolled supervisors transfer runtime objects and Scratch attachments up to 25 MiB in sequential windows of at most 8 MiB over WSS and HTTPS long polling. Control commands, heartbeats and cancellation stay responsive during uploads.

If you use nginx in front of Web, set both transfer routes to `8m` and disable buffering. The example from `deploy/maister-web.nginx.conf` reserves `101m` for the two multipart Scratch launch and message routes. Keep the default body limits for other `/api/scratch-runs/*` routes.

```nginx
location ^~ /api/execution-host/v1/transfers/ {
    proxy_pass http://127.0.0.1:3000;
    proxy_http_version 1.1;
    proxy_set_header Host $host;
    proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
    proxy_set_header X-Forwarded-Proto $scheme;
    proxy_set_header Connection "";
    proxy_request_buffering off;
    proxy_buffering off;
    proxy_cache off;
    proxy_read_timeout 20s;
    client_body_timeout 15s;
    client_max_body_size 8m;
}

location ^~ /api/execution-host/v1/project-transfers/ {
    proxy_pass http://127.0.0.1:3000;
    proxy_http_version 1.1;
    proxy_set_header Host $host;
    proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
    proxy_set_header X-Forwarded-Proto $scheme;
    proxy_set_header Connection "";
    proxy_request_buffering off;
    proxy_buffering off;
    proxy_cache off;
    proxy_read_timeout 20s;
    client_body_timeout 15s;
    client_max_body_size 8m;
}

location = /api/scratch-runs {
    proxy_pass http://127.0.0.1:3000;
    proxy_http_version 1.1;
    proxy_set_header Host $host;
    proxy_set_header X-Real-IP $remote_addr;
    proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
    proxy_set_header X-Forwarded-Proto $scheme;
    proxy_set_header Connection "";
    proxy_request_buffering off;
    proxy_buffering off;
    proxy_cache off;
    proxy_read_timeout 3600s;
    client_max_body_size 101m;
}

location ~ ^/api/scratch-runs/[^/]+/messages$ {
    proxy_pass http://127.0.0.1:3000;
    proxy_http_version 1.1;
    proxy_set_header Host $host;
    proxy_set_header X-Real-IP $remote_addr;
    proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
    proxy_set_header X-Forwarded-Proto $scheme;
    proxy_set_header Connection "";
    proxy_request_buffering off;
    proxy_buffering off;
    proxy_cache off;
    proxy_read_timeout 3600s;
    client_max_body_size 101m;
}
```

To enable AI Structured Ask file replies, set `MAISTER_STRUCTURED_ASK_FILE_RUNNERS` on the workload service to a comma-separated list of 1–20 unique `adapter:model` pairs. Leave this variable unset on the connector.

- On Linux and macOS, store the setting in `/etc/maister-supervisor/workload.env`.
- On Windows, set the variable in the environment of the `MAIsterWorkload` service. An interactive PowerShell session does not configure the service.

Run `maister-supervisor service stop`, then `maister-supervisor start --web https://maister.example.com` with your Web address. On macOS this refreshes the launchd configuration. A malformed list produces a warning and disables file replies. Plain Scratch uploads, artifact publication and CLI/check form bindings work on capable hosts without this setting.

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

## Run operational agents and company specialists on remote hosts

Authorized remote supervisors execute project operational agents (`none`,
explicit-ref `repo_read`, and dedicated-branch `worktree` with optional sibling
context repositories) and company specialists or coordinator Flows without
requiring a repository checkout, toolchain, or workload credentials on Web.

- **Operating system support:** Repository-free (`none`) and dedicated-branch
  `worktree` operational agents run on every supported supervisor platform.
  Read-only repository execution (`repo_read`) requires OS read-only process
  isolation (`sandbox-exec` on macOS or `bwrap` on Linux); Windows and Linux
  hosts without `bwrap` refuse `repo_read` explicitly while still serving `none`
  and `worktree` workloads.
- **Integrity storage and limits:** The supervisor captures and verifies
  workspace integrity locally inside a private `0700` directory owned by the
  workload service account (inaccessible to the connector process and outside
  agent workspaces). Configure integrity size, entry, and duration limits only
  on Web under **Settings → Workspace integrity checks** (or
  `MAISTER_WORKSPACE_INTEGRITY_*` in Web's environment); never set those
  variables on supervisor or connector units.
- **Company host authorization and placement:** In **Settings → Execution host**,
  an administrator with company host-management authority can grant or revoke
  enrolled remote hosts under **Company execution host grants** and set the
  default company host or automatic placement under **Company placement
  preferences** without binding any project. Personal hosts require an active
  offer from their owner in **Settings → Personal execution hosts** before an
  administrator can authorize them for the company.
- **Stand-connector routing:** Configured stand operations (`observe`, `logs`,
  `verify`, and approved `restart`) remain routed through the direct connector
  owning each target stand, independent of which remote host runs the company
  specialist or coordinator Flow. See
  [Operational agents](/guides/operational-agents) and
  [Stand maintenance](/guides/stand-maintenance).

## Private project agent conversations on Linux

Private project agent conversations require a signed Linux supervisor running in
local-direct mode with verified Claude isolation. Enrolled `--workload-socket`
services, relays, macOS, and Windows cannot serve private conversation turns
(authorized work history remains browsable without this setup).

### Prerequisites

- A signed Linux release running the supervisor in local-direct mode under a
  non-root service account.
- `/usr/bin/python3` and `/usr/bin/bwrap` (with nested user namespaces disabled
  for the sandbox), plus the packaged native helpers and `claude-agent-acp` on
  the supervisor `PATH`.
- `ANTHROPIC_API_KEY` supplied through the private service environment for both
  the supervisor service and the probe. Leave `MAISTER_ADAPTER_BINARY_CLAUDE`
  unset so the launcher uses the packaged Claude adapter and SDK, and keep
  credentials out of runner files, policy files, command arguments, and logs.

### Configure systemd cgroup delegation

Add a systemd drop-in for the local-direct supervisor service with
`DelegateSubgroup` support:

```ini
[Service]
Delegate=cpu memory pids
DelegateSubgroup=supervisor
```

Keep supervisor processes inside `supervisor/`, leave the unit root empty with
`+cpu +memory +pids` enabled in its `cgroup.subtree_control`, and create the
sibling `workloads/` cgroup owned by the service user with `+cpu +memory +pids`
enabled in its own `cgroup.subtree_control`. Verify on every boot that
`workloads/cgroup.procs` is empty and writable from the service namespace.
Containers using Docker `--cgroupns=private` can hide that sibling group and
cannot satisfy the isolation check.

### Run the conversation isolation probe

1. Start the local-direct supervisor first so its host database exists.
2. From the extracted release root, run `smoke-acp-adapter.mjs --conversation`
   using the supervisor's Node runtime, the same non-root service identity and
   delegated cgroup context, the same `MAISTER_RUNTIME_ROOT` and host-state
   directory, and `MAISTER_ADAPTER_SMOKE_CACHE_PATH` pointing to the service's
   absolute smoke cache file.
3. Pass the exact Claude/Anthropic runner JSON (`--runner`) and effective
   isolation policy JSON (`--conversation`) requiring default Claude
   permissions, workspace `none`, `allowlist` network with only
   `anthropic-api`, no tool/MCP/filesystem grants, at least 10 CPU millicores,
   and a timeout of at most 300,000 ms:

```bash
node supervisor/dist/smoke-acp-adapter.mjs \
  --cache "${MAISTER_ADAPTER_SMOKE_CACHE_PATH:?Set the installed service cache path}" \
  --runner /path/to/runner.json \
  --conversation /path/to/effective-isolation-policy.json claude
```

4. Confirm exit code `0` and `status: ok`, then restart the direct supervisor
   (or refresh diagnostics via `GET /diagnostics?refresh=1`) so the fresh
   conversation evidence is observed before sending the first turn.

### Renewal and failure signals

- Repeat the probe after changing the supervisor release, runner, model, or
  effective isolation policy, and before the seven-day proof expiry.
- If the proof is missing, expired, or incompatible with the current host
  identity, release, runner, or policy, MAIster keeps private conversation
  admission closed while keeping authorized work history readable.
