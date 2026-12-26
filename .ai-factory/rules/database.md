# Database rules

These rules apply to the Web control plane's PostgreSQL storage. The [database reference](../../docs/database-schema.md) and [domain ERDs](../../docs/db/README.md) describe its entities, constraints and read paths.

## Clients and queries

- Use Drizzle with strict typed `Db` and the pool managed by [getDb()](../../web/lib/db/client.ts), configured through `DB_URL`. Pass the caller's transaction handle through helpers that participate in its claim. Background workers that outlive the transaction need a durable database handle. Keep Drizzle queries and `getDb()` out of presentation files (`web/app/(app)/**`, `web/components/**`), placing read models in `server-only` modules under `web/lib/queries/` (strictly acyclic) or `web/lib/<domain>/`.
- Group dependent state changes in one transaction with the owning lock, unique constraint or compare-and-set predicate. Do external work outside the transaction. Use the owning domain's persisted intent and recovery rules when an operation spans stores.
- Model relations and hot-path reads with joins or bounded queries. Match indexes to actual predicates and ordering. For readers covered by the hot-path query plan contract in the database reference, verify the expected index with the existing PostgreSQL plan tests.
- Keep board state, Run lifecycle and result validity on their respective records. A task can have several Runs. Graph node execution is recorded in `node_attempts`. Preserve original snapshots and distinguish historical provenance from current authorization.
- Keep secrets in the representation defined by their domain, such as an `env:NAME` reference or an issued token's hash. Never put resolved provider credentials or plaintext bearer tokens in Run snapshots, audit rows or query logs.

## Schema and migrations

- For the main lineage, edit the owning domain module under [web/lib/db/schema/](../../web/lib/db/schema/) (re-exported by [schema.ts](../../web/lib/db/schema.ts); intentionally omits `"server-only"` for Drizzle CLI) and use `pnpm --filter maister-web db:generate`. Review the new SQL, journal and snapshot together. Append a forward migration for changes to already published schema.
- When testing an upgrade, seed historical rows under the predecessor's writer contract. Before exercising current writers, declare the [current capability](../../web/lib/db/writer-capability.ts) on each independent fixture connection that requires it. Exercise admission and authorization through their normal guards.
- For a migration CLI that changes PostgreSQL session settings, inspect the settings on the connection executing the DDL. Distinguish a lock wait or statement timeout from the whole upgrade deadline. For transaction-local settings, check restoration on the pooled connection after commit and rollback. [Migration qualification](../../docs/system-analytics/company-brain-specialists-qualification.md)
- The [Brain lineage](../../web/lib/db/brain-migrations/) owns hand-authored SQL and a separate ledger. Update [its Drizzle mirror](../../web/lib/brain/schema.ts) with schema changes. Apply `db:migrate` before `db:migrate:brain` against the intended PostgreSQL database with pgvector. `db:check` verifies the deployment's migration state.
- After rebases or renumbering, check the SQL files, unique tags, strictly increasing journal indices and timestamps in each lineage and the latest main snapshot. An earlier or equal `when` can make an incremental upgrade skip an entry. See the [migration journal checks](../../web/lib/db/__tests__/migration-journal-integrity.test.ts).
- Preserve supported existing rows during upgrades. Exercise changes to migration ordering, cutovers or data backfills on a populated predecessor as well as a fresh database. Use the repository's [isolated test database harness](../../docs/system-analytics/test-infrastructure.md).
- Regenerate the consolidated ERD with `pnpm --filter maister-web db:erd` when schema changes affect it. Verify with `pnpm --filter maister-web db:erd --check`.
