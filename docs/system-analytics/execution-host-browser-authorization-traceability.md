# Personal execution-host browser authorization traceability

The [domain contract](execution-host-browser-authorization.md) owns the guarantees. The [implementation plan](../../.ai-factory/plans/feature-personal-host-browser-authorization.md) assigns the primary tests. Physical platform acceptance is recorded separately.

The database tests hold the approval lock across provider logout. Chromium checks an account change before claim, a bound handoff through reauthentication, reloads before and after activation, and the local diagnostic and history surfaces. These checks use disposable instances. Hosted replacement with signed predecessor and current builds, deployed log inspection and installed desktop qualification each require their own evidence.

| Requirement | Contract boundary | Tasks | Primary test | Status |
| --- | --- | --- | --- | --- |
| HBA-01 | [Expectation](execution-host-browser-authorization.md#expectations) | T01, T04, T05, T20 | IT-HBA-01 | Implemented |
| HBA-02 | [Expectation](execution-host-browser-authorization.md#expectations) | T03, T04, T06, T07 | IT-HBA-02 | Implemented |
| HBA-03 | [Expectation](execution-host-browser-authorization.md#expectations) | T03, T07, T08 | UT-HBA-03, IT-HBA-03 | Implemented |
| HBA-04 | [Expectation](execution-host-browser-authorization.md#expectations) | T04, T08 | UT-HBA-04, IT-HBA-04 | Implemented |
| HBA-05 | [Expectation](execution-host-browser-authorization.md#expectations) | T03, T05, T09 | IT-HBA-05 | Implemented |
| HBA-06 | [Expectation](execution-host-browser-authorization.md#expectations) | T04, T07, T10, T22 | IT-HBA-06 | Implemented |
| HBA-07 | [Expectation](execution-host-browser-authorization.md#expectations) | T11, T12, T13 | IT-HBA-07 | Implemented |
| HBA-08 | [Expectation](execution-host-browser-authorization.md#expectations) | T02, T14, T15, T16, T17 | IT-HBA-08 | Implemented |
| HBA-09 | [Expectation](execution-host-browser-authorization.md#expectations) | T18, T21 | IT-HBA-09, E2E-HBA-09 | Implemented |
| HBA-10 | [Expectation](execution-host-browser-authorization.md#expectations) | T03, T19, T20, T21 | CT-HBA-10, E2E-HBA-10 | Implemented |
| HBA-11 | [Expectation](execution-host-browser-authorization.md#expectations) | T07, T10, T12, T13, T20, T22 | IT-HBA-11 | Implemented |
| HBA-12 | [Expectation](execution-host-browser-authorization.md#expectations) | T01, T03, T23, T24 | CT-HBA-12 | Implemented |
| EDGE-HBA-01 | [Expectation](execution-host-browser-authorization.md#edge-cases) | T04, T05, T09, T10 | IT-EDGE-HBA-01 | Implemented |
| EDGE-HBA-02 | [Expectation](execution-host-browser-authorization.md#edge-cases) | T07, T08, T09 | IT-EDGE-HBA-02 | Implemented |
| EDGE-HBA-03 | [Expectation](execution-host-browser-authorization.md#edge-cases) | T10, T11, T22 | IT-EDGE-HBA-03 | Implemented |
| EDGE-HBA-04 | [Expectation](execution-host-browser-authorization.md#edge-cases) | T06, T08, T11 | IT-EDGE-HBA-04 | Implemented |
| EDGE-HBA-05 | [Expectation](execution-host-browser-authorization.md#edge-cases) | T02, T14, T15, T16 | IT-EDGE-HBA-05 | Implemented |
| EDGE-HBA-06 | [Expectation](execution-host-browser-authorization.md#edge-cases) | T09, T18, T19, T21 | IT-EDGE-HBA-06, E2E-EDGE-HBA-06 | Implemented |
| EDGE-HBA-07 | [Expectation](execution-host-browser-authorization.md#edge-cases) | T11, T12, T13, T17, T22 | IT-EDGE-HBA-07 | Implemented |
| EDGE-HBA-08 | [Expectation](execution-host-browser-authorization.md#edge-cases) | T10, T13, T20 | IT-EDGE-HBA-08 | Implemented |
| EDGE-HBA-09 | [Expectation](execution-host-browser-authorization.md#edge-cases) | T04, T05 | IT-EDGE-HBA-09 | Implemented |
| EDGE-HBA-10 | [Expectation](execution-host-browser-authorization.md#edge-cases) | T03, T14, T19, T21, T24 | CT-EDGE-HBA-10, E2E-EDGE-HBA-10 | Implemented |
