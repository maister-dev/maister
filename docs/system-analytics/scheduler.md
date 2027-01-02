# Scheduler service domain

The [Stage D extension](execution-host-placement.md) defines the outbound execution-host contract.

## Purpose

This domain (**Implemented**) covers MAIster's unified background clock: a
stateless, authorized Next.js tick route that claims due jobs, runs bounded
handlers, and records attempts. It generalizes the existing GC cron route into
one polymorphic scheduler without moving scheduling into the supervisor and
without turning recovery sweeps into live-path polling.

## ADR-148 workspace cleanup contract (Implemented)

`system_sweep.default` becomes the single periodic owner of workspace cleanup.
The timer, `/api/cron/tick`, and the immediate `/api/cron/gc` compatibility
surface all request/claim the same durable job and execute only through the
fenced scheduler attempt runner. A winner renews its lease while the bounded
bundle runs and persists the exact aggregate summary; a loser returns
`alreadyRunning` without running a duplicate service. The bundle composes
reconciliation, row-backed GC, disk-only reconciliation, and reconstructible
agent-directory cleanup with isolated per-item failures. No compatibility path
may call a GC bundle directly or create a second scheduler state machine.

Operational agent semantics are **Implemented** in the [operational lifecycle](operational-agent-lifecycle.md),
[result contract](operational-agent-results.md) and [definition contract](operational-agents.md).
They preserve this domain's existing code-delivery behavior.

## Domain entities

- **Scheduler job** (`scheduler_jobs`, Implemented; amended by ADR-241 migration
  `0488`) — durable schedule definition for one `job_kind`, either fixed-interval
  (`cadence_interval_seconds`) or 5-field cron + IANA timezone (`cron_expr`,
  `timezone`), target payload, next fire time, failure counters, and disable
  state. Seeded global system singletons remain interval-only.
- **Scheduler job run** (`scheduler_job_runs`, Implemented) — attempt ledger
  with claim token, terminal status, lease expiry, summary, and error fields.
- **Agent trigger bindings** (`agent_schedules`, Implemented — ADR-089 rework
  of the dead original scheduler bridge) — per-(agent, project) trigger rows:
  cron rows (`cron_expr` + `timezone` + `next_fire_at`, claimed atomically by
  the dispatcher below) and event rows (`event_match.kinds` consumed by the
  `agent_triggers` outbox consumer). The original bridge columns `agent_ref`
  (text), `scheduler_job_id`, and `desired_state` are dropped. See
  [agents.md](agents.md).
- **`agent_tick` dispatcher** (`agent_tick.dispatcher` job, Implemented,
  ADR-089) — the ONE seeded `agent_tick` job (60s cadence, attempt budget
  hardcoded 1 — singleton like the other dispatchers; the
  `MAISTER_MAX_CONCURRENT_AGENTS` env var is repurposed as the agent-RUN
  budget enforced at `tryStartRun`) whose handler finally gets its
  launcher: it claims due `agent_schedules` cron rows
  (`UPDATE … SET next_fire_at = <next> WHERE id = ? AND next_fire_at <=
  now() RETURNING` — one winner, one catch-up fire, no backfill) and fires
  `launchAgentRun`, then runs `promoteNextPending(kind='agent')` as the
  sanctioned recovery sweep for stranded `Pending` agent runs.
  `createSchedulerJobSchema` now rejects `agent_tick` (seeded-singleton
  precedent: `run_schedule`, `domain_event_dispatch`).
- **Tick route** (`GET`/`POST /api/cron/tick`, Implemented) — token-guarded
  clock entry point. It may filter by `jobKind`.
- **GC compatibility route** (`GET`/`POST /api/cron/gc`, Implemented,
  compatibility extension Implemented) — keeps current response semantics and
  runs the GC bundle (workspace + revision GC + capabilities cleanup +
  ephemeral-agent cleanup + terminal/missing-run agent-materialization retry +
  the ADR-148 evaluation-evidence sweep)
  only. It
  does NOT run the keepalive or reconcile sweeps, so the GC cron never transitions
  runs to `Crashed`; that live composition belongs to the `system_sweep` job kind.
- **`webhook_delivery` job kind** (Implemented, ADR-077; amended by ADR-241) —
  outbound-webhook drainer seeded with one global singleton
  `webhook_delivery.default` (60s cadence, interval-only, non-deletable),
  whose handler does fanout + drain + prune each tick. Additional custom
  `webhook_delivery` jobs are admin-creatable and share the same serialized
  budget `webhookDelivery: 1`. See [outbound-webhooks.md](outbound-webhooks.md).
- **`domain_event_dispatch` job kind** (Implemented, ADR-086) — singleton
  domain-event dispatcher (one `domain_event_dispatch.default` job, 60s
  cadence, budget `domainEventDispatch: 1`) whose handler advances
  per-consumer cursors over the `domain_events` outbox each tick. Not
  user-creatable — `createSchedulerJobSchema` rejects it (`run_schedule`
  precedent). See [domain-events.md](domain-events.md).
- **`auto_promote` job kind** (Implemented, ADR-126) — singleton auto-promotion
  sweep (one `auto_promote.default` job, 60s cadence, budget `autoPromote: 1`)
  whose handler each tick evaluates lane-bounded `Review` flow runs and promotes
  the eligible ones through the SAME `promoteRun` choke point (system
  attribution, `autoOnReady: true`). `systemManaged`, not user-creatable. A
  terminal give-up CAS-sets `runs.promotion_hold` + posts exactly one system
  comment; a transient failure retries next tick. Gated by the
  `MAISTER_AUTO_PROMOTION` env kill switch AND the project master toggle.
- **`auto_launch_triaged` job kind** (Implemented, ADR-112; extended for direct project agents in [ADR-255](../decisions/adr-255.md) P5) — singleton
  triaged-task launcher (one `auto_launch_triaged.default` job, 60s cadence,
  budget `autoLaunchTriaged: 1`) whose handler each tick sweeps tasks that are
  `triage_status='triaged'` AND `launch_mode='auto'` AND have either a `flow_id` OR an explicitly authorized automatic direct-agent attachment (`projects.task_queue_settings.allowAgentAutoLaunch = true` AND enabled `agent_project_links.task_participation = 'automatic'`) AND
  classify launchable (no live primary run, dependency blockers cleared, `resolveEdgeDrain` enabled for fresh C2 in production), then admits each through the unified `enqueueQualifiedAutomaticTaskLaunch` path (binding `queue_admitted_at` without setting `runs.launch_mode = 'auto'`).
  `systemManaged`, not user-creatable — `createSchedulerJobSchema` rejects it
  (`run_schedule` precedent). Its predicate is **disjoint** from the orchestrator
  `auto_launch_run_plan` domain-event consumer (ADR-098), which fires only on
  `parent_of`-under-orchestrator tasks carrying a `delegation_spec` (agent or
  Flow target, ADR-163) and dispatches on its kind. Ordinary triaged tasks
  follow [triage.md](triage.md) and the
  [automatic routing contract](direct-agent-routing-automation.md).
- **Scheduler admin** (`/admin/scheduler` page +
  `/api/admin/scheduler-jobs[/{jobId}]` + `/api/admin/run-schedules*`,
  Implemented; amended by [ADR-241](../decisions.md#adr-241-cron-and-timezone-scheduling-for-engine-jobs-unified-admin-scheduler-view-and-global-admin-schedule-management)) —
  admin-only scheduler management. Places the 9 global seeded system singletons
  in `SchedulerClockCard` (interval-only editing), unifies non-singleton engine
  jobs (supporting cron + timezone), project task schedules (`run_schedules`,
  with global-admin CRUD via `/api/admin/run-schedules*`), and one-time launches
  in one filterable table with project filter, and moves queue diagnostics to
  the bottom.
- **Run-schedule dispatcher** (`run_schedule.dispatcher` job, `job_kind =
  'run_schedule'`, Implemented) — the ONE seeded job whose handler claims due
  `run_schedules` rows and fires them through `launchRun`. Cron expressions and
  overlap policy live in the `run_schedules` table, NOT in `scheduler_jobs` —
  see [`run-schedules.md`](run-schedules.md). `createSchedulerJobSchema`
  deliberately rejects this kind (the seeded singleton is the only instance;
  disabling it on `/admin/scheduler` is the global kill switch).
- **One-time task launch dispatch** (Implemented, ADR-139) — the same seeded
  `run_schedule.dispatcher` also scans due `scheduled_task_launches` under
  its existing bounded job budget. Each intent claims and persists a durable
  pre-Git reservation before it enters `launchRun`; this is not a new clock,
  job kind, per-intent job, supervisor concern, or direct `runs` insert. Job
  summaries separately report claimed, launched, retried, failed, late,
  and truncated one-time-intent counts. See
  [`project-automations.md`](project-automations.md).
- **Target payloads** (`scheduler_jobs.target`, Implemented) —
  per-kind JSON payload persisted for engine handlers. `command`
  targets are either `http_ping` (`url`, optional `timeoutMs`) or
  `console_ping` (`host`, optional `timeoutMs`). `flow_run` targets use a
  required task id plus optional `runnerId`, `baseBranch`, and `targetBranch`.
  `system_sweep`, `run_schedule`, `webhook_delivery`,
  `domain_event_dispatch`, `agent_tick`, `auto_launch_triaged`,
  `evaluation_dispatch`, and `evaluation_suite_scan` use `{}`
  in the seeded rows.
- **`repo_delivery_scan` job kind** (**Implemented, ADR-134**) — one
  system-managed job per non-archived project, targeted at `{ projectId }` and
  never creatable from the admin API. It fetches the configured `origin`, then
  scans only `origin/<target branch>` into cached daily repository-delivery
  rollups. Fetch/provider parsing finishes before its one delete-and-replace
  transaction; a failed scan preserves the prior successful cache and native
  `maxFailures=3` isolates the bad project. Archive skips/disables the job;
  unarchive idempotently re-enables/seeds archive-style disabled jobs, but
  never clears a native threshold-poisoned job. This is the sole Git-fetch
  path for agentization—Observatory reads never fetch.
- **`pr_state_scan` job kind** (**Implemented, ADR-140**) — one system-managed job
  per non-archived project (NOT a global singleton), seeded like
  `repo_delivery_scan` via `ensurePrStateScanJobs` invoked from
  `ensureDefaultSchedulerJobs` on every tick; archived projects are disabled via
  `disableArchivedPrStateScanJobs`, and it is never creatable from the admin API.
  A keyset cursor lives in `scheduler_jobs.target->'cursor'` (the `auto_promote`
  idiom); cadence is the `PR_STATE_SCAN_CADENCE_SECONDS = 300` code constant (no
  env var). Each tick pages project workspaces with `pr_url IS NOT NULL AND
  (pr_state IS NULL OR pr_state = 'open')` (backed by a partial index) and reads
  each PR through the `getPrState` capability on the provider adapters
  (`gh`/`glab`/Gitea REST) — provider CLI/REST only, **zero LLM/agent tokens**,
  it **never calls the supervisor client**, and it **never mutates git or
  `runs.merge_commit_sha`** (that column stays owned by `repo_delivery_scan`,
  ADR-134). On each detected PR-state edge it writes the `workspaces` PR columns
  and emits a webhook in one edge-guarded single transaction, idempotent across
  re-scans: merged → `run.pr_merged` + a `run_pr_merged` `task_activity`; closed
  → `run.pr_closed`; conflicts → `run.pr_conflicts`. Poison policy: EVERY failed
  read — missing CLI / network / 5xx, and 404/not-found alike — skips the item
  this tick and leaves `pr_state` untouched (a 404 may be a permission denial,
  not a deleted PR), while the keyset cursor advances past it so no row can stall
  the job and `recordJobAttemptResult` max-failures/backoff protects the job —
  one bad row can never stall the per-project job.
  - Registration fan-out (this kind is `systemManaged` and non-creatable, so it
    is wired, not authored): the `SchedulerJobKind` union plus the
    `schedulerJobs.jobKind` and `schedulerJobRuns.jobKind` enums (3 schema
    edits); `ALL_SCHEDULER_JOB_KINDS` + `SCHEDULER_JOB_KIND_CATALOG`
    (`creatable: false`, `systemManaged: true`, NOT in `SEEDED_SINGLETON_IDS`);
    the `budgets.ts` union + `SchedulerBudgetLimits` + `schedulerBudgetLimits()`;
    the `schedulerBudgetForKind` switch in `jobs.ts`; the `claimDueJobs` CTE; the
    dispatch in `tick-service.ts` (plus its PRECONDITION-is-`Failed` catch
    special-case); and i18n `adminScheduler.kind.pr_state_scan` (EN + RU). The
    admin UI is data-driven (no hardcoded kind list). Handler:
    `web/lib/scheduler/handlers/pr-state-scan.ts`.
- **`evaluation_dispatch` job kind** (**Implemented, ADR-148** — Evaluation Lab
  T3.3) — the ONE seeded singleton evaluation dispatcher
  (`evaluation_dispatch.dispatcher` job, 60s cadence, budget
  `evaluationDispatch: 1`, `max_failures` 3, `systemManaged`, not
  user-creatable). Its handler `runEvaluationDispatchTick`
  (`web/lib/evaluations/dispatcher/tick.ts`) each tick: (1) reaps timed-out
  judge attempts (`running` past the panel-policy `timeoutMs`, anchored at
  `running_at`); (2) drives up to 20 queued `evaluation_executions` through the
  intent-first CAS FSM `queued→capturing→checking→judging` — evidence capture,
  objective checks over the live fact source, then idempotent judge-panel
  launch (a lost `queued→capturing` CAS means another tick owns the row and is
  left untouched); (3) re-checks up to 50 `judging` panels for
  quorum/all-terminal advance (recovery for a judge submit that never fired
  completion and for reaped timeouts). A capture/check step failure poisons the
  execution to terminal `failed` and, within the method's `maxRetries` budget,
  spawns a `retry_of` successor; a judging-phase transient is retried next tick,
  never terminalized. An interactive execution start additionally fires an
  immediate in-process kick (`kickEvaluationDispatch`, fire-and-forget) so the
  FSM does not wait for the 60s cron — the durable singleton tick remains the
  backstop.
- **`evaluation_suite_scan` job kind** (**Implemented, ADR-147** — Evaluation
  Lab T7.2) — the ONE seeded singleton suite scanner
  (`evaluation_suite_scan.dispatcher` job, 60s cadence, budget
  `evaluationSuiteScan: 1`, `max_failures` 3, `systemManaged`, not
  user-creatable). Its handler `runEvaluationSuiteScanTick`
  (`web/lib/evaluations/suites.ts`) scans every enabled `evaluation_suites`
  row via `runEvaluationSuiteScan`: a capped per-tick scan that generates one
  one-task Study per due definition task, idempotent per the
  `(suite_id, task_id, scan_key)` UNIQUE dedup (already-linked tasks are
  filtered BEFORE the cap so tasks past the cap are never starved by
  re-selection), poison-safe per task AND per suite (a failing task/suite is
  counted and skipped, never aborting the tick). A `regression` suite no-ops
  while its watched trigger revision equals `last_trigger_revision`; the
  default tick passes no `resolveTrigger`, so a regression suite scans once per
  definition version until a package-catalog resolver is threaded through.
  Suites ride the polymorphic scheduler clock — there is NO second scheduler.

## State machine

```mermaid
stateDiagram-v2
    [*] --> Due: next_run_at <= now<br/>disabled_at is null
    Due --> Claimed: atomic UPDATE + attempt insert
    Claimed --> Running: handler starts
    Running --> Succeeded: handler ok
    Running --> Failed: handler error / timeout
    Running --> Skipped: terminal precondition skip
    Claimed --> Failed: lease expires before start
    Failed --> Disabled: consecutive_failures >= max_failures
    Skipped --> Disabled: consecutive_failures >= max_failures
    Succeeded --> [*]
    Failed --> [*]
    Skipped --> [*]
    Disabled --> [*]
```

### Clock lifecycle (Implemented — P0-6, 2026-09-22)

The driver is resolved once at boot from two variables and is then visible on
`/admin/scheduler`. An invalid `MAISTER_SCHEDULER_TIMER_ENABLED` refuses boot
with `CONFIG` — validated alongside the lag threshold BEFORE the durable
workers start, so a misconfigured process never reaches a half-started state.

```mermaid
stateDiagram-v2
    [*] --> Resolve: boot reads MAISTER_SCHEDULER_TIMER_ENABLED<br/>and MAISTER_CRON_TOKEN
    Resolve --> FallbackTimer: unset + no token<br/>or literal true
    Resolve --> ExternalTick: literal false + token present
    Resolve --> MissingTick: literal false + no token
    Resolve --> RefusedBoot: any other value (CONFIG)

    FallbackTimer --> TickRunning: interval fires and no tick is active
    FallbackTimer --> OverlapSkipped: interval fires while a tick is active
    OverlapSkipped --> OverlapSkipped: streak grows, WARN emitted once
    OverlapSkipped --> TickRunning: running tick finishes<br/>streak settled with ITS OWN completion (INFO)
    TickRunning --> FallbackTimer: completed / partial / failed / maintenance_noop

    ExternalTick --> TickRunning: POST /api/cron/tick with the token
    MissingTick --> [*]: boot WARN names both variables; no tick ever fires
```

Each invocation is paired by id: `schedulerTickStarted` mints it,
`schedulerTickFinished` closes it and returns that invocation's outcome to the
caller that started it. Nothing reads the process-wide "last completed" tick to
describe a tick it ran, because a concurrent cron invocation may have finished
in between.

## Process flows

**Implemented under [ADR-253](../decisions/adr-253.md) (`ISO-04`, `EDGE-ISO-16`; installed-service qualification remains `Planned`).** A protected launch requires the [frozen decision](execution-isolation.md#board-launch-and-refusal) and live authority for each effect, including pre-launch work. Unknown retirement holds the physical slot across terminal Run status and scheduler failover.

### Authorized tick

```mermaid
flowchart TD
    Req([GET or POST /api/cron/tick]) --> Cfg{MAISTER_CRON_TOKEN configured?}
    Cfg -- no --> R503[503 CONFIG]
    Cfg -- yes --> Tok{X-Maister-Cron-Token matches?}
    Tok -- no --> R401[401 UNAUTHENTICATED]
    Tok -- yes --> Fence{MAISTER_UPGRADE_MAINTENANCE set?}
    Fence -- yes --> R200F[200 empty tick summary, no job claimed]
    Fence -- no --> Bootstrap[ensure system_sweep.default exists]
    Bootstrap --> Reap[reap expired Claimed/Running attempts]
    Reap --> Dispatch{time and job budget left and maintenance off?}
    Dispatch -- no --> Resp{any attempt failed or skipped?}
    Dispatch -- yes --> Claim{claim one due job with free kind capacity}
    Claim -- none --> Resp
    Claim -- claimed --> Handle[run job handler]
    Handle --> Summary[record attempt result]
    Summary --> Dispatch
    Resp -- no --> R200[200 tick summary]
    Resp -- yes --> R207[207 partial tick summary]
```

Each tick considers jobs due at its start and claims one immediately before
running it. A short database transaction serializes capacity checks across
workers and releases its lock before the handler starts. Each tick gives
preference to eligible kinds it has served fewer times. Ties go to the kind
least recently dispatched across workers, then to the oldest due job. A tick
can reuse a kind's slot as soon as the previous attempt finishes.
Admission stops after 25 jobs or one configured tick interval, capped at
60 seconds. A running handler can finish after this deadline. Remaining jobs
retain their due times and have no attempt or lease from this tick.

All PR scans in one tick share the existing allowance of 50 workspace
candidates and five wait-publication candidates. Reaching either allowance or
receiving an explicit provider rate limit closes the PR lane for the rest of
that invocation. Other kinds can still run. A throttled workspace PR keeps its
place at the front of the next scan, and later candidates remain behind it in
the durable project cursor order.

The upgrade maintenance fence (S4.1) sits before the bootstrap: while
`MAISTER_UPGRADE_MAINTENANCE` is set the tick claims no job and returns a
zeroed summary, and the system sweep additionally refuses `PRECONDITION`
`upgrade_maintenance_fence` if a caller reaches it directly, so a staged
execution data-plane upgrade cannot have its inventoried sources unlinked
underneath it. See [execution data cutover](execution-data-cutover.md).

The host-pressure fence (Implemented — ADR-183) sits beside it and is not the
same thing: it claims nothing new but keeps the tick running. While the local
execution host's pressure record (an `execution_host_pressure` row) is set,
`effectivePoolCap` answers a zero cap with fence `host_pressured` to every
former `capForPool` reader — `tryStartRun`, `promoteNextPending`, the resume
and turn claims — so launches queue `Pending` with `queueReason:
"host_pressured"` and idle resumes stay queued (a node-interrupt resume is
deferred instead). The scratch/assistant budgets and the `maxConcurrentRunsCap`
readers (crash recover, the ADR-160 rework claim, schedule dispatch) are not
fenced. The `system_sweep` job keeps sampling host health: every sample on
which the host admits new work (`newWorkRefusedBy: null`; an older host:
`pressured: false`) auto-resumes the host-pressure node interrupts and drains
both pools with `promoteNextPending` up to their caps — each step under its own
error boundary, so a crash or a throw between the record delete and the drain
is finished by the next sample (ADR-183 amendment 2026-09-28). The
maintenance fence is not widened by this and still gates only the tick and the
two promotion edges.

### Catch-up without backfill

```mermaid
flowchart TD
    Due[Job overdue by N intervals] --> Claim[one atomic claim]
    Claim --> Advance[set next_run_at to first interval after claim time]
    Advance --> Fire[run handler once]
    Fire --> Done[missed intervals dropped]
```

### System sweep composition

```mermaid
flowchart TD
    Sweep[system_sweep handler] --> Keepalive[runSweepTick]
    Sweep --> Reconcile[runReconcileSweep]
    Sweep --> CostReconcile[reconcileTerminalCostRollups]
    Sweep --> Gc[workspace + revision GC]
    Sweep --> CapCleanup[runCapabilitiesCleanupSweep]
    Sweep --> EvalEvidence[sweepEvaluationEvidence — ADR-148 orphan-capture + two-stage delete]
    Sweep --> BrainDecay[runBrainDecaySweep — ADR-122, hourly self-throttle]
    Sweep --> BrainReindex[runBrainReindexSweep — ADR-122 reindex worker]
    Keepalive --> Summary[aggregate result]
    Reconcile --> Summary
    CostReconcile --> Summary
    Gc --> Summary
    CapCleanup --> Summary
    EvalEvidence --> Summary
    BrainDecay --> Summary
    BrainReindex --> Summary
```

**Cost-rollup backstop reconcile (ADR-117 — Implemented).**
`reconcileTerminalCostRollups` is the completeness
guarantee for `run_cost_rollups`: it keys on `runs.ended_at` (set on every
terminal transition), **not** a status allow-list and **not** a domain event,
because scratch success emits no terminal event and would otherwise never get a
rollup. Progress is tracked by the durable `runs.cost_reconciled_at` marker
(migration `0084`), stamped on every attempt (reconciled / missing-cost / error)
so an unreconcilable run is attempted once and settled instead of monopolizing
the bounded scan, and a pre-`0083` rollup with empty `by_runner` is re-reconciled
once to backfill it. Candidate predicate: `ended_at IS NOT NULL AND ended_at >
now − lookback AND (cost_reconciled_at IS NULL OR cost_reconciled_at < ended_at +
SETTLE_GRACE)`, ordered by `ended_at` and bounded by a per-tick limit (reuses the
existing sweep limit; no new var). `SETTLE_GRACE` (~2 min, a module constant)
forces one extra re-reconcile so the supervisor's async final `cost.jsonl` flush
is captured; once the marker passes `ended_at + SETTLE_GRACE` the run is skipped
(no disk thrash). Lookback comes from
`MAISTER_COST_RECONCILE_LOOKBACK_HOURS` (default 168h = 7-day GC horizon; see
[configuration.md](../configuration.md)). The supported `runs_ended_at_idx`
partial index backs the bounded scan. The `cost-rollup-reconcile` domain-event
consumer (see [domain-events.md](domain-events.md)) is a separate low-latency
fast-path over event-emitting terminals; the sweep owns historical backfill and
every no-event terminal.

### Admin cockpit, unified schedules view, and typed target editing (amended by ADR-241)

The admin screen is a three-layer operator cockpit over `scheduler_jobs`,
`run_schedules`, and read-only one-time `scheduled_task_launches`:

- **Layer 1 (`SchedulerClockCard`):** clock driver/health telemetry plus all 9
  global seeded system singletons with interval-only editing (`cadenceIntervalSeconds`,
  `maxFailures`, `enabled`, no Delete).
- **Layer 2 (`SchedulerUnifiedTable`):** unified filterable table combining
  active-project `run_schedules` (editable via `/api/admin/run-schedules*` and
  `AdminRunScheduleModal`), non-singleton `scheduler_jobs` (per-project scanners
  and custom engine jobs supporting interval or 5-field cron + IANA timezone per
  ADR-241 migration `0488`), and read-only one-time `scheduled_task_launches`
  linking to `/projects/{slug}?tab=automations` without exposing reservation
  paths, branch names, or raw launch payloads.
- **Layer 3 (Diagnostic queues):** `Brain index queue` and `Workspace
  reconciliation findings`.

```mermaid
flowchart TD
    Admin["Global admin opens /admin/scheduler"] --> Clock["Layer 1: Clock Card + 9 singletons"]
    Clock --> SingletonEdit["Interval-only modal (cadence/maxFailures/enabled)"]
    Admin --> Unified["Layer 2: Unified Schedules & Jobs table<br/>(Type · Project · Kind · State)"]
    Unified --> ScheduleEdit["AdminRunScheduleModal<br/>/api/admin/run-schedules*"]
    Unified --> JobEdit["SchedulerJobEditModal<br/>(Cron + TZ or Interval)"]
    JobEdit --> TargetKind{"job kind"}
    TargetKind -- command --> Cmd["Typed command target<br/>http URL or console host"]
    TargetKind -- flow_run --> Flow["Typed flow_run target<br/>task id + optional runner/branches"]
    TargetKind -- system_sweep/webhook/scanner --> NoTarget["No target editor<br/>schedule/maxFailures/enabled"]
    Unified --> Link["Open owning project<br/>/projects/{slug}?tab=automations"]
```


Manual project agent cron fires use the same reservation, execution and recovery path as calendar claims. The operator key identifies a distinct attempt. Only the automatic scanner advances the next calendar occurrence.

The [one-time schedule controls](external-agents-and-schedules.md) claim a reservation and record the operation in one transaction. Native dispatch runs after commit. The stale-claim worker recovers a reservation if the API process exits at that boundary.

[Recurring schedule dispatch](run-schedules.md) retains the original occurrence stamp on lease recovery. Lease renewal changes the lease timestamp independently of the configuration revision.

## Scheduled request input (Implemented)

Per-cron current input and immutable claim/run retention are specified in [scheduled agent requests](scheduled-agent-requests.md). Protected request bodies are stored separately from viewer-safe trigger telemetry; existing admission, completion and permission policies remain authoritative.

## Addressed placement Stage C

Use the authorized pinned host for each queued intent. Under the existing
global admission lock, claim eligible host capacity before workspace writer
claims. Maintain that lock order on each dispatch path. Count live claims for
the physical host. A saturated, stale or draining host leaves the intent
waiting with a bounded reason and preserves existing ordering among eligible
queued intents.

Migration `0397` records one reservation per physical assignment. Admission
locks the host row under the existing scheduler lock before counting occupied
slots. A selected-host limit applies in addition to the global pool limit.
The queue reports host capacity, drain, pressure or unavailability for the
selected host. The execution-host admin screen shows configured limits and
drain state. Existing reservations can complete and reconcile while the host
is draining. To admit new work again, clear drain in Web configuration and
reload Web. The scheduler sweep verifies each configured peer's identity and
samples its own pressure before draining eligible work.

A stale heartbeat or partition refuses new placement on the affected host.
The current assignment, workspace writer claim and consumed capacity remain
owned. G2 does not issue time-based execution authority. Process restart,
elapsed time and an empty volatile inventory do not prove quiescence.
Replacement requires a positive owning-host witness for the exact host,
assignment epoch and process group with no outstanding effects. The
owning host reconstructs this evidence from its durable command and process
journal after restart. Then Web releases capacity under CAS and an authorized
retry can reserve the next epoch. Dirty work stays pinned and can only be
reused under verified workspace ownership. A late receipt can settle historical
evidence under its original epoch. It cannot mutate a successor.
The competing-worker and partition scenarios C-14 and C-15 own these proofs.

## Engine Jobs read

The admin cockpit counts the non-singleton `scheduler_jobs` selection by project
(`__global__` or active `projectId`), job kind, and disabled state
(`excludeSeededSingletons: true`), clamps the page, and reads a 50-row window in
one read-only snapshot. The last-attempt projection runs on the selected window.
The 9 seeded system singletons are read separately for `SchedulerClockCard` via
`listSystemSingletonSchedulerStatusRows()`. The scheduler jobs GET retains its
bounded `{ jobs }` response. [Scheduler queries](../../web/lib/queries/scheduler.ts)
own these read shapes. [C17 PostgreSQL coverage](../../web/lib/scheduler/__tests__/job-admin.integration.test.ts)
and [migration 0488 integration coverage](../../web/lib/db/__tests__/migration-0488-scheduler-jobs-cron.integration.test.ts)
exercise filtered counts, ordering, latest attempts, cron/tz advancement, and
page clamping.

### Private project agent conversations

C1 reserves an empty workspace while a private Run is Pending. Recheck host and attachment limits before Running. Filter expired or revoked turns before applying candidate limits. Idle threads consume no capacity. The private owner handles stops without parking in C3 or emitting task events. See the [turn lifecycle](project-agent-conversations.md#state-machine) and [ADR-258](../decisions/adr-258.md).

Under [PAC-03](project-agent-conversations.md#expectations), a claim-time refusal
or locked private Run leaves the next C1 window open to eligible private and
ordinary peers. Exclude the refused IDs for this promotion only. Probe at most
three windows outside the scheduler lock and preserve a final ordinary-only
selection when the private budget is exhausted.

## Expectations

- **C17:** The Engine Jobs page must report the filtered count and render the corresponding slice from the same snapshot, including jobs past the legacy API cap and the effective last page after a mutation.
- The tick route MUST be stateless; all idempotence comes from DB claims and
  attempt leases.
- `scheduler_jobs` MUST enforce mutually exclusive schedule modes via
  `scheduler_jobs_schedule_shape_check` (Implemented — ADR-241, migration `0488`):
  either fixed-interval (`cadence_interval_seconds > 0`, `cron_expr IS NULL`,
  `timezone IS NULL`) or 5-field cron + IANA timezone (`cron_expr`, `timezone`,
  `cadence_interval_seconds IS NULL`). All 9 seeded global system singletons
  MUST remain fixed-interval-only (`PATCH`/`POST` refuse cron mode with `422`),
  reject `DELETE` with `409 scheduler_job_system_managed`, and reject `target`
  overwrites (`422 scheduler_job_target_invalid`) so internal cursors are never
  wiped. Reserved singleton IDs MUST NOT be created under a mismatched `jobKind`
  (`422 CONFIG`). Switching a job from cron mode back to interval mode without
  an explicit `nextRunAt` MUST clamp `next_run_at` to
  `least(next_run_at, now() + cadence_interval_seconds)` so far-future cron
  timestamps do not leave the job dormant. Re-enabling a disabled cron job with
  an invalid stored `cron_expr`/`timezone` MUST fail with `422` (whether or not
  `nextRunAt` is supplied) instead of returning `200 OK`. Project-scoped
  `scheduler_jobs` MUST enforce `projects.archived_at IS NULL` across creation,
  updates, deletion (`409 PRECONDITION`), claiming, tick-time disabling
  (`disableArchivedProjectSchedulerJobs`, which sets `archivedDisabled: true` in
  `target` only on system-managed scanners so custom `command`/`flow_run` target
  schemas remain valid after unarchive), transactional cron-scanner unarchive,
  and Layer 2 listing; `flow_run` jobs MUST validate that `target.taskId`
  belongs to an active project (matching `projectId` when set) and derive
  `project_id` from that active task when `projectId` is omitted.
  Claim-time interval advancement MUST use `bigint` arithmetic to avoid `int4`
  overflow; claim-time cron advancement MUST anchor `nextFireAt` on
  `max(now, previous_next_run_at)` inside the `claimDueJobs` transaction using
  `web/lib/run-schedules/cron.ts`, poison-disabling any corrupted cron row
  (`disabled_at`, `consecutive_failures >= max_failures`, attempt `Failed`,
  tick `partial`) without starving healthy due jobs.
- A due job MUST produce at most one unexpired `Claimed` or `Running` attempt.
- Clock outage catch-up MUST run one attempt only and never backfill missed
  fixed-interval periods.
- The tick service MUST idempotently seed `system_sweep.default` with a 60-second
  cadence so the recovery sweep is live after migration without hand-authored
  SQL; it MUST likewise seed `run_schedule.dispatcher` (60-second cadence,
  `max_failures` 3; Implemented, ADR-071), `webhook_delivery.default`
  (60-second cadence; Implemented, ADR-077), `domain_event_dispatch.default`
  (60-second cadence; Implemented, ADR-086), `agent_tick.dispatcher`
  (60-second cadence; Implemented, ADR-089), and
  `auto_launch_triaged.default` (60-second cadence; Implemented, ADR-112), and
  `auto_promote.default` (60-second cadence; Implemented, ADR-126), and
  `evaluation_dispatch.dispatcher` + `evaluation_suite_scan.dispatcher`
  (60-second cadence each; Implemented, ADR-148/ADR-147).
- Atomic claim MUST enforce per-kind budgets in SQL before an attempt is created:
  `command` uses `MAISTER_MAX_CONCURRENT_COMMANDS`; `agent_tick` is a hardcoded
  budget of 1 (singleton dispatcher; Implemented — its former
  `MAISTER_MAX_CONCURRENT_AGENTS` attempt budget is repurposed as the
  agent-run budget at `tryStartRun`, see [agents.md](agents.md)); `flow_run`
  remains delegated to the existing
  Flow run launch/concurrency path; `run_schedule` is a hardcoded budget of 1
  (serial dispatcher, like `system_sweep`; Implemented, ADR-071); `webhook_delivery`
  is a hardcoded budget of 1 (singleton drainer; Implemented, ADR-077);
  `domain_event_dispatch` is a hardcoded budget of 1 (singleton dispatcher;
  Implemented, ADR-086); `auto_launch_triaged` is a hardcoded budget of 1
  (singleton launcher; Implemented, ADR-112); `evaluation_dispatch` and
  `evaluation_suite_scan` are each a hardcoded budget of 1 (singleton
  dispatchers; Implemented, ADR-148/ADR-147).
- `agent_tick` MUST be the seeded `agent_tick.dispatcher` singleton only —
  `createSchedulerJobSchema` rejects the kind (Implemented; the earlier
  "stub without a launcher records `Skipped`/`PRECONDITION`" seam is
  superseded by the real launcher). A claimed cron row MUST fire exactly
  once per due window (atomic `next_fire_at` claim) and a missed window
  MUST fire once, never backfill.
- Terminal attempt writes MUST be fenced by attempt status so a handler that
  returns after lease expiry cannot turn a reaped `Failed` attempt into
  `Succeeded`.
- `system_sweep` MUST remain a recovery/cleanup sweep and NEVER a live
  state-transition poller.
- `pr_state_scan` (**Implemented, ADR-140**) MUST write `workspaces.pr_state`
  ONLY from a successful provider read (a failed read — including 404/not-found —
  MUST leave it untouched), MUST NEVER launch an ACP session or call the
  supervisor client, and MUST run on a per-project cadence of
  `PR_STATE_SCAN_CADENCE_SECONDS` (300s) rather than as a global singleton.
- `pr_state_scan` (**Implemented, ADR-207**) MUST emit exactly one `run.pr_merged`
  domain event in the same transaction as its merged edge, and none for a failed
  read, a closed-unmerged PR or a re-scan of an already-merged workspace.
- Clock resolution is one contract shared by boot and UI: unset timer plus no
  cron token selects the 60-second `fallback_timer`; unset timer plus a token
  selects `external_tick`; explicit `true` selects the fallback even with a
  token; explicit `false` plus a token selects external; explicit `false`
  without a token is `missing_tick` and emits one boot WARN naming both
  variables. Empty means unset; every other nonempty value is `CONFIG`.
- `/api/cron/gc` MUST keep its existing auth and response contract and run the
  shared GC bundle (workspace + revision GC + capabilities cleanup +
  ephemeral-agent cleanup + terminal/missing-run agent-materialization retry +
  the ADR-148 evaluation-evidence sweep)
  only; it MUST
  NOT run the keepalive or reconcile sweeps that `system_sweep` performs.
- `/admin/scheduler` MUST keep `scheduler_jobs` and `run_schedules` distinct in
  storage and semantics while presenting non-singleton engine jobs, active
  project task schedules, and read-only one-time launches in a single
  filterable unified table (ADR-241) with explicit row-type chips and
  separate mutation APIs (`/api/admin/scheduler-jobs*` vs
  `/api/admin/run-schedules*`).
- `/admin/scheduler` MUST begin with a standalone scheduler-clock card. It shows
  resolved driver, configured fallback interval, cron-token presence, local
  process/observation identity, active tick count, last start/finish/duration,
  and outcome (`completed | partial | failed | maintenance_noop`). Timer overlap
  counters are process-local and reset on restart. The first skipped firing in
  a streak WARNs with length one; settlement INFO reports the final streak.
  Full tick telemetry is process-local. Durable per-job activity is cluster
  evidence from `scheduler_job_runs`, never relabeled as an entire tick.
  A returned tick is `partial` when at least one claimed attempt is `Failed` or
  `Skipped` (including a routine PRECONDITION skip or a corrupt-cron claim
  failure), `completed` when all attempts succeed, `failed` when the tick
  throws, and `maintenance_noop` when the upgrade fence prevents claims.
- The Clock Card MUST always include all 9 global seeded system singletons
  (`system_sweep.default`, `domain_event_dispatch.default`,
  `run_schedule.dispatcher`, `agent_tick.dispatcher`,
  `webhook_delivery.default`, `auto_launch_triaged.default`,
  `auto_promote.default`, `evaluation_dispatch.dispatcher`,
  `evaluation_suite_scan.dispatcher`) with interval cadence, last/next/status
  telemetry, and an interval-only Edit control independently of the unified
  table filters and pagination. Missing, disabled, overdue, never-run, and
  failed states stay visible. Seeded singletons are excluded from the unified
  table below. The Brain card contains only its queue.
- `/admin/scheduler` MUST show the Brain index queue from `brain_index_jobs`,
  active rows first, with project, source, reason, status, progress, created
  time, source `last_indexed_at`, and source/job error context. The queue is
  drained by `system_sweep.default`, not by a separate Brain-specific worker.
- Scheduler job kind lists MUST share one catalog (`web/lib/scheduler/job-catalog.ts`)
  across parsing, filtering, creation, and editing. All 13 DB-supported kinds
  are visible on `/admin/scheduler`: the 9 global seeded singletons live
  exclusively in `SchedulerClockCard` (Layer 1, always visible regardless of
  filters), while the Layer 2 Unified Schedules & Jobs table (`excludeSeededSingletons: true`)
  exposes and filters over the 6 `NON_SINGLETON_SCHEDULER_JOB_KINDS`
  (`command`, `flow_run`, `system_sweep`, `webhook_delivery`,
  `repo_delivery_scan`, `pr_state_scan`) and ignores singleton-only `jobKind`
  URL params.
- Custom job creation MUST match the admin API schema. The seeded singleton
  kinds `agent_tick`, `run_schedule`, `domain_event_dispatch`,
  `auto_launch_triaged`, `auto_promote`, `evaluation_dispatch`, and
  `evaluation_suite_scan` are not creatable as duplicates. `webhook_delivery`
  policy MUST stay consistent across schema, catalog, docs, and UI.
- The admin editor MUST build `scheduler_jobs.target` from typed fields.
  Raw JSON MUST NOT be the primary write UI; a read-only advanced preview is
  acceptable for diagnostics.
- Engine `flow_run` jobs use a required task id field. Friendly task selection
  stays on the user-facing project schedules tab.
- Seeded singleton rows MUST NOT expose destructive delete in the admin UI.
  Custom/deletable rows require delete confirmation.
- Operator-visible execution failures on the screen MUST come from the last
  `scheduler_job_runs` status/error and existing structured scheduler logs;
  the UI should not invent a second error channel.

### Execution observability summary (Implemented — P0-7, 2026-09-22)

The terminal `system_sweep` attempt summary owns an additive member:

```text
executionObservability = {
  schemaVersion: 1, attemptId, observerId, sampledAt,
  quality: complete | partial | unavailable,
  errors, stream, consumers, poison, commands, workers
}
```

Each source reports a safe `available | unsupported | unavailable` status; the
top-level `errors[]` carries the reason codes. (Implemented — ADR-167 amendment
2026-09-25) The `stream` source's host backlog also carries the host's
`subscriberPauses` and `closes` by reason when the host reports them. They are
monotonic within one `bootId`, which the sample already carries, so an operator
reads sweep-to-sweep deltas; `schemaVersion` stays 1 (additive optional
fields), and no lag verdict reads them. (Implemented — ADR-183) The host
backlog also carries `pressure` — the host's episode `{since, durationMs,
unacknowledgedAtStart, episodes}`, `null` when not pressured — and the sweep
summary's `pressure` member carries the sample's transition, the resumed and
re-driven interrupt counts and the promoted count. One runtime parser owns this JSON
for scheduler/admin readers; unsupported older/newer schemas render unavailable
and restart qualification. The member is capped at 64 KiB UTF-8 JSON. If detail
rows are dropped, identity, comparison state, exact totals and a numeric
`truncated` count of the dropped rows remain; a summary still over the cap after
the row lists are emptied is refused rather than persisted. Raw event/error bodies, prompts,
paths and commands never enter history.

The immediately preceding attempt for `system_sweep.default` is selected by
`job_id`, ordered `(claimed_at DESC, id DESC)`, strictly before the current
row's own `(claimed_at, id)`. Reading it is telemetry, not a precondition: a
failure logs `scheduler-previous-attempt-read-failed` and the sweep proceeds
with no prior observation rather than failing the attempt. It
must be terminal and carry a supported observation; failed/reaped/missing
attempts break continuity rather than being skipped. Transition logs publish
only after the current terminal-result CAS succeeds. The sampled summary log is
pre-persistence evidence and includes attempt ID; the persisted JSON and
post-CAS transition are authoritative. Telemetry timeouts remain diagnostic and
must not enter `bundleErrors` or disable the scheduler job.
- (ADR-121 / [ADR-255](../decisions/adr-255.md) P5, Implemented) `promoteNextPending` is the unified priority-ordered
  admission gate. On a freed slot it admits the single most-critical eligible unit
  across THREE sources — C1 Pending runs, C3 answered-idle resumables
  (`NeedsInputIdle` + `resume_requested_at`), and C2 eligible fresh Backlog tasks
  (both `flow` and `agent` pools via pool-scoped `tasks.queue_claimed_at` + `tasks.queue_claim_generation` two-phase claims) — strictly by
  (`weightOf` weight DESC, classRank, FIFO), NOT a blind `started_at` FIFO. The cap
  invariant is unchanged (one admission per call). The 60s `auto_launch_triaged`
  poll is the C2 BACKSTOP (shares `lib/scheduler/c2-eligibility` with the gate), and
  resume is cap-safe (the D2 bypass is removed) — see [`task-queue.md`](task-queue.md).
  Both apply the Flow-only `MAISTER_TASK_QUEUE_AUTO_RESERVE` (Flow pool only) and the shared Flow+Agent per-project `maxInFlightAuto`
  capacity guards to C2, and wake the matching target pool (`flow` or `agent`) after admission or operational finalization. Delayed `clearC2Claim` and `sweepStaleQueueClaims` compare claim generation and arm/target identity before clearing so an expired cleanup can never erase a replacement claim for the same task ID. C1 and C3 candidates are read `FOR UPDATE ... SKIP
  LOCKED`; a locked row is left for the next eligible sweep or slot-free edge.
  An answered idle run also has the operator's retry, whose own claim admits it
  when the pool is under cap.
- (Implemented — R9 A1) Every due `system_sweep` re-enters this same gate for
  flow/scratch, agent and Librarian pools, even when no usable host-pressure
  sample is returned. Persisted pressure and pool capacity remain gate checks;
  a clear sample resumes host-paused nodes before draining queues. A skipped
  locked row is reconsidered on the first eligible tick after its transaction
  releases, without another slot-free edge. Existing claim CAS prevents a
  sweep, edge or operator retry from launching twice. Permanently ineligible
  shared-tree/parent-cap candidates must be excluded before the bounded
  candidate LIMIT, so they cannot hide a later eligible row indefinitely.
  Dispatch occurs after the gate transaction; a scheduler attempt never awaits
  a whole driver. This changes no API, job kind, run status or migration.
- (Implemented — ADR-165) **Per-orchestrator active-children skip.** Beside the
  existing shared-writer sibling gate, `tryStartRun` and `promoteNextPending`
  MUST skip (and `continue` past) a `Pending` run whose `parent_run_id` names an
  orchestrator already holding `delegation_bounds.maxActiveChildren` children in
  `SLOT_HOLDING_RUN_STATUSES` (`Running | NeedsInput | HumanWorking` — the ONE
  exported constant `countLiveRuns` and `sharedWriterSiblingActive` also use).
  This is a **queue**, never a refusal: the run row already exists and
  `run_delegate` reports `status: "Pending"`. A NULL `delegation_bounds` means
  env-only and imposes no per-orchestrator cap. The global pool cap still
  applies and a lower pool cap wins. Every settle path already calls
  `promoteNextPending`, so a queued child always has a re-promotion edge. See
  [`orchestrator.md`](orchestrator.md) §Bounds and budgets.

## Edge cases

- Missing `MAISTER_CRON_TOKEN` returns `CONFIG`/503 and runs no jobs.
- Token mismatch returns `UNAUTHENTICATED`/401 and never logs the token value.
- Active attempt lease overlap returns no duplicate claim and is not an error.
- Expired attempt lease is reaped as `Failed` before the next claim.
- Jobs waiting for a kind's capacity stay due and can be claimed by a later
  dispatch. A busy kind leaves other kinds' capacity available.
- Handler failure records `Failed` with bounded error context and contributes to
  the route's 207 summary.
- `pr_state_scan` poison item (**Implemented, ADR-140**): a deterministic per-item
  failure (404 / deleted PR, or a `generic`/unsupported provider) is absorbed
  INSIDE the handler — the item is stamped and counted in the summary's `skipped`
  (with `reason: "unsupported_provider"` for a generic remote) and the JOB still
  records `Succeeded`. A transient one (missing CLI / token, network, provider
  5xx) skips the item this tick and advances the keyset cursor, while the native
  `consecutive_failures >= max_failures` backoff isolates a genuinely broken
  project — one bad row never stalls the per-project job or fails the tick.
  Note the job status `Skipped` is unreachable for this kind: `pr_state_scan` is
  deliberately EXCLUDED from the tick's `isSkip` predicate, so a project-scoped
  `PRECONDITION` (an unconfigured origin remote) records `Failed` and consumes
  the bounded retry budget rather than degrading silently forever. The per-item
  `skipped` counter and the terminal job status are different things.
- Invalid per-kind admin target payloads return `MaisterError("CONFIG")` as a
  422 route response. The typed editor should prevent common shape errors, but
  `web/lib/scheduler/job-admin.ts` remains the server boundary.
- Attempting to create seeded-only dispatcher kinds through the admin API
  returns `CONFIG`/422; the UI should not present those options.
- Deleting any system-managed job kind (`agent_tick`, `run_schedule`,
  `domain_event_dispatch`, `auto_launch_triaged`, `auto_promote`,
  `repo_delivery_scan`, `pr_state_scan`, `evaluation_dispatch`,
  `evaluation_suite_scan`) OR any of the 9 seeded singleton rows (including
  `system_sweep.default` and `webhook_delivery.default`) is refused at the
  service boundary (`web/lib/scheduler/job-admin.ts`) with `409 PRECONDITION`
  (`details.reason: "scheduler_job_system_managed"`). The admin UI also hides
  destructive delete on those rows.
- C3 scratch resume (Implemented — 2026-09-27 review fix): the gate's scratch
  arm claims through `claimScratchIdleResume` and dispatches
  `driveScratchIdleResume` with the placement and pre-claim state that claim
  returned, never a post-commit re-read of `runs.execution_assignment_id`,
  which a newer generation may have replaced. A respawn that then fails — the
  recovery-row load, a missing ACP handle, the create — rolls the claim back
  with its original `resume_requested_at`, so the run keeps its C3 place
  instead of staying `Running` with no session. A project-less assistant whose
  launching user no longer holds the edit lock (claim outcome `not_locked`) is
  skipped and stays queued, but yields its place (`resume_requested_at` moves
  to `now()`): the gate has no actor to refuse, and only its owner can unblock
  it, so it must not hold the `limit(cap)` window. It resumes on a later pass
  once the lock is taken again. See
  [scratch runs](scratch-runs.md#reconciliation-grace-and-recover-implemented).

## Wait clock and provider checks (Implemented)

One due job scans bounded batches by due instant and ID. Persist retry disposition and isolate bad inputs without starving later waits. Boot recovery catches up durable open rows. Keep deadlines enabled while stopping intake.

Only the CI scanner schedules recurring provider reads. It uses bounded attempts, a durable cursor and backoff. PR observations come from the existing PR scanner.

See [the governing contract](waits.md).

## Per-attachment capacity and cross-pool fairness (Implemented — ADR-255 P2)

Project standalone agent attachments may carry an optional positive integer
`max_concurrent_runs` ceiling (`agent_project_links.max_concurrent_runs`),
enforced alongside the global `agent` pool cap and execution-host capacity
under the shared scheduler advisory lock (`web/lib/scheduler/attachment-capacity.ts`).
Count a standalone Pending Run that already reserves a host slot against
its attachment limit. Count that owner only once when the Run goes live.
For [DTA-12](direct-task-assignment.md#expectations), a released C3 resume
accounts for a higher-priority reserved Pending owner against the global pool
without debiting the same attachment or host again. Before automatic acceptance,
preview the fresh C2 task's project placement policy and effective attachment
runner against current host readiness and available slots. A higher-priority
task that needs the last compatible host slot takes precedence even when two
global slots remain. The preview acquires no reservation and starts no work.
The same limit includes live slot-holding Runs plus `preparing` and
uncommitted `run_bound` `Pending` preparations attributed to `agent_link_id`
(plus conservative legacy unstamped attribution by `(project_id, agent_id)`
without relabeling), subtracting `ownDebit` once on transitions. Candidate
selection (`promotion-candidates.ts`), per-pool queue reconciliation
(`reconcileTaskLaunchIntents`), `readPoolWork`, `system_sweep` queue drain,
and released idle resumes (`agent-resume-gate.ts`) filter saturated attachments
before bounded limits so blocked rows in one attachment or pool never starve
eligible peers or the `flow` pool. Savepoint-wrapped host reservation checks
roll back cleanly on full-host refusal without burning epochs or leaking debits,
and slot release or limit increases wake waiting queues via `runEventWakeBus`.
Precise `launch_attachment_capacity_wait` blockers are projected in launch
receipts, `listSchedulerTaskLaunchQueueRows` (`web/lib/queries/scheduler.ts`),
and `/work` (`web/lib/queries/work-table.ts`).

## Linked artifacts

- [Stage D placement](execution-host-placement.md) describes the ordinary task reservation while source is pending, the provisional host debit, and its transfer to the Run assignment under the scheduler lock. Global Flow and agent limits still apply to the placement transaction.
- [Scratch input delivery](scratch-input-delivery.md) and [ADR-245](../decisions/adr-245.md) describe explicit C1 `scratch_create` promotion (EPQ-safe `runs` + `execution_assignments` lock, `workspacePreparationReadySql`, `pre_create_deadline_at > clock_timestamp()`, and refusing `run_kind = 'scratch'` in `tryStartRun`).

- Spec: [`../../.ai-factory/specs/feature-m24-scheduler-service.md`](../../.ai-factory/specs/feature-m24-scheduler-service.md).
- API: [`../api/web.openapi.yaml`](../api/web.openapi.yaml).
- DB: [`../database-schema.md`](../database-schema.md),
  [`../db/scheduler-domain.md`](../db/scheduler-domain.md), and
  [`../db/erd.md`](../db/erd.md).
- ADR: [ADR-060](../decisions.md#adr-060-unified-scheduler-clock-and-polymorphic-job-budgets),
  [ADR-241](../decisions.md#adr-241-cron-and-timezone-scheduling-for-engine-jobs-unified-admin-scheduler-view-and-global-admin-schedule-management).
- User-facing run schedules (Implemented): [`run-schedules.md`](run-schedules.md) +
  [ADR-071](../decisions.md#adr-071-user-facing-run-schedules-on-the-m24-clock).
- Domain-event dispatcher (Implemented, ADR-086): [`domain-events.md`](domain-events.md).
- Triaged-task launcher (Implemented, ADR-112): [`triage.md`](triage.md).
- Platform-agent triggers (Implemented, ADR-089): [`agents.md`](agents.md).
- Existing recovery/GC domain: [`reconciliation-gc.md`](reconciliation-gc.md).
- Implemented: [ADR-134](../decisions.md#adr-134-observatory-agentization-and-commit-provenance)
  and [`observatory.md`](observatory.md).
- PR lifecycle tracking (Implemented, ADR-140):
  [ADR-140](../decisions.md#adr-140-pr-lifecycle-tracking) — the per-project
  `pr_state_scan` jobKind.
- Evaluation Lab dispatch + suites (Implemented, ADR-148/ADR-147): the
  `evaluation_dispatch` and `evaluation_suite_scan` singleton jobKinds —
  handlers `web/lib/evaluations/dispatcher/tick.ts` and
  `web/lib/evaluations/suites.ts`; DB:
  [`../db/evaluations-domain.md`](../db/evaluations-domain.md).
- Source seams: `web/app/api/cron/gc/route.ts`, `web/lib/scheduler.ts` +
  `web/lib/scheduler/{capacity,admission,promotion-candidates,promotion-claim,promotion-dispatch}.ts`,
  `web/lib/services/runs.ts` + `web/lib/services/runs/*`,
  `web/lib/reconcile.ts` + `web/lib/reconcile/*`, `web/lib/scheduler/system-sweeps.ts`,
  `web/lib/runs/keepalive-sweeper.ts`,
  `web/lib/capabilities/cleanup.ts`, `web/lib/scheduler/job-admin.ts`,
  `web/lib/scheduler/job-admin-schema.ts`, `web/lib/scheduler/job-catalog.ts`,
  `web/app/api/admin/run-schedules/{route.ts,options/route.ts,[scheduleId]/route.ts}`,
  `web/components/admin/{scheduler-clock-card,scheduler-singleton-edit-button,scheduler-unified-table,scheduler-job-edit-modal,admin-run-schedule-modal}.tsx`,
  and `web/app/(app)/admin/scheduler/page.tsx`.

## Permanent execution host loss

Temporary unavailability keeps Run capacity and workspace ownership on the
same supervisor. A queued first dispatch that already has an outbound owner
requires that owner's active delivery lease. The scheduler can advance later
eligible requests while the earlier dispatch waits, including installations
with no configured direct-host capacity. A bound request whose Run has settled
leaves the first-dispatch queue, including a Run stopped during preparation.
An addressed cancellation with canonical quiescence evidence frees the original
slot when it matches the workload, host, assignment, epoch and workspace
generation. The original receipt remains available for reconciliation.

An active global administrator may
record permanent isolation against the stable host key and last observed boot ID. The
transaction retires the host, holds unbound launch intents pinned to it and
abandons its affected Runs. Their platform slots become available for fresh
work. Original assignments and retained effects remain audit evidence.
Recovery and workspace GC skip the isolated host. See the
[deployment procedure](../deployment.md#local-two-supervisor-pilot).
