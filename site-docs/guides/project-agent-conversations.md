---
title: "Talk to a project agent"
description: "Ask about an exact Run, check the sources behind an answer, and decide what the agent should remember for future tasks."
---

Suppose a reviewer asks why the agent skipped a release check on MAI-42.
Open the attempt the reviewer saw and ask the agent in MAIster. You can
follow up in the same private conversation, even after the working copy
has been removed.

## Before you start

- Open **Project → Agents** and select the agent. Board access lets you
  browse the work history you’re allowed to see.
- To ask a question, you need permission to read repository files and
  launch Runs. The project needs an enabled code delivery agent that
  supports manual sessions without a Flow or required external MCP servers.
- Sending a question requires a
  [Linux supervisor with verified Claude isolation](/operations/execution-hosts#private-project-agent-conversations-on-linux).
  You can inspect past work without this setup.

## Find the right attempt

1. Open **Work → Tasks** and search for the task key or title. A task can
   appear here before the agent starts work.
2. Click **Show details**. Check whether the agent ran the primary attempt
   or helped another agent. The current assignee can differ from the agent
   that delivered the accepted result.
3. Find the attempt by number and open **Discuss this Run**. If the task
   went back for corrections, choose the attempt that prompted the review.
   You can also start from the finished Run itself.

For other questions, start where the relevant information lives.

| What you want to ask | Where to start |
| --- | --- |
| “How would you plan a release?” | **Conversations → New conversation** on the agent page. You can keep separate conversations with the same agent. |
| “What’s missing from the acceptance criteria?” | **Discuss this task** on the task page. This uses the current task, even before the first attempt. |
| “Which part of this checklist is out of date?” | Open a note in **Memory**, choose the current version or one from **Revision history**, then click **Discuss this revision**. |
| “Did reviewers flag this on other tasks?” | Choose **Compare work** in **Work → Tasks**. Set the time range, select finished Runs, and confirm the selection. Only those Runs enter the comparison. |

## Ask and check the answer

1. Look for **Only you**. Ask “Was the release check required on this
   attempt? Show me the instructions, check results, and any recorded
   reason for skipping it.”
2. Click **Preview question**. Check the agent and sources. For a past Run,
   compare its instructions, runner, and model with the current ones.
   **Unknown** means MAIster cannot verify the comparison.
3. Click **Send question**. The question can wait for a free slot.
   The agent uses the selected context in read-only mode. The original
   Run stays closed and the task stays as it was.
4. Check **Recorded facts** and **Recorded reasons**. Open a citation,
   then **Open exact source** where available. If the check is missing and
   no reason was recorded, treat any explanation under **Retrospective
   interpretation** as a possibility. Look under **Missing evidence** for
   gaps.
5. Use **Follow-up question** to ask for more detail. To return later,
   search **Conversations**. For an archived conversation, choose
   **Archived** and click **Reopen**.

A private question leaves task comments, pending requests, and delivery
unchanged. To [answer a pending request](/guides/human-in-the-loop) or
[return work for corrections](/guides/review-and-promote), open the
corresponding task or Run.

## Decide what to keep

- **One exception.** For a question about one task or Run, select
  **Only for this task** before previewing. To reuse the exception in a
  follow-up about that task, select it again. It stays in the private
  conversation.
- **A lesson for future tasks.** Check the agent’s **Memory** for an
  existing note. With project settings access, choose **Propose an
  improvement** after a reply. For example, propose adding “Check the
  release manifest before deploying” to `deployment.md`.
  [Review the change and check for later use](/concepts/project-brain-and-agents#review-a-lesson-from-a-private-conversation).
- **A change to the agent’s instructions.** Review the full replacement
  or restore the [package instructions](/administration/project-platform-agents#change-the-project-prompt-and-mcp-servers).
  **Apply project instructions** changes future Runs of this agent in this
  project. Earlier Runs and the package keep their original instructions.

## When a question cannot proceed

| What you see | What to do |
| --- | --- |
| The preview expired or the context changed | Preview again and check the sources before sending. If the selection is too large, choose fewer Runs. |
| The connection dropped during submission | Use **Check submission** with the original question before sending a new one. |
| The conversation is full | Start a new conversation after 64 turns. |
| A source or conversation is unavailable | Access is checked again when you return. A missing revision or a change in permissions can limit what you can reopen. |
| The agent was detached | You can still read permitted history. Attaching the agent again keeps the previous conversations separate. |
