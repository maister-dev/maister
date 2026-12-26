# MAIster web control plane

Read the [root operating rules](../CLAUDE.md) and the [Next.js instructions](AGENTS.md) before changing this package. Package scripts and dependency versions are in [package.json](package.json). The protected UI lives in `app/(app)/`, server actions alongside their routes, HTTP handlers in `app/api/`, and domain logic in `lib/`. Use the [screen index](../docs/screens/README.md) to find a surface and its behavior contract. Update the screen reference when that surface changes.

## Server and client boundaries

- Default to Server Components. Use `"use client"` at a boundary that needs state, effects, browser APIs, or client context. Keep secrets, database access, and Node-only modules on the server. Use strict TypeScript, the `@/` alias for cross-directory imports, and kebab-case filenames for React components. Prefer named exports.
- Presentation modules under `app/(app)/` and `components/` must not import `drizzle-orm`, runtime `@/lib/db/schema` tables, or `getDb()` directly (`import type` from `@/lib/db/schema` is permitted); call typed `server-only` read models under `lib/queries/` (strictly acyclic via `import-x/no-cycle`) or the owning domain service under `lib/` instead (enforced by the two-tier `@typescript-eslint/no-restricted-imports` rule in `web/eslint.config.mjs`). Keep heavy Run/Scratch loaders in persistent layouts so `?file=`/`?wb=`/`?diffview=` navigation does not re-run them.
- Authorize and validate input in the server action or route handler, then call the owning domain service. Expose known domain failures through `MaisterError.code`. The web tier uses the [execution-host layer](lib/execution-host/) for supervisor operations. Its local transport is `lib/supervisor-client.ts`. ACP processes belong to the supervisor.
- Reuse the Run page's stream provider for live inspectors and panels. Its hook shares an existing connection for the same Run. Render from the initial server snapshot and canonical updates. Connection loss affects the liveness indicator, independently of persisted Run status. [Run stream provider](components/runs/run-stream-provider.tsx)

## RBAC model

- Use [lib/authz.ts](lib/authz.ts) for the current account and named project/global actions. Auth.js provides the user ID. The guard reads the current account, role and password-change state from Postgres. A page redirect or hidden navigation item is insufficient authorization for a server operation.
- Derive a resource's owning project from server records before checking the action. `readBoard` and `readRepoFiles` grant different access. Company-owned work uses the corresponding company action and current source-access checks. Check the owning service for the authority required to disclose content or perform a mutation. [Identity and access](../docs/system-analytics/identity-access.md)
- Keep the shared Auth.js JWT configuration in `auth.config.ts`. The Node integration in `auth.ts` owns credentials and configured OIDC and GitHub providers, identity reconciliation, and DB-backed session refresh. The browser session carries an opaque reference when federated logout needs a provider token. [Auth.js configuration](auth.config.ts) · [Federation contract](../docs/system-analytics/oidc-federation.md)

## Localization and theme

- Update `messages/en.json` and `messages/ru.json` together. The request resolves locale from the locale cookie, then the request language, then English. Server Components use `getTranslations()`. Client Components import `useTranslations` directly from `next-intl` with a literal namespace.
- Keep the root client payload's minimal covering set in `i18n/client-namespaces.ts` when client usage changes. The scanner rejects unrestricted `useMessages()` and root or dynamic translation hooks in client code. [Client message contract](../docs/system-analytics/client-messages.md)
- Use the semantic tokens and dark variant in `styles/globals.css`. The root layout reads the theme cookie with a light default. Use the local `useTheme()` provider for changes and the shared `LocalTime` component for stored instants. [Root layout](app/layout.tsx) · [LocalTime](components/ui/local-time.tsx)

## Data-management page patterns

- Use HeroUI through the shared fields, buttons, modal, popover, filters and navigation components. Their Tailwind variants, dimensions, focus behavior, and documented exceptions live in the [shared UI reference](../docs/screens/components.md). HeroUI is the component kit. React Flow is a dedicated graph renderer. Use Shiki for repository files, the shared diff viewer for diffs, and CodeMirror for authored Flow editing. [Graph renderer](../docs/decisions/adr-039.md) · [Editor and diff stack](../docs/decisions/adr-066.md)
- Keep tables view-only. Use a modal or a dedicated edit page. Apply related changes through one operation and transaction. The admin Users screen demonstrates the full-width table, constrained form, and accessible edit dialog. For editable key/value rows use the existing shared editor. [Users table](components/admin/users-table.tsx) · [Edit modal](components/admin/user-edit-modal.tsx) · [Key/value editor](components/settings/key-value-rows.tsx)
- Put filters, tabs, page selection and shareable expansion in the URL. Filter on the fields users search. Use `NumberedPagination` when the reader supports numbered pages and a filtered total, and `CursorPager` for keyset readers. Keep forms narrow and allow wide tables to scroll on small screens.
- Inside a bounded panel or drawer, use a compact secondary continuation button. Guard repeat activation, show pending state, and hide the button on the final page. Preserve append or replacement semantics, focus, and retry in that surface.

## UI affordance conventions

- Prefer a recognizable Heroicon with an accessible name for compact actions. Add visible text for unfamiliar actions. Give destructive actions a distinct icon and danger tone after the primary and secondary actions. Show success with an accessible check glyph. Give failure and warning distinct glyphs or labels.
- Use the shared feedback provider for mutation results. Surface localized EN/RU messages and keep actionable validation at the field. A route boundary can present a recognized error code in a labelled diagnostic field. Use the shared confirmation dialog for destructive actions. While busy, block duplicate submission and dismissal, then restore focus. [Feedback components](components/feedback/)
- Label controls, announce asynchronous status, and use the shared skeleton for a busy route. For streams, present text as well as color and expose the reconnect action. The global stylesheet already supplies pointer cursors for enabled buttons.

## Testing

Use the `maister-web` package scripts so builds, typechecks, and test runs observe the shared-host concurrency settings. From the repository root, for example, use `pnpm --filter maister-web test:unit <file>` or `pnpm --filter maister-web test:e2e <spec>`. Choose the dedicated production, isolation, or live lane when the acceptance criterion requires it. [Test infrastructure](../docs/system-analytics/test-infrastructure.md)

- Build and unit checks run without Docker. For database-backed integration and E2E, use the [Postgres fixture](test-support/pg-container.ts) and the lineage the scenario needs. Start E2E through the package wrapper, which owns the ephemeral database, production web build, test processes, and teardown. Its [server logs](e2e/web-server.ts) are under the invocation directory.
- Give tests explicit host ownership. Use `fakeExecutionHosts` or `fakeGraphHosts` for domain-level execution or the health fixture for a readiness-only seam. Use the [real supervisor fixture](test-support/real-supervisor.ts) when exercising transport or process behavior. An unset test supervisor URL must never direct a test to a running development host. [Fake execution host](test-support/fake-execution-host.ts)
- Load a heavy route module once in a setup hook. Await the specific response, visible state, or fixture signal that proves the operation completed. A freshly loaded page can be in the DOM twice while React reveals the streamed content. Scope page assertions to the visible `main` and wait for the region before counting its descendants. [Work table E2E example](e2e/work-table.spec.ts)
- When mocking a compatibility facade (e.g. `@/lib/scheduler`, `@/lib/execution-host`), also mock any extracted leaf modules the subject imports directly (`@/lib/scheduler/{lock,capacity}`, `@/lib/execution-host/{client,assignments}`). When moving symbols, atomically update affected source-sensitive guards (`runtime-data-boundary-inventory.ts`, `diagnostics-freshness.test.ts` + `host-diagnostics.md`, `confidence-advisory.test.ts`, `crash-recover-budget-write-sites.test.ts`, `color-tokens.test.ts`, `b-scope-compliance.test.ts`).

### Integration lane load sensitivity

Diagnose the first failure, including setup, teardown and skipped serial cases. Compare the failing case on the change and its base under the same lane and settings. For a slow query, inspect the plan and row counts before attributing a timing change to host load. Record the revision, platform and scope of any rerun with the task evidence. [Query plan example](lib/execution-host/events/__tests__/lag-read-model.integration.test.ts)
