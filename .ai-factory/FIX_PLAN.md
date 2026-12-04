# Fix Plan: Stage D review remediation

**Created** 2026-12-04 14:01 MSK  
**Problem** Local Stage D qualification passed on the reviewed branch, but the branch review exposed compatibility, recovery, placement, operator UX, and qualification failures outside those fixtures.  
**Scope** All 29 findings from the review of `073159c05`, checked against the rebased branch at `9dad4e7cb`. The integration target is master `9debf605a`. Product requirements and external gates are in the [Stage D plan](plans/feature-stage-d-supervisor-enrollment-placement.md) and the [Stage D traceability matrix](../docs/system-analytics/execution-host-stage-d-traceability.md).

## Analysis

The migration and ADR collisions in finding 01 were addressed during the rebase. Stage D now follows master migration `0456_attention_activity_scope` as migrations 0457–0481 and uses ADR-238. Drizzle detected no pending schema changes. The populated upgrade and migration CLI integration cases passed. Keep a final verification item for this finding because history, the journal and the combined schema are release inputs.

The other findings cross six ownership boundaries. Registry writes lack a combined compatibility declaration. The gateway and supervisor infer continuity from connection identity and too little durable evidence. Admission has parallel variants for direct and enrolled hosts with inconsistent predicates. Board v2 receipts lose lifecycle information needed to continue operating the request. The inventory has time-dependent projections without corresponding refreshes. Contract tests compare mirrors, and qualification can validate a report without validating the effects it claims.

The rebase also exposed newer master operations for workspace change summaries, media returns, attachment captures and shared-media publication. The rebased operation inventory records their direct delivery scope. Recheck that the normal Stage D retained diff and object reads still work over both outbound transports. Keep new outbound media features outside this remediation unless they become necessary for a reviewed Stage D scenario.

## Fix steps

Review and commit each phase independently after its acceptance and regression checks pass. Estimated total is 18–30 engineering days for one implementer, excluding hosted queue time, physical coordination and adapter configuration. This assumes reuse of the existing Stage C and Stage D fixtures.

### Phase 0 · Baseline and contract decisions · 0.5–1 day

- [x] **F00 · Finding 01.** Verify the target remains an ancestor of the branch. Compare master's SQL, journal prefix and snapshots through 0456 byte-for-byte. Verify 0457–0481 are contiguous, have increasing timestamps within the allowed wall-clock range and point back to the master snapshot. Confirm ADR-233 still belongs to scratch visibility and ADR-238 belongs to Stage D. Keep pre-rebase evidence attached to its original SHA.
- [ ] **F01 · All findings.** Before coding any phase, record the failing behavior at its owning boundary, including the caller, expected authorization, durable effect and exact failed assertion. Reclassify only with an observed counterexample. Begin each phase with its governing change to ADR/domain analytics and applicable API and persistence contracts. Update the traceability matrix with each new primary test as its phase passes.

Baseline verified on `9dad4e7cb`. Master is the merge base. A Git tree comparison found no changes to the master migration SQL or snapshots, and the original journal is an exact prefix. All 25 Stage D snapshot links and both ADR identities match. The journal suite passed 19 of 19 tests. The populated master upgrade and migration CLI passed in the rebase verification.

**Commit checkpoint** `docs(execution-host): specify Stage D review remediation`.

### Phase 1 · Registry compatibility and enrollment journey · 2–3 days

- [x] **F02 · Findings 02 and 28.** Compose the Stage C registry writer and Stage D declaration through one owner for outbound mutations on `execution_hosts`. Audit enrollment, activation, drain/resume, rotation/revocation, conversion and permanent loss. Preserve legacy direct writers before and after the Stage D schema. Fence fresh legacy admissions that would bypass an enabled Auto or enrolled pin. Place the guard in a forward migration and preserve the frozen v1 envelope, authorized v1 replays, updates to retained rows and fresh legacy requests where their policy is representable. The writer fence must run inside the task reservation transaction before attempt numbering, assignment or I/O.
  - **RED/acceptance.** Persist a Stage C primary and secondary before using the normal admin invite and connector redemption to add C, then activate and revoke C. Include a retired direct secondary with retained ownership. Keep a predecessor PostgreSQL connection open across cutover, then submit its original v1 insert after enabling Auto. The insert fails with a typed writer refusal and no added Run, assignment or attempt. A legitimate fresh direct v1 call and retained v1 replay still work.
  - **Verified.** RED reproduced HTTP 503 for both racing redemptions and a committed v1 insert on Auto. GREEN and post-refactor passed the original route and populated upgrade tests. They also cover the retired secondary with retained ownership, an inherited enrolled pin, and fresh compatible v1 admission.
- [x] **F03 · Findings 03 and 26.** Make the Headless invitation handoff identify the verified release, installation/trust instructions, protected token delivery on stdin and service startup. Make definitive expiry/cancellation replaceable on the same origin and workload store. Preserve the pending key and attempt after a timeout or lost successful response. If current problems cannot distinguish definitive unredeemed state from an ambiguous prior outcome, add an explicit authenticated result or safe recovery step before allowing replacement. Keep conversion proof and store checks intact.
  - **RED/acceptance.** Install on a clean supported machine using the displayed handoff. An expired or cancelled invitation can be replaced without manual state changes. In a separate case, lose the committed redemption reply and prove that retry recovers the same host, key and credential generation. No invitation or private key appears in process arguments, telemetry or browser diagnostics.
  - **Local verification.** RED failed on the untyped expired-invitation refusal. The TLS and installed-connector integration journey then passed replacement after expiry and cancellation, TLS refusal, and recovery after the successful response was lost and the invitation expired. The production browser smoke verified the build pin in the generated handoff and ran one WSS and one HTTPS polling Run with the previously signed Darwin artifact. Clean Linux systemd installation and the signed-build mismatch remain hosted checks.

**Owners** `web/lib/db/stage-d-writer-capability.ts`, registry and launch guards in `web/lib/db/canonical/`, `web/lib/execution-host/enrollment/`, `supervisor/src/connector/enrollment.ts`, `deploy/maister-supervisor.mjs`, `web/components/admin/execution-host-invitation.tsx` and operator guides.  
**Commit checkpoint** `fix(execution-host): preserve registry compatibility and recover enrollment`.

### Phase 2 · Wire profile, liveness and command continuity · 3–5 days

- [x] **F04 · Findings 21 and 27.** Make the runtime codec and operation registry authoritative for OpenAPI, AsyncAPI and examples. Document the actual mandatory WSS subprotocol and HTTP request shape. Use the implemented command/reply event ACK exchange and document both object operations and separate data offers. Remove advertised frames with no shipping producer/receiver unless a negotiated version adds them. The private workload service attests its backend/version, build compatibility and effective operations. Intersect that evidence with connector protocol and active transport support. A compatible prior workload can use a deliberately documented profile. Missing evidence cannot confer an operation.
  - **RED/acceptance.** Pass the gateway's real object-read and upload frames and event ACK through schema validation and the installed connector in both directions. For reverse traffic pass actual replies through WSS and HTTP ingress. Reject wrong direction, unsupported operations and failed subprotocol negotiation. Pair distinguishable connector and workload builds and show the actual backend and negotiable operations. Confirm older known descriptors remain readable.
  - **Local verification.** RED rejected the codec's real object read and omitted the distinct workload backend from the authenticated observation. The schema/runtime conformance vector, HTTP/WSS contract validators and TLS integration passed. The latter exercised the distinct workload profile, excluded a workload-only operation from the lease, and verified the diagnostics-only downgrade on a missing private profile. The final exact-artifact matrix is tracked in F14.
- [x] **F05 · Findings 05 and 06.** Give live WSS a bounded heartbeat deadline using the authenticated lease cadence. A watchdog closes its own socket and rejoins the signed activation path on a half-open link. Classify bounded Upgrade-only reset, timeout and gateway refusal after successful fresh authenticated HTTPS proof to the same origin. Apply persisted cooldown/backoff for WSS promotion. Keep origin, credential, TLS certificate and protocol refusals explicit and terminal with the existing typed taxonomy.
  - **RED/acceptance.** Blackhole the existing socket without closing it, leave the connector process alive, and verify it reconnects while a second host keeps progressing. An HTTPS-only proxy that returns HTML 403, resets Upgrade, or emits 502 still activates polling within the existing 20 s acceptance budget when ordinary authentication succeeds. Certificate, revoked-credential and incompatible-protocol cases produce their own reasons. One current delivery generation serves commands throughout.
  - **Local verification.** The installed predecessor timed out at 25 seconds with no live lease. The signed local candidate recovered in 10.82 seconds against the same half-open tunnel and three Upgrade failures (HTML 403, reset, 502). The original identity stayed bound to the same boot and store. A new browser-launched Run finished over HTTPS, and the original diff remained readable. All four enrollment integration tests passed after refactoring. Multi-host physical evidence remains in F14 and D-F.
- [x] **F06 · Finding 04.** A receipt miss on uncertain delivery becomes a reconciliation state. Bind durable continuity evidence to instance, host/store, stream, known frontier and delivery attempt. During activation validate continuity before new command effects. Allow replay and operator diagnosis for a suspected rewind while preserving accepted assignment, slot and receipt evidence. Redispatch the original immutable command only on positive no-acceptance evidence, such as a fenced refusal recorded before enqueue or a current same-lineage witness that covers the delivery. A snapshot older than the latest mutually observed frontier fails the continuity check. Where the stores supply no witness that can rule out rollback after an unacknowledged attempt, keep it unresolved and use the permanent-loss or verified recovery path.
  - **RED/acceptance.** Restore only the supervisor database to a prior same-ID snapshot after acceptance, leaving Web's state and accepted-effect witness intact. Verify reconnect reports the continuity failure, holds the slot and records one effect. Separately prove an unchanged store recovers the saved command and contiguous ACK, and a proven no-effect attempt retries once with the original command ID and digest. Exercise WSS → polling and polling → WSS using the same Run and epoch. Keep existing private result and object-range verification.
  - **Local verification.** RED reproduced a successful second prompt submission on an ambiguous receipt miss. The TLS suite preserved the original command and later folded its matching receipt, retained private Git/object reads, and restricted a signed handover claiming an older stream frontier. The recovery suites passed 47 tests. The signed-artifact browser run replayed a lost HTTPS acceptance and restored an actual SQLite snapshot under the same host/store, retained the accepted Run and its debit, and displayed the rewind in inventory. Its final revocation assertion exposed a display precedence defect, corrected and covered in the inventory render test. The combined browser run on the final candidate, including transport promotion, remains in F14.

**Owners** `runtime/execution-host-{control,hello,descriptor,operations}.*`, `supervisor/src/connector/{channel,poll-channel,commands,enrollment}.ts`, workload identity in `supervisor/src/main.ts`, Web enrollment lease, outbound events, and gateways in `web/lib/execution-host/`. Update channel OpenAPI, AsyncAPI, analytics and ADR-238. Decide any additional persisted continuity or generation evidence in this phase, with a forward PostgreSQL migration or versioned SQLite upgrade only if existing ledgers are insufficient.  
**Commit checkpoints** `fix(execution-host): align negotiated outbound contracts` and `fix(execution-host): reconcile disconnected supervisors without repeating effects`.

### Phase 3 · Retained-owner recovery and permanent loss · 2–3 days

- [ ] **F07 · Findings 07 and 08.** Reuse the assignment-based resolver for Flow recovery, Agent HITL, and reachable Scratch/Agent message, resume and rework siblings. Resolve the persisted owner before the claim, then recheck ownership and epoch when minting the assignment. Legacy adoption may consult the direct default only for a genuinely unplaced Run. For loss adjudication verify persisted authenticated outbound boot/store and profile evidence even when its lease has expired. Fence any live transport, require existing operator isolation proof, declare the proper writers and find accepted work through effective assignment or provisional launch owner. Reconcile accepted commands before abandonment. Release or preserve debits only under the current evidence and shared scheduler lock.
  - **RED/acceptance.** With no direct supervisor, recover a crashed Flow and answer an Agent's parked request on their original enrolled owners. A stale responder cannot acquire a current epoch. Verify wait expiry and scope refusal preserve the pending state required by the HITL contract, including a downlevel reason-less 410. For a permanently lost enrolled host use the normal operator interface with valid isolation evidence. One accepted Run and one pre-Run Auto reservation reconcile correctly. A changed boot or active host refuses adjudication. Unrelated work continues on another host.

**Owners** `web/lib/runs/recover.ts`, `web/lib/services/hitl.ts`, Scratch recovery, `web/lib/agents/launch.ts`, `web/lib/execution-host/{resolver,host-loss,assignments,host-capacity}.ts`, operator tooling and HITL/host recovery analytics. Phase 1 supplies the writer and Phase 2 supplies continuity classification.  
**Commit checkpoint** `fix(execution-host): recover and adjudicate work on the recorded supervisor`.

### Phase 4 · Source authority and readiness · 2–4 days

- [ ] **F08 · Findings 09, 12, 15 and 24.** Select the unique current project grant by its live predicate and bind it to the current applied source revision. Apply static project ACLs only at direct endpoints. Direct Auto candidates need evidence for the actual selected runner/profile and applicable workspace and protocol operations. Keep supported retained direct work reachable independent of new-placement checks. Normalize the SCP-style SSH locators accepted by project creation without losing Git's relative path semantics. Reject embedded credentials, unsafe syntax and unapproved destination changes. Probe the façade using its installed stdio executable under the actual workload identity and observe a bounded authorized HTTPS request against the enrolled origin. Use a purpose-limited, non-mutating probe and existing scope checks. Keep host admin credentials and adapter credentials local.
  - **RED/acceptance.** Revoke, reapprove and explicitly pin under the new grant. Withdraw it again immediately before first effect and observe refusal. A valid enrolled grant is independent of the direct allowlist. With an unavailable runner on direct and an attested runner on enrolled, Auto picks the latter. An existing imported SCP-style remote can be approved and verified under the workload account. Block only workload-to-Web HTTPS while the connector, Git and local tools list remain healthy. Admission reports a specific façade readiness failure and recovers once workload egress returns.

**Owners** `project-placement.ts`, `project-binding-delivery.ts`, `project-bindings.ts`, `project-run-readiness.ts`, `launch-source-authority.ts`, `runtime/execution-host-project-binding.ts`, the Git locator normalization and installed MCP probe. Preserve source hash and revision semantics during migration.  
**Commit checkpoint** `fix(execution-host): enforce current source and runner readiness`.

### Phase 5 · Slot accounting, fairness and interactive placement · 3–5 days

- [ ] **F09 · Findings 10 and 11.** Share durable occupancy across fresh placement, first-effect ordering, recovery, inventory and host conversion. Count durable assignment debits with unresolved execution risk plus provisional reservations. Untouched predecessor Pending rows without a debit consume no slot. Filter or page past unavailable retained owners before yielding a bounded scheduler candidate set, while rechecking under the canonical lock. Preserve existing pool fairness, global caps, explicit pins, shared-tree ownership and positive-quiescence release.
  - **RED/acceptance.** Migrate one untouched Pending assignment and verify a new eligible Run uses the idle slot. Use Flow pool limit one and a long-running Agent occupying A's only physical slot. The earliest answered idle Flow is on A and later one is on free B. B resumes while A stays queued. Preserve the separate test where an uncertain accepted command continues to occupy A's slot. Observe both contenders at the same lock or effect boundary.
- [ ] **F10 · Findings 13, 14 and 29.** Feed interactive named runner demand into bounded, deduplicated readiness verification. Persist or initiate that scope before the first readiness refusal. On Auto Scratch contention re-evaluate the winning eligible host under the scheduler lock or rerun bounded preflight for the new winner with the same immutable source. Taskless code-delivery Agent and Flow carrier launches use the same placement and debit owner. Reserve before the first host effect. Preserve the interactive capacity refusal when every eligible host is full and the legacy/company/local lanes when applicable.
  - **RED/acceptance.** Start Scratch with default runner A and selected B, no task for B, and a newly connected host with valid B credentials. The system obtains B evidence and later admits without unrelated work. Race two Auto Scratch starts against two one-slot hosts and observe one assignment/debit on each despite identical preflight ranking. Keep Git proof outside database locks and preserve Scratch launch-key replay, follow-up authority and attachment cleanup. Start a taskless Agent and a Flow-backed carrier on an enrolled-only project through the existing project agent route. Verify concrete affinity, deny an ungranted project before any side effect and preserve the carrier's task, agent and trigger scope.

**Owners** `web/lib/execution-host/{host-capacity,host-capacity-evidence,project-placement,project-run-readiness}.ts`, `web/lib/scheduler.ts`, `web/lib/scratch-runs/service.ts`, `web/lib/agents/launch.ts`, `web/lib/services/runs.ts` and taskless carrier authority. Reuse one occupancy owner. Add an index only if the real scheduler query plan establishes a need.  
**Commit checkpoints** `fix(scheduler): count durable slots and skip blocked owners` and `fix(execution-host): place interactive and taskless project work`.

### Phase 6 · Board receipt and request lifecycle · 2–3 days

- [ ] **F11 · Findings 16–18.** Propagate the selected v2 policy and media type from preview through Force/concurrent admission, request digest, idempotent replay and status. Carry the concurrent lane in the durable envelope with its own conflict behavior. Give v2 readers a truthful way to see that launch admission settled while retaining the original Run and placement. Version any wire-incompatible shape and preserve the saved original receipt. Allow the Board to start a new ordinary request when its previous receipt is settled. Discover the authorized ordinary pending-source or held request through preview or conflict even from a new tab. Authorize the current project at disclosure. Open and track the v2 replacement successor rather than the old draft. Show actionable pending/held/terminal reasons, the relevant requested ref/deadline and successor navigation.
  - **RED/acceptance.** With one active Run and a spare eligible slot, Force launch a pinned or Auto Run from task detail. A later launch of the same task succeeds through the same tab after ordinary settlement, including refresh. A second browser context rediscovers a pending/held request and can inspect, cancel, or replace under current authority. A revoked collaborator sees no request identifier. Replacement switches to the successor exactly once after a lost response. Verify EN/RU reason text, focus and action availability. An old API client receives its documented refusal or representable v1 response without a duplicate reservation.

**Owners** Browser launch controls and `use-task-launch-intent.ts`, concurrent/ordinary/preview/replace/status routes, `web/lib/tasks/{launch-intent,launch-v2,launch-v2-receipt,launch-preview,launch-locks}.ts`, external operations/MCP mirrors and task launch schemas.  
**Commit checkpoint** `fix(task-launch): preserve versioned launch lifecycle in the Board`.

### Phase 7 · Inventory and repository consent · 1.5–3 days

- [ ] **F12 · Findings 19, 20 and 25.** Project settings show the credential-free source, tracked branch and source revision before actionable consent. Explain a missing portable binding and link to the owning project setting. Add authorized paging or search for bindings and placement targets with one consistent ETag authority. Refresh the open panel after relevant offers, acknowledgements or readiness changes through the existing update pattern, with an accessible recovery action for failed reload. In administration, make quiet lease expiry invalidate presence without releasing any debit. Refresh the authorized snapshot on reconnect and clear privileged state after a confirmed 401/403, including during failed SSE handshakes. Preserve last-known metadata and timestamps.
  - **RED/acceptance.** Show the changed locator/branch before reapproval and exercise keyboard confirmation in EN/RU. The 101st authorized host is visible, grantable, pinnable and removable. New offers and readiness appear while settings remain open. A quiet HTTPS lease expires without unrelated DB writes and changes Connected to Offline while preserving occupied slots and last observation. Demote the administrator during a disconnected interval, reconnect and assert that owner and host details disappear and snapshots are refused. A temporary network error still presents a truthful connection state.

**Owners** `web/lib/execution-host/{project-bindings,admin-status}.ts`, scoped settings and inventory HTTP/SSE, inventory revisions, project settings/admin components, messages, screen and domain documentation. Phase 4 supplies normalized source semantics.  
**Commit checkpoint** `fix(settings): keep execution-host consent and inventory current`.

### Phase 8 · Qualification and final review · 2–3 days plus external gates

- [ ] **F13 · Findings 22 and 23.** Require scenario-specific evidence in the Stage D validator, checked against candidate SHA, signed release manifests, topology and evidence digests. Each scenario links its own declared outcome to observed request/Run, concrete assignment/epoch, command identity, receipt, result and relevant product evidence. Require the correct witnesses for D-A through D-F. D-F links three distinct host/store/machine/network identities to installed build digests, observed network boundaries, a qualified adapter execution, transport, and per-host result. Capture before-and-after identity for upgrade and lost-acceptance recovery, HITL delivery, and authorized diff/object digests. Authenticate evidence sources using the existing CI artifact and operator receipts. A checksum binds the supplied bytes. Treat network and physical claims as operator-attested observations with independently inspectable records. CI must exercise a pinned earlier compatible artifact or deliberately narrower shipped profile and a protocol refusal as required scenarios. A same-revision rebuild still covers build identity. 
  - **RED/acceptance.** The existing synthetic report with no Run evidence fails. Mutations removing the assignment, prior mode, matched receipt, result, artifact digest, or one physical attestation fail for the correct reason. A complete local fixture report passes its own topology checks. The mandatory hosted lane fails if its downlevel checkpoint witness is missing. Keep signed artifact receipts and preserve prior local qualification under its original SHA.
- [ ] **F14 · All findings.** Re-run the affected integration, browser and installed production proxy suites on the final candidate. Verify the complete original D-A–E matrix and command latency budgets. Review the final branch over current master and close each finding with the fixing commit, RED witness, GREEN result and any remaining release gate. D-F stays open until three actual machines across real networks supply the required evidence. Hosted checks stay open until the final candidate has its exact hosted receipt.

**Owners** `scripts/stage-d-qualification{,.test}.mjs`, `web/scripts/{qualify-stage-d,smoke-stage-d-web-replicas,stage-d-installed-run}.ts`, `.github/workflows/ci.yml`, deployment acceptance guide and Stage D traceability. If a stricter evidence schema needs a version change, preserve archived reports with their prior semantics and require the new version for a new release.  
**Commit checkpoint** `test(execution-host): require observable Stage D release evidence`.

## Findings and closure map

| Finding | Task | Completion witness |
| --- | --- | --- |
| 01 | F00 | Rebase resolved the numbering collision. Final populated master migration and lineage check required. |
| 02 | F02 | Third enrollment, activation and revoke beside a persisted Stage C secondary. |
| 03 | F03 | Definitive expired invitation replacement and ambiguous reply replay. |
| 04 | F06 | Same-ID old-store restore yields one accepted effect and retains ownership. |
| 05 | F05 | Live daemon recovers from established WSS blackhole. |
| 06 | F05 | Upgrade reset/502 take authenticated polling path, with terminal TLS/auth/protocol cases. |
| 07 | F07 | Enrolled-only Flow recovery and Agent answer retain original owner. |
| 08 | F07 | Operator adjudication handles an enrolled accepted Run and unbound reservation. |
| 09 | F08 | Pinned reapproval reads the unique current grant. |
| 10 | F09 | Untouched pre-upgrade Pending assignment consumes zero physical debit. |
| 11 | F09 | Busy host A cannot starve the later ready owner B. |
| 12 | F08 | Per-runner direct admission and enrolled grant independent of static endpoint ACL. |
| 13 | F10 | Named nondefault Scratch runner qualifies without a task launch. |
| 14 | F10 | Concurrent Scratch Auto reaches both available hosts. |
| 15 | F08 | Workload façade needs an authorized HTTPS operation. |
| 16 | F11 | Force launch carries v2 policy and concurrent lane. |
| 17 | F11 | Settled receipt permits a second ordinary launch after refresh. |
| 18 | F11 | Cross-tab request rediscovery, authorized cancellation and successor tracking. |
| 19 | F12 | Administrator sees exact normalized Git source and branch before consent. |
| 20 | F12 | Quiet polling expiry and authorization loss during reconnect converge in the open page. |
| 21 | F04 | Real provider and consumer frames agree with both published schemas. |
| 22 | F13 | Missing scenario receipts or physical evidence cause a release validation failure. |
| 23 | F13 | Hosted qualification requires the narrower compatible checkpoint recovery. |
| 24 | F08 | Existing imported SSH SCP-style repository binds and verifies successfully. |
| 25 | F12 | Authorized host paging and readiness refresh reach normal settings. |
| 26 | F03 | Visible handoff works on a clean host with the verified artifact. |
| 27 | F04 | Backend metadata and operations reflect the running workload service. |
| 28 | F02 | Already-connected predecessor cannot admit a fresh request using obsolete policy. |
| 29 | F10 | Taskless project Agent and Flow-carrier starts use the same allocator and debit. |

## Risks and considerations

- Preserve populated Postgres histories, unchanged v1 receipts and compatible older supervisor state. Verify both writer generations on independent connections. Apply new DDL after the rebased 0481 journal entry and keep the main snapshot, canonical SQL, data model and migration ledger synchronized. For SQLite, test transactional upgrade and preserve the original database on unsupported fingerprints.
- An installation already migrated on the provisional feature branch has a different SQL hash for the scratch token constraint and a higher journal watermark. Verify a typed startup refusal for that lineage. Rehearse from a verified pre-feature snapshot or plan an audited, separately tested reconciliation for any deployed pilot. For the normal upgrade use the populated master lineage through 0456. Keep the historical 0133 registrar witness.
- Separate connection, project readiness, accepted work, result evidence, and process quiescence. A lost connection, timeout, missing receipt or changed grant cannot itself settle an accepted effect. Under a concurrent owner change re-read the authoritative row under the existing lock and fence completion against the original owner after I/O.
- Keep authorization checks at every entry point and after waits. Return current authorized fields through Web, browser SSE and MCP. Use existing logging owners and `[FIX:<finding>]` on meaningful transitions where helpful, with only bounded structured IDs and reason codes. Keep private Git paths, payload bytes, credentials and content out of logs. Pure codec, client, test and declarative changes use existing diagnostics.
- Avoid broad refactors. Reuse one placement/debit policy, one runtime codec and fixture setup. Each regression has a primary test at the first faulty boundary. Use cross-layer coverage where the production combination itself caused the defect.

## Test coverage and verification

Run the smallest owning test first and record RED → GREEN → refactor. Retain the actual test name and assertion, separate a failing assertion from harness/setup failure, then run the touched package and its relevant sibling consumers.

```sh
git merge-base --is-ancestor master HEAD
git diff --check master...HEAD
pnpm --filter maister-web exec vitest run --project unit lib/db/__tests__/migration-journal-integrity.test.ts lib/execution-host/__tests__/runtime-data-boundary-inventory.test.ts
pnpm --filter maister-web test:integration lib/db/__tests__/stage-d-host-upgrade.integration.test.ts lib/db/__tests__/stage-d-launch-backfill.integration.test.ts lib/db/__tests__/migration-session-cli.integration.test.ts lib/tasks/__tests__/launch-shared-reservation.integration.test.ts lib/execution-host/__tests__/selected-host-pair.integration.test.ts
pnpm --filter maister-web test:integration app/api/admin/execution-hosts/invitations/__tests__/route.integration.test.ts lib/execution-host/__tests__/admin-status.integration.test.ts lib/scratch-runs/__tests__/scratch-placement.integration.test.ts lib/services/__tests__/flow-node-question.integration.test.ts app/api/__tests__/task-launch-admission.integration.test.ts
pnpm --filter maister-web test:integration lib/runs/__tests__/recover.integration.test.ts lib/services/__tests__/hitl-agent-resume-cap.integration.test.ts lib/agents/__tests__/agent-flow-launch.integration.test.ts
pnpm --filter @maister/supervisor exec vitest run --project integration src/__tests__/host-state-stage-d.integration.test.ts src/__tests__/project-binding-workload.integration.test.ts src/__tests__/wss-workload-control.integration.test.ts
pnpm --filter maister-web exec next typegen
NODE_OPTIONS=--max-old-space-size=8192 pnpm --filter maister-web typecheck
pnpm --filter @maister/supervisor typecheck
pnpm --filter maister-web test:e2e -- e2e/admin-execution-host.spec.ts e2e/task-launch-gating.spec.ts
pnpm validate:contracts
pnpm validate:docs:all
pnpm --filter maister-web db:erd --check
```

Run the installed Linux/OCI artifact, production TLS/Chromium and compatibility commands from the [Stage D verification section](plans/feature-stage-d-supervisor-enrollment-placement.md#verification-commands). Record a fresh final candidate manifest, Build ID, checkout SHA, proxy topology and checksummed transcript. Execute hosted workflows and physical network acceptance when those environments are available and authorized. Retain one receipt per scenario with the evidence required by F13.
