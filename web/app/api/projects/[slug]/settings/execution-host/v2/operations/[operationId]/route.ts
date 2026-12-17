import { z } from "zod";

import { privateErrorResponse, privateJson } from "@/lib/api/private-json";
import { getDb } from "@/lib/db/client";
import { MaisterError } from "@/lib/errors";
import {
  readProjectStatus,
  retryProjectOperation,
} from "@/lib/execution-host/project-operations";
import { reconcileProjectOperation } from "@/lib/execution-host/project-operation-recovery";
import { assertInteractiveLaunchOrigin } from "@/lib/tasks/launch-http";
import { projectBindingRouteAuthority } from "../../authority";

type Context = { params: Promise<{ slug: string; operationId: string }> };
const route =
  "/api/projects/{slug}/settings/execution-host/v2/operations/{operationId}";

async function operationScope(request: Request, { params }: Context) {
  const owner = await projectBindingRouteAuthority(params, request);
  const id = z.uuid().safeParse((await params).operationId);
  if (!id.success)
    throw new MaisterError("CONFIG", "A project operation ID is required");
  return { owner, id: id.data };
}

export async function GET(
  request: Request,
  context: Context,
): Promise<Response> {
  try {
    const { owner, id } = await operationScope(request, context);
    return privateJson(await readProjectStatus(getDb(), owner, id));
  } catch (error) {
    return privateErrorResponse(error, route);
  }
}

export async function POST(
  request: Request,
  context: Context,
): Promise<Response> {
  try {
    assertInteractiveLaunchOrigin(request);
    const { owner, id } = await operationScope(request, context);
    const db = getDb();
    const current = await retryProjectOperation(db, owner, id);
    await reconcileProjectOperation(db, current);
    return privateJson(await readProjectStatus(db, owner, current));
  } catch (error) {
    return privateErrorResponse(error, route);
  }
}
