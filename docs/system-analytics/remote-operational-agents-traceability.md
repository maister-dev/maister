# Remote operational agents traceability

**Partially implemented ([ADR-251](../decisions/adr-251.md) — 54 of 56 rows `Implemented`; `ROC-10` and `EDGE-ROC-06` remain `Planned` pending physical multi-machine / live-provider `QL-*` qualification).** This matrix tracks all 56 remote operational agent requirements (`ROI-01..12` + `EDGE-ROI-01..08`, `ROE-01..12` + `EDGE-ROE-01..08`, `ROC-01..10` + `EDGE-ROC-01..06`) against the [implementation plan](../../.ai-factory/plans/codex-remote-operational-agents-rpe.md) and their deduplicated primary test IDs. A `Planned` row names the test its owning task will introduce; promotion to `Implemented` requires every cited primary test ID to resolve in the suite, pass at its authoritative boundary, and clear the owning phase review gate.

| ID | Contract | Enforcing tasks | Primary tests | Status |
| --- | --- | --- | --- | --- |
| ROI-01 | [Shared DB-Free Integrity Core](remote-operational-integrity.md#expectations) | T05 | UT-ROI-01 | Implemented |
| ROI-02 | [Canonical Locks, Git Hardening & Partial-Prepare Rollback](remote-operational-integrity.md#expectations) | T06 | IT-ROI-02 | Implemented |
| ROI-03 | [Supervisor SQLite v30 Private Snapshot Store](remote-operational-integrity.md#expectations) | T07 | IT-ROI-03 | Implemented |
| ROI-04 | [Negotiated Integrity Op, Capabilities Opt-In & 3-Way Parity](remote-operational-integrity.md#expectations) | T08 | CT-ROI-04 | Implemented |
| ROI-05 | [Supervisor Integrity Capture & Advance Endpoints](remote-operational-integrity.md#expectations) | T09 | IT-ROI-05 | Implemented |
| ROI-06 | [Read-Only Verify & Split Quiescence Model](remote-operational-integrity.md#expectations) | T09 | IT-ROI-06 | Implemented |
| ROI-07 | [Idempotency, Epoch Fencing, Gen CAS & Sibling-Ref Isolation](remote-operational-integrity.md#expectations) | T09 | IT-ROI-07 | Implemented |
| ROI-08 | [Migration OA (0541), V3 Baseline & Fresh Per-Scan Limits](remote-operational-integrity.md#expectations) | T10 | IT-ROI-08 | Implemented |
| ROI-09 | [3-Transport Integrity Delivery & Slow Scan Reconciliation](remote-operational-integrity.md#expectations) | T11 | IT-ROI-09 | Implemented |
| ROI-10 | [Canonical Observation Projection & Post-Commit Blob ACK](remote-operational-integrity.md#expectations) | T12 | IT-ROI-10 | Implemented |
| ROI-11 | [Migration OD (0542), Diagnostic Archive & Runtime Dir Disposal](remote-operational-integrity.md#expectations) | T17 | IT-ROI-11 | Implemented |
| ROI-12 | [Exclusive Operational Worktree Branch & No-Promotion Fence](remote-operational-integrity.md#expectations) | T27 | IT-ROI-12 | Implemented |
| EDGE-ROI-01 | [Physical Fence, insteadOf & Rollback Edge Cases](remote-operational-integrity.md#edge-cases) | T06 | IT-EDGE-ROI-01 | Implemented |
| EDGE-ROI-02 | [Private Store Crash, Corruption & Legacy Pilot Guard](remote-operational-integrity.md#edge-cases) | T07 | IT-EDGE-ROI-02 | Implemented |
| EDGE-ROI-03 | [OA SQL Immutability, Writer GUC & Populated Upgrade](remote-operational-integrity.md#edge-cases) | T10, T39 | IT-EDGE-ROI-03 | Implemented |
| EDGE-ROI-04 | [Slow Scan Timeout, Dropped Reply & Lease Rotation](remote-operational-integrity.md#edge-cases) | T11 | IT-EDGE-ROI-04 | Implemented |
| EDGE-ROI-05 | [Outbox Replay, Forged Receipts & Restart Recovery](remote-operational-integrity.md#edge-cases) | T12, T38 | IT-EDGE-ROI-05 | Implemented |
| EDGE-ROI-06 | [Diagnostic Limits, Lagging Projection & Failed-Prepare Disposal](remote-operational-integrity.md#edge-cases) | T17 | IT-EDGE-ROI-06 | Implemented |
| EDGE-ROI-07 | [Preexisting Branch, Mutated Ref & Publication Refusal](remote-operational-integrity.md#edge-cases) | T27 | IT-EDGE-ROI-07 | Implemented |
| EDGE-ROI-08 | [Context Repository Tampering & Sibling Cache Pruning](remote-operational-integrity.md#edge-cases) | T28 | IT-EDGE-ROI-08 | Implemented |
| ROE-01 | [Operational Demand, Placement & Workspace-None Git Decoupling](remote-operational-execution.md#expectations) | T13, T29 | IT-ROE-01 | Implemented |
| ROE-02 | [Atomic Pending Reservation, Ready SQL & Launch Worker Wake](remote-operational-execution.md#expectations) | T14 | IT-ROE-02 | Implemented |
| ROE-03 | [Pending Stage Chaining, Failure Settlement & Addressed Stop](remote-operational-execution.md#expectations) | T15 | IT-ROE-03 | Implemented |
| ROE-04 | [Host-Owned Dispatch, Pre-Create/Prompt Verify & Scoped Facade](remote-operational-execution.md#expectations) | T16, T20 | IT-ROE-04 | Implemented |
| ROE-05 | [Atomic Terminal Settlement & Remote Retained Disposition](remote-operational-execution.md#expectations) | T18, T20 | IT-ROE-05 | Implemented |
| ROE-06 | [Localized EN/RU Operational UX, SSE Replay & Redaction](remote-operational-execution.md#expectations) | T19, T40, T41 | E2E-ROE-06 | Implemented |
| ROE-07 | [Post-Placement Task Target Resolution & Worktree-Only Ref Evidence](remote-operational-execution.md#expectations) | T21 | IT-ROE-07 | Implemented |
| ROE-08 | [Pinned Read-Only Checkout Triager Launch & Event Triggers](remote-operational-execution.md#expectations) | T22 | IT-ROE-08 | Implemented |
| ROE-09 | [Session-Resume Gate, Ask Human Checkpoint & Ask v2 Media](remote-operational-execution.md#expectations) | T23 | IT-ROE-09 | Implemented |
| ROE-10 | [Same-Host C3 Resume, Host Capacity & Replacement Retries](remote-operational-execution.md#expectations) | T24, T30 | IT-ROE-10 | Implemented |
| ROE-11 | [Atomic Qualification Publication & Downstream Flow Placement](remote-operational-execution.md#expectations) | T25, T26 | IT-ROE-11 | Implemented |
| ROE-12 | [Context Repos, Derived Refs, Origins & GitHub Intake Dedup](remote-operational-execution.md#expectations) | T28, T31 | IT-ROE-12 | Implemented |
| EDGE-ROE-01 | [Unauthorized, Incompatible & Missing-Wrapper Refusals](remote-operational-execution.md#edge-cases) | T13, T22, T31 | IT-EDGE-ROE-01 | Implemented |
| EDGE-ROE-02 | [Capacity Slot Race & Pre-Prepare Drain/Revocation](remote-operational-execution.md#edge-cases) | T14 | IT-EDGE-ROE-02 | Implemented |
| EDGE-ROE-03 | [Mid-Prep Stop Fencing & Cleanup-Only Late Receipts](remote-operational-execution.md#edge-cases) | T15 | IT-EDGE-ROE-03 | Implemented |
| EDGE-ROE-04 | [Pre-Dispatch Revocation, Skill Refusal & Post-Effect Retry Guard](remote-operational-execution.md#edge-cases) | T16, T30 | IT-EDGE-ROE-04 | Implemented |
| EDGE-ROE-05 | [Indeterminate Without Quarantine & Independent Cleanup Recovery](remote-operational-execution.md#edge-cases) | T18 | IT-EDGE-ROE-05 | Implemented |
| EDGE-ROE-06 | [Source Drift, Human Assessment Precedence & Core v1.3 Isolation](remote-operational-execution.md#edge-cases) | T21, T25, T26 | IT-EDGE-ROE-06 | Implemented |
| EDGE-ROE-07 | [Pending-Smoke Refusal, Retirement Block & Permission Separation](remote-operational-execution.md#edge-cases) | T23 | IT-EDGE-ROE-07 | Implemented |
| EDGE-ROE-08 | [Same-Host Pin Under Outage, 240s Scans & Mixed Versions](remote-operational-execution.md#edge-cases) | T24, T38 | IT-EDGE-ROE-08 | Implemented |
| ROC-01 | [Company hosts:manage & Migration OC (0543) Governance Tables](remote-operational-company.md#expectations) | T32 | IT-ROC-01 | Implemented |
| ROC-02 | [Nullable workspaces.project_id, company_id XOR & Company SQL Guards](remote-operational-company.md#expectations) | T32 | IT-ROC-02 | Implemented |
| ROC-03 | [Company Host Grant, Offer & Preference Admin Routes](remote-operational-company.md#expectations) | T32 | IT-ROC-03 | Implemented |
| ROC-04 | [SQLite v31 Company Bindings & Projectless workspaceProtocol](remote-operational-company.md#expectations) | T33 | IT-ROC-04 | Implemented |
| ROC-05 | [Company Placement, Ledger Enforcement & 19 Narrowed TS Consumers](remote-operational-company.md#expectations) | T33 | IT-ROC-05 | Implemented |
| ROC-06 | [Remote Company Specialist Launch, Intake & Token Grants](remote-operational-company.md#expectations) | T34 | IT-ROC-06 | Implemented |
| ROC-07 | [Remote Company Coordinator Flows in runner-graph.ts](remote-operational-company.md#expectations) | T35 | IT-ROC-07 | Implemented |
| ROC-08 | [Direct Stand-Connector Routing Separation](remote-operational-company.md#expectations) | T36 | IT-ROC-08 | Implemented |
| ROC-09 | [Company Flow Pool Wake, Ask v2 Media & Company Disposal](remote-operational-company.md#expectations) | T36 | IT-ROC-09 | Implemented |
| ROC-10 | [Stand-Operations Qualification, CI Lanes & Multi-Machine Sign-Off](remote-operational-company.md#expectations) | T37, T42, T43, T44, T45 | IT-ROC-10, E2E-ROC-10, QL-ROC-10 | Planned |
| EDGE-ROC-01 | [Project-Only Grant Denial, Missing Offer & OC SQL Constraints](remote-operational-company.md#edge-cases) | T32, T39 | IT-EDGE-ROC-01 | Implemented |
| EDGE-ROC-02 | [Projectless Capability Refusal, Cross-Company Denial & v31 Upgrade](remote-operational-company.md#edge-cases) | T33, T39 | IT-EDGE-ROC-02 | Implemented |
| EDGE-ROC-03 | [Zero localHost/Web-FS, Cancellation Guard & Replacement Fencing](remote-operational-company.md#edge-cases) | T34, T35 | IT-EDGE-ROC-03 | Implemented |
| EDGE-ROC-04 | [Unavailable Stand Connector Pre-Prepare Refusal](remote-operational-company.md#edge-cases) | T36 | IT-EDGE-ROC-04 | Implemented |
| EDGE-ROC-05 | [Cross-Company Media Denial, Diagnostic Pack & workspace-gc Exclusion](remote-operational-company.md#edge-cases) | T36 | IT-EDGE-ROC-05 | Implemented |
| EDGE-ROC-06 | [Company Grant Revocation & Physical Multi-Machine Negative Controls](remote-operational-company.md#edge-cases) | T37, T44, T45 | IT-EDGE-ROC-06, QL-EDGE-ROC-06 | Planned |
