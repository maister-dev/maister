import { resolveProject } from "@/lib/api/project-route-helpers";
import { privateErrorResponse, privateJson } from "@/lib/api/private-json";
import { requireActiveSession } from "@/lib/authz";
import { getDb } from "@/lib/db/client";
import { MaisterError } from "@/lib/errors";
import {
  changeProjectBinding,
  getProjectBindingSettings,
  projectBindingMutation,
} from "@/lib/execution-host/project-bindings";
import {
  assertInteractiveLaunchOrigin,
  readInteractiveLaunchPreview,
} from "@/lib/tasks/launch-http";

type Context = { params: Promise<{ slug: string }> };
const route = "/api/projects/{slug}/settings/execution-host/v2";

async function authority(params: Context["params"], request: Request) {
  if (request.headers.has("authorization"))
    throw new MaisterError("UNAUTHORIZED", "Session authorization is required");
  const actor = await requireActiveSession();
  const { slug } = await params;
  const project = await resolveProject(slug);
  return { projectId: project.id, actorId: actor.id };
}

export async function GET(
  request: Request,
  { params }: Context,
): Promise<Response> {
  try {
    const { body, etag } = await getProjectBindingSettings(
      getDb(),
      await authority(params, request),
    );
    const response = privateJson(body);
    response.headers.set("ETag", etag);
    return response;
  } catch (error) {
    return privateErrorResponse(error, route);
  }
}
export async function PATCH(
  request: Request,
  { params }: Context,
): Promise<Response> {
  try {
    const actor = await authority(params, request);
    assertInteractiveLaunchOrigin(request);
    const mutation = projectBindingMutation.safeParse(
      await readInteractiveLaunchPreview(request),
    );
    if (!mutation.success)
      throw new MaisterError(
        "CONFIG",
        "Provide placement, an approved repository binding or its current removal revision",
        { details: { reason: "invalid_request" } },
      );
    return privateJson({
      revision: await changeProjectBinding(
        getDb(),
        actor,
        request.headers.get("if-match"),
        mutation.data,
      ),
    });
  } catch (error) {
    return privateErrorResponse(error, route);
  }
}
