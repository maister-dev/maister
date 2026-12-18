import "server-only";

import type { Db } from "@/lib/execution-host/db";
import type { FlowDriverClaim } from "@/lib/flows/graph/driver-claim";

import { and, eq, isNotNull, sql } from "drizzle-orm";
import pino from "pino";
import { z } from "zod";

import { hitlRequests, nodeAttempts, runs } from "@/lib/db/schema";
import { MaisterError } from "@/lib/errors";
import { getCommand } from "@/lib/execution-host/commands";
import {
  reserveWorkspaceGitOperation,
  verifiedAttemptCheckpoint,
} from "@/lib/execution-host/workspace-checkpoint";
import { settleAddressedGitOperation } from "@/lib/flows/addressed-workload";
import {
  assertFlowDriverClaim,
  assertFlowDriverCommit,
} from "@/lib/flows/graph/driver-claim";
import { OPERATOR_INTERRUPT_DECISION } from "@/lib/flows/graph/ledger";
import { assertTaskLaunchUserAuthority } from "@/lib/tasks/launch-authority";

const log = pino({
  name: "interrupt-workspace",
  level: process.env.LOG_LEVEL ?? "info",
});
const intentSchema = z.object({
  targetNodeId: z.string().min(1),
  workspacePolicy: z.enum(["fresh-attempt", "rewind-to-node-checkpoint"]),
  addressedRestore: z.strictObject({
    actorId: z.string().min(1),
    attemptId: z.string().min(1),
    checkpointId: z.guid(),
    commandId: z.guid().optional(),
  }),
});

function changed(): never {
  throw new MaisterError(
    "CHECKPOINT",
    "The interrupted Flow no longer owns its selected checkpoint",
    {
      details: { reason: "workspace_checkpoint_unknown" },
    },
  );
}

function pending(runId: string) {
  return and(
    eq(hitlRequests.runId, runId),
    eq(hitlRequests.kind, "node_interrupt"),
    isNotNull(hitlRequests.respondedAt),
    sql`${hitlRequests.response} ? 'addressedRestore' AND NOT (${hitlRequests.response} ? 'restoredBy')`,
  );
}

/** Only the readmitted driver can rewind a paused workspace. Bind the command and
 * response together so a crash cannot reissue a restore under a new epoch. */
export async function restoreInterruptedWorkspace(
  db: Db,
  driver: { claim: FlowDriverClaim; signal: AbortSignal },
  nodeId: string | null,
): Promise<void> {
  const { claim, signal } = driver;
  const { runId } = claim;
  if (claim.scope !== "assignment") changed();
  const [candidate] = await db
    .select({ id: hitlRequests.id })
    .from(hitlRequests)
    .where(pending(runId))
    .limit(1);
  if (!candidate) return;
  const where = and(pending(runId), eq(hitlRequests.id, candidate.id));
  const reserved = await db.transaction(async (tx) => {
    await assertFlowDriverClaim(tx, claim);
    const [pause] = await tx
      .select()
      .from(hitlRequests)
      .where(where)
      .for("update");
    if (!pause) changed();
    const parsed = intentSchema.safeParse(pause.response);
    if (!parsed.success || parsed.data.targetNodeId !== nodeId || !nodeId)
      changed();
    const { addressedRestore: proof, workspacePolicy } = parsed.data;
    const [run] = await tx
      .select({ projectId: runs.projectId })
      .from(runs)
      .innerJoin(nodeAttempts, eq(nodeAttempts.runId, runs.id))
      .where(
        and(
          eq(runs.id, runId),
          eq(runs.status, "Running"),
          eq(runs.currentStepId, nodeId),
          eq(nodeAttempts.id, proof.attemptId),
          eq(nodeAttempts.decision, OPERATOR_INTERRUPT_DECISION),
          eq(nodeAttempts.workspacePolicy, workspacePolicy),
        ),
      );
    if (!run?.projectId) changed();
    await assertTaskLaunchUserAuthority(tx, run.projectId, proof.actorId, [
      "answerHitl",
    ]);
    const checkpoint = await verifiedAttemptCheckpoint(tx, runId, nodeId);
    if (checkpoint.id !== proof.checkpointId) changed();
    const command = proof.commandId
      ? await getCommand(tx, proof.commandId)
      : await reserveWorkspaceGitOperation(tx, {
          runId,
          assignmentId: claim.assignmentId,
          kind: "workspace.restore",
          checkpointId: checkpoint.id,
          operationKey: "interrupt:" + pause.id,
          assertDriver: (ownerTx) => assertFlowDriverClaim(ownerTx, claim),
          ...(workspacePolicy === "fresh-attempt"
            ? { policy: workspacePolicy }
            : {}),
        });
    if (
      !command ||
      command.runId !== runId ||
      command.kind !== "workspace.restore" ||
      command.payload.checkpointId !== checkpoint.id ||
      command.payload.policy !==
        (workspacePolicy === "fresh-attempt" ? workspacePolicy : undefined) ||
      (command.executionAssignmentId !== claim.assignmentId &&
        command.state !== "succeeded")
    )
      changed();
    if (!proof.commandId)
      await tx
        .update(hitlRequests)
        .set({
          response: sql`jsonb_set(${hitlRequests.response},'{addressedRestore,commandId}',to_jsonb(${command.id}::text))`,
        })
        .where(where);
    await assertFlowDriverCommit(tx, claim);
    return { command, workspacePolicy, checkpoint };
  });
  const { command, workspacePolicy, checkpoint } = reserved;
  const result = await settleAddressedGitOperation(db, command, signal);
  if (result.checkpointId !== checkpoint.id) changed();
  await db.transaction(async (tx) => {
    await assertFlowDriverClaim(tx, claim);
    const [applied] = await tx
      .update(hitlRequests)
      .set({
        response: sql`jsonb_set(${hitlRequests.response},'{restoredBy}',to_jsonb(${command.id}::text))`,
      })
      .where(
        and(
          where,
          sql`${hitlRequests.response} #>> '{addressedRestore,commandId}' = ${command.id}`,
        ),
      )
      .returning({ id: hitlRequests.id });
    if (!applied) changed();
    await assertFlowDriverCommit(tx, claim);
  });
  log.info(
    {
      runId,
      nodeId,
      workspacePolicy,
      commandId: command.id,
      checkpointId: checkpoint.id,
    },
    "Verified the interrupted workspace before graph re-entry",
  );
}
