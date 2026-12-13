import type { ProjectBindingRouteContext } from "../authority";

import { readProjectRunnerCheckInput } from "../../../../../../../../../runtime/execution-host-runner-check";
import { privateErrorResponse, privateJson } from "@/lib/api/private-json";
import { getDb } from "@/lib/db/client";
import { MaisterError } from "@/lib/errors";
import { checkProjectRunner } from "@/lib/execution-host/project-runner-check";
import { readBoundedJson } from "@/lib/http/bounded-json";
import { applicationLifecycle } from "@/lib/server-lifecycle";
import { assertInteractiveLaunchOrigin } from "@/lib/tasks/launch-http";

import { projectBindingRouteAuthority } from "../authority";

const route = "/api/projects/{slug}/settings/execution-host/v2/runner-checks";

export async function POST(request: Request, { params }: ProjectBindingRouteContext): Promise<Response> {
  try {
    const actor = await projectBindingRouteAuthority(params, request);
    assertInteractiveLaunchOrigin(request);
    const input = readProjectRunnerCheckInput(await readBoundedJson(request, 65_536));
    if (!input)
      throw new MaisterError("CONFIG", "Confirm the provider check and select a host and runner");
    const dispatch = applicationLifecycle()?.checkProjectRunner;
    if (!dispatch)
      throw new MaisterError("EXECUTOR_UNAVAILABLE", "The execution-host gateway is unavailable");
    const result = await checkProjectRunner(getDb(), actor, request.headers.get("if-match"), input, dispatch);
    if (result.kind === "checked") return privateJson(result.evidence);
    if (result.kind === "unsupported") return privateJson({ reason: "runner_check_unsupported" }, 426);
    if (result.kind === "pending") return privateJson({ reason: "runner_check_in_progress" }, 202);
    const response = privateJson({ reason: "runner_check_rate_limited" }, 429);
    response.headers.set("Retry-After", String(result.retryAfter));
    return response;
  } catch (error) {
    return privateErrorResponse(error, route);
  }
}
