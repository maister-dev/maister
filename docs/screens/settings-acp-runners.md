# Settings — ACP runners

- **Type:** screen / admin block.
- **Route:** `/settings` (the ACP runner catalog section requires a global admin).
- **Status:** Implemented.
- **Source:** `web/app/(app)/settings/page.tsx`,
  `web/components/settings/{acp-runners-panel,acp-runner-modal,execution-isolation-settings,isolation-policy-field}.tsx`,
  `web/lib/execution-isolation/settings.ts`.

## JTBD

When I administer the platform, I want to manage which ACP-capable coding
agents can launch on this host, how each runner reaches its provider, and which
environment references it passes to the spawned adapter — so project and Flow
launches use a known, editable runtime profile.

## Roles & capabilities

| Role          | Access                                                                                                |
| ------------- | ----------------------------------------------------------------------------------------------------- |
| Global admin  | Full ACP runner catalog, create/edit/delete, enable/disable, default-runner selection                 |
| Everyone else | [Personal execution hosts](settings-personal-execution-hosts.md) only. The runner catalog is hidden. |

Admin API routes recheck `requireGlobalRole("admin")`. The
[project host settings](projects/project-settings-execution-hosts.md)
show readiness on the selected enrolled host separately.

## Navigation

- **Entry:** Settings in the [left rail](chrome/left-rail.md), the
  runner readiness popover, and any "configure runner" action that lands on
  `/settings`.
- **Within:** "Add runner", preset actions, and per-row edit open the
  `AcpRunnerModal`; default-runner selection stays on the panel.
- **Exit:** project and run launch surfaces use the saved runner ids, but do not
  edit platform runner definitions.

```mermaid
flowchart TD
    Rail["Left rail / runner readiness"] --> Settings["/settings"]
    Settings --> Panel["ACP runners panel"]
    Panel --> Modal["Create/edit runner modal"]
    Modal --> Save["POST/PATCH /api/admin/acp-runners"]
    Save --> Panel
    Panel --> Default["PATCH /api/admin/acp-runners defaultRunnerId"]
```

## Layout & regions

The ACP runner catalog appears as an admin data-management block: configured
runners, adapter/readiness details, default-runner controls, and row actions.
Edits happen in `AcpRunnerModal`.

Each row/details area separates three signals:

- **Ready** — the runner can be selected for normal launches.
- **Generic smoke** — cached ACP initialize/newSession evidence; pending or
  skipped generic smoke is advisory unless it is an explicit error.
- **Read-only capable** — descriptor support plus ok
  `smoke.readOnlySession` evidence when the adapter descriptor marks
  read-only-session smoke as required.

ADR-133 adds explicit read-only evidence states (Implemented): not required,
missing/pending, stale by age, stale by probe version, error, and ok. Details
show `checkedAt` when present and one remediation for evidence-required
adapters: run the supported `smoke:acp --read-only-session` probe. Normal
Ready remains separate from read-only eligibility.

The modal contains:

- identity and adapter/model controls;
- provider-specific fields (`baseUrl`, `authToken`, `apiKey`, Google fields,
  wire API);
- **env overrides** — editable rows where the left field is the child adapter
  env var name and the right field is either a raw value or an `env:NAME`
  reference resolved by the supervisor host at launch;
- permission policy, sidecar, enabled state, and delete affordances.

The editor keeps Save and Cancel in its footer while the fields scroll. Delete
from a row or the editor opens the same confirmation and names the runner.
A refusal keeps the confirmation open and points to the usage checks.

Env override rows accept literal values. For example, a Claude runner may store
`ANTHROPIC_MODEL -> claude-opus-4-1` to pass that exact value, or
`ANTHROPIC_MODEL -> env:CLAUDE_CODE_MODEL` to make the supervisor resolve
`CLAUDE_CODE_MODEL` from its own process environment.

The rows are rendered by the shared `KeyValueRows` control
(`web/components/settings/key-value-rows.tsx`), extracted from this modal in
ADR-179 and reused unchanged here. Its labels are passed as props, so this
surface keeps its own `settings` strings and its behavior is identical. The same
control now backs the platform MCP modal ([`mcps.md`](mcps.md)), the project MCP
modal, the MCP overlay dialog, and the Studio MCP template editor — and those
surfaces use the same `literal | env:NAME` grammar this one has always used.

### Execution isolation settings (Implemented)

Platform administrators edit **Platform execution isolation ceiling** on Settings
and **Runner execution isolation policy** when creating or editing an ACP
runner. Choose **Inherit** to clear the policy or **Set restrictions** to
configure network and workspace access. **Advanced grants and limits** exposes
the policy JSON. An omitted field inherits its value. An explicit empty grant
list denies all grants in that list.

The editor shows the saved revision. An isolation change on the runner form
commits with the other runner changes. A revision conflict asks the administrator
to reload before saving again. Required isolation is disabled by default.
The settings service refuses a write that requires it and the editor asks the
administrator to omit `required`. Development tests and installed qualification
are separate release evidence. [Execution isolation contract](../system-analytics/execution-isolation.md)

### Librarian card (Implemented — ADR-185)

A separate card on the same admin surface configures the personal librarian for
the whole platform (`platform_runtime_settings.librarian_enabled`,
`librarian_runner_id`). It contains:

- **Enable toggle** — turning it off stops admission of new turns only: a
  running turn finishes or reaches its deadline, queued messages stay queued and
  visible to their owners, admitted operations still reconcile, and nothing is
  deleted. Turning it on with no ready runner is allowed; the readiness line
  then says why no turn can start.
- **Runner select** — lists only enabled runners that are **Ready** and
  **Read-only capable** (the same signal the catalog rows show above) and never
  one with `dangerously_skip_permissions` (available as opt-in on `claude` and
  `agy`, always refused here); in this release only the `claude` adapter family
  qualifies (`codex` awaits verified built-in denial; `gemini`, `opencode`,
  `mimo`, and `agy` report unsupported). A runner that is not eligible is shown
  disabled with its reason rather than hidden.
- **Readiness line** — one of: ready (with the runner's name), **not
  configured** (no runner, or the selected runner was deleted — the column is
  `ON DELETE SET NULL`), runner not ready or no longer read-only capable (with
  the catalog's remediation), or disabled. It is the same readiness the panel's
  disabled and no-runner states report to users.

Every disabled control states its reason. Saving writes both fields in one
request. Behaviour:
[`../system-analytics/librarian-conversation.md`](../system-analytics/librarian-conversation.md)
(admission, `CONFIG` / `EXECUTOR_UNAVAILABLE` refusals) and
[`chrome/librarian-panel.md`](chrome/librarian-panel.md) (what users see).

The readiness line's states; the toggle and the runner are independent inputs:

```mermaid
stateDiagram-v2
    [*] --> Disabled: librarian_enabled false, the default
    Disabled --> NotConfigured: toggle on with no runner
    Disabled --> Ready: toggle on with an eligible runner
    NotConfigured --> Ready: admin selects an eligible runner
    Ready --> NotConfigured: runner deleted, column set NULL
    Ready --> RunnerNotReady: runner disabled or loses read-only evidence
    RunnerNotReady --> Ready: runner ready and read-only capable again
    Ready --> Disabled: toggle off, admission stops, nothing deleted
    NotConfigured --> Disabled: toggle off
    RunnerNotReady --> Disabled: toggle off
```

## States

```mermaid
stateDiagram-v2
    [*] --> Empty: no runner rows configured
    Empty --> Configured: create runner
    Configured --> Ready: diagnostics + provider/sidecar/env refs valid
    Configured --> NotReady: binary, sidecar, provider, or env ref missing
    Ready --> NotReady: edit invalidates a required ref
    NotReady --> Ready: edit fixes config and diagnostics pass
    Ready --> Disabled: admin disables unused runner
    Disabled --> Ready: admin enables and readiness passes
```

## Context window guidance

A Claude runner using an Anthropic-compatible provider displays an advisory when its configured context window is missing or invalid. The advisory leaves readiness and launch eligibility intact. See [ACP runners](../system-analytics/acp-runners.md).

## Data & APIs

- Read: `/api/admin/acp-runners` plus settings page server data.
- Mutations: `POST /api/admin/acp-runners`,
  `PATCH /api/admin/acp-runners/{runnerId}`,
  `DELETE /api/admin/acp-runners/{runnerId}`,
  `PATCH /api/admin/acp-runners` for the platform default runner.
- Launch consumption: runner rows are snapshotted into run launch data; env
  refs are preserved in snapshots and resolved only by the supervisor process.
  Read-only standalone agent launches additionally require ok
  `smoke.readOnlySession` evidence for adapters whose descriptor marks
  read-only-session smoke as required; a normal Ready row without that evidence
  still refuses `workspace: none | repo_read` with `EXECUTOR_UNAVAILABLE`.
- Behavior: [`../system-analytics/acp-runners.md`](../system-analytics/acp-runners.md)
  and [`../system-analytics/executors.md`](../system-analytics/executors.md).
- Librarian card (Implemented — ADR-185): `PATCH /api/admin/platform/librarian`
  `{enabled, runnerId?}` → `200 {settings, readiness}` under
  `requireGlobalRole("admin")`; a `runnerId` that does not exist, is disabled,
  or is not read-only capable is refused. The select's options and the
  readiness line come from the same runner readiness data the catalog uses.

## i18n

`settings` namespace: runner catalog labels, modal fields, provider labels,
readiness text, env override labels, validation errors, and actions. The
Librarian card (Implemented) reads its toggle, select, readiness-line and
disabled-reason copy from the `librarian` namespace, EN + RU.

## Linked artifacts

- ADR: [ADR-065](../decisions.md#adr-065) — platform ACP runner catalog and
  admin CRUD pattern; [ADR-179](../decisions.md#adr-179) — the key/value rows
  control extracted from this modal and shared with the MCP surfaces;
  [ADR-185](../decisions.md#adr-185-librarian-runtime-a-project-less-run-kind-with-per-turn-acp-sessions)
  — librarian enablement and the read-only-capable runner guard (Implemented).
- Behavior: [`../system-analytics/acp-runners.md`](../system-analytics/acp-runners.md),
  [`../system-analytics/executors.md`](../system-analytics/executors.md).
- API: [`../api/web.openapi.yaml`](../api/web.openapi.yaml),
  [`../api/supervisor.openapi.yaml`](../api/supervisor.openapi.yaml).
- Librarian (Implemented): [`chrome/librarian-panel.md`](chrome/librarian-panel.md),
  [`../system-analytics/librarian-conversation.md`](../system-analytics/librarian-conversation.md).
- Source: `web/components/settings/acp-runners-panel.tsx`,
  `web/components/settings/acp-runner-modal.tsx`,
  `web/components/settings/execution-isolation-settings.tsx`,
  `web/components/settings/isolation-policy-field.tsx`,
  `web/lib/execution-isolation/settings.ts`,
  `web/lib/acp-runners/runner-form.ts`,
  `supervisor/src/runner-provisioner.ts`.

The platform default runner and providers use shared selection controls. Runner dialogs keep the free-text model field and source-labelled suggestions inside a scrollable modal.

## Native host onboarding

In **Project settings → Execution hosts**, the administrator selects a runner and confirms the provider request beside one host. The confirmation covers the displayed runner revision and project settings ETag. A new selection or changed revision requires fresh consent. The row shows progress, earliest retry time and the result for this host. A provider response alone cannot establish Git and façade access. Selected-runner changes invalidate the live view via SSE. See [ADR-243](../decisions/adr-243.md) and [onboarding](../system-analytics/execution-host-onboarding.md).
