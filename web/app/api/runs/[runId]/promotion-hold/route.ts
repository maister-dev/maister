import "server-only";

import type { PromotionHold } from "@/lib/auto-promotion/types";

import { and, eq, inArray } from "drizzle-orm";
import { NextRequest, NextResponse } from "next/server";
import pino from "pino";
import { z } from "zod";

import { runUnavailableTo404 } from "../workbench-lifecycle/route-utils";

import { requireActiveSession, requireProjectAction } from "@/lib/authz";
import { getDb } from "@/lib/db/client";
import type { ExecutionDbTransaction } from "@/lib/execution-host/db";
import * as schemaModule from "@/lib/db/schema";
import { isMaisterError, MaisterError } from "@/lib/errors";
import { LIVE_EVALUATION_STUDY_STATUSES } from "@/lib/evaluations/membership";
import {
  authorizeProjectScratchRun,
  unavailableScratchRun,
} from "@/lib/scratch-runs/visibility";

// ADR-126 §4.8: pause/resume a run's auto-promotion. Pure DB (no downstream
// side-effect) — authz is the same project action that could promote manually
// (D-9). No ext/MCP mirror in v1.

const { evaluationParticipants, evaluationStudies, runs, workspaces } =
  schemaModule as unknown as Record<string, any>;

const log = pino({
  name: "api-run-promotion-hold",
  level: process.env.LOG_LEVEL ?? "info",
});

type RouteParams = { params: Promise<{ runId: string }> };

const putBodySchema = z
  .object({ reason: z.string().trim().min(1).max(500).optional() })
  .strict();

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
    "run promotion-hold API error",
  );

  return NextResponse.json(
    { code: "CRASH", message: "internal error" },
    { status: 500 },
  );
}

async function loadAndAuthorizeRunProjectId(
  db: any,
  runId: string,
  userId: string,
): Promise<string> {
  const rows = await db
    .select({ id: runs.id, projectId: runs.projectId, runKind: runs.runKind })
    .from(runs)
    .where(eq(runs.id, runId));

  if (!rows[0] || !rows[0].projectId) {
    throw unavailableScratchRun();
  }

  if (rows[0].runKind === "scratch") {
    await authorizeProjectScratchRun(db, runId, userId, "promoteRun", {
      authMode: "session",
    });
  } else {
    await requireProjectAction(rows[0].projectId as string, "promoteRun");
  }

  return rows[0].projectId as string;
}

// ADR-146 D15: an `evaluation_study`-sourced hold is owned by the study, not the
// user — refuse to overwrite (PUT would downgrade it to `user`, making a later
// DELETE trivially clear it) or clear it while the owning study is still live.
// The study is derived through the launched participant row (never trusted from
// the hold payload); once every owning study is decided/archived the hold clears
// like any other. Guards BOTH mutation verbs at their shared choke point.
async function assertEvaluationHoldMutable(
  db: any,
  runId: string,
): Promise<void> {
  const [row] = await db
    .select({ promotionHold: runs.promotionHold })
    .from(runs)
    .where(eq(runs.id, runId));
  const hold = row?.promotionHold as PromotionHold | null;

  if (hold?.source !== "evaluation_study") return;

  const [liveParticipant] = await db
    .select({ studyId: evaluationParticipants.studyId })
    .from(evaluationParticipants)
    .innerJoin(
      evaluationStudies,
      eq(evaluationStudies.id, evaluationParticipants.studyId),
    )
    .where(
      and(
        eq(evaluationParticipants.runId, runId),
        eq(evaluationParticipants.sourceType, "launched"),
        inArray(evaluationStudies.status, [...LIVE_EVALUATION_STUDY_STATUSES]),
      ),
    )
    .limit(1);

  if (liveParticipant) {
    throw new MaisterError(
      "CONFLICT",
      `promotion hold is owned by live evaluation study ${liveParticipant.studyId} — decide or archive the study before releasing the run`,
    );
  }
}

export async function PUT(
  req: NextRequest,
  { params }: RouteParams,
): Promise<NextResponse> {
  const { runId } = await params;

  try {
    // Auth-first: authenticate + resolve + authorize BEFORE touching the request
    // body, so an unauthenticated caller gets 401/403 and can never probe the body
    // schema or force body parsing via a validation error (mirrors settings PATCH).
    const user = await requireActiveSession();

    const db = getDb() as any;
    const projectId = await loadAndAuthorizeRunProjectId(db, runId, user.id);

    let body: z.infer<typeof putBodySchema>;

    try {
      body = putBodySchema.parse(await req.json().catch(() => ({})));
    } catch (err) {
      throw new MaisterError(
        "CONFIG",
        `invalid PUT body: ${err instanceof Error ? err.message : String(err)}`,
      );
    }

    // Idempotent: a re-PUT overwrites the reason but keeps source:'user'.
    // Serialized in canonical lock order (workspaces FOR UPDATE -> runs FOR UPDATE)
    // so a hold cannot succeed after automatic publication has already claimed
    // and cannot AB-BA deadlock with promote/finalize/sync (R02 / EDGE-DAD-02).
    const hold: PromotionHold = {
      source: "user",
      ...(body.reason ? { reason: body.reason } : {}),
      createdAt: new Date().toISOString(),
    };

    await getDb().transaction(async (tx: ExecutionDbTransaction) => {
      const [observed] = await tx
        .select({
          workspaceMode: runs.workspaceMode,
          agentWorkspace: runs.agentWorkspace,
          rootRunId: runs.rootRunId,
        })
        .from(runs)
        .where(eq(runs.id, runId));

      let workspace: { promotionState: string | null } | undefined;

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

        if (shared) {
          [workspace] = await tx
            .select({ promotionState: workspaces.promotionState })
            .from(workspaces)
            .where(eq(workspaces.id, shared.id))
            .for("update");
        }
      } else {
        [workspace] = await tx
          .select({ promotionState: workspaces.promotionState })
          .from(workspaces)
          .where(eq(workspaces.runId, runId))
          .for("update");
      }

      const [liveRun] = await tx
        .select({ id: runs.id })
        .from(runs)
        .where(eq(runs.id, runId))
        .for("update");

      if (!liveRun) {
        throw unavailableScratchRun();
      }

      await assertEvaluationHoldMutable(tx, runId);

      if (
        workspace &&
        (workspace.promotionState === "claiming" ||
          workspace.promotionState === "done")
      ) {
        throw new MaisterError(
          "CONFLICT",
          "delivery already started; promotion hold cannot interrupt active publication",
          { details: { reason: "delivery_already_started" } },
        );
      }

      await tx
        .update(runs)
        .set({ promotionHold: hold })
        .where(eq(runs.id, runId));
    });

    log.info({ runId, projectId }, "auto-promotion hold set");

    return NextResponse.json({ hold });
  } catch (err) {
    return errorResponse(err, runId);
  }
}

export async function DELETE(
  _req: NextRequest,
  { params }: RouteParams,
): Promise<NextResponse> {
  const { runId } = await params;

  try {
    const user = await requireActiveSession();

    const db = getDb();
    const projectId = await loadAndAuthorizeRunProjectId(db, runId, user.id);

    // Clears a user/system/launch hold atomically under runs FOR UPDATE so an
    // evaluation_study hold cannot race into place between check and clear (S05).
    await db.transaction(async (tx: ExecutionDbTransaction) => {
      const [liveRun] = await tx
        .select({ id: runs.id })
        .from(runs)
        .where(eq(runs.id, runId))
        .for("update");

      if (!liveRun) {
        throw unavailableScratchRun();
      }

      await assertEvaluationHoldMutable(tx, runId);

      await tx
        .update(runs)
        .set({ promotionHold: null })
        .where(eq(runs.id, runId));
    });

    log.info({ runId, projectId }, "auto-promotion hold cleared");

    return NextResponse.json({ ok: true, cleared: true });
  } catch (err) {
    return errorResponse(err, runId);
  }
}
