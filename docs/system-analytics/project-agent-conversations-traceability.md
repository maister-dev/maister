# Project agent conversations and work history traceability

**Partially implemented.** [ADR-258](../decisions/adr-258.md) binds a question to a private Run. Each row identifies the behavior, its authority and failure cases in the linked contract, the enforcing tasks in the [implementation plan](../../.ai-factory/plans/feature-project-agent-conversations-and-work-history.md) and the primary witness. `pnpm validate:project-agent-conversations-coverage` checks the inventory. Promote a row only after collecting its passing test and checking its tasks. An execution fixture does not qualify a live provider or an installed service.

| ID | Contract and lane | Enforcing tasks | Primary tests | Status |
| --- | --- | --- | --- | --- |
| AWH-01 | [Two-sided target changes and legacy gaps](project-agent-work-history.md#expectations) · Integration | T04 | `IT-AWH-01` | Implemented |
| AWH-02 | [Authorized task grouping and stable pagination](project-agent-work-history.md#expectations) · Integration | T05 | `IT-AWH-02` | Implemented |
| AWH-03 | [Primary attempts, correction and acceptance evidence](project-agent-work-history.md#expectations) · Integration | T06 | `IT-AWH-03` | Implemented |
| AWH-04 | [Localized Work navigation and legacy history links](project-agent-work-history.md#expectations) · Browser E2E | T07 | `E2E-AWH-04` | Implemented |
| AWH-05 | [Specialist participation and carrier identity](project-agent-work-history.md#expectations) · Integration | T24 | `IT-AWH-05` | Implemented |
| EDGE-AWH-01 | [Publication lineage after a return](project-agent-work-history.md#edge-cases) · Integration | T25 | `IT-EDGE-AWH-01` | Implemented |
| PAC-01 | [Private Run, turn and session consistency](project-agent-conversations.md#expectations) · Integration | T08 | `IT-PAC-01` | Implemented |
| PAC-02 | [Current profile preview without writes](project-agent-conversations.md#expectations) · Integration | T12 | `IT-PAC-02` | Implemented |
| PAC-03 | [Capacity and fair C1 admission](project-agent-conversations.md#expectations) · Integration | T14 | `IT-PAC-03` | Implemented |
| PAC-04 | [One owned create and one prompt](project-agent-conversations.md#expectations) · Integration | T15 | `IT-PAC-04` | Implemented |
| PAC-05 | [Explain the exact completed attempt](project-agent-conversations.md#expectations) · Controlled execution E2E (installed Linux + live provider tracked separately under `EDGE-PAC-02`) | T18 | `E2E-PAC-05` | Implemented |
| PAC-06 | [No effects on task, source or knowledge](project-agent-conversations.md#expectations) · Real-supervisor integration | T19 | `IT-PAC-06` | Implemented |
| PAC-07 | [Independent private threads](project-agent-conversations.md#expectations) · Integration | T20 | `IT-PAC-07` | Implemented |
| PAC-08 | [Bounded context and fresh follow-up execution](project-agent-conversations.md#expectations) · Integration | T21 | `IT-PAC-08` | Implemented |
| PAC-09 | [Contextual entry and accessible reopening](project-agent-conversations.md#expectations) · Browser E2E | T23 | `E2E-PAC-09` | Implemented |
| PAC-10 | [Session HTTP and private replay](project-agent-conversations.md#expectations) · Integration | T17a | `IT-PAC-10` | Implemented |
| EDGE-PAC-01 | [Shared projections and notifications](project-agent-conversations.md#edge-cases) · Integration | T09 | `IT-EDGE-PAC-01` | Implemented |
| EDGE-PAC-02 | [Enforced denial and host qualification](project-agent-conversations.md#edge-cases) · Integration | T13, T13a | `IT-EDGE-PAC-02` | Planned |
| EDGE-PAC-03 | [Stop, restart and workspace retirement](project-agent-conversations.md#edge-cases) · Integration | T16 | `IT-EDGE-PAC-03` | Implemented |
| EDGE-PAC-04 | [Revocation of uncited dependencies](project-agent-conversations.md#edge-cases) · Integration | T17 | `IT-EDGE-PAC-04` | Implemented |
| EDGE-PAC-05 | [Attachment replacement and configuration drift](project-agent-conversations.md#edge-cases) · Integration | T22 | `IT-EDGE-PAC-05` | Implemented |
| EDGE-PAC-06 | [Populated upgrade and writer compatibility](project-agent-conversations.md#edge-cases) · Integration | T08a | `IT-EDGE-PAC-06` | Implemented |
| EDGE-PAC-07 | [Duplicate intake and conflicting replay](project-agent-conversations.md#edge-cases) · Integration | T14a | `IT-EDGE-PAC-07` | Implemented |
| PAE-01 | [Historical inputs after workspace removal](project-agent-retrospectives.md#expectations) · Integration | T10 | `IT-PAE-01` | Implemented |
| PAE-02 | [Answer validation and authorized citations](project-agent-retrospectives.md#expectations) · Integration | T11 | `IT-PAE-02` | Implemented |
| PAE-03 | [Retained decisions, feedback and delivery](project-agent-retrospectives.md#expectations) · Integration | T26 | `IT-PAE-03` | Implemented |
| PAE-04 | [Historical configuration comparison in the inspector](project-agent-retrospectives.md#expectations) · Browser E2E | T27 | `E2E-PAE-04` | Implemented |
| PAR-01 | [Bounded selection](project-agent-retrospectives.md#expectations) · Integration | T36 | `IT-PAR-01` | Implemented |
| PAR-02 | [Evidence for repeated findings](project-agent-retrospectives.md#expectations) · Integration | T37 | `IT-PAR-02` | Implemented |
| PAR-03 | [Inspect and challenge comparisons](project-agent-retrospectives.md#expectations) · Controlled execution E2E (installed Linux + live provider tracked separately under `EDGE-PAC-02`) | T39 | `E2E-PAR-03` | Implemented |
| EDGE-PAR-01 | [Loss of one source in a comparison](project-agent-retrospectives.md#edge-cases) · Integration | T38 | `IT-EDGE-PAR-01` | Implemented |
| PAI-01 | [Reviewable vault changes and exceptions](project-agent-improvement.md#expectations) · Integration | T28 | `IT-PAI-01` | Implemented |
| PAI-02 | [Proposal and review through native owners](project-agent-improvement.md#expectations) · Integration | T29 | `IT-PAI-02` | Implemented |
| PAI-03 | [Approved lesson in later work](project-agent-improvement.md#expectations) · Execution E2E | T31 | `E2E-PAI-03` | Implemented |
| PAI-04 | [Inherited instructions and replacement preview](project-agent-improvement.md#expectations) · Integration | T32 | `IT-PAI-04` | Implemented |
| PAI-05 | [Sanitized knowledge promotion](project-agent-improvement.md#expectations) · Integration | T34 | `IT-PAI-05` | Implemented |
| PAI-06 | [Review in settings and Project Brain](project-agent-improvement.md#expectations) · Browser E2E | T35 | `E2E-PAI-06` | Implemented |
| EDGE-PAI-01 | [Scope of verified memory use](project-agent-improvement.md#edge-cases) · Integration | T30 | `IT-EDGE-PAI-01` | Implemented |
| EDGE-PAI-02 | [Concurrent project override confirmation](project-agent-improvement.md#edge-cases) · Integration | T33 | `IT-EDGE-PAI-02` | Implemented |
| EDGE-PAI-03 | [Confirmation replay and atomic rollback](project-agent-improvement.md#edge-cases) · Integration | T29a | `IT-EDGE-PAI-03` | Implemented |
