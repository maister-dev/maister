---
title: "Work in the Product view"
description: "Switch between Engineering and Product views, run project conversations, preview versioned prototypes, and follow progress across projects and Spaces."
---

MAIster offers two workspace views over the exact same projects, tasks, Runs, Inbox, and permissions:

- **Engineering view** (`Alt+2`) — built for developers and operators managing Flow pipelines, diffs, Git branches, MCPs, runners, and coordinated releases.
- **Product view** (`Alt+1`) — built for product owners, PMs, stakeholders, and solo builders who want a conversation-first rail, clear execution progress, versioned artifact previews, and multi-project Spaces without navigating engineering boards.

Switch between **Engineering** and **Product** at any time in the top header. MAIster saves the active view on your account and preserves your current project, Run, and permissions.

![Product view showing the Engineering/Product header switcher, Conversations rail, Create space button, and Project work overview](/assets/screens/en/product-workspace.png)

## Prerequisites

- An active MAIster account with read access to at least one project (starting conversations or sending items to tasks requires project write permissions).
- At least one enabled **Ready** ACP runner on the installation.

## Start and organize conversations

1. Pick a project in the left **Conversations** rail and choose **New conversation** (or start a private thread under **Unbound** before assigning it to a project or Space).
2. Type a message or pick a prompt suggestion and edit it.
3. Send the message to start work. Opening a draft or choosing a suggestion uses no execution capacity.

Earlier conversations stay listed under each project. Click a task badge to jump to the linked task. Choose **Archive** to hide a conversation from your rail without stopping any active Run, and restore it from **Archive** at any time. Your archive belongs only to your account.

## Track progress without board clutter

Click a project name in the left rail to open **Project work**:

- **Tasks in progress** — active work with step progress indicators.
- **Waiting to start** — queued launches or requests awaiting admission.
- **Working agents** — running Scratch and Flow sessions.
- **Pending decisions** — questions and approvals waiting for your input.

Select any row to inspect its Run or launch request. Expand **Task board** at the bottom when you want to view or work with the native project board directly.

## Preview versioned artifacts and send to a task

When an agent publishes an immutable artifact revision (such as an interactive HTML prototype preview):

1. Click the named artifact in the conversation, or open **Preview** and pick a revision (`v1`, `v2`, …). Choose **Back to conversation** to close the side preview.
2. Select an element directly inside the preview or from the **Element** list:
   - In an open scratch conversation, write a comment and choose **Send feedback** to generate the next pinned revision.
   - In a task Run or finished conversation, select an element and choose **Start a follow-up conversation**. MAIster passes that exact revision as reference context and links the new conversation back to it.
3. Choose **Share** inside the conversation or beside the preview to copy an authenticated link to that exact revision. Recipients must hold current access to the project and the Run's source.
4. Choose **Send to task** to attach discussion excerpts, a pinned artifact revision, or both to a new or existing task. If the selected messages change while you edit the form, choose **Refresh discussion selection** and submit again without losing your draft fields.

## Coordinate across multiple repositories with Spaces

When a product initiative spans more than one repository, group those projects into a **Space** from the **Conversations** rail (**Create space**). Inside a Space, your team shares discussions with the **Space Librarian**, confirms multi-repo proposals atomically into linked project tasks, reviews outcomes against pinned artifact samples, and hands release-coupled changes to Engineering's 2x2 compatibility release view.

Read the full [Multi-project Spaces and coordinated release guide](/guides/spaces-and-coordinated-release).

## Failure signals

- **Cannot start a conversation or Send to task** — Check that your account has contributor/write permissions on that project and that at least one runner is **Ready**.
- **Shared artifact link shows access denied** — Share links enforce live project and source permissions; ask a project owner to grant access.
- **Task board looks empty** — Expand **Task board** to load board cards on demand, and check project filters.

## Related guides

- [Multi-project Spaces and coordinated release](/guides/spaces-and-coordinated-release)
- [Solo workflow and Scratch Runs](/guides/solo-workflow-and-scratch-runs)
- [Application map](/product-tour/application-map)
