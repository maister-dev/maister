# Product workspace

**Status:** Implemented.

## JTBD

Resume a conversation in its project, inspect active work and bring a reviewed artifact to the team.

## Roles & capabilities

Use the same project, Run and source grants as the native screens. Action controls follow the current writable conversation or task.

## Navigation

The header and mobile menu switch views. Product shows Inbox, Activity, and the Conversations tree in both the desktop rail and mobile drawer. Engineering and Admin sections are available in Engineering view, and authorized direct URLs remain valid. The tree groups expandable Spaces, active initiatives, standalone projects, and unbound discussions. A project opens its work overview and keeps its Space return path when reached through a Space. Run links use their native path. A task Run can start a separate project conversation with a link to the originating task. [Multi-project Spaces screen](multi-project-spaces.md)

## Layout & regions

The rail resizes with pointer or keyboard. Projects show one-line conversation titles and the linked task key when available. Project work begins with the project heading, in-progress tasks, capacity waits and working agents. Expand the native board on demand.

The conversation fills its workspace. Open a result from an artifact link or Preview. Desktop places it beside the transcript. Narrow layouts provide a reversible Preview pane with focus return. Use MAIster's components, both themes and existing accessible controls. The linked implementation schematic communicates interaction and hierarchy. Pixel-accurate reproduction is outside acceptance.

## States

Show local loading, empty, denied and retryable states. The conversation preserves newer drafts on failure. The board can close while a load is pending. Mode or resource changes respect current access.

## Data & APIs

Use [Product workspace analytics](../../system-analytics/product-workspace.md) for state and authority. Reuse the [native board](project-board.md) and [native scratch Run](../runs/scratch-run.md).

## i18n

Deliver English and Russian labels and recovery messages.

## Work across projects

Open a Space from the Conversations rail to see shared conversations and active initiatives. Project rows still open the native Product work view. Standalone projects and conversations without a project share the rail. The Librarian stays in the upper-right panel and follows the active conversation.

## Linked artifacts

- [Presentation decision](../../decisions/adr-226.md)
- [Product scope](../../system-analytics/product-workspace.md)
- [Multi-project Spaces screen](multi-project-spaces.md)

## Media review (Designed)

The shared viewer opens the exact authorized Product revision without moving element feedback to a successor. Standalone HTML keeps its existing sandbox and size limits. [Media screen behavior and acceptance](../../system-analytics/media-review.md)
