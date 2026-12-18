import "server-only";

import { NextRequest } from "next/server";
import pino from "pino";

import { scratchRouteErrorResponse } from "@/app/api/scratch-runs/scratch-route-error";
import { requireActiveSession } from "@/lib/authz";
import { isMaisterError } from "@/lib/errors";
import {
  formatLaunchProgressFrame,
  formatLaunchResultFrame,
  formatScratchLaunchErrorFrame,
  sanitizeScratchLaunchError,
  type LaunchProgressEvent,
  type SanitizedScratchLaunchError,
} from "@/lib/runs/launch-progress";
import { parseScratchRequest } from "@/lib/scratch-runs/request";
import { launchScratchRunStaged } from "@/lib/scratch-runs/service";
import { scratchLaunchInputSchema } from "@/lib/scratch-runs/types";

const log = pino({
  name: "api-scratch-runs",
  level: process.env.LOG_LEVEL ?? "info",
});

function frameErrorFor(err: unknown): SanitizedScratchLaunchError {
  if (isMaisterError(err)) {
    const isCapacityConflict =
      err.code === "CONFLICT" &&
      err.message.toLowerCase().includes("capacity");

    return sanitizeScratchLaunchError({
      code: err.code,
      details: err.details,
      isCapacityConflict,
    });
  }

  return sanitizeScratchLaunchError({ code: "INTERNAL" });
}

// Phase 6 (FR-F1/F2, sub-plan 2026-06-17): the launch streams its staged
// progress on THIS response. We drive ONE generator step first — running every
// precondition — so a head-check failure is still a JSON error with its HTTP
// status. Only after `precondition` yields do we commit to `text/event-stream`;
// side-effect failures (and client cancel) then surface as in-stream frames
// while the generator's own compensation GCs the worktree/session.
export async function POST(req: NextRequest): Promise<Response> {
  let parsed: Awaited<
    ReturnType<typeof parseScratchRequest<typeof scratchLaunchInputSchema>>
  >;
  let userId: string;

  try {
    const user = await requireActiveSession();

    parsed = await parseScratchRequest(req, scratchLaunchInputSchema);
    userId = user.id;

    log.debug(
      {
        userId,
        projectId: parsed.body.projectId,
        contentType: parsed.contentType,
        fileCount: parsed.uploadedFiles.length,
        metadataAttachmentCount: parsed.body.attachments.length,
      },
      "POST /api/scratch-runs parsed request",
    );
  } catch (err) {
    return scratchRouteErrorResponse(err, {
      log,
      route: "POST /api/scratch-runs",
    });
  }

  const gen = launchScratchRunStaged(
    { body: parsed.body, uploadedFiles: parsed.uploadedFiles, userId },
    { signal: req.signal },
  );

  // Run the head (all preconditions) up to the first `precondition` yield. A
  // throw here predates any side-effect → JSON error with its HTTP status.
  let first: IteratorResult<LaunchProgressEvent, unknown>;

  try {
    first = await gen.next();
  } catch (err) {
    return scratchRouteErrorResponse(err, {
      log,
      route: "POST /api/scratch-runs",
    });
  }

  const encoder = new TextEncoder();
  const stream = new ReadableStream<Uint8Array>({
    async start(controller) {
      const enqueue = (frame: string) => {
        try {
          controller.enqueue(encoder.encode(frame));
        } catch {
          /* consumer gone — server-side compensation still runs below */
        }
      };

      try {
        if (!first.done) enqueue(formatLaunchProgressFrame(first.value));

        let step: IteratorResult<LaunchProgressEvent, unknown> = first.done
          ? first
          : await gen.next();

        while (!step.done) {
          enqueue(formatLaunchProgressFrame(step.value));
          step = await gen.next();
        }
        enqueue(formatLaunchResultFrame(step.value));
      } catch (err) {
        const safeError = frameErrorFor(err);

        log.warn(
          {
            code: safeError.code,
            reason: safeError.reason ?? null,
            retryable: safeError.retryable,
          },
          "scratch launch stream failed",
        );
        enqueue(formatScratchLaunchErrorFrame(safeError));
      } finally {
        try {
          controller.close();
        } catch {
          /* already closed */
        }
      }
    },
  });

  return new Response(stream, {
    headers: {
      "Content-Type": "text/event-stream",
      "Cache-Control": "no-cache",
      Connection: "keep-alive",
      "X-Accel-Buffering": "no",
    },
  });
}
