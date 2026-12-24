import "server-only";

import type { ExecutionHosts } from "@/lib/execution-host";
import type { Db as LaunchDb } from "@/lib/execution-host/db";
import type { InteractiveTaskLaunchPrincipal } from "@/lib/tasks/admission-types";
import type { TaskLaunchReceipt } from "@/lib/tasks/launch-types";
import type { HitlActor } from "./types";

import { and, asc, eq, inArray, ne, sql } from "drizzle-orm";
import { NextResponse } from "next/server";

import {
  checkpointBudgetLiveSession,
  loadBudgetBreachAvailabilityContext,
  terminalizeBudgetRun,
} from "./budget-shared";
import { lockHitlRow, log } from "./shared";
import { retryDigest } from "@/lib/agents/retry-guards";
import { requireProjectAction } from "@/lib/authz";
import * as schemaModule from "@/lib/db/schema";
import { executionAssignments, taskLaunchIntents } from "@/lib/db/schema";
import { isMaisterError, MaisterError } from "@/lib/errors";
import { isLaunchedLineageRun } from "@/lib/evaluations/membership";
import {
  assertBudgetBreachOptionAvailable,
  evaluateBudgetBreachClaim,
} from "@/lib/runs/budget-breach-fork";
import {
  classifyForceRelaunchLaunchability,
  classifyManualTaskLaunchability,
  getLatestFlowRun,
} from "@/lib/runs/launchability";
import { takeSchedulerLock } from "@/lib/scheduler";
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
import { taskLaunchReceipt } from "@/lib/tasks/launch-receipt";
import { wakeAcceptedTaskLaunch } from "@/lib/tasks/launch-wake";

// FIXME(any): dual drizzle-orm peer-dep variants.
const { runs, tasks } = schemaModule as unknown as Record<string, any>;

export async function assertBudgetRestartRunAvailable(
  db: LaunchDb,
  runRow: typeof schemaModule.runs.$inferSelect,
  runId: string,
): Promise<void> {
  if (!["NeedsInput", "NeedsInputIdle"].includes(runRow.status))
    throw budgetRestartDecisionRequired();
  assertBudgetBreachOptionAvailable(
    "restart",
    await loadBudgetBreachAvailabilityContext({ db, runRow, runId }),
  );
}

export async function preflightBudgetRestartLaunchability(args: {
  db: any;
  runId: string;
  runRow: any;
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
    const activeTaskRuns = await args.db
      .select({ id: runs.id, status: runs.status })
      .from(runs)
      .where(
        and(
          eq(runs.taskId, taskId),
          ne(runs.id, args.runId),
          inArray(runs.status, [
            "Pending",
            "Running",
            "NeedsInput",
            "NeedsInputIdle",
            "HumanWorking",
            "WaitingOnChildren",
            "Review",
          ]),
        ),
      )
      .limit(1);
    const otherActive = activeTaskRuns.filter(
      (run: { id: string }) => run.id !== args.runId,
    );

    if (otherActive.length > 0) {
      throw new MaisterError(
        "PRECONDITION",
        `task is not launchable (classification: busy)`,
      );
    }
  }

  const latestFlowRun = await getLatestFlowRun(taskId, args.db);
  const latestForRestart =
    latestFlowRun === null || latestFlowRun.id === args.runId
      ? ({ status: "Failed" } as const)
      : latestFlowRun;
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
    const blockerSuffix =
      launchability === "blocked"
        ? ` — blocked by ${openBlockers.map((b) => `${b.key}-${b.number}`).join(", ")}`
        : "";

    throw new MaisterError(
      "PRECONDITION",
      `task is not launchable (classification: ${launchability})${blockerSuffix}`,
    );
  }
}

async function replayExistingBudgetRestart(args: {
  db: LaunchDb;
  runId: string;
  hitlRequestId: string;
  runRow: typeof schemaModule.runs.$inferSelect;
  recordSuccessAudit?: (db: LaunchDb, statusCode: number) => Promise<void>;
}): Promise<NextResponse | null> {
  if (!args.runRow.projectId || !args.runRow.taskId) return null;

  const [existing] = await args.db
    .select({ id: schemaModule.runs.id, status: schemaModule.runs.status })
    .from(schemaModule.runs)
    .where(
      and(
        eq(schemaModule.runs.projectId, args.runRow.projectId),
        eq(schemaModule.runs.taskId, args.runRow.taskId),
        ne(schemaModule.runs.id, args.runId),
        sql`${schemaModule.runs.triggerPayload}->>'kind'='budget_restart'`,
        sql`${schemaModule.runs.triggerPayload}->>'oldRunId'=${args.runId}`,
        sql`${schemaModule.runs.triggerPayload}->>'hitlRequestId'=${args.hitlRequestId}`,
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
        .update(schemaModule.hitlRequests)
        .set({
          response: { ...stored, stage: "terminalized", ref: existing.id },
          respondedAt: new Date(),
        })
        .where(eq(schemaModule.hitlRequests.id, args.hitlRequestId));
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
      .from(schemaModule.runs)
      .where(eq(schemaModule.runs.id, args.runId))
      .for("update");

    await tx
      .select()
      .from(executionAssignments)
      .where(eq(executionAssignments.runId, args.runId))
      .orderBy(asc(executionAssignments.id))
      .for("update");
    const gate = await lockHitlRow(tx, args.hitlRequestId);
    const stored = gate?.response as {
      restartLaunch?: unknown;
      launchIntentId?: string;
    } | null;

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

      if (
        !origin ||
        origin.runId !== source.id ||
        origin.state !== "run_bound"
      )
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
      .update(schemaModule.hitlRequests)
      .set({
        response: {
          optionId: "restart",
          stage: "terminalized",
          restartLaunch: args.request,
          launchIntentId: accepted.intentId,
        },
        respondedAt: new Date(),
      })
      .where(eq(schemaModule.hitlRequests.id, args.hitlRequestId));
    await args.recordSuccessAudit?.(tx, 202);

    return accepted;
  });
}

export async function handleBudgetRestartIntent(args: {
  db: LaunchDb;
  runId: string;
  hitlRequestId: string;
  runRow: typeof schemaModule.runs.$inferSelect;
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
    .from(schemaModule.hitlRequests)
    .where(eq(schemaModule.hitlRequests.id, args.hitlRequestId));
  const currentClaim = currentGate?.response as {
    stage?: string;
    launchIntentId?: string;
  } | null;
  const originalSource =
    currentClaim?.launchIntentId || currentClaim?.stage === "claimed"
      ? await createBudgetRestartLaunchSource(
          args.db,
          request,
          args.hitlRequestId,
        )
      : undefined;

  if (!originalSource)
    await assertBudgetRestartRunAvailable(args.db, args.runRow, args.runId);
  log.debug(
    {
      runId: args.runId,
      hitlRequestId: args.hitlRequestId,
      stage: "preflight",
    },
    "[FIX:LA08] budget restart handoff",
  );
  const preflight = await prepareInteractiveTaskLaunchHandoff(
    args.db,
    principal,
    request,
    requestKey,
    originalSource,
    args.runRow,
  );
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
  await assertBudgetRestartRunAvailable(args.db, args.runRow, args.runId);
  await preflightBudgetRestartLaunchability({
    db: args.db,
    runId: args.runId,
    runRow: args.runRow,
  });
  await args.db.transaction(async (tx) => {
    await takeSchedulerLock(tx);
    await assertTaskLaunchUserAuthority(
      tx,
      preflight.projectId,
      principal.userId,
      ["answerHitl", "launchRun"],
    );
    await lockTaskLaunchReservation(tx, request.taskId);
    await tx
      .select({ id: schemaModule.runs.id })
      .from(schemaModule.runs)
      .where(eq(schemaModule.runs.id, args.runId))
      .for("update");
    const gate = await lockHitlRow(tx, args.hitlRequestId);

    if (!gate) throw budgetRestartDecisionRequired();
    const claim = evaluateBudgetBreachClaim({
      storedResponse: gate.response,
      respondedAt: gate.respondedAt,
      incoming: { optionId: "restart" },
    });
    const stored = gate.response as { restartLaunch?: unknown } | null;

    if (
      claim.kind === "conflict" ||
      ((claim.kind === "re-drive" || claim.kind === "idempotent") &&
        (!stored?.restartLaunch ||
          retryDigest(stored.restartLaunch) !== retryDigest(request)))
    )
      throw budgetRestartDecisionRequired();
    if (claim.kind === "fresh" || claim.kind === "re-claimable")
      await tx
        .update(schemaModule.hitlRequests)
        .set({
          response: {
            optionId: "restart",
            stage: "claimed",
            restartLaunch: request,
          },
          respondedAt: null,
        })
        .where(eq(schemaModule.hitlRequests.id, args.hitlRequestId));
  });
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
  await checkpointBudgetLiveSession({
    db: args.db,
    executionHosts: args.executionHosts,
    runId: args.runId,
    hitlRequestId: args.hitlRequestId,
    phase: "restart",
  });
  log.debug(
    {
      runId: args.runId,
      hitlRequestId: args.hitlRequestId,
      stage: "checkpointed",
    },
    "[FIX:LA08] budget restart handoff",
  );
  try {
    const receipt = await applyBudgetRestartInTx({
      db: args.db,
      runId: args.runId,
      hitlRequestId: args.hitlRequestId,
      principal,
      request,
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
    await args.db.transaction(async (tx) => {
      const [source] = await tx
        .select()
        .from(schemaModule.runs)
        .where(eq(schemaModule.runs.id, args.runId))
        .for("update");
      const gate = await lockHitlRow(tx, args.hitlRequestId);
      const stored = gate?.response as { restartLaunch?: unknown } | null;

      if (
        source &&
        ["NeedsInput", "NeedsInputIdle"].includes(source.status) &&
        gate &&
        !gate.respondedAt &&
        stored?.restartLaunch &&
        retryDigest(stored.restartLaunch) === retryDigest(request)
      )
        await tx
          .update(schemaModule.hitlRequests)
          .set({
            response: {
              optionId: "restart",
              stage: "failed",
              restartLaunch: request,
            },
          })
          .where(eq(schemaModule.hitlRequests.id, gate.id));
    });
    log.warn(
      {
        runId: args.runId,
        hitlRequestId: args.hitlRequestId,
        code: isMaisterError(error) ? error.code : "CRASH",
      },
      "[FIX:LA08] budget restart handoff refused; source terminalization rolled back",
    );
    throw error;
  }
}
