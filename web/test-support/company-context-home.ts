import { rm } from "node:fs/promises";

import { vi } from "vitest";

import { mkdtempReal } from "./worktree-test-root";

/** Register before DB startup so failures during setup still release the home. */
export async function createCompanyContextHome(
  resources: AsyncDisposableStack,
  prefix: string,
): Promise<string> {
  resources.defer(() => {
    vi.unstubAllEnvs();
  });
  resources.defer(() => {
    vi.restoreAllMocks();
  });
  const root = await mkdtempReal(prefix);

  resources.defer(() => rm(root, { recursive: true, force: true }));

  return root;
}
