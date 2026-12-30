import "server-only";

import type { ConversationProfileActor } from "./profile";
import type { Db, ExecutionDbTransaction } from "@/lib/execution-host/db";

import { and, eq, isNull, sql } from "drizzle-orm";
import pino from "pino";

import { conversationRefusal } from "./http-errors";
import {
  resolveConversationProfile,
  requireConversationReadiness,
} from "./profile";
import { buildAuthorizedPrompt, turnIdentity } from "./prompt-authority";
import { advanceConversation } from "./receipts";

import { pgErrorOf } from "@/lib/db/pg-error";
import {
  projectAgentConversationTurns as turns,
  workspaces,
} from "@/lib/db/schema";
import { isMaisterError } from "@/lib/errors";
import { getActiveAssignment } from "@/lib/execution-host/assignments";
import { lockActiveLocalHost } from "@/lib/execution-host/hosts";
import {
  reserveConversationWorkspace,
  workspacePreparationReadySql,
} from "@/lib/execution-host/workspace-preparation";

const log = pino({
  name: "private-agent-admission",
  level: process.env.LOG_LEVEL ?? "info",
});

export type ConversationClaim = {
  actor: ConversationProfileActor;
  runId: string;
  conversationId: string;
  profileDigest: string;
  hostId: string;
  hostKey: string;
  observedAt: number;
};

export async function preflightConversationClaim(
  db: Db,
  runId: string,
): Promise<ConversationClaim | null> {
  try {
    const { actor, conversationId, status, disposition } = await turnIdentity(
      db,
      runId,
    );
    if (status !== "Pending" || disposition !== "queued") return null;
    const profile = await resolveConversationProfile(db, actor);
    const { hostId, hostKey } = await requireConversationReadiness(db, profile);
    return {
      runId,
      actor,
      conversationId,
      profileDigest: profile.profileDigest,
      hostId,
      hostKey,
      observedAt: Date.now(),
    };
  } catch (error) {
    if (!isMaisterError(error) || error.code === "CRASH") throw error;
    log.warn({ code: error.code }, "Private admission preflight refused");
    return null;
  }
}

/** Called inside the C1 claim savepoint with the private Pending Run locked. */
export async function claimConversationTurn(
  tx: ExecutionDbTransaction,
  claim: ConversationClaim,
): Promise<"preparing" | "running"> {
  const { runId, conversationId } = claim;
  const assignment = await getActiveAssignment(tx, runId);
  if (
    !assignment ||
    assignment.executionHostId !== claim.hostId ||
    assignment.epoch !== 1
  )
    throw conversationRefusal("execution_host_unavailable");
  const current = await buildAuthorizedPrompt(tx, runId).catch(
    (error: unknown) => {
      if (pgErrorOf(error)?.code === "55P03")
        throw conversationRefusal("version_conflict");
      throw error;
    },
  );
  if (
    current.status !== "Pending" ||
    current.disposition !== "queued" ||
    current.conversationId !== conversationId ||
    current.profile.profileDigest !== claim.profileDigest ||
    current.actor.agentLinkId !== claim.actor.agentLinkId ||
    Date.now() - claim.observedAt > 30_000
  )
    throw conversationRefusal("preview_mismatch");
  const host = await lockActiveLocalHost(tx);
  if (
    !host ||
    host.id !== claim.hostId ||
    host.hostKey !== claim.hostKey ||
    host.readiness !== "ready"
  )
    throw conversationRefusal("execution_host_unavailable");
  const [workspace] = await tx
    .select({
      assignmentId: workspaces.preparationAssignmentId,
      ready: sql<boolean>`${workspacePreparationReadySql(sql`${runId}::text`)}`,
      removedAt: workspaces.removedAt,
      executionWorkspaceId: workspaces.executionWorkspaceId,
      generation: workspaces.workspaceMaterializationGeneration,
    })
    .from(workspaces)
    .where(eq(workspaces.runId, runId));
  if (!workspace) {
    await reserveConversationWorkspace(
      tx,
      { host, assignment },
      current.actor.projectId,
    );
    log.debug({ state: "preparing" }, "Reserved empty private workspace");
    return "preparing";
  }
  if (
    !workspace.ready ||
    workspace.removedAt ||
    !workspace.generation ||
    workspace.assignmentId !== assignment.id ||
    !workspace.executionWorkspaceId ||
    workspace.executionWorkspaceId !== assignment.executionWorkspaceId
  )
    throw conversationRefusal("execution_host_unavailable");

  const changed = await tx
    .update(turns)
    .set({
      disposition: "running",
      execDeadlineAt: sql`clock_timestamp()+interval '5 minutes'`,
    })
    .where(
      and(
        eq(turns.runId, runId),
        eq(turns.disposition, "queued"),
        isNull(turns.stopRequestedAt),
        sql`${turns.queueDeadlineAt}>clock_timestamp()`,
      ),
    )
    .returning({ id: turns.runId });
  if (!changed.length) throw conversationRefusal("turn_not_active");
  await advanceConversation(tx, conversationId);
  log.info({ state: "running" }, "Claimed private turn");
  return "running";
}
