import { privateJson } from "@/lib/api/private-json";
import { getDb } from "@/lib/db/client";
import { MaisterError } from "@/lib/errors";
import {
  assertHostReviewRequest,
  hostBrowserPrivateError,
} from "@/lib/execution-host/enrollment/browser-interactive-http";
import {
  browserAuthorizationCookie,
  browserDecisionInput,
  decideBrowserAuthorization,
  hostReviewCookieName,
  requireHostReviewActor,
} from "@/lib/execution-host/enrollment/browser-review";
import { readBoundedJson } from "@/lib/http/bounded-json";

const pathname = "/api/me/host-authorization/decision";

export async function POST(request: Request): Promise<Response> {
  try {
    assertHostReviewRequest(request);
    const actor = await requireHostReviewActor();
    const input = browserDecisionInput.safeParse(
      await readBoundedJson(request, 4096),
    );

    if (!input.success)
      throw new MaisterError(
        "CONFIG",
        "The browser decision request is invalid",
        { details: { reason: "invalid_request" } },
      );
    const cookie = browserAuthorizationCookie(
      request,
      hostReviewCookieName(input.data.reviewId),
    );
    const result = await decideBrowserAuthorization(
      getDb(),
      actor,
      input.data,
      cookie,
    );
    const response = privateJson(result);

    response.headers.set("Referrer-Policy", "no-referrer");
    if (cookie)
      response.cookies.set(hostReviewCookieName(input.data.reviewId), cookie, {
        httpOnly: true,
        secure: true,
        sameSite: "lax",
        path: "/",
        expires: result.outcomeExpiresAt,
      });

    return response;
  } catch (error) {
    return hostBrowserPrivateError(error, pathname);
  }
}
