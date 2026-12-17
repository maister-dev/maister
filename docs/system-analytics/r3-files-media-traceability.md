# R3 files and media traceability

All rows are Planned until the named primary test passes at the documented boundary. The owning article defines each requirement.

| ID | Owner and release | Enforcing tasks | Primary test and lane | Status |
| --- | --- | --- | --- | --- |
| MQ-01 | F · [Media questions](media-questions.md#expectations) | T01, T05 | CT-MQ-01 · generated grammar/MCP and package contract | Implemented |
| MQ-02 | F · [Media questions](media-questions.md#expectations) | T05, T11 | E2E-MQ-02 · execution-data browser with real Git | Implemented |
| MQ-03 | F · [Media questions](media-questions.md#expectations) | T04, T08 | IT-MQ-03 · DB plus bounded HTTP upload | Implemented |
| MQ-04 | F · [Media questions](media-questions.md#expectations) | T08 | IT-MQ-04 · two independent DB sessions | Implemented |
| MQ-05 | F · [Media questions](media-questions.md#expectations) | T09, T12 | QL-MQ-05 · live configured adapter; record file and image mode separately | Implemented |
| MQ-06 | F · [Media questions](media-questions.md#expectations) | T10 | IT-MQ-06 · Flow-node question and supervisor | Implemented |
| MQ-07 | F · [Media questions](media-questions.md#expectations) | T05, T10 | IT-MQ-07 · real two-node Flow | Implemented |
| MQ-08 | F · [Media questions](media-questions.md#expectations) | T11, T12 | E2E-MQ-08 · R1/Run browser, mixed grants and two accounts | Implemented |
| MQ-09 | X · [Media questions](media-questions.md#expectations) | T17 | IT-MQ-09 · task/operational DB dispatch | Implemented |
| MQ-10 | X · [Media questions](media-questions.md#expectations) | T17 | IT-MQ-10 · specialist assignment DB/integration | Implemented |
| MQ-11 | X · [Media questions](media-questions.md#expectations) | T18 | IT-MQ-11 · Librarian and Space native DB suites, separately titled owner cases | Implemented |
| MQ-12 | X · [Media questions](media-questions.md#expectations) | T19 | IT-MQ-12 · external HTTP and stdio MCP backed by the native owner | Implemented |
| EDGE-MQ-01 | F/X · [Media questions](media-questions.md#edge-cases) | T09, T10, T17, T18 | IT-EDGE-MQ-01 · DB with resumed/reallocated supervisor | Implemented |
| MP-01 | F · [Media publications](media-publications.md#expectations) | T06 | IT-MP-01 · Host and Git | Implemented |
| MP-02 | F · [Media publications](media-publications.md#expectations) | T04, T06 | IT-MP-02 · Host receipt/event replay and finalization on the inherited workspace after a new assignment | Implemented |
| MP-03 | F · [Media publications](media-publications.md#expectations) | T07, T12 | IT-MP-03 · addressed supervisor HTTP after worktree removal | Implemented |
| MP-04 | F · [Media publications](media-publications.md#expectations) | T04, T08 | IT-MP-04 · runtime-object retention with concurrent DB transactions | Implemented |
| MP-05 | F/S · [Media publications](media-publications.md#expectations) | T12, T20 | IT-MP-05 · split-service execution-host lane | Implemented |
| MP-06 | S · [Media publications](media-publications.md#expectations) | T20, T21 | IT-MP-06 · Provider, process restart and conditional write | Implemented |
| MP-07 | S · [Media publications](media-publications.md#expectations) | T22 | IT-MP-07 · Provider and two supervisors with independent roots | Implemented |
| MP-08 | S · [Media publications](media-publications.md#expectations) | T23 | IT-MP-08 · Provider move/restore with active reader | Implemented |
| EDGE-MP-01 | F · [Media publications](media-publications.md#edge-cases) | T02, T04, T12 | IT-EDGE-MP-01 · populated migration and recovery DB lane | Implemented |
| MRV-01 | F · [Visual file review](media-review.md#expectations) | T07 | E2E-MRV-01 · execution-data browser with real supervisor | Implemented |
| MRV-02 | F · [Visual file review](media-review.md#expectations) | T03, T11 | E2E-MRV-02 · R1 and Workbench browser, with legacy Git and route coverage for the same comparison | Implemented |
| MRV-03 | V · [Visual file review](media-review.md#expectations) | T13 | E2E-MRV-03 · Workbench/Product browser with bounded-decoder and isolated PDF companion lanes | Implemented |
| MRV-04 | V · [Visual file review](media-review.md#expectations) | T14 | E2E-MRV-04 · Product/review browser under mixed grants | Implemented |
| MRV-05 | V · [Visual file review](media-review.md#expectations) | T15 | E2E-MRV-05 · review browser and original Scratch/review recipient | Implemented |
| MRV-06 | V · [Visual file review](media-review.md#expectations) | T16 | IT-MRV-06 · Flow evidence/gate DB | Implemented |
| MRV-07 | M · [Visual file review](media-review.md#expectations) | T24 | QL-MRV-07 · real browser context and named producer | Implemented |
| MRV-08 | M · [Visual file review](media-review.md#expectations) | T25 | E2E-MRV-08 · actual browser decode and seek, with authenticated Run and personal API range responses | Implemented |
| MRV-09 | M · [Visual file review](media-review.md#expectations) | T26, T27 | QL-MRV-09 · measured browser/Host and Provider, including playback while original downloads are stalled | Implemented |
| EDGE-MRV-01 | M · [Visual file review](media-review.md#edge-cases) | T26, T27 | IT-EDGE-MRV-01 · Host/provider cancel and integrity fault | Implemented |
| PVE-01 | F/B · [Preview environments](preview-environments.md#expectations) | T07, T28 | E2E-PVE-01 · Product artifact review browser | Implemented |
| PVE-02 | B · [Preview environments](preview-environments.md#expectations) | T28, T29, T30 | E2E-PVE-02 · real Playwright report through the Preview Content handler | Implemented |
| PVE-03 | B · [Preview environments](preview-environments.md#expectations) | T29, T30 | E2E-PVE-03 · loopback ingress and handler with two browser sessions and origins | Implemented |
| PVE-04 | L · [Preview environments](preview-environments.md#expectations) | T31 | IT-PVE-04 · DB and addressed Host capability/trust | Implemented |
| PVE-05 | L · [Preview environments](preview-environments.md#expectations) | T31, T32 | IT-PVE-05 · Host concurrent starts and readiness probe | Implemented |
| PVE-06 | L · [Preview environments](preview-environments.md#expectations) | T33 | E2E-PVE-06 · named WebSocket relay, live module update, source-access loss and reconnect denial on an addressed supervisor | Implemented |
| PVE-07 | L · [Preview environments](preview-environments.md#expectations) | T34 | E2E-PVE-07 · frame-bound input, transient state and exact capture, with a Scratch composer handoff check | Implemented |
| PVE-08 | L · [Preview environments](preview-environments.md#expectations) | T32, T35 | QL-PVE-08 · local production Web and addressed-host interruption, retirement receipts and abandoned browser cleanup | Implemented |
| EDGE-PVE-01 | B/L · [Preview environments](preview-environments.md#edge-cases) | T29, T31, T35 | IT-EDGE-PVE-01 · capability/readiness with incomplete deployment | Implemented |

Implementation status reflects this checkout. The [qualification record](../../.ai-factory/plans/feature-r3-files-media-visual-review.md#qualification-and-commands) identifies the profiles and topology actually exercised. Production preview ingress with public DNS and trusted TLS, and two physically separate supervisor machines, remain open deployment gates.

The [review repairs and regression evidence](../../.ai-factory/patches/2026-12-04-00.38.md)
cover the native publication, answer, storage and live-preview boundaries.
The [follow-up repairs](../../.ai-factory/patches/2026-12-04-11.09.md) cover
successor assignments, concurrent delivery, legacy comparisons and the
capture handoff to the Scratch draft. For authoritative `data_plane_media` vs
`ai_file_question` capability separation, multi-window uploads up to 25 MiB,
and Scratch input delivery, see [Scratch input delivery](scratch-input-delivery.md)
and [ADR-245](../decisions/adr-245.md).
