# Execution event plane

The [Stage D extension](execution-host-channel.md) defines the outbound execution-host contract.

[ACP context observations](acp-context.md) project from accepted session events through the versioned context consumer.

**Status:** Implemented canonical Postgres authority, bounded referenced output, retained outbox/file accounting and autonomous projection (AB-01–04). The S1 release gate is in progress; durable command-owner reconciliation is Implemented — the prompt-owner recovery worker and the two continuation workers run in the production web boot (ADR-176).

## Purpose

See the [remote project contract](remote-project-channel-parity.md) for settlement across lease changes.

Define the durable, transport-neutral event plane between an execution host and
the manager so that event delivery, replay, and browser state no longer depend
on a supervisor runtime filesystem. The manager owns canonical redacted event
metadata; the host owns ACP processes, private SQLite outbox state, and private
files.

SQLite statement reuse is implemented for the host connection. The bounded
cache owns prepared SQL only, never query results; bindings and reads remain
fresh, active iterators remain independent, and closing the connection releases
its cache. WAL with `synchronous=FULL`, existing transaction boundaries and
publication only after commit remain mandatory. The owning durable outbox
control must observe preparation reuse and preserve replay across reopening;
R20 remains the unchanged end-to-end throughput and lag gate.

Parser-frame reservations use connection-local SQLite TEMP tables. These reservations already expire at boot;
they are not command receipts or recovery promises. Their row/byte and file
credits still count in every admission decision, and spending them rolls back
with a failed event/file transaction. Persistent file reservations, producer
wallets, outbox rows and ACKs retain WAL/FULL commits before observation. Opening
an older state first audits and retires its stale durable frame credits. Live
TEMP credits disappear on process death; committed files/events remain charged
by their durable rows. No asynchronous transaction or deferred event commit is
introduced. Real SQLite controls must prove unchanged persistent data during
frame-only reserve/release, live quota accounting, rollback and durable replay.

Live producer log/spool byte counts use a connection-local progress
table: all reads and free-space admission include its exact current values.
Only these recoverable counters are transient; log capacity is committed in
64 KiB blocks before capture, and the fixed spool reservation remains durable.
At most one unused log block per producer is charged. Sealing commits exact
bytes and releases the unused block; boot inventories the actual retained files
before admission if capture was interrupted. Object upload accounting stays
durable. Controls must reach unchanged main-data versions during already-funded
capture, exact live budgets, restart inventory and final sealed accounting.
Updating captured byte counts frees no charged capacity and must not wake
capacity waiters. The single TEMP update remains atomic and retains the
storage-failure latch. Growth and durable writes retain physical headroom
checks against the database, WAL, SHM and filesystem free space. (Implemented)
When the host is not pressured and the last measured snapshot retains more than
8 MiB of margin from every state-size, WAL-checkpoint and free-space threshold,
`createSqliteStorage` may amortize `physicalSnapshot()` across up to 16
operations or 512 KiB of estimated writes; it MUST measure fresh immediately on
pressure, within 8 MiB of any threshold, on checkpoint, when a reservation
exceeds remaining amortized margin, or on explicit `snapshot()`. `openHostState`
configures `PRAGMA cache_size = -65536` and `PRAGMA temp_store = MEMORY`
alongside `WAL` and `synchronous = FULL` (Implemented). Page and freelist counts
remain available in diagnostic snapshots. Quota release, ACK and prune still wake
waiters.
The hot outbox admission snapshot reads all three budget partitions, active
frame credits, producer/teardown credits and the pressure bit in one SQLite
statement. It returns fresh values from one read boundary, with no result
cache; a real persisted-budget control bounds each snapshot to one native read.
Publisher diagnostics read queue depth only when DEBUG logging is enabled.
Frame-funded events do not re-read pressure to select a funding branch that
cannot use control credits; terminal and completion funding rules are unchanged.

A validated ordinary text-update frame may commit its raw line and semantic
update as one bounded, synchronous WAL/FULL transaction. (Implemented) Multiple
consecutive complete ordinary text-update frames arriving in a single `<= 64 KiB`
stdout read chunk (up to 16 frames / 32 events) may batch into one synchronous
WAL/FULL SQLite transaction funded by one slice TEMP frame reservation
(`frameCount * 4` rows, up to 64, dynamically bounded to available outbox
headroom) and one decoder permit, flushing immediately before
any non-text frame, tool call, permission, usage, error or slice release. Every
pair retains raw-before-update order and becomes observable only after the
shared commit. Any row failure rolls back all rows in the transaction, sequence
allocation and frame-credit spends atomically. Usage-bearing, permission, tool
and invalid-frame paths keep individual publication. Required content objects
remain durably sealed before the batch, committing their `runtime_objects` row
and `runtime_files` seal together in one post-rename SQLite transaction
(Implemented); no transaction spans an asynchronous callback. Host-path safety
shared via `runtime/host-path-safety.ts` matches real POSIX/host roots,
multi-segment rooted paths and `file://` URIs while permitting inline code
tokens (` //`, ` /*`, `<Button />`, `a / b`, `GET /api`, `https://...`) without
offloading (Implemented).

## Domain entities

- `RuntimeEventEnvelope` is the closed v1 spine with open negotiated payload.
- `event_stream` and `event_outbox` are host-private SQLite durability records.
- [`execution_event_streams`](../database-schema.md) records host stream
  watermarks, gap state, replay floor, and claims in Postgres.
- `execution_events` is the manager canonical event log with host,
  manager-originated, and legacy-import source shapes.
- `execution_event_consumers` records one durable projector cursor per run.
- `execution_event_ingest_failures` retains bounded malformed/quarantine
  metadata without retaining untrusted payload content.
- `execution_event_skips` records a sequence this manager deliberately dropped:
  stream, host sequence, event id, run id, event type, reason, occurred-at. Its
  `run_id` is plain text, not a foreign key — the run it names does not exist
  here, which is the whole reason the row exists. Its `reason` is
  `unknown_run` or `payload_unstorable`.

## State machine

```mermaid
stateDiagram-v2
  [*] --> emitted: host validates/redacts/commits outbox
  emitted --> pending_gap: later sequence received first
  emitted --> accepted: contiguous manager ingest
  pending_gap --> accepted: replay fills gap
  accepted --> acknowledged: manager commits a batch, then ACKs once
  pending_gap --> unrecoverable: host replay floor passed
  emitted --> quarantined: unsafe or unsupported envelope
  quarantined --> [*]
  emitted --> skipped_unknown_run: run unknown to this manager
  skipped_unknown_run --> [*]
  emitted --> skipped_payload_unstorable: PostgreSQL cannot represent the payload
  skipped_payload_unstorable --> [*]
  acknowledged --> pruned: ACK plus replay grace, or ACK while retained rows are at soft
```

## An event for a run this manager does not own

`execution_events.run_id` is a real foreign key, so an event naming a run this
database has never seen cannot be stored — and it can never become storable,
because a run id is never created retroactively. Refusing it therefore has no
retry that could succeed.

Refusing it used to abort the ingest transaction. The consumer recorded the
failure, reconnected, and the replay handed back the same event, permanently.
The cost was not the dropped event but everything behind it: the contiguity
walk stops at the first missing sequence, so the stream never advanced past the
offending position. Measured on a dev host, four foreign events held 689 later
events of a LIVE run hostage and prompt admission stopped host-wide, while
`execution_hosts.readiness` still reported `ready` and the affected nodes failed
with the unrelated-looking `EXECUTOR_UNAVAILABLE`.

Such an event is now recorded in `execution_event_skips` and the contiguity walk
steps over that sequence. A redelivery resolves as a duplicate. The drop is
logged at warn — an event for a run this manager does not own is never routine,
and the ledger is what makes it answerable later.

Reachable without any misconfiguration: `execution_events.run_id` cascades on
delete, so deleting a run with events in flight lands in the same place.

For an otherwise valid addressed workspace terminal envelope, ingest verifies
the host and stream and checks the owning command. If it cannot match the
immutable owner, it records `workspace_owner_unverified` in
`execution_event_skips` with the command ID and wire digest. The contiguous
cursor can advance. The envelope acquires no Run, projection, or command result.
Replays must match the original position and digest. A failed ownership lookup
due to a database error still retries without acknowledging that envelope.

## An event PostgreSQL cannot store

`execution_events.payload` is `jsonb`, and `jsonb` cannot represent `U+0000` or
an unpaired surrogate: the insert raises `22P05`. Agent output contains both —
a coding agent editing a string literal that spells a NUL escape is the case
that stopped ingest host-wide for 15 h on 2026-09-16. The failing insert was
retried forever, so the contiguity walk never passed that sequence and every
later event of every run stayed behind it, while the stream still reported
`state=active` and the host `readiness=ready`.

Two independent guarantees now apply, in this order.

**The payload is made storable.** Ingest escapes those characters reversibly
into the Private Use Area before the payload, its digest and its byte count are
computed, so all three describe the same stored value. The escape is a storage
representation only: the transcript reader decodes it, so what the agent wrote
is what a person reads. Escaping the *stringified* form would be a no-op —
`JSON.stringify` has already turned a NUL into a six-character escape, and that
escape is what later breaks a `::jsonb` cast.

**An event PostgreSQL still refuses never holds the stream.** A deterministic
write failure (`22P05`, `22P02`, `22021`) is recorded in
`execution_event_skips` as `payload_unstorable`, the watermark advances past
that sequence and the walk continues — the same terms an event for an unknown
run already gets, and for the same reason: no retry could ever succeed. It is
logged at warn; it is never routine.

## Stream liveness

Nothing read `execution_event_streams.last_seen_at` before this: it, the gap
columns, `last_error` and `next_retry_at` were all write-only, and the `lost`
and `closed` states were unreachable. That is why a dead stream reported
healthy for 15 hours.

A stall CANNOT be defined as elapsed silence. There is no heartbeat event type
— every runtime event is session- or runtime-object-scoped — and one stream row
serves a whole host, so a quiet stand legitimately emits nothing. The stall is
the conjunction: `last_seen_at` older than `MAISTER_EVENT_STREAM_STALL_SECONDS`
(default 300) **and** the host `ready` **and** at least one `delivering` or
`accepted` command that ought to be producing events.

The response is repair first. The `system_sweep` pass restarts the stream's
consumer loop and records that it tried; if the restarted loop makes progress
`last_seen_at` moves and nothing is marked. Only a stream a restarted consumer
still cannot advance is degraded to `state='lost'`. Degrading is the admission
that automatic repair failed, never the first move. A `lost` stream is what the
command-impasse signal reads.

Two supporting corrections make that predicate honest: a `duplicate` ingest now
advances `last_seen_at` (it proves the stream is alive even though no watermark
moves, so a replay loop is no longer indistinguishable from an idle host), and
the consumer's two silent reconnect paths — a failed post-ACK watermark record,
and a lost or changed claim — now log and record instead of retrying every 2 s
in complete silence. (Implemented — ADR-167 amendment 2026-09-25.) Every committed
ingest batch advances `last_seen_at` too, and a batch is cut at most 100 ms
after its first row arrives, so batching never manufactures silence.

Host pressure is not a stall (Implemented — ADR-183). While the host is
pressured every producer's next frame waits, so a healthy host goes silent
for its open commands. The stall pass reads the manager's pressure record
(`execution_host_pressure.pressured_since`) from the same join that checks `readiness =
'ready'`: a silent stream with open commands on a pressured `ready` host is
counted `pressured` in the stream-health summary, logged
`runtime-event-stream-pressured`, and neither repaired nor degraded —
`last_error` and `state` stay as they are. Once the record clears, the next pass
judges the stream by the stall rule again. An unreachable host is not `ready`
and never enters this branch.

### Lag versus stall (Implemented — P0-7, 2026-09-22)

Lag is computed observability and is never an `execution_event_streams.state`
or a reason to degrade a stream. Stall/lost retains the repair-first authority
above. Duplicate traffic may advance `last_seen_at`, so no lag formula uses
silence as progress. With a known empty cursor represented as `-1` internally,
all sequence arithmetic uses bigint and serializes as canonical decimal strings:

- ingest distance = `hostHead - last_received_sequence`;
- manager gap distance = `last_received_sequence - last_contiguous_sequence`;
- ACK-confirmation distance = `last_contiguous_sequence - last_ack_confirmed_sequence`;
- projection backlog = `max(accepted run_sequence) - consumer.last_run_sequence`.

The accepted horizon filters `ingest_disposition='accepted' AND run_sequence IS
NOT NULL`, matching projector work. A first event at sequence zero behind a null
cursor is backlog one. Distances describe sequence positions rather than an
exact missing-row count when a sequence gap exists. Missing host telemetry,
inconsistent manager watermarks, a cached host head behind the manager, and
identity replacement are `unknown`, never zero or a clamped healthy value.

Projection candidates are all non-terminal runs with registered consumers,
including parked runs. Their horizons use the `(run_id, run_sequence)` index;
the read model orders the complete eligible population by backlog with stable
run/consumer tie-breakers before returning top 20 and exact totals. Current
host attribution comes only from the active execution assignment. Unassigned
runs remain visible as unattributed; historical ownership is not guessed.
Poisoned consumers are queried separately, including terminal runs, with stable
20-row pagination and the event/cursor/error-generation needed by the existing
rearm command.

The default warning threshold is backlog greater than 100 for at least 120 s
(`MAISTER_EVENT_STREAM_LAG_SECONDS`) while a manager watermark advances in
three consecutive, fresh `system_sweep` observations for the same
host/stream/boot identity. `last_served_at` is informational only because a
claim updates it. Projection age tracks whether the maximum attributed backlog
over the full population remained above threshold; it does not claim that the
same consumer was behind throughout. At streak three one
`runtime-event-stream-lagging` WARN opens an incident. A complete sample with
both host and projection lanes at or below 100 clears it and emits one
`runtime-event-stream-lag-recovered` INFO. No sequence progress while backlog
remains is `not_advancing`, not recovery. Missing/stale sources reset the streak
and preserve an open incident; lost/closed or identity replacement resets it
without a recovered claim.
Fresh means the sample gap is positive and no greater than twice the configured
`system_sweep.default` cadence (with the 120 s default floor). A lost/closed
stream or complete identity replacement closes an open incident with
`runtime-event-stream-lag-reset` INFO; it does not claim recovery.

The reducer is pure — no database read, no logging — and is exhaustively
defined by the table below, evaluated top to bottom.

| Input | Verdict and incident effect |
| --- | --- |
| Stream not `active` (closed, lost, observed) | `inactive`; streak, age and incident discarded. `reset` transition only if an incident was open. |
| First sample for this reader, complete and identified | `observing`, streak 0; establishes the baseline and the above-threshold start. |
| First sample that is incomplete or carries no identity | `unknown`, streak 0. Missing telemetry is not a baseline: `observing` would claim a sample that was never taken. |
| Later sample whose quality is not `complete` | `unknown`, streak 0; the previous identity and any open incident are preserved, and no recovery is declared. |
| Identity (host, stream or boot) differs from the previous sample | `reset`; streak, age and incident discarded. `reset` transition only if an incident was open. |
| Sample gap non-positive or beyond the freshness window | `unknown`, streak 0; an open incident is preserved. |
| Complete sample with BOTH lanes at or below 100 | `clear`; streak and age reset. `recovered` transition only if an incident was open. Zero is the catch-up target; 100 is the warning-clear boundary. |
| No manager watermark progress while backlog remains | `not_advancing`, streak 0; an open incident is retained and never recovered. |
| Backlog above threshold but not yet aged past the window | `observing`, streak 0; the above-threshold start is preserved so the age keeps accruing. |
| Progressing, eligible sample | Streak increments, saturating at 3. At 3 the verdict is `lagging` and the incident opens; the `lagging` transition is emitted only on the sweep that opens it. |

`stream.pressured` is not an input to this reducer (Implemented — ADR-183): a
pressured host is reported beside the verdict as its own labelled pressure
episode, and it is the stall pass, not the lag verdict, that treats a pressured
host's silence as `pressured` instead of `lost`.

A host whose consumers are not ALL inconsistent keeps a measurable projection
lane: `maximumBacklog` is a maximum over the rows with a computable backlog, so
a `cursor_ahead_of_horizon` consumer is already excluded from it and is
reported separately in `errors[]`. Blanking the whole lane on one such row
would leave an open incident with no evidence that could ever clear it.

The observer persists bounded versioned evidence inside the existing terminal
`system_sweep` attempt summary. It does not write stream error/state/readiness
or run state. Observer failures are diagnostic errors only: they do not enter
the sweep's failure bundle, increment consecutive scheduler failures, or
disable recovery work. The admin read is read-only and cannot advance a streak
or emit transitions.

Qualification uses the real supervisor outbox and real PostgreSQL. It creates
more than 100 host events through ordinary checkpoint commands, advances the
production consumer in bounded passes, holds and releases a real projection
cursor, and then invokes the unchanged two-pass stall detector. The collector
test includes 50,000 runs (1,000 non-terminal), two consumers per populated
active run, a separate 50,000-event history, and 20 warm samples. It requires
the indexed horizon plan and asserts the shape of the work rather than only its
clock time: the per-consumer node-error probe runs at most once per row of the
ranked page (never once per eligible consumer), and the horizon lookup is
index-served. Wall-clock bounds accompany those as anti-catastrophe limits
only — this lane is shared, so a timing-only budget would report host load as a
regression.

`SET LOCAL statement_timeout = '2000ms'` bounds each STATEMENT in the
observation transaction, not the transaction as a whole: the collector issues
five reads, so a fully blocked collection can take up to five such budgets
before it gives up. That is deliberate — the bound exists to stop one pathological
statement from pinning a read-only snapshot, and the caller degrades the panel
rather than failing the page.

## Process flows

For [private agent turns](project-agent-conversations.md), retain host receipts,
ordered execution events and internal capacity signals. Suppress shared
transcript, context, artifact and inspector projections before reading payloads.
After workspace cleanup, [retrospective evidence](project-agent-retrospectives.md)
uses retained launch snapshots, authorized decisions and exact result revisions.
Read only projected public assistant messages and normalized tool outcomes.
Historical reads cannot advance the projector or expose raw tool payloads.
An event cursor alone cannot reconstruct discarded evidence.

**Implemented under [ADR-253](../decisions/adr-253.md) (`EDGE-ISO-15`; installed-host qualification remains `Planned`).** A protected `session.created` event can arrive first. Validate its [applied proof](../api/execution-isolation.schema.yaml) against the original owner and target in the same transaction as the incarnation. Reconcile the eventual reply without a second bind. Keep the private evidence off viewer streams.

```mermaid
sequenceDiagram
  participant H as Execution host
  participant M as Manager/Postgres
  participant B as Browser projector
  H->>M: validate, redact, sequence, commit outbox
  H->>M: SSE events (catch-up pages, then live, paused while the socket is full)
  M->>M: buffer, cut a batch (N rows, B bytes or T ms)
  M->>B: one transaction: validate/fence/insert/promote contiguous prefix
  M->>H: one ACK per batch: streamId plus absolute watermark
  M->>B: wake hint, replay canonical runSequence rows
```

The local-direct SSE adapter uses `Last-Event-ID` as an exclusive decimal host
cursor and binds every ACK to `streamId`. The manager commits and acknowledges
per batch, and the host pauses a slow subscriber instead of closing it (see
[Batched ingest and a pausing subscriber](#batched-ingest-and-a-pausing-subscriber)).
A future trusted relay may implement the same event-source and ACK contracts;
it may not change event ownership or ordering semantics.

## Referenced session content (Implemented, S1.2)

The bounded segment path is qualified on Node 24.15 and 24.19. Real manager
readback covers exact frame/text/tool boundaries and historical assignment
release. A 20-producer heap-profile gate exercises escaped maximum-size frames,
gate-chat capacity and producer-local failure, then verifies complete buffer
release. The full S1 release still requires saturated-outbox wallets and
compatibility/deployment qualification; complete durable owner output is S2.

A session payload that cannot be represented exactly within the canonical
metadata limits uses `contentRef` instead of inline content. The event type and
v1 envelope stay unchanged; the payload version is `maister.session.content.v2`.
Old managers reject that unknown version before ACK. The payload is closed:
`sourceMonotonicId`, `sessionName`, optional `nodeAttemptId` and `contentRef`.
The reference is a closed `maister.session-content.v2` descriptor containing
`commandId`, `hostSessionId`, `source`, `firstFrame`, `frameCount`
and ordinary sealed runtime-object metadata (`objectId`, generation, size,
SHA-256, kind, logical name, MIME, retention, state and seal/expiry timestamps).
The envelope supplies the run, host and assignment fence. This same event is
the object's availability evidence; a separate availability event is not
required. The referenced UTF-8 JSON contains the complete original session
payload, without truncation or redaction. It is limited to 2 MiB (a 1-MiB raw
JSON line can require additional escaping in its containing JSON string).
The host writes an exclusive private inode, fsyncs and renames it before
committing the reference. A failed capture cannot produce a successful empty
payload. Current prompt identity, or the creating command outside a prompt,
binds each segment; these segments do not replace command-terminal output.
`firstFrame` equals the source monotonic ID and `frameCount` is one. `source`
is `raw_stdout` for a line, `terminal_output` for command/session terminal
content and `session_update` for other session events. Multi-frame pressure
segments use the separate raw-object format described below.

The output pool accounts for accumulated gate-chat text at its UTF-16 storage
size before concatenation (at most 2 MiB per producer and within the shared
10-MiB pool). Capacity failure produces `required_output_incomplete` with
`outputFailure=producer_retained_limit`; it cannot manufacture a successful
empty reply. Already committed chunks remain readable. S2 supplies the durable
command-wide output continuation. Permission dispatch retains its decoder
permit through asynchronous guard evaluation; only the bounded RPC identity
remains pending across HITL. IDs are at most 128 UTF-8 bytes, with at most 32
pending permission replies per producer.

`captureAcpFrames` owns bounded byte capture and UTF-8 validation; protocol
dispatch assigns monotonic IDs and publishes raw/semantic events after durable
commit. (Implemented) While retaining eager temporary-spool creation for exit-time
stdout buffering, `captureAcpFrames` fast-paths complete newline-terminated
frames arriving inside a single chunk completely in memory without writing,
reading or truncating `.acp-frame-*.tmp` (enforcing UTF-8 validity via
`node:buffer` `isUtf8` when `onLine` is unset or a single fatal `TextDecoder`
otherwise, and spilling exact bytes to the spool whenever `beforeWrite` or
`beforeFrame` transitions to `drain`), and `boundedAcpStream` decodes each frame
at most once before passing the string to `parseFrame`. `boundedAcpStream`
requires its object-mode output, with
exactly one complete newline-terminated ACP frame per iterator value; a byte-mode
source is refused at construction with `ACP_PROTOCOL`, reason
`required_output_incomplete` and `outputFailure=producer_frame_invalid`.

Metadata subscriptions expose the reference. Trusted projection/owner readers
and content-authorized session/browser readers verify the run/fence, catalogue
generation, length and actual byte digest before decoding. Accepted historical
content can materialize its catalogue row after assignment release by joining
the exact source command and original assignment; this grants no current owner
mutation authority. Preparation happens
outside domain projection transactions, within a bounded quantum; the domain
write and cursor still commit together. Unavailable content is retryable and
cannot advance the cursor. Full raw payloads never enter the canonical event
table or a general metadata DTO. A browser read of reconstructed output uses
the same repository-content permission as the corresponding object download.

Referenced-content reads retry `command_in_progress` and outbound
`execution_host_read_pressure`, with at most five attempts and
100/200/300/400 ms abortable backoff inside the
existing read deadline. Each refusal logs the event or command identity, object
identity and whether the budget is exhausted. Command-output and session-content
readers share this per-GET budget, so a whole-span retry cannot multiply it.
Other errors and cancellation propagate unchanged; neither a failed read nor a
retry advances the canonical session cursor. A Flow event-reader failure ends
its local waiter through the existing durable continuation boundary, preserving
the accepted prompt and session for reattachment instead of leaving permission
HITL stranded. The real gate-resume
controls fill the host's two-read cap, then prove both transient read recovery
and exhausted-reader continuation without another prompt admission.

## Outbox partitions and producer pressure (Implemented — ADR-183)

Logical admission and append accounting use the same transactional row/byte
counters, kept per partition in two lanes: **unacknowledged** (rows the manager
has not ACKed) and **retained** (every row still on disk). The two lanes mean
different things ([ADR-183](../decisions.md#adr-183-outbox-pressure-means-the-manager-is-behind)):

- **Pressure is the unacknowledged lane — the manager is behind.**
  `refreshOutboxPressure` sets `runtime_event_pressure.pressured` when
  unacknowledged rows plus reserved frame rows reach `eventSoftRows`, or the
  same bytes reach `eventSoftBytes`, and clears it only when both lanes are
  below `eventLowRows` / `eventLowBytes`. Relief comes from ACKs, never from a
  prune. Neither runtime-file pressure nor physical SQLite headroom sets the
  bit: runtime-file pressure refuses `session.*` admissions with 503
  `EXECUTOR_UNAVAILABLE {reason: "runtime_storage_pressure"}`, and physical
  headroom refuses every non-teardown admission with the same 409
  `event_outbox_backpressure` token as the outbox. The refusal names its cause
  in `details.outboxLimit` and `/health` names the limit that would refuse new
  work in `stream.newWorkRefusedBy`, so the manager's admission fence follows
  what the host actually refuses, not the pressure bit (ADR-183 amendment
  2026-09-28; [execution hosts](execution-hosts.md#host-pressure-on-the-manager-implemented--adr-183)).
- **Retained is housekeeping.** ACKed rows stay on disk for the replay grace
  (`MAISTER_EVENT_ACK_GRACE_MS`, 24 h), which is the retention *target*. When
  retained rows reach the soft budget in either lane, the pruner runs a
  `retained_pressure` pass that prunes confirmed-ACKed rows before their grace
  until retained rows are below the low budget in both lanes. Only the hard
  budget bounds retained rows as capacity.

SQLite v8 records ACK timestamps in compact contiguous ranges without updating
payload rows; duplicate ACKs preserve the original grace start. Existing v7 row
timestamps remain readable. Both prune modes remove only an eligible
contiguous prefix — confirmed-ACKed and oldest-first; in `grace` mode also
older than the grace — bounded
to 100 rows and 1 MiB per `BEGIN IMMEDIATE` page, then yield (`setImmediate`)
before the next page, so an ACK or an append commits between pages. A pass
continues page by page while its pages prune rows. The grace pass is kicked
hourly; a `retained_pressure` pass is kicked by every committed capacity change
(ACK, append, receipt) that finds retained rows at soft — except that after a
pass stalls short of low, kicks wait until the manager's ACK watermark moves —
and kicks coalesce to one pass in flight. The replay
floor advances only over rows a page deleted, so it never passes the manager's
confirmed watermark. An open v2 prompt's span does NOT stop the walk (ADR-184,
Implemented): its ACKed rows are pruned like any other, because every reader of a
prompt span reads its prefix up to the manager's contiguous frontier from
`execution_events` ([prompt lifecycle, span reads](execution-prompt-lifecycle.md#span-reads-adr-184)),
and host floor ≤ host ACK ≤ manager `last_contiguous_sequence` keeps every
row above that frontier on the host. A backward clock cannot shorten the grace
window and advance the replay floor over retained evidence. Low/soft/hard hysteresis prevents
repeated admission at the soft boundary. Regular storage is separate from
control and the emergency floor; the exact validated defaults are owned by
[configuration](../configuration.md).

The pressure episode is host state (SQLite v14): `runtime_event_pressure`
records `since_ms`, `unacknowledged_count_at_start` and
`unacknowledged_bytes_at_start` on the 0→1 flip, clears them on the 1→0 flip
and increments `episodes`; `since_ms` is non-null exactly while `pressured = 1`.
`/health?includeStream=true` reports it as `stream.pressure` (`null` when not
pressured). Each flip logs `outbox-pressure-changed`; a retained-pressure
episode logs `outbox-retained-pressure-prune` once when it ends and
`outbox-retained-pressure-prune-stalled` once when a pass could prune nothing
— with `retainedCount`, `unacknowledgedCount` and `acknowledgedThrough`; since
ADR-184 a stall means only unacknowledged rows remain above low (the manager is
behind). A producer whose frame waits for capacity logs INFO
`producer-output-paused` once on the pause and INFO `producer-output-resumed`
(with `pausedMs`) once when that wait ends (ADR-184 D6, Implemented); a log-write
wait logs neither, and `producer-pause-exceeded` stays the 5-minute bound's
line. A paused producer is woken only by a commit that can free capacity — an
ACK, a prune, a released frame or wallet; a refused frame reservation records
any pressure flip and wakes nobody (EDGE-EVT-14).

Every command receipt names its admission (a closed enum; there is no
default). The soft gate refuses new work and never an answer or a teardown:

| Command / receipt | Admission | Soft (unACKed pressure) | Hard (retained ≥ hard) | Physical / file pressure |
| --- | --- | --- | --- | --- |
| `session.create` | `producer` (wallet) | refuse | refuse | refuse |
| `session.prompt` | `new_work` | refuse | refuse | refuse |
| `workspace.adopt`, `runtime_object.reserve`, `runtime_object.upload` | `new_work` | refuse | refuse | refuse |
| `session.input`, `session.steer` | `resolve` | **admit** | refuse | refuse |
| `session.cancel`, `session.checkpoint`, `session.delete` (live or not) | `teardown` | admit | admit | admit |
| `workspace.release`, `runtime_object.delete` | `teardown` | admit | admit | admit |
| producer frame (`beforeFrame`) | `producer` | pause, bounded | refuse the reservation → drain / terminal wallet | — |

An outbox or physical-headroom refusal is `409 PRECONDITION {details.reason:
"event_outbox_backpressure"}`, writes no receipt and logs
`outbox-admission-refused`; a runtime-file refusal is 503 `EXECUTOR_UNAVAILABLE
{reason: "runtime_storage_pressure"}` and is not logged there. A teardown of a session
that still owns an open producer wallet takes that wallet's terminal credit; a
teardown with no open wallet is admitted without credit; its evidence is written
to the regular partition and falls back to the emergency floor at the hard
budget. A `resolve` command's events are funded from the regular partition,
never from the producer wallet.

Accepting a session create reserves `(18 + output binding count)` control rows
with its receipt, before spawning. Each control row is at most 16 KiB. A
producer owns at most one accepted prompt; duplicate command IDs reattach.
Checkpoint/cancel/delete reserve their acceptance and completion credits and
serialize against another live teardown. Under pressure, a new ID cannot
repeat an already accepted step. The existing ID replays without another spend.
Committed control rows remain charged after unused wallet credits return.

Before decoding a complete ACP frame, the producer reserves four regular event
rows and 4 MiB for its raw line, optional cost, semantic notification and one
guardrail event. Captured partial frames stay on disk; capacity waits hold no
decoder permit. Commit-driven notifications wake paused readers after capacity
returns below the low watermark. This does not poll runtime files.

A paused producer is bounded (Implemented — ADR-183). The first time a
producer waits for frame capacity it records `outputPausedSince` and arms one
unreferenced timer of `PRODUCER_PAUSE_MAX_MS` (5 min, a code constant); a wake
that admits the frame clears both. If the producer is still paused when the
timer fires, the host checkpoints the session exactly as the ADR-180 permission
cap does, with `cause: "outbox_pressure"`: pending deferreds are cancelled as
`checkpoint`, output teardown drains the captured frames onto the credited
wallet, SIGTERM, then `session.exited{reason: "checkpoint", cause:
"outbox_pressure"}`, and only after that the interrupted prompt's rejection,
which keeps `code: "ACP_PROTOCOL"` and carries `details: {reason:
"session_checkpointed", cause: "outbox_pressure"}` — also when the adapter
answered before it died. SIGKILL follows only an expired kill grace. Only a
frame wait the outbox refuses is bounded; a runtime-file or physical-headroom
pause re-arms and keeps waiting. The
manager parks flow and agent runs and auto-resumes them when a health sample
reports no pressure; a scratch dialog stays retryable with a host-paused
notice (see
[execution-hosts](execution-hosts.md#host-pressure-on-the-manager-implemented--adr-183)).

An independent checkpoint/delete can stop a producer whose shared stdout pipe
is paused. Before its terminal evidence, the host seals the captured unsequenced
bytes into one immutable `raw_transcript` object named `stdout-overflow.ndjson`,
MIME `application/x-ndjson`, at most 2 MiB. A wallet-funded
`runtime_object.available` event carries ordinary metadata plus a closed
`stdoutSegment` descriptor: source `commandId`, `firstLogByteOffset`,
`capturedBytes`, `completeFrames` and `trailingFrameBytes`. The envelope binds
the host session and assignment. Each incarnation creates its own exclusive raw log. Offsets are bytes in that log;
newline boundaries in the exact object delimit complete frames. A captured
prefix is retained even when draining exceeds its bound or ends mid-frame.
The interrupted prompt fails with `required_output_incomplete`; raw preservation
does not claim that skipped semantic callbacks completed successfully.
After output drains, session terminal publication purges pending permissions
and settles their bounded producer continuations before classifying a failed
prompt. A producer-permission failure retains its structured details instead
of becoming a generic transport rejection; fence, pressure and intentional
shutdown decisions keep their existing precedence (see [ADR-177](../decisions/adr-177.md)).

SQLite admission measures DB/WAL/SHM size and disk free space; health snapshots also expose page/free-page counters. A synchronous frame reservation uses one physical measurement for both admission and its bounded write, including all promised bytes and unchanged write headroom; the file-credit allocator uses the same free-space observation. (Implemented) Under healthy headroom (`!pressured` and > 8 MiB from every state, checkpoint and free-space threshold), `createSqliteStorage` may reuse that physical measurement for at most 16 operations or 512 KiB of estimated writes before re-measuring; pressure, margin `<= 8 MiB`, checkpoints, reservations exceeding remaining amortized margin and explicit `snapshot()` calls always measure fresh. Pending object copies, logs, spools and producer wallets are durably charged before host-managed writes. Boot-scoped frame promises count transactionally in the live quota; spending one on a retained file commits that file's reservation before writing its bytes. Startup inventories retained files before admission. Native storage failures latch unavailable readiness and preserve evidence. Host, pressure/restart, pinned-reader, maximum-output and 20-producer memory tests exercise these paths. Exact defaults and physical headroom arithmetic live in [configuration](../configuration.md#ab-stabilization-resource-budget-implemented). These are application admission bounds; arbitrary same-UID agent writes are not an operating-system disk quota. Immutable sealing and retirement of agent output writers remain S3 work.

## Durable bounded projection and reconciliation workers

Canonical projection scheduling is implemented: the complete six-consumer
registry starts from web instrumentation, drains durable backlog with two
slots, and resumes expired claims. Integration qualification uses Node
24.15 and 24.19 with real PostgreSQL, including a killed production worker process,
actual lease expiry, a terminal event after position 200, first-batch failure,
stale failure recording, cumulative/blocked-query deadlines, connection loss,
gap promotion across runs, paged backfill and cursor-bound rearm. Production image/systemd shutdown stops admission, drains or rolls back owned work, preserves unconfirmed claims and closes database pools. S1 is qualified locally with the evidence tracked in the implementation plan; durable prompt-owner reconciliation below belongs to S2.

The runtime-event stream consumer checks cancellation again after its PostgreSQL
claim completes: attaching an abort listener does not replay cancellation received
while waiting for that claim. A cancelled consumer refuses to open SSE with typed
`EXECUTOR_UNAVAILABLE` / `aborted` and expires only its own claim through the
existing failure recorder. A stopped consumer releases its own claim when its loop exits, whether the last pass ended in an error or the host closed the stream, so a successor claims at once instead of replaying from the floor for the 30 s lease (S3.6 gate finding). A real row-lock barrier test verifies both refusal and
immediate acquisition by a successor without waiting for lease expiry.
(Implemented — ADR-167 amendment 2026-09-25.) A pass may now stay open far longer
than the lease, so every ingest batch renews the lease inside its own
transaction while the locked stream row still names this consumer; a renewal
miss commits the batch and ends the pass as `claim_lost`. A killed consumer
stops renewing, so its successor still claims within one lease.

The worker uses `execution_event_consumers`, indexed `last_served_at` ordering and a unique token for each claim. Register prompt, lifecycle, runtime-object, transcript, artifact and cost projection responsibilities explicitly: wire every current canonical consumer into its owning worker or document and test its equivalent autonomous existing job. Do not assume fixing the three one-shot wrappers proves all read models.

The transcript v2 consumer replays existing canonical history into the same
message sequence keys while persisting only fixed-size coalescing pointers per
run/attempt in `run_transcript_states`. A tool-key index resolves one prior tool
message. Text/result concatenation occurs in PostgreSQL, so applying a chunk
does not download an ever-growing message into the worker. (Implemented) Through
`projectBatch`, `canonicalTranscriptProjector` reads `runs` once, batch-validates
distinct `node_attempts` once, locks each `(run_id, node_attempt_id)` scope once
(preserving TRC-10 lock order), and coalesces contiguous `text`, `thought`,
`usage` and same-`toolCallId` `tool_update` events in memory before flushing
once per coalesced message and once per scope inside a savepoint; any SQL error
rolls back the savepoint and replays per-event to poison the exact offending
event.

S5.2 P1 amendment (implemented; hosted CI qualification pending): scratch reply content also belongs
to this durable consumer. A request-local stream must not write the same reply.
Scratch user/notice appends take the same allocator lock, bootstrap above existing
message positions, and reset coalescing at user-turn boundaries. Scratch prompt
completion is deferred until the transcript cursor covers its terminal evidence;
only then may the next user turn be admitted. Replay commits content and cursor
atomically, including after a web SIGKILL. Existing messages are retained; this
change does not rewind an already committed consumer cursor or claim to repair
reply content omitted by older binaries. Such existing missing content requires
an explicit, run-scoped projection repair, never an automatic history rewrite.
No persistent column or wire contract is added.

`run_messages` now has a SECOND, non-projector writer: the flow dispatcher
records each dispatched prompt as a `user` row (TRC-05). Sequence allocation is
therefore no longer safe by virtue of being alone — both writers take the same
`SELECT ... FOR UPDATE` on the scope's `run_transcript_states` row, or two
readers of one `next_sequence` collide on
`run_messages_run_node_attempt_sequence_uq`. Prompt rows are additionally keyed
by a nullable `prompt_dispatch_key` under a partial unique index; the
projector's own rows leave it NULL and stay outside that index. A third writer,
the host-span confirmation, only moves existing prompt rows' anchors and
allocates no sequence (below). See [`run-trace.md`](run-trace.md).

The cost consumer applies each accepted usage event with its cursor in the
same transaction. Existing rollups are rebuilt per touched aggregate key using
the `canonical-worker:v1:` source-cursor version, so replay starts each old
aggregate from zero exactly once. SQL updates merge one model/runner bucket;
the worker does not download the full event history or existing bucket maps.
(Implemented) Through `projectBatch`, `canonicalCostProjector` reads `runs` once,
groups `usage.recorded` deltas by `(model, sessionName)` (accumulating
`source_event_count` by group size), batch-validates distinct `node_attempts`,
upserts `node_attempt_cost_rollups` once per `(nodeAttemptId, model)`, and calls
`refreshRunnerBuckets` once per batch.
The terminal-cost sweep remains an advisory bounded-quantum caller; canonical
backlog has no terminal-status, lookback or reader-presence requirement.

After repairing a poisoned event or its projection code, an operator may run
`pnpm --dir web execution:projection:rearm --consumer <name> --run <run-id>
--event <event-id> --cursor <decimal-or-null> --error-generation <uuid>`.
Use the consumer's current `last_run_sequence`, `last_error.eventId` and
`last_error.errorGeneration`. The command refuses a newer failure, a changed
cursor or a live claim. A successful rearm wakes durable work and logs those
identifiers; it does not skip the event or advance the cursor.

Projection-failure logs correlate the consumer, Run, event and fingerprint with
a bounded cause chain containing safe error identities, codes, syscalls and
signals. PostgreSQL SQLSTATE values such as a deadlock remain diagnosable
without logging SQL statements, parameters, error messages, source contents or
filesystem paths. The stored failure generation and its rearm contract are
unchanged.

1. Ingest commits canonical rows and contiguous promotion in Postgres. In the same transaction, seed/wake consumer rows for **every distinct run promoted**, including runs released by filling another run's stream gap, advancing `execution_event_consumers.max_available_sequence` monotonically via `GREATEST` (Implemented). ACK follows this commit, regardless of projector success. Duplicate ingest may hint; hints carry no authority.
2. Boot/restart performs bounded keyset backfill of missing registered consumer/run rows from canonical events, populating `max_available_sequence` via `GREATEST` (Implemented). Persist the scan cursor. Cursor initialization commits separately from first application; no unbounded all-runs boot transaction.
3. Candidate predicate: registered consumer, nonpoison state, due `next_retry_at`, no live claim, and `max_available_sequence > COALESCE(last_run_sequence, -1)` served by the partial index `execution_event_consumers_due_service_idx` (Implemented — replacing the correlated `EXISTS` probe over historical runs). Order by `last_served_at NULLS FIRST`, due/creation time and stable run/consumer key. Claim with `FOR UPDATE SKIP LOCKED`; unique token and DB-clock expiry. Claim **at processing time**, up to two simultaneous workers; do not preclaim eight items then spend their leases waiting in a local queue.
4. One quantum is ≤100 events, ≤1 MiB aggregate payload (including hydrated reference content) and ~1 s soft work time; allow one legal maximum-envelope event so byte limit cannot starve it. Each DB apply transaction has a 5 s hard budget enforced by a monotonic client deadline, a single post-`BEGIN` `set_config` call for transaction-local `statement_timeout`, `lock_timeout` and `idle_in_transaction_session_timeout` (reading `client.processID` directly when present instead of `SELECT pg_backend_pid()`, skipping control statements `BEGIN`/`COMMIT`/`ROLLBACK`/`ABORT` — Implemented), and explicit cumulative in-flight query cancellation via `pg_cancel_backend(backendPid)`. Immutable Drizzle table/relation metadata is compiled once per module; each transaction still creates its own session over its own guarded connection, with fresh query results and independent deadline/cancellation state. SQL-only transactions allocate no relational query registry. The first relational read lazily constructs a transaction-local registry over that same guarded session; nested savepoints receive independent registries and retain read-your-writes and rollback semantics. PostgreSQL 16 statement_timeout alone is not a transaction deadline. On deadline/shutdown await rollback before reusing the connection; if cancellation/rollback cannot be confirmed, discard that connection, retain the durable claim and surface service failure. Set a bounded idle-in-transaction timeout as a server backstop. Never commit after the deadline; token/cursor fencing remains mandatory. Test multiple slow statements and a blocked statement, not only one fast apply. Apply pure/domain DB writes and cursor under the same transaction and matching claim token/cursor; batch-capable projectors implement optional `projectBatch` (Implemented). No HTTP, file hashing, prompt wait or Git inside that transaction.
5. Commit claim first. Inside apply use an event/batch savepoint; rollback failing effects without losing the outer consumer record. Commit original sanitized error, event, attempts and retry/poison fields. If failure recording is separate, CAS exact claim generation and starting cursor, and require failure sequence > current cursor; stale recorder is a no-op.
6. One quantum per pair then release claim/update `last_served_at`, yielding to other due pairs. Backlog remains due immediately. A 30 s lease exceeds the 5 s transaction budget; no external work runs under it. If an owner sub-operation needs longer, renew its separate 30 s lease at 10 s and fence every persistence boundary.
7. Use postcommit wake hints plus an abortable due timer (at most 1 s idle latency, or next retry deadline) and durable candidate selection. This schedules already committed DB work; it does not poll the runtime filesystem or infer state from a timer. A completed SSE stream or a new event is never required.
8. Deterministic protocol/identity failures poison immediately. An ACP frame a
   projector does not classify is NOT one of them: adapters keep adding
   telemetry shapes (`model_advisory`, `session_info_update`), and poisoning
   over an unknown discriminant stops every later event in the run — the
   artifact projector warns with the discriminant and advances instead. Transient item failures retry after 1, 2, 4, 8 s; fifth failure poisons. Backoff helper cap is 300 s for explicitly rearmed extended policies, not a claim that a five-attempt run reaches five minutes. Preserve attempts per intent/rearm generation. Service/DB unavailability records service health and reconnects; it does not poison every event based on failed reads.
9. Poison never advances cursor or silently skips evidence. A bounded operator repair/rearm command must name consumer/run/event/expected cursor/error generation; it clears a repaired failure under CAS and logs audit metadata. Recovery remains visibly degraded until cleared.
10. Shutdown stops new claims, aborts transport waits, finishes/rolls back ≤5 s DB work, releases only owned tokens and closes pools/timers in order. SIGKILL needs no cleanup: after lease expiry another instance claims from durable cursor. Two web instances cannot double-apply or strand another run.

### Durable worker boot, quiesce and health (Implemented)

Four durable workers share the projection worker's lifecycle and start beside
it: **prompt-owner recovery**, **flow continuation**, **agent continuation** and
the [durable launch worker](task-launch-admission.md#durable-launch-worker-implemented).
The launch worker's local restart and combined qualification are recorded with
its owning contract. Its `taskLaunch` runtime slot serves one Flow and one Agent
slot through shared dispatch; it grants no execution authority and does not
independently release shared dispatch claims.
`startDurableWorkers()` is the fifth step of the instrumentation isolated-step
loop, immediately after `startCanonicalProjectionWorker`, reached through a
dynamic `await import("@/lib/workers/runtime")` so a composition failure is
logged into the same per-step try/catch and never aborts boot. Slot counts come
from `projectionLimitsFromEnv().concurrency` for the prompt-owner and flow
workers (2, env-capped at 2); the agent continuation worker is a single loop and
the launch worker has two named pool slots. No environment
variable gates any of the four — a half-activated owner is exactly the state the
gate existed to prevent, so activation is all-or-nothing.
The agent continuation worker also carries a scratch arm (Implemented): the
same keyset scan selects a `Running` project scratch run whose dialog has been
`WaitingForUser` for 5 s with a `queued` row and an admissible incarnation, and
wakes the scratch queue dispatcher detached — fire-and-forget, outside the
per-candidate abort and the worker's health: a failed wake logs WARN
`scratch-redrive-failed` and the next pass retries
([scratch reconciliation](scratch-runs.md#reconciliation-grace-and-recover-implemented)).

Each worker occupies one `Symbol.for("maister.durable-workers.<name>.v1")`
process slot. The interned-symbol key is load-bearing rather than stylistic:
Next bundles instrumentation separately from the production server entrypoint,
so `web/lib/workers/runtime.ts` (the writer) and `web/lib/workers/health.ts`
(the reader, imported from the scheduler bundle) resolve different module
instances of the same file and cannot share a module-scoped variable. Start is
`??=` on the slot and refuses outright while `isApplicationStopping()`; stop
clears a slot only while this process still owns it, so a double start yields
the same four handles and a stop with nothing started resolves quietly.

`stopDurableWorkers()` joins the existing boot quiesce `Promise.allSettled`
**before** `drain` closes the database pool. The arithmetic matters: the server
drains within 25 s, systemd allows 30 s, all four `stop()` calls run
concurrently so the budget is the maximum and not the sum — and a prompt-owner
slot mid-application holds a renewed 30 s lease, strictly longer than the drain.
The overrun branch is therefore reachable by construction. It is also the
correct branch: a claim release the worker cannot confirm MUST fail shutdown
(`AggregateError: web workers could not drain`) and leave the durable claim to
expire, never be dropped as if released.

`durableWorkersHealth()` in `web/lib/workers/health.ts` reads the four slots and
reports each worker's `health()` or `{state:'stopped', reason:null}` for an empty
one. It imports no domain module — the composition root imports the health
module, never the reverse — which is what lets `lib/scheduler/system-sweeps.ts`
emit one structured line per `system_sweep` tick without dragging the flow runner
into its import graph. This is local worker health and is deliberately distinct
from `platform-status`, which reports the remote supervisor's.

**The boot reconcile sweep overlaps every worker arm, by design.**
`startDurableWorkers` lands in the isolated-step loop; `runReconcileSweep()` runs
unconditionally afterwards, so on every boot both scan the same crash-recover
state. That is not a correctness problem — the shared routing decision and
`claimFlowDriver` pick exactly one winner — but it makes any *timing* argument
about authorship false. The workers give ~1 s idle latency and the sweep remains
a ≤ 60 s backstop; a test that must attribute an action to one of them
discriminates by **evidence written only by that actor** (a
`prompt-owner-worker:%` claim owner, or the worker's `workerId` on its re-entry
log line), never by "the sweep has not ticked yet".

Use the same scheduling primitives for command evidence reconciliation and owner application, with separate predicates and fairness indexes; do not conflate their status sets with event consumers. A transport retry budget may enter `reconciliation_required`, but canonical evidence arriving later still wakes reconciliation automatically. Manual rearm is needed for another exhausted outbound dispatch cycle, never to apply already durable successful evidence.

## Prompt settlement from host evidence (Implemented — ADR-167 D5 amendment 2026-09-23)

The host stream is one per host and totally ordered, so a finished turn's
terminal event can queue behind other runs' events. Prompt **settlement** no
longer waits for that queue; the event plane itself is unchanged:

- **Direct binding.** When the receipt-named terminal event is already
  ingested (`execution_events.id = receipt terminal.eventId`,
  `ingest_disposition = 'accepted'`) but the prompt projector has not reached
  it, the prompt reconciler binds it itself through the same reducer.
- **Host span.** When it is not ingested yet, the reconciler reads the turn's
  span `[acceptedSequence, terminalSequence]` through the span pager
  (ADR-184, Implemented): the prefix up to the manager's contiguous frontier from
  `execution_events` (a foreign `execution_event_skips` row fills contiguity),
  the rest from the host through the read-only `GET /runtime-events/span`
  (bounded pages of the same retained envelopes the SSE replays; see
  [execution hosts](execution-hosts.md)). Every host envelope passes the ingest
  normalizer and disposition classifier, and the span passes the same verifier
  `readPromptOutput` applies to ingested rows.
  Nothing is written to `execution_events`, stream watermarks or the ACK
  ledger; contiguity, ACK and pruning are exactly as above.
- **Signal-free only.** Either fast feed settles a command only when its span
  holds no `session.hook_trip`, `session.permission_request`,
  `session.exited` or `session.crashed` event for the command's host session;
  such a span settles through the prompt projector as before.
- **Confirmation.** The prompt projector later binds the canonical event and
  recomputes the same digest; `execution_commands.settled_from` keeps the feed
  that settled first. Disagreement is the existing `prompt_terminal_conflict`
  quarantine, whether or not the owner already applied the settlement.
  `/admin/execution-host` counts, per host, the unbound and the quarantined
  host-span settlements of the last 7 days as two disjoint numbers, plus the
  last hour's host-span volume ([screen](../screens/admin/execution-host.md)).
  Settlement, and reading the settled turn's output for its owner before
  canonical ingest reaches it, are the only new uses of host evidence;
  transcripts, cost, artifacts, runtime objects and browser replay still come
  from canonical rows only.

The transcript projector is no longer the only writer of prompt-row anchors:
confirming a host-span-settled command re-anchors dispatched prompts recorded
after its settlement to the confirming event's `runSequence`, so a prompt
dispatched before the previous reply was ingested still sorts after it.
Contract and state detail: [prompt lifecycle](execution-prompt-lifecycle.md).

## Batched ingest and a pausing subscriber

**Status:** Implemented — [ADR-167](../decisions/adr-167.md) amendment 2026-09-25.
The ordering, ACK and replay semantics above are unchanged; this section fixes
the granularity at which the manager commits and acknowledges, and how the host
serves a subscriber that reads slower than the host writes.

**Manager reader and batcher.** One consumer pass still holds one claim per
host stream. Inside the pass a reader pulls frames continuously into a buffer
bounded by `4 × N` rows and 16 MiB of payload; at either bound it stops pulling
until the batcher drains, so the socket fills and the host pauses the
subscriber. A batcher waits for the first buffered row and cuts a batch at the
first of: `N` rows, 4 MiB of payload, 100 ms since the batch's first row was
buffered, a `streamId` change (cut before the differing envelope), the pass's
`maxEvents` remainder, the end of the stream, or abort. It then ingests the
batch, acknowledges it and records progress. At stream end the batcher commits
what is buffered and the pass returns; the loop reconnects after the existing
backoff. On a reader error it commits what already arrived intact, then the
error takes the existing failure path. On abort the buffer is discarded and
nothing more commits; replay from the cursor re-serves it. Every batcher exit
releases a reader waiting for space, so the reader cannot outlive it.

| Bound | Value | Where set |
| --- | --- | --- |
| `N` — rows per batch | 200, chosen by the R20 sweep | `MAISTER_EVENT_INGEST_BATCH_ROWS`, 1–1000 ([configuration](../configuration.md)) |
| `B` — payload bytes per batch | 4 MiB | constant |
| `T` — wait after a batch's first row | 100 ms, chosen by the R20 sweep (≤ half the 30 s claim lease) | constant |
| Reader buffer | `4 × N` rows, 16 MiB | constants |
| Contiguity-walk window | 500 sequence positions (≤ 500 rows) | constant |

**One batch transaction.** Envelopes are schema-validated before the
transaction; an invalid one is recorded in `execution_event_ingest_failures`
and the call fails `ACP_PROTOCOL`, as before. Inside one transaction, in order:

1. Read the host row (plain read) and lock the stream row `FOR UPDATE`, with
   its claim owner and expiry. When first deliveries race, PostgreSQL arbitrates
   both the host/stream pair and the single active stream per host. The losing
   transaction locks the committed row in a fresh statement. A matching stream
   continues through duplicate classification. A different active stream
   triggers the existing stream identity conflict.
2. With a claim, compare the locked owner to the pass's owner; a match arms the
   lease renewal that step 8 writes.
3. Classify duplicates with set reads — skip ledger by event id,
   `execution_events` by id (exact envelope comparison) and by
   `(event_stream_id, host_sequence)`. A reused id or position with different
   content fails the call `CONFLICT/event_identity_conflict` and marks the host
   unavailable, as before. A repeat of a frame inside the batch is a duplicate
   of its first occurrence.
4. Read the first pending page from the expected sequence, then lock every run
   of the batch's new envelopes and of that page in one
   `SELECT … ORDER BY id FOR NO KEY UPDATE`, before any insert. That is the
   lock the allocator's `UPDATE runs` takes: it serializes against the owner
   apply (`FOR UPDATE`) and the idle-resume CAS, but not against a projector's
   foreign-key check (`KEY SHARE`), which under `FOR UPDATE` made every batch
   wait for every projection transaction touching one of its runs (measured:
   a 200 ms `KEY SHARE` holder turned 5–65 ms batches into 206–262 ms). Runs
   not found are unknown: their envelopes go to the skip ledger as
   `unknown_run` in one insert.
5. Resolve assignments in one read; the historical-command check still runs
   per envelope for a non-active match.
6. Insert every storable new envelope as `pending_gap` in one multi-row
   `INSERT … ON CONFLICT DO NOTHING RETURNING id`; the returned ids must equal
   the classified-new set, and a difference is a `CONFLICT` invariant. One JSON
   recordset parameter keeps SQL parameter and statement construction independent
   of batch size. JSON serialization remains linear: each event creates one
   record through direct column assignment without temporary key/value arrays.
   PostgreSQL applies the existing table's row types and constraints; exact
   decimal strings preserve bigint positions, and omitted columns retain defaults.
7. Walk the contiguous prefix: each read covers the sequence window
   `[expected, expected + 500)`. `host_sequence` is unique per stream, so a
   window holds at most 500 rows whatever plan PostgreSQL chooses — a `LIMIT`
   alone bounds the result, not the scan, and on fresh statistics the planner
   was measured bitmap-scanning all 10 000 held rows to return 500. The next
   window is read only when the walk reached the end of this one without a
   gap. Accepted rows allocate run sequences with one update
   per distinct run. A run first met on a later page is locked, ascending,
   before that page allocates. The first remaining gap is one indexed probe.
   Then seed projection consumers once per promoted run.
8. Write the stream row exactly once — received and contiguous watermarks, boot
   id, `last_seen_at`, gap columns, `state = 'active'`, and
   `claim_expires_at = now + lease` only when step 2 matched — and the host row
   once. A second update of a row this transaction already wrote would re-run
   its foreign-key checks against `execution_hosts`.

Each row's disposition is assigned after the walk: `duplicate` and
`skipped_unknown_run` from steps 3–4; an inserted row at or below the new
watermark takes the walk's `accepted` or `stale_epoch`; a row above it is
`pending_gap`. For one envelope this is exactly the per-event result, and
per-event ingest is a batch of one — there is no second write path. After
commit the manager wakes each promoted run once and the projection worker once
per batch.

Lock order: host row read → stream row → runs ascending (`NO KEY UPDATE`) → inserts → event
updates → consumer horizons → one stream-row and one host-row write. Lifecycle
projection takes the Run lock before the consumer cursor to match ingestion's
order. ACK, projection cursor, and retry behavior keep their existing transaction
boundaries.

| Failure inside a batch | Outcome |
| --- | --- |
| Unknown run | Skip ledger rows; the rest commits and the walk steps over the holes. |
| Duplicate, including a repeat inside the batch | `duplicate`; `last_seen_at` still advances. |
| Reused id or position with different content | The call fails `CONFLICT/event_identity_conflict`; the host is marked unavailable. |
| Stream identity conflict | The call fails `CONFLICT/event_stream_mismatch`; the host is marked unavailable. |
| PostgreSQL refuses a payload (`22P05`, `22P02`, `22021`) | WARN `runtime-event-batch-split`; the same envelopes re-run as single-envelope batches in order, so only the refused one is quarantined `payload_unstorable`. |
| Deadlock `40P01`, serialization failure `40001`, connection reset | WARN `runtime-event-batch-retried`, one in-place retry after 50 ms jitter; a second failure takes the consumer failure and reconnect path, which replays from the committed cursor. |
| Anything else | The consumer failure and reconnect path, as before. |

A batch commits whole or not at all.

**ACK, cursor, lease and progress.** After a committed batch whose contiguous
watermark is above the pass's last ACK, the manager sends one ACK and records
the confirmation in its own transaction, as before. The reconnect cursor stays
`last_contiguous_sequence`; frames buffered at a cut sit above it and are
re-served. The lease is renewed in every batch transaction (step 8); a miss ends
the pass as `claim_lost` after the commit and logs
`runtime-event-consumer-claim-renew-missed`. The loop's progress clock advances
after every committed batch and confirmed ACK, so a healthy pass that stays open
longer than the 300 s stall window is not replaced.

When another manager holds the ACK lease, a reader still resumes after the
committed contiguous sequence read under the stream lock. Starting from the
beginning could fill every bounded batch with the same duplicates while a
later command waited for delivery. A competing reader may commit a batch and
wake projection. It must acquire the lease before sending an ACK. If the
stream stays idle, the reader reopens at the observed lease expiry so a
survivor can acknowledge the committed tail after the previous holder exits.

**Host subscriber pump.** `GET /runtime-events` keeps its open contract: the
`Last-Event-ID` grammar, the first page read before the headers so a lost floor
or a replaced stream still answers `409`, and the frame format
`id: <sequence>\nevent: <type>\ndata: <json>\n\n`. Each connection then runs a
single-flight pump over a cursor — the last sequence written to the socket — in
one of three modes:

```mermaid
stateDiagram-v2
  [*] --> catchup: first page read, headers written
  catchup --> catchup: page written, read next page from cursor
  catchup --> live: empty page read
  live --> live: next sequence written
  live --> catchup: event sequence is not cursor + 1
  catchup --> paused: write returned false
  live --> paused: write returned false
  paused --> catchup: drain
  catchup --> closed: floor or protocol read failure
  live --> closed: event on another stream
  paused --> closed: disconnect or shutdown
  closed --> [*]
```

The live listener is synchronous: it never awaits and never queues, so the
publisher never blocks on a subscriber. Every notified event is already
committed to SQLite, which is why an empty page means the pump is at the head.
Per-subscriber memory is one page (≤ 500 rows, ≤ 1 MiB) plus Node's write
buffer. The route no longer closes on backpressure or at a page boundary, and
the 500-event per-subscriber pending queue is removed.

| Close reason | Trigger |
| --- | --- |
| `disconnect` | The client socket closed or errored. |
| `floor` | A catch-up read fell below the replay floor (EDGE-EVT-10). |
| `protocol` | A page read failed `stream_identity_conflict`, `stream_corrupt` or `runtime_storage_unavailable`, or a live event named another stream. |
| `shutdown` | The supervisor is closing; every open subscriber ends before sockets are forced closed. |

A close is idempotent: it unsubscribes, cancels a pending `drain` wait, ends the
response unless the socket is already gone and counts the reason. The host
counts `subscriberPauses` and `closes` by reason since boot and reports them on
`GET /health?includeStream=true`
([execution hosts](execution-hosts.md#health-stream-capability-implemented--p0-7-2026-09-22)).
The admin execution-host page and the `system_sweep` observation show them; no
lag verdict, stall rule or lifecycle decision reads them.

**Log lines.** `LOG_LEVEL` governs all of them; none carries a payload, path or
token.

| Message | Level | Side |
| --- | --- | --- |
| `runtime-event-batch-ingested` — counts per disposition, first/last sequence, contiguous watermark, promoted runs, batch time | INFO, per batch | manager |
| `runtime-event-ingested` | INFO for `duplicate`, `stale_epoch`, `skipped_unknown_run`, `pending_gap`; DEBUG for `accepted` | manager, per event |
| `runtime-event-skipped-unknown-run`, `runtime-event-payload-unstorable` | WARN | manager, per skipped event |
| `runtime-event-batch-split`, `runtime-event-batch-retried` | WARN | manager |
| `runtime-event-consumer-claim-renew-missed` | WARN | manager |
| `runtime-event-stream-opened` | INFO | host |
| `runtime-event-stream-paused`, `runtime-event-stream-resumed` | DEBUG | host |
| `runtime-event-stream-read-failed` — cursor, reason | WARN | host, before a `floor` or `protocol` close |
| `runtime-event-stream-closed` — cursor, reason, pauses | INFO | host |
| `runtime-event-acknowledged` | INFO, now per batch | host |
| `outbox-retained-pressure-prune-stalled` — `retainedCount`, `unacknowledgedCount`, `acknowledgedThrough` | WARN, once per retained-pressure episode | host |
| `producer-output-paused` — `sessionId`, `runId`, `outboxRefusesFrames`; `producer-output-resumed` — `sessionId`, `runId`, `pausedMs` | INFO, once per pause edge (ADR-184 D6, Implemented) | host |

**Load control (R20, opt-in, not in any lane).** Run it alone, keeping the host
awake throughout. Record power state and host load as diagnostic context;
neither imposes an admission threshold. Sleep interrupts qualification:

```bash
MAISTER_EVENT_PLANE_LOAD=1 pnpm --filter maister-web test:qualification lib/execution-host/__tests__/event-plane-load.qualification.test.ts
```

Six flow runs and three agent runs — the concurrency caps — stream from a real
supervisor with no fault proxy in the path for at least five minutes. The
profile is stated in host rows per second: one mock frame commits ~2 outbox
rows, so the harness sends 22 frames/s per session (45 ms apart) for ~394
rows/s, above both the 360 rows/s profile and the 10 frames/s floor, and fails
the run as invalid below either. It runs at the default outbox budgets
(ADR-183 removed the raised row budgets it used to need) and also samples the
host's `pressured` bit and retained count, counts retained-prune episodes and
stalls in the supervisor log, and requires no pressured sample, no command
refused `event_outbox_backpressure` and no manager pressure record. Over the window after a 30 s warm-up
the gate requires host-to-manager lag of at most `2 × N` whose last-minute p95
stays within the first minute's maximum, no more ACKs than committed batches,
no server-ended stream close, no host-span settlement, no
`EXECUTOR_UNAVAILABLE` node error, the stream `active` with no error
throughout, and bounded host backlog and manager memory (last minute within
1.25× of the first).

Measured 2026-09-26 on this project's development Mac (1-minute load 6–12,
shared with other sessions): at `N = 200, T = 100 ms` the lag per minute peaked
at 48/52/60/58/46 rows; 3 153 committed batches of ~41 rows (16.8 ms each)
and 3 153 ACKs covered 129 943 events on one connection with no close and no
pause; all nine prompts settled canonically. The same harness against
`master`: lag 29 345 → 49 217 → 67 083 rows over three minutes, 203
server-ended closes (all `slow_client`), 12 761 ACKs for 12 754 events, no
prompt finished. The run-by-run results, including the N/T sweep, are in the
implementation plan's results table.

At the default budgets (ADR-183, measured 2026-09-26, 1-minute load 8–17, no
other lane): the branch never set `pressured` and refused no command, and
lag stayed at 46–60 rows while the producers ran — but every turn was still
open, so the oldest prompt's protected span pinned the tail: retained rows
reached soft at 205 s (the retained-pressure prune stalled at once on
`protectedFromSequence` 9) and hard at 253 s; frames were then refused with
nothing unacknowledged, the achieved rate fell to 147 rows/s (the run is
invalid by the profile gate), and at the 5-minute pause bound all nine
sessions were checkpointed (`cause: outbox_pressure`) and parked — none
crashed, all nine prompts settled canonically. The same harness on
`881619a5`: `pressured` at 204 s (retained rows at soft), every producer
paused with no bound and all nine runs still `Running` and unsettled when the
window closed — the path that ended in `stream-lost`. The residual was the
open-span limit recorded in ADR-183's Consequences; ADR-184 (Implemented) removes
it — the host prunes an open span's ACKed rows.

At the default budgets with ADR-184 (measured 2026-09-27, 10-minute window,
load < 8 at start, mains power, two runs): 393 rows/s, lag at most 60 and 72
rows, `pressured` never set, no refused command, no manager pressure record,
zero `producer-output-paused` and `producer-pause-exceeded` lines, retained at
most 79 994 / 79 978 (hard 100 000), 12 retained-pressure episodes per run of
exactly 164 pages / 16 400 rows each, every one ending below low (≤ 63 928),
the longest 1 025 / 995 ms, no stall; no 1 s sample read retained at or above
soft. The gate's run-length bound N = 3 samples is twice the first run's
longest episode, rounded up (ADR-184 D7 f); the second run passed with it.
All nine prompts settled canonically, 3 agent runs `Done` and 6 flow runs
`Review`. The same harness on ADR-183 alone (`cc9cf20c`) reproduced the limit:
soft at 203 s, hard at ~251 s, one stall, nine `producer-pause-exceeded`
checkpoints — and, once nine producers waited at hard, a supervisor pegged at
100% CPU by the capacity cascade of EDGE-EVT-14, fixed on the same branch.

## Addressed host streams Stage C (Implemented)

Use the existing host key and stream identity as the consumer scope for
each configured endpoint. ACK the verified host after committing contiguous
ingest and scheduling the matching consumer rows. Projection runs
independently. Its owner-state write and projection cursor advance in
the same transaction.

The negotiated workspace envelope adds a flat version 2 event
`workspace.command.terminal` with payload schema
`maister.workspace.command.terminal.v1`. Its [schema](../api/stage-c-workspace.schema.yaml)
uses the existing host key, boot/stream UUIDs and canonical sequence rules in the
same outbox and continuity domain. The event carries only the owner, target,
command ID, operation, phase and request/outcome digests. It never carries
checkout paths or result bytes. To apply a terminal result, match the addressed
receipt and applied owner against the event's host, stream, event ID and all
payload fields. Preserve historical evidence under its original ownership and
use the current owner CAS for effects.

Host replacement cannot inherit an old identity's cursor. C-13 injects a
held or poisoned projector after ingest, observes a contiguous ACK from that
host and continues independent work on the other host. After repair, only
the matching receipt is applied once without a new host event.

## Expectations

- **EVT-01:** Postgres is canonical for browser and projector event reads, never supervisor memory or runtime files.
- **EVT-02:** The host commits each validated redacted event to SQLite before publication or terminal acknowledgement.
- **EVT-03:** At-least-once delivery creates one canonical event and conflicting ID or stream-position reuse is a typed protocol failure.
- **EVT-04:** Host order is `(streamId, sequence)` and run order is manager-allocated `runSequence`, never occurrence timestamp.
- **EVT-05:** A stale assignment epoch remains ACKable audit evidence but ordinarily has no current-run sequence or state mutation. Only an exact late terminal `session.command` match may receive ordering and settle its already-accepted historical command row; it cannot mutate current run/session, cost, artifact, HITL, or prompt-owner state.
- **EVT-06:** A persisted gap blocks ACK/projection past the contiguous prefix and replays or fails explicitly at the replay floor; ingest commits one bounded batch per transaction and ACKs at most once per batch, and the contiguity walk reads pending rows in bounded pages (Implemented — ADR-167 amendment 2026-09-25).
- **EVT-07:** Host and manager restarts resume from durable outbox/watermark state, and lost ACKs cause harmless replay; a slow subscriber is paused and served from the durable outbox on the same connection, and the host never closes a stream on backpressure or at a page boundary (Implemented — ADR-167 amendment 2026-09-25).
- **EVT-08:** Only negotiated type/schema pairs persist after deterministic redaction, and unsafe raw payloads are neither stored nor logged.
- **EVT-09:** Outbox pressure — unacknowledged rows at the soft budget — refuses new work (`session.create`, `session.prompt`, `workspace.adopt`, runtime-object reserve/upload), pauses producer frames up to `PRODUCER_PAUSE_MAX_MS`, and never refuses an answer (`session.input`, `session.steer`) or a teardown; enforced by `admitReceipt`'s admission table and the host admission suite (Implemented — ADR-183).
- **EVT-10:** Each projector owns a durable per-run cursor and poison state independent of accepted ingest.
- **EVT-11:** Browser replay is authorized, exclusive-after-cursor, bounded, and sourced only from canonical user-safe rows.
- **EVT-12:** Canonical events retain with the run while host outbox rows prune only after confirmed ACK — never an unacknowledged row, and an open prompt's span does not stop the walk; the 24 h replay grace is the retention target and is cut short, oldest-first, while retained rows are at the soft budget; enforced by the break conditions of `pruneAcknowledgedRuntimeEvents` (unACKed row, grace cutoff, page byte cap) and the outbox-pressure suite (H1–H3); the read-only span route neither ACKs nor prunes (Implemented — ADR-183; open spans pruned — ADR-184, Implemented).

## Edge cases

- **EDGE-EVT-01:** An identical duplicate is a no-op insert and is covered by the pass's current contiguous ACK — the catch-up ACK at pass start, or the batch ACK when the watermark moved; a duplicate inside one batch is classified against its first occurrence (`IT-EVT-03`).
- **EDGE-EVT-02:** A conflicting event ID or stream position degrades the stream without ACKing past it (`IT-EVT-03-CONFLICT`).
- **EDGE-EVT-03:** A missing sequence below replay floor produces `event_gap_unrecoverable` and explicit recovery work (`IT-EVT-06-FLOOR`). An ABSENT cursor is not a lost cursor: omission starts at the retained floor, as the route contract states. Conflating the two refused every cursor-less consumer against any host that had ever pruned.
- **EDGE-EVT-08:** A payload PostgreSQL cannot represent is escaped losslessly at ingest; one it still refuses is skipped as `payload_unstorable` and the walk advances. Inside a batch the poisoned event alone is quarantined: the batch is re-run as single-envelope batches and the others commit (Implemented — ADR-167 amendment 2026-09-25). A skipped event that is a prompt's TERMINAL quarantines its command `prompt_terminal_conflict {causeCode: "terminal_unstorable"}` and its owner ends visibly — it is never left waiting for a canonical row that cannot exist (Implemented — ADR-184 amendment 2026-09-28; [prompt lifecycle](execution-prompt-lifecycle.md)).
- **EDGE-EVT-04:** An ACK for a replaced stream fails with `event_stream_mismatch` (`IT-EVT-07-ACK-RACE`).
- **EDGE-EVT-05:** Invalid decimal sequences fail with `invalid_event_sequence`; valid skew is metadata and increments a metric (`CT-EVT-05`).
- **EDGE-EVT-06:** Unknown schema or redaction failure retains only bounded spine/error metadata (`CT-EVT-08`, `IT-EVT-08-QUARANTINE`).
- **EDGE-EVT-07:** Release or checkpoint may race terminal publication; the manager accepts the late event only when all durable command and fence fields match, and continues to quarantine an unrelated stale event (`IT-EVT-05`).
- **EDGE-EVT-09 (Implemented — ADR-167 amendment 2026-09-25):** A subscriber whose socket stops draining is paused, not closed. The host stops paging for that connection until `drain`, resumes from the last sequence written to the socket (the frame whose `write()` returned `false` was buffered and counts as written), and goes live at an empty page. The manager's claim and pass are unaffected (`H1`, `H2`). No `MaisterError` is raised: nothing failed.
- **EDGE-EVT-10 (Implemented — ADR-167 amendment 2026-09-25):** A catch-up read that falls below the replay floor mid-stream closes the connection `floor`; a page read that finds the stream replaced or corrupt, or a live event naming another stream, closes it `protocol`. The manager reconnects from its durable cursor: after a lost floor the next open answers `409 PRECONDITION/replay_floor_lost` (EDGE-EVT-03); after a replacement the open serves the new stream and its first envelope reaches ingest, which degrades the host as `CONFLICT/event_stream_mismatch` (EDGE-EVT-04).
- **EDGE-EVT-11 (Implemented — ADR-183):** A producer paused past `PRODUCER_PAUSE_MAX_MS` is checkpointed with `cause: "outbox_pressure"`; its prompt is rejected `ACP_PROTOCOL {reason: "session_checkpointed", cause: "outbox_pressure"}`, which the manager reads as a park (`EXECUTOR_UNAVAILABLE {reason: "host_pressured"}`; a route or permission-cap `session_checkpointed` without that `cause` is not a park), and a flow or agent run resumes on the same ACP session when a health sample reports no pressure.
- **EDGE-EVT-12 (Implemented — ADR-183; amended by ADR-184, Implemented):** A retained-pressure pass that can prune nothing because an unacknowledged prefix pins the oldest rows — the manager is behind — logs `outbox-retained-pressure-prune-stalled` once per episode with `unacknowledgedCount`; the hard budget (`event_outbox_backpressure` at `retained ≥ hard`) stays the last line. No `MaisterError` is raised by the prune itself. An open prompt no longer pins the prune (before ADR-184 the oldest open v2 prompt pinned every later row, and R20 at the default budgets reached the hard budget with the manager caught up — ADR-183 Consequences, "Measured limit").
- **EDGE-EVT-13 (Implemented — ADR-183):** A silent stream with open commands on a pressured, `ready` host is classified `pressured`, never `lost`; an unreachable host keeps the stall rules, and a record cleared by the next health sample returns the stream to them.
- **EDGE-EVT-14 (Implemented, 2026-09-28):** Several producers wait for frame capacity at once (unACKed pressure, the hard budget or physical headroom). A refused reservation wakes no other waiter, so one committed capacity change costs one reservation attempt per paused producer. Before the fix every refusal woke every listener, and each waiter's refusal made the others retry: one ACK cost 4 / 15 / 64 / 325 / 1 956 / 13 699 attempts for 2–7 waiters — about 10⁶ for the nine producers of the default caps — and the ADR-184 R20 control on ADR-183 alone pegged the host at 100% CPU once its nine producers paused at hard; with the fix the same control kept serving health through the pause and checkpointed all nine at the bound (`outbox-pressure-semantics.integration.test.ts` H6). No `MaisterError`: a paused producer stays paused until capacity frees or its bound checkpoints it.

## Linked artifacts

- The [Stage D outbound channel](execution-host-channel.md) carries the same host outbox and absolute ACK across connection generations. A reconnect revalidates store continuity and lease ownership before a reply can advance acknowledged delivery.

- [ADR-167](../decisions/adr-167.md) records ownership, transport, and deferred trust boundaries.
- [`web/lib/execution-host/__tests__/event-plane-load.qualification.test.ts`](../../web/lib/execution-host/__tests__/event-plane-load.qualification.test.ts) is the opt-in R20 load control for batched ingest and the pausing subscriber (Implemented).
- [Execution-host contract](execution-hosts.md) supplies host identity and assignment fencing.
- [Host event AsyncAPI](../api/async/execution-host-events.asyncapi.yaml) and [web run AsyncAPI](../api/async/web-runs.asyncapi.yaml) define the wire and browser surfaces.
- [Database schema](../database-schema.md) and [execution-host ERD domain](../db/execution-hosts-domain.md) define durable records.
- `IT-*` and `CT-*` labels are specification scenario IDs, not proof of test collection or execution. The [stabilization acceptance matrix](../../.ai-factory/plans/stage-ab-stabilization.md#sddtdd-and-validation-topology) records required executable qualification.

## Historical lifecycle recovery (Designed)

See [Execution hosts](execution-hosts.md#operational-preparation-recovery-designed-adr-214) for the exact canonical replay contract.
