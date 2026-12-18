# Space discussions

**Status:** Phase 2 Implemented (`0421`–`0422` durable discussions, idle-only bind preview/confirm, isolated `space_librarian` turns, source-gated reads, pointer-only SSE stream, and shared Product/Librarian UI); inline proposal drafts (`0423`) are gated by authoritative turn settlement ([ADR-229](../decisions/adr-229.md)). Traceable requirements and test ownership live in the [Multi-project Spaces traceability matrix](multi-project-spaces-traceability.md).

## Purpose

A Space discussion provides a durable, addressable Product conversation (`unbound | project | space`) with ordered messages, per-viewer archive and read cursors, isolated scoped Librarian turns (`space_librarian`), source-gated disclosure across selected projects, inline proposal drafts (`deliverable_only | release_coupled`), and pointer-only SSE replay without altering personal Librarian (`librarian_conversations`) privacy or legacy Run chats.

## Domain entities

- **Space discussion** (`space_discussions`, `0421`): conversation header owning `scope_kind` (`unbound | project | space`), target ID (`owner_user_id` / `project_id` / `space_id`), `scope_generation`, `context_epoch`, `last_event_seq`, and optimistic `revision`.
- **Discussion message** (`space_discussion_messages`, `0421`): immutable `(discussion_id, seq)`-ordered transcript entry with author, `scope_generation`, `visibility_refs`, and per-author `client_message_id` idempotency.
- **Viewer state** (`space_discussion_viewer_states`, `0421`): per-`(discussion_id, user_id)` personal `archived_at`, `read_through_seq`, and optimistic `revision`.
- **Bind preview and receipt** (`space_discussion_bind_previews`, `0421`): short-lived server token pinning `old_scope_generation`, target scope/audience generations, transcript watermark `seq`, and transferable message digest.
- **Scoped discussion turn** (`space_discussion_turns`, `0422`, `0428`): isolated execution owner (distinct from `librarian_turns`) snapshotting `requested_by_user_id`, `scope_generation`, `selected_project_ids`, and `run_id` (`run_kind = 'space_librarian'`). A running turn can retain a stop outcome until its exact assignment is quiescent.
- **Source disclosure set and stream event** (`space_discussion_turn_sources`, `space_discussion_events`, `0422`): full observed tool-boundary source restrictions/revisions and pointer-only SSE replay log (`discussion.changed`, `discussion.reset`).
- **Proposal draft** (`space_proposals`, `space_proposal_revisions`, `0423`): CAS-versioned structured draft (`deliverable_only | release_coupled`), criteria, proposed project tasks, and directed edges linked to its originating message.

## State machine

The discussion scope lifecycle allows an `unbound` private thread to bind once into an authorized `project` or `space` via an idle-only two-step preview/confirm fence (`A02`).

```mermaid
stateDiagram-v2
    [*] --> Unbound: createDiscussion (scope=unbound, owner_user_id)
    [*] --> ProjectBound: createDiscussion (scope=project)
    [*] --> SpaceBound: createDiscussion (scope=space)
    Unbound --> BindPreviewed: previewDiscussionBind (active turns == 0)
    BindPreviewed --> ProjectBound: confirmDiscussionBind (CAS token + idle + authz)
    BindPreviewed --> SpaceBound: confirmDiscussionBind (CAS token + idle + authz)
    BindPreviewed --> Unbound: token expired / audience or turn changed
```

The scoped Librarian turn lifecycle enforces at most one active (`queued | running`) turn per discussion and source-rechecks responses before disclosure (`A03`, `E04`).

```mermaid
stateDiagram-v2
    [*] --> Queued: appendDiscussionMessage (atomic message + queued turn)
    Queued --> Running: worker claims turn + mints space_librarian token
    Running --> Completed: canonical exit + source recheck -> write assistant message + optional proposal
    Running --> StopPending: retain stop outcome and revoke turn token
    StopPending --> StopPending: retry unconfirmed host teardown
    StopPending --> StaleScope: quiescence proved after scope drift
    StopPending --> Cancelled: quiescence proved after cancellation
    StopPending --> TimedOut: quiescence proved after deadline
    StopPending --> Failed: quiescence proved after failure or host loss
    Running --> Failed: canonical exit + result or source check failed
    Queued --> Cancelled: actor/owner stops before dispatch
```

## Process flows

[Personal token access](external-personal-workspaces.md#scoped-product-discussions) reuses the native conversation, bind preview, turn and stream owners. It projects only authorized text and token-bound event pointers.

Binding a private `unbound` discussion previews the exact transferable message set and newly admitted audience before committing under the discussion row lock (`A02`, `E03`).

```mermaid
sequenceDiagram
    participant Owner as Unbound Discussion Owner
    participant API as Bind Handler
    participant DB as PostgreSQL
    Owner->>API: POST /binding/preview (targetScopeKind, targetScopeId)
    API->>DB: Verify zero active turns + read current target audience
    API-->>Owner: 200 BindPreviewToken (oldScopeGen, audienceGen, watermarkSeq, eligibleDigest)
    Owner->>API: POST /binding/confirm (previewToken, expectedScopeGeneration)
    API->>DB: BEGIN and SELECT space_discussions FOR UPDATE
    API->>DB: Re-verify active turns == 0, matching generations, current actor rights
    API->>DB: Keep discussion_id and message_ids, mark non-transferable msgs restricted, bump scope_generation
    DB-->>API: COMMIT + emit discussion.changed
```

The stream subscribes to a shared PostgreSQL notification connection before reading its replay cursor. Commit notifications wake authorized replay or access rechecks for the affected discussion, viewer, or source project. Notification payloads stay inside the server. Idle heartbeats do not query the database. If the listener disconnects, the stream closes and the client reconnects from its durable cursor (`A03`, `E02`).

```mermaid
flowchart TD
    Send[User posts message in main or right panel] --> Lock[Lock space_discussions FOR UPDATE]
    Lock --> Active{Active turn exists?}
    Active -->|Yes| Conflict[409 CONFLICT turn_in_progress; preserve client draft]
    Active -->|No| Admit[Insert message + queued turn + discussion.changed in 1 tx]
    Admit --> Worker[Run space_librarian ACP turn with A+B subset MCP tools]
    Worker --> Recheck[Recheck actor + source grants before settlement]
    Recheck --> Emit[Commit assistant message / proposal revision + emit discussion.changed]
    Emit --> SSE[SSE sends pointer-only frame; clients refetch filtered GET /messages]
```

Cancellation while a turn is running retains the requested outcome, revokes its capability, and keeps the assignment active until the host stop is proved. The cancellation receipt can still report `running` while teardown is pending. Deadlines, scope drift, host loss, and dispatch failures use the same durable stop path. Prompt application publishes a completed reply only after canonical exit evidence and fresh host inventory agree. A create that never reached the host or was durably rejected can settle without a process exit record.

## Refusal reason taxonomy

| `details.reason` (`SDS`) | HTTP / Code | Trigger condition |
| --- | --- | --- |
| `audience_changed` | `409 CONFLICT` | Target audience generation shifted between bind `preview` and `confirm` |
| `turn_active` | `409 CONFLICT` | Bind `preview` or `confirm` attempted while a turn is `queued \| running` |
| `turn_in_progress` | `409 CONFLICT` | New message/turn submitted while another turn is already `queued \| running` |
| `stale_scope` | `409 CONFLICT` | Space or selected-project scope changed mid-turn before settlement |
| `source_access_revoked` | `403 UNAUTHORIZED` / `409 CONFLICT` | Actor or participant source grant revoked during turn execution or retry |
| `space_librarian_disabled` | `503 EXECUTOR_UNAVAILABLE` | Scoped `space_librarian` runner disabled or unavailable on admission |
| `space_librarian_daily_cap` | `429 BUDGET_EXCEEDED` | Caller exceeded the `200` daily Space Librarian turns budget |
| `proposal_revision_stale` | `409 CONFLICT` | Proposal revision update or confirm raced against a newer `space_proposals.revision` |

Scoped MCP exposes knowledge search, exact knowledge records, and repository tree and text-file reads. Project and task context is assembled from the selected projects. Repository tools require the live turn token, an actively selected project, and the actor's native `readRepoFiles` grant. The first successful read pins the registered default branch commit per project and turn. Tree reads expose at most 200 entries per page and file reads return at most 32 KiB of tracked text. The tool commits the exact project, path, revision, and disclosure digest before returning data. Knowledge reads likewise commit exact revisions and source restrictions before return. Later replies inherit earlier message restrictions. Viewers must pass every recorded source check even when the UI shows only 40 citations. Replies written before complete tool capture remain restricted.

### Discussion Structured Ask (Implemented)

The initiating turn may publish an ordered question under its frozen scope. The current respondent and source checks govern a new answer and exactly one follow-up turn. [R1 contract](structured-ask.md).


## Ambient workspace and company knowledge retrieval and inline disclosure (Implemented — ADR-236, ADR-234)

| Capability | Implemented behavior | Concrete enforcement |
| --- | --- | --- |
| Query-aware hybrid retrieval | A nonempty normalized question retrieves authorized facts across the selected projects and eligible company records under one ambient deadline. An empty normalized question skips retrieval. Search embeds the question once, caps SQL statement time and stops optional owner reads at the deadline. Prompt admission reauthorizes the retained revisions and records only facts fitted into the prompt | `ambient-librarians.integration.test.ts` ranking assertions |
| First-class request budget reservation | Reserve system prompt + `## Current Request` character budget FIRST before appending retrieved tasks, Brain context, and transcript history so tail truncation never clips the request | `source-context.ts` budget reservation + `60,000`-char overflow test |
| Four-gate company knowledge boundary | Admit Company Brain records into Space turns ONLY when `spaces.ambient_company_knowledge_enabled = true` AND the actor holds live company `knowledge:read` | (1) `0441` `space_discussion_turn_sources_kind_check` (`'company_knowledge'`) + `SPACE_DISCUSSION_SOURCE_KINDS`, (2) `visibility-refs.ts` `projectId === null` company-grant branch, (3) `spaces/knowledge-disclosure.ts`, (4) `brain/knowledge-records.ts` `spaceRead` gate |
| Snapshot provenance & inline disclosure | `scoped-turns.ts` persists `brain_snapshots` (`surface='space_discussion'`, `space_discussion_turn_id`) BEFORE prompt dispatch; `spaces/conversations.ts` attaches live-RBAC `injectedMemory` ONLY to `role === "assistant"` messages (suppressing when `restricted === true` or `restrictedOnBind && !isBindRestrictedOwner`) | `0015` `brain_snapshots` FK + CHECK, `loadInjectedMemoryForViewer` (`injected-memory-read.ts`), `transcript-memory-disclosure.integration.test.ts` |

Space Librarian context assembly reserves the current request budget first, blends query-ranked project and company records across all four disclosure gates, and attaches live-RBAC inline memory disclosure only to assistant replies (Implemented).

```mermaid
flowchart LR
    REQ["User Message + Selected Projects"] --> RES["Reserve System + ## Current Request Budget First"]
    REQ --> PRJ["Project Brain Hybrid Search (selectedProjectIds)"]
    REQ --> CMP{"ambient_company_knowledge_enabled AND live company knowledge:read?"}
    CMP -- yes --> CB["Company Brain Hybrid Search + source_kind = company_knowledge"]
    CMP -- no --> SKIP["Skip Company Brain"]
    PRJ --> MERGE["Bounded Ambient Block + brain_snapshots (space_discussion_turn_id)"]
    CB --> MERGE
    RES --> PROMPT["Dispatch space_librarian Prompt"]
    MERGE --> PROMPT
```

## Expectations

- **SDS-01:** Personal `librarian_conversations` singletons, personal memory, and legacy native Run URLs MUST remain isolated from `space_discussions` and `space_discussion_turns`.
- **SDS-02:** Binding an `unbound` discussion to `project` or `space` MUST execute via `preview` then `confirm` only while zero turns are `queued | running`, preserve `discussion_id` and all `message_id`s, and keep private-derived messages restricted from new readers.
- **SDS-03:** At most one turn per discussion MUST be `queued | running` at any instant (`space_discussion_turns_one_active_uq`); concurrent different sends MUST fail with `409 CONFLICT` (`turn_in_progress`) while preserving the caller's unsent draft.
- **SDS-04:** A `space_librarian` execution MUST use `run_kind = 'space_librarian'`, `execution_commands.owner_kind = 'space_discussion_turn'`, `create_intent.owner.variant = 'space_discussion'`, and `project_tokens.token_kind = 'space_librarian'` excluded from `guard_task_launch_token_origin.sql`, with source-recorded read-only `'space-librarian'` MCP tools. Proposal drafts travel in the assistant's structured response.
- **SDS-05:** Generic `/api/runs/{runId}/stream`, `/transcript`, `/artifacts`, and `/runtime-objects/*` endpoints MUST refuse `run_kind = 'space_librarian'` executions so raw execution logs never substitute for guarded shared transcripts.
- **SDS-06:** A scoped turn MUST snapshot `actor_user_id`, `scope_generation`, `selected_project_ids`, and `source_restrictions`, exposing only the selected authorized project subset (`A+B` out of `A+B+C`) to MCP tools and prompts. A repository read MUST recheck current authority at source capture and remain on the pinned commit for the rest of the turn.
- **SDS-07:** Message reads, proposal diffs, citations, generated titles, and next-speaker prompts MUST apply the native source-disclosure predicate (`readBoard`, `readRepoFiles`, Brain/artifact guards) per viewer before returning any text or metadata.
- **SDS-08:** Updating a proposal draft MUST use optimistic CAS on `space_proposals.revision` (`409` `proposal_revision_stale`), record its source message and diff, and never allow an informational clarification answer or stale attempt to overwrite a newer draft head.
- **SDS-09:** `GET /api/space-discussions/{discussionId}/stream` MUST emit only pointer-only `discussion.changed`, `discussion.reset`, and id-less `discussion.heartbeat` frames (`space-discussions.asyncapi.yaml`) with zero message bodies, prompts, tool outputs, or hidden project identifiers.
- **SDS-10:** Reconnecting with `Last-Event-ID` or `?lastEventId=` MUST replay strictly after the cursor, emit `discussion.reset` on expired (`> 90 days`) or scope/access shifts, and close idle streams when thread access is revoked.

## Edge cases

- **EDGE-SDS-01:** Calling `previewDiscussionBind` or `confirmDiscussionBind` while a turn is active returns `409` (`MaisterError("CONFLICT")`, `details.reason: turn_active`), and audience/generation drift between preview and confirm returns `409` (`audience_changed` or `scope_generation_mismatch`).
- **EDGE-SDS-02:** Requesting a scoped turn that references an unenrolled or unreadable repository (e.g. `excluded-repo`) refuses admission with existence-safe `404` (`MaisterError("PRECONDITION")`) before creating any turn or run.
- **EDGE-SDS-03:** Revoking a speaker's or participant's repository grant between enqueue, dispatch, MCP tool call, or output settlement fences the turn (`stale_scope` / `source_access_revoked`) and prevents unauthorized output or citations from appearing in the transcript.
- **EDGE-SDS-04:** Sending a message exceeding `20,000` characters, blank text, more than `20` project/task references, or an invalid cursor fails boundary validation with `422` (`MaisterError("CONFIG")`).
- **EDGE-SDS-05:** Opening the stream or reconnecting after retention expiry (`> 90 days`) or foreign/revoked cursor emits `discussion.reset` (never replaying another user's slice) and closes unauthorized connections with `404`/`401`.

## Linked artifacts

- [ADR-229: Shared Space scope, discussion binding, and source-gated disclosure](../decisions/adr-229.md)
- [ADR-236: Universal multilingual hybrid retrieval, quantized Cursor v2, lexical-only degradation, and dual-owner indexing](../decisions/adr-236.md) (Implemented)
- [ADR-234: Invisible-by-default ambient memory injection, ADR-213 relevance guard, and live-RBAC inline disclosure](../decisions/adr-234.md) (Implemented)
- [Multi-project Spaces analytics](multi-project-spaces.md)
- [Multi-project Spaces traceability matrix](multi-project-spaces-traceability.md)
- [Librarian authority analytics](librarian-authority.md)
- [Librarian conversation analytics](librarian-conversation.md)
- [Spaces domain ERD](../db/spaces-domain.md)
- [Web OpenAPI](../api/web.openapi.yaml)
- [Space discussions AsyncAPI](../api/async/space-discussions.asyncapi.yaml)
- [Multi-project Spaces screens](../screens/projects/multi-project-spaces.md)
- [Error taxonomy](../error-taxonomy.md)
