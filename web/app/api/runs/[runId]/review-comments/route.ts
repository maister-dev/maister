import "server-only";

import type { NodePgDatabase } from "drizzle-orm/node-postgres";
import type { DiffLineIndex } from "@/lib/diff/line-index";

import { NextRequest, NextResponse } from "next/server";
import pino from "pino";
import { z } from "zod";

import { runUnavailableTo404 } from "../workbench-lifecycle/route-utils";

import { sharedRunById } from "@/lib/agent-conversations/shared-run";
import { requireActiveSession, requireProjectAction } from "@/lib/authz";
import { assertRunKnowledgeDisclosure } from "@/lib/brain/knowledge-run-disclosure";
import { getDb } from "@/lib/db/client";
import * as schema from "@/lib/db/schema";
import { runs } from "@/lib/db/schema";
import { isMaisterError, MaisterError } from "@/lib/errors";
import {
  authorizeProjectScratchRun,
  unavailableScratchRun,
} from "@/lib/scratch-runs/visibility";
import { imageRevisionAnchor } from "@/lib/media-review/image-anchor";
import { readImageFeedbackTarget } from "@/lib/media-review/image-feedback-target";
import { extractAnchorContent } from "@/lib/review-comments/anchor";
import { httpStatusForCode, toCommentDto } from "@/lib/review-comments/dto";
import {
  computeReviewDiff,
  placementOf,
  reviewCommentScopeOrDefault,
} from "@/lib/review-comments/run-diff-source";
import {
  createReply,
  createImageRoot,
  createRoot,
  listThreads,
} from "@/lib/review-comments/service";
import { authorizeRunMediaReader } from "@/lib/services/workspace-media";
import { assertInteractiveLaunchOrigin } from "@/lib/tasks/launch-http";

// ADR-072 review-comment routes (GET list+placement, POST root|reply). Thin
// handlers: zod parse, authz (projectId always derived from the run row),
// ONE diff computation per request (`run-diff-source.ts` — shared with the
// run-detail layout's gate panel), service call, MaisterError→HTTP map.
// The open-review-gate guard and thread integrity live in the service.

const log = pino({
  name: "api-review-comments",
  level: process.env.LOG_LEVEL ?? "info",
});

type RouteParams = { params: Promise<{ runId: string }> };

type RunRow = typeof runs.$inferSelect;

// Body is a shape-discriminated STRICT union (OpenAPI PostReviewCommentBody):
// a mixed root+reply payload fails BOTH branches, and a client-sent
// lineContent is an unknown key — the server extracts it from the diff.
const rootBodySchema = z
  .object({
    filePath: z.string().min(1),
    side: z.enum(["old", "new"]),
    line: z.number().int().min(1),
    body: z.string().min(1).max(10_000),
  })
  .strict();

const replyBodySchema = z
  .object({
    parentId: z.string().guid(),
    body: z.string().min(1).max(10_000),
  })
  .strict();

const imageRootBodySchema = z.strictObject({
  intentKey: z.uuid(),
  anchor: imageRevisionAnchor,
  body: z.string().trim().min(1).max(4_000),
});

const postBodySchema = z.union([rootBodySchema, replyBodySchema, imageRootBodySchema]);

function errorResponse(
  err: unknown,
  ctx: { runId: string; method: "GET" | "POST" },
): NextResponse {
  const unavailable = runUnavailableTo404(err);

  if (unavailable) {
    log.warn(
      { code: "PRECONDITION", reason: "run_unavailable", status: 404 },
      "review-comments error",
    );

    return unavailable;
  }
  if (isMaisterError(err)) {
    const status = httpStatusForCode(err.code);

    log.warn(
      { ...ctx, code: err.code, message: err.message, status },
      "review-comments error",
    );

    return NextResponse.json(
      { code: err.code, message: err.message },
      { status },
    );
  }
  const message = err instanceof Error ? err.message : String(err);

  log.error({ ...ctx, err: message }, "review-comments unhandled error");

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

export async function GET(
  req: NextRequest,
  { params }: RouteParams,
): Promise<NextResponse> {
  const { runId } = await params;

  try {
    const user = await requireActiveSession();

    const scope = reviewCommentScopeOrDefault(
      req.nextUrl.searchParams.get("scope"),
    );

    const dbh = db();
    const run = await loadRun(dbh, runId);

    if (!run) {
      throw unavailableScratchRun();
    }

    if (run.runKind === "scratch") {
      await authorizeProjectScratchRun(dbh, runId, user.id, "readBoard", {
        authMode: "session",
      });
    } else {
      await requireProjectAction(run.projectId, "readBoard");
    }
    const recipient = { kind: "user" as const, userId: user.id };

    await assertRunKnowledgeDisclosure(dbh, recipient, runId);

    let threads = await listThreads(dbh, runId);
    if (threads.some(({ root }) => root.imageAnchor)) {
      try {
        await dbh.transaction(authorizeRunMediaReader(runId, user.id));
      } catch (error) {
        if (!isMaisterError(error) || error.details?.reason !== "resource_unavailable") throw error;
        threads = threads.filter(({ root }) => !root.imageAnchor);
      }
    }

    if (threads.length === 0) {
      return NextResponse.json({ threads: [] });
    }

    // NOT status-gated: thread history stays visible after the gate closes,
    // like the diff. When the diff source is gone (GC'd worktree, terminal
    // run) the snapshot still renders — every placement degrades to
    // "outdated" instead of failing the read.
    let diffIndex: DiffLineIndex | null = null;

    try {
      diffIndex = await computeReviewDiff(dbh, run, scope);
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);

      log.warn(
        { runId, err: message },
        "diff unavailable — placements degrade to outdated",
      );
    }

    await assertRunKnowledgeDisclosure(dbh, recipient, runId);

    return NextResponse.json({
      threads: threads.map((thread) => ({
        root: toCommentDto(thread.root),
        placement: placementOf(diffIndex, thread.root),
        replies: thread.replies.map(toCommentDto),
      })),
    });
  } catch (err) {
    return errorResponse(err, { runId, method: "GET" });
  }
}

export async function POST(
  req: NextRequest,
  { params }: RouteParams,
): Promise<NextResponse> {
  const { runId } = await params;

  try {
    // Auth-first: authenticate before parsing input or touching resources so
    // unauthenticated callers receive 401 rather than 400/404; project
    // membership is enforced once projectId is derived from the run row.
    const sessionUser = await requireActiveSession();

    let body: z.infer<typeof postBodySchema>;

    try {
      body = postBodySchema.parse(await req.json());
    } catch (err) {
      throw new MaisterError(
        "CONFIG",
        `invalid review-comment body: ${(err as Error).message}`,
      );
    }

    const scope = reviewCommentScopeOrDefault(
      req.nextUrl.searchParams.get("scope"),
    );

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

    if (scope !== "review") {
      throw new MaisterError(
        "PRECONDITION",
        "review comments can be created only from the current review source",
      );
    }

    const actor = {
      userId: sessionUser.id,
      label: sessionUser.name ?? sessionUser.email ?? sessionUser.id,
    };

    if ("parentId" in body) {
      const created = await createReply(dbh, actor, runId, {
        parentId: body.parentId,
        body: body.body,
      });

      await assertRunKnowledgeDisclosure(dbh, recipient, runId);

      return NextResponse.json(
        { comment: toCommentDto(created) },
        { status: 201 },
      );
    }

    if ("anchor" in body) {
      assertInteractiveLaunchOrigin(req);
      await readImageFeedbackTarget(dbh, { runId, userId: sessionUser.id, anchor: body.anchor }, req.signal);
      const result = await createImageRoot(dbh, actor, { id: runId, projectId: run.projectId }, body);

      return NextResponse.json({ comment: toCommentDto(result.comment) }, { status: result.replayed ? 200 : 201 });
    }

    const diffIndex = await computeReviewDiff(dbh, run, scope);
    const extraction = extractAnchorContent(diffIndex, {
      filePath: body.filePath,
      side: body.side,
      line: body.line,
    });

    if (!extraction.ok) {
      throw new MaisterError(
        "PRECONDITION",
        `anchor validation failed (${extraction.reason})`,
      );
    }

    const created = await createRoot(dbh, actor, runId, {
      filePath: body.filePath,
      side: body.side,
      line: body.line,
      lineContent: extraction.lineContent,
      body: body.body,
    });

    await assertRunKnowledgeDisclosure(dbh, recipient, runId);

    return NextResponse.json(
      { comment: toCommentDto(created) },
      { status: 201 },
    );
  } catch (err) {
    return errorResponse(err, { runId, method: "POST" });
  }
}
