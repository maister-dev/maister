import "server-only";

import type { Db } from "@/lib/execution-host/db";

import pino from "pino";

import { streamAbortSignal } from "@/lib/api/stream-abort-signal";
import { isMaisterError } from "@/lib/errors";
import { runEventWakeBus } from "@/lib/execution-host/events/run-wake";
import { SSE_STREAM_HEADERS, sseFrame } from "@/lib/sse/frame";
import { versionedTaskLaunchForUser } from "./launch-v2";

const log = pino({ name: "task-launch-receipt-stream" });
const text = new TextEncoder();
const holdMs = 60_000;
const heartbeatMs = 15_000;

export function versionedTaskLaunchStream(
  db: Db, request: Request, requestId: string, userId: string,
  initial: NonNullable<Awaited<ReturnType<typeof versionedTaskLaunchForUser>>>,
): Response {
  const stream = new AbortController();
  const signal = streamAbortSignal(request.signal, stream.signal);
  const body = new ReadableStream<Uint8Array>({
    async start(controller) {
      const opened = Date.now();
      let heartbeat = opened;
      let sent = initial;
      controller.enqueue(text.encode(sseFrame({ event: "receipt", id: initial.stateVersion, data: initial })));
      try {
        while (!signal.aborted && Date.now() < opened + holdMs) {
          await runEventWakeBus.waitForProjection(1_000, signal);
          if (signal.aborted) break;
          const receipt = await versionedTaskLaunchForUser(db, requestId, userId);
          if (!receipt) break;
          if ((controller.desiredSize ?? 0) <= 0) continue;
          // Source observations can change without advancing the request's mutation version.
          const changedWait = receipt.stateVersion === sent.stateVersion &&
            receipt.kind === "pendingSource" && sent.kind === "pendingSource" &&
            receipt.readinessDetail !== sent.readinessDetail;
          if (receipt.stateVersion > sent.stateVersion || changedWait) {
            sent = receipt;
            controller.enqueue(text.encode(sseFrame({ event: "receipt", id: receipt.stateVersion, data: receipt })));
            heartbeat = Date.now();
          } else if (Date.now() >= heartbeat + heartbeatMs) {
            controller.enqueue(text.encode(": heartbeat\n\n"));
            heartbeat = Date.now();
          }
        }
      } catch (error) {
        if (!signal.aborted && isMaisterError(error) && error.details?.reason === "launch_not_found") {
          controller.enqueue(text.encode(sseFrame({ event: "access-ended", data: {} })));
        } else if (!signal.aborted) {
          log.error({ err: error, requestId }, "task launch receipt stream ended unexpectedly");
        }
      } finally {
        if (!stream.signal.aborted) controller.close();
      }
    },
    cancel() { stream.abort(); },
  });
  return new Response(body, { headers: { ...SSE_STREAM_HEADERS, "Cache-Control": "private, no-store", Vary: "Accept" } });
}
