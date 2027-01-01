---
title: "Run history and Run workspace"
description: "Find any execution attempt, read its workflow graph and step results, inspect checks and files, and take the right next action."
---

MAIster saves each execution attempt as its own Run. The sidebar rail tracks
active work, while the Run ledger keeps finished, failed, scheduled, and
scratch attempts.

Each row in the sidebar rail shows what that Run is doing or why it needs
attention: executing, waiting on an external condition or child runs, awaiting
human input or review, or under local takeover. It also keeps the latest failed
or crashed attempt of any open task visible. Finished and abandoned Runs,
older failed attempts replaced by a newer retry, and failed attempts of closed
tasks leave the rail. They stay searchable in the Run ledger, on the task's
history list, and in the project's **Runs and working copies** strip.

## Find a Run

![Run history with filters](/assets/screens/en/runs-history.png)

Click **Active workspaces → See all** or visit `/runs`. Filter the ledger by
project, state, trigger source, agent profile, and date range. Filters stay in
the URL so you can copy the link and share the same view with a teammate.

Each row shows the task or Run ID, project, state, trigger source, start time,
total duration, active execution time, agent profile, and token total.
Timestamps follow your browser time zone. Workflow and platform-agent rows open
`/runs/{runId}`; scratch rows open `/scratch-runs/{runId}`.

**Duration** measures wall-clock time from start to finish. **Execution** counts
only active work by agents and automated steps, leaving out queueing, external
waits, human responses, and idle checkpoints, and counting parallel branches
once. Click the button beside **Execution** to open the breakdown. A value
marked `≈` means an interval was still open when the Run ended; `-` means no
execution timing was recorded.

For one specific task, the task page offers a focused list of all Runs created
for that task. Retrying adds a new attempt while keeping earlier versions,
costs, checks, and decisions intact.

## Read the Run page

![Run workspace with graph and current result](/assets/screens/en/run-workbench.png)

Start at the header and outcome summary:

- task title, project, branch, status, active node, and workflow name;
- pinned package and workflow version;
- agent profile and model snapshots for each session that ran;
- duration, execution time, token totals, and recorded cost.

The graph traces the path taken through the workflow. Click any node to view
its attempts, rendered prompt, structured output, generated files, checks, and
outgoing transition. Rework loops can produce several attempts for the same
node; MAIster keeps older attempts and marks superseded outputs as stale.

While a Run sits in `Waiting`, the wait node shows the condition it expects and
its deadline. The Run retains its Git working copy while freeing its execution
slot. Open the wait card to inspect received signals and
[operator actions](/guides/flow-waits-and-ci#operate-a-wait).

![Selected node and its execution state](/assets/screens/en/run-nodes.png)

MAIster separates recorded prompts from template previews. A template preview
for an old attempt does not prove what went to the model. Standalone agent
transcripts show sent initial, resume, rework, and follow-up messages beside
the responses; steered messages appear in the same conversation. Open the full
artifact whenever a node or consensus card shows only a preview excerpt.

Click **Changes** in the header to jump to the diff. Expand the graph to full
screen for wide workflows, and press Escape to return to the selected node.
Long messages in the transcript expand through **Show full message**.
Choose **Compact** to read the conversation with routine tool activity folded.
Questions that need an answer and failed operations remain visible. Choose
**Detailed** to inspect individual tool calls and their results.

In **Changes** on an addressed Run, choose an image and open **Compare before
and after**. Both sides use the same workspace revision. You can switch between
fit and actual size. If the workspace changes during review, refresh the
changes list and reopen the comparison. In the results panel, open a supported
published image or HTML artifact to preview it or download the original.

Open **Files and media** in the evidence view or the Scratch Product
workspace to see published files. Choose a baseline to compare two images.
For JSON, CSV and TSV, switch between the structured view and **Raw**.
PDF pages are available when the instance has an isolated renderer. In an
active review or your own project Scratch conversation, select an image and
use **Add image feedback** to mark a point or rectangle. Saved comments stay
with the exact image you reviewed.

Open **Web previews** under **Files and media** to inspect a published HTML
bundle. Static bundles display verified local images. An interactive report
opens in the pane or in a new tab when the instance has an isolated preview
host. If a view expires, reopen the report from the Run.

In **Live application**, a project operator can start and stop an approved
application. With repository read access, open a ready preview, pick a
viewport, and navigate its paths. If the frame changes before an action is
applied, check the updated view and try the action again.
In your Scratch conversation, capture the displayed frame and check it
before adding it to the unsent draft. After sending, reopen the screenshot
from the message.

When your instance enables file answers, an agent’s question can show an
attachment alongside the decision. Open the attachment, select an answer,
then choose, drop or paste the requested file and submit. Return to the same
question to check delivery and the retained evidence.

## Check execution isolation evidence

When available to you, **Execution isolation** appears in **Overview** in the
Run inspector. **Requested** records the protection the Run asked for.
**Applied and verified** confirms the recorded protection on the assigned
host. **Protection unavailable** and **Unverified** describe missing
protection or proof. **Legacy execution** identifies the separate execution
class. Check the recorded OS, workspace access, and corrective action when
shown. A scope held pending proof is still awaiting confirmation that its
isolated environment has stopped.

## Read context usage and compaction

On the Run page or inside the inspector, open the context meter for the
selected agent session or node attempt. Scratch sessions and Flow Studio
dialogs show the same meter. It displays tokens in use against the context
window reported by the agent adapter. **Not reported** means no sample has
arrived yet; a resumed process waits for its next reading.

When an adapter compacts the conversation, a compaction marker appears in the
transcript showing the outcome and, when supplied, a summary plus before/after
token counts. After compaction finishes, the meter waits for the next sample.
If the reported window size looks off, check
[runner settings](/administration/runners-and-models#context-window-and-compaction).

If a scratch turn stops with `context_exhausted`, open a fresh scratch session
and check any queued instructions in the old chat before carrying them over.
For `max_output_tokens`, read the partial reply and ask for a smaller step in
the same chat.

## Inspect a delegated child Run

Click a child entry in the Run tree or inspector to open a read-only peek panel
beside the main Run. Its status, conversation or workflow progress, and public
result update live while the parent stays open. Execution status and public
result availability are independent: a finished child Run can still lack a
valid public result.

Navigate across parent, sibling, and child Runs with the tree and **Previous
selection** inside the same panel while keeping the main Run anchored. The URL
records the selected child and tab, so browser Back and Forward work as
expected.

Closing the peek panel restores the parent view, scroll position, inspector
state, and unsent draft, returning focus to the child row. On narrow screens,
peek opens as a modal sheet that closes on Escape. The personal librarian hides
while peek is open, keeping its draft; on a narrow screen, reopen it when you
need it again.

Click **Open full Run** to message an eligible agent, answer a human prompt,
review, deliver, or run lifecycle controls. Peek is read-only and follows your
project permissions and data retention rules.

## Understand why a Run ended

Failed, crashed, and abandoned Runs display a recorded terminal reason whenever
one is available. It distinguishes an operator stop, an agent process crash, a
dropped turn or event stream, a budget or duration limit, and a missing working
copy. Older Runs may lack extra detail; a terminal status by itself does not
name the root cause.

Read the terminal reason alongside the failed node attempt and saved files
before choosing Recover, relaunch, or review. A result that could not be
applied safely is a failure to investigate, not confirmation that the agent
finished cleanly. Host-pressure pauses display their own notice and follow
[dedicated continuation rules](/operations/execution-hosts#when-the-host-pauses-work).

### Retry a failed Flow step

When a project workflow ends in **Failed** and its working copy is still
present, select the failed attempt and look for **Restart this node**. Keep the
current files to build on partial work. To roll back to the state before that
attempt, inspect the checkpoint preview and confirm the restore. MAIster saves
your current files into a Git rescue snapshot first. If files changed after the
preview opened, review the preview again before confirming. The retry runs
inside the same Run, and an agent step opens a fresh ACP session.

## Open code, checks, and history

The lower workbench offers four views:

| View | What you do there |
| --- | --- |
| Files | Read Git-tracked files in the Run working copy. |
| Diff | Review changes for the whole Run, the active review, or the latest node. |
| Results and checks | Inspect check verdicts, retained outputs (even after failure), and every blocker affecting readiness. Previews show up to 64 KiB with a link to the full file. **Provenance graph** traces each output back to its node attempt. |
| Timeline | Follow state transitions, human decisions, retries, interrupts, and delivery events in order. |

Very large diffs may render some files as plain text once syntax highlighting
reaches its limit; all changed lines remain readable.

The right inspector surfaces actions valid for the Run's current state: answer
a human request, recover a failed attempt, interrupt a node, claim the working
copy, request rework, export a branch, or deliver changes. MAIster checks your
project permissions and current Run state again on submission.

## History after workspace removal

Removing an eligible working copy leaves the Run and its recorded history
intact. Runtime files follow retention rules, and MAIster flags any missing or
expired artifact. Live file browsing and working-copy diffs require an active
working copy.

For an eligible project agent, **Discuss this Run** opens a
[private conversation](/guides/project-agent-conversations) using retained
evidence. You can check a recorded decision without restoring the working copy.

The [Git panel](/guides/run-git) offers **Reattach** whenever a local branch,
published branch, or archive ref can rebuild the working copy. Reattaching
restores files without restarting the agent. Failed working copies also carry a
cleanup countdown and save a rescue copy before scheduled removal.

## Compare attempts

The task page tells you what happened in each attempt. Open an
[Evaluation Study](/evaluation/run-comparison) when you need a recorded
comparison across workflow versions, coding agents, models, methods, quality
scores, and cost.

## Related pages

- [Board, tasks, and Runs](/product-tour/tasks-and-runs)
- [Review, rework, and human takeover](/guides/review-rework-and-takeover)
- [Observatory, Run costs, and budgets](/operations/costs-and-budgets)
