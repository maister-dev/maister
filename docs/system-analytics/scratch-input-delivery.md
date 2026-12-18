# Scratch input delivery, file capabilities, and multi-window runtime objects

**Status:** Implemented ([ADR-245](../decisions/adr-245.md)). The [traceability matrix](scratch-input-delivery-traceability.md) distinguishes implementation from release qualification.

## Purpose

Define the cross-transport contract for (1) authoritative file capability discovery across local direct (`L`), addressed direct (`D`), enrolled outbound WSS (`W`), and enrolled outbound HTTPS-only (`H`) execution hosts, (2) bounded multi-window outbound runtime-object uploads up to 25 MiB across ≤8 MiB windows plus verified streamed whole/range reads, and (3) durable, crash-safe Scratch Run launch, follow-up input delivery, host-confined workspace `file_path` references, queueing/steering, recovery, and settlement.

## Domain entities

- **Capability evidence envelope** (`execution_hosts.capabilities`, validated by the shared hand-written TypeScript parser in `runtime/structured-ask-capability.ts`): versioned direct or outbound observation carrying `evidenceVersion`, `sourceMode`, `bootId`, `storeId`, `observationId`, `deliveryGeneration`, `credentialGeneration`, `sessionId`, `mode`, `effectiveProfileDigest`, `observedAt` (bounded by `DIRECT_CAPABILITY_EVIDENCE_MAX_AGE_MS = 120_000` ms for direct hosts), and strict `structuredAskMediaVersion` / `structuredAskFileRunners` tuple.
- **Multi-window read/upload relay** (`execution_host_read_relays`, columns and base CHECK from migration `0506`, tightened CHECK and `execution_host_read_relays_mw_transfer_uq` from migration `0523`): single logical relay row carrying `attempt_id`, `window_index`, `window_offset`, `window_length`, `window_sha256`, `window_state`, and `window_expires_at` while bounding `transfer_bytes` to ≤8 MiB (`8_388_608`), indexed for `eot2.` lookups via `execution_host_read_relays_mw_transfer_uq`, and clearing `transfer_bytes`/`window_length`/`window_sha256` on terminal `done`/`failed` rows. See [Consolidated ERD](../db/erd.dbml).
- **Ordinary launch receipt & pre-create state** (`scratch_runs`, migration `0507`): `launch_request_id` / `launch_request_digest` (strictly distinct from `launch_key`, with `scratch_runs_launch_request_id_uq` and `scratch_runs_launch_request_local_pkg_uq`), plus `pre_create_stage`, `pre_create_lease_token`, `pre_create_lease_expires_at`, `pre_create_attempts`, `pre_create_next_attempt_at`, `pre_create_deadline_at`, and `pre_create_intent` (capped at 4 MiB / `4_194_304` bytes), guarded since migration `0523` by `guard_scratch_input_delivery_writer()` (`maister.scratch_input_delivery_writer = 'v1'`).
- **Scratch turn input capture, items, and transient staging** (`scratch_turn_input_captures`, `scratch_turn_input_items`, `scratch_turn_input_bytes`, migration `0507`): per-turn ordered manifest (`ordinal` 0..29), `request_id` / `request_digest` replay witness, provisional `runtime_object_id` references held against GC, and transient `bytea` staging deleted atomically after full verification.
- **Ordered Scratch attachment history** (`scratch_attachments`, migration `0507`): adds backward-compatible nullable `ordinal` and `runtime_object_id` (`ON DELETE SET NULL`), ordered deterministically via `ORDER BY ordinal ASC NULLS LAST, created_at ASC, id ASC` (both columns are internal DB state and are not emitted in the public `ScratchAttachment` API schema).
- **Host-confined workspace file reference** (`type: "workspace_file_ref"` prompt block): negotiated workspace-relative `{ type: "workspace_file_ref", relativePath, ordinal }` reference (optional `name`, `mimeType`, `description`; `additionalProperties: false`) resolved race-safely on the owning supervisor via its native confinement helper (`maister-confined-read` on Linux/macOS, `read-confined` on Windows) into a turn-bound private read-only view under `stateDirReal ?? runtimeRoot`.

## State machine

The diagram shows the durable pre-create and per-turn input publication progression for an addressed or local-upload Scratch Run from atomic launch admission through workspace readiness, input publication, explicit scheduler claim, and session creation. Legacy pre-`0507` `Pending` rows with `pre_create_stage IS NULL` are classified on recovery into `create_issued` (when an owned session/create already exists) or `blocked` (`legacy_pending_upgrade_blocked`).

```mermaid
stateDiagram-v2
    [*] --> pending_workspace: addressed launch committed (Pending)
    [*] --> pending_inputs: local launch with pending uploads
    pending_workspace --> pending_inputs: workspace & trusted setup applied (uploads present)
    pending_workspace --> ready_for_create: workspace & trusted setup applied (no uploads)
    pending_workspace --> blocked: definitive setup/probe failure (Failed/Crashed)
    pending_inputs --> ready_for_create: all uploads verified, attachments linked, bytes deleted
    pending_inputs --> blocked: deadline/integrity refusal or abandoned
    ready_for_create --> claimed_for_create: scheduler C1 scratch_create CAS
    ready_for_create --> blocked: deadline expiry, refusal, crash, or Stop
    claimed_for_create --> ready_for_create: pre_create_lease expired before create
    claimed_for_create --> create_issued: owned session.create command persisted
    claimed_for_create --> blocked: crash or Stop before create completes
    create_issued --> [*]: session bound & first prompt admitted or WaitingForUser
    blocked --> [*]: failure (Crashed) or quiesced Stop/Discard (Abandoned)
```

## Process flows

The diagram shows how an addressed Scratch launch delivers ordered uploads (using negotiated multi-window transfers up to 25 MiB) and workspace-relative `file_path` references to the owning supervisor's ACP child without leaking raw paths or blocking control traffic.

```mermaid
sequenceDiagram
    actor U as Operator
    participant W as Web Control Plane
    participant PG as PostgreSQL
    participant C as Enrolled Connector (W/H)
    participant S as Workload Supervisor
    participant A as ACP Child

    U->>W: POST /api/scratch-runs (placement, requestId, files, file_path)
    W->>PG: Commit Run, host debit, pre_create_stage, turn_input_captures/items/bytes
    W-->>U: SSE launch_progress / launch_result (req.signal detached on commit)
    W->>C: Workspace prepare & trusted setup (stageCPrepare / stageCMaterialize)
    loop Each uploaded file (1..4 windows <= 8 MiB, 120s attempt / 20s window)
        W->>C: runtime_object.upload + window_offer (non-fatal control lane)
        C->>W: GET /api/execution-host/v1/transfers/{id} (Content-Digest window, Repr-Digest full)
        C->>S: Single streaming PUT /runtime-objects/{id}/content
        C->>W: window_ack (advances execution_commands.updated_at under fence)
    end
    W->>PG: Link ordered scratch_attachments, delete scratch_turn_input_bytes, set ready_for_create
    W->>PG: Scheduler C1 claims scratch_create -> claimed_for_create
    W->>PG: Verify frozen intent and ordered manifest, commit create_issued
    W->>S: session.create + session.prompt (runtime_object + workspace_file_ref blocks)
    S->>S: Confine workspace_file_ref (O_NOFOLLOW), pin read-only turn view, verify all bytes
    S->>A: Single ordered ACP prompt (zero calls if any block fails)
```

### Delivery and acceptance boundaries

| Boundary | Required observation |
| --- | --- |
| Discovery | Direct clients request `x-maister-capability-profile: 2`. Enrolled WSS and HTTPS peers agree on `capabilities.profile.v2`. Older readers receive the strict legacy response. Whenever any profile-2 identity field or flag (`hostKey`, `bootId`, `storeId`, `multiWindowUploadV2`, `workspaceFileRefV1`) appears, all three identity fields are required together. A missing flag never authorizes an extension. |
| Outbound refresh | Refresh on an authenticated `capabilities` lease even without a project binding. Conversion, rotation, revocation and expiry invalidate stale evidence. Compare host, store, boot, observation, session, mode, credentials, delivery generation and effective profile under the registry writer lock. |
| Recipients | Host-only publication, Scratch uploads and CLI/check forms use `data_plane_media`. AI file questions require `ai_file_question` for each actual recipient, including named solo and package sessions. Recheck at placement, materialization and command admission. |
| Placement | `GET /api/scratch-runs/launch-options` requires `launchRun` (`member+`, matching `GET /api/runs/launch-options`) and returns `Cache-Control: private, no-store` without echoing raw `projectId`. Omitted selectors inherit the project policy. Auto shows the union of eligible runner choices. A pin scopes branch and runner discovery to an authorized machine. Unknown, foreign or revoked pins return the same `409 PRECONDITION` (`host_ineligible`) before health/pressure probes. |
| Transfer | Negotiate `delivery.object-upload.multi-window.v2` for sequential multi-window uploads (`eot2` on HTTPS `GET`, `eob2` on WSS data upgrade). Keep at most 2 active transfers per host and 8 per installation across both transports and all replicas. One attempt lasts at most 120 s. Each 20 s window includes its producer and acknowledgement. Tickets are single-use, expire within 15 s and never outlive their window. A zero-byte upload uses HTTP 200 with HTTP `Range` and `Content-Range` headers omitted (never `Range: null`; JSON `null` sits in the signed `eot2` range slot). |
| Publication | The original actor, live assignment and current lease authorize reservation, each staged byte read and the final link. A sealed ACK can support delivery while the catalog awaits the availability event. Only committed history is readable. Verify the captured ordinal sequence, metadata, generation, assignment, size and digest before create. |
| Reclamation | Publication deletes transient bytes in the history transaction. Refusal, quiesced Stop and expired interrupted sends retire staging and release provisional holds. Migration `0520` preserves the declaration when an abandoned, unsealed attachment is deleted (`execution_runtime_objects_pending_attachments_idx`). An expired worker cannot reschedule, discard or delete its successor's objects. |
| Launch | Commit the Run, input manifest and capacity debit together. A disconnect before commit rolls back temporary work. On the addressed branch `precondition` emits after `reserveAddressedScratch()` commits so commit rejections return HTTP JSON errors. After commit return or reopen the durable Run. A local foreground lease excludes the worker. Recovery uses the same frozen input and the same create command after issue. |
| File lifetime | SQLite v29 records the adopted directory identity. Check it again on resolution via the native confinement helper (`maister-confined-read` / `read-confined`) and validate idle paths before session creation. Pin a read-only copy in the isolated `TurnWorkspaceViewStore` (`stateDirReal ?? runtimeRoot`, spool-budgeted, released by session/workspace scope) through the consuming turn, including a steer through its parent prompt. A handle without a witness requires fresh adoption for paths. |
| Image input | Keep the opaque object ID on the wire. Only the assigned supervisor may turn a sealed Scratch upload into an ACP `image` at its original ordinal (Web restricts the `scratch-upload-` `logicalName` prefix to `runs.runKind === "scratch"` with `allowScratchUploadPrefix`, and `dialogue-attachments.ts` uses `dialogue-attachment-`). Require the session's advertised image input, matching declared and sealed PNG/JPEG types and a matching signature in the digest-verified bytes. Cap the combined base64 payload at 512 KiB per turn, including padding. Other uploads remain confined `resource_link` blocks. An integrity failure refuses the whole turn. |
| Follow-up | Empty content requires an upload or `file_path`. Notes and links alone are insufficient. Preserve `scratch-ask:` priority, sequence, ordinal and pinned skills. Rebind authorizes `run_messages.senderUserId` and accepts only proven unsent inputs on a replacement epoch; `allowCheckpointedAcceptedPrompt` on `NeedsInputIdle` requires explicit checkpoint-interruption evidence (never `succeeded`/`end_turn` or quarantined/poisoned `accepted`; requires a checkpointed assignment/incarnation and no un-folded `session.command` `completed` event) for both prompts and `scratch-ask` answers, preserving original attribution. |
| Stop | Disable Stop during an unresolved create handoff. `guard_addressed_stop_before_execution()` gates `workspace.checkpoint`, `workspace.restore`, `runtime_object.reserve`, and `runtime_object.upload` in addition to preparation and session commands. An interrupted upload requires evidence that the writer is inactive before release (including local-upload pre-create Runs). Settle a stopped Pending Run to Abandoned and release its capacity once. |
| Disclosure | Require the same Run's committed attachment for every Scratch upload; check provisional unlinked attachment concealment (`object.kind === "attachment"`) only after actor authorization. Bind the authenticated account at request entry and recheck its current status, visibility, local-package ownership, and knowledge grants while streaming originals. Keep names, paths, hashes, host URIs and prompt text out of errors and logs. |
| Qualification | A real provider result binds to the assigned host, boot, store and frozen runner. Score the file value, pixel-only fact and ACP image block independently. Match the image count to the same ACP session and exclude image tools. See the [qualification plan](../../.ai-factory/plans/feature-scratch-run-input-delivery.md). |

## Expectations

- **SID-01:** The shared hand-written TypeScript capability parser (`runtime/structured-ask-capability.ts`) accepts `structuredAskMediaVersion: 2` only with 1–20 unique, exact `adapter:model` entries, and requires coupled `hostKey`, `bootId`, and `storeId` whenever any profile-2 field is present (`capabilities_identity_incomplete`).
- **SID-02:** Outbound capability refresh can commit only for the current authenticated lease and observation (`observationId` non-null) under the canonical lock order.
- **SID-03:** Preview, admission and dispatch use the same typed evaluator (`data_plane_media` vs `ai_file_question`) for the actual consumer, enforcing `DIRECT_CAPABILITY_EVIDENCE_MAX_AGE_MS` (`120_000` ms) on direct hosts (`evidence_stale_or_missing`).
- **SID-04:** All replicas enforce the same active transfer budget (`2` per host, `8` per installation) over `state IN ('queued', 'running')` relays.
- **SID-05:** A negotiated `delivery.object-upload.multi-window.v2` upload of 0 through 26,214,400 bytes streams sequential windows of at most 8 MiB (`8_388_608` bytes) into one workload PUT per attempt under the original command ID within fixed 120 s attempt, 20 s window, 15 s ticket, and 20 s final-reply budgets.
- **SID-06:** A whole or range read up to 25 MiB verifies every ≤8 MiB window against the same generation, `ETag` and `Repr-Digest` into a bounded spool (4 concurrent slots, 128 MiB total; `503` `EXECUTOR_UNAVAILABLE` on `runtime_object_read_pressure`) before delivery.
- **SID-07:** `GET /api/scratch-runs/launch-options` requires `launchRun` (`member+`), and a launch uses only project-authorized placement and runner options revalidated at admission (uniform `409 PRECONDITION` `host_ineligible` for unknown, foreign, revoked, or out-of-scope pins) with the writer guards in migration `0523`.
- **SID-08:** One owner advances a frozen launch (`pre_create_intent` ≤ 4 MiB) from durable admission through scheduler `scratch_create` dispatch and `session.create`, including recovery after a lost acknowledgement and `addressed_stop_pending` fencing.
- **SID-09:** Publication (guarded by `maister.scratch_input_delivery_writer = 'v1'`) links the entire accepted manifest and deletes transient staging bytes atomically, or leaves the turn unpublished and retires abandoned provisional attachments (`0520`).
- **SID-10:** The owning supervisor validates all ordered resources (including `type: "workspace_file_ref"` via the native confinement helper) before any ACP prompt or steer reaches the child, refusing the entire turn with `409 PRECONDITION` `invalid_file_reference` if any item fails.
- **SID-11:** An authorized identical `requestId` replay returns the accepted operation without a second dispatch (including after host loss), while a changed canonical payload returns `409 CONFLICT` (`request_id_conflict`).
- **SID-12:** The launcher preserves the accepted Run (`Open run` / `Stop`) across disconnect and retry with `ModalSurface busy`, blocked startup banners on `Pending` failure/block, and localized allowlisted EN/RU error copy.

## Edge cases

- **EDGE-SID-01:** Invalid `MAISTER_STRUCTURED_ASK_FILE_RUNNERS` disables the tuple with a warning. A boot mismatch leaves prior evidence unchanged.
- **EDGE-SID-02:** A version-only tuple cannot qualify an AI recipient. An invalid question origin is refused before REST dispatch.
- **EDGE-SID-03:** A stalled producer loses its window without closing the control channel. Verified advancing acknowledgements keep a healthy transfer alive beyond 60 s.
- **EDGE-SID-04:** A truncated PUT leaves an accepted receipt for restart from byte zero. A complete body with the wrong digest receives terminal rejection.
- **EDGE-SID-05:** Invalid ranges return `416` (`PRECONDITION`, `details.reason: "runtime_object_range_invalid"`) with `Cache-Control: private, no-store` and `Content-Range: bytes */<sizeBytes>` after authorization. Passive preview (`view=preview`) rejects objects above 8 MiB with `413 PRECONDITION` (`preview_too_large`) before fetching content.
- **EDGE-SID-06:** Combining `launchKey` and `requestId` returns `400 CONFIG` with reason `validation_error`. Changed content or order under the same key returns `409 CONFLICT`. Ordinary retries confer no product publication rights.
- **EDGE-SID-07:** A failed Pending workspace setup or probe marks the Run Failed and the dialog Crashed, retires staging and releases its assignment. The scheduler never routes Scratch to `runFlow`.
- **EDGE-SID-08:** Reject traversal, absolute paths, ambiguous separators, Git internals, replaced roots, symlinks, hard links and non-regular files with `409 PRECONDITION` (`invalid_file_reference`) before consuming any part of a mixed turn.
- **EDGE-SID-09:** A busy host without transport-level steer support queues the message even when its adapter supports steering.
- **EDGE-SID-10:** Private Runs stay concealed from non-authors. Unlinked provisional objects remain unreadable even after abandonment or when cleanup is delayed.

## Linked artifacts

- [ADR-245](../decisions/adr-245.md) · [ADR-233](../decisions/adr-233.md) · [ADR-237](../decisions/adr-237.md) · [ADR-238](../decisions/adr-238.md) · [ADR-243](../decisions/adr-243.md)
- [Scratch input delivery traceability](scratch-input-delivery-traceability.md)
- [Implementation plan](../../.ai-factory/plans/feature-scratch-run-input-delivery.md)
- [Scratch runs](scratch-runs.md) · [Execution host channel](execution-host-channel.md) · [Execution runtime objects](execution-runtime-objects.md) · [Media questions](media-questions.md) · [Clipboard image paste](clipboard-image-paste.md) · [Execution host placement](execution-host-placement.md)
- [Web OpenAPI](../api/web.openapi.yaml) · [Web Runs AsyncAPI](../api/async/web-runs.asyncapi.yaml) · [Channel OpenAPI](../api/execution-host-channel.openapi.yaml) · [Channel AsyncAPI](../api/async/execution-host-channel.asyncapi.yaml) · [Supervisor OpenAPI](../api/supervisor.openapi.yaml)
- [Consolidated ERD](../db/erd.dbml) · [Database schema](../database-schema.md)
