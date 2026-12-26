# MAIster project rules

Read the [repository map](../../AGENTS.md) and [project instructions](../../CLAUDE.md) first. Apply the [frontend](frontend.md), [backend](backend.md) and [database](database.md) rules to the parts a change touches.

## Working in the repository

- Use pnpm from the workspace root and the target package's scripts. Check the Node engines in [package.json](../../package.json) and the target package's manifest. Use that package's TypeScript and ESLint configuration.
- Follow existing module boundaries, strict TypeScript types, and ESLint `import-x/no-cycle` guards (`web/`, `supervisor/`, `mcp/`, `runtime/`). Never mask a dependency cycle with a fake dynamic `import()`. Justify any unavoidable `any` inline with `// FIXME(any):`. Keep comments in English and explain constraints that names and types cannot convey.
- Limit edits and formatting to the request. Look for existing owners and shared helpers before introducing another implementation. Pick the existing test lane that exercises the changed behavior, and run read-only lint (`exec eslint --quiet .`) rather than mutating `pnpm lint` during verification.
- Validate inputs at trust boundaries. Raise the domain's typed error and preserve its actionable code and safe context. Web uses `MaisterError` from [the shared error taxonomy](../../runtime/maister-error.ts).
- Use structured log fields. Keep credentials and resolved secret values out of logs, SSE payloads, client props and persisted diagnostics.
- When changing a public or cross-process contract, update its owning documentation and applicable wire schema. Use the [documentation guide](../../docs/CLAUDE.md) and [domain index](../../docs/system-analytics/README.md) to find them. Treat historical plans and patch reports as context and verify their claims against current code.
