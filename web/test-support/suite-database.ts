import type { PostgresTestDbTemplate, StartedPostgresTestDb } from "./pg-container";

import { afterAll, onTestFinished } from "vitest";

/** Register at suite definition. Only selected cases pay for the template. */
export function suiteDatabase(
  start: () => Promise<PostgresTestDbTemplate>,
): () => Promise<StartedPostgresTestDb> {
  let template: Promise<PostgresTestDbTemplate> | undefined;

  afterAll(async () => {
    if (template) await (await template).stop();
  });

  return async () => {
    template ??= start();
    const database = await (await template).createDatabase();

    onTestFinished(database.stop);

    return database;
  };
}
