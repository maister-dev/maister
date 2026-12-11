# Scratch lesson evidence

**Status:** Implemented locally

## Route & owner

`/work/scratch-runs/{runId}/lesson-sources/{evidenceId}` requires an active session. The [workspace contract](../system-analytics/shared-knowledge-workspace.md) owns access and lifecycle rules.

## JTBD

When a lesson cites a Scratch message or result, I want to inspect that exact source before deciding what to keep.

## Roles & capabilities

| Current authority | Capability |
| --- | --- |
| Authorized session | A project member must hold current Scratch access and the source must be project-visible. A private source belongs to the Scratch owner. |

## Navigation

Follow the evidence link in a [private review card](scratch-lesson-review.md) or [project proposal](company-brain.md). The source page links back to the [Scratch Run](runs/scratch-run.md).

## Layout & regions

The source excerpt and its link to the original Run occupy a single read-only page.

## States

Missing or concealed evidence opens the unavailable page. Inspection leaves the source audience intact.

## Data & APIs

The server page uses the passive Scratch evidence reader. Lesson selection, submission and acceptance use separate write routes.

## i18n

The page uses the `knowledge.workspace` translations.

## Linked artifacts

[Workspace contract](../system-analytics/shared-knowledge-workspace.md) · `web/app/(app)/work/scratch-runs/[runId]/lesson-sources/[evidenceId]/page.tsx`
