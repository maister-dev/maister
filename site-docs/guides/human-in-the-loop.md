---
title: "Handle human-in-the-loop requests"
description: "Answer permission prompts, forms, reviews, and takeover requests, watch a live Run, and stop or restart a step without losing context."
---

MAIster pauses whenever a workflow declares a human gate or a live agent session
asks for a decision. Your **Inbox** collects every open request across your
projects.

## Permission requests

Check the requested action, target resource, and Run context, then click
**Allow** or **Deny**. MAIster returns your choice to the same live ACP session.
Denial counts as a recorded outcome that the agent or workflow must handle.

## Saved answers and pending delivery

MAIster can save your answer before the agent receives it. The status **Answer
saved: delivery pending** displays your choice and locks new submissions. Click
**Retry delivery** when offered to resend that saved answer. After a conflict,
refresh the card to see the winning decision if another tab or teammate answered
first.

A pending resume means delivery is still in flight, not that your choice failed.
If delivery is unavailable, retry with the same saved answer. Under server event
backpressure, MAIster holds your saved answer until delivery resumes. If the
session ended before delivery, wait for the Run to reconcile and use **Recover**
when offered; recovery may ask for the same permission again. If the live
session no longer expects that request, the Run has moved past it and MAIster
cannot resend the old choice. Save the error code and diagnostic details when
asking for help.

During a long wait, MAIster may checkpoint the session and restore it once you
answer. `MAISTER_PERMISSION_MAX_HOURS` sets the execution host's hard cap on
permission waits (default 24 hours). Reaching that limit parks the session
without approving or denying the requested action.

## Questions addressed to you before launch

A teammate can send you a task-bound clarification through the
[personal librarian](/guides/personal-librarian) before execution starts. Open
it in your Inbox or decisions queue and answer on the task as the named
recipient. A blocking question holds launch until resolved; answering supplies
context and leaves launching as a separate step. See
[clarify before launch](/product-tour/tasks-and-runs#clarify-before-launch).

## Form requests

Fill in the fields defined by the workflow and submit once the values are right.
MAIster validates required fields and schema errors before submission and saves
your structured response as a Run artifact.

## Human reviews

Inspect the diff and current check results. Accept the result or request rework
with concrete comments. MAIster feeds your rework comments into the next attempt
and preserves them in Run history.

At a human or form gate with a retained agent session, you can ask the agent to
explain its work before deciding. Gate chat talks to that parked session while
keeping the request open. Submit your gate decision once you are ready to move
on.

## Consensus decisions

A consensus request separates complete drafts, partial drafts with retained
text, and unavailable drafts. Check the failure cause before picking a partial
draft; unavailable options stay disabled. Technical verifier failures appear
apart from substantive disagreements. Bounded excerpts link to full draft or
debate artifacts whenever your permissions allow access.

## Manual takeover

Take over a Run when a person needs to finish edits in the isolated working
copy. MAIster preserves Run ownership and workspace identity. After editing,
return to the Run, refresh the review context, and pass all required checks
before delivering the branch.

## Watch a live Run and interrupt a step

The Run page streams the active step's agent transcript beside the timeline and
check results. The connection pill reports `live` or `reconnecting`. If
something goes off track, you do not have to wait for the step to finish.

Click **Stop current step** in the active step's header, or use the same button
in the Run summary if the step has no card. That action pauses a live agent step
mid-turn (`agent`, `judge`, and `orchestrator` nodes; `command` and `check`
nodes finish on their own) and opens a human request with four options:

- **Resume as-is**: continues the interrupted turn.
- **Restart this node**: runs the step again. You can append a correction to the
  restarted step's prompt, and workspace policy determines whether MAIster keeps
  the working tree as is, rewinds it to the step's checkpoint, or starts from a
  clean tree.
- **Restart from an earlier node**: restarts from a step that ran earlier in the
  same Run; every downstream step becomes stale and runs again.
- **Stop run**: ends the Run at this step. MAIster keeps the working copy for
  inspection, closes the agent session, and prevents resuming from here.

Rewinding or resetting the working copy deletes uncommitted files, and stopping
is final, so MAIster asks you to confirm those choices. Operator restarts do not
count against the workflow's own rework limit; the instance setting
`MAISTER_MAX_OPERATOR_RESTARTS` caps them per Run.

The Run's **Stop** button ends a live Run without pausing a step first: MAIster
closes the agent session and leaves the working copy available for inspection.

To steer a running scratch dialog without stopping it, read
[Message a running agent](/guides/message-a-running-agent). Step interrupt stays
the control for pausing or restarting a workflow node.

## Steps paused by the execution host

A host-pressure notice means event delivery exhausted a server budget. **Resume
as-is** is the default choice, and MAIster attempts automatic continuation once
the host can accept work again. Stop and restart remain manual decisions.
Automatic continuation applies to host-pressure pauses; ordinary permission and
review requests still wait for a person. See
[host pauses](/operations/execution-hosts#when-the-host-pauses-work).

## Safety rules

Leave the parent repository untouched while a Run owns its working copy. Approve
an action after resolving the underlying decision, and confirm that subsequent
checks match the resulting code state.

## Questions from a running Flow agent

A workflow agent can ask a question with suggested options or a free-text reply.
Once MAIster checkpoints its session, open the question in your Inbox or on the
Run page; both views show the same assignment. Submit one answer. The Run may
mark your answer accepted while the supervisor restores the waiting step. Watch
the Run page for delivery confirmation and the next step's output. Other active
steps keep running while the question stays open.
