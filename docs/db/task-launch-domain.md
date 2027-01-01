# Task launch and preparation persistence

**Implemented locally — ADR-200/201; final combined acceptance pending.** Main-lineage migrations `0215`–`0227` establish preparation ownership, immutable admission, shared reservations, frozen execution inputs, first-dispatch evidence and owned session continuation. The migration ledger below identifies each additive change. Generated schema, journal and snapshots travel with SQL. Historical assessments, run snapshots and accepted input digests are not rewritten. Fresh/populated test databases exercise upgrades; this work does not migrate production.

| Migration                              | Persistence change                                                                                                                         |
| -------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------ |
| `0215_agent_preparation`               | Durable run/assignment/epoch preparation operations and ownership constraints.                                                             |
| `0216_task_launch_admission`           | Immutable launch intents, v2 run admission/binding and compatibility writer guards.                                                        |
| `0217_task_launch_events`              | Complete event-kind constraint including launch-state facts.                                                                               |
| `0218_task_launch_commit_shape`        | Canonical commit-ID shapes.                                                                                                                |
| `0219_task_launch_execution_snapshots` | Complete execution input v2 and resolved capability identities.                                                                            |
| `0220_task_launch_token_origin`        | Credential-free bearer origin validated on new intent writes.                                                                              |
| `0221_task_launch_shared_reservation`  | Shared ordinary reservation, cancellation/replacement and historical occupancy guards.                                                     |
| `0222_task_launch_preparation`         | Immutable pre-run identity, preparation phases, capacity ownership and materialization guards.                                             |
| `0223_task_triage_flag_origin`         | Distinct qualification findings and explicit/dispatch/unknown holds.                                                                       |
| `0224_task_launch_dispatch_receipt`    | Write-once first-dispatch witness bound to run, assignment/epoch and accepted digests.                                                     |
| `0225_task_launch_agent_preparation`   | Standalone-agent preparation, exact agent/Flow binding, derived consensus/carrier admission and compatible historical continuation guards. |
| `0226_session_create_owner_continuation` | Closed domain ownership and private prompt continuations on existing create commands; atomic admission, immutability and guarded terminal compaction. |
| `0227_queued_child_obligations` | Indexed unbound child completion obligations, exact terminal-receipt observation, immutable coordinator prompt context and positively stamped token rotation provenance on existing rows. |

Migration `0226` adds no table and no manual admission capability. The existing
private create intent carries the original owner, request and domain continuation
as one insert. Updates cannot attach that authority to a historical null intent
or change accepted private bytes. Only the existing eligible terminal-retirement
transition may compact them; nonterminal runs, including coordinators waiting
for children, retain them under the existing parked-librarian exception. The
[execution prompt contract](../system-analytics/execution-prompt-lifecycle.md)
owns the exact domain identities and continuation shapes.

Stop incompatible Web writers before applying this migration, then start the
matching build under the existing maintenance cutover. An older owned-create
writer's insert-then-update sequence is intentionally refused. Historical null
or incomplete private context is not reconstructed from current task text or
settings. Reading retained legacy evidence remains supported; application
rollback to an incompatible writer requires a reviewed maintenance operation,
not removal of the new guards. Supervisor process ownership uses its separate
[private SQLite migration](../supervisor.md#execution-host-state-store-implemented--adr-166).

Migration `0227` adds no table and does not rewrite old grants. Parent lookups
use the partial `(project_id, basis.parent.parentRunId, accepted_at, id)` index
for never-bound execution-child intents. Nullable `parent_observed_version`
acknowledges an exact terminal receipt without incrementing `state_version` or
emitting another launch event. Its DB guard requires the current orchestrator's
successful, applied owned command and its immutable typed receipt witness.
`execution_commands.coordinator_child_launch_context` is private, bounded and
bound to the original request digest, owner attempt and prompt ordinal; it is
written only with that prompt's INSERT and cannot be added to old commands.
Human-readable prompt text is never parsed as observation authority. Existing
cleanup metadata does not advance the receipt version. The
[admission contract](../system-analytics/task-launch-admission.md#external-delegated-child-requests)
owns the wait, dispatch and security-revocation rules.

## Entities and cardinalities

Intents and preparation operations have independent durable lifecycles. Optional navigation never changes immutable original identity.

```mermaid
erDiagram
  projects ||--o{ task_launch_intents : scopes
  tasks ||--o{ task_launch_intents : requests
  task_launch_intents o|--o| runs : binds_once
  runs ||--o{ agent_preparation_operations : prepares
  execution_assignments ||--o{ agent_preparation_operations : fences
  runs ||--o{ agent_continuation_episodes : records
  execution_assignments ||--o{ agent_continuation_episodes : fences
  agent_preparation_operations o|--o{ agent_continuation_episodes : witnesses
```

## Columns and invariants

| Object                 | Required shape and enforcement                                                                                                                                                                                                                                                                                                                                                                                          |
| ---------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| task_launch_intents    | Server UUID; project/task; immutable principal identity/kind, operation, request key/payload digest, acceptedAt, versioned semantic input/settings snapshot and basis; mutable state/stateVersion, due time, attempts, exact lease token/expiry, typed reason and outcome. Unique principal/project/operation/key plus content comparison.                                                                              |
| Ordinary reservation   | Partial unique task index for ordinary intents in queued/preparing/run_bound/held; operational Triager and explicitly authorized concurrent operations have separate lanes. Existing v1 nonterminal run exclusion is additionally checked under task/run locks. Held state retains task reservation but no capacity.                                                                                                    |
| Run binding            | Nullable new intent navigation on untouched v1; required for new v2 task-delivery roots. Unique intent binding, same project/task/basis/input/settings, write-once immutable original run identity. Link/run/task/slot handoff commit together. Active references restrict pruning; permitted nullable navigation deletion cannot mint authority.                                                                       |
| Frozen request         | Versioned bounded input/settings JSON, canonical SHA-256 digest and positive task/input revisions. Preserve title/prompt/statement/source/clarifications and resolved immutable Flow/session runner/model/base/delivery/execution/promotion. No secret values. NULL historical snapshot is unknown.                                                                                                                     |
| Preparation operations | Operation token primary identity; run/assignment/positive epoch; resource ID/incarnation/commit; state claimed/checkout_ready/baseline_ready/materialized/handed_off/fenced/failed/cancelled; coherent lease and phase timestamps. One active owner per physical resource. Exact token/epoch/lease/status CAS renews/advances; closed states release lease. Handoff references existing session/command/turn authority. |
| v2 admission           | Discriminated manual/automatic/execution_child basis tied to its intent; automatic requires same current accepted assessment/evidence; manual references trusted stored user decision, never changes qualification mode. Existing v1 decoder/immutable guard retained.                                                                                                                                                  |
| Writer capability      | Raise compatible binary floor for v2 and intent-owned legacy rows. GUC is compatibility evidence, not user authentication. New migrations replace affected guards; historic SQL remains unchanged.                                                                                                                                                                                                                      |
| Event                  | `task.launch_changed` retains project/task, intent ID, state, state version, basis and optional reason. A bound launch held for an integrity limit also retains the run ID and bounded measurements. The event commits with the state transition. |

## Transactions and indexes

An integrity refusal during bound-run preparation or undispatched launch is stored on the event for the resulting `held` revision. The Run page joins on project, run, intent and current state version and shows the original measurement while that revision is current. Later settings saves leave the receipt unchanged. Moving the intent to another revision retires the advice. An agent already in `Running` settles through its terminal cause. Browser and automation stream invalidations continue to carry only routing identifiers.

Frozen settings distinguish Flow and task-bound code-delivery-agent targets. Flow settings carry real Flow/ref/revision IDs and null agent identity; agent settings carry real agent ID and definition SHA-256 with null Flow IDs. Shared runner metadata excludes `env` and credential-bearing `provider` objects, retaining a server profile digest for exact dispatch revalidation. Run binding must match the target kind/identity and execution policy; no synthetic Flow IDs or human-decision backfill are permitted.

An intent has at most one immutable cancellation receipt: cancelling principal/actor, key/payload digest, expected state version and DB acceptance time. An expression unique index scopes cancellation keys by principal/project/operation independently of the original launch key. This permits an authorized different actor to cancel, supports exact replay after response loss, and rejects reuse of one cancellation key for another intent. Replacement keys belong to the uniquely linked successor intent. Neither cancellation nor replacement rewrites the original execution authority.

The intent input digest covers its semantic input snapshot, excluding mutable qualification counters/pointers and task status/priority. Automatic basis separately freezes the assessment's qualification input digest and revision; these use the existing qualification algorithm. This separation prevents requalification or evidence-head invalidation from changing an accepted manual request whose frozen content/settings remain identical. Automatic dispatch still revalidates all assessment/evidence freshness rules.

### Bounds and lease arithmetic

Identifiers/principal identity/request keys are nonempty strings of at most 256 characters; principal kind and operation are closed discriminants. Task revision is nonnegative, input/state revisions and assignment epochs are positive integers, and digests are 64 lowercase hex characters. The serialized frozen semantic input is at most 256 KiB, resolved settings at most 128 KiB; exceeding an envelope refuses admission as `CONFIG` with `launch_input_limit` before effects, without altering the task. Selection HTTP bodies are at most 64 KiB. Collection bounds are 64 runner slots and 32 safe changed-field categories; existing seven-check assessment bounds remain unchanged.

Preparation and intent-worker leases are 60 seconds, renewed every 20 seconds with exact token/epoch and database time. Probe bounds follow the [operational integrity contract](../system-analytics/operational-agent-lifecycle.md#integrity-boundary). Physical lock acquisition uses the existing bounded 2-second contention window; contention records a retryable wait, not failed source evidence. A slow stage renews ownership; an expired owner cannot publish even if its filesystem operation later completes.

Intent processing permits three genuine retryable failures per accepted intent with 1/2/4-second backoff; capacity, host pressure and another valid owner consume no failure attempt. Exhaustion holds the request with the retained last cause and explicit retry remediation, never infers a negative assessment. Existing automatic run-attempt and operational cleanup budgets remain their own counters. A new human successor earns a new scoped budget; worker redrive does not.

Use request-key, active task reservation, active preparation resource, `(state,due_at,id)` recovery and project/task history indexes; populated-plan checks validate actual predicates rather than timing. StateVersion increments exactly on a committed transition. Every key replay rechecks access and exact payload. Constraint/trigger direct-write negative cases accompany valid writer controls.

When capacity is counted, the scheduler advisory lock comes first. Acceptance takes its scoped request-key advisory lock, then the shared task-reservation advisory lock; queued edits and dispatch take that same task-reservation lock before row locks. No path takes a request-key lock after the task-reservation lock. Existing run/parent/root locks precede assignment, intent and task locks in deterministic order; task-only acceptance never locks a run later. No SQL transaction waits for filesystem exclusion or Git/network effects. Short post-exclusion DB transactions recheck exact owner. Terminal commit precedes physical cleanup and after-commit slot wake.

## Migration and recovery

Generate SQL, journal, snapshot and schema together. Validate fresh and populated supported upgrades through production runner, unchanged historical digests, journal reapply no-op, transactional failure, new/old writer floors, current v1 readers and v2 writers, ordered cross-track migrations and no generation drift. Unsupported/ambiguous lineage refuses before mutation. Never backfill manual authorization, pristine baseline or old input from today's mutable task.

Already checkedAt does not establish actual dispatch or frozen input. Hold incomplete pre-dispatch v1 work; protect existing live sessions and refuse unrecoverable later prompts. Preserve active source references and all immutable assessment publication/content. Forward fix or separately authorized matched restore is the rollback policy; no down migration deletes live evidence.

## Selected host admission snapshot (Implemented, ADR-219)

Stage C adds a nullable versioned selection to the intent. Historical
receipts retain their original format. A new addressed intent persists
requested host (nullable), effective host, provenance and approved source
revision before dispatch. Selection resolves once using current authority.
Explicit selection is part of the request digest. Omitted selection
replays by the original receipt, even after default changes. The effective
host is a retained FK. A changed selection under the same request key
conflicts before new effects. Save actual placement against the separate
assignment row and epoch when Web commits the preparing Run.

PostgreSQL migration `0379_stage_c_workspace_ownership` adds the project
preference's nullable restricted host reference and positive revision. It
adds the immutable host choice to accepted launch intents. The prior intent
format retains null host fields. A settings PATCH compares the revision under
the project row lock and checks the operator eligibility revision before
writing. The eligibility revision is derived from the canonical validated
instance configuration for the project and is shared by all Web replicas.
Deploy changed operator descriptors as one coherent revision across writers.
Unset preference inherits the instance default. Stale preference or eligibility
cannot overwrite a later admin decision. Store the effective host and authorized
descriptor revision with the accepted intent. Recheck current configuration at
dispatch without rewriting the frozen choice.

## Statement and attachment edit order (Designed)

[Statement acceptance](../../web/lib/tasks/statement.ts) currently locks the task before calling [updateTask](../../web/lib/services/tasks.ts). The ordinary service acquires [launch locks](../../web/lib/tasks/launch-edit.ts) first. Coordinate the shared repair with the attachment producer. After any private selection lock, acquire the task launch reservation, bound Runs ordered by ID, launch intents ordered by ID, then the editable task. Recheck expected revision, statement revision, manifest digest and native editability under those locks. Apply statement, ordered references, audit and replay receipt in one transaction. Omit the D9 manifest when empty. Otherwise bind ordered ID, ordinal, SHA-256 and verified media type. Preserve `tasks.revision` for file-only changes. Combine prompt and statement revision in a single UPDATE so `task_qualification_input_guard` advances `qualification_input_revision` exactly once per material change, including a changed manifest. No file transfer in this section.

A two-connection test holds the reservation, pauses the competing statement edit and acquires the task from the first transaction. Release the first transaction and require the second to re-evaluate the winner without deadlock or partial publication. Repeat with ordinary add/remove and a concurrent launch.

## Linked artifacts

- [Launch contract](../system-analytics/task-launch-admission.md), [preparation contract](../system-analytics/agent-preparation.md).
- [Qualification persistence](task-qualification-domain.md), [runs](runs-domain.md), [operational agents](operational-agents-domain.md).
- [Database reference](../database-schema.md), [generated implemented ERD](erd.dbml).

## Frozen execution format v2

Input v2 captures the ordered answered clarification projection actually used by
execution, including nonblocking answers and sequence numbers, under its existing
20-answer/question bounds. Qualification retains its existing blocking-input hash
algorithm and invalidation counters; these are different projections. A reader
must never reconstruct missing execution context from today's task. Existing
input-v1 intent rows remain immutable and readable as history; undispatched v1
requests require a compatibility hold and explicit replacement.

Settings v2 adds the existing resolved capability-set reference snapshot plus a
canonical digest of the relevant catalog/binding configuration, including records
with no published revision. It contains no capability material or credentials.
The settings token also covers the enabled revision's runner default. Current
Flow gates and runner resolution remain authoritative; changing one of these
inputs before acceptance/dispatch cannot silently select a different executor.

An additive migration accepts historical snapshot formats without rewriting them,
requires input/settings v2 for new intent/run bindings. Migration `0219` raised
the launch writer floor to v2; current preparation/binding uses the later v3
compatibility floor. The public receipt remains schemaVersion 1 and exposes only
its existing metadata fields. This change does not version the seven-check result
or alter existing qualification digests.

Queued helpers accepted through `0552` retain their original input and settings
digests. The verifier accepts the original attachment digest only at inherited
defaults for participation, prompt, MCP additions, memory write policy,
selected skills, tool authority, native subagents and delivery policy. A changed
grant holds the launch. Current admissions always issue the version 2 digest.

## Bearer-origin identity

An automatic bearer basis additionally retains a bounded version-1 origin object:
`kind=token`, token ID/kind, original nullable project scope, owner user, agent,
bound run and Librarian turn. These are identifiers only; no token secret, hash,
prefix, label or credential enters an intent. Its token ID matches the intent's
principal ID; owner attribution matches actorUserId. SQL validates identity shape
and current durable token binding on insert; the domain also checks current
scope, grants, expiry, owner and turn/parent availability. Dispatch repeats those
checks. Existing system automatic bases and all historical receipts remain
unchanged; no absent historical bearer identity is reconstructed from mutable
token rows.

New machine credentials on `project_tokens` carry nullable server-only
`bound_run_id` and `origin_kind=orchestrator_run|agent_run`. Only machine INSERTs
stamp these fields; updates cannot invent or change a binding or its project,
kind and agent identity. The opaque Run identity deliberately has no FK: token
history retains its binding after pruning, while authority always rechecks the
current parent Run, project and status. Historical NULL is unknown, never inferred
from a display name. No binding or revocation-reason field enters token DTOs.

`revocation_reason=rotation|revoked` is nullable for compatibility. Existing
revoked timestamps are never cleared or replaced; explicit revocation cannot
become rotation. Rotation requires a positively stamped orchestrator credential
with delegation scope. Legacy private orchestrator credentials are retired only
through their exact project/kind/name/canonical-scope tuple and receive `revoked`,
never a reconstructed stamp or rotation grant. Explicit revocation retires the
exact stamped family including rotated rows, preserving their first timestamps.

Presented HTTP credentials always require `revoked_at IS NULL`. Only the
dispatch-only validator for an exact already-accepted delegated intent may
validate its original internally rotated credential, after current scope,
expiry, parent, grant and immutable child-proof checks. That validator returns
no reusable fresh-launch principal. Constructors and fresh-key acceptance stay
live-token-only; a matching old or cancelled intent cannot authorize a new key.

## Intent-owned preparation journal

Migration `0222_task_launch_preparation` adds nullable `preparationIdentity`,
`preparationPhase` and `cleanupState` to the existing intent. Historical rows keep
NULL; no Run or workspace is invented to record preparation. Before the first
Git mutation, the scheduler transaction allocates a fixed run UUID, monotonically
allocated task attempt, branch, managed worktree path, canonical parent repository,
resource/incarnation IDs, exact base commit and input/settings digests. The identity
is immutable once written and is not part of the public source-free receipt.

The agent V2 allocation `resourceId` remains an immutable allocation witness,
including historical path spellings. Agent first dispatch separately derives the
canonical physical resource ID from the frozen descriptor and binds the actual
`agent_preparation_operations` row. The dispatch receipt records that operation's
resource ID. This distinction changes no stored shape, requires no migration and
does not rewrite allocation history. The [preparation contract](../system-analytics/agent-preparation.md#ownership-and-locking)
owns canonicalization and incompatible-writer cutover.

Preparation phases are `reserved`, `checkout_ready`, `materializing`, `materialized`
and `run_bound`. Advancement requires the current unexpired intent lease; an expired
owner cannot publish a phase. A successor retains the same identity. A completed
materialization may be reused only after checking its owned receipt; interrupted
materialization is preserved and held for reconciliation, never silently deleted
or accepted as complete. `cleanupState` records `pending`, `removed` or `retained`
after cancellation/failure/hold. Removing the worktree requires the same physical
repository fence, positive identity/provenance, no bound/in-use run and proven
quiescence. Lease expiry alone never proves quiescence.

An intent in preparation reserves one capacity slot; run binding transfers that
slot exactly once under the scheduler lock. A bound Pending run retains that
reservation until the atomic first-dispatch decision or an explicit hold/cancel.
If live capacity or automatic reserve/project share no longer permits dispatch,
`run_bound -> queued` records `launch_capacity_wait` and releases that slot before
any model command. The same immutable Run, workspace and preparation identity
remain linked. A later claim verifies and reuses that workspace without allocating
another attempt or replaying materialization. Terminalization also settles a bound
Run while its intent is queued or being reclaimed.
The first-dispatch transaction commits the immutable request receipt and Running
transition together. Every later driver executes the frozen request and retains
normal host/assignment/workspace fences. Git and filesystem work remain outside
SQL transactions.

Migration `0224_task_launch_dispatch_receipt` freezes the first commitment's
Run, current assignment ID/epoch, input/settings digests and a database timestamp
at millisecond precision. A timestamp alone cannot mint or replace this receipt.
Continuation on a later assignment keeps the original first-dispatch receipt and
must acquire its own current execution reservation and effect fences. Existing
historical NULL receipts remain NULL.

The `v3` writer compatibility floor covers new Run creation and acquisition of
slot-holding status. A historical active run can continue within its existing
slot under an older writer; a new Run or reactivation must use the counter-aware
writer. This database GUC identifies compatible binaries and provides no user
authorization.

Main migration `0553_direct_task_assignment_ownership` ([ADR-255](../decisions/adr-255.md))
adds `execution_witness` to `task_launch_requests`, `task_launch_intents`, and
`runs`, enforces `maister.direct_task_assignment_writer = 'v1'` alongside `v3`
across task inserts, target edits, affected links, requests (before the
`policy_version = 1` early return), intents, and new Run bindings, forbids
`reservation_lane = 'concurrent'` on primary assigned agent requests/intents,
and establishes bidirectional reservation checks.

Under `0566_assignment_authority_fences`, `guard_task_launch_shared_reservation`
and `guard_stage_d_launch_source_reservation` block competing ordinary claims
for a Run in `Review` when it is primary, an unstamped Flow with a reopened
workspace, or bound to a settled intent. Auxiliary Runs and Runs owned by a
non-ordinary intent are excluded. The same intent never competes with itself.

Under `0567_assignment_recovery_guards`, `guard_task_launch_intent` requires the
assignment writer for direct intent updates. Only nested settlement by
`settle_task_launch_for_terminal_run` for that exact bound intent may proceed
with the `v3` writer alone. For a question transferred to a new attempt, terminal
settlement also records whether the successor's initial prompt was admitted.
