import "server-only";

import type { HitlRequest, Run } from "@/lib/db/schema";
import type { Db } from "@/lib/execution-host/db";
import type { JsonValue } from "@/lib/hitl-response-contract";
import type {
  AgentQuestionResponseOutcome,
  HandlerArgs,
  HitlActor,
} from "./types";

import { and, eq, inArray, isNull, ne, sql } from "drizzle-orm";
import { NextResponse } from "next/server";

import {
  answerAssignmentQuestion,
  answerAssignmentQuestionToken,
} from "../assignment-question-response";
import { acceptedAnswer } from "../hitl-answer-receipt";
import { bindAnswerContinuation } from "../hitl-continuation";
import { claimStructuredAskMedia } from "../hitl-media-claim";
import {
  assertPersonalHumanAnswerAllowed,
  authorizePersonalHumanAnswerSource,
  parseHumanAnswerNote,
} from "../human-hitl-authority";

import {
  AGENT_QUESTION_SOURCE_STATUSES,
  AGENT_QUESTION_SOURCE_STATUS_SET,
} from "./types";
import {
  assertStructuredAskBodyKeys,
  isRecord,
  lockHitlRow,
  log,
  payloadsEqual,
  resolveAnswerAttribution,
} from "./shared";

import { revokeAgentRunTokensForRun } from "@/lib/agents/tokens";
import {
  completeAssignment,
  ensureUserActor,
  systemCloseActiveAssignmentsForHitlRequest,
} from "@/lib/assignments/service";
import {
  assignments,
  hitlRequests,
  projects,
  runs,
  taskClarifications,
  tasks,
} from "@/lib/db/schema";
import { emitDomainEvent } from "@/lib/domain-events/outbox";
import { isMaisterError, MaisterError } from "@/lib/errors";
import { releaseAssignmentForRun } from "@/lib/execution-host";
import { runEventWakeBus } from "@/lib/execution-host/events/run-wake";
import { assertAgentQuestionResponse } from "@/lib/services/agent-question-response";
import { authorizeRunStructuredAskSelections } from "@/lib/services/structured-ask-options";
import { sendTaskToTriageInTransaction } from "@/lib/services/triage";
import { actorForUserId, recordTaskActivity } from "@/lib/social/activity";
import { decodeAssignmentQuestionSubject } from "@/lib/specialist-assignments/question-authority";
import { canonicalStructuredAskResponse } from "@/lib/structured-ask";

async function supersedeSiblingAgentQuestionsInTx(params: {
  tx: Db;
  taskId: string;
  projectId: string;
  hitlRequestId: string;
  now: Date;
}): Promise<number> {
  const { tx, taskId, projectId, hitlRequestId, now } = params;
  const siblings = await tx
    .select({ id: hitlRequests.id })
    .from(hitlRequests)
    .where(
      and(
        eq(hitlRequests.taskId, taskId),
        eq(hitlRequests.kind, "agent_question"),
        ne(hitlRequests.id, hitlRequestId),
        isNull(hitlRequests.respondedAt),
        isNull(hitlRequests.supersededAt),
        inArray(hitlRequests.activationState, [
          "pending_termination",
          "active",
        ]),
      ),
    )
    .for("update");
  const siblingIds = siblings.map((sibling: { id: string }) => sibling.id);

  if (siblingIds.length > 0) {
    await tx
      .update(hitlRequests)
      .set({
        supersededAt: now,
        supersededByHitlRequestId: hitlRequestId,
      })
      .where(inArray(hitlRequests.id, siblingIds));
    await tx
      .update(taskClarifications)
      .set({
        supersededAt: now,
        supersededByHitlRequestId: hitlRequestId,
        status: "superseded",
      })
      .where(inArray(taskClarifications.sourceHitlRequestId, siblingIds));

    for (const siblingId of siblingIds) {
      await systemCloseActiveAssignmentsForHitlRequest({
        db: tx,
        hitlRequestId: siblingId,
        projectId,
        reason: "superseded by an answered agent clarification",
      });
    }
  }

  return siblingIds.length;
}

async function finalizeAgentQuestionAnswerInTx(params: {
  tx: Db;
  args: HandlerArgs;
  humanActor: Extract<HitlActor, { kind: "user" }>;
  task: { id: string; projectId: string; number: number; title: string };
  source: { status: string; runKind: string; agentKind: string | null };
  lockedHitl: HitlRequest;
  clarification: { id: string; originAgentId: string };
  reTriggerMode: "agent" | "triage";
  answerAttribution: Awaited<ReturnType<typeof resolveAnswerAttribution>>;
  response: unknown;
  additionalNote: string | null;
}): Promise<AgentQuestionResponseOutcome> {
  const {
    tx,
    args,
    humanActor,
    task,
    source,
    lockedHitl,
    clarification,
    reTriggerMode,
    answerAttribution,
    response,
    additionalNote,
  } = params;
  const { runId, hitlRequestId } = args;

  assertPersonalHumanAnswerAllowed(answerAttribution);
  if (answerAttribution)
    await authorizeRunStructuredAskSelections(
      tx,
      answerAttribution,
      { id: runId, projectId: task.projectId },
      lockedHitl.schema,
      response,
    );

  const assignmentRows = await tx
    .select()
    .from(assignments)
    .where(eq(assignments.hitlRequestId, hitlRequestId))
    .for("update");
  const assignment = assignmentRows[0];
  const assignmentActor = assignment
    ? await ensureUserActor({
        db: tx,
        projectId: task.projectId,
        userId: humanActor.userId,
        label: humanActor.label,
      })
    : null;

  if (
    assignment &&
    assignment.status === "claimed" &&
    assignment.assigneeActorId !== assignmentActor?.id
  ) {
    throw new MaisterError(
      "CONFLICT",
      "agent_question assignment is claimed by another actor",
    );
  }
  if (assignment?.status === "cancelled") {
    throw new MaisterError(
      "CONFLICT",
      "agent_question assignment is already cancelled",
    );
  }

  if (answerAttribution)
    await claimStructuredAskMedia(tx, lockedHitl, answerAttribution, response);
  const now = new Date();

  await tx
    .update(hitlRequests)
    .set({
      ...acceptedAnswer(now),
      response,
      additionalNote,
      answerAttribution,
      respondedAt: now,
    })
    .where(
      and(
        eq(hitlRequests.id, hitlRequestId),
        isNull(hitlRequests.respondedAt),
        eq(hitlRequests.activationState, "active"),
        isNull(hitlRequests.supersededAt),
      ),
    );
  await tx
    .update(taskClarifications)
    .set({
      answer: response as JsonValue,
      answeredByUserId: humanActor.userId,
      answeredAt: now,
      status: "answered",
    })
    .where(
      and(
        eq(taskClarifications.id, clarification.id),
        isNull(taskClarifications.answeredAt),
        isNull(taskClarifications.supersededAt),
      ),
    );

  const supersededCount = await supersedeSiblingAgentQuestionsInTx({
    tx,
    taskId: task.id,
    projectId: task.projectId,
    hitlRequestId,
    now,
  });

  if (assignment && assignmentActor) {
    await completeAssignment({
      db: tx,
      assignmentId: assignment.id,
      actorId: assignmentActor.id,
      eventKind: "responded",
    });
  }

  const eventActor = actorForUserId(humanActor.userId);

  await recordTaskActivity(tx, {
    taskId: task.id,
    projectId: task.projectId,
    actor: eventActor,
    eventKind: "clarification_answered",
    payload: { clarificationId: clarification.id, originKind: "agent_run" },
  });

  if (reTriggerMode === "triage") {
    const projectRows = await tx
      .select({ taskKey: projects.taskKey })
      .from(projects)
      .where(eq(projects.id, task.projectId));
    const project = projectRows[0];

    if (!project) {
      throw new MaisterError(
        "PRECONDITION",
        "agent_question project is missing",
      );
    }

    await sendTaskToTriageInTransaction(tx, {
      taskId: task.id,
      projectId: task.projectId,
      taskRef: `${project.taskKey}-${task.number}`,
      title: task.title,
      actor: eventActor,
      ...(source.agentKind !== "operational" && {
        clarificationSource: { runId, hitlRequestId },
      }),
    });
  }

  if (source.agentKind === "operational")
    await tx
      .update(runs)
      .set({
        resumeRequestedAt: sql`coalesce(${runs.resumeRequestedAt}, clock_timestamp())`,
      })
      .where(and(eq(runs.id, runId), eq(runs.status, "NeedsInputIdle")));
  await emitDomainEvent({
    db: tx,
    kind: "task.clarification_answered",
    projectId: task.projectId,
    taskId: task.id,
    runId,
    actor: eventActor,
    payload: {
      clarificationId: clarification.id,
      hitlRequestId,
      originKind: "agent_run",
      reTriggerMode,
      ...(source.agentKind === "operational"
        ? { continuesSourceRun: true }
        : {}),
      ...(reTriggerMode === "agent"
        ? { requestingAgentId: clarification.originAgentId }
        : {}),
    },
  });

  await bindAnswerContinuation(
    tx,
    runId,
    hitlRequestId,
    task.id,
    source.agentKind === "operational" ? "operational" : reTriggerMode,
  );
  await args.recordSuccessAudit?.(
    tx,
    source.agentKind === "operational" ? 202 : 200,
  );

  return {
    kind: "answered",
    continuesSourceRun: source.agentKind === "operational",
    sourceRunStatus: source.status,
    reTriggerMode,
    supersededCount,
  } as const;
}

async function claimAgentQuestionInTx(params: {
  args: HandlerArgs;
  humanActor: Extract<HitlActor, { kind: "user" }>;
  taskId: string;
  response: unknown;
  additionalNote: string | null;
}): Promise<AgentQuestionResponseOutcome> {
  const { args, humanActor, taskId, response, additionalNote } = params;
  const { db, runRow, runId, hitlRequestId } = args;

  return db.transaction(async (tx) => {
    if (!runRow.projectId) {
      throw new MaisterError("PRECONDITION", "agent_question task not found");
    }
    const sourceRows = await tx
      .select({
        status: runs.status,
        runKind: runs.runKind,
        agentKind: runs.agentKind,
      })
      .from(runs)
      .where(eq(runs.id, runId))
      .for("update");
    const source = sourceRows[0];

    const taskRows = await tx
      .select({
        id: tasks.id,
        projectId: tasks.projectId,
        number: tasks.number,
        title: tasks.title,
      })
      .from(tasks)
      .where(and(eq(tasks.id, taskId), eq(tasks.projectId, runRow.projectId)))
      .for("update");
    const task = taskRows[0];

    if (!task) {
      throw new MaisterError("PRECONDITION", "agent_question task not found");
    }

    const lockedHitl = await lockHitlRow(tx, hitlRequestId);

    if (
      !lockedHitl ||
      lockedHitl.kind !== "agent_question" ||
      lockedHitl.runId !== runId ||
      lockedHitl.taskId !== task.id
    ) {
      throw new MaisterError(
        "PRECONDITION",
        "agent_question no longer matches the requested source run and task",
      );
    }

    const answerAttribution = await resolveAnswerAttribution(
      tx,
      humanActor,
      task.projectId,
    );

    await authorizePersonalHumanAnswerSource(tx, answerAttribution, runId);

    const reTriggerMode = lockedHitl.reTriggerMode;

    if (reTriggerMode !== "agent" && reTriggerMode !== "triage") {
      throw new MaisterError(
        "PRECONDITION",
        "agent_question has an invalid re-trigger mode",
      );
    }

    const clarificationRows = await tx
      .select()
      .from(taskClarifications)
      .where(
        and(
          eq(taskClarifications.sourceHitlRequestId, hitlRequestId),
          eq(taskClarifications.taskId, task.id),
        ),
      )
      .for("update");
    const clarification = clarificationRows[0];

    if (
      !clarification ||
      clarification.originKind !== "agent_run" ||
      !clarification.originAgentId
    ) {
      throw new MaisterError(
        "PRECONDITION",
        "agent_question clarification provenance is missing",
      );
    }

    if (
      !source ||
      source.runKind !== "agent" ||
      !(source.agentKind === "operational"
        ? lockedHitl.respondedAt !== null || source.status === "NeedsInputIdle"
        : AGENT_QUESTION_SOURCE_STATUS_SET.has(source.status))
    ) {
      throw new MaisterError(
        "PRECONDITION",
        "agent_question source run cannot be finalized as Done",
      );
    }
    if (source.agentKind !== "operational" && source.status !== "Done") {
      await tx
        .update(runs)
        .set({ status: "Done", endedAt: new Date(), currentStepId: null })
        .where(
          and(
            eq(runs.id, runId),
            inArray(runs.status, AGENT_QUESTION_SOURCE_STATUSES),
          ),
        );
      await releaseAssignmentForRun(tx, runId, "run_terminal");
      await revokeAgentRunTokensForRun(runId, tx);
    }

    if (lockedHitl.respondedAt !== null) {
      if (
        !payloadsEqual(
          source.agentKind === "operational"
            ? Object.fromEntries(
                Object.entries(
                  isRecord(lockedHitl.response) ? lockedHitl.response : {},
                ).filter(([key]) => key !== "_agentResume"),
              )
            : lockedHitl.response,
          response,
        ) ||
        (lockedHitl.additionalNote ?? null) !== additionalNote
      ) {
        throw new MaisterError(
          "CONFLICT",
          "agent_question already has a different answer",
        );
      }

      await args.recordSuccessAudit?.(tx, 200);

      return {
        kind: "replayed",
        reTriggerMode,
        continuesSourceRun: source.agentKind === "operational",
        sourceRunStatus: source.status,
      } as const;
    }
    if (
      lockedHitl.activationState !== "active" ||
      lockedHitl.supersededAt !== null ||
      lockedHitl.response !== null
    ) {
      throw new MaisterError(
        "CONFLICT",
        "agent_question is not an active unanswered request",
      );
    }

    return finalizeAgentQuestionAnswerInTx({
      tx,
      args,
      humanActor,
      task,
      source,
      lockedHitl,
      clarification: {
        id: clarification.id,
        originAgentId: clarification.originAgentId,
      },
      reTriggerMode,
      answerAttribution,
      response,
      additionalNote,
    });
  });
}

export async function handleAgentQuestionResponse(
  args: HandlerArgs,
): Promise<NextResponse> {
  const { hitlRow, body, runId, hitlRequestId, startedAt } = args;

  const humanActor = args.actor;

  if (humanActor.kind !== "user") {
    throw new MaisterError(
      "UNAUTHORIZED",
      "an agent_question HITL request requires a human actor",
    );
  }
  if (body.response === undefined) {
    throw new MaisterError(
      "CONFIG",
      "response is required for kind=agent_question",
    );
  }
  if (typeof hitlRow.taskId !== "string" || hitlRow.taskId.length === 0) {
    throw new MaisterError(
      "PRECONDITION",
      "agent_question is missing its task binding",
    );
  }

  assertAgentQuestionResponse(body.response, hitlRow.schema);
  const response = canonicalStructuredAskResponse(
    hitlRow.schema,
    body.response,
  );
  const additionalNote = parseHumanAnswerNote(body.additionalNote);
  const taskId = hitlRow.taskId;

  const outcome = await claimAgentQuestionInTx({
    args,
    humanActor,
    taskId,
    response,
    additionalNote,
  });

  if (outcome.kind === "replayed") {
    log.debug(
      { runId, hitlRequestId, reTriggerMode: outcome.reTriggerMode },
      "agent_question answer replayed idempotently",
    );

    return NextResponse.json(
      {
        ok: true,
        runStatus: outcome.continuesSourceRun
          ? outcome.sourceRunStatus
          : "Done",
        idempotent: true,
      },
      { status: 200 },
    );
  }

  log.info(
    {
      runId,
      hitlRequestId,
      reTriggerMode: outcome.reTriggerMode,
      supersededCount: outcome.supersededCount,
      latencyMs: Date.now() - startedAt,
    },
    "agent_question answered and re-trigger fact committed",
  );

  if (outcome.continuesSourceRun) runEventWakeBus.wake(runId);

  return NextResponse.json(
    {
      ok: true,
      runStatus: outcome.continuesSourceRun ? outcome.sourceRunStatus : "Done",
      ...(outcome.continuesSourceRun ? { state: "resume-queued" } : {}),
    },
    { status: outcome.continuesSourceRun ? 202 : 200 },
  );
}

export async function dispatchFlowOrSpecialistAgentQuestion(params: {
  db: Db;
  hitlRow: HitlRequest;
  runRow: Run;
  bodyKeys: readonly string[];
  body: HandlerArgs["body"];
  runId: string;
  hitlRequestId: string;
  actor: HitlActor;
  recordSuccessAudit?: (db: Db, statusCode: number) => Promise<void>;
  wakeFlowQueue?: () => void;
}): Promise<NextResponse | null> {
  const {
    db,
    hitlRow,
    runRow,
    bodyKeys,
    body,
    runId,
    hitlRequestId,
    actor,
    recordSuccessAudit,
    wakeFlowQueue,
  } = params;

  if (hitlRow.flowNodeAttemptId) {
    if (actor.kind !== "user")
      throw new MaisterError(
        "UNAUTHORIZED",
        "A Flow node question requires a human responder",
      );
    assertStructuredAskBodyKeys(
      bodyKeys,
      "Submit response with an optional additional note",
    );
    const { answerFlowNodeQuestion } = await import("../flow-node-answer");

    try {
      const result = await answerFlowNodeQuestion(
        db,
        runId,
        hitlRequestId,
        actor.userId,
        body.response,
        {
          additionalNote: body.additionalNote,
          personalTokenId: actor.personalTokenId,
          audit: recordSuccessAudit,
        },
      );

      if (result.status === 202 && runRow.status === "NeedsInputIdle")
        wakeFlowQueue?.();

      return NextResponse.json(
        { ...result.receipt, ok: true, runStatus: runRow.status },
        { status: result.status },
      );
    } catch (error) {
      if (
        isMaisterError(error) &&
        error.details?.reason === "node_question_closed"
      )
        return NextResponse.json(
          { code: error.code, message: error.message },
          { status: 410 },
        );
      throw error;
    }
  }

  if (typeof hitlRow.specialistAssignmentId === "string") {
    if (actor.kind !== "user")
      throw new MaisterError(
        "UNAUTHORIZED",
        "Assignment clarification requires its actual human responder",
      );
    assertStructuredAskBodyKeys(
      bodyKeys,
      "Assignment Inbox clarification accepts only its exact response field",
    );
    const subject = decodeAssignmentQuestionSubject(hitlRow.schema);
    const input = {
      expectedRevision: subject.expectedRevision + 1,
      inputRevision: subject.inputRevision,
      response: body.response,
      additionalNote: body.additionalNote,
      idempotencyKey: `hitl:${hitlRequestId}`,
    };
    const result = actor.personalTokenId
      ? await answerAssignmentQuestionToken(
          db,
          actor.personalTokenId,
          hitlRow.specialistAssignmentId,
          hitlRequestId,
          input,
          recordSuccessAudit,
        )
      : await answerAssignmentQuestion(
          db,
          actor.userId,
          hitlRow.specialistAssignmentId,
          hitlRequestId,
          input,
          recordSuccessAudit,
        );

    return NextResponse.json(
      {
        ok: true,
        runStatus: runRow.status,
        state: "resume-queued",
        idempotent: result.idempotent,
        inputRevision: result.inputRevision,
      },
      { status: result.idempotent ? 200 : 202 },
    );
  }

  return null;
}
