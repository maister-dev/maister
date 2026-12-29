import "server-only";

import type { PackageBomFlow } from "@/lib/queries/packages";

import {
  getProjectPackageAttachments,
  getStudioPackageBom,
} from "@/lib/queries/packages";

import { packageFlowAlias } from "../../../runtime/package-names";

export type ProjectPackageContentView = {
  packageName: string;
  packageInstallId: string;
  sourceLocalPackageName: string | null;
  versionLabel: string;
  flows: (PackageBomFlow & { projectRef: string })[];
  counts: {
    skills: number;
    agents: number;
    subagents: number;
    mcps: number;
    rules: number;
  };
};

// Per-attached-package contents for the project Packages tab: flow cards (rich
// BOM) + counts for the other artifact kinds. A package whose bundle is gone
// (null BOM) is dropped rather than shown empty. BOM reads run in parallel.
export async function getProjectPackageContents(
  projectId: string,
): Promise<ProjectPackageContentView[]> {
  const attachments = await getProjectPackageAttachments(projectId);
  const blocks = await Promise.all(
    attachments.map(async (att): Promise<ProjectPackageContentView | null> => {
      const bom = await getStudioPackageBom(att.packageInstallId);

      if (!bom) return null;

      // A legacy attachment uses bare refs for its entire manifest. Checking
      // the set avoids confusing a local ID with another member's alias.
      const refs = new Set(att.flows);
      const legacy = bom.flows.every((flow) => refs.has(flow.id));

      return {
        packageName: att.packageName,
        packageInstallId: att.packageInstallId,
        sourceLocalPackageName: att.sourceLocalPackageName,
        versionLabel: att.versionLabel,
        flows: bom.flows.flatMap((flow) => {
          const projectRef = legacy
            ? flow.id
            : packageFlowAlias(att.packageName, flow.id);

          return refs.has(projectRef) ? [{ ...flow, projectRef }] : [];
        }),
        counts: {
          skills: bom.skills.length,
          agents: bom.platformAgents.length,
          subagents: bom.subagents.length,
          mcps: bom.mcps.length,
          rules: bom.rules.length,
        },
      };
    }),
  );

  return blocks.filter((b): b is ProjectPackageContentView => b !== null);
}
