import { privateErrorResponse, privateJson } from "@/lib/api/private-json";
import { requireActiveSession } from "@/lib/authz";
import { getDb } from "@/lib/db/client";
import { MaisterError } from "@/lib/errors";
import {
  offerPersonalHostToProject,
  parseProjectHostOfferRevision,
  withdrawPersonalHostOffer,
} from "@/lib/execution-host/project-offers";
import { assertInteractiveLaunchOrigin } from "@/lib/tasks/launch-http";

type RouteParams = { params: Promise<{ id: string; projectId: string }> };
const route = "/api/me/execution-hosts/{id}/offers/{projectId}";
const identifier = /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/u;

function ownerMutation(change: typeof offerPersonalHostToProject) {
  return async (
    request: Request,
    { params }: RouteParams,
  ): Promise<Response> => {
    try {
      if (request.headers.has("authorization"))
        throw new MaisterError(
          "UNAUTHORIZED",
          "Session authorization is required",
        );
      const actor = await requireActiveSession();
      assertInteractiveLaunchOrigin(request);
      const { id, projectId } = await params;
      if (!identifier.test(id) || !identifier.test(projectId))
        throw new MaisterError(
          "CONFIG",
          "Invalid execution host or project identifier",
        );
      const expectedRevision = parseProjectHostOfferRevision(
        request.headers.get("if-match"),
      );
      const revision = await change(getDb(), {
        hostId: id,
        projectId,
        actorId: actor.id,
        expectedRevision,
      });
      const response = privateJson({ revision });
      response.headers.set("ETag", `"${revision}"`);
      return response;
    } catch (error) {
      return privateErrorResponse(error, route);
    }
  };
}

export const PUT = ownerMutation(offerPersonalHostToProject);
export const DELETE = ownerMutation(withdrawPersonalHostOffer);
