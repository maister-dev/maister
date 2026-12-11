# My Memory

**Status:** Implemented locally

## Route & owner

`/knowledge/memory/personal` requires an active session. The [workspace contract](../system-analytics/shared-knowledge-workspace.md) owns access and lifecycle rules.

## JTBD

When I need to find or organize my personal notes, I want folders, search and pending private lesson proposals in the same workspace.

## Roles & capabilities

| Current authority | Capability |
| --- | --- |
| Authorized session | Browse and search visible personal notes. Create a note or open a pending Scratch lesson. |

## Navigation

Open **My Memory** from [Memory & Knowledge](company-brain.md). Follow a search result to the [personal note](my-memory-note.md) or a card to [private lesson review](scratch-lesson-review.md).

## Layout & regions

The folder tree, search and filters, recent notes, personal editor, preferences and eligible private Scratch cards are separate regions.

## States

The list can be empty, populated, or filtered to zero matches.

## Data & APIs

The owner-scoped page and folder readers back the page. Browser reads use `GET /api/librarian/memory?view=pages` and `GET /api/librarian/memory/folders`.

## i18n

The page uses the `knowledge.workspace` translations.

## Linked artifacts

[Workspace contract](../system-analytics/shared-knowledge-workspace.md) · `web/app/(app)/knowledge/memory/personal/page.tsx`
