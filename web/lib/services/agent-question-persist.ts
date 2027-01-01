import "server-only";

import type { AssignedQuestionDisposition } from "./agent-question-contract";
import type {
  CreateAgentQuestionInput,
  Db,
  PendingQuestion,
  Tx,
} from "./agent-question-types";

import { randomUUID } from "node:crypto";

import { and, eq, sql } from "drizzle-orm";
import pino from "pino";

import {
  assertOperationalAdapterResumeSupported,
  REMOTE_OPERATIONAL_PROFILES,
} from "@/lib/agents/operational-remote-launch";
import * as schema from "@/lib/db/schema";
import { MaisterError } from "@/lib/errors";
import { captureAgentPauseSource } from "@/lib/execution-host/agent-pause-source";
import { evaluateAssignmentCapability } from "@/lib/execution-host/capability-decision";
import { loadActiveRunSession } from "@/lib/runs/active-run-session";
import { createHitlRequest } from "@/lib/runs/hitl-create";

import { assertMediaQuestionAssignment } from "./structured-ask-media";
import {
  assignedQuestionPayloadDigest,
  inTransaction,
  sameQuestionPayload,
} from "./agent-question-types";
import {
  ASSIGNED_QUESTION_CONTINUATION_VERSION,
  isMediaStructuredAsk,
  isStructuredAskForm,
  storeHumanAskForm,
  STRUCTURED_ASK_VERSION_UNAVAILABLE,
} from "./agent-question-contract";

const { hitlRequests, projectTokens, runs, taskClarifications, tasks } = schema;

const log = pino({
  name: "agent-question",
  level: process.env.LOG_LEVEL ?? "info",
});

type SourceRunRow = {
  id: string;
  projectId: string | null;
  taskId: string | null;
  agentId: string | null;
  agentKind: string | null;
  executionRole: string | null;
  executionAssignmentId: string | null;
  runKind: string;
  status: string;
};

type ExistingQuestionRow = {
  id: string;
  prompt: string;
  schema: unknown;
  reTriggerMode: string | null;
  activationState: string | null;
  supersededAt: Date | null;
  respondedAt: Date | null;
  assignedQuestionVersion: number | null;
  assignedQuestionTurnOrdinal: number | null;
  assignedQuestionRequestKey: string | null;
  assignedQuestionPayloadDigest: string | null;
};

type ParsedAssignedContinuation = {
  isAssignedPrimary: boolean;
  assignedRequestKey: string | null;
  assignedRequestedDisposition: AssignedQuestionDisposition | null;
  assignedContinuationInstruction: string | null;
  assignedPayloadDigest: string | null;
};

async function assertSourceTokenActive(
  tx: Tx,
  sourceRunId: string,
  taskId: string,
  sourceTokenId: string | undefined,
): Promise<void> {
  if (!sourceTokenId) return;

  const [token] = await tx
    .select({
      id: projectTokens.id,
      revokedAt: projectTokens.revoked_at,
      expiresAt: projectTokens.expires_at,
    })
    .from(projectTokens)
    .where(eq(projectTokens.id, sourceTokenId))
    .for("share");

  if (
    !token ||
    token.revokedAt !== null ||
    (token.expiresAt !== null && token.expiresAt.getTime() <= Date.now())
  ) {
    log.warn(
      {
        sourceRunId,
        taskId,
        tokenId: sourceTokenId,
        reason: "token_revoked",
      },
      "agent human ask refused: issuing token is revoked or expired",
    );
    throw new MaisterError(
      "UNAUTHENTICATED",
      "Agent token has been revoked or expired",
      { details: { reason: "token_revoked" } },
    );
  }
}

function parseAssignedContinuationParams(
  source: SourceRunRow,
  input: CreateAgentQuestionInput,
): ParsedAssignedContinuation {
  const isAssignedPrimary = source.executionRole === "primary";

  if (
    !isAssignedPrimary &&
    (input.continuationVersion !== undefined ||
      input.continuationDisposition !== undefined ||
      input.continuationInstruction !== undefined)
  ) {
    const reason = "continuation_requires_assigned_primary";

    log.warn(
      {
        sourceRunId: source.id,
        taskId: input.taskId,
        executionRole: source.executionRole,
        reason,
      },
      "Refused assigned continuation on a non-primary question",
    );
    throw new MaisterError(
      "CONFIG",
      "Only assigned primary task runs can request a continuation",
      { details: { reason } },
    );
  }

  if (!isAssignedPrimary) {
    return {
      isAssignedPrimary: false,
      assignedRequestKey: null,
      assignedRequestedDisposition: null,
      assignedContinuationInstruction: null,
      assignedPayloadDigest: null,
    };
  }

  if (
    input.continuationVersion !== undefined &&
    input.continuationVersion !== ASSIGNED_QUESTION_CONTINUATION_VERSION
  ) {
    throw new MaisterError(
      "CONFIG",
      "Unsupported assigned human-question continuationVersion",
      { details: { reason: "unsupported_continuation_version" } },
    );
  }
  if (input.reTriggerMode === "triage") {
    throw new MaisterError(
      "CONFIG",
      "Assigned primary task human asks cannot set reTriggerMode to triage",
      { details: { reason: "contradictory_triage_mode" } },
    );
  }
  if (
    typeof input.requestKey !== "string" ||
    input.requestKey.trim().length === 0 ||
    input.requestKey.length > 128
  ) {
    log.warn(
      {
        sourceRunId: source.id,
        taskId: input.taskId,
        agentId: input.sourceAgentId,
        reason: "request_key_required",
      },
      "assigned primary task human ask refused without per-turn requestKey",
    );
    throw new MaisterError(
      "CONFIG",
      "Assigned primary task human asks require a per-turn requestKey (1..128 characters)",
      { details: { reason: "request_key_required" } },
    );
  }

  const assignedRequestKey = input.requestKey;
  const assignedRequestedDisposition =
    input.continuationDisposition ?? "resume";
  const assignedContinuationInstruction = input.continuationInstruction ?? null;

  if (
    assignedContinuationInstruction !== null &&
    (assignedContinuationInstruction.trim().length === 0 ||
      assignedContinuationInstruction.length > 2000)
  ) {
    throw new MaisterError(
      "CONFIG",
      "continuationInstruction must be 1..2000 non-whitespace characters",
      { details: { reason: "continuation_instruction_invalid" } },
    );
  }

  const assignedPayloadDigest = assignedQuestionPayloadDigest({
    question: input.question,
    schema: input.schema,
    reTriggerMode: input.reTriggerMode,
    requestedDisposition: assignedRequestedDisposition,
    continuationInstruction: assignedContinuationInstruction,
  });

  return {
    isAssignedPrimary: true,
    assignedRequestKey,
    assignedRequestedDisposition,
    assignedContinuationInstruction,
    assignedPayloadDigest,
  };
}

function findExistingQuestionReplay(
  source: SourceRunRow,
  existingRows: readonly ExistingQuestionRow[],
  input: CreateAgentQuestionInput,
  continuation: ParsedAssignedContinuation,
): PendingQuestion | null {
  if (continuation.isAssignedPrimary) {
    const openAssigned = existingRows.find(
      (row) =>
        row.assignedQuestionVersion ===
          ASSIGNED_QUESTION_CONTINUATION_VERSION &&
        row.supersededAt === null &&
        row.respondedAt === null &&
        row.activationState !== "failed",
    );

    if (!openAssigned) return null;

    if (
      openAssigned.assignedQuestionRequestKey ===
        continuation.assignedRequestKey &&
      openAssigned.assignedQuestionPayloadDigest ===
        continuation.assignedPayloadDigest
    ) {
      return {
        id: openAssigned.id,
        taskId: input.taskId,
        runId: input.sourceRunId,
        activationState:
          openAssigned.activationState as PendingQuestion["activationState"],
        created: false,
      };
    }

    throw new MaisterError(
      "CONFLICT",
      "source primary agent already has an open human ask with a different request key or payload",
      { details: { reason: "agent_question_conflict" } },
    );
  }

  const existing = existingRows.find((row) => {
    if (source.agentKind !== "operational" || row.respondedAt === null)
      return true;
    const proof = row.schema as {
      agentPrompt?: { assignmentId?: string };
    } | null;

    return proof?.agentPrompt?.assignmentId === source.executionAssignmentId;
  });

  if (!existing) return null;

  if (
    existing.supersededAt === null &&
    sameQuestionPayload(existing, input) &&
    existing.activationState !== "failed"
  ) {
    return {
      id: existing.id,
      taskId: input.taskId,
      runId: input.sourceRunId,
      activationState:
        existing.activationState as PendingQuestion["activationState"],
      created: false,
    };
  }

  throw new MaisterError(
    "CONFLICT",
    "source agent already has a different or terminal human ask",
  );
}

function findMatchingTurnReplay(
  existingRows: readonly ExistingQuestionRow[],
  input: CreateAgentQuestionInput,
  continuation: ParsedAssignedContinuation,
  turnOrdinal: number,
): PendingQuestion | null {
  if (!continuation.isAssignedPrimary) return null;

  const matchingTurnRow = existingRows.find(
    (row) =>
      row.assignedQuestionVersion === ASSIGNED_QUESTION_CONTINUATION_VERSION &&
      row.assignedQuestionTurnOrdinal === turnOrdinal &&
      row.assignedQuestionRequestKey === continuation.assignedRequestKey,
  );

  if (!matchingTurnRow) return null;

  if (
    matchingTurnRow.supersededAt === null &&
    matchingTurnRow.activationState !== "failed" &&
    matchingTurnRow.assignedQuestionPayloadDigest ===
      continuation.assignedPayloadDigest
  ) {
    return {
      id: matchingTurnRow.id,
      taskId: input.taskId,
      runId: input.sourceRunId,
      activationState:
        matchingTurnRow.activationState as PendingQuestion["activationState"],
      created: false,
    };
  }

  throw new MaisterError(
    "CONFLICT",
    "source primary agent already used this requestKey on the current turn with a different or failed payload",
    { details: { reason: "agent_question_conflict" } },
  );
}

async function resolveCheckpointedPauseSource(
  tx: Tx,
  source: SourceRunRow,
  input: CreateAgentQuestionInput,
  isAssignedPrimary: boolean,
): Promise<{
  pauseSource: Awaited<ReturnType<typeof captureAgentPauseSource>>;
  sessionRunnerSnapshot: Awaited<
    ReturnType<typeof loadActiveRunSession>
  > extends infer S
    ? S extends { runnerSnapshot: infer R }
      ? R | null
      : null
    : null;
}> {
  const [hostOwnedWs] = await tx
    .select({ ownershipKind: schema.workspaces.ownershipKind })
    .from(schema.workspaces)
    .where(
      and(
        eq(schema.workspaces.runId, source.id),
        eq(schema.workspaces.ownershipKind, "host_owned"),
      ),
    )
    .limit(1);

  if (hostOwnedWs?.ownershipKind === "host_owned") {
    if (
      source.agentKind === "operational" &&
      !REMOTE_OPERATIONAL_PROFILES.interactiveHitl
    ) {
      throw new MaisterError(
        "PRECONDITION",
        "Interactive human questions for remote operational agents are not yet enabled",
        { details: { reason: "workspace_protocol_unsupported" } },
      );
    }
    const sessionForResumeCheck = await loadActiveRunSession(tx, source.id);
    const adapterId = sessionForResumeCheck?.runnerSnapshot?.adapter;

    if (source.agentKind === "operational" && adapterId) {
      assertOperationalAdapterResumeSupported(adapterId);
    }
    const checkpointDecision = await evaluateAssignmentCapability(
      tx,
      source.executionAssignmentId,
      { kind: "session_checkpoint" },
    );

    if (!checkpointDecision.allowed) {
      log.warn(
        {
          sourceRunId: source.id,
          assignmentId: source.executionAssignmentId,
          executionRole: source.executionRole,
          reason: checkpointDecision.reason,
        },
        "ask_human refused: host lacks session checkpoint capability",
      );
      throw new MaisterError(
        "EXECUTOR_UNAVAILABLE",
        "The selected supervisor does not support session checkpointing for human questions",
        {
          details: {
            reason: "host_transport_operations_unavailable",
            capabilityReason: checkpointDecision.reason,
          },
        },
      );
    }
  }

  const session = await loadActiveRunSession(tx, source.id);
  const missingSourceReason = isAssignedPrimary
    ? "assigned_question_source_missing"
    : "operational_question_source_missing";

  if (!source.executionAssignmentId || !session?.hostSessionId) {
    throw new MaisterError(
      "PRECONDITION",
      "checkpointed human questions require the current owned prompt",
      { details: { reason: missingSourceReason } },
    );
  }

  const pauseSource = await captureAgentPauseSource(tx, {
    runId: source.id,
    assignmentId: source.executionAssignmentId,
    sessionId: session.hostSessionId,
  });

  if (!pauseSource) {
    throw new MaisterError(
      "PRECONDITION",
      "checkpointed human questions require the current owned prompt",
      { details: { reason: missingSourceReason } },
    );
  }

  return {
    pauseSource,
    sessionRunnerSnapshot: session.runnerSnapshot,
  };
}

export async function persistPendingQuestion(
  input: CreateAgentQuestionInput,
  db: Db,
): Promise<PendingQuestion> {
  return await inTransaction(db, async (tx) => {
    const sourceRows = await tx
      .select({
        id: runs.id,
        projectId: runs.projectId,
        taskId: runs.taskId,
        agentId: runs.agentId,
        agentKind: runs.agentKind,
        executionRole: runs.executionRole,
        executionAssignmentId: runs.executionAssignmentId,
        runKind: runs.runKind,
        status: runs.status,
      })
      .from(runs)
      .where(eq(runs.id, input.sourceRunId))
      // A Structured Ask appends a transcript row. Let the concurrent
      // projector check its Run foreign key while it owns the allocator.
      .for("no key update");
    const source = sourceRows[0];

    if (
      !source ||
      source.projectId !== input.projectId ||
      source.taskId !== input.taskId ||
      source.agentId !== input.sourceAgentId ||
      source.runKind !== "agent"
    ) {
      throw new MaisterError("PRECONDITION", "bound agent run is not eligible");
    }

    await assertSourceTokenActive(
      tx,
      source.id,
      input.taskId,
      input.sourceTokenId,
    );

    const continuation = parseAssignedContinuationParams(source, input);

    const taskRows = await tx
      .select({ id: tasks.id })
      .from(tasks)
      .where(
        and(eq(tasks.id, input.taskId), eq(tasks.projectId, input.projectId)),
      )
      .for("update");

    if (!taskRows[0]) {
      throw new MaisterError("PRECONDITION", "task not found for human ask");
    }

    const existingRows = await tx
      .select({
        id: hitlRequests.id,
        prompt: hitlRequests.prompt,
        schema: hitlRequests.schema,
        reTriggerMode: hitlRequests.reTriggerMode,
        activationState: hitlRequests.activationState,
        supersededAt: hitlRequests.supersededAt,
        respondedAt: hitlRequests.respondedAt,
        assignedQuestionVersion: hitlRequests.assignedQuestionVersion,
        assignedQuestionTurnOrdinal: hitlRequests.assignedQuestionTurnOrdinal,
        assignedQuestionRequestKey: hitlRequests.assignedQuestionRequestKey,
        assignedQuestionPayloadDigest:
          hitlRequests.assignedQuestionPayloadDigest,
      })
      .from(hitlRequests)
      .where(
        and(
          eq(hitlRequests.runId, input.sourceRunId),
          eq(hitlRequests.kind, "agent_question"),
        ),
      )
      .for("update");

    const replayed = findExistingQuestionReplay(
      source,
      existingRows,
      input,
      continuation,
    );

    if (replayed) return replayed;

    if (source.status !== "Running") {
      throw new MaisterError(
        "PRECONDITION",
        "agent run is not Running for human ask",
      );
    }

    if (
      input.reTriggerMode === "triage" &&
      input.sourceAgentId !== "core:triager"
    ) {
      throw new MaisterError(
        "UNAUTHORIZED",
        "triage re-trigger is restricted to the core triager",
      );
    }

    const sequenceRows = await tx
      .select({
        maxSeq: sql<number>`coalesce(max(${taskClarifications.seq}), 0)`,
      })
      .from(taskClarifications)
      .where(eq(taskClarifications.taskId, input.taskId));
    const nextSequence = Number(sequenceRows[0]?.maxSeq ?? 0) + 1;
    const hitlRequestId = randomUUID();

    let pauseSource: Awaited<ReturnType<typeof captureAgentPauseSource>> = null;
    const mediaQuestion = isMediaStructuredAsk(input.schema);

    if (mediaQuestion && process.env.MAISTER_R3_TASK_FILE_QUESTIONS !== "1")
      throw new MaisterError(
        "PRECONDITION",
        "Structured Ask v2 is unavailable on this clarification owner",
        {
          details: { reason: STRUCTURED_ASK_VERSION_UNAVAILABLE },
        },
      );

    if (source.agentKind === "operational" || continuation.isAssignedPrimary) {
      const resolvedPause = await resolveCheckpointedPauseSource(
        tx,
        source,
        input,
        continuation.isAssignedPrimary,
      );

      pauseSource = resolvedPause.pauseSource;

      if (pauseSource) {
        const turnReplay = findMatchingTurnReplay(
          existingRows,
          input,
          continuation,
          pauseSource.agentPrompt.promptOrdinal,
        );

        if (turnReplay) return turnReplay;
      }

      if (isMediaStructuredAsk(input.schema))
        await assertMediaQuestionAssignment(
          tx,
          source.executionAssignmentId,
          resolvedPause.sessionRunnerSnapshot,
          { domain: "task" },
        );
    }

    if (mediaQuestion && !pauseSource) {
      const session = await loadActiveRunSession(tx, source.id);

      await assertMediaQuestionAssignment(
        tx,
        source.executionAssignmentId,
        session?.runnerSnapshot ?? null,
        { domain: "task" },
      );
    }

    await createHitlRequest(tx, {
      id: hitlRequestId,
      runId: input.sourceRunId,
      stepId: "agent",
      kind: "agent_question",
      taskId: input.taskId,
      activationState: "pending_termination",
      reTriggerMode: input.reTriggerMode,
      ...(continuation.isAssignedPrimary && pauseSource
        ? {
            assignedQuestionVersion: ASSIGNED_QUESTION_CONTINUATION_VERSION,
            assignedQuestionTurnOrdinal: pauseSource.agentPrompt.promptOrdinal,
            assignedQuestionRequestKey: continuation.assignedRequestKey,
            assignedQuestionPayloadDigest: continuation.assignedPayloadDigest,
            requestedDisposition: continuation.assignedRequestedDisposition,
            continuationInstruction:
              continuation.assignedContinuationInstruction,
          }
        : {}),
      schema: pauseSource
        ? {
            ...storeHumanAskForm(input.schema),
            kind: "agent_question",
            ...pauseSource,
            ...(mediaQuestion && {
              taskQuestionMediaAssignmentId: source.executionAssignmentId,
            }),
          }
        : {
            ...storeHumanAskForm(input.schema),
            ...(mediaQuestion && {
              taskQuestionMediaAssignmentId: source.executionAssignmentId,
            }),
          },
      prompt: input.question,
    });
    if (pauseSource)
      await tx
        .update(runs)
        .set({ status: "NeedsInput" })
        .where(and(eq(runs.id, source.id), eq(runs.status, "Running")));
    await tx.insert(taskClarifications).values({
      id: randomUUID(),
      taskId: input.taskId,
      seq: nextSequence,
      sourceHitlRequestId: hitlRequestId,
      originRunId: input.sourceRunId,
      originAgentId: input.sourceAgentId,
      originKind: "agent_run",
      question: input.question,
      questionSchema: input.schema,
      reTriggerMode: input.reTriggerMode,
    });

    log.info(
      {
        hitlRequestId,
        taskId: input.taskId,
        sourceRunId: input.sourceRunId,
        sourceAgentId: input.sourceAgentId,
        executionRole: source.executionRole,
        assignedQuestionTurnOrdinal:
          pauseSource?.agentPrompt.promptOrdinal ?? null,
        requestedDisposition: continuation.assignedRequestedDisposition,
        activationState: "pending_termination",
        schemaVersion:
          isMediaStructuredAsk(input.schema) ||
          isStructuredAskForm(input.schema)
            ? input.schema.version
            : input.schema.schemaVersion,
        fieldCount:
          isMediaStructuredAsk(input.schema) ||
          isStructuredAskForm(input.schema)
            ? input.schema.sections.reduce(
                (count, section) => count + section.questions.length,
                0,
              )
            : input.schema.fields.length,
      },
      "agent-question-requested",
    );

    return {
      id: hitlRequestId,
      taskId: input.taskId,
      runId: input.sourceRunId,
      activationState: "pending_termination",
      created: true,
    };
  });
}
