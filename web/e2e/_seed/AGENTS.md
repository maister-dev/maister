# Browser data

- Use `pnpm --filter maister-web test:e2e <spec> --list` to check project and setup selection. Run again without `--list` to exercise Chromium. Use the owning browser command for specialized projects.
- Let `e2e/run.ts` own PostgreSQL, migration and seed children, worktrees and the Web build. Never point the seed at a developer database. Serialize runs sharing this checkout.
- Compose domain sets like `users.ts` and `spaces.ts`. Return narrow typed handles. Keep mutable records independent. Include the auth setup in selection checks and preserve the native ledger boundary.
- Use role or label locators and wait for a receipt or visible result. Keep EN/RU, authorization and recovery assertions in their owning journeys.
