import { mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import {
  registerRoot,
  type Invocation,
} from "@/test-support/process-invocation";

export async function createBrowserState(
  invocation: Invocation,
): Promise<string> {
  const root = await mkdtemp(path.join(await realpath(tmpdir()), "mai-e2e-"));

  try {
    await registerRoot(invocation, root, "browser-state");

    return root;
  } catch (error) {
    try {
      await rm(root, { recursive: true });
    } catch (cleanupError) {
      throw new AggregateError(
        [error, cleanupError],
        "Browser state registration and cleanup failed",
      );
    }
    throw error;
  }
}
