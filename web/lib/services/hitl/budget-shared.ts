import "server-only";

import type { Run } from "@/lib/db/schema";
import type { ExecutionHosts } from "@/lib/execution-host";
import type { BudgetExport } from "@/lib/execution-host/budget-park-authority";
import type { Db } from "@/lib/execution-host/db";
import type {
  BudgetBreachAvailabilityContext,
  BudgetBreachDecision,
  BudgetBreachMeter,
  BudgetBreachScope,
  BudgetBreachStagedDecision,
} from "@/lib/runs/budget-breach-fork";

import { and, eq, inArray } from "drizzle-orm";

import { confirmedBudgetCheckpoint } from "./budget-restart-checkpoint";
import {
  closeTerminalHitlRunStateInTx,
  log,
  terminalizeHitlRunFailedInTx,
  type TerminalizedHitlRunRow,
} from "./shared";

import { systemCloseActiveAssignmentsForRun } from "@/lib/assignments/service";
import { hitlRequests, runs, workspaces } from "@/lib/db/schema";
import { emitDomainEvent } from "@/lib/domain-events/outbox";
import { causeReason } from "@/lib/domain-events/taxonomy";
import { MaisterError } from "@/lib/errors";
import { releaseAssignmentForRun } from "@/lib/execution-host";
import { loadActiveRunSession } from "@/lib/runs/active-run-session";
import { actorForUserId } from "@/lib/social/activity";
import { addTaskComment } from "@/lib/social/comments";
import { emitWebhookEvent } from "@/lib/webhooks/outbox";
import { assertIndependentPublicationAllowed } from "@/lib/workbench-git/branch-continuation";
import { reviewBudgetExport } from "@/lib/workbench-lifecycle/budget-park";
import {
  archiveWorkbench,
  createWorkbenchHandoffBranch,
  getWorkbenchHandoffMetadata,
  isCleanWorkbenchPrecondition,
  snapshotWorkbenchCommit,
} from "@/lib/workbench-lifecycle/service";
import { headCommit, localBranchHead, remoteBranchHead } from "@/lib/worktree";

export type BudgetBreachSchema = {
  scope: BudgetBreachScope;
  meter: BudgetBreachMeter;
  limit: number;
};

export async function loadBudgetBreachAvailabilityContext(args: {
  db: Db;
  runRow: Run;
  runId: string;
}): Promise<BudgetBreachAvailabilityContext> {
  const runKind = args.runRow.runKind;

  if (runKind !== "flow" && runKind !== "agent" && runKind !== "scratch") {
    throw new MaisterError(
      "PRECONDITION",
      `budget_breach unsupported for runKind=${runKind}`,
    );
  }
  const workspaceRows = await args.db
    .select({
      id: workspaces.id,
      removedAt: workspaces.removedAt,
      ownershipKind: workspaces.ownershipKind,
      branchDelivery: workspaces.branchDelivery,
    })
    .from(workspaces)
    .where(eq(workspaces.runId, args.runId));
  const workspace = workspaceRows[0] ?? null;

  return {
    runKind,
    status: args.runRow.status,
    taskId: args.runRow.taskId ?? null,
    flowId: args.runRow.flowId ?? null,
    agentId: args.runRow.agentId ?? null,
    agentKind: args.runRow.agentKind ?? null,
    parentRunId: args.runRow.parentRunId ?? null,
    agentWorkspace: args.runRow.agentWorkspace ?? null,
    hasOwnedWorkspace: workspace !== null && workspace.removedAt === null,
    hasBranchContinuation: Boolean(workspace?.branchDelivery?.continuationWitness),
    hostOwnedWorkspace: workspace?.ownershipKind === "host_owned",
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
  db: Db;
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
  tx: Db;
  runId: string;
  reason: "budget_abandoned" | "budget_restart";
  assignmentReason: string;
}): Promise<TerminalizedHitlRunRow | null> {
  return terminalizeHitlRunFailedInTx({
    tx: args.tx,
    runId: args.runId,
    flowQuestionCloseReason: args.assignmentReason,
    assignmentCloseReason: args.assignmentReason,
    webhookData: { errorCode: "BUDGET_EXCEEDED", reason: args.reason },
    domainCause: {
      code: "BUDGET_EXCEEDED",
      reason: causeReason(args.reason),
      source: "hitl",
    },
    domainReason: args.reason,
    domainPayloadExtra: { errorCode: "BUDGET_EXCEEDED" },
  });
}

export async function markBudgetParkedRun(args: {
  db: Db;
  runId: string;
  ref: string | null;
}): Promise<"Abandoned"> {
  await args.db.transaction(async (tx) => {
    const endedAt = new Date();
    const updated = await tx
      .update(runs)
      .set({
        status: "Abandoned",
        currentStepId: null,
        resumeRequestedAt: null,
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

    await closeTerminalHitlRunStateInTx({
      tx,
      runId: args.runId,
      runKind: row.runKind,
      endedAt,
      flowQuestionCloseReason: "budget breach parked",
    });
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
    .from(workspaces)
    .where(eq(workspaces.runId, args.runId));

  if (!workspace || workspace.removedAt) {
    throw new MaisterError(
      "PRECONDITION",
      `workspace unavailable for budget park export: ${args.runId}`,
    );
  }
  assertIndependentPublicationAllowed(workspace.branchDelivery);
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

async function addBudgetSystemComment(args: {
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

async function checkpointBudgetLiveSession(args: {
  db: Db;
  executionHosts: ExecutionHosts;
  runId: string;
  hitlRequestId: string;
}): Promise<boolean> {
  const active = await loadActiveRunSession(args.db, args.runId);

  // The host's own session id (ADR-166) — never the ACP-level handle.
  if (!active?.hostSessionId) {
    return false;
  }

  const sessionId = active.hostSessionId;

  if (await confirmedBudgetCheckpoint(args.db, args.runId, sessionId)) return true;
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
      phase: "park",
    },
    "budget_breach checkpointed live session before composite side effects",
  );

  return true;
}

export async function performBudgetPark(args: {
  db: Db;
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
