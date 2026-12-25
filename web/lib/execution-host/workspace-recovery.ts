import "server-only";

import type { Db } from "./db";
import type { ExecutionCommand } from "@/lib/db/schema";

import { randomUUID } from "node:crypto";
import pino from "pino";
import { and, eq, isNull } from "drizzle-orm";
import { WORKSPACE_GIT_RECOVERY } from "../../../runtime/execution-host-profile";
import {
  recoveryClaimSchema,
  dirtyRecoverySchema,
  type DirtyRecovery,
} from "../../../runtime/workspace-recovery";
import {
  gateChatTurns,
  hitlRequests,
  nodeAttempts,
  runs,
  workspaces,
} from "@/lib/db/schema";
import { readAddressedWorkspaceChangeSummary } from "./workspace-preparation";
import { loadNodeRestartCheckpointPreview } from "@/lib/runs/node-restart-checkpoint";
import { loadFailedNodeRestartTarget } from "@/lib/runs/failed-node-restart";
import { assertTaskLaunchUserAuthority } from "@/lib/tasks/launch-authority";
import { getCommand, isTerminalCommandState } from "./commands";
import { COMMAND_POLICY } from "@/lib/execution-host/deliverer-policy";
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
    if (
      (command.state === "failed" || command.state === "fenced") &&
      command.transportState !== "reconciliation_required"
    )
      return null;
    if (!workspace.projectId) staleRecovery();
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

type ReviewDecision = Readonly<{
  runId: string;
  hitlRequestId: string;
  actorId: string;
  choice: DirtyRecovery["choice"];
}>;

/** Keep the pause unanswered until terminal evidence arrives. A retry can
 * join an existing decision but cannot change it under a pending writer. */
export async function reserveDirtyDecision(
  db: Db,
  input: ReviewDecision,
): Promise<ExecutionCommand> {
  const { runId, actorId, hitlRequestId, choice } = input;
  const original = await recoveryOwner(db, runId);
  const summary = original.workspace.gitRecoveryClaim
    ? null
    : await readAddressedWorkspaceChangeSummary(
        db,
        original.workspace,
        { fingerprint: "current" },
        AbortSignal.timeout(20_000),
      );
  return db.transaction(async (tx) => {
    await tx
      .select({ id: runs.id })
      .from(runs)
      .where(eq(runs.id, runId))
      .for("no key update");
    const [pause] = await tx
      .select()
      .from(hitlRequests)
      .where(
        and(
          eq(hitlRequests.runId, runId),
          eq(hitlRequests.id, hitlRequestId),
          eq(hitlRequests.kind, "human"),
          isNull(hitlRequests.respondedAt),
          isNull(hitlRequests.response),
          isNull(hitlRequests.supersededAt),
          isNull(hitlRequests.dirtyResolution),
        ),
      )
      .for("update");
    if (!pause) staleRecovery();
    const [pendingChat] = await tx
      .select({ id: gateChatTurns.id })
      .from(gateChatTurns)
      .where(
        and(
          eq(gateChatTurns.hitlRequestId, pause.id),
          eq(gateChatTurns.state, "pending"),
        ),
      )
      .limit(1);
    if (pendingChat) staleRecovery();
    await tx
      .select({ id: workspaces.id })
      .from(workspaces)
      .where(eq(workspaces.runId, runId))
      .for("update");
    const {
      workspace: w,
      assignment,
      host,
      storeId,
      step,
    } = await recoveryOwner(tx, runId);
    if (
      !w.executionWorkspaceId ||
      !w.workspaceGeneration ||
      step !== pause.stepId
    )
      staleRecovery();
    const prior = w.gitRecoveryClaim;
    if (prior) {
      const command = await getCommand(tx, prior.commandId);
      if (
        !command ||
        prior.recovery.action !== "dirty_resolution" ||
        prior.recovery.claimId !== hitlRequestId ||
        prior.recovery.actorId !== actorId ||
        prior.recovery.choice !== choice ||
        !(await admitsRecovery(tx, command))
      )
        staleRecovery();
      return command;
    }
    const state = summary?.restart;
    if (
      !state ||
      summary.generation !== w.workspaceGeneration ||
      summary.handle !== w.executionWorkspaceId ||
      original.assignment.id !== assignment.id ||
      original.storeId !== storeId ||
      original.workspace.retainedFence !== w.retainedFence
    )
      staleRecovery();
    if (!w.projectId) staleRecovery();
    await assertTaskLaunchUserAuthority(tx, w.projectId, actorId, [
      "answerHitl",
    ]);
    const [attempt, other] = await tx
      .select({ id: nodeAttempts.id })
      .from(nodeAttempts)
      .where(
        and(
          eq(nodeAttempts.runId, runId),
          eq(nodeAttempts.nodeId, step),
          eq(nodeAttempts.status, "NeedsInput"),
        ),
      )
      .limit(2);
    if (!attempt || other) staleRecovery();
    const commandId = randomUUID();
    const recovery = dirtyRecoverySchema.parse({
      variant: WORKSPACE_GIT_RECOVERY,
      action: "dirty_resolution",
      actorId,
      claimId: hitlRequestId,
      choice,
      fence: w.retainedFence + 1,
      runId,
      assignmentId: assignment.id,
      assignmentEpoch: assignment.epoch,
      hostId: host.id,
      storeId,
      checkpointId: commandId,
      expectedTree: state.tree,
      expectedHead: state.head,
      indexDigest: state.indexDigest,
    });
    await tx
      .update(workspaces)
      .set({
        retainedFence: recovery.fence,
        gitRecoveryClaim: { commandId, attemptId: attempt.id, recovery },
      })
      .where(eq(workspaces.id, w.id));
    const { row } = await issueCommand(tx, {
      id: commandId,
      host,
      assignment,
      kind: "workspace.checkpoint",
      targetSessionId: w.executionWorkspaceId,
      maxAttempts: COMMAND_POLICY["workspace.checkpoint"].maxAttempts,
      driverless: true,
      payload: { generation: w.workspaceGeneration, recovery },
    });
    log.info(
      { runId, hitlRequestId, choice, commandId },
      "Reserved a review workspace decision",
    );
    return row;
  });
}
