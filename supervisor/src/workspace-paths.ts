import { mkdir } from "node:fs/promises";
import { join } from "node:path";

import { workspaceEvidenceDigest } from "../../runtime/workspace-prepare";

import {
  assertCanonicalDirectoryNoFollow,
  operationalPathUnsafeError,
} from "./workspace-file-root";
import { isUnderRoot } from "./workspace-roots";

export type SetupAllocation = Readonly<{
  stateDir: string;
  storeId: string;
  runId: string;
  handle: string;
  generation: number;
}>;

/** Group all setup owners and their locks under the retained workspace generation. */
export function protectedFlowSetupDirectory(allocation: SetupAllocation): string {
  const { stateDir, storeId, runId, handle, generation } = allocation;
  const key = workspaceEvidenceDigest({ storeId, runId, handle, generation });

  return join(stateDir, "protected-flow-setup", "allocation-" + key);
}

export async function privateDirectory(
  parent: string,
  name: string,
): Promise<string> {
  const path = join(parent, name);
  if (!isUnderRoot(parent, path))
    throw operationalPathUnsafeError(
      "workspace directory escaped its private root",
    );
  await mkdir(path, { recursive: true, mode: 0o700 });
  const verified = await assertCanonicalDirectoryNoFollow(path, parent);

  return verified.realPath;
}
