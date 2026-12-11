import "server-only";

import type { KnowledgeAccessRestriction, Owner } from "@/lib/company/types";
import type { SQL } from "drizzle-orm";
import type { SpaceKnowledgeRead } from "@/lib/spaces/knowledge-disclosure";
import type { KnowledgePrincipal } from "./knowledge-types";
import type { KnowledgeWorkspaceReadScope } from "./knowledge-query-policy";
import type {
  KnowledgeRecordRead,
  KnowledgeRecordSelector,
} from "./knowledge-records";
import type {
  KnowledgeDatabase,
  KnowledgePrincipalIdentity,
  KnowledgeTransaction,
} from "./knowledge-access";

import { sql } from "drizzle-orm";
import pino from "pino";
import { z } from "zod";

import { normalizedKnowledgeTagSql } from "./codec";
import {
  retainKnowledgeNavigation,
  retainSpaceKnowledgeNavigation,
  type TraceRef,
} from "./knowledge-navigation-receipts";
import { resolveKnowledgePrincipal } from "./knowledge-access";
import {
  InvalidKeysetCursorError,
  knowledgeCursorScope,
  parseKnowledgeCursor,
  signKnowledgeCursor,
} from "./knowledge-cursor";
import {
  lockKnowledgeReadConsumer,
  recordKnowledgeDisclosure,
} from "./knowledge-disclosure";
import {
  knowledgeReadPolicyCte,
  knowledgeRevisionReadPolicyCte,
  knowledgeWorkspaceOwnerPolicy,
} from "./knowledge-query-policy";
import { readKnowledgeRecord } from "./knowledge-records";
import { readableWorkspaceRunReferences } from "./knowledge-workspace-sources";
import {
  restrictionsForKnowledgeAccess,
  unavailableKnowledgeReference,
} from "./knowledge-restrictions";

import { redactQueryError } from "@/lib/db/pg-error";
import {
  normalizeKnowledgePath,
  parseKnowledgeMarkdown,
} from "@/lib/knowledge-markdown/codec";
import { MAX_LINKS } from "@/lib/knowledge-markdown/links";
import {
  isSpaceCompanyKnowledgeEnabled,
  lockSpaceKnowledgeRead,
  recordSpaceKnowledgeRead,
} from "@/lib/spaces/knowledge-disclosure";
import { truncateUtf16 } from "@/lib/utf8";

const log = pino({
  name: "brain:knowledge-navigation",
  level: process.env.LOG_LEVEL ?? "info",
});

const cursorSchema = z
  .object({
    kind: z.literal("knowledge-navigation"),
    scope: z.string().length(64),
    anchor: z.string().min(1).max(1024),
  })
  .strict();

type NavigationPage = Readonly<{ limit: number; cursor?: string }>;
export type KnowledgeFolderQuery = NavigationPage &
  Readonly<{ owner?: Owner; path: string }>;
export type KnowledgeConnectionQuery = NavigationPage &
  KnowledgeRecordSelector &
  Readonly<{ direction: "in" | "out"; linksOnly?: true }>;

export type KnowledgePageReference = Readonly<{
  kind: "knowledge";
  id: string;
  revision: number;
  label: string;
}>;

const folderRowSchema = z.object({
  kind: z.enum(["folder", "record"]),
  sort_key: z.string(),
  name: z.string(),
  path: z.string(),
  id: z.string(),
  revision: z.number().int().positive(),
});

function scopeSql(scope: KnowledgeWorkspaceReadScope, alias = "i"): SQL {
  const table = sql.identifier(alias);

  return knowledgeWorkspaceOwnerPolicy(
    scope,
    sql`${table}.project_id`,
    sql`${table}.company_id`,
  );
}

async function withNavigation<T>(
  db: KnowledgeDatabase,
  principal: KnowledgePrincipal,
  space: SpaceKnowledgeRead | undefined,
  selection: {
    operation: "folders" | "connections";
    query: Readonly<Record<string, unknown>>;
  },
  read: (
    tx: KnowledgeTransaction,
    identity: KnowledgePrincipalIdentity,
    scope: KnowledgeWorkspaceReadScope,
  ) => Promise<{
    result: T;
    trace?: readonly TraceRef[];
    reads: readonly (KnowledgeRecordRead & {
      sourceRestrictions?: readonly KnowledgeAccessRestriction[];
    })[];
  }>,
): Promise<T> {
  try {
    return await db.transaction(async (tx) => {
      await tx.execute(sql`SET LOCAL statement_timeout='10s'`);
      await tx.execute(sql`SET LOCAL lock_timeout='5s'`);
      const projects = space ? await lockSpaceKnowledgeRead(tx, space) : null;
      const company = space
        ? await isSpaceCompanyKnowledgeEnabled(tx, space.turnId)
        : true;
      const consumer = await lockKnowledgeReadConsumer(tx, principal);
      const identity = await resolveKnowledgePrincipal(
        tx,
        principal,
        "knowledge:read",
      );
      const { result, reads, trace } = await read(tx, identity, {
        projects,
        company,
      });
      const disclosed = reads.map(({ record, access, sourceRestrictions }) => ({
        ...record,
        restrictions: [
          ...restrictionsForKnowledgeAccess(access),
          ...(sourceRestrictions ?? []),
        ],
      }));

      await recordKnowledgeDisclosure(
        tx,
        consumer,
        disclosed.flatMap(({ restrictions }) => restrictions),
      );
      const references =
        trace ?? reads.map(({ record }) => noteReference(record));

      if (space && projects) {
        await recordSpaceKnowledgeRead(tx, space, projects, disclosed, {
          allowCompanyKnowledge: company,
        });
        await retainSpaceKnowledgeNavigation(
          tx,
          space.turnId,
          selection.operation,
          selection.query,
          references,
        );
      } else {
        await retainKnowledgeNavigation(
          tx,
          consumer,
          selection.operation,
          selection.query,
          references,
        );
      }

      return result;
    });
  } catch (error) {
    throw redactQueryError(error);
  }
}

function afterCursor(cursor: string | undefined, scope: string): string {
  if (cursor === undefined) return "";
  const parsed = cursorSchema.safeParse(parseKnowledgeCursor(cursor));

  if (!parsed.success || parsed.data.scope !== scope)
    throw new InvalidKeysetCursorError(
      "Knowledge navigation cursor no longer matches its scope",
    );

  return parsed.data.anchor;
}

function continuation(scope: string, anchor: string): string {
  return signKnowledgeCursor({ kind: "knowledge-navigation", scope, anchor });
}

function noteReference(record: {
  id: string;
  revision: number;
  title: string;
}): KnowledgePageReference {
  return {
    kind: "knowledge",
    id: record.id,
    revision: record.revision,
    label: record.title,
  };
}

export function browseKnowledgeFolders(
  db: KnowledgeDatabase,
  principal: KnowledgePrincipal,
  input: KnowledgeFolderQuery,
  space?: SpaceKnowledgeRead,
) {
  const parent =
    input.path === "" ? "" : normalizeKnowledgePath(input.path).key + "/";

  return withNavigation(
    db,
    principal,
    space,
    {
      operation: "folders",
      query: { path: input.path, folderSourcesVersion: 1 },
    },
    async (tx, identity, scope) => {
      const owner = input.owner
        ? input.owner.kind === "project"
          ? sql`i.project_id=${input.owner.projectId}`
          : sql`i.company_id=${input.owner.companyId}`
        : sql`true`;
      const scopeId = await knowledgeCursorScope(tx, principal, identity, {
        operation: "folders",
        owner: input.owner ?? null,
        parent,
        scope,
        limit: input.limit,
      });
      const anchor = afterCursor(input.cursor, scopeId);
      const policy = knowledgeReadPolicyCte(
        identity,
        sql`
      ${owner} AND ${scopeSql(scope)} AND i.path IS NOT NULL AND starts_with(i.path_key,${parent})
      AND i.status='active' AND (i.expires_at IS NULL OR i.expires_at > now())
    `,
        scope,
      );
      const { rows } = await tx.execute(sql`
      ${policy},
      children AS (
        SELECT id,current_revision,title,path,
          substring(path_key FROM char_length(${parent}) + 1) AS child_key,
          array_to_string((string_to_array(path,'/'))[1:${parent.split("/").length}],'/') AS child_path
        FROM knowledge_readable_records
      ),
      folder_sources AS (
        SELECT DISTINCT ON (split_part(child_key,'/',1) COLLATE "C")
          split_part(child_key,'/',1) AS folder_key, child_path, id, current_revision
        FROM children WHERE strpos(child_key,'/') > 0
        ORDER BY split_part(child_key,'/',1) COLLATE "C", child_path COLLATE "C", id COLLATE "C"
      ),
      entries AS (
        SELECT 'folder' AS kind, 'f/' || folder_key AS sort_key, child_path AS path,
          reverse(split_part(reverse(child_path),'/',1)) AS name, id, current_revision AS revision
        FROM folder_sources
        UNION ALL
        SELECT 'record', 'r/' || child_key || '/' || id, path, title, id, current_revision
        FROM children WHERE strpos(child_key,'/') = 0
      )
      SELECT * FROM entries WHERE sort_key COLLATE "C" > ${anchor}
      ORDER BY sort_key COLLATE "C" LIMIT ${input.limit + 1}
    `);
      const page = z.array(folderRowSchema).parse(rows.slice(0, input.limit));
      const folders: { path: string; label: string }[] = [];
      const items: KnowledgePageReference[] = [];
      const reads: KnowledgeRecordRead[] = [];
      const trace: TraceRef[] = [];

      for (const row of page) {
        const read = await readKnowledgeRecord(tx, principal, {
          recordId: row.id,
          revision: row.revision,
        });
        const reference = noteReference(read.record);

        reads.push(read);
        if (row.kind === "folder") {
          folders.push({ path: row.path, label: row.name });
          trace.push({ ...reference, label: truncateUtf16(row.name, 256) });
        } else {
          items.push(reference);
          trace.push(reference);
        }
      }

      log.debug(
        {
          operation: "folders",
          folders: folders.length,
          records: items.length,
        },
        "[FIX:folder-disclosure] retained sources for knowledge navigation page",
      );

      return {
        result: {
          folders,
          items,
          nextCursor:
            rows.length > input.limit && page.length
              ? continuation(scopeId, page.at(-1)!.sort_key)
              : null,
        },
        reads,
        trace,
      };
    },
  );
}

const connectionRowSchema = z.object({
  sort_key: z.string(),
  kind: z.enum(["mention", "relation", "shared_tag"]),
  record_id: z.string(),
  revision: z.number().int().positive(),
  start_offset: z.number().int().nonnegative().nullable(),
  property: z.enum(["depends_on", "related_to"]).nullable(),
  tags: z.array(z.string()).nullable(),
});

type ConnectionRow = z.infer<typeof connectionRowSchema>;

export type KnowledgeConnection = Readonly<{
  kind: ConnectionRow["kind"];
  source: KnowledgePageReference;
  target: KnowledgePageReference;
  context?: string;
  offset?: number;
  property?: "depends_on" | "related_to";
  tags?: readonly string[];
}>;

function connectionCandidates(
  record: {
    id: string;
    revision: number;
    isHead: boolean;
    tags?: readonly string[];
  },
  direction: KnowledgeConnectionQuery["direction"],
  scope: KnowledgeWorkspaceReadScope,
  linksOnly: boolean,
): SQL {
  const attached =
    direction === "out"
      ? sql`SELECT CASE WHEN e.kind='source' THEN 'relation' ELSE e.kind END AS kind,t.id AS record_id,coalesce(e.target_revision,t.current_revision) AS revision,
           e.start_offset,e.property,NULL::text[] AS tags,e.occurrence
         FROM brain_workspace_link_occurrences e JOIN brain_items t ON t.id=e.target_id AND ${scopeSql(scope, "t")}
         WHERE e.record_id=${record.id} AND e.revision=${record.revision} AND e.target_kind='knowledge'`
      : sql`SELECT CASE WHEN e.kind='source' THEN 'relation' ELSE e.kind END AS kind,t.id AS record_id,e.revision,e.start_offset,e.property,NULL::text[] AS tags,e.occurrence
         FROM brain_workspace_link_occurrences e JOIN brain_items t ON t.id=e.record_id
           AND t.current_revision=e.revision AND ${scopeSql(scope, "t")}
         WHERE e.target_id=${record.id} AND e.target_kind='knowledge'
           AND (e.target_revision=${record.revision} OR (e.target_revision IS NULL AND ${record.isHead}))`;

  if (linksOnly) return attached;

  return sql`SELECT * FROM (${attached}) bindings
    UNION ALL
    SELECT 'shared_tag',i.id,i.current_revision,NULL::integer,NULL::text,matched.tags,-1
    FROM brain_items i
    CROSS JOIN LATERAL (
      SELECT array_agg(tag ORDER BY tag) AS tags FROM (
        SELECT ${normalizedKnowledgeTagSql(sql`value`)} AS tag FROM jsonb_array_elements_text(i.tags) v(value)
        INTERSECT SELECT ${normalizedKnowledgeTagSql(sql`value`)} FROM jsonb_array_elements_text(${JSON.stringify(record.tags ?? [])}::jsonb) q(value)
      ) overlap WHERE tag <> ''
    ) matched
    WHERE i.id<>${record.id} AND i.status='active' AND (i.expires_at IS NULL OR i.expires_at>now()) AND ${scopeSql(scope)}
      AND matched.tags IS NOT NULL`;
}

export function traverseKnowledgeConnections(
  db: KnowledgeDatabase,
  principal: KnowledgePrincipal,
  input: KnowledgeConnectionQuery,
  space?: SpaceKnowledgeRead,
) {
  return withNavigation(
    db,
    principal,
    space,
    {
      operation: "connections",
      query: {
        recordId: input.recordId,
        revision: input.revision,
        direction: input.direction,
      },
    },
    async (tx, identity, scope) => {
      const [selected] = (
        await tx.execute(sql`
      SELECT i.current_revision FROM brain_items i WHERE id=${input.recordId} AND ${scopeSql(scope)}
    `)
      ).rows;

      if (!selected) throw unavailableKnowledgeReference();
      const anchorRecord = await readKnowledgeRecord(tx, principal, input);
      const scopeId = await knowledgeCursorScope(tx, principal, identity, {
        operation: "connections",
        id: input.recordId,
        revision: anchorRecord.record.revision,
        direction: input.direction,
        ...(input.linksOnly && { linksOnly: true }),
        scope,
        limit: input.limit,
      });
      const anchor = afterCursor(input.cursor, scopeId);
      const candidates = connectionCandidates(
        {
          ...anchorRecord.record,
          isHead: anchorRecord.record.revision === selected.current_revision,
        },
        input.direction,
        scope,
        input.linksOnly === true,
      );
      const policy = knowledgeRevisionReadPolicyCte(
        identity,
        sql`SELECT record_id,revision FROM (${candidates}) candidates`,
        scope,
      );
      const { rows } = await tx.execute(sql`
      ${policy}, eligible AS (
        SELECT e.*, e.kind || '/' || e.record_id || '/' || e.occurrence AS sort_key
        FROM (${candidates}) e
        JOIN knowledge_readable_records r ON r.id=e.record_id AND r.selected_revision=e.revision
      )
      SELECT * FROM eligible WHERE sort_key COLLATE "C" > ${anchor}
      ORDER BY sort_key COLLATE "C" LIMIT ${input.limit + 1}
    `);
      const page = z
        .array(connectionRowSchema)
        .parse(rows.slice(0, input.limit));
      const endpoints = new Map<string, typeof anchorRecord>();
      const items: KnowledgeConnection[] = [];

      for (const row of page) {
        const key = row.record_id + "/" + row.revision;
        const read =
          endpoints.get(key) ??
          (await readKnowledgeRecord(tx, principal, {
            recordId: row.record_id,
            revision: row.revision,
          }));

        endpoints.set(key, read);
        const source =
          input.direction === "in" ? read.record : anchorRecord.record;
        const target =
          input.direction === "in" ? anchorRecord.record : read.record;
        const context =
          row.kind === "mention"
            ? parseKnowledgeMarkdown(source.assertion).links.find(
                (link) => link.start === row.start_offset,
              )?.context
            : undefined;

        items.push({
          kind: row.kind,
          source: noteReference(source),
          target: noteReference(target),
          ...(context && { context: truncateUtf16(context, 1000) }),
          ...(row.kind === "mention" &&
            row.start_offset !== null && { offset: row.start_offset }),
          ...(row.property && { property: row.property }),
          ...(row.tags && { tags: row.tags }),
        });
      }
      const attachmentReads =
        input.direction === "out" && input.cursor === undefined
          ? await readableWorkspaceRunReferences(
              tx,
              principal,
              anchorRecord.record,
              scope,
            )
          : { references: [], restrictions: [] };
      const sources = attachmentReads.references;

      log.debug(
        {
          operation: "connections",
          direction: input.direction,
          count: items.length,
          sourceCount: sources.length,
        },
        "knowledge navigation page read",
      );

      return {
        result: {
          items,
          ...(sources.length > 0 && { sources }),
          nextCursor:
            rows.length > input.limit && page.length
              ? continuation(scopeId, page.at(-1)!.sort_key)
              : null,
        },
        reads: [
          { ...anchorRecord, sourceRestrictions: attachmentReads.restrictions },
          ...endpoints.values(),
        ],
        trace: [
          noteReference(anchorRecord.record),
          ...items.map((edge) => ({
            ...(input.direction === "out" ? edge.target : edge.source),
            relation: edge.kind,
            property: edge.property,
          })),
          ...sources
            .filter((source) => source.kind === "run_result")
            .map((source) => ({ ...source, kind: "run_result" as const })),
        ],
      };
    },
  );
}

/** Render immutable mention bindings independently of sidebar browsing and link counts. */
export function readKnowledgeInlineTargets(
  db: KnowledgeDatabase,
  userId: string,
  selector: KnowledgeRecordSelector,
) {
  const principal = { kind: "user" as const, userId };

  return withNavigation(
    db,
    principal,
    undefined,
    { operation: "connections", query: selector },
    async (tx, identity) => {
      const source = await readKnowledgeRecord(tx, principal, selector);
      const mentions = sql`
        SELECT e.start_offset, t.id AS record_id,
          coalesce(e.target_revision, t.current_revision) AS revision
        FROM brain_workspace_link_occurrences e JOIN brain_items t ON t.id=e.target_id
        WHERE e.record_id=${source.record.id} AND e.revision=${source.record.revision}
          AND e.kind='mention' AND e.target_kind='knowledge' AND e.start_offset IS NOT NULL
      `;
      const policy = knowledgeRevisionReadPolicyCte(
        identity,
        sql`SELECT record_id,revision FROM (${mentions}) mention`,
      );
      const { rows } = await tx.execute(sql`
        ${policy}
        SELECT m.start_offset AS offset, r.record_id AS id, r.revision, r.title
        FROM (${mentions}) m JOIN knowledge_readable_records t
          ON t.id=m.record_id AND t.selected_revision=m.revision
        JOIN brain_record_revisions r ON r.record_id=t.id AND r.revision=t.selected_revision
        ORDER BY m.start_offset LIMIT ${MAX_LINKS}
      `);
      const targets = z
        .array(
          z.object({
            offset: connectionRowSchema.shape.start_offset.unwrap(),
            id: connectionRowSchema.shape.record_id,
            revision: connectionRowSchema.shape.revision,
            title: z.string(),
          }),
        )
        .parse(rows);

      return {
        result: targets.map((target) => ({
          offset: target.offset,
          target: noteReference(target),
        })),
        reads: [source],
      };
    },
  );
}
