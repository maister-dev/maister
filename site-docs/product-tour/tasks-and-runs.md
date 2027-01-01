---
title: "Board, tasks, and Runs"
description: "Create tasks, set dependencies, follow queue and execution state, and inspect every attempt of a task."
---

The project board is where your team manages day-to-day work. A **task** states
the outcome you want. A **Run** records one execution attempt of that task using
a pinned workflow version and a resolved set of agent profiles and tools.

## Prerequisites

- A connected project with at least one trusted workflow (Flow) or task-bound
  coding agent. Agents that need no repository can use the `none` workspace.
- Project `member` access to create or launch tasks. Viewers can read the board.

## Read the board

![Kanban board with backlog tasks and active work](/assets/screens/en/project-board.png)

Use the board to answer four questions at a glance:

- Which tasks wait in the queue or scheduler?
- Which runs are active right now?
- Which tasks need a human answer, review, or delivery action?
- Which task relations block a launch?

Each card displays the task ID, chosen workflow, description, run count,
relations, triage status, and active or latest Run. Automated steps stay out of
your Inbox. An item enters the Inbox only when a permission prompt, form,
review, escalation, or assignment requires a person.

The **Runs and working copies** strip above the board lists active runs and
retained working copies for the project, each linked to its Run page.

When a run opens a pull request, the card shows the PR number and its last known
status. Click the number to open it on your Git host. For branch operations or
publishing, open the Run's [Git panel](/guides/run-git).

## Create and configure a task

![Task editor with delivery settings](/assets/screens/en/task-editor.png)

Give a task a clear title and an outcome-focused description. You can also set
or inherit project defaults for:

- a Flow or an eligible project agent as the execution target;
- agent profile (runner) or per-step session bindings;
- base and target branches;
- delivery mode (pull request, local merge, or branch);
- execution policy;
- relations to other tasks.

The form displays the effective values even when a field inherits the project
default. You can edit task settings before launch; once a Run starts, its
saved snapshot stays unchanged even if project defaults change later.

### Assign a project agent

When the project has [eligible agents](/administration/project-platform-agents),
**Execution target** lets you choose one agent, one Flow or no target.
A task waiting for a manual
start stays on the board until you choose **Launch**. Check the agent,
workspace, runner and host. Only writable attempts offer delivery settings.
One-time scheduling is unavailable for assigned agents.

The board, **Work** and task page show a pause, a stale qualification or a
capacity wait. Resume a paused task or refresh its assessment when required.
A queued request starts when capacity is available. **More → Run agent** starts
a helper. Its work stays separate from the primary attempt and cannot close the
task. After a failed attempt the editor may allow just a target change.

Use **Discuss this task** to [ask the assigned agent a private question](/guides/project-agent-conversations)
about the current task, even before launch. To ask about a decision from an
earlier attempt, open **Discuss this Run** on that attempt.

## Read the task page

![Task page with result card, relations, and Run history](/assets/screens/en/task-page.png)

The top of the task page shows the current state and one primary action; extra
actions live under **More**:

| Task state | Primary action |
| --- | --- |
| Needs qualification | **Qualify the task**, or the blocking reason |
| Backlog | **Launch**, or the reason launch is blocked |
| In flight, running or queued | **Open run** |
| In flight, waiting for a person | **Respond** |
| In flight, in review | **Open review** |
| In flight, latest Run finished | **Open PR** or **Open run**; **Complete task** when completion is ready |
| In flight, latest Run failed, crashed, or abandoned | **Run again** |
| Done | **View result** |

A **Done** task displays a **Result** card showing the Run that solved it, the
merged pull request and its status, diff size, and a link to the changes. Click
**Start a new attempt** to run again and return the task to active work.

When a Run delivers through a pull request, the task completes on its own once
your Git provider reports the merge and the Run finalizes. See
[when the task completes](/guides/run-git#when-the-task-completes). If
automatic completion is refused, the page shows **PR merged: completion needs a
decision** along with the reason, so you can close the task yourself or start
another attempt.

Tasks imported from an external issue tracker display their source next to the
status (such as a GitHub issue number). MAIster stores this link apart from the
title and prompt, so editing the text keeps the reference intact. One external
item maps to one task per project: importing it again is refused and points you
to the existing task rather than making a duplicate. A project member can click
**Detach source** to break the link and allow importing the item fresh.

Long task descriptions collapse behind **Show full statement**. Relations open
from **Add relation**, qualification shows a compact summary you can expand,
and **Next launch settings** starts collapsed. Those settings govern only the
next attempt; each Run in history preserves the runner and model it used.

## Confirm before launching

To accept an incoming request for planning, open the task and click **Add to
backlog** (requires task edit permission). MAIster keeps any Triager assessment
on record, and execution starts only after you authorize a launch.

In a project with multi-host selection enabled, pick an eligible supervisor and
check the branch preview for that server before launching from the board. The
launch receipt records which server handles dispatch. Scheduled runs use the
project default server.

Picking a workflow or agent profile configures the task without starting it.
Click **Launch**, check the task revision, runner, model, and delivery
settings, then confirm **Launch** to authorize the run. The launch receipt stays
visible while the request waits for a slot or prepares a working copy. Open the
linked Run to watch execution; accepting a launch request does not mean the
model has started responding yet.

Missing, stale, or negative Triager assessments and assessment failures stay
visible on the task. They block automatic launches, while still letting you run
a manual launch without filling out the seven-check assessment form. A manual
launch records your one-time decision without altering the Triager verdict or
enabling automatic runs for future edits. Holds, open blocking questions or
relations, permission checks, target availability, capacity limits, workspace
isolation, and workflow validation gates still apply.

For a task-bound agent, review its workspace mode, runner, and model in the
agent launch preview before confirming its own **Launch** button. An agent that
drives a Flow runs that declared workflow rather than a standalone session.

If the task text or settings change before dispatch, MAIster holds the request
and explains why; review the updated settings and replace the request. If a
browser response drops, recover the existing request rather than clicking launch
a second time to check whether the first worked. Repeated clicks on the regular
button point to existing accepted work. Use the separate concurrent-launch
action only when you intend to run a second attempt alongside the first.

### Review the isolation preview

When **Execution isolation** appears in the launch dialog, review eligibility
for each execution slot. An unavailable slot blocks launch. Follow the
displayed action to review the requested access, choose an eligible host, or
wait for the selected host to become ready. To check the protection actually
applied, open **Execution isolation** in the Run inspector after launch.

## Relations

| Relation | When to use it |
| --- | --- |
| `blocks` | This task stops the linked task from starting. |
| `depends_on` | This task relies on another task, with recovery allowed if the dependency fails. |
| `requires` | The linked task must finish with a successful outcome before this task can launch. |
| `parent_of` | A larger piece of work breaks down into child tasks. |
| `duplicate_of` | Two tasks ask for the same outcome. |

Relations can span projects whenever you have access to both sides. The board
shows blockers and enforces them at launch.

## Clarify before launch

Your [personal librarian](/guides/personal-librarian) can draft a structured
task statement and send a question to a named teammate while the task sits in
**Backlog**. Specify the recipient, question, answer format, and whether the
question blocks launch. The recipient must be an active project member with
permission to answer.

The question appears on the task page and in that teammate's Inbox and decisions
queue. Supported answer formats are free text, multiple choice, and yes/no. An
open blocking question shows `clarification_pending` and holds launch while the
task keeps its status. Non-blocking questions leave launch open.

MAIster attaches the answer to the task as context for the next run. Answering
neither accepts a revised statement nor starts execution. If a question is
cancelled or replaced, inspect the recorded reason; a revised question
supersedes the earlier record without overwriting its answer. Questions cancel
on their own if the recipient loses access or someone abandons the task.

### Answer a question from the assigned agent

Open the question in **Inbox** or follow the task link to its Run. When a
session pauses for your answer, choose an available action. You can save the
answer for later, resume the session, or confirm a new attempt when offered.
Your answer stays saved while a session waits for capacity. If resume is
unavailable, inspect the Run and its workspace before ending the attempt.
See [execution host recovery](/operations/execution-hosts).

## Multiple Runs for one task

A task lists its primary attempts. Launching again starts a fresh immutable
attempt without overwriting the earlier runner, workflow revision, check
results, cost, or decisions. You can retry after a failure, test an alternative
approach, or compare workflows, agents, and models.

Each row in the Run history lists the status, **Duration** (total wall-clock
time from start to end), **Execution** (active time spent by agents and
automated steps, excluding queues, human waits, and idle checkpoints), the
planned delivery mode, and what shipped: a pull request and its state, a
published branch, a merged commit, or **Not delivered**. The Run that closed the
task carries the **Resolved the task** badge.

Use the task page for day-to-day history and comments. When you want a formal
comparison built on frozen evidence, objective checks, AI judges, and a
recorded human verdict, create an
[Evaluation Study](/evaluation/run-comparison). Read
[Run history and Run workspace](/product-tour/run-history-and-workbench) for
the global ledger and each panel of the Run page.

## Follow a Run

![Run workbench with status, graph, and execution details](/assets/screens/en/run-workbench.png)

The Run screen brings together:

- pinned package and workflow version;
- active step, graph, and transitions;
- ACP sessions and resolved runner snapshots;
- step attempts, retries, rework loops, and event timeline;
- human-in-the-loop requests and assignments;
- structured outputs and check evidence;
- logs, diff, review comments, readiness status, and delivery actions;
- token totals, elapsed time, and budget triggers.

![Run graph with node-level execution state](/assets/screens/en/run-nodes.png)

Click any node to separate its latest attempt from older or superseded history.
After rework or a human takeover, downstream attempts, checks, and artifacts
turn stale until the workflow runs them again.

## Queue and admission

Clicking Launch does not mean the agent starts right away. MAIster queues
accepted work under global concurrency limits. A created Run may wait in
`Pending`, or an accepted request may wait before MAIster allocates a Run.
Workflow Runs and standalone platform-agent Runs draw from separate capacity
pools. Both manual and automatic launches first save a durable request; the
scheduler then prepares and binds an eligible request to a Run. Automatic
launches also require a current accepted `Ready` assessment and an enabled
automatic trigger.

Check the board and Run state before blaming a runner when a task waits. A
`Pending` item may be waiting for a free slot, a scheduled time, an unresolved
dependency, or another admission rule.

## Run states at a glance

- **Running**: the workflow drives execution and may pause for human input.
- **Needs input**: a human answer is pending. A
  [host-pressure pause](/operations/execution-hosts#when-the-host-pauses-work)
  carries a separate notice and can resume on its own once the server recovers.
- **Human working**: a named teammate has claimed the working copy for local
  edits.
- **Review**: execution finished and awaits human approval or delivery.
- **Done**: the delivery path completed.
- **Failed, Crashed, or Abandoned**: MAIster preserves all attempts and
  diagnostics without deleting the task or its other Runs.

Before delivering changes, verify that required evidence is fresh, blocking
checks pass, the diff matches the task, and open review comments are resolved.

## Next steps

- [Handle human-in-the-loop requests](/guides/human-in-the-loop).
- [Review, rework, or take over a Run](/guides/review-rework-and-takeover).
- [Compare several Runs](/evaluation/run-comparison).
- [Analyze costs and execution budgets](/operations/costs-and-budgets).
