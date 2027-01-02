# Inbox

- **Type:** screen.
- **Route:** `/inbox` (session-required).
- **Status:** Implemented (WI-1 + the full-width, project-grouped, 3-tier HITL
  card redesign).
- **Source:** `web/app/(app)/inbox/page.tsx`; the unified
  `components/inbox/{hitl-card,hitl-inbox-list}.tsx` (shared with the
  per-project board); the unchanged `components/portfolio/inbox-panel.tsx`.

Company-owned native assignment HITL appears in the **Company / Компания** group
under current explicit assignment read and answer grants plus retained-source
access. It uses ordinary Run links and expanded context without a repository
or Git diff. Pending/superseded questions stay hidden; read-only recipients and
ungranted administrators receive no actionable company card. Form data excludes
server prompt, checkpoint and supervisor metadata. The badge and cards derive
from the same canonical queue; project-scoped queues exclude company work.

The review preview has independent pages for evidence and applied vault
revisions. First, Previous, and Next affect only their own section. Activating
one of these controls moves focus to the labelled preview region, where it
stays while the page loads. The [preview interaction test](../../web/components/inbox/__tests__/proposal-reviews.dom.test.ts)
exercises focus and both cursor stacks.

## JTBD

When several things across my projects are waiting on me, I want one full-width,
project-grouped surface where each card explains _what the question is about_ —
not only its answer options — so I can clear most of my queue without opening a
run, and dive into the run only when I need the full task context.

When a consensus node cannot reach agreement, I want the inbox card to show the
draft options, disagreement summary, and safe decision controls — so I can pick a
draft, provide a resolution, rerun the round, or abort without reading raw
artifacts first.

## Roles & capabilities

| Role                   | Sees                                                                  |
| ---------------------- | --------------------------------------------------------------------- |
| Global admin           | Pending HITL and unread mentions across **all** non-archived projects |
| Global member / viewer | Pending HITL and unread mentions for projects they are a member of    |

Scoping is inherited from `getCrossProjectHitlInbox` / `getInboxItems` /
`getUnreadInboxCount` (admin = all, member = own); a foreign run or inbox item is
never listed. Inline HITL responses go through the same authorization as the
board (`answerHitl`); the lazy per-card expand payload (`inbox-context`) is gated
by `readBoard` on the run's project. (Designed — ADR-189) A clarification card
is shown only to its recipient — never to the requester or other members, and
not to a global admin who is not the recipient — and only while the recipient
holds project `member` (`answerHitl`'s minimum role).

## Navigation

- **Entry:** the rail **Inbox** nav item; the Desk's **Decisions** region
  ([`desk.md`](desk.md), [`chrome/left-rail.md`](chrome/left-rail.md)).
- **Within:** **expand a card in place** to load decision context; respond to a
  HITL item inline (no navigation); mark a mention read / read-all.
- **Exit:** **View run** links through to the run / task on the project board.

## Layout & regions

Full-bleed page (no centered max-width — `main` gutter provides air). A page
header (eyebrow, title, and the canonical `decisions` count — ADR-169), then:

1. **Needs your action** — `HitlInboxList`: pending HITL across visible projects,
   **grouped by project** (a `project · N waiting` header per group); each group's
   cards render in a responsive grid that flows to **two columns on wide** screens
   and one otherwise, preserving the criticality-then-age order within a project.
2. **Ready to promote** — mechanically promotable runs. The action opens the
   run's review surface rather than calling `POST /api/runs/{id}/promote` from
   here: promotion is guarded against target drift by a **reviewed target
   commit**, which only the review surface holds. Promoting without it would
   bypass that guard, so the card links to the surface that owns the action.
3. **Crashed — recover or discard** — `Crashed` runs owing a decision. The
   inline actions are the existing `RunRecoverActions` control, unchanged,
   posting to the existing recover / discard endpoints.
4. **Held — flagged** — tasks a triage verdict flagged; the action opens the
   task, where triage lives.
5. **Mentions & comments** — the reused `InboxPanel` (unread `comment_added` /
   `task_mentioned`, with mark-read and read-all), unchanged.

Sections 1–4 are the four kinds summed by `decisions`; section 5 is `updates` and
carries the **neutral** tone (ADR-169 D7). Sections 2–4 reuse the `HitlCard` shell
and add **no new mutation path**.

(Designed — ADR-189) A fifth decision section, **Questions for you**, renders
between **Held — flagged** and **Mentions & comments**. It lists the
`clarification` decision items: open user-origin clarifications addressed to
the reader (see "The clarification card" below). It is the fifth kind summed by
`decisions`, and the empty-state rule then reads "all five decision sections".
The recipient's `inbox_items` row for the same request
(`event_kind='clarification_requested'`) also appears in **Mentions &
comments** as an ordinary notification row with mark-read — it is the
`updates` side of the fact, not a second answerable card.

The empty state appears only when `decisions === 0` across all four decision
sections **and** section 5 is also empty. Gating it on `decisions` alone would
hide unread mentions behind an "all clear" message — `updates` is a separate
population precisely so that one cannot mask the other.

Every card in sections 1–4 wears a [`WorkStageChip`](../system-analytics/work-stages.md)
(`WaitingOnHuman` · `Review` · `Crashed` · `Held`). This is the page where the
chip earns its place: with four populations side by side it varies, which is
what makes them comparable at a glance.

### The HITL card

**P0-4 (Implemented):** A pending card whose answer is already stored remains in
“Needs you” until delivery, but displays its selected option and “Answer saved
— delivery pending” read-only. Choices and structured fields are disabled;
one “Retry delivery” action sends the identical sanitized answer when the
operator can act. Read-only viewers still see the saved state without a retry
control. Structured saved values appear under “Saved response” in a bounded,
formatted view. A recognized 202 pending-delivery state updates the card before inbox refresh,
including the `onRespond` path. A 409 for a competing answer refreshes the
authoritative stored choice, never assumes the losing tab's selection won.
An unsuccessful refresh keeps choices locked and offers refresh. A 410
`HITL_TIMEOUT` — `permission_not_pending` (the request is no longer pending;
the run has moved on) or `permission_delivery_rejected` (relaunch the run) —
raises feedback that remains after the card disappears. A 409 `session_ended`
(the agent session ended before the answer arrived) shows its copy with no
retry control: the crash boundary closes the row, and Recover, if offered,
asks again. Refusal copy uses localized `(code, details.reason)`
with a per-code fallback; prompt-owner `causeCode` alone may appear as a
monospaced diagnostic. No raw reason token, host handle or `_delivery` value
is rendered. Saved/delivery feedback uses `aria-live`, keeps keyboard focus
on the available retry or refresh control, and disables repeat submission
while a POST is in flight. The per-project board uses the same card contract.
A budget-breach claim at `stage: "failed"` remains replaceable despite its
stored response; it keeps the existing authorized recovery options in the
expanded card. Active claims are excluded from the Inbox and its counts.
To retry an interrupted restart with its saved decision, open the
[Run budget panel](runs/flow-run.md#budget-breach-panel). Terminal claims
cannot be changed.

A unified `HitlCard` (shared with the per-project board, which renders it without
the project-group header) with three disclosure tiers:

- **Collapsed (scan):** agent avatar · task title · `KEY-N` · criticality pill ·
  **stage chip** (node label + type icon) · **branch chip** (the workspace) ·
  time · the prompt (1–2 lines) · a binary permission ask shows `Allow`/`Deny`
  inline (answerable without expanding) · `View run`. Form/human asks show a
  Respond affordance + `View run`. Respond opens the card, scrolls the
  respond controls into view and focuses the selected choice of a radio group,
  otherwise the first control; on an open card or a Desk row it does the same
  without changing the disclosure.
- **Expanded (decide), lazy:** fetches `inbox-context` (`role="status"` while
  loading, `role="alert"` + retry on error) → **Gates & evidence** (per-gate
  chips, blocking-first, capped with "+k more") + a **separate neutral stale
  chip** · **Last agent message** · **stage progress** (`done/total`) · an optional
  **Changes** line (`N files · +X −Y`) · the respond controls
  (`hitl-decision-controls`) · `View run`.
- **Budget breach HITL (expanded):** renders the ADR-125 progress block before
  the controls: breached dimension, spent vs limit, overshoot, per-dimension
  budget observations, node progress, diff numstat when available, gate counts,
  wall-clock, and resume count. Decision buttons are rendered only from the
  server-provided `availableOptions`: **Raise & continue**, **Restart fresh**,
  **Park the result**, and **Discard**. Park exposes snapshot/export mode with a
  branch-name input only for export; discard exposes the destructive
  drop-workspace confirmation only when the server marks drop available.
  `claimStage` disables controls for an active composite and re-enables failed
  pre-boundary claims.
- **Consensus HITL (expanded):** the same card chrome renders a `consensus`
  stage chip, draft count, current round, material-axis disagreement summary,
  and capped draft/debate excerpts from the HITL schema. Decision controls are
  purpose-built buttons/inputs for `pick-draft-N`, `provide-resolution`,
  `re-run-round`, and `abort`; the card never exposes participant ids, child run
  ids, or unbounded draft bodies as editable fields.
- **Node-interrupt HITL (expanded, ADR-161):** the card renders the same
  four-option interrupt surface the run page uses — *Restart node* as the
  one-click default, *Resume* and *Stop* beside it, *Restart from* behind a
  disclosure toggle, plus the correction textarea and workspace-policy selector.
  The option matrix (per-option `enabled`/`disabledReason`, the ledger-derived
  restart targets, and the interrupted node id) is server-supplied through the
  same loader run detail uses, so an interrupt raised anywhere is answerable
  here without falling back to a raw JSON response body. A host-paused
  interrupt (`schema.cause = host_pressure`, ADR-183) renders the
  `nodeInterrupt.hostPaused` notice above the same options, with *Resume* as the
  marked default; the system resumes it when the host recovers.
- **Run (deep dive):** `View run` opens the full run page.

Per-card criticality accent (critical red / high amber / medium info / low
neutral); the prior block-level amber "alarm" chrome is removed.

### The task card

Open requests of one run share one **task card** (`hitl-task-card`), in the
order their first request appears. A lone request keeps the HITL card. A Plan
review (ADR-137) always becomes a task card and shows its sequence as three
steps: answer the plan decisions, the plan is reworked with the answers, then
open the plan and approve it. While decisions are open the card shows one at a
time, in the parent's decision order, as "Decision n of m" with its respond
controls. After an answer the next decision takes its place and keeps focus.
When nothing is left to ask, including a round whose decisions all kept their
earlier answers, the card links to the run's pending input to read the plan
and approve it. Other runs with several open requests list each request with
its own disclosure.

### The clarification card (Designed — ADR-189)

A question one user addressed to the reader about a task, usually through their
personal librarian, before any run exists. It reuses the `HitlCard` shell and
its project grouping; there is no run, so there is no stage-progress, branch or
`View run`.

- **Collapsed:** requester · task title · `KEY-N` · the kind's
  [`WorkStageChip`](../system-analytics/work-stages.md) · a **Blocking** chip
  when the question holds launch · age · the question (1–2 lines) · the reason.
  A `yes_no` or `choice` question is answerable inline with its buttons; a
  `text` question shows a Respond affordance · **View task**.
- **Expanded:** the full question and reason and the answer control for its
  format. No lazy context fetch — everything comes with the decision item.
- **Answer:** human only; submitting disables the control, shows localized
  busy / error feedback, and removes the card when the answer is stored. A
  `409 CONFLICT` (someone answered first, or the request was cancelled or
  superseded meanwhile) refreshes to the stored state rather than assuming the
  losing submission won. Answering never edits the task's prompt or launches
  anything.
- **Never actionable:** answered, cancelled or superseded requests, and a
  request whose reader is no longer a project `member` — the card leaves the
  queue rather than offering an answer that would be refused.

Proposal review rows use shared batch checkboxes, and the decision dialog returns focus to its opener on Escape. Review reasons use labeled fields. The HITL card heading remains a native disclosure, with actions inside the expanded panel. Mark read and read-all keep their existing endpoints.

## States

```mermaid
stateDiagram-v2
    [*] --> Empty: decisions is 0
    [*] --> HasWork: decisions greater than 0
    HasWork --> Expanded: expand a card (lazy context loads)
    Expanded --> HasWork: collapse
    HasWork --> HasWork: respond to HITL or mark a mention read
    HasWork --> Empty: last item cleared
```

### Agent clarification cards (Implemented — ADR-136, extended ADR-256)

An active `agent_question` card remains visible after its source standalone run
is `Done`; it identifies the task as an agent clarification, renders the stored
form with suggested choices and a custom answer, and has the same localized busy/error feedback as existing
HITL controls. Pending termination, failed activation, answered, and superseded
questions are never actionable cards. A response is human-only and never offers
ACP resume. EN/RU labels cover asking-agent context, answer, stale/superseded,
and activation-unavailable states.
Answer validation follows the [agent-question contract](../system-analytics/hitl.md#agent-question--task-bound-clarification-implemented--adr-136).

**Assigned primary task questions (Implemented — ADR-256):** Versioned assigned
primary questions (`assigned_question_version = 1`) checkpoint the source Run
to `NeedsInputIdle` and display only server-derived feasible continuation
dispositions (`resume`, `new_attempt`, `record_only`). Adapters lacking verified
`session_resume` omit `resume` and surface a localized notice. Answered
checkpoints that remain parked (`record_only`, `new_attempt` awaiting clean-seed
confirmation, capacity wait, or recoverable resume refusals such as a missing or
altered worktree) stay visible with their saved answer read-only, a localized
blocker/status banner (no raw reason tokens, host handles, or filesystem paths),
and server-gated **Retry resume** / **Resume session**, **Start new attempt**,
**End attempt** and a single link to inspect the source Run. The checkpoint
appears below the action toolbar. Ending an attempt keeps its confirmation
open and busy until the request settles. A stale response refreshes the view
and reports the refusal. Mutations use
`POST /api/runs/{runId}/hitl/{hitlRequestId}/assigned-action`. Read-only viewers
see the saved answer and status without mutation buttons.

### Questions from an ordinary Flow node

When an agent asks for input, the supervisor checkpoints the requesting attempt before its question becomes actionable. Inbox and Run detail show the same human assignment, with the originating task, Run, agent and node. Another active node can continue independently. The first eligible answer claims the assignment. An identical retry by the same responder returns the recorded state. A competing answer receives a conflict. The Run stream distinguishes the accepted answer from its delivery to the resumed attempt.

### Structured Ask

Expand an open Structured Ask in Inbox or answer it where it appears in the
conversation or Run. The same signed-in user's draft follows the question
between these views. Accept recommendations to fill untouched fields, search
lookup options, or reorder a ranking with the up and down buttons. The optional
note travels with the answer. Selected lookup labels stay visible during search and are resolved again under current access when a draft reopens. A hunk link opens the saved lines at the question’s pinned diff.

After acceptance, the conversation keeps a compact summary. Expand it to
inspect the recorded answers and note. The **via API token** badge identifies
the credential used and names its owner. If an accepted answer is still being
delivered, the available retry uses that same saved decision.
The personal assistant can also [recover eligible deliveries](../system-analytics/external-personal-hitl.md#delivery-recovery).
After a retry, refresh the receipt before taking further action.

[Structured Ask lifecycle and authority](../system-analytics/structured-ask.md)

## Data & APIs

- The shared [status bar](chrome/status-bar.md) subscribes to attention updates,
  so newly actionable forms appear without reloading or reopening Inbox.
- `getCrossProjectHitlInbox(userId, role)` → respondable HITL items + count;
  each item additionally carries `taskTitle` and `stage {label, type}`
  alongside the existing project / branch / flow / criticality / assignment
  fields.
- `getInboxItems(userId, role)` → unread mentions/comments.
- `getUnreadInboxCount(userId, role)` → unread count, one input to `updates`.
- `getDecisionsCount` / `getDecisionsQueue` → the canonical `decisions` value and
  the list it labels, from one query (see
  [`../system-analytics/attention.md`](../system-analytics/attention.md)).
- `GET /api/runs/{runId}/inbox-context` — the lazy per-card
  expand payload `{ lastAgentMessage, gates[], diff, progress }` plus
  `budgetProgress`, `availableOptions`, and `claimStage` for budget-breach
  cards; `readBoard` on the run's project. The consensus card needs no expand
  payload: its bounded drafts, refs and failures come from the HITL row's own
  `consensus_resolution` schema;
  read-only, partial-null on a missing peek. Behavior in
  [`../system-analytics/hitl.md`](../system-analytics/hitl.md).
- Mutations: `POST /api/runs/{runId}/hitl/{hitlRequestId}/respond` (inline
  respond), `PATCH /api/inbox/[itemId]/read`, `POST /api/inbox/read-all`.
- Clarification card (Designed — ADR-189): items come from the same
  `getDecisionsQueue` (its fifth source); the answer posts
  `POST /api/projects/{slug}/tasks/{number}/clarifications/{id}/answer`
  (session auth, recipient only). Behaviour in
  [`../system-analytics/task-clarifications.md`](../system-analytics/task-clarifications.md).

### External assistant handoff (Designed)

**Answer saved. Retry delivery** / **Ответ сохранён. Повторить доставку**. Show the original channel and acceptance time separately from delivery, continuation and successor. Retry the accepted identity only. Disable the control when the current owner loses authority. Keep session-only decisions on the native card. Use the native keyboard-accessible control, announce the outcome and return focus to the triggering element when dismissed.

## i18n

`inbox` (page eyebrow/title/subtitle/empty + the new card keys: `needsActionTitle`,
`waiting`, `respond`, `viewRun`, `contextLoading`, `contextError`, `retry`,
`gatesEvidence`, `lastAgentMessage`, `stageProgress`, `changes`, `changesSummary`,
`moreGates`, `staleEvidence`, plus budget progress/decision labels) and
`portfolio` (reused notification block labels).
(Designed — ADR-189) The clarification card and the **Questions for you**
section add their keys — section title, answer-format controls, blocking chip,
`View task`, the stale-answer refresh message — plus the
`clarification_requested` notification label to `inbox`, with EN + RU parity.
The card reuses `run.*` (criticality / HITL decision) and `board.*` (assignment)
labels; node-type and gate-status are shown by icon, not text, so no `stage.*` /
`gate.*` keys exist.

The consensus card's keys live under `run.*` (the namespace `RunHitlResponse`
reads): `consensusTitle`, `consensusRound`, `consensusDrafts`,
`consensusDraftFallback`, `consensusPickDraft`, `consensusPartial`,
`consensusPartialCause.{output_cap_exceeded|max_tokens|max_turn_requests|refusal|cancelled|host_failure|unknown}`,
`consensusUnavailable`, `consensusUnavailableReason`, `consensusExcerptOmitted`,
`consensusDraftExcerptAria`, `consensusDebateExcerptAria`,
`consensusDownloadDraft`, `consensusDownloadDraftAria`,
`consensusDownloadDebate`, `consensusDisagreements`,
`consensusNoDisagreements`, `consensusTechnicalFailures`,
`consensusTechnicalFailureRow`, `consensusTechnicalFailureTarget`,
`consensusTechnicalDiagnostic`,
`consensusTechnicalCode.{invalid_json|invalid_schema|missing_axes|unknown_axes|empty_disagreement|output_cap_exceeded|target_missing|EXECUTOR_UNAVAILABLE|ACP_PROTOCOL|CRASH|other}`,
`consensusEscalation.{technical_only|rounds_exhausted|single_pass}`,
`consensusDebateLog`, `consensusResolutionLabel`,
`consensusResolutionPlaceholder`, `consensusProvideResolution`,
`consensusRerunRound`, `consensusAbort`, and `consensusResolutionRequired`.
The three dotted families are closed maps in `hitl-decision-controls.tsx`
(`Record<Union, string>` English fallbacks), so a new cause, code or reason is a
compile-time gap, not a silently raw token. EN + RU parity is required.

## Consensus acceptance criteria

- A consensus HITL card is scannable while collapsed and shows the same project,
  criticality, stage, branch, and `View run` affordances as existing HITL cards.
- Expanding the card shows bounded draft/debate context and the four allowed
  consensus decisions without layout overflow on one-column and two-column grids.
- The response body is allow-list driven by stored HITL payload data; arbitrary
  draft ids, runner refs, participant ids, or child run ids from the browser are
  ignored or rejected server-side.
- Clearing the last consensus HITL updates `decisions` through the existing inbox
  count path.

P0-5 v2 (Implemented): the card decodes its schema through the shared
client-safe `decodeConsensusResolutionSchema`
(`web/lib/flows/consensus-resolution.ts`) — the same decoder the respond route
validates with, so the slots it disables are exactly the picks the server
refuses. Legacy payloads (no `slot`/`classification`/`decision`, `participantLabel`,
`debate_log`) stay readable and pickable.

- **Escalation headline.** `escalationReason` renders one localized line above
  the drafts: `technical_only` (amber, warning glyph — the verifiers could not
  judge the drafts; run another round or resolve manually), `rounds_exhausted`,
  or `single_pass`.
- **Partial drafts** show `Partial · <cause>`, the cause from
  `consensusPartialCause` mapped to a localized label (an output-cap overflow
  reads "output size limit reached", never the host's `end_turn`). A partial is
  pickable but its button uses the secondary (outline) tone, not the primary
  fill.
- **Unavailable slots** keep their card and number: an "Unavailable" chip, a
  short localized reason, and a *disabled* pick button (`aria-disabled`,
  `aria-describedby` pointing at the reason). No server placeholder text.
- **Technical failures** render in amber with a warning glyph, one row per cell:
  "Verifier `<id>` · Draft `<N>`" (`targetSlot`; the target id only when a
  legacy row has no slot), a localized code label, and the raw code as a
  labelled secondary diagnostic. When every failure is technical and there are
  no material rows, the "No material disagreements" box is not shown.
- **Excerpts** are keyboard-focusable scroll regions with an accessible name.
  When the record carries `excerptBounds`, the engine's English truncation
  marker is stripped and a localized "Excerpt — N KB omitted" chip is shown.
- **Downloads.** The payload route always answers as an attachment, so the
  links read "Download full draft" / "Download full debate" with a download
  icon and open in place (no new tab); each draft link is named by its slot.
  Draft links use the child run ID and the round debate link uses the parent run
  ID; the round debate row exists at HITL creation.
- **Viewer gate.** Draft downloads serve agent output that can quote repository
  files, so the route requires `readRepoFiles` for
  `default:consensus-draft|consensus-verdict|consensus-synthesis`; the card
  shows the draft link only when the server-derived `canReadRepoFiles` is true
  (run page: the viewer's project role; `/inbox` and the Desk:
  `decisionQueueGrants("readRepoFiles")`, the queue's own role floor; project
  board: the board's role). The round debate link stays at `readBoard`.

A human may pick partial text; synthesis carries the partial label and reason.
The response API's allowed decisions and authorization remain unchanged.

## Budget-breach acceptance criteria

- The card shows the progress block in both full-source and degraded states
  without surfacing file contents.
- The option set exactly matches the server `availableOptions`; the UI has no
  independent availability matrix.
- A destructive workspace drop requires confirmation and is hidden when the run
  has no owned workspace.
- Active staged claims are not counted in needs-you and render disabled
  controls; `stage:"failed"` rows are answerable again.

## Flow Review Workspace triage (Implemented — ADR-138)

For `schema.review === true`, a card remains scannable but is not answerable
inline. It replaces generic decision controls with **Review code**, linking to
`/runs/{runId}?wb=review&scope=review`. The card retains task, branch,
iteration, and change summary context. Permissions, forms, clarification,
consensus, budget, and non-review human HITL keep the current inline response.

The CTA has EN/RU parity and a visible unavailable message when the run cannot
open a review workspace. The Inbox never presents a second approve/rework form.

## Space decisions

Space-owned decisions appear in their own section. A confirmation requires the current proposal owner or Space owner and the required project grants. Review appears for the named reviewer once the current evidence basis is actionable. Both rows return to the exact discussion or review.

## Linked artifacts

- Behavior: [`../system-analytics/hitl.md`](../system-analytics/hitl.md)
  (cross-project inbox, respond two-phase commit, stage resolution +
  `inbox-context` reads),
  [`../system-analytics/consensus.md`](../system-analytics/consensus.md)
  (consensus no-agreement HITL decisions),
  [`../system-analytics/social-board.md`](../system-analytics/social-board.md)
  (inbox fanout),
  [`../system-analytics/attention.md`](../system-analytics/attention.md)
  (the canonical `decisions` and `updates` counters),
  [`../system-analytics/run-continuation.md`](../system-analytics/run-continuation.md)
  (the node-interrupt option matrix and its shared loader).
- ADRs: [ADR-057](../decisions.md#adr-057) (HITL hybrid surface),
  [ADR-083](../decisions.md#adr-083) (social board / inbox),
  [ADR-125](../decisions.md#adr-125-budget-breach-four-way-fork-with-staged-claims),
  [ADR-161](../decisions.md#adr-161-operator-node-interrupt-with-corrective-restart)
  (node-interrupt card),
  [ADR-189](../decisions.md#adr-189-addressed-task-clarification-before-execution)
  (clarification card; Designed).
- Behaviour (Designed): [`../system-analytics/task-clarifications.md`](../system-analytics/task-clarifications.md)
  (clarification lifecycle and answer rules).
- Plan: `.ai-factory/plans/feature-inbox-card-redesign.md`.
- Source: `web/app/(app)/inbox/page.tsx`, `web/lib/queries/needs-you.ts`,
  `web/lib/queries/portfolio.ts` (`getCrossProjectHitlInbox`),
  `web/lib/queries/inbox.ts`, `web/lib/queries/inbox-context.ts`,
  `web/lib/queries/hitl-stage.ts` (`resolveNodeInterruptMatrices`),
  `web/components/inbox/hitl-card.tsx`.

## Plan-review decision card (Implemented — ADR-137)

The card identifies the immutable plan review, shows the blocking question,
recommended option and consequences, and offers only the server-provided option
IDs as a radio group with the recommendation preselected; **Answer** submits
the selected option. On submit it disables the choice, reports localized
failure/retry feedback, and removes itself when answered or parent-reworked.
It does not create or mark social Inbox items; the parent review keeps its
existing gate chat. The card is shared with the [run page](runs/flow-run.md#plan-review-panel-implemented--adr-137).

## Designed agent activity extension

Agent problems have one stable project/agent card with distinct cause episodes, exact occurrence/failed-run counts and per-reader acknowledgement. Repeated causes stay quiet after acknowledgement. HITL requests remain independent. Current grouped semantics are specified in agent-incidents. See [canonical behavior](../system-analytics/agent-activity-history.md).

## Knowledge and memory review

Eligible reviewers see a neutral Knowledge & memory group. URL filters retain the proposal source and target (rendered through shared `Tabs mode="nav"` with visible active highlight, conditional Clear including `kind`, and no stray `?` on empty query). Large vault and Brain previews show a next-page action until the last page. A batch returns a result per selected row. If delivery is uncertain, the same batch can be retried after the list refreshes. Review actions revalidate authority and show stale proposals without applying them. EN and RU labels distinguish this group from amber blocked work.

**C5 (Implemented):** Pending and History share the selected kind. First and
Next retain the current queue scope, and a preview link names its proposal
kind independently from the list's filter.

The [Knowledge workspace](company-brain.md#knowledge-workspace) opens an exact
proposal by kind and ID. The pending queue contains work requiring this
reviewer's decision. History uses current read and source access. Selecting a
proposal opens the decision panel with an outcome link when available. Closing
the panel retains the current owner filter and page.

Open a proposal to inspect its pending diff or evidence. Select eligible rows
and accept or reject them together. Knowledge decisions require a reason.
Each row commits independently and displays its own outcome. The project
Brain, Knowledge proposals and agent Memory screens link to the group.

## Media review (Designed)

Recover the signed-in reviewer’s draft when opening the same question in Run. Show context links and attachment cards only after source authorization. The shared card supports picker, drop, paste, removal and retry. Reviewers can edit choices and notes while files upload. After a failed upload or replacement, retry or remove the file before submitting. [Media screen behavior and acceptance](../system-analytics/media-questions.md)
