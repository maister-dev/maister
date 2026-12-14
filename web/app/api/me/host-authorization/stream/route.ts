import { setTimeout as wait } from "node:timers/promises";

import { z } from "zod";

import { getDb } from "@/lib/db/client";
import { isMaisterError } from "@/lib/errors";
import {
  assertBrowserSessionOnly,
  hostBrowserPrivateError,
} from "@/lib/execution-host/enrollment/browser-interactive-http";
import {
  browserAuthorizationCookie,
  hostReviewCookieName,
  readBrowserAuthorizationView,
  requireHostReviewActor,
} from "@/lib/execution-host/enrollment/browser-review";
import { EnrollmentProblem } from "@/lib/execution-host/enrollment/problem";
import { sseFrame, SSE_STREAM_HEADERS } from "@/lib/sse/frame";

const route = "/api/me/host-authorization/stream";

export async function GET(request: Request): Promise<Response> {
  try {
    assertBrowserSessionOnly(request);
    if (
      request.headers.get("sec-fetch-site") &&
      request.headers.get("sec-fetch-site") !== "same-origin"
    )
      throw new EnrollmentProblem(
        403,
        "interactive_origin_required",
        "Open the configured MAIster origin",
      );
    const input = z
      .uuidv4()
      .safeParse(new URL(request.url).searchParams.get("review"));

    if (!input.success)
      throw new EnrollmentProblem(
        404,
        "authorization_unavailable",
        "The browser authorization request is unavailable",
      );
    const cookie = browserAuthorizationCookie(
      request,
      hostReviewCookieName(input.data),
    );
    const actor = await requireHostReviewActor();
    const first = await readBrowserAuthorizationView(
      getDb(),
      actor,
      input.data,
      cookie,
    );
    const cancellation = new AbortController();
    const signal = AbortSignal.any([cancellation.signal, request.signal]);
    const encoder = new TextEncoder();
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        void (async () => {
          let previous = JSON.stringify(first);
          let failed = false;
          let lastHeartbeat = Date.now();
          const deadline = lastHeartbeat + 60_000;

          if (signal.aborted) {
            if (!cancellation.signal.aborted) controller.close();
            return;
          }
          controller.enqueue(
            encoder.encode(sseFrame({ event: first.type, data: first })),
          );
          try {
            while (!signal.aborted && Date.now() < deadline) {
              await wait(1_000, undefined, { signal });
              if (signal.aborted || Date.now() >= deadline) break;
              try {
                const currentActor = await requireHostReviewActor();
                const next = await readBrowserAuthorizationView(
                  getDb(),
                  currentActor,
                  input.data,
                  cookie,
                );

                if (signal.aborted) return;
                const serialized = JSON.stringify(next);

                if (serialized !== previous) {
                  previous = serialized;
                  controller.enqueue(
                    encoder.encode(sseFrame({ event: next.type, data: next })),
                  );
                }
              } catch (error) {
                if (!signal.aborted) {
                  const type = "hostAuthorizationAccessEnded";
                  const reason = isMaisterError(error) && error.code === "UNAUTHENTICATED"
                    ? "session_ended"
                    : error instanceof EnrollmentProblem && error.status === 410
                      ? "outcome_expired"
                      : "authority_ended";

                  controller.enqueue(
                    encoder.encode(
                      sseFrame({
                        event: type,
                        data: { type, reason },
                      }),
                    ),
                  );
                }
                break;
              }
              if (Date.now() - lastHeartbeat >= 15_000) {
                controller.enqueue(encoder.encode(": heartbeat\n\n"));
                lastHeartbeat = Date.now();
              }
            }
          } catch (error) {
            if (!signal.aborted) {
              failed = true;
              controller.error(error);
            }
          } finally {
            if (!failed && !cancellation.signal.aborted) controller.close();
          }
        })();
      },
      cancel() {
        cancellation.abort();
      },
    });

    return new Response(stream, {
      headers: {
        ...SSE_STREAM_HEADERS,
        "Cache-Control": "private, no-store",
        "Referrer-Policy": "no-referrer",
      },
    });
  } catch (error) {
    return hostBrowserPrivateError(error, route);
  }
}
