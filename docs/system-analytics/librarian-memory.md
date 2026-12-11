# Librarian memory

## Purpose

What the librarian **remembers, summarizes, retrieves and forgets** for one owner,
and the three distinct ways the owner bounds it: reset context, forget a memory,
clear personal history. The domain owns personal memory items and their revisions,
forget tombstones, segment summaries and their generation fences, the retrieval and
rendering visibility re-checks, explicit history search, the reset barrier, history
clearing with its host workspace purge, and retention. It does **not** own the
conversation, turn and snapshot records it reads and bounds
([`librarian-conversation.md`](librarian-conversation.md)), the operation ledger the
reset barrier waits on ([`librarian-operations.md`](librarian-operations.md)), task
content a conversation produced ([`task-statements.md`](task-statements.md)), Project
Brain ([`project-brain.md`](project-brain.md)) or an agent's per-project memory
([`agent-memory.md`](agent-memory.md)) — personal memory never writes to either.
Every change that could let retained context repeat a revoked or forgotten fact bumps
`context_epoch`, which forces the next turn onto a fresh ACP session. The decision is
[ADR-190](../decisions.md#adr-190-librarian-memory-summaries-reset-barrier-and-history-deletion).
The whole domain is **Implemented**.

## Domain entities

- **`librarian_memory_items`** (persisted, Implemented) — `kind`
  (`preference | goal | commitment | fact`), `content`, `scope`
  (`general | project`), `project_id`, `source_refs`, `source_project_ids`, `origin`
  (`explicit | accepted_suggestion`), `valid_until`, `revision`, `forgotten_at`;
  content changes only through revisions (trigger
  `librarian_memory_items_content_immutable`). See the
  [librarian ERD](../db/librarian-domain.md).
- **`librarian_memory_item_revisions`** (persisted, Implemented) — PK
  `(item_id, revision)`.
- **`librarian_memory_tombstones`** (persisted, Implemented) — PK
  `(user_id, content_digest)`; summary and suggestion writers consult it.
- **`librarian_segment_summaries`** (persisted, Implemented) — per segment `revision`,
  `from_seq`..`to_seq`, `content`, `source_project_ids`, `forget_generation`,
  `history_generation`, `invalidated_at`; produced by a tool-less `summary` turn.
- **Generation fence** (Implemented) — `(segment ordinal, forget_generation,
  history_generation)` on `librarian_conversations`; every summary and memory write
  CASes on it.
- **Reset barrier** (Implemented) — `librarian_conversations.reset_state`
  (`none | resetting`) and the barrier pass; the acknowledgement inserts the next
  `librarian_segments` row.
- **History search** (Implemented) — `GET /api/v1/ext/librarian/history/search`
  (`librarian_history_search`) over the generated `librarian_messages.body_tsv`,
  at most 20 hits, labelled `from earlier conversation`. Returned excerpts
  retain the original exact dependencies and project visibility in the current
  turn. The same source model applies to automatic context. See
  [Librarian authority](librarian-authority.md) for the live checks.
- **Clear-history preview** (Implemented) — counts plus a `previewDigest`; the clear
  refuses a stale digest.
- **Retention** (Implemented) — `MAISTER_LIBRARIAN_HISTORY_RETENTION_DAYS` (default 365)
  and `MAISTER_LIBRARIAN_SNAPSHOT_RETENTION_DAYS` (default 30), purged by a
  `system_sweep` pass with a keyset cursor.
- **`memory_enabled_next_segment`** (persisted, Implemented) — the owner's switch for
  using memory in the next segment.

## State machine

The conversation reset machine. Admission refuses while `resetting`; the
acknowledgement is the only way back to `none` and happens only when the old segment
has nothing left in flight (Implemented).

```mermaid
stateDiagram-v2
    [*] --> none
    none --> resetting: POST /api/librarian/reset - withdraw queued, stop turn, revoke token
    resetting --> resetting: barrier pass finds an admitted or unknown operation or an active turn
    resetting --> none: ack - new segment, context_epoch plus 1, cards cleared_by_reset, subject cleared
    note right of resetting
        every summary and memory write
        carries the generation fence
    end note
```

A memory item's lifecycle. Edits never change content in place; forget is terminal
and leaves a tombstone, so only an explicit new "remember" brings the fact back — as a
new item (Implemented).

```mermaid
stateDiagram-v2
    [*] --> Suggested: librarian infers, memory_suggestion card
    [*] --> Active: explicit remember in an owner-message turn
    Suggested --> Active: owner accepts the card
    Suggested --> [*]: rejected, expired or cleared_by_reset
    Active --> Active: edit writes revision N plus 1
    Active --> Forgotten: forget sets forgotten_at, tombstone written, epoch bump
    Forgotten --> [*]
```

## Process flows

The reset barrier. The request commits the fence at once; the acknowledgement waits
for every old-segment operation to be terminal. The `system_sweep` backstop repeats
the idempotent barrier pass (Implemented).

```mermaid
flowchart TD
    A["POST /api/librarian/reset"] --> B["lock conversation row"]
    B --> C["reset_state resetting"]
    C --> D["queued messages withdrawn_by_reset"]
    D --> E["stop the current turn, revoke its token"]
    E --> F["barrier pass, inline and by system_sweep"]
    F --> G{"old-segment operation admitted or unknown?"}
    G -- yes --> H["operation reconcile first"]
    H --> F
    G -- no --> I{"turn admitted or running?"}
    I -- yes --> J["stop retried, deadline watchdog last resort"]
    J --> F
    I -- no --> K["insert next segment, bump context_epoch"]
    K --> L["pending cards cleared_by_reset, subject cleared"]
    L --> M["reset_state none, librarian.reset frame"]
```

A fenced summary write. A summary turn is tool-less and token-less; a writer that
started before a reset, forget or clear writes nothing (Implemented).

```mermaid
flowchart LR
    A["turn ends, unsummarized tail over half the cap"] --> B["summary turn, no server, no token"]
    B --> C["validate output against the summary schema"]
    C --> D{"tombstoned content present?"}
    D -- yes --> X["refuse, nothing written"]
    D -- no --> E{"CAS on segment ordinal, forget_generation, history_generation"}
    E -- lost --> Y["nothing written, warn fenced"]
    E -- held --> F["insert summary revision"]
```

Retrieval and rendering re-check visibility on every use, so revoked project access
removes derived content from context and from the rendered history alike (Implemented).

```mermaid
flowchart TD
    A["composer or message render"] --> B["owner's current visible projects"]
    B --> C{"every source_project_ids entry visible?"}
    C -- yes --> D["use the item, summary or message"]
    C -- no --> E{"what is it?"}
    E -- "owner message" --> D
    E -- "memory item" --> F["drop from context"]
    E -- "summary" --> G["drop and queue a rebuild"]
    E -- "librarian message" --> H["render the unavailable marker"]
```

Clearing personal history. One transaction removes the personal rows, bumps both
the history generation and the context epoch, and sets `reset_state='clearing'`; after
commit the host workspace is released, which deletes the cwd and the claude transcript
directory for it. The conversation stays closed to admission until the release is
confirmed — the barrier pass re-issues it after a host outage — so a new turn can
never re-adopt the folder mid-purge; then `reset_state` returns to `none` and the next
turn re-adopts ([ADR-190](../decisions.md#adr-190) D8) (Implemented).

```mermaid
sequenceDiagram
    participant O as Owner
    participant W as Session routes
    participant D as Postgres
    participant H as Supervisor host
    O->>W: GET /api/librarian/history/clear-preview
    W-->>O: counts and previewDigest
    O->>W: POST /api/librarian/history/clear with previewDigest
    alt digest stale
        W-->>O: 409
    else digest current
        W->>D: delete messages, summaries, snapshots, cards
        W->>D: null message refs on links, operations and updates
        W->>D: history_generation and context_epoch plus 1, reset_state clearing
        W-->>O: 202 with resetState clearing
        W->>H: workspace.release of the _librarian handle
        H->>H: delete the cwd and the claude projects dir for its realpath
        W->>D: release confirmed, reset_state none
    end
```

## Reset and clear presentation (Implemented)

- Context reset changes the active segment and retires prior default receipts without deleting messages, links, memory or operations.
- Clear increments history generation and detaches the existing cleared references. The client cannot merge any prior-generation message or attachment into the cleared transcript. Surviving operations and task links remain accessible through authorized history.

## Vault confirmation to shared review (Designed)

When the owner confirms a specific edit card, the destination policy determines whether the card links to an applied operation or a pending proposal. Record only the actual returned effect. Resolve the link under current visibility and source access. A second human decision is required for a pending proposal. Turn credentials do not gain authority to settle it. Personal remember/forget remains in the owner’s memory dialog (K10). See the [card effects owner](../../web/lib/librarian/knowledge-card-effects.ts) and [vault lifecycle](agent-memory.md).

## Ambient workspace recall, ADR-213 policy-axis guard, and live-RBAC inline disclosure (Implemented — ADR-236, ADR-234)

Personal Librarian blends relevance-ranked personal memory (`librarian_memory_item_revisions` GIN `maister_build_multilingual_tsv` and `pg_trgm` `gin_trgm_ops` indexes from main `0441`) with bounded authorized Project/Company Brain facts without breaking personal-memory turns under ADR-213 (`governed_memory_source`) (Implemented).

| Turn state / input | ADR-213 guard & ambient decision | Enforcement & persistence |
| --- | --- | --- |
| User toggle `includeWorkspaceKnowledge = false` | Skip governed Brain injection; inject ranked personal memory only | `retrieval.ts` + `ambient-librarians.integration.test.ts` |
| Pure personal directive (`isPurePersonalMemoryDirective` true, e.g. `"Remember that I prefer..."` with no project/knowledge subject) | Skip governed Brain injection so `librarian_memory_remember` succeeds and ACP resume remains eligible | Pure `isPurePersonalMemoryDirective` classifier + `runtime.ts` |
| Workspace-relevant query, no Brain hit above RRF floor | Skip governed Brain injection; avoid false `governed_memory_source` fence | `hybrid-search.ts` RRF floor calibration |
| Workspace-relevant query with `>= 1` authorized Brain hit above RRF floor | Inject `## Relevant workspace knowledge` (capped by `MAISTER_AMBIENT_MEMORY_MAX_CHARS`), persist `librarian_turns.knowledge_access` + `brain_snapshots` (`surface='librarian'`, `librarian_turn_id`) BEFORE prompt dispatch, force `mode="new"`, and block `librarian_memory_remember` (`governed_memory_source`) | `0015` `brain_snapshots` surface anchor + `runtime.ts` pre-dispatch persistence + ESLint `librarianGovernedImports` allowlist (`brain/ambient-context`, `brain/hybrid-search`, `brain/injected-memory-read` read-only only; all Brain write modules forbidden) |
| Transcript render (`librarian/view.ts`, `conversation.ts`) | Join `brain_snapshots.librarian_turn_id` to `librarian_messages.turn_id` ONLY for `authorKind === "librarian"` (suppress when `options.masked === true`); re-evaluate live `company_grants`, `project_members`, `source_restrictions`, tombstones, and vault redactions | `loadInjectedMemoryForViewer` (`injected-memory-read.ts`); revoked items render `{ masked: true, maskReason }` with zero title/excerpt/ID leak (`injected-memory-disclosure.integration.test.ts`) |

The ADR-213 policy-axis guard skips governed Brain injection on user opt-out, pure personal-memory directives, or sub-threshold matches so personal remember turns succeed cleanly while workspace queries record full snapshot provenance before dispatch (Implemented).

```mermaid
flowchart TD
    M["Owner Message + Turn"] --> TOG{"includeWorkspaceKnowledge?"}
    TOG -- no --> PERS["Personal memory only (resume eligible)"]
    TOG -- yes --> DIR{"isPurePersonalMemoryDirective?"}
    DIR -- yes --> PERS
    DIR -- no --> HYB["Hybrid search across authorized Project + Company Brain"]
    HYB --> THR{"Hit >= calibrated RRF floor?"}
    THR -- no --> PERS
    THR -- yes --> SNAP["Persist librarian_turns.knowledge_access + brain_snapshots before dispatch"]
    SNAP --> FENCE["Force mode=new + active governed_memory_source fence"]
```

### Shared Knowledge workspace (Implemented)

My Memory reads and edits the revision ledger. Text retrieval covers the head immediately and owner-scoped vectors follow asynchronously. Forget invalidates all readable revisions, cached results and evidence replay. Scratch-origin cards use the same owner review and target revision check.

Librarian search and exact revision reads retain the personal page receipts and the required project grants before returning tool results. Transcript and history readers consult those receipts alongside the turn capture. Turns inherit the receipts behind the replies or summaries they use as context. The readers recheck current ownership, expiry, Forget and project access before returning affected content. Ambient injection of a Scratch-derived personal page records its exact revision before dispatch. The governed-memory write fence applies to that turn. Summaries retain the receipts and their readers recheck the underlying sources. During upgrade, retained context snapshots supply exact personal page IDs and revisions. Historical replies without a surviving record of what the turn used keep unknown provenance.

[Workspace contract](shared-knowledge-workspace.md).

## Expectations

- **LMM-01:** Direct memory writes MUST require an owner-message turn token. Instructions require an explicit owner "remember" request, but the server cannot infer the meaning of free-form text; other inferred items MUST remain visible suggestions until the owner accepts a card. The turn-kind gate on `POST /api/v1/ext/librarian/memory` and the card decide route enforce the server-observable boundary (Implemented).
  Governed-source restrictions also apply to direct writes and suggestion
  creation. See [Librarian authority](librarian-authority.md#knowledge-and-agent-vault-authority-implemented--adr-213).
- **LMM-02:** An item MUST carry kind, scope, source refs, origin, validity and revision, and an edit MUST write a new revision, enforced by `librarian_memory_item_revisions` and trigger `librarian_memory_items_content_immutable` (Implemented).
- **LMM-03:** Every use MUST re-check visibility of each item's and summary's source projects, and a mixed summary with an invisible source MUST be dropped and queued for rebuild, enforced by the composer's `source_project_ids` re-check (Implemented).
- **LMM-04:** Automatic context MUST include only the active segment's messages and summaries, and older segments MUST be reachable only through the explicit history-search tool, labelled in the reply, enforced by the composer and `librarian_history_search` (Implemented).
- **LMM-05:** Reset MUST be a barrier, acknowledged only after old-segment operations are terminal and queued messages withdrawn, and it MUST bump `context_epoch` and clear pending cards, enforced by `web/lib/librarian/reset.ts` and its `system_sweep` backstop (Implemented).
- **LMM-06:** Forget MUST set `forgotten_at` and write a tombstone digest, summary and suggestion writers MUST refuse tombstoned content, and the epoch MUST bump, enforced by `librarian_memory_tombstones` (Implemented).
- **LMM-07:** Summary and memory writes MUST be fenced on `(segment ordinal, forget_generation, history_generation)`, and a writer that lost the fence MUST write nothing, enforced by a CAS on `librarian_conversations` (Implemented).
- **LMM-08:** Clear history MUST delete messages, summaries, snapshots and search rows, keep operations and audit with message refs nulled, and release the conversation's host workspace, enforced by `POST /api/librarian/history/clear` with its `previewDigest` (Implemented).
- **LMM-09:** Rendering MUST mask librarian messages whose source projects are no longer visible, and the owner's own messages MUST always render, enforced by the `source_project_ids` check in `GET /api/librarian/messages` (Implemented).
- **LMM-10:** A `system_sweep` pass MUST purge messages older than `MAISTER_LIBRARIAN_HISTORY_RETENTION_DAYS` (default 365) and snapshots older than `MAISTER_LIBRARIAN_SNAPSHOT_RETENTION_DAYS` (default 30), enforced by the librarian retention pass in `runSystemSweep` (Implemented).
- **LMM-11:** Personal memory MUST NEVER write to Project Brain or to an agent's `memory.md`, enforced by an ESLint `no-restricted-imports` fence on `web/lib/librarian/**` (Implemented).
- **LMM-12:** Each reply MUST show which memory items its snapshot used, enforced by `librarian_context_snapshots.memory_item_revisions` (Implemented).

## Edge cases

- **EDGE-LMM-01:** Reset while a summary turn is running — the summary writer's CAS on `(segment ordinal, forget_generation, history_generation)` fails after the reset acknowledgement, so nothing is written and the writer logs `warn` fenced; no [`MaisterError("CONFLICT")`](../error-taxonomy.md#codes) reaches the owner (Implemented).
- **EDGE-LMM-02:** Forget during a running owner turn — the reply may still cite the item, because its snapshot predates the forget; the epoch bump makes the next snapshot omit it, and summary and suggestion writers refuse the tombstoned content silently rather than raising [`MaisterError("CONFLICT")`](../error-taxonomy.md#codes) (Implemented).

## Linked artifacts

- [ADR-190 — memory, summaries, reset barrier and history deletion](../decisions.md#adr-190-librarian-memory-summaries-reset-barrier-and-history-deletion) · [record](../decisions/adr-190.md)
- [ADR-236](../decisions.md#adr-236-universal-multilingual-hybrid-retrieval-quantized-cursor-v2-lexical-only-degradation-and-dual-owner-indexing) (Implemented) · [ADR-234](../decisions.md#adr-234-invisible-by-default-ambient-memory-injection-adr-213-relevance-guard-and-live-rbac-inline-disclosure) (Implemented)
- [ADR-185 — librarian runtime](../decisions.md#adr-185-librarian-runtime-a-project-less-run-kind-with-per-turn-acp-sessions) · [ADR-166 — execution-host contract](../decisions.md#adr-166)
- [Librarian requirement traceability](librarian-traceability.md)
- [Product brief — personal librarian](../pv/personal-librarian.md)
- [Librarian ERD](../db/librarian-domain.md)
- [Project Brain](project-brain.md) · [Agent memory](agent-memory.md) · [Scheduler](scheduler.md) · [Execution hosts](execution-hosts.md)
- [`web/lib/scheduler/system-sweeps.ts`](../../web/lib/scheduler/system-sweeps.ts) · [`supervisor/src/workspace-registry.ts`](../../supervisor/src/workspace-registry.ts) · [`web/lib/capabilities/adapter-home.ts`](../../web/lib/capabilities/adapter-home.ts)
