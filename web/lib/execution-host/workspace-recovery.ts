import "server-only";

import type { Db } from "./db";
import type { ExecutionCommand } from "@/lib/db/schema";

import { randomUUID } from "node:crypto";
import pino from "pino";
import { eq } from "drizzle-orm";
import { WORKSPACE_GIT_RECOVERY } from "../../../runtime/execution-host-profile";
import { recoveryClaimSchema } from "../../../runtime/workspace-recovery";
import { runs, workspaces } from "@/lib/db/schema";
import { loadNodeRestartCheckpointPreview } from "@/lib/runs/node-restart-checkpoint";
import { loadFailedNodeRestartTarget } from "@/lib/runs/failed-node-restart";
import { assertTaskLaunchUserAuthority } from "@/lib/tasks/launch-authority";
import { getCommand, isTerminalCommandState } from "./commands";
import { COMMAND_POLICY } from "./deliverer";
import { issueCommand } from "./ledger";
import {
  admitsRecovery,
  recoveryOwner,
  staleRecovery,
} from "./workspace-recovery-authority";

const log = pino({
  name: "workspace-recovery",
  level: process.env.LOG_LEVEL ?? "info",
});
type RecoveryRequest = Readonly<{
  runId: string;
  actorId: string;
  attemptId: string;
  previewToken: string;
}>;

async function priorRecovery(
  db: Db,
  input: RecoveryRequest,
): Promise<ExecutionCommand | null> {
  const { workspace } = await recoveryOwner(db, input.runId);
  const prior = workspace.gitRecoveryClaim;
  if (!prior) return null;
  const command = await getCommand(db, prior.commandId);
  if (!command) staleRecovery();
  if (
    prior.recovery.action === "restart" &&
    prior.recovery.actorId === input.actorId &&
    prior.attemptId === input.attemptId &&
    prior.recovery.claimId === input.previewToken &&
    prior.recovery.fence === workspace.retainedFence
  ) {
    await assertTaskLaunchUserAuthority(
      db,
      workspace.projectId,
      input.actorId,
      ["recoverRun", "readRepoFiles"],
    );
    return command;
  }
  if (!isTerminalCommandState(command.state)) staleRecovery();
  return null;
}

/** A failed driver has no right to restart itself. Reserve only the operator-reviewed Git effect. */
export async function prepareRestartRecovery(
  db: Db,
  input: RecoveryRequest,
): Promise<(tx: Db) => Promise<ExecutionCommand>> {
  const { runId, attemptId, actorId, previewToken } = input;
  const prior = await priorRecovery(db, input);
  const reviewed = prior
    ? null
    : await loadNodeRestartCheckpointPreview(db, runId, attemptId);
  if (reviewed && (!reviewed.owned || reviewed.preview.token !== previewToken))
    staleRecovery();
  return async (tx) => {
    await tx
      .select({ id: runs.id })
      .from(runs)
      .where(eq(runs.id, runId))
      .for("no key update");
    await tx
      .select({ id: workspaces.id })
      .from(workspaces)
      .where(eq(workspaces.runId, runId))
      .for("update");
    const existing = await priorRecovery(tx, input);
    if (existing) return existing;
    const owned = reviewed?.owned;
    if (!owned) staleRecovery();
    const target = await loadFailedNodeRestartTarget(tx, runId);
    const {
      workspace: w,
      assignment,
      host,
      storeId,
    } = await recoveryOwner(tx, runId);
    if (
      !target?.addressed ||
      target.id !== attemptId ||
      assignment.state !== "released" ||
      !w.executionWorkspaceId ||
      !w.workspaceGeneration
    )
      staleRecovery();
    const commandId = randomUUID();
    const recovery = recoveryClaimSchema.parse({
      variant: WORKSPACE_GIT_RECOVERY,
      action: "restart",
      actorId,
      claimId: previewToken,
      fence: w.retainedFence + 1,
      runId,
      assignmentId: assignment.id,
      assignmentEpoch: assignment.epoch,
      hostId: host.id,
      storeId,
      ...owned,
    });
    await tx
      .update(workspaces)
      .set({
        retainedFence: recovery.fence,
        gitRecoveryClaim: { commandId, attemptId, recovery },
      })
      .where(eq(workspaces.id, w.id));
    const { row } = await issueCommand(tx, {
      id: commandId,
      host,
      assignment,
      kind: "workspace.restore",
      targetSessionId: w.executionWorkspaceId,
      maxAttempts: COMMAND_POLICY["workspace.restore"].maxAttempts,
      driverless: true,
      payload: {
        generation: w.workspaceGeneration,
        checkpointId: owned.checkpointId,
        recovery,
      },
    });
    log.info(
      {
        runId,
        attemptId,
        commandId,
        safety: "reviewed",
        policy: recovery.action,
        fence: recovery.fence,
      },
      "Reserved workspace recovery",
    );
    return row;
  };
}

/** A later Run incarnation can start only after the host verified the retained effect. */
export async function consumeRestartSettlement(
  db: Db,
  runId: string,
  restoredId: string | undefined,
): Promise<boolean> {
  const [workspace] = await db
    .select({ claim: workspaces.gitRecoveryClaim })
    .from(workspaces)
    .where(eq(workspaces.runId, runId))
    .for("update");
  const claim = workspace?.claim;
  if (!claim) return restoredId === undefined;
  const command = await getCommand(db, claim.commandId);
  if (!command || command.runId !== runId) return false;
  if (
    command.id !== restoredId ||
    command.state !== "succeeded" ||
    command.result?.checkpointId !== claim.recovery.checkpointId ||
    !(await admitsRecovery(db, command))
  )
    return false;
  await db
    .update(workspaces)
    .set({ gitRecoveryClaim: null })
    .where(eq(workspaces.runId, runId));
  log.info(
    {
      runId,
      attemptId: claim.attemptId,
      commandId: restoredId,
      checkpointId: claim.recovery.checkpointId,
    },
    "Verified workspace recovery",
  );
  return true;
}
