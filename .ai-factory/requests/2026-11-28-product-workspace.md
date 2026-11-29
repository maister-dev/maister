# Product workspace for MAIster

Implementation brief for `/aif-plan full`. Produce a phased implementation plan in English. The primary user is a product owner working in an existing private project. They need to discuss an idea, inspect a result, request a revision, hand the agreed version to the team, and see which work needs their attention.

```text
$aif-plan full Plan the MAIster Product workspace using .ai-factory/requests/2026-11-28-product-workspace.md and its linked interaction references. Verify the reuse points in the target checkout. Deliver the plan in English and stop for review.
```

## Interaction schematic

**Fidelity and acceptance.** The interactive mock and screenshots are schematic. They illustrate navigation, hierarchy, disclosure and user journeys. Known visual and interaction rough edges may remain in these fixtures. Pixel-perfect reproduction, screenshot-diff acceptance and polishing the mock are outside this task. Follow the written requirements and MAIster’s production components, theme, responsive and accessibility conventions when a detail differs.

| Entry or action | What the user sees |
| --- | --- |
| Select **Product** in the header | Inbox and Activity first. Below them, projects with their conversations and a Project work entry. |
| Open or start a project conversation | Project rail on the left. The conversation and composer occupy the available workspace. Preview is closed, including when earlier messages contain artifacts. |
| Select an artifact in an agent reply, or choose **Preview** | The same conversation alongside a right-hand preview of the selected result. On a small screen, preview has a clear return to the conversation. An explicit shared artifact link can open directly in this state. |
| Select **Project work** under a project | The project name is the heading. Active tasks and work waiting for capacity are shown alongside working agents. A collapsed **Task board** follows. |
| Expand **Task board** | Load the selected project's native board asynchronously. Its cards and permitted actions become available in place. |

Use the [interactive mock](../references/po-workspace/studio.html), [default conversation](../references/po-workspace/conversation.png), [project work overview](../references/po-workspace/project-work.png), [expanded board](../references/po-workspace/project-board.png), and [annotation with preview open](../references/po-workspace/preview-comment.png) as interaction references. In the mock, open **Работа проекта** under **Стимулирующие выплаты** to see the overview. The browser-local fixture illustrates the layout and disclosure states. Verify authorization, query volume and execution behavior against the live implementation on controlled data. Production visuals come from MAIster’s components and theme.

```text
Normal conversation                   After selecting “October report · v2”
┌──────────┬────────────────────────┐  ┌──────────┬──────────────┬────────────────┐
│ Projects │ Conversation           │  │ Projects │ Conversation │ Preview v2   × │
│   Chats  │ Agent reply + artifact │  │   Chats  │ Agent reply  │ October report │
│          │ Draft and composer     │  │          │ Same draft   │ Annotate       │
└──────────┴────────────────────────┘  └──────────┴──────────────┴────────────────┘
```

## Workspace and conversation

1. Replace the header's **Desk / Projects** switch with **Engineering / Product**. Give both views a keyboard-accessible mobile entry. This is a personal presentation preference. Preserve access to Desk, Projects and existing engineering routes. Define what happens on each supported route when switching, refreshing or using Back. Keep the project, Run, selected task and unsent input wherever the destination supports them. Suggested migration default for existing accounts is Engineering until the person chooses Product.
2. Use a resizable project rail. Under each expanded project, show short, single-line conversation titles, an optional linked task key, a project-scoped **New conversation** action and **Project work**. Support project scratch conversations and task-linked Runs, with the correct read or reply affordance for each Run kind. A personal archive removes the conversation from the user's list, with Undo and Restore. An archived conversation remains reachable by authorized links. Archiving leaves execution, workspace retention, team tasks and other users' lists intact. Keep Inbox and Activity on their existing surfaces.
3. Use the native transcript, composer and live stream. Collapse routine tool calls, skill loading and intermediate traces. Keep answers, artifacts, permission questions, failures and recovery actions visible. Preserve drafts, reading position and loaded history when opening or closing preview. Show project context and a small number of relevant suggestions near the composer. Selecting a suggestion fills the draft for editing. Start from the project's configured runner and surface an actionable state when launch is unavailable.
4. Show the current conversation's runner by name and the existing context-window meter beside the composer. Runner details expose the recorded model and reasoning effort when available. Preserve measured usage, unknown usage and compaction as distinct states. Show launch defaults as defaults until the session reports actual values. Treat changing runner/model/effort on a subsequent launch, and composing skills and MCP capabilities at launch, as separately estimable follow-ups.

## Preview, revision and handoff

- An agent reply can reference a specific Run artifact. Resolve the reference through the platform and open that revision on click. Render eligible HTML and its approved assets in a sandbox isolated from the authenticated app and its credentials. Define supported content and the annotation boundary. Support close, reopen and version selection. With preview closed, reserve no pane width and fetch no preview payload. An incoming result adds a link without interrupting typing. Show a useful recovery or file action for unsupported, clipped, missing or temporarily unavailable content.
- In annotation mode, let the PO select a visible element, describe a change and submit it to the conversation. Show the selected element's human-readable label and artifact revision. Retain the draft if sending fails. A revised result links back to the request and opens as a new revision. If the source revision has changed, keep the original target identifiable. Include a keyboard-accessible way to select a target.
- **Send to task** creates a task in the project's backlog or adds material to an existing eligible task. Let the PO choose the discussion, the artifact revision, or both, review the destination and open the resulting task. Keep the exact version and source Run discoverable after subsequent edits. Retrying a failed submission must not create a duplicate task or attachment.
- **Share** provides an authenticated platform link to the Run and its available results, or to one fixed artifact revision. Make the audience clear before copying. Check the recipient's current Run, source and content permissions on open and fetch. Identify any Run kind that needs a new sharing contract. The supervisor owns the live session and worktree. Plan access through MAIster's existing host/object delivery path, including retained results and an offline host. A link confers no host, shell, repository or execution privileges.

## Project work and deferred board

- Resolve the project from the rail or deep link and put its name in the heading. Project changes happen in the rail. In **Tasks in progress**, use the native flight-card step segments and current step label. Surface pending human input with the question. For an active manual takeover, show the owner and manual-work state in place of automated progress. Open the exact Run for action under its existing permissions.
- **Waiting for capacity** shows the known reason and time. A reserved Run opens directly. An accepted request awaiting reservation opens its request record. **Working agents** lists active executions scoped to this project, including delegated executions, with the task and a direct link to the specific child or parent Run. A parked Run awaiting a person and a claimed takeover do not count as a working agent. Reuse the existing SSE refresh path.
- Keep the board collapsed on entry. The initial overview, including SSR/RSC, route prefetch and hydration, must make **zero full board reads and zero requests for board cards**. Optional column counts may use an already available, permission-scoped summary. Omit counts when obtaining them would load the board. The overview must be independently loadable. Hiding an eagerly rendered board behind a disclosure would still incur its cost.
- On the first explicit expansion, start one authorized board load for the selected project. Show loading inside the board while the overview remains usable. Reuse the native kanban, card links, and authorized task actions. Show an empty board or a local error with Retry. Deduplicate in-flight loads. On reopening, reuse valid same-project data and respect existing invalidation. A late response after collapse or project/account change must never paint a different project's cards.

## Existing owners to inspect

| Area | Starting points in this checkout |
| --- | --- |
| Shell, visual language and navigation | `web/app/(app)/layout.tsx`, `web/components/chrome/home-switch.tsx`, `top-nav.tsx` and `left-rail.tsx` in the same directory, `web/styles/globals.css`. Reuse MAIster typography, spacing, theme tokens, icons, controls, dialogs and focus styles. Account for ADR-172's existing navigation contract. |
| Conversation and live state | `web/components/scratch/scratch-conversation.tsx`, `scratch-composer.tsx`, `scratch-launcher.tsx`, `web/components/run-transcript/transcript-view.tsx`, `web/components/runs/run-shell.tsx`, `run-stream-provider.tsx`, `context-usage-meter.tsx`. Trace both scratch and task Run entry points and their permissions. |
| Project work, board and capacity | `web/app/(app)/projects/[slug]/page.tsx` currently calls `getBoardData(project.id)` during the server render. Inspect `web/lib/queries/board.ts`, `board-progress.ts`, `web/components/board/board.tsx`, `flight-card.tsx`, `web/components/tasks/lazy-disclosure.tsx`, `web/lib/agents/activity-queries.ts` and `docs/system-analytics/task-launch-admission.md`. Extract shared presentation from the native card as needed. |
| Preview, sharing and task handoff | `web/components/workbench/artifact-result-preview.tsx`, `web/app/api/runs/[runId]/artifacts/[artifactId]/payload/route.ts`, `web/app/api/runs/[runId]/files/route.ts`, `web/components/board/new-task-modal.tsx`, `docs/system-analytics/execution-hosts.md`. Verify scratch vs. Flow coverage, source checks and existing payload limits before proposing additions. |

## Planning output and acceptance

Propose separately deliverable phases with dependencies and acceptance evidence. Start with the shell, chat-first navigation and project overview. Estimate preview/annotation and task/sharing handoffs separately so the first release can be useful on its own. For each phase, identify reusable components, the smallest missing server contract or persistence change, existing consumers to protect, and the applicable EN/RU screen, analytics and API docs. Record proposed defaults and unresolved product decisions explicitly.

| Witness | Expected outcome |
| --- | --- |
| Returning engineering user switches views while reading a task conversation | The intended project and Run stay identifiable. Back, refresh, keyboard navigation and the existing engineering route work. |
| Open a conversation containing HTML, type a draft, receive another result, open and close a preview | Full-width conversation on entry. Zero preview payload reads before an explicit open. The draft, transcript position and active Run survive. An explicit artifact deep link selects the named revision. |
| Compare a running task, pending question, active takeover, queued request and child execution | Each has truthful progress or ownership, a meaningful next step and the correct destination. Labels and counts exclude inaccessible work. |
| Trace overview entry, focus/hover the disclosure, then expand on a slow connection | Browser request tracing **and** server/query instrumentation show zero board loads before activation. First expansion causes one logical load. Verify rapid toggles, failure/retry, empty state and switching projects mid-request. |
| Annotate revision 1, receive revision 2, attach revision 1 to a task and reopen it as a colleague | The original target, task and artifact revision resolve correctly. Failed sends retain input. Repeating the handoff does not duplicate work. |
| Share, archive, restore, then change recipient access or disconnect the execution host | Authorized readers reach the intended Run or fixed revision. Denied readers see no protected content. Personal archive has no execution side effect. Host-dependent and retained results report their actual availability. |

Use focused integration and Playwright coverage through the real entry points. Check desktop and narrow layouts, both themes and locales. Apply mutations to controlled data.
