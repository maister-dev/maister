import "server-only";

import type { Run } from "@/lib/db/schema";
import type { Db } from "@/lib/execution-host/db";
import type { StopWorkbenchRunResult } from "@/lib/workbench-lifecycle/types";
import type { AddressedStopClaim } from "@/lib/execution-host/workspace-stop";

import { and, asc, eq, inArray, isNotNull, isNull, sql } from "drizzle-orm";
import pino from "pino";

import { sharedRunById } from "@/lib/agent-conversations/shared-run";
import { authorizeCompanyRunUserAction } from "@/lib/agents/company-run-read-access";
import {
  finalizeAgentRun,
  prepareAgentRunFinalization,
  TERMINAL_CAS_SOURCE,
} from "@/lib/agents/finalization";
import { isCompanyFlowResource } from "@/lib/agents/operational-context";
import { settlePendingOperationalFailureInTx } from "@/lib/agents/operational-remote-launch";
import {
  assertAddressedStopBindingsQuiescent,
  assertAddressedStopExecutionQuiescent,
  assertAgentExecutionQuiescent,
  waitForAddressedStopQuiescence,
} from "@/lib/agents/execution-quiescence";
import {
  companyFlowCanAbandon,
  finalizeCompanyFlowRun,
} from "@/lib/run-results/company-flow-terminal";
import {
  cancelActiveAssignmentsForRun,
  ensureCompanyUserActor,
  systemCloseActiveAssignmentsForRun,
} from "@/lib/assignments/service";
import { runEventWakeBus } from "@/lib/execution-host/events/run-wake";
import {
  requireActiveSession,
  requireActiveUserById,
  requireGlobalRole,
} from "@/lib/authz";
import { getDb } from "@/lib/db/client";
import {
  executionAssignments,
  executionCommands,
  runs,
  scratchRuns,
  workspaces,
} from "@/lib/db/schema";
import { isMaisterError, MaisterError } from "@/lib/errors";
import { createExecutionHosts } from "@/lib/execution-host";
import { recoverProtectedCreateStops } from "@/lib/execution-host/stop-protected-create";
import { cascadeAbandonRunTreeAndStopSessions } from "@/lib/orchestrator/cascade";
import {
  CASCADE_NON_TERMINAL_RUN_STATUSES,
  getRunSubtreeIds,
} from "@/lib/queries/run";
import {
  addressedRunStopStates,
  claimAddressedRunStop,
  settleAddressedWorkloadStops,
} from "@/lib/execution-host/workspace-stop";
import { currentBudgetTermination } from "@/lib/runs/budget-termination";
import { isSettledRunStatus } from "@/lib/runs/run-status-sets";
import {
  markAbandoned,
  releaseHumanWorking,
} from "@/lib/runs/state-transitions";
import { promoteNextPending } from "@/lib/scheduler";
import {
  assertScratchRunVisibleForActor,
  unavailableScratchRun,
} from "@/lib/scratch-runs/visibility";
import { assertTaskLaunchUserAuthority } from "@/lib/tasks/launch-authority";
import { recordProjectRunStopped } from "@/lib/workbench-lifecycle/claims";
import { workbenchLifecycleDepsForUser } from "@/lib/workbench-lifecycle/deps";
import { stopWorkbenchRun } from "@/lib/workbench-lifecycle/stop";

const log = pino({ name: "run-stop", level: process.env.LOG_LEVEL ?? "info" });

async function authorizeAddressedStop(
  reader: Db,
  claim: Pick<AddressedStopClaim, "projectId" | "requestedBy" | "runId">,
): Promise<void> {
  if (claim.projectId) {
    await assertTaskLaunchUserAuthority(reader, claim.projectId, claim.requestedBy, ["recoverRun"]);
  } else {
    await authorizeCompanyStop(reader, claim.requestedBy, claim.runId);
  }
}

async function retireAddressedRunExecution(
  db: Db,
  claim: AddressedStopClaim,
): Promise<boolean> {
  const assertStopAuthorized = (reader: Db = db) => authorizeAddressedStop(reader, claim);
  await assertStopAuthorized();
  const hosts = createExecutionHosts({ db });
  let sessionDeleted = await settleAddressedWorkloadStops(db, claim, {
    createStop: { hosts, authorize: assertStopAuthorized },
  });
  const client = await hosts.forAssignment({ id: claim.assignmentId });

  for (const session of await client.sessionsForRun()) {
    if (session.status !== "live") continue;
    await assertStopAuthorized();
    await client.deleteSession(session.sessionId);
    sessionDeleted = true;
  }
  const identity = {
    id: claim.runId,
    executionAssignmentId: claim.assignmentId,
  };

  if (sessionDeleted)
    await waitForAddressedStopQuiescence(db, identity, hosts);
  else
    await assertAddressedStopExecutionQuiescent(db, identity, hosts);

  return sessionDeleted || claim.commands.length > 0;
}

async function retireAddressedChild(
  db: Db,
  child: Run,
  userId: string,
): Promise<void> {
  const [assignment] = child.executionAssignmentId
    ? await db
        .select()
        .from(executionAssignments)
        .where(eq(executionAssignments.id, child.executionAssignmentId))
    : [];

  if (assignment?.state === "active") {
    const claim = await claimAddressedRunStop(db, child.id, userId);

    if (!claim.alreadyStopped) await retireAddressedRunExecution(db, claim);

    return;
  }
  await assertAgentExecutionQuiescent(db, child);
  if (assignment) {
    const [uncertain] = await db
      .select({ id: executionCommands.id })
      .from(executionCommands)
      .where(
        and(
          eq(executionCommands.executionAssignmentId, assignment.id),
          eq(executionCommands.kind, "workspace.run"),
          sql`(${executionCommands.result}->>'quiescence' IS DISTINCT FROM 'proved'
          AND ${executionCommands.state} NOT IN ('failed', 'fenced'))`,
        ),
      )
      .limit(1);

    if (uncertain)
      throw new MaisterError(
        "CONFLICT",
        "An addressed child still needs workload retirement evidence",
        { details: { reason: "addressed_stop_pending", runId: child.id } },
      );
  }
}

async function stopAddressedFlowForUser(
  db: Db,
  userId: string,
  runId: string,
): Promise<StopWorkbenchRunResult> {
  const claim = await claimAddressedRunStop(db, runId, userId);

  if (claim.alreadyStopped)
    return { ok: true, runId, runStatus: "Review", supervisorStopped: false };
  await cascadeAbandonRunTreeAndStopSessions(
    runId,
    claim.taskId,
    "user_stopped",
    {
      db,
      logLabel: "[addressed-stop]",
      confirmAddressedChildRetirement: (child) =>
        retireAddressedChild(db, child, claim.requestedBy),
    },
  );
  const supervisorStopped = await retireAddressedRunExecution(db, claim);
  const identity = { id: runId, executionAssignmentId: claim.assignmentId };

  await db.transaction(async (tx) => {
    const [run] = await tx
      .select()
      .from(runs)
      .where(sharedRunById(runId))
      .for("no key update");

    if (
      !run ||
      !claim.projectId ||
      run.executionAssignmentId !== claim.assignmentId ||
      run.projectId !== claim.projectId
    )
      throw new MaisterError(
        "CONFLICT",
        "Addressed Stop lost its Run assignment",
        {
          details: { reason: "addressed_stop_owner_changed" },
        },
      );
    const [assignment] = await tx
      .select()
      .from(executionAssignments)
      .where(eq(executionAssignments.id, claim.assignmentId))
      .for("no key update");

    await assertTaskLaunchUserAuthority(
      tx,
      claim.projectId,
      claim.requestedBy,
      ["recoverRun"],
    );
    if (
      run.status === "Review" &&
      assignment?.state === "released" &&
      assignment.releasedReason === "stopped"
    )
      return;
    if (!assignment?.addressedStopRequestedAt || assignment.state !== "active")
      throw new MaisterError(
        "CONFLICT",
        "The addressed Stop is no longer active",
        {
          details: { reason: "addressed_stop_owner_changed" },
        },
      );
    const descendants = await getRunSubtreeIds(runId, tx);
    const [child] = descendants.length
      ? await tx
          .select({ id: runs.id })
          .from(runs)
          .where(
            and(
              isNull(runs.agentConversationId),
              inArray(runs.id, descendants),
              inArray(runs.status, CASCADE_NON_TERMINAL_RUN_STATUSES),
            ),
          )
          .limit(1)
      : [];

    if (child)
      throw new MaisterError(
        "CONFLICT",
        "An addressed child still needs retirement",
        { details: { reason: "addressed_stop_pending", runId: child.id } },
      );
    await assertAddressedStopBindingsQuiescent(tx, identity);
    await recordProjectRunStopped(tx, {
      runId,
      endedAt: new Date(),
      reason: "run stopped by operator",
      addressedOwner: { assignmentId: claim.assignmentId, status: run.status },
    });
  });
  try {
    await promoteNextPending({ db });
  } catch (error) {
    log.error(
      { runId, errorType: error instanceof Error ? error.name : typeof error },
      "scheduler admission after addressed Stop failed",
    );
  }

  return { ok: true, runId, runStatus: "Review", supervisorStopped };
}

/** Resume durable operator Stops after the normal command worker has obtained proof. */
async function pendingAddressedStops(
  db: Db,
  kinds: Array<"flow" | "agent" | "scratch">,
  limit: number,
  opts: { requireRequestedBy?: boolean } = {},
) {
  return db
    .select({
      runId: runs.id,
      userId: executionAssignments.addressedStopRequestedBy,
      runKind: runs.runKind,
    })
    .from(executionAssignments)
    .innerJoin(
      runs,
      and(
        eq(runs.id, executionAssignments.runId),
        eq(runs.executionAssignmentId, executionAssignments.id),
      ),
    )
    .where(
      and(
        eq(executionAssignments.state, "active"),
        isNotNull(executionAssignments.addressedStopRequestedAt),
        ...(opts.requireRequestedBy
          ? [isNotNull(executionAssignments.addressedStopRequestedBy)]
          : []),
        isNull(runs.agentConversationId),
        inArray(runs.runKind, kinds),
        inArray(runs.status, addressedRunStopStates),
        sql`NOT EXISTS (
          WITH RECURSIVE ancestors AS (
            SELECT id,parent_run_id,execution_assignment_id FROM runs WHERE id=${runs.parentRunId}
            UNION
            SELECT parent.id,parent.parent_run_id,parent.execution_assignment_id
            FROM runs parent JOIN ancestors child ON parent.id=child.parent_run_id
          )
          SELECT 1 FROM ancestors
          JOIN execution_assignments owner ON owner.id=ancestors.execution_assignment_id
          WHERE owner.state='active' AND owner.addressed_stop_requested_at IS NOT NULL
        )`,
        sql`NOT EXISTS (SELECT 1 FROM ${executionCommands} command
      WHERE command.execution_assignment_id = ${executionAssignments.id}
      AND ((command.kind = 'workspace.cancel' AND command.state <> 'succeeded')
        OR (command.kind IN ('session.create', 'workspace.prepare', 'workspace.materialize', 'workspace.integrity.capture', 'workspace.integrity.advance', 'workspace.checkpoint', 'workspace.restore',
            'runtime_object.reserve', 'runtime_object.upload')
          AND (command.state IN ('queued', 'delivering', 'accepted')
            OR command.transport_state IN ('unknown', 'reconciliation_required')))))`,
      ),
    )
    .orderBy(
      asc(executionAssignments.addressedStopRequestedAt),
      asc(executionAssignments.id),
    )
    .limit(limit);
}

const RECOVER_ADDRESSED_FLOW_STOP_BATCH_LIMIT = 16;

export async function recoverAddressedFlowStop(db: Db): Promise<void> {
  await recoverProtectedCreateStops(db, "flow", authorizeAddressedStop, log);
  const readyRows = await pendingAddressedStops(
    db,
    ["flow"],
    RECOVER_ADDRESSED_FLOW_STOP_BATCH_LIMIT,
    { requireRequestedBy: true },
  );

  if (readyRows.length === 0) return;

  for (const ready of readyRows) {
    if (!ready.userId) continue;
    try {
      await stopProjectRunForUser(db, ready.userId, ready.runId);
    } catch (error) {
      log.warn(
        {
          runId: ready.runId,
          runKind: ready.runKind,
          code: isMaisterError(error) ? error.code : "CRASH",
          reason:
            isMaisterError(error) && typeof error.details?.reason === "string"
              ? error.details.reason
              : undefined,
        },
        "addressed flow stop recovery deferred",
      );
    }
  }
}

/** Resume a bounded batch of durable addressed agent Stops once in-flight commands prove quiescence. */
export async function recoverAddressedAgentStop(db: Db): Promise<void> {
  await recoverProtectedCreateStops(db, "agent", authorizeAddressedStop, log);
  const readyRows = await pendingAddressedStops(
    db,
    ["agent"],
    RECOVER_ADDRESSED_FLOW_STOP_BATCH_LIMIT,
    { requireRequestedBy: true },
  );
  if (readyRows.length === 0) return;

  for (const ready of readyRows) {
    if (!ready.userId) continue;
    try {
      await stopProjectRunForUser(db, ready.userId, ready.runId);
    } catch (error) {
      log.warn(
        {
          runId: ready.runId,
          runKind: ready.runKind,
          code: isMaisterError(error) ? error.code : "CRASH",
          reason:
            isMaisterError(error) && typeof error.details?.reason === "string"
              ? error.details.reason
              : undefined,
        },
        "addressed agent stop recovery deferred",
      );
    }
  }
}

const RECOVER_ADDRESSED_SCRATCH_STOP_BATCH_LIMIT = 16;

/** Resume a bounded batch of durable addressed Scratch Stops once in-flight commands prove quiescence. */
export async function recoverAddressedScratchStop(db: Db): Promise<void> {
  const readyRows = await pendingAddressedStops(
    db,
    ["scratch"],
    RECOVER_ADDRESSED_SCRATCH_STOP_BATCH_LIMIT,
  );

  if (readyRows.length === 0) return;

  const { stopCommittedAddressedScratchStop } =
    await import("@/lib/scratch-runs/service");

  for (const ready of readyRows) {
    try {
      await stopCommittedAddressedScratchStop(ready.runId, {
        db,
        requestedBy: ready.userId ?? undefined,
        settleTimeoutMs: 5_000,
      });
    } catch (error) {
      log.warn(
        {
          runId: ready.runId,
          code: isMaisterError(error) ? error.code : "CRASH",
          reason:
            isMaisterError(error) && typeof error.details?.reason === "string"
              ? error.details.reason
              : undefined,
        },
        "addressed scratch stop recovery deferred",
      );
    }
  }
}

async function authorizeCompanyStop(
  db: Db,
  userId: string,
  runId: string,
): Promise<Run & { companyId: string }> {
  try {
    return await db.transaction(async (tx) => {
      const [run] = await tx
        .select()
        .from(runs)
        .where(sharedRunById(runId))
        .for("update");

      if (!run || run.companyId === null) throw unavailableScratchRun();
      await authorizeCompanyRunUserAction(
        tx,
        userId,
        runId,
        "assignments:cancel",
      );
      if (
        run.status !== "Abandoned" &&
        !(isCompanyFlowResource(run)
          ? companyFlowCanAbandon(run.status)
          : TERMINAL_CAS_SOURCE.Abandoned.includes(run.status))
      )
        throw new MaisterError(
          "CONFLICT",
          "The company Run is not in a cancellable state",
          {
            details: { reason: "company_run_not_cancellable" },
          },
        );

      return { ...run, companyId: run.companyId };
    });
  } catch (error) {
    if (isMaisterError(error) && error.details?.reason === "run_unavailable")
      throw unavailableScratchRun();
    throw error;
  }
}

/** Retain current authorized cancellation before any host effects. */
export async function claimCompanyStop(
  db: Db,
  userId: string,
  runId: string,
): Promise<Run & { companyId: string }> {
  return db.transaction(async (tx) => {
    const run = await authorizeCompanyStop(tx, userId, runId);

    if (run.status === "Abandoned") return run;
    if (await currentBudgetTermination(tx, run))
      throw new MaisterError(
        "CONFLICT",
        "A budget termination already owns this company Run; reconcile its retained stop before requesting another cancellation",
        { details: { reason: "budget_termination_pending" } },
      );
    if (run.companyCancellationIntent) {
      if (run.companyCancellationIntent.userId !== userId)
        throw new MaisterError(
          "CONFLICT",
          "Company Run cancellation is owned by another operator; reconcile the retained stop intent",
          { details: { reason: "company_stop_owned" } },
        );

      return run;
    }
    const [claimed] = await tx
      .update(runs)
      .set({
        companyCancellationIntent: {
          version: 1,
          userId,
          requestedAt: new Date().toISOString(),
          assignmentId: run.executionAssignmentId,
          driverToken: run.flowDriverToken,
        },
      })
      .where(sharedRunById(runId))
      .returning();

    log.info(
      {
        runId,
        companyId: run.companyId,
        userId,
        assignmentId: run.executionAssignmentId,
      },
      "company cancellation intent retained before session teardown",
    );

    return { ...claimed, companyId: run.companyId };
  });
}

/** Owner dispatch reuses the operational cancellation and project lifecycle owners. */
export async function stopRun(runId: string): Promise<StopWorkbenchRunResult> {
  return stopRunForUser((await requireActiveSession()).id, runId);
}

/** The same stop for a principal a token or caller has already authenticated. */
export async function stopRunForUser(
  userId: string,
  runId: string,
): Promise<StopWorkbenchRunResult> {
  const user = await requireActiveUserById(userId);

  return stopProjectRunForUser(getDb(), user.id, runId);
}

async function stopProjectRunForUser(
  db: Db,
  userId: string,
  runId: string,
): Promise<StopWorkbenchRunResult> {
  const [owner] = await db
    .select({
      companyId: runs.companyId,
      runKind: runs.runKind,
      agentKind: runs.agentKind,
      status: runs.status,
      workspaceOwnership: workspaces.ownershipKind,
    })
    .from(runs)
    .leftJoin(
      workspaces,
      and(eq(workspaces.runId, runs.id), isNull(workspaces.removedAt)),
    )
    .where(sharedRunById(runId));

  if (!owner) throw unavailableScratchRun();
  if (
    owner.companyId === null &&
    owner.runKind === "flow" &&
    owner.workspaceOwnership === "host_owned"
  )
    return stopAddressedFlowForUser(db, userId, runId);
  if (
    owner.companyId === null &&
    owner.workspaceOwnership === "host_owned" &&
    (owner.runKind === "scratch" ||
      (owner.runKind === "agent" &&
        (owner.agentKind === "code_delivery" ||
          owner.agentKind === "operational")))
  ) {
    if (owner.runKind === "scratch") {
      await assertScratchRunVisibleForActor(db, runId, userId);
      const { stopScratchWorkbench } =
        await import("@/lib/scratch-runs/service");
      const result = await stopScratchWorkbench(runId, {
        db,
        requestedBy: userId,
      });

      if (result.runStatus !== "Review" && result.runStatus !== "Abandoned")
        throw stopSlotConflict(result.runStatus);

      return {
        ok: true,
        runId,
        runStatus: result.runStatus,
        supervisorStopped: result.supervisorStopped,
      };
    }
    if (
      owner.runKind === "agent" &&
      owner.agentKind === "operational" &&
      owner.status === "NeedsInputIdle"
    ) {
      const [parkedRow] = await db
        .select({ projectId: runs.projectId })
        .from(runs)
        .where(sharedRunById(runId));
      if (!parkedRow?.projectId) throw stopSlotConflict(owner.status);
      await assertTaskLaunchUserAuthority(db, parkedRow.projectId, userId, [
        "recoverRun",
      ]);
      const finalized = await finalizeAgentRun(runId, "Abandoned", {
        db,
        reason: "operator",
        closeOpenHitl: true,
        projectOperatorUserId: userId,
        closeAssignments: { kind: "system", reason: "operator stop" },
      });
      if (!finalized.finalized) {
        const [current] = await db
          .select({ status: runs.status })
          .from(runs)
          .where(sharedRunById(runId));
        if (current?.status !== "Abandoned")
          throw stopSlotConflict(current?.status ?? owner.status);
      }
      return { ok: true, runId, runStatus: "Abandoned", supervisorStopped: false };
    }
    const claim = await claimAddressedRunStop(db, runId, userId);

    if (claim.alreadyStopped)
      return {
        ok: true,
        runId,
        runStatus: "Abandoned",
        supervisorStopped: false,
      };
    const supervisorStopped = await retireAddressedRunExecution(db, claim);
    const pendingSettled = await db.transaction(async (tx) => {
      const [current] = await tx
        .select({
          assignmentId: runs.executionAssignmentId,
          status: runs.status,
        })
        .from(runs)
        .where(sharedRunById(runId))
        .for("no key update");

      if (current?.status === "Abandoned") return "already_abandoned" as const;
      if (current?.assignmentId !== claim.assignmentId)
        throw stopSlotConflict(current?.status ?? owner.status);
      if (current.status !== "Pending") return "finalize" as const;
      if (!claim.projectId) throw stopSlotConflict(current.status);
      await assertTaskLaunchUserAuthority(
        tx,
        claim.projectId,
        claim.requestedBy,
        ["recoverRun"],
      );
      await assertAddressedStopBindingsQuiescent(tx, {
        id: runId,
        executionAssignmentId: claim.assignmentId,
      });
      if (owner.agentKind === "operational") {
        await settlePendingOperationalFailureInTx(tx, {
          runId,
          status: "Abandoned",
          reason: "stopped",
          cause: "operational_cancelled",
          domainEventSource: "operator",
          closeAssignments: false,
        });
      } else {
        await markAbandoned(runId, {
          db: tx,
          cause: { code: null, reason: "operator", source: "workbench" },
          assignmentReleaseReason: "stopped",
        });
      }
      await systemCloseActiveAssignmentsForRun({
        db: tx,
        runId,
        reason: "operator stop",
      });

      return "abandoned_pending" as const;
    });

    if (pendingSettled === "abandoned_pending") {
      runEventWakeBus.wake(runId);
      runEventWakeBus.wakeLaunchSource();
      try {
        await promoteNextPending({ db, pool: "agent" });
      } catch (error) {
        log.error(
          {
            runId,
            errorType: error instanceof Error ? error.name : typeof error,
          },
          "scheduler admission after addressed agent Stop failed",
        );
      }

      return { ok: true, runId, runStatus: "Abandoned", supervisorStopped };
    }
    if (pendingSettled === "finalize") {
      const finalization = await prepareAgentRunFinalization(
        runId,
        "Abandoned",
        {
          db,
          reason: "operator",
          closeOpenHitl: true,
          assignmentReleaseReason: "stopped",
          closeAssignments: { kind: "system", reason: "operator stop" },
        },
      );
      const outcome = await db.transaction(async (tx) => {
        const [current] = await tx
          .select({
            assignmentId: runs.executionAssignmentId,
            status: runs.status,
          })
          .from(runs)
          .where(sharedRunById(runId))
          .for("no key update");

        if (current?.status === "Abandoned") return null;
        if (current?.assignmentId !== claim.assignmentId)
          throw stopSlotConflict(current?.status ?? owner.status);
        if (!claim.projectId) throw stopSlotConflict(current.status);
        await assertTaskLaunchUserAuthority(
          tx,
          claim.projectId,
          claim.requestedBy,
          ["recoverRun"],
        );
        return finalization.apply(tx);
      });

      if (outcome) {
        await finalization.afterCommit(outcome);
        if (!outcome.finalized || outcome.status !== "Abandoned") {
          const [current] = await db
            .select({ status: runs.status })
            .from(runs)
            .where(sharedRunById(runId));

          if (current?.status !== "Abandoned")
            throw stopSlotConflict(current?.status ?? owner.status);
        }
      }
    }

    return { ok: true, runId, runStatus: "Abandoned", supervisorStopped };
  }
  if (owner.companyId === null)
    return stopWorkbenchRun(runId, {
      deps: workbenchLifecycleDepsForUser(userId),
    });

  return stopCompanyRunForUser(
    db,
    userId,
    runId,
    owner.workspaceOwnership === "host_owned",
    owner.status,
  );
}

async function stopCompanyRunForUser(
  db: Db,
  userId: string,
  runId: string,
  hasHostOwnedWorkspace = false,
  ownerStatus?: Run["status"],
): Promise<StopWorkbenchRunResult> {
  if (hasHostOwnedWorkspace && ownerStatus !== "NeedsInputIdle") {
    const claim = await claimAddressedRunStop(db, runId, userId);
    if (claim.alreadyStopped) {
      return {
        ok: true,
        runId,
        runStatus: "Abandoned",
        supervisorStopped: false,
      };
    }
    const supervisorStopped = await retireAddressedRunExecution(db, claim);
    const pendingOutcome = await db.transaction(async (tx) => {
      const [current] = await tx
        .select({
          status: runs.status,
          runKind: runs.runKind,
          agentKind: runs.agentKind,
          companyId: runs.companyId,
          executionAssignmentId: runs.executionAssignmentId,
        })
        .from(runs)
        .where(sharedRunById(runId))
        .for("no key update");
      if (!current) throw unavailableScratchRun();
      if (current.status === "Abandoned") return "already_abandoned" as const;
      if (current.status !== "Pending") return "continue" as const;
      await authorizeCompanyStop(tx, userId, runId);
      await assertAddressedStopBindingsQuiescent(tx, {
        id: runId,
        executionAssignmentId: claim.assignmentId,
      });
      await settlePendingOperationalFailureInTx(tx, {
        runId,
        status: "Abandoned",
        reason: "stopped",
        cause: "operational_cancelled",
        domainEventSource: "operator",
        closeAssignments: false,
      });
      if (current.companyId) {
        const actor = await ensureCompanyUserActor({
          db: tx,
          companyId: current.companyId,
          userId,
        });
        await cancelActiveAssignmentsForRun({
          db: tx,
          runId,
          actorId: actor.id,
          eventKind: "cancelled",
          reason: "Company Run stopped by operator",
        });
      } else {
        await systemCloseActiveAssignmentsForRun({
          db: tx,
          runId,
          reason: "operator stop",
        });
      }
      return "abandoned_pending" as const;
    });
    if (
      pendingOutcome === "already_abandoned" ||
      pendingOutcome === "abandoned_pending"
    ) {
      if (pendingOutcome === "abandoned_pending") {
        runEventWakeBus.wake(runId);
        runEventWakeBus.wakeLaunchSource();
        try {
          await promoteNextPending({ db, pool: "agent" });
          await promoteNextPending({ db, pool: "flow" });
        } catch (error) {
          log.error(
            {
              runId,
              errorType: error instanceof Error ? error.name : typeof error,
            },
            "scheduler admission after addressed company Stop failed",
          );
        }
      }
      return {
        ok: true,
        runId,
        runStatus: "Abandoned",
        supervisorStopped,
      };
    }
  }
  const run = await claimCompanyStop(db, userId, runId);

  if (run.status === "Abandoned")
    return {
      ok: true,
      runId,
      runStatus: "Abandoned",
      supervisorStopped: false,
    };
  let supervisorStopped = false;

  if (run.executionAssignmentId) {
    const client = await createExecutionHosts({ db }).forAssignment({
      id: run.executionAssignmentId,
    });

    for (const session of await client.sessionsForRun()) {
      if (session.status !== "live") continue;
      await authorizeCompanyStop(db, userId, runId);
      await client.deleteSession(session.sessionId);
      supervisorStopped = true;
    }
  }
  let finalized: boolean;

  if (isCompanyFlowResource(run)) {
    try {
      finalized = await finalizeCompanyFlowRun({
        db,
        rootDb: db,
        runId,
        requested: "Abandoned",
        userId,
        errorCode: null,
        reason: "operator",
        driverToken: run.flowDriverToken ?? undefined,
      });
    } catch (error) {
      if (
        !isMaisterError(error) ||
        error.code !== "EXECUTOR_UNAVAILABLE" ||
        error.details?.reason !== "agent_execution_quiescence_unproven"
      )
        throw error;

      // A concurrent stop can finalize and release the assignment while this
      // request is proving quiescence against its earlier snapshot.
      const current = await authorizeCompanyStop(db, userId, runId);

      if (
        current.status !== "Abandoned" ||
        current.companyCancellationIntent?.userId !== userId
      )
        throw error;

      return { ok: true, runId, runStatus: "Abandoned", supervisorStopped };
    }
  } else {
    const actor = await ensureCompanyUserActor({
      db,
      companyId: run.companyId,
      userId,
    });
    const prepared = await prepareAgentRunFinalization(runId, "Abandoned", {
      db,
      reason: "operator",
      closeOpenHitl: true,
      closeAssignments: {
        kind: "user",
        actorId: actor.id,
        eventKind: "cancelled",
        reason: "Company Run stopped by operator",
      },
    });
    const result = await db.transaction(async (tx) => {
      await authorizeCompanyStop(tx, userId, runId);

      return prepared.apply(tx);
    });

    await prepared.afterCommit(result);
    finalized = result.finalized;
  }
  if (!finalized) {
    const current = await authorizeCompanyStop(db, userId, runId);

    if (current.status !== "Abandoned")
      throw new MaisterError(
        "CONFLICT",
        "Company Run cancellation has not confirmed abandonment",
        {
          details: { reason: "agent_stop_finalization_pending" },
        },
      );
  }
  log.info(
    {
      runId,
      companyId: run.companyId,
      userId,
      supervisorStopped,
      finalized,
    },
    "company Run stopped through native finalization",
  );

  return { ok: true, runId, runStatus: "Abandoned", supervisorStopped };
}

const ADMIN_STOPPABLE_SLOT_STATUSES = new Set([
  "Pending",
  "Running",
  "NeedsInput",
  "NeedsInputIdle",
  "HumanWorking",
]);

export type AdminOperationalStopResult = {
  ok: true;
  runId: string;
  runStatus: "Review" | "Abandoned";
  supervisorStopped: boolean;
};

function stopSlotConflict(runStatus: Run["status"]): MaisterError {
  if (isSettledRunStatus(runStatus))
    return new MaisterError("CONFLICT", "Run settled before stop could apply", {
      details: { reason: "slot_already_settled", runStatus },
    });

  return new MaisterError(
    "CONFLICT",
    "Execution slot can no longer be stopped",
    {
      details: { reason: "slot_not_stoppable", status: runStatus },
    },
  );
}

async function stopActiveScratchSlot(
  db: Db,
  runId: string,
  internalGate: {
    allowAdminPrivateScratchOperationalStop: true;
    requestedBy: string;
  },
): Promise<{ runStatus: "Review" | "Abandoned"; supervisorStopped: boolean }> {
  if (!internalGate.allowAdminPrivateScratchOperationalStop) {
    throw unavailableScratchRun();
  }

  const { stopScratchSlotAsAdmin } = await import("@/lib/scratch-runs/service");
  const res = await stopScratchSlotAsAdmin(runId, db, internalGate.requestedBy);

  if (!res.stopped) throw stopSlotConflict(res.runStatus);
  if (res.runStatus !== "Review" && res.runStatus !== "Abandoned")
    throw new MaisterError(
      "CRASH",
      "Scratch stop returned an unexpected state",
      {
        details: { runId, runStatus: res.runStatus },
      },
    );

  return {
    runStatus: res.runStatus,
    supervisorStopped: res.supervisorStopped,
  };
}

async function stopLiveHostSessionsForSlot(
  db: Db,
  runId: string,
  executionAssignmentId: string | null,
): Promise<boolean> {
  if (!executionAssignmentId) return false;
  const client = await createExecutionHosts({ db }).forAssignment({
    id: executionAssignmentId,
  });
  let stopped = false;

  for (const session of await client.sessionsForRun()) {
    if (session.status !== "live") continue;
    await client.deleteSession(session.sessionId);
    stopped = true;
  }

  return stopped;
}

/**
 * Operational slot stop for global admins (`VIS-11`).
 * Never returns private content (title, prompt, diff, branch) and always
 * honors concurrency-cap release via `promoteNextPending`.
 */
export async function stopOperationalSlotAsAdmin(
  runId: string,
  opts: { db?: Db } = {},
): Promise<AdminOperationalStopResult> {
  const adminUser = await requireGlobalRole("admin");
  const db: Db = opts.db ?? getDb();

  const [run] = await db
    .select({
      id: runs.id,
      projectId: runs.projectId,
      companyId: runs.companyId,
      runKind: runs.runKind,
      agentKind: runs.agentKind,
      status: runs.status,
      executionAssignmentId: runs.executionAssignmentId,
      workspaceOwnership: workspaces.ownershipKind,
    })
    .from(runs)
    .leftJoin(
      workspaces,
      and(eq(workspaces.runId, runs.id), isNull(workspaces.removedAt)),
    )
    .where(sharedRunById(runId));

  if (
    !run ||
    run.runKind === "librarian" ||
    run.runKind === "space_librarian"
  ) {
    throw unavailableScratchRun();
  }

  if (!ADMIN_STOPPABLE_SLOT_STATUSES.has(run.status))
    throw stopSlotConflict(run.status);

  let scratchVisibility: string | null = null;
  let hasScratchRow = false;

  if (run.runKind === "scratch") {
    const [scratchRow] = await db
      .select({ visibility: scratchRuns.visibility })
      .from(scratchRuns)
      .where(eq(scratchRuns.runId, runId));

    hasScratchRow = scratchRow !== undefined;
    scratchVisibility = scratchRow?.visibility ?? null;
  }

  let runStatus: "Review" | "Abandoned";
  let supervisorStopped = false;
  const poolToPromote = run.runKind === "agent" ? "agent" : "flow";

  if (run.companyId !== null) {
    const stopped = await stopCompanyRunForUser(db, adminUser.id, runId);

    runStatus = stopped.runStatus;
    supervisorStopped = stopped.supervisorStopped;
  } else if (run.runKind === "scratch") {
    if (hasScratchRow) {
      const stopped = await stopActiveScratchSlot(db, runId, {
        allowAdminPrivateScratchOperationalStop: true,
        requestedBy: adminUser.id,
      });

      runStatus = stopped.runStatus;
      supervisorStopped = stopped.supervisorStopped;
    } else {
      supervisorStopped =
        run.status === "Pending"
          ? false
          : await stopLiveHostSessionsForSlot(
              db,
              runId,
              run.executionAssignmentId,
            );
      await db.transaction(async (tx) => {
        await markAbandoned(runId, {
          db: tx,
          cause: { code: null, reason: "operator", source: "workbench" },
        });
        await systemCloseActiveAssignmentsForRun({
          db: tx,
          runId,
          reason: "admin operational stop",
        });
      });
      runStatus = "Abandoned";
    }
  } else if (
    run.runKind === "agent" &&
    (run.agentKind === "code_delivery" || run.agentKind === "operational") &&
    run.workspaceOwnership === "host_owned"
  ) {
    const stopped = await stopProjectRunForUser(db, adminUser.id, runId);

    supervisorStopped = stopped.supervisorStopped;
    runStatus = stopped.runStatus;
  } else if (run.runKind === "agent") {
    supervisorStopped =
      run.status === "Pending"
        ? false
        : await stopLiveHostSessionsForSlot(
            db,
            runId,
            run.executionAssignmentId,
          );

    if (run.status === "Pending") {
      await db.transaction(async (tx) => {
        await markAbandoned(runId, {
          db: tx,
          cause: { code: null, reason: "operator", source: "workbench" },
        });
        await systemCloseActiveAssignmentsForRun({
          db: tx,
          runId,
          reason: "admin operational stop",
        });
      });
    } else {
      const res = await prepareAgentRunFinalization(runId, "Abandoned", {
        db,
        reason: "operator",
        closeOpenHitl: true,
        closeAssignments: {
          kind: "system",
          reason: "admin operational stop",
        },
      });
      const txRes = await db.transaction(async (tx) => res.apply(tx));

      await res.afterCommit(txRes);
    }
    runStatus = "Abandoned";
  } else if (run.workspaceOwnership === "host_owned") {
    const res = await stopAddressedFlowForUser(db, adminUser.id, runId);

    runStatus = res.runStatus;
    supervisorStopped = res.supervisorStopped;
  } else if (run.status === "Pending" || run.status === "HumanWorking") {
    if (run.status === "HumanWorking") {
      await releaseHumanWorking(runId, { db });
    }
    await db.transaction(async (tx) => {
      await markAbandoned(runId, {
        db: tx,
        cause: { code: null, reason: "operator", source: "workbench" },
      });
      await systemCloseActiveAssignmentsForRun({
        db: tx,
        runId,
        reason: "admin operational stop",
      });
    });
    runStatus = "Abandoned";
  } else {
    supervisorStopped = await stopLiveHostSessionsForSlot(
      db,
      runId,
      run.executionAssignmentId,
    );
    await db.transaction(async (tx) => {
      await recordProjectRunStopped(tx, {
        runId,
        endedAt: new Date(),
        reason: "admin operational stop",
      });
    });
    runStatus = "Review";
  }

  try {
    await promoteNextPending({ db, pool: poolToPromote });
  } catch (err) {
    log.error(
      {
        runId,
        pool: poolToPromote,
        err: err instanceof Error ? err.message : String(err),
      },
      "promoteNextPending after admin.operational_stop failed",
    );
  }

  log.info(
    {
      adminUserId: adminUser.id,
      runId,
      projectId: run.projectId,
      runKind: run.runKind,
      visibility: scratchVisibility,
      nextStatus: runStatus,
      supervisorStopped,
    },
    "admin.operational_stop",
  );

  return {
    ok: true,
    runId,
    runStatus,
    supervisorStopped,
  };
}
