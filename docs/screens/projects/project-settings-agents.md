# Project Settings → Agents

- **Name / route:** Project **Agents** tab · `/projects/{slug}?tab=agents`
- **Status:** Implemented (ADR-106, amended by ADR-240 and ADR-255)
- **Direct task assignment (Implemented — ADR-255, P1–P7):** Eligible
  `code_delivery` attachments (`worktree`, `repo_read`, or `none`) expose a
  `Direct task assignment` selector (`off` / `manual` / `automatic`), optional
  `maxConcurrentRuns` cap, untrusted `routeWhenOverride` guidance, and P6/P7
  capability & delivery controls (`selectedSkillPins` with drift remap/restore,
  `toolAuthorityOverride` with required/optional/effective MCP preview,
  `nativeSubagentPolicy`, and `deliveryPolicyOverride` within project
  restrictions) inside the Edit modal, guarded by `expectedLinkRevision`.
  Participating rows show the `Task target: Manual` / `Task target: Automatic`
  badge and assigned-task count; ineligible attachments display localized
  blocker reasons, and disabling the attachment explains why task participation
  is inert until re-enabled. Detaching a link with assigned tasks reports impact
  counts and sends `clearAssignedTasks: true` after explicit confirmation;
  participation-only and disable/enable updates wake authorized open pages via
  project-scoped attention ticks.
- **Source:** `web/components/board/panels/agents-attach-panel.tsx`,
  `web/components/board/panels/agents-attach-edit-modal.tsx`,
  `web/components/board/panels/agents-attach-capability-controls.tsx`, and
  `web/components/board/panels/attachment-delivery-controls.tsx` — a second instance
  of the data-management-page pattern (precedent: admin
  `web/components/settings/agents-panel.tsx`,
  `web/components/admin/users-table.tsx` + `user-edit-modal.tsx`). The panel
  renders on the project **board** surface (`web/app/(app)/projects/[slug]/page.tsx`,
  component `AgentsAttachPanel`), not under `settings/`.

## JTBD

> When I have attached a flow package that ships platform agents, I want to
> **enable specific agents in this project, bind their cron/event triggers, and
> tune their runner + autonomy policy**, so the agents run on this project's
> repo exactly the way I intend — autonomously where I allow it, paused where I
> don't.

## External discovery

Both assistant profiles offer `agent_list` and `agent_get` with explicit `agents:read`. Compare `attached`, `enabled` and `blockers` against the project tab. Only the pinned package supplies the effective trigger and field schema. Stored configuration values, prompt text and MCP bindings stay private.

The settings form sends the review from the same snapshot as the displayed binding. A new attachment stays disabled until the settings save succeeds. Reload after a conflict before saving or removing a binding. The definition editor checks the same review and requires repository read access for prompt and MCP overrides.

## Roles & capabilities

| Role (project) | See | Do |
| --- | --- | --- |
| `viewer` | — (the Settings tab is `member`+) | — |
| `member` | the attached + available lists (read model, `getProjectAgents`) and **Launch** an enabled agent (`launchRun`) | launch a manual agent run |
| `admin` / `owner` | everything | attach/detach, enable/disable, edit the instance config (triggers, runner override, branch base, autoApply, onBudgetBreach) via `editSettings` |

The hidden nav/tab is convenience; the route still enforces
`requireProjectAction(projectId, 'editSettings'|'launchRun'|...)`. `projectId` is
always server-derived from the URL `slug`, never a body field.

## Navigation

```mermaid
flowchart TD
    Board["Project board /projects/SLUG"] --> Agents["Agents tab ?tab=agents (this doc)"]
    Agents -->|Attach| Modal["Bindings modal — pre-filled from recommended"]
    Agents -->|Edit ⚙| Modal
    Agents -->|Launch ▶| Run["Agent run — /runs/ID (run_kind=agent) or /runs/ID (run_kind=flow, with flow_ref)"]
    Agents -.->|no attached packages| Packages["Project Packages block — attach a package first"]
```

Entry: project board → **Settings** tab → **Agents** block. Exit: **Launch** →
the run detail ([`../runs/flow-run.md`](../runs/flow-run.md)); attaching a package
is a prerequisite handled in the project **Packages** surface.

## Layout & regions

Full-width block (drop `mx-auto max-w`); the table sits in an `overflow-x-auto`
with a `min-w`. Forms (the modal) stay narrow (520–760px).

- **Attached agents — view-only table.** One row per attached agent. Columns:
  **Agent** (`packageName:stem` link to the agent detail page, activity counts,
  last launch link, quarantine badge when `quarantined_at`, task-participation
  badge + assigned count, and concurrency cap badge), **Workspace** (localized
  workspace mode, session/subagent mode, and code-delivery/operational kind),
  **Runner override**, **Policy** (compact summary of branch base,
  `auto:`/`budget:` overrides, `brain:r|w|rw`, `mem`, `reach`/`reach!`, skill
  pin/drift, tool restrictions, native subagent policy, and delivery strategy),
  **Config** (overridden param count), **Effective MCPs** (resolution-toned
  chips), **Schedules** (cron, event + filter count, and mention summary),
  **Enabled** (`✓` / `—` with screen-reader `Enabled`/`Disabled` text), and
  **Actions**. No inline editing — the row carries data only; the right-hand
  action cluster reads left→right **Edit · Memory (📄, ADR-152 — Implemented) ·
  Detach (danger-soft button opening the shared portaled `ConfirmDeleteDialog`
  with `variant="danger"` confirm)**, with accessible labels. Enabling or
  disabling an attachment happens inside the Edit modal. On initial **Attach**,
  the modal shows the **Attach agent** title (distinct from **Edit attachment**),
  creates the disabled attachment via `POST`, and applies settings via `PATCH`;
  if `POST` succeeds and `PATCH` fails, a status notice explains that the
  disabled attachment was created, retrying **Save** runs `PATCH` only, and
  closing the dialog refreshes the list so the newly created row is never
  hidden. `memoryEnabled` and `memoryWritePolicy` are omitted from the initial
  attach `PATCH` (the Memory toggle is edit-only) so `attachAgent` preserves
  package-declared `memory: true` defaults and subagent-mode exclusions
  server-side.
- **Memory drawer** (ADR-152 — Implemented) — the row's Memory action opens a
  **dedicated portaled drawer**, deliberately NOT the 520–760px instance-config
  modal: a memory file is a document up to
  `MAISTER_AGENT_MEMORY_MAX_CHARS` (default 32 768) characters and needs the
  width. It renders `memory.md` read-only by default with a live
  **`sizeChars / max`** indicator (so "compact when near the cap" is actionable),
  an **Edit** affordance switching to a textarea, and a **Save** that submits
  directly (the request carries `ifHash` — a stale hash returns 409 with the
  current content, which is surfaced in place with the agent's version, because
  a blind human Save must not clobber a concurrent agent write). **Clear** is
  destructive and goes through the **shared portaled `ConfirmDialog`**; a failed
  clear reports its own error rather than silently reloading. Clear carries the
  loaded `ifHash` too (ADR-152 D27), so an agent write that lands while the
  confirmation is open wins with a 409 showing its content instead of being
  destroyed. Save is deliberately NOT confirmed — it is reversible and
  CAS-guarded, and Clear is guarded but not reversible. Accessibility comes from the shared `ModalSurface` (focus trap,
  initial focus, focus restore, Esc, body scroll lock) plus `aria-labelledby`,
  `role="alert"` for errors, and `createPortal` to `document.body`. Behavior
  lives in
  [`../../system-analytics/agent-memory.md`](../../system-analytics/agent-memory.md).
- **Available agents — list.** Agents projected from the project's **attached +
  trusted** packages that are not yet linked. Each shows `packageName:stem` + name
  + risk tier; an **Attach (＋)** icon button opens the bindings modal pre-filled
  from the definition's `recommended` block. Agents whose package is untrusted are
  not listed (attach requires trust).
- **Instance config modal** (`agents-attach-edit-modal.tsx`) — a single
  `create | edit` modal that also owns Detach. ONE aggregating `PATCH` (partial
  body, one transaction) on save — never a per-field fan-out. Fields, each seeded
  from `recommended` and overridable on the instance:
  - **Enabled** toggle (disabling cascades to the agent's triggers — see States).
  - **Triggers** — add/remove cron rows (`CronScheduleBuilder` `variant="compact"`
    + searchable `TimezoneCombobox`) and event rows (`EventTriggerPicker` with
    grouped EN/RU categories, descriptions, quick bundles, search, and
    collapsible structured `eventFilters` over `flowIds`, `actorTypes`, `causes`,
    `taskStatuses`, and `runKinds`). Package-prefilled `recommended.cron` and
    `recommended.events`/`eventFilters` display a *Package recommended* badge
    and offer 1-click *Restore recommended* when customized. Complex cron
    expressions open verbatim in the `Cron` mode without silent overwrite.
    Full-replacement on save (up to 32 `eventKinds` per event binding).
    The Project Automations aggregate links here to manage a binding; it
    does not add another editor or a synthetic agent Run now action. The
    stable IDs and schedules revision make an unseen concurrent binding change a
    visible conflict rather than a delete-and-reinsert loss.
    Cron and event rows include **Review for specialist assignments** (EN/RU). Checking it
    requests approval of the current pinned professional and recurring input
    using the actual operator's current settings authority. The server records
    the witness; the form sends only intent. Unchecking clears approval and keeps
    ordinary editing/repair available when a pin is broken. Existing reviewed rows
    seed the checkbox from their server witness. See the
    [native cron contract](../../system-analytics/specialist-assignments.md#reviewed-project-cron-invocation).
    Event rows separately expose **Share the producing run context** (EN/RU),
    enabled only with source review. It seeds from the current event review and
    submits sharing intent without server metadata. Its hint explains the exact
    producing context and current underlying access. Review excludes pre-enrollment
    events; an unchanged selector retains enrollment across saves. See the
    [native event contract](../../system-analytics/specialist-assignments.md#reviewed-project-event-invocation).
    **(Implemented, ADR-151)** a third row type, **mention**, takes no cron and no
    event input — it is the operator's grant that lets anyone with
    `commentTask` summon this agent by writing `@<agentId>` in a task comment
    on this project. At most ONE enabled mention row per agent (`CONFIG` →
    422 otherwise). It is prefilled from `recommended.mention`, and editing it
    stays `editSettings`-gated: **the binding IS the authorization**, so only a
    project `admin` can create or enable it. Behavior lives in
    [`../../system-analytics/agent-mentions.md`](../../system-analytics/agent-mentions.md).
  - **Runner override** — select from the enabled runner catalog (or "use
    default").
  - **Branch base** — text (default = the project main branch).
  - **Auto-apply** — a 3-way segmented control: **off** (normal HITL) ·
    **permissions** ("с чел" — auto-approve ACP tool permissions; human/form still
    pause) · **full** ("без чел" — also auto-pass human review). A helper line
    states `form`/`infra_recovery` always pause and `budget_breach` is never
    auto-applied.
  - **On budget breach** — a 3-way control: **escalate** (live pause, holds a
    slot) · **terminate** (Failed) · **terminate_restorable** (checkpoint → freed
    slot → recoverable `NeedsInputIdle`, restore by raising the budget).
  - **Brain access** (ADR-122) — two toggles: **canReadBrain** (gates
    `memory_recall`) and **canWriteBrain** (gates `memory_retain`, a separate
    write axis — read never grants write). Both default off.
  - **Memory** (ADR-210 — Implemented) controls this attachment's private vault
    independently of Project Brain. On attach, the effective definition's
    `memory:` field seeds `memoryEnabled`. The same control is available for a
    Flow-driving attachment. Each eligible Flow session resolves memory from
    its acting agent, giving an explicit node persona precedence over the Flow
    Run's agent. The write policy controls immediate application or review.
    External input requires review. A change submitted from a
    [private discussion](project-agent-conversations.md) always enters review.
  - Close affordance: top-right **✕** (+ Esc + backdrop), `createPortal` to body
    (shared popup convention).

The agent attachment editor groups related settings in the shared large
modal. The action row remains visible while the settings scroll. Only
standalone sessions use the attachment concurrency limit. Flow-backed
agents use the Flow pool and can select AI rebase and merge when the
project permits it. Editing the tool list preserves the operator's strict
enforcement choice while replacing entries.

After confirmation of a project instruction change, reopen **Definition**
to inspect the effective prompt. A replacement belongs to this project.
Restoring the package prompt clears that override. A stale binding, adopted
package or schedule requires a new comparison before confirmation. Neither
action changes an earlier Run or publishes configuration to Git.

### Project execution isolation restrictions (Implemented)

Project administrators and owners can edit **Project execution isolation
restrictions** on the project **Settings** tab (`?tab=settings`, rendered by
`web/components/board/panels/settings-panel.tsx` via `ProjectIsolationSettings`
in `web/components/settings/execution-isolation-settings.tsx` and
`IsolationPolicyField` in `web/components/settings/isolation-policy-field.tsx`).
The editor shows the saved revision. Choose **Inherit** (`value: null`) to clear
the project override or **Set restrictions** (initialized to a valid non-empty
restriction) to narrow network and workspace access. Omitted fields inherit and
explicit empty grant lists deny all entries. The project settings mutation
(`PATCH /api/projects/{slug}/settings`) rechecks current `editSettings`
authority and `expectedRevision`; on `409 isolation_settings_revision_changed`,
use **Reload** to fetch the committed revision before editing again. Required
isolation remains disabled (`409 isolation_settings_unavailable`) until
installed qualification closes.
[Platform and runner settings](../settings-acp-runners.md#execution-isolation-settings-implemented) · [Execution isolation contract](../../system-analytics/execution-isolation.md)

## States

```mermaid
stateDiagram-v2
    [*] --> Loading
    Loading --> NoPackages: no attached+trusted package ships agents
    Loading --> Ready: ≥1 agent available or attached
    NoPackages --> Ready: a package is attached + trusted
    Ready --> Attached: Attach (＋) — link created from recommended
    Attached --> Disabled: Disable toggle<br/>→ cascade agent_schedules.enabled=false + revoke tokens
    Disabled --> Attached: Enable toggle<br/>→ re-enable schedules (NOT the revoked tokens)
    Attached --> Quarantined: dirty-watchdog hit (read-only enforcement)
    Quarantined --> Attached: admin un-quarantine
    Attached --> [*]: Detach (trash) — link + schedules removed, tokens revoked
```

## Data & APIs

- **Read the binding.** `GET /api/projects/{slug}/agents` requires a member
  with `readRepoFiles`. It returns `attached` rows with the agent summary,
  `linkId`, `linkRevision`, configured settings, schedule revision and schedules,
  plus `available` agent summaries. Both lists carry the binding `review` guard.
  Configured settings include `taskParticipation`, `maxConcurrentRuns`,
  `routeWhenOverride`, `selectedSkillPins`, `toolAuthorityOverride`,
  `nativeSubagentPolicy` and `deliveryPolicyOverride`.
- **Render the editor.** The [server view](../../../web/lib/agents/project-agents-view.ts)
  enriches these rows for the page. `taskAssignment` eligibility and counts,
  skill availability and drift, required, optional and effective MCP references,
  `nativeSubagentProhibitionAvailable` and `projectDelivery` come from this
  projection. Clients cannot infer these values from the list response alone.
  The editor requires affirmative runtime support before offering a new native
  subagent prohibition (the fail-closed gate is **Implemented**; the live
  `adapter-smoke` prohibition evidence producer is **Designed**). When
  `nativeSubagentPolicy` is already `forbidden` and becomes blocked — either
  because tool permissions changed or because the selected runner lacks
  verified evidence — Save stays disabled while an inline `role="alert"` block
  explains the exact cause and provides a one-click **Switch to Inherited**
  reset control so the operator can unblock Save without losing edits.
  Delivery preview applies project restrictions to the selected overrides and
  surfaces the specific restriction or inconsistency reason when blocked.
  When the target derives from the base, changing the base updates the
  preview. Report-only attachments show human review and acceptance.
  **Clear saved Git policy** removes a previously saved override.
  **Publish branch** fixes automatic push and trigger together. An incompatible
  override blocks saving until corrected or reset, and the delivery disclosure
  stays user-collapsible even while blocked. See
  [attachment settings and delivery](../../system-analytics/direct-agent-config-delivery.md).
- **Memory (ADR-152 — Implemented):** `GET | PUT | DELETE
  /api/projects/{slug}/agents/{agentId}/memory`. `GET` requires
  **`readRepoFiles` (member)** — NOT `readBoard` (ADR-152 D28): the agent writes
  this file with repo access, so viewer-level reads would be a side channel
  around the ADR-053 source-browsing boundary. It returns `200` even when the
  file is absent (`content: ""`, `hash: null`) — the first-writer state, not a
  404. `PUT` and `DELETE` require `editSettings` and BOTH carry `ifHash`,
  answering `409` with the current state on a stale hash; `DELETE` stays
  idempotent (`204`) because `ifHash: null` matches an absent file. An unknown project OR an unattached
  agent is `404` on all three — the attachment is the addressable resource here.
  `memoryEnabled` itself is NOT a per-field route — it rides the existing
  aggregating `PATCH /api/projects/{slug}/agents/{agentId}` in one transaction,
  which refuses an explicit `true` for a flow-bound agent with `422 CONFIG`.
- **Attach:** `POST /api/projects/{slug}/agents` `{ agentId, review, enabled?,
  runnerOverrideId?, taskParticipation?, maxConcurrentRuns?,
  routeWhenOverride?, selectedSkillPins?, toolAuthorityOverride?,
  nativeSubagentPolicy?, deliveryPolicyOverride? }` (admin) — `409 PRECONDITION`
  when the package is not attached+trusted.
- **Edit (one aggregating endpoint):** `PATCH /api/projects/{slug}/agents/{agentId}`
  — partial `{ review, enabled?, runnerOverrideId?, expectedLinkRevision?,
  taskParticipation?, maxConcurrentRuns?, routeWhenOverride?,
  selectedSkillPins?, toolAuthorityOverride?, nativeSubagentPolicy?,
  deliveryPolicyOverride?, branchBase?, executionPolicyOverride?,
  schedulesRevision?, schedules? (with optional eventFilters on event rows),
  canReadBrain?, canWriteBrain?, memoryEnabled?, memoryWritePolicy?,
  crossProjectReach?, config? }` in one transaction.
- **Detach:** `DELETE /api/projects/{slug}/agents/{agentId}` `{ review,
  clearAssignedTasks? }` (revokes tokens; requires `clearAssignedTasks: true`
  when the attachment owns assigned tasks, and refuses while active owned work
  is in flight). Confirmed removal leaves each affected task unassigned and
  increments its target revision. It restores manual launch, clears any launch
  arm and queue claim, and resets `triaged` to `null`. Task status and
  `flagged` holds are preserved.
- **Launch:** `POST /api/projects/{slug}/agents/{agentId}/launch` `{ taskId?,
  runnerId?, workspace? }` (launchRun). The launch dialog may override the
  workspace for this run; runner compatibility is checked against that final
  workspace before any run/workspace artifact is created.

Behavior (gating allow-list, trigger-toggle cascade, run_kind discriminant,
runner policy, read-only runner compatibility, and package-skill materialization)
lives in
[`../../system-analytics/agents.md`](../../system-analytics/agents.md) — not
restated here (R7).

Project Automations may display effective binding timing and safe latest outcome
telemetry, but this modal remains the sole mutation owner. The aggregation never
shows an agent trigger-now control in its first phase.

Read-only standalone validation is runner-family based, not claude-name based.
If a `workspace: none | repo_read` launch selects a non-proven adapter, the UI
surfaces the server's `EXECUTOR_UNAVAILABLE` message with the selected runner,
adapter, workspace, and missing read-only-session evidence; no partial run row is
shown.

Stale evidence is the same typed refusal family: the surface keeps the runner,
adapter, workspace, and reason context and directs the operator to the ACP
runner Settings evidence row. It never synthesizes a fallback runner or creates
a partial run.

### External assistant handoff (Designed)

**Review agent changes** / **Проверить изменения агента**. Display project, installed and effective revision, affected schedules and admission blockers. Require fresh confirmation after a binding changes. Project credential setup separates user and service grants, refuses empty scope selection and requires explicit wildcard consent. Launch and settings rights are independent. Use the native keyboard-accessible control, announce the outcome and return focus to the triggering element when dismissed.

## i18n

`web/messages/{en,ru}.json` namespaces **`agentsAttach`** (table headers, the
3-way control labels incl. the **с чел / без чел** captions, trigger editor,
empty states, action `aria-label`s, modal) and **`scheduleBuilder`** (ADR-240
shared `CronScheduleBuilder`, `TimezoneCombobox`, and `EventTriggerPicker`
labels, event catalog descriptions, and filter axes). EN + RU parity required — verified
52 ≡ 52 keys on 2026-07-27. (Corrected: this doc previously named
`projectSettings.agents`; no `projectSettings` namespace exists in either
catalog, and code wins over docs.) The ADR-152 memory strings — `mem` chip, the
Memory row action `aria-label`, drawer title/Edit/Save/Clear, the
`sizeChars / max` indicator, the over-cap warning, the CAS-conflict message,
and the flow-bound disabled-reason — all land in this namespace.

## Linked artifacts

- ADR: [#adr-106](../../decisions.md#adr-106-package-based-platform-agents--package-identity-attachment-gating-optional-flow-enrichment-and-per-agent-runner-policy),
  [#adr-240](../../decisions.md#adr-240-structured-event-match-filters-and-unified-schedule-one-time-and-event-automation-ux).
- Behavior: [`../../system-analytics/agents.md`](../../system-analytics/agents.md),
  [`../../system-analytics/execution-policy.md`](../../system-analytics/execution-policy.md).
- API: [`../../api/web.openapi.yaml`](../../api/web.openapi.yaml)
  (`getProjectAgents`, `postProjectAgentLink`, `patchProjectAgentLink`,
  `deleteProjectAgentLink`, the agent launch route).
- Conventions: `web/CLAUDE.md` → "Data-management page patterns" + "UI affordance
  conventions" (view-only table, popup edits, icon buttons, green-check, one
  aggregating endpoint, accessible modal).
- Source: `web/components/board/panels/agents-attach-panel.tsx`,
  `web/components/board/panels/agents-attach-edit-modal.tsx`.

## Agent activity extension (Implemented)

Agent rows gain retained/active history summary and a link to dedicated details. New qualification-capable definitions require explicit project required-policy configuration before enablement. One-off retry runner and permanent future runner are separate actions with launchRun versus editSettings grants. See [canonical behavior](../../system-analytics/agent-activity-history.md).

After saving an actual runner change on an enabled attachment, offer its failed
runs through the existing batch preview. Saving does not launch work; confirmation
uses the new current runner and reports eligibility per task. A failed preview
does not misreport a successful settings save as failed. See
[retry behavior](../../system-analytics/agent-retry.md).

### Instruction review from a private conversation (Implemented)

The [conversation](project-agent-conversations.md) can open a review of
the project prompt. Show the package default, the current project value
and the proposed full replacement or explicit restore. Identify the affected
attachment and future launches. Require an authorized editor to confirm the
diff. If the binding or prompt changed, show the current value alongside
the authorized draft and require a new preview. Keep package files and
unrelated settings unchanged. See [reviewed changes](../../system-analytics/project-agent-improvement.md).

## Request at launch

Each cron row has an optional multiline **Request at launch / Запрос при запуске** field, help and a normalized Unicode character counter. The maximum is 8000 code points after newline normalization and outer trimming. Invalid or overlong input disables Save and has localized feedback; the API independently validates it. Empty input serializes as explicit null, clearing a retained row. Reload preserves each schedule's independent value and stable ID. Request-only saves preserve cadence progress and use the existing schedulesRevision conflict feedback.

The project Agents tab omits request text from client props unless the live reader has readRepoFiles, including after role revocation. The field changes future invocations, leaving definition, policy and already claimed input intact. Non-cron bindings cannot carry nonempty text. See the [input lifecycle](../../system-analytics/scheduled-agent-requests.md) for exact contracts and unsupported Flow consumers.

## Agent memory tab

The Memory tab lists the vault tree and immutable history. Open a separate editor for an authorized note. Revert adds a revision. Search and tag filters are kept in the URL. Select a note to inspect its aliases, outgoing links and backlinks. When the target is unavailable, the pointer remains as plain text. Global admins can redact an exact revision with a reason. A link opens the filtered Inbox for pending reviews.
