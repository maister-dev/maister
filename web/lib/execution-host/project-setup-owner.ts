import "server-only";

import type { SqlTransaction } from "@/lib/db/sql-types";

import { sql } from "drizzle-orm";

import { projects } from "@/lib/db/schema";
import { projectFlowSetupOwner } from "./selected-endpoint";

export async function readProjectFlowSetupOwner(db: SqlTransaction, projectId: string): Promise<"manager" | "selectedHost"> {
  const { rows: [policy] } = await db.execute(sql`
    SELECT ${projects.repoPath} IS NULL AS "remote", ${projects.executionHostAutoPlacement} AS "executionHostAutoPlacement",
      ${projects.defaultExecutionHostId} AS "defaultExecutionHostId"
    FROM ${projects} WHERE ${projects.id} = ${projectId} FOR SHARE
  `);
  if (policy?.remote === true) return "selectedHost";
  return projectFlowSetupOwner(projectId, policy && {
    executionHostAutoPlacement: policy.executionHostAutoPlacement === true,
    defaultExecutionHostId: typeof policy.defaultExecutionHostId === "string" ? policy.defaultExecutionHostId : null,
  });
}
