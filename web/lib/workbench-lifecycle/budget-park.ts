import "server-only";

import type { Db } from "@/lib/execution-host/db";
import type { BudgetExport } from "@/lib/execution-host/budget-park-authority";
import type { Workspace } from "@/lib/db/schema";

import { randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { and, eq, isNull, sql } from "drizzle-orm";
import pino from "pino";

import { isWorkspaceSourceRef } from "../../../runtime/workspace-prepare";
import { assertCodeDeliveryAllowed } from "@/lib/agents/operational-guard";
import {
  executionAssignments,
  executionCommands,
  runs,
  workspaces,
} from "@/lib/db/schema";
import { MaisterError } from "@/lib/errors";
import {
  activeBudgetExport,
  budgetExportConflict,
} from "@/lib/execution-host/budget-park-authority";
import { insertCommand } from "@/lib/execution-host/commands";
import {
  readAddressedWorkspacePublicationTarget,
  readAddressedWorkspaceStatus,
} from "@/lib/execution-host/workspace-preparation";
import { requireWorkspaceReadOwner } from "@/lib/execution-host/workspace-read-authority";
import {
  nextRetainedWorkspaceFence,
  settleRetainedWorkspaceCommand,
} from "@/lib/execution-host/workspace-retained-operation";
import { lockProjectWriteGrant } from "@/lib/project-action-authority";
import { disposeBudgetWorkbench } from "./service";

const log = pino({ name: "budget-park" });

async function reader(db: Db, workspace: Workspace, targetRef: string) {
  const {
    executionHostId,
    executionWorkspaceId,
    workspaceGeneration,
    projectId,
  } = workspace;
  if (
    !executionHostId ||
    !executionWorkspaceId ||
    !workspaceGeneration ||
    !projectId
  )
    budgetExportConflict();
  return requireWorkspaceReadOwner(db, executionHostId, {
    operation: "getWorkspacePublicationTarget",
    arguments: [
      executionWorkspaceId,
      { generation: workspaceGeneration, remoteId: projectId, targetRef },
    ],
  });
}

export async function reviewBudgetExport(
  db: Db,
  workspace: Workspace,
  pauseId: string,
  actorId: string,
  branch: string,
): Promise<BudgetExport> {
  const {
    runId,
    projectId,
    executionHostId: hostId,
    executionWorkspaceId: handle,
  } = workspace;
  const targetRef = "refs/heads/" + branch;
  if (!isWorkspaceSourceRef(targetRef))
    throw new MaisterError("PRECONDITION", "Invalid budget handoff branch");
  if (
    !hostId ||
    !handle ||
    !projectId ||
    workspace.removedAt ||
    workspace.gitRecoveryClaim ||
    workspace.lifecycleOperationState === "claiming" ||
    workspace.promotionState === "claiming"
  )
    budgetExportConflict();
  const [owner] = await db
    .select({ run: runs, assignment: executionAssignments })
    .from(runs)
    .innerJoin(
      executionAssignments,
      eq(executionAssignments.id, runs.executionAssignmentId),
    )
    .where(
      and(
        eq(runs.id, runId),
        eq(executionAssignments.runId, runId),
        eq(executionAssignments.executionHostId, hostId),
        eq(executionAssignments.executionWorkspaceId, handle),
        isNull(executionAssignments.addressedStopRequestedAt),
      ),
    );
  if (
    !owner ||
    owner.run.projectId !== projectId ||
    owner.run.parentRunId ||
    owner.run.workspaceMode === "shared" ||
    owner.assignment.state !== "released" ||
    owner.assignment.releasedReason !== "checkpointed"
  )
    throw new MaisterError(
      "PRECONDITION",
      "Budget export requires a checkpointed workspace on the selected host",
    );
  assertCodeDeliveryAllowed(owner.run, "handoffBranch");
  if (
    !(await lockProjectWriteGrant(db, projectId, actorId, [
      "recoverRun",
      "promoteRun",
      "readRepoFiles",
    ]))
  )
    throw new MaisterError(
      "UNAUTHORIZED",
      "Budget export requires project publication access",
    );
  const { grant } = await reader(db, workspace, targetRef);
  const status = await readAddressedWorkspaceStatus(db, workspace);
  if (status.workingTree !== "clean")
    throw new MaisterError(
      "PRECONDITION",
      "Commit or discard pending changes before exporting a handoff",
      { details: { reason: "workspace_dirty" } },
    );
  const target = await readAddressedWorkspacePublicationTarget(db, workspace, {
    remoteId: projectId,
    targetRef,
  });
  if (
    target.priorTarget !== null &&
    target.priorTarget !== target.workspaceHead
  )
    throw new MaisterError(
      "CONFLICT",
      "The budget handoff branch already points at another commit",
    );
  return {
    claimId: randomUUID(),
    pauseId,
    actorId,
    hostId,
    handle,
    grant,
    assignmentId: owner.assignment.id,
    target,
  };
}

async function lockExport(tx: Db, runId: string, claim: BudgetExport) {
  const [workspace] = await tx
    .select()
    .from(workspaces)
    .where(eq(workspaces.runId, runId))
    .for("update");
  if (
    !workspace ||
    workspace.ownershipKind !== "host_owned" ||
    workspace.workspaceGeneration !== claim.target.generation ||
    workspace.executionHostId !== claim.hostId ||
    workspace.executionWorkspaceId !== claim.handle ||
    workspace.gitRecoveryClaim ||
    !isDeepStrictEqual(
      await activeBudgetExport(tx, runId, claim.actorId),
      claim,
    )
  )
    budgetExportConflict();
  return workspace;
}

async function reserveExport(db: Db, runId: string, claim: BudgetExport) {
  return db.transaction(async (tx) => {
    const workspace = await lockExport(tx, runId, claim);
    const { claimId, actorId, assignmentId, hostId, handle, target, grant } =
      claim;
    const [prior] = await tx
      .select()
      .from(executionCommands)
      .where(
        and(
          eq(executionCommands.runId, runId),
          eq(executionCommands.kind, "workspace.publish"),
          sql`${executionCommands.payload}->>'claimId'=${claimId}`,
        ),
      );
    if (prior) {
      if (
        prior.state === "succeeded" &&
        workspace.handoffBranch ===
          target.targetRef.slice("refs/heads/".length) &&
        workspace.handoffRemote === "origin" &&
        workspace.promotionState === "none"
      )
        return { workspace, command: null };
      if (
        workspace.promotionAttemptId !== claimId ||
        workspace.promotionOwnerUserId !== actorId
      )
        budgetExportConflict();
      return { workspace, command: prior };
    }
    // A staged Park from an older writer may predate the continuation guard.
    // No command exists yet, so the operator can choose another disposition.
    if (workspace.branchDelivery?.continuationWitness)
      throw new MaisterError(
        "PRECONDITION",
        "An existing branch requires a confirmed continuation",
        { details: { reason: "budget_export_rejected" } },
      );
    if (
      workspace.removedAt ||
      workspace.lifecycleOperationState === "claiming" ||
      workspace.promotionState !== "none" ||
      (await reader(tx, workspace, target.targetRef)).grant !== grant
    )
      budgetExportConflict();
    const [assignment] = await tx
      .select()
      .from(executionAssignments)
      .where(
        and(
          eq(executionAssignments.id, assignmentId),
          eq(executionAssignments.state, "released"),
          eq(executionAssignments.releasedReason, "checkpointed"),
          isNull(executionAssignments.addressedStopRequestedAt),
        ),
      )
      .for("update");
    if (!assignment) budgetExportConflict();
    await tx
      .update(workspaces)
      .set({
        promotionState: "claiming",
        promotionAttemptId: claimId,
        promotionClaimedAt: new Date(),
        promotionOwnerUserId: actorId,
      })
      .where(eq(workspaces.id, workspace.id));
    const fence = await nextRetainedWorkspaceFence(tx, hostId, handle);
    const command = await insertCommand(tx, {
      kind: "workspace.publish",
      hostId,
      assignmentId,
      assignmentEpoch: assignment.epoch,
      runId,
      targetSessionId: handle,
      driverless: true,
      maxAttempts: 3,
      payload: {
        claimId,
        fence,
        generation: target.generation,
        publication: "push",
        reviewDigest: target.reviewDigest,
        ...(grant ? { grantRevision: grant } : {}),
        expected: {
          head: target.workspaceHead,
          remoteId: target.remoteId,
          targetRef: target.targetRef,
          priorTarget: target.priorTarget,
        },
      },
    });
    return { workspace, command };
  });
}

export async function exportBudgetPark(
  db: Db,
  runId: string,
  claim: BudgetExport,
) {
  const { workspace, command } = await reserveExport(db, runId, claim);
  const branch = claim.target.targetRef.slice("refs/heads/".length);
  if (command) {
    const applied = await settleRetainedWorkspaceCommand(db, command);
    const git = applied.result?.git;
    const confirmedHead =
      applied.state === "succeeded" &&
      git !== null &&
      typeof git === "object" &&
      "observedTarget" in git &&
      git.observedTarget === claim.target.workspaceHead;
    await db.transaction(async (tx) => {
      const current = await lockExport(tx, runId, claim);
      if (
        current.promotionAttemptId !== claim.claimId ||
        current.promotionState !== "claiming" ||
        current.promotionOwnerUserId !== claim.actorId ||
        current.retainedFence !== command.payload.fence
      )
        budgetExportConflict();
      await tx
        .update(workspaces)
        .set({
          promotionState: "none",
          promotionOwnerUserId: null,
          promotionClaimedAt: null,
          promotionAttemptId: null,
          ...(confirmedHead
            ? {
                handoffBranch: branch,
                handoffRemote: "origin",
                handoffAt: new Date(),
              }
            : {}),
        })
        .where(eq(workspaces.id, workspace.id));
    });
    if (applied.state === "succeeded" && !confirmedHead)
      throw new MaisterError(
        "ACP_PROTOCOL",
        "The host did not confirm the reviewed handoff commit",
        {
          details: { reason: "budget_export_unconfirmed", commandId: command.id },
        },
      );
    if (applied.state !== "succeeded")
      throw new MaisterError(
        "CONFLICT",
        "Budget handoff refused by its owner",
        {
          details: { reason: "budget_export_rejected", commandId: command.id },
        },
      );
    log.info(
      {
        runId,
        pauseId: claim.pauseId,
        commandId: command.id,
        generation: claim.target.generation,
        head: claim.target.workspaceHead,
      },
      "budget handoff verified",
    );
  }
  await disposeBudgetWorkbench(db, workspace, claim);
  return { runStatus: "Abandoned", ref: "origin/" + branch };
}
