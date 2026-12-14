import { privateJson } from "@/lib/api/private-json";
import { getDb } from "@/lib/db/client";
import { MaisterError } from "@/lib/errors";
import {
  assertHostReviewRequest,
  hostBrowserPrivateError,
} from "@/lib/execution-host/enrollment/browser-interactive-http";
import {
  assertHostReviewSession,
  browserAuthorizationCookie,
  browserReviewInput,
  hostReviewCookieName,
  requireHostReviewActor,
  reviewBrowserAuthorization,
} from "@/lib/execution-host/enrollment/browser-review";
import { readBoundedJson } from "@/lib/http/bounded-json";

const pathname = "/api/me/host-authorization/review";

export async function POST(request: Request): Promise<Response> {
  try {
    assertHostReviewRequest(request);
    const actor = await requireHostReviewActor();

    assertHostReviewSession(
      actor,
      request.headers.get("x-maister-review-session"),
    );
    const input = browserReviewInput.safeParse(
      await readBoundedJson(request, 4096),
    );

    if (!input.success)
      throw new MaisterError(
        "CONFIG",
        "The browser review request is invalid",
        { details: { reason: "invalid_request" } },
      );
    const candidate =
      input.data.mode === "bound"
        ? browserAuthorizationCookie(
            request,
            `__Host-maister-host-auth-${input.data.flowToken}`,
          )
        : null;
    const result = await reviewBrowserAuthorization(
      getDb(),
      actor,
      input.data,
      candidate,
    );
    const response = privateJson(result.body);

    response.headers.set("Referrer-Policy", "no-referrer");
    response.cookies.set(
      hostReviewCookieName(result.body.reviewId),
      result.cookie,
      {
        httpOnly: true,
        secure: true,
        sameSite: "lax",
        path: "/",
        expires: new Date(result.body.expiresAt.getTime() + 15 * 60_000),
      },
    );

    return response;
  } catch (error) {
    return hostBrowserPrivateError(error, pathname);
  }
}
