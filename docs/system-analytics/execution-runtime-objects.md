# Execution runtime objects

The [Stage D extension](execution-host-channel.md) defines the outbound execution-host contract.

**Status:** Implemented host registry, reserve/upload/delete routes, manager catalog and **safe content delivery (AB-12, S3.4)**; **Implemented native intent/seal reconciliation (AB-09, S3.1)**; **Implemented host seal/read verification (AB-13)**; **Implemented manager message-integrity (AB-15, S3.3)**; **Implemented crash-gap recovery (S3.5)**; **Implemented fair retention with delivery and reference holds (AB-14, S3.6)**. Bytes remain host-owned and manager locators remain opaque.


## Purpose

See the [remote project contract](remote-project-channel-parity.md) for sealed outputs and retained capture.

Define opaque, fenced access to ACP runtime files without exposing a host path
to the web tier, browser, or manager database. The host owns private bytes and
object registry paths; the manager owns catalog metadata, authorization, and
artifact association.

Operational agent semantics are **Implemented** in the [operational lifecycle](operational-agent-lifecycle.md),
[result contract](operational-agent-results.md) and [definition contract](operational-agents.md).
They preserve this domain's existing code-delivery behavior.

An enrolled host with the WSS object-read capability sends a retained object
range on a secondary socket. Web authorizes the opaque object ID against the
Run and serves the transfer from the Web process that owns the host's delivery
lease. The socket requires a single-use ticket signed by the active attachment.
Web verifies the response and spools it before sending bytes to the caller.
The command channel stays available while the separate byte stream is active.
The socket owner can also send a whole input object in one window of up to
8 MiB. The supervisor verifies its declaration and seals it using the original
upload command and receipt. The signed ticket authorizes only the byte stream.
See the [WSS frames contract](../api/async/execution-host-channel.asyncapi.yaml).

## Domain entities

- `execution_runtime_objects` is the manager catalog of object ID, association,
  kind, metadata, retention, state, and tombstone without a path.
- Host-private object registry records canonical private path, upload intent,
  generation, sealing, and deletion state.
- `ArtifactLocator {kind:"execution-object",objectId}` associates a cataloged
  host object with an existing artifact without host/run/path data.
- **(S4.8)** Imported Stage A history enters the catalogue by a second path: the `associate` phase of `execution-data-plane:import-legacy` writes an `available` row per sealed import object, bound to the host whose key the maintenance progress body states, kind mapped from the frozen source class (`session_log`, `raw_transcript`, `cost_diagnostic`, `checkpoint`, `attachment`, `evidence`), retention class `run`, no assignment. No event is emitted for it — the import has no intent row and no epoch by design — and the cut-over proof reads the row back (`verify_catalog_*`).
- `runtime_object.available` and `runtime_object.state` are canonical catalog
  events.
- Stage A `execution_commands`, receipts, assignment ID, and epoch fence own
  reserve, upload, and delete side-effect identity.
- Capability profile JSON and instruction Markdown are distinct typed runtime
  objects; `session.create` accepts only their opaque IDs and validates each
  expected kind before deriving child environment paths.

## State machine

```mermaid
stateDiagram-v2
  [*] --> pending: reserve command
  pending --> available: matching canonical availability
  pending --> deleting: abandoned Scratch reservation with no open writer or reference
  available --> deleting: fenced delete command
  deleting --> deleted: durable host tombstone then unlink
  available --> missing: verified absent
  available --> corrupt: checksum failure
  deleted --> [*]
```

`expires_at` is deletion eligibility, not a persisted terminal state. The
manager's 60-second sweep walks due objects in `(created_at, id)` keyset order
from a durable marker (`execution_runtime_object_retention_progress`), so
protected rows at the front never starve later eligible ones; a held object
keeps its reason in `retention_hold`, and a sweep that examines fewer rows than
its page wraps to the start. The sweep considers expired `ephemeral` objects,
`run` or `delivery` objects of a `Done`/`Abandoned` run past the workspace GC
deadline (`scheduled_removal_at`, else `ended_at + MAISTER_GC_AGE_DAYS`),
`deleting` rows with no open command and [abandoned Scratch inputs](#fair-retention-implemented--s36).
Holds are evaluated inside the deletion
claim under the object row lock: required verifier evidence and artifact or
attachment references, a live/checkpointed session, an open command naming the
object, and — for `delivery` objects — unconfirmed delivery (local merge commit,
merged PR or a collected result-only result; `Done` or an open PR alone is
never confirmation). Every new reference to an object is recorded under the same
row lock and refuses a `deleting`/terminal row, so a reference cannot appear
after a destructive claim. Otherwise the sweep commits `deleting` with the fenced
delete command. The matching ACK or canonical state event establishes
`deleted`. A terminal delete refusal retains the unavailable intent and error;
it does not restore availability; a lost delete stays claimed and recovery
redelivers it (S3.5).

## Process flows

[Private turns](project-agent-conversations.md) have no shared object reader.
Historical citations may retain verified revision identifiers and hashes
after workspace cleanup. Bytes still require the recorded host, immutable
object version and current authorization. Mark unavailable content as a
limitation. Never resolve historical paths on the control plane.
The [retrospective reader](project-agent-retrospectives.md) checks the
owner, project, object kind and matching artifact hash before citing
generation metadata. This read makes no request to the original host.

```mermaid
sequenceDiagram
  participant M as Manager catalog
  participant H as Host registry
  participant A as ACP process
  M->>H: reserve opaque object ID and metadata
  M->>H: fenced streaming upload with same command ledger
  H->>H: temp write, verify digest/size, atomic rename
  H->>M: durable available event and receipt
  M->>M: project canonical available metadata into catalogue
  Note over A,H: Host-owned producer registration is B3.5
```

## Native intent and seal reconciliation (Implemented — S3.1)

`runtime-object-evidence.ts` applies upload/reserve ACKs, prompt-output receipts,
recovered object receipts, canonical availability and deletion evidence under
the same catalog object lock.
An ACK establishes matching size, SHA-256 and seal time while keeping `pending`;
only accepted canonical availability makes that object available. Commit wakes
projection, and a lost wake is covered by durable replay. Later evidence must
match both immutable identity and the established seal, even after deletion;
it cannot restore deleting, deleted, missing or corrupt bytes to availability.

Migration `0160_runtime_object_declarations` adds paired nullable
`declared_size_bytes` / `declared_sha256`. Reserve records them with the original
intent before host dispatch; a changed retry fails in the manager before another
command is issued. Backfill uses only the first exact recorded reserve request,
including its expiry. Tied earliest timestamps do not prove the original request.
A compacted/missing or ambiguous original request, or a producer allocation, leaves declarations
unknown; neither a later request nor sealed metadata invents an original promise.
The host's reserve/upload checks independently enforce the expected bytes.

Released and superseded assignments retain only their exact catalog object's
historical evidence. Session content references and overflow segments additionally
prove the original committed command and session. This exception never changes a
successor assignment or creates an object from an unsolicited event: missing or
conflicting intent produces a permanent projection failure for operator repair.
The historical-import origin remains the S4 contract below; crash-gap repair is
described under [Crash-gap recovery](#crash-gap-recovery-implemented--s35).

The real Postgres/supervisor suite `runtime-object-lifecycle.integration.test.ts`
executes both ACK/event orders, lost ACK with the same command, receipt recovery,
invalid/changed declarations, foreign ID refusal, released/superseded ownership,
seal conflicts, unsolicited objects and delete/availability replay.
`runtime-object-retention.integration.test.ts` also checks that a terminal delete
refusal preserves `deleting`. `runtime-object-declarations-migration.integration.test.ts`
executes the 0159→0160 backfill without changing established seals.

## Runtime-object lifecycle, security and integrity (Designed)

Use one reducer over immutable object identity `{objectId,generation,hostId,runId,kind,MIME,origin}` and separately sealed metadata `{sizeBytes,sha256}`. Origin is an explicit union: native command/output allocation with required assignment/epoch/session/command provenance, or authorized historical import `{importId,manifestHash,itemId}` without a fabricated active assignment. Any uniquely proven historical assignment is optional provenance. Import availability uses verified host import receipt plus deterministic `legacy_import` canonical evidence; it is not a fake native host event. The import adapter stores this proof using the existing 0131/0133 fields and import lanes/host manifest, so it works before forward schema additions. Pending rows may have null sealed fields; declared expected size/hash, when present, are immutable independent fields. Compare intent identity first, then establish sealed metadata once. Same metadata replay is idempotent; different metadata/generation conflicts without overwrite.

| State / evidence | Legal action | Refusal / recovery |
| --- | --- | --- |
| No intent | Reserve with durable command/owner intent | Unsolicited foreign object event is quarantined; never infer run/project from body. |
| Pending, upload not complete | Write exclusive private temp/chunks; persist upload progress | ACK loss queries exact object/command; retry same bytes/key. Changed declared bytes conflict. |
| Bytes sealed, event/receipt pending | Reconcile durable host seal to missing receipt/event | No duplicate file generation; manager catalog remains pending until matching canonical availability. |
| Available event before ACK | Fill sealed fields via object reducer | Valid pending identity succeeds; no impossible null-and-equal conjunction. |
| Available ACK before event | Persist matching evidence and wake reconciliation | ACK does not forge a canonical event; retry replay until event arrives. |
| Released/superseded assignment | Retain exact old intent's bytes/metadata as historical evidence | Never attach to current successor. Historical object evidence exception requires exact committed intent, not a general stale-event bypass. |
| Available, verified missing/corrupt | Host persists typed state and outbox evidence; manager projects state | No success response with stale digest. Read failure does not delete metadata or silently retry a different object. |
| Deleting | Durable delete intent/tombstone precedes unlink | New references denied under same object/generation lock; unlink/recovery retries same operation. |
| Deleted | Keep catalog and idempotency tombstone | Replayed available cannot resurrect; identical delete succeeds; read reports typed gone. |

**Seal and read:** flush/close producer writable handles; seal to a distinct private immutable inode by tmp+rename and record identity. Never label the actively appended log inode immutable; seal segments and a manifest with ordering/total length for continued logs and full prompt output. Preserve structured result transport (`MAISTER_OUTPUT_FILE`/sentinel and `node_attempts.vars`) separately from required verifier evidence (`MAISTER_ARTIFACT_DIR` and typed evidence associations).

For each read, open with no-follow semantics, validate regular-file/device/inode/size and initial stat, stream the entire representation through SHA-256 while copying only the selected ≤8 MiB response bytes to an exclusive 0600 private spool. Compare total size/hash and final stat before sending success headers. Serve the exact spool descriptor, unlinking its path while open where supported; do not verify then reopen the original path. This adds bounded disk I/O to catch same-size tampering and avoids a hash-then-mutate race on returned bytes. Cap scans/spools; use typed busy/retry responses. Large multipart historical representations hash ordered sealed chunks; no whole-file RAM buffer.

A segmented log/history is exposed as **one ordinary catalog object and existing execution-object locator**, with the full logical size and SHA-256 of concatenated original bytes. Segment order/offset/length/hash descriptors are host-private. Range reads cross segments transparently; Repr-Digest hashes original file bytes, never the descriptor or concatenated segment hashes. No new unresolved manifest locator leaks to artifact/attachment consumers.

On ENOENT return a typed missing outcome; on nonregular/symlink/identity/digest mismatch return corrupt. Persist host state/outbox evidence before claiming that transition; if host persistence fails, return storage-unavailable and record service degradation, not a falsely durable missing/corrupt state. DB application follows canonical evidence without blocking the HTTP error response on projection. Manager validates representation identity and hashes actual response bytes in its bounded spool before forwarding success; a corrupt peer stream is never labeled verified solely because its headers agree.

**Download policy (Implemented — AB-12, S3.4):** untrusted arbitrary object content is `application/octet-stream`, `Content-Disposition: attachment` with sanitized ASCII filename and RFC 8187 encoded filename, `X-Content-Type-Options: nosniff`, `Content-Security-Policy: sandbox; default-src 'none'`, `Cache-Control: private, no-store`. One shared policy module (`runtime/safe-download.ts`) is applied to 200/206 on the host content route (`GET /runtime-objects/{id}/content`), the manager proxy (`GET /api/runs/{runId}/runtime-objects/{objectId}/content`) and the artifact payload route for `execution-object` locators; server-derived text/JSON artifact payloads keep their passive type but travel under the same disposition, nosniff, CSP and cache headers. The catalogued MIME (caller-supplied at upload) is metadata only and is never reflected into a response type; the attachment filename is the manager's `logicalName`, sanitized. Both routes that expose an execution object's bytes, repository files, Git ranges and logs, and inline consensus agent outputs require `readRepoFiles`. Other inline artifact payloads require `readBoard`. Never inline HTML, SVG, XML, script, PDF or supplied MIME. The evidence-graph payload preview fetches and renders escaped text, so it is unaffected. Proven by AT-12: `web/e2e/execution-ab-content.spec.ts` (real Chromium against a real supervisor — an uploaded HTML/SVG document with an authenticated side effect is downloaded, never executed; anonymous/non-member/foreign access refused) plus the route unit tests and the host integration case. Fixing this exposed a seam defect: the host's prompt path resolved uploaded attachments without `expectedKind`, so every prompt carrying an upload had been refused since the Stage B lifecycle commit; `resolvePromptRuntimeObjects` now names the prompt-reference kind (`attachment`) explicitly.

**Digest contract (Implemented — AB-15, S3.3):** for 200 the body digest and representation digest agree when bytes are identical; for 206 Content-Digest covers the transferred slice, Repr-Digest the full verified object; a strong ETag binds generation/hash. No compression/transcoding on this route. Invalid/multiple/out-of-range requests return 416 with typed range error, without full-body fallback. See [RFC 9530 §2–3 and Appendix B.3](https://www.rfc-editor.org/rfc/rfc9530.html#appendix-B.3). Tests hash returned bytes independently; header equality is only a metadata check.

**Retention:** expired is eligibility, not deletion authority. Preserve live/checkpointed session input/output, unresolved command requests/results, unapplied owners, pending import proofs, required verifier evidence, artifact/result references, and delivery holds. Use the existing confirmed local-delivery or PR-merge policy and persisted delivery snapshot/confirmation; `Done` or an open/closed-unmerged PR alone is insufficient. Result-only delivery requires its actual acknowledgment policy, not a fabricated merge. When no authoritative delivery confirmation exists, retain with an actionable protected reason. Optional operational diagnostics can follow their explicitly weaker policy; do not reuse it for required evidence.

GC advances a keyset/last-examined marker even for protected rows. New reference creation and delete eligibility use the same object/generation lock so a reference cannot appear after destructive claim. Recheck eligibility/fence before remote effect; store deleting command identity and retry state before dispatch. Fairness applies to deleting/missing/corrupt cleanup queues too. Catalog/tombstones outlive missing/deleted payloads.

## Host descriptor verification (Implemented)

The host stores `sealed_device` and `sealed_inode` as private decimal strings in
SQLite schema 13, alongside the optional private `producer_path`. Uploads, output seals and synchronous transcript captures flush and close their exclusive staging file before publication in the same directory. POSIX hosts rename the file and sync the directory. The Windows workload invokes the installed helper for a write-through replacement. Only successful publication permits an available SQLite record. Declared results and ACP outputs require a canonical, regular file with one link. The host compares the directory entry with the open descriptor before and after reading. Producer output is copied to a distinct inode before
its seal is published; a retained producer descriptor cannot change the sealed
copy. Its producer path is separate from the sealed path, so reopening the
producer filename cannot mutate the sealed representation either. Both retained
files remain charged until object deletion. Captured ACP segments also record
the identity of their distinct inode.
A version-12 object acquires identity only after a bounded copy verifies its
existing sealed size and SHA-256; the temporary copy has its own file reservation.
Object ID, generation and catalog metadata remain unchanged.

The content route permits two active reads through verification and response
completion, each retaining at most 8 MiB, for at most 16 MiB of response spools. Each scan uses a
64 KiB buffer and checks the entire source even for a short range. It opens with
`O_NOFOLLOW | O_NONBLOCK`, validates a regular file and the stored device/inode,
and checks size, SHA-256, mtime and ctime before sending success headers. The
response streams its already-open, unlinked 0600 spool; cancellation and stream
close release the descriptor and temporary accounting row. A saturated reader
returns typed `command_in_progress`; malformed or oversized ranges return 416.

Missing/corrupt state and its canonical outbox event commit together before the
HTTP 409. A failed persistence transaction leaves the prior object state intact
and latches storage degradation with HTTP 503 `runtime_storage_unavailable`.
No manager projector is needed for this refusal. Restart preserves the failure
and its event. Inventory measures a known corrupt symlink itself without following
it, retains and charges the entry, and still refuses a total-capacity overrun.
Unknown nonregular files remain an explicit storage failure.

`runtime-objects.integration.test.ts` executes 18 real HTTP/SQLite/file cases,
including post-seal mutations, producer descriptor and filename reuse, interrupted
seal, a mutation during scanning, an eight-MiB range with corruption outside the
slice, response-slot/cancellation cleanup, outbox rollback and a version-12 upgrade.

## Manager response verification

**Status: Implemented (S3.3, AB-15).** Qualified on the complete package lanes: real host object cases, Postgres/real-supervisor catalogue cases, real binary HTTP transport cases and the Chromium content lane hash returned bytes independently.

`runtime/object-integrity.ts` defines the shared strict SHA-256 digest, strong
`"<generation>-<lowercase SHA-256>"` ETag and single-range grammar. The binary
transport requests identity encoding and refuses compression, unexpected 200/206
status, duplicate or malformed digest fields, weak/invalid ETags and inconsistent
length/range metadata. Chunked bodies remain bounded by their actual byte count.

The manager compares Repr-Digest, ETag, total size and the exact requested range
with its Postgres catalogue. `runtime-object-response.ts` hashes received bytes
into a private 0600 temporary descriptor before exposing success. Its pathname
is unlinked before the scan; the returned stream reads that same descriptor in
64 KiB blocks. Two shared slots bound concurrent verification. Two ordinary
delivery spools cap ordinary retained bytes at 16 MiB. Recording chunks have
two separate delivery spools, capped at 4 MiB each, while they share the same
verification budget. Verification capacity returns when the hash and size
checks finish. EOF, cancellation, request abort and failure close the
descriptor and release its delivery slot. A busy manager returns typed
`command_in_progress`; local storage failure
returns `runtime_storage_unavailable`. A peer integrity failure refuses the read
without inventing a durable host corruption event or changing the catalogue.

Internal consumers of command output and session content
(`prompt-output.ts`, `events/session-content.ts`) take an independent safe
path: they bound the object to 2 MiB, check its identity against the immutable
reference, refuse ranges and length mismatches, and hash every received byte
against the reference before decoding. Prompt output checks the generation
and digest in the strong ETag. The private command manifest and response
take their transfer identity from the receipt and verified manifest
respectively, including when relayed across Web replicas.
Their content GET admission uses the shared bounded retry contract in
[the event plane](execution-event-plane.md):
`command_in_progress` and `execution_host_read_pressure` allow a retry of the
same immutable read. Prompt POST admission, integrity failures and
authorization refusals keep their original failure paths.

The filesystem inventory classifies these specific operations as
`manager-response-spool`: they copy received HTTP bytes into manager-owned temp
storage and accept no host path or caller-selected filesystem location. Both
content proxy routes retain the shared attachment policy and forward the verified
Content-Digest, Repr-Digest and ETag. Postgres/real-supervisor lifecycle cases,
real-HTTP binary transport cases and the Chromium content lane independently
hash full and nonzero-range bytes; they also check refusal and resource cleanup.

## Fair retention (Implemented — S3.6)

Migration `0161_runtime_object_retention` adds the singleton
`execution_runtime_object_retention_progress` marker, the nullable
`execution_runtime_objects.retention_hold` reason and the partial
`(created_at, id)` scan index over available/deleting rows. The sweep summary
reports scanned, protected (with referenced/active-session breakdown), deferred,
deleted and failed rows plus the marker age; per-object holds log only object,
generation, class and reason. `runtime-object-retention.integration.test.ts`
covers a page of protected rows ahead of an eligible one, cursor persistence and
wrap-around, the reference-versus-delete race under the row lock, refusal of a
reference to a claimed object, `Done` with an open PR versus a merged PR and
required evidence, and a lost delete retrying through recovery without a second
claim.

Scratch records the provisional attachment ID and generation in the same
transaction as the reservation intent. An `abandoned` or `blocked` capture can
release an unpublished run-scoped attachment even while the Run continues.
The deletion claim checks the Run, assignment, epoch, object ID, generation,
declared size and hash under the object lock. Other references, media holds
and open object commands still prevent deletion. A missed cleanup is picked
up by the same sweep, including pending attachments indexed by
[`0520_scratch_provisional_tombstones`](../db/execution-hosts-domain.md).
An ACK-only seal survives deletion, and `abandonedScratchAttachment()` bypasses
`evaluateRuntimeObjectHold` during retention sweeps while keeping
`deleteRuntimeObject` reference and media-hold checks under `FOR UPDATE` (and
settling lost-reserve `runtime_object_missing` deletes cleanly when no active
reserve/upload command remains). A reservation that never sealed keeps
null seal fields as it moves through `deleting` to `deleted`.

## Crash-gap recovery (Implemented — S3.5)

A host crash between a durable object effect and its receipt/event write, or
between an accepted command and its effect, settles from durable state and
never invents availability. Before the host registers a route, startup repair
runs in order: every `deleting` row finishes its unlink, moves to `deleted` and
releases its file charge; every `pending` non-producer object loses its
interrupted `.partial` spool and its written-byte charge returns to zero so the
retried upload starts from byte zero; every accepted `runtime_object.upload`
or `runtime_object.delete` receipt whose object row already sealed or deleted
under the same run/assignment/epoch completes with the metadata the normal
route would have returned, together with the matching `runtime_object.available`
or terminal `runtime_object.state` outbox event (`supervisor-startup-recovered-runtime-objects`).
A receipt whose row never sealed or never tombstoned stays `accepted` with its
disposition logged; outbox pressure defers a settlement to the next boot.

`runtime_object.reserve` and `runtime_object.delete` are restartable over the
durable object row, like uploads: an accepted receipt with no live request is
re-run against that row, not refused as `turn_lost`. Manager recovery therefore
redelivers a `delivering` delete whose host receipt is `accepted` without an
in-flight turn instead of failing it and stranding the catalogue's `deleting`
intent. A reserve receipt carries no object target, so a reserve interrupted
before its receipt completes fails as `turn_lost` and heals through the caller's
idempotent re-reserve with a new command id; the catalogue row keeps its
declarations. A late canonical availability for a deleted object is historical
evidence: the reducer leaves the tombstone and the consumer is not poisoned.

Host cases (`runtime-objects.integration.test.ts`): a receipt write lost after the
seal, a crash after the tombstone commit, and a stale partial spool on the retried
upload, each across a same-root restart. Manager cases
(`runtime-object-lifecycle.integration.test.ts`, real supervisor restart): upload
and delete acknowledgements lost across the restart converge through receipt
recovery and the durable outbox, a late availability neither resurrects nor
poisons, and an accepted-but-effectless delete is redelivered to completion.

## Addressed workspace content Stage C (Implemented)

Resolve diff, log and command output references under the Run's saved
workspace owner. Bind each sealed object to its source command and
generation. Web derives receipt, object and range lookups from authorized
owned records. Recheck the current content grant even for a previously
authorized object ID. Keep existing range caps, integrity checks and
attachment policy. C-09 proves the returned-byte digest and both the
authorized and revoked read paths against the selected host.

## Multi-window uploads, streamed range reads and Scratch holds (Implemented — ADR-245)

Objects up to 25 MiB traverse outbound WSS and HTTPS-only channels over
sequential ≤8 MiB windows (`multiWindowUploadV2`, migration `0506`) into one
supervisor `PUT /runtime-objects/{id}/content` stream under one
`runtime_object.upload` command ID. A mid-stream transport abort unlinks
`.partial`, destroys the local socket with error, and keeps the supervisor
command receipt in `phase = "accepted"` so restart-from-zero under the same
`commandId` succeeds. A complete-length SHA-256 mismatch is terminal.
The manager keeps the original command across interrupted responses. Once
Stop or abandonment prevents further publication, only a matching terminal
receipt, an explicit inactive legacy upload receipt or confirmed absence on
the original host can settle an attempted upload. Unknown liveness keeps
the hold. A live delivery retains the full attempt deadline before recovery
can retire it on inactivity or absence.

Same-gateway WSS, relayed WSS and HTTPS-only transfers share two slots per
host and eight per installation. Each multi-window upload holds one slot
from first byte production through the final reply. A window has 20 seconds
from source read through verified acknowledgement, within a fixed 120-second
attempt. Only advancing acknowledgements for the matching ticket and attempt
refresh the command's progress timestamp.

Whole-object reads (>8 MiB, up to 25 MiB) and open-ended or
multi-window `Range` requests assemble sequential verified ≤8 MiB windows
pinned to `(generation, ETag, Repr-Digest)` into a private anonymous spool
(bounded per Web process to 4 concurrent slots and 128 MiB total spool bytes,
raising `EXECUTOR_UNAVAILABLE` `runtime_object_read_pressure` /
`runtime_object_spool_failed` mapped to HTTP `503`) without full-object double
buffering or S3 amplification; invalid ranges unify on
`details: { reason: "runtime_object_range_invalid" }` (HTTP `416` with
`Cache-Control: private, no-store` and `Content-Range: bytes */<sizeBytes>`
after authorization across direct and outbound gateways on both
`getRunRuntimeObjectContent` and `getRunArtifactPayload`); passive previews
(`view=preview`) reject `byteSize > 8 MiB` with `413 PRECONDITION`
(`preview_too_large`) from metadata before fetching bytes. Provisional unlinked
Scratch attachment concealment checks run **after** actor authorization using
`object.kind === "attachment"`, and Web restricts the `scratch-upload-`
`logicalName` prefix to `runs.runKind === "scratch"` with
`allowScratchUploadPrefix: true` (`dialogue-attachments.ts` uses
`dialogue-attachment-<id>.<ext>`). `evaluateRuntimeObjectHold` additionally
protects `scratch_turn_input_items` references, and
`assertRuntimeObjectsReferenceable` sorts deduplicated IDs (`ORDER BY id`)
before `FOR UPDATE` to prevent lock-order deadlocks. See
[Scratch input delivery](scratch-input-delivery.md) and
[ADR-245](../decisions/adr-245.md).

## Expectations

- **OBJ-01:** Manager contracts/catalogs expose opaque object IDs and typed metadata, never a host filesystem path.
- **OBJ-02:** The web authorizes URL-selected resources then derives host/run/assignment/epoch/object association from Postgres.
- **OBJ-03:** Reserve, upload, and delete reuse Stage A commands, receipts, retry state, and fences without a second ledger.
- **OBJ-04:** A sealed object has immutable binding, generation, MIME, size, and SHA-256, and differing retries conflict.
- **OBJ-05:** Upload bytes use private temporary files, verify declared integrity, and atomically rename before available evidence.
- **OBJ-06:** Reads return a manager-authorized stream only after catalogue identity and actual response-byte verification. Content-Digest hashes the selected bytes; Repr-Digest and the generation/hash ETag identify the complete object. Invalid ranges return typed errors without a full-body substitute.
- **OBJ-07:** Unknown/cross-boundary, tombstoned, corrupt, and oversized objects have distinct typed outcomes (`runtime_object_missing` 404, `runtime_object_deleted` 410, `runtime_object_integrity_mismatch` 422, `runtime_object_range_invalid` 416 on both manager content routes — S3.8); expiry is an internal deletion eligibility check.
- **OBJ-08:** Object content, host paths, prompts, and secrets are prohibited from logs and event payloads.
- **OBJ-09:** Events/messages/cost/catalog metadata remain manager-owned while raw diagnostics and large host content remain host-owned.
- **OBJ-10:** Structured result transport remains separate from verifier evidence payload storage and required evidence fails explicitly.
- **OBJ-11 (Designed correction):** Delete commits a durable host tombstone before unlink and repeated delete is idempotent.
- **OBJ-12:** Manager metadata outlives missing/deleted bytes and deletion follows existing run/artifact delivery retention.

## Edge cases

- **EDGE-OBJ-01:** A client-selected foreign binding is not found before project authorization, while host-private path traversal is impossible because no path is accepted (`IT-OBJ-02-PATH`).
- **EDGE-OBJ-02:** Multi-range, malformed, or out-of-content range returns `PRECONDITION {reason: runtime_object_range_invalid}` with no full-body fallback (`IT-OBJ-06`).
- **EDGE-OBJ-03:** A retry with different size, hash, MIME, or generation preserves the original and returns manager `CONFLICT {reason: command_invariant_conflict}` or host `PRECONDITION {reason: command_invariant_conflict}` (`IT-OBJ-04-CONFLICT`).
- An interrupted upload discards private temporary bytes and retries from zero with its original command ID; a sealed registry row can synthesize the missing receipt/event after restart.

## Linked artifacts

- [Stage D channel transfers](execution-host-channel.md) use scoped bounded data delivery on either transport. Object identity, ranges and digest verification stay with the Run and its original owner. Transfer activity uses independent connections from the delivery of control operations.

- [ADR-167](../decisions/adr-167.md) records object ownership and retained Stage C repository boundary.
- [Artifacts](artifacts.md) owns artifact validity and manager-owned locator metadata.
- [Supervisor OpenAPI](../api/supervisor.openapi.yaml) defines reserve/upload/metadata/range/delete operations.
- [Host event AsyncAPI](../api/async/execution-host-events.asyncapi.yaml) defines catalog events, and [database schema](../database-schema.md) defines retention records.
- `IT-*` and `CT-*` labels are specification scenario IDs, not collected-test evidence. AB-09/12–15 require the [stabilization acceptance matrix](../../.ai-factory/plans/stage-ab-stabilization.md#final-acceptance-matrix).
