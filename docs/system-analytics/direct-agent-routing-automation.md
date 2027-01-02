# Direct agent routing and automatic launch

**Status:** Implemented ([ADR-255](../decisions/adr-255.md); P4, P5, and P10 complete). The [traceability matrix](direct-agent-assignment-traceability.md) maps every `DAR-*` requirement and `EDGE-DAR-*` edge case to its enforcing tasks and primary tests.

## Purpose

Define how attached project agents advertise bounded routing guidance (`route_when`), how authorized project qualifiers discover eligible execution targets and publish verified routing decisions without overriding protected human choices, and how explicitly opt-in qualified automatic agent launches share project and pool capacity safely.

## Domain entities

- **Routing guidance** (`route_when`): optional bounded (`1..2000` chars) untrusted text on agent package definitions (requires package `compat.engine_min` of `3.19.0` or later) with an optional project-link override and explicit restore.
- **Execution target catalog** (`GET /api/v1/ext/projects/{slug}/task-targets`, MCP `task_target_list`): authorized projection of launchable Flows and eligible project agent links exposing only safe ID, label, guidance, permitted participation, and `linkRevision`.
- **Versioned qualification routing envelope** (`task_qualifications.routing`): strict union of existing Flow route, agent attachment route (`attachmentId`, `expectedLinkRevision` — never runner/model), or hold (`targetKind: "none"`), paired with the unchanged seven-check v1 assessment value schema. See [task qualification ERD](../db/task-qualification-domain.md).
- **One-use reassignment consent** (`tasks` / send-to-triage): session-authenticated consent bound to actor, task, `target_revision`, semantic input revision, and exact new triage round; spent or invalidated on first use or intervening edit.
- **Joint automatic launch gate** (`projects.taskQueueSettings.allowAgentAutoLaunch` + `agent_project_links.task_participation = 'automatic'`): explicit dual opt-in required alongside current ready assessment, permitted `launch_intent`, and fresh enqueue/arm before scheduler or external automatic admission.

## State machine

The diagram shows how an incoming task moves through qualification discovery, candidate staging, clean publication, manual vs joint automatic admission, and bounded pool drain.

```mermaid
stateDiagram-v2
    [*] --> Incoming : "task created or sent to triage"
    Incoming --> Qualifying : "active project qualifier run"
    Qualifying --> CandidateStaged : "202 candidate with route digest"
    CandidateStaged --> AppliedManual : "clean publication + unassigned or valid consent"
    CandidateStaged --> SuggestionOnly : "clean publication + protected explicit target"
    CandidateStaged --> HeldReview : "targetKind none, stale SHA, or dirty qualifier"
    AppliedManual --> ArmedAuto : "allowAgentAutoLaunch + link automatic + arm"
    AppliedManual --> ManualReady : "project or link manual-only"
    ArmedAuto --> AdmittedC2 : "pool-scoped C2 claim within maxInFlightAuto"
    ArmedAuto --> DisarmedStale : "SHA, target, link, or grant drift"
```

## Process flows

The diagram shows the P4 routing publication and P5 joint automatic launch drain across the qualifier, Web qualification/triage services, PostgreSQL, and pool-scoped scheduler.

```mermaid
sequenceDiagram
    participant Q as Project qualifier
    participant W as Web triage and queue
    participant D as PostgreSQL
    participant S as Pool scheduler
    Q->>W: GET task-targets (exact tasks:triage + active qualifier check)
    W-->>Q: Launchable Flows and eligible agent links (safe DTO)
    Q->>W: Submit qualification candidate (agent attachmentId, no runnerId)
    W->>D: Validate routing JSON, link project, and revisions (202 staged)
    Q->>W: Clean operational finalization with confirmed qualification ref
    W->>D: Lock task, verify consent/protection, apply target once
    opt Joint auto-launch enabled and armed
        S->>D: Pool-scoped C2 claim checking maxInFlightAuto and link cap
        D-->>S: Bind primary Run with queue_admitted_at (not launch_mode=auto)
    end
```

### Automatic admission, cancellation receipts, and claim fencing (Implemented)

- **Qualifier token & routing authority:** Structured `routing` submissions and replays require exact `tasks:triage` plus active project authority; an agent token must actively qualify the specific task, and publication rechecks the locked credential. An applied route requires the accepted qualification's `triage_set` activity to record `routingApplication.outcome = applied` and the live target to match its published revision; a later manual assignment to the same destination leaves the original proposal stale.
- **Opt-out serialization:** Publication and project opt-out lock the project before updating tasks. Disabling automatic participation clears waiting and retrying agent arms, and re-enabling requires fresh authorization (a later triage verdict may arm an already qualified, matching Flow). At first dispatch, project and link opt-outs serialize with the dispatch receipt so an opt-out committing first prevents the agent from starting.
- **Cancellation receipts & arm identity:** V1 and V2 consume one durable request identity per accepted automatic attempt, and cancelling automatic primary work before dispatch consumes the matching qualification, target revision, and arm. Both the scheduler and token callers consult the retained cancellation receipt even if the caller changes request keys or a helper advances the attempt count; C2 skips consumed work and moves to the next eligible task. Cancellation preserves the reviewed task revision for atomic replacement; a token replacement requires an unused arm or retiring the current automatic primary in that transaction, and a helper cannot become a primary through replacement.
- **Millisecond arm advancement & claim generation:** A later explicit Flow enqueue advances `launch_armed_at` at millisecond precision, giving the scheduler a fresh request identity even before the first claim; historical keys without an arm suffix remain replayable, and C2 counts them only when they belong to the current arm (a new target revision or qualification also remains eligible). Replacing or clearing an arm retires its outstanding C2 claim in the same task update, and a worker accepting outside the scheduler lock rechecks claim generation, timestamp, arm, and target under the task lock so a superseded worker cannot consume a new arm or clear a replacement claim.

## Expectations

- **DAR-01:** Agent package definitions and Studio's `frontmatter-artifact-editor.tsx` preserve optional bounded `route_when` (`1..2000` chars) with the required `compat.engine_min` floor enforced across `assertPackageOperationalContracts` (including explicit and omitted agent kinds), `agents/registry.ts`, `packages/manifest.ts`, and project link override/restore flows.
- **DAR-02:** `GET /api/v1/ext/projects/{slug}/task-targets` and MCP `task_target_list` require exact `tasks:triage` plus current project authority (and active project-bound qualifier run verification for `agent` tokens) and return only launchable Flows and eligible attachments with safe ID, label, guidance, participation, and revision; structured `routing` submissions and replays enforce the same exact grant and qualifier binding.
- **DAR-03:** Qualification writes validate the strict routing union and same-project link on `INSERT` while keeping `task_qualifications` content immutable and separating semantic input revision from assignment revision; clean operational publication atomically applies the target (consuming matching one-use session consent when reassigning) or records why it remained a suggestion, rejecting agent `runnerId`/model injection. V2 requires a lowercase SHA-256 route digest and boolean enqueue. Agent routes require a positive 32-bit link revision. A hold cannot enqueue.
- **DAR-04:** Browser UI, external REST, and stdio/Streamable HTTP MCP surfaces (`task_get`, qualification controls, incoming requests) consistently expose task/target revisions and proposed vs applied targets (matching `triage_set` `routingApplication.outcome = applied` against the live target revision) without leaking hidden counts or expanding `librarian/toolset.ts` or default agent grants.
- **DAR-05:** The updated `core` package triager discovers targets via `task_target_list`, restricts runner selection to Flows, emits one confirmed qualification reference without invoking launch tools, and passes `operational-core.integration.test.ts` alongside the previous pinned operational core release.
- **DAR-06:** Automatic direct-agent launch requires all five conditions jointly: `taskQueueSettings.allowAgentAutoLaunch === true` (default `false`), enabled attachment with `task_participation === 'automatic'`, current accepted `ready` assessment, permitted task `launch_intent`, and explicit enqueue/arm — never inferring permission from `edgeDrain`, legacy settings, or advisory `triageConfidence`, and serializing project/link opt-outs with publication and first dispatch.
- **DAR-07:** Local, pending-source, scheduler, and PAT/MCP automatic roots derive agent execution strictly from the stored attachment using a qualification/attempt request key versioned with `target_revision`, rechecking SHA, branch, revisions, trust, pause, holds, clarifications, and blocking relations before dispatch while enforcing consumed cancellation receipts and fenced C2 claim-generation checks.
- **DAR-08:** Pool-scoped C2 selection (`scheduler/c2-eligibility.ts`), `countOutstandingC2Claims`, `promotion-candidates.ts`, `promotion-dispatch.ts`, and `post-commit-cleanup.ts` wake the matching pool, count qualified direct-agent work toward shared `maxInFlightAuto` while keeping the Flow-only manual reserve scoped to Flow pool, apply `resolveEdgeDrain` in production, and stamp `queue_admitted_at` without setting `runs.launch_mode = 'auto'`.
- **DAR-09:** Board, Work, and Task Launch Controls surface actionable “Assigned · manual start”, automatic, paused, stale, and capacity blocker states in EN/RU while emitting no spurious comments or duplicate activity. An attachment revision change or spent attempt removes automatic queue status. The project attention stream wakes readers on each new link revision, including edits made before reservation. One-time scheduling is Flow-only. Dispatch skips a task reassigned to an agent.
- **DAR-10:** The reference `project-team` package documents and exercises manual and dual-stem (`developer` vs `developer-complex`) routing variants against the supported engine floor with zero mandatory webhooks, schedules, or Flows.

## Edge cases

- **EDGE-DAR-01:** An ordinary project agent holding default `tasks:triage` scope without an active project-bound qualifier Run is refused `403 UNAUTHORIZED` (`qualifier_token_required`) on `GET /api/v1/ext/projects/{slug}/task-targets` and `task_target_list`, and cannot read or inject routing targets. (`UNAUTHORIZED`)
- **EDGE-DAR-02:** The browser must prove same origin. Publication rechecks the actor’s project write grant under lock. Only a verified nonblocking clarification by the same qualifier Run in the same round can advance consent to the next input revision. One-use reassignment consent granted via session `send-to-triage` is strictly bound to actor, task, target/input revisions, and triage round; a repeated submission, spent consent, stale qualifier, or human edit during triage cannot rearm consent or overwrite a protected explicit target. (`CONFLICT`, `PRECONDITION`) Replay compares the immutable original input revision even after an answer advances consent. Requeue and external verdicts reject terminal tasks and active primary ownership. Saving an unchanged agent with a different delivery mode also revokes consent. Publishing a matching round retires its consent even when a task reservation prevents applying a hold, the same target or a new route.
- **EDGE-DAR-03:** Delayed `clearC2Claim` or `reconcile/orphan-and-session-reap.ts` cleanup compares claim generation and arm/target identity before clearing so an expired cleanup can never erase a newer replacement claim for the same task ID, and a parked automatic Run resuming at full `maxInFlightAuto` excludes its own active debit to avoid deadlock. Terminal refusal atomically checks the claim generation, claim timestamp (or absence), arm, target identity and revision, qualification, attempt and unspent request key before clearing the claim, flagging the task and posting a system comment. A stale worker leaves all three untouched. (`CONFLICT`)

## Linked artifacts

- [ADR-255](../decisions/adr-255.md) · [ADR-112](../decisions/adr-112.md) · [ADR-121](../decisions/adr-121.md) · [ADR-198](../decisions/adr-198.md) · [ADR-200](../decisions/adr-200.md)
- [Traceability matrix](direct-agent-assignment-traceability.md) · [Implementation plan](../../.ai-factory/plans/feature-direct-task-assignment-to-project-agents.md)
- [Direct task assignment](direct-task-assignment.md) · [Triage](triage.md) · [Task qualification](task-qualification.md) · [Task queue](task-queue.md) · [Scheduler](scheduler.md) · [Execution policy](execution-policy.md)
- [Task qualification ERD](../db/task-qualification-domain.md) · [Projects ERD](../db/projects-domain.md) · [Scheduler ERD](../db/scheduler-domain.md)
- [Web OpenAPI](../api/web.openapi.yaml) · [External Operations OpenAPI](../api/external/operations.openapi.yaml)
