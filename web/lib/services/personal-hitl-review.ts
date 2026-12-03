import "server-only";

import type { Db } from "@/lib/execution-host/db";

import { and, desc, eq, isNull, sql } from "drizzle-orm";

import { hitlRequests, workspaces } from "@/lib/db/schema";
import { MaisterError } from "@/lib/errors";
import { readAddressedWorkspaceStatus } from "@/lib/execution-host/workspace-preparation";
import { statusPorcelain } from "@/lib/worktree";

export function isSpecialPlanReview(schema: unknown): boolean {
  return (
    schema !== null && typeof schema === "object" && "planReview" in schema
  );
}

/** Return the most recent personally attributed ordinary review for the Run inspector. */
export async function readPersonalReviewAnswer(db: Db, runId: string) {
  const [row] = await db.select({
    id: hitlRequests.id,
    decision: hitlRequests.decision,
    note: hitlRequests.additionalNote,
    attribution: hitlRequests.answerAttribution,
    deliveredAt: hitlRequests.respondedAt,
  }).from(hitlRequests).where(and(
    eq(hitlRequests.runId, runId),
    eq(hitlRequests.kind, "human"),
    sql`${hitlRequests.schema}->'review' = 'true'::jsonb`,
    sql`${hitlRequests.answerAttribution}->>'answeredVia' = 'personal_token'`,
  )).orderBy(desc(hitlRequests.createdAt), desc(hitlRequests.id)).limit(1);
  return row?.attribution?.answeredVia === "personal_token" && row.decision
    ? { ...row, attribution: row.attribution, decision: row.decision }
    : null;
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
