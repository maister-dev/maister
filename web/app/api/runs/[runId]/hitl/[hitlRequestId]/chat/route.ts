import "server-only";

import { eq } from "drizzle-orm";
import { NextRequest, NextResponse } from "next/server";
import pino from "pino";
import { z } from "zod";

import { runUnavailableTo404 } from "../../../workbench-lifecycle/route-utils";

import {
  dialogueAttachmentMediaErrorResponse,
  parseDialogueMultipartRequest,
  validateDialogueImages,
} from "@/lib/attachments/dialogue-attachments";
import { sharedRunById } from "@/lib/agent-conversations/shared-run";
import { isMultipartContentType } from "@/lib/http/bounded-multipart";
import { assertInteractiveLaunchOrigin } from "@/lib/tasks/launch-http";
import { requireActiveSession, requireProjectAction } from "@/lib/authz";
import { getDb } from "@/lib/db/client";
import { assertRunKnowledgeDisclosure } from "@/lib/brain/knowledge-run-disclosure";
import * as schemaModule from "@/lib/db/schema";
import { isMaisterError } from "@/lib/errors";
import {
  authorizeProjectScratchRun,
  unavailableScratchRun,
} from "@/lib/scratch-runs/visibility";
import { loadActiveRunSession } from "@/lib/runs/active-run-session";
import {
  gateChatAvailability,
  listGateChatMessages,
  sendGateChatTurn,
} from "@/lib/services/gate-chat";

// FIXME(any): dual drizzle-orm peer-dep variants.
const { hitlRequests, runs } = schemaModule as unknown as Record<string, any>;

const log = pino({
  name: "api-hitl-chat",
  level: process.env.LOG_LEVEL ?? "info",
});

type RouteParams = {
  params: Promise<{ runId: string; hitlRequestId: string }>;
};

// X-IDENT: both resource locators are url-params; the body carries ONLY the
// reviewer's message (never templated, never a locator). Empty string is
// allowed only when multipart image attachments are present.
const bodySchema = z.object({
  message: z.string().max(100_000).optional().default(""),
});

function httpStatusForCode(code: string): number {
  switch (code) {
    case "UNAUTHENTICATED":
      return 401;
    case "UNAUTHORIZED":
    case "PASSWORD_CHANGE_REQUIRED":
    case "ACCOUNT_INACTIVE":
      return 403;
    case "CONFIG":
      return 400;
    case "PRECONDITION":
    case "CONFLICT":
      return 409;
    case "CHECKPOINT":
    case "ACP_PROTOCOL":
      return 502;
    case "EXECUTOR_UNAVAILABLE":
      return 503;
    default:
      return 500;
  }
}

async function loadRunAndHitl(
  // FIXME(any): dual drizzle-orm peer-dep variants.
  db: { select: any },
  runId: string,
  hitlRequestId: string,
) {
  const [runRows, hitlRows] = await Promise.all([
    db.select().from(runs).where(sharedRunById(runId)),
    db.select().from(hitlRequests).where(eq(hitlRequests.id, hitlRequestId)),
  ]);

  return { run: runRows[0] ?? null, hitl: hitlRows[0] ?? null };
}

function errorResponse(
  err: unknown,
  ctx: { runId: string; hitlRequestId: string },
): Response {
  const mediaError = dialogueAttachmentMediaErrorResponse(err);

  if (mediaError) return mediaError;
  const unavailable = runUnavailableTo404(err);

  if (unavailable) return unavailable;
  if (isMaisterError(err)) {
    const reason = err.details?.reason;
    const status =
      reason === "payload_too_large" || reason === "json_body_too_large"
        ? 413
        : httpStatusForCode(err.code);
    log.warn(
      { ...ctx, code: err.code, message: err.message },
      "[gate-chat] refused",
    );

    return NextResponse.json(
      {
        code: err.code,
        message: err.message,
        ...(err.details ? { details: err.details } : {}),
      },
      { status },
    );
  }
  const message = err instanceof Error ? err.message : String(err);

  log.error({ ...ctx, err: message }, "[gate-chat] unhandled");

  return NextResponse.json(
    { code: "CRASH", message: "internal error" },
    { status: 500 },
  );
}

export async function GET(
  _req: NextRequest,
  { params }: RouteParams,
): Promise<Response> {
  const { runId, hitlRequestId } = await params;

  try {
    const user = await requireActiveSession();

    const db = getDb();
    const { run, hitl } = await loadRunAndHitl(db, runId, hitlRequestId);

    if (!run) {
      throw unavailableScratchRun();
    }

    // ADR-078: chat transcripts are HITL content — member+ (answerHitl), the
    // same bar as POST; a viewer's panel degrades to its empty initial state.
    if (run.runKind === "scratch") {
      await authorizeProjectScratchRun(db, runId, user.id, "answerHitl", {
        authMode: "session",
      });
    } else {
      await requireProjectAction(run.projectId, "answerHitl");
    }

    if (!hitl || hitl.runId !== runId) {
      return NextResponse.json({ message: "not found" }, { status: 404 });
    }
    await assertRunKnowledgeDisclosure(
      db,
      { kind: "user", userId: user.id },
      runId,
    );

    const activeSession = await loadActiveRunSession(db, runId);
    const availability = gateChatAvailability({
      runStatus: run.status,
      hitlKind: hitl.kind,
      hitlResponse: hitl.response,
      hitlRespondedAt: hitl.respondedAt,
      acpSessionId: activeSession?.acpSessionId ?? null,
    });
    const messages = await listGateChatMessages({ runId, hitlRequestId });

    if (run.runKind === "scratch") {
      await authorizeProjectScratchRun(db, runId, user.id, "answerHitl", {
        authMode: "session",
      });
    } else {
      await requireProjectAction(run.projectId, "answerHitl");
    }
    await assertRunKnowledgeDisclosure(
      db,
      { kind: "user", userId: user.id },
      runId,
    );

    return NextResponse.json({
      runId,
      hitlRequestId,
      availability,
      // DD3: the idle case pays the ~$0.28 respawn — surfaced before the
      // first idle question.
      idleResumeCost: run.status === "NeedsInputIdle",
      messages,
    });
  } catch (err) {
    return errorResponse(err, { runId, hitlRequestId });
  }
}

export async function POST(
  req: NextRequest,
  { params }: RouteParams,
): Promise<Response> {
  const { runId, hitlRequestId } = await params;

  try {
    const user = await requireActiveSession();
    if (isMultipartContentType(req.headers.get("content-type"))) {
      assertInteractiveLaunchOrigin(req);
    }

    const db = getDb();
    const { run, hitl } = await loadRunAndHitl(db, runId, hitlRequestId);

    if (!run) {
      throw unavailableScratchRun();
    }

    if (run.runKind === "scratch") {
      await authorizeProjectScratchRun(db, runId, user.id, "answerHitl", {
        authMode: "session",
      });
    } else {
      await requireProjectAction(run.projectId, "answerHitl");
    }

    if (!hitl || hitl.runId !== runId) {
      return NextResponse.json({ message: "not found" }, { status: 404 });
    }
    await assertRunKnowledgeDisclosure(
      db,
      { kind: "user", userId: user.id },
      runId,
    );

    const { payload, files } = await parseDialogueMultipartRequest(
      req,
      (raw) => {
        const parsed = bodySchema.safeParse(raw);

        if (!parsed.success) {
          return null;
        }

        return parsed.data;
      },
    );

    if (
      !payload ||
      (payload.message.trim().length === 0 && files.length === 0)
    ) {
      return NextResponse.json(
        { code: "CONFIG", message: "invalid body — expected {message}" },
        { status: 400 },
      );
    }

    const { images } = await validateDialogueImages(files, req.signal);

    if (images.length > 0) {
      if (run.runKind === "scratch") {
        await authorizeProjectScratchRun(db, runId, user.id, "answerHitl", {
          authMode: "session",
        });
      } else {
        await requireProjectAction(run.projectId, "answerHitl");
      }
      await assertRunKnowledgeDisclosure(
        db,
        { kind: "user", userId: user.id },
        runId,
      );
    }

    const result = await sendGateChatTurn({
      runId,
      hitlRequestId,
      message: payload.message,
      attachments: images,
      actorUserId: user.id,
      actorLabel: user.name ?? user.email ?? "user",
    });

    if (run.runKind === "scratch") {
      await authorizeProjectScratchRun(db, runId, user.id, "answerHitl", {
        authMode: "session",
      });
    } else {
      await requireProjectAction(run.projectId, "answerHitl");
    }
    await assertRunKnowledgeDisclosure(
      db,
      { kind: "user", userId: user.id },
      runId,
    );

    return NextResponse.json({
      runId,
      hitlRequestId,
      userMessage: result.userMessage,
      agentMessage: result.agentMessage,
      resumed: result.resumed,
    });
  } catch (err) {
    return errorResponse(err, { runId, hitlRequestId });
  }
}
