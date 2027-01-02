# Project agent details

- **Type:** screen.
- **Status:** Implemented — ADR-196–198 and [ADR-258](../../decisions/adr-258.md).
- **Route:** `/projects/{slug}/agents/{agentId}`.

## JTBD

Find execution history or fix the specific blocker without confusing an agent infrastructure failure with the disposition of a request.


Agent detail uses shared navigation tabs and history filter controls. The
history controls apply status, trigger, and outcome immediately.
Clear restores the unfiltered History tab. First keeps the current filters.
History and Attempts offer First on a continuation and Next when available.
The retry dialog keeps focus inside while a batch is submitting. The history
selection controls preserve each selected failed run until the operator clears it.

## Roles & capabilities

Project viewers see safe metadata/statuses. Members need `readRepoFiles` for prompt, memory and code-bearing evidence. `editTask` authorizes human assessment, `launchRun` authorizes a new eligible attempt, and `editSettings` changes future-run configuration. Routes recheck these grants; hiding a control is not authorization.

## Navigation

Enter from the project Agents summary or project tabs; history rows link to run details, request rows to task details and source. URL tab/filter/cursor survives refresh/back/forward. Detached agent history remains read-only. Foreign-project evidence is redacted.

## Layout & regions

The header shows the pinned identity, safe configuration provenance, retained and active counts and the last launch or completion outcome. Work and Conversations have separate navigation. Definition and Memory require current permissions. Settings uses the existing modal. Detachment preserves authorized history and prevents changes to settings or memory.

The Definition tab shows the effective prompt and the inherited MCP servers
for the attached agent. When the prompt differs from its package, an icon
with the **Compare with package prompt** tooltip opens the inline diff.
Users with `editSettings` can edit or restore the prompt and select connected
project MCP servers. The editor lists all configured additions separately
from inherited references. A withheld or disconnected addition stays selected
and is marked **configured, currently inactive**. Other readers see only
additions permitted by the attachment policy. **Save changes** sends only
changed fields against the loaded package pin and settings revision. Changing
the selection replaces the entire list, so disconnected additions must first
be reconnected or removed. A stale save keeps the draft and prompts the user
to reload. A successful save gives a check-mark notification.

The Memory tab browses current notes by path and shows revisions for the
selected note. Links retain the selected path, page or revision in the URL.
Search applies after a short pause. Results, tags and backlinks each have
First and Next links that keep the other streams’ selections. An expired
continuation offers First on the affected stream.
Readers with `readRepoFiles` can view content. Users with `editSettings` can
create, edit, rename, delete, clear or restore a revision. Markdown edits use
a modal with the loaded revision and hash. On a conflict, the modal keeps
the draft and shows the authorized current content before another save.
If delivery is uncertain, retry sends the same command and request key.
Changing the draft starts a new request. Recursive directory actions capture
the complete set of affected note revisions before submitting.
[Agent memory domain](../../system-analytics/agent-memory.md)

### Work

New visits open **Work → Tasks**. **Runs** and **Trigger attempts** retain
their independent filters and cursors, including existing `tab=history` and
`tab=attempts` links. Conversations, Memory, Definition and Settings stay alongside Work.
Detached agents with attributable activity remain discoverable in the project.

Search by task key or permitted title. Filter by dates, responsibility,
outcome and delivery. Show one row per task, including current assignments
with no attempts and proven past assignments after detach. Expand to see
who was assigned, who executed or helped, and which Run resolved the task
and who accepted it. Mark uncertain dates and missing attribution explicitly.
List earlier closures separately when a task reopens.

Page attempts independently. Select a specific primary attempt by its
recorded number, inspect available results, checks, review, artifacts,
branch and delivery, then open that Run. A returned
task can show a pending successor before it has a Run. A newer helper
never replaces the selected primary. Keep helper, qualifier, Flow initiator,
node participant and specialist roles distinct. Show the specialist's input
revision and separate links to the source and carrier tasks where available.
For a verified update to the same pull request, inspect the predecessor and
the published head without starting a Git operation. Open a [private
discussion](project-agent-conversations.md) for the exact eligible Run.

Keep safe filters and page state on Back and refresh. Restore the expanded
task, scroll position and keyboard focus after returning from a Run. Offer
**First** with filters intact for an expired cursor and a narrower filter
for a partial page. Keep typed searches and restricted selections out of
URLs and telemetry. See [work history](../../system-analytics/project-agent-work-history.md).

## States & interactions

Use shared skeleton/error boundaries. Empty history says not run yet, zero successful scan is a success, failed/crashed use exact localized status. Pending candidate is not Ready. Safe metadata remains available if definition/evidence is unavailable. Accessible text and icon supplement color; no operational Git/promotion actions. On concurrent edits show conflict and reload/merge, never overwrite. Retry previews identify one-off runner override separately from future defaults. Unknown effects disable retry with a precise remediation. Human asks keep separate request IDs. SSE refreshes changed content under stable card IDs; no client poller.

Use HeroUI, packaged icons, existing feedback and confirmations, focus-trapped dialogs with focus restore/Escape behavior, aria-live async feedback, mobile overflow and keyboard access. Header/controller lifetime is independent of transient status refresh.

Failed rows support selection and one batch runner preview. Repeated failures for
one task yield one eligible assessment; every skipped row explains why. Single
and batch dialogs show the source/current runner and compatible choices, retain
precise blockers, announce refresh completion, and distinguish admission from
queued or executing successors. A settled refusal can prepare another attempt;
a lost response keeps its request key. Fresh qualification explicitly identifies
current-task reassessment and any legacy-task qualification opt-in. See the
[retry contract](../../system-analytics/agent-retry.md).

## Task delivery and preparation failures

Task-bound code-delivery retry previews freeze the current task revision,
agent/workspace, runner/model and settings witness. Accepting creates a fresh
canonical manual intent; it does not reuse the source Run's manual grant or
manufacture an accepted assessment. Queued acceptance is distinct from a created,
running or completed successor. Source history and recorded trigger/request
provenance remain inspectable. *(Implemented — ADR-255)* Direct primary task
attempts (`execution_role = 'primary'`) share `tasks/primary-execution.ts`
ordering and keep `agent_task` payloads behind `readRepoFiles`, while graph
recovery remains Flow-only. Operational pre-work retries and fresh qualifier
assessment retain the separate [retry contract](../../system-analytics/agent-retry.md).

Workspace-preparation failures show an infrastructure cause and an actionable
next step, not a model refusal or a negative assessment. Run wording remains
neutral about earlier model execution because preparation can fail on a
continuation. Only a task-source failure projection bound to the current input
with `modelStarted === false` permits the localized explanation that the model
did not start. Technical details retain stage, operation and safe cause-chain
data. Missing historical inner causes remain unknown; a later successful probe
does not reconstruct them.

## EN/RU copy

| EN | RU |
| --- | --- |
| Agent executions | Запуски агентов |
| Runs in retained history | Запуски в истории |
| Attempts | Попытки запуска |
| Not run yet | Ещё не запускался |
| New runs available | Доступны новые запуски |
| Definition unavailable | Определение недоступно |
| Run again… | Запустить повторно… |
| Runner for future runs | Раннер для будущих запусков |
| Reconciliation required | Нужна проверка выполнения |
| Incoming requests | Входящие задачи |
| Ready for backlog | Готово к backlog |
| Needs information | Нужны сведения |
| Needs review | Нужна проверка |
| Not actionable | Запрос не требует работы |
| Assessment pending validation | Оценка ожидает проверки |
| Evidence needs rechecking | Доказательства требуют повторной проверки |
| Execution evidence expired | Данные выполнения больше недоступны |

## Linked artifacts

- [Behavior](../../system-analytics/agent-activity-history.md)
- [Web API](../../api/web.openapi.yaml)
- [Screen index](../README.md)

## Scheduled request evidence

Run and attempt rows show the safe recorded state. A live readRepoFiles grant reveals a plain-text **Scheduled request / Запрос по расписанию** disclosure with the frozen invocation input. Captured-empty and legacy-unrecorded states are distinct. Viewers receive no raw envelope in HTML, RSC props or history JSON; role changes are checked on each request. Attempts without a run retain their input too. Detaching/deleting the agent or editing/deleting its schedule does not rewrite the retained text.

The [input lifecycle](../../system-analytics/scheduled-agent-requests.md) owns normalization, lineage and retention rules.
