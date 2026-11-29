import "server-only";

import type { KnowledgeAction, KnowledgePrincipal } from "./knowledge-types";

import { sql } from "drizzle-orm";
import { NextResponse } from "next/server";

import { knowledgeErrorResponse, knowledgeJson } from "./knowledge-http";
import { unavailableKnowledgeReference } from "./knowledge-restrictions";

import { getDb } from "@/lib/db/client";
import { MaisterError } from "@/lib/errors";
import { handleOwnedExt } from "@/lib/tokens/owned-ext-handler";

function extractKnowledgeRecordId(pathname: string): string | null {
  const match = /^\/api\/v1\/ext\/knowledge\/([^/]+)(?:\/(?:evidence|conflicts))?\/?$/.exec(
    pathname,
  );

  return match ? decodeURIComponent(match[1]) : null;
}

function extractKnowledgeWitnessId(pathname: string): string | null {
  const match = /^\/api\/v1\/ext\/knowledge\/witnesses\/([^/]+)\/?$/.exec(
    pathname,
  );

  return match ? decodeURIComponent(match[1]) : null;
}

async function assertSpaceLibrarianKnowledgeTarget(
  request: Request,
  endpoint: string,
  selected: ReadonlySet<string>,
): Promise<void> {
  const url = new URL(request.url);

  if (endpoint === "GET /api/v1/ext/knowledge") {
    const ownerKind = url.searchParams.get("ownerKind");
    const ownerId = url.searchParams.get("ownerId");

    if (ownerKind && ownerKind !== "project") {
      throw unavailableKnowledgeReference();
    }

    if (ownerId && !selected.has(ownerId)) {
      throw unavailableKnowledgeReference();
    }

    return;
  }

  if (endpoint.includes("[recordId]")) {
    const recordId = extractKnowledgeRecordId(url.pathname);

    if (!recordId) throw unavailableKnowledgeReference();

    const row = (
      await getDb().execute(
        sql`SELECT project_id FROM brain_items WHERE id=${recordId}`,
      )
    ).rows[0] as { project_id?: string | null } | undefined;

    if (!row?.project_id || !selected.has(String(row.project_id))) {
      throw unavailableKnowledgeReference();
    }

    return;
  }

  if (endpoint.includes("[witnessId]")) {
    const witnessId = extractKnowledgeWitnessId(url.pathname);

    if (!witnessId) throw unavailableKnowledgeReference();

    const row = (
      await getDb().execute(
        sql`SELECT o.project_id
            FROM brain_evidence_witnesses w
            JOIN brain_evidence_observations o ON o.id = w.observation_id
            WHERE w.id=${witnessId}`,
      )
    ).rows[0] as { project_id?: string | null } | undefined;

    if (!row?.project_id || !selected.has(String(row.project_id))) {
      throw unavailableKnowledgeReference();
    }

    return;
  }

  throw new MaisterError(
    "UNAUTHORIZED",
    "This knowledge endpoint does not admit a space_librarian token",
    { details: { reason: "space_librarian_not_admitted" } },
  );
}

export async function handleKnowledgeExt(
  request: Request,
  scopeLabel: KnowledgeAction,
  endpoint: string,
  work: (principal: KnowledgePrincipal) => Promise<NextResponse>,
  admission?: Readonly<{
    installation?: true;
    librarian?: "read" | "confirm";
    admitSpaceLibrarian?: true;
    spaceLibrarian?: "read" | false;
  }>,
): Promise<NextResponse> {
  const isReadMethod = request.method === "GET" || request.method === "HEAD";
  const admitSpaceLibrarian =
    scopeLabel === "knowledge:read" &&
    isReadMethod &&
    admission?.spaceLibrarian !== false &&
    (admission?.admitSpaceLibrarian === true ||
      admission?.spaceLibrarian === "read" ||
      admission?.librarian === "read")
      ? true
      : undefined;

  return handleOwnedExt(
    request,
    {
      scopeLabel,
      endpoint,
      method: request.method,
      admitInstallation: admission?.installation,
      admitLibrarian: admission?.librarian === "read" ? true : undefined,
      admitSpaceLibrarian,
    },
    async ({ actor }) => {
      if (actor.tokenKind === "space_librarian") {
        if (!actor.ownerUserId || !isReadMethod || scopeLabel !== "knowledge:read") {
          throw new MaisterError(
            "UNAUTHORIZED",
            "This endpoint does not admit a space_librarian token",
            { details: { reason: "space_librarian_not_admitted" } },
          );
        }

        const selected = new Set(actor.spaceDiscussionSelectedProjectIds ?? []);

        await assertSpaceLibrarianKnowledgeTarget(request, endpoint, selected);

        if (endpoint === "GET /api/v1/ext/knowledge" && selected.size === 0) {
          return knowledgeJson({ items: [], nextCursor: null });
        }

        const response = await work({
          kind: "user",
          userId: actor.ownerUserId,
        });

        if (
          endpoint === "GET /api/v1/ext/knowledge" &&
          response.status === 200
        ) {
          const payload = (await response.clone().json()) as {
            items?: Array<{ owner?: { kind?: string; projectId?: string } }>;
            nextCursor?: string | null;
          };

          if (Array.isArray(payload.items)) {
            const filtered = payload.items.filter(
              (item) =>
                item.owner?.kind === "project" &&
                typeof item.owner.projectId === "string" &&
                selected.has(item.owner.projectId),
            );

            if (filtered.length !== payload.items.length) {
              return knowledgeJson({
                ...payload,
                items: filtered,
                nextCursor: null,
              });
            }
          }
        }

        return response;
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
