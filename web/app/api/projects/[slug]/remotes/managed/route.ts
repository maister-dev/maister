import { replaceProjectSource } from "@/lib/execution-host/replace-project-source";
import { z } from "zod";
import { privateErrorResponse, privateJson } from "@/lib/api/private-json";
import { getDb } from "@/lib/db/client";
import { MaisterError } from "@/lib/errors";
import {
  managedRemoteDecision,
  readManagedRemote,
  previewManagedSource,
} from "@/lib/execution-host/managed-remotes";
import {
  queueManagedRemote,
  queueProjectFetch,
  readProjectStatus,
} from "@/lib/execution-host/project-operations";
import { reconcileProjectOperation } from "@/lib/execution-host/project-operation-recovery";
import { readBoundedJson } from "@/lib/http/bounded-json";
import { assertInteractiveLaunchOrigin } from "@/lib/tasks/launch-http";
import {
  projectBindingRouteAuthority,
  type ProjectBindingRouteContext,
} from "../../settings/execution-host/v2/authority";

const route = "/api/projects/{slug}/remotes/managed";
const INTERACTIVE_BODY_MAX_BYTES = 65_536;
export async function GET(
  request: Request,
  { params }: ProjectBindingRouteContext,
): Promise<Response> {
  try {
    const owner = await projectBindingRouteAuthority(params, request);
    const query = new URL(request.url).searchParams;
    const id = z.uuid().safeParse(query.get("operationId"));
    const host = z.string().min(1).max(128).safeParse(query.get("hostId"));
    if (query.size !== 1 || (!id.success && !host.success))
      throw new MaisterError(
        "CONFIG",
        "Specify one host or completed operation",
      );
    if (id.success)
      return privateJson(await readManagedRemote(getDb(), owner, id.data));
    if (!host.success) throw new MaisterError("CONFIG", "Specify one host");
    return privateJson(await previewManagedSource(getDb(), owner, host.data));
  } catch (error) {
    return privateErrorResponse(error, route);
  }
}

export async function PATCH(
  request: Request,
  { params }: ProjectBindingRouteContext,
): Promise<Response> {
  try {
    assertInteractiveLaunchOrigin(request);
    const owner = await projectBindingRouteAuthority(params, request);
    const db = getDb();
    const id = await replaceProjectSource(
      db,
      owner,
      await readBoundedJson(request, INTERACTIVE_BODY_MAX_BYTES),
    );
    await reconcileProjectOperation(db, id);
    return privateJson(await readProjectStatus(db, owner, id), 202);
  } catch (error) {
    return privateErrorResponse(error, route);
  }
}

export async function POST(
  request: Request,
  { params }: ProjectBindingRouteContext,
): Promise<Response> {
  try {
    assertInteractiveLaunchOrigin(request);
    const owner = await projectBindingRouteAuthority(params, request);
    const parsed = managedRemoteDecision.safeParse(
      await readBoundedJson(request, INTERACTIVE_BODY_MAX_BYTES),
    );
    if (!parsed.success)
      throw new MaisterError(
        "CONFIG",
        "Provide a reviewed managed checkout decision",
        { details: { reason: "invalid_project_request" } },
      );
    const db = getDb();
    const { change, ...scope } = parsed.data;
    const id =
      change.action === "acquire"
        ? await queueProjectFetch(db, {
            ...owner,
            hostId: scope.hostId,
            decisionId: scope.decisionId,
            expectedHead: change.expectedHead,
            review: scope,
          })
        : await queueManagedRemote(db, { ...owner, ...scope, change });
    await reconcileProjectOperation(db, id);
    return privateJson(await readProjectStatus(db, owner, id), 202);
  } catch (error) {
    return privateErrorResponse(error, route);
  }
}
