import "server-only";

import type { HostDrainDecision } from "./administration";

import { privateErrorResponse, privateJson } from "@/lib/api/private-json";
import { requireGlobalRole } from "@/lib/authz";
import { getDb } from "@/lib/db/client";
import { MaisterError } from "@/lib/errors";
import { assertInteractiveLaunchOrigin } from "@/lib/tasks/launch-http";
import { assertEnrollmentHostId, changeHostDrain, readHostMutationRevision } from "./administration";

export async function changeAdminHostDrain(request: Request, params: Promise<{ id: string }>, decision: HostDrainDecision): Promise<Response> {
  try {
    if (request.headers.has("authorization")) throw new MaisterError("UNAUTHORIZED", "Session authorization required");
    const actor = await requireGlobalRole("admin");
    assertInteractiveLaunchOrigin(request);
    const { id } = await params;
    assertEnrollmentHostId(id);
    return privateJson(await changeHostDrain(getDb(), actor.id, id, readHostMutationRevision(request), decision));
  } catch (error) {
    return privateErrorResponse(error, `/api/admin/execution-hosts/{id}/${decision}`);
  }
}
