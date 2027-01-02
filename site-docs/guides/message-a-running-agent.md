---
title: "Message a running agent"
description: "Send corrections to a project scratch dialog, understand steering and queue states, and address persistent child agents."
---

While an agent works in a project scratch Run, you can send a correction mid-run.
MAIster saves the message at once and either steers the active turn or queues it
for a later turn. Reloading the page keeps queued messages intact.

To ask why a project agent made a decision on a past Run, open a
[private conversation with that agent](/guides/project-agent-conversations).
Your question stays separate from the running session.

## Send a correction in a scratch dialog

1. Open the project's scratch Run and verify its status is **Running**.
2. Enter your instruction in the message composer and send it.
3. Check the delivery label in the transcript and read the agent's reply.

| Label | Meaning |
| --- | --- |
| Steered | MAIster sends the instruction through the active turn's steering path. While delivery reconciles, the label can change to **Queued**. |
| Queued | The server saved the instruction for a later turn. Answers to an open Structured Ask take priority over ordinary follow-ups. |
| Not sent | The dialog ended before MAIster dispatched the queued instruction. |

For a remote project, the host that started the scratch dialog also delivers
the message and its attachments. If the host or the active adapter session
cannot steer that message, MAIster queues it. After reconnecting, check the
delivery label before sending another copy.

**Steered** means the session accepted the message. A tool call already in
progress can still finish. Check the transcript and resulting files to see
how the agent applied your correction.

The scratch composer rejects messages during initial setup, during an open
permission prompt, and after the dialog ends. Answer permission prompts through
[human-in-the-loop controls](/guides/human-in-the-loop). Flow Studio and
evaluator assistants accept their next message after their current turn
finishes.

## Recover queued work

If a scratch dialog crashes, **Recover** keeps earlier queued messages and
appends the recovery message after them. If a web restart or a retryable
admission failure leaves messages queued, the server retries the oldest message
once the dialog and host session are ready. A **Queued** receipt confirms the
server saved your message; wait for dispatch and avoid resending it. Stopping,
finishing, or failing a dialog marks undelivered queued rows as **Not sent**.

**Recover** admits a crashed dialog and leaves live or idle Runs untouched. If a
session vanished while the Run still shows as live, wait for reconciliation to
classify it first. For **NeedsInputIdle**, answer the pending request to resume
the saved session; continuation may wait for a free slot or for the execution
host to return.

After a host or session failure, recovery can deliver an instruction a second
time. Check the transcript before resending instructions that cause external
side effects.

The [personal librarian](/guides/personal-librarian) can send an operator
message to an eligible scratch or persistent agent Run using your project
permissions. Check its operation receipt to verify delivery. That path operates
apart from the coordinator token interface below.

## Message a persistent child agent

If you inspect a child through
[Run peek](/product-tour/run-history-and-workbench#inspect-a-delegated-child-run),
click **Open full Run** before sending a message or answering a human request.
Peek is read-only and keeps your parent Run view and unsent draft intact.

A coordinator using the external API or MCP `run_message` addresses its own
persistent agent child with one of `addressableKey` or `childRunId` (never
both; `childRunId` must be a UUID). Set `mode: "steer"` to target the running
turn; `mode: "queue"` is the default. The response `delivery` field returns
`steered` or `queued`. Reuse `requestKey` on retries of the same message.

This operation requires the coordinator's run-bound token with `runs:delegate`
authority. Workflow children expose no addressable agent session for
`run_message`. To gather results, `run_collect` accepts one of `childRunId` or
`all: true`; collecting results sends no message to the agent.

## Clarify work with an active specialist

A specialist who delegated an assignment can call `run_message` with the exact
`childRunId`, `mode: "steer"`, and a `requestKey`. The child must be in an
active turn on a session that supports steering. `messageState: "applied"`
confirms delivery. A refused message starts no new turn. If delivery is
uncertain, call again with the same `requestKey` and prompt to check the
outcome.

## Request rework on a completed specialist result

Collect the result with `run_collect`. For result-only specialist work, pass the
returned work and result revisions into `run_rework`, along with the exact child
Run, your rework instructions, and a stable `requestKey`. The specialist
receives a new Run under the same logical work while the original result stays
available for inspection. Repeat the call with the same `requestKey` and
instructions to check an uncertain request.

An authorized reviewer can accept or reject a collected child result through the
assignment API. Acceptance links the original result and findings in the working
context. Rejection records the reviewer's reason while keeping the original
result available. The assignment stays open until a final decision.

For result-only assignments, a valid result from the completed root Run readies
the assignment for acceptance. An authorized reviewer can accept that exact root
result through the assignment API to complete the assignment.

## Related guides

- [Human-in-the-loop requests](/guides/human-in-the-loop)
- [Recursive Agent Harness](/concepts/recursive-agent-harness)
- [Configure runners and models](/administration/runners-and-models)
