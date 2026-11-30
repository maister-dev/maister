# Local packages workspace — `/studio/local`

Cut, sync and publish dialogs keep their settings and error messages inside the shared modal. File import retains the operating system’s directory and archive pickers.

## List filters

Show archived uses `archived=1` to include archived packages alongside active packages. Reload restores the selection. Clear returns to the active package list.

## Cut-over compatibility state (ADR-131 — Implemented)

The workspace keeps local packages with a legacy, malformed, or
engine-range-incompatible Flow inspectable and keeps **Open YAML** available.
Its row shows the exact compatibility reason and disables **Cut version**. A
legacy `steps[]` Flow also opens the editor's full-tree validation panel, which
blocks Commit state and Publish until it is rewritten as nodes[]. No automatic
conversion action exists.

- **Type:** screen template.
- **Route:** `/studio/local`.
- **Status:** Implemented.
- **Scope:** authenticated member surface; disk handles and lock sessions stay
  server-side.
- **Behavior SSOT:** [`../../system-analytics/flow-studio.md`](../../system-analytics/flow-studio.md),
  [`../../system-analytics/packages.md`](../../system-analytics/packages.md).

## JTBD

When I am working on package content locally, I want a simple list of editable
local packages so I can create one, import content, open the editor, or remove
throwaway packages that are not attached anywhere.

## Fork lifecycle (concepts)

A local package forked from an installed git package carries lineage and
participates in the full fork loop (ADR-132): edit → commit → cut → attach or
run `try_once`/experiment variants → **compare with upstream** (divergence
drawer) → **update fork from upstream** when a new tag lands (synthetic 3-way
sync; conflicts resolve in the editor) → **publish** back as a PR on the
per-source base branch. A publish rejected because the upstream branch moved
surfaces the "upstream moved — sync first" refusal, pointing back at the sync
entry — never a force push. All of these live on the editor screen
([`editor.md`](editor.md) §"Fork ↔ upstream surface"); this list screen only
opens the editor.

## Layout

- Header with back-link to Studio, title, and short description.
- Toolbar with **New package**. Creating a package scaffolds a git-backed working
  directory and opens `/studio/edit/{localPackageId}`.
- List rows for active local packages:
  - package name and slug;
  - badge: **Project default** for project-owned defaults, otherwise
    **Unattached**;
  - **Import** action for archive/package import into the local package;
  - **Cut version** action, disabled with an accessible exact reason when any
    Flow is legacy, malformed, or outside the host engine range;
  - row click opens the local package editor.
- **Delete** is shown only for packages that are both unattached and not a
  project default. It opens an inline danger confirmation. Confirming deletes the
  `local_packages` row and its working directory.

## Delete Guards

The UI hides delete for packages that are known to be protected, but the server
is authoritative:

- a package with `project_id` or `is_default` cannot be deleted;
- a package with a live edit lock cannot be deleted;
- the delete query repeats those conditions so a concurrent attach/lock turns
  into a `CONFLICT` instead of deleting the working dir.

## States

```mermaid
stateDiagram-v2
    [*] --> Empty: no active local packages
    [*] --> Listing: active local packages exist
    Listing --> Creating: New package
    Creating --> Editor: created
    Listing --> Importing: Import
    Importing --> Listing: imported / canceled
    Listing --> ConfirmingDelete: Delete unattached
    ConfirmingDelete --> Listing: Keep
    ConfirmingDelete --> Deleting: Delete package
    Deleting --> Listing: 204 + refresh
    Deleting --> Error: protected, locked, or failed
```

## Data & APIs

- List: `listAllLocalPackages()` returns local package rows; the page projects
  only client-safe fields (`id`, `name`, `slug`, `isDefault`, `status`,
  `origin`, `cutCompatibility`). Working directories and edit-lock sessions
  remain server-only.
- Create: `POST /api/studio/local-packages`.
- Cut version: `POST /api/studio/local-packages/{id}/cut-version`.
- Delete: `DELETE /api/studio/local-packages/{id}`.
- Import: `POST /api/studio/local-packages/{id}/import`.
- Edit: `/studio/edit/{localPackageId}/[[...path]]`.

## i18n

User-facing strings live under `studio.local.*` in `web/messages/en.json` and
`web/messages/ru.json`, including delete confirmation and guarded-state labels.

## Linked Artifacts

- Components: `components/studio/local-packages-list.tsx`,
  `components/studio/import-dialog.tsx`.
- Server: `lib/local-packages/service.ts`,
  `app/api/studio/local-packages/[id]/route.ts`.
