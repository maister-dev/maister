# Private Scratch lesson review

**Status:** Implemented locally

## Route & owner

`/knowledge/memory/personal/review/{runId}/{cardId}` requires an active session. The [workspace contract](../system-analytics/shared-knowledge-workspace.md) owns access and lifecycle rules.

## JTBD

When a Scratch lesson is ready, I want its proposed changes and evidence together so I can decide whether it belongs in My Memory.

## Roles & capabilities

| Current authority | Capability |
| --- | --- |
| Authorized session | The Scratch owner can inspect the matching card, revise it during review, accept it or dismiss it. |

## Navigation

Open a personal review card in [My Memory](my-memory.md), or follow the receipt from a [Scratch Run](runs/scratch-run.md). A published lesson leads to the [personal note](my-memory-note.md).

## Layout & regions

The card displays the suggestion, change preview, evidence links, decision controls and the publication receipt when available.

## States

Pending cards offer a decision. When the target has changed, **Load current version** refreshes the comparison and preserves the draft. The card shows the revision used for the diff and requires a fresh comparison before acceptance. The owner can revisit the stored outcome for a decided card while its source remains available.

## Data & APIs

The owner-scoped Scratch review reader loads the card. `POST /api/librarian/cards/{cardId}/decide` submits the decision and optional candidate edits.

## i18n

The page uses the `knowledge.workspace` translations.

## Linked artifacts

[Workspace contract](../system-analytics/shared-knowledge-workspace.md) · `web/app/(app)/knowledge/memory/personal/review/[runId]/[cardId]/page.tsx`
