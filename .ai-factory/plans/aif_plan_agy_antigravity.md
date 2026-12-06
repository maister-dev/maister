# Implementation Plan: Antigravity CLI (`agy`) ACP Adapter Provider

Branch: aif_plan_agy_antigravity
Created: 2026-12-06
Refined: 2026-12-06 (SDD + TDD RED→GREEN→REFACTOR refinement pass)

## Settings

- Methodology: **SDD** (Phase 0 spec & contract freeze before production code) + **TDD** (`RED → GREEN → REFACTOR` per task in Phases 1–3; zero trivial or overlapping tests)
- Testing: yes (focused RED/GREEN unit & integration tests per task, isolated Postgres migration `0484` upgrade proof, mirror/contract/docs/site-docs validators, full package suites, and live `smoke:acp agy` host qualification)
- Logging: verbose (structured `DEBUG`/`INFO`/`WARN`/`ERROR` fields for binary resolution, version probe, ACP handshake/smoke, provisioning, permission policy, readiness, model discovery, and capability materialization; never log resolved env values, Google auth tokens, or raw ACP frames)
- Docs: yes (mandatory docs/spec checkpoint — spike report, ADR-239, system-analytics contracts, OpenAPI/AsyncAPI specs, ERD, engineering guides, and bilingual EN/RU `site-docs/`)
- Mode: full plan on existing worktree branch `aif_plan_agy_antigravity` (no new branch or worktree created)

## Roadmap Linkage

Milestone: "R4. Cross-Runner Run Handoff & Pluggable External Memory"
Rationale: Extending the platform ACP runner catalog with `agy` (`agy acp`) widens cross-runner execution and uses the same ACP qualification, smoke-evidence, model-discovery, and capability-materialization contracts tracked under R4.

## Current State & Observed `agy` Facts

- MAIster supports five explicit ACP adapter families in lockstep across Web (`web/lib/acp-runners/adapter-support.ts`) and Supervisor (`supervisor/src/adapter-registry.ts`), enforced by `pnpm validate:adapter-mirrors`:
  `claude`, `codex`, `gemini`, `opencode`, `mimo`.
- Observed local Antigravity CLI on this host:
  - Binary: `agy`, version `1.5.20` (`agy --version` exits 0 without accessing `~/.gemini`).
  - ACP stdio server subcommand: `agy acp` (default `--stdio` JSON-RPC transport).
  - Verified `agy acp` flags (`agy acp --help`): `--stdio`, `--dangerously-skip-permissions`, `--sandbox`, `--log-file`, `--login` (interactive Google terminal auth), `--agent`, `--add-dir`, `--gemini-dir` (default `.gemini`), `--app-data-dir` (default `antigravity-cli`), `--process-per-session`, `--include-default-customizations`.
  - Auth & local state: CLI state/auth lives under `~/.gemini/antigravity-cli/` and global customizations under `~/.gemini/config/`. Accessing `~/.gemini/antigravity-cli` fails with `EPERM` inside a restricted sandbox, confirming host-run supervisor execution requires normal user access to `~/.gemini/antigravity-cli`.
  - Workspace customization discovery (`agy-customizations`): hierarchical discovery walking from `cwd` to repo root reads `.agents/skills/<name>/SKILL.md` (and `AGENTS.md` / `GEMINI.md`); slash-command invocation uses `/`.
- Current MAIster readiness semantics (`web/lib/acp-runners/readiness.ts` + `supervisor/src/http-api.ts`):
  - Generic ACP smoke (`adapter.smoke.status`) is advisory unless `status === "error"`; `available = executable && !versionProbe.error && smoke.status !== "error"`.
  - Strict launch evidence gates apply for read-only standalone workspaces (`readOnlySessionSmoke: "required"`, ADR-133) and strict `tools`/`mcps` enforcement (`capabilityEnforcementSmoke: "required"`, ADR-130).
- Current DB & ADR head on this checkout:
  - Highest Drizzle migration: `0483_stage_d_interactive_runner_demand.sql` → next migration is **`0484`**.
  - Audited `web/lib/db/canonical/`: zero hardcoded adapter arrays (no `db:canonical-sql` changes required).
  - Highest ADR: `ADR-238` (`docs/decisions/adr-238.md`) → next ADR is **`ADR-239`**.

## SDD Specification

### Functional Requirements

- **FR-1 (Distinct Adapter Family):** Register `agy` as an independent `AdapterId` / `ExecutorAgent` / `CapabilityAgent` (not aliased to `gemini`), in identical array order across Web and Supervisor mirrors.
- **FR-2 (Binary & Launch Contract):** Spawn `agy` with default binary `agy`, default args `["acp"]`, override env `MAISTER_ADAPTER_BINARY_AGY`, and diagnostics version probe `agy --version` (1 s timeout).
- **FR-3 (Provider & Auth Boundary):** Allow only `provider.kind = "agent_native"` for `agy` in V1. Rely on native `agy` Google login (`~/.gemini/antigravity-cli`); accept no new `ProviderKind`, no raw secrets, and no synthesized credential files.
- **FR-4 (Permission Policies & Safe Default):** Support `permissionPolicies: ["default", "dangerously_skip_permissions"]` for `agy`. The native default preset (`agy-native`) MUST default to `"default"` (zero extra flags → `agy acp`). When an operator explicitly configures `"dangerously_skip_permissions"`, spawn MUST append `"--dangerously-skip-permissions"` **at most once** after `defaultArgs` (`["acp", "--dangerously-skip-permissions"]`), deduplicated across Web (`spawn-intent.ts`) and Supervisor (`runner-provisioner.ts`).
- **FR-5 (Safety Guard Parity):** `agy` runners configured with `"dangerously_skip_permissions"` MUST be refused by all existing safety gates: standalone read-only workspaces (`resolve.ts`), strict `tools`/`mcps` enforcement (`enforcement-evidence.ts`), Librarian (`librarian/settings-view.ts`), company read-only contexts (`company-flow-session-context.ts`), and `--runner` smoke attestation (`smoke-acp-adapter.ts`). Claude-only options (`claudePermissions`, `claudeSubagent`, `settingsDigest`) MUST be refused on `agy` with `PRECONDITION`.
- **FR-6 (Diagnostics, Smoke & Protocol Gates):** `/diagnostics` MUST report `agy` (`binary`, `source`, `path`, `available`, `version`, `error`, `smoke`). `SMOKE_REQUIRED_ADAPTERS` includes `"agy"`; `readOnlySessionSmoke` and `capabilityEnforcementSmoke` are `"required"`; `contextCompaction` is `false`; `fsPolicy` is `"none"`; `resumeStrategy` starts as `"session_resume_pending_smoke"` (refuses unsupported resume with `CHECKPOINT`, never silently falls back to `newSession`); `modelChannel` starts as `"advisory"` (upgradable to `"set_session_model"` only if Phase 0 live spike proves `configOptions` model selection).
- **FR-7 (Model Catalog Discovery):** Support `agy` (`agent_native`) in `POST /api/admin/acp-runners/model-suggestions` and `POST /model-catalog/resolve`. `acp-probe` resolves `agy` via `resolveAdapterBinary` (honoring `MAISTER_ADAPTER_BINARY_AGY`) with `SIGTERM → SIGKILL` teardown on every exit path; `provider-api` and `curated` cleanly skip `agent_native`.
- **FR-8 (Capability Materialization & Topology Boundaries):**
  - Local-direct worktrees: `materialization: { mode: "cwd-dir", dir: ".agents" }` writes leased skills to `<worktree>/.agents/skills/<slug>/SKILL.md`, registers `".agents/skills"` in `ALLOWED_ROOTS`, preserves pre-existing repo-tracked `.agents/skills/*`, hides only leased paths via `.git/info/exclude`, and removes only leased paths on release. `@skill:<slug>` renders as `/<slug>`.
  - Stage C/D addressed host-owned workspaces: allow-list verified `agy` ambient env vars in `workspace-adapter-environment.ts`; wire `package-skill-home.ts` ONLY if Phase 0 spike proves relocation preserves `~/.gemini/antigravity-cli` login, otherwise enforce explicit `SupervisorError("PRECONDITION", "Unsupported adapter skill discovery")`.
  - Stand-connector & Compose: `stand-connector/` is explicitly unaffected; `compose.yml` stays Postgres-only; `supervisor/.env.sample` and `scripts/quickstart.sh` document/probe `agy`.
- **FR-9 (DB Migration `0484` & Backward Compatibility):** Alter `platform_mcp_servers.supported_agents` default to the 6-adapter JSONB array including `"agy"`. Idempotently backfill ONLY rows matching the exact 5-adapter default `'["claude","codex","gemini","opencode","mimo"]'::jsonb` in `platform_mcp_servers` and `capability_records` (`kind = 'skill'` AND `source = 'flow-package'`). Preserve custom subsets untouched. `project_mcp_bindings` rows storing explicit `supportedAgents` in `capability_records.material` remain preserved (missing values already default dynamically to `[...ADAPTER_IDS]`).
- **FR-10 (Admin CRUD, UI, i18n & Contracts):** Expose `agy` across `/settings` runner/MCP modals, left-rail readiness popover, board/activity/enforcement/HITL UI pills, EN/RU `web/messages/{en,ru}.json`, OpenAPI/AsyncAPI specs, ERD, engineering docs, and bilingual EN/RU `site-docs/`.

### Non-Functional Requirements & Design Principles

- **NFR-1 (SOLID — Open/Closed & Single Source of Truth):** Eliminate hardcoded adapter switches where declarative descriptors already exist:
  - `AdapterRuntime` (`supervisor/src/adapter-registry.ts`) owns `permissionPolicies`, `providerKinds`, and `versionProbeArgs` — `runner-provisioner.ts` and `http-api.ts` read the descriptor instead of branching on adapter literals.
  - `spawn-intent.ts` reads `permissionPoliciesForAdapter(snapshot.adapter)` from `adapter-support.ts`.
  - `enforcement-refusal.ts`, `packages/attach.ts`, and `e2e/_seed/seed-e2e.ts` derive from `ADAPTER_IDS` / `AdapterId`.
  - `scripts/validate-adapter-mirrors.ts` enforces lockstep equality on `id`, `contextCompaction`, `readOnlyCapable`, `readOnlySessionSmoke`, `capabilityEnforcementSmoke`, `readOnlyMaterializer`, `modelChannel`, `resumeStrategy`, and `permissionPolicies`.
- **NFR-2 (KISS & DRY):** Reuse existing `agent_native`, `cwd-dir`, `SEAM_ENFORCED_ROW`, `resolveAdapterBinary`, and `withSqliteFileLock` abstractions — introduce zero new provider kinds, HTTP endpoints, or custom credential stores.
- **NFR-3 (Security & Secret Redaction):** Never persist raw secrets (only `env:NAME` refs); never emit resolved env values, Google auth tokens, or raw ACP frames in logs, diagnostics, SSE events, or client props. Enforce admin RBAC on `/api/admin/acp-runners/**` and immutability of `adapter`/`capabilityAgent` on `PATCH`.
- **NFR-4 (Migration Integrity):** Migration `0484` MUST satisfy `migration-journal-integrity.test.ts` (unique strictly increasing `idx` and `when <= now + 5m`, matching `meta/0484_snapshot.json`) and `pnpm --filter maister-web db:erd --check`.
- **NFR-5 (Honest Qualification):** Live readiness claims require recorded host output from `smoke:acp agy`; unverified protocol capabilities remain explicitly gated.

### Concrete Acceptance Criteria

- **AC-1 (Mirror & Contract Parity):** `pnpm validate:adapter-mirrors` and `pnpm validate:contracts` pass with 6 aligned adapters (including `capabilityEnforcementSmoke` and `permissionPolicies`) and updated OpenAPI/AsyncAPI specs (including fixed MCP `default` arrays and `permissionPolicy` docs).
- **AC-2 (Provisioning & Flag Deduplication):** `provisionRunnerLaunch` and `mergeRunnerAdapterLaunch` accept `agy` + `agent_native`, emit `["acp"]` for `permissionPolicy: "default"`, emit `["acp", "--dangerously-skip-permissions"]` **once** (even when both layers run) for `dangerously_skip_permissions`, and reject non-`agent_native` providers and Claude-only launch options with typed `EXECUTOR_UNAVAILABLE`/`PRECONDITION`.
- **AC-3 (Safety Refusals):** `agy` with `dangerously_skip_permissions` is refused by `resolveStandaloneRunner` (`none`/`repo_read`), `assertEnforcementEvidence` (strict `tools`/`mcps`), `librarian/settings-view.ts`, and `smoke:acp --runner`.
- **AC-4 (Diagnostics & Version Probe):** `/diagnostics` reports `agy` with `source: "path" | "override"`, `version` from `agy --version`, `available: false` on missing binary / version-probe timeout / non-zero exit / smoke `error`, and `available: true` when binary executes and smoke is not `error`.
- **AC-5 (ACP Compatibility & Resume):** `agy` compatibility tests prove `initialize` (no-FS, no compaction), `newSession` (`mcpServers` forwarded), `requestPermission` (read-only & capability-guard), and `CHECKPOINT` refusal when `session/resume` is not advertised (no silent `newSession` fallback).
- **AC-6 (Smoke Script & Cache v2):** `smoke:acp` includes `agy` by default, skips cleanly when binary is missing, supports `--read-only-session`, `--capability-enforcement`, and `--runner` (refusing `dangerously_skip_permissions`), and persists v2 cache entries under SQLite lock with full teardown.
- **AC-7 (Model Catalog):** `POST /model-catalog/resolve` and `POST /api/admin/acp-runners/model-suggestions` accept `agy` + `agent_native`, honor `MAISTER_ADAPTER_BINARY_AGY` in `acp-probe`, skip `curated`/`provider-api`, and terminate hanging probe children via `SIGTERM → SIGKILL`.
- **AC-8 (Skill Materialization & Git Safety):** `materializeAdapterCapabilityHome` writes `agy` skills to `<worktree>/.agents/skills/<slug>/SKILL.md`, preserves pre-existing repo-tracked `.agents/skills/*`, excludes only leased paths, removes only leased paths on release, and renders `@skill:<slug>` as `/<slug>`. Stage C/D `package-skill-home.ts` follows the Task 1 spike verdict (verified relocation or explicit `PRECONDITION`).
- **AC-9 (Migration `0484` Upgrade & Idempotency):** On a populated predecessor Postgres DB, `0484` updates `platform_mcp_servers.supported_agents` default, backfills exact 5-adapter rows in `platform_mcp_servers` and `capability_records` (`kind='skill'`, `source='flow-package'`), leaves custom subsets and `updated_at` untouched, is idempotent on re-run, passes `migration-journal-integrity.test.ts`, and passes `db:erd --check`.
- **AC-10 (Catalog, UI & i18n):** Admin runner form/CRUD accepts `agy` (`agent_native`, default `"default"`, opt-in `"dangerously_skip_permissions"`), `reconcilePlatformRunners` materializes `agy-native` on empty catalog when `agy` is available, all board/activity/refusal/HITL UI maps render `agy`, and EN/RU `settings.setupHint.agy` parity holds.
- **AC-11 (All Validation Suites Green):** `runtime:check`, `test:runtime`, `supervisor` (`lint`, `typecheck`, `test:unit`, `test:integration`), `web` (`lint`, `typecheck`, `test:unit`, `test:integration`, `build`), `validate:docs:all`, `site-docs:validate`, and `@maister/site-docs links` all pass.
- **AC-12 (Live Host Evidence):** `pnpm --filter @maister/supervisor smoke:acp agy` is executed on the host and its exact redacted output (pass or explicit auth blocker) is recorded in `docs/spikes/2026-12-06-acp-agy-adapter.md`.

## TDD Execution & Non-Overlapping Test Matrix

Every implementation task in Phases 1–3 follows strict **`RED → GREEN → REFACTOR`**:
1. **RED:** Write or extend the single owning test file below for the task's acceptance criteria and run its focused collector command to observe the expected failure.
2. **GREEN:** Write the minimal, clean production code satisfying the spec and re-run the focused collector until green.
3. **REFACTOR:** Apply SOLID/KISS/DRY cleanup (remove duplication, tighten types, check lint/logging) and re-run the focused collector to confirm zero regressions.

**Anti-overlap rule:** Each invariant is proven in **one** owning test file below — do not repeat enum acceptance or mock handshake assertions across multiple files, and write zero trivial getter/constant-echo tests.

| Invariant / Edge Case | Single Owning Test / Validator | Exact Focused Collector Command |
| --- | --- | --- |
| Web ↔ Supervisor descriptor parity (`capabilityEnforcementSmoke`, `permissionPolicies`, order) | `scripts/validate-adapter-mirrors.ts` | `pnpm validate:adapter-mirrors` |
| Structured ask `agy:<model>` regex | `scripts/runtime-contract.test.mjs` | `pnpm test:runtime` |
| Supervisor registry defaults, `versionProbeArgs`, no-FS/no-compaction, resume action | `supervisor/src/__tests__/adapter-registry.test.ts` | `pnpm --filter @maister/supervisor test:unit src/__tests__/adapter-registry.test.ts` |
| Smoke cache v2 `agy` key, `SMOKE_REQUIRED_ADAPTERS`, sibling preservation | `supervisor/src/__tests__/adapter-smoke-cache.test.ts` | `pnpm --filter @maister/supervisor test:unit src/__tests__/adapter-smoke-cache.test.ts` |
| `agy` provisioning (`agent_native`, non-native rejection, `default` vs deduplicated `--dangerously-skip-permissions`) | `supervisor/src/__tests__/runner-provisioner.test.ts` | `pnpm --filter @maister/supervisor test:unit src/__tests__/runner-provisioner.test.ts` |
| `/diagnostics` `agy` binary PATH/override, `--version` success/timeout/non-zero, smoke `error` | `supervisor/src/__tests__/diagnostics-route.integration.test.ts` | `pnpm --filter @maister/supervisor exec vitest run --project integration src/__tests__/diagnostics-route.integration.test.ts` |
| Stage C/D `package-skill-home` `agy` relocation or explicit `PRECONDITION` boundary | `supervisor/src/__tests__/package-skill-home.integration.test.ts` | `pnpm --filter @maister/supervisor exec vitest run --project integration src/__tests__/package-skill-home.integration.test.ts` |
| `smoke:acp` default list, missing binary skip, `--read-only-session`, `--capability-enforcement`, `--runner` dangerous refusal | `supervisor/src/__tests__/smoke-acp-adapter-script.test.ts` | `pnpm --filter @maister/supervisor test:unit src/__tests__/smoke-acp-adapter-script.test.ts` |
| `acp-probe` `agy` binary override env, model extraction, hanging child `SIGTERM→SIGKILL`, `applyAndVerifyModel` channel | `supervisor/src/model-catalog/sources/acp-probe.integration.test.ts` & `supervisor/src/__tests__/apply-model.test.ts` | `pnpm --filter @maister/supervisor exec vitest run --project integration src/model-catalog/sources/acp-probe.integration.test.ts` |
| ACP wire compatibility (`initialize`, `newSession` MCP forwarding, `requestPermission`, `CHECKPOINT` resume refusal, log secret redaction) | `supervisor/src/__tests__/adapter-compatibility.integration.test.ts` | `pnpm --filter @maister/supervisor exec vitest run --project integration src/__tests__/adapter-compatibility.integration.test.ts` |
| Web `ADAPTER_SUPPORT`, presets (`agy-native` default `"default"`), form validation, readiness | `web/lib/acp-runners/__tests__/{adapter-support,presets,runner-form,readiness}.test.ts` | `pnpm --filter maister-web test:unit lib/acp-runners/__tests__/` |
| Web `spawn-intent` descriptor-driven flag dedup & guard refusals (`resolve-agent`, `enforcement-evidence`, `librarian-settings-card`) | `web/lib/acp-runners/__tests__/spawn-intent.test.ts`, `resolve-agent.test.ts`, `web/lib/flows/__tests__/enforcement-evidence.test.ts` | `pnpm --filter maister-web test:unit lib/acp-runners/__tests__/spawn-intent.test.ts lib/acp-runners/__tests__/resolve-agent.test.ts lib/flows/__tests__/enforcement-evidence.test.ts` |
| Config schema, enforcement tables, enforcement-refusal schema, local-package compatibility | `web/lib/__tests__/config.schema.test.ts`, `web/lib/flows/__tests__/enforcement.test.ts`, `web/lib/local-packages/__tests__/catalog.test.ts` | `pnpm --filter maister-web test:unit lib/__tests__/config.schema.test.ts lib/flows/__tests__/enforcement.test.ts lib/local-packages/__tests__/catalog.test.ts` |
| `.agents/skills` leased materialization, pre-existing repo-tracked skill preservation, release cleanup, `/` token normalization | `web/lib/capabilities/__tests__/adapter-home.test.ts` & `token-normalizer.test.ts` | `pnpm --filter maister-web test:unit lib/capabilities/__tests__/adapter-home.test.ts lib/capabilities/__tests__/token-normalizer.test.ts` |
| DB migration `0484` journal/snapshot integrity & populated-predecessor upgrade + idempotency | `web/lib/db/__tests__/migration-journal-integrity.test.ts` & `web/lib/db/__tests__/migration-0484.integration.test.ts` | `pnpm --filter maister-web test:unit lib/db/__tests__/migration-journal-integrity.test.ts` & `pnpm --filter maister-web test:integration lib/db/__tests__/migration-0484.integration.test.ts` |
| MCP defaults/readiness & model-suggestions route | `web/lib/mcp/__tests__/{mcp-form,projection,readiness}.test.ts` & `web/app/api/admin/acp-runners/model-suggestions/__tests__/route.test.ts` | `pnpm --filter maister-web test:unit lib/mcp/__tests__/ app/api/admin/acp-runners/model-suggestions/__tests__/route.test.ts` |
| OpenAPI/AsyncAPI, ERD, docs links/anchors, `site-docs` | `validate:contracts`, `validate:docs:all`, `site-docs:validate`, `links` | Root scripts in Task 19 |

## Contract & Surface Map

| Surface | Owning Files |
| --- | --- |
| Adapter mirrors (lockstep) | `web/lib/acp-runners/adapter-support.ts`, `supervisor/src/adapter-registry.ts`, `scripts/validate-adapter-mirrors.ts` |
| Supervisor types, smoke cache, provisioner, diagnostics | `supervisor/src/types.ts`, `supervisor/src/adapter-smoke-cache.ts`, `supervisor/src/runner-provisioner.ts`, `supervisor/src/http-api.ts`, `supervisor/src/workspace-adapter-environment.ts`, `supervisor/src/package-skill-home.ts`, `supervisor/scripts/smoke-acp-adapter.ts` |
| Model catalog | `supervisor/src/model-catalog/types.ts`, `supervisor/src/model-catalog/sources/acp-probe.ts`, `web/app/api/admin/acp-runners/model-suggestions/route.ts` |
| Shared runtime helpers | `runtime/structured-ask-capability.ts` |
| Web runner catalog, presets, defaults, readiness, spawn | `web/lib/acp-runners/presets.ts`, `web/lib/acp-runners/native-defaults.ts`, `web/lib/acp-runners/setup-hints.ts`, `web/lib/acp-runners/spawn-intent.ts`, `web/lib/acp-runners/readiness.ts`, `web/lib/acp-runners/schema.ts`, `web/lib/acp-runners/runner-form.ts` |
| Capabilities, MCP, Flow enforcement | `web/lib/config.schema.ts`, `web/lib/flows/enforcement.ts`, `web/lib/flows/enforcement-refusal.ts`, `web/lib/packages/attach.ts`, `web/lib/agents/materialization-manifest.ts`, `web/lib/capabilities/adapter-home.ts` |
| DB schema & migration | `web/lib/db/schema.ts`, `web/lib/db/migrations/0484_*`, `web/lib/db/migrations/meta/_journal.json`, `web/lib/db/migrations/meta/0484_snapshot.json`, `docs/db/erd.dbml` |
| Web UI, E2E seeds & EN/RU i18n | `web/components/board/flight-card.tsx`, `web/components/board/panels/activity-panel.tsx`, `web/components/board/task-enforcement-refusal-notice.tsx`, `web/components/inbox/hitl-card.tsx`, `web/e2e/_seed/seed-e2e.ts`, `web/e2e/studio-local-edit.spec.ts`, `web/messages/en.json`, `web/messages/ru.json` |
| OpenAPI / AsyncAPI contracts | `docs/api/supervisor.openapi.yaml`, `docs/api/web.openapi.yaml`, `docs/api/external/operations.openapi.yaml`, `docs/api/async/supervisor-sse.asyncapi.yaml` |
| ADRs, analytics, guides, public docs | `docs/spikes/2026-12-06-acp-agy-adapter.md`, `docs/decisions/adr-239.md`, `docs/decisions.md`, `docs/system-analytics/{acp-runners,executors,model-catalog,flow-settings,capability-catalog,capabilities,guardrail-hooks,workspaces,acp-context}.md`, `docs/screens/settings-acp-runners.md`, `docs/{supervisor,configuration,getting-started,deployment,database-schema}.md`, `docs/db/projects-domain.md`, `site-docs/` (EN + RU), `README.md`, `AGENTS.md`, `supervisor/.env.sample`, `scripts/quickstart.sh` |

## Trust Boundaries & Authorization Checks

- `POST /api/admin/acp-runners` & `PATCH /api/admin/acp-runners/{runnerId}`: global role `admin` required before mutation; `adapter` and `capabilityAgent` immutable on `PATCH`; `provider.kind` and `permissionPolicy` validated against `ADAPTER_SUPPORT`; secrets accepted only as `env:NAME`; `readiness_status` always recomputed server-side from live supervisor diagnostics.
- `POST /api/admin/acp-runners/model-suggestions`: global role `admin` required; `adapter` validated against `ADAPTER_IDS` and `PROVIDERS_BY_ADAPTER`; source failures return typed source status (`skipped` / `error`), never raw 500 or leaked env values.
- `POST /sessions` (supervisor): `provisionRunnerLaunch` enforces `adapter === capabilityAgent`, `provider.kind === "agent_native"`, and `permissionPolicy ∈ {"default", "dangerously_skip_permissions"}`; rejects Claude-only `claudePermissions` / `claudeSubagent` on `agy` with `PRECONDITION`.
- No new HTTP endpoints or auth scopes are introduced.

## Commit Plan

- **Commit 1** (Phase 0 — Tasks 1–4): `docs(acp): freeze agy spike, ADR-239, analytics, and API contracts`
- **Commit 2** (Phase 1 — Tasks 5–8): `feat(acp): add agy adapter mirrors, runtime contracts, and migration 0484`
- **Commit 3** (Phase 2 — Tasks 9–12): `feat(supervisor): add descriptor-driven agy provisioning, diagnostics, smoke, and probe`
- **Commit 4** (Phase 3 — Tasks 13–16): `feat(web): wire agy presets, spawn intent, .agents skills, and UI surfaces`
- **Commit 5** (Phase 4 — Tasks 17–18): `test(acp): qualify agy compatibility, full suites, and live host smoke`
- **Commit 6** (Phase 5 — Task 19): `docs(acp): publish agy operator guides, bilingual site-docs, and pass full gates`

## Tasks

### Phase 0: SDD Live Protocol Spike & Contract Freeze

- [x] **Task 1: Run `agy acp` live protocol spike and freeze observed protocol matrix.** _(Satisfies FR-2, FR-6, FR-8, NFR-5)_
  _(Completed 2026-12-06: live probe on `agy 1.5.20` verified `protocolVersion: 1`, `configOptions` model select + `session/set_config_option` → `modelChannel: "set_session_model"`, all 3 MCP transports `stdio|sse|http`, `--dangerously-skip-permissions`, `sessionCapabilities.resume`, and explicit Stage C/D `package-skill-home` `PRECONDITION` boundary. Recorded in `docs/spikes/2026-12-06-acp-agy-adapter.md`.)_
  Probe the locally installed `agy` (`1.5.20`) outside sandbox if host access to `~/.gemini/antigravity-cli` is needed, and record reproducible findings in `docs/spikes/2026-12-06-acp-agy-adapter.md`:
  - `agy --version` output and exit code.
  - `agy acp` stdio handshake: `initialize` (`protocolVersion`, `agentCapabilities`, `sessionCapabilities.resume`/`load`, `_meta.steering.supported`), `newSession` (`configOptions` model select vs legacy `models`, `mcpServers` acceptance of untagged `stdio`, `sse`, and `http`).
  - Verify `agy acp --dangerously-skip-permissions` acceptance and behavior on duplicate flag.
  - Inspect `requestPermission` wire shape (`toolCall.kind`, `locations`, `_meta`/`title` tool identity) and workspace `.agents/skills/<slug>/SKILL.md` discovery vs `--gemini-dir` relocation behavior for Stage C/D addressed hosts.
  - Freeze final `modelChannel`, `resumeStrategy`, `mcpTransports`, and addressed `package-skill-home` placement decision from observed evidence (keep conservative defaults for anything unverified).
  - Files: `docs/spikes/2026-12-06-acp-agy-adapter.md`.
  - Logging requirements: define required structured log fields (`adapter="agy"`, `binary`, `binarySource`, `runnerId`, `permissionPolicy`, `smoke.status`, `protocolVersion`, bounded redacted `stderrTail`) and explicitly forbid logging env values, Google auth tokens, or full ACP frames.

- [x] **Task 2: Author ADR-239 for the `agy` ACP adapter family.** (depends on 1) _(Satisfies FR-1..FR-5, FR-8, NFR-1..NFR-3)_
  Create `docs/decisions/adr-239.md` (next sequential ADR after `ADR-238`) and register its stub and index row in `docs/decisions.md` per `docs/CLAUDE.md` R4 (`ADR-084`/`ADR-085` precedent):
  - Distinct adapter ID `agy`, binary `agy`, default args `["acp"]`, override env `MAISTER_ADAPTER_BINARY_AGY`.
  - Provider kind `agent_native` only (native Google CLI auth in `~/.gemini/antigravity-cli`).
  - Permission policies `["default", "dangerously_skip_permissions"]` with `"default"` as native preset default, opt-in dangerous mode with deduplicated flag injection, and full guard refusal parity (AC-3).
  - Descriptor-driven mirror enforcement (`scripts/validate-adapter-mirrors.ts` extended with `capabilityEnforcementSmoke` and `permissionPolicies`).
  - Workspace `.agents/skills` leased materialization and explicit Stage C/D `package-skill-home` boundary per Task 1 spike.
  - Files: `docs/decisions/adr-239.md`, `docs/decisions.md`.
  - Logging requirements: mandate structured `INFO`/`WARN` logs for binary resolution, version probe, provisioning, readiness evaluation, permission policy injection, and smoke failures with zero secret disclosure.

- [x] **Task 3: Update system-analytics contracts and screen spec for `agy`.** (depends on 1, 2) _(Satisfies FR-6, FR-8, FR-10, AC-1)_
  Update governing domain docs before code edits, strictly preserving `docs/CLAUDE.md` R5/R5a section order and ≤12 top-level testable Expectations per doc:
  - `docs/system-analytics/acp-runners.md`: add `agy` to Domain entities, runner slot intent resolution, adapter-family table, per-adapter materialization target (`.agents/`), steering table, expectations, edge cases, and ADR-239 link.
  - `docs/system-analytics/executors.md`: add `agy` row to Adapter registry table and a dedicated `### Antigravity CLI (agy)` subsection.
  - `docs/system-analytics/model-catalog.md`, `docs/system-analytics/flow-settings.md`, `docs/system-analytics/capability-catalog.md`, `docs/system-analytics/capabilities.md`, `docs/system-analytics/guardrail-hooks.md`, `docs/system-analytics/workspaces.md`, `docs/system-analytics/acp-context.md`: update adapter tables, `ENFORCEABILITY_BY_AGENT`, token normalizer (`/`), `.agents/skills` materialization & Stage C/D boundary, and kind-only guardrail notes.
  - `docs/screens/settings-acp-runners.md`: verify and update preset/permission-policy/Librarian-qualification copy if affected by `agy`.
  - Files: listed `docs/system-analytics/*.md` and `docs/screens/settings-acp-runners.md`.
  - Logging requirements: specify `INFO`/`WARN` diagnostic and materialization log events and reiterate secret-redaction guarantees.

- [x] **Task 4: Freeze OpenAPI and AsyncAPI contract deltas.** (depends on 1, 2) _(Satisfies FR-10, AC-1)_
  Update wire schemas to include `"agy"` and close existing contract holes:
  - `docs/api/supervisor.openapi.yaml`: `ExecutorAgent` enum + description, `structuredAskFileRunners` regex pattern, `RunnerProvider` (`agent_native`), `RunnerLaunch.permissionPolicy` description (L5089: `claude` and `agy`), `POST /sessions`, and `ModelSuggestionsRequest` descriptions.
  - `docs/api/web.openapi.yaml`: update all 16 adapter enum sites, update `permissionPolicy` descriptions (L2396, L2458) to reflect `claude` and `agy`, fix stale `default: ["claude", "codex"]` on `PlatformMcpServerBody` (L48201) and `ProjectMcpServerBody` (L48295) to the 6-adapter default, and update composer `?agent=` description (L5168).
  - `docs/api/external/operations.openapi.yaml`: `NodeEnforcementRefusal.properties.capabilityAgent` enum (L15760).
  - `docs/api/async/supervisor-sse.asyncapi.yaml`: `ModelAdvisoryUpdate.properties.channel` description (L618) reflecting Task 1's verified `modelChannel` for `agy`.
  - Gate check: run `node scripts/validate-contracts.mjs` to confirm YAML syntax and `$ref` integrity before coding.
  - Files: listed `docs/api/**/*.yaml` files.
  - Logging requirements: documented typed error responses (`CONFIG`, `PRECONDITION`, `EXECUTOR_UNAVAILABLE`, `CHECKPOINT`) reference safe diagnostic codes without secret payloads.
<!-- Commit checkpoint: Tasks 1-4 (Phase 0) -->

### Phase 1: TDD Adapter Mirrors, Shared Runtime, Config Fanout, and Migration `0484`

- [ ] **Task 5: TDD — Add `agy` to Web adapter support and shared runtime regex.** (depends on 3, 4) _(Satisfies FR-1..FR-4, FR-8, AC-1)_
  - **RED:** Update `web/lib/acp-runners/__tests__/adapter-support.test.ts` (assert `agy` support row, `permissionPolicies: ["default", "dangerously_skip_permissions"]`, `providerKinds: ["agent_native"]`, `materialization: { mode: "cwd-dir", dir: ".agents" }`, `skillSigil: "/"`) and `scripts/runtime-contract.test.mjs` (assert `agy:<model>` accepted by `STRUCTURED_ASK_FILE_RUNNER`). Run `pnpm --filter maister-web test:unit lib/acp-runners/__tests__/adapter-support.test.ts` and `pnpm test:runtime` → confirm RED.
  - **GREEN:** Add `"agy"` to `ADAPTER_IDS` and `ADAPTER_SUPPORT` in `web/lib/acp-runners/adapter-support.ts` (matching Task 1/2 locked values) and extend `STRUCTURED_ASK_FILE_RUNNER` in `runtime/structured-ask-capability.ts`. Re-run focused tests → confirm GREEN.
  - **REFACTOR:** Ensure `adapter-support.test.ts` iterates `ADAPTER_IDS` instead of hardcoding a duplicate list.
  - Files: `web/lib/acp-runners/adapter-support.ts`, `web/lib/acp-runners/__tests__/adapter-support.test.ts`, `runtime/structured-ask-capability.ts`, `scripts/runtime-contract.test.mjs`.
  - Logging requirements: pure descriptor/regex modules stay log-free; callers log validated `adapter`, `providerKind`, and `permissionPolicy` at `DEBUG`/`INFO`.

- [ ] **Task 6: TDD — Add `agy` to Supervisor registry, smoke cache, and hardened mirror validator.** (depends on 5) _(Satisfies FR-1, FR-2, FR-6, NFR-1, AC-1)_
  - **RED:** Extend `supervisor/src/__tests__/adapter-registry.test.ts` (assert `agy → agy acp`, `MAISTER_ADAPTER_BINARY_AGY`, `versionProbeArgs: ["--version"]`, `permissionPolicies`, `providerKinds: ["agent_native"]`, no-FS/no-compaction, pending-smoke resume action), `supervisor/src/__tests__/adapter-smoke-cache.test.ts` (assert `agy` in `SMOKE_REQUIRED_ADAPTERS` and v2 cache sibling preservation), `supervisor/src/__tests__/types.test.ts`, and extend `scripts/validate-adapter-mirrors.ts` to also assert `capabilityEnforcementSmoke` and `permissionPolicies`. Run `pnpm --filter @maister/supervisor test:unit src/__tests__/adapter-registry.test.ts src/__tests__/adapter-smoke-cache.test.ts src/__tests__/types.test.ts` and `pnpm validate:adapter-mirrors` → confirm RED.
  - **GREEN:** Extend `EXECUTOR_AGENTS` in `supervisor/src/types.ts` (identical order to `ADAPTER_IDS`); add declarative `permissionPolicies`, `providerKinds`, and `versionProbeArgs` fields to `AdapterRuntime` and add `agy` to `ADAPTER_RUNTIMES` in `supervisor/src/adapter-registry.ts`; add `agy` to `AdapterSmokeAdaptersSchema` and `SMOKE_REQUIRED_ADAPTERS` in `supervisor/src/adapter-smoke-cache.ts`. Re-run focused unit tests + `pnpm validate:adapter-mirrors` → confirm GREEN.
  - **REFACTOR:** Derive or validate `AdapterSmokeAdaptersSchema` keys directly against `EXECUTOR_AGENTS` (DRY) so future adapters cannot drift.
  - Files: `supervisor/src/types.ts`, `supervisor/src/adapter-registry.ts`, `supervisor/src/adapter-smoke-cache.ts`, `scripts/validate-adapter-mirrors.ts`, `supervisor/src/__tests__/{adapter-registry,adapter-smoke-cache,types}.test.ts`.
  - Logging requirements: `adapter-smoke-cache` and diagnostics log `adapter`, `binary`, `binarySource`, `smoke.status`, and `staleReason` at `DEBUG`/`WARN`; never log env values.

- [ ] **Task 7: TDD — Add config schema, enforcement, package-attach, and catalog fanout.** (depends on 5) _(Satisfies FR-1, NFR-1, AC-1)_
  - **RED:** Update `web/lib/__tests__/config.schema.test.ts` (include `agy` in `agentToolsSchema` and default `agents`), `web/lib/flows/__tests__/enforcement.test.ts` (assert `agy` row matches `SEAM_ENFORCED_ROW` + `subagents: false` + `nodeEnforcementRefusalSchema` accepts `"agy"`), and `web/lib/local-packages/__tests__/catalog.test.ts` (L780 expected `compatibleAdapters`). Run `pnpm --filter maister-web test:unit lib/__tests__/config.schema.test.ts lib/flows/__tests__/enforcement.test.ts lib/local-packages/__tests__/catalog.test.ts` → confirm RED.
  - **GREEN:** Add `agy` to `agentToolsSchema` in `web/lib/config.schema.ts`; add `agy` to `ENFORCEABILITY_BY_AGENT` and `OVERLAY_CLASS_SUPPORT_BY_AGENT` in `web/lib/flows/enforcement.ts`; replace hardcoded enums/arrays with `ADAPTER_IDS` in `web/lib/flows/enforcement-refusal.ts` and `web/lib/packages/attach.ts` (L892). Re-run focused tests → confirm GREEN.
  - **REFACTOR:** Verify zero remaining literal 5-adapter arrays in `web/lib/flows/` and `web/lib/packages/`.
  - Files: `web/lib/config.schema.ts`, `web/lib/flows/enforcement.ts`, `web/lib/flows/enforcement-refusal.ts`, `web/lib/packages/attach.ts`, `web/lib/__tests__/config.schema.test.ts`, `web/lib/flows/__tests__/enforcement.test.ts`, `web/lib/local-packages/__tests__/catalog.test.ts`.
  - Logging requirements: enforcement refusal and package-attach logs include `nodeId`, `adapter`, `class`, `declaredMode`, and error `code` at `INFO`/`WARN`; never log materialized secrets.

- [ ] **Task 8: TDD — Generate Drizzle migration `0484` with idempotent backfill, upgrade proof, and ERD.** (depends on 5) _(Satisfies FR-9, NFR-4, AC-9)_
  - **RED:** Create `web/lib/db/__tests__/migration-0484.integration.test.ts` (modeled on `migration-0045.integration.test.ts` and `migration-0062.integration.test.ts`) using `startBarePostgresTestDb`: seed predecessor tables (`platform_mcp_servers` with exact 5-adapter default, explicit 5-adapter list, and custom subset `["claude","codex"]`; `capability_records` `kind='skill'`, `source='flow-package'` with exact 5-adapter array and custom subset), apply `0484` twice (testing idempotency), insert a new default row, and assert exact-default rows gain `"agy"` with `updated_at` advanced once while custom subsets and non-matching rows stay completely untouched. Run `pnpm --filter maister-web test:integration lib/db/__tests__/migration-0484.integration.test.ts` → confirm RED.
  - **GREEN:** Verify `web/lib/db/schema.ts` picks up `ADAPTER_IDS` for `platformAcpRunners` and `platformMcpServers.supportedAgents`; generate `0484` via `pnpm --filter maister-web db:generate`; append the targeted idempotent `UPDATE` backfills for `platform_mcp_servers` and `capability_records` (`kind = 'skill' AND source = 'flow-package'`); regenerate `docs/db/erd.dbml` via `pnpm --filter maister-web db:erd`; update `docs/database-schema.md` and `docs/db/projects-domain.md` (explicitly documenting `project_mcp_bindings` preservation). Run `pnpm --filter maister-web test:unit lib/db/__tests__/migration-journal-integrity.test.ts`, `pnpm --filter maister-web test:integration lib/db/__tests__/migration-0484.integration.test.ts`, and `pnpm --filter maister-web db:erd --check` → confirm GREEN.
  - **REFACTOR:** Double-check `_journal.json` has strictly increasing `idx = 484` and `when <= now`, and confirm `web/lib/db/canonical/` remains clean.
  - Files: `web/lib/db/schema.ts`, `web/lib/db/migrations/0484_*.sql`, `web/lib/db/migrations/meta/_journal.json`, `web/lib/db/migrations/meta/0484_snapshot.json`, `web/lib/db/__tests__/migration-0484.integration.test.ts`, `docs/db/erd.dbml`, `docs/database-schema.md`, `docs/db/projects-domain.md`.
  - Logging requirements: SQL migration emits no runtime logs; test harness never prints row secrets.
<!-- Commit checkpoint: Tasks 5-8 (Phase 1) -->

### Phase 2: TDD Supervisor Provisioning, Diagnostics, Smoke, and Model Discovery

- [ ] **Task 9: TDD — Refactor `runner-provisioner.ts` to descriptor-driven `agy` provisioning & flag deduplication.** (depends on 6) _(Satisfies FR-3, FR-4, FR-5, NFR-1, AC-2)_
  - **RED:** Extend `supervisor/src/__tests__/runner-provisioner.test.ts` with non-overlapping cases: (a) `agy` + `agent_native` + `default` produces zero extra args; (b) `agy` + `agent_native` + `dangerously_skip_permissions` emits `preArgs: ["--dangerously-skip-permissions"]`; (c) when `baseAdapterLaunch.preArgs` already contains `"--dangerously-skip-permissions"`, merged `preArgs` contains it **exactly once**; (d) `agy` + `google_gemini` throws `EXECUTOR_UNAVAILABLE`; (e) `codex`/`gemini`/`opencode`/`mimo` + `dangerously_skip_permissions` still throw `EXECUTOR_UNAVAILABLE`. Run `pnpm --filter @maister/supervisor test:unit src/__tests__/runner-provisioner.test.ts` → confirm RED.
  - **GREEN:** Update `supervisor/src/runner-provisioner.ts` to read `getAdapterRuntime(runner.adapter).permissionPolicies` and `providerKinds` (replacing hardcoded `claude` and `opencode || mimo` checks) and deduplicate `"--dangerously-skip-permissions"` in `mergeAdapterLaunch`. Re-run focused test → confirm GREEN.
  - **REFACTOR:** Keep error messages specific and preserve `runner.env` precedence over provider env with zero secret values in error messages.
  - Files: `supervisor/src/runner-provisioner.ts`, `supervisor/src/__tests__/runner-provisioner.test.ts`.
  - Logging requirements: callers log `{ runnerId, adapter, providerKind, permissionPolicy, argCount }` at `INFO`/`DEBUG` (never resolved env values); refused launches raise `SupervisorError("EXECUTOR_UNAVAILABLE")` with safe details.

- [ ] **Task 10: TDD — Wire `agy` diagnostics, ambient env allow-list, and Stage C/D skill-home boundary.** (depends on 6) _(Satisfies FR-2, FR-6, FR-8, NFR-1, AC-4, AC-8)_
  - **RED:** Extend `supervisor/src/__tests__/diagnostics-route.integration.test.ts` (assert `/diagnostics` includes `agy` with `source: "path" | "override"`, `version` from `--version`, `available: false` on version-probe non-zero exit / timeout / smoke `error`, and zero env secret leakage) and `supervisor/src/__tests__/package-skill-home.integration.test.ts` (assert Task 1's verified `agy` relocation contract OR explicit `SupervisorError("PRECONDITION", "Unsupported adapter skill discovery")`). Run `pnpm --filter @maister/supervisor exec vitest run --project integration src/__tests__/diagnostics-route.integration.test.ts src/__tests__/package-skill-home.integration.test.ts` → confirm RED.
  - **GREEN:** Refactor `versionProbeArgs(runtime)` in `supervisor/src/http-api.ts` to read `runtime.versionProbeArgs` directly from `AdapterRuntime` (Open/Closed); update `supervisor/src/workspace-adapter-environment.ts` with any verified `agy` ambient vars; update `supervisor/src/package-skill-home.ts` per Task 1 spike outcome. Re-run focused integration tests → confirm GREEN.
  - **REFACTOR:** Verify `http-api.ts` rejects `claudePermissions` / `claudeSubagent` on `agy` (existing `addressedClaude` guard) without duplicate logic.
  - Files: `supervisor/src/http-api.ts`, `supervisor/src/workspace-adapter-environment.ts`, `supervisor/src/package-skill-home.ts`, `supervisor/src/__tests__/diagnostics-route.integration.test.ts`, `supervisor/src/__tests__/package-skill-home.integration.test.ts`.
  - Logging requirements: `DEBUG` on adapter diagnostics probe start/end with `{ adapter, source, available, version }`; `WARN` on version probe failure/timeout with `{ adapter, command, exitCode, stderrTail }` and zero env leakage.

- [ ] **Task 11: TDD — Extend `smoke:acp` script for `agy` and verify negative edge cases.** (depends on 9, 10) _(Satisfies FR-5, FR-6, AC-3, AC-6)_
  - **RED:** Extend `supervisor/src/__tests__/smoke-acp-adapter-script.test.ts` with targeted cases for `agy`: default adapter list includes `"agy"`, missing `agy` binary yields `status: "skipped"` (no throw), `--read-only-session` and `--capability-enforcement` probe flows persist v2 cache entries, and `--runner` rejects `agy` with `permissionPolicy: "dangerously_skip_permissions"`. Run `pnpm --filter @maister/supervisor test:unit src/__tests__/smoke-acp-adapter-script.test.ts` → confirm RED.
  - **GREEN:** Add `"agy"` to the default adapter list in `supervisor/scripts/smoke-acp-adapter.ts` (`["gemini", "opencode", "mimo", "agy"]`), verify `runnerFor("agy")` produces `agent_native` + `default`, and confirm teardown runs on every exit path. Re-run focused test → confirm GREEN.
  - **REFACTOR:** Ensure default smoke adapter list is derived from `SMOKE_REQUIRED_ADAPTERS` (DRY) rather than duplicated manually.
  - Files: `supervisor/scripts/smoke-acp-adapter.ts`, `supervisor/src/__tests__/smoke-acp-adapter-script.test.ts`.
  - Logging requirements: `INFO` `{ adapter: "agy", binary, binarySource, protocolVersion, sessionId, steeringSupported }`; `WARN` `{ adapter: "agy", status, reason, stderrTail }` on skip/error; redact auth/env.

- [ ] **Task 12: TDD — Wire `agy` model catalog probe, override resolution, and model channel verification.** (depends on 9) _(Satisfies FR-7, NFR-2, AC-7)_
  - **RED:** Extend `supervisor/src/model-catalog/sources/acp-probe.integration.test.ts` (assert `agy` + `agent_native` honors `MAISTER_ADAPTER_BINARY_AGY`, discovers models, and escalates `SIGTERM → SIGKILL` on a hanging probe child) and `supervisor/src/__tests__/apply-model.test.ts` (assert `agy` honors its Task 1 `modelChannel` cleanly without failing runs). Run `pnpm --filter @maister/supervisor exec vitest run --project integration src/model-catalog/sources/acp-probe.integration.test.ts` and `pnpm --filter @maister/supervisor test:unit src/__tests__/apply-model.test.ts` → confirm RED.
  - **GREEN:** Add `agy: ["agent_native"]` to `PROVIDERS_BY_ADAPTER` in `supervisor/src/model-catalog/types.ts` (or derive from `ADAPTER_RUNTIMES`, DRY) and switch `acp-probe.ts` binary resolution to `resolveAdapterBinary({ adapter: draft.adapter, testOverride: opts.binaryOverride }).binary`. Re-run focused tests → confirm GREEN.
  - **REFACTOR:** Confirm `provider-api.ts` and `curated.ts` skip `agent_native` cleanly without touching unrelated adapters.
  - Files: `supervisor/src/model-catalog/types.ts`, `supervisor/src/model-catalog/sources/acp-probe.ts`, `supervisor/src/model-catalog/sources/acp-probe.integration.test.ts`, `supervisor/src/__tests__/apply-model.test.ts`.
  - Logging requirements: `INFO` `{ adapter: "agy", source: "acp_probe", status, count }` on probe completion; `WARN` with safe reason on timeout/skip/error; never log env values.
<!-- Commit checkpoint: Tasks 9-12 (Phase 2) -->

### Phase 3: TDD Web Runner Catalog, Spawn Intent, Capabilities, and UI

- [ ] **Task 13: TDD — Add `agy` preset, native default, setup hint, and readiness/form coverage.** (depends on 5) _(Satisfies FR-3, FR-4, FR-10, AC-10)_
  - **RED:** Extend `web/lib/acp-runners/__tests__/{presets,runner-form,readiness,readiness-summary,schema}.test.ts` (assert `agy-native` preset defaults to `permissionPolicy: "default"` and `provider: { kind: "agent_native" }`; runner form accepts both `"default"` and `"dangerously_skip_permissions"` for `agy` while rejecting non-`agent_native` providers; `reconcilePlatformRunners` maps `agy → agy-native`; readiness handles binary available/unavailable and smoke `error`). Run `pnpm --filter maister-web test:unit lib/acp-runners/__tests__/` → confirm RED.
  - **GREEN:** Add `agy-native` to `web/lib/acp-runners/presets.ts`, `agy: "agy-native"` + `"agy"` preference order to `web/lib/acp-runners/native-defaults.ts`, and `agy: "setupHint.agy"` to `web/lib/acp-runners/setup-hints.ts`. Re-run focused tests → confirm GREEN.
  - **REFACTOR:** Keep pure helpers log-free and confirm `adapterSetupHint("agy")` resolves cleanly without fallback branches.
  - Files: `web/lib/acp-runners/presets.ts`, `web/lib/acp-runners/native-defaults.ts`, `web/lib/acp-runners/setup-hints.ts`, `web/lib/acp-runners/__tests__/{presets,runner-form,readiness,readiness-summary,schema}.test.ts`.
  - Logging requirements: `/api/admin/acp-runners` create/patch/delete routes log `{ actorId, runnerId, adapter: "agy", providerKind, permissionPolicy, readinessStatus }` at `INFO` without env values.

- [ ] **Task 14: TDD — Refactor `spawn-intent.ts` to descriptor-driven dangerous policy & verify safety refusals.** (depends on 5) _(Satisfies FR-4, FR-5, NFR-1, AC-2, AC-3)_
  - **RED:** Extend `web/lib/acp-runners/__tests__/spawn-intent.test.ts` (assert `agy` + `default` produces no `preArgs`, `agy` + `dangerously_skip_permissions` appends `"--dangerously-skip-permissions"` once without duplicating if already in `base.preArgs`, and `providerFromSnapshot` defaults `agy` to `agent_native`), plus one targeted `agy` + `dangerously_skip_permissions` refusal case each in `web/lib/acp-runners/__tests__/resolve-agent.test.ts` (read-only workspace) and `web/lib/flows/__tests__/enforcement-evidence.test.ts` (strict `tools`/`mcps`). Run `pnpm --filter maister-web test:unit lib/acp-runners/__tests__/spawn-intent.test.ts lib/acp-runners/__tests__/resolve-agent.test.ts lib/flows/__tests__/enforcement-evidence.test.ts` → confirm RED.
  - **GREEN:** Refactor `mergeRunnerAdapterLaunch` in `web/lib/acp-runners/spawn-intent.ts` to check `permissionPoliciesForAdapter(snapshot.adapter as AdapterId).includes("dangerously_skip_permissions")` and push `"--dangerously-skip-permissions"` only if not already in `preArgs`. Re-run focused tests → confirm GREEN.
  - **REFACTOR:** Confirm `web/lib/librarian/settings-view.ts` and `web/lib/agents/company-flow-session-context.ts` already refuse `agy` (`dangerously_skip_permissions` / non-Librarian adapter) without redundant special-casing.
  - Files: `web/lib/acp-runners/spawn-intent.ts`, `web/lib/acp-runners/__tests__/spawn-intent.test.ts`, `web/lib/acp-runners/__tests__/resolve-agent.test.ts`, `web/lib/flows/__tests__/enforcement-evidence.test.ts`.
  - Logging requirements: launch callers log `{ runId, runnerId, adapter: "agy", providerKind: "agent_native", permissionPolicy }` at `DEBUG` without raw `env`.

- [ ] **Task 15: TDD — Enable `.agents/skills` leased materialization with repo-tracked preservation for `agy`.** (depends on 5) _(Satisfies FR-8, AC-8)_
  - **RED:** Extend `web/lib/capabilities/__tests__/adapter-home.test.ts` (add `"agy"` to the adapter matrix; add an explicit edge-case test where `<worktree>/.agents/skills/preexisting-repo-skill/SKILL.md` already exists before materialization — assert MAIster copies leased bundle skills beside it, does NOT overwrite or `.git/info/exclude` the pre-existing skill, and on `releaseAgentMaterialization` deletes ONLY the leased skill while keeping `preexisting-repo-skill` intact) and `web/lib/capabilities/__tests__/token-normalizer.test.ts` (assert `@skill:<slug>` → `/<slug>` and subagents unsupported for `agy`). Run `pnpm --filter maister-web test:unit lib/capabilities/__tests__/adapter-home.test.ts lib/capabilities/__tests__/token-normalizer.test.ts` → confirm RED.
  - **GREEN:** Add `".agents/skills"` to `ALLOWED_ROOTS` in `web/lib/agents/materialization-manifest.ts` and verify `web/lib/capabilities/adapter-home.ts` handles `agy` cleanly through the existing `cwd-dir` path. Re-run focused tests → confirm GREEN.
  - **REFACTOR:** Confirm `resolver-materialize.test.ts`, `agent-map.test.ts`, and `project-catalog.test.ts` stay green with zero duplicated helpers.
  - Files: `web/lib/agents/materialization-manifest.ts`, `web/lib/capabilities/adapter-home.ts` (if adjustment needed), `web/lib/capabilities/__tests__/{adapter-home,token-normalizer}.test.ts`.
  - Logging requirements: `adapter-home.ts` logs `{ agent: "agy", worktreePath, runId, skillCount, subagentCount: 0 }` at `DEBUG` and lease activation/release counts at `DEBUG`/`INFO`.

- [ ] **Task 16: TDD — Update Web MCP tests, model-suggestions route, UI surfaces, E2E seeds, and EN/RU i18n.** (depends on 13) _(Satisfies FR-10, NFR-1, AC-10)_
  - **RED:** Update `web/lib/mcp/__tests__/mcp-form.test.ts` (L233 6-adapter default), `web/lib/mcp/__tests__/projection.test.ts`, `web/lib/mcp/__tests__/readiness.test.ts`, `web/app/api/admin/acp-runners/model-suggestions/__tests__/route.test.ts`, `web/components/settings/__tests__/use-model-suggestions.test.ts`, and `web/lib/__tests__/supervisor-client.test.ts` to include `"agy"`. Run `pnpm --filter maister-web test:unit lib/mcp/__tests__/ app/api/admin/acp-runners/model-suggestions/__tests__/route.test.ts components/settings/__tests__/use-model-suggestions.test.ts lib/__tests__/supervisor-client.test.ts` → confirm RED where expectations/maps need updating.
  - **GREEN:**
    - Add `"agy"` entries to exhaustive UI records: `web/components/board/flight-card.tsx` (`AGENT_PILL`), `web/components/board/panels/activity-panel.tsx` (`AVA`, `avaInitials`), `web/components/board/task-enforcement-refusal-notice.tsx` (`AGENT_LABELS`), `web/components/inbox/hitl-card.tsx` (`AVATAR`, `avatarInitials`).
    - Add `settings.setupHint.agy` to both `web/messages/en.json` and `web/messages/ru.json` (explaining `agy` install, `agy acp --login`, `MAISTER_ADAPTER_BINARY_AGY`, and `smoke:acp agy`).
    - Update `web/e2e/_seed/seed-e2e.ts` (`SeedAdapterId` derived from `AdapterId`), `web/e2e/studio-local-edit.spec.ts` (L1305), and `web/lib/__tests__/runner-fixtures.ts`.
    - Re-run focused unit tests + `pnpm --filter maister-web typecheck` → confirm GREEN.
  - **REFACTOR:** Confirm `web/i18n/client-namespaces.ts` requires no expansion and no client component introduces dynamic `useTranslations` keys.
  - Files: listed component, i18n, E2E seed/spec, and test files.
  - Logging requirements: UI components log no secrets; server route logs structured validation/mutation events without env values.
<!-- Commit checkpoint: Tasks 13-16 (Phase 3) -->

### Phase 4: Cross-Boundary Verification, Full Suites, and Live Host Qualification

- [ ] **Task 17: Add `agy` ACP compatibility integration suite and verify secret redaction.** (depends on 9, 10, 11, 12) _(Satisfies FR-5, FR-6, NFR-3, AC-5)_
  - Extend `supervisor/src/__tests__/adapter-compatibility.integration.test.ts` and `supervisor/src/__tests__/lifecycle.integration.test.ts` with one focused `agy` compatibility slice proving: `initialize` (no-FS, no compaction), `newSession` (`mcpServers` forwarded), `requestPermission` (read-only & capability-guard probes), `default` vs `dangerously_skip_permissions` spawned argv, unsupported-resume `CHECKPOINT` refusal vs advertised `session/resume`, and structured logs containing `adapter: "agy"` with zero sentinel secret strings.
  - Run focused collector: `pnpm --filter @maister/supervisor exec vitest run --project integration src/__tests__/adapter-compatibility.integration.test.ts src/__tests__/lifecycle.integration.test.ts`.
  - Files: `supervisor/src/__tests__/adapter-compatibility.integration.test.ts`, `supervisor/src/__tests__/lifecycle.integration.test.ts`.
  - Logging requirements: assert structured logs/events include `adapter: "agy"` and exclude sentinel secret tokens.

- [ ] **Task 18: Execute live `agy` host smoke and run full code validation suites.** (depends on 7, 8, 13, 14, 15, 16, 17) _(Satisfies NFR-5, AC-11, AC-12)_
  - Run live host smoke outside sandbox (if host access to `~/.gemini/antigravity-cli` is permitted):
    - `pnpm --filter @maister/supervisor smoke:acp agy`
    - Optionally `--read-only-session` and `--capability-enforcement` probes if signed in.
    - Record exact redacted evidence (or explicit auth blocker) in `docs/spikes/2026-12-06-acp-agy-adapter.md`.
  - Run full code/contract validation gates from this checkout:
    - `pnpm validate:adapter-mirrors`
    - `pnpm validate:contracts`
    - `pnpm runtime:check` and `pnpm test:runtime`
    - `pnpm --filter @maister/supervisor lint`, `pnpm --filter @maister/supervisor typecheck`, `pnpm --filter @maister/supervisor test:unit`, `pnpm --filter @maister/supervisor test:integration`
    - `pnpm --filter maister-web lint`, `pnpm --filter maister-web typecheck`, `pnpm --filter maister-web test:unit`, `pnpm --filter maister-web test:integration`, `pnpm --filter maister-web build`
  - Files: `docs/spikes/2026-12-06-acp-agy-adapter.md` (append live qualification evidence).
  - Logging requirements: record exact command, lane, exit status, and redact host account/auth identifiers.
<!-- Commit checkpoint: Tasks 17-18 (Phase 4) -->

### Phase 5: Operator Docs, Bilingual Public `site-docs/`, and Final CI Gate

- [ ] **Task 19: Publish operator docs, deployment templates, bilingual `site-docs/`, and pass full docs CI gates.** (depends on 18) _(Satisfies FR-8, FR-10, NFR-4, NFR-5, AC-1, AC-11)_
  - Update engineering & operator docs: `docs/supervisor.md`, `docs/configuration.md`, `docs/getting-started.md`, `docs/deployment.md`, `README.md`, `AGENTS.md` (add `agy` to `/<skill>` rendering list).
  - Add `MAISTER_ADAPTER_BINARY_AGY` example/comment to `supervisor/.env.sample` and add `agy` to `report_agents()` in `scripts/quickstart.sh`.
  - Update bilingual public `site-docs/` pairs together per `site-docs/AGENTS.md`:
    - `site-docs/administration/runners-and-models.md` & `site-docs/ru/administration/runners-and-models.md`
    - `site-docs/reference/agent-runtimes.md` & `site-docs/ru/reference/agent-runtimes.md`
    - `site-docs/quickstart.md` & `site-docs/ru/quickstart.md`
    - `site-docs/guides/solo-workflow-and-scratch-runs.md` & `site-docs/ru/guides/solo-workflow-and-scratch-runs.md`
  - Run final mandatory docs, ERD, and contract CI gates:
    - `pnpm --filter maister-web db:erd --check`
    - `pnpm validate:contracts`
    - `pnpm validate:docs:all`
    - `pnpm site-docs:validate`
    - `pnpm --filter @maister/site-docs links`
  - Files: listed docs, `supervisor/.env.sample`, `scripts/quickstart.sh`, and `site-docs/` EN/RU pages.
  - Logging requirements: operator troubleshooting snippets contain zero raw tokens or secrets; verify zero broken links, ERD parity, ADR anchor bijection, and OpenAPI/AsyncAPI validity.
<!-- Commit checkpoint: Task 19 (Phase 5) -->

## Risks and Guardrails

- **Duplicate `--dangerously-skip-permissions` flag:** Both `web/lib/acp-runners/spawn-intent.ts` and `supervisor/src/runner-provisioner.ts` inject this flag. Deduplicate in both layers and assert exact argv (`["acp"]` for `default`, `["acp", "--dangerously-skip-permissions"]` for `dangerously_skip_permissions`).
- **Pre-existing `.agents/skills/` in repositories:** Repositories (including MAIster itself) track `.agents/skills/` in git. Leased materialization MUST preserve existing tracked entries, exclude only leased paths via `.git/info/exclude`, and remove only leased paths on release (tested explicitly in Task 15).
- **Native `~/.gemini/antigravity-cli` login & Stage C/D addressed hosts:** Never blindly redirect `HOME` or `--gemini-dir` in a way that breaks Google CLI credentials. Lock the exact relocation contract from Task 1 spike evidence or enforce the `PRECONDITION` boundary in `package-skill-home.ts`.
- **Unverified ACP protocol nuances:** `agy acp` model selection (`configOptions` vs advisory), `session/resume`, MCP `sse`/`http` transport acceptance, and `requestPermission` tool identity are unknown until Task 1's live probe. Keep conservative gates until live evidence proves each capability.
- **Mirror & migration ordering drift:** Keep `ADAPTER_IDS` (`web`) and `EXECUTOR_AGENTS`/`ADAPTER_RUNTIMES` (`supervisor`) in identical order (`pnpm validate:adapter-mirrors`), and re-verify migration `0484` index/timestamp monotonicity if rebased before merge.
