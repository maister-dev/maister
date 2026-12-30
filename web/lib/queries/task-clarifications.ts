import "server-only";

import type { TaskClarificationContext } from "@/lib/tasks/clarifications";
import type { HumanAnswerAttribution } from "@/lib/hitl-response-contract";

import { and, asc, eq, sql } from "drizzle-orm";
import pino from "pino";

import { getDb } from "@/lib/db/client";
import { hitlRequests, taskClarifications } from "@/lib/db/schema";
import {
  composeEffectivePrompt,
  deriveAwaitingClarification,
  orderedAnsweredClarifications,
  type ClarificationHistoryRow,
  type ClarificationRequestState,
} from "@/lib/tasks/clarifications";

const log = pino({
  name: "task-clarifications",
  level: process.env.LOG_LEVEL ?? "info",
});

export type ClarificationQueryDb = Pick<ReturnType<typeof getDb>, "select">;

export type TaskClarificationHistory = ClarificationHistoryRow & {
  sourceHitlRequestId: string | null;
  activeQuestion?: boolean;
  originRunId: string | null;
  originAgentId: string | null;
  originKind: "agent_run" | "user";
  reTriggerMode: "agent" | "triage" | "none";
  requesterUserId: string | null;
  recipientUserId: string | null;
  reason: string | null;
  answerFormat: "text" | "choice" | "yes_no" | null;
  blocking: boolean;
  status: "open" | "answered" | "cancelled" | "superseded";
  cancelReason: string | null;
  answerAttribution?: HumanAnswerAttribution | null;
  chosenDisposition?: "resume" | "new_attempt" | "record_only" | null;
  continuationOutcome?:
    | "pending"
    | "queued"
    | "continued"
    | "refused"
    | "skipped"
    | "terminal"
    | null;
  continuationReason?: string | null;
  successorRunId?: string | null;
};

export type TaskClarificationProjection = {
  history: TaskClarificationHistory[];
  clarifications: TaskClarificationContext[];
  awaitingClarification: boolean;
  effectivePrompt: string;
};

export async function getTaskClarificationProjection(
  db: ClarificationQueryDb,
  taskId: string,
  prompt: string,
): Promise<TaskClarificationProjection> {
  const [history, requests] = await Promise.all([
    db
      .select({
        id: taskClarifications.id,
        seq: taskClarifications.seq,
        sourceHitlRequestId: taskClarifications.sourceHitlRequestId,
        activeQuestion: sql<boolean>`coalesce(${hitlRequests.activationState} = 'active'
          AND ${hitlRequests.respondedAt} IS NULL AND ${hitlRequests.supersededAt} IS NULL, false)`,
        originRunId: taskClarifications.originRunId,
        originAgentId: taskClarifications.originAgentId,
        originKind: taskClarifications.originKind,
        question: taskClarifications.question,
        answer: taskClarifications.answer,
        answerAttribution: sql<HumanAnswerAttribution | null>`coalesce(${hitlRequests.answerAttribution}, ${taskClarifications.answerAttribution})`,
        additionalNote: sql<string | null>`coalesce(${hitlRequests.additionalNote}, ${taskClarifications.additionalNote})`,
        answeredAt: taskClarifications.answeredAt,
        supersededAt: taskClarifications.supersededAt,
        reTriggerMode: taskClarifications.reTriggerMode,
        requesterUserId: taskClarifications.requesterUserId,
        recipientUserId: taskClarifications.recipientUserId,
        reason: taskClarifications.reason,
        answerFormat: taskClarifications.answerFormat,
        blocking: taskClarifications.blocking,
        status: taskClarifications.status,
        cancelReason: taskClarifications.cancelReason,
        chosenDisposition: hitlRequests.chosenDisposition,
        continuationOutcome: hitlRequests.continuationOutcome,
        continuationReason: hitlRequests.continuationReason,
        successorRunId: hitlRequests.successorRunId,
      })
      .from(taskClarifications)
      .leftJoin(hitlRequests, eq(hitlRequests.id, taskClarifications.sourceHitlRequestId))
      .where(and(
        eq(taskClarifications.taskId, taskId),
        sql`(${hitlRequests.assignedQuestionVersion} IS NULL OR ${hitlRequests.activationState} = 'active')`,
      ))
      .orderBy(asc(taskClarifications.seq), asc(taskClarifications.id)),
    db
      .select({
        activationState: hitlRequests.activationState,
        respondedAt: hitlRequests.respondedAt,
        supersededAt: hitlRequests.supersededAt,
      })
      .from(hitlRequests)
      .where(
        and(
          eq(hitlRequests.taskId, taskId),
          eq(hitlRequests.kind, "agent_question"),
        ),
      ),
  ]);

  const clarificationHistory: TaskClarificationHistory[] = history;
  const clarifications = orderedAnsweredClarifications(clarificationHistory);
  const awaitingClarification = deriveAwaitingClarification(
    requests as ClarificationRequestState[],
  );

  log.debug(
    {
      taskId,
      clarificationCount: clarifications.length,
      sourceHitlRequestIds: clarificationHistory
        .filter((row) => row.originKind === "agent_run")
        .map((row) => row.sourceHitlRequestId),
      awaitingClarification,
    },
    "task clarification context assembled",
  );

  return {
    history: clarificationHistory,
    clarifications,
    awaitingClarification,
    effectivePrompt: composeEffectivePrompt(prompt, clarifications),
  };
}
