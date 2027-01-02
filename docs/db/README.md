# Database — ERDs

Entity-Relationship views of the MAIster schema. Source of truth for column
shape and constraints is the Drizzle schema — `web/lib/db/schema.ts` (main
lineage) plus `web/lib/brain/schema.ts` (Brain lineage, ADR-122); the prose
reference is [`../database-schema.md`](../database-schema.md).

Two kinds of view live here (ADR-159):

- **Consolidated** — [`erd.dbml`](erd.dbml), **generated** from both Drizzle
  lineages and drift-gated by `pnpm validate:docs`. Never hand-edit it;
  regenerate with `pnpm --filter maister-web db:erd`. [`erd.md`](erd.md) is
  its wrapper (how to view/regenerate).
- **Per-domain** — hand-maintained Mermaid `erDiagram`s, one file per domain.
  If a domain diagram disagrees with the Drizzle schema, the schema wins —
  open a PR to fix the ERD.

Database invariants enforced in SQL — guard functions and their triggers — are
redefined across many migrations, so the effective body is whatever the last
migration wrote. `web/lib/db/canonical/` holds that effective definition, one
file per function plus `_triggers.sql`, **generated** from a freshly migrated
main + Brain database. Review a guard there, not in migration history. After a
migration that adds, replaces or drops a function or trigger, regenerate with
`pnpm --filter maister-web db:canonical-sql`; the integration test
`lib/db/__tests__/canonical-sql.integration.test.ts` (or `db:canonical-sql
--check`) fails on drift.

Stage D adds the host registry, request and placement ownership, and the committed inventory revision in the main lineage. The current [enrollment](../system-analytics/execution-host-enrollment.md), [placement](../system-analytics/execution-host-placement.md) and [inventory](../system-analytics/execution-host-inventory.md) contracts identify which table and writer own each transition.

## Files

| File | Scope |
| ---- | ----- |
| [media-domain.md](media-domain.md) | Publication seals, staged uploads and retention. Application behavior is tracked in the domain contract. |
| [`ai-output-repair.md`](ai-output-repair.md) | Implemented (`0544`, [ADR-252](../decisions/adr-252.md)): `node_attempts` output-repair metadata/snapshot/resume constraints and `hitl_requests.session_policy` (no SQLite bump; stays v31). |
| [`task-launch-domain.md`](task-launch-domain.md) | Implemented: immutable launch intents, ordinary reservations and preparation ownership. |
| [`agent-activity-domain.md`](agent-activity-domain.md) | Implemented: frozen history, incidents, trigger attempts and retry ownership. |
| [`project-agent-conversations.md`](project-agent-conversations.md) | Implemented: assignment witnesses, private turn ownership, change receipts and cleanup. |
| [`task-qualification-domain.md`](task-qualification-domain.md) | Implemented: qualification inputs, immutable assessments and delivery admission. |
| [`operational-agents-domain.md`](operational-agents-domain.md) | Implemented: frozen operational contracts, terminal/baseline/cleanup facts and per-reader acknowledgements. |
| [`erd.dbml`](erd.dbml) | Generated consolidated ERD across all tables of both lineages (ADR-159). |
| [`erd.md`](erd.md) | Wrapper for the consolidated ERD: view/regenerate instructions. |
| [`projects-domain.md`](projects-domain.md) | Projects + Executors + Flows. |
| [`runs-domain.md`](runs-domain.md) | Tasks + Runs + Workspaces + scratch-run tables. |
| [`hitl-domain.md`](hitl-domain.md) | HITL Requests + review-comment threads (ADR-072) + form-schema shape. |
| [`artifacts-domain.md`](artifacts-domain.md) | Typed artifact instances + projection cursors. |
| [`assignments-domain.md`](assignments-domain.md) | Flow roles, actors, assignments, and assignment events (ADR-040). |
| [`capabilities-domain.md`](capabilities-domain.md) | Capability records + git-pinned imports + materialization plan column (Implemented). |
| [`domain-events.md`](domain-events.md) | Domain-event outbox: `domain_events` fact log + per-consumer cursors (ADR-086, Implemented). |
| [`agents-domain.md`](agents-domain.md) | Platform-agent tables: `agents` catalog, `agent_project_links`, `agent_schedules` (ADR-089/090). |
| [`brain-domain.md`](brain-domain.md) | Project Brain lineage tables (ADR-122/127/128). |
| [`evaluations-domain.md`](evaluations-domain.md) | Evaluation Lab tables (ADR-142..147, ADR-150). |
| [`integrations-domain.md`](integrations-domain.md) | Project tokens + token audit log. |
| [`scheduler-domain.md`](scheduler-domain.md) | Scheduler jobs + run schedules + scheduled task launches (ADR-060/071, ADR-139). |
| [`execution-hosts-domain.md`](execution-hosts-domain.md) | Execution-host placement/command tables (ADR-166, Implemented) plus Stage B event streams, canonical events, session incarnations, consumer cursors, import lanes, and ingest failures (ADR-167, migrations `0131`–`0132`, Designed). |
| [`execution-isolation.md`](execution-isolation.md) | PostgreSQL 0545–0548 and SQLite v32–v34 store frozen policy, physical ownership, command expiry, private ACP checkpoint identity, cancelled setup compaction, and protected MCP companion scopes. Production protection remains disabled. |
| [`attention-domain.md`](attention-domain.md) | Attention plane: per-user activity read cursor + notification/web-push subscriptions (ADR-169/172, migrations `0163`–`0165`, Implemented). |
| [`librarian-domain.md`](librarian-domain.md) | Personal librarian: conversation, segments, messages, turns, context snapshots, operation ledger, cards, task links and statements, follow-up updates, memory and summaries, plus the librarian columns on shared tables (ADR-185..188, migrations `0183`–`0190`, Designed). |
| [`webhooks.md`](webhooks.md) | Webhook subscriptions + events outbox + deliveries + attempts (ADR-077). |

## Cardinality notation

Mermaid `erDiagram` cardinality symbols used throughout:

| Symbol | Meaning |
| --- | --- |
| `||--||` | One-to-one (mandatory both sides). |
| `||--o{` | One-to-many (mandatory parent, zero-or-more children). |
| `||--|{` | One-to-many (mandatory parent, one-or-more children). |
| `o|--o{` | Optional one to zero-or-more children. |

All FK relationships in MAIster are `||--o{` unless explicitly noted —
the parent is mandatory (NOT NULL FK), the children are zero-or-more.

## Cascade chain

Deletion policies include CASCADE, SET NULL and RESTRICT. Company identity/grants use RESTRICT. Project-owned Brain records and their local history cascade on project deletion; Brain never blocks that deletion. Operational evidence has a separately governed lifetime. See [`../database-schema.md#cascade-chain`](../database-schema.md#cascade-chain).

- [Company Brain persistence](company-brain-domain.md) — Native owner/revision/witness/confirmation persistence and additive lineage contract; specialist runtime slices pending.

- [Specialist assignment persistence](specialist-assignments-domain.md) — Designed company execution, durable inputs/context, responsibility and result links.

- [Stand operation persistence](stand-operations-domain.md) — Designed durable intents, target receipts, exclusion, permits and health verification.

- [Multi-project Spaces persistence](spaces-domain.md) — Implemented (`0420`–`0429`, ADR-229/230): Spaces, membership, discussions, isolated `space_librarian` turns, proposals/confirmations, review evidence, release qualification, claims and observations.

- [Identity, access, and OIDC federation persistence](identity-access-domain.md) — Implemented (`0430`–`0431`, ADR-231). Users, external accounts, provider-managed project memberships, logout revocations, replay tracking, and encrypted session hints.
