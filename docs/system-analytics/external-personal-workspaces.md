# Personal Scratch, Spaces and initiatives

**Status:** Private Scratch discovery, text and verified file launch, messaging, reconnect, controls, replacement-host recovery and reviewed handoff are implemented, along with Space management and scoped Product discussions. Initiative progress, direct draft edits, reviewed publication and criterion decisions are implemented. M3, M4, M5 in the [external operations contract](external-operations.md).

## Purpose

Operate an author-owned Scratch Run or a shared Space through a personal credential. Project membership and Space roles protect different actions.

## Domain entities

[Run identities](../db/runs-domain.md) retain author and attempt. [Space records](../db/spaces-domain.md) retain enrollment, context, proposal head, agreement and review basis.

## State machine

The state diagram below models the visibility, selection, preview confirmation, and recording lifecycle shared by personal Scratch, Space, and initiative writes.

```mermaid
stateDiagram-v2
    [*] --> Visible
    Visible --> Selected
    Selected --> Confirmed
    Confirmed --> Recorded
    Visible --> Refused
    Recorded --> [*]
    Refused --> [*]
```

## Process flows

The flow below illustrates how visible scope reads lead to audience selection, impact preview, locked authority checks, and receipt emission.

```mermaid
flowchart LR
    A["Read visible scope"] --> B["Select action and audience"] --> C["Preview exact changes"] --> D["Check authority and revisions"] --> E["Return authorized effect"]
```

Re-read after a changed head, generation or attempt. Use the native Web handoff for protected decisions. Resume only from an authorized cursor.

### Private Scratch

A personal token with `scratch:read` and live project access can discover candidate runners and read its owner's project Scratch Runs. Dialogs sealed by a personal memory read remain in Web. Recheck the current knowledge source graph for every other dialog. Vault-dependent reads require the exact `agent_memory:read` grant. List cursors expire after 15 minutes. Restart pagination on a changed snapshot. Options report preliminary eligibility, and launch repeats admission on the selected host.

`scratch:start` plus launch permission accepts a runner, up to 60,000 characters of text and up to 10 optional sealed `inputIds` (up to 100 MiB total) on the project main branch. Reuse the exact request and `Idempotency-Key` on retry. The allocation transaction stores the Run locator, native SID `launchRequestId`, consumed draft state and audit while keeping ordinary root `launchKey` null so ordinary roots cannot issue Product publication credentials. HTTP 202 confirms allocation even if later session creation or upload publication fails; SID recovery continues from staged bytes. Read `scratch_get` to distinguish a running dialog from a crash. Local packages and launch overrides remain unavailable here.

To attach files, reserve a draft with `scratch_input_reserve` (`POST /api/v1/ext/projects/{slug}/scratch-runs/inputs`, using `scratch:start` for launch or `scratch:message` with `runId` for an existing Run), transfer raw bytes exclusively over authenticated HTTP (`PUT .../inputs/{uploadId}/content` with `application/octet-stream`), and inspect readiness with `scratch_input_status`. Drafts expire after 15 minutes and are bound strictly to their author, credential, project and optional Run. Reservation checks the selected placement's negotiated `data_plane_media` and `multiWindowUploadV2` capabilities (up to 25 MiB per file on direct/multi-window hosts, 8 MiB on single-window outbound hosts, and explicit refusal on unsupported placements). Replacement-host and epoch recovery delegate to SID `publishScratchTurnInputCaptureById` and `rebindScratchTurnUploadsForEpoch`, fencing superseded hosts/epochs and verifying SHA-256 readback on the assigned recipient.

Use the latest `turnId` for `scratch_send` with optional sealed `inputIds` bound to that Run. Use a new `clientMessageId` for each message and pass that same value as the operation key. The server maps the message to one integration-qualified native SID `requestId` (mutually exclusive with `viaOperationId`), checks the current turn under the Scratch lock after resolving exact retries, and consumes draft bytes atomically with the committed turn. A 202 receipt identifies one committed message. Read its delivery outcome through `operation_get`. Only native command evidence advances a queued receipt to delivered. A failed or fenced prompt returns failed. An uncertain transport returns unknown until the original command settles. A refused steer reuses the same queued row.

`scratch_messages` lists user and assistant text with independent page cursors. Truncated previews cannot be selected for sharing. Assistant replies use the originating prompt command and its accepted event to identify the turn. Historical text without that evidence omits the turn ID. The owner-only view omits system prompts, injected memory, tool payloads, attachment bytes and HITL answer envelopes. A pending question points to the separately authorized HITL route. Reuse the view cursor for `scratch_wait` or as `Last-Event-ID` on the [pointer stream](../api/async/web-runs.asyncapi.yaml). Re-read messages by stable ID after a change. On cursor expiry restart from current state.

Use `scratch:control` with `scratch:read`, the observed `expectedRevision` and current `attemptId`. Interrupt cancels a live prompt. Stop parks the workbench and discard uses preserve-first removal. Both destructive commands require `confirm: true`. An uncertain command returns `unknown`. Read its operation and current Run state before acting again. Recovery requires a fresh prompt, `scratch:start`, launch and recovery authority on the approved original placement (local path-backed or prepared host-owned workspace). Branch requires `scratch:start`, launch and repository access and a retained `checkpointId` in place of the attempt ID. Only a local path-backed workbench supports external branch and discard. A branch inherits the source visibility and access restrictions.

Review `scratch_handoff_preview` with `scratch:read`, `scratch:share`, `tasks:read` and `tasks:update`. Supply a task from the same project. Copy additionally requires `comments:create`. Select up to 100 non-truncated message IDs totalling at most 60,000 characters with two newlines between excerpts. The exact output becomes a literal comment without expanding mentions or summoning agents. It survives independently of the private dialog. Link takes no selection and requires `confirmShare: true` to share the whole conversation with the project. Confirm the same input with `previewDigest` and `expiresAt` within five minutes. A changed source, task or membership requires a new review. Retry the original operation key to recover the committed effect.

### Space management

Use an explicit global personal token. Neither a wildcard nor an administrator role replaces the exact grants and Space membership. Search with `space_list` and optional `q` over Spaces and visible active projects. Continue under the same token and filters. `space_get` supplies `revision` and `scopeGeneration`. A frozen Space requires audited recovery in the Web app. Use `space_create` with `spaces:manage`. Initial projects also require `spaces:projects` and membership management in each project.

For an existing Space, call `space_impact` with `spaces:read`, the write grant, `revision`, `expectedScopeGeneration` and the precise command fields. Use the action suffix after `space_`. For changes addressed by member, reference or relation ID use `targetId` during review. Carry the digest as `impactDigest`, reuse the generation and quote the revision in `If-Match` (`ifMatch` over MCP). Use a stable `operationKey` per intent. The fingerprint binds the token and audience, including active owners. Re-read after any conflict. The operation ID resolves a stored effect subject to current authority.

Owners rename, retire or restore with `spaces:manage`, invite by email or manage roles with `spaces:members` and change enrollment with `spaces:projects` plus project `manageMembers`. Owners may withdraw an archived project. Changes to scope advance the generation. Existing tasks retain their repository ownership. `spaces:relations` permits owners to link readable references. Contributors can manage directed standalone cross-project edges with `manageTaskRelations` on both enrolled projects. Initiative-owned edges require an amendment. Web relation creation and deletion require `expectedScopeGeneration` in the JSON body and query respectively.

### Scoped Product discussions

Use `spaces:discuss` separately. `space_discussion_create` accepts a title for an unbound Product thread or a Space ID and its current generation. Preview and confirm binding while idle with the same personal token and unchanged context. Use `space_discussion_get` and `space_discussion_context` to select current projects. Send text, discussion generation and context epoch with stable `clientMessageId` and `operationKey`. A stored message confirms persistence. Read the discussion again for its active attempt or authorized proposal and use `space_discussion_history` for visible replies, newest first. Cancellation targets exactly the current attempt. The dedicated `space_librarian` retains its installed read-only scope. This API never opens the private Librarian inbox.

HTTP clients can read pointer events at `/api/v1/ext/space-discussions/{discussionId}/stream`. Use `Last-Event-ID: 0` for retained replay, then send only the returned opaque ID with the same credential. Cursors expire after 15 minutes. Refresh the authorized snapshot on reset or resync. An access change closes the stream. A heartbeat carries no event ID. Clients deduplicate on `eventId` and read text only from authorized history.

### Initiative progress

`initiative_list` and `initiative_get` require a personal token with exact `initiatives:read`. Each visible agreement includes native task keys, directed relations, criterion status, missing criteria, reviewer and current holds. Space overview includes the first 100 visible agreements with that grant. Follow the list cursor for further results. The current attempt and artifact revision must still match. A verified deployment observation older than 120 seconds cannot support a new decision. An accepted decision remains historical evidence.

Use `initiative_proposal_get` with an optional numeric revision. The author or a Space owner with `initiatives:propose` can inspect `initiative_proposal_diff` and save `initiative_proposal_edit` with the returned head, discussion generation and context epoch. The payload limit is 32,768 UTF-8 bytes. A direct revision and its protected user message commit together. Retry with the same key to recover that revision. A stale edit returns a conflict and a late assistant reply retains its own message without replacing newer work.

### Publish a reviewed agreement

Use `initiative_confirm_preview` or `initiative_amend_preview` with exact `initiatives:confirm`. Review the destination projects and every native title and statement. Supply only required publications. Use the matching `initiative_confirm` or `initiative_amend` with that selection, `previewId` and a fresh operation key. An amendment also names the draft and the current agreement revision. The five-minute proof covers the actor and credential, discussion epoch, draft and scope generation, audience, task publications and agreement. A new key cannot authorize changed text with the old proof.

After response loss repeat the original operation with identical input. Authorization is checked again. An expired preview cannot start new work. An authorized retry returns the durable confirmation, original task keys and directed relation IDs even after a later amendment. Version 1 receipts report unknown historical locators as null. Release execution remains separate.

### Evidence and review

Read `initiative_review_inputs` with `initiatives:read` to obtain the Space generation, eligible artifact revisions and review basis. Submit `initiative_evidence` with `initiatives:evidence` and the expected agreement and review generations. The named reviewer needs `initiatives:review` and repository read access to every participating project. A return requires a comment. Supply new evidence captured after that decision and read the new basis before acceptance. A release-coupled decision also requires independent installed-state verification. Evidence and review keys resolve through `operation_get`.

## Error codes and reasons

| HTTP | Code | `details.reason` | When |
| --- | --- | --- | --- |
| 400 / 408 | `CONFIG` | `upload_size_mismatch`, `upload_digest_mismatch`, `upload_timeout`, `transfer_interrupted` | Binary upload bytes disagree with reservation metadata or stream aborts/times out. |
| 403 | `UNAUTHORIZED` | `public_credential_required`, `sender_grant_revoked` | Missing exact `scratch:*`, `spaces:*`, or `initiatives:*` grant or revoked project/Space role. |
| 404 | `PRECONDITION` | — | Unknown or inaccessible Scratch Run, upload draft, Space, discussion, or initiative (checked before cursor resync). |
| 409 | `CONFLICT` / `PRECONDITION` | `upload_expired`, `upload_not_sealed`, `upload_already_consumed`, `scratch_unavailable`, `scratch_share_blocked`, `scope_generation_mismatch`, `review_basis_stale`, `external_resync_required`, `stale_revision` | Expired or unsealed draft, stale Space generation/revision, expired preview, or expired cursor. |
| 413 / 415 | `CONFIG` / `PRECONDITION` | `file_limit_exceeded`, `multi_window_upload_unsupported`, `unsupported_media_type` | Attachment count/size exceeds host or turn limits, or upload lacks `application/octet-stream`. |
| 429 | `BUDGET_EXCEEDED` | `upload_quota_exceeded` | Per-token (32) or per-user (64) active Scratch upload draft cap reached. |
| 503 | `EXECUTOR_UNAVAILABLE` | `host_unavailable`, `outbound_lease_inactive`, `external_write_paused` | Addressed execution host unavailable/disconnected or external write family drained. |

## Expectations

- **EXPW-01:** A personal start allocates one private Scratch Run under author and project admission with a null ordinary launch key.
- **EXPW-02:** Message replay and stream reconnection retain the same turn and do not dispatch a duplicate prompt.
- **EXPW-03:** Controls compare the current attempt. Branch requires a valid checkpoint and launch authority.
- **EXPW-04:** Staging and replacement recovery use the producer’s verified object generation and stable command identity.
- **EXPW-05:** Space lists, detail and overview omit hidden projects and denied counts before pagination.
- **EXPW-06:** A scoped change binds the exact audience, ETag and generation under the current Space role.
- **EXPW-07:** References require ownership. A directed relation checks both active enrollments and both project grants.
- **EXPW-08:** Discussion messages, context binding and authorized history preserve scope and attempt identity.
- **EXPW-09:** Initiative detail distinguishes agreement revision, tasks, dependencies, evidence, reviewer and release holds.
- **EXPW-10:** A direct author edit inserts its genuine source message and one proposal revision with a null turn.
- **EXPW-11:** A current preview binds publication, proposal head, audience and generation to one agreement receipt.
- **EXPW-12:** A named reviewer decides against the current review basis and eligible artifact revision only.

## Edge cases

- **EDGE-EXPW-03:** Sharing selected work requires explicit audience review. A retained copy cannot expose the private source.
- **EDGE-EXPW-04:** Replacement-host acceptance proves the assigned recipient received the original bytes exactly once.
- **EDGE-EXPW-06:** Concurrent owner loss, project withdrawal or scope change invalidates a stale mutation without leaking membership.
- **EDGE-EXPW-08:** A revoked discussion reader receives no hidden frames or cursor hints after reconnect.
- **EDGE-EXPW-11:** Current authority permits exact replay after proof expiry. Any altered publication requires fresh consent.
- **EDGE-EXPW-12:** A stale release observation places the dependent criterion on hold and emits a single authorized change.

## Linked artifacts

- [Primary tests and delivery tasks](external-api-mcp-traceability.md)
- [HTTP contract](../api/external/operations.openapi.yaml)
- [Native owner](../../web/lib/spaces/confirm.ts)
- [Related contract](space-discussions.md)
