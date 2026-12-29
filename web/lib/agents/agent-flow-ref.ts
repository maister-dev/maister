import "server-only";

import type { EffectiveAgentDefinition } from "./effective";

import { sql, type SQL } from "drizzle-orm";

import { packageFlowAlias } from "../../../runtime/package-names";
import { flows } from "@/lib/db/schema";
import { packageFlowSources } from "@/lib/packages/flow-members";

/** An agent declares a local member of the exact install supplying its definition. */
export function agentFlowPredicate(
  projectId: string,
  definition: EffectiveAgentDefinition,
  localId: string,
): SQL {
  const member = definition.manifest?.spec?.flows?.find(
    ({ id }) => id === localId,
  );

  if (!member) return sql`false`;
  const alias = packageFlowAlias(definition.packageName, localId);

  return sql`${flows.id} = (
    SELECT member.id FROM flows member
    WHERE member.project_id=${projectId} AND member.package_install_id=${definition.packageInstallId}
      AND member.source IN ${packageFlowSources(definition.installedPath, member.path)}
      AND member.flow_ref_id IN (${localId}, ${alias})
    ORDER BY (member.flow_ref_id=${alias}) DESC LIMIT 1
  )`;
}
