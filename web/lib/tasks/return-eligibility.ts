import "server-only";

import type { ProjectRole } from "@/lib/db/schema";
import type { Db } from "@/lib/execution-host/db";

import { and, eq, inArray, sql } from "drizzle-orm";

import { projectRolesForActions } from "@/lib/authz";
import { assertRunKnowledgeDisclosure, isRunKnowledgeUnavailable } from "@/lib/brain/knowledge-run-disclosure";
import { runs, tasks } from "@/lib/db/schema";
import { acceptedCorrectionSql, primaryAttemptOrder } from "@/lib/tasks/primary-execution";

export async function isLatestPrimaryRunForTask(
  db: Db,
  taskId: string,
  runId: string,
): Promise<boolean> {
  // Filter supersession after ordering. An accepted correction cannot restore
  // the preceding attempt even if the successor has not bound yet.
  const [latest] = await db
    .select({ id: runs.id, superseded: acceptedCorrectionSql() })
    .from(runs)
    .where(and(
      eq(runs.taskId, taskId),
      sql`((${runs.executionRole} = 'primary' AND ${runs.primaryAttemptNumber} IS NOT NULL) OR (${runs.executionRole} IS NULL AND ${runs.runKind} = 'flow'))`,
    ))
    .orderBy(...primaryAttemptOrder)
    .limit(1);

  return latest?.id === runId && !latest.superseded;
}

type ReturnCandidate = Readonly<{
  runKind?: string;
  executionRole?: string | null;
  status: string;
}>;

/** The full preview remains responsible for live Git and launch preconditions. */
export async function canOfferTaskReturn(
  db: Db,
  role: ProjectRole,
  userId: string,
  runId: string,
  candidate: ReturnCandidate,
): Promise<boolean> {
  if (
    candidate.runKind !== "agent" || candidate.executionRole !== "primary" ||
    (candidate.status !== "Review" && candidate.status !== "Done") ||
    !projectRolesForActions(["editTask", "launchRun", "readRepoFiles"]).includes(role)
  ) return false;

  const [current] = await db
    .select({
      taskId: tasks.id,
      attachmentId: tasks.assignedAgentLinkId,
      revision: tasks.targetRevision,
      witness: runs.executionWitness,
    })
    .from(runs)
    .innerJoin(tasks, eq(tasks.id, runs.taskId))
    .where(and(
      eq(runs.id, runId),
      eq(runs.status, candidate.status),
      inArray(tasks.status, ["InFlight", "Done"]),
    ));

  if (!current?.attachmentId ||
      current.witness?.attachmentId !== current.attachmentId ||
      current.witness.targetRevision !== current.revision ||
      !await isLatestPrimaryRunForTask(db, current.taskId, runId)) return false;

  try {
    await assertRunKnowledgeDisclosure(db, { kind: "user", userId }, runId);
    return true;
  } catch (error) {
    if (isRunKnowledgeUnavailable(error)) return false;
    throw error;
  }
}
