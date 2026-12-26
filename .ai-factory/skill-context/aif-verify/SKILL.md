# Project rules for aif-verify

> Maintained by `aif-evolve`. Last updated: 2026-12-02.
> Based on retained project patches through `2026-12-01-11.27.md`. Patch filenames below refer to `.ai-factory/patches/`.

## Choose evidence by the claim

For each changed promise, identify the entry point, actor, actual producer and observable result. Follow the diff to the current [engineering contract](../../../docs/CLAUDE.md) and its owning tests. Use the package scripts and [test infrastructure guide](../../../docs/system-analytics/test-infrastructure.md) to select the gate. Check that the suite was collected, the relevant case ran and the outer command exited cleanly. Scope the result to the checkout, runtime, provider and test surface exercised.

| Claim | Evidence to inspect |
| --- | --- |
| HTTP/SSE or external MCP changed | Exercise the actual wire and its documented accept/refuse variants. Inspect status, headers, JSON and event order. Run the contract validator. Build the MCP distribution, inspect `tools/list` names and schemas per credential profile, and exercise `tools/call` through the assigned command. |
| A graph, package role or tool produces a result | Install the relevant package/revision, pass its example through the real consumer, and assert the published result. Keep prompt bytes distinct from assistant output. A stubbed provider can prove transport and application behavior within its stated scope. |
| A feature works in the shipped topology | Inspect the consuming manifest, Dockerfile/Compose or installation path, environment, working directory, runtime version, startup wiring and supervisor/host identity. Check executable/readiness in the intended environment when that is the acceptance gate. |
| Config persists | Change or remove an existing value and read it through the real downstream consumer. Cover set, clear, omission/no-change and supported pre-change formats where their meanings differ. |
| A persisted invariant or migration works | Exercise the owning PostgreSQL or supervisor SQLite code. Upgrade populated predecessor data under its original schema and check replay, retained witnesses and actual query/lock behavior. Follow [database rules](../../rules/database.md) for the main and Brain lineages. |
| A screen or continuation works | Exercise authorized rendered rows, URL, actual outgoing request, result and relevant keyboard/scroll behavior. Include back/forward, delayed or failed responses, retry, stale cursor and EN/RU when affected. Check the first intentional action after hydration. |

## Distinguish admission, execution and effects

- For a queued source, retain its accepted identity. Verify Run binding, actual assigned host/session and first command before claiming dispatch. Validate the selected runner, source, revision and digest at the consumer. Test replay/restoration after the mutable source changes or disappears, including compatible legacy receipts. A local package installation, simulated provider or returned PR URL has the scope of its actual receipt.
- For host placement, compare the selected host to the command's original assignment, epoch, host and session. Exercise the refusal when only the local supervisor is ready and replay after preference changes. For an adapter resume claim, prove the pinned adapter accepts another real prompt on that session. For an exposed package skill, read its advertised materialized path through the configured filesystem tool.
- For termination and recovery, distinguish prompt success, canonical event, applied result, Run status, business effect and physical resource disposition. Assert the retained result or exact refusal as well as status. Exercise missing/late evidence, genuine failure and the correct recovery owner. For a claimed stand action or publication, verify its effect through the target and original intent identity when required.
- For permission delivery, verify the host reason, incarnation and same-answer replay alongside HTTP status. A legacy reason-less 410 preserves the answer and leaves Run settlement to its owner. Check checkpoint/resume, confirmed non-pending and retryable delivery against the [HITL contract](../../../docs/system-analytics/hitl.md).
- For data exposure, use a positive accessible control and a withheld or revoked source. Verify raw wire, browser/RSC payloads and public diagnostics across relevant views. Check safe fields remain useful and bounded in UTF-8 bytes. A test that fails at authentication or fixture setup cannot prove a later visibility guard.
- For release or hosted acceptance, record the exact revision, artifact/tag, platform and run or target receipt required by that gate. Preserve a failed frozen run independently of a later focused green. Report unexecuted required gates explicitly. Inspect current build artifacts, deployed tool enumeration or exact hosted result only within the requested verification scope.

Evidence: `2026-11-03-17.46-launch-transport-lineage.md`, `2026-11-04-13.32.md`, `2026-11-09-08.27.md`, `2026-11-10-11.08-native-output-fence.md`, `2026-11-21-20.43.md`, `2026-11-21-21.17.md`, `2026-11-23-10.56.md`, `2026-11-26-12.06.md`, `2026-11-30-12.58.md`.

## Make race and recovery checks discriminate

- Seed the states the actual writer can produce. Use genuine source admission, grant, allocation and original command identity. Keep a negative fixture able to reach its specific guard. Map each requirement or displaced assertion to the named test and observable effect that owns it. When another path could produce the same result, use a contrasting control or confirm a targeted mutation makes the assertion fail.
- Interleave at the real contested DB row, lease, file-copy boundary, transport or provider. Prove both racers reached the intended operation. Exercise both arrival orders, stale completion, expiry/renewal, response loss and same-key/different-content when applicable. Use the actual transaction connection and ensure the registered worker participates. Recheck the losing path has zero forbidden effects.
- For asynchronous ownership, await the relevant durable event or registered worker and inspect the exact principal, generation, attempt and command. Exercise both original failure and cleanup failure. Always release controlled gates in `finally`. Join workers, queued successors, pool closures and stream subscriptions before retiring their resources.
- For process claims, distinguish the gate PID from the adapter, account for descendants and confirm actual native retirement. For cleanup, inspect survivors before the outer safety sweep. For filesystem tests, keep user files and unrelated owners intact and retire linked worktrees before their parent repositories. Preserve failure evidence when quiescence is unconfirmed.
- For a bounded reader, seed ties, oversized records, more than one page and changed or revoked rows. Verify traversal IDs and serialized byte limits. For a background sweep include poison rows, wrap and new arrivals. For a hot query, inspect the actual query plan and data distribution. Keep performance measurements distinct from deterministic correctness assertions.

Evidence: `2026-11-02-18.14.md`, `2026-11-03-14.20.md`, `2026-11-04-01.29.md`, `2026-11-06-15.37.md`, `2026-11-09-10.58.md`, `2026-11-09-14.12.md`.

## Check the final evidence

- Reconcile affected current docs, diagrams, schema examples, route refusals, public EN/RU instructions and generated contracts against the implementation. Check both missing and obsolete fields. Preserve historical decisions, immutable data and as-run evidence. Recheck ADR numbers, journal ordering and migration names at integration against the actual base.
- Run read-only `exec eslint --quiet .` (not mutating `pnpm lint`) across changed packages to confirm presentation-DB and strict `import-x/no-cycle` guards hold, and execute any affected source-sensitive unit guard (`runtime-data-boundary-inventory`, `diagnostics-freshness`, `confidence-advisory`, `crash-recover-budget-write-sites`, `i18n-client-namespaces`, `b-scope-compliance`, `color-tokens`, `tool-contract`).
- Reuse the appropriate repo wrapper for Postgres, compiled MCP, real-supervisor or Playwright tests. Keep production browser and integration invocations sequential when they serve or rebuild the same checkout's `.next`. Check the dependency tree and selected Node runtime before attributing a failure. Keep any alternate baseline isolated.
- Verify named cases, phase traces, natural exit, errors after final assertions and owned cleanup. Check strict reports against their canonical manifest and unchanged consumer names. Report whether a result covers a focused regression, full local lane, provider qualification, or hosted CI. A change to a previously untested branch or a skipped case stays visible as such.
- When a platform, compatibility cell or time/heap budget is an acceptance criterion, use its workflow command, actual payload and case roster. Keep preflight, build reuse receipts, per-case timings and full elapsed time distinct. Check the hosted target separately and recompute metrics on the final tested revision.

Evidence: `2026-11-02-09.30.md`, `2026-11-06-16.56.md`, `2026-11-09-12.24.md`, `2026-11-10-11.32-review-fixture-query-lock.md`, `2026-12-01-11.27.md`.
