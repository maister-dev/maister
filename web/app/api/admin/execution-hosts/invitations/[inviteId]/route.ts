import { privateErrorResponse, privateJson } from "@/lib/api/private-json";
import { requireGlobalRole } from "@/lib/authz";
import { getDb } from "@/lib/db/client";
import { MaisterError } from "@/lib/errors";
import { cancelInvitation } from "@/lib/execution-host/enrollment/invitations";
import { assertInteractiveLaunchOrigin } from "@/lib/tasks/launch-http";

export async function DELETE(
  request: Request,
  { params }: { params: Promise<{ inviteId: string }> },
): Promise<Response> {
  try {
    if (request.headers.has("authorization"))
      throw new MaisterError("UNAUTHORIZED", "Session authorization required");
    const actor = await requireGlobalRole("admin");
    assertInteractiveLaunchOrigin(request);
    const revisionHeader = request.headers.get("if-match");
    if (!revisionHeader || !/^"[1-9][0-9]{0,9}"$/u.test(revisionHeader))
      throw new MaisterError(
        "CONFIG",
        "If-Match must contain the quoted invitation revision",
      );
    const { inviteId } = await params;
    if (!inviteId || inviteId.length > 128)
      throw new MaisterError(
        "CONFIG",
        "Invalid execution host invitation identifier",
      );

    const revision = await cancelInvitation(
      getDb(),
      actor.id,
      inviteId,
      Number(revisionHeader.slice(1, -1)),
    );
    return privateJson({ revision });
  } catch (error) {
    return privateErrorResponse(
      error,
      "/api/admin/execution-hosts/invitations/{inviteId}",
    );
  }
}
