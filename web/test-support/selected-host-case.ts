import type { StartedPostgresTestDb } from "./pg-container";

import { rm } from "node:fs/promises";

import { onTestFinished, vi } from "vitest";

import { startMainPostgresTestDb } from "./pg-container";
import { mkdtempReal } from "./worktree-test-root";

type SelectedHostCase = Readonly<{
  database: StartedPostgresTestDb;
  root: string;
  resources: AsyncDisposableStack;
}>;

/** One repository and database per case. Enrolment and fault windows stay local. */
export async function withSelectedHostCase(
  databaseName: string,
  execute: (scope: SelectedHostCase) => Promise<void>,
  startDatabase: typeof startMainPostgresTestDb = (options) =>
    startMainPostgresTestDb(options),
): Promise<void> {
  const resources = new AsyncDisposableStack();

  // Vitest records a failed disposer alongside the first assertion or setup fault.
  onTestFinished(() => resources.disposeAsync());
  const root = await mkdtempReal("selected-host-");

  resources.defer(() => rm(root, { recursive: true, force: true }));
  const database = await startDatabase({ databaseName });

  resources.defer(() => database.stop());
  resources.defer(() => {
    vi.unstubAllEnvs();
  });
  await execute({ root, database, resources });
}
