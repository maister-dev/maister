# Remote project execution traceability

**Partially implemented.** The implementation and tests cover negotiated operations, pathless registration, immutable source reads, launch and host-owned workloads. The [phase evidence](../../.ai-factory/plans/feature-remote-project-execution.md) distinguishes local transport checks from installed, physical and external provider qualification. A Planned row has a named test and still requires evidence at its declared boundary. A baseline failure is never a passing primary test. Promotion requires all cited tests, actual collection, the owning review and evidence at the applicable boundary. See the [journeys and release checks](../../.ai-factory/plans/feature-remote-project-execution.md#journey-ledger) and [decision](../decisions/adr-246.md).

| ID | Contract and journeys | Enforcing tasks | Primary tests | Status |
| --- | --- | --- | --- | --- |
| RPC-01 | [Negotiated Operation Intersection](remote-project-channel-parity.md#expectations) · J04 J11 J14 J15 J17 | T05 | UT-RPC-01 | Implemented |
| RPC-02 | [Unified Ledger, Replay & Receipt Authority](remote-project-channel-parity.md#expectations) · J07 J11 J12 J14 J16 J18 | T06, T06b | IT-RPC-02 | Implemented |
| RPC-03 | [Enrolled Recovery & Uncertain IPC](remote-project-channel-parity.md#expectations) · J07 J11 J12 J14 J18 | T06b | IT-RPC-03 | Implemented |
| RPC-04 | [Single Compiled Demand Placement](remote-project-channel-parity.md#expectations) · J03 J04 J11 J15 J18 | T07 | IT-RPC-04 | Implemented |
| RPC-05 | [Outbound Git Checkpoint & Restore](remote-project-channel-parity.md#expectations) · J04 J12 J14 | T08 | IT-RPC-05 | Implemented |
| RPC-06 | [Retry, Rework & Mutation Gate Consumption](remote-project-channel-parity.md#expectations) · J04 J05 | T09 | IT-RPC-06 | Implemented |
| RPC-07 | [Unified Active & Retained Review Reads](remote-project-channel-parity.md#expectations) · J04 J05 J09 | T10 | IT-RPC-07 | Implemented |
| RPC-08 | [Scoped Files, Media & Sealed Capture](remote-project-channel-parity.md#expectations) · J05 J09 J12 J14 J16 J17 J18 | T11, T14, T17 | IT-RPC-08 | Implemented |
| RPC-09 | [Host-Owned Nonvisual Outputs](remote-project-channel-parity.md#expectations) · J05 J07 | T12 | IT-RPC-09 | Implemented |
| RPC-10 | [Authorized Evidence Continuity](remote-project-channel-parity.md#expectations) · J05 J07 J09 J12 | T13 | IT-RPC-10 | Implemented |
| RPC-11 | [Fenced Retained Operations & Partial-Prep Stop](remote-project-channel-parity.md#expectations) · J09 J12 J16 | T14, T15 | IT-RPC-11 | Implemented |
| RPC-12 | [Retained Sync, Preservation & Positive Disposal](remote-project-channel-parity.md#expectations) · J09 J12 J16 J17 | T16, T17 | IT-RPC-12 | Implemented |
| EDGE-RPC-01 | [Edge cases](remote-project-channel-parity.md#edge-cases) · J04 J11 J14 J15 J17 | T05 | IT-EDGE-RPC-01 | Implemented |
| EDGE-RPC-02 | [Edge cases](remote-project-channel-parity.md#edge-cases) · J07 J11 J12 J14 J16 J18 | T06, T06b | IT-EDGE-RPC-02 | Implemented |
| EDGE-RPC-03 | [Edge cases](remote-project-channel-parity.md#edge-cases) · J03 J04 J11 J15 J18 | T07 | IT-EDGE-RPC-03 | Implemented |
| EDGE-RPC-04 | [Edge cases](remote-project-channel-parity.md#edge-cases) · J04 J05 J12 J14 | T08, T09 | IT-EDGE-RPC-04 | Implemented |
| EDGE-RPC-05 | [Edge cases](remote-project-channel-parity.md#edge-cases) · J04 J05 J07 J09 J12 J14 J18 | T10, T11, T13 | IT-EDGE-RPC-05 | Implemented |
| EDGE-RPC-06 | [Edge cases](remote-project-channel-parity.md#edge-cases) · J05 J07 | T12 | IT-EDGE-RPC-06 | Implemented |
| EDGE-RPC-07 | [Edge cases](remote-project-channel-parity.md#edge-cases) · J09 J12 J16 | T14, T15 | IT-EDGE-RPC-07 | Implemented |
| EDGE-RPC-08 | [Edge cases](remote-project-channel-parity.md#edge-cases) · J09 J12 J16 J17 | T16, T17 | IT-EDGE-RPC-08 | Implemented |
| RPS-01 | [Discriminated Path-Optional Source](remote-project-source.md#expectations) · J01 J02 J03 J13 J17 | T18 | UT-RPS-01, IT-RPS-01 | Implemented |
| RPS-02 | [Offline Identity & Knowledge Preservation](remote-project-source.md#expectations) · J13 J14 J17 | T19 | IT-RPS-02 | Implemented |
| RPS-03 | [Adjacent & Historical Consumer Guards](remote-project-source.md#expectations) · J13 J17 | T20 | IT-RPS-03 | Implemented |
| RPS-04 | [Staged Pre-Project Discovery & Personal Owner Consent](remote-project-source.md#expectations) · J01 J02 J11 J12 J13 J14 J15 J16 | T20b, T21 | IT-RPS-04 | Implemented |
| RPS-05 | [Idempotent Remote Project Commit & Binding Handoff](remote-project-source.md#expectations) · J01 J02 J14 | T22 | IT-RPS-05 | Implemented |
| RPS-06 | [Non-Run Immutable Repository Reads](remote-project-source.md#expectations) · J02 J03 J13 J14 | T23 | IT-RPS-06 | Implemented |
| RPS-07 | [Host-Managed Remotes & Source Replacement](remote-project-source.md#expectations) · J01 J02 J11 J12 J13 J14 J15 J16 | T20b, T24 | IT-RPS-07 | Implemented |
| RPS-08 | [Host-Managed Reviewed Config Persist & Push](remote-project-source.md#expectations) · J02 J12 J14 | T25 | IT-RPS-08 | Implemented |
| RPS-09 | [Pathless Board, Launch Picker & Inspection Surfaces](remote-project-source.md#expectations) · J02 J03 J13 | T26 | IT-RPS-09 | Implemented |
| RPS-10 | [Pinned Human Assessment & Accepted Launch Admission](remote-project-source.md#expectations) · J03 J14 J15 | T27 | IT-RPS-10 | Implemented |
| RPS-11 | [Remote Source Retry & SQL Provenance Parity](remote-project-source.md#expectations) · J01 J02 J03 J10 J12 J13 J16 J17 | T18, T46 | IT-RPS-11 | Implemented |
| RPS-12 | [Upgrades, Old-Reader Fencing & Rollback Safety](remote-project-source.md#expectations) · J12 J13 J14 J15 J16 J17 | T49 | IT-RPS-12 | Planned |
| EDGE-RPS-01 | [Edge cases](remote-project-source.md#edge-cases) · J01 J02 J03 J12 J13 J14 J15 J16 J17 | T18, T49 | IT-EDGE-RPS-01 | Planned |
| EDGE-RPS-02 | [Edge cases](remote-project-source.md#edge-cases) · J13 J14 J17 | T19 | IT-EDGE-RPS-02 | Implemented |
| EDGE-RPS-03 | [Edge cases](remote-project-source.md#edge-cases) · J13 J17 | T20 | IT-EDGE-RPS-03 | Implemented |
| EDGE-RPS-04 | [Edge cases](remote-project-source.md#edge-cases) · J01 J02 J11 J12 J13 J14 J15 J16 | T20b, T21 | IT-EDGE-RPS-04 | Implemented |
| EDGE-RPS-05 | [Edge cases](remote-project-source.md#edge-cases) · J01 J02 J14 | T22 | IT-EDGE-RPS-05 | Implemented |
| EDGE-RPS-06 | [Edge cases](remote-project-source.md#edge-cases) · J02 J03 J13 J14 | T23 | IT-EDGE-RPS-06 | Implemented |
| EDGE-RPS-07 | [Edge cases](remote-project-source.md#edge-cases) · J01 J02 J11 J12 J13 J14 J15 J16 | T20b, T24, T25 | IT-EDGE-RPS-07 | Implemented |
| EDGE-RPS-08 | [Edge cases](remote-project-source.md#edge-cases) · J02 J03 J13 J14 J15 | T26, T27 | IT-EDGE-RPS-08 | Implemented |
| RPW-01 | [Logical Catalog Attachment vs Host Projection](remote-project-workloads.md#expectations) · J01 J02 J12 | T28 | IT-RPW-01 | Implemented |
| RPW-02 | [Host-Scoped Executable Setup Receipts](remote-project-workloads.md#expectations) · J02 J07 J11 J14 | T29 | IT-RPW-02 | Implemented |
| RPW-03 | [Complete Materialization, `answerFiles` & Host Probes](remote-project-workloads.md#expectations) · J04 J07 J18 | T30 | IT-RPW-03 | Implemented |
| RPW-04 | [Host-Scoped Runner, Env-Ref & External MCP Probes/Prep](remote-project-workloads.md#expectations) · J02 J11 J12 J14 J15 | T31, T32, T33 | IT-RPW-04 | Planned |
| RPW-05 | [Platform MCP Facade, Packaged Skills & Gated Activation](remote-project-workloads.md#expectations) · J01 J02 J03 J07 J11 | T34 | IT-RPW-05 | Planned |
| RPW-06 | [Hardened Flow Publication & Destination Inspection](remote-project-workloads.md#expectations) · J08 J09 J12 J14 | T35, T36 | IT-RPW-06 | Planned |
| RPW-07 | [Generation-Bound Waits, CI/PR Observation & Manual Promotion](remote-project-workloads.md#expectations) · J08 J09 J12 J16 | T37, T38, T39 | IT-RPW-07 | Planned |
| RPW-08 | [Failed-Node Recovery & Gate Chat Rollback](remote-project-workloads.md#expectations) · J04 J05 J12 | T40, T41 | IT-RPW-08 | Implemented |
| RPW-09 | [Addressed Consensus, Orchestration & Shared Children](remote-project-workloads.md#expectations) · J06 J15 | T42, T43 | IT-RPW-09 | Implemented |
| RPW-10 | [Turn-Scoped Outbound Steer, HITL & Takeover/Rework](remote-project-workloads.md#expectations) · J05 J09 J10 J12 J18 | T44, T47 | IT-RPW-10 | Implemented |
| RPW-11 | [Delivery Agent Origins, Mode-Accurate Settlement & Continuation](remote-project-workloads.md#expectations) · J03 J04 J05 J06 J07 J08 J09 J10 J11 J12 J15 J16 J17 | T45, T46, T48 | IT-RPW-11 | Implemented |
| RPW-12 | [Integrated Scratch Parity, Accessible Bilingual UX & Release Qualification](remote-project-workloads.md#expectations) · J01 J02 J03 J04 J05 J06 J07 J08 J09 J10 J11 J12 J13 J14 J15 J16 J17 J18 | T50, T51, T52, T53 | IT-RPW-12, E2E-RPW-12, QL-RPW-12 | Planned |
| EDGE-RPW-01 | [Edge cases](remote-project-workloads.md#edge-cases) · J01 J02 J07 J11 J12 J14 | T28, T29 | IT-EDGE-RPW-01 | Implemented |
| EDGE-RPW-02 | [Edge cases](remote-project-workloads.md#edge-cases) · J04 J07 J18 | T30 | IT-EDGE-RPW-02 | Implemented |
| EDGE-RPW-03 | [Edge cases](remote-project-workloads.md#edge-cases) · J01 J02 J03 J07 J11 J12 J14 J15 | T31, T32, T33, T34 | IT-EDGE-RPW-03 | Planned |
| EDGE-RPW-04 | [Edge cases](remote-project-workloads.md#edge-cases) · J08 J09 J12 J14 J16 | T35, T36, T37, T38, T39 | IT-EDGE-RPW-04 | Planned |
| EDGE-RPW-05 | [Edge cases](remote-project-workloads.md#edge-cases) · J04 J05 J12 | T40, T41 | IT-EDGE-RPW-05 | Implemented |
| EDGE-RPW-06 | [Edge cases](remote-project-workloads.md#edge-cases) · J06 J15 | T42, T43 | IT-EDGE-RPW-06 | Implemented |
| EDGE-RPW-07 | [Edge cases](remote-project-workloads.md#edge-cases) · J03 J04 J05 J06 J07 J08 J09 J10 J11 J12 J15 J16 J17 J18 | T44, T45, T46, T47, T48 | IT-EDGE-RPW-07 | Implemented |
| EDGE-RPW-08 | [Edge cases](remote-project-workloads.md#edge-cases) · J01 J02 J03 J04 J05 J06 J07 J08 J09 J10 J11 J12 J13 J14 J15 J16 J17 J18 | T50, T51, T52, T53 | IT-EDGE-RPW-08, QL-EDGE-RPW-08 | Planned |
