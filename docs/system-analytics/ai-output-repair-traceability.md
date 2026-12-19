# AI output repair traceability

**Implemented locally (44/47 requirements `Implemented`; 3/47 `Planned` awaiting live/external `QL-*` qualification in [`.ai-factory/qa/ai-output-repair-qualification.md`](../../.ai-factory/qa/ai-output-repair-qualification.md)).** Bidirectional coverage matrix for [ADR-247](../decisions/adr-247.md) covering [AI output repair](ai-output-repair.md) (`AOR-01..11`, `EDGE-AOR-01..06`), [AI output verification](ai-output-verification.md) (`AOV-01..09`, `EDGE-AOV-01..06`), and [Rework session selection](rework-session-selection.md) (`RWS-01..09`, `EDGE-RWS-01..06`). A `Planned` row names the primary test its owning phase implements. Promotion to `Implemented` requires every cited test ID to appear in a real `describe`/`it`/`test` title (verified by `pnpm validate:ai-output-repair-coverage`) and pass at its declared boundary. See the [journey ledger](../../.ai-factory/plans/ai_output_repair_plan.md#journey-ledger).

| ID | Contract and journeys | Enforcing tasks | Primary tests | Status |
| --- | --- | --- | --- | --- |
| AOR-01 | [Opt-In DSL, 3.18.0 Floor & Compile Rules](ai-output-repair.md#expectations) · J04 J06 (S13, S16) | T05 | UT-AOR-01 | Implemented |
| AOR-02 | [Migration 0526 Constraints & Upgrade Proof](ai-output-repair.md#expectations) · J08 | T04 | IT-AOR-02 | Implemented |
| AOR-03 | [Post-Action Session Continuity & Degraded Policy](ai-output-repair.md#expectations) · J06 J07 (S17, S21) | T06, T08 | IT-AOR-03 | Implemented |
| AOR-04 | [Multi-Issue Collector, Classifier & Routing](ai-output-repair.md#expectations) · J01 (S11, S12) | T09 | UT-AOR-04 | Implemented |
| AOR-05 | [Redacted Prompt Builder & commentsVar Dedup](ai-output-repair.md#expectations) · J06 (S23) | T10, T11 | UT-AOR-05, IT-AOR-05 | Implemented |
| AOR-06 | [authorizeOutputRepair CAS & Incarnation Invariant](ai-output-repair.md#expectations) · J08 | T12 | IT-AOR-06 | Implemented |
| AOR-07 | [Same-Attempt Tier 1 Live Reuse & Tier 2 Resume](ai-output-repair.md#expectations) · J01 J09 (S01, S02, S03) | T13, T16, T29 | IT-AOR-07, QL-AOR-07 | Planned |
| AOR-08 | [Pre-Gate Validation Order & Exhaustion Routing](ai-output-repair.md#expectations) · J04 J05 (S14, S15) | T14, T16 | IT-AOR-08 | Implemented |
| AOR-09 | [Read-Only No-Op & Explicit output.changes](ai-output-repair.md#expectations) · J03 (S09, S10) | T05, T15, T16 | IT-AOR-09 | Implemented |
| AOR-10 | [Execution Accounting & Canonical Repair SSE](ai-output-repair.md#expectations) · J10 (S30) | T15, T16 | IT-AOR-10 | Implemented |
| AOR-11 | [Single Downstream Execution & Publication](ai-output-repair.md#expectations) · J08 (S29) | T14, T16 | IT-AOR-11 | Implemented |
| EDGE-AOR-01 | [Edge cases](ai-output-repair.md#edge-cases) · J04 J06 (S13) | T07, T08 | IT-EDGE-AOR-01 | Implemented |
| EDGE-AOR-02 | [Edge cases](ai-output-repair.md#edge-cases) · J08 (S24) | T12, T16 | IT-EDGE-AOR-02 | Implemented |
| EDGE-AOR-03 | [Edge cases](ai-output-repair.md#edge-cases) · J05 (S19) | T12, T13, T16 | IT-EDGE-AOR-03 | Implemented |
| EDGE-AOR-04 | [Edge cases](ai-output-repair.md#edge-cases) · J08 (S24) | T13, T15, T16 | IT-EDGE-AOR-04 | Implemented |
| EDGE-AOR-05 | [Edge cases](ai-output-repair.md#edge-cases) · J07 (S22) | T14, T16 | IT-EDGE-AOR-05 | Implemented |
| EDGE-AOR-06 | [Edge cases](ai-output-repair.md#edge-cases) · J08 (S27, S28) | T12, T15, T16 | IT-EDGE-AOR-06 | Implemented |
| AOV-01 | [Operation Catalog & Capability Negotiation](ai-output-verification.md#expectations) · J09 | T17 | UT-AOV-01 | Implemented |
| AOV-02 | [Supervisor Confined Reader & Receipt Authority](ai-output-verification.md#expectations) · J09 | T18 | IT-AOV-02 | Implemented |
| AOV-03 | [Pinned Rehydration & Zero Web FS Across L/D/W/H](ai-output-verification.md#expectations) · J09 (S25) | T20, T21, T29 | IT-AOV-03, QL-AOV-03 | Planned |
| AOV-04 | [Multi-File & Combined Structured+File Repair](ai-output-verification.md#expectations) · J02 (S04, S05, S06) | T21 | IT-AOV-04 | Implemented |
| AOV-05 | [Baseline Capture & SHA-256 Freshness](ai-output-verification.md#expectations) · J02 (S08) | T18, T20, T21 | IT-AOV-05 | Implemented |
| AOV-06 | [Empty, Binary, Multi-Window & Required Sections](ai-output-verification.md#expectations) · J02 J09 (S25) | T18, T21 | IT-AOV-06 | Implemented |
| AOV-07 | [plan_review report_all Revision & Ordinal Sealing](ai-output-verification.md#expectations) · J02 | T19 | IT-AOV-07 | Implemented |
| AOV-08 | [Staged Candidates & Atomic recordFiles Promotion](ai-output-verification.md#expectations) · J02 J08 | T21 | IT-AOV-08 | Implemented |
| AOV-09 | [Lifted AI produces.path, visual_evidence & T12 Compat](ai-output-verification.md#expectations) · J02 J06 | T20, T21 | IT-AOV-09 | Implemented |
| EDGE-AOV-01 | [Edge cases](ai-output-verification.md#edge-cases) · J02 (S07) | T21 | IT-EDGE-AOV-01 | Implemented |
| EDGE-AOV-02 | [Edge cases](ai-output-verification.md#edge-cases) · J04 J09 (S26) | T18, T21, T29 | IT-EDGE-AOV-02, QL-EDGE-AOV-02 | Planned |
| EDGE-AOV-03 | [Edge cases](ai-output-verification.md#edge-cases) · J04 | T18 | IT-EDGE-AOV-03 | Implemented |
| EDGE-AOV-04 | [Edge cases](ai-output-verification.md#edge-cases) · J08 J09 (S27) | T18, T21 | IT-EDGE-AOV-04 | Implemented |
| EDGE-AOV-05 | [Edge cases](ai-output-verification.md#edge-cases) · J04 | T05, T20 | UT-EDGE-AOV-05 | Implemented |
| EDGE-AOV-06 | [Edge cases](ai-output-verification.md#edge-cases) · J04 | T09, T18 | IT-EDGE-AOV-06 | Implemented |
| RWS-01 | [Precedence, Override Lock & keep Default](rework-session-selection.md#expectations) · J07 (S17, S18) | T22, T23 | IT-RWS-01 | Implemented |
| RWS-02 | [Eligibility Resolver & POST Preview Fingerprint](rework-session-selection.md#expectations) · J07 | T22 | IT-RWS-02 | Implemented |
| RWS-03 | [sessionPolicy Across Web/Ext/MCP/Librarian](rework-session-selection.md#expectations) · J07 (S18) | T23 | IT-RWS-03 | Implemented |
| RWS-04 | [Full Rework fresh-attempt & Context Isolation](rework-session-selection.md#expectations) · J07 (S19) | T23 | IT-RWS-04 | Implemented |
| RWS-05 | [Rewind Session Defaults & 3.18.0 Compat](rework-session-selection.md#expectations) · J07 (S19) | T22, T23 | IT-RWS-05 | Implemented |
| RWS-06 | [Human Gate Pickers & Confirmation Dialog](rework-session-selection.md#expectations) · J07 J10 (S18, S19) | T24, T27 | UT-RWS-06, E2E-RWS-06 | Implemented |
| RWS-07 | [Run UI Repair Visibility & Zero Polling](rework-session-selection.md#expectations) · J10 | T25 | UT-RWS-07 | Implemented |
| RWS-08 | [Flow Studio Sparse YAML, EN/RU & a11y](rework-session-selection.md#expectations) · J10 | T26 | UT-RWS-08 | Implemented |
| RWS-09 | [49-Flow Plugin Backward Compatibility](rework-session-selection.md#expectations) · J06 (S16) | T05, T23, T27 | IT-RWS-09 | Implemented |
| EDGE-RWS-01 | [Edge cases](rework-session-selection.md#edge-cases) · J07 (S20) | T22, T23 | IT-EDGE-RWS-01 | Implemented |
| EDGE-RWS-02 | [Edge cases](rework-session-selection.md#edge-cases) · J07 (S21, S22) | T22, T23 | IT-EDGE-RWS-02 | Implemented |
| EDGE-RWS-03 | [Edge cases](rework-session-selection.md#edge-cases) · J07 (S19) | T22, T23 | IT-EDGE-RWS-03 | Implemented |
| EDGE-RWS-04 | [Edge cases](rework-session-selection.md#edge-cases) · J07 | T23 | IT-EDGE-RWS-04 | Implemented |
| EDGE-RWS-05 | [Edge cases](rework-session-selection.md#edge-cases) · J07 | T22, T23 | IT-EDGE-RWS-05 | Implemented |
| EDGE-RWS-06 | [Edge cases](rework-session-selection.md#edge-cases) · J07 | T05, T23 | IT-EDGE-RWS-06 | Implemented |
