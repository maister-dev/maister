import "server-only";

import type { SessionUser } from "@/lib/authz";
import type { Db } from "@/lib/execution-host/db";
import type { PrivateHumanAskBody } from "@/lib/services/agent-question-contract";
import type { LibrarianCardRow } from "@/lib/db/schema";
import type { QuestionUploadOwner } from "@/lib/services/structured-ask-uploads";

import { and, asc, eq, inArray, isNull, sql } from "drizzle-orm";
import pino from "pino";

import {
  appendConversationMessage,
  lockOwnerConversation,
} from "./conversation";
import { lockLibrarianKnowledgeContext } from "./knowledge-authority";
import {
  librarianProjectSources,
  recheckLibrarianProjects,
  turnSourceProjectIds,
  visibleLibrarianCapture,
} from "./disclosed-context";

import {
  librarianCards,
  librarianConversations,
  librarianMessages,
  librarianTurns,
  mediaQuestionSubjects,
  runs,
} from "@/lib/db/schema";
import { getDb } from "@/lib/db/client";
import { STRUCTURED_ASK_RESPONSE_MAX_BYTES } from "@/lib/hitl-response-contract";
import { MaisterError } from "@/lib/errors";
import { contentDigest } from "@/lib/evaluations/digest";
import { validateHitlResponse } from "@/lib/flows/hitl-validate";
import {
  isStructuredAskForm,
  isMediaStructuredAsk,
  privateHumanAskBodySchema,
  STRUCTURED_ASK_VERSION_UNAVAILABLE,
} from "@/lib/services/agent-question-contract";
import { assertMediaQuestionAssignment } from "@/lib/services/structured-ask-media";
import { claimStructuredAskMedia } from "@/lib/services/hitl-media-claim";
import { pinConversationAuthorMaterial, projectConversationAttachmentIds, projectConversationAuthorMaterial } from "@/lib/services/conversation-question-media";
import { loadActiveRunSession } from "@/lib/runs/active-run-session";
import { parseHumanAnswerNote } from "@/lib/services/human-hitl-authority";
import {
  authorizeRunStructuredAskSelections,
  readStructuredAskOptionPage,
  projectStructuredAskDefaults,
  projectStructuredAskAnswer,
} from "@/lib/services/structured-ask-options";
import { canOpenConversationWorktree, pinConversationWorktree, projectStructuredAskReferences } from "@/lib/services/structured-ask-references";
import {
  canonicalStructuredAskResponse,
  structuredAskUsesRepositoryFiles,
  structuredAskPublicationSchema,
  projectUnresolvedStructuredAsk,
  publicStructuredAskAnswers,
} from "@/lib/structured-ask";

const log = pino({
  name: "librarian.questions",
  level: process.env.LOG_LEVEL ?? "info",
});

export type PrivateQuestionState =
  "checkpoint_pending" | "open" | "accepted" | "delivered" | "closed";

function questionState(card: LibrarianCardRow): PrivateQuestionState {
  if (card.questionDeliveredAt) return "delivered";
  if (card.status === "accepted") return "accepted";
  if (card.status !== "pending") return "closed";

  return card.questionCheckpointAt ? "open" : "checkpoint_pending";
}

export function privateQuestionView(card: LibrarianCardRow) {
  const state = questionState(card);

  if (state === "checkpoint_pending") return null;

  const request = privateHumanAskBodySchema.parse(card.payload);
  const structured = isStructuredAskForm(request.schema) || isMediaStructuredAsk(request.schema)
    ? request.schema : null;

  return {
    id: card.id,
    state,
    question: request.question,
    schema: structured
      ? projectUnresolvedStructuredAsk(structured)
      : request.schema,
    answer: structured
      ? (publicStructuredAskAnswers(structured, card.questionAnswer)
          ?.response ?? null)
      : card.questionAnswer,
    additionalNote: card.additionalNote,
    lookupLabels: undefined as Record<string, Record<string, string>> | undefined,
  };
}

export async function resolvedPrivateQuestionView(
  db: Db, card: LibrarianCardRow, ownerId: string, projectIds: readonly string[],
): Promise<ReturnType<typeof privateQuestionView>> {
  const view = privateQuestionView(card);
  if (!view) return null;
  const { schema } = privateHumanAskBodySchema.parse(card.payload);
  if (!isStructuredAskForm(schema) && !isMediaStructuredAsk(schema)) return view;
  const definition = await projectStructuredAskReferences(db, schema, {
    userId: ownerId, principal: { kind: "user", userId: ownerId }, projectIds,
    allowTasks: true, allowBrain: true,
    allowWorktree: async () => canOpenConversationWorktree(db, card.id, ownerId, projectIds),
  });
  const reader = { version: 1 as const, answeredVia: "session" as const, ownerUserId: ownerId };
  const scope = {
    projectId: projectIds.length === 1 ? projectIds[0] ?? null : null,
    sourceProjectIds: projectIds,
  };
  const [displaySchema, answer] = await Promise.all([
    projectStructuredAskDefaults(db, reader, scope, schema, definition),
    projectStructuredAskAnswer(db, reader, scope, schema, card.questionAnswer),
  ]);
  if (answer && isMediaStructuredAsk(schema)) {
    const [subject] = await db.select({ runId: mediaQuestionSubjects.runId })
      .from(mediaQuestionSubjects).where(eq(mediaQuestionSubjects.librarianCardId, card.id));
    if (subject) Object.assign(answer.response.answers, await projectConversationAttachmentIds(db, card.id, subject.runId));
  }

  return {
    ...view,
    schema: isMediaStructuredAsk(schema) && displaySchema.version === 2
      ? await projectConversationAuthorMaterial(db, card.id, ownerId, projectIds, schema, displaySchema)
      : displaySchema,
    ...(answer && { answer: answer.response, lookupLabels: answer.lookupLabels }),
  };
}

export async function openPrivateQuestion(
  tokenId: string,
  request: PrivateHumanAskBody,
  db: Db = getDb(),
) {
  const body = privateHumanAskBodySchema.parse(request);

  if (
    (isStructuredAskForm(body.schema) || isMediaStructuredAsk(body.schema)) &&
    structuredAskUsesRepositoryFiles(body.schema)
  )
    throw new MaisterError(
      "CONFIG",
      "Private questions cannot bind an originating worktree repository catalog",
    );

  return db.transaction(async (tx) => {
    const owner = await lockLibrarianKnowledgeContext(
      tx,
      tokenId,
      "librarian:cards",
    );
    const digest = contentDigest(body);
    const [previous] = await tx
      .select()
      .from(librarianCards)
      .where(
        and(
          eq(librarianCards.questionTurnId, owner.turnId),
          eq(librarianCards.questionKey, body.requestKey),
        ),
      );

    if (previous) {
      if (previous.payloadDigest !== digest)
        throw new MaisterError(
          "CONFLICT",
          "Question request key is already in use",
        );

      return { questionId: previous.id, state: questionState(previous) };
    }
    if (isStructuredAskForm(body.schema)) {
      const checked = structuredAskPublicationSchema.safeParse(body.schema);

      if (!checked.success)
        throw new MaisterError("CONFIG", "Structured Ask declaration exceeds 64 KiB of UTF-8 JSON");
    }
    let mediaRunId: string | null = null;
    if (isMediaStructuredAsk(body.schema)) {
      const [conversation] = await tx.select({ runId: librarianConversations.runId })
        .from(librarianConversations).where(eq(librarianConversations.id, owner.conversationId));
      if (!conversation?.runId || process.env.MAISTER_R3_LIBRARIAN_FILE_QUESTIONS !== "1")
        throw new MaisterError("PRECONDITION", "Structured Ask v2 is unavailable for this private turn", {
          details: { reason: STRUCTURED_ASK_VERSION_UNAVAILABLE },
        });
      const session = await loadActiveRunSession(tx, conversation.runId);
      await assertMediaQuestionAssignment(tx, session?.executionAssignmentId ?? null, session?.runnerSnapshot ?? null, { domain: "librarian" });
      mediaRunId = conversation.runId;
    }
    const [pending] = await tx
      .select({ id: librarianCards.id })
      .from(librarianCards)
      .where(
        and(
          eq(librarianCards.questionTurnId, owner.turnId),
          eq(librarianCards.status, "pending"),
        ),
      );

    if (pending)
      throw new MaisterError(
        "CONFLICT",
        "This turn already has a pending question",
      );
    const [created] = await tx
      .insert(librarianCards)
      .values({
        conversationId: owner.conversationId,
        segmentId: owner.segmentId,
        questionTurnId: owner.turnId,
        questionKey: body.requestKey,
        kind: "question",
        status: "pending",
        target: {},
        payload: body,
        payloadDigest: digest,
        requiresOwner: true,
        // Owner questions remain open across tab close and have no approval TTL.
        expiresAt: new Date("9999-12-31T23:59:59Z"),
      })
      .returning();
    if (mediaRunId && isMediaStructuredAsk(body.schema)) {
      const projectIds = await turnSourceProjectIds(tx, owner.turnId);
      const referenceWorktree = await pinConversationWorktree(tx, body.schema, owner.ownerId, projectIds, body.sourceRunId);
      await tx.insert(mediaQuestionSubjects).values({
        id: created.id, runId: mediaRunId, librarianCardId: created.id, referenceWorktree,
      });
      await pinConversationAuthorMaterial(tx, body.schema, created.id, owner.ownerId, projectIds);
    }

    log.info(
      {
        questionId: created.id,
        turnId: owner.turnId,
        state: "checkpoint_pending",
      },
      "private question recorded",
    );

    return { questionId: created.id, state: questionState(created) };
  });
}

async function lockPrivateQuestion(tx: Db, ownerId: string, cardId: string) {
  const { conversation, segment } = await lockOwnerConversation(tx, ownerId);
  const [card] = await tx
    .select()
    .from(librarianCards)
    .where(
      and(
        eq(librarianCards.id, cardId),
        eq(librarianCards.conversationId, conversation.id),
        eq(librarianCards.kind, "question"),
      ),
    )
    .for("update");

  if (!card?.questionTurnId)
    throw new MaisterError("PRECONDITION", "Question unavailable", {
      details: { reason: "not_found" },
    });
  const [turn] = await tx
    .select()
    .from(librarianTurns)
    .where(eq(librarianTurns.id, card.questionTurnId))
    .for("update");

  if (
    !turn ||
    (await visibleLibrarianCapture(tx, ownerId, turn.knowledgeAccess)) === null
  )
    throw new MaisterError("PRECONDITION", "Question unavailable", {
      details: { reason: "not_found" },
    });
  const sourceProjectIds = await turnSourceProjectIds(tx, turn.id);

  await recheckLibrarianProjects(
    tx,
    ownerId,
    librarianProjectSources(sourceProjectIds),
  );
  if (
    conversation.resetState !== "none" ||
    card.segmentId !== segment.id ||
    questionState(card) === "closed"
  )
    throw new MaisterError("CONFLICT", "Question is closed", {
      details: { reason: "question_closed" },
    });

  return { card, turn, segment, conversation, sourceProjectIds };
}

export function readPrivateQuestionOptions(
  db: Db,
  actor: SessionUser,
  cardId: string,
  questionId: string,
  query: URLSearchParams,
) {
  return db.transaction(async (tx) => {
    const { card, sourceProjectIds } = await lockPrivateQuestion(
      tx,
      actor.id,
      cardId,
    );

    if (questionState(card) !== "open")
      throw new MaisterError("PRECONDITION", "Question unavailable", {
        details: { reason: "structured_ask_lookup_unavailable" },
      });

    return readStructuredAskOptionPage(tx, {
      reader: { kind: "session", id: actor.id },
      role: actor.role,
      schema: privateHumanAskBodySchema.parse(card.payload).schema,
      projectId:
        sourceProjectIds.length === 1 ? (sourceProjectIds[0] ?? null) : null,
      sourceProjectIds,
      query,
      key: "librarian:" + cardId,
      questionId,
    });
  });
}

export async function answerPrivateQuestion(
  ownerId: string,
  cardId: string,
  answer: Record<string, unknown>,
  db: Db = getDb(),
  additionalNote?: unknown,
  bytesRead?: number,
) {
  const note = parseHumanAnswerNote(additionalNote);

  return db.transaction(async (tx) => {
    const { card, turn, segment, conversation, sourceProjectIds } =
      await lockPrivateQuestion(tx, ownerId, cardId);
    const schema = privateHumanAskBodySchema.parse(card.payload).schema;
    if ((isStructuredAskForm(schema) || isMediaStructuredAsk(schema)) && bytesRead !== undefined && bytesRead > STRUCTURED_ASK_RESPONSE_MAX_BYTES)
      throw new MaisterError("CONFIG", "JSON body exceeds its byte limit", {
        details: { reason: "json_body_too_large" },
      });
    const validation = validateHitlResponse(answer, schema);

    if (!validation.ok) throw new MaisterError("CONFIG", validation.message);
    const canonical = canonicalStructuredAskResponse(schema, answer) as Record<
      string,
      unknown
    >;

    if (card.questionAnswer) {
      if (
        contentDigest(card.questionAnswer) !== contentDigest(canonical) ||
        card.additionalNote !== note
      )
        throw new MaisterError(
          "CONFLICT",
          "Another answer has already been accepted",
        );

      return {
        questionId: card.id,
        state: card.questionDeliveredAt
          ? ("delivered" as const)
          : ("accepted" as const),
        conversationId: conversation.id,
      };
    }
    if (!card.questionCheckpointAt || turn.status !== "awaiting_answer")
      throw new MaisterError(
        "CONFLICT",
        "The question has no recoverable checkpoint",
      );
    await authorizeRunStructuredAskSelections(
      tx,
      {
        version: 1,
        ownerUserId: ownerId,
        answeredVia: "session",
      },
      {
        projectId:
          sourceProjectIds.length === 1 ? (sourceProjectIds[0] ?? null) : null,
        sourceProjectIds,
      },
      schema,
      canonical,
    );
    if (isMediaStructuredAsk(schema) && conversation.runId)
      await claimStructuredAskMedia(tx, { id: card.id, runId: conversation.runId, schema }, {
        version: 1, answeredVia: "session", ownerUserId: ownerId,
      }, canonical);
    await tx
      .update(librarianCards)
      .set({
        status: "accepted",
        questionAnswer: canonical,
        additionalNote: note,
        decidedAt: new Date(),
      })
      .where(eq(librarianCards.id, card.id));
    await tx
      .update(librarianTurns)
      .set({
        status: "queued",
        startAttempts: 0,
        startLeaseAt: null,
        deadlineAt: null,
      })
      .where(eq(librarianTurns.id, turn.id));
    await appendConversationMessage(tx, {
      conversationId: conversation.id,
      segmentId: segment.id,
      authorKind: "system",
      body: "private_answer_queued",
      turnId: turn.id,
      cardId: card.id,
      sourceProjectIds,
    });
    log.info(
      { questionId: card.id, turnId: turn.id, state: "accepted" },
      "private answer queued",
    );

    return {
      questionId: card.id,
      state: "accepted" as const,
      conversationId: conversation.id,
    };
  });
}

export async function privateAnswerContext(tx: Db, turnId: string) {
  const records = await tx
    .select({ card: librarianCards, message: librarianMessages })
    .from(librarianCards)
    .innerJoin(
      librarianMessages,
      and(
        eq(librarianMessages.cardId, librarianCards.id),
        eq(librarianMessages.turnId, turnId),
        eq(librarianMessages.authorKind, "system"),
      ),
    )
    .where(
      and(
        eq(librarianCards.questionTurnId, turnId),
        eq(librarianCards.status, "accepted"),
      ),
    )
    .orderBy(asc(librarianMessages.seq));

  return {
    text: records
      .map(({ card }) =>
        JSON.stringify({
          question: privateHumanAskBodySchema.parse(card.payload).question,
          answer: card.questionAnswer,
          ...(card.additionalNote === null
            ? {}
            : { additionalNote: card.additionalNote }),
        }),
      )
      .join("\n"),
    messageIds: records.map(({ message }) => message.id),
    mediaCardIds: records.filter(({ card }) => !card.questionDeliveredAt &&
      isMediaStructuredAsk(privateHumanAskBodySchema.parse(card.payload).schema))
      .map(({ card }) => card.id),
    hasUndeliveredAnswer: records.some(({ card }) => !card.questionDeliveredAt),
    sources: librarianProjectSources(
      records.flatMap(({ message }) => message.sourceProjectIds),
    ),
  };
}

export async function privateQuestionFilesForTurn(
  tx: Db, ownerId: string, turnId: string, startAttempt: number, cardIds: readonly string[],
) {
  const files = [];
  for (const cardId of cardIds) {
    const { card, turn, conversation } = await lockPrivateQuestion(tx, ownerId, cardId);
    if (!conversation.runId || turn.id !== turnId || turn.status !== "running" ||
        turn.startAttempts !== startAttempt || card.status !== "accepted" ||
        !card.questionAnswer || card.questionDeliveredAt)
      throw new MaisterError("PRECONDITION", "Answer media no longer belongs to this private turn", {
        details: { reason: "answer_media_delivery_unavailable" },
      });
    files.push({ runId: conversation.runId, requestId: card.id, userId: ownerId });
  }
  return files;
}

export async function privateQuestionUploadOwner(
  db: Db, userId: string, requestId: string, fieldId: string,
): Promise<QuestionUploadOwner> {
  const lockConversation: NonNullable<QuestionUploadOwner["lockConversation"]> = async (tx) => {
    const { card, turn, conversation } = await lockPrivateQuestion(tx, userId, requestId);
    const [run] = conversation.runId ? await tx.select().from(runs)
      .where(eq(runs.id, conversation.runId)).for("no key update") : [];
    if (run?.runKind !== "librarian" || !run.executionAssignmentId)
      throw new MaisterError("PRECONDITION", "Question unavailable", { details: { reason: "not_found" } });
    return {
      run,
      question: { schema: privateHumanAskBodySchema.parse(card.payload).schema, response: card.questionAnswer },
      source: {
        assignmentId: run.executionAssignmentId, assignmentEpoch: null, releasedReason: "parked",
        open: card.status === "pending" && !!card.questionCheckpointAt &&
          turn.status === "awaiting_answer" && run.status === "NeedsInputIdle",
      },
    };
  };
  const { run } = await db.transaction(lockConversation);
  return { runId: run.id, fieldId, requestId, userId, lockConversation };
}

export async function authorizePrivateQuestionAttachment(tx: Db, userId: string, cardId: string) {
  const { card, conversation, sourceProjectIds } = await lockPrivateQuestion(tx, userId, cardId);
  if (!conversation.runId)
    throw new MaisterError("PRECONDITION", "Question unavailable", { details: { reason: "not_found" } });
  const { schema } = privateHumanAskBodySchema.parse(card.payload);
  if (!isMediaStructuredAsk(schema))
    throw new MaisterError("PRECONDITION", "Question unavailable", { details: { reason: "not_found" } });
  return { requestId: card.id, runId: conversation.runId, userId, projectIds: sourceProjectIds, schema };
}

export async function checkpointPrivateQuestions(
  tx: Db,
  turnId: string,
): Promise<LibrarianCardRow | null> {
  // The owning prompt result and this receipt commit in the same transaction.
  await tx
    .update(librarianCards)
    .set({ questionDeliveredAt: new Date() })
    .where(
      and(
        eq(librarianCards.questionTurnId, turnId),
        eq(librarianCards.status, "accepted"),
        isNull(librarianCards.questionDeliveredAt),
      ),
    );
  const [pending] = await tx
    .update(librarianCards)
    .set({ questionCheckpointAt: new Date() })
    .where(
      and(
        eq(librarianCards.questionTurnId, turnId),
        eq(librarianCards.status, "pending"),
      ),
    )
    .returning();

  return pending ?? null;
}

export async function closeUndeliveredQuestions(
  tx: Db,
  turnId: string,
): Promise<null> {
  await tx
    .update(librarianCards)
    .set({
      status: "superseded",
      decidedAt: sql`coalesce(${librarianCards.decidedAt}, now())`,
    })
    .where(
      and(
        eq(librarianCards.questionTurnId, turnId),
        inArray(librarianCards.status, ["pending", "accepted"]),
        isNull(librarianCards.questionDeliveredAt),
      ),
    );

  return null;
}
