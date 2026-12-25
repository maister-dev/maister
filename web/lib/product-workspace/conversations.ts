import "server-only";

import type { NodePgDatabase } from "drizzle-orm/node-postgres";
import type { ScratchVisibility } from "@/lib/scratch-runs/visibility-contract";

import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";

import { and, desc, eq, inArray, isNotNull, isNull, sql } from "drizzle-orm";
import pino from "pino";
import { z } from "zod";

import { requireActiveSession, requireProjectAction } from "@/lib/authz";
import {
  readableKnowledgeRunIds,
  runDisclosureGovernedSql,
} from "@/lib/brain/knowledge-run-disclosure";
import { cursorSignature } from "@/lib/cursor-signature";
import { getDb } from "@/lib/db/client";
import * as schema from "@/lib/db/schema";
import {
  productRunArchives,
  projects,
  runs,
  scratchRuns,
  tasks,
  users,
} from "@/lib/db/schema";
import { MaisterError } from "@/lib/errors";
import { scratchRunVisibleSql } from "@/lib/scratch-runs/visibility-sql";

const log = pino({
  name: "product-conversations",
  level: process.env.LOG_LEVEL ?? "info",
});
const cursorSchema = z.object({
  viewer: z.string(),
  project: z.string(),
  archived: z.boolean(),
  position: z.string().datetime(),
  id: z.string().max(128),
});
const scanSize = 100;

type ConversationCursor = z.infer<typeof cursorSchema>;

function encodeCursor(position: ConversationCursor): string {
  const nonce = randomBytes(12);
  const cipher = createCipheriv(
    "aes-256-gcm",
    cursorSignature("maister.product-conversations.v1", "key"),
    nonce,
  );
  const data = Buffer.concat([
    cipher.update(JSON.stringify(position), "utf8"),
    cipher.final(),
  ]);

  return Buffer.concat([nonce, cipher.getAuthTag(), data]).toString(
    "base64url",
  );
}

function decodeCursor(cursor: string): ConversationCursor {
  if (!/^[a-zA-Z0-9_-]{39,1024}$/.test(cursor))
    throw new MaisterError("CONFIG", "Invalid conversation cursor");

  const key = cursorSignature("maister.product-conversations.v1", "key");

  try {
    const bytes = Buffer.from(cursor, "base64url");
    const decipher = createDecipheriv(
      "aes-256-gcm",
      key,
      bytes.subarray(0, 12),
    );

    decipher.setAuthTag(bytes.subarray(12, 28));
    const data = Buffer.concat([
      decipher.update(bytes.subarray(28)),
      decipher.final(),
    ]);

    return cursorSchema.parse(JSON.parse(data.toString("utf8")));
  } catch {
    throw new MaisterError("CONFIG", "Invalid conversation cursor");
  }
}

export function authorInitials(
  name: string | null,
  email: string | null,
): string | null {
  const trimmedName = name?.trim() || null;
  const trimmedEmail = email?.trim() || null;
  const source = trimmedName ?? trimmedEmail;

  if (!source) return null;
  const parts = source.split(/[\s@.]+/).filter(Boolean);

  if (parts.length === 0) return "?";
  if (parts.length === 1) return parts[0].slice(0, 2).toUpperCase();

  return (parts[0][0] + parts[1][0]).toUpperCase();
}

export function authorDisplayFields(
  viewerId: string,
  row: {
    authorUserId: string | null;
    authorRawName: string | null;
    authorEmail: string | null;
  },
): {
  isOwn: boolean;
  authorName: string | null;
  authorInitials: string | null;
} {
  const trimmedName = row.authorRawName?.trim() || null;
  const trimmedEmail = row.authorEmail?.trim() || null;
  const authorName =
    row.authorUserId === null ? null : (trimmedName ?? trimmedEmail ?? null);

  return {
    isOwn: row.authorUserId !== null && row.authorUserId === viewerId,
    authorName,
    authorInitials:
      row.authorUserId === null
        ? null
        : authorInitials(trimmedName, trimmedEmail),
  };
}

export interface ProjectConversation {
  id: string;
  title: string | null;
  href: string;
  task: { key: string; href: string } | null;
  visibility: ScratchVisibility | null;
  isOwn: boolean;
  authorName: string | null;
  authorInitials: string | null;
}

export interface ConversationPage {
  items: ProjectConversation[];
  next: string | null;
}

export interface ArchivedProjectConversationGroup {
  projectId: string;
  projectName: string;
  projectSlug: string;
  items: ProjectConversation[];
}

export async function getProjectConversations(
  projectId: string,
  archived: boolean,
  cursor?: string,
  limit = 25,
): Promise<ConversationPage> {
  const viewer = await requireActiveSession();

  await requireProjectAction(projectId, "readRepoFiles");
  if (!Number.isInteger(limit) || limit < 1 || limit > scanSize)
    throw new MaisterError("CONFIG", "Invalid conversation page size");
  const started = performance.now();
  const db = getDb();
  const position = cursor === undefined ? null : decodeCursor(cursor);

  if (
    position &&
    (position.viewer !== viewer.id ||
      position.project !== projectId ||
      position.archived !== archived)
  )
    throw new MaisterError("CONFIG", "Invalid conversation cursor");

  const sortAt = archived ? productRunArchives.archivedAt : runs.startedAt;
  const rows = await db
    .select({
      id: runs.id,
      sortAt: sql<string>`to_char(${sortAt} AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')`,
      kind: runs.runKind,
      governed: runDisclosureGovernedSql({
        id: sql`${runs.id}`,
        knowledgeAccess: sql`${runs.knowledgeAccess}`,
        resultContract: sql`${runs.resultContract}`,
      }),
      title: sql<string | null>`coalesce(${scratchRuns.name}, ${tasks.title})`,
      taskNumber: tasks.number,
      taskKey: projects.taskKey,
      slug: projects.slug,
      visibility: scratchRuns.visibility,
      authorUserId: sql<
        string | null
      >`COALESCE(${scratchRuns.createdByUserId}, ${runs.createdByUserId})`,
      authorRawName: users.name,
      authorEmail: users.email,
    })
    .from(runs)
    .innerJoin(
      projects,
      and(eq(runs.projectId, projects.id), isNull(projects.archivedAt)),
    )
    .leftJoin(scratchRuns, eq(runs.id, scratchRuns.runId))
    .leftJoin(
      users,
      sql`${users.id} = COALESCE(${scratchRuns.createdByUserId}, ${runs.createdByUserId})`,
    )
    .leftJoin(
      tasks,
      and(
        eq(tasks.projectId, projects.id),
        sql`${tasks.id} = COALESCE(${scratchRuns.linkedTaskId}, ${runs.taskId})`,
      ),
    )
    .leftJoin(
      productRunArchives,
      and(
        eq(productRunArchives.runId, runs.id),
        eq(productRunArchives.userId, viewer.id),
      ),
    )
    .where(
      and(
        eq(runs.projectId, projectId),
        isNull(runs.companyId),
        isNull(runs.localPackageId),
        scratchRunVisibleSql(viewer.id),
        archived
          ? isNotNull(productRunArchives.runId)
          : isNull(productRunArchives.runId),
        position
          ? sql`(${sortAt}, ${runs.id}) < (${position.position}::timestamptz, ${position.id})`
          : undefined,
      ),
    )
    .orderBy(desc(sortAt), desc(runs.id))
    .limit(scanSize);

  const readable = await readableKnowledgeRunIds(
    db,
    { kind: "user", userId: viewer.id },
    rows.filter((row) => row.governed).map((row) => row.id),
  );

  const items: ProjectConversation[] = [];
  let scanned = 0;

  for (const row of rows) {
    scanned++;
    if (row.governed && !readable.has(row.id)) continue;
    const task =
      row.taskNumber === null
        ? null
        : {
            key: `${row.taskKey}-${row.taskNumber}`,
            href: `/projects/${row.slug}/tasks/${row.taskNumber}`,
          };

    items.push({
      id: row.id,
      title: row.title,
      href: `/${row.kind === "scratch" ? "scratch-runs" : "runs"}/${row.id}`,
      task,
      visibility: row.kind === "scratch" ? (row.visibility ?? null) : null,
      ...authorDisplayFields(viewer.id, row),
    });
    if (items.length === limit) break;
  }
  const last = rows[scanned - 1];
  const next =
    last && (scanned < rows.length || rows.length === scanSize)
      ? encodeCursor({
          viewer: viewer.id,
          project: projectId,
          archived,
          position: last.sortAt,
          id: last.id,
        })
      : null;

  log.debug(
    {
      projectId,
      viewerId: viewer.id,
      archived,
      count: items.length,
      scanned,
      cursor: Boolean(cursor),
      durationMs: performance.now() - started,
    },
    "[FIX] project conversations read",
  );

  return { items, next };
}

export async function loadProjectConversationSummaries(
  db: NodePgDatabase<typeof schema>,
  viewerId: string,
  readableProjectIds: readonly string[],
  perProjectLimit = 10,
): Promise<Map<string, ProjectConversation[]>> {
  const result = new Map<string, ProjectConversation[]>();
  const projectIds = [...new Set(readableProjectIds)];

  for (const projectId of projectIds) {
    result.set(projectId, []);
  }

  if (projectIds.length === 0 || perProjectLimit < 1) return result;

  const scanCap = Math.min(perProjectLimit * 4, 40);
  const rows = await db
    .select({
      id: runs.id,
      projectId: runs.projectId,
      kind: runs.runKind,
      governed: runDisclosureGovernedSql({
        id: sql`${runs.id}`,
        knowledgeAccess: sql`${runs.knowledgeAccess}`,
        resultContract: sql`${runs.resultContract}`,
      }),
      title: sql<string | null>`coalesce(${scratchRuns.name}, ${tasks.title})`,
      taskNumber: tasks.number,
      taskKey: projects.taskKey,
      slug: projects.slug,
      visibility: scratchRuns.visibility,
      authorUserId: sql<
        string | null
      >`COALESCE(${scratchRuns.createdByUserId}, ${runs.createdByUserId})`,
      authorRawName: users.name,
      authorEmail: users.email,
    })
    .from(runs)
    .innerJoin(
      projects,
      and(eq(runs.projectId, projects.id), isNull(projects.archivedAt)),
    )
    .leftJoin(scratchRuns, eq(runs.id, scratchRuns.runId))
    .leftJoin(
      users,
      sql`${users.id} = COALESCE(${scratchRuns.createdByUserId}, ${runs.createdByUserId})`,
    )
    .leftJoin(
      tasks,
      and(
        eq(tasks.projectId, projects.id),
        sql`${tasks.id} = COALESCE(${scratchRuns.linkedTaskId}, ${runs.taskId})`,
      ),
    )
    .leftJoin(
      productRunArchives,
      and(
        eq(productRunArchives.runId, runs.id),
        eq(productRunArchives.userId, viewerId),
      ),
    )
    .where(
      and(
        inArray(runs.projectId, projectIds),
        isNull(runs.companyId),
        isNull(runs.localPackageId),
        scratchRunVisibleSql(viewerId),
        isNull(productRunArchives.runId),
      ),
    )
    .orderBy(desc(runs.startedAt), desc(runs.id))
    .limit(projectIds.length * scanCap);

  const governedIds = rows.filter((r) => r.governed).map((r) => r.id);
  const readable = governedIds.length
    ? await readableKnowledgeRunIds(
        db,
        { kind: "user", userId: viewerId },
        governedIds,
      )
    : new Set<string>();

  for (const row of rows) {
    if (!row.projectId) continue;
    if (row.governed && !readable.has(row.id)) continue;

    const list = result.get(row.projectId);

    if (!list || list.length >= perProjectLimit) continue;

    list.push({
      id: row.id,
      title: row.title,
      href: `/${row.kind === "scratch" ? "scratch-runs" : "runs"}/${row.id}`,
      task:
        row.taskNumber === null
          ? null
          : {
              key: `${row.taskKey}-${row.taskNumber}`,
              href: `/projects/${row.slug}/tasks/${row.taskNumber}`,
            },
      visibility: row.kind === "scratch" ? (row.visibility ?? null) : null,
      ...authorDisplayFields(viewerId, row),
    });
  }

  return result;
}

export async function getArchivedProjectConversations(
  limit = 100,
): Promise<ArchivedProjectConversationGroup[]> {
  const viewer = await requireActiveSession();
  const db = getDb();
  const rows = await db
    .select({
      id: runs.id,
      projectId: projects.id,
      projectName: projects.name,
      projectSlug: projects.slug,
      kind: runs.runKind,
      governed: runDisclosureGovernedSql({
        id: sql`${runs.id}`,
        knowledgeAccess: sql`${runs.knowledgeAccess}`,
        resultContract: sql`${runs.resultContract}`,
      }),
      title: sql<string | null>`coalesce(${scratchRuns.name}, ${tasks.title})`,
      taskNumber: tasks.number,
      taskKey: projects.taskKey,
      visibility: scratchRuns.visibility,
      authorUserId: sql<
        string | null
      >`COALESCE(${scratchRuns.createdByUserId}, ${runs.createdByUserId})`,
      authorRawName: users.name,
      authorEmail: users.email,
    })
    .from(productRunArchives)
    .innerJoin(runs, eq(productRunArchives.runId, runs.id))
    .innerJoin(
      projects,
      and(eq(runs.projectId, projects.id), isNull(projects.archivedAt)),
    )
    .leftJoin(scratchRuns, eq(runs.id, scratchRuns.runId))
    .leftJoin(
      users,
      sql`${users.id} = COALESCE(${scratchRuns.createdByUserId}, ${runs.createdByUserId})`,
    )
    .leftJoin(
      tasks,
      and(
        eq(tasks.projectId, projects.id),
        sql`${tasks.id} = COALESCE(${scratchRuns.linkedTaskId}, ${runs.taskId})`,
      ),
    )
    .where(
      and(
        eq(productRunArchives.userId, viewer.id),
        isNull(runs.companyId),
        isNull(runs.localPackageId),
        scratchRunVisibleSql(viewer.id),
      ),
    )
    .orderBy(desc(productRunArchives.archivedAt), desc(runs.id))
    .limit(limit);

  if (rows.length === 0) return [];

  const uniqueProjectIds = [...new Set(rows.map((row) => row.projectId))];
  const accessChecks = await Promise.allSettled(
    uniqueProjectIds.map((projectId) =>
      requireProjectAction(projectId, "readRepoFiles").then(() => projectId),
    ),
  );
  const allowedProjects = new Set<string>();

  for (const check of accessChecks) {
    if (check.status === "fulfilled") allowedProjects.add(check.value);
  }

  const permittedRows = rows.filter((row) =>
    allowedProjects.has(row.projectId),
  );
  const governedIds = permittedRows
    .filter((row) => row.governed)
    .map((row) => row.id);
  const readable = governedIds.length
    ? await readableKnowledgeRunIds(
        db,
        { kind: "user", userId: viewer.id },
        governedIds,
      )
    : new Set<string>();

  const groups = new Map<string, ArchivedProjectConversationGroup>();

  for (const row of permittedRows) {
    if (row.governed && !readable.has(row.id)) continue;

    let group = groups.get(row.projectId);

    if (!group) {
      group = {
        projectId: row.projectId,
        projectName: row.projectName,
        projectSlug: row.projectSlug,
        items: [],
      };
      groups.set(row.projectId, group);
    }

    group.items.push({
      id: row.id,
      title: row.title,
      href: `/${row.kind === "scratch" ? "scratch-runs" : "runs"}/${row.id}`,
      task:
        row.taskNumber === null
          ? null
          : {
              key: `${row.taskKey}-${row.taskNumber}`,
              href: `/projects/${row.projectSlug}/tasks/${row.taskNumber}`,
            },
      visibility: row.kind === "scratch" ? (row.visibility ?? null) : null,
      ...authorDisplayFields(viewer.id, row),
    });
  }

  return [...groups.values()].sort((a, b) =>
    a.projectName.localeCompare(b.projectName),
  );
}
