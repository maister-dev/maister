# External API and MCP traceability

The [request](../../.ai-factory/requests/2026-12-16-external-assistants-api-and-mcp.md) and [delivery plan](../../.ai-factory/plans/feature-external-api-mcp-p0-p1.md) define the phase boundaries. Each row identifies one primary assertion. Additional transport, browser and deployment checks in the plan support those assertions. A contract test alone cannot establish operational readiness. Change a row to Implemented only after its named case passes through the intended boundary. Direct project-agent target discovery (`task_target_list`) and structured `triage_set` routing additions are tracked separately in [direct agent assignment traceability](direct-agent-assignment-traceability.md) (`DAR-02`, `DAR-04`, `EDGE-DAR-01`).

| Requirement | Contract boundary | Tasks | Primary test | Status |
| --- | --- | --- | --- | --- |
| EXTM-01 | [C1](external-mcp-transport.md#expectations) | T05, T51 | CT-EXTM-01 | Implemented |
| EXTM-02 | [C1](external-mcp-transport.md#expectations) | T06, T51 | CT-EXTM-02 | Implemented |
| EXTM-03 | [C1](external-mcp-transport.md#expectations) | T07, T51 | CT-EXTM-03 | Implemented |
| EXTM-04 | [C1](external-mcp-transport.md#expectations) | T08, T53 | UT-EXTM-04 | Implemented |
| EDGE-EXTM-01 | [C1](external-mcp-transport.md#edge-cases) | T05, T51 | CT-EDGE-EXTM-01 | Implemented |
| EDGE-EXTM-02 | [C1](external-mcp-transport.md#edge-cases) | T06, T08 | CT-EDGE-EXTM-02 | Implemented |
| EDGE-EXTM-03 | [C1](external-mcp-transport.md#edge-cases) | T07 | UT-EDGE-EXTM-03 | Implemented |
| EDGE-EXTM-04 | [C1](external-mcp-transport.md#edge-cases) | T08, T51, T55 | IT-EDGE-EXTM-04 | Implemented |
| EXTH-01 | [C2a](external-personal-hitl.md#expectations) | T09, T13 | IT-EXTH-01 | Implemented |
| EXTH-02 | [C2a](external-personal-hitl.md#expectations) | T10, T13 | IT-EXTH-02 | Implemented |
| EXTH-03 | [C2b](external-personal-hitl.md#expectations) | T11, T13 | IT-EXTH-03 | Implemented |
| EXTH-04 | [C2c](external-personal-hitl.md#expectations) | T12, T13 | IT-EXTH-04 | Implemented |
| EXTH-05 | [C2b](external-personal-hitl.md#expectations) | T13, T51 | E2E-EXTH-05 | Implemented |
| EXTH-08 | [C2d](external-personal-hitl.md#expectations) | T09, T13, T40 | IT-EXTH-08 | Implemented |
| EDGE-EXTH-01 | [C2a](external-personal-hitl.md#edge-cases) | T09, T10 | IT-EDGE-EXTH-01 | Implemented |
| EDGE-EXTH-03 | [C2b](external-personal-hitl.md#edge-cases) | T11, T13, T52 | IT-EDGE-EXTH-03 | Implemented |
| EDGE-EXTH-04 | [C2c](external-personal-hitl.md#edge-cases) | T12 | IT-EDGE-EXTH-04 | Implemented |
| LTA-01 | [C3](librarian-task-attachments.md#expectations) | T22 | IT-LTA-01 | Implemented |
| LTA-02 | [C3](librarian-task-attachments.md#expectations) | T23 | IT-LTA-02 | Planned |
| LTA-03 | [C3](librarian-task-attachments.md#expectations) | T24 | IT-LTA-03 | Planned |
| LTA-04 | [C3](librarian-task-attachments.md#expectations) | T25, T54, T55 | QL-LTA-04 | Planned |
| LTA-05 | [C3](librarian-task-attachments.md#expectations) | T54, T55 | QL-LTA-05 | Planned |
| EDGE-LTA-02 | [C3](librarian-task-attachments.md#edge-cases) | T23, T52 | IT-EDGE-LTA-02 | Planned |
| EDGE-LTA-03 | [C3](librarian-task-attachments.md#edge-cases) | T24 | UT-EDGE-LTA-03 | Planned |
| EXTI-01 | [C4](external-event-claims-and-idempotency.md#expectations) | T14, T15, T16, T17 | IT-EXTI-01 | Implemented |
| EXTI-02 | [C4](external-event-claims-and-idempotency.md#expectations) | T15, T17 | IT-EXTI-02 | Implemented |
| EXTI-03 | [C4](external-event-claims-and-idempotency.md#expectations) | T16, T17, T34 | IT-EXTI-03 | Implemented |
| EXTI-04 | [C5](external-event-claims-and-idempotency.md#expectations) | T18, T52 | IT-EXTI-04 | Implemented |
| EXTI-05 | [C5](external-event-claims-and-idempotency.md#expectations) | T19 | IT-EXTI-05 | Implemented |
| EXTI-06 | [C5](external-event-claims-and-idempotency.md#expectations) | T20, T40 | IT-EXTI-06 | Implemented |
| EXTI-07 | [C5](external-event-claims-and-idempotency.md#expectations) | T21, T53 | IT-EXTI-07 | Implemented |
| EDGE-EXTI-01 | [C4](external-event-claims-and-idempotency.md#edge-cases) | T14, T17, T52 | IT-EDGE-EXTI-01 | Implemented |
| EDGE-EXTI-02 | [C4](external-event-claims-and-idempotency.md#edge-cases) | T15, T17, T55 | IT-EDGE-EXTI-02 | Implemented |
| EDGE-EXTI-04 | [C5](external-event-claims-and-idempotency.md#edge-cases) | T18 | IT-EDGE-EXTI-04 | Implemented |
| EDGE-EXTI-07 | [C5](external-event-claims-and-idempotency.md#edge-cases) | T21 | UT-EDGE-EXTI-07 | Implemented |
| EXAS-01 | [M1](external-agents-and-schedules.md#expectations) | T26 | IT-EXAS-01 | Implemented |
| EXAS-02 | [M1](external-agents-and-schedules.md#expectations) | T27 | IT-EXAS-02 | Implemented |
| EXAS-03 | [M1](external-agents-and-schedules.md#expectations) | T28 | IT-EXAS-03 | Implemented |
| EXAS-04 | [M1](external-agents-and-schedules.md#expectations) | T29 | IT-EXAS-04 | Implemented |
| EXAS-05 | [M2](external-agents-and-schedules.md#expectations) | T30 | IT-EXAS-05 | Implemented |
| EXAS-06 | [M2](external-agents-and-schedules.md#expectations) | T31 | IT-EXAS-06 | Implemented |
| EXAS-07 | [M2](external-agents-and-schedules.md#expectations) | T32 | IT-EXAS-07 | Implemented |
| EXAS-08 | [M2](external-agents-and-schedules.md#expectations) | T33, T53 | E2E-EXAS-08 | Implemented |
| EDGE-EXAS-02 | [M1](external-agents-and-schedules.md#edge-cases) | T27 | IT-EDGE-EXAS-02 | Implemented |
| EDGE-EXAS-04 | [M1](external-agents-and-schedules.md#edge-cases) | T29, T52 | IT-EDGE-EXAS-04 | Implemented |
| EDGE-EXAS-06 | [M2](external-agents-and-schedules.md#edge-cases) | T31, T33 | IT-EDGE-EXAS-06 | Implemented |
| EDGE-EXAS-08 | [M2](external-agents-and-schedules.md#edge-cases) | T33 | UT-EDGE-EXAS-08 | Implemented |
| EXSG-01 | [M6](external-signals-and-subscriptions.md#expectations) | T34 | IT-EXSG-01 | Implemented |
| EXSG-02 | [M6](external-signals-and-subscriptions.md#expectations) | T35 | IT-EXSG-02 | Implemented |
| EXSG-03 | [M6](external-signals-and-subscriptions.md#expectations) | T36 | IT-EXSG-03 | Implemented |
| EXSG-04 | [M6](external-signals-and-subscriptions.md#expectations) | T37, T50 | IT-EXSG-04 | Implemented |
| EXSG-05 | [M6](external-signals-and-subscriptions.md#expectations) | T38, T51 | IT-EXSG-05 | Implemented |
| EDGE-EXSG-01 | [M6](external-signals-and-subscriptions.md#edge-cases) | T34 | CT-EDGE-EXSG-01 | Implemented |
| EDGE-EXSG-02 | [M6](external-signals-and-subscriptions.md#edge-cases) | T35 | IT-EDGE-EXSG-02 | Implemented |
| EDGE-EXSG-03 | [M6](external-signals-and-subscriptions.md#edge-cases) | T36, T52 | IT-EDGE-EXSG-03 | Implemented |
| EDGE-EXSG-05 | [M6](external-signals-and-subscriptions.md#edge-cases) | T38 | UT-EDGE-EXSG-05 | Implemented |
| EXPW-01 | [M3](external-personal-workspaces.md#expectations) | T39 | IT-EXPW-01 | Implemented |
| EXPW-02 | [M3](external-personal-workspaces.md#expectations) | T40 | IT-EXPW-02 | Implemented |
| EXPW-03 | [M3](external-personal-workspaces.md#expectations) | T41 | IT-EXPW-03 | Implemented |
| EXPW-04 | [M3](external-personal-workspaces.md#expectations) | T42 | IT-EXPW-04 | Implemented |
| EXPW-05 | [M4](external-personal-workspaces.md#expectations) | T43 | IT-EXPW-05 | Implemented |
| EXPW-06 | [M4](external-personal-workspaces.md#expectations) | T44 | IT-EXPW-06 | Implemented |
| EXPW-07 | [M4](external-personal-workspaces.md#expectations) | T45 | IT-EXPW-07 | Implemented |
| EXPW-08 | [M4](external-personal-workspaces.md#expectations) | T46 | IT-EXPW-08 | Implemented |
| EXPW-09 | [M5](external-personal-workspaces.md#expectations) | T47 | IT-EXPW-09 | Implemented |
| EXPW-10 | [M5](external-personal-workspaces.md#expectations) | T48 | IT-EXPW-10 | Implemented |
| EXPW-11 | [M5](external-personal-workspaces.md#expectations) | T49 | IT-EXPW-11 | Implemented |
| EXPW-12 | [M5](external-personal-workspaces.md#expectations) | T50 | IT-EXPW-12 | Implemented |
| EDGE-EXPW-03 | [M3](external-personal-workspaces.md#edge-cases) | T41 | E2E-EDGE-EXPW-03 | Implemented |
| EDGE-EXPW-04 | [M3](external-personal-workspaces.md#edge-cases) | T42, T54, T55 | QL-EDGE-EXPW-04 | Implemented |
| EDGE-EXPW-06 | [M4](external-personal-workspaces.md#edge-cases) | T44 | IT-EDGE-EXPW-06 | Implemented |
| EDGE-EXPW-08 | [M4](external-personal-workspaces.md#edge-cases) | T46 | IT-EDGE-EXPW-08 | Implemented |
| EDGE-EXPW-11 | [M5](external-personal-workspaces.md#edge-cases) | T49, T52 | IT-EDGE-EXPW-11 | Implemented |
| EDGE-EXPW-12 | [M5](external-personal-workspaces.md#edge-cases) | T50, T53 | IT-EDGE-EXPW-12 | Implemented |
