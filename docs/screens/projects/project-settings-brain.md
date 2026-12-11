# Project Settings Brain

Route: `/projects/{slug}?tab=settings`
Status: Implemented (ADR-127/ADR-128)
Source components: `web/components/board/panels/settings-panel.tsx`,
`web/components/board/panels/project-brain-settings-control.tsx`

## JTBD

When I configure a project, I want to decide whether Brain is enabled, which
kinds have canonical homes, and which flow handles docs projection, so the
Brain's behavior matches the repository's documentation model.

## Roles & capabilities

| Role | Can see | Can act |
| --- | --- | --- |
| Project viewer/member | Project metadata rows only | No edits |
| Project admin/owner | Current Brain settings | Toggle Brain, edit home resolution, choose projection flow, configure source defaults |
| Global admin | Same as project owner | Same as project owner |

Editing requires `editSettings`. Enabling Brain requires the Brain migrations. Lexical search works immediately. An embedding provider adds vector search, and a distillation model enables harvest.

## Navigation

Entry point: project settings tab. The Brain tab becomes available after the Brain migrations have been applied. Exits: the available Project Brain
page, source list, platform Brain settings for global admins.

```mermaid
flowchart TD
    Settings["Project settings"] --> BrainBlock["Brain block"]
    BrainBlock --> BrainPage["Project Brain when the schema is ready"]
    BrainBlock --> Platform["Admin Brain settings"]
```

## Layout & regions

- The Brain switch enables project search and indexing.
- The ambient-memory selector offers the platform default, on, or off for this project.
- Home resolution: per-kind dropdown selectors with the default policy plus
  `owned` and `indexed` choices.
- Sources: managed from the Project Brain tab, not duplicated in Settings.
- Projection: flow picker for docs/state projection tasks.
- Autonomy overrides: compact selectors limited to `manual` and `auto_draft`.

The block does not explain how Brain works inline; it exposes controls and state.
Detailed behavior stays in system analytics docs.

## States

```mermaid
stateDiagram-v2
    [*] --> ReadOnly
    ReadOnly --> Editing: user has editSettings
    Editing --> Invalid: missing Brain schema or invalid home map
    Invalid --> Editing: correction
    Editing --> Saved
```

## Data & APIs

- Server-side read: `settings-panel.tsx` reads `brain_project_config`.
- Implemented write: `PATCH /api/projects/{slug}/settings` with `brainEnabled`,
  `ambientMemoryEnabled`, `homeResolution`, `projectionFlowId`, and `autonomyDefaults`.
- Dedicated `/api/projects/{slug}/settings/brain` remains a designed split
  route in the OpenAPI document, not the current UI path.

## i18n

Namespace: `settings.*`.

## Linked artifacts

- ADR-122, ADR-127, ADR-128
- [`system-analytics/project-brain.md`](../../system-analytics/project-brain.md)
- [`api/web.openapi.yaml`](../../api/web.openapi.yaml)

Project Brain policy and runner selections use shared controls. Existing project defaults, confirmation, and updates keep their request contracts.

## Shared Knowledge workspace (Implemented)

The Brain panel offers Knowledge language and Automatically suggest lessons from completed task runs as independent settings.

[Workspace contract](../../system-analytics/shared-knowledge-workspace.md).
