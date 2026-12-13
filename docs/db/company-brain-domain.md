# Company Brain persistence

**Implemented native persistence — ADR-202; CB0 pinned-package qualification is retained separately, and CB1 company session and controlled graph qualification retain separate runtime gates.** Main migration `0230_company_ownership` supplies singleton identity and explicit company grants. Brain migration `0007_company_records` adds owners, restricted-record grants, immutable revisions/change history, honest legacy baselines and repository-free text-source storage. Brain migration `0008_company_evidence` adds immutable captures, revision evidence snapshots and exact-version potential-conflict edges. Brain `0009_knowledge_review` and `0011_proposal_source_access` retain native review decisions and inherited source access; main `0232_company_grant_requests` retains administrator grant delivery/revocation receipts. Native review and grant-management HTTP routes are implemented locally; minimum EN/RU human views are implemented locally; cross-surface source-access checks are platform-qualified. Main `0233_native_knowledge_execution` adds immutable executed-role/node-token attribution. CB0 actual local RAH/ACP and frozen-source regression qualification is recorded in [Company Brain](../system-analytics/company-brain.md); it does not qualify the later CB1 session/Flow runtime. This is the additive native Brain record/evidence model; the [existing Project Brain ERD](brain-domain.md) remains the implemented baseline. [Records](../system-analytics/company-brain.md) and [evidence](../system-analytics/company-brain-evidence.md) own behavior.

## Lineages and reservations

Reserved from the inspected `master` journals on 2026-11-02: main `0230_company_ownership` and `0231_company_knowledge_events`; Brain `0007_company_records`, `0008_company_evidence`, `0009_knowledge_review`. The two main migrations and three Brain migrations are implemented in the local lineage; their presence does not establish API or pilot qualification. Brain `0010_source_access` implements current/exact-revision source restrictions and native capture delivery receipts in the local lineage; recheck collisions before merge. Main always precedes Brain; no main migration references a newly created Brain table. The existing Brain ledger remains `drizzle.__drizzle_brain_migrations`.

Company identity/grants live in main. `brain_items` keeps its ID and current search fields, gains nullable company ownership/current revision, and permits null project only with company owner. All Brain children use owner columns or an unambiguous FK-derived owner; access never depends on a null-as-platform convention.

The proposed relationships retain historical revisions and witnesses when projections/sources are retired.

```mermaid
erDiagram
    COMPANIES ||--o{ COMPANY_GRANTS : authorizes
    COMPANIES ||--o{ BRAIN_ITEMS : owns_company_records
    PROJECTS ||--o{ BRAIN_ITEMS : owns_project_records
    BRAIN_ITEMS ||--o{ BRAIN_RECORD_REVISIONS : retains
    BRAIN_ITEMS ||--o{ BRAIN_RECORD_GRANTS : restricts
    BRAIN_RECORD_REVISIONS ||--o{ BRAIN_REVISION_EVIDENCE : cites
    BRAIN_EVIDENCE_WITNESSES ||--o{ BRAIN_REVISION_EVIDENCE : logical_identity
    BRAIN_EVIDENCE_OBSERVATIONS ||--o{ BRAIN_EVIDENCE_WITNESSES : correlates
    BRAIN_RECORD_REVISIONS ||--o{ BRAIN_CONFIRMATIONS : confirms_exact_revision
    BRAIN_ITEMS ||--o{ BRAIN_RECORD_CHANGES : changes
    BRAIN_PROPOSALS ||--o{ BRAIN_RECORD_CHANGES : publishes
    COMPANIES {
        text id PK
        boolean installation_singleton UK
        timestamptz created_at
    }
    COMPANY_GRANTS {
        text id PK
        text company_id FK
        text principal_type
        text principal_id
        text action
        integer revision
        timestamptz revoked_at
        text creation_key
        text creation_digest
        text revocation_key
        text revocation_digest
        text revoked_by FK
        text revocation_reason
    }
    BRAIN_PROPOSALS {
        text id PK
        text project_id FK
        text company_id FK
        text kind
        integer revision
        jsonb source_restrictions
        text source_acl_key
        jsonb authority_snapshot
    }
    BRAIN_ITEMS {
        text id PK
        text project_id FK
        text company_id FK
        integer current_revision
        text kind
        text status
    }
    BRAIN_RECORD_REVISIONS {
        text record_id PK,FK
        integer revision PK
        text assertion
        text title
        text kind
        text basis
        text content_sha256
        jsonb attribution
        jsonb freshness
        jsonb limitations
        text proposal_id
        text provenance
        timestamptz recorded_at
    }
    BRAIN_RECORD_GRANTS {
        text id PK
        text record_id FK
        text principal_type
        text principal_id
        text action
        timestamptz revoked_at
    }
    BRAIN_EVIDENCE_OBSERVATIONS {
        text id PK
        text project_id FK
        text company_id FK
        text source_id
        text source_version
        text content_sha256
        text independence_group_id
        jsonb attribution
        timestamptz observed_at
        timestamptz source_at
        timestamptz captured_at
    }
    BRAIN_EVIDENCE_WITNESSES {
        text id PK
        text observation_id FK
        text source_version
        text content_sha256
        text selector
        jsonb restrictions
        jsonb capture_locator
        timestamptz captured_at
    }
    BRAIN_REVISION_EVIDENCE {
        text record_id PK,FK
        integer revision PK,FK
        text witness_id PK
        text relation PK
        jsonb witness_snapshot
    }
    BRAIN_CONFIRMATIONS {
        text id PK
        text record_id FK
        integer record_revision FK
        text decision
        jsonb confirmer
        jsonb policy_snapshot
        jsonb evidence_witnesses
        text reason
        text idempotency_key
        text request_digest
        timestamptz recorded_at
    }
    BRAIN_RECORD_CHANGES {
        text id PK
        text record_id FK
        integer prior_revision
        integer accepted_revision
        text proposal_id FK
        jsonb actor
        jsonb originating_work
        timestamptz recorded_at
    }
```

## Column, key and constraint contract

All IDs are server-generated text IDs, timestamps UTC. JSON structures are closed versioned native types, not arbitrary model objects. Character/byte bounds follow the owning [record](../system-analytics/company-brain.md) and [witness](../system-analytics/company-brain-evidence.md) contracts.

| Table/extension | Keys, defaults and checks | Index/delete contract |
| --- | --- | --- |
| `companies` | UUID-text PK; `installation_singleton=true` NOT NULL CHECK and UNIQUE; created_at server now | One explicit company, never synthetic project; delete RESTRICT |
| `company_grants` | UUID-text PK; company FK; principal user/agent/system; domain-qualified action (`knowledge:read/propose/review/confirm/manage` and the closed specialist vocabulary below); positive revision default 1; server creator/time, optional bounded confirmation_classes policy; nullable revoked_at | UNIQUE live `(company_id,principal_type,principal_id,action)`; company FK RESTRICT; current principal validated by service |
| `brain_items` additions | company_id nullable FK; project_id nullable existing FK; exactly one nonnull; current_revision positive; supported kind/lifecycle extension | Separate partial owner/content/current-state indexes, no nullable composite uniqueness loophole; direct record removal is guarded; project deletion cascades local Brain state without obstruction |
| `brain_record_revisions` | PK `(record_id,revision)`; title/kind/assertion/basis/hash immutable; recorded_at capture time; attribution/freshness/limitations closed JSON; provenance submitted/legacy_migration; nullable proposal_id for imported baseline | record FK CASCADE; normal UPDATE/DELETE refuses, while deletion of the owning project cascades its record history; exact revision links remain guarded during ordinary operation |
| `brain_record_grants` | Record FK, explicit principal/action, revoked_at; presence restricts record within owner grants, never broadens owner access | UNIQUE live `(record_id,principal_type,principal_id,action)`; parent record CASCADE |
| `brain_evidence_observations` | Company/project exclusivity; source/version captured; independence_group_id nullable means unknown, never independent-by-default; original actor/run/attempt nullable only when provenance genuinely unavailable | Owner/source/version lookup indexes; project owner CASCADE; source deletion alone leaves an unavailable historical witness |
| `brain_evidence_witnesses` | observation FK CASCADE; at least source_version or lowercase 64-hex digest for new captures; selector and restrictions immutable; locator is bounded inline or existing opaque artifact reference | UNIQUE observation/version/digest/selector using NULL-safe expressions; no source-reanchor rewrite; normal witness deletion guarded; owning-project deletion cascades without blocking other owners |
| `brain_revision_evidence` | Composite revision FK CASCADE; bounded witness_snapshot and immutable witness ID/version/digest snapshot validated by the service, with no restrictive cross-owner witness FK; relation supports/contradicts/derived_from/refines/references; PK includes relation | Reverse `(witness_id,record_id,revision)` index; deleted witness resolves explicitly unavailable; no cross-owner visibility bypass |
| `brain_knowledge_submissions` | Immutable owner/principal/delivery receipt with request digest, original proposal, server attribution and received_at; project FK CASCADE | Live owner-scoped delivery uniqueness; new keys for identical input retain one proposal, changed key content conflicts |
| `brain_confirmations` | Exact composite revision FK; server-generated monotonic decision_sequence; confirm/revoke decision; server confirmer/policy/evidence/reason; content-guarded idempotency | UNIQUE `(record_id,idempotency_key)`; immutable decision rows; latest decision computed over decision_sequence, not wall-clock or agent timestamp |
| `brain_record_changes` | Exact prior/new revision references, reviewer and proposal/origin pointers; new revision positive, prior nullable only addition | UNIQUE `(record_id,accepted_revision)`; immutable; only newly accepted publication emits an event |
| `brain_proposals` extension | knowledge_add/knowledge_correct kinds, record target nullable only new assertion; expected revision required for correction; typed proposed content/witnesses; explicit owner | Pending-decision CAS and owner/authority-scoped submission digest; existing improvement kinds/outcomes unchanged |

Claim edges retain `claim_state` (potential_conflict/declared_conflict), exact `from_revision`/`to_revision` and server `claim_actor`; their JSON references do not block a referenced project deletion. Similarity cannot create a declared contradiction.

Source/chunk/edge/snapshot/proposal ownership migration is explicit: company source snapshots can be text/artifact captures without a repo; repository indexing jobs remain project-scoped. Shared child reads derive owner through their parent and validate it before disclosure. Existing capture/proposal/record IDs are never remapped.

Company grant actions are domain-qualified; a knowledge read cannot authorize a target restart or an assignment read. [Runtime authority](../system-analytics/specialist-runtime.md) lists the specialist/assignment/target vocabulary. Record restrictions use only the knowledge action subset and never broaden owner permission.

## Backfill and startup

1. Apply main company identity/grants before Brain company FKs. Do not grant content read to every global member.
2. Populate genuine project owner on existing records and supporting entities. Create revision 1 from current stored content with `provenance=legacy_migration`, unknown submitting actor/basis/timestamps/witnesses where unsupported, and no fabricated confirmation or historical accept event.
3. Preserve IDs, pending improvement proposals and immutable run/request/result snapshots. Re-anchor only navigational pointers; unknown original versions remain unknown.
4. Add/validate ownership and revision guards only after backfill. Invalid existing rows abort with counted diagnostic identities; never delete live rows to satisfy a CHECK.
5. Both main and Brain startup pending-migration guards must pass before new feature routes or workers activate. Main/Brain interrupted upgrade resumes forward from their separate ledgers.

A deferred foreign key and constraint trigger enforce head/revision identity and content equality at commit. Trusted native review services declare transaction-local `maister.knowledge_writer=native_v1`, then write parent/revision/change together. Legacy writers receive unknown baseline revisions; they cannot change a submitted assertion or advance its head. Numeric confidence updates never change the assertion basis or confirmation. Ordinary revision/change UPDATE/DELETE refuses. Project deletion is an explicit lifetime boundary: its record/grant/revision/change rows cascade, and the history guards recognize that cascade without blocking it. Direct record/history deletion remains guarded. The foundation, indexed-schema and native proposal integration journeys verify successful project deletion, including accepted corrections, submission receipts, confirmations, captured evidence, local accepted-change and restricted-grant rows. A record-grant insert atomically restricts its parent projection. Revocation keeps that restriction; a deferred guard refuses broader visibility while live narrow grants exist. Legacy project recall/panel/cluster/edge readers exclude records with narrower grants; current authorized native projections are supplied by the later knowledge service.

Main generated migrations retain SQL/journal/snapshot/schema agreement. Brain is hand-authored SQL/journal plus `brain/schema.ts` mirror. Brain must never block project deletion. Project-owned Brain rows follow the owning project cascade; company-owned records remain independently owned. Evidence cited across owners uses immutable logical identity/version snapshots rather than a restrictive FK to project-owned evidence. A deleted project/source becomes an explicit unavailable reference, with current access still enforced. Record/source soft retirement during ordinary operation retains accepted evidence.


## Native review storage

Implemented internally in `knowledge-proposals.ts`: add/correct proposal submission, current authority checks, exact-base acceptance, rejection, separately authorized evidence-bound confirm/revoke and immutable delivery receipts. Same-principal identical input under a new delivery key aliases the original proposal; every alias remains content-guarded. Publication of identical accessible content and metadata reuses the accepted record without changing attribution or adding corroboration. A different evidence set or metadata requires a correction. Narrower records are outside the owner-visible deduplication index. Missing-evidence declarations remain on each immutable revision. Local proposal/history and submission/proposal owner constraints prevent a cross-owner cascade. Ordinary proposal and confirmation deletion is guarded; explicit project deletion cascades all project-owned review data. HTTP/MCP proposal and witness inspection, native decision/confirmation endpoints and inherited source restrictions are implemented locally. Non-witness result/operation reference resolvers and complete launch/output inheritance remain in the following runtime tasks.


## Owned outbox and run source capture

Implemented by main migration `0231_company_knowledge_events`. `domain_events.project_id` becomes nullable, `company_id` references the installation company, and an exclusive-owner CHECK preserves every legacy project row. Company knowledge and assignment metadata events carry no task/run FKs. Main `0242_company_run_terminal_events` also permits exact-owner company operational terminal and cleanup facts with a run FK and no task; see [domain-event constraints](domain-events.md). A company/kind/identity index supports owned invalidation. Publication appends its accepted change and outbox fact in the same transaction; confirmation/revocation appends its independent decision and invalidation likewise. Payloads contain owner, record ID, exact revision, change/decision ID and cause, with no assertion or source bytes. Replayed publication does not emit a second accepted-change event. All registered project consumers skip company-owned events before resolving project services, but dispatch advances their existing cursors. General project pulse/attention and agent trigger subscriptions exclude knowledge invalidation; native knowledge readers apply their own access policy.

`runs.knowledge_access` has no synthetic backfill or empty default. A non-NULL value requires a supported schema version, a capturing/complete/unknown state, positive capture generation and a restrictions array. Migration `0345_agent_memory_capture_v2` adds version 2 for exact vault revision references and preserves existing version 1 receipt bytes. Later launch/read/derivation services own writing that server metadata. A migration cannot declare historical prompts source-free.


## Native source access extension

Implemented by Brain `0010_source_access`, after immutable committed migration `0009_knowledge_review`: nullable server-derived source_restrictions on current records, exact revisions and submitted sources. NULL records historical classification uncertainty; it is never a source-free assertion. Known sets contain company/project owners or logical restricted-record identities and are canonically sorted and deduplicated. These logical dependencies never FK a project or record, so revocation/deletion changes resolution without obstructing project deletion. Current head and immutable revision must agree on restrictions. T11 retains inherited restrictions on native proposals and corrections; T14 still owns launch-wide input and outward-result coverage; model citation omission must not remove them. Active deduplication includes a server-generated source-access digest, preventing a hidden record from causing an existence-revealing unique conflict. Legacy project projections exclude records with additional known restrictions; native projections authorize their current intersection.

Source capture delivery receipts bind exclusive owner, stable server principal, bounded delivery key and canonical input digest to one immutable source/witness capture. Same key with changed bytes/metadata conflicts; same content can reuse the captured source without inventing independent observation. Receipt immutability allows only the owning project deletion cascade. Unknown legacy run capture metadata refuses native agent disclosure until a compatible server-owned launch profile establishes capture coverage. Captured excerpts are bounded to 8192 UTF-8 bytes with an explicit truncation marker and the digest of full captured bytes; unavailable capture content is never reconstructed from a digest.


### Proposal source access and company grant receipts

Brain `0011_proposal_source_access` adds nullable `brain_proposals.source_restrictions` with at most 256 references and 65536 stored bytes, and a server-triggered source-access digest. Historical proposals retain NULL classification; migration does not invent a source-free footprint. Canonical submission deduplication includes the source-access digest in addition to owner/principal/input digest. Delivery keys remain content guarded. Native proposal input, submit authority snapshot and settled decision authority snapshot are immutable. The existing originating-run FK remains nullable on run/project deletion; logical server attribution is not rewritten.

Main `0232_company_grant_requests` adds nullable creation/revocation key and canonical digest, revoked-by user and bounded reason to existing `company_grants`. Existing rows preserve their complete policy, creator and timestamps with NULL new historical metadata. No receipt ledger or scheduler is introduced. A partial company/creator/key/action unique index retains original creation deliveries. Native input and settled revocation cannot change or be deleted. Native revocation increments exactly one revision and requires its complete receipt; old rows remain compatible with existing raw revocation writers and do not acquire invented decision authority. Main migration and schema have no dependency on a Brain table. Apply main before Brain as usual; committed earlier migrations remain unchanged.


## Company execution authorization snapshots

Native company knowledge uses the existing company grants, run/assignment/input/configuration records and Brain proposal storage. Its resolved internal principal is company-bound and does not infer repository or personal-memory access. Read/propose requires the current professional grant, initiating-user matching grant, reviewed action limit and full source intersection; restricted record actions require both grants. SQL search policy and direct record/evidence/proposal checks share this boundary. Both grant sets bind continuation cursors.

Accepted assignment write-back uses the existing proposal, source, observation and witness rows. The accepting user submits the immutable drafts under current proposal authority. The server adds the originating Run and node attempt to attribution and captures the assignment input, acceptance, result digest, operation receipt digests and independent probe identities as an immutable witness. This path does not insert a confirmation. The derived witness carries the original result's source restrictions and an exact assignment-input restriction. A `stand_target` source restriction also requires a current `targets:read` grant for the configured installation whenever the witness contains operation evidence. Record search, proposal review and witness reads enforce that restriction. The existing bounded JSON columns accept the additional restriction without a migration or a new foreign key.

Existing `authority_snapshot.submit` stores internal policy v1 for legacy user/project-agent submissions and v2 for company executions. V2 retains primary professional authority ID/revision, empty confirmation classes, `initiator` with server user actor and current knowledge-grant ID/revision, and `execution: {runId, launchSnapshot}` with the exact version-1 company capture. These values are server computed and immutable; current permission checks never authorize from the retained JSON. Human review may append its independent v1 review policy without rewriting the submit witness. No new table, backfill, fabricated historical principal or migration is needed for the existing JSONB extension. HTTP request/record DTOs are unchanged; no client field can nominate authority. Actual company session launch and package/stand readiness remain separate gates.


The internal native source union includes `assignment_input` with assignment ID,
exact positive input revision and SHA-256 witness. It resolves against immutable
main-store input history and current appointment/reader authority, then follows
the input's own source restrictions. It creates no database foreign key to the
source project or Brain record and does not confer Company Brain read or
confirmation authority. Existing bounded JSONB arrays already store this shape;
no migration rewrites historical source metadata. Main
`0243_native_source_array_planning` adds the pure
`native_knowledge_source_restrictions(jsonb)` iterator with a small-row planner
estimate; this estimate never truncates the actual array. See the [company runtime
source contract](../system-analytics/specialist-runtime.md).

## Installation binding and disclosure (Designed)

Main migration 0347 extends `company_specialist_binding_revisions` and the
current binding projection with a versioned `reach` discriminant. Missing
historical values decode as `company_only`. Explicit installation scope
records its reviewed authority, allowed operation keys and workspace mode
none. Run execution snapshots distinguish the manual initiating user and
grant-only agent actor. Existing snapshots keep their original bytes.

Main migration 0348 extends the retained Run capture contract with exact vault
revision restrictions. Capture is versioned and locked by source consumer
and Run before disclosure. Archive and detach retain identity values for
existing restrictions. A project that no longer resolves cannot turn a
previously restricted note into an unrestricted note. The [specialist runtime
contract](../system-analytics/specialist-runtime.md#installation-agent-authority-implemented--adr-211)
owns live admission and capture bounds.

## Direct authoring, freshness overrides, and dual-owner indexing (Implemented — ADR-236, ADR-235)

Brain migrations `0014_multilingual_hybrid_search` and `0015_ambient_snapshots_and_direct_authoring` extend Company Brain persistence with dual-owner `brain_index_jobs`, `human_direct` provenance, idempotent direct writes, and non-destructive freshness overrides (Implemented).

```mermaid
erDiagram
    COMPANIES ||--o{ BRAIN_INDEX_JOBS : "company reindex jobs (RESTRICT)"
    COMPANIES ||--o{ BRAIN_DIRECT_WRITE_DELIVERIES : "company direct receipts"
    PROJECTS ||--o{ BRAIN_DIRECT_WRITE_DELIVERIES : "project direct receipts (CASCADE)"
    BRAIN_ITEMS ||--o{ BRAIN_DIRECT_WRITE_DELIVERIES : "target record"
    BRAIN_RECORD_REVISIONS ||--o{ BRAIN_FRESHNESS_OVERRIDES : "non-destructive stale/current ledger"
    BRAIN_INDEX_JOBS {
        text id PK
        text project_id FK "NULLABLE"
        text company_id FK "NULLABLE; XOR with project_id; source_id IS NULL"
        integer attempts "DEFAULT 0"
        timestamptz next_attempt_at "NULL"
        jsonb last_error "NULL"
    }
    BRAIN_DIRECT_WRITE_DELIVERIES {
        text id PK
        text project_id FK "NULLABLE"
        text company_id FK "NULLABLE"
        text principal_key "NOT NULL"
        text delivery_key "NOT NULL"
        text request_digest "NOT NULL"
        text record_id FK
        integer revision "NOT NULL"
        timestamptz received_at "NOT NULL"
    }
    BRAIN_FRESHNESS_OVERRIDES {
        text id PK
        bigint override_sequence UK "GENERATED ALWAYS AS IDENTITY"
        text record_id FK "composite FK -> brain_record_revisions"
        integer record_revision FK "composite FK -> brain_record_revisions"
        text state "stale|current"
        text reason "NOT NULL"
        jsonb actor "NOT NULL"
        text idempotency_key "NOT NULL"
        text request_digest "NOT NULL"
        timestamptz recorded_at "NOT NULL"
    }
```

| Migration & Table | Keys, defaults and checks | Index / immutability contract |
| --- | --- | --- |
| `0014` `brain_index_jobs` | `project_id DROP NOT NULL`; `company_id REFERENCES companies(id) ON DELETE RESTRICT`; `CHECK ((project_id IS NULL) <> (company_id IS NULL))`; `CHECK (company_id IS NULL OR source_id IS NULL)`; `attempts int NOT NULL DEFAULT 0`, `next_attempt_at timestamptz`, `last_error jsonb` | Preserves `brain_check_source_owner()` rejecting company `source_id`; company `native_submission` sources remain immutable via `brain_native_capture_immutable` |
| `0015` `brain_record_revisions` | Widens `brain_record_revisions_provenance_check` to admit `'human_direct'`, widens `brain_record_revisions_content_bounds`, and updates `brain_legacy_revision_write()` (`old_provenance IN ('submitted', 'human_direct')`) | `human_direct` writes require live session edit authority; new notes start with an empty source restriction set and edits preserve the record's dependencies; `brain_confirmations.idempotency_key` stays within 128 chars via `confirm:${sha256(proposalId:idempotencyKey).slice(0, 56)}` |
| `0015` `brain_direct_write_deliveries` | Exclusive owner (`project_id` XOR `company_id`), `principal_key`, `delivery_key`, `request_digest`, `record_id`, `revision`, `received_at` | `UNIQUE` per owner + `principal_key` + `delivery_key`; immutable receipt; same-key mismatched digest returns `409 idempotency_payload_mismatch` |
| `0015` `brain_freshness_overrides` | `override_sequence bigint GENERATED ALWAYS AS IDENTITY UNIQUE`, composite FK `(record_id, record_revision) -> brain_record_revisions`, `state IN ('stale', 'current')`, `reason`, `actor jsonb`, `idempotency_key`, `request_digest` | Immutability trigger rejects `UPDATE`/`DELETE` (allowing owning project delete cascade); latest row ordered by `override_sequence DESC` overlays `freshnessState` without bumping `current_revision` |

## Shared Knowledge workspace (Implemented)

Native proposal versions and evidence keep their existing identities. `brain_lesson_extractions.proposal_id` joins the destination and stable evidence episode to the existing proposal and its retained decision. See the [Brain lineage](brain-domain.md#shared-knowledge-workspace-implemented) for extraction and snapshot receipt ownership.

[Workspace contract](../system-analytics/shared-knowledge-workspace.md).
