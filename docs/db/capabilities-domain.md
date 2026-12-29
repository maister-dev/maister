# Capabilities domain ERD

Tables for the capability registry, git-pinned capability imports, and the
per-node-attempt materialization plan introduced by ADR-041. See
[`../system-analytics/capabilities.md`](../system-analytics/capabilities.md)
for behavior and the import lifecycle FSM, and
[`../database-schema.md`](../database-schema.md) for the column-level narrative.

> **Status: Implemented.** Migration `0019_m14_capability_materialization`
> (additive, forward-only, no down-migration) adds `capability_imports` and
> `node_attempts.materialization_plan`. `capability_records` is Implemented (migration `0012`).
> See ADR-041, ADR-042, ADR-043 in [`../decisions.md`](../decisions.md).

The diagram below covers three entities:

- **`CAPABILITY_RECORDS`** — the existing project-visible registry catalog
  (Implemented, migration `0012`). Authored rule/skill projections (ADR-061) are
  Implemented to write authored-origin rows here with `source='project'` and
  `material.origin='authored'`.
- **`CAPABILITY_IMPORTS`** — the new git-pinned import ledger, one row per
  `(project, capabilityRefId, resolvedRevision)` (Implemented).
- **`NODE_ATTEMPTS.materialization_plan`** — the new nullable jsonb column on
  the existing `node_attempts` table that stores the per-node resolved and
  materialized profile snapshot (Implemented). The column itself belongs to
  [`runs-domain.md`](runs-domain.md); it is drawn here because its content is
  the capability domain's primary output.

```mermaid
erDiagram
    PROJECTS ||--o{ CAPABILITY_RECORDS : "project catalog"
    PROJECTS ||--o{ CAPABILITY_IMPORTS : "git-pinned imports (ADR-043)"
    CAPABILITY_IMPORTS ||--o{ CAPABILITY_RECORDS : "ingested on install"

    CAPABILITY_RECORDS {
        text id PK
        text project_id FK "NOT NULL → projects(id) ON DELETE CASCADE"
        text capability_ref_id "UNIQUE per (project, source, kind, capabilityRefId)"
        text kind "mcp|skill|rule|setting|restriction|tool|agent_definition|env_profile"
        text label
        text source "platform|project|flow-package"
        text version "nullable — user-facing pin"
        text revision "nullable — resolved immutable revision"
        jsonb agents "agent list or per-agent mapping"
        text enforceability "enforced|instructed|unsupported"
        boolean selected_by_default
        boolean selectable "false after CLEAR or unsupported"
        jsonb material "capability def (env→key-names); +lastProbe/readiness cache + requirement marker (ADR-129)"
        timestamp disabled_at "nullable; SET on CLEAR, cleared on re-add"
        timestamp created_at
        timestamp updated_at
    }

    CAPABILITY_IMPORTS {
        text id PK "uuid v4"
        text project_id FK "NOT NULL → projects(id) ON DELETE CASCADE"
        text capability_ref_id "id from maister.yaml capability_imports[]"
        text source "git URL (SAFE_PATH_SEGMENT validated)"
        text version_tag "tag pin from maister.yaml (SAFE_PATH_SEGMENT validated)"
        text resolved_revision "40-hex git SHA; immutable cache key"
        text manifest_digest "sha256 of canonical manifest JSON"
        jsonb manifest "parsed capability manifest (nullable)"
        text installed_path "~/.maister/capabilities/<id>@<sha12>/"
        text setup_status "not_required|pending|done|failed"
        text package_status "Discovered|Installing|Installed|Failed|Removed"
        text trust_status "untrusted|trusted|trusted_by_policy"
        timestamp created_at
        timestamp updated_at
    }
```

The `node_attempts.materialization_plan` column is not a table and therefore
not drawn in the ERD. Its jsonb shape is described in the narrative below and
in [`../database-schema.md`](../database-schema.md#node_attempts).

## Column notes — `capability_records`

`capability_records` is the **Implemented (migration `0012`)** project-visible catalog. Every
capability that a scratch launch-options panel or a Flow node settings block may
reference exists here. Rows are upserted with SET/CLEAR semantics during project
registration (`upsertCapabilitiesFromConfig`).

- `capability_ref_id` — the stable id used in `maister.yaml` capability arrays
  and in node `settings.mcps[]` and other registry references. Unique within
  `(project_id, source, kind)`.
- **(Designed, ADR-129)** `material` (for `kind=mcp`) additionally carries: a
  package **requirement marker** (`origin` distinguishing a requirement from an
  executable template — a requirement declares a needed ref without a
  `command`/`url`), and the per-project probe/readiness cache
  `material.lastProbe` / `material.readiness` (project & package MCP rows have no
  readiness columns, so the cache lives in jsonb — never a secret value). The
  cache is per-project by design: a W-C overlay makes the effective config
  per-project, so the same platform MCP can be Ready in project A and NotReady in
  project B. Binding rows themselves live in `project_mcp_bindings` (see
  [`projects-domain.md`](projects-domain.md)), never overloaded onto this table.
- `kind` — discriminates the record shape. `agent_definition` and `env_profile`
  are **Designed (ADR-041)** kinds ingested from the new `capability_imports[]` and
  the `capabilities.agent_definitions[]` / `capabilities.env_profiles[]` blocks
  in `maister.yaml`. The other kinds are Implemented.
- `material` — the jsonb capability body. Secret values (env-profile credentials,
  MCP server tokens) are **never stored here**; `material` keeps only env-var
  names (keys), never values.
- `selectable` — set to `false` when the CLEAR pass removes an entry; re-enabled
  when re-added. Historic profile snapshots (e.g. `scratch_capability_profiles`)
  retain their snapshot and are not retroactively invalidated.
- `material.origin` — absent for config/import-owned rows today. Authored
  projections (ADR-061) set `origin='authored'` plus `authoredCapabilityId`,
  `authoredRevisionId`, `body`, `manifest`, and `schemaVersion`; the immutable
  content hash is stored in `capability_records.revision`. SET/CLEAR code MUST
  exclude these rows when resyncing `maister.yaml`, because config-owned and
  authored local rows both use `source='project'`.
- `enforceability` — `enforced | instructed | unsupported` for the selected
  executor agent. The materialization layer begins flipping cells from `instructed` to `enforced` as
  native materialization is spike-verified (see ADR-042).

## Column notes — `capability_imports` (Implemented)

`capability_imports` mirrors `flow_revisions` (migration `0010`). It is the
durable ledger for each git-pinned capability package fetched from a
`capability_imports[]` entry in `maister.yaml`.

- `capability_ref_id` — the `id` from `maister.yaml capability_imports[].id`.
  Validated against `SAFE_PATH_SEGMENT` (`/^[A-Za-z0-9._-]+$/`, no `.` or `..`)
  at the Zod schema layer AND inside `systemCapabilityCachePath` (defence in
  depth; see ADR-043 and R-PATH).
- `version_tag` — the `version` tag pin from `maister.yaml`. Validated against
  the same `SAFE_PATH_SEGMENT` regex. Passed verbatim to `git clone --branch`.
- `resolved_revision` — the 40-hex commit SHA captured by `gitRevParseHead`
  after the clone. Immutable once recorded. Two-phase install writes the row at
  `package_status='Installing'` with the SHA, then flips to `Installed` or
  `Failed`.
- `manifest_digest` — sha256 of the canonical manifest JSON (for content
  integrity + cache keying).
- `manifest` — the parsed capability manifest (nullable). May be absent for
  imports whose source does not ship a structured manifest.
- `installed_path` — `~/.maister/capabilities/<capabilityRefId>@<sha12>/`.
  The `sha12` is the first 12 hex chars of `resolved_revision`.
- `setup_status` — the two-phase install sub-state:
  - `not_required` — no `setup.sh` in the package.
  - `pending` — `setup.sh` present; not yet run (untrusted, or not yet called).
  - `done` — `setup.sh` completed successfully (AFTER-side marker).
  - `failed` — `setup.sh` ran and failed; retryable (re-POST `/trust` re-runs it).
- `package_status` — the GLOBAL package lifecycle: `Discovered → Installing →
  Installed → Failed → Removed`. An `Installing` row that dies without updating
  is treated as `Failed` on the next startup reconcile.
- `trust_status` — `untrusted | trusted | trusted_by_policy`. The `setup.sh`
  entrypoint is NEVER executed on an `untrusted` source (see ADR-043 and R-TRUST).
  `trusted_by_policy` is granted automatically by `MAISTER_TRUSTED_CAPABILITY_SOURCE_PREFIXES`
  (mirrors `MAISTER_TRUSTED_FLOW_SOURCE_PREFIXES`).

## Runtime eligibility

Migration `0372_bundle_eligibility` defines `project_ready_capability_imports(project_id)`. A standalone declaration selects its effective revision. Legacy standalone imports use their newest native revision, and package members must belong to the project’s current attachment. The function chooses that revision before checking readiness, so an unavailable successor blocks use of an older revision.

An import is ready when its package status is `Installed`, its trust is `trusted` or `trusted_by_policy`, and its setup is `done` or `not_required`. A package member also requires an installed, trusted supplier. Task preflight, worktree and scratch-run materialization, and catalog reconciliation use only ready rows with `catalog_enabled=true`. Typed MCP and restriction records supplied directly by an attachment become selectable across its attached projects when the package revision is trusted.

Migration `0375_package_skill_readiness` projects typed skill records from the verified package inventory's `skillsByCapability` map. A skill becomes selectable when at least one exporting bundle is ready in that project. Setup recovery can therefore restore a skill without changing its catalog identity or user preference. Older inventories list only skill names. During upgrade those skills remain available when every declared bundle is ready. Reinstallation, attachment or trust can restore the precise provider map from verified package contents.

[Migration `0551_package_skill_namespace`](../../web/lib/db/migrations/0551_package_skill_namespace.sql)
qualifies attachment-backed skill `capability_ref_id` values as
`<packageName>:<slug>` using the owning install and its inventory. The
catalog row ID and source slug survive. `refresh_project_package_skills`
compares that qualified ID and install when recalculating availability.
Other capability kinds and existing Run captures keep their IDs. The
[runner alias](../system-analytics/packages.md#member-names) is derived
separately.

The upgrade adopts active historical opaque records only when their project, reference, source, kind, version and revision match a native import. It preserves the catalog row ID and user defaults. A previous legacy configuration CLEAR keeps its matching record disabled and its native installation history intact. Rebuilding the catalog respects that choice. An explicit configuration SET can restore the selected revision once it is ready.

## Unique key and indexes — `capability_imports`

| Constraint / Index                                  | Columns                                              | Purpose                                                                                                                       |
| --------------------------------------------------- | ---------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------- |
| `capability_imports_project_ref_revision_uq` UNIQUE | `(project_id, capability_ref_id, resolved_revision)` | One row per (project, import id, resolved git SHA). Content-addressable: the same SHA from two different tags shares one row. |

## `node_attempts.materialization_plan` jsonb (Implemented)

This nullable jsonb column on the **existing** `node_attempts` table (Implemented,
migration `0019`) records the complete resolved and materialized capability
profile for one node attempt. It is written inside the same DB transaction that
marks the node `Running`. **Write-once / mutable `cleanup` carve-out (ADR-041):**
the profile body (`profileDigest`, `resolvedRevisions`, `materializedFiles`,
`enforcedClasses`, `instructedClasses`, `refusedClasses`) is written once (seeded
with `cleanup.status = 'pending'`). The `cleanup` sub-object is the mutable
exception: it is updated `pending → done → failed` by the cleanup state machine
(normal finish, abandon route, crash reconciler) without re-writing the body. This
preserves the snapshot guarantee while recording cleanup outcomes.

Shape:

```jsonc
{
  "profileDigest":        "<sha256 of canonical resolved profile>",
  "resolvedRevisions": [
    { "refId": "<capability_ref_id>", "kind": "<capability kind>", "sha": "<40-hex git SHA>" }
  ],
  "materializedFiles":    ["<worktree-relative path>", …],
  "enforcedClasses":      ["<capabilityClass>", …],
  "instructedClasses":    ["<capabilityClass>", …],
  "refusedClasses":       ["<capabilityClass>", …],
  "cleanup": {
    "status": "pending|done|failed",
    "error":  "<message if failed, else absent>",
    "at":     "<ISO-8601 timestamp of last status change>"
  }
}
```

- `profileDigest` — deterministic SHA of the resolved profile; stable across
  re-materializations from the same snapshot. Used for long-living session
  consistency checks (AC #5, #9).
- `resolvedRevisions` — snapshot of the `(refId, kind, sha)` tuples that were
  active when this attempt materialized. Subsequent catalog changes do NOT affect
  in-flight runs; re-materialization (e.g. after `NeedsInputIdle` resume) uses
  THIS snapshot rather than a fresh catalog read (AC #10).
- `materializedFiles` — worktree-relative paths of the non-secret config files
  written by the materializer. The only materialized file is
  `<worktree>/.claude/settings.local.json` (tools → `permissions.allow`,
  permissionMode → `permissions.defaultMode`); MCP servers are delivered over
  ACP `newSession params.mcpServers` carrying env-var **names only**, resolved
  name→value supervisor-side from `process.env` (ADR-044). Secret values are
  NEVER written to disk or listed here, and never cross the wire.
- `enforcedClasses / instructedClasses / refusedClasses` — the per-class verdict
  summary for the run-detail capability view (T6.1). Duplicates `enforcement_snapshot`
  at the profile level for display convenience; `enforcement_snapshot` remains
  the authoritative per-class audit record.
- `cleanup.status` — recoverable cleanup substate. `pending` while the
  materialized dir exists and cleanup has not been attempted; `done` after the
  node-scoped dir is removed; `failed` when removal failed (recorded, surfaced in
  the run-detail panel, swept by the backstop GC). Cleanup failure does NOT crash
  the run once secrets are out of the worktree (see ADR-041 and R-DEFER).

## Cascade chain

```
projects
  └── capability_imports    (FK project_id, ON DELETE CASCADE)

projects
  └── capability_records    (FK project_id, ON DELETE CASCADE)

capability_imports
  └── capability_records    (eligible opaque projections carry the native import ID
                             in material; this is a logical link without an FK)

runs
  └── node_attempts         (FK run_id, ON DELETE CASCADE)
        └── materialization_plan  (jsonb column; dropped with the node_attempts row)
```

The `materialization_plan` cleanup substate is reclaimed with the worktree by the
workspace GC (ADR-035/036) as a backstop when the in-flow cleanup seams miss.

## `authored_capabilities.source_flow_ref_id` (Designed)

NEW nullable column `source_flow_ref_id text NULL` on `authored_capabilities` (migration `0033+`).
Links an authored `flow`-kind draft that was created by editing an *installed* flow back to its
originating `flows.flow_ref_id`. When set, `publish-local → bridge` targets the SAME `flows`
lineage rather than minting a fresh `flow_ref_id`. Net-new authored flows leave this column NULL.

The column is not drawn in the partial ERD above because `AUTHORED_CAPABILITIES` belongs to the
consolidated ERD; see [`erd.md`](erd.md) for the entity block.

## Linked artifacts

- Process flows: [`../system-analytics/capabilities.md`](../system-analytics/capabilities.md).
- Global ERD: [`erd.md`](erd.md).
- Narrative: [`../database-schema.md`](../database-schema.md).
- Config: [`../configuration.md`](../configuration.md) §`capability_imports[]`.
- ADRs: [ADR-041](../decisions.md), [ADR-042](../decisions.md), [ADR-043](../decisions.md).
- Authored catalog extension: [`../system-analytics/capability-catalog.md`](../system-analytics/capability-catalog.md),
  [ADR-061](../decisions.md#adr-061-local-authored-capability-catalog-lifecycle).
- Source (Implemented): migration `0019_m14_capability_materialization`.

A registered standalone import has a [project dependency declaration](projects-domain.md) before its first materialized capability revision. The capability row owns trust and setup evidence for effective content. See [dependency installation](../system-analytics/project-dependency-installation.md).

## Package and agent delivery

Migration `0402` adds `project_package_attachments.scope_revision`, an integer
starting at `1`. `project_package_mcp_scope_overrides` stores one sparse row
per primary key `(attachment_id, ref_id)`. The attachment FK cascades. A
required `scope` is checked against `package|project`. Migration `0408`
requires `ref_id` to be a safe path segment of 1–128 characters. The service
validates that the ref belongs to the attached release. Removing an
override restores the release default. See the
[migration sequence](../database-schema.md#studio-package-delivery-project-agent-profiles-and-human-questions).
