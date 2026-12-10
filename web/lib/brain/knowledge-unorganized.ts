import "server-only";

import type { KnowledgeDatabase } from "./knowledge-access";
import type { KnowledgeSourceSelection } from "./knowledge-workspace-sources";

import { sql } from "drizzle-orm";
import { z } from "zod";

import {
  authorizeKnowledge,
  resolveKnowledgePrincipal,
} from "./knowledge-access";
import {
  knowledgeReadPolicyCte,
  knowledgeSourceRestrictionsReadable,
} from "./knowledge-query-policy";
import {
  authorizeWorkspaceRun,
  knowledgeSourceSelectionSchema,
} from "./knowledge-workspace-sources";
import { configureKnowledgeReadExecution } from "./knowledge-disclosure";

import { requireProjectActionForUser } from "@/lib/authz";
import { isMaisterError } from "@/lib/errors";
import { postgresTextSchema } from "@/lib/text-schema";
import { truncateUtf16 } from "@/lib/utf8";
import { TERMINAL_RUN_STATUSES } from "@/lib/runs/run-status-sets";

type UnorganizedKind = "knowledge" | "repository_section" | "run";
export type UnorganizedItem = Readonly<{
  source: KnowledgeSourceSelection;
  label: string;
  excerpt?: string;
}>;
export const unorganizedQuerySchema = z.strictObject({
  projectId: postgresTextSchema.min(1).max(128),
  q: postgresTextSchema.max(2000).default(""),
  offset: z.coerce.number().int().min(0).max(10000).default(0),
  kind: z.enum(["knowledge", "repository_section", "run"]).default("knowledge"),
});

const rowSchema = z.object({
  id: z.string(),
  label: z.string(),
  kind: z.enum(["knowledge", "repository_section", "run", "run_result"]),
  revision: z.number().int().positive().nullable(),
  excerpt: z.string().nullable(),
});
const size = 20;

export async function listUnorganizedKnowledge(
  db: KnowledgeDatabase,
  userId: string,
  input: {
    projectId: string;
    q: string;
    offset: number;
    kind: UnorganizedKind;
  },
): Promise<{ items: UnorganizedItem[]; nextOffset: number | null }> {
  const { projectId, kind, offset } = input;
  const query = input.q.trim();
  const principal = { kind: "user" as const, userId };
  const owner = { kind: "project" as const, projectId };

  return db.transaction(async (tx) => {
    await configureKnowledgeReadExecution(tx, principal.kind);
    await authorizeKnowledge(tx, principal, owner, "knowledge:read");
    await requireProjectActionForUser(userId, projectId, "readBoard");
    if (kind !== "knowledge")
      await requireProjectActionForUser(userId, projectId, "readRepoFiles");
    const identity = await resolveKnowledgePrincipal(
      tx,
      principal,
      "knowledge:read",
    );
    const readable = knowledgeReadPolicyCte(
      identity,
      sql`i.project_id=${projectId} AND i.status='active'`,
    );
    const statement =
      kind === "knowledge"
        ? sql`
      SELECT 'knowledge' AS kind,id,title AS label,current_revision AS revision,left(content,1500) AS excerpt,
        row_number() OVER (ORDER BY title,id) AS position
      FROM knowledge_readable_records WHERE path_key IS NULL AND (expires_at IS NULL OR expires_at>now())
        AND (${query}='' OR strpos(lower(title || ' ' || content),lower(${query}))>0)
      ORDER BY title,id
    `
        : kind === "repository_section"
          ? sql`
      SELECT 'repository_section' AS kind,c.id,c.path || coalesce(':' || (c.source_range->>'startLine'), '') AS label,
        NULL::integer AS revision,left(c.content,8192) AS excerpt, row_number() OVER (ORDER BY c.path,c.stable_id,c.id) AS position
      FROM brain_chunks c JOIN brain_sources s ON s.id=c.source_id AND s.enabled AND s.project_id=c.project_id
      WHERE c.project_id=${projectId} AND (c.path IS NOT NULL)
        AND (${query}='' OR strpos(lower(c.path || ' ' || c.content),lower(${query}))>0)
        AND ${knowledgeSourceRestrictionsReadable(identity, sql`s.source_restrictions`)}
      ORDER BY c.path,c.stable_id,c.id
    `
          : sql`
      SELECT CASE WHEN result.revision IS NULL THEN 'run' ELSE 'run_result' END AS kind,r.id,
        p.task_key || '-' || t.number || ' · ' || t.title AS label,result.revision,left(result.value::text,8192) AS excerpt,
        row_number() OVER (ORDER BY r.created_at DESC,r.id) AS position
      FROM runs r JOIN tasks t ON t.id=r.task_id AND t.project_id=r.project_id JOIN projects p ON p.id=r.project_id
      LEFT JOIN LATERAL (
        SELECT revision,value FROM run_results WHERE run_id=r.id AND validity<>'invalid' ORDER BY revision DESC LIMIT 1
      ) result ON true
      WHERE r.project_id=${projectId} AND r.run_kind<>'scratch' AND r.status IN (${sql.join(
        [...TERMINAL_RUN_STATUSES, "Review"].map((status) => sql`${status}`),
        sql`,`,
      )})
        AND (${query}='' OR strpos(lower(t.title || ' ' || p.task_key || '-' || t.number),lower(${query}))>0)
      ORDER BY r.created_at DESC,r.id
    `;
    const { rows } = await tx.execute(sql`
      ${readable}, already_organized AS (
        SELECT l.target_kind,l.target_id,l.target_revision FROM brain_workspace_link_occurrences l
        JOIN knowledge_readable_records r ON r.id=l.record_id AND r.current_revision=l.revision
        WHERE r.path_key IS NOT NULL AND l.kind='source'
      )
      SELECT * FROM (${statement}) candidates WHERE NOT EXISTS(
        SELECT FROM already_organized l WHERE l.target_kind=candidates.kind AND l.target_id=candidates.id
          AND (l.target_revision IS NULL OR l.target_revision=candidates.revision)
      ) ORDER BY candidates.position LIMIT ${kind === "run" ? 96 : size + 1} OFFSET ${offset}
    `);
    const items: UnorganizedItem[] = [];
    let consumed = 0;

    for (const raw of rows) {
      const row = rowSchema.parse(raw);

      try {
        if (kind === "run")
          await authorizeWorkspaceRun(tx, principal, owner, row.id);
      } catch (error) {
        if (
          !isMaisterError(error) ||
          (error.code !== "UNAUTHORIZED" &&
            error.details?.reason !== "knowledge_reference_unavailable")
        )
          throw error;
        consumed++;
        continue;
      }
      if (items.length === size)
        return { items, nextOffset: offset + consumed };
      const label = truncateUtf16(row.label, 256);
      const source = knowledgeSourceSelectionSchema.parse({
        id: row.id,
        kind: row.kind,
        label,
        ...(row.revision !== null && { revision: row.revision }),
      });

      items.push({
        source,
        label,
        ...(row.excerpt !== null && { excerpt: row.excerpt }),
      });
      consumed++;
    }
    const nextOffset =
      kind === "run" && rows.length === 96 && items.length > 0
        ? offset + consumed
        : null;

    return { items, nextOffset };
  });
}
