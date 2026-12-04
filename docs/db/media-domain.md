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

[Media publications](../system-analytics/media-publications.md) · [Media questions](../system-analytics/media-questions.md) · [Migration rules](../../web/lib/db/README.md)
