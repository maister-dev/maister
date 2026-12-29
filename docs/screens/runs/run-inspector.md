# Run inspector

The pending-input panel opens Structured Ask with the draft associated with
that Run request. The transcript keeps the recorded decision after delivery.
For versioned assigned primary task questions (ADR-256), the pending-input
surface and actionable transcript card share the Inbox disposition picker (`resume`, `new_attempt`,
`record_only`) and keeps answered recoverable `NeedsInputIdle` checkpoints
visible with their saved answer, localized blocker explanation, and explicit
**Retry resume** / **Resume session**, **Start new attempt**, and **End attempt**
controls without recreating missing worktrees or discarding uncommitted changes.
[Decision controls in Inbox](../inbox.md#structured-ask)

The **Human decisions** link opens the project Run's paginated, read-only
history. Entries show the question, answer, responder, note and token badge
where applicable. It uses the same disclosure boundary as the Run transcript.
Project teammates with repository read access can inspect decisions from a
shared Scratch Run. Hiding the Run withdraws that access.
[HITL decision history](../../system-analytics/hitl.md#structured-ask-and-personal-acceptance-implemented)

## ADR-140 target state (Designed)

The inspector consumes one workspace-presence model. `removed_at` renders
retained historical metadata and a localized unavailable state instead of
attempting diff/file reads; server routes independently deny all worktree-backed
mutations and recovery.

## Cut-over terminalized legacy state (ADR-131 — Implemented)

The page-level persistent Failed cut-over banner is visible with the run detail
and list; the inspector exposes the same reason and terminal timestamp as facts.
Evidence and worktree inspection remain available. Recover, Resume, Respond,
Promote and retry are absent.

- **Type:** block.
- **Routes:** shared by `/runs/{runId}` and `/scratch-runs/{runId}`.
- **Status:** Implemented for `/runs/{runId}` as the run shell sidebar.
- **Source:** current shared component and related sources:
  `web/components/runs/run-shell.tsx`,
  `web/components/runs/run-inspector.tsx`,
  `web/components/runs/detail/run-detail-inspector.tsx`,
  `web/components/runs/detail/run-detail-labels.ts`,
  `web/components/runs/run-isolation-inspector.tsx`,
  `web/components/workbench/lifecycle-actions.tsx`,
  `web/components/board/flow-graph-view-section.tsx`,
  `web/components/board/run-timeline.tsx`,
  `web/components/runs/review-panel.tsx`,
  `web/components/scratch/scratch-dialog.tsx`,
  `web/lib/use-run-stream.ts`.

## JTBD

When I inspect any run, I want a right sidebar that answers four questions:
what changed, what is happening in the run, what operational context matters,
and what action can I take next.

When I read a conversation, Flow result, file, or diff, I want those answers
nearby without shrinking the main pane into a small review widget.

## Roles & capabilities

| Role | Sees / does |
| --- | --- |
| Project viewer | Sees overview, run-scoped change size, Flow mini-map, and disabled action reasons. |
| Project member | Uses enabled lifecycle shortcuts, answers HITL, browses file details through `readRepoFiles`, and opens review surfaces. |
| Project admin / owner | Uses promotion, push, PR, archive, and drop actions when policy and run state permit them. |
| Global admin | Bypasses project role checks as owner-equivalent. |

Every action button must derive from server-side policy. The inspector may show
disabled actions, but the server route remains the authority.

## Navigation

- **Open / close:** header **Inspector** toggle; the collapsed state persists
  per user and viewport.
- **Within:** inspector tabs switch between Overview, Changes, Flow, and
  Actions.
- **Discuss this Run** (Designed) opens a
  [private question](../projects/project-agent-conversations.md) from
  the Run header with the exact completed attempt selected.
  Leave Gate Chat, outstanding human questions,
  retry and delivery controls untouched. Returning restores the inspector
  tab and focus. Private conversation turns have no shared inspector.
- **Cross-navigation:** clicking a changed file opens the workbench Diff or
  Files tab. Diff links use `?wb=diff&diffFile=<path>`; source links use
  `?wb=files&file=<path>&fileView=source` so diff access never implies source
  browsing access. Clicking a Flow node opens the Flow result or fullscreen
  graph; clicking a lifecycle action opens its confirmation dialog or calls the
  route.

```mermaid
flowchart TD
    Header["Run header toggle"] --> Inspector["Run inspector"]
    Inspector --> Overview["Overview"]
    Inspector --> Changes["Changes"]
    Inspector --> Flow["Flow"]
    Inspector --> Actions["Actions"]
    Changes --> Diff["Workbench Diff"]
    Changes --> Files["Workbench Files"]
    Flow --> Fullscreen["Fullscreen Flow graph"]
    Actions --> Routes["Lifecycle / promote / push routes"]
```

## Layout & regions

The inspector uses tabbed sections inside a wider fixed sidebar on desktop
(380px in the current run shell) and a sheet on mobile when the mobile shell is
implemented. The run header owns branch and target-branch context; the
inspector must not repeat branch/worktree facts already visible there.

1. **Overview** - localized Run status and Run kind, executor, branch/base/target
   facts (omitting integration target when delivery uses `publish_branch`),
   worktree status (including removed/archived state), PR link when recorded,
   token usage facts (token total, input tokens, output tokens, cache-read input
   tokens, cache-creation input tokens, and resume tax when present), separate
   time facts (flow and agent Runs: **Duration** and **Execution** with its
   breakdown button —
   [run timing](../../system-analytics/runs.md#run-timing), ADR-208; scratch Runs keep a
   single wall-clock fact), localized delivery policy (`strategy / push / trigger`
   or **Publish branch**), localized execution policy preset (with custom marker
   when overridden), settings
   count, capability count, and resolved capability-set count. While the run is
   live the token facts refresh on billed usage and the wall-clock fact ticks
   client-side, so spend and elapsed time advance without a reload. The scratch
   inspector keeps its branch/base/target facts and falls back to the scratch
   metadata when the workspace row's columns are null. PR lifecycle state
   (ADR-140, Implemented) is
   NOT surfaced here: `getRunDetail` carries `prState` and `prHasConflicts`, and
   they render on the run HEADER's PR-state chip (`components/pr-state-chip.tsx`),
   which also owns the Reopen affordance. `pr_merged_at` and
   `pr_merge_commit_sha` are persisted on `workspaces` but are not exposed by
   `getRunDetail` and appear on no screen (Phase 2 — the columns exist for the
   scan and for provenance, deliberately distinct from the delivery scanner's
   `runs.merge_commit_sha`).
2. **Changes** - total additions/deletions, file count, dirty-state badge, scope
   selector summary, directory-grouped changed files, file status icons, comment
   badges, and generated/large/truncated indicators where available.
3. **Flow** - for flow runs, a mini-map with current/completed/failed/stale
   nodes, node duration, token hints, and a fullscreen graph button. For scratch
   runs, this tab becomes Session and shows conversation status, context usage,
   attachments, selected capabilities, and latest tool activity.
4. **Actions** - action shortcuts grouped by risk: conversation/session
   controls, branch preservation, delivery, and destructive cleanup. Examples:
   stop, recover, snapshot, export branch, handoff branch, promote, open PR
   through the promotion flow, archive, discard, and drop. The inspector **stop**
   action is the destructive terminate (ends the run and closes its session) and
   is rendered in a danger/red tone with a hover tooltip; it is distinct from the
   composer's turn-interrupt Stop. The scratch promote shortcut exposes a
   merge-mode selector (`local_merge` / `rebase_merge` / `pull_request`). The
   inspector does not expose an arbitrary push-to-remote action in this slice.
   Branch sync and reopen (ADR-141, Implemented) are NOT inspector actions:
   `lifecycle-actions.tsx` and `workbench-lifecycle/policy.ts` carry no sync or
   reopen reference, and sync deliberately takes no lifecycle-matrix column (see
   [`workbench-lifecycle.md`](../../system-analytics/workbench-lifecycle.md)) even
   though it shares the lifecycle claim. **Sync branch** lives inline on the
   review panel for an eligible `Review` run (see [`flow-run.md`](flow-run.md)),
   and **Reopen** lives on the PR-state chip for a `Done` run whose workspace has
   an open or conflicted PR (`Done → Review`, reusing the SAME provider PR).
   (ADR-181 — Implemented) Every Actions item is a link. The git actions
   (`snapshotCommit`, `discardChanges`, `exportBranch`, `update`, `openPr`,
   `finalizePr`, `reattach`) link to `/runs/{runId}?git=<section>`
   ([`git-panel.md`](git-panel.md)), which is where Update — the former Sync
   branch dialog — now lives. An item with no target is not listed at all,
   rather than rendered as inert text. A disabled item keeps its link, because
   the section it opens says why; its reason describes the link
   (`aria-describedby`), which is never marked `aria-disabled`.

The inspector should keep text compact and use icons for repeated controls. It
must not duplicate the main Flow result, conversation, or full diff.

## States

```mermaid
stateDiagram-v2
    [*] --> Collapsed
    Collapsed --> OpenOverview: toggle
    OpenOverview --> OpenChanges: tab
    OpenOverview --> OpenFlow: tab
    OpenOverview --> OpenActions: tab
    OpenChanges --> OpenOverview: tab
    OpenFlow --> OpenOverview: tab
    OpenActions --> OpenOverview: tab
    OpenOverview --> Collapsed: toggle
    OpenChanges --> Collapsed: toggle
    OpenFlow --> Collapsed: toggle
    OpenActions --> Collapsed: toggle
```

Disabled actions display one-line reasons:

| Reason class | Example |
| --- | --- |
| Role-gated | User can view diff but cannot promote. |
| State-gated | Run must be in `Review` before promotion. |
| Policy-gated | Delivery policy uses `pull_request`, so local merge is hidden. |
| Environment-gated | Push remote or provider token is missing. |
| Safety-gated | Target branch advanced since review. |

## Execution isolation evidence (Implemented)

On `/runs/{runId}` (Flow and agent Runs configured via platform, runner, or
project isolation settings), the **Overview** tab can show **Execution
isolation** when the viewer is authorized to read the Run and the complete
applicable source and knowledge scope. `/scratch-runs/{runId}` does not mount
`RunIsolationInspector`. Each recorded slot shows its class and evidence
status. A protected slot can be requested, applied and verified, unavailable or
unverified. When recorded, the inspector shows the host OS, workspace access,
limiting host and corrective action. It reports scope retirement separately,
including a hold pending proof. Legacy execution has its own class.

When a held scope reports `action: "retry_verification"`, an authorized operator
can trigger the interactive **Retry verification** control backed by
`POST /api/runs/{runId}/isolation/retry-verification` to request an immediate
bounded verification lookup against the original held host and store without
acquiring contended Run locks or deleting unverified scopes.

The initial view loads authorized evidence for the selected Run and keeps that
snapshot visible for terminal Runs while the stream is closed. The Run stream
(`?isolation=1`) signals `execution.isolation_changed` updates and triggers an
authorized refresh of `GET /api/runs/{runId}/isolation`. The inspector clears
stale evidence if an authorized refresh fails. Installed qualification is a
separate release gate. [Execution isolation contract](../../system-analytics/execution-isolation.md)

## Context usage

The live session inspector shows the latest physical session reading. The selected attempt’s transcript shows its own context and compaction marker. Details include the source, last observation and completed count. See [ACP context observations](../../system-analytics/acp-context.md).

## Data & APIs

- Overview uses `getRunDetail`, `getRunCostSummary`, `getRunTimeline`, and
  workspace metadata. A visible live inspector reads `GET /api/runs/{runId}/cost-summary?scope=run` after billed usage. On `/runs/{runId}`, the Execution isolation card reads `GET /api/runs/{runId}/isolation` and submits `POST /api/runs/{runId}/isolation/retry-verification` for held scopes.
- Changes refreshes after a tool reports a possible write, a prompt completes, or the workspace or node lifecycle changes. Reopening the inspector, returning to the tab, or reconnecting reconciles out-of-band edits. The initial server snapshot remains visible during catch-up.
- Changes uses lightweight change-summary data when available, plus the same
  scope model as `GET /api/runs/{runId}/diff` and
  [`workbench.md`](workbench.md).
- Flow uses `getRunNodeStatuses`, `GET /api/runs/{runId}/graph-status`, and
  Flow topology from the pinned manifest.
- Actions use `deriveWorkbenchLifecycleActions` plus promote/delivery policy
  state. (ADR-181 — Implemented) The run detail feeds it the viewer and the open
  rework claim's owner, and `hasWorkspace` is `workspaceId != null`; the
  inspector items carry the git panel deep link as `href`. Delivery shortcuts must preserve the same readiness, target-drift,
  `reviewedTargetCommit`, and truncated-diff acknowledgement contract as the
  review panel. Server routes include `POST /api/runs/{runId}/promote`,
  `POST /api/runs/{runId}/stop`, `POST /api/runs/{runId}/recover`,
  `POST /api/runs/{runId}/archive`, `POST /api/runs/{runId}/drop`,
  `POST /api/runs/{runId}/export-branch`,
  `POST /api/runs/{runId}/handoff-branch`,
  `POST /api/runs/{runId}/snapshot-commit`,
  `POST /api/scratch-runs/{runId}/stop`,
  `POST /api/scratch-runs/{runId}/interrupt` (composer turn-interrupt, not an
  inspector action), and `POST /api/scratch-runs/{runId}/discard`.
- Branch sync + PR lifecycle (Implemented, ADR-140/141): `POST /api/runs/{runId}/reopen`
  backs the Reopen action and `POST /api/runs/{runId}/sync` backs Sync branch;
  the Overview PR facts (`prState`, `prHasConflicts`, `prMergedAt`,
  `prMergeCommitSha`) come from `getRunDetail` / workspace metadata. Behavior:
  [`../../system-analytics/branch-sync.md`](../../system-analytics/branch-sync.md).

## i18n

The inspector reuses the `run` namespace (status, branch/base/target/worktree
facts, action labels, `inspectorStale`, `inspectorSession*`) plus `workbench`,
`scratch`, `readiness`, and lifecycle action keys; no dedicated `runInspector`
namespace was needed. ADR-140/141 add the PR facts (PR-state values, conflicts
flag, merged-at, merge-commit provenance) and the Reopen / Sync branch action
labels under the same `run` namespace; EN + RU parity required.

## Review-source summary (Implemented — ADR-138)

For a Flow run with an open review gate, the inspector's Changes affordance
opens `wb=review&scope=review` and labels the count as **current review**. The
summary uses the same reviewable-path filter and base-to-working-tree source as
the workspace; it therefore includes committed, staged, unstaged, and untracked
reviewable changes. Other scope controls remain forensic and explicitly named.

## Linked artifacts

- Screens: [`flow-run.md`](flow-run.md), [`scratch-run.md`](scratch-run.md),
  [`workbench.md`](workbench.md).
- Behavior: [`../../system-analytics/runs.md`](../../system-analytics/runs.md),
  [`../../system-analytics/scratch-runs.md`](../../system-analytics/scratch-runs.md),
  [`../../system-analytics/flow-graph.md`](../../system-analytics/flow-graph.md),
  [`../../system-analytics/branch-sync.md`](../../system-analytics/branch-sync.md),
  [`../../system-analytics/execution-isolation.md`](../../system-analytics/execution-isolation.md).
- ADRs: [ADR-052](../../decisions.md#adr-052-live-node-status-coloring-via-sse-triggered-graph-status-refetch),
  [ADR-058](../../decisions.md#adr-058-branch-targeting-at-launch-shared-promotion-service-promote-time-readiness-re-gate-m18m15-carve),
  [ADR-066](../../decisions.md#adr-066-editor-and-diff-rendering-stack-shiki-git-diff-view-codemirror),
  [ADR-082](../../decisions.md#adr-082-review-diff-completeness-with-dirty-state-protocol-and-scope-switcher),
  [ADR-140](../../decisions.md#adr-140-pr-lifecycle-tracking),
  [ADR-141](../../decisions.md#adr-141-branch-sync-with-ai-conflict-resolver-and-reopen).
- Source: `web/components/workbench/lifecycle-actions.tsx`,
  `web/lib/workbench-lifecycle/policy.ts`, `web/lib/runs/promote.ts`,
  `web/components/runs/run-isolation-inspector.tsx`,
  `web/app/api/runs/[runId]/isolation/route.ts`,
  `web/lib/execution-isolation/run-projection.ts`,
  `web/lib/use-run-stream.ts`.

## Operational agents

Operational Runs use the canonical operational outcome projection. Acknowledge exact failure revisions per reader or re-arm exhausted cleanup with the current revision; neither action repeats the external operation. Evidence links keep their repository-read authorization.

## Child Run peek (Implemented)

Descendant entries open the [read-only peek](child-run-peek.md); interactive actions require the full selected Run.

## Scheduled request evidence

For a request-bearing agent or agent-driven Flow run, the inspector shows a plain-text Scheduled request disclosure to readers with readRepoFiles. It loads the immutable run envelope separately after live project authorization; the shared getRunDetail cache and public result DTO remain body-free. It shows the claimed request even after schedule edits/deletion and across authorized successors. See the [input lifecycle](../../system-analytics/scheduled-agent-requests.md).

## Package 2 presentation (Implemented)

In constrained space the inspector opens on demand and returns focus to its trigger on close. Explicit inspector and child-peek links retain their selection.

## Aggregated run memory summary (Implemented — ADR-234)

- **Overview summary card (`<RunMemorySummary>`):** Renders **"Memory used in this run"** on the inspector `Overview` tab using `GET /api/runs/{runId}/memory-context` (joining all `brain_snapshots` for `run_id`, `agent_memory_injections`, and legacy `runs.agent_memory_hash`). The Inspector identifies ambient prompt evidence, explicit lookups and applied vault manifests. A lookup made after a reply stays separate from it. Older evidence without a recorded message or excerpt is identified as such. A paged transcript attaches evidence to the original dispatched prompt and can show multiple blocks on that message. Vault manifests appear only after an applied delivery receipt. Ordinary entries show the escaped path delivered to the agent and an empty excerpt. Index entries can show the delivered index text. Every item is re-checked live via `loadInjectedMemoryForViewer`; revoked or redacted facts render as masked placeholders with zero leaked title, excerpt, URL, or ID ([ADR-234](../../decisions.md#adr-234-invisible-by-default-ambient-memory-injection-adr-213-relevance-guard-and-live-rbac-inline-disclosure), Implemented).

## Media review

Show the source-authorized question and accepted attachment in the transcript and Human Decisions. Keep acceptance separate from delivery. Open a representation on demand and return focus to the original card. [Media screen behavior and acceptance](../../system-analytics/media-questions.md)

## Shared Knowledge workspace (Implemented)

Authorized reviewers open the authoring-guide receipt, ordered search/read results, proposal diff and linked evidence from the Run.

[Workspace contract](../../system-analytics/shared-knowledge-workspace.md).

## Execution isolation panel (Implemented — ADR-253)

Shows per-slot isolation verification and retirement status (`RunIsolationInspector`) backed by `GET /api/runs/{runId}/isolation` and `execution.isolation_changed` invalidations. Readers with recovery authority (`recoverRun` or `assignments:recover`) see one Run-wide **Retry verification** control (`POST /api/runs/{runId}/isolation/retry-verification`) while any slot is held. Each snapshot refreshes the permission. Readers who lose recovery access still see the pending status explanation as long as they retain read access. Behavior and proof invariants are owned by [execution isolation](../../system-analytics/execution-isolation.md).
