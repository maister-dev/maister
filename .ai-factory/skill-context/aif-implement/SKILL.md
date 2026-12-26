# Project rules for aif-implement

> Maintained by `aif-evolve`. Last updated: 2026-12-02.
> Based on: existing MAIster review rules and 223 patches in the current evolution.

Use the applicable sections alongside the configured area rules. The installed
skill owns plan execution and progress. Route diagnostics through the project's
logger at a meaningful decision or failure, with structured, safe fields.

## Launch, authority and results

- Drive all launch transports through their shared admission owner. Account for manual,
  queued, retry, delegated, taskless and historical reservations. Bind the accepted
  request, frozen input and Flow/role revisions to the execution that consumes them.
  Inspect the outgoing session-create payload for the actual runner, model, assigned host
  and effective policy. Preserve an accepted child before its Run ID is available.
  [Task admission](../../../docs/system-analytics/task-launch-admission.md) · [Launch transport lineage](../../patches/2026-11-03-17.46-launch-transport-lineage.md)
- Preview, forms and execution must resolve the same role set, including ordinary and
  consensus sessions. Show the operator how to satisfy a missing assignment. Preserve
  inheritance on save, including selection equal to a displayed default. Revalidate the
  selected source/token if the user changes Flow or runner while the picker is open.
  [Role selection](../../patches/2026-09-14-16.25.md) · [Paged retry preview](../../patches/2026-11-06-14.43.md)
- For a frozen input, reconstruct retry, fan-out, resume, result and audit from the stored
  revision and digest. Changing live configuration from A to B must still consume A.
  Surface a typed refusal if A is missing. Preserve existing bytes and readers for
  historical schema versions. Recheck mutable grant, source visibility, membership, target
  and assignment at the actual privileged operation. Check each disclosure separately,
  including provenance, evidence and prompt content.
  [Pinned Flow](../../patches/2026-11-03-14.40.md) · [Disclosure authority](../../patches/2026-11-20-14.34.md)
- Validate server-resolved owner and current source access for each row before aggregation
  or projection. Start from the most sensitive field a caller can receive. RSC props,
  fallback reads, counts, exports, logs and MCP output are disclosures. Project explicit
  DTOs, redact by kind, preserve only the address permitted by the contract, and bind
  bearer scopes to the actual principal. Where a grant permits only its author's mutation,
  constrain the mutation itself. Exercise both a positive grant and a mixed-scope result.
  [Identity and access](../../../docs/system-analytics/identity-access.md)
- Dispatch work on its Run kind and its accepted execution contract. Treat execution
  status, valid retained result, reusable continuation, provider delivery and physical
  cleanup as distinct facts. Confirm the expected schema, identity and revision before
  publishing a result or a knowledge/assignment outcome. Record an actual effect from its
  destination, including provider PR state or published evidence. Acknowledged launch,
  process exit, token use or agent prose cannot establish those outcomes.
  [Operational results](../../../docs/system-analytics/operational-agent-results.md) · [Destination proof](../../patches/2026-11-22-10.36.md)

## Transactions, effects and recovery

- Pass the existing transaction or fenced handle through work owned by that claim. Use a
  root-owned handle for child dispatch or a supervised continuation that outlives
  traversal. Lock the resource that owns the invariant, including global caps, root-run
  budgets and foreign-key parents. Follow the existing peer lock order. Re-read mutable
  facts under lock, including attempt identity after an ABA status transition. Check the
  affected rows and reread a competing outcome after a lost CAS.
  [Traversal ownership](../../patches/2026-09-14-18.45.md) · [Contended locks](../../patches/2026-09-24-21.40.md)
- Claim before executing a unique or irreversible effect. Persist deterministic operation
  identity and canonical input suitable for replay. Use the precise uniqueness arbiter. On
  replay, compare the same persisted form (including JSONB normalization), return the
  retained decision for equal content and reject a different payload. Exclude display
  text, current time and fresh attempt IDs from stable request identity. Resume or retry
  must preserve the original logical work and finite grants.
  [Retry identity](../../patches/2026-09-28-00.06.md) · [Delegated intake](../../../web/lib/specialist-assignments/delegated-intake.ts)
- Commit terminal outcome, result/evidence references, required success audit and
  correlated ledger transitions together. Handle independent external effects via a
  durable intent, confirmation and recovery worker. Classify pre-effect refusal, definite
  delivery, ambiguous post-effect failure and stale assignment by typed evidence. An HTTP
  status alone (including a legacy 410 on HITL delivery) cannot prove absence or
  permission delivery. A late acknowledgement can stamp its own command. Recheck the
  current owner and predecessor state before it can change Run state.
  [HITL](../../../docs/system-analytics/hitl.md) · [Late acknowledgements](../../patches/2026-09-28-10.01.md)
- Keep Git, network and filesystem work outside DB transactions that can roll back or hold
  a peer's lock. Where one operation needs successive transactions, revalidate the
  identity, epoch, status, source revision and permission in each mutation, including
  failure cleanup. Release by claim token. A stale driver yields without mutating its
  successor. Compensation restores only state the failed attempt acquired, up to the first
  irreversible effect.
  [Fenced mutation](../../patches/2026-10-01-10.37.md)
- Close callback/deferred owners on failure, cancellation, shutdown and timeout. Identify
  who recovers the wait after an owner dies. For replayable prompts, check the accepted
  command, source event and applied receipt and distinguish yielded work from completion.
  A reused attempt may reopen the same command. A missing event, a busy evidence read or
  elapsed waiting time cannot authorize terminalization. Park, wake and recovery should
  use the original scoped request and a surviving durable worker.
  [Prompt lifecycle](../../../docs/system-analytics/execution-prompt-lifecycle.md) · [Wait evidence](../../patches/2026-11-21-21.20.md)
- Count outstanding claims as well as running slots when admitting into a bounded pool.
  Acquire the matching capacity lock before counting, and recheck on each slot-reclaiming
  transition. Use the status predicate for that consumer. Capacity, eligibility, event
  invalidation, completion and a display count can each have different populations. Notify
  waiters and free slots from every applicable writer, including cascade and recovery.
  [Scheduler](../../../docs/system-analytics/scheduler.md)
- Bounded sweeps need deterministic progress past ineligible and poisoned items (keyset
  rotation, release or per-item attempt state). Deduplicate on source identity, scope
  backoff to the armed intent and give accepted deadlines a service owner. Renew or expire
  leases from the correct clock. Isolate candidate failures, preserve their typed cause,
  and schedule reconciliation outside registrar single-flight lookups to avoid re-entry.
  Confirm there is an actual registered producer, consumer and wake path.
  [Reconciliation](../../../docs/system-analytics/reconciliation-gc.md) · [Deadline ownership](../../patches/2026-11-06-16.17.md)
- Logs identify the actual owner and effect. Emit ownership claims after the successful
  CAS. Preserve the first causal failure if diagnostics or teardown also fail. Limit
  catches to the operation being classified and carry typed reasons through live and
  replay paths. Distinguish unavailable, empty, mismatched, truncated and definitively
  absent evidence. Give incomplete evidence a typed field that the action policy consumes.
  [Scheduler diagnostics](../../patches/2026-09-22-19.03.md)

## Workspaces, Git and packages

- Use the execution-host client for the current assignment. Derive addressed
  repository/workspace roots from that assignment. Permission to read a lexical path does
  not establish physical ownership. Record the canonical resource identity under the same
  lock used by competing prepare/cleanup paths, including ancestor aliases, while
  retaining the immutable allocation witness. Verify each mounted repository, ignored
  content and materialized path relevant to an integrity policy.
  [Workspace preparation](../../../docs/system-analytics/agent-preparation.md) · [Addressed targets](../../patches/2026-11-24-00.36.md)
- For filesystem publication, acquire an exclusive operation-owned location, write the
  owner marker before payload, stage privately, verify bytes/digest and publish
  atomically. Restore user-owned paths and preserve refusal evidence. After terminal
  commit, retire only the resource owned by that operation. Confirm process quiescence,
  Git registration and path removal at the physical owner before recording completed
  disposal. Retry partial/no-op cleanup with its retained owner and existing limits.
  [Integrity and cleanup](../../patches/2026-10-30-11.40.md) · [Confirmed retirement](../../patches/2026-11-21-19.04.md)
- Use the run's pinned base/target commits and the diff range that answers the user's
  question. Validate refs at each Git sink, preserve branch/worktree isolation and use the
  existing author identity helpers. Before destructive reset, rescue HEAD, index and
  worktree independently. Bind a force confirmation to the displayed remote head and
  inspect the commits that would leave it. Verify the actual provider PR head and state at
  promotion. A later failure cannot undo somebody else's publication.
  [Run Git](../../../docs/system-analytics/workbench-git.md) · [Staged rescue](../../patches/2026-09-26-12.05.md)
- Share package path and trust validation across import, installation, Studio publish,
  dependency setup and execution. Validate original segments and ordered ancestor
  relationships before normalization, physical location after resolution, regular file
  type, encoding and byte limits at the read. Keep executable setup behind its trust
  decision. Compare mirrored fixture/definition bytes before syncing. Verify the copied
  capability, address and digest on the assigned host after materialization.
  [Installed dependency](../../../docs/system-analytics/project-dependency-installation.md) · [Copied capability](../../patches/2026-11-03-14.20.md)
- Use the selected adapter surface for skills, subagents, materialized files and the MCP
  command. Record generated paths separately from pre-existing user files so cleanup can
  discriminate. The assigned host's runtime resolves the facade executable. Where its
  contract changes, exercise its built artifact using actual SDK `tools/list` and
  `tools/call`, including false, null and refused arguments.
  [Facade resolution](../../patches/2026-11-24-11.00.md)

## Data and wire contracts

- Keep schema, migration SQL, snapshots/journal and generated ERD aligned within the
  actual Drizzle lineage. Recheck target-branch numbering, monotonic journal timestamps,
  recreated CHECK values and both forward/backfill behavior when rebasing. Test
  data-preserving migrations on a real prior schema. Search raw snake_case SQL, aliases,
  camelCase accessors, fixtures and optional writers before dropping a column. Run
  config-to-DB set → clear → re-set for authoritative projections, including null and
  omission.
  [Database rules](../../rules/database.md)
- Qualify correlated outer references, push authorization before top-K/limit, order
  deterministic ties and preserve distinct cursor number spaces. Guard casts on all
  accepted legacy rows, use database timestamp precision where equality is load-bearing,
  and omit immutable fields in subsequent updates. For hot-path index claims, exercise the
  production query using `EXPLAIN`.
  [Query plans](../../../docs/database-schema.md) · [Precision and immutability](../../patches/2026-09-23-23.01.md)
- Validate actual producer bytes at the consumer, including optional vs present-invalid,
  overflow, whitespace, path/host constraints and metadata. Bound individual frames and
  buffers before parsing. Use authoritative byte size when translating a maximum into an
  HTTP range. Distinguish permitted adapter telemetry from corrupt canonical events. Use
  an explicit DTO for every public addition, including fallback/error arms. Update strict
  request and response schemas, real examples and failure statuses together.
  [Bounded object reads](../../patches/2026-09-15-23.35.md) · [API contracts](../../../docs/api/)
- If an external HTTP operation changes, update its tool declaration, argument forwarding,
  authorization mapping and the correct external OpenAPI operation together. Check
  declared properties, required keys, nullable JSON Schema types, limits and effective
  bearer/catalog placement. For a streaming route check both handshake and event schemas.
  For a changed engine or prompt contract, update its shipped grammar, package fixtures,
  supported engine evidence and docs.
  [MCP facade](../../../mcp/src/tools.ts) ([specs](../../../mcp/src/specs/), [routing](../../../mcp/src/routing/)) · [Agent-facing grammar](../../../web/lib/flows/flow-dsl-grammar.ts)
- When a Flow producer fails, preserve the failed verdict separately from an unmatched
  valid verdict. Refuse unsupported enum values at the proper boundary and propagate
  actual pause/escalation results. For rework, validate the declared top-level feedback
  variable on both original entry and return through the real strict renderer.
  [Graph execution](../../../docs/system-analytics/flow-graph.md) · [Rework prompts](../../patches/2026-06-09-19.23.md)

## Supervisor, streams and UI

- When coalescing reads, include the workspace or tenant and every input
  that affects the returned bytes or metadata in the cache key. For example,
  equal truncated diffs may have different `nameStatus`. For a filtered set,
  record which candidates were evaluated before reusing an absent entry as
  a negative result. [Diff cache](../../patches/2026-11-26-13.35.md) · [Evaluated candidates](../../patches/2026-11-25-22.15.md)
- Reserve capacity for the worst possible mix of frames in a batch.
  In the transcript projector, propagate transaction unavailability,
  cancellation and contention out of the savepoint. Per-event replay
  requires a usable transaction. [Batch admission and errors](../../patches/2026-11-25-22.15.md)
- On process shutdown observe the actual child exit, escalate after the grace bound and
  await retirement. A sent signal or retained ACP session ID cannot prove liveness.
  Readiness verifies the intended service and fails if its child exits. Use
  adapter-advertised session capabilities and the documented resume path. Preserve
  CLI-native authentication decisions, safe diagnostics and typed refusal for unsupported
  resume.
  [Sessions](../../../docs/system-analytics/sessions.md) · [ACP resume](../../patches/2026-11-23-10.56.md)
- Separate mandatory readiness from optional telemetry. Give long-lived transport and
  bounded probes appropriate cancellation/deadlines. Honor backpressure, frame boundaries,
  disconnect and final EOF. Cursors advance with their persisted content and use the
  stream's source identity. Open a stream only while something consumes it. Test replay
  gaps, busy object reads, projection lag and queue handoff. Retain safe shutdown
  diagnostics before an intentional process exit.
  [Event plane](../../../docs/system-analytics/execution-event-plane.md) · [Connection ownership](../../patches/2026-10-31-15.23.md)
- For ACP usage, handle supported snake/camel field variants and deduplicate streamed and
  terminal usage per turn. Ground persistent chats at session creation, pass the current
  delta on follow-up and reauthorize the next turn if settings or source access changed.
  Check the actual adapter event order (pending tool call, permission decision, execution
  update) on the sending and receiving sides.
  [Usage normalization](../../patches/2026-06-29-20.55-cost-camelcase-usage.md) · [Live runner selection](../../patches/2026-10-29-13.27.md)
- Reuse the project's UI controls, feedback, confirmation and live providers. Keep
  Drizzle queries and `getDb()` out of presentation files (`web/eslint.config.mjs`); put
  authorized read models in `server-only` `web/lib/queries/` and keep heavy loaders in
  persistent layouts. Scope editable drafts and feedback to their request identity. Keep
  a live session or unsent draft across panel visibility, retain stable portal/focus
  owners while pending, and avoid letting a stale completion update the next request.
  Use observable state for render decisions, refs for focus/measurement, and bounded
  flex/grid tracks for long output. Normalize collections at serialization, keep
  extensions and explicit overrides, and preserve null/inherit.
  [Web conventions](../../../web/CLAUDE.md) · [Frontend rules](../../rules/frontend.md) · [Recoverable editor](../../patches/2026-11-30-12.21.md)
- Derive permitted filters and cursor state at the reader, from the same authority used
  for the rows. Preserve exact URL, filtered population, selected page and focus through
  Back, refresh, refusal and delayed requests. Classify malformed browser continuations
  through their recovery path and retain typed refusals on machine routes. Keep earlier
  transcript pages contiguous and preserve viewport position while live items arrive. Wire
  EN/RU labels at their actual render sites. Respect ICU formatting at the layer that has
  the arguments.
  [List filters and continuations](../../patches/2026-12-01-11.27.md) · [Bounded transcript history](../../patches/2026-11-02-18.14.md)

## Evidence at the changed boundary

- Apply deployment changes to the consuming service, manifest, image, actual Compose file
  and documented config. Exercise CLI imports, adapter mirrors or built MCP entry points
  using the project's supported runtimes. Report the exact package/Flow revision used when
  an acceptance case consumes packaged bytes.
  [Runtime contract](../../../runtime/node-version.ts) · [Deployment](../../../docs/configuration.md)
- Choose the existing suite that observes the changed guarantee. Prove a regression from
  its original entry with realistic production state, actual ownership and a
  discriminating case. Force race order with separate connections/identified wire or
  process barriers. Release barriers in `finally`, join each launched driver and inspect
  teardown. Verify the correct suite collected the test and its process exited cleanly.
  Preserve scoped versus full or hosted evidence and legitimate environment gaps.
  [Test infrastructure](../../../docs/system-analytics/test-infrastructure.md) · [Causal fault window](../../patches/2026-10-02-14.40.md)
- Apply the [supervisor storage guard](../../../docs/supervisor.md) for the
  operation. Keep `import-x/no-cycle` guards green without fake dynamic
  `import()`. Use read-only `exec eslint --quiet .` during verification and
  include `../runtime` when checking the supervisor.
  When moving symbols out of facades, update source-sensitive inventories and leaf
  Vitest mock seams atomically.
  [Backend rules](../../rules/backend.md) · [Web test guide](../../../web/test-support/AGENTS.md)
- Use the lane's own exit and reporter set, including setup/teardown errors. Qualify a CI
  fix on the claimed SHA/tree, platform, Node lane, original case names and artifact. Keep
  failure evidence intact and compare with the true base using the same settings. Run
  shared-checkout production browser and integration builds sequentially when either can
  replace the other's served artifacts.
  [Production-build ownership](../../patches/2026-12-01-11.27.md)
