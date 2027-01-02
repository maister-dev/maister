---
title: "MCP servers, bindings, and secrets"
description: "Register MCP servers, resolve package requirements per project, use environment references, and test trust and readiness."
---

MAIster manages MCP servers at three scopes: an installation-wide server
catalog, project bindings and local servers, and requirements shipped inside
Flow packages. A Flow names a logical MCP ID, and each project selects the
concrete server behind it.

## Prerequisites

- Global `admin` access to create or trust platform MCP servers.
- Project `admin` or `owner` access to create bindings and overlays.
- Secret values present in the supervisor environment.

## Connect an external client to MAIster

Set `MAISTER_MCP_TOOLSET=personal-assistant` for a personal assistant or
`MAISTER_MCP_TOOLSET=project-integration` for project automation. Restart
the MCP process. An unset or empty value preserves the legacy catalog.
An unknown name prevents startup.

For stdio supply `MAISTER_ACCESS_TOKEN` or `MAISTER_PROJECT_TOKEN`.
For Streamable HTTP send exactly one `Authorization: Bearer <token>` header
on every `POST /mcp`, including initialization. No session ID is required.
When exposing Streamable HTTP behind a reverse proxy on a non-loopback
hostname, set `MCP_ALLOWED_HOSTS` to the proxy hostname(s) (and
`MCP_ALLOWED_ORIGINS` if browser clients send an `Origin` header); otherwise
`/mcp` rejects non-loopback `Host`/`Origin` headers with HTTP 403.
Check `tools/list` and call `task_list` with `{"slug":"my-project"}`, using
the slug of a project you can read.
A missing header returns HTTP 401. For a refused tool inspect `isError`
and `_meta.httpStatus`. Reconcile a write before retrying it.

### List tasks with the current credential

Project agents such as Triager, Flow runs and the personal Librarian pass
only `slug` to `task_list`. This returns tasks across all statuses. Omit
`limit`, `status`, `cursor` and `pagination` from their instructions.

External clients with a [personal or project API token](/administration/users-tokens-and-access)
and `tasks:read` can add `"pagination":"snapshot"` to request pages. Keep
`slug`, `status` and `limit` unchanged when passing `nextCursor` as `cursor`.
On `external_resync_required`, start a new snapshot.

### Find a project agent

Grant `agents:read` explicitly. User tokens also require repository file access. Call `agent_list` with the project `slug`, then `agent_get` with that slug and the selected `agentId`. Check `attached`, `enabled` and `blockers`. A package can be installed while its agent is still unavailable for launch.

To change a binding, grant `agents:configure` to a user token whose owner can edit project settings. Call `agent_binding_preview` with the project `slug`, `agentId`, `installRevision` and one of these `action` values.

- `attach` requires `enabled`. Omit `runnerOverrideId` to inherit the runner.
- `update` requires `linkId`, `expectedRevision` from `linkRevision`, `schedulesRevision` and at least one setting to change. Set `runnerOverrideId` to `null` to clear an override.
- `detach` requires the same link ID and revisions as `update`. Omit all settings. Include `clearAssignedTasks` only for this action.

Review the impact. Call `agent_attach` (with `expectedAbsent: true`), `agent_update` or `agent_detach` with the same fields except `action`, the returned `digest` as `impactDigest` and a unique `operationKey`. Retry a timeout with the same request and key. After a conflict reload the binding and preview again.

To invoke the agent, grant `agents:launch` to a user who can launch Runs. Send `effectiveRevision` from `agent_get` to `agent_preflight`. Check the blockers and send the same selection with a fresh `operationKey` to `agent_launch`. For a task, include `runs:launch`, `taskId`, `intent: automatic` and `schemaVersion` 1 or 2 according to the placement policy. Follow `open_web` to finish protected choices in the project. Grant `runs:read` to follow execution. Use Web for standalone Flow carriers or worktrees that need local Git preparation.

Use `schedule_list` with a project slug to find one-time launches, recurring tasks and agent rules including mentions. In `schedule_preview` put the matching draft inside `schedule`. Supply `from` as an optional timestamp with an offset to check the next occurrences across a clock change. It only affects the preview.

For one-time launches, read the task revision with `task_get`. Send it as a string in `targetRevision` together with `taskId`, an offset timestamp `at` and `timezone` to `scheduled_launch_preview`. Check the next occurrence before calling `scheduled_launch_create` with a new `operationKey`. For changes copy the quoted `etag` from `scheduled_launch_get` into `ifMatch`. Grant `schedules:read` for inspection, `schedules:manage` for configuration and `schedules:trigger` for `scheduled_launch_run_now`. Check dispatch in `scheduled_launch_attempts`. Reuse the same key after a lost response.

For recurring tasks, preview with `task_schedule_preview` and save with `task_schedule_create`. Use `task_schedule_update` with the full schedule, its current `expectedRevision` and `enabled` set to false to pause. Check `task_schedule_attempts` after a manual fire. Even a successful HTTP response can report `launch_failed`.

For agent rules, use the `binding` fields from `agent_schedule_list` even when it returns no rules. For specialist cron and event sources, set `reviewForAssignments` only after confirming the source. An empty `context` list keeps the producing Run private. Send one rule to `agent_schedule_preview`. Review its impact and add the returned digest as `guard.impactDigest` alongside those fields in `guard`. Use `agent_schedule_create` with the rule and a fresh key. For edits include the matching rule ID and latest revision. For deletion preview an empty rule list with the schedule ID. Manual cron fires use `runNowGuard` and keep the next automatic occurrence.

Call `agent_attempts` with `agents:read` and `runs:read`. Check the outcome and result validity separately. When retry is offered, send `attemptId` and `retrySelector` to `agent_retry` with a new `operationKey`. Keep the same key if the response is lost. Retry also needs `agents:launch` and `runs:recover`. For a task, include `runs:launch` and follow any Web review request.

## Three scopes

| Scope | Owner | Purpose |
| --- | --- | --- |
| Platform | Global administrator | Reusable host-wide catalog of `stdio`, `sse`, and `http` servers. |
| Project | Project administrator | Project bindings, project-local servers, and per-project configuration overlays. |
| Flow package | Package author | Portable requirements or server templates, with no installation-specific secrets. |

Without a project binding, MAIster checks project, then platform, then package
definitions in order. An enabled binding overrides that order. A disabled
binding opts out and makes the logical reference unavailable in that project.

## Keep secret values out of MAIster data

MCP environment and header entries are **name and value** pairs. Every value
takes one of two forms:

- A **reference** such as `env:GITHUB_TOKEN`: MAIster stores only the reference
  name, and the execution host fills in the value on server start or
  connection. Set `GITHUB_TOKEN` in the supervisor service environment on every
  host that can run that MCP server.
- A **literal** such as `FASTMCP_LOG_LEVEL=ERROR`: MAIster stores and sends the
  string as typed, treating it as non-secret data.

MAIster performs no template substitution inside values. `${HOME}` reaches the
server as those eight characters.

Use a reference for any secret. Keep API keys out of `flow.yaml`, package
files, project forms, URLs, and arguments. Client-visible snapshots and logs
keep references untouched, so the backing value never leaks into them. Anyone
who can read the catalog can see literal values, so the form displays an inline
warning if a literal sits under a credential-shaped name (`*_TOKEN`,
`*_API_KEY`, `Authorization`, and similar). The form warns without blocking
save.

For servers requiring bearer authentication, fill the **Bearer token env**
field with an `env:NAME` reference. The execution host builds `Authorization:
Bearer <value>` from that reference. Setting both **Bearer token env** and a
custom `Authorization` header fails validation.

A project overlay replaces the **value** of a slot declared by the server while
keeping the slot name fixed, since the server owns that contract. Two projects
can point the same slot to different credentials, or one project can supply a
plain literal such as another `GH_HOST`, without cloning the server or exposing
either secret.

## Register a platform MCP server

1. Open **MCPs** as a global administrator.
2. Enter the logical ID and supported agent families.
3. Choose `stdio`, `sse`, or `http`, then fill in the command or URL fields.
   The MCP specification deprecated `sse`, and Codex runners cannot use `sse`
   at all; prefer `http`.
4. Add environment rows for `stdio`, or header rows for `sse`/`http`, plus a
   **Bearer token env** reference if the server needs bearer auth.
5. Leave the server untrusted until you review its source and command.
6. Trust and enable the server.
7. Run **Test connection** and check the initialization result and latency.

An untrusted `stdio` server appears in the catalog, yet MAIster refuses to run
or probe it. A failed probe records an actionable reason and terminates any
child process it spawned.

## Resolve requirements in a project

Open **Project → MCPs**. The requirements ledger gathers attached package
requirements, enabled Flow node requirements, and attached platform-agent
profiles. MAIster marks each logical reference as bound, auto-resolved,
unbound, misconfigured, or not ready.

![Project MCPs tab showing bound MCP requirements, configure controls, and Test connection](/assets/screens/en/project-mcps.png)

For each unresolved required reference:

1. Pick a compatible platform, project, or package target.
2. Connect the binding.
3. Add a project overlay if the target's default values do not match this
   project; the overlay replaces a slot's value and keeps its name.
4. Run **Test connection** in the project context.
5. Confirm that the requirement turns ready.

Flow nodes separate required MCPs from additional ones. An unresolved required
MCP blocks launch. MAIster omits an unavailable additional MCP and marks it as
withheld so the Run explains the reduced toolset. A transport unsupported by
the launching agent counts as unavailable: a required `sse` server on a Codex
runner blocks launch before MAIster creates a workspace, and an additional
`sse` server shows as withheld with the reason on the Run.

## Catalog-imported MCPs, package scope, and host approval

Flow Studio can import public Streamable HTTP and exact-version npm `stdio` MCP
servers directly from the official MCP Registry or approved GitHub repos (see
[Assemble packages with public skills and MCPs](/studio/skills-and-mcp-catalog)).

- **Package vs. project scope** — Imported package MCPs start scoped to their
  owning package so specialized servers do not leak into unrelated sessions.
  Switch **Share this MCP across project sessions** on in the package, or
  override scope per project in **Project → MCPs**.
- **Assigned-host execution and digest approval** — Both HTTP and `stdio` MCP
  servers run on the **assigned execution host**, not on the web server. For
  catalog-imported npm `stdio` servers, copy the SHA-256 **Runtime approval
  digest** shown in Studio into `MAISTER_MCP_ALLOWED_DIGESTS` on every eligible
  supervisor host, keep `MAISTER_MCP_CACHE_DIR` on host-owned persistent
  storage, and provide per-server secrets locally via
  `env:MAISTER_MCP_SECRET_<NAME>`. See
  [Prepare the selected MCP servers](/operations/execution-hosts#prepare-the-selected-mcp-servers).

## Check a remote project's tools

Run the project check on the intended execution host. Configure the referenced environment variables and any required command on that host. Check the approved server binding and whether the selected adapter supports its transport. For a platform tool such as `ask_human`, verify that the workload can reach the approved HTTPS API address. Keep credentials out of Git URLs and project files.

## Use MCP from Flow Studio

In a node's settings, pick MCP references from the package- and project-aware
selector. Package definitions stay portable because they carry logical IDs and
environment references. Prefilling a template from a platform server turns
literals into references, so shared packages never carry your local values. The
project binding and execution host supply local runtime details.

MAIster snapshots the resolved MCP set on the Run. Later binding edits never
alter what a past Run used.

## Inspect a Human request with personal tooling

Create a personal API token in your account and select the Human response
permission if the client should submit decisions. Include the Inbox read
permission to discover requests. Select changed-file or artifact read access
only if the client needs to inspect the originating Run. When a tool requests a resource, MAIster checks the
token scopes and the owner's current access. Listing tools does not grant
access. With `MAISTER_HUMAN_HITL_SESSION_ONLY=true`, use the browser to
answer Human requests. Token-based delivery retries are also disabled.

In the personal MCP toolset, start with `hitl_inbox`. Enable `hitl:read` to use
`hitl_list` and search a question's catalogs with `hitl_lookup_options`. Some
catalogs have an additional scope. Use `run_changes` to get
the changed paths and a source witness. Pass that witness to `run_diff` or
`run_changed_file`. Use `run_artifacts` and `run_artifact_text` for text
evidence. If the source changes, refresh the list before using its preview.
For review rework, get both current fingerprints from `hitl_review_preview`
before calling `hitl_respond`. The Run displays **via API token** with the
recorded answer. Instance policy can require browser approval.

## Failure signals

| Signal | What to check |
| --- | --- |
| Unbound | Connect the logical requirement to a target in **Project → MCPs**. |
| Misconfigured | Fix a missing slot or an overlay naming an undeclared environment or header field. |
| Not ready | Check the transport, URL or command, environment references, supported adapter, and latest probe. |
| Untrusted | Review and trust the platform definition; MAIster offers no per-launch bypass. |
| Withheld | Open the Run's capability details to see why MAIster excluded an optional server. |

## Answer a Structured Ask v2 request

Use a global personal token with `hitl:inbox:read`, `hitl:read` and explicit
`hitl:respond:human`. Read the current form, including correction fields.
A live permission also needs `hitl:respond`. Keep browser-only choices in Web.

For a file field, add `runs:media:read` and `hitl:attachments:upload`. Reserve
the draft with `hitl_media_upload_reserve`. Send the original bytes by HTTP
PUT to the returned same-origin `contentPath` with bearer authentication,
`application/octet-stream` and `Content-Digest`. Disable redirects. Respect
the field limit and the 32 MiB combined answer limit. Check
`hitl_media_upload_status` for `sealed` and use its `attachmentId` in the answer.

After `hitl_respond`, query `hitl_answer_get` even if the question has left the
Inbox. Check delivery, file delivery and continuation independently. If
`retryAllowed` is true, call `hitl_delivery_retry` with the original token,
Run and question IDs and `acceptedId`. Never send a new decision to recover
delivery. Follow a successor only when its locator is visible.

## Recover an operation after a disconnect

Initialize MCP and use the negotiated protocol version on subsequent HTTP
requests. For example, a client negotiating `2025-03-26` sends
`MCP-Protocol-Version: 2025-03-26`. API paths use `/api/v1/ext`.

For writes that issue `_meta.operationId` or `X-Maister-Operation-Id`, call
`operation_get` with that ID using the same token. If the acknowledgement was
lost, supply the original `kind`, `version`, `destination` and `key` together.
Keep each key unique. Terminal receipts expire after 30 days and the key
stays reserved. Decisions, signals and agreements have their own receipts.

## Related guides

- [Configure ACP runners](/administration/runners-and-models)
- [Flow Studio and packages](/studio/flow-studio-and-packages)
- [Flow manifest reference](/reference/flow-manifest)
