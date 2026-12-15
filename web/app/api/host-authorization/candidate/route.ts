import { privateJson } from "@/lib/api/private-json";
import { getDb } from "@/lib/db/client";
import { MaisterError } from "@/lib/errors";
import {
  browserCandidateInput,
  createBrowserCandidate,
} from "@/lib/execution-host/enrollment/browser-authorization";
import {
  assertHostReviewRequest,
  hostBrowserPrivateError,
} from "@/lib/execution-host/enrollment/browser-interactive-http";
import { readBoundedJson } from "@/lib/http/bounded-json";

const route = "/api/host-authorization/candidate";

export async function POST(request: Request): Promise<Response> {
  try {
    assertHostReviewRequest(request);
    const input = browserCandidateInput.safeParse(
      await readBoundedJson(request, 4096),
    );

    if (!input.success)
      throw new MaisterError(
        "CONFIG",
        "The browser authorization request is invalid",
        { details: { reason: "invalid_request" } },
      );
    const result = await createBrowserCandidate(getDb(), input.data);
    const response = privateJson(result.body, 201);

    response.headers.set("Referrer-Policy", "no-referrer");
    response.cookies.set(
      `__Host-maister-host-auth-${result.body.flowToken}`,
      result.cookie,
      {
        httpOnly: true,
        secure: true,
        sameSite: "lax",
        path: "/",
        expires: result.cookieExpiresAt,
      },
    );

    return response;
  } catch (error) {
    return hostBrowserPrivateError(error, route);
  }
}
