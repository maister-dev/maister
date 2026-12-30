import "server-only";

import type { ConversationActor } from "./access";
import type { ConversationEnvelope } from "./inputs";
import type { EvidencePacket } from "./packet";
import type {
  ConversationProfileActor,
  ConversationPreviewBinding,
} from "./profile";
import type {
  ConversationPreviewRequest,
  ConversationSendRequest,
} from "./requests";
import type { PrivateTurnAdmission, TurnPosition } from "./store";
import type { Db, ExecutionDbTransaction } from "@/lib/execution-host/db";

import { setTimeout as delay } from "node:timers/promises";

import { and, eq, sql } from "drizzle-orm";
import pino from "pino";

import { requireConversationReader } from "./access";
import { readAuthorizedThread } from "./citations";
import { assembleCompletedEvidence } from "./evidence";
import { conversationRefusal } from "./http-errors";
import { conversationEnvelope } from "./inputs";
import { modelEvidence, requireContextBudget } from "./packet";
import {
  resolveConversationProfile,
  requireConversationReadiness,
  captureConversationProfile,
  signConversationPreview,
  verifyConversationPreview,
  assertConversationProfileCurrent,
} from "./profile";
import { turnReceipt, advanceConversation, sourceSummary } from "./receipts";
import { insertPrivateTurn, bindPrivateTurn } from "./store";

import { retryDigest } from "@/lib/agents/retry-digest";
import { requireProjectActionForUser } from "@/lib/authz";
import { pgErrorOf } from "@/lib/db/pg-error";
import {
  agentProjectLinks,
  projectAgentConversationTurns as turns,
  projectAgentConversations as threads,
} from "@/lib/db/schema";
import { isMaisterError } from "@/lib/errors";
import { lockActiveLocalHost } from "@/lib/execution-host/hosts";
import { mintPlacement } from "@/lib/execution-host/placement";

const log = pino({
  name: "private-agent-intake",
  level: process.env.LOG_LEVEL ?? "info",
});

async function activeActor(
  db: Db,
  { userId, agentId, projectId }: ConversationActor,
): Promise<ConversationProfileActor> {
  await requireConversationReader(db, { userId, agentId, projectId });
  await requireProjectActionForUser(userId, projectId, "launchRun", db);
  const [link] = await db
    .select({ agentLinkId: agentProjectLinks.id })
    .from(agentProjectLinks)
    .where(
      and(
        eq(agentProjectLinks.agentId, agentId),
        eq(agentProjectLinks.projectId, projectId),
        eq(agentProjectLinks.enabled, true),
      ),
    );
  if (!link) throw conversationRefusal("conversation_resource_not_found");
  return { userId, agentId, projectId, ...link };
}

type Draft = {
  position: TurnPosition | null;
  envelope: ConversationEnvelope;
  packet: EvidencePacket;
};

async function threadPosition(
  tx: ExecutionDbTransaction,
  actor: ConversationProfileActor,
  intent: Exclude<ConversationPreviewRequest, { kind: "new" }>,
) {
  const { thread, history } = await readAuthorizedThread(tx, {
    ...actor,
    conversationId: intent.conversationId,
  });
  if (thread.agentLinkId !== actor.agentLinkId)
    throw conversationRefusal("attachment_changed");
  if (thread.archivedAt) throw conversationRefusal("conversation_archived");
  if (String(thread.version) !== intent.expectedVersion)
    throw conversationRefusal("version_conflict");
  const prior = history.at(-1);
  if (!prior?.releasedAt) throw conversationRefusal("active_turn_exists");
  if (history.length >= 64) throw conversationRefusal("thread_limit_exceeded");
  const retry =
    intent.kind === "retry"
      ? history.find((t) => t.runId === intent.retryOfTurnId)
      : null;
  if (
    intent.kind === "retry" &&
    (!retry?.releasedAt || retry.disposition === "answered")
  )
    throw conversationRefusal("turn_not_retryable");
  return {
    position: {
      conversationId: thread.id,
      ordinal: prior.ordinal + 1,
      priorTurnRunId: prior.runId,
      retryOfTurnRunId: retry?.runId ?? null,
    },
    retry: retry ? conversationEnvelope.parse(retry.requestEnvelope) : null,
  };
}

async function resolvePacket(
  tx: ExecutionDbTransaction,
  actor: ConversationProfileActor,
  envelope: ConversationEnvelope,
): Promise<EvidencePacket> {
  const { scope } = envelope;
  if (envelope.references.length)
    throw conversationRefusal("unsupported_scope");
  switch (scope.kind) {
    case "general":
      return {
        manifest: { version: 1, sources: [], restrictions: [] },
        sources: [],
      };
    case "completed_attempt":
      return assembleCompletedEvidence(tx, {
        ...actor,
        taskId: scope.taskId,
        runId: scope.runId,
      });
    default:
      throw conversationRefusal("unsupported_scope");
  }
}

async function resolveDraft(
  tx: ExecutionDbTransaction,
  actor: ConversationProfileActor,
  intent: ConversationPreviewRequest,
): Promise<Draft> {
  const thread =
    intent.kind === "new" ? null : await threadPosition(tx, actor, intent);
  const fields = intent.kind === "retry" ? thread?.retry : intent;
  if (!fields) throw conversationRefusal("turn_not_retryable");
  const { question, references, scope } = fields;
  const envelope = conversationEnvelope.parse({
    version: 1,
    kind: intent.kind,
    question,
    references,
    scope,
  });
  const packet = await resolvePacket(tx, actor, envelope);
  requireContextBudget({
    question,
    sources: packet.sources.map(modelEvidence),
  });
  return { envelope, position: thread?.position ?? null, packet };
}

function bindPreview(
  actor: ConversationProfileActor,
  intent: ConversationPreviewRequest,
  draft: Draft,
  profileDigest: string,
): ConversationPreviewBinding {
  return {
    ...actor,
    profileDigest,
    conversationId: draft.position?.conversationId ?? null,
    expectedVersion: intent.kind === "new" ? null : intent.expectedVersion,
    retryOfTurnId: draft.position?.retryOfTurnRunId ?? null,
    requestEnvelope: draft.envelope,
    contextManifest: draft.packet.manifest,
    selectionDigest: null,
  };
}

async function preflight(
  db: Db,
  viewer: ConversationActor,
  intent: ConversationPreviewRequest,
) {
  const actor = await activeActor(db, viewer);
  const draft = await db.transaction((tx) => resolveDraft(tx, actor, intent));
  const profile = await resolveConversationProfile(db, actor);
  const ready = await requireConversationReadiness(db, profile);
  const binding = bindPreview(actor, intent, draft, ready.profileDigest);
  return { actor, profile, ready, binding, draft };
}

async function retrySourceContention<T>(
  operation: () => Promise<T>,
): Promise<T> {
  for (let attempt = 1; ; attempt++) {
    try {
      return await operation();
    } catch (error) {
      if (pgErrorOf(error)?.code !== "55P03") throw error;
      log.warn(
        { attempt },
        "Deferred intake while historical evidence is locked",
      );
      if (attempt >= 3) throw conversationRefusal("version_conflict");
      await delay(25 * attempt);
    }
  }
}

export async function previewConversation(
  db: Db,
  viewer: ConversationActor,
  intent: ConversationPreviewRequest,
) {
  const { binding, draft, profile } = await retrySourceContention(() =>
    preflight(db, viewer, intent),
  );
  const { sources } = draft.packet;
  return {
    ...signConversationPreview(binding),
    profile: profile.summary,
    selectionDigest: binding.selectionDigest,
    sources: sources.map(sourceSummary),
    limitations: [
      ...new Set(sources.flatMap((s) => (s.limitation ? [s.limitation] : []))),
    ],
  };
}

async function replay(
  tx: ExecutionDbTransaction,
  viewer: ConversationActor,
  key: string,
  digest: string,
  intent: ConversationPreviewRequest,
) {
  const [found] = await tx
    .select({
      conversationId: threads.id,
      turnId: turns.runId,
      digest: turns.requestDigest,
    })
    .from(threads)
    .innerJoin(turns, eq(turns.conversationId, threads.id))
    .where(
      and(
        eq(threads.ownerUserId, viewer.userId),
        eq(threads.projectId, viewer.projectId),
        eq(threads.sourceAgentId, viewer.agentId),
        eq(turns.requestKey, key),
        intent.kind === "new"
          ? eq(turns.ordinal, 1)
          : eq(threads.id, intent.conversationId),
      ),
    )
    .orderBy(threads.createdAt)
    .limit(1);
  if (!found) return null;
  await readAuthorizedThread(tx, {
    ...viewer,
    conversationId: found.conversationId,
  });
  if (found.digest !== digest) {
    log.warn(
      { reason: "idempotency_payload_mismatch" },
      "Private send key conflict",
    );
    throw conversationRefusal("idempotency_payload_mismatch");
  }
  log.info({ outcome: "replayed" }, "Authorized private send receipt");
  return { replayed: true, receipt: await turnReceipt(tx, found.turnId) };
}

async function commitSend(
  tx: ExecutionDbTransaction,
  reviewed: Awaited<ReturnType<typeof preflight>>,
  request: ConversationSendRequest,
  key: string,
  digest: string,
) {
  const { actor, profile, ready } = reviewed;
  const { intent } = request;
  const lockKey = retryDigest([
    actor.userId,
    actor.projectId,
    actor.agentId,
    intent.kind === "new" ? null : intent.conversationId,
    key,
  ]);
  await tx.execute(
    sql`SELECT pg_advisory_xact_lock(hashtextextended(${lockKey},0))`,
  );
  const duplicate = await replay(tx, actor, key, digest, intent);
  if (duplicate) return duplicate;

  // Reacquire sources non-blockingly before a detach can invert the link / Run lock order.
  const project = await tx.execute(
    sql`SELECT id FROM projects WHERE id=${actor.projectId} AND archived_at IS NULL FOR SHARE`,
  );
  if (!project.rows.length)
    throw conversationRefusal("conversation_resource_not_found");
  const member = await tx.execute(
    sql`SELECT 1 FROM project_members WHERE project_id=${actor.projectId} AND user_id=${actor.userId} FOR SHARE`,
  );
  if (!member.rows.length)
    throw conversationRefusal("conversation_resource_not_found");
  await tx.execute(
    sql`SELECT id FROM users WHERE id=${actor.userId} FOR SHARE`,
  );
  await requireConversationReader(tx, actor);
  await tx.execute(
    sql`SELECT id FROM agents WHERE id=${actor.agentId} FOR SHARE`,
  );
  const locked = await captureConversationProfile(tx, actor);
  if (locked.profileDigest !== profile.profileDigest)
    throw conversationRefusal("preview_mismatch");
  if (intent.kind !== "new")
    await tx.execute(sql`SELECT id FROM project_agent_conversations
    WHERE id=${intent.conversationId} AND owner_user_id=${actor.userId} AND project_id=${actor.projectId}
      AND source_agent_id=${actor.agentId} FOR UPDATE`);
  const draft = await resolveDraft(tx, actor, intent);
  verifyConversationPreview(
    request.proof,
    bindPreview(actor, intent, draft, ready.profileDigest),
  );
  const { activity, profile: persona, configuration, resolution } = locked;
  const input: PrivateTurnAdmission = {
    ownerUserId: actor.userId,
    projectId: actor.projectId,
    sourceAgentId: actor.agentId,
    agentLinkId: actor.agentLinkId,
    activity,
    profile: persona,
    configuration,
    resolution,
    envelope: draft.envelope,
    manifest: draft.packet.manifest,
    receipt: { key, digest },
  };
  const created = draft.position
    ? await bindPrivateTurn(tx, input, draft.position)
    : await insertPrivateTurn(tx, input);
  const host = await lockActiveLocalHost(tx);
  if (
    !host ||
    host.id !== ready.hostId ||
    host.hostKey !== ready.hostKey ||
    host.readiness !== "ready"
  )
    throw conversationRefusal("execution_host_unavailable");
  await mintPlacement(tx, { runId: created.runId, reason: "launch", host });
  await assertConversationProfileCurrent(tx, actor, {
    turnRunId: created.runId,
    manifest: input.manifest,
  });
  if (draft.position) await advanceConversation(tx, created.conversationId);
  const receipt = await turnReceipt(tx, created.runId);
  return { replayed: false, receipt };
}

/** Caller wakes the existing agent pool after the transaction returns. */
export async function sendConversation(
  db: Db,
  viewer: ConversationActor,
  key: string,
  request: ConversationSendRequest,
) {
  const digest = retryDigest(request);
  const authorizedReceipt = () =>
    db.transaction((tx) => replay(tx, viewer, key, digest, request.intent));
  return retrySourceContention(async () => {
    await requireConversationReader(db, viewer);
    const existing = await authorizedReceipt();
    if (existing) return existing;
    try {
      const reviewed = await preflight(db, viewer, request.intent);
      const result = await db.transaction((tx) =>
        commitSend(tx, reviewed, request, key, digest),
      );
      if (!result.replayed)
        log.info({ operation: request.intent.kind }, "Admitted private send");
      return result;
    } catch (error) {
      // Another caller can commit between the initial receipt lookup and the
      // version check. A stale proof may replay only the identical request.
      if (isMaisterError(error) && error.code !== "CRASH") {
        const winner = await authorizedReceipt();
        if (winner) return winner;
      }
      throw error;
    }
  });
}
