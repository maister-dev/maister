# Task detail

- **Type:** screen.
- **Route:** `/projects/{slug}/tasks/{number}` (session-required).
- **Status:** Implemented — [ADR-207](../../decisions.md#adr-207-task-completion-after-a-confirmed-pull-request-merge), [ADR-208](../../decisions.md#adr-208-run-duration-and-execution-time).
- **Source:** `web/app/(app)/projects/[slug]/tasks/[number]/page.tsx` (composition), `web/lib/queries/task-detail.ts` + `web/lib/queries/task-detail-page.ts` (server read models), `web/lib/tasks/task-next-action.ts` (state → actions), `web/components/tasks/*`.

## JTBD

When I open a task, I want to see what state it is in, what I should do next and
what the result was, so I do not have to read every control and the full history
to decide.

## Roles & capabilities

| Role | Capabilities |
| --- | --- |
| Viewer | Read everything, including the source chip and Run history |
| Member with `editTask` | Primary/secondary actions, edit, relations, detach source |
| Agent / project token | No UI; uses the ext API (see [external operations](../../system-analytics/external-operations.md)) |

## Navigation

Reached from the board card `KEY-N`, inbox items, the Run header task link and
activity rows. Run history rows link to `/runs/{runId}`; workbench links open the
Run page tabs directly.

**Other participants** links each authorized participant to that agent's
work history and labels the recorded role. The list is independent of
primary attempt numbers and the Run that resolved the task.

### Discuss agent work (Implemented)

With no attempt, open a [private question](project-agent-conversations.md)
about this task with its currently assigned agent. Label the assignment
as unstarted. On a completed attempt, **Discuss this Run** uses the
recorded executor. Distinguish any newer assignee and require a choice
when several agents participated. Keep **Answer** and **Return for
corrections** separate. Returning restores the selected history row.

## Layout & regions

1. **Header** — `KEY-N`, title, status chip, source chip (label = localized kind
   or raw `source_kind`; text = `external_key ?? external_id`; link only when
   `external_url` is set) with an icon-only **Detach source** control for
   members (`web/components/tasks/task-source-detach.tsx`; shared confirmation
   dialog, then `router.refresh()`), one primary action and a "More" menu.
2. **Result card** (Done) — resolving Run (from the latest `task_completed`
   activity's `runId`; legacy completion without one shows "Resolving Run
   unknown"), merged PR link `#N` with its PR state chip, diff stat, "Open
   changes". Rendered above the statement.
3. **Statement** — bounded preview (always for Done; when over the line limit
   otherwise) with "Show full statement". Title and statement editors keep
   the revision captured when editing began. On a stale save, retain the
   draft and refresh the task. Cancelling reveals the current value.
4. **Relations** — list; create form behind "Add relation".
5. **Qualification** — compact summary; open for unassessed or held incoming work. Manual backlog admission collapses the assessment and retains access to its evidence.
6. **Next launch settings** — collapsed, labeled as defaults for the next
   attempt.
7. **Run history** — localized status chip; Duration and Execution (right-aligned,
   `tabular-nums`, Execution has a breakdown icon button); intended delivery
   strategy (muted) and actual artifact (PR link `#N` + state chip, published
   branch, merged commit, or "Not delivered"); the attempt's frozen runner/model
   ("used in this attempt"); token totals on a compact secondary line; the
   resolving attempt marked. *(Implemented — ADR-255)* Displays primary
   execution attempts (`execution_role = 'primary'` + historical Flow runs),
   showing the assigned project agent name for standalone `agent_task` attempts
   and isolating auxiliary helper runs from primary history and completion.
8. **Run details** — compact summary; flow graph and diff mount only when opened.
9. **Discussion / activity** — composer on top; every activity kind localized;
   consecutive system events of the same kind grouped into an expandable row that
   keeps each entry; completion, merge and comments emphasized.

The task edit and launch dialogs use the shared modal with Escape and focus
restoration. Task editing uses a non-transformed dialog container so the
Markdown editor can position caret menus. A yes-or-no clarification requires
an explicit answer and shows a localized message beside the answer control
when the selection is empty.

### Assigned project agent (Implemented)

**Execution target** and the launch status distinguish manual assignment,
queued automation, a pause, stale qualification and capacity waits. The shared
[task editor](project-board.md) preserves open drafts. **More → Run agent**
uses the project’s pinned triggers, workspace and Flow binding. A helper
runs outside primary history. Each launch dialog offers cancellation only for
its own kind of reservation. **Review existing launch status** remains
available when a pause prevents starting new work. **Review helper launch**
opens a reserved helper directly for inspection or cancellation, even
when the agent disappears from **Run agent** or its settings can no
longer be previewed. In **Run agent**, an eligible helper keeps its
selected supervisor when replacing a held
request. A concurrent hold invalidates the previous decision and requires
fresh confirmation against the updated status. A compatible supervisor edit
survives this refresh. On upgrading a tab with an interrupted cancellation or
replacement, the original request’s authorized role determines which dialog
offers the retry. The retry sends the original key and body.

The clarification section links
active agent questions to the source Run. Answered entries display the
selected continuation and its outcome. The [Inbox](../inbox.md) and Run show
the actions currently allowed for a parked question.

For a non-writing primary attempt, the retained report shows its revision,
outcome, limitations, artifacts and checks. Check labels distinguish agent
reports from recorded observations. A complete report can leave the Run
**Done** while the task remains in delivery. Work shows **Review** and
both surfaces suppress the pre-launch assignment badge. **View result** links to the
report's single **Accept result** action. An authorized reader with `editTask`
accepts the exact current evidence. An incomplete or stale report cannot
close the task. The accepted report stays readable without a checkout.
Task history and the Run inspector show **Report · Awaiting acceptance** for
a complete report under review and **Report · Accepted** for the exact
revision accepted on the current task target. A different revision or
superseded attempt retains the **Report** label without an acceptance claim.

An accepted primary report that identifies a lesson offers **Review lesson use**
to task editors with access to its evidence. Compare the report with the
[approved revision](../../system-analytics/agent-memory.md#verified-lesson-use)
before choosing **Confirm I verified the result**. **Withdraw my verification**
permanently retires your check for this result and revision. The task and
accepted report stay unchanged. Hide the note when the tab is hidden or a recheck fails.
Reopening the review requires a fresh access check.

**Return for corrections** opens a preview on an eligible primary result
or in [Run Review](../runs/workbench.md). It identifies the responsible agent,
the preserved starting point, delivery settings and eligible feedback.
The latest primary agent Run also supports this handoff while its PR is
open and the task remains in flight. A superseded attempt cannot offer it.
Editing instructions alone keeps the preview valid. After changing the
selected comments, choose **Refresh preview**. Changing the branch option
requests a new preview automatically. Review the evidence before submitting.
Reopening the panel loads the current choices before validating saved
instructions or selected comments. Keep editable text even when it exceeds
the limit. Remove unavailable selections, tell the user and require a fresh
preview before submitting the remaining feedback.
Confirm reopening a completed task and any proposed use of an existing
branch separately. The accepted handoff queues a successor attempt. It
preserves prior delivery records. Stale evidence or an active competing
operation blocks submission and leaves the draft available for review.
If the private checkout advances, clear the selected existing branch to
preview a fresh destination with the same feedback and instructions.
For branch publication, the preview shows the verified remote and branch
or identifies a new branch. The integration target appears separately.
Fresh corrections use the current delivery settings. Continuing an existing
publication preserves its verified destination.

## States

State → primary / secondary actions (owned by `taskNextAction`):

| Task state | Primary | Secondary ("More") |
| --- | --- | --- |
| Incoming, qualification missing or held | Add to backlog and Launch Flow (or its blocker reason) | Send to triage, run agent, queue controls |
| Backlog, launchable | Launch | Send to triage, run agent, queue controls |
| Backlog, blocked | Blocker reason + link | Send to triage, run agent, queue controls |
| InFlight, Running / Pending | Open Run | Queue controls, run agent |
| InFlight, NeedsInput | Respond (HITL link) | — |
| InFlight, Review | Open review | Complete (when completion evidence is ready) |
| In delivery stage, complete non-code report | View result | Accept result on the report card |
| InFlight, PR open / merged but not applied | Open PR or complete when ready | Run again or return an eligible primary agent result for corrections |
| Done | Result card | Start a new attempt. Requeue for triage requires an open task. |
| Abandoned | Status + reason | — |

There is exactly one "Run again" entry (eligibility from
`classifyForceRelaunchLaunchability`); on a Done task it reads "Start a new
attempt" and explains that the task returns to In flight. A merged PR whose
automatic completion was refused shows "PR merged — completion needs a
decision" with the refusal reason.

## Data & APIs

- `POST /api/projects/{slug}/tasks/{number}/complete` binds `nonCodeAcceptance`
  to the [retained result](../../system-analytics/direct-agent-config-delivery.md).
  Session-only `POST /api/runs/{runId}/return-preview` and
  `POST /api/runs/{runId}/return` implement the
  [correction handoff](../../system-analytics/direct-agent-continuation.md).
- `getTaskDetail` returns `source`, `resolvingRunId`, per-Run `timing`
  (`web/lib/runs/run-timing.ts`), `delivery {strategy, artifact}` and PR state.
- Detach: `DELETE /api/projects/{slug}/tasks/{number}/source` (session +
  `editTask`), see [`web.openapi.yaml`](../../api/web.openapi.yaml).
- Cost totals cover every Flow linked to the task. The same database snapshot
  supplies token counts for the ten displayed Runs. It includes accepted usage
  that the cost worker has yet to project.
- Times render through `<LocalTime>` in the viewer's zone with the zone name.

### External assistant handoff (Designed)

**Review task attachments** / **Проверить вложения задачи**. Present only project-owned copies in statement order. A missing required input visibly blocks launch. An addressed clarification links to its task and recipient action. Keep the original answer after a lost response. Use the native keyboard-accessible control, announce the outcome and return focus to the triggering element when dismissed.

## i18n

EN + RU for every label above, every task activity kind (compile-time
`satisfies Record<TaskActivityEventKind, …>` map) and every Run status.

## Linked artifacts

- [`tasks.md`](../../system-analytics/tasks.md) (source binding, completion)
- [`runs.md`](../../system-analytics/runs.md#run-timing) (timing)
- [`project-board.md`](project-board.md), [`components.md`](../components.md)
