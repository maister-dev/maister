---
title: "Work with your personal librarian"
description: "Find work, create and launch tasks, request teammate clarifications, follow results, and control your personal conversation and memory."
---

Your personal librarian assists you across every MAIster project you can access. In one persistent conversation, you search for work, turn an idea into a task, request execution, and follow the outcome. The librarian works through MAIster records and tools; coding agents write code inside the Runs it helps you launch.

## Prerequisites

- An active MAIster account.
- An administrator has [enabled the librarian and chosen an eligible runner](/administration/runners-and-models#configure-the-personal-librarian).
- Access to the projects you ask about. Project viewers can read; creating or modifying tasks requires matching project permissions.

The librarian uses its own conversation and runner configuration. You do not attach it as a project agent, and its history stays separate from scratch sessions and Flow Studio assistant dialogs.

## Open the conversation and choose context

Click **Librarian** in the top bar. The panel stays open as you move across screens; on narrow screens it opens over the page. Choose **Expand for reading** to give long replies more width. `Cmd/Ctrl+K` continues to open the scratch launcher.

Start with a question such as "Which tasks need my decision?" or name a project and task key. Choose **Attach this page** on a supported project, task, or Run page to set the subject. Check the subject chip before sending: moving to another page does not retarget a queued message or confirmation card.

Messages you send while the librarian is replying wait in a server-side queue. Choose **Withdraw** to cancel a message while it stays queued. Closing the panel does not stop an active reply or launched work. Choose **Stop response** to stop the librarian's current reply; stop a launched Run on that Run's own page.

When a question requests a file, you can pick, drop, or paste one and submit
it with your decision. Wait for the upload to finish before submitting. You
can reopen attachments in the answer while you have access to their sources.

## Answer a private question

When the librarian needs your input, a question appears inside the conversation. Pick a suggested reply or type your own, then choose **Send answer**. You can close the panel and return to the same question later.

Answer the open question or choose **Stop response** before sending a new message. **Answer queued** confirms that MAIster saved your reply. **Answer delivered** appears once the librarian finishes the continuation. If a continuation fails and delivery stays unconfirmed, the conversation continues to show your saved answer. Resetting context closes open questions and cancels answers still awaiting delivery.

Some questions open as a Structured Ask. Fill the fields in the message or choose
**Accept recommendations** to fill fields you have left untouched. You can add
a note before submitting. The browser retains your draft while you move between
pages. After acceptance, expand the summary to inspect the saved answers and note.

## Turn a request into work

State the outcome you want and whether execution should begin:

| Request | Expected behavior |
| --- | --- |
| "Create a task to add CSV export in the billing project. Do not launch it." | A Backlog task with no launch intent. |
| "Send that task to triage, but do not execute it." | A triage request without automatic launch. Needs a configured project triager for a verdict. |
| "Triage this task and launch it when ready." | Triage with launch intent; readiness and admission checks still apply. |
| "Launch BILL-12 with the export Flow." | A launch attempt using the chosen Flow; check the receipt for the Run, queue status, or refusal reason. |

Before creating a task, the librarian checks for duplicate tasks. It can structure a task into context, goal, acceptance criteria, constraints, out-of-scope work, links, and open questions. You can accept a revised statement only while the task stays in **Backlog**. Review the proposed diff before accepting; if someone edited the task elsewhere, request a fresh proposal.

For active scratch sessions or persistent agent Runs, ask the librarian to pass your correction to the agent. For Flow Runs, use the Run's interrupt or rework controls. Read [message delivery](/guides/message-a-running-agent) for details.

**Recent operations** displays the result of each action. **In progress** or **Outcome uncertain** does not prove failure: inspect the linked task or Run before asking for another copy. Inside a batch, some items can succeed while others receive a refusal.

### Select private files for a task

Name the project or task and the image position, for example “Attach the second image to BILL-42”. You can also select a file you submitted in an enabled private question. Check the file names, types, sizes and project audience before confirming a changed choice. The selection stays private. Project copying is pending, so keep the draft until publication is available.

## Ask a teammate before execution

For a Backlog task, name the teammate, the exact question, and whether an answer blocks launch. Example: "Ask Maria on BILL-12 whether CSV should include archived invoices. Make this a blocking yes/no question." The recipient must be an active project member allowed to answer.

MAIster places the question in the recipient's Inbox, decisions queue, and task page. An open blocking clarification holds launch. Only the addressed person can answer; the librarian cannot answer on their behalf. The answer appears on the task and returns to your conversation while you retain project access. An answer does not launch work or accept a new task statement on its own. Read [task clarifications](/product-tour/tasks-and-runs#clarify-before-launch).

## Review decisions and follow results

Actions reserved for humans (permission prompts, review decisions, promotion, and workbench discard) require your action in the UI. When a confirmation card appears, check its target, proposed answer or promotion details, and expiry before accepting. Expired cards or cards whose target changed need a new proposal. Standard access and readiness checks still run.

**Related work** links to tasks and Runs with their current status. Linked work can send update cards when it reaches review, asks for input, finishes, fails, or receives a clarification answer. Choose **Explain** for a read-only explanation; an update starts no follow-up action on its own. A finished or merged Run does not prove deployment.

## Ask about knowledge and agent notes

Ask the librarian to look up a knowledge record or search an agent's notes. It shows sources you have permission to read right now. In **Explain** mode it performs read-only lookups.

For an edit, check the target and proposed content on the confirmation card. Confirming a vault edit requires your current editing rights. Confirming a knowledge proposal submits it for review.

## Control memory and history

Tell the librarian to remember a preference, goal, commitment, or fact. Inferred memories appear as suggestions for you to accept. Open **Memory** to add, edit, or forget items, pick general or project scope, and choose whether the next conversation segment loads memory. Replies identify the saved memories they used. Personal memory stays separate from Project Brain and project-agent memory.

| Control | Effect |
| --- | --- |
| Reset context | Starts a new segment after in-flight librarian operations settle; withdraws queued messages and clears pending cards. Saved memory and task work remain. |
| Forget a memory | Removes that item from future context. A reply already running can still use its earlier snapshot. |
| Clear history | Shows a deletion preview, then removes personal messages, summaries, snapshots, and cards. Tasks, saved memory, and operation records remain. Sending waits until cleanup finishes. |

After a reset, MAIster excludes earlier segments until you ask the librarian to search earlier conversation history. To remove saved memories alongside history, forget those items in **Memory**.

## Organize My Memory

Open **Memory & Knowledge → My Memory** to search and organize your own pages. Use folders, tags, wikilinks and backlinks to navigate them. A page associated with a project stays private. Use **Personal memory language** to set the language of new generated personal drafts independently of the project's knowledge language.

## Privacy and failure signals

Your conversation and personal memory belong to your account. Other users, including administrators, cannot browse them through the librarian interface. Task statements, comments, and clarification answers are project records visible to members with project read access. Ask the librarian to publish an excerpt when you want to share chat content on a task.

MAIster checks project permissions at use time. Losing access can make earlier librarian replies or linked items unavailable while your own messages stay visible. The librarian's tool surface excludes shell, filesystem, and web access, and it cannot bypass a refused project action.

If sending is disabled, check the displayed reason: administrator disabled the feature, missing or unready runner, active context reset, or daily limit reached. History stays readable while the librarian is disabled. A failed reply does not undo completed task operations; inspect **Recent operations** before trying again.

## Action history (planned)

Action history keeps completed actions and linked tasks reachable after a context reset. Confirmations and operations with uncertain outcomes stay visible in the attention cue.

## Relay a task clarification to a personal assistant

Keep the private Librarian conversation in MAIster. Give the assistant a
global personal token. It can discover an addressed question with `hitl_inbox` and `hitl:inbox:read`. Use
`clarification_list` with `tasks:read` to check the project, task and recipient.
Have the recipient approve the exact answer before `clarification_answer`
with `hitl:respond:human`. Keep the original key on retry. Check whether the
blocking question closed before requesting a launch.

Use [the Human request guide](/administration/mcp-and-secrets) for Run decisions
and file answers. Answering a file field leaves private task file selection
and publication as separate actions.

## Related guides

- [Configure runners and librarian limits](/administration/runners-and-models#configure-the-personal-librarian)
- [Tasks, statements, and clarifications](/product-tour/tasks-and-runs)
- [Human-in-the-loop decisions](/guides/human-in-the-loop)
