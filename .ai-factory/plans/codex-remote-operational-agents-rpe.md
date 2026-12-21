# Implementation Plan: Remote Operational Agent Execution

Branch: codex/remote-operational-agents-rpe
Created: 2026-12-18
Refined: 2026-12-19 (SDD + TDD adversarial refinement against `master` `13e11e1c7`)
Base: `master` (`origin/master`, `origin/HEAD`) at `13e11e1c70b4c75deaf0e735449ee884d754d476` (Merge PR #77: `feat(execution-host): remote project execution and Scratch input delivery`, parents `bdeda087e` and `aaf7e39da`, 2026-12-18)
Engine version: `MAISTER_ENGINE_VERSION = "3.17.0"` (`web/lib/flows/engine-version.ts:110`)
Latest DB migrations at base: main journal `idx 525` (`0525_remote_project_guard_parity`, `when=1797587601583`, 522 entries with 4 historical `idx` gaps `[64, 69, 74, 75]`; next `idx 526` / `0526_*`); brain journal `idx 18` (`0019_knowledge_persistence_guards`, `when=1796981518500`, untouched by this plan); supervisor SQLite `HOST_STATE_SCHEMA_VERSION = 29` (`supervisor/src/host-state.ts:141`; next `v30`).
Latest ADR at base: `ADR-246` (`docs/decisions/adr-246.md`; next `ADR-247`).
Historical plan reconciled: `/Users/kaa/.codex/worktrees/e3ee/mAIster/.ai-factory/plans/feature-remote-operational-agents.md` (untracked on `feature/remote-operational-agents` at `38a310dd2a56ee7d6ab4119afa07c073b20c91e0`, preserved unchanged).
Status: **Planning only.** All implementation tasks (`T01`–`T45`), RED witnesses, commit checkpoints (`C0`–`C7`), phase reviews (`Gate 0`–`Gate 7`), and qualification runs remain open.

> **Path shorthand used in dense tables:** `W/` = `web/lib/`, `E/` = `web/lib/execution-host/`, `S/` = `supervisor/src/`, `R/` = `runtime/`, `API/` = `web/app/api/`, `SA/` = `docs/system-analytics/`, `CAN/` = `web/lib/db/canonical/`.

---

## Settings

- Methodology: **Specification-Driven Development (SDD)** — freeze `ADR-247`, 3 R5/R5a system analytics documents (`ROI-01..12` + `EDGE-ROI-01..08`, `ROE-01..12` + `EDGE-ROE-01..08`, `ROC-01..10` + `EDGE-ROC-01..06` = **56 requirements**), bidirectional traceability matrix, OpenAPI/AsyncAPI/JSON-schema/MCP/wire contracts, error taxonomy, and upfront additive PostgreSQL (`OA`/`OD`/`OC`) + canonical SQL + SQLite (`v30`/`v31`) DDL as `Designed` before Phase 1 production code.
- Testing: **TDD-first (`RED → GREEN → REFACTOR`)** — every behavioral change starts with the owning failing test from the Deduplicated Test Ownership Matrix (§9B), verified to fail for the **exact expected spec violation** before writing production code, followed by minimal spec-compliant implementation and SOLID/KISS/DRY refactoring. Integration-first with real PostgreSQL, SQLite, Git repositories, supervisor/connector processes, and Playwright browsers; minimum overlap; **zero trivial tests**, zero mocked-out DB/Git/transport substitutes for persistence or wire behavior, and zero synthetic-receipt shortcuts.
- Architecture & Code Quality: Strict adherence to **SOLID, KISS, DRY, YAGNI**, and MAIster project rules (`.ai-factory/rules/{base,backend,database,frontend}.md`, `CLAUDE.md`, `web/CLAUDE.md`, `docs/CLAUDE.md`).
- Logging: Verbose structured Pino (`level: process.env.LOG_LEVEL ?? "info"`), strictly redacted (zero secrets, bearer tokens, PII, raw URLs, host filesystem paths, prompts, file contents, config bodies, or unredacted `err.message`/stacks); canary-redaction assertions mandatory.
- Docs: Mandatory engineering specifications under `docs/` and paired bilingual EN/RU user/operator guides under `site-docs/` and `site-docs/ru/` routed through `$aif-docs` before enabling each independently releasable slice.
- Constraints: Planning only — no code edits, qualification execution, `pnpm install`, branch merges, pushes, or external infrastructure changes occur during planning. Preserve the primary supervisor and ordinary single-host installations. Do not merge or require `feature/isolated-execution-host`.

---

## Roadmap Linkage

Milestone: "[Connect developer execution hosts to an existing Web instance (Stage D)](../ROADMAP.md)"
Rationale: Authorized enrolled supervisors connected over outbound WSS or HTTPS polling must execute operational agents — including integrity verification, human-in-the-loop continuation, qualification, and retained disposal — without Web filesystem access or PostgreSQL connectivity.

Milestone: "[Run board tasks on a selected supervisor (Stage C)](../ROADMAP.md)"
Rationale: Configured trusted direct execution hosts share the same host-owned workspace, integrity, and disposition protocol and feed independently placed downstream Flow runs.

*Neither milestone closes on the strength of this plan alone (RPE physical/installed Gate 8 and Stage D traceability rows remain tracked separately). R2 strong workload isolation/credential broker, R6 granular quotas, and R7 continuous daemon agents stay separate. No roadmap edits are made during planning.*

---

## 1. Product Objective, Boundaries & Release Slices

### Primary acceptance outcome
Host A runs Web, PostgreSQL, the package catalog, and the primary supervisor. Host A holds no checkout of the target project, no project development tools, no workload credentials, and no access to Host B's filesystem. Host B is an enrolled (or trusted direct) remote supervisor authorized for the target project, repository, and required ACP runner; Host B cannot reach PostgreSQL directly.

An operational agent such as `core:triager` executes entirely on Host B (receiving a pinned read-only checkout, task context, rules, memory, packaged skills, attachments, Flow/runner catalog, and scoped platform MCP facade), may pause for user clarification via `ask_human`, resumes the **same** operational Run on Host B after the user responds, passes supervisor-owned operational integrity verification after positive physical quiescence, publishes its validated qualification assessment exactly once, and lets existing task admission launch the resulting Flow with independent placement on Host B or another eligible Host C.

### Architectural invariants
- **Web owns** governance, principals, RBAC, company/project authorization, scheduling, shared capacity accounting, PostgreSQL state, immutable launch/input intents, event projection, SSE replay, and business result acceptance.
- **Supervisors own** Git operations, workspace preparation, ACP subprocesses, MCP subprocesses, local/host credentials, runtime data, private integrity snapshots/evidence, and physical cleanup.
- **Strictly forbidden:** shared Web/supervisor filesystem; project checkout on Web; Web access to remote filesystem paths; PostgreSQL connectivity from supervisors; replication of workload credentials to Web; proxying workload execution through the primary supervisor; a second scheduler, task queue, generalized tool scheduler, per-node capacity model, live process migration, or agent-name-specific execution routing.
- **Heterogeneous hosts:** different supervisors provide different tools, runners, repository access, OS sandboxes (`sandbox-exec` on macOS, `bwrap` on Linux), and capabilities. Explicitly pinned executions are never silently rerouted. Once physical execution starts, continuation and reconciliation stay pinned to the recorded host/store.

### Independently releasable slices
Apply each slice's relevant recovery, compatibility, UX, documentation, and qualification gates before enabling it. Any unqualified profile remains explicitly refused.

| Slice | Phases / Tasks | Scope | Independently releasable? |
| --- | --- | --- | --- |
| **S0 — Dormant protocol & integrity core** | Phase 0–1 (`T01`–`T12`) | Frozen `ADR-247` + 56-req SDD contracts, extracted integrity core, SQLite `v30` private store, `workspace.integrity.v1` wire protocol across direct/WSS/HTTPS, migration `OA` (`0526`), canonical observation projection. | Shipped **dormant** (no remote operational admission enabled). |
| **S1 — Repository-free project operational agents** | Phase 2 (`T13`–`T20`) | Project `kind: operational`, `mode: session`, `workspace: none`, `emptyDirectory` (decoupled from Git readiness), single-turn verified execution (HITL stays closed until `T23`–`T24`), `diagnostic_archive` preservation + `runtime-object-projector` + migration `OD` (`0527`), retained cleanup, minimal EN/RU UX. | **Yes** — once `T20` + slice subset of `T38`–`T41` pass. |
| **S2 — Pinned `repo_read` & Triager** | Phase 3 (`T21`–`T26`) | Explicit-ref `repo_read` (`task_target`), `readOnlyCheckout` confinement, full `ask_human` checkpoint/resume on original host, `core:triager` 15-step lifecycle, B→B and B→C independent downstream Flow launch, `fresh_qualification` retry. | **Yes** — independently deliverable from P4 Intake/worktree and P5 company. |
| **S3 — Operational worktrees, contexts, origins & Intake** | Phase 4 (`T27`–`T31`) | Dedicated host-private operational worktree branch (`workspace.prepare.branch.v1`), derived `workspace_ref` + ratified no-ref `repo_read` gate, context repositories, all launch origins & v2 task-launch bridging, specialist replacement retries, `core:github-intake-gh` and `core:github-intake-mcp`. | **Yes** — each Intake variant qualified independently. |
| **S4 — Company operational agents & specialists** | Phase 5 (`T32`–`T37`) | Explicit company-to-host grants & migration `OC` (`0528`, nullable `workspaces.project_id` + `workspaces.company_id`), SQLite `v31` company bindings, repository-free company specialists & coordinator Flows (`runner-graph.ts`, zero synthetic projects), stand-connector routing separation, company HITL/media & cleanup, `stand-operations` qualification. | **Yes** — no project slice depends on S4. |
| **S5 — Full recovery, compatibility, docs & physical sign-off** | Phase 6–7 (`T38`–`T45`) | Combined cross-profile recovery, mixed-version & populated upgrades, full EN/RU UI, deploy packaging, full `$aif-docs` checkpoint, CI lane registration, installed-artifact/replica scripts, live adapter E2E, and physical 2-host (+ optional 3rd-host) qualification. | Required before claiming full multi-profile / production physical support. |

---

## 2. Verified Baseline & Evidence Status Taxonomy

All findings below are established by static inspection of source, schemas, canonical SQL, contracts, package catalogs, and git metadata on 2026-12-18 / 2026-12-19. **No tests, builds, or qualification commands were executed during planning.**

### Status distinction across the repository

| Category | Verified state on 2026-12-19 | Exact revision / evidence |
| --- | --- | --- |
| **Merged `master`** | `HEAD`, `master`, `origin/master`, `origin/HEAD` identical. Includes PR #77 (RPE + Scratch Run input delivery). | `13e11e1c70b4c75deaf0e735449ee884d754d476` (`Merge: bdeda087e aaf7e39da`) |
| **Scratch Run input delivery** | **Implemented & integrated** into PR #77 via `d564b9c72` (raw local tip `f04cb9d73` is not a direct ancestor of `13e11e1c7`). Traceability: **22/22 `Implemented`**. `ADR-245` records final-SHA Phase 2/3/5 independent re-review and T33–T36 qualification as pending. | `docs/decisions/adr-245.md`, `SA/scratch-input-delivery-traceability.md`, migrations `0506`, `0507`, `0509`, `0520`, `0523` |
| **Remote Project Execution (RPE)** | **Merged (partially qualified)**. 53/56 plan tasks checked. Traceability: **50/60 `Implemented`**, **10 `Planned`** (`RPS-12`, `EDGE-RPS-01`, `RPW-04`–`RPW-07`, `RPW-12`, `EDGE-RPW-03`, `EDGE-RPW-04`, `EDGE-RPW-08`) awaiting T49, T52, T53, and Gate 8. | `docs/decisions/adr-246.md`, `SA/remote-project-execution-traceability.md`, migrations `0508`, `0510`–`0519`, `0521`, `0522`, `0524`, `0525` |
| **Stage D traceability** | 27 rows total: **12 `Implemented`**, **15 `Planned`**. | `SA/execution-host-stage-d-traceability.md` |
| **Existing operational agents (local)** | `operational-agents-traceability.md`: **34/34 `Implemented`** (local only). `agent-activity-traceability.md`: **39/39 `Implemented`**. | `SA/operational-agents-traceability.md` |
| **Unmerged: historical operational plan** | Clean tracked tree at `38a310dd2a56ee7d6ab4119afa07c073b20c91e0` + untracked `.ai-factory/plans/feature-remote-operational-agents.md` in `/Users/kaa/.codex/worktrees/e3ee/mAIster`. **Preserved unchanged.** | Branch `feature/remote-operational-agents` |
| **Unmerged: execution isolation (paused)** | Clean worktree at `/Users/kaa/.codex/worktrees/b0ba/mAIster`, `4c52f6b4fc59b315366dc8035225a120cd465a18`. **Not a prerequisite; not merged.** `S/host-state.ts:1269-1308` explicitly rejects its legacy pilot tables (`operation_*`, `session_isolation_scopes`, `workspace_root_identities`). | Branch `feature/isolated-execution-host` |
| **Planning worktree** | `/Users/kaa/.gemini/antigravity/worktrees/mAIster/remote_operational_agents_plan`. Prior branch `remote_operational_agents_plan` untouched at `13e11e1c7`. Active branch: `codex/remote-operational-agents-rpe`. | `.ai-factory/plans/codex-remote-operational-agents-rpe.md` |
| **Design proposals / this plan** | All new contracts (`ADR-247`, `ROI-*`, `ROE-*`, `ROC-*`, `OA`/`OD`/`OC`, SQLite `v30`/`v31`, `workspace.integrity.v1`) are **Designed** proposals until implemented and green. | This plan |
| **Local / CI / physical qualification** | For remote operational agents: **0/27 executed**. Never conflate unit/mock tests, single-host multi-process tests, fixture-adapter Stage D runs, hosted CI, live-provider E2E, and physical multi-machine evidence. | See §11 & `T42`–`T45` |

### Verified packaged operational workloads (`~/Work/dev/github/maister-plugins`)
Clean local `main` at `fbcf3fe2252b50aff8e18b00d648315aa2ceaf1a`. Diff `core/v1.6.0..HEAD` on `packages/core` and `packages/stand-operations` is empty.

| Package / Agent | Verified tag / SHA | `engine_min` | Key declarations | Notable caveats for this plan |
| --- | --- | --- | --- | --- |
| `core/v1.3.0` (`maister.yaml` root dogfood pin) | `0bab5fa5bd41ff825e160ed5a998412c2537c29e` | older | **No `kind: operational`** (defaults to `code_delivery`), `workspace: none`, `reTriggerMode: 'triage'` (stateless fresh run on answer). | **Do not assume `maister.yaml`'s pinned `core/v1.3.0` is operational!** Preserve its immutable historical `code_delivery` semantics; qualify Triager with `core/v1.6.0` (or later). |
| `core:triager` | `core/v1.6.0` (`684fff5c7c74e8e2c1258e2fb17f84c7c7d0e958`) | `3.10.0` | `kind: operational`, `completion.contract: operational_v1`, `task_qualification: { contract: v1, role: qualifier }`, `workspace: repo_read`, `workspace_ref: task_target`, `mode: session`, `risk_tier: read_only`, triggers `[domain_event, manual]`, events `[task.created, task.triage_requeued]`, `ask_human` with `reTriggerMode: 'agent'`, defaults `auto_enqueue: "off"`, `detect_duplicates: true`, `intake_mode: "clarify"`, `max_clarification_rounds: 3`, `auto_enqueue_confidence: 0.8`. | Loads packaged `task-qualification` skill. Submits `triage_set` with `requestKey`, `expectedInputRevision`, `expectedQualificationRevision`, `qualification`, plus routing (`flowId`, `runnerId`, `baseBranch`, `enqueue`); must NOT mix with `flag`/`targetBranch`/`promotionMode`. Emits 202 candidate `qualificationId` as confirmed `other` reference. |
| `core:github-intake-gh` | `core/v1.6.0` (`684fff5c...`) | `3.10.0` | `kind: operational`, `operational_v1`, `task_qualification: { v1, role: intake }`, `workspace: worktree`, `mode: session`, `risk_tier: standard`, `platform_mcp: true`, triggers `[manual, cron]`, config `github_repository`, `batch_size: 20`, `import_created_since`. | Requires authenticated host `gh` CLI (preflight `gh --version`, `gh auth status`, `gh api user`). Uses `worktree` solely because `none`/`repo_read` deny shell; must leave files & Git unchanged. Loads `github-issue-intake` + `task-qualification` skills. |
| `core:github-intake-mcp` | `core/v1.6.0` (`684fff5c...`) | `3.10.0` | Same contract/workspace/triggers as `gh` variant, plus `capability_profile.mcps: [github-intake]`. | Requires trusted project-bound `github-intake` MCP (`get_me`, `list_issues`, `search_issues`, `issue_read`, `add_issue_comment`). No `gh` fallback. Uses `worktree` to avoid session-wide read-only permission gate blocking external MCP writes. |
| `stand-operations:diagnostic` | `stand-operations/v0.1.0` (`084f68a587a91befd31f94c1ce7759e6b31d265a`) | `3.12.0` | `kind: operational`, `completion.contract: operational_evidence_v2`, `workspace: none`, `mode: session`, `triggers: [manual, flow]`, `risk_tier: read_only`, `platform_mcp: true`, `memory: none`, `specialist.targetClasses: [stand]`. | Company specialist; emits `evidence_findings_v1` inside `operational_evidence_v2`; `operationIds`/`verificationIds` stay empty. |
| `stand-operations:inspector` | `stand-operations/v0.1.0` (`084f68a5...`) | `3.12.0` | `kind: operational`, `operational_evidence_v2`, `workspace: none`, `mode: session`, `triggers: [cron]`, `risk_tier: read_only`, `platform_mcp: true`, `memory: none`, `specialist.targetClasses: [stand]`. | Creates one idempotent `inspect` stand operation via `stand_operation_create` + `stand_operation_verify`; never restarts. |
| `stand-operations:coordinator` + `stand-maintenance` Flow | `stand-operations/v0.1.0` (`084f68a5...`) | `3.12.0` | Coordinator declares `flow: stand-maintenance` (`run_kind = 'flow'`, `agent_kind IS NULL`), `workspace: none`, `risk_tier: standard`, `triggers: [manual, cron, domain_event, webhook, flow]`. Flow `execution: { workspace: none, completion: result }`, exports `operational_evidence_v2`. | Nodes: `coordinate` (orchestrator, delegates `diagnose-stand` → `stand-operations:diagnostic`, may call `assignment_question_ask`) → `authorize` (human) → `execute` (`ai_coding`, calls `stand_operation_dispatch` after separate operation approval + `stand_operation_verify`) / `declined`. |

---

## 3. Reusable Infrastructure from RPE & Scratch + Historical Plan Reconciliation

### A. Infrastructure already merged in PR #77 (reuse directly — do not rebuild)

| Capability | Merged modules / migrations / wire ops | Operational-agent reuse |
| --- | --- | --- |
| Checkout-free remote project registration | `0513_remote_project_source`, `W/project-source.ts`, `W/project-registration-intent.ts`, `W/remote-registration.ts`, `API/projects/route.ts` (`mode: "remote"`), `E/project-operations.ts`, `S/registration-inspection.ts`, `S/managed-project-checkout.ts` | Nullable `projects.repo_path`, `source_kind = 'remote'`, `source_locator_digest`, owner consent, and binding handoff already exist. |
| Host-owned workspace preparation & materialization | `E/workspace-preparation.ts`, `E/workspace-prepare-delivery.ts`, `E/workspace-input-capture.ts`, `S/prepare-owned-workspace.ts`, `S/workspace-input-materialization.ts`, `S/workspace-context-inputs.ts`, `S/package-skill-home.ts` | Reuses `emptyDirectory`, `readOnlyCheckout`, `ownWorktree`, `workspace_input_captures` (64 MiB / 255 files), `addressedPackageSkills`, and in-memory `addressedClaudeSettings` + `mcpServers`. |
| **Physical separation on supervisor** | `S/workspace-input-materialization.ts:533-699`, `S/http-api.ts:3646-3895`, `S/acp-client.ts:1224-1239`, `S/package-skill-home.ts` | **Zero supervisor writes occur inside `workspace.realPath`** during prepare (beyond `git worktree add` or empty dir), materialize, setup, or `createSession`. Inputs go to `{runDir}/inputs/{manifestDigest}/` (`0o444`/`0o555`), contexts to `{runDir}/context/{digest}/` (`& 0o555`), skill homes to `{runDir}/adapter-homes/{sha256}/`, settings/MCP in memory. |
| Supervisor-local `diagnostic` object sealing | `S/workspace-output-object.ts:14-100` (`sealWorkspaceOutput`), `S/runtime-objects.ts:540-900` | Reserves `kind: "diagnostic"`, `retentionClass: "run"` objects directly on supervisor and emits `runtime_object.available` into outbox. Needs only `objects`/`events` wiring into `preserveOwnedWorkspace` (`S/workspace-prepare-api.ts:1591`) + 5th branch in `E/events/runtime-object-projector.ts:339-450`. |
| Multi-window runtime objects (≤ 25 MiB) | `0506`, `0509`, `0514`, `0520`, `R/object-transfer-windows.ts`, `E/transports/{wss,https}-object-data.ts`, `S/connector/{object-data,window-uploads}.ts` | Up to 4 × 8 MiB windows, `Content-Digest` vs `Repr-Digest`, WSS + HTTPS poll, `multiWindowUploadV2`. Reused for package bundles, attachments, and `diagnostic_archive` readbacks. |
| Unified operation demand & capability decisions | `E/operation-demand.ts`, `E/capability-decision.ts`, `E/project-readiness-predicate.ts`, `R/structured-ask-capability.ts`, `R/execution-host-profile.ts`, `R/execution-host-operations.json` | Single 5-step Decision A evaluator, `capabilities.profile.v2` (`hostKey`, `bootId`, `storeId`), fail-closed `MAISTER_STRUCTURED_ASK_FILE_RUNNERS`, `MAX_HOST_OPERATIONS = 128` (81 workload / 87 hello currently used). |
| Retained workspace operations & positive disposal | `0510_retained_workspace_fences`, `0512_positive_workspace_disposal`, `E/workspace-retained-operation.ts`, `E/command-authority.ts`, `S/workspace-archive.ts`, `sendRetainedWorkspaceCommand` (`workspace.retained.v1`) | Outbound + direct `preserve`/`release`/`publish`/`sync`, monotone `retained_fence`, `archive` / `clean_verified` / `empty_verified` SQL receipts. |
| Addressed preparation stop | `0511_addressed_preparation_stop`, `E/workspace-stop.ts`, `CAN/guard_addressed_stop_{owner,before_execution}.sql`, `stopWorkspacePreparation` | Pre-execution stop fencing and `cleanupOnly: true` late receipt preservation. |
| Distributed MCP preparation & steering | `S/mcp-distribution.ts`, `S/mcp-workload.ts`, `POST /mcp/prepare` (`mcp.prepare.v1`), `session.steer.v1`, `MAISTER_MCP_ALLOWED_DIGESTS` | Integrity-checked npm MCP tarball unpacking (≤ 16 MiB archive / 64 MiB unpacked, no lifecycle scripts/deps). |
| Workspace-less repository reads & qualification | `S/repository-read.ts`, `S/repository-read-spool.ts`, `E/project-repository-view.ts`, `W/tasks/qualification-source.ts`, `W/tasks/human-assessment.ts` | `qualification-source.ts` and `human-assessment.ts` already call `observeRemoteRepositoryRevision` and `remoteDirectoryPage` when `repoPath === null`. |
| Host-scoped dependency setups & retry SQL | `0518`, `0519`, `CAN/project_{worktree,readonly,host}_retry_source.sql`, `CAN/project_host_preparation_source.sql`, `W/agents/retry-{snapshot,types}.ts` | `project_dependency_setup_receipts` is host+store scoped; retry SQL already delegates `host_owned` rows to `project_host_retry_source.sql`. |
| Retained operational runtime-object authority | `E/command-authority.ts:343-490`, `E/runtime-object-holds.ts`, `E/runtime-object-retention.ts` | Already allows released-assignment `runtime_object.reserve`/`upload` for operational `NeedsInputIdle` HITL uploads and `operational-diagnosis-*` objects while `operationalCleanup.state = 'preserving'` (including `isCompanyFlowResource`). |
| Process-group / Job Object retirement | `S/session-process-ownership.ts`, `S/session-process-gate.mjs`, `S/execution-fence.ts`, `S/windows-process-job.ts`, `R/process-group.ts`, `W/agents/execution-quiescence.ts` | Positive PGID absence (`ESRCH` / `ps`) and Windows Job Object token tracking + OS boot/PID namespace checks + `listSessionsForRun`. |
| Read-only checkout process wrapper | `S/workspace-read-only-process.ts` | macOS `sandbox-exec`, Linux `bwrap --ro-bind`, fail-closed on Windows or missing driver (`read_only_process_unavailable`). |
| Host-stamped run tokens & facade origin | `E/project-run-credentials.ts` (`stampRunHostGrant`), `W/agents/tokens.ts:358,640`, `W/agents/launch.ts:4993-5056`, `S/workspace-session-inputs.ts:31` | Project run tokens bind to `(host_id, project_id, grant_revision)`; `addressedToolsets` already allows `project-run` and `company`. |

### B. Reconciliation with historical plan (`feature-remote-operational-agents.md`, 60 tasks, base `38a310dd2`)

| Historical item | Disposition at `13e11e1c7` | New task(s) / rationale |
| --- | --- | --- |
| Migration `OR` + T25 (*Reach a checkout-free project*) | **OBSOLETE / MERGED** | Shipped in `0513_remote_project_source` + `remote-registration.ts`. Operational regression covered in `T21`. |
| Proposed `POST /v1/repositories/{id}/tree-metadata` (T2/T30) | **OBSOLETE ON OUTBOUND** | `POST /v1/repositories/:id/tree` + `remoteDirectoryPage` already shipped and wired into `human-assessment.ts:272`. Narrow gap: `local-direct.ts` lacks `listRepositoryTree` (`T21`). |
| Selected-endpoint recovery gate fix (T15) | **MERGED** | Already removed in `E/recovery.ts` and `E/workspace-input-authority.ts`. |
| T19 (*Retained transport & OD*) | **NARROWED** | Outbound `sendRetainedWorkspaceCommand` + `archive`/`clean_verified`/`empty_verified` shipped (`0510`, `0512`). `T17` adds `diagnostic_archive`, `sealWorkspaceOutput` + `runtime-object-projector` 5th branch, failed-prepare disposal branch, and `OD` (`0527`). |
| T49 (*Shared capability decisions*) & T50 (*Multi-window transfers*) | **MOSTLY MERGED** | `capability-decision.ts`, `capabilities.profile.v2`, `MAISTER_STRUCTURED_ASK_FILE_RUNNERS`, and `multiWindowUploadV2` shipped; reused in `T13`, `T20`, `T23`, `T24`, `T36`, `T38`. |
| T51–T52 (*Merge `feature/isolated-execution-host` & Darwin Seatbelt*) | **DEFERRED / REMOVED AS PREREQUISITE** | Prompt §14 forbids merging/requiring isolation branch. Replaced with explicit isolation/K8s integration seam contract (§6A.5) and audit in `T38`. |
| `supportsWorkspaceDemand` short-circuit | **OBSOLETE** | Removed in PR #77; replaced by `compileOperationDemand` / `evaluateOperationDemand`. |
| `guard_retained_workspace_publication` missing `workspace.preserve` | **MERGED** | `CAN/guard_retained_workspace_publication.sql:35` now checks `workspace.preserve`. `T17` adds explicit `agent_kind <> 'operational'` guard. |
| `project_{readonly,worktree}_retry_source.sql` local-only join | **PARTIALLY MERGED** | Delegates `host_owned` to `project_host_retry_source.sql`. Remaining gaps: pre-prepare failure SQL (`T10`), `local_direct` remote source (`T10`), and TS (`retry-preparation.ts:409`, `retry-guards.ts:177`, `retry.ts:851` → `T26`, `T30`). |
| `finalization.ts` `code_delivery` `preparedMode` & `checkRepoReadDirt` | **MERGED FOR `code_delivery`** | Still missing for `operational` (`finalization.ts:276,731-752`) → `T18`. |
| `mcp.prepare` / `prepareAssignedMcp` (T40) | **MERGED** | `mcp.prepare.v1` + `POST /mcp/prepare` shipped; `T31` adds operational required-MCP readiness probes and Intake reconciliation. |
| `guard_addressed_stop_owner` flow-only | **PARTIALLY MERGED** | Now allows `flow`, `scratch`, `agent(code_delivery)`; still excludes `agent(operational)` and company → `T10`, `T15`, `T32`. |
| `launch-worker.ts` lone `Pending` project agent | **STILL OPEN** | `readPoolWork` omits lone `Pending` project `agent` runs → `T14`. |
| Supervisor-side integrity (`T05`–`T12`) | **STILL OPEN** | Zero integrity code/tables exist in `runtime/` or `supervisor/` → `T05`–`T12`. |
| Remaining 60 tasks | **CONSOLIDATED & HARDENED** | Streamlined to **45 contiguous tasks (`T01`–`T45`, zero `XL` tasks)**, aligned to `ADR-247`, migrations `0526`–`0528`, SQLite `v30`–`v31`, 3 CI Web shards, and all 14 verified source-code audit findings. |

---

## 4. Remaining Operational-Specific Blockers (Verified at `13e11e1c7`)

| # | Exact location | Verified current behavior / defect | Owning task |
| --- | --- | --- | --- |
| B01 | `W/agents/launch.ts:1751-1753` | Unconditional `requireLocalProjectPath(ctx.project.repoPath, "agents/launch:operational")` before host selection. | `T13` |
| B02 | `W/agents/launch.ts:833, 1812, 1828` | `loadAddressedRunnerCatalog` and `interactiveProjectPlacementPolicy` gated strictly on `kind === "code_delivery"`. | `T13` |
| B03 | `W/agents/launch.ts:1803-1808` | `allowAutoPlacement` requires `trigger.source === "manual" && !taskId && !parentRunId && workspaceMode !== "shared" && !consensusAdmission`; blocks automated triggers/tasks from auto placement. | `T13`, `T29` |
| B04 | `W/agents/launch.ts:2077-2084, 5895-5902` | Hard `workspace_protocol_unsupported` refusal when `hostPreparesWorkspace` (admission) or `addressedWorkspace` (dispatch) and `agentKind === "operational"`. | `T14`, `T16`, `T22`, `T27` |
| B05 | `W/agents/launch.ts:1915-1918` | Qualifier `resolveBaseCommit` calls local `localRepoPath()` **before** host selection (`:2012-2071`). | `T21` |
| B06 | `W/agents/launch.ts:518-578`, `API/projects/[slug]/agents/[agentId]/launch/route.ts:28-36` | Neither `LaunchAgentRunInput` nor manual launch POST body accepts `placement` or forwards authenticated `userId` on ordinary operational launches. | `T13` |
| B07 | `W/agents/operational-integrity.ts:1-797` | Coupled to `"server-only"`, Web DB (`Pick<Db, "select">`), `readIntegrityCheckSettings`, `executeRepositoryGit`, and local `node:fs`. No `runtime/` or `supervisor/` copy. | `T05`, `T09` |
| B08 | `W/agents/operational-context.ts:48-112, 283`, `W/agents/launch.ts:2295` | `requireLocalProjectPath` runs at `:283` before checking stored `baseline.owner`. No-ref `repo_read` maps to `shared_repository`. **`operationalReferenceEvidence` (:73-101) treats `readOnlyCheckout` (`branch = resolvedBranchBase`, `baseCommit != null`) as an allocated branch (`refs/heads/main`)!** | `T10`, `T18`, `T21`, `T28` |
| B09 | `W/agents/finalization.ts:276, 731-752` | `:276` returns `"Done"` early for `operational` without validating `host_owned` `preparedMode`. `:731-752` unconditionally calls local `inspectOperationalRun`, swallowing `requireLocalProjectPath` throw into `indeterminate`. | `T18` |
| B10 | `W/agents/launch.ts:5098-5100`, `S/host-state.ts:2362-2377, 3048-3052` | **`pre_prompt` vs live `session_process_obligations`:** `assertOperationalDispatchIntegrity` runs AFTER `POST /sessions` has inserted a `phase = 'registered'` obligation; reusing `claimWorkspaceGitOperation` fails closed on every prompt! | `T09`, `T16` |
| B11 | `W/gc/operational-disposition.ts:390-413, 431-594`, `W/workbench-lifecycle/service.ts:1131-1134` | No `host_owned` path: reads local FS, runs `preserveOperationalEvidence` on Web, calls bare `releaseWorkspace` (`:594`, forbidden outbound), `:390` `openCommand` self-blocks on its own cleanup commands, and `lockAddressedDisposalRun` (`service.ts:1131`) throws `operational_delivery_forbidden` on operational runs. | `T17`, `T18` |
| B12 | `W/agents/retry-preparation.ts:251-254, 282-309, 409-412`, `retry-guards.ts:177`, `retry-ownership.ts:229`, `retry.ts:851-1034`, `CAN/project_host_{preparation,retry}_source.sql`, `CAN/guard_{project_specialist,company}_replacement_retry.sql`, `CAN/company_flow_retry_has_dispatch_witness.sql` | `fresh_qualification` calls local `resolveBaseCommit` (`:252`). Operational retries skip addressed runner catalog (`:282`, `:229`). `:409-412` rejects `HostPreparationSource`. `disposeClaim` (`:851`) is local FS. `project_host_retry_source` returns `NULL` on pre-prepare failure; `project_host_preparation_source` returns `NULL` for `local_direct` on `source_kind = 'remote'`; replacement guards don't fence unsettled `workspace.*`; `company_flow_retry_has_dispatch_witness` treats `workspace.prepare` as post-dispatch evidence. | `T10`, `T26`, `T30`, `T32` |
| B13 | `E/workspace-stop.ts:184-187`, `CAN/guard_addressed_stop_{owner,before_execution}.sql`, `CAN/check_company_cancellation_command.sql:7`, `CAN/_triggers.sql:128` | `guard_addressed_stop_owner` excludes `agent(operational)` and company runs. `before_execution`, `check_company_cancellation_command`, and `specialist_cancellation_command_guard` do not block `workspace.prepare`/`materialize`/`run`/`integrity.{capture,advance}`. `system-sweeps.ts:656-680` lacks `recoverAddressedAgentStop`. | `T10`, `T15`, `T32`, `T34` |
| B14 | `E/events/workspace-prepare-projector.ts:403, 510, 523-595, 681`, `E/events/runtime-object-projector.ts:339-450` | Rejected `stageCPrepare`/`stageCMaterialize` settles `runs` to `Failed` only for `scratch`, not `agent`. `:403`/`:681` throw `inconsistent()` when `!run.projectId`. **`runtime-object-projector.ts` lacks a 5th `catalogueContentIntent` branch for `workspacePreserveCommandId` (`sealWorkspaceOutput`) — would permanently poison runs with `intent_missing`!** | `T15`, `T17`, `T34` |
| B15 | `W/tasks/launch-worker.ts:47-189` | `readPoolWork` omits lone `Pending` project `agent` runs (`companyId IS NULL`, no `task_launch_intents` row). | `T14` |
| B16 | `CAN/guard_stage_c_workspace_command.sql`, `CAN/check_operational_run_state.sql:10-44`, `CAN/guard_operational_run_snapshot.sql:19-38`, `W/db/schema.ts:3161-3170, 4468-4471` | `execution_commands_kind_check` lacks `workspace.integrity.*`. `guard_stage_c_workspace_command` doesn't gate `materialize` on `capture(0)` or `session.create`/`prompt` on `advance(1)`. `check_operational_run_state` skips company Flows (`agent_kind IS NULL`) and rejects V3. **`guard_operational_run_snapshot:28` freezes every baseline key except `generation`/`platform`/`indexDigest`, which would reject V3 `advance`!** | `T10`, `T17` |
| B17 | `S/workspace-archive.ts:60-158`, `S/workspace-prepare-api.ts:1591`, `CAN/guard_retained_workspace_archive.sql:42-89`, `CAN/require_addressed_workspace_disposal_receipt.sql:6-46`, `W/db/schema.ts:7461-7464` | No `diagnostic_archive` disposition or `diagnostic_archived` `preservation_outcome`; `preserveOwnedWorkspace` lacks `objects`/`events`; `stageCRelease` does not clean `{runDir}/{inputs,context,adapter-homes,workload-results}`; **`require_addressed_workspace_disposal_receipt` blocks setting `removed_at` after failed `stageCPrepare` (`execution_workspace_id IS NULL`)!** | `T17`, `T27`, `T28` |
| B18 | `S/prepare-owned-workspace.ts:193-229, 302-395` | `ownWorktree` uses `--detach` (no exclusive private branch). `emptyDirectory` has no `companyId`. `withRepositoryCache` lacks `insteadOf` & strict `gitPolicy`. **If `assertOwner()` (`:377`) throws after `git worktree add`, the physical worktree/branch leaks orphaned on Host B!** | `T06`, `T27`, `T33` |
| B19 | `S/host-state.ts`, `S/http-api.ts:2426-2469`, `R/structured-ask-capability.ts:59-75`, `E/capability-evidence.ts:25-27`, `E/capability-refresh.ts`, `E/registrar.ts`, `S/connector/{enrollment.ts:30,read-dispatch.ts:295-305}` | No integrity or company-binding SQLite tables. `GET /capabilities` hides `workspaceProtocol: [1]` when `workspaceSources.size === 0` (breaks projectless company hosts). `ALLOWED_CAPABILITY_KEYS` rejects any unknown key (`capabilities_unknown_field`) unless all 6 negotiation/strip sites are updated together. `enrollment.ts:30` `replyLimit = 4096` bytes leaves narrow headroom for `/_workload/profile/v1`. | `T07`, `T08`, `T33` |
| B20 | `E/operation-demand.ts:57-66, 305`, `E/project-readiness-predicate.ts:20-29`, `E/project-run-readiness.ts:48, 76-94, 219-230`, `W/tasks/launch-source-authority.ts:19-64`, `E/project-admission.ts:87-128` | **All 5 modules unconditionally require `resolveWorkspaceRevision` + reachable Git remote even for `workspace: "none"` (`project-run-readiness.ts:219-230` poisons the single per-runner readiness row with `git_source_unavailable`)!** `retainedOperationDemand` returns `null` when `!projectId`. `pendingProjectRunnerReadiness` omits scheduled/event/company agent demand. | `T13`, `T33` |
| B21 | `E/command-authority.ts:70-104`, `E/transports/wss-gateway.ts:781`, `W/agents/prompt-owner.ts:1141`, `W/agents/continuation-worker.ts:168`, `E/retirement.ts:180-189` | `commandReceiptFamily` must classify `workspace.integrity.*` as `"workspace"` (matching `WORKSPACE_COMMAND_SCHEMA` non-retirement). `recoverLedgerReply` skips workspace family; `waitForHistoricalAgentPrompt` skips `readAssignedHostCommandReceipt`; `continuation-worker.ts:168` 5s loop must not block on 240s integrity scans. | `T10`, `T11`, `T12`, `T16`, `T38` |
| B22 | `W/tasks/launch-automatic-enqueue.ts:69-72`, `W/scheduler/handlers/auto-launch-triaged.ts:114-116`, `W/tasks/qualification-queries.ts:85-89, 134-138` | `enqueueQualifiedAutomaticTaskLaunch` returns `null` for v2 enqueue, making `auto-launch-triaged.ts` miscount it as `skipped`. **`qualification-queries.ts:85-89` silently suppresses `sourceFailure` if a resumed Triager fails after a clarification bumped `qualification_input_revision`!** | `T25` |
| B23 | `W/tasks/launch-intent.ts:624, 901, 1468`, `W/domain-events/auto-launch.ts:486, 576`, `API/v1/ext/runs/{delegate,plan}/route.ts`, `W/specialist-assignments/project-flow-launch.ts:125, 132`, `W/tasks/launch-agent-resolution.ts:536-542`, `W/agents/tokens.ts:438` | v1 `acceptServerTaskLaunch` throws `launch_policy_requires_v2` on remote/auto projects; `launch-v2.ts:52-68` allows only 4 actors; `launch-agent-resolution.ts:536-542` calls `requireLocalProjectPath` when `sharedRoot.baseCommit` is null; `issueJudgeAttemptToken` (`tokens.ts:438`) lacks `stampRunHostGrant`. | `T29` |
| B24 | `W/services/hitl.ts:495-497`, `W/runs/state-transitions.ts:658-660`, `W/scheduler.ts:1784-1807`, `W/agents/triggers.ts:1418`, `API/agents/[agentId]/event/route.ts:210` | `claimAgentResumeSlot` & `markResumedFromWait` skip host-capacity reservation. C3 resume skips `capability-decision.ts` re-check. `triggers.ts:1418` & `event/route.ts` drop `details.reason`. | `T24`, `T29` |
| B25 | `S/adapter-registry.ts:56-153`, `S/package-skill-home.ts:37-68` | Only `claude` and `codex` have `resumeStrategy: "session_resume"` (`gemini`, `opencode`, `mimo`, `agy` are `*_pending_smoke`). `agy` is missing from `package-skill-home.ts`. | `T16`, `T23` |
| B26 | `E/transports/local-direct.ts`, `W/tasks/human-assessment.ts:268-273` | `listRepositoryTree` is outbound-only (`local-direct.ts` lacks it); `projectPathExists` paginates 50×100 entries. | `T21` |
| B27 | `W/db/schema.ts:7247-7250`, `W/agents/company-{agent-launch,flow-launch,retry}.ts`, `W/specialist-assignments/company-{request,trigger}-intake.ts`, `E/transports/ledger-control.ts:325-332`, `E/workspace-input-authority.ts:130-149`, `E/project-run-credentials.ts`, `E/prompt-owner-application.ts:394` | `workspaces.project_id` & `branch` are `NOT NULL` (blocking `workspace_input_captures` FK reuse for company runs). Zero company-to-host grants/bindings/readiness tables. 7 hardcoded `localHost` sites. `diagnostics({ refresh: true })` runs **inside** `db.transaction`. `ledger-control.ts:325` & `workspace-input-authority.ts:130` demand `projectId` + project binding even for `emptyDirectory`. `execution_host_run_token_grants` requires `project_id NOT NULL`. `prompt-owner-application.ts:394` skips `!projectId`. | `T32`–`T34` |
| B28 | `W/flows/graph/runner-core.ts:142, 310`, `W/flows/graph/runner-graph.ts:2518-2554, 3255-3257, 3386, 3606, 4535-4536, 4744-4785, 6936`, `W/flows/runner-agent.ts:1515, 2216`, `W/agents/company-flow-{workspace,materialization}.ts`, `W/run-results/company-flow-terminal.ts:207` | **12 concrete company-Flow local-FS blockers:** `LoadedCompanyRun` hardcodes `workspace: null`, sets local `companyAgentWorkdirPath`, excludes company from `addressedProject`, calls local `mkdir`/`readdir`/`captureOperationalBaseline`/`materializeCapabilityProfile`/`hasManagedWorktreeProvenance`/`inspectOperationalRun`/`disposeOperationalRun`, and falls into `outbound.ts:432` `unsupported("adoptWorkspace")`. | `T35` |
| B29 | `W/stand-operations/{restart-dispatch,observe,logs,verify,reconcile}.ts`, `W/services/{structured-ask-uploads,assignment-question,agent-question,agent-question-media}.ts`, `W/specialist-assignments/question-authority.ts`, `W/gc/workspace-gc.ts:293` | All 5 stand ops hardcode `defaultTransport()`; `restart-dispatch.ts:260` issues command against `actor.host` while sending on `defaultTransport()`. Answer media refuses `projectId === null`. `agent-question.ts:942` always promotes `agent` pool (even for flow assignment questions). `workspace-gc.ts:293` does not explicitly exclude company flows. | `T36` |

---

## 5. Supported Execution-Profile Matrix

**Transports:** `L` = legacy Web-local path + primary direct ACP; `D` = configured direct host-owned workspace (`MAISTER_SELECTED_EXECUTION_HOST_KEY` / secondary); `W` = enrolled outbound WSS; `H` = enrolled outbound HTTPS polling.

| Profile | Scope & contract | Workspace mode | Host `prepare` mode | `L` | `D` | `W` | `H` | Required host & adapter evidence | Slice |
| --- | --- | --- | --- | :-: | :-: | :-: | :-: | --- | --- |
| **P-None-1T** (single-turn) | Project, `operational_v1` | `none` | `emptyDirectory` | Keep | Yes | Yes | Yes | Project grant + binding (or direct allowlist); `workspace.integrity.v1`; `workspace.retained.diagnostic.v1`; `stopWorkspacePreparation`; `probeProjectFacade` (if `platformMcp`); runner readiness + read-only smoke (if `required`). **No Git access or `resolveWorkspaceRevision` required.** | S1 (P2) |
| **P-None-HITL** (interactive) | Project, `operational_v1` | `none` | `emptyDirectory` | Keep | Yes | Yes | Yes | P-None-1T + `resumeStrategy === "session_resume"` (`claude` / `codex`) + checkpoint capability. If Ask v2 files enabled: `evaluateAssignmentCapability` (`ai_file_question`) + `MAISTER_R3_TASK_FILE_QUESTIONS=1`. | S2 (P3) |
| **P-Read-Pinned** (incl. `core:triager`) | Project, `operational_v1` (+ optional `task_qualification.v1`) | `repo_read` + explicit `workspace_ref` (`task_target`, literal, `trigger` in P4) | `readOnlyCheckout` (detached) | Keep | Yes | Yes | Yes | P-None-HITL (or 1T if non-interactive) + `resolveWorkspaceRevision` + reachable Git binding + `workspace.protected-inputs.v1` + OS read-only wrapper (`sandbox-exec` macOS / `bwrap` Linux). **Windows fails closed** (`read_only_process_unavailable`). | S2 (P3) |
| **P-Read-NoRef** | Project, `operational_v1` | `repo_read` without `workspace_ref` | `readOnlyCheckout` (detached, **not** `shared_repository`) | Keep | Refused* | Refused* | Refused* | **Default: explicitly refused** (`operational_workspace_ref_required`) until `ADR-247` D1 ratifies detached frozen snapshot semantics (effective attachment base → recommended base → project main tip). Never claims equivalence with mutable local HEAD. | S3 (P4, gated) |
| **P-Worktree** (incl. Intake `gh` & `mcp`) | Project, `operational_v1`, `risk_tier: standard` | `worktree` | `ownWorktree` + `workspace.prepare.branch.v1` | Keep | Yes | Yes | Yes | Project grant + Git binding + `resolveWorkspaceRevision` + `workspace.integrity.v1` + `workspace.retained.diagnostic.v1` + `workspace.prepare.branch.v1` + runner readiness. For `github-intake-mcp`: `mcp.prepare.v1` + trusted binding + `MAISTER_MCP_ALLOWED_DIGESTS` + workload probe. For `github-intake-gh`: reviewed `gh` read-only workload probe. **No publication/promotion.** | S3 (P4) |
| **P-Worktree + Contexts** | Project, `operational_v1` | `repo_read` or `worktree` + `contextRepos[]` | Primary + detached `{runDir}/context/{digest}/` | Keep | Yes | Yes | Yes | Primary profile + `workspace.protected-inputs.v1` + active grant & applied Git binding for **every** sibling project + attach-time `agent_project_links` consent. | S3 (P4) |
| **C-None-Specialist** (incl. `stand-operations:{diagnostic,inspector}`) | Company (`project_id IS NULL`), `operational_v1` / `operational_evidence_v2` | `none` | `emptyDirectory` (`companyId` set, `workspaces.branch IS NULL`) | Keep | Yes | Yes | Yes | Explicit `execution_host_company_grants` (+ owner offer if personal host) + `company.execution.v1` + `workspace.prepare.company.v1` + applied `host_company_bindings` + `probeCompanyFacade` (`toolset: "company"`) + `checkCompanyRunner` + `workspace.integrity.v1` + `workspace.retained.diagnostic.v1`. **Zero project bindings required.** | S4 (P5) |
| **C-None-Flow** (incl. `stand-maintenance`) | Company (`project_id IS NULL`, `run_kind = 'flow'`), `flow_export` (`operational_evidence_v2`) | `none` | `emptyDirectory` (`companyId` set, `workspaces.branch IS NULL`) | Keep | Yes | Yes | Yes | C-None-Specialist + `resumeStrategy === "session_resume"` + independent stand-connector route check on target owner (direct-only for `*Stand*` ops). | S4 (P5) |

**Explicitly unsupported (always refused with typed `PRECONDITION` / `CONFIG`):**
- `agent_kind = 'operational'` with `persistent: true` or `workspace_mode = 'shared'` + `workspace = 'worktree'` (`operational_combination_unsupported`).
- Operational `workspace.publish`, `workspace.publication`, `Review` status, merge, or promotion (`operational_delivery_forbidden`).
- Operational `risk_tier = 'destructive'` on company runs (`company-agent-definition.ts:8-72`).
- Installation-scoped MCP toolset on addressed hosts unless a separate negotiated ADR-211 variant is ratified.
- Interactive/HITL operational runs on adapters with `*_pending_smoke` resume strategy (`gemini`, `opencode`, `mimo`, `agy`).
- Addressed `packageSkillView` / `addressedPackageSkills` on `agy` until `S/package-skill-home.ts` adds `agy` support.
- `readOnlyCheckout` on Windows or Linux hosts without `bwrap` (`read_only_process_unavailable`).
- Shared writable operational workspace across hosts, live process migration, or proxying remote execution through the primary supervisor.

---

## 6. SDD Contracts: System Analytics, API/Wire, Integrity & Database DDL

### A. System Analytics Specification (56 Concrete Requirements, R5/R5a-Ready)

Because existing R5/R5a docs are at/near the strict 12-bullet ceiling (`scripts/validate-docs-indexes.mjs:231-234` counts `/^[ \t]*- /gm` inside `## Expectations`), this initiative owns **three dedicated R5/R5a domain documents** (zero indented `- ` sub-bullets inside `## Expectations`) plus one **56-row bidirectional traceability matrix** (`SA/remote-operational-agents-traceability.md`), registered under `COVERAGE_GROUPS["remote-operational-agents"]` and `validate:remote-operational-coverage`. Existing capped docs (`operational-agent-lifecycle.md` 11/12, `agent-preparation.md` 12/12, `remote-project-*.md` 12/12, `scratch-input-delivery.md` 12/12) receive concise cross-links in `## Purpose` / `## Linked artifacts` only — never a 13th bullet.

#### Logical state machine (Remote Operational Integrity & Disposal)
This diagram defines the logical transitions shared across `remote-operational-integrity.md` and `remote-operational-execution.md`; persisted owners (`runs`, `workspaces`, `execution_commands`, `operational_integrity_observations`) retain their authoritative columns.

```mermaid
stateDiagram-v2
    [*] --> AdmittedPending: Host + capacity reserved
    AdmittedPending --> Prepared: stageCPrepare succeeded
    AdmittedPending --> PrepFailed: stageCPrepare rejected
    Prepared --> BaselineGen0: capture(0) clean
    Prepared --> PrepFailed: capture(0) changed or indeterminate
    BaselineGen0 --> Materialized: stageCMaterialize succeeded
    BaselineGen0 --> PrepFailed: materialize rejected
    Materialized --> ReadyGen1: advance(1) clean
    Materialized --> PrepFailed: advance(1) changed or indeterminate
    AdmittedPending --> StoppedPreExec: addressed Stop before Running
    Prepared --> StoppedPreExec: addressed Stop before Running
    BaselineGen0 --> StoppedPreExec: addressed Stop before Running
    Materialized --> StoppedPreExec: addressed Stop before Running
    ReadyGen1 --> Running: pre_create verify clean -> session.create
    Running --> NeedsInput: ask_human or ACP permission
    NeedsInput --> NeedsInputIdle: checkpoint + PGID/Job retired
    NeedsInputIdle --> Running: same host C3 + pre_resume verify clean
    Running --> TerminalSettled: quiesced + terminal verify + atomic commit
    NeedsInput --> TerminalSettled: cancel + retired -> Abandoned
    NeedsInputIdle --> TerminalSettled: cancel -> Abandoned
    PrepFailed --> CleanupArmed: handle bound -> operational_cleanup
    PrepFailed --> Disposed: no handle -> reconciliation removed_at
    StoppedPreExec --> CleanupArmed: handle bound (or cleanupOnly)
    TerminalSettled --> CleanupArmed: Done/Failed/Abandoned armed (Crashed retained)
    CleanupArmed --> Preserving: cleanup verify + stageCPreserve
    Preserving --> Disposed: stageCRelease verified -> removed_at + released
    Preserving --> CleanupRetry: preserve/release failed (<=5 attempts)
    CleanupRetry --> Preserving: backoff due or authorized rearm
    Disposed --> [*]
```

#### Document 1 — `docs/system-analytics/remote-operational-integrity.md` (`ROI-01..12` [12/12], `EDGE-ROI-01..08` [8])
**Expectations (`## Expectations` — 12 top-level bullets, zero nested `- ` bullets):**
- **ROI-01:** `R/operational-integrity.ts` executes DB-free `O_NOFOLLOW` tree hashing, Git metadata inspection (`HEAD`, branch, reflog `historyDigest`, `indexDigest`, `indexContentDigest`, `gitIdentity`, `gitConfigDigest`, `worktreeConfigDigest`, scoped `refs`, nested `.git`), and V1/V2 comparison behind injected `FsAdapter`/`GitAdapter`/`Clock`/`IntegrityLimits`, producing byte-identical verdicts and first-limit-in-scan-order measurements to local Web `W/agents/operational-integrity.ts`.
- **ROI-02:** `S/prepare-owned-workspace.ts` and `S/operational-integrity.ts` enforce `withOperationalResourceLocks` in strict canonical order (deduplicated sorted repo caches → primary lock keyed by `sha256(storeId + canonicalPath)` → sorted context locks → runtime lock), enforce `managed-remote.ts` `gitPolicy` and `insteadOf` verification, and atomically roll back newly created uncommitted checkouts/branches if `assertOwner()` throws before `rejected` commit.
- **ROI-03:** Supervisor SQLite `v30` (`operational_integrity_snapshots`, `operational_integrity_commands`, `operational_worktree_branches`) and `S/operational-integrity-store.ts` store full baseline manifests strictly outside workspace/input/context/adapter-home mounts under `<stateDirReal>/operational-integrity/` (`0o700`) via atomic `.tmp` + `fsync` + `rename` + SHA-256 verification, sweeping orphan `.tmp` on boot and preserving `assertSupportedHostStore` rejection of legacy isolation-pilot tables.
- **ROI-04:** `sendWorkspaceIntegrityCommand` (`workspace.integrity.v1`) and opt-in `GET /capabilities` `operationalWorkspace` (negotiated via `x-maister-operational-workspace: 1` + `x-maister-capability-profile: 2` across all 6 `ALLOWED_CAPABILITY_KEYS` / `stripStaleCapabilityEvidenceSql` sites) maintain strict 3-way channel schema parity, keep `MAX_HOST_OPERATIONS <= 128` (`90` workload / `96` hello) and `directOnly = 6`, raise connector `replyLimit` to `16384`, and never send unsolicited fields to legacy decoders.
- **ROI-05:** `POST /v1/workspaces/:id/integrity/capture` (gen 0, pre-materialize, pristine empty or exact pinned HEAD) and `/advance` (gen `N → N+1` CAS, verifying exact `workspace.realPath` delta, `inputs/{manifestDigest}/`, and every `<runDir>/context/{digest}/` at pinned SHA) commit `accepted` before `202` + `Location` and emit bounded (`<= 16 KiB`) `workspace.command.terminal` outbox receipts without touching agent-writable storage.
- **ROI-06:** `POST /v1/workspaces/:id/integrity/verify` is strictly read-only (never advances generation), enforces full zero-`session_process_obligations` quiescence on `pre_create`/`post_checkpoint`/`pre_resume`/`terminal`/`cleanup`, enforces idle-session quiescence (zero active `session.prompt` / `workspace.run` / `operation_claim_id`) on `pre_prompt`, rejects expired `limits.expiresAt` before physical scanning, and separates attributable `changed` from non-attributable `indeterminate`.
- **ROI-07:** Supervisor enforces command idempotency (`commandId` + canonical `request_sha256` → exact replay or `409 CONFLICT`), stale assignment-epoch fencing (`409 assignment_fenced`), workspace generation CAS, and V3 sibling-ref isolation (tracking `HEAD` and owned `refs/heads/maister-op/{runId}` only, so concurrent Flows in the shared repo cache never trigger false conflicts).
- **ROI-08:** Migration `OA` (`0526`) adds `operational_workspace_resources`, append-only `operational_integrity_observations`, `execution_commands_kind_check` (+3 integrity kinds classified `"workspace"` in `commandReceiptFamily`), `operational_host_baseline_v3_valid()` (keeping top-level `head`/`branch` for `qualification.ts:833`), V3 advance verification in `guard_operational_run_snapshot`, `maister.remote_operational_writer = 'v1'`, and fresh per-inspection `readIntegrityCheckSettings(db)` limit snapshots stored directly in `execution_commands.payload` (zero `execution_command_requests` misuse).
- **ROI-09:** Direct, outbound WSS, and outbound HTTPS poll transports deliver `sendWorkspaceIntegrityCommand` through the unified Stage C ledger (`command-authority.ts` accepting active assignments or released+claimed retained assignments for `cleanup` verify), treating HTTP/control timeouts as wait budgets only so scans up to `240s` stay pending and reconcile identically via `GET /v1/commands/:id`.
- **ROI-10:** `E/operational-integrity.ts` and `E/events/workspace-prepare-projector.ts` verify `hostKey`, `storeId`, `bootId`, assignment/claim fence, `workspaceHandle`, `workspaceGeneration`, and `receiptDigest` before appending `operational_integrity_observations`, advancing V3 `runs.operational_integrity_baseline` under CAS, and acknowledging supervisor private blobs (`acked_at`) only after PostgreSQL commit.
- **ROI-11:** Migration `OD` (`0527`) and `S/operational-evidence-pack.ts` add `disposition: "diagnostic_archive"` (`preservation_outcome = 'diagnostic_archived'`) sealing `maister.operational.diagnosis.ndjson.v1` packs locally via `sealWorkspaceOutput` (`kind: "diagnostic"`, budgets `1/8/256/384 MiB`, `64` reflog heads, zero remote push), project them via a 5th `catalogueContentIntent` branch (`workspacePreserveCommandId`) in `runtime-object-projector.ts`, dispose workspace + `{runDir}/{inputs,context,adapter-homes,workload-results}` on `stageCRelease`, and support handle-less disposal receipt reconciliation after failed `stageCPrepare`.
- **ROI-12:** `workspace.prepare.branch.v1` creates an exclusive host-private branch (`refs/heads/maister-op/{runId}` via `git worktree add -b`) for operational `ownWorktree`, records it in `operational_worktree_branches` and `operational_workspace_resources.owned_branch_ref`, deletes it with expected-old SHA on `stageCRelease` without touching foreign refs or shared checkouts, and enforces `operational_delivery_forbidden` in `guard_retained_workspace_publication` and `workbench-lifecycle/service.ts` for non-`retention_gc` actions.

**Edge cases (`## Edge cases` — 8 bullets):**
- **EDGE-ROI-01:** Symlink leaf under managed root, replaced ancestor between prepare and lock, `insteadOf` remote rewrite, or `assertOwner()` throwing after `git worktree add` fails closed with zero orphaned checkout/branch and without self-deadlocking duplicate cache locks.
- **EDGE-ROI-02:** Crash before atomic rename leaves `.tmp` ignored and swept on boot; missing/corrupted private integrity blob returns `indeterminate` (never `clean` or auto-recapture); legacy isolation-pilot tables fail store startup closed; populated `v29 → v30` preserves existing rows.
- **EDGE-ROI-03:** Direct SQL tampering with `operational_integrity_observations`, `workspace.materialize` before `capture(0)`, `session.create` at `generation = 0`, baseline V1/V2↔V3 switching, missing `maister.remote_operational_writer = 'v1'`, or `workspace.prepare`/`materialize`/`integrity.{capture,advance}` under specialist cancellation fails with SQLSTATE `23514`; populated `0525 → 0526` preserves all V1/V2 runs.
- **EDGE-ROI-04:** Control wait timeout on a slow scan (`<= 240s`), dropped WSS/HTTPS reply, or lease/credential rotation reconciles the original `commandId` without double-execution; unclaimed released assignment is rejected for `cleanup` verify; changed payload under an existing `commandId` returns `409 CONFLICT`.
- **EDGE-ROI-05:** Duplicate/out-of-order `workspace.command.terminal` events project once; forged `hostKey`/`storeId`/foreign receipt or stale `bootId` is rejected; superseded assignment receipts record historical evidence without mutating the active baseline; Web + supervisor restart during scan recovers via outbox replay and `GET /v1/commands/:id`.
- **EDGE-ROI-06:** Exceeding `384 MiB` encoded, `256 MiB/file`, `64` reflog heads, or hitting `file_race` during `diagnostic_archive` aborts `stageCRelease` and retains workspace intact; lagging `runtime_object.available` arriving after `stageCRelease` sets `workspaces.removed_at` still projects cleanly; direct SQL rejects `removed_at` without matching `diagnosticManifestId`/`proof` (except terminal failed `stageCPrepare` with `execution_workspace_id IS NULL`).
- **EDGE-ROI-07:** Preexisting operational branch ref is refused (never overwritten); mutated owned branch triggers `operational_owned_refs_changed`; concurrent Flow/delivery branch creation in the shared cache never triggers false `operational_repository_conflict`; operational `workspace.publish` / `workspace.publication` / promotion raises `operational_delivery_forbidden`.
- **EDGE-ROI-08:** Tampering any `<runDir>/context/{digest}/` during execution or while parked triggers `changed` (`operational_context_integrity_refused`), quarantine, and context `diagnostic_archive` preservation; `stageCRelease` removes all context worktrees and runs `git worktree prune` on each sibling cache repo.

#### Document 2 — `docs/system-analytics/remote-operational-execution.md` (`ROE-01..12` [12/12], `EDGE-ROE-01..08` [8])
**Expectations (`## Expectations` — 12 top-level bullets, zero nested `- ` bullets):**
- **ROE-01:** `W/agents/operational-remote-launch.ts`, `E/operation-demand.ts`, `E/project-placement.ts`, `E/project-readiness-predicate.ts`, and `E/project-run-readiness.ts` route operational launches from frozen declarations (zero agent-name branching), accept optional `placement` + server-derived actor on manual/automated/delegated origins, remove blanket `requireLocalProjectPath`, and decouple `workspace: none` from `resolveWorkspaceRevision` and `git_source_unavailable` readiness poisoning.
- **ROE-02:** `launch.ts` reserves host-owned operational `Pending` workspaces atomically under `takeSchedulerLock(tx)` (single host-slot debit, `workspaces` + `operational_workspace_resources` + `workspace_input_captures` + `workspace.prepare`), enforces `assertProjectLaunchFirstEffect` even without `task_launch_intents`, gates `workspacePreparationReadySql` on V3 `generation >= 1`, and wakes lone `Pending` project agents immediately in `W/tasks/launch-worker.ts` `readPoolWork`.
- **ROE-03:** `workspace-prepare-projector.ts` and `workspace-input-recovery.ts` chain `stageCPrepare → capture(0) → stageCMaterialize → advance(1)` while `Pending`, settle definitive preparation/integrity rejections to `Failed` with `operational_terminal` + armed cleanup (when handle bound), and support addressed `Stop` via widened `guard_addressed_stop_owner`/`before_execution` and `recoverAddressedAgentStop`.
- **ROE-04:** Operational dispatch (`launch.ts` `addressedWorkspace` branch) handles `cwd = null` without legacy adoption, runs `pre_create` verify before `POST /sessions` (and idle-session `pre_prompt` verify on subsequent turns), delivers `addressedPackageSkills` (refusing `agy` until supported) and multi-window inputs (`<= 25 MiB`), binds host-stamped project tokens (`stampRunHostGrant`, including `issueJudgeAttemptToken`) to the enrollment HTTPS facade, and reconciles historical prompts via `readAssignedHostCommandReceipt`.
- **ROE-05:** `W/agents/finalization.ts` validates host-owned `preparedMode` for operational runs, establishes positive physical quiescence + terminal remote `workspace.integrity.verify`, commits business status/validation/integrity/result atomically once (quarantining **only** on attributable `changed`, never `indeterminate`), and hands off retained disposal to `W/gc/operational-remote-disposition.ts` (`stageCPreserve`/`stageCRelease`, 5-attempt `1/5/30/120` min backoff, uncharged `operation_busy`, runtime-object holds, keyset cursor, expected-revision rearm).
- **ROE-06:** Existing UI surfaces (`agent-history`, `operational-run-result`, `project-execution-host-settings`, `task-qualification-control`, `automation-rows`, `assignment-lifecycle`) project selected supervisor, operational profile, sanitized placement refusal, `Pending` prep/integrity progress, integrity verdict & limit units (with admin settings link when authorized), quarantine vs indeterminate, authorized `diagnostic_archive` links, and independent cleanup state + rearm over `run-stream-provider.tsx` SSE (zero polling, EN/RU parity, strict `CLIENT_NAMESPACES`, redaction).
- **ROE-07:** Qualifier launch (`launch.ts`) observes `task_target` and explicit `repo_read` revisions **after** host selection via the selected host's transport (`observeSelectedWorkspaceRevision` / `qualificationSource`), freezes `task_qualification_snapshot` with `head === frozenSHA`, keeps `operationalReferenceEvidence` scoped strictly to `agentWorkspace === "worktree"`, works on both checkout-free remote (`0513`) and local projects without Web Git, and keeps no-ref `repo_read` refused per `ADR-247` D1 unless explicitly enabled.
- **ROE-08:** Explicit-ref `repo_read` (including `core/v1.6.0` `core:triager` across manual, `task.created`, `task.triage_requeued`) runs `readOnlyCheckout` behind `S/workspace-read-only-process.ts` (`sandbox-exec` macOS / `bwrap` Linux; Windows fails closed), delivers `task-qualification` skill, rules, authorized memory, attachments, and Flow/runner catalog via scoped MCP, and verifies `HEAD === frozenSHA` at `capture(0)` and `advance(1)`.
- **ROE-09:** Interactive operational runs (`P-None-HITL`, `P-Read-Pinned`) require `resumeStrategy === "session_resume"` (`claude`/`codex`), checkpoint `ask_human` with positive PGID/Job retirement before `NeedsInputIdle`, free agent pool + host slot, revoke token, keep ACP tool permissions strictly separate from business clarification answers (preserving legacy reasonless `410`), and support Structured Ask v2 answer attachments via `evaluateAssignmentCapability`.
- **ROE-10:** Human clarification answers return `202 resume-queued` (`continuesSourceRun: true`, zero replacement Run); `claimAgentResumeSlot`, `markResumedFromWait`, and Scheduler C3 enforce host-capacity reservation strictly on the **original** supervisor (never rerouting to idle Host C), re-check `evaluateAssignmentCapability` + current grants + `pre_resume` remote integrity verify before resuming original `acpSessionId` and delivering the stored answer once, and support host-owned specialist replacement retries (`disposeClaim` via `stageCPreserve`/`stageCRelease`).
- **ROE-11:** Terminal Triager settlement re-observes target tip outside tx, atomically validates `head === frozen.sha`, `inputRevision`/`inputDigest`, routing refs, confirmed `other` reference `qualificationId`, valid `operational_v1`, and `clean` integrity before publishing `candidate → accepted` once; fixes `launch-automatic-enqueue.ts` + `auto-launch-triaged.ts` v2 return handling, `qualification-queries.ts` post-clarification `sourceFailure` visibility, and `mcp/src/tools.ts` URL-encoding; preserves `auto_enqueue=off`; and initiates independently placed downstream Flows on Host B or Host C (re-observing tip before dispatch) plus remote `fresh_qualification` retries.
- **ROE-12:** Operational worktrees, context repositories (requiring active grant + applied binding + attach-time consent for every sibling repo), derived `workspace_ref: trigger`/literal refs, all automated/delegated launch origins (bridging v1 task-launch callers to `launch-v2` and surfacing sanitized `details.reason`), and both `core:github-intake-gh` and `core:github-intake-mcp` execute on remote hosts with bounded workload-readiness probes, zero `gh`↔MCP substitution, and duplicate-free external-effect reconciliation (`task_external_sources` + pending/completion markers).

**Edge cases (`## Edge cases` — 8 bullets):**
- **EDGE-ROE-01:** Unauthorized/unbound host (`project_binding_required`), missing `workspace.integrity.v1` (`operational_integrity_unsupported`), revoked actor after preview, missing `bwrap`/Windows on `readOnlyCheckout` (`read_only_process_unavailable`), or missing required MCP/CLI probe refuses before workspace creation with actionable sanitized `details.reason` and zero phantom Run.
- **EDGE-ROE-02:** Two concurrent connections racing the last host slot between a Flow and an operational agent debit exactly once; drain or grant revocation between admission and first `workspace.prepare` blocks delivery and releases reservation; saturated host queues resumption without stealing slots from pinned runs.
- **EDGE-ROE-03:** `Stop` during `Pending` `prepare`/`capture`/`materialize`/`advance` fences subsequent pre-execution commands, settles late `stageCPrepare` as `cleanupOnly: true`, transitions to `Abandoned` with `operational_terminal`, and arms retained cleanup; `Pending` rejection settles cleanly without leaving dangling `Pending` runs.
- **EDGE-ROE-04:** Expired grant before `session.create`/`session.prompt`, `agy` with packaged skills (`unsupported_adapter_skill_discovery`), tampered `workspace.realPath` before prompt (`operational_integrity_refused`), stale retry preview digest, or retry after observed/unknown external effect (GitHub comment, `session.prompt`) fails closed without spawning or duplicating effects.
- **EDGE-ROE-05:** `indeterminate` integrity (limit exceeded, host offline, live writer) transitions to `Failed` without quarantine and blocks result/qualification acceptance; failed `stageCPreserve`/`stageCRelease` never alters committed `Done` status, retains workspace & `evidenceIds`, backs off across 5 attempts (`operation_busy` uncharged), and recovers via expected-revision operator rearm.
- **EDGE-ROE-06:** Target branch tip drift or task edit during Triager execution, concurrent human assessment, or tip drift between acceptance and Host C downstream dispatch invalidates/holds the stale candidate without running a stale Flow; `core/v1.3.0` (`code_delivery`) retains its historical semantics distinct from `core/v1.6.0` (`operational`).
- **EDGE-ROE-07:** `*_pending_smoke` adapters (`gemini`, `opencode`, `mimo`, `agy`) are refused for interactive operational profiles (`adapter_resume_unsupported`); stuck child process blocks `NeedsInputIdle` and slot release until retired; business clarification answer never settles an open ACP tool permission; cancellation during `NeedsInput` or `NeedsInputIdle` terminates/supersedes cleanly without respawning.
- **EDGE-ROE-08:** Original Host B offline or full while Host C is idle keeps a `NeedsInputIdle` Run parked for Host B (never reroutes); tampered paused workspace or revoked grant blocks C3 resume; duplicate answer or lost resume ACK delivers the stored answer at most once; `continuation-worker.ts` 5s loop does not abort or spin on 240s remote integrity scans; multi-window transfers (`> 8 MiB` up to `25 MiB`) and mixed-version peers fail/degrade strictly per contract.

#### Document 3 — `docs/system-analytics/remote-operational-company.md` (`ROC-01..10` [10/10], `EDGE-ROC-01..06` [6])
**Expectations (`## Expectations` — 10 top-level bullets, zero nested `- ` bullets):**
- **ROC-01:** `COMPANY_ACTIONS` adds `hosts:manage` (`W/company/types.ts`, `W/company/authority.ts`), and migration `OC` (`0528`) adds default-deny `execution_host_company_offers` (required for personal hosts `owner_user_id IS NOT NULL`), `execution_host_company_grants`, `execution_host_company_readiness`, `execution_host_company_run_token_grants`, and `companies.{default_execution_host_id,execution_host_preference_revision,execution_host_auto_placement}` — zero synthetic projects and zero borrowed project grants.
- **ROC-02:** Migration `OC` (`0528`) makes `workspaces.project_id` nullable, adds `workspaces.company_id` FK (`companies(id)`) with strict XOR CHECK (requiring `project_id IS NOT NULL AND company_id IS NULL AND branch IS NOT NULL` for `legacy_path`, and `company_id IS NOT NULL` → `ownership_kind = 'host_owned' AND branch IS NULL AND base_commit IS NULL`), reusing `workspace_input_captures` and Stage C triggers while updating `guard_addressed_stop_owner`, `check_company_cancellation_command`, `guard_company_replacement_retry`, `company_flow_retry_has_dispatch_witness`, `guard_execution_host_company_run_token_grant`, and `attention_workspaces_*`.
- **ROC-03:** Admin routes (`PUT`/`DELETE /api/admin/execution-hosts/{id}/company-grants/{companyId}`, personal-host offer routes, and company preference updates) enforce dual host-admin + company `hosts:manage` authority, expected-revision CAS, active personal-host offer checks, and audit logging.
- **ROC-04:** Supervisor SQLite `v31` (`host_company_bindings`) and negotiated ops `applyCompanyBinding`, `probeCompanyFacade`, `checkCompanyRunner` + `company.execution.v1` + `workspace.prepare.company.v1` deliver company bindings, probe `MAISTER_MCP_TOOLSET=company`, run per-host runner checks, advertise `workspaceProtocol: [1]` even when `workspaceSources.size === 0`, and prepare company `emptyDirectory` workspaces with `projectSlug = "_company"` and `workspaces.company_id`.
- **ROC-05:** `E/company-placement.ts`, `E/company-bindings.ts`, `E/transports/ledger-control.ts`, `E/workspace-input-authority.ts`, `E/project-admission.ts`, and `E/operation-demand.ts` enforce applied company grants + `company.execution.v1` when `projectId === null` (eliminating silent no-ops), reuse `E/host-capacity.ts` ranking, and narrow `workspaces.projectId` safely across all 19 project-scoped TS consumers.
- **ROC-06:** Company specialist operational launches, intakes, and retries (`company-agent-launch.ts`, `company-retry.ts`, `company-{request,trigger}-intake.ts`) replace hardcoded `localHost` with `E/company-placement.ts`, move `diagnostics({ refresh: true })` outside `db.transaction`, read `execution_host_company_readiness`, stamp company tokens via `execution_host_company_run_token_grants` (refusing installation-scoped toolsets on remote hosts), and fix `workspace-prepare-projector.ts` + `prompt-owner-application.ts` + `workspace-stop.ts` for `projectId === null`.
- **ROC-07:** Company coordinator Flows (`company-flow-launch.ts`, `runner-core.ts` `LoadedCompanyRun`, `runner-graph.ts`, `runner-agent.ts`, `company-flow-{workspace,materialization,terminal}.ts`) load the company `host_owned` `workspaces` row, prepare/materialize remotely via `prepareAddressedCapabilityProfile` (zero Web `mkdir`/`readdir`/`hasManagedWorktreeProvenance`/`adoptWorkspace`), run remote `workspace.integrity.*` on V3 baselines, and support delegated remote children (`stand-maintenance` → `stand-operations:diagnostic`).
- **ROC-08:** `W/stand-operations/{restart-dispatch,observe,logs,verify,reconcile,target-registry}.ts` resolve each stand target's owning direct connector transport via `resolveStandTargetTransport` (issuing `stand.dispatch` commands against the **stand connector's owning host**, never the remote specialist's `actor.host`, keeping `*Stand*` ops `directOnly = 6`), and refuse launch when a stand-target workload's required connector route is unavailable.
- **ROC-09:** Company HITL & cleanup fixes wake the `flow` pool for flow assignment questions (`agent-question.ts:942`), enable company-scoped Structured Ask v2 answer media under `MAISTER_R3_SPECIALIST_FILE_QUESTIONS=1` (`company_grants` `assignments:answer` + active company host grant), exclude company flows from `workspace-gc.ts:293`, and dispose company `emptyDirectory` workspaces via `operational-remote-disposition.ts` (`stageCPreserve`/`stageCRelease`).
- **ROC-10:** Full `stand-operations/v0.1.0` qualification (`diagnostic`, `inspector`, `stand-maintenance` coordinator Flow with `assignment_question_ask`, delegation, interrupted child recovery, separate operation approval, `stand_operation_dispatch` + `verify`, and `operational_evidence_v2` export) executes on a projectless remote supervisor across direct, WSS, and HTTPS, and passes physical multi-machine + CI sign-off alongside project slices.

**Edge cases (`## Edge cases` — 6 bullets):**
- **EDGE-ROC-01:** Host with only a project grant, unrelated company admin, personal host without active owner offer, stale grant revision, or SQL insert violating `workspaces` company/project XOR or setting `branch` on a company row fails closed (`403`/`409`/`23514`); populated `0527 → 0528` preserves existing `companies` and `workspaces`.
- **EDGE-ROC-02:** Projectless supervisor (`workspaceSources.size === 0`) without `company.execution.v1` is explicitly refused; cross-company binding or missing applied `host_company_bindings` row is rejected by `ledger-control.ts` and supervisor; `v30 → v31` SQLite upgrade preserves integrity snapshots.
- **EDGE-ROC-03:** Remote company specialist or coordinator Flow makes zero `localHost` calls, zero Web FS calls, and zero `diagnostics()` calls inside an open SQL transaction; installation-scoped toolset or cross-company token access fails closed; cancellation intent blocks new `workspace.prepare`/`materialize`/`integrity.{capture,advance}` commands; pre-work replacement retry fences unsettled `workspace.*` commands while succeeding after pre-prompt failure.
- **EDGE-ROC-04:** Remote specialist on Host B calling `stand_operation_*` routes server-side to Host A's direct connector (never Host B's outbound channel); blocked or unavailable connector refuses launch before prepare and leaves target stand unchanged.
- **EDGE-ROC-05:** Unauthorized or cross-company user cannot upload/read company Structured Ask v2 answer media; dirty company `emptyDirectory` preserves `diagnostic_archive` locally on Host B and retains workspace if preservation fails; `workspace-gc.ts` never touches company flows.
- **EDGE-ROC-06:** Grant revocation before dispatch or during `NeedsInputIdle` resume blocks execution/continuation cleanly; physical two-machine (+ optional third-host) negative controls (no PG access from B, no shared FS, HTTP-only rejected, connector user denied `operational-integrity/`, canary redaction) fail closed when violated.

#### Product decisions to ratify in `T01` (`ADR-247`) & architectural boundaries
1. **D1 — No-ref `repo_read` on remote hosts:** Default **explicit refusal** (`operational_workspace_ref_required`) with localized hint to declare `workspace_ref`. Optional P4 toggle (only if ratified in `ADR-247`): map remote no-ref to a detached `ephemeral_checkout` pinned once from `attachment.baseBranch → agent.recommended.baseBranch → project.mainBranch`, clearly surfaced in UI with observed SHA (never `shared_repository`, never claiming equivalence with mutable local HEAD).
2. **D2 — Operational `ownWorktree` branch ownership:** Dedicated host-private Run branch `refs/heads/maister-op/{runId}` created via exclusive `git worktree add -b` and deleted with expected-old SHA on `stageCRelease` (never pushed/published; Stage C `--detach` unchanged for Flows/`code_delivery`).
3. **D3 — Company host authorization (P5):** Default-deny; requires dual host-admin + company `hosts:manage` grant (`execution_host_company_grants`) + active owner offer (`execution_host_company_offers`) for personal hosts (`owner_user_id IS NOT NULL`).
4. **D4 — `Pending` preparation ownership:** Host-owned operational runs execute `prepare → capture(0) → materialize → advance(1)` entirely while `Pending` via durable `execution_commands` + `workspaces` + `operational_workspace_resources` + `operational_integrity_observations` (no 60s `agent_preparation_operations` heartbeat lease, compatible with 240s max scan durations).
5. **Lock ordering & isolation/Kubernetes seams:**
   - *PG Admission lock order:* `takeSchedulerLock(tx)` → origin/task/retry/specialist claim → project/company & sorted sibling project rows → sorted `execution_hosts` & grant/enrollment rows → `runs` → `execution_assignments` → `workspaces` → `operational_workspace_resources` → `workspace_input_captures` → `execution_commands`.
   - *PG Non-admission lock order:* `runs` (`FOR UPDATE`) → `execution_assignments` → `workspaces` → `operational_workspace_resources` → `agent_turns` / `execution_commands` / `hitl_requests` / `run_results`. **Never** call `takeSchedulerLock(tx)` or perform host/Git/network/FS I/O inside a SQL lock.
   - *Supervisor physical lock order (`withOperationalResourceLocks`):* sorted deduplicated repo caches → primary workspace lock (`sha256(storeId + canonicalPath)`) → sorted context locks → runtime lock.
   - *Isolation & K8s boundaries (no merge of `feature/isolated-execution-host`):* Keep integrity, isolation, authorization, credentials, and host ownership distinct; explicitly document `setsid()`/`setpgid()` PGID caveat; reference all host entities solely by opaque handles/digests (zero OS paths/PIDs/UIDs in Web state); preserve `S/host-state.ts:1269-1308` legacy pilot-table guard.

---

### B. Upfront API, OpenAPI, AsyncAPI, Wire & MCP Contract Specification

All request and response objects are **closed** (`additionalProperties: false`). Older peers without negotiated tokens/headers never receive unsolicited fields.

| Layer / Spec file | Endpoint / Channel / Op | Request / Input contract (closed) | Response / Statuses / Idempotency |
| --- | --- | --- | --- |
| **Supervisor Stage C** (`docs/api/supervisor.openapi.yaml`, `docs/api/stage-c-workspace.schema.yaml`, `docs/api/stage-c-workspace-examples.yaml`) | `POST /v1/workspaces/{id}/integrity/{capture,advance,verify}` | `commandId` (UUID), `runId`, `hostKey`, `storeId`, `workspaceHandle`, `workspaceGeneration` (int ≥ 1), `stage` (`capture\|advance\|verify`), `verifyPhase?` (`pre_create\|pre_prompt\|post_checkpoint\|pre_resume\|terminal\|cleanup`, required iff `stage=verify`), `attempt` (int ≥ 1), `expectedBaselineGeneration` (int ≥ 0, required for `advance`/`verify`), `expectedBaselineDigest?` (64-hex), `expectedHead?` (40/64-hex), `ownedBranchRef?`, `materializationDigest?` (64-hex), `contextVectorDigest?` (64-hex), `contextMounts?` (ordered `[{ ordinal, digest, expectedHead }]`), `limits` (`{ maxSizeMiB: 1..8192, maxDurationSeconds: 1..240, maxEntries: 1..500000, worktreeConfigBytes: 1048576, provenance, digest, expiresAt }`), and **exclusive** owner fence: `{ kind: "active", assignmentId, assignmentEpoch }` **XOR** `{ kind: "retained", claimId, fence, releasedAssignmentId, releasedEpoch }` (retained valid ONLY for `verify` + `verifyPhase="cleanup"`). | `202 Accepted` + `Location: /v1/commands/{commandId}` after SQLite `accepted` commit; `200`/`202` exact replay (`x-maister-command-replayed: true`); `409 CONFLICT` on changed `request_sha256` or `command_in_progress`; `409 assignment_fenced` on stale epoch; `400`/`422` on schema/mixed-claim error. Terminal receipt via `GET /v1/commands/{id}` & `workspace.command.terminal` (`<= 16 KiB`): echoes bound identity, `requestSha256`, `bootId`, `stage`, `verifyPhase?`, `generation`, `verdict` (`clean\|changed\|indeterminate`), `reasonCodes` (bounded allowlist), `baselineDigest`, `sourceDigest`, `sourceEntryCount`, `materializationDigest?`, `contextVectorDigest?`, `head`, `branch`, `gitIdentity`, `indexDigest`, `indexContentDigest`, `historyDigest`, `gitConfigDigest`, `worktreeConfigDigest`, `refs`, `changedPaths` (capped ≤ 100 safe rel paths), `integrityLimit?` (`WorkspaceIntegrityLimit`), `counters` (`{ entries, bytes, durationMs }`), `receiptDigest` (64-hex). |
| **Supervisor Stage C** (`supervisor.openapi.yaml`, `stage-c-workspace.schema.yaml`) | `POST /v1/workspaces/{id}/prepare` *(extended)* | Existing `stageCPrepare` schema + optional `branch?: { ref: "refs/heads/maister-op/<runId>", exclusive: true }` (requires `workspace.prepare.branch.v1`, `mode="ownWorktree"` only) + optional `companyId?: string` (P5, requires `workspace.prepare.company.v1`, `mode="emptyDirectory"` only, mutually exclusive with `repositoryId`). | Existing `202` + `workspace.command.terminal`; echoes `ownedBranchRef?` on `ownWorktree` and `companyId?` on company `emptyDirectory`. `409 branch_already_exists` if branch ref already exists. |
| **Supervisor Stage C** (`supervisor.openapi.yaml`, `stage-c-workspace.schema.yaml`) | `POST /v1/workspaces/{id}/preserve` & `/release` *(extended)* | Add `disposition: "diagnostic_archive"` (requires `workspace.retained.diagnostic.v1`) valid for `emptyDirectory`, `readOnlyCheckout`, and `ownWorktree`. `release` payload MUST satisfy `preserved.payload === (released.payload - 'proof' - 'dispositionId')`. | `preserve` terminal result echoes all `released.payload` keys + `handle`, `diagnosticManifestId` (UUID), `evidenceObjectIds` (UUID[]), `evidenceDigest` (64-hex), plus optional `retainedCommit`/`retainedRef` (`ownWorktree` only). `release` terminal result echoes `released.payload` + `handle`, `removed: true`, `gitRegistration: "removed" \| "never_registered"` and MUST omit `retainedCommit`/`retainedRef`/`baseline`/`empty`/`diagnosticManifestId`/`evidenceObjectIds`/`evidenceDigest`. |
| **Supervisor Capabilities** (`supervisor.openapi.yaml`, `R/structured-ask-capability.ts`) | `GET /capabilities` | Opt-in header `x-maister-operational-workspace: 1` (requires `x-maister-capability-profile: 2` + `x-maister-execution-host-key`). Update `Vary` header to include `x-maister-operational-workspace`. | Adds optional `operationalWorkspace?: { version: 1, diagnosticArchive: boolean, worktreeBranch: boolean, companyWorkspace: boolean }` (requires `hostKey`, `bootId`, `storeId`). Added to `ALLOWED_CAPABILITY_KEYS`, `ExecutionHostCapabilitiesWire`, `parseExecutionHostCapabilities`, `E/registrar.ts`, `E/capability-refresh.ts`, `E/capability-evidence.ts` (`stripStaleCapabilityEvidenceSql`), `W/supervisor-client.ts`, `S/connector/read-dispatch.ts`. Also advertise `workspaceProtocol: [1]` when `company.execution.v1` is enabled even if `workspaceSources.size === 0`. |
| **Supervisor Workload (P5)** (`supervisor.openapi.yaml`) | `POST /_workload/company-bindings`, `POST /_workload/company-facade/{companyId}`, `POST /_workload/company-runner-checks` | Closed payloads mirroring `/_workload/project-bindings`, `/_workload/project-facade/{projectId}`, `/_workload/project-runner-checks`, keyed by `companyId` + `grantRevision` + `bindingDigest` (zero `projectId`); facade probe uses `MAISTER_MCP_TOOLSET=company`. | `200` with `{ applied: true, revision, digest, action: "install"\|"remove" }` / facade probe verdict / runner smoke receipt. `403`/`409` on cross-company or stale revision. |
| **Channel & Catalog** (`R/execution-host-operations.json`, `R/execution-host-channel.schema.json`, `docs/api/execution-host-channel.openapi.yaml`, `docs/api/async/execution-host-channel.asyncapi.yaml`, `docs/api/async/execution-host-events.asyncapi.yaml`) | 3-way schema parity + `R/command-kinds.ts` | `COMMAND_KINDS` +3 (`25 → 28`): `workspace.integrity.{capture,advance,verify}`. Workload catalog +4 ops +5 tokens (`64` ops + `17` tokens = `81` → `90 / 128` workload, `96 / 128` hello): `sendWorkspaceIntegrityCommand` + `workspace.integrity.v1`; variant tokens `workspace.retained.diagnostic.v1`, `workspace.prepare.branch.v1`; P5 `applyCompanyBinding`, `probeCompanyFacade`, `checkCompanyRunner` + `company.execution.v1` + `workspace.prepare.company.v1`. `S/connector/enrollment.ts:30` `replyLimit: 4096 → 16384`. | Strict 3-way deep equality preserved. `directOnly` stays **6** (`writeSharedMedia` + 5 `*Stand*`). `execution-host-events.asyncapi.yaml` adds `workspacePreserveCommandId` source tag on `runtime_object.available` and integrity receipt shape on `workspace.command.terminal`. `STAGE_C_REQUIRED_OPERATIONS` in `scripts/validate-contracts.mjs` updated (`37 → 40+`). |
| **Web REST API** (`docs/api/web.openapi.yaml`, `docs/error-taxonomy.md`) | `POST /api/projects/{slug}/agents/{agentId}/launch` | Add optional `placement?: TaskLaunchPlacement` (`auto \| default \| host:<id>`), server-derived `userId`. | `202` `{ runId, status: "Pending" }` (or `201` local); `400`/`403`/`409`/`412` with sanitized `details.reason` from §8B allowlist. |
| **Web REST API** (`docs/api/web.openapi.yaml`) | `POST /api/agents/{agentId}/event` & `POST /api/v1/ext/projects/{slug}/tasks/{taskId}/triage` | Existing closed schemas. | Return sanitized `details.reason` on refusal (`409`/`412`) without leaking paths, tokens, or raw errors. |
| **Web REST API (P5)** (`docs/api/web.openapi.yaml`) | `PUT`/`DELETE /api/admin/execution-hosts/{id}/company-grants/{companyId}`, `PUT`/`DELETE /api/execution-hosts/{id}/company-offers/{companyId}`, `PATCH /api/companies/{id}/execution-host-preferences` | Expected-revision CAS (`expectedRevision`), `hostId`, `companyId`, optional `autoPlacement`/`defaultExecutionHostId`. Requires host-admin + company `hosts:manage` (or personal host owner for offers). | `200` updated grant/offer/preference; `403` missing dual authority or personal-host offer; `409` CAS revision conflict. |
| **Web AsyncAPI & SSE** (`docs/api/async/{web-runs,operational-lifecycle,execution-host-inventory,execution-host-project-settings}.asyncapi.yaml`) | Existing SSE streams (`run-stream-provider.tsx`) | No new transport or polling. Add optional `pendingStage` (`prepare\|capture\|materialize\|advance`) and `diagnostic_archive` cleanup projection fields (content-free pointers only). | Strict `additionalProperties: false`, zero host paths/secrets/PII. |
| **External / MCP** (`docs/api/external/operations.openapi.yaml`, `mcp/src/tools.ts`) | `triage_set`, `task_create`, `task_find_by_source`, `task_source_bind`, `ask_human`, `run_delegate`, `run_plan`, `stand_operation_*` | URL-encode `slug` and `taskId` in `mcp/src/tools.ts`. Enforce `toolset: "project-run"` vs `"company"` (forbid installation toolset on remote hosts). Route `stand_operation_*` server-side to target's direct connector owner. | `202` candidate `qualificationId` on `triage_set`; `409` on stale revision; `403` on cross-project/cross-company/wrong-host token. |

---

### C. Operational Integrity, Evidence & Quarantine Contract

1. **Physical layout on supervisor (verified against `S/workspace-input-materialization.ts` & `S/http-api.ts`):**
   - `workspace.realPath` — immutable source (or empty dir). Only agent execution (`cwd = workspace.realPath`) may touch it (blocked by `sandbox-exec`/`bwrap` for `readOnlyCheckout`).
   - `{runDir}/inputs/{manifestDigest}/` — authorized sealed platform materialization (`0o444`/`0o555`), verified by `manifestDigest`.
   - `{runDir}/context/{sha256}/` — read-only detached sibling context repositories (`& 0o555`, max 64 total, 8 per step).
   - `{runDir}/adapter-homes/{sha256}/`, `{runDir}/{sessionId}.log`, `{runDir}/workload-results/`, `{stateDirReal}/turn-views/` — mutable/private runtime data, strictly outside `workspace.realPath`.
   - `{stateDirReal}/operational-integrity/` — supervisor-private baseline snapshots & checksums (`0o700`, workload user only, unreadable by connector), strictly outside all workspace, input, context, and adapter-home mounts.

2. **Exact stage & quiescence lifecycle:**
   - **`capture` (generation 0):** runs after `stageCPrepare` succeeds and **before** `stageCMaterialize`. Captures pristine `workspace.realPath` (rejecting unexplained preexisting bytes in `emptyDirectory`, verifying exact `HEAD === pinnedCommit`, `branch`, `indexDigest`, `indexContentDigest`, `historyDigest`, `gitIdentity`, `gitConfigDigest`, `worktreeConfigDigest`, owned `refs`, and `O_NOFOLLOW` tree hashes of tracked, untracked, ignored, symlink, and binary files; detects unexpected nested `.git`). Stores full manifest privately in `{stateDirReal}/operational-integrity/` and emits compact gen 0 digest.
   - **`advance` (generation `N → N+1`):** runs after `stageCMaterialize` succeeds and **before** `Pending → Running`. Requires prior generation/digest CAS. Verifies `workspace.realPath` matches gen `N` plus exact authorized declared delta (currently **empty delta** on `workspace.realPath`; zero wildcard or `.maister`/`.claude` exclusions). Captures gen 1 baseline of every materialized `{runDir}/context/{digest}/` (verifying `HEAD === mount.committish`) and binds `materializationDigest` + `inputs/{manifestDigest}/` digest map.
   - **`verify` (read-only, never advances generation):**
     - `pre_create` (turn 0, **before** `POST /sessions`), `post_checkpoint`, `pre_resume`, `terminal`, `cleanup`: require **strict full quiescence** — zero non-`released` `session_process_obligations` on any workspace sharing `real_path`, zero active `workspace.run`, and `operation_claim_id IS NULL`. Busy returns `indeterminate` / `operational_execution_not_quiescent`.
     - `pre_prompt` (subsequent turn on an already-live idle session inside `dispatchStoredAgentTurn` at `launch.ts:5100`): requires **idle-session quiescence** — zero `command_receipts` with `kind = 'session.prompt' AND phase = 'accepted'`, empty `SessionRegistry` `activePromptCommandIds`, zero active `workspace.run`, and `operation_claim_id IS NULL`.

3. **Fresh per-inspection limits (no supervisor DB access):**
   - Before issuing **each** physical inspection (`capture`, `advance`, `verify`, `evidence_capture`), Web reads committed `readIntegrityCheckSettings(db)` (`W/workspace-integrity/settings.ts`: `maxSizeMiB` default 1024 max 8192, `maxDurationSeconds` default 120 max 240, `maxEntries` default 100000 max 500000; plus hardcoded `worktree_config_bytes = 1048576`).
   - Web freezes `{ values, sources, digest, expiresAt }` into `execution_commands.payload`. A delayed/restarted new inspection attempt fetches a fresh snapshot; receipt replay never re-reads settings. Unavailable/invalid settings fail closed (`CONFIG`).

4. **Verdict, quarantine, and `diagnostic_archive` preservation:**
   - **`clean`:** complete matching scan across primary `workspace.realPath`, `inputs/{manifestDigest}/`, all `context/{digest}/`, and Git metadata (including commit-then-revert reflog drift, index content, config, owned ref).
   - **`changed`:** confirmed attributable modification. Precedence across primary + contexts: `changed > indeterminate > clean`. **Only attributable `changed` may trigger `quarantineAgentInTx`.**
   - **`indeterminate`:** missing baseline, host unavailable, live-writer conflict, `file_race`/`symlink_race`, limit exceeded (recording first limit in scan order: `WorkspaceIntegrityLimit` with `stage`, `resource`, `limitAxis`, `unit`, `observed`, `maximum`, `observedEntries`, `observedBytes`, `elapsedMs`), corrupt private store, or `shared_repository` conflict. **Never implies misconduct; never triggers false quarantine; blocks `Done` acceptance and qualification publication.**
   - **`diagnostic_archive`:** When `run.status !== "Done"` or `integrity.verdict !== "clean"` (excluding `cleanFailedCheckout`: `Failed` + `ephemeral_checkout` + `clean`), `stageCPreserve` with `disposition: "diagnostic_archive"` packs primary (and dirty contexts, plus tampered `inputs/`) locally on the supervisor via `S/operational-evidence-pack.ts` + `sealWorkspaceOutput` using `maister.operational.diagnosis.ndjson.v1` (`1 MiB` chunk, `8 MiB` pack, `256 MiB/file`, `384 MiB` total encoded, `64` reflog heads, zero remote push). For `ownWorktree`, also writes local `refs/maister/retained-archives/{handle}/{generation}/{dispositionId}`. `stageCRelease` re-verifies `proof` under lock before deleting `workspace.realPath`, expected-old private branch, and `{runDir}/{inputs,context,adapter-homes,workload-results}` (pruning context worktree registrations).

---

### D. Upfront Additive Database (`OA`/`OD`/`OC`), Canonical SQL & SQLite (`v30`/`v31`) DDL Contract

Allocate exact sequential migration numbers against the actual integration parent (shown here against `master` `13e11e1c7`: main `idx 525`, supervisor SQLite `v29`, `ADR-246`). **Never edit shipped migrations or fill historical `idx` gaps `[64, 69, 74, 75]`.** Leave Brain lineage (`0019`) untouched. All SQL CHECKs use null-safe `IS TRUE` idioms where nullable columns participate.

#### 1. Bundle `OA` — `0526_remote_operational_integrity` (Phase 1, `T10`)
- **Writer capability GUC (`W/db/writer-capability.ts`):** Add 8th default session GUC `REMOTE_OPERATIONAL_WRITER_SETTING = "maister.remote_operational_writer"` → `'v1'` to `declareWriterCapability` (covers `getDb()` pool & `configureMigrationSession` automatically; leaves legacy `maister.agent_preparation_writer = 'v2'` untouched).
- **Table `operational_workspace_resources`:**
  - `id text PK`, `run_id text NOT NULL REFERENCES runs(id) ON DELETE CASCADE`
  - `owner_kind text NOT NULL CHECK (owner_kind IN ('project','company'))`
  - `project_id text REFERENCES projects(id) ON DELETE RESTRICT`, `company_id text REFERENCES companies(id) ON DELETE RESTRICT`
  - `CHECK ((owner_kind = 'project' AND project_id IS NOT NULL AND company_id IS NULL) OR (owner_kind = 'company' AND company_id IS NOT NULL AND project_id IS NULL))`
  - `role text NOT NULL CHECK (role IN ('primary','context'))`, `ordinal integer NOT NULL CHECK (ordinal >= 0)`
  - `CHECK ((role = 'primary' AND ordinal = 0) OR (role = 'context' AND ordinal >= 0))`
  - `workspace_id text NOT NULL REFERENCES workspaces(id) ON DELETE RESTRICT` *(always linked to the run's `workspaces` row, including company rows once `OC` ships)*
  - `execution_host_id text NOT NULL REFERENCES execution_hosts(id) ON DELETE RESTRICT`, `host_store_id text NOT NULL CHECK (length(host_store_id) BETWEEN 1 AND 128)`
  - `execution_workspace_id text CHECK (execution_workspace_id IS NULL OR execution_workspace_id ~ '^ws_[0-9a-f]{32}$')`, `workspace_generation integer NOT NULL CHECK (workspace_generation >= 1)`
  - `resource_kind text NOT NULL CHECK (resource_kind IN ('worktree','ephemeral_checkout','plain_directory'))`
  - `context_project_id text REFERENCES projects(id) ON DELETE RESTRICT`, `context_slug text`, `CHECK ((role = 'primary' AND context_project_id IS NULL AND context_slug IS NULL) OR (role = 'context' AND context_project_id IS NOT NULL AND length(context_slug) BETWEEN 1 AND 128))`
  - `owned_branch_ref text CHECK (owned_branch_ref IS NULL OR owned_branch_ref ~ '^refs/heads/maister-op/[A-Za-z0-9._-]{1,128}$')`
  - `pinned_commit text CHECK (pinned_commit IS NULL OR pinned_commit ~ '^([0-9a-f]{40}|[0-9a-f]{64})$')`
  - `context_vector_digest text CHECK (context_vector_digest IS NULL OR context_vector_digest ~ '^[0-9a-f]{64}$')`
  - `removed_at timestamptz`, `created_at timestamptz NOT NULL DEFAULT now()`, `updated_at timestamptz NOT NULL DEFAULT now()`
  - `UNIQUE (run_id, role, ordinal)`; index on `(workspace_id, role)`.
- **Table `operational_integrity_observations` (append-only):**
  - `id text PK`, `run_id text NOT NULL REFERENCES runs(id) ON DELETE CASCADE`
  - `resource_id text NOT NULL REFERENCES operational_workspace_resources(id) ON DELETE RESTRICT`
  - `command_id text NOT NULL UNIQUE REFERENCES execution_commands(id) ON DELETE RESTRICT`
  - `execution_host_id text NOT NULL REFERENCES execution_hosts(id) ON DELETE RESTRICT`, `host_store_id text NOT NULL`, `boot_id text NOT NULL`
  - `assignment_id text NOT NULL REFERENCES execution_assignments(id) ON DELETE RESTRICT`, `assignment_epoch integer NOT NULL CHECK (assignment_epoch >= 1)`
  - `retained_claim_id text CHECK (retained_claim_id IS NULL OR length(retained_claim_id) BETWEEN 1 AND 128)`
  - `stage text NOT NULL CHECK (stage IN ('capture','advance','verify'))`
  - `verify_phase text CHECK ((stage = 'verify' AND verify_phase IN ('pre_create','pre_prompt','post_checkpoint','pre_resume','terminal','cleanup')) OR (stage <> 'verify' AND verify_phase IS NULL))`
  - `attempt integer NOT NULL CHECK (attempt >= 1)`
  - `prior_generation integer CHECK ((stage = 'capture' AND prior_generation IS NULL) OR (stage = 'advance' AND prior_generation IS NOT NULL AND prior_generation >= 0) OR (stage = 'verify' AND prior_generation IS NULL))`
  - `generation integer NOT NULL CHECK (generation >= 0 AND (stage <> 'capture' OR generation = 0) AND (stage <> 'advance' OR generation = prior_generation + 1))`
  - `baseline_digest text NOT NULL CHECK (baseline_digest ~ '^[0-9a-f]{64}$')`
  - `materialization_digest text CHECK (materialization_digest IS NULL OR materialization_digest ~ '^[0-9a-f]{64}$')`
  - `context_vector_digest text CHECK (context_vector_digest IS NULL OR context_vector_digest ~ '^[0-9a-f]{64}$')`
  - `limits_snapshot jsonb NOT NULL`, `limits_digest text NOT NULL CHECK (limits_digest ~ '^[0-9a-f]{64}$')`
  - `verdict text NOT NULL CHECK (verdict IN ('clean','changed','indeterminate'))`
  - `reason_codes text[] NOT NULL DEFAULT '{}'`, `integrity_limit jsonb`, `counters jsonb NOT NULL`
  - `receipt_digest text NOT NULL CHECK (receipt_digest ~ '^[0-9a-f]{64}$')`, `outbox_sequence bigint NOT NULL CHECK (outbox_sequence >= 0)`, `observed_at timestamptz NOT NULL`
  - `UNIQUE (resource_id, stage, attempt)`; partial `UNIQUE (resource_id, generation) WHERE stage IN ('capture','advance') AND verdict = 'clean'` (guarantees at most one accepted baseline successor per generation).
  - Trigger `guard_operational_integrity_observation_immutable`: blocks `UPDATE` and `DELETE` (`23514`, except cascade on `runs` deletion only when no protected commands exist) and requires `current_setting('maister.remote_operational_writer', true) = 'v1'` on `INSERT`.
- **Widened CHECKs & ZERO `execution_command_requests` edits:**
  - `execution_commands_kind_check`: add `'workspace.integrity.capture'`, `'workspace.integrity.advance'`, `'workspace.integrity.verify'`. (Non-secret integrity envelopes stored directly in `execution_commands.payload` via `E/redact.ts` — **do NOT modify `execution_command_requests`**!)
  - `runs_operational_baseline_check`: allow `version = 1` OR `operational_ephemeral_baseline_v2_valid(...)` OR `operational_host_baseline_v3_valid(operational_integrity_baseline)`.
  - **V3 Baseline JSONB (`operational_host_baseline_v3_valid`):** requires `version = 3`, `generation >= 0` (int), `resourceKind IN ('worktree','ephemeral_checkout','plain_directory')`, `capturedAt` (valid timestamptz), `head` (`null` or 40/64-hex — preserving `qualification.ts:833`!), `branch` (`null` or string), `observationId` (non-empty), `baselineDigest` (64-hex), `sourceDigest` (64-hex), `sourceEntryCount` (int ≥ 0), `materializationDigest` (`null` or 64-hex), `contextVectorDigest` (`null` or 64-hex), `owner` (`{ kind: "execution_host", executionHostId, hostStoreId, scopeKind: "project"|"company", scopeId, resourceId, workspaceId, workspaceHandle, workspaceGeneration }`), plus Git metadata fields (`gitIdentity`, `indexDigest`, `indexContentDigest`, `historyDigest`, `gitConfigDigest`, `worktreeConfigDigest`, `refs`). Zero raw host paths!
- **Canonical SQL updates (`OA`, regenerated via `db:canonical-sql`):**
  1. `operational_host_baseline_v3_valid(jsonb)` (new).
  2. `guard_stage_c_workspace_command.sql`: immutability + owner checks for `workspace.integrity.{capture,advance,verify}` (active assignment OR released+claimed retained assignment for `verify` + `verifyPhase='cleanup'`); for `host_owned` operational runs (and company Flows in `OC`), require succeeded `clean` `capture(0)` before `workspace.materialize`, and require succeeded `clean` `advance(gen >= 1)` + V3 baseline `generation >= 1` before `session.create`/`session.prompt`.
  3. `guard_addressed_stop_owner.sql`: widen L24-25 to include `run.run_kind = 'agent' AND run.agent_kind IN ('code_delivery','operational')`.
  4. `guard_addressed_stop_before_execution.sql`: add `'workspace.integrity.capture'`, `'workspace.integrity.advance'` (keep `verify` allowed during cleanup only).
  5. `check_operational_run_state.sql`: accept `version = 3` via `operational_host_baseline_v3_valid`; also validate company Flows (`run_kind = 'flow' AND company_id IS NOT NULL`) whenever `operational_integrity_baseline` or `operational_cleanup` is non-null.
  6. `guard_operational_run_snapshot.sql`: dedicated V3 branch requiring `current_setting('maister.remote_operational_writer', true) = 'v1'`, forbidding V1/V2 ↔ V3 switching or nulling, freezing `owner`, `resourceKind`, `capturedAt`, `head`, `branch`, `sourceDigest`, `sourceEntryCount`, and Git metadata, while verifying `NEW.generation = OLD.generation + 1` and `NEW.observationId`/`baselineDigest`/`materializationDigest`/`contextVectorDigest` against a committed `clean` `operational_integrity_observations` row (`stage = 'advance'`, `prior_generation = OLD.generation`, `generation = NEW.generation`).
  7. `guard_workspace_requirements_before_effect.sql`: ensure `capture → materialize → advance` order holds for operational runs even with empty `dependency_setup_keys`.
  8. `specialist_cancellation_command_guard` (`_triggers.sql:128`): block `workspace.prepare`, `workspace.materialize`, `workspace.run`, `workspace.integrity.capture`, `workspace.integrity.advance` when specialist cancellation intent is set.
  9. `project_host_preparation_source.sql` & `project_host_retry_source.sql` & `guard_project_specialist_replacement_retry.sql`: support `local_direct` secondary hosts on `source_kind = 'remote'` when `capabilityEvidence.storeId` is present; allow pre-prepare failure replacement retry when `workspace.prepare` failed (`execution_workspace_id IS NULL`) with zero prompt/dispatch commands; fence any unsettled `workspace.prepare`/`materialize`/`integrity.*` on `source.id`.

#### 2. Bundle `OD` — `0527_remote_operational_disposal` (Phase 2, `T17`)
- **Table alterations (zero new tables):**
  - `workspaces_preservation_outcome_check` (`schema.ts:7461-7464`): add `'diagnostic_archived'` alongside `'not_needed'`, `'ref_created'`, `'snapshot_created'`, `'legacy_unknown'`.
  - Partial index `execution_runtime_objects_diagnostic_available_idx` on `execution_runtime_objects(run_id) WHERE kind = 'diagnostic' AND state = 'available'`.
- **Canonical SQL updates (`OD`):**
  1. `guard_retained_workspace_archive.sql`: allow `disposition = 'diagnostic_archive'` for `ownWorktree`, `readOnlyCheckout`, and `emptyDirectory`; verify exact `preserved.payload = (released.payload - 'proof' - 'dispositionId')`, `preserved.result @> (released.payload || jsonb_build_object('handle', ...))`, valid `diagnosticManifestId` (UUID), `evidenceObjectIds` (non-empty UUID array), `evidenceDigest` (64-hex), and optional `retainedCommit`/`retainedRef` (`ownWorktree` only).
  2. `require_addressed_workspace_disposal_receipt.sql`:
     - Add `WHEN 'diagnostic_archive'`: require `NEW.preservation_outcome = 'diagnostic_archived'`, matching `diagnosticManifestId`/`evidenceDigest`/`proof`, `NOT (released.result ?| ARRAY['retainedCommit','retainedRef','baseline','empty','diagnosticManifestId','evidenceObjectIds','evidenceDigest'])`, `gitRegistration = 'never_registered'` (`emptyDirectory`) or `'removed'` (`readOnlyCheckout`/`ownWorktree`), `NEW.archived_commit` matching optional `retainedCommit` on `ownWorktree` (NULL otherwise).
     - Add narrow **failed-prepare reconciliation branch**: allow `OLD.ownership_kind = 'host_owned' AND OLD.execution_workspace_id IS NULL AND NEW.removed_at IS NOT NULL` ONLY when `NEW.removal_kind IN ('reconciliation','retention_gc')`, `NEW.preservation_outcome = 'not_needed'`, `NEW.archived_commit IS NULL`, AND there exists a terminal `workspace.prepare` command with `state = 'failed'` for `(OLD.run_id, OLD.id)` and zero succeeded `workspace.prepare` commands!
  3. `guard_retained_workspace_publication.sql`: explicitly reject `runs.agent_kind = 'operational'` (`operational_delivery_forbidden`).
  4. `check_operational_run_state.sql`: require `cleanup->'lease' = 'null'::jsonb` whenever a `workspaces` row exists for the run (not only `resourceKind = 'worktree'`).

#### 3. Bundle `OC` — `0528_company_execution_host_grants` (Phase 5, `T32`)
- **`workspaces` company-scope extension (reusing 100% of `workspace_input_captures` & Stage C triggers!):**
  - Alter `workspaces.project_id` to nullable; add `workspaces.company_id text REFERENCES companies(id) ON DELETE CASCADE`; alter `workspaces.branch` to nullable.
  - Add CHECK `workspaces_scope_owner_check`:
    - `(ownership_kind = 'legacy_path' AND project_id IS NOT NULL AND company_id IS NULL AND branch IS NOT NULL)`
    - `OR (ownership_kind = 'host_owned' AND project_id IS NOT NULL AND company_id IS NULL AND branch IS NOT NULL)`
    - `OR (ownership_kind = 'host_owned' AND company_id IS NOT NULL AND project_id IS NULL AND branch IS NULL AND base_commit IS NULL)`
  - Verify `workspaces_publication_owner_uq (project_id, run_id, id)` remains safe (Postgres `UNIQUE` + `run_publications.project_id NOT NULL`).
- **New tables (mirroring project host governance without sharing tables):**
  1. `execution_host_company_offers` (`host_id`, `company_id`, `revision`, `offered_by_user_id`, `offered_at`, `withdrawn_at`; PK `(host_id, company_id, revision)`; partial `UNIQUE (host_id, company_id) WHERE withdrawn_at IS NULL`; FKs to `execution_host_enrollments`, `companies`, `users`).
  2. `execution_host_company_grants` (`host_id`, `company_id`, `revision`, `offer_revision` nullable composite FK to offers, `approved_by_user_id`, `approved_at`, `binding_digest` 64-hex, `applied_at`, `binding_ack_generation`, `binding_ack_action` `'install'|'remove'`, `revoked_at`, `revoked_by_user_id`; PK `(host_id, company_id, revision)`; partial `UNIQUE (company_id, host_id) WHERE revoked_at IS NULL`).
  3. `execution_host_company_readiness` (`host_id`, `company_id`, `grant_revision`, `runner_id`, `runner_smoke_profile_digest`, `effective_profile_digest`, `ready` boolean, `reason`, `observed_at`; PK `(host_id, company_id, grant_revision, runner_id)`; FK `ON DELETE CASCADE` to grant).
  4. `execution_host_company_run_token_grants` (`token_id text PK`, `run_id`, `host_id`, `company_id NOT NULL`, `grant_revision`, `created_at`; FK to `execution_host_company_grants` — keeps `execution_host_run_token_grants.project_id NOT NULL` untouched!).
- **`companies` preference columns:** add `default_execution_host_id text REFERENCES execution_hosts(id) ON DELETE SET NULL`, `execution_host_preference_revision integer NOT NULL DEFAULT 1 CHECK (execution_host_preference_revision >= 1)`, `execution_host_auto_placement boolean NOT NULL DEFAULT false`.
- **Canonical SQL updates (`OC`):**
  1. `guard_addressed_stop_owner.sql`: allow company runs (`run.company_id IS NOT NULL AND run.project_id IS NULL`) with `host_owned` `workspaces` row (`run_kind = 'flow'` or `agent_kind = 'operational'`).
  2. `check_company_cancellation_command.sql`: block `workspace.prepare`, `workspace.materialize`, `workspace.run`, `workspace.integrity.capture`, `workspace.integrity.advance` under `company_cancellation_intent`.
  3. `guard_company_replacement_retry.sql`: fence unsettled `workspace.prepare`/`materialize`/`integrity.*` on `source.id`; verify host/store provenance continuity.
  4. `company_flow_retry_has_dispatch_witness.sql`: exclude pre-prompt `workspace.prepare`, `workspace.materialize`, `workspace.integrity.*`, `workspace.release` so pre-work company Flow retries work after preparation failures.
  5. `guard_execution_host_company_run_token_grant.sql` (new): enforce active assignment & applied `install` company grant matching `(host_id, company_id, grant_revision)`.
  6. `attention_workspaces_change_wake` / `attention_workspaces_lifecycle_wake`: switch from `notify_attention_wake('project')` to `project_or_company` so company workspace events wake company attention streams cleanly.

#### 4. Supervisor SQLite Migrations (`S/host-state.ts`, `STRICT` tables)
- **`v30` (`29 → 30`, Phase 1, `T07`):**
  - `operational_integrity_snapshots` (`id TEXT PK`, `workspace_id TEXT NOT NULL`, `workspace_generation INTEGER NOT NULL`, `resource_role TEXT NOT NULL`, `resource_ordinal INTEGER NOT NULL`, `generation INTEGER NOT NULL`, `baseline_digest TEXT NOT NULL`, `blob_rel_path TEXT NOT NULL`, `blob_sha256 TEXT NOT NULL`, `blob_size_bytes INTEGER NOT NULL`, `materialization_digest TEXT`, `context_vector_digest TEXT`, `created_at TEXT NOT NULL`, `acked_at TEXT`, `deleted_at TEXT`; `UNIQUE (workspace_id, workspace_generation, resource_role, resource_ordinal, generation)`).
  - `operational_integrity_commands` (`command_id TEXT PK`, `workspace_id TEXT NOT NULL`, `stage TEXT NOT NULL`, `verify_phase TEXT`, `attempt INTEGER NOT NULL`, `verdict TEXT NOT NULL`, `receipt_digest TEXT NOT NULL`, `snapshot_id TEXT`, `created_at TEXT NOT NULL`).
  - `operational_worktree_branches` (`workspace_id TEXT PK`, `branch_ref TEXT NOT NULL UNIQUE`, `base_commit TEXT NOT NULL`, `created_at TEXT NOT NULL`, `deleted_at TEXT`).
  - Preserve `assertSupportedHostStore` (`S/host-state.ts:1269-1308`) rejection of legacy isolation-pilot tables.
- **`v31` (`30 → 31`, Phase 5, `T33`):**
  - `host_company_bindings` (`company_id TEXT PK`, `revision INTEGER NOT NULL`, `digest TEXT NOT NULL`, `applied_at TEXT NOT NULL`, `removed_at TEXT`) — mirrors `host_project_bindings` (`S/host-state.ts:861`).

---

## 7. Lifecycle Sequence Diagrams

### 1. Admission and `Pending` operational preparation
Shows how Web admits a remote operational agent, captures pristine generation-0 baseline before materialization, seals generation 1, verifies `pre_create` before `POST /sessions`, and promotes `Pending → Running` without holding SQL locks across host I/O.

```mermaid
sequenceDiagram
    autonumber
    participant Origin as "Origin (UI/Event/Cron/Task)"
    participant Web as "Web Control Plane (PG)"
    participant Worker as "Launch & Prep Workers"
    participant Host as "Remote Supervisor B (SQLite)"

    Origin->>Web: Submit operational launch (server-derived actor)
    Web->>Web: Compile demand & verify grant/binding/runner (outside tx)
    Web->>Host: resolveWorkspaceRevision (only if repo_read/worktree)
    Host-->>Web: Observed SHA + binding revision
    Web->>Web: Tx (scheduler lock): CAS snapshot, debit host slot, insert Pending Run + assignment + workspace + resource + capture + workspace.prepare
    Web-->>Origin: 202 Pending (runId)
    Worker->>Host: workspace.prepare (idempotent commandId, epoch)
    Host-->>Worker: 202 Accepted
    Host->>Host: Canonical lock, create checkout or emptyDir (rollback on error), commit receipt + outbox
    Host-->>Web: workspace.command.terminal (handle, gen=1, observedCommit)
    Web->>Web: Load fresh readIntegrityCheckSettings (outside tx)
    Worker->>Host: workspace.integrity.capture (gen=0, limits snapshot)
    Host-->>Worker: 202 Accepted
    Host->>Host: O_NOFOLLOW scan + Git metadata, save private blob, outbox
    Host-->>Web: terminal (gen=0, verdict=clean, baselineDigest)
    Worker->>Host: Upload inputs (multiWindowUploadV2 if >8 MiB) + workspace.materialize
    Host->>Host: Write inputs/{digest}/ and context/{digest}/ (outside workspace.realPath)
    Host-->>Web: terminal (materializationGen=1, manifestDigest)
    Worker->>Host: workspace.integrity.advance (0->1, limits snapshot)
    Host->>Host: Verify exact delta + capture context baselines, outbox
    Host-->>Web: terminal (gen=1, verdict=clean, contextVectorDigest)
    Web->>Web: Record v3 baseline gen=1 -> workspacePreparationReadySql = true
    Worker->>Web: Scheduler C1: Pending -> Running, startAgentSession
    Worker->>Host: workspace.integrity.verify (verifyPhase=pre_create, strict quiescence)
    Host-->>Web: terminal (verdict=clean, gen=1)
    Worker->>Host: createSession (in-memory settings/MCP, adapter-home) -> prompt
```

### 2. Human interaction, checkpoint, and same-host continuation
Shows how `ask_human` parks the operational Run with positive process-group retirement, frees capacity, accepts a clarification answer (+ optional attachments), and resumes the original ACP session on the original supervisor.

```mermaid
sequenceDiagram
    autonumber
    participant Agent as "ACP Agent (Host B)"
    participant HostB as "Remote Supervisor B"
    participant Web as "Web Control Plane (PG)"
    participant User as "User (Browser / Inbox)"

    Agent->>Web: MCP ask_human (reTriggerMode=agent, host-stamped token)
    Web->>Web: Tx: insert hitl_requests (pending_termination), Run -> NeedsInput
    Web->>HostB: checkpointSession (original hostSessionId)
    HostB->>HostB: Cancel pending permissions, SIGTERM/SIGKILL PGID/Job, verify absence
    HostB-->>Web: Checkpoint receipt + retired process obligation
    Web->>Web: Tx: Run -> NeedsInputIdle, release assignment (checkpointed) & host slot, revoke token, activate HITL
    User->>Web: Submit answer (+ optional Ask v2 files)
    Web->>Web: Validate, claim media, bump qualification_input_revision if blocking, set resumeRequestedAt
    Web-->>User: 202 resume-queued (continuesSourceRun=true, no new Run)
    Web->>Web: Scheduler C3: reacquire agent pool + Host B slot (stay parked if B offline/full, never reroute to C)
    Web->>Web: Tx: mint new assignment epoch on Host B, issue scoped token
    Web->>HostB: workspace.integrity.verify (verifyPhase=pre_resume, strict quiescence, fresh limits)
    HostB-->>Web: terminal (verdict=clean, gen=1)
    Web->>HostB: createSession (resumeSessionId=original ACP ID) -> deliver stored answer once
    HostB-->>Web: session.active + prompt accepted (Run -> Running)
```

### 3. Terminal acceptance, Triager qualification publication, and downstream Flow
Shows how Web establishes quiescence and integrity before atomically publishing a Triager candidate assessment and triggering an independently placed downstream Flow on Host B or Host C.

```mermaid
sequenceDiagram
    autonumber
    participant HostB as "Remote Supervisor B"
    participant Web as "Web Control Plane (PG)"
    participant HostC as "Eligible Supervisor C"

    HostB-->>Web: MCP triage_set (requestKey, expectedRevs) -> 202 candidate qualificationId
    HostB-->>Web: Terminal agent output (operational_v1, confirmed other ref = qualificationId) + session.exited
    Web->>HostB: Verify listSessionsForRun + zero live process obligations
    Web->>HostB: workspace.integrity.verify (verifyPhase=terminal, strict quiescence, fresh limits)
    HostB-->>Web: terminal (verdict=clean, baselineGen=1)
    Web->>HostB: resolveWorkspaceRevision (re-observe target tip outside tx)
    HostB-->>Web: Current tip SHA
    Web->>Web: Tx (single atomic CAS): check grant, inputRev, tip==frozenSha==baseline.head, valid result, clean integrity, publish candidate -> accepted, commit operational_terminal (Done), revoke token, release assignment & slot, arm operational_cleanup
    alt auto_enqueue permits & task intent allows
        Web->>Web: After commit: acceptVersionedSchedulerTaskLaunch (key=qualification:{id}:attempt:{n})
        Web->>Web: Independent placement selects Host C (or B)
        Web->>HostC: resolveWorkspaceRevision (re-confirm tip on C) + workspace.prepare -> Flow step 1
    else auto_enqueue=off or held
        Web->>Web: Leave task launchable/held (no automatic Flow)
    end
```

### 4. Retained cleanup and `diagnostic_archive` disposal
Shows how `operational-remote-disposition.ts` verifies quiescence, seals diagnostic bytes locally via `sealWorkspaceOutput` + `runtime-object-projector` 5th branch when needed, and removes the workspace, branch, contexts, and runtime directories using a verified disposal receipt.

```mermaid
sequenceDiagram
    autonumber
    participant GC as "operational-disposition (Web)"
    participant Web as "PostgreSQL"
    participant HostB as "Remote Supervisor B"

    GC->>Web: Claim lifecycle lock on workspaces (retention_gc), operational_cleanup state -> preserving
    GC->>Web: Verify no active assignment, open HITL, or competing non-cleanup commands
    GC->>HostB: listSessionsForRun + workspace.integrity.verify (verifyPhase=cleanup, retained claim/fence, fresh limits)
    HostB-->>GC: terminal (verdict = clean | changed | indeterminate)
    alt Run != Done or verdict != clean (excluding cleanFailedCheckout)
        GC->>HostB: stageCPreserve (disposition=diagnostic_archive, claimId, fence, quiescenceId)
        HostB->>HostB: Pack maister.operational.diagnosis.ndjson.v1 locally via sealWorkspaceOutput (workspacePreserveCommandId), no remote push
        HostB-->>Web: runtime_object.available -> 5th projector branch catalogues diagnostic intent
        HostB-->>GC: terminal (dispositionId, diagnosticManifestId, evidenceObjectIds, evidenceDigest, proof)
    else Clean disposable
        GC->>HostB: stageCPreserve (empty_verified | clean_verified | archive)
        HostB-->>GC: terminal (dispositionId, proof)
    end
    GC->>Web: Persist evidenceIds (if any) & preserve receipt
    GC->>HostB: stageCRelease (dispositionId, proof, claimId, fence)
    HostB->>HostB: Re-verify proof under lock, delete expected-old branch, remove workspace + {runDir}/{inputs,context,adapter-homes,workload-results}, prune context worktrees
    HostB-->>GC: terminal (removed=true, gitRegistration)
    GC->>Web: Tx: set workspaces.removed_at (trigger checks receipt), operational_cleanup -> released, finalize lifecycle claim, emit run.operational_cleanup_changed
```

---

## 8. Error, Recovery & Diagnostics Matrix

### A. Crash, disconnect, and concurrency recovery windows (all 18 required scenarios)

| # | Scenario / crash window | Durable witness | Recovery owner | Allowed next action & invariant |
| --- | --- | --- | --- | --- |
| R01 | **Web restart** (any stage: `Pending` prep, `Running`, `NeedsInput`, terminal, cleanup) | `runs`, `execution_assignments`, `execution_commands`, `operational_workspace_resources`, `agent_turns`, `runs.operational_cleanup` | `launch-worker.ts`, `E/recovery.ts`, `continuation-worker.ts`, `agent-question.ts`, `sweepOperationalDispositions` | Reconcile persisted `commandId` via `GET /v1/commands/:id` and outbox replay before resending. Never invent a second Run or re-run an unknown-outcome prompt. |
| R02 | **Supervisor restart** during active execution or scan | `S/host-state.ts` `command_receipts`, `session_process_obligations` (`os_boot_identity`), `operational_integrity_snapshots`, `runtime_objects` | `S/http-api.ts:926-968` boot recovery + `E/recovery.ts` + `E/workspace-prepare-delivery.ts` | Release prior-boot obligations; reject unstarted `session.prompt` as `turn_lost`; drop orphan `.tmp` integrity blobs; reconcile workspace commands only when Web replays the same `commandId`. New `bootId` requires capability refresh; never rewrite historical proof. |
| R03 | **Temporary network disconnection** (direct, WSS, or HTTPS poll) | Outbox sequence + `ack_ranges`, `execution_host_delivery` lease, `execution_commands` | `S/connector/{channel,poll-channel}.ts`, `E/transports/{wss-gateway,https-poll}.ts`, `E/events/ingest.ts` | Wait-budget timeout never proves failure. Reconnect refreshes lease/diagnostics, replays missed outbox events from cursor, reconciles accepted `commandId`s. Parked `NeedsInputIdle` stays queued on original host (never rerouted to idle Host C). |
| R04 | **Lost command acknowledgements** (after host commit, before Web records ACK) | `state.sqlite` `command_receipts`, `runtime_event_outbox` (`workspace.command.terminal`) | `E/workspace-prepare-delivery.ts`, `E/recovery.ts`, `E/transports/wss-gateway.ts` | Replay/lookup same `commandId`; host returns original receipt (`x-maister-command-replayed: true`). For `stageCRelease`, positive `removed=true` receipt settles DB; never infer removal from `ENOENT`. |
| R05 | **Duplicate command delivery** | Same `commandId` + canonical `request_sha256` | `S/command-receipts.ts`, `S/workspace-prepare-api.ts` | Identical payload replays existing receipt or joins `inflight` (`409 command_in_progress` does not burn `maxAttempts`). Different payload under same `commandId` fails with `409 CONFLICT`. |
| R06 | **Driver reassignment** (Web replica A dies, replica B takes over) | `execution_assignments.epoch`, `execution_commands.payload`, `workspaces.lifecycle_operation_*` | `E/deliverer.ts`, `E/transports/ledger-control.ts`, `E/prompt-owner-recovery.ts` | Replica B reconstructs exact non-secret workspace/integrity request from `execution_commands.payload` (or `execution_command_requests` for private kinds `session.steer`/`mcp.prepare`) and reconciles before sending. |
| R07 | **Stale assignment epochs** | `execution_assignments.epoch`, `state.sqlite` `run_fences` | `S/execution-fence.ts`, `CAN/guard_stage_c_workspace_command.sql`, `E/events/workspace-prepare-projector.ts` | Host rejects commands carrying `epoch < fence` with `409 assignment_fenced`. Fenced driver yields immediately with zero successor writes. Historical terminal receipts still project safely for evidence/cleanup. |
| R08 | **Workspace generation conflicts** | `workspaces.workspace_generation`, `operational_integrity_observations (resource_id, generation)` partial UNIQUE | `CAN/guard_operational_run_snapshot.sql`, `S/operational-integrity.ts` | `advance` requires exact `prior_generation` + `expectedBaselineDigest` CAS. Conflicting or skipped generation fails closed; `generation = 0` can never dispatch `session.create`/`session.prompt`. |
| R09 | **Interrupted preparation** (`workspace.prepare` partial checkout / crash before capture) | `execution_commands` (`workspace.prepare`), `state.sqlite` `workspaces`, `operational_worktree_branches` | `S/prepare-owned-workspace.ts` (rollback), `E/workspace-prepare-delivery.ts`, `E/events/workspace-prepare-projector.ts` | If `stageCPrepare` fails (`assertOwner()` / Git error), supervisor atomically removes the newly created uncommitted checkout/branch before returning `rejected`; Postgres leaves `execution_workspace_id = NULL`, settles `Pending → Failed`, and marks `removed_at` via the failed-prepare reconciliation branch in `require_addressed_workspace_disposal_receipt`. Late `succeeded` after `Stop` lands as `cleanupOnly: true` and arms retained disposal. |
| R10 | **Interrupted materialization** (crash between `capture(0)` and `advance(1)`) | `operational_integrity_observations` (gen 0), `workspace_input_captures`, `.staging-{id}` in `{runDir}/inputs` | `E/workspace-input-recovery.ts`, `S/workspace-input-materialization.ts:586-594` | `stageCMaterialize` removes its own `.staging-{id}` and replays from immutable `workspace_input_captures`. `advance(1)` requires exact matching gen 0 + full `inputs/` + `context/` verification. |
| R11 | **Cancellation before ACP startup** (`Pending` or post-prep before `session.create`) | `execution_assignments.addressed_stop_requested_at`, `stopWorkspacePreparation`, cancellation triggers | `E/workspace-stop.ts`, `CAN/guard_addressed_stop_{owner,before_execution}.sql`, `recoverAddressedAgentStop` (`system-sweeps.ts`) | SQL triggers block new `prepare`/`materialize`/`run`/`integrity.{capture,advance}`/`session.create`/`prompt`. Late prep receipt lands as `cleanupOnly: true`. Finalize `Abandoned` and arm cleanup if handle exists. |
| R12 | **Cancellation during execution** (`Running` with active ACP session) | `session.delete` command, `session_process_obligations` | `W/agents/finalization.ts:1814-1873`, `W/agents/execution-quiescence.ts`, `S/execution-fence.ts` | `SIGTERM` → 5s grace → `SIGKILL` to `-pgid` (or Windows Job); wait for positive absence before finalizing `Abandoned`, verifying integrity, and arming cleanup. |
| R13 | **Cancellation while awaiting user input** (`NeedsInput` or `NeedsInputIdle`) | `hitl_requests` (`supersededAt`), `runs.status`, `session.checkpoint` | `W/agents/finalization.ts`, `W/services/agent-question.ts`, `W/runs/keepalive-sweeper.ts` | `NeedsInput`: terminate & verify retirement first. `NeedsInputIdle`: supersede open HITL, finalize `Abandoned`, arm cleanup (no respawn). Late answer receives `409`/`410`. |
| R14 | **Unknown process state** (expired claim, missing heartbeat, host unreachable, or `process_group_active`) | `session_process_obligations.phase = 'unproven' \| 'registered'` | `E/host-capacity-evidence.ts` (`retainedExecutionRisk`), `W/agents/execution-quiescence.ts`, `W/gc/operational-disposition.ts` | Expired claim/heartbeat **never** proves process exit. Retain host slot risk, block strict-quiescence `verify` and destructive disposal until positive retirement (`ESRCH` / `ps` / new `os_boot_identity` / operator `declare-execution-host-loss.ts`). |
| R15 | **Failed evidence preservation** (disk full, `file_race`, `> 384 MiB` encoded, `> 256 MiB/file`, `> 64` reflog heads, host offline) | `runs.operational_cleanup` (`state: 'retry' \| 'exhausted'`, `errorCode`, `integrityLimit`) | `W/gc/operational-remote-disposition.ts` | Abort `stageCRelease`; retain workspace, contexts, and runtime intact. Do **not** alter committed `runs.status` or `operational_terminal`. Backoff `1 / 5 / 30 / 120` min (5 attempts); after 5, enter `exhausted` and surface operator rearm. |
| R16 | **Failed workspace disposal** (`stageCRelease` error, root swap, lock busy, host offline) | `workspaces.lifecycle_operation_*`, `runs.operational_cleanup`, `CAN/hold_retained_workspace_archive.sql` | `W/gc/operational-remote-disposition.ts` | `operation_busy` defers **without** burning an attempt (`W/gc/operational-disposition.ts:637-640`). Other errors follow 5-attempt backoff. Trigger `require_addressed_workspace_disposal_receipt` prevents setting `removed_at` without matching verified receipt. |
| R17 | **Retry after terminal failure** (`pre_work_retry`, `fresh_qualification`, native replacement) | `agent_retry_intents`, `runs.retry_of_run_id`, `HostPreparationSource` | `W/agents/{retry,retry-preparation,retry-guards,project-specialist-retry,company-retry}.ts` | Compare preview digest, source pin, runner, and strategy under lock. Retry creates a **new** Run ID with `retry_of_run_id`. Fence unsettled `workspace.*` on source Run; never infer safety to retry after observed/unknown external effect. |
| R18 | **Startup reconciliation & garbage collection** | `operational_cleanup_progress` keyset cursor, `execution_commands`, `execution_runtime_objects`, `state.sqlite` `runtime_objects` | `system-sweeps.ts`, `sweepOperationalDispositions`, `E/runtime-object-retention.ts`, `S/http-api.ts:926-968` | Keyset cursor rotates past poison/exhausted rows (batch 100). Generic GCs (`workspace-gc`, `workspace-reconciler`, `ephemeral-agent-gc`, `plain-agent-directory-gc`, `context-mount-gc`, `agent-materialization-gc`) exclude `operational` **and** company flows. |

*Additional HITL/external-effect invariants:*
- **Legacy reasonless `410` on HITL permission reply:** preserve the saved answer for the settling owner (never drop user intent or auto-approve a tool permission from a business clarification answer).
- **External-effect reconciliation (`core:github-intake-{gh,mcp}`):** stable `task_external_sources` UNIQUE `(project_id, source_kind, source_instance, external_id)` + `task_find_by_source` / `task_source_bind` + packaged pending/completion issue comment markers scoped to project & immutable GitHub identity. Orphan pending marker, unknown network error, or competing owner blocks creation until human reconciliation; never expire markers or repeat comments blindly.

### B. Safe EN/RU operator reason families (zero paths, secrets, tokens, or raw URLs)

| Category | Exact sanitized reason codes | UI / operator guidance |
| --- | --- | --- |
| Authorization / binding | `execution_host_not_authorized`, `project_binding_required`, `company_host_grant_required`, `company_host_offer_required`, `company_binding_required`, `context_project_grant_required`, `stand_connector_route_unavailable` | Direct authorized admins to host grants/bindings or personal host offers; never reveal unowned host or company names. |
| Host availability / capacity | `execution_host_unavailable`, `execution_host_draining`, `execution_host_capacity_exhausted`, `execution_host_runner_unavailable`, `git_source_unavailable` | Distinguish unavailable vs draining vs saturated vs missing runner vs Git unreachable (only when repo required); keep pinned `NeedsInputIdle` waiting on original host. |
| Protocol / capability / profile mismatch | `workspace_protocol_unsupported`, `operational_integrity_unsupported`, `operational_workspace_ref_required`, `read_only_process_unavailable`, `unsupported_adapter_skill_discovery`, `adapter_resume_unsupported`, `workload_probe_required`, `operational_delivery_forbidden`, `operational_combination_unsupported` | Name the exact missing capability or profile safely; link to upgrade supervisor, **Check runner**, or declare `workspace_ref`. Never substitute a weaker profile or alternate transport (`gh` ↔ MCP). |
| Source or qualification drift | `launch_source_host_unavailable`, `qualification_evidence_stale`, `qualification_stale`, `operational_context_snapshot_changed`, `retry_source_unsupported` | Show candidate vs accepted status and prompt requalification or ref check. |
| Integrity verdict & limits | `operational_integrity_refused`, `operational_context_integrity_refused`, `operational_source_changed`, `operational_history_changed`, `operational_index_changed`, `operational_owned_refs_changed`, `operational_integrity_probe_failed`, `operational_integrity_limit`, `operational_execution_not_quiescent` | Clearly distinguish attributable **Changed** (quarantine-eligible) from **Indeterminate** (limit / offline / live writer — **no** quarantine). Display `stage`, `resource`, `limitAxis`, `observed`, `maximum`, `unit` (`B`, `entries`, `ms`), linking global admins to integrity settings. |
| Preservation / cleanup failure | `operational_evidence_limit`, `operational_evidence_race`, `operational_preservation_failed`, `operational_cleanup_fenced`, `retained_disposition_required` | Keep business outcome (`Done`/`Failed`) visually independent from cleanup state. Show next retry time, authorized evidence links, expected-revision **Retry cleanup** rearm button when exhausted, or operator-intervention notice. Never offer deletion on uncertainty. |

---

## 9. SDD/TDD Methodology, Deduplicated Test Ownership Matrix, SOLID Rules & Commit Plan

### A. Strict TDD Execution Protocol (`RED → GREEN → REFACTOR`)
Every implementation task (`T05`–`T45`) follows a mandatory, non-negotiable cycle:
1. **RED:** Write the smallest authoritative failing test(s) from the Deduplicated Test Ownership Matrix (§9B) carrying the exact requirement test ID (`UT-/CT-/IT-/E2E-/QL-(EDGE-)?(ROI|ROE|ROC)-NN`). Execute it and verify it fails for the **exact expected specification violation** (never syntax/import noise or unrelated environment failures).
2. **GREEN:** Implement the minimal, spec-compliant production code matching §6A–§6D (zero speculative abstractions, zero unnegotiated wire/DB fields). Re-run the owning test until 100% green (zero skips, zero weakened assertions, zero synthetic receipts).
3. **REFACTOR:** Clean up duplication, enforce SRP/DRY/KISS boundaries (§9C), verify verbose structured logging + canary redaction (§9D), then re-run the owning test, adjacent regression suite(s), `eslint .`, and `typecheck`.
4. **Anti-triviality & minimum-overlap rules:**
   - **Zero trivial tests:** Never write getter/setter assertions, type-only checks that TypeScript already verifies, tautological mocks asserting a mock returned its stubbed value, or in-memory fake DB/Git tests for behavior governed by PostgreSQL triggers, SQLite `STRICT` schemas, or real Git commands.
   - **Minimum overlap (1:1 primary ownership):** Each of the **56** requirements has exactly **one** primary owning test ID at its lowest authoritative real boundary (pure `node:test`/vitest unit **only** for stateless codecs/hashers/parsers; real PostgreSQL + SQLite + Git + supervisor for behavioral/persistence/transport invariants; Playwright for UI/a11y/SSE; installed/live/physical for `QL-*`). Higher-level end-to-end journeys (`T20`, `T26`, `T31`, `T37`, `T43`–`T45`) verify composition and cross-boundary contracts instead of repeating lower-level unit/SQL checks.
   - **Phase review gates (`Gate 0`–`Gate 7`):** Every commit checkpoint requires an independent spec-vs-code review verifying traceability status honesty (`Planned` vs `Implemented`), zero `git diff --check` issues, zero unredacted secrets/paths, and exact test collectability.

### B. Deduplicated 56-Row TDD Test Ownership Matrix

| Req ID | Primary Test ID(s) | Exact Owning Test File | Owning Task(s) | Authoritative Boundary (anti-overlap scope) |
| --- | --- | --- | --- | --- |
| `ROI-01` | `UT-ROI-01` | `runtime/__tests__/operational-integrity.test.ts` | `T05` | Pure `R/operational-integrity.ts` V1/V2 parity on real temp Git/FS (no Web DB) |
| `ROI-02` | `IT-ROI-02` | `supervisor/src/__tests__/operational-integrity.integration.test.ts` | `T06` | Real 2-process `withOperationalResourceLocks` ordering & Git policy |
| `ROI-03` | `IT-ROI-03` | `supervisor/src/__tests__/operational-integrity-upgrade.integration.test.ts` | `T07` | Real SQLite `v29 → v30` + private atomic `0o700` blob store outside mounts |
| `ROI-04` | `CT-ROI-04` | `scripts/execution-host-stage-d-contracts.test.mjs` | `T08` | 3-way channel schema parity, `ALLOWED_CAPABILITY_KEYS`, `90/128`, `replyLimit=16384`, legacy opt-in |
| `ROI-05` | `IT-ROI-05` | `supervisor/src/__tests__/operational-integrity.integration.test.ts` | `T09` | Real supervisor HTTP `capture(0)` + `advance(1)` + context baselines + `<=16 KiB` outbox |
| `ROI-06` | `IT-ROI-06` | `supervisor/src/__tests__/operational-integrity.integration.test.ts` | `T09` | Read-only `verify`: strict quiescence (`pre_create`/`terminal`/`cleanup`) vs idle-session (`pre_prompt`), `changed` vs `indeterminate` |
| `ROI-07` | `IT-ROI-07` | `supervisor/src/__tests__/operational-integrity.integration.test.ts` | `T09` | `commandId` replay vs `409 CONFLICT`, stale epoch `409 assignment_fenced`, gen CAS, V3 sibling-ref isolation |
| `ROI-08` | `IT-ROI-08` | `web/lib/db/__tests__/remote-operational-upgrade.integration.test.ts` | `T10` | Real PG `OA` (`0526`), V3 baseline `head`, `commandReceiptFamily="workspace"`, per-scan fresh limits in `execution_commands.payload` |
| `ROI-09` | `IT-ROI-09` | `web/lib/execution-host/__tests__/operational-profiles.integration.test.ts` | `T11` | Real supervisor over direct + WSS + HTTPS poll delivering `sendWorkspaceIntegrityCommand` + slow scan reconciliation |
| `ROI-10` | `IT-ROI-10` | `web/lib/execution-host/__tests__/operational-profiles.integration.test.ts` | `T12` | Canonical observation projection, identity/receipt validation, CAS advance, post-commit blob `acked_at` |
| `ROI-11` | `IT-ROI-11` | `web/lib/agents/__tests__/remote-operational.integration.test.ts` | `T17` | `OD` (`0527`), `sealWorkspaceOutput` + `runtime-object-projector` 5th branch, `diagnostic_archive` readback, runtime dir disposal |
| `ROI-12` | `IT-ROI-12` | `web/lib/agents/__tests__/remote-intake.integration.test.ts` | `T27` | `workspace.prepare.branch.v1` exclusive private branch create/expected-old delete & `operational_delivery_forbidden` |
| `EDGE-ROI-01` | `IT-EDGE-ROI-01` | `supervisor/src/__tests__/operational-integrity.integration.test.ts` | `T06` | Symlink leaf, root swap, `insteadOf` rewrite, `assertOwner()` partial-prepare rollback, duplicate cache lock |
| `EDGE-ROI-02` | `IT-EDGE-ROI-02` | `supervisor/src/__tests__/operational-integrity-upgrade.integration.test.ts` | `T07` | Orphan `.tmp` boot sweep, corrupt/missing blob → `indeterminate`, legacy isolation-pilot table rejection |
| `EDGE-ROI-03` | `IT-EDGE-ROI-03` | `web/lib/db/__tests__/remote-operational-upgrade.integration.test.ts` | `T10`, `T39` | Direct SQL tamper (`23514`), `materialize` before `capture(0)`, `create` at `gen=0`, V1↔V3 switch, missing GUC, cancel guard, `0525→0526` |
| `EDGE-ROI-04` | `IT-EDGE-ROI-04` | `web/lib/execution-host/__tests__/operational-profiles.integration.test.ts` | `T11` | Control timeout (`<=240s` scan), dropped WSS/HTTPS reply, lease rotation, unclaimed cleanup reject, `409 CONFLICT` |
| `EDGE-ROI-05` | `IT-EDGE-ROI-05` | `web/lib/execution-host/__tests__/operational-profiles.integration.test.ts` | `T12`, `T38` | Duplicate/out-of-order outbox, forged `hostKey`/`storeId`/bootId, superseded assignment hold, Web+supervisor restart |
| `EDGE-ROI-06` | `IT-EDGE-ROI-06` | `web/lib/agents/__tests__/remote-operational.integration.test.ts` | `T17` | `384 MiB`/`file_race` aborts release, lagging `runtime_object.available` after `removed_at`, failed-`stageCPrepare` handle-less removal |
| `EDGE-ROI-07` | `IT-EDGE-ROI-07` | `web/lib/agents/__tests__/remote-intake.integration.test.ts` | `T27` | Preexisting branch refused, mutated owned ref detected, concurrent Flow cache isolation, `workspace.publish` refused |
| `EDGE-ROI-08` | `IT-EDGE-ROI-08` | `web/lib/execution-host/__tests__/operational-profiles.integration.test.ts` | `T28` | Tampered `<runDir>/context/{digest}/` → quarantine + context pack; `stageCRelease` removes & prunes sibling cache |
| `ROE-01` | `IT-ROE-01` | `web/lib/agents/__tests__/remote-operational.integration.test.ts` | `T13`, `T29` | Declaration-driven operational demand, `placement` input, `workspace: none` decoupled from Git/`git_source_unavailable` |
| `ROE-02` | `IT-ROE-02` | `web/lib/agents/__tests__/remote-operational.integration.test.ts` | `T14` | Atomic `Pending` host reservation, single slot debit, `first-effect` without task intent, `workspacePreparationReadySql`, `launch-worker` wake |
| `ROE-03` | `IT-ROE-03` | `web/lib/agents/__tests__/remote-operational.integration.test.ts` | `T15` | `prepare→capture→materialize→advance` chaining, `Pending` operational failure settlement, addressed `Stop` + `recoverAddressedAgentStop` |
| `ROE-04` | `IT-ROE-04` | `web/lib/agents/__tests__/remote-operational.integration.test.ts` | `T16`, `T20` | `cwd=null` dispatch, `pre_create`/`pre_prompt` verify, packaged skills, host-stamped tokens (incl. judge), `readAssignedHostCommandReceipt` |
| `ROE-05` | `IT-ROE-05` | `web/lib/agents/__tests__/remote-operational.integration.test.ts` | `T18`, `T20` | `preparedMode` check, atomic settlement, attributable quarantine only, `operational-remote-disposition` 5-attempt backoff + rearm |
| `ROE-06` | `E2E-ROE-06` | `web/e2e/platform-agents-remote-operational.spec.ts` | `T19`, `T40` | Real browser EN/RU UI, a11y/focus, SSE replay (zero polling), authorized redaction, independent cleanup + rearm |
| `ROE-07` | `IT-ROE-07` | `web/lib/agents/__tests__/remote-triager.integration.test.ts` | `T21` | Post-placement `task_target` observation (null `repoPath` & local), `head===frozenSHA`, `operationalReferenceEvidence` worktree-only |
| `ROE-08` | `IT-ROE-08` | `web/lib/agents/__tests__/remote-triager.integration.test.ts` | `T22` | Pinned `readOnlyCheckout` (`sandbox-exec`/`bwrap`), `core/v1.6.0` `core:triager` + `task-qualification` skill, `task.created`/`triage_requeued` |
| `ROE-09` | `IT-ROE-09` | `web/lib/agents/__tests__/remote-triager.integration.test.ts` | `T23` | `session_resume` gate, `ask_human` checkpoint + PGID/Job retirement, slot freed, permission separation, Ask v2 media |
| `ROE-10` | `IT-ROE-10` | `web/lib/agents/__tests__/remote-triager.integration.test.ts` | `T24`, `T30` | `202 resume-queued`, host-cap on `claimAgentResumeSlot`/C3, same-host `pre_resume` verify + single answer delivery, host-owned replacement retry |
| `ROE-11` | `IT-ROE-11` | `web/lib/agents/__tests__/remote-triager.integration.test.ts` | `T25`, `T26` | Atomic `triage_set` publish, `auto-launch-triaged` v2 fix, `qualification-queries` fix, `auto_enqueue=off`, B→B & B→C Flow, `fresh_qualification` |
| `ROE-12` | `IT-ROE-12` | `web/lib/agents/__tests__/remote-intake.integration.test.ts` | `T28`, `T31` | Context repos, derived refs, all origins + v2 bridge, `core:github-intake-gh` & `mcp` probes + external-effect dedup |
| `EDGE-ROE-01` | `IT-EDGE-ROE-01` | `web/lib/agents/__tests__/remote-operational.integration.test.ts` | `T13`, `T22`, `T31` | Unauthorized/incompatible/missing-`bwrap`/missing-probe refusal with sanitized `details.reason` & zero phantom Run |
| `EDGE-ROE-02` | `IT-EDGE-ROE-02` | `web/lib/agents/__tests__/remote-operational.integration.test.ts` | `T14` | 2-connection Flow/agent last-slot race; drain/revocation between admission and first `workspace.prepare` |
| `EDGE-ROE-03` | `IT-EDGE-ROE-03` | `web/lib/agents/__tests__/remote-operational.integration.test.ts` | `T15` | `Stop` mid-prep fences subsequent commands, late `cleanupOnly: true`, `Abandoned` settlement with armed cleanup |
| `EDGE-ROE-04` | `IT-EDGE-ROE-04` | `web/lib/agents/__tests__/remote-operational.integration.test.ts` | `T16`, `T30` | Expired grant pre-dispatch, `agy` skill refusal, pre-prompt tamper, stale retry preview, retry refused after external effect |
| `EDGE-ROE-05` | `IT-EDGE-ROE-05` | `web/lib/agents/__tests__/remote-operational.integration.test.ts` | `T18` | `indeterminate` (limit/offline/live) → `Failed` + NO quarantine; failed disposal preserves `Done` + `evidenceIds`, uncharged `operation_busy` |
| `EDGE-ROE-06` | `IT-EDGE-ROE-06` | `web/lib/agents/__tests__/remote-triager.integration.test.ts` | `T21`, `T25`, `T26` | Tip/task drift during triage & pre-Host-C dispatch, concurrent human assessment wins, `core/v1.3.0` vs `core/v1.6.0` separation |
| `EDGE-ROE-07` | `IT-EDGE-ROE-07` | `web/lib/agents/__tests__/remote-triager.integration.test.ts` | `T23` | `*_pending_smoke` refused, stuck child blocks `NeedsInputIdle`, business answer ≠ tool approval, legacy `410`, cancel while suspended |
| `EDGE-ROE-08` | `IT-EDGE-ROE-08` | `web/lib/execution-host/__tests__/operational-profiles.integration.test.ts` | `T24`, `T38` | Host B offline/full never reroutes to C, tampered paused workspace, `continuation-worker` 5s vs 240s scan, `>8 MiB` multi-window, mixed versions |
| `ROC-01` | `IT-ROC-01` | `web/lib/specialist-assignments/__tests__/remote-company.integration.test.ts` | `T32` | `COMPANY_ACTIONS` `hosts:manage`, `OC` (`0528`) company grant/offer/readiness/token tables (zero synthetic project) |
| `ROC-02` | `IT-ROC-02` | `web/lib/db/__tests__/remote-operational-upgrade.integration.test.ts` | `T32` | Nullable `workspaces.project_id` + `company_id` + `branch` XOR CHECK, `workspace_input_captures` reuse, company canonical SQL |
| `ROC-03` | `IT-ROC-03` | `web/lib/specialist-assignments/__tests__/remote-company.integration.test.ts` | `T32` | Admin grant/offer/preference routes enforcing dual authority, personal-host offer, expected-revision CAS |
| `ROC-04` | `IT-ROC-04` | `supervisor/src/__tests__/operational-integrity-upgrade.integration.test.ts` | `T33` | SQLite `v30 → v31` `host_company_bindings`, `/_workload/company-*`, projectless `workspaceProtocol: [1]`, `_company` `emptyDirectory` |
| `ROC-05` | `IT-ROC-05` | `web/lib/specialist-assignments/__tests__/remote-company.integration.test.ts` | `T33` | `company-placement`, `ledger-control`/`workspace-input-authority` company grants, 19 narrowed TS consumers |
| `ROC-06` | `IT-ROC-06` | `web/lib/specialist-assignments/__tests__/remote-company.integration.test.ts` | `T34` | Remote company specialist launch/intake/retry (zero `localHost`, `diagnostics` outside tx, company token grant, `!projectId` projector/stop) |
| `ROC-07` | `IT-ROC-07` | `web/lib/specialist-assignments/__tests__/remote-company.integration.test.ts` | `T35` | Remote company coordinator Flow (`runner-core`, `runner-graph`, `runner-agent`, `company-flow-*`: zero Web FS / `adoptWorkspace`) |
| `ROC-08` | `IT-ROC-08` | `web/lib/specialist-assignments/__tests__/remote-company.integration.test.ts` | `T36` | `resolveStandTargetTransport`: specialist on Host B → `stand_operation_*` routed to Host A direct connector (`directOnly = 6`) |
| `ROC-09` | `IT-ROC-09` | `web/lib/specialist-assignments/__tests__/remote-company.integration.test.ts` | `T36` | Company flow `agent-question` `flow`-pool wake, company Ask v2 answer media, `workspace-gc` exclusion, remote company cleanup |
| `ROC-10` | `IT-ROC-10, E2E-ROC-10, QL-ROC-10` | `remote-company.integration.test.ts`, `platform-agents-remote-operational.spec.ts`, `live-remote-operational.spec.ts` | `T37`, `T43`–`T45` | Full `stand-operations/v0.1.0` (`diagnostic`, `inspector`, `stand-maintenance` Flow) + CI/replica/live/physical sign-off |
| `EDGE-ROC-01` | `IT-EDGE-ROC-01` | `web/lib/db/__tests__/remote-operational-upgrade.integration.test.ts` | `T32`, `T39` | Project-only grant denied, unrelated company admin/missing personal offer denied, XOR/branch SQL violation (`23514`), `0527→0528` upgrade |
| `EDGE-ROC-02` | `IT-EDGE-ROC-02` | `supervisor/src/__tests__/operational-integrity-upgrade.integration.test.ts` | `T33`, `T39` | Projectless host without `company.execution.v1` refused, cross-company binding denied, `v30→v31` preserves snapshots |
| `EDGE-ROC-03` | `IT-EDGE-ROC-03` | `web/lib/specialist-assignments/__tests__/remote-company.integration.test.ts` | `T34`, `T35` | Zero `localHost`/Web-FS/in-tx `diagnostics()`, installation toolset refused, company cancel blocks `workspace.*`, replacement retry fences unsettled prep |
| `EDGE-ROC-04` | `IT-EDGE-ROC-04` | `web/lib/specialist-assignments/__tests__/remote-company.integration.test.ts` | `T36` | Unavailable/blocked stand connector refuses launch before prepare and leaves target stand unchanged |
| `EDGE-ROC-05` | `IT-EDGE-ROC-05` | `web/lib/specialist-assignments/__tests__/remote-company.integration.test.ts` | `T36` | Cross-company media denied, dirty company `emptyDirectory` preserves `diagnostic_archive`, `workspace-gc` skips company flows |
| `EDGE-ROC-06` | `IT-EDGE-ROC-06, QL-EDGE-ROC-06` | `remote-company.integration.test.ts`, `stage-d-run-proof.ts` | `T37`, `T44`, `T45` | Revoked company grant before dispatch & during resume; physical negative controls (no PG from B, no shared FS, HTTP-only rejected, canary redaction) |

### C. SOLID, DRY, KISS & YAGNI Modularization Rules
- **SRP (do not bloat giant files):** `W/agents/launch.ts` (7,876 lines), `W/agents/finalization.ts` (1,897 lines), `W/flows/graph/runner-graph.ts` (7,000+ lines), `E/transports/wss-gateway.ts` (2,374 lines), `S/http-api.ts` (4,600+ lines). Extract cohesive, transaction-injectable (`tx`) collaborators:
  - `R/operational-integrity.ts` — DB-free integrity scanner + `WorkspaceIntegrityLimit` & V1/V2/V3 comparison core
  - `R/operational-workspace.ts` — closed Zod/TS schemas, canonical digests, `maister.operational.diagnosis.ndjson.v1` budgets
  - `S/operational-integrity-store.ts` — SQLite `v30` metadata + atomic `0o700` private blob store
  - `S/operational-integrity.ts` — `capture`, `advance`, `verify` orchestration + strict vs idle-session quiescence checks
  - `S/operational-evidence-pack.ts` — supervisor-local NDJSON packer sealing via `S/workspace-output-object.ts` (`sealWorkspaceOutput`)
  - `S/workload-company-bindings.ts` — P5 `/_workload/company-*` handlers
  - `W/agents/operational-baseline.ts` — shared typed V1/V2/V3 baseline reader & validator
  - `W/agents/operational-remote-launch.ts` — operational demand, `placementPolicy`, `Pending` host reservation helpers
  - `E/operational-integrity.ts` — fresh `readIntegrityCheckSettings` builder, command issuer, canonical observation projector
  - `W/gc/operational-remote-disposition.ts` — host-owned operational cleanup state machine
  - `E/{company-offers,company-grants,company-bindings,company-placement,company-preference,company-run-credentials}.ts` — P5 company host governance
- **DRY:** Share `R/operational-integrity.ts` across local Web and supervisor; share `S/workspace-output-object.ts` for `diagnostic_archive` sealing; share `workspaces` + `workspace_input_captures` across project and company `host_owned` runs; share `E/host-capacity.ts`, `E/capability-decision.ts`, and `E/operation-demand.ts`.
- **Boundary enforcement:** Keep `W/supervisor-client.ts` private to `E/`. Keep `E/__tests__/fixtures/runtime-data-boundary-inventory.ts` updated whenever FS imports change.

### D. Standard Logging Contract (Applies to Every Implementation Task)
Every task logs via existing Pino loggers (`level: process.env.LOG_LEVEL ?? "info"`):
- **`DEBUG`:** profile classification, demand/capability evaluation steps, lock wait/acquire/release, per-resource scan counters, backoff calculation, cursor movement, CAS attempts.
- **`INFO`:** admitted launch, `Pending → Running` promotion, integrity `capture`/`advance`/`verify` verdicts, checkpoint/resume transitions, qualification publication, preserve/release completion, company grant mutations.
- **`WARN`:** typed refusals, `operation_busy` deferrals, retryable transport waits, host pressure/drain, stale-epoch/CAS yield, `indeterminate` verdicts (with `stage`/`resource`/`limitAxis`/`unit`), legacy-peer fallback.
- **`ERROR`:** attributable `changed` violations, quarantine triggers, exhausted cleanup/continuation retries, preservation/disposal failures, digest/invariant mismatches, corrupt private store.
- **Allowed fields only:** opaque IDs (`runId`, `assignmentId`, `commandId`, `observationId`, `workspaceHandle`, `dispositionId`, `taskId`, `qualificationId`), `hostId`/`storeId` pseudonym, `bootId`, `epoch`, `generation`, `attempt`, `stage`, `verifyPhase`, `operation`, `transportMode`, `durationMs`, `reason`, `verdict`, and unit-bearing counters.
- **Strictly forbidden:** bearer tokens, invitations, `env` values, secrets, raw URLs, host filesystem paths, command arguments, prompts, file names/contents, answers, config bodies, private user identities, or unredacted `err.message`/stacks. Verified via canary-redaction assertions.

### E. Commit Plan (14 Independently Reviewable Checkpoints, 45 Tasks)

| Checkpoint | Tasks | Suggested conventional commit message | Phase Review Gate |
| --- | --- | --- | --- |
| **C0** | `T01`–`T04` (4) | `docs(agents): specify remote operational agent contracts and baseline witnesses` | **Gate 0:** `ADR-247` D1–D4 ratified, 56-req R5a counts valid (`<=12`), 3-way channel parity, RED witnesses recorded. |
| **C1a** | `T05`–`T08` (4) | `feat(supervisor): add integrity core, SQLite v30 store, and wire negotiation` | **Gate 1a:** V1/V2 byte parity, 2-process lock + rollback, `v29→v30`, all 6 `ALLOWED_CAPABILITY_KEYS` sites, `replyLimit=16384`. |
| **C1b** | `T09`–`T12` (4) | `feat(execution-host): execute and reconcile remote operational integrity` | **Gate 1b:** `OA` (`0526`), `commandReceiptFamily="workspace"`, strict vs `pre_prompt` verify, direct/WSS/HTTPS slow scan recovery (dormant). |
| **C2a** | `T13`–`T16` (4) | `feat(agents): admit, prepare, and dispatch remote directory operational runs` | **Gate 2a:** `workspace: none` decoupled from Git readiness, `launch-worker` wake, `prepare→capture→materialize→advance`, `Stop`, `pre_create`/`pre_prompt` dispatch. |
| **C2b** | `T17`–`T20` (4) | `feat(agents): settle and dispose remote repository-free operational runs` | **Gate 2b:** `OD` (`0527`), `sealWorkspaceOutput` + `runtime-object-projector` 5th branch, failed-prepare disposal, atomic settlement, **Slice S1 green**. |
| **C3a** | `T21`–`T23` (3) | `feat(qualification): launch pinned remote Triager with checkpointable HITL` | **Gate 3a:** Post-placement `task_target`, `operationalReferenceEvidence` worktree filter, `readOnlyCheckout`, `ask_human` retirement & freed slot. |
| **C3b** | `T24`–`T26` (3) | `feat(qualification): resume remote triage and launch downstream Flows` | **Gate 3b:** Same-host C3 resume, host-cap fix, atomic `triage_set`, `auto-launch-triaged` + `qualification-queries` fixes, B→C Flow, **Slice S2 green**. |
| **C4a** | `T27`–`T28` (2) | `feat(agents): support remote operational worktrees and context repositories` | **Gate 4a:** Exclusive host-private branch, no-promotion SQL guard, derived/no-ref `repo_read`, ordered context baselines & prune. |
| **C4b** | `T29`–`T31` (3) | `feat(agents): unify remote operational origins, retries, and GitHub Intake` | **Gate 4b:** All origins + `launch-v2` bridge, host-owned replacement retries, `github-intake-gh` & `mcp` dedup, **Slice S3 green**. |
| **C5a** | `T32`–`T33` (2) | `feat(company): authorize and negotiate remote company execution hosts` | **Gate 5a:** `OC` (`0528`, nullable `workspaces.project_id` + `company_id`), SQLite `v31`, default-deny grants/offers, projectless `workspaceProtocol`, 19 narrowed TS consumers. |
| **C5b** | `T34`–`T37` (4) | `feat(company): execute and recover remote company specialists and Flows` | **Gate 5b:** Specialists (`T34`), coordinator Flows in `runner-graph.ts` (`T35`), stand-connector routing + HITL/GC (`T36`), `stand-operations` (`T37`), **Slice S4 green**. |
| **C6a** | `T38`–`T39` (2) | `fix(execution-host): harden cross-profile recovery, compatibility, and upgrades` | **Gate 6a:** All 18 recovery windows, `continuation-worker` 240s scan, multi-window media, isolation seam audit, mixed versions, populated `0525→0528` & `v29→v31`. |
| **C6b** | `T40`–`T41` (2) | `docs(agents): finish localized operational UX, packaging, and EN/RU guides` | **Gate 6b:** Full EN/RU UI/a11y/SSE, `deploy/` `0o700` packaging + 3-way nginx parity, `$aif-docs`, `validate:docs:all` + `site-docs:validate` green. |
| **C7** | `T42`–`T45` (4) | `test(execution-host): register CI lanes and qualify multi-machine execution` | **Gate 7:** 3-shard CI A/B registration, replica/installed scripts, live adapter E2E, physical 2/3-host proof, **Slice S5 sign-off**. |

---

## 10. Dependency-Ordered Implementation Tasks (`T01`–`T45`)

Complexity scale: `S` (≤ 0.5 day), `M` (1–2 days), `L` (2–4 days). **Zero `XL` tasks remain.**

### Phase 0 — Baseline Reconciliation & Frozen SDD Contracts

- [x] **T01 — Ratify `ADR-247` and R5/R5a domain analytics** `(depends on: none | complexity: M)`
  - Covers: Spec authoring for all 56 requirements (`ROI-01..12`, `EDGE-ROI-01..08`, `ROE-01..12`, `EDGE-ROE-01..08`, `ROC-01..10`, `EDGE-ROC-01..06`).
  - Deliverable: Author `docs/decisions/adr-247.md` locking decisions D1–D4 (§6A) + index entry/stub in `docs/decisions.md` + dated amendments to `ADR-237`/`ADR-238`/`ADR-243`/`ADR-246`. Author `SA/remote-operational-integrity.md`, `SA/remote-operational-execution.md`, `SA/remote-operational-company.md` verbatim from §6A (zero indented `- ` sub-bullets inside `## Expectations`, strictly `<= 12` bullets each) plus `SA/remote-operational-agents-traceability.md` (56 rows, all `Planned`, wired to §9B primary test IDs). Register `remote-operational-agents` in `scripts/validate-requirement-coverage.mjs`, `scripts/validate-docs-indexes.mjs`, `SA/README.md`, and root `package.json` (`validate:remote-operational-coverage` wired into `validate:docs:all` and `validate:contracts`). Add cross-links (not 13th bullets!) in `SA/operational-{agents,agent-lifecycle,agent-results}.md` and `SA/agent-preparation.md`.
  - RED: Run `pnpm validate:docs:all` before registration and verify a counterexample doc with a 13th indented bullet under `## Expectations` fails R5a validation.
  - GREEN: Author all docs, traceability rows, and script wiring; `pnpm validate:remote-operational-coverage` and `pnpm validate:docs:all` pass.
  - REFACTOR: Cross-link duplicated prose to single owning domain articles (R7); confirm existing `operational-agents` (34), `remote-project-execution` (60), and `scratch-input-delivery` (22) matrices are untouched.
  - Acceptance criteria: `ADR-247` D1–D4 ratified; all 56 rows `Planned` with valid §9B test IDs; `validate:remote-operational-coverage` + `validate:docs:all` green.
  - Logging: Docs-only — record validated group counts in task notes.

- [x] **T02 — Freeze OpenAPI, AsyncAPI, wire catalog, and error taxonomy contracts** `(depends on: T01 | complexity: M)`
  - Covers: Contract freeze for `ROI-04`, `ROI-05`, `ROI-06`, `ROI-11`, `ROI-12`, `ROE-01`, `ROE-06`, `ROC-03`, `ROC-04`.
  - Deliverable: Update `docs/api/supervisor.openapi.yaml`, `docs/api/stage-c-workspace.schema.yaml`, `docs/api/stage-c-workspace-examples.yaml`, `docs/api/execution-host-channel.openapi.yaml`, `docs/api/async/execution-host-channel.asyncapi.yaml`, `R/execution-host-channel.schema.json` (3-way equality), `R/execution-host-operations.json`, `docs/api/async/{execution-host-events,web-runs,operational-lifecycle,execution-host-inventory,execution-host-project-settings}.asyncapi.yaml`, `docs/api/web.openapi.yaml`, `docs/api/external/operations.openapi.yaml`, and `docs/error-taxonomy.md` verbatim from §6B and §8B. Confirm `90/128` workload entries (`96/128` hello), `directOnly = 6`, zero `execution_command_requests` edits for integrity commands, and `x-designed-*` annotations on unimplemented routes/ops so live transport parity stays green until `T08`/`T33`.
  - RED: Verify contract validator rejects invalid counterexamples (mixed active/retained claim, unknown top-level field on `/capabilities`, `generation = 0` dispatch, missing `verifyPhase` on `verify`, leaked `retainedCommit` in `release` receipt).
  - GREEN: Update all API/AsyncAPI specs + accepted/refused/late-reply examples; `pnpm validate:contracts` passes.
  - REFACTOR: Deduplicate shared integrity envelope schemas via `$ref` across OpenAPI/AsyncAPI/Stage C YAML.
  - Acceptance criteria: Strict 3-way channel schema equality; `pnpm validate:contracts` green; every §8B reason code documented in `docs/error-taxonomy.md`.
  - Logging: Docs/contract-only — record op count (`90/128` workload, `96/128` hello) and validator output.

- [x] **T03 — Freeze additive DB (`OA`, `OD`, `OC`), canonical SQL, and SQLite `v30`/`v31` contracts** `(depends on: T01, T02 | complexity: S)`
  - Covers: Schema/trigger specification for `ROI-03`, `ROI-08`, `ROI-11`, `ROC-01`, `ROC-02`, `ROC-04`.
  - Deliverable: Document `OA` (`0526`), `OD` (`0527`), `OC` (`0528` including nullable `workspaces.project_id` + `workspaces.company_id` + `branch` XOR CHECK), `operational_host_baseline_v3_valid()`, all canonical SQL trigger contracts (§6D), `maister.remote_operational_writer = 'v1'`, PG/supervisor lock ordering (§6A), and SQLite `v30`/`v31` `STRICT` tables in `docs/db/{operational-agents,execution-hosts,task-qualification,specialist-assignments}-domain.md` and `SA/{execution-prompt-lifecycle,workspaces}.md`. Confirm zero edits to Brain (`0019`) or shipped migrations.
  - RED: Record exact SQL counterexamples to enforce in `T10`/`T17`/`T32` (`materialize` before `capture(0)`, `session.create` at `gen=0`, V3 `advance` without clean observation row, `removed_at` without `diagnostic_archive` proof, failed `stageCPrepare` handle-less removal, `workspaces` XOR violation, `workspace.*` under cancellation intent).
  - GREEN: Add Mermaid ERDs & state diagrams (with purpose sentences, `< 25` nodes); `pnpm validate:docs` passes.
  - REFACTOR: Verify all constraint names and SQLSTATE `23514` codes match existing `CAN/` conventions.
  - Acceptance criteria: Every table, column, FK, CHECK, partial UNIQUE, and trigger in §6D documented with zero contradiction; `pnpm validate:docs` green.
  - Logging: Docs-only — record predecessor versions (`0525`, SQLite `v29`).

- [x] **T04 — Capture reproducible RED baseline witnesses and shared test harness** `(depends on: T01–T03 | complexity: M)`
  - Covers: Shared test infrastructure supporting all `IT-*` and `E2E-*` suites.
  - Deliverable: Create `web/test-support/remote-operational.ts` wrapping `web/test-support/real-supervisor.ts`, `web/test-support/pg-container.ts`, and existing Stage D outbound WSS/HTTPS connector fixtures, with deterministic barriers for host acceptance, lost ACK, restart, and 2-connection races, a canary-secret redaction verifier, and minimal `workspace: none` / `repo_read` / `worktree` operational package fixtures. Record baseline witnesses reproducing B01, B02, B04, B09, B10, B13, B15, B20, B27, B28 on `13e11e1c7`.
  - RED: Run baseline witnesses against `13e11e1c7`; record exact failing assertions and error codes (`workspace_protocol_unsupported`, `requireLocalProjectPath`, `git_source_unavailable`, etc.).
  - GREEN: Keep harness self-tests and existing local operational controls green in checkpoint `C0` without weakening assertions.
  - REFACTOR: Zero references to ambient dev `MAISTER_SUPERVISOR_URL`; zero duplicated PG/supervisor bootstrap code.
  - Acceptance criteria: Reusable 3-transport (direct/WSS/HTTPS) harness boots clean isolated supervisor + PG with canary leak checks; baseline defects logged.
  - Logging: Harness `DEBUG`/`INFO` logs with safe case IDs, ports, host/store pseudonyms, and barrier phases.

*(Commit checkpoint **C0** / **Gate 0**: `T01`–`T04` — Independent review of `ADR-247` D1–D4, 56-req R5a validation, 3-way channel parity, DDL consistency, and baseline RED witnesses.)*

### Phase 1 — Operational Integrity Engine, Durable Ownership & Host Protocol

*Protocol ships dormant; remote operational admission stays closed until Phase 2.*

- [x] **T05 — Extract DB-free integrity inspection core into `runtime/operational-integrity.ts`** `(depends on: T04 | complexity: M)`
  - Covers: `ROI-01`.
  - Deliverable: Extract pure scanning, hashing, Git-metadata reading, `scopedOperationalConfig`, `WorkspaceIntegrityLimit` Zod schema, V1/V2/V3 comparison, `captureOperationalGeneration`, and `verifyOperationalIntegrity` from `W/agents/operational-integrity.ts` into `R/operational-integrity.ts` (zero `"server-only"`, zero DB imports) behind injected `FsAdapter`, `GitAdapter`, `Clock`, and `IntegrityLimits`. Preserve `O_NOFOLLOW`, `ino`/`dev`/`size`/`mtimeMs` race checks, 1 MiB `worktree_config_bytes`, 1 MiB read buffer, 8 MiB git `maxBuffer`, first-limit-in-scan-order reporting, and explicit unexpected nested `.git` detection. Refactor `W/agents/operational-integrity.ts` into a thin wrapper supplying `readIntegrityCheckSettings(db)` + `executeRepositoryGit` + `node:fs`. Update `E/__tests__/fixtures/runtime-data-boundary-inventory.ts`.
  - RED: Write `UT-ROI-01` in `runtime/__tests__/operational-integrity.test.ts` exercising real temp Git repos & FS (V1/V2 parity, commit-then-revert reflog drift, index-content drift, symlink/file race, nested `.git`, `plain_directory`, limit hit) without importing `maister-web`.
  - GREEN: Extract `R/operational-integrity.ts`, wire Web wrapper, and pass `UT-ROI-01` + existing `W/agents/__tests__/operational-integrity.integration.test.ts` (byte-for-byte parity).
  - REFACTOR: Eliminate all helper duplication between `runtime/` and `web/`; register `runtime/__tests__/operational-integrity.test.ts` in root `package.json` `test:runtime`.
  - Acceptance criteria: `UT-ROI-01` and existing local integrity integration tests 100% green; `runtime:check` green; zero Web/DB imports in `runtime/operational-integrity.ts`.
  - Logging: `operational-integrity-core` (`LOG_LEVEL`): `DEBUG` per-stage counts/timing, `WARN` race/limit hit (`stage`, `resource`, `limitAxis`, `observed`, `maximum`, `unit`), `ERROR` probe error — zero paths/contents/hashes.

- [x] **T06 — Harden supervisor physical root fencing, canonical locks, and partial-prepare rollback** `(depends on: T05 | complexity: M)`
  - Covers: `ROI-02`, `EDGE-ROI-01`.
  - Deliverable: In `S/prepare-owned-workspace.ts`, `S/workspace-registry.ts`, `S/workspace-source.ts`, and `S/workspace-file-root.ts`, add shared `withOperationalResourceLocks` enforcing canonical lock order (§6A.5: sorted deduplicated repo caches → primary `sha256(storeId + canonicalPath)` → sorted contexts → runtime). Harden `withRepositoryCache` (`S/prepare-owned-workspace.ts:77-88`) with `S/managed-remote.ts:22-33` strict `gitPolicy` and `ls-remote --get-url` / `remote get-url --all` / `--push --all` `insteadOf` checks (preserving direct local-path `MAISTER_WORKSPACE_REPOSITORIES`). Add `O_NOFOLLOW` symlink-leaf & root-swap checks. **Fix Hole 14 (`prepare-owned-workspace.ts:193-229, 370-378`):** if `assertOwner()` or `rev-parse` throws after creating a new uncommitted checkout/emptyDir, atomically remove the physical directory/worktree registration (and any uncommitted private branch) before persisting `rejected`.
  - RED: Write `IT-ROI-02` and `IT-EDGE-ROI-01` in `supervisor/src/__tests__/operational-integrity.integration.test.ts` testing real 2-process lock ordering, distinct `storeId` non-collision, duplicate cache lock non-deadlock, symlink leaf, replaced ancestor, `insteadOf` rewrite rejection, and `assertOwner()` throwing after `git worktree add` leaving zero orphan directory.
  - GREEN: Implement canonical lock ordering, Git hardening, and atomic rollback; pass new tests + `workspace-preparation.integration.test.ts`.
  - REFACTOR: Reuse `S/sqlite-file-lock.ts` and `S/managed-remote.ts` without duplicating path-safety checks.
  - Acceptance criteria: `IT-ROI-02` & `IT-EDGE-ROI-01` green; zero orphan directory/registration after injected `assertOwner()` failure.
  - Logging: `supervisor.workspace-fence`: `DEBUG` lock wait/acquire, `WARN` `operation_busy` / rollback executed, `ERROR` `operational_preparation_path_unsafe` / `insteadOf` mismatch.

- [x] **T07 — Add supervisor SQLite `v30` private integrity snapshot store** `(depends on: T05, T06 | complexity: M)`
  - Covers: `ROI-03`, `EDGE-ROI-02`.
  - Deliverable: Bump `HOST_STATE_SCHEMA_VERSION` `29 → 30` in `S/host-state.ts`, adding `STRICT` tables `operational_integrity_snapshots`, `operational_integrity_commands`, and `operational_worktree_branches` (§6D.4). Preserve `assertSupportedHostStore` (`S/host-state.ts:1269-1308`) rejection of legacy isolation-pilot tables. Create `S/operational-integrity-store.ts` persisting full manifests under `<stateDirReal>/operational-integrity/<sha256(workspaceId)>/` (`0o700`, strictly outside workspace/input/context/adapter-home mounts) via atomic `.tmp.<uuid>` → `fsync` → `rename` → dir `fsync` → SHA-256 verification before SQLite commit. Sweep orphan `.tmp.*` on boot; reclaim blobs only after `acked_at IS NOT NULL` and workspace release.
  - RED: Write `IT-ROI-03` and `IT-EDGE-ROI-02` in `supervisor/src/__tests__/operational-integrity-upgrade.integration.test.ts` testing populated `v29 → v30` upgrade, legacy isolation-pilot table rejection, crash before rename leaving `.tmp` ignored & swept, corrupt/missing blob returning `indeterminate` (never `clean` or recapture), duplicate `(workspaceId, generation)` rejection, and blob confinement outside workspace root.
  - GREEN: Implement `v30` migration + `S/operational-integrity-store.ts`.
  - REFACTOR: Reuse `S/sqlite-statements.ts` prepared statement helpers.
  - Acceptance criteria: `IT-ROI-03`, `IT-EDGE-ROI-02`, and `host-state-stage-d.integration.test.ts` green.
  - Logging: `supervisor.integrity-store`: `INFO` `v29→v30` & snapshot saved (`workspaceHandle`, `generation`, `blobSizeBytes`), `DEBUG` `.tmp` sweep & ACK compaction, `ERROR` checksum mismatch / missing blob.

- [x] **T08 — Implement negotiated `sendWorkspaceIntegrityCommand`, `workspace.integrity.v1`, and `GET /capabilities` opt-in** `(depends on: T02, T07 | complexity: L)`
  - Covers: `ROI-04`.
  - Deliverable: Create `R/operational-workspace.ts` (closed Zod/TS codecs, canonical digest helpers, `maister.operational.diagnosis.ndjson.v1` budgets). Add `workspace.integrity.{capture,advance,verify}` to `R/command-kinds.ts` (25 → 28) and `WORKSPACE_COMMAND_SCHEMA` / `canReconcileWorkspaceCommand` in `R/workspace-prepare.ts`. Add `sendWorkspaceIntegrityCommand` + required `workspace.integrity.v1` and optional `workspace.retained.diagnostic.v1` to `R/execution-host-operations.json`, `R/execution-host-control.ts`, `R/execution-host-channel.schema.json` (plus OpenAPI/AsyncAPI 3-way sync), `S/workload-profile.ts`, `S/artifact-execution-profile.ts`, `E/contracts.ts`, `E/workspace-prepare-schema.ts`, and `E/redact.ts` (allowlisting non-secret integrity request fields directly in `execution_commands.payload`). **Update all 6 `GET /capabilities` sites (Hole 8):** `R/structured-ask-capability.ts` (`ALLOWED_CAPABILITY_KEYS`, `ExecutionHostCapabilitiesWire`, `parseExecutionHostCapabilities`), `S/http-api.ts:2426-2469` (`x-maister-operational-workspace: 1` requiring `x-maister-capability-profile: 2`, updating `Vary`), `S/connector/read-dispatch.ts:295-305`, `W/supervisor-client.ts:786-798`, `E/registrar.ts`, `E/capability-refresh.ts`, and `E/capability-evidence.ts:25-27` (`stripStaleCapabilityEvidenceSql`). Raise `S/connector/enrollment.ts:30` `replyLimit` from `4096` to `16384`.
  - RED: Write `CT-ROI-04` in `scripts/execution-host-stage-d-contracts.test.mjs` (plus codec cases in `runtime/__tests__/operational-integrity.test.ts`): mixed active/retained target rejected, legacy decoder without opt-in header receives zero `operationalWorkspace` field, unknown key still fails `capabilities_unknown_field`, partial capability dropped by `intersectOperations`, `stripStaleCapabilityEvidenceSql` strips `operationalWorkspace`, `/_workload/profile/v1` fits safely inside `16384`, `directOnly = 6`, total ops ≤ 128.
  - GREEN: Implement all codecs, capability parser updates, and profile limits; `pnpm validate:contracts` & `execution-host-stage-d-contracts.test.mjs` pass.
  - REFACTOR: Consolidate envelope digest helpers in `R/operational-workspace.ts`.
  - Acceptance criteria: `CT-ROI-04` green; 3-way channel schema equality verified; legacy handshake passes without unknown-field errors.
  - Logging: `supervisor.capabilities` / `execution-host.registrar`: `DEBUG` negotiated tokens & `profileBytes`, `WARN` partial/downgraded capability dropped.

*(Commit checkpoint **C1a** / **Gate 1a**: `T05`–`T08` — Review V1/V2 parity, 2-process locks + rollback, `v29→v30`, all 6 capability sites, `replyLimit=16384`, 3-way channel parity; admission still closed.)*

- [x] **T09 — Implement supervisor `capture`, `advance`, and `verify` integrity endpoints** `(depends on: T06–T08 | complexity: L)`
  - Covers: `ROI-05`, `ROI-06`, `ROI-07`.
  - Deliverable: Create `S/operational-integrity.ts` and register `POST /v1/workspaces/:id/integrity/{capture,advance,verify}` in `S/workspace-prepare-api.ts` (26 → 29 routes). Commit `accepted` receipt in SQLite (`WORKSPACE_COMMAND_SCHEMA`) before HTTP `202` + `Location: /v1/commands/{id}`, execute under `withOperationalResourceLocks`, and commit terminal `workspace.command.terminal` (`<= 16 KiB` compact verdict/digests only) atomically via `putReceiptWithRuntimeEvent`.
    - `capture` (gen 0): pre-materialize, pristine `emptyDirectory` or exact `HEAD === expectedHead` + full Git metadata + private blob save.
    - `advance` (`N → N+1`): CAS on `expectedBaselineGeneration`/`expectedBaselineDigest`, exact `workspace.realPath` delta + `inputs/{manifestDigest}/` verification + capture every `<runDir>/context/{digest}/` baseline at pinned SHA.
    - **`verify` quiescence split (Hole 2):** `pre_create`/`post_checkpoint`/`pre_resume`/`terminal`/`cleanup` enforce **strict full quiescence** (zero non-`released` `session_process_obligations` for any workspace sharing `real_path`, zero active `workspace.run`, `operation_claim_id IS NULL`); `pre_prompt` enforces **idle-session quiescence** (zero `command_receipts` with `kind='session.prompt' AND phase='accepted'`, empty `SessionRegistry.activePromptCommandIds`, zero active `workspace.run`, `operation_claim_id IS NULL`, tolerating the single idle registered session).
    - Enforce `commandId` + `request_sha256` replay vs `409 CONFLICT`, stale epoch `409 assignment_fenced`, expired `limits.expiresAt` refusal before scanning, and V3 sibling-ref isolation.
  - RED: Write `IT-ROI-05`, `IT-ROI-06`, `IT-ROI-07` in `supervisor/src/__tests__/operational-integrity.integration.test.ts` testing commit-then-revert, index-content drift, ignored binary, nested `.git`, dirty `emptyDirectory`, tampered `inputs/`, tampered context repo, `advance` gen CAS, strict `verify` failing with live obligation vs `pre_prompt` succeeding on idle registered session and failing on active `session.prompt`, expired `limits.expiresAt`, `409 CONFLICT`, `409 assignment_fenced`, exact replay, and sibling branch non-interference.
  - GREEN: Implement `S/operational-integrity.ts` and route handlers; verify `S/outbox-budget.ts` `<= 16 KiB`.
  - REFACTOR: Extract shared receipt-digest builder and verdict aggregator (`changed > indeterminate > clean`).
  - Acceptance criteria: `IT-ROI-05`–`IT-ROI-07` and `command-receipts.integration.test.ts` green.
  - Logging: `supervisor.operational-integrity`: `INFO` accepted & terminal verdict (`commandId`, `workspaceHandle`, `stage`, `verifyPhase`, `generation`, `verdict`, `durationMs`, `entries`, `bytes`), `WARN` `indeterminate` / live-writer / limit / replay conflict, `ERROR` `changed` violation or corrupt store.

- [x] **T10 — Add migration `OA` (`0526`), V3 host baseline, canonical SQL guards, and per-scan limits** `(depends on: T03, T08 | complexity: L)`
  - Covers: `ROI-08`, `EDGE-ROI-03`.
  - Deliverable: Add `operational_workspace_resources`, `operational_integrity_observations`, `execution_commands_kind_check` (+3 integrity kinds), and `runs_operational_baseline_check` (+V3) to `W/db/schema.ts` (**zero edits to `execution_command_requests`** — Hole 3). Add `REMOTE_OPERATIONAL_WRITER_SETTING = "maister.remote_operational_writer"` (`'v1'`) to `W/db/writer-capability.ts`. Classify all 3 `workspace.integrity.*` kinds as `"workspace"` in `commandReceiptFamily` (`E/command-authority.ts:70-104`). Generate forward migration `0526_remote_operational_integrity`, implement all 9 canonical SQL updates in §6D.1 (including `operational_host_baseline_v3_valid`, V3 branch in `guard_operational_run_snapshot`, company-Flow-aware `check_operational_run_state`, `specialist_cancellation_command_guard` blocking `workspace.*`, `project_host_preparation_source`/`project_host_retry_source`/`guard_project_specialist_replacement_retry` fixes), and run `db:canonical-sql` + `db:erd`. Create `W/agents/operational-baseline.ts` (typed V1/V2/V3 reader) and `E/operational-integrity.ts` (fresh per-scan `readIntegrityCheckSettings(db)` snapshot stored in `execution_commands.payload`).
  - RED: Write `IT-ROI-08` and `IT-EDGE-ROI-03` in `web/lib/db/__tests__/remote-operational-upgrade.integration.test.ts` testing append-only tamper rejection, `materialize` before `capture(0)` (`23514`), `session.create` at `gen=0` (`23514`), V3 `advance` succeeding with clean observation row and failing without it, V1↔V3 switch rejected, missing `remote_operational_writer='v1'` rejected for V3 while legacy `'v2'` V1/V2 still passes, `workspace.*` blocked under specialist cancellation, `commandReceiptFamily === "workspace"` skipping retirement, setting change between consecutive scans emitting two `limits_digest`s, and populated `0525 → 0526` upgrade preserving V1/V2 rows.
  - GREEN: Apply migration `0526`, canonical SQL, and TS modules; pass new tests + `canonical-sql.integration.test.ts` + `migration-journal-integrity.test.ts`.
  - REFACTOR: Replace ad-hoc `run.operationalIntegrityBaseline` casts in touched files with `W/agents/operational-baseline.ts`.
  - Acceptance criteria: `IT-ROI-08`, `IT-EDGE-ROI-03`, `db:canonical-sql --check`, `db:erd --check`, and `migration-journal-integrity` green.
  - Logging: `execution-host.operational-integrity`: `DEBUG` fresh limits digest/sources, `INFO` command issued (`commandId`, `runId`, `stage`, `verifyPhase`, `attempt`), `WARN` invalid settings, `ERROR` SQL constraint/CAS failure.

- [x] **T11 — Deliver integrity commands across direct, WSS, and HTTPS poll transports** `(depends on: T08–T10 | complexity: L)`
  - Covers: `ROI-09`, `EDGE-ROI-04`.
  - Deliverable: Wire `sendWorkspaceIntegrityCommand` across `E/workspace-prepare-delivery.ts`, `E/deliverer.ts`, `E/command-authority.ts` (active assignment OR released+claimed retained assignment for `verify` + `verifyPhase="cleanup"`), `E/transports/{local-direct,ledger-control,outbound,wss-gateway,https-poll,read-authority}.ts`, `W/supervisor-client.ts`, and `S/connector/{channel,poll-channel,read-dispatch,slot-admission}.ts`. Reconstruct full non-secret wire request directly from `execution_commands.payload` (`isPrivateCommandKind === false`, matching `workspace.prepare`/`preserve`/`release` — Hole 3) under active lease check. Treat control timeouts as wait budgets only so scans up to 240s stay pending and reconcile via `GET /v1/commands/:id`.
  - RED: Write `IT-ROI-09` and `IT-EDGE-ROI-04` in `web/lib/execution-host/__tests__/operational-profiles.integration.test.ts` testing direct, WSS, and HTTPS normalized receipt parity, slow scan exceeding control wait timeout reconciling cleanly without duplicate execution, lost WSS/HTTPS reply reconciled via `GET /v1/commands/:id`, lease/credential rotation, `cleanup` verify permitted on claimed released assignment and rejected on unclaimed released assignment, and `409 CONFLICT` on changed payload.
  - GREEN: Implement transport wiring and `read-dispatch.ts` route mapping.
  - REFACTOR: Reuse `sendAddressedWorkspaceCommand` (`wss-gateway.ts:1804`) and shared `addressedWorkspaceRequest` (`read-dispatch.ts`); zero parallel delivery pipeline.
  - Acceptance criteria: `IT-ROI-09`, `IT-EDGE-ROI-04`, `wss-workload-control`, and `https-poll-multi-window` green across all 3 transports.
  - Logging: `execution-host.delivery`: `DEBUG` transport mode & lease generation, `WARN` wait-budget timeout (`uncertain`), `ERROR` identity/lease mismatch.

- [x] **T12 — Project, recover, and reconcile canonical integrity observations** `(depends on: T09–T11 | complexity: M)`
  - Covers: `ROI-10`, `EDGE-ROI-05`.
  - Deliverable: Update `E/command-receipt.ts`, `E/recovery.ts`, `E/retirement.ts`, `E/operational-integrity.ts`, and `E/events/{ingest,workspace-prepare-projector}.ts` to validate incoming `workspace.command.terminal` events for `workspace.integrity.*` (`hostKey`, `storeId`, `bootId`, assignment/claim fence, `workspaceHandle`, `workspaceGeneration`, `receiptDigest`) before inserting the append-only `operational_integrity_observations` row and updating V3 `runs.operational_integrity_baseline` (for `capture`/`advance` under CAS). Handle duplicate/out-of-order events, late receipts after stop or `Running`, superseded assignments (historical evidence only), and Web+supervisor restart recovery via `recoverWorkspacePreparation` + `GET /v1/commands/:id`. Acknowledge supervisor private blobs (`acked_at`) only after PostgreSQL commit.
  - RED: Write `IT-ROI-10` and `IT-EDGE-ROI-05` in `web/lib/execution-host/__tests__/operational-profiles.integration.test.ts` testing duplicate/out-of-order idempotency, forged `hostKey`/`storeId`/foreign receipt rejection, stale `bootId` rejection, superseded assignment historical-only handling, and Web + supervisor restart recovery mid-scan.
  - GREEN: Implement projector, recovery, and post-commit ACK; verify `workspace-prepare-recovery.integration.test.ts` stays green.
  - REFACTOR: Keep projection helper in `E/operational-integrity.ts` (thin hook from `workspace-prepare-projector.ts`).
  - Acceptance criteria: `IT-ROI-10` and `IT-EDGE-ROI-05` green; supervisor private blob remains preserved until `acked_at` is committed.
  - Logging: `execution-host.integrity-projector`: `INFO` observation applied (`observationId`, `stage`, `generation`, `verdict`, `outboxSequence`), `DEBUG` duplicate skipped, `WARN` late/historical hold, `ERROR` foreign/tampered receipt rejected.

*(Commit checkpoint **C1b** / **Gate 1b**: `T09`–`T12` — Review slow-scan recovery across real restarts on direct/WSS/HTTPS, strict vs `pre_prompt` quiescence, fresh limits, `commandReceiptFamily="workspace"`, redaction audit. Operational admission remains closed.)*

### Phase 2 — Repository-Free Project Operational Agents (`workspace: none`)

*First independently releasable slice (**S1**). Interactive HITL operational profiles stay explicitly closed until `T23`–`T24`.*

- [x] **T13 — Compile operational demand, decouple `workspace: none` from Git readiness, and enable placement** `(depends on: T12 | complexity: L)`
  - Covers: `ROE-01`, `EDGE-ROE-01`.
  - Deliverable: Create `W/agents/operational-remote-launch.ts` and update `W/agents/launch.ts`, `W/agents/runner-readonly-evidence.ts`, `API/projects/[slug]/agents/[agentId]/launch/route.ts`, `E/operation-demand.ts`, `E/project-placement.ts`, `E/project-readiness-predicate.ts`, `E/project-run-readiness.ts`, `E/project-admission.ts`, and `W/tasks/launch-source-authority.ts`.
    - **Decouple `workspace: none` from Git readiness (Hole 7):** parameterize `compileOperationDemand`, `runnerTransportRefusal` (`project-readiness-predicate.ts:20-29`), `readLaunchSourceHost`/`launchSourceHostIds` (`launch-source-authority.ts:19-64`), and `observeCandidate`/`assessRunnerEvidence` (`project-run-readiness.ts:219-230`, `project-admission.ts:87-107`) by `requiresRepositorySource: boolean` (`false` when `workspace === "none"`), separating Git source availability from runner smoke readiness so `git_source_unavailable` never poisons `workspace: none` runs!
    - Remove blanket `requireLocalProjectPath` at `launch.ts:1751-1753` (apply only when `!hostPreparesWorkspace` and local path needed).
    - Enable `loadAddressedRunnerCatalog` (`:833`) and `interactiveProjectPlacementPolicy` (`:1812`) for `kind === "operational"`. Add optional `placement` (`taskLaunchPlacementSchema`) and server-derived `userId` to `LaunchAgentRunInput` and `launch/route.ts:28-36`.
    - Include operational agent runner demand in `pendingProjectRunnerReadiness` (`project-run-readiness.ts:76-94`) and verify `assertReadOnlySessionEvidence` checks the selected host's diagnostics.
    - Keep `repo_read`, `worktree`, and interactive HITL remote operational runs explicitly refused until `T22`/`T23`/`T27`.
  - RED: Write `IT-ROE-01` and `IT-EDGE-ROE-01` in `web/lib/agents/__tests__/remote-operational.integration.test.ts`: `workspace: none` succeeds even when `projects.repo_path IS NULL` AND host has no `resolveWorkspaceRevision` or unreachable Git (`git_source_unavailable` does not block `none`); local runner catalog never masks Host B's runner; unauthorized/unbound host returns `project_binding_required`; host lacking `workspace.integrity.v1` returns `operational_integrity_unsupported`; revoked actor refused; remote `repo_read`/`worktree` still refused; distinct refusal reasons surfaced.
  - GREEN: Implement demand parameterization, readiness separation, and placement wiring.
  - REFACTOR: Reuse `E/project-placement.ts` ranking and `taskLaunchPlacementSchema`; zero agent-name conditionals.
  - Acceptance criteria: `IT-ROE-01` and `IT-EDGE-ROE-01` green; existing `code_delivery`/Flow placement tests untouched and green.
  - Logging: `agents.operational-launch`: `DEBUG` compiled demand & rejected candidate dimensions, `INFO` placement selected (`runId`, `hostId`, `profile`, `workspace`), `WARN` refusal reason (`details.reason`).

- [x] **T14 — Reserve `Pending` `emptyDirectory` workspaces and fix `launch-worker.ts` wake** `(depends on: T13 | complexity: M)`
  - Covers: `ROE-02`, `EDGE-ROE-02`.
  - Deliverable: Lift `launch.ts:2077-2084` guard for verified `workspace === "none"` only. Under `takeSchedulerLock(tx)`, atomically CAS candidate/grant/runner snapshot, debit host slot once (`reserveRunHostCapacity`), insert `Pending` Run + assignment + `workspaces` (`host_owned`, `emptyDirectory`, `baseCommit = null`) + `operational_workspace_resources` (`role = 'primary'`, `ordinal = 0`, `workspace_id = workspace.id`) + `workspace_input_captures` + initial `workspace.prepare`, returning `202 Pending`. Ensure `assertProjectLaunchFirstEffect` executes on first delivery even without `task_launch_intents` (`E/workspace-prepare-delivery.ts:421-433`). Extend `workspacePreparationReadySql` (`E/workspace-preparation.ts:689-705`) to require V3 `runs.operational_integrity_baseline` `generation >= 1` for host-owned operational runs. Fix `W/tasks/launch-worker.ts:47-189` `readPoolWork` to include lone `Pending` project `agent` runs (`companyId IS NULL`, `taskLaunchIntentId IS NULL`) without hot-looping.
  - RED: Write `IT-ROE-02` and `IT-EDGE-ROE-02` in `web/lib/agents/__tests__/remote-operational.integration.test.ts`: 2-connection Flow vs operational agent race on last host slot debits once; lone `Pending` project operational agent wakes immediately once `gen=1` commits (zero task intent, zero periodic sweep); `workspacePreparationReadySql` false at `gen=0`, true at `gen=1`; drain/revocation before first `workspace.prepare` blocks delivery and releases reservation.
  - GREEN: Implement reservation, ready SQL, and `launch-worker.ts` CTE.
  - REFACTOR: Reuse `reserveHostWorkspace` and `runEventWakeBus.wake`.
  - Acceptance criteria: `IT-ROE-02` and `IT-EDGE-ROE-02` green; zero hot-loop queries when `Pending` awaits supervisor.
  - Logging: `agents.operational-launch` / `tasks.launch-worker`: `INFO` `Pending` reserved (`runId`, `workspaceId`, `hostId`, `mode`), `DEBUG` wake cause (`pending_project_agent`), `WARN` first-effect fence rejection.

- [x] **T15 — Orchestrate `Pending` `prepare → capture → materialize → advance` and `Stop` settlement** `(depends on: T14 | complexity: L)`
  - Covers: `ROE-03`, `EDGE-ROE-03`.
  - Deliverable: Update `E/events/workspace-prepare-projector.ts`, `E/workspace-input-recovery.ts`, `E/workspace-stop.ts`, `W/agents/finalization.ts`, and `W/scheduler/system-sweeps.ts`.
    - Chain `stageCPrepare` succeeded → enqueue `workspace.integrity.capture` (gen 0) → clean → `workspace-input-recovery.ts` uploads inputs & enqueues `stageCMaterialize` → succeeded → enqueue `workspace.integrity.advance` (gen 1) → clean → wake `launch-worker.ts`.
    - Settle definitive `Pending` failure/rejection of `stageCPrepare`, `capture`, `stageCMaterialize`, or `advance` for operational `agent` runs (fixing `:523-595` scratch-only settlement): transition `Pending → Failed` with `operational_terminal` (`infrastructureFailure`, `validation: "unchecked"`), revoke tokens, release assignment & host slot, arm `operational_cleanup` if handle bound (or reconcile handle-less `removed_at` via failed-prepare branch), emit SSE wake.
    - Widen `E/workspace-stop.ts:184-187` for `agent_kind === "operational"` and add `recoverAddressedAgentStop` in `W/scheduler/system-sweeps.ts:656-680`.
  - RED: Write `IT-ROE-03` and `IT-EDGE-ROE-03` in `web/lib/agents/__tests__/remote-operational.integration.test.ts`: `stageCMaterialize` blocked before `capture(0)`; rejected `capture(0)` or `advance(1)` transitions `Pending → Failed` with `operational_terminal` and armed cleanup; `Stop` mid-prep fences subsequent pre-exec commands, handles late `stageCPrepare` as `cleanupOnly: true`, transitions `Abandoned`, and arms cleanup.
  - GREEN: Implement chaining, `Pending` settlement, and `Stop` recovery.
  - REFACTOR: Extract shared operational `Pending` settlement helper for projector and stop recovery.
  - Acceptance criteria: `IT-ROE-03` and `IT-EDGE-ROE-03` green; zero stuck `Pending` runs after any preparation stage failure or stop.
  - Logging: `execution-host.prepare-projector` / `execution-host.workspace-stop`: `INFO` stage transition & settlement (`runId`, `fromStage`, `toStage`, `cleanupArmed`), `WARN` late `cleanupOnly` handle recorded.

- [x] **T16 — Dispatch host-owned operational session (`pre_create`/`pre_prompt`), MCP facade, and owned turn** `(depends on: T15 | complexity: M)`
  - Covers: `ROE-04`, `EDGE-ROE-04`.
  - Deliverable: Lift `launch.ts:5895-5902` for verified `workspace === "none"` only. Handle `cwd = null` cleanly without calling `requireLocalProjectPath`, local `agent_preparation_operations`, or legacy `E/adoption.ts`. **Fix Hole 2 (`launch.ts:5098-5100`):** run remote `workspace.integrity.verify` with `verifyPhase: "pre_create"` (strict full quiescence) **before** `createOwnedSession` (`POST /sessions`) on turn 0, and `verifyPhase: "pre_prompt"` (idle-session quiescence) inside `dispatchStoredAgentTurn` before subsequent prompts! Pass `addressedPackageSkills` (`launch.ts:6999`) while explicitly refusing `agy` when a skill home is required (`unsupported_adapter_skill_discovery`). Confirm `stampRunHostGrant` binds the project run token (`W/agents/tokens.ts:358`) and `agentFacadeMcpServerForRun` uses enrollment HTTPS origin (`launch.ts:4993-5056`). Fix `W/agents/prompt-owner.ts:1141` (`waitForHistoricalAgentPrompt`) to call `readAssignedHostCommandReceipt`.
  - RED: Write `IT-ROE-04` and `IT-EDGE-ROE-04` in `web/lib/agents/__tests__/remote-operational.integration.test.ts`: dispatch skips local `realpath`/adoption; `pre_create` runs before `POST /sessions` and `pre_prompt` succeeds on idle registered session without tripping `session_process_obligations`; expired grant before `create`/`prompt` refuses without spawning; `agy` + skill fails closed; `waitForHistoricalAgentPrompt` routes via assigned host; tampered `workspace.realPath` before prompt triggers `operational_integrity_refused`.
  - GREEN: Wire host-owned dispatch path and `prompt-owner.ts` fix.
  - REFACTOR: Isolate legacy `agent_preparation_operations` branch from `addressedWorkspace` V3 branch via `W/agents/operational-baseline.ts`.
  - Acceptance criteria: `IT-ROE-04`, `IT-EDGE-ROE-04`, and `prompt-owners.integration.test.ts` green.
  - Logging: `agents.dispatch`: `INFO` `pre_create`/session/prompt dispatched (`runId`, `turnId`, `hostId`, `epoch`, `baselineGeneration`), `WARN` pre-dispatch authority/integrity refusal.

*(Commit checkpoint **C2a** / **Gate 2a**: `T13`–`T16` — Review isolated Web with zero project Git, `workspace: none` Git decoupling, single capacity debit, gen 0 → gen 1 → `pre_create` → `POST /sessions`, Stop fencing.)*

- [x] **T17 — Implement supervisor `diagnostic_archive`, `runtime-object-projector` 5th branch, and migration `OD` (`0527`)** `(depends on: T09, T10, T15 | complexity: L)`
  - Covers: `ROI-11`, `EDGE-ROI-06`.
  - Deliverable:
    - Create `S/operational-evidence-pack.ts` sharing `R/operational-workspace.ts` budgets (`1/8/256/384 MiB`, `64` reflog heads), walking target roots (`O_NOFOLLOW`, race-checked) and (for Git) capturing reflog/commit/index patches, and sealing NDJSON packs + `operational-diagnosis-manifest.ndjson` idempotently via **`S/workspace-output-object.ts` (`sealWorkspaceOutput`)** with source tag `{ workspacePreserveCommandId }` (`kind: "diagnostic"`, `retentionClass: "run"`, zero remote push). Pass `objects` + `events` into `preserveOwnedWorkspace` (`S/workspace-prepare-api.ts:1591`).
    - **Fix Hole 4 (`E/events/runtime-object-projector.ts:51-60, 339-450`):** add a 5th `catalogueContentIntent` branch validating `payload.workspacePreserveCommandId` against `execution_commands` (`kind = 'workspace.preserve'`, matching `runId`/`hostId`/`assignmentId`/`epoch`, `kind === 'diagnostic'`, bounded `sizeBytes`, allowlisted `logicalName`/`mimeType` — **NOT** `workspaces.removed_at IS NULL` so lagging projection after `stageCRelease` never fails!) and waking `runEventWakeBus` in `afterCommit`.
    - Extend `S/workspace-archive.ts` for `disposition: "diagnostic_archive"` on `emptyDirectory`, `readOnlyCheckout`, and `ownWorktree` (plus optional local `refs/maister/retained-archives/...` for `ownWorktree`), and extend `stageCRelease` to re-verify `proof` under lock and remove `workspace.realPath` + `{runDir}/{inputs,context,adapter-homes,workload-results}`.
    - Author migration `OD` (`0527_remote_operational_disposal`, §6D.2): add `'diagnostic_archived'` to `workspaces_preservation_outcome_check`, partial index on diagnostic `execution_runtime_objects`, exact JSONB containment checks in `guard_retained_workspace_archive` & `require_addressed_workspace_disposal_receipt` (**plus narrow failed-`stageCPrepare` `execution_workspace_id IS NULL` branch — Hole 6!**), `guard_retained_workspace_publication` (`agent_kind <> 'operational'`), and `check_operational_run_state` (`lease = null` whenever `workspaces` row exists).
    - **Fix Hole 6 (`W/workbench-lifecycle/service.ts:1131-1134`):** permit operational `retention_gc` in `lockAddressedDisposalRun` while keeping `archive`/`drop`/`discard` user delivery actions strictly forbidden (`operational_delivery_forbidden`).
  - RED: Write `IT-ROI-11` and `IT-EDGE-ROI-06` in `web/lib/agents/__tests__/remote-operational.integration.test.ts`: dirty `emptyDirectory` seals via `sealWorkspaceOutput`, projects cleanly via 5th `runtime-object-projector` branch (even when event arrives AFTER `stageCRelease` sets `removed_at`!), and reads back bytes after release; clean `emptyDirectory` uses `empty_verified`; `> 384 MiB` or `file_race` aborts `stageCRelease` retaining workspace; `{runDir}/{inputs,adapter-homes,workload-results}` removed; direct SQL rejects `removed_at` without matching `diagnosticManifestId`/`proof`, accepts handle-less `removed_at` after failed `stageCPrepare`, and rejects operational `workspace.publish`; `0526 → 0527` upgrade passes.
  - GREEN: Implement packer, 5th projector branch, `stageCRelease` cleanup, `service.ts` `retention_gc` branch, and `0527` migration + canonical SQL.
  - REFACTOR: Reuse shared budget constants in `W/gc/operational-evidence.ts`.
  - Acceptance criteria: `IT-ROI-11`, `IT-EDGE-ROI-06`, `db:canonical-sql --check`, and `db:erd --check` green.
  - Logging: `supervisor.operational-archive` / `execution-host.runtime-object-projector`: `INFO` `diagnostic_archive` sealed & projected (`dispositionId`, `partCount`, `totalBytes`) & release complete, `WARN` limit/race, `ERROR` pack/delete failure or proof mismatch.

- [x] **T18 — Settle terminal results once and implement host-owned `operational-remote-disposition.ts`** `(depends on: T16, T17 | complexity: L)`
  - Covers: `ROE-05`, `EDGE-ROE-05`.
  - Deliverable:
    - Update `W/agents/finalization.ts`: fix `:276` to validate `workspaceRows.length === 1 && owner.preparedMode === expected` for `host_owned` operational runs; update `:731-752` and `W/agents/operational-context.ts` so V3 runs call remote `workspace.integrity.verify` (`verifyPhase: "terminal"`) after positive quiescence (`execution-quiescence.ts`) — never calling `requireLocalProjectPath`; preserve single atomic terminal tx; trigger `quarantineAgentInTx` **only** on attributable `changed` (never `indeterminate`).
    - Create `W/gc/operational-remote-disposition.ts` invoked from `W/gc/operational-disposition.ts` for `host_owned` workspaces: claim `workspaces.lifecycle_operation_*` (`retention_gc`), exclude this cleanup's own in-flight commands from `:390-413` `openCommand` check, verify quiescence + `workspace.integrity.verify` (`verifyPhase: "cleanup"`, retained claim/fence), issue `stageCPreserve` (`diagnostic_archive` vs `empty_verified`/`clean_verified`/`archive`), persist `evidenceIds`, issue `stageCRelease` (never bare `releaseWorkspace`), mark `removed_at` from verified receipt, transition `operational_cleanup` to `released` (handling `execution_workspace_id IS NULL` failed-prepare rows cleanly via `OD` branch). Preserve 5 attempts, `1/5/30/120` min backoff, uncharged `operation_busy`, lease renewal, keyset cursor, expected-revision rearm, and `run.operational_cleanup_changed`.
    - Protect `runs.operational_cleanup.evidenceIds` in `E/runtime-object-holds.ts` while cleanup is unreleased or held.
  - RED: Write `IT-ROE-05` and `IT-EDGE-ROE-05` in `web/lib/agents/__tests__/remote-operational.integration.test.ts`: valid+clean → `Done`; valid+`blocked` → `Failed` (no quarantine); invalid/missing result → `Failed`; `changed` → `Failed` + quarantine + `diagnostic_archive`; `indeterminate` (limit/offline/live) → `Failed` + NO quarantine + retained; cleanup never self-blocks on its own commands; 2-cleaner race yields loser; failed preservation/release preserves committed `Done` + `evidenceIds`; `operation_busy` uncharged; rollback before commit produces single result on retry.
  - GREEN: Implement finalization, `operational-remote-disposition.ts`, and hold guard.
  - REFACTOR: Share lease-renewal & retry-schedule wrapper across local and remote paths in `operational-disposition.ts`.
  - Acceptance criteria: `IT-ROE-05`, `IT-EDGE-ROE-05`, `finalization-transaction`, and local `operational-disposition` tests green.
  - Logging: `agents.finalization` / `operational-disposition`: `INFO` terminal settlement & release (`runId`, `status`, `effectiveOutcome`, `validation`, `integrity`, `disposition`), `WARN` `indeterminate` / `operation_busy` / backoff, `ERROR` quarantine / exhausted.

- [x] **T19 — Expose minimal slice UX and bilingual EN/RU failure diagnostics** `(depends on: T13, T18 | complexity: M)`
  - Covers: `ROE-06` (Slice S1 surface).
  - Deliverable: Update `W/agents/{trigger-attempts,operational-diagnostics}.ts`, `W/run-results/operational-projection.ts`, `web/components/{agents/agent-history,runs/operational-run-result,board/panels/project-execution-host-settings}.tsx`, `web/messages/{en,ru}.json`, and `web/i18n/client-namespaces.ts` (strictly literal & minimal). Display: selected supervisor, operational profile, actionable placement refusal, `Pending` prep/integrity stage, integrity verdict & limit (`stage`, `resource`, `limitAxis`, `observed`, `maximum`, `unit`, admin settings link when authorized), quarantine vs indeterminate, authorized `diagnostic_archive` links, and independent cleanup state + expected-revision **Retry cleanup** rearm over `run-stream-provider.tsx` SSE (zero polling).
  - RED: Write Slice S1 `E2E-ROE-06` cases in `web/e2e/platform-agents-remote-operational.spec.ts`: refused manual launch shows localized EN/RU reason; `Done` run with `exhausted` cleanup displays both independently + rearm; unauthorized reader cannot see diagnostic evidence or unowned host; reload preserves URL/state; `i18n-client-namespaces.test.ts` passes.
  - GREEN: Implement projections, components, and paired EN/RU copy.
  - REFACTOR: Extract shared safe-reason presenter helper mapping §8B allowlisted codes to localized copy + action hints.
  - Acceptance criteria: Slice S1 `E2E-ROE-06` and `i18n-client-namespaces.test.ts` green in EN and RU; zero paths/secrets in RSC props or SSE.
  - Logging: Server-side `DEBUG` for projection serialization (safe reason code & surface only).

- [x] **T20 — Qualify Phase 2 repository-free slice (`workspace: none`) end-to-end** `(depends on: T17–T19 | complexity: M)`
  - Covers: Composition verification for `ROE-01`..`ROE-06` (**Slice S1**).
  - Deliverable: Complete `W/agents/__tests__/remote-operational.integration.test.ts` and `web/e2e/platform-agents-remote-operational.spec.ts` exercising a real minimal single-turn `workspace: none` operational package on a real isolated supervisor across direct, WSS, and HTTPS poll with real PG, SQLite, zero project checkout on Web, command-bound mock ACP adapter, installed platform MCP read with host-stamped token, packaged skill consumption, `clean`/`changed`/`indeterminate` verdicts, dirty `emptyDirectory` `diagnostic_archive` readback after release, Web & supervisor restart mid-prep/mid-run, lost ACK replay, canary redaction, and legacy supervisor (no `workspace.integrity.v1`) explicit refusal while continuing to run `code_delivery`/Flows/Scratch. Flip Slice S1 enablement & promote Slice S1 traceability rows only for passing test IDs.
  - RED: Verify full S1 composition fails before `T13`–`T19` and unnegotiated peer is refused.
  - GREEN: All S1 integration + Playwright EN/RU E2E + existing local operational & Stage C/D controls pass across direct, WSS, and HTTPS.
  - REFACTOR: Factor reusable distributed-pair harness into `web/test-support/remote-operational.ts`.
  - Acceptance criteria: **Slice S1** 100% green across direct/WSS/HTTPS; zero canary leaks; interactive HITL stays gated until `T23`–`T24`.
  - Logging: Safe case IDs, transport mode, exit codes, and canary-leak assertions.

*(Commit checkpoint **C2b** / **Gate 2b**: `T17`–`T20` — Independent review of **Slice S1**: `OD` (`0527`), 5th projector branch, disposal receipt proof, atomic settlement, canary redaction. Ready to ship independently once slice-relevant `T38`–`T41` checks pass.)*

### Phase 3 — Pinned `repo_read`, HITL Continuity & Full Triager Lifecycle

*Core real-world acceptance slice (**S2**) — independently deliverable from P4 (worktree/Intake) and P5 (company).*

- [x] **T21 — Resolve pinned `task_target` and `repo_read` refs on the assigned host** `(depends on: T13–T15 | complexity: M)`
  - Covers: `ROE-07`, `EDGE-ROE-06` (source/snapshot boundary).
  - Deliverable: In `W/agents/launch.ts`, move qualifier `resolveBaseCommit` (`:1915-1918`) **after** host selection (`:2012-2071`) and resolve via `observeSelectedWorkspaceRevision` / `resolveAddressedWorkspaceRevision` on the selected host's transport when `hostPreparesWorkspace` is true (or `qualificationSource` for remote projects). Verify approved binding, advertised `refs/heads/*`, exact reachable SHA, and frozen `task_qualification_snapshot` (ensuring V3 baseline stores `head = frozen.sha` for `qualification.ts:833`); CAS `qualification_input_revision` and `concurrentQualificationReason` under task lock. **Fix Hole 9 (`W/agents/operational-context.ts:59-112`):** filter `operationalReferenceEvidence` strictly to `runs.agentWorkspace === "worktree"` so `readOnlyCheckout` (`branch = resolvedBranchBase`) never pollutes ref evidence with fake `refs/heads/main`. Keep remote no-ref `repo_read` explicitly refused (`operational_workspace_ref_required`) per D1. Add `listRepositoryTree` parity on `E/transports/local-direct.ts` (or explicitly bound direct `human-assessment.ts:268-273`). Verify both checkout-free remote (`0513`) and local projects work with zero Web Git/FS calls.
  - RED: Write `IT-ROE-07` (and source-pin checks of `IT-EDGE-ROE-06`) in `web/lib/agents/__tests__/remote-triager.integration.test.ts`: remote (`repo_path = null`) and inaccessible-local-path projects resolve `task_target` without Web Git; `readOnlyCheckout` produces zero fake `refs/heads/main` entries in `operationalReferenceEvidence`; stale grant, wrong repo, unreachable SHA, or missing `workspace_ref` fail closed; concurrent qualification CAS rejects duplicate; `core/v1.3.0` (`code_delivery`) stays distinct from `core/v1.6.0` (`operational`).
  - GREEN: Reorder resolution, fix `operationalReferenceEvidence`, add shared host-revision helper.
  - REFACTOR: Reuse `W/tasks/launch-source-authority.ts` and `E/workspace-preparation.ts` `resolveAddressedWorkspaceRevision`.
  - Acceptance criteria: `IT-ROE-07` green; zero Web Git invocations during remote qualifier admission.
  - Logging: `tasks.qualification-source`: `DEBUG` host selection & target ref class, `INFO` frozen evidence observed (`runId`, `hostId`, `grantRevision`, `sourceRevision`), `WARN` stale grant / unreachable SHA / no-ref refusal.

- [x] **T22 — Launch pinned Triager (`core:triager`) with `readOnlyCheckout` and real event triggers** `(depends on: T16, T21 | complexity: M)`
  - Covers: `ROE-08`, `EDGE-ROE-01` (`readOnlyCheckout` wrapper refusal).
  - Deliverable: Lift `launch.ts:2077`/`5895` for verified explicit-ref `repo_read`. Demand `resolveWorkspaceRevision` + reachable Git binding + `workspace.protected-inputs.v1` + OS read-only wrapper support (`S/workspace-read-only-process.ts`: `sandbox-exec` macOS / `bwrap` Linux; Windows & missing-`bwrap` Linux fail closed with `read_only_process_unavailable`). Map remote explicit-ref `repo_read` to `resourceKind = "ephemeral_checkout"` (detached checkout at pinned SHA). Verify `capture(0)` asserts `HEAD === frozenSHA` → `materialize` writes `task-qualification` skill into `{runDir}/inputs/` → `advance(1)` → `pre_create` `verify` → `createSession` with in-memory `addressedClaudeSettings` (L2), L1 ACP read-only permissions, L3 integrity, task prompt, attachments, rules, authorized memory, and Flow/runner catalog via scoped MCP facade. Cover manual launch, `task.created`, and `task.triage_requeued` (single lowest-id winning trigger, no delivery prerequisite for held intake).
  - RED: Write `IT-ROE-08` (and wrapper refusal in `IT-EDGE-ROE-01`) in `web/lib/agents/__tests__/remote-triager.integration.test.ts`: duplicate `task.created` creates at most one Triager Run; mismatched `HEAD` aborts at `capture(0)`; missing `task-qualification` skill fails closed; host lacking `workspace.protected-inputs.v1` or `bwrap` refused; write attempt inside `readOnlyCheckout` blocked by OS wrapper or caught by `verify`.
  - GREEN: Enable explicit-ref `repo_read` dispatch and pass tests with real `core/v1.6.0` `core:triager` definition.
  - REFACTOR: Share `readOnlyCheckout` demand check in `E/operation-demand.ts`.
  - Acceptance criteria: `IT-ROE-08` green across direct/WSS/HTTPS; real `core:triager` consumes repository content via Host B only.
  - Logging: `agents.triager-launch`: `INFO` pinned `readOnlyCheckout` dispatched (`runId`, `taskId`, `triggerSource`, `hostId`, `skillBundleDigest`), `WARN` deduped event / missing wrapper.

- [x] **T23 — Park operational `ask_human` and ACP permissions with positive retirement** `(depends on: T16, T22 | complexity: M)`
  - Covers: `ROE-09`, `EDGE-ROE-07`.
  - Deliverable: In `E/operation-demand.ts`, `E/capability-decision.ts`, `W/services/{agent-question,agent-question-response,hitl,structured-ask-media}.ts`, and `E/agent-permission-handoff.ts`:
    - Gate interactive operational profiles (capable of `ask_human` / `reTriggerMode: 'agent'` checkpointing) on `resumeStrategy === "session_resume"` (`claude`, `codex`; refuse `gemini`, `opencode`, `mimo`, `agy` `*_pending_smoke` with `adapter_resume_unsupported`) and host checkpoint capability.
    - Verify `ask_human` (`Running → NeedsInput`, `activationState: "pending_termination"`) checkpoints original ACP handle, requires positive `session_process_obligations` retirement (including MCP stdio children in PGID/Job) before `markCheckpointed` (`NeedsInputIdle`), releases agent pool + host slot, revokes run token, and activates HITL.
    - Keep ACP tool permission requests strictly separate from business `ask_human` answers (preserve reasonless legacy `410` saving answer for settling owner; business answer never grants tool permission).
    - Verify Structured Ask v2 answer attachments via `evaluateAssignmentCapability` (`MAISTER_R3_TASK_FILE_QUESTIONS=1`, `command-authority.ts:391` `NeedsInputIdle` upload, `agent-question-media.ts` republish). Enable **P-None-HITL** using the same gate.
  - RED: Write `IT-ROE-09` and `IT-EDGE-ROE-07` in `web/lib/agents/__tests__/remote-triager.integration.test.ts`: `*_pending_smoke` adapter refused; stuck child blocks `NeedsInputIdle` & slot release until retired; business answer cannot settle open ACP permission; reasonless `410` preserves saved answer; unrelated queued Run consumes freed Host B slot while Triager is parked; Ask v2 image/file answer attachment uploads & validates; cancel during `NeedsInput`/`NeedsInputIdle` supersedes cleanly without respawning.
  - GREEN: Enforce resume-strategy gate and verify park/retirement/media handoff across transports.
  - REFACTOR: Reuse `E/agent-permission-handoff.ts` and `W/agents/execution-quiescence.ts`.
  - Acceptance criteria: `IT-ROE-09` and `IT-EDGE-ROE-07` green across direct/WSS/HTTPS.
  - Logging: `services.agent-question`: `INFO` parked & retired (`runId`, `hitlRequestId`, `requestKind`, `hostId`, `slotReleased`), `WARN` retirement pending / `adapter_resume_unsupported` / legacy `410`.

*(Commit checkpoint **C3a** / **Gate 3a**: `T21`–`T23` — Review durable `task.created` → pinned checkout + skill → real `ask_human` → checkpoint & freed slot; zero extra Run or implicit tool approval.)*

- [x] **T24 — Resume the original operational Run on the original supervisor** `(depends on: T23 | complexity: L)`
  - Covers: `ROE-10`, `EDGE-ROE-08` (resume/capacity/tamper cases).
  - Deliverable: In `W/scheduler.ts`, `W/runs/state-transitions.ts`, `W/services/hitl.ts`, `W/agents/{resume,permission-resume,continuation-worker,launch}.ts`, `E/assignments.ts`, `E/owned-session-create.ts`, and `E/agent-permission-handoff.ts`:
    - Verify user answer returns `202 resume-queued` (`continuesSourceRun: true`, `200` on replay; never creates a replacement Run).
    - Fix `W/services/hitl.ts:495-497` (`claimAgentResumeSlot`) and `W/runs/state-transitions.ts:658-660` (`markResumedFromWait`) to enforce `readHostCapacityWaitReason` + `reserveRunHostCapacity` (matching C3).
    - On C3 resume (`NeedsInputIdle → Running`): reacquire agent pool + Host B slot, mint new assignment epoch on **original Host B only** (stay parked if B offline/full even when Host C idle), re-check `evaluateAssignmentCapability` + current grant/binding/actor authority, issue remote `workspace.integrity.verify` (`verifyPhase: "pre_resume"`, strict full quiescence, fresh limits) on paused workspace & contexts, then resume original `acpSessionId` (`resumeSessionId`) and deliver stored answer once (including claimed answer attachments).
    - Confirm message steering (`session.steer.v1`) works where supported without bypassing integrity/epoch checks.
  - RED: Write `IT-ROE-10` and resume cases of `IT-EDGE-ROE-08` in `web/lib/agents/__tests__/remote-triager.integration.test.ts`: duplicate answer delivers once; Host B offline while Host C idle keeps Run parked on B (never reroutes); Host B saturated waits and resumes when slot frees; tampered paused checkout blocks resume with `changed` → `Failed` + quarantine; revoked grant blocks resume; `claimAgentResumeSlot` respects host slot ceiling; lost resume ACK does not deliver answer twice.
  - GREEN: Fix host-capacity gaps, add `pre_resume` integrity verify & capability re-check, verify C3 path.
  - REFACTOR: Share one pre-resume gate across `agent_question` and `permission-resume.ts`.
  - Acceptance criteria: `IT-ROE-10` green; zero duplicate Runs or cross-host reroutes on resume.
  - Logging: `scheduler.resume` / `agents.resume`: `INFO` resumed on original host (`runId`, `hostId`, `priorEpoch`, `newEpoch`), `DEBUG` wait reason, `WARN` tampered workspace / revoked authority / duplicate replay.

- [x] **T25 — Publish current qualification, fix `auto-launch-triaged` & `qualification-queries`, and protect downstream Flow placement** `(depends on: T18, T21, T24 | complexity: L)`
  - Covers: `ROE-11`, `EDGE-ROE-06` (publication & drift cases).
  - Deliverable: In `W/tasks/{qualification,qualification-admission,qualification-requalification,qualification-queries,launch-automatic-enqueue,launch-v2,launch-v2-source,launch-intent,launch-dispatch,launch-execution,launch-first-dispatch}.ts`, `W/scheduler/handlers/auto-launch-triaged.ts`, `API/v1/ext/projects/[slug]/tasks/[taskId]/triage/route.ts`, and `mcp/src/tools.ts`:
    - Re-observe current target tip outside terminal tx via selected transport (`qualificationSource` / `resolveAddressedWorkspaceRevision`).
    - Inside single atomic terminal tx, verify: same source grant, `qualification_input_revision`/digest, expected accepted qualification pointer, target, `run.operationalIntegrityBaseline.head === frozen.sha`, routed Flow/runner refs (enabled & trusted), author token, valid `operational_v1` revision, `clean` integrity, and confirmed `other` reference matching candidate `qualificationId`. Publish `candidate → accepted` once (or reject stale).
    - **Fix B22 (`launch-automatic-enqueue.ts:69-72` + `auto-launch-triaged.ts:114-116`):** return an explicit accepted/pending v2 enqueue result instead of `null` so `auto-launch-triaged.ts` counts it as enqueued/pending rather than `skipped`. Preserve idempotency key `qualification:{id}:attempt:{n}`.
    - **Fix Hole 13 (`W/tasks/qualification-queries.ts:85-89, 134-138`):** ensure `getTaskQualificationSummaries` still surfaces `sourceFailure` when the resumed qualifier fails/crashes AFTER an `ask_human` clarification bumped `tasks.qualification_input_revision` (while still excluding obsolete failures from unrelated prompt edits).
    - Preserve `auto_enqueue=off`, `when_confident`, `always`, `triage_only`, `flagged` no-op, dependencies, duplicate detection, and `setTaskQueueFields`.
    - Re-observe current tip on the downstream Flow's independently chosen host (Host B or Host C) at `launch-v2-source` / first dispatch; hold/requalify stale assessment on drift while preserving newer human assessment.
    - URL-encode `slug` and `taskId` in `mcp/src/tools.ts` (`triage_set`, `task_create`, `task_find_by_source`, `task_source_bind`) and return sanitized `details.reason` on `triage/route.ts:238-240`.
  - RED: Write `IT-ROE-11` and publication/drift cases of `IT-EDGE-ROE-06` in `web/lib/agents/__tests__/remote-triager.integration.test.ts`: stale task prompt edit or moved tip during triage invalidates candidate; concurrent human assessment wins; moved tip between acceptance and Host C dispatch holds/requalifies without running stale Flow; `auto_enqueue=off` leaves task unlaunched; `auto-launch-triaged.ts` counts v2 enqueue as queued; resumed Triager failing post-clarification still surfaces `sourceFailure`; missing confirmed `other` reference rejected; Host C independently receives downstream Flow after Host B finishes Triager.
  - GREEN: Apply enqueue-return fix, `qualification-queries` fix, terminal re-observation, MCP URL-encoding, and downstream verification.
  - REFACTOR: Share `qualificationSource` revision proof helper across `triage/route.ts`, `finalization.ts`, and `qualification-admission.ts`.
  - Acceptance criteria: `IT-ROE-11`, `IT-EDGE-ROE-06`, `qualification-publication`, `qualification-admission`, and `auto-launch-triaged` suites green.
  - Logging: `tasks.qualification` / `tasks.auto-enqueue`: `INFO` published/rejected (`taskId`, `qualificationId`, `decision`, `publicationState`) & intent queued (`intentId`, `destinationHostId`), `WARN` drift/stale-input invalidation.

- [x] **T26 — Enable remote Triager retries and qualify the full 15-step Triager journey** `(depends on: T24, T25 | complexity: M)`
  - Covers: Composition verification for `ROE-07`..`ROE-11` (**Slice S2**).
  - Deliverable: Update `W/agents/{retry,retry-preparation,retry-guards,retry-ownership,retry-http}.ts`: replace unconditional local `resolveBaseCommit` at `retry-preparation.ts:251-254` for `fresh_qualification` with selected-host observation (`qualificationSource` / `observeSelectedWorkspaceRevision`); wire `loadAddressedRunnerCatalog` + `readyInteractiveProjectRunnerIds` for operational retries at `retry-preparation.ts:282-309` and `retry-ownership.ts:229-236`. Complete `W/agents/__tests__/remote-triager.integration.test.ts` and extend `web/e2e/platform-agents-remote-operational.spec.ts` proving all **15 steps** of prompt §6 with real `core/v1.6.0` `core:triager` (manual, `task.created`, `task.triage_requeued`, requalification, `pre_work_retry` & `fresh_qualification`, `auto_enqueue=off`, B→B and B→C independent Flow execution consuming a real Flow node, stale preview digest refusal, `concurrentQualificationReason`). Enable Slice S2 (`P-Read-Pinned` + `P-None-HITL`).
  - RED: Verify stale retry preview digest rejected, `fresh_qualification` on remote project (`repo_path = null`) fails before fix, and replay after answer does not launch a second Run.
  - GREEN: Full 15-step Triager integration + browser E2E green across direct, WSS, and HTTPS (plus existing `triager-wire`, `qualification-*` local controls).
  - REFACTOR: Extract shared operational retry runner-readiness helper in `retry-preparation.ts`.
  - Acceptance criteria: **Slice S2 (Triager)** 100% green across direct/WSS/HTTPS; independently releasable without Phase 4 or Phase 5.
  - Logging: `agents.retry`: `INFO` retry accepted/launched (`sourceRunId`, `successorRunId`, `strategy`, `hostId`), `WARN` stale preview / `concurrentQualificationReason`.

*(Commit checkpoint **C3b** / **Gate 3b**: `T24`–`T26` — Independent review of **Slice S2 (Triager)**: all 15 steps, B→C downstream Flow, `auto_enqueue=off`, `qualification-queries` fix, zero duplicate Runs.)*

### Phase 4 — Operational Worktrees, Context Repos, All Origins & GitHub Intake

*Worktree and trigger tasks can overlap Phase 3 HITL once `T12` and `T21` settle; complete `C3b` before Intake → Triager chaining (`T31`).*

- [x] **T27 — Dedicated host-private operational worktree branch and no-promotion fence** `(depends on: T06, T17, T21 | complexity: L)`
  - Covers: `ROI-12`, `EDGE-ROI-07`.
  - Deliverable: Add optional `workspace.prepare.branch.v1` variant on `sendWorkspacePreparation` (`R/execution-host-operations.json`, `R/operational-workspace.ts`, `S/prepare-owned-workspace.ts`, `S/workspace-prepare-api.ts`, `S/workspace-archive.ts`, `W/agents/{launch,operational-guard}.ts`). When requested for operational `ownWorktree`, create an exclusive host-private branch `refs/heads/maister-op/{runId}` via `git worktree add -b` at the pinned commit (never reusing/overwriting a preexisting branch; roll back branch + worktree atomically if `assertOwner()` throws — Hole 14; keep `--detach` unchanged for Stage C Flows/`code_delivery`). Record logical name & ref in SQLite `operational_worktree_branches` and PG `operational_workspace_resources.owned_branch_ref`. Track **only** `HEAD` + this owned ref in V3 integrity (sibling Flow refs in the shared cache never trigger false conflicts). Lift `launch.ts:2077`/`5895` for verified `worktree`. Extend `S/operational-evidence-pack.ts` + `stageCPreserve` for full Git evidence (tracked, untracked, ignored, binary, index, reflog heads ≤ 64, Git config, local `refs/maister/retained-archives/...`, zero remote push). On `stageCRelease`, delete the owned branch with `git update-ref -d <ref> <expectedOld>` (never touching foreign refs or shared checkouts; keep `operational_delivery_forbidden` on publish/promotion).
  - RED: Write `IT-ROI-12` and `IT-EDGE-ROI-07` in `web/lib/agents/__tests__/remote-intake.integration.test.ts`: preexisting branch refused; `assertOwner()` throw rolls back newly created branch & worktree; concurrent Flow on same cache does not trip operational integrity; foreign ref or sibling worktree untouched on release; mutated owned branch triggers `operational_owned_refs_changed`; ignored binary + staged index + commit-then-revert reflog preserved via `diagnostic_archive`; `workspace.publish` / `workspace.publication` / promotion refused (`operational_delivery_forbidden`).
  - GREEN: Implement `workspace.prepare.branch.v1`, expected-old deletion, atomic rollback, and full Git evidence packing.
  - REFACTOR: Reuse `S/workspace-git-checkpoint.ts` helpers safely without altering Stage C detached `ownWorktree`.
  - Acceptance criteria: `IT-ROI-12` and `IT-EDGE-ROI-07` green across direct/WSS/HTTPS.
  - Logging: `supervisor.worktree-branch`: `INFO` branch created/deleted (`workspaceHandle`, `ownedBranchRef`), `WARN` preexisting conflict / expected-old mismatch, `ERROR` `operational_delivery_forbidden`.

- [x] **T28 — Derived `workspace_ref`, no-ref `repo_read` decision, and context repositories** `(depends on: T15, T21, T27 | complexity: L)`
  - Covers: `ROE-12` (derived refs & contexts), `EDGE-ROI-08`.
  - Deliverable: Update `W/agents/{launch,operational-context}.ts`, `W/context-mounts/addressed-capture.ts`, `E/{operation-demand,workspace-input-authority,project-placement}.ts`, and `S/{workspace-context-inputs,operational-integrity,workspace-archive}.ts`.
    - Support `workspace_ref: trigger` (webhook `branch`/`ref`, `run.*` workspace branch, normalized `refs/heads/*`) and literal refs; explicitly refuse cross-project events, missing workspace branch on `run.*`, invalid literals, and unsupported ref classes.
    - Enforce ratified D1 no-ref `repo_read` decision: remain explicitly refused (`operational_workspace_ref_required`) by default; if D1 was ratified to enable detached snapshot, resolve `attachment.baseBranch → agent.recommended.baseBranch → project.mainBranch` once as `ephemeral_checkout` (never `shared_repository`) and surface observed ref & SHA in UI.
    - For `contextRepos[]`: require active project grant & applied Git binding on the selected host for **every** sibling repository during placement (`E/project-placement.ts`) and re-check at materialization (`workspace-input-authority.ts:258-280`) and resume (preserving attach-time `agent_project_links` consent). Record ordered `operational_workspace_resources` (`role = 'context'`, `ordinal = 0..N-1`). Ensure `advance(1)` and `verify` scan each `{runDir}/context/{digest}/` independently with fresh limits (`changed > indeterminate > clean`, checking `context_vector_digest`). Ensure `stageCPreserve` packs dirty contexts (`resource: "context"`) and `stageCRelease` removes `{runDir}/context/{digest}/` and runs `git worktree prune` in each sibling cache repo.
  - RED: Write `IT-EDGE-ROI-08` (in `operational-profiles.integration.test.ts`) and context/derived-ref cases of `IT-ROE-12` (in `remote-intake.integration.test.ts`): missing second sibling grant refused before prepare; revoked sibling consent/binding before materialize or resume refused; duplicate alias rejected; tampered context repo during execution or while parked triggers `changed` + `operational_context_integrity_refused` + quarantine + context diagnostic pack; `stageCRelease` removes all `{runDir}/context/*` and leaves zero stale worktree registrations; webhook/`run.*` ref derivation & cross-project refusal verified; no-ref `repo_read` follows D1.
  - GREEN: Implement ordered context verification, placement checks, derived refs, and context disposal.
  - REFACTOR: Share single per-resource `capture`/`verify`/`pack` loop in `S/operational-integrity.ts` and `S/workspace-archive.ts`.
  - Acceptance criteria: `IT-EDGE-ROI-08` and derived-ref/context `IT-ROE-12` assertions green across direct/WSS/HTTPS.
  - Logging: `execution-host.context-integrity`: `DEBUG` per-context ordinal & digest, `INFO` aggregate verdict (`primaryVerdict`, `contextCount`, `aggregateVerdict`), `WARN` missing sibling grant / derived-ref refusal, `ERROR` context tampering.

*(Commit checkpoint **C4a** / **Gate 4a**: `T27`–`T28` — Review dedicated operational branch lifecycle, no-promotion proof, context repo fencing/pruning, and ratified D1 behavior.)*

- [x] **T29 — Unify all non-interactive launch origins and delegated project specialists** `(depends on: T13, T24, T28 | complexity: L)`
  - Covers: `ROE-01` (automated/delegated origins), `ROE-04` (judge token stamping), `ROE-12` (origin unification).
  - Deliverable: Update `W/agents/{launch,triggers,trigger-attempts}.ts`, `W/scheduler/handlers/agent-tick.ts`, `API/agents/[agentId]/event/route.ts`, `W/specialist-assignments/{project-request-intake,project-admission,project-child-dispatch,project-flow-launch,project-routed-manual-intake}.ts`, `W/domain-events/auto-launch.ts`, `API/v1/ext/runs/{delegate,plan}/route.ts`, `W/tasks/{launch-v2,launch-intent,launch-agent-resolution}.ts`, and `W/agents/tokens.ts`.
    - Widen `launch.ts:1803-1808` so authorized automated origins (cron, domain_event, webhook, automation, task-triggered, specialist assignment, delegated independent session child) can use project default host and `executionHostAutoPlacement` (preserving `workspaceMode !== "shared"` and parent-affinity for shared trees).
    - Fix `W/agents/triggers.ts:1418` to persist sanitized `err.details.reason` on legacy event attempts, and return sanitized `details.reason` on `API/agents/[agentId]/event/route.ts:210` (plus verify webhook/schedule/assignment no-Run refusals).
    - Bridge v1 `acceptServerTaskLaunch` callers (`auto-launch.ts:486,576`, `delegate/route.ts:694`, `plan/route.ts:783,845`, `project-flow-launch.ts:125,132`) to `launch-v2` (widening `LaunchActor` in `launch-v2.ts:52-68` and `promoteStoredTaskLaunch` for `delegated_child`, `execution_plan`, `agent_trigger`) when `requiresVersionedTaskLaunchPlacement` is true.
    - Fix `W/tasks/launch-agent-resolution.ts:536-542` unconditional `requireLocalProjectPath` when `sharedRoot.baseCommit` is absent.
    - Fix sibling `W/agents/tokens.ts:438-476` (`issueJudgeAttemptToken`) to call `stampRunHostGrant` (plus sibling regression for `W/evaluations/judges/launch.ts`).
  - RED: Extend `IT-ROE-01`, `IT-ROE-04`, and `IT-ROE-12`: cron, webhook, domain_event, automation, routed specialist assignment, `run_delegate`, and `run_plan` each reach an enrolled remote host; early refusal exposes sanitized `details.reason` without phantom Run; duplicate cron/event/webhook key dedupes; revoked parent blocks child dispatch; `launch-agent-resolution` with `repoPath = null` and missing `sharedRoot.baseCommit` succeeds; judge token is host-stamped.
  - GREEN: Apply origin placement, `launch-v2` actor widening, reason propagation, and token stamp fix.
  - REFACTOR: Extract shared origin-demand helper in `W/agents/operational-remote-launch.ts`; zero agent-name conditionals.
  - Acceptance criteria: All automated/delegated origin tests + `triggers.integration.test.ts` green.
  - Logging: `agents.triggers` / `specialist-assignments.dispatch`: `INFO` origin accepted (`origin`, `attemptId`, `runId`, `hostId`), `WARN` deduped or refused before Run (`reason` only, zero webhook bodies).

- [x] **T30 — Enable host-owned project specialist replacement retries and remote `disposeClaim`** `(depends on: T26, T27, T29 | complexity: M)`
  - Covers: `ROE-10` (host-owned replacement retry), `EDGE-ROE-04` (retry guards).
  - Deliverable: Update `W/agents/{retry,retry-preparation,retry-guards,retry-ownership,project-specialist-retry}.ts` (building on `T10`'s SQL fixes in `project_host_preparation_source`, `project_host_retry_source`, and `guard_project_specialist_replacement_retry`). Lift `retry-preparation.ts:409-412` (`retry_source_unsupported`) for verified `host_owned` operational replacement witnesses (`HostPreparationSource`). Enable operational host-source verification in `retry-guards.ts:177` and `retry-ownership.ts`. Update `W/agents/retry.ts:851-1034` (`disposeClaim`) so abandoned `host_owned` retry allocations reconcile through `stageCPreserve`/`stageCRelease` (never local `worktreesRoot()` FS). Preserve `pre_work_retry` vs `fresh_qualification` vs native replacement, and refuse blind retry after `session.prompt` or observed/unknown external effects.
  - RED: Extend `IT-ROE-10` and `IT-EDGE-ROE-04`: host-owned operational specialist replacement retry succeeds (including pre-prepare failure where `execution_workspace_id IS NULL` and `local_direct` secondary on `remote` project); concurrent retry loses CAS; unsettled `workspace.*` command fences replacement retry; abandoned host-owned retry disposes via `stageCPreserve`/`stageCRelease`; retry refused after `session.prompt` / observed external effect.
  - GREEN: Implement host-owned replacement retry & remote `disposeClaim`.
  - REFACTOR: Isolate legacy `worktreesRoot()` `disposeClaim` helper from host-owned disposal helper.
  - Acceptance criteria: Replacement retry tests + existing `retry.integration.test.ts` green.
  - Logging: `agents.retry`: `INFO` replacement accepted & abandoned claim disposed (`intentId`, `ownershipKind`, `hostId`), `WARN` retry refused (`reason`), `ERROR` disposal exhausted.

- [x] **T31 — Qualify `core:github-intake-gh` and `core:github-intake-mcp` with external-effect dedup** `(depends on: T25, T27, T30 | complexity: M)`
  - Covers: `ROE-12`, `EDGE-ROE-01` (workload probe refusals) — **Slice S3**.
  - Deliverable: Update `W/agents/launch.ts`, `W/mcp/materialization-gate.ts`, `E/{operation-demand,project-run-readiness,project-mcp-placement,client}.ts`, and `S/{workspace-session-inputs,mcp-workload}.ts`. Complete `W/agents/__tests__/remote-intake.integration.test.ts`.
    - Derive routing strictly from frozen declarations (`capability_profile.mcps`, `workspace`, `risk_tier`, `platform_mcp`) — zero agent-name branching.
    - Add bounded, explicitly reviewed read-only workload-readiness observations (bound to package/config digest, binding revision, runner, host/store/boot, readiness TTL) distinguishing `gh` CLI auth from `github-intake` MCP binding + `mcp.prepare.v1` + `MAISTER_MCP_ALLOWED_DIGESTS` + required tools (`get_me`, `list_issues`, `search_issues`, `issue_read`, `add_issue_comment`). Never substitute `gh` for MCP or silently withhold a required MCP ref (refuse before workspace creation).
    - Verify `core/v1.6.0` `core:github-intake-gh` and `core:github-intake-mcp` against controlled fake GitHub API + MCP server on Host B: `task_find_by_source`, `task_source_bind`, `task_create`, `task_external_sources_identity_uq`, pending/completion comment markers, disconnect between pending comment → task creation → completion comment (zero duplicates on reconnect), orphan pending marker → human-held block, and full Intake → `task.created` → Triager chain. Enable Slice S3.
  - RED: Complete `IT-ROE-12` and probe cases of `IT-EDGE-ROE-01`: host missing `gh` auth refused for `github-intake-gh`; host missing `github-intake` binding or untrusted digest refused for `github-intake-mcp`; required MCP never silently withheld; disconnect mid-import creates zero duplicate tasks/comments; orphan pending marker blocks creation.
  - GREEN: Both Intake variants pass independently across direct, WSS, and HTTPS (plus existing `operational-core.integration.test.ts`).
  - REFACTOR: Share workload-readiness observation cache with `E/project-run-readiness.ts` (zero arbitrary probe commands or auto credential install).
  - Acceptance criteria: **Slice S3** (`IT-ROI-12`, `IT-EDGE-ROI-07`, `IT-EDGE-ROI-08`, `IT-ROE-12`) 100% green across direct/WSS/HTTPS; zero secret/issue-body leaks.
  - Logging: `agents.workload-readiness` / `agents.intake`: `INFO` probe class & outcome (`transportClass: "gh"|"mcp"`, `outcome`, `bindingRevision`), `WARN` missing/stale probe or orphan-marker hold — **never** log `gh` tokens, MCP env values, or issue bodies.

*(Commit checkpoint **C4b** / **Gate 4b**: `T29`–`T31` — Independent review of **Slice S3**: all launch origins, replacement retries, both GitHub Intake variants, external-effect dedup.)*

### Phase 5 — Company Operational Agents, Specialists & Coordinator Flows

*Separately deliverable slice (**S4**). Zero synthetic projects; zero borrowed project grants. Reuses `workspaces` + `workspace_input_captures` cleanly via nullable `workspaces.project_id` + `workspaces.company_id` (Hole 1).*

- [x] **T32 — Add company-to-host authorization, nullable `workspaces.project_id` + `company_id`, and migration `OC` (`0528`)** `(depends on: T03, T13 | complexity: L)`
  - Covers: `ROC-01`, `ROC-02`, `ROC-03`, `EDGE-ROC-01`.
  - Deliverable:
    - Add `hosts:manage` to `COMPANY_ACTIONS` (`W/company/types.ts:116-137`) and wire into `W/company/authority.ts`.
    - Implement migration `OC` (`0528_company_execution_host_grants`, §6D.3) in `W/db/schema.ts`:
      - Make `workspaces.project_id` nullable, add `workspaces.company_id` FK (`companies(id) ON DELETE CASCADE`), make `workspaces.branch` nullable strictly for `ownership_kind = 'host_owned' AND company_id IS NOT NULL AND base_commit IS NULL`, enforce `workspaces_scope_owner_check` XOR CHECK (keeping `legacy_path` strictly `project_id IS NOT NULL AND company_id IS NULL AND branch IS NOT NULL`).
      - Add `execution_host_company_offers`, `execution_host_company_grants`, `execution_host_company_readiness`, `execution_host_company_run_token_grants`, and `companies.{default_execution_host_id,execution_host_preference_revision,execution_host_auto_placement}`.
      - Update all 6 canonical SQL functions/triggers (`guard_addressed_stop_owner`, `check_company_cancellation_command` blocking `workspace.*`, `guard_company_replacement_retry` fencing unsettled `workspace.*`, `company_flow_retry_has_dispatch_witness` excluding pre-prompt `workspace.*`, new `guard_execution_host_company_run_token_grant`, and `attention_workspaces_*` → `project_or_company`), then run `db:canonical-sql` + `db:erd`.
    - Create `E/{company-offers,company-grants,company-preference,company-run-credentials}.ts`, update `E/enrollment/administration.ts`, and add `PUT`/`DELETE API/admin/execution-hosts/[id]/company-grants/[companyId]/route.ts`, `PUT`/`DELETE API/execution-hosts/[id]/company-offers/[companyId]/route.ts`, and `PATCH API/companies/[id]/execution-host-preferences/route.ts` enforcing dual host-admin + company `hosts:manage` authority, personal-host offer checks, expected-revision CAS, and audit logging.
  - RED: Write `IT-ROC-01`, `IT-ROC-03` (in `remote-company.integration.test.ts`) and `IT-ROC-02`, `IT-EDGE-ROC-01` (in `remote-operational-upgrade.integration.test.ts`): project-only grant denied for company workload; unrelated company admin denied; personal host without active offer denied; stale grant/CAS revision rejected; SQL insert violating `workspaces_scope_owner_check` (both IDs null, both non-null, `legacy_path` with null `project_id`, company row with non-null `branch`) rejected (`23514`); company `workspace_input_captures` row inserts cleanly against company `workspaces.id`; `workspace.prepare`/`materialize`/`integrity.{capture,advance}` blocked under `company_cancellation_intent`; populated `0527 → 0528` preserves existing `companies` & `workspaces`.
  - GREEN: Apply `0528`, canonical SQL, services, and admin routes; run DB checks & tests.
  - REFACTOR: Share offer/grant CAS helpers without sharing authorization tables.
  - Acceptance criteria: `IT-ROC-01`–`IT-ROC-03`, `IT-EDGE-ROC-01`, `db:canonical-sql --check`, and `db:erd --check` green.
  - Logging: `company.host-grants`: `INFO` grant/offer/preference updated (`companyId`, `hostId`, `revision`, `actorId`), `WARN` unauthorized / missing offer / CAS conflict.

- [x] **T33 — Implement SQLite `v31` company bindings, projectless `workspaceProtocol`, placement, and `workspaces.projectId` narrowing** `(depends on: T32 | complexity: L)`
  - Covers: `ROC-04`, `ROC-05`, `EDGE-ROC-02`.
  - Deliverable:
    - Bump supervisor SQLite `HOST_STATE_SCHEMA_VERSION` `30 → 31` adding `host_company_bindings` (`STRICT`, `S/host-state.ts`).
    - Add `applyCompanyBinding`, `probeCompanyFacade`, `checkCompanyRunner` + required `company.execution.v1` and optional `workspace.prepare.company.v1` to `R/execution-host-operations.json`, `R/execution-host-control.ts`, `R/execution-host-channel.schema.json` (3-way sync), `S/workload-profile.ts`, `S/artifact-execution-profile.ts`, `E/contracts.ts`, `E/transports/{local-direct,outbound,ledger-control,wss-gateway,https-poll}.ts`, and `S/connector/read-dispatch.ts`.
    - Create `S/workload-company-bindings.ts` (`POST /_workload/company-bindings`, `POST /_workload/company-facade/:companyId` probing `MAISTER_MCP_TOOLSET=company`, `POST /_workload/company-runner-checks`).
    - Fix `S/http-api.ts:2453-2467` so `GET /capabilities` advertises `workspaceProtocol: [1]` when `company.execution.v1` / `host_company_bindings` (or direct company mode) is enabled even when `workspaceSources.size === 0`.
    - Fix `S/prepare-owned-workspace.ts:302-355` so `emptyDirectory` with `companyId` adopts with `projectSlug = "_company"` and populates `workspaces.company_id`.
    - Fix `E/transports/ledger-control.ts:325-332`, `E/workspace-input-authority.ts:130-149`, `E/project-admission.ts:115-128`, and `E/operation-demand.ts:305` so `projectId === null` enforces active company lease/grant + `company.execution.v1` (eliminating silent no-ops and project-binding errors on company `emptyDirectory`).
    - Create `E/company-placement.ts` and `E/company-bindings.ts` reusing `E/host-capacity.ts` ranking with zero `projectId`.
    - Narrow `workspaces.projectId` (`string | null`) cleanly across all **19** project-scoped TS consumers verified in §4 (`workspace-read-authority.ts`, `workspace-retained-capture.ts`, `workspace-capture-control.ts`, `project-checks.ts`, `workspace-recovery-authority.ts`, `workspace-prepare-projector.ts`, `workbench-lifecycle/service.ts`, `workbench-git/service.ts`, `launch-agent-execution.ts`, `queries/digest.ts`, `agents/launch.ts`, `addressed-flow-persona.ts`, `operational-context.ts`, `scratch-runs/*`, `gc/{workspace-gc,workspace-reconciler}.ts`, `runs/{failed-node-restart,takeover-context}.ts`).
  - RED: Write `IT-ROC-04`, `IT-EDGE-ROC-02` (in `supervisor/src/__tests__/operational-integrity-upgrade.integration.test.ts`) and `IT-ROC-05` (in `remote-company.integration.test.ts`): projectless host (`workspaceSources.size === 0`) advertises `workspaceProtocol: [1]` and prepares `_company` `emptyDirectory`; projectless host without `company.execution.v1` refused; `ledger-control.ts` & `workspace-input-authority.ts` reject ungranted/cross-company prepare & materialize; `assertRetainedProjectDemand` enforces company lease on `projectId === null`; `v30 → v31` preserves integrity snapshots; total ops = `90/128` (`96/128` hello); `typecheck` passes across all 19 narrowed TS consumers.
  - GREEN: Implement SQLite `v31`, company binding endpoints, transport wiring, placement, and TS narrowing.
  - REFACTOR: Share `host-capacity.ts` occupancy ranking and `runner-smoke-engine.ts` runner probe across project and company scopes.
  - Acceptance criteria: `IT-ROC-04`, `IT-ROC-05`, `IT-EDGE-ROC-02`, `validate:contracts`, and full `typecheck` green.
  - Logging: `company.placement` / `supervisor.company-bindings`: `INFO` company binding applied & host selected (`companyId`, `hostId`, `grantRevision`), `DEBUG` refused dimensions, `WARN` missing binding / unready company facade.

*(Commit checkpoint **C5a** / **Gate 5a**: `T32`–`T33` — Review `OC` (`0528`) nullable `workspaces.project_id`, SQLite `v31`, 19 narrowed TS consumers, projectless `workspaceProtocol`, zero local supervisor contact on remote pin.)*

- [x] **T34 — Route company specialist operational agents (`launch`, `intake`, `retry`) to selected host** `(depends on: T18, T33 | complexity: L)`
  - Covers: `ROC-06`, `EDGE-ROC-03` (specialist half).
  - Deliverable:
    - Replace **5** specialist `localHost` call sites with `E/company-placement.ts` (preserving `localHost` only when local/default host is selected): `W/agents/company-agent-launch.ts:93, 271`, `W/agents/company-retry.ts:445`, `W/specialist-assignments/company-request-intake.ts:65`, `W/specialist-assignments/company-trigger-intake.ts:94`.
    - Move `transportForExecutionHost(...).diagnostics({ refresh: true })` **outside** `db.transaction` in `company-agent-launch.ts:400-408`.
    - Read per-host `execution_host_company_readiness` instead of global `platformAcpRunners` in `company-agent-launch.ts`, `company-session-context.ts`, and `company-retry.ts`.
    - Reserve company `host_owned` `workspaces` row (`company_id = companyId`, `project_id = NULL`, `branch = NULL`, `base_commit = NULL`) + `operational_workspace_resources` (`owner_kind = 'company'`) + `workspace_input_captures` + `Pending` `prepare → capture → materialize → advance` (zero Web `mkdir`/`readdir`!).
    - Stamp company run tokens via `execution_host_company_run_token_grants`; verify `toolset: "company"` in `S/workspace-session-inputs.ts:31`; explicitly refuse installation-scoped toolsets on remote hosts.
    - Fix `E/events/workspace-prepare-projector.ts:403, 681`, `E/prompt-owner-application.ts:394`, and `E/workspace-stop.ts:184-187` for `projectId === null` company runs.
  - RED: Write `IT-ROC-06` and specialist cases of `IT-EDGE-ROC-03` in `web/lib/specialist-assignments/__tests__/remote-company.integration.test.ts`: remote company specialist makes zero `localHost` calls, zero Web FS calls, and zero `diagnostics()` calls inside an open SQL tx; company token denied on installation-scoped or cross-company endpoints; `Pending` prep failure settles cleanly (no `inconsistent()` throw on `!projectId`); `Stop` cancels company `Pending` prep; company specialist replacement retry fences unsettled `workspace.*` and succeeds after pre-prompt failure.
  - GREEN: Update all 5 sites, company workspace reservation, token stamping, projector/stop/prompt-owner fixes.
  - REFACTOR: Extract shared `reserveAddressedCompanyWorkspace` helper for reuse by `T35` (`company-flow-launch.ts`).
  - Acceptance criteria: `IT-ROC-06`, specialist `IT-EDGE-ROC-03`, and existing `company-agent-context.integration.test.ts` green.
  - Logging: `company.launch`: `INFO` specialist reserved/dispatched (`companyId`, `runId`, `hostId`, `grantRevision`), `WARN` installation-toolset refusal / diagnostics failure / revoked grant.

- [x] **T35 — Enable remote company coordinator Flows (`runner-core.ts`, `runner-graph.ts`, `runner-agent.ts`)** `(depends on: T34 | complexity: L)`
  - Covers: `ROC-07`, `EDGE-ROC-03` (coordinator Flow half) — resolves **Hole 12** (12 verified blockers).
  - Deliverable:
    - Replace the remaining **2** `localHost` call sites in `W/agents/company-flow-launch.ts:98, 245` with `E/company-placement.ts`, move `diagnostics({ refresh: true })` outside `db.transaction` (`company-flow-launch.ts:389-397`), read `execution_host_company_readiness` in `company-flow-launch.ts` & `company-flow-session-context.ts`, and reserve company `host_owned` `workspaces` (`company_id`, `branch = NULL`) via `reserveAddressedCompanyWorkspace` (`T34`).
    - Update `W/flows/graph/runner-core.ts:142, 310` so `LoadedCompanyRun` loads its `host_owned` `workspaces` row (instead of hardcoding `workspace: null`) while preserving local company Flows cleanly.
    - Update `W/flows/graph/runner-graph.ts` (`:2518-2554, 3255-3257, 3386, 3606, 4535-4536, 4744-4785, 6936`) and `W/flows/runner-agent.ts` (`:1515, 2216`):
      - Include host-owned company Flows in `addressedWorkspace` handling (`worktreePath = null`, skip local `companyAgentWorkdirPath`, skip `hasManagedWorktreeProvenance`, skip `ensureWorkspaceAdopted` → never hits `outbound.ts:432` `unsupported("adoptWorkspace")`).
      - Route `materializeNodeCapabilities` (`:2518-2554`) through `prepareAddressedCapabilityProfile` instead of local `materializeCompanyFlowNodeCapabilities` / `mkdir` / `readdir` (`company-flow-workspace.ts:44-173`, `company-flow-materialization.ts:66-130`).
      - Route `assertOperationalDispatchIntegrity` (`runner-agent.ts:1515`) through remote `workspace.integrity.verify` (`pre_create` / `pre_prompt`).
    - Route `W/run-results/company-flow-terminal.ts:207, 241-249` through remote `workspace.integrity.verify` (`terminal`) and `operational-remote-disposition.ts` when V3 baseline is present.
  - RED: Write `IT-ROC-07` and coordinator Flow cases of `IT-EDGE-ROC-03` in `web/lib/specialist-assignments/__tests__/remote-company.integration.test.ts`: remote company coordinator Flow (`stand-maintenance` topology) runs on Host B with zero `localHost` calls, zero Web `mkdir`/`readdir`/`hasManagedWorktreeProvenance`/`adoptWorkspace` calls, passes remote `capture → materialize → advance → pre_create → terminal` integrity checks, delegates a child specialist independently, and passes pre-work retry (verifying `company_flow_retry_has_dispatch_witness` excludes pre-prompt `workspace.*`).
  - GREEN: Update `company-flow-launch.ts`, `runner-core.ts`, `runner-graph.ts`, `runner-agent.ts`, `company-flow-{workspace,materialization,terminal}.ts`.
  - REFACTOR: Extract concise `isAddressedCompanyFlow(loaded)` helper in `runner-core.ts` so `runner-graph.ts` branches cleanly without duplicating `addressedProject` logic.
  - Acceptance criteria: `IT-ROC-07`, `IT-EDGE-ROC-03`, and existing `company-flow-context.integration.test.ts` green.
  - Logging: `company.flow-runner`: `INFO` addressed company flow step/terminal (`companyId`, `runId`, `nodeId`, `hostId`), `WARN` pre-dispatch integrity/authority refusal.

- [x] **T36 — Separate specialist placement from stand-connector routing and fix company HITL/cleanup** `(depends on: T24, T35 | complexity: M)`
  - Covers: `ROC-08`, `ROC-09`, `EDGE-ROC-04`, `EDGE-ROC-05`.
  - Deliverable:
    - Update `W/stand-operations/{restart-dispatch,observe,logs,verify,reconcile,target-registry}.ts`: add `resolveStandTargetTransport(db, targetId)` replacing all 5 hardcoded `defaultTransport()` sites (`restart-dispatch.ts:314`, `observe.ts:46`, `logs.ts:43`, `verify.ts:78`, `reconcile.ts:65`). **Fix `restart-dispatch.ts:260-266`** so `stand.dispatch` `execution_commands` is issued against the **stand target's owning direct host** (keeping the 5 `*Stand*` ops `directOnly = 6`), **never** the remote specialist's `actor.host`! Refuse launch when a stand-target workload's required connector route is unavailable.
    - Fix `W/services/agent-question.ts:942` to promote the `flow` pool (not always `agent`) when recovering a `flow` assignment question.
    - Enable company-scoped Structured Ask v2 answer media (`MAISTER_R3_SPECIALIST_FILE_QUESTIONS=1`) across `W/services/{structured-ask-uploads,assignment-question,agent-question-media}.ts` and `W/specialist-assignments/question-authority.ts`, enforcing `company_grants` (`assignments:answer`) and active `execution_host_company_grants`.
    - Fix `W/gc/workspace-gc.ts:293` to exclude company flows (`NOT (run_kind = 'flow' AND company_id IS NOT NULL)`), and extend `W/gc/operational-remote-disposition.ts` to dispose company `emptyDirectory` workspaces via `stageCPreserve`/`stageCRelease` (reusing the exact same `workspaces` lifecycle claim as project runs!).
  - RED: Write `IT-ROC-08`, `IT-ROC-09`, `IT-EDGE-ROC-04`, `IT-EDGE-ROC-05` in `web/lib/specialist-assignments/__tests__/remote-company.integration.test.ts`: remote specialist on Host B invokes `stand_operation_{observe,logs,verify,dispatch}` → routed to target's direct connector on Host A (never Host B's outbound channel); unavailable/blocked connector refuses launch before prepare leaving stand unchanged; company flow `assignment_question` recovery wakes `flow` pool; company Ask v2 answer media uploads & delivers on resume (and denies cross-company); `workspace-gc` skips company flows; `operational-remote-disposition` disposes clean and dirty (`diagnostic_archive`) company `emptyDirectory` workspaces cleanly.
  - GREEN: Apply stand routing, HITL media/recovery, and GC fixes.
  - REFACTOR: Centralize stand-target transport lookup in `W/stand-operations/target-registry.ts`.
  - Acceptance criteria: `IT-ROC-08`, `IT-ROC-09`, `IT-EDGE-ROC-04`, `IT-EDGE-ROC-05`, and `@maister/stand-connector` (Node 24) tests green.
  - Logging: `stand-operations.routing` / `company.disposition`: `INFO` stand op routed (`operationId`, `specialistHostId`, `connectorHostId`) & company workspace released, `WARN` unavailable connector / revoked media authority.

- [x] **T37 — Qualify company specialists, coordinator Flow delegation, and `stand-operations`** `(depends on: T35, T36 | complexity: M)`
  - Covers: `ROC-10` (integration & E2E), `EDGE-ROC-06` (grant revocation) — **Slice S4**.
  - Deliverable: Complete `W/specialist-assignments/__tests__/remote-company.integration.test.ts` and extend `web/e2e/platform-agents-remote-operational.spec.ts`. Exercise `stand-operations/v0.1.0`: `stand-operations:diagnostic` (manual & delegated, `evidence_findings_v1` in `operational_evidence_v2`), `stand-operations:inspector` (cron, idempotent `inspect` intent + `verify`), and `stand-maintenance` coordinator Flow (`coordinate` → `assignment_question_ask` → checkpoint/resume → delegate `diagnose-stand` → interrupted child `recover_interrupted` → `authorize` → separate operation approval → `execute` `stand_operation_dispatch` → `verify` → `operational_evidence_v2` export) on projectless Host B across direct, WSS, and HTTPS, while stand connector runs on its configured direct owner. Include cross-company/project-only denial, grant revocation before dispatch & during resume, mixed-source disclosure refusal, company replacement retry, and company `diagnostic_archive` cleanup. Enable Slice S4.
  - RED: Confirm company `stand-operations` scenarios fail prior to `T32`–`T36` and ungranted/revoked/cross-company requests stay refused.
  - GREEN: Full `IT-ROC-10`, `E2E-ROC-10`, `IT-EDGE-ROC-06`, `stand-connector` (`Node 24`), and existing company regression controls pass.
  - REFACTOR: Reuse distributed harness helpers from `web/test-support/remote-operational.ts`.
  - Acceptance criteria: **Slice S4** 100% green across direct/WSS/HTTPS; zero synthetic projects or raw stand logs leaked.
  - Logging: Safe IDs, host/store pseudonyms, `operationIds`/`verificationIds`, zero raw stand logs or tokens.

*(Commit checkpoint **C5b** / **Gate 5b**: `T34`–`T37` — Independent review of **Slice S4 (Company)**: zero `localHost` on remote pins, `runner-graph.ts` remote company Flow, stand-connector routing separation, company HITL/cleanup.)*

### Phase 6 — Cross-Cutting Recovery, Compatibility, Upgrade, Packaging, UX & Docs

*Apply each slice's relevant subset before enabling S1–S4; run the full combined pass here before S5.*

- [x] **T38 — Harden cross-profile recovery, `continuation-worker` 240s scans, multi-window media, isolation seam, and mixed versions** `(depends on: T20, T26, T31, T37 | complexity: L)`
  - Covers: `EDGE-ROI-05`, `EDGE-ROE-08` (all 18 recovery windows `R01`–`R18`, multi-window, mixed versions).
  - Deliverable: Complete `E/__tests__/operational-profiles.integration.test.ts` and harden `E/{recovery,retirement,capability-decision,runtime-object-holds,runtime-object-retention}.ts`, `W/agents/{continuation-worker,prompt-owner}.ts`, and `W/attachments/dialogue-attachments.ts`.
    - Exercise all 18 failure/recovery windows (`R01`–`R18` in §8A) across `none`, `repo_read`, `worktree`, and company `none`.
    - Fix `W/agents/continuation-worker.ts:168` 5s per-iteration timeout so slow remote integrity scans (up to 240s) dispatch asynchronously via `202` + outbox wake (never aborting or spinning).
    - Verify `multiWindowUploadV2` (`> 8 MiB` up to `25 MiB`, 4 × 8 MiB windows) for package bundles, `dialogue_attachments`, specialist attachments, Ask v2 answer files, and 8 MiB `diagnostic_archive` readbacks on direct, WSS, and HTTPS.
    - Verify `E/retirement.ts:180-189` skips `WORKSPACE_COMMAND_SCHEMA` integrity commands cleanly while compacting eligible non-held commands.
    - Audit & test the **isolation & Kubernetes seam contract** (§6A.5): zero OS paths/PIDs/UIDs in Web commands/projections, private integrity store outside mounts, `setsid` caveat documented, `host-state.ts:1269-1308` rejects legacy pilot tables.
    - Verify mixed-version matrix (§12) across all 4 Web × supervisor combinations.
  - RED: Write failing tests in `operational-profiles.integration.test.ts` for `continuation-worker` 5s timeout with slow scan, `> 8 MiB` multi-window operational package/attachment, partial capability peer, and every uncovered `R01`–`R18` window.
  - GREEN: All 18 recovery windows, multi-window transfers, isolation seam checks, and mixed-version tests pass across direct, WSS, and HTTPS.
  - REFACTOR: Consolidate recovery fixtures; eliminate duplicated retry/backoff logic.
  - Acceptance criteria: `IT-EDGE-ROI-05` & `IT-EDGE-ROE-08` 100% green across all 3 transports and all 4 profiles.
  - Logging: `execution-host.recovery`: `DEBUG` reconciliation decision (`reconcile|requeue|hold|yield`), `WARN` stale epoch / unproven process / mixed-version refusal, `ERROR` exhaustion.

- [x] **T39 — Finalize clean/populated PostgreSQL & SQLite upgrade, rollback, and cutover drills** `(depends on: T10, T17, T32, T33 | complexity: M)`
  - Covers: Upgrade & rollback verification for `EDGE-ROI-03`, `EDGE-ROC-01`, `EDGE-ROC-02`.
  - Deliverable: Complete `W/db/__tests__/remote-operational-upgrade.integration.test.ts` and `S/__tests__/operational-integrity-upgrade.integration.test.ts`. Re-verify ADR (`247+`), main migration `idx` (`526`–`528`, strictly increasing `when`, historical gaps `[64, 69, 74, 75]` untouched), Brain (`0019`) untouched, and SQLite (`v30`–`v31`) against actual integration parent. Seed a populated `0525` PG DB containing historical V1/V2 local operational runs (active, `NeedsInputIdle`, `Done`, `Failed`, `Crashed`, quarantined, cleanup `retry`/`exhausted`), `code_delivery`, Scratch, Flows, and company runs; upgrade `0525 → 0526 → 0527 → 0528` proving zero data loss, zero invented `clean` backfills, and older-writer rejection without `maister.remote_operational_writer = 'v1'`. Seed a populated SQLite `v29` host DB and upgrade `v29 → v30 → v31` (verifying legacy isolation-pilot tables fail closed). Exercise forward-only rollback drill (§12).
  - RED: Direct SQL attempts to write V3 baseline without `maister.remote_operational_writer = 'v1'`, violate `workspaces` XOR, diverge SQLite shape, or skip a journal timestamp.
  - GREEN: Clean + populated upgrade suites, `db:canonical-sql --check`, `db:erd --check`, `migration-journal-integrity.test.ts`, and `stage-d-host-upgrade.integration.test.ts` green.
  - REFACTOR: Keep SQL seed helpers concise and aligned with `web/lib/db/README.md`.
  - Acceptance criteria: Zero data loss across `0525→0528` & `v29→v31`; forward-only rollback drill verified.
  - Logging: Test-only safe predecessor/target versions and row-count checks.

*(Commit checkpoint **C6a** / **Gate 6a**: `T38`–`T39` — Independent review of all 18 recovery windows, mixed-version parity, populated upgrades, and rollback.)*

- [x] **T40 — Complete full EN/RU UI surfaces, deploy packaging, and 3-way nginx parity** `(depends on: T19, T26, T31, T37 | complexity: L)`
  - Covers: `ROE-06` (full multi-profile UI), `ROC-10` (company admin UI).
  - Deliverable: Complete remaining UI surfaces: `web/components/admin/execution-host-inventory-live.tsx` (company grants/offers create/revoke with expected revision), `web/components/agents/task-qualification-control.tsx` (selected host, observed pin, candidate vs accepted, drift/requalify), `web/components/automations/automation-rows.tsx` (no-Run schedule/event refusal reasons), `web/components/specialist-assignments/assignment-lifecycle.tsx` (host, profile, placement refusal, company grant status), `web/components/board/panels/project-execution-host-settings.tsx` (inherit / pin / Auto / clear / re-set consistency for operational agents), `web/components/runs/operational-run-result.tsx` (complete `diagnostic_archive` readback, quarantine vs indeterminate, cleanup rearm). Verify URL-driven state, HeroUI shared controls, keyboard/focus restoration, accessible live announcements, `run-stream-provider.tsx` SSE replay (zero polling), strict `CLIENT_NAMESPACES`, paired `web/messages/{en,ru}.json`, and authorized redaction. Update `deploy/{maister-supervisor.service,maister-supervisor-connector.service,maister-supervisor-workload.service,maister-supervisor-workload-darwin.sh,compose.enrolled-supervisor.yml,maister-supervisor.release.Dockerfile,maister-supervisor.mjs,maister-supervisor-darwin.mjs,windows/native_windows.go}` so `<stateDirReal>/operational-integrity/` stays `0o700` workload-user-only (unreadable by connector) and `MAISTER_WORKSPACE_INTEGRITY_*` stays Web-only. Preserve **3-way nginx parity** (`execution-host-stage-d-contracts.test.mjs:505-537`) if `deploy/maister-web.nginx.conf` changes.
  - RED: Extend `E2E-ROE-06` and `E2E-ROC-10` in `web/e2e/platform-agents-remote-operational.spec.ts`: unauthorized user cannot see forbidden host/company counts; keyboard/focus restored on error; reload keeps filter/tab; `i18n-client-namespaces.test.ts` & `execution-host-stage-d-contracts.test.mjs` catch namespace/packaging/nginx drift; connector user cannot read `operational-integrity/` in `compose.enrolled-supervisor.yml`.
  - GREEN: All UI, a11y, i18n, and packaging checks pass in EN and RU.
  - REFACTOR: Deduplicate host/grant badges and safe-reason presenters using existing HeroUI wrappers.
  - Acceptance criteria: `E2E-ROE-06`, `E2E-ROC-10`, `i18n-client-namespaces.test.ts`, and deploy contract checks green.
  - Logging: Server-side `DEBUG` for sanitized action/reason only; zero secrets/paths in client props or SSE.

- [x] **T41 — Mandatory engineering and bilingual EN/RU documentation checkpoint (via `$aif-docs`)** `(depends on: T39, T40 | complexity: M)`
  - Covers: Spec-to-implementation consistency across all 56 requirements.
  - Deliverable: Invoke `$aif-docs` (following `docs/CLAUDE.md` and `site-docs/AGENTS.md`) to finalize: `docs/decisions/adr-247.md`, `docs/decisions.md`, `SA/remote-operational-{integrity,execution,company}.md`, `SA/remote-operational-agents-traceability.md` (promote rows `Planned → Implemented` **only** where exact §9B owning test ID passed on candidate SHA; leave `QL-*` rows `Planned` until `T44`/`T45`!), `docs/screens/*.md`, `docs/{configuration,deployment,supervisor,error-taxonomy}.md`, and paired EN + RU `site-docs/{operations/execution-hosts,guides/operational-agents,guides/stand-maintenance,administration/project-platform-agents,administration/scheduler-and-automations}.md` + `site-docs/ru/` mirrors. Grep for stale "local-only" or "Designed" claims and confirm zero unsupported profiles are advertised.
  - RED: Verify stale local-only grep, broken link check, and `validate:remote-operational-coverage` catch any missing owning test ID on `Implemented` rows.
  - GREEN: `pnpm validate:remote-operational-coverage`, `pnpm validate:contracts`, `pnpm validate:docs:all`, `pnpm site-docs:validate`, and `pnpm --filter @maister/site-docs links` all pass.
  - REFACTOR: Maintain single canonical owner per contract with cross-links (R7); verify R5a `<= 12` `^[ \t]*- ` bullets across all `ANALYTICS_GROUPS`.
  - Acceptance criteria: All 5 doc/contract validators 100% green; zero unsupported profiles advertised; traceability status strictly honest.
  - Logging: Docs-only — record validator pass output and any rows intentionally left `Planned`.

*(Commit checkpoint **C6b** / **Gate 6b**: `T40`–`T41` — Independent review of full docs/contracts/ERD drift, EN/RU parity, packaging `0o700` permissions, and honest traceability status.)*

### Phase 7 — CI Integration, Regression & Physical Multi-Machine Qualification

- [x] **T42 — Register new suites in CI A/B lanes and verify collectability** `(depends on: T20, T26, T31, T37–T39 | complexity: S)`
  - Covers: CI collectability for all 8 new integration suites + 1 E2E spec.
  - Deliverable: Register the 6 new Web integration suites (`lib/agents/__tests__/{remote-operational,remote-triager,remote-intake}`, `lib/specialist-assignments/__tests__/remote-company`, `lib/execution-host/__tests__/operational-profiles`, `lib/db/__tests__/remote-operational-upgrade`) in `scripts/run-stage-ab-tests.mjs` `laneSuites.web` (78 → 84, balanced across the **3** CI shards `--shard 1/3..3/3` in `execution-data-plane`) and the 2 new supervisor suites (`operational-integrity`, `operational-integrity-upgrade`) in `laneSuites.supervisor` (19 → 21 in `execution-runtime-supervisor`). Preserve exact `requiredIsolationCases` (67 Darwin / 66 elsewhere) and 6 macOS Intel parts. Add `e2e/platform-agents-remote-operational.spec.ts` to `.github/workflows/ci.yml` (`remote-project-browser-acceptance` — not a label-only job!). Update `scripts/run-stage-ab-tests.test.mjs` and confirm zero duplication with `test:integration:remainder`.
  - RED: Verify `pnpm test:stage-ab-lane` fails if a suite is unregistered or duplicated.
  - GREEN: `pnpm test:stage-ab-lane` passes; verify all 3 Web shards and supervisor A/B lane collect the exact new files (zero 0-test collections, zero skipped isolation cases).
  - REFACTOR: Balance shard runtime across `--shard 1/3..3/3`.
  - Acceptance criteria: `pnpm test:stage-ab-lane` and all 3 Web shards collect 100% of new suites cleanly.
  - Logging: Record collected test counts per file and shard.

- [x] **T43 — Extend installed-artifact, multi-replica, and 3-transport qualification scripts** `(depends on: T40, T42 | complexity: M)`
  - Covers: `ROC-10` / `ROE-*` installed & multi-replica CI proof.
  - Deliverable: Extend `web/scripts/{smoke-stage-d-web-replicas,qualify-stage-d,stage-d-installed-run,stage-d-run-proof,smoke-production-split-users}.ts` (and `.github/workflows/ci.yml` `execution-stage-d-replicas` / `execution-stage-d-artifacts` / `execution-image` invocations) to verify remote operational execution (`none` + `repo_read` Triager + company `none` with mock adapter) across 2 Web replicas, WSS + HTTPS-only proxy + direct `--addressed-two-host`, connector swap, dropped post-effect ACK, interrupted cleanup, and old pinned predecessor release (`463493c303dbd252338c1a7f5f17c514cd3d55ce`) explicit refusal.
  - RED: Confirm `stage-d-run-proof.ts` rejects synthetic receipts, HTTP-only transport, wrong `hostId`/`storeId`, missing integrity observation, or surviving child process.
  - GREEN: `smoke-production-split-users.ts --addressed-two-host`, `smoke-stage-d-web-replicas.ts --multi-window-transfers --remote-operational`, and `qualify-stage-d.ts --fixture production-proxy --remote-operational` pass on the frozen candidate build/image.
  - REFACTOR: Share proof validators between `stage-d-run-proof.ts` and `scripts/stage-d-qualification.mjs`.
  - Acceptance criteria: All 3 installed/replica/production-proxy scripts green on frozen candidate artifact with redacted proof bundles.
  - Logging: Redacted proof bundle (artifact digest, candidate SHA, attempt ID, transport mode, `hostId`/`storeId` pseudonym, zero secrets).

- [x] **T44 — Add live-adapter remote operational qualification spec** `(depends on: T26, T31, T37, T42 | complexity: M)`
  - Covers: `QL-ROC-10` / live-provider boundary for Triager, Intake, and `stand-operations`.
  - Deliverable: Create `web/e2e/live-remote-operational.spec.ts` (wired into `web/playwright.live.config.ts`) that explicitly pins an enrolled/direct independent remote supervisor (failing immediately on any ambient local fallback!), runs real `core/v1.6.0` `core:triager` with a real `claude` or `codex` adapter on a disposable private branch containing a unique hidden non-secret source fact absent from the task prompt, completes a real `ask_human` clarification + checkpoint + resume, verifies `triage_set` publication and downstream Flow first step, and includes optional gated specs for `core:github-intake-gh`, `core:github-intake-mcp`, and `stand-operations` on approved disposable targets. A skipped spec leaves its live gate explicitly open.
  - RED: Run against a misconfigured/local-only host to confirm the spec fails closed instead of silently running locally.
  - GREEN: Pass against an approved live provider/adapter & disposable repo (when operator-authorized); record provider, model, adapter version, and correlated invocation IDs.
  - REFACTOR: Isolate spend/timeout guards and cost-cap cleanup inside the live fixture.
  - Acceptance criteria: Fail-closed local-fallback negative test green; live spec green when operator-authorized (otherwise explicitly reported open).
  - Logging: Safe provider/model/adapter version, Run/task IDs, exact SHA — zero prompts, source bodies, or API keys.

- [ ] **T45 — Execute physical two-machine (+ optional third-host) qualification and sign-off** `(depends on: T41–T44 | complexity: M)`
  - *Status note:* All local deterministic, real PostgreSQL/SQLite/Git/supervisor, 3-transport (`direct`/`wss`/`httpsPoll`), Playwright E2E, CI A/B lane, contract, and EN/RU documentation gates are verified green on `codex/remote-operational-agents-rpe`. Physical 2/3-machine execution and live-provider `QL-ROC-10` / `QL-EDGE-ROC-06` runs require external physical hosts and operator-authorized live provider spend; `ROC-10` and `EDGE-ROC-06` intentionally remain `Planned` in `docs/system-analytics/remote-operational-agents-traceability.md` until executed on physical hardware.
  - Covers: `QL-ROC-10`, `QL-EDGE-ROC-06`, and physical sign-off across §11 (**Slice S5**).
  - Deliverable: Execute the physical runbook (§14) on Host A (Web + PG + primary, zero checkout/workload creds), Host B (enrolled remote supervisor, zero PG access, zero shared FS, tested over WSS, HTTPS-only proxy, and trusted direct), and optional Host C (independent downstream Flow placement + heterogeneous exclusion) on the frozen candidate SHA. Verify every applicable row of the 27-scenario matrix (§11) via `stage-d-run-proof.ts`. Promote `QL-*` traceability rows in `SA/remote-operational-agents-traceability.md` **only** for actually executed lanes; leave any unexecuted OS, transport, live provider, or optional Host C gate explicitly `Planned`.
  - RED: Prove negative controls on physical hosts (PG TCP from B refused, Web user denied B's repo root, connector user denied `operational-integrity/`, HTTP-only rejected, synthetic receipt rejected, tampered ignored binary triggers quarantine + preserved pack, forced integrity limit yields `indeterminate` without quarantine).
  - GREEN: Signed redacted qualification record saved with candidate SHA, image/release digests, OS/arch, Node version, package tags/SHAs, and passing proof bundle; re-run `pnpm validate:docs:all` and `pnpm validate:contracts`.
  - REFACTOR: Record any discovered follow-up defects in separate issues/patches rather than silently altering the frozen candidate record.
  - Acceptance criteria: Signed physical proof bundle covering all executed lanes; honest traceability matrix with `validate:docs:all` + `validate:contracts` green.
  - Logging: Redacted end-to-end correlation chain (§14); zero credentials, prompts, source content, or raw paths committed.

*(Commit checkpoint **C7** / **Gate 7**: `T42`–`T45` — Final sign-off approving each `workload × transport × OS` claim independently on exact artifacts.)*

---

## 11. Mandatory 27-Scenario Acceptance & Traceability Matrix

Maps every scenario from the product requirements (1–27) to its owning requirement IDs, implementation task(s), canonical test file, and highest required qualification lane. *(Lanes: `Unit` = `node:test`/vitest unit, `Int` = PG+SQLite+real-supervisor integration, `E2E` = Playwright, `CI-Art` = installed signed release / multi-replica / Docker, `Live` = real ACP adapter + provider, `Phys` = physical 2/3-machine runbook.)*

| # | Mandatory scenario | Req ID(s) | Task(s) | Owning test / artifact | Lanes |
| --- | --- | --- | --- | --- | --- |
| 1 | Repository-free operational execution on remote supervisor | `ROE-01`, `ROE-02`, `ROE-04` | `T13`–`T16`, `T20` | `remote-operational.integration.test.ts` | Int (D/W/H), CI-Art, Phys |
| 2 | Pinned read-only execution with real repository inspection | `ROE-07`, `ROE-08` | `T21`, `T22` | `remote-triager.integration.test.ts` | Int (D/W/H), Live, Phys |
| 3 | Complete remote Triager qualification & subsequent Flow launch | `ROE-07`..`ROE-11` | `T21`–`T26` | `remote-triager.integration.test.ts`, `platform-agents-remote-operational.spec.ts` | Int, E2E, Live, Phys |
| 4 | Clarification and continuation on original remote supervisor | `ROE-09`, `ROE-10`, `EDGE-ROE-07` | `T23`, `T24` | `remote-triager.integration.test.ts`, `live-remote-operational.spec.ts` | Int, E2E, Live, Phys |
| 5 | Independent placement of resulting Flow on another host (Host C) | `ROE-11` | `T25`, `T26`, `T45` | `remote-triager.integration.test.ts`, `stage-d-run-proof.ts` | Int, Phys (opt. C) |
| 6 | Operational worktree execution (private branch, no promotion) | `ROI-12`, `ROE-12` | `T27` | `remote-intake.integration.test.ts`, `operational-integrity.integration.test.ts` | Int (D/W/H), Phys |
| 7 | GitHub Intake through both `gh` CLI and MCP variants | `ROE-12` | `T31` | `remote-intake.integration.test.ts`, `live-remote-operational.spec.ts` | Int, Live (gated), Phys |
| 8 | Remote package, skill, and attachment consumption (incl. >8 MiB) | `ROE-04`, `ROE-09`, `EDGE-ROE-08` | `T16`, `T23`, `T38` | `remote-operational.integration.test.ts`, `operational-profiles.integration.test.ts` | Int (D/W/H), Phys |
| 9 | Platform MCP access with correctly scoped host-stamped credentials | `ROE-04`, `ROC-06` | `T16`, `T29`, `T34` | `remote-operational.integration.test.ts`, `assigned-host-mcp.qualification.test.ts` | Int, CI-Art, Phys |
| 10 | Explicit refusal of unauthorized or incompatible hosts | `EDGE-ROE-01`, `EDGE-ROC-01` | `T13`, `T22`, `T23`, `T32` | `remote-operational.integration.test.ts`, `remote-company.integration.test.ts` | Int, E2E, Phys |
| 11 | Capacity saturation and recovery (Flow/agent race, resume wait) | `ROE-02`, `ROE-10`, `EDGE-ROE-02` | `T14`, `T24` | `remote-operational.integration.test.ts`, `remote-triager.integration.test.ts` | Int, Phys |
| 12 | Source revision changes during qualification & pre-dispatch | `ROE-11`, `EDGE-ROE-06` | `T21`, `T25` | `remote-triager.integration.test.ts` | Int, Phys |
| 13 | Permission/grant revocation before dispatch & during continuation | `EDGE-ROE-01`, `EDGE-ROE-04`, `EDGE-ROE-08`, `EDGE-ROC-06` | `T14`, `T16`, `T24`, `T37` | `remote-operational.integration.test.ts`, `remote-company.integration.test.ts` | Int, Phys |
| 14 | Integrity violation and attributable quarantine | `ROI-05`, `ROE-05` | `T09`, `T18`, `T20` | `operational-integrity.integration.test.ts`, `remote-operational.integration.test.ts` | Int, E2E, Phys |
| 15 | Indeterminate integrity without false quarantine (limit / offline / live) | `ROI-06`, `ROI-08`, `EDGE-ROE-05` | `T09`, `T10`, `T18` | `operational-integrity.integration.test.ts`, `remote-operational.integration.test.ts` | Int, E2E, Phys |
| 16 | Tampered materialization or context repository | `ROI-05`, `EDGE-ROI-08` | `T09`, `T28` | `operational-integrity.integration.test.ts`, `operational-profiles.integration.test.ts` | Int, Phys |
| 17 | Lost acknowledgements and duplicate command replay | `ROI-09`, `ROI-10`, `EDGE-ROI-04` | `T11`, `T12`, `T38` | `operational-profiles.integration.test.ts`, `smoke-stage-d-web-replicas.ts` | Int (D/W/H), CI-Art, Phys |
| 18 | Web and supervisor restart during active execution / slow scan | `ROI-03`, `ROI-09`, `ROI-10` | `T07`, `T11`, `T12`, `T38` | `operational-profiles.integration.test.ts`, `smoke-stage-d-web-replicas.ts` | Int, CI-Art, Phys |
| 19 | Cancellation before preparation (`Pending`) & during ACP execution | `ROE-03`, `EDGE-ROE-03` | `T15`, `T18`, `T38` | `remote-operational.integration.test.ts`, `operational-profiles.integration.test.ts` | Int, Phys |
| 20 | Suspended execution recovery (`NeedsInput` / `NeedsInputIdle`) | `ROE-09`, `ROE-10`, `EDGE-ROE-08` | `T23`, `T24`, `T38` | `remote-triager.integration.test.ts`, `operational-profiles.integration.test.ts` | Int, Phys |
| 21 | Failed evidence preservation and deferred cleanup (+ rearm) | `ROI-11`, `EDGE-ROI-06`, `EDGE-ROE-05` | `T17`, `T18`, `T19` | `remote-operational.integration.test.ts`, `platform-agents-remote-operational.spec.ts` | Int, E2E, Phys |
| 22 | Stale assignment epoch and workspace generation rejection | `ROI-07`, `EDGE-ROI-05` | `T09`, `T10`, `T12` | `operational-integrity.integration.test.ts`, `operational-profiles.integration.test.ts` | Int |
| 23 | Company specialist execution without a project | `ROC-01`..`ROC-06` | `T32`–`T34`, `T37` | `remote-company.integration.test.ts` | Int (D/W/H), Phys |
| 24 | Company coordinator execution, delegation & stand-connector routing | `ROC-07`..`ROC-10` | `T35`–`T37` | `remote-company.integration.test.ts`, `platform-agents-remote-operational.spec.ts` | Int, E2E, Phys |
| 25 | Existing local operational execution regression coverage | `OPA-*`, `OPR-*`, `OPL-*`, `APR-*` | `T05`, `T18`, `T26`, `T37` | Existing `operational-*`, `triager-wire`, `platform-agents-operational.spec.ts` | Int, E2E |
| 26 | Existing remote Flow, `code_delivery`, and Scratch regression coverage | `RPC-*`, `RPS-*`, `RPW-*`, `SID-*` | `T20`, `T38`, `T42` | `test:integration:ab` (3 shards), `scratch-*`, `remote-project-*` | Int, E2E, CI-Art |
| 27 | Mixed-version deployments and populated upgrades | `ROI-04`, `EDGE-ROI-02`, `EDGE-ROI-03`, `EDGE-ROC-01` | `T08`, `T38`, `T39`, `T43` | `remote-operational-upgrade.integration.test.ts`, `operational-integrity-upgrade.integration.test.ts`, `qualify-stage-d.ts` | Int, CI-Art |

---

## 12. Migration, Compatibility & Rollback Strategy

### Mixed-version interoperability matrix

| Web version | Supervisor version | Operational agents (remote) | Flows, `code_delivery`, Scratch | Local operational agents |
| --- | --- | --- | --- | --- |
| **New** | **Old** (pre-`v30`, no `workspace.integrity.v1`) | **Explicitly refused** (`operational_integrity_unsupported` / `workspace_protocol_unsupported`) | Continues working unchanged | Continues working unchanged |
| **New** | **Partial** (`v30`, no `branch.v1` or `company.v1`) | `none` & pinned `repo_read` allowed; `worktree` / company **explicitly refused** | Continues working unchanged | Continues working unchanged |
| **New** | **New** (`v30`/`v31`, all tokens) | All authorized & qualified profiles allowed | Continues working unchanged | Continues working unchanged |
| **Old** | **New** (`v30`/`v31`, all tokens) | Stays refused (`launch.ts` gate); old Web does **not** send opt-in header/tokens → receives strict narrow v1 frames only | Continues working unchanged | Continues working unchanged |

### Upgrade & cutover order
1. Re-verify integration parent ADR (`ADR-246+`), main migration `idx` (`525+`) & `when` (`1797587601583+`), and supervisor SQLite version (`29+`). Never edit shipped migrations or insert into historical `idx` gaps `[64, 69, 74, 75]`.
2. Inventory open `agent_preparation_operations`, unretired `execution_commands`, `NeedsInputIdle` operational runs, and `operational_cleanup` rows in `preserving`/`retry`.
3. Drain incompatible older Web writers/cleaners during cutover; apply PostgreSQL migrations (`0526` → `0527` → `0528`) with forward-only `db:migrate` (`db:check` passes; Brain `0019` unchanged).
4. Roll out new Web replicas/workers (setting `maister.remote_operational_writer = 'v1'`); keep remote operational slices disabled until supervisors are upgraded.
5. Roll out new supervisor/connector binaries (SQLite auto-upgrades `v29 → v30 → v31`, refusing any divergent isolation-pilot tables); refresh host capabilities & run **Check runner**.
6. Enable each independently releasable slice (S1 → S2 → S3 → S4) once its gate passes.

### Rollback strategy (forward-only — never down-migrate live evidence)
1. Stop admitting new remote operational runs (disable slice/profile gates or revoke affected host grants for new work).
2. Keep compatible reconcilers running until active `Pending`/`Running`/`NeedsInputIdle` operational runs and `operational_cleanup` rows drain to `released` or `exhausted` (holding evidence safely).
3. If an older Web replica starts accidentally against `0526+`, PostgreSQL canonical triggers reject writes to V3 baselines and `operational_integrity_observations` because `maister.remote_operational_writer = 'v1'` is absent.
4. For an unrecoverable lost host with `unproven` obligations, use `web/scripts/declare-execution-host-loss.ts` and record an explicit incident — never delete `operational_integrity_observations` or fabricate `removed_at`.
5. No automatic conversion of legacy local V1/V2 baselines, project `repo_path`s, or live ACP sessions into remote ones.

---

## 13. Verified Validation Commands & Hosted CI Matrix

All commands match actual scripts in `package.json`, `web/package.json`, `supervisor/package.json`, `mcp/package.json`, `stand-connector/package.json`, and `.github/workflows/ci.yml` at `13e11e1c7`. **Run commands separately** from the repository root; **none have been executed during planning.** Supported Node engines: `>=24.15.0 <25 || >=26.13.0 <27` (`stand-connector` is **Node 24 only**: `>=24.15.0 <25`). Use `eslint .` directly (note `web/package.json` `lint` runs `eslint --fix`).

### A. Contract & documentation gates (`CONTRACT`)
```sh
pnpm runtime:check
pnpm validate:remote-operational-coverage
pnpm validate:operational-coverage
pnpm validate:agent-activity-coverage
pnpm validate:stage-d-coverage
pnpm validate:cb-coverage
pnpm validate:r3-media-coverage
pnpm validate:scratch-input-delivery-coverage
pnpm validate:rpe-coverage
pnpm validate:adapter-mirrors
pnpm --filter maister-web validate:qualification-schema
pnpm --filter maister-web validate:task-launch-schema
pnpm --filter maister-web validate:ask-human-schema
pnpm --filter maister-web validate:knowledge-tool-schema
pnpm --filter @maister/mcp build
pnpm --filter @maister/mcp verify:stdio-contract
pnpm validate:contracts
pnpm validate:docs:all
pnpm site-docs:validate
pnpm --filter @maister/site-docs links
```

### B. Database & migration gates (`DB`)
```sh
pnpm --filter maister-web db:generate
pnpm --filter maister-web db:canonical-sql
pnpm --filter maister-web db:erd
pnpm --filter maister-web db:canonical-sql --check
pnpm --filter maister-web db:erd --check
pnpm --filter maister-web test:unit lib/db/__tests__/migration-journal-integrity.test.ts
pnpm --filter maister-web test:integration lib/db/__tests__/canonical-sql.integration.test.ts
pnpm --filter maister-web test:integration lib/db/__tests__/stage-c-workspace-ownership.integration.test.ts
pnpm --filter maister-web test:integration lib/db/__tests__/stage-d-host-upgrade.integration.test.ts
pnpm --filter maister-web test:integration lib/db/__tests__/remote-project-execution-upgrade.integration.test.ts
pnpm --filter maister-web test:integration lib/db/__tests__/remote-operational-upgrade.integration.test.ts
```

### C. Focused phase suites (`LOCAL`, `HOST`, `S1`–`S4`)
```sh
# Runtime & Supervisor
pnpm test:runtime
pnpm test:stage-ab-lane
pnpm --filter @maister/supervisor exec vitest run --project integration src/__tests__/operational-integrity.integration.test.ts
pnpm --filter @maister/supervisor exec vitest run --project integration src/__tests__/operational-integrity-upgrade.integration.test.ts
pnpm --filter @maister/supervisor exec vitest run --project integration src/__tests__/workspace-preparation.integration.test.ts
pnpm --filter @maister/supervisor exec vitest run --project integration src/__tests__/wss-workload-control.integration.test.ts
pnpm --filter @maister/supervisor exec vitest run --project integration src/__tests__/https-poll-multi-window.integration.test.ts
pnpm --filter @maister/supervisor exec vitest run --project integration src/__tests__/host-state-stage-d.integration.test.ts
pnpm --filter @maister/supervisor exec vitest run --project integration src/__tests__/command-receipts.integration.test.ts

# Local operational regression controls
pnpm --filter maister-web test:integration lib/agents/__tests__/operational-integrity.integration.test.ts
pnpm --filter maister-web test:integration lib/agents/__tests__/preparation-ownership.integration.test.ts
pnpm --filter maister-web test:integration lib/agents/__tests__/finalization-transaction.integration.test.ts
pnpm --filter maister-web test:integration lib/agents/__tests__/application-quiescence.integration.test.ts
pnpm --filter maister-web test:integration lib/gc/__tests__/operational-disposition.integration.test.ts
pnpm --filter maister-web test:qualification lib/agents/__tests__/workspace-integrity.qualification.test.ts

# Slice S1 (none)
pnpm --filter maister-web test:integration lib/agents/__tests__/remote-operational.integration.test.ts
pnpm --filter maister-web test:integration lib/agents/__tests__/launch-worktree-modes.integration.test.ts
pnpm --filter maister-web test:integration lib/agents/__tests__/prompt-owners.integration.test.ts
pnpm --filter maister-web test:integration lib/execution-host/__tests__/workspace-prepare-recovery.integration.test.ts

# Slice S2 (Triager)
pnpm --filter maister-web test:integration lib/agents/__tests__/remote-triager.integration.test.ts
pnpm --filter maister-web test:integration lib/agents/__tests__/triager-wire.integration.test.ts
pnpm --filter maister-web test:integration lib/agents/__tests__/qualification-launch.integration.test.ts
pnpm --filter maister-web test:integration lib/tasks/__tests__/qualification-publication.integration.test.ts
pnpm --filter maister-web test:integration lib/tasks/__tests__/qualification-admission.integration.test.ts
pnpm --filter maister-web test:integration lib/scheduler/handlers/__tests__/auto-launch-triaged.integration.test.ts

# Slice S3 (Worktrees, contexts, origins, Intake)
pnpm --filter maister-web test:integration lib/agents/__tests__/remote-intake.integration.test.ts
pnpm --filter maister-web test:integration lib/agents/__tests__/triggers.integration.test.ts
pnpm --filter maister-web test:integration lib/agents/__tests__/retry.integration.test.ts
pnpm --filter maister-web test:integration lib/packages/__tests__/operational-core.integration.test.ts

# Slice S4 (Company & stand — stand-connector requires Node 24)
pnpm --filter maister-web test:integration lib/specialist-assignments/__tests__/remote-company.integration.test.ts
pnpm --filter maister-web test:integration lib/agents/__tests__/company-agent-context.integration.test.ts
pnpm --filter maister-web test:integration lib/agents/__tests__/company-flow-context.integration.test.ts
pnpm --filter @maister/stand-connector typecheck
pnpm --filter @maister/stand-connector test:integration

# Cross-profile recovery & Browser E2E
pnpm --filter maister-web test:integration lib/execution-host/__tests__/operational-profiles.integration.test.ts
pnpm --filter maister-web test:unit lib/__tests__/i18n-client-namespaces.test.ts
pnpm --filter maister-web test:e2e --project=authed e2e/platform-agents-remote-operational.spec.ts --workers=1
pnpm --filter maister-web test:e2e --project=authed e2e/platform-agents-operational.spec.ts --workers=1
pnpm --filter maister-web test:e2e --project=authed e2e/platform-agents-launch.spec.ts --workers=1
pnpm --filter maister-web test:e2e --project=authed e2e/specialist-assignments.spec.ts --workers=1
```

### D. Wide, deployed-replica, and live gates (`WIDE`, `DEPLOYED`, `LIVE`)
*(Run production builds, Docker builds, browser E2E, and isolation sequentially or in separate build directories.)*
```sh
pnpm --filter maister-web exec eslint .
pnpm --filter @maister/supervisor exec eslint .
pnpm --filter maister-web typecheck
pnpm --filter @maister/supervisor typecheck
pnpm --filter @maister/mcp typecheck
pnpm --filter maister-web test:unit
pnpm --filter @maister/supervisor test:unit
pnpm --filter @maister/supervisor test:integration
pnpm --filter @maister/mcp test
pnpm --filter maister-web test:integration:ab --shard 1/3
pnpm --filter maister-web test:integration:ab --shard 2/3
pnpm --filter maister-web test:integration:ab --shard 3/3
pnpm --filter @maister/supervisor test:integration:ab
pnpm --filter maister-web test:integration:remainder
pnpm --filter maister-web test:integration:isolation
pnpm test:runtime:compatibility
pnpm --filter maister-web test:e2e:execution-ab
pnpm test:supervisor-onboarding
pnpm test:stage-d-evidence
git --no-pager diff --check

# Deployed image, multi-replica, and production-proxy fixtures
docker build --target production --build-arg MAISTER_BUILD_MAX_WORKERS=1 --build-arg MAISTER_BUILD_PROFILE=cold --build-arg TURBO_TASKS_AVAILABLE_PARALLELISM=2 --tag maister-ab:ci .
MAISTER_TEST_DOCKER_PROBE_TIMEOUT_MS=30000 pnpm --dir web exec tsx --import ./scripts/_register-shim.mjs scripts/smoke-production-split-users.ts maister-ab:ci --addressed-two-host
MAISTER_MCP_QUALIFICATION_IMAGE=maister-ab:ci MAISTER_MCP_QUALIFICATION_PUBLIC_FILTER_IMAGE="" pnpm --filter maister-web test:qualification lib/execution-host/__tests__/assigned-host-mcp.qualification.test.ts
MAISTER_BUILD_PROFILE=cold pnpm --filter maister-web build
MAISTER_TEST_DOCKER_PROBE_TIMEOUT_MS=30000 pnpm --dir web exec tsx --import ./scripts/_register-shim.mjs scripts/smoke-stage-d-web-replicas.ts --multi-window-transfers --remote-operational
MAISTER_STAGE_D_BUILD=1 MAISTER_BUILD_PROFILE=cold pnpm --filter maister-web build
MAISTER_STAGE_D_CURRENT_RELEASE=/opt/maister-supervisor/current MAISTER_TEST_DOCKER_PROBE_TIMEOUT_MS=30000 pnpm --dir web exec tsx --import ./scripts/_register-shim.mjs scripts/qualify-stage-d.ts --fixture production-proxy --evidence-dir stage-d-production-proxy --remote-project-probe --remote-operational

# Live adapter (operator-authorized, real spend/credentials; skip leaves gate open)
E2E_LIVE_SUPERVISOR=1 pnpm --filter maister-web test:e2e:live --project=live-supervisor e2e/live-remote-operational.spec.ts
```

### E. Relevant `.github/workflows/ci.yml` jobs (pinned `pnpm@11.3.0`, Node `24.22.3` / `26.13.1`)
- `lint-typecheck-unit` (Node `24.22.3`): `validate:docs:all`, `validate:contracts`, lint/typecheck/unit, supervisor `test:integration`, mcp, stand-connector.
- `integration` (Node `24.22.3`, **PR-label-gated: `integration`**): `test:integration:remainder` (record as unexecuted if omitted!).
- `execution-data-plane` (Node `24.22.3`, **3 shards** `1/3..3/3`): `test:integration:ab`.
- `execution-runtime-supervisor` (Node `24.22.3` & `26.13.1`): `runtime:check`, `test:runtime`, `test:stage-ab-lane`, supervisor `test:integration:ab`.
- `node26-web-unit` & `node26-compatibility` (Node `26.13.1`).
- `remote-project-browser-acceptance` (`ProjectUI` / `ReviewUI`), `company-brain-specialist-acceptance`, `studio-catalog-acceptance` (Chromium+Firefox), `structured-ask-artifact-acceptance`.
- `execution-isolation` (`macos-15-intel`, **6 parts**) → `execution-isolation-complete`.
- `execution-image`, `execution-stage-d-replicas`, `execution-supervisor-native-install` (6 OS/arch targets), `execution-stage-d-artifacts` (predecessor `463493c303dbd252338c1a7f5f17c514cd3d55ce`, signed releases, OCI, `qualify-stage-d.ts`).

---

## 14. Physical Two-Machine (+ Optional Third-Host) Qualification Runbook

Use approved disposable repositories, credentials, and GitHub issues only. No production mutation, live stand restart, or push of diagnostic refs.

1. **Topology & negative controls:**
   - **Host A** runs Web, PostgreSQL, and the primary supervisor (no checkout of target repo, no project tools, no workload credentials).
   - **Host B** runs the installed signed remote supervisor + connector (`macOS` Apple Silicon with `sandbox-exec` and/or supported `Linux` with `bwrap`).
   - Prove: no shared filesystem/volume between A and B; Web OS user cannot access target repo or B's roots; TCP connection from B to Host A's PostgreSQL port is refused and B holds zero DB credentials; connector OS user cannot read `<stateDirReal>/operational-integrity/` (`0o700`, workload user). Record candidate SHA, image/release digests, OS/arch, Node version, adapter version/model, package pins (`core/v1.6.0`, `stand-operations/v0.1.0`), `hostId`/`storeId`/`bootId`.
2. **Enrollment & 3-transport proof:**
   - Pair Host B over HTTPS (`maister-supervisor start --web https://... --invitation` or browser-auth flow; verify HTTP-only is rejected). Register the disposable project via `POST /api/projects` `mode: "remote"` (checkout-free), install/approve the project grant, run **Check runner**, and confirm `workspace.integrity.v1`, `workspace.retained.diagnostic.v1`, `workspace.prepare.branch.v1`, and `workspace.protected-inputs.v1` in the negotiated profile.
   - Exercise (a) **outbound WSS**, (b) **outbound HTTPS-only** (behind an approved proxy refusing WebSocket `Upgrade`, TLS verified), and (c) **trusted direct** control (`MAISTER_SELECTED_EXECUTION_HOST_KEY`, private `MAISTER_EXECUTION_HOST_STATE_DIR` / `MAISTER_WORKSPACE_ROOTS` / `MAISTER_WORKSPACE_REPOSITORIES`).
3. **Triager 15-step end-to-end on Host B:**
   - Attach `core/v1.6.0` `core:triager` (`intake_mode: clarify`, `auto_enqueue: when_confident` / `always`) + an approved delivery Flow. Create a private branch containing a unique non-secret source fact absent from the task prompt. Pin Host B.
   - Create one underspecified task → confirm `task.created` → single Triager Run on Host B → inspect `capture(0)` `HEAD === pinnedSHA` → `advance(1)` → `pre_create` `verify` → `core:triager` cites the hidden source fact, loads `task-qualification` skill, reads `task_get`/`flow_list`/`runner_list` via scoped MCP (confirm unrelated project access denied), and invokes `ask_human`.
   - Confirm `NeedsInput` → checkpoint → positive PGID/Job retirement → `NeedsInputIdle` → slot freed (run an unrelated queued job on the freed slot).
   - Disconnect Host B (or fill its slot) and answer the clarification in the browser (+ optional Ask v2 attachment). Confirm `202 resume-queued`, zero duplicate Run, zero implicit tool approval.
   - Restore Host B → confirm same Run resumes with higher epoch, same `workspaceHandle`/`generation`, original `acpSessionId`, `pre_resume` `verify` `clean`, and consumed answer.
   - Confirm `triage_set` 202 candidate → terminal `verify` `clean` → atomic `accepted` publication → `auto_enqueue=off` negative check on a second task → positive check launches downstream Flow and executes at least its first real step.
   - Repeat with a moved tip and a task edit during triage (and between enqueue & dispatch) to prove stale invalidation/requalification.
4. **Integrity violations, limits, and disposal:**
   - Tamper with (a) an ignored binary, (b) a tracked file, (c) `inputs/{manifestDigest}/`, (d) Git index/reflog, and (e) a context repository while parked → confirm `changed`, `Failed`, quarantine, `diagnostic_archive` sealed via `sealWorkspaceOutput` + projected via 5th `runtime-object-projector` branch locally on Host B (no remote push), and authorized byte readback after `stageCRelease`.
   - Force a low integrity limit (e.g., `maxEntries = 1` in admin settings) → confirm `indeterminate` (with exact `stage`/`resource`/`limitAxis`/`observed`/`maximum`/`unit`), **no** quarantine, result acceptance blocked, resources retained.
   - Force preservation failure → confirm committed terminal status unchanged, cleanup enters `retry`/`exhausted`, and expected-revision rearm succeeds once condition clears.
   - Drop ACK right after `stageCRelease` removes files → reconnect, reconcile via `GET /v1/commands/:id`, confirm `removed_at` set, workspace + owned branch + `{runDir}/{inputs,context,adapter-homes,workload-results}` gone on Host B, zero surviving processes, and preserved `diagnostic_archive` objects still readable.
5. **Intake (`gh` & `mcp`), optional Host C, and company slice:**
   - Run `core:github-intake-gh` and `core:github-intake-mcp` separately against disposable issues; interrupt connectivity between pending comment, `task_create`, and completion comment; confirm zero duplicates and orphan-marker hold.
   - If **Host C** is available: show incompatible host excluded automatically, full Host B → Host C selected for a **new** Run, Triager pinned/resumed on B while resulting downstream Flow runs independently on C.
   - Independently authorize Host B for a company (zero bound projects required), run `stand-operations:diagnostic` / `inspector` / `stand-maintenance` coordinator Flow with an approved disposable stand target on its direct connector owner, and verify blocked connector leaves stand unchanged.

---

## 15. Risks, Open Decisions & Complexity Summary

| Risk / open item | Severity | Mitigation |
| --- | :-: | --- |
| **RPE 10 `Planned` rows & Scratch pending re-review** (`ADR-245`, `ADR-246`) | Medium | PR #77 is merged at `13e11e1c7`, but installed/physical RPE Gate 8 is still open. Do not assume fixture-passed RPE rows establish physical multi-machine readiness; verify them alongside `T43`/`T45`. |
| **Windows & non-`bwrap` Linux cannot run `readOnlyCheckout`** (`S/workspace-read-only-process.ts`) | Medium | Fail closed with `read_only_process_unavailable` during placement/dispatch; document OS matrix clearly in EN/RU docs (`workspace: none` and `worktree` still work without `bwrap`). |
| **`agy` missing from `S/package-skill-home.ts` & 4 adapters `*_pending_smoke` for resume** | Medium | Gate interactive/HITL operational runs on `resumeStrategy === "session_resume"` (`claude`, `codex`) and refuse `agy` when skill home is required until R4 qualifies those adapters. |
| **`setsid()` / `setpgid()` escaping PGID tracking** | High (security) | Document explicitly as a non-isolation boundary; never claim sandbox confinement from integrity checks alone; keep integration seams clean for future R2 / `feature/isolated-execution-host` cgroupv2/coalition work. |
| **`S/connector/enrollment.ts:30` `replyLimit = 4096`** | Medium | Raise to `16384` in `T08` with automated byte-size assertion covering `/_workload/profile/v1`. |
| **Slow remote integrity scans (up to 240s) vs `continuation-worker.ts:168` 5s loop** | High | Dispatch integrity commands asynchronously via `202` + outbox wake in `T11`/`T38`; never block the 5s worker iteration or hold SQL locks across scans. |
| **Nullable `workspaces.project_id` blast radius across 19 TS consumers (`OC`)** | Medium | Explicit inventory + narrowing in `T33` gated by full `typecheck`, `canonical-sql`, and populated `0527→0528` upgrade tests (`legacy_path` stays strictly `project_id IS NOT NULL`). |
| **No-ref `repo_read` product decision (D1)** | Low | Default-refuse on remote hosts until explicitly ratified in `T01` (`ADR-247`); does not block Slices S1 or S2 (Triager uses explicit `workspace_ref: task_target`). |
| **Unregistered `runtime_objects` expiry GC** (`S/runtime-objects.ts`) | Low | Supervisor relies on explicit `DELETE /runtime-objects/:id` driven by Web `E/runtime-object-retention.ts`; verify `operational-disposition` diagnostic objects are deleted on schedule after `endedAt + gcAgeDays` once holds clear. |
| **Migration / ADR collisions with parallel branches** | Low | Re-verify latest ADR (`246+`), main `idx` (`525+`) & `when`, and SQLite version (`29+`) at each integration checkpoint (`T10`, `T17`, `T32`, `T39`). |
| **Large file bloat (`launch.ts` 7.9k lines, `runner-graph.ts` 7k+ lines, `finalization.ts` 1.9k lines)** | Medium | Enforce SRP extractions listed in §9C (`operational-remote-launch.ts`, `operational-remote-disposition.ts`, `operational-baseline.ts`, `operational-integrity.ts`, `operational-evidence-pack.ts`) and split `T34`/`T35` (zero `XL` tasks). |

### Effort & task breakdown
- **Total tasks:** **45** (`T01`–`T45`), zero `XL` tasks (down from 60 in the pre-RPE historical plan).
- **By phase:** P0: 4 | P1: 8 | P2: 8 | P3: 6 | P4: 5 | P5: 6 | P6: 4 | P7: 4.
- **By complexity:** **2 `S`** (`T03`, `T42`), **24 `M`** (`T01`, `T02`, `T04`, `T05`, `T06`, `T07`, `T12`, `T14`, `T16`, `T19`, `T20`, `T21`, `T22`, `T23`, `T26`, `T30`, `T31`, `T36`, `T37`, `T39`, `T41`, `T43`, `T44`, `T45`), **19 `L`** (`T08`, `T09`, `T10`, `T11`, `T13`, `T15`, `T17`, `T18`, `T24`, `T25`, `T27`, `T28`, `T29`, `T32`, `T33`, `T34`, `T35`, `T38`, `T40`), **0 `XL`** — **45 tasks total**.
- **Commit checkpoints & Phase Review Gates:** **14** (`C0`/`Gate 0`, `C1a`/`Gate 1a`, `C1b`/`Gate 1b`, `C2a`/`Gate 2a`, `C2b`/`Gate 2b`, `C3a`/`Gate 3a`, `C3b`/`Gate 3b`, `C4a`/`Gate 4a`, `C4b`/`Gate 4b`, `C5a`/`Gate 5a`, `C5b`/`Gate 5b`, `C6a`/`Gate 6a`, `C6b`/`Gate 6b`, `C7`/`Gate 7`).
