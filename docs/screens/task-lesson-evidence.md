# Task decision evidence

**Status:** Implemented locally

## Route & owner

`/work/runs/{runId}/decisions/{evidenceId}` requires an active session. The [workspace contract](../system-analytics/shared-knowledge-workspace.md) owns access and lifecycle rules.

## JTBD

When a lesson cites an answer, attempt or check, I want to read that source in the Run that produced it.

## Roles & capabilities

| Current authority | Capability |
| --- | --- |
| Authorized session | An active user with current access to the Run and its evidence can inspect the selected source. |

## Navigation

Follow an evidence link from a lesson preview or a [project proposal](company-brain.md). The source page links back to the Run.

## Layout & regions

The **Source evidence** heading introduces the retained excerpt from the selected episode. The excerpt shows the recorded context for the selected evidence.

## States

An absent or ineligible source is concealed.

## Data & APIs

The server page uses the project lesson evidence reader and its source checks.

## i18n

The page uses the `knowledge.workspace` translations.

## Linked artifacts

[Workspace contract](../system-analytics/shared-knowledge-workspace.md) · `web/app/(app)/work/runs/[runId]/decisions/[evidenceId]/page.tsx`
