import "server-only";

import type { Db } from "@/lib/execution-host/db";
import type { HumanAnswerAttribution } from "@/lib/hitl-response-contract";
import type { ScopedHumanAskBody } from "@/lib/services/agent-question-contract";

import { randomUUID } from "node:crypto";

import { and, eq, inArray, isNotNull, isNull, sql } from "drizzle-orm";
import pino from "pino";

import {
  SCRATCH_QUESTION_PREFIX,
  SCRATCH_QUESTION_SCOPE,
  scratchQuestionSourceSchema,
} from "./structured-ask-contract";
import { lockScratchRunRows } from "./turn-completion";

import { lockCurrentNativeKnowledgeToken } from "@/lib/brain/knowledge-token-lock";
import {
  executionCommands,
  hitlRequests,
  runMessages,
  runs,
  scratchRuns,
} from "@/lib/db/schema";
import { MaisterError } from "@/lib/errors";
import { contentDigest } from "@/lib/evaluations/digest";
import { appendRunMessage } from "@/lib/execution-host/events/run-message-store";
import { lockCurrentSessionAssignment } from "@/lib/execution-host/session-binding";
import { lockProjectWriteGrant } from "@/lib/project-action-authority";
import { loadActiveRunSession } from "@/lib/runs/active-run-session";
import {
  createHitlRequest,
  emitHitlDecisionOpened,
} from "@/lib/runs/hitl-create";
import { appendManagerRunStreamEvent } from "@/lib/runs/run-stream-event";
import {
  assertPersonalHumanAnswerAllowed,
  authorizePersonalHumanAnswerSource,
  lockPersonalHumanAnswer,
  parseHumanAnswerNote,
} from "@/lib/services/human-hitl-authority";
import { assertMediaQuestionAssignment } from "@/lib/services/structured-ask-media";
import { claimStructuredAskMedia } from "@/lib/services/hitl-media-claim";
import { acceptedAnswer } from "@/lib/services/hitl-answer-receipt";
import { authorizeRunStructuredAskSelections } from "@/lib/services/structured-ask-options";
import {
  canonicalStructuredAskResponse,
  validateStructuredAskResponse,
  structuredAskDeclaration,
  versionedStructuredAskPublicationSchema,
} from "@/lib/structured-ask";

const log = pino({
  name: "scratch-structured-ask",
  level: process.env.LOG_LEVEL ?? "info",
});

function unavailable(): never {
  throw new MaisterError(
    "PRECONDITION",
    "The Scratch question is unavailable",
    {
      details: { reason: "scratch_question_unavailable" },
    },
  );
}
function operationKey(id: string): string {
  return "scratch-ask:" + id;
}

export async function requestScratchQuestion(
  db: Db,
  tokenId: string,
  body: ScopedHumanAskBody,
) {
  const parsed = versionedStructuredAskPublicationSchema.safeParse(body.schema);

  if (!parsed.success)
    throw new MaisterError(
      "CONFIG",
      "Scratch requires a Structured Ask form",
    );

  return db.transaction(async (tx) => {
    const token = await lockCurrentNativeKnowledgeToken(tx, tokenId);
    const [prefix, runId, assignmentId, epoch] = token.name.split(":");

    if (
      prefix + ":" !== SCRATCH_QUESTION_PREFIX ||
      !runId ||
      !assignmentId ||
      token.token_kind !== "project" ||
      !token.project_id ||
      token.owner_user_id === null ||
      token.scopes?.length !== 1 ||
      token.scopes[0] !== SCRATCH_QUESTION_SCOPE
    )
      unavailable();
    const assignment = await lockCurrentSessionAssignment(tx, {
      runId,
      assignmentId,
    });

    if (!assignment || String(assignment.epoch) !== epoch) unavailable();
    await lockScratchRunRows(tx, runId);
    const [run] = await tx.select().from(runs).where(eq(runs.id, runId));
    const [scratch] = await tx
      .select()
      .from(scratchRuns)
      .where(eq(scratchRuns.runId, runId));
    const projectId = token.project_id;

    if (
      !run ||
      run.runKind !== "scratch" ||
      run.localPackageId !== null ||
      !scratch ||
      run.projectId !== projectId ||
      scratch.createdByUserId !== token.owner_user_id ||
      !(await lockProjectWriteGrant(tx, projectId, scratch.createdByUserId, [
        "operateScratchRun",
      ]))
    )
      unavailable();

    const requestDigest = contentDigest(body);
    const [previous] = await tx
      .select()
      .from(hitlRequests)
      .where(
        and(
          eq(hitlRequests.runId, runId),
          sql`${hitlRequests.scratchQuestionSource}->>'requestKey' = ${body.requestKey}`,
        ),
      )
      .limit(1);

    if (previous?.scratchQuestionSource) {
      const origin = previous.scratchQuestionSource;

      if (
        origin.assignmentId !== assignmentId ||
        origin.assignmentEpoch !== assignment.epoch ||
        origin.requestDigest !== requestDigest
      )
        throw new MaisterError(
          "CONFLICT",
          "Scratch request key already belongs to a different prompt or form",
        );

      return {
        questionId: previous.id,
        state: previous.supersededAt
          ? "closed"
          : previous.respondedAt
            ? "delivered"
            : previous.response
              ? "accepted"
              : previous.scratchQuestionReadyAt
                ? "open"
                : "checkpoint_pending",
      };
    }

    if (
      run.status !== "Running" ||
      !["Starting", "Running"].includes(scratch.dialogStatus)
    )
      unavailable();
    const session = await loadActiveRunSession(tx, runId);

    if (!session?.hostSessionId) unavailable();
    const [command] = await tx
      .select()
      .from(executionCommands)
      .where(
        and(
          eq(executionCommands.runId, runId),
          eq(executionCommands.executionAssignmentId, assignmentId),
          eq(executionCommands.assignmentEpoch, assignment.epoch),
          eq(executionCommands.targetSessionId, session.hostSessionId),
          eq(executionCommands.kind, "session.prompt"),
          eq(executionCommands.ownerKind, "scratch_message"),
          inArray(executionCommands.state, ["delivering", "accepted"]),
        ),
      )
      .orderBy(sql`${executionCommands.createdAt} desc`)
      .limit(1);
    const ref = command?.ownerRef;

    if (
      !command ||
      !ref ||
      !("scratchRunId" in ref) ||
      ref.scratchRunId !== runId ||
      !("incarnationId" in ref) ||
      !("promptOrdinal" in ref)
    )
      unavailable();
    const source = scratchQuestionSourceSchema.safeParse({
      version: 1,
      commandId: command.id,
      incarnationId: ref.incarnationId,
      assignmentId,
      assignmentEpoch: assignment.epoch,
      promptOrdinal: ref.promptOrdinal,
      requestDigest,
      requestKey: body.requestKey,
    });

    if (!source.success) unavailable();
    const [open] = await tx
      .select({ id: hitlRequests.id })
      .from(hitlRequests)
      .where(
        and(
          eq(hitlRequests.runId, runId),
          isNull(hitlRequests.respondedAt),
          isNull(hitlRequests.supersededAt),
          sql`${hitlRequests.scratchQuestionSource}->>'commandId' = ${command.id}`,
        ),
      )
      .limit(1);

    if (open)
      throw new MaisterError(
        "CONFLICT",
        "This Scratch prompt already owns a question",
      );
    const questionId = randomUUID();

    if (parsed.data.version === 2)
      await assertMediaQuestionAssignment(tx, assignment.id, session.runnerSnapshot, { domain: "scratch" });
    await createHitlRequest(
      tx,
      {
        id: questionId,
        runId,
        stepId: "scratch",
        kind: "form",
        prompt: body.question,
        schema: { structuredAsk: parsed.data },
        scratchQuestionSource: source.data,
        scratchQuestionIncarnationId: source.data.incarnationId,
      },
      { silent: true },
    );
    log.info(
      {
        runId,
        questionId,
        commandId: command.id,
        promptOrdinal: source.data.promptOrdinal,
      },
      "Scratch question recorded",
    );

    return { questionId, state: "checkpoint_pending" };
  });
}

/** Open only after the prompt's verified terminal evidence has reached its owner. */
export async function settleScratchQuestion(
  tx: Db,
  runId: string,
  commandId: string,
  open: boolean,
): Promise<void> {
  const [request] = await tx
    .select()
    .from(hitlRequests)
    .where(
      and(
        eq(hitlRequests.runId, runId),
        isNull(hitlRequests.scratchQuestionReadyAt),
        isNull(hitlRequests.supersededAt),
        sql`${hitlRequests.scratchQuestionSource}->>'commandId' = ${commandId}`,
      ),
    )
    .for("update");

  if (!request) return;
  if (!open) {
    await tx
      .update(hitlRequests)
      .set({ supersededAt: new Date() })
      .where(eq(hitlRequests.id, request.id));

    return;
  }
  const [scratch] = await tx
    .select({ dialogStatus: scratchRuns.dialogStatus })
    .from(scratchRuns)
    .where(eq(scratchRuns.runId, runId));

  if (!scratch || !["Starting", "Running"].includes(scratch.dialogStatus)) {
    await tx
      .update(hitlRequests)
      .set({ supersededAt: new Date() })
      .where(eq(hitlRequests.id, request.id));

    return;
  }
  await tx
    .update(hitlRequests)
    .set({ scratchQuestionReadyAt: new Date() })
    .where(eq(hitlRequests.id, request.id));
  await tx
    .update(scratchRuns)
    .set({
      dialogStatus: "NeedsInput",
      activePromptIntent: null,
      updatedAt: new Date(),
    })
    .where(eq(scratchRuns.runId, runId));
  await tx
    .update(runs)
    .set({ status: "NeedsInput", resumeStartedAt: null })
    .where(eq(runs.id, runId));
  await appendRunMessage(tx, {
    runId,
    nodeAttemptId: null,
    role: "system",
    content: "{}",
    projectionToolKey: "structured-ask:" + request.id,
  });
  await emitHitlDecisionOpened(tx, request);
  log.info(
    { runId, questionId: request.id, commandId },
    "Scratch question opened after prompt settlement",
  );
}

export async function answerScratchQuestion(
  db: Db,
  input: {
    runId: string;
    questionId: string;
    userId: string;
    personalTokenId?: string;
    response: unknown;
    additionalNote?: unknown;
    audit?: (tx: Db, status: number) => Promise<void>;
  },
) {
  const note = parseHumanAnswerNote(input.additionalNote);
  const { runId, questionId, userId } = input;

  return db.transaction(async (tx) => {
    await lockScratchRunRows(tx, runId);
    const [run] = await tx.select().from(runs).where(eq(runs.id, runId));
    const [scratch] = await tx
      .select()
      .from(scratchRuns)
      .where(eq(scratchRuns.runId, runId));
    const [question] = await tx
      .select()
      .from(hitlRequests)
      .where(
        and(
          eq(hitlRequests.id, questionId),
          eq(hitlRequests.runId, runId),
          isNotNull(hitlRequests.scratchQuestionSource),
        ),
      )
      .for("update");

    if (
      !run?.projectId ||
      run.runKind !== "scratch" ||
      !scratch ||
      scratch.createdByUserId !== userId ||
      !question?.scratchQuestionReadyAt ||
      question.supersededAt
    )
      unavailable();
    if (
      !(await lockProjectWriteGrant(tx, run.projectId, userId, [
        "operateScratchRun",
        "answerHitl",
      ]))
    )
      throw new MaisterError(
        "UNAUTHORIZED",
        "Scratch answer authority was lost",
      );
    const attribution: HumanAnswerAttribution = input.personalTokenId
      ? await lockPersonalHumanAnswer(tx, input.personalTokenId)
      : { version: 1, answeredVia: "session", ownerUserId: userId };

    if (attribution.ownerUserId !== userId) unavailable();
    const validation = validateStructuredAskResponse(
      structuredAskDeclaration(question.schema),
      input.response,
    );

    if (!validation.ok)
      throw new MaisterError("NEEDS_INPUT", validation.message);
    const response = canonicalStructuredAskResponse(
      question.schema,
      input.response,
    );

    await authorizePersonalHumanAnswerSource(tx, attribution, runId);
    if (question.response !== null) {
      if (
        contentDigest(question.response) !== contentDigest(response) ||
        question.additionalNote !== note
      )
        throw new MaisterError(
          "CONFLICT",
          "The Scratch question already has a different answer",
        );
      const status = question.respondedAt ? 200 : 202;

      await input.audit?.(tx, status);

      return {
        status,
        state: question.respondedAt ? "delivered" : "accepted",
        runStatus: run.status,
      };
    }
    assertPersonalHumanAnswerAllowed(attribution);
    if (scratch.dialogStatus !== "NeedsInput" || run.status !== "NeedsInput")
      throw new MaisterError(
        "CONFLICT",
        "Scratch is no longer waiting for this answer",
      );
    await authorizeRunStructuredAskSelections(
      tx,
      attribution,
      run,
      question.schema,
      input.response,
    );
    await claimStructuredAskMedia(tx, question, attribution, response);
    await tx
      .update(hitlRequests)
      .set({ ...acceptedAnswer(), response, additionalNote: note, answerAttribution: attribution })
      .where(eq(hitlRequests.id, questionId));
    await appendRunMessage(tx, {
      runId,
      nodeAttemptId: null,
      role: "user",
      delivery: "queued",
      viaOperationId: operationKey(questionId),
      senderUserId: userId,
      content: JSON.stringify({
        question: question.prompt,
        response,
        additionalNote: note,
      }),
    });
    await tx
      .update(scratchRuns)
      .set({ dialogStatus: "WaitingForUser", updatedAt: new Date() })
      .where(eq(scratchRuns.runId, runId));
    await tx.update(runs).set({ status: "Running" }).where(eq(runs.id, runId));
    await appendManagerRunStreamEvent(tx, {
      runId,
      sourceKey: "scratch-ask:" + questionId + ":accepted",
      event: {
        type: "hitl.responded",
        data: { hitlRequestId: questionId, state: "accepted" },
      },
    });
    await input.audit?.(tx, 202);
    log.info(
      { runId, questionId, answeredVia: attribution.answeredVia },
      "Scratch answer accepted into the native queue",
    );

    return { status: 202, state: "accepted", runStatus: "Running" };
  });
}

export async function markScratchQuestionDelivered(
  tx: Db,
  runId: string,
  messageId: string,
  commandId: string,
): Promise<void> {
  const [row] = await tx
    .select({ operation: runMessages.viaOperationId })
    .from(runMessages)
    .where(and(eq(runMessages.id, messageId), eq(runMessages.runId, runId)));

  if (!row?.operation?.startsWith("scratch-ask:")) return;
  const questionId = row.operation.slice("scratch-ask:".length);

  await tx
    .update(hitlRequests)
    .set({ respondedAt: new Date(), deliveryCommandId: commandId, continuationOutcome: "continued" })
    .where(
      and(
        eq(hitlRequests.id, questionId),
        eq(hitlRequests.runId, runId),
        isNotNull(hitlRequests.response),
        isNull(hitlRequests.respondedAt),
      ),
    );
}
