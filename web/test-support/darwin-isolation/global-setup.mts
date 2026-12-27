import type { TestProject } from "vitest/node";

import { startMainPostgresTestDbTemplate } from "@/test-support/pg-container";

/** Start one immutable migrated PostgreSQL template for the entire Darwin suite.
 * Each test case still allocates and drops its own fresh writable clone. */
export default async function setup(
  project: TestProject,
): Promise<() => Promise<void>> {
  const template = await startMainPostgresTestDbTemplate({
    databaseName: "darwin_native_template",
  });

  project.provide("darwinNativeTemplate", template.descriptor);

  return async () => {
    await template.stop();
  };
}
