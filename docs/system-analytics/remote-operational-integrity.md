# Remote operational integrity and disposal

**Status:** Implemented ([ADR-251](../decisions/adr-251.md)). All 20 integrity requirements (`ROI-01..12`, `EDGE-ROI-01..08`) are implemented and verified in the [remote operational traceability matrix](remote-operational-agents-traceability.md).

## Purpose

Own supervisor-side physical workspace integrity capture, generation advancement, read-only quiescence-gated verification, private integrity snapshot storage, canonical PostgreSQL observation projection, exclusive host-private operational worktree branches, and `diagnostic_archive` evidence preservation for operational agents and company Flows running on addressed supervisors. Local Web filesystem integrity remains governed by [operational agent lifecycle](operational-agent-lifecycle.md) and [agent preparation](agent-preparation.md).

## Domain entities

- Shared integrity core: DB-free tree/Git scanner and `WorkspaceIntegrityLimit` comparator (`runtime/operational-integrity.ts`).
- Supervisor private integrity store: SQLite `v30` tables (`operational_integrity_snapshots`, `operational_integrity_commands`, `operational_worktree_branches`) and `<stateDirReal>/operational-integrity/` (`0o700`) atomic manifest blobs.
- Canonical resource registry: `operational_workspace_resources` binding `run_id`, owner scope, role (`primary`/`context`), ordinal, `workspace_id`, host/store identity, and optional `owned_branch_ref` (see [operational persistence](../db/operational-agents-domain.md)).
- Append-only observation ledger: `operational_integrity_observations` storing verified `capture`, `advance`, and `verify` verdicts, fresh `limits_snapshot`/`limits_digest`, `receipt_digest`, and outbox sequence.
- V3 host integrity baseline: `runs.operational_integrity_baseline` (`version = 3`) validated by `operational_host_baseline_v3_valid(jsonb)` under `maister.remote_operational_writer = 'v1'`.
- Diagnostic archive evidence: supervisor-local `maister.operational.diagnosis.ndjson.v1` runtime objects (`kind = 'diagnostic'`) sealed via `sealWorkspaceOutput` and projected via `workspacePreserveCommandId`.

## State machine

This diagram shows the logical lifecycle of a host-owned operational workspace across preparation, baseline capture, materialization advance, verification, preservation, and positive disposal.

```mermaid
stateDiagram-v2
    [*] --> AdmittedPending: Host and capacity reserved
    AdmittedPending --> Prepared: stageCPrepare succeeded
    AdmittedPending --> PrepFailed: stageCPrepare rejected
    Prepared --> BaselineGen0: capture(0) clean
    Prepared --> PrepFailed: capture(0) changed or indeterminate
    BaselineGen0 --> Materialized: stageCMaterialize succeeded
    BaselineGen0 --> PrepFailed: materialize rejected
    Materialized --> ReadyGen1: advance(1) clean
    Materialized --> PrepFailed: advance(1) changed or indeterminate
    AdmittedPending --> StoppedPreExec: addressed Stop before Running
    Prepared --> StoppedPreExec: addressed Stop before Running
    BaselineGen0 --> StoppedPreExec: addressed Stop before Running
    Materialized --> StoppedPreExec: addressed Stop before Running
    ReadyGen1 --> Running: pre_create verify clean then session.create
    Running --> NeedsInput: ask_human or ACP permission
    NeedsInput --> NeedsInputIdle: checkpoint and PGID or Job retired
    NeedsInputIdle --> Running: same host C3 and pre_resume verify clean
    Running --> TerminalSettled: quiesced and terminal verify committed
    NeedsInput --> TerminalSettled: cancel and retired then Abandoned
    NeedsInputIdle --> TerminalSettled: cancel then Abandoned
    PrepFailed --> CleanupArmed: handle bound then operational_cleanup
    PrepFailed --> Disposed: no handle then reconciliation removed_at
    StoppedPreExec --> CleanupArmed: handle bound or cleanupOnly
    TerminalSettled --> CleanupArmed: Done or Failed or Abandoned armed
    CleanupArmed --> Preserving: cleanup verify and stageCPreserve
    Preserving --> Disposed: stageCRelease verified then released
    Preserving --> CleanupRetry: preserve or release failed
    CleanupRetry --> Preserving: backoff due or authorized rearm
    Disposed --> [*]
```

## Process flows

**Implemented for direct Darwin developer sessions under [ADR-253](../decisions/adr-253.md).** Web checks [isolation retirement](execution-isolation.md#commands-and-independent-authorities) independently of V3 integrity and archive evidence. An intact workspace with unknown descendants stays held. A dirty checkout needs a diagnostic archive and persisted evidence before release. Only an attributable change quarantines the agent. Installed-service qualification remains open.

This sequence shows the retained cleanup and `diagnostic_archive` preservation protocol between the Web disposition worker, PostgreSQL, and the owning remote supervisor.

```mermaid
sequenceDiagram
    autonumber
    participant GC as "operational-disposition (Web)"
    participant Web as "PostgreSQL"
    participant HostB as "Remote Supervisor B"

    GC->>Web: Claim lifecycle lock on workspaces (retention_gc)
    GC->>Web: Verify no active assignment, open HITL, or competing commands
    GC->>HostB: listSessionsForRun and workspace.integrity.verify (cleanup)
    HostB-->>GC: terminal (verdict clean, changed, or indeterminate)
    alt Run not Done or verdict not clean
        GC->>HostB: stageCPreserve (disposition=diagnostic_archive, claimId, fence)
        HostB->>HostB: Pack diagnosis NDJSON locally via sealWorkspaceOutput
        HostB-->>Web: runtime_object.available via workspacePreserveCommandId
        HostB-->>GC: terminal (dispositionId, diagnosticManifestId, evidenceDigest, proof)
    else Clean disposable
        GC->>HostB: stageCPreserve (empty_verified, clean_verified, or archive)
        HostB-->>GC: terminal (dispositionId, proof)
    end
    GC->>Web: Persist evidenceIds and preserve receipt
    GC->>HostB: stageCRelease (dispositionId, proof, claimId, fence)
    HostB->>HostB: Re-verify proof, delete expected-old branch, remove workspace and run dirs
    HostB-->>GC: terminal (removed=true, gitRegistration)
    GC->>Web: Tx set workspaces.removed_at and operational_cleanup released
```

### Physical layout and lock order

- Supervisor mounts separate immutable `workspace.realPath`, sealed `{runDir}/inputs/{manifestDigest}/` (`0o444`/`0o555`), detached `{runDir}/context/{sha256}/` (`& 0o555`), mutable runtime directories (`{runDir}/adapter-homes/`, `{runDir}/workload-results/`, logs), and private integrity storage (`{stateDirReal}/operational-integrity/`, `0o700`, unreadable by connector).
- `withOperationalResourceLocks` acquires locks in strict canonical order: deduplicated sorted repository caches, primary workspace lock (`sha256(storeId + canonicalPath)`), sorted context locks, and runtime lock.
- Before each physical scan (`capture`, `advance`, `verify`, `evidence_capture`), Web loads committed `readIntegrityCheckSettings(db)` and freezes `{ values, sources, digest, expiresAt }` into `execution_commands.payload` (`commandReceiptFamily === "workspace"`).

## Expectations

- **ROI-01:** `runtime/operational-integrity.ts` executes DB-free `O_NOFOLLOW` tree hashing, Git metadata inspection (`HEAD`, branch, reflog `historyDigest`, `indexDigest`, `indexContentDigest`, `gitIdentity`, `gitConfigDigest`, `worktreeConfigDigest`, scoped `refs`, nested `.git`), and V1/V2 comparison behind injected `FsAdapter`/`GitAdapter`/`Clock`/`IntegrityLimits`, producing byte-identical verdicts and first-limit-in-scan-order measurements to local Web `web/lib/agents/operational-integrity.ts`.
- **ROI-02:** `supervisor/src/prepare-owned-workspace.ts` and `supervisor/src/operational-integrity.ts` enforce `withOperationalResourceLocks` in strict canonical order (deduplicated sorted repo caches, primary lock keyed by `sha256(storeId + canonicalPath)`, sorted context locks, runtime lock), enforce hardened cache Git protocol policy (`protocol.allow=never` allowing `https`/`ssh`/`file`, `fetch.fsckObjects=true`, `maintenance.auto=false`) and repository-local `insteadOf`/`pushInsteadOf`/`pushurl` tamper checks (while preserving operator-configured host-account `HOME/.gitconfig` rewrites), and atomically roll back newly created uncommitted checkouts/branches if `assertOwner()` throws before `rejected` commit.
- **ROI-03:** Supervisor SQLite `v30` (`operational_integrity_snapshots`, `operational_integrity_commands`, `operational_worktree_branches`) and `supervisor/src/operational-integrity-store.ts` store full baseline manifests strictly outside workspace/input/context/adapter-home mounts under `<stateDirReal>/operational-integrity/` (`0o700`) via atomic `.tmp` + `fsync` + `rename` + SHA-256 verification, sweeping orphan `.tmp` on boot and preserving `assertSupportedHostStore` rejection of legacy isolation-pilot tables.
- **ROI-04:** `sendWorkspaceIntegrityCommand` (`workspace.integrity.v1`) and opt-in `GET /capabilities` `operationalWorkspace` (negotiated via `x-maister-operational-workspace: 1` + `x-maister-capability-profile: 2` across all 6 `ALLOWED_CAPABILITY_KEYS` / `stripStaleCapabilityEvidenceSql` sites) maintain strict 3-way channel schema parity, keep `MAX_HOST_OPERATIONS <= 128` (`90` workload / `96` hello) and `directOnly = 6`, raise connector `replyLimit` to `16384`, and never send unsolicited fields to legacy decoders.
- **ROI-05:** `POST /v1/workspaces/:id/integrity/capture` (gen 0, pre-materialize, pristine empty or exact pinned HEAD) and `/advance` (gen `N -> N+1` CAS, verifying exact `workspace.realPath` delta, `inputs/{manifestDigest}/`, and every `<runDir>/context/{digest}/` at pinned SHA) commit `accepted` before `202` + `Location` and emit bounded (`<= 16 KiB`) `workspace.command.terminal` outbox receipts without touching agent-writable storage.
- **ROI-06:** `POST /v1/workspaces/:id/integrity/verify` is strictly read-only (never advances generation), enforces full zero-`session_process_obligations` quiescence on `pre_create`/`post_checkpoint`/`pre_resume`/`terminal`/`cleanup`, enforces idle-session quiescence (zero active `session.prompt` / `workspace.run` / `operation_claim_id`) on `pre_prompt`, rejects expired `limits.expiresAt` before physical scanning, and separates attributable `changed` from non-attributable `indeterminate`.
- **ROI-07:** Supervisor enforces command idempotency (`commandId` + canonical `request_sha256` yielding exact replay or `409 CONFLICT`), stale assignment-epoch fencing (`409 assignment_fenced`), workspace generation CAS, and V3 sibling-ref isolation (tracking `HEAD` and owned `refs/heads/maister-op/{runId}` only, so concurrent Flows in the shared repo cache never trigger false conflicts).
- **ROI-08:** Migration `OA` (`0541`) adds `operational_workspace_resources`, append-only `operational_integrity_observations`, `execution_commands_kind_check` (+3 integrity kinds classified `"workspace"` in `commandReceiptFamily`), `operational_host_baseline_v3_valid()` (keeping top-level `head`/`branch` for `qualification.ts:863`), V3 advance verification in `guard_operational_run_snapshot`, `maister.remote_operational_writer = 'v1'`, and fresh per-inspection `readIntegrityCheckSettings(db)` limit snapshots stored directly in `execution_commands.payload` (zero `execution_command_requests` misuse).
- **ROI-09:** Direct, outbound WSS, and outbound HTTPS poll transports deliver `sendWorkspaceIntegrityCommand` through the unified Stage C ledger (`command-authority.ts` accepting active assignments or released+claimed retained assignments for `cleanup` verify), treating HTTP/control timeouts as wait budgets only so scans up to `240s` stay pending and reconcile identically via `GET /v1/commands/:id`.
- **ROI-10:** `web/lib/execution-host/operational-integrity.ts` and `web/lib/execution-host/events/workspace-prepare-projector.ts` verify `hostKey`, `storeId`, `bootId`, assignment/claim fence, `workspaceHandle`, `workspaceGeneration`, and `receiptDigest` before appending `operational_integrity_observations`, advancing V3 `runs.operational_integrity_baseline` under CAS, and acknowledging supervisor private blobs (`acked_at`) only after PostgreSQL commit.
- **ROI-11:** Migration `OD` (`0542`) and `supervisor/src/operational-evidence-pack.ts` add `disposition: "diagnostic_archive"` (`preservation_outcome = 'diagnostic_archived'`) sealing `maister.operational.diagnosis.ndjson.v1` packs locally via `sealWorkspaceOutput` (`kind: "diagnostic"`, budgets `1/8/256/384 MiB`, `64` reflog heads, zero remote push), project them via a 5th `catalogueContentIntent` branch (`workspacePreserveCommandId`) in `runtime-object-projector.ts`, dispose workspace + `{runDir}/{inputs,context,adapter-homes,workload-results}` on `stageCRelease`, and support handle-less disposal receipt reconciliation after failed `stageCPrepare`.
- **ROI-12:** `workspace.prepare.branch.v1` creates an exclusive host-private branch (`refs/heads/maister-op/{runId}` via `git worktree add -b`) for operational `ownWorktree`, records it in `operational_worktree_branches` and `operational_workspace_resources.owned_branch_ref`, deletes it with expected-old SHA on `stageCRelease` without touching foreign refs or shared checkouts, and enforces `operational_delivery_forbidden` in `guard_retained_workspace_publication` and `workbench-lifecycle/service.ts` for non-`retention_gc` actions.

## Edge cases

- **EDGE-ROI-01:** Symlink leaf under managed root, replaced ancestor between prepare and lock, cache-local `insteadOf`/`pushInsteadOf` tampering, or `assertOwner()` throwing after `git worktree add` fails closed (`PRECONDITION` / `operational_preparation_path_unsafe`) with zero orphaned checkout/branch and without self-deadlocking duplicate cache locks, while operator-configured host-account `HOME/.gitconfig` `insteadOf` mirrors to approved protocols continue to resolve cleanly.
- **EDGE-ROI-02:** Crash before atomic rename leaves `.tmp` ignored and swept on boot; missing/corrupted private integrity blob returns `indeterminate` (never `clean` or auto-recapture); legacy isolation-pilot tables fail store startup closed; populated `v29 -> v30` preserves existing rows.
- **EDGE-ROI-03:** Direct SQL tampering with `operational_integrity_observations`, `workspace.materialize` before `capture(0)`, `session.create` at `generation = 0`, baseline V1/V2 to V3 switching, missing `maister.remote_operational_writer = 'v1'`, or `workspace.prepare`/`materialize`/`integrity.{capture,advance}` under specialist cancellation fails with SQLSTATE `23514`; populated `0540 -> 0541` preserves all V1/V2 runs.
- **EDGE-ROI-04:** Control wait timeout on a slow scan (`<= 240s`), dropped WSS/HTTPS reply, or lease/credential rotation reconciles the original `commandId` without double-execution; unclaimed released assignment is rejected for `cleanup` verify (`PRECONDITION`); changed payload under an existing `commandId` returns `409 CONFLICT`.
- **EDGE-ROI-05:** Duplicate/out-of-order `workspace.command.terminal` events project once; forged `hostKey`/`storeId`/foreign receipt or stale `bootId` is rejected; superseded assignment receipts record historical evidence without mutating the active baseline; Web + supervisor restart during scan recovers via outbox replay and `GET /v1/commands/:id`.
- **EDGE-ROI-06:** Exceeding `384 MiB` encoded, `256 MiB/file`, `64` reflog heads, or hitting `file_race` during `diagnostic_archive` aborts `stageCRelease` (`operational_evidence_limit` / `operational_evidence_race`) and retains workspace intact; lagging `runtime_object.available` arriving after `stageCRelease` sets `workspaces.removed_at` still projects cleanly; direct SQL rejects `removed_at` without matching `diagnosticManifestId`/`proof` (except terminal failed `stageCPrepare` with `execution_workspace_id IS NULL`).
- **EDGE-ROI-07:** Preexisting operational branch ref is refused asynchronously (`202` accepted followed by `phase: "rejected"` with `PRECONDITION` / `workspace_rejected`, never overwritten); mutated owned branch triggers `operational_owned_refs_changed`; concurrent Flow/delivery branch creation in the shared cache never triggers false `operational_repository_conflict`; operational `workspace.publish` / `workspace.sync` / `workspace.publication` / promotion raises `operational_delivery_forbidden`.
- **EDGE-ROI-08:** Tampering any `<runDir>/context/{digest}/` during execution or while parked triggers `changed` (`operational_context_integrity_refused`), quarantine, and context `diagnostic_archive` preservation; `stageCRelease` removes all context worktrees and runs `git worktree prune` on each sibling cache repo.

## Linked artifacts

- [ADR-251](../decisions/adr-251.md) · [Remote operational execution](remote-operational-execution.md) · [Remote operational company](remote-operational-company.md) · [Traceability matrix](remote-operational-agents-traceability.md)
- [Operational lifecycle](operational-agent-lifecycle.md) · [Agent preparation](agent-preparation.md) · [Execution hosts](execution-hosts.md) · [Runtime objects](execution-runtime-objects.md)
- [Supervisor OpenAPI](../api/supervisor.openapi.yaml) · [Stage C workspace schema](../api/stage-c-workspace.schema.yaml) · [Remote operational profile](../api/remote-operational-execution.schema.yaml) · [Execution-host channel](../api/execution-host-channel.openapi.yaml) · [Error taxonomy](../error-taxonomy.md) · [Operational persistence](../db/operational-agents-domain.md)
- Source seams: [host-state.ts](../../supervisor/src/host-state.ts) · [prepare-owned-workspace.ts](../../supervisor/src/prepare-owned-workspace.ts) · [workspace-archive.ts](../../supervisor/src/workspace-archive.ts) · [workspace-output-object.ts](../../supervisor/src/workspace-output-object.ts) · [operational-integrity.ts](../../web/lib/agents/operational-integrity.ts) · [runtime-object-projector.ts](../../web/lib/execution-host/events/runtime-object-projector.ts)
