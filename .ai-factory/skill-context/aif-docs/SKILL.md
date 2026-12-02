# Project rules for aif-docs

> Maintained by `aif-evolve`. Last updated: 2026-12-02.
> Based on the existing project rules and the 223 patches after the September evolution. Source IDs below are filenames in `.ai-factory/patches/`.

## Rules

### Choose the document its readers use

- In the skill's documentation-index step, register new, moved and retired engineering articles in the owning index named by `docs/CLAUDE.md`. Update the root `AGENTS.md` map only when a stable entry point or its owner changes.
- For public product pages, follow `site-docs/AGENTS.md` and update both language trees in `site-docs/docs.json` when navigation changes. Preserve prerequisites, supported roles, lifecycle states, recovery and success criteria in both languages. Check translations against the canonical state machine and the actual controls.
- Preserve dated findings and qualified evidence at their original revision. For ADRs, follow the hub's amendment and supersession rules. When a qualified spec changes, retain its original digest and record the reason and new digest through its amendment mechanism. Current sequencing belongs in the roadmap.

**Sources**: `2026-06-27-17.08.md`, `2026-07-07-11.40.md`, `2026-11-15-14.30.md`, `2026-11-26-19.03.md`.

### Derive implemented behavior at the owning boundary

- For each status or guarantee, locate the writer, state predicate, transaction, runtime control or test that enforces it. Trace readers before declaring a transition terminal. Mark a designed transition individually if the surrounding flow already ships. Distinguish command acceptance, execution, result validation and publication. State what a positive or negative response proves and what the caller can do next.
- After a status or ownership change, search the old term, ADR number, table cells, link anchors and line-wrapped prose. Reconcile the applicable analytics, diagrams, screens, error reasons, live operator instructions and API operation descriptions. Check the destination of each cross-reference. Use checkout source for current defaults, topology and runtime versions.
- For operational recovery that removes resources, document how to identify the specific resource and confirm its terminal state before removal. Name the component that owns preparation, migration, cleanup or retry, and the durable state an operator can observe.

**Sources**: `2026-07-27-09.30.md`, `2026-08-01-09.09.md`, `2026-11-15-08.08.md`, `2026-11-24-00.36.md`, `2026-11-28-12.07.md`.

### Trace both sides of each changed contract

- Compare the specific OpenAPI operation and referenced components with the handler's accepted parameters **and** actual success and refusal responses. Check per-credential variants, nullability, redaction, HTTP status and allowlisted reasons. Follow a changed stored representation through every outward reader. For MCP check the tool description, JSON Schema, REST mapping and catalog membership for the affected credential. Build the facade and run `pnpm --filter @maister/mcp verify:stdio-contract` for a changed tool catalog.
- For event changes, check the producer, durable event, live/replay reader and rendered state against AsyncAPI. Give separate cursors or receipts their actual meaning. For Flow DSL changes, compare the validator, `web/lib/flows/flow-dsl-grammar.ts`, shipped prompt or skill, layout examples and existing drift checks.
- For schema changes, look up both the SQL and Drizzle identifiers. Check actual DDL, cascades, indexes, the domain ERD and generated DBML. An application-level enum change warrants a migration claim only when the database definition changed.

**Sources**: `2026-07-01-11.19.md`, `2026-07-16-15.20.md`, `2026-11-20-13.07.md`, `2026-11-20-22.49.md`, `2026-11-21-21.17.md`.

### Verify what the documentation claims

Use the scripts in `package.json` and the workflow that invokes them. For engineering docs the CI command is `pnpm validate:docs:all`. For wire contracts also run `pnpm validate:contracts`. Check changed public pages with the Mintlify validate and links scripts in `site-docs/package.json`. When a requirement matrix cites a test, verify the named suite invokes the claimed behavior and asserts the stated outcome. Record the checkout, artifact, platform and evidence actually exercised when publishing qualification or performance results.

**Sources**: `2026-11-28-12.07.md`, `2026-11-29-13.37.md`, `2026-11-30-11.32.md`.
