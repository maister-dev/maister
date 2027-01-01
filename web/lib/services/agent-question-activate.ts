import "server-only";

import type {
  AgentQuestionActivationDeps,
  AgentQuestionResult,
  Db,
  PendingQuestion,
  SourceSessionTeardown,
} from "./agent-question-types";
import type { ParkedWritableWorktreeSnapshot } from "@/lib/agents/writable-resume-snapshot";

import { and, eq, inArray, isNull, sql } from "drizzle-orm";
import pino from "pino";

import { waitForAgentExecutionQuiescence } from "@/lib/agents/execution-quiescence";
import { revokeAgentRunTokensForRun } from "@/lib/agents/tokens";
import { captureAssignedQuestionCheckpoint } from "@/lib/agents/writable-resume-snapshot";
import { humanWorkOwner } from "@/lib/assignments/company-ownership";
import { createHitlAssignment } from "@/lib/assignments/service";
import * as schema from "@/lib/db/schema";
import { isMaisterError, MaisterError } from "@/lib/errors";
import { createExecutionHosts, isFencedError } from "@/lib/execution-host";
import { captureAgentPauseSource, releasedQuestionCheckpoint } from "@/lib/execution-host/agent-pause-source";
import { nodePermissionSourceSchema } from "@/lib/execution-host/flow-permission-source";
import { loadFlowQuestionSession } from "@/lib/execution-host/flow-question-source";
import { staleSessionBinding } from "@/lib/execution-host/session-binding";
import { loadActiveRunSession } from "@/lib/runs/active-run-session";
import { markCheckpointed } from "@/lib/runs/state-transitions";
import { promoteNextPending } from "@/lib/scheduler";
import { parkAssignmentQuestionNode } from "@/lib/specialist-assignments/flow-question";
import { assertPendingAssignmentQuestion } from "@/lib/specialist-assignments/question-authority";

import {
  inTransaction,
  resolveDb,
  SOURCE_STATUS_FINALIZED_BY_HUMAN_ASK_SET,
  SOURCE_STATUSES_FINALIZED_BY_HUMAN_ASK,
  TERMINAL_SOURCE_STATUSES,
} from "./agent-question-types";

const { hitlRequests, projects, runs, tasks } = schema;

const log = pino({
  name: "agent-question",
  level: process.env.LOG_LEVEL ?? "info",
});

/** A recovery scan can outlive both the ask and its prompt. Revalidate
 * inside each write transaction, never across a host round trip. */
async function assertQuestionCheckpoint(
  tx: Db,
  pending: PendingQuestion,
  assignmentId: string,
  sessionId: string,
): Promise<void> {
  const runId = pending.runId;
  const [source] = await tx
    .select({ kind: runs.runKind })
    .from(runs)
    .where(and(
      eq(runs.id, runId),
      eq(runs.status, "NeedsInput"),
      eq(runs.executionAssignmentId, assignmentId),
      sql`${runs.budgetState}->'pauseCheckpoint' IS NULL`,
    ))
    .for("no key update");

  if (!source) throw staleSessionBinding(runId, assignmentId);
  const agent = source.kind === "agent"
    ? await captureAgentPauseSource(tx, { runId, assignmentId, sessionId })
    : null;
  const [question] = await tx
    .select({ id: hitlRequests.id })
    .from(hitlRequests)
    .where(and(
      eq(hitlRequests.id, pending.id),
      eq(hitlRequests.runId, runId),
      eq(hitlRequests.kind, "agent_question"),
      eq(hitlRequests.activationState, "pending_termination"),
      isNull(hitlRequests.respondedAt),
      isNull(hitlRequests.supersededAt),
      sql`${hitlRequests.schema}->>'supervisorSessionId' = ${sessionId}`,
      source.kind === "flow"
        ? sql`${hitlRequests.schema}->'flowQuestion'->>'assignmentId' = ${assignmentId}`
        : sql`${hitlRequests.schema}->'agentPrompt' = ${JSON.stringify(agent?.agentPrompt ?? null)}::jsonb`,
    ))
    .for("update");

  if (!question || (source.kind === "agent" && !agent)) {
    log.warn({ runId, assignmentId, hitlRequestId: pending.id }, "[FIX] Stale question checkpoint fenced");
    throw staleSessionBinding(runId, assignmentId);
  }
}

export async function terminateSourceSession(
  pending: PendingQuestion,
  db: Db,
  deps: SourceSessionTeardown,
): Promise<"terminated" | "gone" | "pending"> {
  const sourceRunId = pending.runId;
  const [source] = await db
    .select({
      agentKind: runs.agentKind,
      executionRole: runs.executionRole,
      runKind: runs.runKind,
      status: runs.status,
      budgetState: runs.budgetState,
      executionAssignmentId: runs.executionAssignmentId,
    })
    .from(runs)
    .where(eq(runs.id, sourceRunId));

  // A retained checkpoint from an older worker owns the only command
  // allowed to stop this prompt, even if a question raced its issue.
  if (source?.budgetState?.pauseCheckpoint) return "pending";

  const nativeFlowQuestion =
    source?.runKind === "flow" &&
    (
      await db
        .select({ id: hitlRequests.id })
        .from(hitlRequests)
        .where(
          and(
            eq(hitlRequests.runId, sourceRunId),
            eq(hitlRequests.kind, "agent_question"),
            isNull(hitlRequests.respondedAt),
            isNull(hitlRequests.supersededAt),
            sql`${hitlRequests.specialistAssignmentId} IS NOT NULL`,
            sql`${hitlRequests.schema}->'flowQuestion' IS NOT NULL`,
          ),
        )
    ).length === 1;

  const activeSession = nativeFlowQuestion
    ? await loadFlowQuestionSession(db, sourceRunId)
    : await loadActiveRunSession(db, sourceRunId);

  if (!activeSession?.acpSessionId) return "pending";

  const sessions = await deps.sessions();
  const liveSessionsForRun = sessions.filter(
    (session) => session.runId === sourceRunId && session.status === "live",
  );
  const live = liveSessionsForRun.find(
    (session) => session.acpSessionId === activeSession.acpSessionId,
  );

  if (
    source?.agentKind === "operational" ||
    source?.executionRole === "primary" ||
    nativeFlowQuestion
  ) {
    const sessionId = live?.sessionId ?? activeSession.hostSessionId;

    if (!sessionId) return "pending";
    if (source.status === "NeedsInputIdle") {
      const checkpointCommandId = await releasedQuestionCheckpoint(
        db,
        sourceRunId,
        activeSession.executionAssignmentId,
        sessionId,
      );

      if (!checkpointCommandId)
        throw new MaisterError(
          "PRECONDITION",
          "The parked question source has no exact successful checkpoint receipt; reconcile the original session",
          { details: { reason: "agent_question_checkpoint_unproven" } },
        );
      log.info(
        {
          sourceRunId,
          sessionId,
          executionRole: source.executionRole,
          checkpointCommandId,
        },
        "agent-question-checkpointed",
      );

      return "terminated";
    }
    const client = await deps.hosts.forRun(sourceRunId, { teardown: true });

    const assignmentId = client.assignment.id;
    if (assignmentId !== source.executionAssignmentId ||
        assignmentId !== activeSession.executionAssignmentId ||
        sessionId !== activeSession.hostSessionId)
      throw staleSessionBinding(sourceRunId, assignmentId);
    const assertCommit = (tx: Db) =>
      assertQuestionCheckpoint(tx, pending, assignmentId, sessionId);

    await client.checkpoint(sessionId, { assertCommit });
    await waitForAgentExecutionQuiescence(
      db,
      {
        id: sourceRunId,
        executionAssignmentId: source.executionAssignmentId,
      },
      undefined,
      deps.hosts,
    );
    const idle = await markCheckpointed(sourceRunId, { db, assertCommit });

    if (!idle.ok) return "pending";
    log.info(
      {
        sourceRunId,
        sessionId,
        executionRole: source.executionRole,
        agentKind: source.agentKind,
      },
      "agent-question-checkpointed",
    );

    return "terminated";
  }
  if (!live) {
    if (liveSessionsForRun.length > 0) {
      throw new MaisterError(
        "PRECONDITION",
        "supervisor has a live source session with a different ACP identity",
      );
    }

    return "gone";
  }

  const client = await deps.hosts.forRun(sourceRunId, { teardown: true });
  const { outcome } = await client.deleteSession(live.sessionId);

  return outcome;
}

export async function markActivationFailed(
  db: Db,
  hitlRequestId: string,
): Promise<void> {
  await inTransaction(db, async (tx) => {
    const [target] = await tx
      .select({ runId: hitlRequests.runId })
      .from(hitlRequests)
      .where(eq(hitlRequests.id, hitlRequestId));

    if (!target) return;
    const [sourceRun] = await tx
      .select({ id: runs.id, budgetState: runs.budgetState })
      .from(runs)
      .where(eq(runs.id, target.runId))
      .for("update");
    const [failed] = await tx
      .update(hitlRequests)
      .set({ activationState: "failed" })
      .where(
        and(
          eq(hitlRequests.id, hitlRequestId),
          eq(hitlRequests.activationState, "pending_termination"),
        ),
      )
      .returning({
        runId: hitlRequests.runId,
        specialistAssignmentId: hitlRequests.specialistAssignmentId,
      });

    if (!failed) return;
    const otherOpen = await tx
      .select({ id: hitlRequests.id })
      .from(hitlRequests)
      .where(
        and(
          eq(hitlRequests.runId, failed.runId),
          isNull(hitlRequests.respondedAt),
          isNull(hitlRequests.supersededAt),
          sql`${hitlRequests.activationState} IS DISTINCT FROM 'failed'`,
        ),
      )
      .limit(1);

    if (otherOpen.length === 0 && !sourceRun?.budgetState?.pauseCheckpoint) {
      await tx
        .update(runs)
        .set({ status: "Running" })
        .where(
          and(
            eq(runs.id, failed.runId),
            eq(runs.status, "NeedsInput"),
            sql`${runs.budgetState}->'pauseCheckpoint' IS NULL`,
          ),
        );
      if (failed.specialistAssignmentId) {
        await tx.execute(
          sql`UPDATE specialist_assignments
              SET status = 'active', revision = revision + 1, updated_at = clock_timestamp()
              WHERE id = ${failed.specialistAssignmentId} AND status = 'waiting_input'`,
        );
      }
    }
  });
}

export async function activatePendingQuestion(
  pending: PendingQuestion,
  db: Db,
  recordSuccessAudit: AgentQuestionActivationDeps["recordSuccessAudit"],
  statusCode: number,
  parkedWorkspaceSnapshot: ParkedWritableWorktreeSnapshot | null = null,
): Promise<"active" | "replayed" | "pending"> {
  return await inTransaction(db, async (tx) => {
    const [nav] = await tx
      .select({ projectId: runs.projectId })
      .from(runs)
      .where(eq(runs.id, pending.runId));

    if (nav?.projectId) {
      await tx
        .select({ id: projects.id })
        .from(projects)
        .where(eq(projects.id, nav.projectId))
        .for("share");
    }
    const sourceRows = await tx
      .select({
        id: runs.id,
        projectId: runs.projectId,
        companyId: runs.companyId,
        taskId: runs.taskId,
        status: runs.status,
        runKind: runs.runKind,
        agentKind: runs.agentKind,
        executionRole: runs.executionRole,
      })
      .from(runs)
      .where(eq(runs.id, pending.runId))
      .for("update");
    const source = sourceRows[0];
    const rows = await tx
      .select()
      .from(hitlRequests)
      .where(eq(hitlRequests.id, pending.id))
      .for("update");
    const question = rows[0];

    if (pending.taskId !== null)
      await tx
        .select({ id: tasks.id })
        .from(tasks)
        .where(eq(tasks.id, pending.taskId))
        .for("update");

    if (!question || question.kind !== "agent_question") {
      throw new MaisterError(
        "PRECONDITION",
        "human ask disappeared before activation",
      );
    }
    if (question.activationState === "active") {
      if (recordSuccessAudit) await recordSuccessAudit(tx, 200);

      return "replayed";
    }
    if (
      question.activationState === "failed" ||
      question.supersededAt !== null
    ) {
      throw new MaisterError("CONFLICT", "human ask cannot be activated");
    }

    if (
      !source ||
      !(
        source.runKind === "agent" ||
        (source.runKind === "flow" &&
          pending.specialistAssignmentId !== undefined)
      ) ||
      (pending.specialistAssignmentId === undefined &&
        (source.projectId === null || source.taskId !== pending.taskId))
    ) {
      throw new MaisterError(
        "PRECONDITION",
        "source run cannot activate human ask",
      );
    }

    if (pending.specialistAssignmentId !== undefined)
      await assertPendingAssignmentQuestion(
        tx,
        question,
        pending.specialistAssignmentId,
      );

    if (
      source.agentKind === "operational" ||
      source.executionRole === "primary" ||
      source.runKind === "flow"
    ) {
      if (source.status !== "NeedsInputIdle") {
        if (recordSuccessAudit) await recordSuccessAudit(tx, 202);

        return "pending";
      }
    } else if (SOURCE_STATUS_FINALIZED_BY_HUMAN_ASK_SET.has(source.status)) {
      await tx
        .update(runs)
        .set({ status: "Done", endedAt: new Date(), currentStepId: null })
        .where(
          and(
            eq(runs.id, pending.runId),
            inArray(runs.status, SOURCE_STATUSES_FINALIZED_BY_HUMAN_ASK),
          ),
        );
    } else if (!TERMINAL_SOURCE_STATUSES.has(source.status)) {
      if (recordSuccessAudit) await recordSuccessAudit(tx, 202);

      return "pending";
    }
    if (source.runKind === "flow") {
      const envelope = question.schema as Readonly<{
        flowQuestion?: unknown;
        supervisorSessionId?: unknown;
      }> | null;
      const proof = nodePermissionSourceSchema.safeParse(
        envelope?.flowQuestion,
      );

      if (!proof.success || typeof envelope?.supervisorSessionId !== "string")
        throw new MaisterError(
          "CONFIG",
          "The retained Flow clarification checkpoint source is invalid",
        );
      await parkAssignmentQuestionNode(tx, question.id, {
        flowQuestion: proof.data,
        supervisorSessionId: envelope.supervisorSessionId,
      });
    }
    await revokeAgentRunTokensForRun(pending.runId, tx);

    const nextSchema =
      parkedWorkspaceSnapshot &&
      question.schema &&
      typeof question.schema === "object"
        ? {
            ...(question.schema as Record<string, unknown>),
            parkedWorkspaceSnapshot,
          }
        : undefined;

    await tx
      .update(hitlRequests)
      .set({
        activationState: "active",
        ...(nextSchema ? { schema: nextSchema } : {}),
      })
      .where(
        and(
          eq(hitlRequests.id, pending.id),
          eq(hitlRequests.activationState, "pending_termination"),
        ),
      );
    await createHitlAssignment({
      db: tx,
      ...humanWorkOwner(source),
      runId: pending.runId,
      taskId: pending.taskId,
      stepId: question.stepId,
      hitlRequestId: pending.id,
      actionKind: "agent_question",
      title: "Agent clarification required",
    });

    if (recordSuccessAudit) await recordSuccessAudit(tx, statusCode);

    log.info(
      {
        hitlRequestId: pending.id,
        taskId: pending.taskId,
        sourceRunId: pending.runId,
        executionRole: source.executionRole,
        sourceStatus: source.status,
        activationState: "active",
      },
      "agent-question-active",
    );

    return "active";
  });
}

/** Both task and assignment subjects use the same source checkpoint, durable activation and scheduler wake. */
export async function activatePersistedAgentQuestion(
  pending: PendingQuestion,
  deps: AgentQuestionActivationDeps,
): Promise<Omit<AgentQuestionResult, "taskId"> & { taskId: string | null }> {
  const db = resolveDb(deps.db);

  if (pending.activationState === "active") {
    if (deps.recordSuccessAudit) {
      await inTransaction(db, async (tx) => {
        await deps.recordSuccessAudit!(tx, 200);
      });
    }

    return {
      hitlRequestId: pending.id,
      taskId: pending.taskId,
      sourceRunId: pending.runId,
      activationState: "active",
      created: false,
    };
  }

  const hosts = deps.executionHosts ?? createExecutionHosts({ db });
  const terminate = await terminateSourceSession(pending, db, {
    sessions: () => hosts.inventoryForRun(pending.runId),
    hosts,
  }).catch(async (error: unknown) => {
    // ADR-166 E-EH-11: a fenced teardown belongs to a superseded generation —
    // the ask stays pending for the driver that owns the run.
    if (isFencedError(error)) {
      log.warn(
        { hitlRequestId: pending.id, sourceRunId: pending.runId },
        "driver-yielded",
      );
      throw error;
    }
    if (
      isMaisterError(error) &&
      (error.code === "EXECUTOR_UNAVAILABLE" ||
        error.details?.reason === "agent_question_checkpoint_unproven")
    ) {
      log.warn(
        {
          hitlRequestId: pending.id,
          sourceRunId: pending.runId,
          code: error.code,
          reason: error.details?.reason,
        },
        "agent human ask termination remains pending after retryable or ambiguous checkpoint failure",
      );
      throw error;
    }

    await markActivationFailed(db, pending.id);
    throw new MaisterError(
      "CONFLICT",
      "source supervisor session could not be terminated",
    );
  });

  if (terminate === "pending") {
    if (deps.recordSuccessAudit) {
      await inTransaction(db, async (tx) => {
        await deps.recordSuccessAudit!(tx, 202);
      });
    }

    return {
      hitlRequestId: pending.id,
      taskId: pending.taskId,
      sourceRunId: pending.runId,
      activationState: "pending_termination",
      created: pending.created,
    };
  }

  const parkedWorkspaceSnapshot = await captureAssignedQuestionCheckpoint(
    db,
    pending.runId,
  );
  const activation = await activatePendingQuestion(
    pending,
    db,
    deps.recordSuccessAudit,
    pending.created ? 201 : 200,
    parkedWorkspaceSnapshot,
  );

  if (activation === "pending") {
    return {
      hitlRequestId: pending.id,
      taskId: pending.taskId,
      sourceRunId: pending.runId,
      activationState: "pending_termination",
      created: pending.created,
    };
  }

  if (activation === "active") {
    const [source] = await db
      .select({ kind: runs.runKind })
      .from(runs)
      .where(eq(runs.id, pending.runId));

    if (source?.kind !== "flow" && source?.kind !== "agent")
      throw new MaisterError(
        "CONFLICT",
        "The activated question lost its execution kind",
      );
    await promoteNextPending({
      db,
      pool: source.kind === "flow" ? "flow" : "agent",
    });
  }

  return {
    hitlRequestId: pending.id,
    taskId: pending.taskId,
    sourceRunId: pending.runId,
    activationState: "active",
    created: pending.created && activation === "active",
  };
}
