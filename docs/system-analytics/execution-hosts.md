# Execution hosts domain

The [Stage D extension](execution-host-channel.md) defines the outbound execution-host contract.

**Current preparation boundary:** [agent workspace preparation](agent-preparation.md) owns the implemented durable preparation claim, baseline, first-command handoff and shared physical disposal fence. The execution/result contracts below continue after that boundary. Local validation does not establish deployed or live-provider qualification.

> **Status: Implemented foundations; stabilization in progress** (AB-01–17 below).
> AB-01–04 qualified in S1 and AB-05–08/10 in S2 (prompt owners, single terminal
> reconciliation, recoverable unknown admission, fenced create-derived writes and
> state-aware command/receipt retirement). Native AB-09 is qualified in S3.1,
> AB-13 in S3.2, AB-15 in S3.3 and AB-12 in S3.4; AB-16 has a qualified S5.1/S5.2
> core; AB-14 in S3.6. AB-11/17 and the remaining AB-16 matrix stay Designed for S3–S5. Decision:
> [ADR-166](../decisions.md#adr-166-local-execution-host-contract--durable-host-identity-epoch-fenced-assignments-command-ledger-opaque-adopted-workspaces).
> Working plan:
> [`../../.ai-factory/plans/claude-stage-a-execution-host-plan-6d70f9.md`](../../.ai-factory/plans/claude-stage-a-execution-host-plan-6d70f9.md).
> As-built: every surface in this file is `Implemented` (Stage A shipped in
> full; the `Designed` tags flipped at the branch's as-built checkpoint).

## Purpose

The [external Scratch reader](external-personal-workspaces.md#private-scratch) associates assistant text with the accepted prompt on the same host session, event stream and assignment. Queue order alone cannot establish which command produced a response.

Scratch binds an external cancellation to the original attempt and command in the same transaction that issues it. A lost acknowledgement leaves the operation unknown. The next prompt on that incarnation waits while the cancel is unresolved. Recovery reads the original host receipt and never retries the action against a successor. A confirmed cancel reports the host's `cancelled` value. Session deletion alone cannot prove a workbench stop or removal. Those receipts settle with the corresponding Run transition or recorded drop.

This domain owns how Web Core **addresses execution**: the durable identity of
the local **execution host** (the supervisor daemon), the durable per-run
**execution assignment** whose monotonically increasing **epoch** names the
driver-ownership generation, the **command envelope** and **command ledger**
that carry every host-bound command with a unique id and a fence, the host-side
**receipts** that make duplicate delivery safe, and the opaque
**execution workspace** handle that replaces raw paths on every session route.
It answers: who is allowed to drive a run right now, how a stale driver is
rejected at the execution boundary, what survives a web crash or a supervisor
restart, and how a pre-Stage-A run is folded in. It does **not** own the run
state machine ([runs.md](runs.md)), HITL semantics ([hitl.md](hitl.md)),
crash classification ([reconciliation-gc.md](reconciliation-gc.md)),
worktree creation and promotion ([workspaces.md](workspaces.md)), or the
runner/session model ([sessions.md](sessions.md)). The local default uses
loopback HTTP. [Stage C](#selected-supervisor-stage-c-implemented) adds
placement through operator-configured private endpoints and makes the
selected supervisor the repository and workspace owner. Runtime events
and data use the path-free Stage B contract. Managed enrollment and relay
remain Stage D.

The assignment, command, receipt, and opaque workspace contracts remain this
domain's authority. Runtime event and file metadata are now owned by the
manager-side [execution event plane](execution-event-plane.md),
[prompt lifecycle](execution-prompt-lifecycle.md), and
[runtime-object plane](execution-runtime-objects.md); the bounded
[data-plane cutover](execution-data-cutover.md) removed legacy fallback.

## Domain entities

- **Execution host** — one row in `execution_hosts` per registered host.
  Stage A has exactly one non-retired `kind='local_direct'` row (partial
  unique index `execution_hosts_local_active_uq`). Identity is `host_key`
  (`eh_<uuid>`, supervisor-minted, or the `MAISTER_EXECUTION_HOST_KEY` pin);
  `last_boot_id` marks the supervisor process incarnation; `readiness ∈
{unknown, ready, unavailable}` + `readiness_reason`; `capabilities =
{protocolVersion, supervisorVersion, adapters[]}`. The supervisor URL is
  transport configuration (`MAISTER_SUPERVISOR_URL`) read at call time by the
  local-direct transport — never stored on the row.
  The host's outbox-pressure record — a row of `execution_host_pressure`
  (`pressured_since`, `unacknowledged_at_start`; migration `0182`) that exists
  while the manager last saw the host refuse new work (a refusal naming a
  host-wide outbox limit, or a health sample whose `newWorkRefusedBy` is set,
  inserts it; only a sample reporting `newWorkRefusedBy: null` deletes it) — is
  the manager's copy of the host's admission state (Implemented — ADR-183,
  amended 2026-09-28). It is a separate table so the
  `execution_hosts` row keeps the shape the staged upgrade reads.
- **Host state store** — the supervisor-private `node:sqlite` file
  `<MAISTER_EXECUTION_HOST_STATE_DIR>/state.sqlite` (default
  `<MAISTER_RUNTIME_ROOT>/.maister/execution-host/`) holding
  `host_identity`, `run_fences`, `workspaces`, `command_receipts`, durable
  runtime-event streams/outbox, the private runtime-object registry and
  `session_process_obligations` (schema `user_version` 16 with guarded in-place
  upgrades). Exact native-exit retirement and retained uncertain ownership
  follow the [supervisor ownership contract](../supervisor.md#execution-host-state-store).
  The web tier never reads it.
- **Execution assignment** — one row in `execution_assignments` per
  `(run, epoch)`: `state ∈ {active, superseded, released}`,
  `placement_reason` (ten tokens), the optional `execution_workspace_id` +
  `workspace_adopted_at` handle, `superseded_by_id`, `released_reason`,
  `ended_at`. `runs.execution_assignment_id` points at the LATEST minted
  assignment — it may be `released`; only `execution_assignments.state` says
  which one is active. `run_sessions.execution_assignment_id` (updated per
  spawn) and
  `node_attempts.execution_assignment_id` (stamped at attempt start,
  immutable) attribute sessions and attempts. ERD:
  [`../db/execution-hosts-domain.md`](../db/execution-hosts-domain.md).
- **Epoch** — `execution_assignments.epoch ≥ 1`, strictly increasing per
  run, minted in the same transaction as the placement CAS. It is the
  driver-ownership generation: session switches inside one `runFlow`,
  gate chat on a live session, and prompt turns reuse the current epoch.
- **Fence** — `{hostKey, assignmentId, assignmentEpoch, runId}` on every
  enveloped command. The host keeps the per-run high-water in
  `run_fences(run_id, assignment_id, epoch)` and rejects `epoch <
high-water` with 409 `FENCED`. Rules in order: `host_mismatch` →
  `run_mismatch` → `assignment_fenced` → `assignment_mismatch` — the run
  binding is checked BEFORE the epoch, so a wrong-run fence can never advance
  or evict another run.
- **Command** — one row in `execution_commands` (the wire `command.id`):
  `kind` (eight tokens), `assignment_epoch`, `target_session_id?`, a
  `payload` projected through a per-kind ALLOW-list (ids, names, adapter/
  model, counts, `has*` flags — nothing else is stored), `state ∈ {queued,
delivering, accepted, succeeded,
failed, fenced}`, `attempts` / `max_attempts` / `next_attempt_at`,
  `delivering_since`, `accepted_at`, `completed_at`, `result`, `last_error`,
  `driverless`.
- **Command envelope** — `{ command: {id, kind, issuedAt}, fence: {…},
payload: {…} }`, the JSON body of every host-bound mutating route; the
  session id stays in the URL. Wire schema: `CommandEnvelope` in
  [`../api/supervisor.openapi.yaml`](../api/supervisor.openapi.yaml).
- **Receipt** — a host-side `command_receipts` row `(command_id, run_id,
kind, epoch, phase ∈ {accepted, completed, rejected}, http_status,
body_json, received_at, completed_at)`; readable through
  `GET /commands/{commandId}` (which adds the process-memory `inflight`
  flag). Legacy `accepted` + `inflight:false` can identify a lost request,
  but cannot prove that its adapter exited. Prompt recovery may fold
  `turn_lost`; an unresolved create retains its original command until the
  host proves retirement. Terminal receipts replay verbatim on a duplicate id
  with `X-Maister-Command-Replayed: true`.
- **Execution workspace handle** — `executionWorkspaceId = "ws_<uuid>"`,
  host-scoped, keyed `(runId, realpath)` among ACTIVE rows of the host's
  `workspaces` table (partial unique index `workspaces_active_uq WHERE
released_at IS NULL`; a released row stays as history) with `kind ∈
{git_worktree, repo_checkout, directory}`, `path`, `repo_path?`, `run_dir`,
  `context_mounts?`, `adopted_at`, `released_at?`. Minted by
  `POST /workspaces/adopt` — the ONLY path-bearing route.
- **Bound client** — the web-side `BoundClient` returned by
  `executionHosts.forAssignment(assignment)` / `executionFor(runId,
{assignmentId})`: every method is a thin wrapper over one `issue()` that
  writes the ledger row, delivers through the `ExecutionHostTransport`, and
  acknowledges. Drivers bind by assignment: every claim transition returns
  the assignment it minted and the driver binds THAT row; the graph runner
  reads `runs.execution_assignment_id` at entry and binds that id lazily at
  the first agent-kind need. `forRun(runId)` (no id) is for non-driver
  callers (HITL respond, sweeper, node interrupt): it binds the ACTIVE
  assignment; with `teardown:true` the newest one even if `released`; for a
  run that was NEVER placed (no assignment history) it mints lazily
  (`legacy_backfill`, WARN); for a placed run with no active assignment it
  REFUSES `PRECONDITION {reason:"assignment_missing"}` — a re-entry must mint
  inside its own claim. That re-check runs under the run row lock, so two
  concurrent lazy mints reuse one row instead of superseding.
  `HostAdminClient` (`executionHosts.local()`) serves health/diagnostics/
  admin surfaces, including `checkEnvRefs(names)` over
  `POST /diagnostics/env-refs` (ADR-179) — host env-var PRESENCE by name, never
  a value. It accepts any number of names: it de-duplicates, chunks by the
  route's 64-name cap, and merges the answers back in REQUEST order. MCP
  readiness is its only consumer.

## State machine — host registration

Web startup and each system sweep register all configured hosts. Fresh host
resolution before a launch probes only the selected endpoint. Successful
registration outside a reservation transaction starts that endpoint's canonical
event consumer when the host supports streaming. The
registrar reads `GET /health` and applies this policy under a
`SELECT … FOR UPDATE` of the single non-retired local row. Transitions carry
the log marker they emit.

### Health stream capability (Implemented — P0-7, 2026-09-22)

`GET /health` without `includeStream`, or with the one literal value `false`,
retains the pre-P0-7 response byte shape so an older strict web can register a
newer supervisor. A new web calls `GET /health?includeStream=true`. An older
supervisor ignores that unknown query key and returns the legacy body; absence
of `stream` therefore means unsupported/unknown, never caught up. Empty,
repeated, or non-literal values are `409 PRECONDITION` with
`details.reason="health_query_invalid"`. An opt-in storage failure is `503
EXECUTOR_UNAVAILABLE`; the host must not omit the block and impersonate an old
binary.

The additive block is
`{streamId,headSequence,unacknowledgedCount,retainedCount,pressured,oldestUnacknowledgedAgeMs}`,
plus (Implemented — ADR-167 amendment 2026-09-25) `subscriberPauses` and
`closes: {disconnect, protocol, floor, shutdown}`: how often a
`GET /runtime-events` subscriber was paused because its socket stopped
draining, and why its connections closed, counted since boot. The host always
emits both inside the block; the web parser treats them as optional so an older
host still parses, and reads their absence as unknown. They are transport
telemetry — no lag verdict or lifecycle decision reads them.

`pressured` is the unacknowledged-lane outbox bit and nothing else — the
manager is behind (Implemented — ADR-183); runtime-file and physical storage
pressure refuse admissions on their own and never set it. The block also
carries `pressure: {since, unacknowledgedCountAtStart,
unacknowledgedBytesAtStart, episodes}` while `pressured` is true and `null`
otherwise — the host's own episode record (SQLite v14). The web parser treats
`pressure` as optional (an older host omits it); the `system_sweep` observation
copies it into the manager's pressure record.
`newWorkRefusedBy` (Implemented — ADR-183 amendment 2026-09-28) names the first
host-wide outbox limit a `session.create` without output bindings or a
`session.prompt` would meet right now, in the order an admission checks them —
`physical` (SQLite headroom, recomputed on read), `unacknowledged` (the
pressure bit), `retained` (retained rows at the hard budget) or `control` (the
control partition cannot fund a new producer wallet) — and is `null` when it
would meet none. It is what the
manager's admission fence follows; `pressured` stays the episode bit. The web
parser treats it as optional: an older host omits it and the manager falls back
to `pressured`.
`headSequence` is the last committed sequence (`next_sequence - 1`), encoded as
a canonical nonnegative decimal string bounded by signed BIGINT, and is `null`
only for a never-written stream. Purging ACKed rows cannot reduce it. Counts and
age are safe nonnegative integers, `unacknowledgedCount <= retainedCount`, and
age is `null` exactly at zero backlog. Age comes from the oldest row after the
logical ACK boundary, not from raw `acknowledged_at`: lazy ACK ranges update the
stream boundary without rewriting every event. A backwards host wall clock is
reported as age zero with a diagnostic warning.

The supervisor's response shape is pinned by a strict schema
(`SupervisorHealthResponseSchema`) that every body this route emits is asserted
against in the host's own integration suite, so an unknown output field is a
test failure rather than a silent addition. The web consumer keeps known-field
validation but passes unknown response/stream fields for forward compatibility.
This tolerance is confined to health; command envelopes remain strict. The
health read is three bounded SQLite statements — resolve the current stream,
read its row, then aggregate the counter/budget rows over the existing
`(stream_id, sequence_sort_key)` replay index. It decodes no event body and
reads no runtime file.

An opt-in snapshot failure answers a typed `503 EXECUTOR_UNAVAILABLE`; it never
omits the block to impersonate an older host. `details.reason` separates the two
causes: `runtime_storage_unavailable` means storage needs repair, while
`stream_health_unavailable` means only the telemetry snapshot is inconsistent.
Readiness never depends on either — the registrar and every command path probe
`/health` WITHOUT `includeStream`, so a telemetry fault cannot refuse a launch;
only the status pill and the lag collector request the block.

```mermaid
stateDiagram-v2
    [*] --> none
    none --> registered : health OK, no active local row — insert (execution-host-registered)
    registered --> registered : same key — touch last_seen_at, last_boot_id, capabilities, readiness=ready — a changed bootId logs execution-host-restarted and returns restarted=true, nothing else
    registered --> retired : different key AND old row owns zero active assignments of driver-owned runs (execution-host-retired-idle)
    retired --> registered : new row inserted for the new key
    registered --> refused : different key AND old row still owns driver-owned runs — rows unchanged, readiness=unavailable, readiness_reason=identity_changed (execution-host-identity-mismatch)
    refused --> refused : every resolution re-applies the full policy — one readiness write + one ERROR log per 30 s window per host
    refused --> registered : the old key is pinned on the new supervisor (touch / restart)
    refused --> retired : the listed runs stopped or abandoned — the old row owns nothing, retire+insert
    registered --> unavailable : health unreachable or malformed — readiness=unavailable at most once per 30 s
    unavailable --> registered : health OK again with the same key (touch / restart)
    unavailable --> retired : health OK with a different key AND the old row owns nothing — retire+insert
    unavailable --> refused : health OK with a different key AND the old row still owns driver-owned runs
```

The resolver (`localHost()`) performs the idempotent data-plane activation —
one health call per 30 s window, single-flight under concurrency — and never
awaits a domain sweep: a
`restarted:true` registration is only logged, and the periodic `system_sweep`
reconcile (≤ 60 s) classifies the runs the old process owned. "Owns" means an
`active` assignment of a run in a driver-owned status (`Pending | Running |
NeedsInput`) — the same set the sweep backstop never releases. While
`refused` or `unavailable`, every command issue fails `EXECUTOR_UNAVAILABLE`
(`details.reason="host_identity_mismatch"` for the refused case, else the
readiness reason); launches keep today's 503 behavior. The `refuse` branch is
throttled exactly like `unavailable`: one readiness write and one
`execution-host-identity-mismatch` ERROR log per 30 s window per host.

## State machine — execution assignment

```mermaid
stateDiagram-v2
    [*] --> active : mintAssignment in the placement CAS tx (epoch = max+1, runs.execution_assignment_id set)
    active --> superseded : a later mint for the same run (superseded_by_id, ended_at)
    active --> released : releaseAssignmentForRun (released_reason, ended_at) — advisory
    superseded --> [*]
    released --> [*]
```

A later mint supersedes only the ACTIVE row; a `released` row stays
`released`, its `released_reason` (`checkpointed`, `crashed`, `abandoned`,
`run_terminal`, `sweep`, …) kept as history, so a run's assignment chain
reads as a sequence of generations. `released` is advisory for fencing: the
host fences by epoch, not by state. The `system_sweep` backstop releases an
`active` assignment older than 60 s only when its run is in a status with no
owned driver — `NeedsInputIdle | HumanWorking | WaitingOnChildren | Review |
Crashed | Done | Abandoned | Failed` (`released_reason='sweep'`, WARN once);
`Pending` (a queued launch/recover whose claim already minted the assignment
for the driver that will pick it up), `Running`, and `NeedsInput` are OWNED
and never released.

## State machine — command

The `execution_commands.state` FSM. Every transition is a CAS
(`UPDATE … WHERE id=$1 AND state IN (<expected>) AND attempts=$attempt`); a
late signal for a terminal row logs `command-late-signal` and is ignored.

```mermaid
stateDiagram-v2
    [*] --> queued : issue() — row committed BEFORE any wire call
    queued --> delivering : claim (attempts+1, delivering_since)
    delivering --> succeeded : 2xx on an immediate kind
    delivering --> accepted : prompt — the SSE session.command accepted signal (the only one)
    delivering --> queued : unknown-outcome failure while attempts below max (next_attempt_at backoff) — a driverless kind stays queued after ONE unknown outcome (delivery_deferred, recovery re-delivers)
    delivering --> queued : recovery — a delivering row the host has NO receipt for (then the W1 rules)
    delivering --> failed : definitive error OR attempts exhausted
    delivering --> fenced : 409 FENCED
    accepted --> succeeded : HTTP 200 OR SSE session.command completed OR receipt completed
    accepted --> failed : completion error, receipt turn_lost, or an accepted row with no receipt (receipt_missing)
    accepted --> fenced : FENCED rejection receipt OR SSE session.command completed with status fenced
    queued --> fenced : assignment not admissible at delivery time (no wire call)
    queued --> failed : startup recovery of a non-driverless kind (ORPHANED)
    succeeded --> [*]
    failed --> [*]
    fenced --> [*]
```

## Process flows

**Implemented for direct Darwin developer sessions under [ADR-253](../decisions/adr-253.md) (installed-service and Linux qualification remain `Planned`).** On a protected create, require the selected supervisor to bind the original command, store, boot and capability digest to a native execution. A positive handshake alone cannot make the session usable. See [intent and proof](execution-isolation.md#native-application-and-public-evidence).

### Bootstrap and registration

The supervisor opens its state store before registering routes; the web tier
registers the host it finds at `MAISTER_SUPERVISOR_URL` before any recovery
sweep runs.

```mermaid
sequenceDiagram
    autonumber
    participant SUP as Supervisor (main.ts)
    participant ST as Host state store (sqlite)
    participant WEB as Web instrumentation-node.ts
    participant PG as Postgres
    SUP->>ST: openHostState(stateDir, pin?)
    alt no stored key
        ST-->>SUP: mint eh_<uuid> (or store the pin)
    else stored key == pin or no pin
        ST-->>SUP: stored key
    else stored key != pin
        ST-->>SUP: HostKeyConflictError
        SUP->>SUP: fatal execution-host-key-conflict, exit 1
    end
    SUP->>SUP: bootId = randomUUID() — registerRoutes() — listen
    WEB->>WEB: migrations check
    WEB->>SUP: GET /health
    SUP-->>WEB: 200 {…, host:{hostKey, bootId, protocolVersion}}
    WEB->>PG: SELECT … FOR UPDATE active local_direct row
    WEB->>PG: apply registration policy (insert / touch / restart / retire+insert / refuse) — never a domain sweep
    WEB->>SUP: open canonical event stream after successful registration
    WEB->>WEB: recoverExecutionCommands({graceMs:0})
    WEB->>WEB: reportLegacyActiveRuns() — legacy-runs-unplaced, once per run
    WEB->>WEB: runResumeRecoverySweep → runTakeoverReturnRecoverySweep → runReconcileSweep
```

### Launch → lazy adoption → create → prompt → completion signals

The first supervisor call for a flow run happens inside `runAgentStep`. The
assignment is minted in the run-INSERT transaction of `launchRun`; the
workspace is adopted lazily before the first `session.create` of that
assignment.

```mermaid
sequenceDiagram
    autonumber
    participant DRV as Driver (runner-agent)
    participant LED as Ledger (execution_commands)
    participant TR as Local-direct transport
    participant SUP as Supervisor
    participant AD as Adapter
    DRV->>LED: launch tx: runs + run_sessions + mintAssignment(epoch 1, launch) — the claim returns the minted row, the driver binds forAssignment(minted)
    DRV->>LED: issue workspace.adopt (queued)
    LED->>TR: deliver (delivering)
    TR->>SUP: POST /workspaces/adopt {envelope, payload:{runId, projectSlug, kind, path, repoPath?, contextMounts?}}
    SUP->>SUP: fence check → validate path per kind (+ every contextMounts[] entry as a repo checkout) → reuse the ACTIVE handle for (runId, realpath) or mint a new one
    SUP-->>TR: 200 {executionWorkspaceId, kind, replayed:false}
    TR-->>LED: ack tx: succeeded + assignment.execution_workspace_id
    DRV->>LED: issue session.create (queued)
    LED->>TR: deliver
    TR->>SUP: POST /sessions {envelope, payload:{executionWorkspaceId, stepId, executor, …}}
    SUP->>SUP: fence → receipt lookup → resolveForSession(handle) → spawn
    SUP->>AD: child_process.spawn + ACP initialize / session-new
    AD-->>SUP: acpSessionId
    SUP-->>TR: 201 {sessionId, pid, acpSessionId}
    TR-->>LED: ack tx: succeeded + run_sessions.host_session_id/acp_session_id/execution_assignment_id + node_attempts.execution_assignment_id
    DRV->>LED: issue session.prompt (queued)
    LED->>TR: deliver
    TR->>SUP: POST /sessions/{id}/prompt {envelope, payload}
    SUP-->>TR: SSE session.command {phase:accepted}
    TR-->>LED: accepted_at
    SUP->>AD: session/prompt
    AD-->>SUP: stopReason
    SUP->>SUP: write receipt (completed)
    SUP-->>TR: SSE session.command {phase:completed, status:succeeded, result:{stopReason}}
    SUP-->>TR: HTTP 200 {stopReason}
    TR-->>LED: first durable signal wins → succeeded — the late fold is a no-op (command-late-signal)
    LED-->>DRV: PromptHandle.completion resolves {stopReason}
```

### HITL respond through the ledger (Phase 1 / Phase 2)

The permission-response route keeps its two-phase shape; the supervisor side
effect is a `session.input` command whose row is written in the Phase-1
transaction.

```mermaid
sequenceDiagram
    autonumber
    participant UI as Operator
    participant RT as POST /api/runs/{runId}/hitl/{id}/respond
    participant PG as Postgres
    participant TR as Bound client
    participant SUP as Supervisor
    UI->>RT: {optionId}
    RT->>TR: executionHosts.forRun(runId) — binds the ACTIVE assignment, never mints an epoch
    RT->>PG: Phase 1 tx: SELECT hitl_requests FOR UPDATE, guard status, store response, INSERT execution_commands(session.input, queued)
    RT->>TR: deliver session.input {action:select, requestId, optionId}
    TR->>SUP: POST /sessions/{id}/input {envelope, payload}
    alt 200
        SUP-->>TR: {ok:true}
        TR->>PG: Phase 2 tx: hitl_requests.responded_at + command succeeded (+ _audit.deliveredOptionId when a replay result differs)
        RT-->>UI: 200
    else 503 / network (unknown outcome)
        TR->>TR: retry the same command id up to budget
        TR->>PG: failed — responded_at stays NULL
        RT-->>UI: 503 — the user's retry issues a NEW command
    else 404 / 410
        TR->>PG: failed (terminal) — the existing terminal mapping applies
        RT-->>UI: 410
    end
    Note over RT,SUP: every persist-failure path still cancels — now as a session.input{action:cancel} command (no hidden deferred)
```

### Keepalive checkpoint → idle → resume mint → stale checkpoint FENCED → old driver yields

The end-to-end fencing scenario: a driver whose assignment generation has
ended is rejected at the host and writes nothing.

The same teardown can also start on the host itself, when a pending permission
outlives the absolute cap (Implemented — ADR-180). That variant has no
`session.checkpoint` command and no fence — the first two steps below are simply
absent — and the sweeper's later `POST /sessions/{s1}/checkpoint` normally meets
a `404` because the registry entry was removed after its 30 s terminal grace.
Everything from the `session.exited{reason:checkpoint}` line onwards is
identical.

```mermaid
sequenceDiagram
    autonumber
    participant SW as Keepalive sweeper (epoch 1 driver)
    participant RS as Resume path (epoch 2 driver)
    participant LED as Ledger
    participant SUP as Supervisor
    SW->>LED: issue session.checkpoint under assignment A1 (epoch 1)
    LED->>SUP: POST /sessions/{s1}/checkpoint {fence:{A1, epoch 1}}
    SUP-->>LED: 200 {alreadyCheckpointed:false} — SSE session.exited {reason:checkpoint}
    SW->>LED: markCheckpointed → NeedsInputIdle — releaseAssignmentForRun(A1, 'checkpointed')
    RS->>LED: respond → resumeRun claim tx: mintAssignment(A2, epoch 2, resume) — A1 stays released, handle copied forward
    RS->>LED: issue session.create {resumeSessionId} under A2 (adopt skipped — handle present)
    LED->>SUP: POST /sessions {fence:{A2, epoch 2}}
    SUP->>SUP: run_fences[run] = (A2, 2)
    SUP-->>LED: 201
    SW->>LED: a STALE retry: session.checkpoint under A1 (epoch 1)
    LED->>LED: admission: A1 is released and checkpoint is a teardown kind → admitted, goes to the wire
    LED->>SUP: POST /sessions/{s1}/checkpoint {fence:{A1, epoch 1}}
    SUP-->>LED: 409 FENCED {reason:assignment_fenced, commandEpoch:1, hostEpoch:2}
    LED-->>SW: CONFLICT {details.reason:assignment_fenced} — row fenced
    SW->>SW: driver-yielded — no run, attempt, HITL, or scratch write
    Note over SW,SUP: local admission fencing (no wire call) happens only for a superseded row — a stale command issued under an assignment that was still active when the newer mint landed
```

### Web crash windows W1 / W2 / W4 and their recovery

`recoverExecutionCommands()` runs at startup and on every `system_sweep`
pass.

A `session.prompt` only terminalizes from an INGESTED terminal event, so when
the event plane stops, an `accepted` prompt cannot be settled by anyone and the
flow driver re-acquires and yields on every sweep. That is not a reason to
terminalize it on age — the two-sided retirement handshake forbids exactly that,
and a timeout firing while the turn is alive turns a duplicate request into a
second execution. The pass therefore counts and warns (`impasse`) when an open
command sits on a host whose stream is `lost`, and writes no state: the impasse
becomes answerable while the decision stays with the owner. `waitForPromptCompletion`
reads the same signal and yields typed rather than spinning forever on evidence
that cannot arrive.

`BoundClient` captures an assignment. Issuance, delivery and relay reconstruction
check its live Run, host, epoch and operation-specific authority again.
A superseded assignment can delete only its own immutable runtime object under
a matching deletion claim. A released assignment can perform teardown and
specifically authorized retained operations. A stale command already in flight
still encounters the supervisor epoch fence.

Receipt discovery remains available under the original identity after the
assignment ends. Publication, wait HEAD observation and bare release use
`/commands/{id}`. Claimed release and the other Stage C commands use
`/v1/commands/{id}` and stay protected from ordinary retirement. A receipt
authorizes reconciliation of that command only. A retry needs current authority.

```mermaid
sequenceDiagram
    autonumber
    participant REC as recoverExecutionCommands()
    participant LED as Ledger
    participant SUP as Supervisor
    REC->>LED: loadOpenCommands() — ALL open rows (queued | delivering | accepted), paged in (created_at, id) order
    loop each queued row (W1: crashed after queued, before send)
        alt driverless (session.delete, workspace.release)
            REC->>SUP: deliver through the deliverer (idempotent kill / release)
        else any other kind
            REC->>LED: failed {code:ORPHANED} — the existing reconcile handles the run
        end
    end
    loop each delivering row past the grace (W2: crashed after send, before ack)
        REC->>SUP: GET /commands/{id}
        alt receipt completed / rejected
            REC->>LED: one tx: succeeded (or failed / fenced) + the result-derived domain writes (host_session_id, acp_session_id, handle)
        else 404 for a retained create intent
            REC->>LED: keep the command for its owner
        else 404 for a replayable delivery
            REC->>LED: requeue only the observed attempt and transport state, then apply W1
        else runtime_object.delete accepted with no in-flight turn
            REC->>LED: delivering → queued, then redeliver — the host re-runs it against its object row
        end
    end
    loop each accepted row (W4: crashed mid-prompt)
        REC->>SUP: GET /commands/{id}
        alt receipt completed
            REC->>LED: succeeded {stopReason}
        else accepted with inflight:true
            REC->>REC: skip — the turn is still running on the host
        else accepted with no in-flight turn
            REC->>LED: failed {turn_lost} — ADR-177: the attempt closes turn_lost and the run is Crashed, recoverable
        else 404
            REC->>LED: failed {receipt_missing} — an accepted row is never re-sent
        end
    end
```

The grace is 60 s (`delivering_since`, in-flight protection) on the periodic
pass and 0 at startup — no driver of the new process exists yet. There is no
row cap: the pass pages through every open row. W3 (after ack, before the
domain write) is impossible: the ack and the domain writes share one
transaction.

### Supervisor restart

```mermaid
sequenceDiagram
    autonumber
    participant SUP as Supervisor (new process)
    participant ST as Host state store
    participant WEB as Web registrar
    participant SWP as system_sweep (≤ 60 s)
    SUP->>ST: reload host_identity, run_fences, workspaces, command_receipts
    SUP->>SUP: new bootId — live sessions are gone (unchanged behavior)
    WEB->>SUP: GET /health (next resolver call, ≤ 30 s memo)
    SUP-->>WEB: same hostKey, new bootId
    WEB->>WEB: touch — execution-host-restarted, restarted:true — no sweep runs inside the resolver
    SWP->>SWP: runReconcileSweep() classifies the runs the old process owned (Crashed or re-driven)
    Note over SUP,WEB: commands for dead sessions → 404 / 503 as today — a duplicate prompt id whose receipt is accepted with no in-flight promise → 409 PRECONDITION turn_lost
```

The registrar never runs a domain sweep: a resolution that awaited one could
wait on work that itself resolves the host — the deadlock the restart
reconcile was removed for. If the state directory itself is lost, the host
mints a new key (unless pinned) → the registration policy retires the idle
old row or refuses; fences restart at the first command; handles are
re-adopted lazily (`unknown_workspace` / `workspace_released` → one
re-adopt).

### Legacy runs (pre-ADR-166)

A run with `execution_assignment_id = NULL` was never placed, and nothing
places it after the fact: every host session created since the strict flip
belongs to a minted assignment, and the sessions that predate it died with the
supervisor that owned them. `reportLegacyActiveRuns()` (boot + every
`system_sweep`) only makes the survivors visible.

```mermaid
sequenceDiagram
    autonumber
    participant WEB as reportLegacyActiveRuns()
    participant PG as Postgres
    participant REC as Reconcile sweep
    participant KA as Keep-alive sweeper
    WEB->>PG: runs WHERE execution_assignment_id IS NULL AND status IN (Running, NeedsInput)
    WEB->>WEB: log legacy-runs-unplaced ONCE per run — no mint, no host call
    REC->>PG: Running legacy run with no live session → Crashed (or re-driven per the reconcile rules) — its next placement mints epoch 1
    KA->>PG: NeedsInput legacy run past keepalive_until → checkpoint through forRun(runId)
    KA->>PG: ensureAssignment(runId, legacy_backfill) — WARN legacy-run-assigned-lazily, epoch 1 (X-EH-18)
    Note over WEB,KA: parked or queued statuses are untouched — their next placement mints. ensureAssignment mints ONLY for a run with no assignment history — a placed run with no active assignment is refused PRECONDITION assignment_missing. Deleted in Stage C.
```

At upgrade, restart the supervisor FIRST (drain recommended): live
pre-ADR-166 sessions die with the old process (X-EH-23), and in-flight runs
follow the supervisor-restart semantics above — there is no backfill. Runs
that finished before the upgrade keep `NULL` forever. `ensureAssignment` stays
a Stage-C deletion obligation (ADR-166 D9).

## Command kinds, routes, and completion signals

| Kind                 | Route                            | Effect                                                                                                           | Duration     | Completion signal(s)                                                                                          |
| -------------------- | -------------------------------- | ---------------------------------------------------------------------------------------------------------------- | ------------ | ------------------------------------------------------------------------------------------------------------- |
| `workspace.adopt`    | `POST /workspaces/adopt`         | register path → handle (idempotent on `(runId, realpath)` among ACTIVE handles; a released path mints a NEW one) | immediate    | HTTP 200                                                                                                      |
| `workspace.release`  | `DELETE /workspaces/{id}`        | unregister handle                                                                                                | immediate    | HTTP 200                                                                                                      |
| `session.create`     | `POST /sessions`                 | spawn + ACP handshake                                                                                            | ≤ 60 s       | HTTP 201 `{sessionId, pid, acpSessionId, steeringSupported}`                                                  |
| `session.prompt`     | `POST /sessions/{id}/prompts`    | start a turn                                                                                                     | long         | SSE `session.command{accepted}` → HTTP 200 `{stopReason}` and/or SSE `session.command{completed}` and receipt |
| `session.input`      | `POST /sessions/{id}/input`      | resolve a deferred                                                                                               | immediate    | HTTP 200                                                                                                      |
| `session.steer`      | `POST /sessions/{id}/steer`      | inject a message into the active owned turn (ADR-182)                                                            | ≤ 30 s       | HTTP 200 `{outcome:"injected", parentCommandId, latencyMs}` + SSE `session.command{completed}` and receipt    |
| `session.cancel`     | `POST /sessions/{id}/cancel`     | ACP cancel                                                                                                       | immediate    | HTTP 200                                                                                                      |
| `session.checkpoint` | `POST /sessions/{id}/checkpoint` | cancel deferreds + SIGTERM + wait                                                                                | ≤ kill grace | HTTP 200 + SSE `session.exited{reason:"checkpoint"}`                                                          |
| `session.delete`     | `DELETE /sessions/{id}`          | SIGTERM/SIGKILL                                                                                                  | ≤ kill grace | HTTP 204 + SSE `session.exited`                                                                               |

`session.checkpoint` is the only kind whose **effect** also has a host-internal
producer (Implemented — ADR-180). When a pending permission outlives the host's
absolute `MAISTER_PERMISSION_MAX_HOURS` cap, the supervisor performs the same
teardown — cancel every open deferred, `markIntentionalShutdown("checkpoint")`,
`SIGTERM`, wait the kill grace — and emits the same
`session.exited{reason:"checkpoint"}` (with an advisory `cause:"permission_cap"`
on the payload). It is **not a command**: it mints no `command.id`, carries no
fence, writes no ledger row and no receipt, and a failing teardown is logged
rather than returned to anyone. Consequently the checkpoint **admission** event
a manager would use as an ordering witness does not exist on that path, which is
why the permission-handoff ORDERING proof also accepts the terminal event
itself. A later `session.checkpoint` the host merely acknowledges as already
parked (`alreadyCheckpointed: true`) did not cause the park: its admission sits
after the session's own checkpoint terminal, so it yields to that terminal —
it orders a prompt only for a session that ended on its own. The agent idle
claim resumes on the terminal witness with a null `checkpointCommandId`; the
flow handoff grant still names a command row, so a flow run the host parked
re-prompts through the ordinary resume claim rather than handing a historical
result forward.

Unknown-outcome retry budgets (same command id): adopt 3 (0.5 s·2ⁿ), create 3
(1 s·2ⁿ), prompt 3 before acceptance / 0 after, input 3, steer 3 (0.5 s·2ⁿ),
cancel 3, checkpoint 3, delete 3 (`driverless`), release 3 (`driverless`).
Transport timeouts: adopt 10 s, create 60 s, input/cancel 10 s, steer 45 s,
checkpoint/delete 30 s, prompt none. The steer's 45 s exceeds the host's own
bound on a steer (`STEER_ACP_TIMEOUT_MS`, 30 s, waiting on an earlier steer
of the session included), so a live host answers first — `injected` or a
definitive refusal; a dead host or network leaves an unknown outcome the
receipt decides (Implemented — ADR-182).

## Command admission by assignment state

| Assignment state | Admitted kinds                                                                                                                 | Otherwise                    |
| ---------------- | ------------------------------------------------------------------------------------------------------------------------------ | ---------------------------- |
| `active`         | commands satisfying their operation-specific authority                                                                                                                     | —                            |
| `released`       | teardown, including `runtime_object.delete` and input cancellation, or a validated retained operation | local `fenced`, no wire call |
| `superseded`     | scoped deletion of the original immutable runtime object only                                                                                                                           | local `fenced`, no wire call |

`session.create`, `session.prompt`, `session.steer`, `session.input{select}`,
and `workspace.adopt` require `active`. A parked orchestrator may checkpoint under
a released assignment. The supervisor independently fences any in-flight
teardown that arrives after a newer epoch.

## Host refusal table (reason tokens)

`SupervisorErrorBody.details.reason` is the discriminator; tests assert the
token, never the message.

| Rule (in order)                                                          | HTTP / code        | `details.reason`                                                                                                                                                                                                                                           | Web sees                                                        |
| ------------------------------------------------------------------------ | ------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------- |
| `fence.hostKey ≠` own key                                                | 409 `PRECONDITION` | `host_mismatch`                                                                                                                                                                                                                                            | `PRECONDITION` (details passed through)                         |
| `fence.runId ≠` the session's / handle's run                             | 409 `PRECONDITION` | `run_mismatch`                                                                                                                                                                                                                                             | `PRECONDITION`                                                  |
| `fence.assignmentEpoch <` stored high-water                              | 409 `FENCED`       | `assignment_fenced` (+ `runId`, `commandEpoch`, `hostEpoch`)                                                                                                                                                                                               | `CONFLICT {details.reason:"assignment_fenced"}` → driver yields |
| epoch equal, `assignmentId` differs                                      | 409 `PRECONDITION` | `assignment_mismatch`                                                                                                                                                                                                                                      | `PRECONDITION`                                                  |
| duplicate prompt id, legacy receipt `accepted`, no in-flight (host restarted mid-turn) | 409 `PRECONDITION` | `turn_lost`                                                                                                                                                                                                                                                | `failed{turn_lost}`                                             |
| `executionWorkspaceId` unknown                                           | 409 `PRECONDITION` | `unknown_workspace`                                                                                                                                                                                                                                        | positive retirement proof permits one re-adopt and a NEW create                      |
| handle released                                                          | 409 `PRECONDITION` | `workspace_released`                                                                                                                                                                                                                                       | positive retirement proof permits one re-adopt and a NEW create                      |
| adopt path violates the kind matrix                                      | 409 `PRECONDITION` | `workspace_rejected` + `rule ∈ {relative_path, parent_segment, not_found, outside_roots, symlink_escape, gitdir_mismatch, not_a_repo, repo_path_mismatch, inside_state_dir, outside_workspace, owner_mismatch}` (+ `mount` when a `contextMounts[]` entry is the offender) | `PRECONDITION`                                                  |
| legacy path field after the strict flip                                  | 409 `PRECONDITION` | `legacy_field` + `field`                                                                                                                                                                                                                                   | `PRECONDITION`                                                  |
| envelope absent after the strict flip                                    | 409 `PRECONDITION` | `missing_envelope`                                                                                                                                                                                                                                         | `PRECONDITION`                                                  |
| receipt write failed after executing                                     | 500 `ACP_PROTOCOL` | —                                                                                                                                                                                                                                                          | definitive failure; reconcile catches an orphan session         |
| steer: the connection did not advertise steering                         | 409 `CONFLICT`     | `steer_unsupported` (+ `parentCommandId`)                                                                                                                                                                                                                  | `CONFLICT` → the message is queued (ADR-182)                    |
| steer: `parentCommandId` is not the active prompt, or the adapter answered anything but `injected` | 409 `CONFLICT`     | `steer_no_active_turn` (+ `parentCommandId`, `activePromptCommandId`, `adapterOutcome`)                                                                                                                                                 | `CONFLICT` → the message is queued                              |
| steer: the adapter did not answer within `STEER_ACP_TIMEOUT_MS` (30 s)   | 409 `CONFLICT`     | `steer_timeout` (+ `parentCommandId`)                                                                                                                                                                                                                      | `CONFLICT` → the message is queued                              |
| input: no pending deferred, the session parked intentionally (checkpoint) | 410 `HITL_TIMEOUT` | `session_checkpointed` (ADR-180) | the web parks the run through the shared CAS and resumes it (202); the answer is kept |
| input: no pending deferred, the entry is `crashed` or `exited` and not parking (inside the 30 s removal grace) | 410 `HITL_TIMEOUT` | `session_ended` | the web keeps the answer, writes no run state and answers 409 `CONFLICT {reason:"session_ended"}` (ADR-177 2026-09-26) |
| input: no pending deferred for `requestId` on a `live` entry          | 410 `HITL_TIMEOUT` | `permission_not_pending` | the web closes the HITL row and its response assignment in one transaction and answers 410 (409 `session_ended` instead over a dead incarnation); the run is untouched |
| `new_work` / `producer` admission (`session.create`, `session.prompt`, `workspace.adopt`, runtime-object reserve/upload) while unACKed rows are at the soft budget, retained rows at the hard budget, physical SQLite headroom is short, or (create only) the control partition cannot fund the producer wallet | 409 `PRECONDITION` | `event_outbox_backpressure` + `details.outboxLimit` `unacknowledged` / `retained` / `physical` / `control` | `failed{event_outbox_backpressure}`; the manager sets its pressure record and yields `EXECUTOR_UNAVAILABLE {reason: "host_pressured"}` — a create or prompt parks the run (ADR-183) |
| `resolve` admission (`session.input`, `session.steer`) while retained rows are at the hard budget or physical SQLite headroom is short — never at soft | 409 `PRECONDITION` | `event_outbox_backpressure` + `outboxLimit` `retained` / `physical` | `failed`; a permission answer stays retryable (`respondedAt` NULL, 503 to the operator). Since ADR-184 an open prompt pins nothing, so the hard budget means the manager is behind: a retry is admitted once it catches up and the retained-pressure prune brings retained rows back under hard; if the keep-alive checkpoint parks the run first, ADR-180's checkpointed-permission resume delivers the stored answer |
| `teardown` admission (`session.cancel`/`checkpoint`/`delete`, `workspace.release`, `runtime_object.delete`) | 409 `PRECONDITION` only from the producer wallet itself | `event_outbox_backpressure` + `outboxLimit: "wallet"` — never from pressure itself: a session teardown is refused only when another teardown of the same wallet is in progress, while pressured when an already-admitted step arrives under a new command id (replay the original id), or when the wallet's credit cannot fund one more step | — |

The first four rows are the fence, evaluated in that order: the run binding
is checked BEFORE the epoch, so a wrong-run fence can never advance or evict
another run's sessions. Rejection messages carry the offending path, never
the configured roots. `FENCED → CONFLICT`; every other supervisor code keeps
its existing mapping. The three steer refusals mint the `CONFLICT` code on the
session routes (command retirement's ineligible answer is the other
`CONFLICT`); they are definitive (never retried) and are checked in order:
session live, advertisement, active prompt, then the ACP call (Implemented —
ADR-182). The tokens the web mints itself
(`host_identity_mismatch`, `assignment_missing`, `delivery_deferred`,
`receipt_lookup_failed`, …) never travel the wire — their table is in
[`../error-taxonomy.md`](../error-taxonomy.md#execution-host-contract-implemented--adr-166).

## Web-side classification per attempt

| Host response                                                                | Class                                                                                                                                                                                                                                                                                                                              | Ledger row             | Caller sees                                                                                                                                |
| ---------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------- | ------------------------------------------------------------------------------------------------------------------------------------------ |
| network error, timeout, non-JSON 5xx (outcome UNKNOWN)                       | retry the SAME command id up to budget, then `failed`                                                                                                                                                                                                                                                                              | `queued` + backoff     | `EXECUTOR_UNAVAILABLE` after budget                                                                                                        |
| parsed 503 `EXECUTOR_UNAVAILABLE` (definitive, excluding unresolved create)                               | `failed`; the caller's own retry issues a NEW command (sweeper tick, user retry)                                                                                                                                                                                                                                                   | `failed`               | `EXECUTOR_UNAVAILABLE`                                                                                                                     |
| 409 `FENCED`                                                                 | terminal                                                                                                                                                                                                                                                                                                                           | `fenced`               | `CONFLICT {details.reason:"assignment_fenced"}`                                                                                            |
| 404 / 410 / 409 `PRECONDITION` (excluding unresolved create)                                  | terminal                                                                                                                                                                                                                                                                                                                           | `failed`               | existing per-endpoint mapping, `details` passed through                                                                                    |
| 409 `PRECONDITION unknown_workspace` / `workspace_released` on create        | terminal for this command                                                                                                                                                                                                                                                                                                          | `failed`               | one re-adopt + a NEW create only after positive failed-create retirement proof                                                                                                                |
| 409 `PRECONDITION event_outbox_backpressure` (host pressure, ADR-183)        | terminal for this command; BEFORE the rethrow the deliverer (`isHostPressureRefusal` → `recordHostPressureRefusal`) inserts the `execution_host_pressure` row (`now()`, ON CONFLICT DO NOTHING) — in `deliverCommand`, and for an async prompt only when the receipt lookup proves no receipt exists — unless `details.outboxLimit` is `wallet` (a per-command refusal closes no fence) | `failed` (row keeps the host's verbatim error) | `EXECUTOR_UNAVAILABLE {reason: "host_pressured", hostReason, commandId}`; drivers park on it |
| driverless kind (`session.delete`, `workspace.release`), ONE unknown outcome | the row stays `queued` for the recovery pass — the caller is not held through the retry budget                                                                                                                                                                                                                                     | `queued`               | `EXECUTOR_UNAVAILABLE {details.reason:"delivery_deferred"}`                                                                                |
| prompt after `accepted`: transport failure                                   | receipt lookup retried up to 5× (0.5 s·2ⁿ), `failed{receipt_lookup_failed}` after that; `completed` → `succeeded{stopReason}`; `rejected` → `failed` / `fenced`; `accepted` + `inflight:true` → the SAME id is re-sent ONCE to join the turn; `accepted` + `inflight:false` → `failed{turn_lost}`; 404 → `failed{receipt_missing}` | as looked up           | `stopReason` when completed; `EXECUTOR_UNAVAILABLE` (`receipt_lookup_failed`) or `ACP_PROTOCOL` (`turn_lost`, `receipt_missing`) otherwise |
| ledger write fails mid-turn                                                  | logged `command-ledger-write-failed`; the turn's outcome still reaches the driver; the next recovery pass folds the row from the host receipt                                                                                                                                                                                      | unchanged until folded | the turn's own outcome; `ACP_PROTOCOL {details.reason:"ledger_write_failed"}` only when the ledger error is the first settling signal      |

An unresolved `session.create` is an exception to the terminal/retry rows above.
`owned-session-create.ts` and command recovery retain the exact command while
its receipt is accepted, including legacy `inflight:false` and v2 evidence.
A missing receipt can precede the first POST. Generic recovery leaves the
intent with the owner even at startup. Unless non-delivery is proven, the
owner protects the in-flight attempt for the full 60-second create timeout.
After that deadline a direct owner may reclaim the same command ID after a
missing receipt. An outbound owner still requires receipt reconciliation.
A stale missing receipt cannot authorize replay of a newer attempt.
A restart-generated `rejected{turn_lost}` is also insufficient to authorize a
replacement or workspace cleanup: the old adapter can outlive the supervisor.
A replacement requires positive host retirement proof bound to the original
create, run, assignment and epoch; an unstamped historical rejection remains
unproven. The host proves pre-spawn refusal or confirmed process retirement;
missing registry entries, elapsed time and a Supervisor restart are not that
proof. A verified OS boot change following durable identity capture can retire
the earlier ownership under the supervisor contract; a changed Supervisor boot
ID or PID namespace alone cannot.
The [supervisor receipt contract](../supervisor.md#command-envelope-fences-and-receipts-implemented--adr-166)
owns the witness and late-settlement rules; [agent preparation](agent-preparation.md)
owns its cleanup use.

## Host pressure on the manager (Implemented — ADR-183)

The manager keeps one durable record of the host's admission state: a row of
`execution_host_pressure` per host that refuses new work (`pressured_since` NOT
NULL, `unacknowledged_at_start` nullable). No row means the host admits new
work. The host is the authority on WHY (`details.outboxLimit` on a refusal,
`stream.newWorkRefusedBy` on a health sample — ADR-183 amendment 2026-09-28);
before that amendment the record was cleared by the unacknowledged-only
`pressured` bit and flapped every sweep under low disk or retained rows at hard.

| Writer | When | Effect |
| --- | --- | --- |
| `system_sweep` observation step | health sample with `stream.newWorkRefusedBy` set (an older host without the field: `stream.pressured: true`) | inserts the row (an existing row keeps its value) with `pressured_since = stream.pressure.since` for `unacknowledged`, else the sample time, and `unacknowledged_at_start` only for `unacknowledged`; logs `execution-host-pressured` on the absent → present edge |
| command deliverer (`isHostPressureRefusal` → `recordHostPressureRefusal`) | a `PRECONDITION` refusal whose `details.reason` is `event_outbox_backpressure` and whose `outboxLimit` is not `wallet` (in `deliverCommand`; for an async prompt only when the receipt lookup proves no receipt exists) | inserts `pressured_since = now()` ON CONFLICT DO NOTHING, outside any domain transaction, before the rethrow; `command-refused-host-pressure` logs the `outboxLimit` |
| `system_sweep` observation step | a health sample with `stream.newWorkRefusedBy: null` (an older host: `stream.pressured: false`) | deletes the row only when `pressured_since <= sampledAt` — `sampledAt` is taken BEFORE the health request, so a refusal that landed while the sample was in flight survives (transition `held`); logs `execution-host-pressure-cleared` |
| `system_sweep` step after the sample | every sample on which the host admits new work (`clear` or `cleared`) | auto-resumes open host-pressure interrupts, then drains the `flow` and `agent` pools with `promoteNextPending` up to their caps — each of the three under its own error boundary, failures recorded in the sweep's `errors`. Every sample, admitting or not, also re-drives interrupt resumes answered but not yet claimed |

A successful ACK never clears the record: the host is the authority, sampled
once per sweep (60 s). The readers:

- **Admission fence.** `effectivePoolCap(tx, pool)` is the only reader of
  `capForPool` and answers `{cap: 0, fence: "host_pressured"}` while the record
  is set. Every former `capForPool` reader goes through it — `tryStartRun`,
  `promoteNextPending`, the C2 auto-launch poll, `claimGraphResumeSlot`,
  `claimAgentResumeSlot`, `claimNodeInterruptResume`, the agent turn claim,
  `resumeRun`, the orchestrator wake, agent rework and sync (which refuse
  `CONFLICT` rather than queue) — so new work queues (`Pending`,
  `queueReason: "host_pressured"`) and parked work stays parked. The scratch
  and package-assistant budgets, the `maxConcurrentRunsCap` readers (crash
  recover, the ADR-160 rework claim, schedule dispatch, orchestrator bounds) and
  the consensus capacity limiter (`maxConcurrentAgentRunsCap`, the in-process
  bound on a running flow node's own verify/synthesize sessions) read the cap
  unfenced; their host commands meet the host's own refusal. A grep guard
  (`pool-cap-fence.test.ts`) fails on any other reader of `capForPool` or the
  three `maxConcurrent*Cap` helpers. The upgrade-maintenance fence is separate
  and unchanged.
- **Stall class.** The stream-health pass reports a silent stream on a
  pressured `ready` host as `pressured`, never repairs or degrades it
  ([event plane](execution-event-plane.md#stream-liveness)).
- **Park owner per run kind.** A prompt rejected `ACP_PROTOCOL {reason:
  "session_checkpointed", cause: "outbox_pressure"}` (the host's pause bound)
  or a create/prompt refused `event_outbox_backpressure` is a park, not a
  failure (`isHostPressureFailure`): a flow node parks on a system
  `node_interrupt` and resumes on the same ACP session when the parked prompt
  had one — a refused create or prompt resumes fresh
  ([run continuation](run-continuation.md#host-pressure-park-implemented--adr-183));
  an agent run parks with a parked message re-queued as a successor and a
  parked generation repeated by the resume ([agents](agents.md)); a scratch
  dialog stays retryable with a host-paused notice
  ([scratch runs](scratch-runs.md)). A physical-headroom or retained-at-hard
  refusal parks the same way and keeps the fence closed until a sample reports
  `newWorkRefusedBy: null`, so a resume is not driven into a host that still
  refuses it.
- **Admin.** `/admin/execution-host` renders the episode (since, duration,
  unacknowledged rows at start, episodes) in the stream row, and "refusing new
  work" with the limit whenever `newWorkRefusedBy` is set.
- **Keep-alive TTL.** Pass 2 never abandons a host park: it skips a flow run
  whose latest `node_interrupt` at its current node carries
  `cause: "host_pressure"` (open or answered `resume`) and every run with
  `resume_requested_at` set ([run continuation](run-continuation.md#host-pressure-park-implemented--adr-183)).

The manager's own token for this state is `host_pressured`
(`EXECUTOR_UNAVAILABLE`, non-terminal); the host's refusal token stays
`event_outbox_backpressure` ([error taxonomy](../error-taxonomy.md)).

**Log lines** (manager side; `LOG_LEVEL` governs all of them):

| Message | Level | Where |
| --- | --- | --- |
| `execution-host-pressured` — `hostId`, `source` (`refusal` / `health`), `newWorkRefusedBy` (health), `unacknowledgedAtStart` | WARN, on the absent → present edge | pressure record |
| `execution-host-pressure-cleared` — `hostId`, `durationMs` | INFO | pressure record |
| `command-refused-host-pressure` — `commandId`, `commandKind`, `outboxLimit` | WARN | deliverer |
| `execution-host-pressure-record-failed` | WARN, the refusal still parks | deliverer |
| `run-host-pressure-resumed` | INFO, per auto-resumed interrupt | `system_sweep` |
| `run-host-pressure-resume-failed` / `run-host-pressure-resume-stuck` | WARN per throw / ERROR at the third consecutive throw and every doubling | `system_sweep` |
| `agent-turn-host-pressure-requeued`, `agent-dispatch-host-pressure-requeued` | WARN | agent park settlement |
| `scratch-idle-resume-queued` — `fence` | INFO | scratch idle resume |

## Workspace adoption kinds

| Kind            | Extra rule                                                                                                                                       | Used by                                                              |
| --------------- | ------------------------------------------------------------------------------------------------------------------------------------------------ | -------------------------------------------------------------------- |
| `git_worktree`  | realpath under `MAISTER_WORKSPACE_ROOTS`; `.git` FILE whose `gitdir:` resolves under `<repoPath>/.git/worktrees/`; `repoPath` is a git repo root | flow, scratch, agent `worktree`, shared-tree children                |
| `repo_checkout` | path is a git repo root AND equals `repoPath` (arbitrary location, ADR-023)                                                                      | agent `repo_read` on the parent checkout                             |
| `directory`     | realpath under `MAISTER_WORKSPACE_ROOTS`; `repoPath` absent                                                                                      | local-package assistant, ephemeral read-only checkouts, agent `none` |

All kinds: absolute, no `..`, realpath exists, no symlink escape, not inside
the state dir. `contextMounts[]` entries are validated at adopt as repo
checkouts — absolute, no `..`, realpath exists, `.git` is a directory, not
inside the state dir — and a rejected entry answers `workspace_rejected` with
`details.mount`. Rejection messages carry the offending path, never the
configured roots. The web derives every adopt value from server state
(`workspaces.worktree_path`, `projects.repo_path`,
`local_packages.working_dir`, the agent launch snapshot, `runs.context_mounts`)
— never from an HTTP request body it received. The host derives `run_dir`
from `runtimeRoot + projectSlug + runId` at adoption and stores it; later
routes derive every path from the handle.

Adoption is idempotent on `(runId, realpath)` among ACTIVE handles
(`workspaces_active_uq WHERE released_at IS NULL`): after `workspace.release`
the released row stays as history and a new adoption of the same path mints a
NEW handle. A stored handle the host no longer honours — `unknown_workspace`
(store wiped) or `workspace_released` (worktree removed and re-created at the
same path, the ADR-141 reopen of a GC'd run) — is re-adopted ONCE by the
client, which then issues a NEW `session.create`, so the reopened run spawns
again; a second refusal surfaces as-is.

## Requirements (owner brief, 2026-09-02)

| Id   | Requirement                                                                                                                                                             |
| ---- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| R-01 | The local execution host has a stable identity that survives supervisor restarts.                                                                                       |
| R-02 | Web Core resolves the host through a durable registration; the transport URL is configuration, not a domain concept.                                                    |
| R-03 | Every newly launched run has a durable assignment with a monotonically increasing epoch.                                                                                |
| R-04 | Assignment history is immutable and auditable; sessions and attempts are attributable to the assignment that created them.                                              |
| R-05 | Every host-bound command carries `hostKey`, `assignmentId`, `assignmentEpoch`, and a unique `commandId`.                                                                |
| R-06 | The host rejects stale epochs; fencing survives host restart.                                                                                                           |
| R-07 | Duplicate delivery of any command is safe (host receipts).                                                                                                              |
| R-08 | Command intent is persisted before the side effect; delivery state only after acknowledgement.                                                                          |
| R-09 | Every Web crash window has a defined, tested recovery.                                                                                                                  |
| R-10 | A long-lived HTTP request is never the only durable completion signal.                                                                                                  |
| R-11 | Normal session APIs carry no raw paths; adoption is the only path-bearing operation and validates against configured roots.                                             |
| R-12 | Flow runs, scratch/assistant runs, ACP lifecycle, HITL, checkpoint/resume, cancel/abandon, reconcile, concurrency accounting, local delivery/promotion behave as today. |
| R-13 | Shared filesystem and local event coupling are documented as limitations; no remote/multi-host claims.                                                                  |
| R-14 | Domain code addresses hosts only through a typed boundary; the loopback transport is replaceable.                                                                       |

## A/B stabilization requirements

The current source at `33f9d34f4393f037c8ace935f3722ad449bac2f7` and local
`main` at `5b458457a94b689713491d158e751553d676be6a` match the
[audit baseline](../../.ai-factory/reviews/stage-ab-execution-host-audit-2026-09-05.md).
All R01–R17 remain applicable. Audit reproductions are historical evidence;
source inspection confirms the mechanisms, not newly executed acceptance.
The [implementation plan](../../.ai-factory/plans/stage-ab-stabilization.md)
contains the exact source anchors and dependency-ordered task list.

E owns events/projection, C commands/owners, O objects, M migration, Q
qualification/transport and D specifications/integration. These are maintainer
responsibilities. AT identifiers below are required scenarios. AT-05–08 and AT-10
have been collected and pass at the S2 gate (supervisor 88/88, web 359/359);
the rest remain future scenarios, not claims that a runner has collected or
passed them. Existing IT/CT labels remain
specification aliases until mapped to an executable file and case.

| Requirement | Enforcing correction | Owner; dependency | Primary discriminating acceptance | Status |
| --- | --- | --- | --- | --- |
| **R01 / AB-01** Safe bounded ACP output (EVT-02/08/09) | Byte framing and bounded publisher boundary; preserve semantic/raw bytes in immutable command-bound objects; publish bounded summaries/references; explicit producer-local terminal error for nonrepresentable output. No catch-and-ignore. | E; S0 | **AT-01**, real child emits 65,536/65,537 and 1 MiB boundaries including multibyte text/tool results while a sibling works. Process survives; no sequence gap; full required bytes or typed incomplete-output failure. | Designed |
| **R02 / AB-02** Consistent outbox pressure (EVT-09/12) | One budget/accounting function and durable control credits; pressure on unACKed rows only, retained rows pruned before grace at soft and bounded at hard; bounded pipe backpressure with a pause bound, hysteresis and terminal/control reserve. | E; AB-01 | **AT-02**, fill retained and unACKed partitions separately: retained-only → prune, no refusal below hard; unACKed-only → refusal of new work; teardown and input admitted; pause/resume existing producers, preserve every committed event. | Implemented (amended 2026-09-26 — ADR-183) |
| **R03 / AB-03** Autonomous bounded projection (EVT-07/10, PRM-11) | Durable worker over registered consumer/run pairs; boot backfill, fair claims, due timers and commit-driven hints; ACK independent of projection. | E; S0, AB-04 | **AT-03**, >250 events, terminal after event 200, process restart and no new ingest; transient last-event retry and two-run gap promotion all finish without stream completion. | Designed |
| **R04 / AB-04** Durable first-batch failure (EVT-10) | Commit cursor/claim before apply; savepoint failure recording or exact-claim/cursor CAS in separate failure transaction; no stale failure overwrite. | E; S0 | **AT-04**, absent cursor + deterministic/transient failure preserves original sanitized error, event ID, attempts, deadline/poison; a delayed recorder cannot poison an advanced cursor. | Designed |
| **R05 / AB-05** Durable prompt owners/request/output (PRM-02/04/11) | Typed durable owner subvariants; immutable private request; command-scoped output reference and terminal application under the owning row/fence. Reuse existing domain ledgers and driver entrypoints. | C; S1 | **AT-05**, parameterized owner matrix below: restart before terminal and after terminal before apply; exactly one domain application, no new prompt, original complete output. Every origin runs as its own case. | Designed |
| **R06 / AB-06** Single terminal reconciliation (PRM-03/06) | One reducer used by live delivery, event projection, query/wait and recovery; receipt-first terminal is evidence-awaiting-canonical; exact versioned outcome identity. | C; AB-05 | **AT-06**, completed and nested-error receipt first; no terminal owner action until exact canonical agreement; disagreement poisons only the operation. | Designed |
| **R07 / AB-07** Unknown admission stays recoverable (PRM-02/03) | Explicit transport unknown state separate from command evidence and application; retry same frozen request/ID; bounded attempts then durable rearmable reconciliation, never fabricated domain failure. | C; AB-06 | **AT-07**, host accepts, ACK/receipts/SSE partitioned beyond retries, ACP completes, reconnect: one ACP effect and correct owner application. | Designed |
| **R08 / AB-08** Fence every create-derived write (Stage A E-EH-11, EVT-05) | Atomic historical evidence settlement separate from current binding application; authoritative run/assignment/logical-session lock and applied/stale result required by all post-create callers. | C; AB-06 | **AT-08**, delayed epoch N ACK and restart receipt fold after N+1 create: old evidence may settle, N+1 host/ACP session IDs and status remain unchanged. | Designed |
| **R09 / AB-09** Object intent/event/ACK convergence (OBJ-04/05) | Separate immutable identity/declarations from sealed metadata; one monotonic object reducer for HTTP evidence, canonical event and reconciliation; no current-owner mutation from stale evidence. | O; S1, S2 reducer contracts | **AT-09**, all ACK/event orders, lost ACK, replay, release and supersession; valid intent becomes available once, conflicting metadata remains quarantined. | Implemented native intent/seal reconciliation (S3.1; `runtime-object-lifecycle.integration.test.ts`, 13/13); historical import and crash-gap repair remain Designed for S4/S3.5. |
| **R10 / AB-10** State-aware command/receipt retention (PRM-12) | Durable eligibility exchange, exact terminal evidence, owner disposition, run/replay constraints and compact tombstones. Accepted/unknown/unapplied operations never age out. | C; AB-05/06/07/08 | **AT-10**, controlled time beyond seven days for accepted, unknown, unapplied and eligible operations; recovery/idempotency survive host+web restart. | Designed |
| **R11 / AB-11** Full resumable historical preservation (CUT-03/04/05/07/09) | Deterministic inventory/manifest and authorized host import, large-file chunks, real readback, locator/association CAS, five genuine lanes, guarded 0134–0136 cutover. | M; S3 | **AT-11**, full Stage A fixture, logs >25 MiB, uploads/evidence/file locators, multiple incarnations; interrupt/resume, run real migration and read history with web denied source access. | Designed |
| **R12 / AB-12** Safe untrusted downloads (OBJ-02/07) | Central safe attachment header policy on direct/proxy content paths, safe filename encoding and existing response-data authorization. No active MIME inline. | O; S0 (can start independently) | **AT-12**, real authorized browser opens HTML/SVG artifacts; no script or authenticated side effect; positive authorized download and foreign/unauthorized denial. | Implemented (S3.4: `runtime/safe-download.ts`; browser lane `pnpm --filter maister-web test:e2e:execution-ab`, 5/5) |
| **R13 / AB-13** Post-seal integrity and failure evidence (OBJ-04/07/12) | Immutable seal; no-follow descriptor validation; full hash into bounded response spool before response; missing/corrupt host state + canonical event; exact descriptor served. | O; AB-09 | **AT-13**, same-size tamper, truncate, unlink, symlink/path swap and mutation during read; no successful obsolete-digest body; correct durable missing/corrupt transition. | Implemented host verification (`runtime-objects.integration.test.ts`, 18 real HTTP/SQLite/file cases); manager body/range verification remains AB-15. |
| **R14 / AB-14** Fair retention scans (OBJ-12) | Indexed keyset/last-examined progress recorded for every examined row, claim/fence deletion and protected-reference predicate. | O; AB-09/10 | **AT-14**, >1 page protected at front, eligible later and transient deletion failures; bounded sweeps reach all eligible rows and preserve protected bytes. | Implemented (S3.6: `runtime-object-retention.ts` keyset sweep over `execution_runtime_object_retention_progress`, holds under the object row lock, `runtime-object-retention.integration.test.ts` 8/8) |
| **R15 / AB-15** Digest semantics match bytes (OBJ-06) | Content-Digest hashes actual body; Repr-Digest/ETag identify full verified object. Proxy validates each independently and actual body, with no transformation. | O; AB-13 | **AT-15**, independently hash actual 200/206 bytes, including nonzero range; slice digest differs from whole digest where appropriate. | Implemented S3.3: host and manager spool verification, real HTTP/Postgres and browser range/refusal scenarios; see the runtime-object domain contract. |
| **R16 / AB-16** Operation-scoped boundary and real lifecycle proof (CUT-09/11/12) | AST/callsite inventory plus isolated real-process qualification; static guard is supplementary. | Q; S0 topology, S1–S4 final behavior | **AT-16**, inject prohibited operation into already allowed mixed file to fail guard; production web cannot read host root, yet lifecycle/history/object scenarios succeed through real HTTP/SSE. | Implemented core (S5.1 static guard: `web/test-support/filesystem-ownership.ts` + operation-scoped inventory, 9/9 incl. three mutation cases; S5.2 core: `execution-ab-isolation.integration.test.ts` 4/4 — production `server.ts` over a fresh build under `sandbox-exec`, denied-root negative control against the live host state store, HTTP/Postgres lifecycle with upload, SIGKILL restart re-attaching to a live host session). Remaining for S5.2/S5.3: process-death/partition matrix, Linux uid/mount-namespace driver, CI wiring. |
| **R17 / AB-17** Binary HTTP runtime compatibility (OBJ-05/06) | Use explicit pinned Undici stack/dispatcher for binary transfer with its matching types; validate local request before dispatch and classify local errors separately. Explicit supported Node floor and CI/image parity. | Q; S0; deliver early S1 | **AT-17**, existing V7b and streamed/chunked reserve/upload/read on Node 24.15, 24.19 and selected default image; minimum runtime and real host must pass. Node 24.19 alone is insufficient. | Designed |

## Identifier classification and refusal contract (Implemented for the command, prompt and retirement routes; the runtime-object and import rows land with S3/S4)

Classification vocabulary: **URL-selected** = `url-param`; **principal-derived** = `auth-context`; **server-derived** = `server-state`; **body-supplied** = `body-controlled`. Internal header fields are body-supplied for trust analysis. A valid UUID/regex never proves a cross-resource relationship.

| Route/message affected | Consumed identifiers and authoritative derivation | Refusal / authorization |
| --- | --- | --- |
| `POST /sessions` | Body command/fence/workspace/profile/instruction/output object IDs; host key from private store, run/assignment from accepted fence, workspace/object bindings from registry | Validate full cross-binding before create. No raw runtime path added. Retain existing adopt-only repository path boundary. |
| `POST /sessions/{id}/prompts` | URL session ID; body command/fence/content object IDs; derive run/step/project and incarnation from session registry, compare fence/objects; owner remains manager-derived | Wrong run/session/object generation → 409 typed mismatch, no ACP call; wrong host/fence → existing fenced refusal. |
| `POST /sessions/{id}/input`, `/cancel`, `/checkpoint`; `DELETE /sessions/{id}` | URL session; body command/fence/request ID or cancel target; derive run/step/project from registry and validate pending deferred ownership | Repeated identical decision replays; different decision/key conflicts; explicit missing deferred proven by authoritative receipt/session state uses the domain's existing gone disposition. Failed reads are retryable. |
| `GET /commands/{commandId}` and proposed `POST /commands/{commandId}/retirement` | URL command; receipt binding server-derived; retirement body contains expected digest/evidence generation, compared to host receipt/ACK | Existing loopback trusted-admin transport only; this is not remote enrollment/auth. Wrong identity →409; not eligible →409; absent retained evidence → typed reconciliation condition. |
| `GET /runtime-events` and `POST /runtime-events/ack` | Cursor/stream supplied by request; selected transport and health derive host; stream identity/private high-water server-derived | Stream mismatch or ACK beyond proven frontier refused. ACK never depends on projection success. (Implemented — ADR-167 amendment 2026-09-25) `Last-Event-ID` is validated by grammar and floor-checked before headers; a slow subscriber is paused on the same connection, never closed; a mid-stream floor loss or stream replacement closes it (`floor`/`protocol`). |
| `GET /runtime-events/span?streamId&after&through` (Implemented — ADR-167 D5 amendment 2026-09-23) | `streamId`, `after`, `through` are query parameters (untrusted); the current stream identity and replay floor are server-derived; no command id is accepted, so every retained envelope of the range is returned | Read-only: never ACKs, prunes or opens SSE. Pages are bounded like the SSE replay (≤ 500 rows, ≤ 1 MiB). A foreign `streamId` answers `unavailable/stream_identity_changed` and `after` below the replay floor answers `unavailable/replay_floor_lost` (200); `through` past the highest emitted sequence answers `unavailable/beyond_emitted`; `after >= through` or a malformed sequence (`-1`, `01`, `abc`, `1.5`, `1e3`) → 409 `PRECONDITION`/`invalid_event_span`; a range the host still promises to retain but cannot read (rows missing between the floor and the head, or a failed SQLite store) → 503 `EXECUTOR_UNAVAILABLE`/`runtime_storage_unavailable`. The manager treats any non-200, and any page whose `nextAfter` is not its last row strictly inside the range, as "feed unavailable" (`request_failed`, logged with its cause as `runtime-event-span-read-failed`) and falls back to canonical ingest. Since ADR-184 (Implemented) an open prompt's ACKed prefix may already be pruned: the manager's span pager never asks below its own contiguous frontier, reads that prefix from `execution_events`, and on `replay_floor_lost` re-reads its frontier and continues canonically only when it advanced past the cursor. |
| Host canonical event | Body envelope IDs are untrusted peer input; selected transport derives host, Postgres joins derive run/project/assignment/session/command/object ownership | Exact dedup/content checks; stale audit retention; only documented historical exceptions can settle old records. Unknown type/schema/identity quarantined. |
| `POST /runtime-objects` | Body object/command/fence and owner declarations; host derives run/assignment and validates immutable object scope | Reservation conflict/foreign reference →409; outbox or physical pressure →409 `PRECONDITION event_outbox_backpressure` before effect (a `new_work` admission, ADR-183). |
| `PUT /runtime-objects/{objectId}/content` | URL object; command/assignment/epoch/generation in headers; metadata derives run/host/MIME/expected content | Reject size/digest/header errors before effect where possible; partial upload remains intent-scoped and retryable; foreign generation →409. |
| Host `GET /runtime-objects/{objectId}` and `/content`; `DELETE /runtime-objects/{objectId}` | URL object; range body/query/header values validated; registry derives binding/path; delete command fence checked against authorized object operation | Read uses private host path only internally; typed missing/gone/corrupt/range outcomes. Deletion requires current object eligibility/operation generation, not a fabricated active run assignment. |
| Web `GET /api/runs/{runId}/runtime-objects` and `/{objectId}/content` | URL run/object; user ID principal-derived; project/host/assignment/object and filename from joined rows | Gate by response data class: repository-derived raw bytes require `readRepoFiles`; only safe redacted list metadata may use readBoard. Foreign object is not disclosed. Include positive allowed tests. |
| Web artifact payload route | URL run/artifact; artifact locator and project server-derived, execution object derived through locator | Same raw-content gate and headers as direct object read; no path/body bypass. |
| Scratch/agent message and gate-chat entry routes/services | URL parent resources, principal actor; body message/content/user idempotency token; owner ID/generation derived/created under owning DB row lock | Persist original content and owner intent before remote effects. Do not accept arbitrary ownerKind/ref or cross-project IDs. User retry token is scoped to principal+owner. |
| Historical import administrative path | Operator selects the maintenance Unix socket locally; URL import/item/chunk IDs and body generation, manifest digest, expected size/hash and opaque destination IDs are untrusted inputs compared to the registered manifest; host identity is server-derived | Maintenance socket only, protected by OS ownership/permissions and an enabled frozen import session. No TCP import route or arbitrary source-path field. Administrative CLI derives affected runs/projects/associations from DB; old run need not have an active assignment. |

Failure classification is explicit and shared by consumers:

| Observation | HTTP/actionable result | Durable effect / retry rule |
| --- | --- | --- |
| Invalid local header/body/schema before dispatch, including diagnosed Undici construction error | Typed `ACP_PROTOCOL` or `CONFIG`, internal 500; safe reason `transport_request_invalid` | `not_sent` evidence; no receipt lookup retry as if a remote effect occurred. Correct construction then dispatch original intent. |
| Definitive host 4xx refusal before effect with agreeing identity | 409 for conflict/fence, 413 size, 416 range, existing 400 precondition shape as applicable | Persist refusal evidence; no owner success. Fenced drivers yield without any current-domain writes. |
| Host 503 explicitly proving nonadmission/pressure | 503 with retryability/reason | Retain intent; bounded same-operation policy. A new logical attempt requires explicit owner decision, never automatic fresh UUID merely to bypass dedup. |
| Network/timeout/non-JSON 5xx or parsed error whose effect is unknown | 503 `EXECUTOR_UNAVAILABLE`, command handle + `admission_unknown` where caller supports durable acceptance | Preserve unknown/retry state and original request/key; no Failed/Crashed solely from transport. Existing 202 is reserved for proven host admission. |
| Receipt or canonical terminal missing/unavailable | Queryable pending/reconciliation-required state | Retry evidence retrieval; operator diagnostic after budget; incoming durable evidence can still complete automatically. |
| Receipt/event/request identity disagree | 409/typed `ACP_PROTOCOL` reason `prompt_terminal_conflict` | Quarantine operation; no terminal rewrite, no owner application; operator repair/rearm with exact generation. |
| Verified missing/corrupt/tombstoned object | Existing mapped typed missing, 422 corrupt, 410 deleted; map exact reason/status in OpenAPI before implementation | Preserve catalog, host failure evidence and retention; never substitute empty content. |
| Local DB/service unavailable | 503/service failure | Roll back current DB work, release/expire only owned claim; no inferred terminal state. |

Preserve `MaisterError`/`SupervisorError` conventions. Add a strict reason union and new codes only if existing codes cannot express an actionable domain distinction. Update code-to-HTTP and EN/RU error presentation together; never branch on message text. Document bounded safe diagnostics with request IDs/operation kind/status/cause code, not the prohibited request body.

## Selected supervisor Stage C (Implemented)

[ADR-219](../decisions/adr-219.md) defines the ownership split. Web commits
the Run, addressed assignment, preparation claim and command together.
The supervisor accepts the command before any physical effect. Web commits
and acknowledges ingestion on that supervisor's stream. Projection applies
the terminal outcome under the original owner. The [Stage C plan](../../.ai-factory/plans/feature-stage-c-selected-supervisor.md#requirement-to-test-matrix)
maps C-01 through C-15 to their executable witnesses and release gates.

### Host identity and protocol

The single-host addressed compatibility path is enabled by setting
`MAISTER_SELECTED_EXECUTION_HOST_KEY` beside `MAISTER_SUPERVISOR_URL` in
Web. The URL is a trusted HTTP(S) origin. The persisted assignment must name
the configured host key. Web checks fresh health and the existing durable
data-plane capability before binding. The supervisor checks the expected
host header before running its route handler. Same-key reboot refreshes the
existing host row and leaves receipt recovery on the original store.

The operator configures an endpoint and stable host key. Web resolves the
saved host ID to that descriptor and verifies the key and workspace
capabilities through `GET /health` and `GET /capabilities`. Repository
preparation requires `workspaceProtocol: [1]`. The primary may separately
advertise `conversationWorkspace: 1` for [private empty directories](project-agent-conversations.md).
Every addressed request after negotiation
carries the expected host key in `X-Maister-Execution-Host-Key`, including
receipt and object reads. A wrong peer refuses before
opening a receipt or accepting a command. A reboot with the same key retains
the descriptor and recovers commands against the same store. A different
key marks the descriptor unavailable and requires operator review.

Migration 0396 preserves the existing default host row and its retained
assignments. Web can register one additional trusted descriptor with
`MAISTER_ADDITIONAL_EXECUTION_HOSTS`. The persisted role marks that row as a
secondary, while the HTTP origin stays in operator configuration. Upgrade
and drain incompatible writers before enabling the descriptor. PostgreSQL
refuses singleton registry changes and new placements while a secondary
row is live or retains work. Removing a descriptor keeps its row and
workspace ownership visible and prevents routing to its former address.

Each registered supervisor has its own event consumers, cursor and ACK.
The registry and intake retain the primary as the default. Explicit and
saved selections resolve to the exact stored host ID, with its own project
eligibility and readiness. A secondary query or command uses the registered
origin and stable key throughout receipt and artifact follow-up. An
unavailable primary leaves an explicitly selected secondary eligible.

Selecting workspace protocol 1 implies support for host envelope version 2
on the same stream. A supervisor-first upgrade stays on the existing event
shape until a versioned workspace command is accepted. After any such
acceptance, all Web consumers of that stream must support version 2.
Incompatible rollback requires an approved compatible restore or roll-forward
with retained evidence.

Stage C endpoints are operator-controlled and confined to the trusted
deployment network. Redirects and caller-supplied endpoint addresses are
refused. The user sees ID, label and permitted readiness information.
Project eligibility, capabilities, liveness, capacity and drain have
separate decisions. The [scheduler](scheduler.md#addressed-placement-stage-c)
owns capacity and lease transitions.

An enrolled connector that negotiates `capacity.local-claims.v1` records each
assignment in its private, durable `slots.json` before relaying workspace
preparation, the first workload or session creation. The slot limit comes from
the local owner configuration. Replays use the recorded assignment's claim.
When the local limit is reached, the connector asks Web for positive release
evidence using its current delivery key. Web checks the exact host and
assignment against its quiescence predicate. Unknown or ambiguously accepted
work stays charged across a process restart or transport change.

### Workspace protocol 1

An accepted workload records its native process group before the shell is
authorized. When a restarted supervisor observes the same group still active,
it keeps the original receipt accepted. Web rechecks it on the existing
recovery cadence without consuming another admission attempt. Positive
retirement settles an interrupted receipt without repeating the command.

The checked-in preparation path negotiates protocol 1 with its selected
supervisor. Repository discovery uses that host's configured source
registry. Checkout uses the exact frozen commit, a private cache fenced by
source identity, and a canonical directory reserved for the command. The
supervisor durably accepts the request before fetching or creating a
workspace. The terminal receipt and version 2 outbox event commit together.
Web applies the result under the Run, host, assignment, generation and
digest checks after committing and acknowledging the event. The
materialization generation separately gates model dispatch.

If input publication is interrupted while the accepted command still owns
its staging directory and workspace generation, the supervisor retains that
acceptance. The recovery sweep resubmits the same command with its original
digest. Under the generation lock the supervisor verifies already published
files before recording the generation. A definitive refusal, a stopped
preparation or a terminal receipt cannot authorize a fresh publication.

The addressed workload operation selects a command from the sealed input
generation by declaration ID and workload class. The request carries the
Run's assignment and the opaque workspace handle. The supervisor registers
the process group and OS identity in the accepted receipt before the gate
authorizes the shell. Competing workloads on the same canonical workspace
cannot pass while its previous group lacks a positive retirement witness.
Same-ID replay after supervisor restart observes the retained group and
returns an interrupted result. Cancellation signals only the live group
owned by its exact command.

The host seals stdout and stderr as runtime objects and associates each
availability event with its workload command. Web checks that command's
Run, host, assignment and epoch before making the bytes referenceable.
The terminal workload receipt records process exit, declared output
validity and group retirement independently. Web holds unresolved
quiescence in the command ledger for reconciliation.

The supervisor keys sealed Flow setup by stable host key, project,
revision and original package asset digest. A private filesystem lock
serializes the first attempt. The host runs the pinned `setup.sh` in
its package directory with the bounded workload process and environment.
A successful exit and positive retirement allow publication of the
prepared asset fingerprint. A later command verifies the fingerprint
and reports `setupReused` without creating a shell. Dependent actions
receive verified per-command copies of the prepared assets. A previous
attempt without a successful receipt holds that revision for operator
inspection, since the shell may already have applied an external effect.
The prepared tree is bounded to 255 entries and 64 MiB of regular files.

For an addressed project, approving executable trust leaves the Flow's local
setup status pending. Web binds the approved revision to the workspace
capture in migration 0393. Preparation order is checkout, materialization,
required setup, declared requirement probes and first dispatch. A receipt
must prove zero exit and group retirement before the next phase opens.
Web checks current executable trust on the pinned revision before sending
any new effect. Previous captures gain a nullable setup field and preserve
their original preparation behavior.

An addressed Flow records its workspace assignment on each node attempt.
The standard Codex action opens its ACP session through the same assignment
and prepared workspace handle. The supervisor supplies the retained package
instructions. Web renders per-node capability profiles and instructions from
the launch-frozen catalogue and publishes them as assignment-owned runtime
objects. The supervisor resolves both references against the Run, assignment,
epoch and object kind before exposing its local paths to ACP. The same MCP
trust and enforcement checks apply before creating the session. Addressed
Claude sessions receive the node's typed native permissions and the
supervisor's path-guard command over ACP. The supervisor also reads a
subagent definition for that exact node from the sealed input generation
and registers it with Claude's native session options.
The graph driver uses that attempt ID for the CLI operation and the persisted
evaluation ID for a command-check gate. A new driver for the same assignment
can resume either operation with its existing receipt. Web applies the action
or gate result after the terminal receipt proves process-group retirement and
its output references resolve to the same Run and assignment. The graph
persists the sealed JSON payload when it records action completion, so
re-entry validates that payload through the declared form schema. Both operations
address the Git checkout by its retained workspace handle. If a CLI or
check action references `MAISTER_FLOW_DIR`, admission freezes the installed
Flow files and executable bits within the input limits. The supervisor
verifies the manifest and file digests and gives the process its own copy.
CLI templates that render different command bytes, Git mutation assertions
and workspace rewind policies still require their respective host contracts.

The accepted-launch worker advances new prepare, materialize and requirement
commands for the bound Run as their preceding evidence is applied. The Flow
driver sends a newly reserved action or gate through the same ledger claim.
Both paths leave commands with uncertain delivery to the recovery sweep.
Fresh, unattempted workspace commands are eligible for sweep delivery without
waiting for the in-flight grace period. Admission remains gated on the applied
materialization and requirement results.

When a Run reaches Review, its released execution assignment still identifies
the retained checkout. Web admits post-release diff evidence only when its
host, Run, assignment, epoch, workspace handle and generation match the
current retained ownership record. Catalogue projection repeats that check.
The browser receives the sealed patch after current repository read authorization.

The [versioned schema profile](../api/stage-c-workspace.schema.yaml) fixes
each operation's method, route, operation ID, stage-specific shape and
terminal result. [Executable examples](../api/stage-c-workspace-examples.yaml)
cover success, refusal, strict input and effect-free replay. Extensions
describe the Stage C fragment of an existing route. The affected runtime
tasks apply the whole request and authorization contract on the real
Web and Fastify entry points.

For mutating operations use the existing command header (`id`, `kind`,
`issuedAt`) and the versioned payload. Use a tagged owner with either
`assignment` (host key, Run ID, assignment ID and epoch) or
`workspaceOperation` (host key, workspace handle, generation, operation
claim ID and fence). Use the workspace owner only for the approved
retained-workspace lifecycle. The versioned `/v1` routes have independent responses. Existing adoption,
publication, release and command receipt callers keep their legacy paths.

Resolve the target from the operation, URI and validated owner fence before
acceptance. Require equality between the address and any handle or generation
in the owner or payload. Compute lowercase SHA-256 of the RFC 8785 JSON for
`{workspaceProtocol, operationId, hostKey, target, command, owner, payload}`.
The trusted host key comes from negotiation and must match the owner. Preserve
the original command ID, kind and issuedAt. The resolved target is
`{kind:"prepare"}` for preparation (source and parent are in payload),
`{kind:"workspace",handle,generation}` for existing workspaces or
`{kind:"cancelWorkload",handle,generation,targetCommandId}` for cancellation.
A changed target under an existing ID returns `command_digest_mismatch`.
Recheck authority for every retry. An authorized exact replay returns the
original 202 and the receipt URI in `Location` while the receipt is retained,
even after the outcome is terminal. Preserve the original receipt across
Web/host restarts, and use the existing retirement fence after reconciliation.

| Operation | Input and authorization | Success and primary refusal |
|---|---|---|
| `GET /v1/repositories/{repositoryId}/refs` | Verified host key, repository scope derived from the authorized project and an optional opaque cursor. Host reads the approved Git source under its configured profile. | 200 with at most 100 approved branch names, default ref and optional next cursor. Invalid or foreign cursor refuses without disclosing refs. The board launch preview uses this operation when it needs host-owned branch metadata. |
| `POST /v1/repositories/resolve-revision` | `repositoryId`, authorized ref and expected host key from Web. Host uses its approved source profile and performs a read-only observation. | 200 with repository ID, full commit and observed ref. Missing or ambiguous source returns 409 `PRECONDITION`. |
| `POST /v1/workspaces/prepare` | `workspace.prepare` with assignment owner. Mode, full commit where applicable, approved repository ID, owned parent handle where applicable and immutable input digest. | 202 with command ID and accepted state. The terminal receipt supplies handle, generation, actual commit and input digest. An unavailable commit returns a terminal refusal with no ready handle. |
| `POST /v1/workspaces/{id}/materialization` | `workspace.materialize` with assignment owner, current generation, manifest digest and sealed input references. | 202. Successful terminal receipt names the published input generation and digest. A mismatched digest or unreleased input source refuses before publication. |
| `POST /v1/workspaces/{id}/commands` | Assignment owner and workspace generation. Payload discriminant `setup`, `cli`, `check` or `requirementProbe` selects a strict operation declaration from the frozen input. | 202. Completion contains exit code/signal, cancellation state, structured check validity and output references. An undeclared operation refuses before spawn. |
| `POST /v1/workspaces/{id}/commands/{commandId}/cancel` | New command ID, owner, generation and target command from URL. | 202. Terminal cancellation records stopped or uncertain ownership and sealed partial output where available. A replay returns the original receipt. |
| `GET /v1/workspaces/{id}`, `GET /v1/workspaces/{id}/status`, `GET /v1/workspaces/{id}/diff`, `GET /v1/workspaces/{id}/log` | Verified host and bound generation plus any bounded revision/range. The status projection includes observed HEAD. | 200 with metadata or sealed object reference. Refuse missing/wrong owner without supplying its content. Keep the existing `POST /workspaces/{id}/head` for the fenced ADR-216 wait witness. |
| `GET /v1/workspaces/{id}/change-summary` | Retained owner and generation, with a reachable base, an owned checkpoint, or the observed HEAD. | Returns bounded file statistics directly. Review scope includes the SHA-256 of the canonical Review snapshot. Inspector reads create zero runtime objects or catalogue events. |
| `GET /v1/workspaces/{id}/review-fingerprint` | Exact generation and reviewed base. | 200 with the Git review fingerprint and bounded checkout witness. |
| `GET /v1/workspaces/{id}/publication-target` | Exact generation, approved remote ID and target ref. | 200 with the current target commit or null for an absent ref. |
| `GET /v1/workspaces/{id}/pull-request` | Exact generation, recorded provider PR identity and base ref. | 200 with the provider state and observed head. A changed base or unverifiable provider state refuses. |
| `POST /v1/workspaces/{id}/checkpoint`, `POST /v1/workspaces/{id}/restore` | `workspace.checkpoint` or `workspace.restore` on the current generation. Restore names a checkpoint bound to that physical workspace. | 202. Terminal receipt supplies the captured or restored Git tree witness. A stale generation refuses. ACP continues on the existing session checkpoint API. |
| `POST /v1/workspaces/{id}/sync`, `POST /v1/workspaces/{id}/publication` | Typed Git operation, verified workspace owner, expected workspace HEAD, canonical target ref and prior target SHA. | 202 for asynchronous effects. Terminal receipt includes the prior and observed target. Ref divergence requires review before retry. |
| `POST /v1/workspaces/{id}/preserve`, `DELETE /v1/workspaces/{id}` | Current workspace-operation owner and expected generation. Release also requires the recorded disposition and quiescence proof. | 202 for the addressed lifecycle operation. Terminal receipt supplies a preserved commit/reference or exact release witness. Unknown ownership or incomplete preservation keeps the workspace. |
| `GET /v1/commands/{commandId}` and `GET /runtime-objects/{objectId}/content` | Verified addressed host and authorized durable owner. Web derives object ID and range from authorized response scope. | 200 with the addressed receipt. The current range API remains in use for content bytes and returned-byte digest. |

The addressed Git log reads the exact observed HEAD in topological order and
returns 20 commits by default, with a maximum of 100 per page and 64 KiB of
sealed JSON. Its cursor is scoped to the stable host key, workspace handle,
generation and HEAD. A changed HEAD or a cursor from a different workspace
requires a fresh first page. The canonical runtime-object consumer verifies
the retained assignment and workspace before applying the log evidence, even
after capacity has been released. The Web Run history endpoint checks current
Run, repository content and knowledge disclosure authority before requesting
history and rechecks it after verifying the sealed page.

Addressed Graph attempts with an explicit `rewind-to-node-checkpoint` retry
policy use a private Git ref and a temporary index on the owning supervisor.
The checkpoint preserves tracked and untracked content while leaving the live
index intact. PostgreSQL migration 0387 binds the command to the active Run,
assignment and generation. The supervisor uses its durable workspace writer
claim to exclude process admission and release during Git mutation. After an
interrupted restore it verifies HEAD, the live index and the captured tree
before settling the original command. Rewind preserves unrelated untracked
paths created during the failed attempt. An unproved restore keeps the claim.
Replaying a completed restore returns its receipt and preserves later edits.
The Run Diff's last-node scope uses the latest completed attempt's checkpoint.
The supervisor verifies its retained receipt and tree for the same assignment
and generation, then seals a diff against the current working tree. That read
remains available after the Run releases capacity and requires current Web
repository disclosure authority.

For Review and Change Summary, the selected supervisor stages one temporary
index and obtains the patch, name status and counts from that index. It seals
them together as at most 64 KiB of JSON. Web verifies the object digest and
the requested base. Review Diff and Change Summary apply the existing
reviewable-file filter and compute the same source fingerprint. Git's
NUL-delimited statistics preserve exact file names and binary-file state.

Addressed mutation gates capture a pre-attempt checkpoint and evaluate
`must_touch` against that checkpoint and the host's current Git tree. A
`must_not_touch` gate also reads the pinned base range and requires both
snapshots to have the same tree ID. Rename evidence includes both paths.
A missing or changed snapshot blocks the gate under the existing check policy.

An addressed node's declared diff artifact seals the patch against the
Run's pinned base. The existing artifact ledger stores its execution-object
ID, SHA-256 and byte length. A resumed driver reuses the current artifact
from that attempt. The existing artifact stream applies Run and repository
content authorization to downloads and bounded previews.

Declared commit-set artifacts use the same object ledger. The supervisor
checks the pinned base and observed HEAD against the retained checkout,
seals the bounded `git log --oneline` bytes and returns both range limits.
An unrelated HEAD is refused. A range whose endpoints coincide produces a
verified empty object.

The default diff uses the pinned base and immutable committed HEAD, matching
the committed-range semantics of the local default artifact. It stores the
same object identity and byte witness as declared Git artifacts.

When a Run starts another epoch on the same addressed workspace, the
preparation assignment remains the immutable source of materialization
evidence. The current assignment must inherit that host and handle.
PostgreSQL migration 0388 preserves the original records and refuses a
substituted host or handle on placement. A previous epoch's checkpoint can be
restored by the current owner only for the same Run, workspace and generation.
The old epoch cannot admit a new workload.

Before starting an addressed workload, the host verifies every sibling
checkout declared in its sealed input generation. The workload's native
process driver protects the context directory, each checkout and its Git
administrative directories from writes. This covers siblings attached to
other steps of the same Run, even when a workload receives no context mount
in its arguments. Hosts without an enforceable driver refuse the workload.

Manual takeover records the selected supervisor's claim-time HEAD. The
handoff panel shows the supervisor and workspace ID. Return requires a clean
checkout with commits after that HEAD and records the sealed log and diff.
The manager rechecks the human claim and assignment while recording the
return, then resumes validation in a new epoch on the same checkout.

Addressed review feedback uses a digest of the same pinned Review snapshot
as the diff and change summary. The supervisor's fingerprint read checks
the retained owner and generation without publishing an object or event.
The response transaction recomputes the digest while holding the Run and
HITL rows, so stale source or feedback refuses without claiming the decision.

Addressed graph rework and retry use the checkpoint command under the
current assignment, including a checkpoint inherited from an earlier
epoch on that workspace. Rewind restores the snapshot. Fresh attempt resets
to its parent, removes unignored changes and verifies the resulting parent
tree. Frozen inputs live under the host's run directory, outside the Git
checkout. Restore retries check the retained output first. An interrupted
restore can resume the same checkpoint under the original writer claim.
A settled command returns its saved receipt.

A retained publication command binds the registered host, workspace handle,
generation, claim ID and monotonic publication fence. PostgreSQL 0389 binds
the command to its historical assignment and a held promotion or workbench
claim. It prevents claim replacement and workspace removal while the outcome
is unresolved. The supervisor verifies the configured repository, clean HEAD
and remote target. It persists the SQLite 22 writer fence before issuing a
fast-forward push with an exact expected target lease. On replay, the
supervisor reads the remote first. It settles an observed candidate from
that readback and retries the original candidate only while the original
lease still holds. A definitive Git ref rejection with the original lease
still observed returns `publication_refused` and releases the writer fence.
An unconfirmed publication remains accepted for same-command reconciliation.
An older indeterminate receipt can settle through the original request under
the retained host claim. On proof of settlement the supervisor atomically
appends a terminal event and keeps the original receipt available by its
event ID. Web applies each event against its exact receipt. A replay without
proof leaves the old receipt and claim in place.
Workload and cancellation receipts with uncertain quiescence follow the
same protocol. The supervisor rechecks the recorded process group, preserves
the recorded workload result and never launches the command again. When a
cancellation proves that the same group has retired, the supervisor settles
the workload's retained result before publishing the cancellation receipt.
The original uncertain receipt remains readable by its event ID. Web accepts
the terminal event after assignment release only when the immutable manager
command, retained owner, host receipt, and verified target agree.
Concurrent Stop, cleanup and recovery callers reuse the retained
`session.delete` for the same assignment and session. Completion still
requires the canonical session exit evidence.
Concurrent uploads of the same object generation use one command ID. After
an interrupted transfer, Web checks the retained receipt and may resume the
restartable upload on an authorized lease using the original ID and exact
declared bytes. The recovery sweep can fold a terminal receipt or requeue an
unfinished upload. The original publisher supplies the bytes on retry.
The normal Web promotion route uses this flow for manual branch delivery.
It requires current project authority, a Review-ready Run and a clean
addressed checkout. The Review panel reads the host's sealed diff. Its
publication request carries the exact commit and snapshot fingerprint that
the operator reviewed. Web compares both with the original supervisor before
claiming publication. Web reserves the dedicated branch, returns the verified
delivery on retry and changes Review to Done once. Manual archive retains the
same owning supervisor for preservation and release. Migration 0390 prevents
an early release and keeps the Web claim until the physical release receipt
applies. Human mechanical sync uses the same retained workspace fence.
The supervisor checks the exact advertised target again at fetch, computes
merge or rebase against a detached private checkout, and records the
candidate ref before changing the live checkout. A crash between that change
and durable receipt is reconciled against the candidate. The canonical
terminal projection settles the existing sync timeline and releases its
claim in one transaction. A stale target or content conflict leaves the
live checkout untouched. Addressed retention uses the same preservation and
release receipts, with the original deadline and evaluation hold rechecked
under the claim.

For a templated CLI action or command check, Web seals the operation's JSON
context up to 128 KiB and reserves the object ID and digest with the immutable
workload. The context excludes Web's environment. The supervisor verifies the
object, assignment epoch and declaration, resolves the frozen template using
its own allow-listed environment and bounds rendering before spawning Bash.
Retries reuse the original context from the command ledger. Missing, invalid
and oversized template inputs refuse before process registration.

SQLite version 21 records a pre-delivery cancellation and its target fence in
the same transaction. The fence identifies the Run, assignment epoch,
workspace generation and exact target command. A later delivery with that
identity refuses without registration, including after supervisor restart or
compaction of the cancellation receipt. If the host has seen the workload,
stop still requires retirement evidence from the original process group.

For a running addressed project Flow, Web locks the Run and assignment,
checks current `recoverRun`, stores the first operator and timestamp, and
invalidates the Flow driver lease. PostgreSQL `0386` blocks new execution
commands under that assignment and preserves its immutable Stop witness.
Existing workload commands each get a stable, exact cancellation command.
Never claim retirement from a missing session or a request timeout. Once
canonical workload and ACP retirement are verified, reuse project Flow
stop-to-Review and release the assignment in one transaction. A repeated
request or the normal recovery sweep can resume the retained Stop while the
operator's current authority still holds.

Migration `0394` extends the Stop fence to the owner's Run tree. It permits
claiming a Pending child before it has a workspace handle and prevents new
execution commands under the stopped ancestor. A never-delivered child
checkout command is settled without contacting the host. An uncertain
command keeps its original assignment for reconciliation. Workload and ACP
retirement for an active addressed child precedes its Abandoned transition.
The parent reaches Review only after the subtree settles. The first actor,
child assignment and actual host receipts remain attributable across retries.

JSON commands are limited to 1 MiB and each strict variant explicitly
accepts its input fields. IDs use the existing bounded host key, Run ID
and UUID validators. A commit is a complete lowercase Git object ID for
the repository's hash algorithm. Fully qualified branch refs must pass
`git check-ref-format` under the approved source/target policy. CLI defaults
to 300 seconds with a 3,600-second ceiling and a 4 MiB captured-output bound.
Timeout and cancellation signal the owned workload group with SIGKILL.
Requirement probes keep their 10-second and 1 MiB
bounds. The host applies and advertises effective limits. Use the existing
runtime process-group observation after workload child close. Allow a bounded
one-second grace for descendants to retire before returning an uncertain
quiescence result. This observation does not signal a group after child close.
Use the existing runtime-object limits for sealed
bytes and artifact content ranges. Command records retain the existing
state-aware retirement rules. Transport delivery stops at its retry
budget and retains the uncertain owner for reconciliation.

For example, assignment epoch 4 can submit `workspace.prepare` for Run
`run-example` at commit
`0123456789abcdef0123456789abcdef01234567`. The host returns
`{"commandId":"3d4e5f6a-7b8c-4d9e-8f0a-1b2c3d4e5f6a","state":"accepted"}`.
After a lost response the same command is read by ID on that host. The
receipt reports `accepted` and the original 202 before settlement. A
`completed` receipt returns the operation-specific result, including the
original workspace handle and actual commit for preparation. A `rejected`
receipt returns a typed refusal. An `indeterminate` receipt preserves ownership
and returns the reconciliation condition. Keep that receipt as the original
command's immutable terminal witness. Recovery records authorized readback or
quiescence as separate evidence and never repeats the original side effect.
All three terminal variants include
the stream ID, event ID and SHA-256 of the canonical object containing exactly
one of `result`, `refusal` or `condition`. Apply an owner result only after its
receipt agrees with the committed canonical event.
Submitting the same ID with a changed commit yields 409 `CONFLICT`
(`command_digest_mismatch`) with zero new checkout. Submitting epoch 3
against the existing fence yields 409 `FENCED` (`stale_assignment_epoch`).

| Refusal | Status and reason | Durable effect |
|---|---|---|
| Invalid shape, identifier or input bound | 400 invalid request or 413 request too large | Zero accepted commands |
| Wrong endpoint owner | 409 `EXECUTOR_UNAVAILABLE`, `host_identity_mismatch` | Zero effects on the requested resource |
| Stale epoch or generation | 409 `FENCED`, `stale_assignment_epoch` or `stale_workspace_generation` | Zero effects on the requested resource |
| Incompatible protocol | 503 `EXECUTOR_UNAVAILABLE`, `workspace_protocol_unsupported` | Zero accepted commands |
| Missing or inaccessible handle/receipt/object | Existing 404 semantics for that resource | Zero disclosure |
| Unavailable pinned SHA, unapproved ref or declared tool, unsafe target | 409 `PRECONDITION`, `source_commit_unavailable`, `source_ref_unapproved`, `tool_not_declared` or `workspace_rejected` | Pre-acceptance refusal has zero effects. A failed accepted checkout retains its original command and no ready handle |
| Same command ID, changed bytes | 409 `CONFLICT`, `command_digest_mismatch` | Original receipt stays authoritative |
| Check timeout, cancellation or truncated output | Terminal operation outcome with typed reason and sealed partial bytes where available | Retain current owner until quiescence is verified |

A successful command receipt reports command execution. Check outcome
validity is a separate field. Startup inventories an unfinished effect
before issuing any replacement.

### Qualification

Run transport refusal and replay on the real Fastify acceptor. Exercise
receipt/outbox recovery in the existing command-receipt suites and Web
application through the launch-path integration tests. G1 adds the board
journey under private roots. G2 adds two independently addressed stores.
Update the [supervisor HTTP](../api/supervisor.openapi.yaml),
[host event](../api/async/execution-host-events.asyncapi.yaml) and
[Run SSE](../api/async/web-runs.asyncapi.yaml) contracts alongside the
corresponding executable surfaces.

### MCP placement (Implemented)

```mermaid
flowchart LR
  A[Web A: current Run assignment] -->|Identity check, fenced prepare and dispatch| B[Assigned supervisor B]
  B -->|Verified cache or staged install| W[ACP workload B]
  W -->|Selected HTTPS MCP| H[Remote server]
  W -->|Turn credential in facade process| A
  A -->|New assignment and epoch| C[Supervisor C with separate cache]
```

The workload uses the registered endpoint for its assignment. A local path on A never identifies an executable on B. Publish only after artifact and transitive inputs match the reviewed descriptor. Recheck current trust and fencing at launch. A clean host obtains and validates its own copy. A missing runtime or unavailable distribution leaves the required server unready with a typed reason.

New addressed placements follow the selected host policy in
[ADR-219](../decisions/adr-219.md). Admission checks strict tools/MCP and
read-only runner evidence where required on that selected host. A dispatch
that would create or replace a session rechecks the corresponding assigned
host's evidence. The supervisor owns the prepared repository and worktree.
Run dispatch, events, content, receipts and checkpoint recovery use the durable
assignment's endpoint. [ADR-223](../decisions/adr-223.md) applies the same
assignment and fence to MCP preparation.

For stdio, the assigned host verifies the approved self-contained npm
descriptor and host compatibility, including the publisher, exact release,
archive and file bytes, JavaScript binary, license, dependency and hook
restrictions, OS, CPU and Node engine range. The cache is keyed by descriptor
digest and runtime. Each new session rechecks approval and cache bytes. A cold
install reclaims a bounded batch of staging trees owned by confirmed dead
processes. The review and approval refusal show the same descriptor digest.

### Assigned-host qualification

To reproduce the B/C gate on a machine with Docker and OpenSSL, build the production image from the checkout and run the qualification project. The fixture provisions PostgreSQL, two read-only supervisors, a synthetic npm registry, HTTP MCP and a scoped facade endpoint. Its ACP client issues real tool calls over an isolated network. Each receipt records the execution host and assignment, command, epoch, digest, cache result, tool inventory and child exit. The gate verifies assigned-host tool calls, stale-epoch refusal, offline cache reuse and relocation. Assigned placement and evidence routing have separate regression coverage.

```sh
docker build --target production -t maister-mcp-qualification .
MAISTER_MCP_QUALIFICATION_IMAGE=maister-mcp-qualification pnpm --filter maister-web exec vitest run --project qualification lib/execution-host/__tests__/assigned-host-mcp.qualification.test.ts
```

The public qualification is opt-in. Before starting each supervisor, the
fixture sends one fixed `microsoft_docs_fetch` request to Microsoft Learn MCP
for the public .NET introduction. A separate helper limits egress to the
unprivileged probe process and the pinned HTTPS peer. The fixture disconnects
the public network before starting the supervisor. The log links each public
receipt to the same container and assignment used for the private tool calls.
The pre-rebase shared-workspace fixture recorded HTTP 200 and the requested
9,905-byte document from both hosts. Those historical receipts contain the
call identity, status and digests. The shipping build requires fresh evidence.

Use a local Linux helper image with `iptables` and `ip6tables` and a Docker
release that supports `network connect --gw-priority`. The qualified helper
used Ubuntu 24.04 with iptables 1.8.10. The helper receives network
administration capability in the disposable test container's namespace.

```sh
docker build -t maister-mcp-qualification-filter - <<'DOCKERFILE'
FROM ubuntu:24.04
RUN apt-get update && apt-get install -y --no-install-recommends iptables=1.8.10-3ubuntu2 && rm -rf /var/lib/apt/lists/*
DOCKERFILE
MAISTER_MCP_QUALIFICATION_IMAGE=maister-mcp-qualification \
MAISTER_MCP_QUALIFICATION_PUBLIC_FILTER_IMAGE=maister-mcp-qualification-filter \
pnpm --filter maister-web exec vitest run --project qualification lib/execution-host/__tests__/assigned-host-mcp.qualification.test.ts
```

### Host ledger invariants

- **E-EH-01** — At most one non-retired `local_direct` execution host MUST
  exist. Enforced by: `execution_hosts_local_active_uq` partial unique index;
  the registrar policy under a `SELECT … FOR UPDATE` of the active row.
- **E-EH-02** — A run MUST have at most one `active` assignment and its
  epochs MUST be strictly increasing; a mint NEVER reuses an epoch and
  supersedes only the `active` row (a `released` row stays `released`).
  Enforced by: `execution_assignments_run_active_uq`,
  `execution_assignments_run_epoch_uq`, and `mintAssignment` inside the
  placement-claim transaction.
- **E-EH-03** — Every enveloped command MUST carry a fence; the host MUST
  persist the per-run high-water BEFORE executing and MUST reject
  `epoch < high-water` with 409 `FENCED`, checking the run binding before the
  epoch. Enforced by: `parseCommandBody` + `runCommand` around every
  enveloped route; the `run_fences` sqlite write; tests F1–F2, F7.
- **E-EH-04** — When a higher epoch arrives, every live session of that run
  under a lower epoch MUST be evicted (`session.exited{reason:"fenced"}`)
  before the command executes, inside the command's in-flight execution so a
  concurrent duplicate joins it. Enforced by: `execution-fence.ts` eviction
  under the receipt in-flight map; test F6.
- **E-EH-05** — A command id MUST execute at most once per host: a duplicate
  returns the stored receipt or joins the in-flight execution. Enforced by:
  `command_receipts` primary key + the in-flight map; tests R1–R3.
- **E-EH-06** — An `execution_commands` row MUST exist in state `queued`
  before any wire call, and `accepted_at` / `completed_at` MUST be written
  only after the host's response. Enforced by: the ledger API is the only
  transport caller; test L1.
- **E-EH-07** — Result-derived domain writes (`run_sessions.host_session_id`,
  `acp_session_id`, `execution_assignment_id`; the assignment handle) MUST
  commit in the same transaction as the acknowledgement. Enforced by: the
  ledger ack takes a transaction; test L2.
- **E-EH-08** — `POST /sessions` and every `/sessions/{id}/*` route MUST
  accept only `executionWorkspaceId`; `POST /workspaces/adopt` is the only
  route accepting a path and MUST validate it per the kind matrix. Enforced
  by: Zod strict schemas; tests W5, Z1–Z3, T1. (Strict since the T5.1 flip;
  the transitional bare-body acceptance is gone.)
- **E-EH-09** — Adoption MUST be idempotent on `(runId, realpath)` among
  ACTIVE handles, a release MUST leave the row as history so the same path
  mints a NEW handle, and handles MUST survive a host restart. Enforced by:
  the sqlite `workspaces` table + `workspaces_active_uq`; tests W1, W9.
- **E-EH-10** — After a Web restart, `delivering` / `accepted` rows MUST be
  reconciled from receipts (a `delivering` row with no receipt goes back to
  `queued` first) and non-driverless `queued` rows MUST NEVER be re-sent.
  Enforced by: `recovery.ts`; tests V1–V3.
- **E-EH-11** — A driver MUST bind the assignment its own claim minted
  (`forAssignment` / `executionFor(runId, {assignmentId})`), and a driver
  whose command returns `assignment_fenced` MUST write no run, attempt, HITL,
  or scratch state. Enforced by: every claim transition returns its minted
  assignment; the `fenced:true` result + early returns in every driver; test
  P3. One exception (ADR-166 amendment 2026-09-26, ADR-182): a fenced
  `session.steer`'s message still becomes a queued message — an agent
  successor turn plus `runs.resume_requested_at`, or a scratch row's
  `delivery = 'queued'` — in the transaction of the ledger's `fenced` write;
  no run status is written (`steer-deliverer.integration.test.ts`,
  `agent-steering.integration.test.ts` T3.0(c)).
- **E-EH-12** — No secret value or prompt body MUST be persisted in
  `execution_commands.payload`, receipt bodies, or logs. Enforced by:
  `redactPayload()` at ledger insert — a per-kind ALLOW-list projection (ids,
  names, adapter/model, the counts `promptBytes`, `contentBlockCount`,
  `mcpServerCount`, `contextMountCount`, `has*` flags; nothing else is
  stored); sentinel tests C1, H7.

## Poison paging

The admin poison continuation reads at most 21 tuples in reverse order at or
before its boundary to locate the previous page. It uses the existing partial
poison index and snapshot. The scheduler head read omits the reverse seek.
[The lag read model](../../web/lib/execution-host/events/lag-read-model.ts) owns
the boundary and snapshot. [C18 PostgreSQL coverage](../../web/lib/execution-host/events/__tests__/lag-read-model.integration.test.ts)
exercises reverse navigation from a third page and an empty continuation.

## Anonymized Active Slots telemetry and operational stop (Implemented — ADR-238)

To preserve global concurrency governance and stuck-slot recovery without
exposing private scratch contents to global administrators:

- **Active Slots read model (`getAdminExecutionHostStatus`):** `activeSlots`
  queries active runs (`Pending`, `Running`, `NeedsInput`, `NeedsInputIdle`,
  `HumanWorking`), reusing `loadRunTimings` (`web/lib/queries/run-timing.ts`)
  and `run_cost_rollups` directly without selecting prompt, title, branch, or
  error-message content columns for foreign private scratches.
- **Anonymized projection for non-author `private` scratches:** Slots whose
  `run_kind = 'scratch'` and `visibility = 'private'` (where the admin is not
  the author) emit `type: "private_scratch"`, `author`, `project`, `status`,
  `elapsedMs`, `executionMs`, `usage` (recorded input, output, and cache token counts), `title: null`, `href: null`,
  `canOpen: false`, and `canOperationalStop: true`. Zero private titles,
  prompts, diffs, or branch names reach the admin DTO or logs.
- **Operational stop route (`POST /api/admin/execution-host/slots/{runId}/stop`):**
  Requires a same-origin session with `requireGlobalRole("admin")` and uses `stopOperationalSlotAsAdmin`.
  The service applies scope-specific stop rules, passing the internal-only
  `allowAdminPrivateScratchOperationalStop: true` flag after validating the
  stoppable status allow-list `{Pending, Running, NeedsInput, NeedsInputIdle, HumanWorking}`. Company Run controls require current read, source and cancellation authority. Company stop records its native cancellation intent before draining host sessions.
  Stop invokes `promoteNextPending` for the appropriate pool, logs
  `admin.operational_stop`, and returns
  `{ ok, runId, runStatus, supervisorStopped }`. If Scratch settles before the stop owns its transition, the response is `409 CONFLICT` with `details.reason: slot_already_settled` and the winning `details.runStatus`. The confirmation identifies the slot by its opaque Run ID. Scratch content routes still enforce their unavailable-resource contract.

### External operation recovery (Designed)

Persist the [operation identity](../db/integrations-domain.md) and stable native command before host delivery. A timeout requires reconciliation against the original host, assignment epoch and attempt, including a replacement fence. Never dispatch a second effect from an unverified acknowledgement. Keep object fetch and staging outside SQL locks.

### Private project agent conversations

The negotiated diagnostics response includes purpose-specific smoke evidence only when requested. Require the exact host, policy and runner tuple. A legacy response, an unsupported OS or a stale proof closes admission. Never copy a conversation smoke result into general runner readiness. See the [turn lifecycle](project-agent-conversations.md#state-machine) and [ADR-258](../decisions/adr-258.md).

## Expectations

- **HST-01:** A session requiring evidence may dispatch only when its exact assigned host passes the applicable checks in `assertEnforcementEvidence` or `assertReadOnlySessionCreateEvidence`.
- **HST-02:** `prepareMcpDistribution` must prepare an npm stdio distribution only when the assigned supervisor verifies the approved descriptor, artifact and host runtime.
- **C18:** With an unchanged poison population, Previous from a continuation must restore the prior slice in `(run_id, consumer_name)` order, and an exhausted continuation must still give an authorized administrator a First link.

### Operational preparation recovery (Designed, [ADR-214](../decisions/adr-214.md))

- **APR-03:** Negative dispatch proof is scoped to Run, host, assignment and epoch. Under the same Run and assignment locks as command admission, a current create or prompt command, incarnation or ambiguous current handle requires the dispatched execution path. Command retirement does not remove the dispatch witness. A teardown command is admitted under the exact current owner and settlement claim when applicable.
- **APR-04:** Historical incarnation repair joins retained canonical terminal evidence by exact Run, host, assignment, epoch and host session. A successful checkpoint completion also matches the command ledger and reported session ID. An exact receipt projects a current active incarnation to checkpointed. Replay after projection cursor advance can settle a stale active or lost predecessor. A lost predecessor with checkpoint proof remains outside the open incarnation set and retains the checkpoint reason.

## Edge cases

| Id      | Case                                                                                                                                         | Outcome / code                                                                                                                                                                                                                                                                     | Owning test                                                        |
| ------- | -------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------ |
| X-EH-01 | Pinned key conflicts with the stored key                                                                                                     | supervisor refuses boot, exit 1, `execution-host-key-conflict`                                                                                                                                                                                                                     | H5                                                                 |
| X-EH-02 | New identity at the configured URL while the old host owns non-terminal runs                                                                 | registration refused, `readiness='unavailable'`, `MaisterError("EXECUTOR_UNAVAILABLE")` `{details.reason:"host_identity_mismatch"}`                                                                                                                                                | G4                                                                 |
| X-EH-03 | Host state dir lost                                                                                                                          | new key (unless pinned) → idle-retire or X-EH-02; fences restart at the first command; handles re-adopted lazily                                                                                                                                                                   | G3, K5                                                             |
| X-EH-04 | Command epoch below the host high-water                                                                                                      | 409 `FENCED` → `MaisterError("CONFLICT")` `{details.reason:"assignment_fenced"}`                                                                                                                                                                                                   | F2, E1                                                             |
| X-EH-05 | Same epoch, different assignment id                                                                                                          | 409 `PRECONDITION assignment_mismatch`                                                                                                                                                                                                                                             | F3                                                                 |
| X-EH-06 | `fence.runId` differs from the session's run                                                                                                 | 409 `PRECONDITION run_mismatch`                                                                                                                                                                                                                                                    | F5                                                                 |
| X-EH-07 | Duplicate command with a completed/rejected receipt                                                                                          | verbatim replay + `X-Maister-Command-Replayed` — replay wins over the session liveness guards, so it holds after the session exited                                                                                                                                                | R1                                                                 |
| X-EH-08 | Duplicate command while the original is executing                                                                                            | join, same result                                                                                                                                                                                                                                                                  | R2                                                                 |
| X-EH-09 | Legacy prompt receipt `accepted`, no in-flight (host restarted mid-turn)                                                                                   | 409 `PRECONDITION turn_lost`                                                                                                                                                                                                                                                       | R3                                                                 |
| X-EH-10 | Adopt path outside roots / relative / `..` / missing / symlink escape / gitdir mismatch / not a repo / repo path mismatch / inside state dir | 409 `PRECONDITION {workspace_rejected, rule}` → `MaisterError("PRECONDITION")`                                                                                                                                                                                                     | W5                                                                 |
| X-EH-11 | Create with an unknown handle (store wiped)                                                                                                  | 409 `unknown_workspace` → positive failed-create retirement proof permits one re-adopt and a NEW create                                                                                                                                                                                                            | W6, K5                                                             |
| X-EH-12 | Create with a released handle (worktree re-created at the same path — the ADR-141 reopen)                                                    | 409 `workspace_released` → positive failed-create retirement proof permits one re-adopt and a NEW create; the reopened run spawns again                                                                                                                                                                            | W6                                                                 |
| X-EH-13 | Legacy path field or missing envelope after the strict flip                                                                                  | 409 `legacy_field` (+ `details.field`) / `missing_envelope`                                                                                                                                                                                                                        | Z1–Z2                                                              |
| X-EH-14 | Transport failure with unknown outcome before any receipt                                                                                    | retry the same command id up to budget, then `failed` → `MaisterError("EXECUTOR_UNAVAILABLE")`; a driverless kind stays `queued` after ONE unknown outcome (`delivery_deferred`) for the recovery pass                                                                             | L3                                                                 |
| X-EH-15 | Transport failure after prompt acceptance                                                                                                    | receipt lookup retried 5× → `succeeded{stopReason}` / re-send ONCE to join an in-flight turn / `failed{turn_lost}` / `failed{receipt_missing}` (`MaisterError("ACP_PROTOCOL")`); host still unreachable → `failed{receipt_lookup_failed}` (`MaisterError("EXECUTOR_UNAVAILABLE")`) | L8                                                                 |
| X-EH-16 | Web crash W1 / W2 / W4                                                                                                                       | per the recovery flow above                                                                                                                                                                                                                                                        | V1–V3                                                              |
| X-EH-17 | Supervisor restart during delivery                                                                                                           | same key, new bootId, fences + receipts survive; empty registry does not prove adapter exit; unproven create retains its original command                                                                                                                                                                                               | V3, G2                                                             |
| X-EH-18 | Never-placed legacy run (NULL assignment, no assignment history) reaches `forRun`                                                            | lazy mint `legacy_backfill` with WARN `legacy-run-assigned-lazily`; a PLACED run with no active assignment is refused `MaisterError("PRECONDITION")` `{details.reason:"assignment_missing"}` — its re-entry must mint inside its own claim                                         | Y5                                                                 |
| X-EH-19 | Evicted session's pending prompt                                                                                                             | 409 `FENCED` to the old driver → driver yields                                                                                                                                                                                                                                     | F6, P3                                                             |
| X-EH-20 | Teardown command on a `released` assignment / ordinary session command on `superseded`                                                                    | sent / locally `fenced`                                                                                                                                                                                                                                                            | A5, L6                                                             |
| X-EH-21 | Host receipt write fails after executing                                                                                                     | 500 `ACP_PROTOCOL`; the effect may exist; reconcile catches an orphan session (accepted residual)                                                                                                                                                                                  | R5                                                                 |
| X-EH-22 | Host unreachable at Web boot                                                                                                                 | readiness unavailable; legacy runs still reported (`legacy-runs-unplaced`, once per run); the resolver retries on the next command / sweep (accepted residual)                                                                                                                     | G5, Y4                                                             |
| X-EH-23 | Upgrade to ADR-166 with live pre-ADR-166 sessions                                                                                            | the sessions die with the old supervisor — restart the supervisor first (drain recommended); in-flight runs follow the supervisor-restart semantics, no backfill                                                                                                                   | — (operational; [`../deployment.md`](../deployment.md#11-updates)) |
| X-EH-24 | Host outbox pressured (unACKed at soft) while the manager launches or prompts | host 409 `PRECONDITION event_outbox_backpressure`; the manager records the pressure (`execution_host_pressure`), queues launches `Pending{queueReason: host_pressured}` and parks drivers `EXECUTOR_UNAVAILABLE {reason: "host_pressured"}` until a sample reports `newWorkRefusedBy: null` (ADR-183, amended 2026-09-28) | T3.3, T4.1 |
| X-EH-25 | Host pressured and silent for longer than the stall window | stream classified `pressured`, never repaired or degraded to `lost` (ADR-183) | T3.1 |
| X-EH-26 | Host refuses new work for a limit the pressure bit does not see (physical headroom, retained at hard) | `outboxLimit` / `newWorkRefusedBy` name it; the record stays until `newWorkRefusedBy: null` — no per-sweep resume into a fresh refusal (ADR-183 amendment 2026-09-28) | R-M2 |
| X-EH-27 | A health sample fetched before a refusal commits | the delete matches `pressured_since <= sampledAt`; the refusal's record survives (`held`) | R-M2 |
| X-EH-28 | The sweep dies or throws between the record delete and the drain; or the local host is re-registered | the next sample on which the host admits new work drains both pools | R-M5 |

## Released wait assignment (Implemented)

For the latest released wait epoch, the exact workspace head read requires the same host, project, run, workspace generation, wait occurrence and epoch. Superseded or non-wait epochs are fenced. Read-only admission grants no mutation or slot. The manager rechecks the witness before committing the wait result.

See [the governing contract](waits.md).

## Linked artifacts

- Enrolled supervisor authority and version evidence are governed by [enrollment](execution-host-enrollment.md) and [inventory](execution-host-inventory.md). [Placement](execution-host-placement.md) governs the transition from an unresolved policy to the intent's concrete owner. [Delivery](execution-host-channel.md) governs WSS and authenticated HTTPS polling.

- Decision: [ADR-166](../decisions.md#adr-166-local-execution-host-contract--durable-host-identity-epoch-fenced-assignments-command-ledger-opaque-adopted-workspaces);
  amended topology: [ADR-023](../decisions.md#adr-023-run-web--supervisor-on-the-host-containerize-only-postgres);
  anonymized private-scratch Active Slots & stop (Implemented): [ADR-238](../decisions/adr-238.md);
  file capabilities, multi-window uploads, and Scratch input delivery (Implemented): [ADR-245](../decisions/adr-245.md) and [`scratch-input-delivery.md`](scratch-input-delivery.md);
  host-authoritative AI workspace output verification (`verifyWorkspaceOutputs` / `session.output-verification.v1`, Implemented): [ADR-252](../decisions/adr-252.md) and [`ai-output-verification.md`](ai-output-verification.md).
- ERD: [`../db/execution-hosts-domain.md`](../db/execution-hosts-domain.md);
  column reference: [`../database-schema.md`](../database-schema.md#execution-host-tables-implemented--adr-166-migration-0130).
- Wire: [`../api/supervisor.openapi.yaml`](../api/supervisor.openapi.yaml)
  (`CommandEnvelope`, `AdoptWorkspaceRequest`, `WorkspaceRecord`,
  `CommandReceipt`, `SupervisorErrorBody.details`, `FENCED`),
  [`../api/async/supervisor-sse.asyncapi.yaml`](../api/async/supervisor-sse.asyncapi.yaml)
  (`session.command`, `session.exited.reason=fenced`),
  [`../api/async/web-runs.asyncapi.yaml`](../api/async/web-runs.asyncapi.yaml)
  (opaque pass-through); prose: [`../supervisor.md`](../supervisor.md).
- Errors: [`../error-taxonomy.md`](../error-taxonomy.md) (no new
  `MaisterError` code; `FENCED` + reason tokens).
- Configuration: [`../configuration.md`](../configuration.md)
  (`MAISTER_EXECUTION_HOST_STATE_DIR`, `MAISTER_EXECUTION_HOST_KEY`,
  `MAISTER_WORKSPACE_ROOTS`); deployment: [`../deployment.md`](../deployment.md).
- Related domains: [`runs.md`](runs.md), [`sessions.md`](sessions.md),
  [`hitl.md`](hitl.md), [`reconciliation-gc.md`](reconciliation-gc.md),
  [`scratch-runs.md`](scratch-runs.md), [`agents.md`](agents.md),
  [`workspaces.md`](workspaces.md).
- Source (Implemented): `web/lib/execution-host/*` (including `client/*` and
  `transports/{wss-gateway/*,wss-read-relay/*}`),
  `web/lib/supervisor-client.ts`, `supervisor/src/host-state.ts` (facade) +
  `supervisor/src/host-state/*` (`bindings.ts`, `context.ts`,
  `fences-and-processes.ts`, `outbox.ts`, `pruner.ts`, `receipts.ts`,
  `runtime-files-and-objects.ts`, `schema.ts`, `types.ts`, `workspaces.ts`),
  `supervisor/src/{execution-fence, command-receipts, workspace-registry, workspace-roots, git-policy, workspace-paths, runtime-object-limits}.ts`,
  `supervisor/src/http-api.ts` (facade) + `supervisor/src/http-api/*`
  (`command-runner.ts`, `context.ts`, `diagnostics-probe.ts`, `prompt-engine.ts`,
  `routes-*.ts`, `session-create.ts`, `types.ts`),
  `supervisor/src/workspace-prepare-api.ts` (facade) + `supervisor/src/workspace-prepare/*`
  (`admission-and-receipts.ts`, `routes-reads.ts`, `routes-lifecycle.ts`,
  `routes-workloads-and-outputs.ts`), `supervisor/src/types.ts`.
