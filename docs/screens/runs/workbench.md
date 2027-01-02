# Run workbench

The evidence payload opens in a shared dialog. Escape closes the dialog and restores focus to the evidence node.

## ADR-140 target state (Designed)

The workbench is not mounted for a removed workspace. Its parent shows a
localized historical/removal panel with preservation evidence instead; no
fallback path, Git call, or client-controlled worktree identifier is used.

- **Type:** block.
- **Routes:** shared by `/runs/{runId}` and `/scratch-runs/{runId}`.
- **Status:** Implemented for flow/agent and scratch run detail: Markdown
  (+Mermaid) preview, directory-grouped changed files, a file copy control, and
  a collapsed-by-default Files/Diff disclosure below the primary run work.
- **Source:** current components
  `web/components/workbench/workbench-panel.tsx`,
  `web/components/workbench/workbench-tabs.tsx`,
  `web/components/workbench/file-tree.tsx`,
  `web/components/workbench/code-view.tsx`,
  `web/components/workbench/run-diff.tsx`, and
  `web/components/workbench/diff-view.tsx`.

## JTBD

When I need to inspect code produced by a run, I want one workbench that can
switch between source files, rendered previews, diffs, evidence, and timeline
without losing the selected file or run context.

When I review changes, I want syntax highlighting, Markdown preview, Mermaid
rendering, file status icons, line comments, and scoped diffs, so I can review a
real branch rather than a raw patch dump.

When a consensus node finishes or escalates, I want the synthesized plan, debate
log, verifier rows, and draft references to appear as evidence — so I can audit
why the final answer exists before I act on it.

## Roles & capabilities

| Role | Sees / does |
| --- | --- |
| Project viewer | Opens run-scoped Diff, Evidence, and Timeline. |
| Project member | Opens Files and source views through `readRepoFiles`; comments on review diffs when the HITL gate allows it. |
| Project admin / owner | Uses member capabilities plus delivery actions through the inspector/review panel. |
| Global admin | Bypasses project role checks as owner-equivalent. |

The workbench must preserve ADR-053: source-file browsing reads git-tracked
content only. Untracked and ignored files stay hidden unless a future opt-in
design explicitly changes that trust boundary.

## Navigation

- **Entry:** secondary tabs from [`flow-run.md`](flow-run.md) and
  [`scratch-run.md`](scratch-run.md), changed-file clicks from
  [`run-inspector.md`](run-inspector.md), review-node calls to action, and
  deep links carrying query state.
- **Within:** Timeline and Evidence remain regular secondary tabs. Files and
  Diff live inside one **Files / Diff** disclosure, collapsed by default; opening
  `?wb=files` or `?wb=diff` expands the block and selects the requested inner
  tab. Collapsing the block clears that tab selection. Flow runs may also expose
  Graph as a fullscreen or main-page view; Graph should not compete with the
  main Flow landing.
- **Exit:** back to the primary run center, inspector actions, or linked
  artifacts.

## URL state contract

Both `/runs/{runId}` and `/scratch-runs/{runId}` use the same query-state
contract:

| Param | Owner | Meaning |
| --- | --- | --- |
| `wb=files\|diff\|evidence\|timeline` | Workbench | Selected workbench surface. `files` and `diff` open the Files/Diff disclosure and select its inner tab; `timeline` and `evidence` select the regular secondary tab. Invalid values fall back to the route default. |
| `file=<repo-relative-path>` | Files | Selected tracked file for Files source/preview only. This path triggers `readRepoFiles`. |
| `fileView=preview\|source` | Files | Preview/source mode for the selected file. |
| `diffFile=<repo-relative-path>` | Diff | Selected changed file in the Diff tab. This must not trigger source-file reads. |
| `diffview=split\|unified` | Diff | Diff renderer mode. |
| `git=open\|tree\|publish\|update\|pr\|reattach` | Git panel | (ADR-181 — Implemented) Opens the panel or the named section ([`git-panel.md`](git-panel.md)). Card, rail and inspector menu items use the section links. |
| `diffbody=rich\|raw` | Diff | Selected-file rendering mode inside the per-file diff: rich rendered/highlighted view or raw source view. It must not replace the file renderer with a raw unified patch dump. |
| `diffFiles=shown\|hidden` | Diff | Changed-file tree visibility. The tree is rooted at project-relative paths and includes an in-place file-name filter. The default is `shown`; hiding the tree keeps the selected file body visible. |
| `scope=run\|review\|since-last-review\|last-node\|uncommitted` | Diff / inspector | Diff and change-summary scope. `review` is the current Flow-review source and is selected by `wb=review`. |
| `node=<node-id>` | Flow result | Selected Flow node for non-scratch Flow runs. Ignored by standalone agent runs. |
| `inspector=open\|closed` | Run shell | Opens or closes the inspector. |
| `inspectorCheck=summary\|gate:<evaluation-id>` | Inspector-only Flow checks | With the inspector open, reveals the summary or the matching recorded reason. |
| `flow=fullscreen` | Flow result | Opens the live graph across the browser viewport. |

**Fullscreen interaction (Implemented).** The graph canvas expands with its
container. Direct links, reload and browser history restore the mode. Close
or Escape returns to this Run with the selected node, query state and inline
scroll position retained. Focus returns to the entry control. An empty
`peek=` leaves the graph in control of focus and Escape. A child sheet
receives the first Escape while it covers the graph. See
[child Run navigation](../../system-analytics/run-peek-navigation.md).

`file` and `diffFile` are intentionally separate. A user with run-diff access
may not have source browsing access; the Diff tab must not route through
`?file=` or accidentally invoke the Files pane's `readRepoFiles` gate.

```mermaid
flowchart TD
    Run["Run detail"] --> Workbench["Run workbench"]
    Inspector["Inspector Changes"] --> Workbench
    Workbench --> Disclosure["Files / Diff disclosure"]
    Disclosure --> Files["Files"]
    Disclosure --> Diff["Diff"]
    Workbench --> Evidence["Evidence"]
    Workbench --> Timeline["Timeline"]
    Files --> Preview["Preview"]
    Files --> Source["Source"]
    Diff --> Comments["Inline review comments"]
```

## Layout & regions

The workbench keeps run work secondary to the conversation/result center. Its
regular tab bar covers surfaces that are useful as lightweight context, while
large code-review surfaces sit in one expandable block.

1. **Timeline** - chronological run ledger: node attempts, assignments, HITL,
   crashes, recoveries, promotions, token/cost chunks, and returned human work.
   It shares the latest branch sync attempt with the Git panel. The attempt
   shows its current phase and retains the target, before/after commits,
   resolver session reference, and push outcome when available.
2. **Evidence** - artifact graph, logs, reports, AI judgments, human notes,
   commit sets, checkpoints, previews, plans, payload states, and filters.
   Evidence explains why a run is ready or blocked. The consensus node adds a
   `plan` artifact kind for `consensus_plan`, keeps `debate_log` as
   `human_note`, and links verifier rows/draft child runs without exposing
   unbounded draft bodies inline.
3. **Files / Diff disclosure** - one collapsed-by-default block below the regular
   tabs. It mounts both the Files and Diff panes so file-tree expansion, selected
   file, and diff selection survive collapse and inner-tab switches. Deep links
   with `?wb=files` or `?wb=diff` open the disclosure automatically.
4. **Diff** - a code-review-style pane with a fixed-height scroll frame:
   changed-file rail on the left, selected file body on the right, sticky
   icon controls, additions / deletions, rich/raw body toggle, split/unified
   toggle for rich mode, show/hide file-rail control, refresh control on live
   run diffs, scope toggle, truncation banner, dirty-state banner, inline review
   comments on the canonical run scope, outdated thread section, and
   selected-file persistence. Comment composition is available as soon as the
   server-provided review context allows it; loading existing threads may show a
   warning but must not remove the root-comment affordance. The current
   implementation shows one selected file at a time; grouped/collapsible
   multi-file sections are a later refinement. For a scratch run the default
   `run` scope diffs the launch base commit against the WORKING TREE (committed,
   uncommitted, and untracked files render as additions), because a scratch
   agent edits files without committing — the commit-range `base..branch` diff
   would otherwise look empty.
5. **Files** - git-tracked file tree, search/filter, file-type icons, selected
   file header, copy/open controls, and `Preview / Source` toggle where a
   preview exists. Markdown preview supports GFM, Mermaid, syntax-highlighted
   code blocks, anchors, and copy buttons. Source mode uses server-rendered
   Shiki highlighting and line numbers.

The workbench should coordinate with the inspector: selecting a changed file in
the inspector selects the same file in Files or Diff; selecting a file in Files
shows its change status and review comments.

## States

```mermaid
stateDiagram-v2
    [*] --> Timeline
    Timeline --> Evidence: tab
    Evidence --> Timeline: tab
    Timeline --> Collapsed: disclosure closed
    Evidence --> Collapsed: disclosure closed
    Collapsed --> Files: open files
    Collapsed --> Diff: open diff
    Files --> Diff: inner tab
    Diff --> Files: inner tab
    Files --> Collapsed: collapse
    Diff --> Collapsed: collapse
    Files --> Timeline: close or deep link
    Diff --> Timeline: close or deep link
```

Content-level states:

| Surface | States |
| --- | --- |
| Files | empty selection, loading, rendered source, preview, binary, too large, not found, unauthorized |
| Diff | loading, empty, ready, truncated, dirty, scope unavailable, review-comment error |
| Evidence | empty, loading payload, payload gone, payload error |
| Timeline | empty, live, terminal snapshot |

### Consensus evidence (Implemented)

Consensus evidence uses the existing Evidence tab and artifact routes:

- `consensus_plan` renders as a `plan` artifact with the same Markdown/Mermaid
  preview path as other textual artifacts.
- `debate_log` renders as a `human_note` artifact and links back to the
  consensus node attempt.
- Verifier rows from `consensus_round_verdicts` appear as compact agreement /
  disagreement evidence attached to the node attempt, with round, verifier,
  target, parse status, and material-axis chips.
- Draft child runs link to their own run pages; draft body excerpts are capped
  in parent evidence and HITL context.

**Acceptance criteria.**

- Filtering by artifact kind includes `plan` without changing the layout of the
  existing evidence filters.
- `consensus_plan` and `debate_log` are visible from the selected consensus node
  and from the Evidence tab with matching labels.
- Verifier evidence shows parse failures as disagree evidence, not as missing
  rows or generic runtime errors.
- Deep links and file/diff query params continue to work when the Evidence tab
  contains consensus artifacts.

## Lifecycle operations (Implemented; git panel — ADR-181)

The workbench's `web/components/workbench/lifecycle-actions.tsx` renders the
run's lifecycle operations (surfaced in the inspector Actions tab —
[`run-inspector.md`](run-inspector.md)). Branch sync (ADR-141) adds a **6th**
operation, `sync`, to the lifecycle-operation matrix. It claims the same single
`workspaces.lifecycle_operation_name` slot, so it is **mutually exclusive** with
`archive` / `drop` / `exportBranch` / `snapshotCommit` / `handoffBranch`, and it
double-fences against promotion (a `sync` claim refuses while promotion is
claiming/done, and `promoteRun` refuses while a `sync` claim is active). The
matrix and claim semantics are canonical in
[`../../system-analytics/workbench-lifecycle.md`](../../system-analytics/workbench-lifecycle.md)
and [`../../system-analytics/branch-sync.md`](../../system-analytics/branch-sync.md).

(ADR-181 — Implemented) On the run detail the lifecycle actions open the
**run git panel** ([`git-panel.md`](git-panel.md)) where they opened the Export
dialog. The panel's operations take the same slot — `discardChanges`,
`reattach` and `prOpen` join the op names; publish reuses `exportBranch` and
update reuses `sync`, and a PR finalize takes the promotion claim. The slot
then fences against a live promotion claim in both directions. Behavior:
[`../../system-analytics/workbench-git.md`](../../system-analytics/workbench-git.md).
*(ADR-257 — Implemented)* For a successor Run continuing a verified prior
published branch or open PR, the local git panel surfaces the frozen preparation
source, destination branch, expected prior head, original PR link, and remote
drift conflicts, requiring fresh manual confirmation before updating the
existing branch ([`../../system-analytics/cross-run-branch-continuation.md`](../../system-analytics/cross-run-branch-continuation.md)).
For supervisor-owned checkouts, **Review** shows the destination, expected
prior head, integration target and original PR number when present. The
reviewer must confirm this specific update. Changing the reviewed source,
target or continuation invalidates consent. The request carries the reviewed
source fingerprint, `reviewedTargetCommit` and `confirmExistingBranchUpdate`
together. For an existing PR, the confirmation names that PR. Neither a branch
update nor a PR update can bypass a changed integration target.

If another writer takes an unpublished supervisor-owned correction's public
branch, **Review** offers a new branch name. Confirm the new destination and
commit before publishing the branch or opening a PR. Editing the name clears
confirmation. An unresolved command keeps its original destination.

For the latest primary project-agent Run in Review or Done, including a Run
with an open PR on an in-flight task, authorized readers can open the
[Return for corrections preview](../projects/task-detail.md) beside the delivery
controls. The preview rechecks the actor, responsible agent, feedback and
preserved source. Auxiliary Runs cannot change task resolution or start this
handoff. Flow rework remains a separate action.

## Context usage

The node inspector’s transcript shows context for the selected attempt. Live compaction is highlighted with a glyph and text. The marker remains in transcript order and can show the summary to an authorized reader. If the marker is previewed due to its size, the full-record action opens the authorized download for that attempt. See [ACP context observations](../../system-analytics/acp-context.md).

## Data & APIs

- Files: `GET /api/runs/{runId}/files` for tree data and RSC `?file=` reads
  through `readBlob`.
- Diff: `GET /api/runs/{runId}/diff?scope=run|since-last-review|last-node|uncommitted`.
- Review comments: `GET /api/runs/{runId}/review-comments`,
  `POST /api/runs/{runId}/review-comments`,
  `PATCH /api/runs/{runId}/review-comments/{commentId}`,
  `DELETE /api/runs/{runId}/review-comments/{commentId}`.
- Evidence: `buildEvidenceGraph(runId)` and artifact payload routes.
- Timeline: `getRunTimeline(runId)`.
- Live updates: `GET /api/runs/{runId}/stream` triggers targeted refetches
  instead of timer polling.

## i18n

`workbench`, `evidence`, `run`, and review-comment keys under `workbench.diff`.
The consensus node adds `plan` artifact-kind labels, consensus verifier/target labels, round
labels, and parse-status labels. EN + RU parity required.

## Flow Review Workspace (Implemented — ADR-138)

`wb=review` is a Flow-review-only primary workbench state and always resolves
`scope=review`. It has three coordinated regions: a review-source/freshness
header and changed-file rail, a complete diff with inline/outdated threads, and
one decision rail. The preview dialog displays target node + `commentsVar`,
exact deterministic payload, open/resolved-thread counts, completed chat count,
and the explicit fact that resolved threads are excluded.

On mobile, the decision rail follows the selected diff; it does not become a
duplicate inline form. Focus order is header, file list, diff/thread controls,
then decision. Loading, stale-source, missing-workspace, and failed-claim states
are announced with `aria-live`, keep the diff inspectable, and provide localized
recovery. A non-review or scratch URL state has an explicit unavailable state.

## Linked artifacts

- Screens / blocks: [`flow-run.md`](flow-run.md), [`scratch-run.md`](scratch-run.md),
  [`run-inspector.md`](run-inspector.md).
- Behavior: [`../../system-analytics/runs.md`](../../system-analytics/runs.md),
  [`../../system-analytics/flow-graph.md`](../../system-analytics/flow-graph.md),
  [`../../system-analytics/hitl.md`](../../system-analytics/hitl.md),
  [`../../system-analytics/consensus.md`](../../system-analytics/consensus.md),
  [`../../system-analytics/branch-sync.md`](../../system-analytics/branch-sync.md).
- ADRs: [ADR-053](../../decisions.md#adr-053-workbench-file-tree-git-tracked-only-member-gated-reads),
  [ADR-066](../../decisions.md#adr-066-editor-and-diff-rendering-stack-shiki-git-diff-view-codemirror),
  [ADR-072](../../decisions.md#adr-072-pr-grade-review-comments-review_comments-table-snapshot-anchoring-runner-side-rework-compose-open-gate-guard),
  [ADR-082](../../decisions.md#adr-082-review-diff-completeness-with-dirty-state-protocol-and-scope-switcher),
  [ADR-109](../../decisions.md#adr-109-consensus-flow-graph-node--engine-owned-unanimous-draft-verification-and-human-resolution),
  [ADR-141](../../decisions.md#adr-141-branch-sync-with-ai-conflict-resolver-and-reopen).
- Source: `web/components/workbench/workbench-panel.tsx`,
  `web/components/workbench/code-view.tsx`,
  `web/components/workbench/run-diff.tsx`,
  `web/components/workbench/diff-view.tsx`,
  `web/lib/diff/prepare.ts`, `web/lib/worktree.ts`.

## Operational agents

Operational agents show the structured operation result, actionable diagnostics, counts, references, source integrity and cleanup evidence. The workbench exposes Timeline and Evidence; Files/Diff and Git delivery actions are absent. Authorized users retain Stop for active operational runs; stopping records cancellation and uses the normal operational cleanup owner. Server-side frozen-kind guards independently refuse promotion, sync, merge, publication and reattachment.

## Child Run peek (Implemented)

Descendant entries open the [read-only peek](child-run-peek.md); interactive actions require the full selected Run.

## Transcript loading (Implemented)

Run and Flow-node activity share the bounded transcript reader used by child Run
peek. The first view opens at the latest messages, with each portion bounded by
100 records and serialized response bytes. Scrolling near the top or choosing
**Load earlier messages** uses the same cursor-based loading path. At most five
portions are retained; unloaded records remain reachable in either direction.
Loading, failed reads with explicit retry,
projection catch-up and empty history have distinct states. Live notifications
coalesce behind an in-flight read so a completed response is displayed even
while new events arrive. Loading earlier messages preserves the visible document
or peek-panel scroll position. Live changes follow the tail only while the user
is at the bottom. Reading history preserves the visible message and offers
**Jump to latest**, with an indicator when new messages arrive. Individually
oversized records retain their normal message/tool presentation with a bounded
preview and an authorized **Download complete content** action.

Evidence filtering follows the [Evidence viewport contract](../../system-analytics/workbench.md#evidence-viewport-implemented). Transcript controls follow the [transcript viewport contract](../../system-analytics/workbench.md#transcript-viewport-implemented).

### Native evidence source access

An execution enrolled in native evidence capture requires current access to all
retained sources in addition to its project and repository-content permissions.
When a source disappears or access is revoked, its run detail and file pane show
the localized source-access notice in English or Russian. Findings, files and
transcript bytes are withheld. Artifact and transcript requests return a safe
409; ongoing protected downloads stop before another unauthorized chunk.
Historical runs with no native capture retain their existing access behavior.

## Package 2 presentation (Implemented)

Results and checks is the primary evidence view. The provenance graph remains available through the same workbench address and preserves existing filters.
Results show every effective blocker, including a gate recorded before a newer
check in the same slot. The legacy text payload preview shows up to 64 KiB.
When clipped it shows plain text, an explicit truncation label and the
original download link.

## Media review

Changes opens the witnessed before and after sides with fit and actual-size
controls. The Run scope compares the pinned base with the committed Run branch
for retained legacy Flow checkouts. Legacy Scratch and selected-supervisor
workspaces compare the pinned base with the working tree. Artifacts opens the
verified published revision on demand using
the matching viewer. An opaque file has an original download. Availability
follows current source access. [Media screen behavior and acceptance](../../system-analytics/media-review.md)

Open **Files and media** in the evidence view to select a published file or
compare two sealed images. The data viewer supports JSON trees and CSV/TSV
tables with Raw available. A qualified Linux deployment can render one PDF
page at a time. A reviewer can attach a point or rectangle comment to the
oriented image and reopen it with the same published revision. When composing
on an existing mark, the new comment uses the displayed region.

## Media and application review

Open the media gallery in Workbench or Product to inspect evidence retained
by the Run. Recordings have native playback and the original download.
Web previews open a sanitized static document or an isolated published
report. Collapsing the report pane keeps its current session. Use **Open in
new tab** to start a separate review session.

For an addressed Run with an approved profile, open **Live application**.
Project admins and owners can start or stop the service. With repository read access,
a reviewer can open a ready preview, change its viewport, use the path field
or inspect the logs. If the preview changes before a click or scroll is
applied, review the updated frame and try the action again. In a
Scratch conversation, capture the displayed frame, inspect it, and choose
**Add to conversation draft**. Submit the draft normally to send it to the
agent. The sent message links to the retained screenshot. Access follows the
current Run and source permissions. A new tab opens a separate reviewer
session for inspecting and discarding captured frames. Use the panel in
the matching editable Scratch conversation to add a frame to its draft.
