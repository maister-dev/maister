# Project Brain

Route: `/projects/{slug}?tab=brain`
Status: Implemented (ADR-127/ADR-128)
Source components: `web/app/(app)/projects/[slug]/page.tsx`,
`web/components/brain/*`, `web/lib/brain/ui-queries.ts`

Memory search applies as the reader types. Clearing the field removes `brain_query` and the selected `brainItem`. Search keeps the source list’s `sourceQuery` and `sourcePage`. A missing proposal owner shows a field error before the request is sent.

## JTBD

When I need project decisions, conventions, lessons, and current direction, I
want one Brain page that searches owned memory and indexed canonical sources, so
I can act from the project's actual context without digging through every file.

When an improvement proposal exists, I want to inspect its evidence and draft,
then accept or reject it through the normal catalog/task permissions, so the
Brain improves the system without becoming a second authority.

## Roles & capabilities

| Role | Can see | Can act |
| --- | --- | --- |
| Project viewer | No Brain page access; `readBrain` requires project member | No Brain actions |
| Project member | Memory search results, source list, proposal list | Open canonical pointers only when `readRepoFiles` also passes; reject pending proposals via `writeBrain`; accept docs/state projection proposals through task permissions |
| Project admin/owner | Same | Reindex individual sources and run index-all via `editSettings`; accept catalog proposals with `manageCatalog`; accept docs/state projection proposals with task permissions |
| Global admin | Same as project owner | Same as project owner |

## Navigation

The project page exposes the Brain tab once the instance has applied the Brain
migration lineage. Opening the tab requires project `readBrain` access.
When indexing is disabled, an administrator can enable it here. Embedding
configuration adds vector retrieval to lexical search.

Entry points: the available project-board Brain tab, project settings Brain
block after enablement, proposal notifications. Exits: existing project file
viewer for canonical pointers, Project Settings Brain, authored draft review,
board task created from a docs projection. Project and platform settings control indexing and provider configuration.

```mermaid
flowchart TD
    Board["Project board"] --> Brain["Project Brain"]
    Settings["Project Settings Brain"] --> Brain
    Brain --> Files["Existing project file viewer"]
    Brain --> Draft["Authored draft review"]
    Brain --> Task["Board task for docs projection"]
```

The **Structured knowledge records** link opens the project-filtered native
[Company Brain](../company-brain.md) surface. Its assertion/evidence and factual
confirmation views remain separate from indexing and existing improvement proposals.

## Layout & regions

The page uses the existing app shell and project chrome. Primary regions:

- Memory search: compact search input. Until the user enters a query, the
  region shows an instruction empty-state instead of recent/default recall
  results. Submission uses client-side URL navigation, so results update without
  a document reload or scroll reset; the normal GET form remains the no-JavaScript
  fallback. Query results show tier badges (`owned` / `indexed`), confidence,
  preview, and canonical pointer link.
- Index status: compact inventory cards for indexed file count, chunk count,
  source enablement, failed sources, queued/running jobs, and latest successful
  source index time. It also shows queued/running/failed/completed
  `brain_index_jobs` counts and active index jobs with source, reason, status,
  and progress. This is project-local status; the full cross-project queue lives
  in `/admin/scheduler`.
- Project settings: admins choose the managed source profile (`docs`,
  `docs_source`, or `all`). `docs` covers documentation/contracts,
  `docs_source` adds common source-code folders, and `all` also includes
  MAIster/agent internals such as `.ai-factory`, `.agents`, `.codex`, and
  `.claude`. Profile changes upsert managed source rows and queue source
  reindex jobs when Brain is enabled; manually added sources are left untouched.
- Sources: table with path/glob, kind, chunker, enabled state, indexed-file
  count with expandable file links, chunk count, last indexed time, last error,
  per-source reindex, and index-all action. Source add/update/remove exist on
  the API surface but are not currently exposed as UI controls on this page.
- Proposals: pending count, evidence links, draft JSON preview, allowed accept
  actions, and reject with reason. Catalog accept controls render only for
  `manageCatalog` users; docs/state projection accept controls render for users
  with task permissions. Accepted catalog proposals link to authored drafts;
  accepted ordinary docs/state proposals link to board tasks. For state
  proposals from agent memory, show the accepted decision with its original
  witness. That decision has no task or published record. A separately
  approved `knowledge_add` proposal links to its authorized record revision.
  See [review outcomes](../../system-analytics/project-brain.md#human-review-and-disposition).

No Brain API returns source file content. Pointer links open the existing file
viewer and therefore reuse its member gate and `readRepoFiles` checks.

## States

```mermaid
stateDiagram-v2
    [*] --> Availability
    Availability --> Board: Brain schema missing
    Availability --> Disabled: Brain indexing disabled
    Disabled --> Loading: administrator enables indexing
    Availability --> Loading: tab available and selected
    Loading --> Empty: enabled but no memories/sources/proposals
    Loading --> Ready
    Ready --> SourceError: source has last_error
    Ready --> ProposalPending: pending proposal exists
    ProposalPending --> Ready: accepted or rejected
    SourceError --> Ready: source reindexed successfully
```

## Data & APIs

- Server data loader: `web/lib/brain/ui-queries.ts`
- `GET/POST /api/projects/{slug}/brain/sources`
- `PATCH/DELETE /api/projects/{slug}/brain/sources/{sourceId}`
- `POST /api/projects/{slug}/brain/sources/reindex`
- `POST /api/projects/{slug}/brain/sources/{sourceId}/reindex`
- `POST /api/projects/{slug}/brain/proposals/{proposalId}/conclusion`
- Existing project file viewer/API for pointer opening

Behavior lives in
[`system-analytics/project-brain.md`](../../system-analytics/project-brain.md).

## i18n

Namespace: `brain.*` in `web/messages/en.json` and `web/messages/ru.json`.

## Linked artifacts

- ADR-127, ADR-128, [ADR-236](../../decisions.md#adr-236-universal-multilingual-hybrid-retrieval-quantized-cursor-v2-lexical-only-degradation-and-dual-owner-indexing) (Implemented), [ADR-234](../../decisions.md#adr-234-invisible-by-default-ambient-memory-injection-adr-213-relevance-guard-and-live-rbac-inline-disclosure) (Implemented), [ADR-235](../../decisions.md#adr-235-two-track-human-authoring-non-destructive-freshness-overrides-atomic-accept-and-confirm-and-unified-memory-and-knowledge-ux) (Implemented)
- [`docs/api/web.openapi.yaml`](../../api/web.openapi.yaml)
- [`docs/api/external/operations.openapi.yaml`](../../api/external/operations.openapi.yaml)
- [`docs/db/brain-domain.md`](../../db/brain-domain.md)

## Proposal review (Implemented)

Read authorized proposal and decision history here. Pending items link to the filtered Inbox review group.

## Reviewed lesson from a private conversation (Implemented)

Open a [promotion receipt](project-agent-conversations.md) at its exact
destination. Reviewers see only the authorized, sanitized proposal and
transferable evidence. Keep conversation identifiers, text and private
links out of this view. Show an accepted vault evidence proposal as a
decision. Link to a searchable lesson only after a separate project
Knowledge proposal publishes a verified revision.
[Promotion contract](../../system-analytics/project-agent-improvement.md)

## Lexical-first tab visibility, default items, and Brain Status Strip (Implemented — ADR-236, ADR-234, ADR-235)

- **Lexical-first visibility:** `canShowProjectBrainTab` requires ONLY that Brain migrations are applied (no embedding provider or `distillModel` block). When `brainEnabled === false`, the tab renders an enable CTA calling `PATCH /api/projects/{slug}/settings` (which succeeds without embedding configuration) (Implemented).
- **No search-only blank wall:** When `brain_query === ""`, `<ProjectBrainPanel>` renders recent/top project items by default rather than an instruction-only wall; when `brain_query !== ""`, hits render highlighted `<mark>` snippets from structured tokens (never `dangerouslySetInnerHTML`) (Implemented).
- **Status strip & reindex feedback:** `<BrainStatusStrip>` displays `Hybrid Vector + FTS` vs `Lexical-only`, current authorized record and chunk counts, the most recent source indexing or record embedding time, and `Reindex now`. The action reports queued jobs when enabled sources produced work and an empty queue when no sources were eligible. Platform administrators can open the embedding configuration from the strip.

## Shared Knowledge workspace (Implemented)

In [Knowledge](../company-brain.md), select the project owner and open **Unorganized**. Selection carries across source previews when you create a topic with exact references. The Project Brain tab provides project-scoped search and indexing controls.

[Workspace contract](../../system-analytics/shared-knowledge-workspace.md).
