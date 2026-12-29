import type {
  PostgresTestDbTemplate,
  SharedPostgresTestDbTemplateDescriptor,
} from "@/test-support/pg-container";

import pino from "pino";
import { afterAll, beforeAll, inject } from "vitest";

import { startIsolationDatabaseCase } from "@/test-support/isolation-case";
import { connectSharedPostgresTestDbTemplate } from "@/test-support/pg-container";

declare module "vitest" {
  export interface ProvidedContext {
    darwinNativeTemplate?: SharedPostgresTestDbTemplateDescriptor;
  }
}

const logger = pino({ name: "darwin-isolation-database" });

/** Only the frozen schema is shared across native cases, never a writable database. */
export function registerNativeDatabaseTemplate(
  start: () => Promise<PostgresTestDbTemplate>,
): (scenario: string) => ReturnType<typeof startIsolationDatabaseCase> {
  let template: Promise<PostgresTestDbTemplate>;

  beforeAll(async () => {
    const shared = inject("darwinNativeTemplate");

    template = shared
      ? connectSharedPostgresTestDbTemplate(shared)
      : start();
    await template;
  }, 300_000);
  // Join a pending container start even if the setup hook exceeded its deadline.
  afterAll(async () => (await template)?.stop());

  return async (scenario) => {
    const scope = await startIsolationDatabaseCase(await template);

    logger.info(
      {
        scenario,
        databaseName: new URL(scope.database.databaseUrl).pathname.slice(1),
        containerId: scope.database.container.getId(),
      },
      "assigned native Darwin database clone",
    );

    return scope;
  };
}
