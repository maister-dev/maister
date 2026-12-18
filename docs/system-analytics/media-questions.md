# Media questions

**Status:** Implemented for the owners and profiles in [R3 traceability](r3-files-media-traceability.md). Deployment qualification is recorded separately.

## Purpose

See the [remote project contract](remote-project-workloads.md) for protected answer aliases at the assigned workload.

A Structured Ask v2 declaration can point to a source, display immutable author material and request a file from a person. Each native HITL owner still controls first acceptance and continuation.

## Domain entities

- **Declaration revision** pins the unprojected grammar for draft identity.
- **Use, stage and draft** associate a field with an immutable file and its responder. See the [designed data model](../db/media-domain.md).
- **Acceptance and delivery** reuse the native [HITL request and receipts](../db/hitl-domain.md).

## State machine

A question opens after admission and any native checkpoint. First acceptance commits the canonical answer, provenance, use and delivery intent. The winning answer remains accepted while dispatch is pending. A receipt for the intended attempt, prompt or declared downstream consumer settles delivery. A native terminal refusal retains the accepted decision.

A package form closes when the manager writes its input document. In Run history, its visible file answers remain pending until each has a successful prompt or workload receipt from a declared consumer. The receipt retains the original command assignment across later placement changes. A settled Flow without a qualifying receipt preserves the answer and reports that delivery could not be confirmed.

### Additional owners

Each owner advertises v2 only after it can retain the answer and materialize
its file for its native recipient. The browser passes only the stage's
publication ID as the answer value.

| Owner | Acceptance and recipient fence | Current read authority |
| --- | --- | --- |
| Task clarification | The active clarification binds its source Run, task, first answer and next input event. The native triage dispatch or the named agent's unique successor may bind that event to a recipient Run and assignment. An operational clarification continues through the existing checkpointed Run and binds its next prompt ordinal. | The answered clarification and the original publication both remain visible to the authorized task execution. The claimant needs current answer authority in the source project. |
| Specialist assignment | The native answer transaction binds the retained input revision and answer digest. The exact admitted assignment and attempt can claim the resource for that revision. A different revision or a later replacement cannot reuse its binding. | Current rights to the assignment input and original captured sources. Company authority is checked at the native owner. |
| Private Librarian card | The answered card and receipt bind the personalized queue, card identity, claim generation and requeued attempt. | The private conversation owner and the current source grants of any project or company reference. |
| Space discussion | The accepted answer and next turn bind the originating message, human recipient, selected project, scope generation and context epoch. A retry in the same scope follows the native predecessor and reuses the exact accepted seal. A switch invalidates pending stages and dispatch. | Current access to the discussion and each underlying source. A project-specific file requires an explicit source Run. |

Adopt a file for a different execution only after the native owner has
bound that recipient. Copy a verified seal into a destination-local runtime
object with an idempotent key incorporating source generation, source digest,
recipient Run and assignment epoch. Recheck the original and destination
authority before registering the binding. A denied or superseded transfer
leaves acceptance intact and records a typed reason. A staged upload or
transfer cannot grant a Run access to another owner's files. Private stages
remain scoped to their native conversation during retention and cleanup.

Personal credentials need the exact read or upload grant as well as the
underlying owner's current access. Acceptance additionally requires the
native answer grant. A browser-only decision refuses a new bearer answer,
and an authorized exact replay preserves the first answer's attribution.

### Personal token transfer

`runs:media:read` grants access to metadata and representations after the
native Run reader and original-source checks. `hitl:attachments:upload` grants
draft operations on an eligible project Run. Both grants require a global
personal credential with the exact scope. A wildcard, an execution token and
a project-bound token each lack this authority. The token owner still needs
its current project and source permissions.

A new file answer requires the native human answer grant and the exact upload
scope. In browser-only mode the existing session policy refuses a new bearer
decision. An authorized identical replay uses its original accepted receipt,
including attribution. Personal credentials never gain the producer's
`run_attachment:publish` identity. MCP returns operation metadata and URLs
that require the same bearer authorization. Bytes travel over those authorized
HTTP operations.

Inbox and Run reads include file and image constraints in `fields`. Inspect
`statusPath` to obtain the current draft identity and version before a write
or after losing a PUT reply. For a company Run, `project_run_required` rules
out this project-only transfer. For `upload_scope_required`, obtain the
exact upload grant. Inspect an authorized author's `run_attachment` via
`run_media_get` to obtain its representation path. Every byte read checks
the publication and original source again. The `personal-assistant` tool
`hitl_media_upload_cancel` takes the observed upload ID and draft version.
On 204 discard the draft locally. On conflict read its status again.

### Conversation file answers

A private Librarian card owns its upload through the conversation, current
segment, responder and exact question turn. A Space message owns its upload
through the discussion, question message, selected projects, scope generation,
context epoch and named responder. Each stage also binds the original native
Run, assignment, field and bytes. The card or message holds the accepted
publication through reset or scope-change reconciliation. Drafts have no
authority once their segment or scope is replaced.

Native conversation routes expose the same reserve, upload, status and
abandon receipts as Run questions under their own URL selectors. They resolve
the session actor and native question before checking capacity. Reserve
compares `expectedDraftVersion`, upload requires the reserved length and
SHA-256, and first acceptance claims all selected seals in the same transaction
as the native queue transition. Keep a separate media relation from the Run
HITL request and link each private stage directly to its card or message.
Only the native reader can reopen retained metadata or bytes.

The Librarian transfers the accepted files to the requeued question turn's
current assignment before prompt admission. A Space reply transfers into the
next turn created by the accepted answer. Both recheck the responder, sources,
owner identity and exact accepted turn before registering recipient-local
resources. An access change withholds delivery and preserves acceptance.
The source Run must remain an independently authorized selector for an author
artifact or repository reference.
For a private or Space v2 declaration, `sourceRunId` selects one existing
Run for all file and hunk references in the declaration. The selected Run
must belong to a project selected for the originating turn and the actor must
have repository read and Run disclosure grants there. MAIster pins the
workspace and its witness when it admits the question. The selector and
witness are internal after admission. Opening a declared reference checks both
owners again and resolves the pinned representation. A changed or removed
worktree makes the link unavailable. Repository lookup fields continue to
require a Run-owned question.

## Process flows

The owner admits the declaration and its source pins. The reviewer can reserve, upload, reopen or abandon one field draft. First acceptance claims all selected seals in one transaction. The consumer gets the canonical answer and can read the local materialization after digest verification.

### F declaration and answer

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

## Expectations

- **MQ-01:** The advertised grammar round-trips each supported v1/v2 envelope; an incompatible package/owner/host refuses before opening a v2 request.
- **MQ-02:** A field resolves its task, Brain revision, exact file or new-side hunk through the source owner. An unchanged tracked file opens its witnessed contents. An obsolete witness cannot open a different revision.
- **MQ-03:** Reload recovers only the current stage for the same responder, request and field. Competing tabs use a versioned replacement so stale writes leave the current stage intact. A content transfer holds the stage's database lease before Web reads the body. Another transfer for that stage receives `409 upload_in_progress`. An over-budget stream cannot create a seal.
- **MQ-04:** First acceptance atomically binds the submitted seals and answer; optional omission succeeds. Concurrent answers and lost responses yield one accepted payload with the original responder.
- **MQ-05:** Replaying the winning Scratch answer reaches the same continuation with the pinned file. A real runner returns a fact present only in those bytes. Native image capability separately requires a visual-only fact on that adapter/model.
- **MQ-06:** A direct Flow ask resumes its exact attempt and prompt ordinal once, with a verified resource that the recipient can read after restart.
- **MQ-07:** A package form stores the canonical ID under its native output. Only its declared downstream consumer receives a materialized file with the same digest.
- **MQ-08:** Browser history projects the same accepted answer and actual delivery state in Inbox, Run and Human Decisions; after revocation protected identifiers, labels, counts, and preview bytes disappear under current authorization.
- **MQ-09:** A task clarification delivers to the directed successor, triage recipient or original operational Run identified by the native trigger. A different Run cannot adopt its resources.
- **MQ-10:** Specialist input attests the admitted assignment and input revision/digest; a competing revision cannot consume that file.
- **MQ-11:** Private owners requeue the same Librarian card or the authorized next Space turn. Exercise each native owner with its actual recipient and prove a stale Space generation/context is refused. Enable each owner independently.
- **MQ-12:** A personal client stages/reads only within its exact media grants and uses native answer authority. A browser-only decision rejects a new token answer while authorized replay preserves first attribution.

## Edge cases

- **EDGE-MQ-01:** Revocation or an epoch change between acceptance and dispatch withholds the transfer and records the native pending or terminal reason. The accepted answer survives.

## Linked artifacts

[Structured Ask v1](structured-ask.md) · [HITL](hitl.md) · [Scratch](scratch-runs.md) · [External operations](../api/external/operations.openapi.yaml) · [Web](../api/web.openapi.yaml) · [Traceability](r3-files-media-traceability.md) · [ADR-237](../decisions/adr-237.md)

### Admission and version discovery

The v2 envelope retains the v1 section and non-file question rules. It adds
optional `contextRefs` and `attachments` to individual questions. Form-level
`contextRefs` remain supported. The combined limit is 16 entries in all
reference and attachment arrays. V2 keeps the existing 64 KiB declaration and
32 KiB answer budgets, subject to lower native owner limits. Unknown keys,
unknown versions, duplicate field IDs and unsupported types fail validation
before the request opens. A `file` or `image` field has an explicit `required`
flag and no default, suggestion or lookup. An answer is exactly
`{"attachmentId":"…"}`; a missing optional field is valid and null is invalid.

Run and Inbox resolve defaults and recommendations for server-backed lookup
fields under the reader's current catalog access, as for v1. Withhold a value
when its option is unavailable or the source grant has been withdrawn.

The author supplies `run_attachment` or `product_artifact_revision` selections
with immutable IDs. A `workspace_file` reference has a repo-relative `path`
and opens the recorded witness. A `file` reference retains patch navigation,
and a `hunk` retains an ordered positive range on its pinned new side. Task,
Brain and workspace selections are resolved under their native source grant.
V2 question projections verify the workspace owner and current grant using metadata.
Opening an authorized link reads the bounded content and verifies the pinned witness.
The question and its media reader use the same Run source authority for all attachment
IDs, including named outputs and Product revisions. A reader who retains board access
after losing repository access sees the question with the restricted entries omitted.
An authorized stale witness shows a distinct changed-workspace state on the Run page
and returns `409 stale_witness` from the Librarian and Space context endpoints.
Missing and inaccessible selections share the unavailable response.

Web computes the available grammar from the producer, native owner, adapter,
assigned host and consumer. Advertise supported versions explicitly with the
owner's producer discovery. A v1-only client receives v1 declarations or the
native unsupported-version refusal with a browser entry point when available.
Never coerce a v2 answer into the v1 grammar. Package validation requires
`compat.engine_min >= 3.17.0` and an explicit recipient binding for a file input.
The first delivery supports project Scratch, direct project Flow node asks and
declared project Flow forms. Additional owners have separate release gates.

### Integration vectors

| Scenario | Expected outcome |
| --- | --- |
| Valid v2 choice with an omitted optional image | One answer, no upload claim, ordinary continuation. |
| Valid v2 choice with an active sealed draft | One winning answer claims the exact seal and queues the fenced delivery. |
| V2 on a v1-only owner or host | Unsupported-version refusal before writing a request or suspending the agent. |
| Unknown key, duplicate field, missing required upload, null, or stale stage | Validation or sealed-stage conflict. Leave the request open and create no claims or continuation. |
| Another responder's upload, foreign source or withdrawn source grant | Hide the protected object and save no new answer. |
| Winning client loses response and retries | Return the authorized native accepted receipt without changing attribution or issuing a second continuation. |
| Owner accepted the answer and delivery stops | Preserve accepted history and show pending delivery or the terminal native reason. |
| An external client loses the delivery response | Check [delivery recovery](external-personal-hitl.md#delivery-recovery) and the native file consumer status before acting. |

### Package author material

A v2 form node can supply `settings.form_attachment_bindings`. Each key is a
placeholder used as a `run_attachment.attachmentId` in its package form document.
Its value has `node` and `output` strings. Before saving the form or opening the
question, the runner selects the latest attempt for the named node in the same
Run and requires it to have succeeded. A finalized execution-object artifact
selects the available publication with the same object, digest and size.
Existing single-publication outputs can bind directly when there is no
finalized execution-object artifact. The saved declaration contains its immutable
attachment ID. Missing, ambiguous, or stale output refuses the form. An unused
placeholder binding is invalid. Scoped questions supply the immutable ID directly.

### Flow upload authority

A direct Flow question admits a browser draft while its exact native attempt is
waiting for an answer. The current execution assignment may be active while
sibling nodes run or checkpointed while the Run is parked. For a parked Run,
the assignment must still be the Run's latest epoch and must name the host
that acknowledged the checkpoint. This authority permits only reserve and
upload commands for that current staged object and its declared size and digest.
A concurrent claim, replacement or newer epoch closes this write authority.

A package form admits a draft through the current form attempt and its native
human assignment. The responder must be eligible for the human assignment
and retain project write access. Both paths associate the sealed generation
with the accepted answer in the native answer transaction.

### Package form recipients

`input.form_answers` declares at most eight bindings on a downstream
`ai_coding`, `judge`, `orchestrator`, addressed `cli` or addressed `check`
node. Each binding supplies `form` (a predecessor form node ID), `field`
(a v2 file or image field ID), and `as` (a unique uppercase identifier of up
to 32 characters). The package loader requires the 3.17.0 engine floor. Every
file or image field in the form document requires a downstream binding. The
loader rejects unsupported recipients, unknown or non-predecessor forms,
unknown or non-file fields and duplicate aliases. Runtime resolution validates
the exact retained form attempt and field against its saved declaration. An
omitted optional answer resolves to no resource. Missing evidence for a supplied
answer stops the consumer.

The form output retains the native `{attachmentId}` value. When a declared
consumer starts, the manager verifies current source authority and stages a
copy on the consumer's exact active assignment. For an agent the alias labels
its ACP file resource. An addressed workload receives its private read-only
path as `MAISTER_ANSWER_<alias>`. The path is computed by the supervisor from
the immutable resource witness. It does not enter Flow variables or command
templates. A retry reuses the same materialized identity for the same recipient
attempt and epoch. A reworked form or new recipient attempt resolves its own
current source and receives a different materialization. Legacy manager-owned
workloads refuse the declaration before executing.

### Native version negotiation

The manager reads `structuredAskMediaVersion` from the selected active
host assignment. When its value is 2, the native Run facade can advertise the
versioned scoped schema to that process. The route checks the assignment again
before opening the question. Other facade origins retain their existing grammar.
The recorded host capability is reserved for combinations qualified in the
first release. Fixture host registrations can exercise the v2 contract before
that release advertises it.

**Authoritative capability separation (Implemented — [ADR-245](../decisions/adr-245.md)):**
All capability consumers evaluate through one shared typed evaluator
(`web/lib/execution-host/capability-decision.ts`) backed by a single
hand-written TypeScript parser (`runtime/structured-ask-capability.ts`) across
direct (`L`/`D`) and enrolled outbound (`W`/`H`) transports, requiring coupled
`(hostKey, bootId, storeId)` whenever any profile-2 identity field or flag is
present. Host-only `data_plane_media`
(`run_attachment:publish`, CLI/check-only Flow v2 `MAISTER_ANSWER_<alias>`
bindings, and Scratch plain uploads) checks runtime-object, protected-input,
and transfer-window support without requiring `MAISTER_STRUCTURED_ASK_FILE_RUNNERS`.
AI Structured Ask v2 recipients (`ai_file_question`) require fresh direct
readiness (`DIRECT_CAPABILITY_EVIDENCE_MAX_AGE_MS = 120_000` ms with non-null
`lastBootId`) or a live matched outbound lease (with non-null `observationId`)
**and** a valid tuple of `structuredAskMediaVersion === 2` plus 1–20 unique
exact `adapter:model` pairs containing the pinned recipient's exact
`adapter:model` (version-only JSON is refused; malformed workload env degrades
fail-closed with WARN and never returns HTTP 500 on `/capabilities`). Trusted
`scratch-ask` v2 is admitted by `workspace-session-inputs` while forged
origin/toolset pairs remain rejected, and `NeedsInputIdle` epoch rebind
(`allowCheckpointedAcceptedPrompt`) requires explicit checkpoint-interruption
evidence for `scratch-ask` answers as well as prompts.
See [Scratch input delivery](scratch-input-delivery.md).
