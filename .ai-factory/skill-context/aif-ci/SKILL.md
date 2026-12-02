# Project rules for aif-ci

> Last updated: 2026-12-02
> Based on: the 223-patch evolution batch and the checked-in GitHub Actions workflow.

### Change the job that owns the claim

Start at the event, job condition and package script in the [CI workflow](../../../.github/workflows/ci.yml). The Docker-free lane deliberately points Docker at an unavailable endpoint. The Web integration remainder uses the `integration` PR label. The required A/B and browser jobs select their own cases. When changing selection, verify exact case ownership and report which job ran at the tested revision. [Docker-free suite selection](../../patches/2026-11-02-15.58.md) · [Required integration coverage](../../patches/2026-11-26-19.03.md)

### Preserve qualification evidence

For partitioned isolation, validate the exact disjoint files and case names and bind each receipt to its report hash, source, workflow run, attempt, platform and runtime. Include teardown and upload outcomes. Preserve raw failure diagnostics separately so they cannot satisfy the combined success check. Use the [evidence validator](../../../scripts/isolation-ci-evidence.mjs) and its workflow tests when changing aggregation. [Isolation job evidence](../../patches/2026-10-20-15.06.md)

### Budget the production build and teardown

For a real-Web or browser lane, charge cold setup to the invocation, reserve time for teardown and diagnostics, and verify the build identity actually served. Run suites that replace the same checkout's `.next` output sequentially through server shutdown, or use independent build directories supported by the harness. A build lock alone protects only the build step. Measure the failing phase before increasing a deadline or heap limit. [Build reuse](../../patches/2026-11-23-00.38.md) · [Concurrent builds and readers](../../patches/2026-12-01-11.27.md)

### Verify the executable shipped to the host

For a change to MCP tool names, input schemas or profile membership, build `@maister/mcp` and run `pnpm --filter @maister/mcp verify:stdio-contract`. The production image check must invoke the packaged command as shipped. A deployment using a custom facade command needs evidence from that exact executable on the assigned host. [Packaged MCP contract](../../patches/2026-11-21-21.17.md)
