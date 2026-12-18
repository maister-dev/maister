# Media publication and HITL file claims

**Status:** Implemented for project Runs, task and specialist continuations,
private Librarian cards and scoped Space replies. See the requirement matrix for
delivery qualification and later storage profiles.

The diagram shows how a native request claims one immutable media generation.

```mermaid
erDiagram
    RUNS ||--o{ MEDIA_PUBLICATIONS : originates
    EXECUTION_RUNTIME_OBJECTS |o--o{ MEDIA_PUBLICATIONS : seals
    HITL_REQUESTS |o--o| MEDIA_QUESTION_SUBJECTS : registers
    LIBRARIAN_CARDS |o--o| MEDIA_QUESTION_SUBJECTS : registers
    SPACE_DISCUSSION_MESSAGES |o--o| MEDIA_QUESTION_SUBJECTS : registers
    MEDIA_QUESTION_SUBJECTS ||--o{ HITL_MEDIA_USES : retains
    MEDIA_QUESTION_SUBJECTS ||--o{ HITL_MEDIA_UPLOADS : stages
    HITL_MEDIA_DRAFTS |o--o| HITL_MEDIA_UPLOADS : selects
    MEDIA_PUBLICATIONS ||--o{ HITL_MEDIA_UPLOADS : funds
    MEDIA_PUBLICATIONS |o--o{ HITL_MEDIA_USES : references
    PRODUCT_ARTIFACT_REVISIONS |o--o{ HITL_MEDIA_USES : references
    LIBRARIAN_MESSAGES |o--o{ DIALOGUE_ATTACHMENTS : attaches
    SPACE_DISCUSSION_MESSAGES |o--o{ DIALOGUE_ATTACHMENTS : attaches
    SPECIALIST_INPUT_REVISIONS |o--o{ DIALOGUE_ATTACHMENTS : attaches
    GATE_CHAT_MESSAGES |o--o{ DIALOGUE_ATTACHMENTS : attaches
```

- `media_publications` has a unique producer/run/intent tuple and canonical
  request digest. An authorized publication can reserve its object ID before
  the host event. A verified row binds the catalog's exact run, object ID and
  positive generation, byte count and lowercase SHA-256. An available seal
  is immutable. Git captures have a workspace generation, witness, path and side.
- `hitl_media_uses` is keyed by native request, nonnullable field or form
  position, role and ordinal. A live use has a source witness and exactly one
  matching live FK. A tombstoned use keeps the witness with both live FKs null.
- `hitl_media_uploads` is unique on request, field, responder and intent.
  A partial unique key on request and field for `claimed` prevents two accepted
  claims. A composite parent key preserves same-Run staging. `hitl_media_drafts`
  has one versioned current pointer per request, field and responder. Migration
  `0454` adds the nullable `ingress_until` lease for the active content transfer.
- `media_question_subjects` records exactly one native owner and the native
  source Run. Migrations `0446` and `0447` preserve existing v2 rows and
  allow an authorized pinned repository source for a conversation question.
- Retention locks the selected object generation and rechecks all holds before
  delete. The claim locks the native owner and grant, then stages and objects
  in stable ID order. Network effects happen after commit. Physical retirement
  keeps its receipt and exact identity even when the source owner is removed.

Generate the main SQL, journal and snapshot from the prior integrated Drizzle
schema. The R3 predecessor is `0442_scratch_ambient_sources`. Check a
fresh database, a populated prior database and mixed readers before enabling
writers. Retain compatible readers, reconcilers and hold-aware sweepers on flag
rollback. Existing history has no backfilled seal without independently verified
bytes.

Migration `0448` adds the named primary storage location and the independent
copy/retirement ledger. A retired location retains its exact provider version
receipt until explicitly queued again. Migration `0449` adds sealed Web bundles, ordered member paths and
reviewer-specific preview sessions. A member's same-Run relationship, SHA-256
and generation survive producer restart. Deleting a source withholds the
manifest. Migration `0450` adds the ordered immutable chunk manifest for
large WebM recordings. Migration `0451` adds reviewed application profiles
and fenced application leases with capacity and expiration indexes. Migration
`0452` adds nullable capture provenance to existing Scratch attachment rows.

The first catalog migration reuses the supervisor’s SQLite v23 object and
receipt store. If a later release adds durable host fields, apply the new schema to both bootstrap and
the ordered upgrade in one transaction with the SQLite version update.
Qualify replay of existing receipts and refusal to open a newer store with an
older supervisor. Install capable readers before enabling producers.

### Dialogue image attachments (`dialogue_attachments`)

**Status:** Implemented (migration `0487_dialogue_attachments`, [Clipboard image paste](../system-analytics/clipboard-image-paste.md)).

- `dialogue_attachments` stores validated, metadata-stripped PNG or JPEG images (`ordinal BETWEEN 0 AND 5`, `char_length(file_name) BETWEEN 1 AND 160`, `verified_media_type IN ('image/png', 'image/jpeg')`, `byte_size BETWEEN 1 AND 8388608`, `content_bytes IS NULL OR octet_length(content_bytes) = byte_size`, `sha256 ~ '^[a-f0-9]{64}$'`, `width/height BETWEEN 1 AND 4096`, `created_by_user_id ON DELETE RESTRICT`) attached to dialogue messages or specialist inputs that may precede execution-host placement.
- `dialogue_attachments_owner_xor_check` binds each row to exactly one owner via `owner_kind` and cascading foreign keys: `librarian_message` → `librarian_messages(id)`, `space_message` → `space_discussion_messages(discussion_id, id)`, `specialist_input` → `specialist_input_revisions(assignment_id, revision)`, or `gate_chat_message` → `gate_chat_messages(id)` (all `ON DELETE CASCADE`).
- `space_discussion_messages` gains `has_attachments boolean NOT NULL DEFAULT false` and nullable `attachment_digest text`, relaxing `space_discussion_messages_shape_check` to permit empty `body` when `has_attachments = true`. `librarian_messages` gains nullable `attachment_digest text` for `client_message_id` replay verification.
- On turn dispatch or recovery, the owning runtime materializes rows as run-scoped supervisor `runtime_object` attachments (`kind = 'attachment'`, `retention_class = 'run'`) without duplicating bytes across retries; preview reads serve canonical bytes directly from `dialogue_attachments` under current authorization.

[Media publications](../system-analytics/media-publications.md) · [Media questions](../system-analytics/media-questions.md) · [Clipboard image paste](../system-analytics/clipboard-image-paste.md) · [Migration rules](../../web/lib/db/README.md)

### Project retention from a private selection (Designed)

Resolve private composer images through their original conversation and segment. For a question file require an accepted answer use of a claimed `hitl_media_uploads` row, exact card, field, publication and available object generation. Stage verified bytes outside SQL under the attachment producer’s retention contract. Recheck the selected generation at commit. A missing object or lost grant holds the complete publication. Cleanup may release only staging owned by that attempt. The destination exposes its project-owned reference independently of the [private selection](librarian-domain.md).
