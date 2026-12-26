# Project rules for aif-fix

> Maintained by `aif-evolve`. Last updated: 2026-12-02.
> Based on retained project patches through `2026-12-01-11.27.md`. Patch filenames below refer to `.ai-factory/patches/`.

## Establish what failed

- For a review-fix request, account for each finding in the requested scope. Verify the triggering input, actor, reachable call path, mechanism and consequence against the checkout. Check the introducing change or newly reachable branch when regression provenance matters. Record a refuted finding with its evidence. A prescribed remedy, a historical patch and a prior “known flaky” label each need independent verification.
- Reproduce a behavior regression at its owning boundary before editing when feasible. Preserve the failing assertion and the specific refusal, observable effect or missing receipt. A suite that stopped during collection, migration, admission setup or teardown needs a different diagnosis. Keep a locally reproduced mechanism separate from the cause of an earlier production incident.
- Start with the actual producer. For an ACP usage discrepancy inspect a sanitized real adapter event and its canonical writer before changing the rollup. For an empty query, add production predicates one by one. For slow SQL, inspect the real query plan and data distribution. For a suite-only failure, check unresolved promises, shared refs, environment and test order before changing a product guard or timeout.

Evidence: `2026-09-03-16.10.md`, `2026-11-02-09.30.md`, `2026-11-04-02.05.md`, `2026-11-09-10.59.md`.

## Fix the shared mechanism

- Search for the faulty predicate, reader, writer or sink and classify reachable siblings. Include early-return branches, retry/recovery, SQL, fixtures and sibling HTTP/MCP/UI callers when they use it. A path validator also covers sibling inputs reaching the same filesystem operation. A correct policy helper can still receive an incomplete DTO. Prefer one enforceable owner and a required argument when every caller must pass the same fact. Keep intentional differences between Run kinds, historical reader versions and distinct authority domains.
- When a dormant guard starts firing, check its activation predicate, consumer assumptions and workarounds that depended on the old behavior. Preserve accepted selections and old serialized snapshots. Inspect the actual stored version. Correct a fixture through its normal source constructor and retain the original behavioral assertion. To test a provider fault, inject it at the provider.
- For an authority, lock, ownership or cleanup fix, enumerate what may already have happened before each error path. Recheck the original owner under the canonical lock immediately before destructive work and fenced settlement. An uncertain push, create or publication requires reconciliation against its durable receipt. A newer owner may already have taken over. Preserve the original typed cause if cleanup also fails and leave unfinished work with its recovery owner.
- When extracting or moving code out of a facade, update affected source-sensitive guards atomically — including [runtime-data inventory](../../../web/lib/execution-host/__tests__/fixtures/runtime-data-boundary-inventory.ts) (run its [suite](../../../web/lib/execution-host/__tests__/runtime-data-boundary-inventory.test.ts) with negative controls), `diagnostics-freshness.test.ts` + `host-diagnostics.md`, `confidence-advisory.test.ts`, `crash-recover-budget-write-sites.test.ts`, `color-tokens.test.ts`, `b-scope-compliance.test.ts`, and any Vitest mock seams targeting extracted leaf modules.
- Classify host refusals using the typed reason, incarnation and durable operation state. On permission delivery, a reason-less 410 from an older host preserves the saved answer for reconciliation. Inspect the [HITL contract](../../../docs/system-analytics/hitl.md) before changing who closes the row or settles the Run.
- Keep diagnostic output at the existing logger or typed error boundary. Preserve control-flow error types across redaction. Use allowlisted structured fields and bounded safe causes. Pure functions, client components, test-only fixes and declarative changes need no additional runtime log to satisfy the generic fix template.

Evidence: `2026-07-16-11.20.md`, `2026-11-03-17.45.md`, `2026-11-04-00.31.md`, `2026-11-04-14.12.md`, `2026-11-10-11.45-root-node-budget-activation.md`.

## Verify the repair

- Run the relevant owning scenarios and shared consumers with the original preconditions. For a race, hold the actual contested operation and reach it in both orders. For a browser recovery, assert the outgoing request and resulting state, including retry, focus or restored URL when affected. Use the project's existing proof at the correct layer. Compare failed, skipped and selected cases by name across reproducer and final run.
- Choose additional checks from the touched contract. Examples include `pnpm validate:contracts` for transport changes, `pnpm validate:docs:all` for engineering docs, a package build for distributed code, and owning package typecheck or lint for changed TypeScript. Use an independent baseline if attributing failures. Preserve user changes and do not stash or reset a shared checkout to obtain that baseline. State any remaining verification boundary.
- Resolve ADR or migration collisions against the integration target and its current journal. Classify each reference by feature, including anchors, prose and code comments. Preserve opaque persisted IDs and historical records. Recheck both lineages' applicable schema, SQL and journal rules and the main snapshot after integration. See the [database rules](../../rules/database.md).
- In the patch, record the smallest useful reproducer, the shared-owner search and its meaningful exclusions, actual results and remaining uncertainty. Redact source bodies, credentials and private environment details. Keep diagnostic transcripts outside enduring instructions.

Evidence: `2026-07-27-20.55.md`, `2026-11-04-03.22.md`, `2026-11-10-11.32-review-fixture-query-lock.md`, `2026-12-01-11.27.md`.
