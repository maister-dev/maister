import "server-only";
import { z } from "zod";

import { spaceGrants } from "./external-authority";
import {
  changes,
  spaceMutation,
  type Address,
  type SpaceChange,
} from "./external-write";
import { spaceCatalog } from "./external";
import { spaceErrorResponse, spaceJson, parseSpaceJson } from "./http";

import { getDb } from "@/lib/db/client";
import { handleOwnedExt } from "@/lib/tokens/owned-ext-handler";

export function spaceFailure(error: unknown, endpoint: string) {
  if (error instanceof z.ZodError)
    return spaceJson(
      { code: "CONFIG", message: "Invalid Space operation input" },
      400,
    );

  return spaceErrorResponse(error, endpoint);
}
export function spaceResponse(
  request: Request,
  params: Address,
  action:
    | "list"
    | "get"
    | "overview"
    | "members"
    | "projects"
    | "references"
    | "relations"
    | "impact"
    | "create"
    | SpaceChange,
) {
  if (
    action === "create" ||
    action === "impact" ||
    Object.hasOwn(changes, action)
  ) {
    const write = action as SpaceChange | "impact" | "create";
    const endpoint =
      write === "create"
        ? "externalSpaceCreate"
        : write === "impact"
          ? "externalSpaceImpact"
          : changes[write];

    return handleOwnedExt(
      request,
      {
        publicCredentials: ["P"],
        method: "POST",
        scopeLabel:
          endpoint === "externalSpaceImpact"
            ? "spaces:read"
            : spaceGrants[endpoint],
        endpoint,
        ...(write === "impact" ? {} : { successAuditInWork: true }),
      },
      async ({ actor }) => {
        const raw = await parseSpaceJson(request);

        return getDb().transaction((tx) =>
          spaceMutation(tx, actor, request, params, write, raw),
        );
      },
      (error) => spaceFailure(error, endpoint),
    );
  }
  const endpoint =
    action === "relations"
      ? "externalSpaceRelationList"
      : action === "references"
        ? "externalSpaceReferenceList"
        : action === "members"
          ? "externalSpaceMemberList"
          : action === "projects"
            ? "externalSpaceProjectList"
            : "externalSpace" + action[0]!.toUpperCase() + action.slice(1);

  return handleOwnedExt(
    request,
    {
      publicCredentials: ["P"],
      method: request.method,
      scopeLabel: "spaces:read",
      endpoint,
    },
    async ({ actor }) =>
      getDb().transaction(
        (tx) =>
          spaceCatalog(
            tx,
            actor,
            request,
            action as Parameters<typeof spaceCatalog>[3],
            params.spaceId ?? "",
          ),
        { isolationLevel: "repeatable read" },
      ),
    (error) => spaceFailure(error, endpoint),
  );
}
