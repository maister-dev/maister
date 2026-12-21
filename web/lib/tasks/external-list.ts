import "server-only";
import type { TokenActor } from "@/lib/tokens/verify";

import { and, desc, eq, lt, or, sql } from "drizzle-orm";
import { z } from "zod";

import { getDb } from "@/lib/db/client";
import { tasks } from "@/lib/db/schema";
import { isMaisterError } from "@/lib/errors";
import { privateJson } from "@/lib/api/private-json";
import { projectTaskRows } from "@/lib/services/tasks";
import { contentDigest } from "@/lib/evaluations/digest";
import { lockPublicProjectAuthority } from "@/lib/tokens/public-project-authority";
import {
  issueCursor,
  readCursor,
  resyncRequired,
  snapshotRetention,
} from "@/lib/tokens/snapshot-cursor";

const query = z.strictObject({
  pagination: z.literal("snapshot"),
  limit: z.coerce.number().int().min(1).max(100).default(50),
  cursor: z.string().min(1).max(2048).optional(),
  status: z.enum(["Backlog", "InFlight", "Done", "Abandoned"]).optional(),
});

export async function taskSnapshot(
  params: URLSearchParams,
  actor: TokenActor,
  projectId: string,
) {
  const parsed = query.safeParse(Object.fromEntries(params));

  if (!parsed.success || new Set(params.keys()).size !== params.size)
    return privateJson(
      { code: "CONFIG", message: "Invalid task snapshot parameters" },
      422,
    );
  const kind = actor.publicCredential;

  if (!kind)
    return privateJson(
      { code: "UNAUTHORIZED", message: "Public bearer required" },
      403,
    );
  const { status, limit, cursor } = parsed.data;

  return getDb().transaction(
    async (tx) => {
      const { tokenId, ownerUserId } = actor;

      try {
        await lockPublicProjectAuthority(
          tx,
          { kind, ownerUserId, tokenId },
          projectId,
          ["tasks:read"],
          ["readBoard"],
        );
      } catch (error) {
        if (
          isMaisterError(error) &&
          error.details?.reason === "public_project_grant_changed"
        )
          return privateJson(
            { code: "NOT_FOUND", message: "Project unavailable" },
            404,
          );
        throw error;
      }
      const scope = {
        tokenId,
        projectId,
        ownerUserId,
        status: status ?? null,
        limit,
        scopes: actor.scopes,
      };
      const prior = cursor ? readCursor("tasks", scope, cursor) : null;

      if (cursor && !prior) return resyncRequired();
      const where = and(
        eq(tasks.projectId, projectId),
        status ? eq(tasks.status, status) : undefined,
      );
      const [population] = await tx
        .select({
          count: sql<string>`count(*)::text`,
          digest: sql<string>`sum(hashtextextended(row(${tasks.number},${tasks.id},${tasks.status},${tasks.revision},${tasks.updatedAt})::text,0))::text`,
        })
        .from(tasks)
        .where(where);
      const version = contentDigest(population);

      if (prior && prior.version !== version) return resyncRequired();
      const anchor = prior?.anchor ? prior.anchor.split("/", 2) : undefined;
      const rows = await tx
        .select()
        .from(tasks)
        .where(
          and(
            where,
            anchor
              ? or(
                  lt(tasks.number, Number(anchor[0])),
                  and(
                    eq(tasks.number, Number(anchor[0])),
                    lt(tasks.id, anchor[1]),
                  ),
                )
              : undefined,
          ),
        )
        .orderBy(desc(tasks.number), desc(tasks.id))
        .limit(limit + 1);
      const selected = rows.slice(0, limit);
      const last = selected.at(-1);
      const expiresAt = prior?.expiresAt ?? Date.now() + snapshotRetention;
      const snapshot = issueCursor("tasks", scope, {
        version,
        expiresAt,
        anchor: "",
      });

      return privateJson({
        tasks: await projectTaskRows(tx, selected),
        snapshot,
        resumeCursor: snapshot,
        ...(rows.length > limit && last
          ? {
              nextCursor: issueCursor("tasks", scope, {
                version,
                expiresAt,
                anchor: last.number + "/" + last.id,
              }),
            }
          : {}),
      });
    },
    { isolationLevel: "repeatable read" },
  );
}
