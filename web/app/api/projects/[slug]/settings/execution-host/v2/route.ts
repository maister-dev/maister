import type { ProjectBindingRouteContext } from "./authority";

import { privateErrorResponse, privateJson } from "@/lib/api/private-json";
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
import { projectBindingRouteAuthority } from "./authority";

const route = "/api/projects/{slug}/settings/execution-host/v2";

export async function GET(
  request: Request,
  { params }: ProjectBindingRouteContext,
): Promise<Response> {
  try {
    const { body, etag } = await getProjectBindingSettings(
      getDb(),
      await projectBindingRouteAuthority(params, request),
      request.url,
      true,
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
  { params }: ProjectBindingRouteContext,
): Promise<Response> {
  try {
    const actor = await projectBindingRouteAuthority(params, request);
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
