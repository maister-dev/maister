# Scratch input delivery, file capabilities, and multi-window runtime objects

**Status:** Implemented ([ADR-245](../decisions/adr-245.md)). Requirements are frozen below; implementation progress and primary test ownership are tracked in [Scratch input delivery traceability](scratch-input-delivery-traceability.md).

## Purpose

Define the cross-transport contract for (1) authoritative file capability discovery across local direct (`L`), addressed direct (`D`), enrolled outbound WSS (`W`), and enrolled outbound HTTPS-only (`H`) execution hosts, (2) bounded multi-window outbound runtime-object uploads up to 25 MiB across ≤8 MiB windows plus verified streamed whole/range reads, and (3) durable, crash-safe Scratch Run launch, follow-up input delivery, host-confined workspace `file_path` references, queueing/steering, recovery, and settlement.

## Domain entities

- **Capability evidence envelope** (`execution_hosts.capabilities`, validated by `runtime/structured-ask-capability.ts`): versioned direct or outbound observation carrying `evidenceVersion`, `sourceMode`, `bootId`, `storeId`, `observationId`, `deliveryGeneration`, `credentialGeneration`, `observedAt`, and strict `structuredAskMediaVersion` / `structuredAskFileRunners` tuple.
- **Multi-window read/upload relay** (`execution_host_read_relays`, migration `0506`): single logical relay row carrying `attempt_id`, `window_index`, `window_offset`, `window_length`, `window_sha256`, `window_state`, and `window_expires_at` while bounding `transfer_bytes` to ≤8 MiB (`8_388_608`). See [Consolidated ERD](../db/erd.dbml).
- **Ordinary launch receipt & pre-create state** (`scratch_runs`, migration `0507`): `launch_request_id` / `launch_request_digest` (strictly distinct from `launch_key`), plus `pre_create_stage`, `pre_create_lease_token`, `pre_create_lease_expires_at`, `pre_create_attempts`, `pre_create_next_attempt_at`, `pre_create_deadline_at`, and `pre_create_intent`.
- **Scratch turn input capture, items, and transient staging** (`scratch_turn_input_captures`, `scratch_turn_input_items`, `scratch_turn_input_bytes`, migration `0507`): per-turn ordered manifest (`ordinal` 0..29), `request_id` / `request_digest` replay witness, provisional `runtime_object_id` references held against GC, and transient `bytea` staging deleted atomically after full verification.
- **Ordered Scratch attachment history** (`scratch_attachments`, migration `0507`): adds backward-compatible nullable `ordinal` and `runtime_object_id` (`ON DELETE SET NULL`), ordered deterministically via `ORDER BY ordinal ASC NULLS LAST, created_at ASC, id ASC`.
- **Host-confined workspace file reference** (`workspace_file_ref` prompt block): negotiated workspace-relative `{ relativePath, ordinal }` reference resolved race-safely on the owning supervisor into a turn-bound private read-only view.

## State machine

The diagram shows the durable pre-create and per-turn input publication progression for an addressed Scratch Run from atomic launch admission through workspace readiness, input publication, explicit scheduler claim, and session creation.

```mermaid
stateDiagram-v2
    [*] --> pending_workspace: launch committed (Pending)
    pending_workspace --> pending_inputs: workspace & trusted setup applied (uploads present)
    pending_workspace --> ready_for_create: workspace & trusted setup applied (no uploads)
    pending_workspace --> blocked: definitive setup/probe failure (Failed/Crashed)
    pending_inputs --> ready_for_create: all uploads verified, attachments linked, bytes deleted
    pending_inputs --> blocked: deadline/integrity refusal or abandoned
    ready_for_create --> claimed_for_create: scheduler C1 scratch_create CAS
    claimed_for_create --> ready_for_create: pre_create_lease expired before create
    claimed_for_create --> create_issued: owned session.create command persisted
    create_issued --> [*]: session bound & first prompt admitted or WaitingForUser
    blocked --> [*]: operator stop/discard (Abandoned)
```

## Process flows

The diagram shows how an addressed Scratch launch or follow-up turn delivers ordered uploads (using negotiated multi-window transfers up to 25 MiB) and workspace-relative `file_path` references to the owning supervisor's ACP child without leaking raw paths or blocking control traffic.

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
    W->>PG: Scheduler C1 claims scratch_create -> create_issued
    W->>S: session.create + session.prompt (runtime_object + workspace_file_ref blocks)
    S->>S: Confine workspace_file_ref (O_NOFOLLOW), pin read-only turn view, verify all bytes
    S->>A: Single ordered ACP prompt (zero calls if any block fails)
```

## Expectations

- **SID-01:** One strict Zod schema (`runtime/structured-ask-capability.ts`) validates capability tuples (`structuredAskMediaVersion: 2` paired with 1–20 unique exact `adapter:model` entries) across supervisor, Web client, registrar, and outbound read-authority; `GET /capabilities` carries optional identity correlation (`hostKey`, `bootId`, `storeId`), degrades malformed `MAISTER_STRUCTURED_ASK_FILE_RUNNERS` fail-closed with WARN (never HTTP 500), and all supported deploy templates forward the env var strictly to the workload process.
- **SID-02:** Outbound enrollment (`wss-gateway.ts`, `https-poll.ts`, `session-lease.ts`) clears stale capability evidence on direct-to-outbound conversion, session activation, rotation, revocation, and expiry, triggers authenticated `capabilities()` refresh whenever `lease.effectiveOperations.includes("capabilities")` independently of `applyProjectBinding`, and commits under `takeSchedulerLock` + `declareStageDHostRegistryWriter` only when `hostId`, `storeId`, `bootId`, `observationId`, `credentialGeneration`, `deliveryGeneration`, `sessionId`, `mode`, and `effectiveProfileDigest` still match.
- **SID-03:** Every capability consumer routes through one typed evaluator (`web/lib/execution-host/capability-decision.ts`) that separates `data_plane_media` (`run_attachment:publish`, CLI/check Flow v2 `MAISTER_ANSWER_<alias>` bindings, Scratch plain uploads — independent of `MAISTER_STRUCTURED_ASK_FILE_RUNNERS`) from `ai_file_question` (exact `adapter:model` tuple + fresh direct or live outbound lease + native flag), keeping preview, placement filtering, and locked admission predicates identical.
- **SID-04:** Migration `0506_stage_d_multi_window_relay` extends `execution_host_read_relays` with `attempt_id`, `window_index`, `window_offset`, `window_length`, `window_sha256`, `window_state`, and `window_expires_at` while enforcing `octet_length(transfer_bytes) <= 8388608`, counting active transfer slots strictly over `state IN ('queued', 'running')`, enforcing 2 live transfers per `hostId` (8 installation-wide), applying fixed v2 attempt (120 s), window (20 s), and ticket (15 s) deadlines, and failing fast across Replica A/B crashes.
- **SID-05:** Negotiated `multiWindowUploadV2` streams 0 B through 25 MiB (`26_214_400`) uploads over sequential ≤8 MiB `window_offer`/`window_ack` frames on both WSS and HTTPS-only into one local workload PUT under one `runtime_object.upload` command ID, sets `Content-Digest` to window SHA-256 and `Repr-Digest`/`ETag` to full-object SHA-256 (`Range: null`, HTTP 200 for `sizeBytes === 0`), updates `execution_commands.updated_at` on verified advancing `window_ack` so >60 s uploads survive recovery, and preserves `CommandReceipts.phase = "accepted"` on aborted streams for restart-from-zero.
- **SID-06:** Whole-object (>8 MiB) and multi-window/open-ended `Range` reads assemble sequential verified ≤8 MiB windows pinned to `(generation, ETag, Repr-Digest)` with bounded memory/spool budgets, single-pass S3 streaming in `shared-media-locations.ts`, pre-fetch 8 MiB metadata rejection for `view=preview`, streamed `view=original`, unified `runtime_object_range_invalid` → HTTP `416`, and `ORDER BY id` sorting before `FOR UPDATE` in `assertRuntimeObjectsReferenceable`.
- **SID-07:** Migration `0507_scratch_input_delivery` adds `scratch_runs.{launch_request_id,launch_request_digest,pre_create_*}`, dedicated `scratch_turn_input_{captures,items,bytes}` tables, and `scratch_attachments.{ordinal,runtime_object_id}` preserving pre-0507 rows; Scratch launch options and placement reuse `taskLaunchPlacementSchema` with host-scoped refs/runners, commit trusted setup with null Web paths, and drive lone `Pending` project Scratch runs through workspace preparation on outbound-only installations while syncing `scratch_runs.dialog_status` on `Pending` failure.
- **SID-08:** Scheduler C1 claims `pre_create_stage = 'ready_for_create'` Scratch Runs under shared Flow-pool accounting and host capacity as a dedicated `{ kind: "scratch_create", runId }` action (never `runFlow`), recovers expired `claimed_for_create` leases, drives the first owned turn (or `WaitingForUser` for empty prompt) across L/D/W/H, emits allowlisted sanitized launch error frames without leaking raw `err.message`, and detaches `req.signal` immediately upon durable commit. Recovery verifies the retained host setup, workspace and runner before accepting a prompt and again at session admission. Missing, legacy or mismatched setup returns `409 unsafe_to_retry` without accepting the prompt. Local project recovery verifies the selected MCP profile against its recorded digest. Both paths apply current trust and overlay rules.
- **SID-09:** Launch and follow-up routes share canonical validation, post-buffer byte-length checks, `requestId` vs `launchKey` mutual exclusion, and sanitized error messages with zero raw filenames/paths/hashes; atomic launch commit persists turn input captures and transient bytes before dispatch, `input-publication.ts` reconciles outbound uploads via DB + `getCommandReceipt` (never unsupported `getRuntimeObject`), `evaluateRuntimeObjectHold` protects `scratch_turn_input_items`, and `scratch_turn_input_bytes` deletes atomically after full verification.
- **SID-10:** Negotiated `workspace_file_ref` prompt blocks resolve repository/worktree `file_path` references on the owning supervisor using race-safe `O_NOFOLLOW` confinement into a pinned turn-bound private read-only view, allowing null `worktreePath` on Web and requiring complete ordered byte verification across uploads, pasted images, and file references before issuing a single ACP prompt or steer.
- **SID-11:** Follow-up turns unify immediate, steered, and queued delivery with `requestId` replay and null-path safety, preserve `scratch-ask:` priority, `asc(sequence)`, `ORDER BY ordinal ASC NULLS LAST, created_at ASC, id ASC`, and pinned host skills on dequeue, gate `prepareBusyScratchSteer` on both adapter `steeringSupported` and transport `steer` capability, rebind proven unsent inputs on idle resume/Recover, and settle `Pending` stop/discard to `Abandoned` with once-only capacity release after positive host quiescence.
- **SID-12:** Scratch launcher, composer, and detail surfaces expose inherited/pinned/Auto placement, `Pending`/`Starting` progress, post-commit cancel transition, busy `+ Attachment` parity, `requestId` draft retry, and localized EN/RU allowlisted error copy within existing `CLIENT_NAMESPACES`; zero privacy canaries leak at any log level or response; non-Scratch media/workspace consumers preserve their existing limits; and `deploy/maister-web.nginx.conf` + mixed-version cutover/docs gates pass cleanly.

## Edge cases

- **EDGE-SID-01:** Malformed `MAISTER_STRUCTURED_ASK_FILE_RUNNERS` degrades fail-closed with WARN (never HTTP 500 on `GET /capabilities`), and a direct `/health` → `/capabilities` `bootId` mismatch or stale outbound lease rejects capability application without mutating `execution_hosts.capabilities`.
- **EDGE-SID-02:** Version-only `{ structuredAskMediaVersion: 2 }` without 1–20 valid unique `adapter:model` pairs is refused for AI file-question recipients (`ai_file_question`), while host-only `run_attachment:publish` and CLI/check-only Flow v2 `MAISTER_ANSWER_<alias>` bindings succeed under `data_plane_media`; forged `scratch-ask` origin/toolset pairs are rejected.
- **EDGE-SID-03:** A mid-transfer upload window error tears down only that upload coroutine and emits a typed reply without closing the WSS control socket (`1011`) or aborting the HTTPS poll loop, so concurrent heartbeats, cancel, and HITL stay responsive while a healthy >60 s upload completes under one attempt and a stalled window expires at `window_expires_at`.
- **EDGE-SID-04:** An aborted/truncated local workload PUT destroys the socket with error, unlinks `.partial`, and leaves `CommandReceipts` at `phase = "accepted"` so restart-from-zero under the same `commandId` succeeds, whereas a complete-length SHA-256 mismatch commits terminal `phase = "rejected"`.
- **EDGE-SID-05:** Malformed, multi-range, or out-of-bounds object reads return HTTP `416` (`runtime_object_range_invalid`) across both direct and outbound gateways (never 409), and `GET .../attachments/{id}/preview?view=preview` refuses objects >8 MiB from catalog metadata without downloading bytes.
- **EDGE-SID-06:** Combining `launchKey` and `requestId` returns `400 VALIDATION_ERROR`; `scratch_runs.launch_request_id` never triggers `product_scratch` publication capability or `guard_project_token_run_origin`; replaying a key with changed canonical content/order returns sanitized `409 CONFLICT` (`request_id_conflict` / `launch_key_conflict`).
- **EDGE-SID-07:** Closing the client HTTP connection (`req.signal.abort()`) after `persistScratchRun` commits does not crash accepted work on local or addressed launches; a `Pending` workspace setup/probe refusal updates both `runs.status = "Failed"` and `scratch_runs.dialog_status = "Crashed"`; scheduler C1 never routes a Scratch Run into `runFlow`.
- **EDGE-SID-08:** Absolute paths, `..` traversal, ambiguous separators, `.git/` internals, symlinks/reparse points, hard-link swaps, non-regular files, parent swaps on retry, or any single bad item in a mixed turn fails closed with zero ACP prompt/steer invocations and zero raw path disclosure.
- **EDGE-SID-09:** A busy follow-up on an outbound host whose adapter advertises `steeringSupported = true` queues cleanly (`delivery: "queued"`) instead of invoking unsupported outbound `steer`; stopping or discarding a `Pending` Scratch Run (`executionWorkspaceId: null`) settles to `Abandoned` (never `Review`) and releases capacity strictly once after positive quiescence.
- **EDGE-SID-10:** Synthetic privacy canaries (filename, path, prompt snippet, SHA-256, host URI) never appear in DEBUG–ERROR logs, SSE frames, RSC props, or HTTP error responses; non-author reads of private Scratch runs stay concealed (`404 run_unavailable`); and downlevel peers without `multiWindowUploadV2` or `workspace_file_ref` stay single-window and refuse incompatible >8 MiB or remote-file requests before acceptance.

## Linked artifacts

- [ADR-245](../decisions/adr-245.md) · [ADR-233](../decisions/adr-233.md) · [ADR-237](../decisions/adr-237.md) · [ADR-238](../decisions/adr-238.md) · [ADR-243](../decisions/adr-243.md)
- [Scratch input delivery traceability](scratch-input-delivery-traceability.md)
- [Implementation plan](../../.ai-factory/plans/feature-scratch-run-input-delivery.md)
- [Scratch runs](scratch-runs.md) · [Execution host channel](execution-host-channel.md) · [Execution runtime objects](execution-runtime-objects.md) · [Media questions](media-questions.md) · [Clipboard image paste](clipboard-image-paste.md) · [Execution host placement](execution-host-placement.md)
- [Web OpenAPI](../api/web.openapi.yaml) · [Web Runs AsyncAPI](../api/async/web-runs.asyncapi.yaml) · [Channel OpenAPI](../api/execution-host-channel.openapi.yaml) · [Channel AsyncAPI](../api/async/execution-host-channel.asyncapi.yaml) · [Supervisor OpenAPI](../api/supervisor.openapi.yaml)
- [Consolidated ERD](../db/erd.dbml) · [Database schema](../database-schema.md)
