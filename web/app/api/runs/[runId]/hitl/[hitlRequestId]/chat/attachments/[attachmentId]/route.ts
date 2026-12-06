import "server-only";

import { and, eq } from "drizzle-orm";
import { NextRequest } from "next/server";
import pino from "pino";

import { privateJson } from "@/lib/api/private-json";
import {
  readDialogueAttachmentContent,
  readDialogueAttachmentOwner,
  serveDialogueAttachmentResponse,
} from "@/lib/attachments/dialogue-attachments";
import { requireActiveSession, requireProjectAction } from "@/lib/authz";
import { assertRunKnowledgeDisclosure } from "@/lib/brain/knowledge-run-disclosure";
import { getDb } from "@/lib/db/client";
import * as schemaModule from "@/lib/db/schema";
import { isMaisterError } from "@/lib/errors";
import { authorizeProjectScratchRun } from "@/lib/scratch-runs/visibility";

// FIXME(any): dual drizzle-orm peer-dep variants.
const { gateChatMessages, hitlRequests, runs } = schemaModule as unknown as Record<
  string,
  any
>;

const log = pino({
  name: "api-hitl-chat-attachments",
  level: process.env.LOG_LEVEL ?? "info",
});

type RouteParams = {
  params: Promise<{
    runId: string;
    hitlRequestId: string;
    attachmentId: string;
  }>;
};

export async function GET(
  req: NextRequest,
  { params }: RouteParams,
): Promise<Response> {
  const { runId, hitlRequestId, attachmentId } = await params;

  let user;
  try {
    user = await requireActiveSession();
  } catch (err) {
    if (isMaisterError(err) && err.code === "UNAUTHENTICATED") {
      return privateJson({ code: err.code, message: err.message }, 401);
    }
    return privateJson({ message: "Forbidden" }, 403);
  }

  const db = getDb();

  try {
    const [runRows, hitlRows] = await Promise.all([
      db.select().from(runs).where(eq(runs.id, runId)),
      db.select().from(hitlRequests).where(eq(hitlRequests.id, hitlRequestId)),
    ]);
    const run = runRows[0];
    const hitl = hitlRows[0];

    if (!run || !hitl || hitl.runId !== runId) {
      log.warn(
        { runId, hitlRequestId, attachmentId, reason: "run_or_hitl_missing" },
        "gate-chat attachment preview refused",
      );
      return privateJson({ message: "Not found" }, 404);
    }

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

    const ownerMeta = await readDialogueAttachmentOwner(db, attachmentId);
    if (
      !ownerMeta ||
      ownerMeta.owner.ownerKind !== "gate_chat_message" ||
      !ownerMeta.hasContent
    ) {
      log.warn(
        { runId, hitlRequestId, attachmentId, reason: "attachment_missing" },
        "gate-chat attachment preview refused",
      );
      return privateJson({ message: "Not found" }, 404);
    }

    const [msg] = await db
      .select({ id: gateChatMessages.id })
      .from(gateChatMessages)
      .where(
        and(
          eq(gateChatMessages.id, ownerMeta.owner.gateChatMessageId),
          eq(gateChatMessages.runId, runId),
          eq(gateChatMessages.hitlRequestId, hitlRequestId),
        ),
      )
      .limit(1);

    if (!msg) {
      log.warn(
        { runId, hitlRequestId, attachmentId, reason: "owner_mismatch" },
        "gate-chat attachment preview refused",
      );
      return privateJson({ message: "Not found" }, 404);
    }

    const record = await readDialogueAttachmentContent(db, attachmentId);
    if (!record || !record.contentBytes) {
      return privateJson({ message: "Not found" }, 404);
    }

    return serveDialogueAttachmentResponse(record, req);
  } catch (err) {
    if (
      isMaisterError(err) &&
      (err.code === "UNAUTHORIZED" || err.code === "PRECONDITION")
    ) {
      log.warn(
        { runId, hitlRequestId, attachmentId, code: err.code, reason: "unauthorized" },
        "gate-chat attachment preview refused",
      );
      return privateJson({ message: "Not found" }, 404);
    }
    if (isMaisterError(err) && err.code === "EXECUTOR_UNAVAILABLE") {
      return privateJson({ code: err.code, message: err.message }, 503);
    }
    log.error(
      {
        runId,
        hitlRequestId,
        attachmentId,
        err: err instanceof Error ? err.message : String(err),
      },
      "gate-chat attachment preview failed",
    );
    return privateJson({ code: "CRASH", message: "internal error" }, 500);
  }
}
