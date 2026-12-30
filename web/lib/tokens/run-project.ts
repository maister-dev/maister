import "server-only";

import type { Db } from "@/lib/execution-host/db";

import { sharedRunById } from "@/lib/agent-conversations/shared-run";
import { runs } from "@/lib/db/schema";

// ADR-186: a resource-addressed ext route finds its project from the run, so a
// global token's owner RBAC is checked against the project that owns the
// resource. An unknown or project-less run resolves to null — an
// existence-hidden 404.
export function runProjectResolver(
  runId: string,
): (ctx: { db: Db }) => Promise<string | null> {
  return async ({ db }) => {
    const rows = await db
      .select({ projectId: runs.projectId })
      .from(runs)
      .where(sharedRunById(runId));

    return rows[0]?.projectId ?? null;
  };
}
