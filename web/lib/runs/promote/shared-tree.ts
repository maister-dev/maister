import "server-only";

import type { Run } from "@/lib/db/schema";
import type { Db as ExecutionDb } from "@/lib/execution-host/db";
import type {
  DiffStat,
  FlowClaim,
  PromoteRunContext,
  PromotionRun,
} from "./types";

import { and, eq, or } from "drizzle-orm";

import { isHumanPromotion, log } from "./types";

import { systemCloseActiveAssignmentsForRun } from "@/lib/assignments/service";
import { runs, workspaces } from "@/lib/db/schema";
import { emitDomainEvent } from "@/lib/domain-events/outbox";
import { MaisterError } from "@/lib/errors";
import {
  countFailureTerminalSharedSiblings as countFailureTerminalSiblingsFromStore,
  countUnsettledSharedSiblings as countUnsettledSiblingsFromStore,
} from "@/lib/runs/shared-tree";
import { emitWebhookEvent } from "@/lib/webhooks/outbox";

export type SettledChild = {
  id: string;
  taskId: string | null;
  flowId: string | null;
  runKind: string;
  parentRunId: string | null;
};

export function isSharedWorktreeRun(
  run: Pick<Run, "workspaceMode" | "agentWorkspace">,
): boolean {
  return run.workspaceMode === "shared" && run.agentWorkspace === "worktree";
}

export async function countUnsettledSharedSiblings(
  db: ExecutionDb,
  rootRunId: string,
): Promise<number> {
  return countUnsettledSiblingsFromStore(db, rootRunId);
}

export async function countFailureTerminalSharedSiblings(
  db: ExecutionDb,
  rootRunId: string,
): Promise<number> {
  return countFailureTerminalSiblingsFromStore(db, rootRunId);
}

// T9 (ADR-102) + F2 (ADR-102): promote-time settled-gate and failure-terminal
// guard for shared writable trees inside the claim transaction.
export async function assertSharedTreeClaimEligible(
  tx: ExecutionDb,
  run: PromotionRun,
  ctx: PromoteRunContext,
): Promise<void> {
  if (!isSharedWorktreeRun(run) || !run.rootRunId) return;

  const blockingSiblingCount = await countUnsettledSharedSiblings(
    tx,
    run.rootRunId,
  );

  if (blockingSiblingCount > 0) {
    log.info(
      { runId: run.id, rootRunId: run.rootRunId, blockingSiblingCount },
      "shared-tree promote refused — a sibling is still writable",
    );
    throw new MaisterError(
      "PRECONDITION",
      `shared-tree promote blocked — ${blockingSiblingCount} shared sibling(s) of the tree still writable`,
    );
  }

  if (!isHumanPromotion(ctx)) {
    const failureTerminalSiblingCount =
      await countFailureTerminalSharedSiblings(tx, run.rootRunId);

    if (failureTerminalSiblingCount > 0) {
      log.info(
        {
          runId: run.id,
          rootRunId: run.rootRunId,
          failureTerminalSiblingCount,
        },
        "shared-tree promote refused — a sibling is failure-terminal (tree needs human attention)",
      );
      throw new MaisterError(
        "PRECONDITION",
        `shared-tree promote refused — ${failureTerminalSiblingCount} shared sibling(s) of the tree reached a failure-terminal status; tree needs human attention`,
      );
    }
  }
}

// C1 + FIX B (ADR-102): re-verify under the finalize lock that no shared
// sibling left Review or entered a failure-terminal state during the lockless
// side-effect window. Returns false when aborted (with workspace claim reset).
export async function revalidateSharedTreeForFinalize(args: {
  tx: ExecutionDb;
  runId: string;
  claim: FlowClaim;
  ctx: PromoteRunContext;
  unsettledLogMessage: string;
  failureTerminalLogMessage?: string;
}): Promise<boolean> {
  const { tx, runId, claim, ctx } = args;

  if (!claim.run.rootRunId) return true;

  const resettled = await countUnsettledSharedSiblings(tx, claim.run.rootRunId);

  if (resettled > 0) {
    await tx
      .update(workspaces)
      .set({ promotionState: "failed" })
      .where(
        and(
          eq(workspaces.id, claim.workspace.id),
          eq(workspaces.promotionAttemptId, claim.attemptId),
        ),
      );
    log.warn(
      {
        runId,
        rootRunId: claim.run.rootRunId,
        resettledSiblingCount: resettled,
      },
      args.unsettledLogMessage,
    );

    return false;
  }

  if (!isHumanPromotion(ctx)) {
    const failureTerminal = await countFailureTerminalSharedSiblings(
      tx,
      claim.run.rootRunId,
    );

    if (failureTerminal > 0) {
      await tx
        .update(workspaces)
        .set({ promotionState: "failed" })
        .where(
          and(
            eq(workspaces.id, claim.workspace.id),
            eq(workspaces.promotionAttemptId, claim.attemptId),
          ),
        );
      if (args.failureTerminalLogMessage) {
        log.warn(
          {
            runId,
            rootRunId: claim.run.rootRunId,
            failureTerminalSiblingCount: failureTerminal,
          },
          args.failureTerminalLogMessage,
        );
      }

      return false;
    }
  }

  return true;
}

// M37 (ADR-102) + ADR-181 D12: settle either all Review siblings of a shared
// tree (plus the target run itself ONLY when `includeTargetRunOutsideReview`
// is true, as in parked PR finalization) OR the single promoted run without
// calling `.returning()` (required for promote-service.test.ts fake DB).
// Scratch dialog settlement stays separate in PR/scratch callers.
export async function settlePromotedRuns(args: {
  tx: ExecutionDb;
  runId: string;
  claim: FlowClaim;
  now: Date;
  includeTargetRunOutsideReview: boolean;
  rootHeadSha: string;
  mergeCommitSha: string | null;
  diffStat: DiffStat | null;
}): Promise<SettledChild[]> {
  const {
    tx,
    runId,
    claim,
    now,
    includeTargetRunOutsideReview,
    rootHeadSha,
    mergeCommitSha,
    diffStat,
  } = args;

  if (isSharedWorktreeRun(claim.run) && claim.run.rootRunId) {
    const statusFilter = includeTargetRunOutsideReview
      ? or(eq(runs.status, "Review"), eq(runs.id, runId))
      : eq(runs.status, "Review");
    const settledChildren = await tx
      .update(runs)
      .set({
        status: "Done",
        currentStepId: null,
        endedAt: now,
      })
      .where(
        and(
          eq(runs.rootRunId, claim.run.rootRunId),
          eq(runs.workspaceMode, "shared"),
          eq(runs.agentWorkspace, "worktree"),
          statusFilter,
        ),
      )
      .returning({
        id: runs.id,
        taskId: runs.taskId,
        flowId: runs.flowId,
        runKind: runs.runKind,
        parentRunId: runs.parentRunId,
      });

    await tx
      .update(runs)
      .set({
        promotedHeadSha: rootHeadSha,
        mergeCommitSha,
        diffStat,
      })
      .where(eq(runs.id, claim.workspace.runId));

    return settledChildren;
  }

  await tx
    .update(runs)
    .set({
      status: "Done",
      currentStepId: null,
      endedAt: now,
      promotedHeadSha: rootHeadSha,
      mergeCommitSha,
      diffStat,
    })
    .where(eq(runs.id, runId));

  return [
    {
      id: runId,
      taskId: claim.run.taskId ?? null,
      flowId: claim.run.flowId ?? null,
      runKind: claim.run.runKind,
      parentRunId: claim.run.parentRunId ?? null,
    },
  ];
}

export async function emitSettledRunEvents(args: {
  tx: ExecutionDb;
  projectId: string;
  settledChildren: SettledChild[];
}): Promise<void> {
  const { tx, projectId, settledChildren } = args;

  for (const child of settledChildren) {
    await systemCloseActiveAssignmentsForRun({
      db: tx,
      runId: child.id,
      reason: "run promoted to Done",
    });
    await emitWebhookEvent({
      db: tx,
      type: "run.done",
      projectId,
      runId: child.id,
      data: {},
    });
    await emitDomainEvent({
      db: tx,
      kind: "run.done",
      projectId,
      runId: child.id,
      taskId: child.taskId ?? null,
      actor: { type: "system", id: null },
      parentRunId: child.parentRunId,
      payload: {
        runId: child.id,
        taskId: child.taskId ?? null,
        flowId: child.flowId ?? null,
        runKind: child.runKind,
      },
    });
  }
}
