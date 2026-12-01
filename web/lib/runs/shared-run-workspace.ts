import "server-only";

import type { Db } from "@/lib/execution-host/db";

import { and, eq } from "drizzle-orm";

import { runs, workspaces } from "@/lib/db/schema";

type SourceRun = {
  runKind?: string;
  rootRunId?: string | null;
  workspaceMode?: string | null;
  agentWorkspace?: string | null;
};
export function usesSharedRunWorktree(
  run: SourceRun,
): run is SourceRun & { rootRunId: string } {
  return (
    run.runKind === "agent" &&
    run.workspaceMode === "shared" &&
    run.agentWorkspace === "worktree" &&
    typeof run.rootRunId === "string"
  );
}

export async function readSharedRunWorktrees(
  db: Pick<Db, "select">,
  rootRunId: string,
) {
  return db
    .select()
    .from(workspaces)
    .innerJoin(runs, eq(runs.id, workspaces.runId))
    .where(
      and(
        eq(runs.rootRunId, rootRunId),
        eq(runs.workspaceMode, "shared"),
        eq(runs.agentWorkspace, "worktree"),
      ),
    );
}
