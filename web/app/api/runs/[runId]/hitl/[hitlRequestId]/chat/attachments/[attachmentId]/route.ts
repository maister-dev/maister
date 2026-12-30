import "server-only";

import { and, eq } from "drizzle-orm";
import { NextRequest } from "next/server";
import pino from "pino";

import { sharedRunById } from "@/lib/agent-conversations/shared-run";
import { privateJson } from "@/lib/api/private-json";
import {
  readDialogueAttachmentContent,
  readDialogueAttachmentOwner,
  serveDialogueAttachmentResponse,
} from "@/lib/attachments/dialogue-attachments";
import { requireActiveSession, requireProjectAction } from "@/lib/authz";
import { assertRunKnowledgeDisclosure } from "@/lib/brain/knowledge-run-disclosure";
import { getDb } from "@/lib/db/client";
import { queryErrorDiagnostics } from "@/lib/db/pg-error";
import { gateChatMessages, hitlRequests, runs } from "@/lib/db/schema";
import { isMaisterError } from "@/lib/errors";
import { authorizeProjectScratchRun } from "@/lib/scratch-runs/visibility";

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
    if (
      isMaisterError(err) &&
      (err.code === "UNAUTHORIZED" ||
        err.code === "ACCOUNT_INACTIVE" ||
        err.code === "PASSWORD_CHANGE_REQUIRED")
    ) {
      return privateJson({ code: err.code, message: "Forbidden" }, 403);
    }
    log.error(
      { runId, hitlRequestId, attachmentId, ...queryErrorDiagnostics(err) },
      "gate-chat attachment preview session check failed",
    );
    return privateJson({ code: "CRASH", message: "internal error" }, 500);
  }

  const db = getDb();

  try {
    const record = await db.transaction(async (tx) => {
      const runRows = await tx
        .select({
          id: runs.id,
          projectId: runs.projectId,
          runKind: runs.runKind,
        })
        .from(runs)
        .where(sharedRunById(runId))
        .limit(1);
      const hitlRows = await tx
        .select({
          id: hitlRequests.id,
          runId: hitlRequests.runId,
        })
        .from(hitlRequests)
        .where(eq(hitlRequests.id, hitlRequestId))
        .limit(1);
      const run = runRows[0];
      const hitl = hitlRows[0];

      if (!run || !hitl || hitl.runId !== runId) {
        log.warn(
          { reason: "run_or_hitl_missing" },
          "gate-chat attachment preview refused",
        );
        return null;
      }

      if (run.runKind === "scratch") {
        await authorizeProjectScratchRun(tx, runId, user.id, "answerHitl", {
          authMode: "session",
        });
      } else {
        if (!run.projectId) {
          return null;
        }
        await requireProjectAction(run.projectId, "answerHitl");
      }
      await assertRunKnowledgeDisclosure(
        tx,
        { kind: "user", userId: user.id },
        runId,
      );

      const ownerMeta = await readDialogueAttachmentOwner(tx, attachmentId);
      if (
        !ownerMeta ||
        ownerMeta.owner.ownerKind !== "gate_chat_message" ||
        !ownerMeta.hasContent
      ) {
        log.warn(
          { runId, hitlRequestId, attachmentId, reason: "attachment_missing" },
          "gate-chat attachment preview refused",
        );
        return null;
      }

      const [msg] = await tx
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
        return null;
      }

      const full = await readDialogueAttachmentContent(tx, attachmentId);
      return full?.contentBytes ? full : null;
    });

    if (!record) {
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
        ...queryErrorDiagnostics(err),
      },
      "gate-chat attachment preview failed",
    );
    return privateJson({ code: "CRASH", message: "internal error" }, 500);
  }
}
