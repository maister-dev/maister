import "server-only";

import type { Db } from "./db";
import type { ExecutionCommand } from "@/lib/db/schema";

import { and, eq, inArray, isNull, sql } from "drizzle-orm";
import { z } from "zod";

import {
  executionCommands,
  hitlRequests,
  runs,
  workspaces,
} from "@/lib/db/schema";
import { MaisterError } from "@/lib/errors";
import { lockProjectWriteGrant } from "@/lib/project-action-authority";
import {
  RetainedWorkspacePublishSchema,
  WorkspacePublicationTargetSchema,
} from "./workspace-prepare-schema";

export const budgetExportSchema = z.strictObject({
  claimId: z.uuid(),
  pauseId: z.string().min(1),
  actorId: z.string().min(1),
  assignmentId: z.uuid(),
  hostId: z.string().min(1),
  handle: z.string().min(1),
  grant: z.string().nullable(),
  target: WorkspacePublicationTargetSchema,
});
export type BudgetExport = z.infer<typeof budgetExportSchema>;

export function budgetExportConflict(): never {
  throw new MaisterError(
    "CONFLICT",
    "The checkpointed budget pause or its reviewed export changed",
  );
}

export async function activeBudgetExport(
  db: Db,
  runId: string,
  actorId?: string,
) {
  const rows = await db
    .select({
      response: hitlRequests.response,
      id: hitlRequests.id,
      projectId: runs.projectId,
      assignmentId: runs.executionAssignmentId,
    })
    .from(hitlRequests)
    .innerJoin(runs, eq(runs.id, hitlRequests.runId))
    .where(
      and(
        eq(hitlRequests.runId, runId),
        eq(hitlRequests.kind, "budget_breach"),
        eq(hitlRequests.stepId, runs.currentStepId),
        isNull(hitlRequests.respondedAt),
        inArray(runs.status, ["NeedsInput", "NeedsInputIdle"]),
        isNull(runs.companyCancellationIntent),
      ),
    )
    .for("share");
  const [row] = rows;
  if (rows.length !== 1 || !row?.projectId) return null;
  const response = z
    .object({
      optionId: z.literal("park"),
      stage: z.literal("preserving"),
      mode: z.literal("export"),
      branchName: z.string(),
      parkExport: budgetExportSchema,
    })
    .safeParse(row.response);
  if (!response.success) return null;
  const { parkExport: claim, branchName } = response.data;
  if (
    claim.pauseId !== row.id ||
    (actorId !== undefined && claim.actorId !== actorId) ||
    claim.assignmentId !== row.assignmentId ||
    claim.target.remoteId !== row.projectId ||
    claim.target.targetRef !== "refs/heads/" + branchName ||
    !(await lockProjectWriteGrant(db, row.projectId, claim.actorId, [
      "recoverRun",
      "promoteRun",
      "readRepoFiles",
    ]))
  )
    return null;
  return claim;
}

export async function admitsBudgetExport(
  db: Db,
  command: ExecutionCommand,
  actorId: string,
) {
  const claim = await activeBudgetExport(db, command.runId, actorId);
  if (
    !claim ||
    claim.assignmentId !== command.executionAssignmentId ||
    claim.hostId !== command.executionHostId ||
    claim.handle !== command.targetSessionId
  )
    return false;
  const { target } = claim;
  const parsed = RetainedWorkspacePublishSchema.safeParse(command.payload);
  if (!parsed.success) return false;
  const {
    expected,
    claimId,
    publication,
    generation,
    reviewDigest,
    grantRevision,
  } = parsed.data;
  return (
    claimId === claim.claimId &&
    publication === "push" &&
    generation === target.generation &&
    reviewDigest === target.reviewDigest &&
    (grantRevision ?? null) === claim.grant &&
    expected.head === target.workspaceHead &&
    expected.remoteId === target.remoteId &&
    expected.targetRef === target.targetRef &&
    expected.priorTarget === target.priorTarget
  );
}

export async function admitsBudgetPreservation(
  db: Db,
  command: ExecutionCommand,
): Promise<boolean> {
  const claim = await activeBudgetExport(db, command.runId);
  if (
    !claim ||
    claim.assignmentId !== command.executionAssignmentId ||
    command.payload.disposition !== "archive" ||
    command.targetSessionId !== claim.handle ||
    command.executionHostId !== claim.hostId ||
    command.payload.generation !== claim.target.generation
  )
    return false;
  const [verified] = await db
    .select({ id: executionCommands.id })
    .from(executionCommands)
    .innerJoin(workspaces, eq(workspaces.runId, executionCommands.runId))
    .where(
      and(
        eq(executionCommands.runId, command.runId),
        eq(executionCommands.kind, "workspace.publish"),
        eq(executionCommands.executionAssignmentId, claim.assignmentId),
        eq(executionCommands.state, "succeeded"),
        eq(executionCommands.targetSessionId, claim.handle),
        eq(workspaces.lifecycleOperationName, "archive"),
        eq(
          workspaces.handoffBranch,
          claim.target.targetRef.slice("refs/heads/".length),
        ),
        eq(workspaces.handoffRemote, "origin"),
        sql`${executionCommands.payload}->>'claimId'=${claim.claimId} and ${executionCommands.result}->'git'->>'observedTarget'=${claim.target.workspaceHead}`,
      ),
    );
  return !!verified;
}
