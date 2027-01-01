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
import { answerFlowNodeQuestion } from "../flow-node-answer";
import { agentQuestionOwnerFilter } from "../agent-question-ownership";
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
  assertHumanHitlActor,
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
import { assertAssignedSnapshotResumable } from "./assigned-question-state";
import { releaseAssignmentForRun } from "@/lib/execution-host";
import { runEventWakeBus } from "@/lib/execution-host/events/run-wake";
import { lockProjectWriteGrant } from "@/lib/project-action-authority";
import { assertAgentQuestionResponse } from "@/lib/services/agent-question-response";
import { authorizeRunStructuredAskSelections } from "@/lib/services/structured-ask-options";
import { sendTaskToTriageInTransaction } from "@/lib/services/triage";
import { actorForUserId, recordTaskActivity } from "@/lib/social/activity";
import { decodeAssignmentQuestionSubject } from "@/lib/specialist-assignments/question-authority";
import { canonicalStructuredAskResponse } from "@/lib/structured-ask";
import { tryLockTaskLaunchReservation } from "@/lib/tasks/launch-locks";

async function supersedeSiblingAgentQuestionsInTx(params: {
  source: Pick<Run, "agentKind" | "agentId" | "executionRole">;
  tx: Db;
  taskId: string;
  projectId: string;
  hitlRequestId: string;
  now: Date;
}): Promise<number> {
  const { tx, taskId, projectId, hitlRequestId, now } = params;

  if (params.source.agentKind === "operational") return 0;
  const siblings = await tx
    .select({ id: hitlRequests.id })
    .from(hitlRequests)
    .where(
      and(
        eq(hitlRequests.taskId, taskId),
        eq(hitlRequests.kind, "agent_question"),
        ne(hitlRequests.id, hitlRequestId),
        agentQuestionOwnerFilter(params.source),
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

type AssignedQuestionChoice = "resume" | "new_attempt" | "record_only";

function resolveAssignedQuestionChoice(
  lockedHitl: HitlRequest,
  rawChoice: unknown,
): AssignedQuestionChoice | null {
  if (lockedHitl.assignedQuestionVersion === null) {
    if (rawChoice !== undefined) {
      throw new MaisterError(
        "CONFIG",
        "chosenDisposition is only valid for versioned assigned primary questions",
      );
    }

    return null;
  }

  const requested = lockedHitl.requestedDisposition;

  if (rawChoice === undefined || rawChoice === null) {
    if (requested === "human_choice") {
      throw new MaisterError(
        "NEEDS_INPUT",
        "chosenDisposition is required when requestedDisposition is human_choice",
        { details: { reason: "chosen_disposition_required" } },
      );
    }
    if (
      requested === "resume" ||
      requested === "new_attempt" ||
      requested === "record_only"
    ) {
      return requested;
    }

    throw new MaisterError(
      "PRECONDITION",
      "assigned question has an invalid requestedDisposition",
    );
  }

  if (
    rawChoice !== "resume" &&
    rawChoice !== "new_attempt" &&
    rawChoice !== "record_only"
  ) {
    throw new MaisterError(
      "CONFIG",
      "chosenDisposition must be one of resume, new_attempt, or record_only",
      { details: { reason: "invalid_chosen_disposition" } },
    );
  }

  if (
    requested !== "human_choice" &&
    rawChoice !== requested &&
    rawChoice !== "record_only"
  ) {
    throw new MaisterError(
      "CONFIG",
      `chosenDisposition=${rawChoice} is not permitted for requestedDisposition=${requested}`,
      { details: { reason: "disposition_escalation_forbidden" } },
    );
  }

  return rawChoice;
}

async function finalizeAgentQuestionAnswerInTx(params: {
  tx: Db;
  args: HandlerArgs;
  humanActor: Extract<HitlActor, { kind: "user" }>;
  task: { id: string; projectId: string; number: number; title: string };
  source: {
    status: string;
    runKind: string;
    agentKind: Run["agentKind"];
    agentId: Run["agentId"];
    executionRole: Run["executionRole"];
    taskQualificationSnapshot: Run["taskQualificationSnapshot"];
  };
  lockedHitl: HitlRequest;
  clarification: { id: string; originAgentId: string; blocking: boolean };
  reTriggerMode: "agent" | "triage";
  chosenDisposition: AssignedQuestionChoice | null;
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
    chosenDisposition,
    answerAttribution,
    response,
    additionalNote,
  } = params;
  const { runId, hitlRequestId } = args;
  const isAssignedPrimary = lockedHitl.assignedQuestionVersion !== null;

  assertPersonalHumanAnswerAllowed(answerAttribution);
  if (chosenDisposition === "resume") assertAssignedSnapshotResumable(lockedHitl.schema);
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
      ...(isAssignedPrimary ? { chosenDisposition } : {}),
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
    source,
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
      ...(source.agentKind === "operational" &&
        !clarification.blocking && source.taskQualificationSnapshot && {
          continuingQualifier: { runId, snapshot: source.taskQualificationSnapshot },
        }),
      ...(source.agentKind !== "operational" && {
        clarificationSource: { runId, hitlRequestId },
      }),
    });
  }

  const continuesSourceRun =
    source.agentKind === "operational" ||
    (isAssignedPrimary && chosenDisposition === "resume");

  if (continuesSourceRun) {
    await tx
      .update(runs)
      .set({
        resumeRequestedAt: sql`coalesce(${runs.resumeRequestedAt}, clock_timestamp())`,
      })
      .where(and(eq(runs.id, runId), eq(runs.status, "NeedsInputIdle")));
  } else if (isAssignedPrimary) {
    // Clear any stale pending wake so record_only / unconfirmed new_attempt
    // cannot be resumed by C3 or the continuation worker (EDGE-DAC-02).
    await tx
      .update(runs)
      .set({ resumeRequestedAt: null })
      .where(and(eq(runs.id, runId), eq(runs.status, "NeedsInputIdle")));
  }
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
      ...(isAssignedPrimary
        ? {
            assignedPrimaryQuestion: true,
            chosenDisposition,
            continuesSourceRun: chosenDisposition === "resume",
          }
        : {
            ...(source.agentKind === "operational"
              ? { continuesSourceRun: true }
              : {}),
            ...(reTriggerMode === "agent"
              ? { requestingAgentId: clarification.originAgentId }
              : {}),
          }),
    },
  });

  await bindAnswerContinuation(
    tx,
    runId,
    hitlRequestId,
    task.id,
    isAssignedPrimary
      ? "assigned_primary"
      : source.agentKind === "operational"
        ? "operational"
        : reTriggerMode,
    chosenDisposition ?? undefined,
  );
  const responseStatus =
    continuesSourceRun || (isAssignedPrimary && chosenDisposition === "new_attempt")
      ? 202
      : 200;

  await args.recordSuccessAudit?.(tx, responseStatus);

  return {
    kind: "answered",
    continuesSourceRun,
    sourceRunStatus: source.status,
    reTriggerMode,
    supersededCount,
    chosenDisposition,
  } as const;
}

async function claimAgentQuestionInTx(params: {
  args: HandlerArgs;
  humanActor: Extract<HitlActor, { kind: "user" }>;
  taskId: string;
  response: unknown;
  additionalNote: string | null;
  rawChosenDisposition: unknown;
}): Promise<AgentQuestionResponseOutcome> {
  const {
    args,
    humanActor,
    taskId,
    response,
    additionalNote,
    rawChosenDisposition,
  } = params;
  const { db, runRow, runId, hitlRequestId } = args;

  return db.transaction(async (tx) => {
    if (!runRow.projectId) {
      throw new MaisterError("PRECONDITION", "agent_question task not found");
    }
    // Match project mutation lock order before locking Run, task and question.
    // The requested disposition is immutable. Resolve it again under the row
    // lock so a concurrent answer still follows the exact replay contract.
    const answerAttribution = await resolveAnswerAttribution(tx, humanActor, runRow.projectId);
    const disposition = resolveAssignedQuestionChoice(args.hitlRow, rawChosenDisposition);
    if (disposition === "new_attempt") {
      if (humanActor.personalTokenId || !await lockProjectWriteGrant(
        tx, runRow.projectId, humanActor.userId, ["answerHitl", "launchRun"],
      )) {
        throw new MaisterError(
          "UNAUTHORIZED",
          "Starting a new attempt requires a current interactive project launch grant",
          { details: { reason: "new_attempt_requires_session_launch_authority" } },
        );
      }
    } else if (disposition !== null && !humanActor.personalTokenId &&
      !await lockProjectWriteGrant(tx, runRow.projectId, humanActor.userId, ["answerHitl"])) {
      throw new MaisterError("UNAUTHORIZED", "Current authority to answer this question is required");
    }
    if (args.hitlRow.reTriggerMode === "triage") {
      const [project] = await tx.select({ id: projects.id }).from(projects)
        .where(and(eq(projects.id, runRow.projectId), isNull(projects.archivedAt)))
        .for("share");
      if (!project)
        throw new MaisterError("PRECONDITION", "Triage requires an active project");
      if (!await tryLockTaskLaunchReservation(tx, taskId))
        throw new MaisterError("CONFLICT", "The task launch state is changing. Retry the answer.");
    }

    const sourceRows = await tx
      .select({
        status: runs.status,
        runKind: runs.runKind,
        agentKind: runs.agentKind,
        agentId: runs.agentId,
        executionRole: runs.executionRole,
        taskQualificationSnapshot: runs.taskQualificationSnapshot,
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

    const isAssignedPrimary = lockedHitl.assignedQuestionVersion !== null;
    const chosenDisposition = resolveAssignedQuestionChoice(
      lockedHitl,
      rawChosenDisposition,
    );

    if (chosenDisposition !== disposition)
      throw new MaisterError("CONFLICT", "The requested continuation disposition changed");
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

    const checkpointsSource =
      source?.agentKind === "operational" || isAssignedPrimary;

    if (
      !source ||
      source.runKind !== "agent" ||
      !(checkpointsSource
        ? lockedHitl.respondedAt !== null || source.status === "NeedsInputIdle"
        : AGENT_QUESTION_SOURCE_STATUS_SET.has(source.status))
    ) {
      throw new MaisterError(
        "PRECONDITION",
        "agent_question source run cannot be finalized as Done",
      );
    }
    if (!checkpointsSource && source.status !== "Done") {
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
          checkpointsSource
            ? Object.fromEntries(
                Object.entries(
                  isRecord(lockedHitl.response) ? lockedHitl.response : {},
                ).filter(([key]) => key !== "_agentResume"),
              )
            : lockedHitl.response,
          response,
        ) ||
        (lockedHitl.additionalNote ?? null) !== additionalNote ||
        (isAssignedPrimary && lockedHitl.chosenDisposition !== chosenDisposition)
      ) {
        log.warn(
          {
            runId,
            hitlRequestId,
            existingDisposition: lockedHitl.chosenDisposition,
            requestedChoice: chosenDisposition,
          },
          "agent_question conflicting replay rejected",
        );
        throw new MaisterError(
          "CONFLICT",
          "agent_question already has a different answer",
        );
      }

      await args.recordSuccessAudit?.(tx, 200);

      return {
        kind: "replayed",
        reTriggerMode,
        continuesSourceRun:
          source.agentKind === "operational" ||
          (isAssignedPrimary && lockedHitl.chosenDisposition === "resume"),
        sourceRunStatus: source.status,
        chosenDisposition: lockedHitl.chosenDisposition as AssignedQuestionChoice | null,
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
        blocking: clarification.blocking,
      },
      reTriggerMode,
      chosenDisposition,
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

  assertHumanHitlActor(
    humanActor,
    "an agent_question HITL request requires a human actor",
  );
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
    rawChosenDisposition: body.chosenDisposition,
  });

  if (outcome.kind === "replayed") {
    log.debug(
      {
        runId,
        hitlRequestId,
        reTriggerMode: outcome.reTriggerMode,
        chosenDisposition: outcome.chosenDisposition ?? null,
      },
      "agent_question answer replayed idempotently",
    );

    return NextResponse.json(
      {
        ok: true,
        runStatus:
          outcome.continuesSourceRun || outcome.chosenDisposition
            ? outcome.sourceRunStatus
            : "Done",
        ...(outcome.chosenDisposition
          ? { chosenDisposition: outcome.chosenDisposition }
          : {}),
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
      chosenDisposition: outcome.chosenDisposition ?? null,
      continuesSourceRun: Boolean(outcome.continuesSourceRun),
      supersededCount: outcome.supersededCount,
      latencyMs: Date.now() - startedAt,
    },
    "agent_question answered and disposition committed",
  );

  if (outcome.continuesSourceRun) runEventWakeBus.wake(runId);

  const isAssignedNewAttempt = outcome.chosenDisposition === "new_attempt";
  const isAssignedRecordOnly = outcome.chosenDisposition === "record_only";
  const statusCode =
    outcome.continuesSourceRun || isAssignedNewAttempt ? 202 : 200;

  return NextResponse.json(
    {
      ok: true,
      runStatus:
        outcome.continuesSourceRun || outcome.chosenDisposition
          ? outcome.sourceRunStatus
          : "Done",
      ...(outcome.chosenDisposition
        ? { chosenDisposition: outcome.chosenDisposition }
        : {}),
      ...(outcome.continuesSourceRun
        ? { state: "resume-queued" }
        : isAssignedNewAttempt
          ? { state: "awaiting-successor-confirmation" }
          : isAssignedRecordOnly
            ? { state: "recorded" }
            : {}),
    },
    { status: statusCode },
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
    assertHumanHitlActor(
      actor,
      "A Flow node question requires a human responder",
    );
    assertStructuredAskBodyKeys(
      bodyKeys,
      "Submit response with an optional additional note",
    );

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
    assertHumanHitlActor(
      actor,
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
