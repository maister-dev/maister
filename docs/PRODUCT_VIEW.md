# Product View

MAIster is a self-hosted AI-native Internal Developer & Delivery Platform
(IDP): one shared execution, evidence, and coordination workspace for the
entire delivery team and AI agents on the team's own infrastructure. See the
[product vision](VISION.md).

## Target User & Role Scope

Every role in the delivery loop works over the same native domain graph
(Spaces, initiatives, projects, tasks, Runs, artifacts, releases) through
surfaces and multimodal evidence shaped for their job, while **access
control** (RBAC, hosts, runners, budgets) stays orthogonal to **workflow
routing roles** (who owns a gate or answers a question):

- **Product Owner / PM** — initiatives, acceptance criteria, outcome review,
  and commenting on AI-stage deliverables with rework return.
- **System / Business Analyst** — specs, incoming qualification, repository-
  grounded requirement checks, and answering mid-pipeline clarifications.
- **Architect** — multi-repository system landscape, ADRs, architectural
  gates/judges, company/project conventions, and release compatibility.
- **Designer (Product / UI-UX)** — design rules and visual acceptance over
  screenshots (states, breakpoints, themes), video screencasts, and live
  previews with element-level rework comments.
- **Software Engineer / Tech Lead** — Flow/Scratch execution, diffs, manual
  takeover, cross-runner handoff, custom Flow authoring, and benchmarking.
- **QA / SDET** — deployed branch/preview environments, E2E reports, failure
  traces/recordings, QA gates, and rework feedback.
- **DevOps / SRE / Platform Engineer** — IaC/GitOps, multi-provider Git & CI
  signals, execution-host fleets, workload isolation, zero-secret credential
  brokering, and governed stand operations.
- **Platform Admin / Engineering Manager / Security** — enterprise identity
  (OIDC/OAuth/SSO/MFA), project/host/runner/subscription/budget quotas, trust
  policies, platform audit, and delivery economics.

Three AI actor classes operate in the same space: (1) each user's **personal
AI assistant** (built-in Librarian plus API-first access for external personal
agents), (2) **project/pipeline agents** executing Flow nodes and Scratch
sessions, and (3) **platform/company specialists** working across projects or
without a repository.

**Explicit IDP boundary:** Gantt charts, heavy portfolio project management,
and KPI/OKR tracking belong in dedicated external tools; MAIster connects to
them via API, MCP, or sync agents rather than duplicating them.

The current shipped target includes credentials auth and [OIDC/OAuth
federation](system-analytics/oidc-federation.md), admin-approved account activation, global roles,
project and Space memberships, action-level authorization, basic quotas,
assignments, comments, subscriptions, and a shared decision inbox. Strong
workload isolation with zero-secret credential brokering, organization
administration, and large-organization rollout stay in the planned roadmap.

## Autonomy Spectrum & Platform-as-Enabler

MAIster is an **enabler, not a hard-coded workflow**. Capabilities such as
plan-before-code review, design sign-off, or QA staging checks are declared by
each custom Flow package; the platform supplies the typed artifacts, gates,
runtime environments, and rework mechanics. Processes authored on the platform
remain **portable** across installations and developer machines as versioned
packages.

Teams choose where each project or task sits on a four-stage autonomy
spectrum:

1. **Cowork** — interactive assistant and vibe-coding inside auditable Scratch
   workspaces.
2. **HITL (Human-in-the-Loop)** — humans steer plans, permissions, questions,
   and stage reviews at explicit Flow gates.
3. **HOTL / Adversarial (Human-on-the-Loop)** — agents execute end-to-end
   behind automated gates, AI judges, consensus, and verification; humans step
   in on anomalies or acceptance.
4. **Autonomous dev** — full policy-bounded autonomy up to lane-bounded
   auto-promotion when every required gate and evidence check is green.

## Workspace Architecture (Nine Pillars)

Detailed 30-area capability breakdown:
[`pv/unified-workspace-gap-analysis.md`](pv/unified-workspace-gap-analysis.md).

| Pillar | Status | What it covers |
| --- | --- | --- |
| 1. Role-shaped surfaces, personal assistant & API-first | `(Implemented)` · Human tasks via API `(Phase 2)` | [Product Workspace](system-analytics/product-workspace.md), [Multi-project Spaces](system-analytics/multi-project-spaces.md), Desk, `/work`, `/activity`, `/inbox`, Engineering Boards, Workbench, [Personal librarian](pv/personal-librarian.md) for **all roles**, and REST/MCP APIs usable by external personal agents (remaining gap: Human-task completion over API, `R1`). |
| 2. Structured intake & qualification | `(Implemented)` · external intake sync `(Phase 2)` | [Space discussions](system-analytics/space-discussions.md) and [Incoming request qualification](system-analytics/task-qualification.md); starter packages exist (expanding the package library is currently parked). |
| 3. Portable custom Flows & agent bundles | `(Implemented)` · Agent Bundles UX `(Phase 2)` | Graph-only Flow engine, versioned portable Flow packages, Flow Studio, [Scratch runs](system-analytics/scratch-runs.md), and planned lightweight skill+MCP+runner Agent Bundles comparable in the Evaluation Lab (`R7`). |
| 4. Multimodal evidence & visual validation ("Eyes") | `(Partially implemented)` | Typed artifacts, Evidence Graph, typed plan/artifact review, sealed HTML previews, and default `docker-compose` app execution for agents are `(Implemented)`. Managed preview URLs/QA stands, browser-backed Flow gates, automated screenshots/video screencasts, and media viewers remain `(Phase 2)` (`R3`). |
| 5. Attention focus & mid-pipeline collaboration | `(Implemented)` · mobile/escalation `(Phase 2)` | Canonical `decisions`/`updates` counters, unified Inbox, mid-pipeline questions from any node, artifact commenting with rework, checkpoint/resume, manual takeover, operator node interrupt, and Web Push (`R8`). |
| 6. Vendor-neutral runners, handoff & zero-secret "Hands" | `(Partially implemented)` | ACP multi-runner (`claude`, `codex`, gated `gemini`/`opencode`/`mimo`/`agy`), platform agents, [specialist assignments](system-analytics/specialist-assignments.md), and [stand operations](system-analytics/stand-maintenance.md) are `(Implemented)`. Strong container/VM sandboxing, egress control, a **zero-secret credential vault/broker** (SSH/API sessions without secrets even via `env`, `R2`), cross-runner/model Run handoff (`R4`), and continuous daemons (`R7`) remain `(Phase 2)`. |
| 7. Portable, runner-agnostic knowledge & memory | `(Implemented)` · external memory store `(Phase 2)` | [Project Brain](system-analytics/project-brain.md), [Company Brain](system-analytics/company-brain.md), and personal/backlog/procedure memory with evidence and separate confirmation; pluggable external memory backend reusable across runners and contexts stays `(Phase 2)` (`R4`). |
| 8. Multi-provider Git, CI/prod signals, delivery & closed learning loop | `(Partially implemented)` | [Observatory](system-analytics/observatory.md), [Evaluation Lab](system-analytics/evaluations.md), token/time quotas, and 2-repo [Coordinated release](system-analytics/coordinated-release.md) are `(Implemented)`. Multi-provider Git (Bitbucket/Gitea), bidirectional CI signals, generic delivery observation, **closed operations feedback loop** (prod signals → diagnosis → Incoming tasks), External Effects Ledger (`R5`), and **learning/evolving Flows from rejected requests** (`R6`) remain `(Phase 2)`. |
| 9. Multi-host, granular quotas, audit & identity | `(Partially implemented)` | Execution-host contract, path-free event/object plane, base quotas, and [OIDC/OAuth federation](system-analytics/oidc-federation.md) are `(Implemented)`. **Stage C/D** multi-host is in progress. Per-host/runner/subscription quotas, platform audit UI, Preflight/Run Doctor (`R6`), and org administration (`R8`) remain in [`.ai-factory/ROADMAP.md`](../.ai-factory/ROADMAP.md) (USD limits are parked). |

## Product Model

This expands the canonical [product spine](VISION.md#core-product-spine) with
the runtime objects a single delivery passes through.

```text
Space -> Discussion / Initiative -> Project -> Flow package -> Incoming / Task / Evaluation Study / Scratch run -> External operation -> Run -> Branch target -> Workspace -> Flow node / Dialog turn -> Capability profile -> Artifact graph -> Gate readiness -> Assignment -> HITL / Manual takeover -> Review -> Compare -> Promote / Coordinated release
```

- **Space** — a multi-project product context grouping zero or more
  one-repository projects, shared and unbound Product discussions, guarded
  references, and cross-project initiatives (`Implemented`, see
  [Multi-project Spaces](system-analytics/multi-project-spaces.md)).
- **Initiative** — a confirmed cross-project agreement with immutable scope
  revisions (`deliverable_only` or `release_coupled`), mapped native project
  tasks, cross-project gating edges, and evidence-backed outcome review.
- **Project** — a registered repo with `maister.yaml` v2.
- **Flow package** — a managed plugin bundle with source, version label,
  resolved immutable revision, manifest digest, compatibility, trust, setup,
  enablement, upgrade, rollback, and deprecation state.
- **Flow** — the enabled package revision a project uses for a task. Engine
  `3.3.0` executes only graph manifests with typed `nodes[]`, lifecycle
  sections, named transitions, gates, bounded rework, and typed settings;
  legacy top-level `steps[]` manifests are refused.
- **Flow node** — one executable unit such as AI coding, CLI, check, judge,
  human review, human edit, or merge.
- **Node settings** — typed per-node capability and policy controls: allowed
  executors, MCP servers, tools, skills, restrictions, roles, decisions, and
  rework routes.
- **Capability profile** — resolved set of MCP servers, skills, tools, agent
  settings, environment profiles, and restrictions that the runner materializes
  for one AI session scope. A one-node session can have a one-node profile; a
  long-living session uses one profile for every AI node inside it.
- **Executor** — configured ACP runner profile `{agent, model, env?, router?}`;
  claude and codex are ready defaults; gemini, opencode, mimo, and agy are
  code-owned adapter families whose launch readiness is diagnostics- and
  smoke-gated. Multiple profiles may share an adapter with different
  model/router/env settings.
- **Task** — backlog intent. One task may spawn many Flow runs.
- **Evaluation Study** — comparison container of the Evaluation Lab
  (ADR-142..147/150, which retired the earlier "Experiment" model): observed
  or launched participant runs over immutable evidence snapshots, judged by
  package-sourced methods (incl. pairwise tournaments) with objective checks
  and an append-only human verdict.
- **Scratch run** — manual coding-agent workspace started from a project,
  base branch, optional scratch branch/name, executor profile, work mode,
  reasoning effort, prompt, optional issue/files, and capability profile. It is
  an active workspace outside the task board unless explicitly linked to a task.
- **Personal librarian** — an owner-only conversation that can read visible
  work, prepare tasks and statements, request clarification, and report later
  domain-event updates. Each turn runs on a project-less librarian run with
  MCP-only tools and a short-lived, owner-bound token. Human-only actions
  require a confirmation card that the owner accepts in the web UI.
- **External operation** — audited project-scoped API or MCP action, such as
  creating a task, launching a run, attaching artifact metadata, reporting an
  external gate, or reading readiness.
- **API token** — project-scoped service credential managed in the UI. Tokens
  are stored hashed, shown once, scoped by permissions, and attributed in audit.
- **MCP facade** — thin agent-facing tools over the same operations API. MCP
  improves agent ergonomics but does not bypass token scopes, audit, readiness,
  or run ledger rules.
- **Run** — one execution attempt or manual scratch session with status,
  workspace, step/dialog records, and HITL rows.
- **Branch target** — selected base branch, MAIster run branch, and target
  branch for PR/local merge promotion. Target defaults to base.
- **Node attempt** — immutable record of one node execution, its inputs,
  outputs, checkpoints, gate results, and rerun/staleness status.
- **Artifact** — typed Flow input/output evidence such as a diff, log, test
  report, AI judgment, human note, commit set, checkpoint, or preview.
- **Artifact graph** — run-detail explorer that connects task inputs, node
  attempts, artifacts, gates, human decisions, returned commits, and
  current/stale readiness state.
- **Gate** — Flow-declared decision over evidence, such as command check,
  internal skill/command check, AI judgment, external CI/system check, required
  artifact, or human review.
- **Readiness** — summarized gate state: ready, blocked, stale, failed,
  waiting, or overridden.
- **Role** — global/project authorization and Flow ownership label such as
  owner, reviewer, maintainer, qa, or release-owner. Project actions are
  permission-gated; Flow roles and assignments additionally explain who owns
  the next human action.
- **Assignment** — claimable human work item for a permission, form, review,
  manual takeover, conflict resolution, or later external wait.
- **Workspace** — one git worktree per run.
- **HITL request** — permission, structured form, or human-review input.
- **Manual takeover** — human claim of an in-flight task, checkout of an
  editable branch, local rework, commit/push, and return to Flow execution.
- **Promotion** — applying a ready run branch to a target branch through local
  merge or pull request. Manual by default; lane-bounded diff classes
  (docs/tests/deps/config) may auto-promote through the same choke point when
  readiness is green ([ADR-126](decisions.md#adr-126-auto-promotion-lanes),
  Implemented). Deploy/release management is out of scope.

## Jobs To Be Done

| JTBD | User outcome |
| ---- | ------------ |
| See portfolio state | Know which projects have running, blocked, crashed, and review-ready work. |
| Manage delivery packages | Install, trust, enable, upgrade, rollback, disable, and inspect Flow packages without guessing which version a run used. |
| Launch a controlled run | Turn a backlog task into an isolated worktree and Flow execution. |
| Compare implementation variants | Run the same task several ways from one pinned base commit, inspect evidence side by side, and record a human rubric verdict without losing ordinary run history. |
| Start a scratch workspace | Open a conversation-like coding-agent session for exploratory work without creating a task board card. |
| Coordinate work across projects | Ask the personal librarian to find, prepare, launch, and follow up on visible work, with explicit confirmation for human-only actions. |
| Pick the right branch | Choose the base branch and target branch so work can happen on `main`, `develop`, release branches, or any engineer-selected branch. |
| Constrain node capabilities | See and edit what each AI or human node is allowed to use: agents, MCP servers, tools, roles, restrictions, and rework paths. |
| Reach agreement on risky plans | Run several read-only draft agents through an engine-owned consensus node, see why they agree or disagree, and resolve unresolved disagreements through HITL. |
| Trust what an AI session can touch | Know which skills, MCPs, tools, settings, env profiles, and restrictions were materialized, enforced, instructed, refused, and cleaned up for a node or long-living session. |
| Inspect readiness evidence | See which artifacts prove the run is ready, which are stale, and which node or human decision produced them. |
| Understand why work is blocked | See which Flow-distributed gate failed, went stale, is waiting, or was overridden before review/promotion. |
| Let CI and agents update MAIster safely | Create tasks, launch runs, report gate results, attach artifacts, and read readiness through scoped API tokens or the thin MCP facade. |
| See who owns the next action | Know which role or person owns a waiting task, how long it has waited, and what action will unblock it. |
| Answer only needed questions | See all pending HITL requests in the UI and respond through the web tier. |
| Steer rework without losing control | Reject through a Flow-declared decision, add instructions, choose keep/rewind/fresh workspace policy, and force stale gates to rerun. |
| Take over work locally | Claim a task, checkout its branch, edit/test/commit on the developer machine, return it through MAIster, and continue with full audit. |
| Review the result | Inspect logs, artifacts, diff, and status before promotion. |
| Ship low-risk changes hands-free | Let readiness-green, lane-bounded diffs (docs/tests/deps/config) promote automatically through the same choke point, and hold or opt any run out. |
| Retry without recreating work | Send a failed or abandoned task back to Backlog and launch attempt N+1. |

## Current Scope

- Multi-project registry using `maister.yaml` v2.
- Project-scoped executors and Flow plugin installs.
- Flow package lifecycle is implemented: package revisions are visible,
  immutable, trust-reviewed, engine-compatible, enabled per project, safely
  upgradeable/rollbackable, and preserved for in-flight runs. Current
  validation qualifies the processes shipped by core packages across
  internal/private projects.
- Portfolio home and left rail with project-grouped active workspaces, HITL
  count, status labels, launched-by display, and a per-project scratch `+`.
- Per-project board with `Backlog | In Flight`.
- Task creation with Flow and optional executor override.
- `POST /api/runs` launch path with scheduler, worktree creation, and
  background Flow runner.
- Scratch run intake is a compact manual workspace surface outside the task
  board: a prompt-first command box for project, base branch, optional scratch
  branch/name, and launch, with executor profile, work mode, reasoning effort,
  optional issue/files, and run-scoped platform/project/Flow-package
  MCP/skill/rule/agent-pack profile tucked into expandable controls; show it in
  project-grouped active workspace lists and open it as a coding-agent dialog.
- The personal librarian has a right-side panel, a durable owner conversation,
  a separate turn pool, delegated per-turn authority with live project RBAC,
  task and statement operations, addressed clarification, follow-up updates,
  memory controls, and reset and clear-history barriers.
- ACP supervisor process with code-owned Claude, Codex, Gemini CLI, OpenCode,
  MiMo, and Antigravity (`agy`) adapter families; Gemini/OpenCode/MiMo/Antigravity
  stay gated by diagnostics and smoke-proven readiness before production launch.
- Durable run SSE from manager-owned canonical Postgres events, ingested from
  the execution host's private replayable outbox.
- HITL response route with row-level claim, atomic artifacts, permission
  delivery, and runner-owned resume.
- The graph-only engine implements node lifecycle, typed settings,
  review-driven rework, manual takeover, the append-only run ledger,
  stale-gate reruns, orchestrator delegation, and the first-class M41 consensus
  node for unanimous read-only plan verification.
- Typed Flow artifacts and an evidence graph are required for review:
  repository payloads remain in worktree/git, execution-runtime payloads stay
  host-owned behind opaque object IDs, and MAIster stores queryable metadata,
  validity, checksums, retention, and dependency edges.
- Role-owned assignments show role, assignee/unclaimed state, elapsed time,
  action kind, branch/ref, and stale-evidence summary. Global/project RBAC
  blocks unauthorized actions; assignment roles additionally explain ownership
  and audit.
- Scoped capability materialization is required for AI-node safety: node/session
  settings reference named MCPs, tools, agent settings, env profiles,
  and restrictions; the runner materializes only those capabilities for the
  one-node session or long-living session, snapshots what was
  enforced/instructed/unsupported/refused, then removes or restores them after
  the scope ends.
- Flow-distributed gates are required for readiness: checks, internal
  skill/command gates, AI judgments, external checks, artifact requirements,
  and human reviews produce typed gate results over artifacts. Review/promotion
  refuse when required blocking gates are missing, failed, stale, skipped, or
  still running.
- External operations are required for CI and agent interoperability:
  project-scoped API tokens let scripts and CI create tasks, launch runs, read
  readiness, attach artifact metadata, and report Flow-declared
  `external_check` gates. A thin MCP facade exposes the same operations to
  running agents without becoming a separate orchestration path.
- Branch-targeted promotion is required: runs start from a selected base branch,
  work on a MAIster run branch, and promote to a selected target branch by PR or
  local merge after readiness passes. Deploy/release management stays manual and
  outside MAIster.
- The Evaluation Lab (ADR-142..147, ADR-150 — Implemented; supersedes the
  ADR-124 Experiment Comparison Studio) carries Phase 1 benchmarking: Studies
  over observed or launched participant runs, immutable evidence snapshots,
  package-sourced judge methods with objective checks and pairwise
  tournaments, controlled-launch recipes with preflight, and append-only
  human verdicts. It adds no auto-approval or auto-promotion.
- Multi-repo enablement (M49, ADR-155/156/157 — Implemented): cross-project
  task relations under one platform-wide gating lock, opt-in cross-project
  agent facade reach on the read/comment/relate allow-list, and read-only
  sibling-repo context mounts on `ai_coding`/`judge`/`orchestrator` nodes.
  `project = repo` stays; relations may cross projects, the automation they
  drive may not.
- Company Brain and governed specialist assignments (ADR-202..205 —
  Implemented): company- and project-owned knowledge records with evidence,
  proposal review and separate confirmation under explicit grants; durable
  assignments to company specialists and coordinator Flows; and the
  stand-maintenance pilot with an approved restart and independent health
  verification. Company work needs no repository.
- Task source identity, incoming qualification, and delivery completion
  (ADR-196..198, ADR-200, ADR-206..209 — Implemented): incoming requests stay
  partitioned from accepted backlog until verified by seven-check
  qualification or explicitly admitted by an editor; a provider-neutral
  external source binding deduplicates imported tasks; a task completes after
  its Run's pull request is confirmed merged; Runs report duration and
  execution time separately; and the active rail lists only Runs that need
  attention.
- Team visibility and attention routing (ADR-169..174 — Implemented): Desk
  home, cross-project `/work` table with derived work stages, `/activity` feed
  with per-user read cursors, canonical `decisions` and `updates` counters,
  and per-user Web Push / webhook notification subscriptions.
- Product Workspace, Multi-project Spaces, and Coordinated Release
  (ADR-226..230 — Implemented): role-shaped Product and Engineering views over
  the same native projects and Runs; sealed HTML artifact previews with
  element-targeted feedback and authenticated sharing; Multi-project Spaces
  grouping projects, shared/unbound discussions with a scoped Space Librarian,
  atomic cross-project initiative confirmation, deliverable review, and
  two-repository coordinated release with 2×2 compatibility qualification and
  exclusive installation claims.

## Phase 2

> **Sequencing:** [`.ai-factory/ROADMAP.md`](../.ai-factory/ROADMAP.md) owns the
> current milestone order and tracks the planned roadmap slices (`Stage C/D`,
> `R1`–`R8`) that close the gaps below.
> [`pv/improvement-roadmap.md`](pv/improvement-roadmap.md) is retained as the
> historical backlog/wave rationale from before dogfood.

Phase 2 matures the operating harness after the current package/graph/gate
foundation. It lets Product Owners, engineering teams, and AI agents run
concurrent work without babysitting terminals, leaking secrets, drowning in
logs, or paying for tool noise.

The knowledge, automation, observability, quotas, experiments, consensus,
guardrail, Product Workspace, Spaces, Librarian, and default `docker-compose`
agent runtime foundations now exist, along with OIDC/OAuth federation.
Multi-host (`Stage C/D`) is in progress. The open productization gaps tracked in
[`.ai-factory/ROADMAP.md`](../.ai-factory/ROADMAP.md) are: Human-task
completion via API/personal agents (`R1`), strong container/VM isolation and a
zero-secret credential vault/broker (`R2`), managed preview environments and
multimodal visual evidence/screencasts (`R3`), cross-runner/model Run handoff
and pluggable external memory (`R4`), multi-provider Git, bidirectional CI
signals, delivery observation, closed operations feedback loop, and External
Effects Ledger (`R5`), granular host/runner/subscription quotas, audit UI,
learning Flows from rejections, and Preflight/Run Doctor (`R6`), lightweight
Agent Bundles, judge calibration, and continuous agents (`R7`), and decision
ergonomics, external channels/PM bridges, and org administration (`R8`).
Expanding the starter Flow package library and USD cost limits are explicitly
parked for now.

1. **Visual validation layer**
   - Workspace preview URLs and port mapping.
   - Browser-backed checks as Flow nodes or gates.
   - Screenshots, DOM snapshots, console/network traces, and user-flow traces
     attached to the artifact graph.
   - Clear boundary: agents can detect broken states; humans still judge taste,
     product fit, and acceptance.

2. **Curated project knowledge**
   - Build on Project Brain managed sources, owned lessons, proposals, and
     recall for dependency APIs, architecture decisions, project conventions,
     and Flow docs.
   - Proposed lesson -> accepted rule workflow with a source trace
     *(Implemented — `brain_proposals` with actor/resolution fields,
     ADR-128)*.
   - Rule freshness and cleanup *(Implemented — decay TTL + recurrence
     promotion)* so project memory does not become stale noise.

3. **Narrow tools and permissioned hands**
   - Build on scoped capability materialization, execution budgets, MCP trust,
     and ACP-seam guardrails.
   - Preference for small task-shaped MCP servers, scripts, checks, and skills
     over broad bundles.
   - Add strong sandbox/isolation and egress/secret profiles for tools that
     touch files, terminals, network, secrets, browsers, or external systems.

4. **Automation as product surface**
   - Build on implemented hooks, skills, packages, platform agents, schedules,
     domain events, and webhook routines visible in the control plane.
   - Standard automation for formatting, linting, review checks, status pings,
     dependency watches, and rule freshness checks.
   - Lightweight specialist checks for search, routine QA, architecture review,
     and docs review without polluting the main run context.

5. **Observability and attention routing**
   - Turn existing Observatory/run evidence into one summary that answers: what
     changed, what passed, what failed, what is stale, and what needs a human.
     *(Implemented — ADR-169 the two canonical counters, ADR-172 the Desk's Now
     tiles and deterministic digest sentence. Four of the five questions:
     promoted, crashed, new events, and what needs a human. "What is stale"
     stays with the graph engine's staleness plane and is deliberately not in
     the digest.)*
   - Recovery events, checkpoint/resume history, gate rerun history, and
     package/capability profile changes visible in the run ledger.
   - Web UI notifications first; Telegram or other channels later.
     *(Implemented — ADR-171 the user-scoped attention SSE stream for the live
     tab, ADR-173 per-user subscriptions and web push for off-tab delivery over
     the widened ADR-077 engine. Telegram stays a Phase 2 candidate on that same
     primitive.)*
   - Project/team inbox expansion after assignment semantics are proven.

6. **Cost and resource economics**
   - Build on token/cost rollups and execution budgets by run, node, runner,
     gate, and tool surface.
   - Noisy-command compaction for tests, git output, linters, builds, and logs.
   - Cache-resume cost tracking for checkpointed sessions.
   - Browser/process memory visibility for parallel runs on small hosts.
   - Budget thresholds *(Implemented — ADR-101 warn → escalate → terminate
     ladder with `BUDGET_EXCEEDED` and the `budget_breach` HITL; USD pricing
     stays deferred)*.

7. **Flow and intake expansion**
   - More Flow templates: bugfix, feature, review, requirements clarification,
     system analysis, incident/log analysis, docs update, dependency update,
     and release-note preparation.
   - Flow designer UI *(Implemented — Flow Studio visual editor, M27/M35/M39;
     see `system-analytics/flow-studio.md`)* on top of the graph/runtime
     foundation, without turning MAIster into a generic workflow builder.
   - Reviewed package skill and MCP imports from approved public sources,
     per-session delivery for Flow and project agents, and human questions in
     the project Inbox or private librarian conversation *(Implemented —
     ADR-220/221/222/223)*.
   - Writable competing-code consensus drafts only after the implemented
     read-only M41 consensus proves demand in qualified core processes.
   - Deeper Gemini/OpenCode/MiMo/Antigravity (`agy`) ACP proof for permissions,
     MCP, model switching, and resume semantics beyond the first adapter-family support.
   - CI/log intake and external board sync only after draft/publish, dedup,
     severity, cooldown, and human-feedback controls exist. (The background
     project-agent substrate itself shipped — M34: catalog, five triggers,
     read-only enforcement, quarantine, triage — without those controls;
     they remain the bar for agent OUTPUT surfaces and board sync.)

Phase 2 succeeds when a real project can run several concurrent agent tasks
with visual checks, curated references, narrow tools, useful summaries,
visible resource cost, and at least one accepted project lesson, while the user
spends attention on decisions rather than terminal babysitting.

## Deferred For Now

- Content-addressed artifact blob store.
- Artifact marketplace or reusable artifact catalog.
- Benchmark dataset management.
- Rich preview hosting or sandboxing.
- Cross-run artifact reuse.
- Full payload-schema validation for every artifact kind.
- Native MFA, escalation calendars, external board sync,
  notification channels (the outbound-webhook substrate ADR-077 is built;
  deferred is only the notifier consumers), and organization/team
  administration.
- Public marketplace, remote reputation/rating, automated malicious-code
  scanning, signed packages, automatic update rollout, package dependency
  solving, container sandboxing, organization-wide capability policies, and
  cross-project capability promotion workflows.
- Complex gate policy language, org-wide gate templates, deploy-environment
  gates, flaky-test intelligence, judge calibration lab, provider-specific CI
  apps, and CI ingestion beyond the generic external gate report contract.
- OAuth apps, user impersonation, provider-specific GitHub/GitLab/Jenkins apps,
  external board sync, and public-internet webhook hardening beyond the
  implemented generic token/HMAC outbound-webhook contract.
- Deploy management, release trains, rollback automation, semantic version
  inference, approval chains, and production environment control.

## Success Criteria

The current target succeeds when representative processes from core packages
complete repeated runs on several internal/private projects with pinned
package/engine/runner provenance and expected artifacts/gates. Before launch,
preflight must identify missing runner credentials, package incompatibility,
MCP/env requirements, repository/worktree problems, and unavailable commands
with an actionable remediation. Every run must classify platform, package,
environment, model/runner, project-specific, and human-decision failures.

Pilot telemetry must measure time-to-first-success, review reach,
human-attention time, rework/retry pressure, promotion outcome, cost per
accepted change, and second/third-run retention. It must not retain private
source, prompts, diffs, secrets, or artifact bodies.

## Typed Plan review (Implemented — ADR-137)

Plan approval is an explicit trust boundary: it displays immutable plan evidence
and assumption defaults, refuses approval while any declared blocker is open,
and turns the last selected option into a Flow-declared rework. This keeps a
human in control without asking them to translate prose into machine state or
creating a separate Inbox product. External tokens have no decision authority.
