import "server-only";

import type { z } from "zod";

import { conversationRefusal } from "./http-errors";

import { assertAgentId } from "@/lib/agents/definition";
import { resolveProject } from "@/lib/api/project-route-helpers";
import { requireActiveSession } from "@/lib/authz";
import { isMaisterError } from "@/lib/errors";
import { projectSlugSchema } from "@/lib/flow-paths";
import {
  isJsonBodyTooLargeError,
  readBoundedJson,
} from "@/lib/http/bounded-json";
import { assertInteractiveLaunchOrigin } from "@/lib/tasks/launch-http";

export type ProjectAgentParams = Readonly<{ slug: string; agentId: string }>;

/** Resolve the signed-in actor and path. The owning reader must authorize this
 * scope before parsing the request body, cursors or other protected selectors. */
export async function requireConversationPrincipal(
  request: Request,
  { slug, agentId }: ProjectAgentParams,
): Promise<{ userId: string; projectId: string; agentId: string }> {
  const actor = await requireActiveSession();

  if (!["GET", "HEAD", "OPTIONS"].includes(request.method.toUpperCase()))
    assertInteractiveLaunchOrigin(request);
  if (!projectSlugSchema.safeParse(slug).success)
    throw conversationRefusal("conversation_resource_not_found");
  // Next already decoded each path segment. A remaining escape is invalid.
  try {
    assertAgentId(agentId);
  } catch (error) {
    if (isMaisterError(error) && error.code === "CONFIG")
      throw conversationRefusal("conversation_resource_not_found");
    throw error;
  }
  const project = await resolveProject(slug).catch((error: unknown) => {
    if (isMaisterError(error) && error.code === "PRECONDITION")
      throw conversationRefusal("conversation_resource_not_found");
    throw error;
  });

  return { userId: actor.id, projectId: project.id, agentId };
}

function cursorError(error: z.ZodError): boolean {
  return error.issues.some(({ path }) => {
    const key = path[0];

    return (
      typeof key === "string" && (key === "cursor" || key.endsWith("Cursor"))
    );
  });
}

export async function readConversationJson<T>(
  request: Request,
  schema: z.ZodType<T>,
): Promise<T> {
  const value = await readBoundedJson(request, 65_536).catch(
    (error: unknown) => {
      if (isJsonBodyTooLargeError(error))
        throw conversationRefusal("payload_too_large");
      if (isMaisterError(error) && error.code === "CONFIG")
        throw conversationRefusal("invalid_body");
      throw error;
    },
  );
  const result = schema.safeParse(value);

  if (result.success) return result.data;
  if (result.error.issues.some(({ code }) => code === "unrecognized_keys"))
    throw conversationRefusal("unknown_field");
  if (
    result.error.issues.some(
      ({ code, path }) =>
        code === "too_big" &&
        path.at(-2) === "scope" &&
        path.at(-1) === "pairs",
    )
  )
    throw conversationRefusal("selection_limit_exceeded");
  if (cursorError(result.error)) throw conversationRefusal("invalid_cursor");
  throw conversationRefusal("invalid_body");
}

export function readConversationQuery<T>(
  request: Request,
  schema: z.ZodType<T>,
): T {
  const params = new URL(request.url).searchParams;

  for (const key of params.keys()) {
    if (params.getAll(key).length !== 1)
      throw conversationRefusal("duplicate_query_param");
  }
  const result = schema.safeParse(Object.fromEntries(params));

  if (result.success) return result.data;
  if (cursorError(result.error)) throw conversationRefusal("invalid_cursor");
  throw conversationRefusal("invalid_query");
}
