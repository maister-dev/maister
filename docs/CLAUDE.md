# MAIster engineering documentation

Use this directory for product intent, engineering contracts and their implementation status. Check the current source when documenting behavior. When a change alters a supported contract, update the affected documentation and executable contract together. The public EN/RU user documentation has its own [authoring rules](../site-docs/AGENTS.md).

## Find the owning document

| Subject | Where to edit |
| --- | --- |
| Product goals, users, use cases | [Vision](VISION.md) and [product view](PRODUCT_VIEW.md) |
| Components and their boundaries | [Architecture](architecture.md) |
| Accepted technical decisions | [ADR hub and editing rules](decisions.md) |
| REST, SSE, external protocols | [API contracts](api/) and [external references](api/external/README.md) |
| Schema, generated consolidated ERD, and per-domain ERDs | [DB index](db/README.md) and [schema reference](database-schema.md) |
| Behavior, invariants, failure modes and traceability | [System analytics index](system-analytics/README.md) |
| Screen layout, navigation and interaction | [Screen index, classification and template](screens/README.md) |
| Setup, configuration, errors, supervisor operations | [Getting started](getting-started.md), [configuration](configuration.md), [error taxonomy](error-taxonomy.md), [supervisor](supervisor.md) |
| Historical plans or measurements | [Design plan index](plans/README.md), [product briefs](pv/), [spikes](spikes/) and [design archive](superpowers/) |

## Rules

### R1. Format whitelist

Use Markdown, fenced Mermaid, and YAML for authored engineering documentation. The consolidated ERD is generated DBML. The [Russian operator manual](ru/manual/) includes screenshots and assets for its own publishing workflow. A new engineering documentation format requires an ADR.

### R2. Mermaid is the only authored diagramming language

Introduce each diagram with a sentence explaining its purpose. Use Mermaid C4 for the top-level views in `architecture.md`. Choose the appropriate Mermaid diagram for a domain flow, state machine or entity relationship. Keep one concept per diagram, split large graphs (about 25 nodes), and keep each block under the renderer's 50,000-character limit. Run the repository validator before committing.

Generate the consolidated [db/erd.dbml](db/erd.dbml) from the Drizzle schema with `pnpm --filter maister-web db:erd`. Hand-author per-domain ERDs in Mermaid.

### R3. API contracts are OpenAPI 3.0.3 (REST) or AsyncAPI 2.6.0 (events)

Use an OpenAPI YAML document per logical HTTP service and AsyncAPI YAML per cross-boundary event channel set. External API excerpts describe the surface MAIster consumes. The [external reference index](api/external/README.md) defines when to add one. When adding a validated service or channel, include it in the [contract validator](../scripts/validate-contracts.mjs). Verify payloads, route behavior, and the affected contract together.

### R4. The ADR template is the only way to record decisions

Follow the template and editing rules in the [ADR hub](decisions.md). A new decision needs the next sequential record, its stub, and the index entry. Preserve accepted decision text and anchors. Record compatible deltas as dated amendments and changed direction in a superseding ADR.

### R5. Process and domain description structure

For each domain article under `system-analytics/`, use these sections in order.

1. **Purpose** defines the domain and its boundary.
2. **Domain entities** names its entities and links to the ERD for persisted ones.
3. **State machine** shows transitions, where applicable.
4. **Process flows** diagrams the end-to-end scenarios. For operation-driven domains a state-and-action matrix can describe the transitions and flows.
5. **Expectations** specifies testable guarantees under R5a.
6. **Edge cases** names failure and boundary modes, with the relevant error codes.
7. **Linked artifacts** points to source, contracts, schema, and decisions.

Place any detailed subcontracts between Process flows and Expectations. Keep traceability matrices linked to their owning articles and tests when the domain has requirement IDs.

### R5a. Expectations section fill-in rules

Use at most 12 top-level bullets, one testable invariant per bullet. Use the actual field, transition, error-code, and configuration names. Cover applicable uniqueness, authority, concurrency, idempotence, retry, recovery, and persistence guarantees. Keep exceptional behavior under Edge cases. Split the domain when its independent expectations exceed the cap.

### R6. Implementation status is explicit

Use **Implemented** for behavior in this checkout, **Designed** for an accepted contract awaiting implementation, and **Phase 2** for possible later work. Record a qualification claim with the actual environment and acceptance evidence. Use milestone numbers in planning and history. Keep dated plans and measurements labelled with their status.

### R7. Cross-reference, do not duplicate

Link to the owner of a contract. Register each new domain article, ERD, screen, or design plan in its directory's README. For screens, follow the template and link to the behavior owner under `system-analytics/`. Keep the list of screen and domain files in their indexes.

### R8. Russian and English

Write engineering documentation in English. Operator material in Russian belongs in [ru/](ru/README.md). Public bilingual product guides belong in [site-docs/](../site-docs/AGENTS.md).

### R9. Surgical edits

Keep edits tied to the changed behavior or documentation request. Use the tracked document-defect TODO in the [ADR hub](decisions.md) for unrelated documentation defects identified during the work.

## Validation

Run from the repository root.

- `pnpm validate:docs` checks changed engineering docs, canonical indexes and generated ERD drift.
- `pnpm validate:docs:all` is the CI documentation gate. It checks the whole tree, exercises the validators, and checks the configured requirement-coverage groups.
- `pnpm validate:contracts` checks the registered OpenAPI and AsyncAPI contracts, generated schema parity, adapter mirrors, and the associated requirement-coverage groups.

The [root scripts](../package.json) and [CI workflow](../.github/workflows/ci.yml) define the precise gate membership.
