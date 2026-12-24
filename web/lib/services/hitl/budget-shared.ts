import "server-only";

import type { Db } from "@/lib/execution-host/db";

import { and, eq, inArray } from "drizzle-orm";

import { log } from "./shared";
import { systemCloseActiveAssignmentsForRun } from "@/lib/assignments/service";
import * as schemaModule from "@/lib/db/schema";
import { emitDomainEvent } from "@/lib/domain-events/outbox";
import { causeReason } from "@/lib/domain-events/taxonomy";
import { MaisterError } from "@/lib/errors";
import { releaseAssignmentForRun, type ExecutionHosts } from "@/lib/execution-host";
import type { BudgetExport } from "@/lib/execution-host/budget-park-authority";
import type {
  BudgetBreachAvailabilityContext,
  BudgetBreachDecision,
  BudgetBreachMeter,
  BudgetBreachScope,
  BudgetBreachStagedDecision,
} from "@/lib/runs/budget-breach-fork";
import { loadActiveRunSession } from "@/lib/runs/active-run-session";
import { closeFlowNodeQuestions } from "@/lib/runs/flow-question-lifecycle";
import { actorForUserId } from "@/lib/social/activity";
import { addTaskComment } from "@/lib/social/comments";
import { emitWebhookEvent } from "@/lib/webhooks/outbox";
import { reviewBudgetExport } from "@/lib/workbench-lifecycle/budget-park";
import {
  archiveWorkbench,
  createWorkbenchHandoffBranch,
  getWorkbenchHandoffMetadata,
  isCleanWorkbenchPrecondition,
  snapshotWorkbenchCommit,
} from "@/lib/workbench-lifecycle/service";
import { headCommit, localBranchHead, remoteBranchHead } from "@/lib/worktree";

// FIXME(any): dual drizzle-orm peer-dep variants.
const { hitlRequests, runs, workspaces } = schemaModule as unknown as Record<
  string,
  any
>;

export type BudgetBreachSchema = {
  scope: BudgetBreachScope;
  meter: BudgetBreachMeter;
  limit: number;
};

export async function loadBudgetBreachAvailabilityContext(args: {
  db: any;
  runRow: any;
  runId: string;
}): Promise<BudgetBreachAvailabilityContext> {
  const workspaceRows = await args.db
    .select({
      id: workspaces.id,
      removedAt: workspaces.removedAt,
    })
    .from(workspaces)
    .where(eq(workspaces.runId, args.runId));
  const workspace = workspaceRows[0] ?? null;

  return {
    runKind: args.runRow.runKind,
    status: args.runRow.status,
    taskId: args.runRow.taskId ?? null,
    flowId: args.runRow.flowId ?? null,
    agentId: args.runRow.agentId ?? null,
    agentKind: args.runRow.agentKind ?? null,
    parentRunId: args.runRow.parentRunId ?? null,
    agentWorkspace: args.runRow.agentWorkspace ?? null,
    hasOwnedWorkspace: workspace !== null && workspace.removedAt === null,
  };
}

export function parseBudgetBreachSchema(
  schemaValue: unknown,
): BudgetBreachSchema {
  const value =
    schemaValue !== null && typeof schemaValue === "object"
      ? (schemaValue as Partial<BudgetBreachSchema>)
      : {};

  if (
    (value.scope !== "run" &&
      value.scope !== "task" &&
      value.scope !== "tree") ||
    (value.meter !== "tokens" &&
      value.meter !== "failures" &&
      value.meter !== "wallclock") ||
    typeof value.limit !== "number" ||
    !Number.isInteger(value.limit)
  ) {
    throw new MaisterError("CONFIG", "invalid budget_breach schema");
  }

  return {
    scope: value.scope,
    meter: value.meter,
    limit: value.limit,
  };
}

export function stagedBudgetDecision(
  decision: BudgetBreachDecision,
  stage: BudgetBreachStagedDecision["stage"],
  extra: Partial<Pick<BudgetBreachStagedDecision, "ref" | "error">> = {},
): BudgetBreachStagedDecision {
  return { ...decision, stage, ...extra } as BudgetBreachStagedDecision;
}

export async function setBudgetBreachStage(args: {
  db: any;
  hitlRequestId: string;
  decision: BudgetBreachDecision;
  stage: BudgetBreachStagedDecision["stage"];
  ref?: string;
  error?: string;
  respondedAt?: Date | null;
}): Promise<void> {
  await args.db
    .update(hitlRequests)
    .set({
      response: stagedBudgetDecision(args.decision, args.stage, {
        ...(args.ref ? { ref: args.ref } : {}),
        ...(args.error ? { error: args.error } : {}),
      }),
      respondedAt: args.respondedAt ?? null,
    })
    .where(eq(hitlRequests.id, args.hitlRequestId));
}

export async function terminalizeBudgetRun(args: {
  tx: any;
  runId: string;
  reason: "budget_abandoned" | "budget_restart";
  assignmentReason: string;
}): Promise<{
  projectId: string | null;
  taskId: string | null;
  flowId: string | null;
  runKind: string;
  parentRunId: string | null;
} | null> {
  const terminal = await args.tx
    .update(runs)
    .set({ status: "Failed", endedAt: new Date() })
    .where(
      and(
        eq(runs.id, args.runId),
        inArray(runs.status, ["NeedsInput", "NeedsInputIdle"]),
      ),
    )
    .returning({
      projectId: runs.projectId,
      taskId: runs.taskId,
      flowId: runs.flowId,
      runKind: runs.runKind,
      parentRunId: runs.parentRunId,
    });
  const row = terminal[0] ?? null;

  if (row) {
    if (row.runKind === "flow")
      await closeFlowNodeQuestions(args.tx, args.runId, args.assignmentReason);
    await releaseAssignmentForRun(args.tx, args.runId, "failed");
  }

  if (row?.projectId) {
    await emitWebhookEvent({
      db: args.tx,
      type: "run.failed",
      projectId: row.projectId,
      runId: args.runId,
      data: { errorCode: "BUDGET_EXCEEDED", reason: args.reason },
    });
    await emitDomainEvent({
      db: args.tx,
      kind: "run.failed",
      projectId: row.projectId,
      runId: args.runId,
      taskId: row.taskId,
      actor: { type: "system", id: null },
      parentRunId: row.parentRunId,
      cause: {
        code: "BUDGET_EXCEEDED",
        reason: causeReason(args.reason),
        source: "hitl",
      },
      payload: {
        runId: args.runId,
        taskId: row.taskId,
        flowId: row.flowId,
        runKind: row.runKind,
        errorCode: "BUDGET_EXCEEDED",
        reason: args.reason,
      },
    });
  }

  await systemCloseActiveAssignmentsForRun({
    db: args.tx,
    runId: args.runId,
    reason: args.assignmentReason,
  });

  return row;
}

export async function markBudgetParkedRun(args: {
  db: any;
  runId: string;
  ref: string | null;
}): Promise<"Abandoned"> {
  await args.db.transaction(async (tx: any) => {
    const endedAt = new Date();
    const updated = await tx
      .update(runs)
      .set({
        status: "Abandoned",
        currentStepId: null,
        endedAt,
      })
      .where(
        and(
          eq(runs.id, args.runId),
          inArray(runs.status, ["NeedsInput", "NeedsInputIdle"]),
        ),
      )
      .returning({
        projectId: runs.projectId,
        taskId: runs.taskId,
        flowId: runs.flowId,
        runKind: runs.runKind,
        parentRunId: runs.parentRunId,
      });
    const row = updated[0] ?? null;

    if (!row) {
      const existing = await tx
        .select({ status: runs.status })
        .from(runs)
        .where(eq(runs.id, args.runId));

      if (existing[0]?.status === "Abandoned") return;

      throw new MaisterError(
        "CONFLICT",
        `run ${args.runId} was not park-terminalizable after preservation`,
      );
    }

    if (row.runKind === "flow")
      await closeFlowNodeQuestions(tx, args.runId, "budget breach parked");
    await releaseAssignmentForRun(tx, args.runId, "abandoned");

    if (row.projectId) {
      await emitWebhookEvent({
        db: tx,
        type: "run.abandoned",
        projectId: row.projectId,
        runId: args.runId,
        data: {
          source: "budget_breach",
          reason: "budget_parked",
          ref: args.ref,
        },
      });
      await emitDomainEvent({
        db: tx,
        kind: "run.abandoned",
        projectId: row.projectId,
        runId: args.runId,
        taskId: row.taskId,
        actor: { type: "system", id: null },
        parentRunId: row.parentRunId,
        cause: { code: null, reason: "budget_parked", source: "hitl" },
        payload: {
          runId: args.runId,
          taskId: row.taskId,
          flowId: row.flowId,
          runKind: row.runKind,
          reason: "budget_parked",
          ref: args.ref,
        },
      });
    }

    await systemCloseActiveAssignmentsForRun({
      db: tx,
      runId: args.runId,
      reason: "budget breach parked",
    });
  });

  return "Abandoned";
}

export async function preflightParkExportBranch(args: {
  db: Db;
  runId: string;
  branchName: string;
  pauseId: string;
  actorId: string;
}): Promise<BudgetExport | undefined> {
  const [workspace] = await args.db
    .select()
    .from(schemaModule.workspaces)
    .where(eq(schemaModule.workspaces.runId, args.runId));

  if (!workspace || workspace.removedAt) {
    throw new MaisterError(
      "PRECONDITION",
      `workspace unavailable for budget park export: ${args.runId}`,
    );
  }
  if (workspace.ownershipKind === "host_owned")
    return reviewBudgetExport(
      args.db,
      workspace,
      args.pauseId,
      args.actorId,
      args.branchName,
    );

  if (!workspace.worktreePath || !workspace.parentRepoPath) {
    throw new MaisterError(
      "PRECONDITION",
      "Budget park export requires a retained manager-local worktree",
      {
        details: {
          reason: "workspace_protocol_unsupported",
          runId: args.runId,
        },
      },
    );
  }

  const [head, localHead, metadata] = await Promise.all([
    headCommit({ worktreePath: workspace.worktreePath }),
    localBranchHead({
      projectRepoPath: workspace.parentRepoPath,
      branch: args.branchName,
    }),
    getWorkbenchHandoffMetadata(args.runId, { allowPausedBudgetRun: true }),
  ]);

  if (localHead !== null && localHead !== head) {
    throw new MaisterError(
      "CONFLICT",
      `local branch already exists at a different commit: ${args.branchName}`,
    );
  }

  if (!metadata.defaultRemote) {
    throw new MaisterError(
      "PRECONDITION",
      `no git remote configured for budget park export: ${args.runId}`,
    );
  }

  const remoteHead = await remoteBranchHead({
    projectRepoPath: workspace.parentRepoPath,
    remote: metadata.defaultRemote,
    branch: args.branchName,
  });

  if (remoteHead !== null && remoteHead !== head) {
    throw new MaisterError(
      "CONFLICT",
      `remote branch already exists at a different commit: ${metadata.defaultRemote}/${args.branchName}`,
    );
  }
}

export async function addBudgetSystemComment(args: {
  taskId: string | null;
  body: string;
}): Promise<void> {
  if (!args.taskId) return;

  await addTaskComment({
    taskId: args.taskId,
    body: args.body,
    actor: actorForUserId(null),
    activityPayloadExtra: { source: "budget_breach" },
  });
}

export async function addBudgetSystemCommentBestEffort(args: {
  taskId: string | null;
  body: string;
  runId: string;
  hitlRequestId: string;
  phase: string;
}): Promise<void> {
  try {
    await addBudgetSystemComment(args);
  } catch (err) {
    log.warn(
      {
        runId: args.runId,
        hitlRequestId: args.hitlRequestId,
        phase: args.phase,
        err: err instanceof Error ? err.message : String(err),
      },
      "budget_breach system comment failed after decision side effect",
    );
  }
}

export async function checkpointBudgetLiveSession(args: {
  db: any;
  executionHosts: ExecutionHosts;
  runId: string;
  hitlRequestId: string;
  phase: "restart" | "park";
}): Promise<boolean> {
  const active = await loadActiveRunSession(args.db, args.runId);

  // The host's own session id (ADR-166) — never the ACP-level handle.
  if (!active?.hostSessionId) {
    return false;
  }

  const sessionId = active.hostSessionId;
  const client = await args.executionHosts.forRun(args.runId, {
    teardown: true,
  });

  await client.checkpoint(sessionId);
  log.info(
    {
      runId: args.runId,
      hitlRequestId: args.hitlRequestId,
      sessionName: active.sessionName,
      sessionId,
      phase: args.phase,
    },
    "budget_breach checkpointed live session before composite side effects",
  );

  return true;
}

export async function performBudgetPark(args: {
  db: any;
  executionHosts: ExecutionHosts;
  decision: Extract<BudgetBreachDecision, { optionId: "park" }>;
  runId: string;
  hitlRequestId: string;
}): Promise<{ runStatus: string; ref: string | null }> {
  await checkpointBudgetLiveSession({
    db: args.db,
    executionHosts: args.executionHosts,
    runId: args.runId,
    hitlRequestId: args.hitlRequestId,
    phase: "park",
  });

  if (args.decision.mode === "snapshot") {
    let snapshotRef: string | null = null;

    try {
      const snapshot = await snapshotWorkbenchCommit(args.runId, {
        commitMessage: `Budget park snapshot for ${args.runId}`,
        allowPausedBudgetRun: true,
      });

      snapshotRef = snapshot.commit;
    } catch (err) {
      if (!isCleanWorkbenchPrecondition(err)) {
        throw err;
      }
    }

    const archive = await archiveWorkbench(args.runId, {
      allowPausedBudgetRun: true,
    });

    return {
      runStatus: "Abandoned",
      ref: snapshotRef ?? archive.archivedBranch,
    };
  }

  if (!args.decision.branchName) {
    throw new MaisterError(
      "PRECONDITION",
      "budget park export requires branchName",
    );
  }

  try {
    await snapshotWorkbenchCommit(args.runId, {
      commitMessage: `Budget park snapshot for ${args.runId}`,
      allowPausedBudgetRun: true,
    });
  } catch (err) {
    if (!isCleanWorkbenchPrecondition(err)) {
      throw err;
    }
  }

  const metadata = await getWorkbenchHandoffMetadata(args.runId, {
    allowPausedBudgetRun: true,
  });

  if (!metadata.defaultRemote) {
    throw new MaisterError(
      "PRECONDITION",
      `no git remote configured for budget park export: ${args.runId}`,
    );
  }

  const handoff = await createWorkbenchHandoffBranch(args.runId, {
    remote: metadata.defaultRemote,
    handoffBranch: args.decision.branchName,
    allowPausedBudgetRun: true,
  });

  await archiveWorkbench(args.runId, { allowPausedBudgetRun: true });

  return { runStatus: "Abandoned", ref: handoff.pushedRef };
}
