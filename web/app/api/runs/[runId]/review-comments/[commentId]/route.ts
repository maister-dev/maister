import "server-only";

import type { NodePgDatabase } from "drizzle-orm/node-postgres";

import { NextRequest, NextResponse } from "next/server";
import pino from "pino";
import { z } from "zod";

import { runUnavailableTo404 } from "../../workbench-lifecycle/route-utils";

import { sharedRunById } from "@/lib/agent-conversations/shared-run";
import { requireActiveSession, requireProjectAction } from "@/lib/authz";
import { assertRunKnowledgeDisclosure } from "@/lib/brain/knowledge-run-disclosure";
import { getDb } from "@/lib/db/client";
import * as schema from "@/lib/db/schema";
import { runs } from "@/lib/db/schema";
import { isMaisterError, MaisterError } from "@/lib/errors";
import { httpStatusForCode, toCommentDto } from "@/lib/review-comments/dto";
import { editBody, remove, setStatus } from "@/lib/review-comments/service";
import {
  authorizeProjectScratchRun,
  unavailableScratchRun,
} from "@/lib/scratch-runs/visibility";

// ADR-072 review-comment item routes (PATCH edit|resolve, DELETE). Thin
// handlers: zod parse, authz (projectId always derived from the run row),
// service call, MaisterError→HTTP map. The open-review-gate guard, author
// rules, and root-only resolve live in the service; its null return is
// not-found semantics (unknown commentId or row.run_id !== runId) → bare 404.
// Neither method touches the diff pipeline.

const log = pino({
  name: "api-review-comment-item",
  level: process.env.LOG_LEVEL ?? "info",
});

type RouteParams = { params: Promise<{ runId: string; commentId: string }> };

type RunRow = typeof runs.$inferSelect;

// Strict union (OpenAPI PatchReviewCommentBody): exactly one of {body} (edit)
// or {status} (resolve/re-open) — a mixed, empty, or unknown-keyed payload
// fails BOTH branches → 400.
const editBodySchema = z
  .object({ body: z.string().min(1).max(10_000) })
  .strict();

const setStatusSchema = z
  .object({ status: z.enum(["open", "resolved"]) })
  .strict();

const patchBodySchema = z.union([editBodySchema, setStatusSchema]);

function errorResponse(
  err: unknown,
  ctx: { runId: string; commentId: string; method: "PATCH" | "DELETE" },
): NextResponse {
  const unavailable = runUnavailableTo404(err);

  if (unavailable) {
    log.warn(
      { code: "PRECONDITION", reason: "run_unavailable", status: 404 },
      "review-comment item error",
    );

    return unavailable;
  }
  if (isMaisterError(err)) {
    const status = httpStatusForCode(err.code);

    log.warn(
      { ...ctx, code: err.code, message: err.message, status },
      "review-comment item error",
    );

    return NextResponse.json(
      { code: err.code, message: err.message },
      { status },
    );
  }
  const message = err instanceof Error ? err.message : String(err);

  log.error({ ...ctx, err: message }, "review-comment item unhandled error");

  return NextResponse.json(
    { code: "CRASH", message: "internal error" },
    { status: 500 },
  );
}

function db(): NodePgDatabase<typeof schema> {
  return getDb();
}

async function loadRun(
  dbh: NodePgDatabase<typeof schema>,
  runId: string,
): Promise<(RunRow & { projectId: string }) | null> {
  const rows = await dbh.select().from(runs).where(sharedRunById(runId));
  const run = rows[0];

  // Review comments exist only on project (flow) runs; a project-less
  // local-package assistant run (ADR-097) is not addressable here → not-found.
  if (!run || !run.projectId) return null;

  return { ...run, projectId: run.projectId };
}

export async function PATCH(
  req: NextRequest,
  { params }: RouteParams,
): Promise<NextResponse> {
  const { runId, commentId } = await params;

  let body: z.infer<typeof patchBodySchema>;

  try {
    body = patchBodySchema.parse(await req.json());
  } catch (err) {
    return errorResponse(
      new MaisterError(
        "CONFIG",
        `invalid review-comment patch body: ${(err as Error).message}`,
      ),
      { runId, commentId, method: "PATCH" },
    );
  }

  try {
    // Auth-first: authenticate before any resource lookup so unauthenticated
    // callers cannot probe run existence; project membership is enforced once
    // projectId is derived from the run row.
    const sessionUser = await requireActiveSession();

    const dbh = db();
    const run = await loadRun(dbh, runId);

    if (!run) {
      throw unavailableScratchRun();
    }

    if (run.runKind === "scratch") {
      await authorizeProjectScratchRun(
        dbh,
        runId,
        sessionUser.id,
        "answerHitl",
        { authMode: "session" },
      );
    } else {
      await requireProjectAction(run.projectId, "answerHitl");
    }
    const recipient = { kind: "user" as const, userId: sessionUser.id };

    await assertRunKnowledgeDisclosure(dbh, recipient, runId);

    const actor = {
      userId: sessionUser.id,
      label: sessionUser.name ?? sessionUser.email ?? sessionUser.id,
    };

    const updated =
      "body" in body
        ? await editBody(dbh, actor, runId, commentId, body.body)
        : await setStatus(dbh, actor, runId, commentId, body.status);

    if (!updated) {
      return NextResponse.json({ message: "not found" }, { status: 404 });
    }

    await assertRunKnowledgeDisclosure(dbh, recipient, runId);

    return NextResponse.json({ comment: toCommentDto(updated) });
  } catch (err) {
    return errorResponse(err, { runId, commentId, method: "PATCH" });
  }
}

export async function DELETE(
  _req: NextRequest,
  { params }: RouteParams,
): Promise<NextResponse> {
  const { runId, commentId } = await params;

  try {
    const sessionUser = await requireActiveSession();

    const dbh = db();
    const run = await loadRun(dbh, runId);

    if (!run) {
      throw unavailableScratchRun();
    }

    if (run.runKind === "scratch") {
      await authorizeProjectScratchRun(
        dbh,
        runId,
        sessionUser.id,
        "answerHitl",
        { authMode: "session" },
      );
    } else {
      await requireProjectAction(run.projectId, "answerHitl");
    }

    const actor = {
      userId: sessionUser.id,
      label: sessionUser.name ?? sessionUser.email ?? sessionUser.id,
    };

    const removed = await remove(dbh, actor, runId, commentId);

    if (!removed) {
      return NextResponse.json({ message: "not found" }, { status: 404 });
    }

    return new NextResponse(null, { status: 204 });
  } catch (err) {
    return errorResponse(err, { runId, commentId, method: "DELETE" });
  }
}
