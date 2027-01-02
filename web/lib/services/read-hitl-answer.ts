import "server-only";

import type { Db } from "@/lib/execution-host/db";
import type { TokenActor } from "@/lib/tokens/verify";
import type { HitlRequest } from "@/lib/db/schema";

import { and, eq, isNull } from "drizzle-orm";

import { assertRunKnowledgeDisclosure, isRunKnowledgeUnavailable } from "@/lib/brain/knowledge-run-disclosure";
import { hitlApiAnswerReceipts, hitlMediaUses, hitlRequests, runs, scratchRuns } from "@/lib/db/schema";
import { closedAnswerReason } from "@/lib/hitl-closed-answer";
import { lockProjectReadGrant, lockProjectWriteGrant } from "@/lib/project-action-authority";
import { readAuthorizedAssignmentInput } from "@/lib/specialist-assignments/context";
import { assertCompanyRunReadAccess } from "@/lib/agents/company-run-read-access";
import { assertScratchRunVisibleForActor, unavailableScratchRun } from "@/lib/scratch-runs/visibility";
import { readStoredStructuredAskResponse } from "@/lib/structured-ask";
import { readPackageAnswerDelivery } from "./flow-question-media-delivery";
import { answerSuccessor } from "./hitl-continuation";
import { agentAnswerFileDelivery } from "./agent-question-media";
import { canRecoverAnswer } from "./hitl-delivery-recovery";

type Reader = TokenActor & { ownerUserId: string };
type FileDelivery = "unknown" | "unneeded" | "delivered" | "pending" | "refused";

async function fileDelivery(db: Db, question: HitlRequest, successor?: string): Promise<FileDelivery> {
  const [file] = await db.select({ field: hitlMediaUses.fieldId }).from(hitlMediaUses).where(and(
    eq(hitlMediaUses.requestId, question.id), eq(hitlMediaUses.role, "answer"),
  )).limit(1);
  if (!file) return "unneeded";
  if (question.retriggerEventId && successor)
    return agentAnswerFileDelivery(db, question.id, successor);
  const stored = readStoredStructuredAskResponse(question.response);
  if (!stored.success) return "unknown";
  // The file consumer is keyed by the original private answer. Only its disposition leaves the server.
  const native = await readPackageAnswerDelivery(db, {
    runId: question.runId, requestId: question.id, kind: question.kind, formId: question.stepId,
    storedSchema: question.schema,
  }, stored.data.answers);
  if (native) return native;
  if (question.supersededAt || question.continuationOutcome === "refused" ||
      question.continuationOutcome === "skipped") return "refused";
  if (question.flowNodeAttemptId || question.scratchQuestionSource)
    return question.respondedAt ? "delivered" : "pending";
  return "pending";
}

async function visibleSuccessor(db: Db, question: HitlRequest, actor: Reader, projectId: string | null) {
  if (question.successorRunId === question.runId)
    return { id: question.runId, outcome: question.continuationOutcome };
  if (question.assignedQuestionVersion !== null && question.successorRunId && projectId) {
    try {
      await assertRunKnowledgeDisclosure(db, { kind: "token", tokenId: actor.tokenId }, question.successorRunId);
      return { id: question.successorRunId, outcome: question.continuationOutcome ?? "queued" };
    } catch (error) {
      if (isRunKnowledgeUnavailable(error)) return undefined;
      throw error;
    }
  }
  if (!projectId || !question.taskId || !question.retriggerEventId) return undefined;
  const next = await answerSuccessor(db, question.retriggerEventId, question.id);
  if (!next || next.projectId !== projectId || (question.successorRunId && next.id !== question.successorRunId))
    return undefined;
  try {
    await assertRunKnowledgeDisclosure(db, { kind: "token", tokenId: actor.tokenId }, next.id);
    return { id: next.id, outcome: next.status === "Pending" ? "queued" : "continued" };
  } catch (error) {
    if (isRunKnowledgeUnavailable(error)) return undefined;
    throw error;
  }
}

export async function readHitlAnswer(
  db: Db, actor: Reader, projectId: string | null, runId: string, questionId: string,
) {
  const recipient = { kind: "token" as const, tokenId: actor.tokenId };
  const authorize = async () => {
    if (!projectId) await assertCompanyRunReadAccess(db, actor.ownerUserId, runId);
    else if (!(await db.transaction((tx) => lockProjectReadGrant(tx, projectId, actor.ownerUserId))))
      throw unavailableScratchRun();
    await assertScratchRunVisibleForActor(db, runId, actor.ownerUserId);
    await assertRunKnowledgeDisclosure(db, recipient, runId);
  };
  await authorize();
  const [entry] = await db.select({
    question: hitlRequests, api: hitlApiAnswerReceipts, author: scratchRuns.createdByUserId,
    runStatus: runs.status, dialog: scratchRuns.dialogStatus, budgetState: runs.budgetState,
    currentStepId: runs.currentStepId, executionAssignmentId: runs.executionAssignmentId,
  }).from(hitlRequests).innerJoin(runs, eq(runs.id, hitlRequests.runId))
    .leftJoin(scratchRuns, eq(scratchRuns.runId, runs.id))
    .leftJoin(hitlApiAnswerReceipts, eq(hitlApiAnswerReceipts.hitlRequestId, hitlRequests.id))
    .where(and(eq(hitlRequests.id, questionId), eq(hitlRequests.runId, runId),
      projectId ? eq(runs.projectId, projectId) : isNull(runs.projectId)));
  if (!entry || !["permission", "human", "form", "agent_question"].includes(entry.question.kind))
    throw unavailableScratchRun();
  const { question, api } = entry;
  const { specialistAssignmentId, specialistInputRevision, specialistAnswerInputRevision } = question;
  if (specialistAssignmentId) {
    if (specialistInputRevision === null) throw unavailableScratchRun();
    await db.transaction(async (tx) => {
      await readAuthorizedAssignmentInput(tx, recipient, specialistAssignmentId, specialistInputRevision);
      if (specialistAnswerInputRevision !== null)
        await readAuthorizedAssignmentInput(tx, recipient, specialistAssignmentId, specialistAnswerInputRevision);
    });
  }
  if (question.scratchQuestionSource && (entry.author !== actor.ownerUserId ||
      !question.scratchQuestionReadyAt || (!question.acceptedId && !question.supersededAt &&
      (entry.runStatus !== "NeedsInput" || entry.dialog !== "NeedsInput")))) throw unavailableScratchRun();
  const identity = question.answerAttribution;
  if (!question.acceptedId || !question.answerAcceptedAt || (!api && !identity)) {
    if (!question.supersededAt && !question.respondedAt) {
      if ((question.kind === "agent_question" && question.activationState === "pending_termination") ||
          (question.kind === "permission" && entry.budgetState?.pauseCheckpoint))
        return { state: "pending_termination", retryAllowed: false, nextAction: "wait" };
      if (question.kind === "agent_question" && question.activationState === "failed")
        return { state: "unanswered", retryAllowed: false, nextAction: "none" };
    }
    const state = question.supersededAt ? "superseded"
      : question.response !== null || question.answerAcceptedAt ? "unknown"
      : question.respondedAt ? "unanswered" : "open";
    return { state, retryAllowed: false, nextAction: state === "open" || state === "unknown" ? "open_web" : "none" };
  }
  const closed = question.closedUndeliveredAt || closedAnswerReason(question.response);
  const state = question.supersededAt ? "superseded" : closed ? "closed_undelivered" : "accepted";
  const delivery = closed ? "failed" : question.respondedAt ? "delivered"
    : question.lastDeliveryErrorCode ? "failed" : "pending";
  const channel = api ? "api" : identity?.answeredVia === "personal_token" ? "personal" : "session";
  const sameCredential = api ? api.tokenId === actor.tokenId
    : identity?.answeredVia === "personal_token" && identity.tokenId === actor.tokenId;
  const winnerId = api ? api.ownerUserId : identity?.ownerUserId;
  const successor = await visibleSuccessor(db, question, actor, projectId);
  const successorRunId = successor?.id;
  const files = await fileDelivery(db, question, successorRunId);
  // An acknowledged event may never be redelivered after the queued launch starts.
  const formAdvanced = question.continuationOutcome === "queued" && !question.retriggerEventId &&
    (question.stepId !== entry.currentStepId || !["NeedsInput", "NeedsInputIdle"].includes(entry.runStatus));
  const continuation = formAdvanced ? "continued" : successor?.outcome ?? (question.continuationOutcome === "pending" &&
    !question.retriggerEventId && delivery === "delivered" && files !== "pending"
      ? "terminal" : question.continuationOutcome ?? "unknown");
  const reason = question.lastDeliveryErrorReason ?? question.continuationReason;
  // A re-parked answer has no dispatch wake. Its files remain available for
  // an explicit retry, but pending bytes alone cannot advance the checkpoint.
  const needsRecovery = question.assignedQuestionVersion !== null &&
    entry.runStatus === "NeedsInputIdle" && continuation === "refused";
  const retryAllowed = state === "accepted" && sameCredential && projectId !== null &&
    await canRecoverAnswer(db, question, {
    id: runId, status: entry.runStatus, projectId, currentStepId: entry.currentStepId,
    executionAssignmentId: entry.executionAssignmentId,
  }, { tokenId: actor.tokenId, ownerUserId: actor.ownerUserId, acceptedId: question.acceptedId }, actor.scopes) &&
    await db.transaction((tx) => lockProjectWriteGrant(tx, projectId, actor.ownerUserId, ["answerHitl"]));
  await authorize();
  return {
    acceptedId: question.acceptedId, acceptedAt: question.answerAcceptedAt.toISOString(), state, delivery,
    fileDelivery: files, channel, sameCredential, attempts: question.deliveryAttemptCount,
    winner: !winnerId ? "project_service" : winnerId === actor.ownerUserId ? "self" : "another_user",
    continuation, ...(successorRunId && { successorRunId }), ...(reason && { reason }),
    retryAllowed,
    nextAction: retryAllowed ? "retry_delivery" : state !== "accepted" ? "none"
      : needsRecovery || delivery === "failed" ? "open_web"
      : delivery === "pending" || files === "pending" || ["queued", "pending"].includes(continuation) ? "wait" : "none",
  };
}
