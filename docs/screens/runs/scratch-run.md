# Scratch run detail

The launch form uses shared runner, branch, and reasoning selectors. Its file picker sends attachments with the selected configuration.

Structured Ask appears inline at the agent turn that opened the question.
After the answer is accepted, the card shows the recorded decision while the
original turn resumes. A later question starts a new round.
[Scratch question lifecycle](../../system-analytics/scratch-runs.md#scratch-structured-ask-implemented)

## ADR-140 target state (Designed)

After Discard removes the workspace, the scratch detail remains a retained
history view. Composer recovery and workspace-backed panels are unavailable;
the UI does not issue Git/file requests for the removed path. The action result
uses the same lifecycle outcome vocabulary as flow workbenches.

- **Type:** screen.
- **Route:** `/scratch-runs/{runId}` (session-required).
- **Status:** Implemented. Scratch run detail is on the shared run shell: the
  conversation center plus the shared inspector and Files/Diff workbench.
- **Source:** persistent layout `web/app/(app)/scratch-runs/[runId]/layout.tsx`
  (backed by `web/lib/queries/scratch-run-layout.ts`)
  with the `?file=` pane `web/app/(app)/scratch-runs/[runId]/page.tsx`;
  conversation components `web/components/scratch/scratch-conversation.tsx`
  (`web/components/scratch/conversation/*`),
  `web/components/scratch/scratch-composer.tsx`,
  `web/components/scratch/scratch-permission-panel.tsx`, and
  `web/components/scratch/scratch-transcript.tsx`; shared chrome per
  [`run-inspector.md`](run-inspector.md) and [`workbench.md`](workbench.md).

## JTBD

When I open a scratch run, I want the conversation with the coding agent to own
the screen, so I can continue the session, inspect tool calls, answer permission
requests, and steer the branch without switching contexts.

When the scratch run produces changes, I want branch actions and change size
visible beside the conversation, so I can stop, snapshot, export or hand off
the branch, promote through review, or discard the workspace at the right
moment.

## Roles & capabilities

[Personal API launches](../../system-analytics/external-personal-workspaces.md#private-scratch) open the same private project dialog. A receipt identifies the Run even when session creation fails.

| Role | Sees / does |
| --- | --- |
| Project viewer | Sees `project`-visible scratch run metadata and run-scoped diff where project membership permits run visibility; sees read-only `Project team` badge. For another user's `private` scratch, receives `404` / `notFound()`. |
| Project member | Sees own `private` and any `project` scratches; sends follow-up messages, attaches context, answers pending permission/HITL prompts, browses repo files through `readRepoFiles`, links tasks (`ScratchLinkTaskDialog`), and uses allowed lifecycle actions. Only the author (`created_by_user_id`) can toggle visibility (`403 scratch_visibility_author_only` on `project` scratches; `404 run_unavailable` on `private` scratches). |
| Project admin / owner | Has member capabilities on `project` scratches (and own `private` scratches) plus project-level delivery actions where configured; cannot read or operate another user's `private` scratch (`404`). |
| Global admin | Bypasses project role checks as owner-equivalent for `project`-visible scratches, **except** *(Implemented — ADR-233)* `private` scratches (`visibility = 'private'`): non-author global admins have zero access to content, titles, transcripts, diffs, files, or artifacts and fail closed with `404` (`PRECONDITION { reason: "run_unavailable" }` / RSC `notFound()`). |

While a turn runs the composer stays editable and **Send** stays the
primary action (Implemented — ADR-182): the message is either steered into the
running turn or queued for the next one, and the response says which — an
inline notice under the composer, shown only while that turn runs, and a badge
on the row ("Steered" / "Queued"). **Stop** is a secondary button beside Send;
it interrupts the current turn (ACP `session/cancel`) while keeping the session
live; the interrupted turn's end then dispatches any queued message, as any
turn end does — a queued message cannot be withdrawn. There is no client-side
queue: queued messages live on the server, so a reload loses nothing, and they
are dispatched oldest first when the turn ends. While the dialog is `Starting`,
users can draft text. Send and turn Stop stay hidden until the session is ready.
A queued row on a dialog that
ended (Review, Done, Abandoned) reads "Not sent". A
crashed run may expose a recover composer that sends the resume prompt instead
of a normal message.

## Navigation

- **Entry:** global launch dialog success, active workspace row, project
  scratch `+`, or direct link.
- **Primary landing:** conversation transcript.
- **Within:** inspector tabs show run info, changes, and actions; secondary
  workbench tabs open Timeline/Evidence, while Files and Diff sit in one
  collapsed-by-default disclosure. The header's **Changes** link opens and
  scrolls to Diff.
- **Deep links:** workbench, file, diff, inspector, and source/preview state
  follow the shared URL contract in [`workbench.md`](workbench.md).
- **Exit:** **Back to board** in the top toolbar, promoted branch/PR link, or
  archive/drop flow.

```mermaid
flowchart TD
    Launch["Launch dialog"] --> Scratch["Scratch run detail"]
    Workspace["Active workspace row"] --> Scratch
    Scratch --> Conversation["Conversation"]
    Scratch --> Inspector["Run inspector"]
    Scratch --> Workbench["Workbench"]
    Conversation --> Message["Send message / recover prompt"]
    Conversation --> Permission["Permission or HITL response"]
    Conversation --> Interrupt["Stop (interrupt turn)"]
    Inspector --> Actions["Terminate / snapshot / export / promote (merge·rebase·PR) / discard"]
    Workbench --> Diff["Diff"]
    Workbench --> Files["Files"]
```

## Layout & regions

The scratch screen uses the conversation as the primary center:

1. **Run header** - scratch name or branch, status, branch, base branch, work
   mode, reasoning effort, token/context meter, *(Implemented — ADR-233)*
   `ScratchVisibilityControl` (author-clickable `Private` / `Project team`
   segmented/pill control backed by `ConfirmDialog` share/hide warnings, locked
   to `Project team` when task-linked, or a read-only `Project team` indicator
   for non-author teammates), and `ScratchLinkTaskDialog` trigger to link an
   unlinked conversation to a project task (with an explicit confirmation notice
   when linking atomically promotes `private -> project`). If sharing becomes
   necessary while the dialog is open, the warning appears and the selected
   task stays selected for confirmation.
2. **Conversation transcript** - user and assistant turns, Markdown rendering,
   tool-call groups, thought blocks, permission prompts,
   message-level attachments, raw legacy events behind disclosure controls, and
   a collapsed **cleared history** block when the latest exact `/clear` command
   moves earlier transcript entries out of the current view without deleting
   them from the audit trail. Each text prompt and reply has a visible copy
   icon in its header. Copy preserves line breaks and the reply's Markdown.
   The **Compact / Detailed** selector changes the whole transcript. Both views
   keep the message actions available. See [conversation display](../../system-analytics/workbench.md#conversation-display).
   **Continue from here** beside a checkpointed user request opens its text and
   attachments for editing. **Cancel** returns to the conversation. **Send**
   opens the new Scratch Run once the server accepts the branch.
   The conversation opens on the newest 100 messages.
   Readers can page in either direction or return directly to the latest
   messages. Live updates refresh the selected page, including edits to
   existing tool output and delivery badges. The current question stays
   available while the reader is looking through history. Sending a message
   or recovery prompt returns the reader to the latest page.
3. **Composer** - fixed at the bottom of the conversation. It sends a normal
   message while the run waits for the user, and a recover prompt when the run
   is crashed and resumable. The editor is multi-line: `Cmd+Enter` on macOS and
   `Ctrl+Enter` on Windows/Linux submit (also while the agent is busy); a plain
   `Enter` inserts a newline. It stays editable while the agent is busy: **Send**
   stays primary (the message is steered into the running turn or queued —
   ADR-182) and a secondary **Stop** button interrupts the current turn. A queued
   row carries a "Queued" badge until it is dispatched ("Not sent" once the
   dialog ended without sending it); a steered row carries "Steered". It
   supports structured attachments and uploaded
   files. Slash suggestions include package skills plus the live ACP session's
   available commands; native runner commands are inserted as their exact raw
   command text rather than converted into capability chips.
4. **Inline HITL** - permission/form/human responses appear in the conversation
   path instead of a separate workflow page.
5. **Run inspector** - a collapsible right sidebar documented in
   [`run-inspector.md`](run-inspector.md). It shows branch/base/target,
   worktree, change size, a live token usage breakdown and wall-clock session
   time (both refresh during a live run), action shortcuts including the merge-
   mode promote selector and a red terminate (Stop) action, attachments,
   capability profile, and promotion state. Base/target branch fall back to the
   scratch metadata when the workspace row's columns are null. (ADR-181 —
   Implemented) The same lifecycle actions open the run git panel
   ([`git-panel.md`](git-panel.md)); a scratch PR's chip reads "open (not
   tracked)" because `pr_state_scan` skips scratch runs.
6. **Secondary workbench** - Timeline and Evidence are available as lightweight
   secondary tabs. Files and Diff are grouped inside one collapsed-by-default
   **Files / Diff** disclosure below the run interaction surface, and deep links
   open it directly. They do not replace the conversation as the scratch landing
   surface.

On mobile, the inspector collapses behind a button in the run header, and the
composer remains reachable after the transcript.

### UI completion contract (Implemented)

The conversation shows the existing stream's liveness as accessible
`connecting`, `live`, `reconnecting`, or `disconnected` presentation. It keeps
the retained `lastEventId` for the existing replay path and offers a manual
reconnect action. The conversation is the single scratch-stream owner; terminal
state, unmount, and run replacement cancel retry work. This does not change
`runs.status`, `scratch_runs.dialog_status`, or message/prompt behavior.

## States

**Stored permission answer (P0-4 — Implemented).** A scratch HITL card with
`answerState: "answer_stored"` shows the selected answer and the localized
“Answer saved — delivery pending” status, disables fresh choices and
offers an identical-payload “Retry delivery” only to an authorized operator.
Structured saved values appear under “Saved response” in a bounded, formatted
view; viewers cannot submit a new answer or retry delivery.
The state survives a detail refresh and a 202 response. The scratch panel
uses the shared `(code, details.reason)` EN/RU copy, not a generic error; a
409 `session_ended` says the session ended before the answer arrived (no retry
control — the dialog is settled by the crash boundary, and Recover asks again)
and a 410 `permission_not_pending` says the request is no longer pending. Its
feedback persists after the pending card disappears. An
unknown reason uses the localized per-code fallback; prompt-owner `causeCode`
appears only as a monospaced diagnostic. A refusal from an older permission
request does not appear beside a newer request on the same run.

```mermaid
stateDiagram-v2
    [*] --> Starting
    Starting --> Running
    Starting --> Crashed: preparation or startup fails
    Starting --> Abandoned: stop or discard after quiescence
    Running --> WaitingForUser
    Running --> NeedsInput
    NeedsInput --> Running: permission or form answered
    WaitingForUser --> Running: user sends message
    Running --> Review: stop or agent completes
    Review --> Done: promote succeeds
    Running --> Crashed
    WaitingForUser --> Crashed
    Crashed --> Running: recover prompt resumes session (runs.status Crashed only)
    Review --> Abandoned: discard
    Crashed --> Abandoned: discard
```

| State | Main focus |
| --- | --- |
| `Starting` | Transcript, startup progress and an editable draft. Send and turn Stop remain hidden until the session is ready. |
| `Running` | Transcript with latest tool group expanded; composer editable with Send primary (steer or queue) and a secondary Stop button to interrupt the turn |
| `WaitingForUser` | Transcript plus enabled composer and live slash-command suggestions; while `errorMetadata.cause = host_pressure` a notice above the composer reads `scratch.hostPaused` ("Paused by the execution host — send again when it recovers"; Implemented — ADR-183); after a turn whose prompt was quarantined (`errorMetadata.reason = prompt_terminal_conflict`) an error notice reads `scratch.turnQuarantined` ("The last turn's result could not be stored, so it ended without one. Send a new message to continue.") with the `causeCode` as its diagnostic (Implemented — ADR-184 amendment 2026-09-28). Both notices keep the column's gutter, like the error notice |
| `NeedsInput` | Pending permission/HITL prompt in the conversation |
| `Review` | Transcript plus inspector action shortcuts and change size |
| `Crashed` | Transcript plus recover composer and failure context; the hint carries the run's terminal cause line. Send routes to `/recover` only when both `runs.status` and the dialog are `Crashed`; a `scratch_not_recoverable` refusal renders localized copy by `details.status` (Implemented) |
| `Crashed` dialog on a `Failed` run | Frozen transcript with a `Failed` hint carrying the cause line; no Recover; queued rows read "Not sent" (Implemented) |
| `Done` / `Abandoned` | Frozen transcript with Diff, Timeline, and Evidence available |

## Context usage

The composer shows the active session’s horizontal context bar and compaction activity. Its details control is keyboard reachable. The transcript shows an expandable compaction marker when the agent provides a summary. Input overflow pauses sends to that session. An output limit suggests a smaller follow-up. See [ACP context observations](../../system-analytics/acp-context.md).

## Data & APIs

- `GET /api/scratch-runs/{runId}` loads run metadata, scratch metadata,
  workspace, messages, attachments, pending HITL, capability profile, the
  latest live available-command snapshot extracted from the run event log, and
  `terminalCause` (`{code, reason?, source}` or null — the terminal domain
  event's cause; only for a `Crashed` or `Failed` run with no such event, and
  only when `scratch_runs.error_code` is a `MaisterErrorCode`, it falls back to
  `{code: <error_code>, source: "scratch"}`; Implemented). The hint renders it
  with the run page's `TerminalCauseNotice` rule
  ([`flow-run.md`](flow-run.md)): the reason's copy leads, the code's copy
  stands in only when the reason has none, and a reason without copy follows
  muted under the code's copy or a "No further detail was recorded." line.
- `GET /api/runs/{runId}/stream` triggers live transcript refreshes.
- `POST /api/scratch-runs/{runId}/messages` sends follow-up messages and
  message attachments; while the agent is busy it answers at acceptance with
  `delivery: "steered" | "queued"` (ADR-182), and the detail route returns each
  user row's `delivery` for the badges. Exact slash commands are forwarded as prompt text; the UI
  may collapse local transcript history after `/clear`, but it does not filter
  the command or delete stored messages.
- `POST /api/scratch-runs/{runId}/messages/{messageId}/branch` starts a new
  project Scratch Run at the selected request's [pre-turn checkpoint](../../system-analytics/scratch-runs.md#branch-from-a-user-request).
- `POST /api/scratch-runs/{runId}/recover` resumes a crashed scratch session
  with a user prompt; with messages still queued from before the crash it
  queues the prompt behind them and answers `delivery: "queued"`, so the
  oldest is sent first. Past the existing answers (a removed workspace or an
  ended dialog → `409 PRECONDITION`; a `Review` dialog or a live host session
  → `open`), a run that is not `Crashed` is refused `409 CONFLICT
  {reason: "scratch_not_recoverable", status, next?}` (Implemented). A
  Recover prompt that yielded before admission goes back to the queue on a
  project run (`202 delivery: "queued"`) and answers `503` on a project-less
  assistant run, whose row stays sent; one issued but still awaiting its
  owner's durable application answers `202` without `stopReason` — the
  recovery is under way (2026-09-27 review fix).
- `POST /api/scratch-runs/{runId}/interrupt` interrupts the agent's in-flight
  turn (composer Stop) without ending the session; the dialog returns to
  `WaitingForUser` on its own.
- `POST /api/scratch-runs/{runId}/stop` ends the run and closes its session
  (the terminate action in the inspector, distinct from the composer Stop),
  moving it to review.
- `POST /api/scratch-runs/{runId}/discard` abandons a scratch workspace.
- `POST /api/runs/{runId}/promote` promotes the branch; the inspector exposes a
  merge-mode selector — `local_merge` (`--no-ff`), `rebase_merge`, or
  `pull_request`. (ADR-181 — Implemented) The server honours all three,
  target-locked to `scratch_runs.target_branch ?? base_branch` (another target
  is `PRECONDITION`): a rebase lands by fast-forward (no merge commit), and a PR
  goes through the workspace run's publish and open cores and settles the
  dialog `Done`.
- (ADR-181 — Implemented) The git panel's routes (`git-state`, `discard-changes`,
  `export-branch`, `pr`, `pr/finalize`, `reattach`) serve scratch runs too; see
  [`git-panel.md`](git-panel.md).
- `GET /api/runs/{runId}/diff` and `GET /api/runs/{runId}/change-summary` render
  the scratch changes as base commit → working tree (committed, uncommitted, and
  untracked files), since a scratch agent edits files without committing.
- `POST /api/runs/{runId}/hitl/{hitlRequestId}/respond` answers permission,
  form, or human prompts.
- `PATCH /api/scratch-runs/{runId}/visibility` *(Implemented — ADR-233)* updates
  `visibility` (`'private' | 'project'`) for the author (`operateScratchRun`);
  refuses non-authors with `404 run_unavailable` on `private` or `403
  scratch_visibility_author_only` on `project`, and refuses `project -> private`
  with `409 scratch_linked_to_task` when `linked_task_id` or a
  `product_task_materials` reference exists.
- `POST /api/scratch-runs/{runId}/link-task` *(Implemented — ADR-233)* links an
  unlinked scratch run to a task in the same project and atomically promotes
  `private -> project` in the same transaction (`409 scratch_already_linked` if
  already linked to a different task).
- All `/api/scratch-runs/{runId}*` and shared `/api/runs/{runId}/*` endpoints
  fail closed with `404 PRECONDITION { reason: "run_unavailable" }` for
  non-authors (including global admins) when `visibility = 'private'` *(Implemented — ADR-233)*.
- Workbench routes are listed in [`workbench.md`](workbench.md).

Behavior lives in
[`../../system-analytics/scratch-runs.md`](../../system-analytics/scratch-runs.md)
and [`../../system-analytics/hitl.md`](../../system-analytics/hitl.md).

### External assistant handoff (Designed)

**Review what will be shared** / **Проверить доступ к материалам**. The author selects the output, destination and audience before copying or linking. Explain the difference between a retained copy and wider access to a live source. Peers cannot answer private author questions. Confirm discard against the current attempt. Use the native keyboard-accessible control, announce the outcome and return focus to the triggering element when dismissed.

## i18n

`scratch`, plus shared `workbench` labels for the secondary workbench and
lifecycle actions.

## Linked artifacts

- Blocks: [`run-inspector.md`](run-inspector.md), [`workbench.md`](workbench.md),
  [`../chrome/launch-dialog.md`](../chrome/launch-dialog.md).
- Behavior: [`../../system-analytics/scratch-runs.md`](../../system-analytics/scratch-runs.md),
  [`../../system-analytics/hitl.md`](../../system-analytics/hitl.md).
- ADRs: [ADR-053](../../decisions.md#adr-053-workbench-file-tree-git-tracked-only-member-gated-reads),
  [ADR-066](../../decisions.md#adr-066-editor-and-diff-rendering-stack-shiki-git-diff-view-codemirror),
  [ADR-082](../../decisions.md#adr-082-review-diff-completeness-with-dirty-state-protocol-and-scope-switcher),
  [ADR-233](../../decisions.md#adr-233-per-conversation-visibility-controls-for-project-scoped-scratch-runs).
- Source: `web/app/(app)/scratch-runs/[runId]/page.tsx`,
  `web/components/scratch/scratch-dialog.tsx`,
  `web/components/scratch/scratch-transcript.tsx`,
  `web/components/workbench/lifecycle-actions.tsx`.

## Package 2 presentation (Implemented)

The initial viewport distinguishes stopping the current turn from ending the Run. Files and Diff remain available when permitted.

Long USER disclosure presentation: [workbench contract](../../system-analytics/workbench.md#compact-user-presentation-designed).

## Product workspace (Implemented)

See the [Product workspace screen](../projects/product-workspace.md) for view switching and the presentation of this surface.

## Inline injected memory disclosure (Implemented — ADR-234)

- `GET /api/scratch-runs/{runId}` joins `brain_snapshots` via `(scratch_message_id, scratch_turn_seq)` and attaches live-RBAC `injectedMemory` (`loadInjectedMemoryForViewer`) per assistant turn. The reader checks the sources that may have informed the assistant’s reply before returning a shared transcript, stream, or HITL content. Loss of a required source grant withholds the derived content. For authorized viewers, `ScratchTranscript` renders the shared collapsed-by-default `<InjectedMemoryDisclosure>` inline with live revocation masking and snapshot feedback (`POST /api/brain/snapshots/{snapshotId}/feedback`) ([ADR-234](../../decisions.md#adr-234-invisible-by-default-ambient-memory-injection-adr-213-relevance-guard-and-live-rbac-inline-disclosure), Implemented).

## Media review

A project Scratch question may show sealed author media and request a file. The reviewer can send a choice and correction in one answer. The native Scratch continuation shows pending, delivered or a terminal reason from the receipt. [Media screen behavior and acceptance](../../system-analytics/media-questions.md)

## Clipboard image paste & inline previews (Implemented)

`ScratchComposer` supports `Ctrl+V` / `Cmd+V` clipboard screenshot paste, drag-and-drop, and file-picker staging (`PastedImageStrip`, up to 10 files / 25 MiB each / 100 MiB combined), including image-only follow-up turns. `ScratchConversation` renders inline verified PNG/JPEG image thumbnails for files `<= 8 MiB` backed by `GET /api/scratch-runs/{runId}/attachments/{attachmentId}/preview` (images `> 8 MiB` return `413 preview_too_large` on `view=preview` and render a `?view=original` download link instead) with lightbox navigation and `?view=original` downloads. See [Clipboard image paste](../../system-analytics/clipboard-image-paste.md).

## Shared Knowledge workspace (Implemented)

A project-visible message or result supports Suggest a project lesson. An owner-private session supports personal suggestions for a selection or completed Run.

[Workspace contract](../../system-analytics/shared-knowledge-workspace.md).

## Pending preparation, busy attachments & recoverable sends (Implemented — ADR-245)

- **Startup progress & blocked startup banner** cover workspace preparation, attachment publication, waiting for a slot, starting a session, and `blocked` (`ScratchPreCreateStage` includes `"blocked"`). A `create_issued` command can still be awaiting acknowledgement while the Run is `Running` and the dialog is `Starting`. When `status === "Starting"` and `preCreateStage === "blocked"` or `errorCode` is set, `ScratchConversation` renders a localized blocked startup notice banner and excludes the blocked startup from the `running` spinner state. Stopping a `Pending` Run uses the inspector’s Stop/Discard action (enabled via `loadWorkbenchGitFacts` selecting `dialog_status` and `pre_create_stage`, and gated on `canAct`) and settles to `Abandoned` after host quiescence; Stop is disabled during an unresolved create handoff (`create_issued` or `claimed_for_create` with an in-flight create).
- **Follow-up attachments and retries** work while idle and during an active turn (`canAttachMetadata` and `submit()` guard against `sendPending`, reading the latest draft ref and filtering blank attachment rows out of the `requestId` fingerprint). Send requires text, an uploaded file or a repository file reference (`file_path`). The conversation stores issue links (`issue_url`) and notes (`text_note`) as context alongside those inputs. Each draft keeps its `requestId` (generated via `requestUuid()`) until the draft changes or the send succeeds.
- **Localized allowlisted feedback:** `GET /api/scratch-runs/{runId}` never exposes raw `scratch.errorMessage`; `dialog.ts` and `ScratchConversation` map allowlisted error reasons to localized EN/RU copy and clear next actions within existing `CLIENT_NAMESPACES`, never surfacing raw filenames, paths, hashes, or generic `"errorGeneric"` for recognized reasons. See [Scratch input delivery](../../system-analytics/scratch-input-delivery.md).
