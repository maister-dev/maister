# Direct agent assignment traceability

This matrix maps the 66 requirements in [ADR-255](../decisions/adr-255.md), [ADR-256](../decisions/adr-256.md) and [ADR-257](../decisions/adr-257.md) to [Direct task assignment](direct-task-assignment.md) (`DTA-01..12`, `EDGE-DTA-01..04`), [Direct agent continuation](direct-agent-continuation.md) (`DAC-01..12`, `EDGE-DAC-01..03`), [Direct agent routing and automatic launch](direct-agent-routing-automation.md) (`DAR-01..10`, `EDGE-DAR-01..03`), [Direct agent configuration, results, and delivery](direct-agent-config-delivery.md) (`DAD-01..12`, `EDGE-DAD-01..03`), and [Cross-run branch continuation](cross-run-branch-continuation.md) (`XRB-01..05`, `EDGE-XRB-01..02`). Every row identifies its primary test. Marking a row `Implemented` requires all enforcing tasks checked in [the implementation plan](../../.ai-factory/plans/feature-direct-task-assignment-to-project-agents.md) and the cited test ID resolving at its declared boundary (enforced by `pnpm validate:direct-agent-assignment-coverage`).

> **Qualification.** Each `Implemented` row identifies code and an executable scenario. The coverage validator checks the mapping. Release qualification separately requires results for the revision under review from the applicable type, lint, build, contract, unit, PostgreSQL and browser suites. Hosted CI and live adapter and provider checks require their own evidence. A local browser run with a controlled supervisor exercises application behavior only up to that boundary. For `EDGE-DAD-01`, the fail-closed runtime/UI refusal gate, diagnostics/cache reader, and `guardrail-hooks` enforcement seam are **Implemented**, while the live `adapter-smoke` `nativeSubagentProhibition` evidence producer is **Designed** (so `nativeSubagentPolicy = "forbidden"` stays fail-closed until that producer is implemented).

### Reading the evidence

| Boundary | What a passing check establishes |
| --- | --- |
| Mapping | A named scenario exists for the requirement. This check does not run it. |
| Component | The request builder or rendered control handles the supplied state. |
| Integration | The named database, Git or execution-host test checks the persisted outcome at that boundary. For example, `IT-DAD-08` follows an admitted primary through automatic publication. |
| Browser | The named journey checks the visible action and its resulting application state. `E2E-DAC-10` checks the selected feedback and confirmation on the return request. |
| Runtime | A claim about a specific live adapter, host deployment or provider needs a separate run against that environment. |

The browser journeys follow the accepted intent to its bound Run. `E2E-DTA-08` distinguishes a helper from the primary attempt even when the same attachment performs both. `E2E-DAC-12` checks the approved private lesson on the later assigned task. `E2E-XRB-05` verifies that the successor returned by the correction request updates the original PR. Addressed publication and placement are additionally exercised with PostgreSQL and the supervisor.

| ID | Contract and journeys | Enforcing tasks | Primary tests | Status |
| --- | --- | --- | --- | --- |
| DTA-01 | [Writer fence, exclusive target FKs, primary witness & attempt uniqueness](direct-task-assignment.md#expectations) · A1 A2 A11 | T02 | `IT-DTA-01` | Implemented |
| DTA-02 | [Shared attachment eligibility, link revision & detach impact](direct-task-assignment.md#expectations) · A1 | T03 | `IT-DTA-02` | Implemented |
| DTA-03 | [Atomic task target create/patch/clear/reassign & activity](direct-task-assignment.md#expectations) · A2 | T04 | `IT-DTA-03` | Implemented |
| DTA-04 | [Authorized Web, external REST & MCP assignment, exact scopes & replay](direct-task-assignment.md#expectations) · A2 | T05 | `IT-DTA-04` | Implemented |
| DTA-05 | [Frozen assigned launch, attachment digest & isolation parity](direct-task-assignment.md#expectations) · A2 | T06 | `IT-DTA-05` | Implemented |
| DTA-06 | [Authoritative primary binding, helper isolation and question ownership](direct-task-assignment.md#expectations) · A2 A7 | T07 | `IT-DTA-06` | Implemented |
| DTA-07 | [Shared primary selector, Flow-only graph recovery & retry authority](direct-task-assignment.md#expectations) · A2 A7 A11 | T09 | `IT-DTA-07` | Implemented |
| DTA-08 | [Assignment picker, launch confirmation, primary history & board/work UI](direct-task-assignment.md#expectations) · A1 A2 A7 | T11 | `E2E-DTA-08` | Implemented |
| DTA-09 | [Scoped attention SSE wake on target and link edits](direct-task-assignment.md#expectations) · A1 A2 | T12 | `IT-DTA-09` | Implemented |
| DTA-10 | [Per-attachment concurrency cap without preemption & legacy counting](direct-task-assignment.md#expectations) · A5 | T13 | `IT-DTA-10` | Implemented |
| DTA-11 | [Single-debit capacity accounting across preparing, Pending, Running & triggers](direct-task-assignment.md#expectations) · A5 | T14 | `IT-DTA-11` | Implemented |
| DTA-12 | [Fair peer/resume scheduling, pre-limit filtering & savepoint host recheck](direct-task-assignment.md#expectations) · A5 | T15 | `IT-DTA-12` | Implemented |
| EDGE-DTA-01 | [Viewer/revoked disclosure & historical/workspace-free read consistency](direct-task-assignment.md#edge-cases) · A7 A11 | T09a | `IT-EDGE-DTA-01` | Implemented |
| EDGE-DTA-02 | [Blocked queue recovery without cross-pool starvation or poison livelock](direct-task-assignment.md#edge-cases) · A5 | T16 | `IT-EDGE-DTA-02` | Implemented |
| EDGE-DTA-03 | [v3-only write refusal, role forgery & concurrent assigned agent ban](direct-task-assignment.md#edge-cases) · A11 | T02 | `IT-EDGE-DTA-03` | Implemented |
| EDGE-DTA-04 | [Reopen vs competing reservation race & reopened Review exclusion](direct-task-assignment.md#edge-cases) · A11 | T09 | `IT-EDGE-DTA-04` | Implemented |
| DAC-01 | [Versioned assigned human-asks, bounded instruction & scoped isolation](direct-agent-continuation.md#expectations) · A6 | T17 | `IT-DAC-01` | Implemented |
| DAC-02 | [Atomic single-reservation predecessor-to-successor handoff & turn uniqueness](direct-agent-continuation.md#expectations) · A6 A8 | T18a | `IT-DAC-02` | Implemented |
| DAC-03 | [Confirmed host checkpoint, token revocation & parked owner protection](direct-agent-continuation.md#expectations) · A6 | T18 | `IT-DAC-03` | Implemented |
| DAC-04 | [Single audited delivery per disposition, media guards & no double-summon](direct-agent-continuation.md#expectations) · A6 | T19 | `IT-DAC-04` | Implemented |
| DAC-05 | [Exact writable-session resume preserving dirty tree, commits & slot reacquire](direct-agent-continuation.md#expectations) · A6 | T20 | `IT-DAC-05` | Implemented |
| DAC-06 | [Actionable Inbox, Run & Task UI for blocked and recoverable answers](direct-agent-continuation.md#expectations) · A6 | T21 | `E2E-DAC-06` | Implemented |
| DAC-07 | [Authorized return-preview binding feedback, source head & config fingerprint](direct-agent-continuation.md#expectations) · A8 | T40 | `IT-DAC-07` | Implemented |
| DAC-08 | [Atomic reviewed successor creation on return & completed-task reopening](direct-agent-continuation.md#expectations) · A8 | T41 | `IT-DAC-08` | Implemented |
| DAC-09 | [Isolated reconstruction of preserved work & cycle-safe source disclosure](direct-agent-continuation.md#expectations) · A8 | T42 | `IT-DAC-09` | Implemented |
| DAC-10 | [Return-for-corrections UI, linked attempt history & helper trigger guard](direct-agent-continuation.md#expectations) · A8 | T43 | `E2E-DAC-10` | Implemented |
| DAC-11 | [Verified correction protocol, vault CAS retrieval & complex developer stem](direct-agent-continuation.md#expectations) · A9 | T48 | `IT-DAC-11` | Implemented |
| DAC-12 | [Connected team learning journey consulting approved note on later task](direct-agent-continuation.md#expectations) · A9 | T52 | `E2E-DAC-12` | Implemented |
| EDGE-DAC-01 | [Settlement rollback preserves predecessor owner with zero orphan successor](direct-agent-continuation.md#edge-cases) · A6 A8 | T18a | `IT-EDGE-DAC-01` | Implemented |
| EDGE-DAC-02 | [record_only answer suppresses unrelated wakes, C3 & directed triggers](direct-agent-continuation.md#edge-cases) · A6 | T19 | `IT-EDGE-DAC-02` | Implemented |
| EDGE-DAC-03 | [Missing/altered worktree or unsupported adapter keeps checkpoint recoverable](direct-agent-continuation.md#edge-cases) · A6 | T20 | `IT-EDGE-DAC-03` | Implemented |
| DAR-01 | [Strict bounded route_when grammar, engine floor & Studio round-trip](direct-agent-routing-automation.md#expectations) · A3 A10 | T22 | `E2E-DAR-01` | Implemented |
| DAR-02 | [Scoped task-targets catalog & task_target_list qualifier verification](direct-agent-routing-automation.md#expectations) · A3 A10 | T23 | `IT-DAR-02` | Implemented |
| DAR-03 | [Verified qualification routing publication, one-use consent & immutability](direct-agent-routing-automation.md#expectations) · A3 A10 | T24 | `IT-DAR-03` | Implemented |
| DAR-04 | [Consistent REST, stdio/HTTP MCP & UI proposed vs applied target views](direct-agent-routing-automation.md#expectations) · A3 | T25 | `IT-DAR-04` | Implemented |
| DAR-05 | [Core package triager qualification & previous operational pin parity](direct-agent-routing-automation.md#expectations) · A3 A10 | T26 | `IT-DAR-05` | Implemented |
| DAR-06 | [Joint project, link, assessment & intent gate for automatic agent work](direct-agent-routing-automation.md#expectations) · A4 | T27 | `IT-DAR-06` | Implemented |
| DAR-07 | [Qualified automatic agent admission across all roots with versioned key](direct-agent-routing-automation.md#expectations) · A4 | T28 | `IT-DAR-07` | Implemented |
| DAR-08 | [Pool-scoped C2 accounting, shared maxInFlightAuto & production edgeDrain](direct-agent-routing-automation.md#expectations) · A4 A5 | T29 | `IT-DAR-08` | Implemented |
| DAR-09 | [Actionable manual, automatic, paused, stale & capacity blocker UI](direct-agent-routing-automation.md#expectations) · A4 | T30 | `E2E-DAR-09` | Implemented |
| DAR-10 | [Reference team package docs & dual-stem simple-vs-complex routing variants](direct-agent-routing-automation.md#expectations) · A10 | T50 | `IT-DAR-10` | Implemented |
| EDGE-DAR-01 | [Ordinary agent holding tasks:triage denied task-targets without qualifier run](direct-agent-routing-automation.md#edge-cases) · A3 | T23 | `IT-EDGE-DAR-01` | Implemented |
| EDGE-DAR-02 | [Spent one-use reassignment consent cannot rearm or override explicit choice](direct-agent-routing-automation.md#edge-cases) · A3 | T24 | `IT-EDGE-DAR-02` | Implemented |
| EDGE-DAR-03 | [Delayed C2 cleanup cannot clear replacement claim for same task](direct-agent-routing-automation.md#edge-cases) · A4 A5 | T29 | `IT-EDGE-DAR-03` | Implemented |
| DAD-01 | [Versioned standalone agent_task result contract & atomic finalization](direct-agent-config-delivery.md#expectations) · A2 A7 | T08 | `IT-DAD-01` | Implemented |
| DAD-02 | [Reviewed Git/merge completion evidence & primary-only resolvesTask guard](direct-agent-config-delivery.md#expectations) · A2 A7 | T10 | `IT-DAD-02` | Implemented |
| DAD-03 | [Unified effective profile projection & extended taskAgentAttachmentDigest](direct-agent-config-delivery.md#expectations) · A1 A2 | T31 | `IT-DAD-03` | Implemented |
| DAD-04 | [Sparse pinned skill selection from trusted catalog imports & drift refusal](direct-agent-config-delivery.md#expectations) · A1 | T32 | `IT-DAD-04` | Implemented |
| DAD-05 | [Authorized-only skill materialization to isolated host session homes](direct-agent-config-delivery.md#expectations) · A1 | T33 | `IT-DAD-05` | Implemented |
| DAD-06 | [Restricted MCP/tool authority allowlist & enforcement profile propagation](direct-agent-config-delivery.md#expectations) · A1 | T34 | `IT-DAD-06` | Implemented |
| DAD-07 | [Layered delivery defaults vs mandatory restrictions & explicit target origin](direct-agent-config-delivery.md#expectations) · A7 | T36 | `IT-DAD-07` | Implemented |
| DAD-08 | [Effect-time reauthorization of automated publication & graph-lane isolation](direct-agent-config-delivery.md#expectations) · A7 | T37 | `IT-DAD-08` | Implemented |
| DAD-09 | [Frozen non-code delivery obligation & exact-revision human acceptance](direct-agent-config-delivery.md#expectations) · A7 | T38 | `IT-DAD-09` | Implemented |
| DAD-10 | [Contextual code vs retained non-code review actions across Web, REST & MCP](direct-agent-config-delivery.md#expectations) · A7 | T39 | `E2E-DAD-10` | Implemented |
| DAD-11 | [Bounded installation-neutral team roles without site-specific leakage](direct-agent-config-delivery.md#expectations) · A7 A9 | T49 | `IT-DAD-11` | Implemented |
| DAD-12 | [Clean-byte package install, untrusted refusal & pin-upgrade digest proof](direct-agent-config-delivery.md#expectations) · A1 A9 A10 | T51 | `IT-DAD-12` | Implemented |
| EDGE-DAD-01 | [Unproven native-subagent prohibition fail-closed gate & disclosure (live `adapter-smoke` producer Designed)](direct-agent-config-delivery.md#edge-cases) · A1 | T35 | `IT-EDGE-DAD-01` | Implemented |
| EDGE-DAD-02 | [Revoked publication authority or switch_to_manual halts auto-publication](direct-agent-config-delivery.md#edge-cases) · A7 | T37 | `IT-EDGE-DAD-02` | Implemented |
| EDGE-DAD-03 | [Changed, partial, withdrawn or inaccessible non-code result rejected](direct-agent-config-delivery.md#edge-cases) · A7 | T38 | `IT-EDGE-DAD-03` | Implemented |
| XRB-01 | [Four-way ref separation in immutable cross-Run successor witness](cross-run-branch-continuation.md#expectations) · A8 | T44 | `IT-XRB-01` | Implemented |
| XRB-02 | [Optional retained-workspace update negotiation across all transports](cross-run-branch-continuation.md#expectations) · A8 | T45a | `IT-XRB-02` | Implemented |
| XRB-03 | [Promotion attempt & branchDelivery receipt bound to verified prior head](cross-run-branch-continuation.md#expectations) · A8 | T45 | `IT-XRB-03` | Implemented |
| XRB-04 | [Update-existing-only branch push with exact lease & PR verification](cross-run-branch-continuation.md#expectations) · A8 | T46 | `IT-XRB-04` | Implemented |
| XRB-05 | [Manual confirmation, PR inspection & conflict recovery UI/API](cross-run-branch-continuation.md#expectations) · A8 | T47 | `E2E-XRB-05` | Implemented |
| EDGE-XRB-01 | [Host lacking update capability refused pre-admission with empty ledger](cross-run-branch-continuation.md#edge-cases) · A8 | T45a | `IT-EDGE-XRB-01` | Implemented |
| EDGE-XRB-02 | [Lost push reply & competing remote head reconciled without rewrite](cross-run-branch-continuation.md#edge-cases) · A8 | T46 | `IT-EDGE-XRB-02` | Implemented |
