# Remote project source and registration

**Status:** Partially implemented ([ADR-246](../decisions/adr-246.md)). Web registers a private origin through an eligible host and reads/writes through that host’s repository binding; upgrade/rollback and installed qualification rows (`RPS-12`, `EDGE-RPS-01`) remain `Planned` in the [acceptance matrix](remote-project-execution-traceability.md).

## Purpose

Register a private origin when only a selected supervisor can read it. A project still names one repository. The Web administrator owns creation, the machine owner controls personal access, and the workload holds credentials. Local new, existing and clone modes retain their own paths.

## Domain entities

A registration intent reserves the future project ID and binds actor, canonical locator, host, store, consent epoch, expiry and preview revision. A project source binds source kind, locator digest and source revision. A grant revision, commit SHA, export revision and checkout generation change independently. Each project operation has exactly one discovery or project owner. See the [current ERDs](../db/README.md) and [storage contract](../database-schema.md#remote-project-execution).

## State machine

These are logical transitions. The persisted owners retain their own states.

```mermaid
stateDiagram-v2
    [*] --> PendingConsent: personal
    [*] --> Inspecting: approved shared host
    PendingConsent --> Inspecting: owner approves exact scope
    Inspecting --> Failed: unavailable or invalid
    Failed --> Inspecting: shared retry
    Failed --> PendingConsent: personal retry
    Reviewed --> Inspecting: shared retry
    Reviewed --> PendingConsent: personal retry
    Reviewed --> Failed: confirmation failed or HEAD changed
    Inspecting --> Reviewed: verified manifest or absence
    Reviewed --> Committed: fresh HEAD and locked decision
    PendingConsent --> Cancelled: owner declines or creator cancels
    Inspecting --> Cancelled: revoke or cancel
    Reviewed --> Cancelled: revoke or cancel
    Failed --> Cancelled: revoke or cancel
    PendingConsent --> Expired: deadline
    Inspecting --> Expired: deadline
    Reviewed --> Expired: deadline
    Failed --> Expired: deadline
    Committed --> Bound: normal grant ACK
    Bound --> PendingBinding: replacement
    PendingBinding --> Bound: new grant ACK
```

## Process flows

This sequence shows the decision and evidence at each boundary.

```mermaid
sequenceDiagram
    actor Admin
    participant Web
    actor Owner
    participant B as Selected host
    Admin->>Web: Request preview with idempotency key
    opt Personal machine
        Owner->>Web: Open the authenticated consent link
        Web-->>Owner: Origin, actor, scope, host, store, expiry and revision
        Owner->>Web: Confirm origin digest and current epoch
    end
    Web->>B: Inspect default ref and manifest
    B-->>Web: Immutable SHA and verified decision
    Admin->>Web: Confirm current preview
    Web->>B: Observe HEAD under a fresh key
    B-->>Web: Matching proof
    Web->>Web: Lock intent and atomically create project
    Web-->>Admin: Project and pending access
    Owner->>Web: Complete applicable membership and offer
    Web->>B: Deliver approved binding
    B-->>Web: Exact revision and digest ACK
```

### Authority and lifetime

For a personal machine the requester can copy the same-origin consent link containing only the opaque intent ID. The link grants no authority. GET and POST on `/api/projects/registrations/{intentId}/consent` require the authenticated current machine owner named on the intent, even without administrator or project membership. Return only `ConsentReview`, never the manifest, project preview or credentials. A different viewer, including another administrator, gets `404 source_not_visible`. The first preview revision is 1. Under the intent lock, match path and body ID, actor, owner, host/store, locator digest, scope, expiry, epoch and revision. Reject stale decisions with `409 registration_preview_stale`. Grant increments the epoch and starts inspection. Revoke increments the epoch and cancels the uncommitted intent.

The deadline is 15 minutes from reservation. Consent and retries preserve it. Each retry increments the preview revision and clears the old preview. On personal machines it also advances the consent epoch and clears the previous grant. The owner reviews the administrator's name and email, machine label and ID, store, exact locator, scope, local expiry and revision. Declining a pending request uses the same cancellation fence as revoking a grant. After closure, only the still-enrolled owner can read the consent outcome. The response contains just the decision (`expired`, `declined`, `revoked`, `cancelled` or `committed`).

While waiting for consent or inspection the creator watches `GET /api/projects/registrations/{intentId}/stream` with the displayed state and revision. A bounded private SSE connection signals changes and expiry with a `registrationChanged` hint. The page reloads the authorized decision. Manual refresh remains available after a disconnect.

On reload the creator sees host, locator digest, consent requirement and revision. Only a reviewed intent discloses its preview and an imported project name. A committed intent returns the project ID, slug and current binding status. Failure exposes a sanitized error pair. Import uses the verified manifest name. Defaults require a nonblank name. Derive the slug server-side and reject a different confirmation slug. Include the name decision in the replay digest.

A completed inspection receipt carries the original preview and its manifest descriptor. An absent manifest uses a zero-length receipt result keyed by operation ID. Settlement may retain that witness without disclosing a preview. Web verifies the original consent and revision before transfer, application and every creator read. Only a reviewed preview is visible. A retry creates a fresh revision. A lost delivery response uses the original operation ID for lookup.

Before commitment, cancellation, revocation or expiry invalidates every late preview. Administrators may confirm a reviewed remote project. To enable execution, a project owner must separately approve the source binding and the host must acknowledge it. A selected direct supervisor that cannot produce dependency setup receipts refuses reservation when a trusted capability requires setup. The creator may invite a different personal owner after creation. An exact confirmation retry after a lost response returns the authorized existing project. A changed confirmation conflicts against the stored decision digest. On the wire, source revisions are canonical nonnegative decimal strings starting at `"0"`. Grant revisions start at `"1"`. Both fit a signed PostgreSQL bigint. Withdrawing an offer after commit leaves the project intact. A pending project has no execution authority.

Check the closed wire syntax and run `approvedGitLocator` on both peers before access. Require `user@host:path` for SCP and preserve relative semantics. Reject local paths, user passwords, HTTPS userinfo, unapproved redirects and effective destinations that disagree with the approval. Revalidate the observed HEAD outside the database transaction. A registration grant permits no setup or arbitrary browsing.

For reads, authorize the visible containing ref, commit and cursor on every page. Use the [project transfer catalog](../database-schema.md#remote-project-execution) for manifests, pages, blobs, model lists, proofs, projections and results. A descriptor grants no right to read bytes. Recheck its owner and representation before disclosure. A remote mutation binds the action-specific locator, branch or upstream to the approved target digest. An observed absence permits a null expected head. An observation failure blocks the effect. A bare cache can serve multiple projects only through separate visibility checks. A mutable checkout is exclusive to one project generation. Before changing origin obtain new consent. Invalidate old readiness, preserve historical Run evidence and settle unresolved operations before retiring the old generation. Never prune on a partial tree or an ambiguous provider reply.

## Expectations

- **RPS-01:** `projects.source_kind` (`'local'|'remote'`), nullable `repo_path` with existing uniqueness, `source_locator_digest`, `projects_source_kind_shape_ck`, `web/lib/project-source.ts`, and `maister.remote_project_source_writer = 'v1'` separate local and remote projects without fake paths or implicit conversion.
- **RPS-02:** Transport outage, revoked access, pending grant, and incomplete glob enumeration never clear `projects.repo_url`/`provider`, never bump source revision erroneously, and never retire Brain chunks/embeddings/edges.
- **RPS-03:** Every non-test `repoPath`/`maisterYamlPath` consumer — including Spaces, Evaluations, Observatory, `scheduler/handlers/{repo-delivery-scan,repo-delivery-pr-history,pr-state-scan}`, `auto-promotion/reversals`, `context-mounts`, all GC sweeps, `local-packages/publish`, `project-path-display`, `structured-ask`, operational preparation, CLI scripts, and startup — discriminates safely without substitute directories.
- **RPS-04:** `project_registration_intents` + `POST /api/projects/registrations` enforce admin authority, explicit authenticated personal-owner consent with expiry/revoke, unified `approvedGitLocator` (supporting HTTPS + SSH/SCP, rejecting local paths/credentials/redirects), and bounded default-ref/manifest proof.
- **RPS-05:** `POST /api/projects` (`mode: "remote"`) commits project, roles, runner config, and dependency declarations atomically under `withRegistrationLock` + `lockRegistrationDecision`, preserving existing `execution_host_project_offers`/`grants` ACK flow and keeping setup closed until binding ACK.
- **RPS-06:** Scoped non-Run reads serve trees, blobs, tags, visible-ref history, and diffs from B's approved source without synthetic Runs or pool debits, rechecking project grant and source revision on reply.
- **RPS-07:** Remote inspection, fetch, and managed-checkout mutations use isolated `managed_project_checkouts` (`host-state` v29) and `project_host_operations`. Source replacement advances `execution_host_source_revision`, tombstones prior grants, and preserves historical Run provenance.
- **RPS-08:** `project_config_persist_operations` and `project_config_push_intents` run checkout locks, exact file writes, commit, and separate push on B via `project_host_operations` with disjoint `repository_key` and crash recovery.
- **RPS-09:** Board, task detail, launch dialogs, settings, and repository-backed Ask options consume immutable remote reads with `readBoard`/`readRepoFiles` separation and explicit unavailable/retry UX.
- **RPS-10:** Human assessment, requalification, source wait, and `task_launch_intents` pin immutable remote content proofs and revisions without local tree hashing or remote Triager dependency.
- **RPS-11:** `project_worktree_retry_source.sql` and `project_readonly_retry_source.sql` handle `source_kind = 'remote'` with `repo_path IS NULL` while keeping local `repositorySha256` digests byte-identical.
- **RPS-12:** Additive `RPE-M1`..`RPE-M4` and SQLite v29 pass fresh, predecessor, master, and Scratch upgrades, reject unupgraded writers at PostgreSQL level, preserve L/D workflows, and support drain-first rollback.

## Edge cases

- **EDGE-RPS-01:** Refuse a pathless project at a local-only reader with `PRECONDITION`. The database rejects an undeclared writer even on another connection.
- **EDGE-RPS-02:** On failed remote inspection or partial glob enumeration return `source_unavailable`. Preserve the previous provider, index and chunks.
- **EDGE-RPS-03:** An unrelated Web directory cannot stand in for a remote project in background scans, sibling mounts or GC. Refuse unsupported use with `PRECONDITION`.
- **EDGE-RPS-04:** Missing owner approval returns `registration_consent_required`. An unapproved address returns `source_locator_unapproved`. Unreadable content never counts as an absent manifest.
- **EDGE-RPS-05:** Replay a lost commit response once. Slug or task-key collision is `CONFLICT`. A moved branch invalidates confirmation with `registration_preview_stale`.
- **EDGE-RPS-06:** Recheck visibility for tag aliases and reject an unadvertised SHA, a foreign cursor or cross-project cache reuse with `source_access_revoked`.
- **EDGE-RPS-07:** Reject stale checkout previews with `CONFLICT`. After a lost config commit response keep the lock and reconcile the original host operation before push.
- **EDGE-RPS-08:** A changed source after assessment invalidates launch with `PRECONDITION`. Do not resolve an absent path against the Web working directory.

## Linked artifacts

[Projects](projects.md) · [Config](project-config-persistence.md) · [Registration](../../web/app/api/projects/route.ts) · [Bindings](../../web/lib/execution-host/project-bindings.ts) · [Indexing](../../web/lib/brain/indexer.ts) · [Error taxonomy](../error-taxonomy.md) · [Channel](../api/execution-host-channel.openapi.yaml) · [Web](../api/web.openapi.yaml)
