# Remote operational execution and qualification

**Status:** Implemented ([ADR-251](../decisions/adr-251.md)). All 20 execution requirements (`ROE-01..12`, `EDGE-ROE-01..08`) are implemented and verified in the [remote operational traceability matrix](remote-operational-agents-traceability.md).

## Purpose

Own placement, host capacity reservation, `Pending` preparation chaining, session dispatch, HITL checkpoint and same-host continuation, pinned `repo_read` qualification (`core:triager`) with independent downstream Flow placement, operational worktrees and context repositories, external-tool operational agents (`core:github-intake-gh`, `core:github-intake-mcp`), retries, and bilingual UI diagnostics for project-scoped operational agents executing on remote supervisors. Integrity storage and disposal receipts belong to [remote operational integrity](remote-operational-integrity.md); company-scoped execution belongs to [remote operational company](remote-operational-company.md).

## Domain entities

- Operational execution profile: declaration-driven profile (`P-None-1T`, `P-None-HITL`, `P-Read-Pinned`, `P-Worktree`, `P-Worktree + Contexts`) compiled by `web/lib/execution-host/operation-demand.ts`.
- Project placement and readiness: `execution_host_project_grants`, `execution_host_project_readiness`, `projects.default_execution_host_id`, and optional explicit `placement` matching `TaskLaunchPlacementV2` (`{ kind: "anyEligible" }` or `{ kind: "pinned", executionHostId }`; omit `placement` to inherit the project/instance default).
- Pinned qualification snapshot: `task_qualification_snapshot` and `task_qualifications` (`candidate -> accepted`) verified against post-placement host revision observation (see [task qualification ERD](../db/task-qualification-domain.md)).
- Operational HITL pause: `hitl_requests` (`pending_termination -> active -> answered`) preserving original `hostId`, `workspaceHandle`, `acpSessionId`, and optional Ask v2 attachments.
- Operational retry intent: `agent_retry_intents` (`pre_work_retry`, `fresh_qualification`, native replacement) referencing `HostPreparationSource`.

## State machine

This diagram shows the Run lifecycle and continuation states for a project-scoped remote operational agent, including `NeedsInputIdle` same-host resumption and downstream Flow admission.

```mermaid
stateDiagram-v2
    [*] --> Pending: Admitted with host slot and prepare command
    Pending --> Running: gen 1 baseline and pre_create verify clean
    Pending --> Failed: prep, capture, materialize, or advance rejected
    Pending --> Abandoned: addressed Stop before Running
    Running --> NeedsInput: ask_human or ACP permission
    NeedsInput --> NeedsInputIdle: checkpoint and PGID or Job retired
    NeedsInputIdle --> Running: same host C3, grant rechecked, pre_resume clean
    Running --> Done: valid success, clean terminal verify, atomic commit
    Running --> Failed: invalid output, non-success, changed, or indeterminate
    Running --> Abandoned: cancel with retired process
    NeedsInput --> Abandoned: cancel with retired process
    NeedsInputIdle --> Abandoned: cancel supersedes HITL
    Running --> Crashed: unrecoverable execution loss
    Done --> [*]
    Failed --> [*]
    Abandoned --> [*]
    Crashed --> [*]
```

## Process flows

**Partially implemented for direct Darwin developer sessions under [ADR-253](../decisions/adr-253.md) (installed-host and protected setup/probe gates remain `Planned`).** Recheck [isolation authority](execution-isolation.md#commands-and-independent-authorities) before any workload-controlled setup, initial prompt or resumed effect. Stop and receipt recovery remain with the original owner after revocation.

This sequence shows remote operational admission, `Pending` baseline capture/advance, `pre_create` verification, and ACP session startup without holding SQL locks across host I/O.

```mermaid
sequenceDiagram
    autonumber
    participant Origin as "Origin (UI, Event, Cron, Task)"
    participant Web as "Web Control Plane (PG)"
    participant Worker as "Launch and Prep Workers"
    participant Host as "Remote Supervisor B (SQLite)"

    Origin->>Web: Submit operational launch (server-derived actor)
    Web->>Web: Compile demand and verify grant, binding, and runner
    Web->>Host: resolveWorkspaceRevision (only if repo_read or worktree)
    Host-->>Web: Observed SHA and binding revision
    Web->>Web: Tx scheduler lock: debit slot, insert Pending Run, assignment, workspace, resource, capture, prepare
    Web-->>Origin: 202 Pending (runId)
    Worker->>Host: workspace.prepare (idempotent commandId, epoch)
    Host-->>Web: workspace.command.terminal (handle, gen=1, observedCommit)
    Worker->>Host: workspace.integrity.capture (gen=0, fresh limits)
    Host-->>Web: terminal (gen=0, verdict=clean, baselineDigest)
    Worker->>Host: Upload inputs and workspace.materialize
    Host-->>Web: terminal (materializationGen=1, manifestDigest)
    Worker->>Host: workspace.integrity.advance (0 to 1, fresh limits)
    Host-->>Web: terminal (gen=1, verdict=clean, contextVectorDigest)
    Worker->>Web: Scheduler C1: Pending to Running
    Worker->>Host: workspace.integrity.verify (pre_create, strict quiescence)
    Host-->>Web: terminal (verdict=clean, gen=1)
    Worker->>Host: createSession and prompt
```

This sequence shows remote `ask_human` checkpointing, capacity release, and same-host continuation on the original supervisor.

```mermaid
sequenceDiagram
    autonumber
    participant Agent as "ACP Agent (Host B)"
    participant HostB as "Remote Supervisor B"
    participant Web as "Web Control Plane (PG)"
    participant User as "User (Browser or Inbox)"

    Agent->>Web: MCP ask_human (reTriggerMode=agent, host-stamped token)
    Web->>Web: Tx insert hitl_requests (pending_termination), Run to NeedsInput
    Web->>HostB: checkpointSession (original hostSessionId)
    HostB-->>Web: Checkpoint receipt and retired process obligation
    Web->>Web: Tx Run to NeedsInputIdle, release slot, revoke token, activate HITL
    User->>Web: Submit answer and optional Ask v2 files
    Web->>Web: Validate, claim media, bump qualification_input_revision, queue resume
    Web-->>User: 202 resume-queued (continuesSourceRun=true)
    Web->>Web: Scheduler C3 reacquire agent pool and Host B slot
    Web->>HostB: workspace.integrity.verify (pre_resume, strict quiescence)
    HostB-->>Web: terminal (verdict=clean, gen=1)
    Web->>HostB: createSession (resumeSessionId) and deliver answer once
    HostB-->>Web: session.active and prompt accepted (Run to Running)
```

This sequence shows atomic Triager qualification publication and independent downstream Flow placement on Host B or Host C.

```mermaid
sequenceDiagram
    autonumber
    participant HostB as "Remote Supervisor B"
    participant Web as "Web Control Plane (PG)"
    participant HostC as "Eligible Supervisor C"

    HostB-->>Web: MCP triage_set (requestKey, expectedRevs) -> 202 candidate
    HostB-->>Web: Terminal operational_v1 output and session.exited
    Web->>HostB: Verify quiescence and workspace.integrity.verify (terminal)
    HostB-->>Web: terminal (verdict=clean, baselineGen=1)
    Web->>HostB: resolveWorkspaceRevision (re-observe target tip)
    HostB-->>Web: Current tip SHA
    Web->>Web: Atomic tx verify grant, inputRev, tip, valid result, clean integrity, publish candidate to accepted
    alt auto_enqueue permits
        Web->>Web: Accept v2 scheduler task launch (independent placement)
        Web->>HostC: resolveWorkspaceRevision and workspace.prepare for downstream Flow
    else auto_enqueue=off or held
        Web->>Web: Leave task launchable or held
    end
```

## Expectations

- **ROE-01:** `web/lib/agents/operational-remote-launch.ts`, `web/lib/execution-host/operation-demand.ts`, `web/lib/execution-host/project-placement.ts`, `web/lib/execution-host/project-readiness-predicate.ts`, and `web/lib/execution-host/project-run-readiness.ts` route operational launches from frozen declarations (zero agent-name branching), accept optional `placement` + server-derived actor on manual/automated/delegated origins, remove blanket `requireLocalProjectPath`, and decouple `workspace: none` from `resolveWorkspaceRevision` and `git_source_unavailable` readiness poisoning.
- **ROE-02:** `web/lib/agents/launch.ts` reserves host-owned operational `Pending` workspaces atomically under `takeSchedulerLock(tx)` (single host-slot debit, `workspaces` + `operational_workspace_resources` + `workspace_input_captures` + `workspace.prepare`), enforces `assertProjectLaunchFirstEffect` even without `task_launch_intents`, gates `workspacePreparationReadySql` on V3 `generation >= 1`, and wakes lone `Pending` project agents immediately in `web/lib/tasks/launch-worker.ts` `readPoolWork`.
- **ROE-03:** `workspace-prepare-projector.ts` and `workspace-input-recovery.ts` chain `stageCPrepare -> capture(0) -> stageCMaterialize -> advance(1)` while `Pending`, settle definitive preparation/integrity rejections to `Failed` with `operational_terminal` + armed cleanup (when handle bound), and support addressed `Stop` via widened `guard_addressed_stop_owner`/`before_execution` and `recoverAddressedAgentStop`.
- **ROE-04:** Operational dispatch (`launch.ts` `addressedWorkspace` branch) handles `cwd = null` without legacy adoption, runs `pre_create` verify before `POST /sessions` (and idle-session `pre_prompt` verify on subsequent turns), delivers `addressedPackageSkills` (refusing `agy` until supported) and multi-window inputs (`<= 25 MiB`), binds host-stamped project tokens (`stampRunHostGrant`, including `issueJudgeAttemptToken`) to the enrollment HTTPS facade, and reconciles historical prompts via `readAssignedHostCommandReceipt`.
- **ROE-05:** `web/lib/agents/finalization.ts` validates host-owned `preparedMode` for operational runs, establishes positive physical quiescence + terminal remote `workspace.integrity.verify`, commits business status/validation/integrity/result atomically once (quarantining only on attributable `changed`, never `indeterminate`), and hands off retained disposal to `web/lib/gc/operational-remote-disposition.ts` (`stageCPreserve`/`stageCRelease`, 5-attempt `1/5/30/120` min backoff, uncharged `operation_busy`, runtime-object holds, keyset cursor, expected-revision rearm).
- **ROE-06:** Existing UI surfaces (`agent-history`, `operational-run-result`, `project-execution-host-settings`, `task-qualification-control`, `automation-rows`, `assignment-lifecycle`) project selected supervisor, operational profile, sanitized placement refusal, `Pending` prep/integrity progress, integrity verdict & limit units (with admin settings link when authorized), quarantine vs indeterminate, authorized `diagnostic_archive` links, and independent cleanup state + rearm over `run-stream-provider.tsx` SSE (zero polling, EN/RU parity, strict `CLIENT_NAMESPACES`, redaction).
- **ROE-07:** Qualifier launch (`launch.ts`) observes `task_target` and explicit `repo_read` revisions after host selection via the selected host's transport (`observeSelectedWorkspaceRevision` / `qualificationSource`), freezes `task_qualification_snapshot` with `head === frozenSHA`, keeps `operationalReferenceEvidence` scoped strictly to `agentWorkspace === "worktree"`, works on both checkout-free remote (`0513`) and local projects without Web Git, and keeps no-ref `repo_read` refused per `ADR-251` D1 unless explicitly enabled.
- **ROE-08:** Explicit-ref `repo_read` (including `core/v1.6.0` `core:triager` across manual, `task.created`, `task.triage_requeued`) runs `readOnlyCheckout` behind `supervisor/src/workspace-read-only-process.ts` (`sandbox-exec` macOS / `bwrap` Linux; Windows fails closed), delivers `task-qualification` skill, rules, authorized memory, attachments, and Flow/runner catalog via scoped MCP, and verifies `HEAD === frozenSHA` at `capture(0)` and `advance(1)`.
- **ROE-09:** Interactive operational runs (`P-None-HITL`, `P-Read-Pinned`) require `resumeStrategy === "session_resume"` (`claude`/`codex`), checkpoint `ask_human` with positive PGID/Job retirement before `NeedsInputIdle`, free agent pool + host slot, revoke token, keep ACP tool permissions strictly separate from business clarification answers (preserving legacy reasonless `410`), and support Structured Ask v2 answer attachments via `evaluateAssignmentCapability`.
- **ROE-10:** Human clarification answers return `202 resume-queued` (`continuesSourceRun: true`, zero replacement Run); `claimAgentResumeSlot`, `markResumedFromWait`, and Scheduler C3 enforce host-capacity reservation strictly on the original supervisor (never rerouting to idle Host C), re-check `evaluateAssignmentCapability` + current grants + `pre_resume` remote integrity verify before resuming original `acpSessionId` and delivering the stored answer once, and support host-owned specialist replacement retries (`disposeClaim` via `stageCPreserve`/`stageCRelease`).
- **ROE-11:** Terminal Triager settlement re-observes target tip outside tx, atomically validates `head === frozen.sha`, `inputRevision`/`inputDigest`, routing refs, confirmed `other` reference `qualificationId`, valid `operational_v1`, and `clean` integrity before publishing `candidate -> accepted` once; fixes `launch-automatic-enqueue.ts` + `auto-launch-triaged.ts` v2 return handling, `qualification-queries.ts` post-clarification `sourceFailure` visibility, and `mcp/src/tools.ts` URL-encoding; preserves `auto_enqueue=off`; and initiates independently placed downstream Flows on Host B or Host C (re-observing tip before dispatch) plus remote `fresh_qualification` retries.
- **ROE-12:** Operational worktrees, context repositories (requiring active grant + applied binding + attach-time consent for every sibling repo), derived `workspace_ref: trigger`/literal refs, all automated/delegated launch origins (bridging v1 task-launch callers to `launch-v2` and surfacing sanitized `details.reason`), and both `core:github-intake-gh` and `core:github-intake-mcp` execute on remote hosts with bounded workload-readiness probes, zero `gh` to MCP substitution, and duplicate-free external-effect reconciliation (`task_external_sources` + pending/completion markers).

## Edge cases

- **EDGE-ROE-01:** Unauthorized/unbound host (`project_binding_required`), missing `workspace.integrity.v1` (`operational_integrity_unsupported`), revoked actor after preview, missing `bwrap`/Windows on `readOnlyCheckout` (`read_only_process_unavailable`), or missing required MCP/CLI probe (`workload_probe_required`) refuses before workspace creation with actionable sanitized `details.reason` and zero phantom Run.
- **EDGE-ROE-02:** Two concurrent connections racing the last host slot between a Flow and an operational agent debit exactly once (`execution_host_capacity_exhausted`); drain or grant revocation between admission and first `workspace.prepare` blocks delivery and releases reservation; saturated host queues resumption without stealing slots from pinned runs.
- **EDGE-ROE-03:** `Stop` during `Pending` `prepare`/`capture`/`materialize`/`advance` fences subsequent pre-execution commands, settles late `stageCPrepare` as `cleanupOnly: true`, transitions to `Abandoned` with `operational_terminal`, and arms retained cleanup; `Pending` rejection settles cleanly without leaving dangling `Pending` runs. Once a project Stop holds the active assignment, a late prompt must yield even if its terminal receipt arrives before Stop finishes. Supersede the turn without parking the Run or publishing a result. Stop owns the terminal integrity check and settles the Run as `Abandoned` after teardown. A verification already in flight locks the Run and assignment before the workspace when recording its command. Host I/O stays outside those locks.
- **EDGE-ROE-04:** Expired grant before `session.create`/`session.prompt`, `agy` with packaged skills (`unsupported_adapter_skill_discovery`), tampered `workspace.realPath` before prompt (`operational_integrity_refused`), stale retry preview digest, or retry after observed/unknown external effect (GitHub comment, `session.prompt`) fails closed without spawning or duplicating effects.
- **EDGE-ROE-05:** `indeterminate` integrity (limit exceeded, host offline, live writer) transitions to `Failed` without quarantine and blocks result/qualification acceptance; failed `stageCPreserve`/`stageCRelease` never alters committed `Done` status, retains workspace & `evidenceIds`, backs off across 5 attempts (`operation_busy` uncharged), and recovers via expected-revision operator rearm.
- **EDGE-ROE-06:** Target branch tip drift (`qualification_evidence_stale`) or task edit during Triager execution, concurrent human assessment, or tip drift between acceptance and Host C downstream dispatch invalidates/holds the stale candidate without running a stale Flow; `core/v1.3.0` (`code_delivery`) retains its historical semantics distinct from `core/v1.6.0` (`operational`).
- **EDGE-ROE-07:** `*_pending_smoke` adapters (`gemini`, `opencode`, `mimo`, `agy`) are refused for interactive operational profiles (`adapter_resume_unsupported`); stuck child process blocks `NeedsInputIdle` and slot release until retired; business clarification answer never settles an open ACP tool permission; cancellation during `NeedsInput` or `NeedsInputIdle` terminates/supersedes cleanly without respawning.
- **EDGE-ROE-08:** Original Host B offline or full while Host C is idle keeps a `NeedsInputIdle` Run parked for Host B (never reroutes); tampered paused workspace or revoked grant blocks C3 resume; duplicate answer or lost resume ACK delivers the stored answer at most once; `continuation-worker.ts` 5s loop does not abort or spin on 240s remote integrity scans; multi-window transfers (`> 8 MiB` up to `25 MiB`) and mixed-version peers fail/degrade strictly per contract.

## Linked artifacts

- [ADR-251](../decisions/adr-251.md) · [Remote operational integrity](remote-operational-integrity.md) · [Remote operational company](remote-operational-company.md) · [Traceability matrix](remote-operational-agents-traceability.md)
- [Operational agents](operational-agents.md) · [Operational results](operational-agent-results.md) · [Operational lifecycle](operational-agent-lifecycle.md) · [Task qualification](task-qualification.md) · [Task launch admission](task-launch-admission.md) · [HITL](hitl.md)
- [Web OpenAPI](../api/web.openapi.yaml) · [External operations](../api/external/operations.openapi.yaml) · [Remote operational profile](../api/remote-operational-execution.schema.yaml) · [Operational lifecycle AsyncAPI](../api/async/operational-lifecycle.asyncapi.yaml) · [Error taxonomy](../error-taxonomy.md)
- Source seams: [launch.ts](../../web/lib/agents/launch.ts) · [finalization.ts](../../web/lib/agents/finalization.ts) · [operational-disposition.ts](../../web/lib/gc/operational-disposition.ts) · [qualification.ts](../../web/lib/tasks/qualification.ts) · [project-placement.ts](../../web/lib/execution-host/project-placement.ts)
