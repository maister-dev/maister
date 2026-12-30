import "server-only";

import { and, eq, isNull } from "drizzle-orm";
import { NextRequest, NextResponse } from "next/server";
import pino from "pino";
import { z } from "zod";

import { runUnavailableTo404 } from "../../../workbench-lifecycle/route-utils";

import { sharedRunById } from "@/lib/agent-conversations/shared-run";
import { requireActiveSession, requireProjectAction } from "@/lib/authz";
import {
  authorizeProjectScratchRun,
  unavailableScratchRun,
} from "@/lib/scratch-runs/visibility";
import { getDb } from "@/lib/db/client";
import * as schemaModule from "@/lib/db/schema";
import { isMaisterError, MaisterError } from "@/lib/errors";
import {
  assertReviewFeedbackPresent,
  buildReviewFeedbackPreview,
} from "@/lib/review-comments/feedback-packet";
import { authorizeReviewFeedback } from "@/lib/services/human-hitl-authority";
import { assertNoActiveGateChatTurn } from "@/lib/services/gate-chat";

// FIXME(any): dual drizzle-orm peer-dep variants.
const { hitlRequests, runs } = schemaModule as unknown as Record<string, any>;

// FIXME(any): route tests use a minimal drizzle-like fake DB.
type Db = any;

const log = pino({
  name: "api-review-feedback-preview",
  level: process.env.LOG_LEVEL ?? "info",
});

const bodySchema = z.object({ response: z.unknown() }).strict();

type RouteParams = {
  params: Promise<{ runId: string; hitlRequestId: string }>;
};

function statusForCode(code: string): number {
  switch (code) {
    case "UNAUTHENTICATED":
      return 401;
    case "UNAUTHORIZED":
    case "PASSWORD_CHANGE_REQUIRED":
    case "ACCOUNT_INACTIVE":
      return 403;
    case "NEEDS_INPUT":
      return 422;
    case "CONFIG":
      return 400;
    case "PRECONDITION":
    case "CONFLICT":
      return 409;
    case "EXECUTOR_UNAVAILABLE":
      return 503;
    case "ACP_PROTOCOL":
      return 502;
    default:
      return 500;
  }
}

function errorResponse(
  err: unknown,
  ids: { runId: string; hitlRequestId: string },
): NextResponse {
  const unavailable = runUnavailableTo404(err);

  if (unavailable) return unavailable;
  if (isMaisterError(err)) {
    const reason =
      typeof err.details?.reason === "string" ? err.details.reason : undefined;

    return NextResponse.json(
      {
        code: err.code,
        message: err.message,
        ...(reason ? { details: { reason } } : {}),
      },
      { status: statusForCode(err.code) },
    );
  }

  log.error(
    {
      ...ids,
      err: err instanceof Error ? err.message : String(err),
    },
    "review feedback preview failed",
  );

  return NextResponse.json(
    { code: "CRASH", message: "internal error" },
    { status: 500 },
  );
}

export async function POST(
  req: NextRequest,
  { params }: RouteParams,
): Promise<NextResponse> {
  const { runId, hitlRequestId } = await params;

  try {
    const user = await requireActiveSession();

    const db = getDb() as Db;
    const runRows = await db.select().from(runs).where(sharedRunById(runId));
    const run = runRows[0];

    if (!run || !run.projectId) {
      throw unavailableScratchRun();
    }
    if (run.runKind === "scratch") {
      await authorizeProjectScratchRun(db, runId, user.id, "answerHitl", {
        authMode: "session",
      });
    } else {
      await requireProjectAction(run.projectId, "answerHitl");
    }

    const parsed = bodySchema.safeParse(await req.json());

    if (!parsed.success || !Object.hasOwn(parsed.data, "response")) {
      throw new MaisterError(
        "CONFIG",
        "preview body must contain only response",
      );
    }

    const hitlRows = await db
      .select()
      .from(hitlRequests)
      .where(
        and(
          eq(hitlRequests.id, hitlRequestId),
          eq(hitlRequests.runId, runId),
          eq(hitlRequests.kind, "human"),
          isNull(hitlRequests.response),
          isNull(hitlRequests.respondedAt),
        ),
      );
    const hitl = hitlRows[0];

    if (!hitl) {
      throw new MaisterError(
        "PRECONDITION",
        "review gate is closed or does not belong to this run",
      );
    }
    if (run.status !== "NeedsInput" && run.status !== "NeedsInputIdle") {
      throw new MaisterError(
        "PRECONDITION",
        `run is not awaiting review feedback (status=${run.status})`,
      );
    }

    const authorize = () => getDb().transaction((tx) =>
      authorizeReviewFeedback(tx, runId, run.projectId, {
        version: 1, answeredVia: "session", ownerUserId: user.id,
      }));
    await authorize();
    await assertNoActiveGateChatTurn(db, hitlRequestId);

    const preview = await buildReviewFeedbackPreview({
      db,
      runId,
      hitlRequestId,
      response: parsed.data.response,
    });

    await authorize();
    assertReviewFeedbackPresent({
      packet: preview.feedback,
      schema: hitl.schema,
      response: parsed.data.response,
    });

    log.debug(
      {
        runId,
        hitlRequestId,
        nodeId: preview.feedback.target.nodeId,
        threadCount: preview.feedback.openThreadIds.length,
        resolvedThreadCount: preview.feedback.resolvedThreadCount,
        gateChatMessageCount: preview.feedback.gateChatMessageCount,
        sourceFingerprint: preview.reviewSource.fingerprint,
        feedbackFingerprint: preview.feedback.fingerprint,
      },
      "review feedback preview created",
    );

    return NextResponse.json(preview, { status: 200 });
  } catch (err) {
    return errorResponse(err, { runId, hitlRequestId });
  }
}
