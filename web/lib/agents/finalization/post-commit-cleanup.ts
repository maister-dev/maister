import "server-only";

import type { Db } from "@/lib/execution-host/db";
import type {
  AgentFinalizationApplication,
  AgentFinalizeOptions,
  AgentTerminalOutcome,
  EphemeralCleanup,
  FinalizationContext,
  MaterializationCleanup,
} from "./types";

import { eq } from "drizzle-orm";
import pino from "pino";

import { restoreAgentMaterialization } from "../dirty-watchdog";
import { withAcceptedAgentCleanup } from "@/lib/agents/accepted-cleanup";
import { releaseRunContextMounts } from "@/lib/context-mounts/terminal";
import { runs, tasks } from "@/lib/db/schema";
import { terminalCauseReason } from "@/lib/domain-events/taxonomy";
import { MaisterError } from "@/lib/errors";
import { commandSignals } from "@/lib/execution-host/signals";
import { runEventWakeBus } from "@/lib/execution-host/events/run-wake";
import { removeOwnedPlainAgentDirectory } from "@/lib/gc/plain-agent-directory-gc";
import { worktreesRoot } from "@/lib/instance-config";
import { promoteNextPending } from "@/lib/scheduler";
import { removeWorktree } from "@/lib/worktree";

const log = pino({
  name: "agent-finalization",
  level: process.env.LOG_LEVEL ?? "info",
});

async function cleanupAcceptedResources(args: {
  runId: string;
  outcome: AgentTerminalOutcome;
  resultStatus: string;
  hasReason: boolean;
  materializationCleanup: MaterializationCleanup | null;
  ephemeralCleanup: EphemeralCleanup | null;
}): Promise<void> {
  const {
    runId,
    outcome,
    resultStatus,
    hasReason,
    materializationCleanup,
    ephemeralCleanup,
  } = args;
  let materializationReleaseFailedFor: string | null = null;

  if (materializationCleanup) {
    await restoreAgentMaterialization(materializationCleanup.cwd, runId).catch(
      (err: unknown) => {
        materializationReleaseFailedFor = materializationCleanup.cwd;
        log.error(
          {
            runId,
            workspace: materializationCleanup.workspace,
            errorType: err instanceof Error ? err.name : "unknown",
          },
          "post-commit agent materialization release failed",
        );
      },
    );
  }

  log.info(
    {
      runId,
      outcome,
      status: resultStatus,
      hasReason,
    },
    "agent run finalized",
  );

  if (ephemeralCleanup) {
    if (materializationReleaseFailedFor === ephemeralCleanup.worktreePath) {
      log.warn(
        { runId, workspace: "repo_read" },
        "ephemeral checkout retained because materialization release must be retried",
      );
    } else {
      await removeWorktree({
        projectRepoPath: ephemeralCleanup.repoPath,
        worktreePath: ephemeralCleanup.worktreePath,
        force: true,
      }).catch((err: unknown) => {
        log.warn(
          {
            runId,
            errorType: err instanceof Error ? err.name : "unknown",
          },
          "ephemeral checkout removal failed — next spawn recreates it",
        );
      });
    }
  }

  if (
    materializationCleanup?.workspace === "none" &&
    materializationReleaseFailedFor !== materializationCleanup.cwd
  ) {
    await removeOwnedPlainAgentDirectory({
      root: worktreesRoot(),
      directoryPath: materializationCleanup.cwd,
    }).catch((err: unknown) => {
      log.warn(
        {
          runId,
          errorType: err instanceof Error ? err.name : "unknown",
        },
        "plain agent directory removal failed and will retry during GC",
      );
    });
  }
}

export async function runAgentFinalizationAfterCommit(args: {
  db: Db;
  runId: string;
  outcome: AgentTerminalOutcome;
  opts: AgentFinalizeOptions;
  original: FinalizationContext;
  materializationCleanup: MaterializationCleanup | null;
  ephemeralCleanup: EphemeralCleanup | null;
  result: AgentFinalizationApplication;
}): Promise<void> {
  const {
    db,
    runId,
    outcome,
    opts,
    original,
    materializationCleanup,
    ephemeralCleanup,
    result,
  } = args;

  if (!result.finalized) return;
  if (result.wokenPromptCommandIds) {
    for (const commandId of result.wokenPromptCommandIds) {
      commandSignals.wake(commandId);
    }
  }
  const [committed] = await db
    .select({
      status: runs.status,
      endedAt: runs.endedAt,
      assignmentId: runs.executionAssignmentId,
    })
    .from(runs)
    .where(eq(runs.id, runId));

  if (
    committed?.status !== result.status ||
    committed.endedAt?.getTime() !== result.endedAt.getTime() ||
    committed.assignmentId !== original.run.executionAssignmentId
  )
    throw new MaisterError(
      "PRECONDITION",
      "agent cleanup requires its committed terminal generation",
      {
        details: { reason: "agent_finalization_commit_unconfirmed", runId },
      },
    );

  if (original.run.agentKind === "operational") {
    if (original.run.taskId) {
      const { enqueueQualifiedAutomaticTaskLaunch } =
        await import("@/lib/tasks/launch-automatic-enqueue");

      try {
        const intent = await enqueueQualifiedAutomaticTaskLaunch(
          db,
          original.run.taskId,
        );

        if (intent?.basis === "automatic") {
          const [taskTarget] = await db
            .select({ assignedAgentLinkId: tasks.assignedAgentLinkId })
            .from(tasks)
            .where(eq(tasks.id, original.run.taskId));
          const targetPool =
            taskTarget?.assignedAgentLinkId !== null &&
            taskTarget?.assignedAgentLinkId !== undefined
              ? "agent"
              : "flow";

          await promoteNextPending({ db, pool: targetPool });
        }
      } catch (error) {
        log.error(
          {
            runId,
            taskId: original.run.taskId,
            errorType: error instanceof Error ? error.name : "unknown",
          },
          "qualified-delivery-enqueue-deferred",
        );
      }
    }
    log.info(
      {
        runId,
        status: result.status,
        executionReason: terminalCauseReason(opts.causeReason ?? opts.reason),
      },
      "operational-terminal-cleanup-armed",
    );
    const { disposeOperationalRun } =
      await import("@/lib/gc/operational-disposition");

    if (!opts.undispatchedCancellation)
      await disposeOperationalRun(runId, {
        db,
        hosts: opts.executionHosts,
      }).catch((error: unknown) =>
        log.error(
          {
            runId,
            errorType: error instanceof Error ? error.name : "unknown",
          },
          "operational-cleanup-dispatch-deferred",
        ),
      );
    runEventWakeBus.wakeProjection();
    await promoteNextPending({ db, pool: "agent" }).catch((error: unknown) =>
      log.error(
        {
          runId,
          errorType: error instanceof Error ? error.name : "unknown",
        },
        "operational-slot-promotion-failed",
      ),
    );

    return;
  }

  const runCleanup = () =>
    cleanupAcceptedResources({
      runId,
      outcome,
      resultStatus: result.status,
      hasReason: Boolean(opts.reason),
      materializationCleanup,
      ephemeralCleanup,
    });

  if (original.run.taskLaunchIntentId) {
    try {
      await withAcceptedAgentCleanup(db, runId, runCleanup);
    } catch (error) {
      log.warn(
        {
          runId,
          status: result.status,
          reason: "launch_cleanup_deferred",
          errorType: error instanceof Error ? error.name : "unknown",
        },
        "accepted agent cleanup deferred to its durable terminal-run GC candidate",
      );
    }
  } else {
    await runCleanup();
  }

  await releaseRunContextMounts({ runId, db }).catch((err: unknown) => {
    log.warn(
      { runId, errorType: err instanceof Error ? err.name : "unknown" },
      "context mount release failed — left to the GC backstop",
    );
  });

  if (
    result.status === "Review" &&
    original.run.deliveryPolicySnapshot?.trigger === "auto_on_ready" &&
    (original.run.deliveryPolicySnapshot.strategy === "publish_branch" ||
      original.run.deliveryPolicySnapshot.strategy === "pull_request")
  ) {
    const { deliverRunIfAutoReady } = await import("@/lib/runs/auto-delivery");

    await deliverRunIfAutoReady(runId, db, undefined, opts.executionHosts);
  }

  runEventWakeBus.wakeProjection();
  await promoteNextPending({ db, pool: "agent" }).catch((err: unknown) => {
    log.error(
      { runId, errorType: err instanceof Error ? err.name : "unknown" },
      "agent slot promote failed",
    );
  });
}
