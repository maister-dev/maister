# Implementation plan for R3 — files, media and visual review

Branch: `feature/r3-files-media-visual-review`\
Created: 2026-12-02\
Planning baseline: `cc9441afdc36a02e32016663c044f7aefce67bdc` (master).

The implementation checkpoints are complete. The [traceability matrix](../../docs/system-analytics/r3-files-media-traceability.md) records the delivered contracts and primary tests. Deployment qualifications are recorded with their release phases.

## Settings

- **Testing:** yes. Specify each boundary first, reproduce the missing behavior through a normal entry point, then follow RED → GREEN → REFACTOR on the same assertion and its owning suite. Extend real Git, database, supervisor and browser lanes. Use a real adapter where understanding or consuming the file is the claim.
- **Logging:** verbose structured diagnostics. DEBUG records stage, sizes, timers and refusal categories. INFO records significant committed transitions. WARN records retry/degraded states. ERROR records exhausted or corrupt operations. Use opaque correlation and intent IDs. Exclude filenames, private paths, human text, bytes, cookies, bucket keys, signed URLs, credentials and unredacted process output. Audit access to protected diagnostics.
- **Docs:** yes, with a mandatory documentation checkpoint at each release via `aif-docs`. Keep contracts and consumers in the same delivery. The checkpoints below are proposed commits for implementation.

## Roadmap Linkage

**Milestone:** R3. Managed Preview Environments & Multimodal Visual Evidence ("Eyes").\
**Rationale:** carry a specific file or visual from producer to reviewer and from reviewer to the intended consumer, with a retained revision and current access checks. This plan qualifies that portion of R3. Automatic visual judgment, general-purpose browser automation and every diagram format in R3 have separate acceptance criteria. [Roadmap](../ROADMAP.md) · [R1 boundary](feature-r1-structured-ask-personal-agents.md) · [Design brief](../../docs/plans/2026-12-02-files-and-media-design.md)

**Review navigation.** [Release boundaries](#delivery-map) · [Wire examples](#v2-wire-examples) · [Operation contracts](#proposed-operation-registry) · [Migration design](#database-and-supervisor-migrations) · [Requirements and primary tests](#specification-owners-and-traceability) · [Tasks](#tasks) · [Qualification commands](#test-ownership-commands-and-release-gates)

## Delivery map

**F** is the first release. An agent shows an image and asks for a decision. A reviewer can answer normally or also paste a file. The originating consumer uses the exact accepted bytes. Changes and Artifacts independently support review of the same file types. No S3 service, recording driver, preview domain or browser server is required to install F.

| Release | Implemented at the baseline | Planned capability and exit | Dependency / relative effort |
| --- | --- | --- | --- |
| F · filesystem questions and review | Form-level v1 references, text HITL answers, Scratch message uploads, origin-host byte service, static Product HTML | Field context and author media, optional file/image answers, exact Git capture, named outputs, shared viewer and honest delivery in project Scratch/direct Flow asks/declared Flow forms. Run, Inbox and accepted history agree. | Existing services / largest integration is native delivery and recovery. T01–T12. |
| V · richer review | Markdown/Mermaid, Shiki, diff viewer, HTML element feedback and line-anchored review | Data/PDF/opaque viewers, gallery, region feedback, paired images and artifact roles. Slider/overlay and archive inventory have explicit value/cost decisions. | F / medium. T13–T16. |
| X · other owners and clients | Task and specialist triggers, private and Space conversation queues, personal v1 grants | Owner-specific v2 publication, uploads, reads and receipt-qualified delivery. Each owner can enable independently. | F / medium to high, depending on recipient changes. T17–T19. |
| S · shared storage | Host-local verified generations with retention holds | Configurable private S3 profile; Web reads with producer offline, and an authorized recipient host can materialize an exact copy. | F / medium to high. T20–T23. |
| M · recordings | Verified bounded ranges and operator-controlled Playwright recording | Publish finalized demo/failure clips, play small files, then qualify large seeks, audio and timecode feedback on each backend. | Short playback needs F; annotations use V, shared large-media qualification uses S / medium then high. T24–T27. |
| B · interactive reports | Isolated static HTML, 64 KiB, with element feedback | Verified local raster dependencies, immutable multi-file bundles, scoped preview origins and real Playwright report navigation. | F; independent of large media / medium to high. T28–T30. |
| L · live application | Host-owned worktree and workload execution | Reviewed service profile, fenced supervision, expiring browser session, HTTP/WebSocket access and capture of the displayed state into a draft. | F + B's gateway and qualified host isolation / high. T31–T35. |

## Source and integration boundaries

| Boundary | Current evidence and implication |
| --- | --- |
| Question and history | [ADR-232](../../docs/decisions/adr-232.md), [Structured Ask](../../docs/system-analytics/structured-ask.md), [HITL](../../docs/system-analytics/hitl.md) and [decision history](../../web/lib/runs/human-decisions.ts). v1 is strict. Its shared `file` opens a patch, its hunk addresses new-side lines, and hidden/stale refs are omitted. Master already includes `/work/runs/[runId]/decisions` from `c9d1a2232`. Cover its authorization/pagination as well as the transcript, including accepted-but-undelivered answers. |
| Worktree and evidence | [Change reader](../../web/lib/runs/external-worktree.ts), [selected-host review](../../web/lib/execution-host/workspace-review.ts), [typed artifacts](../../docs/system-analytics/artifacts.md), [Run results](../../docs/system-analytics/run-results.md). Web can orchestrate legacy/local access and addressed host access. An addressed host owns the physical tree. A path, incoming filename, Git branch, mutable evidence ID or artifact URL alone cannot identify retained bytes. |
| Publication and UX | [ADR-227](../../docs/decisions/adr-227.md), [Product workspace](../../docs/system-analytics/product-workspace.md), [Workbench](../../docs/screens/runs/workbench.md). Preserve immutable Product revision/turn selection and its target bridge. Opening a binary change currently shows a placeholder; adding a viewer must leave original download and gate validity intact. |
| Host and deployment | [Host contract](../../docs/system-analytics/execution-hosts.md), [object lifecycle](../../docs/system-analytics/execution-runtime-objects.md), [split-user smoke](../../web/scripts/smoke-production-split-users.ts). Local and remote must use the same resource identity. An already open Scratch can upload using its assigned client. First dispatch of an addressed Scratch with launch-time file uploads has a separate refusal in [the Scratch service](../../web/lib/scratch-runs/service.ts). Exercise answers in an already-open question. |
| Neighboring changes | Local `scratch_run_visibility_controls@5f0acd3e3` touches private/project access and has independent migration history. `feature/isolated-execution-host@bebd7c38a` intersects host state, workload dispatch, egress and runtime objects. Both were separate from the planning base. Recheck the integrated heads before F and L. Retain creator-only/current source checks, use integrated visibility/isolation services when available, and refuse unsupported placement. Allocate ADR and migration numbers at implementation; the current web journal ends at `0434_r1_scratch_question_owner`. |

## Target architecture

Web makes the disclosure and first-answer decisions. Persistent bytes live with a supervisor or in the selected verified shared store. Active web content runs on a preview origin. Each arrow carrying content must resolve its owner and generation.

```mermaid
flowchart LR
    U["Run, Inbox, Changes or Product"] --> W["Web owner and media representation API"]
    P["Scoped producer or personal client"] --> W
    W --> D[("Postgres requests, pins, holds and receipts")]
    W --> H["Addressed supervisor, host registry and outbox"]
    H --> FS[("Private object volume")]
    H --> A["Assigned agent or workspace workload"]
    H -. "verified shared publication" .-> S[("Private S3 profile")]
    W -. "versioned read" .-> S
    U --> G["Isolated preview gateway"]
    G --> W
    G --> H
```

**Reference semantics.** Retain v1 form-level reference resolution. In v2, `contextRefs` at form and field level describe navigation; `attachments` show material already published by the author; `type:file|image` requests a respondent upload. Add `{kind:"workspace_file",path:"docs/style-guide.md"}` for navigation to the witnessed workspace file, including an unchanged tracked file. A durable copy requires an explicit capture. Resolve task keys within the authorized project, Brain IDs with exact revisions and current source grants, and hunk ranges through the pinned witness. For a changed witness show the native unavailable state without retargeting. On a retained attachment recheck current source authority independently of worktree availability. Resolve `{kind:"product_artifact_revision",revisionId}` through its native owner. Package forms select named upstream output/revision via a typed binding resolved to an immutable ID by the runner before opening the request; never require an author to predict a future attachment ID.

**Initial bounds.** Retain the v1 declaration ceiling (64 KiB, plus lower native owner limits), answer ceiling (32 KiB) and its field limits. Propose a total of 16 contextual references and author attachments across a v2 declaration, one staged file per upload field, 8 MiB/file and a 32 MiB aggregate per answer. Use typed source pins and receipts in questions, accepted JSON, Flow variables, SSE and Postgres. Raw bytes live in the selected object store; dispatch materializes them only for the authorized consumer. Apply per-principal/project staging concurrency and storage quotas before accepting bodies. Stream with hard limits even if content length is absent. Set a decoded pixel budget and dimension cap independent of compressed size; establish the values against representative screenshots in T03. For bounded JSON/text, mark truncation explicitly; only complete validated HTML uses the existing 64 KiB viewer. These are proposed pilot bounds, independently configurable downwards within the validated capabilities.

## Question owners and channels

Each cell gives the earliest release that can advertise the operation for a **v2 media question**. **F** is the first release, **X** is the later channel expansion, and **—** means the operation belongs to another actor. Publish means author a declaration with already-authorized material. Named-output publication is available to its scoped Run producer in F. Upload means stage a responder's file. An originating runner's scoped `ask_human` is a producer channel in F.

| Owner and channel | Read | Publish | Upload | Answer | Deliver to consumer |
| --- | --- | --- | --- | --- | --- |
| Run transcript, project Human Decisions and Inbox browser (native adapter) | F | — | F · pending input surfaces | F · pending input surfaces | — · owner below |
| Project Scratch, scoped agent and signed-in browser | F | F | F | F | F · same Scratch queue and prompt intent |
| Project Flow node, scoped agent and signed-in browser | F | F | F | F | F · same node attempt, next prompt ordinal |
| Project Flow form node, pinned package and signed-in browser | F | F | F | F | F · node output variables, explicit downstream consumption |
| Task-bound agent question, including operational | X | X | X | X | X · directed successor, triage or original operational Run |
| Specialist assignment question | X | X | X | X | X · original assignment and revisioned input |
| Private Librarian card | X | X | X | X | X · same conversation and requeued turn |
| Space discussion question | X | X | X | X | X · source message and new discussion turn |
| External personal REST/MCP client, eligible native Run owner | X | — | X | X | — · native owner delivers |

For Scratch, commit the attachment link with the winning queued message. For a node question, reopen the exact checkpoint and bind the verified attachment to the consuming prompt. The Flow node's successor host receipt establishes delivery. For a package form, stage the answer under the form node's native identity and preserve the canonical attachment ID in `input-<nodeId>.json` and `steps.<nodeId>.vars.answers.<fieldId>`. A downstream node that consumes the file resolves the ID under its own assignment and receives the verified bytes. Test both the persisted variable and consumption after restart. [Scratch](../../web/lib/scratch-runs/structured-question.ts) · [Flow node prompt](../../web/lib/flows/runner-agent.ts) · [Flow form](../../web/lib/flows/graph/runner-graph.ts)

X requires separate evidence for each owner. The task agent event carries IDs. A new requester Run or triage recipient needs fresh authority and materialization. An operational question resumes the source Run. Specialist answers bind the admitted input revision and digest. Librarian answers retain private card ownership and the `{answer,additionalNote}` envelope. Space answers carry `expectedScopeGeneration`, `expectedContextEpoch`, `response` and optional `additionalNote`. Each private channel checks its original sources and current audience. External personal clients need explicit media grants, current resource authority and native answer admission. An authorized replay preserves the first responder's attribution. [Task dispatch](../../web/lib/agents/triggers.ts) · [Specialist input](../../web/lib/services/assignment-question-response.ts) · [Librarian](../../web/lib/librarian/questions.ts) · [Space](../../web/lib/spaces/structured-ask-contract.ts) · [Personal admission](../../web/lib/services/human-hitl-authority.ts)

## V2 wire examples

A scoped producer publishes this declaration. The package form uses the inner `schema` document and a new engine floor.

```json
{
  "requestKey": "checkout-review-1",
  "question": "Can we ship the checkout screen?",
  "schema": {
    "kind": "structured_ask",
    "version": 2,
    "contextRefs": [{"kind":"task","key":"SHOP-42"}],
    "sections": [{
      "title": "Checkout",
      "questions": [
        {
          "id": "approve", "type": "boolean", "label": "Ship this layout?", "required": true,
          "contextRefs": [{"kind":"hunk","path":"src/checkout.tsx","startLine":41,"endLine":56}],
          "attachments": [{"kind":"run_attachment","attachmentId":"30d520b0-52f8-48de-9682-ae3f6ee56d88"}]
        },
        {"id":"correction","type":"image","label":"Attach a corrected layout","required":false}
      ]
    }]
  }
}
```

After staging an image, the browser submits the following Run envelope. The native owner stores canonical `response` and the separate note. Omitting `correction` entirely is valid. The same `{attachmentId}` value works for a generic `file` field such as a JSON example.

```json
{"response":{"answers":{"approve":false,"correction":{"attachmentId":"4fa455a5-a77c-4aae-a37a-bf33d6b374ee"}}},"additionalNote":"Use the wider button."}
```

This authorized Run transcript projection shows the accepted answer while delivery is pending. The attachment card fetches display metadata on first open under current authorization. The native delivery receipt later clears `pendingDelivery`.

```json
{
  "id":"ask_42", "prompt":"Can we ship the checkout screen?",
  "schema":{"kind":"structured_ask","version":2,"contextRefs":[{"kind":"task","key":"SHOP-42"}],"sections":[{"title":"Checkout","questions":[{"id":"approve","type":"boolean","label":"Ship this layout?","required":true,"contextRefs":[{"kind":"hunk","path":"src/checkout.tsx","startLine":41,"endLine":56}],"attachments":[{"kind":"run_attachment","attachmentId":"30d520b0-52f8-48de-9682-ae3f6ee56d88"}]},{"id":"correction","type":"image","label":"Attach a corrected layout","required":false}]}]},
  "closed":false, "pendingDelivery":true,
  "answer":{
    "response":{"answers":{"approve":false,"correction":{"attachmentId":"4fa455a5-a77c-4aae-a37a-bf33d6b374ee"}}},
    "note":"Use the wider button.",
    "attribution":{"version":1,"answeredVia":"session","ownerUserId":"user_17"}
  }
}
```

Before projecting history, recheck source and owner access. Withhold restricted attachment IDs, labels, declarations' attachment entries and preview metadata together. The same source-aware projection supplies the separate Human Decisions row, preserving its existing responder, step, acceptance/closure timestamps and cursor. A delivery retry reads the owner's accepted record. Replay never depends on reconstructing the submitted payload from this display view. Existing v1 and legacy forms keep their grammar and behavior. Advertise v2 only for supported owner/channel combinations. A legacy reader gets a supported browser entry point or an explicit version refusal. Verify a real runner can read a known value from the delivered file. Image interpretation additionally requires a successful visual check on the named adapter and model. [Ask envelopes](../../web/lib/services/agent-question-contract.ts) · [Transcript projection](../../web/lib/runs/structured-ask-transcript.ts) · [Host resolution](../../supervisor/src/prompt-runtime-objects.ts)

## Publication, storage and recovery

**Proposed.** Ship filesystem storage for the first release. Each supervisor already owns a private runtime object directory and SQLite registry. Postgres records the Run, selected host, assignment, epoch, object ID, generation, declared and sealed size/hash, retention and availability. Web reads through the selected supervisor. Keep this topology for a single machine and for supervisors with disjoint filesystems. [Catalog](../../web/lib/db/schema.ts) · [Host object registry](../../supervisor/src/runtime-objects.ts)

### Publish an exact local capture

Create a Run publication with a stable attachment ID and a producer-scoped idempotency key. Record the request digest, source owner and authorization scope, attempt or turn, logical name and source identity. For a changed file, retain the workspace handle and generation, Git witness, repo-relative path and old/new side. For an uploaded answer, retain the request, field and responder. A publication becomes readable after the catalog confirms the expected object generation, final length and SHA-256. Record the validated representation separately from the supplied MIME. Reuse the existing Product revision receipt for Product HTML. A question attachment enters the Flow evidence ledger only through a separate authorized artifact publication. [Product publication](../../web/lib/product-workspace/artifact-publication.ts) · [Evidence manifest](../../web/lib/run-results/artifact-manifest.ts)

The capture operation binds the published bytes to the version the user selected.

```mermaid
sequenceDiagram
    participant U as Author
    participant W as Web
    participant D as Postgres
    participant H as Selected supervisor
    U->>W: Attach a change, path, side and witness
    W->>D: Authorize source and reserve publication intent
    W->>H: Capture with intent ID and workspace generation
    H->>H: Validate ownership and side, read exact witnessed bytes, seal
    H-->>W: Return receipt for object and generation
    H-->>W: Deliver durable seal event
    W->>D: Project canonical seal into catalog
    W->>D: Match seal, lock object, bind publication and hold
    W-->>U: Stable attachment ID
```

Reuse the Git inventory's path filters and regular-file check on both sides of a rename. Read the base side from its exact Git blob and the selected index side from its pinned index blob. For working-tree or untracked content read a bounded regular file from the selected host, checking file identity, observed digest and workspace witness before and after the read. If the selected bytes cannot be established, refuse capture. An added/untracked file has no base side, a deletion has no working-tree side, and a rename binds the old and new path separately. Refuse a changed witness before binding the capture. For ignored Playwright outputs, accept an explicitly declared output only after producer finalization and validation of its declared, regular-file path in the permitted output directory. Keep ignored paths out of arbitrary worktree capture. Opening Changes for inspection must leave storage untouched. On retry, recover the same intent and object after a lost receipt. A mismatch conflicts. The existing diff sealer allocates a fresh UUID per call and needs an idempotent allocation path for publication. [Change inventory](../../runtime/workspace-change-preview.ts) · [Host sealer](../../supervisor/src/workspace-output-object.ts)

### Claim, retain and recover

Stage answer uploads in the current assignment with kind `attachment`, one intent per request, field and responder submission. Enforce byte and count limits on ingress. An unclaimed upload has a bounded grace period. Acceptance preserves the native lock order for Run, Scratch, request and authority. Lock the staged rows and corresponding catalog rows in stable ID order, verify exact owner/field and available seal, then commit the winning answer, retention reference and delivery intent together. The existing reference helper accepts pending objects, so acceptance must also check availability and sealed identity. Identical answer replay uses the existing claim. [Native answer transaction](../../web/lib/scratch-runs/structured-question.ts) · [Object locks](../../web/lib/execution-host/runtime-object-holds.ts)

Have the retention sweep, abandonment and compensation acquire the same object lock and recheck holds before claiming deletion. Never hold a database transaction across network transfer. Persist a delete intent before deleting the chosen generation and reconcile interrupted cleanup from its receipt. Existing holds for active commands, sessions and required evidence still apply. Retained captures remain readable after worktree cleanup under current source authority. An unavailable host, revoked access and a corrupt object have distinct internal outcomes. [Retention sweep](../../web/lib/execution-host/runtime-object-retention.ts) · [Delete guard](../../web/lib/execution-host/client.ts)

### Shared storage and large media

**Target profile.** Configure a named private S3-compatible backend with endpoint, region, bucket, prefix and credential references. Pin a storage location and immutable version per publication. Use scoped upload, read and cleanup roles. The host publishes from its sealed source. Web can serve an independently verified copy when that host is offline. Authorize against the surviving logical owner, project and current source grants in Web; the live worktree or producing host cannot be an authorization dependency for retained bytes. A receiving supervisor must validate an authorized transfer against its current assignment and materialize its own attachment for the agent.

An interrupted upload remains pending until a reconciler verifies the exact destination. Keep the object store behind the authenticated read path whenever revocation applies during viewing. A signed URL must never become a durable resource identifier or enter chat, logs or an agent prompt.

```mermaid
sequenceDiagram
    participant H as Producer supervisor
    participant S as Private object store
    participant W as Web and reconciler
    participant D as Postgres
    W->>D: Reserve destination for publication and generation
    H->>S: Write immutable version from sealed bytes
    H-->>W: Report version and checksum receipt
    W->>S: Verify pinned version, length and content checksum
    W->>D: Commit verified location for matching intent
    W->>S: Read exact version for authorized recipient
```

Require conditional creation or equivalent provider-enforced immutability. Verify the full SHA-256 against the sealed source using a qualified provider checksum or a verified readback. Multipart ETags alone cannot establish content identity. Clean uncommitted multipart uploads after their grace period. A profile change affects new writes. To migrate existing media, copy to a new pinned location, verify, atomically switch the catalog pointer, then retire the old copy after in-flight reads finish.

F decodes bounded PNG/JPEG and renders complete sanitized standalone HTML within the existing 64 KiB limit. M adds whole-file fetch for supported WebM/MP4 clips up to 8 MiB for local seeking. The filesystem reader hashes the entire object on every range request and currently caps native objects at 25 MiB. For larger media, seal a manifest of fixed-size chunk hashes with the full representation hash and immutable storage version. Verify only the chunks touched by an authorized single-range request before returning its slice. Test browser open-ended requests, suffix ranges, invalid ranges, corruption and concurrent playback. Record first-frame time and backend bytes read per seek before raising production limits. [Runtime integrity](../../runtime/object-integrity.ts) · [Verified reads](../../supervisor/src/runtime-object-files.ts)

**Large-object intake.** T26 introduces a negotiated large-media publication command and profile-specific object limit. Reserve quota and chunk-manifest identity before accepting a producer stream. Filesystem ingestion spools on the selected volume with bounded buffers; S3 ingestion commits staged parts to the pinned private destination. Finalize the full seal and authenticated chunk manifest together before availability. Clean partial files and multipart sessions by fenced intent. Preserve the current 25 MiB ceiling for ordinary runtime objects. A 100 MiB test must cross the producer, catalog and reader boundaries.

## Native delivery after acceptance

The question owner commits first acceptance before contacting the consumer. A positive native receipt establishes which consumer received the file. In the Flow form case the collecting node can complete before a downstream consumer requests bytes.

```mermaid
sequenceDiagram
    actor R as Responder
    participant W as Native owner
    participant D as Postgres
    participant H as Assigned supervisor
    participant A as Agent
    R->>W: Stage upload for pending field
    W->>H: Reserve and stream attachment under fenced intent
    H-->>W: Seal receipt and canonical availability event
    W-->>R: Available staged ID
    R->>W: Submit choice and optional staged ID
    W->>D: Lock owner and object, accept answer and persist delivery intent
    W-->>R: Accepted projection
    W->>H: Dispatch or reconcile exact native continuation
    H->>H: Check assignment, attachment kind and sealed generation
    H->>A: Deliver canonical answer and readable file resource
    H-->>W: Native acceptance receipt with prompt identity
    W->>D: Settle the owning delivery
```

An omitted optional field creates no claim or delivery input. A required upload missing from the answer, explicit null, unknown field, arbitrary attachment ID or seal claimed for another field fails the complete submission before first acceptance. For `image`, accept only a fully decoded eligible PNG/JPEG within byte and pixel bounds. For generic `file`, allow a bounded opaque file under the project policy and present an authorized download. A zero-byte generic file is valid, while a zero-byte image is invalid. Apply any declared file-type restriction server-side. A typed choice and every valid correction commit together. A changed payload under the same intent is a conflict. A second respondent sees the accepted decision only if currently authorized. After host loss, retry the existing command/turn identity and its receipts before issuing another effect. A retired permission or superseded request retains the accepted history and uses its native closed/refusal semantics. Current authorization, including permission to disclose to the receiving agent, is checked again at dispatch. A failed receipt leaves delivery pending or terminally refused with an actionable reason. Once bytes have been delivered, revocation can prevent future disclosure but cannot recall an already consumed file.

**Adapter input.** T09 and T10 share the same prompt materializer. Keep opaque references and the frozen representation choice in durable commands. For a qualified adapter/model that advertises native image input, the supervisor generates a bounded ACP image block at dispatch from the verified original or a pinned, declared rendition. Enforce format, pixel and encoded request budgets; preserve the reference to the original file. File-only runners receive a readable resource link and accurate capability labeling. If the requested input mode cannot be fulfilled, show a typed refusal through the native owner. Qualify a visual fact with no text, filename or prompt hint containing its answer.

## Contracts, rollout and operations

### Proposed operation registry

In this table `R` means `/api/runs/{runId}`, `E` means `/api/v1/ext/runs/{runId}`, `Q` means `R/hitl/{requestId}`, and `U` means `Q/fields/{fieldId}/uploads`. Paths marked **existing** retain their native receipts. New session mutations require a same-origin request and the named owner action. New create intents bind the actor, owner, operation key and canonical request digest. Return 201 for a completed first creation, 200 for an authorized exact replay, 202 with a durable status location for accepted work, and 409 for changed input under the same key. A timeout alone never licenses a second effect.

| Release and operation | Request, authority and receipt |
| --- | --- |
| F · Publish material | `POST E/attachments` from the originating scoped producer, or `POST R/attachments` from an authorized publisher. Body carries `intentKey`, display name and a discriminated source: a declared output of the owned attempt/turn, or a workspace capture with workspace ID, witness, repo-relative path and side. Bind the actual attempt/turn and assignment epoch server-side. Return the immutable `attachmentId` when sealed. `GET …/attachments/intents/{intentKey}` recovers pending or sealed status. Introduce a dedicated Run-bound `run_attachment_publish` tool and proposed producer grant `run_attachment:publish`. Keep the existing Product HTML grant `product_artifact:publish` scoped to its native publisher. A personal token cannot assume either producer identity. |
| F · Stage and abandon | `POST U` with `{intentKey,expectedDraftVersion,name,byteSize,sha256,declaredMediaType}` reserves quota against an open field and its authorized responder. Return 201 with `uploadId` and the new draft version. On an exact replay return 200 with its ID and current state. The upload intent key is distinct from the producer’s question `requestKey`. The private `GET U` returns the caller’s active field draft after reload, including a reservation whose first response was lost. `PUT U/{uploadId}/content` streams octets with `Content-Digest`, verifies size, digest and field constraints, then returns 200 with the sealed `attachmentId` or 202 while an existing receipt settles. A replace/remove carries the expected draft version. A stale version, unequal replay or seal arriving for a superseded draft conflicts. `GET U/{uploadId}` shows only this responder’s authorized stage. `DELETE U/{uploadId}` returns 204 for the matching release or its replay, 409 after claim. It cannot discard a successor. |
| F · Ask and claim **existing** | Extend scoped `POST /api/v1/ext/{scratch,flow-node}/human-asks` with v2 under their respective current grants and native `requestKey`. Return 202 checkpoint-pending or 200 on settled state. Package form schemas open through the graph. `POST Q/respond` keeps `{response:{answers},additionalNote?}`. Claim sealed uploads and references under the answer lock, store responder provenance and native delivery intent. Keep native 200/202 and the form's saved-but-undelivered 503 as defined by the native owner. On an unknown outcome reread the native owner; resume its pending delivery from the accepted record. Conflicting answers return 409. |
| F/M · Inspect and retrieve | `GET R/attachments/{id}` returns permitted representation descriptors. `GET …/{id}/representations/{kind}` serves a selected immutable representation under current owner **and** source access. Original download retains forced attachment headers. A validated passive rendition has its own media type, digest and size. The original byte route keeps its existing bounded ranges. M’s large-media preview adds authorized single ranges with 206, Content-Range and a strong representation validator. A read never publishes. |
| V/M · Annotate | `POST R/attachments/{id}/annotations` with `{intentKey,revisionId,representationDigest,target,comment,destination}`. Authorize both source and native feedback destination. Validate whole item, HTML element, oriented image normalized point/rectangle, or integer millisecond point/interval against the pinned representation. Store immutable target and source identity. Return the owning discussion/message/thread receipt. Reusing the intent on a successor revision conflicts. |
| X · Personal clients | Under `E`, mirror F's metadata/representation and native field upload/status routes. Require exact proposed global personal grants `runs:media:read` or `hitl:attachments:upload`, applicable native request authority and current source access. Respond via existing `E/hitl/{requestId}/respond` with the existing `hitl:respond:human` grant and native answer policy. MCP may exchange metadata, transfer handles and receipts; bytes follow the authorized HTTP operation. For session-only private staging, mount the same field operations under `/api/librarian/cards/{cardId}/fields/{fieldId}/uploads` and `/api/space-discussions/{discussionId}/messages/{messageId}/question/fields/{fieldId}/uploads`. Authorize the native card/turn, responder and current context. These owners keep their native answer envelopes and grant model. |
| S/M · Shared publication and large inputs | Manager-to-host only: proposed `POST /runtime-objects/{objectId}/publications` with fenced command, expected generation/digest and registered storage profile; `GET …/publications/{intentId}` recovers the verified immutable location receipt. For M, reserve an object ID and large-ingress intent before a seal exists. The receipt reports reserved versus verified state. M adds `PUT …/publications/{intentId}/parts/{ordinal}` with byte bounds/digest and `POST …/{intentId}/finalize` with full seal and chunk manifest. Equal part and finalization replays return the original result. Expose availability only after full verification. |
| B/L · Open and control | `POST R/preview-sessions` takes `intentKey` and either a sealed bundle revision or an approved live profile revision plus workspace witness. Bundle access requires source readability. Live start/stop requires workload operation authority. `GET R/preview-sessions/{id}` reads readiness; `DELETE …/{id}` requests fenced retirement (202 pending, 204 retired). `POST …/{id}/handoffs` issues a short-lived one-use ticket for the current reviewer. Redeem through reserved `POST /_maister/redeem` on the assigned preview origin. On success issue a host-only session cookie and redirect with 303 to the bound application path. HTTP and WebSocket traffic use only the registered destination. A replayed ticket cannot open a second session. `POST …/{id}/captures` submits a pinned displayed frame ID and intent to seal a PNG; an expired frame is 410. |

For addressed F capture, add a fenced `POST /v1/workspaces/{id}/attachment-captures` returning a sealed generation or durable pending receipt. For inspection, propose `GET R/workspaces/{workspaceId}/file-representations/{kind}` with the repo-relative path, explicit side and expected witness, backed by a bounded read on the selected host. Recheck Run/source access including `readRepoFiles` at list, count, RSC, stream, first open and download. Issue no publication or durable capture on a GET. Hide foreign and unknown resources identically before pagination. Apply `nosniff`, an explicit validated type and private, revocation-safe cache policy to previews. For L runtime control, Web sends fenced `POST /v1/workspaces/{id}/preview-services` and `DELETE /v1/workspaces/{id}/preview-services/{leaseId}` to the assigned supervisor. The host resolves the reviewed profile and validates generation, quota and process identity. Reconcile the original lease after a lost receipt. The gateway can route only after that lease reaches ready.

Scope public errors by operation and `details.reason`. Distinguish 400 malformed, 401 unauthenticated, 403 missing operation grant, 404 hidden/unknown resource, 409 stale witness or intent conflict, 410 known expired/deleted, 413 too large, 415 unsupported representation, 416 invalid range, 422 corrupt/invalid content, and 503 temporary unavailability. Product's existing `POST E/product-artifacts` and intent GET remain specific to its HTML revision publisher and deliberately generic refusal messages. Existing host reserve, content PUT/GET and delete keep their authentication and command fences where applicable. Existing host 409 integrity/missing refusals are mapped to the public operation’s typed errors. Freeze stable machine reasons for each status in OpenAPI, including `stale_witness`, `intent_conflict`, `stage_expired`, `invalid_media` and `host_unavailable`. Return a bounded correlation ID, allowed retry action and existing native delivery disposition. Keep details that would reveal a hidden source inside authorized diagnostics. A host receipt for bytes never implies answer acceptance. [Product publisher](../../web/lib/product-workspace/artifact-publisher.ts) · [Evidence errors](../../web/lib/runs/external-evidence.ts) · [Host API](../../docs/api/supervisor.openapi.yaml)

Generate both runtime MCP schemas with `generate:ask-human-schema`. Extend session/external OpenAPI and origin-specific MCP discovery together. Preserve the host's `runtime_object.available/state` and native Run `hitl.responded` wakes. Draft staging remains private. A wake prompts a fresh authorized projection. Bind draft state to a stable server-issued opaque declaration revision, request, responder and field. Changing display labels or redacting a protected attachment cannot change that revision. A real declaration replacement invalidates the old binding, and a new request or user cannot recover another draft. Discard hidden IDs and revoke temporary object URLs on access loss. Human Decisions retains its paged row and timestamps; the transcript retains its own pending-delivery DTO. Redact protected IDs and metadata before either leaves Web. [Schema generator](../../web/scripts/generate-ask-human-json.ts) · [Decision history](../../web/lib/runs/human-decisions.ts) · [Run SSE](../../docs/api/async/web-runs.asyncapi.yaml)

T02 owns the shared valid/refused wire vectors. T05 extends the existing R1 contract test, which currently rejects v2, when the versioned parser and generated schemas are available. Consume those vectors in compiler/HTTP/MCP parity checks. T08 owns the database claim race, T09/T10 own recipient receipts, and the browser lane exercises user-visible recovery once. [HTTP contract parity test](../../scripts/validate-contracts.test.mjs)

**Rollout.** Expand schema and read models first. Add host capabilities separately for exact capture, publication, receiving file inputs, ranged media, shared storage, bundles and live preview. Writers intersect manager, host, owner and adapter/engine capabilities before opening a v2 question. Roll forward capable readers on every serving instance before enabling each producer. Reject unsupported versions without partially saving the answer. Deployments with old hosts keep v1/raw downloads. Existing artifact locators and Product pins remain readable. No synthetic source/hashes for old rows. Migration tests use a populated previous schema and rehearse concurrent old/new compatible readers. During rollback disable new producers, retain capable readers and workers for accepted/pending records, drain or reconcile outstanding work, and keep all valid holds. Revert an enablement flag independently of object deletion or DB downgrade.

**Operational recovery.** Bound every worker scan and retry. Use stable ordering with a cursor past held/unavailable rows, backoff and a retry deadline. Persist created/uploaded/verified/published/delete-pending witnesses across process death. Use an explicit state for a claimed external effect with unknown outcome. Reconcile by immutable identity. Operator actions expose safe status, retry/reconcile and counts; deletion requires the existing retention fence. Set per-project/per-principal staging reservations under a quota lock and per-host playback, capture and live slots under a host lock. Exercise simultaneous admissions across two workers and release resources on cancel, timeout, restart and reconciliation. Keep diagnostic logs and the operator-visible process-log viewer under separate access policies.

**Documentation owners.** Amend [Structured Ask](../../docs/system-analytics/structured-ask.md), [HITL](../../docs/system-analytics/hitl.md), [Scratch](../../docs/system-analytics/scratch-runs.md), [artifacts](../../docs/system-analytics/artifacts.md), [runtime objects](../../docs/system-analytics/execution-runtime-objects.md), [workspaces](../../docs/system-analytics/workspaces.md), [Product](../../docs/system-analytics/product-workspace.md), [review comments](../../docs/system-analytics/review-comments.md) and [external operations](../../docs/system-analytics/external-operations.md) in the relevant delivery. Add focused cross-domain decisions through [the ADR hub](../../docs/decisions.md). Register the four domains, coverage group, screens and ERD in their owner indexes as specified below. Update each screen’s data sources, empty/error states and keyboard behavior, and mirror the user-facing changes in EN/RU. Trace API changes into [session Web](../../docs/api/web.openapi.yaml), [supervisor](../../docs/api/supervisor.openapi.yaml), [external operations](../../docs/api/external/operations.openapi.yaml), [host events](../../docs/api/async/execution-host-events.asyncapi.yaml) and [Run SSE](../../docs/api/async/web-runs.asyncapi.yaml). X extends the respective Space/Librarian channels where they change. Update [configuration](../../docs/configuration.md), [deployment](../../docs/deployment.md), EN/RU public operator and user guides, screen references and translated messages alongside implementation.

## Database and supervisor migrations

The relations below are proposed. Allocate migration numbers on the integrated branch. Keep native questions, Product revision receipts and the artifact evidence ledger authoritative. Add physical storage and delivery records in the release that uses them.

| Release | Proposed records and constraints |
| --- | --- |
| F · publication | `media_publications` has a stable primary key, required originating Run, producer scope, intent key, request digest, source discriminant, reserved host object ID and recovery state. Make `(run_id,producer_scope,intent_key)` unique. A pending intent may precede the host catalog row. After verification bind a separate sealed `(run_id,object_id,generation)` composite FK to a matching unique key on `execution_runtime_objects`. Check positive generation, nonnegative length, lowercase SHA-256 and complete seal fields before publication. For Git captures require workspace generation, witness, path and side. Other producer variants carry their own attempt/turn identity. |
| F · uses and uploads | `hitl_media_uses` binds a native request, field, role and ordinal to exactly one typed immutable source witness. A live use additionally holds a matching FK to the publication or Product revision. Bind a live reference to its native parent and preserve the original authority witness for later disclosure. A cross-Run transfer to a recipient creates its own fenced materialization. Use same-Run FKs for respondent-owned stages. For directly referenced Product revisions store the native revision FK with its actual source Run/project. Permit a cross-Run reference only when both native source and destination policies allow it. Never copy a Product revision merely to bind it. Use a nonnullable scope key for form-level positions and a unique use per position. `hitl_media_uploads` binds request, field, responder, submission intent, request digest, publication and deadline. Unique `(request_id,field_id,responder_id,intent_key)` permits retry. A versioned draft row keyed by `(request_id,field_id,responder_id)` points to its current stage. Under the owner lock, compare the expected version, swap or clear the pointer, supersede its predecessor and bump the version. Claim requires the current sealed pointer. A partial unique `(request_id,field_id) WHERE state='claimed'` permits competing responders and one winner. Index references by object/publication for hold evaluation. |
| V · review | Extend the native feedback target with a discriminant, immutable revision/digest and validated oriented image coordinates. M adds time intervals once recording duration can be verified. Check coordinate and interval ordering. Reuse the feedback message/receipt uniqueness. Record baseline/actual and before/after roles as associations under the evidence producer, scoped to the compared revisions. |
| X · other owners | Add typed Librarian-card and Space-message association tables. Composite FKs bind card to conversation/segment and message to discussion. Pin the addressed recipient and Space scope generation. Introduce owner-scoped publication and storage for conversations without a project Run. Extend the source constraint to require exactly one native owner and apply per-owner partial unique intent indexes. Keep historical optional assignment, actor and message links nullable where the native schema allows deletion. Preserve the original attribution witness and recheck live grants. |
| S · physical copies | `media_storage_locations` holds publication, immutable profile revision, backend identity, explicit version/key, copy state, verified size/digest and retry time. Enforce unique physical generation. A composite FK from the publication's active-location pointer ensures that the location belongs to it. Compare-and-set the pointer after verifying the expected predecessor. Retire the old copy after leased readers finish or a grace period exceeding the enforced maximum stream lifetime. A lost producer copy and a verified shared copy can have different availability. |
| M and B · manifests | Pin manifest digest, algorithm, version, total bytes and parent seal. For large media, uniquely key chunk hashes by manifest and ordinal. Validate complete ordered byte coverage including the short final chunk before activation. For a bundle, uniquely key normalized path per manifest, bind member digest/length/type, require the entrypoint to be a listed member and retain members while the bundle is referenced. |
| L · live leases | `preview_session_leases` pins Run, reviewed profile revision, host, assignment epoch, lease generation, process obligation, start intent, slot and deadlines. Unique owner/start intent deduplicates retries. A partial unique host/slot index covers starting, ready, stopping and uncertain retirement. Persist host boot and process incarnation in supervisor SQLite. Consume a hashed browser handoff once by atomic update. Release capacity only on confirmed retirement. |

**Claims and cleanup.** Reserve quota before reading the body. Follow the native Scratch order of Run, Scratch, request and grant locks, then lock staged rows and catalog objects in deterministic ID order. Claim, retain, enqueue and record attribution in one transaction. The reference helper accepts pending objects, so check availability and exact seal again under the lock. Roll back all claims when one field fails. Network operations run after commit. Track upload states separately from the native decision. Reserve → uploading → sealed → claimed is the successful path. Release, supersede and expire are terminal for an unclaimed intent. A late host seal for any such intent triggers cleanup without changing the current draft. Delivery starts only from a committed acceptance. Pending, delivered and terminally refused come from the named consumer’s receipt. A sealed file or a completed form node alone cannot mark a downstream transfer delivered. Index pending work by `(next_attempt_at,id)` and staged work by `(expires_at,id)` with state predicates. Advance a bounded cursor past held rows. The current runtime sweep examines available/deleting objects. A staging reconciler must settle never-sealed reservations and release quota once. [Native locking](../../web/lib/scratch-runs/turn-completion.ts) · [Retention](../../web/lib/execution-host/runtime-object-retention.ts)

Worktree pruning releases the checkout while retained publications and their logical source authority survive. Explicit source-owner deletion has a separate transaction. Mark surviving cross-owner uses as tombstoned with their original internal witness, clear the live FK and remove the obsolete hold. Require a matching FK for live uses and an absent FK for tombstones. Preserve accepted decisions and attribution, redact inaccessible source metadata, and recheck all remaining holds before GC. Test reading Run A’s accepted history while deleting its referenced revision’s Run B. Before removing a logical owner, persist any outstanding physical cleanup obligation with immutable backend/version or host/process identity in a durable queue that survives owner deletion. Fenced workers recheck holds at deletion claim, including explicit compensation. Preserve tombstones until reconciliation confirms the effect. Replaying an old stop/delete must leave a replacement process or object generation untouched.

**Expand, enable and roll back.** Generate additive main-line SQL, journal and snapshot from Drizzle. Regenerate the ERD. Install SQLite changes before advertising the host capability. Leave legacy artifacts, Scratch rows, questions and Product revisions under their existing readers. Backfill only verifiable relationships in bounded, repeatable batches if a specific read path requires them. Before enabling writers, upgrade every serving reader, reconciler, sweeper and compensating deleter that can encounter new references. For rollback disable new writes and retain compatible readers, workers and hold checks until pending work is settled and retained history remains readable. [Database rules](../rules/database.md)

**Qualification.** Exercise a fresh database, the populated integration predecessor `0442_scratch_ambient_sources`, and `0452_r3_live_capture_provenance` with an existing Scratch credential and staged answer. Declare the required writer capability on each independent current-writer connection. Verify journal continuity, independent Brain migration state and `db:erd --check`. For every release that adds durable host fields, update both the fresh schema and the ordered predecessor migration in `supervisor/src/host-state.ts` (baseline `HOST_STATE_SCHEMA_VERSION = 23`). Atomically apply DDL and advance `PRAGMA user_version`. Boot a fresh registry and a populated prior on-disk registry, interrupt upgrade, reopen twice and recover existing object seals, outbox entries and pending command receipts. Compare both resulting schemas and verify a too-old binary refuses a newer file without mutation. Keep a compatible supervisor available on rollback. Database integration owns FK violations, competing claims, late seals, deletion races and schema upgrades. Real-host integration owns file or process identity and recovery. Browser journeys own disclosure and visible history. [Populated upgrades](../../web/lib/db/__tests__/migration-r3-media.integration.test.ts) · [Migration integrity](../../web/lib/db/__tests__/migration-journal-integrity.test.ts) · [Writer capability](../../web/lib/db/writer-capability.ts)

## Viewer, feedback and preview environments

Use one viewer in Structured Ask, Inbox, Human Decisions, Product revisions and Workbench Changes/Artifacts. Open the selected immutable revision on demand. A gallery shows authorized items in declared order with keyboard navigation, accessible names and a return to the originating field or file. Load only the active item, cancel superseded reads, and keep the selected revision and feedback draft when navigating. Compare before/after images on their recorded sides. An unsupported format offers the authorized original download. On a revocation signal, clear the loaded view, thumbnails and local object URLs. [Shared question card](../../web/components/hitl/structured-ask-card.tsx) · [Product viewer](../../web/components/product-workspace/result-workspace.tsx) · [Workbench artifact viewer](../../web/components/workbench/artifact-result-preview.tsx)

| Content | Representation and boundary |
| --- | --- |
| Image | Verify signature, decode under pixel/frame limits, apply orientation and serve a validated passive rendition. Preserve original bytes and digest. |
| Video | Use native controls with a timecode link. Support browser-playable WebM/MP4, surface codec refusal and allow download. For bounded clips, fetch once and seek locally. Larger recordings use authorized byte ranges and independent transfer budgets. |
| JSON, CSV and text | Escape text, bound bytes and nesting, limit CSV rows, columns and cell length. Render formulas as text. Mark partial displays and allow the original download. |
| PDF, archive and unknown binary | Offer the original download. The V release adds bounded sandboxed PDF page rasterization. Optional archive inspection lists bounded metadata without extracting files into the workspace. A reviewed HTML bundle follows the explicit publication contract below. |

Keep separate limits for upload/object size, display bytes, decoded pixels, document complexity, gallery count and concurrent reads. Initial whole-clip playback fits the existing 8 MiB verified response. The host object limit is 25 MiB. Large recording qualification measures first frame, seeks, verification I/O, concurrent reviewers and release after close. Preserve the original attachment response on every backend. [Response limits](../../runtime/object-integrity.ts) · [Host capabilities](../../supervisor/src/data-plane-capabilities.ts) · [Download policy](../../runtime/safe-download.ts)

### HTML representations

1. **Standalone document.** Reuse the existing sanitizer and opaque-origin sandbox for complete HTML within 64 KiB. The platform bridge supports element selection. External requests, author scripts and forms remain disabled. [Static renderer](../../web/lib/product-workspace/static-preview.ts)
2. **Static asset bundle.** Pin an entrypoint and manifest of normalized relative asset paths, digests, validated types and total expanded bytes. An isolated renderer resolves only listed local assets. Reject traversal, escaping links and manifest mismatches. Author JavaScript stays disabled.
3. **Scripted report.** Serve a sealed bundle, such as an interactive Playwright report, on a dedicated unprivileged origin under an explicitly enabled profile. Isolate storage by bundle/session, restrict subrequests to its manifest, and expire access. An application needing server-side execution uses the live session below.

### Annotations and agent feedback

Pin every annotation to the immutable revision and digest. Use a validated HTML element, an image point or rectangle in normalized oriented-image coordinates, a video time or interval in milliseconds, or the whole item. Validate geometry, decoded dimensions and duration server-side. Provide keyboard target selection and editable timecodes. Opening a successor keeps older comments on their original revision. Concurrent retries return the original receipt. Reusing the key with changed input conflicts. Scratch submits through its authorized message/receipt transaction. A read-only source can start a separately authorized linked Scratch. A review gate consumes feedback through its packet owner. A question claims its own answer. Retain attribution and source access when an agent receives the pinned target and comment. [Product feedback](../../web/lib/product-workspace/artifact-feedback.ts) · [Linked Scratch](../../web/lib/product-workspace/scratch-source.ts) · [Review comments](../../docs/system-analytics/review-comments.md)

### Live preview and capture

An authorized operator approves a versioned preview profile for a project and host class. Pin the command or image and configuration, declared target port, readiness check, allowed egress, resource limits, idle/absolute expiry and cleanup. Recheck trust, Run access and assignment when starting. The supervisor runs the application in a disposable sandbox with a read-only checkout. It persists launch intent before spawn and records observed process identity before declaring readiness. The Web broker owns one isolated browser context per review session and relays bounded HTTP and WebSocket traffic to that lease through the selected supervisor. It requires current Run and repository source access for viewing, logs and the relay. The separate one-use origin exchange applies to immutable interactive reports. [Preview environment contract](../../docs/system-analytics/preview-environments.md)

The review pane displays numbered viewport frames from the Web broker. A positional action carries the displayed frame ID; an obsolete frame yields the current frame and requires a new action. On **Capture**, the reviewer inspects the exact displayed PNG. The panel inside an editable Scratch conversation can add that frame to its draft. Scratch verifies its signed receipt and retains the exact PNG with viewport, frame, session and lease provenance when sending. An expired frame requires a new capture. A standalone tab starts a fresh review session with its own input and viewport, where the reviewer can inspect or discard a capture.

The lease ties routing and capture to the assigned process and records enough identity for cleanup after an interruption.

```mermaid
sequenceDiagram
    actor R as Reviewer
    participant W as Web
    participant H as Assigned supervisor
    participant B as Isolated browser
    R->>W: Start approved profile
    W->>H: Fenced launch under durable lease
    H-->>W: Process identity and readiness
    R->>W: Open isolated session with current source access
    W->>B: Create clean context for the lease
    B->>W: Request registered application resource
    W->>H: Relay request through the selected service
    W-->>R: Numbered viewport frame
    R->>W: Apply positional input with displayed frame ID
    R->>W: Capture exact frame into Scratch draft
    W-->>R: PNG and signed capture receipt
    R->>W: Send confirmed attachment through Scratch
    W->>B: Close session on stop, expiry or loss of access
    W->>H: Retire exact owned process
    H->>H: Reconcile outstanding lease and cleanup on restart
    H-->>W: Retirement receipt
```

## Specification owners and traceability

T01–T03 establish the F contracts and register the following four behavior owners under `docs/system-analytics/` and the shared `r3-files-media-traceability.md` matrix. The matrix below is the planning input. At implementation the canonical articles each declare their IDs once. The matrix links each ID to its owning section, task and primary test. Keep the articles in R5 order: Purpose, Domain entities, State machine, Process flows, Expectations, Edge cases, Linked artifacts. Link persisted entities to the relevant ERD. Each Expectations bullet states one observable invariant. Exceptional refusals go under Edge cases with the actual error code and HTTP/native outcome.

| Canonical article | Boundary and existing owners to link |
| --- | --- |
| `media-questions.md` · MQ | Per-field references, responder stages, native delivery and channel capability. Structured Ask and HITL retain their v1 grammar and native acceptance policy. Scratch, Flow, task, specialist, Librarian, Space and external operations own their continuation or grant. |
| `media-publications.md` · MP | Exact capture, seals, publication, holds and storage profiles. Link the existing runtime-object lifecycle, host command/event authority, Git/worktree ownership, artifact catalog and Product revision receipts. |
| `media-review.md` · MRV | Authorized representations, viewer selection, evidence roles, review targets and recordings. Link Workbench, Product, review comments and the Flow evidence ledger. |
| `preview-environments.md` · PVE | Static HTML compatibility, bundle publication, origin sessions, live workload leases and displayed-frame capture. Link Product HTML, project configuration trust and execution-host workload/process contracts. |

Lanes identify the entry point for each primary test. DB uses the Web real-Postgres integration project. Host uses the real supervisor integration lane or Web execution-data lane with an addressed supervisor. Browser uses the applicable R1, Product, Workbench, review or execution-data Playwright project. Live uses the opt-in real-adapter lane. Provider uses the native integration fixture with a real S3-compatible service. Gateway uses a real browser and a deployed isolated origin. A single journey can witness several outcomes with distinct assertions. Each advertised deployment topology requires its own qualification.

| ID | Contract and observable outcome | Enforcing tasks | Primary test and lane | Status |
| --- | --- | --- | --- | --- |
| MQ-01 | F · The advertised grammar round-trips each supported v1/v2 envelope; an incompatible package/owner/host refuses before opening a v2 request. | T01, T05 | CT-MQ-01 · generated grammar/MCP and package contract | Implemented |
| MQ-02 | F · A field resolves its task, Brain revision, exact file or new-side hunk through the source owner. An unchanged tracked file opens its witnessed contents. An obsolete witness cannot open a different revision. | T05, T11 | E2E-MQ-02 · execution-data browser with real Git | Implemented |
| MQ-03 | F · Reload recovers only the current stage for the same responder, request and field. Competing tabs use a versioned replacement so stale writes leave the current stage intact. Capacity is reserved before reading; over-budget streams, including bodies without a declared length, cannot create a seal. | T04, T08 | IT-MQ-03 · DB plus bounded HTTP upload | Implemented |
| MQ-04 | F · First acceptance atomically binds the submitted seals and answer; optional omission succeeds. Concurrent answers and lost responses yield one accepted payload with the original responder. | T08 | IT-MQ-04 · two independent DB sessions | Implemented |
| MQ-05 | F · Replaying the winning Scratch answer reaches the same continuation with the pinned file. A real runner returns a fact present only in those bytes. Native image capability separately requires a visual-only fact on that adapter/model. | T09, T12 | QL-MQ-05 · live configured adapter; record file and image mode separately | Implemented |
| MQ-06 | F · A direct Flow ask resumes its exact attempt and prompt ordinal once, with a verified resource that the recipient can read after restart. | T10 | IT-MQ-06 · Flow-node question and supervisor | Implemented |
| MQ-07 | F · A package form stores the canonical ID under its native output. Only its declared downstream consumer receives a materialized file with the same digest. | T05, T10 | IT-MQ-07 · real two-node Flow | Implemented |
| MQ-08 | F · Browser history projects the same accepted answer and actual delivery state in Inbox, Run and Human Decisions; after revocation protected identifiers, labels, counts, and preview bytes disappear under current authorization. | T11, T12 | E2E-MQ-08 · R1/Run browser, mixed grants and two accounts | Implemented |
| MQ-09 | X · A task clarification delivers to the directed successor, triage recipient or original operational Run identified by the native trigger. A different Run cannot adopt its resources. | T17 | IT-MQ-09 · task/operational DB dispatch | Implemented |
| MQ-10 | X · Specialist input attests the admitted assignment and input revision/digest; a competing revision cannot consume that file. | T17 | IT-MQ-10 · specialist assignment DB/integration | Implemented |
| MQ-11 | X · Private owners requeue the same Librarian card or the authorized next Space turn. Exercise each native owner with its actual recipient and prove a stale Space generation/context is refused. Enable each owner independently. | T18 | IT-MQ-11 · Librarian and Space native DB suites, separately titled owner cases | Implemented |
| MQ-12 | X · A personal client stages/reads only within its exact media grants and uses native answer authority. A browser-only decision rejects a new token answer while authorized replay preserves first attribution. | T19 | IT-MQ-12 · external HTTP and stdio MCP backed by the native owner | Implemented |
| EDGE-MQ-01 | F/X · Revocation or an epoch change between acceptance and dispatch withholds the transfer and records the native pending or terminal reason. The accepted answer survives. | T09, T10, T17, T18 | IT-EDGE-MQ-01 · DB with resumed/reallocated supervisor | Implemented |
| MP-01 | F · Capture binds one exact workspace, witness, Git side and regular file. Added, deleted, renamed, modified and untracked selections yield the expected blob/bytes or an explicit stale/absent-side refusal. | T06 | IT-MP-01 · Host and Git | Implemented |
| MP-02 | F · Named producer output becomes addressable from the exact attempt or turn only after a matching seal event. A lost ACK recovers the same publication; changed bytes under its intent conflict. | T04, T06 | IT-MP-02 · Host receipt/event replay | Implemented |
| MP-03 | F · A retained publication survives checkout removal. A currently authorized history reader gets the original generation/digest; source deletion or removal of the original grant withholds the reference while preserving the accepted decision. | T07, T12 | IT-MP-03 · addressed supervisor HTTP after worktree removal | Implemented |
| MP-04 | F · Claim and GC serialize on the object generation. Abandoned staged bytes become collectible after grace; a winning answer hold prevents all cleanup paths from deleting them. | T04, T08 | IT-MP-04 · runtime-object retention with concurrent DB transactions | Implemented |
| MP-05 | F/S · The selected named profile stays pinned per publication. A filesystem-only installation completes the F journey with Web and supervisor using disjoint filesystem roots. | T12, T20 | IT-MP-05 · split-service execution-host lane | Implemented |
| MP-06 | S · A private shared generation is readable only after a verified write-once receipt. Reconciliation after interrupted upload or lost ACK cannot publish different bytes. | T20, T21 | IT-MP-06 · Provider, process restart and conditional write | Implemented |
| MP-07 | S · With producer A stopped, authorized Web reads and authorized materialization on B recover the same sealed bytes. A wrong receiving assignment refuses materialization. | T22 | IT-MP-07 · Provider and two supervisors with independent roots | Implemented |
| MP-08 | S · A profile move switches the pointer only after destination verification. Retirement observes active holds; restoring the catalog and byte generation retrieves the same digest. | T23 | IT-MP-08 · Provider move/restore with active reader | Implemented |
| EDGE-MP-01 | F · An additive rollout reads old rows and reconciles previously accepted new rows while new writers are disabled; no fabricated hash, dangling attachment or lost hold. | T02, T04, T12 | IT-EDGE-MP-01 · populated migration and recovery DB lane | Implemented |
| MRV-01 | F · Preview authorizes and validates a passive representation before exposing bytes. Invalid raster data or excessive dimensions fail explicitly. Original 200/206 downloads retain the existing safe headers. | T07 | E2E-MRV-01 · execution-data browser with real supervisor | Implemented |
| MRV-02 | F · Selecting a field/file opens its specific representation on demand. Paste/drop/picker lead to the same scoped draft; returning focus or changing the view preserves unsent input. | T03, T11 | E2E-MRV-02 · R1 and Workbench browser | Implemented |
| MRV-03 | V · JSON/CSV/PDF viewers enforce parse, row/page and decoded resource bounds. Malformed, partial and opaque cases produce the declared state or authorized download. | T13 | E2E-MRV-03 · Workbench/Product browser with bounded-decoder and isolated PDF companion lanes | Implemented |
| MRV-04 | V · The gallery admits only authorized immutable revisions; side-by-side comparison keeps the chosen baseline/actual pair and their orientation while navigating. | T14 | E2E-MRV-04 · Product/review browser under mixed grants | Implemented |
| MRV-05 | V · Native feedback pins a validated HTML element or oriented-image region to one revision. Retrying converges on one feedback receipt. Reopening a successor leaves the original target intact. | T15 | E2E-MRV-05 · review browser and original Scratch/review recipient | Implemented |
| MRV-06 | V · An explicitly produced visual role can supply its declared Flow evidence. Uploading an answer or opening a playable clip cannot change artifact validity or a failed verdict. | T16 | IT-MRV-06 · Flow evidence/gate DB | Implemented |
| MRV-07 | M · Requested successful and failed Playwright runs publish finalized named clips. An incomplete output cannot publish; the verdict retains its separate receipt. | T24 | QL-MRV-07 · real browser context and named producer | Implemented |
| MRV-08 | M · A supported bounded clip opens and seeks locally. The UI indicates an unsupported codec and provides original download. Advertise audio/poster/timecode controls only for qualified profiles. | T25 | E2E-MRV-08 · actual browser decode and seek | Implemented |
| MRV-09 | M · Large media can be admitted and sealed under its own cap. Each delivered browser range verifies its chunks and scales I/O with bytes requested, including open-ended and suffix seeks. | T26, T27 | QL-MRV-09 · measured browser/Host and Provider, cold/warm and concurrent | Implemented |
| EDGE-MRV-01 | M · On corruption or cancellation a reader releases its bounded slots and emits no bytes from an unverified chunk. An invalid range yields 416. | T26, T27 | IT-EDGE-MRV-01 · Host/provider cancel and integrity fault | Implemented |
| PVE-01 | F/B · A historical standalone HTML revision preserves the sanitized 64 KiB profile and published element targets. Local raster assets require the explicitly supported profile and pinned dependency. | T07, T28 | E2E-PVE-01 · Product artifact review browser | Implemented |
| PVE-02 | B · A sealed multi-file report resolves only normalized manifest members of exact generations. Playwright report navigation loads its declared JS/CSS; missing, changed or escaping members refuse. | T28, T29, T30 | E2E-PVE-02 · Gateway with real published report | Implemented |
| PVE-03 | B · A reviewer-bound one-use exchange grants a dedicated preview origin. Two sessions cannot see each other's storage or cookies; expiry or revocation denies subsequent member reads. | T29, T30 | E2E-PVE-03 · Gateway, two browser sessions and two origins | Implemented |
| PVE-04 | L · Start/stop requires project admin or owner workload authority and the reviewed profile revision. Changing that profile invalidates approval. Viewing requires current Run and repository source access, including for a member without workload authority. | T31 | IT-PVE-04 · DB and addressed Host capability/trust | Implemented |
| PVE-05 | L · Fenced admission consumes one host slot per lease and exposes Ready only after the declared health probe succeeds for the exact workload incarnation. | T31, T32 | IT-PVE-05 · Host concurrent starts and readiness probe | Implemented |
| PVE-06 | L · HTTP and WebSocket requests stay bound to the registered service and reviewer session. Authority loss closes an open socket; reconnect cannot renew a revoked session. | T33 | E2E-PVE-06 · browser reloads an updated module over the named WebSocket fixture protocol on the live addressed service | Implemented |
| PVE-07 | L · Positional input requires the current frame. Confirming a numbered frame attaches its PNG to the current draft with matching session, frame and viewport. A dismissed or expired capture sends nothing and the typed draft survives. | T34 | E2E-PVE-07 · frame-bound input and exact capture | Implemented |
| PVE-08 | L · Expiry, terminal Run or explicit stop retires the owned process and route. A stopped receipt fences an overlapping Start, and lease expiry reaps a disconnected browser session. Restart reconciles orphaned capacity without killing a replacement PID/port. Retained evidence still opens. | T32, T35 | QL-PVE-08 · local production Web and addressed-host interruption, retirement receipts and abandoned browser cleanup | Implemented |
| EDGE-PVE-01 | B/L · A deployment missing the isolated origin or required host isolation does not advertise interactive access. Existing filesystem previews remain usable. | T29, T31, T35 | IT-EDGE-PVE-01 · capability/readiness with incomplete deployment | Implemented |

**Registration.** In T01–T03 register `r3-files-media` in `scripts/validate-requirement-coverage.mjs` with these four documents, prefixes `MQ, MP, MRV, PVE`, this full plan, the new traceability file, and actual test roots (`web`, `supervisor`, `mcp`, `scripts`, plus any new gateway test package). Match implementation tasks T04–T35. Register the same documents/matrix in the analytics groups of `scripts/validate-docs-indexes.mjs` and in the system analytics README. Add a root `validate:r3-media-coverage` command to the required documentation or contract gate and cover its registration with the existing validator fixtures. Seed all high-level IDs as Planned on registration so every future implementation task already has an owner. The plan remains the implementation task source; the analytics articles and matrix own behavior/proof after T03.

Use `- **PREFIX-01:**` in Expectations and `**EDGE-PREFIX-01:**` in Edge cases. Keep the five matrix columns exactly as above when moving the rows. Mark rows Implemented only after the actual primary case runs at the claimed boundary. The validator detects IDs in literal `describe`/`it`/`test` titles in collected source files and matches planned task headings. Merely mentioning an ID in a comment or observing fixture registration cannot establish coverage. Preserve provider, adapter and deployed-topology receipts separately from validator success. Register new owner screens/ERDs/OpenAPI services/AsyncAPI channels in the corresponding indexes and validator as they land.

**Specification freeze by release.** Before the first production change in each row, obtain and record the owning contracts, relevant state transitions, exact wire/DB fields and error reasons, admission and disclosure rules, retry/cleanup owner, and a named normal-entry assertion and primary lane. For an implementation slice, capture its RED at the parent revision before the production edit. For a documentation-only slice, validate the specification and leave the implementation row Planned. Apply F at T01–T03, V before T13 (viewer budgets, immutable anchors, evidence roles), X before T17 (owner/channel grants, native envelopes/receipts/retention), S before T20 (versioned profile, sealed receipt, copy and cleanup), M before T24 (recording completion, codec capability, chunk format, budgets/ranges), B before T28 (static profile vs explicit manifests/origins) and L before T31 (approved command, isolation, lease, route and capture). Opening a later-release article in T01–T03 records its planned invariants. Its wire vectors, migration and acceptance fixtures are frozen at the owning release before changing behavior. A release may qualify its enabled subset independently; update the live matrix for each capability. Small-clip playback depends on T24. Image/video feedback depends on T15, shared large-file proof on T22 and the live session gateway on T29.

## Tasks

Each task names its primary code or documentation owner. New modules belong beside that owner. The diagnostics named per task use the severity and redaction policy in Settings. For documentation-only tasks use validator output. For UI changes use existing feedback and server diagnostics. Requirements are accepted through the gates below. Commit only coherent, verified changes at each checkpoint.

### F · define the contract

- [x] **T01. Specify declarations and native outcomes.** Update Structured Ask/HITL analytics, public grammar and the owner matrix. Declare the F MQ/MP/MRV/PVE IDs and state transitions in their owning specifications. Register the complete Planned matrix. Define v1/v2 discovery, DTOs, defaults, field limits, engine floor, exit states, scope/recipient checks and public refusals. Pin accepted/refused vectors, including all distinct error branches, to their owning specification. Reuse fixtures across the generated schemas and transports. Owners: `web/lib/structured-ask.ts`, `web/lib/services/agent-question-contract.ts`, `web/lib/flows/artifact-validate.ts`, `web/scripts/generate-ask-human-json.ts`. T05 acceptance starts with a valid v2 declaration submitted through a supported producer. On the parent it fails to open the question. At GREEN it creates one question and resolved author media under that same assertion. Keep strict v1 compatibility as a separate regression vector. Documentation-only commits can run conformance checks against advertised v1; register new vectors as Planned until their RED/GREEN implementation slice. Diagnostics: schema version, field type and validation outcome.
- [x] **T02. Specify data, wire and upgrade.** After T01, document ownership, locking, stage/claim/expiry, worker receipts, authority, stale/removed sources and reference holds. Define request/response/error examples in the Web, supervisor and external specs, and canonical event/SSE contracts where observable. Identify new media projection/receipt data in `web/lib/db/schema.ts`, DB/ERD docs and host capability contract. Add a focused ADR using the next free number. Freeze F using the operation registry and migration design above, including exact wire vectors, PostgreSQL/SQLite predecessors, privacy projections, disclosure checks and version negotiation. Specify mixed-version upgrade, rollback and GC ordering. Later releases own their detailed freezes. Diagnostics: contract parity and migration lineage checks.
- [x] **T03. Specify UX and qualification budgets.** After T01, update the Inbox, Run inspector, Scratch, Workbench and Product screen contracts. Record EN/RU keyboard, paste, pending/retry, focus, narrow layout and first-open network expectations. Establish sample corpus (ordinary screenshots including transparency/orientation, changed files, JSON, HTML, invalid/corrupt inputs), byte/pixel/complexity limits and operator-tunable quotas. Freeze numeric limits and their settings with a fixture at the limit and one beyond, and record an observable refusal for each. Owners: `docs/screens/`, `web/e2e/r1-structured-ask.spec.ts`, `web/e2e/product-artifact-review.spec.ts`. Diagnostics: safe fixture IDs, caps and rejection category.

### F · publish, capture and preview

T04 evidence on Node 24.22.3. The populated PostgreSQL predecessor first refused the ledger operation because the table did not exist. The media-publications migration (now `0443_r3_media_publications`) preserved the prior object and enabled a pending publication. The focused Web integration run passed 14 cases across upgrade and retention, including both lock orderings and active-stage expiry. The focused host integration run passed 24 cases on SQLite v23. The existing real-supervisor runtime-object lifecycle suite passed 25 cases against the new Web schema. The migration journal and Web typecheck passed. These are local fixtures.

- [x] **T04. Add additive storage and receipt bindings.** After T02–T03, implement Run publications, immutable seal pins, source/use associations, staged claims, grace/hold references and uniquely keyed intents in `web/lib/db/` and `web/lib/execution-host/{runtime-object-evidence,runtime-object-holds,runtime-object-retention}.ts`. Share the deletion guard with direct Scratch compensation. Prove migration parity for fresh/populated PostgreSQL and supervisor SQLite, including receipts on restart and forward-only rollback compatibility. Own the two-connection hold/GC interleaving, write-once seal and SQL/snapshot/journal/ERD checks. T08 exercises competing native answer claims. Diagnostics: transition, hold reason, counts.
- [x] **T05. Wire declarations and source resolution.** After T01,T04, extend validation, generated ask schemas, MCP producer dispatch, package binding and capability negotiation. In `web/lib/services/structured-ask-references.ts` and `web/lib/runs/external-worktree.ts`, project both header and field references including literal unchanged files; keep native v1 patch/hunk behavior. Use T06’s publisher for the integrated named-output path; T05 can exercise a presealed publication. A missing named upstream publication fails before opening the question. Exercise wrong project, withheld Brain revision, dirty witness, older engine/client/host. Diagnostics: resolution kind and safe refusal.
- [x] **T06. Publish outputs and capture exact worktree sides.** After T04, extend the selected host path via `web/lib/execution-host/workspace-review.ts`, `runtime/workspace-change-preview.ts`, `supervisor/src/{workspace-change-preview,workspace-output-object}.ts`, host command/event replay and the scoped publication tool. Compare pre/post read identity and publish once per intent with verified size and hash. Test rename with different old/new names, binary addition, deletion, changed image, untracked item, clean file, stale generation, excluded files and a lost ACK on an actual supervisor. Diagnostics: command identity, side, evidence generation and recovery outcome.
- [x] **T07. Implement passive representations.** After T03,T04,T06, add an authorized media reader adjacent to `web/lib/execution-host/runtime-object-response.ts` and the artifact payload handler. Derive access and media type, decode raster content within quotas, serve escaped bounded text/JSON and reuse Product static HTML for complete eligible files. Provide typed refusals, derived-image provenance and original download. Test spoofed MIME, decode limits, missing host and late access loss. Verify unchanged forced-download behavior including ranges. Diagnostics: representation, bytes and refusal code.

T05 evidence on Node 24.22.3. The native v1-only writer refused the v2 fixture before the change. The authenticated Flow route now opens one v2 question with a presealed same-Run publication on a qualified fixture host and replays its original receipt. Foreign and missing publications fail before the native request is written. Older hosts return the typed version refusal. The generated MCP contract passed 18 focused tests and the compiler/runner passed 54 focused tests. PostgreSQL and real Git fixtures verified nested task and exact Brain references, hidden sources, literal unchanged files and stale witnesses. An addressed supervisor fixture also read a pinned file by literal path. Package authoring validates the 3.17.0 floor. At this checkpoint product admission still advertised engine 3.16.0.

T06 evidence on Node 24.22.3. The addressed supervisor's worktree capture first returned 404. It now seals the selected regular file, refuses stale witnesses, publishes one canonical event and returns the same receipt after restart. The Git fixture covers base, index and worktree, including distinct old/new names, missing sides, binary and excluded paths. The split-root Web fixture exercises same-origin publication, a scoped Flow output declaration, the accepted event and finalized receipt. Unlisted producer output is refused. Changing an already used intent conflicts. Full release qualification is T12.

T07 evidence on Node 24.22.3. The raster fixture accepts a decoded PNG and refuses a truncated PNG and SVG declared as PNG. Chromium and the real addressed supervisor passed all six scoped browser cases. They rendered verified raster, refused a misdeclared raster, used the Product sanitizer for HTML and preserved the original 200/206 download. The addressed PostgreSQL fixture revoked membership after the supervisor produced its response and before Web returned bytes. Web returned 404 after revocation and 503 while the configured supervisor was unavailable. Workbench UI integration is tracked in T11.

### F · answer and consume

- [x] **T08. Stage and claim a human upload.** After T04–T05, add browser stream intake/draft endpoints alongside native question routes and use `web/lib/scratch-runs/{request,attachments,structured-question}.ts`. Implement the private reserve, bounded PUT, restore and abandon contract. Reserve before reading, enforce streaming size/count budgets, allow remove/replace and safe restart. The same key with changed bytes conflicts. Verify competing responders, two tabs replacing/removing the same draft, lost reserve/submit replies, delayed seal after replacement, rollback, removal vs claim and orphan reclamation with a real database. Diagnostics: stage, retry class and claim/cleanup counts.
- [x] **T09. Deliver through Scratch.** After T08, use the common host input/materialization contract frozen in T02. Persist the accepted association in the same message/answer transaction, pin opaque prompt resources and resolve them on the host in `supervisor/src/prompt-runtime-objects.ts` and reconcile the original command. Cover duplicate sends, checkpoints, terminal refusal, recipient access loss and epoch change in `web/lib/scratch-runs/__tests__/scratch-steering.integration.test.ts`. Test an omitted optional field and bytes from an uploaded sample. Diagnostics: queued/accepted/settled receipt identities.
- [x] **T10. Deliver through both Flow paths.** After T05,T08, extend `web/lib/services/{flow-node-answer,hitl}.ts`, `web/lib/flows/runner-agent.ts` and `web/lib/flows/graph/runner-graph.ts`. For direct asks bind resources to the exact attempt and prompt ordinal. For a declared form persist only typed references in its native input/vars; add an explicit typed consumer binding so only a declared recipient gets a locally readable resource. Cover agent and supported workload inputs, retry, rework and successor reassignment. Fail unsupported consumers at validation. Exercise an actual two-node form→consumer package and a separate resumed direct ask. Diagnostics: attempt, prompt ordinal, disposition and input binding.
- [x] **T11. Connect the same viewer and input controls across surfaces.** After T05,T07–T10, integrate `web/components/hitl/structured-ask-card.tsx`, `web/components/workbench/{code-view,artifact-result-preview}.tsx`, `web/components/product-workspace/result-workspace.tsx`, `web/lib/runs/{human-decisions,structured-ask-transcript}.ts` and the native Run/Inbox projections. Add picker/drop/paste, progress/removal/retry, plus non-pointer alternatives; first-open fetch, fit/100%, original download, before/after and draft preservation. Bind the browser draft to the immutable declaration fingerprint and prove that permission-sensitive projections do not clear unrelated inputs or reveal a hidden count. Test revoked/foreign items hidden before pagination, keyboard navigation, reload and live receipt updates using the shared stream. Diagnostics: existing mutation/authorization outcomes, no client content logging.
- [x] **T12. Qualify and enable F.** After T06–T11, extend the actual R1 and execution-host browser fixtures and opt-in live lane. Run the F journey below, inspect the accepted record/receipt and confirm exact bytes at the resumed recipient. Prove history after worktree removal and eligibility after revocation. Ship flags/capability advertisement only for passing combinations, operator configuration and bilingual guides. Diagnostics: qualification receipts and adapter/host versions. **First shippable release.**

T08–T09 evidence on Node 24.22.3. The native v2 answer initially failed validation and the resumed ACP prompt lacked its file resource. Real PostgreSQL and the addressed supervisor verified reserve replay, private reload, a bounded upload without Content-Length, competing draft replacements, rejection of a delayed seal, rollback after a claimed write, and retry of the first answer. The retention lane verified release of an expired staged generation and protected the winning hold. The real supervisor's ACP fixture read the exact submitted image after resume. The fenced recipient refused the wrong epoch. After a grant was withdrawn, native dispatch kept the accepted answer queued and issued no prompt. The same receipt delivered after authorization returned. A v2 answer without the optional image resumed without a file claim. The live adapter/model fact and vision checks remain T12 qualification gates.

T10 evidence on Node 24.22.3. A browser stage initially refused a valid checkpointed Flow owner. The real direct Flow integration recreated the supervisor after the answer was accepted and promoted its retained continuation through the scheduler. It read the exact file at ordinal 1 on the original attempt under the next epoch, issued two prompts total, and replayed the delivered receipt. The real two-node package fixture consumed the sealed sample from an explicit input binding and retained the exact attachment ID in form vars. A host workload read its declared file, refused writes to that materialization and rejected an undeclared alias. At the T10 checkpoint the fixture opted into the future engine floor.

T11 evidence on Node 24.22.3 and Chromium. The addressed Scratch fixture opened the sealed author raster only after keyboard activation at a narrow viewport. It pasted a correction, reloaded the sealed stage and choice, then submitted one answer. The browser observed accepted history and the ledger recorded one file claim and one continuation. A separate addressed Workbench fixture read both exact sides without a new publication and refused a stale witness. The PostgreSQL and addressed-host fixture then removed the disposable Git worktree. A second project member retrieved the original seal digest and was denied after revocation. The full native-owner and browser rollout qualification remains T12.

T12 adapter evidence. In the real supervisor lane on Node 24.22.3, Claude ACP 0.23.1 with `claude:claude-sonnet-4-6` opened Structured Ask v2. Chromium submitted a generated JSON sample after the originating turn. An explicitly approved one-time native read was bound to the sealed object generation. The agent returned the sample-only value and the database recorded one delivered file claim. This qualifies file resources for that pair. Inline image capability remains unadvertised.

T12 Inbox evidence. The addressed Chromium test first exposed another
user's open project Scratch question in the private Inbox. The queue now
checks the conversation owner before counting or projecting the question.
The same test passed with two accounts and reopened the owner's sealed
draft in Inbox, then recovered the exact accepted correction from Run
decision history. The populated PostgreSQL upgrade from
`0442_scratch_ambient_sources` applied the R3 migrations and retained the
old answer and line-anchored thread without fabricating an attachment or
answer-media use. [Populated upgrade](../../web/lib/db/__tests__/migration-r3-media.integration.test.ts)

The same browser journey opens an unchanged tracked file and an untracked
change's new-side hunk and follows the project task key. The Brain link opens
the earlier pinned revision after the record has advanced. Legacy-local
Scratch now records its exact launch commit on its workspace, and the
populated upgrade copies the existing native launch commit onto older
workspace rows with a missing base. No worktree read is required to backfill
that commit.

F qualifies the single-machine deployment with independent Web and
addressed-supervisor processes and disjoint roots. No shared worktree mount
was used. A physically separate pair remains a deployment qualification
for any two-machine claim.

### V · richer review

- [x] **T13. Implement bounded data/document viewers.** After T12, freeze V viewer bounds, targets and evidence semantics before the first V behavior change. Extend Workbench and Product preview components. Reuse Shiki, diff and `web/components/workbench/{markdown-rich-view,mermaid-diagram}.tsx`; render JSON tree/raw and CSV/TSV table/raw with keyboard controls and bounded search/sort. Implement isolated PDF page rendering with resource limits; opaque/archive files always have authorized metadata/download. Evaluate a bounded archive directory listing with member-count/name/size limits and no extraction. Default SVG to isolated/download or a qualified passive derivative. Test malformed inputs and reader cancellation. Diagnostics: decoder version, bounds and outcome.
- [x] **T14. Add gallery and pair selection.** After T12 and the V specification freeze in T13, extend `web/components/board/evidence-graph-section.tsx`, `web/lib/queries/evidence-graph.ts` and Workbench/Product panels. Select immutable authorized items and baseline/actual pairs, zoom/pan, transparent background and stable navigation. Preserve pagination and source filtering for mixed visibility. Assess slider as a lower-cost follow-up to side-by-side; defer overlay until cross-size/orientation behavior is defined. Diagnostics: authorized query/thumbnail budgets and stale selections.
- [x] **T15. Attach feedback to an exact image region.** After T14, implement discriminated anchors in `web/lib/product-workspace/{artifact-target,artifact-feedback}.ts` and `web/lib/review-comments/{anchor,service,feedback-packet}.ts`. Preserve HTML selection and Git anchors. Test turn/role attribution, resize/orientation, stale targets, same-run versus linked Scratch and denied rework with native domain transactions. Diagnostics: anchor type, pinned revision and delivery outcome.
- [x] **T16. Publish visual evidence roles.** After T06,T14–T15, bind named outputs and before/after/baseline/actual roles in `web/lib/flows/`, `web/lib/projector/artifact-projector.ts` and `web/lib/run-results/artifact-manifest.ts`. Exercise positive, stale and failed evidence cases in an actual Flow, including an uploaded image that cannot satisfy a required gate by itself. Document V and qualify via the Product/review browser journey. Diagnostics: producer, role, validity and gate decision separately.

V evidence on Node 24.22.3. Chromium and the addressed supervisor compared
two sealed images, loaded raster bytes only after selection and opened the
CSV table and Raw modes. The Linux Poppler qualifier rendered two different
pages with bounded output from an isolated process, refused malformed input
and honored cancellation. Archive inventory, overlay and slider controls
remain candidates after the side-by-side viewer. The addressed producer pins
its declared visual role while creating no native gate artifact. Actual
Flow runs passed a gate for current evidence and failed it for stale and
failed evidence. The evidence graph displays the role alongside native
validity.

A Chromium reviewer placed a rectangle, resized to 414 px and sent the
feedback through the original addressed Scratch conversation. The native
message and exact oriented/original seal persisted together. Retrying returned
the same message. Reopening the same image restored the saved region. The Flow
integration rejected a foreign reviewer and incorrect image generation, then
composed one accepted image comment into the existing rework evidence. A
linked Product Scratch uses its native source Run relation for the same media
authorization. Timecode feedback remains an optional recording increment.

### X · additional question owners and personal clients

- [x] **T17. Extend task and specialist continuations.** After T12, freeze X grants, private owner relations and native receipts before enabling each channel. Work through `web/lib/agents/{launch-contract,triggers}.ts`, `web/lib/services/assignment-question-response.ts` and `web/lib/specialist-assignments/flow-question.ts`. Attach to the intended recipient Run or input revision only, with explicit materialization across Runs. Verify triage, same-Run operational and successor-Run variants independently. Diagnostics: owner, directed receipt and materialization outcome.
- [x] **T18. Extend private and Space conversations.** After T12 and the X specification freeze in T17, use `web/lib/librarian/{questions,runtime}.ts` and `web/lib/spaces/conversations.ts`. Introduce private-owner storage/retention scope before enabling uploads outside a project Run. Bind Space project selection and scope generation, honor mixed grants, prove exact private requeue or new Space turn on restart. Repository/file selectors require an authorized source Run. Diagnostics: native owner, generation and requeue receipt.
- [x] **T19. Introduce external media discovery/transfer and answer scopes.** After T12 and the X specification freeze in T17, enable each covered native owner only after its own gate passes (T18 for Space/Librarian). Extend `web/app/api/v1/ext/`, `web/types/token-scopes.ts`, `web/lib/services/human-hitl-authority.ts`, `mcp/src/tools.ts`, docs, account grants UI and mirrored tool schemas. Exercise scoped publication, allowed personal reads/upload/answer, browser-only response, replay, revoked/foreign source, limits, hidden counts and old v1 clients over actual REST and MCP transports. Diagnostics: credential channel, scope outcome and transfer receipt.

X native owner qualification exercised the task successor and triage, an
addressed operational continuation, the addressed specialist's pinned input,
the private Librarian requeue and the exact next Space turn. The Space
journey opened the declared source Run's tracked file and author's sealed
output, rejected stale scope and consumed the reply digest on its native
recipient. The personal REST and compiled MCP journey used the same native
handlers and verified sealed bytes, exact grants, hidden drafts, browser-only
refusal and historical attribution. The release-wide regression,
cross-machine and real-vision gates remain tracked separately.

### S · optional shared backend

- [x] **T20. Define and configure named storage profiles.** After T12, freeze S profile, versioned receipt, access, cleanup and migration contracts. Add versioned config, startup capability/readiness checks and scoped credential references in Web, supervisor, `deploy/maister.env.example` and deployment docs. Pin profile per object location. Test filesystem-only install and independent manager/host credentials against a real private S3-compatible test service. Diagnostics: profile ID, supported operations and safe readiness codes.
- [x] **T21. Publish and reconcile shared generations.** After T20, extend host/runtime publication and `web/lib/execution-host/runtime-object-evidence.ts` with conditional writes, verified receipts and resumable reconciliation. Exercise conflict, lost ACK after upload, partial multipart upload and cleanup, changed bytes on retry and interrupted cleanup worker. Verify data against an actual storage provider. Diagnostics: phase, sealed sizes, retry count and receipt IDs.
- [x] **T22. Read offline and materialize at B.** After T21, implement Web's authorized versioned reader and supervisor-side recipient-local transfer. Stop supervisor A before Web's read, deliver the same digest to B on a newly authorized assignment, deny B with the wrong assignment, then revoke a reader during transfer. Cover timeout and unavailable-store states. Diagnostics: source profile, receiving epoch, integrity result and bytes.
- [x] **T23. Migrate and retire storage safely.** After T20–T22, add copy/verify/catalog CAS/retire jobs beside `web/lib/execution-host/runtime-object-retention.ts`. Exercise in-flight readers, protected records, tombstones, failed migration, source removal after switch and restart. Document profile rotation/backup and restoration of metadata plus byte generations; verify a restored sample. Diagnostics: cursor, hold reason and counts per profile.

S qualification used VersityGW v1.11.0, a private versioned bucket and
independent writer, reader and cleanup credentials. Two addressed supervisor
processes used separate runtime roots. Web read the exact pinned version
after A stopped and B independently sealed those bytes. An interrupted upload
was invisible and collectible. The retry recovered an already committed
generation, the reader ignored a newer provider version, a refused move
preserved the primary, and a verified move retired exactly the old version.
Recreating the catalog location with the retained provider version reopened
the same digest. This fixture ran on one workstation with local container
networking.

### M · recording and playback

- [x] **T24. Publish finalized Playwright output.** After T12, freeze M recorder completion, codec, chunk-manifest and ranged-response contracts. Add a named producer binding in the Flow package/runner and host output path. Seal files only after recorder finalization; retain explicitly requested successful demos and failed test outputs. Test a real browser context producing a video, including a missing/incomplete output. The recording and the test verdict have distinct receipts. Diagnostics: capture profile, producer attempt and publication outcome.
- [x] **T25. Ship the small-media player.** After T24, extend the shared viewer with bounded WebM/MP4, native play/seek, speed/fullscreen controls, original download and explicit unsupported codec state. Ship independently on filesystem. Verify actual decoding and local seek before enabling the filesystem pilot. A later T25 increment can add qualified audio and verified duration/poster. Enable timecode comments only after both T15 feedback and measured duration exist, and test reopening the pinned moment. Enable frame stepping only for a demonstrably accurate timebase. Record the pilot and optional increments separately. Diagnostics: playback eligibility, codec category, size and time to first frame.
- [x] **T26. Admit large publications and efficiently verify ranges.** After T07,T24, implement media-specific reserve/register/stream/seal capability on the host and catalog, then publish the chunk manifest during ingestion on filesystem. The S3 variant additionally depends on T22. Bind manifest root, algorithm/version, full seal and exact backend version to the trusted publication receipt. Verify chunks before sending any slice. Keep original AB-12 routes and old generations compatible. Use browser-compatible single, open-ended and suffix ranges, proper 206/416 handling, stable representation identity, cancellation/backpressure, per-host Web/decoder budgets, safe seek and corruption refusal. Never release an unverified chunk. Test interrupted ingress, object mutation mid-read and concurrent seeks. Diagnostics: admitted, requested and verified bytes, chunks and concurrent streams.
- [x] **T27. Qualify a larger cap per backend.** After T25–T26, profile real clips above 25 MiB and candidate 100–250 MiB objects with sequential and randomized seeks, cold/warm cache, two concurrent reviewers, cancellation and GC. Gate on bounded peak memory and backend I/O proportional to requested bytes plus at most two partially touched chunks, independent of total file size. Record p50/p95 first frame and seek latency, host/storage topology, codec and observed cost; select and publish supported caps only for passing configurations. Diagnostics: aggregate measurements and cleanup receipts.

M qualification used Chromium 156, Node 24.22.3, PostgreSQL and a real
addressed supervisor. Playwright finalized a successful demo and a failed
check; the exact producer issued two sealed receipts and no gate result.
An absent output returned 404 and a separately submitted truncated clip
failed verification. Chromium played and sought in both bounded WebM and
AVC MP4. The 146 MiB VP9 fixture used 37 sealed members on filesystem and
versioned S3-compatible storage. With producer offline for the shared
run, simultaneous reviewers read independent ranges, cancellation freed
the stream slot, and a missing member emitted no unverified bytes.
Five fresh visits and fifteen warm seeks per backend give the local
p50/p95 measurements in the visual review contract. The default remains
25 MiB and the configured ceiling is 147 MiB. Audio-only assets, posters,
timecodes and frame stepping remain optional increments.

### B · immutable web previews

- [x] **T28. Bind static HTML assets.** After T12, freeze B manifests, asset limits, origin policy and lifecycle contracts. Extend `web/lib/product-workspace/{static-preview,artifact-publication}.ts` with optional verified same-publication raster assets and immutable manifest paths. Preserve the current sanitized profile and element targeting. Bound bytes, expansion and references. Test isolated readable HTML/CSS/assets after source cleanup and denied external fetches. Consider any cap increase only after comparing measured cost. Diagnostics: profile, manifest cardinality, bytes and validation outcome.
- [x] **T29. Serve interactive bundles on isolated origins.** After T28, implement bundle publication, a gateway with one-use access exchange and per-session isolated site/hosts, routes for manifest members and deny-by-default networking. Plan deployable ingress, DNS/TLS and local dev setup, cookie scope, no ambient credentials and explicit capability when infrastructure is absent. Resolve allowed relative assets, block escape and refuse missing/different generations. Exercise storage/service worker/cookie separation and access expiry in two browser sessions. Diagnostics: session/manifest IDs, route class and safe denial.
- [x] **T30. Open and qualify real reports.** After T29, wire Workbench and Product pane/new-tab navigation. Publish and navigate an actual multi-file Playwright report with JS, CSS and evidence assets. Prove sibling session isolation, cross-project denial, preserved static profile, failed manifest/expiry UX and no content transfer before opening. Update deployment and user guides. Diagnostics: manifest receipt, open/revoked sessions and denied subrequest counts.

B qualification used Chromium and PostgreSQL with a local HTTP harness
calling the Preview Content route handler. The fixture
opened retained static HTML and its decoded PNG after removing the producer
report directory, preserved the heading target, and dropped an external
image. The same lane opened an actual Playwright-generated report with
separate CSS and JavaScript in an isolated tab and an iframe. A second
session could not read the first session's local storage or replay its
exchange. Cross-project, wrong-origin, undeclared, revoked and expired
reads were denied. An outbound fetch and service worker registration were
blocked. The operator guide provides the production DNS/TLS and ingress
configuration. The fixture qualifies the local browser-to-handler boundary.
The deployed Next.js ingress and public DNS/TLS remain separate qualification.

### L · managed live application and exact capture

- [x] **T31. Review and authorize a preview profile.** After T12, freeze L profile, permissions, lease transitions, route, frame and cleanup contracts. Extend reviewed project configuration under `web/lib/project-config-persistence/`, workload trust and `supervisor/src/data-plane-capabilities.ts`. Specify executable/service pin, environment allowlist, port, readiness, network class, allocation limits, idle and absolute expiry. A profile edit invalidates approval until reviewed. Verify denied reader-only start/stop and unsupported host. Diagnostics: profile revision, host capabilities, decision.
- [x] **T32. Supervise a recoverable application lease.** After T31, extend `web/lib/execution-host/workspace-workloads.ts`, `supervisor/src/{workspace-workload-process,host-state}.ts` and controller recovery. Atomically reserve host capacity, fence start/stop by run/assignment/process incarnation and validate readiness independently of process spawn. Tie cleanup to explicit stop, terminal Run or workspace disposal with quiescence proof. Test idle expiry, supervisor crash before/after spawn, concurrent starts/stops and no retirement of a reused PID/port. Diagnostics: state transitions, slot class and process-retirement receipt.
- [x] **T33. Route a live session to its registered service.** After T29,T32, extend the isolated gateway and deployment samples. Authenticate reads, route bounded HTTP/WebSocket only to the registered service and strip credentials. Enforce route revocation, deadlines, host disconnect and active socket closure; keep failed starts and logs accessible under their own grants. Exercise hot reload and reconnect without arbitrary destination selection. Diagnostics: session state, active streams and termination reason.
- [x] **T34. Expose the preview and capture into a draft.** After T30,T33, add relative route navigation, desktop/tablet/mobile/custom viewport, refresh, new tab, scoped logs and Stop. Provide a live interactive capture-capable pane tied to the exact browser session/frame, route input to that session, then preview the still and attach only on confirmation. Preserve typed unsent text. Direct-tab capture must report its true provenance. Prove a transient form edit and scroll position survive in the captured frame, an expired frame requires recapture and dismissal sends nothing. Diagnostics: frame/lease/receipt identity without image or URL content.
- [x] **T35. Qualify lifecycle and rollout.** After T32–T34, exercise a deployed Web/gateway plus addressed host, least-privilege process and real browser. Start, open, interact, capture, stop and reopen the retained image after lease/worktree removal. Interrupt Web, host and gateway separately, compare reconciled receipts and prove orphan cleanup under capacity pressure. Publish operator DNS/TLS, resource and troubleshooting guidance and bilingual screen docs. Diagnostics: final lease/byte evidence, cleanup counts and remaining qualified topologies.

Initial L qualification used the production Web build, Chromium, PostgreSQL and
an addressed Docker supervisor. The fixture reviewer saw the ready app
and its WebSocket update. The follow-up browser case reloads an actual served
module after a file edit using a named fixture WebSocket protocol. The same
browser page preserves its transient input across the update. An approved
profile change revoked its approval.
Browser input and scrolling changed the displayed pixels. An expired
frame lost its capture authority. The production pane displayed an exact
PNG whose SHA-256 matched the signed receipt, and discard kept the image
out of the draft. The native Scratch route rejected changed bytes, accepted
the screenshot with the typed message, reopened the original after
physical workspace removal, and refused it after a grant was revoked.
A failed readiness probe retained scoped logs.

Four live leases filled the addressed supervisor. After abrupt host loss
the fifth was still refused until restart verified retirement for the
original four, then a new lease acquired a slot. A separate abrupt Web
restart reopened the available application in a new browser session.
The isolated report gateway restart restored the active browser grant
and refused the revoked one. The sample TLS ingress passed a local Nginx
configuration check. Qualification covers a local self-hosted topology.
A production delegated suffix and physically separate machines require
their own deployment qualification before enabling those profiles.

## Qualification and commands

The table defines the acceptance scenarios. The release sections record implementation and observed qualification separately. Record the source SHA, package/engine and adapter revisions, physical/logical host identities, effective policy/caps, actual native receipt and observed user-visible result. Distinguish process-level file reads, model interpretation and an environment-dependent skipped test.

| Gate | Pre-fix behavior to assert at the normal entry point | Passing evidence and lane |
| --- | --- | --- |
| F1 · context, output and Workbench | A v2 ask cannot be created; Workbench shows a binary placeholder. | Against a real repo with an addressed host, show SHOP-42, an exact Brain revision, an unchanged style guide and a changed hunk. Compare old/new PNG bytes, publish a named output and open the same seal from the intended question. An unrelated edit stales navigation. After cleanup a second authorized user reads the same digest. Denial hides IDs, names, thumbnails and counts. Exercise local and addressed workspaces, all file statuses, old clients and original raw download. |
| F2 · decision to recipient | Scratch and Flow currently accept text/JSON without delivering the reply file as an input. | In EN/RU start in Run, reload the draft in Inbox, confirm the decision with and without an upload, inspect accepted history and consume it after restart. Inject a lost ACK, competing reply and GC attempt. One logical answer and native continuation win. Include the required-field omission, optional omission, wrong field/type and partial multi-field failure in the owner integration fixture. Assert that failure leaves the question open, makes zero claims and sends no continuation. Use a randomized JSON fact known only from the file; the real adapter returns it. For vision support verify a non-text visual distinction and record model/adapter. A direct node ask resumes the same attempt; a form feeds an explicit downstream node. Verify scoped redaction after revocation. |
| F3 · topology and compatibility | A Web-local path would break on a separate host; a shared-board reader could be exposed to private Scratch bytes. | Use a real supervisor process with disjoint roots and split service identities, no shared worktree mount. Add a two-machine check for any deployment-qualified multi-host claim. Attempt same-project non-owner access to private Scratch and a mixed-access list. Preserve v1 packages/sessions, raw attachments and Product HTML feedback. Assert no content on initial paint. |
| V/X · feedback and channels | Existing text/element/line contracts cannot represent image geometry or a file in these native queues. | Resize an image, reopen feedback on its original revision and rework through existing owners. Review bounded data/PDF, malformed and opaque cases. For each newly enabled native owner, prove the recipient consumed the exact file once across restart. Check old grants, browser-only answer policy, private retention, stale Space context, specialist revisions and changed recipient Runs. |
| S · storage | A stopped producing supervisor cannot serve its local file. | Real configured S3-compatible service and two supervisors with independent roots/credentials. Compare original, Web-read and B-materialized SHA-256 with A stopped. Interrupted multipart, wrong version, failed migration and GC during transfer retain valid state. State which provider/version was tested. |
| M · recording | Existing bounded verified range path rejects or overreads a long open-ended media request. | Use actual finalized success and failure captures. Seek and resume in a real supported browser on both storage profiles. Measure backend bytes/seek, first-frame/seek latency and memory including corruption, quota pressure, slow clients and cancellation. Ensure a failed test with a playable video remains failed. |
| B · interactive report | The current static viewer removes scripts and external siblings. | A real immutable report loads only manifest members on its isolated site in the pane and in a tab. Test two accounts/origins, private-mode loss, shared-store/local availability, revoked/expired sessions and old sanitized HTML. Record member digests, destination and browser. |
| L · live application | A URL or published HTML file cannot prove ownership or readiness of a running service. | On an actual addressed host load the reviewed app, navigate, use HMR, type a unique transient value, capture that displayed frame into a draft, then send. Expire or stop it with the tab open; route and sockets close, process disappears and a new lease cannot inherit its authority. Verify known screenshot content, preserved draft, separate refusal to launch and retained evidence after cleanup. |

### Test ownership, commands and release gates

**RED → GREEN → REFACTOR applies to every behavior change.** On the phase parent, run the new acceptance assertion through the declared entry point and record the expected product failure, fixture identity and revision. An empty collection, setup failure or existing v1 validator rejecting v2 cannot establish the missing end-to-end behavior. On the implementation revision, rerun the same assertion and record the consumer-visible result, native receipt and digest/byte count where applicable. Refactor after GREEN, then rerun that case and the owning suite. Historical checkpoint totals record passing runs. The historical plan does not identify a pre-fix run and failing assertion for each phase. Review single responsibility and dependency direction at the Web/supervisor/storage boundary (SOLID), share existing validators, readers and fixtures where semantics match (DRY), and remove unnecessary switches, layers and generalized services (KISS).

Use one primary witness per requirement ID. Avoid mock-call counts, trivial getters and duplicate happy-path checks. Use unit tests for pure parsers, range math or coordinate transforms when boundary-value cases cannot be isolated economically at their owning integration layer. Add another layer only when it observes a different promise. The analytics matrix owns the mapping of individual IDs to cases. Run the following package commands from the repository root with the [test prerequisites](../../CONTRIBUTING.md).

| Family | Owning tests and focused commands |
| --- | --- |
| MQ · declarations, response and delivery | Extend the existing Structured Ask schema cases for wire compatibility. Use `pnpm --filter maister-web test:integration lib/scratch-runs/__tests__/scratch-steering.integration.test.ts lib/services/__tests__/flow-node-question.integration.test.ts` for native claims and delivery. Add a real package-form → restart → downstream file-consumption case to the Studio fixture. The existing `runner-graph-form.test.ts` mocks DB and filesystem. Use `pnpm --filter maister-web test:e2e:studio-catalog e2e/flow-node-question.spec.ts` for competing Inbox/Run answers and deterministic supervisor delivery. Verify each X recipient in its owner integration. Use `pnpm --filter maister-web test:e2e:librarian` for the private browser journey and `pnpm --filter @maister/mcp test:integration` for MCP transport. |
| MP · publication, storage and retention | Extend the real Git evidence fixture with old/new/staged/dirty bytes. Use `pnpm --filter maister-web test:integration worktree-evidence.integration.test.ts runtime-object-retention.integration.test.ts runtime-object-lifecycle.integration.test.ts`. Extend supervisor sealing and recovery in `pnpm --filter @maister/supervisor test:integration:ab`. Keep real-host browser download, passive representation and authorization in `pnpm --filter maister-web test:e2e:execution-ab e2e/execution-ab-content.spec.ts`. For S, add one service-backed suite with a pinned S3-compatible image and independent host identities. It must assert provider version, immutable object version, byte digest, offline-origin read and recipient materialization. |
| MRV · viewer, feedback and recordings | Use `pnpm --filter maister-web test:e2e --project=authed e2e/r1-structured-ask.spec.ts e2e/review-comments.spec.ts` for the Run/Inbox/history and native review-gate journeys. Use `pnpm --filter maister-web test:e2e --config playwright.product.config.ts e2e/product-artifact-review.spec.ts` for revision selection, keyboard-accessible feedback and browser media. Firefox requires an eligible filename **and** `@product-browser` in the case title. Use one finalized success/failure clip pair to exercise playback, seeking and demarcation of artifact availability from test outcome. Measure large-media transfer in the storage integration fixture. |
| PVE · reports and live sessions | Add one isolated browser/deployment fixture for the actual report origin and the managed application. Register its project, config and package command before enabling B/L. Exercise registered assets, separate users/origins, HTTP/WebSocket, revoke/expire, typed transient state in the exact captured frame and retained artifact after teardown. Put process death/retirement and pressure faults in the supervisor/isolation lane. Use the deployed browser for interaction and observed access, avoiding a second copy of the lifecycle fault matrix. |

**Collection gate.** Record the expected requirement IDs, owning file, full case title and project/browser for each phase. For provided-input, absent-input, limit and permission cases use a parameterized owner fixture. In race tests block both contenders at the relevant lock, exercise both winning orders and assert the stored answer, hold, side-effect count and surviving sibling state. For a refusal show the authenticated request reached the intended policy and left zero unauthorized effects. Inspect Playwright `--list` with the same config and filters, then compare actual results against the inventory. Fail on a missing required case, unintended project, duplicate ownership, skipped/TODO, unexpected retry, setup/teardown failure or missing receipt. The default matcher omits `flow-node-question.spec.ts`. At the planning baseline the mixed default command listed 6 tests including setup and zero Flow-node cases. The Studio filter listed setup plus the Flow case. The Product filter listed setup plus two cases in each browser. These counts describe discovery before R3. For changed A/B or isolation inventories update the runner, exact case manifests where applicable, and their tests. [Playwright projects](../../web/playwright.config.ts) · [Studio](../../web/playwright.studio-catalog.config.ts) · [Product](../../web/playwright.product.config.ts) · [Lane inventory](../../scripts/run-stage-ab-tests.mjs)

**Schema and protocol commands.** Use `pnpm --filter maister-web db:generate`, inspect SQL, journal and snapshot, then use `pnpm --filter maister-web db:erd` and `pnpm --filter maister-web db:erd --check`. For Structured Ask changes run `pnpm --filter maister-web generate:ask-human-schema`, inspect both generated files and run `pnpm --filter maister-web validate:ask-human-schema`. Run `pnpm --filter maister-web typecheck`, `pnpm --filter @maister/supervisor typecheck` and `pnpm --filter @maister/mcp typecheck` for their affected interfaces.

**Regression and CI.** Before each release checkpoint, all tests added or modified for that release and the full affected package suites must pass on the same revision. Run the Web unit suite and build, full Supervisor and MCP `test` scripts when touched, and affected package lint/typechecks. Run `pnpm validate:docs:all`, `pnpm validate:contracts`, and after schema changes check generated SQL, snapshot/journal, ERD and a populated upgrade. For Web integration use `test:integration:remainder`, `test:integration:ab` and `test:integration:isolation` under `pnpm --filter maister-web` with their documented prerequisites. Account separately for opt-in workloads excluded from the remainder. Run the default Web E2E suite and complete affected dedicated projects. Compare expected case IDs and totals, record failures and environmental gaps, and withhold completion until every required gate is green.

The routine integration lane includes bounded WebM playback and seeking. Run the deployment-dependent cases with `pnpm --filter maister-web test:qualification` and the owning file below. Require a passing result for every selected case.

| Qualification | Owning file and inputs |
| --- | --- |
| S3 version, migration and offline producer | `shared-media.qualification.test.ts` with `MAISTER_R3_S3_QUALIFICATION_URL` for the versioned provider. |
| Large recording on filesystem and S3 | `chunked-recording.qualification.test.ts` with `MAISTER_R3_LARGE_RECORDING` set to a finalized VP9 WebM above 146 MiB and at most 147 MiB, and the same S3 endpoint. |
| AVC playback and seeking | `recording-mp4.qualification.test.ts` with a finalized `MAISTER_R3_MP4_RECORDING` and a Chromium build that supports AVC. |
| Production browser and live application | `live-preview.qualification.test.ts` with `MAISTER_R3_LIVE_DEPLOYED=1`, `MAISTER_R3_LIVE_TEST_NETWORK=none` and `MAISTER_R3_LIVE_TEST_IMAGE` set to a locally available digest-pinned image with Node.js at `/usr/bin/node`. |

In CI the integration remainder requires the PR's `integration` label. Studio delivery and Node 26 execution-AB are wired. Add focused deterministic R3 CI steps for default authenticated and Product Chromium/Firefox cases, including browser installation. The split-user image job's `--addressed-two-host` check exercises independent containers. Record a distinct two-machine qualification for cross-machine deployment claims. Real model evidence uses the proposed `live-r3-media.spec.ts` after its addition. Run `E2E_LIVE_SUPERVISOR=1 E2E_R3_MEDIA_QUALIFICATION=1 pnpm --filter maister-web test:e2e:live --project=live-supervisor e2e/live-r3-media.spec.ts`. Record the named adapter/model and its answer to a fixture-only fact. Require actual S3, isolated origin/DNS/TLS, host sandbox and browser evidence for the respective releases. Keep unavailable provider/deployment gates explicitly open. Record hosted job, SHA, OS and result only for a run that executed. [CI workflow](../../.github/workflows/ci.yml)

**Distribution.** Web owns authorized representation endpoints, the DB catalog and viewer components. Package any decoder with the process that invokes it and exercise its production image/build chain. A renderer handling untrusted PDF or bundles uses isolated resources. Supervisor owns object volume permissions, provider writer credentials, disposable workload/browser runtime and process limits. Preview gateway owns session-origin routing, network policy and connection leases. Provide a local test deployment and self-hosted ingress/systemd or Compose examples under `deploy/` as each profile ships. A missing optional backend/profile must yield a capability-specific refusal while filesystem F remains usable. Validate image/browser/codec dependencies per supported platform; keep raw payload and unsupported-file Download available under current grants.

**Technical references for implementation.** Qualify provider-specific conditional creation and checksums; record the immutable version and verify actual bytes. Finalize recording after browser context closure. [S3 conditional writes](https://docs.aws.amazon.com/AmazonS3/latest/userguide/conditional-writes.html) · [S3 integrity](https://docs.aws.amazon.com/AmazonS3/latest/userguide/checking-object-integrity.html) · [Playwright video lifecycle](https://playwright.dev/docs/videos)

### Local regression record

The initial regression checkpoint includes the product changes through `e09601433`, followed by browser fixture isolation and routine and qualification lane registration. The packaged Linux build used `64f1b536c`. It passed the addressed two-supervisor smoke with separate service users, partition recovery, one-time replay and coordinated restore. Browser lanes for that checkpoint used `4268c68bf`.

| Gate | Passing tests |
| --- | ---: |
| Web unit | 9,977 |
| Web routine integration | 6,078 |
| Web A/B integration | 865 |
| Web isolation integration | 56 |
| Default browser | 383 |
| Addressed execution browser | 10 |
| Studio browser | 3 |
| Librarian browser | 16 |
| Targeted Product review and transcript in Chromium and Firefox | 10 |
| Supervisor unit and integration | 1,017 |
| MCP unit and integration | 652 |
| Test lane inventory and workflow contracts | 41 |

The package type checks, API and event contract validators, populated database upgrade, ERD check and full documentation validator passed. The release sections above record the real adapter, configured provider and preview evidence for their respective profiles.

### Deployment qualification preflight on 2026-12-03

| Check | Result | Evidence |
| --- | --- | --- |
| Public MAIster Web origin | Passed | `app.imaister.dev` resolved in DNS. An SNI and hostname-verified connection negotiated TLS 1.3 using a Let's Encrypt certificate that includes `app.imaister.dev` and expires on 2027-02-02 UTC. `GET /login` returned HTTP 200 with certificate verification enabled. |
| Deployed preview ingress and browser isolation | Open | The separate preview suffix and its deployed ingress were unavailable for this preflight. Through Nginx and the running production Web application, qualify two issued session hostnames on the configured suffix using browser-trusted TLS. |
| Two physical supervisor machines | Open | The available fixture ran two addressed Linux supervisors on one machine with disjoint roots and service identities. A separate deployment pair and an authorized partition window are required for physical-machine qualification. |

For the preview receipt, record the deployed revision, wildcard DNS resolution and browser-trusted certificate for both issued hostnames. Verify successful exchange and bundle loading through the public ingress, isolated browser site and cookie state, and rejection of a replayed or revoked grant. Omit tickets and cookies from the record. See [preview configuration](../../docs/configuration.md#recordings-and-isolated-web-previews).

For the physical-host receipt, record independent machine identities, the deployed revision, both stable supervisor keys and their boot IDs. Run a sealed-media journey on each selected host with private workspace and runtime roots. Partition B from Web, verify A still completes, and restore B with its original state. Compare the pre- and post-recovery receipts, including one canonical replay and the same retained digest. Record cleanup of the disposable test workload. See the [two-supervisor pilot](../../docs/deployment.md#local-two-supervisor-pilot).

### Local deployment rehearsal on 2026-12-03

- **Loopback preview ingress and route handler passed.** Nginx 1.31.8 loaded the [deployment configuration](../../deploy/maister-preview.nginx.conf.example) with a disposable wildcard certificate and loopback bindings. Chromium mapped the test hostnames locally and accepted the fixture's certificate key. A separate HTTPS client validated the private CA chain and session hostname, and refused a hostname outside the certificate. A fixture HTTP server invoked the Preview Content handler and served the sealed Playwright report in a tab and an iframe. The test verified a host-only secure cookie, rejection of a public-suffix cookie, isolated browser storage, refusal of an exchange replay, and access recovery after the fixture server restarted with revoked and expired grants still denied. The same case passed with the local HTTP profile. [Integration case](../../web/lib/product-workspace/__tests__/web-preview-bundles.integration.test.ts)
- **Packaged two-supervisor acceptance passed.** The Linux image built from `64f1b536c` (image ID `sha256:e1ac28aca0f015b3a6dbc0040d9e6d957f212e26dc6913de59c1532d6e415dde`) ran both addressed supervisors with independent network namespaces, private roots and service identities on one machine. A completed while B was partitioned. Reconnecting B replayed the terminal event once, and coordinated restore recovered the retained checkpoints. [Packaged acceptance](../../web/scripts/smoke-production-split-users.ts)
- **Shared media passed.** The versioned VersityGW fixture preserved an exact read with producer A offline and delivered the same sealed bytes to B. The native macOS runner timed out on wildcard-bound listeners in both the supervisor fixture and a minimal Node control. The passing media run used a test-process-only loopback bind for the two native supervisor instances. [Shared-media acceptance](../../web/lib/execution-host/__tests__/shared-media.integration.test.ts)

The TLS rehearsal requires Nginx, OpenSSL and the Playwright Chromium fixture. Run it with `MAISTER_R3_PREVIEW_TLS=1 pnpm --filter maister-web exec vitest run --project integration lib/product-workspace/__tests__/web-preview-bundles.integration.test.ts`. The rehearsal uses a browser-only hostname map and leaves public DNS, system trust and the physical-machine qualification outside its scope.

## Commit Plan

| Tasks | Checkpoint | Scope |
| --- | --- | --- |
| T01–T03 | `b6ebc2cf6` | Question ownership, upload and preview contracts |
| T04–T07 | `1220360c2` | Publish and preview sealed workspace evidence |
| T08–T12 | `51b185a17` | Visual questions and file answers in project Runs |
| T13–T16 | `fa4648936` | File inspection and revision-pinned visual feedback |
| T17–T19 | `dc0dc9cd8` | Media for additional native owners and personal clients |
| T20–T23 | `92a55286b` | Verified shared storage and migration |
| T24–T27 | `cdf5d92e9` | Finalized recordings and verified byte ranges |
| T28–T30 | `8502a1ec0` | Immutable web bundles on isolated browser sites |
| T31–T35 | `e0d2036df`, `4a052720c` | Managed application sessions, keyboard access and exact-frame capture |

## Release boundary and handoff

**F ships after T12.** A project Scratch agent and a direct Flow-node agent can show published context, ask for a correction and read the accepted file after resume. A declared Flow form passes the exact ID and a declared downstream consumer reads its contents. Run, Inbox, decision history, Changes and Artifacts disclose the same retained evidence under current permissions. No media bytes are needed to list a question. A colleague can open the exact authorized screenshot after worktree cleanup. Filesystem storage on the selected supervisor is sufficient.

After F, the delivery order is V richer review → X owner and client expansion → S verified shared storage → M recordings and scalable playback → B immutable interactive reports → L managed live application and capture. Short recordings and the B gateway have independent rollout gates. Large seeks over the shared backend require S. Enable the exercised topology, provider and adapter combinations.
