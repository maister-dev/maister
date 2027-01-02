# Project agent conversations

- **Type:** screen with a contextual question panel.
- **Status:** Implemented (ADR-258). Sending a question requires a qualified execution host.
- **Route:** `/projects/{slug}/agents/{agentId}/conversations/{conversationId}`.
- **Sources:** [Thread list](../../../web/components/agents/agent-conversations.tsx), [discussion](../../../web/components/agents/agent-conversation.tsx) and [review](../../../web/components/agents/agent-conversation-changes.tsx).

## JTBD

When I need to understand a past decision, I want to ask the agent about
the exact attempt and inspect the supporting evidence so I can judge
whether a change would help future work.

## Roles & capabilities

The server checks the current account, project action, thread owner and
source permissions on every visit and update.

| Reader | Visible actions |
| --- | --- |
| Project viewer with `readBoard` only | Browse permitted [Work metadata](project-agent-history.md). No conversation summaries or content. |
| Initiating project member, admin or owner with `readRepoFiles` | Inspect their own authorized history and sources. Archive or reopen an idle discussion. |
| Initiator with `launchRun` and an eligible attachment | Preview and send an authorized question. Stopping an active turn requires `recoverRun`. |
| Initiator with `editSettings` | Submit reviewed changes subject to the destination's permissions. |
| Other users, including global admins and reviewers | No access to another user's discussion. Native reviewers can inspect the authorized export at its destination. |

## Navigation

[Agent details](project-agent-history.md) opens **Work** or **Conversations**.
The contextual panel keeps its entry point when expanded into the full page.
Reopen an existing receipt from the exact attempt or a private deep link.
The thread list offers search, archived discussions and **New conversation**.
Restore the submitted search and its cursor together for the same viewer,
project and agent in that browser history entry. Keep both out of the URL
and forget the search when the viewer changes or access is refused. Fetch
results again with current permissions.

The originating surface selects the initial scope. Only an explicit send starts work.

```mermaid
flowchart LR
    Work["Work or Run header"] --> Preview["Preview question"]
    Task["Task"] --> Preview
    Memory["Memory revision"] --> Preview
    Agent["Agent"] --> Preview
    Preview -->|Send| Thread["Private discussion"]
    Thread --> Sources["Exact source"]
    Sources -->|Back| Thread
    Thread -->|Propose change| Review["Review diff and audience"]
```

Open the [task](task-detail.md), [Run](../runs/run-inspector.md) or
[recorded decision](../task-lesson-evidence.md) from **Sources** at the
specified revision. When an exact source is unavailable, show the gap
without substituting a newer version. Back restores the message and
citation focus, then the original selection and page.

## Layout & regions

1. Show **Only you**, the agent, live stream liveness, and attachment state in
   the header; a former attachment carries a read-only label. Distinguish the
   current configured runner and model from those used in the selected Run(s)
   in the **Preview question** panel and each turn's **Context** disclosure.
2. Show the question, selected references, visible limitations
   and applicable restrictions. Preview the question before sending.
   Compare the definition, instructions, runner and model for each selected
   Run. Label missing evidence as unknown. After an uncertain send, reopen
   the same composer to recover the original request or explicitly discard
   it. Do not show previously previewed evidence during recovery.
   Offer a smaller selection when evidence exceeds the budget.
   **Compare work** shows the time window, included attempts and permitted
   exclusions. The user confirms partial scope explicitly.
3. Load all turns of the thread (up to the 64-turn cap) in chronological
   order, keeping the reading position stable across live refreshes.
   Group the validated answer into facts, recorded reasons, interpretation,
   missing evidence and suggestions. Keep sources next to claims. Label
   memory evidence as available, injected, consulted or applied only where
   substantiated. Surface conflicting reviews.
4. Distinguish a follow-up from a new discussion.
   For a single task or one of its Runs, choose **Only for this task**
   before sending a one-time exception. Changing the choice requires a
   new preview. The private reply keeps the label and links to the task
   when authorized. It offers no reusable suggestion or improvement action.
   A follow-up starts unmarked. Only another explicitly marked question
   about the same task may use that exception. Dismissing a draft simply
   discards it.
   **Propose an improvement** opens a private editor with the base revision,
   rationale, transferable sources and audience. Leave durable actions
   unselected. Link the resulting receipt to the native vault review,
   [project instructions](project-settings-agents.md) or
   [Project Brain](project-brain.md).

   On a completed reply, select transferable evidence, describe the change
   and give a rationale. Only references marked `transferable` are selectable.
   The original turn still lets the owner inspect unavailable evidence and
   its limitations. Exact source links in the editor and preview open in a
   separate tab to preserve the draft. Preview the exact audience and diff. A memory
   proposal waits for vault review. An instruction confirmation applies the
   reviewed replacement or reset to the project attachment. Promotion
   requires an already approved note revision and a separate destination
   decision. Display the destination ID and actual state. On a stale preview
   preserve the draft and require the user to compare it again. When a
   confirmation outcome is unknown, retain its proof, key and reviewed
   form across dismissal. A stale retry restores the form for comparison
   with the latest authorized version.

## States

The panel shows admission and execution separately from answer availability.

```mermaid
stateDiagram-v2
    [*] --> Draft
    Draft --> Preview
    Preview --> Draft: Settings changed or preview expired
    Preview --> Queued: Send accepted
    Queued --> Running
    Queued --> Settling: Queue expired
    Queued --> Stopping: Stop
    Running --> Stopping: Stop or time limit
    Running --> Settling: Execution ended
    Stopping --> Settling: Stop confirmed
    Settling --> Reconciling: Uncertain effect
    Reconciling --> Settling: Receipt verified
    Settling --> Idle: Released
    Idle --> Draft: Follow up or retry
    Idle --> Archived: Archive
    Archived --> Idle: Reopen
```

- Show skeletons during loading and a private empty state before the first
  question. Explain visible blockers beside the unavailable action.
- Ask for a new preview after settings change. Offer a fresh discussion
  with explicitly reselected sources if the thread reaches its limit.
  Keep old threads on the original attachment if the agent is reattached.
- Guard against duplicate sends. Recover an uncertain submission with
  its original key. Keep Stop pending until confirmed. Withhold invalid
  output. Offer **Retry** on an eligible failed turn only after release
  and a new preview. While reconciling, explain that confirmation is still
  pending and prevent another send.
- Show reconnecting independently of execution status. On loss of access,
  clear protected content, selections and drafts, close the stream and show
  the same unavailable state as for a missing discussion.
- Preserve authorized drafts across panel changes within their own thread.
  Keep them out of shared caches, URLs and telemetry.

## Data & APIs

Use the server-only `web/lib/agent-conversations/` services behind the
[session operations](../../api/web.openapi.yaml). The
[private event stream](../../api/async/project-agent-conversations.asyncapi.yaml)
signals when to reload authorized data. Keep one live connection per
open discussion. A reset reloads the thread under current permissions.

The change editor uses the selected turn's `changes/preview` and
`changes/confirm` operations. Retry a lost confirmation with the same key,
proof and intent. Changing the draft requires a fresh preview and key.
The destination reviewer sees the authorized export only.

## i18n

Use the `agentActivity` and `agentChange` namespaces in `web/messages/{en,ru}.json`
for both English and Russian. Label tabs, source types, status and icon
buttons in text. Announce changes in a live region without moving focus.
Keep controls reachable by keyboard and return focus to the opener on
Escape. Wrap long references on narrow displays and retain readable
contrast in both themes. Use [shared controls](../components.md).

## Linked artifacts

- [ADR-258](../../decisions/adr-258.md) and [conversation authority](../../system-analytics/project-agent-conversations.md)
- [Historical evidence and comparison](../../system-analytics/project-agent-retrospectives.md)
- [Reviewed changes](../../system-analytics/project-agent-improvement.md)
- [Requirements and primary tests](../../system-analytics/project-agent-conversations-traceability.md)
