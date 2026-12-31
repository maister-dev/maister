import "server-only";

import type { Run } from "@/lib/db/schema";
import type { ExecutionHosts } from "@/lib/execution-host";
import type { Db as LaunchDb } from "@/lib/execution-host/db";
import type { InteractiveTaskLaunchPrincipal } from "@/lib/tasks/admission-types";
import type { TaskLaunchReceipt } from "@/lib/tasks/launch-types";
import type { HitlActor } from "./types";

import { randomUUID } from "node:crypto";

import { and, asc, eq, inArray, ne, sql } from "drizzle-orm";
import { NextResponse } from "next/server";

import {
  checkpointRestart,
  reconcileRestartCheckpoint,
  releaseRestart,
  type RestartResponse,
} from "./budget-restart-checkpoint";
import {
  loadBudgetBreachAvailabilityContext,
  terminalizeBudgetRun,
} from "./budget-shared";
import { assertHitlOwnsCurrentParkedTurnInTx, lockHitlRow, log } from "./shared";

import { retryDigest } from "@/lib/agents/retry-digest";
import { requireProjectAction } from "@/lib/authz";
import {
  executionAssignments,
  hitlRequests,
  runs,
  taskLaunchIntents,
  tasks,
} from "@/lib/db/schema";
import { isMaisterError, MaisterError } from "@/lib/errors";
import { isLaunchedLineageRun } from "@/lib/evaluations/membership";
import {
  assertBudgetBreachOptionAvailable,
  evaluateBudgetBreachClaim,
} from "@/lib/runs/budget-breach-fork";
import {
  classifyForceRelaunchLaunchability,
  classifyManualTaskLaunchability,
  getLatestPrimaryRun,
} from "@/lib/runs/launchability";
import { takeSchedulerLock } from "@/lib/scheduler/lock";
import { getOpenRelationBlockers } from "@/lib/social/relations";
import { assertInteractiveTaskLaunchPrincipal } from "@/lib/tasks/admission-types";
import { countOpenBlockingClarifications } from "@/lib/tasks/clarification-gate";
import { assertTaskLaunchUserAuthority } from "@/lib/tasks/launch-authority";
import { createBudgetRestartLaunchSource } from "@/lib/tasks/launch-budget-authority";
import {
  budgetRestartDecisionRequired,
  readBudgetRestartLaunch,
} from "@/lib/tasks/launch-budget-restart";
import { emitTaskLaunchChanged } from "@/lib/tasks/launch-events";
import {
  applyPreparedTaskLaunch,
  prepareInteractiveTaskLaunchHandoff,
} from "@/lib/tasks/launch-intent";
import { lockTaskLaunchReservation } from "@/lib/tasks/launch-locks";
import { taskDeliveryExecutionPredicate } from "@/lib/tasks/qualification-predicates";
import { taskLaunchReceipt } from "@/lib/tasks/launch-receipt";
import { wakeAcceptedTaskLaunch } from "@/lib/tasks/launch-wake";

async function assertBudgetRestartRunAvailable(
  db: LaunchDb,
  runRow: Run,
  runId: string,
): Promise<void> {
  if (!["NeedsInput", "NeedsInputIdle"].includes(runRow.status))
    throw budgetRestartDecisionRequired();
  assertBudgetBreachOptionAvailable(
    "restart",
    await loadBudgetBreachAvailabilityContext({ db, runRow, runId }),
  );
}

async function preflightBudgetRestartLaunchability(args: {
  db: LaunchDb;
  runId: string;
  runRow: Run;
}): Promise<void> {
  const taskId = args.runRow.taskId as string | null;

  if (!taskId || !args.runRow.projectId) {
    throw new MaisterError(
      "PRECONDITION",
      `budget restart requires a task-bound project run: ${args.runId}`,
    );
  }

  const [task] = await args.db
    .select({
      id: tasks.id,
      projectId: tasks.projectId,
      status: tasks.status,
      triageStatus: tasks.triageStatus,
    })
    .from(tasks)
    .where(eq(tasks.id, taskId));

  if (!task) {
    throw new MaisterError("PRECONDITION", `task not found: ${taskId}`);
  }

  await requireProjectAction(task.projectId, "launchRun");
  const launchedLineageRestart = await isLaunchedLineageRun(
    args.db,
    args.runId,
  );

  if (!launchedLineageRestart) {
    const [otherActive] = await args.db
      .select({ id: runs.id })
      .from(runs)
      .where(
        and(
          eq(runs.taskId, taskId),
          ne(runs.id, args.runId),
          sql`${runs.executionRole} IS DISTINCT FROM 'auxiliary'`,
          taskDeliveryExecutionPredicate(),
          inArray(runs.status, [
            "Pending",
            "Running",
            "NeedsInput",
            "NeedsInputIdle",
            "HumanWorking",
            "WaitingOnChildren",
            "Waiting",
            "Review",
          ]),
        ),
      )
      .limit(1);

    if (otherActive) {
      throw new MaisterError(
        "PRECONDITION",
        `task is not launchable (classification: busy)`,
      );
    }
  }

  const latestPrimaryRun = await getLatestPrimaryRun(taskId, args.db);
  const latestForRestart =
    latestPrimaryRun === null || latestPrimaryRun.id === args.runId
      ? ({ status: "Failed" } as const)
      : latestPrimaryRun;
  const openBlockers =
    (await getOpenRelationBlockers([taskId], args.db)).get(taskId) ?? [];
  const openBlocking = await countOpenBlockingClarifications(taskId, args.db);
  const launchability = launchedLineageRestart
    ? classifyForceRelaunchLaunchability(
        task,
        latestForRestart,
        {
          openBlockers,
        },
        { openBlocking },
      )
    : classifyManualTaskLaunchability(
        task,
        latestForRestart,
        { openBlockers },
        { openBlocking },
      );

  if (launchability !== "launchable") {
    throw new MaisterError(
      "PRECONDITION",
      `task is not launchable (classification: ${launchability})`,
    );
  }
}

async function replayExistingBudgetRestart(args: {
  db: LaunchDb;
  runId: string;
  hitlRequestId: string;
  runRow: Run;
  recordSuccessAudit?: (db: LaunchDb, statusCode: number) => Promise<void>;
}): Promise<NextResponse | null> {
  if (!args.runRow.projectId || !args.runRow.taskId) return null;

  const [existing] = await args.db
    .select({ id: runs.id, status: runs.status })
    .from(runs)
    .where(
      and(
        eq(runs.projectId, args.runRow.projectId),
        eq(runs.taskId, args.runRow.taskId),
        ne(runs.id, args.runId),
        sql`${runs.triggerPayload}->>'kind'='budget_restart'`,
        sql`${runs.triggerPayload}->>'oldRunId'=${args.runId}`,
        sql`${runs.triggerPayload}->>'hitlRequestId'=${args.hitlRequestId}`,
      ),
    )
    .limit(1);

  if (!existing) return null;

  await args.db.transaction(async (tx) => {
    const gate = await lockHitlRow(tx, args.hitlRequestId);
    const stored = gate?.response as Record<string, unknown> | null;

    if (!gate || stored?.optionId !== "restart")
      throw budgetRestartDecisionRequired();
    if (!gate.respondedAt)
      await tx
        .update(hitlRequests)
        .set({
          response: { ...stored, stage: "terminalized", ref: existing.id },
          respondedAt: new Date(),
        })
        .where(eq(hitlRequests.id, args.hitlRequestId));
    await args.recordSuccessAudit?.(tx, 202);
  });

  return NextResponse.json(
    {
      ok: true,
      runStatus: args.runRow.status,
      newRunId: existing.id,
      newRunStatus: existing.status,
    },
    { status: 202 },
  );
}

async function applyBudgetRestartInTx(args: {
  db: LaunchDb;
  runId: string;
  hitlRequestId: string;
  principal: InteractiveTaskLaunchPrincipal;
  request: ReturnType<typeof readBudgetRestartLaunch>;
  claimId: string | undefined;
  prepared: Exclude<
    Awaited<ReturnType<typeof prepareInteractiveTaskLaunchHandoff>>,
    { kind: "replayed" }
  >;
  recordSuccessAudit?: (db: LaunchDb, statusCode: number) => Promise<void>;
}): Promise<TaskLaunchReceipt> {
  return args.db.transaction(async (tx) => {
    await takeSchedulerLock(tx);
    await assertTaskLaunchUserAuthority(
      tx,
      args.prepared.projectId,
      args.principal.userId,
      ["answerHitl", "launchRun"],
    );
    await lockTaskLaunchReservation(tx, args.request.taskId);
    const [source] = await tx
      .select()
      .from(runs)
      .where(eq(runs.id, args.runId))
      .for("update");

    await tx
      .select()
      .from(executionAssignments)
      .where(eq(executionAssignments.runId, args.runId))
      .orderBy(asc(executionAssignments.id))
      .for("update");
    const gate = await lockHitlRow(tx, args.hitlRequestId);
    const stored = gate?.response as RestartResponse | null;

    if (
      !source ||
      !gate ||
      !stored?.restartLaunch ||
      retryDigest(stored.restartLaunch) !== retryDigest(args.request)
    )
      throw budgetRestartDecisionRequired();
    if (gate.respondedAt && stored?.launchIntentId) {
      const [accepted] = await tx
        .select()
        .from(taskLaunchIntents)
        .where(eq(taskLaunchIntents.id, stored.launchIntentId));

      if (
        !accepted ||
        accepted.sourceRunId !== source.id ||
        accepted.taskId !== source.taskId
      )
        throw budgetRestartDecisionRequired();

      return taskLaunchReceipt(accepted);
    }
    if (stored.stage !== "claimed" || stored.claimId !== args.claimId)
      throw budgetRestartDecisionRequired();
    await assertHitlOwnsCurrentParkedTurnInTx(tx, {
      runId: args.runId,
      runStatus: source.status,
      locked: gate,
    });
    const terminal = await terminalizeBudgetRun({
      tx,
      runId: source.id,
      reason: "budget_restart",
      assignmentReason: "budget breach restart",
    });

    if (!terminal) throw budgetRestartDecisionRequired();
    if (source.taskLaunchIntentId) {
      const [origin] = await tx
        .select()
        .from(taskLaunchIntents)
        .where(eq(taskLaunchIntents.id, source.taskLaunchIntentId))
        .for("update");

      if (!origin || origin.runId !== source.id || origin.state !== "run_bound")
        throw budgetRestartDecisionRequired();
      const [settled] = await tx
        .update(taskLaunchIntents)
        .set({
          state: "settled",
          stateVersion: origin.stateVersion + 1,
          terminalOutcome: "Failed",
          updatedAt: sql`clock_timestamp()`,
        })
        .where(eq(taskLaunchIntents.id, origin.id))
        .returning();

      await emitTaskLaunchChanged(tx, settled, {
        type: "user",
        id: args.principal.userId,
      });
    }
    const accepted = await applyPreparedTaskLaunch(tx, args.prepared);

    await tx
      .update(hitlRequests)
      .set({
        response: {
          optionId: "restart",
          stage: "terminalized",
          restartLaunch: args.request,
          launchIntentId: accepted.intentId,
        },
        respondedAt: new Date(),
      })
      .where(eq(hitlRequests.id, args.hitlRequestId));
    await args.recordSuccessAudit?.(tx, 202);

    return accepted;
  });
}

export async function handleBudgetRestartIntent(args: {
  db: LaunchDb;
  runId: string;
  hitlRequestId: string;
  runRow: Run;
  actor: HitlActor;
  executionHosts: ExecutionHosts;
  restartPrincipal?: InteractiveTaskLaunchPrincipal;
  restartLaunch: unknown;
  recordSuccessAudit?: (db: LaunchDb, statusCode: number) => Promise<void>;
}): Promise<NextResponse> {
  if (args.restartLaunch === undefined && args.runRow.status === "Failed") {
    const replayed = await replayExistingBudgetRestart(args);

    if (replayed) return replayed;
  }
  const request = readBudgetRestartLaunch(args.restartLaunch);
  const principal = args.restartPrincipal;

  if (
    !principal ||
    args.actor.kind !== "user" ||
    args.actor.userId !== principal.userId
  )
    throw budgetRestartDecisionRequired();
  assertInteractiveTaskLaunchPrincipal(principal);
  if (
    request.taskId !== args.runRow.taskId ||
    request.relaunchOfRunId !== args.runId ||
    !args.runRow.projectId
  )
    throw budgetRestartDecisionRequired();
  const requestKey = `budget_restart:${args.runId}:${args.hitlRequestId}`;
  const [currentGate] = await args.db
    .select()
    .from(hitlRequests)
    .where(and(eq(hitlRequests.id, args.hitlRequestId), eq(hitlRequests.runId, args.runId)));
  const currentClaim = currentGate?.response as RestartResponse | null;
  const interrupted =
    currentClaim?.stage === "claimed" && currentClaim.optionId === "restart" &&
    !currentGate.respondedAt
      ? {
          db: args.db, runId: args.runId, hitlRequestId: args.hitlRequestId,
          claimId: currentClaim.claimId,
          request: readBudgetRestartLaunch(currentClaim.restartLaunch),
        }
      : null;

  if (interrupted) {
    if (interrupted.request.taskId !== request.taskId ||
        interrupted.request.relaunchOfRunId !== args.runId)
      throw budgetRestartDecisionRequired();
    await assertTaskLaunchUserAuthority(args.db, args.runRow.projectId, principal.userId, [
      "answerHitl", "launchRun",
    ]);
    await reconcileRestartCheckpoint(interrupted, args.executionHosts);
  }
  const originalRequest = interrupted?.request ?? request;
  const prepareRestart = async (
    decision: typeof request,
    source?: Awaited<ReturnType<typeof createBudgetRestartLaunchSource>>,
  ): ReturnType<typeof prepareInteractiveTaskLaunchHandoff> => {
    if (!source)
      await assertBudgetRestartRunAvailable(args.db, args.runRow, args.runId);
    const prepared = await prepareInteractiveTaskLaunchHandoff(
      args.db, principal, decision, requestKey, source, args.runRow,
    );

    if (prepared.kind !== "replayed") {
      // A new blocker can invalidate the saved decision without changing its
      // settings token. Include that refusal in the same recovery boundary.
      await assertBudgetRestartRunAvailable(args.db, args.runRow, args.runId);
      await preflightBudgetRestartLaunchability(args);
    }

    return prepared;
  };
  log.debug(
    {
      runId: args.runId,
      hitlRequestId: args.hitlRequestId,
      stage: "preflight",
    },
    "[FIX:LA08] budget restart handoff",
  );
  const changed = retryDigest(originalRequest) !== retryDigest(request);
  let originalPreflight: Awaited<ReturnType<typeof prepareInteractiveTaskLaunchHandoff>> | undefined;

  try {
    const originalSource = currentClaim?.launchIntentId || interrupted
      ? await createBudgetRestartLaunchSource(args.db, originalRequest, args.hitlRequestId)
      : undefined;

    originalPreflight = await prepareRestart(originalRequest, originalSource);
  } catch (error) {
    // Eligibility can be withdrawn before settings tokens are compared.
    // Only a definitive refusal of the original decision releases its claim.
    // Transport failures and an unauthorized responder cannot do so.
    if (!interrupted || !isMaisterError(error) || error.details?.reason === "launch_not_found" ||
        !["PRECONDITION", "CONFLICT", "CONFIG"].includes(error.code)) throw error;
    await releaseRestart(interrupted);
    if (!changed) throw error;
  }
  // A changed request cannot displace a still-valid claim.
  if (originalPreflight && changed) throw budgetRestartDecisionRequired();
  const preflight = originalPreflight ?? await prepareRestart(request);
  const response = (receipt: TaskLaunchReceipt): NextResponse =>
    NextResponse.json(
      {
        ok: true,
        state: "restart_queued",
        runStatus: "Failed",
        intentId: receipt.intentId,
        ...(receipt.runId ? { newRunId: receipt.runId } : {}),
      },
      {
        status: 202,
        headers: { Location: `/api/task-launch-intents/${receipt.intentId}` },
      },
    );

  if (preflight.kind === "replayed") {
    wakeAcceptedTaskLaunch(args.db, preflight.receipt);

    return response(preflight.receipt);
  }
  log.debug(
    {
      runId: args.runId,
      hitlRequestId: args.hitlRequestId,
      stage: "preflight_ready",
    },
    "[FIX:LA08] budget restart handoff",
  );
  const claimId = await args.db.transaction(async (tx) => {
    await takeSchedulerLock(tx);
    await assertTaskLaunchUserAuthority(
      tx,
      preflight.projectId,
      principal.userId,
      ["answerHitl", "launchRun"],
    );
    await lockTaskLaunchReservation(tx, request.taskId);
    const [lockedRun] = await tx
      .select({ status: runs.status })
      .from(runs)
      .where(eq(runs.id, args.runId))
      .for("update");
    const gate = await lockHitlRow(tx, args.hitlRequestId);

    if (!gate) throw budgetRestartDecisionRequired();
    await assertHitlOwnsCurrentParkedTurnInTx(tx, {
      runId: args.runId,
      runStatus: lockedRun?.status,
      locked: gate,
    });
    const claim = evaluateBudgetBreachClaim({
      storedResponse: gate.response,
      respondedAt: gate.respondedAt,
      incoming: { optionId: "restart" },
    });
    const stored = gate.response as RestartResponse | null;

    if (
      claim.kind === "conflict" ||
      ((claim.kind === "re-drive" || claim.kind === "idempotent") &&
        (!stored?.restartLaunch ||
          retryDigest(stored.restartLaunch) !== retryDigest(request)))
    )
      throw budgetRestartDecisionRequired();
    if (claim.kind === "fresh" || claim.kind === "re-claimable") {
      const id = randomUUID();

      await tx
        .update(hitlRequests)
        .set({
          response: {
            optionId: "restart",
            stage: "claimed",
            claimId: id,
            restartLaunch: request,
            checkpointCommandId: stored?.checkpointCommandId ?? null,
          },
          respondedAt: null,
        })
        .where(eq(hitlRequests.id, args.hitlRequestId));

      return id;
    }

    return stored?.claimId;
  });
  const owner = {
    db: args.db, runId: args.runId, hitlRequestId: args.hitlRequestId, claimId, request,
  };
  let phase: "preparing" | "checkpointing" | "applying" = "preparing";

  try {
    const source = await createBudgetRestartLaunchSource(
      args.db,
      request,
      args.hitlRequestId,
    );

    log.debug(
      {
        runId: args.runId,
        hitlRequestId: args.hitlRequestId,
        stage: "claim_stored",
      },
      "[FIX:LA08] budget restart handoff",
    );
    const prepared = await prepareInteractiveTaskLaunchHandoff(
      args.db,
      principal,
      request,
      requestKey,
      source,
    );

    if (prepared.kind === "replayed") {
      wakeAcceptedTaskLaunch(args.db, prepared.receipt);

      return response(prepared.receipt);
    }
    phase = "checkpointing";
    await checkpointRestart(owner, args.executionHosts);
    phase = "applying";
    log.debug(
      {
        runId: args.runId,
        hitlRequestId: args.hitlRequestId,
        stage: "checkpointed",
      },
      "[FIX:LA08] budget restart handoff",
    );
    const receipt = await applyBudgetRestartInTx({
      db: args.db,
      runId: args.runId,
      hitlRequestId: args.hitlRequestId,
      principal,
      request,
      claimId,
      prepared,
      recordSuccessAudit: args.recordSuccessAudit,
    });

    log.info(
      {
        runId: args.runId,
        hitlRequestId: args.hitlRequestId,
        intentId: receipt.intentId,
        taskRevision: request.expectedTaskRevision,
        basis: receipt.basis,
      },
      "[FIX:LA08] budget restart accepted with a fresh one-shot decision",
    );
    wakeAcceptedTaskLaunch(args.db, receipt);

    return response(receipt);
  } catch (error) {
    await releaseRestart(owner);
    log.warn(
      {
        runId: args.runId,
        hitlRequestId: args.hitlRequestId,
        phase,
        code: isMaisterError(error) ? error.code : "CRASH",
      },
      "[FIX:V15] budget restart refused before handoff completed",
    );
    throw error;
  }
}
