[← Configuration](configuration.md) · [Back to README](../README.md)

> A/B stabilization is in progress. The [runtime floor, resource budgets and host-process wiring](configuration.md#ab-runtime-and-deployment-qualification-designed) are Designed until their validation gates pass. The [qualification topology](system-analytics/test-infrastructure.md#ab-stabilization-test-lanes-designed) defines executable evidence; earlier aggregate pass counts do not qualify this release.

# Supervisor Daemon

See [ACP context handling](system-analytics/acp-context.md) for
compaction negotiation and typed terminal prompt limits.

The supervisor is a second Node process that owns the lifecycle of agent
processes. Implemented adapters are `claude-agent-acp` and `codex-acp`;
ADR-084/ADR-085/ADR-239 add `gemini --acp`, `opencode acp`, `mimo acp`, and
`agy acp` as readiness-gated code-owned ACP adapter families. It speaks **HTTP + SSE** to
the web tier and **ACP JSON-RPC over stdio** to its spawned adapter children.
The current contract includes spawn, asynchronous prompt admission, structured
ACP event parsing, permission HITL, checkpoint, resume, heartbeat promotion,
and canonical cost facts.

**ADR-136 non-expansion:** task-bound `agent_question` clarification is a web
and Postgres handoff. V1 adds no ACP method, notification, input delivery, or
resume behavior to this supervisor contract.

```
                     ┌─────────────────────┐                ┌──────────────────────────┐
  web/                │  web/lib/           │   HTTP+SSE     │  supervisor/ (Fastify)   │
   - app/api/runs     │  supervisor-client  │ ─────────────▶ │   GET /health             │
   - app shell        │  (server-only)      │                │   POST/DELETE /sessions  │
   - lib/reconcile    │  (server-only)      │ ◀─── SSE ───── │   GET /sessions/:id/stream
                      └─────────────────────┘                │   GET /sessions          │
                                                              │   POST .../checkpoint    │
                                                              │   POST .../input          │
                                                              └────────────┬─────────────┘
                                                                           │ child_process.spawn
                                                                           ▼
                                                ┌───────────────────────────────────────────┐
                                                │ claude-agent-acp / codex-acp              │
                                                │ gemini --acp / opencode / mimo / agy acp  │
                                                │  cwd = worktreePath                       │
                                                │  stdio: pipe/pipe/inherit                 │
                                                └───────────────────────────────────────────┘
                                                                           │ stdout JSONL
                                                                           ▼
                              private <hostSessionId>.log (host diagnostics)
                              state.sqlite outbox (durable host events)
```

## Why a separate process

Agent processes can run for tens of minutes. Holding them inside Next.js
makes every HMR reload (dev) and every Next.js restart (prod) kill live
runs. The supervisor isolates that failure mode. The two processes share
the HTTP+SSE wire. Stage B removes the runtime-data filesystem dependency:
browser replay, transcripts, costs, artifacts, and prompt completion read
manager-owned Postgres state. The legacy repository path still uses Web-side
Git under ADR-023. Stage C can prepare and execute a project Run on a selected
supervisor, serve its retained Review diff, and perform Git and disposal
operations on that owner. Hosts serving `/v1/workspaces/{id}/sync` advertise
`workspaceSyncResolver: 1` in an addressed `/capabilities` response when they
support preparing and settling a conflict on the retained checkout. Hosts
supporting host-authoritative AI file output verification (`POST /v1/workspaces/{id}/output-verifications`,
`verifyWorkspaceOutputs`, and `sealMode: "report_all"` revision sealing)
advertise `workspaceOutputVerification: 1` (`session.output-verification.v1`) —
see [AI output verification](system-analytics/ai-output-verification.md). Placement,
retention and upgrade requirements are in [execution host analytics](system-analytics/execution-hosts.md).

The architectural decision and its trade-offs live in
[`ARCHITECTURE.md`](../.ai-factory/ARCHITECTURE.md). The ACP spike findings
(package versions, cross-process resume cost) live in
root `CLAUDE.md` §ACP Spike Findings (historical doc removed).

## Versioned supervisor artifacts

Build on the target OS and architecture with the workspace's supported Node runtime and locked dependencies. Use a C compiler for the macOS and Linux bootstrap. The Windows helper uses Go 1.24 or newer with CGO disabled. Check out the reviewed `supervisor-v<semver>` tag. The packaging command derives the release and full commit from that tag and requires a clean checkout at the same commit.

```sh
pnpm --filter @maister/supervisor package:release \
  --tag "$SUPERVISOR_RELEASE_TAG" \
  --output-dir "$SUPERVISOR_RELEASE_DIR" --signing-key-file "$SUPERVISOR_SIGNING_KEY_FILE"
```

The packaging command writes the archive, SHA-256 checksum and Ed25519 signature into a directory named for the build ID. CI qualification builds can supply `--release` and `--revision` explicitly. Publication remains an operator step. Verify the signature of the checksum with the separately trusted release key, then compare the checksum with the downloaded archive before extraction. The tree contains the Node entry point, its MCP stdio façade and their runtime dependencies. From any working directory, run `node /path/to/install/supervisor/dist/main.js --release-info` to read the embedded release, build ID, source revision, target and execution backend. During a normal installed launch, the supervisor uses the embedded release as its existing HTTP API version.

Package a supervisor-only OCI image from the signed Linux archive. Select a Buildx builder that supports the OCI exporter with `BUILDX_BUILDER`.

```sh
pnpm --filter @maister/supervisor package:release-oci \
  --archive "$SUPERVISOR_ARCHIVE" --verification-key "$SUPERVISOR_VERIFICATION_KEY_FILE" \
  --signing-key-file "$SUPERVISOR_SIGNING_KEY_FILE" --output-dir "$SUPERVISOR_OCI_RELEASE_DIR"
```

The [release Dockerfile](../deploy/maister-supervisor.release.Dockerfile) verifies the archive signature, digest and platform before installing it. The command produces an OCI tar and a signed `oci-release.json` with its image digest, tar checksum, originating archive checksum and embedded build. Verify the receipt with the trusted release key and compare the tar checksum before importing. Confirm the registry digest against the receipt before offering it for installation. The supervisor runtime root is `/var/lib/maister`.

On a systemd host, `/opt` and any existing Supervisor release directories must be root-owned, with write access restricted to root. The installer applies restricted modes when creating the release tree, including on filesystems with default ACLs.

Configure the connector's `HTTPS_PROXY`, `NO_PROXY` or `NODE_EXTRA_CA_CERTS` in `/etc/maister-supervisor/connector.env` as `NAME=value` lines. The connector unit and enrollment launcher use that configuration under the connector account. Use file mode `0600` for a proxy URL containing credentials. The CA bundle must be readable by the connector account.

To upgrade a systemd installation, pause admission and confirm that the workload has finished or been safely parked. Stop the services with `maister-supervisor service stop`, then run the existing install command with `--upgrade` and the new signed candidate. The installer refuses to replace a build while any of its units are active and switches the `current` link atomically. Start the services, verify the observed build and resume admission. The workload store and connector state directories stay in place.

The current Unix and Windows installers require `connectorStateReader: 2` in a signed replacement build. This applies even when the services have stopped. The installer can check compatibility without opening the protected connector store. Earlier installers cannot enforce this rule. Use a compatible build for rollback and preserve the identity directory.

### Installed onboarding

On a compatible install, `maister-supervisor start --web <origin>` checks the workload store and searches for a saved connector credential. For a personal first start with instance policy enabled, the connector creates a local Ed25519 key and persists its signed authorization attempt. The browser shows the instance, account, terminal confirmation code and public key fingerprint. After explicit approval the connector proves possession of its saved key again before Web creates the personal host. The terminal reports registration once the connector saves the credential, then waits for an authenticated connection using the existing delivery lease protocol.

The trusted desktop parent handles automatic presentation when it can verify the peer. POSIX uses the original console user and Windows uses the original medium-integrity desktop. The privileged service controller remains separate. When no safe opener is available, use the fixed verification URL and terminal code. The private key stays with the connector. The workload account keeps Git and runner credentials. Retries recover the exact active receipt. A completed lease grants no project access.

For an administrator-issued invitation, run `maister-supervisor start --web <origin> --invitation` or use `--invitation-stdin` with a controlled input stream. Older launchers use the bare command for their invitation prompt. The installed native launcher passes the invitation across its protected local boundary. Keep invitations out of arguments and service configuration.

Web verifies possession of the connector key, the origin and the workload store. One Postgres transaction binds the invitation, stable host, credential generation and workload store. The connector saves its private key and a pending attempt before exchange. If the response is lost after Web commits, it requests a new recovery challenge and proves the original key, attempt, origin and store. Web returns the existing receipt while that credential remains active. Retry retains the same inventory row. Workload SQLite contains the workload store ID and receipts. The connector key lives in its separate state directory.

The connector opens outbound TLS to Web on port 443. WSS carries the control and delivery frames. For a compatible Upgrade refusal, authenticated HTTPS long polling carries them under the same lease. A bounded local status witness matches the active connector process and boot with the enrolled store and current workload boot. Inspect the redacted connection state with `maister-supervisor status`.

| Platform | Service and native boundary | Private persistent state |
| --- | --- | --- |
| Linux | systemd starts separate `maister-workload` and `maister-connector` processes. Socket activation passes a listening descriptor to the workload. The connector owns the mode `0600` Unix socket. A private writable temporary directory supports runner checks while `ProtectSystem=strict` remains enabled. Retained sessions are fenced by process group and boot witnesses. | `/var/lib/maister-supervisor-workload` and `/var/lib/maister-supervisor-connector`. |
| macOS | launchd starts two system jobs. A privileged bootstrap binds a mode `0600` Unix socket for `_maisterconnector`, passes the descriptor and drops to `_maisterworkload` before Node executes. Process-group and boot witnesses fence retained sessions. | `/var/db/maister-supervisor-workload` and `/var/db/maister-supervisor-connector`. |
| Windows | SCM starts `NT SERVICE\MAIsterWorkload` and `NT SERVICE\MAIsterConnector`. Native relays accept local connections on exclusive named pipes with service SID and process checks. Job Objects own the service process tree and provide durable session retirement witnesses. | Service-specific DACLs protect the two MAIster state directories under ProgramData. Admin-owned Program Files contains verified release code and the pinned Node runtime. |

On macOS both launchd jobs use umask `0077`. Installation and start copy the allowed TLS and proxy settings from `/etc/maister-supervisor/connector.env` to the root-owned `/opt/maister-supervisor/connector-tls.env` with mode `0640` and connector group access. The plist references the file and contains no proxy credentials.

The POSIX workload search path starts with the directory of the verified Node executable and the release’s adapter binaries. The connector keeps its own search path. The installed CLI obtains administrator authorization for pause, resume, key rotation, unpairing and slot changes under the same installation lock as start and stop.

For a stopped POSIX installation, repeating the same verified build with a different protected Node executable regenerates the path pin, CLI wrapper and service definitions. The macOS installer reserves an unused numeric ID and two record UUIDs in a root-only file before creating directory records. Retry completes only missing attributes with matching UUIDs and IDs. Conflicts require administrator inspection.

Windows services use a pinned Node path and a controlled search path. The launcher verifies service identities and the effective access to state before replacing it. Windows setup accepts an existing service only when it is stopped and its execution account and own-process type match. Workspace receipts bind the `win32` namespace and 32-digit hexadecimal boot identifier to the Job ownership token. On the same boot, query the recorded Job for retirement. A changed valid boot proves retirement. Missing or malformed ownership evidence keeps the receipt uncertain.

For a personal start from a regular terminal on the active Windows console, the operator authorizes the service controller through UAC. The one-use local pipe verifies the linked desktop and controller identities. The browser opens from the original medium-integrity desktop. A directly elevated start displays the manual verification URL and code. Windows invitation and administrative commands still use an elevated terminal. See [ADR-244](decisions/adr-244.md) for the native release gates.

If only the Windows workload is running, `service stop` starts the broker under its connector identity and persists the admission pause with outbound reconnection disabled during drain. It requires the normal held-slot and workload checks before stopping services.

The Windows relay waits for its backend pipe only while the service child is alive and within its startup deadline. A wrong peer or an access error fails the connection. Git for Windows supplies `%ProgramFiles%\Git\bin\bash.exe` for Flow shell commands. Without it the workload withholds shell execution. Git paths use native separators during physical checkout, HEAD and index verification. The manifest records executable intent for sealed scripts. Windows validates the read-only files and their digests and uses Bash for scripts. POSIX also validates execute bits. The `workspace.protected-inputs.v1` capability requires the native sandbox on macOS or bubblewrap on Linux. Windows omits it. Placement excludes hosts missing protections required by read-only checkouts, context repositories and shell-step form answers.

The workload coalesces identical in-process runner checks. Each profile has its own cross-process lock. Only short cache mutations hold the shared SQLite lock, so another profile can make its provider request concurrently. Shutdown cancels active checks and waits for cleanup. SQLite v27 enforces a non-null text token for Windows Job ownership and upgrades affected v26 tables under a transaction.

The workload handles Git over its own account. A personal host owner offers the host to a project before an administrator approves its repository and tracked ref. Web sends the current grant to the connector, which installs it on the workload and returns a lease-scoped acknowledgment. With that grant in place, a project administrator can select **Check runner** in project settings and explicitly approve a short provider request. The Web gateway that owns the lease revalidates actor, grant, runner revision and claim, then sends the runner descriptor over the authenticated channel and private IPC. PostgreSQL stores the scoped IDs and claim or digest, and the workload keeps the model response local. Web invalidates the previous scoped result at claim. A failed or interrupted check blocks reuse of an older workload success for the matching profile until the next successful check. The check preserves other runner evidence and records the approved profile digest in the workload smoke cache. The managed workload can feed a private `anthropic-api-key` file into the Claude child process without sending it to Web or the connector.

Project readiness requires current evidence for the granted revision, effective operations and selected runner, plus successful Git source and authenticated HTTPS MCP façade checks. Connection alone is insufficient. The scheduler applies those same witnesses when admitting a pinned Run. The launch remains addressed to the selected host while queued. Web records the actual host and assignment epoch, and the workload records its command and result under that assignment.

A fresh lease must match the connector's exclusively held generation lock as well as the current workload identity. A recycled PID cannot prove this. On success, start and status return `projectReadiness=check_in_web` and actor-specific steps. The connector has no authority to inspect an arbitrary project's grant.

Use `maister-supervisor service stop` to pause admission and stop once it is safe. Active smoke processes count toward quiescence. A [private epoch](system-analytics/execution-host-onboarding.md#check-a-runner-and-bind-a-run) fences admitted checks still in transit. The durable stop marker distinguishes a stop-induced pause from the owner's manual pause, which survives restart until `maister-supervisor resume`. A same-origin restart preserves local state and reconnects with the enrolled identity. Request a new invitation after confirmed unused expiry, cancellation or `invitation_already_used` by a different attempt. Keep state after interrupted or ambiguous exchanges. Use **Check runner** again after changing the runner profile or fixing credentials.

Follow the public walkthrough for [English](https://docs.imaister.dev/operations/execution-hosts) or [Russian](https://docs.imaister.dev/ru/operations/execution-hosts). The [enrollment contract](system-analytics/execution-host-enrollment.md), [onboarding evidence](system-analytics/execution-host-onboarding.md), and [placement contract](system-analytics/execution-host-placement.md) describe the protocol and release gates.

### Enrolled supervisor in Compose

Set `MAISTER_SUPERVISOR_IMAGE` to the verified supervisor image reference pinned by digest. Run these commands from the MAIster release tools directory with the [enrolled Compose file](../deploy/compose.enrolled-supervisor.yml).

```sh
docker compose -f deploy/compose.enrolled-supervisor.yml up -d --wait workload
docker compose -f deploy/compose.enrolled-supervisor.yml run --rm -T connector \
  --connector-cli enroll --instance https://maister.example.org --invitation-stdin --slots 1 \
  < /run/secrets/maister-invitation
docker compose -f deploy/compose.enrolled-supervisor.yml up -d
docker compose -f deploy/compose.enrolled-supervisor.yml run --rm -T connector --connector-cli status
```

The connector and workload have separate persistent volumes and share the connector-owned Unix socket. The connector alone mounts its credential volume. The workload UID receives the listening descriptor during activation and drops its startup capabilities before Node runs. Configure Git and agent credentials under the workload account through its private volume. Keep the Compose project name and all volumes when replacing the containers to preserve the enrolled identity. The definition publishes no supervisor port.

### Enrolled supervisor on macOS

The signed installer creates both LaunchDaemons and registers the protected launcher in `/opt/maister-supervisor/bin` via `/etc/paths.d/maister-supervisor`. Start a new login shell. The Node executable and its parent directories must be root-owned and protected against other writers. The bootstrap hands off the socket and drops privileges before starting the workload. See [installed onboarding](#installed-onboarding) for identity recovery, service control and credential locations.

## HTTP API

All routes return `application/json`. Error responses match
[`SupervisorErrorBody`](#errors) and the web client translates them into
`MaisterError({ code })` via `web/lib/supervisor-client.ts`.

### `GET /health`

Readiness probe for the supervisor daemon itself. `200` means the
daemon is reachable and can accept new session work:

```json
{
  "status": "ready",
  "version": "0.0.1",
  "uptimeMs": 12345,
  "sessions": { "live": 2, "exited": 1, "crashed": 0 },
  "checkedAt": "2026-05-30T12:00:00.000Z",
  "host": {
    "hostKey": "eh_0f1e2d3c4b5a69788796a5b4c3d2e1f0",
    "bootId": "9c1d2e3f-4a5b-4c6d-8e7f-0a1b2c3d4e5f",
    "protocolVersion": 1
  }
}
```

The body intentionally contains no project ids, run ids, runner
secrets, env vars, or filesystem paths. **(Implemented — ADR-166)** `host` is
the durable execution-host identity: `hostKey` survives restarts (it lives
in the [state store](#execution-host-state-store)), `bootId` changes on
every restart, `protocolVersion` is `1`. The web registrar upserts
`execution_hosts` from it on startup and lazily (30 s memo); a changed
`bootId` triggers one reconcile sweep. The web tier treats network
errors, timeouts, non-200 responses, and malformed bodies as
`unavailable`; there is no "connected" fallback. `POST /api/runs`
checks this readiness after auth/project/Flow/runner validation and
before `git worktree add` or DB writes. On unavailable supervisor it
returns `503 EXECUTOR_UNAVAILABLE` and leaves the task in `Backlog`.

`GET /health?includeStream=true` negotiates an additive `stream` block with
`streamId`, `headSequence`, `unacknowledgedCount`, `retainedCount`, `pressured`,
and `oldestUnacknowledgedAgeMs`, plus (Implemented — ADR-167 amendment 2026-09-25)
`subscriberPauses` and `closes: {disconnect, protocol, floor, shutdown}`, the
`/runtime-events` subscriber counters since boot. Omission or the literal `false` keeps the
legacy response for rolling upgrades. Empty, repeated, and non-literal values
return `409 PRECONDITION {reason: health_query_invalid}`. A negotiated snapshot
read failure returns `503`; it is never disguised as an older host.
(Implemented — ADR-183) `pressured` is the unacknowledged-lane outbox bit — the
manager is behind — and nothing else, and the block also carries `pressure:
{since, unacknowledgedCountAtStart, unacknowledgedBytesAtStart, episodes}` while
pressured (`null` otherwise), read from the v14 `runtime_event_pressure` row.
(Implemented — ADR-183 amendment 2026-09-28) `newWorkRefusedBy` names the first
host-wide outbox limit a `session.create` without output bindings or a
`session.prompt` would meet right now, in admission order — `physical`
(recomputed on read), `unacknowledged`, `retained` or `control` — or `null`;
the manager's admission fence follows it.

### `POST /sessions`

Start a new agent process. Returns immediately after the child has been
spawned successfully (after the `spawn` event fires) — the SSE stream is
the source of truth for everything that happens next.

**(Implemented — ADR-166)** The body is a [command envelope](#command-envelope-fences-and-receipts-implemented--adr-166)
with `command.kind = "session.create"` whose `payload` is the request shown
below in its **handle form**: `executionWorkspaceId` (from
[`POST /workspaces/adopt`](#post-workspacesadopt-implemented--adr-166))
replaces `runId` + `projectSlug` + `worktreePath` + `repoPath` +
`confineRoot` + `contextMounts` — the host derives `cwd`, the content-block
confinement roots, the run dir, and the mounts from the handle. The contract
is strict: a bare body without an envelope is `409 PRECONDITION
{reason: missing_envelope}` on every command route; a payload carrying one of
the former path fields is `409 PRECONDITION {reason: legacy_field, field}`.

Request payload (`envelope.payload`):

```jsonc
{
  "executionWorkspaceId": "ws_5f3a8a2b7e344f6d9d2c1d4e5f6a7b8c",
  "stepId": "plan",                         // step attribution; log file: <runId>/<hostSessionId>.log
  "runner": {
    "version": 1,
    "runnerId": "claude-code-glm",
    "adapter": "claude",
    "capabilityAgent": "claude",
    "model": "glm-5.1",
    "provider": {
      "kind": "anthropic_compatible",
      "baseUrl": "https://api.z.ai/api/anthropic",
      "authTokenEnv": "ZAI_API_KEY"
    },
    "permissionPolicy": "default"
  },
  "executor": {
    "agent": "claude" | "codex",
    "model": "claude-sonnet-4-6",
    "env": { "ANTHROPIC_BASE_URL": "...", "ANTHROPIC_AUTH_TOKEN": "..." }
  },
  "capabilityProfileObjectId": "86456f19-ef72-46be-88bb-dc86c3ecf85b",
  "capabilityInstructionsObjectId": "50ba2f75-bc42-4968-bbd0-1ac0a50ec840",
  "outputObjects": [{
    "objectId": "9742068b-0371-44bd-8108-e779461be15a",
    "kind": "plan_review",
    "logicalName": "plan-review.json",
    "mimeType": "application/json",
    "generation": 1,
    "retentionClass": "run",
    "envName": "MAISTER_PLAN_REVIEW_FILE"
  }],
  "adapterLaunch": {
    "env": { "MAISTER_PROFILE_MODE": "strict" },
    "preArgs": [],
    "postArgs": []
  },
  "resumeSessionId": "uuid-abc"             // optional, checkpoint-resume path (resumed via the ACP session/resume call, NOT a CLI flag)
}
```

(Note: prompts are admitted separately via `POST /sessions/:id/prompts`
— the body field is gone. Context mounts — ADR-157, max 8 — travel on the
`workspace.adopt` payload and are derived from the handle.)

(Note: `readOnlySession` (ADR-090) and `hooksConfig` (Designed — ADR-108)
are optional behavioral-policy fields beside the launch fields; both arbitrate
ACP permission requests pre-hoc at the supervisor seam. A `hooksConfig` trip
emits the `session.hook_trip` SSE event. Supervisor `/diagnostics` reports both
generic adapter ACP smoke and nested `smoke.readOnlySession` evidence. The web
tier treats generic pending/skipped smoke as advisory for normal runner
readiness, but standalone `workspace: none | repo_read` agent launches require
ok read-only-session evidence when the adapter descriptor says
`readOnlySessionSmoke: required`. Generic initialize/newSession smoke is not
enough for this nested dimension; `ok` must come from an adapter
prompt/permission probe that actually exercised the permission wire. See
`StartSessionRequest` and
`SupervisorDiagnosticsResponse`
in [`api/supervisor.openapi.yaml`](api/supervisor.openapi.yaml), plus
[`system-analytics/guardrail-hooks.md`](system-analytics/guardrail-hooks.md).)

**Personal-librarian sessions (Designed — ADR-185/184).** A session of the
project-less `run_kind='librarian'` run passes its OWN `enforcementProfile`,
built by the librarian runtime instead of from a node declaration:
`tools.allow` = the librarian tool names (`mcp__maister__<tool>`),
`mcps.allowServers: ["maister"]`, `enforcedClasses: ["tools", "mcps"]`,
`escalationThreshold: 3` (a tool-less summary turn sends
`mcps.allowServers: []`, `enforcedClasses: ["mcps"]`). It sends **no**
`readOnlySession`: read-only arbitration answers first and returns, so
`capability_guard` would never run, and it auto-allows `read` / `search` /
`fetch`. `mcpServers` carries only the generated `maister` facade entry with
the turn's token, and the runner is never `dangerously_skip_permissions`. The
host enforces the profile exactly as for a flow node — deny-and-continue, the
Nth consecutive deny halts the session (`hook_trip … halt`); the web raises no
HITL for it and fails the turn `capability_trip`. The workspace is the reserved
`_librarian` directory handle
([`POST /workspaces/adopt`](#post-workspacesadopt-implemented--adr-166)).

The web tier resolves runner ids, checks readiness, materializes safe launch
metadata, and sends only normalized spawn intent. The supervisor remains the
only layer that resolves env refs into values and maps typed permission
policies to adapter argv.

ADR-084/ADR-085/ADR-239 adapter launch commands are fixed by the supervisor adapter registry:
`gemini` maps to `gemini --acp`; `opencode` maps to `opencode acp`; `mimo`
maps to `mimo acp`; `agy` maps to `agy acp`. Unsupported
adapter/provider/policy combinations, missing required env refs, binary
diagnostic failures, and unsupported checkpoint strategies are refused before
spawn when readiness has enough information. There is no fallback to
Claude/Codex and no operator-entered arbitrary command runner.

`capabilityProfileObjectId`, `capabilityInstructionsObjectId`, `outputObjects`, and constrained
`adapterLaunch.env` are implemented. The web tier owns capability policy,
resolution, trust checks, and materialization, then uploads the profile and
instruction document through the fenced runtime-object contract. The
supervisor privately resolves both objects and maps predeclared output object
IDs to allow-listed child environment variables. The request body cannot select
a host path or override the adapter
binary, `cwd`, run id, project slug, or worktree path.

`adapterLaunch` supports only:

- `env`: additional environment variables from the materializer. These are
  merged after `executor.env` and must not be logged as values.
- `preArgs`: extra adapter arguments inserted before supervisor-managed args.
- `postArgs`: extra adapter arguments appended after supervisor-managed args.

#### `contextMounts[]` and `MAISTER_CONTEXT_REPOS` (Implemented — ADR-157)

`contextMounts` is an optional array (max 8) of read-only sibling-repo context
mounts the **web tier** already materialized for this session. Each entry is
`{slug, path, ref, commit}`: the sibling project's slug, the absolute mount
root, the committish it was resolved from, and the commit sha it is detached
at. It is projected from the run's launch snapshot (`runs.context_mounts` —
`[{projectId, slug, repoPath, mountPath, committish}]`); the supervisor never
resolves a slug, a ref, or a repo path, and never creates or removes a
worktree. Mount roots live under the run dir
(`.maister/<slug>/runs/<runId>/context/<siblingSlug>/`), which is already inside
the prompt content-block confinement allow-set, so mounts imply no confinement
change. Each mount is validated at adoption like the workspace path itself
(`409 PRECONDITION {reason: "workspace_rejected", rule, mount: <slug>}` — see
[`POST /workspaces/adopt`](#post-workspacesadopt-implemented--adr-166)); an
over-length array is a Zod `409 PRECONDITION`.

It is a **first-class workspace-adoption field**, deliberately not an overload
of `executor.env`, which is the provider-secret channel and stays that. From
the server-derived adopted handle the supervisor derives exactly one child
environment variable:

```
MAISTER_CONTEXT_REPOS=[{"slug":"api","path":"/abs/mount","ref":"main","commit":"<sha40>"}]
```

A JSON array of exactly those objects. JSON rather than a `:`-joined path list
because a path list throws away the two fields a consumer actually wants — the
slug (which sibling a path is) and the resolved commit (what was actually read).
A shell consumer needs `jq`; that cost is accepted because the primary consumer
is the agent, which reads the prompt preamble.

**It does NOT reach `cli`/`check` children.** Those run under the ADR-153
allow-listed env, and `MAISTER_CONTEXT_REPOS` is deliberately not on that list —
matching the DSL side, where `settings.context_repos` is accepted only on
`ai_coding` / `judge` / `orchestrator` nodes. If a packaged script ever needs
sibling paths, that is a separate ADR-153 allow-list change.

**Prompt preamble.** Beyond the env var, the supervisor renders a preamble on
the session's prompt listing each mount's **slug, absolute path, ref, and
read-only status**. The env var serves scripts; the preamble is how the agent
learns the mounts exist at all.

**Read-only path guard (L2).** When `contextMounts` is non-empty the ACP
permission handler denies, **unconditionally**, every write-class tool call
whose resolved path lands under any mount root. It is evaluated in the same
handler as `hooksConfig.pathGuard`, but it is not opt-in through
`settings.hooks` — the read-only contract is the mount's whole point. It
composes with `readOnlySession` (which covers only `none`/`repo_read` agent
runs; a writable-worktree flow session cannot use a session-wide read-only
without breaking its own work) and with `hooksConfig.pathGuard`; all three are
pre-hoc denies and the strictest wins. The guard matters even though mounts are
ephemeral: `git worktree add --detach` writes a `.git` **file** pointing into
the sibling repo's `.git/worktrees/<name>`, so an escaped write could touch
another project's repository metadata.

Contract: `StartSessionRequest.contextMounts` in
[`api/supervisor.openapi.yaml`](api/supervisor.openapi.yaml). DSL side:
[`flow-dsl.md`](flow-dsl.md) §`settings.context_repos`. Kill switch
`MAISTER_CONTEXT_MOUNT_ENABLED`: [`configuration.md`](configuration.md).

**MCP servers on the session wire (Implemented — ADR-179).** `mcpServers[]`
carries the gated, overlaid catalog entries this session may use. Each entry is
`{ name, transport }` plus, for `stdio`, `command`/`args`/`env`, and for
`sse`/`http`, `url`/`headers`/`bearerTokenEnv`. `env` and `headers` are
`Record<name, value>` maps keyed by the name the SERVER reads, and every value
is **whole-value** `literal | env:NAME`:

- a LITERAL is passed verbatim and never interpolated — `${X}` reaches the
  server unchanged;
- `env:NAME` (matching `^env:[A-Za-z_][A-Za-z0-9_]*$`) resolves on this host to
  `process.env[NAME] ?? ""`;
- a value that starts with `env:` and fails that regex is `409 PRECONDITION`.

`bearerTokenEnv` is an `env:NAME` accepted only on `sse`/`http`; the supervisor
composes `Authorization: Bearer <resolved value>` and appends it **LAST**, after
every declared header. Declaring it alongside an `Authorization` header row
(case-insensitive) is `409 PRECONDITION` — the MCP authorization spec fixes one
source of truth for that header. Transport normalization is enforced by the
schema, not silently applied: `stdio` refuses `url`/`headers`/`bearerTokenEnv`
and `sse`/`http` refuse `command`/`args`/`env`. The two pre-ADR-179 name-list
fields the value maps replaced are refused by the strict schema, whose 409
message names the offending ENTRY and the rejected key
(`mcpServers.0: Unrecognized key(s) in object: '…'`).

Resolution lives in `supervisor/src/mcp-values.ts` and is shared with
`POST /mcp-probe`. It logs nothing: `POST /sessions` adds only the scalar
`mcpServerCount` to its existing log line, and no key name, value, or map is
ever written to a log, an event, or a response.

(Resume is NOT a CLI argument: when `resumeSessionId` is set the supervisor
restores the prior conversation via the ACP `session/resume` protocol call —
see the "Checkpoint + Resume lifecycle" section below.)

The supervisor rejects malformed paths, `..` segments, non-string env values,
and oversized arg/env lists with `409 PRECONDITION`.

### `GET /diagnostics`

Read-only runtime diagnostics for remote supervisor setup. Unlike `/health`,
this endpoint reports launch-specific readiness inputs: adapter binary
availability, binary source/path/version/error, cached adapter smoke evidence,
env-ref presence and supervisor version. It never returns
raw secret values.

Adapter diagnostic entries are:

```ts
{
  id: "claude" | "codex" | "gemini" | "opencode" | "mimo" | "agy";
  binary: string;
  source: "path" | "override";
  path: string | null;
  available: boolean;
  version: string | null;
  error: string | null;
  smoke: {
    status: "not_required" | "pending" | "ok" | "skipped" | "error";
    reason: string | null;
    checkedAt: string | null;
    protocolVersion: number | null;
    readOnlySession: {
      status: "not_required" | "pending" | "ok" | "skipped" | "stale" | "error";
      reason: string | null;
      checkedAt: string | null;
      protocolVersion: number | null;
      probeVersion: number | null;
      staleReason: "probe_contract" | "freshness" | null; // required; non-null exactly for status="stale"
    }
    // Implemented — ADR-182. Optional: absent from hosts older than the steering
    // contract. `supported: null` = the cache holds no steering evidence.
    steering?: { supported: boolean | null; checkedAt: string | null }
  }
}
```

`source="path"` means the binary was resolved from the supervisor PATH.
`source="override"` means an explicit `MAISTER_ADAPTER_BINARY_*` env var was
used. `available=false` distinguishes missing PATH entries, non-executable
override paths, version probe failures, and adapter first-run writable-state
failures. This matters for OpenCode: a Homebrew binary can exist while the
process still fails to initialize its user state directory.

Gemini, OpenCode, MiMo, and Antigravity (`agy`) report cached ACP smoke evidence in diagnostics. The
supervisor reads the cache from `MAISTER_ADAPTER_SMOKE_CACHE_PATH` when set;
otherwise it looks for `adapter-smoke-cache.json` under its runtime root.
Operators update the cache with the opt-in smoke script:

```bash
pnpm -C supervisor smoke:acp --cache /path/to/adapter-smoke-cache.json gemini opencode mimo agy
```

Generic `smoke.status` is operator-visible health evidence: `error` makes the
adapter unavailable, while `pending` and `skipped` are advisory. Standalone
`workspace: none | repo_read` launches use the nested
`smoke.readOnlySession.status` evidence described above. When invoked with
`--read-only-session`, the smoke script opens an ACP session and sends dedicated
prompt probes that must observe read-like permission allow, write-like
permission deny, and unknown-kind deny decisions before writing nested `ok`
evidence. If the adapter does not produce those wire observations, the nested
dimension is written as `error` and read-only standalone launch stays refused.
The v2 cache also records the read-only probe contract version. Cache-v1 nested
read-only **`ok`** evidence, a mismatched probe version, a future `checkedAt`,
or evidence aged seven days or more is reported as diagnostic `stale`; a nested
cache-v1 `error` remains `error`, and generic v1 smoke remains readable for
ordinary readiness. `staleReason` is `probe_contract` for legacy/mismatched
probe evidence and `freshness` for future/expired evidence; Settings localizes
from this typed value rather than matching `reason` prose.
Starting a new read-only probe invalidates the targeted old evidence before
adapter work begins, so a crashed or partial probe cannot leave a reusable `ok`
behind. A per-cache SQLite mutex serializes the entire invalidation → probe →
write lifecycle across smoke processes; its OS lock is released if a process
crashes, so an older probe cannot overwrite a newer generic failure. Initialize,
session creation, model application, and named-runner attestation prompts are
each independently bounded by `MAISTER_ACP_HANDSHAKE_TIMEOUT_MS` (default 30 s),
while each read-only permission probe is bounded to ten seconds; a timeout is an
error and never produces fresh eligibility evidence.

#### Private project agent conversations

The [ADR-258](decisions/adr-258.md)
candidate requires a signed Linux release running in local-direct mode.
Installed isolation and live Claude execution remain unqualified. The
enrolled `--workload-socket` service, relay, Windows and Darwin cannot
advertise this driver. The [Ubuntu preflight](#installed-workload-isolation-preflight-on-ubuntu)
uses temporary delegation for its own fixture. Passing that preflight or
installing Bubblewrap in a container does not qualify a conversation host.

Configure [systemd delegation](deployment.md#private-agent-conversations-on-linux)
with `Delegate=cpu memory pids` and `DelegateSubgroup=supervisor`.
The launcher resolves `workloads` beside the current process's cgroup.
Docker's `--cgroupns=private` can hide that sibling.

On a cold start, boot the direct service to initialize its identity. A
missing conversation receipt initially prevents admission. Run the
`smoke-acp-adapter.mjs --conversation` probe below in the delegated service
context. After success, refresh diagnostics with `GET /diagnostics?refresh=1`
and verify the matching `conversationV1` evidence before sending the
first turn. A profile check also requests fresh diagnostics. Repeat the
probe after changing the release, runner, model or effective isolation policy.

Before attempting the probe, verify all of the following on the candidate.

- Run the installed supervisor and probe under the same non-root identity.
  Both need a resident cgroup v2 leaf beside an empty, writable `workloads`
  group with `cpu`, `memory` and `pids` enabled in its `cgroup.subtree_control`.
  A login shell under the same account may have a different cgroup. The
  launcher also requires `/usr/bin/python3`, `/usr/bin/bwrap` with nested
  user namespaces disabled for the sandbox, and the packaged native helpers.
- Start the direct supervisor first so its host database exists. Give the
  probe the same absolute `MAISTER_RUNTIME_ROOT`, host-state directory and
  host-key pin, including any overrides from [Configuration](#configuration).
  Set `MAISTER_ADAPTER_SMOKE_CACHE_PATH` to the service's absolute cache path
  (default `<MAISTER_RUNTIME_ROOT>/adapter-smoke-cache.json`).
- Supply `ANTHROPIC_API_KEY` through the private service environment for
  both processes. Omit `MAISTER_ADAPTER_BINARY_CLAUDE`. The launcher uses
  the packaged Claude adapter and SDK. Keep the matching packaged
  `claude-agent-acp` executable on the supervisor's `PATH` for the diagnostics
  availability and version check. The launcher strips alternate credentials,
  endpoints, proxy settings and SSH sockets. Keep credentials out of the
  runner and policy files, command arguments and logs.
- Use the exact [runner and policy](../runtime/conversation-session.ts) for
  the intended turn. Select Claude with the Anthropic provider and default
  permissions. Require workspace `none`, network `allowlist` with only
  `anthropic-api`, no service, tool, MCP or filesystem grants, no hard
  limits, at least 10 CPU millicores and a timeout of at most 300,000 ms.

When a short provider request is authorized, run the bundled probe from
the extracted release root with the supervisor's Node runtime.

```bash
node supervisor/dist/smoke-acp-adapter.mjs \
  --cache "${MAISTER_ADAPTER_SMOKE_CACHE_PATH:?Set the installed service cache path}" \
  --runner /path/to/runner.json \
  --conversation /path/to/effective-isolation-policy.json claude
```

The probe reads the existing host identity from SQLite in read-only mode.
It challenges the permission handler directly for tools, MCP and native
delegation, then checks a text-only reply through the isolated ACP launcher
and waits for verified retirement. Require exit code zero and `status: ok`.
Restart the direct supervisor to renew its isolation observation. Separately
verify protected session creation, real process denials and cleanup on the
installed system before claiming [EDGE-PAC-02](system-analytics/project-agent-conversations.md#edge-cases).

The `nativeSubagentsDenied` field records denial of native delegation tools.
The [adapter monitor](../supervisor/native/maister-conversation-adapter.cjs)
also inspects the process tree every 50 ms. The pinned v1 adapter may run
one streaming SDK session and one concurrent `auth status --json` probe.
Both must be direct children using the pinned executable. The probe may
prepend only the exact supervisor-issued session settings. A different
command, duplicate session or duplicate probe terminates the scope.
A short-lived descendant can
exit between samples. Treat the monitor as a detection signal and require
independent installed-host evidence for process confinement before rollout.

The adjacent `<cache>.conversation-v1.json` receipt shares the cache mutation
lock. Its private envelope binds the proof to the host key, durable store,
signed build, OS, kernel, architecture and Node version. A restart on the
same installation preserves that binding. Replacing the store or upgrading
the installation requires a new probe even if the host key stays the same.
An older receipt without the binding cannot qualify the host. A new
attempt invalidates the previous receipt before checking inputs.
Ordinary writes preserve the native-subagent dimension and leave the separate
receipt alone. No v1 or v2 migration is needed. Older supervisors ignore the
adjacent file. Only a single `X-MAIster-Conversation-Diagnostics: 1` request
header opts in to [conversationV1](api/supervisor.openapi.yaml). Missing,
expired, future-dated or incompatible proof keeps admission closed. Repeat
the probe after changing the runner, policy, adapter or installation, and
before the seven-day expiry. Keep the cache directory private to the workload
account. A controlled test peer cannot qualify an installation.

Strict tools/MCP launch also requires `smoke.capabilityEnforcement.status="ok"`.
Run `smoke:acp claude --capability-enforcement --runner /path/to/runner.json --cache /path/to/adapter-smoke-cache.json`
with the installed runner's `RunnerLaunch` JSON (version, runnerId, adapter,
capabilityAgent, model, provider and default permission policy). Provider secrets
remain environment references. A runner file requires exactly its matching adapter.
The probe creates an isolated working directory and a private MCP server with empty
`hitl_list` and read-only `probe_read` tools; it has no connection to Inbox or Brain.
Its four independently checked calls cover a write command, a benign shell command,
and both MCP effect annotations. Each target tool must reach `requestPermission`
within sixty seconds; duplicate callbacks or tool discovery cannot qualify it.
ToolSearch alone is allowed once to discover the isolated MCP tools; target calls
are denied without persisting permission rules. Claude governed sessions and probes
receive host-owned inline `permissions.ask=["*"]` settings and disable permission
bypass on both new and resumed sessions. Default mode alone does not arbitrate safe
native tools. The same rule covers read-only sessions without a materialized project
settings file. Capability smoke contract version 2 is stored in the private cache;
older successful evidence becomes pending and requires a fresh ritual. The public
diagnostic shape and historical run snapshots remain compatible.

Engine 3.11.1 includes this native arbitration fix. RAH package `rah/v1.0.1`
declares that minimum; the native findings format retains its 3.11.0 floor and
historical result revisions remain valid. Root proposal write-back needs both its
declared strict tool and current `knowledge:propose` authority. Intermediate research
and control Flows keep read-only tool policies.

The manager stamps only its injected native MCP descriptor with optional private
`platformOrigin=maister_facade`. This field never reaches ACP and cannot originate
in an authored MCP catalog entry. It lets read-only sessions classify the native
knowledge GET tools from the shared effect contract; endpoint source grants and
strict capability guards still apply. Model/MCP annotations cannot grant authority.
Capability prompts have a 60-second deadline; initialization/session creation keep
the ten-second bound. A successful probe demonstrates these observed permission
callbacks and identities, not completion of an application workflow or pilot.

ACP permission requests may contain only changes to an earlier tool-call event.
The production bounded decoder and smoke client share a live identity context,
keyed by ACP session and tool-call ID. Only explicit adapter tool-name metadata
and kind are retained, at most 32 entries and 4 KiB of encoded identity data per
connection; raw input, diffs and arbitrary metadata are not cached. Terminal
calls are removed, and bounded eviction cannot lend identity to another call.
Contradictory announced/requested names or kinds fail before permission dispatch
with `ACP_PROTOCOL`, `required_output_incomplete` and
`outputFailure="producer_permission_invalid"`. An identity exceeding the context
bound uses the existing `producer_retained_limit` classification. Current source
authority and permission decisions remain separate from this protocol context.

`envRefs` contains a fixed safe catalog of known runner env-ref names plus the
comma-separated names in `MAISTER_DIAGNOSTIC_ENV_REFS`. It reports presence
only, never values.

Diagnostics logs include `adapter`, binary source, executable path if known,
exit code, and a bounded stderr tail only. They must not include env values,
provider tokens, generated config bodies, raw ACP frames, or any MCP `env` /
`headers` map — neither its values nor its key names.

#### Diagnostics snapshot _(Implemented — ADR-224)_

The route serves one in-memory snapshot per process instead of probing the
host on every request:

| Request state | Behavior |
| ------------- | -------- |
| Snapshot younger than 30 s | Returned as is; no process is spawned. |
| Snapshot younger than 5 min | Returned; exactly one background recompute starts. |
| No snapshot, an older one, or a changed smoke-cache `mtimeMs` | The request awaits a compute; concurrent requests share it. |
| `refresh=1` or `refresh=true` | Awaits a compute that started at or after the request arrived. |
| Any other `refresh` value, or a repeated parameter | `409 { code: "PRECONDITION", details: { reason: "diagnostics_query_invalid" } }`; no compute. |

`checkedAt` is the probe start time of the returned snapshot. A failed compute
is never stored and reaches every request waiting on it; a background failure is
logged at WARN. Results are stored by generation, so an older compute that ends
late never replaces a newer snapshot. The snapshot is not persisted; a restart
starts empty. Web freshness classes and the full rule set:
[host diagnostics](system-analytics/host-diagnostics.md).

#### Capability adapter support matrix (Implemented snapshot + designed native activation)

| Capability kind           | Claude adapter                                                                                              | Codex adapter                                                                                               | V1 behavior                                                                                                                                                                |
| ------------------------- | ----------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| MCP activation            | Selected MCP ids are persisted in the profile and exposed to the adapter through profile/instruction paths. | Selected MCP ids are persisted in the profile and exposed to the adapter through profile/instruction paths. | Snapshot + instruction handoff is implemented. Adapter-specific MCP config generation is not yet implemented; enforced unsupported entries are refused by resolver policy. |
| Skills                    | Selected skill ids are persisted and listed in instructions.                                                | Selected skill ids are persisted and listed in instructions.                                                | Snapshot + instruction handoff is implemented. Adapter-native skill loading is designed, not implemented.                                                                  |
| Rules                     | Selected rule ids are persisted and listed in instructions.                                                 | Selected rule ids are persisted and listed in instructions.                                                 | Instructed-only in V1.                                                                                                                                                     |
| Settings                  | No adapter settings file is generated in V1.                                                                | No adapter settings file is generated in V1.                                                                | Designed follow-up; unknown enforced settings are refused by policy.                                                                                                       |
| Restrictions              | Persisted in the profile and listed in instructions.                                                        | Persisted in the profile and listed in instructions.                                                        | Refused for enforced restrictions the adapter cannot enforce; instructed-only restrictions are recorded as downgrades in the profile.                                      |
| Tools / agent definitions | Not activated directly by supervisor.                                                                       | Not activated directly by supervisor.                                                                       | Refused as enforced capabilities in v1; optional entries are downgraded to instructed-only only when persisted in the profile.                                             |

Responses:

| Status | Body                                                                | When                                                                                                                                                                                                                                                                                                                 |
| ------ | ------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `201`  | `{ "sessionId": "<uuid>", "pid": 12345, "acpSessionId": "<uuid>", "steeringSupported": false }` — `steeringSupported` is the connection's `initialize` advertisement (Implemented — ADR-182) | Spawn succeeded; ACP handshake completed.                                                                                                                                                                                                                                                                            |
| `409`  | `{ "code": "PRECONDITION", "message": "...", "details"?: { ... } }` | Body failed Zod validation, or pre-spawn invariant refused (`dangerous_permissions_incompatible`, `unsupported_adapter_skill_discovery`, `package_skill_view_integrity`, fence/handle mismatch). |
| `500`  | `{ "code": "SPAWN", "message": "spawn <bin> failed: ENOENT" }`      | Low-level spawn failed despite readiness: ENOENT, EACCES, first-run state failure, or OOM at fork.                                                                                                                                                                                                                   |
| `503`  | `{ "code": "EXECUTOR_UNAVAILABLE", "message": "..." }`              | Runner, adapter, env-ref, or checkpoint strategy is not launchable before spawn: adapter unsupported, binary diagnostics unavailable, required env ref missing, unsupported provider or permission policy, or supervisor readiness failure. Web-tier translation: `MaisterError("EXECUTOR_UNAVAILABLE")` → HTTP 503. |

### `POST /diagnostics/env-refs` _(Implemented — ADR-179)_

Presence check for host environment-variable **names**. Unauthenticated, same
posture as `GET /diagnostics`.

```bash
curl -s -XPOST localhost:7777/diagnostics/env-refs \
  -H 'content-type: application/json' \
  -d '{"names":["PATH","NOPE_SENTINEL"]}'
```

```json
{ "refs": [{ "name": "PATH", "present": true },
           { "name": "NOPE_SENTINEL", "present": false }] }
```

`present` is `Boolean(process.env[name])`, so an empty string reads as absent —
consistent with the `envRefs` block of `GET /diagnostics`. **The value is never
returned, and the route logs only a `{ count }` line — never a name.**

| Rule | Value |
| ---- | ----- |
| Name pattern | `^[A-Za-z_][A-Za-z0-9_]*$` |
| Count | 1..64 per call; 0 or 65 → `409 PRECONDITION` |
| Ordering | `refs` mirrors **request order**, one entry per DISTINCT name, not sorted |
| Relationship to `GET /diagnostics.envRefs` | none — that is a fixed catalog for runner readiness; `MAISTER_DIAGNOSTIC_ENV_REFS` does not affect this route |

The web tier calls it through `HostAdminClient.checkEnvRefs(names)`, which
accepts any number of names: it de-duplicates, chunks by the 64 cap, and merges
the answers back in request order. It powers MCP readiness — the names come from
the `env:NAME` values across a server's `env`, `headers` and `bearerTokenEnv`, so
a literal value contributes nothing. Any failure of this call (unreachable,
timeout, 5xx) yields readiness `Unknown` on the web side; it never blocks the
write that triggered it.

The route is a presence oracle for host environment-variable names. ADR-179
records that as an accepted exposure, bounded by the count cap and the name
regex and returning no values, closed together with `GET /diagnostics` by Stage D
host auth.

### `POST /workspaces/adopt` _(Implemented — ADR-166)_

The ONLY path-bearing route. Body: a command envelope
(`command.kind = "workspace.adopt"`) whose payload is
`{ runId, projectSlug, kind, path, repoPath?, contextMounts? }` with
`kind ∈ git_worktree | repo_checkout | directory`. The host validates the
path per kind (absolute, no `..`, realpath exists, no symlink escape, not
inside the state dir; `git_worktree` under `MAISTER_WORKSPACE_ROOTS` with a
`.git` FILE whose `gitdir:` resolves under `<repoPath>/.git/worktrees/`;
`repo_checkout` = a git repo root equal to `repoPath`, any location;
`directory` under the roots, no `repoPath`), validates every `contextMounts[]`
entry as a git checkout (absolute, no `..`, realpath is a directory, a `.git`
directory or a linked worktree's `.git` file, not inside the state dir; stored
by realpath), derives and stores `run_dir` from its runtime root +
`projectSlug` + `runId`, and returns
`200 { executionWorkspaceId: "ws_<uuid>", kind, replayed }`. Idempotent on the
ACTIVE `(runId, realpath)` — the partial unique index `workspaces_active_uq`
covers `released_at IS NULL` only, so a released handle is history and
re-adopting the same path mints a NEW handle (an ADR-141 reopen re-creates the
worktree at the same path). Rejections are `409 PRECONDITION {reason:
"workspace_rejected", rule}` (+ `mount: <slug>` for a mount) — never 500; the
message names only the offending path (the configured roots and `repoPath`
are logged at debug, never echoed). The web tier adopts lazily before
the first `session.create` of an assignment and derives every value from
server state (`workspaces.worktree_path`, `projects.repo_path`,
`local_packages.working_dir`, the agent launch snapshot,
`runs.context_mounts`).

**Reserved slug `_librarian` (Designed — ADR-185, amending ADR-166 D7).**
`projectSlug` is `^[a-z0-9]+(?:-[a-z0-9]+)*$` **or** the literal
`_librarian`. The host never resolves a slug against registered projects —
`workspace-registry.ts` only derives `run_dir =
<runtimeRoot>/.maister/<projectSlug>/runs/<runId>` from it, and
`workspace-roots.ts` validates a `directory` path by realpath against the
configured roots — so the only code change is the wire schema
(`projectSlugSchema` in `types.ts`). Web project slugs are kebab-case and can
never produce the literal. The web adopts a librarian conversation only as
`kind: directory` at `<runtimeRoot>/.maister/_librarian/<conversationId>/`,
which it creates empty first (a missing path is refused `not_found`); the
default roots already include `<runtimeRoot>/.maister`.

### `GET /workspaces/:id` · `DELETE /workspaces/:id` _(Implemented — ADR-166)_

`GET` returns the path-free projection `{ executionWorkspaceId, runId,
projectSlug, kind, adoptedAt, releasedAt? }` or 404 (the web reconciler
logs `workspace-handle-lost`; the next create re-adopts). `DELETE` takes a
`workspace.release` envelope, marks the handle released (a later create is
refused `workspace_released`), and returns `{ released }`; issued as a
`driverless` command by GC after worktree removal and by run-terminal drop
paths.

**Librarian release purge (Designed — ADR-190, amending ADR-166 D7).** Release
deletes nothing on disk except for a `directory` handle whose stored
`projectSlug` is `_librarian`: then the host also removes the adopted directory
by its stored realpath (codex keeps its composed per-session home inside that
cwd, so this covers codex rollouts) and the claude transcript directory for
that cwd, `~/.claude/projects/<encoded realpath>/` (`/` and `.` encoded as
`-`; outside the cwd). Both removals are idempotent and repeated by any later
release of the same handle (`released: false`); a failure is logged with the
handle id, never the path. The run dir
(`<runtimeRoot>/.maister/_librarian/runs/<runId>/`) is not touched. The web
issues this release after a history clear commits; the next turn is refused
`workspace_released`, re-creates the directory and re-adopts once. Adapters
other than claude and codex are not selectable as the librarian runner, so no
other transcript location exists to purge.

### `GET /commands/:commandId` _(Implemented — ADR-166)_

Returns the host's durable receipt for a command id —
`{ commandId, runId, kind, assignmentEpoch, phase: accepted | completed |
rejected, httpStatus, body, receivedAt, completedAt?, inflight }` — or 404
for the legacy v1 representation. Its `inflight` field is process memory;
`accepted` + `inflight: false` observes a missing in-memory request after restart;
it does not prove that its adapter process stopped.
Receipt v2 has no process-liveness field or legacy completion timestamp: accepted
v2 evidence remains pending and cannot authorize replacement. The canonical wire
shapes are in [the supervisor API contract](api/supervisor.openapi.yaml). Read by
the web tier exactly once after an unknown-outcome transport failure on an
accepted prompt and during startup recovery of `delivering` / `accepted`
ledger rows.

### Command envelope, fences, and receipts _(Implemented — ADR-166)_

Every host-bound mutating route (`POST /sessions`, `POST /sessions/:id/
{prompt,input,cancel,checkpoint}`, `DELETE /sessions/:id`,
`POST /workspaces/adopt`, `DELETE /workspaces/:id`) takes:

```jsonc
{
  "command": {
    "id": "<uuid>",
    "kind": "session.prompt",
    "issuedAt": "<RFC 3339>",
  },
  "fence": {
    "hostKey": "eh_…",
    "assignmentId": "<uuid>",
    "assignmentEpoch": 2,
    "runId": "run-abc",
  },
  "payload": {
    /* kind-specific — the pre-ADR-166 body of that route */
  },
}
```

Handler order (`parseCommandBody` + `runCommand`): registry / handle lookup
(the 404 and the run the fence is checked against) → parse envelope → **fence**
(persist the high-water) → **receipt lookup / in-flight join** → execute
(evict lower-epoch sessions first, INSIDE the in-flight execution) → write
receipt → respond. Fence rules, in order: `fence.hostKey` ≠ own key →
`409 PRECONDITION host_mismatch`; `fence.runId` ≠ the session's / handle's run
→ `409 PRECONDITION run_mismatch`; `assignmentEpoch` below the persisted
per-run high-water → **`409 FENCED`** (`details: {reason: "assignment_fenced",
runId, commandEpoch, hostEpoch}`); equal epoch with a different
`assignmentId` → `409 PRECONDITION assignment_mismatch`; a HIGHER epoch →
persist it, then **evict** every live session of that run under a lower epoch
(cancel its deferreds with reason `fenced`,
`markIntentionalShutdown(reason="fenced")`, SIGTERM with kill grace,
`session.exited {reason: "fenced"}`, its pending prompt request answers
`409 FENCED`), then execute. The eviction runs inside the command's in-flight
execution, so a concurrent duplicate of the same `command.id` joins it instead
of executing beside a dying session. The high-water lives in the
[state store](#execution-host-state-store-implemented--adr-166) (`run_fences`)
and is written BEFORE execution, so it survives a restart. Receipts: a
duplicate `command.id` with a `completed` / `rejected` receipt replays the
stored response verbatim with `X-Maister-Command-Replayed: true` — replay wins
over the liveness and handle guards, which are judged inside the
receipt-guarded execution (a duplicate prompt id replays after the session
exited; a duplicate create id replays after its handle was released); a
duplicate while the original is in flight (any kind) **joins** it; a
legacy `accepted` prompt receipt with no in-flight promise (restart
mid-turn) may settle as `409 PRECONDITION turn_lost`, which describes logical
turn loss and does not prove physical retirement. An unresolved create retains
its original command and returns actionable 503 without starting another process;
neither `inflight: false` nor a historical `turn_lost` rejection authorizes a
replacement create. `runtime_object.reserve` and
`runtime_object.delete` instead re-run against the durable object row (uploads
restart from byte zero). A
receipt write failure → `500 ACP_PROTOCOL` (the
effect may have happened — the web reconcile catches an orphan session). At
boot, before any route exists, the host finishes `deleting` tombstones, discards
interrupted upload spools and completes accepted upload/delete receipts whose
object row already sealed or deleted, emitting the matching canonical event
(`supervisor-startup-recovered-runtime-objects`).
Receipts prune at boot and hourly after their durable eligibility checks.
Prompt admission and completion emit durable `session.command` events
(`phase: accepted`, then `phase: completed` with `status` + `result` / `error`)
to the host outbox. The manager assigns canonical run order during ingestion;
no lifecycle consumer reads a per-run event file.

**Rejected-create retirement proof.** A terminal create rejection can carry
`details.sessionCreateQuiescence = {version: 1, process: "not_started" | "terminated"}`.
The host alone produces this strict witness from a proven pre-spawn refusal or
confirmed process retirement and terminal publication. Handshake teardown shares DELETE's
TERM → bounded wait → KILL → bounded wait path. Sending a signal alone never
removes the retained registry entry or proves that its workspace is unused.

Unconfirmed exit/publication returns actionable 503, retains the session and the
same accepted create receipt, and preserves that unresolved outcome on replay.
Confirmed heartbeat exit or owned DELETE settles that original receipt using its
exact stored command/Run/assignment/epoch/session identity; no timer, replacement
command or synthetic timestamp is introduced. Host restart does not infer
retirement from missing inventory, logical turn loss or a changed boot identifier.

The manager requires the stamped receipt, validated private create intent, exact
current agent owner/assignment and fresh host inventory before treating a rejected
create without an incarnation as quiescent. Unknown, applied, mismatched and
historical unstamped receipts remain unproven. Driver re-entry and generic recovery
keep accepted v1 and v2 create evidence pending until the host supplies a proven
outcome. Pre-work retry uses the same proof. Existing terminal receipts are never
rewritten to add it. The witness is additive JSON in existing receipt storage;
it creates no retrospective authorization. Real host lifetime,
manager finalization/recovery and historical retry controls enforce this boundary.

**Failed-prompt cause order (Implemented — ADR-177, 2026-09-30).** If the ACP
transport closes unintentionally while its prompt response is pending, the
host terminates the unusable child and waits for heartbeat's durable session
terminal before writing the failed prompt receipt. Existing fence, intentional
pressure park and captured-output failure classifications retain precedence.
If terminal publication cannot finish within the existing kill grace, the
receipt reports `EXECUTOR_UNAVAILABLE` with
`details.reason='required_output_incomplete'`; it does not invent a child-crash
cause. The manager classifies only accepted crash evidence for the exact
command incarnation before result application. Reverse delivery is held by
canonical ingestion as a sequence gap. The real host-order and publication-stall
controls are in `command-receipts.integration.test.ts`; the owner settlement
contract is [ADR-177](decisions/adr-177.md). No event payload, status or cause
enum is added.

The bounded ACP stream captures an unsupported message before rejecting it.
The supervisor journal associates its method and JSON-RPC kind with the Run,
session and exact create or prompt command. The method must be a bounded
identifier. Journal entries and failure receipts omit the message parameters.
Agent Run details show this metadata when their create or prompt receipt
determines the terminal cause. The informational `auth/status_update`
notification is supported during initialization, resume and active prompts.

**Outbox admission by kind (Implemented — ADR-183).** Every receipt names one
admission class — `new_work` (`session.prompt`, `workspace.adopt`,
runtime-object reserve/upload), `producer` (`session.create`, which also
reserves the producer wallet), `resolve` (`session.input`, `session.steer`) or
`teardown` (`session.cancel`/`checkpoint`/`delete` whatever the record's
liveness, `workspace.release`, `runtime_object.delete`). Outbox pressure
(unacknowledged rows at the soft budget) refuses `new_work` and `producer` only;
the hard budget (retained rows) and physical state headroom also refuse
`resolve`; pressure never refuses a teardown (its only refusals come from the
producer wallet itself: a teardown of the same wallet already in progress, while
pressured an already-admitted step under a new command id — replay the original
id — or exhausted wallet credit). A refusal is `409 PRECONDITION {reason:
event_outbox_backpressure, outboxLimit}` with no receipt, logged
`outbox-admission-refused` with the limit: `unacknowledged`, `retained`,
`physical`, `control` (a new producer wallet cannot be funded) or `wallet`
(ADR-183 amendment 2026-09-28). The table is in
[execution-event-plane.md](system-analytics/execution-event-plane.md#outbox-partitions-and-producer-pressure-implemented--adr-183).

### `DELETE /sessions/:id`

Stop a running session: `SIGTERM` → grace (`MAISTER_KILL_GRACE_MS`,
default 5000 ms) → `SIGKILL`. Marks the session as an
**intentional shutdown** so the heartbeat reports `session.exited`,
not `session.crashed`, even on non-zero exit codes. **(Implemented —
ADR-166)** Takes a `session.delete` envelope; issued `driverless` so web
startup recovery may re-deliver it. After `SIGKILL`, the handler waits for a
second kill-grace window for observed child exit and durable terminal output.
Within each window, the remaining grace also covers retirement of the owned
process group: the leader may exit before its descendants. Group observations
are retried only within that deadline; a departed leader never authorizes
signalling its old group ID.
An unconfirmed barrier returns `EXECUTOR_UNAVAILABLE`, reason
`session_delete_exit_unconfirmed`, with stage `process_exit`,
`terminal_output`, `process_group_active` or `process_group_unavailable`.
Unconfirmed group retirement logs the last OS observation and process states.
The manager still requires canonical incarnation terminal
evidence before releasing an agent scheduler slot; a missing session or a
historical successful DELETE does not establish quiescence.

| Status | Body                                                       | When                                                                  |
| ------ | ---------------------------------------------------------- | --------------------------------------------------------------------- |
| `204`  | empty                                                      | Process group retirement and terminal-output persistence confirmed. |
| `404`  | `{ "code": "PRECONDITION", "message": "unknown session" }` | No such session in the registry.                                      |
| `409`  | `{ "code": "PRECONDITION" \| "FENCED", "details": {…} }`   | Missing envelope, fence refusal, or stale epoch (ADR-166).            |
| `503`  | `{ "code": "EXECUTOR_UNAVAILABLE", "details": {…} }` | Process exit or terminal-output persistence was not confirmed. |

### `GET /sessions/:id/stream`

Server-Sent Events. One event per child stdout line plus the terminal
event. Newer clients can set `Last-Event-ID:` to skip events they already
received — honored via a per-session in-memory ring buffer
(capped at 1000 entries); full log-file replay (for older terminal events
after the registry GC'd the entry) lands with the web tier's log-file tail bridge.

Event grammar:

```
id: <monotonicId>
event: session.line | session.exited | session.crashed
data: <JSON, see below>
[blank line]
```

Payload shapes (`SessionEvent` union):

```jsonc
// session.line — every \n-terminated child stdout line
{ "type": "session.line", "sessionId": "...", "monotonicId": 1, "line": "<raw JSONL line>" }

// session.exited — clean exit OR intentional shutdown via DELETE
{ "type": "session.exited", "sessionId": "...", "monotonicId": N+1, "exitCode": 0 }

// session.crashed — non-zero exit, killing signal, or orphan detected by heartbeat
{ "type": "session.crashed", "sessionId": "...", "monotonicId": N+1,
  "exitCode": 1 | null, "signal": "SIGSEGV" | null }
```

The stream closes automatically after the terminal event. Each `line` is
treated as opaque JSONL — the web tier parses it into
structured ACP `session/update` events.

### `GET /sessions`

Returns the current `SessionRecord[]` projection — sessionId, adapter, runId,
projectSlug, stepId, nodeAttemptId, sessionName, status
(`live | exited | crashed`), pid, startedAt, exitedAt, exitCode, signal,
monotonicId, acpSessionId, and `capabilities.steering.supported` — the
connection's `initialize` advertisement (Implemented — ADR-182). Used by
`lib/reconcile.ts` and admin views. **(Implemented — ADR-166)** The projection
carries `executionWorkspaceId`, `assignmentId`, `assignmentEpoch`, and
`createdByCommandId`; host-private paths (`logPath`, `worktreePath`,
`repoPath`, `confineRoot`, `contextMounts`) never leave the host.
For gated adapters, `pid` and optional `processGroup` identify the managed gate;
optional `adapterPid` identifies the native adapter started after authorization.

`GET /sessions?runId=<id>` returns only that run and first reconciles its durable
process obligations. It returns `503 EXECUTOR_UNAVAILABLE` while an unregistered
or unconfirmed owner may still use the run's resources. Other runs remain
available. A successful scoped response includes
`X-Maister-Session-Ownership-Version: 1`; the manager requires that attestation
before using absence to authorize teardown, recovery or workspace mutation.
The unscoped aggregate remains useful for positive liveness and admin display.

The same scoped check precedes every actual create POST, after its durable
command is queued. An older host or temporarily unavailable ownership proof
defers that original command before transmission. The private manager deferral
keeps claim counters monotonic, preserves prior wire uncertainty and the primary
error, and records current readiness in `lastError.details.managerReadiness`.
Compensating its attempt ceiling leaves the remaining wire-delivery budget
unchanged. Each probe is bounded and yields to existing recovery scheduling;
there is no internal retry loop, new command or fresh launch authorization.
Authentication, configuration and malformed-protocol refusals remain errors.

### `POST /sessions/:id/checkpoint` _(Implemented)_

Real graceful-checkpoint endpoint. Body is `{}` strictly (Zod-validated
empty object; unknown keys → 409 PRECONDITION). The teardown body is
`checkpointSession()` in `supervisor/src/checkpoint-teardown.ts`, shared verbatim
with the host's own absolute-cap timer (Implemented — ADR-180); the route keeps
the ADR-166 command envelope, fence and ledger receipt, while the cap path has
none of those. For each open
pending-permission deferred owned by the session, the supervisor
calls `pendingPermissions.cancel(sessionId, requestId, "checkpoint")`
— the same wire-level outcome shape the operator-cancel path produces,
plus a supervisor-side `reason` marker that propagates onto the
`session.exited` event. The supervisor then `markIntentionalShutdown`s
the session with `reason="checkpoint"` and uses the owned session teardown.
After SIGTERM it waits for terminal output and positive retirement of the
process group. If the leader stays alive past `MAISTER_KILL_GRACE_MS`,
teardown can escalate through the still-owned leader and verify retirement
within a second grace window. When retirement remains uncertain, Web retains
the pending checkpoint and reconciles it on the next sweep.

Status codes:

- `200 { alreadyCheckpointed: boolean, sessionId, monotonicId }` —
  terminal output and group retirement confirmed. The same proof applies to a
  new checkpoint command for an already exited or crashed session.
- `404 { code: "PRECONDITION" }` — unknown sessionId.
- `409 { code: "PRECONDITION" }` — body contained unknown keys.
- `503 { code: "EXECUTOR_UNAVAILABLE" }` — the owned session did not retire
  within the available grace. The response includes the stage requiring
  reconciliation.

#### Checkpoint + Resume lifecycle

The web sweeper calls this endpoint when a `NeedsInput` run's
`keepalive_until` expires. The **host** runs the same teardown without any
endpoint for two causes: a pending permission outlives
`MAISTER_PERMISSION_MAX_HOURS` (`cause: "permission_cap"`, Implemented —
ADR-180), or a producer's frames stay paused by outbox pressure for
`PRODUCER_PAUSE_MAX_MS` (5 min; `cause: "outbox_pressure"`, Implemented —
ADR-183, logged `producer-pause-exceeded`; the pause itself logs INFO
`producer-output-paused` and, on relief, `producer-output-resumed` with
`pausedMs` — ADR-184 D6, Implemented). Neither has a `command.id`, fence,
ledger row or receipt, and a throwing teardown is logged at `error` rather than
returned to anyone. The steps are identical from here on:

1. Cancels every pending permission with `reason="checkpoint"`. The
   agent observes `{outcome:"cancelled"}` at the ACP layer and records
   the cancellation in its own session JSONL store so a future
   `session/resume <acpSessionId>` can replay the request. See
   [`spikes/2026-05-29-m8-spike-findings.md`](spikes/2026-05-29-m8-spike-findings.md)
   for the verified-via-mock-adapter contract.
2. Marks the session intentional with reason `"checkpoint"`. Heartbeat
   reads this on the child exit and emits
   `session.exited { reason: "checkpoint" }` (optional field —
   see AsyncAPI spec). A host-initiated terminal additionally carries
   `cause: "permission_cap" | "outbox_pressure"` on the payload — **diagnostic
   only**, read by nothing for control flow, and deliberately not spelled as a
   new `reason` value, because the web's SSE decoder validates
   `reason ∈ {checkpoint, intentional, fenced}` and drops the whole terminal
   event otherwise. A prompt in flight when the pause bound checkpoints the
   session is rejected after that terminal with `details: {reason:
   "session_checkpointed", cause: "outbox_pressure"}` — the manager's signal to
   park, not fail (ADR-183); a route or permission-cap checkpoint keeps its
   existing rejection evidence.
3. SIGTERMs the child with `MAISTER_KILL_GRACE_MS` grace.
4. On 200 the web sweeper runs `markCheckpointed(runId)` →
   `NeedsInputIdle` and `releaseSlotOnIdle` → `promoteNextPending`.
5. **Web-runner obligation (checkpoint/resume Codex review fix #1).** The web
   runner-agent (`web/lib/flows/runner-agent.ts`) consumes the SSE
   stream concurrently with `sendPrompt`. When it observes
   `session.exited.reason="checkpoint"`, it MUST suppress step success
   regardless of the adapter's `stopReason` (which will be `end_turn`
   for a journaled-cancelled permission). The runner-agent calls
   `markCheckpointedFromExit(runId)` (identical SQL to
   `markCheckpointed` with a distinct log marker) and returns the step
   with `errorCode: "STEP_CHECKPOINTED"`. `runFlow` treats this as a
   pause: no terminal `Review`/`Failed`/`Crashed` write, no step
   advance, `promoteNextPending` to free the slot since the row is now
   in `NeedsInputIdle`. Without this contract a checkpoint mid-permission
   would race the sweeper's idle transition and the runner would
   silently mark the step succeeded with the cancelled-and-journaled
   permission un-replayed.

Operator response on `NeedsInputIdle` runs goes through web's
`POST /api/runs/:runId/hitl/:hitlRequestId/respond` (idle branch);
the web tier calls `resumeRun(runId)` which issues a fresh
`POST /sessions` with `resumeSessionId: <acpSessionId>`. The supervisor
spawns a fresh adapter process and restores the prior conversation via the
ACP `session/resume` call on `<acpSessionId>` (restores context without
replaying history; both bundled adapters advertise
`sessionCapabilities.resume`; see `acp-client.ts:createAcpConnection`).
Resume is NOT a CLI flag — both adapters ignore `--resume` on argv. The
resumed session keeps the SAME
`acpSessionId` (never minted anew), and on the next prompt the agent
re-issues `session.permission_request` for the cancelled tool call. The
runner-agent's permission handler auto-delivers the stored intent
against the new requestId; the original `hitl_requests` row's
`respondedAt` is set with audit
`{originalRequestId, reissuedRequestId, deliveredViaResume: true}`.

An owned graph node can also resume without creating an ACP session: when an
input was delivered but its web ACK was lost, the capacity claim can hand the
verified original result to the next assignment. The original prompt ordinal
is retained. Exact input receipt, full prompt output and the acknowledged
checkpoint of the source session are required; the old owner remains fenced.
See [owned graph permission recovery](system-analytics/hitl.md#owned-graph-permission-recovery)
for the claim and audit boundaries.

Each respawn costs ~$0.28 of `cache_creation_input_tokens` per the ACP
spike findings — keep-alive is the cost lever, not just UX. Resumed sessions'
canonical `usage.recorded` events carry resume attribution for ops.

### `POST /sessions/:id/input`

Permission-only HITL surface. Body is a Zod-validated discriminated
union on `action`:

```
{ kind: "permission", action: "select" | "cancel",
  requestId: <uuid>, optionId?: string, reason?: string }
```

`action: "select"` resolves the live ACP `requestPermission` deferred
held by the supervisor's `PendingPermissionRegistry` with
`{outcome: "selected", optionId}`. `action: "cancel"` resolves it with
`{outcome: "cancelled"}`. Status codes:

- `200 { ok: true }` — deferred settled.
- `503 { code: "EXECUTOR_UNAVAILABLE" }` — unknown session
  (retryable; typically a supervisor restart between
  `session.permission_request` emission and the user's response).
- `410 { code: "HITL_TIMEOUT" }` — known session but no pending
  deferred with that `requestId` (the deferred was released by the absolute
  `MAISTER_PERMISSION_MAX_HOURS` cap, by a checkpoint, or by another request
  resolving/cancelling it). When the session terminated **intentionally with its
  deferreds cancelled** — `intentionalReason ∈ {checkpoint, intentional}`, never
  `fenced` — the body carries `details.reason: "session_checkpointed"`
  (Implemented — ADR-180). That token is the web's signal to park through the
  shared CAS and resume rather than fail the run; the status stays 410 and
  `httpStatusForCode` is unchanged. An input that lands after the park
  cancelled the deferreds but before the child has exited waits for the exit
  (bounded by `MAISTER_KILL_GRACE_MS`) and gets the same arm; a park that
  outlasts the grace answers the retryable 503 instead. Otherwise the body
  names why no deferred exists (Implemented — ADR-177 2026-09-26 amendment):
  `details.reason: "session_ended"` when the entry is `crashed` or `exited`
  (the child died, not a park) and `details.reason: "permission_not_pending"`
  when the entry is `live` (the request was answered, cancelled or never
  raised). The web never fails a run on either: `session_ended` keeps the
  answer for the crash boundary, and `permission_not_pending` closes the HITL
  row and its response assignment in one transaction and leaves the run as it
  is. Once the registry entry is removed after its 30 s terminal grace the
  same answer gets the retryable 503 below.
- `409 { code: "PRECONDITION" }` — Zod validation failure on the
  request body (e.g. `action="select"` with no `optionId`); or (ADR-183)
  `event_outbox_backpressure` while retained outbox rows are at the hard
  budget or physical state headroom is short (`outboxLimit` `retained` /
  `physical`). An answer is a `resolve` admission: soft outbox pressure never
  refuses it.

The supervisor never writes input artifacts: durable form / human
responses are written by the web tier's
`POST /api/runs/[runId]/hitl/[hitlRequestId]/respond` route after
its row-level claim succeeds.

### `POST /sessions/:id/steer` _(Implemented — ADR-182)_

Injects a user message into the session's RUNNING owned prompt turn
([ADR-182](decisions/adr-182.md)). A v1 command envelope (kind
`session.steer`) through the same fence → receipt → execute → receipt path as
`/input`; the payload is strict:

```
{ contentBlocks: ContentBlock[] (≥ 1, the prompt route's shape),
  parentCommandId: <uuid> }
```

The host checks, in order, without touching the adapter: the session is
`live` with an ACP connection (else `409 PRECONDITION`), the connection
advertised `_meta.steering.supported` on `initialize` (else `409 CONFLICT
steer_unsupported`), and `parentCommandId` is the session's active prompt
(else `409 CONFLICT steer_no_active_turn` with `activePromptCommandId`). Only
then are `contentBlocks` confined to the session's roots and runtime-object
references resolved exactly as for a prompt, after which the same checks run
again right before the ACP call — so a steer to a session without the
advertisement is refused `steer_unsupported` whatever its content. The
active prompt is cleared only after the parent's terminal receipt, so a late
steer never attaches to the next prompt.

It then calls the ACP extension request `_session/steering {sessionId,
prompt: contentBlocks, _meta: {steering: {idleBehavior: "promptRequired"}}}`
bounded by `STEER_ACP_TIMEOUT_MS` (30 s):

- `injected` → `200 {outcome: "injected", parentCommandId, latencyMs}`;
- `promptRequired`, `failed`, or an ACP error → `409 CONFLICT
  steer_no_active_turn` with `adapterOutcome`;
- `startedNewTurn` → the adapter started a turn nobody owns: the host sends
  `session/cancel` (best effort — the adapter decides when the turn stops) and
  cancels every pending permission of the session, then refuses
  `steer_no_active_turn` (`adapterOutcome: "startedNewTurn"`);
- not answered within 30 s → `409 CONFLICT steer_timeout`.

The steers of one session reach the adapter one at a time: a steer waits for
the previous one's answer, then re-runs the checks above. The 30 s is one
budget per steer, the wait included, so the host still answers inside the
manager's 45 s transport timeout; a steer that spent the budget waiting is
refused `steer_timeout` without an ACP call. A fence taken after the ACP call
answered is still `FENCED` — the manager converts, and if the adapter had
injected, the message is delivered at least once (ADR-182 EDGE-STR-09).

Every refusal of an admitted steer writes a `rejected` receipt; every outcome
emits the `session.command{kind: "session.steer"}` pair and replays by command
id (`x-maister-command-replayed`). The fence refusal, a missing envelope and
the unknown-session `503` are answered before any receipt and write neither.
While an ACP call is in flight the session holds a `steerInFlight` barrier:
the next `POST /sessions/:id/prompts` waits for every steer named before it
(bounded by the same 30 s) before writing to the adapter, so a steer aimed at
an earlier turn never lands in the next one. The steered output carries the
PARENT's `sourceCommandId`; the parent's receipt and span are unchanged.

Logs: INFO `steer-injected {sessionId, commandId, parentCommandId,
promptBytes, latencyMs}`, WARN `steer-refused {…, reason, adapterOutcome}`,
WARN `steer-timeout`, WARN `steer-started-unowned-turn`, ERROR
`steer-unowned-turn-cancel-failed`. Prompt text is never logged.

### `POST /model-catalog/resolve` _(Implemented — ADR-076)_

Model-discovery resolver. The body is a runner **draft**
(`{ adapter, provider, force? }`). The supervisor fans the
draft out across the registered `ModelSource`s whose `supports(draft)` is true —
the ACP active probe (primary), the provider listing API, the curated GLM list
(`anthropic_compatible`) — then **merges + dedupes by model `id`** and
caches the result in memory keyed by `(adapter, provider.kind, base_url, sorted
env-ref NAMES)`. The TTL and the probe timeout (~15 s) are code
constants, not env vars. `force: true` bypasses the cache and repopulates it.

Response: `{ models, sources, resolvedAt, ttlSeconds }`, where `models[]` carries
each id's accumulated `origins` and `sources[]` carries a per-source `status`
(`ok | skipped | error`). **Secret handling:** env-ref fields inside `provider`
are **bare** names; the supervisor resolves their values from `process.env` and
never returns or logs a secret. The plain `anthropic` / `openai` kinds carry no
env-ref field — the provider source reads the conventional host keys
(`ANTHROPIC_API_KEY` / `OPENAI_API_KEY`, see
[configuration.md](configuration.md)) and reports `status: "skipped"` when unset.

Status mapping (consistent with _a per-source failure never fails the resolve_):

- `200` — resolved. A single source's failure (missing env-ref, unreachable
  provider, probe reject/timeout, malformed decode) is reported in that
  source's `status`, not raised. The codex probe without non-interactive auth
  reports `status: "skipped"`.
- `409 { code: "PRECONDITION" }` — malformed draft (unknown adapter, an
  `env:`-prefixed or raw-secret value in an env-ref field, a malformed provider
  union).

The probe spawns the already-trusted adapter binary in an isolated tmp cwd,
handshakes promptless (`initialize` → `session/new`, **zero tokens**), reads
`NewSessionResponse.models`, and **tears the child down on every exit path**
(success, reject, parse error, timeout — `SIGTERM`, then `SIGKILL` after a
bounded grace if it has not exited). A **passive harvest** of the same `models`
from real `session/new` / `session/resume` responses merges into the same cache
entry for free (union by model id — it never replaces a resolved catalog and
never extends its TTL window). The web tier proxies this route through the admin-gated
`POST /api/admin/acp-runners/model-suggestions`. Full contract:
[`api/supervisor.openapi.yaml`](api/supervisor.openapi.yaml);
domain: [`system-analytics/model-catalog.md`](system-analytics/model-catalog.md).

### Durable event outbox (Implemented — ADR-167)

The supervisor writes externally observable events to its private SQLite
outbox before live publication. `GET /runtime-events` replays host-global
events after an exclusive decimal cursor and `POST /runtime-events/ack`
advances a stream-bound contiguous watermark. Each replay page is at most 500
events and 1 MiB. (Implemented — ADR-167 amendment 2026-09-25.) One connection
pages through the retained outbox until an empty page and then goes live; a
socket whose `write()` returns `false` pauses the subscriber until `drain`,
which resumes from the last sequence written. The route never closes a
connection on backpressure or at a page boundary; it closes only for
`disconnect`, `floor` (a catch-up read fell below the replay floor), `protocol`
(the stream was replaced or is corrupt, or a live event names another stream)
and `shutdown`, logging `runtime-event-stream-closed` with the cursor and reason
(`runtime-event-stream-paused` / `-resumed` at DEBUG). The manager acknowledges
once per committed batch, so `runtime-event-acknowledged` is logged per batch.
Startup audits iterate individual envelopes and verify persisted quota
counters against retained rows.
`GET /runtime-events/span?streamId&after&through` (Implemented — ADR-167 D5
amendment 2026-09-23) returns the same retained envelopes for the range
`(after, through]` as one bounded JSON page (`complete`, or `partial` with
`nextAfter`). It is read-only — it never ACKs, prunes or opens SSE — and takes no
command id, so the manager can prove contiguity and source binding over the whole
range. An open prompt's ACKed prefix may already be pruned (ADR-184); the
manager asks only from its own contiguous frontier upward. A foreign stream,
a pruned floor or a range past the highest emitted
sequence answers `200 unavailable` with `stream_identity_changed`,
`replay_floor_lost` or `beyond_emitted`; `after >= through` or any
non-canonical sequence (`abc`, `1.5`, `1e3`) is `409
PRECONDITION/invalid_event_span`. A range the host promises to retain but cannot
read — rows missing between the replay floor and the head, or a failed SQLite
store — is `503 EXECUTOR_UNAVAILABLE/runtime_storage_unavailable`; only the
failed store also turns the host unavailable. The manager's local-direct
transport reads every non-200, and any page whose `nextAfter` is not its last
row strictly inside the range, as `request_failed`, logs the cause as
`runtime-event-span-read-failed` (`failure: health | schema | identity | wire |
unexpected`, with the HTTP status, error code and reason or the first schema
issue path), and never throws.
The in-memory per-session SSE ring remains a local diagnostic surface only; it is neither browser replay nor
run-state authority. The supervisor no longer writes `run.events.jsonl`.

Pruning (Implemented — ADR-183) removes only confirmed-ACKed rows, oldest
first, as a contiguous prefix; an open v2 command's span no longer stops it
(ADR-184, Implemented — the manager reads a span's ACKed prefix from its own
canonical events). The 24 h replay
grace (`MAISTER_EVENT_ACK_GRACE_MS`) is the retention target: the hourly pass
prunes rows past it, and a `retained_pressure` pass — kicked after any
committed ACK, append or receipt that finds retained rows at the soft budget —
prunes ACKed rows before their grace until retained rows fall below the low
budget, 100 rows / 1 MiB per page with a yield between pages. Retained rows
never set `pressured`; only unacknowledged rows do. A pass that can prune
nothing logs `outbox-retained-pressure-prune-stalled` once per episode with
`retainedCount`, `unacknowledgedCount` and `acknowledgedThrough` — only
unacknowledged rows are left, so the manager is behind.

### Execution-host state store _(Implemented — ADR-166)_

The supervisor keeps a private `node:sqlite` database at
`<MAISTER_EXECUTION_HOST_STATE_DIR>/state.sqlite` (default
`<MAISTER_RUNTIME_ROOT>/.maister/execution-host/`; WAL,
`synchronous=FULL`) with durable tables including `host_identity` (the minted or
pinned `hostKey`), `run_fences` (`run_id, assignment_id, epoch`), `workspaces`
(adopted handles: `id, run_id, project_slug, kind, path, real_path, repo_path?,
run_dir, context_mounts?, adopted_at, released_at?`, one ACTIVE row per
`(run_id, real_path)` through the partial unique index `workspaces_active_uq`),
`command_receipts`, the durable host-global `runtime_event_streams` /
`runtime_event_outbox`, and a private `runtime_objects` registry. Runtime
object bytes live beside this store under `runtime-objects/`; only opaque IDs
and checksummed metadata cross its API. SQLite version 7 adds `budget_partition`
to retained events and transactional `runtime_event_budget` counters,
`runtime_event_pressure` hysteresis, `runtime_event_wallets`, serialized
`runtime_event_teardowns`, and temporary `runtime_event_frames` reservations.
The additive migration charges every existing event to the regular partition
without rewriting its envelope. Producer wallets persist across restart;
parser reservations expire with their owning process. Startup repairs accepted
producer commands using their original reserved credits; a lost request alone
does not authorize physical session retirement. Accepted receipts cannot expire
before that repair. Full command and
receipt retention eligibility remains S2.
Version 8 stores new ACK timestamps as compact contiguous ranges; the stream
watermark and partition counters commit with each range. Legacy per-row ACK
timestamps remain readable without rewriting retained event bodies. Pruning
deletes only the oldest eligible prefix, at most 100 rows and 1 MiB per
transaction; since ADR-183 the grace is cut short while retained rows are at
the soft budget (never for an unacknowledged row).
Runtime writes also pass the physical guard described in
[configuration](configuration.md#ab-stabilization-resource-budget-implemented).
Bounded durable writes such as `insertWorkspaceWait`, `failRuntimeObject`
and creation of the first event stream use one outer `storage.write` guard.
Helpers inside the transaction share that guard. Reading an existing stream
requires no write headroom. Capacity notification after commit can measure
storage again, independently of write admission.

Frame reservations use `storage.admit` to check reservation and write headroom
together. Releasing temporary frame credits and recording progress against
reserved producer files use `storage.writeTemporary`. These operations still
respect the unavailable latch and report storage failures without requiring
fresh write headroom.

`openHostState` configures `PRAGMA cache_size = -65536` and
`PRAGMA temp_store = MEMORY` alongside `WAL` and `synchronous = FULL`, and
amortizes healthy `physicalSnapshot()` checks (`<= 16` ops / `512 KiB` while
unpressured and `> 8 MiB` from every threshold; always fresh on pressure,
near-threshold, checkpoint, or `snapshot()`). `captureAcpFrames` fast-paths
complete in-memory newline-terminated lines without disk spooling while
retaining UTF-8 validation and drain spill, and batches up to 16 consecutive
ordinary text-update frames from one stdout chunk into a single SQLite
`BEGIN IMMEDIATE ... COMMIT`. Host-path payload safety shares
`runtime/host-path-safety.ts` with the web tier so code comments, JSX, and
single-segment route tokens stay inline while real POSIX roots, multi-segment
paths, and `file://` URIs offload to runtime objects (sealing `runtime_objects`
and `runtime_files` in one post-rename transaction).
A native SQLite/filesystem capacity or I/O failure stops live producers and
latches `GET /health` to `503 EXECUTOR_UNAVAILABLE` with
`runtime_storage_unavailable`. Existing receipts/events and unfinished captured
files remain for repair. The host does not publish a successful terminal event
when its commit failed. A fresh process must successfully open the repaired
store before admissions resume.
Version 9 adds `runtime_file_budget`, `runtime_file_wallets`, `runtime_files`
and `runtime_frame_file_credits`. Create admission reserves capture/teardown
and declared-output capacity in the receipt transaction. Logs, frame spools,
producer references and uploads reserve before writing; available uploads
reconcile their charge to actual bytes. A serialized writer token prevents
concurrent uploads or deletion of an active upload from releasing its capacity.
Startup inventories known files, interrupted object copies and logs from both
active and released workspace handles, using bounded pages and directory
buffers. Unknown files remain preserved and charged; a reservation overrun
refuses startup. File pressure shares producer pause/wake and credited teardown
with event pressure. ACK alone releases no file capacity. Size limits and the
remaining immutable-output sealing work are described in the canonical
[resource budget](configuration.md#ab-stabilization-resource-budget-implemented).
Version 13 adds host-private `runtime_objects.producer_path`, `sealed_device` and
`sealed_inode`.
Version 14 (Implemented — ADR-183) adds the pressure episode to
`runtime_event_pressure`: `since_ms`, `unacknowledged_count_at_start`,
`unacknowledged_bytes_at_start` (set on the 0→1 flip, cleared on 1→0) and
`episodes` (incremented on 1→0); a CHECK keeps `since_ms` non-null exactly while
`pressured = 1`.
The [object read contract](system-analytics/execution-runtime-objects.md#host-descriptor-verification-implemented)
requires a distinct producer seal, a full descriptor hash and a bounded response
spool before successful content delivery; missing/corrupt state commits with its
outbox event. Existing version-12 seals acquire identity through verified copying.
Version 16 adds `session_process_obligations`, keyed by original create command,
with immutable run/assignment/epoch/session identity, registered process group,
OS boot identity and PID namespace,
phase (`registered`, `unproven`, `released`) and registration/retirement times.
The host records a gated process group before permitting adapter execution.
After native exit and output drain, heartbeat releases that exact recorded
command/session/assignment owner when its captured OS boot and PID namespace
still match and the kernel positively reports whole-group absence (`ESRCH`).
This observation precedes terminal publication and sends no process signal.
Live descendants or unavailable observations retain the obligation for existing
scoped recovery. Historical unknown owners are not backfilled as retired.
Gate-start failures log the original bounded error identities and codes with
server-recorded command/session IDs. Raw error messages, paths, arguments,
environment and stderr stay excluded; the existing HTTP refusal remains intact.
Recovery observes that group without treating its numeric ID as authority to
signal another process. An active group or unavailable observation keeps the
original create unresolved; confirmed group retirement within the recorded PID
namespace permits exact-command settlement. A changed namespace alone proves
nothing about the old group. Scoped session reads attest this contract through
`X-Maister-Session-Ownership-Version: 1`; an older host's empty inventory is
insufficient proof.

The additive v15→v16 migration inventories legacy producer wallets, including
closed wallets whose old restart, compacted or pruned history cannot prove
physical retirement. Missing proof becomes `unproven`, retaining a null session
identity where it was never known. Only strict, uncontradicted `not_started`
evidence for an unbound create excludes that hold. The migration does
not invent a process group, completed preparation or safe retirement, and does
not rewrite historical terminal receipts. Every later startup also inventories
wallets missing a process obligation, covering death before registration and
unsafe legacy closure. Closed wallets with missing receipts retain independent
ownership evidence at the observation time; that timestamp is not an invented
process start. An open wallet with missing or inconsistent admission evidence
remains a corrupt-store refusal.
Such ownership holds are scoped to their run. An unknown legacy process can be
retired after a verified execution-host **OS reboot following identity capture**;
restarting only the Supervisor or changing its boot identifier is insufficient.
The host reads Linux's kernel boot ID or Darwin's kernel boot-session UUID itself;
no client flag or manual assessment can assert that proof. Unavailable identity
fails closed. Pending obligations prevent
receipt compaction; released obligations retain compact identity alongside the
existing permanent command tombstone and cannot reactivate that command. The
existing private state directory and Node 24 runtime provide storage and gating;
no new service, mount, environment variable or port is required.

The file carries a `PRAGMA user_version` (currently 31)
that gates in-place migrations at open: a version-0 store (inline
`UNIQUE (run_id, real_path)`, which blocked re-adoption after a release) is
rebuilt under the partial index with every row kept; a fresh store starts at
the current version. It is opened in `main.ts` BEFORE routes register — there
is no in-memory fallback. Two fatal boot errors:
`execution-host-key-conflict` (a `MAISTER_EXECUTION_HOST_KEY` pin that
differs from the stored key — remediation: unset the pin, or deliberately
wipe the state dir) and `execution-host-state-unwritable`. The web tier
never reads this directory. What survives a restart: the key, fences,
receipts, event replay/ACK watermark, object metadata, handles and process
obligations. The in-memory session registry does not survive; an adapter process
may survive an unexpected Supervisor death. If the directory
is lost, the host mints a new key (unless pinned) — the web registrar then
retires the idle old row or refuses registration while the old row still owns
non-terminal runs; fences restart at the first command; handles are
re-adopted lazily. Cross-host ACP resume is out of scope.

**Version 29 (Implemented, ADR-245 / ADR-246)** installs `non_run_command_receipts`
and `managed_project_checkouts` (`PROJECT_RECEIPTS_SCHEMA`) alongside
`workspaces.file_roots` in one forward transaction (upgrading both v28 lineages
forward to version 29). `workspaces.file_roots` stores the adopted directory and
optional repository identity so the Supervisor can verify the canonical path,
device, inode and birth time before and after each file read. Existing handles
retain their previous state: they can serve text and runtime objects but cannot
prove the original file roots, so finish the old workload, release its workspace
and adopt a fresh handle before using file references. The migration never
derives identity from the path present at upgrade time. Back up the state
directory before upgrading. Older binaries refuse version 29 with
`stream_corrupt`.

**Version 23 (Implemented, IDX-12)** adds `session_process_run_idx` on
`session_process_obligations (run_id, registered_at, command_id)`. The existing
partial index excludes released rows, so it cannot serve
`sessionProcessesForRun`, which reads every obligation of a run on each run
command. A fresh store creates the index with its schema; an older store gains it
in one `BEGIN IMMEDIATE` step that also sets `user_version = 23`. The step is
one-way for the binary: once a store carries `user_version = 23`, a supervisor
built for version 22 or older refuses it at open with `stream_corrupt` (`host
state schema is newer than this supervisor`). The same holds for every earlier
version bump; there is no downgrade path for the state directory.

Version 10 adds nullable request-schema, host-key, accepted-sequence and terminal
stream/sequence receipt bindings. New admissions hash the same JCS request v2
value as the manager, including the URL-selected target. Legacy rows retain
their original digest with null v2 metadata; reopen never fabricates missing
request or sequence identity. The public receipt v2 response and immutable
command-output manifest remain under implementation.

### Assigned-host MCP preparation (Implemented)

The assigned workload connects directly to selected HTTP MCP endpoints.
`POST /mcp/prepare` prepares an approved, pinned npm distribution under
the current assignment fence and returns a host receipt. A later session
start verifies the local cache before running the selected executable.
An operator probe uses the probed supervisor's own runtime and credentials.
On addressed assignments, the supervisor resolves its own MAIster facade
and connects to the configured Web origin with a scoped execution token.
Legacy adopted workspaces use the local facade command.

[API contract](api/supervisor.openapi.yaml) ·
[Placement and qualification](system-analytics/execution-hosts.md#mcp-placement-implemented) ·
[Operator settings](configuration.md#assigned-supervisor-mcps)

## Module layout

```
supervisor/
├── package.json
├── tsconfig.json                  # strict, ES2022, bundler resolution
├── eslint.config.mjs              # mirrors web/ (no-console, import/order, prettier)
├── vitest.workspace.ts            # unit | integration split
├── src/
│   ├── main.ts                    # Fastify boot, pino logger, graceful shutdown
│   ├── http-api.ts                # Fastify route composition barrel + re-exported helpers
│   ├── http-api/                  # domain route registrars, command runner, prompt engine, session-create, diagnostics-probe, context, types
│   ├── workspace-prepare-api.ts   # Fastify addressed-workspace preparation registrar facade
│   ├── workspace-prepare/         # admission-and-receipts, routes-reads, routes-lifecycle, routes-workloads-and-outputs
│   ├── git-policy.ts              # pure Git ref/URL policy leaf shared by workspace-source & managed-remote
│   ├── workspace-paths.ts         # pure confined workspace path leaf
│   ├── runtime-object-limits.ts   # pure runtime-object byte/path limit leaf
│   ├── spawn.ts                   # child_process.spawn dispatch; line-buffered stdout
│   ├── heartbeat.ts               # exit/error → session.exited/crashed + orphan watcher
│   ├── cost.ts                    # lenient JSON-parse → usage.recorded event
│   ├── registry.ts                # in-memory Map + per-session event ring buffer
│   ├── host-state.ts              # (Implemented — ADR-166) public barrel & openHostState entrypoint over node:sqlite store
│   ├── host-state/                # SQLite schema/migrations, context, bindings, fences-and-processes, outbox, pruner, receipts, runtime-files-and-objects, workspaces, types
│   ├── execution-fence.ts         # (Implemented — ADR-166) envelope fence rules + lower-epoch eviction
│   ├── command-receipts.ts        # (Implemented — ADR-166) receipt lookup / replay / in-flight join
│   ├── workspace-registry.ts      # (Implemented — ADR-166) POST /workspaces/adopt validation + handle resolution
│   ├── workspace-roots.ts         # (Implemented — ADR-166) MAISTER_WORKSPACE_ROOTS parsing
│   └── types.ts                   # Zod schemas + SessionEvent union + SupervisorError
└── test/
    └── fixtures/
        └── fake-acp.mjs           # stand-in for the real adapter binary in tests
```

## Errors

`SupervisorError` is internal to the supervisor (it does not extend
`MaisterError`, which is server-only inside web). It is translated to
JSON at the HTTP boundary.

| Code                   | HTTP                             | When                                                                                                                                                                                                                                                              |
| ---------------------- | -------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `PRECONDITION`         | 409 (or 404 for unknown session) | Validation failure, duplicate sessionId.                                                                                                                                                                                                                          |
| `SPAWN`                | 500                              | `child_process.spawn` failed (ENOENT, EACCES…).                                                                                                                                                                                                                   |
| `EXECUTOR_UNAVAILABLE` | 503                              | Adapter, required environment reference, or provider launch configuration is unavailable. Also reserved for future resource-cap rejections. Implemented.                                                                                                          |
| `ACP_PROTOCOL`         | 500                              | Wire-level failure while opening a session, sending a prompt, or delivering permission input.                                                                                                                                                                     |
| `CHECKPOINT`           | 500                              | Checkpoint or resume contract failure.                                                                                                                                                                                                                            |
| `CRASH`                | 500                              | Reserved for heartbeat-promoted crash conditions.                                                                                                                                                                                                                 |
| `FENCED`               | 409                              | **(Implemented — ADR-166)** `fence.assignmentEpoch` is below the host's persisted high-water for the run, or a session evicted by a higher epoch answered its pending prompt. Web maps it to `CONFLICT {details.reason: "assignment_fenced"}`; the driver yields. |
| `CONFLICT`             | 409                              | **(Implemented — ADR-182)** A `session.steer` refusal: `steer_unsupported`, `steer_no_active_turn` or `steer_timeout`. Definitive (never retried); web maps it to `CONFLICT` with the same `details`, and the manager converts the message into a queued one.                          |

`SupervisorErrorBody` **(Implemented — ADR-166)** carries an optional typed
`details` object (`reason`, `rule`, `field`, `mount`, `runId`, `commandEpoch`,
`hostEpoch`);
the reason tokens are listed in
[Error Taxonomy §Execution-host contract](error-taxonomy.md#execution-host-contract-implemented--adr-166).

The web client `web/lib/supervisor-client.ts` (the local-direct transport
behind `web/lib/execution-host/`) parses `{ code, message, details }`
from the body and re-throws as `MaisterError({ code, details })`. The
taxonomy of `MaisterError` lives in [Error Taxonomy](error-taxonomy.md).

## Cost accounting (canonical `usage.recorded`)

`cost.ts` observes the same stdout-line stream the SSE bridge uses,
JSON-parses each line **leniently** (silently skips non-JSON), and looks
for a `usage` object anywhere in the structure (top-level or nested,
bounded depth 8). When found, it publishes a redacted `usage.recorded` fact
to the durable host outbox:

```jsonc
{
  "ts": "2026-05-26T12:34:56.789Z",
  "sessionId": "uuid",
  "model": "claude-sonnet-4-6", // optional, scraped from same object tree
  "input_tokens": 100,
  "output_tokens": 200,
  "cache_creation_input_tokens": 5000,
  "cache_read_input_tokens": 0,
}
```

`usage.recorded` in the durable host outbox is the manager projection source
for UI and cost totals. The supervisor does not write a cost JSONL file.

`cache_creation_input_tokens` is the load-bearing field for ops:
the ACP spike findings (summary in root `CLAUDE.md` §ACP Spike Findings) measured
~$0.28 of cache-creation tokens per cross-process respawn. The 30-min
keep-alive window is the lever that controls this.

Records with no token fields are dropped (no `service_tier`-only rows).
JSON parse failures are silently skipped — the supervisor never crashes
on malformed adapter output.

## Configuration

All knobs are environment variables. Defaults assume a single-host
docker compose; production overrides go in `.env`.

| Var                                | Default                                                                 | Purpose                                                                                                                                                                                              |
| ---------------------------------- | ----------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `MAISTER_SUPERVISOR_PORT`          | `7777`                                                                  | Bind port on `0.0.0.0`.                                                                                                                                                                              |
| `MAISTER_SUPERVISOR_URL`           | `http://localhost:7777`                                                 | Read by `web/lib/supervisor-client.ts`.                                                                                                                                                              |
| `MAISTER_RUNTIME_ROOT`             | `process.cwd()`                                                         | Root under which `.maister/<slug>/runs/...` is written.                                                                                                                                              |
| `MAISTER_EXECUTION_HOST_STATE_DIR` | `<MAISTER_RUNTIME_ROOT>/.maister/execution-host/`                       | **(Implemented — ADR-166)** Supervisor-private `node:sqlite` state dir (identity, fences, handles, receipts). Unwritable → fatal boot error.                                                         |
| `MAISTER_EXECUTION_HOST_KEY`       | unset                                                                   | **(Implemented — ADR-166)** Optional identity pin (`^[A-Za-z0-9_-]{8,64}$`). Applied when no key is stored or equal to the stored key; a CONFLICTING pin refuses boot (exit 1).                      |
| `MAISTER_WORKSPACE_ROOTS`          | `~/.maister/worktrees:~/.maister/local:<MAISTER_RUNTIME_ROOT>/.maister` | **(Implemented — ADR-166)** Colon-separated absolute dirs a `git_worktree` / `directory` adoption must live under. MUST mirror a moved web `MAISTER_WORKTREES_ROOT` / `MAISTER_LOCAL_PACKAGES_ROOT`. |
| `MAISTER_HEARTBEAT_INTERVAL_MS`    | `5000`                                                                  | Orphan-child detection interval.                                                                                                                                                                     |
| `MAISTER_KILL_GRACE_MS`            | `5000`                                                                  | SIGTERM → SIGKILL grace per child on DELETE and graceful shutdown.                                                                                                                                   |
| `MAISTER_SHUTDOWN_GRACE_MS`        | `15000`                                                                 | Grace before SIGKILL during supervisor shutdown; the total deadline adds MAISTER_KILL_GRACE_MS and 5000 ms for output/HTTP cleanup.                                                                                                                                            |
| `MAISTER_PERMISSION_MAX_HOURS`     | `24`                                                                    | **(Implemented — ADR-180)** Absolute cap on a single pending permission. On expiry the host runs the graceful checkpoint teardown — never a reject. Parsed as a positive FLOAT (fractional values accepted; the integration lane uses sub-second caps); invalid → 24 with one WARN. |
| ~~`MAISTER_KEEPALIVE_MINUTES`~~     | —                                                                       | **(Implemented — ADR-180)** No longer read by the supervisor; it is a WEB variable (see [`configuration.md`](configuration.md)). Still set in the supervisor env → one boot WARN, never a refusal.    |
| `ANTHROPIC_BASE_URL`               | `https://api.anthropic.com`                                             | Process-wide default for Claude-compatible adapters. Platform runners should prefer typed provider config plus env refs.                                                                             |
| `ANTHROPIC_AUTH_TOKEN`             | unset                                                                   | Required when `ANTHROPIC_BASE_URL` points at a third-party (z.ai GLM, OpenRouter, …).                                                                                                                |
| `MAISTER_ADAPTER_BINARY_CLAUDE`    | unset                                                                   | Optional supervisor-side executable override for `claude`. When unset, PATH resolution uses `claude-agent-acp`.                                                                                      |
| `MAISTER_ADAPTER_BINARY_CODEX`     | unset                                                                   | Optional supervisor-side executable override for `codex`. When unset, PATH resolution uses `codex-acp`.                                                                                              |
| `MAISTER_ADAPTER_BINARY_GEMINI`    | unset                                                                   | Optional supervisor-side executable override for `gemini`. When unset, PATH resolution uses `gemini` plus the registry argv `--acp`.                                                                 |
| `MAISTER_ADAPTER_BINARY_OPENCODE`  | unset                                                                   | Optional supervisor-side executable override for `opencode`. When unset, PATH resolution uses `opencode` plus the registry argv `acp`.                                                               |
| `MAISTER_ADAPTER_BINARY_MIMO`      | unset                                                                   | Optional supervisor-side executable override for `mimo`. When unset, PATH resolution uses `mimo` plus the registry argv `acp`.                                                                       |
| `MAISTER_ADAPTER_BINARY_AGY`       | unset                                                                   | Optional supervisor-side executable override for `agy`. When unset, PATH resolution uses `agy` plus the registry argv `acp`.                                                                         |
| `MAISTER_ACP_HANDSHAKE_TIMEOUT_MS` | `30000`                                                                 | Positive integer ms (`<= 2147483647`) bounding ACP handshake RPCs (`initialize`, `newSession`, `resumeSession`, `setSessionConfigOption`) in live sessions, `acp_probe` model discovery, and `smoke:acp`. Invalid values raise `PRECONDITION`. |
| `LOG_LEVEL`                        | `debug`                                                                 | pino level: `trace`, `debug`, `info`, `warn`, `error`, `fatal`, or `silent`.                                                                                                                         |
| `MAISTER_IMPORT_ADMISSION_DIR`     | unset                                                                   | **(Implemented — S4.3)** With `MAISTER_IMPORT_ADMISSION_ID`, boots the maintenance import listener on `<dir>/admission/import.sock` (0600 in a 0700 operator-owned directory) for the Stage A → Stage B cut-over. Absent → no listener; the TCP port never serves the import routes. |
| `MAISTER_IMPORT_ADMISSION_ID`      | unset                                                                   | **(Implemented — S4.3)** The one import id admitted; each boot mints the next generation (`import_admission_enabled`) and a revoked generation cannot be reopened by any request.                          |

Secrets MUST NEVER appear in:

- SSE events visible to the browser
- canonical event payloads (verified in the integration test with a sentinel token)
- the incarnation `.log` file (sentinel-test enforced)
- the supervisor's own logs (env values are summarized as `hasEnv: true|false`, never echoed)

**Env merge semantics for the spawned child:** platform runner launch uses typed
runner env overrides. Raw values pass through literally; `env:NAME` values are
resolved by the supervisor. During migration, the legacy `executor.env` path
still exists.

The implemented path in `supervisor/src/spawn.ts` builds the child's env as
`{ ...process.env, ...executor.env, ...requestDerivedEnv,
...adapterLaunch.env }`. Before spawn, `provisionRunnerLaunch()` resolves typed
provider settings and `env:NAME` runner references into `executor.env`.

1. `process.env` — the supervisor's own env at startup (base).
2. `executor.env` — typed provider and runner env values resolved by the
   supervisor; this layer wins over ambient process values.
3. request-derived env — `MAISTER_CAPABILITY_PROFILE_PATH` and
   `MAISTER_CAPABILITY_INSTRUCTIONS_PATH` when present, plus
   `MAISTER_CONTEXT_REPOS` derived from the first-class `contextMounts[]`
   request field. **(Implemented — ADR-157)** Neither field is overloaded onto
   runner configuration.
4. `adapterLaunch.env` — run-scoped capability materializer output.
   It wins on collision so a run-scoped MCP/settings profile can point the
   adapter at the materialized files for that one session.

This means:

- `executor.env.ANTHROPIC_AUTH_TOKEN` wins over the supervisor's own
  `ANTHROPIC_AUTH_TOKEN`, which is what you want when pinning one particular
  executor through z.ai GLM, OpenRouter, etc. Designed
  `adapterLaunch.env` wins only for materializer-produced session-scoped
  values.
- Any provider env already present in the supervisor process is inherited by
  spawned adapter children unless overridden. The default platform-runner model
  treats ACP tools as configured in their own CLIs; MAIster only resolves env
  refs when an operator explicitly configures a compatible-provider, gateway,
  or gateway override. If you want to **deny** a supervisor process env value
  from reaching an executor, unset it in the supervisor's process env at
  startup; do not rely on `executor.env` to "shadow" values it doesn't list.
  Phase 2 may add an explicit allow-list mode.

## Running locally

```bash
# From repo root — the workspace is monorepo-wide.
pnpm install --frozen-lockfile

# Standalone (handy for tests / smoke):
pnpm --filter @maister/supervisor dev          # tsx watch src/main.ts
pnpm --filter @maister/supervisor start        # tsx src/main.ts (no watch)

# Database dependency (compose is Postgres-only in the local host-run path):
docker compose up -d postgres

# Hardened Postgres compose; use the deployment guide for systemd/nginx
# process wiring.
docker compose -f compose.yml -f compose.production.yml up -d postgres
```

When running locally without docker, the web tier defaults to
`http://localhost:7777` — start the supervisor first.

## Testing

```bash
pnpm --filter @maister/supervisor test:unit          # 30 tests: registry, types, cost, spawn
pnpm --filter @maister/supervisor test:integration   # 9 scenarios: lifecycle, SSE, crash, secret-redact
```

The integration test boots Fastify on an ephemeral port and spawns
`node test/fixtures/fake-acp.mjs` via `binaryOverride` so it never
needs the real adapter binaries on PATH. Same fixture is used by the
unit spawn test.

## ACP Wire Lifecycle

Claude ACP 0.95 may report an unknown context-window count as
`usage_update.used: null` when an Anthropic-compatible provider omits cache
counters. The supervisor retains this advisory frame in the raw stream and
does not publish a numeric context measurement. It still validates the
terminal prompt response and records any available token usage separately.

The supervisor speaks JSON-RPC via
`@agentclientprotocol/sdk@0.22.1`'s `ClientSideConnection` for every
session. `POST /sessions` creates the adapter process and ACP session;
`POST /sessions/:id/prompts` admits user or flow prompts; structured ACP
notifications are bridged over SSE; permission requests are held open
until the web tier calls `POST /sessions/:id/input`.

`POST /sessions` does not accept a `prompt` field. The envelope payload is:

```json
{
  "executionWorkspaceId": "ws_5f3a8a2b7e344f6d9d2c1d4e5f6a7b8c",
  "stepId": "plan",
  "runner": {
    "version": 1,
    "runnerId": "claude-code-default",
    "adapter": "claude",
    "capabilityAgent": "claude",
    "model": "claude-sonnet-4-6",
    "provider": { "kind": "anthropic" },
    "permissionPolicy": "default"
  },
  "executor": { "agent": "claude", "model": "claude-sonnet-4-6" },
  "resumeSessionId": "uuid-abc" // optional
}
```

During migration `executor` remains required for backward compatibility. When
`runner` is present, the supervisor uses the versioned runner intent as the
launch source of truth and derives the effective executor/env/argv from it.
`runner.env` values keep their stored form; the supervisor resolves only values
with the `env:` prefix and passes all other values literally.

For Claude, the explicit effective model takes precedence over inherited,
runner and adapter model environment values. The supervisor passes it as
`ANTHROPIC_MODEL` and as the SDK model option when it creates or resumes a
session. The `default` selection uses Claude's native model resolution.

The response includes the negotiated ACP session id:

```json
{ "sessionId": "...", "pid": 1234, "acpSessionId": "..." }
```

**Prompt admission endpoint:** `POST /sessions/:id/prompts`

```json
{ "stepId": "plan", "prompt": "..." }
```

Body validated by `SendPromptRequestSchema` (`stepId` must match
`^[A-Za-z0-9._-]+$`, `prompt ≤ 1 MB`). **(Designed — capability composer, FR-D5)**
the body MAY also carry an optional `contentBlocks` array (ACP `text` +
`resource_link`/`resource` blocks). A `runtime_object` block instead carries an
opaque object ID: the supervisor verifies its run and assignment epoch, resolves
the host-private file internally and normally forwards a confined ACP resource
link. For eligible Scratch images the host sends a bounded native ACP image
under the [Scratch delivery contract](system-analytics/scratch-input-delivery.md#delivery-and-acceptance-boundaries).
The manager never receives that path. Other ACP blocks are
forwarded unchanged after session-bound URI confinement. `prompt` stays the
plain-text equivalent. (Implemented — ADR-183) A prompt is a `new_work`
admission, refused `409 PRECONDITION {reason: event_outbox_backpressure,
outboxLimit}` under outbox pressure. A prompt whose session the host checkpoints mid-turn — the
producer pause bound below — settles `rejected` with `code: ACP_PROTOCOL` and
`details: {reason: "session_checkpointed", cause}`, written after the
session's `session.exited`. Response:

```json
{ "stopReason": "end_turn", "meta": null }
```

`stopReason` ∈ `end_turn | max_tokens | max_turn_requests | refusal`.
`cancelled` is not a successful supervisor prompt response. If an adapter
returns ACP prompt `stopReason: "cancelled"` for a direct prompt, the supervisor
maps it to `500 ACP_PROTOCOL`. User-initiated stop uses `DELETE /sessions/:id`;
checkpoint uses `POST /sessions/:id/checkpoint`; permission-deferred cancel uses
`POST /sessions/:id/input` with `action: "cancel"` and resolves only that
permission deferred.

**Permission input endpoint:** `POST /sessions/:id/input`
accepts `{ "action": "select", "requestId": "...", "optionId": "..." }`
or `{ "action": "cancel", "requestId": "..." }`. It is permission-only;
structured human/form HITL remains a web-side artifact workflow.

**Structured SSE event types** (in addition to `session.line`,
`session.exited`, `session.crashed`):

- `session.update` — carries the structured `acp.SessionNotification.update`
  payload (`agent_message_chunk`, `tool_call`, `plan`, etc.). The web tier
  decomposes these into run or scratch dialog artifacts.
- `session.permission_request` — emitted when the adapter asks for tool
  permission. The supervisor blocks the ACP request until web sends
  permission input, the session is checkpointed, or the absolute
  `MAISTER_PERMISSION_MAX_HOURS` cap elapses.

The legacy `session.line` event type stays — `cost.ts` and any other
raw-line consumer keep working unchanged. The supervisor tees stdout
through a `PassThrough` so both consumers see every chunk.

## Stage B durable data plane (Implemented — ADR-167)

`GET /capabilities` is additive and keeps `/health` protocol v1 unchanged.
It advertises `eventStream`, `asyncPrompt`, and `runtimeObjects`; admission
requires the complete canonical set. `GET /runtime-events` replays host-global SQLite outbox events strictly after
the decimal `Last-Event-ID`, `GET /runtime-events/span` serves the same
retained envelopes for one bounded `(after, through]` range as JSON (read-only,
ADR-167 D5 amendment), and `POST /runtime-events/ack` confirms an
absolute contiguous stream watermark. A socket is never lifecycle authority:
the host writes its outbox before publishing and the manager ACKs only after a
Postgres transaction commits.

`POST /sessions/{id}/prompts` is the durable asynchronous prompt-admission
route: its `202` confirms only the receipt and accepted event. The authoritative
terminal outcome is the canonical event stream plus `GET /commands/{id}`. The
singular long-lived prompt route was removed in B4.

Runtime objects use opaque `ro_<id>` values through reserve/upload/metadata/
single-range/read/delete contracts. Metadata may become canonical in Postgres;
host-local content never crosses the boundary as a filesystem path. A future
remote adapter preserves this contract but remote enrollment and a relay remain
out of scope. See [`api/supervisor.openapi.yaml`](api/supervisor.openapi.yaml),
[`api/async/execution-host-events.asyncapi.yaml`](api/async/execution-host-events.asyncapi.yaml),
and the ADR-167 analytics documents.

**Maintenance import listener (Implemented — S4.3–S4.6).** A second Fastify
instance on the Unix socket `<MAISTER_IMPORT_ADMISSION_DIR>/admission/import.sock`,
started only when both admission variables are set, serves the `maintenance-import`
routes of the OpenAPI contract: bounded progress (which names this host's key,
so the manager binds every catalogued import object to it — S4.8), exact chunk
upload, seal, sealed-object readback and admission revocation. It shares nothing with the TCP
app but the host state; every request carries the enabled generation and the
manifest digest, the host compares every item, offset and declared identity
against its own ledger before a byte lands, and a sealed import object is an
ordinary runtime object served by the ordinary content route. Raw source paths
never enter the protocol or the log. Procedure and phases:
[`system-analytics/execution-data-cutover.md`](system-analytics/execution-data-cutover.md);
operator runbook: [`deployment.md`](deployment.md#14-stage-b-execution-data-cut-over-upgrade-from-stage-a).

**Multi-window uploads, capability freshness, and `workspace_file_ref` (Implemented — ADR-245 / ADR-246).**
`GET /capabilities` sets `Vary: x-maister-capability-profile, x-maister-workspace-git-recovery, x-maister-execution-host-key`
and, when capability profile 2 is requested (`x-maister-capability-profile: 2`
or negotiated `capabilities.profile.v2`), includes `hostKey`, `bootId`,
`storeId`, `multiWindowUploadV2`, `workspaceFileRefV1`, and (when
`x-maister-workspace-git-recovery: 1` is sent) `workspaceGitRecovery` alongside the
validated `structuredAskMediaVersion` / `structuredAskFileRunners` tuple
(parsed by the shared hand-written TypeScript parser in
`runtime/structured-ask-capability.ts`; `hostKey`, `bootId`, and `storeId` are
coupled and required together whenever any profile-2 identity field or flag —
including `workspaceGitRecovery` — is present). Malformed `MAISTER_STRUCTURED_ASK_FILE_RUNNERS` (outside 1–20
unique `adapter:model` entries) degrades fail-closed with a WARN log and never
returns HTTP 500; installed workload service templates read it strictly in the
workload process (`/etc/maister-supervisor/workload.env` on Linux and macOS,
where starting the workload refreshes the macOS launchd plist; never in the
connector). Negotiated `delivery.object-upload.multi-window.v2` streams
outbound uploads up to 25 MiB across sequential ≤8 MiB
`HostWindowOffer`/`HostWindowAck` windows (`eob2` on WSS, `eot2` on HTTPS) into
one local workload `PUT /runtime-objects/{id}/content`, returning retryable
`503 EXECUTOR_UNAVAILABLE` (`runtime_object_upload_interrupted`) and preserving
`phase = "accepted"` receipts on mid-stream socket truncation for
restart-from-zero while committing terminal `rejected` on complete-length
digest mismatch. `DELETE /runtime-objects/{id}` validates the envelope before
checking object absence so `runtime_object_missing` records a rejected receipt
for lost-reserve recovery. Negotiated `type: "workspace_file_ref"` prompt blocks
(`{ type, relativePath, ordinal, name?, mimeType?, description? }`,
`additionalProperties: false`) resolve workspace-relative `file_path`
references on the owning supervisor using the native confinement helper
(`deploy/maister-confined-read.c` with `openat2`/`openat` on Linux/macOS and
the `read-confined` subcommand in `deploy/windows/` on Windows) into a
spool-budgeted, pinned turn-bound private read-only view stored in
`TurnWorkspaceViewStore` under `stateDirReal ?? runtimeRoot` (released per
session/workspace scope rather than wiping sibling sessions), blocking the
entire turn with `409 PRECONDITION` (`invalid_file_reference`) and zero ACP
invocations if any item fails verification. See
[`system-analytics/scratch-input-delivery.md`](system-analytics/scratch-input-delivery.md).

The production image sets `MAISTER_CONFINED_READ_BIN` to the bundled native
reader. A source checkout without a configured helper or release manifest
logs a startup warning when it uses the in-process reader. An invalid configured
or packaged helper fails closed. The Unix helper confines paths beneath the
workspace root and rejects symlinks. Operators must control which filesystems
they mount beneath that root.

## Limitations on POC

- **Trusted supervisor endpoints.** The legacy configuration keeps one active
  local host. Stage C supports a configured selected host and an additional
  trusted host. The local pilot uses separate Linux identities, SQLite stores
  and network namespaces. The current HTTP transport requires a trusted
  network boundary. Enrollment, relay transport and cross-host ACP resume
  belong to later stages.
- **Per-session diagnostic SSE replay is bounded** (1000 entries). Canonical
  browser/run replay instead comes from retained manager Postgres events.
- **No Cursor / Aider executors** — the supervisor supports the code-owned ACP
  adapter families `claude`, `codex`, `gemini`, `opencode`, `mimo`, and `agy`.
  Gemini, OpenCode, MiMo, and Antigravity (`agy`) remain gated by binary diagnostics and
  smoke-proven readiness before they can be treated as production launch
  targets.
- **No plugin sandboxing or trust UI** — POC trusts internal Flow
  sources; sandboxing is Phase 2.

## See Also

- [Configuration](configuration.md) — `maister.yaml` v2 + env vars
- [Error Taxonomy](error-taxonomy.md) — `MaisterError` codes the web tier raises after translation
- ACP Pivot Revision (2026-05-25, historical doc removed) — the multi-runner design that motivated the supervisor split
- ACP Spike Findings — adapter package versions and cross-process resume cost; summary in root `CLAUDE.md` §ACP Spike Findings
- [Architecture](../.ai-factory/ARCHITECTURE.md) — dependency rules; the supervisor↔web wire contract

Supervisor boot requires Node >=24.15.0 <25. Runtime pressure and projection settings have their canonical defaults in [configuration](configuration.md#ab-stabilization-resource-budget-implemented). SIGTERM/SIGINT stops admission and waits for child exit, pipe drain and durable terminal evidence before closing SQLite. Unconfirmed drain exits nonzero and leaves durable receipts for recovery.

## Operational agents

Operational agents use the existing session/input/permission protocol and assignment fences. Multiple permission requests retain separate request IDs, choices and delivery receipts; checkpoint continuation does not grant unanswered requests. No operational-kind-specific supervisor wire field or automatic approval is introduced.

### Remote operational integrity, worktrees, and company bindings (Implemented — ADR-251)

When Web sends the opt-in capability header `X-Maister-Operational-Workspace: 1` (with `X-Maister-Capability-Profile: 2`), `GET /capabilities` returns `operationalWorkspace: { version: 1, diagnosticArchive, worktreeBranch, companyWorkspace }`. Exact wire schemas are defined in [supervisor OpenAPI](api/supervisor.openapi.yaml) and [remote operational integrity](system-analytics/remote-operational-integrity.md).

- **Supervisor-owned integrity routes:** `POST /v1/workspaces/:handle/integrity/{capture,advance,verify}` execute `capture(0)`, `advance(1)`, and read-only quiescence-gated `verify` (`pre_create`, `pre_prompt`, `post_checkpoint`, `pre_resume`, `terminal`, `cleanup`) using Web's frozen per-command limits snapshot. Full private manifests live under `<stateDirReal>/operational-integrity/` (`0700`) and SQLite `v30` (`operational_integrity_snapshots`, `operational_integrity_commands`, `operational_worktree_branches`) outside agent mounts; private blobs are pruned only after Web commits and ACKs the canonical outbox event.
- **Exclusive operational worktree branches (`workspace.prepare.branch.v1`):** `POST /v1/workspaces/prepare` with `branch: { ref: "refs/heads/maister-op/{runId}", exclusive: true }` creates `refs/heads/maister-op/{runId}` via `git worktree add -b` at the frozen base commit, refusing any preexisting branch; `DELETE /v1/workspaces/:handle` deletes the branch with an expected-old SHA check.
- **Retained diagnostic preservation (`workspace.retained.diagnostic.v1`):** `POST /v1/workspaces/:handle/preserve` with `disposition: "diagnostic_archive"` seals bounded NDJSON diagnostic parts locally via `sealWorkspaceOutput` before `DELETE /v1/workspaces/:handle` removes the workspace; no remote Git push occurs.
- **Company workload bindings (SQLite `v31`):** `/_workload/company-bindings`, `/_workload/company-facade/:companyId`, `/_workload/company-runner-checks`, and `workspace.prepare.company.v1` (`emptyDirectory` with `companyId` and zero repository access) serve authorized company specialists and coordinator Flows. Legacy isolation-pilot tables (`session_isolation_scopes`) remain fail-closed rejected by `assertSupportedHostStore`.

## Offline session isolation on Darwin

The [execution isolation contract](system-analytics/execution-isolation.md)
defines the supported boundaries. Production startup has no qualified
driver. The normal session route rejects a protected request when that
qualification is absent. A request cannot choose the driver, its executable
or the private HOME.

The developer harness exercises the same HTTP routes with a preverified
offline fixture. A protected create reserves the workspace in SQLite v32
before native launch. The gate waits for durable registration. An applied
create binds the host session and the ACP handle. Stop can address the
registered owner while it still waits at the gate. A checkpoint can transfer
the original private HOME only after verified retirement and an authorized
successor claim in [SQLite v33](db/execution-isolation.md). The successor
receives a new physical scope and application receipt.

The [v34 companion owner](db/execution-isolation.md#protected-mcp-companion-in-sqlite-v34)
reserves an optional, separate MCP process under the same command. It
requires an independent retirement proof before the parent can release
its workspace. Upgrading a store does not enable protected MCP.

On a development Mac, use the supported supervisor Node version. Run
`pnpm --filter @maister/supervisor typecheck:isolation:darwin` for the
native fixtures, then `pnpm --filter @maister/supervisor test:isolation:darwin`.
For the Web path, run `pnpm --filter maister-web test:isolation:darwin`
with Docker available for PostgreSQL and standalone Node 24.15.0 on
`PATH`. The command builds the MCP bundle first. The protected stdio
bridge needs a runtime that can start without reading a package
manager's shared library tree. These checks use temporary jobs in the developer's launchd
domain. Installed-service acceptance requires a separate workload identity.

### Codex transport check on Darwin

Use a standalone Node 24.15.0 executable on the development Mac. The
[Codex fixture](../supervisor/test/isolation/darwin-codex.test.ts) copies
that executable, the pinned adapter and the matching Codex binary into a
temporary workspace. Run
`pnpm --filter @maister/supervisor test:isolation:darwin:codex`.

The test supplies a local HTTPS origin, a temporary CA and an explicit
loopback proxy. Expect two accepted tunnels and two requests. The first
client cancels after a partial response. Both sockets must close before
that client exits. A fresh client completes the second turn. The check
also expects a TLS trust failure. Each job gets its own listener. The
listener refuses an unrelated authority, a wrong port and a same-account
process outside the registered job. Both jobs must stop before the native
deadline. See [connection ownership](system-analytics/execution-isolation.md#connection-ownership)
for the separate production requirements.

### Command and preview qualification

The Darwin suite exercises offline Flow commands, addressed receipt replay
and cancellation, a project setup fixture and a private tool cache fixture.
Their [supported scopes](system-analytics/execution-isolation.md#commands-and-independent-authorities)
are independent. Running the suite leaves ordinary protected admission disabled.

To check the SQLite upgrade, set `MAISTER_SQLITE_PREDECESSOR_ROOT` to a
trusted v31 source checkout with its dependencies installed. From the candidate
run `pnpm --filter @maister/supervisor test:isolation:upgrade`. The test
executes code from both checkouts against a disposable store. It verifies
retained ownership after upgrade and refusal by the older reader.

For the Docker preview lifetime check, set `MAISTER_R3_LIVE_TEST_IMAGE` to a
trusted local image containing `/usr/bin/node`. Run
`pnpm --filter @maister/supervisor test:isolation:preview`. The disposable
container has no network, published port or source mount. The test exercises
lease ownership, cancellation, a live stream and an idle relay before container
retirement. It does not require an installed workload service.

On Linux, run `pnpm --filter @maister/supervisor test:isolation:linux:peer`
as a non-root developer with Node, a C compiler and a readable cgroup v2
hierarchy. This checks an actual Unix peer in its current group and rejects
an unrelated group, UID and destination. The SQLite case checks that closing
the listener and exiting the client leave ownership intact until an explicit
fixture receipt arrives. The installed preflight below checks kernel retirement
separately. The approved socket inside a sandboxed workload still needs
service qualification.

## Installed workload isolation preflight on Ubuntu

**Implemented harness.** Run the portable checks with `python3 scripts/test-qualify-ubuntu-isolation.py`.
Native qualification is a separate test on a disposable Ubuntu 24.04 guest with the signed supervisor installed. Both installed services must be live in the test environment. The workload and connector must run under their distinct service accounts. Use the distribution Bubblewrap build with `--disable-userns` and `--assert-userns-disabled`. Keep Ubuntu’s AppArmor and restricted unprivileged user namespaces enabled.

Run these commands on the disposable guest from the candidate checkout after installation and test enrollment. The [qualification-only drop-in](../scripts/fixtures/ubuntu-isolation/qualification.conf) adds delegation and runs the probe from systemd’s `.control` leaf. The [packaged workload unit](../deploy/maister-supervisor-workload.service) supplies the service identity, filesystem restrictions, `NoNewPrivileges=true` and `UMask=0077`.

```sh
sudo install -D -o root -g root -m 0644 scripts/qualify-ubuntu-isolation.py /opt/maister-isolation-qualification/qualify-ubuntu-isolation.py
sudo install -o root -g root -m 0644 scripts/fixtures/ubuntu-isolation/workspace_probe.py /opt/maister-isolation-qualification/
sudo install -o root -g root -m 0644 supervisor/native/maister-linux-launcher supervisor/native/maister_linux_scope.py supervisor/native/maister_linux_workspace.py /opt/maister-isolation-qualification/
sudo install -D -o root -g root -m 0644 scripts/fixtures/ubuntu-isolation/qualification.conf /etc/systemd/system/maister-supervisor-workload.service.d/90-isolation-qualification.conf
sudo apparmor_parser -r scripts/isolation-linux-bwrap.apparmor
sudo systemctl daemon-reload
sudo systemctl restart maister-supervisor-workload.service maister-supervisor-connector.service
sudo systemctl reload maister-supervisor-workload.service
sudo journalctl -u maister-supervisor-workload.service --since '-5 minutes' --no-pager
```

The probe checks the installed Node entry point, process identities, empty controller parent and separate service leaves. It enables only missing `cpu`, `memory` and `pids` controllers within the disposable delegation and its empty `workloads` intermediate group. It binds a gated Bubblewrap process to a new leaf below `workloads` with bounded limits. It verifies private namespaces, dropped capabilities, the narrow AppArmor profile, and the absence of Bubblewrap and both service-state roots inside the sandbox. A passing native receipt requires the probe leaf to be gone and the delegated controllers restored. The probe reuses an empty workload-owned `workloads` directory when provisioned for subsequent runtime tests. Otherwise it creates and removes the intermediate group for this probe. An unverified native failure retains the private fixture and its recorded scope witnesses for recovery. A retained child group prevents a new probe. The [workspace witness](../scripts/fixtures/ubuntu-isolation/workspace_probe.py) runs before the delegated controllers are restored. It uses two linked Git worktrees to check `none`, `repo_read` and `worktree`, nested read-only overlays and the Git pointer, sealed inputs, and one preallocated producer per scope. A positive parent-side loopback request establishes the listener before isolated calls are denied. Each worker requires exact native registration before release, including a refusal when the generation changes after registration. The scope witness reopens its cgroup owner on the same boot and retires a populated scope while independently verifying that its sibling stays live.

After the sibling leader exits, the preflight reopens its recorded scope and
checks that the detached descendant alone keeps the leaf populated. It
refuses retirement until the descendant exits on a private Unix socket
signal and the original leaf is verified empty and removed. Require
`detachedPeerPopulation` equal to `[1, 0]` and a `detachedPeerRetirementDigest`
bound to that scope and both observations in the installed receipt.

Collect the receipt against the candidate build and installed guest. The fixture records hashes of the trusted staged qualification files. The same-boot cgroup check reopens retained evidence inside the installed service’s native control environment. Full service restart, upgraded installations, and production coding acceptance require separate native evidence.

## Configured stand operation transport

[Stand maintenance](system-analytics/stand-maintenance.md) extends the existing execution-host boundary with five routes; exact envelopes are in [supervisor OpenAPI](api/supervisor.openapi.yaml).

- `POST /stand-operations/dispatch` sends one restart command under the active run fence. The existing command/receipt ledger retains it with a typed stand-operation owner, never a new command/attempt ledger.
- `POST /stand-operations/receipt` reads the original helper receipt under a current recovery permit.
- `POST /stand-operations/observe` observes the exact configured unit before a restart under a current reconciliation permit.
- `POST /stand-operations/verify` observes independent health with a fresh platform nonce.
- `POST /stand-operations/logs` reads sanitized logs under a current operation-bound logs permit.

The read routes use an operation-bound permit and the historical origin run, not a released session fence. The target endpoint, credential and unit come only from frozen server configuration; the helper is resolved from the target incarnation and pinned.
