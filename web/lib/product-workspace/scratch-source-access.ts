import "server-only";

import type { Db } from "@/lib/execution-host/db";

import { eq } from "drizzle-orm";

import { assertRunKnowledgeDisclosure } from "@/lib/brain/knowledge-run-disclosure";
import { scratchRuns } from "@/lib/db/schema";
import { MaisterError } from "@/lib/errors";
import { authorizeProjectScratchRun } from "@/lib/scratch-runs/visibility";

export async function readScratchSource(db: Db, runId: string) {
  const [scratch] = await db
    .select({
      source: scratchRuns.productSource,
      branchSourceRunId: scratchRuns.branchSourceRunId,
      actorId: scratchRuns.createdByUserId,
      projectId: scratchRuns.projectId,
    })
    .from(scratchRuns)
    .where(eq(scratchRuns.runId, runId));

  const sourceRunId = scratch?.source?.runId ?? scratch?.branchSourceRunId;

  if (!scratch || !sourceRunId) return null;
  if (!scratch.actorId || !scratch.projectId)
    throw new MaisterError(
      "PRECONDITION",
      "The preview source owner is unavailable",
    );

  return {
    source: scratch.source,
    sourceRunId,
    actorId: scratch.actorId,
    projectId: scratch.projectId,
  };
}

export async function assertProductScratchSourceAccess(
  db: Db,
  runId: string,
): Promise<void> {
  const context = await readScratchSource(db, runId);

  if (!context) return;
  await authorizeProjectScratchRun(
    db,
    context.sourceRunId,
    context.actorId,
    "readRepoFiles",
    { allowMissingScratchRowForNonScratch: true },
  );
  await authorizeProjectScratchRun(db, runId, context.actorId, "readRepoFiles");
  await assertRunKnowledgeDisclosure(
    db,
    { kind: "user", userId: context.actorId },
    runId,
  );
}
