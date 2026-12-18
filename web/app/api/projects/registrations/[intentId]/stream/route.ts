import { setTimeout as wait } from "node:timers/promises";

import pino from "pino";
import { z } from "zod";

import { streamAbortSignal } from "@/lib/api/stream-abort-signal";
import { hasActiveGlobalRoleById, requireGlobalRole } from "@/lib/authz";
import { getDb } from "@/lib/db/client";
import { queryErrorDiagnostics } from "@/lib/db/pg-error";
import { MaisterError } from "@/lib/errors";
import { readRegistration, registrationStillWaiting } from "@/lib/project-registration-intent";
import { sseFrame, SSE_STREAM_HEADERS } from "@/lib/sse/frame";
import { assertRegistrationOrigin, registrationError, type IntentContext } from "../../responses";

const log = pino({ name: "registration-stream" });
const waiting = z.object({
  state: z.enum(["pending_consent", "inspecting"]),
  revision: z.coerce.number().int().positive(),
});

export async function GET(request: Request, context: IntentContext): Promise<Response> {
  try {
    assertRegistrationOrigin(request);
    const actor = await requireGlobalRole("admin");
    const { intentId } = await context.params;
    const db = getDb();
    await readRegistration(db, actor.id, intentId);
    const input = waiting.safeParse(Object.fromEntries(new URL(request.url).searchParams));
    if (!input.success)
      throw new MaisterError("PRECONDITION", "Invalid registration watch", {
        details: { reason: "invalid_project_request" },
      });
    const { state, revision } = input.data;
    const close = new AbortController();
    const signal = streamAbortSignal(request.signal, close.signal);
    const encoder = new TextEncoder();
    const stream = new ReadableStream<Uint8Array>({
      async start(controller) {
        const start = Date.now();
        let heartbeat = start;
        try {
          controller.enqueue(encoder.encode(": connected\n\n"));
          let changed = false;
          while (!signal.aborted && Date.now() - start < 60_000) {
            if (!(await hasActiveGlobalRoleById(actor.id, "admin")) ||
                !(await registrationStillWaiting(db, actor.id, intentId, state, revision))) {
              changed = true;
              if (!signal.aborted)
                controller.enqueue(encoder.encode(sseFrame({ data: { type: "registrationChanged" } })));
              break;
            }
            if (Date.now() - heartbeat >= 15_000) {
              controller.enqueue(encoder.encode(": heartbeat\n\n"));
              heartbeat = Date.now();
            }
            await wait(2_000, undefined, { signal });
          }
          if (!changed && !signal.aborted) {
            controller.enqueue(
              encoder.encode(sseFrame({ event: "rotate", data: { type: "rotate" } })),
            );
          }
        } catch (error) {
          if (!signal.aborted)
            log.warn(queryErrorDiagnostics(error), "Registration stream interrupted");
        } finally {
          if (!close.signal.aborted) {
            try {
              controller.close();
            } catch {
              // Controller already closed or errored on abrupt disconnect.
            }
          }
        }
      },
      cancel() { close.abort(); },
    });
    return new Response(stream, {
      headers: { ...SSE_STREAM_HEADERS, "Cache-Control": "private, no-store", Vary: "Cookie, Authorization" },
    });
  } catch (error) {
    return registrationError(error);
  }
}
