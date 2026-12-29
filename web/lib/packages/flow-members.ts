import "server-only";

import type { MaisterPackageManifest } from "@/lib/config.schema";

import { join } from "node:path";
import { pathToFileURL } from "node:url";

import { packageFlowAlias } from "../../../runtime/package-names";
import { MaisterError } from "@/lib/errors";

export function assertPackageFlowName(
  packageName: string,
  flow: MaisterPackageManifest["flows"][number],
  name: string,
): void {
  if (name !== flow.id)
    throw new MaisterError(
      "CONFIG",
      `package "${packageName}" flow id "${flow.id}" does not match flow.yaml name "${name}" (${flow.path})`,
    );
}

export function packageFlowRefs(spec: MaisterPackageManifest): string[] {
  return spec.flows.map((flow) => packageFlowAlias(spec.name, flow.id));
}

/** Pre-install records a path, while attach can stage the same member by URL. */
export function packageFlowSources(root: string, memberPath: string): string[] {
  const path = join(root, memberPath);

  return [path, pathToFileURL(path).href];
}
