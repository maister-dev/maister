# Project rules for aif-review

> Maintained by `aif-evolve`. Last updated: 2026-12-02.
> Based on retained project patches through `2026-12-01-11.27.md`. Patch filenames below refer to `.ai-factory/patches/`.

## Ground each finding in the actual change

Use the requested staged diff, PR base or configured integration branch. For a diverged branch inspect the merge-base diff. Check the production caller, prior behavior, governing contract and concrete consequence before assigning severity. A helper name, comment, matching tag, historical plan or passing assertion is a starting point. Flag duplication when differing policies or independently maintained mirrors can change an actual outcome. Check shared classifiers at their call sites for missing fields, early exits and stale source projections.

## Trust and disclosure

- For a changed private read or mutation, follow authentication, minimal resource lookup, current authorization and validation to the actual read/write. Check wrong owner, changed grant, scope and source visibility. Reject cross-resource identifiers that disagree with server-owned identity and derive server-owned facts at the server. Scope authorization to the rows or external effect being changed. A task's origin, token scopes, writer capability or locator alone cannot establish present actor authority.
- Check cookie-backed mutation origin at its owning adapter and keep bearer/service authorization separate. For company, project and Space operations, distinguish execution eligibility, historical source/content disclosure, human authority and new publication to a destination with its own audience. Verify relevant checks again at disclosure or effect after an intervening wait.
- Review actual response variants, RSC client props, SSE, stored diagnostics and MCP output. Project allowed fields for each data class, validate bounds and keep raw SQL, private paths and authored content out of public errors. A positive grant should expose the authorized row while a forbidden row remains hidden under the documented refusal policy.
- Follow accepted paths and URLs to the final I/O operation, including sibling inputs, changed bytes, missing sources and linked ancestors. Compare content digests against the bytes actually copied, executed or published. Physical locking and cleanup need a canonical owner across path aliases. Preserve original logical allocation identities as historical evidence.

Evidence: `2026-11-03-14.20.md`, `2026-11-04-02.43.md`, `2026-11-07-12.12.md`, `2026-11-09-09.10.md`, `2026-11-30-12.58.md`.

## State, effects and recovery

- Trace each changed path through the authoritative writer. Concurrent operations sharing a cap, resource or ancestor must share an exclusion mechanism covering that invariant. Check every issuer, revoker, legacy writer and implicit FK lock. Revalidate under the lock, pass the transaction through helpers and inspect the affected row count before dependent effects. Atomic rename protects a complete file write; concurrent read/modify/write also requires ownership.
- Separate accepted intent, bound Run, dispatch, canonical event, application, usable result, settlement and physical cleanup. Ask which fact is recorded at each boundary. A response delivered twice, a lost acknowledgment or a new generation must reconcile against the original decision, exact immutable content, principal and attempt. No fresh key for a transport retry. A reused key with different content is a conflict. Preserve v1 and other supported historical byte representations.
- For DB plus Git, filesystem, host or other external effects, inspect failure immediately before and after the effect, lease expiry and takeover. Record the intent first. Fence the final write against the original owner after I/O. If the irreversible effect may have landed, reconcile its receipt before compensating. A host disappearance, process leader exit, timeout, old DELETE or successful prompt cannot prove process-tree retirement. Require the matching host's positive quiescence before release.
- For a parked turn, HITL deferred, disabled dependency or pending canonical application, identify who wakes, releases or settles it on timeout, restart, refusal and response loss. Check recoverable status and Run kind, durable deadline, cleanup failures and queued capacity promotion. Release a remote waiter on failed persistence or retain a replayable durable obligation. Avoid re-entry into the same single-flight resolver or scheduling work against an expired transaction.
- For background sweeps, check progress beyond a full page of ineligible rows, stale cursor writers, targeted wakes and arrivals around wrap. For temporal reads distinguish latest live attempt, event time and commit order from an older pass, insertion time or stale projection. For new limits trace activation and candidate selection through enforcement and recovery.
- For SSE ownership, trace the consumers across mount, hide, reconnect and unmount. Check how many connections stay open across tabs and what expensive reads run on a refreshed revision. Test cancellation at the navigation owner, including consumers with independent providers.

Evidence: `2026-10-31-15.23.md`, `2026-11-02-17.15.md`, `2026-11-03-12.18.md`, `2026-11-06-16.17.md`, `2026-11-09-07.49.md`, `2026-11-10-12.48.md`, `2026-11-30-12.35.md`.

## Consumers, contracts and tests

- For a Run status, error, nullable diagnostic or result change, enumerate reachable launchers, projectors, terminal writers, recovery, UI, SSE and public adapters. Check concerns independently, including slot release, retention, evidence visibility and promotion. For frozen inputs, trace every live and recovery reader and verify that removal of the mutable installation cannot substitute a different revision. For a disable operation, check recovery with the dependency already missing.
- For a wire change compare the producer and receiver with their actual OpenAPI/AsyncAPI, compiled MCP stdio or packaged grammar, including the negative variants, statuses and rendered examples. For a semantic change follow the current analytics and EN/RU copy to the source of truth. E.g., a generation's preparation failure alone cannot support a claim about the entire Run's model history. For migrations and decisions apply the [database rules](../../rules/database.md) and [engineering documentation rules](../../../docs/CLAUDE.md).
- Inspect tests for an admitted actor, realistic producer, typed refusal and an effect unique to the changed path. Check both permitted and refused outcomes. For concurrency, prove both participants reached the intended gate. For live lists, examine in-flight response ownership, stale and malformed continuations, result rows, focus and reader position after navigation. Raw passing totals, branch coverage and isolated mocks can miss a broken composition root, a stale distribution or a suite that never ran.

Evidence: `2026-11-02-15.58.md`, `2026-11-04-01.29.md`, `2026-11-06-22.19.md`, `2026-11-09-21.24.md`, `2026-12-01-11.27.md`.
