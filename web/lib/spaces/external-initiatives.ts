import "server-only";
import { z } from "zod";
import { sql } from "drizzle-orm";

import { assertActiveSpaceActorInTx, spaceNotFound } from "./access";
import { pageParams, queryInput } from "./external";
import { lockSpaceToken } from "./external-authority";
import { spaceFailure } from "./external-http";
import { spaceJson } from "./http";
import { initiativeProgress, initiativePage } from "./initiatives";

import { getDb } from "@/lib/db/client";
import { handleOwnedExt } from "@/lib/tokens/owned-ext-handler";
import {
  issueCursor,
  readCursor,
  resyncRequired,
  snapshotRetention,
} from "@/lib/tokens/snapshot-cursor";
import { contentDigest } from "@/lib/evaluations/digest";

export function initiativeResponse(
  request: Request,
  params: { spaceId: string; initiativeId?: string },
  action: "list" | "get",
) {
  const endpoint =
    action === "list" ? "externalInitiativeList" : "externalInitiativeGet";

  return handleOwnedExt(
    request,
    {
      publicCredentials: ["P"],
      method: "GET",
      scopeLabel: "initiatives:read",
      endpoint,
    },
    async ({ actor }) =>
      getDb().transaction(
        async (tx) => {
          const { userId, scopes } = await lockSpaceToken(
            tx,
            actor,
            "initiatives:read",
          );
          const viewer = {
            ...(await assertActiveSpaceActorInTx(tx, userId)),
            knowledgeTokenId: actor.tokenId,
          };
          const spaceId = z.uuid().parse(params.spaceId);

          if (action === "get") {
            z.strictObject({}).parse(queryInput(request));

            return spaceJson(
              await initiativeProgress(
                tx,
                viewer,
                scopes,
                spaceId,
                z.uuid().parse(params.initiativeId),
              ),
            );
          }
          const { cursor, limit } = z
            .strictObject(pageParams)
            .parse(queryInput(request));
          const scope = { token: actor.tokenId, spaceId, limit };
          const position = cursor
            ? readCursor("initiatives", scope, cursor)
            : null;
          const membershipRows = (
            await tx.execute(sql`SELECT s.scope_generation,s.revision,m.role,
 (SELECT jsonb_agg(jsonb_build_array(pm.project_id,pm.role) ORDER BY pm.project_id) FROM project_members pm JOIN space_projects sp ON sp.project_id=pm.project_id WHERE pm.user_id=${userId} AND sp.space_id=s.id) grants
 FROM spaces s JOIN space_members m ON m.space_id=s.id AND m.user_id=${userId} WHERE s.id=${spaceId} AND s.status='active' AND s.retired_at IS NULL`)
          ).rows;

          if (!membershipRows.length) throw spaceNotFound();
          const version = contentDigest(membershipRows);

          if (cursor && position?.version !== version) return resyncRequired();
          const page = await initiativePage(tx, viewer, scopes, spaceId, {
            limit,
            cursor: position?.anchor,
          });

          return spaceJson({
            items: page.items,
            ...(page.nextCursor
              ? {
                  nextCursor: issueCursor("initiatives", scope, {
                    version,
                    anchor: page.nextCursor,
                    expiresAt:
                      position?.expiresAt ?? Date.now() + snapshotRetention,
                  }),
                }
              : {}),
          });
        },
        { isolationLevel: "repeatable read" },
      ),
    (error) => spaceFailure(error, endpoint),
  );
}
