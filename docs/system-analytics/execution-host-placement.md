# Execution-host placement and capacity

**Status:** Implemented for the paths exercised in the [Stage D matrix](execution-host-stage-d-traceability.md). The remaining scenarios are Designed under [ADR-238](../decisions/adr-238.md) and require separate qualification.

## Purpose

Place newly admitted eligible project work on a pinned or available supervisor while retaining stable ownership across preparation, resume and recovery.

The [native onboarding contract](execution-host-onboarding.md) specifies selected-runner readiness and the safe readiness detail exposed to the board while a launch waits.

## Domain entities

A scoped request envelope shares its ID with the accepted task intent. A policy and witness freeze the request, and a concrete host becomes binding in the scheduler claim. The reservation transfers to the existing assignment slot record. Existing task-launch, Run, assignment and workspace owners remain authoritative. [Consolidated ERD](../db/erd.dbml)

Migration [0474](../../web/lib/db/migrations/0474_stage_d_automatic_project_default.sql)
stores the automatic project default independently from legacy inherited and
pinned settings. The database prevents storing Auto and a pinned host together.
The v2 settings resource saves the default with the same preference revision
and a strong ETag. The authorized v1 resource returns
`409 project_policy_requires_v2` and the v2 path in `Location` for Auto.

Migration [0457](../../web/lib/db/migrations/0457_stage_d_host_registry.sql) expands the request ledger. During coexistence a v1 intent insert creates its matching request in the same transaction. The [0458 backfill](../../web/lib/db/migrations/0458_stage_d_launch_backfill.sql) copies retained keys in primary-key order with a durable cursor per transaction. It preserves the frozen snapshots. The [0459 validation](../../web/lib/db/migrations/0459_stage_d_validate_launch_requests.sql) verifies the intent-to-request foreign key after the last page. A Stage D claim needs the new placement writer capability before its first update. The shared reservation guard includes source-pending rows when ordinary launches and historical Run producers compete. The migration reconciles previously unrecorded host slot debits under the scheduler lock.

## State machine

Pinned outbound code delivery checks project eligibility for scheduled launches, retries, children and tasks. A shared workspace retains its owner. Placement revalidates the owner before reserving capacity and reuses the accepted execution’s reservation. Automatic selection retains the standalone launch restrictions.

[Migration 0502](../../web/lib/db/migrations/0502_stage_d_source_waits.sql) stores one safe source observation per request separately from the immutable admission witness. [Migration 0503](../../web/lib/db/migrations/0503_stage_d_source_wait_detail.sql) rejects unknown details and `ready`. The source worker locks the pending request and compares its state version and database observation time. The authorized current receipt can report `git_source_unavailable`, `binding_pending` or `host_disconnected`. Auto shows a specific reason only when candidates agree. A fresh admission replay still returns the original receipt. Promotion and terminal outcomes supersede the observation.

For enrolled hosts, require both `checkProjectRunner` and `project.runner.smoke-check.v1`. The project settings view and board preview return `runner_check_unsupported` until the operator upgrades and reconnects an older host. A configured runner is selectable for preview. The versioned catalog reports `Unknown` independently of the direct supervisor's diagnostics. Only the matching project evidence can authorize dispatch. Protected inputs additionally require `workspace.protected-inputs.v1`. For manual Agent Runs, both automatic and pinned placement carry the effective checkout mode and Agent ID through selection and transactional revalidation. A read-only checkout or an enabled linked context repository rules out a host without that capability before a slot is reserved. For the pinned Flow revision, placement inspects the compiled nodes for shell form answers and enabled context repositories. Disabling context mounts removes only the context requirement. Ordinary scratch worktrees remain eligible.

A pending source observation can change without mutating the launch request. The receipt stream emits the new safe `readinessDetail` at the same `stateVersion`. The original idempotency reply and cancel or replace precondition remain stable.

Two visible tabs tracking the same launch must be able to read the current
lifecycle and replace a stale decision while both receipt streams are open.
The closed Librarian panel yields its background connection during primary
or helper tracking ([ADR-191](../decisions/adr-191.md)).

A source-pending request reserves the ordinary task, with no host or pool debit. Once source and current authority are verified, acceptance records the immutable intent. A feasible scheduler claim attaches the host and reserved Run ID, then the Run transaction transfers its provisional debit. Positive quiescence releases the debit. Ambiguous delivery retains it.

A trusted direct host needs a configured finite slot limit to receive work
through Stage D placement. It can still verify source revisions under its
project grant. A queued request can report `launch_execution_host_limit_required`
until an eligible supervisor is available.

## Process flows

**Implemented under [ADR-253](../decisions/adr-253.md) (`ISO-02`, `EDGE-ISO-16`; installed-service qualification remains `Planned`).** For a required workload, reject candidates that cannot enforce the full [admitted policy](execution-isolation.md#policy-resolution-and-limits) before reserving a slot. Recheck the selected store and live capability at delivery. A retained session cannot move to a different host to recover readiness.

An owner who [connects a personal computer](execution-host-browser-authorization.md) can start the existing project-offer flow. A Run still requires project consent, current applied source and runner readiness, and a valid selection through the normal admission path.

Board, external API, MCP and scheduled admissions converge on the same request identity. The scheduler ranks feasible requests under the existing lock and rechecks assignment, eligibility, readiness and limits. It rotates equal-ranked Flow and Agent pools for the same last slot and wakes after a committed release or readiness change. The claim pins shared-worktree children and re-entry to the retained owner. Company and Librarian admission use their existing authorities.

The launch worker also discovers parked Runs with a durable resume request when a Web process restarts or misses a wake. A partial PostgreSQL index serves this scan by pool. The scheduler rechecks eligibility and claims the original host under its admission lock before a resume can dispatch.

Interactive Flow recovery, parked Agent answers and Scratch continuation resolve the current Run's last assignment before claiming a new epoch. The claim checks the current owner again inside its transaction. A Run with a recorded owner stays on that supervisor through changes to project defaults, host pressure, and a temporary loss of connectivity. Only a legacy Run with no assignment and no retained workspace owner can adopt the direct default.

For an Agent in `NeedsInputIdle`, `claimAgentIdleSlotInTx` checks the Agent pool cap, per-attachment `max_concurrent_runs`, task pause, C3 higher-priority waiters (`web/lib/scheduler/agent-resume-gate.ts`), and the pinned host's capacity under the scheduler lock. It protects the new epoch and host slot reservation with one savepoint. A refused reservation preserves the previous checkpoint and epoch. In `promotion-claim.ts`, intent selection probes host capacity without taking a locking host read, and C1/C3 claims lock the Run row before rechecking attachment and host capacity inside a savepoint so a full host leaves zero consumed epochs, partial claims, or blocked peers. Taskless and trigger admission checks pool and attachment capacity before pinning a physical host slot so queued work cannot pin the last slot on a bounded supervisor. The [HITL contract](hitl.md) distinguishes interactive delivery failures from capacity deferrals.

Placement, recovery and inventory count occupied assignment debits and provisional reservations. An untouched predecessor Pending assignment without a debit consumes zero physical slots. An unresolved accepted effect retains its debit until there is positive retirement evidence. The scheduler filters blocked owners before taking its bounded Pending and answered-idle candidate windows. It rechecks the available slot inside the claim. A conversion also checks retained execution evidence from predecessors that predate slot recording.

An authorized interactive project launch records demand for its resolved runner identities even when current readiness is missing. Demand is keyed by project and runner, expires two minutes after the last request, and can only produce evidence through a current applied grant. The existing readiness worker takes one eligible scope per host per pass. A Scratch Auto launch may reselect under contention before the Run exists. A different owner must prove the same source commit outside the scheduler transaction. The final claim checks its current evidence and reserves the slot before it enqueues preparation.

Force launch uses the task's versioned policy and the server-selected concurrent lane. Its request digest includes that lane. A replacement inherits its predecessor's lane, and an ordinary request with the same key cannot replay a Force launch. The original v2 response remains the idempotency witness. An authorized Board reader can request the separate lifecycle projection to discover the current ordinary request and to see settled admission, including the original Run ID when its Run has since been removed.

Permanent-loss recording requires an active administrator, the last authenticated boot of the enrolled store, an expired or closed delivery generation and an operator isolation reference. It fences renewed delivery before adjudicating the Runs and pre-Run reservations whose recorded owner was lost. The loss record, native receipts, retained workspaces and unresolved occupancy remain available for reconciliation.

Both pools compare priority and admission class for the last free slot. A
retained resume uses its original host. The most recent committed debit on that
host breaks equal-ranked ties between pools. An expired preparer reacquires its
lease before publishing a transient deferral, so a readiness gap retains the
existing Run identity and debit. An explicitly pinned project with a withdrawn
grant needs a new authorized decision. The readiness worker refreshes evidence
15 seconds before it expires, and admission still checks the current expiry.

### Wire compatibility

A predecessor transaction cannot insert a fresh legacy intent while the project requires automatic placement or inherits an enrolled pin. The insert checks the current project row before creating its request envelope. The fence preserves existing v1 requests and projects that still use legacy placement. The current admission path can authorize an explicit direct pin.

An omitted placement inherits at submission. A legacy host ID explicitly pins. Stage D accepts an additional closed policy through the [v2 launch codec](../../runtime/task-launch-v2.schema.json). Select the v2 HTTP representation using its media type on create, preview, cancel, replace and read. The corresponding write sends that Content-Type. Web returns Vary on Accept. MCP projects the same v2 launch and receipt shapes while preserving the current tool grammar for legacy calls. The scoped request key persists the HTTP or MCP operation receipt separately from the mutable status representation. A replay reauthorizes disclosure and returns the saved response. A v1-only reader gets a typed 406 on a v2-only request. An unrepresentable v1 write fails before creating a reservation. Legacy settings preserve the existing ETag and null inheritance while their preference remains representable.

## Expectations

- **HPL-01:** Board, API, MCP and scheduled project acceptance preserve the resolved policy and verified immutable inputs. Accepted Auto exposes its intent and a nullable concrete owner until the slot transaction binds it. Explicit pins and shared-worktree affinity survive replay. D-A/B.
- **HPL-04:** The common request ID and ordinary task reservation exist before source verification. Public revision increases on promotion and later intent transitions. A matching new grant advances the request automatically. Pre-acceptance receipts omit accepted fields. Versioned status, cancel and replace authorize the same Location.
- **HPL-02:** Under the scheduler lock recheck grant, negotiated operations, runner, drain, pressure and host/global limits. Commit one unique debit and owner before preparation. Two workers use two one-slot hosts while excess work waits. D-B.
- **HPL-03:** Release or a fresh eligible host wakes the queue past blocked pins. Both equal-ranked backlogged pools alternate when contending on a single host. Other hosts progress independently. Active/resumed owners retain affinity. Company and Librarian keep their existing separate authorities. D-A/B/C.

## Edge cases

- **EDGE-HPL-03:** Race immediate and source-pending requests with the same key or different actors on one task, legacy Run admission, concurrent lane, deadline, cancel and replacement. Assert one logical reservation and truthful V1/V2 replay, including lost promotion response and changed permissions.
- **EDGE-HPL-04:** Kill a worker between debit and assignment, retry a proven no-effect refusal and park/resume. Under cap shrink, revocation or ambiguous acceptance, assert each pool charge and physical debit by state in the §3 table.
- **EDGE-HPL-01:** An old writer’s first claim after cutover must fail before any host effect. Populate and restore retained assignments, uncertain commands, queued pins and workspaces, then verify identity, counts, cursor and artifact digest across migration.
- **EDGE-HPL-05:** A retained Flow or parked Agent can claim its next epoch on the enrolled owner when the direct supervisor is unavailable. A permanent-loss decision fences the owner while retaining accepted command evidence and unresolved slot debits.
- **EDGE-HPL-02:** Verify predecessor startup refusal with the newer journal. Rehearse compatible rollback before new-format ownership and intake shutdown after it. The compatible reconciler still serves retained owners. A direct-to-outbound transfer preserves the same store and fences the old route.

## Linked artifacts

- [Task launch admission](task-launch-admission.md)
- [Scheduler](scheduler.md)
- [Workspaces](workspaces.md)
- [Existing placement policy](../../web/lib/execution-host/project-preference.ts)
- [Stage D traceability](execution-host-stage-d-traceability.md)
- [Scratch input delivery](scratch-input-delivery.md) and [ADR-245](../decisions/adr-245.md) (shared `isPinnedHostInProjectScope` / `host_ineligible` guard before health probes, `launchRun` on `GET /api/scratch-runs/launch-options`, and host-scoped Scratch discovery parity)
