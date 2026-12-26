import "server-only";

import type { NodePgDatabase } from "drizzle-orm/node-postgres";
import type { PoolCapFence } from "@/lib/scheduler/capacity";
import type { TasklessAgentFlowCarrierAdmission } from "@/lib/agents/carrier-launch-authority";
import type { AcceptedTaskLaunchExecution } from "@/lib/tasks/launch-execution";
import type {
  LaunchFlowResult,
  LaunchRunContext,
  LaunchRunInput,
  RunnerResolutionWarningRecord,
  RunsDb,
} from "./types";

import { randomUUID } from "node:crypto";

import pino from "pino";

import { isAutomaticTaskLaunchDrain } from "@/lib/tasks/launch-capacity";
import {
  pgErrorOf,
  queryErrorDiagnostics,
  redactQueryError,
} from "@/lib/db/pg-error";
import {
  assertPreparedTasklessAgentFlowCarrierAdmission,
  assertTasklessAgentFlowCarrierAdmission,
  assertTasklessAgentFlowCarrierInput,
} from "@/lib/agents/carrier-launch-authority";
import { assertAcceptedTaskLaunchExecution } from "@/lib/tasks/launch-execution";
import {
  applyPackageVersionChoices,
  revertPackageVersionChoices,
} from "@/lib/local-packages/versions";
import { getDb } from "@/lib/db/client";
import { startAllocatedRun } from "@/lib/scheduler/start-allocated-run";
import { MaisterError } from "@/lib/errors";
import { runFlow } from "@/lib/flows/runner";
import {
  launchProgress,
  type LaunchProgressEvent,
} from "@/lib/runs/launch-progress";
import { assertUpgradeMaintenanceAllows } from "@/lib/maintenance/upgrade-fence";

import {
  appendRunnerResolutionWarningEvents,
  resolvePostAdoptFlowPlan,
  resolvePreAdoptFlowLaunch,
} from "./flow-launch-resolve";
import {
  buildFrozenCapabilitySet,
  compensateLocalFlowWorktree,
  createLocalFlowWorktree,
  materializeFlowWorkspaceAndCaptureInputs,
  resolveBranchAndAllocateAttempt,
} from "./flow-launch-workspace";
import { persistFlowLaunchInTx } from "./flow-launch-persist";

const log = pino({
  name: "service-runs",
  level: process.env.LOG_LEVEL ?? "info",
});

async function* executeFlowLaunch(
  input: LaunchRunInput,
  ctx: LaunchRunContext,
  db: RunsDb | undefined,
  opts: { signal?: AbortSignal },
  accepted: AcceptedTaskLaunchExecution | null,
  carrier: TasklessAgentFlowCarrierAdmission | null = null,
): AsyncGenerator<LaunchProgressEvent, LaunchFlowResult, void> {
  // D9 step 2: refuse before any worktree, run row or session exists, so a
  // fenced installation adds nothing to the sources the importer inventories.
  assertUpgradeMaintenanceAllows("run_admission");
  const activeDb = db ?? getDb();

  const preResult = await resolvePreAdoptFlowLaunch({
    db: activeDb,
    input,
    ctx,
    accepted,
    carrier,
  });

  if (preResult.kind === "early_receipt") return preResult.receipt;

  const { project, task, agentId, scheduledReservation, hostPreparesWorkspace } =
    preResult;

  const { reverts: adoptReverts, tryOncePins } =
    await applyPackageVersionChoices({
      projectId: project.id,
      projectSlug: project.slug,
      workspaceRoot: project.repoPath,
      choices: input.packageVersions,
      db: activeDb,
      signal: opts.signal,
    });

  const runId =
    accepted?.claim.identity.runId ??
    carrier?.scope.reservedRunId ??
    input.agentTriggerReservation?.runId ??
    input.specialistAssignment?.source?.runId ??
    scheduledReservation?.runId ??
    randomUUID();
  let adoptedRunId: string | null = null;
  let createdWorktreePath: string | null = null;
  let runnerResolutionWarnings: RunnerResolutionWarningRecord[] = [];

  try {
    const plan = await resolvePostAdoptFlowPlan({
      db: activeDb,
      runId,
      input,
      accepted,
      carrier,
      pre: preResult,
      hadAdoptReverts: adoptReverts.length > 0,
      tryOncePins,
    });

    runnerResolutionWarnings = plan.runnerResolutionWarnings;

    const targeting = await resolveBranchAndAllocateAttempt({
      db: activeDb,
      runId,
      input,
      project,
      task,
      taskAdmissionBaseCommit: preResult.taskAdmission.baseCommit,
      accepted,
      carrier,
      hostPreparesWorkspace,
      placementTransport: plan.placementTransport,
    });
    const {
      worktreePath,
      base,
      target,
      baseCommit,
      deliveryPolicy,
      promotionMode,
      keyedCarrier,
      newAttempt,
      branch,
    } = targeting;

    log.info(
      {
        taskId: task.id,
        runId,
        createdByUserId: ctx.actorUserId,
        runnerId: plan.runnerResolution.runnerId,
        runnerResolutionTier: plan.runnerResolution.runnerResolutionTier,
        capabilityAgent: plan.capabilityAgent,
        branch,
        worktreePath,
      },
      "POST /api/runs preconditions ok",
    );
    log.debug(
      { runId, base, target, baseCommit, promotionMode, deliveryPolicy },
      "POST /api/runs branch targeting resolved",
    );

    // Every precondition has passed; the route turns this first yield into the
    // signal to start streaming (a throw above here is still a JSON error).
    yield launchProgress("precondition");

    await ctx.assertLaunchOwnership?.(activeDb);

    if (!hostPreparesWorkspace) {
      await createLocalFlowWorktree({
        runId,
        project,
        task,
        flow: plan.flow,
        revision: plan.revision,
        branch,
        baseCommit,
        worktreePath,
        accepted,
        keyedCarrier,
      });
      yield launchProgress("worktree_created");
      createdWorktreePath = worktreePath;
    }

    // The worktree now exists; this nested try compensates it (removeWorktree) on any
    // failure through the run-insert. The pin is compensated by the outer catch.
    try {
      const resolvedCapabilitySet = await buildFrozenCapabilitySet({
        db: activeDb,
        runId,
        project,
        flow: plan.flow,
        revision: plan.revision,
        manifest: plan.manifest,
        input,
        accepted,
      });

      opts.signal?.throwIfAborted();
      if (!hostPreparesWorkspace)
        yield launchProgress("materializing", plan.capabilityAgent);

      const materialized = await materializeFlowWorkspaceAndCaptureInputs({
        db: activeDb,
        runId,
        project,
        input,
        ctx,
        agentId,
        plan,
        resolvedCapabilitySet,
        worktreePath,
        base,
        hostPreparesWorkspace,
        accepted,
      });

      const persisted = await persistFlowLaunchInTx({
        db: activeDb,
        runId,
        input,
        ctx,
        accepted,
        carrier,
        pre: preResult,
        plan,
        resolvedCapabilitySet,
        materialized,
        branch,
        base,
        baseCommit,
        target,
        deliveryPolicy,
        promotionMode,
        worktreePath,
        keyedCarrier,
        newAttempt,
      });

      adoptedRunId = persisted.adoptedRunId;
    } catch (err) {
      // The event owns the checkout across retries, including an uncertain commit.
      if (accepted || hostPreparesWorkspace || keyedCarrier)
        throw redactQueryError(err);
      log.warn(
        { runId, ...queryErrorDiagnostics(err) },
        "launch setup failed after addWorktree — removing worktree",
      );
      await compensateLocalFlowWorktree({
        projectRepoPath: project.repoPath,
        worktreePath,
        logMessage:
          "compensating removeWorktree failed (manual cleanup may be required)",
      });
      if (pgErrorOf(err)?.constraint === "task_launch_shared_reservation")
        throw new MaisterError(
          "CONFLICT",
          "This task already has an active launch",
          { details: { reason: "launch_already_reserved" } },
        );
      throw redactQueryError(err);
    }
  } catch (err) {
    // Outer (ADR-107): any failure after the adopt re-pins the advanced
    // attachment(s), so a failed launch never leaves the shared project pin moved.
    await revertPackageVersionChoices(adoptReverts, {
      projectId: project.id,
      projectSlug: project.slug,
      workspaceRoot: project.repoPath,
      db: activeDb,
    });
    throw err;
  }

  // ADR-150: this attempt lost the batch-item claim and adopted the winner's run.
  if (adoptedRunId) {
    await compensateLocalFlowWorktree({
      projectRepoPath: project.repoPath,
      worktreePath: createdWorktreePath,
      logMessage:
        "adopt-path compensating removeWorktree failed (manual cleanup may be required)",
    });

    return { runId: adoptedRunId, status: "Pending" };
  }

  await appendRunnerResolutionWarningEvents({
    db: activeDb,
    runId,
    projectSlug: project.slug,
    taskId: task.id,
    warnings: runnerResolutionWarnings,
  });

  if (input.parentRunId) {
    log.info(
      {
        runId,
        taskId: task.id,
        parentRunId: input.parentRunId,
        rootRunId: input.rootRunId ?? null,
        launchMode: input.launchMode ?? null,
      },
      "[delegation.launch] flow run launched as delegated child",
    );
  }

  if (accepted || hostPreparesWorkspace) return { runId, status: "Pending" };

  if (carrier && input.agentEventClaimId)
    return { runId, status: "Pending", startAfterCommit: true };

  return startAllocatedFlow(activeDb, runId);
}

export async function startAllocatedFlow(
  db: RunsDb,
  runId: string,
): Promise<{
  runId: string;
  status: "Running" | "Pending";
  queuePosition?: number;
  queueReason?: PoolCapFence;
}> {
  const startResult = await startAllocatedRun(db, runId);

  if (startResult === "already_started") return { runId, status: "Running" };

  if (startResult.started) {
    void runFlow(runId).catch((err: unknown) =>
      log.error(
        { err: (err as Error).message, runId },
        "background runFlow failed",
      ),
    );

    return { runId, status: "Running" };
  }

  return {
    runId,
    status: "Pending",
    queuePosition: startResult.queuePosition,
    ...(startResult.queueReason
      ? { queueReason: startResult.queueReason }
      : {}),
  };
}

export async function* launchRunStaged(
  _input: LaunchRunInput,
  _ctx: LaunchRunContext,
  _db?: RunsDb | NodePgDatabase<Record<string, never>>,
  _opts: { signal?: AbortSignal } = {},
): ReturnType<typeof executeFlowLaunch> {
  throw new MaisterError(
    "PRECONDITION",
    "Create an authorized task launch intent before allocating a new Flow run",
    {
      details: { reason: "task_launch_intent_required" },
    },
  );
}

/** Only the fresh server-created taskless facade carrier can enter this finite legacy-shaped bridge. */
export async function launchTasklessAgentCarrierRun(
  input: LaunchRunInput,
  carrier: TasklessAgentFlowCarrierAdmission,
  db: RunsDb,
): Promise<LaunchFlowResult> {
  assertPreparedTasklessAgentFlowCarrierAdmission(carrier);
  assertTasklessAgentFlowCarrierInput(carrier, input);
  const iterator = executeFlowLaunch(
    input,
    {
      actorUserId: null,
      authorize: async (projectId) => {
        if (projectId !== carrier.scope.projectId)
          throw new MaisterError(
            "PRECONDITION",
            "Taskless carrier project scope changed",
          );
      },
      assertLaunchOwnership: (connection) =>
        assertTasklessAgentFlowCarrierAdmission(connection, carrier, input),
    },
    db,
    {},
    null,
    carrier,
  );
  let step = await iterator.next();

  while (!step.done) step = await iterator.next();

  return step.value;
}

/** Prepare and bind the accepted request; the worker releases Git ownership before dispatch. */
export async function launchAcceptedTaskRun(
  accepted: AcceptedTaskLaunchExecution,
  db: RunsDb,
): Promise<{ runId: string; status: string }> {
  assertAcceptedTaskLaunchExecution(accepted);
  const settings = accepted.settings;
  const iterator = executeFlowLaunch(
    {
      ...(settings.serverExecution?.execution ?? {}),
      taskId: accepted.intent.taskId,
      relaunchOfRunId: settings.relaunchSource?.runId,
      flowId: settings.flowId,
      baseBranch: settings.baseBranch,
      baseCommit: settings.baseCommit,
      targetBranch: settings.targetBranch,
      deliveryPolicy: settings.deliveryPolicy,
      executionPolicy: settings.executionPolicy,
      brainContext: settings.brainContext,
      autoPromote: settings.autoPromote,
      allowConcurrent: accepted.intent.reservationLane === "concurrent",
      queueAdmitted: isAutomaticTaskLaunchDrain(accepted.intent),
    },
    {
      actorUserId: accepted.intent.actorUserId,
      authorize: async () => accepted.assertCurrent(db),
      assertLaunchOwnership: (connection) => accepted.assertCurrent(connection),
    },
    db,
    {},
    accepted,
  );
  let step = await iterator.next();

  while (!step.done) step = await iterator.next();

  return step.value;
}

// Preserve the old service signature as an actionable refusal; allocation requires
// a branded accepted intent or the finite taskless-carrier authority above.
export async function launchRun(
  input: LaunchRunInput,
  ctx: LaunchRunContext,
  db?: RunsDb | NodePgDatabase<Record<string, never>>,
): Promise<LaunchFlowResult> {
  const gen = launchRunStaged(input, ctx, db);
  let step = await gen.next();

  while (!step.done) step = await gen.next();

  return step.value;
}
