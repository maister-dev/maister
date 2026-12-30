import "server-only";

import { and, eq } from "drizzle-orm";
import { NextRequest, NextResponse } from "next/server";
import pino from "pino";
import { z } from "zod";

import { runUnavailableTo404 } from "../workbench-lifecycle/route-utils";

import { requireActiveSession, requireProjectAction } from "@/lib/authz";
import { getDb } from "@/lib/db/client";
import type { ExecutionDbTransaction } from "@/lib/execution-host/db";
import * as schemaModule from "@/lib/db/schema";
import { isMaisterError, MaisterError } from "@/lib/errors";
import {
  switchDeliveryPolicyToManual,
  type DeliveryPolicy,
} from "@/lib/runs/delivery-policy";
import {
  authorizeProjectScratchRun,
  unavailableScratchRun,
} from "@/lib/scratch-runs/visibility";
import {
  getLatestPrimaryRun,
  isPrimaryExecutionRun,
} from "@/lib/tasks/primary-execution";

const { runs, workspaces } = schemaModule as unknown as Record<string, any>;

const log = pino({
  name: "api-run-delivery-policy",
  level: process.env.LOG_LEVEL ?? "info",
});

type RouteParams = { params: Promise<{ runId: string }> };

const patchBodySchema = z.discriminatedUnion("action", [
  z.object({ action: z.literal("switch_to_manual") }).strict(),
  // ADR-207: whether a confirmed merge of this Run's PR may complete its task.
  z
    .object({
      action: z.literal("set_task_resolution"),
      resolvesTask: z.boolean(),
    })
    .strict(),
]);

function httpStatusForCode(code: string): number {
  switch (code) {
    case "UNAUTHENTICATED":
      return 401;
    case "UNAUTHORIZED":
    case "PASSWORD_CHANGE_REQUIRED":
    case "ACCOUNT_INACTIVE":
      return 403;
    case "CONFIG":
      return 422;
    case "PRECONDITION":
    case "CONFLICT":
      return 409;
    default:
      return 500;
  }
}

function errorResponse(err: unknown, runId: string): NextResponse {
  const unavailable = runUnavailableTo404(err);

  if (unavailable) return unavailable;
  if (isMaisterError(err)) {
    return NextResponse.json(
      { code: err.code, message: err.message, details: err.details },
      { status: httpStatusForCode(err.code) },
    );
  }

  log.error(
    { runId, err: err instanceof Error ? err.message : String(err) },
    "run delivery policy API error",
  );

  return NextResponse.json(
    { code: "CRASH", message: "internal error" },
    { status: 500 },
  );
}

// Canonical lock helper (workspaces -> runs): matches claimWorkspacePromotion,
// finalizeWorkspaceDelivery, finalizePullRequest, workbench-lifecycle/claims,
// and sync-target so cancellation / task-resolution never AB-BA deadlock (R02).
async function lockOwningWorkspaceForUpdate(
  tx: ExecutionDbTransaction,
  runId: string,
): Promise<{ promotionState: string | null; prNumber: number | null } | null> {
  const [observed] = await tx
    .select({
      workspaceMode: runs.workspaceMode,
      agentWorkspace: runs.agentWorkspace,
      rootRunId: runs.rootRunId,
    })
    .from(runs)
    .where(eq(runs.id, runId));

  if (
    observed?.workspaceMode === "shared" &&
    observed.agentWorkspace === "worktree" &&
    observed.rootRunId
  ) {
    const [shared] = await tx
      .select({ id: workspaces.id })
      .from(workspaces)
      .innerJoin(runs, eq(runs.id, workspaces.runId))
      .where(
        and(
          eq(runs.rootRunId, observed.rootRunId),
          eq(runs.workspaceMode, "shared"),
          eq(runs.agentWorkspace, "worktree"),
        ),
      );

    if (!shared) return null;

    const [locked] = await tx
      .select({
        promotionState: workspaces.promotionState,
        prNumber: workspaces.prNumber,
      })
      .from(workspaces)
      .where(eq(workspaces.id, shared.id))
      .for("update");

    return locked ?? null;
  }

  const [locked] = await tx
    .select({
      promotionState: workspaces.promotionState,
      prNumber: workspaces.prNumber,
    })
    .from(workspaces)
    .where(eq(workspaces.runId, runId))
    .for("update");

  return locked ?? null;
}

// The flag rendered into a PR body (closing reference) must never change after
// delivery starts; locking workspace -> run serializes it against promote without deadlocks.
async function setTaskResolution(
  runId: string,
  resolvesTask: boolean,
): Promise<DeliveryPolicy> {
  const db = getDb();

  return db.transaction(async (tx) => {
    const workspace = await lockOwningWorkspaceForUpdate(tx, runId);

    const [run] = await tx
      .select({
        taskId: runs.taskId,
        runKind: runs.runKind,
        executionRole: runs.executionRole,
        deliveryPolicySnapshot: runs.deliveryPolicySnapshot,
      })
      .from(runs)
      .where(eq(runs.id, runId))
      .for("update");

    if (!run?.taskId) {
      throw new MaisterError("PRECONDITION", "run has no task to resolve", {
        details: { reason: "run_has_no_task" },
      });
    }

    if (!isPrimaryExecutionRun(run)) {
      throw new MaisterError(
        "PRECONDITION",
        "only a primary task run can configure task resolution",
        { details: { reason: "auxiliary_run_cannot_resolve_task" } },
      );
    }

    const latestPrimary = await getLatestPrimaryRun(run.taskId, tx);

    if (!latestPrimary || latestPrimary.id !== runId) {
      throw new MaisterError(
        "CONFLICT",
        "superseded attempt cannot configure task resolution",
        { details: { reason: "superseded_attempt_cannot_resolve_task" } },
      );
    }

    if (
      workspace &&
      (workspace.promotionState === "claiming" ||
        workspace.promotionState === "done" ||
        workspace.prNumber !== null)
    ) {
      throw new MaisterError(
        "CONFLICT",
        "delivery already started; task resolution is frozen",
        { details: { reason: "delivery_already_started" } },
      );
    }

    const deliveryPolicy = {
      ...(run.deliveryPolicySnapshot as DeliveryPolicy),
      resolvesTask,
    };

    await tx
      .update(runs)
      .set({ deliveryPolicySnapshot: deliveryPolicy })
      .where(eq(runs.id, runId));
    log.info({ runId, resolvesTask }, "run task resolution recorded");

    return deliveryPolicy;
  });
}

export async function PATCH(
  req: NextRequest,
  { params }: RouteParams,
): Promise<NextResponse> {
  const { runId } = await params;

  try {
    const user = await requireActiveSession();

    const db = getDb() as any;
    const rows = await db
      .select({
        id: runs.id,
        projectId: runs.projectId,
        runKind: runs.runKind,
        status: runs.status,
        deliveryPolicySnapshot: runs.deliveryPolicySnapshot,
      })
      .from(runs)
      .where(eq(runs.id, runId));
    const row = rows[0] as
      | {
          id: string;
          projectId: string | null;
          runKind: string;
          status: string;
          deliveryPolicySnapshot: DeliveryPolicy | null;
        }
      | undefined;

    if (!row || !row.projectId) {
      throw unavailableScratchRun();
    }

    if (row.runKind === "scratch") {
      await authorizeProjectScratchRun(db, runId, user.id, "promoteRun", {
        authMode: "session",
      });
    } else {
      await requireProjectAction(row.projectId, "promoteRun");
    }

    let body: z.infer<typeof patchBodySchema>;

    try {
      body = patchBodySchema.parse(await req.json());
    } catch (err) {
      throw new MaisterError(
        "CONFIG",
        `invalid PATCH body: ${err instanceof Error ? err.message : String(err)}`,
      );
    }

    if (body.action === "set_task_resolution") {
      const deliveryPolicy = await setTaskResolution(runId, body.resolvesTask);

      return NextResponse.json({ ok: true, runId, deliveryPolicy });
    }

    // Serialize cancellation against concurrent promotion claim acquisition
    // in canonical lock order (workspaces FOR UPDATE -> runs FOR UPDATE) so a
    // 200 cancellation can never race an already-claiming publication or AB-BA
    // deadlock with finalizeWorkspaceDelivery / sync-target (R02 / EDGE-DAD-02).
    const nextPolicy = await getDb().transaction(async (tx) => {
      const workspace = await lockOwningWorkspaceForUpdate(tx, runId);
      const [liveRun] = await tx
        .select({
          id: runs.id,
          status: runs.status,
          deliveryPolicySnapshot: runs.deliveryPolicySnapshot,
        })
        .from(runs)
        .where(eq(runs.id, runId))
        .for("update");

      if (
        !liveRun ||
        liveRun.status !== "Review" ||
        liveRun.deliveryPolicySnapshot?.trigger !== "auto_on_ready"
      ) {
        throw new MaisterError(
          "CONFLICT",
          `run ${runId} is not waiting for auto delivery cancellation`,
        );
      }

      if (
        workspace &&
        (workspace.promotionState === "claiming" ||
          workspace.promotionState === "done" ||
          workspace.prNumber !== null)
      ) {
        throw new MaisterError(
          "CONFLICT",
          "delivery already started; automatic publication can no longer be canceled",
          { details: { reason: "delivery_already_started" } },
        );
      }

      const switched = switchDeliveryPolicyToManual(
        liveRun.deliveryPolicySnapshot as DeliveryPolicy,
      );

      await tx
        .update(runs)
        .set({ deliveryPolicySnapshot: switched })
        .where(eq(runs.id, runId));

      return switched;
    });

    log.info(
      { runId, projectId: row.projectId, deliveryPolicy: nextPolicy },
      "run delivery policy switched to manual",
    );

    return NextResponse.json({ ok: true, runId, deliveryPolicy: nextPolicy });
  } catch (err) {
    return errorResponse(err, runId);
  }
}
