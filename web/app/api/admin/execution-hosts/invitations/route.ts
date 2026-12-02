import { privateErrorResponse, privateJson } from "@/lib/api/private-json";
import { requireGlobalRole } from "@/lib/authz";
import { getDb } from "@/lib/db/client";
import { MaisterError } from "@/lib/errors";
import {
  inviteInput,
  issueInvitation,
} from "@/lib/execution-host/enrollment/invitations";
import { readBoundedJson } from "@/lib/http/bounded-json";
import { assertInteractiveLaunchOrigin } from "@/lib/tasks/launch-http";

export async function POST(request: Request): Promise<Response> {
  try {
    if (request.headers.has("authorization"))
      throw new MaisterError("UNAUTHORIZED", "Session authorization required");
    const actor = await requireGlobalRole("admin");
    assertInteractiveLaunchOrigin(request);
    const input = inviteInput.safeParse(await readBoundedJson(request, 4096));
    if (!input.success)
      throw new MaisterError("CONFIG", "Invalid execution host invitation");

    const result = await issueInvitation(getDb(), actor.id, input.data);
    const response = privateJson(result.body, 201);
    response.headers.set("ETag", `"${result.revision}"`);
    return response;
  } catch (error) {
    return privateErrorResponse(
      error,
      "/api/admin/execution-hosts/invitations",
    );
  }
}
