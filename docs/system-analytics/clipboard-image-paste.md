# Clipboard image paste across dialogue surfaces

**Status:** Implemented. Requirements are frozen below; implementation progress and primary test resolution are tracked in [Clipboard image paste traceability](clipboard-image-paste-traceability.md).

## Purpose

Users can paste screenshots and images (`Ctrl+V` / `Cmd+V`), drag-and-drop, or pick image files at the start of and during interactive dialogues across MAIster: Scratch Runs (launch and follow-up), Flow Studio AI Assistant, Personal Librarian, Space Discussions, Specialist Assignments, Run HITL Gate Chat, and Structured Ask upload fields. Every pasted image is validated on the Web control plane, stored with its owning message or assignment input, previewed under current authorization and sandboxed CSP headers, and materialized onto the assigned execution host as an opaque `runtime_object` (`kind: "attachment"`) that the supervisor resolves for the receiving session.

## Domain entities

- **Clipboard image candidate** (client-only): a browser `File` extracted from `clipboardData.items` or `clipboardData.files`, normalized to PNG/JPEG with a collision-free filename before upload.
- **Dialogue attachment** ([media-domain ERD](../db/media-domain.md), `dialogue_attachments`): a validated, metadata-stripped PNG or JPEG image bound to exactly one owner (`librarian_message`, `space_message`, `specialist_input`, or `gate_chat_message`) via a typed 4-way XOR foreign key with `ON DELETE CASCADE`.
- **Scratch uploaded attachment** (`scratch_attachments`, `kind = 'uploaded_file'`): an execution-host runtime object published directly onto the active Scratch or Flow Studio AI Assistant assignment.
- **Host prompt resource block** (`PromptContentBlock` `{ type: "runtime_object", objectId, name, mimeType }`): an opaque run-scoped attachment reference materialized onto the assigned supervisor and translated to a confined ACP `resource_link` or, for [eligible Scratch uploads](scratch-input-delivery.md#delivery-and-acceptance-boundaries), a native ACP `image` on the host.

## State machine

The diagram shows the lifecycle of a dialogue image attachment from clipboard paste through validation, storage, host materialization, and withdrawal or cascade cleanup.

```mermaid
stateDiagram-v2
    [*] --> StagedClient : paste / drop / pick
    StagedClient --> RejectedClient : bounds or conversion failure
    StagedClient --> ValidatingServer : POST multipart/form-data
    ValidatingServer --> RejectedServer : 403 CSRF / 413 payload_too_large / 422 invalid_media / 409 conflict / 503 decoder_busy
    ValidatingServer --> Persisted : single ACID tx commit
    Persisted --> MaterializedOnHost : turn dispatch or recovery
    MaterializedOnHost --> Persisted : turn completes (canonical bytes retained)
    Persisted --> Cleared : withdraw or reset (content_bytes NULL)
    Persisted --> Deleted : parent ON DELETE CASCADE
    Cleared --> Deleted : parent ON DELETE CASCADE
```

## Process flows

The diagram shows how pasted screenshots move from browser composers through Web control-plane validation and PostgreSQL storage into supervisor `runtime_object` prompt blocks and authorized previews.

```mermaid
flowchart LR
    UI["Composer / Launcher (Ctrl+V / Cmd+V)"] -->|"multipart/form-data (payload + files)"| API["Route Handler (Auth + CSRF Origin)"]
    API -->|"Sequential sharp validatePassiveMediaQueued"| VAL["Canonical PNG/JPEG + SHA-256"]
    VAL -->|"Single ACID tx"| PG[("Postgres: dialogue_attachments")]
    PG -->|"Zero-redecode GET"| PREV["GET .../attachments/:id (mediaPreviewResponse)"]
    PG -->|"Dispatch / Retry / Recovery"| MAT["materializeDialogueAttachmentsToHost"]
    MAT -->|"publishRuntimeObject (kind=attachment)"| SUP["Assigned Supervisor Host"]
    SUP -->|"resolvePromptRuntimeObjects"| ACP["ACP Agent Session (resource_link)"]
```

### Bounds, CSRF, and logging contract

- **Dialogue image bounds:** up to **6** images per request (`DIALOGUE_MAX_FILES = 6`), **8 MiB** per image (`DIALOGUE_MAX_FILE_BYTES = 8_388_608`), **24 MiB** combined (`DIALOGUE_MAX_TOTAL_BYTES = 24 * 1024 * 1024`), validated strictly to `image/png` or `image/jpeg` (`width <= 4096`, `height <= 4096`, `width * height <= 12_000_000`, EXIF/metadata stripped via `sharp` `autoOrient()`). Multipart streams enforce a streaming byte cap (`DIALOGUE_MAX_MULTIPART_BYTES = 24 MiB + 512 KiB`, refusing overflow with `413 CONFIG { reason: "payload_too_large" }`) before buffering.
- **Scratch & Studio AI Assistant bounds:** retain existing Scratch limits (`MAX_UPLOAD_FILES = 10`, `MAX_UPLOAD_FILE_BYTES = 25 MiB`, `MAX_UPLOAD_TOTAL_BYTES = 100 MiB`) with streaming byte cap (`100 MiB + 1 MiB`, `413 payload_too_large`). Passive inline previews (`view=preview`) accept PNG/JPEG only up to **8 MiB** (`8_388_608` bytes), returning `413 PRECONDITION { reason: "preview_too_large" }` from metadata before fetching larger objects (images `> 8 MiB` render a `?view=original` download link). *(Implemented — [ADR-245](../decisions/adr-245.md)):* capable addressed supervisors accept Scratch launch and follow-up uploads via durable Run-scoped runtime objects (`scratch_turn_input_captures`), while genuinely unsupported hosts still fail fast with `409 PRECONDITION` (`workspace_protocol_unsupported`, `data_plane_unsupported`, or `multi_window_upload_unsupported`). `dialogue-attachments.ts` reserves non-scratch `dialogue-attachment-<id>.<ext>` `logicalName` prefixes (keeping `row.fileName` on the display block), and Web restricts `scratch-upload-` to Scratch runs (`runs.runKind === "scratch"`). See [Scratch input delivery](scratch-input-delivery.md).
- **CSRF & Content-Type guard:** only exact `application/json` or `multipart/form-data` media types are accepted (`text/plain` is refused); every `multipart/form-data` mutation and cookie-backed Scratch JSON mutation calls `assertInteractiveLaunchOrigin(request)` before reading body bytes, refusing cross-site origins with `403`.
- **Retention & cleanup:** Personal Librarian withdrawal (`withdrawMessage`) and reset (`requestLibrarianReset`) null `content_bytes` immediately, while `clearLibrarianHistory` and `runLibrarianRetention` cascade-delete rows. For `space_message`, `specialist_input`, and `gate_chat_message`, PostgreSQL `bytea` rows remain attached to their owning message/revision until parent-row deletion cascades (`ON DELETE CASCADE`), and host-materialized `runtime_object` copies follow `retention_class = 'run'` host GC.
- **Structured logging:** server modules emit `pino` logs (`dialogue-attachments`, `scratch.attachment-preview`, and owning domain loggers) with opaque `attachmentId`, `ownerKind`, `ownerId`, `runId`, `assignmentId`, `sha256` prefix, `verifiedMediaType`, `byteSize`, `width`, `height`, and `reason`. Raw bytes, base64 payloads, private filenames, cookies, signed URLs, and prompt bodies are never logged.

## Expectations

- **CLIP-01:** `extractClipboardImageFiles` reads `clipboardData.items` (`kind === "file"`, `image/*`) with deduplicated fallback to `clipboardData.files`, never intercepting plain-text paste; `normalizePastedImageFiles` converts browser-decodable non-PNG/JPEG pastes (such as WebP) to PNG, assigns collision-free safe names (`pasted-image-N.png`), and enforces configured count, byte, and MIME bounds.
- **CLIP-02:** `useImagePaste`, `PastedImageStrip`, `ImageAttachButton`, and `MessageImageAttachments` provide additive staging, leak-free `URL.revokeObjectURL` cleanup, keyboard removal with focus restoration, Escape-to-close preview lightboxes, and `StructuredAskUploadField` `clipboardData.items` fallback with staged image thumbnail preview.
- **CLIP-03:** TipTap `CapabilityComposer` supports optional `onPasteFiles` and `onDropFiles` via `useLatestRef`, handling image paste/drop cleanly while preserving plain-text, `/skill`, `@subagent`, and `{{variable}}` chip pastes and ignoring file events when disabled.
- **CLIP-04:** `ScratchLauncher` and `ScratchComposer` support Ctrl/Cmd+V paste, drag-and-drop, additive file merge, thumbnails, per-file removal, busy-state paste when `sendsWhileBusy`, and image-only Scratch follow-up messages (`scratchMessageInputSchema` allows `content: ""` when `files.length > 0`; `scratchPromptContentBlocks` omits empty leading text blocks).
- **CLIP-05:** `GET /api/scratch-runs/{runId}/attachments/{attachmentId}/preview` enforces session, Scratch/Studio-assistant, and knowledge-disclosure authorization (`404` unauthorized), rejects `> 8 MiB` passive previews with `413 PRECONDITION` (`preview_too_large`) before fetching bytes, serves verified PNG/JPEG images under sandboxed CSP + `nosniff` + `private, no-store` headers (`?view=original` forces download), and `ScratchConversation` renders inline thumbnails for uploaded images `<= 8 MiB` (falling back to `?view=original` download links above 8 MiB).
- **CLIP-06:** Flow Studio AI Assistant launch (`POST /api/studio/local-packages/{id}/assistant`) and follow-up (`.../{runId}/messages`) accept JSON and `multipart/form-data` under `assertHoldsLock`, persist `scratch_attachments` via `storeUploadedFiles` + `assertRuntimeObjectsReferenceable`, pass `contentBlocks`, and expose image paste in `StudioAiTab` via `fileAttachmentsEnabled`.
- **CLIP-07:** The main-lineage migration creates `dialogue_attachments` with a strict 4-way XOR owner CHECK (`librarian_message`, `space_message`, `specialist_input`, `gate_chat_message`) and `ON DELETE CASCADE`, adds `has_attachments` and `attachment_digest` to `space_discussion_messages` (relaxing `space_discussion_messages_shape_check` for empty body when `has_attachments = true`), adds `attachment_digest` to `librarian_messages`, and preserves existing rows on upgrade.
- **CLIP-08:** `web/lib/attachments/dialogue-attachments.ts` validates images sequentially via `validatePassiveMediaQueued` (with request `AbortSignal`), computes deterministic `attachmentDigest`, authorizes preview routes before loading `content_bytes` (`readDialogueAttachmentOwner` → `readDialogueAttachmentContent`), serves previews from verified canonical DB rows via `mediaPreviewResponse` without re-decoding on `GET`, and materializes host `runtime_object` blocks (`kind: "attachment"`, `retentionClass: "run"`, total blocks `< 64`) via `materializeDialogueAttachmentsToHost`.
- **CLIP-09:** Personal Librarian (`POST /api/librarian/messages`, `GET /api/librarian/attachments/{attachmentId}`, `LibrarianPanelBody`) commits attachments atomically with owner messages (allowing empty `body` with files), materializes them via `PreparedStart.messageId` in `startLibrarianTurn` across `Pending`→promoted turn 1, queued turns, and retries, restricts preview strictly to `conversation.userId === user.id`, and renders inline thumbnails alongside `LibrarianReceipt`.
- **CLIP-10:** Space Discussions (`POST /api/space-discussions`, `.../{discussionId}/messages`, `GET .../{discussionId}/attachments/{attachmentId}`, `SpaceNewLibrarianPanel`, `SpaceDiscussionLibrarianPanel`, `DiscussionView`) distinguish empty threads from image-only initial messages, materialize attachments in `dispatchSpaceDiscussionTurn` and retries, bind client idempotency keys to file fingerprints, and render shared thumbnails in drawer and full-page views.
- **CLIP-11:** Specialist Assignments (`POST /api/specialist-assignments`, `GET .../{assignmentId}/attachments/{attachmentId}`, `SpecialistAssignmentForm`, `[assignmentId]/page.tsx`) bind optional `attachmentDigest` in `intakeIdentity` without altering `objective_input` closed-keyset CHECK, deliver `contentBlocks` across company/project operational runs (`agents/launch.ts` on `turn.variant === "initial" && turn.ordinal === 0`) and project coordinator Flows (`flows/runner-agent.ts` on `promptOwner.variant === "node" && promptOwner.promptOrdinal === 0`), authorize preview by `assignments:read`, and display an Input & Attachments section on the detail page.
- **CLIP-12:** Run HITL Gate Chat (`POST /api/runs/{runId}/hitl/{hitlRequestId}/chat`, `GET .../chat/attachments/{attachmentId}`, `GateChatPanel`) accepts image-only turns in both route and `gate-chat.ts`, materializes attachments post-`client`-binding inside `driveGateChatTurn` for live `NeedsInput`, `NeedsInputIdle` resume, and `recoverPendingGateChatCreates` recovery while preserving `readOnlyTurn: true` and L3 neutrality, composes thumbnails with `gate-chat-revert-notice`, provides complete EN/RU copy within minimal `CLIENT_NAMESPACES`, and passes end-to-end Playwright `ClipboardEvent("paste")` verification across all target surfaces.

## Edge cases

- **EDGE-CLIP-01:** Cross-site `multipart/form-data` submissions (and cookie-backed Scratch JSON mutations) with `Origin` mismatch or `Sec-Fetch-Site: cross-site` are refused with `403` (`assertInteractiveLaunchOrigin`) before parsing files; capable addressed supervisors accept Scratch launch and follow-up `uploadedFiles` via durable Run-scoped runtime objects (`ADR-245`), while a genuinely unsupported addressed host without required preparation/upload capabilities still fails fast with `409 PRECONDITION` (`reason: "workspace_protocol_unsupported"` / `data_plane_unsupported` / `multi_window_upload_unsupported`), and `launchScratchRunStaged` refuses empty `prompt` with `uploadedFiles.length > 0` (`400 CONFIG`).
- **EDGE-CLIP-02:** Multi-image upload validation executes sequentially (`for...of`) so pasting up to 6 screenshots never triggers `503 decoder_busy` (`decodeConcurrency = 2`); `dialogue_attachments` `GET` previews serve canonical bytes with zero `sharp` decode; Scratch preview `GET` serializes concurrent decodes through a bounded queue so 4+ parallel thumbnail loads all return `200`; multipart bodies exceeding the streaming cap (`24.5 MiB` dialogue / `101 MiB` Scratch) fail fast with `413 CONFIG` (`reason: "payload_too_large"`), while corrupt, 0-byte, `>8 MiB` (within the streaming cap), or `>4096px` images fail with `422 PRECONDITION` (`reason: "invalid_media"`).
- **EDGE-CLIP-03:** Retrying an idempotency key with changed images fails with `409 CONFLICT` across Personal Librarian (`clientMessageId`), Space Discussions (`Idempotency-Key` and >7d `clientMessageId` fallback via `space_discussion_messages.attachment_digest`), and Specialist Assignments (`intakeIdentity` `specialist_intake_payload_conflict`), while exact payload+image replays return the stored receipt without duplicating rows.
- **EDGE-CLIP-04:** `withdrawMessage` and `requestLibrarianReset` clear `content_bytes` so withdrawn screenshots return `404` and are never delivered; `clearLibrarianHistory` and `runLibrarianRetention` cascade cleanly without FK errors; unauthorized principals (including non-owner global admins on Librarian, non-member admins on Space Discussions, and viewers where `projectMessageForViewerInTx` marks `restricted === true` via `restrictedOnBind` or `visibilityRefs`) receive `404` on preview and no attachment metadata in message DTOs.

## Linked artifacts

- [Implementation plan](../../.ai-factory/plans/paste_image_clipboard_support.md)
- [Traceability matrix](clipboard-image-paste-traceability.md)
- [Media domain ERD](../db/media-domain.md)
- [Web OpenAPI contract](../api/web.openapi.yaml)
- [Scratch runs](scratch-runs.md) · [Librarian conversation](librarian-conversation.md) · [Space discussions](space-discussions.md) · [Specialist assignments](specialist-assignments.md) · [HITL](hitl.md) · [Visual file review](media-review.md)
