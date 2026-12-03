import "server-only";

import type { AmbientReturnedItem } from "./ambient-context";
import type { KnowledgePrincipal } from "./knowledge-types";
import type { ScratchAmbientSource } from "@/lib/db/schema";
import type { SqlTransaction } from "@/lib/db/sql-types";

import { sql } from "drizzle-orm";
import { z } from "zod";
import { isMaisterError } from "@/lib/errors";

import {
  authorizeKnowledgeRevisionRead,
  authorizeSourceRestrictions,
  unavailableKnowledgeReference,
  type KnowledgeAccessWalk,
} from "./knowledge-restrictions";

const sourcesSchema = z.array(
  z.discriminatedUnion("tier", [
    z.object({
      tier: z.literal("owned"),
      recordId: z.string().min(1),
      revision: z.number().int().positive(),
    }),
    z.object({
      tier: z.literal("indexed"),
      projectId: z.string().min(1),
      chunkId: z.string().min(1),
    }),
  ]),
);

export function scratchAmbientSources(
  items: readonly AmbientReturnedItem[],
): ScratchAmbientSource[] {
  return items.map((item) => {
    if (
      item.tier === "owned" &&
      item.recordId &&
      typeof item.revision === "number"
    ) {
      return {
        tier: "owned",
        recordId: item.recordId,
        revision: item.revision,
      };
    }
    if (item.tier === "indexed" && item.ownerId) {
      return {
        tier: "indexed",
        projectId: item.ownerId,
        chunkId: item.chunkId,
      };
    }
    throw unavailableKnowledgeReference();
  });
}

/** A Scratch session can repeat every previous prompt. Recheck the full retained source union. */
export async function authorizeScratchAmbientSources(
  tx: SqlTransaction,
  principal: KnowledgePrincipal,
  retained: unknown,
  baseline: KnowledgeAccessWalk = { visited: [], remaining: 256 },
): Promise<KnowledgeAccessWalk> {
  const sources = sourcesSchema.safeParse(retained);
  if (!sources.success || !sources.data.length)
    throw unavailableKnowledgeReference();
  const recordIds = [
    ...new Set(
      sources.data.flatMap((source) =>
        source.tier === "owned" ? [source.recordId] : [],
      ),
    ),
  ];
  if (recordIds.length) {
    const active = await tx.execute(sql`
      SELECT i.id FROM brain_items i LEFT JOIN projects p ON p.id=i.project_id
      WHERE i.id IN (${sql.join(
        recordIds.map((id) => sql`${id}`),
        sql`, `,
      )})
        AND i.status='active' AND (i.expires_at IS NULL OR i.expires_at>now())
        AND (i.project_id IS NULL OR (p.brain_enabled AND p.archived_at IS NULL))
      FOR SHARE OF i
    `);
    if (active.rows.length !== recordIds.length)
      throw unavailableKnowledgeReference();
  }
  let access = baseline;
  const visited = new Set(baseline.visited);
  for (const source of sources.data) {
    try {
      access = await authorizeSource(source, access);
    } catch (error) {
      // A long historical conversation can span several bounded source walks.
      if (
        !isMaisterError(error) ||
        error.details?.reason !== "knowledge_reference_budget_exceeded"
      )
        throw error;
      access = await authorizeSource(source, { visited: [], remaining: 256 });
    }
    for (const key of access.visited) visited.add(key);
  }
  return { visited: [...visited], remaining: Math.max(0, 256 - visited.size) };

  async function authorizeSource(
    source: ScratchAmbientSource,
    initial: KnowledgeAccessWalk,
  ): Promise<KnowledgeAccessWalk> {
    let access = initial;
    if (source.tier === "owned") {
      access = await authorizeKnowledgeRevisionRead(
        tx,
        principal,
        source.recordId,
        source.revision,
        access,
      );
    } else {
      const { rows } = await tx.execute(sql`
        SELECT s.source_restrictions FROM brain_chunks c
        JOIN brain_sources s ON s.id=c.source_id AND s.enabled
        JOIN projects p ON p.id=c.project_id AND p.brain_enabled AND p.archived_at IS NULL
        WHERE c.id=${source.chunkId} AND c.project_id=${source.projectId}
        FOR SHARE OF c, s, p
      `);
      if (!rows.length) throw unavailableKnowledgeReference();
      access = await authorizeSourceRestrictions(
        tx,
        principal,
        [{ kind: "project", projectId: source.projectId }],
        access,
      );
      access = await authorizeSourceRestrictions(
        tx,
        principal,
        rows[0].source_restrictions,
        access,
      );
    }
    return access;
  }
}
