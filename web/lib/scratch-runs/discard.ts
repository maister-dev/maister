import "server-only";

import type { Db as ExecutionDb } from "@/lib/execution-host/db";

import { eq } from "drizzle-orm";
import pino from "pino";

import { getDb } from "@/lib/db/client";
import * as schemaModule from "@/lib/db/schema";
import { MaisterError } from "@/lib/errors";
import { emitDomainEvent } from "@/lib/domain-events/outbox";
import { preserveWorktree } from "@/lib/gc/preserve";
import { worktreesRoot } from "@/lib/instance-config";
import {
  assertLocalPackageAssistantActor,
  stopScratchWorkbench,
} from "@/lib/scratch-runs/service";
import {
  cleanupAbandonedProvisionalObjects,
  settleScratchTerminalInTx,
  type AbandonedProvisionalObjectBatch,
} from "@/lib/scratch-runs/pending-settlement";
import {
  authorizeProjectScratchRun,
  unavailableScratchRun,
} from "@/lib/scratch-runs/visibility";
import { loadActiveRunSession } from "@/lib/runs/active-run-session";
import { cleanupLocalPackageAssistantMaterialization } from "@/lib/scratch-runs/local-package-materialization";
import {
  createExecutionHosts,
  isFencedError,
} from "@/lib/execution-host";
import { removeOwnedWorktree } from "@/lib/worktree";
import {
  claimLifecycleOperation,
  recordDrop,
  discardWorkbench,
  workbenchLifecycleDepsForUser,
  stopThenDrop,
} from "@/lib/workbench-lifecycle/service";
import {
  closeOpenScratchPermissions,
  closeTerminalScratchPermissions,
} from "@/lib/scratch-runs/open-permissions";

// FIXME(any): dual drizzle-orm peer-dep variants.
const { localPackages, runs, scratchRuns, workspaces } =
  schemaModule as unknown as Record<string, any>;

const log = pino({
  name: "api-scratch-discard",
  level: process.env.LOG_LEVEL ?? "info",
});

// FIXME(any): route tests use a minimal drizzle-like fake DB.
type Db = {
  select: any;
  update: any;
  transaction: any;
};

async function loadScratchLifecycleRows(db: Db, runId: string) {
  const [scratchRows, workspaceRows] = await Promise.all([
    db.select().from(scratchRuns).where(eq(scratchRuns.runId, runId)),
    db.select().from(workspaces).where(eq(workspaces.runId, runId)),
  ]);
  const scratch = scratchRows[0];

  if (!scratch) {
    throw unavailableScratchRun();
  }

  const activeSession = await loadActiveRunSession(db, runId);

  return {
    scratch,
    workspace: workspaceRows[0] ?? null,
    hostSessionId: activeSession?.hostSessionId ?? null,
  };
}

async function deleteSupervisorSessionIfLive(
  sessionId: string,
  runId: string,
): Promise<boolean> {
  // ADR-166: a `session.delete` is a teardown kind — it binds the run's newest
  // assignment even when that incarnation is already released.
  const client = await createExecutionHosts().forRun(runId, {
    teardown: true,
  });

  try {
    const { outcome } = await client.deleteSession(sessionId);

    if (outcome === "terminated") return true;
    log.info(
      { runId, sessionId },
      "scratch discard treated missing supervisor session as already stopped",
    );

    return false;
  } catch (err) {
    // ADR-166 E-EH-11: a newer driver generation owns the session — the run,
    // its workspace and its assignment are that driver's; the discard is
    // refused (409), nothing is written or removed.
    if (isFencedError(err)) {
      log.warn({ runId, sessionId }, "driver-yielded");
    }

    throw err;
  }
}

export async function discardScratchRun({
  runId,
  userId,
  authMode,
  onAdmission,
  onIssued,
  onRemoved,
}: {
  runId: string;
  userId: string;
  authMode: "session" | "user";

  onAdmission?: (tx: ExecutionDb) => Promise<void>;
  onIssued?: (tx: ExecutionDb, commandId: string) => Promise<void>;
  onRemoved?: (tx: ExecutionDb) => Promise<void>;
}) {
  const sessionUser = { id: userId };

  const db = getDb() as unknown as Db;
  const runRows = await db.select().from(runs).where(eq(runs.id, runId));
  const run = runRows[0];

  if (!run || run.runKind !== "scratch") {
    throw unavailableScratchRun();
  }

  // ADR-097: authorize visibility + role BEFORE loading lifecycle rows.
  if (run.projectId) {
    await authorizeProjectScratchRun(
      db as unknown as ExecutionDb,
      runId,
      sessionUser.id,
      "operateScratchRun",
      { authMode },
    );
  } else {
    await assertLocalPackageAssistantActor(run, sessionUser.id, {
      requireLock: false,
    });
  }

  const { scratch, workspace, hostSessionId } = await loadScratchLifecycleRows(
    db,
    runId,
  );

  if (
    ["Done", "Abandoned"].includes(scratch.dialogStatus) ||
    ["Done", "Abandoned"].includes(run.status)
  ) {
    const terminal = await closeTerminalScratchPermissions(
      db as unknown as ExecutionDb,
      runId,
    );

    return outcome({
      runId,
      dialogStatus: terminal.dialogStatus,
      runStatus: terminal.runStatus,
      supervisorStopped: false,
      workspaceRemoved: false,
    });
  }

  // ADR-245 T28: a host-owned Scratch Run that is still Pending or has no
  // materialized `executionWorkspaceId` yet has no supervisor worktree to
  // preserve/release (and `require_addressed_workspace_disposal_receipt`
  // forbids marking `workspaces.removed_at` without a disposal receipt).
  // Stop it through `stopScratchWorkbench` (quiescing pending commands,
  // abandoning active captures/bytes/provisional objects, releasing debit
  // strictly once, and settling to `Abandoned`).
  if (
    run.projectId &&
    workspace &&
    !workspace.removedAt &&
    workspace.ownershipKind === "host_owned" &&
    !workspace.executionWorkspaceId
  ) {
    if (authMode === "user")
      throw new MaisterError(
        "CONFLICT",
        "Open this addressed workspace in Web",
      );
    const stopped = await stopScratchWorkbench(runId, {
      db: db as unknown as ExecutionDb,
      userId: sessionUser.id,
      requestedBy: sessionUser.id,
      onAdmission,
      onIssued,
    });

    return outcome({
      runId,
      dialogStatus: stopped.dialogStatus,
      runStatus: stopped.runStatus,
      supervisorStopped: stopped.supervisorStopped,
      workspaceRemoved: false,
    });
  }

  if (run.projectId && workspace && !workspace.removedAt) {
    if (authMode === "user" && workspace.ownershipKind !== "legacy_path")
      throw new MaisterError(
        "CONFLICT",
        "Open this addressed workspace in Web",
      );
    const deps =
      authMode === "user"
        ? {
            ...workbenchLifecycleDepsForUser(userId),
            recordDrop: (args: Parameters<typeof recordDrop>[0]) =>
              recordDrop({ ...args, onRemoved }),
          }
        : undefined;
    const result =
      scratch.dialogStatus === "Crashed"
        ? await discardWorkbench(
            runId,
            deps
              ? {
                  deps: {
                    ...deps,
                    claimLifecycleOperation: (args) =>
                      claimLifecycleOperation({ ...args, onAdmission }),
                  },
                }
              : undefined,
          )
        : deps
          ? await stopThenDrop(runId, {
              deps: {
                ...deps,
                stopScratchWorkbench: (id) =>
                  stopScratchWorkbench(id, { userId, onAdmission, onIssued }),
              },
            })
          : await stopThenDrop(runId);

    return outcome({
      ...result,
      dialogStatus: result.runStatus === "Done" ? "Done" : "Abandoned",
    });
  }

  if (authMode === "user")
    throw new MaisterError("CONFLICT", "No disposable Scratch workspace");
  let supervisorStopped = false;
  let workspaceRemoved = false;

  if (hostSessionId) {
    supervisorStopped = await deleteSupervisorSessionIfLive(
      hostSessionId,
      runId,
    );
  }

  const shouldRemoveWorkspace = Boolean(workspace && !workspace.removedAt);

  let removalResult:
    | {
        archivedAt: Date;
        archivedBranch: string | null;
        archivedCommit: string | null;
        preservationOutcome: "not_needed" | "ref_created" | "snapshot_created";
      }
    | undefined;

  if (shouldRemoveWorkspace && workspace) {
    const preserved = await preserveWorktree({
      worktreePath: workspace.worktreePath,
      parentRepoPath: workspace.parentRepoPath,
      branch: workspace.branch,
      baseRef: workspace.baseCommit ?? workspace.baseBranch ?? "main",
      runId,
    });

    if (!preserved.ok) {
      throw new MaisterError(
        "CONFLICT",
        `could not preserve scratch worktree before discard: ${runId}`,
      );
    }

    await removeOwnedWorktree({
      projectRepoPath: workspace.parentRepoPath,
      worktreePath: workspace.worktreePath,
      allowedRoot: worktreesRoot(),
      force: true,
    });

    removalResult = {
      archivedAt: preserved.archivedAt ?? new Date(),
      archivedBranch: preserved.archivedBranch ?? workspace.archivedBranch,
      archivedCommit: preserved.archivedCommit ?? null,
      preservationOutcome:
        preserved.preservationOutcome ??
        (preserved.snapshotted ? "snapshot_created" : "not_needed"),
    };
    workspaceRemoved = true;
  }

  const now = new Date();
  let abandonedBatches: AbandonedProvisionalObjectBatch[] = [];

  const discarded = await db.transaction(async (tx: Db) => {
    // Re-checked under the run's locks (`runs`, then the dialog): a
    // concurrent discard that ended it first wins, and this one emits
    // nothing. A worktree this request already removed is recorded either
    // way — the removal happened.
    await tx
      .select({ id: runs.id })
      .from(runs)
      .where(eq(runs.id, runId))
      .for("update");
    const [locked] = await tx
      .select({
        dialogStatus: scratchRuns.dialogStatus,
        preCreateStage: scratchRuns.preCreateStage,
      })
      .from(scratchRuns)
      .where(eq(scratchRuns.runId, runId))
      .for("update");

    if (shouldRemoveWorkspace && workspace && removalResult) {
      await tx
        .update(workspaces)
        .set({
          removedAt: now,
          archivedAt: removalResult.archivedAt,
          archivedBranch: removalResult.archivedBranch,
          archivedCommit: removalResult.archivedCommit,
          preservationOutcome: removalResult.preservationOutcome,
          removalKind: "discard",
        })
        .where(eq(workspaces.id, workspace.id));
    }
    if (!locked) return false;
    if (locked.dialogStatus === "Abandoned" || locked.dialogStatus === "Done") {
      await closeOpenScratchPermissions(
        tx as unknown as ExecutionDb,
        runId,
        now,
      );

      return false;
    }
    await tx
      .update(scratchRuns)
      .set({
        dialogStatus: "Abandoned",
        ...(locked.preCreateStage &&
        locked.preCreateStage !== "create_issued" &&
        locked.preCreateStage !== "blocked"
          ? { preCreateStage: "blocked" as const }
          : {}),
        preCreateLeaseToken: null,
        preCreateLeaseExpiresAt: null,
        preCreateNextAttemptAt: null,
        updatedAt: now,
      })
      .where(eq(scratchRuns.runId, runId));
    await tx
      .update(runs)
      .set({
        status: "Abandoned",
        currentStepId: null,
        endedAt: now,
      })
      .where(eq(runs.id, runId));
    abandonedBatches = await settleScratchTerminalInTx(
      tx as unknown as ExecutionDb,
      {
        runId,
        releaseReason: "abandoned",
        captureReason: "discard",
        now,
      },
    );
    // B6 (C17 c): the discard is a terminal writer like any other.
    if (run.projectId)
      await emitDomainEvent({
        db: tx,
        kind: "run.abandoned",
        projectId: run.projectId,
        runId,
        actor: { type: "system", id: null },
        parentRunId: null,
        payload: {
          runId,
          taskId: null,
          flowId: null,
          runKind: "scratch",
          reason: "discard",
        },
        cause: { code: null, reason: "discard", source: "operator" },
      });

    return true;
  });

  if (abandonedBatches.length > 0) {
    await cleanupAbandonedProvisionalObjects(
      db as unknown as ExecutionDb,
      abandonedBatches,
    );
  }

  if (!discarded)
    log.info(
      { runId, workspaceRemoved },
      "scratch discard lost to a concurrent terminal transition",
    );

  if (run.localPackageId) {
    const packageRows = await db
      .select({ workingDir: localPackages.workingDir })
      .from(localPackages)
      .where(eq(localPackages.id, run.localPackageId));
    const localPackage = packageRows[0];

    if (!localPackage) {
      log.error(
        { runId, localPackageId: run.localPackageId },
        "local-package scratch discard could not resolve materialization root",
      );
    } else {
      const cleanup = await cleanupLocalPackageAssistantMaterialization({
        workingDir: localPackage.workingDir,
        runId,
      });

      if (!cleanup.released || !cleanup.capabilityRootRemoved) {
        log.error(
          {
            runId,
            workingDir: localPackage.workingDir,
            ...cleanup,
          },
          "local-package scratch discard left materialization for a later retry",
        );
      }
    }
  }

  return outcome({
    runId,
    dialogStatus: "Abandoned",
    runStatus: "Abandoned",
    supervisorStopped,
    workspaceRemoved,
  });
}

function outcome<T extends object>(body: T, options?: { status: number }) {
  return { body, status: options?.status ?? 200 };
}
