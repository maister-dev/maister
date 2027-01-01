import "server-only";

import type { ConversationProfileActor } from "./profile";
import type { ExecutionAssignment } from "@/lib/db/schema";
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

/** A Flow must not yield indefinitely to a turn whose frozen evidence can no longer be used. */
export async function preflightConversationPeer(
  db: Db,
  runId: string,
): Promise<ConversationClaim | null> {
  const claim = await preflightConversationClaim(db, runId);
  if (!claim) return null;
  try {
    // Run outside the scheduler. A busy peer does not own the last host slot.
    await db.transaction(async (tx) => {
      await tx.execute(sql`SET LOCAL lock_timeout = '1ms'`);
      await authorizeQueuedClaim(tx, claim);
    });
    return claim;
  } catch (error) {
    if (!isMaisterError(error) || error.code === "CRASH") throw error;
    log.debug({ code: error.code }, "[FIX:private-c1] excluded a refused peer from host arbitration");
    return null;
  }
}

async function authorizeQueuedClaim(
  tx: ExecutionDbTransaction,
  claim: ConversationClaim,
): Promise<{ assignment: ExecutionAssignment; projectId: string }> {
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
  return { assignment, projectId: current.actor.projectId };
}

/** Only the agent C1 claim savepoint can acquire a workspace or start the Run. */
export async function claimConversationTurn(
  tx: ExecutionDbTransaction,
  claim: ConversationClaim,
): Promise<"preparing" | "running"> {
  const { runId, conversationId } = claim;
  const { assignment, projectId } = await authorizeQueuedClaim(tx, claim);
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
      projectId,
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
