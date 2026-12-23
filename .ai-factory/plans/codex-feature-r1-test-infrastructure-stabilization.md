# Implementation Plan: R1 — Test Infrastructure Stabilization, Fixture Architecture and Regression Suite Optimization

Branch: codex/feature-r1-test-infrastructure-stabilization
Created: 2026-12-21
Planning branch base: `b0620f5e332acc14872a910993cf18a6d4de6be3` (PR #80 merged)
Planning review master: [bac7508790df3c523cfa6633aa66470a0673c980](https://github.com/maister-dev/maister/commit/bac7508790df3c523cfa6633aa66470a0673c980)
Implementation base: [177e92cda01b66ce0c01026589dc09595b0497ed](https://github.com/maister-dev/maister/commit/177e92cda01b66ce0c01026589dc09595b0497ed)
Scope: 47 tasks, ten phase gates plus test-support agent guides.

**Progress** — 29 of 47 parent tasks complete. Nested checks record verified portions of open tasks. The outstanding line under each partial task identifies what still prevents closure. A local checkpoint alone does not close a phase gate.

| Phase | Complete | In progress | Conditional, waiting for evidence | Other open |
| --- | --- | --- | --- | --- |
| 1 — Inventory, failure classification and baseline | T04a | T01, T02, T03, T04 | — | — |
| 2 — Observability and resource lifecycle | T05, T06, T07, T08a | T08 | — | — |
| 3 — PostgreSQL lifecycle and pilot | T10, T11, T12 | T09 | — | — |
| 4 — Typed domain fixtures | T13, T14, T15, T16 | — | — | — |
| 5 — Systemic instability and incident closure | — | T17, T18, T19, T20, T21 | — | — |
| 6 — Large integration suites and support | T22, T23, T24, T25 | — | — | — |
| 7 — E2E fixture architecture | T26, T26a, T28, T29, T30 | T27 | — | — |
| 8 — Semantic deduplication and coverage preservation | T31, T32, T33 | T34 | — | — |
| 9 — CI orchestration and resource optimization | T35, T35a, T36, T38 | T37, T39 | — | — |
| 10 — Full regression qualification and final comparison | T40 | T41, T42 | — | T43 |

Status: Local implementation in progress. Current work: M13 concurrent verification and C5 transport controls. The owner authorized a master PR via gh and hosted verification after local implementation.

## Settings

- Testing: yes. Prefer real integration, browser and fault controls. Use small pure tests for selectors, report rejection and deterministic transformations.
- Logging: verbose, structured, resource-aware and bounded, following the evidence protocol below.
- Docs: yes. Update [test infrastructure](../../docs/system-analytics/test-infrastructure.md) and [CONTRIBUTING](../../CONTRIBUTING.md) with each changed command, ownership rule or qualification boundary. Follow [engineering rules](../../docs/CLAUDE.md), preserve historical evidence and link to owners. No parallel handbook.
- English. One reviewable checkpoint per phase, with smaller independent fixes where needed. The subsequent implementation request authorizes phased local commits. The follow-up delivery request authorizes publishing the completed implementation, opening a PR against master via gh and following CI through green, including corrections. Keep deployment and merge outside R1.

## Roadmap Linkage

Milestone: "none"
Rationale: "Skipped by user"

## Audit at planning time

### Inventory and evidence limits

All paths below are repository-relative unless a package subtree is named. The inventory counts tracked files. Runner collection requires a separate comparison. Compared `git ls-tree -r --name-only` at `2c128eb92` and the planning branch base, then checked the two-file master delta, classified the more specific suffixes first, counted physical lines including comments with splitlines, and inspected project globs, selectors, setup and scripts. The planning worktree lacks installed Testcontainers. No dependencies were installed or suites collected for planning. Recalculate for the implementation base before setting denominators.

| Owner / boundary | Preliminary revision → current | Mechanism, dependency and responsibility |
|---|---:|---|
| Web unit | 1,100 → 1,106 | `web/vitest.config.ts` imports `vitest.workspace.ts`. Node, aliases including server-only, scoped worktree setup, scheduler timer off. Includes DOM, scripts, support and E2E helper tests. Docker unavailable in the main unit gate. |
| Web integration | 866 → 876 | Vitest, 60 s default test and hook timeouts, real migrations, HTTP, Git, host and recovery. Linux-only driver excluded elsewhere. `scripts/test-integration-with-mcp.sh` builds MCP and execs Vitest. A/B has additional invocation ownership. |
| Web browser | 118 → 119 specs | Playwright, nine configs, separate auth setup and dedicated lanes, ephemeral pgvector, production Next, stub or real Supervisor by journey. Project/browser/title counts exceed simple spec counts. |
| Web qualification | 15 → 15 | Separate Vitest project, 600 s test / 300 s hook defaults. Assigned-host MCP selected by image CI. Other suites require explicit profiles. |
| Supervisor | 57 → 58 unit, 67 → 69 integration | `supervisor/vitest.workspace.ts`, `scripts/run-supervisor-integration.mjs`, SQLite outbox, real Fastify, ACP processes, host identity, runtime files, install and recovery. Full inventory plus 21 A/B files. |
| MCP | 6 unit, 2 integration | `mcp/vitest.workspace.ts`, esbuild, stdio contract and real wire checks. Web packaged stdio and HTTP exercise downstream operations and distinct authorization. |
| Stand connector | 6 integration | `stand-connector/test/*.integration.test.ts` via Node test runner, target administration, receipt and service controls. Node 24 only. Keep actual Linux/systemd installation evidence separate. |
| Shared runtime and scripts | 6 → 7 runtime, 16 scripts | Explicit `test:runtime` list incl. new workspace-output-verification, Node tests for CI, local reset, onboarding, contracts, evidence and validators. Root scripts own shared code, no extra workspace package. |
| Site and site-docs | No matching test/spec suffixes | `site/package.json` lint, typecheck, Next build. `site-docs/package.json` Mintlify validation and links. Site build is distinct from production Web. |
| Root contracts | Source and runtime gates | `scripts/validate-requirement-coverage.mjs` links declared requirements, matrices, plan tasks and test IDs including special UI handling. `validate-external-collection.mjs` checks actual results against `external-case-inventory.json`, required IDs, multiplicity, transport parity and authenticated browser project. `run-stage-ab-tests.mjs` and `isolation-ci-evidence.mjs` enforce file and frozen case ownership. Keep OpenAPI/AsyncAPI, generated schemas, ERD, adapter mirrors, indexes and ADR anchors. |

Web files above total **909,298 → 919,729 lines** excluding support outside those suffixes. Both trees have 45 integration files over 2,000 lines. Current lengths are company-agent-context 19,294 (IT-CBA-02 lines 4,681–8,987), seed-e2e 9,561 (was 9,294), remote-operational 7,579, company-flow-context 7,261, Flow prompt-owners 5,812, scratch-phase5-lifecycle 5,423, Agent prompt-owners 4,552, remote-company 4,201 and fake-execution-host 3,456 (was 3,361). A long scenario can be a single temporal guarantee.

Direct call pattern per Web integration file (identifier plus optional whitespace and opening parenthesis) gives main **675 → 683**, main+Brain **59 → 59**, main up to cutoff **82 → 83**, bare **17 → 17**, migrated template helpers **5 → 5**. Categories overlap. Five more callers use `startProductionFaultSuite` indirectly (partitions, checkpoint fencing, process death, Scratch dispatch window, packaged MCP). Direct template owners include the two PG controls, agent triggers, brain-launch-axes and inherited-workspace. Case-insensitive multiline SQL with optional identifier quotes finds inserts into runs in 152 → 153 files, projects in 139 and users in 123 at reviewed master. These counts measure coupling, not containers started or unsafe writes.

**Planning scan.** Among 876 Web integration files, 90 contain `setTimeout(`, 69 mention TRUNCATE, 211 match environment assignment/deletion patterns, 63 reference startRealSupervisor, 48 createServer and 15 spawn. Among 119 browser specs 42 contain setTimeout. The planning branch had timer matches in 22 Supervisor files. The new master HTTP control also uses promise delays, which a literal setTimeout scan misses. Review uses in context. A negative deadline, deliberate invalid seed or bounded poll can be essential. `graph-run-seed.ts` mixes loose overrides, historical callbacks and filesystem work. Remote operational and remote company have suite-wide mutable state. The risks are change fan-out, accidental cross-case effects and hidden work multiplied per file. Resource cost and causality remain unmeasured.

### Collection and orchestration

- [CI](../../.github/workflows/ci.yml) runs on master pushes and PRs to master (opened, synchronize, reopened, labeled), cancels superseded runs. The `integration` label adds remainder and full browser. Count cancelled, skipped and failed separately.
- Evaluating the selector definitions against tracked paths yields **84 Web A/B + 781 remainder + 10 Linux isolation + one independent preflight = 876**. Darwin excludes the Linux-only file. Web shards take index modulo three, 28 files each. The six Darwin parts contain **15, 8, 14, 10, 5, 5** cases, 57 total across nine files, plus I-CI per part. Linux has 61 across ten plus I-CI, serial. Older counts, part layouts and Node pairs in historical sections of the analytics and ADR-193 require explicit current-state clarification.
- Normalizing shell escapes in CI lines 141–180 puts **39/39 External files in remainder**. Remainder calls `assertExternalCollection("integration", …)` itself. Exclusion alone breaks the guarantee. Stage D replicas select 12 Web files, ten in remainder (including External's flow-node-question), two in Web A/B (launch-intent, command-retirement). Both Supervisor files (host-state-stage-d, local-slot-admission) also appear in A/B and full Supervisor integration. Installed Stage D uses an additional filtered invitation case and signed peers. Distinguish shared paths from equivalent execution.
- The Node 26 compatibility selector runs registrar, consumer-batching, clock-boot and real-supervisor, then execution-ab browser. Node 26 unit and two runtime/Supervisor versions are compatibility obligations. Default browser overlaps mandatory subsets on labelled PRs. Product Firefox, real Studio delivery and installed TLS exercise distinct boundaries.
- Workflow ceilings are one test worker and one Next page-data worker, 4 GiB old space per Node by default, Web typecheck override 8 GiB. `scripts/heavy-check.sh` delegates to Python locking only when configured. `validation-resources.mjs` parses positive worker counts. A/B takes the minimum with its own concurrency and serializes isolation. None measures aggregate RSS or caps all Turbopack threads. CI repeats frozen installs, MCP builds, Web builds, browser installs and Intel Colima setup on separate hosts.
- Preserve [ADR-135](../../docs/decisions/adr-135.md), [ADR-193](../../docs/decisions/adr-193.md), ADR-167/175–177 event, prompt and recovery witnesses, ADR-219 preparation ownership and ADR-251 operational controls. Follow `.ai-factory/rules/{base,backend,database,frontend}.md`. Recheck history at `126f4c4f6` (Colima/pools), `b2b9a3b33` (External/Studio), `aaf7e39da` (shards/browser cancellation), `fcc9676db` (watchdog batching), `74599ca46` (timing), `3a032e4f4` (Intel partition/Stage D), `de7bd0220` (remote operational witnesses). Existing cold-build globalSetup and watchdog controls are regression requirements.

### Incident ledger and discriminating experiments

[Run 50830484116](https://github.com/maister-dev/maister/actions/runs/50830484116) was a master push at `2c128eb92d45e66e290c7467e042baf93669ab01`. Reviewed both attempt job lists, failed job logs and both Stage D transcripts. [Current tree run](https://github.com/maister-dev/maister/actions/runs/50886488239) was cancelled. Several adjacent runs were cancelled, including 50880884035. Neither cancellation nor a rerun pass proves a repair. The merge added output repair cases, migration and fixtures. Recheck current HEAD. Attribution of each hosted failure remains open.

#### Rebased master at implementation start

[Run 51013149111, attempt 1](https://github.com/maister-dev/maister/actions/runs/51013149111) tested `177e92cda01b66ce0c01026589dc09595b0497ed` by push. Of 34 job instances, 24 passed, seven failed, native darwin-arm64 installation was cancelled and the two integration-label jobs were skipped. A read-only sample of the latest 20 CI runs ending with this run included 13 cancellations, six failures and one success by final conclusion. Two runs had a second attempt. Do not infer flake frequency from those aggregate counts. All three reviewed SHAs use CI workflow blob `58cd8286f6ff370ba403d7082c0408b33720ed44`. On the rebased push, failed Intel parts used macos-15 image 20261215.0925.1. Stage D and Structured Ask used ubuntu-26.04 image 20261214.36.1.

| First observed boundary | Evidence, classification and required control |
|---|---|
| Intel parts 1, 2 and 5, jobs 157494238467, 157494238712 and 157494238709 | Each serial step returned 124 with SIGTERM. First recorded production builds took 1,437,259 ms, 1,428,011 ms and 1,589,895 ms respectively. Owners were process cleanup, process death and partitions. Last Web-ready cases on 2 and 5 were D2b and P2. Reconstruct remaining time and the active operation at interruption on Intel. These are censored runs. Do not attribute the timeout to the last named test or its teardown. |
| Intel part 3 and aggregate, jobs 157494238689 and 157531273279 | The installer logged GitHub DNS failure and registry connect timeouts before PNPM_META_FETCH_FAIL. Environment/setup failure before tests. The aggregate had incomplete artifacts and failed validation. Keep its refusal mandatory. |
| Structured Ask, job 157494239154 | Artifact 17528738358 shows a selected task chip with Related task expanded, suggestions list visible and reorder controls outside the accessible lookup. R1-10/R1-11 RU timed out at promote.focus(). Exercise both lookups by keyboard through popup closure and focus departure. Keep the exact translated button, answer and transcript assertions. Run the three lookup cases, Space assistant, retained Agent and Scratch answers and authentication setup in the owning command. |
| Signed Stage D, job 157494238946 | Artifact 17533849286, `https-controls.log`, run 8060a4e0-9d24-47e7-8527-f0c98c0d0ad9. The 105 s permission poll in `stage-d-control-qualification.ts` expired after accepted workspace.materialize, one attempt, reconciliation_required, application pending, effect_unconfirmed, open httpsPoll generation 3. One streamRuntimeEvents relay was running. Reproduce with installed peers. Correlate delivery timestamp, retry eligibility, requestRecovery calls, supervisor receipt, outbox and lease generation through projection. Distinguish unconfirmed execution from a lost result. Preserve the 50-control budget and never replay a side effect for diagnostics. This failure is distinct from the earlier remote-operational case. |

#### Earlier master evidence

[Run 50889339433, attempt 1](https://github.com/maister-dev/maister/actions/runs/50889339433) on the reviewed master failed. Of 34 job instances, 28 passed, four failed and two were label-gated. Treat the three primary failures separately from the downstream aggregate. Preserve these controls **before** refactoring their owners.

| Job and source | Evidence and next decision |
|---|---|
| [Web 3/3](https://github.com/maister-dev/maister/actions/runs/50889339433/job/157081648157) | New failure relative to both prior attempts. C-09 in `web/lib/execution-host/__tests__/inherited-workspace.integration.test.ts:2337` received 409 instead of 200 on the refreshed response. The helper copies source and feedback fingerprints but omits the destructive action's nested confirmation. This is a concrete scenario contract mismatch. The earlier 409 alone can pass for the wrong reason. T04a precedes the C3 control. |
| [External](https://github.com/maister-dev/maister/actions/runs/50889339433/job/157081647998) | Packaged HTTP IT-EXSG-01 again returned 409 agent_binding_changed. Compare two accepted webhook Runs settling between preview and update. `web/lib/agents/binding-review.ts` includes unsettled attempts, active work, schedules and related links. `external-binding.ts` recomputes the digest including token identity, proposal and definition. Distinguish genuine impact drift from wrong agent selection or guard mismatch. No evidence that IT-EXTH-08 failed again here. |
| [Intel 2/6](https://github.com/maister-dev/maister/actions/runs/50889339433/job/157081648325) and [aggregate](https://github.com/maister-dev/maister/actions/runs/50889339433/job/157171783597) | Diagnostics artifact 17484967753, timing.txt and next-build.log. Runtime ready at 585 s, preflight complete at 843 s, part started at 844 s with the full 2,340 s allowance. Next reported 21.4 min compilation. Exit 124 at 3,188 s during L1. Two processes and one container were reaped after SIGTERM. Runtime cleanup exited 0 at 3,197 s. No full part report. Aggregate explicitly rejected unsuccessful parts. Compare time to reach L1 vs time inside it, separately from historical W06/W08. Neither an OOM nor an L1 hang is established. |
| [Web 1/3](https://github.com/maister-dev/maister/actions/runs/50889339433/job/157081648251) and [signed Stage D](https://github.com/maister-dev/maister/actions/runs/50889339433/job/157081648201) | Both passed after master changed `supervisor/src/workload-company-bindings.ts` to observe response disconnect instead of request-body completion. Artifact 17479588274 confirms all three IT-ROC-10 transports and P2-C1/H8/H13/H17. Installed job passed and published artifact 17487616149. This is one hosted observation, with no independent archive revalidation here. Keep these as regression controls. Do not reimplement the upstream change or count its benefit toward R1. |
| Node 26 compatibility 157081647841 and Intel 4/6 157081648309 | Both passed once on this SHA. Retain adverse-order gallery and parked permission probes below. A previous failure still needs classification. |

#### Historical comparison at 2c128eb92

| Job IDs, attempts 1 → 2 | Observed evidence | First discriminating experiment and owner |
|---|---|---|
| External `156876237400 → 157005421878` fail → pass | Packaged HTTP IT-EXTH-08 `scratch_get` 409 external_resync_required and IT-EXSG-01 `agent_update` 409 agent_binding_changed. An earlier activity_feed log alone does not identify a failing assertion. | In `web/app/api/v1/ext/__tests__/mcp-packaged.integration.test.ts` hold a writer between start and first read, separately between preview, denied reader and authorized update. Distinguish `scratch-runs/external-view.ts` repeatable-read 40001 exhaustion from `tokens/snapshot-cursor.ts` invalidation. Compare `agents/binding-review.ts` impact inputs, revisions and actual writers with and without concurrent reconciliation. Run both packaged transports, stale and stable controls. |
| Node 26 `156876237884 → 157005422987` fail → pass | `execution-ab-content.spec.ts:538` E2E-MRV-04/05 could not see image “Alternative layout.png” after Gallery was visible. | Capture trace, attachment IDs, selected baseline, keyboard focus, preview requests, status/decode and accessible tree across navigation. Delay just one response, reverse completion, compare Node 24/26 with identical Chromium. Distinguish lost selection, server refusal and rendering latency. Preserve no eager preview and both images. |
| Intel part 2 `156876237735 → 157005422745` fail → pass | W06/W08 parked Flow diagnostics then clone cleanup AggregateError at 16:23:40 UTC, later queued condition case and exit 124 at 16:39:32. | Inspect earliest worker, lease, replay and PG log before clone drop, nested SQLSTATE, backend owners, Colima health, build and remaining budget. Reproduce each W06/W08 then whole `execution-ab-process-death` with real death. Keep the cleanup error separately even if an assertion failed first. |
| Intel part 4 `156876237654 → 157005422711` fail → fail | First exit 124, SIGTERM then three processes and one container reaped. Second S1 D-A8 timed out at 60 s in `dispatch-window.integration.test.ts` after admission waiting for applied completion. | Reconstruct outer gtimeout timeline separately. At the parked permission cut trace generation, answer, logical key, prior command IDs, actual admitted command, lease, receipt, replay cursor and `completion_applied_at`. Compare identity against current ORDER BY created_at + slice(previousCount) under ties. Distinguish missing effect, unapplied outcome, wrong observer and slow execution. |
| Web 1/3 `156876237179 → 157005422547` fail → fail | Both IT-ROC-10 runner unavailable and P2-C1/H8/H13/H17 false readiness in `lib/specialist-assignments/__tests__/remote-company.integration.test.ts`. | Contrast helper-seeded and genuine grants. Record requested runners, enabled profile, active revision, capabilities, lease and applied time through `transports/wss-gateway.ts` reconcileBindings, `company-bindings.ts` demand/probe/write, `company-placement.ts` TTL and every required runner. P2-C1 must acquire readiness without a manual Ready row. |
| Stage D `156876237503 → 157005422374` fail → fail | `stage-d-installed-run-evidence` artifacts `17457712237` and `17473752443`, `remote-operational.log` both show false after 45 s at `web/scripts/stage-d-remote-operational.ts:410`. | Trace grant PUT 200 vs 409 and exact active revision. Current predicate needs applied grant and any ready runner on that revision. Compare demanded runner and age, signed peer build, actual WSS mode, binding ACK, deferred errors, probe reason and profile against A/B. Reproduce via installed production TLS path. Shared cause remains a hypothesis. |
| Intel aggregate `156939353248 → 157039342331` | Both failed validation. Remainder and full browser skipped by policy. | Join six receipts by attempt. Distinguish missing upstream evidence from an aggregator defect. Never splice attempts. |

## Execution and evidence protocol

**Mandatory throughout.** Keep Vitest, Playwright, Drizzle, real PostgreSQL, real transports, public contracts and user behavior. No blanket rewrites, extra libraries by default, timeout/heap/runner increases, disabled guards, skip, quarantine, hidden retry, synthetic readiness for real probes or weakened assertions. Preserve both positive and negative witnesses. A confirmed product defect gets a separate small fix and regression commit only within its existing contract. A needed new invariant, schema, API or mandatory gate change requires separate review and authorization. Never change production code merely to ease seeding.

**Dependency and logging convention for every task.** Follow numbered order within a phase except for the explicit prerequisites below. The phase lists prerequisites across phases. Mandatory tasks carry `M`. `C` means measure and decide, implement only on the stated evidence. Record a rejected experiment and keep the proven path. Every task emits through its named runner or existing structured logger into a private per-invocation evidence directory. For document and review tasks use the associated validator results and decision record, no product logging. DEBUG records transitions, resource deltas and bounded samples. INFO records selection, fingerprint, durations, counts, comparison and outcome. WARN identifies justified transient operations, missing telemetry or near-budget pressure. ERROR preserves first failure and explicit secondary failures. Include schema version, SHA/tree, run/attempt, lane, shard, project, case ID, seed, worker, invocation, parent, resource ID, monotonic elapsed time, UTC correlation and stage. Omit secrets, env dumps, prompts, bytes, signed URLs and private paths. Finalize atomically. Restrict raw artifacts and retention.

**Dependency exceptions.** T01–T04 collect the untouched reference first, including all C8 validation groups. Gate C1 may record a failing lane with its receipt. T04a is a separate follow-up checkpoint before using C-09 for timing. Start the T17–T21 diagnostic cases immediately after T02 and preserve RED before T05, T11, T15 or T23 changes a relevant owner. Pull forward only the repair needed to unblock that owner. Record it once against its original task. Require C2 before clone or browser resource changes. T13 inventory and T26 selection analysis can start after T01. C6 and C7 can proceed independently on stable C4/C5 contracts. Apply T32 mapping and T34 loss-detection controls before the first case move, even in C6. C8 signs off both migrations before C9 changes scheduling. A later hosted requirement cannot block collecting the local baseline or be marked passed by a local substitute.

**Regression proof.** For each defect record first divergent observable, expected contract, failing base and current behavior, controlling barrier/seed, exact command and environment, then RED → GREEN on the same scenario plus a negative control and sibling consumers. Keep an unresolved category when reproduction fails. Distinguish production (valid input breaks contract), scenario (wrong action or assertion), fixture (invalid prestate), infrastructure (runner or lifecycle), environment (runtime/platform prerequisite), resource (measured saturation), CI orchestration (selection, scheduling, deadline) and secondary teardown. Assign owner, confidence, counterevidence and next probe. Multiple causes can coexist.

**Measurement rule.** Freeze source, lockfile, install, inputs, image digests, kernel/architecture, Node/pnpm, machine class, limits, concurrency, test set/order, transport, DB lineage, profile and browser version per cohort. Separate local/hosted, Linux/macOS, native/VM, Node 24.22.3/26.13.1. Separate queue, install, setup, execution, teardown, upload, total wall and summed compute. Cold means fresh private outputs, empty test caches and new DB with documented image/cache state. Warm means same inputs and permitted caches with fresh mutable state. Never prune shared caches. Pair alternating base/candidate runs on matched hosts. Compare identical logical coverage even when placement changes.

Start with three successful cold and three warm samples for focused pilots per stratum, retain failures and censored timings separately. For expensive full lanes take one cold/warm pair initially, use matching historical samples only with comparable provenance. Repeat noisy pairs until direction is reproducible. Report raw values, median, range, dispersion, worst shard, headroom and p95 only with sufficient samples. Track cost per successful run including failed attempts. Before **each** optimization freeze primary metric, units, paired sample count, normal variation from base/base repeats, smallest worthwhile improvement above that noise, allowed secondary variation, hard caps and stop rule in checkpoint evidence. Require consistent paired benefit beyond the recorded band with no regression outside guardrails. Inconclusive data blocks adoption or a savings claim. No numerical savings quota.

## Tasks

Commands are run separately from the repository root after `pnpm install --frozen-lockfile` using pnpm 11.3.0 on the matching supported Node. Use configured Docker, Git and Playwright dependencies where required. Use the sequential environment in Phase 10 for heavy checks. Commands target the reviewed master. The Supervisor HTTP test requires that revision. The future External script is explicitly marked at T35. Proposed tooling is identified as new and must be wired into the named checks before relying on it. A focused file invocation never certifies a whole lane.

### Phase 1 — Inventory, failure classification and baseline

**Objective and owners.** Establish reproducible denominators and cost before changing behavior. Depends only on the audited base. The counts above omit runtime multiplicity, cold build overhead and unsuccessful attempts. Root manifests, `scripts/run-stage-ab-tests.mjs`, `scripts/validate-*.mjs`, package projects and CI own selection.

- [ ] **T01 M** Build an inventory join in `scripts/` using existing selectors, manifests and coverage groups. Map package, file, fully qualified title, parameter, requirement/test ID or explicit unnumbered behavior, domain owner, project, boundary, dependency, transport, platform, profile, gate and reason for repetition. Compare tracked paths with Vitest list/JSON, Playwright project lists/JSON, Node TAP and actual receipts. Include setup files, generated cases, nested commands and existing skips with disposition. Capture both ancestor and leaf titles (IT-ROC-10 is a describe, C-09 names multiple cases). Compare per-project multisets, including repetitions, with independent source expectations. A green nonempty file is insufficient. Enumerate all 23 COVERAGE_GROUPS, including three groups without package aliases listed in C8. Reconcile actual owner commands for QL IDs in ordinary integration or Playwright too. Identify uncollected and stale entries.
  - [x] Reconcile 2,280 tracked files with 2,131 Darwin Vitest entries and identify 15 qualification profiles. Join Web unit, External and Spaces reports. Match Node TAP totals including nested cases.
  - [x] Compare all 300 dynamically registered Company and prompt-owner titles in five files against clean master. Verify real MCP discovery against its 26 executed cases.
  - [x] Match all 29 Node entry files on Darwin across 24.22.3 and 26.13.1, including nested titles, TAP counts and skip dispositions.
  - [x] Compare 2,396 actual MCP and Supervisor unit and integration cases with the clean reference, preserving generated parameters and hierarchy.
  - [x] Match all 24 runtime qualification titles in 15 files against the clean master with the reference checkout and load opt-ins present for discovery.
  - [x] Compare 875 Darwin integration files against the clean master using runtime titles and multiplicities. Retain three distinct invalid inputs with one common title.
  - [x] Disposition the nine explicit skip/only syntax matches and the three Node platform conditions. Verify the latter executed on Darwin.
  - [x] Reconcile all 828 cited primary IDs against 2,281 tracked files on Node 24 and 26. Of these, 799 have source witnesses. All 29 unmatched IDs are Planned. Index the individual report occurrences separately and require actual outcomes for qualification.
  - [ ] Reconcile the remaining cases, generated titles and skip dispositions on all platforms.
- [ ] **T02 M** Populate the incident ledger above from run/attempt metadata and first logs. Compare recent completed and cancelled runs by exact SHA, workflow version, runner image and step, with rerun denominator. Reproduce current vs historical selections in separate fixed checkouts. Retain actual outcomes and differentiate incomplete reproduction from clearance.
  - [x] Compare both attempts on 2c128eb92 and the two newer master runs. Record the 20-run denominator and inspect six primary failures on 177e92cda.
  - [x] Reproduce Scratch metadata, Workbench authorization and admission failures at 177e92cda. Separate the capture read defect from two fixture errors. Record the successful isolated budget control.
  - [x] Disambiguate inherited job outcomes using exact job name, start, end and conclusion. On 51013149111, attempt 2 retained 24 results. Eight executed jobs changed and two label-only jobs remained skipped. Confirm the independent Intel 2/6 failure and the downstream combined gate.
  - [ ] Replay historical selections on fixed comparison checkouts and complete per-job attribution.
- [ ] **T03 M** Add a passive opt-in sampler in `scripts/` at existing command boundaries. Join report timings, invocation ledger, build and PG logs to OS and Docker samples. Implement the metric table below. Measure observer-on vs off, record sampling interval, dropped samples and overhead, and run a short-lived child and known clone as calibration. No scheduling, setup or cleanup changes. Keep a durable first-error record outside disposable roots and flush progress before a timeout. Exercise sampler loss, report truncation, cancelled jobs and partial artifacts. Never infer zero usage from a missing process. Define byte and retention bounds at C1. Test redaction on URLs, headers, SQL parameters and trace attachments before enabling uploads.
  - [x] Verify bounded process, Docker, CPU, heap and pool observations, short-lived registrations and failed-launch redaction.
  - [x] Preserve the first cancellation even when the child drains successfully. Verify private evidence disk samples and redaction on both Node lines.
  - [x] Run alternating on/off control pairs against clean master on Darwin. Represent unobserved containers as unknown even after a successful empty label query.
  - [x] Check registered temporary storage on Darwin including nested roots and symlinks. Discard incomplete Docker statistics atomically and distinguish simultaneous memory from sums of peaks.
  - [x] Record simultaneous RSS by executable role at peak tree RSS and separate per-role maxima. Verify sums and missing observations on both Node lines.
  - [x] Separate shared-slot queue time from command time. Verify PID, acquired slot and elapsed time after owner death at limits one and two.
  - [x] Distinguish an unavailable list from missing or invalid Docker stats. Record loss and any disappearance on a separate labelled list, without accepting partial values. Verify the private report and job counters on both Node lines.
  - [x] Quantified long-sample loss on Darwin in all three development shards. 1033, 4083 and 1114 process observations, no failed reads or missed ticks, 9/14/12 Docker stats losses, each with a confirmed departure, and one temporary-directory sample failure on part 2. Keep VM totals and missed peaks unknown.
  - [ ] Calibrate VM, longer-duration overhead and lost samples across comparable hosts.
- [ ] **T04 M** Capture raw baseline for representative unit, PG, A/B, isolation and browser cases and run the complete current local partitions specified in Phase 10 now. Use authorized historical installed receipts only for the values they actually supply. Record two baselines when blocked, one as-found for failure and one corrected reference with only proven repairs for performance. Use identical instrumentation on both arms. Never compare a shortened failed run with a full passing run. Publish the frozen comparison recipe in the existing analytics. Record incomplete hosted strata for the first separately authorized instrumented base. Do not apply optimizations to a stratum before the relevant baseline and thresholds exist.
  - [x] Capture six original PG runs, the 39-suite External run with its failure, browser setup and local regression results.
  - [ ] Finish the untouched reference partitions and equivalent cold and warm samples before accepting performance claims.

| Metric | Source and interpretation |
|---|---|
| Time and variability | Monotonic spans around install, build, migrations, seed, readiness, test, shutdown and release. Preserve overlapping intervals. Join per-case/suite timing, slowest shard, shard spread, job wall, queue, rerun count and inconsistent pass/fail pairs per comparable SHA/selection. |
| Memory and CPU | Sample PID + kernel start, parent, process group, role, RSS and user/system CPU via Linux proc/cgroup or Darwin native data. Record per-process peaks and max simultaneous owned tree sum, shared-page caveat, CPU seconds and throttling. Sample V8 heap used/total, external and buffers in participating Node processes via test hooks. Unavailable measurements are explicit. |
| Process and storage | Register births, exits, signal, lifetime and peak children, including short-lived processes from ledger. Attribute Vitest controller/forks, Next/Turbopack, Supervisor, adapters, Playwright and browser subprocesses. Track private root high-water bytes, files, Git worktrees, sockets and survivors before/after teardown and containment. |
| Containers and DB | Label/ledger-based start, stop, count, simultaneous peak and stats by container, PG separately from Ryuk and other services. Capture Docker daemon or Colima VM separately from guest usage, avoid double counting. Count database allocations, template builds, clones, migration passes and statements per lineage, seed rows, pools, connects, checked-out/idle/waiting, peak pg_stat_activity by DB and sessions after close. |
| Builds and failures | Count production and MCP builds, cache hits, build ID/profile and artifact bytes. Preserve first exception, exit code/signal, step, last observed value and sanitized cause chain before cleanup. Capture leak and diagnostic failures independently. |

**Verify.** Run these controls and the Phase 10 baseline selections, with missing/duplicate report mutations and a controlled setup failure. Compare sampled counts with known allocations.

```sh
pnpm runtime:check
pnpm test:stage-ab-lane
node --test scripts/validate-external-collection.test.mjs scripts/validate-requirement-coverage.test.mjs
pnpm --filter maister-web exec vitest list --project unit --filesOnly
pnpm --filter maister-web exec vitest list --project integration --filesOnly
pnpm --filter maister-web test:e2e --list
pnpm --filter maister-web test:integration test-support/__tests__/pg-template.integration.test.ts
```

**Gate C1.** Every tracked entry has one disposition, every discrepancy and first failure has an owner, denominator and evidence. Replay produces the same inventory and recognized calibration events. No missing sample reads as zero. Failed baselines can establish failure frequency, never successful throughput. If a lane cannot finish, freeze successful subspans, repair the blocker and rebaseline before optimizing it. Risk is observer distortion. Roll back sampler wiring independently and keep immutable raw evidence.

- [x] **T04a M — separate blocker checkpoint after C1.** Reproduce the exact C-09 title below before using inherited-workspace in C3. Compare [RWS-02/03 and EDGE-RWS-04](../../docs/system-analytics/rework-session-selection.md), Web OpenAPI, `web/components/board/run-hitl-response.tsx`, `web/lib/services/hitl.ts` and the preview/respond routes. For fresh-attempt carry each preview's own `response.confirmationFingerprint` alongside the two top-level source and feedback guards. Verify initial stale checkout rejection without persisting an answer, isolate an invalid confirmation with current source and feedback, then accept the refreshed triple exactly once. Verify stored response strips confirmation, correct workspace effect and idempotent replay. Log guard presence, status and reason only. Keep production guards. If already repaired upstream verify the witness instead of editing it.

```sh
pnpm --filter maister-web test:integration lib/execution-host/__tests__/inherited-workspace.integration.test.ts -t 'C-09 rejects stale rework feedback'
pnpm --filter maister-web test:integration lib/flows/graph/__tests__/hitl-rework-session.integration.test.ts lib/runs/__tests__/rework-session-eligibility.integration.test.ts
pnpm --filter maister-web test:integration:ab --shard 3/3
pnpm validate:ai-output-repair-coverage
```

**C1a proof.** Keep the old 409-on-fresh RED, distinct refusal and successful acceptance GREEN, and full owning shard result. Revert only the test correction if its premise fails. The original C1 observation is immutable.

### Phase 2 — Observability and resource lifecycle

**Objective and owners.** After C1 ensure one verified owner from acquisition through physical release. `web/test-support/{process-invocation,owned-fixture,real-web,real-supervisor,production-fault-fixture,lane-reaper}.ts` already implement most primitives. Direct Web integration execs Vitest, while `vitest-worktree-root.setup.ts` cleans worker worktrees and the A/B outer runner performs broader terminal release. Prove the difference with actual survivors.

- [x] **T05 M** Extract the shared invocation scope from `run-stage-ab-tests.mjs` for standalone Web commands and External prebuild, preserving existing `run-supervisor-integration.mjs` and `web/e2e/run.ts` ownership. Distinguish fresh root, verified inherited lease and worker. Keep selection/report policies separate, forward focused arguments, retain Ryuk through worker turnover, release exactly once. Change Web wiring in `web/package.json` without forcing Docker into `mcp/package.json` or unit/build. The shared shell script also serves MCP. Preserve standalone filters and reporter options. Full `validateLaneReport` rejects skipped siblings, so a focused `-t` run needs an explicit expected-case receipt and can never satisfy a full lane. Keep `test:qualification` profile-specific and cover its direct Vitest lifecycle too.
  - [x] Share runner ownership across Web integration, qualification and External. Exercise a filtered PG case, WI-08 and the complete External owner.
  - [x] Exercise inherited and standalone leases. Verify exact selected cases on both integration and qualification commands with custom dot and JSON reporters. Keep specialized scenario acceptance under T41.
- [x] **T06 M** Register each acquired disposer immediately, including setup children. Stop intake, abort workers and timers, drain SSE/HTTP/WebSocket/ACP, close browser contexts, browser and servers, verify process groups, close pools before DB/container, detach Git worktrees before roots. Continue independent cleanup after errors, aggregate in causal order. Preserve numeric child failure when cleanup also fails. Test failed Web/Supervisor startup and `web/e2e/global-setup.ts` pool release.
  - [x] Preserve child exit 7 on database cleanup failure and close the global setup pool on startup error.
  - [x] Inject an early failure in K11/K12 before seeding. Prove pool shutdown and environment restoration independently of the original failure and preserve HTTP listener disposal.
  - [x] Register both ACP journals before Supervisor startup in permission deadline and host-pressure park. Dispose continuation, event and projection workers before their transport and DB.
  - [x] Preserve a rejected application status before a missing log error during teardown. Clear the grace timer when process exit wins. Confirm graceful inspector drain and refusal on both Node lines.
  - [x] Verify concurrent shutdown of two proxies against one real upstream. Close idle and streaming connections without disturbing the sibling or losing malformed SSE and undisposed barrier failures on Node 24 and 26.
  - [x] Force synchronous Node launch refusal in the real Supervisor harness. Preserve the error and previous log contents, and verify descriptor closure on both Node lines. Use the same log lifetime around the Web and Next build spawns.
  - [x] Prove failed Playwright global setup closes the real pool once, preserves the occupied port and caller identity, and a live keep-alive SSE finishes on concurrent stop. Require one close event, successful rebind and explicit ERR_SERVER_NOT_RUNNING after foreign retirement. Verify the complete database-backed Orchestrator loop.
- [x] **T07 M** Exercise `retryFixtureStart` (currently broad restart retries) against non-bind failures and failed retirement. Restrict retries to proven transient bind races after retirement, preserve fixed ports, explicit 3-attempt allocation policy and original causes. Correlate /login and /health with boot identity and early exit. Keep watchdog, reaper and verified signal checks. Record 16 KiB fixture tails and existing PG 200-line/64 KiB/3 s bounds, cap total diagnostic bytes and record truncation without losing the first failure.
  - [x] Reproduce 20 non-bind retries and a competing valid health response. Pass the three real Supervisor cases on both Node versions.
  - [x] Reject a foreign login page, a stale bind receipt and the wrong boot ID on both Node lines.
  - [x] Preserve the primary readiness error when log archival and the final tail read both fail. Verify no restart with incomplete evidence on Node 24 and 26.
  - [x] Bound Web, Supervisor and PostgreSQL log strings to 96 KiB in aggregate including JSON escaping and report truncation. Confirm the real Darwin listener across the Scratch restart lane.
  - [x] Refuse bind retries after a real group retirement refusal. Preserve first cause, live untagged peer and clean natural exit on Node 24 and 26. Bound the complete compact fault receipt to 100 KiB including metadata.
  - [x] Verify Web boot ID and Supervisor PID receipts on Linux arm64 Node 24.22.3. Confirm bind collisions produce no readiness receipt and leave the competing HTTP peer reachable.
- [ ] **T08 M** Extend existing lifecycle controls with success, failed assertion, failed/partial setup, timeout, cancellation, child death, worker death, parent death and interrupted cleanup. Test concurrent sibling worktree and unrelated sentinel PID, directory and container. Verify external guardian/terminal finalizer with the owner dead. Log registrations, survivor snapshots, reclamation and failed inspections. Use existing fault barriers, no blanket signals or Docker prune.
  - [x] Run the real Darwin arm64 isolation preflight and the process and reaper controls.
  - [x] Reproduced four delegation teardown failures after 132 green assertions. Registered worktree cleanup ahead of parent deletion and verified both complete 12-file runs with no suite or sweep failure.
  - [ ] Verify sibling and parent-death cleanup on each required kernel.
- [x] **T08a M** Trace the real E2E parent from `web/e2e/run.ts` through `_seed/prepare-db.ts`, native and standard seed subprocesses, Playwright, teardown and the parent-owned bare PG. The current wrapper calls releaseInvocation before testDatabase.stop(). Prove the DB is stopped once by its rightful owner, even when setup dies before child env propagation. Inspect `scripts/qualify-librarian.mjs`, which defaults TESTCONTAINERS_RYUK_DISABLED to true. Remove that exception from the planned lifecycle or prove the required reaper stays active, without relaxing any guard. Test real termination before migration, during seed and under a live browser in addition to the mocked wrapper unit suite. Inspect private roots, linked Git metadata, volumes, actual container IDs and parent exit independently. Log release order and duplicate disposals.
  - [x] Register migration and seed subprocesses and remove the Librarian reaper exception. Verify allocation and seed interruptions twice.
  - [x] Reproduce a leaked process after authenticated setup, then verify exit 143 with a clean sweep under direct Playwright CLI ownership.
  - [x] Check native volume removal and linked Git metadata independently. The real Docker volume inspect returned 404 after stop and both linked worktree registry checks passed on Darwin arm64, Node 24.24.0.

```sh
pnpm test:stage-ab-lane
pnpm --filter maister-web test:unit test-support/__tests__/invocation-release.test.ts test-support/__tests__/process-invocation-retry.test.ts test-support/__tests__/production-fault-fixture.test.ts e2e/__tests__/run.test.ts
pnpm --filter maister-web test:integration test-support/__tests__/real-supervisor.integration.test.ts test-support/__tests__/worktree-test-root.integration.test.ts
pnpm --filter @maister/supervisor test:integration
```

**Gate C2.** Run `pnpm --filter maister-web test:e2e --project=authed e2e/workbench-git.spec.ts` normally and through the new controlled interruption harness, validating both outer exit and the surviving parent's ledger. Keep real live-provider calls separately gated. Run Phase 10 preflight and isolation on each affected kernel. RED leaked sentinel or swallowed original error must turn GREEN. Deliberately abandoned resources must fail the inner lane even when reaped. Ordinary runs have zero unexpected survivors before containment and none afterward. No unrelated effect. Preserve PID, UID, start, PGID, tag, canonical root and actual namespace verification. Risk is double cleanup or signaling a reused PID. Revert consumer adapters first, retain original ownership controls and RED witnesses.

### Phase 3 — PostgreSQL lifecycle and pilot

**Objective and owners.** After C2 and C1a reduce measured repeated startup and migration work while keeping every independent scenario writable only in its own DB. `web/test-support/pg-container.ts:836–1040` already freezes a migrated template, serializes admin DDL through one control connection, creates unique clones and tracks pending/active allocations. Five direct consumers do not imply 683 profitable conversions.

| Option | Cost and complexity | Isolation decision |
|---|---|---|
| Dedicated container and migrations | Highest repeated setup, simple ownership | Required for container/server lifecycle, historical, restart, destructive and incompatible cases. Control arm. |
| Suite-owned migrated template, clone per case | One cold migration, clone I/O, WAL, connections and storage per case, existing helper | Preferred pilot for multiple compatible cases. Separate DBs share server settings and capacity. |
| Invocation-owned server with per-worker template leases | Can amortize across small files, more contention, orphan handling and coordination | Consider only after measured suite pilot. Require explicit broker ownership in the existing runner, bounded leases and verified crash cleanup. No cross-invocation daemon. |
| Shared mutable DB, resets or rollback-only wrapper | Low initial cost, breaks multi-client visibility, sequences, commits and death evidence | Reject as general isolation. No mutable sharing across independent tests. |

- [ ] **T09 M** Classify call sites by lineage, migration cutoff, storage, writer capability, global DDL, external processes, transaction shape, fixture cardinality and actual pool use. Preserve bare, UpTo, upgrade, restart, real concurrent transactions, multiple clients, cross-process, physical isolation, process-death and independent Docker modes. Keep existing qualified fault templates with their storage policy. Preserve main then Brain, journals, 512 MiB tmpfs vs volume, WAL settings and current writer declaration on every required connection.
  - [x] Classify 907 direct PostgreSQL calls across 823 integration files by lineage, cutoff, options and writer policy.
  - [x] Resolve the 39 previously dynamic direct cutoffs from lexical bindings, parameter tables and conditional branches against the main journal.
  - [x] Link 41 reviewed wrapper calls in 31 integration files to Brain, Spaces, selected hosts, Linux lifecycle and production fault allocations. Include four child-process controls and the independent Ryuk worker. Keep E2E, smoke and generator sites separate.
  - [x] Time current, paired and cutoff migration paths, clone drops and template disposal. Match all ten ready clones to their drops, including the deliberate pool error.
  - [x] Join 93 pool lifetimes against configured and effective caps, including template control pools. Verify current, paired and historical schema, migration rollback, clone teardown and unmodified writer constraints on Darwin arm64.
  - [ ] Verify remaining specialized pool and container policies on their supported platforms.
- [x] **T10 M** Exercise the existing main and main+Brain template contracts. Verify frozen source, independent writes of identical keys, clone URL propagation, committed visibility on a second connection, two workers/worktrees, template shutdown during allocation, connection leak refusal, failed migration and death. Close every pool before ordinary DROP, keep leak evidence and explicit errors. No FORCE drops or reuse of a failed template. Keep prepared data immutable, deterministic and independent of paths, clocks, authority or live sessions.
  - [x] Pass all five real template controls including concurrent private writes with identical keys and second-connection readback.
  - [x] Verify independent worktrees and owner death on Node 24 and 26. Verify a deliberate SQL migration failure with real PostgreSQL on Node 24.
- [x] **T11 M** Run matched original vs suite-template pilots in `web/lib/brain/__tests__/knowledge-review-queue.integration.test.ts` and `web/app/api/v1/ext/inbox/reviews/__tests__/route.integration.test.ts`. Confirm compatible repeated starts first. Isolate the IT-HPL-03 pair in `lib/execution-host/__tests__/selected-host-pair.integration.test.ts` as a multi-client comparison, retain dedicated controls for actual death/transport. Compare each pilot with its own original version under the same case count, seeds and pool cap. Both review suites use main+Brain. The two IT-HPL-03 cases supply the main-only arm. Compare startup, clone, migrations, connections, peak RSS, WAL/disk, elapsed and teardown. Existing triggers, brain-launch-axes and inherited-workspace are regression controls only. Exercise a single-start negative cost control. Avoid changing pool size, domain setup and DB lifecycle in the same experiment.
  - [x] Run six paired samples per arm, 36 selected passes each. Revert the candidate after its time gain missed the frozen limit and RSS rose.
  - [x] Repeat the single-start negative control with the storage probe on a dedicated client. Verify three starts in each arm and unchanged collection. Measure all three cold pairs, including holder, clone and pool closure.
  - [x] Complete the isolated paired pilot with identical collection digest, lifecycle, connection, storage and time receipts. Reject throughput rollout after both cold and warm gains missed the frozen bound.
- [x] **T12 C** Expand only winning cohorts, first multiple-start main, then compatible main+Brain. Migrate one domain batch at a time. For single-start files compare no change against invocation-local leases only if migration time dominates. Key by invocation, image, storage and ordered lineage hashes. Limit outstanding clones by measured connection/storage headroom. Record a reason for every retained specialized owner.
  - [x] Decline broad adoption. Neither measured arm qualified for rollout. Keep existing template owners and dedicated lifecycles. No invocation broker is justified by the single-start control. Report static reasons and wrapper or child links for each retained allocator.

```sh
pnpm --filter maister-web test:unit lib/db/__tests__/migration-journal-integrity.test.ts test-support/__tests__/pg-container-lifecycle.test.ts
node scripts/check-template-ownership.mjs "$INSTALLED_SIBLING_WORKTREE"
pnpm --filter maister-web test:integration test-support/__tests__/pg-container.integration.test.ts test-support/__tests__/pg-template.integration.test.ts
pnpm --filter maister-web test:integration lib/brain/__tests__/knowledge-review-queue.integration.test.ts app/api/v1/ext/inbox/reviews/__tests__/route.integration.test.ts lib/execution-host/__tests__/selected-host-pair.integration.test.ts
pnpm --filter maister-web test:integration lib/agents/__tests__/triggers.integration.test.ts lib/agents/__tests__/brain-launch-axes.integration.test.ts lib/execution-host/__tests__/inherited-workspace.integration.test.ts
```

**Gate C3.** RED cross-clone read, retained connection and interrupted allocation controls detect their seeded faults. GREEN has zero cross-case visibility, unowned sessions or dangling clones. One migration pass per selected lineage/template, one writable clone per case. Adopt only with predeclared benefit and no new contention, leaks, flake or storage overrun. Risk is server-global interference or slower one-case suites. Revert each pilot independently to dedicated containers, keep the ownership tests.

### Phase 4 — Typed domain fixtures

**Objective and owners.** After C2 and the C3 lifecycle decision reduce schema fan-out and make invalid setup visible. Use `web/test-support/`, `web/lib/__tests__/runner-fixtures`, domain services and Drizzle schema. Avoid a second product model.

- [x] **T13 M** Trace all direct Run inserts and repeated parent inserts to current-valid, historical, intentionally invalid, recovery cut or performance seed. Compare a valid example to production admission and readback. Flag missing sessions, pins, assignment fences, disabled or stale readiness, role/grant drift and fake credentials. Index remaining direct SQL by purpose and affected requirement.
  - [x] Index raw Run inserts in 153 integration files, typed inserts in 230 and direct parent inserts in 254.
  - [x] Classify the 13 current Scratch ledger inserts in the event ingestion, batch and walk suites. Keep the distinct Flow crash reconciliation witness, migration replay and assignment epochs local.
  - [x] Trace 18 Run and related tables to SQL and Drizzle sites, hooks, shared writers and enclosing case IDs. Verify both Node lines including casts and comments.
  - [x] Classify the six External delegation consumers as pre-existing caller and ancestry rows, including explicit non-child state. Keep child admission in the production route.
  - [x] Trace local callers and named hook or test callbacks for 1,760 of 1,770 shared Web integration inserts. Review the ten remaining indirect sites separately.
  - [x] Recover enclosing suite IDs for hooks and join literal test and caller IDs to primary requirement entries. Verify identical counts on both Node lines and classify the ten indirect sites in the C4 evidence.
  - [x] Resolve 60 exported writers through named imports in 508 consuming test files. Check exact bindings, shadowing, aliases, local wrappers and named hooks on both Node lines. Keep unresolved dispatch outside automatic attribution.
  - [x] Trace the ten Pending Scratch Run writes and eight default sessions in input delivery to the production Scratch step and runner snapshot. Preserve explicit private completion, rebind and local package exceptions.
  - [x] Join literal IDs, distinct requirement rows and helpers to each write. On both Node lines link 704/709 in-suite Run writes and 12/56 shared Run writes to bound consumers. Preserve evidence gaps in dynamic dispatch, hook-only and unnumbered cases.
  - [x] Link all 709 in-suite Run writes to bound consumers. Verify Playwright destructuring, aliases, fixture shadowing and injected launch/spawn factories. Preserve the distinction between provisioning and observed execution.
  - [x] Trace the indirect browser and consensus writers by key, conditional, dynamic import and consumer. Distinguish unpinned read history, crash/GC positions, the cutover predecessor, scoped disclosure, paged history and the graph-only carrier. Verify the same 709 suite and 42 support Run sites on Node 24 and 26.
  - [x] Partition all 751 Run sites by owner and purpose at 2269c446f, with 348 SQL and 403 Drizzle writes. Link exact requirements at the write where present. Verify the Workbench counter and next production task, Portfolio readback, installed revision and rejected source grants. Retain a separate check for the shared graph counter.
  - [x] Reproduce next_task_number=1 after task 1 in both graph projects. Query both Run/Task/Project relationships in reverse project order before calling createTask. Confirm next_task_number=2 in each and production allocation of task 2 without healing after the change.
- [x] **T14 M** Separate readonly scenario definitions, pure typed builders using schema insert types, transaction-bound persistence, real provisioning, owned disposal and outcome assertions. Pass explicit database/client, clock and namespace derived from invocation, worker, case and semantic label. Stable labels support replay, unique physical IDs prevent collision. Return narrow readonly handles. Separate functions for predecessor writers and invalid states, each naming the broken invariant. No arbitrary override bags or flag-driven universal builder.
  - [x] Separate typed graph task and Run definitions from persistence and isolate generated paths.
  - [x] Separate graph runtime and worktree allocations from the production scan root and Supervisor redirects. Check both Node lines for ledger ownership and retirement without touching the foreign directory.
  - [x] Keep sibling task numbers unique within one project and explicitly reuse across projects. Pass all nine wait-resolver cases and the real HITL host-pressure owner.
  - [x] Isolate 0406 HITL and attempt writes from the current Drizzle model and assert the exact 0544 null defaults after the Company upgrade.
  - [x] Verify the graph storage correction across the 26 permission deadline, host pressure, context mount and worktree cases.
  - [x] Validate typed recovery, delegation, host and Workbench definitions against Drizzle. Require Scratch inputs before writes and use a common clock for Run status and workspace fields.
  - [x] Verified the explicitly missing enabled revision in delegation and predecessor-only writers at their migration cutoffs. The paired grant, source and authority controls use case-owned clones and roots. Scratch, history, attempt and readiness writers retain their explicit timestamps or DB-issued observations. Both nine-file orders passed 51/51, alongside the 55 inherited-workspace and launch-path checks.
- [x] **T15 M** Migrate one complete vertical path per row below, then repeat by consumer group. Use production creation, review, grant and admission services for ordinary scenarios where feasible. For a costly precondition use a minimal typed writer with differential readback through the production consumer. Preserve authoritative pins and separate permission checks. Log creation counts/IDs and lineage, never secret material.
  - [x] Migrate 14 graph seed consumers and repair the invalid ADR-082 manifest. Recheck the affected suite 11/11.
  - [x] Reuse the typed event Run shape in all three suites, including the independent transaction. Verify consumer readback, stale epochs, duplicate refusal, receipts and recovery.
  - [x] Pass the private source to the Brain proposal writer at admission and keep the tied timestamp explicit. Compare authorized pagination, the denied detail, External routes and the installed personal MCP client.
  - [x] Use an active persisted admin and the real authorization module for the Workbench stop owner. Confirm the finished Scratch conflict at its original boundary.
  - [x] Send real JSON registration requests at project and package admission. Prove each denied configuration reaches its intended validation branch and still redacts input.
  - [x] Seed a real Scratch member, project and runner in one transaction. Preserve permission, pressure and redrive controls with production launch and scoped Supervisor resources.
  - [x] Create durable Flow tasks through production admission. Verify two concurrent creations allocate 1 and 2, advance the counter to 3 and have zero attempts before dispatch.
  - [x] Verify deferred R18 acceptance reaches first attempt 1 with an advanced project counter and exactly one create and prompt after a real Web death.
  - [x] Compose Portfolio and Inbox users, memberships, runner sessions, installed Flow references and production task creation. Verify the six previous fixture-only readbacks through getPortfolio for actual members, excluded projects, roles and counts.
  - [x] Resolve both native RAH and operational definitions through the trusted install, check the installed revision, and read the pinned Flow schema. Verify mixed project and company decisions with explicit active accounts, scoped memberships and production access checks.
  - [x] Complete the fourth vertical with real repository provenance and per-source denial. Six Spaces owners passed 29/29 including scoped turns, membership revocation, SSE, conversations, overview and the excluded repository. Match this to the private Brain proposal and Company grant controls. Keep the local-password state matrix and historical upgrade SQL separate.
- [x] **T16 M** Move remaining repeated current-state SQL in audited cohorts to the proven helpers. Prove same scenario in two namespaces, order reversal, denied/mixed scope and stale fence refusals. Simulate one mandatory-field change in a disposable type/fixture control, identify affected definitions and callers without modifying production schema. Require explicit review of new raw exceptions.
  - [x] Simulate a mandatory GraphRun field in memory and typecheck the builder and 78 consumer files before and after changing one definition.
  - [x] Replace 17 delegation SQL sites with typed coordinator and agent positions. Confirm all 65 cases including routing, promotion, messaging and child ID contracts.
  - [x] Reuse the graph writer in node status, timeline and evidence projections. Keep graph relationships and explicit state, exclude workspaces and sessions, and verify the one-query guard.
  - [x] Replace eight random task number writes across six Run route owners. Verify five sibling numbers and cross-project reuse in 45 cases, retaining legacy attempt baselines.
  - [x] Retire untyped schema casts, invalid node kind, random task numbers and bulk deletion in the two Portfolio owners. Compare all 49 original titles and check distinct databases, pool closure and the real Inbox denial on both Node lines.
  - [x] Route numbered Workbench tasks through insertExistingTask. Read back the counter before production admission, create task 13 after task 12 and check the published branch for the original task.
  - [x] Use one typed Pending Scratch builder across ten input delivery sites. Keep placement, claim epochs, explicit clocks and adverse pre-create states visible. Pass all 18 input delivery and 36 lifecycle cases.
  - [x] Prove the active-account precondition was missing from Portfolio. Compose active principals in Portfolio, Decisions and specialist assignments, keep the two predecessor schemas separate and remove the order-dependent account activation.
  - [x] Convert eight ordinary event Runs across seven owners to insertScratchEventRun. Keep explicit Pending, Running and NeedsInputIdle states. Retain generate_series and unnest for the projection-worker batch and horizon witnesses.
  - [x] Pass 40/40 cases in all seven event suites with the shared writer, including the real Supervisor, row locks, recovery of the killed projection process, batch limits and the original NUL payload.
  - [x] Replace 15 SQL writes in Work, consensus, plan decisions and the selected browser seed with one schema-checked unpinned Flow history writer. Compare all task and Run IDs, project, Flow, status, node, version and executor against the prior calls. Keep SQL now() within the original statement and transaction.
  - [x] Run the 16 affected browser files with two Chromium workers and compare all 50 collected project/title paths including setup. All pass on their first attempt with an empty final sweep.
  - [x] Prepare the graph task before the project insert and reserve its successor number in that same statement. Use the database default for project-only consumers. Both columns date from 0043. Typecheck, scoped lint and independent reversed PostgreSQL admission checks passed.
  - [x] Share typed terminal, independent cleanup and contract result persistence in both operational browser owners. Keep the caller transaction, timestamp, workspace identity, engine version and revision explicit. Preserve the read-only, historical and stale profile witnesses.
  - [x] Moved the twelve delegation, planning, collection and automatic launch owners to case clones. Reproduced the retained runner in delegate-agent-compat, then verified 9/9 and all 132 cases in ordinary order and seed 12056, including Git worktree cleanup.
  - [x] Verified ten consecutive 22/22 project-links runs plus a normal 22/22 owner and both 51/51 graph history, upgrade and refusal cohorts (seeds 12055 and 12067). The original first-attach conflict and inherited sibling rows are absent. The separate 55/55 inheritance replay and the 132/132 delegation permutations retain the denial and counter checks.

| Existing seam | Explicit composition and witnesses |
|---|---|
| runner-fixtures, execution-host-seed, specialist-assignment-seed | Users, accounts, roles, permissions, projects, memberships, company specialists, independent Space membership and per-source access, host registration, runner profile, grants, revision, readiness and credential **references**. Real probe where readiness is tested. |
| agent-run-seed, graph-run-seed, delegation-seed | Package revision, trust, install, attachment, agent definition/binding, task, Flow graph, Run, session, node attempt, assignment epoch and workspace generation. Separate real repository/worktree creation from rows. Isolate legacy runnerOnRun and raw predecessor inserts. |
| durable-workers-seed, turn-lost-seed, seed-token-run-owner and fault-barriers | Scratch turn, HITL incarnation and saved answer, command ID and payload identity, events, receipts, projection, checkpoint and recovery state. Distinguish valid intent, accepted effect, applied outcome and release. |
| knowledge-review-seed, librarian-seed, E2E specialist/knowledge helpers | Brain lineage, provenance, company vs project scope, revocation, disclosure and Space source grants. Keep content creation and viewer-authorized assertions independent. |

```sh
pnpm --filter maister-web typecheck
pnpm --filter maister-web test:integration lib/agents/__tests__/prompt-owners.integration.test.ts lib/flows/graph/__tests__/prompt-owners.integration.test.ts
pnpm --filter maister-web test:integration lib/specialist-assignments/__tests__/remote-company.integration.test.ts lib/agents/__tests__/company-flow-context.integration.test.ts
pnpm validate:cb-coverage
pnpm validate:spaces-coverage
```

#### Run writer review at 2269c446f

Use the Node 24 or 26 inventory at this revision. Select `table === "runs"` in `rows` and `fixtureOwners`. The key is the file and line. The owner column uses the first directory below `web/lib`, bare `lib` for its direct tests, otherwise the first directory below `web` with `seed` denoting `e2e/_seed`. This partitions all 402 files. SQL is a subset of sites. Linked counts sites with at least one bound primary requirement. Inspect `evidence.testIds` and `evidence.primaryFor` at each site for the exact links. The other 576 sites have no such primary mapping. Use their consumer and title or the documented indirect seed mapping. Preserve their behavior even without a requirement number.

| Owners | Sites | SQL | Linked | Purpose and retention decision |
| --- | ---: | ---: | ---: | --- |
| `db`, `scripts` | 96 | 75 | 20 | Historical schema and import. Keep predecessor columns at the journal cut and the original legacy payload. Keep the current schema and webhook constraints under direct insert. Hot path indexes require the distribution and bulk execution. |
| `app` | 67 | 22 | 12 | Route preconditions. Keep caller ancestry, promotion and recoverable failure state, viewer and actor visibility and private HITL data. The mutation must cross the real route. Never infer a session grant from a Run. |
| `e2e`, `seed` | 78 | 78 | 16 | Browser read history. Preserve pre-existing siblings, legacy versions, missing pins, revoked placement, cleanup and retained outcomes. Keep paged and cost populations as sets. Verify actual launch, grant or retry through the UI. The separate seed mapping lists indirect consumers. |
| `test-support` | 12 | 6 | 8 | Prepared placement and delegation. Retain partial-schema host SQL, historical admission, original parent identity and the original claim in recovery. Current event and graph writers use typed inputs. A pre-assignment event row cannot authorize a new launch. |
| `agents`, `specialist-assignments` | 83 | 56 | 42 | Pinned launch, existing parent or recovery position. Keep missed triggers, rejected context, role and scope mismatches, exhausted retry and ownership controls isolated. Remote operational integrity and cleanup receipts belong to their recorded assignment. |
| `brain`, `librarian`, `spaces` | 11 | 6 | 2 | Retained input or disclosure subject. Separate source grants from project and Space membership. Do not manufacture a current positive authorization from the snapshot. |
| `execution-host`, `scratch-runs` | 71 | 8 | 25 | Event ledger before claim, at handoff or at recovery. Keep epoch, missing session, revision, pre-create state and protocol cut explicit. Retain the bulk ingest set and the interrupted prompt receipt. |
| `flows`, `orchestrator`, `services` | 52 | 11 | 9 | Node, session, delegation or human decision already in progress. Preserve stale incarnations, budget exhaustion, terminal rejection and interrupted re-entry as non-admissible setup. Verify transitions through the owner. |
| `lib`, `scheduler`, `scheduled-launches`, `run-schedules` | 41 | 13 | 3 | Admission competitors, pending work or sweep recovery. Keep occupied capacity, stale claims and orphaned worktrees. Only the next production decision proves admission. |
| `runs`, `domain-events`, `workbench-lifecycle`, `workbench-git`, `gc` | 106 | 49 | 19 | Existing aggregate or recovery boundary. Preserve terminal and duplicate events, incarnation, PR and worktree owners, expiration clocks, legacy backfill and batched cost inputs. Keep the stale or crashed predecessor distinct from a live Run. |
| `queries`, `ext-activity`, `product-workspace`, `run-results`, `projector`, `notifications` | 76 | 20 | 11 | Read model or projection input. Keep denied subjects, stale rows, boundary timestamps, scan limits, paging ties and durable results. A projection-only row is never evidence of successful execution. |
| `tasks`, `assignments`, `review-comments`, `auto-promotion`, `evaluations` | 33 | 3 | 3 | Existing attempt, eligible source, reviewer or capacity occupant. Preserve unqualified and stale alternatives, malformed lineage and saturated dispatch. Compare admission, claim and publication to the real owner. |
| `capabilities`, `local-packages`, `mcp`, `packages`, `tokens`, `webhooks` | 25 | 1 | 5 | Access, dependency or delivery subject. Preserve scope, trust, revision and negative membership and replay state. Use real enforcement or publication for the observable result. No live credential material. |
| Total | 751 | 348 | 175 | Includes 709 in collecting files and 42 in shared modules. |

This is a disposition by boundary. It does not certify that every existing row is valid for new admission. For a new direct insert, name the invariant, cutoff or cost that requires it, identify the consumer and verify its observable result. Recheck the assignment and live readiness separately from the Run. Compare a current positive path to production creation and a persisted read before widening any writer.

**Gate C4.** Every audited direct insert has a disposition. Migrated ordinary cases use a shared typed owner and reproduce production-visible relationships. Invalid and historical cases still fail or upgrade for the specified reason. Modified field knowledge is localized and setup counts do not regress. Risk is valid-looking synthetic state that conceals a product defect. Roll back one domain consumer group at a time and retain parity controls.

### Phase 5 — Systemic instability and incident closure

**Objective and owners.** Start evidence collection at T02. Close repairs after C2 and use C3/C4 controls for affected fixture changes. Preserve the original RED before migrating any affected fixture. The incident ledger, `web/test-support/{durable-workers-ledger,fault-barriers}.ts`, `supervisor-fault-proxy` and relevant domain owners define the probes.

- [ ] **T17 M** Classify timer, timeout, polling and cleanup sites from C1 by observable completion. Trace env mutations, singleton caches, timers, listeners, shared project/user IDs, global paths and background tasks through teardown. Run permuted orders, tied timestamps and second pages. Verify stable tie-breakers, explicit pagination and scoped reset. Test `remote-company` around line 2769 for a swallowed media-session error racing a 10 s timer. Preserve actual parked-session behavior.
  - [x] Index timer and environment sites. Reproduce the IT-ROC-09 held driver and late handoff and the IT-RPW-04 restart socket failure.
  - [x] Reproduce three filtered event failures, give each case its own database and seed its stream frontier. Pass ten focused and three owner runs on Node 24.22.3.
  - [x] Reproduce the Darwin inspector deadline before the first counter write. Verify physical attempts and release the successful read on the timeout receipt on both Node lines.
  - [x] Compare the failed run with two successful 32-answer paths. All three observed a launch yield. The single unsuccessful handoff included a projection failure.
  - [x] Trace IT-CBA-05 ordinals 2 through 32 across claim, current incarnation and accepted prompt on the real 32-answer path.
  - [x] Hold the turn 24 incarnation activation until the real lifecycle projection is retrying, confirm accepted prompts on turns 2–32 and prove the retried event binds to the active turn.
  - [x] Reproduce ROC-10 granting shared users assignments:read and specialists:read before AV-06. Isolate policy principals. Verify all four remote operational and six specialist journeys in order without suppressing the duplicate-grant refusal.
  - [x] Remove the shared MAISTER_TEST_CHILD_AGENT_ID write after reproducing caller environment corruption on failed global setup. Use the seeded worker registration for browser delegation and the case-owned ID in the Node loop.
  - [x] Match the original two-worker 35-case Agent, Flow, Librarian and Scheduler selection on 4bba8cdff. Confirm the two Done successors and the downstream Russian pagination case, with zero skipped or retried titles.
  - [x] Verify the runner setup on all 19/19 original assignment, rework, active-workspace, runner-settings and task-launch gating cases with two workers, no retries.
  - [x] Identify the two simultaneous T14 completion pairs at 22:08:26.916Z and 22:08:32.820Z. The two strict-match failures per pair were confined to /runs. Preserve exact title, locale, theme, duration and layout checks on the row for the seeded Run.
  - [x] Hold the turn-24 create reply until the independent activation blocks. Reproduce 57014, command success and caller yield, bind event to the held command and host session, verify all 31 resumed turns under the original deadline.
  - [x] Reproduce the project-links first-attach conflict with seed 12055. Replace predecessor-dependent schedule state, eight suppressed detach failures and the shared writable database with 22 per-case clones. Recheck 22/22 with that seed. Explicitly seed and count both bindings before testing detach.
  - [x] Complete ten consecutive focused IT-CBA-05 invocations at 89e8a76dd. Keep all 32 answers in each invocation with the original deadline and the deliberate projection interruption.
  - [x] Reproduced 49/69 and 39/69 failures when seeds 12053/12054 exposed revoked shared grants, quarantine, active Runs and nonempty counts. Verified 4/4 hostile grant, quarantine, denial and preflight controls in four isolated catalog clones with one migration lineage and a clean sweep.
  - [x] At 40ae02f71 the 12053 shuffle improved from 20/69 to 68/69. All 69 clones closed. The real 32-answer history passed in 239711 ms. The only failure was a null cursor after two visible rows and one denied row at limit two. Seed a named third visible witness and require its exact ID and a terminal cursor on page two.
  - [ ] Verify the combined schedule in all three complete Company owners, including seeded shuffles.
  - [ ] Finish order, pagination, cache and teardown classification for the other owners.
- [ ] **T18 M** Extend existing wait helpers with separate typed receipt, durable state, readiness, stream and physical-exit predicates. Subscribe before triggering or replay from a cursor. Use read-only bounded DB observations when no event exists. Fail immediately on terminal mismatch or owner death. On deadline retain last safe value, sequence, expected identity and pending owners. Cancel and await losers, remove listeners and drain timers. No test poll drives product progress.
  - [x] Wait for the exact assignment, epoch and checkpoint on IT-ROC-09. Verify the complete remote-company file 16/16.
  - [x] Reproduce Node 24 stream disconnect loss after GC. Retain the Fetch Request for the combined signal lifetime. Verify disconnect and abort precedence on both Node lines.
  - [x] Confirm the complete Attention SSE owner including the previously open stream on Node 24.22.3.
  - [x] Verify budget enforcement against the persisted token meter, warning and stop. Exercise the stale-read interleaving at the real meter boundary.
  - [x] Correlate Scratch launch with its committed spawning receipt. Assert the superseded driver on permission park and the checkpointed outbox-pressure error independently of dialog state.
  - [x] Type the durable worker prompt ledger directly against executionCommands and remove unchecked row casts. Verify the Web typecheck and focused lint.
  - [x] Pass native macOS arm64 preflight and all three isolation part 3 owners with typed prompt ledger rows, including process death and two competing Web instances.
  - [x] Observe accepted batch retries by retry intent and matching source, require a single Done successor per source and fail on typed refusal or terminal failure with the two receipt states.
  - [x] Trace the Studio assignment race through the 401, 202, 409 and both matching persisted and SSE receipts. The idle launch client reset exactly 6,000 ms after the initial response. Exercise the replay through the authenticated Run page, still requiring 200 and the exact delivered question.
  - [x] Reproduce two unhandled pool rejections after 399 passing A/B cases. Drain all five Scratch fake host paths before the database stack closes and verify the epoch 2 session.prompt command is durably succeeded with a completion time. Six focused runs passed without a late rejection.
  - [x] Complete ten consecutive focused C3 selections, with three selected checks per invocation and successful shutdown after both prompt states.
  - [x] Replayed the delivery predicates after the fix. All ten focused runs passed 3/3 and the complete owner passed 36/36 in ordinary order and with seeds 12053 and 12054.
  - [x] Reproduce a masked event_identity_conflict for an outbound host. Verify the selected host is marked unavailable with the exact reason and the caller receives the original CONFLICT. Ingestion and the Stage D upgrade guard passed 25/25.
  - [ ] Complete typed stream, persisted outcome and physical exit predicates for other incident families.
- [ ] **T19 M** Execute both External experiments and the gallery experiment from the ledger. For IT-EXSG-01 replace the first-item assumption in the diagnostic by finding the exact seeded agent across pages. Attribute both U and S Run IDs, reconcile their distinct duplicate outcomes and capture membership changes in the guarded impact sets. Freeze both admissions through update, then force settlement across preview/update to prove the intended 409. Require successful stable update and denied reader without advancing a stale operation. Never loop until a 200. Check stale conflict vs valid uninterrupted flow, authorization before and after preview, and committed visible browser selection. Separately force stale epochs in `live-remote-operational.spec.ts:256–288`. Require host and strictly advanced epoch in one observation before accepting recovery. Use actual authorized live execution only for live claims.
  - [x] Select the seeded project and agent, verify the entire External lane and pair the browser epoch with the expected owner.
  - [x] Hold both user and service agent prompts, verify authorized and denied updates, then settle the user prompt between preview and mutation. Verify the work set shrinks, the stale write fails and its revision remains unchanged on both packaged transports.
  - [x] Hold a real writer across the first Scratch GET on both packaged transports and distinguish transaction conflicts from an invalid cursor at the route.
  - [x] Delay the baseline preview until the alternate decodes. Verify both selected IDs, responses, decoded images and the delivered region on Node 24 and 26.
  - [x] Bound clarification recovery to the latest assignment row before and after the answer. IT-ROE-10 with real Supervisors refused parked B at epoch 1 while C was available, then observed B at epoch 2. Private live execution remains separate.
  - [ ] Verify live recovery on an authorized target and compare against the historical failures.
- [ ] **T20 M** Verify master’s new real HTTP controls in `supervisor/src/__tests__/workload-company-runner-check.test.ts` under the unit project. Compare against parent code with the same witness supplied in an isolated reproduction. Distinguish completed POST, disconnect before reply and already-destroyed response. Exercise A/B and installed Stage D separately. A passing control needs no new product change. Force two eligible runners, one stale or refused, an unapplied grant, then revocation and regrant while a probe is in flight. Observe demand, dispatch, response and fenced write on direct, WSS and HTTPS polling where supported. Compare fresh suite vs singleton-contaminated order. Keep manual and user-request denial and actual installed-peer evidence.
  - [x] Pass the two real HTTP disconnect controls and P2-C1 with the binding revision predicate.
  - [x] Drive two real runner records through demand, binding and placement, with late replies in both directions and revoke/regrant during a probe. Keep equal-time semantics and require separate fresh evidence for the renewed grant.
  - [x] Exercise the real Company runner observation order on 1205aa1ff. Pass IT-ROC-05 ten consecutive times and all 17 remote-company cases three times including shuffle seeds 12051 and 12052 under concurrent load.
  - [ ] Complete installed transport and ordering repetitions against the historical profile.
- [ ] **T21 M** Execute Intel W06/W08, L1 and S1 D-A8 experiments. For L1 log elapsed and remaining budget at entry, interrupt acceptance, cancelled terminal receipt, single application, stray adapter signal and same-session next prompt. Compare focused L1 against the preceding five cases plus L1 and all eight in original order. Keep the complete part as the qualifying command. Inspect whether compilation, cumulative suite work or a blocked transition exhausts the ceiling. Place two-owner barriers at durable intent, host effect, replay and completion. Exercise death during recovery and verify one logical effect, idempotent same-payload replay, changed-payload refusal and successor authority. Reconcile job budget and PG errors separately. For each confirmed defect commit a focused repair at its owning layer with the RED record, no unrelated production edits.
  - [x] Correlate Scratch continuation with its command and classify master Intel and installed permission evidence.
  - [x] Verify real S1 and S3 on Darwin arm64 after a fresh preflight. Keep the original command, payload, session, worker and permission assertions.
  - [ ] Reproduce W06/W08, L1 and S1 on Intel and the corresponding installed profiles.

```sh
pnpm --filter @maister/supervisor test:unit src/__tests__/workload-company-runner-check.test.ts
pnpm --filter maister-web test:integration app/api/v1/ext/__tests__/mcp-packaged.integration.test.ts
pnpm --filter maister-web test:integration app/api/v1/ext/__tests__/mcp-packaged.integration.test.ts --sequence.shuffle --sequence.seed=1729
pnpm --filter maister-web test:integration lib/specialist-assignments/__tests__/remote-company.integration.test.ts
pnpm --filter maister-web test:integration:ab --shard 1/3
pnpm --filter maister-web test:e2e:execution-ab --grep 'E2E-MRV-04'
pnpm test:stage-d-evidence
pnpm --filter maister-web test:integration:isolation --part 2/6
pnpm --filter maister-web test:integration:isolation --part 4/6
```

The Supervisor control requires the reviewed master base. Run the shuffle diagnostic after confirming the installed CLI's sequence flags. Record actual case order. For filtered process-death diagnostics use the C2 owned harness including production global setup, never a fabricated CI receipt. The last two commands require Darwin after preflight. The Stage D script tests evidence validation only. Use the signed job for installed proof.

**Gate C5.** Each confirmed defect has RED → GREEN and causal classification. Validate in isolation, owning suite, reversed and shuffled order with recorded seeds, supported worker counts, controlled load and native platform per the stability policy. Full regression and final hosted repetitions are C10 obligations. Unreproduced required failures remain open. Risk is waiting past a real defect. Reverse the offending change alone, keep the discriminator and restore prior deadline.

### Phase 6 — Large integration suites and support

**Objective and owners.** After C3–C5 reduce coupling without multiplying collection-time work. Scope `web/lib/**/__tests__/` and `web/test-support/fake-execution-host.ts`. Rank all 45 files by repeated SQL, acquired resources, shared state, historical guarantees and change frequency. File length alone cannot justify a split.

- [x] **T22 M** Map each title and setup/cleanup span in `agents/company-agent-context` and `company-flow-context` to authorization, context selection, capability disclosure, launch, continuation or upgrade. Extract named arrange/action/assert steps for IT-CBA-02. Split only independently constructible histories. Keep company-flow's 0247 predecessor, early 0360, 0248–54 row snapshots and remaining journal order as one dedicated proof.
  - [x] Extract four coordinator operations without splitting the IT-CBA-02 sequence. Verify the selected title.
  - [x] Map all 69 Agent and 48 Flow titles with their setup and teardown intervals. Compare dynamic title multisets against master.
  - [x] Retain the stale coordinator refusal at the reservation race and run all 48 Flow cases. Verify the 0247 database boundary and match the runtime list.
  - [x] Replace pre-admission host pressure with a real occupied scheduler slot. Preserve the pressure refusal and make cron dispatch explicit.
  - [x] Confirm the Agent execution report and setup counts. Track the separate clarification interruption in C5.
- [x] **T23 M** Separate `agents/remote-operational` and `specialist-assignments/remote-company` by profile, transport, grant, refusal, recovery and governance. Replace suite-wide mutable DB/cache and default-runner coupling with case-owned state. Keep real probe cases distinct from synthetic preconditions. Extract setup for `execution-host/selected-host-pair` and `command-recovery` without losing host identity, physical death or receipt ordering.
  - [x] Isolate the remote-company parked driver and scheduler handoff while preserving IT-ROC-07 traversal.
  - [x] Give each ROE and ROC case a fresh writable database. Keep ROE-01–04 placement, refusal and grant setup distinct from ROI disposal and ROE-05 integrity. Keep S1 and ROC-10 direct/WSS/HTTPS-poll probes and P2 gateway reconciliation on real transports. ROC-01/03/05 retain governance, ROC-06–09 retain launch, Flow, stand and recovery ownership.
  - [x] Compare both full remote inventories and both host owners. Keep the same four collectors to preserve IDs, real restart sequences and setup cardinality.
- [x] **T24 M** Factor shared intent/session constructors from Agent and Flow `prompt-owners`, consensus, Scratch `scratch-phase5-lifecycle` and `dispatch-window`. Keep graph revision, node attempts, turn, permission incarnation and crash windows visible at each call. Preserve long real-adapter sequences and fixed isolation titles. Use the single collecting file with imported helpers first. Keep traceability IDs discoverable in the files scanned by the validator.
  - [x] Move compatible graph consumers to typed Run and task creation.
  - [x] Isolate all 36 Scratch lifecycle cases and factor their project, membership, runner and tool-free setup. Verify normal and shuffled orders against the same title inventory.
  - [x] Share projection startup and teardown for Agent, Flow and consensus. Compare all 183 real outcomes with the dynamic title inventory.
  - [x] Reuse complete adapter records. Match session and incarnation to the active assignment before signalling the owned process. Observe Scratch command state separately from completion.
  - [x] Reproduce the seven Flow context drivers still running after state transition. Await their successful physical exit and verify all seven outcomes.
  - [x] Run the seven repaired Flow cases ten consecutive times, including nine seeded shuffles. Confirm all sweeps and setup counts.
  - [x] Verify the final shared prompt driver and setup counts through the full three-suite run.
- [x] **T25 M** Separate fake host wire errors, replay/command receipts, stream queues, canonical event sink and memory clients behind existing exports. Compare equivalent observable outcomes against real Supervisor controls. Do not migrate transport tests to the fake. Apply proven extractions to remaining high-cost files in reviewed batches, or document why atomic. E2E seed decomposition belongs to C7.
  - [x] Extract wire refusals, replay and receipts, event sink and memory client behind existing exports.
  - [x] Verify stream queues and parity with real Supervisor controls.
  - [x] Review all 45 large files by boundary. Preserve historical and physical controls and apply the extracted queues through the existing fake host interface.

```sh
pnpm --filter maister-web test:integration lib/agents/__tests__/company-agent-context.integration.test.ts lib/agents/__tests__/company-flow-context.integration.test.ts
pnpm --filter maister-web test:integration lib/agents/__tests__/remote-operational.integration.test.ts lib/specialist-assignments/__tests__/remote-company.integration.test.ts
pnpm --filter maister-web test:integration lib/scratch-runs/__tests__/scratch-phase5-lifecycle.integration.test.ts lib/execution-host/__tests__/command-recovery.integration.test.ts
pnpm --filter maister-web test:integration:ab
pnpm validate:remote-operational-coverage
pnpm validate:cb-coverage
pnpm validate:ai-output-repair-coverage
```

**Gate C6.** Rerun C4 prompt owners and C5 dispatch plus full isolation for changed controls. Diff title/ID sets, ordering witnesses, setup spans and resource counts before and after each extraction. No extra container, migration, build, boot or other expensive setup due to splitting. Confirm removed preconditions fail the expected assertion. Risk is accidental loss of transaction scope or registration. Rejoin the entry file and revert one extraction without changing its fixture contract.

#### Company ownership map and extraction limits

The declaration lines below use the C6 cleanup checkpoint. Each inclusive range includes all runtime expansions of the declarations in it. The independent Vitest lists from `177e92cda` and this checkout used `--no-staticParse --includeTaskLocation --maxWorkers=1`. The file, project and expanded name multisets match. Keep those names when the lines move.

| Owner and lines | Cases | Behavior and reason for retaining a shared history |
| --- | ---: | --- |
| Agent 471–901 | setup | One main+Brain database, private home, grants, reviewed installs and specialist. Register the home in the process ledger. Dispose the DB before the home and restore spies and environment even on failed setup. |
| Agent 904 | 1 | Source and context identity after catalog removal |
| Agent 1116–2366 | 4 | Launch preflight, real directory adoption, HTTP, cron and webhook intake |
| Agent 2814 | 3 | Working context projection with explicit reader, disabled and denied authorities |
| Agent 2988–4698 | 6 | Clarification checkpoints, cancellation, exact resumed input and sealed file. Keep the 32-answer boundary on the same assignment. |
| Agent 4701 | 1 | IT-CBA-02 retains project attachment, original admission, queue and delegation witnesses through the extracted coordinator steps |
| Agent 8904 | 3 | Human permission on live, checkpointed and cancelled delivery |
| Agent 9442–10071 | 6 | Admission contention, cancellation ownership, binding and real dispatch |
| Agent 10366–10795 | 11 | Authority, trust, stale revisions, role, configuration and kill-switch refusals |
| Agent 10970–11596 | 5 | Immutable assignment, scoped credentials, human work, rotation and input authority |
| Agent 11798–12984 | 11 | Observation prerequisites, retry sources, placement, epoch and handoff |
| Agent 13209 | 3 | Delegation grants and results through budget, parent and child interruption |
| Agent 15164–16637 | 8 | Disclosure, attribution, pagination, revocation, Brain access and directory reads |
| Agent 16791–17216 | 4 | Terminal effects, failed bytes, acknowledgement and cleanup |
| Agent 17264–17282 and 17840 | 3 | Explicit admission, project child continuation and installation-scoped MCP disclosure |
| Flow 363–781 | setup | One database at 0247. Apply 0360 before 0248–0254, retain before/after rows and skip only that already applied 0360 in the remaining journal. Same disposal order as Agent. |
| Flow 960 | 1 | Historical standalone, Project, private Run and credential bytes |
| Flow 1030–1152 | 10 | Host range, reviewed authority, schema identity and configuration |
| Flow 1250–1558 | 17 | Reservation, graph provenance, routing and immutable coordinator links at commit |
| Flow 1575–1983 | 3 | Frozen sessions, placement, adoption and directory ownership |
| Flow 2091–2214 | 2 | Crash outcome and cancellation before launch |
| Flow 2398 and 3589 | 2 | Real driver execution and resuming the same node after clarification |
| Flow 4473–4903 | 3 | Stop race, published output recovery and retained failure evidence |
| Flow 5054–5720 | 3 | Human and permission waits, revocation and host restart |
| Flow 6282–6791 | 5 | Persona, disclosure limits, node authority, token rotation and configuration fencing |
| Flow 7067–7234 | 2 | Pre-traversal retry evidence and current authority after revocation |

**Large-file review.** At this checkpoint 45 Web integration files exceed 2,000 lines. Classify by the first matching boundary, then inspect the scenario before moving code. These counts describe source dependencies, not runtime costs.

- Six use predecessor, bare or explicit migration paths. Keep Company Flow, remote operational upgrade, inherited workspace, event ingest, specialist store and stand intent in their journal or transaction boundaries. Moving them to a current-state fake would remove the historical witness.
- Thirteen additional suites reference real server, gateway or physical isolation startup. Keep their original transport, stop order and process witnesses. Share the projection lifetime for the three prompt owners. Keep boot and restart options at the call site.
- Fifteen more directly use the in-memory host family. The shared wire, stream, receipt and event changes apply behind the same exports to the three Run routes, reconcile, triggers, injected disclosure, orchestrator park, budget watchdog, five Scratch files and two task launch files. Preserve per-case scripts, authority and command order.
- The other eleven include invitations, Knowledge, remote intake, remote triage, WSS relay, attach, Scratch lessons, sync target, assignment delivery, remote Company and the cleanup control. Preserve their retained peer, grant, repository or cleanup boundaries. They have no direct fake host construction to extract. Review domain SQL and remote setup separately under T13–16 and T23.

### Phase 7 — E2E fixture architecture

**Objective and owners.** After C2–C5, provision only selected journeys. `web/e2e/run.ts` mints a fresh invocation and starts bare PG even for listing. `_seed/prepare-db.ts` runs main, Brain and synchronous seed before production startup. `_seed/seed-e2e.ts` eagerly constructs unrelated domains. Auth, runtime, stub and fake Git state have checkout-local readers. Default fullyParallel execution can overlap mutations.

- [x] **T26 M** Build a typed project/spec-to-fixture dependency map using all nine `web/playwright*.config.ts` selectors, grep, setup dependencies and actual Playwright collection. Keep minimal migration-compatible installation, auth users and required references. Split `_seed/fixtures.ts` into validated narrow result shapes. Extract existing Scratch, knowledge, specialist, Studio and task helpers, then packages/Git, graph, agent, Run, media and recovery sets. Encode m43 → m22 and recursive harness → shared package prerequisites. Fail unmapped selections explicitly.
  - [x] Collect all nine Playwright configurations and dispatch native, Spaces, base and standard seeds from selected owners.
  - [x] Join eleven Playwright lists to 119 specs and 136 project/file pairs. Validate the admin, native and Spaces result shapes. Distinguish declaring helpers from collecting specs.
  - [x] Verify mixed minimal sets in a real browser. The auth setup, rework and four Spaces journeys pass together on the admin, platform and Spaces sets.
  - [x] Register all 135 wrapper-owned pairs with their seed and known shared fixture reads. Preserve the separate Stage D TLS owner and reject unknown pairs before database startup.
  - [x] Select admin and platform only for scheduler, MCP catalog and model suggestions. Confirm setup and five journeys on real Chromium with the minimal database.
  - [x] Register the four External Chromium cases by collecting spec and compose the union from Playwright’s private plan. Select Scratch detail for Structured Ask, bind its source Run by ID and the schedule task by project, task and Flow. Verify selection controls and Web types.
  - [x] Compare standard and selected External Chromium reports, 22/22 on both, equal selection digests and full title inventory. Verify the exact task and Scratch identifiers through their consumers.
  - [x] Verify both the base and Spaces paths after consolidation. Give three delegation owners one invocation-scoped worker installation and link the exact revision and installation IDs. Verify independent selection without seeding sibling projects in the wrapper controls.
  - [x] Verify the three coordinator writers independently and together with execution host placement against actual Chromium collection.
  - [x] Replay all 37 Workbench, cutover, task context and transcript cases together and both cutover cases alone with exact collection, M22 and history only.
  - [x] Wire twelve review and worktree owners to their selected writers and validate record shapes by key. Exclude placeholder HITL IDs from Sync, Reopen and ADR-160.
  - [x] Replay the twelve selected review and Git owners 20/20. Compare both M11c cases across three consecutive repeats plus auth, including scope visibility and strict refusal with zero side effects.
  - [x] Use the typed M22 and M11a records in Child Run Peek. Assert the Flow-only selector requires M22 without a mutable HITL review on both engines. Reuse the verified Scratch, Spaces and transcript readers for specialist projects.
  - [x] Verify all 30 Child Run Peek results against the original default browser inventory. Execute five Flow controls per engine, including E2E-RWS-06, with only M15 and M22 on top of base.
  - [x] Validate ten Run fixture records independently in selected and standard profiles. Preserve the explicit M19 non-recoverable identifiers and separate Consensus from M17.
  - [x] Compare all 41 Chromium outcomes from eleven selected Run specs and auth with the original inventory at 8cb1c7451. Confirm the ten declared sets plus base and no retries.
  - [x] Extract the Work, Activity and Desk writers with validated records. Declare the admin's HITL, crash and review witnesses explicitly and provide the anonymous-to-project reader independently of the Activity cursor.
  - [x] Migrate 15 board consumers to selected writers and validated board, Workbench and Scratch readers. Record package-management's implicit M22 and Studio Local Edit's second project. Remove standard provisioning for seven Studio and onboarding selections.
  - [x] Compare the 50 collected Work, Push, task, webhook, board, ACP and automation outcomes against the independent full list. Pass every first attempt on two workers with only board, scratch and workTable beyond the base install.
  - [x] Pass all 29 package, Studio and onboarding titles on two workers using only board, m22 and scratch beyond the base. Move Inbox, Scratch, Clipboard and localization reads to named, validated sets including the real M11a review and the Scratch project skill.
  - [x] Resolve hidden M22 ownership in Memory disclosure and direct default runner use in Studio catalog preparation. Give the browser owner map typed writers and validated records for platform agents, registration and Flow package viewer.
  - [x] Resolve the final six aggregate profiles. Rejoin all eleven independent reports, 119 files and 136 distinct pairs (90 selected, 41 base, 2 Spaces, 2 native and one Stage D). Replace the unchecked aggregate reader and reject absent authentication dependencies.
  - [x] Pass the mixed Product and comment journeys at 70c60cb80, Chromium and Firefox. The independent product collection matched all 30 title occurrences on attempt zero.
  - [x] Pass the complete default collection after aggregate seed removal at 2269c446f. Match all 421 setup, file, project and title occurrences with zero retries or skipped cases.
  - [x] Run both Flow browsers including E2E-RWS-06 (11/11). Diagnose the Settings reconciliation of e2e-codex-sol against a Claude-only Supervisor in WI-03. Configure both local fixture adapters and check the exact runner in the UI.
  - [x] Match the reference title and project multisets with first-attempt passes for Knowledge Firefox (40), Librarian on default and four alternate ports (16 each) and WI-03/WI-07 with auth on alternate Web and Supervisor ports (2). Check three real Studio races and the setup on separate Studio endpoints.
  - [x] Execution A/B acknowledged Codex readiness three times. Both complete executions on the separate port pair matched the 10/10 original project/title paths with first-attempt passes. Studio passed the first full three-case selection.
  - [x] Compared all six specialist profiles to the independent Playwright lists. Flow 11/11, Knowledge 40/40, Librarian 16/16, Execution A/B 10/10 twice, Studio 3/3 twice and Product Firefox 15/15 twice. Each title passed without a retry. Native selection checks stay separate from private live execution.
- [x] **T26a M** Resolve the selection/seed dependency before extracting sets. Today `playwright.config.ts` consumes DB configuration, `auth.setup.ts` reads a fixed fixture file and `run.ts` selects native initialization from explicit basenames. Check discovery imports for runtime reads. Compare actual selected project, setup dependencies and cases under exact file, directory, regex, grep, project-only, list, empty and mixed-native arguments. Use the installed Playwright collector as authority, independently verify actual execution matches the provisioned selection, and reject unsupported mixed profiles before DB writes. No second regex grammar. Keep the working seeded list path until a separate discovery-only path passes parity. Record selection and seed-set IDs, never session data.
- [ ] **T27 M** Provision immutable references once per invocation. Use test-scoped Playwright fixtures built on `isolated-admin.ts` and `withE2EDb` for independent users, writable projects, membership, tasks, runs, uploads, branches, cursors and session state. Key by invocation/project/worker/case. Maintain ADR-135's one DB per invocation. For independent mutating cases use a distinct invocation and database, with a separately verified Web runtime, unless a reviewed isolated clone binding is introduced. A namespace alone cannot isolate global scans, roles, queues or singleton settings. Restrict shared provisioning to immutable input, keep one intentionally dependent journey atomic, and measure the extra cost before rollout. Keep sequential steps when history is the behavior. Test concurrent scenarios with identical display names and distinct owners.
  - [x] Provision a minimal base and Spaces subset. Create separate rework projects, Runs, worktrees and HITL requests for both Flow browsers.
  - [x] Separate the admin edit, filter and hard-delete accounts from the M13 assignment actor and M22 viewer. Verify the base, mixed Spaces and standard selectors.
  - [x] Verify auth setup and six independent account mutations and lookups in Chromium. Both fully parallel workers executed three cases each with no skips or retries.
  - [x] Move all seven rail cases off the shared serial project. Create only the requested Flow or Scratch state with project-local teardown. Confirm both repeats on two Chromium workers.
  - [x] Give the clipboard Space a private project and remove owned records after use. Run E2E-CLIP-12 before PW-01 and preserve the assertion of exactly one expanded standalone project.
  - [x] Give each Plan Review its own project, parent and children with a validated PlanReviewV1 question and option set. Verify reverse insertion, per-answer receipts and parent chat across three repetitions with two workers.
  - [x] Give the clipboard assignment its own principal, trusted installation, agent stem and grants. Prove its image survives a 201 and detail reload, then run all six assignment cases in the same Chromium database.
  - [x] Use atomic project-local task numbers, named default sessions, per-case Run provisioning and disposal for task context and transcript. Verify both in the two-worker history group.
  - [x] Prove rework and comment submission have no shared mutable gate with child navigation and Gate Chat. Replay all five consumers together, 36 first-attempt passes including setup.
  - [x] Run both Consensus locales and M17 twice on two workers in one database. All 11 outcomes including auth matched the reference with no retries. Preserve the single-card checks and clean sweep.
  - [x] Replay nine Flow editor journeys twice with two Chromium workers. The base-only selection passed all 19 original outcomes including auth at 758952f1a and the final sweep was clean.
  - [x] Run the five package and Studio scenarios with external bootstrap disabled. All 11 collected cases including authentication passed on two Chromium workers. Reproduce Work C1 failing on two DOM copies of the same Page 2 link and select by accessible name in all four numbered pagination specs.
  - [x] Pass all 33 Work, Desk, Activity and Push titles on two workers, including 52 distinct rows across two pages. Match the Incoming page locator to the explicit Russian locale before validating its href and current state.
  - [x] Give E2E-CLR-03 a scenario-owned recipient and server-allocated task number. Verify the recipient answers through Inbox, the answer persists, and concurrent Work and Push scopes remain intact.
  - [x] Move password reset, pending and disabled login, assignment actor and admin-account lifecycle rows into their owning cases. Delete five unneeded shared users and the cross-project viewer grant from full setup. Verify type safety on Node 24.
  - [x] Verify the scoped authorization cohort against the original 20 collected cases on two Chromium workers, including OIDC, lifecycle and administration.
  - [x] Reproduce the missing Scratch dialog in a focused selection, then pass the same 21/21 on two workers at 0cc661b9c, exact original titles including setup, zero retries.
  - [x] Pass all 49/49 original setup, agent, memory, Company, registration, assignments, membership and administration cases across 12 authed specs on two workers at 0cc661b9c, without retry.
  - [x] Separate three Librarian conversation writers after B3 inherited the keyboard question. Keep the exact composer Y and check the localized send reason across all six layouts. Pass three two-worker repetitions with setup (7/7), then all 50 titles across the affected owners.
  - [x] Reproduce stale impact after a held Run in E2E-CAP-05. Confirm Abandoned on the requested Run, refresh the review and require successful save before checking UI state in EN and RU. Pass 3 focused repetitions and the complete two-worker owner. Record the following independent teardown failure.
  - [x] Run E2E-ROE-06 cleanup rearm three times and both operational files twice on two Chromium workers at 5b164fd36, each 11/11 on the first attempt with a clean sweep. Include the viewer refusal and verify the rearm receipt at revision 7.
  - [x] Trace Firefox SPC-08 through confirmation and NS_BINDING_ABORTED during history reload. Check the exact 201 receipt and initiative URL across three consumers. Require a successful full document request followed by the same heading and links in SPC-08.
  - [x] Reproduced NS_BINDING_ABORTED on a direct same-tab document GET as well as history reload. At faf171edc checked the SPA heading and 201 ID, read the committed URL in a fresh signed-in tab, reloaded it with HTTP 200 and rechecked the heading, then used all original task links. Three focused Firefox repetitions and two complete Product runs passed 15/15 each.
  - [x] On ef2e4a2fb the two-worker Firefox replay ran three publications and three release reviews in one invocation with distinct project pairs, task counters, Space IDs and receipts. All seven outcomes including authenticated setup passed without a retry.
  - [x] Rejoin Product Firefox twice (15/15 each) and Chromium Spaces (5/5) with the new project counters at ef2e4a2fb. Match every title, project and attempt to independent collection.
  - [x] Reproduce two projects_pkey failures in three concurrent Work pagination repeats. Use case-scoped projects and transactional writes for 52 rows with identical display names. At 74a83c2d2 all three repeats and both two-worker owner runs passed, 4/4 and 7/7 twice. Assert all original keys across both pages.
  - [x] At 12dff5e71 verify per-scenario M19 deadlines, retained historical runs and transaction-scoped exclusion between test callers of system_sweep. Three concurrent repetitions passed 7/7 with auth. Both complete two-worker runs of the three owners matched independent collection at 11/11 including wrong-token refusal.
  - [ ] Move remaining mutable scenarios to independent provisioning and verify concurrent writers.
- [x] **T28 M** Move auth setup, storageState, all direct fixtures.json readers, .runtime, fake-gh, stub sessions, logs and Git roots together under owned paths. Coordinate E2E_PORT and E2E_SUPERVISOR_PORT, preserve explicit allocation semantics. Use cancellation-aware owned preparation children, with the invocation environment before migration and seed. Keep migrations before server guard and login. Preserve volume-backed `live-company-brain-specialists.spec.ts` and `live-stand-specialists.spec.ts` with native seed and empty Run ledger. Reject incompatible mixed requests. Include `web/e2e/auth.setup.ts`, config-level `storageState`, Librarian runtime directories and `web/e2e/output-repair-rework.spec.ts` direct readers. Avoid copying mutable storage state across users. Cover unauthorized access and mixed project visibility with parallel workers.
  - [x] Move auth and runtime paths in 45 browser/config files to private roots and reject mixed native selections before provisioning.
  - [x] Give the Vitest orchestrator its own registered browser state root before loading the shared supervisor. Exercise the complete delegation, park and resume over HTTP and SSE.
  - [x] Interrupt both standard and selected seeds and pre-migration allocation after moving Workbench Git to selected. Confirm exit 143, an empty owner sweep and no residual roots for all three.
  - [x] After reproducing the 5,010 ms Web drain that outlived its controller, verify three consecutive real authenticated interruptions at 62a34f1b5. Each returned 143 with a clean sweep, one DB stop, no surviving owned container or process and removed roots.
  - [x] Reject equal Web and Supervisor ports and out-of-range values in the real Playwright collection. Bind cookies and request origins to the configured baseURL in five specs. Verify the independent port-owner failure still releases its pool.
  - [x] Verify 31/31 budget, Consensus, Observatory, Product and localization titles on a non-default port pair with two Chromium workers.
  - [x] Validate distinct Execution A/B, Studio/live and Librarian endpoints, including both Librarian control servers. Probe equal pairs, out-of-range values and the real TSX import used by the Librarian Web child.
  - [x] Confirm the six T26 specialist selections on owned endpoints, including the two-worker Product and visibility checks. Cross-check T08a real volume removal, T29 rejection and the native empty-ledger boundary. Private provider journeys still require a separately authorized target.
- [x] **T29 M** Verify selected-only, full, filtered, empty and list collection. Make list metadata-only if selection parity is proven. Compare real journeys across EN/RU, role/name and scoped stable locators, focus/history, denial, SSE replay, recovery, files, Git and actual host interactions. Wait for the precise response or visible result. Exercise one and multiple workers, failing global setup and browser exit. Keep trace-on-failure where allowed and zero retries.
  - [x] Verify metadata-only lists, rejected empty selection, Spaces, Flow in Chromium and Firefox, and six Structured Ask results including RU.
  - [x] Exercise the full Knowledge Firefox selection including authored drafts, Inbox badge isolation and real clipboard reads. Match all 40 outcomes to the independent list.
  - [x] Repeat Knowledge Firefox from a fresh database and run K07, AV-04 and Scratch copy in Chromium with two workers. Match both reports including the authentication dependency.
  - [x] Verify an actual revision change during a Next build prevents browser startup, then run the same title inventory on a stable revision with only admin and platform data.
  - [x] Reproduce the exiting Project popover alongside the scheduler edit dialog. Await detachment by controlled list ID and identify the editor by its accessible name. Verify all three Scheduler journeys.
  - [x] Require the actual package RSC response after revocation and separate stale operational revision feedback into the inline alert and the notification. Confirm both denial outcomes, 409, rearm and acknowledgement.
  - [x] Drive the unified new-file diff through its numbered row and hover control, verifying the submitted file, new side, line and body before the reply, resolution and rework sequence.
  - [x] Check active-board emptiness and focus through rapid close after delayed RSC delivery. Preserve the global absence assertion for revoked access. Replay the 11 affected specs together, 47/47 without retries or skips.
  - [x] Run all 421 default Chromium results on ee52c770a, including the seven earlier failures and five previously blocked cases. Match the independent project and full-title multiset with zero retries, skips, flaky outcomes or process leaks.
  - [x] Verify the real fixed-port failure in global setup, the earlier interrupted browser’s 143 and clean sweep, and the selected base and Spaces paths with two workers. Match 15/15 and 12/12 including setup to the independent list, with zero retries, skips or leaks.
- [x] **T30 C** If repeated builds dominate, pilot one parent-owned verified build for compatible sequential browser groups. Extend `real-web.ts` build handle and `e2e/build-web.ts` checks, matching source/dependency fingerprint, Node, platform, profile, build-time env, route set and BUILD_ID. Separate runtime roots and mutable caches. Reject dirty, replaced or stale artifacts and concurrent writers. Preserve cold build, install, image and signed checks. Never bypass the invocation stamp.
  - [x] Attribute 37 successful local browser invocations by build receipt and Playwright report. Identify hosted sequential pairs and their ownership boundaries. Record setup, selection, build, execution and cleanup spans separately for hosted comparison.
  - [x] Measure the Structured Ask and Artifact groups at cef87ff1c and reject cross-invocation reuse. Both are build-dominated locally. The wrapper passes a different live DB_URL, worktree root, state root and invocation into each compile. Neither group has equal build inputs or a common owner. Verify the first invocation rejects the replacement and the second reads its own BUILD_ID. Keep fresh builds with independent caches and databases. No hosted or build-count saving claimed.

```sh
pnpm --filter maister-web test:unit e2e/__tests__/run.test.ts
pnpm --filter maister-web test:e2e --project=authed e2e/output-repair-rework.spec.ts e2e/workbench-git.spec.ts
pnpm --filter maister-web test:e2e:flow
pnpm --filter maister-web test:e2e --config playwright.product.config.ts e2e/product-artifact-review.spec.ts --workers=1
pnpm --filter maister-web test:e2e --config playwright.knowledge.config.ts --project=knowledge-firefox
pnpm --filter maister-web test:e2e:execution-ab
pnpm --filter maister-web test:e2e:studio-catalog
pnpm --filter maister-web test:e2e:librarian
```

**Gate C7.** Verify E2E-RWS-06 actually executes in both Flow projects. Test project selection against the original nine configs, including the dedicated host-authorization config launched by Stage D. The ordinary Librarian browser command covers its acceptance peer only. Where separately authorized, run `node scripts/qualify-librarian.mjs --adapter claude --grep QL-SPACES-01` and applicable personal Claude/Codex scenarios with reaping enabled and verify actual browser case results. The launcher prints requested scenarios, which cannot alone establish collection. Same project/case inventory and critical journey outcomes with zero cross-scenario writes, leaked sessions or background effects. Unselected datasets have zero provisioning. A missing dependency and changed build fingerprint must fail controls. Record row, build and wall deltas. Risk is an implicit seed dependency or stale build. Revert one domain with its readers, or restore fresh builds independently.

### Phase 8 — Semantic deduplication and coverage preservation

**Objective and owners.** After C6/C7 distinguish cost duplication from necessary layered evidence. Root requirement groups, domain matrices, `scripts/external-case-inventory.json`, package collectors and frozen isolation titles own the regression contract. No deletion quota.

- [x] **T31 M** Join C1 records by requirement, precondition, actor, stimulus, observable outcome, boundary, transport, runtime, fault window and unique historical risk. Compare unit/service/route/packaged/browser/qualification and cross-package cases. Start with graph vs agent ownership, External service/route/wire, native vs fixture install, browser defaults vs specialized projects. Classify keep, parameterize, share setup, split, move, obsolete or identical.
  - [x] Classify repeated CI executions by Node, platform, installed transport and project. Preserve distinct replica witnesses.
  - [x] Review the sole repeated full title within one Darwin Web integration file. Retain all three pre-persistence validators.
  - [x] Review all 15 repeated Web unit title groups across eight files. Keep their 41 input and outcome witnesses.
  - [x] Retain the five Supervisor executions sharing two titles. No repeated full titles within one owner in either MCP project, the Node report or any one of the eleven browser lists.
  - [x] Compare full titles across owners in seven Vitest lists and eleven Playwright selections (22,415 entries). Keep the three different form or dialog pairs and two package runtime entry points. Review the remaining ADR-116 predicate pair under T33.
  - [x] Compare the 95 multi-project requirement keys and their owner sets using the decision table below. Retain the 68 unit/integration, 15 browser/integration, four browser/unit, six three-project and two qualification/integration groups. Match generated occurrences separately under T34.
- [x] **T32 M** For every proposed deletion or move record original path/title/test and requirement IDs, guarantee, surviving or replacement path/title/IDs, owner, equivalence rationale, distinguishing fault and before/after collected result. Keep in the existing traceability matrix or checkpoint diff record for unnumbered tests. For obsolete behavior cite the retired requirement, removal revision and surviving current guard. If evidence is incomplete retain the original.
- [x] **T33 C** Parameterize equivalent data, move pure computations only after proving the original boundary has no additional failure mode, and replace incidental implementation assertions with user-visible or durable outcomes. Run old and replacement together against the same induced fault, require both to fail then pass. Preserve negative authorization, migration, concurrency, real transport, idempotency, process-death, recovery and platform witnesses. Keep historical artifacts immutable.
  - [x] Keep all 40 composition and BOM titles. Move the four repeated direct predicate checks to real BOM discovery with both YAML extensions and exclude nested and unrelated files. Verify old and new tests against the same induced defect.
  - [x] Keep the remaining cross-boundary witnesses. Each boundary has a distinguishing failure below. The ADR-116 pair remains the only change on the basis of shared behavior. Its induced fault failed in both owners before correction.
- [ ] **T34 M** Extend collector rejection controls for missing, wrong-project, duplicate, skipped, renamed and partially parameterized cases. Keep requirement, reverse mapping, path, multiplicity, packaged parity and isolation checks independent. Compare actual executed JSON/TAP sets with approved mappings. Record declared vs collected vs passed counts. Coverage percentages cannot substitute. The title scanner in `validate-requirement-coverage.mjs` reads test/spec suffixes, so imported scenario modules can silently lose static anchors. Keep titles in collecting files or prove both directions with the new collector. The commands below include the three unaliased groups missing from both umbrella gates. Compare failures against C1, with no silently dropped groups.
  - [x] Reject missing, duplicate, skipped, wrong-owner and renamed cases, including unnumbered and repeated parameters. Verify 23 requirement groups.
  - [x] Reject empty focused runs under custom reporters and verify project, files, filtered parameters, digest, first-attempt success and invocation identity.
  - [x] Accept runtime Vitest list references and reject materialized parameter, count, skip and flattened hierarchy collisions.
  - [x] Compare retained evidence from different worktree roots with explicit path ownership. Accept 183 exact reference cases, and reject the wrong worktree.
  - [x] Reconcile the full scripts, runtime and stand connector reports across both Node versions, including 18 nested cases.
  - [x] Compare all 742 remainder file paths and 5,999 expanded title occurrences with independent runtime discovery at d4dbd8fed. Keep the failed result separate from coverage approval.
  - [x] Match all 421 default Chromium project and title paths including multiplicities at 71c97eb42. Keep seven failed and five serially blocked results out of acceptance. Verify all three External witnesses in that report.
  - [x] Match the corrected default Chromium report to all 421 independently listed project/title paths and pass the three External requirement checks.
  - [x] Compare the complete d4dbd8fed and 7ea4b170e remainder tuples by relative path, ancestors, title and multiplicity. All 5,999 survive. The three additions check real Supervisor pre-spawn log cleanup, archive failure precedence and unverified process-group refusal.
  - [x] Match all 421 project and title tuples on 89e8a76dd. All task-detail and admission paths passed, including the previously blocked successors. Keep the one Librarian B3 failure in the denominator.
  - [x] Reject quoted, commented and condition-only IDs. Resolve chained conditional tables and conditional title text. Confirm 139 report links across two independent Playwright lists, including the personal token case only for E2E-EXTH-05. Pass 24/24 validator controls and 23 groups on both Node lines.
  - [x] Compare all 421 first-attempt passes from the post-Librarian Chromium run at 2269c446f to independent discovery. Verify the sweep, owned root removals and database stop.
  - [ ] Compare the remaining actual lane reports with independent approved inventories.

```sh
node --test scripts/validate-requirement-coverage.test.mjs scripts/validate-external-collection.test.mjs scripts/run-stage-ab-tests.test.mjs
pnpm validate:docs:all
pnpm validate:contracts
pnpm validate:m51-coverage
pnpm validate:librarian-coverage
pnpm validate:agent-activity-coverage
node scripts/validate-requirement-coverage.mjs --group run-peek
node scripts/validate-requirement-coverage.mjs --group project-config
node scripts/validate-requirement-coverage.mjs --group operational-preparation-recovery
```

**T31 retention decisions.** Join `primaryByTestId` to `primaryWitnesses` and use the file/project plus full runtime title with multiplicity. The following decisions cover requirements with multiple collecting projects. The test infrastructure guide identifies the concrete witnesses for all three-project and qualification pairs. Keep each boundary below. None authorizes a case deletion.

| Requirement families | Distinguishing fault and owner |
| --- | --- |
| UX, RWS, AOR | A valid qualification or rework decision can still yield a missing activity entry, wrong published snapshot or inaccessible browser action. Retain admission, publication, transcript and rendered controls. |
| CLIP, SID, MQ | Accepted input and working paste UI do not prove storage, delivery through the relay, retained object identity or playback. Keep the real consumer, proxy and browser. |
| CBX, ROC, RPW, RPC, RPS | A valid local capability can still reach a revoked runner or lose the remote workspace on restart. Preserve probes, durable receipt, signed stage, recovery and live-owner boundaries separately. |
| LTA, EXSG, EXAS, OPA, OPR, OPL | A tool schema may pass with wrong authenticated visibility, duplicate side effects or stale wire data. Preserve service, route, packaged stdio and HTTP, installation and editor witnesses. |
| HBA, ONB, OIDC | Local claims, launch intent and connector proof cannot prove a live lease, account synchronization or revocation after redirect. Preserve native, route and TLS browser controls. |
| LCV, LUI, ATN, NTF, STG, PKN | A correct read or scope predicate can still leak a different user's event or lose presentation state on reload. Preserve viewer reads, event dispatch, desktop and mobile navigation. |
| CPC | Byte equality can pass despite an orphaned lock, truncated diff or a push losing the local receipt. Preserve real Git and reload checks. |
| ASK, CAP, CAT | A valid catalog entry can fail at attach or delivery. An accepted question can lack a keyboard answer. Preserve database migration and receipts and both browser owners. |
| MRV, PVE | Browser playback and workspace upload cannot certify the configured codec or isolated live capture. Preserve both qualification profiles. |

**Gate C8.** Every original observable maps to passing evidence or documented retirement. Zero unexplained losses, skips, duplicate identities or missing requirements. Execute each changed owning lane in addition to validators. Risk is a false equivalence hidden by a shared ID. Restore the old case and inventory atomically on any discrepancy.

### Phase 9 — CI orchestration and resource optimization

**Objective and owners.** After C1–C8 remove confirmed duplicate work without reducing mandatory evidence. `.github/workflows/ci.yml`, package scripts, `scripts/{run-stage-ab-tests,run-web-integration-remainder,run-supervisor-integration,run-node-compatibility,validate-external-collection}.mjs` and their tests govern the partition.

- [x] **T35 M** Use existing `scripts/external-case-inventory.json` as the selector input. Its 39 Web integration keys exactly equal the 39 normalized YAML paths at reviewed master. Keep an independent drift check against source discovery and the reviewed ownership set, so deleting a key cannot silently transfer a mandatory case to the optional remainder. Introduce `pnpm --filter maister-web test:integration:external` in this task only, shared by local and CI. Run it with the same prebuild, full JSON plus default reporter and collection validator. Update the remainder exclusion, independent remainder completeness validator, partition tests, CI and contributor recipe atomically. Prove a missing External case fails the mandatory owner and missing routine file fails remainder. With unchanged paths expect 742 + 39 instead of 781 + 39 on labelled runs. Recalculate after migrations. Preserve the full unfiltered integration command.
- [x] **T35a M** Protect the ownership transfer with negative controls in `scripts/run-stage-ab-tests.test.mjs` and `scripts/validate-external-collection.test.mjs`. T35 and T35a ship together. Exercise literal bracketed route paths, out-of-tree keys, one removed suite, an omitted unnumbered sibling, missing transport, stale result, duplicate and partial JSON, interrupted prebuild and failed outer cleanup. Compare actual files, titles, statuses and attempt identity with each independent selection. Require the same invocation and build stamp from the External cold prebuild through packaged MCP beforeAll. Preserve the full report validator on both commands and the External-specific assertion at its new owner. Log the exact delta and expected vs observed counts.
  - [x] Exercise bracketed and escaped paths, missing files and transports, title drift, stale reports, interrupted builds and failed cleanup.
  - [x] Repeat the complete External run with the final build-stamp check and confirm its matching invocation.
- [x] **T36 M** Build an execution matrix for T31 equivalences across both PR modes and master. Compare Stage D replica prechecks and A/B, Supervisor full vs A/B Node 24, identical requirement validators inside docs and contracts, and overlapping default/mandatory browser projects including Structured Ask and Scratch detail. Remove proven redundant scheduling only with equal or stricter visibility and mandatory coverage. Reuse validated same-SHA receipts only across equivalent environments with explicit dependency failure propagation. Keep standalone commands complete. Preserve Node 26, installed qualification, signed artifact, platform, negative and transport differences. Obtain separate approval before changing any mandatory obligation.
- [ ] **T37 C** Benchmark a deterministic three-way longest-processing-time allocation against index modulo. Freeze reviewed per-file cost from comparable successful medians including setup and teardown, record sample provenance and profile. Sort descending with canonical path tie-break, assign to least total cost then lowest shard number, respect inseparable groups and fixed constraints. Require explicit estimates for new paths and reject stale/duplicate entries. Retain stable within-shard order. Update the existing modulo-specific assertions in `scripts/run-stage-ab-tests.test.mjs` together with the selector. Preserve deterministic membership, disjointness, explicit control ownership, no-argument behavior and full union. Recompute diagnostic shard commands from the final manifest. Replay historical runs and validate worst-shard time, variance, peak RSS and total compute on real shards before switching. Keep six Darwin parts fixed.
  - [x] Bind Web module durations to the actual worker count and runner profile. Replay complete diagnostic triplets offline using deterministic median costs and fixed remote controls. Reject changed, duplicated, incomplete or mixed inputs on both Node lines.
  - [x] Compare the three hosted A/B Web job walls on the first attempts of 51013149111, 50889339433 and 50830484116. Separate index skew from per-module cost evidence.
  - [x] Retain development measurements on 838a2894f with 28 files per shard. Wall times were 1,031.42 s, 3,830.85 s and 996.05 s for 399, 501 and 393 tests. Reject this triplet for scheduling because the first shard reported two unhandled errors.
  - [ ] Benchmark comparable real shard receipts and validate estimates, worst time, total compute, memory and variability against measured controls before considering a switch.
- [x] **T38 C** Attribute install/build/download costs and memory by lane. Trial reuse of matching pnpm store and browser binaries by OS, architecture, runtime, version and lockfile. Keep frozen install and native dependency verification. Use C7 build proof only for compatible owners. Compare worker ceilings against aggregate CPU, RSS, VM and PG headroom. Separate queue time from work. `scripts/heavy-check.py` holds an inherited descriptor through exec. Never nest another lock-taking command in the same one-slot owner. Count child jobs launched outside that guard, including MCP prebuilds and direct Node invocations. Verify lock release after child termination across two worktrees. Preserve heavy-check locking, serial production work and Intel compile cache, Colima profile, private daemon cleanup and projection concurrency. No reuse of mutable databases, node_modules or running daemons across jobs.
  - [x] Attribute successful setup, frozen dependency and Playwright install steps across three first attempts. Exclude queue time, skipped work, failures and inherited outcomes from cost totals. Confirm the existing pnpm store cache and lockfile key.
  - [x] Verify receipt creation before dependencies exist in a clean detached checkout with an offline frozen install. Observe zero Docker samples with the unreachable endpoint.
  - [x] Attribute the shared-slot waits of 958,724 and 252,666 ms separately from browser phase spans. Check both completed receipts with zero cleanup errors and retain the one container departure during sampling as incomplete memory evidence.
  - [x] Verify one-slot ownership between the untouched 177e92cda worktree and the candidate on both local Node versions. After a confirmed waiter and SIGKILL of the holder, observe acquisition in 252 ms and 250 ms respectively, then a clean exit.
  - [x] Retain the existing lockfile-keyed pnpm cache and one-worker ceilings. Successful ubuntu-latest jobs on first attempts 50830484116, 50889339433 and 51013149111 had median frozen install 12 s (42), Chromium provisioning 21 s (18) and both browsers 29 s (5). In job 157081648100 the 442 s outlier included 50 + 376 s of apt fetches and 8.3 s for browser binaries and FFmpeg. The two passing Darwin development shards peaked at 3289472 and 2382528 KiB of sampled process RSS with 14 and 12 container departures during stats. Neither hosted VM headroom nor a net cache benefit was demonstrated. Reject an extra cache or higher concurrency.
- [ ] **T39 M** Integrate the C1 sampler and inventory receipts per job/attempt including selection, source SHA, build identity, first failure, exit and cleanup even after cancellation where possible. Test wrong SHA, partial uploads, mixed attempts, unexpected skips and empty selection. Separate diagnostic retention from required signed evidence. Write sidecar receipts outside existing strict isolation and Stage D payloads, upload even on failure where possible, and test name/path changes against `scripts/isolation-ci-workflow.test.mjs`, `scripts/isolation-ci-evidence.test.mjs` and `scripts/stage-d-qualification.test.mjs`. Do not upload unreviewed auth state, raw cores, environment, private logs or per-sample traces. Keep a sanitized, bounded summary on unexpected interruption. Update `CONTRIBUTING.md` and the analytics with exact partition commands and current budgets.
  - [x] Capture local resource and selection receipts with revision, job and attempt fields. Verify the peer and lane refusal tests.
  - [x] Wire bounded diagnostics for External and A/B Web and Supervisor. Exercise the External and Supervisor report join locally and reject identity, selection and build drift.
  - [x] Bind the labelled Web remainder to tracked sources and the private attempt summary. Reject missing, foreign and duplicate suites and impossible pass totals.
  - [x] Record hook-inclusive module durations for successful Web A/B shards in selection order. Reject incomplete or malformed timing vectors without publishing module paths.
  - [x] Wire External Chromium to its own attempt summary. Verify rejection of changed project, digest, selection size, build owner, browser errors, skips and retry passes and check the retained artifact path.
  - [x] Exercise the summary on the complete real 22-case External browser owner in a clean detached checkout with local attempt metadata. Validate the three required External IDs, five collecting owners, selection and build ID, zero cleanup errors and an observed container departure.
  - [x] Join default Chromium, Librarian, Company, remote project and review, Studio and Structured Ask browser reports to their verified build before another group can replace it. Publish only exact named summary files and check the 107-owner digest against an actual 421-pass report.
  - [x] Separate Node 26 compatibility into runtime and transport observations. Reject partial runtime membership and mixed groups, verify both execution-ab owners and retain the original Vitest and Playwright artifacts.
  - [x] Add Docker-free Web unit summaries on both Node lines. Check the reporter start time, all tracked files, per-case success, title digests and run counts, retaining the original External validation.
  - [x] Wire separate resource files for isolation, combined gate, image, replicas, native targets and installed Stage D. Verify 75/75 on Node 24 and 26 and recheck foreign SHA and repeat-write refusal on Node 24. Preserve raw owner directories and exit codes.
  - [x] Instrument the Docker-free job's frozen install, onboarding, lint, checks and package test commands in 15 disjoint groups. Require the separate always-upload artifact and preserve the Web unit and MCP report validators.
  - [x] Separate replica-build, predecessor-install, predecessor-build and candidate-build under the existing resource uploads. Keep invocation revision, pinned predecessor and original smoke evidence distinct. Require both ordered builds before the signed Scratch witness.
  - [x] Extend the existing runtime matrix and native sidecars to the previously uncovered package, lane, OS service and browser handoff checks. Require unique per-Node attempt names and preserve native qualification arguments.
  - [ ] Verify actual uploads, cancellation and measurement cost for these jobs. Keep diagnostics outside strict owner payloads.

```sh
pnpm test:stage-ab-lane
node --test scripts/validate-external-collection.test.mjs
pnpm --filter maister-web test:integration:ab --shard 1/3
pnpm --filter maister-web test:integration:ab --shard 2/3
pnpm --filter maister-web test:integration:ab --shard 3/3
pnpm --filter maister-web test:integration:remainder
pnpm --filter @maister/supervisor test:integration:ab
pnpm test:runtime:compatibility
```

**Gate C9.** Compare the original External block in `ci.yml` lines 131–182 with its C1 receipt under the same cold-no-maps profile and Turbopack parallelism 2. Run the new T35 command after it exists. Compare each event mode against its own baseline. For an ordinary push or unlabelled PR require every existing mandatory case, including External. For a labelled PR also require the complete remainder and default browser. In both modes check 13 distinct packaged journeys on each transport and coverage of every new file. Verify no unexplained intersections and no missing jobs. Show totals including installations, wall critical path and compute. Reject improvements from lost tests or shifted cost. Risk is a false green from a moved validator. Restore old partition, assertions and commands together, revert shard weights and caches independently.

### Phase 10 — Full regression qualification and final comparison

**Objective and owners.** After C9 freeze one candidate. C1 provides the baseline, C8 the equivalence record, C9 the exact lane contracts. Local success does not establish hosted acceptance.

- [x] **T40 M** Reconcile the current analytics and contributor guide with actual owners, cold/warm protocol, incident reproduction, supported runtimes, platform counts and resource controls. Preserve historical snapshots, resolve stale current guidance and include new commands in existing validation. Commit documentation and acceptance wiring before final SHA qualification.
- [ ] **T41 M** Run the complete local matrix below from clean pinned sources, with the final partition and all changed specialized profiles. Verify actual collection and stable counts against the mapping, inventory after teardown, RED witnesses and incremental upgrade plus clean bootstrap. Recheck exact host, Node, DB, browser and role identity. Keep a failed attempt visible.
  - [x] Run local lint, types, Web units, Supervisor unit and integration, MCP, runtime, connector, contract validators, selected browsers and WI-08 at recorded checkpoints.
  - [x] Recheck 1,107 Web unit files, 10,709 cases including stream and browser selection controls.
  - [x] Match the corrected cold and warm 10,710/10,710 reports to runtime collection on 24.22.3. Confirm 10,703 retained titles and seven additions.
  - [x] Run the entire remainder at d4dbd8fed on Darwin arm64. Record all 18 failed owners, the setup skip and five unhandled rejections before targeted repair.
  - [x] Recheck all 18 failing remainder owners in focused runs after diagnosis. Preserve the original failed attempt and require a fresh complete run.
  - [x] Complete one unmodified default Chromium selection at 71c97eb42 on Darwin arm64. Retain traces and all seven first failures before replaying affected owners.
  - [x] Recheck the entire Chromium owner on ee52c770a after corrections. The wrapper and sweep succeeded, with all 421 first-attempt passes on Node 24.22.3.
  - [x] Join the actual Docker-free Node 24 run at 1205aa1ff to 1,107 tracked files and 10,712 passing cases. Compare the previous 10,710 titles with multiplicity. Add only the Supervisor stream and fault receipt bounds controls.
  - [x] Re-run the whole remainder at 7ea4b170e. Pass 742/742 files and 6,002/6,002 cases, zero skipped, successful sweep and zero leaks. This development run predates the final SHA.
  - [ ] Run the entire local matrix at the final candidate including all shards, remainder and mandatory native profiles.
- [ ] **T42 M** Compare full candidate vs C1 using the frozen paired protocol. For each cohort record base and final SHA, samples, cache state, baseline, candidate, absolute/relative delta, uncertainty, threshold, disposition, known missing observations and evidence link for every metric. Include failed and cancelled work. Require meaningful improvement in elapsed feedback, full regression cost and peak resource usage plus lower repeated migration, build and seed counts on equivalent scope. Compare ordinary, labelled and master profiles separately. Report any conditional trial declined, the reason and its effect on the overall target. A rejected trial never authorizes a riskier implementation to hit a quota. A neutral or worse result requires further bounded work or an explicit unresolved gate.
  - [x] Compare the six-run PostgreSQL arms and retain the rejected result without claiming savings.
  - [x] Reject the full-lineage single submission for main-only fixtures under the frozen cold RSS guard. Retain the existing main+Brain contract unchanged.
  - [x] Compare file-level main migration transport against stock with the same cold and warm guards. Retain all 541 migration files and confirm real PostgreSQL parity.
  - [ ] Complete matched suite-wide timing, memory, leak and build counts against the clean reference.
- [ ] **T43 M** After local implementation, open the authorized PR via gh against master, include the integration label and verify all hosted jobs and artifacts below on the same final tested SHA. Inspect run ID, attempt, conclusion, platform, evidence and job steps. Re-run affected qualification after any fix, then qualify the complete new final SHA. Keep final receipts outside the frozen checkout. If authorization or infrastructure is absent leave hosted acceptance open.

#### Stability policy

- For each previously inconsistent failure require **10 consecutive focused passes** after deterministic RED, including adversarial ordering, then **3 consecutive owning-suite passes** (ordinary, reversed or seeded shuffle, and supported concurrent load). Record seeds, worker limits and actual order. Expensive installed, real-death or browser cases use **3 focused passes** including the adverse schedule and **2 complete owner passes**. Use isolated controls to vary ordering without splitting atomic histories.
- Require **two consecutive complete local regression passes**, one cold and one warm, including platform owners. For full native Linux isolation use both exact Nodes. Require **two consecutive complete hosted attempts** on the same final tested PR merge SHA, each including all mandatory legs and both label-gated legs on the qualifying PR. This is a proposed R1 acceptance policy. A single master push cannot supply the two labelled PR checks. The owner's PR and CI request authorizes hosted qualification after implementation. These count toward heavy owner repetitions when identical. Each must be a full passing attempt, no stitched partial reruns. Keep implementation and diagnostic reruns separate.
- These are minimum observations scaled by cost, not a statistical guarantee. Compare observed flake rates to baseline. For a high-risk intermittent case estimate the runs needed for a 95% chance of seeing its historical failure rate p under independent trials as `ceil(log(0.05)/log(1-p))` for 0 < p < 1. Prefer controlled interleavings where trials are correlated. Report residual uncertainty. A failed case resets its streak after diagnosis. Cancellation or absent output cannot count.

#### Local command matrix

Run sequentially. Use clean isolated build roots and matching install per Node. Keep sources fixed while browsers or production fixtures run. Set separate free ports in concurrent worktrees. Install Chromium and Firefox where required. Run Docker-free portions with CI's unreachable Docker endpoint in their own environment. Use read-only lint equivalents where package lint auto-fixes. Check `git status --short` after each group.

```sh
export MAISTER_MAX_CONCURRENT_HEAVY_CHECKS=1
export MAISTER_TEST_MAX_WORKERS=1
export MAISTER_BUILD_MAX_WORKERS=1
export NODE_OPTIONS=--max-old-space-size=4096
pnpm runtime:check
pnpm validate:docs:all
pnpm validate:contracts
pnpm validate:m51-coverage
pnpm validate:librarian-coverage
pnpm validate:agent-activity-coverage
node scripts/validate-requirement-coverage.mjs --group run-peek
node scripts/validate-requirement-coverage.mjs --group project-config
node scripts/validate-requirement-coverage.mjs --group operational-preparation-recovery
pnpm site-docs:validate
pnpm --filter @maister/site-docs links
pnpm --filter @maister/site lint
pnpm --filter @maister/site typecheck
pnpm site:build
pnpm --filter maister-web exec eslint .
NODE_OPTIONS=--max-old-space-size=8192 pnpm --filter maister-web typecheck
pnpm --filter @maister/supervisor exec eslint .
pnpm --filter @maister/supervisor typecheck
pnpm --filter @maister/mcp exec eslint .
pnpm --filter @maister/mcp typecheck
pnpm --filter @maister/mcp build
pnpm --filter @maister/mcp verify:stdio-contract
pnpm --filter @maister/stand-connector typecheck
pnpm --filter @maister/stand-connector test:integration
pnpm test:runtime
pnpm test:stage-ab-lane
pnpm test:supervisor-onboarding
pnpm test:local-reset
node --test scripts/validate-external-collection.test.mjs
pnpm --filter @maister/supervisor test:unit
pnpm --filter @maister/supervisor test:integration
RUNNER_TEMP="$(mktemp -d)"
export RUNNER_TEMP
pnpm --filter maister-web test:unit --reporter=json --reporter=default --outputFile="$RUNNER_TEMP/external-unit.json"
node scripts/validate-external-collection.mjs unit "$RUNNER_TEMP/external-unit.json"
pnpm --filter @maister/mcp test:unit --reporter=json --reporter=default --outputFile="$RUNNER_TEMP/external-mcp.json"
node scripts/validate-external-collection.mjs mcp "$RUNNER_TEMP/external-mcp.json"
pnpm --filter @maister/mcp test:integration --reporter=json --reporter=default --outputFile="$RUNNER_TEMP/external-wire.json"
node scripts/validate-external-collection.mjs wire "$RUNNER_TEMP/external-wire.json"
```

Use a private, lifecycle-owned RUNNER_TEMP for each matrix execution and dispose after evidence retention. The local-reset command above runs Node test files only. Restore Docker access in the integration environment. The current full partition is A/B + remainder + separate preflight and native isolation. After T35 add `pnpm --filter maister-web test:integration:external` exactly once alongside the new remainder. Before T35 the current remainder already runs those 39 files. Do not count a repeated standalone focused run as part of the aggregate savings. Do not also run the monolithic integration command. Run each separate line with fail-fast handling.

```sh
pnpm --filter maister-web build
pnpm --filter maister-web test:integration:ab
pnpm --filter maister-web test:integration:external
pnpm --filter maister-web test:integration:remainder
node --input-type=module -e 'import {runStageAbLane} from "./scripts/run-stage-ab-tests.mjs"; import {isolationPreflightFiles} from "./scripts/isolation-ci-evidence.mjs"; await runStageAbLane({slice:"isolation",files:isolationPreflightFiles})'
pnpm --filter maister-web test:integration:isolation
pnpm --filter maister-web exec playwright install chromium firefox
PLAYWRIGHT_JSON_OUTPUT_FILE="$RUNNER_TEMP/external-browser.json" pnpm --filter maister-web test:e2e --reporter=list,json
node scripts/validate-external-collection.mjs browser "$RUNNER_TEMP/external-browser.json"
pnpm --filter maister-web test:e2e --config playwright.product.config.ts --project=product-firefox
```

Include C7's Flow, knowledge, execution-ab, Studio and Librarian commands. Use default acceptance for overlapping Chromium journeys. Repeat `pnpm test:runtime`, `pnpm test:stage-ab-lane`, `pnpm --filter @maister/supervisor test:integration:ab` on both versions. On 26.13.1 also run `pnpm --filter maister-web test:unit`, `pnpm test:runtime:compatibility` and `pnpm --filter maister-web test:e2e:execution-ab`. Do not run stand-connector on 26.

**Platform qualification.** Run preflight before each full native isolation selection. Use the explicit Node preflight command above in a separate invocation. The current unsharded `test:integration:isolation` command alone does not select it. Keep the operator-provided private evidence directory per invocation. Include compile, test and teardown in the part budget even when individual cases finish below their deadlines. Ubuntu 24.04 amd64 nonroot native/VM, approved pinned Bubblewrap, allowed user/mount/PID namespaces, AppArmor, proc identity and Docker PostgreSQL, both exact Node versions, serial 10/61 plus I-CI. Darwin sandbox-exec 9/57 plus I-CI, retain Intel hosted proof separately. Record namespace outcome, actual app signals, denied private access and permitted mounts. Never substitute LinuxKit, ARM or browser split-users for these gates. Current CI has no hosted Linux isolation job. Any adoption needs a separate hosting decision. Retain applicable Linux budget and capability controls in the analytics.

**Specialized profiles.** Inventory all 15 `*.qualification.test.ts` files individually with prerequisite, actual selected case and evidence owner. Assigned-host MCP is mandatory in execution-image. Map event-plane-load, host-span-load, stream-load, workspace-integrity, recording-mp4, chunked-recording, shared-media, pdf-page, live-preview, spaces-compatibility, catalog-sources, native-stand-package, flow-waits-reference and context-provider separately. Execute affected profiles on provisioned hosts with their own inputs. For example `MAISTER_EVENT_PLANE_LOAD=1 pnpm --filter maister-web test:qualification lib/execution-host/__tests__/event-plane-load.qualification.test.ts`. Live provider, deployment and external package effects require their own authorization. Use `E2E_LIVE_SUPERVISOR=1 pnpm --filter maister-web test:e2e:live e2e/live-remote-operational.spec.ts` only with the required live flags, credentials and reviewed targets. Set `E2E_LIVE_REMOTE_OPERATIONAL=1` for that selected profile. Record selected subcases. A gated-off profile is unqualified. The host authorization config belongs to Stage D with current and previous releases.

#### Hosted acceptance manifest

Use workflow job IDs below. Unless specified otherwise, ubuntu-latest, Node 24.22.3, pnpm 11.3.0. Require successful executions, actual reports and C9 receipts. Existing log-only jobs require their successful step evidence. Failure-only uploads aid diagnosis. For PRs record both head and the actual checked-out merge SHA. Require exact final tested source, not only the branch head. If a merge changes the SHA, verify the master push separately and identify any unexercised conditional gates. Record `head_sha`, actual `git rev-parse HEAD`, `GITHUB_SHA` and artifact source separately. Validate the master source with its own mandatory jobs. When the tested PR merge SHA differs, scope conditional acceptance to that PR revision and keep final-source conditional qualification open until equivalent same-source evidence exists. Never combine artifacts across SHA/run/attempt.

| Job ID and matrix | Required observations and existing artifacts |
|---|---|
| `lint-typecheck-unit` | Docker-free docs, Mintlify links, contracts, onboarding, lint/typechecks, Web unit, Supervisor unit/full integration, MCP build/stdio/unit/wire, connector. External collection checks in logs. |
| `external-api-integration`, `external-browser-acceptance` | 39 baseline paths, both packaged transports, migration tests, authed external operations, Structured Ask, schedules and Scratch detail. Verify JSON collection. `external-integration-diagnostics` on failure. |
| `integration` and `browser-acceptance` | Conditional `integration` PR label. Full remainder and full default browser with collection checks. Required for R1 broad proof. A policy skip on push cannot prove these legs. |
| `librarian-acceptance`, `remote-project-browser-acceptance` (ProjectUI, ReviewUI), `company-brain-specialist-acceptance` | Dedicated Librarian, remote management and review, company and specialist browser steps. Verify both UI matrix entries and complete selected project lists. |
| `studio-catalog-acceptance`, `structured-ask-artifact-acceptance` | Authed filtered keyboard/adoption and studio-delivery. Structured Ask plus static artifact Chromium and Firefox. `structured-ask-browser-diagnostics` on Ask failure. |
| `execution-data-plane` shards 1–3, `execution-runtime-supervisor` 24.22.3 and 26.13.1 | `execution-data-plane-node-24.22.3-shard-{1,2,3}-of-3` and `execution-runtime-supervisor-node-{version}` with vitest.json. Check disjoint union, runtime tests and lane controls. |
| `node26-web-unit`, `node26-compatibility` on 26.13.1 | Unit logs, native dependency check, four integration selections, execution-ab real browser. `node-26-web-compatibility` with Vitest JSON and available browser results. |
| `execution-isolation` parts 1–6, macos-15-intel x64, `execution-isolation-complete` on Ubuntu | Pinned Colima profile, projection concurrency 1, private compile cache, setup ≤15 min, preflight ≤10 min, job ≤60 min, part step ≤40 min with positive `min(2340, 3240 - elapsed)` seconds and 30 s kill reserve. Verify `execution-isolation-part-{i}-of-6-reports`, diagnostics, raw-reports where produced, and `execution-isolation-combined/combined.json`. Six preflights, exact 57 cases, matching receipts, cleanup and zero survivors. |
| `execution-image` | Pinned production Docker image, packaged MCP schema, binary HTTP, real SIGTERM and PG session drain, separate users, addressed two-host and assigned-host MCP B/C. Verify image and smoke logs. |
| `execution-stage-d-replicas` | Ownership, capacity, migrations, two production replicas, multi-window 25 MiB transfers, recovery and HTTPS fallback. `stage-d-replica-evidence` with stage-d-replicas.log. |
| `execution-supervisor-native-install` | darwin-arm64/macos-15, darwin-x64/macos-15-intel, linux-x64/ubuntu-24.04, linux-arm64/ubuntu-24.04-arm, win32-x64/windows-2025, win32-arm64/windows-11-arm. Six `supervisor-native-install-{target}` native-install.jsonl files tied to platform, SHA, signature and service outcome. |
| `execution-stage-d-artifacts` | Actual signed candidate/predecessor, upgrade refusals, service and Compose, enrollment, Scratch WSS/HTTPS, production TLS, remote project and operational peers. `stage-d-installed-run-evidence` must contain verified archives, scratch-inputs.json, remote-operational.log with one completed proof, evidence.json and production-proxy-summary.json. Check build IDs, topology, revision, attempt and cleanup using `scripts/stage-d-qualification.mjs`. |

**Final evidence reconciliation.** At reviewed master the workflow has **20 job definitions and 34 instances** including the two Node 26 jobs and both conditional jobs. Expect 34 successes on the labelled PR and 32 successes plus two explained policy skips for an ordinary master push, subject to explicit approved matrix changes. Reject a missing leg even if the workflow conclusion is green. For each observed scenario preserve origin, exact invocation, selection fingerprint, terminal result and cleanup. Cross-check all preflight and part receipts using the workflow's aggregate command. Keep overall qualification open for missing platform, coverage or resource evidence.

**Gate C10 and Definition of Done.** All ten gates have attributable evidence. Every suite has an owner and actual collection disposition. Every changed guarantee has a surviving witness, all required inconsistent cases pass the stability policy and no unexplained skip or leak remains. Isolation and physical death are proven on applicable kernels. Repeated provisioning, builds, migrations and equivalent CI executions are reduced. Matched time, resource and cost improvements clear the predeclared bands. All applicable local, hosted, production, contract and documentation checks pass on the final source. Label optional unexecuted profiles precisely. Risk is invalid comparison or receipt mixing. Invalidate affected claims, revert the responsible batch and repeat qualification on the new SHA. Never move the measured revision just to record its outcome.

## Additional deliverable

- [x] Add short test author guidance to the seven Web, Supervisor and MCP support and fixture directories.

For External integration, the labelled Web remainder, the three Web A/B shards and both Supervisor A/B versions, also check the separate `test-diagnostics-` artifact named by job, matrix where applicable, run and attempt. Match the SHA, Node, selection, cleanup and complete status to each original report. Treat incomplete or missed samples as missing data. Diagnostic retention is seven days.

## Remaining acceptance work

The implementation advanced with focused reference runs while the complete C1 baseline was missing. These checkpoints are provisional. Preserve `177e92cda` as the clean comparison tree and repeat both arms on equivalent hosts before drawing performance conclusions. Do not compare the failed original External job with the successful replacement as a throughput gain.

| Gates | Missing proof or migration |
|---|---|
| C1–C2 | Complete local reference partitions and paired observer overhead. Match remaining generated titles across platforms. Exercise every resource class through owner death, cancellation, failed setup and sibling worktrees. Prove Web listener identity under both isolation drivers. |
| C3–C4 | Requalify historical, cross-process and lease boundaries. Keep dedicated containers after the unsuccessful pilot. Review remaining direct Run inserts by invariant and finish per-domain constructor and readback migrations. |
| C5–C6 | Run paired stale and uninterrupted admissions and readiness probes, Intel interruptions and installed controls. Requalify the prompt and Scratch owners under the full native matrix. Requalify the Company and remote owners on supported platforms. |
| C7–C8 | Complete the per-spec seed dependency map and independent mutable data beyond the selected pilots. Verify all browser projects, including multilingual, native and parallel selections. Keep outstanding semantic duplicates until equivalent executions are proven. |
| C9–C10 | Repeat the final partition including the verified packaged build. Complete per-job diagnostics and compare measured shard costs. Keep the existing shard rule unless paired data justifies a change. Run the full local matrix, physical and installed profiles and the same-source hosted manifest after authorization. |

### Repeated Web unit titles

The runtime list has 10,710 rows and 10,684 distinct file/title pairs. These 15 repeated pairs account for 41 executions. Preserve the registration count in each case. No deletions, moves or requirement changes.

| Owner | Rows | Distinguishing inputs or outcomes |
| --- | ---: | --- |
| Project Agent route | 3 | Null, a multiline literal and an empty string reach schedule aggregation. |
| Scratch HITL operator | 6 | 409 distinguishes resume from session end, 410 distinguishes pending state from refusal, 503 distinguishes unavailable delivery from outbox pressure. |
| Package YAML writeback IT-CPC-07 | 3 | Duplicate key, alias and invalid project shape exercise different refusal rules. |
| Repository fetch button | 4 | Conflict, busy operation, dirty worktree and wrong branch have distinct 409 guidance. |
| Run terminal cause notice | 4 | EN and RU copy for unsupported notifications and session cleanup. |
| Auto-promotion completion evidence | 6 | Gate status and base, plus CI source, currency, checks and generation. |
| Flow verdict calibration | 6 | Two upper outliers, a negative, both infinities and NaN. |
| Git error classifier | 9 | Separate host-key, HTTPS, missing repository and network message forms, including precedence over authentication failures. |

Supervisor retains the prompt-too-long and wrong-model interpretations of Claude invalid_request, plus the duplicate, HTTP and missing-credential façade refusals of IT-UX-20. The registered tool name alone cannot identify those cases.

Of nine explicit skip-like lines, five are strings in negative tests for the coverage validator. The three live-remote operational predicates require the authorized live host and, where applicable, the GitHub Intake or stand opt-in. R3 visual execution requires an enabled multimodal profile. These are conditional executions. A list-only report never establishes that a selected conditional case ran. The two launcher and one console Node platform conditions all executed on Darwin.

### Coverage disposition for changed schedules

No test was deleted or moved between boundaries. The original test identifiers and titles remain. Two schedules changed.

| Original execution | Retained witness and guarantee | Discriminator and collection |
|---|---|---|
| Labelled PR remainder also executed each of the 39 External suites in the mandatory External command | Each file and ID in `scripts/external-case-inventory.json` remains in its original file. `scripts/external-integration-titles.json` fixes the full title multiset including parameterized and unnumbered siblings. Same Web integration project and actual routes, DB journals, HTTP and stdio peers. | A missing owner, removed title, changed ancestor, missing parameter, skipped result or absent transport rejects the mandatory lane. Original 550 collected with startup failures. Candidate 550 passed in one report. |
| Both documentation and contract commands ran Stage D, Supervisor onboarding, host browser authorization, External API/MCP, Scratch input delivery, remote project execution, remote operational agents and AI output repair | Identical primary/reverse evidence maps and source scanners for the eight named groups in `scripts/validate-requirement-coverage.mjs`. Same CI job and checkout. All 17 distinct prior groups plus six others execute via `--all`. Standalone entry points retain their group calls. | Removing any standalone alias from the registry or dropping the combined gate fails the workflow check. Both previous standalone checks and all 23 combined groups passed. |

## Local checkpoint evidence

- Rebased onto `177e92cda` (2026-12-22). Upstream includes C-09 and AV-02b. Both focused cases passed on Darwin arm64 Node 26.13.1 with real Docker (2 selected, 59 filtered). Historical C-09 RED is the reviewed master run above. Keep the upstream repair in both comparison arms.

- T01–T02 initial join at `177e92cda`: 2,280 tracked tests/specs, 2,131 macOS Vitest files verified via actual project discovery. First inventory RED on scripts/validate-external-collection.test.mjs resolved with package owner. Full per-case browser and result reconciliation remains open. T02 uses the two attempt ledger above plus the 177e92cda lock-order fix. Keep IT-EXSG-01 under observation until both real packaged transports pass.

- C1 partial. Real template calibration passed 4/4, 14 process samples without loss. Second observation recorded 12 process samples, 1 successful Docker poll and 2 failed polls during short container lifetimes. Container peaks remain incomplete. Six single-worker fresh-process runs on Node 26.13.1, preinstalled Docker image, 6 selected each, elapsed seconds 64.14, 57.54, 57.73, 52.17, 52.66, 55.17. Median 56.355 s, range 11.97 s, maximum individual RSS 520683520 bytes. Freeze the pilot screening rule before the wrapper changes. Require identical six witnesses on every run, 6 → 3 container starts, median time gain larger than this observed range and peak RSS within the observed maximum. No broad adoption from this warm-image screen. Full cold/warm, hosted and other lane measurements remain open.

- C1a. Master’s C-09 repair verified against the UI, service and Web schema. The selected checkout case rejected stale feedback without an answer, applied the refreshed guard triple and restored the captured base. The two rework-session suites passed 13/13 including isolated stale confirmation and same-payload replay. No production edit needed.

- C2 partial. Invalid Supervisor state on restart reproduced 20 attempts instead of one. Restricting both entry points to a retired current-attempt bind error passed all 3 real-supervisor cases, including the competing listener. A numeric Playwright failure was lost on cleanup failure, now preserved first in an aggregate. Wrapper suite RED 1/22 then GREEN 22/22. Global setup releases its pool on startup and stop failure. Librarian no longer opts out of Ryuk. No live provider run.

- C3 experiment only. Paired title selector K02|K04|K10|K11|IT-HPL-03. Each arm passed 36/36 selected, with eight intentionally filtered per invocation. Candidate seconds 45.33, 44.01, 44.88, 49.31, 48.59, 51.88, median 46.96 s. Three template containers and six clone closures per run versus six starts. Saving 9.395 s (16.7%) missed the 11.97 s screening floor. Peak individual RSS 565510144 bytes exceeded 520683520. Concurrent checks and warm images limit attribution. Reject adoption, keep the candidate commit for reproducibility. T11 open for isolated cold/warm and full resource measurements.

- C2 shared owner. The focused CLI ran a real template control, reported one passed and three filtered, and released its own invocation. 51/51 runner checks passed outside the socket-restricted sandbox. Package switch is coupled to C9 to avoid breaking External build identity.

- C4 partial. Removed the loose graph schema, made case identity immutable in typed task and Run builders, confined generated paths to Vitest ownership and migrated session-less call sites. Typed conversion caught stale fields. Initial eight consumers passed 63/63. Extended cohort 119/120 exposed an invalid unparsed ADR-082 manifest. RED missing workspacePolicies and null transition, GREEN 11/11 in dirty-protocol with schema parsing and explicit keep policy. Broader domain and historical classification remains open.

- C5 partial. Supervisor POST transaction and disconnect controls 2/2. P2-C1 passed on master and with the matching revision predicate. Stage D now resolves binding demand and checks every runner, Scratch compares command IDs, browser continuation requires epoch and owner together. These are stronger observations. No inference about hosted causes. Installed, live browser and physical recovery evidence outstanding.

- C6 partial. Wire refusals, receipt conversion and replay flags now have a dedicated typed owner. Kept existing exports and collection boundaries. Web typecheck passed with the CI typecheck profile. Large scenario splits still need equivalent resource counts.

- C7 partial. List RED acquired a DB. GREEN default list 421 cases across 108 files, no DB or Next build. Wrapper and migration contracts 25/25. Both migration lineages and native or standard seed now run as registered children. Extracted typed user and Spaces sets. Full scenario provisioning still uses the existing complete seed. Web typecheck passed. Browser execution remains to be qualified.

- C5 new evidence. In the original 39-file command, Docker Desktop returned a running healthy bridge container with requested port 5432/tcp and empty published bindings. The existing bounded retry could exhaust before SQL. Captured requested and effective binding counts, health, state and OOM flag on verified owned cleanup. Do not restart shared Docker or loosen retry bounds. MCP discovery now verifies the owned project and follows catalog cursors to the seeded agent.

- C7 selection pilot. All nine Playwright configurations listed on Node 24.24.0. Flow metadata includes E2E-RWS-06 on Chromium and Firefox. Full-seed SPC-08 failed preflight on occupied 3100, then passed admin setup and browser on E2E_PORT=43191 E2E_SUPERVISOR_PORT=43192. Focused Spaces-only provisioning requires setup/auth.setup.ts and authed/spaces-delivery.spec.ts in actual collection. Narrow selection uses the existing admin, platform runtime, Spaces projects and task number reconciliation. Typecheck and 30 wrapper, migration and lifecycle controls passed. Pending real pilot.

- C8 partial. Static list returned 572 External declarations versus 550 actual cases across the same 39 files. Added ancestor and leaf title multiset controls, 4/4 collection tests passed. No scenario deleted or moved. pnpm validate:requirements initially exposed APR-03 and APR-04 outside Expectations. Relocated the existing declarations without edits and all 23 groups passed. Docs and contract validations passed under Node 24.24.0 after sandbox socket errors were resolved.

- C9 local partition. Old YAML captured 39 suites and 550 case titles. 36 suites passed, one case failed and nine were skipped during port publication failures. Diagnostics on retry-batch, migration-personal-destinations and public-credentials passed all 13 and matched the original titles exactly. This did not turn the original run green. Frozen title counts and digests derived from the original collection, cross-checked with passing witnesses. Partition control RED two failures then GREEN 52/52. Inventory 84 A/B + 10 Linux isolation + 1 preflight + 39 External + 742 remainder. Same mandatory job, one selection and both validators. Full execution on the new owner pending.

- C6. Extracted four coordinator operations within IT-CBA-02. The same title passed on the real isolated fixture (68 siblings explicitly filtered). Factored the canonical event sink and memory client without extra setup. Web typecheck passed after extraction. Full suite equivalence and counters remain open.

- C7 and C10. Focused SPC-08 plus auth passed with full and selected seeds on separate cold builds, 294.57 s and 391.56 s respectively. Second build alone took 355.01 s under concurrent validation. No speed claim. Node 24.24.0 Web unit 10,705/10,705 across 1,106 files with External unit report accepted. Updated current analytics and CONTRIBUTING, added short agent instructions to seven support directories. pnpm validate:docs:all passed. These checks predate final acceptance.

- T03 partial. Missing executable RED exposed its arguments and lost the receipt. GREEN uses only the error code, atomic private partial snapshots, process group and start identity, capped maps and explicit missed intervals. Real Supervisor integration 244 process samples, no missed ticks, simultaneous sampled peak 4,105,728 KiB. Heavy checks and stage controls 53/53.

- C5 additional defect IT-RPW-04. macOS normal TMPDIR caused EINVAL at restarted.listen in full (562/563) and standalone. Short private prefix and socket names with immediate test-bound cleanup passed ten consecutive focused observations including three file runs with two shuffled seeds. Full Supervisor integration on Node 24.24.0 passed 563/563 in 69 files. Supervisor typecheck and scoped lint passed.

- T26a/T28 partial. 45 config and browser files now derive auth and runtime state from a registered temporary owner. Nine actual lists returned the prior counts and root removal receipts. Discovery dispatches by collected project and file, comparing test IDs and repeat indexes at execution. Real mixed native grep rejected before PostgreSQL and removed the private root. 28 E2E unit checks passed including interruption during allocation after a causal barrier. Web typecheck passed. Real selection parity and parallel journeys remain to qualify.

- T35. The mandatory owner passed 39/39 suites, all 550 cases and 53 required IDs in one invocation at 95479264a, 604.51 s wall, one cold build and matching packaged reuse. Compared with old 947.23 s failed sample, no savings inference. Reviewed file/ancestor/title multiplicities retained in scripts/external-integration-titles.json, IDs and paths in scripts/external-case-inventory.json. The only removed execution is the second identical invocation of each of these cases on labelled PRs. Original titles, paths, owner and behavior survive at the mandatory Web integration boundary. Same-SHA candidate validation remains. Missing External or routine file, stale and partial receipts, interrupted completion and cleanup controls passed in 55/55. Stricter build stamp check added after that run. T35a still needs physical prebuild interruption and candidate verification.

- T10. Five real template controls passed. Added two concurrent main clones writing the same table/key and reading the distinct committed value through a second physical connection with current writer capability, URL and main-only migration assertions. Existing main+Brain, freeze, leak and interrupted-allocation witnesses remain. Cross-worktree and forced termination checks remain.

- T17–18 IT-ROC-09. Original timer passed while its hung adapter still ran. A strict join reproduced the unsettled session past 10 seconds. Verified actual prompt, assignment, epoch, checkpoint release and NeedsInputIdle before aborting the held driver and joining it with event drain errors preserved. Focused 1/1 plus 16/16 remote-company passed. Scheduler still logged missing DB_URL after queued Flow promotion on the original focused run. Follow up separately on background ownership.

- T01/T09/T13/T17. Actual reports joined 10,705 unit, 550 External and five Spaces cases separately. All five browser cases passed on one private invocation with matching collection and execution. Static Web integration review leads across 876 files include 153 files with raw Run inserts, 230 typed, 254 direct parent inserts, 102 timer and 301 environment markers. File sets overlap. Line markers are candidates, not verified dispositions. UI compliance retains its dedicated evidence validator.

- T17 IT-ROC-09. Subsequent runs reproduced DB_URL missing in isolation and inactive delivery transport in-suite from an unobserved Flow launch after recovery. Scoped the existing scheduler dispatch option to record exact handoff, retained real promotion, persisted state and the separate IT-ROC-07 traversal. No production changes. Focused and full 16/16 passed without dispatch errors.

- T36. Master and ordinary PR matrix 32 active instances, labelled PR 34. Stage D replica prechecks overlap two Supervisor A/B, two Web A/B, one External and nine remainder files. Keep these independent deployment prerequisites. Keep runtime and Supervisor dual Node evidence and all dedicated browser gates including Structured Ask and Scratch detail, since selection, setup and fail-fast boundaries differ. Replaced 25 matrix validations across 17 groups with all 23 groups once on the same job. Both standalone commands retain all original checks. RED missing-group guard to GREEN 56/56, combined schema, docs, coverage and project discovery passed with unreachable Docker. Local runtime, site lint, docs/links, MCP stdio, onboarding, reset controls, Stage D evidence tests and Darwin arm64 physical isolation preflight passed.

- C1, C3 and C8. TypeScript inspection located 907 direct database calls in 823 Web integration files, including 107 historical cutoffs (39 dynamic), 36 bare and nine template calls. These are source sites, not invocation counts. Independent Spaces list matched actual execution 5/5 including auth. Negative controls reject wrong owners, duplicates replacing siblings, missing parameters, changed ancestors, skipped cases and diagnostic retries. Stage harness 57/57 on Node 24 and the expanded lane file 29/29 on Node 26. T32 records the two execution changes above. No boundary removal.

- C1–C3. MAISTER_TEST_RESOURCE_METRICS=1 now pairs pool creation and retirement including failed closure, and records worker CPU and sampled memory. The first observed run timed out in the fifth case with five process sample failures and 44 missed ticks. Docker listed no remaining containers under its label. Second warm run on Darwin arm64 Node 24.24.0 passed 5/5 at the same timeout with 17 creations and 17 retirements, including the expected double-close refusal. Two process ticks missed and one Docker poll failed, so this cannot establish a clean resource baseline.

- C2. A competing HTTP listener with a valid host and boot identity made the old guard report success on the first launch instead of reallocating. Require the current child PID and port from a real net.server.listen event in this launch segment. Same entire real-supervisor file passed 3/3 on each of Node 24.24.0 and 26.13.1. Web readiness and broader signal controls remain open.

- C1 and C10. Reconciled the historical ledger with 20 run summaries and examined the six original failed jobs of the rebased master. Schema 3 adds bounded terminal registration counts. Real observed dual-clone selection passed with 33 process samples, ten Docker samples, one container, one root and three registered processes. No sampler failures or missed ticks on this invocation. All 15 qualification profiles now carry prerequisites, gate and command. Standalone WI-08 passed against its pinned checkout. Latest stage lane controls 59/59, External collection, validate:docs:all and 23 requirement groups passed.

- C2 and C7. Shared E2E-RWS-06 passed Chromium then failed Firefox on a consumed review. Each selected execution now gets its own project, Git worktree, Run and request. The first isolated run hit a preview timeout and a Firefox navigation abort. Separate the attempt and review pages within the same signed-in context. Cold Node 24.24.0 Flow selection passed auth, Chromium and Firefox in 17.3 seconds of browser time. File, directory, regex, grep, project, nine config lists, rejected empty and mixed native selection and actual Spaces and Flow receipts checked. Build times varied sharply under load. No speed or stability claim. Numeric exit 7 was lost on cleanup failure, now preserved. Focused wrapper and PG controls 33/33.

- C5 and C7. Master 51013149111 RU snapshot has the selected E2E workbench chip and an expanded active Related task combobox. Reuse the keyboard exit for both lookup kinds and verify blur and aria-expanded=false. The unchanged localized ordering and token assertions passed in a real cold run of pnpm --filter maister-web test:e2e --project=authed e2e/r1-structured-ask.spec.ts. Six passed including setup, both English variants, Russian, Space and retained answers. Browser time 29.4 seconds. Hosted repetition remains open.

- C5 and C10. Added counters for eligible recovery requests and replies, lease and retry timestamps, and matching local receipt phases to the existing Stage D permission timeout path. Preserve the original wait error if evidence inspection also fails. No change to recovery or acceptance thresholds. Node 24 local Stage D evidence checks 13/13, documentation, contracts, all requirement groups and Web typecheck passed. The installed transport experiment and its timeout branch have not run on this candidate.

- T01. Paired native Node case events and TAP including seven nested cases per report. Runtime 48/48, Stage D evidence and External collection 17/17 on Node 24.24.0 and 26.13.1. Independent title and project comparison matched 17/17. Per-task verification is now inline.

- T08a RED. Allocation and seed interruptions passed twice on Node 24.24.0 with one matching stop and no remaining owned container or temporary roots. The authenticated browser case returned 143 but the final process sweep recorded leak-reaped. Keep the failure visible even when the sweep ultimately cleaned up.

- T08a GREEN. Start the installed Playwright CLI directly and request the controller's graceful SIGINT path, preserving the original parent cancellation status, escalation window and leak detector. Actual browser interruption after authentication returned 143 with clean sweep, one stop and no owned container or roots. Allocation and seed controls passed again. All nine discovery counts unchanged. Wrapper and PG tests 34/34 include controller signal refusal. Web typecheck passed.

- T08a passed three independent Docker volume and Git registry controls. Normal cold workbench-git passed 4/4 including the EN/RU checks and real local Git operations. This complements allocation, seed and authenticated interruption evidence.

- T07 RED then GREEN. The new competing-server control resolved against a foreign /login in 20 ms. A per-launch preload ID and port are now required in the current log segment. Real Web readiness and Supervisor harness checks passed 4/4 on Node 24 and 26. The namespace launcher identity remains separately verified.

- T05 RED then GREEN. An empty custom dot selection returned 0 with 4/4 skipped. The same selection now fails explicitly. Filtered dot passed 1 with 3 filtered, default 4/4, WI-08 custom JSON 1/1. Nested and standalone O-reaper passed with actual worker SIGKILL, sibling start, verified release and clean parent. Web types and all 60 runner controls passed.

- T09 RED then GREEN. The initial detector missed local predecessors, hyphenated tags and parameterized cases. On 2,280 files the 107 direct historical calls now resolve to 103 fixed selections, 3 parameter tables and 1 conditional branch. Unknown expressions remain dynamic. No input SQL, database names or unknown strings are copied.

- T35a. Cold Node 24.24.0 External run at ea6e78cb8 passed 550/550, 39/39 files, 53 IDs, 26 packaged cases. The stamp, one build and both Web boots matched invocation 847702f6-6476-4469-b236-e70a83b2710a and build DBDZEnvAJCB_RRoSc-9oK. Sweep clean, 0 leaks. 658.41 seconds wall included two existing pre-SQL allocation retries, healthy containers with one requested and zero published bindings, no OOM. No test retry. Other local checks overlapped, so exclude this receipt from cost comparisons.

- T10. The Ryuk-only experiment left the killed worker's database running at 30 s while a sibling held the shared lease. Terminal cleanup reported and removed it. The guarded test passed on Node 24.24.0 and 26.13.1 with two checked-out roots and one verified SIGKILL. The guard reported one leak, removed that exact container, verified no survivor, and the independent sibling read its committed value 2. The complete template owner passed 5/5 on both versions. Separate Node 24 experiment used a private synthetic Drizzle journal with SELECT 1/0. Startup rejected with 22012, the pool closed and Docker had no matching container.

- T03 on clean master 177e92cda, Darwin arm64 Node 24.24.0, one worker, pg-template first clone test. Prime 3.84 s. Alternating warm on/off pairs measured 3.47/3.50, 3.44/3.42 and 3.52/3.71 s. No detectable slowdown outside noise in this small experiment. Four process samples and two private disk samples per observed run. The old unlabelled DB was initially recorded as 0. Repeating the exact control now yields null. SIGTERM where the child exits 0 changed observer exit 0 to 143 with child code retained. Six controls passed per Node line.

- T19. Packaged stdio and Streamable HTTP passed 26/26. Verified two distinct U and S Runs, original duplicate IDs, denied reader and authorized update with work=2. The controlled user terminal changed work to 1 with the service Run still Running. The old digest returned 409 agent_binding_changed with no mutation on both transports. This proves the conflict mechanism, not the original hosted cause. Both Scratch releases also verify Run, session, adapter PID and process ownership. Web types, docs, contracts, 23 groups and 62 runner checks passed.

- T16. A disposable TypeScript compiler host added `r1MandatoryProbe: string` to the fixture’s `GraphRun` insert type in memory. RED produced TS2322 only at `graph-run-seed.ts:49`. GREEN supplied the field in `graphRun` and passed semantic diagnostics for the same 79 sources. No caller, schema, SQL or production migration changed. This checks typed propagation only.

- T19. IT-EXPW-01 on Node 24 passed with all 11 route cases. A single tuple rewrite recovered within the read, three staged writers yielded 409 external_resync_required, a new uninterrupted read succeeded and a foreign cursor had pageExpired. IT-EXTH-08 recorded two PostgreSQL lock barriers across packaged stdio and HTTP. With shuffle seed 1729 all 26 cases passed in 270.79 s including the cold Web build, no pending cases and a clean sweep. This distinguishes mechanisms without attributing the old hosted failure.

- T25. RED left one abort listener after consuming session.exited. GREEN removed each wait on delivery, close and cancellation while preserving another session on the same signal. The focused stream test passed and host-parity (19 real vs fake cases) plus prompt-host-span-fake (21 cases) passed 40/40. One new support unit file, no additional host or DB setup.

- T01/T34 and T25 review. Default static parsing found 188 records in the two Company and three prompt-owner files, including call expressions that were not tests. Runtime discovery found 300 on both clean master and the candidate with identical multiplicity. The new list comparison rejected incomplete, renamed, skipped and ambiguous rows. Actual packaged discovery matched 26/26 executed cases. The C6 table records the declaration intervals, setup ownership and the 45-file boundary review. Runtime lists do not establish execution success.

- T19. The diagnostic initially raced unroute against the outstanding continuation. Its failure trace showed an aborted baseline and a successful alternate. A one-shot route now forwards the original request exactly once. E2E-MRV-04/05 and auth passed 2/2 in real Chromium on Node 24.24.0 and 26.13.1, both with clean sweeps. Enter, aria-pressed, both real preview IDs, HTTP status, raster decode, feedback delivery and the no-eager-preview assertion remain visible. This does not identify the historical CI cause.

- C9 diagnostic control — Stage A/B failed 61/63 under concurrent build load. The linked-foreign fixture reached the existing 15 s spawn limit. Preserve code, signal, timing, recent allowlisted command names and publication flag with the original cause. Both targeted fixtures then passed and the complete Stage A/B lane passed 63/63. Stage D evidence 13/13 and requirements passed. The timing correlation does not identify a cause or establish Intel acceptance.

- C6 T22 — Company was 105/117. Reproduced the three Agent failures on 177e92cda. Placement now rejects a pressured host before admission. Keep that exact 503 refusal and reserve scheduler capacity for the queued cases. Both IT-CBS-04 and AV-06 passed together after the dispatcher was made due. The native IT-CBS-03 case also depended on an earlier runner and a LIMIT 1 stale Run. Its UNAUTHORIZED, Failed and zero create/prompt assertions now follow the exact old reservation in the same real Supervisor race. A second binding change invalidated five downstream authority checks and was removed. Focused native case and full Flow 48/48 passed, one 0247 container, unchanged migration order, independent report match. Agent 68/69 exposed a different IT-CBA-05 normal failure on the 32-answer path. Accepted create, launch yield and projection ACP_PROTOCOL preceded teardown. Keep the 30 s bound and show the exact ordinal, turn and command for future mismatches. No production fault attribution yet.

- C7 T26 — RED standard seed for Spaces plus a per-case review. The verified owner map selects Spaces for either order and retains standard for a broader selection. RED default inventory attributed memory disclosure to a helper. Playwright file suites now own cases in both reporters. The focused discovery receipt has auth and the collecting spec, 10 titles. Nine configurations plus R3 and Librarian live metadata list 1,387 entries including repeats and setup, 16 helper declarations, no missing spec. The live metadata did not execute providers. Node 24 browser and fixture controls 35/35, Web typecheck and changed browser lint passed.

- C9 T39 — local simulated job metadata only, Node 24 Supervisor 21/21 files and 240/240 cases under observation. Node 26 recorded all 240 in its bounded diagnostic. External 39/39, 550/550 and matching production build with zero cleanup errors, 692 process samples, 214 Docker samples and 16 failed Docker probes. Do not count this concurrent development run as a timing comparison or final SHA evidence. Mutation checks rejected a peer build, wrong SHA/attempt/Node, wrong shard, missing receipt, unexpected skip and partial or empty selection. Local Stage A/B 64/64, Stage D evidence 13/13, External validator, docs, contracts and requirements passed. Hosted upload and measurement impact remain open.

- C6 T22 — independent runtime list vs execution joins now 69/69 Agent and 48/48 Flow, one container and one initial migration phase per file, 34 and 30 Supervisor registrations, both terminal sweeps clean. No new collection file. The comparison with 177e92cda covers 300/300 titles across Company and prompt owners. IT-CBA-05 normal passed with the expanded exact predicate, and yields also occurred during successful progress. That observation does not explain the interrupted handoff or establish stability. T17 retains this incident.

- C7 · T26/T27. Changing HEAD during the first production build invalidated its source handle before Web startup. On stable `01fac6945`, Node 24.24.0 arm64, `output-repair-rework` and `spaces-delivery` passed 6/6 including login on one cold build and one database, with a clean final sweep. Rework provisions its own writable review. This does not validate parallel writers.

- C6 · T23. Before the change, IT-EDGE-ROE-01 inherited the preceding IT-ROE-01 default runner. The new precondition failed against shared state. Node 24.24.0 arm64 matched clean master for 63/63 expanded names and passed 31 host cases, 16 operational, 16 company and separately five upgrade cases. Repeated both remote files with `--sequence.shuffle --sequence.seed=1729`, matching 32/32, 32 clone creations and drops, two container starts and migration sequences, 42 Supervisor registrations, clean sweep. The two suite-local templates replace shared mutable databases solely for isolation. The throughput pilot remains rejected.

- C4/C6 · T15/T24. Original 36/36 in 16.473 s masked inherited Runs. The new empty-ledger check failed in the second of the first two cases. Isolated cases pass 36/36 in 23.432 s and 36/36 shuffled (1729) in 58.504 s with clean sweeps, 36 clone pairs, one migrated template and one migration sequence each. The shuffled run includes a 32.407 s port-binding failure, verified removal of the unbound container, then a successful fresh allocation before SQL. Count both attempts. Retain the extra isolation cost, with no speed claim.

- C6 · T24. All 183/183 declared prompt cases passed on Node 24 arm64. Flow 80 in 1,603.448 s, Agent 76 in 979.766 s, consensus 27 in 323.346 s. One invocation, clean sweep. Only two of the three expected migration sequences are visible in the retained log. Leave resource equivalence unproven. Preserve separate drivers and fault boundaries.

- C2 · T07. A missing log masked the real child startup failure with ENOENT. Both diagnostic failures now follow the first cause. The first post-fix run expired acquiring the testcontainers reaper before collection. An observed Ryuk container had no published port. Separate diagnostics on Node 24.24.0 and 26.13.1 each passed 5/5. Keep the acquisition interruption open. Web unit checkpoint 10,709/10,709, docs, requirements and contract checks passed before this change.

- C1/C3 · T01/T09. Node 24.24.0 and 26.13.1 Darwin discovered identical rows and database owners, 2,281 files and 2,132 Vitest entries. At this checkpoint 899 direct calls in 822 Web integration files, 41 wrapper calls in 31, and three integration child-process links cover 854 unique files out of 876. Spaces uses both direct and indirect calls. The unit Docker probe is the fourth child link. Fifteen non-suite modules contain 15 helper sites plus an independent reaper worker. A shadowed import, an unrelated helper and a diagnostics-only import produce no allocation. These are static references.

- C2 · T07. Runtime tails requested up to 4 MiB per service and duplicated PostgreSQL output. Limit each service to 16 KiB and PostgreSQL to 64 KiB with explicit truncation indicators. Escaped control and Unicode input retained each final marker and passed all three diagnostic controls. The production checkpoint-fencing error path needs a native failure drill. Darwin 4/6 was already running during this separate change.

- C5/C6 · T21/T24. Darwin arm64 Node 24.24.0, dry preflight 1/1 and real `test:integration:isolation --part 4/6` 10/10 including S1 D-A8 and S3 against independent titles. 186.926 s for cases after one production build. One migrated template, ten clones opened and dropped, 17 Web and 20 Supervisor registrations, clean sweep. All seven recovered commands reached applied in 501–1506 ms from the completion wait. This sample does not explain Intel.

- C6 · T24. Share the real fork, IPC and 16 KiB output capture across Agent, Flow and consensus. Keep target IDs, recovery steps, gate predicates and launcher acknowledgments in the owner. Stop retaining completed Agent handles. Four selected drivers passed, including physical death and native recovery. Flow's Pino interception hid the migration event. Forward fixture observations while retaining privacy assertions and clearing captured fields per case. Both request-bearing refusal cases and the live driver passed 3/3 with a visible migration. Web types passed. Repeat the unfiltered set before closure.

- C4/C5 · T13/T15/T17. Original 29/29 concealed 3/4 failures on `ingest.integration.test.ts -t 'advances stale epochs|ACKs only after commit|degrades a host|steps over an event'`. The missing contiguous prefix changed stale classification, ACK count and skip count. Recreate the prefix through the real ingestor with epoch 2 released. Node 24.24.0 selected 4/4, standard and shuffled 29/29. Node 24.22.3 arm64 then passed ten focused runs (seeds 7130–7139), and 29/29 each ordinary, 1729 shuffled and 1779 shuffled with two workers. Each full manifest matched its independently collected pre-change reference. Three containers and migration passes, 28 clones dropped and the single 10,000-row walk kept dedicated. All sweeps clean. This corrects fixture coupling without any throughput claim.

- C8 · T34. Original runtime discovery from the detached master peer failed the absolute-path join. Explicitly identify the original root for each side without altering the reports. The retained reference passed against 183/183 prompt-owner executions. Passing another worktree as the source still rejects the foreign path. No suffix matching or changed count policy.

- C10 · T40. Extend engineering guidance on event stream prefixes, frozen template scope, driver containment, failure tails and worktree comparisons. Refresh the Web support agent instructions for the current helpers.

- C7 · T26. An unknown project/spec previously selected the standard database even in a mixed list. The same inputs now fail during planning. Eleven actual Playwright list reports still select 136 identical owner/profile pairs across 119 specs, including three base, one Spaces, two native, 129 standard and one installed TLS. The standard seed keys are compile checked, including m22 for cutover and the orchestrator package for recursive and delegated Flows. Web typecheck, focused lint and 26/26 wrapper checks passed on 24.22.3. Known reads do not justify removing standard data.

- C1/C8 · T01/T34. All scripts/*.test.mjs, runtime/__tests__/*.test.ts and stand-connector/test/*.integration.test.ts ran serially under the native Node runner on Darwin arm64. Both 24.22.3 and 26.13.1 reported 275/275 (223, 43, 9) from 29 files and 257 top-level tests. Each TAP summary agrees with the same invocation’s case events, zero failures, skips, cancellations or todos. Cross-version title multiset matched 275/275. Node 24.22.3 runtime:check, validate:docs:all, validate:contracts, test:stage-ab-lane and test:external-collection also passed before the C7 map change.

- C4 · T14/T15. K02/K04 and K10–12 retained the four original cases with the same titles, one build, four main plus Brain migration passes, four successful starts and clean final sweeps. Both consumers use the same proposal input builder, a supplied database and an explicit tie time. The 27th proposal starts with the inaccessible project restriction, eliminating the unauthorized intermediate state. The original control also recorded a healthy PG with one requested binding and zero published. The existing pre-SQL cleanup reclaimed it. No timing comparison. Pinned typecheck and both runs passed.

- C2 · T06. A disposable injected exception after the K11/K12 auth stub and before queue setup left both Pool.ended and the original-environment comparison false. The outer probe released the retained database. Registering disposers on acquisition now reports true for both with the identical injected error still first and exit 1. Removed the probe. Both Knowledge suites pass 4/4 with the same selection digest and clean sweep. Web typecheck passed.

- C6 · T24. The new process guard rejected 7/80 Flow cases after run.failed. The focused original failed 7/7 with a live flow-prompt-owner-process.ts. Keep every durable domain assertion and additionally await exit 0 before completing. Focused 7/7 passed with clean sweep, 73 filtered. The unfiltered three-owner gate remains open.

- C1/C5 · T04/T17. Unmodified 177e92cda, Darwin arm64, Node 24.22.3, one worker, 1,106 files. Cold 10,703/10,703, 517.986 s, sampled tree peak 1,981,296 KiB. Warm same titles, 10,702/10,703, 503.984 s, 1,790,480 KiB. test:inventory correctly refused the failed run. Inspector 1234 exceeded both deadlines. A barrier before its first counter write reproduces this failure, without proving the original scheduling delay. As in ca1971f6b, a child may time out before writing. The parent now releases the fresh read on the retry receipt and observes exactly two physical children, SIGTERM and exit 0. Same 1 s deadline and production inspector. Web typecheck and ten shuffled file runs passed 5/5 each, seeds 7240–44 on 24.22.3 and 7245–49 on 26.13.1. Requalify the full candidate. No speed comparison from failed or overlapping samples.

- C1/C8 · T01/T34. On 177e92cda, vitest list --no-staticParse on 24.22.3 expanded MCP unit 156→1,177, integration 43→53, Supervisor unit 562→603, integration 492→563. Independent report joins verified all 2,396 titles and multiplicities across 135 files. Executions used Node 24.22.3 for the first three projects and the retained full 24.24.0 Supervisor integration report. This is cross-revision case evidence only.

- C1/C6 · T01/T24. Initial qualification discovery refused three missing profile inputs. With the event-plane and host-span flags and the local maister-plugins checkout at fbcf3fe22, list --no-staticParse matched 24 titles across 15 files on both revisions. No qualification body executed. Separately the seven Flow controls passed ten consecutive times, once in normal order and seeds 7340–48, each with a single container, migration and build and a clean terminal sweep. A first cold Web unit arm on 0120e9604 failed the same inspector as the reference (10,709/10,710, 534.033 s and 1,981,920 KiB tree peak). Retain it as a failure before f8a1037f2.

- C1/C8/C10 · T01/T31/T41. Node 24.22.3 list --no-staticParse matched all 7,895 original Web integration registrations in 875 Darwin files. The only additions were a competing login listener, lost startup log retention and two-connection clone isolation. The three project-links cases with one title reject overlong astral text, embedded NUL and an unmatched surrogate. Keep all three independent denial witnesses. Collection is distinct from a passing execution. At this checkpoint runtime, docs, requirements, contracts, Stage A/B, External collection, Stage D evidence and Web typecheck passed. Scoped formatting removed all 232 lint warnings on changed Web lines, full Web lint 0 errors and 33,690 warnings on other lines.

- C1/C5/C8/C10 · T01/T17/T31/T41. Node 24.22.3, Darwin arm64, one worker on detached 15c1abd5e. Cold 556.142 s, sampled RSS peak 1,861,824 KiB. Warm 516.230 s, 1,662,464 KiB. Both 10,710/10,710 from 1,107 files, matching the independent runtime list exactly. All 10,703 originals remain with seven new controls (five browser wrapper, one fake stream cancellation and one escaped fault log). No comparative speed claim with the failed reference and overlapping workloads. IT-CBA-05 normal on 3f9856200 passed the focused 32-answer path in 231.205 s. Observed last answer-to-activation intervals up to 22.979 s on the failed trace versus 11.407 and 11.207 s on two passing traces. Yields occurred in all three, the failed projection recovered to activation. Correlation alone does not resolve the missing prompt.

- C7 · T27/T29. Node 24.22.3 Knowledge Firefox 37/40. K07 aborted the second navigation from an authored draft, AV-04 showed a second amber decision from the fixture’s failed Pending agent Run, and Scratch rejected the Chromium clipboard permission. Give each draft a page in the same authenticated context, model the active webhook session with seedDefaultRunSession and keep the single held task. Enable native asynchronous clipboard reads only in the Firefox test profile. The exact copied strings, amber count and original Markdown remain asserted. Independent list vs full execution 40/40 on the first corrected attempt. Both runs used one database with clean sweeps. Web typecheck, requirements and contracts passed, one unrelated formatting warning.

- C7/C10 · T29/T41. On 0c04d2463 the repeat Knowledge Firefox selection passed 40/40, Chromium with two workers passed login plus all three affected journeys 4/4, all on Node 24.22.3. Actual case, project and attempt comparison passed. Each used one PG start and completed the terminal sweep cleanly. Detached 3f9856200 before the browser-only edits passed Web unit 10,710/10,710 twice, both matching runtime discovery, with 583.541 s and 1,890,224 KiB sampled tree peak cold and 544.070 s and 1,791,072 KiB warm. No missed process samples. Concurrent work and the failed reference preclude accepting performance gains.

- C6 · T24. After the 176/183 failure and ten consecutive corrected focused passes, the unfiltered production-driver run passed Flow 80/80, Agent 76/76 and consensus 27/27. Clean 177e92cda runtime discovery matched all 183 outcomes, including multiplicity. Three PG starts, three main migrations, three stops, one build registration and ten Supervisor registrations. Terminal invocation sweep clean on Darwin arm64, Node 24.24.0. This closes the local extraction task. Separate qualification gates still apply.

- C1 · T03. At d4dbd8fed the 128 KiB registered root outside evidence was absent and one of two Docker rows counted as a successful sample. Both controls now pass with the other 39 observer and selection checks on Node 24.22.3. Invocation retirement passed 5/5. The observer reuses the device, inode and marker check and never publishes paths. A missing row discards the entire memory sample but retains the independent container census.

- C9 · T39. The integration job had no recognized attempt owner in the summarizer (RED). On Node 24.22.3 the lane, workflow and isolation evidence checks now pass 66/66 including tracked vs discovered selection and changed upload paths. Node 26.13.1 passed the preceding observer checkpoint 66/66. The integration label, Chromium provisioning and heavy-check entry point are unchanged. These controls do not verify hosted publication.

- C5 · T18. The unmodified Attention stream disconnect regression failed on d4dbd8fed after GC. An isolated Request and the original streamAbortSignal reproduced a lost listener on 24.22.3 and 24.24.0, but not 26.13.1. Retaining the Request fixed both Node 24 controls. A NextRequest, real ReadableStream and inspector GC passed 10/10 on each Node plus both already-aborted input orders. Preserve all 13 callers’ original precedence, no new listeners or public API changes. Web typecheck passed. Targeted lint had zero errors and 336 warnings. Owner replay pending.

- C4 · T14. The d4dbd8fed remainder exposed the context-mount confinement regression and failures in two Supervisor owners. The previous path resolver rejects a Supervisor-owned worktree directory. Even a sibling sharing the scan root string prefix fails the existing context-mount witness. On 24.22.3 and 26.13.1 a graph-prefixed sibling satisfied both controls. Its invocation marker was checked, removal left the unrelated supervisor root intact. The existing worktree validator and Git retirement checks remain. Web types and targeted lint passed. Verify all affected integration cases separately.

- C7 · T26/T27. The former admin edit changed the M13 actor and deletion consumed a global seed row. C16 depended on an unrelated viewer. Each now owns its target, including repeated selections. Retain the original reset-password precondition and verify the specific viewer. The admin-only selector was standard before and now chooses base on 24.22.3. Mixed Spaces and M13 selections retain their sets. Lint and Web typecheck pass. Real browser verification pending.

- C4 · T13. The cast control initially missed two writes. Both Node lines now pass all 67 stage and observer controls. Identical inventory on 24.22.3 and 26.13.1 across 2,281 suites, 36 tracked fixture writer modules and 15 database owner modules. Working tree snapshot including pending fixture edits counted 4,448 Web integration insert candidates, 770 with scoped IDs. All earlier Run leads accounted for including eight casts and two historical comments. Static sites are not execution counts or proof of intent. Documentation checks passed.

- C1 · T03. Existing receipts could not reconstruct memory composition at the peak from individual maxima. Two failing controls then 7/7 on each Node line, including the sum at the peak, process count and missing launch. The generic executable label cannot distinguish every Vitest worker. Keep the worker receipts and the separate VM calibration gate.

- C3 transport pilot precommit. At d4dbd8fed, the first 556 successful main migrations totalled 998 s, median 1775 ms, p05–p95 1666–1962 ms. Adjacent absolute paired median difference 59 ms. The parity control measured 4981 vs 6 submissions. In a private 6d97248de checkout, alternate stock and the existing batch helper, three pairs each without Vitest cache and with primed cache. Keep Darwin arm64, Node 24.22.3, CI, one slot and worker, pg16 image, fresh container per invocation, writer declarations, actual main ledger and administrator readback, pool max three. Require every paired migration improvement to exceed the observed 296 ms span, lower median suite elapsed in both strata, and paired median max RSS growth within the same-stratum stock range. Reject on any parity, writer, rollback or teardown failure. This does not authorize clone expansion.

- T03. Real shared-slot controls initially failed twice because the waiting receipt had no matching acquisition. Both budgets now report the elapsed queue interval after SIGKILL. All seven heavy-check controls passed on Node 24.22.3 and 26.13.1. No additional output for unqueued commands.

- T34/T41. Darwin arm64 24.22.3, CI, one worker, 4096 MiB old space, invocation 745a2c92-50bd-4083-b5cc-954b9ed952e1. Wall 7458.161 s, peak reported by time -l 25220612096 bytes (not simultaneous tree RSS). 724/742 files green, 5946 passed, 52 failed, orchestrator setup prevented one case. Expanded title multiset matches exactly, including failures. First failures: Scratch authz mock (idle, redrive, pressure, five unhandled redrive rejections), workbench authz, ownership roots (permission, two pressure consumers and context mounts), project registration 422 in two suites, task number collision, two cutoff schema expectations, Run preparation stage, three cost reconciliation checks, Attention disconnect, two Scratch visibility assertions and browser state ownership in orchestrator. 780 bare receipts, 583 main, 93 cutoff and 79 dual lineage migrations. Eight startup cleanup observations, seven pre-query retries. Do not use receipt count differences alone as a leak verdict or count this failed execution as an acceptance pass.

- T14. The remainder reached tasks_project_number_uq before the deleted sibling scenario. The typed project-local allocation now assigns 2 alongside the graph task at 1 and deliberately retains number 1 in the separate project. Wait resolver and HITL host pressure passed 10/10 on Node 24.22.3.

- T13/T16. Moved 12 agent and five coordinator row definitions into the delegation layer. The six collected owners (delegate, delegate-agent-compat, message, promote-rework, star-routing and child-run-id-contract) keep their original IDs, stimuli and assertions. Explicit parent, root, project, agent and nullable task keep negative relationships local. Real PostgreSQL 65/65 at Node 24.22.3. No changes to route admission or credentials.

- T18. The 33-case owner originally observed a still-open stream after disconnect on d4dbd8fed. The entire owner now passes 33/33 on Node 24.22.3 after 01fcaa0b4, alongside the forced-GC and precedence controls. One full pass is not the stability streak.

- T09. Before correction 10 clone-ready but only nine terminal records despite a successful catalog check. Rechecked 21/21 cases on 24.22.3. All ten allocations match by container and name. Deliberate early pool closure records dropped=true with failed retirement. Pending allocation and unclosed case both report template failure. The three failure assertions remain intact. No changes to migration SQL or storage.

- T09/T14. IT-EDGE-ASK-05 failed on columns absent at 0406. IT-CBX-01 rejected the two nullable 0544 additions after the upgrade. Explicit historical SQL now targets the actual predecessor while the full post-upgrade object check includes both nulls. The owning files passed 8/8 and 7/7 on Node 24.22.3.

- T15. The stop-after-finish witness previously rejected an incomplete authorization mock before checking the Scratch transition. Shared user seed, real access checks and a scoped authenticated identity restore the original conflict assertions. Workbench stop passed 13/13 on 24.22.3.

- T07. Real group with one unverified member refused signalling, kept the original startup cause before the ownership error and exited through stdin without a retry. Supervisor owner 6/6 and fault payload controls 4/4 on both Node lines. Escaped and oversized metadata and logs remain within the envelope with OOM and status retained.

- T15. Default Fetch text/plain produced four unexpected 422 responses and three false-positive denials. Both owners now send application/json and Origin. Invalid Git sources and shared package ID collisions require distinct validation messages and retain the disclosure check. All seven pass on Node 24.22.3.

- T14. Original graph roots rejected eight permission and four host pressure cases and placed context mounts inside the scanned root. Permission deadline 10/10, host pressure 4/4, context mounts 8/8 and worktree controls 4/4 on Darwin arm64, Node 24.22.3, prior to replacing the remaining unmanaged ACP journals.

- T17/T18. IT-CBA-05 normal completed all 32 answers on 24.22.3. Each of the 31 observed resumes (ordinals 2–32) reached an accepted agent_turn prompt on the expected assignment, epoch and incarnation. Slowest confirmed transition 11151 ms at ordinal 31. No failing projector attempt in these terminal samples. Retain the earlier interruption as unresolved.

- T28. Initial collection skipped the only case after shared stub import rejected a missing state owner. Private registered state and ordered teardown now allow the original real HTTP/SSE loop to complete 1/1 through Review on Node 24.22.3. No shared browser directory.

- T18. The complete remainder failed three E11 and ADR-165 expectations. Check initial zero, projected spend and first-sweep notification. Restrict the stale-read barrier to the selected Run after observing the real spend. Keep the concurrent stop and warning assertions. Budget watchdog passed 68/68 on Node 24.22.3.

- T06. Found two private adapter journal directories created with no matching removal. Both pass through the registered canonical root helper now. Reused the projection worker scope and registered the continuation when acquired. Original repaired owners 26/26 and revised lifetime owners 26/26 on Node 24.22.3, including registry expiry, pressure and worktree isolation.

- T06. A live owned process with a rejected application status and missing log initially returned only ENOENT. Now status and archive errors remain in causal order. The three selected status, retirement and inspector-drain controls passed on each Node line, including clean SIGTERM.

- T14/T16. Three projection owners duplicated five inserts each, random task numbers and obsolete Run fields via untyped schema views. Reuse the row writer without host, session or filesystem provisioning. Run status now expects preparationStage null for Running while preserving exact shape and single-query guard. Real database checks passed 38/38 across the three projections, context mounts and wait resolver. Typecheck tracked independently.

- T15/T18. Incomplete authorization doubles caused launch failures, hidden behind row polling, unreached barriers and five unhandled rejections. Real membership exposed prompt_owner_superseded on the old driver after permission park. The pressure arm reports ACP_PROTOCOL with session_checkpointed and outbox_pressure. Preserve dialog, answer, FIFO and EN/RU checks. Exclude the interrupted Mac sleep attempt from stability evidence. Subsequent 16/16 idle, 5/5 redrive, then 6/6 pressure and redrive on Node 24.22.3. One transient projector failure in the final redrive log merits repeated qualification.

- T07 complete. Local Linux arm64 container, no external network, read-only listener preload and verified Node 24.22.3. Four real loopback controls passed, including occupied ports for both roles. Normal binds produced the exact Web boot ID or Supervisor PID. EADDRINUSE emitted no listener receipt and the unrelated peer remained reachable. Combined with the two Node-line Darwin harness, retirement refusal and bounded diagnostic controls. This is not native Linux isolation or hosted evidence.

- T39 and T37 prerequisite. Vitest JSON start/end omits suite hooks. New receipt control failed before wiring, then both Node lines passed 67/67 and validate:docs:all passed. Real local A/B supervisor-client-binary 20/20 with moduleMs [759] agreeing with the module reporter. Only approved scalar milliseconds leave the private directory. No shard reassignment or hosted run.

- C5 bounded product correction. The same two Scratch media read assertions returned 200 instead of 404 on untouched 177e92cda and d4dbd8fed. Retained frames use committed attachment provenance, separate from diagnostic object publication. Apply the existing media authorization to these rows per preview-environments.md. Existing visibility, Scratch security and runtime-object lifecycle controls passed 57/57. No API changes. The reference also reproduced the Workbench authz double and admission header failures. Budget control passed 68/68 in isolation on master, so the three lost spy observations in the remainder are not classified as a confirmed product defect.

- T18. Both durable worker production-boot readers retain the same session.prompt filters and projections. Focused lint passed. The 4096 MiB default Web tsc run exhausted the heap. The existing CI Web override of 8192 MiB passed on Node 24.22.3 without changing limits. Native part 3 remains a separate gate.

- C7 T27. Admin Chromium on 1900a71ee, Node 24.22.3, --workers=2 --fully-parallel. Selection digest 7b00fafa0f4b, seed [admin, platform], auth plus six admin cases 7/7 in 17.226 s excluding build and provisioning. Worker indices 1 and 2 each executed three scenarios. No retries, skips or unexpected outcomes. validate:docs:all passed. C10 T41 original remainder remains red until a complete run passes.

- C3 transport at 6d97248de, Node 24.22.3. All 12 measured readbacks and the warm prime passed. Cold median migration 1731.7 → 897.8 ms, lane 5034 → 4069 ms. Warm 1848.4 → 866.3 ms, lane 4994 → 4076 ms. All paired gains above 296 ms. Native max RSS paired median growth cold 7553024 bytes exceeds the stock span 2326528. Warm growth 10633216 bytes within 36569088. Do not adopt for main-only. C3 follow-up bound. The hot path allocates a joined copy and encoded buffer of the entire SQL lineage. In the same 6d97248de checkout compare one submission per pending migration including its ledger row inside the same transaction. Use the same blind protocol and thresholds as 77ccd1c5c, same arm ordering and number of pairs. Do not combine with or discard the rejected all-at-once results. Require fresh parity and failure controls before adoption.

- C5 T18. Clean detached 248c5d4ee, macOS arm64 Node 24.22.3. Preflight 1/1, part 3/6 passed 14/14 across boot (10), concurrency (3) and capability finalization (1). One shared production build ID and a clean checkout after the invocation. Does not cover Intel, Linux or hosted acceptance.

- C3 T09/T42. Paired 6d97248de main-only pilot on macOS arm64, Node 24.22.3, fresh PG16, same 541 files and readbacks. Three cold stock→file pairs gained 700, 924 and 735 ms. Cold migration median 1724.2→970.8 ms, lane 5004→4041 ms. After priming, warm gains 824, 794 and 730 ms. Warm migration median 1729.2→935.3 ms, lane 4838→4067 ms. Median paired native process max RSS deltas +425984 / −1818624 bytes within stock spans 35979264 / 44138496. All exceed the 296 ms timing guard. This is a focused transport result, not a process-tree or suite-wide claim. Keep historical SQL, paired lineage, production and clone scope unchanged. Current main-only submissions 4981→546, with a separate writable database for parity. Inherited workspace, triggers, Brain launch, mounts, wait resolver and three query owners 131/131, 55/55 pool retirements, 45 clone allocations, peak three checked-out clients under the default ten. No change to caps. PostgreSQL owners 21/21, 38/38 retirements including two deliberate close failures, zero remaining clients and waiters. All ten clones dropped including one close error. Both rollback paths retained 22012 and rolled back the first file and ledger. Docs, lint and Web typecheck passed.

- C5 T17. Historical IT-CBA-05 had a transaction deadline, a yielded create and a subsequent activated incarnation before cancellation. A delayed activation alone reached PostgreSQL cancellation 57014 and resumed correctly. In the strengthened test the prompt deadline starts concurrently with the fault, the original session.created event binds to the active incarnation and all 31 resumed prompts were accepted. 1/1 focused normal case, 228.933 s on Node 24.22.3. Other cases excluded by selection. No evidence yet that this retry alone caused the historical timeout. No production change or larger deadline.

- C4 T15/T16. A two-writer real PostgreSQL probe reproduced random numbers, a stale project counter of 1 and unlaunched attempts of 1. Using createTask yields numbers [1,2], counter 3, attempts [0,0]. Keep server-only imports separate from CLI login helpers. Check the first launched attempt after R18 recovery. Explicit existing rows retain attempt 1 for race and refusal witnesses. All six route suites 45/45, validate:docs:all, changed-file lint and Web typecheck passed. Native production boot and installed split-user acceptance remain separate.

- C4 T15. eabef4d08 on Darwin arm64, Node 24.22.3. Preflight 1/1 and isolation part 3/6 passed 14/14. The recovered deferred launch bound the original intent, attempted once and issued exactly one create and one prompt. The split-user script imports the same fixture through its registered shim. Installed and other native profiles remain unverified at this checkpoint.

- C7 T26/T27/T29. The first wrapper built at eabef4d08 while the unrelated native verification note advanced HEAD to 7a75341dd. The build stamp rejected the mismatch before serving. The next stable invocation selected base [admin, platform]. Setup and all seven original rail titles twice, --workers=2 --fully-parallel --repeat-each=2. 15/15 Chromium in 16.993 s after provisioning, no retry or skip. E2E wrapper 26/26, Web types, lint and docs passed. Full standard seed composition remains a separate check.

- C4 T13. Initially missed bound helpers and then named callbacks. Shadowed calls, recursion, direct registrations, template prefixes and duplicate call sites now pass. Stage controls 68/68 on both Node lines, docs passed. The same 2,281 files, 41 fixture writers and 15 DB owners on Node 24.22.3 and 26.13.1. Of 4,424 Web integration writes, 1,770 are shared, 1,760 have visible callers including 326/328 shared Runs. Manual exceptions: admission-gate.recordingLaunch simulates a gated launch, judge-throttle.makeSpawn owns running vs pending links, the migration-agent-event-claims task SQL targets old columns. Delegate-agent-compat builds depth sessions for CONFIG 422, delegate-refusals creates another project for 409. Five Flow question sites use explicit current and 0406 strategies for orphan recovery. This is lexical attribution, not proof of validity or parameter execution.

- C2 T06 on Darwin arm64. With two real proxies sharing the default Node agent, concurrent close returned ERR_SERVER_NOT_RUNNING and the server still had one connection after both owners closed. A private keep-alive agent, tracked transfers and shared shutdown left zero. Both closes fulfilled and a sibling continued serving. The five real HTTP controls passed on Node 24.22.3 and 26.13.1 including active SSE, independent idle peers, aborted upload and repeated failed disposal. pnpm validate:docs passed.

- C7/C8/C10 at 71c97eb42, Node 24.22.3 Darwin arm64. The 17.9-minute default Chromium run matched all 421 independently listed project/title paths, including setup, in one attempt each. 409 passed, five failed, two timed out and five did not run after the specialist beforeAll failure. External browser validator 3/3. The seven failing owners were admin-scheduler, flow-package-viewer, plan-review-decisions, platform-agents-operational, product-workspace, review-comments and specialist-assignments. Retain this as a failure receipt, excluded from performance comparisons.

- C7 T17/T26–29. Scheduler, MCP and suggestions selected only admin and platform (6/6 with setup). An exiting select dialog used to collide with the scheduler editor. Studio list revalidation used to redirect before the package link request. The operational refusal emitted both alert and toast. Clipboard linked the shared board into a Space, breaking PW-01. All these checks passed together in a replay whose separate Plan Review still failed. ROC-10 had granted the shared admin assignments:read, blocking all six specialist tests. All ten host and specialist journeys now passed in order, with the separate diff comment failure retained. Wrapper 26/26, Web types and 23 requirement groups passed.

- C7 T27/T29. Inbox groups three requests under one task. The old parent had only IDs, so the parent view discarded both questions and returned resume first in one of three concurrent cases. The production plan contract with reversed child inserts passed 4/4 including setup and again in the owner selection. The new-file diff uses one unified gutter. Hover adds the button to the line cell name. A stable row anchor passed the atomic round trip, including POST 201, line, side, reply, resolution and feedback. Typecheck, 37 unit and 2 PostgreSQL tests passed. The broader 47-case selection found a hidden streamed panel in PW-06 and an additional shared grant writer in the clipboard specialist setup. Keep these separate failures open.

- C3 T11 diagnostic repeat on disposable 71ea88d61, Darwin arm64 Node 26.13.1 pnpm 11.3.0, installed image, one worker and slot. Use K02|K04|K10|K11|IT-HPL-03, shuffle files seed 91241, identical instrumentation in both arms. Sample pg_current_wal_insert_lsn before migration and before retirement, sum per-container differences. Snapshot total database sizes and WAL segment bytes there and before each clone drop. These are sampled allocated sizes, excluding Docker VM overhead. Single-start negative control K02|K10|IT-HPL-03 advances passed 3/3 each with three starts both, observed WAL 66524 vs 129798 KiB and sampled DB max 57343 vs 91190 KiB. No expansion. Repeat three cold pairs with --no-cache, prime each arm, then three warm pairs, alternating first arm. Retain the original six-case screening bounds (>11.97 s median benefit and <=520683520 bytes max individual RSS), all titles, teardown and 6 to 3 starts per pair. Count probe and observer overhead on both sides. New resource measurements are diagnostic only, never relax the prior gate.

- C7 T27/T29. Combined Chromium RED 40 passed, 2 failed and 5 dependent skips. PW-06 matched a staged hidden React fragment as well as the active board. AV-06 repeated the upload seed's live company binding and grants. Split the installation writer, provision one private clipboard specialist without inbox history and use its label. Keep the original binding and history in AV-06. GREEN 47/47 in 105.59 s after build, zero retries, skips or leaks. Web typecheck and targeted ESLint passed with formatting warnings.

- C4 T13. RED named beforeAll lost the enclosing suite. The direct and named hook controls now retain the parent without absorbing sibling IDs. Both Node lines passed 68/68 and docs passed. With 828 primary test IDs, 1,081/4,424 Web integration inserts (151/669 Run writes) are linked through literal or caller IDs. Eight hook paths now carry IDs. The remainder need case-specific review, including scenarios outside primary matrices.

- C3 T11. Invalid diagnostic run excluded. A pre-migration query on the fixture pool acquired a client before the current writer initializer was attached. Both IT-HPL-03 cases failed on the real task writer guard. Probe postgres with a separate read-only query and disconnect on every sample in both arms. Single-start control 3/3 each, WAL 66516 vs 130207 KiB. Cold 18/18 per arm, median 49.22 vs 41.93 s. C4 portfolio and Inbox require private writable data to replace cross-case state and table deletes. Before qualification require a matching title multiset, one container and one main migration per file, a clean drop per title and zero remaining sessions. Record the isolation cost separately. Do not claim throughput gains from changing a shared-state baseline.

- C3 T11. Node 26.13.1 Darwin arm64 71ea88d61, digest ade6197e9705, 36/36 per arm, plus priming 6/6 each. Cold stock [48.15,49.22,49.31] vs template [41.64,41.93,43.37] s, warm [47.67,47.53,49.48] vs [40.12,40.33,40.74]. Median savings 7.29 and 7.34 s < 11.97. Cold/warm file medians stock→template ms K02/K04 5542→3489 and 5543→3380, K10/K11 9181→6924 and 8846→6723, IT-HPL-03 28686→26566 and 28356→25302. Six vs three starts and main migrations (541 files), four vs two Brain (19), six clean clone drops, 6→12 closed pools and median 13→20 connections excluding probes, all sweeps clean. Cold/warm totals in median ms ready 7529→3910/7441→3676, migrate 5696→2743/5446→2732, clone 0→265/0→246, stop 1194→746/1205→708. Max individual RSS 519716864→517783552 bytes passes, peak sampled tree 2444064→2532688 KiB. Cold/warm median WAL 132036→173881/132039→173883 KiB, max sampled DB 57351→91533 KiB and WAL segments 32768→65536 KiB. Six stock and five candidate Docker polls lost. Exclude container memory conclusions. T12 has no winning cohort.

- C1 T03 and C9 T39. The rejected pilot had eleven failed polls. Both controls initially lacked an attribution counter. Node 24 and 26 each pass 2/2 with a missing stats row and a departing container. Keep the failed sample, publish zero partial peaks, check signed counters and withhold raw IDs. Historical samples remain unattributed.

- C2 T06. A zero byte in a supplied environment value makes Node throw ERR_INVALID_ARG_VALUE before a child exists. RED left the log inode open. Both Node lines pass 8/8 real-supervisor controls after closing parent descriptors on launch and on throw. Previous log bytes survive. Web typecheck passed. ESLint reported existing formatting warnings in real-supervisor.ts.

- C4 T15/T16. Clean dc1c75611 49/49. Strengthened counter witness alone 48/49, random numbers 412941520 and 759117377. The previous membership tests checked their own inserts. Production admission restores 1 and 2. Keep all database assertions and call the actual query. Removed the invalid agent node type on the CLI attempt. First draft also failed discovery with an unsupported Vitest method. GREEN default and seed 91241 on Node 24, default Node 26, 49/49 each. Reference join digest fc27a3df8068, 2 containers and migrations both sides, 49 distinct drops and 53 clean pool retirements each. Uninstrumented RED 8.35 s vs instrumented GREEN 12.41 s, diagnostic only. The shuffled command recorded one stats loss with one confirmed container departure and no recheck errors.

- C9 T37/T39. Initial receipts could not establish the actual worker and host profile. Collect it for the Web module vector. Replay matching complete attempts only with one worker. The synthetic comparison retains the six fixed remote controls and all 84 owners in canonical manifest order within each proposed shard. Control, requirement and external collector tests passed 65/65 on both Node lines. No workflow or actual assignment change. No real timing triplets or savings claim.

- C9 T39. Node 24 and 26 each passed 66 selector and coverage controls, including a five-owner synthetic Playwright report. The public artifact excludes private titles, errors and paths. validate:docs and validate:requirements passed. A real local browser receipt and hosted upload verification remain separate gates.

- C8 T31–33. In web/lib/local-packages/__tests__/{composition,bom}.test.ts the unnumbered ADR-116 §D6 direct-child title remains in each file. Composition retains github.yaml, github.yml, nested and README checks. BOM retains its re-export negative and now reads github.yaml and linear.yml from disk, excluding nested, README and foreign paths. A consumer losing .yml after classification now fails independently. Changing only the predicate to reject .yml in a detached checkout failed both originals, the new test and inline lookup. Restored code passed 48/48 together. All 40 permanent titles matched the reference and passed on 24 and shuffled 26. Only six BOM tests now need a directory.

- C7 and C10. ee52c770a Darwin arm64 Chromium passed all 421, runtime 963.4 s, command 1041.42 s with a clean sweep. The independent inventory and External validator passed. This precedes the next selection change. Structured Ask originally chose the full installation and copied a Scratch row by name. The new selected-set control passed in the 26-case wrapper suite, Web types passed and lint had no errors. Runtime verification of the new union remains open.

- C9 T39. Darwin arm64 24.22.3 at 652488871, local identity only. All 22 External Chromium outcomes validated with the same invocation as the production stamp. The resource observer recorded 292 successful process samples and one failed Docker sample on container departure. The wrapper ended with a clean sweep, no retries or cleanup errors. Both Node versions passed the 70 Stage A/B and infrastructure controls.

- C2 T06 and C5 T17. EADDRINUSE ended the new pool once but changed the caller's worker ID. Concurrent stop produced two close events. After repair the wrapper and lifecycle controls passed 28/28 on Node 24.22.3 and 26.13.1, Web types and real PG Orchestrator HTTP loop passed. C7 External local cold-no-maps 652488871 → dd4a976bc passed 22/22 twice with identical digest and clean sweeps. Seed registration to build spawn 6137 → 1595 ms, builds 222872 → 229376 ms, overall 291987 → 320188 ms, sampled tree peak 15627856 → 15371312 KiB. One pair under varying load cannot establish total savings.

- C7 T26 and T29. At e5d109704 the two-worker base execution passed 15/15 and the two-worker Spaces selection passed 12/12. Each matched its projected independent Chromium inventory with clean sweep. Coordinator profile checks passed 26/26, tsc and focused lint passed. The package writer now returns its exact IDs and has no cross-project deletion or first-row lookup. Verify real browser delegation separately.

- C7 T26/T27. 1e1b5ba31 coordinator and placement selected Chromium 2+5+2+2 including setup match the full list, first attempt, clean ledgers. Wrapper 28/28, Web types and requirements/docs pass. History browser verification pending.

- C7/C9. 7ea4b170e two-worker history group 37/37, standalone cutover 2/2 matching complete Chromium titles with clean sweeps. Librarian receipt RED before wiring. Stage A/B controls 70/70 then targeted workflow tests 39/39 on 24.22.3 and 26.13.1. Real prior Chromium report and discovery digest match (107 owners, 421 results) with synthetic CI metadata only. Requirements and docs green. Actual uploads pending.

- C7 T26/T27. At 077bab770 the rework and peek owners intersected on m11a, Gate Chat and comment submission on reviewComments. Both intersections are empty after separating project and Run owners. Wrapper 28/28, focused ESLint, Web types after fixing the generic key lookup, requirements and docs pass. Real browsers pending.

- C7. b9df29d59 five-owner standard install 36/36 with setup exact title match, no leaks. Selected review profile 19/20, M11c strict summary locator saw two elements, one in the accessible Run inspector. Scope the summary and heading to that named region. Rerun outstanding.

- C4 T13. Node 24/26 selector tests 40/40 each. Inventory with current working writers agrees on 1,080 imports, 4,373 reachable caller records and 997 with primary IDs. Static leads only. C7 c7d0a8185 selected review 20/20, M11c setup plus three pairs 7/7. Both exact project/title multisets with first attempts only, clean sweeps and zero leaks.

- C4. Workbench persisted nextTaskNumber 1 instead of 13. createTask repaired the stale fixture in production. Verify 13 before creation and retain the publication witness. Passed 307 cases in 25 owners, 165 in 54 historical suites, 28 wrapper cases, Web types after correcting caller types, lint, documentation and requirements. PostgreSQL reclaimed a port binding timeout before SQL in the historical group.

- C9. Node 26 compatibility keeps four runtime files and both execution-ab browser specs with auth. Verified 40/40 receipt and lane controls on Node 24 and 26, 72/72 stage and isolation checks on Node 24 and documentation. Actual Actions uploads remain outstanding.

- C7. The 28 selection and lifecycle controls, Web types and scoped lint pass. The default Child Run Peek selection requests M11a for the pending draft and M22 for parent navigation. Flow grep excludes the draft. Real browser verification follows on the clean peer.

- C5 RED. With a later refusal stored, a delayed success returned ok:true from selectCompanyExecutionHost. GREEN on Darwin arm64 Node 24.22.3 with pnpm --filter maister-web test:integration lib/specialist-assignments/__tests__/remote-company.integration.test.ts -t 'keeps the latest observation', then 17/17 in the full owner. The reverse order preserves readiness, the old grant cannot satisfy renewed demand. Types and requirements passed. This is a controlled production defect, with no attribution to a specific hosted failure.

- C9. Stage and isolation controls passed 73/73 on Node 24 and lane checks 41/41 on Node 26. The cold and warm historical reports both join all 1,107 tracked owners, 10,710 cases with the same title digest after checkout path normalization. No new timing claims.

- C3 T12. Classify 868 owners and 15 supporting allocators, no missing reasons and identical results on Node 24 and 26. 41/41 controls each. Keep the twelve suites with existing templates. No new lease layer. C7 Flow 11/11 and Peek 30/30 at cbef5df9f. C9 Docker-free real unit command at 1205aa1ff with local attempt metadata passed 10,712/10,712, 556 samples, no misses, no Docker calls. Concurrent diagnostics preclude speed comparisons.

- C7 T26–T28. Selection and lifecycle controls passed 28/28, Web typecheck, engineering docs, requirement validation and three independent cancellation stages passed. Consensus now owns a project and child graph per test instead of adding a competing card to M17. Real parallel replay pending.

- C4 T13 and T16. Web typecheck and requirements passed. Real PostgreSQL Scratch delivery and lifecycle passed 54/54 with caller-owned transactions and production step identifiers. Removed eight unchecked runner snapshot casts.

- C5 T20. Ten targeted passes plus three full 17/17 owner passes on Node 24 Darwin arm64. No unexplained skips in the full reports. This verifies the reproduced late-response defect locally. It does not attribute the original installed Stage D failure.

- C7 T26 and T27. Remove four global draft records and the order dependency between legacy refusal and saving a valid graph. Use typed bodies and production file classification, scoped draft rows and transaction cleanup. Web typecheck, 28/28 selection controls, lint, docs and requirements passed. Real editor replay pending.

- C9 T39. RED 1 instead of child exit 42. GREEN preserves 42, excludes arguments, keeps the strict root unmodified and refuses foreign source and duplicate publication. Both lane suites passed, with a focused 8/8 recheck of the final Node 24 observer. Seven-day diagnostic artifacts are separate from mandatory uploads. Native Windows records elapsed time only. Hosted upload verification pending.

- C2 T08a and C7 T28 regression. The 758952f1a authenticated cancellation stopped its database but recorded leak-reaped. Web logged shutdown at +5,010 ms during boot discovery. Both signal controls reproduced the premature group SIGKILL and a third control detected inherited remote discovery. The controller now honors the already configured 35 s shutdown in addition to 5 s child grace. Other child budgets are unchanged. Unit controls 65/65, real package catalog 8/8, Web typecheck and docs passed. Require another real cancellation before accepting the fix.

- C7 T26–28. Three real cancellation passes after 758952f1a RED. Extract narrow Work and Activity sets, allocate task numbers and counters together and stop sharing the Activity cursor owner with Push. Require a positive second-account subscription before the negative ownership check. Typecheck, focused lint, 28 wrapper controls, docs and requirement validation passed. Real browser replay pending.

- C7 Work pagination RED at c873c7556 (32/33) while package and Studio passed 11/11. Preserve the unique visible page link, URL, current-page and row assertions.

- C4 Portfolio access check denied the previous pending member before projection. Explicit roles, per-project numbering and pinned RAH resolution passed Decisions 17/17, Portfolio 38/38 and specialist assignments 33/33, Web typecheck, requirements, Company Brain and Spaces matrices on Node 24.

- C7 equal ports allowed 7 tests to collect before the guard. Real collection rejects a collision, port 0 and port 65536, distinct values collect 7/7. Wrapper 29/29, Web types and docs green. The Incoming scenario switched to Russian before paging. Run the corrected selector against base-only installation.

- C7 typed board readers, scenario-member and production task allocation pass Web types, 26 wrapper tests, targeted lint and requirement gates. At c4621ed38 locale selection matched 31/31. E2E-UX-03 batch accepted two intents then refused both for retry_context_changed during overlapping catalog setup. Keep this separate from pagination.

- C5 E2E-UX-03 at c4621ed38 accepted two receipts at 1797974809863 and 1797974809889 and then refused both with retry_context_changed as E2E-CAP-05 initialized. The eligible catalog participates in the accepted digest. Provision the same three runner profiles once, coordinate settings mutation with preview, and preserve real product drift guards. Typecheck, targeted lint and requirements pass. C7 0b1be7a9e board group 50/50.

- C7 0b1be7a9e Studio and onboarding match 29/29 first attempts. Narrow selections pass Web types, wrapper 26/26 and requirements. Agent retry integration 18/18 including real drift refusal.

- C7 shared accounts removed from aggregate setup. C5 E2E-UX-03 replay 35/35 on 4bba8cdff including the previously blocked E2E-UIB-15. This single successful group is diagnostic.

- C7 first typecheck found Studio catalog depended on the platformAgents runner field. Use the same seeded platform default directly. Include M22 for disclosure in both browser engines. Account wrapper 26/26 and task-launch selection 19/19 passed at their respective checkpoints.

- C7 T26/T27. Real focused authorization 20/20 at 149d83a58. Inbox/Scratch 20/21 exposed E2E-UIB-17 opening a different project's dialog. The case now uses the same Scratch project for the dialog, repository and refusal. Typecheck also exposed the foreign-run read in AT-12, now an explicit M11a dependency. Web typecheck, focused ESLint (legacy warnings), wrapper and requirements passed. Browser rerun pending.

- C7 T26–27. Delete the unconditional seed and unchecked whole-file cast. Product first send owns the project whose total Run count it checks. Agent mentions and social board use separate installed data. All eleven original browser lists resolved, Web typecheck, focused ESLint, 26 wrapper tests, inventory, requirements and validate:docs:all passed. Earlier member and Scratch cohorts matched their 49 and 21 original cases on two workers. Mixed Product and full execution still required.

- C4/C8/C10. Seven changed event owners passed 40/40, clean sweep, Web typecheck, focused ESLint and requirements passed. Independently on detached 7ea4b170e, 38f2d96f-ad49-4f09-ae71-3f8ae4b77be4 passed 6,002/6,002 remainder cases, 6,348.69 s elapsed and time -l maximum RSS 18,672,877,568 bytes. Concurrent development load excludes a paired performance claim. C7 Chromium/Firefox Product set on 70c60cb80 matched 30/30 original occurrences.

- C4 T13. RED missing fixtureWriteLinks, then 42/42 selector checks and 75/75 Stage A/B controls on Node 24.22.3 and 26.13.1. Inventory counted 4,596 suite writes and 445 helper writes. A shared unnumbered hook stays visible even when another consumer has a matrix link. No inferred sibling requirement. The local socket suite required running outside the filesystem sandbox.

- C4 T15. Same six files, 29/29 on Node 24.22.3, typecheck and both CB and Spaces coverage passed. Five owners use insertActivePrincipal with RETURNING. Four local wrappers and two single-row writes now call addProjectMember. The pinned repository pair remains one statement. IT-ROC-01 in the 17/17 A/B Company file covers grant and credential generation. Graph admission and trusted RAH pins, event ledger and checkpoint recovery, Brain private-source disclosure and Spaces access supply the four verticals. Broader SQL exception review stays in T13/T16.

- C5/C7. Default on 70c60cb80 collected all 421 cases but passed 413. Four mobile cases collided on equal timestamps. Scope both checks to the exact Run row and allocate task numbers atomically. Separate failure in manual admission: 201, 200, 200 then the qualification in a hidden streamed segment. Three serial successors did not run. Browser validation outstanding.

- C5 T17. IT-CBA-05 focused normal passed 1/1 (68 filtered, 238.71 s), typecheck passed, lint exited with warnings in the large owner. The projection retry, yielded launch and activation match the earlier interruption sequence. This time ordinal 24 reached accepted session.prompt at 13,249 ms and the 32-answer path completed. This interleaving alone does not establish a production defect.

- C4 T13. RED empty caller list on the renamed history fixture. GREEN 76/76 Stage controls on both Node lines and all docs validators. All 709 suite-local Run sites now have consumer evidence, including the two E2E owners, admission-gate and judge-throttle. 12/56 support writes have direct import evidence. Keep 43 seed writers and the consensus wrapper separate for transitive review.

- C1/C9 T02/T37/T38. GitHub job metadata, first attempts only. In order 51013149111, 50889339433, 50830484116, successful pnpm setup count/seconds 30/1325, 32/1274, 32/1329. Frozen installs 30/717, 32/716, 32/766. Browser provisioning including OS dependencies 13/333, 14/725, 14/312. These are aggregate step seconds, not additive critical path or download-only costs. A/B Web job wall seconds [1077,4014,1275], [1218,4368,983 failed], [1388 failed,4062,971]. On 51013149111 attempt 1 Intel part 3 failed during pnpm setup. Part 2 failed in isolation on both attempts. Native arm64 cancelled on the first. Preserve the skipped PR-only jobs. No cache, worker or sharding change inferred from incomplete attempts.

- C9 T39. RED missing groups for lint-typecheck-unit. GREEN 76/76 on both Node lines, docs passed. The complete job excludes Docker sampling. Only the aggregate counters enter resources-lint-typecheck-unit-attempt-<attempt>. The original unit and wire reports stay with their validators. Hosted upload proof remains open.

- C7 T30, C8 T34, C9 T38/T39. Absent timing vector failed the diagnostic control. Both Node lines passed 76/76, docs and scoped lint passed. Darwin arm64 Node 24.22.3, 37 successful development pairs, median build 63.045 s, 29 builds longer than Playwright. Full 421-browser pass at ee52c770a took 963 s of Playwright for a 63.105 s build. Studio crosses Supervisor modes. Ask and Artifact use separate invocation, DB and build roots. Do not adopt a previous stamp. Local 2e3bc981d offline frozen install from empty node_modules and populated store took 12.359 s, sampled tree 1,167,072 KiB and zero Docker probes. Browser 89e8a76dd verified 420/421, B3 remains RED.

- C4 T13/T16. All 15 source tuples matched the previous SQL arguments, including the null step and explicit review node overrides. Tracked inventory on Node 24.22.3 and 26.13.1 agrees on 709 suite inserts, 42 support inserts (56 before) and 32/32/34 scheduled job variants. Typecheck, scoped lint and docs passed. Keep runtime browser acceptance separate. This writer is excluded from new admissions.

- T27. In the 421-case run the mobile RU reason changed from awaiting an answer to disabled, moving the composer 16.09375px. The two concurrent scenarios shared the admin conversation. Test-scoped sign-in preserves the original geometry assertion. Typecheck, three concurrent pairs and the 16-file integration with Flow history passed.

- C8. The old matcher counted three source examples in the validator itself and missed the chained IT-EDGE-HBA-01 table. The negative control exposed all three false forms. Both runtimes agree on the corrected owners and 139 indexed case links. validate:docs:all passed. Source discovery and list reports carry no execution credit.

- C9 T39. Both workflow controls failed on missing measurements. Confirm 76/76 Stage and resource tests on both Node versions plus validate:docs:all. Retain the existing cold profiles and all release evidence checks. Hosted receipts remain pending.

- C4, C7 and C8. Freeze the review of 751 Run writers at 2269c446f. On Darwin arm64 under local diagnostic load the two groups at cef87ff1c passed 6/6 and 5/5. Setup, collection, build, execution and cleanup took 9,590/507/106,387/27,044/287 and 6,814/361/67,228/27,724/295 ms. Separate build digests and the real handle check prove replacement refusal. No evidence of compatibility with a shared build, or of hosted resource savings.

- C4 T13/T16 real PostgreSQL on Node 24.22.3. Two graph subjects in a single invocation, same title, different project, task and Run keys. Pre-admission counters [1,1] became [2,2]. Real createTask allocated [2,2] in both arms because the service can repair a stale counter. Preserve production recovery and avoid an extra UPDATE.

- C9 T38/T39. The workflow contract found no runtime preflight groups. Both Node versions now pass all 76 checks including the native profile variants and runtime uploads. Confirmed cross-worktree release after holder death using private temporary lock directories. Hosted Windows, macOS and Linux execution and actual uploads remain open.

- C5 T17. One of 51 failed in the nine-file historical and denial cohort. The first attach inherited a link and correctly failed the production impact guard. The shuffled owner now passes with one migration, independent writable clones, scoped package trees and explicit schedule setup. Typecheck and ESLint passed. Inherited workspace and launch paths separately passed 55/55.

- C7 T26/T28. Settings reported the missing Codex executable and WI-03 received 503 instead of 202. Keep production reconciliation and verify the requested ambient runner before launch. Both shared port settings and browser assertions typecheck. Recheck specialist profiles on distinct assigned ports before closing.

- C5/C7 E2E-ASK-03. The recorded API context reset before receiving headers. The real page now owns the final POST. No transport retry or change to the race or receipt assertions. Typecheck and lint passed. Repetitions remain pending.

- C5 T18. At 838a2894f the C3 prompt capture preceded asynchronous canonical event persistence. Two attempts to use a closed Pool failed the first shard despite all assertions passing. Retain both failed and accepted prompt states, require the exact resumed command and drain before teardown. Typecheck and focused tests passed. Streak, owner and shard requalification remain separate.

- C7 T27. The trace showed the held digest on PATCH after Stop (409) and the original digest again on reload. Keep the production conflict check. One full pair passed 11/11. The next failed in E2E-ROE-06 afterAll with a PostgreSQL deadlock deleting Runs. Fence only the fixture workspaces before cascading, matching operational-disposition.ts, and require revision 6 to 7 in the rearm receipt. Retest both owners and cleanup.

- C5/C7/C9. A colliding browser invocation on port 35873 belonged to the concurrent Knowledge Firefox Web server by ledger PID. Playwright refused it before the suite. Keep the failure and compare two clean operational memberships on 35911/35912, independent of other owners. The first A/B receipt has null module times as required after the Scratch teardown failure. No partial timing triplet or mixed SHA is eligible for balancing.

- C7. First Firefox Product execution matched the 15 original titles. Fourteen passed. SPC-08 attempted a history reload 13 ms after observing the URL transition. Keep the navigation, new document, publication details and bidirectional task links. Require focused and full Firefox repetitions and Chromium verification. Lint and typecheck passed.

- C5 IT-ROE-10 passed with real supervisors in 121949 ms. Web typecheck passed. The local control does not qualify private live execution.

- C4 delegation 2 × 132/132, Web typecheck, lint and requirement inventory. Invalid flow state keeps the actual installed revision and explicitly clears its enabled pointer.

- C5 four Company adverse-order controls passed after moving fixture home substitution behind Testcontainers discovery. Keep prompt acceptance running through projection interruption. Verify the complete shuffled histories separately.

- C9 no cache or worker expansion. APT transfer dominated the 442 s outlier. The existing store cache is configured in twenty setup blocks. A passing pair of development shards does not validate a new shard split.

- C7 rechecked the SPA document load across Firefox and Execution A/B catalog against the pre-change lists. The subsequent independent delivery project migration has its own verification.

- C5 reproduction 12053, one remaining historical dependence in IT-CBS-02. Retain reader revocation, status and cursor binding, hidden project and post-snapshot insert checks. Web typecheck and scoped ESLint passed with existing warnings. Repeat under the final catalog owner.

- C7 all six specialist selections match their independent lists. Focused Firefox cross-project writers pass with two workers at ef2e4a2fb. The isolated Company page witness passed with a closed clone at ef70eb5eb.

- C4 T14/T16 selected cohorts verified in both project orders. Full local and platform-wide regression remains a separate gate.

- C7 · T28. Joined the separate project publication receipts to the original Product and Spaces collections. All 35 outcomes passed on attempt zero. The dedicated volume probe established post-stop absence independently of live-provider access.

- C5 · T18. RED on an outbound ledger row and an envelope from another host. The readiness UPDATE lacked the transaction-local Stage D declaration, replacing the identity error with a database rejection. Use the existing Stage D declaration only for the readiness transaction and retain the permanent-loss fence, trigger and endpoint restrictions. GREEN on both full owners, Web typecheck and focused lint.

- C7 · T27. Work repeated selection on ef2e4a2fb failed twice on projects_pkey. Matched both independent seven-title reports on 74a83c2d2 with the revised ownership, all first-attempt passes.

- C7 T27. M19, scheduler and execution-host contract verified locally at 12dff5e71 without a retry or a global deadline reset.

- C7 T27. At 12dff5e71 three repeats of m13-assignments on two Chromium workers yielded one 500 instead of 200 and one projects_slug_unique conflict. Replace the shared slug deletion with a case-owned project and one transaction. Keep the existing UI and status checks.

## Commit Plan

Ranges include lettered subtasks. C1a is the separate conditional repair checkpoint after measurement. Each checkpoint includes its changed tests, collector mappings and current-state engineering documentation. Review per-domain batches separately when a task repeats. Keep a product repair isolated from fixture refactoring. Revert dependent consumers before their providers. Preserve evidence outside disposable resources.

| Checkpoint | Tasks | Proposed commit |
|---|---|---|
| C1 | T01–T04 | `test(infra): inventory execution owners and capture reproducible baselines` |
| C1a | T04a | `test(execution-host): bind destructive rework to its refreshed preview` if still required |
| C2 | T05–T08a | `test(infra): unify verified invocation cleanup and failure evidence` |
| C3 | T09–T12 | `test(db): qualify isolated template clones in measured pilot suites` |
| C4 | T13–T16 | `test(fixtures): compose typed domain seeds and isolate predecessor writers` |
| C5 | T17–T21 | `test(stability): bind asynchronous checks to observable outcomes` |
| C6 | T22–T25 | `test(integration): separate domain scenarios without multiplying setup` |
| C7 | T26–T30 | `test(e2e): provision selected journeys with owned mutable state` |
| C8 | T31–T34 | `test(coverage): enforce semantic equivalence and collected witnesses` |
| C9 | T35–T39 | `ci: partition verified suites and balance measured execution costs` |
| C10 | T40–T43 | `docs(testing): finalize regression and qualification contracts` before the SHA freeze, then verify that commit without changing it |
