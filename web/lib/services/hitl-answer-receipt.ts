import "server-only";

import type { Db } from "@/lib/execution-host/db";
import type { HitlActor } from "@/lib/services/hitl";
import type { HitlRequest } from "@/lib/db/schema";

import { randomUUID } from "node:crypto";
import { and, eq, isNotNull, isNull, or, gt, sql } from "drizzle-orm";
import pino from "pino";

import {
  hitlApiAnswerReceipts,
  hitlRequests,
  projects,
  projectTokens,
  runs,
} from "@/lib/db/schema";
import { MaisterError } from "@/lib/errors";
import { contentDigest } from "@/lib/evaluations/digest";
import { classifyPublicCredential } from "@/lib/tokens/verify";
import { tokenHasScope } from "@/lib/tokens/scopes";

const log = pino({ name: "hitl-receipt", level: process.env.LOG_LEVEL ?? "info" });

/** Only the first native claim can create an identity. Never infer one on replay. */
export function acceptedAnswer(answerAcceptedAt = new Date()) {
  return {
    acceptedId: randomUUID(), answerAcceptedAt, deliveryAttemptCount: 1,
    continuationOutcome: "pending" as const,
  };
}

/** Ordinary hitl:respond authority has no Human attribution, even when a user owns the token. */
export async function recordApiAnswer(
  tx: Db, questionId: string, actor: HitlActor, acceptedAt: Date, response: unknown,
): Promise<void> {
  if (actor.kind !== "api_token" || !actor.publicCredential) return;
  const [activeProject] = await tx
    .select({ id: projects.id })
    .from(hitlRequests)
    .innerJoin(runs, eq(runs.id, hitlRequests.runId))
    .innerJoin(
      projects,
      and(eq(projects.id, runs.projectId), isNull(projects.archivedAt)),
    )
    .where(eq(hitlRequests.id, questionId))
    .for("share", { of: projects });

  if (!activeProject)
    throw new MaisterError("PRECONDITION", "Project is archived or unavailable");

  const [token] = await tx.select().from(projectTokens).where(and(
    eq(projectTokens.id, actor.tokenId), isNull(projectTokens.revoked_at),
    or(isNull(projectTokens.expires_at), gt(projectTokens.expires_at, sql`clock_timestamp()`)),
  )).for("share");
  if (!token || classifyPublicCredential(token) !== actor.publicCredential ||
      token.owner_user_id !== actor.ownerUserId ||
      (token.project_id !== null && token.project_id !== actor.projectId) ||
      !tokenHasScope(token.scopes ?? ["*"], "hitl:respond"))
    throw new MaisterError("UNAUTHORIZED", "The original HITL credential must still be active and authorized");
  await tx.insert(hitlApiAnswerReceipts).values({
    hitlRequestId: questionId, tokenId: actor.tokenId, ownerUserId: token.owner_user_id,
    credentialClass: actor.publicCredential, acceptedAt, answerDigest: contentDigest(response),
  });
  log.info({ questionId, credential: actor.publicCredential }, "ordinary HITL answer saved");
}

export async function beginDeliveryRetry(tx: Db, question: HitlRequest): Promise<void> {
  if (!question.acceptedId) return;
  await tx.update(hitlRequests).set({
    deliveryAttemptCount: sql`${hitlRequests.deliveryAttemptCount} + 1`,
    lastDeliveryErrorCode: null, lastDeliveryErrorReason: null,
  }).where(and(eq(hitlRequests.id, question.id), eq(hitlRequests.acceptedId, question.acceptedId),
    isNull(hitlRequests.respondedAt), isNull(hitlRequests.supersededAt)));
  log.info({
    receiptId: question.acceptedId, ownerKind: question.kind, attempt: question.deliveryAttemptCount + 1,
    reason: question.lastDeliveryErrorReason, action: "retry_delivery",
  }, "HITL delivery retry claimed");
}

export async function markDeliveryFailure(db: Db, questionId: string, reason: string): Promise<void> {
  await db.update(hitlRequests).set({
    lastDeliveryErrorCode: "EXECUTOR_UNAVAILABLE", lastDeliveryErrorReason: reason,
  }).where(and(eq(hitlRequests.id, questionId), isNotNull(hitlRequests.acceptedId),
    isNull(hitlRequests.respondedAt), isNull(hitlRequests.supersededAt)));
}
