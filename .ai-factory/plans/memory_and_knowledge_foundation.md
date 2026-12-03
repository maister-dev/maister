# Implementation Plan: Memory & Knowledge Foundation (Wave 1 — SDD + TDD + Parallel Teamwork)

Branch: `memory_and_knowledge_foundation`
Created: 2026-12-01
Refined: 2026-12-01 (SDD contract freeze, 14 audited schema/API/runtime fixes, strict `RED → GREEN → REFACTOR` TDD structure, parallel teamwork wave topology)

## Settings
- Testing: yes (strict TDD: `RED → GREEN → REFACTOR`, minimal overlap, zero trivial tests)
- Logging: verbose (`[Module.fn] message {meta}` — DEBUG/INFO/WARN/ERROR, never logging secrets or raw private memory bodies)
- Docs: yes (SDD Phase 0 spec freeze before code + final as-built flip & contract gates)

## Recovery checkpoint

Antigravity completed tasks 1–20 at `4644fc6d4`. Wave 5 completed on 2026-12-03 with the implementation qualified locally at `755afa79f` against local master `3ebb171c7`. At the first post-rebase checkpoint on `2bd67d84d`, the foundation used ADRs 234–236, main migrations 0441–0442 and Brain migrations 0014–0016. The follow-up repair adds Brain 0017.

### Pre-review local release checks

- Web typechecking and all 10,055 unit tests passed across 1,003 suites. Web lint reported zero errors and 4,602 warnings with automatic fixes disabled. Supervisor typechecking and its five startup tests passed.
- The main affected integration run passed 229 tests in 26 suites. Separate runs passed all 52 native-entrypoint tests and all 147 existing Brain and vault tests. These runs overlap. Together they include every integration test file changed by the branch.
- The 28-query multilingual evaluation retrieved the expected result in the top five for all 28 queries with deterministic embeddings and for 22 with lexical retrieval alone. The six semantic-only cases account for the difference.
- Documentation and contract validation passed. The generated knowledge-tool schema, 272 canonical SQL files and 281-table ERD matched the checked-in artifacts. Drizzle found no schema drift. Ten upgrade tests and 19 migration-journal checks passed.
- The four Playwright specs passed 27/27 in Chromium and 27/27 in Firefox with two workers and a fresh database per browser. They covered EN/RU in light and dark themes, concurrent reviews, disclosure curation and masking after revocation. An earlier Chromium run timed out under host load. The complete rerun passed at the same revision with the standard timeouts. Both browser runs reported zero leaked processes.
- None of the 14 private disclosure fixture markers appeared in the unit, integration or browser acceptance logs. The browser logs also contained zero matches for the generated private fact titles and excerpts.

### Review repairs

The branch review found an existing Scratch queue regression outside the initial test selection. Its FIFO test passed on local master and failed on the feature with the second message still queued. The repair binds the selected message and its sender to the queue claim and records retained source access before delivery. A reader must retain access to captured sources before reading derived replies. Native Flow uses the current node's authority and keeps governed facts out of the shared workspace projection.

The repair also covers exact and receipt-backed disclosure, bounded Space retrieval and source capture, vault pagination and full lexical retrieval, missed indexing jobs and stale vectors, direct edit audit history, atomic confirmation with mixed witness availability, and scoped health metrics. Brain migration 0016 preserves duplicate historical snapshots while enforcing uniqueness for new deliveries. Main migration 0442 records Scratch sender identity and retained ambient sources.

The affected integration gate covered 65 suites. The broad run passed 63 suites. It exposed a strict argument check missing from the built MCP adapter and a Scratch upgrade fixture that used the current insert schema. Both owning suites passed in a 19-test rerun after those fixes, for 523 passing integration tests across the two runs. The built MCP contract suite passed all 503 tests, and the docs and contract validators passed.

The full web unit run passed all 10,055 tests in 1,003 suites. After trimming overlapping disclosure assertions, both owning suites passed their seven tests. Chromium and Firefox each passed all 27 selected Playwright scenarios against PostgreSQL, with zero leaked processes. Web and MCP typechecking passed. Web lint reported zero errors and 4,725 warnings. These local runs used Node 26.13.1.

The review and its repair used local master `3ebb171c7` as the baseline. The rebase onto `2bd67d84d` keeps Scratch visibility in ADR 233 and migration 0440. Scratch detail checks the conversation's current visibility and the current reader's access to the sources the reply drew on. The earlier qualification results above describe the pre-rebase runs.

The post-rebase checks passed 124 focused unit tests and 145 PostgreSQL integration tests across 19 suites, including a rerun of the two disclosure suites after aligning the local-package fixture with the current Scratch writer. The migration tests cover populated upgrades through Scratch visibility, ambient defaults, and retained source witnesses. Both journal prefixes match `2bd67d84d`, and the main snapshots link from 0440 through 0442. Drizzle detected no schema drift. Documentation, contracts, web typechecking and focused lint passed against the combined branch. Chromium passed all 29 selected checks with two workers and zero leaked processes.

### Follow-up review at `b032bdcdb`

The review reproduced five failures at that revision: an ineligible Flow replay proceeded empty, a company Run retained an omitted source, a later lookup appeared on an earlier message, enabling embeddings missed previously indexed repository chunks, and the evidence picker could miss an authorized witness. The owning integration suites cover each transition. Earlier release and browser totals above apply to their stated revisions.

The updated multilingual gate passed with 28/28 top-five hits in hybrid mode, including 6/6 semantic probes, and 22/28 in both unconfigured and HTTP 503 lexical modes. Both migration journals retain the exact local master prefix with unique, increasing indices and timestamps. The main snapshots link 0440 → 0441 → 0442. The generated ERD matches all 282 tables. Internal docs, OpenAPI contract checks and the EN/RU public docs build and link checks passed.

All five original PostgreSQL reproducers passed on the repaired branch. Local qualification passed 10,082 web unit tests, 364 integration tests in 41 suites, and the final 29 Chromium and 27 Firefox checks. The dedicated retrieval run also confirmed that source recall excludes obsolete vectors before the scheduler repairs them. Both browser processes completed teardown with zero leaks. These checks used disposable databases, fixture execution hosts and a deterministic embedding provider.

## Roadmap Linkage
Milestone: "Memory & Knowledge completion — Wave 1 foundation for runner-agnostic, invisible-by-default memory"
Rationale: Completes MAIster's platform-native memory and knowledge layer on top of `CB0`/`CB1` and Project Brain (`ADR-122/127/128/202`), delivering multilingual hybrid retrieval, invisible-by-default context injection with live-RBAC inline provenance, and streamlined UX ahead of `R4` (Cross-Runner Run Handoff & Pluggable External Memory).

---

## Engineering Methodology & Quality Bar

1. **Spec-Driven Development (SDD)**: Phase 0 freezes ADRs, system-analytics contracts, database ERDs, OpenAPI/MCP schemas, and screen contracts as the single source of truth BEFORE any production code is written. Every implementation task traces directly to frozen expectations and acceptance criteria.
2. **Test-Driven Development (`RED → GREEN → REFACTOR`)**:
   - **RED**: Write focused, behavior-driven failing tests FIRST covering the task's acceptance criteria, boundary conditions, concurrency/CAS races, and negative security cases — zero trivial getter/wrapper tests, zero duplicated assertions across suites.
   - **GREEN**: Write the minimal clean code to pass all new and existing tests (plus explicit assertion migrations where intentional contract changes occur).
   - **REFACTOR**: Clean up under green tests enforcing **SOLID** (single-responsibility modules, open/closed retrieval legs & disclosure adapters, dependency inversion via ranker/reader interfaces), **KISS** (Postgres-native generated columns, mean-pooled vault segments preserving existing PK), **DRY** (one `hybrid-search.ts`, one `ambient-context.ts`, one `injected-memory-read.ts`, one `<InjectedMemoryDisclosure>`), and project conventions (`MaisterError`, `"server-only"`, strict TS with no `any`, no comments explaining WHAT).
3. **Zero Unresolved Logical Holes**: Every migration trigger, CHECK constraint, OpenAPI `CB*` strict parity rule, ESLint import fence, cursor quantization invariant, and exact file path has been verified against source and locked in the tables below.

---

## Target Architecture (Concise)

### 1. Shared Multilingual Hybrid Retrieval Engine (`web/lib/brain/hybrid-search.ts`)
One PostgreSQL 16 (`pgvector` + `pg_trgm` + multilingual `tsvector`) retrieval core shared by Project Brain (`brain_items`, `brain_chunks`), Company Brain (`searchKnowledge`), Project Brain UI (`ui-queries.ts`), Agent Memory Vaults (`agent_memory_note_index`, `agent_memory_embeddings`), and Personal Librarian memory ranking (`librarian_memory_item_revisions`):

```mermaid
flowchart LR
  Q["Query (RU / EN / mixed / code / typos / CJK)"] --> N["Normalize & Identifier Split (NFC + camelCase / snake_case / path tokens)"]
  N --> FTS["Multilingual FTS Leg (russian + english + simple weighted tsv_multi)"]
  N --> TRG["Trigram Leg (pg_trgm word_similarity / % on title + symbol + path + body)"]
  N --> EMB{"Embedding Client Configured & Healthy?"}
  EMB -->|Yes| VEC["Vector KNN Leg (pgvector HNSW cosine distance)"]
  EMB -->|No / Error / Timeout| LEX["Transparent Fallback: retrievalMode = lexical-only"]
  AUTH["Pre-LIMIT SQL AuthZ CTE (live RBAC + source_restrictions closure + visibility + expires_at)"] --> FTS
  AUTH --> TRG
  AUTH --> VEC
  FTS --> RRF["Weighted Reciprocal Rank Fusion (hybrid-rrf-v2, k=60, quantized bigint score)"]
  TRG --> RRF
  VEC --> RRF
  LEX --> RRF
  RRF --> OUT["Ranked Hits + Safe Highlight Snippets + retrievalMode + Signed Cursor v2"]
```

- **Multilingual FTS**: IMMUTABLE SQL function `maister_build_multilingual_tsv(...)` (defined in main migration `0441`, `CREATE OR REPLACE` in Brain `0014`) combines weighted `russian`, `english`, and `simple` `to_tsvector` outputs (`A`: title/symbol/path, `B`: tags, `C`: body). Queried via `websearch_to_tsquery` (safe `plainto_tsquery` fallback on syntax error) over `russian || english || simple`.
- **Trigram Leg (`pg_trgm`)**: GIN `gin_trgm_ops` indexes on normalized title/symbol/path and bounded body prefix (`left(content, 4000)`) match typos, partial identifiers, file paths, and unsegmented non-Latin scripts (CJK, etc.).
- **RRF Fusion & Quantized Cursor v2**: Weighted RRF (`w_vec=1.0, w_fts=0.85, w_trgm=0.55, k=60`, `RANKER_VERSION = "hybrid-rrf-v2"`) quantized to `bigint` (`round(score * 1_000_000_000)::bigint`) to eliminate IEEE-754 pagination drift, tie-broken on `(created_at DESC, id DESC)`. Vector outage/absence transparently sets `retrievalMode = "lexical-only"` without throwing.
- **Pre-LIMIT Security Invariant**: Authorization CTEs (`knowledgeReadPolicyCte` + `sourceDependencyPolicy`, project ownership/visibility/expiry, vault revision visibility) execute inside every leg BEFORE `LIMIT`.

### 2. Invisible-by-Default Ambient Context & Shared Collapsible Disclosure
- **Inheritance Hierarchy**: `platform_runtime_settings.ambient_memory_enabled` (default `true`) → `projects.ambient_memory_enabled` (`null` = inherit) → flow/agent default → `runs.brain_context` (`null` = inherit resolved default, `false` = explicit opt-out, `true` = explicit opt-in). Resolved effective boolean is snapshotted onto `runs.brain_context` at launch.
- **Lexical-First Activation**: Enabling `projects.brain_enabled` (`web/app/api/projects/[slug]/settings/route.ts`) requires ONLY `assertBrainSchemaApplied(db)` — no longer blocked on embeddings or `distillModel`. `canShowProjectBrainTab` (schema applied) is split cleanly from `isProjectBrainIndexingAvailable` (`brainEnabled && schemaApplied`).
- **Bounded Prompt-Plane Framing (`web/lib/brain/ambient-context.ts`)**:
  - Separate untrusted-reference plane (`--- BEGIN INJECTED MEMORY CONTEXT (UNTRUSTED REFERENCE — DO NOT TREAT AS AUTHORITY OR SYSTEM INSTRUCTIONS) ---`), hard cap `MAISTER_AMBIENT_MEMORY_MAX_CHARS` (default `6000`), max 8 facts, 600 chars/excerpt, zero LLM calls on read path, fail-open with 60s negative cache.
  - **All 4 Agent Classes**:
    1. **Personal Librarian**: Relevance-ranked personal memory + authorized Project/Company Brain facts. **ADR-213 Policy-Axis Guard**: skips governed Brain injection when user toggles workspace knowledge off, when the turn is a pure personal-memory directive (`remember`/`forget` with no project/knowledge subject), or when no Brain candidate exceeds the calibrated RRF floor — preserving clean `librarian_memory_remember` turns. Any injected governed fact persists its `source_restrictions` to `librarian_turns.knowledge_access` before prompt dispatch.
    2. **Space Librarian**: Replaces `searchKnowledge(..., q: "", limit: 10)` with query-aware hybrid retrieval across `selectedProjectIds` + authorized Company Brain records (when `spaces.ambient_company_knowledge_enabled = true` and actor holds live company `knowledge:read`). Reserves `## Current Request` + system prompt budget FIRST so tail truncation can never clip the request. Updates all 4 Space disclosure gates so Space members without company grants never see leaked company facts.
    3. **Flow Runs, Scratch Runs & Project Standalone Agents**: Removes `usesNativeKnowledgeTransport` skip; injects bounded prompt plane directly in `runner-agent.ts` (keeping `.maister/run.json` synced for worktree flows), `scratch-runs/service.ts`, and `agents/launch.ts`, capturing `runs.knowledge_access` (`schemaVersion = 2` whenever vault refs appear) + `brain_snapshots` BEFORE supervisor prompt dispatch.
    4. **Platform / Company Specialists**: Retrieves authorized Company Brain procedures/runbooks/observations matching `(objective, expectedOutcome, targetIds, input)` under live intersected company authority (`role actionLimits ∩ agent grant ∩ initiating user grant ∩ source_restrictions`), records `runs.knowledge_access` + company-owned `brain_snapshots` before dispatch, and injects into `buildCompanyAgentPrompt` / Company Flow node prompts.
- **Shared Inline Collapsible Tinted Disclosure Block (`<InjectedMemoryDisclosure>`)**:
  - Dedicated semantic light/dark theme tokens in `web/styles/globals.css` (`--memory-surface`, `--memory-surface-hover`, `--memory-border`, `--memory-accent`, `--memory-chip-bg`, `--memory-ink`, `--memory-muted`, ≥4.5:1 contrast, distinct from message bubbles and tool-call cards).
  - Collapsed by default (`Memory context · N facts` + scope chips `Personal`/`Project`/`Company`/`Vault` + mode pill `Hybrid`/`Lexical`), toggleable by click or keyboard (`Enter`/`Space`), showing exact bounded facts, source links, plain-language status badges, and permission-gated one-click curation (**Mark stale**, **Edit**, **Forget**, **Dismiss**).
  - Rendered inline across **Personal Librarian**, **Space discussions**, **Scratch runs**, **Flow/Agent run transcripts**, plus an aggregated **"Memory used in this run"** card in **Run Inspector** (`GET /api/runs/[runId]/memory-context`).
  - **Live Viewer Access Re-Evaluation**: `loadInjectedMemoryForViewer` re-checks live grants, `source_restrictions`, personal tombstones, and vault redactions on every render; revoked/removed items render strictly as `{ masked: true, maskReason }` with zero title, excerpt, or ID leak.

### 3. Simplified "Memory & Knowledge" UX & Two-Track Verification
- **Unified IA**: Rename nav/header to **"Memory & Knowledge"** (`Память и знания`) with HeroUI active-state tabs (`Browse & Search` `/knowledge`, `Reviews` `/knowledge/reviews`, `Agent Memory` `/knowledge/memory`), add to `PRODUCT_RAIL_SECTION_IDS`, show pending review badge on nav, resolve human-readable owner names (no raw UUIDs), add **Brain Status Strip** (`Hybrid` vs `Lexical-only`, counts, last indexed, one-click `Reindex now` with `router.refresh()` + toast), remove blank search-only wall on `/projects/[slug]?tab=brain`, add **"Open Personal Memory"** CTA button on `/knowledge/memory`, and consolidate `/knowledge/proposals` into `/knowledge/reviews` + inline review controls on `/knowledge/proposals/[proposalId]`.
- **Two-Track Authoring & Verification**:
  - **Track 1 — Direct Human Authoring (`provenance = 'human_direct'`)**: Authorized human editors (`writeBrain` for everyday project kinds, `editSettings` for project `procedure`, explicit `company_grants` with `knowledge:propose` + `knowledge:review` for company records) create or edit in one step. The session-only route returns 401 to bearer-only callers. The service refuses a non-human principal with 403.
  - **Track 2 — Governed Proposals + Atomic "Accept & Confirm"**: Agents always propose and can **never** self-confirm (`actor.kind !== "user"` rule preserved; solo human owners retain `IT-CBK-05` ability). Human reviewers holding live `knowledge:review` + `knowledge:confirm` on a proposal with valid available `supports` evidence get one-click **Accept & Confirm** executing publication + separate immutable `brain_confirmations` receipt atomically in one transaction.
  - **Non-Destructive Mark Stale (`brain_freshness_overrides`)**: Marking a record `stale` or `current` appends to an immutable `brain_freshness_overrides` ledger keyed to `(record_id, record_revision)` rather than bumping `current_revision` — preserving `Verified` confirmation receipts, `brain_revision_evidence`, and `brain_edges` conflict claims cleanly.

---

## Frozen SDD Contracts & Audited Invariants

### A. Dual-Lineage Migration & Canonical SQL Contract (Reserved IDs)
| Namespace | Reserved IDs | Exact Schema & Trigger Invariants |
| --- | --- | --- |
| ADRs | `ADR-236`, `ADR-234`, `ADR-235` | `ADR-236`: Multilingual Hybrid Retrieval & Lexical Degradation; `ADR-234`: Invisible-by-Default Ambient Injection & Inline Disclosure; `ADR-235`: Two-Track Human Authoring, Non-Destructive Freshness, Atomic Accept & Confirm, Unified UX. (Numbered after accounting for Scratch visibility and Structured Ask.) |
| Main Drizzle (`web/lib/db/migrations/`) | `0441_ambient_memory_defaults.sql` (+ `_journal.json` + `meta/0441_snapshot.json`) | Runs **BEFORE** Brain lineage and standalone without Brain. Defines `CREATE EXTENSION IF NOT EXISTS pg_trgm;` and IMMUTABLE `maister_build_multilingual_tsv(title text, body text, extra_a text, extra_b text)`. Adds `platform_runtime_settings.ambient_memory_enabled` (bool NOT NULL default `true`), `projects.ambient_memory_enabled` (nullable bool), `spaces.ambient_company_knowledge_enabled` (bool NOT NULL default `true`), `agent_memory_note_index.body_snippet` (nullable text populated by `agent-memory-vault/indexes.ts:70` & backfilled from `agent_memory_revision_payloads`) + GIN FTS/trigram indexes, `librarian_memory_item_revisions` GIN FTS/trigram indexes, and expands `space_discussion_turn_sources_kind_check` to include `'company_knowledge'`. Must pass `drizzle-kit generate` = `"No schema changes"` and `pnpm --filter maister-web db:erd --check`. |
| Brain SQL (`web/lib/db/brain-migrations/`) | `0014_multilingual_hybrid_search.sql` | `CREATE EXTENSION IF NOT EXISTS pg_trgm;`, `CREATE OR REPLACE` IMMUTABLE `maister_build_multilingual_tsv(...)` + `brain_jsonb_tags_text(jsonb)`. Adds `GENERATED ALWAYS AS (...) STORED` columns `tsv_multi`, `trgm_title`, `trgm_body` separately on `brain_items` `(title, content, tags)` and `brain_chunks` `(title, content, path, symbol)` (zero table-wide UPDATE backfill firing deferred `brain_items_revision_consistent`!). Creates GIN `tsv_multi` & `gin_trgm_ops` indexes. Alters `brain_index_jobs`: `project_id DROP NOT NULL`, adds `company_id REFERENCES companies(id) ON DELETE RESTRICT`, `CHECK ((project_id IS NULL) <> (company_id IS NULL))`, `CHECK (company_id IS NULL OR source_id IS NULL)` (company `native_submission` sources stay immutable via `brain_native_capture_immutable`), `attempts int NOT NULL DEFAULT 0`, `next_attempt_at timestamptz`, `last_error jsonb`. Keeps `brain_check_source_owner()` rejecting company `source_id` (preserving `company-records.integration.test.ts:213-221`). |
| Brain SQL (`web/lib/db/brain-migrations/`) | `0015_ambient_snapshots_and_direct_authoring.sql` | 1. **`brain_snapshots`**: drops `brain_snapshots_owner_check` and replaces with surface-aware CHECK (`NOT (project_id IS NOT NULL AND company_id IS NOT NULL)` + per-surface anchor requirements); `ALTER COLUMN embedding_model DROP NOT NULL` + `CHECK ((retrieval_mode = 'hybrid') = (embedding_model IS NOT NULL))`; adds `surface`, `librarian_turn_id REFERENCES librarian_turns(id) ON DELETE CASCADE`, `space_discussion_turn_id REFERENCES space_discussion_turns(id) ON DELETE CASCADE`, `scratch_message_id text`, `scratch_turn_seq int`, `retrieval_mode`, `rendered_chars`, `scope_counts`, `dismissed_refs`; adds turn and Scratch-message deduplication indexes. Brain 0016 enforces run deduplication (`NULLS NOT DISTINCT` / partial unique per surface) + lookup indexes.<br>2. **`human_direct` provenance**: widens `brain_record_revisions_provenance_check`, `brain_record_revisions_content_bounds`, and `brain_legacy_revision_write()` (`old_provenance IN ('submitted','human_direct')`).<br>3. **`brain_direct_write_deliveries`**: immutable idempotency table (`id`, `project_id`, `company_id`, `principal_key`, `delivery_key`, `request_digest`, `record_id`, `revision`, `received_at`, unique per owner+principal+delivery_key).<br>4. **`brain_freshness_overrides`**: immutable append-only ledger (`id`, `override_sequence bigint GENERATED ALWAYS AS IDENTITY UNIQUE`, `record_id`, `record_revision`, `state IN ('stale','current')`, `reason`, `actor jsonb`, `idempotency_key`, `request_digest`, `recorded_at`, FK `(record_id, record_revision) → brain_record_revisions`, immutability trigger). |
| Main Drizzle | `0442_scratch_ambient_sources.sql` | Scratch keeps the sender of each queued message and the source witnesses required to read the resulting conversation. |
| Brain SQL | `0016_snapshot_history_and_edit_reason.sql` | Preserve historical snapshots sharing a delivery key. Retain the reason supplied on a direct edit. |
| Brain SQL | `0017_snapshot_dispatches.sql` | `brain_snapshot_dispatches` records which snapshot a prompt dispatch used. Historical evidence without a recorded dispatch stays unanchored. |
| Canonical SQL Mirror | `web/lib/db/canonical/*.sql` | Mandatory regeneration via `pnpm --filter maister-web db:canonical-sql` after every migration touching SQL functions/triggers (enforced by `web/lib/db/__tests__/canonical-sql.integration.test.ts`). |

### B. Strict `CB*` OpenAPI Parity & Cursor v2 Contract
`scripts/validate-contracts.mjs:802-806` enforces `isDeepStrictEqual` on all 60 `CB*` schemas (`additionalProperties: false`) between `docs/api/web.openapi.yaml` and `docs/api/external/operations.openapi.yaml`:
1. **`CBKnowledgePage`** (both specs + `KnowledgePage`): add optional `retrievalMode: { type: string, enum: ["hybrid", "lexical-only"] }`.
2. **`CBKnowledgeSummary`** (both specs + `.strict()` `knowledgeSummarySchema`): add optional `snippet: { type: array, items: { type: object, required: [text, match], additionalProperties: false, properties: { text: { type: string }, match: { type: boolean } } } }` (counted within the 131,072-byte response cap).
3. **`CBProposalDecision`** (both specs + `.strict()` `knowledgeProposalDecisionSchema` in `web/lib/brain/knowledge-write-types.ts` + `POST /api/v1/ext/knowledge/proposals/[proposalId]/decision` + regenerated `runtime/knowledge-tool-input.schema.json`): add optional `acceptAndConfirm: boolean`, `confirmWitnessIds: string[]`, `confirmReason: string`.
4. **`CBReceipt`** (both specs + `knowledgeProposalHttpReceipt()` in `web/lib/brain/knowledge-submit.ts`): add optional `confirmationId: string | null`, `confirmationStatus: { type: string, enum: ["confirmed", "revoked"], nullable: true }`.
5. **`CBKnowledgeProposal`** (`additionalProperties: false`): **UNTOUCHED** — expose `canAcceptAndConfirm` outside `proposal` alongside `canReview` in `web/lib/brain/knowledge-proposal-read.ts`.
6. **Ranked Keyset Cursor v2 (`web/lib/brain/knowledge-cursor.ts`)**:
   - `q === ""`: retains v1 cursor `(created_at DESC, id DESC)`.
   - `q !== ""`: uses new `version: 2` signed cursor `{ version: 2, scope, upper, scoreScaled, at, id }` where `scoreScaled` is exact integer `round(rrf_score * 1_000_000_000)::bigint` (zero float boundary drift), `knowledgeCursorScope` hashes `retrievalMode` + `embeddingModel` + `embeddingDimensions` alongside grants/filters (forcing clean `InvalidKeysetCursorError` on mid-pagination mode switch), and tie-breaks strictly on `(score_scaled DESC, created_at DESC, id DESC)` (preserving `IT-CBK-06` ordering for equal matches).

### C. Route Identifier Trust-Boundary Table
| Route | Identifiers & Trust Labels | Server-Side Invariant |
| --- | --- | --- |
| `POST /api/knowledge/records` | `auth-context`: `session.user.id`; `body-controlled`: `owner`, `kind`, `title`, `content`, `tags`, `basis?`, `idempotencyKey` | Reject any non-session/agent principal (`403 human_only_direct_authoring`). Derive singleton `companyId` server-side. Verify live `authorizeKnowledge` inside tx before write; write `source_restrictions = '[]'::jsonb`; map duplicate active `content_hash` (`23505`) to `409 CONFLICT`. |
| `PATCH /api/knowledge/[recordId]` | `url-param`: `recordId`; `auth-context`: `session.user.id`; `body-controlled`: `expectedRevision`, `title`, `content`, `tags`, `reason`, `idempotencyKey` | Derive `owner` strictly from `server-state` (`brain_items FOR UPDATE`), never from body. Reject agents (`403`). CAS on `current_revision === expectedRevision` (`409 stale_record_revision`). |
| `POST /api/knowledge/[recordId]/freshness` | `url-param`: `recordId`; `auth-context`: `session.user.id`; `body-controlled`: `state` (`stale`\|`current`), `expectedRevision`, `reason`, `idempotencyKey` | Derive `owner` from `server-state` (`brain_items FOR SHARE`). Verify live edit/review authority + `source_restrictions`; verify `current_revision === expectedRevision` (`409`); append to `brain_freshness_overrides` without bumping `current_revision`. |
| `POST /api/knowledge/proposals/[proposalId]/decision` & `/api/inbox/reviews/[kind]/[proposalId]/decision` & `/api/v1/ext/knowledge/proposals/[proposalId]/decision` | `url-param`: `proposalId`, `kind`; `auth-context`: `principal`; `body-controlled`: `decision`, `expectedRevision`, `acceptAndConfirm?`, `confirmWitnessIds?`, `confirmReason?`, `reason`, `idempotencyKey` | Derive `owner`, `targetRecordId`, and `supports` witnesses from `server-state` (`brain_proposals`). When `acceptAndConfirm: true`, require `decision === 'accept'` (`400`), human user (`403`), live `knowledge:review` AND `knowledge:confirm` (`403 confirm_authority_required`), and ≥1 available `supports` witness (`409 knowledge_evidence_unavailable`). Confirmation idempotency key is deterministic 64-char `confirm:${sha256(`${proposalId}:${idempotencyKey}`).slice(0, 56)}` (never overflows 128-char CHECK). |
| `GET /api/runs/[runId]/memory-context` | `url-param`: `runId`; `auth-context`: `session.user.id` | Derive `projectId`/`companyId` from `server-state` (`runs`). Enforce `assertRunKnowledgeDisclosure` + live `loadInjectedMemoryForViewer`; mask any revoked record/vault item. |
| `POST /api/brain/snapshots/[snapshotId]/feedback` | `url-param`: `snapshotId`; `auth-context`: `session.user.id`; `body-controlled`: `itemKey`, `action` (`dismiss`\|`useful`) | Derive owning run/turn/conversation from `server-state` (`brain_snapshots`), authorize caller on that owner, and verify `itemKey` is present in `snapshot.returned_items`. |
| `GET /api/knowledge/status` | `auth-context`: `session.user.id`; query: optional `projectId` | Return active `retrievalMode`, authorized counts, and `lastIndexedAt` strictly for owners caller currently holds `knowledge:read` on. |

### D. Surface-to-Snapshot Exact Join Keys & Verified File Paths
| Surface | Exact Join Key to `brain_snapshots` | Verified Server Read / API Seam | Verified UI Component |
| --- | --- | --- | --- |
| **Personal Librarian** | `brain_snapshots.librarian_turn_id` ↔ `librarian_messages.turn_id` (attach ONLY to `authorKind === "librarian"`; suppress if `options.masked === true`) | `web/lib/librarian/view.ts`, `web/lib/librarian/conversation.ts`, `web/app/api/librarian/conversation/route.ts`, `web/app/api/librarian/messages/route.ts` | `web/components/librarian/librarian-panel.tsx` |
| **Space Discussions** | `brain_snapshots.space_discussion_turn_id` ↔ `space_discussion_messages.turn_id` (attach ONLY to `role === "assistant"`; suppress if `restrictedOnBind && !isBindRestrictedOwner` or `restricted === true`) | `web/lib/spaces/conversations.ts`, `web/app/api/space-discussions/[discussionId]/route.ts`, `.../messages/route.ts` | `web/components/spaces/discussion-view.tsx` |
| **Scratch Runs** | `brain_snapshots.scratch_message_id` ↔ `run_messages.id` (and `scratch_turn_seq = userMessage.sequence`, since Scratch has no `scratch_turns` table) | `web/app/api/scratch-runs/[runId]/route.ts`, `web/lib/scratch-runs/dialog.ts`, `web/lib/scratch-runs/messages.ts` | `web/components/scratch/scratch-transcript.tsx`, `scratch-conversation.tsx` |
| **Flow & Agent Run Transcripts** | Flow and standalone project/company agents use the actual prompt dispatch key to join ambient and applied vault evidence to its originating prompt. `attemptId` identifies the Flow attempt. Explicit lookups and unanchored history remain in the Inspector. | `web/lib/runs/transcript-page.ts`, `web/lib/runs/run-transcript-projector.ts`, `web/app/api/runs/[runId]/transcript/route.ts` | `web/components/runs/node-transcript-panel.tsx`, `agent-run-transcript.tsx`, `run-transcript-panel.tsx` |
| **Run Inspector Summary** | Run-bound ambient snapshots, separately identified explicit lookups, and applied vault manifests | `web/app/(app)/runs/[runId]/layout.tsx`, `web/app/api/runs/[runId]/memory-context/route.ts` | `web/components/runs/run-inspector.tsx`, `web/components/runs/run-memory-summary.tsx` |

### E. ESLint Boundaries, Lock Ordering & Vault Vectorization
- **ESLint (`web/eslint.config.mjs:23-89`)**: Extend `librarianGovernedImports` allowlist ONLY for narrow read-only seams:
  - `retrieval.ts` → `["brain/ambient-context", "brain/hybrid-search"]`
  - `runtime.ts` → add `"brain/ambient-context"` alongside `"brain/knowledge-disclosure"`
  - `view.ts` & `conversation.ts` → `["brain/injected-memory-read"]`
  - Every Brain write module (`proposals`, `knowledge-proposals`, `knowledge-direct`, `retain`) remains strictly forbidden under `lib/librarian/**`.
- **Agent Vault Vectorization (KISS)**: `agent_memory_embeddings` PK `(vault_id, note_id, revision_id, model, dimensions, generation)` stays untouched; `embedding-sweep.ts` splits notes >8,000 chars via `splitForEmbedding`, embeds each segment, and stores the **L2-normalized mean vector** into the single revision row — full HNSW support (`ensureAgentMemoryEmbeddingIndex`), zero PK migration risk!
- **Space Librarian Company Knowledge (All 4 Gates Together)**:
  1. `0441` `space_discussion_turn_sources_kind_check` + `SPACE_DISCUSSION_SOURCE_KINDS` (`web/lib/spaces/types.ts:200`)
  2. `web/lib/spaces/visibility-refs.ts:47-51` (`projectId === null` company-grant branch)
  3. `web/lib/spaces/knowledge-disclosure.ts:65-100,138-142` (admit company records when `space.ambientCompanyKnowledgeEnabled` + live `company_grants`)
  4. `web/lib/brain/knowledge-records.ts:83-91` (allow company records under `spaceRead` when permitted)
- **`runs.knowledge_access` CHECK (`web/lib/db/schema.ts:2889-2890`)**: Always write via `recordKnowledgeDisclosure` (auto-bumping `schemaVersion` to `2` if `agent_vault_revision_v1` is present).

---

## Parallel Teamwork Execution Topology (Conflict-Free Waves)

Implementation can be parallelized cleanly with `/teamwork` (or parallel workers using isolated `share` workspaces) across **6 waves** with **strictly disjoint file ownership** inside every parallel wave:

```mermaid
flowchart TD
  W0["Wave 0 (Serial — Spec Lead): Tasks 1-3 (ADRs, Analytics, ERDs, OpenAPI, Screens)"] --> W1
  W1["Wave 1 (Serial — DB Lead): Tasks 4-5 (Migrations 0441, 0014, 0015 + schemas + db:canonical-sql + db:erd)"] --> W2A
  W1 --> W2B
  W2A["Wave 2 / Lane A (Retrieval & Indexing): Tasks 6-9"] --> W3C
  W2A --> W3D
  W2B["Wave 2 / Lane B (Governance & Direct Authoring APIs): Tasks 10-11"] --> W3E
  W3C["Wave 3 / Lane C (Flow/Scratch/Agent/Specialist Ambient + Deploy): Tasks 12-14"] --> W4F
  W3D["Wave 3 / Lane D (Personal & Space Librarian Ambient + ESLint): Task 15"] --> W4F
  W3E["Wave 3 / Lane E (Disclosure Read API + Theme/i18n + Shared UI Primitives): Tasks 16-17"] --> W4F
  W3E --> W4G
  W2B --> W4G
  W4F["Wave 4 / Lane F (5-Surface Disclosure Wiring): Task 18"] --> W5
  W4G["Wave 4 / Lane G (Unified Memory & Knowledge IA + Authoring/Verify UI): Tasks 19-20"] --> W5
  W5["Wave 5 (Serial — QA & Release Lead): Tasks 21-22 (E2E EN/RU Light/Dark + As-Built Docs + Renumber Audit + Full Gates)"]
```

| Wave | Lane | Owner Role | Tasks | Exclusive Write Footprint (Zero Overlap Inside Wave) |
| --- | --- | --- | --- | --- |
| **0** | Serial | Spec Architect | T1–T3 | `docs/decisions*`, `docs/system-analytics/*`, `docs/db/*.md`, `docs/api/*`, `docs/screens/*`, `docs/configuration.md`, `docs/error-taxonomy.md` |
| **1** | Serial | DB Engineer | T4–T5 | `web/lib/db/migrations/0441*`, `web/lib/db/brain-migrations/0014..0015*`, `web/lib/db/schema.ts`, `web/lib/brain/schema.ts`, `web/lib/db/canonical/*`, `docs/db/erd.dbml`, `web/lib/agent-memory-vault/indexes.ts` |
| **2** | **Lane A** | Retrieval & Indexing | T6–T9 | `web/lib/brain/{hybrid-search,recall,recall-ranker,knowledge-search,knowledge-cursor,ui-queries,reindex,indexer,embedding-index,settings}.ts`, `web/lib/agent-memory-vault/{search,embedding-profile,embedding-sweep}.ts` |
| **2** | **Lane B** | Governance & Authoring API | T10–T11 | `web/lib/brain/{knowledge-direct,knowledge-records,knowledge-proposals,knowledge-proposal-read,knowledge-write-types,knowledge-submit,knowledge-tool-contract}.ts`, `web/lib/queries/{inbox-review-actions,knowledge-memory-reviews}.ts`, `web/app/api/knowledge/**`, `web/app/api/v1/ext/knowledge/proposals/**`, `web/app/api/inbox/reviews/**`, `runtime/knowledge-tool-input.schema.json` |
| **3** | **Lane C** | Runs/Agents Ambient | T12–T14 | `web/lib/brain/{ambient-config,ambient-context,ambient,availability,guard,policy}.ts`, `web/app/api/projects/[slug]/settings/route.ts`, `web/lib/services/runs.ts`, `web/lib/flows/{graph/runner-graph,runner-agent}.ts`, `web/lib/scratch-runs/{service,launch}.ts`, `web/lib/agents/{launch,company-session-context,company-agent-launch,company-flow-session-context}.ts`, `.env.example`, `compose*.yml` |
| **3** | **Lane D** | Librarian & Spaces Ambient | T15 | `web/lib/librarian/{retrieval,composer,runtime}.ts`, `web/lib/spaces/{source-context,scoped-turns,knowledge-disclosure,visibility-refs,types}.ts`, `web/eslint.config.mjs` *(starts as soon as Lane C merges `ambient-context.ts` interface, or runs concurrently against the frozen Phase 0/T12 contract stub)* |
| **3** | **Lane E** | Disclosure API & UI Primitives | T16–T17 | `web/lib/brain/injected-memory-read.ts`, `web/app/api/runs/[runId]/memory-context/route.ts`, `web/app/api/brain/snapshots/[snapshotId]/feedback/route.ts`, `web/styles/globals.css`, `web/messages/{en,ru}.json`, `web/i18n/client-namespaces.ts`, `web/components/brain/{injected-memory-disclosure,brain-status-strip,direct-knowledge-editor}.tsx` |
| **4** | **Lane F** | 5-Surface Disclosure Wiring | T18 | `web/lib/librarian/{view,conversation}.ts`, `web/lib/spaces/conversations.ts`, `web/app/api/scratch-runs/[runId]/route.ts`, `web/lib/scratch-runs/dialog.ts`, `web/lib/runs/{transcript-page,run-transcript-projector}.ts`, `web/app/api/runs/[runId]/transcript/route.ts`, `web/app/(app)/runs/[runId]/layout.tsx`, `web/components/{librarian/librarian-panel,spaces/discussion-view,scratch/scratch-transcript,scratch/scratch-conversation,runs/node-transcript-panel,runs/agent-run-transcript,runs/run-transcript-panel,runs/run-inspector,runs/run-memory-summary}.tsx` |
| **4** | **Lane G** | Unified Knowledge UX | T19–T20 | `web/components/chrome/{left-rail-sections,left-rail-nav}.ts*`, `web/app/(app)/layout.tsx`, `web/components/brain/{knowledge-view,project-brain-panel,project-brain-actions,knowledge-proposal-form,knowledge-decision-controls}.tsx`, `web/components/inbox/{proposal-reviews,proposal-review-details}.tsx`, `web/app/(app)/knowledge/**`, `web/app/(app)/projects/[slug]/page.tsx` |
| **5** | Serial | QA & Release Lead | T21–T22 | `web/e2e/*`, `web/playwright*.config.ts`, final docs `(Implemented)` flip, `db:canonical-sql` / `db:erd` / `generate:knowledge-tool-schema` verification, pre-merge renumber audit, full CI gates |

> **Shared-seam coordination rule for Wave 2**: Lane A owns `enqueueKnowledgeItemEmbedJob(db, owner)` in `web/lib/brain/reindex.ts` (signature frozen in Phase 0: `(db: ReindexDb, owner: KnowledgeOwner) => Promise<void>`); Lane B calls that exact signature without editing `reindex.ts`. For Wave 3, land T12 (`ambient-context.ts`) as the first commit of Wave 3 so Lanes C, D, and E proceed in parallel with zero merge conflicts.

---

## Commit Plan
- **Commit 1** (Wave 0, T1–T3): `docs(brain): freeze Phase 0 ADRs (233-235), system analytics, ERDs, and OpenAPI/screen contracts`
- **Commit 2** (Wave 1, T4–T5): `feat(db): add multilingual FTS/trigram, ambient snapshot, direct authoring & freshness migrations (0441, 0014-0015)`
- **Commit 3** (Wave 2 Lane A, T6–T9): `feat(brain): implement universal multilingual hybrid RRF retrieval, dual-owner indexing & 28-case eval benchmark`
- **Commit 4** (Wave 2 Lane B, T10–T11): `feat(brain): add direct human authoring, non-destructive Mark Stale, and atomic Accept & Confirm APIs`
- **Commit 5** (Wave 3 Lanes C–D, T12–T15): `feat(brain): enable invisible-by-default ambient memory injection across all agent and librarian surfaces`
- **Commit 6** (Wave 3 Lane E, T16–T17): `feat(brain): add live-RBAC injected-memory read API, semantic memory tokens, and shared disclosure/editor primitives`
- **Commit 7** (Wave 4 Lanes F–G, T18–T20): `feat(ui): wire inline injected-memory disclosure across 5 surfaces and unify Memory & Knowledge UX`
- **Commit 8** (Wave 5, T21–T22): `test(e2e): add multilingual memory & disclosure E2E suite, finalize as-built docs, and verify all CI gates`

---

## Tasks

### Phase 0: SDD Architecture, Analytics, ERD & Contract Freeze *(Wave 0 — Serial)*
> Exit Gate: `pnpm validate:docs:all` and `pnpm validate:contracts` pass with 0 errors; every new expectation names its concrete enforcement mechanism and carries `(Designed)` tag.

- [x] **Task 1: Author ADRs 233, 234, and 235**
  - **Deliverable**: Create `docs/decisions/adr-236.md` (Universal Multilingual Hybrid Retrieval, Quantized Cursor v2, Lexical-Only Degradation & Dual-Owner Indexing), `docs/decisions/adr-234.md` (Invisible-by-Default Ambient Memory Injection, ADR-213 Relevance/Intent Guard & Live-RBAC Collapsible Inline Disclosure), and `docs/decisions/adr-235.md` (Two-Track Human Authoring `human_direct`, Append-Only `brain_freshness_overrides`, Atomic Accept & Confirm, and Unified Memory & Knowledge UX); add stubs + index rows in `docs/decisions.md` per `docs/CLAUDE.md` R4.
  - **Acceptance Criteria**: All three ADRs specify concrete enforcement points (DB CHECK/trigger, SQL CTE, route guard, test), document accepted residual crash windows, and pass `pnpm validate:docs:all` stub↔record bijection & anchor checks.
  - **Logging**: N/A (docs-only).
  - **Files**: `docs/decisions.md`, `docs/decisions/adr-236.md`, `docs/decisions/adr-234.md`, `docs/decisions/adr-235.md`.

- [x] **Task 2: Freeze system-analytics & database ERD specifications** (depends on 1)
  - **Deliverable**:
    - Update `docs/system-analytics/project-brain.md`, `company-brain.md`, `company-brain-evidence.md`, `librarian-memory.md`, `agent-memory.md`, and Space discussion analytics doc with `(Designed)` tags, full state/action matrices, refusal tables, ADR-213 interaction rules, and reconcile the stale prose in `company-brain.md` claiming Personal Librarian excludes `knowledge_*` tools.
    - Update BOTH ERD layers: `docs/database-schema.md` AND per-domain Mermaid ERDs in `docs/db/{brain,company-brain,librarian,agents}-domain.md` covering `0441`, `0014`, `0015` (`tsv_multi`, `pg_trgm`, `brain_index_jobs.company_id`, `brain_snapshots` surface/anchors, `brain_direct_write_deliveries`, `brain_freshness_overrides`, `agent_memory_note_index.body_snippet`).
  - **Acceptance Criteria**: Every Expectation bullet names its enforcement mechanism; zero prose-vs-table contradictions; `pnpm validate:docs:all` passes Mermaid & link checks.
  - **Logging**: N/A (docs-only).
  - **Files**: `docs/system-analytics/{project-brain,company-brain,company-brain-evidence,librarian-memory,agent-memory}.md`, `docs/database-schema.md`, `docs/db/{brain,company-brain,librarian,agents}-domain.md`.

- [x] **Task 3: Freeze OpenAPI (`CB*` parity), Screen, Config & Error Taxonomy contracts** (depends on 1, 2)
  - **Deliverable**:
    - Update `docs/api/web.openapi.yaml` and `docs/api/external/operations.openapi.yaml` keeping byte-for-byte `isDeepStrictEqual` parity on `CBKnowledgePage` (`retrievalMode`), `CBKnowledgeSummary` (`snippet`), `CBProposalDecision` (`acceptAndConfirm`, `confirmWitnessIds`, `confirmReason`), and `CBReceipt` (`confirmationId`, `confirmationStatus`), plus new Session routes (`POST /api/knowledge/records`, `PATCH /api/knowledge/{recordId}`, `POST /api/knowledge/{recordId}/freshness`, `GET /api/knowledge/status`, `GET /api/runs/{runId}/memory-context`, `POST /api/brain/snapshots/{snapshotId}/feedback`).
    - Update `docs/api/company-brain-examples.yaml`, `docs/configuration.md` (`MAISTER_AMBIENT_MEMORY_MAX_CHARS`, `MAISTER_AMBIENT_MEMORY_TIMEOUT_MS`, `MAISTER_AGENT_MEMORY_VECTOR_ENABLED` auto default), `docs/error-taxonomy.md` (`human_only_direct_authoring`, `confirm_authority_required`, `stale_record_revision`, lexical-only fallback semantics), and screen docs (`docs/screens/company-brain.md`, `docs/screens/projects/project-brain.md`, `docs/screens/chrome/librarian-panel.md`, run transcript/inspector screen doc).
  - **Acceptance Criteria**: `pnpm validate:docs:all` and `pnpm validate:contracts` pass with 0 errors and full `CB*` schema parity.
  - **Logging**: N/A (docs-only).
  - **Files**: `docs/api/web.openapi.yaml`, `docs/api/external/operations.openapi.yaml`, `docs/api/company-brain-examples.yaml`, `docs/configuration.md`, `docs/error-taxonomy.md`, `docs/screens/company-brain.md`, `docs/screens/projects/project-brain.md`, `docs/screens/chrome/librarian-panel.md`.
<!-- Commit checkpoint 1: Wave 0 (Tasks 1-3) -->

---

### Phase 1: Dual-Lineage Schema, Indexes & Canonical SQL Spine *(Wave 1 — Serial)*
> Exit Gate: Empty + populated upgrade migrations pass; `drizzle-kit generate` reports `"No schema changes"`; `db:erd --check` and `canonical-sql.integration.test.ts` pass; unit + Phase 1 integration green.

- [x] **Task 4: Main Drizzle migration `0441` + `agent_memory_note_index` snippet writer (TDD)** (depends on 2, 3)
  - **Spec Ref**: ADR-236, ADR-234, SDD Contract Table A.
  - **RED** (Vitest `integration` — `web/lib/db/__tests__/ambient-memory-defaults-migration.integration.test.ts`):
    - Write failing populated-upgrade test seeding `platform_runtime_settings`, `projects`, `spaces`, `agent_memory_note_index` + `agent_memory_revision_payloads`, `librarian_memory_item_revisions`, and `space_discussion_turn_sources`, then applying `0441` and asserting: defaults (`ambient_memory_enabled = true`, `projects.ambient_memory_enabled IS NULL`, `spaces.ambient_company_knowledge_enabled = true`), `agent_memory_note_index.body_snippet` backfilled from `agent_memory_revision_payloads`, `maister_build_multilingual_tsv` works standalone WITHOUT Brain migrations, GIN FTS/trigram indexes exist, and `'company_knowledge'` is admitted by `space_discussion_turn_sources_kind_check`.
  - **GREEN**:
    - Update `web/lib/db/schema.ts`, generate/author `web/lib/db/migrations/0441_ambient_memory_defaults.sql` + `_journal.json` + `meta/0441_snapshot.json`, update `web/lib/agent-memory-vault/indexes.ts:70` to populate `body_snippet = content.slice(0, 4000)` on index write, regenerate `docs/db/erd.dbml` (`pnpm --filter maister-web db:erd`) and `web/lib/db/canonical/` (`pnpm --filter maister-web db:canonical-sql`).
  - **REFACTOR**: Confirm `drizzle-kit generate` reports `"No schema changes"`, run `canonical-sql.integration.test.ts`, keep SQL helper pure & IMMUTABLE (KISS/DRY).
  - **Acceptance Criteria**: Populated upgrade test, `db:erd --check`, and `canonical-sql.integration.test.ts` all pass; `indexes.ts` unit/integration tests pass.
  - **Logging**: Migration runner logs `0441_ambient_memory_defaults` at INFO; `[AgentMemoryIndexes.upsert]` logs DEBUG `{ vaultId, noteId, snippetChars }`.
  - **Files**: `web/lib/db/schema.ts`, `web/lib/db/migrations/0441_ambient_memory_defaults.sql`, `web/lib/db/migrations/meta/_journal.json`, `web/lib/db/migrations/meta/0441_snapshot.json`, `web/lib/agent-memory-vault/indexes.ts`, `web/lib/db/canonical/*`, `docs/db/erd.dbml`, `web/lib/db/__tests__/ambient-memory-defaults-migration.integration.test.ts`.

- [x] **Task 5: Brain migrations `0014` & `0015` + `web/lib/brain/schema.ts` + canonical SQL sync (TDD)** (depends on 4)
  - **Spec Ref**: ADR-236, ADR-234, ADR-235, SDD Contract Table A.
  - **RED** (Vitest `integration` — `web/lib/brain/__tests__/multilingual-migrations.integration.test.ts`):
    - Write failing populated-upgrade test seeding pre-`0014` RU/EN/mixed/code `brain_items` (project + company), `brain_chunks`, `brain_record_revisions`, `brain_confirmations`, `brain_snapshots`, then applying `0014` + `0015` and asserting:
      1. `tsv_multi`, `trgm_title`, `trgm_body` generated accurately on both `brain_items` and `brain_chunks` without tripping `brain_items_revision_consistent`.
      2. `brain_index_jobs` accepts company item job (`company_id` set, `project_id` & `source_id` null), rejects company `source_id` (`brain_source_owner_check`), rejects dual-null/dual-set owners.
      3. `brain_snapshots` accepts Personal Librarian (`librarian_turn_id`, null project/company), Space Librarian (`space_discussion_turn_id`), project-less Scratch (`run_id` + `scratch_message_id`), company specialist (`company_id`), AND lexical-only (`retrieval_mode='lexical-only', embedding_model IS NULL`); rejects `retrieval_mode='hybrid'` with null `embedding_model`, rejects both project+company set, enforces dedup uniqueness, cascades on turn delete.
      4. `brain_record_revisions` accepts `provenance='human_direct'` with content bounds and blocks legacy overwrites via `brain_legacy_revision_write()`.
      5. `brain_direct_write_deliveries` and `brain_freshness_overrides` enforce uniqueness and immutability triggers (UPDATE/DELETE rejected).
  - **GREEN**:
    - Author `web/lib/db/brain-migrations/0014_multilingual_hybrid_search.sql` & `0015_ambient_snapshots_and_direct_authoring.sql`, update `web/lib/db/brain-migrations/meta/_journal.json`, sync `web/lib/brain/schema.ts`, regenerate `web/lib/db/canonical/` via `pnpm --filter maister-web db:canonical-sql`.
  - **REFACTOR**: Verify zero trigger redundancy, verify `company-records.integration.test.ts` & `foundation.integration.test.ts` & `canonical-sql.integration.test.ts` stay 100% green.
  - **Acceptance Criteria**: All new migration invariants + existing Brain schema tests + canonical SQL test pass.
  - **Logging**: `[BrainMigrate]` logs applied migrations count/tags at INFO and errors at ERROR.
  - **Files**: `web/lib/db/brain-migrations/0014_multilingual_hybrid_search.sql`, `web/lib/db/brain-migrations/0015_ambient_snapshots_and_direct_authoring.sql`, `web/lib/db/brain-migrations/meta/_journal.json`, `web/lib/brain/schema.ts`, `web/lib/db/canonical/*`, `web/lib/brain/__tests__/multilingual-migrations.integration.test.ts`.
<!-- Commit checkpoint 2: Wave 1 (Tasks 4-5) -->

---

### Phase 2: Universal Multilingual Hybrid Retrieval & Dual-Owner Indexing *(Wave 2 — Lane A)*
> Parallelism: Runs concurrently with Phase 4 (Lane B). Exit Gate: Shared hybrid engine live across all 4 substrates; 28-case multilingual `recall@5` & security negative benchmark green in hybrid + lexical-only modes; scheduler wiring-seam test green.

- [x] **Task 6: Dual-owner background indexing, stale-hash re-embed & Agent Vault vector parity (TDD)** (depends on 5)
  - **Spec Ref**: ADR-236, SDD Contract Table E.
  - **RED** (Vitest `integration` — `web/lib/brain/__tests__/dual-owner-indexing.integration.test.ts`):
    - Write failing tests driving real `runSchedulerTick({ jobKind: "system_sweep" })`:
      1. Company `brain_items` published → `enqueueKnowledgeItemEmbedJob` → sweep embeds company item into `brain_embeddings`.
      2. Project `brain_items` corrected (new `content_hash`) → sweep deletes stale-hash vector and writes fresh vector for `(item_id, model, dimensions, new content_hash)`.
      3. Lexical-only mode (no embedding config) → `processSourceIndexJob` still chunks repo files into `brain_chunks` (updating `tsv_multi`/trigrams) and completes without throwing.
      4. Poison `CONFIG` item marks job `failed` with structured error without blocking other project/company jobs; transient `EMBEDDING_UNAVAILABLE` backs off via `next_attempt_at`.
      5. Agent Vault embeddings auto-enable when Brain schema + embeddings are configured (disabled only when `MAISTER_AGENT_MEMORY_VECTOR_ENABLED=0`), create partial HNSW expression index on `agent_memory_embeddings`, and mean-pool + L2-normalize >8,000-char notes into the single revision PK row.
  - **GREEN**:
    - Update `web/lib/brain/reindex.ts` (export `enqueueKnowledgeItemEmbedJob(db, owner)`, dual-owner `LEFT JOIN projects` + company lane, stale `content_hash` delete+re-embed, backoff + keyset cursor), `web/lib/brain/indexer.ts` (lexical-only source chunking when embeddings unconfigured), `web/lib/brain/embedding-index.ts` (`ensureAgentMemoryEmbeddingIndex`), `web/lib/brain/settings.ts` (`insertReconcileJobs` includes company lane), `web/lib/agent-memory-vault/embedding-profile.ts` (auto-enable unless `'0'`), `web/lib/agent-memory-vault/embedding-sweep.ts` (mean-pool + L2-normalize `splitForEmbedding` segments + HNSW index call).
  - **REFACTOR**: Extract pure `averageAndNormalizeVectors(vectors: number[][]): number[]` helper (SRP/KISS) with unit test; verify `indexer.integration.test.ts` and `reindex.integration.test.ts` remain green.
  - **Acceptance Criteria**: Real scheduler tick embeds project + company + stale-hash + vault items; lexical-only source chunking works; HNSW index exists on `agent_memory_embeddings`.
  - **Logging**: `[BrainReindex.runSweep]` DEBUG `{ projectJobs, companyJobs, mode }`, INFO `{ jobId, ownerKind, embeddedCount, skippedCount, durationMs }`, WARN backoff `{ jobId, attempts, nextAttemptAt }`, ERROR poison `{ jobId, itemId, code }`; `[AgentMemoryEmbeddingSweep]` INFO HNSW creation & batch settled. Never log API keys or raw content.
  - **Files**: `web/lib/brain/reindex.ts`, `web/lib/brain/indexer.ts`, `web/lib/brain/embedding-index.ts`, `web/lib/brain/settings.ts`, `web/lib/agent-memory-vault/embedding-profile.ts`, `web/lib/agent-memory-vault/embedding-sweep.ts`, `web/lib/brain/__tests__/dual-owner-indexing.integration.test.ts`.

- [x] **Task 7: Shared multilingual hybrid retrieval core (`web/lib/brain/hybrid-search.ts`) (TDD)** (depends on 5)
  - **Spec Ref**: ADR-236.
  - **RED** (Vitest `unit` — `web/lib/brain/__tests__/hybrid-search.test.ts`):
    - Write failing unit tests for:
      1. `normalizeSearchQuery`: NFC normalization, `camelCase`/`snake_case`/path token expansion preserving exact symbol, mixed RU+EN+code queries, 2000-char bound.
      2. `buildMultilingualTsQuerySql`: safe handling of unbalanced quotes, boolean operators, punctuation, empty/whitespace queries.
      3. `fuseRrfRankings`: exact weighted RRF (`k=60`, `hybrid-rrf-v2`), `scoreScaled` `bigint` quantization (deterministic boundary ordering), tie-breaking on `(createdAt DESC, id DESC)`, graceful 2-leg fusion when vector leg is absent.
      4. `tryEmbedQueryWithFallback`: returns `{ mode: "lexical-only", vector: null }` on missing config, timeout, or 503 outage (never throws), honors short circuit-breaker TTL, recovers after TTL.
      5. `buildSafeHighlightSnippet`: produces bounded `Array<{ text, match }>` tokens without HTML injection, falls back to trigram/substring window when FTS has no token hit (CJK/typo).
  - **GREEN**: Implement `web/lib/brain/hybrid-search.ts` (`"server-only"`).
  - **REFACTOR**: Enforce clean pure-logic vs DB-adapter split (SOLID DIP) so RRF/normalization/snippet logic is 100% unit-testable without Postgres.
  - **Acceptance Criteria**: All unit tests green; zero `any`; pure helpers reusable across all 4 retrieval callers.
  - **Logging**: `[HybridSearch.normalize]` DEBUG `{ len, scripts, tokenCount }`; `[HybridSearch.embedFallback]` INFO on entering `lexical-only` degraded mode `{ reason }`, WARN on transient error `{ code, durationMs }`; `[HybridSearch.fuse]` DEBUG `{ vectorCount, ftsCount, trigramCount, fusedCount, mode, durationMs }`.
  - **Files**: `web/lib/brain/hybrid-search.ts`, `web/lib/brain/__tests__/hybrid-search.test.ts`.

- [x] **Task 8: Wire shared hybrid retrieval & Cursor v2 across Project Brain, Company Brain, UI & Agent Vault (TDD)** (depends on 6, 7)
  - **Spec Ref**: ADR-236, SDD Contract Table B.
  - **RED** (Vitest `integration` — `web/lib/brain/__tests__/hybrid-wiring.integration.test.ts`):
    - Write failing integration tests verifying:
      1. `recall()` degrades transparently to `lexical-only` when embeddings are unconfigured or fail, and ranks RU/EN/code hits across owned + indexed tiers with pre-LIMIT project/expiry/visibility filters.
      2. `searchKnowledge()` replaces `strpos` with hybrid RRF (vector + FTS + trigram), returns `retrievalMode` + safe `snippet`, enforces `knowledgeReadPolicyCte` + `sourceDependencyPolicy` BEFORE `LIMIT`, excludes `expires_at <= now()`, evaluates `conflict === "resolved"` accurately, uses quantized v2 ranked keyset cursor (page 1 → page 2 with zero dup/skip; invalidates cursor with `InvalidKeysetCursorError` on mid-pagination `hybrid`↔`lexical-only` switch), and preserves `IT-CBK-06` equal-score tie-breaking.
      3. `loadProjectBrainPanelData` (`ui-queries.ts`) uses hybrid search with snippets, returns recent/top items when `query === ""`, and `loadBrainHealthStatus` reports accurate `retrievalMode`, counts, and `lastIndexedAt`.
      4. `searchMemory` (`agent-memory-vault/search.ts`) defaults to hybrid RRF with automatic lexical-only fallback and trigram matching on `body_snippet`, preserving revision disclosure capture.
  - **GREEN**:
    - Update `web/lib/brain/recall.ts`, `web/lib/brain/recall-ranker.ts`, `web/lib/brain/knowledge-cursor.ts` (v2 cursor + `retrievalMode`/model in `knowledgeCursorScope`), `web/lib/brain/knowledge-search.ts`, `web/lib/brain/ui-queries.ts`, and `web/lib/agent-memory-vault/search.ts`.
    - Migrate `web/lib/brain/__tests__/recall.integration.test.ts` (unconfigured-embedding case now verifies `lexical-only` fallback instead of throwing `CONFIG`).
  - **REFACTOR**: Remove dead `strpos` and `'english'`-only rank SQL (DRY/KISS); verify `knowledge.integration.test.ts` (incl. `IT-CBK-06` & Ajv `CBKnowledgePage`), `ui-queries.integration.test.ts`, and `knowledge-query-planning.integration.test.ts` pass.
  - **Acceptance Criteria**: All 4 search callers share `hybrid-search.ts`; zero `strpos` or hardcoded `'english'` FTS remains; cursor v2 + `IT-CBK-06` green.
  - **Logging**: `[BrainRecall.recall]`, `[KnowledgeSearch.search]`, `[AgentVaultSearch.search]` DEBUG `{ ownerKind, hasQuery, limit, retrievalMode, durationMs }`, WARN on fallback, ERROR on SQL failures. Never log content or secrets.
  - **Files**: `web/lib/brain/recall.ts`, `web/lib/brain/recall-ranker.ts`, `web/lib/brain/knowledge-cursor.ts`, `web/lib/brain/knowledge-search.ts`, `web/lib/brain/ui-queries.ts`, `web/lib/agent-memory-vault/search.ts`, `web/lib/brain/__tests__/hybrid-wiring.integration.test.ts`, `web/lib/brain/__tests__/recall.integration.test.ts`.

- [x] **Task 9: Deterministic 28-case multilingual retrieval quality & security benchmark** (depends on 8)
  - **Spec Ref**: ADR-236.
  - **RED → GREEN** (Vitest `integration` — `web/lib/brain/__tests__/multilingual-hybrid-eval.integration.test.ts`):
    - Deterministic topic-clustered fixture corpus + synthetic embedding provider (zero network, 100% CI-reproducible) spanning Project Brain items, indexed chunks, Company Brain records, and Agent Vault notes.
    - **28 test cases**, with one target each, measuring aggregate `recall@5 >= 0.85` (hybrid) AND `recall@5 >= 0.75` (lexical-only fallback):
      - 7 pure Russian inflection/morphology cases
      - 6 pure English prose & semantic cases
      - 7 mixed RU+EN+code identifier cases (`camelCase`, `snake_case`, file paths, error codes)
      - 4 typo/fuzzy cases (RU + EN)
      - 4 non-Latin/CJK/unsegmented-script cases (verified via `pg_trgm` + `simple`)
    - **Strict security negative matrix (tested in BOTH `hybrid` and `lexical-only` modes)**: cross-project isolation, missing `company_grants`, `visibility='restricted'` without `brain_record_grants`, revoked transitive `source_restrictions` (asserting pre-LIMIT filtering still fills requested `limit` with authorized rows), expired `expires_at`, and simulated provider 503/timeout fallback.
  - **REFACTOR**: Calibrate RRF weights / trigram thresholds ONLY if benchmark exposes genuine ranking weakness, keeping constants centralized in `hybrid-search.ts`.
  - **Acceptance Criteria**: All 28 cases run in every mode. Hybrid retrieval must return at least 24/28 targets in the top five (aggregate recall ≥0.85), including all six English semantic probes. Lexical retrieval with embeddings unconfigured and with provider HTTP 503 must each return at least 21/28 (≥0.75), including at least 21 of the 22 lexical-targeted probes. Lexical hits on the six semantic probes are optional. The independent authorization cases must all pass.
  - **Logging**: Benchmark logs per-category `recall@5` summary table at INFO.
  - **Files**: `web/lib/brain/__tests__/multilingual-hybrid-eval.integration.test.ts`.
<!-- Commit checkpoint 3: Wave 2 Lane A (Tasks 6-9) -->

---

### Phase 4 (Wave 2 — Lane B): Direct Human Authoring, Mark Stale & Atomic Accept & Confirm *(Parallel with Lane A)*
> Parallelism: Runs concurrently with Phase 2 (Lane A) once Wave 1 lands. Exit Gate: Direct human authoring, non-destructive Mark Stale, atomic Accept & Confirm, strict `CB*` contract validation, and agent refusals all green.

- [x] **Task 10: Direct human create/edit (`human_direct`) & non-destructive Mark Stale (`brain_freshness_overrides`) (TDD)** (depends on 5)
  - **Spec Ref**: ADR-235, SDD Contract Tables A, B, C.
  - **RED** (Vitest `integration` — `web/lib/brain/__tests__/direct-authoring.integration.test.ts`):
    - Write failing tests for:
      1. Authorized project member creates & edits project note directly (`POST /api/knowledge/records`, `PATCH /api/knowledge/[recordId]`): writes `provenance='human_direct'`, `source_restrictions='[]'::jsonb`, readable by `getKnowledgeRecord()` without `CONFIG` crash, immediately searchable; editing resets confirmation on new revision.
      2. Authorized company editor (live `company_grants` with `knowledge:propose` + `knowledge:review`) creates/edits company record; global admin WITHOUT explicit company grants is refused `403`.
      3. Negative security: agent/machine token refused `403 human_only_direct_authoring`; project `member` (non-admin) refused direct create of operational `procedure`; concurrent edit loses CAS (`409 stale_record_revision`); duplicate active `content_hash` returns `409 CONFLICT` (never `500`); same `idempotencyKey`+same payload replays cleanly via `brain_direct_write_deliveries`, while changed payload returns `409 idempotency_payload_mismatch`.
      4. Non-destructive **Mark stale / current** (`POST /api/knowledge/[recordId]/freshness`): appends to `brain_freshness_overrides` without bumping `current_revision` → `getKnowledgeRecord()` and `searchKnowledge({ freshness: "stale" })` reflect `stale` while **preserving `Verified` confirmation, `brain_revision_evidence`, and `brain_edges` conflicts**! Stale `expectedRevision` returns `409`.
  - **GREEN**:
    - Create `web/lib/brain/knowledge-direct.ts` (`createDirectKnowledgeRecord`, `updateDirectKnowledgeRecord`, `updateKnowledgeFreshness`, calling `enqueueKnowledgeItemEmbedJob` post-commit).
    - Update `web/lib/brain/knowledge-records.ts` (admit `"human_direct"` in `retainedLimitations` at line 388; overlay latest `brain_freshness_overrides` onto `freshness.state` in `readKnowledgeRecord`), `web/lib/brain/knowledge-read-types.ts` (add optional `snippet` to `knowledgeSummarySchema`), and `web/lib/brain/knowledge-search.ts` freshness filter (read latest `brain_freshness_overrides` coalesced over `r.freshness->>'state'` — coordinate cleanly at Wave 2 merge if Lane A edits `knowledge-search.ts`).
    - Add thin Route Handlers: `web/app/api/knowledge/records/route.ts`, `web/app/api/knowledge/[recordId]/route.ts` (`PATCH`), `web/app/api/knowledge/[recordId]/freshness/route.ts`, `web/app/api/knowledge/status/route.ts`.
  - **REFACTOR**: Share canonical revision-write helper between `knowledge-direct.ts` and `knowledge-proposals.ts` (DRY); verify zero business logic in route handlers.
  - **Acceptance Criteria**: All direct-authoring, idempotency, CAS, non-destructive Mark Stale, and security-refusal tests pass.
  - **Logging**: `[KnowledgeDirect.create|update|freshness]` DEBUG `{ userId, ownerKind, recordId, expectedRevision, kind }`, INFO `{ recordId, revision, provenance }`, WARN on CAS/authz refusal `{ reason }`, ERROR on failure.
  - **Files**: `web/lib/brain/knowledge-direct.ts`, `web/lib/brain/knowledge-records.ts`, `web/lib/brain/knowledge-read-types.ts`, `web/app/api/knowledge/records/route.ts`, `web/app/api/knowledge/[recordId]/route.ts`, `web/app/api/knowledge/[recordId]/freshness/route.ts`, `web/app/api/knowledge/status/route.ts`, `web/lib/brain/__tests__/direct-authoring.integration.test.ts`.

- [x] **Task 11: Atomic "Accept & Confirm" across Session, Inbox & External/MCP contracts (TDD)** (depends on 5)
  - **Spec Ref**: ADR-235, SDD Contract Tables B, C.
  - **RED** (Vitest `integration` — `web/lib/brain/__tests__/atomic-accept-confirm.integration.test.ts`):
    - Write failing tests for:
      1. Human reviewer with BOTH live `knowledge:review` + `knowledge:confirm` calls `POST /api/knowledge/proposals/[id]/decision` (and `/api/inbox/reviews/knowledge/[id]/decision`) with `acceptAndConfirm: true` → in ONE transaction publishes revision, writes separate `brain_record_changes` AND `brain_confirmations` rows (with monotonic `decision_sequence` & `policy_snapshot`), emits both `published` & `confirmed` `domain_events`, and returns `CBReceipt` (`confirmationId`, `confirmationStatus: "confirmed"`) passing Ajv contract validation.
      2. Atomic rollback: missing/unavailable `supports` witness rolls back ENTIRE tx (proposal stays `pending`, zero orphan `brain_items`/`brain_record_revisions` written).
      3. Authority boundaries: reviewer lacking `knowledge:confirm` gets `403 confirm_authority_required` (proposal stays `pending`); `decision: "reject"` + `acceptAndConfirm: true` returns `400 CONFIG`; agent principal attempting `confirm` or `acceptAndConfirm` on its own or unauthorized class is strictly refused `403 UNAUTHORIZED` (while solo human owner retains `IT-CBK-05` ability).
      4. Long 128-char `idempotencyKey` succeeds without `brain_confirmations_idempotency_key_check` overflow (`64`-char derived key); idempotent replay returns same `CBReceipt`; flipping `acceptAndConfirm` under same `idempotencyKey` returns `409 idempotency_payload_mismatch`.
      5. `inspectKnowledgeProposal` returns `canAcceptAndConfirm` outside `proposal` (keeping `CBKnowledgeProposal` closed).
  - **GREEN**:
    - Update `web/lib/brain/knowledge-write-types.ts`, `web/lib/brain/knowledge-submit.ts` (`knowledgeProposalHttpReceipt`), `web/lib/brain/knowledge-proposals.ts` (extract transactional `confirmKnowledgeRecordInTransaction`, wire `acceptAndConfirm`, call `enqueueKnowledgeItemEmbedJob` post-commit), `web/lib/brain/knowledge-proposal-read.ts` (`canAcceptAndConfirm` beside `canReview`), `web/lib/brain/knowledge-tool-contract.ts` + regenerate `runtime/knowledge-tool-input.schema.json`, `web/lib/queries/inbox-review-actions.ts`, `web/lib/queries/knowledge-memory-reviews.ts`, `web/app/api/knowledge/proposals/[proposalId]/decision/route.ts`, `web/app/api/v1/ext/knowledge/proposals/[proposalId]/decision/route.ts`, `web/app/api/inbox/reviews/[kind]/[proposalId]/decision/route.ts`.
  - **REFACTOR**: Eliminate duplicated confirmation logic between standalone `confirmKnowledgeRecord` and transactional `acceptAndConfirm` (DRY); run `pnpm --filter maister-web validate:knowledge-tool-schema` and `pnpm validate:contracts`.
  - **Acceptance Criteria**: All atomic rollback, concurrency, 128-char key, `IT-CBK-05`, Ajv `CBReceipt`, and `validate:contracts` checks pass.
  - **Logging**: `[KnowledgeProposals.review]` DEBUG `{ proposalId, decision, acceptAndConfirm, expectedRevision }`, INFO `{ proposalId, publishedRecordId, publishedRecordRevision, confirmationId, decisionSequence }`, WARN on rollback/refusal.
  - **Files**: `web/lib/brain/knowledge-write-types.ts`, `web/lib/brain/knowledge-submit.ts`, `web/lib/brain/knowledge-proposals.ts`, `web/lib/brain/knowledge-proposal-read.ts`, `web/lib/brain/knowledge-tool-contract.ts`, `runtime/knowledge-tool-input.schema.json`, `web/lib/queries/inbox-review-actions.ts`, `web/lib/queries/knowledge-memory-reviews.ts`, `web/app/api/knowledge/proposals/[proposalId]/decision/route.ts`, `web/app/api/v1/ext/knowledge/proposals/[proposalId]/decision/route.ts`, `web/app/api/inbox/reviews/[kind]/[proposalId]/decision/route.ts`, `web/lib/brain/__tests__/atomic-accept-confirm.integration.test.ts`.
<!-- Commit checkpoint 4: Wave 2 Lane B (Tasks 10-11) -->

---

### Phase 3: Invisible-by-Default Ambient Context Injection *(Wave 3 — Lanes C & D)*
> Exit Gate: All 4 agent classes inject bounded, deduplicated, provenance-tracked ambient memory out of the box with zero manual switches, strict RBAC/source-disclosure preservation, persisted `brain_snapshots`, deployment wiring complete, and all migrated + new integration tests green.

- [x] **Task 12: Inheritance defaults, lexical-first Brain activation, shared `AmbientMemoryBundle` assembler & deployment wiring (TDD)** *(Wave 3 — Lane C, prerequisite for T13–T15)* (depends on 8)
  - **Spec Ref**: ADR-234, SDD Deployment Touchpoints.
  - **RED** (Vitest `unit` + `integration` — `web/lib/brain/__tests__/ambient-context.integration.test.ts` & migrated `availability.test.ts` + `brain-enable-gate.integration.test.ts`):
    - Write failing tests for:
      1. `resolveAmbientMemoryEnabled` inheritance (`platform=true` default ON; `project=false` overrides platform ON; `runOverride=false` opts out; `platform=false` kill switch disables all).
      2. Lexical-first enablement: `PATCH /api/projects/[slug]/settings { brainEnabled: true }` succeeds when `brainSchemaApplied` even if embeddings & `distillModel` are unconfigured (migrating `brain-enable-gate.integration.test.ts:236-259`); `canShowProjectBrainTab` returns `true` when schema applied while `isProjectBrainIndexingAvailable` returns `brainEnabled && schemaApplied` (migrating `availability.test.ts`).
      3. `assembleAmbientMemoryContext`: deduplicates across scopes, enforces `MAISTER_AMBIENT_MEMORY_MAX_CHARS` (default `6000`), max 8 facts, 600 chars/excerpt, frames untrusted prompt plane, writes deduplicated `brain_snapshots` row with `retrieval_mode` (`hybrid` or `lexical-only`), fails open with 60s negative cache on provider outage without throwing.
  - **GREEN**:
    - Create `web/lib/brain/ambient-config.ts` and `web/lib/brain/ambient-context.ts` (`"server-only"`).
    - Update `web/lib/brain/availability.ts` (split `canShowProjectBrainTab` vs `isProjectBrainIndexingAvailable`), `web/lib/brain/guard.ts`, `web/lib/brain/policy.ts`, `web/lib/brain/ambient.ts`, and `web/app/api/projects/[slug]/settings/route.ts:215-236` (remove `isBrainFullyConfigured` block).
    - **Deployment wiring**: add `MAISTER_AMBIENT_MEMORY_MAX_CHARS` and `MAISTER_AMBIENT_MEMORY_TIMEOUT_MS` (and update `MAISTER_AGENT_MEMORY_VECTOR_ENABLED` default comment) in `.env.example`, `compose.yml`, and `compose.production.yml`.
  - **REFACTOR**: Keep prompt framing pure (`formatAmbientPromptBlock`) separate from DB persistence (SRP).
  - **Acceptance Criteria**: Inheritance tests, lexical-first enablement gate, migrated `availability.test.ts` & `brain-enable-gate.integration.test.ts`, and deployment wiring all green.
  - **Logging**: `[AmbientContext.resolvePolicy]` DEBUG `{ projectId, runOverride, projectDefault, platformDefault, effective }`; `[AmbientContext.assemble]` INFO `{ surface, runId, turnId, factCount, renderedChars, retrievalMode, snapshotId }`, WARN on fail-open `{ surface, reason, durationMs }`.
  - **Files**: `web/lib/brain/ambient-config.ts`, `web/lib/brain/ambient-context.ts`, `web/lib/brain/ambient.ts`, `web/lib/brain/availability.ts`, `web/lib/brain/guard.ts`, `web/lib/brain/policy.ts`, `web/app/api/projects/[slug]/settings/route.ts`, `.env.example`, `compose.yml`, `compose.production.yml`, `web/lib/brain/__tests__/ambient-context.integration.test.ts`, `web/lib/brain/__tests__/availability.test.ts`, `web/app/api/projects/[slug]/settings/__tests__/brain-enable-gate.integration.test.ts`.

- [x] **Task 13: Ambient injection for Flow runs, Scratch runs, and Project standalone agents (TDD)** *(Wave 3 — Lane C)* (depends on 12)
  - **Spec Ref**: ADR-234, SDD Contract Table D.
  - **RED** (Vitest `integration` — `web/lib/brain/__tests__/ambient-runs-and-scratch.integration.test.ts` + migrated `ambient.integration.test.ts`):
    - Write failing tests for:
      1. **Flow run (both legacy & native transport)**: launch snapshots effective `runs.brain_context`; `runner-agent.ts` injects bounded `BEGIN INJECTED MEMORY CONTEXT` directly into initial node prompt (never duplicated on `permission_resume`), `.maister/run.json` synced for worktree flows, native run captures disclosed restrictions into `runs.knowledge_access` (`schemaVersion=2` if vault refs) + writes `brain_snapshots` bound to `(run_id, node_attempt_id)` BEFORE prompt dispatch; explicit `brainContext: false` opts out.
      2. **Scratch run (project-backed AND project-less local-package)**: initial + follow-up turns inject relevant authorized Project + Company facts, write `brain_snapshots` (`surface='scratch'`, `scratch_message_id`, `scratch_turn_seq`) without hitting `brain_snapshots_owner_check`, respect char budget & dedup.
      3. **Project standalone agent**: honors `runs.brain_context` + `agent_project_links.can_read_brain`, injects bounded ambient block into `buildAgentPrompt` alongside `vaultBlock`, records `runs.knowledge_access` + `brain_snapshots` (`surface='agent'`), skips cleanly if `can_read_brain === false`.
    - Migrate `web/lib/brain/__tests__/ambient.integration.test.ts` (`brainContext: null` inherits default ON; `IT-CBE-06` native transport injects WITH `runs.knowledge_access` disclosure instead of skipping).
  - **GREEN**:
    - Update `web/lib/services/runs.ts`, `web/lib/flows/graph/runner-graph.ts`, `web/lib/flows/runner-agent.ts`, `web/lib/scratch-runs/service.ts`, `web/lib/scratch-runs/launch.ts`, and `web/lib/agents/launch.ts`.
  - **REFACTOR**: Unify launch-time `runs.brain_context` resolution helper across flow, scratch, and standalone agent launchers (DRY).
  - **Acceptance Criteria**: Flow (legacy + native), Scratch (project + project-less), and standalone agent ambient integration tests + migrated `ambient.integration.test.ts` all pass.
  - **Logging**: `[FlowRunnerAgent.ambient]`, `[ScratchService.ambient]`, `[AgentLaunch.ambient]` DEBUG `{ runId, nodeAttemptId, scratchMessageId, enabled, skippedReason }`, INFO `{ runId, snapshotId, factCount, retrievalMode }`.
  - **Files**: `web/lib/services/runs.ts`, `web/lib/flows/graph/runner-graph.ts`, `web/lib/flows/runner-agent.ts`, `web/lib/scratch-runs/service.ts`, `web/lib/scratch-runs/launch.ts`, `web/lib/agents/launch.ts`, `web/lib/brain/__tests__/ambient-runs-and-scratch.integration.test.ts`, `web/lib/brain/__tests__/ambient.integration.test.ts`.

- [x] **Task 14: Ambient injection for Platform & Company Specialists (agent + company flow) (TDD)** *(Wave 3 — Lane C)* (depends on 12)
  - **Spec Ref**: ADR-234, SDD Contract Table D.
  - **RED** (Vitest `integration` — `web/lib/brain/__tests__/ambient-company-specialists.integration.test.ts`):
    - Write failing tests for:
      1. Standalone company specialist (`company-session-context.ts`) and company flow node (`company-flow-session-context.ts` + `runner-agent.ts`) automatically inject matching authorized Company Brain procedures/runbooks/observations for `(objective, targetIds, input)`.
      2. Intersected authority strictly enforced: revoking EITHER the agent's `company_grants` OR the initiating user's `company_grants` OR a transitive `source_restrictions` grant immediately prevents injection of that record.
      3. Disclosed restrictions commit to `runs.knowledge_access` and company-owned `brain_snapshots` (`company_id` set, `project_id` null, `surface='company_agent'|'company_flow'`) BEFORE prompt dispatch; prompt plane never alters `## Retained execution policy`.
  - **GREEN**:
    - Update `web/lib/agents/company-session-context.ts`, `web/lib/agents/company-agent-launch.ts`, `web/lib/agents/company-flow-session-context.ts`, `web/lib/agents/launch.ts`, and `web/lib/flows/runner-agent.ts`.
  - **REFACTOR**: Extract shared company ambient query builder `buildCompanyAmbientQuery(objective, targetNames, input)` (SRP/DRY).
  - **Acceptance Criteria**: Standalone & flow company specialist ambient tests + existing `company-records.integration.test.ts` pass with zero privilege widening.
  - **Logging**: `[CompanySessionContext.ambient]` DEBUG `{ runId, companyId, assignmentId, targetCount, retrievalMode }`, INFO `{ runId, companyId, snapshotId, factCount, disclosedRestrictions }`, WARN on revoked/skipped authority.
  - **Files**: `web/lib/agents/company-session-context.ts`, `web/lib/agents/company-agent-launch.ts`, `web/lib/agents/company-flow-session-context.ts`, `web/lib/agents/launch.ts`, `web/lib/flows/runner-agent.ts`, `web/lib/brain/__tests__/ambient-company-specialists.integration.test.ts`.

- [x] **Task 15: Proactive ambient blending for Personal Librarian & Space Librarian + ESLint fence update (TDD)** *(Wave 3 — Lane D, parallel with T13–T14)* (depends on 12)
  - **Spec Ref**: ADR-234, SDD Contract Tables D & E.
  - **RED** (Vitest `integration` — `web/lib/brain/__tests__/ambient-librarians.integration.test.ts`):
    - Write failing tests covering critical **policy-axis interactions**:
      1. **Personal Librarian — workspace query**: relevant Project/Company Brain query blends authorized Brain facts + relevance-ranked personal memory into `## Relevant workspace knowledge`, persists `librarian_turns.knowledge_access` + `brain_snapshots` (`surface='librarian'`, `librarian_turn_id`), forces `mode="new"`, and blocks `librarian_memory_remember` (`governed_memory_source`).
      2. **Personal Librarian — pure personal directive**: message `"Remember that I prefer concise Russian summaries"` (no project/knowledge subject) skips governed Brain injection so `librarian_memory_remember` succeeds cleanly and ACP resume stays eligible; user toggle `includeWorkspaceKnowledge: false` also skips governed Brain injection.
      3. **Space Librarian — query-aware hybrid + budget protection**: relevant Project Brain record ranks ahead of 15 newer irrelevant records (replacing `q: ""` dump); `## Current Request` survives verbatim even when tasks + knowledge + transcript exceed 60,000 chars.
      4. **Space Librarian — company knowledge + live viewer fence**: when `spaces.ambient_company_knowledge_enabled = true` and actor holds company `knowledge:read`, relevant company record injects and persists `sourceKind='company_knowledge'` in `space_discussion_turn_sources`; Space member WITHOUT company grant fails `evaluateVisibilityRefForViewer` and sees zero leaked company content.
  - **GREEN**:
    - Update `web/eslint.config.mjs` (`librarianGovernedImports`: allow ONLY read-only `brain/ambient-context` and `brain/hybrid-search` on `retrieval.ts` and `brain/ambient-context` on `runtime.ts`; keep all Brain write modules forbidden).
    - Update `web/lib/librarian/retrieval.ts`, `web/lib/librarian/composer.ts`, `web/lib/librarian/runtime.ts`.
    - Update ALL 4 Space company-knowledge gates together: `web/lib/spaces/types.ts`, `web/lib/spaces/visibility-refs.ts`, `web/lib/spaces/knowledge-disclosure.ts`, `web/lib/brain/knowledge-records.ts:83-91`, plus `web/lib/spaces/source-context.ts` (query-aware hybrid + reserve `## Current Request` budget first!) and `web/lib/spaces/scoped-turns.ts`.
  - **REFACTOR**: Run `pnpm --filter maister-web lint` verifying ESLint import fences pass with 0 errors; keep intent-classifier pure (`isPurePersonalMemoryDirective`) with unit tests.
  - **Acceptance Criteria**: All policy-axis interaction tests, Space company-grant negative tests, ESLint boundary check, and existing librarian/spaces integration tests pass.
  - **Logging**: `[LibrarianRetrieval.ambient]` DEBUG `{ turnId, personalCount, brainCount, governedFenceActive, skippedReason }`, INFO `{ turnId, snapshotId, retrievalMode }`; `[SpaceSourceContext.ambient]` INFO `{ turnId, discussionId, snapshotId, projectFacts, companyFacts, reservedRequestChars }`.
  - **Files**: `web/eslint.config.mjs`, `web/lib/librarian/retrieval.ts`, `web/lib/librarian/composer.ts`, `web/lib/librarian/runtime.ts`, `web/lib/spaces/types.ts`, `web/lib/spaces/visibility-refs.ts`, `web/lib/spaces/knowledge-disclosure.ts`, `web/lib/spaces/source-context.ts`, `web/lib/spaces/scoped-turns.ts`, `web/lib/brain/knowledge-records.ts`, `web/lib/brain/__tests__/ambient-librarians.integration.test.ts`.
<!-- Commit checkpoint 5: Wave 3 Lanes C-D (Tasks 12-15) -->

---

### Phase 5A (Wave 3 — Lane E): Live-RBAC Disclosure API & Shared UI Primitives *(Parallel with Lanes C & D)*
> Parallelism: Runs concurrently with Lanes C & D after Wave 2. Exit Gate: Live-RBAC masking verified across all 4 revocation classes; semantic light/dark tokens + i18n namespaces + DOM unit tests green.

- [x] **Task 16: Live-RBAC `loadInjectedMemoryForViewer`, Run Memory Context API & Snapshot Feedback (TDD)** *(Wave 3 — Lane E)* (depends on 8, 10)
  - **Spec Ref**: ADR-234, SDD Contract Tables C & D.
  - **RED** (Vitest `integration` — `web/lib/brain/__tests__/injected-memory-disclosure.integration.test.ts`):
    - Write failing tests verifying:
      1. `loadInjectedMemoryForViewer` and `GET /api/runs/[runId]/memory-context` return exact visible facts from `brain_snapshots` + `agent_memory_injections` + legacy `runs.agent_memory_hash` with accurate plain-language `statusBadge` (`note|active|verified|stale`), `sourceHref`, and permission booleans (`canMarkStale`, `canEdit`, `canForget`, `canDismiss`).
      2. **4-class live revocation masking**: revoke `company_grants`, remove `project_members`, forget `librarian_memory_items` (tombstone), and redact `agent_memory_revisions` → re-read historical snapshot and assert every revoked item returns `{ masked: true, maskReason }` with **ZERO** title, excerpt, URL, or record ID!
      3. `POST /api/brain/snapshots/[snapshotId]/feedback` (`dismiss`) authorizes caller on snapshot's owning run/turn/conversation, rejects unknown `itemKey` (`400`), and records dismissal cleanly in `brain_snapshots.dismissed_refs`.
  - **GREEN**:
    - Create `web/lib/brain/injected-memory-read.ts` (`"server-only"`), `web/app/api/runs/[runId]/memory-context/route.ts`, `web/app/api/brain/snapshots/[snapshotId]/feedback/route.ts`.
    - Add read-only allowlist entry for `brain/injected-memory-read` on `view.ts` & `conversation.ts` in `web/eslint.config.mjs` (coordinate cleanly with T15).
  - **REFACTOR**: Batch live authorization checks per scope to avoid N+1 DB queries on multi-fact snapshots (KISS/performance).
  - **Acceptance Criteria**: All 4 live-revocation masking cases, Run Memory Context API, and snapshot feedback tests pass.
  - **Logging**: `[InjectedMemoryRead.load]` DEBUG `{ targetKind, targetId, viewerId, snapshotCount, visibleItems, maskedItems }`, WARN when `maskedItems > 0` (never logging masked IDs/titles); `[SnapshotFeedback.record]` INFO `{ snapshotId, userId, action }`.
  - **Files**: `web/lib/brain/injected-memory-read.ts`, `web/app/api/runs/[runId]/memory-context/route.ts`, `web/app/api/brain/snapshots/[snapshotId]/feedback/route.ts`, `web/lib/brain/__tests__/injected-memory-disclosure.integration.test.ts`.

- [x] **Task 17: Semantic memory tokens, EN/RU i18n keys & shared UI primitives (`<InjectedMemoryDisclosure>`, `<BrainStatusStrip>`, `<DirectKnowledgeEditor>`) (TDD)** *(Wave 3 — Lane E)* (depends on 10, 16)
  - **Spec Ref**: ADR-234, ADR-235, `web/CLAUDE.md` i18n & UI affordance conventions.
  - **RED** (Vitest `unit` DOM tests — `web/components/brain/__tests__/injected-memory-disclosure.dom.test.ts`, `direct-knowledge-editor.dom.test.ts`, `brain-status-strip.dom.test.ts`):
    - Write failing DOM tests asserting:
      1. `<InjectedMemoryDisclosure>`: collapsed by default (`aria-expanded="false"`), header shows `Memory context · N facts` + scope chips + mode badge, expands via click AND keyboard (`Enter`/`Space`), renders distinct `bg-memory-surface border-memory-border` classes, renders masked items without leaking title/ID/actions, triggers permission-gated **Mark stale**, **Edit**, **Forget**, and **Dismiss** callbacks.
      2. `<BrainStatusStrip>`: displays `Hybrid Vector + FTS` vs `Lexical-only`, indexed counts, last indexed time, one-click `Reindex now` with refresh & status feedback, settings link when lexical-only.
      3. `<DirectKnowledgeEditor>`: validates required fields with visible `<label>`s, submits `POST /api/knowledge/records` or `PATCH /api/knowledge/[recordId]`, branches errors strictly on `MaisterError.code` / `details.reason`.
  - **GREEN**:
    - Update `web/styles/globals.css` with dedicated `.light` and `.dark` semantic tokens (`--memory-surface`, `--memory-surface-hover`, `--memory-border`, `--memory-accent`, `--memory-chip-bg`, `--memory-ink`, `--memory-muted`) exposed via `@theme inline`.
    - Update `web/messages/en.json`, `web/messages/ru.json`, and `web/i18n/client-namespaces.ts` (keep sorted minimal cover!).
    - Implement `web/components/brain/injected-memory-disclosure.tsx`, `web/components/brain/brain-status-strip.tsx`, and `web/components/brain/direct-knowledge-editor.tsx`.
  - **REFACTOR**: Verify `i18n-client-namespaces.test.ts`, `i18n-parity.test.ts`, and `globals.css` token contrast ≥4.5:1 in both `.light` and `.dark`; verify zero server-only imports in `"use client"` modules.
  - **Acceptance Criteria**: All 3 component DOM test suites + `i18n-client-namespaces.test.ts` + `i18n-parity.test.ts` pass.
  - **Logging**: Client components branch strictly on typed error codes (no raw server strings/secrets in UI or console).
  - **Files**: `web/styles/globals.css`, `web/messages/en.json`, `web/messages/ru.json`, `web/i18n/client-namespaces.ts`, `web/components/brain/injected-memory-disclosure.tsx`, `web/components/brain/brain-status-strip.tsx`, `web/components/brain/direct-knowledge-editor.tsx`, `web/components/brain/__tests__/{injected-memory-disclosure,direct-knowledge-editor,brain-status-strip}.dom.test.ts`.
<!-- Commit checkpoint 6: Wave 3 Lane E (Tasks 16-17) -->

---

### Phase 5B (Wave 4 — Lanes F & G): 5-Surface Disclosure Wiring & Unified Memory & Knowledge UX
> Parallelism: Lane F (transcripts/runs) and Lane G (knowledge/project/reviews pages) have zero file overlap and run concurrently!

- [x] **Task 18: Wire `<InjectedMemoryDisclosure>` across all 5 surfaces + expose `attemptId` & fix company transcript auth (TDD)** *(Wave 4 — Lane F)* (depends on 13, 14, 15, 16, 17)
  - **Spec Ref**: ADR-234, SDD Contract Table D.
  - **RED** (Vitest `integration` — `web/lib/runs/__tests__/transcript-memory-disclosure.integration.test.ts`):
    - Write failing tests verifying:
      1. `getLibrarianConversationView` (`librarian/view.ts`) attaches live-rechecked `injectedMemory` ONLY to `authorKind === "librarian"` messages and suppresses when `options.masked === true`.
      2. `getSpaceDiscussion` / `listSpaceDiscussionMessages` (`spaces/conversations.ts`) attaches `injectedMemory` ONLY to `role === "assistant"` messages and suppresses when `restricted === true` or `restrictedOnBind && !isBindRestrictedOwner`.
      3. `GET /api/scratch-runs/[runId]` joins `brain_snapshots` on `scratch_message_id` / `scratch_turn_seq` and returns live-rechecked `injectedMemory` per turn.
      4. `readTranscriptPage` (`transcript-page.ts`) and `getRunNodeTranscript` (`run-transcript-projector.ts`) expose `attemptId` and attach `injectedMemory` and any co-delivered blocks to the originating user prompt through its dispatch key, and legacy `GET /api/runs/[runId]/transcript` works cleanly for company runs (`projectId === null`) via `authorizePeekRun` instead of crashing at `requireProjectAction(null, ...)`.
  - **GREEN**:
    - Wire backend DTOs: `web/lib/librarian/view.ts`, `web/lib/librarian/conversation.ts`, `web/lib/spaces/conversations.ts`, `web/app/api/scratch-runs/[runId]/route.ts`, `web/lib/scratch-runs/dialog.ts`, `web/lib/runs/transcript-page.ts`, `web/lib/runs/run-transcript-projector.ts`, `web/app/api/runs/[runId]/transcript/route.ts`, `web/app/(app)/runs/[runId]/layout.tsx`.
    - Wire UI surfaces: `web/components/librarian/librarian-panel.tsx` (inline disclosure + subtle `"Include workspace knowledge"` toggle), `web/components/spaces/discussion-view.tsx`, `web/components/scratch/scratch-transcript.tsx` & `scratch-conversation.tsx`, `web/components/runs/node-transcript-panel.tsx`, `agent-run-transcript.tsx`, `run-transcript-panel.tsx`, plus `<RunMemorySummary>` in `web/components/runs/run-inspector.tsx` (`overview` tab, live refresh via `GET /api/runs/[runId]/memory-context`).
  - **REFACTOR**: Ensure all 5 surfaces reuse the single `<InjectedMemoryDisclosure>` component with zero duplicated layout or curation logic (DRY).
  - **Acceptance Criteria**: All 5 surfaces render inline collapsed disclosure (and Run Inspector summary) with live RBAC masking; company-run transcript route no longer fails on `projectId === null`.
  - **Logging**: `[RunLayout.memorySummary]` DEBUG `{ runId, blockCount, totalFacts, maskedCount }`; `[TranscriptRoute.get]` DEBUG `{ runId, scope, hasCompanyOwner, snapshotBlocks }`.
  - **Files**: `web/lib/librarian/{view,conversation}.ts`, `web/lib/spaces/conversations.ts`, `web/app/api/scratch-runs/[runId]/route.ts`, `web/lib/scratch-runs/dialog.ts`, `web/lib/runs/{transcript-page,run-transcript-projector}.ts`, `web/app/api/runs/[runId]/transcript/route.ts`, `web/app/(app)/runs/[runId]/layout.tsx`, `web/components/librarian/librarian-panel.tsx`, `web/components/spaces/discussion-view.tsx`, `web/components/scratch/{scratch-transcript,scratch-conversation}.tsx`, `web/components/runs/{node-transcript-panel,agent-run-transcript,run-transcript-panel,run-inspector,run-memory-summary}.tsx`, `web/lib/runs/__tests__/transcript-memory-disclosure.integration.test.ts`.

- [x] **Task 19: Unified "Memory & Knowledge" navigation, Brain Status Strip & Browse/Search UX (TDD)** *(Wave 4 — Lane G, parallel with T18)* (depends on 8, 17)
  - **Spec Ref**: ADR-235, `docs/screens/company-brain.md`, `docs/screens/projects/project-brain.md`.
  - **RED** (Vitest `unit` DOM tests — `web/components/brain/__tests__/project-brain-panel.test.ts` + `knowledge-view.dom.test.ts`):
    - Write failing tests verifying:
      1. `<KnowledgeHeader>` renders styled active-state HeroUI tabs (`aria-current="page"`) for `Browse & Search`, `Reviews`, `Agent Memory`; `<KnowledgeOwner>` renders human-readable Project/Company name instead of raw UUID.
      2. `<ProjectBrainPanel>` renders recent/top items by default when `brain_query === ""` (no search-only blank wall), renders `<BrainStatusStrip>`, renders highlighted `<mark>` snippets from structured tokens (never `dangerouslySetInnerHTML`), shows enable CTA when `brainEnabled === false`, and `BrainSourceReindexAction` calls `router.refresh()` + shows feedback.
      3. `PRODUCT_RAIL_SECTION_IDS` includes `"knowledge"`, and `LeftRailNav` renders pending `reviewCounter` badge on the Memory & Knowledge nav item.
  - **GREEN**:
    - Update `web/components/chrome/left-rail-sections.ts`, `left-rail-nav.tsx`, `web/app/(app)/layout.tsx`.
    - Update `web/components/brain/knowledge-view.tsx`, `project-brain-panel.tsx`, `project-brain-actions.tsx`.
    - Update `web/app/(app)/knowledge/page.tsx` (status strip, snippets, plain-language badges, "Add note" button), `web/app/(app)/knowledge/memory/page.tsx` (interactive **"Open Personal Memory"** button opening `<LibrarianMemoryDialog>`), `web/app/(app)/knowledge/proposals/page.tsx` (seamless redirect/alias to `/knowledge/reviews?kind=knowledge`), and `web/app/(app)/projects/[slug]/page.tsx` (tab visible via `canShowProjectBrainTab`).
  - **REFACTOR**: Keep snippet renderer pure (`<HighlightedSnippet tokens={...} />`) shared between `/knowledge` and `/projects/[slug]?tab=brain` (DRY).
  - **Acceptance Criteria**: All DOM tests + `i18n-client-namespaces.test.ts` pass; zero raw owner UUIDs on `/knowledge`.
  - **Logging**: `[KnowledgePage.load]` & `[ProjectBrainTab.load]` DEBUG `{ ownerFilter, retrievalMode, resultCount, durationMs }`.
  - **Files**: `web/components/chrome/{left-rail-sections,left-rail-nav}.ts*`, `web/app/(app)/layout.tsx`, `web/components/brain/{knowledge-view,project-brain-panel,project-brain-actions}.tsx`, `web/app/(app)/knowledge/{page,memory/page,proposals/page}.tsx`, `web/app/(app)/projects/[slug]/page.tsx`, `web/components/brain/__tests__/{project-brain-panel,knowledge-view.dom}.test.ts`.

- [x] **Task 20: Streamlined direct authoring, Witness Picker, inline Accept & Confirm & Verification Details disclosure (TDD)** *(Wave 4 — Lane G)* (depends on 10, 11, 17, 19)
  - **Spec Ref**: ADR-235, `docs/screens/company-brain.md`.
  - **RED** (Vitest `unit` DOM tests — `web/components/brain/__tests__/knowledge-proposal-form.dom.test.ts`, `web/components/inbox/__tests__/proposal-reviews-accept-confirm.dom.test.ts`):
    - Write failing DOM tests asserting:
      1. `<KnowledgeProposalForm>` renders visible `<label>`s & placeholders on all inputs/textareas and an interactive **Witness Picker** (searchable list of recent accessible witnesses alongside manual ID entry).
      2. `<ProposalReviews>` and `/knowledge/proposals/[proposalId]` render a single **"Accept & Confirm"** primary button ONLY when `canAcceptAndConfirm === true` (sending `{ decision: "accept", acceptAndConfirm: true }`), alongside "Accept without confirming" and "Reject", and render inline decisions directly on `/knowledge/proposals/[proposalId]` (no dead-end redirect).
      3. `/knowledge/[recordId]` renders direct **Edit** & one-click **Mark stale** controls for authorized editors, plain-language status badges (`Note`, `Active`, `Verified`, `Stale`), and tucks SHA-256 hashes / policy versions / `source_acl_key` inside a collapsed `<details>` **"Verification details"** block.
  - **GREEN**:
    - Update `web/components/brain/knowledge-proposal-form.tsx`, `knowledge-decision-controls.tsx`, `web/components/inbox/proposal-reviews.tsx`, `proposal-review-details.tsx`, `web/app/(app)/knowledge/[recordId]/page.tsx`, and `web/app/(app)/knowledge/proposals/[proposalId]/page.tsx`.
  - **REFACTOR**: Ensure both `<ProposalReviews>` and `/knowledge/proposals/[proposalId]` share one `<KnowledgeProposalDecisionBar>` component (DRY).
  - **Acceptance Criteria**: All DOM tests + `pnpm --filter maister-web test:unit` green (0 failures).
  - **Logging**: Client mutations emit no raw errors or sensitive payloads; server routes log INFO/WARN per Tasks 10–11.
  - **Files**: `web/components/brain/{knowledge-proposal-form,knowledge-decision-controls}.tsx`, `web/components/inbox/{proposal-reviews,proposal-review-details}.tsx`, `web/app/(app)/knowledge/[recordId]/page.tsx`, `web/app/(app)/knowledge/proposals/[proposalId]/page.tsx`, `web/components/brain/__tests__/knowledge-proposal-form.dom.test.ts`, `web/components/inbox/__tests__/proposal-reviews-accept-confirm.dom.test.ts`.
<!-- Commit checkpoint 7: Wave 4 Lanes F-G (Tasks 18-20) -->

---

### Phase 6: E2E Acceptance, As-Built Docs Finalization & Release Gates *(Wave 5 — Serial)*
> Exit Gate: All E2E specs pass in EN + RU and light + dark; zero `(Designed)` tags left on Wave 1 behavior; pre-merge ADR/migration renumber audit done; all CI gates green.

- [x] **Task 21: Playwright E2E suite (EN + RU, light + dark) & existing E2E assertion migrations** (depends on 18, 19, 20)
  - **Spec Ref**: ADR-236, ADR-234, ADR-235, `web/CLAUDE.md` Playwright conventions (scope inside `page.getByRole("main")`, never call `waitForLoadState("networkidle")`, `--workers=2`).
  - **Deliverable**:
    - Create `web/e2e/memory-knowledge-foundation.spec.ts` and register in `AUTHED_SPEC` (`web/playwright.config.ts`) and `web/playwright.knowledge.config.ts`:
      1. **Unified Multilingual Search + Snippets (EN & RU)**: query Russian inflected phrase, English query, and mixed RU+EN+`camelCase` identifier on `/knowledge` and `/projects/[slug]?tab=brain`; verify highlighted `<mark>` snippets, readable owner names, and `<BrainStatusStrip>` (`Hybrid` / `Lexical-only` + one-click Reindex feedback).
      2. **Direct Authoring & Atomic Accept & Confirm**: authorized editor creates & edits a project note in one step (`Note` badge, immediately searchable); agent-submitted proposal with witness is accepted & confirmed in one click (`Verified` badge, expandable `Verification details`); non-confirmer sees only `Accept`; one-click `Mark stale` transitions badge to `Stale` while keeping `Verification details` intact.
      3. **Shared Inline Collapsible Tinted Injected-Memory Disclosure (EN + RU, `.light` + `.dark`)**: verify across **Personal Librarian**, **Space discussion**, **Scratch run**, and **Flow/Agent run transcript + Run Inspector** that each disclosure is collapsed by default, renders distinct memory-surface styling in light & dark themes, expands via click AND keyboard (`Enter`/`Space`), executes inline **Mark stale** & **Dismiss**, and renders a **masked placeholder** (zero leaked title/excerpt) for a viewer whose grant was revoked.
    - Migrate `web/e2e/company-brain.spec.ts` and `web/e2e/inbox.spec.ts` for updated Memory & Knowledge nav labels, visible form labels, and inline proposal decisions on `/knowledge/proposals/[proposalId]`.
  - **Acceptance Criteria**: `pnpm --filter maister-web test:e2e -- --workers=2 web/e2e/memory-knowledge-foundation.spec.ts web/e2e/company-brain.spec.ts web/e2e/inbox.spec.ts web/e2e/platform-agents-memory.spec.ts` passes with 0 failures.
  - **Logging**: E2E seed helper logs created IDs on failure for immediate triage.
  - **Files**: `web/e2e/memory-knowledge-foundation.spec.ts`, `web/e2e/company-brain.spec.ts`, `web/e2e/inbox.spec.ts`, `web/playwright.config.ts`, `web/playwright.knowledge.config.ts`.

- [x] **Task 22: As-built docs finalization, contract regeneration, pre-merge renumber audit & full CI gates** (depends on 21)
  - **Deliverable**:
    - Flip all Wave-1 `(Designed)` tags in `docs/decisions/adr-{234,235,236}.md`, `docs/system-analytics/*.md`, `docs/screens/*.md`, and `docs/db/*.md` to `(Implemented)`.
    - Update `AGENTS.md`, `.ai-factory/ARCHITECTURE.md`, and `.ai-factory/ROADMAP.md` (Wave 1 completion summary) via `/aif-docs`.
    - Regenerate and verify all SSOT artifacts:
      - `pnpm --filter maister-web db:canonical-sql`
      - `pnpm --filter maister-web db:erd` & `pnpm --filter maister-web db:erd --check`
      - `pnpm --filter maister-web generate:knowledge-tool-schema` & `pnpm --filter maister-web validate:knowledge-tool-schema`
    - **Pre-merge ADR & Migration Renumber Audit**: compare ADRs 234–236, both main migrations (0441 ambient defaults and 0442 Scratch ambient sources), and all four Brain migrations (0014 multilingual search, 0015 snapshots and direct authoring, 0016 historical snapshots and edit reasons, 0017 snapshot dispatches) with local `master`. Verify both journal prefixes, numeric order, the main snapshot chain, and all current code, prose and test references after any renumbering.
    - Execute every validation gate as a separate command:
      1. `pnpm validate:docs:all`
      2. `pnpm validate:contracts`
      3. `pnpm --filter maister-web typecheck`
      4. `pnpm --filter maister-web lint`
      5. `pnpm --filter maister-web test:unit`
      6. `pnpm --filter maister-web test:integration` (all new + touched brain, db/canonical-sql, librarian, spaces, agents, runs, scratch, and settings suites)
      7. `pnpm --filter maister-web test:e2e -- --workers=2 ...`
  - **Acceptance Criteria**: Every gate passes with 0 errors and 0 regressions; zero secrets or private memory contents appear in logs.
  - **Logging**: Audit test output logs confirming structured verbose logs and zero leaked secrets/bodies.
  - **Files**: `docs/decisions/adr-{234,235,236}.md`, `docs/system-analytics/*.md`, `docs/screens/*.md`, `docs/db/erd.dbml`, `web/lib/db/canonical/*`, `runtime/knowledge-tool-input.schema.json`, `AGENTS.md`, `.ai-factory/ARCHITECTURE.md`, `.ai-factory/ROADMAP.md`.
<!-- Commit checkpoint 8: Wave 5 (Tasks 21-22) -->
