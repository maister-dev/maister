import "server-only";

import type { SQL } from "drizzle-orm";
import type { SqlTransaction } from "@/lib/db/sql-types";
import type { KnowledgeAccessRestriction } from "@/lib/company/types";

import { sql } from "drizzle-orm";
import { z } from "zod";

import { personalMemoryDependenciesReadable } from "./dependencies";

import { unavailableKnowledgeReference } from "@/lib/brain/knowledge-reference-error";

export type PersonalMemoryReference = Readonly<{
  itemId: string;
  revision: number;
}>;

export function scratchReadPersonalMemorySql(ownerId: SQL, runId: SQL): SQL {
  return sql`EXISTS (SELECT FROM librarian_memory_read_receipts receipt
    WHERE receipt.user_id=${ownerId} AND receipt.consumer_kind='scratch' AND receipt.consumer_id=${runId})`;
}

/** Receipt identities survive source deletion. Verify each exact revision under the current owner. */
export async function scratchPersonalMemorySources(
  tx: SqlTransaction,
  ownerId: string,
  runId: string,
): Promise<{
  references: PersonalMemoryReference[];
  restrictions: KnowledgeAccessRestriction[];
}> {
  const { rows } = await tx.execute(sql`
    WITH pins AS (
      SELECT DISTINCT item_id,revision FROM librarian_memory_read_receipts
      WHERE user_id=${ownerId} AND consumer_kind='scratch' AND consumer_id=${runId}
    )
    SELECT p.item_id,p.revision,page.project_id,page.source_project_ids,page.id IS NOT NULL AS available
    FROM pins p LEFT JOIN LATERAL (
      SELECT i.id,i.project_id,i.source_project_ids FROM librarian_memory_items i
      JOIN librarian_memory_item_revisions v ON v.item_id=i.id AND v.revision=p.revision
      WHERE i.id=p.item_id AND i.user_id=${ownerId} AND i.forgotten_at IS NULL
        AND (i.valid_until IS NULL OR i.valid_until>now())
        AND ${personalMemoryDependenciesReadable(sql`i.source_refs`, sql`i.user_id`)}
      FOR SHARE OF i,v
    ) page ON true ORDER BY p.item_id,p.revision
  `);
  const projects = new Set<string>();
  const references: PersonalMemoryReference[] = [];

  for (const row of rows) {
    if (row.available !== true) throw unavailableKnowledgeReference();
    references.push({
      itemId: z.string().parse(row.item_id),
      revision: z.number().int().positive().parse(row.revision),
    });
    if (row.project_id !== null) projects.add(z.string().parse(row.project_id));
    for (const project of z.array(z.string()).parse(row.source_project_ids))
      projects.add(project);
  }
  if (projects.size) {
    const active = await tx.execute(sql`
      SELECT id FROM projects WHERE id IN (${sql.join(
        [...projects].map((id) => sql`${id}`),
        sql`, `,
      )})
        AND archived_at IS NULL ORDER BY id FOR SHARE
    `);

    if (active.rows.length !== projects.size)
      throw unavailableKnowledgeReference();
  }

  return {
    references,
    restrictions: [...projects]
      .sort()
      .map((projectId) => ({ kind: "project_visibility", projectId })),
  };
}
