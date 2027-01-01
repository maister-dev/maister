import "server-only";

import type { Db, PendingQuestion, Tx } from "./agent-question-types";
import type {
  ExecutionHosts,
  SupervisorSessionRecord,
} from "@/lib/execution-host";

import { and, asc, eq, inArray, isNull, sql } from "drizzle-orm";
import pino from "pino";

import { captureAssignedQuestionCheckpoint } from "@/lib/agents/writable-resume-snapshot";
import { systemCloseActiveAssignmentsForHitlRequest } from "@/lib/assignments/service";
import { queryErrorDiagnostics } from "@/lib/db/pg-error";
import * as schema from "@/lib/db/schema";
import { isMaisterError } from "@/lib/errors";
import { createExecutionHosts } from "@/lib/execution-host";
import { promoteNextPending } from "@/lib/scheduler";

import {
  inTransaction,
  resolveDb,
  TERMINAL_SOURCE_STATUSES,
} from "./agent-question-types";
import { agentQuestionOwnerFilter } from "./agent-question-ownership";
import {
  activatePendingQuestion,
  terminateSourceSession,
} from "./agent-question-activate";

const { hitlRequests, runs, taskClarifications, tasks } = schema;

const log = pino({
  name: "agent-question",
  level: process.env.LOG_LEVEL ?? "info",
});

export async function cancelOpenAgentQuestionsForTask(args: {
  db?: Db;
  taskId: string;
  supersedingRunId: string;
}): Promise<number> {
  const db = resolveDb(args.db);

  return await inTransaction(
    db,
    async (tx) => await cancelOpenAgentQuestionsForTaskInTransaction(tx, args),
  );
}

export async function cancelOpenAgentQuestionsForTaskInTransaction(
  tx: Tx,
  args: {
    taskId: string;
    supersedingRunId: string;
    supersedingExecutionRole?: "primary" | "auxiliary" | null;
    supersedingAgentId?: string | null;
    supersedingPredecessorRunId?: string | null;
  },
): Promise<number> {
  const taskRows = await tx
    .select({ id: tasks.id, projectId: tasks.projectId })
    .from(tasks)
    .where(eq(tasks.id, args.taskId))
    .for("update");
  const task = taskRows[0];

  if (!task) return 0;

  const ownerFilter = agentQuestionOwnerFilter({
    executionRole: args.supersedingExecutionRole,
    agentId: args.supersedingAgentId,
    predecessorRunId: args.supersedingPredecessorRunId,
  });

  const openRows = await tx
    .select({ id: hitlRequests.id })
    .from(hitlRequests)
    .where(
      and(
        eq(hitlRequests.taskId, args.taskId),
        eq(hitlRequests.kind, "agent_question"),
        isNull(hitlRequests.respondedAt),
        isNull(hitlRequests.supersededAt),
        ownerFilter,
        inArray(hitlRequests.activationState, [
          "pending_termination",
          "active",
        ]),
      ),
    )
    .for("update");
  const ids = openRows.map((row) => row.id);

  if (ids.length === 0) {
    log.debug(
      {
        taskId: args.taskId,
        supersedingRunId: args.supersedingRunId,
        supersedingExecutionRole: args.supersedingExecutionRole ?? null,
      },
      "no eligible open agent questions to supersede",
    );

    return 0;
  }

  const supersededAt = new Date();

  await tx
    .update(hitlRequests)
    .set({ supersededAt, supersededByRunId: args.supersedingRunId })
    .where(inArray(hitlRequests.id, ids));
  await tx
    .update(taskClarifications)
    .set({
      supersededAt,
      supersededByRunId: args.supersedingRunId,
      status: "superseded",
    })
    .where(inArray(taskClarifications.sourceHitlRequestId, ids));

  for (const hitlRequestId of ids) {
    await systemCloseActiveAssignmentsForHitlRequest({
      db: tx,
      hitlRequestId,
      projectId: task.projectId,
      reason: "superseded by a newer task-bound agent run",
    });
  }

  log.info(
    {
      taskId: args.taskId,
      supersedingRunId: args.supersedingRunId,
      count: ids.length,
    },
    "open agent questions superseded by successor run",
  );

  return ids.length;
}

// A temporarily unavailable owner can hold a full page. Rotate the starting
// key per database while retaining the per-sweep bound and wrapping on gaps.
const pendingQuestionAfter = new WeakMap<Db, string>();
const PENDING_QUESTION_LIMIT = 100;

export async function recoverPendingAgentQuestions(args: {
  db?: Db;
  sessions?: readonly SupervisorSessionRecord[];
  executionHosts?: ExecutionHosts;
}): Promise<number> {
  const db = resolveDb(args.db);
  const hosts = args.executionHosts ?? createExecutionHosts({ db });
  const rows = await db
    .select({
      id: hitlRequests.id,
      taskId: hitlRequests.taskId,
      specialistAssignmentId: hitlRequests.specialistAssignmentId,
      runId: hitlRequests.runId,
    })
    .from(hitlRequests)
    .where(
      and(
        eq(hitlRequests.kind, "agent_question"),
        isNull(hitlRequests.flowNodeAttemptId),
        eq(hitlRequests.activationState, "pending_termination"),
        isNull(hitlRequests.respondedAt),
        isNull(hitlRequests.supersededAt),
      ),
    )
    .orderBy(
      sql`${hitlRequests.id} <= ${pendingQuestionAfter.get(db) ?? ""}`,
      asc(hitlRequests.id),
    )
    .limit(PENDING_QUESTION_LIMIT);

  if (rows.length === PENDING_QUESTION_LIMIT)
    pendingQuestionAfter.set(db, rows[rows.length - 1].id);
  else pendingQuestionAfter.delete(db);

  let activated = 0;

  for (const row of rows) {
    if (!row.taskId && !row.specialistAssignmentId) continue;
    const pending: PendingQuestion = {
      id: row.id,
      taskId: row.taskId,
      ...(row.specialistAssignmentId
        ? { specialistAssignmentId: row.specialistAssignmentId }
        : {}),
      runId: row.runId,
      activationState: "pending_termination",
      created: false,
    };

    try {
      const [source] = await db
        .select({ status: runs.status, runKind: runs.runKind })
        .from(runs)
        .where(eq(runs.id, row.runId));

      if (!source) continue;
      const inventory = await hosts.inventoryForRun(row.runId);

      if (
        TERMINAL_SOURCE_STATUSES.has(source.status) &&
        inventory.some((session) => session.status === "live")
      )
        continue;

      if (!TERMINAL_SOURCE_STATUSES.has(source.status)) {
        const termination = await terminateSourceSession(pending, db, {
          sessions: async () => inventory,
          hosts,
        });

        if (termination === "pending") continue;
      }

      const parkedWorkspaceSnapshot = await captureAssignedQuestionCheckpoint(
        db,
        row.runId,
      );
      const result = await activatePendingQuestion(
        pending,
        db,
        undefined,
        200,
        parkedWorkspaceSnapshot,
      );

      if (result === "active") {
        activated += 1;
        await promoteNextPending({
          db,
          pool: source.runKind === "flow" ? "flow" : "agent",
        });
      }
    } catch (error) {
      log.warn(
        {
          hitlRequestId: row.id,
          sourceRunId: row.runId,
          code: isMaisterError(error) ? error.code : undefined,
          reason: isMaisterError(error) ? error.details?.reason : undefined,
          ...queryErrorDiagnostics(error),
        },
        "pending agent human ask recovery deferred after retryable failure",
      );
    }
  }

  if (activated > 0) {
    log.info({ activated }, "pending agent human asks recovered");
  }

  return activated;
}
