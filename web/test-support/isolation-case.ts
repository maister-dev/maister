import type {
  PostgresTestDbTemplate,
  StartedPostgresTestDb,
} from "./pg-container";

import { onTestFinished } from "vitest";

import { declareCurrentTestDatabaseWriter } from "./pg-container";

/** Declare the isolation writer on the clone before any worker can borrow a connection. */
export async function startIsolationDatabaseCase(
  template: PostgresTestDbTemplate,
): Promise<
  Readonly<{
    database: StartedPostgresTestDb;
    resources: AsyncDisposableStack;
  }>
> {
  const resources = new AsyncDisposableStack();

  onTestFinished(() => resources.disposeAsync());
  const database = await template.createDatabase();

  resources.defer(() => database.stop());
  await declareCurrentTestDatabaseWriter(database);

  return { database, resources };
}
