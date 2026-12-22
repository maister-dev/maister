# Writing Web tests

- Start with the requirement and the observable outcome. Keep IDs and titles in collected test files. Check related scenarios before adding a case.
- Use `pg-container.ts`. Each independent case owns its writable DB. Register cleanup as soon as a resource exists. Stop clients and workers before the DB. Use templates only for measured compatible cohorts. Keep historical migrations, restart and process-death fixtures dedicated.
- Compose `execution-host-seed.ts`, `graph-run-seed.ts`, `agent-run-seed.ts` and `specialist-assignment-seed.ts`. State authority, revision, session and invalid-state conditions explicitly. Prefer production entry points.
- Use real Web, Supervisor or `startProductionFaultSuite` for transport and recovery. Use the fake host only for programmable in-memory behavior. Wait for the exact receipt or durable identity with a deadline. Report cleanup failures alongside the first fault.
- From the root run `pnpm --filter maister-web test:integration <package-relative-file> -t <title>`, then its full owner. See [test infrastructure](../../docs/system-analytics/test-infrastructure.md) for the gates.
