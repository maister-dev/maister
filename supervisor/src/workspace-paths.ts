import { mkdir } from "node:fs/promises";
import { join } from "node:path";

import {
  assertCanonicalDirectoryNoFollow,
  operationalPathUnsafeError,
} from "./workspace-file-root";
import { isUnderRoot } from "./workspace-roots";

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
