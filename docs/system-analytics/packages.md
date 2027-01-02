# Packages domain

## Purpose

Packages are the multi-flow distribution unit above the per-revision install
substrate of [`flow-packages.md`](flow-packages.md): one git-monorepo source
ships several flows plus the capability content they need (skills, agents, MCP
server templates, restriction path-sets) under a single
`maister-package.yaml` manifest and a single per-package version tag. This
domain covers platform package sources, version discovery, package
installation, per-project attachment/detach/upgrade, package-level trust, local
versions, and the `maister.yaml packages[]` registration and reviewed-export contract
(ADR-088). Everything below is **(Implemented)** — shipped by the
`feature/package-management` plan — except the pieces tagged
**(ADR-132)**: source kinds (`git | local`), digest-as-version discovery for
local sources, the by-kind update-available carve, and the per-source publish
base branch. Per-revision install/trust mechanics stay in
[`flow-packages.md`](flow-packages.md) and are referenced, not restated.

## Cut-over package compatibility (ADR-131 — Implemented)

Direct Flow-package installation maps legacy members to FLOW_INSTALL/502.
Admin package ingestion maps member-manifest validation to CONFIG/422 while
transport clone/copy failures remain FLOW_INSTALL. Enable, upgrade and
rollback refuse a legacy target with CONFIG/422 and never change the enabled
revision pointer or cached manifest. A graph member whose declared engine range
excludes this host remains inspectable but receives the distinct typed
`engine_incompatible` reason at stored/executable boundaries. Reads return
typed incompatibility.

## Domain entities

- **Package source** — a configured package location (`package_sources` row,
  platform scope): `kind` (`'git' | 'local'`, ADR-132), `url` holding the
  location string (git URL for `kind: 'git'`; **absolute host directory
  path** for `kind: 'local'`), optional per-source `base_branch` (git
  sources only — the publish PR base, ADR-132), enabled flag, cached
  `discovered` snapshot, `last_checked_at`. Local sources never appear as
  publish targets and are admin-registered only.
- **Default package source** — a `package_sources` row ensured at web boot from
  `MAISTER_DEFAULT_PACKAGE_SOURCES` (unset → the built-in maister-plugins github
  repo; see [`../configuration.md`](../configuration.md)). Insert-only and
  idempotent; an admin disable/delete of a default row is honored on later boots.
  Carries a localized "Built-in" badge in `/settings` (URL exact-match against
  the env list; `note` stays null — no DB text).
- **Discovered package** — a `packages/<name>/maister-package.yaml` found in a
  source's default branch, plus its `<name>/vX.Y.Z` tags (cached jsonb on the
  source row; not separately persisted).
- **Package install** — an immutable installed package revision
  (`package_installs` row): source URL, name, version label, resolved revision
  (tag SHA or local content digest), manifest + inventory, install path, trust
  state.
- **Project package attachment** — per-project enablement of one package
  install (`project_package_attachments` row); member `flows` and
  `capability_imports` rows join the group via nullable `package_install_id`
  FKs (ERD: [`../db/projects-domain.md`](../db/projects-domain.md)).
- **Local version** — a package install whose source is a local directory;
  version label `local-<digest12>`, content-digest addressed.
- **Package manifest** — `maister-package.yaml` v1 (schema:
  [`../configuration.md`](../configuration.md)): `flows[]`, `capabilities[]`,
  `mcps[]` templates, `restrictions[]` path-sets, package metadata. An
  `mcps[]` entry's `env` accepts the legacy `env:NAME` string list (normalized at
  load to a map) or a `Record<name, value>` map, plus optional `headers` and
  `bearerTokenEnv` (http only) — all under the shared `literal | env:NAME`
  grammar (ADR-179).

## State machine

A package install reuses the revision lifecycle vocabulary of
[`flow-packages.md`](flow-packages.md) (`Installing → Installed | Failed`,
`Removed` via GC). The per-project **attachment** lifecycle is new:

```mermaid
stateDiagram-v2
    [*] --> Attached: attach (one tx, group rows written)
    Attached --> UpdateAvailable: newer matching tag discovered
    UpdateAvailable --> Attached: upgrade (group pointer flip)
    Attached --> [*]: detach (guarded, one tx)
    UpdateAvailable --> [*]: detach (guarded, one tx)
```

## Process flows

### Discovery (refresh button / startup debounce)

Per enabled source: tag listing plus a shallow manifest scan; failures degrade
to the cached snapshot and never block the catalog page.

```mermaid
sequenceDiagram
    actor A as Admin (or startup sweep)
    participant W as Web tier
    participant G as Git host
    participant DB as Postgres

    A->>W: refresh source
    W->>G: git ls-remote --tags url
    W->>G: shallow clone default branch (tmp)
    W->>W: scan packages star maister-package.yaml
    alt success
        W->>DB: UPDATE package_sources SET discovered, last_checked_at
    else any git/scan failure
        W->>DB: keep stale discovered snapshot
        W-->>A: degraded result + WARN (redacted cause)
    end
```

The startup path first ensures the env-driven default source row(s)
(`MAISTER_DEFAULT_PACKAGE_SOURCES`, insert-only and idempotent — see
Expectations), then runs the same refresh for enabled sources whose
`last_checked_at` is null or older than `MAISTER_PACKAGE_DISCOVERY_STALE_HOURS`
(default 24), sequentially, fire-and-forget. Freshly-seeded default rows (null
`last_checked_at`) are therefore swept on the same boot.

### Local source discovery (ADR-132 — `kind: 'local'`)

A `kind: 'local'` source mirrors git discovery semantics over a host
directory, without git: registration validates server-side that the path is
absolute, exists, and contains `maister-package.yaml` at the root OR ≥ 1
`packages/*/maister-package.yaml` (monorepo layout) — violations are
`MaisterError("CONFIG")` naming the failed check. Refresh (the same
`/{id}/refresh` route) walks the directory, re-digests each package dir
(content digest), and writes `discovered` entries `{name, dir, tags: []}`
with a digest-derived version label `local-<digest12>` (the same sentinel
family as Studio cuts).

**Digest-as-version:** the "version" a local source offers is always its
PRESENT content digest — installing an older digest is not possible; re-check
surfaces drift instead. Re-check is **on-demand only** (refresh button); no
scheduler wiring (ADR-132 D7). Install resolves through the existing
`isLocalPackageSource` branch of the installer (the stored path is used only
through server-state resolution, never a client-supplied path).

### Install + attach

Install is idempotent and content-addressed (one resolved revision per
package; every member sub-install inherits it). Attach prepares eligible
trusted member setups, then commits the project group and desired pin in one
transaction. A deferred `packages[]` request uses the same preparation and
attachment checks as a manual upgrade. If preparation fails, an existing
attachment remains available at its working revision.

For a historical local package without a content witness, attachment verifies
the cached package against its original local directory revision. For a
historical remote package without that witness, attachment requires access
to its recorded source to verify the revision and package contents. A failed
verification leaves the current attachment in place.

```mermaid
sequenceDiagram
    actor U as Operator
    participant W as Web tier
    participant G as Git host
    participant DB as Postgres
    participant FS as Project repo

    U->>W: install name@tag from source
    W->>G: clone --branch tag --depth 1 (once)
    W->>W: resolve revision (tag SHA | local digest)
    W->>W: load + validate maister-package.yaml
    W->>DB: package_installs two-phase Installing to Installed
    W->>DB: member flow/capability revisions (inherited revision)
    U->>W: attach to project
    W->>W: prepare eligible trusted members and verify setup outcomes
    W->>DB: ONE tx - flows rows + capability_imports + skill/MCP/restriction records + attachment + FK links
    Note over W,DB: a reserved physical Flow ref blocks attachment
    W-->>U: runtime applied, Git unchanged
    Note over U,FS: reviewed persistence is a separate explicit operation
```

### Member names

The [package namespace decision](../decisions/adr-254.md) applies to skills
and Flows. A project attaches one revision per package name. The local
`flows[].id` still matches `flow.yaml`'s `name`. The skill slug still comes
from the directory under a declared capability's `skills/`. Separate packages
can export equal local names even at the same Git revision.

| Kind | Local reference | Qualified reference | Physical name |
| --- | --- | --- | --- |
| Flow | `review` | `team-api:review` | `team-api-f-review` |
| Skill | `@skill:check` | `@skill:team-api:check` | `team-api-s-check` |

The [alias functions](../../runtime/package-names.ts) insert a complete
separator segment, `f` for a Flow or `s` for a skill. In the package part
only, extend every segment made entirely of `s` or entirely of `f` by one
copy of that letter, for **both** kinds. The first unescaped marker
therefore identifies the boundary and the kind. Local IDs and package
names stay unchanged in the manifest.

- Skill `a:b-f-c` becomes `a-s-b-f-c`.
- Flow `a-s-b:c` becomes `a-ss-b-f-c`.
- Skill `a-ss-f:check` becomes `a-sss-ff-s-check`.

Physical names use lowercase ASCII alphanumeric segments joined by single
hyphens, up to 63 characters. If either input falls outside that grammar or
the result would be too long, the mapping reserves the prefix `s-s-` or
`f-f-` and appends a bounded readable hint when possible and a deterministic
digest of the original tuple. A version change alone leaves the name stable.
Store the mapping with its owner and resolve against it, including for
shortened names.

For new attachments, the physical Flow ref identifies the project link and
the immutable revision cache entry together with the resolved revision.
An existing bare Flow ref remains usable on its original attachment.
Upgrading a retained member preserves its Flow row ID, retires its previous
link when necessary and publishes the new link. Historical revisions keep
their original identities. See [Flow references](flow-packages.md#flow-references)
and [session inventory](capabilities.md#project-run-capability-inventory).

### Detach / upgrade / trust

- **Detach**: apply the attachment-pinning contract below under run row locks
  in the deletion transaction; otherwise remove the attachment, member `flows`
  rows and ingested MCP/restriction records. Clear only the mutable `runs.flow_id`
  association and obsolete `tasks.flow_id` launch selection before deleting
  member rows (`runs.flow_id` cascades and `tasks.flow_id` restricts); retain runs,
  outcomes, immutable revision pins, dependent evidence and workspace/archive
  references. Revision removal and GC still refuse every referenced revision
  ([`reconciliation-gc.md`](reconciliation-gc.md)).
- **Upgrade**: install the newer revision beside the old one, then one
  transaction flips the group pointers. In-flight runs of retained members
  keep their pinned revisions. Removing a member applies the same
  [attachment-pinning checks](#attachment-pinning-lifecycle) as detach and
  retains the completed Run's original Flow witness and pinned manifest.
  The same operation supports downgrade. Git pins change only through
  [reviewed persistence](project-config-persistence.md).
- **Trust**: one operator decision per package revision, gated on the
  **global `admin` role** — the fan-out crosses every project attached to the
  install, so project-scoped `managePackages` is not sufficient. The same
  transaction fans `trust_status`/`exec_trust` onto every member
  `flow_revisions` + `capability_imports` row, THEN the existing post-trust
  setup path runs per-member `setup.sh` (never at install — fetch and execute
  stay physically separate, ADR-021/ADR-042/ADR-069).
  Native evidence-export members remain `Installed` after this operation;
  enable their exact revisions separately. Trusted-cache reattachment follows
  the same rule. [Native lifecycle](evidence-findings.md#contract-selection-and-frozen-compatibility)
  defines this capability boundary; legacy ready-member auto-enable remains.

### Attachment-pinning lifecycle

`Pending`, `Running`, `NeedsInput`, `NeedsInputIdle`, `HumanWorking`,
`WaitingOnChildren` and `Review` continue to protect their attachment.
`Crashed` also protects it unless all these conditions hold:

- The run has `ended_at` and an immutable `flow_revision_id`. Legacy crashes
  without a revision still need their live Flow manifest and remain protected
  (`historical_revision_missing`); archive metadata cannot substitute for it.
- Every applicable workspace has both `archived_at` and `removed_at`.
  `archived_at` alone is preservation-in-progress, not completed removal.
- Preservation is recorded as `not_needed` for a clean tree, or both
  `archived_branch` and `archived_commit` are retained.
- No lifecycle operation is claiming or failed, and no live promotion owns
  the workspace. An expired claim still needs reconciliation before detach.
- No active execution assignment, unconfirmed session incarnation (including
  `lost`), or open execution command exists. Checkpointed/exited/crashed/deleted
  incarnations describe stopped processes; retained session handles are history.
- Shared worktree users resolve their allocator's workspace even when they own
  no workspace row. All shared siblings must be ended, terminal and quiescent;
  all their workspace records must satisfy the same archive checks.

`Failed`, `Abandoned` and `Done` remain nonblocking outcomes, while active
execution evidence independently blocks detach for every status. Refusals expose
run IDs, statuses and precise reason tokens in `details.blockers`, also logged
at the package boundary; reconcile execution, complete archival or resolve
recovery before retrying.

Backward compatibility requires no outcome rewrite or revision unpinning.
Existing archived rows without a preservation outcome qualify when both Git
references and finalized removal are recorded. Incomplete legacy records remain
protected and require lifecycle reconciliation; do not infer removal from an
archive timestamp. No archive ref or snapshot is deleted by package mutation.

Run locks serialize the decision with recovery and reattach's lifecycle claim.
If recovery commits first, detach sees its new status/assignment; if detach
commits first, removed workspaces still refuse direct recovery. Explicit reattach
remains supported through retained branch/archive references, then recovery uses
the retained immutable revision independently of current package enablement.
For a [primary Flow](../db/runs-domain.md#direct-task-assignment-primary-ownership-implemented--adr-255-migration-0553)
the execution witness keeps the original Flow ID throughout redispatch.
Upgrade remains an allowed group-pointer change for in-flight runs; it does not
remove their immutable runtime bundles. Revision retention guards remain stricter
than attachment protection and include every historical run reference.

### Crash windows (attach path)

| Window | Reachable state | Recovery |
| --- | --- | --- |
| Install done, attach tx not committed | Orphan package install | Harmless; reused on retry or swept by GC when unreferenced |
| Attach tx committed, configuration not saved to Git | Runtime applied, export pending | Explicit preview and configuration commit; package mutation retry does not write YAML |
| Trust tx committed, setup not yet run | Members trusted, `setup_status='pending'` | The declaration records outstanding setup. The worker resumes safe work. Project settings offer retry for a known failure and confirmed recovery for an uncertain dispatch. |

## Expectations

- Exactly one `package_installs` row per `(source_url, name,
resolved_revision)`; installed package revisions are immutable.
- Attach group writes — member `flows` rows, `capability_imports`,
  MCP/restriction ingestion, `project_package_attachments`,
  `package_install_id` FK links — MUST commit in ONE transaction, on the UI
  attach path and the registration `packages[]` bootstrap alike.
- Attach MUST refuse with `MaisterError("CONFLICT")` when another owner
  already reserves the physical Flow ref. Equal package-local IDs in
  different packages MUST coexist.
- Platform installation only fetches and validates material. A trusted
  attachment stages eligible setup before publishing the group. An
  untrusted member awaits an explicit trust decision and its recorded setup.
- A package trust decision MUST fan `trust_status`/`exec_trust` to ALL member
  rows in the same transaction and MUST require the global `admin` role.
- Every member sub-install MUST record the package's resolved revision (tag
  SHA or content digest) as `flow_revisions.resolved_revision` — never the
  `"unknown"` sentinel.
- Package mutations MUST leave the manifest, caller index and HEAD unchanged.
  Exportable changes advance the project revision; an accepted publication
  fences concurrent export mutations with actionable CONFLICT/409.
- Reviewed persistence exports pins without installing, trusting or ingesting
  packages. Local sources that cannot reproduce the attached revision refuse
  export explicitly while runtime attachments remain usable.
- Detach MUST apply the [attachment-pinning contract](#attachment-pinning-lifecycle),
  including older revisions still associated with the member Flow after an upgrade.
- Upgrade MUST preserve the revisions of in-flight runs on retained members
  and refuse removal of any member that still has a blocking Run.
- Per-source discovery failure MUST degrade to the cached `discovered`
  snapshot with a WARN and never block the catalog surface.
- The web-boot default-source ensure MUST insert each
  `MAISTER_DEFAULT_PACKAGE_SOURCES` URL (unset → the built-in default) as a
  `package_sources` row only when absent (insert-only on the `url` unique
  index), MUST NEVER re-enable or edit an existing row, and MUST ensure nothing
  when the value is empty (opt-out); a seeded row's `note` MUST be null.
- MCP templates and restriction records ingested on attach MUST be removed on
  detach only for rows the detached install owns (`material.packageInstallId`)
  and recreated on re-attach (SET / CLEAR / re-SET symmetric).
- `packages[].version` accepts `/` (tag form `<name>/vX.Y.Z`); member
  sub-installs receive the path-safe label (`/` → `-`) because
  `versionTagSchema` forbids slashes.
- (ADR-132) The update-available carve is by SOURCE KIND: for attachments
  whose install belongs to a `kind: 'local'` source, discovered digest ≠
  pinned digest ⇒ update available with upgrade target `local-<newDigest12>`;
  Studio-cut installs (no source row) keep the existing `local-*` skip. Kind
  guards are allow-lists (`kind === 'local'` / `kind === 'git'`), never
  `!== 'git'` complements.
- (ADR-132) `kind: 'local'` source registration MUST be
  `requireGlobalRole("admin")`-gated and MUST validate the path server-side
  (absolute + exists + manifest layout) BEFORE persistence; local sources
  resolve `trusted_by_policy` (deliberate — the admin gate is the trust
  boundary), and the fetch → trust → execute ordering is unchanged.
- (ADR-132) `getPublishOptions` MUST offer only `kind: 'git'` sources as
  publish targets; `package_sources.base_branch` (git sources only) feeds the
  publish PR base
  (`package_sources.base_branch ?? gitRemoteDefaultBranch(...) ?? "main"`).

## Edge cases

- **`git ls-remote` / clone failure during discovery** → degraded refresh
  result (stale cache + WARN); no `MaisterError` surfaces to the page.
- **`maister-package.yaml` invalid (schema, dup ids, escape path, bad
  `env:NAME` ref)** → `MaisterError("CONFIG")`; nothing installed.
- **Manifest `flows[].id` ≠ the referenced `flow.yaml` `name`** →
  `MaisterError("CONFIG")` from the package installer.
- **Package install clone/copy failure** → `MaisterError("FLOW_INSTALL")`
  (stage-tagged, ADR-021 shape).
- **A standalone Flow reserves a package member's generated ref** →
  `MaisterError("CONFLICT")`, no partial group. A shared local name alone
  does not reserve the generated ref.
- **Attach when another attached package already provides the same
  `(kind, id)` MCP/restriction record** → `MaisterError("CONFLICT")`, no
  partial group (same-id different-kind records coexist).
- **Detach while a member revision is run-pinned** →
  `MaisterError("PRECONDITION")`.
- **Source delete while installs from it are attached** →
  `MaisterError("CONFLICT")` (usage guard).
- **Repository target unavailable or unwritable** → package changes still apply
  to runtime without file writes; the separate persistence preview/commit
  reports the relevant refusal through its operation receipt.
- **Registration `packages[]` id colliding with `flows[]` /
  `capability_imports[]` ids** → `MaisterError("CONFIG")` at config load.
- **(ADR-132) Local source path relative / missing / no manifest at root nor
  `packages/*/`** → `MaisterError("CONFIG")` naming the failed validation;
  nothing persisted.
- **(ADR-132) Local source dir mutated after install** → the pinned install is
  untouched (content-addressed); on-demand re-check re-digests and flips
  `updateAvailable` for attachments on that source; a refresh with no byte
  change is idempotent (digest stable).
- **(ADR-132) Publish attempted against a `kind: 'local'` source** → not
  offered by `getPublishOptions`; a forged `targetSourceId` fails the
  allow-list with `MaisterError("CONFLICT")`.

## Trust-confirmation presentation contract (Implemented)

Before a global administrator confirms the existing trust operation, the UI
may show an advisory snapshot count of affected projects. The count is
`COUNT(DISTINCT project_package_attachments.project_id)` for the exact selected
`package_install_id`; attachments for another install and multiple member
revisions of the same install are not double-counted.

The count is read-model copy, not an authorization or concurrency decision.
The existing global-admin route remains authoritative and keeps its request
payload and trust fan-out semantics unchanged if attachments change between
the read and confirmation. Cancel sends no trust request.

## Plan-review package releases (Implemented — ADR-137)

The AIF release is `aif/v2.5.0` (`e25937f`) and the superpowers release is
`superpowers/v1.2.0` (`0fecf20`). Each source declares engine 3.1.0 and its
artifact contract; historic tags, installs, and SHA-pinned runs remain
unchanged.

## Linked artifacts

- Decision: [`../decisions.md` ADR-088](../decisions.md#adr-088-multi-flow-package-management)
  (+ amended [ADR-021](../decisions.md#adr-021-flow-package-lifecycle-multi-revision-trust-and-compatibility);
  source kinds + digest-as-version + publish base:
  [ADR-132](../decisions.md#adr-132-forked-package-loop--ephemeral-pins-package-experiment-axis-local-sources-upstream-sync)).
- Design: `docs/pv/package-management.md` (owner-approved target picture).
- Revision substrate: [`flow-packages.md`](flow-packages.md);
  flow entity/install pipeline: [`flows.md`](flows.md),
  [`../flow-installer.md`](../flow-installer.md).
- Config contract: [`../configuration.md`](../configuration.md)
  (`packages[]`, `maister-package.yaml` v1,
  `MAISTER_PACKAGE_DISCOVERY_STALE_HOURS`).
- ERD: [`../db/projects-domain.md`](../db/projects-domain.md),
  [`../database-schema.md`](../database-schema.md).
- Web API: [`../api/web.openapi.yaml`](../api/web.openapi.yaml)
  (`/api/admin/package-sources*`, `/api/admin/package-installs`,
  `/api/projects/{slug}/packages*`).
- AIF package content: the `maister-plugins` repo (`packages/aif`,
  release `aif/v2.5.0` at `e25937f`); consumption notes in
  [`../flow-aif-plugin.md`](../flow-aif-plugin.md).

Registration dependency processing follows the [dependency lifecycle](project-dependency-installation.md).
