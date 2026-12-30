import "server-only";

import type { HitlRequest, Run } from "@/lib/db/schema";
import type { ExecutionHosts } from "@/lib/execution-host";
import type { BudgetExport } from "@/lib/execution-host/budget-park-authority";
import type { Db } from "@/lib/execution-host/db";
import type { BudgetBreachDecision } from "@/lib/runs/budget-breach-fork";
import type {
  BudgetAxis,
  BudgetScope,
  BudgetState,
} from "@/lib/runs/execution-policy";
import type { InteractiveTaskLaunchPrincipal } from "@/lib/tasks/admission-types";
import type { HitlActor, RespondInput } from "./types";

import { and, eq, inArray } from "drizzle-orm";
import { NextResponse } from "next/server";

import { handleBudgetRestartIntent } from "./budget-restart";
import {
  addBudgetSystemCommentBestEffort,
  loadBudgetBreachAvailabilityContext,
  markBudgetParkedRun,
  parseBudgetBreachSchema,
  performBudgetPark,
  preflightParkExportBranch,
  setBudgetBreachStage,
  stagedBudgetDecision,
  terminalizeBudgetRun,
  type BudgetBreachSchema,
} from "./budget-shared";
import { scheduleBudgetBreachResume } from "./resume-slots";
import {
  assertHitlOwnsCurrentParkedTurnInTx,
  assertLatestHitlInTx,
  isRecord,
  lockHitlRow,
  log,
} from "./shared";

import { systemCloseActiveAssignmentsForRun } from "@/lib/assignments/service";
import { hitlRequests, runs } from "@/lib/db/schema";
import { MaisterError } from "@/lib/errors";
import {
  budgetExportConflict,
  budgetExportSchema,
} from "@/lib/execution-host/budget-park-authority";
import {
  assertBudgetBreachOptionAvailable,
  budgetBreachClaimRef,
  budgetMeterToPolicyField,
  coupledRaiseOverride,
  evaluateBudgetBreachClaim,
  parseBudgetBreachResponse,
} from "@/lib/runs/budget-breach-fork";
import { logExecPolicyAction } from "@/lib/runs/exec-policy-audit";
import { budgetFromSnapshot } from "@/lib/runs/execution-policy";
import { exportBudgetPark } from "@/lib/workbench-lifecycle/budget-park";
import { dropWorkbench } from "@/lib/workbench-lifecycle/service";

async function claimBudgetBreachInTx(params: {
  db: Db;
  runRow: Run;
  runId: string;
  hitlRequestId: string;
  breach: BudgetBreachSchema;
  scope: BudgetScope;
  decision: Exclude<BudgetBreachDecision, { optionId: "restart" }>;
  reviewedExport: BudgetExport | undefined;
  recordSuccessAudit?: (db: Db, statusCode: number) => Promise<void>;
}) {
  const {
    db,
    runRow,
    runId,
    hitlRequestId,
    breach,
    scope,
    decision,
    reviewedExport,
    recordSuccessAudit,
  } = params;
  const meter = breach.meter;

  return db.transaction(async (tx) => {
    const [lockedRun] = await tx
      .select({ id: runs.id, status: runs.status })
      .from(runs)
      .where(eq(runs.id, runId))
      .for("update");
    const locked = await lockHitlRow(tx, hitlRequestId);

    if (!locked) {
      throw new MaisterError(
        "PRECONDITION",
        `hitl request not found: ${hitlRequestId}`,
      );
    }
    if (locked.respondedAt) {
      const claim = evaluateBudgetBreachClaim({
        storedResponse: locked.response,
        respondedAt: locked.respondedAt,
        incoming: decision,
      });

      if (claim.kind !== "idempotent") {
        throw new MaisterError(
          "CONFLICT",
          "budget_breach response already delivered with a different payload",
        );
      }

      return {
        transition: "already-delivered",
        runStatus: (lockedRun?.status as string | undefined) ?? runRow.status,
      } as const;
    }

    const claim = evaluateBudgetBreachClaim({
      storedResponse: locked.response,
      respondedAt: null,
      incoming: decision,
    });

    if (claim.kind === "conflict") {
      throw new MaisterError(
        "CONFLICT",
        "budget_breach response conflicts with the stored claim",
      );
    }

    // A crash can leave a preserved park with the Run already abandoned.
    // Only the identical durable decision may finish recording its response.
    if (
      claim.kind === "re-drive" &&
      claim.stage === "terminalized" &&
      decision.optionId === "park" &&
      lockedRun?.status === "Abandoned"
    ) {
      await assertLatestHitlInTx(tx, runId, locked);
      log.info({ runId, hitlRequestId }, "[FIX:P14] recovering terminalized budget park");
    } else {
      await assertHitlOwnsCurrentParkedTurnInTx(tx, {
        runId,
        runStatus: lockedRun?.status,
        locked,
      });
    }

    if (claim.kind === "re-drive") {
      if (decision.optionId === "park") {
        const storedParkExport = isRecord(locked.response)
          ? locked.response.parkExport
          : undefined;

        return {
          transition: "park-claimed",
          parkExport:
            storedParkExport === undefined
              ? undefined
              : budgetExportSchema.parse(storedParkExport),
          reDrive: true,
          stage: claim.stage,
          ref: budgetBreachClaimRef(locked.response),
        } as const;
      }
    }

    if (decision.optionId === "park") {
      await tx
        .update(hitlRequests)
        .set({
          response: {
            ...stagedBudgetDecision(decision, "preserving"),
            ...(reviewedExport ? { parkExport: reviewedExport } : {}),
          },
          respondedAt: null,
        })
        .where(eq(hitlRequests.id, hitlRequestId));

      return {
        transition: "park-claimed",
        parkExport: reviewedExport,
        reDrive: false,
        stage: "preserving",
        ref: null,
      } as const;
    }

    await tx
      .update(hitlRequests)
      .set({ response: decision, respondedAt: new Date() })
      .where(eq(hitlRequests.id, hitlRequestId));

    if (decision.optionId === "abandon") {
      await terminalizeBudgetRun({
        tx,
        runId,
        reason: "budget_abandoned",
        assignmentReason: "budget breach abandoned",
      });
      await recordSuccessAudit?.(tx, 200);

      return { transition: "abandoned" } as const;
    }

    const [current] = await tx
      .select({
        budgetState: runs.budgetState,
        executionPolicy: runs.executionPolicy,
      })
      .from(runs)
      .where(eq(runs.id, runId));
    const prior = (current?.budgetState ?? null) as BudgetState | null;
    const priorOverride: BudgetAxis = prior?.ceilingOverride ?? {};
    const snapshotBudget: BudgetAxis = budgetFromSnapshot(
      current?.executionPolicy,
    );
    const field = budgetMeterToPolicyField(meter);
    const { override: nextOverride, coupledScopes } = coupledRaiseOverride({
      snapshotBudget,
      priorOverride,
      scope,
      field,
      newLimit: decision.newLimit,
    });
    const nextNotified = { ...(prior?.notified ?? {}) };

    delete nextNotified[scope];

    const nextState: BudgetState = {
      ceilingOverride: nextOverride,
      notified: nextNotified,
    };

    const raised = await tx
      .update(runs)
      .set({ budgetState: nextState })
      .where(
        and(
          eq(runs.id, runId),
          inArray(runs.status, ["NeedsInput", "NeedsInputIdle"]),
        ),
      )
      .returning({ id: runs.id });

    if (raised.length === 0) {
      throw new MaisterError(
        "CONFLICT",
        `run ${runId} is no longer awaiting a budget-breach response`,
      );
    }

    await systemCloseActiveAssignmentsForRun({
      db: tx,
      runId,
      reason: "budget breach raised",
    });
    logExecPolicyAction({
      runId,
      kind: "budget_raised",
      detail: { scope, meter, raiseTo: decision.newLimit, coupledScopes },
    });
    await recordSuccessAudit?.(tx, 200);

    return { transition: "raised" } as const;
  });
}

async function executeBudgetPark(params: {
  db: Db;
  executionHosts: ExecutionHosts;
  runRow: Run;
  runId: string;
  hitlRequestId: string;
  startedAt: number;
  actor: HitlActor;
  decision: BudgetBreachDecision;
  outcome: {
    parkExport: BudgetExport | undefined;
    reDrive: boolean;
    stage: string;
    ref: string | null;
  };
}): Promise<NextResponse> {
  const {
    db,
    executionHosts,
    runRow,
    runId,
    hitlRequestId,
    startedAt,
    actor,
    decision,
    outcome,
  } = params;
  let preservationRecorded = false;

  try {
    if (decision.optionId !== "park") {
      throw new MaisterError("CONFIG", "budget park decision lost narrowing");
    }

    if (
      outcome.parkExport &&
      (actor.kind !== "user" ||
        outcome.parkExport.actorId !== actor.userId ||
        outcome.parkExport.pauseId !== hitlRequestId)
    )
      budgetExportConflict();
    const parked =
      outcome.reDrive && outcome.stage === "terminalized"
        ? { runStatus: "Abandoned", ref: outcome.ref ?? null }
        : outcome.parkExport
          ? await exportBudgetPark(db, runId, outcome.parkExport)
          : await performBudgetPark({
              db,
              executionHosts,
              decision,
              runId,
              hitlRequestId,
            });

    if (!(outcome.reDrive && outcome.stage === "terminalized")) {
      await setBudgetBreachStage({
        db,
        hitlRequestId,
        decision,
        stage: "terminalized",
        ...(parked.ref ? { ref: parked.ref } : {}),
      });
    }

    preservationRecorded = true;

    const runStatus = await db.transaction(async (tx) => {
      const [current] = await tx.select({ status: runs.status }).from(runs)
        .where(eq(runs.id, runId)).for("update");
      const gate = await lockHitlRow(tx, hitlRequestId);

      if (!gate) throw new MaisterError("CONFLICT", "Budget checkpoint disappeared");
      const claim = evaluateBudgetBreachClaim({
        storedResponse: gate.response,
        respondedAt: gate.respondedAt,
        incoming: decision,
      });

      if (claim.kind === "idempotent" && current?.status === "Abandoned") return current.status;
      if (claim.kind !== "re-drive" || claim.stage !== "terminalized")
        throw new MaisterError("CONFLICT", "Budget checkpoint changed during preservation");
      await assertLatestHitlInTx(tx, runId, gate);
      const status = await markBudgetParkedRun({ db: tx, runId, ref: parked.ref });

      await setBudgetBreachStage({
        db: tx,
        hitlRequestId,
        decision,
        stage: "terminalized",
        ...(parked.ref ? { ref: parked.ref } : {}),
        respondedAt: new Date(),
      });

      return status;
    });
    await addBudgetSystemCommentBestEffort({
      taskId: runRow.taskId ?? null,
      body: `Budget breach parked run ${runId}${
        parked.ref ? ` at ${parked.ref}` : ""
      }.`,
      runId,
      hitlRequestId,
      phase: "parked",
    });

    log.info(
      {
        runId,
        hitlRequestId,
        mode: decision.mode,
        ref: parked.ref,
        runStatus,
        latencyMs: Date.now() - startedAt,
      },
      "budget_breach parked — work preserved",
    );

    return NextResponse.json(
      { ok: true, runStatus, ref: parked.ref },
      { status: 200 },
    );
  } catch (err) {
    if (
      preservationRecorded ||
      (outcome.parkExport &&
        !(
          err instanceof MaisterError &&
          (err.details?.reason === "budget_export_rejected" ||
            err.details?.reason === "budget_export_unconfirmed")
        ))
    ) {
      log.warn(
        {
          runId,
          hitlRequestId,
          err: err instanceof Error ? err.message : String(err),
        },
        "[FIX:budget-breach-park] preservation recorded; leaving staged marker retryable",
      );

      throw err;
    }

    await setBudgetBreachStage({
      db,
      hitlRequestId,
      decision,
      stage: "failed",
      error: err instanceof Error ? err.message : String(err),
    });

    throw err;
  }
}

export async function handleBudgetBreachResponse(args: {
  db: Db;
  hitlRow: HitlRequest;
  runRow: Run;
  body: {
    optionId?: string;
    raiseTo?: unknown;
    response?: unknown;
    dropWorkspace?: unknown;
  };
  runId: string;
  hitlRequestId: string;
  startedAt: number;
  actor: HitlActor;
  recordSuccessAudit?: (db: Db, statusCode: number) => Promise<void>;
  executionHosts: ExecutionHosts;
  restartPrincipal?: InteractiveTaskLaunchPrincipal;
}): Promise<NextResponse> {
  const {
    db,
    hitlRow,
    runRow,
    body,
    runId,
    hitlRequestId,
    startedAt,
    recordSuccessAudit,
    executionHosts,
  } = args;
  const breach = parseBudgetBreachSchema(hitlRow.schema);
  const scope = breach.scope as BudgetScope;
  const meter = breach.meter;
  const decision = parseBudgetBreachResponse(body, {
    breachedMeter: meter,
    breachedLimit: breach.limit,
  });

  if (decision.optionId === "restart")
    return handleBudgetRestartIntent({
      ...args,
      restartLaunch: (body as RespondInput["body"]).restartLaunch,
    });
  const availabilityContext = await loadBudgetBreachAvailabilityContext({
    db,
    runRow,
    runId,
  });
  const initialClaim = evaluateBudgetBreachClaim({
    storedResponse: hitlRow.response,
    respondedAt: hitlRow.respondedAt,
    incoming: decision,
  });
  const needsPreClaimChecks =
    initialClaim.kind === "fresh" || initialClaim.kind === "re-claimable";

  if (needsPreClaimChecks) {
    assertBudgetBreachOptionAvailable(decision.optionId, availabilityContext);
  }

  let reviewedExport: BudgetExport | undefined;

  if (decision.optionId === "park" && decision.mode === "export") {
    if (args.actor.kind !== "user" || args.actor.personalTokenId)
      throw new MaisterError(
        "UNAUTHORIZED",
        "Budget export requires an interactive user",
      );
    if (needsPreClaimChecks)
      reviewedExport = await preflightParkExportBranch({
        db,
        runId,
        pauseId: hitlRequestId,
        actorId: args.actor.userId,
        branchName: decision.branchName ?? "",
      });
  }

  const outcome = await claimBudgetBreachInTx({
    db,
    runRow,
    runId,
    hitlRequestId,
    breach,
    scope,
    decision,
    reviewedExport,
    recordSuccessAudit,
  });

  if (outcome.transition === "already-delivered") {
    if (
      outcome.runStatus === "NeedsInput" ||
      outcome.runStatus === "NeedsInputIdle"
    ) {
      await scheduleBudgetBreachResume({
        db,
        executionHosts,
        runId,
        runKind: runRow.runKind,
        stepId: hitlRow.stepId,
      });
    }

    return NextResponse.json({ ok: true, idempotent: true }, { status: 200 });
  }

  if (outcome.transition === "park-claimed") {
    return executeBudgetPark({
      db,
      executionHosts,
      runRow,
      runId,
      hitlRequestId,
      startedAt,
      actor: args.actor,
      decision,
      outcome,
    });
  }

  if (outcome.transition === "abandoned") {
    if (
      decision.optionId === "abandon" &&
      decision.dropWorkspace &&
      availabilityContext.hasOwnedWorkspace
    ) {
      try {
        await dropWorkbench(runId);
      } catch (err) {
        log.warn(
          {
            runId,
            hitlRequestId,
            err: err instanceof Error ? err.message : String(err),
          },
          "budget_breach dropWorkspace failed after abandon; TTL cleanup remains available",
        );
      }
    }

    log.info(
      {
        runId,
        hitlRequestId,
        optionId: decision.optionId,
        dropRequested:
          decision.optionId === "abandon" ? decision.dropWorkspace : false,
        latencyMs: Date.now() - startedAt,
      },
      "budget_breach abandoned — run Failed",
    );

    return NextResponse.json(
      { ok: true, runStatus: "Failed" },
      { status: 200 },
    );
  }

  await scheduleBudgetBreachResume({
    db,
    executionHosts,
    runId,
    runKind: runRow.runKind,
    stepId: hitlRow.stepId,
  });
  log.info(
    {
      runId,
      hitlRequestId,
      optionId: decision.optionId,
      scope,
      meter,
      previousLimit: breach.limit,
      newLimit: decision.optionId === "raise" ? decision.newLimit : null,
      runKind: runRow.runKind,
      latencyMs: Date.now() - startedAt,
    },
    "budget_breach raised — resuming",
  );

  return NextResponse.json(
    { ok: true, runStatus: "NeedsInput", state: "resume-in-progress" },
    { status: 202 },
  );
}
