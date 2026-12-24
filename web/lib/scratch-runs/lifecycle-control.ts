import "server-only";

import type { Db as ExecutionDb } from "@/lib/execution-host/db";
import type {
  RunStatus,
  ScratchDialogStatus,
  runs as runsTable,
} from "@/lib/db/schema";
import type { ExecutionHosts } from "@/lib/execution-host";

import { and, desc, eq, inArray, sql } from "drizzle-orm";

import {
  asExecutionDb,
  assertLocalPackageAssistantActor,
  log,
  type InterruptScratchRunResult,
  type ScratchAdmission,
  type ScratchCommandIssued,
  type ScratchDb,
  type StopScratchWorkbenchResult,
} from "./service-types";

import {
  executionAssignments,
  executionCommands,
  localPackages,
  runs,
  runSessionIncarnations,
  scratchRuns,
  workspaces,
} from "@/lib/db/schema";
import { emitDomainEvent } from "@/lib/domain-events/outbox";
import { MaisterError } from "@/lib/errors";
import { createExecutionHosts, isFencedError } from "@/lib/execution-host";
import {
  claimAddressedRunStop,
  hasPendingStopBlockingCommands,
  settleAddressedWorkloadStops,
  STOP_BLOCKING_COMMAND_KINDS,
} from "@/lib/execution-host/workspace-stop";
import { assertEditorHoldsLock } from "@/lib/local-packages/lock";
import { loadActiveRunSession } from "@/lib/runs/active-run-session";
import { cleanupLocalPackageAssistantMaterialization } from "@/lib/scratch-runs/local-package-materialization";
import {
  closeOpenScratchPermissions,
  closeTerminalScratchPermissions,
} from "@/lib/scratch-runs/open-permissions";
import {
  cleanupAbandonedProvisionalObjects,
  settleScratchTerminalInTx,
  type AbandonedProvisionalObjectBatch,
} from "@/lib/scratch-runs/pending-settlement";
import {
  dialogStatusAfterSupervisorStop,
  isTerminalScratchDialogStatus,
  runStatusForDialogStatus,
} from "@/lib/scratch-runs/state";
import { lockScratchRunRows } from "@/lib/scratch-runs/turn-completion";
import {
  authorizeProjectScratchRun,
  unavailableScratchRun,
} from "@/lib/scratch-runs/visibility";
import { requireActiveSession, requireGlobalRole } from "@/lib/authz";

export const PRE_CREATE_STAGES = new Set<string>([
  "pending_workspace",
  "pending_inputs",
  "ready_for_create",
  "claimed_for_create",
]);

export function isPreCreateStage(stage: string | null | undefined): boolean {
  return typeof stage === "string" && PRE_CREATE_STAGES.has(stage);
}

export function isScratchWorkspaceActive(
  workspace: {
    removedAt: Date | null;
    ownershipKind?: string | null;
    executionWorkspaceId?: string | null;
  } | null,
  runStatus: RunStatus,
  preCreateStage: string | null | undefined,
  dialogStatus?: ScratchDialogStatus,
): boolean {
  if (!workspace || workspace.removedAt) return false;
  if (isPreCreateStage(preCreateStage) || preCreateStage === "blocked") {
    return false;
  }
  if (
    workspace.ownershipKind === "host_owned" &&
    (workspace.executionWorkspaceId === null || runStatus === "Pending")
  ) {
    return false;
  }

  return !(preCreateStage === "create_issued" && dialogStatus === "Starting");
}

export async function assertNoUnresolvedScratchCreateHandoff(
  txOrDb: ExecutionDb,
  runId: string,
  assignmentId: string | null,
  scratch: {
    preCreateStage: string | null | undefined;
    dialogStatus: ScratchDialogStatus;
  },
): Promise<void> {
  if (
    scratch.preCreateStage !== "create_issued" ||
    scratch.dialogStatus !== "Starting"
  ) {
    return;
  }
  const [latestCreate] = await txOrDb
    .select({
      state: executionCommands.state,
      transportState: executionCommands.transportState,
    })
    .from(executionCommands)
    .where(
      and(
        eq(executionCommands.runId, runId),
        assignmentId
          ? eq(executionCommands.executionAssignmentId, assignmentId)
          : undefined,
        eq(executionCommands.kind, "session.create"),
      ),
    )
    .orderBy(desc(executionCommands.createdAt), desc(executionCommands.id))
    .limit(1);

  const terminalCreate =
    latestCreate !== undefined &&
    (latestCreate.state === "failed" || latestCreate.state === "fenced") &&
    latestCreate.transportState !== "unknown" &&
    latestCreate.transportState !== "reconciliation_required";

  if (!terminalCreate) {
    throw new MaisterError(
      "CONFLICT",
      "Stop is unavailable while session creation handoff is still resolving",
      { details: { reason: "addressed_stop_pending" } },
    );
  }
}

export async function deleteScratchSupervisorSessionIfLive(
  sessionId: string,
  runId: string,
  hosts?: ExecutionHosts,
  dbInput?: ScratchDb,
  assertCommit?: ScratchAdmission,
  onIssued?: ScratchCommandIssued,
): Promise<boolean> {
  const db = asExecutionDb(dbInput);
  // A `session.delete` is a teardown kind: it binds the run's newest
  // assignment even when that incarnation is already released.
  const client = await (hosts ?? createExecutionHosts({ db })).forRun(runId, {
    teardown: true,
  });

  try {
    const { outcome } = await client.deleteSession(
      sessionId,
      assertCommit ? { assertCommit, onIssued } : undefined,
    );

    if (outcome === "gone") {
      log.info(
        { runId, sessionId },
        "scratch stop treated missing supervisor session as already stopped",
      );

      return false;
    }

    return true;
  } catch (err) {
    // ADR-166 E-EH-11: a newer driver generation owns the session — the run,
    // its dialog and its assignment are that driver's; the stop is refused.
    if (isFencedError(err)) {
      log.warn({ runId, sessionId }, "driver-yielded");
    }

    throw err;
  }
}

// Interrupt the in-flight prompt turn (session/cancel) while keeping the
// session live — the Stop control in the composer. It does NOT mutate the
// dialog status: the still-in-flight sendScratchUserMessage / launch turn owns
// the transition (the supervisor resolves the blocked prompt with the
// `cancelled` stop reason, which applyScratchPromptCompletion maps Running →
// WaitingForUser). A terminal run is a no-op; a session without a live turn
// acks cancelled:false from the supervisor. Works for both project scratch runs
// and project-less local-package assistant runs (both run_kind='scratch').
export async function interruptScratchRun(
  runId: string,
  actor: {
    userId: string;
    editor?: { packageId: string; sessionId: string };
  },
  opts: {
    db?: ScratchDb;
    executionHosts?: ExecutionHosts;
    onAdmission?: ScratchAdmission;
    onIssued?: ScratchCommandIssued;
  } = {},
): Promise<InterruptScratchRunResult> {
  const db = asExecutionDb(opts.db);

  const runRows = await db.select().from(runs).where(eq(runs.id, runId));
  const run = runRows[0];

  if (!run || run.runKind !== "scratch") throw unavailableScratchRun();
  const authorize = async (client: ExecutionDb): Promise<void> => {
    if (actor.editor) {
      if (run.projectId || run.localPackageId !== actor.editor.packageId)
        throw unavailableScratchRun();
      await assertLocalPackageAssistantActor(run, actor.userId, {
        requireLock: false,
      });
      await assertEditorHoldsLock(
        actor.editor.packageId,
        actor.userId,
        actor.editor.sessionId,
        client,
      );
    } else if (run.projectId) {
      await authorizeProjectScratchRun(
        client,
        runId,
        actor.userId,
        "operateScratchRun",
      );
    } else {
      await assertLocalPackageAssistantActor(run, actor.userId, {
        requireLock: false,
      });
    }
  };

  await authorize(db);

  const scratchRows = await db
    .select()
    .from(scratchRuns)
    .where(eq(scratchRuns.runId, runId));
  const scratch = scratchRows[0];

  if (!scratch) throw unavailableScratchRun();

  const activeSession = await loadActiveRunSession(db, runId);
  const hostSessionId = activeSession?.hostSessionId ?? null;

  if (isTerminalScratchDialogStatus(scratch.dialogStatus) || !hostSessionId) {
    await authorize(db);

    return { runId, cancelled: false, dialogStatus: scratch.dialogStatus };
  }

  const hosts = opts.executionHosts ?? createExecutionHosts({ db });
  const client = activeSession?.executionAssignmentId
    ? await hosts.forAssignment({ id: activeSession.executionAssignmentId })
    : await hosts.forRun(runId);
  const { cancelled } = await client.cancelPrompt(hostSessionId, {
    onIssued: opts.onIssued,
    assertCommit: async (tx) => {
      await lockScratchRunRows(tx, runId);
      await authorize(tx);
      await opts.onAdmission?.(tx);
    },
  });

  log.info(
    { runId, userId: actor.userId, cancelled },
    "[FIX:scratch-interrupt] authorized cancellation settled",
  );

  return { runId, cancelled, dialogStatus: scratch.dialogStatus };
}

type StopOptions = {
  db?: ScratchDb;
  executionHosts?: ExecutionHosts;
  requestedBy?: string;
  settleTimeoutMs?: number;
  onAdmission?: ScratchAdmission;
  onIssued?: ScratchCommandIssued;
  onStopped?: (tx: ExecutionDb, applied: boolean) => Promise<void>;
};

export async function stopScratchWorkbench(
  runId: string,
  opts: StopOptions & { userId?: string } = {},
): Promise<StopScratchWorkbenchResult> {
  const userId =
    opts.userId ?? opts.requestedBy ?? (await requireActiveSession()).id;

  return stopAuthorizedScratch(
    runId,
    { ...opts, requestedBy: opts.requestedBy ?? userId },
    async (client, run) => {
      if (run.projectId) {
        await authorizeProjectScratchRun(
          client,
          runId,
          userId,
          "operateScratchRun",
          opts.userId || opts.requestedBy ? undefined : { authMode: "session" },
        );
      } else {
        await assertLocalPackageAssistantActor(
          run,
          userId,
          { requireLock: false },
          client,
        );
      }
    },
  );
}

// VIS-11 permits operational slot release without granting transcript access.
export async function stopScratchSlotAsAdmin(
  runId: string,
  db: ScratchDb,
  requestedBy?: string,
) {
  return stopAuthorizedScratch(runId, { db, requestedBy }, async () => {
    await requireGlobalRole("admin");
  });
}

// Background recovery settles an already-recorded durable addressed stop without
// requiring an HTTP session or re-checking revoked interactive membership.
export async function stopCommittedAddressedScratchStop(
  runId: string,
  opts: Pick<
    StopOptions,
    "db" | "executionHosts" | "requestedBy" | "settleTimeoutMs"
  >,
): Promise<StopScratchWorkbenchResult> {
  return stopAuthorizedScratch(runId, opts, async (client, run) => {
    if (!run.executionAssignmentId) throw unavailableScratchRun();
    const [row] = await client
      .select({
        addressedStopRequestedAt: executionAssignments.addressedStopRequestedAt,
      })
      .from(executionAssignments)
      .where(eq(executionAssignments.id, run.executionAssignmentId));

    if (!row?.addressedStopRequestedAt) throw unavailableScratchRun();
  });
}

async function fenceLegacyPreCreateForStop(
  db: ExecutionDb,
  runId: string,
): Promise<string | null> {
  return db.transaction(async (tx) => {
    await lockScratchRunRows(tx, runId);
    const [curRun] = await tx
      .select({ executionAssignmentId: runs.executionAssignmentId })
      .from(runs)
      .where(eq(runs.id, runId));
    const [curScratch] = await tx
      .select({
        dialogStatus: scratchRuns.dialogStatus,
        preCreateStage: scratchRuns.preCreateStage,
      })
      .from(scratchRuns)
      .where(eq(scratchRuns.runId, runId));

    if (
      !curRun ||
      !curScratch ||
      isTerminalScratchDialogStatus(curScratch.dialogStatus)
    ) {
      return null;
    }
    await assertNoUnresolvedScratchCreateHandoff(
      tx,
      runId,
      curRun.executionAssignmentId ?? null,
      curScratch,
    );
    if (isPreCreateStage(curScratch.preCreateStage)) {
      await tx
        .update(scratchRuns)
        .set({
          preCreateStage: "blocked" as const,
          preCreateLeaseToken: null,
          preCreateLeaseExpiresAt: null,
          preCreateNextAttemptAt: null,
          updatedAt: new Date(),
        })
        .where(
          and(
            eq(scratchRuns.runId, runId),
            sql`NOT EXISTS (SELECT 1 FROM ${executionCommands} c WHERE c.run_id = ${runId} AND c.kind = 'session.create')`,
          ),
        );
    }

    return curRun.executionAssignmentId ?? null;
  });
}

async function settleLiveIncarnationsOnStop(args: {
  db: ExecutionDb;
  runId: string;
  settleClaim: {
    runId: string;
    assignmentId: string;
    commands: readonly string[];
  };
  initialHostSessionId: string | null;
  opts: StopOptions;
}): Promise<boolean> {
  const { db, runId, settleClaim, initialHostSessionId, opts } = args;
  let supervisorStopped = false;

  await settleAddressedWorkloadStops(db, settleClaim, {
    timeoutMs: opts.settleTimeoutMs,
  });

  // B2: If an in-flight `session.create` succeeded while we waited for
  // workload quiescence, delete the newly created live supervisor session
  // BEFORE releasing the assignment or host capacity slot.
  const postSettleSession = await loadActiveRunSession(db, runId);
  const liveSessionIds = new Set<string>();

  if (
    postSettleSession?.hostSessionId &&
    postSettleSession.hostSessionId !== initialHostSessionId
  ) {
    liveSessionIds.add(postSettleSession.hostSessionId);
  }
  const postSettleIncarnations = await db
    .select({ hostSessionId: runSessionIncarnations.hostSessionId })
    .from(runSessionIncarnations)
    .where(
      and(
        eq(
          runSessionIncarnations.executionAssignmentId,
          settleClaim.assignmentId,
        ),
        inArray(runSessionIncarnations.state, ["created", "active"]),
      ),
    );

  for (const inc of postSettleIncarnations) {
    if (inc.hostSessionId && inc.hostSessionId !== initialHostSessionId) {
      liveSessionIds.add(inc.hostSessionId);
    }
  }
  for (const hostSessionId of liveSessionIds) {
    const deleted = await deleteScratchSupervisorSessionIfLive(
      hostSessionId,
      runId,
      opts.executionHosts,
      db,
    );

    if (deleted) supervisorStopped = true;
  }

  return supervisorStopped;
}

async function commitScratchTerminalStopTx(args: {
  db: ExecutionDb;
  runId: string;
  run: typeof runsTable.$inferSelect;
  activeHostSessionId: string | null;
  addressedStopClaim:
    Awaited<ReturnType<typeof claimAddressedRunStop>> | undefined;
  hasAddressedStopRequested: boolean;
  now: Date;
  opts: StopOptions;
  authorize: (
    tx: ExecutionDb,
    run: typeof runsTable.$inferSelect,
  ) => Promise<void>;
  admit: ScratchAdmission;
}): Promise<{
  outcome: {
    dialogStatus: ScratchDialogStatus;
    runStatus: RunStatus;
    stopped: boolean;
  };
  workspaceActive: boolean;
  abandonedBatches: AbandonedProvisionalObjectBatch[];
}> {
  const {
    db,
    runId,
    run,
    activeHostSessionId,
    addressedStopClaim,
    hasAddressedStopRequested,
    now,
    opts,
    authorize,
    admit,
  } = args;
  let abandonedBatches: AbandonedProvisionalObjectBatch[] = [];
  let workspaceActive = false;

  const outcome = await db.transaction(async (tx) => {
    // Re-checked under the run's locks (`runs`, then the dialog): a concurrent
    // stop, discard or crash that ended the dialog first wins, and this one
    // writes — and emits — nothing.
    await lockScratchRunRows(tx, runId);
    if (!activeHostSessionId) await admit(tx);
    else await authorize(tx, run);
    const [lockedRun] = await tx
      .select({
        status: runs.status,
        projectId: runs.projectId,
        executionAssignmentId: runs.executionAssignmentId,
      })
      .from(runs)
      .where(eq(runs.id, runId));

    if (
      activeHostSessionId &&
      lockedRun?.executionAssignmentId &&
      lockedRun.executionAssignmentId !== run.executionAssignmentId
    )
      throw new MaisterError("CONFLICT", "Scratch assignment changed");
    const [locked] = await tx
      .select({
        dialogStatus: scratchRuns.dialogStatus,
        preCreateStage: scratchRuns.preCreateStage,
      })
      .from(scratchRuns)
      .where(eq(scratchRuns.runId, runId));
    const [lockedWorkspace] = await tx
      .select()
      .from(workspaces)
      .where(eq(workspaces.runId, runId));

    if (!locked || !lockedRun) throw unavailableScratchRun();
    if (isTerminalScratchDialogStatus(locked.dialogStatus)) {
      await closeOpenScratchPermissions(tx, runId, now);
      workspaceActive = isScratchWorkspaceActive(
        lockedWorkspace ?? null,
        lockedRun.status,
        locked.preCreateStage,
        locked.dialogStatus,
      );

      await opts.onStopped?.(tx, false);

      return {
        dialogStatus: locked.dialogStatus,
        runStatus: lockedRun.status,
        stopped: false,
      };
    }
    if (!addressedStopClaim && !hasAddressedStopRequested) {
      await assertNoUnresolvedScratchCreateHandoff(
        tx,
        runId,
        lockedRun.executionAssignmentId ?? null,
        locked,
      );
    }
    const inPreCreateStage = isPreCreateStage(locked.preCreateStage);
    const quiesceAssignmentId =
      addressedStopClaim && !addressedStopClaim.alreadyStopped
        ? addressedStopClaim.assignmentId
        : lockedWorkspace?.ownershipKind === "legacy_path" &&
            (inPreCreateStage || locked.preCreateStage === "blocked")
          ? (lockedRun.executionAssignmentId ?? null)
          : null;

    if (quiesceAssignmentId) {
      const assignmentCommands = await tx
        .select()
        .from(executionCommands)
        .where(
          and(
            eq(executionCommands.executionAssignmentId, quiesceAssignmentId),
            inArray(executionCommands.kind, [
              ...STOP_BLOCKING_COMMAND_KINDS,
              "workspace.cancel",
            ]),
          ),
        );

      if (hasPendingStopBlockingCommands(assignmentCommands)) {
        throw new MaisterError(
          "EXECUTOR_UNAVAILABLE",
          "Stop is waiting for the selected supervisor to prove workload retirement",
          { details: { reason: "addressed_stop_pending" } },
        );
      }
    }

    // ADR-245 T28: `Pending`, pre-materialization, and unstarted pre-create
    // (including `claimed_for_create` and `legacy_path` upload) Scratch Runs
    // MUST settle to `Abandoned` (NEVER `Review`).
    workspaceActive = isScratchWorkspaceActive(
      lockedWorkspace ?? null,
      lockedRun.status,
      locked.preCreateStage,
      locked.dialogStatus,
    );
    const nextDialogStatus = dialogStatusAfterSupervisorStop({
      hasWorkspace: workspaceActive,
    });
    const nextRunStatus = runStatusForDialogStatus(nextDialogStatus);

    await tx
      .update(scratchRuns)
      .set({
        dialogStatus: nextDialogStatus,
        ...(inPreCreateStage ? { preCreateStage: "blocked" as const } : {}),
        preCreateLeaseToken: null,
        preCreateLeaseExpiresAt: null,
        preCreateNextAttemptAt: null,
        updatedAt: now,
      })
      .where(eq(scratchRuns.runId, runId));
    await tx
      .update(runs)
      .set({
        status: nextRunStatus,
        currentStepId: null,
        endedAt: now,
      })
      .where(eq(runs.id, runId));
    abandonedBatches = await settleScratchTerminalInTx(tx, {
      runId,
      releaseReason: "stopped",
      captureReason: "stopped",
      now,
    });
    await opts.onStopped?.(tx, true);
    // B6: a stop that ends the run says so on the bus, like every other
    // terminal writer (C17 c). A project-less assistant run has no project.
    if (nextRunStatus === "Abandoned" && lockedRun.projectId)
      await emitDomainEvent({
        db: tx,
        kind: "run.abandoned",
        projectId: lockedRun.projectId,
        runId,
        actor: { type: "system", id: null },
        // scratch runs are never delegated children
        parentRunId: null,
        payload: {
          runId,
          taskId: null,
          flowId: null,
          runKind: "scratch",
          reason: "stop",
        },
        cause: { code: null, reason: "stop", source: "operator" },
      });

    return {
      dialogStatus: nextDialogStatus,
      runStatus: nextRunStatus,
      stopped: true,
    };
  });

  return { outcome, workspaceActive, abandonedBatches };
}

export async function stopAuthorizedScratch(
  runId: string,
  opts: StopOptions,
  authorize: (
    tx: ExecutionDb,
    run: typeof runsTable.$inferSelect,
  ) => Promise<void>,
): Promise<StopScratchWorkbenchResult> {
  const db = asExecutionDb(opts.db);
  const [run] = await db.select().from(runs).where(eq(runs.id, runId));

  if (!run || run.runKind !== "scratch") throw unavailableScratchRun();
  await authorize(db, run);
  const admit: ScratchAdmission = async (tx) => {
    await authorize(tx, run);
    await opts.onAdmission?.(tx);
  };

  const [scratchRows, workspaceRows] = await Promise.all([
    db.select().from(scratchRuns).where(eq(scratchRuns.runId, runId)),
    db.select().from(workspaces).where(eq(workspaces.runId, runId)),
  ]);
  const scratch = scratchRows[0];

  if (!scratch) {
    throw new MaisterError(
      "PRECONDITION",
      `scratch metadata not found: ${runId}`,
    );
  }
  const workspace = workspaceRows[0] ?? null;

  if (isTerminalScratchDialogStatus(scratch.dialogStatus)) {
    const terminal = await closeTerminalScratchPermissions(db, runId, admit);

    log.info(
      { runId, dialogStatus: terminal.dialogStatus },
      "scratch stop replay preserved current run",
    );

    return {
      runId,
      dialogStatus: terminal.dialogStatus,
      runStatus: terminal.runStatus,
      supervisorStopped: false,
      workspaceActive: isScratchWorkspaceActive(
        workspace,
        terminal.runStatus,
        scratch.preCreateStage,
        terminal.dialogStatus,
      ),
      stopped: false,
    };
  }

  const hasAddressedStopRequested =
    workspace?.ownershipKind === "host_owned" && run.executionAssignmentId
      ? Boolean(
          (
            await db
              .select({
                addressedStopRequestedAt:
                  executionAssignments.addressedStopRequestedAt,
              })
              .from(executionAssignments)
              .where(
                and(
                  eq(executionAssignments.id, run.executionAssignmentId),
                  eq(executionAssignments.state, "active"),
                ),
              )
          )[0]?.addressedStopRequestedAt,
        )
      : false;

  if (!hasAddressedStopRequested) {
    await assertNoUnresolvedScratchCreateHandoff(
      db,
      runId,
      run.executionAssignmentId ?? null,
      scratch,
    );
  }

  // ADR-245 T28: for host-owned Scratch Runs (including `Pending` before
  // `executionWorkspaceId` exists), retain addressed stop intent first so
  // background upload/prepare/create workers fence immediately, stop any live
  // supervisor session, and PROVE host quiescence BEFORE releasing capacity.
  let addressedStopClaim:
    Awaited<ReturnType<typeof claimAddressedRunStop>> | undefined;

  if (workspace?.ownershipKind === "host_owned" && !workspace.removedAt) {
    if (!opts.requestedBy)
      throw new MaisterError(
        "UNAUTHORIZED",
        "Scratch Stop requires its requesting operator",
      );
    addressedStopClaim = await claimAddressedRunStop(
      db,
      runId,
      opts.requestedBy,
    );
  }

  // For local-upload (`legacy_path`) pre-create Runs, `guard_addressed_stop_owner`
  // restricts `addressed_stop_requested_at` to `host_owned`, so fence the
  // pre-create stage before awaiting workload quiescence.
  const legacyPreCreateAssignmentId =
    workspace?.ownershipKind === "legacy_path" &&
    (isPreCreateStage(scratch.preCreateStage) ||
      scratch.preCreateStage === "blocked")
      ? await fenceLegacyPreCreateForStop(db, runId)
      : null;

  const now = new Date();
  let supervisorStopped = false;
  const activeSession = await loadActiveRunSession(db, runId);

  if (activeSession?.hostSessionId) {
    supervisorStopped = await deleteScratchSupervisorSessionIfLive(
      activeSession.hostSessionId,
      runId,
      opts.executionHosts,
      db,
      async (tx) => {
        await lockScratchRunRows(tx, runId);
        await admit(tx);
      },
      opts.onIssued,
    );
  }

  const settleClaim =
    addressedStopClaim && !addressedStopClaim.alreadyStopped
      ? addressedStopClaim
      : legacyPreCreateAssignmentId
        ? {
            runId,
            assignmentId: legacyPreCreateAssignmentId,
            commands: [] as readonly string[],
          }
        : null;

  if (settleClaim) {
    if (
      await settleLiveIncarnationsOnStop({
        db,
        runId,
        settleClaim,
        initialHostSessionId: activeSession?.hostSessionId ?? null,
        opts,
      })
    ) {
      supervisorStopped = true;
    }
  }

  const { outcome, workspaceActive, abandonedBatches } =
    await commitScratchTerminalStopTx({
      db,
      runId,
      run,
      activeHostSessionId: activeSession?.hostSessionId ?? null,
      addressedStopClaim,
      hasAddressedStopRequested,
      now,
      opts,
      authorize,
      admit,
    });

  if (abandonedBatches.length > 0) {
    await cleanupAbandonedProvisionalObjects(db, abandonedBatches, {
      executionHosts: opts.executionHosts,
    });
  }

  if (!outcome.stopped) {
    log.info(
      {
        runId,
        dialogStatus: outcome.dialogStatus,
        runStatus: outcome.runStatus,
      },
      "scratch stop lost to a concurrent terminal transition",
    );

    return { runId, ...outcome, supervisorStopped, workspaceActive };
  }

  if (outcome.dialogStatus === "Abandoned" && run.localPackageId) {
    const packageRows = await db
      .select({ workingDir: localPackages.workingDir })
      .from(localPackages)
      .where(eq(localPackages.id, run.localPackageId));
    const localPackage = packageRows[0];

    if (!localPackage) {
      log.error(
        { runId, localPackageId: run.localPackageId },
        "local-package scratch stop could not resolve materialization root",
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
          "local-package scratch stop left materialization for a later retry",
        );
      }
    }
  }

  return {
    runId,
    ...outcome,
    supervisorStopped,
    workspaceActive,
  };
}
