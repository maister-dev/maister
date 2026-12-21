# Coordinated release

**Status:** Pinned matrix evaluation, scoped claims, and installed-result review are implemented and exercised with local qualification. External deployment uses a separately enrolled target and independent readback. [ADR-230](../decisions/adr-230.md) and the [Multi-project Spaces traceability matrix](multi-project-spaces-traceability.md) record the contract and verified evidence.

## Purpose

Coordinated release governs `release_coupled` cross-repository initiatives by separating deliverable-only outcomes from deployment-coupled agreements, pinning exact baseline and candidate builds, qualifying final and intermediate version combinations through isolated behavioral checks, serializing target steps over overlapping installation scopes, reconciling native or external observations, and binding joint acceptance to verified installed state.

## Domain entities

- **Release target** (`space_release_targets`, `0425`): enrolled `native_project_package` (bound to a controlled MAIster project attachment) or `external_environment` target with tier, expected package/component identity, and observer trust configuration.
- **Release set** (`space_release_sets`, `0425`): immutable candidate tuple bound to an initiative's `agreement_revision`, pinning baseline/candidate commit SHAs, annotated tags, peeled SHAs, SHA-256 material digests, environment, contract version, and allowed rollout sequence.
- **Compatibility matrix cell and check** (`space_release_matrix_cells`, `space_release_checks`, `0425`): individual combination observation (`current/current`, `candidate/current`, `current/candidate`, `candidate/candidate`) paired with isolated executable behavioral checks. Migration `0429` records the current qualification generation on the release set and each receipt.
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
    Qualified --> Pending: owner requests a fresh qualification generation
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

Matrix qualification records the current and candidate pairs separately from continuity. The supported topology contains one platform repository and one package repository. Both tuples keep the same project identities and package name. The package source commit equals the peeled tag commit. Larger dependency graphs require a qualification producer that attests every component. Missing, stale, or unobserved inputs hold qualification. A guarded refusal is retained as a behavior witness and makes that combination unsafe to install.

The Engineering Space opens an initiative-specific matrix. The output identifies the checked platform SHA, actual engine version, peeled package SHA, and material fingerprint with the check time. Product displays the installation requirement and links to Engineering when more detail is needed.

The pinned qualification harness requires `MAISTER_SPACE_EXPECTED_OUTCOMES` in row order: baseline platform with each package version, then candidate platform with each package version. For the 3.13.0/3.15.0 and `rah/v1.0.9`/`rah/space-boundary-v1` engine boundary, the expected results are `passed,guarded_refusal,passed,passed`.

An owner-requested recheck increments the generation and clears the current cell verdicts. Set `MAISTER_SPACE_QUALIFICATION_GENERATION` to the returned `qualificationGeneration` and run the isolated checks again. An imported result must name that generation and have executed after `qualificationRequestedAt`. The initial generation is 1 and has no recheck timestamp.

### Target reconciliation

Release steps use an exclusive installation-scope claim with a lease epoch. The claim transaction commits the observed prior state and operation identity before dispatch. Native adoption and restore recheck the live Space role, current agreement, active enrollment, project grants, and exact lease before package staging writes and the final mutation. The native adapter requires an already reviewed and trusted install. It retains the existing package trust and flow enablement controls and independently verifies cached material and the effective generation after adoption.

External delivery uses a deployment-operator-owned registration keyed by the normalized deployment scope. `MAISTER_SPACE_RELEASE_OBSERVERS` maps scope keys to an independently operated HTTPS readback endpoint, enrolled principal ID, and optional read-only bearer credential. Loopback HTTP is allowed for a disposable `dev` target. The endpoint identifies the same scope, installed ref, digest and observation time. Session and bearer notification routes require that enrolled principal and compare against a fresh readback. Observation rows are append-only. The system sweep uses the original operator’s current authority or a current Space owner with the required project grants. It rotates through expired claims, retains one automatic mismatch per claim, and releases the scope only after conclusive readback. An external notification must name the active lease epoch. A negative observer verdict cannot verify a step.

The `space_release_observe` tool accepts an exact `spaces:release:observe` grant from the registered observer. A project-bound user token must match the step project. Keep the original token, step, operation key and evidence for retries. The server retains historical keys with their recorded token and qualifies new keys before the immutable write. HTTP 201 means recorded. Inspect `verdict` and `stepStatus` independently. A replay reports the original evidence without authorizing another lease or release.

An authorized restore records `restore_pending` on the claimed step before contacting the target. The step remains `unknown` while readback shows candidate or indeterminate state. Forward adoption is fenced and the system sweep uses the same restore intent. Fresh readback of the captured prior ref, digest, and native installation identity records the restore, marks the step `skipped`, and holds the release. After expiry, a Space owner with current release grants can record or resume a restore. External operators restore the deployment through their own controls. Native adoption renews the reservation for the authorized recovery operator while the recorded restore intent fences forward deployment.

Retirement, withdrawal, amendment, or loss of qualification can block rollout while a claim remains active. The assigned operator with current Space contribution and target project grants, or a current Space owner with target project grants, can reconcile the exact existing claim. Conclusive readback can record the observed effect and release the installation scope. Frozen recovery cannot enable successors or seal acceptance. Native restoration requires current writable scope.

### Review of the installed result

When the final step verifies, its immutable readbacks, exact qualified order, qualification generation, and current check receipt IDs are sealed into a new review generation. A fresh qualification creates a new basis for an installed release. Exact product samples remain eligible when the installation receipts are unchanged. The current reviewer must still have access to the agreed scope and the exact product samples. On decision, the application re-reads each native or external target and compares the current ref, material digest, effective generation and observer identity with the sealed receipt. Any mismatch holds review. An earlier accepted or returned decision retains its original references and is subject to current read authority. A return requires fresh proof for the affected outcome and invalidates the previous installed review generation.

## Delivery policy and coupled vs. uncoupled examples

- **Minimum release target policy (`T01`, `T21`, `T22`):** The first automatic write adapter is **exclusively** native package adoption on a controlled MAIster project (`web/lib/packages/attach.ts`: `installPackageRevision`, `attachPackage`, `upgradeAttachment`, `changeLaunchPackage`, `captureLaunchPackageFence`). Platform rollout, remote tag publication, registry push, and external deployment accept only authenticated or signed observations from an enrolled read-only observer or CI producer validated against independent readback; unsupported targets default to **`held`** with named missing observation (`missing_target_observer`).
- **Release-coupled example (`release_coupled`):** The `atlas` package declaring `compat.engine_min: "4.2"` and preserving read-only access to historical runs (narrative fixture; executable tests use real pinned checkouts and `MAISTER_ENGINE_VERSION`). Requires 2×2 qualification, safe rollout ordering (`maister` before `maister-plugins`), observed installation readbacks, and proof of both old-engine refusal UX and compatible launch behavior before acceptance.
- **Deliverable-only example (`deliverable_only`):** The independent `export wording` initiative. Uses its own discussion, native tasks, and pinned artifact/text sample evidence, completes review with zero release set or deployment witness, and stays completely isolated from `atlas` (`J5`).

## Refusal reason taxonomy

| `details.reason` (`CRL`) | HTTP / Code | Trigger condition |
| --- | --- | --- |
| `incomplete_qualification` | `409 CONFLICT` | The release lacks matching current-generation receipts for all combinations |
| `stale_revision` | `409 CONFLICT` | A report predates the current qualification request or names an older generation |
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
- **CRL-03:** Qualification MUST record target pass and intermediate transition safety separately. It MUST hold the release when the target fails (`target_cell_failed`) or all evaluated transition paths fail (`no_safe_release_order`). New release sets outside the supported two-project topology MUST be refused.
- **CRL-04:** Isolated behavioral qualification checks MUST invoke `web/lib/flows/engine-version.ts`, `web/scripts/validate-package-compatibility.ts`, `web/lib/packages/manifest.ts`, and `web/lib/packages/attach.ts` against real pinned candidate bytes with zero write credentials.
- **CRL-05:** Any change to a pinned commit SHA, package material digest, target configuration, criterion contract, or agreement revision MUST invalidate dependent matrix cells, release steps, and review bases (`A09`). Recheck MUST fence obsolete qualification receipts and bind review to the current receipt IDs.
- **CRL-06:** Overlapping installation scope claims (`space_release_claims`) MUST enforce DB-level mutual exclusion across all initiatives and Spaces via `space_release_claims_active_target_uq`, `space_release_claims_active_attachment_uq`, and canonical `deployment_scope_key` uniqueness (`space_release_claims_active_scope_uq`) before committing any step intent.
- **CRL-07:** Release step dispatch MUST commit intent and `lease_epoch` in a short transaction, execute slow I/O outside the transaction, re-verify state via independent readback before finalizing, and fence late callbacks with `409` (`lease_fenced`).
- **CRL-08:** Native package adoption (`T21`) MUST preserve separate trust, activation, and enablement decisions and confirm `effective_generation` and `resolved_revision` readback via `captureLaunchPackageFence` before marking the step `verified` (`release_ref_mismatch` on mismatch).
- **CRL-09:** External deployment targets MUST accept observations only from enrolled read-only observers or authenticated `/api/v1/ext/spaces/{spaceId}/release-steps/{stepId}/observations` (`spaces:release:observe`, excluding `agent`, `librarian`, and `space_librarian` tokens) and session `/api/release-sets/{releaseSetId}/steps/{stepId}/observations` producers verified against independent readback, and unsupported targets MUST default to `held` (`missing_target_observer`).
- **CRL-10:** Joint acceptance of a `release_coupled` initiative MUST re-verify the frozen criterion basis, legal transition order, and final verified `space_release_observations` under current reviewer authority (`T23`).

## Edge cases

- **EDGE-CRL-01:** Two initiatives or Spaces targeting the same native attachment or `external_environment` (`deployment_scope_key`) racing on step claim collide on `space_release_claims_active_target_uq`, `space_release_claims_active_attachment_uq`, or `space_release_claims_active_scope_uq` and return `409` (`MaisterError("CONFLICT")`, `details.reason: overlapping_release_in_flight`).
- **EDGE-CRL-02:** A process crash or lost response after an effect leaves the step in `unknown` (`effect_outcome_unknown`) until independent readback proves either new state (`verified`), unchanged prior state (retryable), or mixed indeterminate state (`held`).
- **EDGE-CRL-03:** Revoking the operator's `managePackages` or Space permission mid-flight blocks subsequent native staging and mutation as well as finalization by that operator. A current, authorized operator can reconcile the frozen claim by independently observing the target.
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
