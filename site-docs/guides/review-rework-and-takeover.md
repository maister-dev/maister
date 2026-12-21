---
title: "Review, rework, and human takeover"
description: "Inspect check outputs and diffs, leave line comments, send work back to an agent, edit in your working copy, and re-enter workflow validation."
---

MAIster keeps code review inside the Run that produced the changes. You can
inspect check outputs, comment on specific lines of the diff, send work back to
an agent, or claim the working copy for edits before sending it back through
validation.

## Prerequisites

- Project `member` access with permission to answer human requests.
- A workflow whose review node declares the decisions you intend to use.
- For manual takeover: access to the execution host and the Run's working copy.

## 1. Open the review request

![Human-in-the-loop request on a Run](/assets/screens/en/hitl-request.png)

Open the Inbox item or navigate to the Run page. Confirm the task, active step,
requested decision, criticality, and latest attempt. The built-in Inbox is the
primary MAIster surface. A personal assistant with granted token scopes can
also relay the same request to chat and send your decision back through the API
as an extra channel.

## 2. Inspect current evidence

![Review diff with file-level changes](/assets/screens/en/review-diff.png)

Read the current diff alongside test, lint, check, judge, and other declared
outputs. The provenance graph shows which node and attempt produced each item.
Required evidence must have `current` status; stale or superseded items cannot
clear review or merge gates.

Production artifacts and structured results serve distinct jobs. Open an
artifact to inspect its full body. Read a structured result for compact typed
decisions that downstream steps or evaluators consume.

## 3. Ask the agent before deciding

![Answer-only chat with the agent parked at review](/assets/screens/en/review-agent-chat.png)

Click **Ask the agent** if the diff or a check result needs an explanation.
Chat is available at an open human or form gate while MAIster can reach the
parked ACP session. Permission prompts hide chat because the agent is still
inside the tool call that owns the prompt turn.

Your question starts an answer-only turn. It does not approve the gate, resume
the workflow, or grant permission to edit code. MAIster instructs the session
to stay read-only, blocks write-tool requests, and compares the working copy
with a checkpoint after the answer. If the session edits any file, MAIster
restores the checkpoint and flags the reply.

MAIster may need to restore an idle session before your first question; the UI
displays the expected cache-creation cost before you send it. If you choose
**Rework** later, MAIster includes the completed question-and-answer transcript
with your review summary and open line comments.

## 4. Leave review threads

Attach a root comment to a concrete diff line and use replies to discuss it.
MAIster stores the original line anchor and labels each thread inline or
outdated against the current diff. Resolve a thread once the fix lands.

MAIster combines open threads with your review summary and passes them into the
workflow's declared rework variable. Resolved threads stay out of the rework
prompt. Approval can warn about open threads, while your review decision stays
in your control.

## 5A. Send work back to an agent

Choose **Rework**, write a concise summary, and pick an allowed re-entry target
if the workflow offers one. Before sending the rework request, MAIster previews
the feedback packet, workspace policy, and target agent conversation eligibility:

- **Keep workspace (`keep`)**: preserves current working-copy edits and
  continues the target node's previous conversation by default when eligible,
  unless the Flow locks `new_session`.
- **Rewind (`rewind-to-node-checkpoint`)**: restores the target node's
  pre-attempt checkpoint and defaults to a new conversation so the agent does
  not assume reverted edits still exist.
- **Full rework (`fresh-attempt`)**: offered only when the Flow explicitly
  lists `fresh-attempt` in `rework.workspacePolicies`. Discards changes since
  the last attempt of the target node, hides that node's prior attempt outputs
  from the new prompt context while keeping your rework comments, marks prior
  artifacts stale, and starts a new conversation.

When the target node has an eligible prior conversation (not context-exhausted
and supported by the runner) and the workspace policy is not `fresh-attempt`,
you can choose between continuing the previous conversation and starting a new
one whenever the Flow resolves to `resume` (or explicitly sets
`rework.allow_session_override: true` to unlock overriding a `new_session`
default). Destructive workspace policies require confirming the previewed state;
if the workspace or feedback changed concurrently, MAIster prompts you to
refresh the preview before continuing.

The target and all downstream node attempts, gates, results, and artifacts
become stale. The next agent attempt receives your summary and open review
threads through the configured `commentsVar`. Acceptance stays blocked until
required checks and outputs run again.

## 5B. Take over the worktree

Choose **Take over** (at a review gate) or **Take for rework** (on a `Review`,
`Failed`, or `Crashed` top-level project Flow Run) when editing the files
yourself is faster or safer than another agent turn. On a `Failed` or `Crashed`
Run, you can claim the worktree locally or push a handoff branch, fix the cause,
and then either **Restart** the anchor node (`ai_coding`, `cli`, or `check`) or
**Continue after** an `ai_coding` node to run only its gates and move forward.
Human rework claims do not consume `rework.maxLoops` budget.

1. Claim the Run. MAIster records you as owner and switches the status to
   **Human working**.
2. Open the existing working copy and branch returned by the claim. MAIster
   creates no new branch or pull request.
3. Make your edits on disk.
4. Commit every intended change. Returning refuses a dirty working copy or an
   empty commit range.
5. Return the work to MAIster.

MAIster records your returned commits and diff, marks the configured validation
re-entry path stale, and resumes the workflow at that validation node. Checks
run against your commits before a fresh review request opens. Execution returns
to the implementation node only if the workflow declared that path, keeping an
agent from overwriting human edits.

You can also claim a top-level workflow Run in **Review** for local rework if
its working copy is eligible. That path can fast-forward commits pushed from
another machine before validating the clean working copy and returning to the
workflow.

## 6. Approve and promote

![Promotion dialog after review](/assets/screens/en/promotion.png)

Approval completes the review decision; promotion runs as a separate action.
Before promoting, MAIster rechecks required evidence and repository state.
Depending on project policy, promotion opens a pull request or merges into the
local target branch and records the resulting commit set as evidence.

## Failure signals

| Signal | Resolution |
| --- | --- |
| Review action unavailable | Confirm the Run is at an open review request and your project role permits answering it. |
| Rework loop exhausted | Escalate through the workflow's declared human path or create a new plan; do not bypass the limit. |
| Takeover already claimed | Another teammate claimed ownership first. Coordinate inside the Run. |
| Dirty worktree on return | Commit intended changes or discard them before retrying return. |
| Empty return | Make and commit a change, or release the takeover without changes. |
| Evidence stale or missing | Rerun the producing node or gate; an old passing artifact cannot approve new code. |
| Pull request conflict | Use the project sync/reopen path. The scheduler may launch a bounded ACP resolver session. |

## Related guides

- [Human-in-the-loop requests](/guides/human-in-the-loop)
- [Review and promote](/guides/review-and-promote)
- [Structured results and Run context](/studio/structured-results-and-context)
