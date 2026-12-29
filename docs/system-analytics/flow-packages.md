# Flow packages domain

## Purpose

Flow packages are the distribution unit for MAIster delivery processes. This
domain covers package discovery, install, trust review, compatibility,
enablement, upgrade, rollback, deprecation, removal, and how runs stay pinned
to the exact immutable package revision they launched with.

**Status:** the runtime pinning primitives (`runs.flow_revision` snapshot +
content-addressed cache, `systemCachePath(flow_ref_id, revision)`) are
**Implemented**. The multi-revision model, lifecycle operations, trust
review, compatibility enforcement, and the Flow Packages UI are **Implemented** — see
[ADR-021](../decisions.md#adr-021-flow-package-lifecycle-multi-revision-trust-and-compatibility)
for the decision, schema model, trust policy, and the microsoft/apm evaluation.
The authored capability catalog is deliberately separate: locally Published
authored flows are catalog content only and do not mutate `flow_revisions`,
`flows.enablement_state`, install caches, trust decisions, or `setup.sh`
execution. See
[`capability-catalog.md`](capability-catalog.md) and
[ADR-061](../decisions.md#adr-061-local-authored-capability-catalog-lifecycle).

Multi-flow **package grouping** above this per-revision substrate — platform
package sources, version discovery, `maister-package.yaml`, per-project
attachments, package-level trust fan-out — is **(Implemented)** in
[`packages.md`](packages.md) (ADR-088); this file's revision/enablement
mechanics are unchanged by it.

## Authored package boundary

The platform `/flows` section manages both authored catalog content and installed
Flow package attachments, but the execution boundary remains the ADR-021
revision lifecycle:

1. **Authored draft** — DB-authored package content. It may be invalid and is
   editable.
2. **Published local catalog content** — immutable local authored revision. It
   is inert and cannot launch a run.
3. **Exported portable package** — a git-ready directory with `flow.yaml` plus
   typed package artifacts (`asset`, `skill`, `rule`, `script`,
   `agent_definition`, `schema`, `template`, `readme`, `setup`).
4. **Installed executable package revision** — the `flow_revisions` row created
   by install/fetch/copy and validated before enablement.
5. **Enabled project attachment** — the `flows.enabled_revision_id` pointer used
   by new runs.

An authored Flow never skips from step 2 to step 5. The bridge, when
implemented, must go through export/import or package-revision creation, then
trust review, then setup, then enablement. Local authored sources are not
auto-trusted merely because they were created in MAIster.

## Domain entities

### Flow references

Resolve launch references within the requesting project. A caller can use
the Flow UUID, the installed `flow_ref_id` or a qualified package member
such as `team-api:review`. The `flow_list` catalog returns this qualified
form as `ref` for a packaged Flow. Use it to distinguish packages
that both export `review`. A bare ID in a package-scoped reference prefers
its own package. Without that match a short name must be unique across
standalone and packaged Flows.
For a standalone Flow sharing its ref with a package member, `flow_list`
returns the standalone UUID as `ref`.
Persist the resolved UUID for a task. Trust, enablement, revision pinning and
authorization still apply to that Flow. The [package member mapping](packages.md#member-names)
keeps the authored name separate from the physical ref used by links and
revision caches.

### Lifecycle records

- **Flow package** — logical delivery process identified by stable
  `flow_ref_id`, source, and human-facing version labels.
- **Package revision** — immutable installed source revision with resolved git
  SHA, manifest digest, install path, compatibility result, setup state, trust
  state, and package contract summary.
- **Project enablement** — project-level pointer to the package revision that
  new runs should use for a given Flow id.
- **Package contract** — declared nodes, artifacts, gates, capabilities,
  shipped skills/agents, setup hooks, optional migrations, external operation
  needs, and supported MAIster engine/API version range.
- **Package trust decision** — operator or policy decision that allows setup
  and enablement for a revision.
- **Package update** — candidate revision installed beside the currently
  enabled revision and compared before switch-over.

## State machine

The lifecycle is split into two distinct state spaces. A **package revision** is
immutable and globally shared across projects (`flow_revisions.package_status`),
so its states describe install/availability only. **Project enablement**
(`flows.enablement_state`) is per-project and describes which revision new runs
use. "One enabled revision per Flow id; older revisions stay available for
in-flight runs and rollback" lives in the enablement space, not the revision
space.

Global revision lifecycle (`flow_revisions.package_status`):

```mermaid
stateDiagram-v2
    [*] --> Discovered: source/version declared
    Discovered --> Installing: install requested (intent row, two-phase)
    Installing --> Installed: clone + validate + digest (AFTER-side marker; setup deferred)
    Installing --> Failed: clone/validation failed
    Installed --> Failed: setup.sh failed (run later, at trust+enable)
    Installed --> Removed: removeRevision (no run references + not enabled anywhere)
    Failed --> Removed
```

`setup.sh` is NEVER executed during install (it is arbitrary package code from a
possibly-untrusted source). It runs only after trust is established — at the
trusted-by-policy auto-enable, or at the explicit enable step — and a non-zero
exit transitions the revision `Installed -> Failed`.

Project enablement lifecycle (`flows.enablement_state`, per project):

```mermaid
stateDiagram-v2
    [*] --> Installed: revision installed for project (not yet enabled)
    Installed --> Enabled: enable (trusted + compatible + setup ok)
    Enabled --> UpdateAvailable: newer revision installed beside (upgrade)
    UpdateAvailable --> Enabled: enable candidate (switch-over)
    Enabled --> Disabled: disable for new launches
    Enabled --> Deprecated: mark current revision deprecated
    Deprecated --> Enabled: rollback / re-enable
    Disabled --> Enabled: rollback / re-enable
```

Enable/upgrade/rollback only move the project `enabled_revision_id` pointer and
refresh the denormalized cache; they never mutate an installed revision's bytes
or an in-flight run's pinned `runs.flow_revision_id`.

## Process flows

### Install or upgrade package

```mermaid
sequenceDiagram
    actor U as Operator
    participant UI as Web UI
    participant W as Web tier
    participant G as Git host
    participant CFG as Config loader
    participant DB as Postgres

    U->>UI: Add or upgrade Flow package
    UI->>W: source + version label
    W->>G: shallow clone, resolve SHA / digest
    W->>DB: INSERT revision<br/>package_status=Installing (intent, two-phase)
    W->>G: finalize clone + symlink (NO setup.sh — deferred)
    W->>CFG: validate flow.yaml + package contract
    CFG-->>W: manifest + digest + contract summary
    alt success
        W->>DB: UPDATE package_status=Installed<br/>setup_status=pending|not_required + digest + contract
    else clone/validate failure
        W->>DB: UPDATE package_status=Failed
        W-->>UI: FLOW_INSTALL {source,version,stage,command,exitStatus,output}
    end
    W-->>UI: show source, revision, digest,<br/>setup, capabilities, gates, risks
    U->>UI: Trust and enable
    UI->>W: enable revision for project
    W->>DB: trust + compatibility + schema check
    W->>G: run setup.sh (trust confirmed)
    alt setup ok
        W->>DB: setup_status=done, lock revision, UPDATE enablement pointer
    else setup failed
        W->>DB: package_status=Failed, refuse enable (PRECONDITION)
    end
    W-->>UI: package enabled (or setup-failed) for new runs
```

### Authored export to installer bridge (Designed, CLI bridge implemented)

```mermaid
sequenceDiagram
    actor U as Operator
    participant CLI as Operator CLI
    participant CAT as Authored catalog
    participant EXP as Exporter
    participant PKG as Package installer
    participant DB as Postgres

    U->>CLI: Export or install authored Flow
    CLI->>CAT: load authored revision by project + capId
    CAT-->>CLI: package body + validation
    CLI->>EXP: export valid package to temp dir
    EXP-->>CLI: manifest digest + content hash + file count
    CLI->>PKG: create/select package revision from exported source
    PKG->>DB: record Installing/Installed revision (NO setup)
    CLI->>U: show trust review
    U->>CLI: trust and enable
    CLI->>PKG: run setup.sh after trust only
    PKG->>DB: update setup + enablement pointer
```

Implemented CLI bridge:

- `export-authored-flow` writes portable package bytes through temp + rename.
- `install-authored-flow-package` creates or selects the exported package
  revision with `trust_status='untrusted'` and `enablement_state='Installed'`.
- The bridge never runs `setup.sh`; setup can run only through the existing
  trust/enable lifecycle after an explicit trust decision.

Failure classification:

| Failure                             | Classification                         | Result                                                        |
| ----------------------------------- | -------------------------------------- | ------------------------------------------------------------- |
| Authored package invalid            | `CONFIG` or authoring validation issue | Refuse export/install; keep draft or published content inert. |
| Source/path mismatch                | `PRECONDITION`                         | Refuse bridge; do not create executable revision.             |
| Trust missing                       | `PRECONDITION`                         | Keep installed revision unavailable for launch.               |
| Setup failure                       | `FLOW_INSTALL` / `PRECONDITION`        | Mark setup/package failed; refuse enable.                     |
| Already referenced revision removal | `PRECONDITION`                         | Preserve run-pinned revision.                                 |

Identifier trust:

- `slug` is a URL parameter and is resolved to a project row.
- `capId` is resolved from server state under that project.
- revision id is server state after package-revision creation or lookup.
- filesystem output/input paths are never body-trusted launch authority.

### Launch with pinned package revision

```mermaid
sequenceDiagram
    actor U as Operator
    participant W as Web tier
    participant DB as Postgres
    participant R as Runner

    U->>W: Launch task
    W->>DB: Read project Flow enablement
    W->>DB: Validate revision enabled/trusted/compatible/setup ok
    W->>DB: INSERT run with flow_revision
    W->>R: start run using immutable package path
```

### Rollback package

```mermaid
sequenceDiagram
    actor U as Operator
    participant UI as Web UI
    participant DB as Postgres

    U->>UI: Roll back Flow to older revision
    UI->>DB: List installed compatible revisions
    DB-->>UI: revisions + active run references
    U->>UI: Confirm rollback
    UI->>DB: Switch project enablement
    DB-->>UI: new runs use older revision
```

### Flow-revision GC (Implemented)

`removeRevision` sets `package_status='Removed'` under a dual-FK guard but
leaves the installed bytes on disk. [ADR-036](../decisions.md#adr-036)
adds an automatic sweep that deletes the row and removes the install path once
a `Removed` revision is past `MAISTER_GC_AGE_DAYS` and still unreferenced. It
re-asserts the same guards under `FOR UPDATE`; it only removes (`rm
installedPath`) and NEVER runs `setup.sh` or any package hook. Delivered by the
shared GC sweeper + cron route described in
[`reconciliation-gc.md`](reconciliation-gc.md).

```mermaid
flowchart TD
    Sweep([GC sweeper tick or POST /api/cron/gc]) --> Select[SELECT flow_revisions<br/>WHERE package_status=Removed<br/>AND removed-age > MAISTER_GC_AGE_DAYS]
    Select --> Lock[SELECT FOR UPDATE]
    Lock --> Ref{zero runs.flow_revision_id<br/>AND zero flows.enabled_revision_id?}
    Ref -- no --> Skip[skip: still referenced]
    Ref -- yes --> Delete[DELETE row + rm installedPath recursive force]
    Delete --> Done([next row])
```

## Version binding and authored→executable bridge (Implemented; `latest` resolution pending)

**(Designed)** `flows.version_binding` (`pinned | latest`, default `latest`) controls
how `launchRun` resolves the effective revision at launch time (ADR-068/068; see
[`flow-studio.md`](flow-studio.md)):

- `pinned` → use `flows.enabled_revision_id` (the enablement pointer, unchanged).
- `latest` → resolve the newest **PUBLISHED** `flow_revisions` row for the
  `flow_ref_id`, **never a draft**; authored-origin revision wins on tie when an
  authored and a git revision share the same newest published timestamp.

The resolved revision is passed through the existing trust / setup / engine-compat
guards, then snapshotted into `runs.resolved_capability_set` (immutable for the
run's lifetime; a mid-run publish cannot mutate an in-flight run).

**(Designed)** The **authored→executable bridge** (`installAuthoredFlowPackageBridge`) turns an authored `flow` draft into a runnable `flows` + `flow_revisions` row. It is called by the in-app publish-local route and parameterized with `trustStatus=trusted_by_policy` and `exec_trust=untrusted` on the produced `flow_revisions` row. Two independent trust axes govern execution:

- `flows.trustStatus` (LOGIC, pre-existing): `untrusted | trusted | trusted_by_policy`. Gates launch precondition #9.
- `flow_revisions.exec_trust` (EXECUTABLE, new — ADR-069): `untrusted | trusted`. Gates `runRevisionSetup` (setup.sh) AND MCP stdio `command` spawn. An explicit `POST trust-executable` flip is required — logic-trust alone never runs setup.sh or an MCP stdio command.

See ADR-068 (`version_binding`), ADR-069 (`exec_trust`), and [`flow-studio.md`](flow-studio.md).

## Expectations

- The pre-existing loader remains the low-level installer, but the ADR-021
  lifecycle layer adds product lifecycle state above it.
- Tags are user-facing pins. Resolved git SHA for git sources, local package
  content digest for local/authored sources, and manifest digest are runtime
  truth.
- Installed package revisions are immutable and can coexist for the same Flow
  id.
- New runs use the project-enabled package revision.
- Active and completed runs keep using the revision snapshotted into
  `runs.flow_revision`, regardless of later upgrade, rollback, disable, or
  deprecation.
- Package install validates manifest schema, package contract, compatibility
  range, declared capabilities, gates, artifacts, setup hooks, and external
  operation needs before enablement.
- Authored package export validates the same manifest/graph/package-file
  invariants before producing portable bytes.
- Authored export does not mutate `flow_revisions`, `flows`, trust decisions,
  setup state, or run launch preconditions.
- Setup scripts are revision-scoped, idempotent, and run only after trust
  confirmation.
- Install/upgrade UI shows source, version, resolved revision, manifest digest,
  compatibility result, trust status, setup status, declared nodes, artifacts,
  gates, capabilities, shipped skills/agents, and active run references.
- Upgrade preview shows added, removed, and changed package contract elements.
- Rollback changes project enablement only. It does not mutate existing runs or
  delete the newer package revision.
- Package removal is refused while any run references the revision.
- **(Implemented)** Flow-revision GC MUST delete a `flow_revisions` row and
  its install path ONLY when `package_status='Removed'`, past
  `MAISTER_GC_AGE_DAYS`, with zero `runs.flow_revision_id` and zero
  `flows.enabled_revision_id` references re-asserted under `FOR UPDATE`; it only
  removes bytes and NEVER runs `setup.sh`. See
  [`reconciliation-gc.md`](reconciliation-gc.md).
- Full marketplace, signatures, reputation, dependency solving, org-wide
  package policy, and automatic rollout remain deferred.

## Launch precondition refusals

At `POST /api/runs`, after resolving the project-enabled revision via
`flows.enabled_revision_id`, launch refuses before any workspace creation:

| Condition                                                                                            | `MaisterError` code | HTTP |
| ---------------------------------------------------------------------------------------------------- | ------------------- | ---- |
| `flows.enabled_revision_id` is null                                                                  | `PRECONDITION`      | 409  |
| `flows.enablement_state` in `{Disabled, Failed}`                                                     | `PRECONDITION`      | 409  |
| `flows.trust_status = untrusted`                                                                     | `PRECONDITION`      | 409  |
| revision `setup_status` in `{pending, failed}`                                                       | `PRECONDITION`      | 409  |
| engine/schema incompatible (`compat` vs `MAISTER_ENGINE_VERSION` / `SUPPORTED_FLOW_SCHEMA_VERSIONS`) | `CONFIG`            | 422  |

On success the run snapshots `runs.flow_revision_id` (plus the existing
`flow_version` / `flow_revision` text columns) and the runner resolves the
manifest + install path from that pinned revision.

## Edge cases

- **Clone/fetch fails** -> `FLOW_INSTALL` with source, version, stage, exit
  status, and captured output.
- **Manifest invalid** -> `CONFIG`; package revision cannot be enabled.
- **Setup script exits non-zero** -> the revision transitions to
  `package_status='Failed'` (`setup_status='failed'`) and enable is refused with
  `PRECONDITION`. Setup runs only after trust (auto-enable for trusted-by-policy,
  or the explicit enable step), never during install.
- **Resolved revision differs for the same tag** -> install as a new immutable
  revision; do not overwrite the old revision.
- **Package requires unsupported MAIster engine/API/capability** -> revision
  is installed for inspection but cannot be enabled.
- **Launch references disabled/failed/untrusted package** -> `PRECONDITION`
  before workspace creation.
- **Remove referenced revision** -> `PRECONDITION`; keep revision until no run
  references it.
- **(Implemented) GC of a still-referenced `Removed` revision** -> the FK
  re-assert under `FOR UPDATE` finds a reference and the sweep SKIPS the row,
  leaving the bytes until it is genuinely unreferenced. No error raised.
- **Rollback target incompatible with current project config** ->
  `PRECONDITION`; user must resolve config/capability mismatch first.
- **Authored package publish/export invalid** -> validation refusal; authored
  content remains a draft or inert local revision and cannot become executable.

## Installed-package viewer and reachability (Implemented, Flow Studio Phase 2)

**(Implemented, [ADR-075](../decisions.md#adr-075))** An installed (git-pinned)
package becomes browsable from the project UI. Raw `flow.yaml` text and bundled
artifact files exist ONLY on disk at `flow_revisions.installed_path`; the
read-only graph compiles from the DB `manifest` (digest-pinned, survives disk
loss). The fork-to-edit, per-kind artifact editors, and content-validation gate
live in [`flow-studio.md`](flow-studio.md) (this section covers viewing +
information architecture only).

- **Viewer route** — NEW project-scoped RSC page
  `/projects/{slug}/packages/{flowRefId}` (the URL segment is the human-readable
  `flow_ref_id`, unique per project via `(project_id, flow_ref_id)`, never a row
  UUID). Authz `requireProjectAction(projectId, "readRepoFiles")` (member — same
  bar as the workbench file browser). NO new GET content API routes: the server
  component reads disk directly (ADR-066 RSC-reads precedent), so the query
  params below are documented here, NOT in OpenAPI.
- **`?rev=<revisionId>`** selects a revision within the project's Flow.
  A revision from a different source or ref requires the matching Run
  pin described below. The default is `flows.enabled_revision_id`.
- **`?file=<relPath>`** — UNTRUSTED → a `repoRelPathSchema`-shaped zod (no
  NUL/absolute/`..`/leading `-`) BEFORE any fs call, then lexical `path.resolve`
  prefix + `realpath` symlink-escape confinement under `installed_path`, then a
  1 MiB size cap and NUL/UTF-8 binary detection → `text | binary | too-large |
  not-found | bundle-missing`.
- **Degraded-disk mode** — a missing `installed_path` still renders header
  metadata + the static graph from the DB `manifest`, with a typed "bundle not
  available on disk" files state. The page NEVER throws on disk loss.
- **Reachability (IA)** — the `flows-panel` + `flow-packages-panel` decoy cards
  (`<div className="cursor-pointer">` that navigate nowhere) become
  `<Link href="/projects/{slug}/packages/{flowRefId}">`; admin action buttons keep
  working via stop-propagation. The `/flows` installed-package card targets the
  viewer; the project flows tab gains a `manageCatalog`-gated "New flow" entry
  (`/flows/new?project={slug}`). `installed_path` (an absolute server path) is
  NEVER projected to any client surface, prop, log, or error.

```mermaid
flowchart LR
    Card([Packages tab card]) -->|click| Viewer[/projects/slug/packages/flowRefId/]
    Viewer --> Auth[readRepoFiles gate]
    Auth --> Graph[static graph from DB manifest]
    Auth --> Yaml[raw flow.yaml from disk]
    Auth --> Filelist[artifact file list from disk]
    Viewer -->|manageCatalog| Fork[Fork to edit button]
    Fork --> Editor[authored flow draft editor]
```

### Studio address and provenance (Implemented)

An installed revision is addressed by exported package name and the existing
`package_installs.id`. Every Studio package content page checks the active
account before resolving the ID or reading content. Inactive and
password-reset-required accounts receive the existing protected-page refusal.
The viewer resolves the ID against installed catalog entries with that name. The project Flow viewer
also requires `readRepoFiles` for its project and scopes the revision to its
existing source guard.

| Selection | Result |
| --- | --- |
| Exact name and one installed ID | Render that revision's inventory and content. Keep its ID on member, tab, page, back and action links. |
| ID absent and one source | Redirect the page to the first catalog version for that source. |
| ID absent and multiple sources | Display linked source/version choices on the package or member page. |
| Explicit ID empty, repeated, invalid, unknown, removed or mismatched | Return not found. |

An attachment links to its installed revision. A Flow selection matches the
selected revision's SHA, bundle source, manifest member and version label after
the attachment's tag normalization. A matching project attachment takes
precedence. Without one, the Studio link requires a unique matching install.
The project viewer uses the physical ref. Its Studio link uses the matched
source member's local ID. An explicit historical revision with a different
source or ref requires a Run pinned to that revision on the same project
and Flow row. This includes a bare ref after an upgrade and a controlled
evaluation of an upstream package with the same manifest member name
as a local fork. A matching Flow ref or revision ID alone grants no
access. Default selection still uses the current source and enabled revision.
When Studio attribution is unavailable, keep the authorized revision view and
explain why Studio is unavailable. Existing Runs resolve their persisted Flow
revision and SHA (UX-01A–D).

## Plan-review source compatibility (Implemented — ADR-137)

Only the released source Flow definitions that actually perform Plan review are
migrated. Package installation remains content-addressed by resolved SHA; a
reinstall or a new tag cannot mutate an active run's manifest or artifact
contract. Fixture copies are engine tests, never package-release sources.
## Linked artifacts

- Decision: [`../decisions.md` ADR-021](../decisions.md#adr-021-flow-package-lifecycle-multi-revision-trust-and-compatibility)
  — multi-revision model, trust policy, compatibility scope, microsoft/apm evaluation.
- Roadmap: [`../../.ai-factory/ROADMAP.md`](../../.ai-factory/ROADMAP.md) M10.
- DB schema: [`../database-schema.md`](../database-schema.md) (`flow_revisions`,
  `flows.*`, `runs.flow_revision_id`), migration `0007`.
- Flow DSL: [`../flow-dsl.md`](../flow-dsl.md) (manifest contract fields).
- Configuration: [`../configuration.md`](../configuration.md)
  (`MAISTER_TRUSTED_FLOW_SOURCE_PREFIXES`).
- Web API: [`../api/web.openapi.yaml`](../api/web.openapi.yaml)
  (`/api/projects/{slug}/flow-packages/*`).
- Related domains: [`flows.md`](flows.md), [`projects.md`](projects.md),
  [`runs.md`](runs.md), [`external-operations.md`](external-operations.md).

Registration dependency processing follows the [dependency lifecycle](project-dependency-installation.md).
