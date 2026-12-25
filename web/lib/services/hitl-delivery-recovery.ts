import "server-only";

import type { HitlRequest, Run } from "@/lib/db/schema";
import type { Db } from "@/lib/execution-host/db";
import type { HitlActor } from "./hitl/types";

import { and, desc, eq } from "drizzle-orm";

import { authorizeRunKnowledgeDisclosure } from "@/lib/brain/knowledge-run-disclosure";
import { lockCurrentNativeKnowledgeToken } from "@/lib/brain/knowledge-token-lock";
import {
  actorIdentities, assignments, executionCommands, hitlApiAnswerReceipts, hitlMediaUses, nodeAttempts,
} from "@/lib/db/schema";
import { MaisterError } from "@/lib/errors";
import { contentDigest } from "@/lib/evaluations/digest";
import { isReviewSchema } from "@/lib/flows/hitl-validate";
import { closedAnswerReason } from "@/lib/hitl-closed-answer";
import { ownsStructuredAskFileDelivery } from "@/lib/hitl-response-contract";
import { humanHitlSessionOnly } from "@/lib/instance-config";
import { lockProjectWriteGrant } from "@/lib/project-action-authority";
import { structuredAskDeclaration } from "@/lib/structured-ask";
import { tokenHasScope } from "@/lib/tokens/scopes";

import { isSpecialPlanReview } from "./personal-hitl-review";

export type RecoveryIdentity = {
  tokenId: string;
  ownerUserId: string;
  acceptedId: string;
  original: HitlRequest;
};

type Owner = Pick<Run, "id" | "status" | "projectId" | "currentStepId" | "executionAssignmentId">;

export function isRecoverableForm(question: HitlRequest): boolean {
  return ownsStructuredAskFileDelivery(question) && !question.specialistAssignmentId &&
    !question.parentHitlRequestId && !isSpecialPlanReview(question.schema) && !isReviewSchema(question.schema) &&
    structuredAskDeclaration(question.schema) !== undefined;
}

export async function currentAnswerAttempt(db: Db, question: HitlRequest, run: Owner): Promise<boolean> {
  if (question.runId !== run.id || question.supersededAt || question.closedUndeliveredAt ||
      closedAnswerReason(question.response) || !["NeedsInput", "NeedsInputIdle"].includes(run.status) ||
      (run.currentStepId && question.stepId !== run.currentStepId)) return false;
  const [attempt] = await db.select({
    startedAt: nodeAttempts.startedAt, status: nodeAttempts.status,
  }).from(nodeAttempts).where(and(
    eq(nodeAttempts.runId, run.id), eq(nodeAttempts.nodeId, question.stepId),
  )).orderBy(desc(nodeAttempts.attempt)).limit(1);
  return !attempt || (["NeedsInput", "Running"].includes(attempt.status) &&
    (!attempt.startedAt || attempt.startedAt <= question.createdAt));
}

/** Eligibility is recomputed from the verified credential inside the native claim transaction. */
export async function canRecoverAnswer(
  db: Db, question: HitlRequest, run: Owner, identity: Omit<RecoveryIdentity, "original">, scopes: readonly string[],
): Promise<boolean> {
  if (!run.projectId || !question.acceptedId || question.acceptedId !== identity.acceptedId ||
      !question.response || question.respondedAt || humanHitlSessionOnly() ||
      !tokenHasScope(scopes, "hitl:read") || !scopes.includes("hitl:respond:human") ||
      !(await currentAnswerAttempt(db, question, run))) return false;
  if (question.kind === "permission") {
    if (!tokenHasScope(scopes, "hitl:respond") || !question.deliveryCommandId ||
        !run.executionAssignmentId || run.status !== "NeedsInput") return false;
    const [command] = await db.select({ state: executionCommands.state }).from(executionCommands)
      .innerJoin(hitlApiAnswerReceipts, eq(hitlApiAnswerReceipts.hitlRequestId, question.id))
      .where(and(eq(executionCommands.id, question.deliveryCommandId),
        eq(executionCommands.runId, run.id), eq(executionCommands.kind, "session.input"),
        eq(executionCommands.executionAssignmentId, run.executionAssignmentId),
        eq(hitlApiAnswerReceipts.tokenId, identity.tokenId), eq(hitlApiAnswerReceipts.credentialClass, "P"),
        eq(hitlApiAnswerReceipts.ownerUserId, identity.ownerUserId)));
    if (!command || !["queued", "delivering", "succeeded"].includes(command.state)) return false;
  } else {
    const winner = question.answerAttribution;
    if (!isRecoverableForm(question) || winner?.answeredVia !== "personal_token" ||
        winner.tokenId !== identity.tokenId || winner.ownerUserId !== identity.ownerUserId) return false;
    const [file] = await db.select({ role: hitlMediaUses.role }).from(hitlMediaUses)
      .where(and(eq(hitlMediaUses.requestId, question.id), eq(hitlMediaUses.role, "answer"))).limit(1);
    if (file && (!scopes.includes("runs:media:read") || !scopes.includes("hitl:attachments:upload"))) return false;
  }
  const [assignment] = await db.select({ status: assignments.status, actor: actorIdentities })
    .from(assignments).leftJoin(actorIdentities, eq(assignments.assigneeActorId, actorIdentities.id))
    .where(eq(assignments.hitlRequestId, question.id));
  if (!assignment) return true;
  return assignment.status === "claimed" && !!assignment.actor && !assignment.actor.disabledAt &&
    assignment.actor.projectId === run.projectId && (question.kind === "permission"
      ? assignment.actor.tokenId === identity.tokenId : assignment.actor.userId === identity.ownerUserId);
}

export async function authorizeStoredRecovery(
  tx: Db, run: Owner, locked: HitlRequest, identity: RecoveryIdentity,
): Promise<void> {
  const observed = identity.original;
  if (locked.acceptedId !== identity.acceptedId || locked.deliveryCommandId !== observed.deliveryCommandId ||
      locked.kind !== observed.kind || locked.stepId !== observed.stepId ||
      contentDigest(locked.schema) !== contentDigest(observed.schema) ||
      contentDigest(locked.response) !== contentDigest(observed.response) ||
      locked.additionalNote !== observed.additionalNote)
    throw new MaisterError("CONFLICT", "The accepted answer changed during recovery");
  const token = await lockCurrentNativeKnowledgeToken(tx, identity.tokenId);
  if (token.token_kind !== "user" || token.project_id || token.company_id || token.bound_run_id ||
      token.owner_user_id !== identity.ownerUserId || !run.projectId ||
      !(await lockProjectWriteGrant(tx, run.projectId, identity.ownerUserId, ["answerHitl"])) ||
      !(await canRecoverAnswer(tx, locked, run, identity, token.scopes ?? ["*"])))
    throw new MaisterError("UNAUTHORIZED", "Stored delivery requires its current authorized responder");
  await authorizeRunKnowledgeDisclosure(tx, { kind: "token", tokenId: identity.tokenId }, run.id);
}

/** The original respond endpoint can also be retried after losing the response. */
export async function authorizePendingReplay(
  tx: Db, run: Owner, locked: HitlRequest, observed: HitlRequest, actor: HitlActor,
): Promise<void> {
  if (!locked.acceptedId || locked.respondedAt || !locked.response) return;
  if (actor.kind === "user" && !actor.personalTokenId) {
    if (locked.answerAttribution && locked.answerAttribution.ownerUserId !== actor.userId)
      throw new MaisterError("UNAUTHORIZED", "Only the original responder can recover this answer");
    return;
  }
  if (actor.kind === "api_token") {
    const [receipt] = await tx.select().from(hitlApiAnswerReceipts)
      .where(eq(hitlApiAnswerReceipts.hitlRequestId, locked.id));
    if (!receipt || receipt.tokenId !== actor.tokenId || receipt.credentialClass !== actor.publicCredential)
      throw new MaisterError("UNAUTHORIZED", "Use the original answer credential");
    if (actor.publicCredential !== "P" || locked.kind !== "permission") return;
  }
  const tokenId = actor.kind === "user" ? actor.personalTokenId : actor.tokenId;
  const ownerUserId = actor.kind === "user" ? actor.userId : actor.ownerUserId;
  if (!tokenId || !ownerUserId) throw new MaisterError("UNAUTHORIZED", "Personal responder required");
  await authorizeStoredRecovery(tx, run, locked, {
    acceptedId: locked.acceptedId, tokenId, ownerUserId, original: observed,
  });
}
