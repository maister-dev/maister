# Flow run detail

Wait resolution and signal delivery require an available outcome. The first available outcome is selected when the form opens. An unavailable outcome shows an error beside the selector before the request is sent.

Structured Ask appears at the originating point in the Flow node or agent
transcript. The active decision surface uses the same request and draft. An
accepted answer stays in the transcript with its note and recorded response
channel. [Structured Ask lifecycle](../../system-analytics/structured-ask.md)

## AI output repair and Human Gate rework controls (Implemented — ADR-252)

Node attempt rows and the node detail panel render bounded same-attempt AI output repair progress (`Repair r of N`, `aria-live="polite"`) and expandable round history from the public `outputRepair` projection over the existing Run stream without client polling (`web/components/runs/output-repair-summary.tsx`). Human Gate rework surfaces expose declared workspace policies (including opt-in `fresh-attempt` full rework), conditional target-session pickers (`resume` vs `new_session`), eligibility/lock badges, and `confirmationFingerprint`-bound confirmation dialogs (`web/components/board/rework-policy-pickers.tsx`). Behavior contracts live in [AI output repair](../../system-analytics/ai-output-repair.md) and [Rework session selection](../../system-analytics/rework-session-selection.md).

## ADR-140 target state (Designed)

An explicitly removed workspace preserves flow-run history but disables
Recover, Respond/Review, Gate Chat, Takeover, Rework, Export, Diff, and
Promotion with one localized unavailable explanation. Archive and Drop remain
distinct confirmations; their shared response reports retained status,
idempotency, preservation outcome, and optional archive branch.

## Cut-over terminalized legacy run (ADR-131 — Implemented)

A migration-terminalized run shows a persistent Failed cut-over banner with
timestamp, reason legacy_steps_engine_3_cutover, and links to retained
timeline, evidence and worktree history. Recover, Resume, Respond, Promote and
retry controls are absent on every tab.

- **Type:** screen.
- **Route:** `/runs/{runId}` for `flow` and `agent` workspace-backed runs
  (session-required).
- **Status:** Implemented, with ongoing refinement of the workbench and
  inspector hierarchy.
- **Source:** current route `web/app/(app)/runs/[runId]/layout.tsx` (backed by
  `web/lib/queries/run-detail/*` and `web/components/runs/detail/*`) and
  `web/app/(app)/runs/[runId]/page.tsx`; target components should reuse
  `web/components/board/flow-graph-view-section.tsx`,
  `web/components/board/run-timeline.tsx`,
  `web/components/board/evidence-graph-section.tsx`,
  `web/components/workbench/workbench-panel.tsx`, and planned
  [`run-inspector.md`](run-inspector.md).

## JTBD

When I open a structured Flow run, I want to see the Flow execution first -
current node, completed nodes, gate results, artifacts, timing, and token cost -
so I can understand what the automation did before I review files or promote a
branch.

When I open a standalone agent run, I want to see session activity, evidence,
review status, and branch context without a fake graph, so I can inspect what
the agent did even when no Flow manifest was involved.

When a run reaches review, I want the current review node to point me into the
change review surface without losing the Flow story, so I can judge code changes
in the context of the step that produced them.

When a consensus node is running or blocked, I want the selected node result to
show draft participants, round state, disagreements, HITL resolution state, and
the final plan artifact — so I can understand agreement work without leaving the
Flow run detail.

Failed attempts show a localized explanation, an allow-listed diagnostic error
code, and the recorded exit code in the selected node, agent result, and
timeline. Raw command bodies and server output are not copied into these
messages. Missing or unrecognized error codes receive the localized
unknown-cause explanation. Flow verification describes recorded checks
separately from the Run and attempt statuses.

## Admission and failure provenance

The Run consumes its accepted task input and settings, including answered
clarifications, pinned target/assets and runner identity. Later task edits cannot
silently change an executing request. A same-run recovery preserves the original
admission/input and requires current recovery authority; a successor retry is a
new linked decision. The [launch contract](../../system-analytics/task-launch-admission.md)
owns these rules and compatibility limits for historical receipts.

An agent preparation failure is shown separately from a negative task
assessment. The result exposes the infrastructure cause, remediation and
expandable safe diagnostics (stage, operation, assignment/epoch and cause chain
when recorded). Its preparation wording stays neutral about past model execution:
a continuation can fail after an earlier session. Task qualification status
claims no model start only with explicit source proof. A missing baseline is not
presented as successful preparation; missing historical causes remain unknown.
Operational runs still have no promotion or Git delivery actions.

## Roles & capabilities

| Role                  | Sees / does                                                                                                         |
| --------------------- | ------------------------------------------------------------------------------------------------------------------- |
| Project viewer        | Sees run status, Flow result, timeline, evidence, and run-scoped diff through `readBoard` semantics.                |
| Project member        | Adds repo file browsing through `readRepoFiles`, answers assigned HITL, and can use available lifecycle actions.    |
| Project admin / owner | Has member capabilities plus project-level settings and promotion authority where the underlying action permits it. |
| Global admin          | Bypasses project role checks as owner-equivalent.                                                                   |

Source file browsing stays stricter than run-scoped diff: the file tree and
source viewer require `readRepoFiles`; the diff remains run-scoped review
evidence.

## Navigation

- **Entry:** project board run card, inbox HITL item, active workspace row,
  scheduler/assignment surfaces, and deep links from evidence or review
  comments.
- **Primary landing:** the Flow result surface, with the current node selected.
  Standalone agent runs land on an agent activity/result center.
- **Within:** node selection changes the result panel; Timeline/Evidence
  workbench tabs and the collapsed Files/Diff disclosure open
  [`workbench.md`](workbench.md); the right inspector opens
  [`run-inspector.md`](run-inspector.md). The header's **Changes** link opens
  and scrolls to the Diff tab for the scope shown in the summary.
- **Deep links:** node, workbench, file, diff, inspector, and fullscreen Flow
  state follow the shared URL contract in [`workbench.md`](workbench.md).
- **Exit:** **Back to board** in the top toolbar, promote/open PR/export/handoff
  actions,
  or linked task details.

```mermaid
flowchart TD
    Board["Project board"] --> Run["Flow run detail"]
    Inbox["Inbox HITL item"] --> Run
    Run --> Flow["Flow result"]
    Run --> Workbench["Workbench"]
    Run --> Inspector["Run inspector"]
    Flow --> Node["Selected node result"]
    Node --> Diff["Review changes"]
    Workbench --> Files["Files"]
    Workbench --> Diff
    Workbench --> Evidence["Evidence"]
    Inspector --> Actions["Promote / PR / export / recover"]
```

## Layout & regions

The desktop Run shell can show a 380px inspector beside the main content.
Below 1280px the open inspector overlays the main content.

1. **Run header** - the **task title** as the H1, a `KEY-N` chip beside the run
   status, an eyebrow reading `Flow › current node`, the worktree branch in the
   status row, the executor, compact `+/-` change size, and a collapsible **Task**
   block rendering the task prompt (Markdown). This replaces the prior
   `"<KEY-N> <branch>"` heading so the page answers "what is this run about".
   The header also carries a **behind/ahead chip** summarizing the run branch's drift
   against its target and a **PR-state chip** (`open` / `merged` / `closed`); a
   conflicted PR renders a distinct conflicts affordance linking to Reopen. Both
   render from the `run` namespace in `web/components/runs/run-header.tsx`; see
   the [Branch sync & PR lifecycle](#branch-sync--pr-lifecycle-designed) section
   below.
2. **Main result** - the default center for non-scratch runs. Flow runs combine
   a readable graph or node list with a selected-node result panel. The selected
   node shows status, attempts, duration, token/cost contribution, produced
   artifacts, gate verdicts, HITL prompt/response, the **resolved agent prompt**
   per attempt (collapsible; a manifest-template fallback is shown for runs
   captured before `node_attempts.resolved_prompt` shipped), and logs where
   relevant. The selected node also carries an expandable **agent transcript**
   panel (assistant text, thinking, tool calls, usage) rendered from
   `GET /api/runs/{runId}/transcript?node=`; the active node auto-expands and
   appends live while the agent streams. The [Compact / Detailed selector](../../system-analytics/workbench.md#conversation-display)
   changes the displayed transcript for the selected node or standalone agent.
   Per-node status renders as a localized
   icon + tooltip (not raw status text) in the node list, the canvas chip, and
   the selected-node status field. → [`runs.md`](../../system-analytics/runs.md)
   "Run transparency". The executing node on the graph has an expanding glow
   in its accent color. With reduced motion enabled, the glow is static.
   For a `consensus` node, the selected result additionally shows participant
   draft rows, current round, verifier rotation, material-axis agreement chips,
   disagreement excerpts, child draft run links, and the required
   `consensus_plan` / `debate_log` artifacts. Draft and debate bodies are
   capped; full payloads open through Evidence/Workbench artifact routes.
   Standalone agent runs instead show session status, latest activity, evidence,
   and review or diff entry points. Their transcript is the full dialog
   (Implemented — ADR-182): every prompt the agent was sent (initial, resume,
   rework, message) appears as a user row at dispatch, and a message steered
   into a running turn appears where the operator sent it.
3. **Review entry point** - when the selected node is a review or human gate,
   the node result shows open threads, dirty-state warnings, readiness status,
   and a clear **Review changes** action that opens the Diff tab.
4. **Secondary workbench** - Timeline and Evidence remain one click away through
   [`workbench.md`](workbench.md). Files and Diff are available in a single
   collapsed-by-default **Files / Diff** disclosure below the Flow result; deep
   links open it directly. They support inspection but do not replace the Flow
   result as the landing view.
5. **Run inspector** - a collapsible right sidebar documented in
   [`run-inspector.md`](run-inspector.md). It stays available across Flow,
   Files, Diff, Evidence, and Timeline. Its **Flow** tab now also hosts the
   node-settings, capability-profile, and resolved-capability-set blocks
   (relocated out of the center to keep the transcript the focus).

The Flow result should not render as a card inside another card. It owns the
page center; individual node summaries, artifact rows, and modal details may use
cards.

### UI completion contract (Implemented)

The header shows the live updates connection as a chip beside the run title.
It announces `connecting`, `live`, `reconnecting`, and `disconnected` states
with text and a manual reconnect action; this is presentation only and never
changes execution state. The shell is the one subscription owner for child
refresh, inspector, transcript, and graph consumers.

For `Review`, the header reuses the inspector's Review/Promote operation. A
non-immediately-promotable run opens the existing review surface; an
immediately-promotable run still passes the inspector's mode, reviewed commit,
readiness, target-drift, and diff-completeness guards before submitting.

At final Review the workbench opens **Review changes** by default. This tab
uses `wb=diff` and places readiness and delivery controls above one scoped
diff. Added and deleted files use the full width. Modified files retain the
selected layout. The earlier human review gate keeps its own `wb=review`
decision workspace.

For a checkout retained by a Supervisor, the header links to Review. The
operator selects a delivery method there. When the saved policy disables
push, merging or opening a pull request requires explicit permission to push
for this operation only. Changing the method clears that permission. The
request includes the reviewed source HEAD and fingerprint alongside the
target commit. A pull request requires a supported provider at the approved
remote.

A task run launched with **Publish branch** pushes its committed branch after
delivery readiness passes. The Run shows the remote and branch on completion.
A failed push leaves the Run in Review with the Git error and **Retry delivery**.
Retries reuse the saved destination and only push fast-forward updates. The Git
panel's **Publish** action remains available for a handoff without completing
delivery.

## States

**Pending HITL answer read state (P0-4 — Implemented).** `answerState` distinguishes
an open request from a stored answer whose `responded_at` is still NULL.
The run-page card shows the chosen option read-only and an authorized,
single identical-payload “Retry delivery” action; 202 resume/delivery states
show that view immediately and refresh keeps it. Localized refusal copy uses
`code` and `details.reason`, with prompt-owner `causeCode` as a monospaced
diagnostic. A 409 `session_ended` says the agent session ended before the
answer arrived, so it was not delivered, and that Recover will ask again if the
run can be recovered; the card keeps the saved choice read-only with **no**
retry control until the crash boundary closes the row. A 410
`permission_not_pending` says the request is no longer pending and closes the
card. This feedback survives card removal (Implemented).
The replaceable budget-breach `stage: "failed"` is the exception: it retains
the server-approved recovery controls instead of showing a delivery retry.

Run lifecycle state transitions for Flow runs:

```mermaid
stateDiagram-v2
    [*] --> Pending
    Pending --> Running
    Running --> NeedsInput: HITL or permission request
    NeedsInput --> NeedsInputIdle: keepalive expires
    NeedsInputIdle --> Running: response resumes session
    Running --> Review: Flow gates complete
    Review --> Done: promote succeeds
    Running --> Crashed
    Running --> Failed
    NeedsInput --> Crashed
    Review --> Crashed
    Review --> HumanWorking: rework claim (ADR-160)
    Failed --> HumanWorking: rework claim (ADR-228)
    Crashed --> HumanWorking: rework claim (ADR-228)
    HumanWorking --> Running: rework return
    HumanWorking --> Review: release from Review / terminal complete_node
    HumanWorking --> Failed: release from failed_rework_claim
    HumanWorking --> Crashed: release from crashed_rework_claim
    HumanWorking --> Abandoned: abandon
    Crashed --> Running: recover succeeds
    Crashed --> Abandoned: discard or archive
    Review --> Abandoned: abandon
```

The landing focus follows state:

| State                           | Main focus                                                                                                                 |
| ------------------------------- | -------------------------------------------------------------------------------------------------------------------------- |
| `Pending` / `Running`           | Flow result with current node selected, or agent activity center                                                           |
| `WaitingOnChildren`             | Flow result with the parked orchestrator or consensus node selected; consensus shows draft child status and round progress |
| `NeedsInput` / `NeedsInputIdle` | Flow result with the blocked HITL node selected; consensus no-agreement HITL shows the four resolution decisions           |
| `Review`                        | Review-producing node or agent result with a prominent review action                                                       |
| `Crashed`                       | Flow or agent result plus crash/recover panel; the panel carries a cause line from the run's terminal cause; `discard-only` eligible runs surface rework-claim handoff as primary when recoverable actions do not apply |
| `HumanWorking`                  | Owner checkout context (branch + worktree path), dirty-worktree Git panel link, Return mode/source/summary controls, and Release control |
| `Done` / `Failed` / `Abandoned` | Frozen result with Timeline and Evidence close at hand; `Failed` / `Abandoned` add a `TerminalCauseNotice` (icon + title + cause); eligible `Failed` Flow runs surface the rework-claim handoff panel |

**Terminal cause (Implemented).** The page reads `getRunDetail`'s
`terminalCause` (the
[domain-event read rule](../../system-analytics/domain-events.md#terminal-cause-implemented))
and renders a title per status and one primary line: the reason's localized
copy (`run.terminalCause.reasons.<token>`) leads; the code's copy
(`run.failure.codes.<code>`) stands in only when the reason has none. A reason
without copy is never the primary text — the code's copy, or the localized
"No further detail was recorded." line (`run.terminalCause.unknownReason`),
leads and a muted `reason: <token>` line follows. A raw code is never
rendered, and a cause with neither copy nor reason renders no notice. The
`source` is not rendered.

## Context usage

The live session view and selected node transcript show context for their own session or attempt. A typed prompt limit appears in the attempt, gate or terminal diagnostic. Failed gates preserve the action’s existing recovery boundary. See [ACP context observations](../../system-analytics/acp-context.md).

## Data & APIs

- `getRunDetail(runId)` supplies run, project, branch, workspace, HITL,
  lifecycle metadata, and the **task title + prompt**, **flow ref**, and
  **current node label** that feed the task-first header. It also supplies
  persisted runner-resolution warnings from `run_sessions.resolution_warning`,
  so the run page still shows soft model/provider fallback advisories even if
  the post-commit event-log append failed. For `budget_breach` HITL rows it also
  supplies the server-computed option list, `claimStage`, and the budget
  progress DTO used by the run-detail decision panel. Its `continuation` block (`deriveRunContinuation`) exposes `reworkClaimAvailable`, `disabledReason`, `originStatus`, `anchorNodeId`, `anchorNodeType`, `allowedReturnModes`, `defaultReturnMode`, `completeNodeDisabledReason`, `publishedSource`, and `handoffSource` (read from `workspaces.handoff_*`, zero SSR git shell-out).
- `loadRunManifest(runId)`, `compileManifest`, `buildGraphTopology`, and
  `presentationLayout` build the Flow topology when a pinned manifest exists.
  Agent runs without a manifest use an agent result DTO instead of Flow
  topology.
- The inline Flow graph refreshes on connection and committed graph changes.
  `GET /api/runs/{runId}/graph-status` reads the highest attempt per node,
  its gates and the open wait on the current node. Consensus nodes use the
  same visual language and type tooltip as the Studio editor.
- The layout reconciles costs once and loads the timeline and cost summary
  together. Initial graph statuses reuse that timeline, including gates and
  retries. Each `TimelineEntry` carries the per-attempt `resolvedPrompt`.
- `buildEvidenceGraph(runId)`, `getFlowRunVerification(runId, projectId)`,
  `getRunSettings(runId)`, and capability profile queries feed the selected
  node result and inspector summaries.
- The header uses the shared `GET /api/runs/{runId}/peek/stream` connection.
  It refreshes on connection or reconnection, a main Run summary change, or
  a new execution change after the Run settles. Ordinary output updates the
  transcript without a header request for graph status.
- Workbench routes are listed in [`workbench.md`](workbench.md).
- Branch sync + PR lifecycle (Implemented, ADR-140/141): `POST /api/runs/{runId}/sync`
  and `POST /api/runs/{runId}/reopen` back the Sync branch and Reopen actions;
  `getRunDetail(runId)` additionally supplies `prState` and `prHasConflicts` (which
  feed the header PR chip) — NOT `prMergedAt` / `prMergeCommitSha`, which are
  persisted on `workspaces` but exposed by no query and no screen. The current
  `run_sync_attempts` phase does not come from `getRunDetail` either: the review
  panel's sync bundle is assembled separately by `lib/runs/sync-panel-data.ts`.
  Behavior:
  [`../../system-analytics/branch-sync.md`](../../system-analytics/branch-sync.md).

Behavior belongs in [`../../system-analytics/runs.md`](../../system-analytics/runs.md),
[`../../system-analytics/flow-graph.md`](../../system-analytics/flow-graph.md),
and [`../../system-analytics/hitl.md`](../../system-analytics/hitl.md); this
screen doc describes the surface.

## i18n

`run`, `runContinuation`, `workbench`, `evidence`, and `readiness`.

ADR-228 (Implemented) adds localized copy in `runContinuation` and `run` for `Failed`/`Crashed` Claim controls, localized `disabledReasonCode` refusals, localized origin-status/node-type labels, dirty-worktree Git panel guidance links, Return mode radio and disabled `complete_node` explanations, handoff branch source selection (for all rework claims), optional `summary` input, confirmation dialog on Release, `empty_commits_confirmation_required` inline confirmation, toast feedback, and `decisionLabel` arms (`review_rework_claim`, `failed_rework_claim`, `crashed_rework_claim`, `operator_interrupt`); EN + RU parity is required.

The consensus node adds consensus labels under the existing `run` and `evidence` namespaces:
participant draft, verifier, target, round, agreement reached, no consensus,
human resolution, consensus plan, debate log, and bounded excerpt labels. EN +
RU parity is required.

ADR-140/141 add branch-sync and PR-lifecycle labels under the existing `run`
namespace: the behind/ahead and PR-state chips, the Sync branch dialog
(strategy / runner / push / AI-resolver controls), the sync-in-progress phase
labels and Stop, the drift-card Sync branch action, the Reopen action, and the
`ai_rebase_merge` auto-finalize checkbox. EN + RU parity required.

ADR-181 adds `run.recoverBusy` (the recover panel's notice for a worktree a
workbench operation still owns). EN + RU parity required.

ADR-125 adds budget-breach labels under the existing run/HITL namespaces:
progress metrics, `Raise & continue`, `Restart fresh`, `Park the result`,
snapshot/export mode labels, branch-name validation text, discard/drop
confirmation, and staged-claim status text. The same strings are used by the
Inbox card and the run-detail panel.

## Branch sync & PR lifecycle (Implemented)

Branch sync (ADR-141) and PR lifecycle tracking (ADR-140) add run-finishing
affordances for a `Review` run whose branch fell behind its target and for a
`Done` run whose PR later conflicts. Eligibility, the mechanical-vs-agent-resolver
paths, the verification gate, and reopen live in
[`../../system-analytics/branch-sync.md`](../../system-analytics/branch-sync.md);
this screen owns only the surface. All copy comes from the `run` namespace.

- **Behind/ahead chip** — the drift indicator (ahead N / behind N) against the
  promotion target; behind > 0 is what makes Sync branch actionable. Rendered on
  the REVIEW PANEL (`web/components/runs/review-panel.tsx`, `review-ahead-behind`),
  not the run header. Its copy is PRE-RESOLVED server-side by
  `buildRunSyncPanelData` — the panel never formats the counts itself.
- **PR-state chip** — a header/inspector chip reflecting persisted
  `workspaces.pr_state` (`open` / `merged` / `closed`). A conflicted PR
  (`pr_has_conflicts`) renders a distinct conflicts affordance that links to the
  Reopen action documented in [`run-inspector.md`](run-inspector.md).
- **Sync branch dialog** — opened from the behind/ahead chip or the drift card.
  There is NO `sync-branch-dialog.tsx`: it is inline in
  `web/components/runs/review-panel.tsx` (`review-sync-dialog`), with a strategy select
  (`rebase` / `merge`, defaulting to the project `sync_strategy_default`), a
  resolver-runner select (defaulting through the sync-runner chain), a **push**
  toggle, and a "resolve conflicts with AI agent" checkbox **default ON**.
  (ADR-181 — Implemented) This inline dialog is removed: `review-sync-open` and
  the drift card's Sync branch open the run git panel's Update section
  (`?git=update`, [`git-panel.md`](git-panel.md)).
- **Sync-in-progress panel** — while an attempt runs it shows the durable
  `run_sync_attempts` phase (`starting → rebasing → agent_running → verifying →
pushing`), resolved server-side by `buildRunSyncPanelData`. It is TEXT ONLY —
  there is no Stop control (a runaway resolver is bounded by the
  `SYNC_ATTEMPT_MAX_MINUTES` active-time cap, not by a UI action). A resolver
  requesting permission surfaces through the normal HITL / `NeedsInput` path, not
  this panel.
- **Drift card action** — the existing target-drift card (`run.targetDrift`,
  today offering only **Promote anyway**) gains **Sync branch** as a primary
  action beside **Promote anyway** in `web/components/runs/review-panel.tsx`.
  `run-header-promotion-action.tsx` carries NO sync affordance.
- **Diverged-publication notice** (ADR-181 — Implemented) — a squashing PR
  promotion refused because the PR branch holds commits the run does not
  (`CONFLICT` `details.reason: publication_diverged`) is NOT the merge-conflict
  card: the review panel shows `review-publication-diverged`
  (`run.publicationDiverged`) with **Sync branch** into the git panel's Update,
  where the operator updates onto the publication first; the header's one-click
  Promote reports the same copy. Any other `CONFLICT` keeps the conflict card.
- **Merged-PR refusal** (ADR-181 — Implemented) — a `pull_request` promotion
  whose recorded PR the provider already merged without the run's later
  commits (`PRECONDITION` `details.reason: merged_pr_behind`) shows
  `run.mergedPrBehind` in the review panel's alert line, and the header's
  Promote reports the same copy: nothing changed, open a new PR for those
  commits in the git panel. A PR merged at the run's head needs no copy — the
  promotion finalizes it as it stands.
- **`ai_rebase_merge` promote dialog** — when the resolved promotion mode is
  `ai_rebase_merge`, the promote dialog gains an **auto-finalize after resolve**
  checkbox, **default OFF** (two-step default: a resolved conflict returns the run
  to `Review` for a clean re-promote; checked finalizes to `Done` best-effort).

## Run git panel (ADR-181)

For every parked run — `Review | Crashed | Failed | Done | Abandoned`, and
`HumanWorking` for the open rework claim's owner — the lifecycle actions open
the run git panel ([`git-panel.md`](git-panel.md)). It covers commit,
discard, publish under a public branch name, update onto base / target /
published, open and finalize a PR, and re-attach a removed worktree. It
replaces the Export dialog and absorbs the review panel's Sync branch dialog.
Promote, the readiness and drift chips and the ahead/behind chip stay on the
review panel. A `Failed` run stays listed wherever a `Crashed` one is — the
portfolio, the project workspace list, the rail and the board's Backlog card
menu — so its git actions are reachable without knowing its URL. One writer
per worktree holds for Recover too: while a git panel operation or a parked PR
finalize owns a `Crashed` run's tree, Recover is refused `busy` and the recover
panel shows the retryable `run.recoverBusy` notice ("retry once it finishes")
rather than the discard advice every other refusal carries. Behavior:
[`../../system-analytics/workbench-git.md`](../../system-analytics/workbench-git.md).

## Budget-breach panel

When the pending HITL kind is `budget_breach`, the run-detail panel mirrors the
Inbox decision surface: a progress block first, then icon+label actions rendered
from server `availableOptions`. Raise submits the canonical
`{optionId:"raise", response:{dimension,newLimit}}` payload while the route still
accepts legacy `raiseTo`. Restart submits `{optionId:"restart", restartLaunch}`
with the confirmed launch preview. Park submits the selected mode and
includes `branchName` only for export. Discard submits
`{optionId:"abandon", response:{dropWorkspace}}`. Dropping the workspace
requires confirmation.
Unavailable options are hidden. While a restart is claimed, an authorized
user opening the Run can select **Retry delivery** to reconcile the saved
decision without generating another preview. Other options return after a
definitive refusal releases that claim. An uncertain checkpoint keeps the
claim and its original command until reconciliation.

## Consensus acceptance criteria

- A selected consensus node uses the shared graph card, tooltip, status chip,
  and node-detail layout used by other graph nodes.
- `WaitingOnChildren` explains which draft children are still running without
  consuming a scheduler-slot-like visual state; the parked coordinator node
  itself reads `WaitingOnChildren` (pause glyph, "Ждёт подзадач"), not
  `NeedsInput` — no HITL exists while the parent waits.
- `NeedsInput` selects the consensus node and shows the same decision options as
  Inbox, with no duplicate or conflicting controls.
- Terminal consensus success shows exactly one current `consensus_plan` and one
  current `debate_log` artifact close to the node result and in Evidence.

## Review-gate decision placement (Implemented — ADR-138)

An open Flow review gate renders one Review Workspace decision rail, reached by
`wb=review&scope=review`; `RunHitlResponse` is not rendered elsewhere on this
run page. The workspace shows its reviewed base-to-working-tree source,
freshness, threads, feedback preview, and one approve/request-changes decision.
The final delivery `ReviewPanel` stays a promotion surface with its own
base-to-run-to-target meaning. Both paths must state that distinction in EN/RU.

## Continuation controls (Implemented — ADR-160/161/228)

Two operator affordances share this page and are never both actionable at once,
because they enter from different run statuses.

**Handoff panel (rework claim).** On an eligible `Review`, `Failed`, or `Crashed` run (`Review` keeps `#review-panel` and the header Promote/Review CTA primary; recoverable `Crashed` keeps `#run-recovery` primary; active `HumanWorking` claims and unclaimed eligible `Failed` / `discard-only` `Crashed` runs promote `#run-handoff`; ineligible runs surface localized `disabledReasonCode` copy without rendering raw server messages) the panel offers _Take for
rework_; on a `HumanWorking` run held by an open rework claim it offers dirty-worktree guidance with Git panel deep links (`?git=publish` / `?git=tree`), _Return
to flow_, and a confirmed _Release_ dialog (indicating the localized `originStatus`). Availability, the refusal code, the anchor node, and the allowed return modes are all server-owned — the client renders what it is given and
never re-derives eligibility. Return renders a handoff branch source selector whenever `handoffSource !== null` (for both `Review` and `Failed`/`Crashed` claims), an optional `summary` input, and — for `Failed`/`Crashed` claims — an `ai_coding` mode radio (`Continue after <node>` default vs `Restart <node>`, disabling `Continue` with localized `completeNodeDisabledReason` copy when required) or a `cli`/`check` restart-only notice, an inline zero-commit confirmation resubmitting `allowEmptyCommits: true` on `409 empty_commits_confirmation_required`, and typed `PRECONDITION`/`CONFLICT` error rendering keyed by `code` + `details.reason` (such as `missing_produced_file` naming `details.path`, `invalid_produced_path`, `evidence_not_ready`, or `dirty_worktree`). While a claim is open, the local checkout context (branch + real worktree path for clipboard copy) is serialized and rendered **only** for the claim owner with repository-file read permission (`canAct && canReadRepoFiles`). A non-fast-forward _Return_ renders only the server's structured remediation — the exact command, the local/remote SHAs, and how far the branch has diverged — as copyable text without duplicating a generic error banner.

**Project Flow detail controls (Implemented).** The Run status row includes the
execution-policy badge and the authorized **Stop run** action. A long branch
pair uses the remaining width and exposes its full value on demand. The row
wraps on small screens. The selected-step header includes **Stop current
step** beside the current badge only when the selection matches the live Run
cursor. A separate keyboard- and touch-accessible info button explains the
effect. When the cursor itself has no renderable card, the Run summary hosts
the step action. Request failures stay visible. Operation semantics are in
[Run continuation](../../system-analytics/run-continuation.md).

**Node-interrupt controls.** A live agent node (`ai_coding | judge |
orchestrator`) carries an interrupt trigger; `cli` and `check` nodes refuse with
a message that names the deferral rather than failing obscurely. Once the run has
parked with a `node_interrupt` HITL, the decision surface renders the four
server-supplied options with _Restart node_ marked as the one-click default,
_Resume_ and _Stop_ beside it, and the rarer _Restart from_ behind a disclosure
toggle so it does not compete with the default. A correction textarea and a
workspace-policy selector apply to both restart options. Options the server
marked unavailable render disabled with their reason — the safety cap disables
only the two restarts, never Resume or Stop.

The interrupt is answered through the SAME decision surface everywhere it
appears — run detail, the HITL inbox, and the cross-project inbox — because all
of them resolve the option matrix from one server loader. No surface falls back
to a raw JSON response body.

**Host-paused interrupt (Implemented — ADR-183).** When the execution host
parked the node under outbox pressure, the same card opens with the
`nodeInterrupt.hostPaused` notice ("The execution host paused node {node} —
its event budget is exhausted. It resumes automatically when the host catches
up; you can also stop or restart it.") in place of the operator-interrupt lead
line,
selected by the row's `schema.cause`. The four options are unchanged, but
_Resume_ — not _Restart node_ — is the marked one-click default and the primary
(amber) button: a restart would discard the ACP context the park preserved and
spend an operator restart (the server's option matrix sets `defaultOptionId`
from the cause; ADR-183 amendment 2026-09-28). The
system answers _Resume_ itself when the host recovers, and a card answered that
way disappears like any answered HITL.

**Queued by host pressure (Implemented — ADR-183).** Any `Pending` run shows an
amber ▲ chip with the reason (`run.queueReason.host_pressured`) beside the
unchanged `Pending` status chip while the execution host refuses new work —
derived on read from the host's pressure record, no column, so it names what
the run waits on now, not what queued it. Like the queue position, the chip is
rendered with the page: a `Pending` run streams nothing, so it refreshes on the
run's start or a reload. There is no board queue badge.

## Public result panel + tree cost facts (Implemented — ADR-165)

Surface only; the behaviour it renders lives in
[`../../system-analytics/run-results.md`](../../system-analytics/run-results.md).

**Public result panel** — rendered in the inspector column beside
`NodeTranscriptPanel`, and ONLY when the run has a `result_contract` or at least
one `run_results` row. A run without either renders nothing at all (no empty
card):

| Element | Content |
| --- | --- |
| Header | `schemaRef` (`<flowRefId>@<rev12>:<schemaStem>`), copyable |
| Validity glyph | per `resultStatus` — `valid` green check · `stale` amber · `invalid` danger · `missing` danger · `absent` muted dash · `pending` spinner · `unavailable` muted |
| Revision | `revision N`, with the superseded chain count when > 1 |
| Collected marker | "collected" + relative time when `first_collected_at` is set; nothing otherwise |
| Value | JSON viewer over the validated value; collapsed by default past a fold |
| Failure | for `invalid` / `unavailable` with a reason: the `invalid_reason` class and its message |

A `Done` run whose `workspaces.promotion_state` is still `'none'` and which has
no `promoted_head_sha` shows a "completed without promotion" fact — derived, no
new column.

**Child results** — the inspector's child-runs list shows execution and public-result
status independently on each child row, so a coordinator's fan-out is readable
without opening each child. See the [child Run peek](child-run-peek.md).

**Tree cost facts** — the run cost panel gains "Tree total tokens" and "Tree
wall-clock" beside the per-run facts, shown ONLY for a tree root that has
children. Sourced from `GET /api/runs/{runId}/cost-summary`'s optional `tree`
object.

All strings are EN + RU; icons follow the repo's icon-affordance convention and a
success state renders as a green check glyph, never the word.

## Run timing facts (Implemented — ADR-208)

The header's "Active time" (a sum of node-attempt durations) is replaced by
**Duration** (wall clock, live while the Run is active) and **Execution**
(union of execution intervals minus waits, with `≈` for `partial` and `—` plus a
reason for `unavailable`). An icon button beside Execution opens the breakdown
popover (admission, human input, idle/checkpoint, child Runs, other). See
[run timing](../../system-analytics/runs.md#run-timing).

## Linked artifacts

- Blocks: [`run-inspector.md`](run-inspector.md), [`workbench.md`](workbench.md).
- Behavior: [`../../system-analytics/runs.md`](../../system-analytics/runs.md),
  [`../../system-analytics/flow-graph.md`](../../system-analytics/flow-graph.md),
  [`../../system-analytics/hitl.md`](../../system-analytics/hitl.md),
  [`../../system-analytics/consensus.md`](../../system-analytics/consensus.md),
  [`../../system-analytics/branch-sync.md`](../../system-analytics/branch-sync.md),
  [`../../system-analytics/run-continuation.md`](../../system-analytics/run-continuation.md).
- ADRs: [ADR-052](../../decisions.md#adr-052-live-node-status-coloring-via-sse-triggered-graph-status-refetch),
  [ADR-053](../../decisions.md#adr-053-workbench-file-tree-git-tracked-only-member-gated-reads),
  [ADR-066](../../decisions.md#adr-066-editor-and-diff-rendering-stack-shiki-git-diff-view-codemirror),
  [ADR-082](../../decisions.md#adr-082-review-diff-completeness-with-dirty-state-protocol-and-scope-switcher),
  [ADR-109](../../decisions.md#adr-109-consensus-flow-graph-node--engine-owned-unanimous-draft-verification-and-human-resolution),
  [ADR-140](../../decisions.md#adr-140-pr-lifecycle-tracking),
  [ADR-141](../../decisions.md#adr-141-branch-sync-with-ai-conflict-resolver-and-reopen),
  [ADR-160](../../decisions.md#adr-160-review-run-rework-claim-with-fast-forward-only-handoff-round-trip),
  [ADR-161](../../decisions.md#adr-161-operator-node-interrupt-with-corrective-restart),
  [ADR-228](../../decisions.md#adr-228-failed-and-crashed-flow-node-rework-claim).
- Source: `web/app/(app)/runs/[runId]/layout.tsx`,
  `web/components/board/flow-graph-view-section.tsx`,
  `web/components/board/run-timeline.tsx`,
  `web/components/board/evidence-graph-section.tsx`,
  `web/components/runs/review-panel.tsx`,
  `web/components/runs/run-continuation-actions.tsx`,
  `web/components/runs/node-interrupt-controls.tsx`,
  `web/components/runs/checkout-context.tsx`.

## Plan-review panel (Implemented — ADR-137)

The parent card leads with a localized review prompt. While decisions remain,
a next-step callout shows the answered count and lists every decision by its
question; each open entry links to its card. The captured `plan-document`
snapshot renders as GitHub-flavored markdown without raw HTML or images,
through the bounded artifact preview. Its second-level headings become jump
links, the body expands in place and the payload can be downloaded. Reading
the document requires `readRepoFiles`; otherwise the panel states that the
content is restricted. Assumptions form a numbered, collapsible list: the
summary shows the default and the body shows the statement and impact.
Approve explicitly records those current defaults and is disabled while any
decision child remains. The panel subscribes through the page's existing run
stream provider; it opens no second EventSource.

Every unresolved Plan-review child is also rendered as its own actionable
run-detail card, in the parent's decision order and numbered against its
decision count. The card leads with the question; text after its first
question mark follows as context, and inline code keeps code styling. Options
form a labelled radio group with the recommended option preselected and
badged; `Pros:` and `Cons:` consequences are listed separately. **Answer**
submits only the selected server-provided option ID. The primary card shows
the total outstanding-request count. After a decision answer refreshes the
page, focus moves to the next remaining decision card, or to the first pending
card when none remain, so keyboard users continue the sequence without
searching the page. Source: `web/components/board/plan-review-panels.tsx`,
`web/lib/flows/plan-review-view.ts`.

When every decision of the round kept its answer from the previous round
(ADR-137 amendment 2026-12-13), the callout turns into a resolved state: no
decision card is rendered, each decision is checked with "Kept from the
previous round" and the chosen option, and Approve is enabled.

When nothing on the run waits for an answer, the pending-input region reports
it. If another task in the same project waits for the viewer, a callout names
it with its key, title and open request count, and **Go to the next task**
opens that run at its pending input. Order follows the project inbox, the
current run is skipped, and the callout needs a role that can respond. Source:
`web/lib/inbox/next-pending-task.ts`.

## Child Run peek (Implemented)

Descendant entries open the [read-only peek](child-run-peek.md); interactive actions require the full selected Run.

## Scheduled agent input

An agent-driven cron run retains its claimed request independently of task.prompt. Request-bearing Flow admission pins the checked revision and refuses any graph with a successful path that avoids a primary AI action. Supported node, AI-gate and consensus prompts receive literal input after ordinary rendering; permission-resume prompts and owned replay keep their existing contract. Execution history and the inspector expose the original text only with readRepoFiles, through the [scheduled input contract](../../system-analytics/scheduled-agent-requests.md).

The Run layout follows the [Flow verification contract](../../system-analytics/readiness.md#run-page-verification-implemented).

## Package 2 presentation (Implemented)

The initial viewport shows the Run outcome and its next applicable action. Results and checks provides recorded verification and retained output even when execution fails.

Long USER disclosure presentation: [workbench contract](../../system-analytics/workbench.md#compact-user-presentation-designed).

## Product workspace (Implemented)

See the [Product workspace screen](../projects/product-workspace.md) for view switching and the presentation of this surface.

## Inline injected memory disclosure (Implemented — ADR-234)

- `GET /api/runs/{runId}/transcript?node=` (and standalone run transcript scope) exposes `attemptId` on `RunNodeTranscript` / `TranscriptPageMessage` and attaches live-RBAC `injectedMemory` (`loadInjectedMemoryForViewer`) bound to `(run_id, node_attempt_id)` for Flow runs or `(run_id)` with `node_attempt_id IS NULL` for standalone project/company runs (`authorizePeekRun` handles `projectId === null` company runs cleanly).
- `NodeTranscriptPanel`, `AgentRunTranscript`, and `RunTranscriptPanel` render the shared collapsed-by-default `<InjectedMemoryDisclosure>` inline with `--memory-*` semantic tokens, live revocation masking, and snapshot feedback (`POST /api/brain/snapshots/{snapshotId}/feedback`) ([ADR-234](../../decisions.md#adr-234-invisible-by-default-ambient-memory-injection-adr-213-relevance-guard-and-live-rbac-inline-disclosure), Implemented).

## Gate Chat & Structured Ask clipboard images (Implemented)

`GateChatPanel` supports `Ctrl+V` / `Cmd+V` screenshot paste, drag-and-drop, and image-only turns (up to 6 PNG/JPEG images, 8 MiB each / 24 MiB combined) with inline thumbnails backed by `GET /api/runs/{runId}/hitl/{hitlRequestId}/chat/attachments/{attachmentId}`, and `StructuredAskUploadField` supports `clipboardData.items` screenshot paste with staged thumbnail preview. See [Clipboard image paste](../../system-analytics/clipboard-image-paste.md).

## Shared Knowledge workspace (Implemented)

Finished task Runs expose Extract lessons even if the project switch is off or the Run has no accepted result.

[Workspace contract](../../system-analytics/shared-knowledge-workspace.md).
