import type { ProjectBindingRouteContext } from "../authority";

import { setTimeout as delay } from "node:timers/promises";
import pino from "pino";

import { streamAbortSignal } from "@/lib/api/stream-abort-signal";
import { privateErrorResponse } from "@/lib/api/private-json";
import { getDb } from "@/lib/db/client";
import { isMaisterError } from "@/lib/errors";
import { getProjectBindingSettings } from "@/lib/execution-host/project-bindings";
import { SSE_STREAM_HEADERS, sseFrame } from "@/lib/sse/frame";
import { projectBindingRouteAuthority } from "../authority";

const route = "/api/projects/{slug}/settings/execution-host/v2/stream";
const log = pino({ name: "project-execution-host-settings-stream" });
const encoder = new TextEncoder();

export async function GET(request: Request, { params }: ProjectBindingRouteContext): Promise<Response> {
  try {
    const scope = await projectBindingRouteAuthority(params, request);
    const db = getDb();
    const readRevision = async () => (await getProjectBindingSettings(db, scope, request.url)).body.viewRevision;
    const initial = await readRevision();
    const close = new AbortController();
    const signal = streamAbortSignal(request.signal, close.signal);
    const stream = new ReadableStream<Uint8Array>({
      async start(controller) {
        const emit = (data: object) => controller.enqueue(encoder.encode(sseFrame({ data })));
        const stopAt = Date.now() + 60_000;
        let previous = initial;
        let heartbeat = Date.now();
        try {
          emit({ type: "projectHostSettingsChanged", viewRevision: initial });
          while (!signal.aborted && Date.now() < stopAt) {
            await delay(2_500, undefined, { signal });
            const current = await readRevision();
            if ((controller.desiredSize ?? 0) <= 0) continue;
            if (current !== previous) {
              emit({ type: "projectHostSettingsChanged", viewRevision: current });
              previous = current;
              heartbeat = Date.now();
            } else if (Date.now() - heartbeat >= 15_000) {
              controller.enqueue(encoder.encode(": heartbeat\n\n"));
              heartbeat = Date.now();
            }
          }
        } catch (error) {
          if (!signal.aborted && isMaisterError(error) && ["UNAUTHORIZED", "ACCOUNT_INACTIVE", "UNAUTHENTICATED"].includes(error.code))
            emit({ type: "projectHostSettingsAccessEnded" });
          else if (!signal.aborted)
            log.error({ err: error, projectId: scope.projectId }, "project host settings stream ended unexpectedly");
        } finally {
          if (!close.signal.aborted) controller.close();
        }
      },
      cancel() { close.abort(); },
    });
    return new Response(stream, { headers: { ...SSE_STREAM_HEADERS, "Cache-Control": "private, no-store" } });
  } catch (error) {
    return privateErrorResponse(error, route);
  }
}
