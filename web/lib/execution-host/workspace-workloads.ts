import "server-only";

import type {
  WorkspaceInputObject,
  WorkspaceAnswerFile,
  WorkspaceWorkloadKind,
} from "../../../runtime/workspace-prepare";
import type { Db } from "./db";
import type { ExecutionCommand } from "@/lib/db/schema";

import { and, eq, isNull } from "drizzle-orm";

import { workspaceEvidenceDigest } from "../../../runtime/workspace-prepare";

import { COMMAND_POLICY } from "@/lib/execution-host/deliverer-policy";
import { issueCommand } from "./ledger";
import { workspaceWorkloadCommandId } from "./workspace-workload-id";
import { persistWorkspaceIsolation, readWorkspaceAdmission, workspaceIntent } from "./workspace-isolation";
import { retainedWorkspaceWorkloadRequest } from "./workspace-prepare-delivery";
import { assertWorkspaceRunAuthority } from "./workspace-input-authority";

import {
  executionAssignments,
  executionCommands,
  executionHosts,
  runs,
  workspaces,
} from "@/lib/db/schema";
import { MaisterError } from "@/lib/errors";

function workloadConflict(message: string): MaisterError {
  return new MaisterError("CONFLICT", message, {
    details: { reason: "workspace_preparation_changed" },
  });
}

/** Retain one workload per caller-owned operation within the current assignment. */
export async function reserveWorkspaceWorkload(
  db: Db,
  input: Readonly<{
    runId: string;
    assignmentId: string;
    operationKey: string;
    declarationId: string;
    workload: WorkspaceWorkloadKind;
    templateContext?: WorkspaceInputObject;
    answerFiles?: readonly WorkspaceAnswerFile[];
    artifactKeys?: readonly string[];
    assertAnswerFiles?: (tx: Db) => Promise<void>;
    assertDriver?: (tx: Db) => Promise<void>;
  }>,
): Promise<ExecutionCommand> {
  const admission = await readWorkspaceAdmission(db, input.runId);
  return db.transaction(async (tx) => {
    await input.assertDriver?.(tx);
    const [run] = await tx
      .select({ assignmentId: runs.executionAssignmentId, status: runs.status })
      .from(runs)
      .where(eq(runs.id, input.runId))
      // Match session binding and manager event writers so persistWorkspaceIsolation
      // does not block concurrent projectors' FK KEY SHARE checks on runs.
      .for("no key update");
    const [assignment] = await tx
      .select()
      .from(executionAssignments)
      .where(eq(executionAssignments.id, input.assignmentId))
      .for("no key update");
    const isPreflight = input.workload === "setup" || input.workload === "requirementProbe";
    const permittedStatus = run?.status === (isPreflight ? "Pending" : "Running");
    if (
      !permittedStatus ||
      run?.assignmentId !== input.assignmentId ||
      assignment?.state !== "active" ||
      assignment.addressedStopRequestedAt !== null ||
      !assignment.executionWorkspaceId ||
      assignment.runId !== input.runId
    )
      throw workloadConflict(
        "Workload requires its current active assignment and Run",
      );
    await assertWorkspaceRunAuthority(tx, input.runId);
    await input.assertAnswerFiles?.(tx);
    const [owned] = await tx
      .select({
        generation: workspaces.workspaceGeneration,
        inputGeneration: workspaces.workspaceMaterializationGeneration,
        preparationAssignmentId: workspaces.preparationAssignmentId,
      })
      .from(workspaces)
      .innerJoin(
        executionAssignments,
        eq(executionAssignments.id, workspaces.preparationAssignmentId),
      )
      .where(
        and(
          eq(workspaces.runId, input.runId),
          eq(workspaces.ownershipKind, "host_owned"),
          eq(workspaces.executionHostId, assignment.executionHostId),
          eq(executionAssignments.runId, input.runId),
          eq(executionAssignments.executionHostId, assignment.executionHostId),
          eq(
            executionAssignments.executionWorkspaceId,
            assignment.executionWorkspaceId,
          ),
          isNull(workspaces.removedAt),
        ),
      )
      .for("share", { of: workspaces });
    if (
      !owned?.preparationAssignmentId ||
      !owned.generation ||
      !owned.inputGeneration
    )
      throw workloadConflict(
        "Workload inputs have no applied materialization receipt",
      );
    const [materialization] = await tx
      .select({ result: executionCommands.result })
      .from(executionCommands)
      .where(
        and(
          eq(
            executionCommands.executionAssignmentId,
            owned.preparationAssignmentId,
          ),
          eq(executionCommands.kind, "workspace.materialize"),
          eq(executionCommands.state, "succeeded"),
        ),
      );
    const applied = materialization?.result;
    const inputDigest = applied?.manifestDigest;
    if (
      typeof inputDigest !== "string" ||
      applied?.generation !== owned.generation ||
      applied.inputGeneration !== owned.inputGeneration
    )
      throw workloadConflict(
        "Workload inputs have no applied materialization receipt",
      );
    const [host] = await tx
      .select()
      .from(executionHosts)
      .where(
        and(
          eq(executionHosts.id, assignment.executionHostId),
          isNull(executionHosts.retiredAt),
        ),
      );
    if (!host) throw workloadConflict("Workload host retired before admission");

    const payload = {
      declarationId: input.declarationId,
      workload: input.workload,
      generation: owned.generation,
      inputGeneration: owned.inputGeneration,
      inputDigest,
      ...(input.templateContext
        ? { templateContext: input.templateContext }
        : {}),
      ...(input.artifactKeys?.length ? { artifactKeys: input.artifactKeys } : {}),
      ...(input.answerFiles?.length ? { answerFiles: input.answerFiles } : {}),
    };
    const commandId = workspaceWorkloadCommandId(input);
    const [existing] = await tx
      .select()
      .from(executionCommands)
      .where(eq(executionCommands.id, commandId));
    if (existing) {
      // Re-reservation must preserve the original boot and deadline.
      const { isolationIntent, ...retained } = existing.payload;
      if (
        existing.kind !== "workspace.run" ||
        existing.executionAssignmentId !== assignment.id ||
        existing.targetSessionId !== assignment.executionWorkspaceId ||
        Boolean(isolationIntent) !== Boolean(admission) ||
        workspaceEvidenceDigest(retained) !== workspaceEvidenceDigest(payload)
      )
        throw workloadConflict(
          "Workload operation was already reserved with different inputs",
        );

      return existing;
    }
    const now = new Date();
    const isolationIntent = await workspaceIntent(tx, admission, assignment, host, payload, commandId, now);
    const { row } = await issueCommand(tx, {
      id: commandId,
      assignment,
      host,
      kind: "workspace.run",
      payload: isolationIntent ? { ...payload, isolationIntent } : payload,
      now,
      targetSessionId: assignment.executionWorkspaceId,
      maxAttempts: COMMAND_POLICY["workspace.run"].maxAttempts,
    });

    if (isolationIntent) await persistWorkspaceIsolation(
      tx, row, retainedWorkspaceWorkloadRequest(row, host.hostKey),
    );
    return row;
  });
}

export { workspaceWorkloadCommandId };
