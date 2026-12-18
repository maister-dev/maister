# Multi-project Spaces

**Status:** Space membership, project enrollment, scoped discussions, proposal revision and atomic confirmation, and exact artifact evidence are implemented. The release matrix, scoped installation ledger, and review of the installed result have local qualification records in the [Multi-project Spaces traceability matrix](multi-project-spaces-traceability.md). See [ADR-229](../decisions/adr-229.md) and [ADR-230](../decisions/adr-230.md).

## Purpose

A Space groups zero or more one-repository projects (`1 repo = 1 project`), shared and unbound Product discussions, guarded native references, and an initiative backlog so a product owner and engineers can agree an outcome across repositories, track native project tasks, and review or return pinned evidence under current authority without weakening project-local execution or personal Librarian isolation.

## Domain entities

- **Space** (`spaces`, `0420`): durable product context with `slug`, `name`, `description`, `scope_generation`, optimistic `revision`, `retired_at`, and `owner_frozen_at` (`docs/db/spaces-domain.md`).
- **Space membership** (`space_members`, `0420`): explicit user roles `owner | contributor | reader`, orthogonal to native Project roles (`viewer | member | admin | owner`) and global roles (`viewer | member | admin`).
- **Space project link** (`space_projects`, `0420`): many-to-many project enrollment with active/withdrawn state, preserving historical attribution after withdrawal while preserving one native project per repository.
- **Space reference** (`space_references`, `0420`): guarded immutable native links (e.g. Brain records, pinned artifacts, discussions) subject to source-read recheck at render time.
- **Space initiative and agreement** (`space_initiatives`, `space_agreement_revisions`, `space_initiative_tasks`, `space_initiative_confirmations`, `0423`): backlog head, immutable agreed scope revisions (`deliverable_only | release_coupled`), stable item-to-task mappings, and atomic confirmation receipts.
- **Review basis and decision** (`space_review_bases`, `space_criterion_evidence`, `space_review_decisions`, `0424`): immutable review generation pinning criterion evidence revisions, digests, and (when `release_coupled`) qualified release observations.

## State machine

The Space lifecycle transitions between active, owner-frozen, and retired states under row locks and audited recovery (`A01`).

```mermaid
stateDiagram-v2
    [*] --> Active: createSpace (global member -> owner)
    Active --> Active: rename / enroll / withdraw / restore project
    Active --> OwnerFrozen: active owner deactivated -> 0 active owners
    OwnerFrozen --> Active: audited global admin orphan_owner_recovery
    Active --> Retired: owner retires space (retired_at set, scope_generation++)
    OwnerFrozen --> Retired: owner recovery then retire
    Retired --> Active: owner restores space (revalidate enrollments, hold unproven work)
```

The Initiative and Review lifecycle separates proposal drafting from atomic confirmation, progress projection, rework return, amendment, and historical acceptance (`A04`–`A06`, `A09`).

```mermaid
stateDiagram-v2
    [*] --> InProgress: confirmProposal (agreement rev 1, tasks + edges)
    InProgress --> ReadyForReview: required tasks + criteria + release witness pass
    InProgress --> Held: project withdrawn / evidence stale / target held
    Held --> InProgress: reauthorize / refresh evidence
    ReadyForReview --> Accepted: reviewer accepts current reviewBasisId
    ReadyForReview --> Returned: reviewer returns with comment + affected IDs
    Returned --> InProgress: rework opens new review generation
    InProgress --> InProgress: confirmAmendment (new agreement rev, retains existing task IDs)
    Accepted --> InProgress: confirmAmendment (prior accepted basis stays historical)
```

## Process flows

Project enrollment and withdrawal check dual authority, bump `scope_generation`, and preserve historical initiative attribution while holding unproven pending work (`A01`, `E01`).

```mermaid
flowchart TD
    Req[Enroll or withdraw project] --> AuthSpace{Caller has Space owner?}
    AuthSpace -->|No| Refuse404Or403[Return existence-safe 404 or 403 UNAUTHORIZED]
    AuthSpace -->|Yes| AuthProj{Caller has project manageMembers?}
    AuthProj -->|No| RefuseProj[Return 403 UNAUTHORIZED or 404]
    AuthProj -->|Yes| Lock[Lock spaces row + lockProjectWriteGrant]
    Lock --> Bump[Update space_projects + increment spaces.scope_generation]
    Bump -->|Enroll| ActiveLink[Active enrollment; no silent backfill into confirmed initiatives]
    Bump -->|Withdraw| HoldPending[Mark enrollment withdrawn; hold affected pending turns/drafts/release steps]
```

Confirmation writes human-entered titles and descriptions approved for each destination board. The private proposal remains a Space record, and every new or changed native statement must be submitted for its exact item and project. The idempotency digest includes the publications. Proposal confirmation locks parent-before-child (`spaces` -> `space_discussions` -> `space_proposals` `FOR UPDATE`), acquires `projects FOR NO KEY UPDATE` in ascending `projectId` order prior to `lockProjectWriteGrant` (`FOR SHARE`), acquires the global gating-relation lock, and writes tasks, cross-project edges, mappings, and outbox events inside one PostgreSQL transaction (`A04`, `E05`).

```mermaid
sequenceDiagram
    participant PO as Product Owner / Confirmer
    participant API as Web Confirm Handler
    participant DB as PostgreSQL
    PO->>API: POST confirm (Idempotency-Key, expectedRevision, digest)
    API->>DB: BEGIN and lock spaces, space_discussions, then space_proposals FOR UPDATE
    API->>DB: Verify idempotency key + payload digest + expectedRevision + active Space scope
    API->>DB: SELECT projects FOR NO KEY UPDATE in ascending projectId order
    API->>DB: lockProjectWriteGrant (createTask, manageTaskRelations) in ascending projectId order
    API->>DB: takeGatingRelationLock(tx) + cycle BFS (<= 5000 nodes)
    API->>DB: Insert initiative, space_agreement_revisions, tasks, task_relations, mappings, receipt, domain_events
    DB-->>API: COMMIT (zero outbound I/O inside tx)
    API-->>PO: 201 / 200 replay SpaceProposalConfirmReceipt
```

### Deliverable review

The initiative review section lists the exact criteria agreed in the originating discussion. A contributor can pin a native Product artifact revision produced by a mapped task or attached to that task through Product task materials. Evidence lookup checks the run's current source restrictions, artifact availability and frozen digest. Product opens the pinned revision through its existing shared result screen and retrieves the isolated payload on demand.

A decision requires the initiative's named reviewer, a current open generation, complete readable evidence, and completed mapped work in active participating projects. Return publishes the comment into the originating discussion under the reviewed sources' restrictions. The next generation retains proof for unaffected criteria when the reviewer names specific criteria. A returned criterion needs a sample produced after the return. Accepted and returned decisions retain the evidence they judged under the same current read guards. Release-coupled review remains held until verified installation is integrated.

## Authority, lock order, and refusal contract

[Personal Space commands](external-personal-workspaces.md#space-management) bind the reviewed action and audience to the current generation. They share the owner and enrollment locks below.

- **Space vs. Project vs. Global authority:** Any active global `member` (or `admin`) can create a Space and becomes its initial `owner`; global `viewer` is refused (`403 UNAUTHORIZED`). Space roles (`owner | contributor | reader`) and native Project roles (`viewer | member | admin | owner`) are strictly orthogonal: neither grants the other, and global `admin` does NOT implicitly gain Space membership or content access.
- **Last-owner invariant and orphan recovery (`A01`):** Explicit removal or demotion of the last active `owner` is refused (`409 CONFLICT`, `details.reason: last_owner_required`) under the `spaces` row lock (`FOR UPDATE`). If user account deactivation or forced password reset leaves zero active owners, owner-only Space mutations freeze (`409 CONFLICT`, `details.reason: space_owner_frozen`) until an audited global `admin` executes `PATCH /api/spaces/{spaceId}` with `action: "orphan_owner_recovery"`, a mandatory audit `reason`, and an active replacement `targetUserId`; recovery grants ONLY the Space `owner` role and confers zero project or repository permissions.
- **Multi-space project navigation (`S1`–`S2`, `E01`):** A project (`1 repo = 1 project`) may belong to `0..N` Spaces. Entering a project from a Space passes `?fromSpace={spaceId}` (or retains origin in navigation state) so **Go to space** returns deterministically. Direct entry with one visible Space links directly; two or more visible Spaces render an access-filtered chooser; zero visible Spaces show only project-level actions.
- **Deterministic lock ordering:**
  1. *Space / Bind / Turn admission:* `SELECT ... FROM spaces FOR UPDATE` -> `SELECT ... FROM space_discussions FOR UPDATE` -> check `scope_generation`, active turns, and `space_idempotency_records`.
  2. *Proposal confirmation:* lock parent-before-child (`spaces FOR UPDATE` -> `space_discussions FOR UPDATE` -> `space_proposals FOR UPDATE`) -> verify `expectedRevision`, active Space `scope_generation`, and `Idempotency-Key` -> lock participating `projects FOR NO KEY UPDATE` in ascending `projectId` order BEFORE calling `lockProjectWriteGrant(tx, projectId, actorId, ["createTask", "manageTaskRelations"])` (`FOR SHARE` on `users, projects`, preventing `40P01` `FOR SHARE -> FOR NO KEY UPDATE` upgrade deadlocks per `web/lib/product-workspace/task-material.ts`) -> `takeGatingRelationLock(tx)` (`ADR-155`) -> execute `createTaskInTransaction`, `addTaskRelation`, `space_initiatives`, `space_agreement_revisions`, `space_initiative_tasks`, `space_initiative_confirmations`, and `domain_events` in one transaction with zero outbound I/O.
  3. *Review / Return / Amendment / Evidence invalidation:* lock `spaces FOR UPDATE` -> `space_initiatives FOR UPDATE` -> CAS `expectedReviewBasisId` / `expectedRevision` -> recheck current Space, source, and evidence grants.
  4. *Release step:* resolve deployment target, `deployment_scope_key`, and affected native attachment IDs -> insert/lock `space_release_claims` (`space_release_claims_active_target_uq`, `space_release_claims_active_attachment_uq`, and `space_release_claims_active_scope_uq` across overlapping `external_environment` installations) -> commit `intent` + `lease_epoch` -> execute effect outside tx -> read back independently -> finalize under `lease_epoch` and current authority.
- **Redacted logging and refusal taxonomy:** Production logs emit only IDs, revisions, `scope_generation`, cursor, target IDs, and `details.reason` — never message bodies, source text, tokens, payloads, or private repo URLs. Missing or unauthorized Spaces, discussions, initiatives, or hidden sources return existence-safe `404 PRECONDITION` (`SpaceNotFound` with no existence-leaking reason enum); known visible resources lacking write action return `403 UNAUTHORIZED`; malformed inputs/cursors return `422 CONFIG`; state/CAS/cycle/idempotency conflicts return `409 CONFLICT` with typed `details.reason` (`SpaceRefusalReason`, split across Space/Confirmation/Review below, [Space discussions](space-discussions.md#refusal-reason-taxonomy), and [Coordinated release](coordinated-release.md#refusal-reason-taxonomy)):

| `details.reason` (`SPC`) | HTTP / Code | Trigger condition |
| --- | --- | --- |
| `space_retired` | `409 CONFLICT` | Mutation attempted on a retired Space (`retired_at IS NOT NULL`) |
| `space_owner_frozen` | `409 CONFLICT` | Owner-only mutation attempted while `owner_frozen_at IS NOT NULL` |
| `last_owner_required` | `409 CONFLICT` | Removing or demoting the last active Space `owner` |
| `space_slug_taken` | `409 CONFLICT` | Creating a Space with an already-allocated `slug` |
| `space_project_limit_exceeded` | `409 CONFLICT` | Enrolling a project would exceed the `50` active projects cap |
| `space_project_already_member` | `409 CONFLICT` | Enrolling a project already actively enrolled in the Space |
| `space_project_not_member` | `409 CONFLICT` | Operating on a visible project not actively enrolled in the Space |
| `project_withdrawn` | `409 CONFLICT` | Enrolled project withdrawn or archived holds pending work |
| `stale_revision` | `409 CONFLICT` | Optimistic `If-Match` or `expectedRevision` mismatch |
| `scope_generation_mismatch` | `409 CONFLICT` | Submitted `expectedScopeGeneration` differs from current `spaces.scope_generation` |
| `idempotency_payload_mismatch` | `409 CONFLICT` | `Idempotency-Key` reused with a different canonical SHA-256 digest |
| `gating_cycle_detected` | `409 CONFLICT` | Cross-project gating edge creates a cycle under `takeGatingRelationLock(tx)` |
| `dependency_graph_too_large` | `409 CONFLICT` | Gating cycle traversal exceeds `GATING_BFS_MAX_NODES = 5000` |
| `relation_already_owned` | `409 CONFLICT` | A native relation with the same endpoints and kind already belongs to another context |
| `evidence_missing_or_stale` | `409 CONFLICT` | Required criterion evidence is missing, stale, or revoked |
| `review_basis_stale` | `409 CONFLICT` | `reviewBasisId` superseded by rework, amendment, or candidate change |
| `invalid_cursor` | `422 CONFIG` | Malformed pagination cursor, `If-Match`, or SSE `Last-Event-ID` |

## Acceptance and qualification contract

### Seeded actors, repositories, and pinning witnesses

- **Seeded users (6):**
  1. `po_owner` — global `member`, Space `owner` in `maister-platform`, `admin` in `maister` and `maister-plugins`.
  2. `repo_a_only` — global `member`, Space `contributor` in `maister-platform`, `member` in `maister`, zero access to `maister-plugins` or `excluded-repo`.
  3. `space_reader_only` — global `member`, Space `reader` in `maister-platform`, `viewer` in `maister`, zero access to `maister-plugins`.
  4. `release_operator` — global `member`, Space `contributor`/`owner`, `admin` (`managePackages`) in `maister` and `maister-plugins`.
  5. `global_admin` — global `admin` with zero initial `space_members` rows (proves zero implicit Space access and exercises audited `orphan_owner_recovery`).
  6. `excluded_user` — global `member` with access only to `excluded-repo`.
- **Repositories (3):**
  1. `maister` — enrolled in Space `maister-platform` (task key `MAI`, platform engine checkout/candidate).
  2. `maister-plugins` — enrolled in Space `maister-platform` (task key `PLG`, package sources `packages/atlas` and `packages/core`).
  3. `excluded-repo` — standalone project (task key `EXC`, NOT enrolled in `maister-platform`; proves exclusion in scoped turns, counts, and navigation).
- **Exact pinning and readback witnesses:**
  - Platform revision: `git rev-parse --verify <ref>^{commit}` (40-hex SHA) paired with running `MAISTER_ENGINE_VERSION` / `buildSha` readback from `/health` or enrolled target observer.
  - Package candidate: annotated tag `<pkg>/<vX.Y.Z>`, peeled commit SHA (`git rev-parse <tag>^{}`), SHA-256 material content digest, and `project_package_attachments.effective_generation` / `resolved_revision` readback via `captureLaunchPackageFence` (`web/lib/packages/attach.ts`).
  - Companion repository (`maister-plugins`): deterministic `unit`, `integration`, and `e2e` suites use in-repo git fixtures (`initRepo` + `web/test-fixtures/*`); `vitest --project qualification` runs against real pinned checkouts (`MAISTER_SPACE_PLATFORM_BASELINE`, `MAISTER_SPACE_PLATFORM_CANDIDATE`, `MAISTER_SPACE_PACKAGE_REPO`, pinned baseline and candidate package tags, dependency roots, expected outcomes, and `MAISTER_SPACE_QUALIFICATION_GENERATION`) and fails loudly if required candidate inputs are missing.

### Interruption points, upgrade fixtures, and deployment inventory

- **Process interruption points:**
  1. *Proposal confirmation:* crash before tx commit (zero tasks, edges, mappings, or outbox rows); lost HTTP response after commit (replay with same `Idempotency-Key` + digest returns original receipt; changed payload or distinct key returns `409`).
  2. *Scoped Librarian turn:* grant revocation between enqueue -> dispatch -> MCP tool call -> output recheck; SSE disconnect across wake-up gap (`Last-Event-ID` catch-up and `discussion.reset` on access loss).
  3. *Release step:* crash before dispatch (lease expires/reconciles cleanly), lost reply after native/external effect (reconciled via independent readback before retry), stale late callback (`lease_epoch` fenced), operator grant revoked in flight.
- **Populated and empty upgrade fixtures (`E12`):**
  - Baseline `40825eb97` owns `0419_rework_claim_failed_crashed` (journal index 419, timestamp 1795978836047) and ADR-228. Spaces follows with migrations 0420–0429 and ADRs 229–230.
  - *Populated upgrade:* Start at `0419_rework_claim_failed_crashed` and apply each subsequent journal entry through `0429`. Compare existing users, personal `librarian_conversations`, native tasks, cross-project relations, Runs, artifact revision chains, and package attachments before and after. The scoped runtime and Product navigation suites own the existing entry-point checks. The empty upgrade and generated schema remain separate checks.
  - *Empty upgrade:* fresh `0000`–`0429` migration boot plus `db:erd --check` and `db:canonical-sql --check`.
- **Overlapping installation scope and disposable target:** Two initiatives (`I-A`, `I-B`) targeting the same disposable deployment or `project_package_attachments` row serialize via `space_release_claims` partial unique constraint and deterministic target locking. Disposable qualification target uses two pinned platform builds (baseline vs. candidate), one writable controlled MAIster project attachment, and a separately authenticated read-only observer account/endpoint.
- **Zero new service, port, or secret:** First delivery introduces zero new daemons, zero new listening ports, and zero new secrets; it reuses existing Web (`:3000`), Supervisor (`:7777`), Postgres (`:5432`), MCP facade, NextAuth session cookies, HMAC/bearer tokens, and `web/lib/packages/attach.ts`.
- **Unavailable-target fallback recording:** When Docker, a live ACP adapter, or the disposable observed-release target is unavailable in an execution environment, preflight records the exact refusal (`target_observer_unavailable`, `docker_daemon_unavailable`, or `live_acp_unavailable`), the release adapter keeps affected steps `held` with named missing observation (`missing_target_observer`), and the affected `V`-row and phase gate remain explicitly marked blocked/open rather than fabricated green.

### Journeys (`J1`–`J6`) and test ownership (`V01`–`V08`)

| Journey / Case | Executable test owner & runner profile | Required witness & evidence commands |
| --- | --- | --- |
| **V01** (`A01–A02`, `E01–E03`) | `web/lib/spaces/__tests__/space-store.integration.test.ts` + `web/app/api/spaces/__tests__/spaces.integration.test.ts` (`pnpm --filter maister-web test:integration`) | Empty space, multi-space project, dual-role enroll/withdraw, 2-connection last-owner race, orphan freeze/recovery, bind preview/confirm CAS |
| **V02** (`A02–A05`, `E02–E04`) | `web/lib/spaces/__tests__/scoped-turns.integration.test.ts` + `stream.integration.test.ts` (`test:integration`) + `web/e2e/spaces-live.spec.ts` (`node scripts/qualify-librarian.mjs --adapter claude --grep QL-SPACES-01`) | Same-key replay, payload mismatch `409`, single active turn, A+B subset in A+B+C user, excluded 3rd repo, mid-turn revocation, SSE catch-up + `discussion.reset` |
| **V03** (`A04`, `E05–E06`) | `web/lib/spaces/__tests__/initiative-storage.integration.test.ts` (`pnpm --filter maister-web test:integration`) | Atomic 3-task + cross-repo edge materialization, `takeGatingRelationLock` cycle refusal, last-item rollback, 2-key race, lost-reply replay, amendment supersession |
| **V04** (`A05–A06`, `A09`, `E02`, `E07`, `E10`) | `web/lib/spaces/__tests__/review-storage.integration.test.ts` (`pnpm --filter maister-web test:integration`) | Missing/stale/revoked evidence hold, 2-connection accept vs. return race, stale basis refusal, rework proof revalidation |
| **V05** (`A07–A09`, `E08`) | `web/lib/spaces/__tests__/release-matrix.test.ts` (`test:unit`) + `web/lib/spaces/__tests__/spaces-compatibility.qualification.test.ts` (`vitest --project qualification`) + `native-rah.integration.test.ts` (`test:integration`) | Pure 2×2 transition ordering and unsupported-topology refusal; 4 real isolated candidate checks (`engine-version.ts`, `validate-package-compatibility.ts`, `attach.ts`) + old-run read-only behavior |
| **V06** (`A08–A09`) | `web/lib/spaces/__tests__/release-steps.integration.test.ts` (`test:integration`) + controlled target test (`vitest --project qualification`) | Overlapping installation lock across initiatives, crash before dispatch, lost reply -> readback reconcile, stale callback fence, T21 native adoption & rollback/restore, unsupported target `held` |
| **V07** (`E11`, **J1–J6**) | `spaces-live.spec.ts` (J1), `spaces-delivery.spec.ts` and `product-workspace.spec.ts` (`authed` and `product-firefox`) | J1 question/refinement from `maister`, J2 confirm & trace, J3 partial/failing/recovered rollout, J4 return & accept, J5 independent export-wording outcome, J6 standalone/empty/multi-space/bind/2-account revocation/EN+RU/light+dark/narrow |
| **V08** (`E12`, Wire §2) | `web/lib/spaces/__tests__/spaces-upgrade.integration.test.ts` + `migration-journal-integrity.test.ts` + `pnpm validate:contracts` + `pnpm validate:docs:all` | Populated/empty `0419 -> 0429` upgrade, `db:generate` zero drift, `db:erd --check`, OpenAPI + `space-discussions.asyncapi.yaml` parity |

- **Required runtime and peer versions:** Node `v24+` (verified `v26.13.1` / `pnpm 11.3.0`), PostgreSQL 16 (`pgvector/pgvector:pg16` via `compose.yml`), Vitest projects `unit` / `integration` / `qualification` (`web/vitest.config.ts`), Playwright `authed` / `product-firefox` / `librarian`, and `@agentclientprotocol/sdk@2.0.2`.

## Expectations

- **SPC-01:** Space creation MUST require an active global `member` or `admin` and atomically enroll the creator as `owner`, while global `admin` grants zero implicit Space membership or content access.
- **SPC-02:** Explicit removal or demotion of the last active Space `owner` MUST fail with `409 CONFLICT` (`last_owner_required`) under the `spaces` row lock, and zero-owner deactivation MUST freeze owner mutations (`space_owner_frozen`) until audited global-admin `orphan_owner_recovery` grants only the Space `owner` role.
- **SPC-03:** Enrolling a project in a Space MUST require both Space `owner` and native project `manageMembers` under `lockProjectWriteGrant`, preserve `1 repo = 1 project` across `0..N` Spaces, and never backfill new projects into existing confirmed initiatives.
- **SPC-04:** Withdrawing or archiving an enrolled project MUST bump `spaces.scope_generation`, retain historical initiative/decision associations, and place affected pending turns, unconfirmed drafts, and pending release steps on hold (`project_withdrawn`).
- **SPC-05:** Retiring a Space MUST set `retired_at`, bump `scope_generation`, close new discussions, turns, confirmations, and release dispatches (`409 CONFLICT`, `space_retired`), and preserve authorized historical reads behind current grants.
- **SPC-06:** Navigation from a Space into a member project MUST preserve `?fromSpace={spaceId}` for deterministic return, while direct project entry MUST show `0` Space links, `1` direct Space link, or an access-filtered multi-space chooser.
- **SPC-07:** Every page, count, rail item, task backlink, initiative projection, review view, and stream reconnect MUST evaluate current Space and native source grants before disclosure and return existence-safe `404` for hidden scopes.
- **SPC-08:** Proposal confirmation MUST execute inside one PostgreSQL transaction locking parent-before-child (`spaces` -> `space_discussions` -> `space_proposals` `FOR UPDATE`), acquiring ascending `projects` `FOR NO KEY UPDATE` prior to `lockProjectWriteGrant` (`createTask`, `manageTaskRelations`), and acquiring `takeGatingRelationLock(tx)` (`ADR-155`), writing unique `tasks.createdViaOperationId`, `task_relations`, mappings, receipt, and outbox events with zero partial effects on refusal.
- **SPC-09:** Reusing an `Idempotency-Key` MUST compare a canonical SHA-256 request digest (sorted keys, preserved array order) and replay the authorized receipt for matching payloads or refuse with `409 CONFLICT` (`idempotency_payload_mismatch`), while separate logical uniqueness prevents duplicate materialization across distinct keys.
- **SPC-10:** Outcome review (`accept` or `return`) MUST lock `space_initiatives` (`FOR UPDATE`), CAS `expectedReviewBasisId`, re-verify current reviewer authority and all pinned criterion evidence revisions/digests, and isolate historical accepted receipts from later amendments or rework generations.
- **SPC-11:** Upgrading a populated `0419_rework_claim_failed_crashed` PostgreSQL installation through `0420`–`0429` MUST preserve all legacy projects, tasks, personal `librarian_conversations`, `runs`, artifacts, and package attachments with zero schema drift (`db:generate`).

## Edge cases

- **EDGE-SPC-01:** Accessing a missing Space, hidden Space, or initiative whose Space membership or underlying source was revoked returns existence-safe `404` (`MaisterError("PRECONDITION")`) without leaking hidden names, counts, or keys.
- **EDGE-SPC-02:** Attempting an owner-only mutation while `owner_frozen_at` is set returns `409` (`MaisterError("CONFLICT")`, `details.reason: space_owner_frozen`), and attempting to remove the last active owner returns `409` (`last_owner_required`).
- **EDGE-SPC-03:** Confirming a proposal whose cross-project `task_relations` edge forms a cycle or exceeds `GATING_BFS_MAX_NODES = 5000` rolls back the entire confirmation transaction and returns `409` (`MaisterError("CONFLICT")`, `details.reason: gating_cycle_detected`).
- **EDGE-SPC-04:** Failing authorization or task creation on the last item of a confirmation batch rolls back all prior tasks, relations, sequence allocations, and domain events, leaving the draft intact for retry.
- **EDGE-SPC-05:** Submitting `accept` or `return` from a stale tab after rework, amendment, or candidate change fails the basis CAS with `409` (`MaisterError("CONFLICT")`, `details.reason: review_basis_stale` or `evidence_missing_or_stale`).
- **EDGE-SPC-06:** Malformed cursors, invalid `If-Match` headers, oversized payloads, or unknown body fields fail schema validation with `422` (`MaisterError("CONFIG")`).

## Linked artifacts

- [ADR-229: Shared Space scope, discussion binding, and source-gated disclosure](../decisions/adr-229.md)
- [ADR-230: Cross-repo initiative confirmation, review evidence, release qualification, and target-scoped rollout](../decisions/adr-230.md)
- [ADR-155: Cross-project task relations](../decisions/adr-155.md)
- [Space discussions analytics](space-discussions.md)
- [Coordinated release analytics](coordinated-release.md)
- [Multi-project Spaces traceability matrix](multi-project-spaces-traceability.md)
- [Product workspace analytics](product-workspace.md)
- [Multi-project Spaces screens](../screens/projects/multi-project-spaces.md)
- [Spaces domain ERD](../db/spaces-domain.md)
- [Database schema](../database-schema.md)
- [Web OpenAPI](../api/web.openapi.yaml)
- [Space discussions AsyncAPI](../api/async/space-discussions.asyncapi.yaml)
- [Error taxonomy](../error-taxonomy.md)
