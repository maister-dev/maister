# Personal memory note

**Status:** Implemented locally

## Route & owner

`/knowledge/memory/personal/{itemId}` requires an active session. The [workspace contract](../system-analytics/shared-knowledge-workspace.md) owns access and lifecycle rules.

## JTBD

When I open a personal note, I want the current or exact revision and its original context so I can read, edit or forget it.

## Roles & capabilities

| Current authority | Capability |
| --- | --- |
| Authorized session | Open readable notes and retained revisions in the owner namespace. Edit and Forget apply to the owner’s current item. |

## Navigation

Open a result in [My Memory](my-memory.md) or follow an authorized personal link. Tags and the workspace tabs return to filtered results.

## Layout & regions

The Markdown body, tags, incoming and outgoing connections, revision history and current-note editor share the page.

## States

A requested revision opens as history. Missing or inaccessible notes are concealed.

## Data & APIs

The personal page and connection readers recheck each source. The memory-item route applies edits and Forget.

## i18n

The page uses the `knowledge.workspace` translations.

## Linked artifacts

[Workspace contract](../system-analytics/shared-knowledge-workspace.md) · `web/app/(app)/knowledge/memory/personal/[itemId]/page.tsx`
