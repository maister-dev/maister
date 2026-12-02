import { privateErrorResponse, privateJson } from "@/lib/api/private-json";
import { requireGlobalRole } from "@/lib/authz";
import { getDb } from "@/lib/db/client";
import { MaisterError } from "@/lib/errors";
import { revokeHostCredential } from "@/lib/execution-host/enrollment/revoke";
import { assertInteractiveLaunchOrigin } from "@/lib/tasks/launch-http";

export async function POST(
  request: Request,
  { params }: { params: Promise<{ id: string }> },
): Promise<Response> {
  try {
    if (request.headers.has("authorization"))
      throw new MaisterError("UNAUTHORIZED", "Session authorization required");
    const actor = await requireGlobalRole("admin");
    assertInteractiveLaunchOrigin(request);
    const revision = request.headers.get("if-match");
    if (!revision || !/^"[1-9][0-9]{0,18}"$/u.test(revision))
      throw new MaisterError(
        "CONFIG",
        "If-Match must contain the quoted execution host revision",
      );
    const expected = BigInt(revision.slice(1, -1));
    if (expected > 9_223_372_036_854_775_807n)
      throw new MaisterError(
        "CONFIG",
        "Execution host revision exceeds the supported range",
      );
    const { id } = await params;
    if (!/^[A-Za-z0-9_-]{1,128}$/u.test(id))
      throw new MaisterError("CONFIG", "Invalid execution host identifier");
    return privateJson({
      revision: await revokeHostCredential(getDb(), actor.id, id, expected),
    });
  } catch (error) {
    return privateErrorResponse(
      error,
      "/api/admin/execution-hosts/{id}/revoke",
    );
  }
}
