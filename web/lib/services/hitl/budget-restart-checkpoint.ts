import "server-only";

import type { ExecutionHosts } from "@/lib/execution-host";
import type { Db } from "@/lib/execution-host/db";
import type { TaskLaunchRequest } from "@/lib/tasks/launch-schema";

import { and, eq, gte } from "drizzle-orm";

import { assertHitlOwnsCurrentParkedTurnInTx, lockHitlRow, log } from "./shared";

import { retryDigest } from "@/lib/agents/retry-digest";
import { executionCommands, hitlRequests, runs } from "@/lib/db/schema";
import { getLatestAssignment } from "@/lib/execution-host/assignment-queries";
import { loadActiveRunSession } from "@/lib/runs/active-run-session";
import { budgetRestartDecisionRequired } from "@/lib/tasks/launch-budget-restart";

export type RestartResponse = {
  optionId?: string;
  stage?: string;
  claimId?: string;
  restartLaunch?: unknown;
  launchIntentId?: string;
  /** Null proves no command issued. Older claims require a ledger lookup. */
  checkpointCommandId?: string | null;
};

type RestartOwner = Readonly<{
  db: Db;
  runId: string;
  hitlRequestId: string;
  claimId: string | undefined;
  request: TaskLaunchRequest;
}>;

/** Both checkpoint issue and claim release take these locks. A delayed worker
 * cannot issue after release or release a subsequent decision. */
async function lockRestart(tx: Db, owner: RestartOwner) {
  const [run] = await tx.select({ status: runs.status }).from(runs)
    .where(eq(runs.id, owner.runId)).for("update");
  const gate = await lockHitlRow(tx, owner.hitlRequestId);
  const stored = gate?.response as RestartResponse | null;

  if (
    !run || !["NeedsInput", "NeedsInputIdle"].includes(run.status) ||
    !gate || gate.runId !== owner.runId || gate.respondedAt ||
    stored?.optionId !== "restart" || stored.stage !== "claimed" ||
    stored.claimId !== owner.claimId || !stored.restartLaunch ||
    retryDigest(stored.restartLaunch) !== retryDigest(owner.request)
  ) return null;
  await assertHitlOwnsCurrentParkedTurnInTx(tx, {
    runId: owner.runId, runStatus: run.status, locked: gate,
  });
  if (stored.checkpointCommandId !== undefined) return stored;

  // Legacy claims did not persist a command ID. Never guess among several
  // checkpoints or use the checkpoint that originally opened the budget HITL.
  const commands = await tx.select({ id: executionCommands.id }).from(executionCommands)
    .where(and(
      eq(executionCommands.runId, owner.runId),
      eq(executionCommands.kind, "session.checkpoint"),
      gte(executionCommands.createdAt, gate.createdAt),
    )).limit(2);

  if (commands.length > 1) throw budgetRestartDecisionRequired();

  return { ...stored, checkpointCommandId: commands[0]?.id ?? null };
}

/** Preflight may retry a committed command, never create one. This also
 * covers older claims whose command must be found through the ledger. */
export async function reconcileRestartCheckpoint(owner: RestartOwner, hosts: ExecutionHosts): Promise<void> {
  const stored = await owner.db.transaction((tx) => lockRestart(tx, owner));

  if (stored?.checkpointCommandId) await checkpointRestart(owner, hosts);
}

/** Record the command ID with issue, before crossing the host boundary.
 * The bound client checks assignment, epoch, host and session on replay. */
export async function checkpointRestart(owner: RestartOwner, hosts: ExecutionHosts): Promise<void> {
  const active = await loadActiveRunSession(owner.db, owner.runId);

  if (!active?.hostSessionId) {
    const stored = await owner.db.transaction((tx) => lockRestart(tx, owner));

    if (stored?.checkpointCommandId) throw budgetRestartDecisionRequired();

    return;
  }
  const sessionId = active.hostSessionId;
  const client = await hosts.forRun(owner.runId, { teardown: true });
  const operation = await owner.db.transaction(async (tx) => {
    const stored = await lockRestart(tx, owner);

    if (!stored) return null;
    const prepared = await client.prepareQuestionCheckpoint(
      tx, sessionId, stored.checkpointCommandId ?? null,
    );

    if (!stored.checkpointCommandId)
      await tx.update(hitlRequests)
        .set({ response: { ...stored, checkpointCommandId: prepared.commandId } })
        .where(eq(hitlRequests.id, owner.hitlRequestId));

    return prepared;
  });

  await operation?.deliver();
}

/** A stale launch may release an unissued or confirmed checkpoint. Unknown
 * outcomes retain the decision until replay reconciles that same command. */
export async function releaseRestart(owner: RestartOwner): Promise<void> {
  await owner.db.transaction(async (tx) => {
    const stored = await lockRestart(tx, owner);

    if (!stored) return;
    const checkpointCommandId = stored.checkpointCommandId;

    if (checkpointCommandId) {
      const active = await loadActiveRunSession(tx, owner.runId);
      const assignment = await getLatestAssignment(tx, owner.runId);

      if (!active?.hostSessionId || !assignment) return;
      const [command] = await tx.select({ id: executionCommands.id }).from(executionCommands)
        .where(and(
          eq(executionCommands.id, checkpointCommandId),
          eq(executionCommands.executionAssignmentId, assignment.id),
          eq(executionCommands.assignmentEpoch, assignment.epoch),
          eq(executionCommands.executionHostId, assignment.executionHostId),
          eq(executionCommands.runId, owner.runId),
          eq(executionCommands.kind, "session.checkpoint"),
          eq(executionCommands.targetSessionId, active.hostSessionId),
          eq(executionCommands.state, "succeeded"),
        ));

      if (!command) return;
    }
    await tx.update(hitlRequests).set({
      response: {
        optionId: "restart", stage: "failed", restartLaunch: owner.request,
        checkpointCommandId,
      },
    }).where(eq(hitlRequests.id, owner.hitlRequestId));
    log.info(
      { runId: owner.runId, hitlRequestId: owner.hitlRequestId, checkpointCommandId },
      "[FIX:W13] released stale restart after reconciling checkpoint ownership",
    );
  });
}
