# Scratch input delivery traceability

Bidirectional requirement, edge-case, task, and primary-test coverage matrix for [ADR-245](../decisions/adr-245.md), [Scratch input delivery](scratch-input-delivery.md), and the [implementation plan](../../.ai-factory/plans/feature-scratch-run-input-delivery.md).

An `Implemented` row identifies the owning code and primary regression coverage. Historical passes apply to their recorded revision. Gate 3 still requires independent review. The final hosted matrix, release and fault scenarios, live providers and separate machines remain open in the [qualification record](../../.ai-factory/plans/feature-scratch-run-input-delivery.md#execution-progress--review-record).

| Requirement | Contract | Enforcing tasks | Primary test | Status |
| --- | --- | --- | --- | --- |
| SID-01 | Shared strict capability parser and mixed-peer profile negotiation, fail-closed env parsing, `/capabilities` identity correlation, workload template forwarding | T06 | UT-SID-01, IT-SID-01 | Implemented |
| SID-02 | Outbound capability evidence clearing and live-lease refresh CAS independent of `applyProjectBinding` | T07 | IT-SID-02 | Implemented |
| SID-03 | Single typed capability evaluator separating `data_plane_media` vs `ai_file_question` across consumers and placement (including bounded direct observation freshness) | T08, T09 | UT-SID-03, IT-SID-03 | Implemented |
| SID-04 | Migration `0506` multi-window relay columns/constraints, active-slot accounting, 2/host and 8/installation budgets, fixed v2 deadlines, Replica A/B failover | T10, T11 | UT-SID-04, DB-SID-04, IT-SID-04 | Implemented |
| SID-05 | WSS/HTTPS multi-window streaming into one workload PUT, digest headers, >60 s verified progress on both WSS & HTTPS, 100 MiB aggregate budget, non-poisoning restart-from-zero | T12, T13 | IT-SID-05 | Implemented |
| SID-06 | Verified streamed whole/range reads up to 25 MiB, S3 single-pass stream, pre-fetch preview cap, 416 range error, sorted `FOR UPDATE`, verified spool cleanup & early-EOF rejection | T14 | IT-SID-06 | Implemented |
| SID-07 | Migrations `0507` and `0509` (composite ownership), host-scoped Scratch placement & launch options, shared private source visibility, trusted host setup, lone `Pending` Scratch preparation, fair backoff/deadlines & legacy Pending classification | T15, T16, T17, T18 | DB-SID-05, IT-SID-07 | Implemented |
| SID-08 | Explicit scheduler `scratch_create` dispatch, atomic create admission handoff, fenced pre-create lease & credential recovery, verified launch intent digest, pathless first & subsequent turns, sanitized SSE/post-commit abort boundary, L/D/W/H lifecycle matrix | T19, T20 | IT-SID-08 | Implemented |
| SID-09 | Unified canonical validation, `requestId` vs `launchKey`, atomic launch capture commit, lease-fenced uploads, actor rechecks, expiry and provisional object retirement (0520) | T21, T22, T23 | UT-SID-09, IT-SID-09 | Implemented |
| SID-10 | Durable root identity (SQLite v29), negotiated host-confined `workspace_file_ref` resolution and complete ordered ACP child consumption | T24 | IT-SID-10 | Implemented |
| SID-11 | Unified follow-up sends, queue order & outbound steer gating, idle resume/Recover epoch rebind, Pending/active settlement & cleanup | T25, T26, T27, T28 | IT-SID-11 | Implemented |
| SID-12 | Launcher/composer/detail UX parity, privacy/redaction hardening, shared consumer invariants, nginx & mixed-version cutover | T29, T30, T31, T32 | E2E-SID-12, IT-SID-12 | Implemented |
| EDGE-SID-01 | Malformed runner env degrades fail-closed without HTTP 500; direct `bootId` mismatch / stale outbound lease rejected | T06, T07 | IT-EDGE-SID-01 | Implemented |
| EDGE-SID-02 | Version-only capability JSON refused for AI while host-only publication and CLI/check Flow v2 forms pass; forged `scratch-ask` rejected | T08, T09, T31 | IT-EDGE-SID-02 | Implemented |
| EDGE-SID-03 | Mid-transfer window error keeps WSS control socket and HTTPS poll alive; >60 s upload completes on WSS and HTTPS and stalled window expires cleanly | T11, T12 | IT-SID-05 | Implemented |
| EDGE-SID-04 | Truncated local PUT preserves `accepted` receipt for restart-from-zero; complete-length digest mismatch commits terminal `rejected` | T13 | IT-SID-05 | Implemented |
| EDGE-SID-05 | Invalid range returns HTTP `416` (`runtime_object_range_invalid`); >8 MiB `view=preview` refuses before fetching bytes | T14 | IT-SID-06 | Implemented |
| EDGE-SID-06 | `launchKey` + `requestId` rejected `400`; `launch_request_id` cannot mint `product_scratch` token; changed payload returns `409` | T15, T21, T22 | IT-EDGE-SID-06 | Implemented |
| EDGE-SID-07 | Post-commit client disconnect preserves accepted work; Pending setup failure syncs `dialogStatus = "Crashed"`; C1 never invokes `runFlow` | T18, T19, T20 | IT-EDGE-SID-07, IT-SID-08 | Implemented |
| EDGE-SID-08 | Path traversal, symlink/hard-link swap, `.git/` access, or single bad item in mixed turn produces zero ACP calls and zero raw path disclosure | T23, T24 | IT-EDGE-SID-08 | Implemented |
| EDGE-SID-09 | Outbound busy turn with `steeringSupported = true` queues cleanly; `Pending` stop settles to `Abandoned` with once-only quiesced release | T25, T26, T27, T28 | IT-EDGE-SID-09 | Implemented |
| EDGE-SID-10 | Privacy canary zero-leak across logs/SSE/HTTP errors; non-author private 404 concealment; downlevel peer compatibility refusal | T29, T30, T32 | IT-EDGE-SID-10 | Implemented |
