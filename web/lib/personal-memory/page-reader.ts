import "server-only";

import type { Db } from "@/lib/execution-host/db";
import type { SQL } from "drizzle-orm";

import { sql } from "drizzle-orm";
import pino from "pino";
import { z } from "zod";

import { personalMemoryDependenciesReadable } from "./dependencies";
import {
  personalEmbeddingGeneration,
  supportsPersonalMemoryEmbeddings,
} from "./embeddings";

import { toVectorLiteral } from "@/lib/brain/codec";
import {
  buildMultilingualTsQuerySql,
  MAX_VECTOR_COSINE_DISTANCE,
  RRF_K,
  RRF_WEIGHTS,
} from "@/lib/brain/hybrid-search";
import { isBrainSchemaApplied } from "@/lib/brain/guard";
import { normalizedKnowledgeTagSql } from "@/lib/brain/codec";
import { resolveKnowledgePrincipal } from "@/lib/brain/knowledge-access";
import { configureKnowledgeReadExecution } from "@/lib/brain/knowledge-disclosure";
import { knowledgeRevisionReadPolicyCte } from "@/lib/brain/knowledge-query-policy";
import { embedKnowledgeQuery } from "@/lib/brain/knowledge-search";
import { getVisibleProjectIds } from "@/lib/queries/visible-projects";
import { MaisterError } from "@/lib/errors";
import { contentDigest } from "@/lib/evaluations/digest";
import {
  normalizeKnowledgePath,
  parseKnowledgeMarkdown,
} from "@/lib/knowledge-markdown/codec";
import { MAX_LINKS } from "@/lib/knowledge-markdown/links";
import { knowledgePageTagSchema } from "@/lib/knowledge-markdown/page-metadata-schema";
import {
  InvalidKeysetCursorError,
  parseCursorPayload,
  signCursorPayload,
} from "@/lib/keyset-cursor";
import { postgresTextSchema } from "@/lib/text-schema";
import { truncateUtf16 } from "@/lib/utf8";

const log = pino({
  name: "personal-memory-pages",
  level: process.env.LOG_LEVEL ?? "info",
});
const signedScope = "maister.personal-memory.pages.v1";

export type PersonalMemoryReadGuard = Readonly<{
  authorize(tx: Db): Promise<void>;
  disclose(
    tx: Db,
    references: readonly { id: string; revision: number }[],
  ): Promise<void>;
}>;
const uuid = z.uuid();
const revision = z.number().int().positive().max(2147483647);
const pageSchema = z.object({
  item_id: uuid,
  revision,
  content: z.string(),
  title: z.string().nullable(),
  path: z.string().nullable(),
  tags: z.array(z.string()).nullable(),
  aliases: z.array(z.string()).nullable(),
  frontmatter: z.string().nullable(),
});
const listSchema = z
  .object({
    q: postgresTextSchema.max(2000).optional(),
    tags: z.array(knowledgePageTagSchema).max(10).optional(),
    limit: z.number().int().positive().max(50).default(20),
    cursor: z.string().min(1).max(2048).optional(),
  })
  .strict();
const cursorSchema = z.object({
  scope: z.string().length(64),
  at: z.number().int().nonnegative().max(100000),
});
const selectedPage = z
  .object({ itemId: uuid, revision: revision.optional() })
  .strict();
const connectionRequest = selectedPage.extend({
  direction: z.enum(["in", "out"]).default("out"),
  limit: z.number().int().min(1).max(50).default(20),
  cursor: z.string().min(1).max(2048).optional(),
});
const connectionRow = z.object({
  page: pageSchema.nullable(),
  project_page: z
    .object({ id: z.string(), revision, title: z.string() })
    .nullable(),
  kind: z.enum(["mention", "relation", "shared_tag"]),
  start_offset: z.number().nullable(),
  property: z.enum(["depends_on", "related_to"]).nullable(),
  tags: z.array(z.string()).nullable(),
});

function unavailable(): MaisterError {
  return new MaisterError("PRECONDITION", "Memory item not found", {
    details: { reason: "not_found" },
  });
}

async function personalPageScope(
  db: Db,
  ownerId: string,
): Promise<{
  predicate: SQL;
  projects: readonly string[];
}> {
  const [owner] = (
    await db.execute(sql`
    SELECT role,account_status FROM users WHERE id=${ownerId} FOR SHARE
  `)
  ).rows;

  if (
    !owner ||
    owner.account_status !== "active" ||
    (owner.role !== "admin" &&
      owner.role !== "member" &&
      owner.role !== "viewer")
  )
    throw unavailable();
  const selected = [
    ...(await getVisibleProjectIds(ownerId, owner.role, db)),
  ].sort();
  const projectArray = (ids: readonly string[]) =>
    sql`ARRAY[${sql.join(
      ids.map((project) => sql`${project}`),
      sql`, `,
    )}]::text[]`;
  const eligible =
    owner.role === "admin"
      ? sql`
    SELECT p.id FROM projects p WHERE p.id=ANY(${projectArray(selected)})
      AND p.archived_at IS NULL ORDER BY p.id FOR SHARE OF p
  `
      : sql`
    SELECT p.id FROM projects p JOIN project_members m ON m.project_id=p.id
    WHERE p.id=ANY(${projectArray(selected)}) AND p.archived_at IS NULL AND m.user_id=${ownerId}
    ORDER BY p.id FOR SHARE OF p,m
  `;
  const { rows } = await db.execute(eligible);
  const projects = rows.map((row) => z.string().parse(row.id));
  const visible = projectArray(projects);

  return {
    projects,
    predicate: sql`i.user_id=${ownerId} AND i.forgotten_at IS NULL
      AND (i.valid_until IS NULL OR i.valid_until > now())
      AND (i.project_id IS NULL OR i.project_id=ANY(${visible}))
      AND i.source_project_ids <@ ${visible}
      AND ${personalMemoryDependenciesReadable(sql`i.source_refs`, sql`i.user_id`)}`,
  };
}
function displayTitle(row: z.infer<typeof pageSchema>): string {
  return (
    truncateUtf16(
      row.title ?? row.content.trim().split("\n", 1)[0] ?? "",
      256,
    ) || "Memory"
  );
}
function personalReference(row: z.infer<typeof pageSchema>) {
  return {
    kind: "personal" as const,
    id: row.item_id,
    revision: row.revision,
    label: displayTitle(row),
  };
}
function pageDto(row: z.infer<typeof pageSchema>) {
  return {
    itemId: row.item_id,
    revision: row.revision,
    title: displayTitle(row),
    path: row.path,
    tags: row.tags ?? [],
    aliases: row.aliases ?? [],
    content: row.content,
    destination: "personal" as const,
    ...(row.frontmatter != null && { frontmatter: row.frontmatter }),
  };
}

async function selectPersonalMemoryRevision(
  db: Db,
  scope: SQL,
  selector: z.infer<typeof selectedPage>,
) {
  const [row] = (
    await db.execute(sql`
    SELECT r.*,i.revision AS head_revision FROM librarian_memory_items i JOIN librarian_memory_item_revisions r
      ON r.item_id=i.id AND r.revision=coalesce(${selector.revision ?? null},i.revision)
    WHERE i.id=${selector.itemId} AND ${scope} FOR SHARE OF i
  `)
  ).rows;

  if (!row) throw unavailable();

  return pageSchema.extend({ head_revision: revision }).parse(row);
}

export async function openPersonalMemoryPage(
  db: Db,
  ownerId: string,
  selector: { itemId: string; revision?: number },
  guard?: PersonalMemoryReadGuard,
) {
  if (!selectedPage.safeParse(selector).success)
    throw new MaisterError("CONFIG", "Invalid personal memory page selector");

  return db.transaction(async (tx) => {
    await guard?.authorize(tx);
    const scope = await personalPageScope(tx, ownerId);
    const page = pageDto(
      await selectPersonalMemoryRevision(tx, scope.predicate, selector),
    );

    await guard?.disclose(tx, [{ id: page.itemId, revision: page.revision }]);

    log.debug(
      { ownerId, itemId: page.itemId, revision: page.revision },
      "personal memory page read",
    );

    return page;
  });
}

export async function listPersonalMemoryRevisions(
  db: Db,
  ownerId: string,
  itemId: string,
  before?: number,
) {
  return db.transaction(async (tx) => {
    const scope = await personalPageScope(tx, ownerId);
    const page = await selectPersonalMemoryRevision(tx, scope.predicate, {
      itemId,
    });
    const { rows } = await tx.execute(sql`
      SELECT revision FROM librarian_memory_item_revisions WHERE item_id=${page.item_id} AND revision<=${page.revision}
        AND (${before ?? null}::int IS NULL OR revision<${before ?? null}::int)
      ORDER BY revision DESC LIMIT 21
    `);
    const revisions = rows.map((row) => revision.parse(row.revision));

    return {
      revisions: revisions.slice(0, 20),
      next: revisions.length > 20 ? revisions[19] : undefined,
    };
  });
}

export async function traversePersonalMemoryConnections(
  db: Db,
  ownerId: string,
  input: z.input<typeof connectionRequest>,
  browserFilter?: "links",
) {
  const parsed = connectionRequest.safeParse(input);

  if (!parsed.success)
    throw new MaisterError(
      "CONFIG",
      "Invalid personal memory connection selector",
    );

  return readPersonalMemoryConnections(db, ownerId, parsed.data, browserFilter);
}

export async function readPersonalMemoryInlineTargets(
  db: Db,
  ownerId: string,
  selector: { itemId: string; revision: number },
) {
  const parsed = selectedPage.safeParse(selector);

  if (!parsed.success)
    throw new MaisterError("CONFIG", "Invalid personal memory page selector");

  return readPersonalMemoryConnections(
    db,
    ownerId,
    { ...parsed.data, direction: "out", limit: MAX_LINKS },
    "mentions",
  );
}

function readPersonalMemoryConnections(
  db: Db,
  ownerId: string,
  input: z.output<typeof connectionRequest>,
  filter?: "links" | "mentions",
) {
  const { itemId, direction, limit, cursor } = input;

  return db.transaction(async (tx) => {
    const { projects, predicate } = await personalPageScope(tx, ownerId);
    const from = await selectPersonalMemoryRevision(tx, predicate, input);
    const scope = contentDigest({
      operation: "connections",
      ownerId,
      projects,
      itemId,
      revision: from.revision,
      direction,
      limit,
      ...(filter && { filter }),
    });
    const offset = pageOffset(cursor, scope);
    const edges =
      direction === "out"
        ? sql`
      SELECT l.*,l.target_id AS endpoint_id,coalesce(l.target_revision,e.head_revision) AS endpoint_revision
      FROM librarian_memory_links l JOIN eligible e ON e.id=l.target_id
      WHERE l.item_id=${itemId} AND l.revision=${from.revision} AND l.target_kind='personal'
    `
        : sql`
      SELECT l.*,l.item_id AS endpoint_id,l.revision AS endpoint_revision
      FROM librarian_memory_links l JOIN eligible e ON e.id=l.item_id AND e.head_revision=l.revision
      WHERE l.target_id=${itemId} AND l.target_kind='personal'
        AND (l.target_revision=${from.revision} OR (l.target_revision IS NULL AND ${from.revision === from.head_revision}))
    `;
    const principal = await resolveKnowledgePrincipal(
      tx,
      { kind: "user", userId: ownerId },
      "knowledge:read",
    );
    const targetPolicy = knowledgeRevisionReadPolicyCte(
      principal,
      sql`
      SELECT l.target_id AS record_id,coalesce(l.target_revision,i.current_revision) AS revision
      FROM librarian_memory_links l JOIN brain_items i ON i.id=l.target_id
      WHERE l.item_id=${itemId} AND l.revision=${from.revision} AND l.target_kind='knowledge'
    `,
    );
    const projectEdges =
      direction === "out" && (await isBrainSchemaApplied(tx))
        ? sql`
      UNION ALL
      SELECT NULL,jsonb_build_object('id',i.id,'revision',r.revision,'title',r.title),l.kind,l.start_offset,l.property,
        NULL::text[],l.target_id,l.occurrence
      FROM librarian_memory_links l JOIN brain_items i ON i.id=l.target_id
      JOIN brain_record_revisions r ON r.record_id=i.id AND r.revision=coalesce(l.target_revision,i.current_revision)
      WHERE l.item_id=${itemId} AND l.revision=${from.revision} AND l.target_kind='knowledge'
        AND EXISTS (${targetPolicy} SELECT 1 FROM knowledge_readable_records k WHERE k.id=i.id)
    `
        : sql.empty();
    const sharedTags = filter
      ? sql.empty()
      : sql`
        UNION ALL
        SELECT to_jsonb(r),NULL::jsonb,'shared_tag',NULL,NULL,matched.tags,r.item_id,-1
        FROM eligible e JOIN librarian_memory_item_revisions r ON r.item_id=e.id AND r.revision=e.head_revision
        CROSS JOIN LATERAL (
          SELECT array_agg(tag ORDER BY tag) AS tags FROM (
            SELECT ${normalizedKnowledgeTagSql(sql`value`)} AS tag FROM jsonb_array_elements_text(r.tags)
            INTERSECT SELECT ${normalizedKnowledgeTagSql(sql`value`)} FROM jsonb_array_elements_text(${JSON.stringify(from.tags ?? [])}::jsonb)
          ) overlap WHERE tag <> ''
        ) matched
        WHERE e.id<>${itemId} AND matched.tags IS NOT NULL
    `;

    await configureKnowledgeReadExecution(tx, "user");
    const { rows } = await tx.execute(sql`
      WITH eligible AS MATERIALIZED (
        SELECT i.id,i.revision AS head_revision FROM librarian_memory_items i
        WHERE ${predicate} ORDER BY i.id FOR SHARE OF i
      ), attached AS (
        ${edges}
      ), connections AS (
        SELECT to_jsonb(r) AS page,NULL::jsonb AS project_page,l.kind,l.start_offset,l.property,NULL::text[] AS tags,l.endpoint_id,l.occurrence
        FROM attached l JOIN librarian_memory_item_revisions r ON r.item_id=l.endpoint_id AND r.revision=l.endpoint_revision
        ${sharedTags}
        ${projectEdges}
      )
      SELECT * FROM connections
      ${filter === "mentions" ? sql`WHERE kind='mention'` : sql.empty()}
      ORDER BY kind,endpoint_id,occurrence LIMIT ${limit + 1} OFFSET ${offset}
    `);
    const items = z
      .array(connectionRow)
      .parse(rows.slice(0, limit))
      .map((row) => {
        const source = direction === "in" && row.page ? row.page : from;
        const target = row.project_page
          ? {
              kind: "knowledge" as const,
              id: row.project_page.id,
              revision: row.project_page.revision,
              label: row.project_page.title,
            }
          : personalReference(direction === "in" ? from : (row.page ?? from));
        const context =
          filter !== "mentions" && row.kind === "mention"
            ? parseKnowledgeMarkdown(source.content).links.find(
                (link) => link.start === row.start_offset,
              )?.context
            : undefined;

        return {
          kind: row.kind,
          source: personalReference(source),
          target,
          ...(context && { context: truncateUtf16(context, 1000) }),
          ...(row.kind === "mention" &&
            row.start_offset !== null && { offset: row.start_offset }),
          ...(row.property && { property: row.property }),
          ...(row.tags && { tags: row.tags }),
        };
      });

    return { items, nextCursor: nextPage(scope, offset, limit, rows.length) };
  });
}

function pageOffset(raw: string | undefined, scope: string): number {
  if (raw === undefined) return 0;
  const cursor = cursorSchema.safeParse(parseCursorPayload(signedScope, raw));

  if (!cursor.success || cursor.data.scope !== scope)
    throw new InvalidKeysetCursorError(
      "The My Memory cursor no longer matches this selection",
    );

  return cursor.data.at;
}
function nextPage(
  scope: string,
  offset: number,
  limit: number,
  size: number,
): string | null {
  return size > limit
    ? signCursorPayload(signedScope, { scope, at: offset + limit })
    : null;
}

export type PersonalMemorySearchInput = z.input<typeof listSchema>;
export async function searchPersonalMemoryPages(
  db: Db,
  ownerId: string,
  raw: PersonalMemorySearchInput,
  guard?: PersonalMemoryReadGuard,
) {
  const parsed = listSchema.safeParse(raw);

  if (!parsed.success)
    throw new MaisterError("CONFIG", "Invalid My Memory search filters");
  const { limit, cursor } = parsed.data;
  const query = parsed.data.q?.trim() ?? "";
  const tags = [...new Set(parsed.data.tags ?? [])].sort();
  const embedding =
    query && (await supportsPersonalMemoryEmbeddings(db))
      ? await embedKnowledgeQuery(db, query, {
          circuitBreakerKey: "personal-memory-search",
          timeoutMs: 1500,
        })
      : null;

  return db.transaction(async (tx) => {
    await guard?.authorize(tx);
    const { projects, predicate } = await personalPageScope(tx, ownerId);
    const vector = embedding?.mode === "hybrid" ? embedding : null;
    const generation = vector
      ? personalEmbeddingGeneration(vector.model, vector.dimensions)
      : null;
    const scope = contentDigest({
      ownerId,
      projects,
      query,
      tags,
      limit,
      generation,
    });
    const offset = pageOffset(cursor, scope);
    const fts =
      buildMultilingualTsQuerySql(query)?.broadTsQuery ?? sql`''::tsquery`;
    const document = sql`public.maister_build_multilingual_tsv(coalesce(r.title,''),r.content,coalesce(r.tags::text,''),coalesce(r.aliases::text,''))`;
    const trgm = sql`greatest(similarity(left(r.content,4000),${query}),similarity(coalesce(r.title,''),${query}))`;
    const distance = vector
      ? sql`e.vector <=> ${toVectorLiteral(vector.vector)}::vector`
      : sql`NULL::float8`;
    const vectors = vector
      ? sql`
      JOIN librarian_conversations c ON c.user_id=i.user_id
      LEFT JOIN librarian_memory_embeddings e ON e.user_id=i.user_id
        AND e.item_id=i.id AND e.revision=i.revision AND e.forget_generation=c.forget_generation
        AND e.model=${vector.model} AND e.dimensions=${vector.dimensions} AND e.generation=${generation}
        AND e.state='ready' AND e.body_hash=encode(sha256(convert_to(r.content,'UTF8')),'hex')
        AND EXISTS (SELECT FROM platform_runtime_settings s WHERE s.id='singleton'
          AND s.embedding_base_url IS NOT NULL AND s.embedding_model=e.model AND s.embedding_dimensions=e.dimensions)
    `
      : sql.empty();
    const { rows } = await tx.execute(sql`
      WITH eligible AS MATERIALIZED (
        SELECT r.*, i.updated_at AS last_updated, ${distance} AS distance,
          (${document} @@ ${fts}) AS fts_match, ts_rank_cd(${document},${fts}) AS fts_score, ${trgm} AS trgm_score
        FROM librarian_memory_items i JOIN librarian_memory_item_revisions r ON r.item_id=i.id AND r.revision=i.revision
        ${vectors}
        WHERE ${predicate} AND NOT EXISTS (
          SELECT value FROM jsonb_array_elements_text(${JSON.stringify(tags)}::jsonb)
          EXCEPT SELECT ${normalizedKnowledgeTagSql(sql`value`)} FROM jsonb_array_elements_text(r.tags)
        ) FOR SHARE OF i
      ), branches AS (
        SELECT *, coalesce(distance <= ${MAX_VECTOR_COSINE_DISTANCE}, false) AS vector_match,
          (trgm_score >= 0.25) AS trgm_match FROM eligible
      ), ranked AS (
        SELECT *,
          CASE WHEN vector_match THEN ${RRF_WEIGHTS.vector}::float8/(${RRF_K}+row_number() OVER(PARTITION BY vector_match ORDER BY distance,item_id)) ELSE 0 END
          + CASE WHEN fts_match THEN ${RRF_WEIGHTS.fts}::float8/(${RRF_K}+row_number() OVER(PARTITION BY fts_match ORDER BY fts_score DESC,item_id)) ELSE 0 END
          + CASE WHEN trgm_match THEN ${RRF_WEIGHTS.trigram}::float8/(${RRF_K}+row_number() OVER(PARTITION BY trgm_match ORDER BY trgm_score DESC,item_id)) ELSE 0 END AS score
        FROM branches WHERE ${query === ""} OR fts_match OR trgm_match OR vector_match
      )
      SELECT * FROM ranked ORDER BY score DESC,last_updated DESC,item_id LIMIT ${limit + 1} OFFSET ${offset}
    `);
    const items = rows.slice(0, limit).map((row) => {
      const page = pageSchema.parse(row);
      const matchedBy = [
        row.vector_match === true ? "vector" : null,
        row.fts_match === true ? "fts" : null,
        row.trgm_match === true ? "trigram" : null,
      ].filter((match) => match !== null);

      return {
        ref: personalReference(page),
        path: page.path,
        snippet: truncateUtf16(page.content, 1000),
        ...(matchedBy.length > 0 && { matchedBy }),
      };
    });

    await guard?.disclose(
      tx,
      items.map(({ ref }) => ref),
    );
    log.debug(
      { count: items.length, operation: "search" },
      "personal memory navigation page read",
    );

    return {
      items,
      retrievalMode: vector ? ("hybrid" as const) : ("lexical-only" as const),
      nextCursor: nextPage(scope, offset, limit, rows.length),
    };
  });
}

export async function browsePersonalMemoryFolders(
  db: Db,
  ownerId: string,
  path: string,
  limit = 20,
  cursor?: string,
) {
  const root = path === "" ? "" : normalizeKnowledgePath(path).key + "/";
  const parts = root === "" ? 1 : root.split("/").length;

  return db.transaction(async (tx) => {
    const { projects, predicate } = await personalPageScope(tx, ownerId);
    const scope = contentDigest({
      operation: "folders",
      ownerId,
      projects,
      path: root,
      limit,
    });
    const offset = pageOffset(cursor, scope);
    const { rows } = await tx.execute(sql`
      WITH eligible AS (
        SELECT r.*, substring(i.path_key FROM char_length(${root}) + 1) AS leaf,
          array_to_string((string_to_array(i.path,'/'))[1:${parts}],'/') AS child_path
        FROM librarian_memory_items i
        JOIN librarian_memory_item_revisions r ON r.item_id=i.id AND r.revision=i.revision
        WHERE ${predicate} AND starts_with(i.path_key,${root}) FOR SHARE OF i
      ), entries AS (
        SELECT 'folder' AS kind, split_part(leaf,'/',1) AS leaf, min(child_path COLLATE "C") AS path,
          NULL::jsonb AS page FROM eligible WHERE strpos(leaf,'/')>0 GROUP BY split_part(leaf,'/',1)
        UNION ALL
        SELECT 'page',leaf,path,to_jsonb(eligible) FROM eligible WHERE strpos(leaf,'/')=0
      )
      SELECT * FROM entries ORDER BY kind,leaf COLLATE "C" LIMIT ${limit + 1} OFFSET ${offset}
    `);
    const folders: { path: string; label: string }[] = [];
    const items: ReturnType<typeof personalReference>[] = [];

    for (const row of rows.slice(0, limit)) {
      if (row.kind === "folder" && typeof row.path === "string")
        folders.push({ path: row.path, label: row.path.split("/").at(-1)! });
      else items.push(personalReference(pageSchema.parse(row.page)));
    }

    return {
      folders,
      items,
      nextCursor: nextPage(scope, offset, limit, rows.length),
    };
  });
}
