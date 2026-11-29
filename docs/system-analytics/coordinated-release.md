# Coordinated release

**Status:** Pinned matrix evaluation, scoped claims, and installed-result review are implemented and exercised with local qualification. External deployment uses a separately enrolled target and independent readback. [ADR-230](../decisions/adr-230.md) and the [Multi-project Spaces traceability matrix](multi-project-spaces-traceability.md) record the contract and verified evidence.

## Purpose

Coordinated release governs `release_coupled` cross-repository initiatives by separating deliverable-only outcomes from deployment-coupled agreements, pinning exact baseline and candidate builds, qualifying final and intermediate version combinations through isolated behavioral checks, serializing target steps over overlapping installation scopes, reconciling native or external observations, and binding joint acceptance to verified installed state.

## Domain entities

- **Release target** (`space_release_targets`, `0425`): enrolled `native_project_package` (bound to a controlled MAIster project attachment) or `external_environment` target with tier, expected package/component identity, and observer trust configuration.
- **Release set** (`space_release_sets`, `0425`): immutable candidate tuple bound to an initiative's `agreement_revision`, pinning baseline/candidate commit SHAs, annotated tags, peeled SHAs, SHA-256 material digests, environment, contract version, and allowed rollout sequence.
- **Compatibility matrix cell and check** (`space_release_matrix_cells`, `space_release_checks`, `0425`): individual combination observation (`current/current`, `candidate/current`, `current/candidate`, `candidate/candidate`, or declared dependency-graph transitions) paired with isolated executable behavioral checks.
- **Release step and dependency** (`space_release_steps`, `space_release_step_dependencies`, `0426`): ordered rollout step (`ready -> claimed -> dispatched -> verifying -> verified | failed | held`) linked to target, expected ref, and predecessor DAG edges.
- **Installation scope claim** (`space_release_claims`, `0426`): database-enforced mutual-exclusion lease (`UNIQUE (target_id) WHERE claim_state = 'active'`, `UNIQUE (native_attachment_id) WHERE claim_state = 'active' AND native_attachment_id IS NOT NULL`, and `UNIQUE (deployment_scope_key) WHERE claim_state = 'active'`) with `lease_epoch` preventing concurrent mutations across initiatives or Spaces targeting the same native or `external_environment` deployment.
- **Step attempt and observation receipt** (`space_release_step_attempts`, `space_release_observations`, `0426`): durable intent/effect ledger and append-only native or external observer readbacks (`verified | mismatch | failed`) required before step settlement or joint acceptance.

## State machine

Qualification evaluates target success separately from rollout continuity so a passing final pair with zero safe intermediate pairs holds release (`A07`).

```mermaid
stateDiagram-v2
    [*] --> Pending: createReleaseSet (pinned baseline + candidates)
    Pending --> Qualified: target passes AND >= 1 safe transition path passes
    Pending --> TargetFailed: target cell fails -> hold release
    Pending --> NoSafeOrder: target passes AND all intermediate paths fail -> hold release
    Pending --> Held: missing/expired check or dependency cap exceeded
    Qualified --> Pending: SHA / tag / digest / agreement revision changed (dependent cells invalidated)
```

Each release step serializes over its overlapping installation scope, executes slow I/O outside the database transaction, reconciles unknown outcomes via independent readback, and fences late callbacks (`A08`).

```mermaid
stateDiagram-v2
    [*] --> Ready: predecessor steps verified
    Ready --> Claimed: acquire space_release_claims + commit intent + lease_epoch
    Claimed --> Dispatched: execute native adoption or await external/observer effect
    Dispatched --> Verified: independent readback matches expected_ref/digest
    Dispatched --> Unknown: timeout / lost reply / crash before ack
    Dispatched --> Failed: effect rejected or mismatch observed
    Unknown --> Verified: readback reconciles new state
    Unknown --> Ready: readback proves unchanged prior state (retryable)
    Unknown --> Skipped: requested restore independently verifies prior installation
    Unknown --> Held: target unobservable or mixed indeterminate state
    Claimed --> Held: unsupported external target (missing_target_observer)
```

## Process flows

Qualifying a two-repo release set executes four isolated checks (`current/current`, `candidate/current`, `current/candidate`, `candidate/candidate`) against real checkouts and `web/lib/packages/attach.ts` / `engine-version.ts` rather than static manifest tags (`A07`, `E08`).

```mermaid
flowchart TD
    Pin[Pin baseline & candidate SHAs, peeled tags, material digests] --> Eval4[Run 4 isolated behavioral checks]
    Eval4 --> Target{Candidate/Candidate passes?}
    Target -->|No| HoldTarget[Hold release: target_cell_failed]
    Target -->|Yes| Interm{Either intermediate path safe?}
    Interm -->|No| HoldOrder[Hold release: no_safe_release_order; propose backward-compat candidate]
    Interm -->|Yes| PersistOrder[Persist legal step DAG e.g. maister -> maister-plugins -> verify]
```

Executing and reconciling a release step holds an overlapping installation lease while committing intent, performing the effect outside the transaction, and verifying readback before finalizing (`A08`, `E09`).

```mermaid
sequenceDiagram
    participant Op as Release Operator
    participant Ledger as Release Steps Service
    participant DB as PostgreSQL
    participant Target as Native Attach / External Observer
    Op->>Ledger: Dispatch next legal step (expectedRevision, Idempotency-Key)
    Ledger->>DB: BEGIN - lock overlapping targets, insert space_release_claims, commit intent + lease_epoch
    DB-->>Ledger: COMMIT
    Ledger->>Target: Execute native package adoption (attach.ts) or record external wait
    Target-->>Ledger: Effect reply or timeout/lost response
    Ledger->>Target: Independent readback (captureLaunchPackageFence / observer state)
    Ledger->>DB: BEGIN - verify lease_epoch and current authority, insert observation, finalize step
    DB-->>Op: 200 / 202 verified, retryable, or held
```

Matrix qualification records the current and candidate pairs separately from continuity. The four cells are always evaluated for a two-project set. For larger sets the request declares up to 16 complete component orders, bounded to 64 unique combinations. Missing, stale, or unobserved inputs hold qualification. A guarded refusal is retained as a behavior witness and makes that combination unsafe to install.

The Engineering Space opens an initiative-specific matrix. The output identifies the checked platform SHA, actual engine version, peeled package SHA, and material fingerprint with the check time. Product displays the installation requirement and links to Engineering when more detail is needed.

### Target reconciliation

Release steps use an exclusive installation-scope claim with a lease epoch. The claim transaction commits the observed prior state and operation identity before dispatch. Native adoption rechecks that lease inside the package mutation transaction and independently verifies cached material and the effective dependency generation afterward. The native adapter requires an already reviewed and trusted install. It keeps package trust and flow enablement with the existing native controls.

External delivery uses a deployment-operator-owned registration keyed by the normalized deployment scope. `MAISTER_SPACE_RELEASE_OBSERVERS` maps scope keys to an independently operated HTTPS readback endpoint, enrolled principal ID, and optional read-only bearer credential. Loopback HTTP is allowed for a disposable `dev` target. The endpoint identifies the same scope, installed ref, digest and observation time. Session and bearer notification routes require that enrolled principal and compare against a fresh readback. Observation rows are append-only. The system sweep reconciles expired claims under the original operator's current grant and never repeats an external effect based only on elapsed time.

An authorized restore records `restore_pending` on the claimed step before contacting the target. The step remains `unknown` while readback shows candidate or indeterminate state. Forward adoption is fenced and the system sweep uses the same restore intent. Fresh readback of the captured prior ref, digest, and native installation identity records the restore, marks the step `skipped`, and holds the release. External operators restore the deployment through their own controls.

### Review of the installed result

When the final step verifies, its immutable readbacks and exact qualified order are sealed into a new review generation. The current reviewer must still have access to the agreed scope and the exact product samples. On decision, the application re-reads each native or external target and compares the current ref, material digest, effective generation and observer identity with the sealed receipt. Any mismatch holds review. An earlier accepted or returned decision retains its original references and is subject to current read authority. A return requires fresh proof for the affected outcome and invalidates the previous installed review generation.

## Delivery policy and coupled vs. uncoupled examples

- **Minimum release target policy (`T01`, `T21`, `T22`):** The first automatic write adapter is **exclusively** native package adoption on a controlled MAIster project (`web/lib/packages/attach.ts`: `installPackageRevision`, `attachPackage`, `upgradeAttachment`, `changeLaunchPackage`, `captureLaunchPackageFence`). Platform rollout, remote tag publication, registry push, and external deployment accept only authenticated or signed observations from an enrolled read-only observer or CI producer validated against independent readback; unsupported targets default to **`held`** with named missing observation (`missing_target_observer`).
- **Release-coupled example (`release_coupled`):** The `atlas` package declaring `compat.engine_min: "4.2"` and preserving read-only access to historical runs (narrative fixture; executable tests use real pinned checkouts and `MAISTER_ENGINE_VERSION`). Requires 2×2 qualification, safe rollout ordering (`maister` before `maister-plugins`), observed installation readbacks, and proof of both old-engine refusal UX and compatible launch behavior before acceptance.
- **Deliverable-only example (`deliverable_only`):** The independent `export wording` initiative. Uses its own discussion, native tasks, and pinned artifact/text sample evidence, completes review with zero release set or deployment witness, and stays completely isolated from `atlas` (`J5`).

## Refusal reason taxonomy

| `details.reason` (`CRL`) | HTTP / Code | Trigger condition |
| --- | --- | --- |
| `no_safe_release_order` | `409 CONFLICT` | Final `candidate/candidate` cell passes, yet all evaluated intermediate transitions fail |
| `target_cell_failed` | `409 CONFLICT` | Final `candidate/candidate` compatibility check failed |
| `overlapping_release_in_flight` | `409 CONFLICT` | Active claim exists on target, native attachment, or `deployment_scope_key` |
| `missing_target_observer` | `409 CONFLICT` | External target lacks enrolled observer / readback capability; step held |
| `effect_outcome_unknown` | `409 CONFLICT` | Timeout or lost reply leaves step `unknown` pending independent readback |
| `lease_fenced` | `409 CONFLICT` | Stale `leaseEpoch` dispatch, finalize, or late callback refused |
| `release_ref_mismatch` | `409 CONFLICT` | Observed ref, peeled SHA, or material digest disagrees with pinned expectation |
| `release_target_disabled` | `409 CONFLICT` | Claim or dispatch targeted a disabled `space_release_targets` row |

## Expectations

- **CRL-01:** A confirmed initiative MUST retain an immutable `deliverable_only` or `release_coupled` scope discriminator so deliverable-only reviews never fabricate release sets and release-coupled reviews never accept without installed-state witnesses.
- **CRL-02:** A release set MUST pin exact server-resolved baseline and candidate commit SHAs, peeled annotated tag SHAs, SHA-256 material digests, environment, contract version, and agreement revision.
- **CRL-03:** Qualification MUST record target pass and intermediate transition safety separately, holding the release when the target fails (`target_cell_failed`) or when all evaluated transition paths fail (`no_safe_release_order`), and holding graphs exceeding declared dependency coverage limits.
- **CRL-04:** Isolated behavioral qualification checks MUST invoke `web/lib/flows/engine-version.ts`, `web/scripts/validate-package-compatibility.ts`, `web/lib/packages/manifest.ts`, and `web/lib/packages/attach.ts` against real pinned candidate bytes with zero write credentials.
- **CRL-05:** Any change to a pinned commit SHA, package material digest, target configuration, criterion contract, or agreement revision MUST invalidate only dependent matrix cells, release steps, and review bases (`A09`).
- **CRL-06:** Overlapping installation scope claims (`space_release_claims`) MUST enforce DB-level mutual exclusion across all initiatives and Spaces via `space_release_claims_active_target_uq`, `space_release_claims_active_attachment_uq`, and canonical `deployment_scope_key` uniqueness (`space_release_claims_active_scope_uq`) before committing any step intent.
- **CRL-07:** Release step dispatch MUST commit intent and `lease_epoch` in a short transaction, execute slow I/O outside the transaction, re-verify state via independent readback before finalizing, and fence late callbacks with `409` (`lease_fenced`).
- **CRL-08:** Native package adoption (`T21`) MUST preserve separate trust, activation, and enablement decisions and confirm `effective_generation` and `resolved_revision` readback via `captureLaunchPackageFence` before marking the step `verified` (`release_ref_mismatch` on mismatch).
- **CRL-09:** External deployment targets MUST accept observations only from enrolled read-only observers or authenticated `/api/v1/ext/spaces/{spaceId}/release-steps/{stepId}/observations` (`spaces:release:observe`, excluding `agent`, `librarian`, and `space_librarian` tokens) and session `/api/release-sets/{releaseSetId}/steps/{stepId}/observations` producers verified against independent readback, and unsupported targets MUST default to `held` (`missing_target_observer`).
- **CRL-10:** Joint acceptance of a `release_coupled` initiative MUST re-verify the frozen criterion basis, legal transition order, and final verified `space_release_observations` under current reviewer authority (`T23`).

## Edge cases

- **EDGE-CRL-01:** Two initiatives or Spaces targeting the same native attachment or `external_environment` (`deployment_scope_key`) racing on step claim collide on `space_release_claims_active_target_uq`, `space_release_claims_active_attachment_uq`, or `space_release_claims_active_scope_uq` and return `409` (`MaisterError("CONFLICT")`, `details.reason: overlapping_release_in_flight`).
- **EDGE-CRL-02:** A process crash or lost response after an effect leaves the step in `unknown` (`effect_outcome_unknown`) until independent readback proves either new state (`verified`), unchanged prior state (retryable), or mixed indeterminate state (`held`).
- **EDGE-CRL-03:** Revoking the operator's `managePackages` or Space permission mid-flight blocks step finalization or continuation with `403`/`404` and keeps unverified state `held`.
- **EDGE-CRL-04:** Submitting a new candidate digest or amending the initiative agreement immediately marks prior dependent matrix cells and pending steps stale (`stale_revision`), preventing acceptance from an obsolete browser tab.
- **EDGE-CRL-05:** Attempting to dispatch an external deployment step without an enrolled observer or target readback capability keeps the step `held` (`missing_target_observer`) without failing unrelated `deliverable_only` or native work.

## Linked artifacts

- [ADR-230: Cross-repo initiative confirmation, review evidence, release qualification, and target-scoped rollout](../decisions/adr-230.md)
- [Multi-project Spaces analytics](multi-project-spaces.md)
- [Multi-project Spaces traceability matrix](multi-project-spaces-traceability.md)
- [Packages analytics](packages.md)
- [Stand maintenance analytics](stand-maintenance.md)
- [Spaces domain ERD](../db/spaces-domain.md)
- [Web OpenAPI](../api/web.openapi.yaml)
- [External operations OpenAPI](../api/external/operations.openapi.yaml)
- [Multi-project Spaces screens](../screens/projects/multi-project-spaces.md)
- [Error taxonomy](../error-taxonomy.md)
