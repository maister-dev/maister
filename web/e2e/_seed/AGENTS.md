# Browser data

- Use `pnpm --filter maister-web test:e2e <spec> --list` to check project and setup selection. Run again without `--list` to exercise Chromium. Use the owning browser command for specialized projects.
- Let `e2e/run.ts` own PostgreSQL, migration and seed children, worktrees and the Web build. Never point the seed at a developer database. Serialize runs sharing this checkout.
- Resolve auth and runtime files via `browserStatePath` in `state.ts`. Let Playwright collect real project and setup dependencies. Run native specialist specs one at a time.
- Register the collecting project/spec and its shared reads in `../browser-fixture-profiles.ts`. Register each shared writer in `seed-selected.ts` and parse its required fields in `fixtures.ts`. Include indirect SQL dependencies. Verify both focused and mixed selections in a real browser.
- Use `insertUnpinnedFlowRun` only for existing unpinned history. Supply the exact task, step, status and version. Keep the session and workspace explicit. Exercise new admission through production entry points.
- Compose domain sets like `users.ts` and `spaces.ts`. Return narrow typed handles. Keep mutable records independent. Include the auth setup in selection checks and preserve the native ledger boundary.
- Follow `output-repair.ts` for a mutable review. Create its Run and HITL request per execution. Use `scenarioNamespace(testInfo)` for case-owned rows or `activeMemberForCase(test.info())` for a new member. Share immutable references only.
- For company grants call `signInIsolatedAdmin(page)` and grant only the required actions to that ID. Use `seedInstallationBinding` with a case-owned agent stem for an installation specialist.
- For Space publications use `deliveryProjects(test.info())` for separate task counters and a second visible origin. For mutable workspace projects follow `active-workspaces.ts`. Use a test-scoped Playwright fixture, provision only the requested Run kind and dispose by ID even after partial setup.
- Use role or label locators and wait for a receipt or visible result. Keep EN/RU, authorization and recovery assertions in their owning journeys. Leave lookup popovers by keyboard and verify closure before focusing the next field.
- When a real launch can create protected commands, follow `plan-review.ts`. End the Run through its lifecycle API, verify the persisted state and let invocation teardown remove the database. Cascading project deletes can violate command retention.
