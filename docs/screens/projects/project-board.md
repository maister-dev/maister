# Project board

## List controls

The Board layout switch changes how the same authorized tasks are grouped.
The toolbar keeps Board, Swimlanes and List plus the current status
indicator.

Activity and Integrations apply discrete filters immediately. The task
reference accepts a task number or key and applies after a short pause.
Actor and event choices reflect the persisted activity taxonomy. Unsupported
or repeated selections are ignored. A task reference must be a positive
PostgreSQL integer, either alone or prefixed by the current project key. The
control keeps invalid text visible with an explanation and skips the read.
[Activity browser coverage](../../../web/e2e/activity-feed.spec.ts) exercises
deep links and filtering from a continuation page.
The last reachable page matches the filtered rows, including on a direct
page link. Clear keeps the current tab. A token outside the selectable
catalog stays visibly selected until cleared.

## ADR-140 target state (Designed)

The board receives workspace presence alongside latest-run status. An archived
`Review` or `Crashed` run remains visible as history but no longer blocks a new
launch. It never renders a worktree action for a removed workspace; direct
server routes, not this visual state, enforce the guard.

## Cut-over incompatible task state (ADR-131 — Implemented)

A task bound to an incompatible revision stays visible and shows its typed
reason beside the disabled launch affordance. The board derives it from the
authoritative enabled revision, not the mutable `flows.manifest` cache: legacy
`steps[]` receives republish guidance, while an engine-range mismatch reports
its declared range. Launch is unavailable. For D2 runs the board shows terminal
Failed state and never offers Recover, Resume, Respond, Promote or retry.

- **Route:** `/projects/{slug}`
- **Status:** Implemented
- **Source:** `web/components/board/board.tsx`,
  `web/components/board/task-card.tsx`,
  `web/components/board/task-card-description.tsx`,
  `web/components/board/task-card-editing.tsx`,
  `web/components/social/markdown-body.tsx`,
  `web/components/social/task-detail-prompt-editor.tsx`,
  `web/app/(app)/projects/[slug]/tasks/[number]/page.tsx`

## JTBD

When I am operating a project, I want a dense task board with runnable backlog
cards and live work cards so I can decide what to launch, unblock, review, or
edit without leaving the project context.

## Roles & Capabilities

| Role | Can see | Can do |
| --- | --- | --- |
| Project viewer | Board columns, task cards, run cards, blockers, relations | Open task and run detail pages |
| Project member/admin/owner | Same | Create tasks, edit Backlog task fields, edit relations, launch allowed tasks |
| Global admin | Same as project role through implicit access | Same as an owner for every project |

Edits use `requireProjectAction(projectId, "editTask")`; relation mutations use
`requireProjectAction(projectId, "manageTaskRelations")`; launches use the run
launch capability gates.

## Navigation

- **Entry:** portfolio project card, active workspace group, runs ledger,
  launch dialog return path.
- **Exit:** task detail, flow run detail, project settings tabs, the project
  per-flow viewer (`/projects/{slug}/packages/{flowRefId}`), Project
  Automations (`?tab=automations`), and Flow Studio package / flow detail links
  from the Packages tab.

```mermaid
flowchart TD
    Portfolio["Portfolio"] --> Board["Project board /projects/{slug}"]
    Board --> Task["Task detail /projects/{slug}/tasks/{number}"]
    Board --> Run["Flow run /runs/{runId}"]
    Board --> Settings["Project settings tabs"]
    Board --> Automations["Project Automations ?tab=automations"]
    Board --> FlowView["Per-flow viewer /projects/{slug}/packages/{flowRefId}"]
    Board --> Studio["Flow Studio package / flow detail"]
    FlowView --> Studio
```

## Manual launch and accepted requests

A configured task exposes **Launch** even when its qualification is absent, stale,
negative or failed at its source. The assessment remains visible and governs
automatic execution. Explicit holds, open blockers, unavailable targets and
current authorization still apply. The Board and server admission service
enforce those independent gates.

*(Implemented — ADR-255)* Tasks may target either a launchable Flow or an
eligible project agent attachment (mutually exclusive) from **New task** and
**Edit task**. When agents are available, a single **Execution target** picker
offers a Flow, a project agent or no target. It does not change the human
assignee. Cards show the selected agent. The [Launch dialog](../chrome/launch-dialog.md)
confirms the agent, resolved runner and applicable delivery settings. Target edits refresh authorized
Board views through project-scoped attention ticks. A completed non-code
report stays in **InDelivery** until human acceptance moves the task to
**Done**, including when the Run has no workspace.

Selecting a Flow or runner updates the preview. Changing the supervisor
refreshes untouched branches, delivery settings and execution defaults while
preserving the operator’s edits. The explicit Launch action records one
immutable task revision and settings selection. The dialog retains its
accepted receipt and shows queued, preparing, waiting, held or running state.
Attention SSE refreshes it without polling. A changed queued
request is held and can be replaced only by a new explicit action. When the
queue is paused, **Review existing launch status** opens a primary reservation
for tracking or cancellation. A conflicting helper reservation is identified
without offering its actions. A stale cancellation requires another decision
on the current receipt. A new hold rechecks replacement eligibility on the
original placement. A stale replacement requires a new confirmation against
the current request version. For an assigned agent, an inherited target derived
from the base follows edits to the base. Explicitly selecting a target pins
it, including when choosing the original default. A fixed read-only source
cannot be changed in the dialog. Intentional concurrent launch uses its separate
session operation and still respects global capacity.
See [the launch surface](../chrome/launch-dialog.md) and
[the admission contract](../../system-analytics/task-launch-admission.md).

Task-bound code-delivery agent actions open a portaled modal preview
(`ModalSurface`) with the actual agent/workspace and runner/model, then a
separate Launch action so narrow menus never clip the controls. A Flow-driving
agent shows its declared Flow and omits a standalone workspace override.
Operational agent actions retain their own operational launch contract.

## Layout & Regions

The board is a horizontally scrollable set of columns:

- **Backlog cards** show a compact top metadata bar (`KEY-N`, flow tag, full
  edit action), then a full-width title row, run count, description, relation
  blockers, decomposition children, triage state, and the launch control.
  **Card text is read-only.** The title is a plain link to the task page and the
  description is presentation only; neither carries an inline edit affordance,
  because the full card editor already edits both and is the better surface for
  it. Every text edit therefore goes through the card edit icon in the metadata
  bar.
  The card keeps the description compact. A description whose plain text is at
  most ~120 characters renders its Markdown directly in the card body with no
  extra control. A longer one renders instead a one-line plain-text excerpt —
  whitespace collapsed, cut at a word boundary and closed with `…` — beside an
  expand control that reveals the full Markdown in place inside the card and
  collapses it again. The control is a labelled button carrying its expanded
  state, so it is reachable by keyboard and screen reader; expanding is
  presentation only and never alters the authored source.
  The excerpt reads as the expanded body reads: it removes only the markup the
  renderer itself consumes (emphasis, backticks, link syntax, an autolink's
  angle brackets) and keeps what the renderer shows literally — an intra-word
  `_`, and a raw HTML tag such as `<div>`, which this app renders as text and
  never as markup.
- **Parked-run menu on a Backlog card (ADR-181).** When the task's
  latest run is `Failed` or `Abandoned` and that run's worktree is still usable,
  the Backlog card also carries the run's lifecycle menu (`⋯`) beside Launch.
  Its git items (commit, discard, publish, update, open/finalize PR) are deep
  links into the run git panel (`/runs/{runId}?git=<section>`,
  [`../runs/git-panel.md`](../runs/git-panel.md)); archive and drop open their
  usual confirmations. A failed attempt's work is therefore reachable from the
  board, and Launch still starts attempt N+1. The card derives this from the
  latest run's workspace facts, never from `tasks.status`.
- **Full card editor** opens from the card edit icon. It shows the title and
  description on the left and the execution target, applicable properties and
  relations on the right. Launch options identify unavailable Flows and
  explain why they are disabled. A Flow or unassigned task uses
  `PUT /api/projects/{slug}/tasks/{number}` with the displayed task revision.
  For a project agent, the editor hides the Flow runner, delivery mode and
  execution preset controls. Its `PATCH` clears the Flow runner and preserves
  dormant Flow policy defaults. Selecting a target refreshes inherited values
  for that draft. A fixed workspace reference, project attachment base or
  recommended agent branch takes precedence over the task base. The editor
  shows that branch and its source in place of the task base input. Switching
  back to a Flow restores the task field and loads that Flow's inherited
  runner, delivery and execution settings. Workspace-free agents have no Git
  inputs. Review saved settings in **Launch** before starting a Run.
  **Retry** and **Reload latest** each fetch fresh launch options.
  Changing the target also sends the displayed target revision. When a failed
  or abandoned primary returns an InFlight task to Backlog without an editable
  launch, the shared Board and task-detail editor enables only the target
  controls. It sends a `PATCH` with the target and both revisions. Before first
  dispatch, permitted edits hold any accepted request whose input or settings
  changed. Dispatched Run snapshots remain frozen. Relation targets use a compact search
  field that matches
  task number, title, and prompt text; the relation-kind select stays narrow so
  the target search has the primary width. Description editing here uses a rich
  Markdown editor with heading, list, quote, inline formatting, link,
  inline-code, code-block, and divider controls in a shared toolbar, and the
  toolbar keeps the WYSIWYG/Markdown switch at the right edge. Markdown preview
  code blocks use a distinct block background and show a language badge when the
  fence declares one. The editor preserves the HTML/Word paste path where the
  browser provides rich clipboard content.
- **Task detail page** is the surface that DOES keep inline title/description
  editing — the board card deliberately does not — alongside the same full task
  editor, so an operator can make issue-style changes without returning to the
  board. Its inline save uses `PATCH /api/projects/{slug}/tasks/{number}`.
  The header keeps breadcrumbs, status chips, and action buttons in
  a compact top strip, then gives the editable task title a full-width row before
  the prompt. The launch-configuration summary mirrors the editable properties
  form: inherited defaults are displayed as concrete effective values while still
  saving as inherited task fields unless the operator chooses an override. Its
  comments/activity timeline sits below the run history; a threaded hierarchy can
  be added later without changing the current read flow.
- **Clarifications section on the task detail page (Designed — ADR-189).** A
  section lists the task's user-origin clarifications — questions one person
  (usually through their personal librarian) addressed to another before any
  run exists — grouped as **Open**, **Answered** and **Cancelled**, beside the
  existing answered agent-clarification history. Each row shows requester,
  recipient, question, reason, answer format (`text`, `choice` or `yes_no`),
  a **Blocking** chip when it holds launch, and — once settled — the answer with
  who answered and when, or the cancel reason (recipient deactivated, task
  abandoned, or cancelled by the requester). A correction renders as a
  superseding row linked to the one it replaces; an answered row is never
  editable. Only the **recipient** sees an answer form (the control matches the
  answer format); only the **requester** sees **Cancel**; everyone who can read
  the task sees the rows. A row asked through the librarian is marked as such
  but links to no conversation — the requester's transcript stays personal.
  While a blocking row is open the page's Launch / Run again control is
  disabled with a "waiting for a clarification" reason, and the task keeps its
  status. Answering never edits the prompt or launches work. Behaviour:
  [`../../system-analytics/task-clarifications.md`](../../system-analytics/task-clarifications.md).
- **Comment composer — agent mentions (Implemented, ADR-151).** Typing `@` at a
  word boundary opens a hand-rolled popover (project convention — no HeroUI
  Autocomplete anywhere) listing up to 8 **summonable** agents of this
  project, filtered by id and name, prefix matches before substring matches.
  It never opens when the project has zero summonable agents, and the
  composer hint then does not advertise the feature. Keyboard:
  `ArrowDown`/`ArrowUp` with wrap, `Enter`/`Tab` to select, `Escape` to close
  keeping the typed text; all keys behave natively while the popover is
  closed, and key handling is skipped while `nativeEvent.isComposing` (RU/CJK
  input). ARIA: textarea carries `aria-expanded` / `aria-controls` /
  `aria-activedescendant`, the list is `role="listbox"` with `role="option"`
  - `aria-selected`, and a polite live region announces the match count.
    Selecting replaces the partial token with `@<canonical id>` plus one
    trailing space and keeps focus. The popover is anchored below the textarea,
    not caret-tracked.
- **Comment timeline — chips and summon notes (Implemented, ADR-151).** A
  resolved agent mention renders as a **non-navigating accent pill** with the
  agent id as its `title` — deliberately not a link, since `/agents` is
  admin-only; `KEY-N` task mentions keep their existing amber-link treatment
  so the two mention kinds stay visually distinct. A comment whose mentions
  resolved but were **not summonable** carries a per-comment footnote naming
  them with remediation copy ("no mention trigger — a project admin can
  enable one in project settings"). A suppressed summon (the agent already
  has an active run on this task) renders as its own
  `agent_summon_suppressed` timeline event. A **successful** summon gets no
  extra row — the run itself is the evidence.
- **Flight cards** show active or latest runs, readiness, assignment/takeover
  state, HITL hints, and lifecycle actions. A recorded PR appears as a direct
  provider link with its number and tracked state. For a completed run with an
  open, merged, or as-yet unchecked PR, the card keeps workspace lifecycle
  controls and the run link. Commit, discard, publish, and open-PR actions are
  available in the run Git panel. A conflicted PR retains its **Reopen** action
  (`Done → Review`, ADR-141). Lifecycle behavior lives in
  [`../../system-analytics/branch-sync.md`](../../system-analytics/branch-sync.md).
- **Relation blockers** disable launch when a task is blocked by open
  `blocks`, `depends_on`, or success-gated `requires` edges.
- **Clarification hold (Designed — ADR-189)** disables launch on a card whose
  task has an open blocking clarification, with a reason chip; the card reads
  the shared `clarification_pending` classification (its hand-mirrored copy is
  pinned by a parity test), never a new task status.
- **Repository tab** (`?tab=repo`) shows the selected branch's committed files.
  **Pull from origin** updates that branch with `pull --ff-only`; it must
  already be checked out in the project repository and have no local changes.
  The action requires `editSettings`. Failure shows localized remediation beside
  the button and in shared feedback; success refreshes both the file tree and
  the selected file at the updated commit. Remote actions are specified in
  [`../../api/web.openapi.yaml`](../../api/web.openapi.yaml).
- **Integrations panel** in the project settings area is project-bound. Its API
  tokens table lists only tokens with `project_id` set to this project; global
  personal API tokens live on [`../account.md`](../account.md) and are not
  created or listed here. Each active row carries an Edit affordance beside
  Revoke (ADR-168) opening a prefilled name / scopes / expiry modal; it is
  withheld from non-managed run-bound tokens, which this table renders because
  `listTokens` filters on `project_id` alone. Editing never shows or rotates
  the secret, and unticking the last scope leaves the selection empty rather
  than falling back to the `*` wildcard. See
  [`../../system-analytics/token-lifecycle.md`](../../system-analytics/token-lifecycle.md).
- **Packages tab** (`?tab=packages`) consolidates package management for the
  project — the standalone Flows tab is gone. It stacks three regions: the
  **attached-packages** config table (each package **name links to its Flow
  Studio package detail**, plus version · trust · flows · attach / trust /
  upgrade / downgrade / detach actions), a **local packages** subsection, and
  per-package **Contents** — the shared Studio flow preview cards (the card
  **title opens the project per-flow viewer** at
  `/projects/{slug}/packages/{flowRefId}` and a right-aligned **Open in Studio**
  icon opens the Studio flow detail) followed by an artifact count line
  (`N skills · N agents · …`); the Contents block header carries an **Open in
  Studio** link to the package detail. The per-flow viewer shows the static
  graph, a **View in Studio** link, and the stored `flow.yaml` collapsed behind a
  disclosure toggle. The flow preview card surface is described in
  [`../studio/package-viewer.md`](../studio/package-viewer.md).

  The project viewer uses the installed [Flow ref](../../system-analytics/flow-packages.md#flow-references)
  in its URL. Two attached packages may display the same local Flow name.
  Resolve the link for the selected package and keep the original name
  in its YAML view.

  The **Add package** picker (ADR-132) lists, beside upstream installs,
  **local-cut installs** (Studio cuts — `package_installs` with
  `sourceLocalPackageId` set), each labeled `local-<digest12>` with a
  local-cut badge. When the selected install's package name equals an
  existing attachment's `packageName`, a **pre-flight explainer** renders
  BEFORE submit: "the fork shares its upstream's package name — rename the
  fork (Studio → manifest `name` → commit → cut) to attach it beside the
  upstream", with a link to the fork's editor. Submitting anyway surfaces the
  server's 409 `CONFLICT` naming the colliding `packageName` and the rename
  path (never an opaque DB error). There is no auto-rename and no
  attachment-level aliasing — the per-project name unique stays
  authoritative.

- **Automations tab** (`?tab=automations`, Implemented, ADR-139) replaces the visible
  Schedules tab. It aggregates one-time task launch intents, existing recurring
  task schedules, and effective agent bindings without merging their mutation
  owners. Schedule run stores a launch intent and uses the project's default
  supervisor. Returning to immediate launch restores the supervisor selected
  for that draft. `?tab=schedules` remains a compatibility alias. New links use
  `automations`. Details are in
  [`project-automations.md`](project-automations.md).

### UI completion contract (Implemented)

- The board has no PR tab or deferred placeholder. An old `?tab=prs` deep link
  follows the established invalid-tab fallback; the board does not gain a new
  query or API path.
- When no enabled, launchable Flow is available, **New Task** provides an
  explicit link to the Packages tab rather than a silent empty Flow selector.
  The existing simple-intent flowless task creation path remains available.
- Before global-admin package trust, the Packages tab uses the shared
  confirmation dialog and shows an advisory count of distinct projects attached
  to the selected package install. The count does not replace the existing
  server authorization or trust request.

Configuration status appears below the HITL inbox and task board. A late checkout result leaves both assignment and launch controls under the pointer during a click.

Board action buttons, HITL response fields, and configuration review controls use the shared primitives. New-task and project-token dialogs use a scrollable body with their actions in a separate footer. The new-task dialog focuses the title field and preserves the draft when a request fails.

The editor keeps drafts and the task and target revisions captured on open
when a live refresh updates relations. A changed revision triggers a warning
banner with an inline **Reload latest** action that reloads the committed task
into the open dialog without closing it. A target-only edit explains why the
other fields are read-only.

## States

```mermaid
stateDiagram-v2
    [*] --> Empty: no tasks
    [*] --> Backlog: task has no active run
    Backlog --> EditingInline: edit title or description
    Backlog --> EditingModal: edit card properties or relations
    Backlog --> Launching: launch
    Launching --> Flight
    Flight --> Review
    Flight --> Done
    Flight --> Crashed
    Crashed --> Backlog: recover or retry path returns task
```

## Data & APIs

### Clarification visibility (Implemented — ADR-136)

Task detail shows ordered answered clarification history and an
`awaitingClarification` indicator without changing the authored prompt. A fresh
standalone launch clears active pending clarification cards atomically; a
successful answer targets the requester or requeues the core triager according
to server-stored mode. The board never renders a stale question as answerable.

- Board read model: `web/lib/queries/board.ts`.
- Inline/full task edit: `PATCH` and `PUT`
  `/api/projects/{slug}/tasks/{number}`.
- Relation add/remove: `POST` and `DELETE`
  `/api/projects/{slug}/tasks/{number}/relations`.
- Launch options for flow/runner/branch/policy selects:
  `GET /api/runs/launch-options?taskId=...`.
- Launch run: `POST /api/runs`.
- Project Automations (Implemented, ADR-139): `GET /api/projects/{slug}/automations`
  and the project-scoped scheduled-launch routes; recurring APIs and the
  Project Settings → Agents PATCH remain authoritative for their row types.
- PR-state chip + reopen (Implemented, ADR-140/141): the board read model
  (`web/lib/queries/board.ts`) carries PR identity, state, and conflicts from the
  latest run's workspace, and the Reopen affordance posts to
  `POST /api/runs/{runId}/reopen`.
- Project Integrations tokens: `GET/POST /api/projects/{slug}/tokens` and
  `PATCH/DELETE /api/projects/{slug}/tokens/{tokenId}`. These routes remain
  scoped to `project_id = current project`; personal global tokens use
  `GET/POST /api/account/tokens` and
  `PATCH/DELETE /api/account/tokens/{tokenId}`.

- Clarifications section (Designed, ADR-189): rows come with the task-detail
  read; the recipient's answer posts
  `POST /api/projects/{slug}/tasks/{number}/clarifications/{id}/answer`
  (session auth, human only, recipient must still hold project `member`); a
  second answer racing the first is refused `409 CONFLICT` and the section
  refreshes to the stored answer. The requester's **Cancel** posts
  `DELETE /api/projects/{slug}/tasks/{number}/clarifications/{id}`, the
  session twin of the ext cancel route. Launch controls read
  `clarification_pending` from `GET /api/runs/launch-options`.
- Agent mentions (Implemented, ADR-151): **no new endpoint**. The task-detail
  page already loads the project's agents and computes launchability inline,
  so the composer's mention candidates are derived there and passed as
  props; the comment `POST` response carries `mentionedAgents` for callers
  outside the page.

Behavior details live in
[`../../system-analytics/tasks.md`](../../system-analytics/tasks.md),
[`../../system-analytics/runs.md`](../../system-analytics/runs.md),
[`../../system-analytics/social-board.md`](../../system-analytics/social-board.md),
and [`../../system-analytics/agent-mentions.md`](../../system-analytics/agent-mentions.md).
External token behavior lives in
[`../../system-analytics/external-operations.md`](../../system-analytics/external-operations.md).

## i18n

Uses `board`, `common`, `launch`, `run`, `readiness`, `taskDetail`, `tokens`,
and planned `automations` namespaces from `web/messages/{locale}.json`.
Uses `board`, `common`, `launch`, `run`, `readiness`, `taskDetail`, and
`tokens` namespaces from `web/messages/{locale}.json`. The PR-state chip and
Reopen labels (Implemented, ADR-140/141) live under the existing `board` / `run`
namespaces; EN + RU parity required. The clarifications section (Designed,
ADR-189) adds its keys — group titles, answer-format controls, blocking chip,
cancel reasons, the launch-hold reason — to `taskDetail`, with EN + RU parity.

## Linked Artifacts

- ADRs: [#adr-018](../../decisions.md#adr-018-task--run-cardinality-is-1n),
  [#adr-083](../../decisions.md#adr-083-social-board-substrate--per-project-task-numbering-typed-relations-polymorphic-actor),
  [#adr-132](../../decisions.md#adr-132-forked-package-loop--ephemeral-pins-package-experiment-axis-local-sources-upstream-sync)
  (local-cut attach picker + name-collision explainer),
  [#adr-139](../../decisions.md#adr-140-pr-lifecycle-tracking) (PR-state chip on
  flight cards),
  [#adr-140](../../decisions.md#adr-141-branch-sync-with-ai-conflict-resolver-and-reopen)
  (reopen affordance),
  [#adr-189](../../decisions.md#adr-189-addressed-task-clarification-before-execution)
  (clarifications section and launch hold; Designed).
- Behaviour (Designed): [`../../system-analytics/task-clarifications.md`](../../system-analytics/task-clarifications.md).
- Source: `web/components/board/board.tsx`,
  `web/components/board/task-card.tsx`,
  `web/components/board/task-card-description.tsx`,
  `web/components/board/task-card-editing.tsx`,
  `web/components/board/panels/integrations-panel.tsx`,
  `web/components/board/token-actions.tsx`,
  `web/components/social/markdown-body.tsx`,
  `web/components/social/task-detail-prompt-editor.tsx`,
  `web/lib/queries/board.ts`.

New task follows the [modal interaction contract](../../system-analytics/tasks.md#new-task-modal-implemented).

## Package 2 presentation (Implemented)

The project header exposes tasks before retained work details. Open Runs and working copies for grouped attempts and individual workbench links. (Implemented — ADR-209) The disclosure also lists `Done`/`Abandoned` Runs whose workspace is not removed and carries `scheduled_removal_at`, so work that left the active rail stays reachable until GC. Task detail is specified in [`task-detail.md`](task-detail.md).

## Product workspace (Implemented)

See the [Product workspace screen](product-workspace.md) for view switching and the presentation of this surface.

## Native host onboarding

The [launch dialog](../chrome/launch-dialog.md#native-host-onboarding) retains the explicit per-Run host selection and presents the actual assignment. The project administrator manages approval and the selected runner check in [Execution hosts](project-settings-execution-hosts.md).
