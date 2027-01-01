# Task launch admission

The [Stage D extension](execution-host-placement.md) defines the outbound execution-host contract.

## Purpose

**Implemented — ADR-200.** Own explicit execution authority for a task revision, separately from its qualification assessment. Qualification remains the automatic root decision; a session-authenticated human Launch is a one-shot manual decision. [Persistence](../db/task-launch-domain.md) defines storage; qualification value/publication remains owned by [task qualification](task-qualification.md). Validation is local; the active implementation plan records outstanding combined qualification. This status does not imply a production upgrade.

## Domain entities

- Task semantic input, settings resolution and optimistic task revision.
- Immutable launch intent, principal, admission basis and request digest.
- Ordinary task reservation, fenced preparation lease and write-once run binding.
- First-dispatch commitment, execution input snapshot and successor lineage.
- Existing assessment, execution parent, scheduler slot and Flow gates.

Delivery targets are explicitly discriminated: `flow` freezes Flow/package revision and runner slots; task-bound `code_delivery` agents freeze the agent ID, validated definition digest/package identity and runner slots. Operational agents use their existing preparation contract and never borrow task-delivery admission. Agent targets use null Flow IDs in the shared receipt, plus their real agent ID; they never fabricate a Flow identity. Existing agent-launch endpoints construct the same server admission request from their authenticated principal and path target. The task-launch endpoint accepts the explicit Flow or agent target; a Flow-driving agent retains its agent identity while the server derives its declared Flow.

A Flow uses a worktree and immutable base commit. An agent freezes its declared/effective workspace axis. A manual `workspace=none` agent may have a null base commit; admitting it must not introduce a Git prerequisite or invent a SHA. Repository-backed targets retain their existing commit and isolation checks, and automatic roots retain accepted qualification evidence even when their agent needs no repository workspace.

## State machine

Intent lifecycle is independent of existing run status. A bound held intent retains its run identity.

```mermaid
stateDiagram-v2
  [*] --> queued: Authorized immutable acceptance
  queued --> preparing: Fenced worker claim
  preparing --> queued: Retryable failure
  preparing --> run_bound: Atomic run binding
  queued --> held: Changed or revoked
  preparing --> held: Changed or revoked
  run_bound --> held: Before dispatch commitment only
  held --> queued: Explicit retry of same valid request
  queued --> cancelled: Cancel before commitment
  preparing --> cancelled: Cancel before commitment
  held --> cancelled: Cancel or atomic replace
  run_bound --> cancelled: Cancel before commitment
  preparing --> failed: Proven preparation failure
  queued --> held: Retry budget exhausted
  run_bound --> settled: Run terminal transaction
  settled --> run_bound: Same Crashed run recovery only
```

## Process flows

**Implemented under [ADR-253](../decisions/adr-253.md) (`ISO-04`, `EDGE-ISO-14`; `EDGE-ISO-21` remains `Planned` under reopened `T34`).** Freeze [isolation decisions](../db/execution-isolation.md#postgresql-policy-and-admission) by admission slot. Bind the source-pending request to the original revisions and grant definitions. Compare them again on promotion before creating a Run. Accepted retries keep their original owner.

Acceptance persists authority before a worker performs Git/host effects.

```mermaid
sequenceDiagram
  participant U as User or automated principal
  participant A as Admission service
  participant D as PostgreSQL
  participant W as Existing scheduler and recovery sweep
  U->>A: Explicit operation, key, expected revision and selections
  A->>D: Lock, authorize, compare payload and reserve task
  D-->>U: Immutable intent receipt
  A-->>W: After-commit wake
  W->>D: Claim exact intent with lease and capacity fence
  W->>W: Prepare owned workspace outside DB transaction
  W->>D: Bind run and transfer reservation atomically
  W->>D: Revalidate request and commit first dispatch
  W->>W: Execute frozen input through normal Flow gates
```

For an incoming task, **Add to backlog** records the editor’s decision for the
current input revision. **Launch Flow** opens the existing manual launch dialog
even when the task has no assigned Flow or the qualifier requested more information.
The operator selects a Flow and uses the resolved settings or edits them before
launch. A prior backlog decision is optional for manual execution. Automation
continues to require its own current qualification and authority.

### Authority matrix

| Operation                    | Admission                                                                                                       | Lifetime                                                         |
| ---------------------------- | --------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------- |
| Configuration save           | Current edit permission                                                                                         | No run, manual grant or new auto arm.                            |
| Human Launch                 | Active session, live project `launchRun`, required policy grants                                                | One immutable request and bound run; no assessment writes.       |
| Bearer/API/MCP root    | Current accepted `ready`, exact semantic input/evidence SHA and live principal scope | One request; legacy task mode is not an exception.               |
| Agent-created child          | Current parent admission, plan revision, relation and child digest                                              | Parent execution only; never C2 or transferable human authority. |
| Same-run resume/rework       | Original run admission/input, current continuation permissions and technical fences                             | Existing run only.                                               |
| Successor retry              | Fresh explicit human intent or current automatic admission and retry policy                                     | New linked intent/run.                                           |

Only the interactive session boundary constructs a manual principal. Body `manual`, actor, trigger source, arbitrary intent ID, PAT owner or Librarian owner does not prove a human decision. External callers use automatic/parent admission; no transferable approval capability is introduced.

The authenticated service boundary owns the admission decision. Database writer
capability settings fence incompatible binaries; they do not authenticate a human
or grant launch permission. SQL protects immutable receipts, compatible historical
V1 occupancy/continuation, current V2 binding and derived-child scope. Historical
V1-shaped rows remain supported by the upgrade contract; new product/API
allocations use the closed, branded service entrypoints. No client field or direct
actor ID can select the historical compatibility path.

### Server-owned launch sources and capacity

Admission basis and mechanical trigger are independent. A session Launch can
retain a cron-created agent's exact configuration without turning the cron actor
into a human decision. Each server producer constructs an opaque capability from
its stored operation; request JSON cannot select a source or provide authority.
Restart validation reconstructs that source through a closed registry.

| Source                                                           | Durable operation identity and additional authority                                                                            | Capacity policy                                                                                                                           |
| ---------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------- |
| Qualified task drain                                             | The scheduler keys a qualified automatic launch by `qualification:<id>:target:<targetRevision>:attempt:<attemptNumber>:arm:<epochMilliseconds>`. [Automatic routing](direct-agent-routing-automation.md) defines replay, direct-agent opt-in, attachment-derived runner selection and synchronous pre-`pending_source` readiness checks. | Global pool cap (`flow` or `agent`), Flow-only manual reserve, shared Flow+Agent per-project `maxInFlightAuto` (stamping `queue_admitted_at` without setting `runs.launch_mode='auto'`), and per-attachment concurrency cap |
| Scheduler job, recurring run schedule, one-time scheduled launch | Stored job attempt or schedule fire; source revision/policy; original fixed allocation where present                           | Existing global delivery cap and source limits; these explicit scheduled operations do not consume the task-drain reserve/share allowance |
| Evaluation participant                                           | Stored study/batch/item and pinned recipe, runner and form inputs                                                              | Global delivery cap and evaluation limits; current qualification is still required for a task-bound new root                              |
| Agent trigger                                                    | Current registered definition, attachment, declared mechanical trigger and durable trigger reservation where required          | Global pool cap and the agent's technical/workspace protections                                                                           |
| Ralph retry                                                      | Exact failed source run, snapshotted retry policy, bounded attempt and fresh current assessment                                | Global delivery cap; fresh retry intent, never the source run's manual grant                                                              |
| Human budget restart or agent retry                              | Current interactive principal plus the stored HITL/retry operation and displayed request witness                               | Fresh ordinary manual intent; original grant is not reused                                                                                |
| Delegated task or as-plan child                                  | Admitted parent, exact child proof/input/relation and current plan target; bound token authority where applicable              | Global pool cap and parent fanout/depth/tree budget                                                                                       |
| Consensus draft                                                  | V3 derived receipt for one pinned parent node attempt, round and participant                                                   | Agent pool cap; parent/attempt/child authority is checked again for each new create or prompt command                                     |
| Taskless Flow-driving agent carrier                              | Only the private creator of one fresh generated carrier Task; immutable input witness, exact agent metadata and one allocation | Existing Flow execution limits; this finite procedure does not waive qualification for an incoming Task or future carrier revision        |

One-time scheduled task fires use versioned placement when the project has Auto
or an enrolled default host. The live claim and reservation authorize one
ordinary request keyed by the fixed schedule reservation. Its private witness
freezes the schedule revision, reservation and original claim fence. After a
worker restart, source reconciliation validates that witness against the stored
schedule and requires current qualification for the verified commit. Taking a
slot preserves the reserved Run ID, attempt number and branch. Addressed
preparation lets the selected supervisor allocate the physical workspace. A
recovery worker rejoins the pending request and keeps the same Run identity.

A queued child does not consume a live parent fanout slot. Active child Runs and
preparing, unbound child intents consume that slot exactly once under the shared
parent lock. Binding excludes the current intent's own reservation. Exhaustion
leaves the accepted request queued with `launch_parent_capacity_wait`, without
allocating an attempt, touching Git or consuming the preparation failure budget.
The total tree budget also counts authorized proof-owned carrier Tasks that have
no Run yet; binding their Run replaces that logical count rather than adding it
again. Child completion releases live capacity, while spent tree budget remains.

A writable shared agent child freezes the root ID, existing workspace ID (or
its absence), seed commit, branch and target. Its preparation identity uses the
actual shared root path/resource while runtime overlays remain per Run. A
later-created workspace may be adopted only if its root, seed, branch and target
match that witness. The seed remains immutable; the operational baseline records
the current shared HEAD and contents at the admitted turn. Reuse does not require
an untouched seed checkout, and child cleanup never deletes a borrowed root tree.

A taskless carrier stores its input in the V1 receipt's bounded `carrier` witness;
its Task's qualification policy remains unchanged. First dispatch rejects an
edited carrier or changed agent configuration, and later graph reads use the
frozen witness. Existing V1 history is not rewritten. A V3 consensus draft uses
the original parent's frozen input, including while the parent is parked waiting
for children; it does not create a new ordinary task reservation or authorize a
future task revision. SQL guards prevent receipt reclassification after creation.

### Request and mutation rules

- Deterministic strict Flow enforcement is checked in board and agent/facade previews and in acceptance against each compiled node's actual resolved session runner. A refusal accepts no intent and creates no Run, workspace or model command. Its bounded diagnostic is `flow_settings_enforcement_refused` with `nodeId`, `capabilityClass`, `capabilityAgent`, `declared=strict` and `capability=instructed|unsupported`; raw errors and source contents are excluded. The board `/api/runs/launch-options` preview returns 200 with a nullable `enforcementRefusal` and disables both ordinary and concurrent launch for that selection. The canonical agent/facade `/api/task-launch-intents/options` preview returns the typed refusal instead of a successful settings snapshot. The UI names the node, translates the capability class and explains how to correct the Flow or runner. A change after preview is refused again at acceptance with the same typed diagnostic. Dispatch retains its static and dynamic evidence checks. This reuses [Flow settings enforcement](flow-settings.md); it adds no assessment, admission bypass or persistence field.
- Task-launch, hold-resolution, assessment, retry/recovery and fresh-agent-launch HTTP actions require the exact serialized canonical Origin and refuse `Sec-Fetch-Site: cross-site`. A nonempty server-configured `AUTH_URL` supplies the HTTP(S) origin; an Auth.js base path is preserved as configuration but is not part of the origin. Otherwise the actual HTTP Host and request protocol supply the authority, independently of Next's internal bind hostname. Framework requests without Host retain their URL authority. Any present malformed Host refuses even with configured authority; malformed nonempty `AUTH_URL` produces a static configuration diagnostic. Credentials, query and fragment are invalid configuration. Empty `AUTH_URL` is unset. Forwarded headers grant no origin authority. Client Origin values containing paths, credentials, query, fragments or noncanonical serialization refuse before admission.
- Acceptance snapshots task title/prompt, statement/source identity and relevant clarifications; semantic/settings digest versions; resolved Flow/package revision or agent definition identity, runner slots/model/profile/capabilities, base commit/target, delivery/execution/promotion policy. Runner provenance excludes environment and provider credential values; a private configuration digest binds the server-resolved executable profile, which must still match at dispatch. No credential values enter the intent receipt. `tasks.revision` guards acceptance, while semantic/settings digests govern dispatch freshness.
- Same principal/project/operation/key and identical canonical payload returns the original receipt after current access checks. A changed payload under the key conflicts without mutation. Different keys compete under one ordinary task reservation; losing manual settings are not silently replaced by automatic work. Existing nonterminal v1 delivery runs participate in that fence too.
  A scoped `409 launch_already_reserved` includes `details.existing` with nullable
  `intentId`/`runId` and the existing `manual|automatic|execution_child|historical`
  basis. It reports the earlier work; it does not acknowledge the losing request.
  Historical admission is never relabeled as a human decision. These selectors
  expose no input or principal credentials and grant no additional access.
- Description, blocking clarification or selected execution-setting changes before commitment hold the old request. Atomic replace cancels it and accepts a newly authorized successor. Priority/comments or assessment-pointer-only changes do not invalidate a manual request. A concurrently published assessment retains routing as a proposal if applying it would overwrite pending manual selections.
- Mutable defaults cannot change the accepted resolution. Manual base movement retains the selected immutable commit; automatic launch additionally rechecks current evidence SHA. Disabled/untrusted/incompatible/unavailable resources refuse or hold under typed reasons; no silent runner/Flow substitution.
- `triageStatus=flagged` with `triageFlagOrigin=qualification`, and absent/stale/negative/source-failed assessments, are advisory to manual Launch. Explicit, dispatch-failure and unknown-origin flags remain holds until an authorized fresh resolution; historical missing origin is unknown. `queuePaused`, actual relation/clarification blockers and technical gates retain their effect. Explicit unpause remains required. Launch never clears findings or sets auto intent.
  Every manual preview passes the stored flag origin and queue-pause state to the
  shared classifier; omitting either field cannot redefine the admission policy.
- An explicit manual Run again retains the existing ability to relaunch a completed or abandoned task when its previous execution is retryable. Automatic admission still refuses terminal tasks, and archived projects remain unavailable. This decision never removes pause, independent hold, relation, clarification or active-execution protections.
- Before-commit cancel/replacement races use run/assignment/intent/task fences; an execution commitment winner causes 409. Bound never-dispatched cancellation uses existing terminal owner and owned cleanup. Post-commit stopping uses existing Stop.
- Terminal settlement frees the reservation. Same-run `Crashed` recovery may reacquire it only if no newer ordinary owner exists and original input is recoverable. Done/Failed/Abandoned do not gain a resume path. A new successor needs new authority.

### Queue, effects and recovery

Accepted capability imports are materialized from a private per-preparation
capture. Its whole-bundle digest must match the accepted content digest before
artifact copying; copying consumes the validated capture rather than mutable
installed paths. Internal relative links retain their text. The run's workspace
skill projection keeps each captured bundle's `skills/` and `agents/` layout so
packaged instructions can still resolve their companions after cleanup. Each hop
of a delivered link must stay in the retained trees, including intermediate
directories and symlinks. Absolute, escaping, or omitted-component paths refuse
before delivery. The private capture is
removed before sealing the checkout receipt; a removal failure is actionable and does not roll
back a checkout or Run. An interrupted materializing phase remains fail-closed
and follows the existing owned disposition process.

A Flow's own installation is frozen separately: the preview token includes its
whole-directory content identity as well as immutable revision metadata. A change
between preview and acceptance requires a fresh decision; a change after
acceptance refuses preparation. The preparation owner validates a private
`accepted-flow` capture before binding. CLI actions, forms and result schemas read
that same capture on execution and recovery. They never switch back to a mutable
installation after the Run starts. The witness binds intent, run, preparation
incarnation and settings digest. Closed preparations that never bound a Run remove
only a verified owned capture; a bound Run retains its assets for its existing
lifecycle owner. Partial or changed captures remain fail-closed for diagnosis.

For a materialized Flow Run with a versioned package inventory, the first
dispatch compares the Run's capability snapshot with the accepted intent and
verifies the checkout receipt. A later package attachment or adoption applies
to future launches. The original package grant, independent project capability
records, MCP bindings and standalone import trust remain current-authority
checks. An older intent without the bound authority digest uses its original
full catalog and content checks.

Task-launch digest and capture readers normalize filesystem failures to typed
preconditions: `launch_flow_assets_changed`, `launch_capabilities_changed` or
`launch_agent_package_changed`. The pinned/captured agent-definition reader uses
`launch_agent_definition_changed`. When these errors reach a preview or
acceptance boundary, the shared HTTP projection returns `409 PRECONDITION` with
the safe reason; filesystem paths, contents and native error text are excluded.
Refusal before acceptance creates no intent or Run. After acceptance, these
readers also refuse preparation or reconstruction without substituting mutable
installation bytes or issuing model commands for that operation. Their original
I/O cause remains attached internally. Capture error normalization encloses
capture I/O only; a materialization callback's own domain or execution failure
stays exact.

Package updates that create or advance a shared cut are explicit setup operations
before Launch. The setup action applies the existing reviewed package operation,
then reloads the displayed immutable Flow revision and settings token. Acceptance
supports keeping the displayed cut or a read-only `try_once` selection of an
existing immutable installation; it never freezes a fictitious not-yet-created
cut. A compatibility launch requesting adopt/cut-and-adopt returns an actionable
`launch_setup_required` refusal. Ambient Brain inclusion is frozen as the selected
boolean/null; consumption-time memory contents retain their existing contract.

Intentional concurrent relaunch uses a separate interactive operation and
reservation lane. It requires the same active-session and project/policy grants,
plus the existing explicit relaunch eligibility. An ordinary Launch, token flag,
or repeated click cannot select that lane. It changes duplicate policy only;
capacity, technical gates and immutable execution input remain mandatory.
A concurrent primary Flow receives a new numbered attempt at binding.
Both launch protocols include it in current-attempt selection. Earlier
attempts can finish independently but cannot resolve the newer attempt.

A held intent reserves the task without consuming an execution slot. Counters
include token-owned preparation reservations exactly once until Run handoff.
Existing root, child and pool limits remain enforced.

Accepted requests use live task priority and immutable acceptance time.
Manual and source-owned requests join C1. Automatic task drain in both pools
joins C2 and keeps its reserve, project share, retry and qualification checks.
An explicit `serverExecution` source retains its own policy. The
[task queue](task-queue.md) owns pause, priority and idle continuation rules.
Capacity and origin quota eligibility are applied before the bounded candidate
page; an ineligible automatic prefix cannot hide manual headroom. An expired
preparation reservation remains eligible for reconciliation even when the pool
is full, so it can be recovered or released. Temporary host/runner/repository
contention advances the request's due time without spending a genuine failure
attempt. Already bound, undispatched work may release capacity back to `queued`
with `launch_capacity_wait`; it keeps its exact Run/workspace and reuses their
verified materialization when admitted again.

Explicit Send to triage opts a legacy task into `required` qualification for its
next assessment; it does not rewrite earlier runs or assessments. After successful
qualifier publication commits, finalization persists the selected automatic intent
before waking the shared delivery scheduler. The existing automatic tick recovers
missed publication wakes through that same constructor. A pending manual intent
in either reservation lane keeps its selection: publication retains the full routing
proposal and records `routingApplication` in `task_activity.triage_set` as `applied`,
`not_applied_active_launch` or `not_applied_independent_hold` with safe proposal IDs.

`launch-dispatch` is currently a bounded reconciler invoked after acceptance, by
slot-free dispatch and existing `system_sweep`. Index `(state,due_at,id)`, keyset
progress and classified retry attempts prevent poison/held rows starving later
work. Capacity and host-pressure waits do not consume genuine failure budget or
prove task failure.

Commit intent/snapshot/audit/outbox together. Git/host effects occur outside SQL transactions. Bind run, intent link, task status and slot handoff atomically. Persist the first-dispatch commitment under current ownership before executable effects; an earlier edit holds, a later edit affects future requests. Unknown create/prompt effects join existing command receipts instead of redispatching. Every execution reader, including restart and terminal delivery, reads frozen input/settings.

### Durable launch worker (Implemented)

Local qualification covers real PostgreSQL/Git dispatch, production-worker
restart, the combined controlled-provider browser lane and complete Web suites.
The [qualification record](../../.ai-factory/plans/codex-manual-launch-triager-reliability.md#execution-evidence)
binds exact source, results and cleanup. This does not establish hosted,
live-provider or production acceptance.

The existing `web/lib/workers/runtime.ts` composition includes a mandatory fourth
worker, `taskLaunch`, with two named service slots: one `flow` and one `agent`.
These are dispatch concurrency slots, not extra execution capacity. Startup,
duplicate-start protection, health and quiesce use the existing durable-worker
lifecycle; no environment flag permits partial activation. The four-worker health
map reports each handle's health or a stopped slot; boot composition failures
remain visible through the existing isolated-step logger. The existing
`Record<string, DurableWorkerState>` observation surface accepts the additional
worker name without a public grant or strict DTO change.

Each pool reconciles durable `queued` intents whose `due_at` has arrived,
`preparing` intents whose preparation lease has expired, and due `run_bound`
intents without `dispatch_committed_at`. Eligibility and remaining wait duration
come from PostgreSQL `clock_timestamp()`. Held, cancelled, settled and committed
requests are not new dispatch candidates. A bound Agent already Running is
excluded from this deadline scan while its Agent owner completes first dispatch.
Existing due/lease columns and `task_launch_intents_recovery_idx(state,due_at,id)`
suffice; no migration or
second queue is introduced.

An exact `CONFLICT/delegation_execution_busy` is a transient execution-writer
deferral, including scheduler/direct preparation claims, child binding and first
dispatch. It retains the accepted intent, reserved Run and preparation identity,
does not consume a failure attempt or request cleanup, and schedules the existing
queued/bound path one second later. An agent that meets contention after
materialization releases its physical preparation owner before yielding; the
existing no-generation continuation worker resumes that same Running Run before
any create/prompt command. Terminal ancestry and stale qualification remain
permanent refusals. Current-authority checks run again on re-entry.

A wake requests fair service of its pool through
`promoteNextPending({db,pool})`; an intent ID in a notification is only a hint,
never authority to select or claim that request. The shared scheduler retains
priority/FIFO and source eligibility, then maps its `task_intent` decision to
`driveClaimedTaskLaunchIntent` and its `task_bound` decision to
`dispatchBoundTaskLaunchIntent`. These retain the existing preparation/dispatch
claims, actor/source revalidation, cap/reserve accounting, failure budget and
fencing. A blocked candidate cannot monopolize a bounded page or prevent the
other pool from progressing.

Committed launch changes and slot/availability wakes are advisory. Each slot
reconciles at startup and after its next database deadline even if a wake is
lost, emitted by another process or arrives before waiting. Waiting uses the
continuation workers' abortable `runEventWakeBus.waitForProjection` convention,
with a one-second maximum reconciliation wait and at most 25 scheduler services
per drain pass. Without a future deadline the pool waits up to the full
second for a wake. Only a known deadline can shorten that interval to as little
as one millisecond. A full pass without durable progress waits before resetting
its scan so that already-due but ineligible work cannot create a tight loop. There is no `setInterval`, client polling or filesystem
polling. HTTP `after` callbacks and the existing 60-second scheduler and host
reconciliation backstops remain useful but are not required for this worker's
progress.

Stop prevents new scheduler claims, aborts idle waits and awaits active shared
dispatch before the existing database drain. It does not independently release
or steal a preparation/dispatch lease; the shared owner completes or surfaces
its own failure. Repeated stop joins the same shutdown operation. Start/stop,
pool, service failure and safe intent/run correlation are structured diagnostics;
ordinary no-work/capacity waits do not degrade health or fail a task.

### Successor and continuation lineage

`relaunchOfRunId` is a scoped lineage selector for a fresh launch, never a grant
or a request to resume a different revision. Acceptance captures the current task
input and new selected settings under fresh manual authority or current automatic
qualification. The source must be a Flow or non-operational standalone agent run
of the same project/task and satisfy
the existing ordinary or explicitly concurrent relaunch policy. Its immutable
`relaunchSource` settings retain the observed Flow revision, known package install,
driving agent, scheduled request and live evaluation lineage. Unknown historical
package identity stays null; this does not reconstruct archived packages.
Evaluation replicate ordinal remains a binding-time allocation through the
existing participant deriver. Live study identity, source removal and policy drift
after acceptance hold the request instead of silently dropping its forced hold.
A study already decided/archived when a fresh request is accepted retains the
existing plain-run policy.

Budget restart is a new successor, not same-run recovery. A read-only,
project-scoped preview shows the current task input and selected settings before
its exceptional destructive decision (the previous run will be terminalized).
The response carries that exact canonical launch request and an opaque principal
constructed by the active-session boundary. Actor attribution alone never grants
manual admission. The existing staged HITL response durably retains the request;
re-drive uses the same request and operation key. Drift detected in preflight
refuses before checkpoint. Drift during checkpoint refuses the new execution and
rolls back SQL terminalization; the already-checkpointed source remains paused.
The failed staged claim exposes a fresh preview and explicit new decision, plus
the existing budget Raise/Stop paths; it never silently refreshes the old request.
Terminalizing the source, settling
its old reservation and accepting its successor share one transaction under the
existing scheduler/reservation/run ownership locks. Acceptance may return an
intent with no run yet; it must never fabricate a run receipt. A historical
claimed restart without the required input witness needs a fresh explicit
Launch. Ordinary Raise/Park/Abandon and same-run HITL continuation keep their
existing contracts.

Same-run `Crashed` recovery is a continuation of the original frozen execution.
The recovery owner locks scheduler capacity, the task reservation, run/assignment,
then intent/task in the existing order and rechecks current recovery permission.
It prepares reservation reacquisition without publishing it until recovery can
commit `Crashed` to `Pending` or `Running`; workspace-busy/discard-only refusal
leaves the settled intent untouched. A newer ordinary owner refuses recovery.
The original first-dispatch receipt and epoch remain immutable evidence while
every actual new driver/session effect is fenced by its current assignment epoch.
Changed task text is future work and cannot replace the resumed prompt. A missing
original dispatch/input witness cannot be repaired by writing a timestamp or
fabricating a successful assessment. Done/Failed/Abandoned gain no same-run resume
path; their successor requires fresh authority.

### Compatibility and external surface

New intent APIs return a versioned receipt with nullable runId and Location. Compatibility run APIs return an explicit JSON 202 union: an observed run receipt retains its required runId, while intent-only acceptance returns `accepted:true`, `code:launch_pending`, intentId and Location without inventing a Run. Web also includes location; external includes the observed intent state. A Web request accepting text/event-stream still receives this JSON union, with no synthetic progress. Pending 202 is a successful MCP result (`isError` absent/false). Idempotency-Key is mandatory for new launch mutations; absent keys refuse before writes. UI preserves the original key and request across disconnects. Transient 503 or lost acknowledgement does not establish whether acceptance committed; exact-key replay reconciles it. Existing attention ticks invalidate authorized intent state before a run exists; GET has no recovery side effects.

External acceptance commits its required token audit and any Librarian operation
receipt in the admission transaction. The new resource supports keys up to 256
characters, including Librarian requests; older external operation limits remain
unchanged. A reused admitted Librarian operation re-enters the same idempotent
admission service, so an interrupted preflight can recover and concurrent requests
converge on one intent. A completed operation reads its original intent under
current scoped launch and frozen-policy authority, without granting another
execution. Every successful replay returns the intent DTO, `Location` and
`Cache-Control: no-store`; a generic `202 admitted` is insufficient. Business
refusals retain their original operation result. Transient storage failures return
503 and retain the key for recovery; a lost commit acknowledgement can leave an
accepted intent, so clients replay the original key instead of assuming failure
means no work was accepted. Unknown non-database effects require reconciliation.

No historic assessment/run receipt is rewritten. Writer floor fences v2 and intent-owned legacy tasks. `taskAdmissionCheckedAt` alone is not evidence that execution started or inputs were frozen. Queued/checked-but-undispatched v1 requests lacking immutable evidence are held; a live session is not killed to repair metadata, but an unreconstructible later prompt/resume is refused. Explicit legacy qualification opt-in preserves old receipts and enables future automatic qualification.

## Browser runner drafts (Implemented)

| Input or event | Required result |
| --- | --- |
| Browser preview with a draft | Resolve the requested revision, slots and effective runners in the same configuration observation that produces the token. Return safe runner identities and readiness, with zero settings or execution writes. |
| Flow or package cut changes | Discard all one-run choices and request the new target using its configured runner. Keep runner and submit controls disabled until the new preview is available. The first launch after the change submits that preview's token without an earlier runner override. |
| Missing grant, invalid slot, incompatible runner or stale revision | Refuse at the validation or acceptance boundary. An unready known runner yields a blocked preview. The action path never admits an unresolved slot. |
| Ordinary, concurrent or replacement acceptance | Re-resolve under existing authority and acceptance fences. Store the exact selected revision and resolved runners in the V2 settings snapshot before waking the dispatcher. One-run choices never update the task runner or project remap. Existing Flow and branch writes still use task-edit authority. |
| Request drift or uncertain response | Reject drift before writes. Replay the exact request with the same key, or read its receipt. A different payload under the same key conflicts. |
| Scheduling or external API | These use their existing request shapes. The browser disables Schedule until one-run choices are removed. |

## Requested execution host Stage C (Implemented)

Operator-managed descriptors define which host IDs each project may use.
A project admin with `editSettings` reads and updates its default through
GET/PATCH `/api/projects/{slug}/settings/execution-host`. The request accepts
an eligible host ID or null to inherit the instance default. Authenticate and
authorize before parsing. GET returns a quoted ETag combining the project's
preference revision and eligibility revision. PATCH compares the exact
`If-Match` and current eligibility in its write transaction, then increments
the preference revision. Missing, malformed or stale revision returns
409 `CONFLICT` with `settings_revision_mismatch`. An ineligible ID returns
409 `PRECONDITION` with `host_ineligible`. Neither refusal updates settings.
The panel never receives peer URLs, host keys or transport credentials.

The project default API and independent task intent selection are implemented
for the single configured addressed supervisor. The manager calculates the
eligibility revision from eligible host IDs. Transient liveness leaves that
revision stable. The task and board options APIs accept `executionHostId`
and return `executionHostSelection` with requested and effective IDs,
provenance, and the eligibility revision. The settings token also binds the
project preference revision. First acceptance checks both revisions and
persists the selection in the intent and its settings digest. Replay checks
the original request digest under current read authority. Dispatch checks
current eligibility of the saved host. Direct project Flow launch checks the
stored preference and configured project eligibility. The board picker lists
the eligible display names with the default choice. Changing the host clears
the effective preview until the server returns a token for the new selection.

Both GET and draft POST previews authorize the viewer before reading installed
package files. Web captures delivery inputs before opening the read-only
settings transaction and checks their source fingerprint inside that snapshot.
A changed source invalidates the preview. Admission still locks the source
before accepting the intent. Web checks the viewer's current project grant in
a short separate transaction before disclosing any active launch for that
project and task.
Interactive admission sends that token with the requested host ID. Entering
the scheduling form returns to the default choice. Existing launch SSE shows
the requested host separately from the first persisted dispatch. The board
keeps the launch dialog open while the task changes columns. Closing it
returns keyboard focus to the original control or to the board after that
control leaves the page. The
administrator's host list identifies the active registration bound to the
configured stable key. A different registration does not satisfy the
selection, even if its row is healthy.

A shared Agent child inherits the ready root witness from its authorized
server source. The stored selection uses `sharedRoot` provenance. A requested
ID can equal the root owner, and a different ID fails with
`shared_root_host_conflict`. A root with no materialized addressed checkout
fails with `shared_root_host_unavailable`. Admission freezes the root row ID,
host, handle, generation, branch and base commit. Changes to those values
require a fresh decision.

An addressed Agent reserves preparation identity version 4 with the
selected host, resource incarnation and pinned revision. Its manager paths
are null. Migration 0395 keeps version 2 receipts readable and validates new
Agent dispatch receipts against the applied preparation, owning assignment,
child handle and materialization generation. For a shared child it also
checks the parent handle and generation in the retained preparation request.
The supervisor gives each Run its own handle even when two handles refer
to the same checkout. Per-Run input generations stay independent.
An unavailable addressed endpoint leaves the queued intent on its saved
identity with reason `launch_execution_host_unavailable`. The next eligible
attempt keeps the same request and preparation identity.

When the selected supervisor returns a terminal preparation refusal for the
current assignment, the worker holds the bound intent with the localized
`workspace_preparation_refused` reason. The Run and command keep their
original owner and the failed receipt. The worker cannot dispatch a child
under that intent.

For an addressed selection the Flow preview reads up to 100 branch names
from the approved source on that supervisor. The response exposes
`branchesNextCursor`, and the next preview accepts it as `branchCursor`.
The supervisor binds the cursor to its stable identity and repository ID.
The preview uses the project checkout only for legacy placement.

For a Flow pinned to an addressed supervisor, acceptance verifies the base
and delivery refs against that supervisor's approved Git source. A historical
base must be reachable from the advertised branch tip. The version 3
preparation identity records the Run, source commit and selected host with
null checkout paths. Migration 0385 checks the identity against the immutable
intent and verifies host, active assignment and workspace when the Run binds.
The host prepares that exact checkout. The scheduler waits for applied
preparation and materialization before first dispatch.

Task and Flow previews expose authorized choices. Bind the settings token
to the actor, project, task and target revision, current input/settings
digests, default preference revision, eligibility revision and effective host.
The server refuses a stale token with `launch_settings_changed` before any
write. Refresh the preview before retrying.
Check current `launchRun`, eligibility and source authority at acceptance and
again before dispatch.

Independent work resolves explicit selection, then project default, then
instance default. Shared children inherit the root's host and cannot override
it. A known offline/draining choice stays pinned and shows its typed wait
reason. An ineligible saved default is held for correction. Save the
requested ID, effective ID and provenance on first acceptance. Include an
explicit ID in the request digest. Exact replay under current read authority
uses the saved selection and receipt even if preview or defaults changed.
An accepted helper request remains replayable after attachment disablement.
A new submission must still pass the current eligibility checks.

For an older browser entry with a pending cancellation or replacement,
the client requests the original receipt with `roleForTaskId`. The authorized
status response identifies the matching ordinary request in
`X-Maister-Launch-Role`, even after the request terminates. Only the owning
dialog can retry the saved key and body. An unresolved role keeps retry
unavailable. A version conflict requires a new decision using the refreshed
version. Compatible edits are retained for the same request.

A different explicit ID under the same key returns 409. Launch, force,
concurrent and replacement flows use the same selection and preview rules.
Replacement uses a new intent key and requires quiescence of any prior owner.
Revocation before dispatch holds the intent. A live revoked assignment can
only reconcile or stop under its existing ownership and action authority.

The Stage D receipt keeps the original operation response available on replay.
Before first dispatch, replacing a source-verified intent cancels its existing
reservation and creates a new source-pending request in one transaction. The
historical request keeps its source witness, and its status links to the
successor. Accepted and bound status responses can include a bounded queue
reason for capacity, connectivity, repository access or readiness. The
addressed owner rechecks current host capacity before the first preparation
command is eligible for delivery.

The picker shows the source of the suggested default before submission, keeps
the saved choice while an intent is pending and exposes the actual host and
epoch after dispatch. Use existing SSE refresh for pending reasons and actual
placement. The intent read resolves the display name from the saved host ID.
It reports actual placement only from the exact assignment and epoch in the
Run's first-dispatch receipt, including after that assignment is released.
Keep a single keyboard focus path through the picker and Launch
dialog. Escape closes the open picker before the dialog. Cancel and submission
return focus to the launching control or its stable replacement. Expose
offline, stale preview and revoked permission reasons in EN/RU and announce
relevant changes without duplicating status messages. C-11 verifies settings
CAS and authority, stale refresh, exact replay, retained pins, shared-root
inheritance and the keyboard journey.

### External operation recovery (Designed)

All statement and publication writers must use the [shared reservation and edit order](../db/task-launch-domain.md). Bind the task revision and ordered manifest before admission. A missing required input places the launch on hold without publishing a partial prompt.

## Expectations

Before orchestrator rework rewinds or recreates a checkout, a short transaction
serializes on the parent, confirms no outstanding or unobserved child obligation
and retires that turn's delegation credential. Work accepted before this fence
parks the parent without a Git effect; later requests cannot use the retired
credential. Git stays outside SQL transactions, and the final ledger fence
still runs. Policy failure retains existing failure and cleanup semantics;
recovery repeats durable ownership without restoring retired authority.

- LA01/LA02: the trusted admission service and v2 insert guard admit one-shot manual work independently of assessment, without changing assessments or arming automation; qualification-admission and intent integration own the checks.
- LA03: automatic selector and dispatch guards require current accepted readiness and exact evidence, including legacy roots; scheduler integration covers opt-in, publication and competing manual routing.
- LA04/LA05: immutable snapshot guards and frozen reader paths preserve selected/executed input and settings across queue/edit/resume; queued-dispatch integration proves both edit orderings.
- LA06: request-key content comparison, task/run locks and partial unique reservation constraints prevent duplicates and silent substitution; real two-connection contenders prove winner/loser behavior.
- LA07: auth adapters derive principal/project/scope and recheck current permission on dispatch/replay; route integration includes permitted callers and forged/cross-project/revoked callers.
- LA08: retry/recover/parent proof services keep successor and continuation authority distinct; their integration suites assert exact original lineage/input.
- LA09: scheduler lock, origin-aware counters and indexed bounded recovery preserve capacity and progress; system-sweep integration includes held first-page work and slot release.
- LA10/LA11: shared readiness projection and optional evidence selectors expose accessible EN/RU manual action and complete structured findings without requiring user IDs/codes/SHAs; browser journeys verify the actual controls.
- LA12/LA14: unchanged technical and Flow gates remain on the action path; launch/gate and provider-boundary journeys prove PR settings without a qualification form.
- LA13: strict OpenAPI/MCP DTOs, explicit async resource and existing attention invalidation preserve truthful acceptance/status/cancel/replace/replay; real response and built stdio parity tests enforce the contract.
- DB01: versioned schema/writer guards and populated-upgrade integration preserve immutable v1 history and refuse malformed, foreign, duplicated or incompatible v2 writes.

## Edge cases

- Request/key/stateVersion changed: `CONFLICT`, no hidden update; held request includes actionable changed field categories.
- Revoked permission/project archived/independent blockers: existing `UNAUTHORIZED`/`PRECONDITION`; no launch grant from stored actor alone.
- Accepted work outlives response: retain receipt and recover through original key; no second run from browser retry.
- Before-model infrastructure failure: retain safe primary cause, not a negative assessment; operational completion/publication integrity remains independent.
- Unknown old input or physical ownership: explicit compatibility hold; never infer success from missing metadata.

## Linked artifacts

- [Stage D placement](execution-host-placement.md) defines the versioned request envelope. The original operation receipt remains replayable after promotion or cancellation. The authorized status resource reads the current state, and the predecessor protocol retains its existing frozen selection fields and digest.

- [ADR-200](../decisions/adr-200.md), [persistence](../db/task-launch-domain.md), [preparation](agent-preparation.md).
- [Web API](../api/web.openapi.yaml), [external API](../api/external/operations.openapi.yaml), [attention](../api/async/attention-stream.asyncapi.yaml).
- Execution plan: `.ai-factory/plans/codex-manual-launch-triager-reliability.md`; primary tests and RED/GREEN evidence are recorded there.

## Acceptance and queued-edit implementation boundary

The session adapter constructs an opaque interactive principal; accepting a
client actor/source/manual flag cannot construct it. The domain operation checks
current DB grants, freezes a canonical semantic input and credential-free resolved
settings, and inserts the intent plus content-free invalidation in one transaction.
Configuration selections for Flow, runner and branches advance the saved task
revision in that transaction; run-only delivery/execution/promotion selections
remain in the frozen intent. Replay precedes current-revision checks after access
checks, so a lost response returns its original request even after later edits.
The scoped key lock and ordinary task reservation serialize acceptance; conflicting
payloads or a different live reservation produce a typed conflict.

Queued task editing shares the reservation lock, then locks bound runs, intents
and the task. Its hold and edit commit together. Semantic input and saved settings
are compared independently of priority/status and qualification counters. An edit
holds an undispatched request with the first applicable reason in this order
of precedence — `queue_paused`, `launch_input_changed`, `launch_settings_changed`,
then `launch_task_held` for a manual triage hold. It preserves the original
snapshot and emits no source content.
A held reservation continues to occupy the ordinary task slot until the user
cancels or explicitly replaces it. Dispatched runs retain their frozen request.
For a dispatched intent without a role witness, the locked bound Run determines
primary ownership. A historical helper Run does not block ordinary edits.

The session HTTP cancellation and replacement adapters enforce the same origin,
opaque principal and live grants as acceptance. Run recovery, individual retry
and agent batch retry enforce that boundary before parsing a decision or creating
recovery/retry authority and effects. Metadata, cancellation and
replacement use one existence-hiding scoped lookup. Cancellation records a scoped,
immutable receipt; exact replay rechecks current access before returning the
original version. Replacement cancels the old request and accepts a uniquely
linked successor in one transaction; validation failure rolls both back. Its key
belongs to the successor's replacement operation, independently of cancellation
keys. A bound Pending cancellation uses the existing database terminal owner,
releases its assignment and arms workspace cleanup in that transaction. Physical
cleanup occurs after commitment through existing cleanup owners. Dispatch
commitment or any execution command/session witness refuses cancellation.

Bearer cancellation uses current scoped launch authority and records the token
principal separately from the immutable original admission. It requires no fresh
assessment or automatic arm. Bearer replacement must acquire a new automatic
basis; it cannot inherit the predecessor's human authorization. Both mutations
commit their required audit and Librarian receipt with the state change and use
the same resumable journal contract as acceptance. Cancellation returns 200 and
replacement returns 202; their operation keys and retained receipts are distinct.
An audit outage rolls back cancellation and successor creation, preserving the
original reservation for same-key recovery.

Read scope remains independent of launch availability: archiving a project
preserves authorized receipt inspection. A caller without task/intent visibility
receives the same not-found response as an unknown selector. Cancellation remains
available during upgrade maintenance; replacement admits new work and stays
fenced. Git preflight completes before replacement's SQL transaction. Application
then acquires the scoped key and task reservation before run, assignment, intent
and task rows; no key is acquired after the reservation. A cancellation that wins
during preflight prevents the prepared replacement from committing.

## Automated adapter contract

Bearer-created roots retain the task's independent automatic arm through first
dispatch, for both Flow and standalone-agent targets. Disarming a queued request
holds it before Run allocation or model commands even when its accepted
assessment remains current. Server-owned scheduled/trigger sources retain their
separate stored decision and do not inherit the task-drain arm requirement.

The internal constructor, admission, SQL origin guard, external HTTP/MCP adapters,
scheduled and child sources, and shared dispatch consume the same durable intent.
Focused local integration and built-stdio checks cover these boundaries. The
active implementation plan tracks the remaining combined browser and full-suite
qualification; these checks do not establish a production deployment.

The bearer constructor verifies the presented secret through the existing token
verifier and returns an opaque server principal. Only its durable token identity
and credential-free origin enter the intent: token kind, original project scope,
owner, agent, bound run and Librarian turn. Acceptance and dispatch re-read those
bindings, current scopes, expiry/revocation, active owner/project grants and live
turn/parent state. Identity drift refuses; attribution to a user never becomes a
session decision. A project token without a privileged user grant cannot authorize
an elevated unattended policy; no silent policy downgrade or new implicit token
scope is introduced.

Bearer root requests require `runs:launch`, a current accepted ready assessment
and the task's explicit automatic-launch intent. A parent-bound execution child
uses the existing delegation scope/proof instead. Cancelling accepted work does
not require a new positive assessment or auto arm; it requires current scoped
write authority. Replacement creates new work and must independently satisfy its
current automatic/child admission. A copied manual intent ID never supplies that
basis. Metadata uses `runs:read`; source-bearing operations retain their existing
separate permissions.

| Existing producer | Required authority at the common admission boundary |
| --- | --- |
| `app/api/runs/route.ts` and staged response | Opaque interactive session for an explicit request; return the documented run-bound-or-pending JSON 202 union and preserve request keys. |
| `app/api/v1/ext/runs/route.ts`, MCP HTTP client | Verified token; automatic root admission, existing external idempotency/audit and Librarian operation receipts. |
| `app/api/v1/ext/runs/delegate/route.ts`, `runs/plan/route.ts` | Server-derived live bound parent, plan/relation/child digest; no body parent authority. |
| `scheduler.ts`, `scheduler/handlers/flow-run.ts`, auto-triage handler | System automatic principal; accepted qualification and independent auto arm. |
| `scheduled-launches/service.ts`, `run-schedules/dispatch.ts` | Existing durable scheduled occurrence/settings plus automatic root admission; no inherited human decision. |
| `evaluations/launch-seam.ts`, evaluator agent launch | Existing controlled recipe/judge ownership and technical gates; independent task roots qualify, derived children use parent proof. |
| `services/hitl.ts` successor launch | Carry authenticated decision authority from its route and create fresh retry lineage; same-run continuation retains its original admission. |
| `agents/launch.ts`, project agent launch/event routes | Task-bound code delivery derives session, automation or parent authority from its entry point; operational agents retain their own preparation contract. |
| `agents/retry.ts` | Operational retry policy remains separate; a code-delivery successor earns fresh task admission rather than borrowing a source run's manual grant. |

### Unbound preparation cleanup

A launch preparation owns its immutable run ID, checkout path, branch, resource
and incarnation before a Run exists. Held, failed, cancelled and settled intents
may arm `cleanupState=pending`; this state never changes the primary refusal or
preparation attempt budget. Any intent run/original-run navigation or Run matching
the preparation ID or launch-intent link transfers cleanup exclusively to existing
Run/workspace GC. A physically busy repository returns a deferred outcome and
spends no failure budget.

The cleanup owner commits pending state before acquiring the existing common-Git
repository fence. It rechecks closed intent state and all Run links after physical
acquisition and immediately before removal. Pending/retained cleanup must not be
cleared by a retry/reactivation writer. Canonical manager-root placement, repository,
resource hash, branch/base SHA and versioned provenance must match. A pristine
checkout may contain only unchanged tracked bytes and verified platform provenance;
unknown ignored bytes, symlinked owner paths or changed provenance are retained.
Platform materialization requires its exact intent/incarnation/settings/full-content
receipt; an absent or partial receipt retains the resource for diagnosis.

The repository fence covers identity checks, Git effects and final durable removed
receipt, including registered Git children across process death. Remove only an
owned checkout and an unreferenced branch still at its accepted base SHA. A reserved
absent path with an existing unproven branch is retained. A previously checkout-ready
journal can reconcile an absent checkout and owned unchanged branch after interrupted
removal; absent checkout and branch completes the removed receipt without recreating
anything. `cleanupState=removed` is immutable; stale preparation drivers cannot
reactivate it. A lost final database stamp is retried using these same physical and
immutable identity checks, never by assuming removal succeeded.

The bounded sweep orders candidates by last cleanup visit and ID so a busy repository
does not starve later projects. Retained resources require operator diagnosis rather
than unbounded automatic retries. Structured cleanup logs contain intent/resource
identity and safe cause categories, independently of the launch's primary diagnosis.
Real PostgreSQL/Git tests own busy preparation, cancelled/stale owners, bound links,
dirty/symlink/partial materialization, removal receipt recovery and orphan-GC protection.

### Scheduled automatic source ownership

Scheduler jobs, recurring schedules and one-time launches mint server-only source
capabilities from their durable database decision. They require the exact current
accepted assessment, including legacy tasks; recorded actor attribution never grants
manual admission. Restart validation uses the owning static source validator and
frozen target/policy digest. Lease timestamps and recovery epochs are ownership
coordinates, not changes to the accepted logical request.

A scheduler job uses its job/attempt identity. A recurring schedule uses schedule ID
and the original `lastFiredAt` fire identity, with `updatedAt` fencing its refreshed
owner lease. An accepted fire may return `dispatching` plus its intent ID before any
Run exists. Re-entry preserves that fire and its already advanced cron cursor;
source configuration changes refuse the old decision before dispatch. Pause affects
future automatic fires; the existing authorized Trigger now operation may fire a
paused schedule and still uses automatic qualification admission.

One-time schedules retain their existing reserved Run UUID, task attempt, branch,
path and request hash. Accepted intent recovery rotates the source lease without
cleaning an owned preparation, allocating another identity or consuming the failure
budget for a capacity wait. The source reaches `Launched` only after its actual Run
is linked. Historical dispatches without canonical intents keep their prior recovery
policy. Transient storage unknown-ack leaves the source decision recoverable.

Explicit scheduled package adoption uses the existing package setup operations
before acceptance. Successful cuts/shared installation changes are retained if
later admission refuses. The admitted snapshot resolves the resulting immutable
installation; replay of an accepted fire never repeats setup.

### Fresh task-bound agent retry

A failed code-delivery agent can request a new attempt only through a fresh active
session decision for a displayed canonical task request. The retry preview exposes
the current task revision, material input, selected agent/workspace and runner.
Changing the runner refreshes this preview. The POST submits the exact request,
preview fingerprint and stable request key; it never infers manual authority from
historical actor attribution. The common task-launch intent owns capacity, workspace
preparation and eventual dispatch. No second agent-retry allocation is created.

This shortcut is limited to positive pre-work failure evidence and the same frozen
task material, agent definition, configuration and execution policy. Missing legacy
witnesses or material changes require the normal task Launch workflow. The original
source trigger and scheduled-request provenance remain inspectable, while the new
intent records its own manual admission and retry lineage. A restart revalidates the
stored source through its static validator and current user authorization. Replaying
an accepted request returns its original receipt before checking newer task defaults.

The existing retry receipt endpoint resolves either a historical agent-retry intent
or a canonical retry intent scoped to the source Run. `retryIntentId` is the durable
identity of that owning ledger; `runId` remains absent until an actual Run is bound.
Historical successful receipts retain their original meaning. Undispatched legacy
task-bound delivery retries lack the new decision witness and refuse with an
actionable new-Launch requirement. Operational qualifier retries and taskless agent
retries retain their existing separate lifecycle.

### External delegated child requests

A run-bound `runs:delegate` token supplies parent authority, never a manual-user
claim. New task-backed `/runs/delegate` and `/runs/plan` effects require a stable
`Idempotency-Key`. The server derives an operation identity from token, bound
parent, operation family and key; a second semantic body under that identity
returns `delegation_launch_key_conflict`. Carrier/DAG lookup and creation share
the existing parent delegation lock. The child proof's opaque `planRevision` has
a strict versioned representation: family, `v2`, identity SHA-256, body SHA-256,
and a hashed item key for a plan. SHA-only historical revisions retain v1 meaning.
This representation records operation ownership without adding client authority.

An authorized agent target whose effective definition drives a Flow follows the
Flow option allow-list. Workspace overrides, shared workspace, persistence,
addressable keys and result profiles are refused before carrier or intent
creation. A taskless `mode: run` facade returns `CONFIG` with
`delegation_facade_requires_task`; the caller must choose `mode: task`. Ordinary
facade children retain their package pin, agent activity, branch base and policy
through actual Flow Run binding. Taskless standalone agents and operational
agents keep their separate existing contracts.

Source Flow tasks and task-backed agents enter canonical `execution_child`
intents. The immutable parent proof, relation, task input, target, result contract
and original token scope remain diagnostic and are revalidated at acceptance and
dispatch. Each intent and its required success audit commit atomically. Queued
receipts report `accepted: true`, `intentId`, and null Run selectors until an
actual Run is bound. Re-entry returns the owning receipt and never allocates a
second carrier, DAG or Run. Plan dependents use the same source identity and
request key as the existing dependency-release consumer. Taskless agent
continuations retain their distinct existing lifecycle.

An accepted, unbound `execution_child` intent is a parent completion obligation.
`queued`, `preparing` and `held` requests keep the coordinator parked even before
a Run exists; a bound request is counted through its Run only. These obligations
do not change live fanout accounting. Parent parking, wake, recovery and reconcile
use the same predicate. Failed or cancelled unbound requests settle the obligation
and wake the coordinator with their safe intent/task/state/reason receipt, so a
failed admission cannot disappear as a successful child. Normal coordinator
completion serializes against accepted delegation on the parent Run and retires
its delegation credential in the same transaction as its final zero-obligation
check. Explicit parent stop and stale parent/input proof still refuse dispatch.

Internal orchestrator token rotation does not repudiate an exact already-accepted
finite child. A dispatch-only validator reads that intent's immutable source and
basis from storage, then checks its captured token's server-owned Run binding,
current scope, expiry, parent and child proof. Only positive `rotation` metadata
can cross this boundary; explicit revocation or historical unknown rows refuse.
Fresh source construction, fresh-key acceptance and all presented bearer requests
still require a live token. Cancelling an accepted child cannot turn a stale
pre-rotation principal into permission for another key. Explicit revocation
retires the exact stamped Run family, including internally rotated generations.

The intent's nullable `parentObservedVersion` acknowledges only an exact failed
or cancelled unbound receipt after the coordinator's action has consumed it.
Observing a receipt changes neither its state nor `stateVersion`; a stale
observer cannot acknowledge a later state. An unobserved terminal receipt wakes
the coordinator even while other accepted children remain pending. The receipt
is injected as content-free diagnostic data in the coordinator prompt, not as
instructions or a fabricated child result. A partial parent-expression index
covers these unbound obligations and receipts. There is no new queue or table.

## Product workspace (Implemented)

The Product overview admits no work. It opens the protected intent receipt until reservation binds a Run. Reservation changes the destination to that Run under current authority. See the [Product workspace contract](product-workspace.md).

## Direct task assignment (Implemented)

Exclusive project-agent execution targets, server-derived primary witnesses, `maister.direct_task_assignment_writer = 'v1'`, reopened-`Review` reservations, and atomic predecessor-to-successor transfers are owned by [Direct task assignment](direct-task-assignment.md) ([ADR-255](../decisions/adr-255.md)) and [Direct agent continuation](direct-agent-continuation.md).
