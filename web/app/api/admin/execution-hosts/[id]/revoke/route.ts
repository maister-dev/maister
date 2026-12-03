import { privateErrorResponse, privateJson } from "@/lib/api/private-json";
import { requireGlobalRole } from "@/lib/authz";
import { getDb } from "@/lib/db/client";
import { MaisterError } from "@/lib/errors";
import { revokeHostCredential } from "@/lib/execution-host/enrollment/revoke";
import { assertEnrollmentHostId, readHostMutationRevision } from "@/lib/execution-host/enrollment/administration";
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
    const expected = readHostMutationRevision(request);
    const { id } = await params;
    assertEnrollmentHostId(id);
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
