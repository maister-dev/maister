import "server-only";

import type { KnowledgeAction, KnowledgePrincipal } from "./knowledge-types";
import type { SpaceKnowledgeRead } from "@/lib/spaces/knowledge-disclosure";

import { NextResponse } from "next/server";

import { knowledgeErrorResponse } from "./knowledge-http";
import { unavailableKnowledgeReference } from "./knowledge-restrictions";

import { handleOwnedExt } from "@/lib/tokens/owned-ext-handler";
import { SCRATCH_KNOWLEDGE_SCOPE } from "@/lib/scratch-runs/knowledge-credential";

export async function handleKnowledgeExt(
  request: Request,
  scopeLabel: KnowledgeAction,
  endpoint: string,
  work: (
    principal: KnowledgePrincipal,
    spaceRead?: SpaceKnowledgeRead,
  ) => Promise<NextResponse>,
  admission?: Readonly<{
    installation?: true;
    librarian?: "read" | "confirm";
    spaceLibrarian?: "read";
    scratch?: "read";
  }>,
): Promise<NextResponse> {
  const isReadMethod = request.method === "GET" || request.method === "HEAD";
  const admitSpaceLibrarian =
    scopeLabel === "knowledge:read" &&
    isReadMethod &&
    admission?.spaceLibrarian === "read"
      ? true
      : undefined;

  return handleOwnedExt(
    request,
    {
      scopeLabel,
      resolveScopeLabel: async ({ actor }) =>
        isReadMethod &&
        admission?.scratch === "read" &&
        actor.scopes.includes(SCRATCH_KNOWLEDGE_SCOPE)
          ? SCRATCH_KNOWLEDGE_SCOPE
          : scopeLabel,
      endpoint,
      method: request.method,
      admitInstallation: admission?.installation,
      admitLibrarian: admission?.librarian === "read" ? true : undefined,
      admitSpaceLibrarian,
    },
    async ({ actor }) => {
      if (
        isReadMethod &&
        admission?.scratch === "read" &&
        actor.scopes.includes(SCRATCH_KNOWLEDGE_SCOPE)
      )
        return work({ kind: "scratch_read", tokenId: actor.tokenId });
      if (actor.tokenKind === "space_librarian") {
        if (
          !admitSpaceLibrarian ||
          !actor.ownerUserId ||
          !actor.spaceDiscussionTurnId
        )
          throw unavailableKnowledgeReference();

        return work(
          { kind: "user", userId: actor.ownerUserId },
          { turnId: actor.spaceDiscussionTurnId, userId: actor.ownerUserId },
        );
      }

      if (
        isReadMethod &&
        actor.tokenKind === "user" &&
        actor.projectId === null &&
        actor.ownerUserId !== null
      )
        return work({
          kind: "personal_read",
          tokenId: actor.tokenId,
          userId: actor.ownerUserId,
        });

      return work({
        kind: actor.tokenKind === "librarian" ? "librarian_read" : "token",
        tokenId: actor.tokenId,
      });
    },
    (error) => {
      const response = knowledgeErrorResponse(error, endpoint);

      // The external API uses 422 for CONFIG/JSON validation; session routes retain 400.
      return response.status === 400
        ? new NextResponse(response.body, {
            status: 422,
            headers: response.headers,
          })
        : response;
    },
  );
}
