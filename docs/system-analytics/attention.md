# Attention

Company-owned native assignment clarification also contributes to the canonical
HITL population: current explicit read and answer grants plus complete source
access determine both card visibility and count. Project-scoped queues exclude
company work. Company ownership never grants access by itself; read-only users
and ungranted administrators receive no actionable company card. The retained
native assignment/input binding excludes private assistants. The legacy external
HITL/decisions DTOs remain project-only. See the
[company Inbox contract](specialist-assignments.md#global-inbox-projection-for-company-clarification).

## Purpose

The **attention plane**: the two canonical counters a reader is shown
(`decisions` and `updates`), the cross-project decision queue behind the first of
them, the cross-project activity feed and per-user read cursor behind the second,
the deterministic digest, and the user-scoped SSE stream that keeps all of it
fresh. The domain answers exactly two questions — *what is blocked on me* and
*what happened that I have not seen* — and keeps them separate populations.
It owns no state machine of its own: it reads run, task, HITL and activity state
and never writes any of it. The counters' definitions are locked by
[ADR-169](../decisions.md#adr-169-two-canonical-attention-counters-decisions-and-updates);
the stream by [ADR-171](../decisions.md#adr-171-user-scoped-attention-sse-stream).
Both are **Implemented**.

Operational agent semantics are **Implemented** in the [operational lifecycle](operational-agent-lifecycle.md),
[result contract](operational-agent-results.md) and [definition contract](operational-agents.md).
They preserve this domain's existing code-delivery behavior.

## Domain entities

- **`decisions`** — the count of work blocked on the reader: respondable
  cross-project HITL, mechanically promotable runs, `Crashed` runs owing
  recover/discard, and triage-flagged (`Held`) tasks.
- **`updates`** — the count of unseen activity: unread `inbox_items` plus
  activity newer than the reader's cursor, minus the overlap between them.
- **`user_activity_cursors`** (persisted) — one row per user,
  `seen_through timestamptz`. An absent row means "never looked".
  See the [ERD](../db/erd.dbml).
- **`inbox_items`** (persisted) — per-recipient rows whose
  `source_ref->>'activityId'` is the join key that de-duplicates `updates`.
- **`task_activity`**, **`domain_events`**, **`webhook_deliveries`**
  (persisted) — the three sources the activity feed unions. `domain_events` is
  read through **`ATTENTION_EVENT_KINDS`**: the taxonomy minus the three kinds
  emitted in the SAME transaction as a `task_activity` row carrying the same
  fact (`task.created`, `task.comment_added`, `task.triage_requeued`). Both the
  counter and the feed read that one list, so a fact counted is a fact shown.
  Webhooks contribute settled DELIVERY OUTCOMES only — never a payload, an error
  body or a target URL.
- **Decision-queue item** — a projected DTO carrying kind, criticality, age and
  a next action. Never a database row.
- **Clarification item** (Designed —
  [ADR-189](../decisions.md#adr-189-addressed-task-clarification-before-execution))
  — a fifth `decisions` population and a fifth `DecisionKind`,
  `clarification`: an open user-origin `task_clarifications` row whose
  `recipient_user_id` is the reader. See "Clarification population" below.
- **Digest** — a deterministic sentence over a bounded window: promoted,
  crashed, new decisions, new events, tokens spent.

## State machine

The only stateful entity is the per-user read cursor. Its advance is a monotonic
single-row upsert (`GREATEST(excluded.seen_through, …)`), so it has no
backward edge — a replayed or out-of-order request is absorbed, never applied.

```mermaid
stateDiagram-v2
    [*] --> NeverLooked: no cursor row
    NeverLooked --> Current: first advance writes seen_through
    Current --> Current: advance with a newer timestamp
    Current --> Current: stale or duplicate advance absorbed, no change
    note right of NeverLooked
        updates counts a bounded 24 hour window
    end note
    note right of Current
        updates counts activity newer than seen_through
    end note
```

## Process flows

How the two counters are computed, and where the subtraction happens.

```mermaid
flowchart TD
    V["getVisibleProjectIds"] --> H["respondable HITL"]
    V --> P["promotable runs"]
    V --> C["Crashed runs"]
    V --> F["triage-flagged tasks"]
    V --> K["open clarifications addressed to the reader, Designed ADR-189"]
    H --> Q["one decision-queue query"]
    P --> Q
    C --> Q
    F --> Q
    K --> Q
    Q --> QC["decisions = list length"]
    V --> U["unread inbox_items"]
    V --> A["activity newer than cursor"]
    V --> W["settled webhook deliveries"]
    A --> F["activity feed at /activity"]
    W --> F
    U --> M["subtract overlap on source_ref activityId"]
    A --> M
    M --> UC["updates"]
    QC --> B1["Inbox badge, attention tone"]
    UC --> B2["Activity badge, neutral tone"]
```

The stream subscribes before reading the durable state. Committed changes wake
readers with matching scope. A wait reaching its deadline or counted activity
leaving a first-time visitor's 24-hour window also wakes the reader.

```mermaid
sequenceDiagram
    participant Client
    participant Stream as GET /api/attention/stream
    participant DB as Postgres read models
    Client->>Stream: EventSource, cursor and counts (the render's on first connect)
    Stream->>DB: subscribe through the process listener
    Stream->>DB: replay tail from the cursor
    DB-->>Stream: rows
    Stream-->>Client: a tick only if something moved since the cursor
    loop while open
        alt Relevant commit or timer deadline
            Stream->>DB: check current access and read affected state
            Stream-->>Client: tick for affected regions
        else Idle heartbeat
            Stream-->>Client: heartbeat
        end
    end
    Client->>Stream: refetch trigger only, no state write
    Note over Stream: quiet cap closes an idle stream
```

## As built

- **One subscription in the shared shell.** `AttentionStreamProvider` in `AppLayout`
  (wrapping `{shell}` inside `AttentionReviewProvider`, Implemented) owns the single
  `/api/attention/stream` connection shared by `StatusBar`'s `AttentionLiveRefresh`
  and `<main>`'s `TaskLaunchIntentStatus` (at most one attention socket per tab).
  A batch of project-local task activity or isolated project Run progress can
  refresh the server-rendered shell independently. The engineering board and
  live engineering Flow or project-agent detail skip the page refresh when all
  affected projects fall outside the dependencies of the rendered page. The board includes authorized task-relation counterparts in both
  directions. A Run includes its own project and projects of fully visible
  direct children. Paged or deeper trees, selected-child peeks, shared or
  governed Runs, linked Spaces and undeclared surfaces keep full revalidation.
  Access changes and catch-up after a gap also refresh the page. When
  `document.visibilityState === "hidden"`, `useAttentionStream` closes its
  `EventSource` and cancels reconnect timers without incrementing error backoff,
  and `AttentionLiveRefresh` defers `router.refresh()` until `"visible"`, resuming
  with the ADR-171 D7 cursor/counters and preserving K13 review revalidation
  (Implemented). The first connect carries the render's cursor and counts
  (ADR-171 D7), so the stream scans the gap between rendering and subscribing
  itself. A page that is current is not refreshed at all, and a decision that
  became visible in that gap still ticks. Page navigation does not create
  duplicate attention connections. The server shares one PostgreSQL listener across
  visible tabs in each web process. Closing the final subscription releases the
  listener. A reconnect after a gap reconciles the regions on screen.
- **Invalidate after a form becomes actionable.** The scan includes the
  `run.needs_input` row in `webhook_events`, which commits with the run's parked
  status and is indexed by project and event time. HITL creation can emit its
  domain event earlier, while the run is still `Running`; that earlier event
  alone cannot invalidate the later Inbox appearance. The parked event is read
  after its transaction commits, including on installations with no webhook subscribers.
- **Every source of the queue takes the scope, including the one that resolves
  its own visibility.** Three of the four sources accept a project set as their
  first argument; `getCrossProjectHitlInbox` resolves `getVisibleProjectIds`
  itself and so takes a narrowing `scope` instead, intersected with visibility
  and never widening it. Passing it nothing is what made the project page's
  `decisions` count report every other visible project's HITL, so
  `DecisionsScope` is now an alias of that source's own scope type — the two
  cannot drift apart again (`IT-ATN-05`).
- **One computation per render, keyed by meaning (Implemented).**
  `getDecisionsQueue` is memoized per render on a normalized key
  (`decisionsCacheKey`): an absent and an empty scope share one key, company ids
  are sorted and de-duplicated, and `companyIds: []` (project-only) keeps a key
  distinct from an absent `companyIds` (every company). The layout counter,
  Desk and Inbox therefore read one computation instead of two, and an explicit
  `client` bypasses the memo. Rules: [identity and access, per-render
  memoization](identity-access.md#per-render-memoization-implemented).
- **Counters remain server-owned.** The stream carries the canonical counts
  with the cursor. The shared shell reads fresh counts under the current
  session when its regions need updating. A tick with an incomplete scope or
  an affected page refreshes the route and shell together.
- **One cursor spelling, three readers.** The route that parses
  `Last-Event-ID`, the client that decides whether a received id is usable, and
  the AsyncAPI `pattern` all have to agree; the regex therefore lives in
  `lib/sse/frame.ts`. The client's own copy used to reject `0`, which the route
  accepts.
- **The HTTP half of the stream is in the OpenAPI, the frames in the AsyncAPI.**
  Both SSE precedents document the handshake — auth, resume parameters, close
  semantics — as an OpenAPI path and the event schemas as an AsyncAPI channel.
  No gate enumerates routes against paths, so the pairing is a convention a
  reviewer has to hold.
- **Single-transaction decision-delta snapshots (Implemented).** `emitDecisionsDelta`
  threads its active transaction `tx` into `decisionsFor(userId, role, tx)` so
  `readAttentionDecisionSnapshot(tx, userId, role)` executes on the held
  `PoolClient` without checking out additional connections from the outer
  `pg.Pool`, eliminating connection-pool self-deadlock under concurrency.

## Clarification population (Designed — ADR-189)

The personal librarian lets one user ask another a question about a task before
any run exists. That question is work blocked on the recipient, so it belongs to
`decisions`, and it enters through the same single query rather than beside it.

- **Fifth source, same array.** `computeDecisionsQueue` gains a fifth source,
  `listOpenClarificationsForRecipient`, read in the same `Promise.all` into the
  same `items` array as the four existing populations. `count = items.length`
  therefore keeps holding by construction: ATN-01's guarantee is unchanged and
  its population list gains this member. The kind fans out through
  `DECISION_KINDS`, `NON_HITL_RANK`, `STAGE_BY_KIND`, `compareDecisions`,
  `nextActionOf` in the ext decisions route and the inbox card; the rank and
  stage values it takes are ADR-189's. ATN-07's order among the four existing
  kinds is unchanged, and `tasks.priority` is still never consulted.
- **Addressed, not broadcast.** Unlike the other four populations the item is
  counted only for its `recipient_user_id`; the requester's count and list never
  include it. Scoping stays "projects the reader can ACT in": a recipient must
  hold project `member` (`PROJECT_ACTION_MIN.answerHitl`) at creation and at
  answer time, so a project viewer's queue stays empty (EDGE-ATN-05 still holds).
- **Counted once per counter.** Creating a clarification writes, besides the
  decision item, an `inbox_items` row (`event_kind='clarification_requested'`,
  `InboxSourceRef` `{kind:"clarification", taskId, clarificationId,
  activityId}`) for the recipient and a `task_activity` row. The inbox row's
  `source_ref->>'activityId'` names that activity row, so ATN-02's overlap
  subtraction counts the request once in `updates`, never twice.
- **Twin classification.** `task_activity` gains `clarification_requested`,
  `clarification_answered` and `clarification_cancelled`. The answer path writes
  the `clarification_answered` twin for BOTH origins, so
  `task.clarification_answered` — which had no twin and was counted from
  `domain_events` — moves out of `ATTENTION_EVENT_KINDS` into
  `TASK_ACTIVITY_TWINNED_EVENT_KINDS`, and the two new domain-event kinds
  `task.clarification_requested` / `task.clarification_cancelled` are twinned
  from birth. ADR-169 D4 is applied, not changed; `UT-ATN-09` still forces every
  new kind into exactly one list, and `IT-ATN-02` proves the answered event is
  not counted twice. The stream's changed-project scan already reads
  `task_activity`, so moving the kind loses no invalidation.

```mermaid
flowchart LR
    R["requestClarification, one transaction"] --> TA["task_activity clarification_requested"]
    R --> IB["inbox_items clarification_requested, activityId = the twin"]
    R --> DE["domain_events task.clarification_requested, twinned, not counted"]
    TA --> U["updates, counted once after the overlap subtraction"]
    IB --> U
    R --> CQ["decisions item for the recipient only"]
    CQ --> Q["computeDecisionsQueue, fifth source"]
```

### Governed knowledge and memory review (ADR-212)

The Inbox is the review surface for pending vault, Project Brain and native
knowledge proposals. These rows do not contribute to amber `decisions` or
to Activity `updates`. A review notification is optional work. The neutral
`reviews` count comes from the same authorization predicate as the unfiltered
Inbox review projection.

| Source | Eligibility before listing and counting | Settlement |
| --- | --- | --- |
| Project vault | Current `readRepoFiles`, `editSettings` and all stored source rights. | Accept applies the exact proposed command through the vault CAS transaction. Reject settles the proposal with no head change. |
| Installation vault (Implemented) | Current global administrator and available exact sources. | Same vault transaction. Installation author credentials only create pending proposals. |
| Project Brain legacy proposal | Existing kind-specific conclusion rights and evidence visibility. | Use the existing Brain transition. Show only the outcomes this actor may choose. |
| Native knowledge proposal | Current `knowledge:review` on the destination and visibility to every source. | Use the native knowledge review service and its revision/evidence checks. |

Apply mandatory source and decision visibility before cursor pagination,
search, counts and review signatures. Native knowledge rows in the shared
proposal store belong only to the native projection. Proposer-only reads
do not qualify. A disabled or stale vault proposal can still be rejected if
the reviewer has current rejection authority. Stale acceptance returns a
conflict and leaves the proposal pending.

The batch accepts at most 50 decisions. Each item names a typed source,
proposal ID, expected version, outcome and request key. Knowledge decisions
also require a reason. Each item resolves
live authorization and commits its own effect and receipt. Replay of an
authorized settled key returns its previous outcome when the normalized
request matches. A reused key with different input or a lost decision CAS
conflicts. Missing and hidden rows share the item status `unavailable`.
An invalid batch envelope refuses before processing any item. A valid batch
returns a result for each item in request order even when only some succeed.
The browser retains the original serialized batch across uncertain delivery,
even if a refresh removes already settled rows. Retry returns the exact
outcome for each committed item and attempts the remaining decisions.
Large vault and Project Brain previews are paged against the exact pending
proposal version. Every page rechecks reviewer and source authority, and a
changed or settled proposal invalidates its cursor.

The attention stream computes `reviews` and `reviewVersion` for the
authorized global queue. The version covers the ordered visible proposal
IDs, versions and allowed actions, and exposes only an opaque digest. The
initial render and client reconnect send the count and version as their
baseline. A version change marks `reviews` as changed even if the count
matches. A review-only tick may reuse the replay cursor and sends an empty
`projectIds`. The project-event watermark stays intact. The client
refreshes the review projection by version/region. A legacy client ignores
the additive region and fields. A client that supports reviews receiving
an older tick retains its existing review baseline until it sees a versioned
review tick. Missing or invalid baselines cause one reconciliation for
clients that support this projection.

- **AV-04, AV-13 (Implemented).** Attention MUST derive `reviews` and its
  revision from authorized proposal state and refresh on same-count changes
  without modifying amber or Activity counters.
- **AV-11 (Implemented).** Inbox batch settlement MUST preserve item order,
  use the domain decision transaction and apply current per-outcome rights
  for each typed source.
- **AV-16 (Implemented).** Acceptance MUST enforce the proposal's original
  revision, source constraints and quotas at effect time.

### Browser Activity continuation (C2, Implemented)

The browser Activity reader authorizes each request before taking up to 101
candidates from each source. Its signed cursor binds the reader, current scope
and filters. SQL and merge use descending exact timestamps, task/event/webhook
source rank, and descending native IDs within a source. Every page reads its
authorized sources in one read-only snapshot.

Following a browser continuation leaves `user_activity_cursors.seen_through`
intact. Malformed, cross-filter, or stale-scope tokens must offer First with
the same filters and current authorization. [Activity feed queries](../../web/lib/queries/activity-feed.ts)
own the boundary. [PostgreSQL coverage](../../web/lib/queries/__tests__/activity-feed.integration.test.ts)
checks timestamp ties and native IDs. [The browser test](../../web/e2e/activity-feed.spec.ts)
checks navigation and scope retention.

## Expectations

- **ATN-01:** `decisions` MUST come from one query covering respondable HITL, promotable runs, `Crashed` runs and triage-flagged tasks, scoped to the projects the reader can ACT in (all four populations require project `member`; `readBoard` does not), and its count MUST equal the length of the list it labels.
- **ATN-02:** `updates` MUST subtract the inbox/activity overlap using `inbox_items.source_ref->>'activityId'`, so one mention counts exactly once. The same rule binds one table over: a `domain_events` kind with a `task_activity` twin MUST NOT be counted, which is what `ATTENTION_EVENT_KINDS` enforces.
- **ATN-03:** With no `user_activity_cursors` row, `updates` MUST count a bounded 24-hour window, never all history.
- **ATN-04:** A task blocked by a relation MUST count in neither `decisions` nor `updates`.
- **ATN-05:** Every surface MUST render one layout-level `decisions` value, computed once per render; no surface may recompute its own.
- **ATN-06:** The external pulse's `needsYouCount` MUST keep its HITL-only semantics unchanged; the reader's own counters are served by `GET /api/v1/ext/decisions` instead, because a project-scoped pulse has no reader to compute them for (ADR-169 amendment).
- **ATN-07:** The decision queue MUST order by HITL criticality then age, with non-HITL kinds ranked `crashed` above `promotable` above `flagged`, and MUST NEVER consult `tasks.priority`.
- **ATN-08:** A `decision_request` HITL row MUST NOT appear on any external surface.
- **ATN-09:** The activity feed MUST NEVER expose a worktree path, a diff body, or a raw ACP frame.
- **ATN-10:** A cursor advance MUST be monotonic and idempotent; a stale or out-of-order request MUST NOT move `seen_through` backwards, and a future timestamp MUST be refused `PRECONDITION`.
- **ATN-11:** The attention stream MUST emit no frame referencing a project outside the reader's visibility, MUST re-read the reader's ROLE and account status before delivering an updated projection, MUST invalidate on every run transition and node-progress change rather than only on what `ATTENTION_EVENT_KINDS` counts, and MUST NEVER mutate persisted run state.
- **ATN-12:** The digest MUST be deterministic — the same clock and the same rows MUST produce byte-identical output.

## Edge cases

- **EDGE-ATN-01:** No cursor row — `updates` falls back to the bounded 24-hour window (ATN-03) and the activity feed renders no "your last visit" divider.
- **EDGE-ATN-02:** Project membership gained or lost after the cursor was written — activity is filtered by **current** visibility and the cursor is never rewound, so a new member sees that project's activity from joining forward and a removed member stops seeing it immediately.
- **EDGE-ATN-03:** A stale or out-of-order cursor POST is absorbed by the `GREATEST` upsert with no change; a `seen_through` later than `now()` is refused with `MaisterError("PRECONDITION")`.
- **EDGE-ATN-04:** Reconnect with `Last-Event-ID` replays the tail from durable rows without duplicating already-delivered frames; an unparseable id is clamped to a full replay rather than an error.
- **EDGE-ATN-05:** A project VIEWER MUST receive an empty decision queue for a project full of decisions: they can read the board and can perform none of the four actions the queue asks for, so an entry would be a badge over an action that answers 403. A global admin, who acts everywhere by role, MUST still receive them.
- **EDGE-ATN-07:** A project VIEWER, whose `decisions` count is always zero, MUST still be told that `/work` moved. A relevant activity wake invalidates the surface even when its counters stay equal. The replay scan reads the UNION `ATTENTION_PLANE_EVENT_KINDS` plus `node_attempts` of in-flight runs; borrowing the `updates` taxonomy left their page stale while the connection reported Live.
- **EDGE-ATN-06:** Revocation MUST reach a stream that is already open. Demoting a connected admin ends the see-every-project bypass when the authority change commits, and an account that stops being active closes the stream with `attention.stream_timeout` / `access_revoked` — neither is bounded by the quiet cap while events keep arriving.
- **EDGE-ATN-09:** `getDecisionsQueue(userId, role, { companyIds: [] })` MUST stay project-only through the memoized reader: it MUST NOT return company decisions that the same reader without `companyIds` returns (Implemented).
- **EDGE-ATN-08:** The first connection after a render MUST carry the render's cursor and its `decisions`/`updates` counts, and the stream MUST send no tick to a reader whose render is current. A count that moved, or a row the scan sees past the cursor, MUST still tick. A baseline that does not parse MUST be ignored rather than trusted (ADR-171 D7).
- **EDGE-PERF-04:** Mounting `useAttentionStream` while `document.visibilityState === "hidden"` opens 0 sockets; hiding an active tab closes its `EventSource` and cancels reconnect timers without incrementing backoff while deferring `AttentionLiveRefresh` `router.refresh()`; returning to `"visible"` reconnects with the last ADR-171 D7 cursor and counters (`decisions`, `updates`, `reviews`, `reviewVersion`), triggers K13 `reviewResync` when a review is watched, and flushes any deferred refresh (Implemented).

## Linked artifacts

- [ADR-169 — two canonical attention counters](../decisions.md#adr-169-two-canonical-attention-counters-decisions-and-updates)
- [ADR-171 — user-scoped attention SSE stream](../decisions.md#adr-171-user-scoped-attention-sse-stream)
- [ADR-189 — addressed task clarification before execution](../decisions.md#adr-189-addressed-task-clarification-before-execution) (Designed — the fifth population)
- [Task clarifications](task-clarifications.md) (Designed)
- [M51 requirement traceability](m51-traceability.md)
- [Social board — inbox, mentions, subscriptions](social-board.md)
- [HITL](hitl.md)
- [Domain events](domain-events.md)
- [Screen reference — `/activity`](../screens/activity.md)

## Operational agents

Operational Failed/Crashed Runs and exhausted cleanup add per-reader revision-bound decisions. Acknowledgement changes only the reader queue. Cleanup state and acknowledgement emit transactional pointer events; equal counts with different decision IDs invalidate the live view. Notification delivery retains its count-delta policy. See [operational lifecycle](operational-agent-lifecycle.md).

## Designed extension

The [agent activity and qualification contract](agent-incidents.md) defines the accepted follow-up; current behavior above remains Implemented until its owning phase is qualified.
