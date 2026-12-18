import pino from "pino";

import { streamAbortSignal } from "@/lib/api/stream-abort-signal";
import { privateErrorResponse } from "@/lib/api/private-json";
import { hasActiveGlobalRoleById, requireGlobalRole } from "@/lib/authz";
import { getDb } from "@/lib/db/client";
import { MaisterError } from "@/lib/errors";
import { readInventoryInvalidation } from "@/lib/execution-host/admin-status";
import { runEventWakeBus } from "@/lib/execution-host/events/run-wake";
import { isSseCursor, SSE_STREAM_HEADERS, sseFrame } from "@/lib/sse/frame";

const log = pino({ name: "execution-host-inventory-stream" });
const encoder = new TextEncoder();
const intervalMs = 1_000;
const maxHoldMs = 60_000;

export async function GET(request: Request): Promise<Response> {
  try {
    if (request.headers.has("authorization")) throw new MaisterError("UNAUTHORIZED", "Session authorization required");
    const admin = await requireGlobalRole("admin");
    const db = getDb();
    const initial = await readInventoryInvalidation(db);
    const cursor = request.headers.get("last-event-id");
    const close = new AbortController();
    const signal = streamAbortSignal(request.signal, close.signal);
    const body = new ReadableStream<Uint8Array>({
      async start(controller) {
        const enqueue = (value: string): void => controller.enqueue(encoder.encode(value));
        const pointer = (revision: string): void => enqueue(sseFrame({ id: revision,
          data: { type: "executionHostInventoryChanged", id: revision, revision },
        }));
        const openedAt = Date.now();
        let previous = initial;
        let heartbeat = openedAt;
        try {
          if (cursor !== null && (!isSseCursor(cursor) || BigInt(cursor) > BigInt(initial.revision) || BigInt(cursor) + 1n < BigInt(initial.revision)))
            enqueue(sseFrame({ data: { type: "executionHostInventoryReset", reason: "cursor_expired" } }));
          pointer(initial.revision);
          while (!signal.aborted && Date.now() < openedAt + maxHoldMs) {
            await runEventWakeBus.waitForProjection(intervalMs, signal);
            if (signal.aborted) break;
            if (!(await hasActiveGlobalRoleById(admin.id, "admin"))) {
              enqueue(sseFrame({ data: { type: "executionHostInventoryReset", reason: "scope_changed" } }));
              break;
            }
            if ((controller.desiredSize ?? 0) <= 0) continue;
            const current = await readInventoryInvalidation(db);
            if (current.revision !== previous.revision) {
              pointer(current.revision);
              heartbeat = Date.now();
            } else if (current.presence !== previous.presence) {
              enqueue(sseFrame({ data: { type: "executionHostInventoryReset", reason: "presence_changed" } }));
              heartbeat = Date.now();
            } else if (Date.now() - heartbeat > 15_000) {
              enqueue(": heartbeat\n\n");
              heartbeat = Date.now();
            }
            previous = current;
          }
        } catch (error) {
          if (!signal.aborted) log.error({ err: error, administratorId: admin.id }, "inventory stream ended unexpectedly");
        } finally {
          if (!close.signal.aborted) controller.close();
        }
      },
      cancel() { close.abort(); },
    });
    return new Response(body, { headers: { ...SSE_STREAM_HEADERS, "Cache-Control": "private, no-store" } });
  } catch (error) {
    return privateErrorResponse(error, "/api/admin/execution-hosts/stream");
  }
}
