import "server-only";

import type { ConversationProfileActor } from "./profile";
import type { Db, ExecutionDbTransaction } from "@/lib/execution-host/db";

import { and, eq, isNull, sql } from "drizzle-orm";
import pino from "pino";

import { readAuthorizedThread } from "./citations";
import { conversationRefusal } from "./http-errors";
import { conversationEnvelope } from "./inputs";
import {
  assertConversationProfileCurrent,
  resolveConversationProfile,
  requireConversationReadiness,
} from "./profile";
import { conversationPrompt } from "./prompt";
import { advanceConversation } from "./receipts";

import { pgErrorOf } from "@/lib/db/pg-error";
import {
  runs,
  projectAgentConversations as threads,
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

export async function turnIdentity(db: Db, runId: string) {
  const [row] = await db
    .select({
      userId: threads.ownerUserId,
      projectId: threads.projectId,
      agentId: threads.sourceAgentId,
      agentLinkId: threads.agentLinkId,
      conversationId: threads.id,
      status: runs.status,
      disposition: turns.disposition,
    })
    .from(runs)
    .innerJoin(threads, eq(threads.id, runs.agentConversationId))
    .innerJoin(
      turns,
      and(eq(turns.runId, runs.id), eq(turns.conversationId, threads.id)),
    )
    .where(
      and(
        eq(runs.id, runId),
        isNull(turns.settledAt),
        isNull(turns.stopRequestedAt),
        isNull(threads.archivedAt),
        sql`(CASE WHEN ${turns.disposition}='queued' THEN ${turns.queueDeadlineAt} ELSE ${turns.execDeadlineAt} END)>clock_timestamp()`,
      ),
    );
  if (!row) throw conversationRefusal("turn_not_active");
  const { conversationId, status, disposition, ...actor } = row;
  return { actor, conversationId, status, disposition };
}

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

/** Order after Run and placement locks. Recheck every source before using any retained bytes. */
export async function buildAuthorizedPrompt(
  tx: ExecutionDbTransaction,
  runId: string,
) {
  const current = await turnIdentity(tx, runId);
  const { actor, conversationId } = current;
  const { packets, history } = await readAuthorizedThread(tx, {
    ...actor,
    conversationId,
  });
  const latest = history.at(-1);
  const packet = packets.get(runId);
  if (!packet || latest?.runId !== runId)
    throw conversationRefusal("turn_not_active");
  const profile = await assertConversationProfileCurrent(tx, actor, {
    turnRunId: runId,
    manifest: packet.manifest,
  });
  return {
    ...current,
    profile,
    packet,
    prompt: conversationPrompt(
      profile,
      conversationEnvelope.parse(latest.requestEnvelope),
      packet,
    ),
  };
}

export async function assertConversationPromptCurrent(
  db: Db,
  runId: string,
  prompt: string,
): Promise<void> {
  await db.transaction(async (tx) => {
    const current = await buildAuthorizedPrompt(tx, runId);
    if (
      current.status !== "Running" ||
      current.disposition !== "running" ||
      current.prompt !== prompt
    )
      throw conversationRefusal("preview_mismatch");
  });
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
