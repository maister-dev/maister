# System Analysis

Domain-grouped analyst artifacts: state machines, sequence diagrams,
process flows, edge cases. One file per domain.

Every file in this folder follows the structure defined in
[`../CLAUDE.md#r5`](../CLAUDE.md#r5-process-and-domain-description-structure):

1. **Purpose** — one paragraph, name the domain and its boundary.
2. **Domain entities** — bulleted list of nouns (link to ERD if persisted).
3. **State machine** (where applicable) — `stateDiagram-v2`.
4. **Process flows** — `flowchart` or `sequenceDiagram` per scenario.
5. **Expectations** — acceptance contract per
   [`../CLAUDE.md#r5a`](../CLAUDE.md#r5a-expectations-section-fill-in-rules).
6. **Edge cases** — bulleted list with `MaisterError` code links.
7. **Linked artifacts** — pointers to API spec, ERD, ADR, source.

## Domains

One row per file — this table is the **canonical index** of the folder
(`pnpm validate:docs` fails when a file here is missing from it).

| Domain | File | What it covers |
| ------ | ---- | -------------- |
| Media questions | [`media-questions.md`](media-questions.md) | Designed. A Structured Ask v2 declaration can point to a source, display immutable author material and request a file from a person. Each native HITL owner still controls first acceptance and continuation. |
| Media publications | [`media-publications.md`](media-publications.md) | Designed. A publication ties a source, producer and verified byte generation to an immutable ID. The selected supervisor owns writes to its persistent object volume. Shared storage later adds a verified read location. |
| Visual file review | [`media-review.md`](media-review.md) | Designed. Reviewers open an authorized representation of an exact file generation in Run, Inbox, Changes, Artifacts or Product. Feedback and Flow evidence have separate native write paths. |
| Preview environments | [`preview-environments.md`](preview-environments.md) | Designed. MAIster displays a static document, sealed application bundle or reviewed live application with isolation appropriate to its content and lifecycle. |
| R3 traceability | [`r3-files-media-traceability.md`](r3-files-media-traceability.md) | Release requirements, implementation tasks and primary tests. |
| Clipboard image paste | [`clipboard-image-paste.md`](clipboard-image-paste.md) | Implemented. Ctrl+V / Cmd+V screenshot and image pasting across Scratch Runs, Flow Studio AI Assistant, Personal Librarian, Space Discussions, Specialist Assignments, HITL Gate Chat and Structured Ask fields. |
| Clipboard image paste traceability | [`clipboard-image-paste-traceability.md`](clipboard-image-paste-traceability.md) | Requirement, edge-case, task and primary-test coverage matrix for clipboard image paste across dialogue surfaces. |
| Product workspace | [`product-workspace.md`](product-workspace.md) | Implemented. Account mode, project conversations, work overview and reviewed material. |
| Multi-project Spaces | [`multi-project-spaces.md`](multi-project-spaces.md) | Implemented ([ADR-229](../decisions/adr-229.md), [ADR-230](../decisions/adr-230.md)): Space aggregate, membership, orphan recovery, confirmation, review and T03 qualification contract. |
| Space discussions | [`space-discussions.md`](space-discussions.md) | Implemented ([ADR-229](../decisions/adr-229.md)): unbound/bound discussions, bind CAS, scoped `space_librarian` turns, source disclosure, proposal drafts and pointer-only SSE. |
| Coordinated release | [`coordinated-release.md`](coordinated-release.md) | Implemented ([ADR-230](../decisions/adr-230.md)): release set pinning, 2×2 compatibility matrix, overlapping scope locks, native adoption, external observer readbacks and joint acceptance. |
| Multi-project Spaces traceability | [`multi-project-spaces-traceability.md`](multi-project-spaces-traceability.md) | Requirement, edge, transition (`A01–A09`), expectation (`E01–E12`), journey (`J1–J6`), task and primary-test mapping (`V01–V08`). |
| Task launch admission              | [`task-launch-admission.md`](task-launch-admission.md)                                   | Implemented locally: explicit manual authority, qualified automation, immutable requests and dispatch; final combined acceptance tracked by the active plan.                                                                                                                                                                                                                                                                                  |
| Agent preparation                  | [`agent-preparation.md`](agent-preparation.md)                                           | Implemented locally: fenced physical preparation, baseline, session handoff and cleanup; deployed qualification is separate.                                                                                                                                                                                                                                                                                                                  |
| Company Brain | [`company-brain.md`](company-brain.md) | Structured ownership, review and EN/RU views. The pinned RAH release has local live depth-two qualification. |
| Shared Knowledge workspace | [`shared-knowledge-workspace.md`](shared-knowledge-workspace.md) | Implemented. Page organization, exact navigation, review, My Memory and Obsidian snapshot exchange. |
| Company Brain evidence | [`company-brain-evidence.md`](company-brain-evidence.md) | Immutable source witnesses, source-aware reads, conflict handling and native reference validation. |
| Specialist runtime | [`specialist-runtime.md`](specialist-runtime.md) | Reviewed company bindings, native company execution and result-only Flow lifecycle. |
| Specialist assignments | [`specialist-assignments.md`](specialist-assignments.md) | Durable inputs, source routing, clarification, verified acceptance and delivery. |
| Specialist cooperation | [`specialist-cooperation.md`](specialist-cooperation.md) | Bounded delegation, durable context, exact result decisions and renewable responsibility. |
| Evidence findings | [`evidence-findings.md`](evidence-findings.md) | Versioned findings, source closure and access-safe reduction. |
| Stand maintenance | [`stand-maintenance.md`](stand-maintenance.md) | Configured systemd restart, durable receipts and independent verification. Installed-package qualification is tracked separately. |
| Company Brain qualification | [`company-brain-specialists-qualification.md`](company-brain-specialists-qualification.md) | Required evidence for migrations, transport and the pinned-package release gates. |
| Company Brain traceability | [`company-brain-specialists-traceability.md`](company-brain-specialists-traceability.md) | Requirement/edge tasks, primary tests and execution status. |
| Scheduled agent requests | [`scheduled-agent-requests.md`](scheduled-agent-requests.md) | Implemented: immutable per-cron invocation input, delivery and protected history. |
| Agent activity history | [`agent-activity-history.md`](agent-activity-history.md) | Implemented: active executions and retained run/attempt history. |
| Agent incidents | [`agent-incidents.md`](agent-incidents.md) | Implemented: quiet grouped attention and causal recovery. |
| Agent retries | [`agent-retry.md`](agent-retry.md) | Implemented: explicit fenced alternate-runner attempts. |
| Task qualification | [`task-qualification.md`](task-qualification.md) | Implemented: Incoming requests, evidence and publication admission. |
| Agent activity traceability | [`agent-activity-traceability.md`](agent-activity-traceability.md) | Implemented: follow-up requirements, tasks and primary tests. |
| Operational agents | [`operational-agents.md`](operational-agents.md) | Implemented: independent kind/policy axes, frozen launch contract and package compatibility. |
| Operational results | [`operational-agent-results.md`](operational-agent-results.md) | Implemented: operational_v1 values, semantic validation, terminal mapping and diagnostic collection. |
| Operational lifecycle | [`operational-agent-lifecycle.md`](operational-agent-lifecycle.md) | Implemented: integrity, concurrent HITL, safe disposal, retention and actionable failures. |
| Operational traceability | [`operational-agents-traceability.md`](operational-agents-traceability.md) | Operational requirement/edge ownership, implementation tasks and primary tests. |
| Acp runners | [`acp-runners.md`](acp-runners.md) | Platform ACP runner catalog CRUD on `/settings`: create/edit/delete + default + enable/disable, usage-guarded hard delete, readiness recompute (ADR-065). |
| Agent memory | [`agent-memory.md`](agent-memory.md) | Agent memory files (ADR-152, Implemented): per-attachment `memory_enabled` axis, injective on-disk `memory.md` store, launch-time injection with a `runs.agent_memory_hash` provenance stamp, content-hash CAS write path, and the owner's view/edit/clear surface. |
| Agent mentions | [`agent-mentions.md`](agent-mentions.md) | Agent mentions in task comments (ADR-151, Implemented): write-time `@<agentId>` resolution/expansion, `agent_schedules` mention binding, summonability predicate, and the additive directed-summon branch of the `agent_triggers` consumer. |
| Agents | [`agents.md`](agents.md) | Platform agents (ADR-089/090, Implemented; ADR-106 package-keyed agents + migration 0068, Implemented): `.md` catalog + per-agent runner chain, five trigger sources, workspace axis with 3-layer read-only enforcement + quarantine, triage Q&A loop, ephemeral agent tokens. |
| Artifacts | [`artifacts.md`](artifacts.md) | Typed artifacts + evidence graph: artifact_instances index, validity FSM, runner-inline + projector write paths, review refusal. |
| Assignments | [`assignments.md`](assignments.md) | Flow roles, actors, role-owned work queue; assignment events (ADR-040). |
| Assistant activity | [`assistant-activity.md`](assistant-activity.md) | Machine-facing pulse over ext/MCP: promotion-readiness + run-activity feed for assistants (v1 contract frozen 2026-07-26). |
| Attention | [`attention.md`](attention.md) | The two canonical attention counters `decisions` and `updates` (ADR-169), the cross-project decision queue, the activity feed + per-user read cursor, the deterministic digest, and the user-scoped SSE stream (ADR-171). |
| Branch sync | [`branch-sync.md`](branch-sync.md) | Branch sync + AI conflict resolver (ADR-140/141, Implemented): operator-driven sync-with-target, resolver-backed `ai_rebase_merge`, PR-lifecycle polling, and `Done→Review` reopen when a PR conflicts. |
| Capabilities | [`capabilities.md`](capabilities.md) | Capability registry refs, agent-aware mappings, runner-owned materialization. |
| Capability catalog | [`capability-catalog.md`](capability-catalog.md) | Selectable capability catalog: records, refs, per-kind config, import pipeline, catalog UI. |
| Consensus node | [`consensus.md`](consensus.md) | Consensus node (ADR-109, Implemented): first-class `consensus` graph node with governed read-only draft fan-out, rotational cross-verification, unanimous material-axis tally, human resolution, and synthesized `plan` artifact output. |
| Domain events | [`domain-events.md`](domain-events.md) | Domain-event outbox / shared trigger bus (ADR-086): same-transaction emission, 8-kind taxonomy v1, per-consumer cursor dispatcher with xid8 commit horizon on the polymorphic scheduler clock, webhooks-takeover path. |
| Evaluations | [`evaluations.md`](evaluations.md) | Evaluation Lab (ADR-142..147 + ADR-150, Implemented): Studies, observed + launched participants, immutable evidence, package-sourced methods, judge executions/aggregation incl. pairwise tournaments, human verdicts, controlled-launch recipes/preflight/batches, and human-approved recipe standardization. |
| Execution policy | [`execution-policy.md`](execution-policy.md) | Flow execution-control policy (ADR-095/101, Implemented): preset + 10 composable autonomy axes (A self-correction / B escalation / C output shaping / budget spend governance), immutable launch snapshot, fail-closed resolvers (budget fails open), no-blind-ship guard. |
| Executors | [`executors.md`](executors.md) | Executor identity, model routing (env-router vs CCR). |
| External operations | [`external-operations.md`](external-operations.md) | `/api/v1/ext/*` REST surface + project tokens + MCP facade; HITL-over-MCP; audit (Implemented). |
| External MCP transport | [C1](external-mcp-transport.md) | Expose a predictable tool catalog and carry each authenticated operation across the packaged HTTP and stdio boundaries. (Implemented) |
| Personal HITL and delivery | [C2](external-personal-hitl.md) | Allow the authorized owner to discover, answer and reconcile native Human requests while keeping private conversations and protected reviews in Web. (Implemented) |
| Librarian task attachments | [C3](librarian-task-attachments.md) | Transfer a selected private file into a project task with an independent retention policy. External callers have no Librarian conversation endpoint. (Selection Implemented; publication Designed) |
| Event claims and operation recovery | [C4, C5](external-event-claims-and-idempotency.md) | Distinguish the native trigger winner from public request replay. Preserve each credential’s authority through retries, failures and rotation. (Implemented) |
| External agents and schedules | [M1, M2](external-agents-and-schedules.md) | Manage effective project agents and user-configured schedules without exposing platform maintenance jobs or interactive credentials. (Implemented) |
| External signals and subscriptions | [M6](external-signals-and-subscriptions.md) | Send a bound event, signal or observation and recover signed notifications after a disconnect. Keep inbound authority separate from outbound consent. (Implemented) |
| Personal Scratch, Spaces and initiatives | [M3, M4, M5](external-personal-workspaces.md) | Operate an author-owned Scratch Run or a shared Space through a personal credential. Project membership and Space roles protect different actions. (Implemented) |
| External API and MCP traceability | [Coverage matrix](external-api-mcp-traceability.md) | Primary tests and delivery tasks for the implemented external operations. |
| Flow graph | [`flow-graph.md`](flow-graph.md) | Flow graph v1: node lifecycle, `node_attempts` ledger, gate execution, staleness, review-driven rework. |
| Flow packages | [`flow-packages.md`](flow-packages.md) | Package revision lifecycle, trust, compatibility, enablement, upgrade, rollback (ADR-021). |
| Flow settings | [`flow-settings.md`](flow-settings.md) | Node typed settings, declared `enforcement` intent, static `ENFORCEABILITY_BY_AGENT`, launch-time refusal boundary, time-limit watchdog, settings-visibility UI. |
| Flow Studio | [`flow-studio.md`](flow-studio.md) | Studio surfaces: sources/packages/editor/local workspace; authoring, publish, validation gates. |
| Flows | [`flows.md`](flows.md) | Flow plugin packaging, typed-node graph DSL, runner resolution. |
| Git integration | [`git-integration.md`](git-integration.md) | Provider detection + host-credential, provider-neutral git ops. |
| Guardrail hooks | [`guardrail-hooks.md`](guardrail-hooks.md) | Guardrail/hook engine (ADR-108 Implemented; ADR-130 `capability_guard` Implemented): per-tool-call supervisor ACP-seam interceptor (`path_guard` / `repetition` / `no_progress` / `capability_guard`), `hook_trip` HITL escalation, two-tier unattended default, `NativeHookMaterializer` seam, adapter-agnostic capability enforcement (`tools`/`mcps` allow-lists, evidence-gated per adapter). |
| Home navigation | [`home-navigation.md`](home-navigation.md) | Home information architecture (ADR-172): `/` renders the Desk, the portfolio moves to `/projects`, the rail re-cut and total route classifier, and the non-admin default landing route. |
| HITL | [`hitl.md`](hitl.md) | Human input loop (permission + form + human-review). |
| Structured Ask | [`structured-ask.md`](structured-ask.md) | Inline forms, native answer delivery, current catalog/reference access, and external v2 projection (Implemented). |
| Identity and access | [`identity-access.md`](identity-access.md) | Users, Auth.js sessions, RBAC gates, account settings. |
| OIDC and OAuth2 federation | [`oidc-federation.md`](oidc-federation.md) | Implemented ([ADR-231](../decisions/adr-231.md)): external OIDC/GitHub providers, JIT provisioning, verified-email linking, AES-256-GCM token persistence, global/project role sync, RP-Initiated and Back-Channel Logout 1.0. |
| OIDC federation traceability | [`oidc-federation-traceability.md`](oidc-federation-traceability.md) | Requirement, edge-case, task, and primary-test coverage matrix for [ADR-231](../decisions/adr-231.md). |
| Host diagnostics | [`host-diagnostics.md`](host-diagnostics.md) | Implemented: supervisor diagnostics snapshot, singleflight, forced refresh and web freshness classes (ADR-224). |
| Client messages | [`client-messages.md`](client-messages.md) | Implemented: root client i18n message pruning and the client namespace list contract (ADR-225). |
| Instance configuration | [`instance-config.md`](instance-config.md) | Read-only host roots, host-tool status, admin `/settings` page. |
| Librarian authority | [`librarian-authority.md`](librarian-authority.md) | Librarian delegated authority (ADR-186, Implemented): per-turn owner-bound `librarian` tokens, live per-request RBAC, `LIBRARIAN_TOKEN_SCOPES` / `LIBRARIAN_READ_SCOPES`, visibility-filtered reads, audit attribution, the human-only boundary, and the MCP-only session profile. |
| Librarian conversation | [`librarian-conversation.md`](librarian-conversation.md) | Librarian conversation and runtime (ADR-185, Implemented): one durable conversation per user, turn queue and ledger, context snapshots and the resume epoch, the project-less `run_kind='librarian'` run, the librarian pool and budgets, stop/deadline/restart recovery, enablement, and the owner stream. |
| Librarian memory | [`librarian-memory.md`](librarian-memory.md) | Librarian memory and history (ADR-190, Implemented): personal memory items and revisions, forget tombstones, fenced segment summaries, visibility re-checks on retrieval and rendering, history search, the reset barrier, clear history with host purge, and retention. |
| Librarian operations | [`librarian-operations.md`](librarian-operations.md) | Librarian operations (ADR-187, Designed): the idempotent operation ledger and crash-window reconcile, batches, `launch_intent` through triage, launch and the operator-message seam, confirmation cards, and deduplicated follow-up updates. |
| Librarian surface | [`librarian-surface.md`](librarian-surface.md) | Librarian surface (ADR-191, Designed): top-navigation entry and indicator, the layout-mounted right panel and its breakpoints, subject capture, focus and scroll rules, distinct stop controls, and the `librarian` EN/RU namespace. |
| Librarian traceability | [`librarian-traceability.md`](librarian-traceability.md) | Requirement traceability matrix for the personal librarian: every LCV/LAU/LOP/TST/CLR/LMM/LUI id with its contract, enforcing tasks and primary test, plus the brief's LIB/L ids mapped to requirements. |
| Local packages | [`local-packages.md`](local-packages.md) | Editable local packages (ADR-096 base; ADR-105 Stream A, Implemented): platform-scoped git-backed working dir, session edit-lock, cut-version into `package_installs`, member-level fork/apply, fork lineage for the Phase-2 PR-back. Fork↔upstream loop (ADR-132, Implemented): `try_once` per-run pin, cut multi-adopt, divergence view, synthetic 3-way upstream sync, `kind:local` sources, publish base branch + upstream-moved refusal. |
| M51 traceability | [`m51-traceability.md`](m51-traceability.md) | Requirement traceability matrix for the M51 visibility layer: every STG/ATN/NAV/NTF id with its contract, enforcing tasks and primary test. |
| Manual takeover | [`manual-takeover.md`](manual-takeover.md) | Manual takeover (local worktree handoff): `HumanWorking`, claim/return, downstream staleness, run-detail timeline. |
| MCP management | [`mcp-management.md`](mcp-management.md) | MCP Management v2 (ADR-129): project bindings, requirements ledger, hub, probe, overlay validation. |
| Model catalog | [`model-catalog.md`](model-catalog.md) | Model discovery + application: supervisor-side resolver (ACP probe / provider API / curated GLM / CCR sources), in-memory TTL cache, passive harvest, per-adapter model pinning + mismatch advisory (ADR-076). |
| Flow waits | [`waits.md`](waits.md) | Designed condition suspension, exact outcome evidence and continuation admission (ADR-216). |
| Notifications | [`notifications.md`](notifications.md) | User-scoped notification subscriptions and web push (ADR-173) over the widened ADR-077 engine: nullable event scope, two-axis subscription matching, and the two-phase-commit sender. |
| Observatory | [`observatory.md`](observatory.md) | Read-only Observatory metrics: correction rate, Autonomy Score, and repeatable signal clusters. |
| Orchestrator | [`orchestrator.md`](orchestrator.md) | Orchestrator engine (ADR-098/099/100/163, Implemented): supervisory `orchestrator` node + run-tree (`parent_run_id`/`root_run_id`) + delegation toolset (agent AND flow targets, carrier tasks) + `requires` success-gated task-DAG + `WaitingOnChildren` idle-checkpoint wait/resume. |
| Outbound webhooks | [`outbound-webhooks.md`](outbound-webhooks.md) | Outbound webhooks: transactional-outbox capture, 16-type taxonomy + envelope v1, singleton-drainer fanout/delivery, HMAC signing, retry/replay/ping, delivery FSM (ADR-077). |
| Packages | [`packages.md`](packages.md) | Multi-flow package management (ADR-088, Implemented): platform package sources + discovery, `maister-package.yaml`, package installs, project attachments, package-level trust, local versions and explicit reviewed `packages[]` persistence (ADR-194). |
| Project automations | [`project-automations.md`](project-automations.md) | One-time scheduled task launches, durable reservation/recovery, aggregate view (ADR-139). |
| Project brain | [`project-brain.md`](project-brain.md) | Project Brain A/B/C (ADR-122/127/128, Implemented): owned-tier memory, Consultant indexed sources/chunks, cross-tier recall and snapshots, source reindex consumer, clusters/proposals, autonomy counters, docs-as-code projection, `memory_recall`/`memory_retain`/`memory_clusters`/`memory_propose` MCP tools, P7 ambient, and 4-layer enablement. |
| Project membership | [`project-membership.md`](project-membership.md) | Project membership management: roster, add/change-role/remove, manageMembers action, no last-owner guard (M-admin-surface). |
| Projects | [`projects.md`](projects.md) | Project registration, Flow plugin install. |
| Readiness | [`readiness.md`](readiness.md) | Readiness policy: promotion-gating over blocking gates, verdict calibration, unified readiness summary. |
| Reconciliation and GC | [`reconciliation-gc.md`](reconciliation-gc.md) | Crash reconciliation + workspace/revision GC (preserve-then-prune, TTL ramp, cron route) — ADR-033..036. |
| Review comments | [`review-comments.md`](review-comments.md) | Line-anchored review-comment threads on the gate diff: placement, rework compose into `commentsVar`, loop-exhaustion guard (ADR-072). |
| Run continuation | [`run-continuation.md`](run-continuation.md) | Operator continuation controls for an in-flight or finished run (ADR-160/161/228, Implemented): `Review`, `Failed`, and `Crashed` Flow-node rework claim with fast-forward-only published/handoff round-trips, `complete_node` gates-only continuation, and the operator node interrupt with its server-owned option matrix and corrective restart. |
| Run results | [`run-results.md`](run-results.md) | Public run-result plane (ADR-165, Implemented): run-kind-neutral `{schemaRef, value}` envelope, `run_results` revision ledger + validity FSM, launch-time contract snapshot, flow `result.export` / agent `result_profiles`, result-only completion to `Done`, effective recursion bounds, and `run_collect` v2. |
| Run schedules | [`run-schedules.md`](run-schedules.md) | User-facing cron schedules: `run_schedules` table, the seeded `run_schedule.dispatcher` job on the polymorphic scheduler tick, overlap policy × cap matrix, trigger-now, launchability classifier. |
| Run trace | [`run-trace.md`](run-trace.md) | The Evidence/Trace/Ledger plane boundary: the artifact projector derives only `preview` surfaces, and every prompt the flow graph driver dispatches is recorded once as a `user` `run_messages` row behind a per-dispatch key, sharing the transcript projector's sequence lock. |
| Runs | [`runs.md`](runs.md) | Run state machine, ACP keep-alive + checkpoint. |
| Scheduler | [`scheduler.md`](scheduler.md) | One polymorphic cron clock: job kinds, leases, dispatcher consumers, cadences. |
| Scratch runs | [`scratch-runs.md`](scratch-runs.md) | Ad-hoc conversational ACP sessions in managed worktrees (`run_kind=scratch`) on the run/HITL/diff/promote substrate. |
| Scratch input delivery | [`scratch-input-delivery.md`](scratch-input-delivery.md) | Implemented ([ADR-245](../decisions/adr-245.md)): authoritative file capabilities across L/D/W/H, bounded multi-window runtime objects up to 25 MiB, and durable addressed Scratch input delivery. |
| Scratch input delivery traceability | [`scratch-input-delivery-traceability.md`](scratch-input-delivery-traceability.md) | Requirement, edge-case, task, and primary-test coverage matrix for [ADR-245](../decisions/adr-245.md). |
| Sessions | [`sessions.md`](sessions.md) | Flow runner & session model (ADR-114, Implemented): unified `flowRunnerConfigSchema`, `default`/solo/named sessions, `run_sessions` as the sole run-runner source of truth, per-project connect-time slot bindings, checkpoint→`session/resume` session switch, supervisor `sessionName` attribution. |
| Social board | [`social-board.md`](social-board.md) | Social board substrate (ADR-083, Implemented): task comments with expanded `KEY-N` mentions, domain-written activity, auto-subscriptions, per-recipient inbox, polymorphic actor pair. |
| Studio AI assistant | [`studio-ai-assistant.md`](studio-ai-assistant.md) | Flow Studio AI authoring assistant (ADR-097/110): read-only ACP session emitting validated in-place edit actions; Commit/Discard boundary. |
| Task clarifications | [`task-clarifications.md`](task-clarifications.md) | Addressed task clarification before execution (ADR-189, Designed): user-origin `task_clarifications`, recipient eligibility, inbox and fifth decisions population, the `clarification_pending` launch hold and `clarificationPending` attribute, cancellation cascades, and the answer return path. |
| Task queue | [`task-queue.md`](task-queue.md) | Priority-ordered dependency-draining admission (ADR-121): criticality dictionary, unified admission funnel, cap-safe resume, cycle-safe relations, advisory confidence, operator pause. |
| Task statements | [`task-statements.md`](task-statements.md) | Task statements and provenance (ADR-188, Designed): the typed statement and its immutable accepted revisions, `tasks.revision` with `expectedRevision`, the deterministic `tasks.prompt` render behind the Backlog gate, conversation↔task links, and explicit excerpt publication. |
| Tasks | [`tasks.md`](tasks.md) | Backlog/board lifecycle, task ↔ run 1:N. |
| Test infrastructure | [`test-infrastructure.md`](test-infrastructure.md) | Test database infrastructure (ADR-135, Implemented): Testcontainers ownership, bare/main/Brain lineages, and E2E lifecycle; plus the A/B stabilization isolation and fault-injection substrate (S5.2) — invocation-owned process/root ledger, the supervisor fault proxy and its barrier state machine, the partition and process-death matrices, and the macOS isolation lane. |
| Token lifecycle | [`token-lifecycle.md`](token-lifecycle.md) | Token lifecycle (ADR-168, Implemented): issue → edit → revoke/expire, the mutability matrix, the managed-token predicate, partial-update semantics, and the append-only `token_lifecycle_events` ledger. |
| Triage | [`triage.md`](triage.md) | Triager agent loop (ADR-111/112): verdict ops, Q&A over task comments, simple-intent tasks, auto-launch. |
| Workbench lifecycle | [`workbench-lifecycle.md`](workbench-lifecycle.md) | Workbench lifecycle actions: stop, archive, drop, snapshot commit, export, handoff branch, and the sync lifecycle-claim interaction (ADR-141). |
| Workbench | [`workbench.md`](workbench.md) | Workbench visibility: flow-graph view + live node-status coloring, git-tracked file-tree, base→run diff, authored layout in `flow.yaml` (ADR-064). |
| Workbench git | [`workbench-git.md`](workbench-git.md) | Run git panel (ADR-181): one status-independent policy + lazy `git-state` read model for commit, preserve-first discard, publish under a public branch name, update onto base/target/published, PR before promotion + finalize, and worktree re-attach. |
| Work stages | [`work-stages.md`](work-stages.md) | Derived work-stage vocabulary (ADR-170): the pure total `deriveWorkStage` classifier, `blocked` as an attribute, and the batched cross-project read model behind `/work`. |
| Workspaces | [`workspaces.md`](workspaces.md) | Worktree lifecycle, promotion policy, reconciliation. |
| Execution hosts        | [`execution-hosts.md`](execution-hosts.md)         | Local execution-host contract (ADR-166, Implemented): durable supervisor host identity + registration policy, per-run epoch-fenced execution assignments, the host-bound command envelope/ledger/receipts FSM, opaque adopted-workspace handles, web-crash and supervisor-restart recovery, legacy-run reporting.                                                                                                                                   |
| Execution-host enrollment | [Enrollment and project access](execution-host-enrollment.md) | Implemented. Machine invitation, credential lifecycle and project readiness. |
| Outbound execution-host channel | [Outbound delivery](execution-host-channel.md) | WSS and authenticated HTTPS long polling under one lease. Implemented paths and open scenarios are listed in the [matrix](execution-host-stage-d-traceability.md). |
| Execution-host placement | [Placement and capacity](execution-host-placement.md) | Admission policy, owner and atomic slot accounting. Implemented paths and open scenarios are listed in the [matrix](execution-host-stage-d-traceability.md). |
| Execution-host inventory | [Inventory and compatibility](execution-host-inventory.md) | Host metadata, scope, connected state and readiness. Implemented paths and open scenarios are listed in the [matrix](execution-host-stage-d-traceability.md). |
| Stage D execution-host evidence | [Traceability matrix](execution-host-stage-d-traceability.md) | Planned requirements, enforcing tasks and primary tests. |
| Remote project execution | [Channel parity](remote-project-channel-parity.md) · [Sources](remote-project-source.md) · [Workloads](remote-project-workloads.md) | Registration, admission and host-owned delivery. See [verification status](remote-project-execution-traceability.md). |
| Remote project acceptance | [Traceability](remote-project-execution-traceability.md) | Planned requirements, edge cases, tasks, journeys and primary tests. |
| Native execution-host onboarding | [Onboarding](execution-host-onboarding.md) | Implemented. Installed start, credential recovery, OS isolation and project readiness. Native release gates pending. |
| Personal execution-host browser authorization | [Browser authorization](execution-host-browser-authorization.md) · [Traceability](execution-host-browser-authorization-traceability.md) | Implemented. Instance policy, interactive consent and signed activation. |
| Native onboarding evidence | [Traceability](execution-host-onboarding-traceability.md) | Requirements, tasks and primary test evidence. |
| Execution event plane | [`execution-event-plane.md`](execution-event-plane.md) | Durable manager-owned execution event ingestion, host outbox/replay/ACK, ordering, fencing, redaction, and browser projection cutover (ADR-167, Implemented). |
| ACP context | [`acp-context.md`](acp-context.md) | Context measurement, compaction lifecycle and typed overflow (ADR-215, Implemented). |
| Execution prompt lifecycle | [`execution-prompt-lifecycle.md`](execution-prompt-lifecycle.md) | Accepted-command async prompt lifecycle, receipt/event reconciliation, serializable prompt handles, typed owners, and restart safety (ADR-167, Implemented). |
| Execution runtime objects | [`execution-runtime-objects.md`](execution-runtime-objects.md) | Path-free opaque runtime-object catalog, fenced transfer/range/delete contracts, host byte ownership, and retention (ADR-167, Implemented). |
| Execution data-plane cutover | [`execution-data-cutover.md`](execution-data-cutover.md) | Immutable per-run data-plane modes, rolling upgrade compatibility, legacy import/drain, and bounded B4 removal (ADR-167, Implemented). |
| Project configuration persistence | [project-config-persistence.md](project-config-persistence.md) | Implemented: explicit export, review, commit, recovery and optional push. |
| Project configuration traceability | [project-config-persistence-traceability.md](project-config-persistence-traceability.md) | Requirement, edge, task and primary-test coverage. |

- [Studio catalog and session delivery](studio-catalog-traceability.md) — Requirements, implementation tasks and primary tests.
- [Child Run peek navigation](run-peek-navigation.md) — Implemented UI, hierarchy, routing and focus contract.
- [Child Run peek data](run-peek-data.md) — Implemented authorization, bounded reads and live delivery.
- [Child Run peek traceability](run-peek-traceability.md) — Planned requirements, edges and primary tests.

- [Project dependency installation](project-dependency-installation.md) — repository acceptance, durable requests, recovery and readiness.
