[← Error Taxonomy](error-taxonomy.md) · [Back to README](../README.md)

# Configuration

Platform runtime settings plus two manifests define how MAIster runs:

- **Platform runtime config** — operator-managed ACP runners, adapter
  diagnostics, and the required platform default runner. Stored by
  MAIster, not inside project repos.
- **`maister.yaml` v2** — per-project: project metadata, project default runner
  binding, Flow plugin bindings, Flow default runner bindings, capabilities,
  and role registries. Lives in the registered repo root.
- **`flow.yaml` v1** — per-Flow-plugin: the typed `nodes[]` graph, transitions,
  gates, runner targets, and optional `setup.sh`. Lives in each plugin's git
  repo.

Plus environment variables for the server tier itself.

Project and Flow validators live in `web/lib/config.ts` (zod schemas in
`web/lib/config.schema.ts`). Platform runtime validators live in the
ACP-runner platform module. Every malformed config failure path throws
[`MaisterError({ code: "CONFIG" })`](error-taxonomy.md).

## Platform runtime config

Platform ACP runners are canonical launch profiles. Projects and Flows only
reference their ids.

```yaml
platform:
  default_runner: claude-code

acp_runners:
  - id: claude-code
    adapter: claude
    model: claude-sonnet-4-6
    provider:
      kind: anthropic
    permission_policy: default

  - id: claude-code-env-router
    adapter: claude
    model: glm-5.1
    provider:
      kind: anthropic_compatible
      base_url: https://api.z.ai/api/anthropic
      auth_token: env:ZAI_API_KEY
    permission_policy: default

  - id: codex-openai
    adapter: codex
    model: gpt-6-astra
    provider:
      kind: openai
    permission_policy: default

  - id: gemini-cli
    adapter: gemini
    model: gemini-2.5-pro
    provider:
      kind: google_gemini
    permission_policy: default

  - id: opencode-native
    adapter: opencode
    model: opencode-native
    provider:
      kind: agent_native
    permission_policy: default

  - id: mimo-code-native
    adapter: mimo
    model: mimo-native
    provider:
      kind: agent_native
    permission_policy: default

  - id: agy-native
    adapter: agy
    model: gemini-4-neon
    provider:
      kind: agent_native
    permission_policy: default
```

Rules:

- `platform.default_runner` is required and must reference one enabled runner.
- `acp_runners[].adapter` resolves against the code-owned adapter registry.
- `capability_agent` is derived from the adapter registry and captured in
  launch snapshots. Operators do not enter it manually.
- Secret values are references such as `env:NAME`, never literal tokens.
- `acp_runners[].env` is an editable child-process env override map. Keys are
  env vars passed to the spawned ACP adapter. Values in the `env:NAME` form
  resolve from the supervisor process environment at launch.
- An explicit Claude runner model takes precedence over `ANTHROPIC_MODEL`
  in the runner environment. With `model: default`, Claude uses its
  environment and provider routing.
- Unsupported provider/policy combinations are saved only as
  `NotReady` with reason codes, or are rejected when they would create an
  invalid default.
- Gemini/OpenCode/MiMo/Antigravity (`agy`) runner rows are first-class catalog entries, but production
  readiness is still gated by supervisor diagnostics and adapter smoke evidence;
  they are never silently substituted with Claude/Codex.
- Admin APIs and UI may show secret ref names and readiness reason codes, but
  never raw token values or generated config bodies.

### MCP capability template — `platform_mcp_servers` (Implemented)

**(Implemented — ADR-065; value model ADR-179)** Platform MCP servers are stored
in the `platform_mcp_servers` table (admin-only CRUD, mirrors
`platform_acp_runners`). The transport field is discriminated:

| `transport`    | Required fields | Optional fields                      |
| -------------- | --------------- | ------------------------------------ |
| `stdio`        | `command`       | `args`, `env`, `description`          |
| `sse` (legacy) | `url`           | `headers`, `bearer_token_env`, `description` |
| `http`         | `url`           | `headers`, `bearer_token_env`, `description` |

Normalization is by transport and is enforced, not silently applied: `stdio`
drops `url`/`headers`/`bearer_token_env`, and `sse`/`http` drop
`command`/`args`/`env`. `sse` is legacy — deprecated by MCP 2025-03-26 and
absent from the ACP v2 schema — and `codex` cannot use it at all.

#### MCP value grammar (Implemented — ADR-179)

`env` and `headers` are `Record<name, value>` maps keyed by the name the
**server** reads. Every value is **whole-value**: there is no interpolation.

| Value | Class | Accepted | Resolution on the execution host |
| ----- | ----- | -------- | -------------------------------- |
| does not start with `env:` | literal | yes — warned in the UI under a secret-shaped key | passed verbatim; `${X}` reaches the server unchanged |
| `env:NAME` matching `^env:[A-Za-z_][A-Za-z0-9_]*$` | env-ref | yes | `process.env[NAME] ?? ""` |
| starts with `env:`, fails that regex | malformed | no — `CONFIG` 422 naming the field | never reaches resolution |

`^env:[A-Za-z_][A-Za-z0-9_]*$` is the **reference grammar** for the whole
product — MCP values, runner `env` values, package manifest `mcps[]` values, and
binding overlay values all use it. Keys: env names
`^[A-Za-z_][A-Za-z0-9_]*$`; header names are RFC 7230 tokens
`^[!#$%&'*+.^_\x60|~0-9A-Za-z-]+$`. A **literal** header value is additionally
held to the RFC 7230 field-value alphabet, so a CR/LF injection is refused at
write rather than discovered as a runtime request failure.

`bearer_token_env` is an `env:NAME` reference (sse/http only) that the host
composes into `Authorization: Bearer <value>` and appends **LAST**. Declaring it
alongside an `Authorization` header row is refused (`CONFIG` 422 web-side,
`PRECONDITION` 409 supervisor-side) — the MCP authorization spec fixes one
source of truth for that header.

The value behind a **reference** MUST NEVER be stored in `platform_mcp_servers`,
returned in any HTTP response, written to any DB column, or included in an ACP
`session/update` payload visible to the browser; it is resolved on the execution
host at session spawn. This is the same `env:NAME` secret-ref policy used by
`platform_acp_runners` (ADR-044 + ADR-065).

A **literal** value is the operator's declaration that the value is not a
secret. It IS stored and IS returned by catalog reads — that is the point of the
decision. The form shows an inline, non-blocking warning when a literal sits
under a secret-shaped key (an env key with a `_`-delimited segment in `TOKEN`,
`SECRET`, `PASSWORD`, `PASSWD`, `API_KEY`, `APIKEY`, `PRIVATE_KEY`,
`ACCESS_KEY`, or a header named `Authorization`, `Proxy-Authorization`,
`Cookie`, `X-Api-Key`, `X-Auth-Token`; both case-insensitive). The route accepts
it.

**Readiness** is recomputed on every write from host env-ref **presence**
(supervisor `POST /diagnostics/env-refs`, which answers `{name, present}` and
never a value) crossed with supported-agent adapter availability. The names come
from the `env:NAME` values across `env`, `headers` and `bearer_token_env`, so a
literal never produces a readiness reason. A host read failure yields readiness
`Unknown` and the write still commits.

`exec_trust` on the `flow_revisions` row gates MCP stdio `command` spawn: a revision
with `exec_trust=untrusted` MUST NOT spawn a stdio MCP command even if `trustStatus`
is `trusted_by_policy` (logic-trust alone is insufficient — see
[`system-analytics/flow-packages.md`](system-analytics/flow-packages.md) §"Version binding and authored→executable bridge").

**Exposure of `maister.yaml capabilities.mcps[].env/headers` values
(Implemented — ADR-179).** Values declared in a project's `maister.yaml` are
carried into `capability_records.material` as written, under the same grammar —
they are no longer reduced to their names. `maister.yaml` is the operator's own
host file, at the same trust level as `supervisor/.env`. The consequence to
accept before writing a literal there: it is returned by
`GET /api/projects/{slug}/mcp` to every caller that passes the project catalog
read gate (`authorizeCatalogRouteProject`), not only to an admin. Write a
reference (`env:NAME`) for anything that is a secret; the D1 declaration applies
to the literal.

**No new web environment variable is required by the platform MCP catalog.** An
MCP secret travels only as an env-var name; the supervisor resolves it from its
existing `process.env` at spawn. The env table above is unchanged by it, and
`POST /diagnostics/env-refs` introduces no variable of its own —
`MAISTER_DIAGNOSTIC_ENV_REFS` is unrelated and governs only `GET /diagnostics`.

### Project Brain provider config — `platform_runtime_settings` (Implemented, ADR-122)

The Project Brain's embedding + distillation providers are platform-level config
on the singleton `platform_runtime_settings` row, set via admin `/settings →
Brain` (`GET/PATCH /api/admin/brain-settings`):

| Column                  | Meaning                                                                                                                                                          | Default                                                                             |
| ----------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------- |
| `embedding_base_url`    | OpenAI-compatible base URL for `/embeddings`. Also used for distillation when `distill_base_url` is empty. Must be a valid URL.                                  | —                                                                                   |
| `embedding_model`       | Embedding model id.                                                                                                                                              | placeholder (no default — `text-embedding-3-small` is the suggested UI placeholder) |
| `embedding_dimensions`  | Embedding dimensions, capped at 2000 (pgvector HNSW index limit). Changing enqueues a non-destructive reindex generation (never a schema migration).             | placeholder (no default — `1536` is the suggested UI placeholder)                   |
| `embedding_api_key_ref` | `env:NAME` reference to the API-key env var (regex `^env:[A-Za-z_][A-Za-z0-9_]*$`). **Names only** — never the secret.                                           | placeholder (no default — `env:EMBEDDING_API_KEY` is the suggested UI placeholder)  |
| `distill_base_url`      | OpenAI-compatible base URL for `/chat/completions`. Empty falls back to `embedding_base_url`; set this for GLM/Z.ai or another cheaper distillation provider.    | —                                                                                   |
| `distill_model`         | Completion model for harvest distillation (used when harvest distillation runs; lexical-first project Brain activation requires only `assertBrainSchemaApplied` — `ADR-234` Implemented). | —                                                                                   |
| `distill_api_key_ref`   | `env:NAME` reference to the distillation API-key env var. Empty falls back to `embedding_api_key_ref` only when no dedicated distillation provider field is set. | placeholder (no default — `env:GLM_API_KEY` is the suggested UI placeholder)        |

Unlike MCP/runner secrets (resolved supervisor-side), the Brain embedding client
runs in the **web tier** (`web/lib/brain/openai-compatible.ts`), so every
`env:NAME` resolves from the **web** process environment. Provide secret VALUES
as web-tier env vars (for example `EMBEDDING_API_KEY` and `GLM_API_KEY`, see
`.env.example`). Values MUST NEVER be stored in any column, returned in any
response, logged, or streamed — the same `env:NAME` policy as
`platform_mcp_servers` / `platform_acp_runners`. A runtime embedding model **or
dimension** switch is a reindex generation, not a migration. Behavior policy
constants live in `web/lib/brain/policy.ts` (not env, not DB) — including
`ambientMinConfidence` 0.3 (ambient-inject floor, equal to the initial confidence) and `snapshotTtlDays` 30 (the
`brain_snapshots` GC horizon). See
[`system-analytics/project-brain.md`](system-analytics/project-brain.md).

### Personal librarian — `platform_runtime_settings` (Implemented — ADR-185)

The personal librarian is enabled platform-wide on the singleton
`platform_runtime_settings` row (migration `0184`), set by a global admin
through `PATCH /api/admin/platform/librarian {enabled, runnerId?}` — the
Librarian card of the ACP runners settings screen — which answers
`{settings, readiness}`:

| Column | Meaning | Default |
| --- | --- | --- |
| `librarian_enabled` | Admission switch. Disabled refuses new turns with `CONFIG`. Disabling deletes nothing: queued messages stay queued and visible, a running turn finishes or reaches its deadline, admitted operations still reconcile. | `false` |
| `librarian_runner_id` | The platform ACP runner every librarian turn runs on (FK `platform_acp_runners(id) ON DELETE SET NULL`; each turn snapshots it in `librarian_turns.runner_snapshot`). The route accepts only a runner that exists, is enabled and is read-only-capable; its `permission_policy` is never `dangerously_skip_permissions`. Only Claude qualifies in this release; Codex lacks verified built-in host-read denial. With no ready eligible runner — unset, removed (the FK clears it), not ready or ineligible — admission refuses with `EXECUTOR_UNAVAILABLE`. | `NULL` |

The eight `MAISTER_LIBRARIAN_*` / `MAISTER_MAX_CONCURRENT_LIBRARIAN_TURNS`
budgets are environment variables, listed in
[Environment variables](#environment-variables-server-tier). All eight are read
once at web boot (`web/lib/librarian/config.ts`, called from
`instrumentation-node.ts`): a value that is not a positive integer refuses boot
with `CONFIG` naming the variable, and the resolved numbers are logged once. See
[ADR-185](decisions.md#adr-185) and
[`system-analytics/librarian-conversation.md`](system-analytics/librarian-conversation.md).

## `maister.yaml` v2

`maister.yaml` is optional at manual registration. A missing file uses validated
in-memory defaults and leaves `maister_yaml_path` null; a present invalid file
refuses with CONFIG/422. Registration creates no unsolicited manifest. The
[explicit persistence workflow](#explicit-configuration-persistence-implemented--adr-194)
is available for new and existing manifests. Auto-discovery remains manifest-gated.

```yaml
schemaVersion: 2
project:
  name: myapp
  repo_path: /repos/myapp
  default_branch: main # default base/target branch
  branch_prefix: maister/ # default: maister/
  public_branch_template: feature/{task_key}-{slug} # ADR-181; the default
  default_runner: inherit # or a platform ACP runner id
promotion:
  mode: pull_request # local_merge | rebase_merge | pull_request
  remote: origin # for pull_request mode
capabilities:
  mcps:
    - id: github
      source: project
      command: github-mcp-server
      env: # values are literal | env:NAME — see the value grammar above
        GITHUB_TOKEN: env:GITHUB_TOKEN
        GH_HOST: ghe.example.com
      agents: [claude, codex]
  skills:
    - id: aif-implement
      source: git
      url: github.com/org/aif-skills
      version: v1.0.0
      agents: [claude, codex]
  tools:
    - id: shell
      agents:
        claude: Bash
        codex: shell
        gemini: shell
        opencode: shell
        mimo: shell
        agy: shell
      enforceability: enforced
  restrictions:
    - id: no-global-installs
      enforceability: instructed
  settings:
    - id: codex-default-step
      agent: codex
      source: project
      path: .maister/capabilities/codex-default/settings.json
  # Implemented — agent_definitions[] and env_profiles[] below
  agent_definitions:
    - id: claude-strict
      source: project
      agents: [claude]
  env_profiles:
    - id: prod-secrets
      source: project
      agents: [claude, codex]
flow_roles:
  - ref: maintainer
    label: Maintainer
    description: Human user, service, or internal agent that owns reviews
  - ref: qa
    label: QA
# Implemented — capability_imports[] block below
capability_imports:
  - id: aif-skills
    source: github.com/org/maister-aif-skills
    version: v1.0.0
  - id: custom-mcps
    source: github.com/org/maister-custom-mcps
    version: v2.1.0
    trust: explicit # optional: "explicit" forces trust-confirm even for policy-trusted sources
flows:
  - id: bugfix
    source: github.com/org/maister-flow-bugfix
    version: v1.2.3
    runner: inherit
  - id: spec-kit
    source: github.com/org/maister-flow-spec-kit
    version: v0.4.1
    runner: claude-code-env-router # optional platform runner ref
```

### Required fields

| Field             | Rule                                                                                                                                                                                                                                                                                                                                                                |
| ----------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `schemaVersion`   | Must be the integer `2`. Loader refuses on any other value.                                                                                                                                                                                                                                                                                                         |
| `project.name`    | Non-empty string. The `slug` is derived from this (kebab-case).                                                                                                                                                                                                                                                                                                     |
| `flows[].id`      | Unique within the file.                                                                                                                                                                                                                                                                                                                                             |
| `flows[].source`  | Non-empty. Resolved by the Flow loader (`git clone --branch <version>`).                                                                                                                                                                                                                                                                                            |
| `flows[].version` | Tag-pinned (lock semantics). Non-empty. The tag is the user-facing pin; at install the loader records the resolved git commit SHA in `flows.revision` and at run launch snapshots it into `runs.flow_revision`. The runner derives the bundle path from `(flowRefId, flow_revision)`, so a tag re-pointed upstream after the run launched does not affect that run. |

### Optional fields

| Field                    | Default       | Notes                                                                                                                                                                                                                                                                                                                                                                                                                  |
| ------------------------ | ------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `project.repo_path`      | derived       | Optional and ignored since [ADR-025](decisions.md#adr-025-project-repo-onboarding--url-clone-or-local-path-host-credential-auth-configurable-roots). `projects.repo_path` is the **resolved on-disk dir** (the clone target under `MAISTER_REPOS_ROOT`, or the existing local dir), not this manifest field.                                                                                                           |
| `project.default_branch` | `main`        | Default base branch for new runs and default target branch for promotion. `project.main_branch` remains accepted as a backwards-compatible alias until the branch-targeting migration lands.                                                                                                                                                                                                                           |
| `project.branch_prefix`  | `maister/`    | Run-branch prefix; combined with the slug.                                                                                                                                                                                                                                                                                                                                                                             |
| `project.public_branch_template` | `feature/{task_key}-{slug}` | **(ADR-181.)** Template for the PUBLIC name a run branch is published under; the internal branch stays the run's identity and is never renamed. Placeholders: `{task_key}` (`<projects.task_key>-<tasks.number>`, or `run-<first 8 hex of the run id>` for a task-less run), `{slug}` (the task title transliterated Cyrillic → Latin by a fixed table, lower-cased, `[a-z0-9-]`, at most 40 characters; when empty its separator collapses), `{attempt}` (the attempt number; `1` for agent and scratch runs). Validated at parse and at registration: known placeholders only, `{task_key}` required (the one placeholder unique per task, so two tasks — or every task-less run — never render one name), and a valid branch name both with a task and without one. A template that renders an invalid branch name refuses the publish with `CONFIG` (`details.reason: public_branch_template_invalid`) and the dialog falls back to an editable name. Stored in `projects.public_branch_template` at registration and shown read-only in project settings; like `branch_prefix`, a later manifest edit is not re-synced into an already-registered project. |
| `project.default_runner` | `inherit`     | Platform runner id or `inherit`. `inherit` uses the platform default. Missing/unknown runner ids create an explicit reconfiguration requirement; they never create project-scoped runner rows.                                                                                                                                                                                                                         |
| `promotion.mode`         | `local_merge` | **(Implemented — ADR-058/049.)** `local_merge` merges the run branch into the target branch locally; `pull_request` creates/updates a PR from the run branch into the target branch. Resolved at launch via the override chain (launch override > project `promotion.mode` > default `local_merge`) and snapshotted to `workspaces.promotion_mode`. `pull_request` mode has the per-provider host prerequisites below. |
| `promotion.remote`       | unset         | **(Implemented — ADR-049.)** Remote name used by `pull_request` mode (the `git push` target and the PR base remote).                                                                                                                                                                                                                                                                                                   |
| `flows[].runner`         | `inherit`     | Platform runner id or `inherit`. This is the project Flow attachment default and inherits the project default.                                                                                                                                                                                                                                                                                                         |
| `flow_roles[]`           | `[]`          | Flow routing registry (ADR-040). Each `ref` is project-scoped and may be used by `finish.human.role` or human-node `settings.roles[]`. Flow roles are not RBAC and never replace `project_members.role`.                                                                                                                                                                                                               |

#### `pull_request` promotion mode — per-provider host prerequisites (Implemented — ADR-049)

`pull_request` promotion runs in the **web tier** (the promote route shells a
provider CLI _or_ calls a Gitea-compatible REST API, plus `git push`). The
prerequisites depend on the run's detected provider (`projects.provider`), and are
required **only** when a run promotes via `pull_request` — `local_merge` needs **none**
of them. (Credential **model B**: host git credentials + provider CLI/token, no secrets
stored in MAIster.)

| Provider             | PR-mode prerequisite on the web host                                                             |
| -------------------- | ------------------------------------------------------------------------------------------------ |
| `github`             | `gh` CLI on `PATH` + host auth (`gh auth login`, or `GH_TOKEN` in the web-tier env).             |
| `gitlab`             | `glab` CLI on `PATH` + host auth (`glab auth login`, or `GITLAB_TOKEN` in the web-tier env).     |
| `gitea`              | `GITEA_TOKEN` in the web-tier env (the shared Gitea-compatible REST adapter; no CLI).            |
| `gitverse`           | `GITVERSE_TOKEN` in the web-tier env (same Gitea-compatible REST adapter).                       |
| `generic`            | **Unsupported** — `pull_request` mode refuses with `PRECONDITION`; use `local_merge`.            |
| **all of the above** | A host **git push credential helper** (SSH key or HTTPS credential helper) for the run's remote. |

The `GH_TOKEN`/`GITLAB_TOKEN`/`GITEA_TOKEN`/`GITVERSE_TOKEN` values are
**server-only secrets** — read from the web-tier process env, never logged, never
streamed via SSE, never embedded in `session/update` payloads. They are documented in
`.env.example`. A missing CLI / unset token / unconfigured remote surfaces as
`PRECONDITION` (HTTP 409) at promote time; the run stays `Review`.

For GitHub, configure the credential for the account that runs the **web
service**, even if `git push` already works over SSH. Set `GH_TOKEN` in the
service's environment (the packaged systemd unit reads
`/etc/maister/maister.env`) or authenticate `gh` as that service user. Give the
credential access to the target repository and permission to create pull
requests. In the service account and environment, run
`gh auth status --hostname github.com` and a read-only
`gh pr list --repo OWNER/REPO --limit 1` to verify access. A missing credential
blocks GitHub delivery before the branch is rewritten or pushed.

For a Flow `publish` node, the execution host owns both the Git push and
provider PR creation. Install the provider CLI and Git push credentials on
that host. An explicit token from the web environment is supplied only to the
authorized host command. The command receipt retains the confirmed effect,
and agent processes receive none of this command's credential data. When
using stored CLI authentication, sign in as the execution host service user.

> **Manual verification (not in CI).** The provider boundary is MOCKED in CI: the
> `gh`/`glab` CLI exec AND the Gitea-API `fetch` are stubbed, so no real remote is
> touched. A live `gh`/`glab` push + PR and a live Gitea/GitVerse PR MUST be exercised
> in manual verification against a real remote (credential **model B**). GitVerse's
> Gitea-API compatibility is confirmed — `gitverse` rides the shared Gitea REST
> adapter; only the token var (`GITVERSE_TOKEN`) and `apiBase` differ. See
> [`system-analytics/git-integration.md`](system-analytics/git-integration.md).

> **Compose skew (documented per ADR-023).** The default compose stays
> **Postgres-only** — `web` and `supervisor` run on the host. The default compose does
> **NOT** provision provider CLIs (`gh`/`glab`), API tokens, or git push credentials in
> the web container: PR-mode promotion is a **host-operator concern**. Per the run's
> provider the operator must supply `gh`/`glab` on `PATH` (github/gitlab) or
> `GITEA_TOKEN`/`GITVERSE_TOKEN` env (gitea-family), plus a git push credential helper.
> `local_merge` needs none. No silent dev/prod skew. See
> [ADR-023](decisions.md#adr-023-run-web--supervisor-on-the-host-containerize-only-postgres)

#### Studio PR-to-source publish — same host prerequisites (Implemented — ADR-113)

Studio **PR-to-source** (`POST /api/studio/local-packages/{id}/publish`, ADR-113)
reuses the **same** provider machinery as `pull_request` run promotion: it `git push`es
the local package's branch to a **registered `package_sources` target** and, when a
provider CLI + host token is detected, opens/updates a PR via the shared adapter
(`gh`/`glab`/Gitea/Gitverse). The prerequisite table above applies unchanged. When the
provider CLI or token is **absent**, publish degrades to **push-only** + a best-effort
compare URL (the member opens the PR manually) — it never fails the push for lack of PR
automation. No new env var; the same
`GH_TOKEN`/`GITLAB_TOKEN`/`GITEA_TOKEN`/`GITVERSE_TOKEN` + host git push credentials
cover it. `.maister` stays host-only (ADR-023) — no compose change.

> and [`deployment.md`](deployment.md).

#### `capability_imports[]` (Implemented)

The optional `capability_imports[]` block declares git-pinned capability
packages for the project. Registration records each requested import. A worker
fetches it after the project is registered, evaluates trust and runs eligible
setup. The Packages tab shows the outcome of each import.

```yaml
capability_imports:
  - id: aif-skills # SAFE_PATH_SEGMENT: /^[A-Za-z0-9._-]+$/
    source: https://github.com/org/aif-skills
    version: v1.0.0 # tag-pinned (lock semantics); SAFE_PATH_SEGMENT
    trust:
      explicit # optional; forces trust-confirm UI even for
      # policy-trusted sources (default: follow policy)
```

| Field | Rule |
| --- | --- |
| `id` | Unique within the import list. Uses the capability identifier rules below. |
| `source` | Supported Git coordinate or local directory. A Git import resolves the requested tag to its full commit SHA. |
| `version` | Requested tag. Uses the capability identifier rules below. |
| `trust` | Optional. `explicit` requires operator confirmation before setup, including for policy-trusted sources. |

Capability identifiers and manifest versions allow 1–128 ASCII letters, digits,
dots, underscores and hyphens. A single dot and any occurrence of two consecutive
dots are invalid. Registration validates the manifest. The installer checks the
coordinates again, and the cache path builder validates the identifier and
resolved revision used on disk.

The worker records the effective revision and projects eligible imports into
the capability catalog. The Packages panel shows the saved request and its
installation outcome. [Installation and recovery](system-analytics/project-dependency-installation.md)

**Config-state symmetry (R-SYM):** Removing an entry from `capability_imports[]`
disables the corresponding config/import-owned `capability_records` rows
(`selectable=false`, `disabled_at` set). Historic profile snapshots are not
retroactively invalidated. **Authored catalog carve-out:** rows whose
`material.origin='authored'` are local DB-authored projections and are never
disabled by `upsertCapabilitiesFromConfig` SET/CLEAR, even though they also use
`source='project'`.

#### `packages[]` (Implemented, ADR-088)

The optional `packages[]` block attaches **multi-flow packages** — one entry
registers every flow plus the capability bundle a package ships, pinned to a
single per-package tag. Process contract:
[`system-analytics/packages.md`](system-analytics/packages.md).

```yaml
packages:
  - id: aif # capabilityRefId shape (SAFE_PATH_SEGMENT)
    source: github.com/org/maister-plugins # git monorepo URL or file:///abs/dir
    version: aif/v2.0.0 # per-package tag; "/" ALLOWED here
    path: packages/aif # optional subdir of the source (monorepo)
```

| Field     | Rule                                                                                                                                                                                                                                        |
| --------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `id`      | `capabilityRefIdSchema` (SAFE_PATH_SEGMENT). Unique within the file AND across `flows[]` ∪ `capability_imports[]` ∪ `packages[]` (cross-list collision → `CONFIG`).                                                                         |
| `source`  | Git URL (cloned `--branch <version> --depth 1`) or a `file://`/absolute local directory (local versions / dogfood).                                                                                                                         |
| `version` | Per-package tag, slash allowed: `/^[A-Za-z0-9._+/-]+$/`, no `..`, ≤ 128 chars. NOT `versionTagSchema` — member sub-installs receive the path-safe label (`/` → `-`); the raw tag is used only for `git clone --branch` and the package row. |
| `path`    | Optional package subdir inside the source (escape-guarded relative path; no `..`/absolute). Defaults to the source root.                                                                                                                    |

Registration stores the requested pin and queues installation in the project
transaction. The Packages panel can therefore show a pending or failed request
before its first attachment exists. The worker resolves the package revision and
attaches its members. A failed replacement retains the previous effective
attachment. Settings → Git lets the operator review and commit the desired pins,
including corrections to an unresolved package. A separate confirmation pushes
the commit.

#### `maister-package.yaml` v1 (Implemented, ADR-088)

The package manifest at the package root (inside the package repo — not a
project file). Loader: `loadMaisterPackageManifest` (`CONFIG` on any reject).

```yaml
schemaVersion: 1
name: aif # MUST equal the packages[] consumer's expectations; capabilityRefId shape
delivery: { version: 1, shareSkills: true }
metadata: { title: AIF, summary: Development workflows }
flows:
  - { id: aif-dev, path: flows/dev } # id MUST equal the flow.yaml `name` (CONFIG mismatch)
capabilities:
  - { id: aif-bundle, path: capability }
mcps:
  - id: prototype-preview
    scope: package # package | project
    transport: http
    url: https://mcp.example.org/prototypes
restrictions:
  [] # path-sets: {id, paths: [globs]} → ingested as
  #  flow-package-scoped restriction capability records on attach
```

Rules: all `path` values are escape-guarded relative subpaths; ids unique per
section. The Git revision pins the release. `delivery.version` selects the rules for
distributing package capabilities.

With `delivery.version: 1`, `shareSkills` defaults to `true`. Setting it to
`false` limits that package’s skills to its own Flows and selected package
agents. Set each MCP’s `scope` to `project` to offer it across project sessions.
An omitted scope defaults to `package`. The project MCP Hub can override one
attached server’s scope or restore the package setting. A legacy release
without `delivery` keeps its existing defaults when attached. [Session inventory](system-analytics/capabilities.md#project-run-capability-inventory)

**`mcps[]` values (Implemented — ADR-179).** `env` accepts either the legacy
`string[]` of `env:NAME` entries — normalized at load to
`{ NAME: "env:NAME" }`, so `attach.ts` and Studio see ONE shape — or a
`Record<name, value>` map. New optional `headers: Record<name, value>` and
`bearerTokenEnv: env:NAME` (http only, refused alongside an `Authorization`
header row) complete the set. All values use the shared value grammar above:
`literal | env:NAME`, case-insensitive names. This relaxes the previous
uppercase-only, prefix-mandatory `/^env:[A-Z0-9_]+$/` rule. Additive — no
`schemaVersion` bump.

A package is shareable, so a package **template** should not carry a literal
credential: the Studio editor's prefill from a platform row converts a literal
into a reference (env key `K` → `env:K`; header `X-Api-Key` → `env:X_API_KEY`)
and copies an existing reference as-is.

**`result_profiles` (Implemented — [ADR-165](decisions.md#adr-165-governed-recursive-agent-harness--public-run-results-result-profiles-effective-recursion-bounds-result-only-completion)).**
An optional package-level block declaring NAMED public result contracts for
delegated **agent** children:

```yaml
result_profiles:
  research:
    schema: ./schemas/research-result.v1.json   # package-root JSON form_schema doc
```

Profile names match `/^[A-Za-z0-9._-]{1,64}$/`; each entry is `.strict()` (one
key, `schema`) like the rest of this manifest. The schema must be a package-root
`./schemas/*.json` document — install already copies package-root `schemas/`
into every member flow's install dir, so nothing new is materialized. At install
the map is resolved (read, hashed, floor-checked) and written to
`flow_revisions.result_profiles` for every member flow in the SAME statement that
writes the revision; an unreadable, malformed, escaping, or below-floor schema
fails the install with `FLOW_INSTALL` and no partial map. At delegation
`resultProfile` is a NAME resolved against the PARENT run's pinned revision —
never a path. See [`flow-dsl.md`](flow-dsl.md) §`result_profiles` and
[`system-analytics/run-results.md`](system-analytics/run-results.md).

#### Authored capability catalog (Implemented)

Authored rules, skills, and flows are created through MAIster's DB/API surface,
not through `maister.yaml`. Local `Published` means visible inside this MAIster
instance only; external catalog PR publication and two-way sync are later work.
Published authored rules/skills project into `capability_records` as
`source='project'` with `material.origin='authored'`. Authored flow publication
stores immutable local catalog content only and does not mutate `flows`,
`flow_revisions`, project enablement, install caches, or `setup.sh` trust state.

See [`system-analytics/capability-catalog.md`](system-analytics/capability-catalog.md)
and [ADR-061](decisions.md#adr-061-local-authored-capability-catalog-lifecycle).

Authored Flow packages store their editable body in
`authored_capability_revisions.body`, not in `maister.yaml`. The body contains
raw `flow.yaml`, parsed manifest when available, package metadata, typed package
files, and validation status. Draft save may persist invalid content, but local
publish/export/install requires a valid package:

- `flow.yaml` parses and validates as schemaVersion 1.
- graph/transition/gate/artifact validation passes.
- package file paths are safe relative text paths: no absolute paths, no
  `..` segments, no duplicate normalized paths, and no file-vs-directory
  collisions.
- package file content is valid UTF-8 text; binary payloads are refused.
- setup/script artifacts remain inert until the trust-gated setup lifecycle
  (ADR-021).

The platform `/flows` UI and actions use project-scoped `manageCatalog` for
create, edit, publish, import, and export. Project admin/owner is sufficient
even when the user's global role is only `member`; global `admin` continues to
work through the existing project-role bypass. User-facing status and enum text
is localized through EN/RU message keys.

Portable authored package files may include:

| Kind               | Typical path                            | Executed by authoring? |
| ------------------ | --------------------------------------- | ---------------------- |
| `readme`           | `README.md`                             | no                     |
| `setup`            | `setup.sh`                              | no                     |
| `schema`           | `schemas/*.json`                        | no                     |
| `skill`            | `skills/<id>/SKILL.md`                  | no                     |
| `rule`             | `rules/*.md`                            | no                     |
| `agent_definition` | `agents/*.md` or adapter-specific files | no                     |
| `script`           | `scripts/*`                             | no                     |
| `template`         | `templates/*`                           | no                     |
| `asset`            | unclassified portable text files        | no                     |

Export writes portable bytes only. Install, trust, setup, enablement, and launch
remain Flow package lifecycle operations.

Operational CLIs use the same package body and validation boundary:

- `pnpm --filter maister-web validate-authored-flow --source-dir <dir>` reads a
  portable directory and fails with `CONFIG` when `flow.yaml` or package files
  are invalid.
- `pnpm --filter maister-web import-flow-package-draft --project <slug>
--source-dir <dir>` creates a Draft authored Flow from portable bytes. It
  does not install a package, execute setup, or trust executable content.
- `pnpm --filter maister-web export-authored-flow --project <slug> (--cap-id
<id> | --slug <package-slug>) --output-dir <dir>` writes `flow.yaml` plus
  typed package files through temp + rename and refuses invalid bodies.
- `pnpm --filter maister-web install-authored-flow-package --project <slug>
--source-dir <dir> --version <label> --flow-id <id>` bridges exported bytes
  into the installed package lifecycle as `trust_status='untrusted'` and
  `enablement_state='Installed'`; setup and enablement remain explicit follow-up
  lifecycle actions.

#### `capabilities.agent_definitions[]` and `capabilities.env_profiles[]` (Implemented)

Two new arrays extend the existing `capabilities` block. Both follow the same
shape as `capabilities.mcps[]` / `capabilities.skills[]` but cover the
`agent_definition` and `env_profile` capability kinds.

| Array                              | Kind               | Purpose                                                                                                                                    |
| ---------------------------------- | ------------------ | ------------------------------------------------------------------------------------------------------------------------------------------ |
| `capabilities.agent_definitions[]` | `agent_definition` | Named agent configuration profiles (e.g. a `claude-strict` settings profile).                                                              |
| `capabilities.env_profiles[]`      | `env_profile`      | Named environment variable profiles; the agent receives env-var **names** only — never stored in `material` nor written into the worktree. |

These kinds flow through the existing `resolver` / `materializer` generically.
`env_profile` MCP servers are delivered over ACP `newSession params.mcpServers`
carrying env-var **names** only; the supervisor resolves each name→value from its
own `process.env` at session start (ADR-044). No secret value is ever written to
disk or carried on the wire (R-SECRET).

### Planned Flow package lifecycle

The package revision lifecycle (ADR-021) keeps `maister.yaml` as the
project-desired Flow list but moves package
state into MAIster's database and UI. The file declares desired ids, sources,
version labels, and optional executor overrides. Runtime package records store
resolved revisions, manifest digests, compatibility results, trust decisions,
setup status, enablement, upgrade history, and rollback targets.

The important boundary: editing `maister.yaml` can propose a package install or
upgrade, but it does not silently trust, enable, run setup, or mutate active
runs. The operator reviews package metadata in the UI first. New runs use the
project's enabled package revision; active runs keep their snapshotted
`runs.flow_revision`.

### Capability registry for scratch runs and Flow profiles

Scratch runs use the first implemented subset of the capability model:
platform MCP servers from `.mcp.json` plus project-visible MCP servers, skills,
rules, and restrictions from `maister.yaml`. These records are persisted to
`capability_records` during project registration, selected in the scratch
launcher, and snapshotted into a run-scoped profile before the supervisor
session starts. Flow graph node settings capability refs are validated against
this registry at launch and resolved to concrete agent artifacts at runtime
(**Implemented** — see ADR-041; capability config is delivered to the claude
agent via `<worktree>/.claude/settings.local.json` + ACP `newSession`
`params.mcpServers`, the corrected channel per ADR-044, after the CLI-flag
mechanism was disproven). The `instructed → enforced` flip remains **deferred**,
gated on the ADR-042 live-adapter spike. Public marketplace, organization policy,
and cross-project promotion stay deferred (Phase 2).

Each capability record has:

| Field                  | Purpose                                                                                                                                                                          |
| ---------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `id`                   | Stable name referenced by Flow node settings.                                                                                                                                    |
| `kind`                 | One of `mcp`, `skill`, `rule`, `tool`, `setting`, `agent_definition`, `env_profile`, `restriction`.                                                                              |
| `source`               | Launch source after normalization: `platform`, `project`, or `flow-package`. `maister.yaml` accepts `project`, `flow`, `git`, `local`, `system`, `platform`, and `flow-package`. |
| `version` / `revision` | User pin and resolved immutable revision when external.                                                                                                                          |
| `agents`               | Supported executor agent ids, with optional concrete per-agent mapping.                                                                                                          |
| `selectable`           | Whether the record can be selected for future launches; CLEAR disables old rows without deleting historic profile snapshots.                                                     |
| `enforceability`       | `enforced`, `instructed`, or `unsupported` for the selected executor.                                                                                                            |

Runtime must snapshot the resolved capability profile into the run ledger before
an AI node starts. If a node requires strict enforcement but the selected
executor can only receive that capability as an instruction, launch fails rather
than silently weakening the boundary.

### Flow role registry

`flow_roles[]` is the project-local registry for human-work routing labels
(ADR-040).
It accepts:

| Field         | Rule                                                                                      |
| ------------- | ----------------------------------------------------------------------------------------- |
| `ref`         | Required safe id (`A-Z`, `a-z`, digits, `.`, `_`, `-`). Unique within the project config. |
| `label`       | Optional display label. Defaults to `ref` when persisted.                                 |
| `description` | Optional operator-facing explanation.                                                     |

When a project declares at least one `flow_roles[]` entry, Flow install
validates every graph `finish.human.role` and human-node `settings.roles[]`
against that registry and rejects unknown refs with `CONFIG`. Removing a role
from `maister.yaml` archives the DB row; re-adding the same ref reactivates it.

For compatibility, omitted or empty `flow_roles[]` does not enforce existing
role annotations in older Flow packages. New projects that use role-owned
queues should declare the registry explicitly.

For scratch and Flow runs, the web tier owns scoped materialization. It writes
and persists the profile snapshot, publishes the profile as a checksummed
`capability_profile` and `capability_instructions` runtime objects, then calls
the supervisor with only their opaque object IDs. The execution host resolves the private
path for the ACP child. The supervisor does not read `maister.yaml` capability
policy and does not decide trust. Adapter-specific MCP config, settings files,
and skill-loader wiring remain separate work.

For a fresh per-node AI session, the Flow runner uses the same materializer. For
a long-living ACP session, those files are session-wide: every AI node inside
the session must use the same resolved capability profile. A Flow that needs a
different profile must declare a new session boundary, unless the adapter
supports an explicit safe profile-swap operation.

#### Capability adapter support matrix (Implemented snapshot + designed native activation)

| Capability kind                       | Claude                                                       | Codex                                                        | V1 contract                                                                                                                                                   |
| ------------------------------------- | ------------------------------------------------------------ | ------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| MCP                                   | Persisted in `profile.json` and listed in `instructions.md`. | Persisted in `profile.json` and listed in `instructions.md`. | Snapshot + instruction handoff is implemented. Adapter-specific MCP config generation is designed, not implemented. Enforced unsupported entries are refused. |
| Skill                                 | Persisted in `profile.json` and listed in `instructions.md`. | Persisted in `profile.json` and listed in `instructions.md`. | Snapshot + instruction handoff is implemented. Adapter-native skill loading is designed, not implemented; enforced unsupported entries are refused.           |
| Rule                                  | Persisted in `profile.json` and listed in `instructions.md`. | Persisted in `profile.json` and listed in `instructions.md`. | Instructed-only in V1.                                                                                                                                        |
| Agent settings                        | Not materialized in V1.                                      | Not materialized in V1.                                      | Designed follow-up. Unknown enforced settings are refused.                                                                                                    |
| Restriction                           | Persisted in `profile.json` and listed in `instructions.md`. | Persisted in `profile.json` and listed in `instructions.md`. | Enforced unsupported restrictions are refused; optional unsupported restrictions are downgraded only when recorded in the profile.                            |
| Tool / agent definition / env profile | Not activated directly.                                      | Not activated directly.                                      | Refused as enforced capabilities in v1. Optional entries become instructed-only only when the profile records the downgrade.                                  |

### Planned external operations configuration

External operations (ADR-045/046/047) are configured from the MAIster UI and
database, not
from `maister.yaml`. API tokens are service credentials; putting token secrets
or token hashes in a project repo would make rotation and audit worse.

Each API token record has:

| Field                       | Purpose                                                                                                                                                                                                                                                                            |
| --------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `id`                        | Internal stable identifier used for audit and gate reports.                                                                                                                                                                                                                        |
| `name`                      | Human-readable label shown in Project Settings.                                                                                                                                                                                                                                    |
| `prefix`                    | Non-secret token prefix shown after creation for identification.                                                                                                                                                                                                                   |
| `token_hash`                | SHA-256 hash of the token secret. The raw secret is shown once.                                                                                                                                                                                                                    |
| `project_id`                | The only project the token can operate on.                                                                                                                                                                                                                                         |
| `scopes`                    | Enforced allow-list for `/api/v1/ext` and MCP calls (default `["*"]`). `*` grants the full project API for broad automation; otherwise the route/tool's required scope must be present. The same value is recorded in audit as `scope_used` (see [ADR-046](decisions.md#adr-046)). |
| `expires_at`                | Optional expiry. Expired tokens fail closed.                                                                                                                                                                                                                                       |
| `revoked_at`                | Revocation timestamp. Revoked tokens fail closed.                                                                                                                                                                                                                                  |
| `created_by` / `created_at` | Operator and time that created the token.                                                                                                                                                                                                                                          |
| `last_used_at`              | Last accepted request/tool call timestamp.                                                                                                                                                                                                                                         |

The thin MCP facade uses the same token/scopes or a local session credential
that resolves to the same internal token actor. MCP configuration may expose the
MAIster API base URL and token to an agent process, but MCP never owns a
separate authorization model.

### Cross-reference checks

`loadProjectConfig()` runs these after schema validation:

1. `project.default_runner`, when not `inherit`, must reference a platform
   runner or create an explicit reconfiguration requirement before project
   enablement/launch.
2. Every `flows[].runner`, when not `inherit`, must reference a platform runner
   or have a ready per-Flow replacement configured in the project. Otherwise
   the attachment cannot be enabled or launched, even when a general project
   runner is ready. Native findings Flows retain their initial `Installed`
   state until their explicit enable action.
3. No duplicate flow IDs; no duplicate `capability_imports[].id`.
4. **(Implemented)** Every Flow node settings capability reference
   (`mcps[]`, `restrictions[]`, `settingsProfile`, `tools.{claude|codex}`)
   must resolve to a project, Flow-shipped, or system capability record. An
   unknown ref, or a ref present in the registry but not supported by the
   resolved runner's `capability_agent`, throws
   `MaisterError({ code: "CONFIG" })`. This is the "carve-b" validation
   described in ADR-041.

Any failure throws `MaisterError({ code: "CONFIG" })` with the offending
field path in the message.

### ACP runner resolution

Highest priority wins. The chain is six tiers:

1. **Launch override** (`POST /api/runs body.runnerId` or scratch
   `runnerId`).
2. **AI-coding step target** (`nodes[].runner`, for `runner_type: acp`).
3. **Project Flow default** (`flows[].runner` attachment override).
4. **Platform Flow default** (platform Flow catalog default).
5. **Project default** (`project.default_runner`).
6. **Platform default** (`platform.default_runner`).

Task creation does not select a runner. A task captures title, prompt, and Flow;
one-run runner override belongs only to the workspace/run launch dialog.

The pure resolver returns `{ runnerId, tier }`. Runtime hydration then adds the
adapter-registry-derived `capability_agent` and an immutable `runner_snapshot`.
If a referenced runner id is missing, disabled, not ready, or unsupported for
the selected provider/policy/sidecar combination, launch refuses before
worktree creation, run/workspace DB writes, or supervisor spawn. Missing
Flow-node runner ids create a required reconfiguration requirement; they never
silently fall through to lower tiers.

## `flow.yaml` v1

The manifest each Flow plugin ships in its git repo.

For a packaged Flow, keep `name` equal to its local `flows[].id` in
`maister-package.yaml`. MAIster derives the [installed reference](system-analytics/packages.md#member-names)
from the package and Flow names. A standalone `maister.yaml` entry keeps its
configured ID.

```yaml
schemaVersion: 1
name: Bugfix
metadata: # optional: routing hints + provenance, additive + runner-ignored
  title: "AIF — Bugfix" #   (stored verbatim in flow_revisions.manifest)
  summary: "Fast bug loop: fix → checks → review → commit."
  labels: [bug, hotfix] # machine routing hints
  route_when: "a reported bug/error to fix" # NL hint for an LLM router
  links: # each (strict): { kind?, title, url }
    - {
        kind: docs,
        title: "Dev Workflow",
        url: "https://github.com/lee-to/ai-factory",
      }
  sources: # each (strict): { component, origin }
    - {
        component: "skills/aif-*, agents/*",
        origin: "github.com/lee-to/ai-factory@2.x",
      }
runner_type: acp # optional, defaults to acp today
runner: claude-code # optional platform ACP target
setup: ./setup.sh # optional one-time install hook
# Optional package contract (ADR-021): recorded + displayed as opaque
# metadata. Only `compat` + `schemaVersion` are ENFORCED at enablement;
# capabilities/gates/artifacts/external_ops gained runtime meaning in later engine work.
compat: # optional engine compatibility range
  engine_min: 3.0.0
capabilities: [shell, edit] # optional opaque string list
gates: [] # optional opaque string list
artifacts: [diff, human_note] # optional opaque string list
external_ops: [] # optional opaque string list
nodes:
  - id: plan
    type: ai_coding
    action:
      prompt: "@skill:aif-plan {{ task.prompt }}"
    transitions:
      success: review
  - id: review
    type: human
    finish:
      human:
        decisions: [approve, rework]
    transitions:
      rework: plan
    rework:
      allowedTargets: [plan]
      workspacePolicies: [keep]
      maxLoops: 3
      commentsVar: review_comments
```

### Node types

`nodes[]` is a closed discriminated union covering runner-bearing actions,
CLI/check/judge work, forms, human review, gates, merge, orchestration, and
consensus. Type-specific fields and lifecycle rules are defined in
[`flow-dsl.md`](flow-dsl.md). A top-level `steps` key is rejected by engine 3.

`retry_safe` (boolean, default `false`) is accepted on graph nodes. It
gates operator crash-recovery re-dispatch of a session-less node — a `Crashed`
run whose recover target is session-less (`cli`/`check`/`judge`/`guard`/`human`)
is redispatch-recoverable only when its config declares `retry_safe: true`;
`ai_coding` ignores it (recovered via `session/resume`). See
[ADR-034](decisions.md#adr-034-crashed-run-recovery-semantics-hybrid---resume--re-dispatch-durable-marker-first-cap-re-admission)
and [`flow-dsl.md`](flow-dsl.md).

### Node `settings` (typed)

Every Flow graph node carries an **optional** typed `settings` block. The block
is discriminated on node type and replaces the earlier opaque passthrough — the
shape is now validated, not passed through verbatim. `settings` is OPTIONAL on
**every** node type: a node with no `settings` validates and runs unchanged, and
absence of `settings` NEVER triggers a launch refusal (back-compat). Settings
ride in the pinned `flow_revisions.manifest` — no separate file, env var, or
sidecar. Validation lives in `web/lib/config.schema.ts`; failures throw
`MaisterError({ code: "CONFIG" })`.

Status (Implemented): the typed shape, node-level validation, the launch-time
refusal boundary, the `enforcement` evaluator + `enforcement_snapshot` audit
record, the time-limit watchdog, capability-reference resolution, agent-aware
name mapping, and per-session native materialization (delivery channel:
`<worktree>/.claude/settings.local.json` + ACP `newSession` `params.mcpServers`,
ADR-044). `tools`/`mcps`/`hooks` are **enforced** at the supervisor ACP seam
(`capability_guard`, [ADR-130](decisions.md#adr-130)); `restrictions`/
`permissionMode` stay `instructed` permanently. Field-by-field semantics and
the enforcement table: [`system-analytics/flow-settings.md`](system-analytics/flow-settings.md)
(see [ADR-031](decisions.md#adr-031)/[ADR-032](decisions.md#adr-032)).

**Per-adapter capability materialization (Implemented).** Claude/Gemini use
cwd-discovered workspace dirs; Codex is home-redirected through a per-session
`CODEX_HOME` (`web/lib/capabilities/adapter-home.ts`). The full per-adapter
matrix lives in [`system-analytics/acp-runners.md`](system-analytics/acp-runners.md)
and [`supervisor.md`](supervisor.md) — not restated here (R7).

**`ai_coding` / `judge` settings** (agent-capability shape):

`judge` carries the same capability shape MINUS `runner_type`, `runner`,
`settingsProfile`, `workspaceAccess`, `artifactAccess`, and `productArtifacts`.
The shared subset is `model`, `thinkingEffort`, `mcps`,
`tools`, `permissionMode`, `limits`, `restrictions`, and
`enforcement`. `.strict()` parsing rejects the `ai_coding`-only
fields on a `judge` node.

| Field             | Type                                                                                                                                      | Notes                                                                                                                                                                                                                                                                   |
| ----------------- | ----------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `runner_type`     | `acp`                                                                                                                                     | **`ai_coding` only.** Defaults to `acp` in this slice. Future runner families can extend this without redefining ACP semantics.                                                                                                                                         |
| `runner`          | `string`                                                                                                                                  | **`ai_coding` only.** For `runner_type: acp`, a platform ACP runner target or package-local target that must be remapped during Flow load/attach.                                                                                                                       |
| `model`           | `string`                                                                                                                                  | Free-form model override.                                                                                                                                                                                                                                               |
| `thinkingEffort`  | `low \| medium \| high`                                                                                                                   | Unknown value rejected.                                                                                                                                                                                                                                                 |
| `mcps`            | `string[]`                                                                                                                                | Capability class. Registry resolution against `capability_records` at validate/launch is **Implemented (ADR-041)**.                                                                                                                                                     |
| `tools`           | `{ claude?: string[]; codex?: string[] }`                                                                                                 | Per-agent tool map; malformed map rejected. Capability class. Registry resolution is **Implemented (ADR-041)**.                                                                                                                                                         |
| `settingsProfile` | `string`                                                                                                                                  | **`ai_coding` only.** Named `agent_definition` capability reference. Registry resolution is **Implemented (ADR-041)**.                                                                                                                                                  |
| `workspaceAccess` | `read \| write \| none`                                                                                                                   | **`ai_coding` only.** Capability class.                                                                                                                                                                                                                                 |
| `artifactAccess`  | `string[]`                                                                                                                                | **`ai_coding` only.** Artifact ids the node may read/write.                                                                                                                                                                                                             |
| `productArtifacts` | `true` | **`ai_coding` only.** Enables the run-scoped Product artifact publication tool for this node in a project task Run. The declaration is optional. |
| `permissionMode`  | `ask \| allow \| deny`                                                                                                                    | Capability class. Unknown value rejected.                                                                                                                                                                                                                               |
| `limits`          | `{ maxDurationMinutes?: number > 0; maxCostUsd?: number > 0 }`                                                                            | Out-of-range rejected. `maxDurationMinutes` is the watchdog cap (below); `maxCostUsd` is record-only.                                                                                                                                                                   |
| `restrictions`    | `string[]`                                                                                                                                | Capability class. Registry resolution is **Implemented (ADR-041)**.                                                                                                                                                                                                     |
| `hooks`           | `{ disabled?: boolean; repetition?: { max: number > 0 }; noProgress?: { maxTurns: number > 0 }; pathGuard?: { allowedPaths: string[] } }` | **(Designed — ADR-108.)** Capability class. Per-tool-call guardrail rules enforced at the supervisor↔ACP seam; requires `compat.engine_min >= 1.8.0`. See [`flow-dsl.md`](flow-dsl.md) + [`system-analytics/guardrail-hooks.md`](system-analytics/guardrail-hooks.md). |
| `enforcement`     | `{ mcps?; tools?; restrictions?; permissionMode?; workspaceAccess?; hooks? }`                                                    | Per-class intent — see below.                                                                                                                                                                                                                                           |

**`human` settings** (decision/role/takeover shape):

| Field                | Type                                | Notes                                                                                                                                                                                                                                                                                                                                                                                       |
| -------------------- | ----------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `roles`              | `string[]`                          | Eligible reviewer roles. Role refs are NOT validated against a registry at settings validation.                                                                                                                                                                                                                                                                                             |
| `assignees`          | `string[]`                          | Specific assignees.                                                                                                                                                                                                                                                                                                                                                                         |
| `decisions`          | `string[]`                          | Each value MUST appear in the node's `transitions`.                                                                                                                                                                                                                                                                                                                                         |
| `allowFurtherTracks` | `boolean`                           | Permit spawning further tracks.                                                                                                                                                                                                                                                                                                                                                             |
| `allowTakeover`      | `boolean`                           | Permit manual takeover.                                                                                                                                                                                                                                                                                                                                                                     |
| `slaHours`           | `number > 0`                        | Out-of-range rejected.                                                                                                                                                                                                                                                                                                                                                                      |
| `stalenessHint`      | `string`                            | Hint surfaced when downstream goes stale.                                                                                                                                                                                                                                                                                                                                                   |
| `returnRequires`     | `string[]`                          | Conditions required before returning.                                                                                                                                                                                                                                                                                                                                                       |
| `criticality`        | `low \| medium \| high \| critical` | **(Implemented.)** Flow-author-declared severity. Optional; additive — no `MAISTER_ENGINE_VERSION` bump (stays 1.2.0). Stored write-once on `hitl_requests.criticality` at HITL row creation; absent means no severity declared. Responder `confidence` is a response-time value supplied in the answer body — it cannot be pre-declared here. See [`flow-dsl.md`](flow-dsl.md#human-step). |

**`cli` / `check` settings** (command shape):

| Field               | Type                                | Notes                   |
| ------------------- | ----------------------------------- | ----------------------- |
| `command`           | `string`                            | Command to run.         |
| `timeoutMs`         | `number > 0`                        | Out-of-range rejected.  |
| `environmentPolicy` | `inherit \| clean \| whitelist`     | Unknown value rejected. |
| `inputArtifacts`    | `string[]`                          | Artifact ids consumed.  |
| `outputArtifacts`   | `string[]`                          | Artifact ids produced.  |
| `failureClass`      | `blocking \| advisory \| retryable` | Unknown value rejected. |

#### `enforcement` intent + the static enforceability table

`settings.enforcement` declares, per capability class (`mcps`, `tools`,
`restrictions`, `permissionMode`, `workspaceAccess`, `hooks`), how
strictly the class must hold:

| Value      | Meaning                                                                    |
| ---------- | -------------------------------------------------------------------------- |
| `strict`   | The class MUST be enforced; launch refuses if the build cannot enforce it. |
| `instruct` | **Default.** The class is passed to the agent as an instruction.           |
| `off`      | The class is omitted from the verdict set.                                 |

At launch, each `strict` class is checked against `ENFORCEABILITY_BY_AGENT` — a
**code constant** in `web/lib/flows/enforcement.ts` (NOT an env var, port, or
config-file path), keyed by `agent × capabilityClass`. Originally every cell was
`instructed`, so any `strict` declaration is `refused` and launch throws
(`CONFIG`, or `EXECUTOR_UNAVAILABLE` once capability materialization — ADR-041 —
flips cells). A flip only ever goes
`instructed → enforced`; the contract tightens, never loosens. The table and the
`evaluateNodeEnforcement` truth table are FROZEN in
[`system-analytics/flow-settings.md`](system-analytics/flow-settings.md) — that
file is canonical; do not duplicate them here.

The `limits.maxDurationMinutes` watchdog is agent-agnostic and inherently
enforced — it is NOT subject to the `strict`/`instruct` table. A run whose
elapsed exceeds the cap is terminated `Failed` via the supervisor's existing
`DELETE /sessions/:id`.

**Per-path write scope is instructed-only (Phase 2).** A `restrictions`
path-set ("tester edits only tests") is passed to the agent as an instruction;
maister enforces only read-only-vs-full at the workspace axis
(`workspace: repo_read | worktree`), never per-path writes. Real path-scoped
enforcement needs the deferred policy layer. Consistent with the frozen table, a
`restrictions: strict` declaration is refused at launch (`CONFIG`); a plain
`restrictions` list or `restrictions: instruct` ships instructed-only. See
[ADR-099](decisions.md#adr-099-persistent-swarm-layer-2--addressable-sessions-star-routed-messaging-worktree-modes-per-agent-read-only).

### Cross-reference checks

`loadFlowManifest()` runs:

1. No duplicate node IDs.
2. Every transition and bounded rework target references an existing node or
   the terminal `done` target.

For `runner_type: acp`, a top-level or node-level `runner` is a non-empty
string. Its existence in platform runners is validated during platform Flow
load and project Flow attachment. A missing id creates a required
reconfiguration requirement; the manifest can still be loaded standalone for
testing.

### Package contract + compatibility (ADR-021)

`compat`, `capabilities`, `gates`, `artifacts`, and `external_ops` are optional.
They are parsed, digested into `flow_revisions.manifest_digest`, recorded in
`flow_revisions.contract`, and surfaced in the Flow Packages UI. Enablement and
launch ENFORCE only two compatibility checks (`web/lib/flows/engine-version.ts`):
the manifest `schemaVersion` must be in `SUPPORTED_FLOW_SCHEMA_VERSIONS`, and
`MAISTER_ENGINE_VERSION` must fall within `compat.engine_min..engine_max`.
Incompatibility surfaces as `CONFIG` (422). Semantic validation of the opaque
contract lists is deferred to the milestone that introduces each concept (see
[ADR-021](decisions.md#adr-021-flow-package-lifecycle-multi-revision-trust-and-compatibility)).

**Engine floors.** `MAISTER_ENGINE_VERSION` is a **code constant, not an env
var** (`web/lib/flows/engine-version.ts`); its header comment is the canonical
bump log — one entry per capability floor (graph `nodes[]` 1.1.0 → … →
graph-only cut-over 3.0.0 → context mounts 3.4.0). A flow declaring a floored
capability MUST set `compat.engine_min` accordingly; each floor's rationale
lives in the ADR the comment names. `SUPPORTED_FLOW_SCHEMA_VERSIONS` stays
`[1]`. The `retry_policy.on_reasons` selector requires engine 3.13.0.
See the [input overflow recipe](flow-dsl.md#node-retry_policy-implemented).

**ACP context window.** Set any adapter-specific context window or compaction
limits on the runner configuration. A Claude runner using an Anthropic-compatible
provider displays a non-blocking advisory when the window is missing or invalid.
See [ACP runner configuration](system-analytics/acp-runners.md).

**Default vs declared artifacts.** DEFAULT artifact recording — the run log,
guard metrics, the human/form answer, and the diff — is captured for **all
runs with no manifest changes**. The DECLARED-artifact contract — typed
`output.produces` / `input.requires` validation plus the `artifact_required`
gate — is opt-in and requires `compat.engine_min ≥ 1.2.0`.

**Runtime-root deployment precondition (Implemented).** `MAISTER_RUNTIME_ROOT`
must resolve **outside** every registered `repo_path` so checkpoint
rewind/discard (`git clean -fd`) can never reach the run-artifact tree
(`runtimeRoot/.maister/<slug>/runs/<runId>/`); the containment assert
(`containmentAssert` in `workspace-checkpoint.ts` + the `discardWorktree`
guard) hard-blocks any policy run with `MaisterError("PRECONDITION")` when
violated. The checkpoint ref namespaces `refs/maister/checkpoints/*` and
`refs/maister/chat-checkpoints/*` are git refs, not env.

### Verdict calibration

`ai_judgment` and `skill_check` gates may declare a confidence threshold so a passing
verdict only clears when the agent is sufficiently confident. Two config surfaces:

- **Per-gate** `calibration` (only valid on `ai_judgment` / `skill_check` gates):

  ```yaml
  pre_finish:
    gates:
      - id: quality
        kind: ai_judgment
        mode: blocking
        prompt: 'Assess the diff; reply {"verdict":...,"confidence":0-1,...}.'
        calibration:
          confidence_min: 0.8 # 0..1; a pass below this → gate failed
          allow_missing_confidence: false # default false (fail-closed); see below
  ```

- **Flow-level** `verdict_calibration.confidence_min` — a default folded into every
  `ai_judgment` / `skill_check` gate that lacks its own `calibration.confidence_min`, at
  compile time (`web/lib/flows/graph/compile.ts`):

  ```yaml
  schemaVersion: 1
  name: aif
  verdict_calibration:
    confidence_min: 0.7 # per-gate calibration.confidence_min overrides this
  ```

Calibration is applied **at gate execution** and decides the persisted
`gate_results.status` (the readiness layer only ever reads `status`). The full outcome
matrix — every `(passing verdict, threshold, confidence, allow_missing_confidence)`
combination and the `verdict.calibration.outcome` string it records — is the canonical
**calibration truth table** in
[`system-analytics/readiness.md` → Verdict calibration at gate execution](system-analytics/readiness.md#verdict-calibration-at-gate-execution-ai_judgment--skill_check);
it is not restated here so the two surfaces cannot drift.

Fail-closed is the rule: a promotion-relevant gate must not pass an unverifiable verdict.
Set `allow_missing_confidence: true` only for gates that legitimately emit no `confidence` —
it rescues an _absent_ confidence, never one _present_ but out of the `0..1` domain. A
`blocking` `human_review` gate is rejected at validation (`CONFIG`) — it would deadlock
promotion.

### Guard semantics

`cost` / `time` / `regex` guard fields are parsed and evaluated; results are
written to `.maister/<slug>/runs/<run-id>/guards.jsonl`, with cost compared
against `cost.jsonl` token totals. Enforcement status: token budgets terminate
via the execution-policy ladder (`BUDGET_EXCEEDED`, ADR-101/125) and
`limits.maxDurationMinutes` terminates via the time-limit watchdog; `regex`
guards (and the declared `limits.maxCostUsd`) remain observational —
record-only, no kill (tracked in the roadmap Backlog).

## `form_schema` versioning

Every HITL form payload includes a required `schemaVersion` integer. The
runtime compares this against the version the graph node
expected; mismatch → `MaisterError({ code: "CONFIG" })`.

```ts
import { validateFormSchemaVersion } from "@/lib/config";

validateFormSchemaVersion(readBackJson, 1); // ok if readBackJson.schemaVersion === 1
validateFormSchemaVersion(readBackJson, 2); // throws CONFIG with both versions named
```

Schema shape:

```yaml
schemaVersion: 1
fields:
  - name: comment
    label: Reviewer comment
    type: string # string | number | boolean | enum | array
    required: true
  - name: severity
    type: enum
    options: [low, medium, high]
  - name: confirm
    type: boolean
    default: false
```

Field types are limited to `string | number | boolean | enum | array`.
Add new types by extending `formFieldSchema` in
`web/lib/config.schema.ts`.

## Test worker limit

`MAISTER_TEST_MAX_WORKERS` is an optional positive integer, read by the web,
supervisor and MCP Vitest projects, the A/B invocation runner, and the ordinary
and live Playwright configurations. Invalid values fail before tests start.
Unset preserves each runner's local defaults. The A/B runner takes the smaller
of this limit and its CPU-derived limit; isolation and the dedicated browser
lanes remain serial. Explicit runner CLI worker options take precedence.

This is a per-invocation worker limit, not a memory reservation or a limit on
MAIster agents, Docker containers, Next compilation, or concurrent invocations.
Set it in the validation command's environment. It is not a `maister.yaml`
field. See the [shared-host validation recipe](system-analytics/test-infrastructure.md#validation-on-a-shared-host)
for an approximately 8 GiB working budget on a 4-vCPU host.

`MAISTER_BUILD_MAX_WORKERS` independently sets Next's page-data/prerender worker
count through `experimental.cpus`. It uses the same positive-integer validation;
unset preserves Next's default. It does not cap Turbopack's native compilation
threads or total build memory. `NODE_OPTIONS=--max-old-space-size=4096` separately
limits each Node process's old-space heap.

### Concurrent heavy checks

For disposable worktrees, set `MAISTER_BUILD_PROFILE=cold` to skip writing
Turbopack's production filesystem cache and run the required production
TypeScript check after Next exits. Use `pnpm --filter maister-web build` to
run both phases under one slot. The cold profile keeps source maps for
diagnosing server errors during E2E tests. Use `cold-no-maps` to trade this
diagnostic information for a lower peak. Unset or `default` uses Next's
built-in type check and default caching. These settings leave dev mode intact.

`MAISTER_MAX_CONCURRENT_HEAVY_CHECKS` sets the number of simultaneous marked
validation commands across worktrees on an execution host. Use a positive
integer, for example `1` on a 7 GiB stand. Leaving it unset preserves existing
parallelism. A slot covers the command's lifetime, including normal E2E server
shutdown. Each invocation's worker limits still apply.

Project maintainers classify commands in their package scripts by prefixing
the owning command with `sh ../scripts/heavy-check.sh`. Mark a command when
its measured peak would leave insufficient headroom for another such check,
or when it owns an expensive build, browser or database suite. In this repo
the marked entries are web build, typecheck, unit, integration, qualification
and E2E scripts (including their variants), and supervisor/MCP integration
scripts. A file filter passed to a marked command keeps its classification.
Internal fixture builds run under the enclosing test command's slot. Mark
the outer owner once; acquiring another slot inside it can deadlock at limit
one. Direct `pnpm exec` and custom shell commands participate only if wrapped.

Set the same limit in the environment of all participating commands. For ACP
sessions this is the supervisor/runner environment; for Flow CLI/check nodes
it is the web service environment. An adapter with a filtered shell
environment must pass the setting to the project command. Enabled mode uses
Python 3 and POSIX file locks. Commands use a private directory owned by the
execution user, by default `/tmp/maister-heavy-checks-<uid>`. For sandboxes
with private temp directories, mount a common writable directory and set
`MAISTER_HEAVY_CHECK_DIR` to its absolute path. All participants must see the
same underlying lock files. Drain active checks before changing the limit or
directory.

## Execution isolation settings

**Implemented.** Platform administrators set the [platform ceiling and runner
policy](screens/settings-acp-runners.md#execution-isolation-settings-implemented).
Authorized project editors set [project restrictions](screens/projects/project-settings-agents.md).
Review the saved revision before applying a change. A `409 isolation_settings_revision_changed`
requires reloading the current policy. An omitted grant inherits restrictions.
An explicit empty list grants nothing in that category.

The installed service currently leaves required isolation off. A write requiring
it returns `409 isolation_settings_unavailable`. There is no environment variable
to qualify a workload driver. See [deployment and recovery](deployment.md#execution-isolation-rollout-and-recovery)
for the difference between a saved policy, current eligibility and applied proof.

## Test-only isolation selector

`MAISTER_TEST_ISOLATION` is read only by
`web/test-support/process-isolation.ts`; `real-web.ts` and the owning
isolation/preflight suites consume the resolved driver. It is not a production
configuration or `maister.yaml` field.

| Value | Contract |
|---|---|
| unset | Select the supported platform's driver: Darwin `sandbox-exec`; Linux `bubblewrap`, with explicit capability/policy prerequisites |
| `sandbox-exec` | Darwin kernel sandbox; unsupported platform or missing executable fails explicitly |
| `bubblewrap` | Implemented Linux rootless namespace test driver; required namespace/options/policy refusal fails explicitly, with no ordinary-exec fallback; current full Linux 57/both-Node and hosted qualification remain open |
| any other value | Explicit unsupported-driver failure |

Linux prerequisites and their qualification scope live in
[getting started](getting-started.md#production-isolation-test-prerequisites)
and [test infrastructure](system-analytics/test-infrastructure.md#linux-environments-and-qualification-designed).
The current production Dockerfile does not provision this test-only dependency;
neither setting this variable nor choosing a Linux image creates a production
filesystem boundary. Production Docker/Compose/systemd and server env contracts
remain unchanged.

`MAISTER_TEST_BUILT_WEB` is an existing private fixture handoff, consumed by
`web/test-support/fixtures/process-cleanup-stack.ts` and the Linux lifecycle
fixture. It carries the outer fixture's verified `ProductionWebBuild` JSON
(`revision`, `buildId`, `artifactPath`, `invocationId`). `startRealWeb` verifies
the current revision, build stamp, BuildID and artifact path before launch;
a malformed or stale handle fails explicitly. Without this handoff, the Linux
fixture builds through the ordinary owning invocation. A diagnostic that uses
a separately built handle must report that provenance and its build time; it
does not satisfy the fresh-build/full-lane qualification gate by itself.

## Environment variables (server tier)

Read by Next.js (`web/`) and `supervisor/` at startup:

Web listens on `0.0.0.0` by default. Set `MAISTER_WEB_BIND_ADDRESS` to an IP
address when Web should listen on a specific interface, such as `127.0.0.1`
for a reverse proxy on the same machine. Development accepts `--hostname`
to override this setting.

| Var                                            | Required                                                             | Default                                                           | Used by                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| ---------------------------------------------- | -------------------------------------------------------------------- | ----------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `AUTH_SECRET`                                  | yes                                                                  | —                                                                 | Auth.js v5 session JWT signing. Generate with `openssl rand -base64 33`. Must be identical across all web replicas.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| `AUTH_URL`                                     | no                                                                   | derived from request host                                         | Canonical HTTP(S) app URL (e.g. `https://maister.example.com`); an Auth.js base path is allowed. Interactive task actions use its origin, including when a proxy rewrites Host. Empty means unset; nonempty malformed URLs, credentials, query or fragment fail closed with a static CONFIG diagnostic. Without it, those actions use actual HTTP Host plus request protocol, ignoring forwarded headers. Leave blank in dev.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| `SEED_ADMIN_EMAIL`                             | no                                                                   | `admin@maister.local`                                             | `pnpm db:seed` — email for the initial admin user.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| `SEED_ADMIN_PASSWORD`                          | no                                                                   | `maister-admin`                                                   | `pnpm db:seed` — password for the initial admin user. Change before any shared use.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| `MAISTER_TEMP_PASSWORD_LENGTH`                 | no                                                                   | `12`                                                              | Web tier. Length of admin-provisioned auto-generated one-time temp passwords (clamped to a minimum of 12). Governs GENERATED passwords only — admin-typed passwords keep the 12-character minimum. Read server-side by the web tier; never logged.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| `MAISTER_AUTH_LOCAL_ENABLED`                   | no                                                                   | `true`                                                            | **(Implemented — [ADR-231](decisions.md#adr-231-oidc-and-oauth2-provider-federation-encrypted-token-persistence-role-synchronization-and-federated-logout).)** Web tier. Enables local PostgreSQL email/password authentication. Setting `false` with zero configured external providers fails closed with `CONFIG`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| `MAISTER_AUTH_LOCAL_REGISTRATION_ENABLED`      | no                                                                   | `true` (0 external providers) / `false` (≥ 1 external provider)   | **(Implemented — ADR-231.)** Web tier. Controls public self-registration (`POST /api/auth/register` and `/login` Register tab). Always explicitly overridable with `true` or `false`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| `MAISTER_AUTH_PROVIDERS`                       | no                                                                   | `[]`                                                              | **(Implemented — ADR-231.)** Web tier. JSON array of `1..N` typed external auth providers (`kind: "oidc"` or `kind: "github"`). Mutually exclusive with `MAISTER_OIDC_*` shorthand (`CONFIG` on conflict). Boot logs emit sanitized provider IDs/modes at `INFO` and field-path-only errors at `ERROR`, never secrets.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| `MAISTER_OIDC_ISSUER`                          | no                                                                   | —                                                                 | **(Implemented — ADR-231.)** Web tier. Single-provider OIDC shorthand issuer URL (e.g. `https://idp.example.com/realms/maister`). Requires `MAISTER_OIDC_CLIENT_ID` and `MAISTER_OIDC_CLIENT_SECRET`. Optional shorthand companions: `MAISTER_OIDC_ID` (default `oidc`), `MAISTER_OIDC_NAME` (`SSO`), `MAISTER_OIDC_SCOPES`, `MAISTER_OIDC_PROVISIONING_MODE` (`auto_active\|pending_approval\|existing_only`), `MAISTER_OIDC_LINK_BY_EMAIL` (`verified_only\|never`), `MAISTER_OIDC_ROLE_SYNC_MODE` (`sync_on_login\|initial_only\|manual`), `MAISTER_OIDC_ROLE_CLAIM`, `MAISTER_OIDC_ROLE_MAP`, `MAISTER_OIDC_DEFAULT_ROLE`, `MAISTER_OIDC_REQUIRE_MAPPED_ROLE`, `MAISTER_OIDC_PROJECT_ROLE_CLAIM`, `MAISTER_OIDC_PROJECT_ROLE_PATTERN`, `MAISTER_OIDC_PROJECT_ROLE_MAP`, `MAISTER_OIDC_ALLOWED_DOMAINS`, `MAISTER_OIDC_GROUPS_CLAIM`, `MAISTER_OIDC_REQUIRED_GROUPS`, `MAISTER_OIDC_FEDERATED_LOGOUT`, `MAISTER_OIDC_END_SESSION_URL`, `MAISTER_OIDC_JWKS_URI`, `MAISTER_OIDC_BACKCHANNEL_LOGOUT`, `MAISTER_OIDC_ALLOW_INSECURE_HTTP`. For private CAs, set standard Node `NODE_EXTRA_CA_CERTS`. |
| `MAISTER_OIDC_TOKEN_ENCRYPTION_KEY`            | no                                                                   | HKDF(`AUTH_SECRET`)                                               | **(Implemented — ADR-231.)** Web tier. Optional dedicated 32-byte key (base64/hex or ≥ 32-char secret passed through HKDF-SHA256) used for AES-256-GCM encryption of `accounts.{access_token,refresh_token,id_token}` with row+field AAD. Never logged or exposed to clients.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| `DB_URL`                                       | yes                                                                  | —                                                                 | `lib/db/client.ts`; accepts only `postgres://...` or `postgresql://...`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| `MAISTER_DB_POOL_MAX`                          | no                                                                   | `25`                                                              | Postgres pool size in `lib/db/client.ts` (pool also sets `connectionTimeoutMillis: 10_000` and `idleTimeoutMillis: 30_000`)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| `MAISTER_CLI_INHERIT_ENV`                      | no                                                                   | off                                                               | **(Implemented, [ADR-153](decisions.md#adr-153-flow-child-process-env-isolation--allow-listed-env-for-clicheckprobe-children).)** Web tier compatibility escape hatch: `1/true/on/yes` makes flow-spawned bash children (`cli`/`check` node commands, `command_check` gates, `requirements[]` probes) inherit the FULL web process env — including secrets — as before ADR-153, with a once-per-process warn. Default (off) gives children only the allow-listed env (`web/lib/flows/child-env.ts`). Host/service-env only; use only while migrating a package that relied on ambient env, then unset.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| `MAISTER_MAX_CONCURRENT_RUNS`                  | no                                                                   | `6`                                                               | Global Flow/scratch run concurrency cap (across all projects; counts `run_kind IN ('flow','scratch')`). Scheduler `flow_run` jobs delegate to this existing launch queue instead of consuming `command` budgets. (ADR-089 — owner-requested default bump `3 → 6`; env semantics unchanged.)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| `MAISTER_MAX_CONCURRENT_AGENTS`                | no                                                                   | `3`                                                               | **(Implemented, ADR-089.)** Separate concurrency budget for platform-agent runs (`run_kind='agent'`) enforced at `tryStartRun` with its own `Pending` FIFO — agent runs never consume Flow slots and vice versa. **Consensus (ADR-109)** also uses this ceiling for ephemeral verification/synthesis ACP sessions through an internal limiter; tokens are released in `finally` and these sessions are not `runs` rows. Repurposed from its obsolete scheduler-era meaning (SQL claim budget for `agent_tick` attempts — `agent_tick.dispatcher` is now a hardcoded-budget-1 singleton).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| `MAISTER_MAX_CONCURRENT_LIBRARIAN_TURNS` | no | `3` | **(Implemented — [ADR-185](decisions.md#adr-185).)** Web tier. Global pool of personal-librarian runs (`run_kind='librarian'`) holding a slot, i.e. `Running` for a turn — a third budget beside `MAISTER_MAX_CONCURRENT_RUNS` and `MAISTER_MAX_CONCURRENT_AGENTS`, enforced in `tryStartRun` under the scheduler advisory lock. A full pool leaves the run `Pending` and the turn `admitted`, promoted FIFO when a slot frees — never a refusal. A parked conversation (`NeedsInputIdle` between turns) holds no slot. |
| `MAISTER_LIBRARIAN_TURN_MAX_MINUTES` | no | `10` | **(Implemented — ADR-185.)** Web tier. Turn deadline: sets `librarian_turns.deadline_at` and the turn token's `project_tokens.expires_at`. Past it the watchdog cancels the prompt, revokes the token and fails the turn `deadline`. |
| `MAISTER_LIBRARIAN_CONTEXT_MAX_CHARS` | no | `60000` | **(Implemented — ADR-185/188.)** Web tier. Character cap on one composed context. The latest message is retained; a cut is recorded in `librarian_context_snapshots.truncated`. An unsummarized segment tail above half the cap queues a tool-less summary turn. |
| `MAISTER_LIBRARIAN_DAILY_TURNS_PER_USER` | no | `200` | **(Implemented — ADR-185.)** Web tier. Per-user daily turn cap, counted in `librarian_conversations.daily_turn_date` / `daily_turn_count` under the conversation row lock. Exhaustion refuses admission with `BUDGET_EXCEEDED`; the message stays visible. |
| `MAISTER_LIBRARIAN_OPERATION_RECONCILE_SECONDS` | no | `120` | **(Implemented — [ADR-187](decisions.md#adr-187).)** Web tier. Age after which admission and the turn sweep reconcile an `admitted` operation by durable causal reference, settling an unapplied local effect as `failed` (`not_applied`). An external effect with no conclusive reference remains `unknown` and is never reissued. Reset and clear wait through this uncertainty window, then may proceed while preserving the unknown receipt. |
| `MAISTER_LIBRARIAN_HISTORY_RETENTION_DAYS` | no | `365` | **(Implemented — [ADR-190](decisions.md#adr-190).)** Web tier. The `system_sweep` retention pass deletes old `librarian_messages` in durable keyset batches of 500. |
| `MAISTER_LIBRARIAN_SNAPSHOT_RETENTION_DAYS` | no | `30` | **(Implemented — ADR-190.)** Web tier. The same pass deletes old `librarian_context_snapshots` after their turns are terminal. |
| `MAISTER_LIBRARIAN_CONFIRMATION_TTL_MINUTES` | no | `60` | **(Implemented — ADR-187.)** Web tier. Lifetime of a pending `librarian_cards` row (`expires_at`). Deciding an expired card refuses `CONFLICT` (`details.reason: target_changed`); the sweep marks it `expired`. |
| | | | **All eight librarian variables (Implemented):** read by the **web tier only** — the supervisor never reads them. Each must be a positive integer: unset takes the default, and any other value refuses web boot with `CONFIG`. They live in the host/service env and `.env.example`; no compose file defines the web service (ADR-023), so no compose file changes. Enablement and runner are not env: see [Personal librarian — `platform_runtime_settings`](#personal-librarian--platform_runtime_settings-implemented--adr-185). |
| `MAISTER_MAX_AGENT_CHAIN_DEPTH`                | no                                                                   | `2`                                                               | **(Implemented — ADR-156.)** Web tier. Caps agent→agent trigger chains ACROSS and WITHIN projects. `runs.agent_chain_depth` is snapshotted at launch: an agent run launched from a domain event whose `actor_type = 'agent'` inherits `parentDepth + 1`; every other trigger source (manual, cron, webhook, flow-node binding) seeds `0`. Enforced at two points — the cross-project reach check (`canAgentReachProject`) denies with an existence-hiding 404 + audited WARN `reason: "chain_depth_exhausted"`, and the agent-launch-from-agent-authored-event path refuses the launch, WARNs, and skips the candidate rather than throwing (the consumer's idempotent contract). Closes BOTH ping-pong hazards: cross-project A→B→A, and the same-project A↔B pair that existing self-exclusion (own events only) does not cover. Host/service-env only ([ADR-023](decisions.md#adr-023-run-web--supervisor-on-the-host-containerize-only-postgres)).                                                                                                                                                                                                                                                                                                                                        |
| `MAISTER_CONTEXT_MOUNT_ENABLED`                | no                                                                   | `true`                                                            | **(Implemented — ADR-157.)** Web tier. Platform kill switch for read-only sibling-repo context mounts. Default on (unset ⇒ on); off stops NEW mount materialization — a flow node's `settings.context_repos` and an attachment's `context_repos` resolve to no mounts and the session launches without them. In-flight runs keep the mounts they already snapshotted on `runs.context_mounts`, and the terminal/GC release paths keep working off that snapshot. Host/service-env only ([ADR-023](decisions.md#adr-023-run-web--supervisor-on-the-host-containerize-only-postgres)).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| `MAISTER_CONTEXT_REPOS`                        | no (derived — never set by hand)                                     | derived per session                                               | **(Implemented — ADR-157.)** Supervisor → ACP adapter child. JSON array of the resolved sibling mounts, e.g. `[{"slug":"api","path":"/abs/mount","ref":"main","commit":"<sha40>"}]`. Derived by the supervisor from the first-class `contextMounts[]` field on `POST /sessions` — NOT an `executor.env` entry (that is the provider-secret channel), and never operator-authored. Injected into the ACP child ONLY: it is deliberately absent from the [ADR-153](decisions.md#adr-153-flow-child-process-env-isolation--allow-listed-env-for-clicheckprobe-children) allow-list, so `cli`/`check`/gate/probe children never see it — matching the DSL rule that `settings.context_repos` is accepted only on `ai_coding`/`judge`/`orchestrator` nodes. See [`supervisor.md`](supervisor.md) and [`flow-dsl.md`](flow-dsl.md).                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| `MAISTER_MAX_CONCURRENT_COMMANDS`              | no                                                                   | `2`                                                               | **Implemented.** SQL claim budget for concurrent `command` scheduler attempts; invalid or non-positive values fall back to `2` and do not reduce or override `MAISTER_MAX_CONCURRENT_RUNS`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| `MAISTER_UPGRADE_MAINTENANCE`                  | no                                                                   | off                                                               | **Implemented (S4.1).** The staged execution data-plane upgrade fence. Accepts `1`/`true`/`on`/`yes`. While it is set, Web pauses new host enrollment, Run admission, new prompt turns, scheduler claims and system sweeps. Admin and launch refusals use `upgrade_maintenance_fence`. Current supervisors can reconnect and report accepted work. Authorized reads and draining controls stay open. Set it on every web process before freezing legacy sources, and unset it after the cut-over. See [execution data cutover](system-analytics/execution-data-cutover.md). |
| `MAISTER_LEGACY_RUNTIME_ROOT`                  | only for `execution-data-plane:import-legacy`                        | —                                                                 | **Implemented (S4.2–S4.6).** The frozen Stage A runtime root (`<root>/.maister/<slug>/runs/<runId>/`) the import CLI reads during the cut-over — a local operator input confined to the inventory, copy, rows and verify phases. Never set on the web tier: after the cut-over the web process must not be able to reach it (D9 step 11). |
| `MAISTER_IMPORT_ADMISSION_DIR`                 | only for the supervisor in import mode; read by the import CLI       | —                                                                 | **Implemented (S4.3–S4.6).** The operator-owned, durable manifest directory (`0700`): the frozen manifest `import-<id>.sqlite`, the supervisor's progress ledger and the maintenance Unix socket `admission/import.sock` live there. Setting it together with `MAISTER_IMPORT_ADMISSION_ID` boots the supervisor with the maintenance import listener; the CLI takes `--manifest-dir` from it when the flag is absent. Keep it outside the web process's OS authority and remove it with the import authority. |
| `MAISTER_IMPORT_ADMISSION_ID`                  | only with `MAISTER_IMPORT_ADMISSION_DIR`                             | —                                                                 | **Implemented (S4.3).** The single import id the supervisor admits (`^[A-Za-z0-9._:-]{1,64}$`), one for the whole cut-over. Each boot mints the next generation and logs it as `import_admission_enabled`; the CLI must carry that generation, and a stale one refuses. |
| `MAISTER_MAX_CLI_TIMEOUT_MS`                   | no                                                                   | `3600000` (1 h)                                                   | **(Implemented.)** Host-wide ceiling for a cli/check node's declared `settings.timeoutMs` (see [`flow-dsl.md`](flow-dsl.md#node-actions-review-and-gates)). The effective per-command timeout is `min(settings.timeoutMs ?? 300000, ceiling)`; requests above the ceiling clamp with a warning, they never fail validation. Invalid or non-positive values fall back to `3600000`. Read by `web/lib/flows/runner-cli.ts`; host/service-env only — wired into `.env.example` + this doc, never `compose.yml` (mirrors the `MAISTER_NODE_OUTPUT_MAX_BYTES` precedent).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| `MAISTER_TASK_QUEUE_EDGE_DRAIN`                | no                                                                   | `on`                                                              | **(Implemented, [ADR-121](decisions.md#adr-121-priority-ordered-dependency-draining-task-queue-unified-admission-gate); amended [ADR-255](decisions/adr-255.md) P5.)** Toggles the **C2 fresh-Backlog-task** source of the unified admission gate (and the 60s `auto-launch-triaged` poll backstop) across Flow and agent pools. `off` ⇒ no slot-free auto-pull of NEW tasks; immediate qualification enqueue, accepted Pending promote (C1), cap-safe resume (C3), and priority ordering stay ON regardless (INV-7). Accepts `on/off/true/false/1/0/yes/no` (else falls back to `on`). A project overrides per-project via `task_queue_settings.edgeDrain`. Project-level automatic direct-agent task launch is separately opt-in via `task_queue_settings.allowAgentAutoLaunch` (default `false`, never inferred from `edgeDrain`).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| `MAISTER_TASK_QUEUE_AUTO_RESERVE`              | no                                                                   | `2`                                                               | **(Implemented, [ADR-121](decisions.md#adr-121-priority-ordered-dependency-draining-task-queue-unified-admission-gate); amended [ADR-255](decisions/adr-255.md) P5.)** Flow-pool-only slots reserved from auto-drain — auto-drained Flow Backlog-task runs never exceed `flowCap − reserve`, leaving guaranteed headroom for scratch/manual/resume (INV-8); direct-agent pool capacity is never debited by this Flow reserve. `0` disables the reserve; invalid/negative values fall back to `2`. Global only (no per-project reserve).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| `MAISTER_MAX_ORCHESTRATOR_FANOUT` | no | `16` | **(Implemented, [ADR-098](decisions.md#adr-098-orchestrator-engine--supervisory-node-governed-run-tree-delegation-toolset-success-gated-task-dag-idle-checkpoint-waitresume).)** Web tier. Per-orchestrator cap on LIVE delegated children. **(Amended — [ADR-163](decisions.md#adr-163-flow-target-delegation--carrier-task-shared-admission-canonical-flow-launcher).)** It counts live children of BOTH kinds — agent and flow — across the orchestrator's whole fan-out, not the size of one `run_plan` batch, and one shared helper enforces it on every child-creation edge (`run_delegate`, `run_plan`'s source launch, and the as-plan auto-launcher) under a per-orchestrator advisory lock held through the child run's INSERT. **(Amended — [ADR-165](decisions.md#adr-165-governed-recursive-agent-harness--public-run-results-result-profiles-effective-recursion-bounds-result-only-completion), Designed.)** For a manifest at `compat.engine_min >= 3.7.0` the node's `settings.delegation.max_fanout` is LIVE and the effective cap is `min(this env value, declared ?? 6)` — the env value is a ceiling the author can only lower. Below that floor the declaration stays ADVISORY (recorded, not read), exactly as ADR-163 left it. No new environment variable is introduced. **Consensus (ADR-109)** reuses the same helper as the hard `participants[]` cap and does not introduce a per-node raise above the host limit. An over-limit request is refused with `MaisterError({ code: "CONFIG" })` and no partial run-tree is written; `run_plan` additionally keeps a cheap batch-length pre-check so an obviously oversized batch is rejected before any resolution work. |
| `MAISTER_ORCHESTRATOR_MAX_DEPTH` | no | `3` | **(Implemented, [ADR-098](decisions.md#adr-098-orchestrator-engine--supervisory-node-governed-run-tree-delegation-toolset-success-gated-task-dag-idle-checkpoint-waitresume).)** Web tier. Run-tree recursion bound (`runs.parent_run_id` depth) for orchestrator delegation; **(Amended — [ADR-165](decisions.md#adr-165-governed-recursive-agent-harness--public-run-results-result-profiles-effective-recursion-bounds-result-only-completion), Designed.)** For a manifest at `compat.engine_min >= 3.7.0` the node's `settings.delegation.max_depth` is LIVE and the effective bound is `min(this env value, declared ?? 2)`, min-merged again with the root's and the parent's snapshots; below that floor it stays ADVISORY. The effective bounds are snapshotted on `runs.delegation_bounds` at node start, so changing this variable never alters a running tree. **Consensus (ADR-109)** draft child runs are regular run-tree children and reuse the same depth guard. Decided inside the child launcher's run-insert transaction by the one `admitDelegatedChild` helper (ADR-163) — an over-depth request is refused with `MaisterError({ code: "CONFIG" })` and nothing is written. |
| `MAISTER_EVENT_STREAM_STALL_SECONDS`           | no                                                                   | `300`                                                             | **(Implemented.)** Web: execution event-stream stall window (seconds). There is no heartbeat event type and one `execution_event_streams` row serves a whole host, so a quiet stand is normal — a stream counts as stalled only when an OPEN command (`delivering`/`accepted`) produced no event for this long while `execution_hosts.readiness = 'ready'`. The `system_sweep` pass then restarts the stream's consumer loop and records the attempt; only a stream a restarted consumer still cannot advance is degraded to `state='lost'`. Every committed ingest batch advances `last_seen_at`, and a batch is cut at most 100 ms after its first row, so batching never reads as silence (Implemented — ADR-167 amendment 2026-09-25). Floor 1. Read by `web/lib/instance-config.ts:eventStreamStallSeconds()`; enforced by `web/lib/execution-host/events/stream-health.ts`. Host/service-env only ([ADR-023](decisions.md#adr-023-run-web--supervisor-on-the-host-containerize-only-postgres)). |
| `MAISTER_RECONCILE_SWEEP_INTERVAL_SECONDS`     | retired                                                              | ignored                                                           | **Retired P0-6.** Presence logs one boot WARN and never refuses boot. Reconciliation runs inside `system_sweep.default` on the unified scheduler clock every 60 seconds. See [deployment](deployment.md#scheduler-clock). |
| `MAISTER_RECONCILE_GRACE_SECONDS`              | no                                                                   | `90`                                                              | Web: grace window before a no-live-session agent run is crashed (protects in-flight launches/recovers)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| `MAISTER_GC_AGE_DAYS`                          | no                                                                   | `14`                                                              | Web: age before Abandoned/Done/Failed worktrees (Failed: ADR-181) + Removed flow revisions are GC'd                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| `MAISTER_COST_RECONCILE_LOOKBACK_HOURS`        | no                                                                   | `168`                                                             | **(Implemented, [ADR-117](decisions.md#adr-117-reliable-cost-rollup-reconciliation-and-per-runner-cost-attribution).)** Web: lookback window (hours) for the `system_sweep` cost-rollup backstop reconcile — only runs whose `ended_at` is within this window are candidates. Floor 1. Default 168 (7d, matching the GC horizon). Read by `web/lib/instance-config.ts:costReconcileLookbackHours()`; enforced by `web/lib/runs/cost-reconcile-sweep.ts`. Host/service-env only — `web` runs on the host ([ADR-023](decisions.md#adr-023-run-web--supervisor-on-the-host-containerize-only-postgres)), never a compose var.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| `MAISTER_RALPH_MAX_ATTEMPTS`                   | no                                                                   | `5`                                                               | **(Implemented, [ADR-095](decisions.md#adr-095-flow-execution-control-policy--snapshotted-preset--composable-autonomy-axes-fail-closed-no-blind-ship).)** Execution-policy ralph-loop (axis A2, `crashRetry=ralph_loop` — the unattended preset): hard cap on TOTAL attempts per task (original launch + auto-relaunches) before the task holds in Backlog for a human. Floor 1. Read by `web/lib/instance-config.ts:ralphMaxAttempts()`; enforced by the `run.failed` consumer `web/lib/runs/ralph-loop.ts`. Host/service-env only — `web` runs on the host ([ADR-023](decisions.md#adr-023-run-web--supervisor-on-the-host-containerize-only-postgres)), never a compose var.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| `MAISTER_AUTO_RETRY_MAX_ATTEMPTS`              | no                                                                   | `3`                                                               | **(Implemented, [ADR-095](decisions.md#adr-095-flow-execution-control-policy--snapshotted-preset--composable-autonomy-axes-fail-closed-no-blind-ship).)** Execution-policy in-run auto-retry (axis A2, `crashRetry=auto_retry`): hard cap on TOTAL ledger attempts for a `retry_safe` node re-dispatched in-run on a transient code (`SPAWN`/`EXECUTOR_UNAVAILABLE`/`CHECKPOINT`/`ACP_PROTOCOL`) when no per-node `retry_policy` is declared (the author's `retry_policy` wins). Floor 1. Read by `web/lib/instance-config.ts:autoRetryMaxAttempts()`; synthesizes an ADR-080 retry in `web/lib/flows/graph/runner-graph.ts`. Host/service-env only.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| `MAISTER_BUDGET_HARD_MULTIPLIER`               | no                                                                   | `1.25`                                                            | **(Implemented, [ADR-101](decisions.md#adr-101-cost-budget-governance--budget-execution-policy-axis-token-metered-warn-escalate-terminate-ladder-fail-open).)** Execution-policy `budget` axis: the multiplier deriving a scope's TERMINATE ceiling `hardMaxTokens` from its ESCALATE ceiling `maxTokens` when `hardMaxTokens` is unset (`hardMaxTokens = maxTokens × this`). Read by the **web tier** (the keepalive-sweeper budget watchdog). Host/service-env only — `web` runs on the host ([ADR-023](decisions.md#adr-023-run-web--supervisor-on-the-host-containerize-only-postgres)), so this is never a container/compose var.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| `MAISTER_DEFAULT_UNATTENDED_BUDGET_TOKENS`     | no                                                                   | unset (no default ceiling)                                        | **(Implemented, [ADR-101](decisions.md#adr-101-cost-budget-governance--budget-execution-policy-axis-token-metered-warn-escalate-terminate-ladder-fail-open).)** Execution-policy `budget` axis: when set, seeds a `tree`-scope token ceiling for an `unattended`-preset launch that declares no explicit budget (the launch dialog also shows a non-blocking hint). Unset ⇒ an unattended run stays unbounded (fail-open). Read by the **web tier**. Host/service-env only ([ADR-023](decisions.md#adr-023-run-web--supervisor-on-the-host-containerize-only-postgres)) — never a container/compose var.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| `MAISTER_HOOK_REPETITION_MAX`                  | no                                                                   | `5`                                                               | **(Designed — [ADR-108](decisions.md#adr-108-declarative-guardrailhook-engine--universal-supervisor-acp-seam-interceptor-native-materializer-seam-and-hook-trip-hitl-escalation).)** Guardrail hook engine: consecutive-identical tool-call cap before the `repetition` breaker halts. Auto-armed for `unattended`-preset runs (per-node opt-out); a node may override. Read by the **web tier** (folded into the resolved `hooksConfig`). Host/service-env only ([ADR-023](decisions.md#adr-023-run-web--supervisor-on-the-host-containerize-only-postgres)) — never a container/compose var.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| `MAISTER_HOOK_NO_PROGRESS_TURNS`               | no                                                                   | `150`                                                              | Guardrail hook engine: completed, deduplicated operations without new mutation or investigation evidence before the `no_progress` breaker halts. Per-node `settings.hooks.noProgress.maxTurns` overrides this default. Auto-armed for `unattended`-preset runs (per-node opt-out). Read by the **web tier**. Host/service-env only (ADR-023) — never a container/compose var.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| `MAISTER_HOOK_DEFAULT_WRITABLE_PATHS`          | no                                                                   | unset (⇒ worktree root)                                           | **(Designed — ADR-108.)** Guardrail hook engine: comma-separated default writable glob set for a node that opts into `path_guard` without listing `allowedPaths`. Unset ⇒ the worktree root (the guard then denies only out-of-tree writes). `path_guard` is always opt-in. Read by the **web tier**. Host/service-env only (ADR-023) — never a container/compose var.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| `MAISTER_CAPABILITY_DENY_ESCALATION_THRESHOLD` | no                                                                   | `3`                                                               | **(Implemented — [ADR-130](decisions.md#adr-130-adapter-agnostic-capability-enforcement-at-the-acp-seam).)** `capability_guard` enforcement: number of consecutive out-of-profile tool-call denials before the seam halts the session and escalates a `hook_trip` HITL (`N`). Resolved by the **web tier** and delivered on the `enforcementProfile` (the supervisor stays config-free for the threshold, matching the `MAISTER_HOOK_REPETITION_MAX` pattern). Host/service-env only (ADR-023) — never a container/compose var.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| `MAISTER_GC_WARNING_DAYS`                      | no                                                                   | `2`                                                               | Web: TTL warning window before removal (color ramp)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| `MAISTER_GC_ARCHIVE_PUSH`                      | no                                                                   | `false`                                                           | Web: push the `maister/archive/<runId>` branch to the remote during GC preserve **and** (ADR-181) operator archive/drop                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| `MAISTER_CRON_TOKEN`                           | no (empty ⇒ `/api/cron/gc` and `/api/cron/tick` return 503 disabled) | (none)                                                            | **Server-only secret** for token-guarded cron routes — never logged or streamed. An unset timer plus a nonempty token resolves to `external_tick`; configuration is not proof of invocation. `/api/cron/gc` remains a compatibility wrapper. See [deployment](deployment.md#scheduler-clock). |
| `MAISTER_SCHEDULER_TIMER_ENABLED`              | no                                                                   | auto                                                               | **Implemented (P0-6).** Unset starts the fallback timer unless `MAISTER_CRON_TOKEN` selects external ownership. Literal `true` always starts fallback; literal `false` requires a token or resolves `missing_tick` with a boot WARN. Empty is unset; any other value is `CONFIG`. Single-box deployment sets `true` explicitly. |
| `MAISTER_SCHEDULER_TICK_INTERVAL_SECONDS`      | no                                                                   | `60`                                                              | **Implemented.** Fallback timer cadence only; fixed-interval job cadence lives per `scheduler_jobs.cadence_interval_seconds`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| `MAISTER_MAX_WAIT_SECONDS` | no | `604800` | Web-only lifetime cap at wait registration. Integer seconds from 1 through 2678400. Invalid values refuse web startup. The stored cap also bounds extensions. |
| `MAISTER_SCHEDULER_ATTEMPT_TIMEOUT_SECONDS`    | no                                                                   | `300`                                                             | **Implemented.** Lease timeout for stuck `Claimed`/`Running` scheduler attempts before reaping as `Failed`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| `MAISTER_SCHEDULER_AGENT_TICK_MAX_FAILURES`    | no                                                                   | `3`                                                               | **Implemented.** Auto-disable threshold for repeated `agent_tick` precondition/launcher failures during result recording and lease reaping; invalid or non-positive values fall back to `3`. Other job kinds use `scheduler_jobs.max_failures`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| `MAISTER_EVENT_STREAM_LAG_SECONDS`             | no                                                                   | `120`                                                             | **Implemented (P0-7).** Positive safe-integer seconds an ingest/projection backlog must remain above 100 before it can qualify for the three-progressing-sweep lag WARN. Invalid/empty values refuse web boot with `CONFIG`. Observability only: it never changes stall/lost state. |
| `MAISTER_PROMOTION_CLAIM_TIMEOUT_SECONDS`      | no                                                                   | `300`                                                             | **(Implemented — ADR-058, Codex F1.)** Stale-`claiming` claim reclaim window (seconds), for BOTH claim axes: a `workspaces.promotion_state='claiming'` claim older than this is reclaimable by the next promote attempt (crash recovery), which re-mints `promotion_attempt_id`, and `canReclaimLifecycle` applies the same window to a stale `lifecycle_operation_state='claiming'` slot. **(ADR-141)** It also derives the branch-sync claim heartbeat: a live sync driver refreshes `lifecycle_operation_claimed_at` every `window / 4` (floored at 1s), so lowering this makes a live sync beat proportionally more often. That heartbeat is what lets `claimed_at` mean "last known alive" rather than "claim start" — without it a sync outliving this window has its slot stolen, dropping the `name='sync'` predicate that promote's reverse fence reads. Read by the web tier's shared `promoteRun` service, `workbench-lifecycle/service.ts`, and `runs/sync-target.ts`. Host/service-env only — the default compose stays Postgres-only per [ADR-023](decisions.md#adr-023-run-web--supervisor-on-the-host-containerize-only-postgres), so this is never a container/compose var.                                                                                                   |
| `MAISTER_AUTO_PROMOTION`                       | no                                                                   | `on`                                                              | **(Designed — [ADR-126](decisions.md#adr-126-auto-promotion-lanes).)** Platform kill switch for lane-bounded auto-promotion. `on` (default; unset ⇒ on) lets the `auto_promote` sweep evaluate `Review` flow runs; `off` stops NEW auto-promotions within one tick (in-flight `promoteRun` calls complete). Independent of and ANDed with each project's master toggle in `projects.auto_promotion`. Read by the web tier (`autoPromotionEnabledFromEnv()`); host/service-env only per [ADR-023](decisions.md#adr-023-run-web--supervisor-on-the-host-containerize-only-postgres).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| `MAISTER_API_BASE_URL`                         | no                                                                   | `http://localhost:3000`                                           | **(Implemented)** MCP facade: base URL of the MAIster REST API the `mcp/` package wraps (e.g. `http://localhost:3000` in dev; external HTTPS in prod).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| `MAISTER_PROJECT_TOKEN`                        | no                                                                   | (none)                                                            | **(Implemented)** MCP facade **stdio/local-only** project/run-bound token. Takes precedence over `MAISTER_ACCESS_TOKEN`. **IGNORED** under the Streamable-HTTP transport, which requires a per-request inbound bearer forwarded verbatim to `/api/v1/ext`. Not a web-tier secret — never read by `web/` or `supervisor/`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| `MAISTER_ACCESS_TOKEN`                         | no                                                                   | (none)                                                            | **(Implemented)** MCP facade **stdio/local-only** personal access token fallback for account-wide workflows such as `hitl_inbox`. Used only when `MAISTER_PROJECT_TOKEN` is unset or empty. **IGNORED** under Streamable-HTTP. Not read by `web/` or `supervisor/`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| `MCP_TRANSPORT`                                | no                                                                   | (unset → `http`)                                                  | **(Implemented)** MCP facade transport select. Unset = Streamable-HTTP (remote; per-request inbound bearer, no ambient token). `stdio` (or `--stdio`) = local stdio transport reading `MAISTER_PROJECT_TOKEN`, then `MAISTER_ACCESS_TOKEN` as fallback. |
| `MAISTER_MCP_TOOLSET`                          | no                                                                   | (unset → legacy catalog)                                          | **(Implemented — ADR-247)** MCP facade profile select (`personal-assistant` or `project-integration`; unset/empty selects the legacy catalog; unknown values refuse startup). |
| `MCP_HOST`                                     | no                                                                   | `0.0.0.0`                                                         | **(Implemented)** MCP facade HTTP bind interface for Streamable-HTTP. Non-loopback IPv6 addresses are automatically bracketed in the default `Host` allowlist. Unused under stdio. |
| `MCP_PORT`                                     | no                                                                   | `3001`                                                            | **(Implemented)** MCP facade HTTP bind port for the Streamable-HTTP transport (integer `1..65535`; invalid values refuse startup). Unused under stdio. |
| `MCP_ALLOWED_HOSTS`                            | no                                                                   | loopback (`localhost,127.0.0.1,[::1]`) + non-loopback `MCP_HOST`  | **(Implemented)** Comma-separated `Host` allowlist for `/mcp` DNS-rebinding protection (supports `host` or `host:port`, or `*` to opt out). Required when exposing Streamable-HTTP behind a reverse proxy on a non-loopback hostname. |
| `MCP_ALLOWED_ORIGINS`                          | no                                                                   | loopback `http`/`https` origins on `MCP_PORT` and default ports   | **(Implemented)** Comma-separated `Origin` allowlist checked whenever an `Origin` header is present on `/mcp` (supports `*` to opt out). Required for remote browser-based MCP clients. |
| `MAISTER_TRUSTED_FLOW_SOURCE_PREFIXES`         | no                                                                   | unset (empty)                                                     | Flow package trust policy (ADR-021). Comma-separated source-URL prefixes that are `trusted_by_policy` (auto-enabled on install). `local`/`file://` sources are always trusted by policy; every other git source is `untrusted` until an explicit per-(project, revision) trust confirmation. Read by the web tier (`web/lib/flows/trust.ts`) at install time.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| `MAISTER_TRUSTED_CAPABILITY_SOURCE_PREFIXES`   | no                                                                   | unset (empty)                                                     | **Implemented.** Comma-separated source-URL prefixes for `capability_imports[]` entries that are granted `trusted_by_policy` (auto-trusted on install, no explicit confirm required). Mirrors `MAISTER_TRUSTED_FLOW_SOURCE_PREFIXES` exactly — same prefix-match semantics, same `local`/`file://` always-trusted rule. Every other git source is `untrusted` until an operator calls `POST /api/projects/{slug}/capabilities/{capabilityRefId}/trust`. Setting `trust: explicit` on a `capability_imports[]` entry forces the confirm step even for policy-trusted sources. Read by `web/lib/capabilities/import.ts:resolveCapabilityTrust()`. See ADR-043.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| `MAISTER_PACKAGE_DISCOVERY_STALE_HOURS`        | no                                                                   | `24`                                                              | **(Implemented — ADR-088.)** Web: package-source discovery staleness window (integer hours; invalid/absent → default). At web startup, enabled `package_sources` rows with `last_checked_at` null or older than this are refreshed sequentially (fire-and-forget, per-source try/catch); the manual `/refresh` endpoint ignores the window. Wired through `.env.example`; host/service-env only — the default compose stays Postgres-only per [ADR-023](decisions.md#adr-023-run-web--supervisor-on-the-host-containerize-only-postgres), so this is never a container/compose var.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| `MAISTER_DEFAULT_PACKAGE_SOURCES`              | no                                                                   | unset → built-in (`https://github.com/maister-dev/maister-plugins`) | **(Implemented — ADR-088.)** Web: comma-separated list of default package-source URLs ensured at web boot. Each URL is inserted as a `package_sources` row when absent (insert-only, idempotent on the `url` unique index; an admin who disabled or deleted a default row is never re-created or re-enabled), then the same-boot discovery sweep picks up the freshly-seeded rows. A monorepo is ONE source — discovery scans `packages/*` within it. This is the ops-level "add more sources" path alongside the admin `/settings` UI. Unset → the built-in default list; an empty value (`""`) → opt out (ensure nothing) — empty is NOT the same as unset. Read by `web/lib/packages/catalog.ts` (`defaultPackageSourceUrls` / `ensureDefaultPackageSources`). Host/service-env only — never a container/compose var per [ADR-023](decisions.md#adr-023-run-web--supervisor-on-the-host-containerize-only-postgres).                                                                                                                                                                                                                                                                                                                                                                        |
| `MAISTER_KEEPALIVE_MINUTES`                    | no                                                                   | `30`                                                              | NeedsInput keep-alive window (minutes). **Web-only** (Implemented — ADR-180): read by the web tier alone for sweeper expiry, the activity-bump amount and the `useActivityPing` heartbeat at half-window. Bumped by every `POST /api/runs/:runId/activity`. The supervisor no longer reads it — it keeps the absolute `MAISTER_PERMISSION_MAX_HOURS` cap instead — and one boot WARN (never a refusal) fires if it is still set in the supervisor env.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| `MAISTER_MAX_OPERATOR_RESTARTS`                | no                                                                   | `10`                                                              | **(ADR-161 — Implemented.)** Web tier. Per-run hard cap on OPERATOR-initiated node restarts (`node_attempts.decision='operator_interrupt'`). These are deliberately EXCLUDED from a flow's `rework.maxLoops` budget — that budget expresses the flow author's tolerance for _automated_ rework loops, and charging human intervention to it would let a reviewer exhaust a flow's allowance by helping it — so the bound is not removed, only moved here. Reaching the cap disables `restart_node` / `restart_from` in the server-owned option matrix and refuses a submitted restart with `CONFLICT`; `resume` and `stop` are never capped. Host env only (compose containerizes Postgres alone).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| `MAISTER_MAX_OUTPUT_REPAIR_TURNS`              | no                                                                   | `5`                                                               | **(ADR-252 — Implemented.)** Web tier (`web/lib/instance-config.ts`). Instance-wide ceiling (`0..5`, default `5`) on bounded same-attempt AI output repair turns (`output.repair.max_turns` is clamped to `min(declared, ceiling)`). Setting `0` acts as an instance-wide kill switch that disables automatic repair while preserving validation failures. Invalid or out-of-range values fail closed with `CONFIG`. See [AI output repair](system-analytics/ai-output-repair.md). |
| `MAISTER_PERMISSION_MAX_HOURS`                 | no                                                                   | `24`                                                              | **(Implemented — ADR-180.)** Supervisor-only. Absolute cap on ONE pending ACP permission; on expiry the host runs the graceful checkpoint teardown (cancel the deferreds, SIGTERM, wait the kill grace), never a reject and never a SIGKILL. Parsed as a positive **float**, so FRACTIONAL values are accepted — the integration lane drives sub-second caps (`0.0005` ≈ 1.8 s); an unparseable or non-positive value falls back to `24` with one WARN. This is NOT the keep-alive window: the web owns that. |

> **ADR-160 (Review rework claim) adds NO environment variable — deliberately.**
> The claim is bounded by the EXISTING `MAISTER_MAX_CONCURRENT_RUNS` cap (a
> claim moves a run from slot-free `Review` into slot-holding `HumanWorking`,
> so it is admitted or refused by the same global budget as any other live
> run), and it is human-paced rather than lease-timed — `MAISTER_KEEPALIVE_*`
> and `MAISTER_PROMOTION_CLAIM_TIMEOUT_SECONDS` do not apply to it. No compose
> file, Dockerfile, or deploy overlay changes for Feature A. The absence is a
> decision, not an omission. ADR-161's operator restarts DO add one —
> `MAISTER_MAX_OPERATOR_RESTARTS`, below.
> | `MAISTER_LOCAL_PACKAGE_LOCK_MINUTES` | no | `30` | **(ADR-096 — Implemented.)** Session-scoped working-dir edit-lock TTL (minutes) for `/studio/edit`. Acquired on editor open, refreshed by `POST /api/studio/local-packages/:id/lock-refresh` (mirrors the run keep-alive), lazy stale-takeover, no sweeper. Host/service-env only ([ADR-023](decisions.md#adr-023-run-web--supervisor-on-the-host-containerize-only-postgres)) — never a compose var. **(ADR-149 — Implemented.)** The SAME knob is the TTL for the authored-capability editor lock at `/flows/{projectSlug}/{capId}` (`POST /api/projects/{slug}/catalog/caps/{capId}/lock-refresh`): one "editor lock TTL" concept, deliberately no second variable and no new deployment wiring. |
> | `MAISTER_KEEPALIVE_SWEEP_INTERVAL_SECONDS` | retired | ignored | **Retired P0-6.** Presence logs one boot WARN and never refuses boot. Keepalive passes run inside `system_sweep.default` on the unified scheduler clock every 60 seconds. |
> | `MAISTER_ASSISTANT_ACTIVITY_WAITING_TOOL_AFTER_SECONDS` | no | `90` | Assistant-activity liveness threshold (seconds). Once the latest semantic action is still pending/in-progress for at least this age, `/api/v1/ext/activity` and `/api/v1/ext/runs/{runId}/activity` synthesize `waiting_on_tool` instead of `working`. Read by the web tier at request time (`web/lib/instance-config.ts` → `web/lib/ext-activity/liveness.ts`). Host/service-env only ([ADR-023](decisions.md#adr-023-run-web--supervisor-on-the-host-containerize-only-postgres)); never a compose var. |
> | `MAISTER_ASSISTANT_ACTIVITY_SILENT_AFTER_SECONDS` | no | `180` | Assistant-activity liveness threshold (seconds). If no later meaningful action arrives and no human/tool wait outranks it, the assistant activity surface reports `silent` after this age. Read by the web tier at request time; invalid/non-positive values fall back to the default with a one-time WARN. |
> | `MAISTER_AGENT_MEMORY_MAX_CHARS` | no | `32768` | (ADR-152) Cap, in **characters**, on one agent's memory file (`.maister/<project-slug>/agents/<enc(packageName)>/<enc(stem)>/memory.md`). Read by the web tier through `agentMemoryMaxChars()` (`web/lib/instance-config.ts`, `positiveIntFromEnv`); invalid or non-positive values fall back to the default with a one-time WARN. Enforced at both ends: an over-cap **write** refuses `MaisterError("CONFIG")` → 422, while an over-cap **read** degrades (no MEMORY section, `log.warn`, launch proceeds). Host/service-env only ([ADR-023](decisions.md#adr-023-run-web--supervisor-on-the-host-containerize-only-postgres)); never a compose var. |
> | `MAISTER_AMBIENT_MEMORY_MAX_CHARS` | no | `6000` | **(Implemented, [ADR-234](decisions.md#adr-234-invisible-by-default-ambient-memory-injection-adr-213-relevance-guard-and-live-rbac-inline-disclosure).)** Hard character ceiling for the bounded untrusted ambient memory context plane assembled by `web/lib/brain/ambient-context.ts` (at most 8 facts, 600 chars/excerpt). Wired in `.env.example`, `compose.yml`, and `compose.production.yml`. |
> | `MAISTER_AMBIENT_MEMORY_TIMEOUT_MS` | no | `1500` | **(Implemented, [ADR-234](decisions.md#adr-234-invisible-by-default-ambient-memory-injection-adr-213-relevance-guard-and-live-rbac-inline-disclosure).)** Retrieval deadline (ms) for ambient memory assembly before failing open (with a 60s negative provider cache) so run/turn dispatch is never blocked. Wired in `.env.example`, `compose.yml`, and `compose.production.yml`. |
> | `MAISTER_ASSISTANT_ACTIVITY_STALLED_AFTER_SECONDS` | no | `900` | Assistant-activity liveness threshold (seconds). Active `Running` work that stays quiet past this age is escalated from `silent` to `stalled`; non-active runs instead return `liveness.state = inactive` with a status-specific summary. Host/service-env only; never a compose var. |
> | `MAISTER_NEEDSINPUTIDLE_TTL_HOURS` | no | `24` | NeedsInputIdle abandonment TTL (hours). Sweeper pass 2 flips `NeedsInputIdle` rows whose `checkpoint_at + ttl < now()` to `Abandoned` and closes any open `hitl_requests.respondedAt`. |
> | `MAISTER_RESUME_PROMPT_TIMEOUT_SECONDS` | no | `60` | Resume-prompt watchdog (seconds). After a `NeedsInputIdle` row is resumed (ACP `session/resume`), the runner-agent must receive `session.permission_request` within this window or `crashResumedRun` transitions the run to `Crashed`. (Helper exists; runner-agent enforcement is a follow-up patch.) |
> | `MAISTER_WORKBENCH_MAX_FILE_BYTES` | no | `524288` (512 KiB) | **(Implemented, ADR-053.)** Max size of a single git-tracked blob the workbench file viewer serves. A larger file renders the `file-too-large` page state on the `?file=` RSC path (ADR-066; not an HTTP `413`); bytes are never sent. Read by `web/lib/instance-config.ts:workbenchMaxFileBytes()`. Host/service-env only — `web` runs on the host ([ADR-023](decisions.md#adr-023-run-web--supervisor-on-the-host-containerize-only-postgres)), so this is never a container/compose var. |
> | `MAISTER_NODE_OUTPUT_MAX_BYTES` | no | `262144` (256 KiB) | **(Implemented, [ADR-063](decisions.md#adr-063-structured-node-output-channel-p1--run-context-file-p7).)** Caps a graph node's structured-output payload before parse/validate at the post-action seam — the agent ` ```json maister:output ` block (`ai_coding`/`judge`/`orchestrator`), the cli `MAISTER_OUTPUT_FILE` contents (`cli`/`check`), or the serialized engine vars (`consensus`, [ADR-162](decisions.md#adr-162-universal-structured-node-result--transport-matrix-open-json-grammar-schema-identity)); exceeding it fails the attempt with `MaisterError({ code: "CONFIG" })`. Read by `web/lib/instance-config.ts:nodeOutputMaxBytes()`. Host/service-env only — `web` runs on the host ([ADR-023](decisions.md#adr-023-run-web--supervisor-on-the-host-containerize-only-postgres)), so this is wired into `.env.example` + this doc **only**, never `compose.yml` (mirrors the `MAISTER_WORKBENCH_MAX_FILE_BYTES` precedent). See [`system-analytics/flow-graph.md`](system-analytics/flow-graph.md) §"Structured output validate seam" and [`flow-dsl.md`](flow-dsl.md) §"Structured node output channel". |
> | `MAISTER_ARTIFACT_INLINE_MAX_BYTES` | no | `262144` (256 KiB) | **(P2 — Implemented, [ADR-120](decisions.md#adr-120-artifact-body-injection-into-prompts).)** Per-injection cap for an artifact **body** injected into a graph node's prompt (via `{{ artifacts.<id>.content }}` or `input.requires[].inline: true`). Applied ONLY at the injection seam (`capForInline`, UTF-8-boundary-safe truncate + in-band marker, `{ truncated: true }`) — never inside `resolveArtifactContent` and never on the artifact payload API route, which returns the full untruncated body. For a `file` or `git-log` locator the injection path also bounds the **read** to this cap (reads at most `cap + 1` bytes; the log truncates instead of throwing) so a huge artifact never loads its full payload into the web process. Never fails the run on a large body (truncates). Read by `web/lib/instance-config.ts`; host/service-env only ([ADR-023](decisions.md#adr-023-run-web--supervisor-on-the-host-containerize-only-postgres)) — wired into `.env.example` + this doc **only**, never `compose.yml` (mirrors the `MAISTER_NODE_OUTPUT_MAX_BYTES` precedent). See [`system-analytics/artifacts.md`](system-analytics/artifacts.md) and [`flow-dsl.md`](flow-dsl.md). |
> | `MAISTER_HARNESS_NEVER_FIRED_MIN` | no | `10` | **(Implemented, [ADR-073](decisions.md#adr-073-harness-adequacy--coherence-metrics-read-only-observatory-extension).)** Minimum terminal gate executions in the observatory lookback window before the never-fired heuristic may flag a declared gate ("never fired — verify gate quality or a blind spot"). Read by `web/lib/instance-config.ts:harnessNeverFiredMin()` at the query layer and passed into the pure rollup as a parameter; invalid/non-positive values fall back to the default with a one-time WARN. Host/service-env only ([ADR-023](decisions.md#adr-023-run-web--supervisor-on-the-host-containerize-only-postgres)) — never a compose var. See [`system-analytics/observatory.md`](system-analytics/observatory.md). |
> | `MAISTER_PROJECTS_DIR` | no | unset | Auto-discovery root; every `maister.yaml` under this dir is registered on startup |
> | `MAISTER_REPOS_ROOT` | no | `~/.maister/repos` | Root that `POST /api/projects` clones a `repoUrl` into (ADR-025). Resolved by `web/lib/instance-config.ts:reposRoot()`; surfaced read-only on `/settings`. |
> | `MAISTER_MCP_FACADE_COMMAND` | no | Node with the built MCP entry point, or `tsx` in development when available | **(Implemented, ADR-089 D9.)** Web-side command override for the built-in MAIster MCP on local assignments. A remote supervisor launches its bundled facade. |
> | `MAISTER_MCP_FACADE_ARGS` | no | `--stdio` for the command override | **(Implemented, ADR-089 D9.)** Space-separated arguments used with `MAISTER_MCP_FACADE_COMMAND`. |
> | `MAISTER_MCP_PROBE_TIMEOUT_MS` | no | `8000` | **(Implemented, ADR-129.)** Supervisor. Bounds the MCP `initialize` handshake in `POST /mcp-probe`. On timeout the probe closes the transport, which releases the spawned child. |
> | `MAISTER_WORKTREES_ROOT` | no | `~/.maister/worktrees` | Root for run worktrees (ADR-025). Resolved by `worktreesRoot()`. The deprecated `MAISTER_WORKTREE_ROOT` is accepted as a fallback. Surfaced read-only on `/settings`. |
> | `MAISTER_LOCAL_PACKAGES_ROOT` | no | `~/.maister/local` | **(ADR-096 — Designed, Flow Studio Phase C.)** Root for editable local-package working directories (one git-backed dir per `local_packages` row). Resolved by `web/lib/instance-config.ts:localPackagesRoot()`. Host-only — like the flows/worktrees roots, `.maister` is NOT container-mounted ([ADR-023](decisions.md#adr-023-run-web--supervisor-on-the-host-containerize-only-postgres)); host/service-env only. |
> | `MAISTER_EVALUATION_EVIDENCE_ROOT` | no | `~/.maister/evaluations` | **(ADR-144 — Implemented.)** Root for the content-addressed immutable Evaluation Lab evidence store. Blobs are written tmp+fsync+rename BEFORE the DB seal, so a crash leaves an orphan blob (GC-eligible) but the DB never points at an absent blob. Resolved by `web/lib/instance-config.ts:evaluationEvidenceRoot()`. Host-only — `.maister` is NOT container-mounted ([ADR-023](decisions.md#adr-023-run-web--supervisor-on-the-host-containerize-only-postgres)); host/service-env only. |
> | `MAISTER_CONTROLLED_RECIPES_ENABLED` | no | enabled (any value but `false`) | **(ADR-146 — Implemented.)** Platform-wide rollout kill switch for controlled (launched) Evaluation Recipes, independent of observed Studies. Read by `web/lib/evaluations/launch-batch.ts:controlledRecipesEnabled()`; set to the literal `false` to freeze NEW controlled evaluation launches — batch-intent creation and queued-batch drains alike — with a typed `CONFIG` refusal. Observed participants, existing launched runs, and in-flight executions are unaffected. Host/service-env only. |
> | `MAISTER_IMPORT_MAX_BYTES` | no | `52428800` (50 MiB) | **(ADR-096.)** Total-size cap for a `/studio/local-packages/:id/import` batch (folder or zip/tar.gz); the archive blob is also checked against this BEFORE parsing (zip-bomb defense). Over → `PRECONDITION`, nothing persisted. `web/lib/instance-config.ts:importMaxBytes()`. Host/service-env only ([ADR-023](decisions.md#adr-023-run-web--supervisor-on-the-host-containerize-only-postgres)) — never a compose var. |
> | `MAISTER_IMPORT_MAX_ENTRIES` | no | `2000` | **(ADR-096.)** Max file count per import batch; over → `PRECONDITION` pre-write. `importMaxEntries()`. Host/service-env only. |
> | `MAISTER_IMPORT_MAX_FILE_BYTES` | no | `10485760` (10 MiB) | **(ADR-096.)** Per-file size cap within an import batch; over → `PRECONDITION` pre-write. `importMaxFileBytes()`. Host/service-env only. |
> | `MAISTER_SUPERVISOR_URL` | no | `http://localhost:7777` | Web → supervisor HTTP+SSE base URL — see [Supervisor](supervisor.md) |
> | `MAISTER_SELECTED_EXECUTION_HOST_KEY` | no | — | Web pins the configured supervisor by the stable key reported in health. Set `MAISTER_SUPERVISOR_URL` to its trusted HTTP(S) origin. |
> | `MAISTER_SELECTED_EXECUTION_HOST_PROJECT_IDS` | no | — | JSON array of project IDs eligible to set the addressed supervisor as their saved default and to use it on direct project Flow launches. When omitted, the configured supervisor is eligible instance-wide. |
> | `MAISTER_ADDITIONAL_EXECUTION_HOSTS` | no | — | Optional JSON array with one trusted descriptor containing a distinct HTTP(S) origin `url`, stable `hostKey`, `displayName` and optional `projectIds`. A pinned default supervisor and the peer-registry migration are required. The peer may set `maxConcurrentRuns` (integer from 1 to 1,000) and `draining` (boolean). A peer's project list further restricts the instance list. |
> | `MAISTER_SELECTED_EXECUTION_HOST_MAX_CONCURRENT_RUNS` | no | — | Optional limit for new addressed admissions to the configured default supervisor, from 1 to 1,000. Global limits still apply independently. |
> | `MAISTER_SELECTED_EXECUTION_HOST_DRAIN` | no | `0` | `1` prevents new addressed reservations on the default supervisor and lets its current owners finish or reconcile. |
> | `MAISTER_WORKSPACE_REPOSITORIES` | no | — | Supervisor-only JSON map from approved repository IDs to credential-free HTTPS/SSH URLs or trusted absolute paths. The default ID for a project checkout is the Web project ID. The supervisor uses its own Git credentials and private Git cache. |
> | `MAISTER_API_BASE_URL` | for addressed MAIster MCP | — | Set the same Web origin on Web and its supervisor. The supervisor checks the configured origin before starting the facade and chooses its local executable. Use `MAISTER_MCP_FACADE_COMMAND` on the supervisor to override the executable. |
> | `MAISTER_WORKSPACE_DIRECTORIES` | no | — | Supervisor-only JSON map from directory profile IDs to absolute directories inside its approved workspace roots. |
> | `MAISTER_MCP_ALLOWED_DIGESTS` | for reviewed npm/stdio servers | empty | Supervisor. Comma-separated SHA-256 descriptor digests approved on this host. An empty list admits no reviewed npm distribution. |
> | `MAISTER_MCP_CACHE_DIR` | no | `<MAISTER_RUNTIME_ROOT>/mcp-cache` | Supervisor. Writable host-owned directory for verified npm distributions. The production Compose profile sets `/app/.maister/mcp-cache`. |
> | `MAISTER_MCP_SECRET_<NAME>` | when referenced by a server | unset | Supervisor. Per-server credential referenced as `env:MAISTER_MCP_SECRET_<NAME>`. The prefix is filtered from inherited ACP child environments. |
> | `MAISTER_STUDIO_CATALOG_REPOS` | no | Anthropic skills and Vercel agent skills | Web. JSON array of approved public GitHub repository entries containing `id`, `repo` and `kind`. A configured array replaces the built-in repository list. See [Studio catalog sources](#studio-catalog-sources). |
> | `MAISTER_SUPERVISOR_PORT` | no | `7777` | Supervisor bind port (read by `supervisor/src/main.ts`) |
> | `MAISTER_SUPERVISOR_BIND_ADDRESS` | no | `0.0.0.0` | IP address for the direct TCP listener. Use `127.0.0.1` for Web running on the same machine. |
> | `MAISTER_RUNTIME_ROOT` | no | supervisor `cwd` | Root under which `.maister/<slug>/runs/...` is written |
> | `MAISTER_HEARTBEAT_INTERVAL_MS` | no | `5000` | Supervisor orphan-child detection |
> | `MAISTER_KILL_GRACE_MS` | no | `5000` | SIGTERM → SIGKILL grace per session |
> | `MAISTER_SHUTDOWN_GRACE_MS` | no | `15000` | Total budget for graceful supervisor shutdown |
> | `LOG_LEVEL` | no | `debug` (dev) / `info` (prod) | pino level for both web and supervisor |
> | `ANTHROPIC_API_KEY` | no | — | Optional provider env inherited by spawned children if present; ACP tools are configured in their own CLIs by default. Also read by the model-discovery `provider_api` source for plain `anthropic` runner drafts (ADR-076). |
> | `ANTHROPIC_BASE_URL` | no | api.anthropic.com | Per-executor `env` overrides the global default |
> | `ANTHROPIC_AUTH_TOKEN` | no | uses tool/provider default | Optional explicit provider env when `ANTHROPIC_BASE_URL` points at a third-party (z.ai GLM, OpenRouter, …). Platform runners should prefer typed env refs only when overriding CLI-native config. |
> | `OPENAI_API_KEY` | no | — | Model discovery only (ADR-076): the supervisor's `provider_api` source lists models for plain `openai` codex runner drafts; unset → that source reports `skipped`. NOT used to run codex sessions. |
> | `MAISTER_ADAPTER_SMOKE_CACHE_PATH` | no | `<runtimeRoot>/adapter-smoke-cache.json` | Optional supervisor-side diagnostics cache written by `pnpm -C supervisor smoke:acp --cache <path> gemini opencode mimo agy`. Generic `smoke.status` is advisory for runner readiness (an explicit `"error"` marks the adapter unavailable, while `"pending"`/`"skipped"` does not block readiness), whereas `readOnlySession` (for read-only standalone runs) and `capabilityEnforcement` (for strict `tools`/`mcps` launches) require cached `"ok"`. Host/service-env only; never a compose var in the default Postgres-only topology. |
> | `MAISTER_ACP_HANDSHAKE_TIMEOUT_MS` | no | `30000` | Supervisor only. Positive integer ms (`<= 2147483647`) bounding ACP handshake RPCs (`initialize`, `newSession`, `resumeSession`, `setSessionConfigOption`) in live sessions, `acp_probe` model discovery, and `smoke:acp`. Invalid values fail fast with `PRECONDITION`. |
> | `MAISTER_DIAGNOSTIC_ENV_REFS` | no | unset | Optional comma-separated extra env-ref names exposed by supervisor `/diagnostics` as `{name,present}`. Values are never returned. Use for custom runner provider env refs beyond the built-in safe catalog. |
> | `MAISTER_WEBHOOK_DELIVERY_BATCH` | no | `20` | **(Implemented, ADR-077.)** Max deliveries (and outbox events) claimed per `webhook_delivery` scheduler drain tick. Bounds per-tick memory and HTTP concurrency. Web tier only — `web` runs on the host ([ADR-023](decisions.md#adr-023-run-web--supervisor-on-the-host-containerize-only-postgres)), so this is wired into `.env.example` + this doc **only**, never `compose.yml`. |
> | `MAISTER_WEBHOOK_TIMEOUT_MS` | no | `10000` | **(Implemented, ADR-077.)** Per-attempt HTTP timeout in milliseconds for outbound webhook delivery. Applies to both the drain path and the synchronous test-ping route. Web tier only — host/service-env, never a `compose.yml` var (see [ADR-023](decisions.md#adr-023-run-web--supervisor-on-the-host-containerize-only-postgres)). |
> | `MAISTER_WEBHOOK_MAX_ATTEMPTS` | no | `8` | **(Implemented, ADR-077.)** Terminal-dead threshold: a delivery whose `attempt_count` reaches this value is permanently set to `dead` status. The default covers the full retry curve (`1m, 5m, 15m, 1h, 4h, 12h, 24h` → initial + 7 retries = 8 total, ~41.5 h). Web tier only — host/service-env, never a `compose.yml` var (see [ADR-023](decisions.md#adr-023-run-web--supervisor-on-the-host-containerize-only-postgres)). |
> | `MAISTER_WEBHOOK_ALLOW_HOSTS` | no | unset | **(Implemented, ADR-077 revised.)** Comma-separated EXACT hosts (case-insensitive) exempt from the outbound-webhook destination egress policy, which blocks loopback / private / link-local (incl. `169.254.169.254` metadata) / multicast / unspecified destinations at write AND send time. Set e.g. `127.0.0.1` to deliver to a local consumer in dev/e2e. Web tier only — host/service-env, never a `compose.yml` var (see [ADR-023](decisions.md#adr-023-run-web--supervisor-on-the-host-containerize-only-postgres)). |
> | `MAISTER_VAPID_PUBLIC_KEY` | no | unset | **(Implemented, ADR-173.)** VAPID public key for web push. The browser needs it to call `pushManager.subscribe`, so it is the one piece of VAPID material that reaches the client. Web tier only — host/service-env, never a `compose.yml` var (see [ADR-023](decisions.md#adr-023-run-web--supervisor-on-the-host-containerize-only-postgres)). |
> | `MAISTER_VAPID_PRIVATE_KEY` | no | unset | **(Implemented, ADR-173.)** VAPID private key, read server-side by the push sender only. Never logged, never returned by any route. Web tier only — host/service-env, never a `compose.yml` var. |
> | `MAISTER_VAPID_SUBJECT` | no | unset | **(Implemented, ADR-173.)** A `mailto:` or `https:` contact the push service can reach about this deployment's deliveries. Web tier only — host/service-env, never a `compose.yml` var. |
> | | | | **All three are optional together (`NTF-10`).** With any of them unset the web tier boots, logs `push unavailable — unset: <names>`, and refuses `POST /api/push/subscribe` with `CONFIG`; nothing else degrades. Generate a pair with `npx web-push generate-vapid-keys`. |
> | `MAISTER_EXECUTION_HOST_STATE_DIR` | no | `<MAISTER_RUNTIME_ROOT>/.maister/execution-host/` | **(Implemented — [ADR-166](decisions.md#adr-166-local-execution-host-contract--durable-host-identity-epoch-fenced-assignments-command-ledger-opaque-adopted-workspaces).)** Supervisor only. Directory of the supervisor-private `node:sqlite` execution-host state store (`state.sqlite`: host identity, per-run epoch fences, adopted-workspace handles, command receipts). Runtime-root-relative by default so per-lane runtime roots never collide; inside the gitignored `.maister/`. Unwritable → fatal boot error `execution-host-state-unwritable`. The web tier never reads it. Host/service-env only ([ADR-023](decisions.md#adr-023-run-web--supervisor-on-the-host-containerize-only-postgres)). |
> | `MAISTER_EXECUTION_HOST_KEY` | no | unset | **(Implemented — ADR-166.)** Supervisor only. Optional execution-host identity pin (`^[A-Za-z0-9_-]{8,64}$`). Applied when no key is stored (first boot, restored state dir, migration to a new machine) or when it equals the stored key. A pin that CONFLICTS with the stored key **refuses boot** (fatal `execution-host-key-conflict`, exit 1 — unset the pin or deliberately wipe the state dir). The key is an identity, not a secret: it is logged in full at boot (`execution-host-identity`) and at registration (`execution-host-registered`) and returned by `GET /health`; only the `execution-host-key-conflict` error prints prefixes. Host/service-env only. |
> | `MAISTER_WORKSPACE_ROOTS` | no | `~/.maister/worktrees:~/.maister/local:<MAISTER_RUNTIME_ROOT>/.maister` | **(Implemented — ADR-166.)** Supervisor only. Colon-separated absolute directories (`~` expanded, realpath'd at boot, WARN on a missing root) that a `git_worktree` or `directory` workspace adoption (`POST /workspaces/adopt`) must resolve under; a `repo_checkout` adoption is exempt (arbitrary repo location, ADR-023). **A moved web `MAISTER_WORKTREES_ROOT` / `MAISTER_LOCAL_PACKAGES_ROOT` MUST be mirrored here** or every launch fails at adoption with `PRECONDITION {reason: workspace_rejected, rule: outside_roots}` (the rejection log names the remediation). Host/service-env only; never a compose var. |

**HITL-surface env-variable parity:** the HITL hybrid surface (ADR-054/055/057)
adds no new environment variable. The table above is identical to
`.env.example`; `compose*.yml`, bound ports, and the supervisor sidecar
configuration are unchanged by it.

**Project-onboarding + git-access env parity (Implemented, [ADR-093](decisions.md#adr-093-project-onboarding--optional-maisteryaml-host-ambient-git-auth-onboarding-modes-advisory-clone-reasons)):**
this work adds **no new host-read environment variable**, by design. Git auth is
**host-ambient** (Q2=A): the host's ssh-agent/keys, optionally the `gh` CLI, and
the existing git credential helper. The one-off HTTPS clone token is **not** read
from host config — `MAISTER_GIT_TOKEN` is set **transiently in the git
child-process env** (via a `0700` `GIT_ASKPASS` script removed in `finally`) and
read by nothing at startup, so it has **no** `.env.example` or `compose*.yml`
entry. The absence is intentional, not an oversight. The persist push and remote
push/fetch reuse the same host-ambient auth — no managed credential store.

Secrets MUST live in `.env` server-side. Never logged, never streamed via
SSE, never embedded in `session/update` payloads visible to the browser.

`.env.example` in the repo root documents the full set with safe placeholder
values.

### Addressed read-only checkouts

Addressed ACP sessions with a read-only primary or sibling checkout require the
supervisor's native write guard. Darwin uses `/usr/bin/sandbox-exec`. On Linux,
install `/usr/bin/bwrap` in the supervisor's environment and enable its
unprivileged user and mount namespace prerequisites. The image includes
Bubblewrap. Container policy must permit namespaced mounts and Bubblewrap's
write to the user namespace limit under `/proc/sys/user/`. The supervisor
applies the write restriction before the adapter runs. A missing driver
refuses session creation with `read_only_process_unavailable`. The Linux
integration fixture uses `MAISTER_TEST_ADDRESSED_READ_ONLY=1` on a configured
environment to exercise the native wrapper.

For a project managed by an addressed supervisor, executable trust allows
the supervisor to run the pinned Flow's `setup.sh` on first use. Web can
show the central installation's setup as pending while the host holds a
verified setup receipt. Install the package runtime prerequisites under
the supervisor's account. If a setup stops before a successful receipt,
inspect the owning host and any effects before retrying the revision.

## Authentication & RBAC

MAIster uses **Auth.js v5** (formerly NextAuth.js) in **pure JWT mode**
(without `DrizzleAdapter`, [ADR-231](decisions/adr-231.md)). By default — when
no external identity provider env vars are set — MAIster runs with local
PostgreSQL credentials (`users` + bcrypt) and public pending-approval
registration. Teams can optionally configure `1..N` OIDC (`kind: "oidc"`) or
GitHub OAuth 2.0 (`kind: "github"`) providers via `MAISTER_AUTH_PROVIDERS` (JSON
array) or single-provider `MAISTER_OIDC_*` shorthand, running in **hybrid**
mode (`MAISTER_AUTH_LOCAL_ENABLED=true`) or **SSO-only** mode
(`MAISTER_AUTH_LOCAL_ENABLED=false`). Full lifecycle details live in
[OIDC & OAuth2 federation](system-analytics/oidc-federation.md).

### `MAISTER_AUTH_PROVIDERS` JSON schema

Each element in the JSON array accepts:

| Field | Type | Default | Description |
| --- | --- | --- | --- |
| `id` | `string` (`^[a-z0-9][a-z0-9_-]{0,31}$`, not `"credentials"`) | required | Unique provider slug used in `/api/auth/callback/{id}` and Back-Channel Logout URLs. |
| `kind` | `"oidc" \| "github"` | required | Provider protocol factory. |
| `name` | `string` | required | Display label shown on `/login`, `/account`, and admin surfaces. |
| `issuer` | `string` (URL) | required for `oidc` | Exact OIDC issuer identifier (trailing slash preserved for RFC 8414 equality). |
| `clientId` / `clientSecret` | `string` | required | OAuth2/OIDC client credentials (never serialized to public config or logs). |
| `scopes` | `string` | `"openid email profile"` (`oidc`) / `"read:user user:email"` (`github`) | Space-delimited scopes. |
| `provisioningMode` | `"auto_active" \| "pending_approval" \| "existing_only"` | `"auto_active"` (`oidc`) / `"pending_approval"` (`github`) | First-login user creation policy. |
| `linkByEmail` | `"verified_only" \| "never"` | `"verified_only"` | Email linking policy when `(provider, sub)` is unseen. |
| `allowedDomains` | `string[]` | `[]` | Restrict login to verified email domains (requires `email_verified=true`). |
| `requiredGroups` / `groupClaims` | `string[]` | `[]` / `["groups"]` | Require at least one matching group claim. |
| `roleSyncMode` | `"sync_on_login" \| "initial_only" \| "manual"` | `"sync_on_login"` if any role/project mapping is set, else `"manual"` | Controls global and project role reconciliation. |
| `roleClaims` / `roleMap` / `defaultRole` / `requireMappedRole` | `string[]` / `Record<GlobalRole, string[]>` / `GlobalRole` / `boolean` | `["roles","groups","realm_access.roles"]` / `{}` / `"member"` / `false` | Global role extraction (highest privilege wins: `admin > member > viewer`). |
| `projectRoleClaims` / `projectRolePattern` / `projectRoleMap` | `string[]` / regex string / `Record<string, Record<string, ProjectRole>>` | `["groups","roles","realm_access.roles"]` / unset / `{}` | Optional project membership sync (`managed_by_provider = provider.id`). |
| `syncProfileOnLogin` | `boolean` | `true` | Sync `name` and `image` from provider claims on repeat sign-in. |
| `authorizationUrl` / `tokenUrl` / `userinfoUrl` / `jwksUri` / `endSessionUrl` | `string` (URL) | discovered | Explicit OIDC endpoint overrides (`oidc` only). `userinfoUrl` enables subject-checked UserInfo retrieval after ID-token validation. |
| `federatedLogout` / `backchannelLogout` | `boolean` | `true` (`oidc`), `false` (`github`) | Enable RP-Initiated Logout and OIDC Back-Channel Logout 1.0 (`github` refuses `true`). |
| `allowInsecureHttp` | `boolean` | `false` | Permit `http://` issuer and endpoint URLs for trusted private networks. An HTTPS issuer always requires HTTPS endpoints. |

Sign-in and logout use the same bounded OIDC discovery cache. Explicit
authorization and token URLs allow sign-in without fetching discovery.
With a discovered token URL, the discovery document must also supply a
UserInfo URL unless `userinfoUrl` is configured explicitly. Authorization
URLs navigate the browser. Server-side discovery, token, and UserInfo
requests reject HTTP redirects.

The implementation is split into two files to satisfy Auth.js's edge/node
boundary requirements:

- `web/auth.config.ts` — edge-safe: `jwt` / `session` / `redirect` callbacks
  (no DB). `web/proxy.ts` builds `NextAuth(authConfig)` to protect all `(app)`
  routes (redirect to `/login` when unauthenticated, while passing
  `/login?error=...` through without a bounce loop).
- `web/auth.ts` — Node.js runtime only (pure JWT mode, no `DrizzleAdapter`):
  registers env-configured OIDC/GitHub providers + credentials `authorize`,
  routes external sign-ins through transactional `reconcileOidcSignIn`, and runs
  a DB-backed `jwt` callback that re-reads `users.role` / `users.mustChangePassword`
  on every refresh and **invalidates the session (returns `null`) if the user no
  longer exists or was revoked by OIDC Back-Channel Logout**. Non-active
  accounts (`disabled` / `pending`) stay inspectable so `requireActiveSession()`
  returns `403 ACCOUNT_INACTIVE` and layouts route cleanly through
  `/api/auth/session-invalidated?reason=disabled|pending`.

**Admin bootstrap (seeded, not first-user).** A single default admin is created
by **migration `0005`** (`admin@maister.local` / `maister-admin`, bcrypt) so
every deployment has exactly one bootstrap admin after `pnpm db:migrate`. The
row carries `must_change_password = true`, so when local login is enabled the
well-known default password **must be changed on first login** before any app
access (in SSO-only mode, `MAISTER_AUTH_LOCAL_ENABLED=false`, verified OIDC
sign-in clears `must_change_password` and `authz.ts` does not block on it).
`pnpm db:seed` is idempotent with this (it reuses the existing admin by email).
**Public registration never grants admin** — registration creates `member` with
`account_status = pending`; this closes the concurrent-first-user admin-minting
race and requires an existing admin to activate the account.

**Admin user management.** Global admins use `/admin/users` and the
`/api/admin/users` REST routes to activate pending registrations, disable or
re-enable accounts, change global roles (unless managed by an active
`sync_on_login` IdP), and reset local passwords (for accounts with
`password_hash IS NOT NULL` when local login is enabled). Password reset can
set `must_change_password = true`, forcing the user through `/change-password`
on next sign-in.

**DB-authoritative authorization.** `lib/authz.ts` re-reads the live `users.role`
and `users.account_status` from the database on every request (`getSessionUser` →
`requireGlobalRole` / `requireProjectRole`; the row and OIDC revocation check
are memoized once per server render and re-read on every call outside one — see
[per-render memoization](system-analytics/identity-access.md#per-render-memoization-implemented));
the cached JWT role is **never**
trusted for an authorization decision. A demoted, disabled, deleted, or
back-channel-revoked user loses authority on their next request, not at JWT
expiry.

**Forced password change fails closed on APIs too.** When local login is enabled
and the account has a local password, the `(app)` layout and
`GET /api/auth/post-login` redirect `must_change_password` users to
`/change-password`, AND every role-gated API funnels through
`requireActiveSession()` (inside `requireGlobalRole` / `requireProjectRole`),
which rejects a forced-change account with `PASSWORD_CHANGE_REQUIRED` (403). So
the seeded admin cannot call `POST /api/projects`, `POST /api/runs`, task
creation, or HITL response with the default password — the page redirect is not
the only gate. `requireSession` / `getSessionUser` stay permissive so the
change-password flow itself can run.

**Global roles** (`users.role`): `admin | member | viewer`. Enforced by
`lib/authz.ts:requireGlobalRole()`.

| Role     | Capabilities                                                                                                               |
| -------- | -------------------------------------------------------------------------------------------------------------------------- |
| `admin`  | Register projects, approve/disable users, change global roles, reset user passwords, is implicit `owner` of every project. |
| `member` | Default. Can be added to projects; cannot register new projects.                                                           |
| `viewer` | Read-only access to projects they are explicitly added to.                                                                 |

**Project roles** (`project_members.role`): `owner | admin | member | viewer`.
Enforced by `lib/authz.ts:requireProjectRole()` / `requireProjectAction()`.

| Role     | Min action                                                                 | Capabilities                                                                                            |
| -------- | -------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------- |
| `owner`  | —                                                                          | All actions including project archival.                                                                 |
| `admin`  | `editSettings`                                                             | Edit project settings.                                                                                  |
| `member` | `launchRun`, `operateScratchRun`, `promoteRun`, `createTask`, `answerHitl` | Launch Flow/scratch runs, operate scratch dialogs, promote run branches, create tasks, respond to HITL. |
| `viewer` | `readBoard`, `readScratchRun`                                              | Read the board, active workspace metadata, scratch dialogs, and stream run events.                      |

Global `admin` users bypass the `project_members` table and are treated
as `owner` on every project. Source: `web/lib/authz.ts`.

**Proxy protection.** `web/proxy.ts` (Next.js 16 Auth.js proxy) protects
all routes under `(app)/`. Unauthenticated requests are redirected to
`/login`. API routes additionally call `requireSession()` /
`requireProjectAction()` directly to enforce role checks and return
machine-readable `401 UNAUTHENTICATED` / `403 UNAUTHORIZED` JSON.

## Internationalization (EN/RU)

MAIster uses **next-intl** for bilingual EN/RU support.

- **Locale detection** (request.ts at `web/i18n/request.ts`): reads the
  `NEXT_LOCALE` cookie first; falls back to the `Accept-Language` request
  header; defaults to `en`.
- **Locale persistence**: the in-app language toggle calls the `setLocale`
  server action, which sets the `NEXT_LOCALE` cookie on the response.
  No URL-based locale prefix — locale is cookie-only.
- **Message catalogs**: `web/messages/en.json` and `web/messages/ru.json`.
  All user-visible strings must have entries in both files.
- **Server usage**: `import { getTranslations } from "next-intl/server"` in
  Server Components and Route Handlers.
- **Client usage**: `import { useTranslations } from "next-intl"` in Client
  Components.

There is no `NEXT_LOCALE` environment variable. The cookie name `NEXT_LOCALE`
is the next-intl default; ops documentation above records it for awareness.

## Public API

### `lib/config.ts`

| Export                                     | Signature                            | Throws on                                                                                                                                                        |
| ------------------------------------------ | ------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `loadProjectConfig(path)`                  | `(string) => Promise<MaisterYamlV2>` | Missing file, invalid YAML, schema error, cross-ref failure. All → `MaisterError({ code: "CONFIG" })`.                                                           |
| `loadFlowManifest(path)`                   | `(string) => Promise<FlowYamlV1>`    | Missing file, invalid YAML, legacy `steps[]`, schema error, duplicate node IDs, or dangling transition/rework targets. All → `MaisterError({ code: "CONFIG" })`. |
| `validateFormSchemaVersion(obj, expected)` | `(unknown, number) => void`          | Malformed form schema OR version mismatch. → `MaisterError({ code: "CONFIG" })` with both versions in the message.                                               |

### `lib/config.schema.ts`

Zod schemas + inferred types:

```ts
import {
  maisterYamlV2Schema,
  type MaisterYamlV2,
  flowYamlV1Schema,
  type FlowYamlV1,
  executorSchema,
  type ExecutorConfig,
  flowEntrySchema,
  type FlowEntry,
  stepSchema,
  type Step,
  formSchemaSchema,
  type FormSchema,
} from "@/lib/config.schema";
```

Import the inferred types in Route Handlers / components instead of
hand-rolling DTOs — the zod schema is the single source of truth.

## Anthropic-compatible provider routing

Configure the provider directly on the runner and keep the credential in the
supervisor environment:

```yaml
platform:
  default_runner: claude-glm
acp_runners:
  - id: claude-glm
    adapter: claude
    model: glm-5.1
    provider:
      kind: anthropic_compatible
      base_url: https://api.z.ai/api/anthropic
      auth_token: env:ZAI_API_KEY
    permission_policy: default
```

## Cost tracking on resume

The supervisor emits a canonical `usage.recorded` event for a resumed ACP
session. Postgres rollups retain the attribution; no cost JSONL file is read by
the control plane. Resume cost remains observability only and does not alter a
control-plane decision.

## Stage B execution-host data plane (partial implementation — ADR-167)

The original Stage B release introduced **no operator setting**. The Designed stabilization settings below supersede that restriction when their consuming increment is implemented. The fixed negotiated
limits (`1 MiB` event envelope, `500` replay batch, `25 MiB` runtime object)
are published by the supervisor's read-only `/capabilities` document and
validated by the web tier. The default one-host launch needs neither relay,
object store, host enrollment, nor a web runtime-data mount. Canonical mode is
mandatory for admission. `MAISTER_EXECUTION_HOST_STATE_DIR` remains
supervisor-private; it contains durable identity, fences, receipts, and the
host event outbox, never a web-readable data-plane API. Protocol limits are advertised by capabilities; operator resource limits are validated at boot.
Future remote-host settings are deferred rather than accepted-and-ignored.

## A/B stabilization resource budget (Implemented)

This table supersedes inconsistent budget descriptions for this work. Binary units are bytes; row and byte ceilings are both enforced. Retain the accepted Stage B 400/512 MiB and row policy rather than tuning production numbers to small tests. S0 freezes the arithmetic; S1 qualifies the physical footprint on the single-host target; any adjustment requires a stated measured resource reason and updates this one table and all consumers before implementation continues.

| Resource / setting | Normative default / rule | Rationale and enforcement |
| --- | --- | --- |
| ACP frame | 1 MiB **UTF-8**, including framing accounting | Existing intended limit, fixed from JS code-unit comparison. Streaming byte counter refuses before unbounded decode. |
| Canonical envelope / JSON | 1 MiB; depth 16; 256 keys/object; 1,024 array items; 64 KiB/string | Preserve negotiated contract; move required larger semantic bodies into host objects. |
| Producer buffering | ≤2 MiB raw pending bytes per producer, including partial frame and queued frame; ≤10 MiB whole-host output-buffer pool | One fair global permit allocator covers retained raw buffers, decoded strings, SDK handoff and publication queues; per-producer ceilings do not multiply the global pool. Charge actual buffer/string storage and bounded parser/object overhead, with heap-profile validation. Reserve before reading/decoding; at most one SDK frame queued per consumer. Spool incomplete frames under host quota or release/yield permits so partial frames cannot pin all capacity. This is an output-buffer budget, not a whole-process RSS claim. |
| Outbox resume low | 320 MiB / 64,000 regular rows | 80% of soft threshold gives hysteresis. UnACKed pressure clears only when BOTH unACKed lanes (plus reserved frames) are below low; a retained-pressure prune pass stops once retained rows are below low in both lanes (its target). (Implemented — ADR-183) |
| Outbox soft | 400 MiB / 80,000 regular rows | UnACKed rows (plus reserved frames) at soft = pressure (the manager is behind): refuse `new_work`/`producer` admissions and pause producer frames, admit `resolve` (`session.input`, `session.steer`) and `teardown`. Retained rows at soft trigger a prune of ACKed rows before their grace; retained rows never set pressure. (Implemented — ADR-183) |
| Outbox regular hard | 512 MiB / 100,000 regular rows | Retained capacity. 112 MiB / 20,000 rows between soft and hard is drain headroom, not an outage-duration promise. At hard every non-teardown admission and every frame reservation is refused. Reserve capacity before append/effect. |
| Control/terminal partition | Separate 16 MiB / 1,024 rows; each credited event ≤16 KiB | Byte and row caps agree. Large terminal result/error uses an immutable reference. No ordinary producer may consume unallocated reserve. |
| Emergency floor | 1 MiB / 64 control rows | Kept outside producer wallets for host storage/degraded/stop evidence. |
| Producer terminal wallet | `(18 + declared outputBindingCount)` rows ×16 KiB; existing output-binding maximum 32 | Base lifecycle/teardown/error/overflow references plus one availability per declared output. Up to 50 rows/800 KiB; 960 nonemergency rows support at least 19 worst-case simultaneous producers. Admission uses actual wallets, not the six-run cap. |
| ACK replay grace | 24 hours after confirmed ACK | The retention target: prune after ACK; the grace is cut short, oldest-first, while retained rows are at soft — never prune unACKed rows. An open prompt's span does not stop the prune (ADR-184, Implemented). ACKed retained rows still consume real storage. (Implemented — ADR-183) |
| Producer pause bound (code constant `PRODUCER_PAUSE_MAX_MS`) | 5 minutes | A producer whose frames stay paused this long because the outbox refuses them (unACKed pressure, or retained rows within one frame of hard) is checkpointed gracefully (ADR-180 teardown, `cause: outbox_pressure`) instead of freezing: ≥ 7× the row-lane and ≈ 2× the byte-lane drain at the measured manager throughput, equal to one stall window. Not an operator setting: only a test process (`NODE_ENV=test`) may shorten it through `MAISTER_TEST_PRODUCER_PAUSE_MAX_MS`, which production ignores. (Implemented — ADR-183) |
| Retained-prune trigger | = the soft row/byte budgets | No second number: retained rows at soft kick a `retained_pressure` prune pass after the committing ACK/append/receipt. (Implemented — ADR-183) |
| Durable receipt body | 2 MiB serialized JSON | Bound a single receipt mutation; larger semantic output uses an immutable reference. Oversized legacy receipts require bounded migration before pruning. |
| SQLite physical storage | 2 GiB host-state high-water; bounded WAL checkpoints at 64 MiB target, checked with SQLite page/WAL counters | Separate physical overhead from 528 MiB event payload quota; size includes receipts/indexes. Target checkpoint size is not a guaranteed hard limit while readers pin WAL. Refuse effects/pause before physical high-water; close bounded readers and checkpoint without deleting evidence. |
| Host runtime byte quota | 10 GiB hard / 8 GiB soft / 6 GiB resume-low; require ≥1 GiB filesystem free headroom | Separate host objects/raw spools from outbox. Finite host storage cannot promise unlimited output/outage retention; pressure pauses production or produces explicit incomplete-output terminal failure. Never GC required evidence for space. |
| Producer file reservation (Implemented S1.3) | 8 MiB plus 50 MiB per declared output binding | Before spawn reserve a 2-MiB frame spool, 2-MiB teardown log growth and two 2-MiB preservation objects. Each declared output reserves its 25-MiB pending file plus a 25-MiB immutable sealing copy. File capacity can limit concurrency before the event-wallet limit. |
| Ordinary manager uploads | 25 MiB/object, 100 MiB/command batch | Preserve normal upload contract. Historical import uses bounded chunks, not this whole-file cap. |
| Read response/range | One range, ≤8 MiB; ≤2 concurrent verification scans, 64 KiB streaming hash buffer each; response spool ≤16 MiB total | Bounded memory/disk; large logs remain accessible through successive ranges. No implicit full-response fallback. |
| Projection | 2 concurrent claims; 100 events/1 MiB/~1 s quantum; 5 s transaction; 30 s lease; ≤1 s idle wake | Fair work and lease arithmetic from the [projection worker contract](system-analytics/execution-event-plane.md#durable-bounded-projection-and-reconciliation-workers). |
| Event ingest (manager, Implemented 2026-09-26) | Batch of `N` rows (`MAISTER_EVENT_INGEST_BATCH_ROWS`, default 200) or 4 MiB payload or 100 ms after its first row; reader buffer `4 × N` rows / 16 MiB; contiguity walk reads one 500-sequence window (≤ 500 rows) per read | One transaction and at most one ACK per batch; 100 ms (chosen by the R20 sweep) stays under half the 30 s claim lease, which each batch renews. A full buffer stops reading the socket so the host pauses the subscriber instead of the manager growing memory. See [batched ingest](system-analytics/execution-event-plane.md#batched-ingest-and-a-pausing-subscriber). |
| Historical import | 100 inventory entries/page, 2 concurrent files, ≤8 MiB chunks, 100 MiB transferred per bounded invocation | Resumable large logs without holding entire history in RAM; persisted keyset/offset after verified chunks. |
| GC | 100 examined rows/quantum, due-keyset cursor advanced for every examined item; 30 s operation lease, 10 s renewal when needed | Protected first pages cannot starve later rows; remote deletes occur outside DB lock. |

**Physical-capacity qualification:** logical SQLite quotas are not exact on-disk caps. Measure max envelope/index/receipt footprint and WAL behavior at configured producer concurrency. Before promising a physical maximum, account for the worst already-admitted burst and filesystem free-space guard; refuse configurations whose hard limits plus reserved in-flight storage exceed the host budget. Disk-full/fdatasync failure can prevent any final record: mark host unavailable, stop affected producers, retain all existing bytes/receipts, fail readiness and require storage repair; do not claim durable terminal evidence was committed when it was not.

The file budget uses charged capacity (written bytes plus outstanding file and
producer reservations), independently of event ACKs. An ordinary upload reserves
both its declared object size and its temporary copy before content is accepted.
Normal raw-log growth reserves before each bounded write. Committed deletion,
confirmed truncation and sealed-object size reconciliation return capacity;
required evidence is never deleted to make space. Failed storage writes retain
conservative charges and unfinished files. A restart inventories existing
host-private files before admission; unknown or oversized retained files cannot
be treated as free space. New effects pause at soft pressure and resume below
low. The hard bound governs host-managed writes and declared output reservations;
agent-produced output must be validated before sealing and cannot be called
verified solely from its declaration. Pending agent outputs retain both halves of
the reservation until immutable sealing and writer retirement are qualified in S3.

The [SQLite storage guard](supervisor.md) uses the sizes of the database,
WAL and shared-memory files and available filesystem bytes. It can reuse a
recent measurement while healthy. SQLite page and free-page counts are
diagnostics. Bounded durable writes require 8 MiB of physical headroom.
Operations against already reserved temporary storage still respect the
unavailable latch. Fresh admission additionally keeps `2 × controlBytes + 64 KiB × controlRows + walletCount × (4 MiB + 64 KiB)`
for control pages/indexes and terminal receipts, where
`walletCount = floor((controlRows − 64) / 18)`. Outstanding frame reservations
add twice their reserved event bytes plus 16 KiB per row. Physical pressure
requires another 8 MiB before resuming. Configuration must fit the event
partitions plus this control/write headroom. These allowances are conservative
admission guards. An uncheckpointed WAL at the 64-MiB target also pauses fresh
admission while reserved terminal work remains writable; the read-side bounds (one response of at most 8 MiB, two concurrent verification
scans, a 16 MiB response spool) are fixed in code and logged at boot beside the
validated limits (`runtime-config-accepted.readBounds`), and every runtime-limit
key is mirrored on each operator env surface (`.env.example`,
`supervisor/.env.sample`, `deploy/maister.env.example`) by the supervisor unit
guard `runtime-limit-parity.test.ts` (S3.7); full deployment qualification
remains open until S5. A passive checkpoint attempts WAL truncation only
after all frames are checkpointed; a pinned reader cannot justify deleting
history. New receipt bodies are capped at 2 MiB, receipt pruning handles one
row per transaction, and event pruning handles at most 100 rows/1 MiB before
yielding. Native storage failures latch unavailable readiness and stop active
producers; repair and a successful restart are required before further writes.

**Producer protocol:** bounded byte framer → durable raw/semantic output sink → canonical summary/object registration → SQLite append → optional live hints/ACP delivery. Retain the currently blocked frame and pause upstream without assigning an event sequence until append commits. Respect backpressure from both log stream and ACP tap; wrap/replace the SDK stream adapter at the seam if its eager string/ReadableStream queue defeats the bound. An oversized frame is a typed producer protocol error with bounded preserved diagnostic bytes, never an uncaught process error.

ACP replies and notifications share stdout. `stdout.pause()` pauses both. Do not promise that terminal replies magically bypass a blocked pipe. Normal resume occurs after capacity frees below low; a credited checkpoint/delete can independently cancel deferreds and terminate the child, observe exit, and commit bounded terminal evidence. Turn-only cancellation remains pending while the pipe is blocked until adapter confirmation or an explicitly authorized checkpoint/delete; never silently escalate cancel into destructive teardown. Bulk deferred release uses a bounded summary, not unbounded per-permission reserve events.

Before terminal publication, a per-producer ordering barrier freezes normal appends, drains every already-captured frame into preserved bytes and wallet-funded references in order, or records exact incomplete-output evidence. Only then append prompt/session terminal; no later normal append from that incarnation is legal. The base wallet includes two pending-output/overflow references; if several frames were captured, seal them into one ordered segment with counts/offsets rather than emitting unbounded references. Test pressured stdout → checkpoint with a captured unsequenced frame and assert its representation precedes terminal. Wallet reservation, event spend and receipt transitions are transactional in SQLite. Return unused credits when producer completion is durable; actual committed reserve rows remain counted through ACK+grace. Ordinary control admissions use available regular capacity; while pressured admit `resolve` (input/steer, funded from the regular partition) and the serialized, credited teardown chain. Repeated command IDs replay rather than consume new credits. Exhausted credit refuses new effects; already promised wallets cannot be stolen by another producer. Preserve full semantic output in objects before success; object failure yields explicit required-output/evidence failure rather than an empty successful result.

Host limits are read once at supervisor boot from `supervisor/.env`; web projection limits are read at instrumentation/worker startup from the web service environment. All values below are positive safe integers. Removing an override restores the default on restart. Byte thresholds and row thresholds must each satisfy low < soft < hard. Control capacity must fund the emergency floor and producer wallets, and SQLite capacity must also fit its physical write headroom. Invalid configuration aborts boot. Accepted numeric limits and a host configuration digest are logged without raw environment values. The capability endpoint advertises fixed protocol maxima; local pressure thresholds are deployment policy.

| Setting | Process | Default | Meaning |
| --- | --- | --- | --- |
| `MAISTER_EVENT_OUTBOX_LOW_BYTES` | supervisor | `335544320` | UnACKed pressure clears below it; retained-prune target (320 MiB). |
| `MAISTER_EVENT_OUTBOX_SOFT_BYTES` | supervisor | `419430400` | UnACKed pressure enters at it; retained housekeeping trigger (400 MiB). |
| `MAISTER_EVENT_OUTBOX_HARD_BYTES` | supervisor | `536870912` | Retained regular event capacity (512 MiB). |
| `MAISTER_EVENT_OUTBOX_LOW_ROWS` | supervisor | `64000` | UnACKed pressure clears below it; retained-prune target (rows). |
| `MAISTER_EVENT_OUTBOX_SOFT_ROWS` | supervisor | `80000` | UnACKed pressure enters at it; retained housekeeping trigger (rows). |
| `MAISTER_EVENT_OUTBOX_HARD_ROWS` | supervisor | `100000` | Retained regular event row capacity. |
| `MAISTER_EVENT_OUTBOX_CONTROL_BYTES` | supervisor | `16777216` | Reserved terminal/control capacity (16 MiB). |
| `MAISTER_EVENT_OUTBOX_CONTROL_ROWS` | supervisor | `1024` | Reserved rows, including 64 emergency rows. |
| `MAISTER_EVENT_ACK_GRACE_MS` | supervisor | `86400000` | Retention target after ACK (24 hours); cut short while retained rows are at the soft budget (ADR-183). |
| `MAISTER_EXECUTION_HOST_STATE_MAX_BYTES` | supervisor | `2147483648` | SQLite DB/WAL/SHM capacity (2 GiB). |
| `MAISTER_RUNTIME_OBJECT_LOW_BYTES` | supervisor | `6442450944` | Resume threshold for charged files and promises (6 GiB). |
| `MAISTER_RUNTIME_OBJECT_SOFT_BYTES` | supervisor | `8589934592` | Pause threshold for charged files and promises (8 GiB). |
| `MAISTER_RUNTIME_OBJECT_MAX_BYTES` | supervisor | `10737418240` | Host-managed files and reserved capacity (10 GiB). |
| `MAISTER_RUNTIME_MIN_FREE_BYTES` | supervisor | `1073741824` | Free disk floor after outstanding promises (1 GiB). |
| `MAISTER_PROJECTION_CONCURRENCY` | web | `2` | Concurrent claim slots; range 1–2. |
| `MAISTER_PROJECTION_BATCH_ROWS` | web | `100` | Rows per quantum; range 1–100. |
| `MAISTER_PROJECTION_BATCH_BYTES` | web | `1048576` | Payload bytes per quantum; range 1–1048576, allowing one legal larger event. |
| `MAISTER_PROJECTION_LEASE_MS` | web | `30000` | Database-clock lease; range 30000–60000. |
| `MAISTER_EVENT_INGEST_BATCH_ROWS` | web | `200` | (Implemented — [ADR-167](decisions.md#adr-167-durable-execution-host-event-and-runtime-data-plane) amendment 2026-09-25; the default is the smallest `N` whose R20 lag stayed at or below `N`.) Runtime events committed per ingest transaction and acknowledged per ACK; range 1–1000, a canonical positive integer. An invalid or empty value refuses web boot with `CONFIG`. |

The production service and image execute `node --import tsx server.ts` from `web/` directly so SIGTERM reaches the application rather than a package-manager wrapper. The `start` script uses the same entrypoint, which owns HTTP and worker shutdown. SIGTERM/SIGINT stops admission and timers, aborts event streams and projection preparation, waits for fenced DB work, then closes PostgreSQL. HTTP streams receive up to 5 seconds; total process budget is 25 seconds. An unconfirmed drain exits nonzero. `next dev` is a development server and is not the production shutdown entrypoint. Supervisor stops HTTP admission, terminates children, awaits captured-output and terminal-persistence barriers, then closes SQLite; its total budget is shutdown grace + kill grace + 5 seconds. Service stop timeouts must exceed those budgets. Compose remains Postgres-only; `compose.override.yml` is intentionally absent.


## A/B runtime and deployment qualification

The binary transport uses the project's **pinned Undici 8.4.1** API with an explicit dispatcher, its matching Request/Response types and explicit abort/body cleanup. Request construction and fetch use this same package on the binary path. Binary transport qualification passes on Node 24.15.0 and 24.19.0 and the pinned production image. Boot guards enforce the range. The image also passes production HTTP/SIGTERM checks with real PostgreSQL; the complete S1 release gate remains tracked in the implementation plan. Do not patch installed dependency source, globally install a dispatcher, retry malformed local header construction as a remote uncertainty, or add a runtime-dependent fallback. Existing JSON/SSE paths must retain their timeout semantics; audit every shared adapter caller before changing types.

The enforced application runtime range is **Node >=24.15.0 <25** for this release. This consciously narrows the old unqualified Node 24 claim because earlier patch versions have not been qualified; it is not evidence that all older patches are broken. The fix must pass the diagnosed 24.15 runtime, not simply raise the floor to 24.19 to erase its failure. CI explicitly qualifies 24.15.0 and 24.19.0. Dockerfile pins `24.19.0-bookworm-slim` by image-index digest; application engines, boot preflight and operator instructions enforce the same floor. Node 26 in the planning shell is outside this acceptance matrix. Record runtime, `process.versions.undici`, installed dependency version and image digest in qualification evidence.

| Surface | Wiring obligation in S1/S3/S4 |
| --- | --- |
| Runtime config/validation | Shared documented values, strict integer/relationship validation; supervisor receives host/outbox/object/import bounds, web receives worker/transport bounds. Environment override round-trip set → removed/default → set is tested at boot. |
| `.env.example`, `supervisor/.env.sample`, `deploy/maister.env.example` | Add settings to the actual consuming process template, comments about ownership and safe defaults; no host-private paths sent to browser/manager APIs. |
| `deploy/maister-web.service`, `deploy/maister-supervisor.service` | Verify EnvironmentFile, shutdown budgets, Node resolution and disjoint host-state configuration. Update stale shared-runtime prose only within this boundary. |
| `Dockerfile` | Pin qualified Node tag/digest; copy all required workspace manifests/config needed by frozen install, propagate environment defaults or documented override contract and verify image health/binary upload. Do not claim the image is the default deployment topology. |
| `compose.yml`, `compose.production.yml` | Remain Postgres-only. Add explicit parity comments pointing to host-process env/config and stating no web/supervisor environment block exists. Validate rendered compose remains unchanged in service/port topology. Do not inject host variables into Postgres. |
| `compose.override.yml` | Absent, so no fabricated edits/service. State this intentional non-applicability in wiring acceptance. Dedicated test isolation config is test-only and named separately. |
| `.github/workflows/ci.yml` and package scripts/engines | Runtime matrix, discovery gate and mandatory scoped A/B real-integration qualification; avoid silently relying on the current label-gated web integration lane. |
| Docs | `docs/configuration.md` is canonical env table; `getting-started.md`, `deployment.md`, `supervisor.md` explain runtime minimum, storage pressure and guarded upgrade. No duplicated conflicting budget tables. |

## See Also

- [Supervisor](supervisor.md) — the ACP daemon that consumes normalized runner
  spawn intents and the supervisor-specific env vars listed above
- [Error Taxonomy](error-taxonomy.md) — `CONFIG` semantics; what the UI
  shows on each rejection
- [Database Schema](database-schema.md) — how `maister.yaml` registration binds
  projects and Flow attachments to platform runner ids
- [Architecture](../.ai-factory/ARCHITECTURE.md) — dependency rules
  enforced around `lib/config.ts`

## Explicit configuration persistence (Implemented — ADR-194)

The manifest locator is independent of export status. Runtime package/default
runner changes update DB configuration without modifying repository files.
A fresh status compares owned DB values to the configured branch's committed
manifest; cached portfolio status is explicitly last-observed/unverified.

| Ownership | Fields |
| --- | --- |
| Export from DB | project name, main_branch, branch_prefix, public_branch_template, default_runner, promotion.mode; attached packages id/source/version/path |
| Preserve source | promotion.remote, standalone flows/runner, capabilities, imports/trust, flow roles, comments and unrelated keys |
| DB/platform only | delivery/execution policy, queue, auto-promotion, sync defaults, Brain, membership/task metadata, runner definitions/readiness, secrets and capability overlays |

Default runner and promotion mode clear symmetrically when their DB value is
null. Export never reimports source or changes runtime pins. Absent-manifest
registration uses validated in-memory defaults and leaves the file absent until
explicit persistence; present-invalid source still refuses. Existing untracked
bootstrap files remain user-owned and must be reviewed/committed or moved by
the operator. Local Studio-cut deleted source paths refuse export instead of
being emitted as reproducible coordinates.

The [owning persistence contract](system-analytics/project-config-persistence.md)
defines complete preview, dedicated commit, staged/dirty protection, concurrency,
crash recovery and separate push. The supported deployment drains old web
writers before the new main migration/binary; mixed-version writes are unsupported.
No new env variable, binary, port, supervisor runtime mount or configuration
source is required. Private operation worktrees use the existing worktrees root
at `<MAISTER_WORKTREES_ROOT>/.config-persistence` (default
`~/.maister/worktrees/.config-persistence`) and are excluded from ordinary run GC.
Keep this host-owned directory on durable storage writable by the web service UID,
outside every registered project checkout. Its mode is 0700; review files are
0600 (0700 only when preserving the manifest executable mode). Restart recovery
uses the same root; moving or deleting it during an accepted operation requires
operator repair. Terminal cleanup removes only verified owned material and exposes
`retained` with an actionable reason when private content differs. The first commit uses private empty
scaffolding and normal commit amend/hooks, so bookworm's Git need not be upgraded.

## Operational agents

Agent definitions may declare `kind: operational` and `completion: { contract: operational_v1 }` under a package engine floor of 3.9.0. Kind does not enable automatic approval or replace workspace/mode. The frozen structured completion and resource rules are specified in [operational agents](system-analytics/operational-agents.md).

## Designed task qualification capability

The [qualification contract](system-analytics/task-qualification.md) adds the optional
agent frontmatter declaration `task_qualification: {contract: v1, role: intake | qualifier}`.
The qualifier role requires operational/session, `workspace: repo_read` and
`workspace_ref: task_target`; intake requires operational completion but does not
assess each captured task itself. This declares behavior, never permission or autoapproval.
Engine 3.10.0 is reserved for this capability; old 3.9.0 definitions retain frozen semantics.
Registry SET/CLEAR, package ingestion, Studio, attachment and launch agree on absence.
`task_target` resolves a server-owned bound task target/default to an immutable SHA;
without the capability an old literal Git ref keeps its prior interpretation.

Project config gains optional `project.task_qualification: legacy | required`.
The project stores a frozen creation baseline (legacy for pre-upgrade projects,
required for newly registered projects) and a nullable explicit override; effective
policy is override or baseline. Removing the YAML key clears only the override in
the same import/apply transaction. It never changes the creation baseline or waives
an existing task's required hold. UI/settings/export show the effective value and
its provenance. Required-policy activation is an explicit editSettings action;
upgraded intake/qualifier attachment enablement refuses an incompatible project
before scheduling. Unrelated core capabilities remain installable in legacy projects.

## Company specialist and stand configuration

Company bindings resolve installed, trusted package revisions without a repository. Engine 3.12.0 supports `execution: {workspace: none, completion: result}` for the native company coordinator Flow and `operational_evidence_v2` for the stand result. Review the allowed actions, runner, and exact human role mappings with the binding. The `assisted` execution preset allows tools in the reviewed scope and retains human Flow gates. Exact restart approval is enforced independently of the preset. See the [specialist runtime](system-analytics/specialist-runtime.md).

A stand target is managed through `/api/stands` with explicit incarnation, HTTPS/TLS identity, environment credential references, systemd manager/scope/user/unit, allowed actions, exact runbook revision and health probe. Read/propose grants are separate from review/confirmation and target mutation. Global administrators manage explicit company grants through `/api/company/grants`; this management authority does not implicitly disclose knowledge. Submitted source capture through `/api/knowledge/sources` records actual received bytes/version witness, not proof of assertion truth.

| Environment setting | Consuming service and value |
| --- | --- |
| `MAISTER_STAND_AUTHORITY_HOST`, `MAISTER_STAND_AUTHORITY_PORT` | Web's dedicated mTLS listener. Bind an explicit IP. The host example uses 7444. |
| `MAISTER_STAND_AUTHORITY_CA_FILE`, `MAISTER_STAND_AUTHORITY_CERT_FILE`, `MAISTER_STAND_AUTHORITY_KEY_FILE` | Web's helper-client CA and authority server certificate/key. |
| Target `helperCredentialEnv` | Name of the target-specific Web environment variable with its helper→Web token. |
| `MAISTER_STAND_TRANSPORT_TARGETS_FILE` | Supervisor-only mapping keyed by target incarnation. Each row pins the HTTPS origin, server name, certificate SHA-256, CA, platform client cert/key and platform→helper token file. |
| `MAISTER_STAND_TARGET_CONFIG_FILE` | Helper's exact target/component JSON. |
| `MAISTER_STAND_STATE_DIRECTORY`, `MAISTER_STAND_JOURNAL_PAGES` | Helper's private journal directory (0700) and SQLite page limit. Unit default is `/var/lib/maister-stand`; 65,536 × 4 KiB gives 256 MiB. |
| `MAISTER_STAND_HOST`, `MAISTER_STAND_PORT` | Helper's HTTPS listener. Defaults to `127.0.0.1:7443`. Use a dedicated reachable address for a remote stand. |
| `MAISTER_STAND_SYSTEMCTL`, `MAISTER_STAND_JOURNALCTL` | Absolute helper-side systemd executables. |
| `MAISTER_STAND_TLS_CERT_FILE`, `MAISTER_STAND_TLS_KEY_FILE`, `MAISTER_STAND_PLATFORM_CA_FILE`, `MAISTER_STAND_PLATFORM_CERT_SHA256` | Helper's TLS identity and the CA and fingerprint of the supervisor client. The helper certificate also authenticates to Web, so issue it for both TLS server and TLS client use. |
| `MAISTER_STAND_PLATFORM_CREDENTIAL_FILE`, `MAISTER_STAND_HELPER_CREDENTIAL_FILE` | Separate target-side token files for inbound supervisor and outbound authority authentication. |
| `MAISTER_STAND_AUTHORITY_ORIGIN`, `MAISTER_STAND_AUTHORITY_SERVER_NAME`, `MAISTER_STAND_AUTHORITY_CA_FILE` | Helper's outbound mTLS connection to the dedicated Web authority listener. |

The Web process terminates helper mTLS directly and compares the authenticated
client leaf fingerprint with the reviewed target revision. The supervisor
takes its target origin and credential paths from the operator-owned
transport file. Keep the Web authority token out of the supervisor environment.
Restrict host credential paths to the relevant service identities and keep
them outside workspaces. See the [host preflight](deployment.md#stand-helper-preflight).
Compose remains Postgres-only. The stand helper is a host systemd service.

### Agent memory vault limits (ADR-210)

The web tier reads these bounds. The installed attachment settings continue
to own enablement and policy. Units for character limits are UTF-16 code
units. Positive decimal integers within the specified bounds are required.
Omitted settings use the stated defaults.

| Setting | Default | Inclusive range | Applies to |
| --- | ---: | --- | --- |
| `MAISTER_AGENT_MEMORY_MAX_CHARS` | 32768 | 2048–262144 | Entire rendered protocol, index and visible path page including framing. Cutover changes the meaning of the legacy file cap described above. |
| `MAISTER_AGENT_MEMORY_NOTE_MAX_CHARS` | 65536 | 1–262144 | New ordinary note bodies and imports. 262144 is also the absolute storage and authorized single-note conflict ceiling. |
| `MAISTER_AGENT_MEMORY_INDEX_MAX_CHARS` | 8192 | 1–65536 | New index bodies. Must be within the note cap and leave at least 1024 characters of the rendered injection budget for protocol and framing. |
| `MAISTER_AGENT_MEMORY_VAULT_MAX_CHARS` | 1048576 | 1–16777216 | Sum of active head sizes. Must be at least the note cap. |
| `MAISTER_AGENT_MEMORY_MAX_NOTES` | 256 | 1–1024 | Live note count per vault. |
| `MAISTER_AGENT_MEMORY_MAX_PENDING` | 256 | 1–1024 | Pending operations per vault. |

The command boundary limits paths to 512 UTF-8 bytes and 16 segments, pages
to 100 entries or 16384 content characters, new vault command JSON bodies
to 4 MiB, review batches to 50 decisions,
and a single virtual-directory change to 1024 affected notes. Existing content
remains readable after reducing a write cap. An operation that moves the live
state toward the configured quota can proceed. The launch refuses if the
escaped protocol and index alone exceed the injection budget. These settings
are for the host web service and its environment template.

`MAISTER_AGENT_MEMORY_VECTOR_ENABLED` defaults to `auto` **(Implemented — [ADR-236](decisions.md#adr-236-universal-multilingual-hybrid-retrieval-quantized-cursor-v2-lexical-only-degradation-and-dual-owner-indexing))**: when unset or `auto`, vault vector embeddings automatically enable once Brain migration `0012`+ is applied and a Brain embedding provider is configured. Set `0` to explicitly disable vault vector embeddings (keeping lexical FTS + `pg_trgm` search active). Notes longer than 8,000 characters are embedded per segment via `splitForEmbedding` and stored as their L2-normalized mean vector in `agent_memory_embeddings`.

### Ambient memory injection (Implemented — ADR-234)

Global administrators set `ambientMemoryEnabled` through `PATCH /api/admin/brain-settings`. False disables ambient injection installation-wide. When enabled, `PATCH /api/projects/{slug}/settings` accepts true, false or null to inherit. The optional `ambient_memory_enabled` boolean in `flow.yaml` and agent definition frontmatter overrides the project default. Omission preserves inheritance. Company coordinator launches use the reviewed agent setting ahead of the Flow setting when both exist. An explicit run override takes precedence among enabled defaults. Launch stores the resolved value in `runs.brain_context`.

A Space owner can change `ambientCompanyKnowledgeEnabled` in the existing `rename` operation on `PATCH /api/spaces/{spaceId}`, with the current `If-Match` revision. Each company record still requires current read access.

| Setting | Default | Purpose |
| --- | ---: | --- |
| `MAISTER_AMBIENT_MEMORY_MAX_CHARS` | `6000` | Hard character cap on the bounded untrusted ambient memory block (`--- BEGIN INJECTED MEMORY CONTEXT ... ---`) injected across Flow, Scratch, Agent, Company Specialist, Personal Librarian, and Space Librarian prompts (max 8 facts, 600 chars/excerpt). |
| `MAISTER_AMBIENT_MEMORY_TIMEOUT_MS` | `1500` | Retrieval timeout (ms) for `assembleAmbientMemoryContext`; timeout or provider failure degrades transparently to `lexical-only` or empty ambient context with a 60s negative cache without failing the run. |


## Workspace integrity checks

**Implemented.** Active global administrators manage limits under **Settings → Workspace integrity checks**. Each field resolves its saved platform override, then its web service environment value, then its built-in value. Reset removes the saved override independently. A successful save applies to each subsequent check. A check before platform runner bootstrap inherits env or built-ins if its settings query succeeds and finds no override row. The admin API requires the bootstrap row for reads and writes. An active check uses its captured settings.

| Setting | Web environment variable | Default | Inclusive integer range |
| --- | --- | ---: | --- |
| Total size (MiB) | `MAISTER_WORKSPACE_INTEGRITY_MAX_SIZE_MIB` | 1,024 | 1–8,192 |
| Duration (seconds) | `MAISTER_WORKSPACE_INTEGRITY_MAX_DURATION_SECONDS` | 120 | 1–240 |
| Filesystem entries | `MAISTER_WORKSPACE_INTEGRITY_MAX_ENTRIES` | 100,000 | 1–500,000 |

An inherited environment value must be a decimal integer in range. If a reset exposes invalid configuration, the update rolls back. Correct the environment or supply a platform override. Production host settings belong in `/etc/maister/maister.env`. Keep the environment consistent across web replicas. Project settings and repository files carry no authority over the limits.

These three `MAISTER_WORKSPACE_INTEGRITY_*` variables are strictly **Web-only** (never set on enrolled supervisor or connector units). For remote operational runs ([ADR-251](decisions/adr-251.md)), Web reads the fresh committed limits snapshot and freezes it verbatim into each `workspace.integrity.{capture,advance,verify}` command payload sent to the supervisor.

The per-file `config.worktree` limit is 1 MiB. See [operational integrity](system-analytics/operational-agent-lifecycle.md#integrity-boundary) and [remote operational integrity](system-analytics/remote-operational-integrity.md) for how to interpret failures.

On the supervisor workload process, `MAISTER_COMPANY_WORKSPACE_ENABLED=1` optionally advertises `companyWorkspace: true` before the first company binding is applied; once any company binding is installed via `/_workload/company-bindings`, the supervisor advertises `companyWorkspace: true` automatically.

## External write admission

Web reads `MAISTER_EXTERNAL_WRITE_DRAIN` from its process environment.
Unset or empty permits normal admission. List `tasks`, `agents`, `schedules`,
`signals`, `hitl`, `scratch`, `spaces` and `initiatives` separated by commas
to pause selected public writes. `all` or an unknown entry pauses all listed
families. Apply changes on every Web replica. Native sessions, internal
producers, background dispatch and accepted work keep their own controls.

Shared Run messaging, cancellation and recovery pause when any of `tasks`,
`agents` or `scratch` is paused. `signals` covers wait callbacks, gate reports,
subscription changes, observer submissions and agent webhooks.
`MAISTER_AGENT_EVENT_ADMISSION=drain` independently pauses new numbered legacy
webhook events. Authorized webhook retries can recover native receipts.
Operation lookup, signed reference resolution, reads and delivery recovery
of an accepted Human answer remain available under the original grants.
`MAISTER_HUMAN_HITL_SESSION_ONLY=true` also prevents personal answer recovery.
See [rollout and rollback](deployment.md#external-api-rollout-and-rollback).

## Space release observers

`MAISTER_SPACE_RELEASE_OBSERVERS` is an optional Web-tier environment variable.
Its JSON object maps each canonical deployment scope key to `endpoint`,
`principalId`, and an optional read-only `bearer` credential. The principal must
be the enrolled user for that target. The endpoint uses HTTPS, with loopback
HTTP available for a disposable `dev` target. Its readback returns the same
scope key, installed ref, material digest, and observation timestamp. Without a
matching registration, affected release steps remain held.

Store observer credentials in the Web service environment. The observer and
readback contracts are defined in [Coordinated release](system-analytics/coordinated-release.md#target-reconciliation).

## Studio catalog sources

Web searches skills.sh using the unauthenticated HTTPS endpoint used by the Skills CLI. It resolves GitHub-backed listings to pinned Git files. The official MCP Registry has its own public HTTPS connector. Both searches use their built-in sources regardless of `MAISTER_STUDIO_CATALOG_REPOS`.

The optional `MAISTER_STUDIO_CATALOG_REPOS` is a JSON array of `{id,repo,kind}` entries. The built-in GitHub list contains Anthropic skills and Vercel agent skills. An explicit array replaces that list. Set `kind` to `skill` for repositories publishing `skills/<directory>/SKILL.md` or `mcp` for versioned Registry-format `server.json` descriptors.

Web needs outbound TLS to skills.sh, api.github.com, registry.modelcontextprotocol.io and, for npm metadata, registry.npmjs.org. Preview and apply share the local-package storage volume, including its sibling `.maister-catalog` journal directory. Restrict that directory to the web service account and back it up with the drafts. A release carries the upstream identity and license information in `catalog-origins/`.

GitHub's unauthenticated REST allowance is shared by the egress IP. Search
reuses a short-lived tree cache and preview reads each distinct blob required
by its approved bundle. A rate-limited source returns a retryable status.
See [GitHub REST API rate limits](https://docs.github.com/en/rest/using-the-rest-api/rate-limits-for-the-rest-api#primary-rate-limit-for-unauthenticated-users).

### Assigned supervisor MCPs

The settings below apply to trusted direct endpoints. An enrolled supervisor uses the instance's public HTTPS origin on port 443, the connector's persistent identity, and its approved project bindings. Supply the local slot limit during enrollment and use the connector's capacity and pause controls for later changes. See [supervisor installation and enrollment](supervisor.md#installed-onboarding).

Configure the primary trusted endpoint with `MAISTER_SUPERVISOR_URL` and
pin its stable `host.hostKey` from `GET /health` in
`MAISTER_SELECTED_EXECUTION_HOST_KEY`. Register an additional trusted endpoint
through `MAISTER_ADDITIONAL_EXECUTION_HOSTS`. Control eligibility with
`MAISTER_SELECTED_EXECUTION_HOST_PROJECT_IDS` for the primary endpoint and
`projectIds` for each additional endpoint. The board lists eligible hosts.
Protect the listener at the network boundary. A selected supervisor uses
`MAISTER_WORKSPACE_REPOSITORIES` and its own Git credentials to prepare
host-owned workspaces. The legacy default can still adopt local worktrees.
See the [selected supervisor deployment](deployment.md#selected-supervisor-local-pilot).

Set the same reachable `MAISTER_API_BASE_URL` on Web and each supervisor that
runs the addressed MAIster MCP facade. Its executable is resolved on that
supervisor. The image includes `mcp/dist/main.js`. Checkpoint continuation
requires the original supervisor and workspace.

For reviewed, self-contained npm stdio releases, approve
the descriptor SHA-256 shown in the Studio preview in `MAISTER_MCP_ALLOWED_DIGESTS`.
An approval refusal reports the same value in `details.artifactDigest`. The host fetches
the exact npm tarball, verifies its SHA-512, manifest publisher and executable,
and atomically publishes the cache under `MAISTER_MCP_CACHE_DIR`. Every
reuse checks the retained bytes and current approval. Place the host-owned
cache outside project workspaces. Bind MCP credentials using `env:MAISTER_MCP_SECRET_<NAME>`
on the selected server. The supervisor excludes this namespace and ambient MAIster access
tokens from ACP child environments. HTTP MCPs connect directly from the workload.
The production Compose profile `remote-supervisor` reads `supervisor/.env`.
It runs with a read-only root, persists state and the MCP cache in the
`supervisor_state` volume, and publishes port `7777` on loopback. Use private
ingress or an authenticated tunnel and give each supervisor its own managed
workspace root and Git access.

The profile runs as UID/GID `1001:1001`. Its `supervisor_state` volume stays
private to that supervisor. A cold install reclaims a bounded number of old
staging directories whose owning processes are confirmed dead in that
supervisor's runtime cache. A corrupt completed cache fails verification.
Stop sessions using the entry before removing it for a fresh verified install.

### Personal Human response policy (Designed)

The web process reads `MAISTER_HUMAN_HITL_SESSION_ONLY`. Unset and `false` allow the existing exact Human scope subject to live authorization. `true` requires an authorized browser session for new eligible Human answers. Any other configured value fails startup explicitly. Previously accepted answers still complete through the existing owner. The flag leaves read scopes available.

Set the value in the web process environment or `web/.env.local` for host development. For a separately deployed web container, pass the same variable in the web service environment. The repository's `compose.yml` runs PostgreSQL. Its production overlay configures the supervisor, and the public composition builds the site and documentation. Those services do not consume this variable.

### Structured Ask file delivery

Set `MAISTER_STRUCTURED_ASK_FILE_RUNNERS` on a supervisor workload to a
comma-separated list of 1–20 unique qualified `adapter:model` pairs. On
installed Linux and macOS hosts, place it in `/etc/maister-supervisor/workload.env`
(never on the connector); on macOS, restarting the workload service re-renders
the launchd plist from `workload.env` and rejects disallowed XML 1.0 control
characters. Each pair
needs a live receipt from the pinned adapter release and model reading a value
that occurs only in the accepted file. Restart the supervisor after changing
the list and check `/capabilities` for the exact pairs; malformed values degrade
fail-closed with a structured WARN log without breaking `/capabilities` (never
HTTP 500), and all supported installed/container service templates forward the
variable strictly to the workload process. The manager binds AI file-question
creation (`ai_file_question`) to the registered host's fresh direct evidence
(`DIRECT_CAPABILITY_EVIDENCE_MAX_AGE_MS = 120_000` ms with non-null `lastBootId`)
or active outbound lease evidence (with non-null `observationId`) and the Run’s
actual runner snapshot, while host-only
data-plane media (`run_attachment:publish`, CLI/check-only Flow v2
`MAISTER_ANSWER_<alias>` bindings, and Scratch plain uploads) evaluates
separately under `data_plane_media` without requiring
`MAISTER_STRUCTURED_ASK_FILE_RUNNERS`. An empty value advertises the original
question grammar.

`MAISTER_R3_TASK_FILE_QUESTIONS=1` opts a Web instance into v2 task
clarifications. The selected supervisor still checks the actual runner
pair. Leave it unset while qualifying the original operational Run,
directed successor and triage flows in your deployment.

`MAISTER_R3_SPECIALIST_FILE_QUESTIONS=1` enables v2 for specialist
clarifications on a qualified operational agent or Flow-node runner — including
both project specialist assignments and company standalone operational
specialists authorized through an active company execution-host grant
([ADR-251](decisions/adr-251.md)). Uploads and delivery check the current
appointment and its exact retained input.

`MAISTER_R3_LIBRARIAN_FILE_QUESTIONS=1` enables v2 in private Librarian owner
turns. `MAISTER_R3_SPACE_FILE_QUESTIONS=1` independently enables v2 for scoped
Space discussions. Both require the actual supervisor and runner to advertise
file support. Accepted attachments are read through their native conversation.

The filesystem profile retains the object generations on the selected
supervisor’s persistent runtime volume. Size the volume for published Run
evidence and staged replies. The initial limits are 8 MiB per reply object,
32 MiB per responder and 256 MiB per project in active draft bytes. Operator
maintenance must preserve the runtime-object volume and catalog together.

### Shared media storage

The existing `host-filesystem` profile serves sealed objects on the selected
supervisor's persistent volume. Leave `MAISTER_MEDIA_STORAGE_PROFILES` unset
for filesystem-only operation. Shared publication is opt-in per installation
through the manager's `MAISTER_MEDIA_DEFAULT_SHARED_PROFILE`.

`MAISTER_MEDIA_STORAGE_PROFILES` is JSON with `version: 1` and up to 16
`profiles`. Each S3 row declares `id`, `backend: "s3"`, `endpoint`,
`bucket`, `prefix`, `region`, `forcePathStyle` and `credentials`.
Credentials are references to service environment variables. Each role
defines `accessKeyIdEnv`, `secretAccessKeyEnv` and an optional
`sessionTokenEnv`. The supervisor reads `supervisorWrite`. Web reads
`managerRead`, its shared-to-shared copy worker uses destination `managerWrite`,
and its retention worker uses `managerRetire`. Configure `managerWrite` only
for profiles that receive copies from another shared profile. Give each role
its own service credential.

Use an HTTPS endpoint and a private versioning-enabled bucket. The writer
needs GetBucketVersioning, PutObject, GetObject and GetObjectVersion within
the intended bucket/prefix. The manager reader needs GetObject,
GetObjectVersion and ListBucket restricted to that profile's prefix for
recovering a write whose acknowledgement was lost.
For multipart, the writer additionally needs AbortMultipartUpload and the
retirement identity needs DeleteObjectVersion, AbortMultipartUpload and
ListBucketMultipartUploads restricted to the media namespace. Rotate credentials
using the existing profile ID. A changed endpoint, bucket, prefix, region or
addressing style requires a new ID so retained versions can still open. A copy
between shared profiles requires a different bucket or prefix, even when their
endpoints differ.
`MAISTER_MEDIA_S3_ALLOW_HTTP_LOCAL=1` permits loopback HTTP for local
qualification.

To schedule an existing publication for shared storage, run
`pnpm --filter maister-web exec tsx --import ./scripts/_register-shim.mjs scripts/move-shared-media.ts PUBLICATION_ID PROFILE_ID`
with the Web service configuration. A filesystem primary is copied by the
original supervisor. For a shared primary, Web reads its pinned provider
version and copies it using the destination's `managerWrite` credential. This
works while the original supervisor is offline. The worker verifies and
switches the primary before retiring a superseded shared version after active
reads have had time to finish. Preserve the catalog
and bucket versions together in a backup. Keep the prior profile configured
until its pending copies and retirement obligations settle.

### Recordings and isolated Web previews

`MAISTER_CHUNKED_RECORDING_MAX_MIB` sets the admitted large WebM limit between
9 and 147 MiB. The default is 25 MiB. Raise it within that ceiling after
measuring your supervisor and storage path. MP4 uses the bounded 8 MiB pilot.

`MAISTER_PREVIEW_ORIGIN_BASE` declares the isolated HTTPS public suffix
origin. Configure wildcard DNS and TLS for its immediate subdomains. Each
subdomain must be a distinct browser site, as determined by the public
suffix list, and the MAIster Web app must be on a different site. For local
Chromium qualification, use `http://localhost:PORT` and set
`MAISTER_PREVIEW_LOCAL_HTTP=1`. Expose only `/api/preview-content/` on the
preview host. Preserve the original Host header and omit request URLs from
gateway logs because an exchange URL carries its short-lived ticket.
The [Nginx preview sample](../deploy/maister-preview.nginx.conf.example)
describes the separate virtual host. Validate the TLS certificate against an
issued session hostname before enabling the profile. An absent or invalid origin
disables interactive previews while leaving the passive profile available.

### Managed live applications

Set `MAISTER_LIVE_PREVIEW_DOCKER_NETWORK=none` on the selected supervisor to
enable the no-egress Docker profile. Set the same
random Base64url service key in `MAISTER_LIVE_PREVIEW_CONTROL_KEY` on Web and
the supervisor. Only the control plane can call the supervisor's live preview
routes. Keep those routes on the internal execution-host network.

Set `MAISTER_LIVE_PREVIEW_BROWSER_ENDPOINT` on Web to an isolated Playwright
browser server. The production profile uses protected `wss:` transport.
`MAISTER_LIVE_PREVIEW_LOCAL_BROWSER=1` enables a local browser for
qualification. The browser broker rejects external origins, blocks service
workers and binds application HTTP and WebSocket requests to the selected
lease. The HTTP bridge supports bounded request bodies and same-origin
redirects. It excludes `Cookie`, `Set-Cookie` and `Authorization`, so choose a
review application that can run without server-side session cookies or bearer
authentication. [Live preview contract](system-analytics/preview-environments.md)

Project administrators save a profile through
`PUT /api/projects/{slug}/live-preview-profiles` and approve its returned
digest with `POST` on that resource. Project admins and owners start and stop
approved workloads. A project member with current Run and repository read
access can review an existing lease. A profile revision contains a pinned
local Docker image digest, executable, arguments, literal non-secret
environment entries, application port, readiness path, and resource and
time bounds. If the application requires a named WebSocket protocol such as
Vite HMR, set `MAISTER_PREVIEW_WS_PROTOCOLS` in the approved profile.
The supervisor mounts the worktree read-only and provides a bounded writable
`/tmp`. The approved image includes `/usr/bin/node` for the supervisor's
bounded TCP relay. The application reads the supplied `PORT` and can listen
on the supplied `HOST=127.0.0.1`. Docker publishes no application port.

The broker owns browser sessions within the Web process. Route one viewer's
live-preview requests to the same Web instance. After a Web or browser
restart the reviewer reopens the ready lease in a fresh session. The broker
periodically closes abandoned browser contexts when they idle, expire or lose
their source grant. A failed
readiness probe reports failure independently of Docker startup. Inspect the
selected supervisor and the application's scoped logs before retrying.

## Personal execution host registration

An active instance administrator enables **Personal host registration** in the execution host inventory. The policy starts disabled for new and upgraded instances. Use a canonical HTTPS `AUTH_URL` on port 443 and the same `AUTH_SECRET` on every Web replica.

Optional `MAISTER_HOST_AUTH_KEY_SALT` scopes the HKDF keys for short-code and browser-session binding. Supply the same value to every replica. A salt or secret change invalidates pending presentation material. An already committed receipt can still be recovered using the original connector key. Keep these values out of launcher flags, verification URLs and logs.

See [browser authorization](system-analytics/execution-host-browser-authorization.md).
