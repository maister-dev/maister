# Launch dialog

## Cut-over incompatible revision state (ADR-131 — Implemented)

An incompatible stored revision remains visible with its exact compatibility
reason: the locked graph-only remediation for legacy `steps[]`, or the declared
engine-range reason for a graph revision. `launchable` is false. Runner
overrides and the submit control are absent, so no selection can bypass
compatibility.

- **Type:** chrome (launch surface reachable from the rail and a global
  shortcut).
- **Status:** Implemented (WI-4 restyle, WI-5 Cmd/Ctrl+K shortcut); `try_once`
  package-version option (ADR-132).
- **Source:** `web/components/chrome/scratch-launch-popover.tsx`,
  `web/components/scratch/scratch-launcher.tsx` (`web/components/scratch/launcher/*`),
  `web/components/chrome/launch-hotkey-hint.tsx`,
  `web/components/board/launch-popover.tsx` (`web/components/board/launch/*`),
  `web/components/agents/task-agent-launch-control.tsx`.

## JTBD

When I want to start a scratch session, I want to open a focused launcher from
anywhere with one keystroke and pick the project, runner, and mode — so starting
exploratory work never requires hunting for a button. When I am on a task card
or task detail page, I want a task-scoped launch dialog that initially shows
the resolved Flow, runner/model, and execution preset, with less-frequent
branch, delivery, budget, and advanced controls available by disclosure before
a run is created.

## Roles & capabilities

An accepted execution-child request can remain queued without a Run. If its
parent is unavailable or its scope changed, the retained launch status explains
that parent decision in EN/RU and directs the user to review, cancel or replan
the request. It is not presented as a negative task assessment. Choosing new
settings does not restore the old parent authority.

Any authenticated user can open the dialog. Whether a launch can proceed is
gated downstream (project selection + supervisor availability); the trigger
button is disabled while the supervisor is unavailable, and the Cmd/Ctrl+K
shortcut respects that same disabled state.

## Navigation

- **Open:** the rail's primary **Launch run** button, a per-project **+** icon,
  or **Cmd/Ctrl+K** (primary launcher only). Task cards and task detail pages
  open the task-scoped run launch popover from their **Launch** / **Run again**
  action.
- **Close:** Esc, a backdrop click, or the top-right **✕** — the shared
  bare-crossmark close ([popup conventions](../README.md#shared-popup--density-conventions),
  no text label).
- **Submit:** scratch launch retains its existing detail-page routing. Task
  Launch keeps the dialog open with the accepted request receipt and an explicit
  Run link once bound. Acceptance is not immediate execution or success; the
  Flow may later ask for its initial form on the Run page. Scheduling a future
  run keeps the current page open.

## Layout & regions

The global scratch launcher uses a trigger button (the primary one carries the
OS-aware
[`LaunchHotkeyHint`](launch-dialog.md) `⌘K` / `Ctrl K` label and Heroicon `PlusIcon`), then a modal (backed by shared HeroUI `ModalSurface` with `aria-modal="true"`, focus trap, scroll lock, focus restoration, `XMarkIcon` close trigger, and `disableTransform` so no CSS transform creates a containing block for the composer's `position: fixed` slash-command popover):
a dimmed `bg-paper-warm` backdrop and a panel with a header (title, hint, close)
over the `ScratchLauncher` composer. After WI-4 the composer's field card is
`bg-paper-warm` (flush with the backdrop, no `shadow-inner`) and the control-bar
controls (runner / mode / priority / icon buttons) read as subtly raised
(`border-line` + `bg-ivory` + a top inset highlight + a hover step). Tokens are
theme-aware, so the treatment holds in light and dark.

The scratch launcher uses the shared Button for its standalone, rail, and
compact triggers. Its modal keeps the keyboard shortcut and focus restoration
across trigger presentations.

The task-scoped run launch popover is portal-rendered above the board and left
rail. It preloads launch options from the selected task and shows:

- a visible qualification explanation: missing, stale, negative or source-failed
  assessments block automatic launch but do not require a manual assessment
  before an authorized manual Launch;
- a human-readable launchability banner for states such as active run,
  relation blocker, missing Flow revision, or installed-but-not-enabled Flow;
- for Flow launches, Flow, runner/model and execution preset controls are initially visible;
- logical sessions and consensus roles show configured and effective runners
  or a localized binding requirement. Runner choices are for this launch.
  Project administrators can explicitly save or clear a project mapping for
  the enabled revision. A failed save keeps the choice visible for retry.
  Changing the Flow or package cut clears the one-run choices and disables
  runner selection and submission until the new preview arrives. An unresolved
  role blocks ordinary and concurrent launch. Scheduling requires clearing the
  one-run choices;
- base/target branch, delivery policy, budget, and advanced execution controls
  are behind explicit disclosures that preserve their selected values;
- non-blocking runner-resolution warnings when a Flow slot launches on a
  same-capability runner whose model and/or provider kind differs from the
  package intent;
- delivery-policy controls for strategy, push, and trigger. **Publish branch**
  uses the project's public branch naming rules and pushes after the Run passes
  its required checks and review. The dialog disables **Publish branch** when
  the project forbids automatic pushes or automatic triggers. Reviewers can
  still choose a manual PR if the [publication controls](../../system-analytics/direct-agent-config-delivery.md#publication-controls)
  allow it.
- advanced checks, human-gate, and promotion selectors remain unchanged after
  their disclosure opens;
- budget inputs for run/task/tree token, failure, warning-percent, and
  wall-clock ceilings. Empty budget fields mean unlimited; these controls are
  collapsed by default with the rest of the non-primary controls;
- a **package version choice** per backing package when launch detection
  reports newer state: `keep | adopt | cut_and_adopt | try_once` (ADR-132).
  `try_once` is offered exactly when `adopt` is offered (a newer cut exists)
  and carries a hint — "run this launch on the newer cut without changing the
  project's pin". Picking an option the server did not offer refuses with a
  409 rendered through the existing localized error surface; the next launch
  re-detects and re-offers.

The package-version disclosure starts open exactly when `hasNewerCut ||
hasUncutEdits`; otherwise it follows existing availability behavior. Opening or
collapsing a disclosure is visual-only and cannot mutate a version pin or alter
the existing launch request body.

### Direct project agent preview (Implemented)

When `assignedAgent` is present, the task dialog shows the chosen attachment,
localized workspace, launch status and effective runner. The **Manage project
agents** link accompanies eligibility blockers. A manual runner choice applies
to this attempt. Scheduled and concurrent primary launches are unavailable.
The dialog omits **Schedule run**. In every workspace mode a runner without
verified session resume support displays a warning. A human can still record
an answer when the agent pauses for a question.

A writable worktree shows base, integration target when applicable and delivery
choices within project limits. The delivery trigger is the sole promotion
choice for assigned agents. Advanced execution settings omit the Flow
promotion selector. Remote projects require manual publication and the
dialog explains the review step before submission. The dialog excludes
AI-assisted rebase and automatic merge for assigned agents.
A read-only repository can select the
base revision unless the agent fixes its source. A verified branch list that
omits that source blocks launch. The dialog names the missing branch and
links to **Manage project agents**. Restore the branch or update the source
in the agent definition. A workspace-free
agent needs no branch selection. Both
non-writing modes omit the merge summary and delivery controls and use
[retained report review](../projects/task-detail.md) instead.

### Execution isolation preview (Implemented)

When the selected task launch options include isolation evidence, the dialog
shows **Execution isolation** for each applicable slot. It identifies the
execution class and eligibility, then displays the limiting layer, refusal and
corrective action when supplied. An ineligible slot blocks launch. Review the
requested access and applicable policy, select an eligible host or wait for the
selected host to become ready as directed by the dialog.

Eligibility describes the current selection. The [Run inspector](../runs/run-inspector.md#execution-isolation-evidence-implemented)
shows evidence from the admitted Run. Required protection is disabled in the
default configuration. [Execution isolation contract](../../system-analytics/execution-isolation.md)

## States

```mermaid
stateDiagram-v2
    [*] --> Closed
    Closed --> Open: launch button, per-project plus, or Cmd/Ctrl+K
    Closed --> TaskLaunch: task Launch or Run again
    Open --> Closed: Esc, backdrop, close button, or successful launch
    TaskLaunch --> Closed: Esc, backdrop, close button
    TaskLaunch --> Receipt: explicit Launch accepted
    Receipt --> Receipt: attention SSE / exact replay
    Receipt --> TaskLaunch: explicit replace or new launch
    Receipt --> Closed: close button
    TaskLaunch --> Blocked: launchability reason
    Closed --> Disabled: supervisor unavailable
    Disabled --> Closed: supervisor recovers
    note right of Disabled
      the trigger is disabled and Cmd/Ctrl+K is a no-op
    end note
```

The shortcut never fires while focus is in an `input` / `textarea` /
`contenteditable`, nor when another `aria-modal` dialog is already open.

## Data & APIs

The `ScratchLauncher` composer owns scratch submission and routing; task-scoped
run launch uses `GET /api/runs/launch-options?taskId=...` followed by
`POST /api/task-launch-intents` with a stable `Idempotency-Key`, displayed task
revision/settings token and server-validated selections. A lost response retains
the identical key/body across close or remount. Accepted requests use scoped
status/cancel/replace operations and existing attention SSE; no client poller is
introduced. Normal Launch has no extra confirmation dialog. Intentional concurrent
launch is a separate explicit session operation, not a bypass flag.

An assigned task uses the same launch-options preview and task launch endpoint
with `agentId`, `workspace` and `expectedTargetRevision`. The server determines
the execution role. The separate **Run agent** helper opens in a portaled
`ModalSurface` dialog (`TaskAgentLaunchControl`), previews with
`GET /api/task-launch-intents/options` (`helper=1`), and submits to
`POST /api/projects/{slug}/agents/{agentId}/launch`. Its auxiliary Run cannot
resolve the task. Versioned launch tracking (`VersionedTaskLaunchStatus`)
presents compact (`sm`) secondary refresh/retry/new-launch actions, primary
Replace, and danger-toned Cancel. See [admission](../../system-analytics/task-launch-admission.md)
and [direct assignment](../../system-analytics/direct-task-assignment.md).

`GET /api/runs/launch-options` returns
`runnerSlots` (logical sessions and consensus roles), `selectedFlowRevisionId`, and
`canConfigureRunnerBindings`, and accepts optional `flowId`/`runnerId` selections
for compatibility. `consensusRunnerSlots` retains the consensus-only subset
for existing clients. The browser sends draft choices through the no-store
`POST /api/runs/launch-options` and submits the matching settings token.
The dialog receives a placement-bound settings token even when the task still needs a Flow. For a pinned host, the preview names the affected runner beside its next step. It shows the first current failure in selection order before pending probes and clears that guidance while a new preview loads.
Project mapping changes use the existing project-scoped
`PATCH /api/projects/{slug}/flow-runner-remaps`, guarded by `editSettings`.
The consensus admission contract is described in
[`../../system-analytics/consensus.md`](../../system-analytics/consensus.md).
It also returns
`selectedRunnerWarning` and per-session `warning` objects for soft
model/provider fallback previews; those warnings do not disable submit, while
capability absence and exact-match ambiguity keep the existing blocked or
unresolved preview behavior. Behavior and the run substrate live in
[`../../system-analytics/scratch-runs.md`](../../system-analytics/scratch-runs.md).
Task run behavior lives in
[`../../system-analytics/runs.md`](../../system-analytics/runs.md).

## i18n

`scratch` (composer + dialog labels), `portfolio` (`launchRun`, `launchHint`,
`launchUnavailableHint`, `esTip1`), and `launch` (task-scoped run launch
dialog, incl. `launch.packageVersionOption.try_once` + its hint key,
ADR-132). The shortcut glyph is OS-derived, not translated.

## Linked artifacts

- Behavior: [`../../system-analytics/scratch-runs.md`](../../system-analytics/scratch-runs.md).
- Clipboard image paste & launch attachments (Implemented): [`../../system-analytics/clipboard-image-paste.md`](../../system-analytics/clipboard-image-paste.md) (`ScratchLauncher` `Ctrl+V` / `Cmd+V` screenshot paste, `PastedImageStrip`, non-empty initial prompt requirement with files, PNG/JPEG up to 8 MiB validation copy in `apiErrors.invalid_media`, and `ADR-245` upload support on capable addressed supervisors with `409 PRECONDITION` on genuinely unsupported hosts).
- Task run behavior: [`../../system-analytics/runs.md`](../../system-analytics/runs.md).
- Package version choice (`keep | adopt | cut_and_adopt | try_once`):
  [`../../system-analytics/local-packages.md`](../../system-analytics/local-packages.md)
  §Version-adopt launch.
- Source: `web/components/chrome/scratch-launch-popover.tsx`,
  `web/components/scratch/scratch-launcher.tsx`,
  `web/components/chrome/launch-hotkey-hint.tsx`,
  `web/components/board/launch-popover.tsx`.

## Package 2 presentation (Implemented)

Use “This launch” to review one-run choices. The separately labeled project mapping action saves future defaults for the enabled revision. Closing the dialog discards unsubmitted choices.

## Native host onboarding

The **Supervisor** selector names the pinned project default when available and shows a single automatic choice. Changing hosts hides the previous runner verdict until the new preview arrives. Preview registers demand for the selected runners. During source verification the dialog refreshes the safe wait detail on every receipt event, including repeated version IDs. A late response from an earlier refresh cannot replace the latest observation. The launch stream shows connection status and a reconnect control on failure. Settlement or a terminal request closes the stream. After binding, use the actual assigned host ID and the linked Run ID to check the result, even when another machine shares its display name. See [placement](../../system-analytics/execution-host-placement.md) and [ADR-243](../../decisions/adr-243.md).

## Scratch placement & recoverable launch UX (Implemented — ADR-245)

- **Supervisor selection** (backed by `GET /api/scratch-runs/launch-options`, requiring `launchRun` / `member+` and returning `Cache-Control: private, no-store`) offers the inherited project default (omit `placement`), Auto (`{ kind: "anyEligible" }`, checked before `defaultHost` and without rendering a duplicate Auto option) and authorized machines (`{ kind: "pinned", executionHostId }`, exposed via `testId="scratch-machine-selector"`). The launcher hides stale branches and runners, disables editable fields and submission while `pending`, resets stale revoked pinned hosts on `409` (`host_ineligible`), and passes `busy` to `ModalSurface` so Escape/backdrop clicks cannot dismiss the dialog mid-launch. A failed refresh keeps the draft, attachments and selection available for retry. When the default runner lacks current readiness evidence, choose another ready runner or refresh the options. Auto shows runners ready on at least one eligible host. Admission checks the chosen host again before launch.
- **Idempotent retry (`requestId`) & `acceptedRun` disconnect persistence:** Ordinary Scratch launches generate a draft-scoped `requestId` UUID via `requestUuid()` (compatible with non-secure self-hosted HTTP origins, strictly separate from `launchKey`), reused on retry of an unchanged draft and rotated on draft edit or new intentional launch. The `LaunchStage` union contains 6 active stages (`precondition`, `worktree_created`, `materializing`, `spawning`, `session_ready`, `workspace_preparing`; dead `inputs_publishing` and `ready_for_create` are removed). Pre-commit `Cancel` remains visible during `worktree_created` and `materializing`. Once the server commits launch ownership, the `acceptedRun` receipt (**Open run** and **Stop**, with **Stop** disabled while `launchStage === "spawning"`) renders outside the active `launchStage` block so it persists across stream disconnect or post-commit errors until dismissed or navigated (browser disconnect cannot crash accepted work). A successful **Stop** opens the accepted Run once. A late launch completion cannot open it again.
- **Allowlisted EN/RU error copy:** Error banners use `role="alert"`. Known refusal reasons (`request_id_conflict`, `launch_key_conflict`, `workspace_protocol_unsupported`, `multi_window_upload_unsupported`, `workspace_file_ref_unsupported`, `data_plane_unsupported`, `host_ineligible`, `invalid_placement`, `addressed_stop_pending`, `runner_unqualified`, `file_limit_exceeded`, `invalid_file_reference`, `transfer_interrupted`, `pending_recovery`, `unsafe_to_retry`, `invalid_media`) render actionable localized EN/RU copy and next steps inside existing `CLIENT_NAMESPACES` (`scratch`, `apiErrors`, `launch`, `attachments`) instead of generic fallbacks, with zero raw filenames, paths, or hashes. See [Scratch input delivery](../../system-analytics/scratch-input-delivery.md).
