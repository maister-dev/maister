# Outbound execution-host delivery

**Status:** Implemented for the paths exercised in the [Stage D matrix](execution-host-stage-d-traceability.md). The remaining scenarios are Designed under [ADR-238](../decisions/adr-238.md) and require separate qualification.

## Purpose

Enrolled supervisors use an authenticated outbound channel to the Web instance. WSS and HTTPS long polling share an operation vocabulary and the durable recovery contract.

The [native onboarding contract](execution-host-onboarding.md) specifies local lease observations and scoped runner checks. Both WSS and HTTPS polling negotiate `checkProjectRunner` together with `project.runner.smoke-check.v1`. The gateway reconstructs the descriptor from a scoped relay reference and validates the returned runner, profile digest and safe fields. A local refusal completes the individual relay and never stores the unfiltered reply. `workspace.protected-inputs.v1` is independent and conveys support for protected inputs without embedding the host platform in placement.

## Domain entities

PostgreSQL owns delivery session, generation, gateway, expiry, consumer claim and canonical ingest cursor. SQLite owns boot-independent host/store identity, command receipts, local event acknowledgement and runtime objects. Attempts, sessions and bounded transfer tickets are short-lived and scoped. [Consolidated ERD](../db/erd.dbml)

## State machine

A compatible offer can activate a reconciling lease. An activated lease publishes eligibility once continuity and readiness are proved. A handover fences the old generation in the same transaction that activates its successor. Authenticated incompatibility remains an observation without a delivery lease.

Migration [0463](../../web/lib/db/migrations/0463_stage_d_session_offers.sql) persists a 30-second offer per host and mode. The offer binds the enrolled store, proof scope, hello digest and negotiated wire version. Fresh proof for the original attempt recovers the same offer while it remains valid. The latest authenticated observation is retained while the host has no live lease. Active delivery keeps its authoritative observation.

Migration [0465](../../web/lib/db/migrations/0465_stage_d_wss_attachment_fence.sql) binds a WSS offer to the gateway that accepted the socket. Signed activation claims the host's delivery row and records the negotiated version with its generation. A competing socket receives a duplicate-host refusal. A signed retry recovers the original live lease even if another gateway has since attached a candidate.

The current WSS and HTTPS-poll profiles negotiate health, capabilities, diagnostics, command-receipt reads, workspace preparation and retained reads, event replay/acknowledgement, session creation, prompt admission, ACP permission input, prompt cancellation, and (under [remote project channel parity](remote-project-channel-parity.md)) `sendWorkspaceGitCommand`, `sendRetainedWorkspaceCommand`, `steer`, `prepareMcp`, and non-Run project operations. Web checks the lease before dispatch and again before returning a reply. Administrative reads require a current global administrator session. A receipt lookup requires a previously attempted command owned by the enrolled host. Session commands require a delivering command with the current assignment and epoch recorded in the command ledger. Prompt, permission input and cancellation also require the recorded session. Session creation and prompt delivery reconstruct the original envelope from the validated request snapshot. The workload resolves the workspace handle for session creation. Prompt acceptance must identify the original command. ACP permission delivery reconstructs the recorded selection and preserves the workload’s replay indication. The connector dispatches these operations to fixed workload routes on the private Unix socket. A lost control reply leaves the original command available for receipt reconciliation. Inventory reports missing Run operations whenever a narrower or downlevel peer omits workspace preparation, event acknowledgement or retained reads from its negotiated profile.

Migration [0466](../../web/lib/db/migrations/0466_stage_d_read_relay.sql) adds short-lived relay requests for Web replicas that do not own a WSS socket. Only the current socket owner claims a request. A session command relay carries the operation and durable command ID. The socket owner independently loads and validates the ledger record. PostgreSQL sends wake hints by gateway ID, and Web rechecks the session and generation before returning a result. The requesting replica removes the request after it finishes. Expired relay rows are reclaimed separately from command receipts and event cursors.

The socket owner also starts the existing canonical event consumer when both WSS event operations are negotiated. It reads one bounded SQLite page from the private workload socket at a time. An empty read waits up to two seconds for an outbox append. Event pages bypass the replica relay. PostgreSQL checks the active lease before committing a batch and before recording the host's confirmation. Only the live consumer can send the committed contiguous watermark. If its reply is lost, the next pass resends that watermark from PostgreSQL. The host applies it idempotently. The event reply has room for one full-size outbox page plus framing overhead.

WSS supports addressed workspace preparation and versioned workspace receipts. The gateway reconstructs the prepare request from the existing assignment and command ledger. The connector supplies the verified workload identity on the private addressed request and checks that the acceptance points to the original command receipt.

The Web workspace reader uses the original owner's active lease for retained status and Git diff requests. The socket owner requires the recorded workspace generation and checks it again before returning a successful response. The host seals the diff as an opaque object. Web verifies its bytes through the negotiated data lane before returning the diff.

The HTTPS profile can activate after three Upgrade-only refusals, resets or timeouts and a fresh same-origin signed HTTPS offer. An untyped gateway 502, 503 or 504 can be an Upgrade-only refusal. A typed service refusal retains its reason. Rejected credentials, incompatible versions and certificate errors stop the attempt. WSS closes its own socket after two authenticated heartbeat intervals plus a small scheduling allowance without a gateway ping. The signed reconnect can hand over the same assignment before the old lease expires. A healthy poll session uses persisted cooldown and requires two successful WSS probes at least 30 seconds apart before promotion. Migration [0467](../../web/lib/db/migrations/0467_stage_d_delivery_nonces.sql) records single-use request proofs. Each session retains at most 4,096 live proofs across receive, event, reply and heartbeat traffic. Proof timestamps must be within 30 seconds of database time. One nonce owns the held receive, and an authenticated replacement can supersede it after a network interruption. Replies and heartbeat requests run independently of the receive.

## Process flows

**Implemented under [ADR-253](../decisions/adr-253.md) (`EDGE-ISO-16`; installed-service qualification remains `Planned`).** Intersect the optional `execution.isolation.v1` capability and each operation independently. Require an active authenticated lease for protected WSS and HTTPS poll dispatch. A poll acknowledgement never proves application. See the [transport and receipt profile](../api/execution-isolation.schema.yaml).

[Personal browser enrollment](execution-host-browser-authorization.md) and invitation enrollment establish the same connector credential. Each uses the existing signed channel challenge to request a fresh lease after enrollment or restart.

The live host prefers WSS and can switch to HTTPS after authenticated same-origin negotiation establishes an upgrade-only refusal. It keeps one receive outstanding during execution. Both modes prioritize cancellation, human input and receipts over bulk traffic. A reconnect first reconciles the committed command ID and payload digest, then resumes events and acknowledges contiguous progress. Byte ranges use a bounded data lane under the applicable authorization and integrity contract.

Prompt dispatch preserves the v2 immutable request and exact session target through the private workload socket. Native receipts and canonical prompt events carry the same request digest. The `checkpointSession` operation routes the committed checkpoint command through that socket on either mode. Web validates the session ID and monotonic receipt before exposing a Flow question. A downlevel channel that omits this operation can accept CLI-only Flows. Project Runs with ACP actions or sessions wait for a capable lease.

An answered Flow question rejoins the checkpoint's original host. The scheduler and answer claim validate the active lease and its required operations before minting the next assignment epoch. Prompt completion reads its private manifest and response by the immutable references in the command evidence. The same bounded transfer validates their length, generation and digest on both transports. Browser object and artifact reads continue to require a catalogued object and the applicable Run access.

### Wire and retry rules

Use the [HTTPS contract](../api/execution-host-channel.openapi.yaml) and [WSS frames](../api/async/execution-host-channel.asyncapi.yaml) under the single HTTPS origin on port 443. The [operation inventory](../../runtime/execution-host-operations.json) names every direct transport method, its authority, owner, direction, effective profile, request deadline and allowed outcome on interruption. Only `writeSharedMedia` and Stand operations remain `directOnly` (`getWorkspaceChangeSummary`, `getWorkspaceFileMedia`, and `captureWorkspaceAttachment` now run over outbound W/H; see [remote project channel parity](remote-project-channel-parity.md)). Use the existing operation-specific body and response validation before dispatch or durable ingestion, then apply the outer [channel schema](../../runtime/execution-host-channel.schema.json). The wire argument array carries only serializable operation arguments in transport order. Local call options, abort signals, streams, callbacks and byte bodies are excluded. The adapter supplies local cancellation and binds an independent, digest-checked byte range to a ticket. Unknown names, unexpected direction and unavailable operations fail before the effect handler.

Web sends `command` frames, separate `transfer` offers, and (when `delivery.object-upload.multi-window.v2` is negotiated) `window_offer` control frames. The supervisor sends correlated `reply` frames and `window_ack` control frames. Event pages are `streamRuntimeEvents` replies, and ACK confirmations are `acknowledgeRuntimeEvents` replies. There are no standalone event, refusal or heartbeat messages. HTTP uses an empty authenticated send or a receive to renew the lease. WSS uses WebSocket ping/pong. The control Upgrade requires `maister.execution-host.v1` and the unexpired `eho1` offer bearer. The separate object data socket uses its own subprotocol and signed transfer ticket.

The connector proves machine identity with a short-lived Ed25519 proof bound to the instance, credential generation, request method and path, action, nonce and exact request-body digest. Web records nonce use before mutating. A retry uses fresh proof and the same durable attempt identifier. Activation and handover also bind the expected lease, chosen mode, ephemeral successor key and applicable socket attachment. The candidate key proves an idempotent recovery of the same activation after a lost response. Web increments the lease generation only for a new activation. Web uses database time for the 15-second lease, renewed every 5 seconds. A probe authenticates and negotiates while leaving the existing lease untouched.

Limit a hello to 32 KiB, a control message to 1 MiB, a held receive response to 32 messages, and a host send batch to 64 messages with a 2 MiB cap per HTTP body or receive response. Admission uses the intersection of negotiated wire version, supported capabilities and active mode. The minimum project profile includes host and runner checks, workspace preparation and reads, the supported session lifecycle, HITL, cancellation, byte ranges, receipts and outbox replay/ACK. Recovery can issue reads, cancellation and HITL during reconciliation. On both modes a bounded transfer of at most 8 MiB per range uses independent buffering and request concurrency. The TLS proxy keeps the next receive deliverable while a range is in progress.

The connector reads a versioned profile from the private workload Unix socket at every connection. The response attests the workload boot and store, software build where present, backend identity/version, supported connector/workload wire versions and actual workload operations. The connector checks that it describes the enrolled store and currently observed boot, then offers only common operations. The software release and build displayed for the supervisor describe the connector. The execution backend comes from the workload profile. A profile HTTP 404 from an earlier identity-compatible workload permits diagnostics only through the new connector, with backend unreported. A matched earlier connector/workload pair keeps its own negotiated wire-v1 contract. Socket errors and invalid profile responses fail instead of conferring any operation.

Connectors advertise `delivery.https-poll.ledger.v1` to negotiate ledger
commands on HTTPS. Older connectors can still negotiate health, capabilities
and diagnostics on that mode. Both transports reconstruct command arguments
from the original ledger row. HTTPS connections post correlated replies
independently of their outstanding receive.
The connector uses distinct HTTPS connection pools for the held receive and
for control replies. Bounded object transfers use a separate data client.

The additional `delivery.https-poll.events.v1` capability enables outbox pages
and cumulative ACKs. The consumer resumes at the persisted contiguous cursor.
Each relayed ACK checks the current consumer claim and committed watermark
before dispatch and again before accepting the correlated confirmation.

`delivery.https-poll.object-read.v1` enables retained object reads over HTTPS.
The connector receives a command and a short-lived transfer offer together and
streams the selected range on a separate PUT. The active delivery key signs
the range and integrity headers. Web verifies the bytes before serving them,
using migration `0468` to hold at most 8 MiB per transfer for the requesting
replica. Web permits two live ranges per host and eight per installation.

`delivery.https-poll.object-upload.v1` enables supervisor input downloads on
the same lane. Migration `0469` extends the short-lived window to a staged
input. The connector signs GET against the exact range and strong ETag. Web
rechecks the original declaration and marks the ticket served before returning
bytes. The native upload retains its command ID and assignment. The connector
checks the streamed byte count and digest against the signed offer before
completing the private upload. If the HTTPS response includes a Content-Length
header it must match the offer.

**Multi-window object upload v2 and capability refresh (Implemented — [ADR-245](../decisions/adr-245.md)):**
Negotiating `delivery.object-upload.multi-window.v2` (paired with `multiWindowUploadV2` under `capabilities.profile.v2`) lifts the outbound upload ceiling to 25 MiB (`26_214_400` bytes) while keeping every stored relay window and transfer ticket at or below 8 MiB (`8_388_608` bytes). Migration `0506_stage_d_multi_window_relay` tracks per-attempt window state (`single`, `awaiting_producer`, `window_ready`, `window_claimed`, `awaiting_final_reply`) and `window_expires_at` on `execution_host_read_relays`, enforces active-slot counts strictly over `state IN ('queued', 'running')`, and bounds per-host live transfers to 2 (8 installation-wide); migration `0523_scratch_input_writer_guards` adds partial unique index `execution_host_read_relays_mw_transfer_uq` for `eot2.` lookups and tightens `execution_host_read_relays_transfer_ck` (including clearing `transfer_bytes`/`window_length`/`window_sha256` on terminal `done`/`failed` rows). Control channels carry non-fatal `window_offer` and `window_ack` frames keyed by `(correlationId, attemptId, windowIndex, offset)`; a single transfer error emits a typed reply and tears down only that upload coroutine (never closing the WSS control socket with `1011` or aborting the HTTPS poll loop). One outbound v2 attempt has a fixed 120 s total budget, 20 s per window, at most 15 s single-use signed ticket validity (`eob2.<transferId>.<86-char-base64url-sig>` on WSS data upgrade, `eot2.<86-char-base64url-sig>` on HTTPS `GET`, bounded by remaining window/attempt time), and up to 20 s for final reply within the original deadline. `GET /api/execution-host/v1/transfers/{id}` sets RFC 9530 `Content-Digest` to the window SHA-256 and `Repr-Digest`/`ETag` to the full-object SHA-256, and serves `sizeBytes === 0` with HTTP `Range` and `Content-Range` headers omitted and HTTP `200` (never `Range: null`; JSON `null` fills the signed `eot2` range slot). Verified advancing `window_ack` updates `execution_commands.updated_at` under the active delivery lease, assignment, and attempt fence so >60 s uploads survive recovery sweeps without poisoning receipts on mid-stream abort. Separately, `capabilities.profile.v2` gates `hostKey`, `bootId`, `storeId`, `multiWindowUploadV2`, and `workspaceFileRefV1` (with `hostKey`, `bootId`, and `storeId` coupled and required together whenever any profile-2 field appears). Outbound capability refresh runs whenever `effectiveOperations` includes `"capabilities"` independently of `applyProjectBinding`, acquiring locks in canonical order (`takeSchedulerLock` → `users FOR SHARE` when owned → `execution_host_enrollments FOR UPDATE` → `execution_host_delivery FOR SHARE` → `execution_hosts FOR UPDATE`) and committing under `declareStageDHostRegistryWriter` only when `hostId`, `storeId`, `bootId`, `observationId` (non-null), `credentialGeneration`, `deliveryGeneration`, `sessionId`, `mode`, and `effectiveProfileDigest` all still match. See [Scratch input delivery](scratch-input-delivery.md).

A live handover signs the expected generation and replacement offer with the
previous delivery key. The new lease starts reconciling, while the old receive
and reply paths lose authority. The successor key can read the committed
activation if both POST replies are lost. Web compares the private store's
signed stream frontier with its last committed and confirmed cursors. A
regressed frontier permits diagnostics and scoped receipt reads while it
withholds work and preserves the owner's slot. A matching frontier covers only
observed events. A command can have taken effect before producing one.
Upgrade Web before installing supervisors that send the optional frontier in
their hello. Older supervisor pairs continue using the frozen wire-v1 profile
and the same receipt rule.

After uncertain delivery, Web requires a matching retained receipt or positive
evidence of refusal before transmission. A 404 from the authenticated owner
alone leaves the original command in reconciliation with its assignment and
debit. Web can still fold independently retained evidence. The permanent-loss
procedure handles unresolved evidence when the original store cannot be
restored.

A Flow with an ACP action or gate requires the session checkpoint operation in
its active profile. Placement checks the compiled, accepted revision, including
gates on otherwise CLI-only nodes. A host missing this operation can still
run an eligible CLI-only Flow. If a bound Flow's question checkpoint reaches a
profile without checkpoints, Web records `waiting_for_transport_capability`
on the queued command. The same assignment retains its slot, and question
reconciliation retries the original checkpoint ID on a capable generation.

| Observation | Response and retry |
|---|---|
| Invalid shape or exceeded size | `400 invalid_frame` or `413 message_too_large`. Fix the request. No effect is accepted. |
| Invalid proof, wrong instance or withdrawn authority | `401 invalid_host_proof`, `403 instance_mismatch`, `403 host_revoked` or `403 resource_forbidden`. TLS validation fails at the connector. These do not activate a fallback lease. |
| Stale fence, duplicate receive or different content | `409 stale_generation`, `409 receive_already_held`, `409 attempt_digest_conflict` or `409 command_digest_conflict`. Recover current lease ownership or reject the new content. |
| Host refused authenticated negotiation | `426 incompatible_wire_version` or `426 required_profile_unsupported`. The authenticated response includes supported versions and produces an inventory observation. |
| Flow control or shutdown | `429 channel_overloaded` or `503 gateway_draining` with Retry-After. Confirm ownership and preserve the original receipt or replay cursor on retry. |
| Host reply was lost after delivery | Reconcile the original command and digest with its owner. A byte or HTTP acknowledgement alone cannot authorize another effect. |
| Upgrade refused by proxy | Retry within the bounded negotiation budget. Use polling only after a fresh same-origin authenticated offer confirms a compatible profile. Record the observed status and return to WSS through two successful cooled probes. |

## Expectations

- **HCH-01:** WSS and authenticated HTTPS use the same command types, scopes, receipts and one generation-fenced delivery lease across Web replicas. D-C/E.
- **HCH-02:** Require durable domain application and matching host evidence before retiring the receipt. After host acceptance, a lost reply leaves the command pending reconciliation. Recover the original owner, command ID, payload digest and receipt across sleep or Web restart. Stable replay yields one execution and result. D-C.
- **HCH-03:** Commit the contiguous PG cursor, deliver its absolute ACK, commit it in SQLite, then advance PG lastAckConfirmedSequence only on a matching host confirmation. D-C/E.
- **HCH-04:** On both modes, scoped Git/object ranges have byte, concurrency and time limits. Under throttled transfer, human input and a separate cancellation reach durable host acceptance within the §2a control budget. Observe the actual child responding or retiring and record the separate completion time. D-C/E.
- **HCH-05:** Unsupported required operations exclude new Runs on that mode. A bound Run waiting for an optional operation retains its owner/debit and completes the operation on the next capable channel or follows its original deadline. D-E.

## Edge cases

- **EDGE-HCH-01:** An eligible connector switches modes after blocked Upgrade. Bad TLS, failed authentication and incompatible protocol produce distinct refusals. Late responses and duplicate connections cannot send commands. D-D/E.
- **EDGE-HCH-03:** Lose a confirmed ACK reply and resend the same watermark on either mode. A stale consumer, ahead watermark, wrong stream or old generation cannot advance the confirmed cursor. D-C/E.
- **EDGE-HCH-02:** Rotate a credential during accepted work, then revoke while a read is open. Fence the old generation, stop further disclosure and retain original receipts and slot ownership for authorized reconciliation. D-D.
- **EDGE-HCH-05:** Both wire contracts accept the codec's object commands, separate transfer offers and correlated event acknowledgements. Refuse frames travelling in the wrong direction and operations absent from the connector or workload profile. D-C/E.

## Linked artifacts

- [Host command ownership](execution-hosts.md)
- [Event ledger](execution-event-plane.md)
- [Object integrity](execution-runtime-objects.md)
- [Existing direct supervisor API](../api/supervisor.openapi.yaml)
- [Stage D traceability](execution-host-stage-d-traceability.md)
- [Scratch input delivery](scratch-input-delivery.md) and [ADR-245](../decisions/adr-245.md)
