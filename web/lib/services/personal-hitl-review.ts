import "server-only";

import type { Db } from "@/lib/execution-host/db";

import { and, eq, isNull } from "drizzle-orm";

import { workspaces } from "@/lib/db/schema";
import { MaisterError } from "@/lib/errors";
import { readAddressedWorkspaceStatus } from "@/lib/execution-host/workspace-preparation";
import { statusPorcelain } from "@/lib/worktree";

export function isSpecialPlanReview(schema: unknown): boolean {
  return (
    schema !== null && typeof schema === "object" && "planReview" in schema
  );
}

/** A personal credential can decide a review but cannot resolve dirty workspace state. */
export async function assertPersonalReviewWorkspaceReady(
  db: Db,
  runId: string,
  dirtyResolution: unknown,
): Promise<void> {
  const rows = await db
    .select()
    .from(workspaces)
    .where(and(eq(workspaces.runId, runId), isNull(workspaces.removedAt)))
    .limit(2);
  const workspace = rows.length === 1 ? rows[0] : undefined;

  if (!workspace)
    throw new MaisterError(
      "PRECONDITION",
      "A single retained review workspace is required",
    );
  if (dirtyResolution === "proceed") return;
  const clean =
    workspace.ownershipKind === "host_owned"
      ? (await readAddressedWorkspaceStatus(db, workspace)).workingTree ===
        "clean"
      : workspace.worktreePath !== null &&
        !(
          await statusPorcelain({ worktreePath: workspace.worktreePath })
        ).trim();

  if (!clean)
    throw new MaisterError(
      "PRECONDITION",
      "Review workspace needs browser-session remediation",
      {
        details: { reason: "review_workspace_dirty" },
      },
    );
}
