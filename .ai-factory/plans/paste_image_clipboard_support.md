# Implementation Plan: Clipboard Image & Screenshot Paste Support Across Dialogue Surfaces (SDD + TDD)

Branch: `paste_image_clipboard_support`  
Created: 2026-12-06  
Refined: 2026-12-06 (SDD spec-freeze + TDD RED → GREEN → REFACTOR + adversarial codebase audit)  
Target workspace: MAIster Web control plane (`web/`), contracts & analytics (`docs/`), validation coverage gate (`scripts/validate-requirement-coverage.mjs`). No supervisor wire protocol changes required.

## Settings

- **Methodology:** **SDD + TDD** — Phase 0 freezes all specifications (requirements, system analytics, OpenAPI wire contracts, DB schema/constraints, and bidirectional traceability matrix) and validates them before code is written. Every implementation task follows strict **RED → GREEN → REFACTOR** with non-overlapping, behavior-driven tests (no trivial getter/snapshot/mock-mirroring tests) and adheres to **SOLID, KISS, and DRY** principles and repository conventions (`CLAUDE.md`, `web/CLAUDE.md`, `.ai-factory/rules/*`).
- **Testing:** yes — Vitest unit/DOM (`pnpm --filter maister-web test:unit`, with `// @vitest-environment jsdom` for `*.dom.test.ts`), PostgreSQL integration (`pnpm --filter maister-web test:integration`), and Playwright browser E2E (`pnpm --filter maister-web test:e2e`, `test:e2e:librarian`). Every test path matches [web/vitest.workspace.ts](../../web/vitest.workspace.ts) collection globs.
- **Logging:** verbose — structured `pino` diagnostics controlled by `LOG_LEVEL` (default `info`, `debug` in dev) on server boundaries and a gated client debug helper (`NODE_ENV !== "production"` / `localStorage["maister:debug:paste"] === "1"`). `DEBUG` records entry, MIME/dimension validation, file counts, byte sizes, and materialization steps; `INFO` records committed attachment persistence and host `runtime_object` materialization; `WARN` records validation/CSRF/idempotency/authz refusals and duplicate-name renames; `ERROR` records unexpected decode failures, host publish failures, and compensation actions. **Security invariant:** never log raw bytes, base64 payloads, private filenames, cookies, signed URLs, or user prompt bodies; log opaque IDs (`attachmentId`, `ownerKind`, `ownerId`, `runId`, `assignmentId`), `sha256` prefix, `verifiedMediaType`, `byteSize`, `width`, `height`, and typed `reason` codes.
- **Docs:** yes — specs freeze in **Phase 0 (Task 0)** and reconcile/flip from `Planned` → `Implemented` in **Phase 7 (Task 16)** via `aif-docs`, gated by `pnpm validate:contracts`, `pnpm validate:docs:all`, and `pnpm --filter maister-web db:erd --check`.

## Roadmap Linkage

- **Milestone:** `R3. Managed Preview Environments & Multimodal Visual Evidence ("Eyes")`
- **Rationale:** Extends R3's validated passive-media pipeline and ACP `runtime_object` delivery from Structured Ask fields to first-class clipboard screenshot pasting across all interactive dialogue starts and turns on the platform.

---

## Surface Audit Matrix (Baseline Gaps)

Codebase audit verified that **only one component** (`StructuredAskUploadField`) currently handles clipboard image paste (`onPaste`), limited to v2 Structured Ask `file`/`image` question cards (`clipboardData.files[0]` only, no `clipboardData.items` fallback, no thumbnail preview). All six underlying ACP dispatchers already share the `runtime_object` (`kind: "attachment"`) → supervisor `resolvePromptRuntimeObjects` → ACP `resource_link` (`file://...`, `mimeType`) delivery path (max 64 blocks in `PromptPayloadSchema` / `SendPromptRequestSchema` / `SteerBodySchema`; empty `prompt`/`text` allowed on supervisor wire).

| Surface | Stage | UI Entry Point(s) | Current UI Paste / Attach | Current API / DB Support | ACP `contentBlocks` Seam | Target Phase |
| --- | --- | --- | --- | --- | --- | --- |
| **Structured Ask v2 upload field** | In-dialogue (HITL) | `web/components/hitl/structured-ask-upload-field.tsx` | Picker + DnD + `onPaste` (`files[0]` only, no `items` fallback, no preview) | Yes (`hitl_media_uploads` + `media_publications`) | Yes | Phase 1 (T02) |
| **Scratch Runs — Launch** | Start of dialogue | `web/components/scratch/scratch-launcher.tsx` (`/scratch-runs/new`, `/product/projects/[slug]/new`, `ScratchLaunchPopover`) | Picker only + previews (replaces array; no paste/DnD; duplicate `image.png` rejected) | Yes (`POST /api/scratch-runs` multipart → `scratch_attachments`; **explicitly unsupported on `hostPreparesWorkspace`**) | Yes (`scratchPromptContentBlocks`) | Phase 2 (T04) |
| **Scratch Runs — Composer** | In-dialogue (idle / steer / queue) | `web/components/scratch/scratch-composer.tsx` (`/scratch-runs/[runId]`) | Bare `<input type="file">` (no paste/DnD, no previews/remove, disabled while busy; transcript shows plain text for non-capture uploads) | Yes (`POST /api/scratch-runs/[runId]/messages` multipart → `scratch_attachments`; `scratchMessageInputSchema` blocks empty `content`) | Yes (`scratchPromptContentBlocks`) | Phase 2 (T04–T05) |
| **Flow Studio AI Assistant** | Start + In-dialogue | `web/components/studio/studio-ai-tab.tsx` (`/studio/edit/[id]`) | None (`attachmentsEnabled={false}` passed to `ScratchConversation`) | Rejected (`attachments.max(0)`, JSON-only routes) | Capable (runs on Scratch engine) | Phase 2 (T06) |
| **Personal Librarian** | Start + In-dialogue | `web/components/librarian/librarian-panel.tsx` (`LibrarianPanelBody`) | None (paperclip only attaches page `{ runId \| projectSlug }`) | JSON-only (`POST /api/librarian/messages`); `run_id` may be `Pending`/unplaced on turn 1 | Yes (`web/lib/librarian/runtime.ts:946-969`; needs `PreparedStart.messageId`) | Phase 4 (T09–T10) |
| **Space Discussions / Space Librarian** | Start + In-dialogue | `SpaceNewLibrarianPanel`, `SpaceDiscussionLibrarianPanel` (`librarian-panel.tsx`), `DiscussionView` (`web/components/spaces/discussion-view.tsx`) — custom `<article>` lists (not `TranscriptView`) | None | JSON-only (`POST /api/space-discussions`, `/messages`); no `run_id` at submit time (per-turn runs); `space_discussion_messages_shape_check` blocks empty `body` | Yes (`web/lib/spaces/scoped-turns.ts:1466-1493`) | Phase 5 (T11) |
| **Specialist Assignments (Project & Company)** | Start of dialogue | `web/components/specialist-assignments/assignment-form.tsx` (`/specialist-assignments`); detail page has no Input/Attachments section | None | JSON-only (`POST /api/specialist-assignments`); run placed asynchronously; `objective_input` has closed-keyset CHECK | Yes (`web/lib/agents/launch.ts:4913`, `web/lib/flows/runner-agent.ts:2220`) | Phase 6 (T12) |
| **Run HITL Gate Chat** | In-dialogue (answer-only Q&A) | `web/components/runs/gate-chat-panel.tsx` (`/runs/[runId]`) | None (`renderAttachments` used for L3 revert notice) | JSON-only (`POST /api/runs/[runId]/hitl/[hitlRequestId]/chat`); both route and `gate-chat.ts:771` block empty `message` | Capable (`web/lib/services/gate-chat.ts:1310` `client.prompt`) | Phase 6 (T13) |

**Explicit boundaries (out of scope / unsupported placement):**
- **Out of scope:** Board Task creation/editing (`NewTaskModal`, `TaskMarkdownEditor`), Task `@agent` comments (`CommentComposer`), Legacy HITL decision/interrupt textareas (`HitlDecisionControls`, `NodeInterruptControls`), and Code Review diff comments (`ReviewCommentComposer`).
- **Explicit placement boundary (Addressed-Supervisor Scratch Launch):** `hostPreparesWorkspace = true` currently has no post-`workspace.prepare` Scratch `session.create` dispatcher (`service.ts:1707-1756`, `scratch-placement.integration.test.ts:1755-1803`). Launching a Scratch Run with `uploadedFiles` on an addressed supervisor continues to fail fast with `409 PRECONDITION` (`reason: "workspace_protocol_unsupported"`), surfaced with clear EN/RU guidance in `ScratchLauncher`. Follow-up messages on an already-open Scratch run continue to support full uploads/pasted screenshots.

---

## SDD Requirements Specification & Traceability (`CLIP-01`..`CLIP-16`)

Frozen in Phase 0 (`docs/system-analytics/clipboard-image-paste.md` + `docs/system-analytics/clipboard-image-paste-traceability.md`, registered as group `clipboard-image-paste` in `scripts/validate-requirement-coverage.mjs`):

| Req ID | Concrete Specification & Observable Acceptance Criterion | Owning Task(s) | Primary Verification Lane |
| --- | --- | --- | --- |
| `CLIP-01` | Extracting clipboard images inspects `clipboardData.items` (`kind === "file"`, `type.startsWith("image/")`) with deduplicated fallback to `clipboardData.files`; plain-text paste (no image files) is never intercepted (`preventDefault` not called). | T01 | `unit` (`clipboard-images.test.ts`) |
| `CLIP-02` | Client normalizer converts browser-decodable non-PNG/JPEG pasted images (e.g. `image/webp`, `image/bmp`) to `image/png`, assigns collision-free safe names (`pasted-image-1.png`, ...) compatible with `safeUploadFileName()`, and enforces per-surface `maxFiles`, `maxFileBytes`, `maxTotalBytes`, and `allowedMimeTypes`. | T01 | `unit` (`clipboard-images.test.ts`) |
| `CLIP-03` | Reusable `useImagePaste`, `PastedImageStrip`, `ImageAttachButton`, and `MessageImageAttachments` provide additive file staging, leak-free `URL.revokeObjectURL` cleanup, keyboard removal with focus preservation, Escape-to-close preview lightbox, and `StructuredAskUploadField` `clipboardData.items` fallback + staged image thumbnail. | T02 | `unit` (jsdom: `pasted-image-strip.dom.test.ts`, `structured-ask-upload-field.dom.test.ts`) |
| `CLIP-04` | TipTap `CapabilityComposer` accepts optional `onPasteFiles`/`onDropFiles`, intercepts image paste/drop via `useLatestRef`, leaves plain text / `/skill` / `@subagent` / `{{variable}}` intact, and ignores file events when `disabled`. | T03 | `unit` (jsdom: `capability-composer.dom.test.ts`) |
| `CLIP-05` | `ScratchLauncher` & `ScratchComposer` support Ctrl/Cmd+V paste, drag-drop, additive file merge, previews, per-file removal, busy-state paste when `sendsWhileBusy`, image-only follow-up messages (`scratchMessageInputSchema` allows `content: ""` when `files.length > 0`; `scratchPromptContentBlocks` omits empty leading text block), and clear localized copy if addressed launch returns `workspace_protocol_unsupported`. | T04 | `unit` (jsdom) + `integration` (`scratch-message-attachments.integration.test.ts`) |
| `CLIP-06` | `GET /api/scratch-runs/{runId}/attachments/{attachmentId}/preview` enforces session + project/Studio-assistant + knowledge-disclosure authorization (`404` unauthorized), serializes `sharp` decode through a bounded queue so ≥4 concurrent thumbnail loads all return `200` (no `503 decoder_busy` storm), sets sandboxed CSP + `nosniff` + `private, no-store`, and renders inline thumbnails in `ScratchConversation`. | T05 | `integration` (`attachment-preview.integration.test.ts`) |
| `CLIP-07` | Flow Studio AI Assistant launch (`POST /api/studio/local-packages/{id}/assistant`) and follow-up (`.../{runId}/messages`) accept `application/json` or `multipart/form-data` (with CSRF origin guard), enforce `assertHoldsLock`, persist `scratch_attachments` via `storeUploadedFiles` + `assertRuntimeObjectsReferenceable`, pass `contentBlocks`, and enable image/file paste in `StudioAiTab` (`fileAttachmentsEnabled` decoupled from repo metadata attachments). | T06 | `integration` (`studio-assistant-attachments.integration.test.ts`) |
| `CLIP-08` | Main-lineage Drizzle migration creates `dialogue_attachments` (4-way typed polymorphic XOR CHECK across `librarian_message`, `space_message`, `specialist_input`, `gate_chat_message`, `ON DELETE CASCADE`, `byte_size BETWEEN 1 AND 8388608`, `verified_media_type IN ('image/png','image/jpeg')`, `width/height BETWEEN 1 AND 4096`), adds `space_discussion_messages.has_attachments` + `attachment_digest` + updated `space_discussion_messages_shape_check`, adds `librarian_messages.attachment_digest`, passes upgrade-from-populated-predecessor check, and updates `docs/db/schema.dbml`. | T07 | `integration` (`dialogue-attachments-schema.integration.test.ts`, `migration-journal-integrity.test.ts`) |
| `CLIP-09` | Shared `web/lib/attachments/dialogue-attachments.ts` enforces `assertInteractiveLaunchOrigin` on `multipart/form-data` (`403` cross-site), enforces `maxFiles = 6` / `maxFileBytes = 8 MiB` / `maxTotalBytes = 24 MiB`, validates images **sequentially** via `validatePassiveMedia` (avoiding `decodeConcurrency = 2` self-contention, stripping EXIF, rejecting corrupt/0-byte/oversized with `422 invalid_media`), serves previews directly from verified canonical DB bytes via `mediaPreviewResponse` (zero `sharp` decode on `GET`), computes deterministic `attachmentDigest`, and materializes host `runtime_object` blocks (`kind: "attachment"`, `retentionClass: "run"`, total blocks `< 64`). | T08 | `unit` (`dialogue-attachments.test.ts`) + `integration` (`dialogue-attachments.integration.test.ts`) |
| `CLIP-10` | Personal Librarian (`POST /api/librarian/messages`, `GET /api/librarian/attachments/{attachmentId}`, `LibrarianPanelBody`) supports JSON + multipart (image-only allowed), `clientMessageId` replay vs `409` attachment-digest conflict, `PreparedStart.messageId` → `startLibrarianTurn` `contentBlocks` materialization (turn 1 `Pending` → promoted, queued, retry), byte clearing on `withdrawMessage` AND `requestLibrarianReset`, cascade hygiene on `clearLibrarianHistory`/`runLibrarianRetention`, owner-only preview (`404` for non-owner & global admin), and paste + `PhotoIcon` button + inline thumbnails. | T09, T10 | `integration` (`message-attachments.integration.test.ts`) + `unit` (jsdom: `panel-image-paste.dom.test.ts`) |
| `CLIP-11` | Space Discussions (`POST /api/space-discussions`, `.../{discussionId}/messages`, `GET .../{discussionId}/attachments/{attachmentId}`, `SpaceNewLibrarianPanel`, `SpaceDiscussionLibrarianPanel`, `DiscussionView`) support JSON + multipart (distinguishing empty thread vs image-only first message), `Idempotency-Key` + >7d `clientMessageId` `attachment_digest` replay vs `409` conflict, `dispatchSpaceDiscussionTurn` + retry `contentBlocks` materialization, dual-path restriction (`projectMessageForViewerInTx` `view.restricted` → `404` on preview and omitted from DTO), and file-fingerprint-bound UI idempotency keys + shared thumbnail rendering. | T11 | `integration` (`discussion-attachments.integration.test.ts`) + `unit` (jsdom: `discussion-image-paste.dom.test.ts`) |
| `CLIP-12` | Specialist Assignments (`POST /api/specialist-assignments`, `GET .../{assignmentId}/attachments/{attachmentId}`, `SpecialistAssignmentForm`, `[assignmentId]/page.tsx`) support JSON + multipart with `assertInteractiveLaunchOrigin`, `intakeIdentity` optional `attachmentDigest` preserving legacy digest & enforcing `preparedRequest` invariant + `409` conflict without altering `objective_input` closed-keyset CHECK, `assignments:read` preview authz (`404` unauthorized), ACP `contentBlocks` delivery on all 3 paths (`agents/launch.ts` when `turn.variant === "initial" && turn.ordinal === 0`; `flows/runner-agent.ts` when `promptOwner.variant === "node" && promptOwner.promptOrdinal === 0`), file-bound `knowledgeDeliveryKey`, and an Input & Attachments detail section. | T12 | `integration` (`assignment-attachments.integration.test.ts`) + `unit` (jsdom: `assignment-form-paste.dom.test.ts`) |
| `CLIP-13` | Run HITL Gate Chat (`POST /api/runs/{runId}/hitl/{hitlRequestId}/chat`, `GET .../chat/attachments/{attachmentId}`, `GateChatPanel`) supports JSON + multipart (image-only allowed in both `route.ts` and `gate-chat.ts:771`), pre/post authz checks, post-`client`-binding `contentBlocks` materialization inside `driveGateChatTurn` (covering live `NeedsInput`, `NeedsInputIdle` resume, and `recoverPendingGateChatCreates` crash recovery with `readOnlyTurn: true` + L3 neutrality), and `GateChatTranscript` composing `MessageImageAttachments` alongside `gate-chat-revert-notice`. | T13 | `integration` (`gate-chat-attachments.integration.test.ts`) + `unit` (jsdom: `gate-chat-panel-paste.dom.test.ts`) |
| `CLIP-14` | All new user-visible strings exist in both `web/messages/en.json` and `web/messages/ru.json`, and `web/i18n/client-namespaces.ts` stays minimal and exact (`i18n-client-namespaces.test.ts`). | T14 | `unit` (`i18n-client-namespaces.test.ts`) |
| `CLIP-15` | Real browser Playwright E2E (`web/e2e/clipboard-image-paste.spec.ts`) exercises `ClipboardEvent("paste")` across Scratch Launcher, Scratch Composer, Personal Librarian, Space Discussions, Flow Studio AI Assistant, Specialist Assignments, and Gate Chat with visible thumbnails, remove, submit, sandboxed preview `200`, keyboard accessibility, and zero console/page errors. | T15 | `e2e` (`pnpm --filter maister-web test:e2e e2e/clipboard-image-paste.spec.ts`) |
| `CLIP-16` | Frozen OpenAPI, system analytics, screen docs, DBML ERD, and bidirectional traceability matrix pass all repository validation gates (`validate:contracts`, `validate:docs:all`, `db:erd --check`, `typecheck`, `build`). | T00, T16 | Repo validation gates |

---

## Target Architecture, API Contracts & Design Principles (SOLID / KISS / DRY)

```mermaid
flowchart LR
    UI["Composer / Launcher (Ctrl+V / Cmd+V / Picker / Drop)"] -->|"multipart/form-data (payload + files)"| API["Owning Route Handler (Auth + Origin + Parse)"]
    API -->|"Sequential sharp validatePassiveMedia"| VAL["Canonical PNG/JPEG Bytes + SHA-256"]
    VAL -->|"Single ACID tx with owner row"| PG[("Postgres: dialogue_attachments")]
    PG -->|"Authorized zero-redecode GET"| PREV["GET .../attachments/:id (mediaPreviewResponse)"]
    PG -->|"Turn dispatch / resume / recovery"| MAT["materializeDialogueAttachmentsToHost"]
    MAT -->|"publishRuntimeObject (kind=attachment)"| SUP["Assigned Supervisor Host"]
    SUP -->|"resolvePromptRuntimeObjects -> resource_link"| ACP["ACP Agent Session"]
```

### Module Ownership (SOLID / KISS / DRY)

1. **`web/lib/attachments/clipboard-images.ts` (Pure Client Logic — SRP):** Zero React/DOM side effects beyond `DataTransfer` & optional `<canvas>` conversion. Owns clipboard extraction (`items` + `files` dedup), WebP→PNG normalization, unique filename generation, and client bounds checking.
2. **`web/components/attachments/{use-image-paste.ts,pasted-image-strip.tsx,message-image-attachments.tsx}` (Reusable UI Layer — DRY):** One hook and two small presentational components reused across all 7 surfaces (eliminating duplicated preview URL management, lightbox logic, and error rendering).
3. **`web/lib/attachments/dialogue-attachments.ts` (Single Server Media Boundary — SRP/DIP):** One `server-only` domain service owning multipart parsing, `assertInteractiveLaunchOrigin` CSRF guard on multipart, sequential `validatePassiveMedia` validation, deterministic `attachmentDigest`, typed CRUD over `dialogue_attachments`, zero-redecode `mediaPreviewResponse` serving, and `materializeDialogueAttachmentsToHost`. Route handlers stay thin and own only surface-specific authorization and transaction orchestration.
4. **Shared `ImageRepresentation` type:** Export `ImageRepresentation` directly from `web/lib/execution-host/media-representation.ts` (no duplicated response-header builders).

### Frozen HTTP API Contract Summary (Reflected in `docs/api/web.openapi.yaml` in Task 0)

Every modified `POST` endpoint remains **100% backward-compatible** with `application/json` and adds `multipart/form-data` (`payload`: JSON string + `files`: binary file parts):

| Endpoint | Auth & Origin Guard | Request Body | Success | Refusals |
| --- | --- | --- | --- | --- |
| `POST /api/scratch-runs` | `requireActiveSession` + `launchRun` + `assertInteractiveLaunchOrigin` on multipart | `application/json` \| `multipart/form-data` (≤10 files, ≤25 MiB/file, ≤100 MiB total; `prompt` required when `files.length > 0`) | `200`/`201` SSE / JSON | `400/422 CONFIG`, `403` cross-site origin, `409 PRECONDITION` (`workspace_protocol_unsupported` on addressed launch with files, limit exceeded) |
| `POST /api/scratch-runs/{runId}/messages` | `requireActiveSession` + `operateScratchRun` + `assertInteractiveLaunchOrigin` on multipart | `application/json` \| `multipart/form-data` (`content: ""` allowed when `files.length > 0`) | `200` JSON | `400/422 CONFIG`, `403` cross-site, `409 PRECONDITION` |
| `GET /api/scratch-runs/{runId}/attachments/{attachmentId}/preview` | `requireActiveSession` + `authorizeProjectScratchRun("read")` or `assertLocalPackageAssistantActor(requireLock: false)` + `authorizeRunMediaReader` + `assertRunKnowledgeDisclosure` | Query `?view=preview\|original` | `200` `image/png\|jpeg` (sandboxed CSP) or `attachment` | `401`, `404` (missing/unauthorized), `415` (non-previewable without `view=original`) |
| `POST /api/studio/local-packages/{id}/assistant` & `.../{runId}/messages` | `requireGlobalRole("member")` + `assertHoldsLock` + `assertInteractiveLaunchOrigin` on multipart | `application/json` \| `multipart/form-data` (≤10 files; follow-up allows `content: ""` with files) | `200` SSE / JSON | `403` cross-site, `409` lock/limit |
| `POST /api/librarian/messages` | `requireActiveSession` + `assertSubjectVisible` + `assertInteractiveLaunchOrigin` on multipart | `application/json` \| `multipart/form-data` (≤6 PNG/JPEG, ≤8 MiB each, ≤24 MiB total; `body: ""` allowed with files) | `200` (deduped) / `202` (new) | `403` cross-site, `409 CONFLICT` (`clientMessageId` digest mismatch), `422 PRECONDITION` (`invalid_media`) |
| `GET /api/librarian/attachments/{attachmentId}` | `requireActiveSession` + strictly `conversation.userId === user.id` + not withdrawn/masked | Query `?view=preview\|original` | `200` `image/png\|jpeg` (sandboxed CSP) | `401`, `404` (foreign user, global admin, withdrawn) |
| `POST /api/space-discussions` & `.../{discussionId}/messages` | `requireActiveSession` + `Idempotency-Key` + `authorizeDiscussionAccessInTx` + `assertInteractiveLaunchOrigin` on multipart | `application/json` \| `multipart/form-data` (≤6 PNG/JPEG, ≤8 MiB each, ≤24 MiB total; empty `initialMessage`/`body` allowed with files) | `201` / `202` | `403` cross-site, `409 CONFLICT` (`idempotency_payload_mismatch`), `422 PRECONDITION` (`invalid_media`) |
| `GET /api/space-discussions/{discussionId}/attachments/{attachmentId}` | `requireActiveSession` + `authorizeDiscussionAccessInTx` + `projectMessageForViewerInTx` (`!view.restricted`) | Query `?view=preview\|original` | `200` `image/png\|jpeg` (sandboxed CSP) | `401`, `404` (unauthorized, non-member admin, `restrictedOnBind`, or inaccessible `visibilityRefs`) |
| `POST /api/specialist-assignments` | `requireActiveSession` + `assertInteractiveLaunchOrigin` + `assignments:submit` | `application/json` \| `multipart/form-data` (≤6 PNG/JPEG, ≤8 MiB each, ≤24 MiB total; `objective`/`expectedOutcome` remain required) | `200` (replay) / `201` (new) | `403` cross-site, `409 CONFLICT` (`specialist_intake_payload_conflict`), `422 PRECONDITION` (`invalid_media`) |
| `GET /api/specialist-assignments/{assignmentId}/attachments/{attachmentId}` | `requireActiveSession` + `assignments:read` | Query `?view=preview\|original` | `200` `image/png\|jpeg` (sandboxed CSP) | `401`, `404` (unauthorized) |
| `POST /api/runs/{runId}/hitl/{hitlRequestId}/chat` | `requireActiveSession` + pre/post `answerHitl` & `assertRunKnowledgeDisclosure` + `assertInteractiveLaunchOrigin` on multipart | `application/json` \| `multipart/form-data` (≤6 PNG/JPEG, ≤8 MiB each, ≤24 MiB total; `message: ""` allowed with files) | `200` JSON | `403` cross-site, `404`, `409`, `422 PRECONDITION` (`invalid_media`) |
| `GET /api/runs/{runId}/hitl/{hitlRequestId}/chat/attachments/{attachmentId}` | Same pre/post authz as `GET .../chat` | Query `?view=preview\|original` | `200` `image/png\|jpeg` (sandboxed CSP) | `401`, `404` (unauthorized or mismatched run/hitl) |

### Exact Database Schema & Migration Design (Frozen in Phase 0, Implemented in Task 7)

Allocate the next main-lineage migration via `pnpm --filter maister-web db:generate` (renumbered to `0487_dialogue_attachments.sql` after `0486_stage_d_terminal_launch_settlement.sql` on rebase onto master) and regenerate `docs/db/erd.dbml` via `pnpm --filter maister-web db:erd`.

1. **New table `dialogue_attachments` (`web/lib/db/schema.ts`):**
   - `id text PRIMARY KEY`
   - `owner_kind text NOT NULL` — CHECK `owner_kind IN ('librarian_message', 'space_message', 'specialist_input', 'gate_chat_message')`
   - `librarian_message_id text REFERENCES librarian_messages(id) ON DELETE CASCADE`
   - `space_discussion_id text`, `space_message_id text` — composite FK `(space_discussion_id, space_message_id) REFERENCES space_discussion_messages(discussion_id, id) ON DELETE CASCADE`
   - `specialist_assignment_id text`, `specialist_input_revision integer` — composite FK `(specialist_assignment_id, specialist_input_revision) REFERENCES specialist_input_revisions(assignment_id, revision) ON DELETE CASCADE`
   - `gate_chat_message_id text REFERENCES gate_chat_messages(id) ON DELETE CASCADE`
   - Exact 4-way XOR CHECK `dialogue_attachments_owner_xor_check`:
     - `owner_kind = 'librarian_message'` ⇒ `librarian_message_id IS NOT NULL` AND all other owner columns `IS NULL`
     - `owner_kind = 'space_message'` ⇒ `space_discussion_id IS NOT NULL AND space_message_id IS NOT NULL` AND all other owner columns `IS NULL`
     - `owner_kind = 'specialist_input'` ⇒ `specialist_assignment_id IS NOT NULL AND specialist_input_revision IS NOT NULL` AND all other owner columns `IS NULL`
     - `owner_kind = 'gate_chat_message'` ⇒ `gate_chat_message_id IS NOT NULL` AND all other owner columns `IS NULL`
   - `ordinal integer NOT NULL` — CHECK `ordinal >= 0 AND ordinal < 6`
   - `file_name text NOT NULL` — CHECK `char_length(file_name) BETWEEN 1 AND 160`
   - `verified_media_type text NOT NULL` — CHECK `verified_media_type IN ('image/png', 'image/jpeg')`
   - `byte_size integer NOT NULL` — CHECK `byte_size BETWEEN 1 AND 8388608`
   - `sha256 text NOT NULL` — CHECK `sha256 ~ '^[a-f0-9]{64}$'`
   - `width integer NOT NULL` — CHECK `width BETWEEN 1 AND 4096`
   - `height integer NOT NULL` — CHECK `height BETWEEN 1 AND 4096`
   - `content_bytes bytea` (`NOT NULL` on insert; nulled only on explicit withdrawal/reset hygiene)
   - `created_by_user_id text NOT NULL REFERENCES users(id) ON DELETE RESTRICT`
   - `created_at timestamp with time zone NOT NULL DEFAULT now()`
   - Partial unique indexes per owner on `(owner_fk, ordinal)` + B-tree lookup indexes on each owner FK (`librarian_message_id`, `(space_discussion_id, space_message_id)`, `(specialist_assignment_id, specialist_input_revision)`, `gate_chat_message_id`).
2. **Additive columns & CHECK update on `space_discussion_messages`:**
   - Add `has_attachments boolean NOT NULL DEFAULT false` and `attachment_digest text` (nullable).
   - Replace `space_discussion_messages_shape_check` (`schema.ts:16003-16006`) so `length("body") BETWEEN 1 AND 60000` becomes `((length("body") BETWEEN 1 AND 60000) OR ("has_attachments" = true AND length("body") = 0))`.
3. **Additive column on `librarian_messages`:**
   - Add `attachment_digest text` (nullable; `NULL` for legacy text-only rows).
4. **Upgrade safety:** Strictly additive; existing rows keep `has_attachments = false` and `attachment_digest = NULL` with zero downtime and zero backfill required.

---

## Commit Plan

- **Commit 1** (after Task 0): `docs(sdd): freeze clipboard image paste specs, OpenAPI contracts, DB schema, and traceability matrix`
- **Commit 2** (after Tasks 1–3): `feat(web): add shared clipboard image paste hook, preview strip, and CapabilityComposer paste support`
- **Commit 3** (after Tasks 4–6): `feat(scratch,studio): enable clipboard image paste, verified previews, and Studio AI assistant attachments`
- **Commit 4** (after Tasks 7–8): `feat(db,media): add dialogue_attachments migration, validation, CSRF guard, and host materialization service`
- **Commit 5** (after Tasks 9–11): `feat(librarian,spaces): support clipboard image attachments in Personal Librarian and Space Discussions`
- **Commit 6** (after Tasks 12–13): `feat(specialists,gate-chat): support clipboard image attachments in Specialist Assignments and HITL Gate Chat`
- **Commit 7** (after Tasks 14–16): `test,docs: add EN/RU copy, Playwright clipboard paste E2E, and flip SDD traceability to Implemented`

---

## Tasks

### Phase 0: SDD Specification Freeze (Before Implementation)

- [x] **T00 — Freeze system analytics, OpenAPI contracts, DB spec, screen contracts, and bidirectional traceability matrix**
  - **Requirements:** `CLIP-16` (authoritative baseline for `CLIP-01`..`CLIP-15`).
  - **Deliverable:**
    - Create `docs/system-analytics/clipboard-image-paste.md` declaring `CLIP-01`..`CLIP-16` with concrete acceptance criteria, bounds, CSRF rules, `decodeConcurrency` invariants, dual Space restriction semantics, specialist turn/node predicates, and the explicit addressed-supervisor launch boundary.
    - Create `docs/system-analytics/clipboard-image-paste-traceability.md` mapping every `CLIP-01`..`CLIP-16` to owning task (`T01`..`T16`) and planned primary test title (`Status: Planned`), and register the `clipboard-image-paste` group in `scripts/validate-requirement-coverage.mjs` (plus add `"validate:clipboard-paste-coverage"` to root `package.json` and `validate:docs:all`).
    - Amend owning analytics & DB docs (`docs/system-analytics/scratch-runs.md`, `librarian-conversation.md`, `space-discussions.md`, `specialist-assignments.md`, `hitl.md`, `media-review.md`, `docs/db/media-domain.md`) and screen contracts (`docs/screens/components.md`, `runs/scratch-run.md`, `chrome/launch-dialog.md`, `chrome/librarian-panel.md`, `projects/multi-project-spaces.md`, `specialist-assignments.md`, `runs/flow-run.md`) to cross-reference the frozen behavior.
    - Amend `docs/api/web.openapi.yaml` with the exact `oneOf` (`application/json` / `multipart/form-data`) request bodies, `DialogueAttachmentSummary` schema, `GET .../attachments/{attachmentId}` preview operations, and `403`/`409`/`422` refusals.
    - **Gate (must pass before Task 1):** `pnpm validate:contracts && pnpm validate:docs && pnpm validate:clipboard-paste-coverage`.
  - **Files:** `docs/system-analytics/clipboard-image-paste.md`, `docs/system-analytics/clipboard-image-paste-traceability.md`, `scripts/validate-requirement-coverage.mjs`, `package.json`, `docs/api/web.openapi.yaml`, `docs/db/media-domain.md`, `docs/system-analytics/{scratch-runs,librarian-conversation,space-discussions,specialist-assignments,hitl,media-review}.md`, `docs/screens/{components,specialist-assignments}.md`, `docs/screens/runs/{scratch-run,flow-run}.md`, `docs/screens/chrome/{launch-dialog,librarian-panel}.md`, `docs/screens/projects/multi-project-spaces.md`.
  - **LOGGING REQUIREMENTS:**
    - Freeze the `dialogue-attachments` structured logging contract and redaction invariants (opaque IDs, `sha256` prefix, `verifiedMediaType`, `byteSize`, `width`, `height`, `reason`; never bytes, filenames, cookies, signed URLs, or prompt text) in `docs/system-analytics/clipboard-image-paste.md` and `docs/system-analytics/media-review.md`.

---

### Phase 1: Shared Clipboard Paste & Preview Primitives (TDD)

- [x] **T01 — Create shared clipboard image extraction, WebP-to-PNG normalization, and validation helper** (depends on T00)
  - **Requirements:** `CLIP-01`, `CLIP-02`.
  - **RED (failing tests first):** Write `web/lib/attachments/__tests__/clipboard-images.test.ts` (unit, node env) asserting:
    1. `extractClipboardImageFiles` reads `clipboardData.items` (`kind === "file"`, `image/*`), deduplicates overlapping `clipboardData.files`, and falls back to `files` when `items` is empty.
    2. `shouldPreventDefaultPaste` returns `false` for plain-text clipboard (no images) and `true` when image files are extracted without non-empty user prose.
    3. `normalizePastedImageFiles` renames repeated `image.png` / `""` pastes to unique safe names (`pasted-image-1.png`, `pasted-image-2.png`) avoiding collisions with `existingFileNames`, converts `image/webp` via injected/browser rasterizer to `image/png` (with `conversion_failed` rejection when conversion fails), and enforces `maxFiles`, `maxFileBytes`, `maxTotalBytes`, and `allowedMimeTypes`.
  - **GREEN (minimal implementation):** Implement pure, dependency-injected `web/lib/attachments/clipboard-images.ts` (`extractClipboardImageFiles`, `shouldPreventDefaultPaste`, `normalizePastedImageFiles`, `formatAttachmentBytes`).
  - **REFACTOR & Gate:** Keep helpers small and side-effect-free; verify `pnpm --filter maister-web test:unit web/lib/attachments/__tests__/clipboard-images.test.ts`.
  - **Files:** `web/lib/attachments/clipboard-images.ts`, `web/lib/attachments/__tests__/clipboard-images.test.ts`.
  - **LOGGING REQUIREMENTS:**
    - Gated client debug logger (`[clipboard-images]`, enabled only when `NODE_ENV !== "production"` or `localStorage.getItem("maister:debug:paste") === "1"`): `DEBUG` on extraction/normalization (`{ itemCount, fileCount, acceptedCount, rejectedCount, totalBytes }`), `WARN` on rejection/conversion failure (`{ reason, byteSize, mimeType }`). Never log raw bytes or text.

- [x] **T02 — Build reusable `useImagePaste`, `PastedImageStrip`, `ImageAttachButton`, `MessageImageAttachments`, and harden `StructuredAskUploadField`** (depends on T01)
  - **Requirements:** `CLIP-03`.
  - **RED (failing tests first):** Write `web/components/attachments/__tests__/pasted-image-strip.dom.test.ts` (`// @vitest-environment jsdom`) and `web/components/hitl/__tests__/structured-ask-upload-field.dom.test.ts` (`// @vitest-environment jsdom`) asserting:
    1. `useImagePaste` + `PastedImageStrip` appends pasted/picked/dropped files additively, creates object URLs for images, revokes object URLs on remove and unmount (spy on `URL.revokeObjectURL`), restores focus on keyboard remove, and announces validation errors via `role="alert"`.
    2. `MessageImageAttachments` renders persisted image thumbnails, opens preview lightbox on click, closes on Escape restoring focus, and links `?view=original` for download.
    3. `StructuredAskUploadField` accepts a screenshot present only in `clipboardData.items` (empty `clipboardData.files`), synthesizes a non-empty filename when `candidate.name === ""`, and shows a staged image thumbnail.
  - **GREEN (minimal implementation):** Implement `use-image-paste.ts`, `pasted-image-strip.tsx` (with `ImageAttachButton` using Heroicon `PhotoIcon`), `message-image-attachments.tsx` (reusing `useModalA11y`), and update `web/components/hitl/structured-ask-upload-field.tsx` to delegate clipboard extraction to `extractClipboardImageFiles`.
  - **REFACTOR & Gate:** Ensure dark-mode semantic tokens (`border-line`, `bg-paper`, `text-ink`, `text-mute`); verify `pnpm --filter maister-web test:unit web/components/attachments/__tests__/pasted-image-strip.dom.test.ts web/components/hitl/__tests__/structured-ask-upload-field.dom.test.ts`.
  - **Files:** `web/components/attachments/use-image-paste.ts`, `web/components/attachments/pasted-image-strip.tsx`, `web/components/attachments/message-image-attachments.tsx`, `web/components/hitl/structured-ask-upload-field.tsx`, `web/components/attachments/__tests__/pasted-image-strip.dom.test.ts`, `web/components/hitl/__tests__/structured-ask-upload-field.dom.test.ts`.
  - **LOGGING REQUIREMENTS:**
    - Gated client `DEBUG` in `useImagePaste` on merge/remove (`{ source, added, totalCount, totalBytes }`), `WARN` on client limit refusal (`{ source, reason }`), and `DEBUG` in `StructuredAskUploadField` when falling back to `clipboardData.items`.

- [x] **T03 — Wire `onPasteFiles` and `onDropFiles` into TipTap `CapabilityComposer`** (depends on T01)
  - **Requirements:** `CLIP-04`.
  - **RED (failing tests first):** Write `web/components/capabilities/__tests__/capability-composer.dom.test.ts` (`// @vitest-environment jsdom`) asserting:
    1. Pasting an image file invokes `onPasteFiles` with the extracted file and prevents default ProseMirror insertion.
    2. Pasting plain text or `/skill` token does NOT invoke `onPasteFiles` and inserts text normally.
    3. Dropping a file invokes `onDropFiles`; when `disabled={true}`, paste and drop file events are ignored.
  - **GREEN (minimal implementation):** Extend `CapabilityComposerProps` with `onPasteFiles?: (files: File[]) => void` and `onDropFiles?: (files: File[]) => void`, wiring `editorProps.handleDOMEvents.{paste,drop,dragover}` through `useLatestRef` and `extractClipboardImageFiles` / `shouldPreventDefaultPaste`.
  - **REFACTOR & Gate:** Verify `pnpm --filter maister-web test:unit web/components/capabilities/__tests__/capability-composer.dom.test.ts`.
  - **Files:** `web/components/capabilities/capability-composer.tsx`, `web/components/capabilities/__tests__/capability-composer.dom.test.ts`.
  - **LOGGING REQUIREMENTS:**
    - Gated client `DEBUG` (`[CapabilityComposer.paste]`, `[CapabilityComposer.drop]`) logging `{ fileCount, preventedDefault, disabled }`; never log editor document content or pasted text.

---

### Phase 2: Scratch Runs & Flow Studio AI Assistant (TDD — Immediate Backend Reuse)

- [x] **T04 — Enable Ctrl/Cmd+V paste, drag-drop, additive merge, busy-state attach, CSRF guard, and image-only follow-up in Scratch Runs** (depends on T02, T03)
  - **Requirements:** `CLIP-05`.
  - **RED (failing tests first):**
    - `web/components/scratch/__tests__/scratch-launcher-paste.dom.test.ts` (`// @vitest-environment jsdom`): pasting two `image.png` screenshots produces two uniquely named thumbnails; picker appends rather than replacing; addressed-launch `workspace_protocol_unsupported` refusal renders clear localized message.
    - `web/components/scratch/__tests__/scratch-composer-paste.dom.test.ts` (`// @vitest-environment jsdom`): pasting image into `CapabilityComposer` enables Send even with empty text (`content === ""`), works while busy when `sendsWhileBusy`, stays disabled during `canRecover`, and preserves `LivePreviewPanel` `attachCapture` receipts.
    - `web/lib/scratch-runs/__tests__/scratch-message-attachments.integration.test.ts`: `POST /api/scratch-runs/[runId]/messages` accepts image-only multipart (`content: ""` + PNG), omits empty leading text block in `scratchPromptContentBlocks`, and rejects cross-site multipart requests with `403` (`assertInteractiveLaunchOrigin`).
  - **GREEN (minimal implementation):**
    - Update `web/lib/scratch-runs/types.ts` (`scratchMessageInputSchema` allows `content: ""` when validated with `files.length > 0` in `request.ts`), `web/lib/scratch-runs/request.ts` (enforce `assertInteractiveLaunchOrigin(req)` on `multipart/form-data`, validate non-empty `content` OR `files.length > 0`), `web/lib/scratch-runs/attachments.ts` (`scratchPromptContentBlocks` omits empty leading `{ type: "text", text: "" }` when `text.length === 0 && links.length > 0`), and `web/lib/scratch-runs/service.ts` (reject `launchScratchRunStaged` if `prompt.trim() === "" && uploadedFiles.length > 0` with `CONFIG` so uploads are never silently dropped).
    - Update `web/components/scratch/scratch-launcher.tsx` and `web/components/scratch/scratch-composer.tsx` to use `useImagePaste`, `ImageAttachButton`, `PastedImageStrip`, and `CapabilityComposer` `onPasteFiles`/`onDropFiles` (allowing paste/attach when `canSend(status) || sendsWhileBusy`).
  - **REFACTOR & Gate:** Remove duplicated `bytesSummary` and ad-hoc `filePreviews` state from `ScratchLauncher`; verify unit + integration tests pass.
  - **Files:** `web/components/scratch/scratch-launcher.tsx`, `web/components/scratch/scratch-composer.tsx`, `web/lib/scratch-runs/types.ts`, `web/lib/scratch-runs/request.ts`, `web/lib/scratch-runs/attachments.ts`, `web/lib/scratch-runs/service.ts`, `web/components/scratch/__tests__/scratch-launcher-paste.dom.test.ts`, `web/components/scratch/__tests__/scratch-composer-paste.dom.test.ts`, `web/lib/scratch-runs/__tests__/scratch-message-attachments.integration.test.ts`.
  - **LOGGING REQUIREMENTS:**
    - `pino` logger in `web/lib/scratch-runs/request.ts`: `DEBUG` on multipart parse (`{ fileCount, totalBytes, hasContent }`), `WARN` on limit or CSRF origin refusal (`{ reason, fileCount, totalBytes }`). Gated client `DEBUG` in `ScratchLauncher`/`ScratchComposer` on paste/submit (`{ surface, fileCount, sendsWhileBusy }`).

- [x] **T05 — Add verified Scratch attachment preview endpoint (concurrency-safe) and inline thumbnails in `ScratchConversation`** (depends on T04)
  - **Requirements:** `CLIP-06`.
  - **RED (failing tests first):** Write `web/app/api/scratch-runs/__tests__/attachment-preview.integration.test.ts` asserting:
    1. Authorized project reader receives `200 image/png` with `Content-Security-Policy: sandbox; ...`, `X-Content-Type-Options: nosniff`, `Cache-Control: private, no-store`; `?view=original` sets `Content-Disposition: attachment`.
    2. Four concurrent `GET` preview requests for 4 uploaded PNGs in the same run ALL return `200` (no `503 decoder_busy` storm from `decodeConcurrency = 2`).
    3. Unauthorized project user and non-owner Studio assistant user receive `404`; non-image opaque file returns `415` on preview and `200 attachment` on `?view=original`.
  - **GREEN (minimal implementation):**
    - Export `ImageRepresentation` from `web/lib/execution-host/media-representation.ts` and add a small bounded FIFO preview decode queue helper (avoiding `decoder_busy` storms when a transcript fetches 4+ thumbnails simultaneously).
    - Implement `web/app/api/scratch-runs/[runId]/attachments/[attachmentId]/preview/route.ts` authorizing via `authorizeProjectScratchRun(..., "read")` + `authorizeRunMediaReader` + `assertRunKnowledgeDisclosure` (or `assertLocalPackageAssistantActor(..., { requireLock: false })` for local-package runs), reading via `readRuntimeObjectContent`, and serving via `mediaPreviewResponse` / `safeDownloadHeaders`.
    - Update `web/components/scratch/scratch-conversation.tsx` (`renderMessageAttachments` + global attachments list) to render image `uploaded_file` items via `MessageImageAttachments` while preserving `livePreviewCapture` links and download links for non-image files.
  - **REFACTOR & Gate:** Verify `pnpm --filter maister-web test:integration web/app/api/scratch-runs/__tests__/attachment-preview.integration.test.ts`.
  - **Files:** `web/lib/execution-host/media-representation.ts`, `web/app/api/scratch-runs/[runId]/attachments/[attachmentId]/preview/route.ts`, `web/components/scratch/scratch-conversation.tsx`, `web/app/api/scratch-runs/__tests__/attachment-preview.integration.test.ts`.
  - **LOGGING REQUIREMENTS:**
    - `pino` logger (`name: "scratch.attachment-preview"`): `DEBUG` on entry (`{ runId, attachmentId, view }`), `INFO` on served preview (`{ runId, attachmentId, verifiedMediaType, byteSize }`), `WARN` on authz/media refusal (`{ runId, attachmentId, reason }`), `ERROR` on host read failure (`{ runId, attachmentId, errorCode }`). Exclude filenames and bytes.

- [x] **T06 — Enable image paste and attachments in Flow Studio AI Assistant (launch + follow-up)** (depends on T04, T05)
  - **Requirements:** `CLIP-07`.
  - **RED (failing tests first):** Write `web/lib/scratch-runs/__tests__/studio-assistant-attachments.integration.test.ts` asserting:
    1. Multipart launch (`POST /api/studio/local-packages/[id]/assistant`) publishes uploaded PNG onto `launchAssignmentId`, inserts `scratch_attachments` after `assertRuntimeObjectsReferenceable`, passes `runtime_object` in `contentBlocks`, and returns `403` on cross-site origin and `409` when lock is not held.
    2. Multipart follow-up (`.../[runId]/messages`) supports image-only message (`content: ""` + PNG), persists `scratch_attachments`, delivers `contentBlocks`, and previews return `200` for owner and `404` for non-owner.
    3. Compensation deletes published host objects if the DB transaction fails.
  - **GREEN (minimal implementation):**
    - Update both Studio assistant routes (`assistant/route.ts`, `assistant/[runId]/messages/route.ts`) to parse via `parseScratchRequest` (backward-compatible JSON + multipart with CSRF origin check; lift `attachments.max(0)` restriction).
    - Wire `uploadedFiles` + `storeUploadedFiles` + `assertRuntimeObjectsReferenceable` + `scratch_attachments` + `scratchPromptContentBlocks` in `launchLocalPackageAssistantStaged` and `sendLocalPackageAssistantMessage` (`web/lib/scratch-runs/service.ts`).
    - Decouple `fileAttachmentsEnabled?: boolean` (defaulting to `attachmentsEnabled`) from repo metadata attachments in `ScratchConversation`/`ScratchComposer`; wire `useImagePaste`, `ImageAttachButton`, `PastedImageStrip`, and `onPasteFiles`/`onDropFiles` in `web/components/studio/studio-ai-tab.tsx` (launch + `fileAttachmentsEnabled={true}` on `ScratchConversation`).
  - **REFACTOR & Gate:** Verify `pnpm --filter maister-web test:integration web/lib/scratch-runs/__tests__/studio-assistant-attachments.integration.test.ts`.
  - **Files:** `web/app/api/studio/local-packages/[id]/assistant/route.ts`, `web/app/api/studio/local-packages/[id]/assistant/[runId]/messages/route.ts`, `web/lib/scratch-runs/service.ts`, `web/components/studio/studio-ai-tab.tsx`, `web/components/scratch/scratch-conversation.tsx`, `web/components/scratch/scratch-composer.tsx`, `web/lib/scratch-runs/__tests__/studio-assistant-attachments.integration.test.ts`.
  - **LOGGING REQUIREMENTS:**
    - `pino` `DEBUG` in `launchLocalPackageAssistantStaged` & `sendLocalPackageAssistantMessage` (`{ localPackageId, runId, uploadedFileCount, totalBytes }`), `INFO` after `scratch_attachments` commit (`{ runId, attachmentCount }`), `ERROR` with compensation result on failure.

---

### Phase 3: Unified Control-Plane Attachment Staging Schema & Service (TDD)

- [x] **T07 — Add `dialogue_attachments` Drizzle schema, additive columns, and forward migration** (depends on T00)
  - **Requirements:** `CLIP-08`.
  - **RED (failing tests first):** Write `web/lib/attachments/__tests__/dialogue-attachments-schema.integration.test.ts` asserting:
    1. Inserting a row violating `dialogue_attachments_owner_xor_check` (two owners populated or mismatched `owner_kind`) fails with PG check violation (`23514`).
    2. Inserting `byte_size = 0`, `byte_size > 8388608`, `verified_media_type = 'image/webp'`, or `width > 4096` fails with PG check violation.
    3. Deleting the parent `librarian_messages`, `space_discussion_messages`, `specialist_input_revisions`, or `gate_chat_messages` row cascades cleanly (`ON DELETE CASCADE`).
    4. `space_discussion_messages` rejects `body = ""` when `has_attachments = false` and accepts `body = ""` when `has_attachments = true`; existing rows upgrade cleanly without backfill.
  - **GREEN (minimal implementation):**
    - Update `web/lib/db/schema.ts` with `dialogueAttachments`, `spaceDiscussionMessages.{hasAttachments,attachmentDigest}` + updated `space_discussion_messages_shape_check`, and `librarianMessages.attachmentDigest`.
    - Run `pnpm --filter maister-web db:generate`, review generated SQL/journal/snapshot, and run `pnpm --filter maister-web db:erd`.
  - **REFACTOR & Gate:** Verify `pnpm --filter maister-web test:unit web/lib/db/__tests__/migration-journal-integrity.test.ts`, `pnpm --filter maister-web test:integration web/lib/attachments/__tests__/dialogue-attachments-schema.integration.test.ts`, and `pnpm --filter maister-web db:erd --check`.
  - **Files:** `web/lib/db/schema.ts`, `web/lib/db/migrations/<next>_dialogue_attachments.sql`, `web/lib/db/migrations/meta/*`, `docs/db/schema.dbml`, `web/lib/attachments/__tests__/dialogue-attachments-schema.integration.test.ts`.
  - **LOGGING REQUIREMENTS:**
    - Standard Drizzle migration logs in `web/lib/db/migrate.ts`; `DEBUG` assertions per constraint case in schema test.

- [x] **T08 — Implement shared `dialogue-attachments` validation, CSRF, persistence, zero-redecode preview, and host materialization service** (depends on T05, T07)
  - **Requirements:** `CLIP-09`.
  - **RED (failing tests first):**
    - `web/lib/attachments/__tests__/dialogue-attachments.test.ts` (unit): tests `parseDialogueMultipartRequest` (JSON passthrough, multipart bounds `6 / 8 MiB / 24 MiB`, cross-site `Origin`/`Sec-Fetch-Site: cross-site` → `403`), `validateDialogueImages` (sequential `sharp` decode of 6 PNGs never trips `decodeConcurrency = 2`, EXIF stripped, corrupt/0-byte/oversized → `422 invalid_media`, duplicate `image.png` deduped, deterministic `attachmentDigest`), and `serveDialogueAttachmentResponse` (direct `mediaPreviewResponse` without calling `sharp`, sandboxed CSP headers).
    - `web/lib/attachments/__tests__/dialogue-attachments.integration.test.ts`: inserts + batch-lists (without fetching `content_bytes`) + `clearDialogueAttachmentBytes` + `materializeDialogueAttachmentsToHost` publishing deterministic `runtime_object` blocks onto `fakeExecutionHosts` and enforcing combined block ceiling `< 64`.
  - **GREEN (minimal implementation):** Implement `web/lib/attachments/dialogue-attachments.ts` (`import "server-only"`) with clean single-purpose functions (`parseDialogueMultipartRequest`, `validateDialogueImages`, `insertDialogueAttachments`, `listDialogueAttachmentsByOwners`, `readDialogueAttachmentContent`, `clearDialogueAttachmentBytes`, `materializeDialogueAttachmentsToHost`, `serveDialogueAttachmentResponse`).
  - **REFACTOR & Gate:** Verify `pnpm --filter maister-web test:unit web/lib/attachments/__tests__/dialogue-attachments.test.ts` and `pnpm --filter maister-web test:integration web/lib/attachments/__tests__/dialogue-attachments.integration.test.ts`.
  - **Files:** `web/lib/attachments/dialogue-attachments.ts`, `web/lib/attachments/__tests__/dialogue-attachments.test.ts`, `web/lib/attachments/__tests__/dialogue-attachments.integration.test.ts`.
  - **LOGGING REQUIREMENTS:**
    - Dedicated `pino` logger (`name: "dialogue-attachments"`, `level: process.env.LOG_LEVEL ?? "info"`): `DEBUG` on parse/validation metrics (`{ contentType, fileCount, totalBytes, ordinal, verifiedMediaType, byteSize, width, height, durationMs }`), `INFO` on committed insert and host materialization (`{ ownerKind, ownerId, runId, assignmentId, count, totalBytes }`), `WARN` on validation/CSRF rejection or skipped cleared attachment (`{ reason, byteSize, ownerKind }`), `ERROR` on unexpected decode or `publishRuntimeObject` failure (`{ ownerKind, ownerId, runId, errorCode }`). Never log bytes, filenames, or text.

---

### Phase 4: Personal Librarian Dialogue Start & Follow-up (TDD)

- [x] **T09 — Wire backend attachment persistence, withdrawal/reset hygiene, owner-only preview, and ACP materialization for Personal Librarian** (depends on T08)
  - **Requirements:** `CLIP-10`.
  - **RED (failing tests first):** Write `web/lib/librarian/__tests__/message-attachments.integration.test.ts` asserting:
    1. First-ever message with pasted PNG (including pool-full `Pending` → later promoted turn) persists `dialogue_attachments`, projects `attachments` in `librarianMessageDtos` and `queuedMessages`, and materializes `runtime_object` `contentBlocks` in `startLibrarianTurn` (verified in `admitOwner`).
    2. Image-only message (`body: ""` + PNG) is accepted and `body_tsv` indexes cleanly.
    3. `clientMessageId` replay with identical image returns `200`; same `clientMessageId` with different image returns `409 CONFLICT`; cross-site multipart returns `403`.
    4. `withdrawMessage` AND `requestLibrarianReset` both null `content_bytes` and cause preview `GET` to return `404`; `clearLibrarianHistory` and `runLibrarianRetention` delete messages without FK violation.
    5. `GET /api/librarian/attachments/[attachmentId]` returns `200 image/png` (sandboxed CSP) for owner and `404` for another user AND for a global admin.
  - **GREEN (minimal implementation):**
    - Update `web/app/api/librarian/messages/route.ts`, `web/lib/librarian/admission.ts`, `web/lib/librarian/conversation.ts` (`withdrawMessage`), `web/lib/librarian/reset.ts` (`requestLibrarianReset`), `web/lib/librarian/view.ts` (`LibrarianMessageDto.attachments` + queued messages), and `web/lib/librarian/runtime.ts` (add `messageId: string | null` to `PreparedStart`, materialize `librarian_message` attachments alongside `prepareConversationQuestionMedia` in `startLibrarianTurn`, assert in `admitOwner`).
    - Implement `web/app/api/librarian/attachments/[attachmentId]/route.ts`.
  - **REFACTOR & Gate:** Verify `pnpm --filter maister-web test:integration web/lib/librarian/__tests__/message-attachments.integration.test.ts`.
  - **Files:** `web/app/api/librarian/messages/route.ts`, `web/app/api/librarian/attachments/[attachmentId]/route.ts`, `web/lib/librarian/admission.ts`, `web/lib/librarian/conversation.ts`, `web/lib/librarian/reset.ts`, `web/lib/librarian/view.ts`, `web/lib/librarian/runtime.ts`, `web/lib/librarian/__tests__/message-attachments.integration.test.ts`.
  - **LOGGING REQUIREMENTS:**
    - `pino` `DEBUG` in `librarian.admission` (`{ conversationId, messageId, attachmentCount, deduped }`), `INFO` in `librarian.runtime` on materialization (`{ turnId, runId, assignmentId, messageAttachmentCount, questionAttachmentCount }`), `WARN` on `clientMessageId` digest conflict, reset/withdraw byte clear, and unauthorized preview (`{ attachmentId, actorUserId }`).

- [x] **T10 — Enable Ctrl/Cmd+V image paste, attach button, and inline message previews in `LibrarianPanelBody`** (depends on T02, T09)
  - **Requirements:** `CLIP-10`.
  - **RED (failing tests first):** Write `web/components/librarian/__tests__/panel-image-paste.dom.test.ts` (`// @vitest-environment jsdom`) asserting:
    1. Pasting a PNG into the Librarian `<textarea>` shows thumbnail preview and enables Send even when text is empty.
    2. Page-subject Paperclip button (`attachableSubject`) and new `PhotoIcon` attach button coexist cleanly; submitting sends `FormData` (`payload` + `files`) and preserves staged files if the request fails.
    3. Returned owner message DTOs (both history via `TranscriptView.renderAttachments` and queued messages) render `MessageImageAttachments` alongside existing `LibrarianReceipt` items.
  - **GREEN (minimal implementation):** Wire `useImagePaste`, `ImageAttachButton`, `PastedImageStrip`, `FormData` submission, and `MessageImageAttachments` in `LibrarianPanelBody` (`web/components/librarian/librarian-panel.tsx`).
  - **REFACTOR & Gate:** Verify `pnpm --filter maister-web test:unit web/components/librarian/__tests__/panel-image-paste.dom.test.ts web/components/librarian/__tests__/panel.dom.test.ts`.
  - **Files:** `web/components/librarian/librarian-panel.tsx`, `web/components/librarian/__tests__/panel-image-paste.dom.test.ts`.
  - **LOGGING REQUIREMENTS:**
    - Gated client `DEBUG` in `LibrarianPanelBody` on paste/drop, `FormData` submit (`{ hasBody, fileCount, hasSubject }`), and failure rollback (`{ errorKey, preservedFiles }`).

---

### Phase 5: Space Discussions — New Discussion & Follow-up (TDD)

- [x] **T11 — Wire backend attachment persistence, dual-restriction preview route, ACP materialization, and UI paste across Space Discussions** (depends on T02, T08)
  - **Requirements:** `CLIP-11`.
  - **RED (failing tests first):**
    - `web/lib/spaces/__tests__/discussion-attachments.integration.test.ts`:
      1. `POST /api/space-discussions` distinguishes empty thread (`initialMessage: undefined`, `files: []`) vs image-only initial message (`files: [png]`, `hasAttachments: true`), persists `dialogue_attachments`, and delivers `runtime_object` `contentBlocks` in `dispatchSpaceDiscussionTurn`.
      2. `POST .../messages` supports image-only message, `invokeLibrarian: false` message with image, `Idempotency-Key` replay vs `409` mismatch, >7d `clientMessageId` fallback digest mismatch (`409` via `space_discussion_messages.attachment_digest`), and `actOnSpaceDiscussionTurn("retry")` re-materializing the same image onto a new `runId`.
      3. `GET /api/space-discussions/[discussionId]/attachments/[attachmentId]` returns `200` for authorized Space member and `404` for (a) non-member global admin, (b) non-owner when `restrictedOnBind = true`, and (c) viewer blocked by `visibilityRefs` (`anyInaccessible`), and DTO omits `attachments` whenever `view.restricted === true`.
    - `web/components/spaces/__tests__/discussion-image-paste.dom.test.ts` (`// @vitest-environment jsdom`): verifies paste, image-only send, file-fingerprint-bound idempotency key refresh (changing pasted image mints a fresh `Idempotency-Key`), and shared thumbnail rendering in `SpaceNewLibrarianPanel`, `SpaceDiscussionLibrarianPanel`, and `DiscussionView`.
  - **GREEN (minimal implementation):**
    - Update `web/app/api/space-discussions/route.ts`, `web/app/api/space-discussions/[discussionId]/messages/route.ts`, `web/lib/spaces/schemas.ts`, `web/lib/spaces/conversations.ts` (binding `attachmentDigest` in `requestDigest` & `space_discussion_messages.attachment_digest`, populating `attachments` only when `!view.restricted`), and `web/lib/spaces/scoped-turns.ts` (`dispatchSpaceDiscussionTurn` materializing `space_message` attachments alongside `prepareConversationQuestionMedia` + `admitOwner` assertion).
    - Implement `web/app/api/space-discussions/[discussionId]/attachments/[attachmentId]/route.ts` reusing `authorizeDiscussionAccessInTx` + `projectMessageForViewerInTx` (`view.restricted` → `404`).
    - Wire `useImagePaste`, `ImageAttachButton`, `PastedImageStrip`, file-fingerprint-bound idempotency keys (`pendingKeyRef` & `pendingIdempotencyKeyRef`), `FormData` upload, and `MessageImageAttachments` across `SpaceNewLibrarianPanel`, `SpaceDiscussionLibrarianPanel` (`librarian-panel.tsx`), `DiscussionView` (`discussion-view.tsx`), and `use-space-discussion.ts`.
  - **REFACTOR & Gate:** Verify `pnpm --filter maister-web test:integration web/lib/spaces/__tests__/discussion-attachments.integration.test.ts` and `pnpm --filter maister-web test:unit web/components/spaces/__tests__/discussion-image-paste.dom.test.ts`.
  - **Files:** `web/app/api/space-discussions/route.ts`, `web/app/api/space-discussions/[discussionId]/messages/route.ts`, `web/app/api/space-discussions/[discussionId]/attachments/[attachmentId]/route.ts`, `web/lib/spaces/schemas.ts`, `web/lib/spaces/conversations.ts`, `web/lib/spaces/scoped-turns.ts`, `web/components/librarian/librarian-panel.tsx`, `web/components/spaces/discussion-view.tsx`, `web/components/spaces/use-space-discussion.ts`, `web/lib/spaces/__tests__/discussion-attachments.integration.test.ts`, `web/components/spaces/__tests__/discussion-image-paste.dom.test.ts`.
  - **LOGGING REQUIREMENTS:**
    - `pino` `DEBUG` in `spaces.conversations` (`{ discussionId, messageId, scopeKind, attachmentCount, invokeLibrarian }`), `INFO` in `spaces.scoped-turns` on materialization (`{ discussionId, turnId, runId, assignmentId, messageAttachmentCount, questionAttachmentCount }`), `WARN` on idempotency conflict or restricted preview refusal (`{ discussionId, attachmentId, reason }`).

---

### Phase 6: Specialist Assignments & Run HITL Gate Chat (TDD)

- [x] **T12 — Add clipboard image attachment support to Specialist Assignments (company, project operational, and project coordinator flows)** (depends on T02, T08)
  - **Requirements:** `CLIP-12`.
  - **RED (failing tests first):**
    - `web/lib/specialist-assignments/__tests__/assignment-attachments.integration.test.ts`:
      1. Multipart `POST /api/specialist-assignments` stores `dialogue_attachments` (`specialist_input`, revision 1) without altering `objective_input` closed-keyset CHECK; text-only legacy requests compute unchanged `requestDigest`; same `idempotencyKey` with identical image replays `200` while changed image returns `409 specialist_intake_payload_conflict`.
      2. All 3 execution paths deliver `runtime_object` `contentBlocks` with `admitOwner` assertions: (a) company specialist (`agents/launch.ts`, `turn.variant === "initial" && turn.ordinal === 0`, NOT re-attached on `variant === "rework"`), (b) project operational specialist (`agents/launch.ts`), and (c) project coordinator Flow (`flows/runner-agent.ts`, `promptOwner.variant === "node" && promptOwner.promptOrdinal === 0` with deterministic `(runId, nodeAttemptId, attachmentId)`).
      3. `GET /api/specialist-assignments/[assignmentId]/attachments/[attachmentId]` returns `200` for `assignments:read` principal and `404` for unauthorized principal.
    - `web/components/specialist-assignments/__tests__/assignment-form-paste.dom.test.ts` (`// @vitest-environment jsdom`): pasting PNG anywhere in `SpecialistAssignmentForm` attaches thumbnail, updates `knowledgeDeliveryKey` fingerprint when files change, and submits `FormData`.
  - **GREEN (minimal implementation):**
    - Extend `intakeIdentity` (`web/lib/specialist-assignments/intake.ts:40-65, 187-202`) with optional `attachmentDigest?: string | null` (preserving exact `contentDigest(parsed.data)` when null; binding `{ request, attachmentDigest }` on both initial and `preparedRequest` checks when non-null).
    - Update `POST /api/specialist-assignments` (`route.ts`) + intake orchestrators (`manual-intake.ts`, `project-manual-intake.ts`, `company-manual-intake.ts`, `project-request-intake.ts`, `company-request-intake.ts`) to parse multipart, validate images pre-tx, and call `insertDialogueAttachments` in the intake transaction.
    - Wire host materialization in `dispatchStoredAgentTurn` (`web/lib/agents/launch.ts:4912-4933` when `turn.variant === "initial" && turn.ordinal === 0`) and `runner-agent.ts` (`web/lib/flows/runner-agent.ts:2220-2252` when `promptOwner.variant === "node" && promptOwner.promptOrdinal === 0`), looking up `specialist_run_links` by `runId`.
    - Implement `web/app/api/specialist-assignments/[assignmentId]/attachments/[attachmentId]/route.ts`, wire `useImagePaste` + `ImageAttachButton` + `PastedImageStrip` + file-bound `knowledgeDeliveryKey` in `web/components/specialist-assignments/assignment-form.tsx`, and add an **Input & Attachments** section rendering `objectiveInput.input` and `MessageImageAttachments` on `web/app/(app)/specialist-assignments/[assignmentId]/page.tsx`.
  - **REFACTOR & Gate:** Verify `pnpm --filter maister-web test:integration web/lib/specialist-assignments/__tests__/assignment-attachments.integration.test.ts` and `pnpm --filter maister-web test:unit web/components/specialist-assignments/__tests__/assignment-form-paste.dom.test.ts web/components/specialist-assignments/__tests__/assignment-form.dom.test.ts`.
  - **Files:** `web/app/api/specialist-assignments/route.ts`, `web/app/api/specialist-assignments/[assignmentId]/attachments/[attachmentId]/route.ts`, `web/lib/specialist-assignments/{intake,manual-intake,project-manual-intake,company-manual-intake,project-request-intake,company-request-intake,workspace-view}.ts`, `web/lib/agents/launch.ts`, `web/lib/flows/runner-agent.ts`, `web/components/specialist-assignments/assignment-form.tsx`, `web/app/(app)/specialist-assignments/[assignmentId]/page.tsx`, `web/lib/specialist-assignments/__tests__/assignment-attachments.integration.test.ts`, `web/components/specialist-assignments/__tests__/assignment-form-paste.dom.test.ts`.
  - **LOGGING REQUIREMENTS:**
    - `pino` `DEBUG` in specialist intake (`{ ownerKind, assignmentId, inputRevision, attachmentCount }`), `INFO` in `agents/launch.ts` & `flows/runner-agent.ts` on materialization (`{ assignmentId, inputRevision, runId, nodeAttemptId?, attachmentCount }`), `WARN` on payload conflict or unauthorized preview (`{ assignmentId, attachmentId, reason }`).

- [x] **T13 — Add clipboard image attachment support to Run HITL Gate Chat (live, idle-resume, and crash recovery)** (depends on T02, T08)
  - **Requirements:** `CLIP-13`.
  - **RED (failing tests first):**
    - `web/lib/services/__tests__/gate-chat-attachments.integration.test.ts`:
      1. Live `NeedsInput` turn with image-only message (`message: ""` + PNG) succeeds, persists `dialogue_attachments`, materializes `runtime_object` `contentBlocks` after `client` binding inside `driveGateChatTurn` with `readOnlyTurn: true`, and preserves L3 neutrality.
      2. `NeedsInputIdle` resume turn mints a new assignment and materializes attachments onto the newly bound `client`.
      3. `recoverPendingGateChatCreates` (crash between `session.create` and `session.prompt`) re-materializes the same `gate_chat_message` attachments into `contentBlocks`.
      4. `GET /api/runs/[runId]/hitl/[hitlRequestId]/chat/attachments/[attachmentId]` returns `200` for authorized `answerHitl` user and `404` for unauthorized user or mismatched `(runId, hitlRequestId)`; cross-site multipart POST returns `403`.
    - `web/components/runs/__tests__/gate-chat-panel-paste.dom.test.ts` (`// @vitest-environment jsdom`): pasting PNG into Gate Chat enables Send with empty text, submits `FormData`, and `GateChatTranscript` renders `MessageImageAttachments` alongside existing `gate-chat-revert-notice`.
  - **GREEN (minimal implementation):**
    - Update `web/app/api/runs/[runId]/hitl/[hitlRequestId]/chat/route.ts` and `web/lib/services/gate-chat.ts` (relax `args.message.trim() === ""` guard at L771 when `validatedImages.length > 0`, insert `dialogue_attachments` in admission tx, materialize after `client` binding inside `driveGateChatTurn` ~L1296 + assert in `admitOwner`, extend `listGateChatMessages` with `attachments`).
    - Implement `web/app/api/runs/[runId]/hitl/[hitlRequestId]/chat/attachments/[attachmentId]/route.ts`.
    - Update `web/components/runs/gate-chat-panel.tsx` with `useImagePaste`, `ImageAttachButton`, `PastedImageStrip`, `FormData` submission, and composed `renderAttachments` (`MessageImageAttachments` + `gate-chat-revert-notice`).
  - **REFACTOR & Gate:** Verify `pnpm --filter maister-web test:integration web/lib/services/__tests__/gate-chat-attachments.integration.test.ts` and `pnpm --filter maister-web test:unit web/components/runs/__tests__/gate-chat-panel-paste.dom.test.ts`.
  - **Files:** `web/app/api/runs/[runId]/hitl/[hitlRequestId]/chat/route.ts`, `web/app/api/runs/[runId]/hitl/[hitlRequestId]/chat/attachments/[attachmentId]/route.ts`, `web/lib/services/gate-chat.ts`, `web/components/runs/gate-chat-panel.tsx`, `web/lib/services/__tests__/gate-chat-attachments.integration.test.ts`, `web/components/runs/__tests__/gate-chat-panel-paste.dom.test.ts`.
  - **LOGGING REQUIREMENTS:**
    - `pino` `DEBUG` in `gate-chat` admission (`{ runId, hitlRequestId, userMessageId, attachmentCount }`), `INFO` on materialization in live, idle-resume, and `recoverPendingGateChatCreates` paths (`{ runId, hitlRequestId, turnId, attachmentCount, recovered }`), `WARN` on authz/CSRF/media refusal.

---

### Phase 7: Localization, Browser E2E, Traceability Reconciliation & Release Gates

- [x] **T14 — Add complete EN and RU localization messages and verify minimal `CLIENT_NAMESPACES`** (depends on T02, T04, T06, T10, T11, T12, T13)
  - **Requirements:** `CLIP-14`.
  - **RED (failing check first):** Run `pnpm --filter maister-web test:unit web/lib/__tests__/i18n-client-namespaces.test.ts` and check EN/RU parity for every new key referenced across `web/components/attachments/`, `scratch`, `librarian`, `spaces`, `specialistAssignments`, `run`, `structuredAsk`, and `apiErrors`.
  - **GREEN (minimal implementation):** Update `web/messages/en.json`, `web/messages/ru.json`, and `web/i18n/client-namespaces.ts` (preferring existing namespaces or one minimal `"attachments"` namespace) with all labels, tooltips (`Attach image (Ctrl+V / Cmd+V)` + RU), lightbox controls, client validation errors, `invalid_media`, and addressed-launch `workspace_protocol_unsupported` guidance.
  - **REFACTOR & Gate:** Verify `pnpm --filter maister-web test:unit web/lib/__tests__/i18n-client-namespaces.test.ts` passes with zero unused/missing keys.
  - **Files:** `web/messages/en.json`, `web/messages/ru.json`, `web/i18n/client-namespaces.ts`.
  - **LOGGING REQUIREMENTS:**
    - Zero next-intl missing-message warnings during unit and Playwright runs in both `en` and `ru` locales.

- [x] **T15 — Add Playwright browser E2E suite for real `ClipboardEvent("paste")` across all target surfaces** (depends on T04, T05, T06, T10, T11, T12, T13, T14)
  - **Requirements:** `CLIP-15`.
  - **RED → GREEN:** Write `web/e2e/clipboard-image-paste.spec.ts` (following `web/e2e/execution-ab-content.spec.ts:775` `ClipboardEvent("paste")` synthesis, scoping assertions to visible `main` per `web/CLAUDE.md`, zero overlap with unit/integration edge cases — focused strictly on live browser paste, DOM rendering, submission, and preview):
    1. **Scratch Launcher** (`/scratch-runs/new` & `ScratchLaunchPopover`): paste two `image.png` PNGs → 2 thumbnails render → remove 1 → submit → transcript renders inline thumbnail preview (`200 image/png`).
    2. **Scratch Composer** (`/scratch-runs/[runId]`): paste PNG into `CapabilityComposer` → image-only submit → transcript displays inline thumbnail.
    3. **Personal Librarian** (`LibrarianPanelBody`): paste PNG on first turn → submit → owner bubble displays thumbnail preview (`200 image/png`).
    4. **Space Discussions** (`SpaceNewLibrarianPanel` + `DiscussionView`): paste PNG when creating a discussion and on a follow-up turn → thumbnails display in both surfaces.
    5. **Flow Studio AI Assistant** (`/studio/edit/[id]`): paste PNG on launch and follow-up → thumbnails render.
    6. **Specialist Assignments** (`/specialist-assignments`): paste PNG into form → submit → detail page Input & Attachments section displays thumbnail preview.
    7. **Run HITL Gate Chat** (`/runs/[runId]`): paste PNG into Gate Chat → submit → transcript renders thumbnail alongside existing gate-chat chrome; verify Escape-to-close lightbox, focus restoration, and zero `pageerror`/`console.error`.
  - **Gate:** `pnpm --filter maister-web test:e2e e2e/clipboard-image-paste.spec.ts` and `pnpm --filter maister-web test:e2e:librarian`.
  - **Files:** `web/e2e/clipboard-image-paste.spec.ts`.
  - **LOGGING REQUIREMENTS:**
    - Structured `test.step` labels per surface; assert zero uncaught `pageerror` / `console.error`; retain failure logs under `web/e2e/web-server.ts` output path.

- [x] **T16 — Flip SDD traceability matrix to `Implemented`, reconcile docs/OpenAPI, and pass all release gates** (depends on T14, T15)
  - **Requirements:** `CLIP-16` (closes `CLIP-01`..`CLIP-16`).
  - **Deliverable:**
    - Reconcile any implementation refinements back into `docs/system-analytics/clipboard-image-paste.md`, owning `docs/system-analytics/*.md`, `docs/screens/*.md`, `docs/db/media-domain.md`, and `docs/api/web.openapi.yaml` via `aif-docs`.
    - Flip all rows in `docs/system-analytics/clipboard-image-paste-traceability.md` from `Planned` → `Implemented` citing exact resolved test titles.
    - Execute and record passing evidence for every release gate:
      1. `pnpm --filter maister-web typecheck`
      2. `pnpm --filter maister-web build`
      3. `pnpm --filter maister-web test:unit`
      4. `pnpm --filter maister-web test:integration`
      5. `pnpm --filter maister-web test:e2e e2e/clipboard-image-paste.spec.ts`
      6. `pnpm --filter maister-web test:e2e:librarian`
      7. `pnpm --filter maister-web db:erd --check`
      8. `pnpm validate:contracts`
      9. `pnpm validate:docs:all`
  - **Files:** `docs/system-analytics/clipboard-image-paste-traceability.md`, `docs/system-analytics/clipboard-image-paste.md`, `docs/api/web.openapi.yaml`, `docs/db/schema.dbml`.
  - **LOGGING REQUIREMENTS:**
    - Verify `docs/system-analytics/media-review.md` and `docs/system-analytics/clipboard-image-paste.md` accurately match every emitted `pino` logger name, level, and redacted field in the merged code.
